//! Database layer using SQLite (via rusqlite bundled)
use rusqlite::{Connection, Result as SqlResult};
use serde::Serialize;
use std::sync::{Mutex, OnceLock};

static DB: OnceLock<Mutex<Connection>> = OnceLock::new();

#[derive(Serialize, Clone, Debug)]
pub struct MemoryItem {
    pub id: i64,
    pub content: String,
    pub created_at: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct AppSettings {
    pub key: String,
    pub value: String,
}

/// 一条操作历史记录（清理/卸载/删除等可追溯动作）
#[derive(Serialize, Clone, Debug)]
pub struct OperationItem {
    pub id: i64,
    pub action: String,
    pub target: String,
    pub freed_bytes: i64,
    pub detail: String,
    pub created_at: String,
}

/// Initialize the database (call once at app startup)
pub fn init_db() -> Result<(), Box<dyn std::error::Error>> {
    let db_path = dirs::data_dir()
        .or_else(dirs::state_dir)
        .unwrap_or_else(|| dirs::cache_dir().unwrap_or_default());
    let guanji_dir = db_path.join("guanji");
    std::fs::create_dir_all(&guanji_dir)?;
    let conn_path = guanji_dir.join("db.sqlite3");
    let conn = Connection::open(conn_path)?;
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS memories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            command TEXT NOT NULL,
            schedule TEXT NOT NULL DEFAULT 'daily',
            enabled INTEGER NOT NULL DEFAULT 1,
            last_run TEXT,
            next_run TEXT
        );
        CREATE TABLE IF NOT EXISTS clip_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            content TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'text',
            created_at REAL NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS reminders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message TEXT NOT NULL,
            remind_at TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            fired INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
            id TEXT PRIMARY KEY,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            traces TEXT NOT NULL DEFAULT '[]',
            steps INTEGER,
            model TEXT,
            time TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS model_providers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            base_url TEXT NOT NULL,
            api_key TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS operations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL,
            target TEXT NOT NULL,
            freed_bytes INTEGER NOT NULL DEFAULT 0,
            detail TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_operations_created ON operations(created_at DESC);
        ",
    )?;
    // 幂等 migration：老库的 memories 表可能缺少 tag/summary 列。
    // mem_add / 经验沉淀 / 语义搜索都依赖这两列，缺列会导致运行时 SQL 报错。
    {
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(memories)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<SqlResult<Vec<_>>>()?;
        if !cols.iter().any(|c| c == "tag") {
            conn.execute("ALTER TABLE memories ADD COLUMN tag TEXT", [])?;
        }
        if !cols.iter().any(|c| c == "summary") {
            conn.execute("ALTER TABLE memories ADD COLUMN summary TEXT", [])?;
        }
    }
    DB.set(Mutex::new(conn))
        .map_err(|_| "Database already initialized".to_string())?;
    Ok(())
}

pub(crate) fn with_db<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&Connection) -> Result<R, rusqlite::Error>,
{
    let conn = DB.get().ok_or("Database not initialized")?;
    let guard = conn.lock().map_err(|e| e.to_string())?;
    f(&guard).map_err(|e| e.to_string())
}

/// Synchronous getter for theme (used at startup before event loop)
pub fn set_setting_inner(key: &str, value: &str) -> Result<(), String> {
    with_db(|conn| {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (:key, :value)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, value],
        )?;
        Ok(())
    })
    .map_err(|e| e.to_string())
}

pub fn get_setting_inner(key: &str) -> Result<String, String> {
    let conn = DB.get().ok_or("Database not initialized")?;
    let guard = conn.lock().map_err(|e| e.to_string())?;
    guard.query_row(
        "SELECT value FROM settings WHERE key = :key",
        rusqlite::params![key],
        |row| row.get(0),
    )
    .or_else(|_| Ok(String::new()))
}
// ─── Memories ───────────────────────────────────────────────

#[tauri::command]
pub async fn list_memories() -> Result<Vec<MemoryItem>, String> {
    tokio::task::spawn_blocking(|| {
        with_db(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, content, created_at FROM memories ORDER BY created_at DESC LIMIT 50",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(MemoryItem {
                    id: row.get(0)?,
                    content: row.get(1)?,
                    created_at: row.get(2)?,
                })
            })?;
            rows.collect::<SqlResult<Vec<_>>>()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn add_memory(content: String) -> Result<i64, String> {
    tokio::task::spawn_blocking(move || {
        with_db(|conn| {
            let mut stmt = conn.prepare(
                "INSERT INTO memories (content) VALUES (:content)",
            )?;
            let id = stmt.insert(rusqlite::params![content])?;
            Ok(id)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_memory(id: i64) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        with_db(|conn| {
            conn.execute("DELETE FROM memories WHERE id = :id", rusqlite::params![id])?;
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ─── Settings ───────────────────────────────────────────────

#[tauri::command]
pub async fn get_setting(key: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        with_db(|conn| {
            conn.query_row(
                "SELECT value FROM settings WHERE key = :key",
                rusqlite::params![key],
                |row| row.get(0),
            )
            .or_else(|_| Ok(String::new()))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_setting(key: String, value: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        with_db(|conn| {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (:key, :value)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                rusqlite::params![&key, &value],
            )?;
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_settings() -> Result<Vec<AppSettings>, String> {
    tokio::task::spawn_blocking(|| {
        with_db(|conn| {
            let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
            let rows = stmt.query_map([], |row| Ok(AppSettings {
                key: row.get(0)?,
                value: row.get(1)?,
            }))?;
            rows.collect::<SqlResult<Vec<_>>>()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ─── Operations（操作历史）─────────────────────────────────

/// action 的稳定标识。埋点统一用这些常量，避免各处字符串漂移。
pub mod operation_actions {
    pub const TRASH_FILES: &str = "trash_files";
    pub const CLEAN_TEMP: &str = "clean_temp";
    pub const UNINSTALL_APP: &str = "uninstall_app";
    pub const CLEAN_APP_DATA: &str = "clean_app_data";
    pub const CLEAN_MEMORY: &str = "clean_memory";
    pub const DEEP_CLEAN: &str = "deep_clean";
    pub const STARTUP_DISABLE: &str = "startup_disable";
    pub const STARTUP_ENABLE: &str = "startup_enable";
    pub const PRIVACY_CLEAN: &str = "privacy_clean";
    pub const AUTO_CLEAN: &str = "auto_clean";
    pub const PACKAGE_UNINSTALL: &str = "package_uninstall";
}

/// 把 action 映射成中文短标签，供前端展示兜底（前端也可自行覆盖）。
#[cfg(test)]
pub fn operation_label(action: &str) -> &'static str {
    match action {
        operation_actions::TRASH_FILES => "删除文件",
        operation_actions::CLEAN_TEMP => "清理缓存",
        operation_actions::UNINSTALL_APP => "卸载应用",
        operation_actions::CLEAN_APP_DATA => "清理应用数据",
        operation_actions::CLEAN_MEMORY => "整理内存",
        operation_actions::DEEP_CLEAN => "深度清理",
        operation_actions::STARTUP_DISABLE => "禁用启动项",
        operation_actions::STARTUP_ENABLE => "恢复启动项",
        operation_actions::PRIVACY_CLEAN => "隐私清理",
        operation_actions::AUTO_CLEAN => "自动清理",
        operation_actions::PACKAGE_UNINSTALL => "卸载开发包",
        _ => "其他操作",
    }
}

/// 同步写一条操作记录。埋点失败不影响主流程，调用方可忽略返回值。
/// 用同步实现是为了能在同步 command（如 trash_files / uninstall_app）里直接调用。
pub(crate) fn record_operation(
    action: &str,
    target: &str,
    freed_bytes: u64,
    detail: &str,
) -> Result<(), String> {
    with_db(|conn| {
        conn.execute(
            "INSERT INTO operations (action, target, freed_bytes, detail) VALUES (:a, :t, :f, :d)",
            rusqlite::params![action, target, freed_bytes as i64, detail],
        )?;
        Ok(())
    })
}

#[tauri::command]
pub async fn list_operations(limit: i64) -> Result<Vec<OperationItem>, String> {
    let cap = if limit <= 0 { 100 } else { limit.min(1000) };
    tokio::task::spawn_blocking(move || {
        with_db(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, action, target, freed_bytes, detail, created_at \
                 FROM operations ORDER BY id DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map([cap], |row| {
                Ok(OperationItem {
                    id: row.get(0)?,
                    action: row.get(1)?,
                    target: row.get(2)?,
                    freed_bytes: row.get(3)?,
                    detail: row.get(4)?,
                    created_at: row.get(5)?,
                })
            })?;
            rows.collect::<SqlResult<Vec<_>>>()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 累计释放量与记录条数，供历史页顶部统计。
#[tauri::command]
pub async fn operations_summary() -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(|| {
        with_db(|conn| {
            let total_bytes: i64 = conn.query_row(
                "SELECT COALESCE(SUM(freed_bytes), 0) FROM operations", [], |r| r.get(0))?;
            let total_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM operations", [], |r| r.get(0))?;
            Ok(serde_json::json!({
                "total_bytes": total_bytes,
                "total_count": total_count,
            }))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clear_operations() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        with_db(|conn| {
            conn.execute("DELETE FROM operations", [])?;
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_labels_are_stable() {
        assert_eq!(operation_label("trash_files"), "删除文件");
        assert_eq!(operation_label("clean_temp"), "清理缓存");
        assert_eq!(operation_label("uninstall_app"), "卸载应用");
        assert_eq!(operation_label("clean_memory"), "整理内存");
        assert_eq!(operation_label("deep_clean"), "深度清理");
        assert_eq!(operation_label("startup_disable"), "禁用启动项");
        assert_eq!(operation_label("startup_enable"), "恢复启动项");
        assert_eq!(operation_label("privacy_clean"), "隐私清理");
        assert_eq!(operation_label("unknown_action"), "其他操作");
    }
}
