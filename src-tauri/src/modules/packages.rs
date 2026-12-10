//! 包管理器管理：扫描 Homebrew / npm / pip / cargo 安装的包，并提供安全卸载。
//!
//! 设计约束（对齐棱镜一贯的安全原则）：
//! 1. 只读扫描；卸载必须经前端应用内确认后调用。
//! 2. 卸载命令由本模块按白名单模板构造，不接受用户传入的任意 shell 命令。
//! 3. 包名严格校验，且用 Command::args 直接传参（不走 sh -c），杜绝命令注入。
//! 4. GUI 启动时 PATH 只有系统目录，故 executables 用多路径探测（含版本化工具目录）。
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const MB: f64 = 1024.0 * 1024.0;

#[derive(Serialize, Clone, Debug)]
pub struct ManagerInfo {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub available: bool,
    pub version: String,
    pub binary: String,
    pub root: String,
    pub hint: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct PackageEntry {
    pub id: String,
    pub manager: String,
    pub kind: String,
    pub name: String,
    pub version: String,
    pub size_mb: f64,
    pub path: String,
    pub removable: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct ScanResult {
    pub manager: String,
    pub packages: Vec<PackageEntry>,
    pub root: String,
    pub error: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct UninstallItem {
    pub name: String,
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Failure {
    pub name: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct UninstallResult {
    pub ok: Vec<String>,
    pub failed: Vec<Failure>,
    pub message: String,
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p)
        .map(|m| m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    p.is_file()
}

/// 在版本化工具目录（workbuddy / nvm）里找可执行文件，取版本号最大的一份。
fn newest_in_versions(base: &Path, bin: &str) -> Option<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(base)
        .ok()?
        .flatten()
        .map(|e| e.path().join("bin").join(bin))
        .filter(|p| p.is_file() && is_executable(p))
        .collect();
    found.sort();
    found.pop()
}

/// 可执行文件候选路径：PATH → 固定前缀 → 用户目录 → 版本化工具目录。
/// 顺序即优先级：PATH 中若有用户自定义版本，尊重用户的选择。
fn candidate_paths(bin: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let p = dir.join(bin);
            if p.is_file() && is_executable(&p) {
                out.push(p);
            }
        }
    }
    out.push(PathBuf::from(format!("/opt/homebrew/bin/{}", bin)));
    out.push(PathBuf::from(format!("/usr/local/bin/{}", bin)));
    if let Some(home) = dirs::home_dir() {
        out.push(home.join(".local/bin").join(bin));
        out.push(home.join(".cargo/bin").join(bin));
        out.push(home.join(".volta/bin").join(bin));
        for tool in ["node", "python"] {
            if let Some(p) = newest_in_versions(
                &home.join(".workbuddy/binaries").join(tool).join("versions"),
                bin,
            ) {
                out.push(p);
            }
        }
        if let Some(p) = newest_in_versions(&home.join(".nvm/versions/node"), bin) {
            out.push(p);
        }
    }
    out.sort();
    out.dedup();
    out
}

fn resolve_binary(bin: &str) -> Option<PathBuf> {
    candidate_paths(bin).into_iter().find(|p| p.is_file() && is_executable(p))
}

fn run_tool(bin: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| format!("无法执行 {}: {}", bin.display(), e))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("命令执行失败（退出码 {:?}）", out.status.code())
        } else {
            stderr
        })
    }
}

fn first_line(s: &str) -> String {
    s.lines().next().unwrap_or("").trim().to_string()
}

fn dir_mb(path: &Path) -> f64 {
    crate::modules::dir_size_limited(path, 3) as f64 / MB
}

/// 解析 `brew list --formula --versions` 的一行：`name 1.2.3` 或 `name 1.2.3 1.1.0`。
fn parse_brew_version_line(line: &str) -> Option<(String, String)> {
    let mut parts = line.split_whitespace();
    let name = parts.next()?.to_string();
    let version = parts.next().unwrap_or("").to_string();
    if name.is_empty() {
        None
    } else {
        Some((name, version))
    }
}

/// 解析 `npm ls -g --depth=0` 的一行：`├── name@1.2.3`（作用域包 `@scope/name@1.2.3`）。
fn parse_npm_global_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    if t.starts_with('/') || t.starts_with('`') || t == "(empty)" {
        return None;
    }
    let t = t
        .trim_start_matches(|c: char| matches!(c, '├' | '└' | '─' | '|' | ' ' | '`'))
        .trim();
    if t.is_empty() {
        return None;
    }
    // 版本永远是最后一个 @ 之后；作用域包前面的 @ 不受影响。
    let at = t.rfind('@')?;
    let name = t[..at].trim().to_string();
    let version = t[at + 1..].trim().to_string();
    if name.is_empty() || version.is_empty() || version.contains(char::is_whitespace) {
        return None;
    }
    Some((name, version))
}

/// 解析 `pip list --format=freeze` 的一行：`pillow==13.0.0`。
fn parse_pip_freeze_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    let (name, version) = t.split_once("==")?;
    if name.is_empty() || version.is_empty() || name.contains(' ') {
        None
    } else {
        Some((name.trim().to_string(), version.trim().to_string()))
    }
}

/// 解析 `cargo install --list` 的标题行：`tool v1.2.3:`。
fn parse_cargo_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    if !t.ends_with(':') {
        return None;
    }
    let body = t.trim_end_matches(':');
    let mut parts = body.split_whitespace();
    let name = parts.next()?.to_string();
    let version = parts.next()?.trim_start_matches('v').to_string();
    if name.is_empty() || version.is_empty() {
        None
    } else {
        Some((name, version))
    }
}

fn pip_site_packages(pip_bin: &Path) -> Option<PathBuf> {
    let python = pip_bin.with_file_name("python3");
    if !python.exists() {
        return None;
    }
    let out = run_tool(
        &python,
        &["-c", "import site; print(site.getsitepackages()[0])"],
    )
    .ok()?;
    let p = PathBuf::from(first_line(&out));
    if p.is_dir() { Some(p) } else { None }
}

fn manager_spec(id: &str) -> Option<(&'static str, &'static str, &'static str, &'static str)> {
    // (显示名, 图标, 可执行文件名, 说明)
    match id {
        "brew" => Some(("Homebrew", "🍺", "brew", "macOS 包管理器 · formula 与 cask")),
        "npm" => Some(("Node.js / npm", "📦", "npm", "全局 npm 包（npm root -g）")),
        "pip" => Some(("Python / pip", "🐍", "pip3", "当前 Python 环境的 pip 包")),
        "cargo" => Some(("Rust / cargo", "🦀", "cargo", "cargo install 安装的命令行工具")),
        _ => None,
    }
}

fn manager_root(id: &str, bin: &Path) -> String {
    match id {
        "brew" => run_tool(bin, &["--cellar"]).unwrap_or_default(),
        "npm" => run_tool(bin, &["root", "-g"]).unwrap_or_default(),
        "pip" => pip_site_packages(bin)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        "cargo" => dirs::home_dir()
            .map(|h| h.join(".cargo").to_string_lossy().to_string())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn list_package_managers_sync() -> Vec<ManagerInfo> {
    ["brew", "npm", "pip", "cargo"]
        .iter()
        .filter_map(|id| {
            let (name, icon, bin_name, hint) = manager_spec(id)?;
            let binary = resolve_binary(bin_name);
            let (available, version, root, binary_path) = match &binary {
                Some(bin) => {
                    let version = first_line(&run_tool(bin, &["--version"]).unwrap_or_default());
                    (
                        true,
                        version,
                        manager_root(id, bin),
                        bin.to_string_lossy().to_string(),
                    )
                }
                None => (false, String::new(), String::new(), String::new()),
            };
            Some(ManagerInfo {
                id: id.to_string(),
                name: name.to_string(),
                icon: icon.to_string(),
                available,
                version,
                binary: binary_path,
                root,
                hint: hint.to_string(),
            })
        })
        .collect()
}

fn scan_packages_sync(manager: &str) -> ScanResult {
    let mut result = ScanResult {
        manager: manager.to_string(),
        packages: Vec::new(),
        root: String::new(),
        error: String::new(),
    };
    let (_, _, bin_name, _) = match manager_spec(manager) {
        Some(spec) => spec,
        None => {
            result.error = format!("未知的包管理器：{}", manager);
            return result;
        }
    };
    let bin = match resolve_binary(bin_name) {
        Some(b) => b,
        None => {
            result.error = format!("未找到 {}（{:?}），可能未安装或不在支持路径中", manager, bin_name);
            return result;
        }
    };
    result.root = manager_root(manager, &bin);

    let parsed: Vec<(String, String, &str, Option<PathBuf>)> = match manager {
        "brew" => {
            let cellar = PathBuf::from(&result.root);
            let caskroom = run_tool(&bin, &["--caskroom"])
                .map(PathBuf::from)
                .unwrap_or_else(|_| dirs::home_dir().map(|h| h.join("Downloads")).unwrap_or(cellar.clone()));
            let mut out = Vec::new();
            match run_tool(&bin, &["list", "--formula", "--versions"]) {
                Ok(text) => {
                    for (name, version) in text.lines().filter_map(parse_brew_version_line) {
                        out.push((name.clone(), version, "formula", Some(cellar.join(&name))));
                    }
                }
                Err(e) => result.error = format!("读取 formula 失败：{}", e),
            }
            match run_tool(&bin, &["list", "--cask", "--versions"]) {
                Ok(text) => {
                    for (name, version) in text.lines().filter_map(parse_brew_version_line) {
                        out.push((name.clone(), version, "cask", Some(caskroom.join(&name))));
                    }
                }
                Err(e) => {
                    if result.error.is_empty() {
                        result.error = format!("读取 cask 失败：{}", e);
                    }
                }
            }
            out
        }
        "npm" => {
            let root = PathBuf::from(&result.root);
            match run_tool(&bin, &["ls", "-g", "--depth=0"]) {
                Ok(text) => text
                    .lines()
                    .filter_map(parse_npm_global_line)
                    .map(|(name, version)| (name.clone(), version, "global", Some(root.join(name))))
                    .collect(),
                Err(e) => {
                    result.error = format!("读取全局 npm 包失败：{}", e);
                    Vec::new()
                }
            }
        }
        "pip" => {
            let site = pip_site_packages(&bin);
            match run_tool(&bin, &["list", "--format=freeze"]) {
                Ok(text) => text
                    .lines()
                    .filter_map(parse_pip_freeze_line)
                    .map(|(name, version)| {
                        let path = site.as_ref().map(|s| s.join(name.replace('-', "_")));
                        (name, version, "package", path)
                    })
                    .collect(),
                Err(e) => {
                    result.error = format!("读取 pip 包失败：{}", e);
                    Vec::new()
                }
            }
        }
        "cargo" => {
            let bin_dir = dirs::home_dir().map(|h| h.join(".cargo/bin"));
            match run_tool(&bin, &["install", "--list"]) {
                Ok(text) => text
                    .lines()
                    .filter_map(parse_cargo_line)
                    .map(|(name, version)| {
                        let path = bin_dir.as_ref().map(|d| d.join(&name));
                        (name, version, "binary", path)
                    })
                    .collect(),
                Err(e) => {
                    result.error = format!("读取 cargo 工具失败：{}", e);
                    Vec::new()
                }
            }
        }
        _ => Vec::new(),
    };

    for (name, version, kind, path) in parsed {
        let size_mb = path
            .as_ref()
            .map(|p| {
                if p.is_dir() {
                    dir_mb(p)
                } else if p.is_file() {
                    fs::metadata(p).map(|m| m.len() as f64 / MB).unwrap_or(0.0)
                } else {
                    0.0
                }
            })
            .unwrap_or(0.0);
        result.packages.push(PackageEntry {
            id: format!("{}:{}:{}", manager, kind, name),
            manager: manager.to_string(),
            kind: kind.to_string(),
            name,
            version,
            size_mb,
            path: path
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            removable: true,
        });
    }
    // 占用大的排前面，便于用户判断清理收益
    result.packages.sort_by(|a, b| {
        b.size_mb
            .partial_cmp(&a.size_mb)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.cmp(&b.name))
    });
    result
}

/// 包名白名单：拒绝 shell 元字符、路径分隔、前导连字符与超长输入。
/// 作用域 npm 包（@scope/name）与常见分隔符均允许。
fn validate_package_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.chars().count() > 128 {
        return Err("包名不能为空且不能超过 128 字符".to_string());
    }
    if name.starts_with('-') || name.starts_with('.') {
        return Err("包名不能以 - 或 . 开头".to_string());
    }
    if name.contains('/') && !(name.starts_with('@') && name.matches('/').count() == 1) {
        return Err("包名包含非法路径分隔符".to_string());
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "._@+-/".contains(c))
    {
        return Err(format!("包名「{}」包含非法字符", name));
    }
    Ok(())
}

/// 按白名单模板构造卸载参数，绝不把用户输入拼进 shell。
fn uninstall_args(manager: &str, kind: &str, name: &str) -> Result<(String, Vec<String>), String> {
    validate_package_name(name)?;
    let bin_name = manager_spec(manager)
        .map(|s| s.2)
        .ok_or_else(|| format!("未知的包管理器：{}", manager))?;
    let bin = resolve_binary(bin_name)
        .ok_or_else(|| format!("未找到 {}，无法卸载", bin_name))?;
    let args: Vec<String> = match (manager, kind) {
        ("brew", "formula") => vec!["uninstall".into(), name.into()],
        ("brew", "cask") => vec!["uninstall".into(), "--cask".into(), name.into()],
        ("npm", _) => vec!["uninstall".into(), "-g".into(), name.into()],
        ("pip", _) => vec!["uninstall".into(), "-y".into(), name.into()],
        ("cargo", _) => vec!["uninstall".into(), name.into()],
        _ => return Err(format!("不支持的卸载类型：{}/{}", manager, kind)),
    };
    Ok((bin.to_string_lossy().to_string(), args))
}

fn uninstall_sync(manager: &str, name: &str, kind: &str) -> Result<String, String> {
    let (bin, args) = uninstall_args(manager, kind, name)?;
    let out = Command::new(&bin)
        .args(&args)
        .output()
        .map_err(|e| format!("卸载命令启动失败：{}", e))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        let detail = if stdout.is_empty() { stderr } else { stdout };
        let msg = format!("已卸载 {}：{}（{}）", manager, name, first_line(&detail));
        let _ = crate::db::record_operation(
            crate::db::operation_actions::PACKAGE_UNINSTALL,
            name,
            0,
            &format!("{} / {}", manager, kind),
        );
        Ok(msg)
    } else {
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

fn uninstall_batch_sync(manager: &str, items: Vec<UninstallItem>) -> UninstallResult {
    let mut ok = Vec::new();
    let mut failed = Vec::new();
    for item in items {
        match uninstall_sync(manager, &item.name, &item.kind) {
            Ok(msg) => ok.push(msg),
            Err(reason) => failed.push(Failure {
                name: item.name,
                reason,
            }),
        }
    }
    let message = format!(
        "已卸载 {} 个包{}",
        ok.len(),
        if failed.is_empty() {
            String::new()
        } else {
            format!("，{} 个失败", failed.len())
        }
    );
    UninstallResult { ok, failed, message }
}

// ===== Tauri commands =====

#[tauri::command]
pub async fn list_package_managers() -> Result<Vec<ManagerInfo>, String> {
    tokio::task::spawn_blocking(list_package_managers_sync)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scan_packages(manager: String) -> Result<ScanResult, String> {
    tokio::task::spawn_blocking(move || scan_packages_sync(&manager))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn uninstall_package(
    manager: String,
    name: String,
    kind: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || uninstall_sync(&manager, &name, &kind))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn uninstall_packages(
    manager: String,
    items: Vec<UninstallItem>,
) -> Result<UninstallResult, String> {
    tokio::task::spawn_blocking(move || uninstall_batch_sync(&manager, items))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_brew_versions() {
        assert_eq!(
            parse_brew_version_line("abseil 20260817.0"),
            Some(("abseil".into(), "20260817.0".into()))
        );
        assert_eq!(
            parse_brew_version_line("apr-util 1.6.6 1.5.0"),
            Some(("apr-util".into(), "1.6.6".into()))
        );
        assert_eq!(parse_brew_version_line(""), None);
    }

    #[test]
    fn parses_npm_global_tree() {
        assert_eq!(
            parse_npm_global_line("├── agent-desktop@1.4.0"),
            Some(("agent-desktop".into(), "1.4.0".into()))
        );
        assert_eq!(
            parse_npm_global_line("└── @tencent/slidep@6.11.4"),
            Some(("@tencent/slidep".into(), "6.11.4".into()))
        );
        assert_eq!(
            parse_npm_global_line("/Users/jindy/lib"),
            None
        );
        assert_eq!(parse_npm_global_line("(empty)"), None);
    }

    #[test]
    fn parses_pip_and_cargo() {
        assert_eq!(
            parse_pip_freeze_line("websocket-client==1.9.2"),
            Some(("websocket-client".into(), "1.9.2".into()))
        );
        assert_eq!(parse_pip_freeze_line("pkg @ file:///tmp/x"), None);
        assert_eq!(
            parse_cargo_line("ripgrep v14.1.0:"),
            Some(("ripgrep".into(), "14.1.0".into()))
        );
        assert_eq!(parse_cargo_line("    /Users/x/bin/rg"), None);
    }

    #[test]
    fn validates_package_names() {
        assert!(validate_package_name("abseil").is_ok());
        assert!(validate_package_name("@tencent/slidep").is_ok());
        assert!(validate_package_name("websocket-client").is_ok());
        assert!(validate_package_name("pkg_2.0+meta").is_ok());
        assert!(validate_package_name("rm -rf /").is_err());
        assert!(validate_package_name("a;echo").is_err());
        assert!(validate_package_name("a$(id)").is_err());
        assert!(validate_package_name("../etc").is_err());
        assert!(validate_package_name("-rf").is_err());
        assert!(validate_package_name(&"a".repeat(129)).is_err());
    }

    #[test]
    fn builds_whitelisted_uninstall_args() {
        let (_, args) = uninstall_args("brew", "formula", "abseil").unwrap();
        assert_eq!(args, vec!["uninstall", "abseil"]);
        let (_, args) = uninstall_args("brew", "cask", "alt-tab").unwrap();
        assert_eq!(args, vec!["uninstall", "--cask", "alt-tab"]);
        let (_, args) = uninstall_args("npm", "global", "@tencent/slidep").unwrap();
        assert_eq!(args, vec!["uninstall", "-g", "@tencent/slidep"]);
        let (_, args) = uninstall_args("pip", "package", "psutil").unwrap();
        assert_eq!(args, vec!["uninstall", "-y", "psutil"]);
        let (_, args) = uninstall_args("cargo", "binary", "ripgrep").unwrap();
        assert_eq!(args, vec!["uninstall", "ripgrep"]);
        assert!(uninstall_args("brew", "weird", "abseil").is_err());
        assert!(uninstall_args("brew", "formula", "a;b").is_err());
    }

    /// 真机扫描冒烟测试：工具不存在的机器自动跳过，不造成 CI 失败。
    #[test]
    fn scans_all_available_managers() {
        let managers = list_package_managers_sync();
        assert_eq!(managers.len(), 4);
        for manager in managers {
            if !manager.available {
                continue;
            }
            let result = scan_packages_sync(&manager.id);
            assert!(result.error.is_empty(), "{} 扫描错误：{}", manager.id, result.error);
            for p in &result.packages {
                assert!(!p.name.is_empty(), "{} 出现空包名", manager.id);
                assert!(p.size_mb >= 0.0);
                assert!(p.id.starts_with(&format!("{}:", manager.id)));
            }
            println!(
                "[{}] {} 个包，根目录 {}",
                manager.id,
                result.packages.len(),
                result.root
            );
        }
    }

    #[test]
    fn rejects_unknown_manager() {
        let result = scan_packages_sync("unknown");
        assert!(!result.error.is_empty());
        assert!(result.packages.is_empty());
    }
}
