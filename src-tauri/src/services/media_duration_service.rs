//! 视频时长探测（Shell 属性 / ffprobe），供「按时长排序」与卡片时长角标使用。
//!
//! 策略：Windows 先读资源管理器的系统属性 `System.Media.Duration`（不依赖外部工具，
//! 单文件毫秒级）；拿不到时回退 ffprobe（若已安装）。批量探测在锁外多线程执行，
//! 结果一次性写回数据库，不长时间持有 DB 锁。

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// 一次批量探测的候选（id 用于回写，path 用于探测）。
pub struct ProbeCandidate {
    pub id: i64,
    pub path: String,
}

/// 该行是否需要（重新）探测：
/// - 从未探测过（`probed_at = None`）且没有时长 → 需要；
/// - 探测过、但文件修改时间晚于探测时间（文件被替换/改写）→ 需要；
/// - 其余跳过（含「探测过但确实没有时长」的负缓存，避免反复启动 ffprobe）。
pub fn needs_probe(
    duration_ms: Option<i64>,
    fs_modified_at: Option<i64>,
    probed_at: Option<i64>,
) -> bool {
    match probed_at {
        None => duration_ms.is_none(),
        Some(probed) => fs_modified_at.is_some_and(|modified| modified > probed),
    }
}

/// 批量探测时长：最多 4 路并发，返回 `(item_id, duration_ms)`（失败为 None）。
/// `on_progress(done, total)` 在每个文件完成后调用，供上层节流发进度事件。
pub fn probe_batch(
    candidates: Vec<ProbeCandidate>,
    on_progress: impl Fn(usize, usize) + Sync,
) -> Vec<(i64, Option<i64>)> {
    let total = candidates.len();
    if total == 0 {
        return Vec::new();
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 4)
        .min(total);
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let results: Mutex<Vec<(i64, Option<i64>)>> = Mutex::new(Vec::with_capacity(total));

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                // Shell 属性存储通常要求 STA；每线程初始化一次，线程结束自动释放。
                let _apartment = Apartment::new();
                loop {
                    let index = next.fetch_add(1, Ordering::SeqCst);
                    if index >= total {
                        break;
                    }
                    let candidate = &candidates[index];
                    let duration = probe_video_duration_ms(&candidate.path).map(|ms| ms as i64);
                    if let Ok(mut slot) = results.lock() {
                        slot.push((candidate.id, duration));
                    }
                    let processed = done.fetch_add(1, Ordering::SeqCst) + 1;
                    on_progress(processed, total);
                }
            });
        }
    });

    results.into_inner().unwrap_or_default()
}

/// 单个视频的时长（毫秒）。
pub fn probe_video_duration_ms(path: &str) -> Option<u64> {
    #[cfg(target_os = "windows")]
    if let Some(ms) = platform::shell_duration_ms(path) {
        return Some(ms);
    }
    crate::services::video_preview_service::probe_duration_ms(std::path::Path::new(path))
}

struct Apartment {
    #[cfg(target_os = "windows")]
    active: bool,
}

impl Apartment {
    fn new() -> Self {
        #[cfg(target_os = "windows")]
        {
            use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
            // 已由其他库初始化成别的套间模式时会返回 RPC_E_CHANGED_MODE：
            // 继续用现有套间即可，此时不配对 CoUninitialize。
            let ok = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
            Self { active: ok }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self {}
        }
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        if self.active {
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use windows::core::{GUID, HSTRING};
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::UI::Shell::{IShellItem2, SHCreateItemFromParsingName};

    /// `PKEY_Media_Duration`（`System.Media.Duration`），单位 100ns。
    const PKEY_MEDIA_DURATION: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x64440490_4C8B_11D1_8B70_080036B11A03),
        pid: 3,
    };

    pub fn shell_duration_ms(path: &str) -> Option<u64> {
        let item: IShellItem2 =
            unsafe { SHCreateItemFromParsingName(&HSTRING::from(path), None) }.ok()?;
        let ticks = unsafe { item.GetUInt64(&PKEY_MEDIA_DURATION) }.ok()?;
        // 100ns → ms；0 与异常大的值（部分处理器会返回文件大小之类）直接丢弃。
        let ms = ticks / 10_000;
        (ms > 0 && ms < 3_600_000_000).then_some(ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn needs_probe_covers_first_attempt_negative_cache_and_file_change() {
        assert!(needs_probe(None, None, None), "从未探测的视频要探测");
        assert!(!needs_probe(None, None, Some(100)), "探测过但无时长：负缓存");
        assert!(!needs_probe(Some(5_000), None, Some(100)), "已有时长且未变更");
        assert!(
            needs_probe(Some(5_000), Some(200), Some(100)),
            "文件在探测后被改写：重探"
        );
        assert!(
            needs_probe(None, Some(200), Some(100)),
            "无时长的文件被改写：重探"
        );
        assert!(
            !needs_probe(Some(5_000), Some(100), Some(200)),
            "探测晚于文件修改：无需重探"
        );
    }
}
