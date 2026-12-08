//! Theme persistence module: read saved theme from DB and apply it
//! to the Tauri webview on startup.

use super::db;
use tauri::Manager;

/// Called once during app startup (inside setup closure).
/// Reads the "theme" setting from SQLite and applies it to all open windows.
pub fn apply_on_startup(app: &tauri::App) {
    // v0.27 一次性迁移：默认使用 MangoDisk 风格暖色浅主题。
    // 必须在注入 JS 之前写回 DB，否则 Rust 注入的 dark class 会在 React 之后再次覆盖。
    if db::get_setting_inner("theme_v27_migrated")
        .unwrap_or_default()
        .is_empty()
    {
        let _ = db::set_setting_inner("theme", "light");
        let _ = db::set_setting_inner("theme_v27_migrated", "1");
    }

    let theme = db::get_setting_inner("theme").unwrap_or_default();
    if !theme.is_empty() {
        apply_to_windows(app, &theme);
    }
}

/// Add/remove `.dark` class on every window's document.
fn apply_to_windows(app: &tauri::App, theme: &str) {
    let is_dark = theme == "dark";
    for (_name, win) in app.webview_windows() {
        // Inject JS directly into the loaded page so the user never sees a flash.
        let js = format!(
            "if(document.documentElement){{document.documentElement.classList.toggle('dark', {})}}",
            is_dark
        );
        let _ = win.eval(&js);
    }
}
