//! 条目级 AI 解读（P1 差异化）。
//!
//! 与 MangoDisk 的静态文案不同：这里先把「本机实测事实」从各扫描结果里抽出来，
//! 再让模型只基于这些事实做解读。设计红线：
//! - 事实来自真实扫描结果，绝不编造大小 / 路径 / 用途。
//! - 模型不可用、超时、返回空内容时自动降级为事实清单，接口永不因 AI 故障报错。
//! - 纯函数（分类 / 事实抽取 / prompt 构造 / 降级文本）全部可单测，不依赖文件系统或网络。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

use crate::modules::provider::{self, LOCAL_PROVIDER_ID};
use crate::modules::{agent, cleaner, privacy, startup};

/// 一条本机实测事实。value 必须是扫描结果或元数据里的真实值。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fact {
    pub label: String,
    pub value: String,
}

/// 一个条目的完整上下文：给 LLM 用，也给前端降级展示用。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ItemContext {
    /// startup / clean / privacy / file
    pub kind: String,
    pub id: String,
    pub title: String,
    pub facts: Vec<Fact>,
    /// 基于类型与路径特征的静态说明（不依赖模型）
    pub note: String,
}

/// 对前端返回的解读结果。
#[derive(Debug, Clone, Serialize)]
pub struct ExplainResult {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub facts: Vec<Fact>,
    pub note: String,
    pub answer: String,
    /// "ai" = 模型解读；"facts" = 降级事实清单
    pub source: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    File,
    Startup,
    Clean,
    Privacy,
}

impl ItemKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ItemKind::File => "file",
            ItemKind::Startup => "startup",
            ItemKind::Clean => "clean",
            ItemKind::Privacy => "privacy",
        }
    }
}

pub fn parse_kind(s: &str) -> Result<ItemKind, String> {
    match s.trim().to_ascii_lowercase().as_str() {
        "file" => Ok(ItemKind::File),
        "startup" => Ok(ItemKind::Startup),
        "clean" | "clean_item" | "deepclean" => Ok(ItemKind::Clean),
        "privacy" | "privacy_item" => Ok(ItemKind::Privacy),
        _ => Err(format!("未知的条目类型：{}", s)),
    }
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "startup" => "启动项",
        "clean" => "可清理项目",
        "privacy" => "隐私痕迹",
        "file" => "文件",
        _ => "条目",
    }
}

fn source_label(source: &str) -> &'static str {
    match source {
        "user" => "用户级 LaunchAgents",
        "system" => "系统级 LaunchAgents",
        "daemon" => "系统级 LaunchDaemons",
        "disabled" => "已禁用记录",
        _ => "其他",
    }
}

fn risk_label(risk: &str) -> &'static str {
    match risk {
        "safe" => "安全",
        "caution" => "谨慎",
        "high" => "高风险",
        _ => "未分级",
    }
}

/// 从路径特征推断「这是什么 / 删了有什么影响」。
/// 这是纯静态知识，用于降级展示与给模型补充语境，绝不冒充实测数据。
pub fn classify_path(path: &str) -> (&'static str, &'static str) {
    let lower = path.to_ascii_lowercase();
    let name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if matches!(ext.as_str(), "gguf" | "safetensors" | "ggml" | "bin")
        && (lower.contains("/models/")
            || lower.contains("ollama")
            || lower.contains("huggingface")
            || lower.contains("lm-studio"))
    {
        return (
            "本地大模型权重文件",
            "删除后对应模型无法离线使用，重新下载通常要数 GB 且耗时；确认已不再使用该模型再清理",
        );
    }
    if lower.contains("node_modules") || name == "node" {
        return (
            "Node.js 运行时或项目依赖目录",
            "删除会让依赖它的项目无法运行；可用包管理器重装，但会影响本地开发环境",
        );
    }
    if lower.contains("libsift") || lower.contains("sift") {
        return (
            "图像特征 / 检索相关的本地库文件",
            "多被特定应用或索引服务使用，删除可能影响检索功能；建议先确认所属程序",
        );
    }
    // 目录特征优先于扩展名：`.../Caches/com.example.app` 是缓存目录，不是应用包。
    if lower.contains("/caches/") || lower.contains("/cache/") || name == "cache" {
        return (
            "应用缓存数据",
            "删除后应用会按需重建，通常安全；首次启动可能略慢",
        );
    }
    if lower.contains("deriveddata") || lower.contains("/developer/xcode/") {
        return (
            "Xcode 构建产物",
            "删除会清空编译缓存，下次构建变慢，但源码不受影响",
        );
    }
    if lower.contains("docker") || lower.contains("containers") {
        return (
            "容器 / 镜像数据",
            "删除可能丢失本地镜像与容器层，需重新拉取；确认没有在用的容器再清理",
        );
    }
    if matches!(ext.as_str(), "dmg" | "pkg" | "iso") || ext == "app" {
        return (
            "macOS 安装包或应用",
            "多为已安装软件残留的安装包，删除一般不影响已装应用；确认不再需要即可清理",
        );
    }
    if matches!(ext.as_str(), "log" | "out") {
        return ("日志或命令输出文件", "删除通常安全，仅丢失历史记录");
    }
    if matches!(ext.as_str(), "mp4" | "mov" | "mkv" | "avi") {
        return ("视频文件", "属于个人内容，删除不可自动恢复；请确认不再需要");
    }
    (
        "普通文件",
        "无法从路径判断用途；删除前请确认来源，建议先移到废纸篓观察",
    )
}

/// 大文件列表里直接展示的删除建议（不依赖模型，不需要点开 AI 解读）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteAdvice {
    pub path: String,
    /// safe / caution / keep
    pub level: String,
    /// 建议删除 / 谨慎删除 / 建议保留
    pub label: String,
    /// 一句话理由，直接显示在列表里
    pub reason: String,
}

/// 基于路径特征给出删除建议。纯函数，可单测；判断顺序即优先级。
pub fn delete_advice_for_path(path: &str) -> DeleteAdvice {
    let lower = path.to_ascii_lowercase();
    let name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let (level, label, reason) = if matches!(ext.as_str(), "gguf" | "safetensors" | "ggml")
        || (ext == "bin" && (lower.contains("/models/") || lower.contains("ollama") || lower.contains("huggingface")))
    {
        (
            "keep",
            "建议保留",
            "本地模型权重，重新下载通常要数 GB，确认已不再使用该模型再清理",
        )
    } else if lower.contains("/target/debug/") || lower.contains("/target/release/") {
        (
            "safe",
            "建议删除",
            "编译中间产物，下次构建会自动重新生成，源码不受影响",
        )
    } else if lower.contains("/caches/") || lower.contains("/cache/") || name == "cache" {
        ("safe", "建议删除", "应用缓存，应用会按需重建，删除通常安全")
    } else if lower.contains("deriveddata") || lower.contains("/developer/xcode/") {
        ("safe", "建议删除", "Xcode 编译缓存，源码不受影响，下次构建会重新生成")
    } else if matches!(ext.as_str(), "log" | "out") {
        ("safe", "建议删除", "日志或命令输出，删除只丢失历史记录")
    } else if matches!(ext.as_str(), "dmg" | "pkg" | "iso") {
        ("safe", "建议删除", "安装包残留，已安装的应用不依赖它")
    } else if lower.contains("node_modules") || name == "node" {
        (
            "caution",
            "谨慎删除",
            "Node 运行时或项目依赖，删除后依赖它的项目无法运行；可用包管理器重装",
        )
    } else if lower.contains("libsift") || lower.contains("sift") {
        (
            "caution",
            "谨慎删除",
            "检索相关的本地库，可能被应用或索引服务使用，建议先确认所属程序",
        )
    } else if lower.contains("docker") || lower.contains("containers") {
        (
            "caution",
            "谨慎删除",
            "容器或镜像数据，删除会丢失本地镜像层，确认没有在用的容器再清理",
        )
    } else if lower.contains("/application support/") {
        (
            "keep",
            "建议保留",
            "应用数据目录，存放配置与运行状态，删除可能导致应用异常或数据丢失",
        )
    } else if matches!(ext.as_str(), "mp4" | "mov" | "mkv" | "avi") {
        ("keep", "建议保留", "个人视频文件，删除不可自动恢复，请确认不再需要")
    } else {
        (
            "caution",
            "谨慎删除",
            "无法从路径判断用途，建议先移到废纸篓观察，确认无影响后再清空",
        )
    };

    DeleteAdvice {
        path: path.to_string(),
        level: level.into(),
        label: label.into(),
        reason: reason.into(),
    }
}

/// 批量取大文件删除建议：一次 invoke 覆盖整页，零模型调用、零文件读取。
#[tauri::command]
pub fn explain_delete_advice(paths: Vec<String>) -> std::collections::HashMap<String, DeleteAdvice> {
    paths
        .into_iter()
        .map(|p| {
            let advice = delete_advice_for_path(&p);
            (p.clone(), advice)
        })
        .collect()
}

/// 从扫描结果抽事实：启动项。
pub fn facts_for_startup(item: &startup::StartupItem) -> Vec<Fact> {
    vec![
        Fact { label: "服务标识".into(), value: item.label.clone() },
        Fact { label: "执行程序".into(), value: item.name.clone() },
        Fact { label: "配置位置".into(), value: item.path.clone() },
        Fact { label: "来源类型".into(), value: source_label(&item.source).into() },
        Fact {
            label: "当前状态".into(),
            value: if item.enabled { "已启用".into() } else { "已禁用".into() },
        },
        Fact { label: "风险级别".into(), value: risk_label(&item.risk).into() },
    ]
}

/// 从扫描结果抽事实：深度清理项。
pub fn facts_for_clean(item: &cleaner::CleanItem) -> Vec<Fact> {
    let mut facts = vec![
        Fact { label: "规则标识".into(), value: item.id.clone() },
        Fact { label: "类别".into(), value: cleaner::category_label(&item.category).into() },
        Fact { label: "风险级别".into(), value: cleaner::risk_label(&item.risk).into() },
        Fact { label: "规则说明".into(), value: item.description.clone() },
        Fact { label: "实测占用".into(), value: format!("{:.1} MB", item.size_bytes as f64 / 1_000_000.0) },
        Fact { label: "命中路径数".into(), value: item.matched_paths.len().to_string() },
    ];
    for (idx, p) in item.matched_paths.iter().take(3).enumerate() {
        facts.push(Fact { label: format!("路径 {}", idx + 1), value: p.clone() });
    }
    facts
}

/// 从扫描结果抽事实：隐私痕迹。
pub fn facts_for_privacy(item: &privacy::PrivacyItem) -> Vec<Fact> {
    vec![
        Fact { label: "项目标识".into(), value: item.id.clone() },
        Fact { label: "类别".into(), value: if item.category == "clipboard" { "剪贴板历史" } else { "Finder 最近使用" }.into() },
        Fact { label: "记录条目数".into(), value: item.entry_count.to_string() },
        Fact { label: "实测占用".into(), value: format!("{:.1} KB", item.size_bytes as f64 / 1_000.0) },
        Fact { label: "位置".into(), value: item.path.clone() },
        Fact { label: "清理边界".into(), value: item.detail.clone() },
    ]
}

/// 从文件元数据抽事实（路径即 id）。
pub fn facts_for_file(path: &str, size_bytes: u64, modified: &str) -> Vec<Fact> {
    let (role, impact) = classify_path(path);
    vec![
        Fact { label: "文件名".into(), value: Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or(path).into() },
        Fact { label: "所在位置".into(), value: Path::new(path).parent().and_then(|p| p.to_str()).unwrap_or("").into() },
        Fact { label: "实测大小".into(), value: format!("{:.1} MB", size_bytes as f64 / 1_000_000.0) },
        Fact { label: "修改时间".into(), value: modified.into() },
        Fact { label: "用途推断".into(), value: role.into() },
        Fact { label: "删除影响".into(), value: impact.into() },
    ]
}

fn startup_note(item: &startup::StartupItem) -> String {
    let mut s = String::from(
        "这是 macOS 的 LaunchAgents / LaunchDaemons 开机自启配置，登录时由 launchd 加载。禁用只会停止它自动启动，不会删除程序本体；配置文件移入废纸篓后可随时恢复。",
    );
    if item.risk == "high" {
        s.push_str("该项被判定为系统关键项，棱镜内禁止禁用，请勿自行删除。");
    }
    s
}

fn clean_note(item: &cleaner::CleanItem) -> String {
    format!(
        "这是深度清理规则库中的「{}」类别规则。清理时匹配到的路径只会移到废纸篓、可恢复，不会直接抹除。风险级别为{}，{}。",
        cleaner::category_label(&item.category),
        cleaner::risk_label(&item.risk),
        if item.risk == "safe" { "通常可安全清理，应用会按需重建缓存" } else { "建议先确认没有正在使用的项目" }
    )
}

fn privacy_note(_item: &privacy::PrivacyItem) -> String {
    String::from(
        "这是系统或应用记录的「使用痕迹」索引，不是原始文件本身。清理只删除记录条目，原文件保持完好。浏览器 Cookie、浏览历史、下载记录不在本工具覆盖范围内。",
    )
}

fn file_note(path: &str) -> String {
    let (role, impact) = classify_path(path);
    format!("根据路径特征推断为：{}。{}。该判断基于路径规则，不是模型猜测。", role, impact)
}

/// 构造 LLM 消息：system 明确禁止编造，user 只给事实。
pub fn build_explain_prompt(ctx: &ItemContext) -> Vec<Value> {
    let fact_lines = ctx
        .facts
        .iter()
        .map(|f| format!("- {}：{}", f.label, f.value))
        .collect::<Vec<_>>()
        .join("\n");
    let system = "你是 macOS 清理工具的条目解读助手。严格只依据用户提供的事实回答，禁止编造任何数字、路径、文件用途或删除后果；事实不足就明确说「无法从现有信息确认」。用中文分三段，每段一两句，总共不超过 150 字：\n①这是什么\n②占用与来源\n③删除或禁用的影响与建议\n语气平实，不要客套，不要重复罗列事实表。".to_string();
    let user = format!(
        "请解读这个条目：\n\n名称：{}\n类型：{}\n\n【静态说明】\n{}\n\n【本机实测事实】\n{}",
        ctx.title,
        kind_label(&ctx.kind),
        ctx.note,
        fact_lines,
    );
    vec![
        json!({"role": "system", "content": system}),
        json!({"role": "user", "content": user}),
    ]
}

/// 模型不可用时的降级文本：完整事实清单 + 明确标注降级原因。
pub fn format_facts(ctx: &ItemContext) -> String {
    let mut out = format!("【这是什么】{}\n{}\n\n【本机实测】\n", ctx.title, ctx.note);
    for f in &ctx.facts {
        out.push_str(&format!("· {}：{}\n", f.label, f.value));
    }
    out.push_str("\n（当前没有可用的 AI 模型，以上为基于本机实测事实的静态说明；连接模型后可获得针对性解读。）");
    out
}

/// 按 kind + id 从真实扫描结果收集上下文。只读，不修改任何文件。
pub fn collect_context(kind: &str, id: &str) -> Result<ItemContext, String> {
    match parse_kind(kind)? {
        ItemKind::Startup => {
            let items = startup::list_startup_items()?;
            let item = items
                .iter()
                .find(|i| i.label == id)
                .ok_or_else(|| format!("找不到启动项：{}", id))?;
            Ok(ItemContext {
                kind: ItemKind::Startup.as_str().into(),
                id: id.into(),
                title: item.label.clone(),
                facts: facts_for_startup(item),
                note: startup_note(item),
            })
        }
        ItemKind::Clean => {
            let items = cleaner::scan_clean_items()?;
            let item = items
                .iter()
                .find(|i| i.id == id)
                .ok_or_else(|| format!("找不到清理项目：{}", id))?;
            Ok(ItemContext {
                kind: ItemKind::Clean.as_str().into(),
                id: id.into(),
                title: item.name.clone(),
                facts: facts_for_clean(item),
                note: clean_note(item),
            })
        }
        ItemKind::Privacy => {
            let items = privacy::scan_privacy_items()?;
            let item = items
                .iter()
                .find(|i| i.id == id)
                .ok_or_else(|| format!("找不到隐私项目：{}", id))?;
            Ok(ItemContext {
                kind: ItemKind::Privacy.as_str().into(),
                id: id.into(),
                title: item.name.clone(),
                facts: facts_for_privacy(item),
                note: privacy_note(item),
            })
        }
        ItemKind::File => {
            let p = Path::new(id);
            let meta = std::fs::metadata(p).map_err(|e| format!("无法读取文件：{}", e))?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| format!("{}（Unix 秒）", d.as_secs()))
                .unwrap_or_else(|| "未知".into());
            let title = p.file_name().and_then(|n| n.to_str()).unwrap_or(id).to_string();
            Ok(ItemContext {
                kind: ItemKind::File.as_str().into(),
                id: id.into(),
                title,
                facts: facts_for_file(id, meta.len(), &modified),
                note: file_note(id),
            })
        }
    }
}

/// 非流式、不带 tools 的单次补全：复用现有 provider 配置，屏蔽两种协议差异。
/// 与 agent::chat_complete 分开，避免解读请求触发工具调用或流式事件。
async fn simple_complete(messages: Vec<Value>, model_reference: &str) -> Result<String, String> {
    let (provider_id, model) = agent::parse_model_ref(model_reference);
    let p = agent::resolve_provider(&provider_id)?;

    let (url, body, local) = if p.id == LOCAL_PROVIDER_ID {
        (
            format!("{}/api/chat", provider::normalize_base_url(&p.base_url)),
            json!({
                "model": model,
                "messages": messages,
                "stream": false,
                "options": {"temperature": 0.2, "num_predict": 400}
            }),
            true,
        )
    } else {
        (
            provider::api_url(&p.base_url, "chat/completions"),
            json!({
                "model": model,
                "messages": messages,
                "stream": false,
                "temperature": 0.2,
                "max_tokens": 400
            }),
            false,
        )
    };

    let mut req = if local {
        crate::modules::local_http_client().post(&url)
    } else {
        provider::cloud_http_client().post(&url)
    };
    req = req.json(&body).timeout(Duration::from_secs(45));
    if !local && !p.api_key.trim().is_empty() {
        req = req.bearer_auth(p.api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("模型请求失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("模型 HTTP {}", resp.status()));
    }
    let text = resp.text().await.map_err(|e| format!("读取模型响应失败：{}", e))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("模型响应不是合法 JSON：{}", e))?;
    let answer = if local {
        v["message"]["content"].as_str()
    } else {
        v["choices"][0]["message"]["content"].as_str()
    }
    .unwrap_or("")
    .trim()
    .to_string();
    if answer.is_empty() {
        return Err("模型返回空内容".into());
    }
    Ok(answer)
}

/// 前端直连的解读命令：模型失败一律降级为事实清单，不把 AI 故障抛给用户。
#[tauri::command]
pub async fn explain_item_ai(kind: String, id: String) -> Result<ExplainResult, String> {
    let ctx = collect_context(&kind, &id)?;
    let fallback = format_facts(&ctx);
    let messages = build_explain_prompt(&ctx);
    let reference = agent::model_ref();
    let (answer, source) = match simple_complete(messages, &reference).await {
        Ok(text) => (text, "ai".to_string()),
        Err(_) => (fallback, "facts".to_string()),
    };
    Ok(ExplainResult {
        kind: ctx.kind,
        id: ctx.id,
        title: ctx.title,
        facts: ctx.facts,
        note: ctx.note,
        answer,
        source,
    })
}

/// 供 Agent 工具调用：返回上下文事实（由主模型自己组织语言，不嵌套调用 LLM）。
#[tauri::command]
pub fn explain_item_context(kind: String, id: String) -> Result<ItemContext, String> {
    collect_context(&kind, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn startup_item() -> startup::StartupItem {
        startup::StartupItem {
            label: "ai.omniroute.server".into(),
            name: "node".into(),
            path: "/Users/jindy/Library/LaunchAgents/ai.omniroute.server.plist".into(),
            source: "user".into(),
            enabled: true,
            risk: "caution".into(),
            description: "来源：...".into(),
        }
    }

    fn clean_item() -> cleaner::CleanItem {
        cleaner::CleanItem {
            id: "ollama-models".into(),
            name: "Ollama 模型缓存".into(),
            category: "ai".into(),
            risk: "high".into(),
            description: "本地模型权重".into(),
            auto_clean: false,
            path: "/Users/jindy/.ollama/models".into(),
            matched_paths: vec!["/Users/jindy/.ollama/models".into()],
            size_bytes: 24_000_000_000,
            exists: true,
        }
    }

    fn privacy_item() -> privacy::PrivacyItem {
        privacy::PrivacyItem {
            id: "recent_documents".into(),
            name: "Finder 最近使用的文档".into(),
            category: "finder".into(),
            path: "/Users/jindy/Library/Application Support/com.apple.sharedfilelist/x.sfl2".into(),
            entry_count: 2,
            size_bytes: 4096,
            exists: true,
            detail: "仅清除「最近使用」记录，不会删除原文件".into(),
        }
    }

    #[test]
    fn parse_kind_accepts_four_types_and_aliases() {
        assert_eq!(parse_kind("startup"), Ok(ItemKind::Startup));
        assert_eq!(parse_kind(" CLEAN "), Ok(ItemKind::Clean));
        assert_eq!(parse_kind("deepclean"), Ok(ItemKind::Clean));
        assert_eq!(parse_kind("privacy_item"), Ok(ItemKind::Privacy));
        assert_eq!(parse_kind("file"), Ok(ItemKind::File));
        assert!(parse_kind("unknown").is_err());
        assert!(parse_kind("").is_err());
    }

    #[test]
    fn classify_path_detects_local_model_weights() {
        let (role, impact) = classify_path("/Users/jindy/Models/Qwen3.8-27B-Q6_K_XL.gguf");
        assert!(role.contains("大模型权重"));
        assert!(impact.contains("重新下载"));
    }

    #[test]
    fn classify_path_detects_node_runtime_and_modules() {
        assert!(classify_path("/opt/homebrew/lib/node_modules/foo/node").0.contains("Node.js"));
        assert!(classify_path("/Users/jindy/project/node_modules/react/index.js").0.contains("Node.js"));
    }

    #[test]
    fn classify_path_detects_sift_and_installers_and_caches() {
        assert!(classify_path("/usr/local/lib/libsift.dylib").0.contains("特征"));
        assert!(classify_path("/Users/jindy/Downloads/Xcode_15.dmg").0.contains("安装包"));
        assert!(classify_path("/Users/jindy/Library/Caches/com.example.app").0.contains("缓存"));
        assert!(classify_path("/Users/jindy/Library/Developer/Xcode/DerivedData/App-abc").0.contains("Xcode"));
    }

    #[test]
    fn classify_path_falls_back_for_unknown_files() {
        let (role, impact) = classify_path("/Users/jindy/Documents/notes.txt");
        assert_eq!(role, "普通文件");
        assert!(impact.contains("废纸篓"));
    }

    #[test]
    fn startup_facts_use_real_label_not_executable_name() {
        let facts = facts_for_startup(&startup_item());
        let labels: Vec<&str> = facts.iter().map(|f| f.label.as_str()).collect();
        assert!(labels.contains(&"服务标识"));
        assert_eq!(facts[0].value, "ai.omniroute.server");
        // 执行程序仍在事实里，但不再是唯一标识
        assert_eq!(facts[1].value, "node");
        assert!(facts.iter().all(|f| !f.value.contains("释放")));
    }

    #[test]
    fn startup_note_warns_on_high_risk() {
        let mut item = startup_item();
        item.risk = "high".into();
        assert!(startup_note(&item).contains("禁止禁用"));
        assert!(!startup_note(&startup_item()).contains("禁止禁用"));
    }

    #[test]
    fn clean_facts_report_measured_size_and_paths() {
        let facts = facts_for_clean(&clean_item());
        assert!(facts.iter().any(|f| f.label == "实测占用" && f.value == "24000.0 MB"));
        assert!(facts.iter().any(|f| f.label == "命中路径数" && f.value == "1"));
        assert!(facts.iter().any(|f| f.label == "路径 1"));
    }

    #[test]
    fn clean_note_reflects_risk_level() {
        assert!(clean_note(&clean_item()).contains("高风险"));
        let mut safe = clean_item();
        safe.risk = "safe".into();
        assert!(clean_note(&safe).contains("通常可安全清理"));
    }

    #[test]
    fn privacy_facts_include_boundary_note() {
        let facts = facts_for_privacy(&privacy_item());
        assert!(facts.iter().any(|f| f.label == "记录条目数" && f.value == "2"));
        assert!(facts.iter().any(|f| f.label == "清理边界" && f.value.contains("不会删除原文件")));
        assert!(privacy_note(&privacy_item()).contains("不在本工具覆盖范围内"));
    }

    #[test]
    fn file_facts_include_role_and_impact() {
        let facts = facts_for_file("/Users/jindy/Models/model.gguf", 5_000_000, "1700000000（Unix 秒）");
        assert!(facts.iter().any(|f| f.label == "实测大小" && f.value == "5.0 MB"));
        assert!(facts.iter().any(|f| f.label == "用途推断" && f.value.contains("大模型权重")));
        assert!(facts.iter().any(|f| f.label == "删除影响"));
    }

    #[test]
    fn prompt_forbids_fabrication_and_carries_all_facts() {
        let ctx = ItemContext {
            kind: "startup".into(),
            id: "ai.omniroute.server".into(),
            title: "ai.omniroute.server".into(),
            facts: facts_for_startup(&startup_item()),
            note: startup_note(&startup_item()),
        };
        let msgs = build_explain_prompt(&ctx);
        assert_eq!(msgs.len(), 2);
        let system = msgs[0]["content"].as_str().unwrap();
        let user = msgs[1]["content"].as_str().unwrap();
        assert!(system.contains("禁止编造"));
        assert!(system.contains("①这是什么"));
        assert!(system.contains("150 字"));
        assert!(user.contains("ai.omniroute.server"));
        for f in &ctx.facts {
            assert!(user.contains(&format!("{}：{}", f.label, f.value)));
        }
    }

    #[test]
    fn fallback_text_is_complete_and_marked_as_degraded() {
        let ctx = ItemContext {
            kind: "clean".into(),
            id: "ollama-models".into(),
            title: "Ollama 模型缓存".into(),
            facts: facts_for_clean(&clean_item()),
            note: clean_note(&clean_item()),
        };
        let text = format_facts(&ctx);
        assert!(text.contains("Ollama 模型缓存"));
        assert!(text.contains("24000.0 MB"));
        for f in &ctx.facts {
            assert!(text.contains(&format!("{}：{}", f.label, f.value)));
        }
        assert!(text.contains("没有可用的 AI 模型"));
    }

    #[test]
    fn kind_and_risk_labels_are_stable() {
        assert_eq!(kind_label("startup"), "启动项");
        assert_eq!(source_label("daemon"), "系统级 LaunchDaemons");
        assert_eq!(risk_label("high"), "高风险");
        assert_eq!(risk_label("weird"), "未分级");
    }

    #[test]
    fn delete_advice_marks_build_artifacts_as_safe() {
        let a = delete_advice_for_path(
            "/Users/jindy/Archive/WorkBuddy/sift/apps/desktop/src-tauri/target/debug/deps/libsift_desktop_lib.rlib",
        );
        assert_eq!(a.level, "safe");
        assert_eq!(a.label, "建议删除");
        assert!(a.reason.contains("编译中间产物"));
    }

    #[test]
    fn delete_advice_marks_caches_as_safe() {
        let a = delete_advice_for_path("/Users/jindy/Library/Caches/Homebrew/cache.db");
        assert_eq!(a.level, "safe");
        assert!(a.reason.contains("缓存"));
    }

    #[test]
    fn delete_advice_marks_node_runtime_as_caution_even_under_app_support() {
        // 截图中的豆包 sandbox node：Node 运行时优先级高于 Application Support
        let a = delete_advice_for_path(
            "/Users/jindy/Library/Application Support/Doubao/sandbox_runtime/bases/98670218/bin/node",
        );
        assert_eq!(a.level, "caution");
        assert_eq!(a.label, "谨慎删除");
        assert!(a.reason.contains("Node"));
    }

    #[test]
    fn delete_advice_marks_app_data_as_keep() {
        let a = delete_advice_for_path(
            "/Users/jindy/Library/Application Support/cloud-code/cloude-code_cli/597da46/cloudcode_cli",
        );
        assert_eq!(a.level, "keep");
        assert_eq!(a.label, "建议保留");
        assert!(a.reason.contains("应用数据"));
    }

    #[test]
    fn delete_advice_marks_model_weights_as_keep() {
        let a = delete_advice_for_path("/Users/jindy/Models/Qwen.gguf");
        assert_eq!(a.level, "keep");
        assert!(a.reason.contains("模型权重"));
    }

    #[test]
    fn delete_advice_unknown_is_caution_not_safe() {
        let a = delete_advice_for_path("/Users/jindy/Downloads/mystery.dat");
        assert_eq!(a.level, "caution");
        assert!(a.reason.contains("无法从路径判断"));
    }

    #[test]
    fn delete_advice_batch_preserves_paths_as_keys() {
        let paths = vec![
            "/Users/jindy/Library/Caches/x.db".to_string(),
            "/Users/jindy/Models/m.gguf".to_string(),
        ];
        let map = explain_delete_advice(paths.clone());
        assert_eq!(map.len(), 2);
        for p in paths {
            assert_eq!(map[&p].path, p);
        }
        assert_eq!(map["/Users/jindy/Library/Caches/x.db"].level, "safe");
        assert_eq!(map["/Users/jindy/Models/m.gguf"].level, "keep");
    }
}
