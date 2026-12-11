//! 视频时长批量探测命令：按时长排序前补齐缺失的时长。
//!
//! 探测在 DB 锁外多线程执行（Shell 属性优先，ffprobe 兜底），期间向前端发进度事件；
//! 结束后一次性写回 `duration_ms` / `media_probed_at`，视图随之重排。

use crate::db::Database;
use crate::services::media_duration_service::{self, ProbeCandidate};
use rusqlite::params;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, State};

pub const PROGRESS_EVENT: &str = "video-duration-progress";
/// 单条 SQL 的 IN 参数上限（远低于 SQLite 默认变量上限）。
const ID_CHUNK: usize = 400;
/// 进度事件节流：每处理这么多文件发一次（末次必发）。
const PROGRESS_STEP: usize = 8;

/// 探测结果汇总。`probed = 0` 表示当前视图没有需要补时长的视频。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoDurationProbeReport {
    pub candidates: usize,
    pub probed: usize,
    pub found: usize,
    /// 已有同类探测在跑（本次直接跳过，不复用结果）
    pub running: bool,
}

#[derive(Clone, Serialize)]
struct ProgressPayload {
    done: usize,
    total: usize,
}

/// 全局互斥：自动触发可能连续发出（排序切换 + 数据代变化），只允许一批在跑。
static PROBING: AtomicBool = AtomicBool::new(false);

struct ProbeFlag;

impl ProbeFlag {
    fn acquire() -> Option<Self> {
        PROBING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for ProbeFlag {
    fn drop(&mut self) {
        PROBING.store(false, Ordering::SeqCst);
    }
}

#[tauri::command(async)]
pub fn probe_video_durations(
    app: AppHandle,
    db: State<Database>,
    ids: Vec<i64>,
) -> Result<VideoDurationProbeReport, String> {
    if ids.is_empty() {
        return Ok(VideoDurationProbeReport {
            candidates: 0,
            probed: 0,
            found: 0,
            running: false,
        });
    }
    let Some(_flag) = ProbeFlag::acquire() else {
        return Ok(VideoDurationProbeReport {
            candidates: 0,
            probed: 0,
            found: 0,
            running: true,
        });
    };

    let candidates = collect_candidates(&db, &ids)?;
    if candidates.is_empty() {
        return Ok(VideoDurationProbeReport {
            candidates: 0,
            probed: 0,
            found: 0,
            running: false,
        });
    }
    let total = candidates.len();

    let emitter = app.clone();
    let results = media_duration_service::probe_batch(candidates, move |done, total| {
        if done == total || done % PROGRESS_STEP == 0 {
            let _ = emitter.emit(PROGRESS_EVENT, ProgressPayload { done, total });
        }
    });

    let found = results.iter().filter(|(_, ms)| ms.is_some()).count();
    let probed = results.len();
    save_results(&db, &results)?;

    Ok(VideoDurationProbeReport {
        candidates: total,
        probed,
        found,
        running: false,
    })
}

/// 读取需要探测的视频：只收当前视图内、未失效的视频，并套用负缓存/文件变更判定。
fn collect_candidates(db: &Database, ids: &[i64]) -> Result<Vec<ProbeCandidate>, String> {
    let conn = db.get_conn();
    let mut out = Vec::new();
    for chunk in ids.chunks(ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, path, duration_ms, media_probed_at, fs_modified_at FROM items \
             WHERE type = 'video' AND is_missing = 0 AND id IN ({placeholders})"
        );
        let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(rusqlite::params_from_iter(chunk.iter()))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id: i64 = row.get(0).map_err(|e| e.to_string())?;
            let path: String = row.get(1).map_err(|e| e.to_string())?;
            let duration_ms: Option<i64> = row.get(2).map_err(|e| e.to_string())?;
            let probed_at: Option<i64> = row.get(3).map_err(|e| e.to_string())?;
            let fs_modified_at: Option<i64> = row.get(4).map_err(|e| e.to_string())?;
            if media_duration_service::needs_probe(duration_ms, fs_modified_at, probed_at) {
                out.push(ProbeCandidate { id, path });
            }
        }
    }
    Ok(out)
}

/// 一次事务写回全部结果：失败（None）也记 `media_probed_at` 形成负缓存。
fn save_results(db: &Database, results: &[(i64, Option<i64>)]) -> Result<(), String> {
    if results.is_empty() {
        return Ok(());
    }
    crate::db::ensure_writes_allowed()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let conn = db.get_conn();
    let tx = crate::db::write_tx(&conn).map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare_cached("UPDATE items SET duration_ms = ?1, media_probed_at = ?2 WHERE id = ?3")
            .map_err(|e| e.to_string())?;
        for (id, duration) in results {
            stmt.execute(params![duration, now, id])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}
