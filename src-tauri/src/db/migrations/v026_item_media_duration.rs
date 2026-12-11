use super::Migration;
use crate::db::has_column;
use rusqlite::Connection;

/// 为对象增加媒体时长列（毫秒；非视频或未探测存 NULL）与探测时间列。
///
/// - `duration_ms`：视频时长，用于「按时长排序」与卡片时长角标。
/// - `media_probed_at`：上次探测完成的 Unix 秒；用于负缓存（无时长的文件不反复探测）
///   以及文件被改写后的重探（`fs_modified_at > media_probed_at` 时重读）。
///
/// 非破坏性：仅 ADD COLUMN，旧库平滑升级；已有视频在首次按时长排序时补探测。
pub struct V026ItemMediaDuration;

impl Migration for V026ItemMediaDuration {
    fn version(&self) -> u32 {
        26
    }

    fn description(&self) -> &str {
        "Add duration_ms and media_probed_at columns to items"
    }

    fn up(&self, conn: &Connection) -> Result<(), rusqlite::Error> {
        for column in ["duration_ms", "media_probed_at"] {
            if !has_column(conn, "items", column) {
                conn.execute_batch(&format!("ALTER TABLE items ADD COLUMN {column} INTEGER;"))?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_adds_media_columns_idempotently() {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        conn.execute_batch(
            r#"
            CREATE TABLE items (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                path TEXT NOT NULL
            );
            INSERT INTO items (name, path) VALUES ('clip.mp4', 'D:\clip.mp4');
            "#,
        )
        .expect("seed");

        V026ItemMediaDuration.up(&conn).expect("run migration");
        assert!(has_column(&conn, "items", "duration_ms"));
        assert!(has_column(&conn, "items", "media_probed_at"));

        let (n, duration, probed): (i64, Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT COUNT(*), MAX(duration_ms), MAX(media_probed_at) FROM items",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(n, 1, "数据无损");
        assert_eq!((duration, probed), (None, None), "旧对象等待首次探测");

        V026ItemMediaDuration.up(&conn).expect("idempotent rerun");
    }
}
