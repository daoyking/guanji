//! 系统托盘：菜单（打开棱镜 / 退出），配合窗口关闭时「隐藏到托盘」的行为，
//! 让应用可以在后台常驻，通过托盘图标重新唤起。

use tauri::{App, AppHandle, Manager, WindowEvent, tray::TrayIconBuilder, menu::Menu, menu::MenuItem};
use tauri::include_image;

/// 显示并聚焦主窗口；托盘菜单、Dock 点击、Cmd+Tab 恢复都走这里。
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// 创建并安装系统托盘图标与菜单。在 setup 中调用一次。
pub fn install_tray(app: &App) -> Result<(), String> {
    let app_handle = app.handle().clone();

    // accelerator 的泛型 A: AsRef<str>，传 None 时编译器无法推断具体类型，需显式标注
    let open = MenuItem::with_id(&app_handle, "open-main", "打开棱镜", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(&app_handle, "quit", "退出", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let menu = Menu::with_items(&app_handle, &[&open, &quit]).map_err(|e| e.to_string())?;

    let tray_builder = TrayIconBuilder::new()
        .menu(&menu)
        .icon(include_image!("icons/icon.png"))
        .tooltip("棱镜 Prism · 点击打开")
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open-main" => show_main_window(app),
            "quit" => {
                app.exit(0);
            }
            _ => {}
        });

    // TrayIcon 是 RAII 句柄：build 后若不持有，立刻 drop 会把托盘图标一起移除。
    // 存进 app state 让它在应用生命周期内常驻。
    let tray = tray_builder.build(app).map_err(|e| e.to_string())?;
    app.manage(tray);
    Ok(())
}

/// 让「关闭窗口」隐藏到托盘而非退出，仅在托盘菜单「退出」时真正退出。
/// 在 setup 中调用，挂到主窗口的 window event 上。
pub fn install_close_to_tray(app: &App) {
    if let Some(window) = app.get_window("main") {
        let win = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { ref api, .. } = event {
                // 隐藏窗口并阻止关闭，转为后台常驻
                api.prevent_close();
                let _ = win.hide();
            }
        });
    }
}
