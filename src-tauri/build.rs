use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::PathBuf;

/// 声明式清理规则：编译期解析 + 安全校验 + 生成 Rust 静态数据。
/// 运行时只读编译进二进制的规则，不依赖外部文件，避免安装后路径漂移。
fn main() {
    tauri_build::build();
    generate_rules();
}

#[derive(Clone)]
struct Rule {
    id: String,
    name: String,
    category: String,
    risk: String,
    description: String,
    auto_clean: bool,
    paths: Vec<String>,
}

const CATEGORIES: &[&str] = &["system", "browser", "developer", "container", "ai", "app"];
const RISKS: &[&str] = &["safe", "caution", "high"];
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

/// 允许参与自动清理的路径前缀。必须是明确的应用缓存子目录，
/// 不接受父目录（例如 ~/.cache 整目录）。
const AUTO_CLEAN_ALLOWED: &[&str] = &[
    "~/Library/Caches/",
    "~/.npm/_cacache",
    "~/.cargo/registry/cache",
    "~/.cache/go-build",
];

/// 即使规则被误标为 auto_clean，也必须拒绝的路径。
/// 覆盖模型权重、开发工具构建产物、应用数据、用户文档与系统目录。
const AUTO_CLEAN_DENIED: &[&str] = &[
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

fn generate_rules() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("缺少 CARGO_MANIFEST_DIR"));
    let rules_dir = manifest.join("rules");
    println!("cargo:rerun-if-changed={}", rules_dir.display());

    let mut files: Vec<PathBuf> = fs::read_dir(&rules_dir)
        .unwrap_or_else(|e| panic!("无法读取规则目录 {}: {}", rules_dir.display(), e))
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("toml"))
        .collect();
    files.sort();

    let mut rules: Vec<Rule> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();

    for file in files {
        let name = file.file_name().and_then(|s| s.to_str()).unwrap_or("?").to_string();
        let content = fs::read_to_string(&file)
            .unwrap_or_else(|e| panic!("规则文件 {} 读取失败: {}", name, e));
        let value: toml::Value = content
            .parse()
            .unwrap_or_else(|e| panic!("规则文件 {} TOML 解析失败: {}", name, e));
        let items = value
            .get("rules")
            .and_then(|v| v.as_array())
            .unwrap_or_else(|| panic!("规则文件 {} 缺少 [[rules]] 数组", name));

        for (index, item) in items.iter().enumerate() {
            let label = format!("{}#{}", name, index);
            let field = |key: &str| -> String {
                item.get(key)
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| panic!("规则 {} 缺少字符串字段 {}", label, key))
            };
            let id = field("id");
            let rule_name = field("name");
            let category = field("category");
            let risk = field("risk");
            let description = field("description");
            // auto_clean 是 opt-in：未显式声明即不参与自动清理。
            let auto_clean = item
                .get("auto_clean")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let paths: Vec<String> = item
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|array| {
                    array
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();

            if id.is_empty()
                || !id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            {
                panic!("规则 {} 的 id 非法（只允许小写字母、数字、连字符）: {}", label, id);
            }
            if !ids.insert(id.clone()) {
                panic!("规则 id 重复: {}", id);
            }
            if rule_name.is_empty() || description.is_empty() {
                panic!("规则 {} 的 name / description 不能为空", label);
            }
            if !CATEGORIES.contains(&category.as_str()) {
                panic!("规则 {} 的 category 非法: {}", label, category);
            }
            if !RISKS.contains(&risk.as_str()) {
                panic!("规则 {} 的 risk 非法: {}", label, risk);
            }
            if paths.is_empty() {
                panic!("规则 {} 没有配置 paths", label);
            }
            for path in &paths {
                if !path.starts_with("~/") || path.contains("..") || FORBIDDEN.contains(&path.as_str()) {
                    panic!("规则 {} 的路径不安全: {}", label, path);
                }
            }
            if auto_clean {
                if risk != "safe" {
                    panic!("规则 {} 标记了 auto_clean，但 risk 不是 safe: {}", label, risk);
                }
                for path in &paths {
                    // 先拒绝，避免 ~/.cache/huggingface 这类路径被 ~/.cache 的宽泛规则放过。
                    if AUTO_CLEAN_DENIED.iter().any(|prefix| path.starts_with(prefix)) {
                        panic!("规则 {} 的路径被自动清理永久拉黑: {}", label, path);
                    }
                    if !AUTO_CLEAN_ALLOWED.iter().any(|prefix| path.starts_with(prefix)) {
                        panic!("规则 {} 的路径不在自动清理白名单内: {}", label, path);
                    }
                }
            }
            let mut unique_paths: Vec<String> = Vec::new();
            for path in paths {
                if !unique_paths.contains(&path) {
                    unique_paths.push(path);
                }
            }

            rules.push(Rule {
                id,
                name: rule_name,
                category,
                risk,
                description,
                auto_clean,
                paths: unique_paths,
            });
        }
    }

    if rules.is_empty() {
        panic!("规则库为空，至少配置一条 [[rules]]");
    }

    let mut generated = String::from(
        "// 由 build.rs 从 rules/*.toml 生成，请勿手工编辑。\n\
         pub static GENERATED_RULES: &[crate::modules::cleaner::RuleDef] = &[\n",
    );
    for rule in rules {
        let paths = rule
            .paths
            .iter()
            .map(|p| format!("{:?}", p))
            .collect::<Vec<_>>()
            .join(", ");
        generated.push_str(&format!(
            "    crate::modules::cleaner::RuleDef {{ id: {:?}, name: {:?}, category: {:?}, risk: {:?}, description: {:?}, auto_clean: {}, paths: &[{}] }},\n",
            rule.id, rule.name, rule.category, rule.risk, rule.description, rule.auto_clean, paths
        ));
    }
    generated.push_str("];\n");

    let out = PathBuf::from(env::var("OUT_DIR").expect("缺少 OUT_DIR")).join("rules_generated.rs");
    fs::write(&out, generated).expect("写入生成的规则文件失败");
}
