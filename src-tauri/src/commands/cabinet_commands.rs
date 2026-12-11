use crate::db::Database;
use crate::models::{Cabinet, ItemWithTags};
use crate::services::cabinet_service;
use crate::services::item_service;
use crate::services::watch_runtime::FolderWatchHub;
use tauri::{AppHandle, Manager, State};

/// 关联柜的文件夹状态在锁外探测（离线盘可能较慢）；读取走只读连接池，不与后台写事务争锁。
#[tauri::command(async)]
pub fn get_cabinets(db: State<Database>) -> Result<Vec<Cabinet>, String> {
    let mut cabinets = {
        let ro = db.query_conn()?;
        cabinet_service::get_cabinets(ro.conn())?
    };
    for cabinet in &mut cabinets {
        if let Some(folder) = &cabinet.folder_path {
            cabinet.folder_state = Some(cabinet_service::folder_state(folder).to_string());
        }
    }
    Ok(cabinets)
}

/// 关联（folder 为路径）或解除（folder 为 null）文件夹，随后重载监视：关联后立即后台同步。
#[tauri::command(async)]
pub fn set_cabinet_folder(
    app: AppHandle,
    db: State<Database>,
    id: i64,
    folder: Option<String>,
) -> Result<(), String> {
    {
        let conn = db.get_conn();
        cabinet_service::set_cabinet_folder(&conn, id, folder.as_deref())?;
    }
    app.state::<FolderWatchHub>().reload(&app);
    Ok(())
}

#[tauri::command]
pub fn add_cabinet(db: State<Database>, name: String, color: String) -> Result<Cabinet, String> {
    let conn = db.get_conn();
    cabinet_service::add_cabinet(&conn, &name, &color)
}

/// 设置父柜（parentId 为 null 移到顶层）；防环与「关联文件夹柜只能是叶子」由服务层校验。
#[tauri::command]
pub fn set_cabinet_parent(db: State<Database>, id: i64, parent_id: Option<i64>) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::set_cabinet_parent(&conn, id, parent_id)
}

#[tauri::command]
pub fn reorder_cabinets(db: State<Database>, ids: Vec<i64>) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::reorder_cabinets(&conn, &ids)
}

#[tauri::command]
pub fn update_cabinet(
    db: State<Database>,
    id: i64,
    name: String,
    color: String,
) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::update_cabinet(&conn, id, &name, &color)
}

#[tauri::command]
pub fn remove_cabinet(app: AppHandle, db: State<Database>, id: i64) -> Result<(), String> {
    let was_linked = {
        let conn = db.get_conn();
        let was_linked = cabinet_service::bound_folders(&conn)?
            .iter()
            .any(|(cabinet_id, _)| *cabinet_id == id);
        cabinet_service::remove_cabinet(&conn, id)?;
        was_linked
    };
    if was_linked {
        app.state::<FolderWatchHub>().reload(&app);
    }
    Ok(())
}

#[tauri::command]
pub fn add_item_to_cabinet(
    db: State<Database>,
    cabinet_id: i64,
    item_id: i64,
) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::add_item_to_cabinet(&conn, cabinet_id, item_id)
}

#[tauri::command]
pub fn remove_item_from_cabinet(
    db: State<Database>,
    cabinet_id: i64,
    item_id: i64,
) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::remove_item_from_cabinet(&conn, cabinet_id, item_id)
}

/// 批量将项目加入文件柜（整批一个事务，幂等）
#[tauri::command(async)]
pub fn add_items_to_cabinet(
    db: State<Database>,
    cabinet_id: i64,
    item_ids: Vec<i64>,
) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::add_items_to_cabinet(&conn, cabinet_id, &item_ids)
}

/// 批量从文件柜移除项目（500 分块多条 IN 语句 + 单事务，整体原子）
#[tauri::command(async)]
pub fn remove_items_from_cabinet(
    db: State<Database>,
    cabinet_id: i64,
    item_ids: Vec<i64>,
) -> Result<(), String> {
    let conn = db.get_conn();
    cabinet_service::remove_items_from_cabinet(&conn, cabinet_id, &item_ids)
}

/// 各文件柜成员计数（轻量只读连接池查询，侧栏徽标热路径，不做对账与图标补齐）
#[tauri::command]
pub fn get_cabinet_item_counts(db: State<Database>) -> Result<Vec<(i64, i64)>, String> {
    let ro = db.query_conn()?;
    cabinet_service::get_cabinet_item_counts(ro.conn())
}

// 与 get_items 对等：列表读取已纯读化，经只读连接池并发读取。
#[tauri::command(async)]
pub fn get_cabinet_items(
    app: AppHandle,
    db: State<Database>,
    cabinet_id: i64,
    include_visuals: Option<bool>,
    include_descendants: Option<bool>,
) -> Result<Vec<ItemWithTags>, String> {
    let mut items = {
        let ro = db.query_conn()?;
        cabinet_service::get_cabinet_items(ro.conn(), cabinet_id, include_descendants.unwrap_or(true))?
    };
    if include_visuals.unwrap_or(true) {
        item_service::fill_visuals(&app, &mut items);
    }
    crate::services::asset_scope::allow_items(&app, &items);
    Ok(items)
}

// ---------------------------------------------------------------------------
// 关联文件夹内的文件操作：新建文件夹 / 剪切移动 / 复制粘贴
// 仅对「绑定了磁盘文件夹」的文件柜开放，后端强制校验路径必须位于该根之内。
// ---------------------------------------------------------------------------

fn cabinet_root(conn: &rusqlite::Connection, cabinet_id: i64) -> Result<String, String> {
    let folder: Option<String> = conn
        .query_row(
            "SELECT folder_path FROM cabinets WHERE id = ?1",
            [cabinet_id],
            |row| row.get(0),
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => {
                format!("文件柜不存在（id {cabinet_id}）")
            }
            other => other.to_string(),
        })?;
    folder
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| "该文件柜没有绑定磁盘文件夹，不能直接管理文件".to_string())
}

/// 文件操作后立即把受影响的路径入库（文件夹会连同子项一起展开）：
/// 不依赖「文件夹监视」是否开启，操作结果马上能在列表里看到。
fn import_under_root(db: &Database, root: &str, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    let mut expanded: Vec<String> = Vec::new();
    for path in paths {
        let as_path = std::path::PathBuf::from(&path);
        expanded.push(path);
        if as_path.is_dir() {
            let (children, _) =
                crate::services::import_paths::walk_folder_entries(&as_path, 50_000, true);
            expanded.extend(children);
        }
    }
    let hide: Vec<String> = expanded
        .iter()
        .filter(|path| crate::commands::object_preview_commands::is_under_dir(root, path))
        .cloned()
        .collect();
    let _ = item_service::add_items_with_context(
        db,
        expanded,
        item_service::AddItemsContext {
            hide_from_all_paths: hide,
            cabinet_id: None,
            tag_ids: Vec::new(),
        },
    );
}

/// 在关联文件夹内新建子文件夹，返回新路径。
#[tauri::command]
pub fn create_folder_in_cabinet(
    db: State<Database>,
    cabinet_id: i64,
    dir: String,
    name: String,
) -> Result<String, String> {
    let root = {
        let conn = db.get_conn();
        cabinet_root(&conn, cabinet_id)?
    };
    let made = crate::services::file_ops_service::create_folder(&root, &dir, &name)?;
    import_under_root(&db, &root, vec![made.clone()]);
    Ok(made)
}

/// 把条目移动/复制到关联文件夹内的目标目录（mode: move | copy）。
#[tauri::command(async)]
pub fn transfer_cabinet_entries(
    db: State<Database>,
    cabinet_id: i64,
    paths: Vec<String>,
    target_dir: String,
    mode: String,
) -> Result<crate::services::file_ops_service::TransferResult, String> {
    let root = {
        let conn = db.get_conn();
        cabinet_root(&conn, cabinet_id)?
    };
    let result = crate::services::file_ops_service::transfer_entries(&root, paths, &target_dir, &mode)?;
    import_under_root(&db, &root, result.paths.clone());
    Ok(result)
}
