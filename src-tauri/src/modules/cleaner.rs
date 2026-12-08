//! 深度清理规则引擎。规则来自编译期校验过的 rules/*.toml，
//! 运行时只读扫描 / 按 id 清理，所有删除都走废纸篓，可恢复。

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

/// 编译期由 build.rs 从 TOML 生成的规则定义。
#[derive(Debug, Clone, Serialize)]
pub struct RuleDef {
    pub id: &'static str,
    pub name: &'static str,
    pub category: &'static str,
    pub risk: &'static str,
    pub description: &'static str,
    /// 是否允许进入自动清理候选（仍需通过运行时全部安全护栏）
    pub auto_clean: bool,
    pub paths: &'static [&'static str],
}

include!(concat!(env!("OUT_DIR"), "/rules_generated.rs"));

/// 扫描结果条目。size_bytes 为实测字节数，前端不得自行推测。
#[derive(Debug, Clone, Serialize)]
pub struct CleanItem {
    pub id: String,
    pub name: String,
    pub category: String,
    pub risk: String,
    pub description: String,
    /// 标记为可参与自动清理（仅代表规则白名单，不代表本次真的自动清理）
    pub auto_clean: bool,
    /// 用于展示的代表路径
    pub path: String,
    pub matched_paths: Vec<String>,
    pub size_bytes: u64,
    pub exists: bool,
}

const FORBIDDEN: &[&str] = &[
    "~/",
    "~/Library",
    "~/Documents",
    "~/Downloads",
    "~/Desktop",
    "~/Applications",
    "~/Pictures",
    "~/Movies",
    "~/Music",
];

/// id 只允许小写字母、数字和连字符，保证可安全用于前端 DOM 与日志。
#[cfg(test)]
pub fn validate_rule_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// 拒绝用户根目录、系统根目录与路径穿越，避免规则误伤个人数据。
pub fn is_forbidden_spec(spec: &str) -> bool {
    if !spec.starts_with("~/") || FORBIDDEN.contains(&spec) {
        return true;
    }
    let rest = &spec[2..];
    if rest.is_empty() || rest.contains("..") {
        return true;
    }
    PathBuf::from(rest)
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
}

/// 把 `~/xxx` 展开成绝对路径；非法规则返回 None。
pub fn expand_path(spec: &str) -> Option<PathBuf> {
    if is_forbidden_spec(spec) {
        return None;
    }
    let home = dirs::home_dir()?;
    Some(home.join(&spec[2..]))
}

pub fn known_ids() -> HashSet<&'static str> {
    GENERATED_RULES.iter().map(|r| r.id).collect()
}

/// 去重并丢弃未知 id，保持输入顺序，避免重复清理同一路径。
pub fn filter_known_ids(ids: &[String]) -> Vec<String> {
    let known = known_ids();
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for id in ids {
        if known.contains(id.as_str()) && seen.insert(id.clone()) {
            result.push(id.clone());
        }
    }
    result
}

pub fn sort_items(items: &mut [CleanItem]) {
    items.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
}

pub fn risk_label(risk: &str) -> &'static str {
    match risk {
        "safe" => "安全",
        "caution" => "谨慎",
        "high" => "高风险",
        _ => "未知",
    }
}

pub fn category_label(category: &str) -> &'static str {
    match category {
        "system" => "系统缓存",
        "browser" => "浏览器",
        "developer" => "开发工具",
        "container" => "容器工具",
        "ai" => "AI 工具",
        "app" => "应用缓存",
        _ => "其他",
    }
}

/// 只读扫描：不修改任何文件，返回实测大小。
#[tauri::command]
pub fn scan_clean_items() -> Result<Vec<CleanItem>, String> {
    let mut items: Vec<CleanItem> = Vec::new();

    for rule in GENERATED_RULES {
        let mut total = 0u64;
        let mut matched: Vec<String> = Vec::new();
        let mut representative = String::new();

        for spec in rule.paths {
            let Some(path) = expand_path(spec) else { continue };
            if !path.exists() {
                continue;
            }
            total = total.saturating_add(crate::modules::dir_size(&path));
            let display = path.to_string_lossy().to_string();
            if representative.is_empty() {
                representative = display.clone();
            }
            matched.push(display);
        }

        let exists = !matched.is_empty();
        items.push(CleanItem {
            id: rule.id.to_string(),
            name: rule.name.to_string(),
            category: rule.category.to_string(),
            risk: rule.risk.to_string(),
            description: rule.description.to_string(),
            auto_clean: rule.auto_clean,
            path: representative,
            matched_paths: matched,
            size_bytes: total,
            exists,
        });
    }

    sort_items(&mut items);
    Ok(items)
}

/// 按 id 清理：只移废纸篓，返回真实释放量；失败项单独列出。
#[tauri::command]
pub async fn apply_clean_items(ids: Vec<String>) -> Result<serde_json::Value, String> {
    let selected = filter_known_ids(&ids);
    if selected.is_empty() {
        return Err("没有选中可清理的项目".to_string());
    }

    let mut freed_bytes = 0u64;
    let mut cleaned_count = 0usize;
    let mut fails: Vec<String> = Vec::new();
    let mut names: Vec<String> = Vec::new();

    for id in &selected {
        let Some(rule) = GENERATED_RULES.iter().find(|r| r.id == id) else { continue };
        names.push(rule.name.to_string());
        for spec in rule.paths {
            let Some(path) = expand_path(spec) else {
                fails.push(format!("{}: 规则路径不安全", spec));
                continue;
            };
            if !path.exists() {
                continue;
            }
            let size = crate::modules::dir_size(&path);
            match crate::modules::move_to_trash(&path) {
                Ok(()) => {
                    freed_bytes = freed_bytes.saturating_add(size);
                    cleaned_count += 1;
                }
                Err(e) => fails.push(format!("{}: {}", path.display(), e)),
            }
        }
    }

    if cleaned_count > 0 {
        let _ = crate::db::record_operation(
            crate::db::operation_actions::DEEP_CLEAN,
            &names.join("、"),
            freed_bytes,
            &format!("{} 项，已移到废纸篓，可恢复", cleaned_count),
        );
    }

    Ok(serde_json::json!({
        "freed_bytes": freed_bytes,
        "cleaned_count": cleaned_count,
        "selected": selected,
        "fails": fails,
        "message": format!(
            "已清理 {} 项，释放 {:.1} MB（已移到废纸篓，可恢复）{}",
            cleaned_count,
            freed_bytes as f64 / 1_000_000.0,
            if fails.is_empty() { String::new() } else { format!("\n失败 {} 项：{}", fails.len(), fails.join("; ")) }
        ),
    }))
}

/// 自定义扫描命中项：只读结果。真正清理复用已注册的 trash_files，
/// 不在 release 构建里引入新的 invoke 命令（历史上新命令曾被优化掉）。
#[derive(Debug, Clone, Serialize)]
pub struct CustomCleanItem {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub age_days: u64,
}

/// 纯判据：关键词命中文件名（空关键词视为全部）、大小达标、修改时间足够旧。
fn custom_match(
    name: &str,
    keyword: &str,
    size_bytes: u64,
    age_days: u64,
    min_bytes: u64,
    max_age_days: u64,
) -> bool {
    if size_bytes < min_bytes {
        return false;
    }
    if max_age_days > 0 && age_days < max_age_days {
        return false;
    }
    let kw = keyword.trim();
    if kw.is_empty() {
        return true;
    }
    name.to_lowercase().contains(&kw.to_lowercase())
}

/// 展开用户输入的根目录，并对系统关键目录做安全闸门。
fn custom_scan_root(root: &str) -> Result<PathBuf, String> {
    let raw = root.trim();
    if raw.is_empty() {
        return Err("请输入扫描根目录".into());
    }
    let path = if let Some(rest) = raw.strip_prefix("~/") {
        dirs::home_dir().ok_or("无法定位用户目录")?.join(rest)
    } else {
        PathBuf::from(raw)
    };
    let canon = path.canonicalize().map_err(|e| format!("目录不可访问: {}", e))?;
    if !canon.is_dir() {
        return Err("扫描根目录必须是文件夹".into());
    }
    let system_roots = [
        PathBuf::from("/System"),
        PathBuf::from("/Library"),
        PathBuf::from("/Applications"),
        PathBuf::from("/usr"),
        PathBuf::from("/bin"),
        PathBuf::from("/sbin"),
        PathBuf::from("/opt"),
    ];
    // macOS 上 canonicalize 会把 /Users 解析成 /System/Volumes/Data/Users，
    // 先剥掉数据卷前缀，否则合法的用户缓存目录会被 /System 规则误拒。
    let effective = canon.strip_prefix("/System/Volumes/Data").unwrap_or(&canon);
    let home_canon = dirs::home_dir().and_then(|h| h.canonicalize().ok());
    if effective == Path::new("/")
        || system_roots.iter().any(|f| effective.starts_with(f))
        || home_canon.as_ref().map(|h| canon == *h).unwrap_or(false)
    {
        return Err("出于安全考虑，不能把系统关键目录或用户主目录整体作为扫描根".into());
    }
    Ok(canon)
}

/// 自定义只读扫描：根目录 + 文件名关键词 + 最小大小 + 最少未修改天数。
/// 只返回文件，不返回目录，避免误删整棵目录树；最多访问 2 万项、返回 limit 条。
#[tauri::command]
pub fn custom_clean_scan(
    root: String,
    keyword: String,
    min_mb: f64,
    max_age_days: u64,
    limit: usize,
) -> Result<Vec<CustomCleanItem>, String> {
    if !min_mb.is_finite() || min_mb < 0.0 {
        return Err("最小大小不合法".into());
    }
    let root = custom_scan_root(&root)?;
    let min_bytes = (min_mb * 1_000_000.0) as u64;
    let cap = limit.clamp(1, 200);
    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut found: Vec<CustomCleanItem> = Vec::new();

    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            visited = visited.saturating_add(1);
            if visited > 20_000 {
                break;
            }
            let path = entry.path();
            // 不跟随符号链接，避免扫描范围意外扩大
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if depth < 6 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            let size = meta.len();
            let age_days = meta
                .modified()
                .ok()
                .and_then(|t| std::time::SystemTime::now().duration_since(t).ok())
                .map(|d| d.as_secs() / 86_400)
                .unwrap_or(0);
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if custom_match(&name, &keyword, size, age_days, min_bytes, max_age_days) {
                found.push(CustomCleanItem {
                    path: path.to_string_lossy().to_string(),
                    name,
                    size_bytes: size,
                    age_days,
                });
                if found.len() >= cap {
                    break;
                }
            }
        }
        if found.len() >= cap || visited > 20_000 {
            break;
        }
    }
    found.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_match_respects_keyword_size_and_age() {
        let base = (10 * 1_000_000u64, 30u64); // 10MB, 30 天未修改
        assert!(custom_match("render.log", "RENDER", base.0, base.1, 1_000_000, 7));
        assert!(!custom_match("render.log", "cache", base.0, base.1, 1_000_000, 7));
        assert!(!custom_match("render.log", "", 500_000, base.1, 1_000_000, 0));
        assert!(!custom_match("render.log", "", base.0, 2, 1_000_000, 7));
        assert!(custom_match("render.log", "", base.0, 2, 1_000_000, 0));
    }

    #[test]
    fn custom_scan_finds_only_matching_old_large_files() {
        let base = std::env::temp_dir().join(format!("guanji_custom_scan_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let big = base.join("render.log");
        std::fs::write(&big, vec![0u8; 2_000_000]).unwrap();
        let small = base.join("tiny.log");
        std::fs::write(&small, b"x").unwrap();
        let other = base.join("notes.txt");
        std::fs::write(&other, vec![0u8; 2_000_000]).unwrap();

        let found = custom_clean_scan(
            base.to_string_lossy().to_string(),
            "log".into(),
            1.0,
            0,
            50,
        )
        .unwrap();
        // 扫描结果路径来自 canonicalize 后的根目录，macOS 临时目录会被解析到 /private/var
        let canon = base.canonicalize().unwrap();
        assert!(found.iter().any(|i| i.path == canon.join("render.log").to_string_lossy()));
        assert!(!found.iter().any(|i| i.path == canon.join("notes.txt").to_string_lossy()));
        assert!(!found.iter().any(|i| i.path == canon.join("tiny.log").to_string_lossy()));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn custom_scan_root_rejects_system_roots_but_allows_user_cache() {
        assert!(custom_scan_root("/").is_err());
        assert!(custom_scan_root("/System").is_err());
        let home = dirs::home_dir().unwrap();
        assert!(custom_scan_root(&home.to_string_lossy()).is_err());
        let cache = home.join("Library/Caches");
        if cache.is_dir() {
            assert!(custom_scan_root(&format!("~/Library/Caches")).is_ok());
        }
    }

    fn item(id: &str, size: u64) -> CleanItem {
        CleanItem {
            id: id.to_string(),
            name: id.to_string(),
            category: "system".to_string(),
            risk: "safe".to_string(),
            description: String::new(),
            auto_clean: false,
            path: String::new(),
            matched_paths: vec![],
            size_bytes: size,
            exists: true,
        }
    }

    #[test]
    fn validate_rule_id_accepts_common() {
        assert!(validate_rule_id("xcode-derived-data"));
        assert!(validate_rule_id("npm-cache-2"));
    }

    #[test]
    fn validate_rule_id_rejects_invalid() {
        assert!(!validate_rule_id(""));
        assert!(!validate_rule_id("UpperCase"));
        assert!(!validate_rule_id("has space"));
        assert!(!validate_rule_id("../escape"));
        assert!(!validate_rule_id("under_score"));
    }

    #[test]
    fn forbidden_spec_rejects_user_roots() {
        for spec in ["~/", "~/Library", "~/Documents", "~/Downloads", "~/Desktop"] {
            assert!(is_forbidden_spec(spec), "{} 应被拒绝", spec);
        }
    }

    #[test]
    fn forbidden_spec_rejects_traversal_and_absolute() {
        assert!(is_forbidden_spec("~/Library/../Documents"));
        assert!(is_forbidden_spec("/tmp/cache"));
        assert!(is_forbidden_spec("relative/path"));
    }

    #[test]
    fn forbidden_spec_allows_concrete_cache_paths() {
        assert!(!is_forbidden_spec("~/.cache"));
        assert!(!is_forbidden_spec("~/Library/Caches/Homebrew"));
        assert!(!is_forbidden_spec("~/Library/Developer/Xcode/DerivedData"));
    }

    #[test]
    fn expand_path_uses_home_dir() {
        let path = expand_path("~/Library/Caches/Homebrew").expect("应能展开");
        let home = dirs::home_dir().expect("应有 home");
        assert_eq!(path, home.join("Library/Caches/Homebrew"));
    }

    #[test]
    fn expand_path_rejects_unsafe_spec() {
        assert!(expand_path("~/").is_none());
        assert!(expand_path("~/Documents").is_none());
        assert!(expand_path("~/Library/../Documents").is_none());
    }

    #[test]
    fn generated_rules_have_unique_ids() {
        let ids: Vec<&str> = GENERATED_RULES.iter().map(|r| r.id).collect();
        let unique: HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(ids.len(), unique.len());
    }

    #[test]
    fn generated_rules_have_safe_paths() {
        for rule in GENERATED_RULES {
            for spec in rule.paths {
                assert!(!is_forbidden_spec(spec), "规则 {} 路径不安全: {}", rule.id, spec);
                assert!(expand_path(spec).is_some(), "规则 {} 路径无法展开: {}", rule.id, spec);
            }
        }
    }

    #[test]
    fn generated_rules_have_known_categories_and_risks() {
        for rule in GENERATED_RULES {
            assert!(!category_label(rule.category).eq("其他"), "未知分类: {}", rule.category);
            assert!(!risk_label(rule.risk).eq("未知"), "未知风险: {}", rule.risk);
            assert!(validate_rule_id(rule.id), "非法 id: {}", rule.id);
        }
    }

    #[test]
    fn generated_rules_have_description() {
        for rule in GENERATED_RULES {
            assert!(!rule.description.is_empty(), "规则 {} 缺少说明", rule.id);
            assert!(!rule.name.is_empty(), "规则 {} 缺少名称", rule.id);
        }
    }

    #[test]
    fn auto_clean_rules_are_opt_in_and_safe() {
        let auto: Vec<&str> = GENERATED_RULES
            .iter()
            .filter(|r| r.auto_clean)
            .map(|r| r.id)
            .collect();
        assert_eq!(auto.len(), 19, "自动清理白名单条数异常: {:?}", auto);
        for rule in GENERATED_RULES.iter().filter(|r| r.auto_clean) {
            assert_eq!(rule.risk, "safe", "规则 {} 不应自动清理", rule.id);
            // 父目录规则绝不能参与自动清理。
            assert!(rule.paths.iter().all(|p| *p != "~/.cache"), "规则 {} 指向父目录", rule.id);
        }
    }

    #[test]
    fn rule_count_is_substantial() {
        assert!(GENERATED_RULES.len() >= 20, "规则数不足: {}", GENERATED_RULES.len());
    }

    #[test]
    fn filter_known_ids_dedupes_and_drops_unknown() {
        let ids = vec![
            "npm-cache".to_string(),
            "npm-cache".to_string(),
            "not-a-rule".to_string(),
            "homebrew-cache".to_string(),
        ];
        assert_eq!(filter_known_ids(&ids), vec!["npm-cache", "homebrew-cache"]);
    }

    #[test]
    fn sort_items_orders_by_size_desc() {
        let mut items = vec![item("a", 100), item("b", 900), item("c", 10)];
        sort_items(&mut items);
        assert_eq!(items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["b", "a", "c"]);
    }

    #[test]
    fn labels_are_stable() {
        assert_eq!(risk_label("safe"), "安全");
        assert_eq!(risk_label("caution"), "谨慎");
        assert_eq!(category_label("developer"), "开发工具");
        assert_eq!(category_label("ai"), "AI 工具");
    }
}
