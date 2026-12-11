// ============================================================================
// services/file_ops_service.rs — 关联文件夹内的文件操作（新建 / 移动 / 复制）
// ============================================================================
// 只允许在某个「关联文件夹的文件柜」根目录之内操作：所有路径先做前缀校验
// （大小写/分隔符不敏感），拒绝 `..` 逃逸、拒绝覆盖已有文件。
// 移动优先用 rename（同卷瞬时完成），跨卷时退化为复制 + 删除源。
// ============================================================================

use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::commands::object_preview_commands::{is_under_dir, paths_equal};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResult {
    pub done: usize,
    pub failed: Vec<TransferFailure>,
    /// 成功条目在目标目录下的新路径（调用方据此立刻入库，不依赖文件夹监视）
    pub paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferFailure {
    pub path: String,
    pub error: String,
}

fn ensure_under_root(root: &str, path: &str) -> Result<(), String> {
    if paths_equal(root, path) || is_under_dir(root, path) {
        Ok(())
    } else {
        Err("目标不在关联文件夹之内，已拒绝操作".to_string())
    }
}

/// 文件/文件夹名合法性：禁止分隔符、保留字符与 . / ..
fn validate_entry_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("名称不能是 . 或 ..".to_string());
    }
    if trimmed.len() > 120 {
        return Err("名称过长（最多 120 个字符）".to_string());
    }
    if trimmed.chars().any(|c| matches!(c, '\\' | '/' | '<' | '>' | ':' | '"' | '|' | '?' | '*')) {
        return Err("名称不能包含 \\ / < > : \" | ? * 等字符".to_string());
    }
    if trimmed.ends_with(' ') || trimmed.ends_with('.') {
        return Err("名称不能以空格或句点结尾".to_string());
    }
    Ok(())
}

/// 在关联文件夹内的指定目录下新建文件夹，返回新路径。
pub fn create_folder(root: &str, dir: &str, name: &str) -> Result<String, String> {
    crate::db::ensure_writes_allowed()?;
    validate_entry_name(name)?;
    ensure_under_root(root, dir)?;
    let dir_path = Path::new(dir);
    if !dir_path.is_dir() {
        return Err("目标目录不存在或不是文件夹".to_string());
    }
    let target = dir_path.join(name.trim());
    let target_str = target.to_string_lossy().into_owned();
    ensure_under_root(root, &target_str)?;
    if target.exists() {
        return Err("同名文件或文件夹已存在".to_string());
    }
    std::fs::create_dir(&target).map_err(|e| format!("新建文件夹失败：{e}"))?;
    Ok(target_str)
}

fn is_link(path: &Path, meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink() || crate::services::file_identity::is_symlink_or_junction(path, meta)
}

/// 递归复制文件/文件夹（跳过符号链接与目录联接，避免复制出环或越界）。
fn copy_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(src).map_err(|e| format!("读取源失败：{e}"))?;
    if is_link(src, &meta) {
        return Err("符号链接/目录联接不支持复制".to_string());
    }
    // 防御：目标落在源目录内部会无限递归（即使调用方已拦截也再挡一次）
    let src_s = src.to_string_lossy();
    let dest_s = dest.to_string_lossy();
    if paths_equal(&src_s, &dest_s) || is_under_dir(&src_s, &dest_s) {
        return Err("不能把文件夹复制到它自己里面".to_string());
    }
    if meta.is_file() {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败：{e}"))?;
        }
        std::fs::copy(src, dest).map_err(|e| format!("复制失败：{e}"))?;
        return Ok(());
    }
    if !meta.is_dir() {
        return Err("不支持的条目类型".to_string());
    }
    std::fs::create_dir_all(dest).map_err(|e| format!("创建目标目录失败：{e}"))?;
    for entry in std::fs::read_dir(src).map_err(|e| format!("读取目录失败：{e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let child = entry.path();
        let name = entry.file_name();
        copy_recursive(&child, &dest.join(name))?;
    }
    Ok(())
}

fn remove_recursive(path: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.is_dir() && !is_link(path, &meta) {
        std::fs::remove_dir_all(path).map_err(|e| format!("删除源目录失败：{e}"))
    } else {
        std::fs::remove_file(path).map_err(|e| format!("删除源文件失败：{e}"))
    }
}

fn transfer_one(src: &Path, dest: &Path, move_it: bool) -> Result<(), String> {
    if move_it {
        match std::fs::rename(src, dest) {
            Ok(()) => return Ok(()),
            // 跨卷等情况：复制成功后再删源；复制失败则源文件保持原样
            Err(_) => {
                copy_recursive(src, dest)?;
                remove_recursive(src)?;
                return Ok(());
            }
        }
    }
    copy_recursive(src, dest)
}

/// 把若干条目移动/复制到关联文件夹内的目标目录（不覆盖同名条目）。
pub fn transfer_entries(
    root: &str,
    paths: Vec<String>,
    target_dir: &str,
    mode: &str,
) -> Result<TransferResult, String> {
    crate::db::ensure_writes_allowed()?;
    let move_it = match mode {
        "move" => true,
        "copy" => false,
        other => return Err(format!("未知的传输方式：{other}")),
    };
    ensure_under_root(root, target_dir)?;
    let target = PathBuf::from(target_dir);
    if !target.is_dir() {
        return Err("目标目录不存在或不是文件夹".to_string());
    }

    let mut result = TransferResult {
        done: 0,
        failed: Vec::new(),
        paths: Vec::new(),
    };
    for raw in paths {
        let src = PathBuf::from(&raw);
        let mut dest_path: Option<String> = None;
        let outcome = (|| -> Result<(), String> {
            ensure_under_root(root, &raw)?;
            if paths_equal(root, &raw) {
                return Err("不能移动/复制关联文件夹本身".to_string());
            }
            if !src.exists() {
                return Err("源文件不存在".to_string());
            }
            if src.is_dir() && is_under_dir(&raw, target_dir) {
                return Err("不能把文件夹移动到它自己里面".to_string());
            }
            let name = src
                .file_name()
                .ok_or_else(|| "无法取得条目名称".to_string())?;
            let dest = target.join(name);
            if paths_equal(&dest.to_string_lossy(), &raw) {
                dest_path = Some(raw.clone());
                return Ok(());
            }
            if src.is_dir()
                && (paths_equal(target_dir, &raw)
                    || is_under_dir(&raw, target_dir)
                    || is_under_dir(&raw, &dest.to_string_lossy()))
            {
                return Err("不能把文件夹移动到它自己里面".to_string());
            }
            if dest.exists() {
                return Err("目标目录已有同名条目".to_string());
            }
            transfer_one(&src, &dest, move_it)?;
            dest_path = Some(dest.to_string_lossy().into_owned());
            Ok(())
        })();
        match outcome {
            Ok(()) => {
                result.done += 1;
                if let Some(path) = dest_path {
                    result.paths.push(path);
                }
            }
            Err(error) => result.failed.push(TransferFailure { path: raw, error }),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tl-fileops-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_names_with_separators_and_dots() {
        assert!(validate_entry_name("ok folder").is_ok());
        assert!(validate_entry_name("").is_err());
        assert!(validate_entry_name("..").is_err());
        assert!(validate_entry_name("a/b").is_err());
        assert!(validate_entry_name("a:b").is_err());
        assert!(validate_entry_name("name.").is_err());
    }

    #[test]
    fn create_folder_and_refuse_escape_or_duplicate() {
        let root = scratch("create");
        let root_s = root.to_string_lossy().into_owned();
        let made = create_folder(&root_s, &root_s, "新建").unwrap();
        assert!(Path::new(&made).is_dir());
        assert!(create_folder(&root_s, &root_s, "新建").is_err());
        let outside = std::env::temp_dir().to_string_lossy().into_owned();
        assert!(create_folder(&root_s, &outside, "x").is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn move_and_copy_entries_within_root() {
        let root = scratch("move");
        let root_s = root.to_string_lossy().into_owned();
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let file = root.join("a.txt");
        std::fs::write(&file, b"hello").unwrap();

        let moved = transfer_entries(
            &root_s,
            vec![file.to_string_lossy().into_owned()],
            &sub.to_string_lossy(),
            "move",
        )
        .unwrap();
        assert_eq!(moved.done, 1);
        assert!(!file.exists());
        assert!(sub.join("a.txt").exists());
        // 返回成功后的新路径：调用方据此立即入库，不依赖文件夹监视
        assert_eq!(moved.paths, vec![sub.join("a.txt").to_string_lossy().into_owned()]);

        let copied = transfer_entries(
            &root_s,
            vec![sub.join("a.txt").to_string_lossy().into_owned()],
            &root_s,
            "copy",
        )
        .unwrap();
        assert_eq!(copied.done, 1);
        assert!(root.join("a.txt").exists());
        assert!(sub.join("a.txt").exists());
        assert_eq!(copied.paths, vec![root.join("a.txt").to_string_lossy().into_owned()]);

        // 同名不覆盖
        let again = transfer_entries(
            &root_s,
            vec![sub.join("a.txt").to_string_lossy().into_owned()],
            &root_s,
            "copy",
        )
        .unwrap();
        assert_eq!(again.failed.len(), 1);

        // 不能把文件夹移进自己
        let into_self = transfer_entries(
            &root_s,
            vec![sub.to_string_lossy().into_owned()],
            &sub.to_string_lossy(),
            "move",
        )
        .unwrap();
        assert_eq!(into_self.failed.len(), 1);

        std::fs::remove_dir_all(&root).ok();
    }
}
