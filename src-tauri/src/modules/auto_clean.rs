//! 低风险缓存自动清理。
//!
//! 设计原则：默认只动明确白名单里的应用缓存，且必须同时满足
//! 「规则 opt-in + 体积阈值 + 应用未运行 + 24h 无写入 + 7 天冷却 + 每天一次」。
//! 所有删除都只移到废纸篓，写 operations 埋点，并通过系统通知告知用户。
//! 平时由独立 OS 线程执行，不新增前端 invoke 命令，避免 release 优化下命令名丢失的风险。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter};

const KEY_ENABLED: &str = "auto_clean_enabled";
const KEY_THRESHOLD: &str = "auto_clean_threshold_gb";
const KEY_LAST_RUN_DATE: &str = "auto_clean_last_run_date";
const KEY_LAST_RULE: &str = "auto_clean_last_rule_";
const KEY_LAST_REPORT: &str = "auto_clean_last_report";

const DEFAULT_THRESHOLD_GB: f64 = 3.0;
const COOLDOWN_SECS: i64 = 7 * 24 * 3600;
const QUIET_WINDOW: Duration = Duration::from_secs(24 * 3600);
const MAX_ENTRIES_PER_RULE: usize = 20_000;

/// 允许自动清理的路径前缀：必须是明确的应用缓存子目录。
const ALLOWED_PREFIXES: &[&str] = &[
    "~/Library/Caches/",
    "~/.npm/_cacache",
    "~/.cargo/registry/cache",
    "~/.cache/go-build",
];

/// 永久拉黑：即使规则误标为 auto_clean，也绝不自动清理。
const DENIED_PREFIXES: &[&str] = &[
    "~/.cache/huggingface/",
    "~/.ollama/models/",
    "~/Models/",
    "~/Library/Developer/",
    "~/.gradle/",
    "~/.m2/",
    "~/.cargo/git/",
    "~/Library/Application Support/",
    "~/Library/Preferences/",
    "~/Documents/",
    "~/Downloads/",
    "~/Desktop/",
];

/// 规则 id 到进程名线索。长度 >= 4 的关键词用包含匹配，
/// 短关键词（如 go）只做精确匹配，避免 "go" 命中 "Google Chrome"。
const APP_HINTS: &[(&str, &[&str])] = &[
    ("vscode-cache", &["code", "visual studio code"]),
    (
        "jetbrains-cache",
        &["idea", "pycharm", "webstorm", "goland", "clion", "rider", "fleet"],
    ),
    ("electron-cache", &["electron"]),
    ("appstore-cache", &["app store", "appstore", "storekit"]),
    ("itunes-cache", &["itunes", "music", "podcasts"]),
    ("chrome-cache", &["chrome"]),
    ("edge-cache", &["microsoft edge", "msedge"]),
    ("firefox-cache", &["firefox"]),
    ("safari-cache", &["safari"]),
    ("brave-cache", &["brave"]),
    ("arc-cache", &["arc"]),
    ("opera-cache", &["opera"]),
    ("npm-cache", &["npm"]),
    ("yarn-cache", &["yarn"]),
    ("cargo-registry-cache", &["cargo", "rustc"]),
    ("pip-cache", &["pip"]),
    ("go-build-cache", &["go"]),
    ("tencent-cache", &["wechat", "qq", "tencent"]),
];

#[derive(Serialize, Clone, Debug)]
pub struct SkipEntry {
    pub name: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct AutoCleanReport {
    pub ran: bool,
    pub reason: String,
    pub threshold_gb: f64,
    pub candidates: Vec<String>,
    pub cleaned: Vec<String>,
    pub skipped: Vec<SkipEntry>,
    pub freed_bytes: u64,
    pub message: String,
    pub checked_at: String,
}

impl AutoCleanReport {
    fn new(threshold_gb: f64) -> Self {
        Self {
            ran: false,
            reason: String::new(),
            threshold_gb,
            candidates: Vec::new(),
            cleaned: Vec::new(),
            skipped: Vec::new(),
            freed_bytes: 0,
            message: String::new(),
            checked_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        }
    }
}

// ─── 可单独测试的判定逻辑 ────────────────────────────────────────

/// 开关缺省视为开启；只有显式 false 才关闭。
pub fn enabled_flag(value: &str) -> bool {
    let v = value.trim().to_ascii_lowercase();
    v.is_empty() || v == "true" || v == "1" || v == "yes"
}

/// 阈值缺省 3GB，限制在 0.5~100GB，避免误配导致清掉过多缓存。
pub fn parse_threshold_gb(value: &str) -> f64 {
    let gb = value.trim().parse::<f64>().unwrap_or(DEFAULT_THRESHOLD_GB);
    if !gb.is_finite() {
        return DEFAULT_THRESHOLD_GB;
    }
    gb.clamp(0.5, 100.0)
}

/// 路径是否允许参与自动清理：先黑名单，再白名单。
pub fn path_auto_allowed(spec: &str) -> bool {
    if DENIED_PREFIXES.iter().any(|p| spec.starts_with(p)) {
        return false;
    }
    ALLOWED_PREFIXES.iter().any(|p| spec.starts_with(p))
}

/// 规则对应应用是否正在运行。
pub fn app_is_running(rule_id: &str, names: &[String]) -> bool {
    let Some(hints) = APP_HINTS.iter().find(|(id, _)| *id == rule_id).map(|(_, h)| *h) else {
        return false;
    };
    names.iter().any(|name| {
        let low = name.to_ascii_lowercase();
        hints
            .iter()
            .any(|h| low == *h || (h.len() >= 4 && low.contains(h)))
    })
}

/// 24 小时内是否有写入。超大目录保守当作「有写入」跳过，避免长耗时扫描卡住后台线程。
pub fn recently_modified(path: &Path, since: SystemTime, max_entries: usize) -> bool {
    let mut stack = vec![path.to_path_buf()];
    let mut visited = 0usize;
    while let Some(p) = stack.pop() {
        visited += 1;
        if visited > max_entries {
            return true;
        }
        let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
        if let Ok(modified) = meta.modified() {
            if modified >= since {
                return true;
            }
        }
        if meta.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&p) {
                for entry in entries.flatten() {
                    stack.push(entry.path());
                }
            }
        }
    }
    false
}

// ─── 设置读写（同步，供后台线程使用）───────────────────────────────

fn get_setting(key: &str) -> String {
    crate::db::with_db(|conn| {
        let value: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                rusqlite::params![key],
                |row| row.get(0),
            )
            .unwrap_or_default();
        Ok(value)
    })
    .unwrap_or_default()
}

fn set_setting(key: &str, value: &str) {
    let _ = crate::db::with_db(|conn| {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, value],
        )?;
        Ok(())
    });
}

fn running_process_names() -> Vec<String> {
    let mut sys = sysinfo::System::new_all();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, false);
    let mut names: Vec<String> = sys
        .processes()
        .values()
        .map(|p| p.name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names.dedup();
    names
}

// ─── 主流程 ─────────────────────────────────────────────────────

/// 执行一次自动清理检查。可被后台循环调用；重复调用同一天只会跑一次。
pub fn run_auto_clean_once(app: &AppHandle) -> AutoCleanReport {
    let threshold_gb = parse_threshold_gb(&get_setting(KEY_THRESHOLD));
    let mut report = AutoCleanReport::new(threshold_gb);

    if !enabled_flag(&get_setting(KEY_ENABLED)) {
        report.reason = "自动清理已关闭".to_string();
        report.message = report.reason.clone();
        return report;
    }

    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    if get_setting(KEY_LAST_RUN_DATE) == today {
        report.reason = "今天已经执行过检查".to_string();
        report.message = report.reason.clone();
        return report;
    }
    // 先占位，避免同一天并发或崩溃重启后重复清理。
    set_setting(KEY_LAST_RUN_DATE, &today);
    report.ran = true;

    let threshold_bytes = (threshold_gb * 1_000_000_000.0) as u64;
    let since = SystemTime::now().checked_sub(QUIET_WINDOW).unwrap_or(SystemTime::UNIX_EPOCH);
    let now_secs = chrono::Utc::now().timestamp();
    let process_names = running_process_names();
    let mut cleaned_names: Vec<String> = Vec::new();

    for rule in super::cleaner::GENERATED_RULES.iter().filter(|r| r.auto_clean) {
        let mut targets: Vec<(PathBuf, u64)> = Vec::new();
        let mut total = 0u64;

        for spec in rule.paths {
            if !path_auto_allowed(spec) {
                report.skipped.push(SkipEntry {
                    name: rule.name.to_string(),
                    reason: format!("{} 不在自动清理白名单", spec),
                });
                continue;
            }
            let Some(path) = super::cleaner::expand_path(spec) else {
                report.skipped.push(SkipEntry {
                    name: rule.name.to_string(),
                    reason: format!("{} 路径不安全", spec),
                });
                continue;
            };
            if !path.exists() {
                continue;
            }
            let size = crate::modules::dir_size(&path);
            total = total.saturating_add(size);
            targets.push((path, size));
        }

        if total == 0 {
            continue;
        }
        if total < threshold_bytes {
            report.skipped.push(SkipEntry {
                name: rule.name.to_string(),
                reason: format!("低于 {:.1}GB 阈值（当前 {:.2}GB）", threshold_gb, total as f64 / 1e9),
            });
            continue;
        }
        if app_is_running(rule.id, &process_names) {
            report.skipped.push(SkipEntry {
                name: rule.name.to_string(),
                reason: "对应应用正在运行".to_string(),
            });
            continue;
        }
        if targets
            .iter()
            .any(|(p, _)| recently_modified(p, since, MAX_ENTRIES_PER_RULE))
        {
            report.skipped.push(SkipEntry {
                name: rule.name.to_string(),
                reason: "24 小时内仍有写入".to_string(),
            });
            continue;
        }
        let last = get_setting(&format!("{}{}", KEY_LAST_RULE, rule.id))
            .parse::<i64>()
            .unwrap_or(0);
        if now_secs.saturating_sub(last) < COOLDOWN_SECS {
            report.skipped.push(SkipEntry {
                name: rule.name.to_string(),
                reason: "距上次自动清理不足 7 天".to_string(),
            });
            continue;
        }

        report.candidates.push(format!(
            "{}（{:.2}GB）",
            rule.name,
            total as f64 / 1e9
        ));

        let mut succeeded = false;
        for (path, size) in targets {
            match crate::modules::move_to_trash(&path) {
                Ok(()) => {
                    report.freed_bytes = report.freed_bytes.saturating_add(size);
                    succeeded = true;
                }
                Err(e) => report.skipped.push(SkipEntry {
                    name: rule.name.to_string(),
                    reason: format!("移入废纸篓失败：{}", e),
                }),
            }
        }
        if succeeded {
            report.cleaned.push(rule.name.to_string());
            cleaned_names.push(rule.name.to_string());
            set_setting(&format!("{}{}", KEY_LAST_RULE, rule.id), &now_secs.to_string());
        }
    }

    if !cleaned_names.is_empty() {
        let _ = crate::db::record_operation(
            crate::db::operation_actions::AUTO_CLEAN,
            &cleaned_names.join("、"),
            report.freed_bytes,
            "低风险缓存自动清理，已移到废纸篓，可恢复",
        );
    }

    report.message = if report.cleaned.is_empty() {
        format!(
            "本次检查未自动清理：{} 项候选被安全护栏跳过",
            report.skipped.len()
        )
    } else {
        format!(
            "已自动清理 {} 项缓存，释放 {:.1} GB（已移到废纸篓，可恢复）",
            report.cleaned.len(),
            report.freed_bytes as f64 / 1e9
        )
    };

    let _ = app.emit("auto-clean://done", &report);
    if !report.cleaned.is_empty() {
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title("棱镜 · 自动清理完成")
            .body(&report.message)
            .show();
    }
    set_setting(
        KEY_LAST_REPORT,
        &serde_json::to_string(&report).unwrap_or_default(),
    );

    report
}

/// 后台循环：启动 30 秒后先检查一次，之后每 6 小时检查一次。
/// 每天最多实际清理一次由 last_run_date 控制。
pub fn spawn_auto_clean_runner(app: AppHandle) {
    std::thread::Builder::new()
        .name("auto-clean".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(30));
            loop {
                let _ = run_auto_clean_once(&app);
                std::thread::sleep(Duration::from_secs(6 * 3600));
            }
        })
        .expect("failed to spawn auto-clean thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enabled_flag_defaults_to_on() {
        assert!(enabled_flag(""));
        assert!(enabled_flag("true"));
        assert!(enabled_flag("TRUE"));
        assert!(!enabled_flag("false"));
        assert!(!enabled_flag("0"));
    }

    #[test]
    fn threshold_has_safe_defaults() {
        assert_eq!(parse_threshold_gb(""), 3.0);
        assert_eq!(parse_threshold_gb("abc"), 3.0);
        assert_eq!(parse_threshold_gb("8"), 8.0);
        assert_eq!(parse_threshold_gb("999"), 100.0);
        assert_eq!(parse_threshold_gb("0.01"), 0.5);
    }

    #[test]
    fn auto_allowed_paths_are_explicit_cache_dirs() {
        for p in [
            "~/Library/Caches/Google/Chrome",
            "~/Library/Caches/Homebrew",
            "~/.npm/_cacache",
            "~/.cargo/registry/cache",
            "~/.cache/go-build",
        ] {
            assert!(path_auto_allowed(p), "{} 应允许", p);
        }
        for p in [
            "~/.cache",
            "~/.cache/huggingface/hub",
            "~/.ollama/models",
            "~/Models/llm",
            "~/Library/Developer/Xcode/DerivedData",
            "~/Library/Application Support/Google/Chrome/Default/Code Cache",
            "~/.gradle/caches",
            "~/.m2/repository",
            "~/.cargo/git/db",
            "~/Documents/report.pdf",
        ] {
            assert!(!path_auto_allowed(p), "{} 必须拒绝", p);
        }
    }

    #[test]
    fn running_app_detection_avoids_short_name_false_positive() {
        let names = vec![
            "Google Chrome".to_string(),
            "chrome_crashpad_handler".to_string(),
            "Code".to_string(),
        ];
        assert!(app_is_running("chrome-cache", &names));
        assert!(app_is_running("vscode-cache", &names));
        // "go" 只精确匹配，不能被 Google Chrome 误伤。
        assert!(!app_is_running("go-build-cache", &names));
        assert!(!app_is_running("firefox-cache", &names));
        assert!(app_is_running("go-build-cache", &["go".to_string()]));
    }

    #[test]
    fn recently_modified_detects_fresh_file() {
        let dir = std::env::temp_dir().join(format!("prism-auto-clean-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("cache.bin");
        let _ = std::fs::write(&file, b"cache");
        let since = SystemTime::now()
            .checked_sub(Duration::from_secs(60))
            .unwrap_or(SystemTime::UNIX_EPOCH);
        assert!(recently_modified(&dir, since, MAX_ENTRIES_PER_RULE));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auto_clean_rules_match_allowlist() {
        for rule in super::super::cleaner::GENERATED_RULES.iter().filter(|r| r.auto_clean) {
            assert!(rule.paths.iter().all(|p| path_auto_allowed(p)), "规则 {} 路径不合规", rule.id);
        }
    }
}
