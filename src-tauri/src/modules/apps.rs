//! Application manager: scan installed apps, launch, clean app data, uninstall.
//! All destructive operations move to Trash (recoverable), never permanent delete.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize, Clone, Debug)]
pub struct AppEntry {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size_mb: f64,
    /// 关联用户数据（容器/缓存/偏好等）实测大小
    pub data_size_mb: f64,
    /// app 包 + 关联数据，与 MangoDisk「估算大小」口径一致
    pub total_size_mb: f64,
    pub category: String,
    /// 是否有进程正在从该 .app 内运行
    pub running: bool,
    /// 系统内置应用（bundle id 为 com.apple.*）不允许卸载
    pub uninstallable: bool,
    /// 是否需要管理员权限（root 属主或在 /System 下）
    pub needs_admin: bool,
    /// 版本号 CFBundleShortVersionString
    pub version: String,
    /// 最近使用日期（YYYY-MM-DD，读不到为空）
    pub last_used: String,
    /// 安装日期（YYYY-MM-DD，读不到为空）
    pub install_date: String,
}

/// 卸载前只读检查结果：每一项都是明确归属该应用的真实路径。
#[derive(Serialize, Clone, Debug)]
pub struct AppDataItem {
    pub path: String,
    pub name: String,
    pub size_mb: f64,
    /// 缓存 / 容器数据 / 偏好设置 / 应用数据 / 日志 / 其他
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct AppInspect {
    pub app_path: String,
    pub app_size_mb: f64,
    pub data_items: Vec<AppDataItem>,
    pub data_size_mb: f64,
    pub running: bool,
    pub uninstallable: bool,
    pub notes: Vec<String>,
}

const MB: u64 = 1_000_000;

/// 一次刷新进程表，取出所有可执行文件路径，用于判断应用是否正在运行。
fn running_app_exes() -> Vec<PathBuf> {
    let mut sys = sysinfo::System::new_all();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, false);
    let mut exes: Vec<PathBuf> = sys
        .processes()
        .values()
        .filter_map(|p| p.exe().map(|e| e.to_path_buf()))
        .collect();
    exes.sort();
    exes.dedup();
    exes
}

/// 只要有进程可执行文件位于该 .app 包内，就认为应用正在运行。
fn app_is_running(exes: &[PathBuf], app_path: &Path) -> bool {
    let Ok(canon) = app_path.canonicalize() else { return false };
    exes.iter().any(|exe| exe.starts_with(&canon))
}

/// 系统内置应用不允许卸载，用户自己装的应用允许。
fn is_uninstallable(bundle_id: &str, path: &Path) -> bool {
    if let Some(home) = dirs::home_dir() {
        if path.starts_with(home.join("Applications")) {
            return true;
        }
    }
    !bundle_id.is_empty() && !bundle_id.starts_with("com.apple.")
}

/// 把关联数据路径归类成用户能看懂的用途。
fn kind_from_path(path: &Path) -> &'static str {
    let s = path.to_string_lossy();
    if s.contains("/Caches/") {
        "缓存"
    } else if s.contains("/Containers/") || s.contains("/Group Containers/") {
        "容器数据"
    } else if s.contains("/Preferences") {
        "偏好设置"
    } else if s.contains("/Application Support/") {
        "应用数据"
    } else if s.contains("/Logs/") {
        "日志"
    } else {
        "其他"
    }
}

/// 应用候选目录：系统 + 用户。只取一级 .app，不递归。
fn app_directories() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from("/Applications")];
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join("Applications"));
    }
    dirs
}

/// 应用元数据：名称、bundle id、版本号。
/// 用 plutil 一次把 Info.plist 转成 JSON 解析（PlistBuddy 多条 Print 拼进一个 -c 会全部读失败）。
#[derive(Clone, Debug, Default)]
struct AppMeta {
    name: String,
    bundle_id: String,
    version: String,
}

fn read_plist(app: &Path) -> AppMeta {
    let plist = app.join("Contents/Info.plist");
    let fallback = app.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if !plist.exists() {
        return AppMeta { name: fallback, ..Default::default() };
    }
    let out = Command::new("plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&plist)
        .output();
    let json = match out {
        Ok(o) if o.status.success() => o.stdout,
        _ => return AppMeta { name: fallback, ..Default::default() },
    };
    let v: serde_json::Value = match serde_json::from_slice(&json) {
        Ok(v) => v,
        Err(_) => return AppMeta { name: fallback, ..Default::default() },
    };
    let s = |key: &str| v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string();
    AppMeta {
        name: {
            let display = s("CFBundleDisplayName");
            let name = s("CFBundleName");
            if !display.is_empty() { display } else if !name.is_empty() { name } else { fallback }
        },
        bundle_id: s("CFBundleIdentifier"),
        version: {
            let short = s("CFBundleShortVersionString");
            if short.is_empty() { s("CFBundleVersion") } else { short }
        },
    }
}

/// 文件/目录的创建或修改时间 → YYYY-MM-DD（读不到返回空）
fn date_label(path: &Path) -> String {
    use std::time::UNIX_EPOCH;
    let meta = match fs::metadata(path) { Ok(m) => m, Err(_) => return String::new() };
    let secs = meta.created().or_else(|_| meta.modified()).ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    if secs <= 0 { return String::new(); }
    let days = secs.div_euclid(86400);
    // _days_to_date: 1970-01-01 起的天数 → (年, 月, 日)
    let (y, m, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// Howard Hinnant 的 civil_from_days 算法（无第三方依赖）
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 最近使用：从 Saved Application State / 容器修改时间近似，取不到用安装日期
fn last_used_date(app: &Path, bundle_id: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let lib = home.join("Library");
        let mut candidates = vec![
            lib.join("Saved Application State").join(format!("{}.savedState", bundle_id)),
            lib.join("Containers").join(bundle_id),
        ];
        if !bundle_id.is_empty() {
            candidates.push(lib.join("Application Support").join(bundle_id));
        }
        for p in candidates {
            let label = date_label(&p);
            if !label.is_empty() { return label; }
        }
    }
    date_label(app)
}

/// 是否需要管理员权限：.app 属主为 root，或位于 /System /Library 下
fn needs_admin(path: &Path) -> bool {
    let s = path.to_string_lossy();
    if s.starts_with("/System/") || s.starts_with("/Library/") { return true; }
    match fs::metadata(path) {
        Ok(m) => {
            use std::os::unix::fs::MetadataExt;
            m.uid() == 0
        }
        Err(_) => false,
    }
}

fn categorize(bundle_id: &str, name: &str) -> String {
    let s = format!("{} {}", bundle_id.to_lowercase(), name.to_lowercase());
    let has = |keys: &[&str]| keys.iter().any(|k| s.contains(k));

    if has(&["wechat", "weixin", "tencent", "qq", "telegram", "slack", "discord", "zoom", "feishu", "dingtalk", "message", "mail", "chat", "whatsapp", "微信", "钉钉", "飞书", "QQ"]) {
        "Communication".into()
    } else if has(&["xcode", "vscode", "visual studio", "terminal", "iterm", "git", "jetbrains", "goland", "pycharm", "sublime", "atom", "docker", "developer", "code"]) {
        "Development".into()
    } else if has(&["chrome", "safari", "firefox", "edge", "browser", "browser", "netflix", "spotify", "music", "video", "game", "steam", "bilibili", "youtube", "player"]) {
        "Entertainment".into()
    } else if has(&["office", "word", "excel", "powerpoint", "notion", "obsidian", "note", "calendar", "wps", "figma", "sketch", "pdf", "typora"]) {
        "Productivity".into()
    } else if has(&["cleaner", "manager", "monitor", "utility", "tool", "download", "compress", "unarchiver"]) {
        "Utility".into()
    } else {
        "Other".into()
    }
}

/// 扫描已安装应用（系统 /Applications + ~/Applications）
#[tauri::command]
pub fn list_installed_apps() -> Result<Vec<AppEntry>, String> {
    let mut apps = Vec::new();
    // 进程表只刷新一次，避免每个应用都扫一遍系统进程。
    let exes = running_app_exes();
    for dir in app_directories() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue, // 目录不存在或无权限，跳过
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("app") {
                continue;
            }
            if !path.is_dir() {
                continue;
            }
            let meta = read_plist(&path);
            if meta.name.is_empty() {
                continue;
            }
            // 与 MangoDisk 对齐：app 包 + 关联数据都用完整递归统计，不再限制深度。
            // 40+ 应用一次扫描仍在秒级（macOS APFS metadata 缓存）。
            let data_size_mb: f64 = app_data_candidates(&meta.name, &meta.bundle_id)
                .into_iter()
                .filter(|p| p.exists())
                .map(|p| crate::modules::dir_size(&p) as f64 / MB as f64)
                .sum();
            let app_size_mb = crate::modules::dir_size(&path) as f64 / MB as f64;
            let category = categorize(&meta.bundle_id, &path.file_name()
                .map(|s| s.to_string_lossy().to_string()).unwrap_or_default());
            let install_date = date_label(&path);
            apps.push(AppEntry {
                id: if meta.bundle_id.is_empty() { meta.name.clone() } else { meta.bundle_id.clone() },
                name: meta.name,
                path: path.to_string_lossy().to_string(),
                size_mb: app_size_mb,
                data_size_mb,
                total_size_mb: app_size_mb + data_size_mb,
                category,
                running: app_is_running(&exes, &path),
                uninstallable: is_uninstallable(&meta.bundle_id, &path),
                needs_admin: needs_admin(&path),
                version: meta.version,
                last_used: last_used_date(&path, &meta.bundle_id),
                install_date,
            });
        }
    }
    apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(apps)
}

/// 卸载前只读检查：列出真实存在的关联数据项，不修改任何文件。
#[tauri::command]
pub fn inspect_app(path: String) -> Result<AppInspect, String> {
    let app = PathBuf::from(&path);
    if !app.exists() || !app.is_dir() || app.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err("无效的应用路径".into());
    }
    let canonical = app.canonicalize().unwrap_or_else(|_| app.clone());
    let meta = read_plist(&canonical);

    let data_items: Vec<AppDataItem> = app_data_candidates(&meta.name, &meta.bundle_id)
        .into_iter()
        .filter(|p| p.exists())
        .map(|p| AppDataItem {
            path: p.to_string_lossy().to_string(),
            name: p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default(),
            size_mb: crate::modules::dir_size(&p) as f64 / MB as f64,
            kind: kind_from_path(&p).to_string(),
        })
        .collect();
    let data_size_mb = data_items.iter().map(|i| i.size_mb).sum();
    let running = app_is_running(&running_app_exes(), &canonical);
    let uninstallable = is_uninstallable(&meta.bundle_id, &canonical);

    let mut notes: Vec<String> = Vec::new();
    if running {
        notes.push("应用正在运行，请先退出再卸载".to_string());
    }
    if !uninstallable {
        notes.push("系统内置应用，棱镜不允许卸载".to_string());
    }

    Ok(AppInspect {
        app_path: canonical.to_string_lossy().to_string(),
        app_size_mb: crate::modules::dir_size(&canonical) as f64 / MB as f64,
        data_items,
        data_size_mb,
        running,
        uninstallable,
        notes,
    })
}

/// 打开应用（用系统 open，走 LaunchServices）
#[tauri::command]
pub fn launch_app(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("应用不存在".into());
    }
    Command::new("open")
        .arg(&p)
        .spawn()
        .map_err(|e| format!("启动失败: {}", e))?;
    Ok(())
}

/// 收集明确归属该应用的用户数据路径（均在 ~/Library 下）。
/// 只用 bundle id / 应用名做精确匹配，避免误删其他应用数据。
fn app_data_candidates(app_name: &str, bundle_id: &str) -> Vec<PathBuf> {
    let home = match dirs::home_dir() {
        Some(h) => h,
        None => return Vec::new(),
    };
    let lib = home.join("Library");
    let mut v: Vec<PathBuf> = Vec::new();

    // bundle id 精确的容器/缓存目录
    if !bundle_id.is_empty() && !bundle_id.contains('/') {
        for base in [
            "Containers", "Group Containers", "Caches", "Saved Application State",
            "HTTPStorages", "WebKit", "Application Scripts", "Autosave Information",
        ] {
            v.push(lib.join(base).join(bundle_id));
        }
        v.push(lib.join("Application Support").join(bundle_id));
        v.push(lib.join("Logs").join(bundle_id));
        v.push(lib.join("Preferences").join(format!("{}.plist", bundle_id)));
        v.push(lib.join("LaunchAgents").join(format!("{}.plist", bundle_id)));
    }
    // Group Containers 实际名是 <team-id>.<bundle-id>（如 5A4RE8SF68.com.tencent.xinWeChat），
    // 精确路径匹配不到，需按后缀扫描。微信等应用的主要数据都在这里。
    if !bundle_id.is_empty() && !bundle_id.contains('/') {
        let suffix = format!(".{}", bundle_id);
        if let Ok(rd) = fs::read_dir(lib.join("Group Containers")) {
            for e in rd.flatten() {
                let n = e.file_name();
                let n = n.to_string_lossy();
                if n.ends_with(&suffix) && e.path().is_dir() {
                    v.push(e.path());
                }
            }
        }
    }
    // 应用名目录（部分老应用不用 bundle id 命名）
    if !app_name.is_empty() && !app_name.contains('/') {
        for base in ["Application Support", "Caches", "Logs"] {
            v.push(lib.join(base).join(app_name));
        }
    }
    // ByHost 偏好：文件名以 bundle id 开头
    if !bundle_id.is_empty() {
        if let Ok(rd) = fs::read_dir(lib.join("Preferences/ByHost")) {
            let prefix = format!("{}.", bundle_id);
            for e in rd.flatten() {
                if e.file_name().to_string_lossy().starts_with(&prefix) {
                    v.push(e.path());
                }
            }
        }
    }
    v.sort();
    v.dedup();
    v
}

/// 清理单个应用的用户数据（容器/缓存/偏好），移到废纸篓可恢复。
/// 只清理明确属于该应用且位于 ~/Library 下的目录，不碰应用本体。
#[tauri::command]
pub fn cleanup_app_data(path: String) -> Result<String, String> {
    let app = PathBuf::from(&path);
    if !app.exists() || !app.is_dir() {
        return Err("应用不存在".into());
    }
    let meta = read_plist(&app);
    if meta.bundle_id.is_empty() && meta.name.is_empty() {
        return Err("无法识别应用标识".into());
    }

    let candidates = app_data_candidates(&meta.name, &meta.bundle_id);
    let mut freed = 0u64;
    let mut count = 0usize;
    let mut fails = Vec::new();
    for dir in candidates {
        if !dir.exists() {
            continue;
        }
        let size = crate::modules::dir_size(&dir);
        match crate::modules::move_to_trash(&dir) {
            Ok(_) => {
                freed += size;
                count += 1;
            }
            Err(e) => fails.push(format!("{}: {}", dir.file_name().unwrap_or_default().to_string_lossy(), e)),
        }
    }

    let msg = format!(
        "已把 {} 项应用数据移到废纸篓，释放约 {:.1} MB（可从废纸篓恢复）{}",
        count,
        freed as f64 / MB as f64,
        if fails.is_empty() { String::new() } else { format!("\n失败 {} 项：{}", fails.len(), fails.join("; ")) }
    );
    // 埋点：记录本次应用数据清理
    if count > 0 {
        let label = if meta.name.is_empty() { meta.bundle_id.clone() } else { meta.name.clone() };
        let _ = crate::db::record_operation(
            crate::db::operation_actions::CLEAN_APP_DATA,
            &label,
            freed,
            &format!("{} 项应用数据，可恢复", count),
        );
    }
    Ok(msg)
}

/// 从程序坞移除指向该应用的图标（含分隔占位）。返回是否实际改动。
/// 直接改 plist 后重启 Dock；cfprefsd 缓存也一并失效，避免改动被回滚。
fn remove_dock_icon(app_path: &Path) -> Result<bool, String> {
    let canonical = app_path.canonicalize().unwrap_or_else(|_| app_path.to_path_buf());
    let script = r#"
import plistlib, os, sys, urllib.parse
target = os.path.realpath(sys.argv[1]).rstrip('/')
plist = os.path.expanduser('~/Library/Preferences/com.apple.dock.plist')
def norm(u):
    if not isinstance(u, str): return ''
    s = urllib.parse.unquote(u)
    if s.startswith('file://'): s = s[7:]
    return os.path.realpath(s).rstrip('/')
try:
    with open(plist, 'rb') as f: d = plistlib.load(f)
except Exception:
    print('0'); raise SystemExit(0)
changed, kept_all = False, True
for key in ('persistent-apps', 'persistent-others'):
    arr = d.get(key) or []
    keep = []
    for item in arr:
        td = item.get('tile-data') or {}
        fd = td.get('file-data') or {}
        matched = bool(target) and norm(fd.get('_CFURLString', '')) == target
        if matched: changed = True
        else: keep.append(item)
    if len(keep) != len(arr): d[key] = keep
if changed:
    try:
        with open(plist, 'wb') as f: plistlib.dump(d, f)
        print('1')
    except Exception:
        print('0')
else:
    print('0')
"#;
    let out = Command::new("python3")
        .arg("-c").arg(script)
        .arg(&canonical)
        .output()
        .map_err(|e| format!("无法更新程序坞: {}", e))?;
    let changed = out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "1";
    if changed {
        // cfprefsd 缓存会让 Dock 读回旧值，先失效缓存再重启 Dock
        let _ = Command::new("killall").arg("cfprefsd").output();
        let _ = Command::new("killall").arg("Dock").output();
    }
    Ok(changed)
}

/// 注销 LaunchServices 注册，清除「应用程序 / 启动台」里的残留图标记录。
fn unregister_launchservices(app_path: &Path) -> bool {
    let ls = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    Command::new(ls).arg("-u").arg(app_path).output()
        .map(|o| o.status.success()).unwrap_or(false)
}

/// 卸载应用：应用本体 + 用户数据一起移到废纸篓，并清理程序坞与启动台残留。
/// 安全闸门：只允许 /Applications 与 ~/Applications 下的 .app。
#[tauri::command]
pub fn uninstall_app(path: String) -> Result<String, String> {
    let app = PathBuf::from(&path);
    if !app.exists() || !app.is_dir() || app.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err("无效的应用路径".into());
    }
    let canon = app.canonicalize().map_err(|e| format!("无法解析路径: {}", e))?;
    let allowed = app_directories();
    let in_allowed = allowed.iter().any(|d| {
        d.canonicalize().map(|cd| canon.starts_with(cd)).unwrap_or(false)
    });
    if !in_allowed {
        return Err("出于安全考虑，只允许卸载 /Applications 或 ~/Applications 中的应用".into());
    }

    let meta = read_plist(&canon);
    let display_name = if meta.name.is_empty() {
        canon.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
    } else { meta.name.clone() };

    let mut notes: Vec<String> = Vec::new();
    let mut fails: Vec<String> = Vec::new();

    // 1) 先注销 LaunchServices / 移除 Dock 图标（需在应用移动前，路径还有效）
    if unregister_launchservices(&canon) {
        notes.push("已注销应用程序注册".into());
    }
    match remove_dock_icon(&canon) {
        Ok(true) => notes.push("已移除程序坞图标".into()),
        Ok(false) => {}
        Err(e) => fails.push(format!("程序坞图标: {}", e)),
    }

    // 2) 用户数据移到废纸篓
    let mut freed = 0u64;
    let mut data_count = 0usize;
    for dir in app_data_candidates(&meta.name, &meta.bundle_id) {
        if !dir.exists() { continue; }
        let size = crate::modules::dir_size(&dir);
        match crate::modules::move_to_trash(&dir) {
            Ok(_) => { freed += size; data_count += 1; }
            Err(e) => fails.push(format!("数据 {}: {}", dir.file_name().unwrap_or_default().to_string_lossy(), e)),
        }
    }

    // 3) 应用本体移到废纸篓（find 兜底处理权限/系统保护项）
    let size = crate::modules::dir_size(&canon);
    crate::modules::move_to_trash(&canon)?;

    let mut msg = format!(
        "已将「{}」及其 {} 项数据移到废纸篓（应用约 {:.1} MB，数据约 {:.1} MB，可恢复）",
        display_name, data_count, size as f64 / MB as f64, freed as f64 / MB as f64
    );
    if !notes.is_empty() { msg.push_str("\n· "); msg.push_str(&notes.join("；")); }
    if !fails.is_empty() { msg.push_str(&format!("\n部分项未完成：{}", fails.join("；"))); }

    // 埋点：记录本次卸载（应用本体 + 数据）
    let _ = crate::db::record_operation(
        crate::db::operation_actions::UNINSTALL_APP,
        &display_name,
        size.saturating_add(freed),
        &format!("应用 + {} 项数据，可恢复", data_count),
    );
    Ok(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_plist_reads_real_app_metadata() {
        // 只在装有微信的本机跑；其他机器直接跳过，避免 CI 依赖。
        let wechat = PathBuf::from("/Applications/WeChat.app");
        if !wechat.exists() { return; }
        let meta = read_plist(&wechat);
        assert_eq!(meta.bundle_id, "com.tencent.xinWeChat", "bundle id 必须来自 plutil JSON");
        assert!(!meta.name.is_empty(), "显示名不能为空");
        assert!(!meta.version.is_empty(), "版本号不能为空");
    }

    #[test]
    #[ignore = "本机扫描诊断：依赖 /Applications 实际安装内容"]
    fn scan_diagnostic_matches_mangodisk() {
        let apps = list_installed_apps().unwrap();
        let uninstallable = apps.iter().filter(|a| a.uninstallable).count();
        let with_bundle = apps.iter().filter(|a| !a.id.is_empty() && a.id.contains('.')).count();
        let total_gb: f64 = apps.iter().map(|a| a.total_size_mb).sum::<f64>() / 1000.0;
        println!("apps={} uninstallable={} with_bundle={} total={:.2}GB",
                 apps.len(), uninstallable, with_bundle, total_gb);
        for a in apps.iter().filter(|a| a.name.contains("微信") || a.name.contains("WeChat")) {
            println!("  {}: app={:.0}MB data={:.0}MB total={:.0}MB v={} last={} installed={}",
                     a.name, a.size_mb, a.data_size_mb, a.total_size_mb,
                     a.version, a.last_used, a.install_date);
            println!("  candidates: {:?}", app_data_candidates(&a.name, &a.id));
        }
        let mut top: Vec<&AppEntry> = apps.iter().collect();
        top.sort_by(|x, y| y.total_size_mb.partial_cmp(&x.total_size_mb).unwrap());
        for a in top.iter().take(12) {
            println!("  TOP {}: app={:.0}MB data={:.0}MB", a.name, a.size_mb, a.data_size_mb);
        }
        assert!(apps.len() >= 40, "扫描数量偏少");
        assert!(uninstallable >= 20, "可卸载数量偏少（bundle id 可能仍为空）");
        assert!(with_bundle >= 40, "bundle id 读取失败");
    }

    #[test]
    fn categorize_common_apps() {
        assert_eq!(categorize("com.tencent.xin", "微信"), "Communication");
        assert_eq!(categorize("com.microsoft.VSCode", "Visual Studio Code"), "Development");
        assert_eq!(categorize("com.google.Chrome", "Google Chrome"), "Entertainment");
        assert_eq!(categorize("md.obsidian", "Obsidian"), "Productivity");
        assert_eq!(categorize("com.unknown.app", "Something"), "Other");
    }

    #[test]
    fn app_directories_include_system_and_user() {
        let dirs = app_directories();
        assert_eq!(dirs[0], PathBuf::from("/Applications"));
        assert!(dirs.iter().any(|d| d.ends_with("Applications") && d != &PathBuf::from("/Applications")));
    }

    #[test]
    fn data_candidates_are_scoped_to_bundle_and_app_name() {
        let v = app_data_candidates("Obsidian", "md.obsidian");
        assert!(!v.is_empty());
        // 所有候选都在 ~/Library 下
        let home = dirs::home_dir().unwrap();
        let lib = home.join("Library");
        assert!(v.iter().all(|p| p.starts_with(&lib)), "存在越界路径");
        // 关键目录齐全
        assert!(v.iter().any(|p| p.ends_with("Containers/md.obsidian")));
        assert!(v.iter().any(|p| p.ends_with("Caches/md.obsidian")));
        assert!(v.iter().any(|p| p.ends_with("Application Support/Obsidian")));
        assert!(v.iter().any(|p| p.ends_with("Preferences/md.obsidian.plist")));
    }

    #[test]
    fn data_candidates_reject_path_traversal_in_identifier() {
        // 恶意 bundle id 含 / 时不得生成越界路径
        let v = app_data_candidates("x", "../../etc");
        assert!(v.iter().all(|p| p.starts_with(dirs::home_dir().unwrap().join("Library"))));
    }
}




