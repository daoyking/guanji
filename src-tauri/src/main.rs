// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri::RunEvent;

mod modules;
mod db;
mod theme;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            // System info
            modules::system::get_system_info,
            modules::device::get_device_info,
            modules::device::get_hardware_metrics,
            modules::system::get_processes,
            modules::system::kill_process,
            modules::system::clean_memory,
            // File management
            modules::file::scan_all_large_files,
            modules::file::scan_storage_tree,
            modules::file::storage_treemap,
            modules::file::list_large_files,
            modules::file::trash_files,
            modules::file::clean_temp_files,
            modules::file::scan_downloads,
            modules::file::find_duplicates,
            modules::file::find_duplicates_all,
            modules::file::file_get_config,
            modules::file::file_set_scan_dirs,
            modules::file::file_set_ignore_dirs,
            modules::file::sunburst_segments,
            // Deep cleanup rules
            modules::cleaner::scan_clean_items,
            modules::cleaner::apply_clean_items,
            modules::cleaner::custom_clean_scan,
            // Startup items + privacy cleanup
            modules::startup::list_startup_items,
            modules::startup::disable_startup_item,
            modules::startup::enable_startup_item,
            modules::privacy::scan_privacy_items,
            modules::privacy::clean_privacy_items,
            // Item-level AI explanation
            modules::explain::explain_item_ai,
            modules::explain::explain_item_context,
            modules::explain::explain_delete_advice,
            // Application manager
            modules::apps::list_installed_apps,
            modules::apps::inspect_app,
            modules::apps::launch_app,
            modules::apps::cleanup_app_data,
            modules::apps::uninstall_app,
            // Package managers (Homebrew / npm / pip / cargo)
            modules::packages::list_package_managers,
            modules::packages::scan_packages,
            modules::packages::uninstall_package,
            modules::packages::uninstall_packages,
            // Database operations (memories & settings)
            db::list_memories,
            db::add_memory,
            db::delete_memory,
            db::get_setting,
            db::set_setting,
            db::list_settings,
            db::list_operations,
            db::operations_summary,
            db::clear_operations,
            // Model management
            modules::model::list_ollama_models,
            modules::model::pull_ollama_model,
            modules::model::delete_ollama_model,
            // Cloud model providers (OpenAI-compatible)
            modules::provider::provider_list,
            modules::provider::provider_save,
            modules::provider::provider_delete,
            modules::provider::provider_list_models,
            modules::provider::provider_test,
            // Scheduled tasks
            modules::tasks::list_tasks,
            modules::tasks::add_task,
            modules::tasks::delete_task,
            modules::tasks::toggle_task,
            modules::tasks::run_now,
            // Service health probes
            modules::service::list_services,
            modules::service::probe_service,
            modules::service::run_all_probes,
            // Clipboard history
            modules::clipboard::clip_list,
            modules::clipboard::clip_add,
            modules::clipboard::clip_toggle_pin,
            modules::clipboard::clip_delete,
            // Memory + AI intent analysis
            modules::memory::mem_list,
            modules::memory::mem_add,
            modules::memory::mem_delete,
            modules::memory::mem_analyze,
            modules::memory::mem_search,
            // Notification system (M7)
            modules::notification::notify_push,
            modules::notification::notify_list,
            modules::notification::notify_clear_read,
            modules::notification::notify_mark_read,
            modules::notification::notify_get_prefs,
            modules::notification::notify_set_prefs,
            // AI Agent orchestration (M8)
            modules::agent::agent_chat,
            modules::agent::agent_model_name,
            modules::agent::agent_list_models,
            modules::agent::agent_probe_model,
            modules::agent::agent_set_model,
            modules::agent::agent_cancel,
            modules::agent::agent_confirm,
            // Butler execution tools (M8.1)
            modules::shell::run_command,
            modules::shell::open_target,
            modules::shell::read_text_file,
            modules::shell::write_text_file,
            modules::reminder::reminder_add,
            modules::reminder::reminder_list,
            modules::reminder::reminder_delete,
            // AI chat history persistence
            modules::chat::chat_history,
            modules::chat::chat_upsert,
            modules::chat::chat_clear,
        ])
        .setup(|app| {
            // Initialize SQLite database —— 必须最先执行，所有持久化功能都依赖它。
            // 注意：Tauri Builder 只保留最后一个 .setup()，多个 setup 会静默覆盖，
            // 曾因拆成两个 setup 导致 init_db 从未执行、全部 DB 功能失效。
            db::init_db().map_err(|e| e.to_string())?;

            // Agent 运行时控制状态（取消 / 破坏性操作确认桥接）
            app.manage(modules::agent::AgentControl::new());

            // Apply persisted theme to webview on startup
            theme::apply_on_startup(app);

            modules::tasks::spawn_task_runner();
            modules::reminder::spawn_reminder_runner(app.handle().clone());
            modules::monitor::spawn_monitor_runner(app.handle().clone());
            modules::auto_clean::spawn_auto_clean_runner(app.handle().clone());

            // 系统托盘 + 关闭窗口隐藏到托盘（仅「退出」菜单才真正退出）
            modules::tray::install_close_to_tray(app);
            modules::tray::install_tray(app)?;
            // 显式唤起主窗口，避免恢复会话时窗口处于隐藏状态导致看起来「切不出来」
            modules::tray::show_main_window(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 关闭窗口后应用隐藏到托盘；macOS 下点 Dock 图标或 Cmd+Tab 回到应用时，
            // 如果没有可见窗口就会表现为「切不过去」，这里主动把主窗口恢复出来。
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen { has_visible_windows, .. } = event {
                if !has_visible_windows {
                    modules::tray::show_main_window(app);
                }
            }
        });
}
