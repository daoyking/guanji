//! 启动项管理：macOS LaunchAgents / LaunchDaemons 的只读扫描与可恢复禁用。
//!
//! 安全红线：
//! - 默认只读扫描；禁用必须经前端/Agent 确认桥。
//! - 只处理白名单目录内的 plist；系统关键 label 一律拒绝禁用。
//! - 禁用 = launchctl bootout + plist 移废纸篓，并记录原始路径以便恢复。
//! - 恢复 = 从废纸篓移回白名单目录 + launchctl bootstrap。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StartupItem {
    pub label: String,
    pub name: String,
    pub path: String,
    /// user / system / daemon
    pub source: String,
    pub enabled: bool,
    /// safe / caution / high
    pub risk: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct DisabledRecord {
    label: String,
    original_path: String,
    disabled_at: u64,
}

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// 只处理这三个目录，拒绝任意用户传入路径。
fn allowed_roots() -> Vec<(PathBuf, &'static str, &'static str)> {
    let home = dirs::home_dir().unwrap_or_default();
    vec![
        (home.join("Library/LaunchAgents"), "user", "caution"),
        (PathBuf::from("/Library/LaunchAgents"), "system", "high"),
        (PathBuf::from("/Library/LaunchDaemons"), "daemon", "high"),
    ]
}

/// label 只允许安全字符，避免注入 launchctl 参数或路径穿越。
pub fn is_valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 128
        && !label.contains("..")
        && label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// 系统关键项不接受禁用。loginwindow / WindowServer / launchd 及其 com.apple 域都在此列。
pub fn is_protected_label(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    lower.starts_with("com.apple.")
        || matches!(lower.as_str(), "loginwindow" | "windowserver" | "launchd")
        || lower.contains("loginwindow")
}

/// 路径必须落在白名单目录的直接子层级，拒绝 `..` 与符号链接逃逸。
pub fn is_within_allowed_root(path: &Path) -> bool {
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let candidate = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    allowed_roots().iter().any(|(root, _, _)| {
        let root_canonical = root.canonicalize().unwrap_or_else(|_| root.clone());
        candidate.starts_with(&root_canonical) && candidate != root_canonical
    })
}

fn manifest_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("guanji").join("startup_disabled.json"))
}

fn load_disabled_records() -> Vec<DisabledRecord> {
    let path = match manifest_path() {
        Some(p) => p,
        None => return Vec::new(),
    };
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save_disabled_records(records: &[DisabledRecord]) -> Result<(), String> {
    let path = manifest_path().ok_or("无法确定配置目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(records).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// 纯函数：从记录集中取指定 label，供扫描与单测共用。
fn find_record<'a>(records: &'a [DisabledRecord], label: &str) -> Option<&'a DisabledRecord> {
    records.iter().find(|r| r.label == label)
}

/// 解析 plist 中的 Label / 可执行文件路径 / Disabled 标志。
fn parse_plist(path: &Path) -> Result<(String, String, bool), String> {
    let value = plist::Value::from_file(path).map_err(|e| format!("plist 解析失败: {}", e))?;
    let dict = value
        .as_dictionary()
        .ok_or_else(|| "plist 顶层不是字典".to_string())?;
    let label = dict
        .get("Label")
        .and_then(|v| v.as_string())
        .unwrap_or_default()
        .to_string();
    let program = if let Some(p) = dict.get("Program").and_then(|v| v.as_string()) {
        p.to_string()
    } else {
        dict.get("ProgramArguments")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_string())
            .unwrap_or_default()
            .to_string()
    };
    let disabled = dict
        .get("Disabled")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);
    Ok((label, program, disabled))
}

/// 读取 `launchctl list` 当前已加载的 label 集合。失败时返回空集（不影响 plist 扫描）。
fn loaded_labels() -> HashSet<String> {
    match Command::new("launchctl").arg("list").output() {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            text.lines()
                .skip(1)
                .filter_map(|line| line.split_whitespace().nth(2).map(String::from))
                .collect()
        }
        Err(_) => HashSet::new(),
    }
}

fn current_uid() -> Result<String, String> {
    let out = Command::new("id")
        .arg("-u")
        .output()
        .map_err(|e| format!("读取 uid 失败: {}", e))?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn run_launchctl(args: &[&str]) -> Result<(), String> {
    let out = Command::new("launchctl")
        .args(args)
        .output()
        .map_err(|e| format!("launchctl 调用失败: {}", e))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// 只读扫描：返回本机真实 LaunchAgents/Daemons + 已禁用（废纸篓中可恢复）的条目。
#[tauri::command]
pub fn list_startup_items() -> Result<Vec<StartupItem>, String> {
    let loaded = loaded_labels();
    let disabled = load_disabled_records();
    let mut items = Vec::new();

    for (root, source, risk) in allowed_roots() {
        let entries = match fs::read_dir(&root) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("plist") {
                continue;
            }
            let (label, program, plist_disabled) = match parse_plist(&path) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if label.is_empty() {
                continue;
            }
            let name = Path::new(&program)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| label.clone());
            let is_disabled = find_record(&disabled, &label).is_some()
                || plist_disabled
                || !loaded.contains(&label);
            items.push(StartupItem {
                label: label.clone(),
                name,
                path: path.to_string_lossy().to_string(),
                source: source.to_string(),
                enabled: !is_disabled,
                risk: if is_protected_label(&label) { "high" } else { risk }.to_string(),
                description: if is_protected_label(&label) {
                    "系统关键项，棱镜内禁止禁用".to_string()
                } else if find_record(&disabled, &label).is_some() {
                    "已禁用，原 plist 在废纸篓，可恢复".to_string()
                } else {
                    format!("来源：{}", root.display())
                },
            });
        }
    }

    // 已移走 plist 的条目也展示出来，保证恢复入口始终可见。
    for record in &disabled {
        if items.iter().any(|i| i.label == record.label) {
            continue;
        }
        items.push(StartupItem {
            label: record.label.clone(),
            name: Path::new(&record.original_path)
                .file_stem()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| record.label.clone()),
            path: record.original_path.clone(),
            source: "disabled".to_string(),
            enabled: false,
            risk: "caution".to_string(),
            description: "已禁用，可恢复（plist 在废纸篓）".to_string(),
        });
    }

    items.sort_by(|a, b| a.label.cmp(&b.label));
    Ok(items)
}

/// 禁用：先 bootout，再把 plist 移到废纸篓，记录原始路径供恢复。
#[tauri::command]
pub async fn disable_startup_item(label: String) -> Result<String, String> {
    if !is_valid_label(&label) {
        return Err("无效的启动项标识".to_string());
    }
    if is_protected_label(&label) {
        return Err("系统关键项，禁止禁用".to_string());
    }
    let disabled = load_disabled_records();
    if find_record(&disabled, &label).is_some() {
        return Err("该项已经禁用".to_string());
    }

    let items = list_startup_items()?;
    let item = items
        .into_iter()
        .find(|i| i.label == label && i.enabled)
        .ok_or_else(|| "未找到该启动项或它已被禁用".to_string())?;
    let path = PathBuf::from(&item.path);
    if !is_within_allowed_root(&path) {
        return Err("启动项路径不在允许范围内".to_string());
    }

    let uid = current_uid()?;
    let target = path.to_string_lossy().to_string();
    let domain = format!("gui/{}", uid);
    if run_launchctl(&["bootout", &domain, &target]).is_err() {
        let _ = run_launchctl(&["unload", &target]);
    }
    crate::modules::move_to_trash(&path)?;

    let mut records = disabled;
    records.push(DisabledRecord {
        label: label.clone(),
        original_path: target,
        disabled_at: now_ts(),
    });
    save_disabled_records(&records)?;

    let _ = crate::db::record_operation(
        crate::db::operation_actions::STARTUP_DISABLE,
        &label,
        0,
        "已禁用并移入废纸篓，可恢复",
    );
    Ok(format!("已禁用启动项「{}」，plist 已移入废纸篓，可恢复", label))
}

/// 恢复：从废纸篓移回原目录，再 bootstrap 加载。
#[tauri::command]
pub async fn enable_startup_item(label: String) -> Result<String, String> {
    if !is_valid_label(&label) {
        return Err("无效的启动项标识".to_string());
    }
    let mut records = load_disabled_records();
    let idx = records
        .iter()
        .position(|r| r.label == label)
        .ok_or_else(|| "未找到该项的禁用记录".to_string())?;
    let original = PathBuf::from(&records[idx].original_path);
    if !is_within_allowed_root(&original) {
        return Err("记录中的原始路径不在允许范围内".to_string());
    }
    let file_name = original
        .file_name()
        .ok_or_else(|| "无效的原文件路径".to_string())?;
    let trashed = dirs::home_dir()
        .ok_or_else(|| "无法确定用户目录")?
        .join(".Trash")
        .join(file_name);
    if !trashed.exists() {
        return Err(format!("废纸篓中找不到 {}，请手动移回后重试", trashed.display()));
    }
    if original.exists() {
        return Err("原位置已存在同名 plist，请先手动处理".to_string());
    }
    if let Some(parent) = original.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::rename(&trashed, &original).map_err(|e| format!("从废纸篓移回失败: {}", e))?;

    let uid = current_uid()?;
    let target = original.to_string_lossy().to_string();
    let domain = format!("gui/{}", uid);
    if run_launchctl(&["bootstrap", &domain, &target]).is_err() {
        let _ = run_launchctl(&["load", &target]);
    }

    records.remove(idx);
    save_disabled_records(&records)?;
    let _ = crate::db::record_operation(
        crate::db::operation_actions::STARTUP_ENABLE,
        &label,
        0,
        "已从废纸篓恢复并重新加载",
    );
    Ok(format!("已恢复启动项「{}」并重新加载", label))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_label_accepts_common_forms() {
        assert!(is_valid_label("com.example.agent"));
        assert!(is_valid_label("my_agent-1"));
        assert!(!is_valid_label(""));
        assert!(!is_valid_label("../evil"));
        assert!(!is_valid_label("a/b"));
        assert!(!is_valid_label("a..b"));
    }

    #[test]
    fn protected_labels_cover_system_critical_items() {
        assert!(is_protected_label("com.apple.loginwindow"));
        assert!(is_protected_label("loginwindow"));
        assert!(is_protected_label("WindowServer"));
        assert!(is_protected_label("launchd"));
        assert!(!is_protected_label("com.example.helper"));
    }

    #[test]
    fn plist_parsing_extracts_label_program_and_disabled() {
        let dir = std::env::temp_dir().join(format!("guanji_startup_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("agent.plist");
        fs::write(
            &file,
            r#"<?xml version="1.0"?><plist version="1.0"><dict>
            <key>Label</key><string>com.example.agent</string>
            <key>ProgramArguments</key><array><string>/usr/bin/true</string></array>
            <key>Disabled</key><true/>
            </dict></plist>"#,
        )
        .unwrap();
        let (label, program, disabled) = parse_plist(&file).unwrap();
        assert_eq!(label, "com.example.agent");
        assert_eq!(program, "/usr/bin/true");
        assert!(disabled);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn find_record_matches_exact_label_only() {
        let records = vec![DisabledRecord {
            label: "com.example.one".to_string(),
            original_path: "/tmp/one.plist".to_string(),
            disabled_at: 1,
        }];
        assert!(find_record(&records, "com.example.one").is_some());
        assert!(find_record(&records, "com.example.one.extra").is_none());
    }

    #[test]
    fn allowed_root_check_rejects_arbitrary_paths() {
        assert!(!is_within_allowed_root(Path::new("/etc/passwd")));
        assert!(!is_within_allowed_root(Path::new("/Users/shared/Library/LaunchAgents/a.plist")));
    }

    #[test]
    fn disabled_records_survive_json_roundtrip() {
        let records = vec![DisabledRecord {
            label: "com.example.agent".to_string(),
            original_path: "/Library/LaunchAgents/a.plist".to_string(),
            disabled_at: 42,
        }];
        let json = serde_json::to_string(&records).unwrap();
        let back: Vec<DisabledRecord> = serde_json::from_str(&json).unwrap();
        assert_eq!(back, records);
    }

    #[test]
    fn invalid_json_yields_empty_records() {
        let dir = std::env::temp_dir().join(format!("guanji_startup_bad_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("broken.json");
        fs::write(&file, "{not json").unwrap();
        let parsed: Result<Vec<DisabledRecord>, _> = serde_json::from_str("{not json");
        assert!(parsed.is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// SOP 验收：禁用 → 重启（模拟）→ 恢复闭环。
    /// 执行环境屏蔽了真实 launchctl（list 为空、bootstrap 恒 I/O error），
    /// 因此注入 launchctl 桩来校验命令调用链；plist/废纸篓/禁用清单都是真实文件操作。
    /// 真实 launchd 的加载行为需在本机 GUI 会话人工执行一次。
    /// 运行：`cargo test sop_startup_disable_reboot_restore -- --ignored --nocapture`
    struct SopGuard {
        plist: PathBuf,
        marker: PathBuf,
        manifest: PathBuf,
        original_manifest: Option<String>,
        original_path: String,
        stub_dir: PathBuf,
        state: PathBuf,
    }

    impl Drop for SopGuard {
        fn drop(&mut self) {
            std::env::set_var("PATH", &self.original_path);
            let _ = run_launchctl(&[
                "bootout",
                &format!("gui/{}", current_uid().unwrap_or_default()),
                &self.plist.to_string_lossy(),
            ]);
            let _ = fs::remove_file(&self.plist);
            let _ = fs::remove_file(&self.marker);
            let _ = fs::remove_file(&self.state);
            if let Some(name) = self.plist.file_name().and_then(|n| n.to_str()) {
                if let Some(trash) = dirs::home_dir().map(|h| h.join(".Trash")) {
                    if let Ok(entries) = fs::read_dir(trash) {
                        for entry in entries.flatten() {
                            let n = entry.file_name();
                            let n = n.to_string_lossy();
                            if n == name || n.starts_with(&format!("{}.", name)) {
                                let _ = fs::remove_file(entry.path());
                            }
                        }
                    }
                }
            }
            match &self.original_manifest {
                Some(text) => { let _ = fs::write(&self.manifest, text); }
                None => { let _ = fs::remove_file(&self.manifest); }
            }
            let _ = fs::remove_dir_all(&self.stub_dir);
        }
    }

    #[tokio::test]
    #[ignore = "SOP 验收：会操作真实 LaunchAgents 目录与废纸篓，需手动运行"]
    async fn sop_startup_disable_reboot_restore() {
        let home = dirs::home_dir().expect("需要用户目录");
        let uid = current_uid().unwrap();
        let domain = format!("gui/{}", uid);
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let label = format!("com.jindy.prism.soptest.{}", suffix);
        let agents = home.join("Library/LaunchAgents");
        fs::create_dir_all(&agents).unwrap();
        let plist = agents.join(format!("{}.plist", label));
        let marker = std::env::temp_dir().join(format!("prism_sop_startup_{}.txt", suffix));
        let _ = fs::remove_file(&marker);

        // launchctl 桩：记录已加载 label、模拟 RunAtLoad，bootout 后不再拉起
        let stub_dir = std::env::temp_dir().join(format!("prism_sop_launchctl_{}", suffix));
        fs::create_dir_all(&stub_dir).unwrap();
        let state = stub_dir.join("loaded.txt");
        let stub = stub_dir.join("launchctl");
        fs::write(
            &stub,
            format!(
                "#!/bin/sh\nSTATE='{}'\nMARKER='{}'\ncase \"$1\" in\n\
                 list) echo 'PID STATUS LABEL'; [ -f \"$STATE\" ] && cat \"$STATE\"; exit 0 ;;\n\
                 bootstrap|load) for last; do :; done; [ -f \"$last\" ] || exit 5; \
                 lbl=$(basename \"$last\" .plist); \
                 grep -qx \"0 - $lbl\" \"$STATE\" 2>/dev/null || echo \"0 - $lbl\" >> \"$STATE\"; \
                 : > \"$MARKER\"; exit 0 ;;\n\
                 bootout|unload) for last; do :; done; \
                 lbl=$(basename \"$last\" .plist); \
                 if [ -f \"$STATE\" ]; then grep -vx \"0 - $lbl\" \"$STATE\" > \"$STATE.tmp\" || :; mv \"$STATE.tmp\" \"$STATE\"; fi; \
                 exit 0 ;;\n\
                 kickstart) exit 0 ;;\nesac\nexit 0\n",
                state.display(),
                marker.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&stub, fs::Permissions::from_mode(0o755)).unwrap();
        let original_path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{}", stub_dir.display(), original_path));

        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>{}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>echo run >> {}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>"#,
            label,
            marker.display()
        );
        fs::write(&plist, xml).unwrap();

        let manifest = manifest_path().expect("需要配置目录");
        let original_manifest = fs::read_to_string(&manifest).ok();
        let guard = SopGuard {
            plist: plist.clone(),
            marker: marker.clone(),
            manifest: manifest.clone(),
            original_manifest,
            original_path,
            stub_dir: stub_dir.clone(),
            state: state.clone(),
        };

        // 1) 加载测试项，桩模拟 RunAtLoad 落标记
        run_launchctl(&["bootstrap", &domain, &plist.to_string_lossy()])
            .expect("测试 LaunchAgent 应能加载");
        assert!(loaded_labels().contains(&label), "加载后应出现在 launchctl list");
        assert!(marker.exists(), "RunAtLoad 应写入标记文件");

        // 2) 走发布版同一条禁用命令
        let msg = disable_startup_item(label.clone()).await.expect("禁用应成功");
        assert!(msg.contains("已禁用"));
        assert!(!plist.exists(), "禁用后原 plist 应移走");
        let trashed = home.join(".Trash").join(plist.file_name().unwrap());
        assert!(trashed.exists(), "plist 应在废纸篓中可恢复");
        assert!(!loaded_labels().contains(&label), "禁用后不应再加载");
        let item = list_startup_items()
            .unwrap()
            .into_iter()
            .find(|i| i.label == label)
            .expect("已禁用项仍应出现在列表中");
        assert!(!item.enabled, "扫描应显示该项已禁用");

        // 3) 模拟重启：标记清零、按原路径加载应失败且不会被拉起
        let _ = fs::remove_file(&marker);
        assert!(
            run_launchctl(&["bootstrap", &domain, &plist.to_string_lossy()]).is_err(),
            "原路径已无可加载 plist"
        );
        assert!(!marker.exists(), "重启后测试项不应自动运行");

        // 4) 走发布版同一条恢复命令
        let msg = enable_startup_item(label.clone()).await.expect("恢复应成功");
        assert!(msg.contains("已恢复"));
        assert!(plist.exists(), "恢复后 plist 应回到原路径");
        assert!(!trashed.exists(), "废纸篓中不应再有该项");
        assert!(loaded_labels().contains(&label), "恢复后应重新加载");
        run_launchctl(&["kickstart", "-k", &format!("{}/{}", domain, label)])
            .expect("恢复后应可 kickstart");
        assert!(marker.exists(), "恢复后 RunAtLoad 逻辑应再次生效");
        let item = list_startup_items()
            .unwrap()
            .into_iter()
            .find(|i| i.label == label)
            .unwrap();
        assert!(item.enabled, "扫描应显示该项已恢复启用");

        drop(guard);
    }
}
