//! 深度清理规则引擎。规则来自编译期校验过的 rules/*.toml，
//! 运行时只读扫描 / 按 id 清理，所有删除都走废纸篓，可恢复。

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Component, PathBuf};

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

#[cfg(test)]
mod tests {
    use super::*;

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
