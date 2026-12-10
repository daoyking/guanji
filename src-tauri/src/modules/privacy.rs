//! 隐私清理（首期低风险范围）：Finder 最近使用项目 + 棱镜剪贴板历史。
//!
//! 红线：
//! - 只处理白名单内的 sfl/sfl2 文件与棱镜自己的剪贴板数据库，绝不删除原始文件。
//! - 浏览器 Cookie / 历史、系统日志等一律不纳入，UI 明确标注未覆盖。
//! - 清理默认经确认桥；sfl 文件移到废纸篓，剪贴板只删未固定条目。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrivacyItem {
    pub id: String,
    pub name: String,
    pub category: String,
    pub path: String,
    pub entry_count: usize,
    pub size_bytes: u64,
    pub exists: bool,
    pub detail: String,
}

const SFL_IDS: &[&str] = &["recent_documents", "recent_applications", "clipboard_history"];
const SFL_PREFIX: &str = "com.apple.LSSharedFileList.";

/// 纯函数：只允许已知 id，去重并保持输入顺序。
pub fn filter_known_ids(ids: &[String]) -> Vec<String> {
    let known: HashSet<&str> = SFL_IDS.iter().copied().collect();
    let mut seen = HashSet::new();
    ids.iter()
        .filter(|id| known.contains(id.as_str()) && seen.insert((*id).clone()))
        .cloned()
        .collect()
}

/// 纯函数：sfl 候选必须在 sharedfilelist 目录内，文件名匹配白名单前缀与扩展名。
pub fn is_allowed_sfl_path(path: &Path) -> bool {
    let name = match path.file_name().and_then(|n| n.to_str()) {
        Some(n) => n,
        None => return false,
    };
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let parent_ok = path
        .parent()
        .map(|p| p.ends_with("Application Support/com.apple.sharedfilelist"))
        .unwrap_or(false);
    let name_ok = name.starts_with(SFL_PREFIX)
        && (name.ends_with(".sfl") || name.ends_with(".sfl2"));
    parent_ok && name_ok
}

fn sfl_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join("Library/Application Support/com.apple.sharedfilelist"))
}

fn candidates_for(id: &str) -> Vec<PathBuf> {
    let dir = match sfl_dir() {
        Some(d) => d,
        None => return Vec::new(),
    };
    let suffix = match id {
        "recent_documents" => "RecentDocuments",
        "recent_applications" => "RecentApplications",
        _ => return Vec::new(),
    };
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    let mut result: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| is_allowed_sfl_path(p))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.contains(suffix))
                .unwrap_or(false)
        })
        .collect();
    result.sort();
    result
}

/// 只读扫描：返回条目数、实测占用与说明。不修改任何文件。
#[tauri::command]
pub fn scan_privacy_items() -> Result<Vec<PrivacyItem>, String> {
    let mut items = Vec::new();

    for (id, name) in [
        ("recent_documents", "Finder 最近使用的文档"),
        ("recent_applications", "Finder 最近使用的应用"),
    ] {
        let paths = candidates_for(id);
        let size_bytes = paths
            .iter()
            .filter_map(|p| fs::metadata(p).ok())
            .map(|m| m.len())
            .sum();
        items.push(PrivacyItem {
            id: id.to_string(),
            name: name.to_string(),
            category: "finder".to_string(),
            path: paths
                .first()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            entry_count: paths.len(),
            size_bytes,
            exists: !paths.is_empty(),
            detail: "仅清除「最近使用」记录，不会删除原文件".to_string(),
        });
    }

    let (clip_count, clip_bytes) = crate::db::with_db(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM clip_entries WHERE pinned = 0",
            [],
            |r| r.get(0),
        ).unwrap_or(0);
        let bytes: i64 = conn.query_row(
            "SELECT COALESCE(SUM(LENGTH(content)), 0) FROM clip_entries WHERE pinned = 0",
            [],
            |r| r.get(0),
        ).unwrap_or(0);
        Ok((count as usize, bytes as u64))
    }).unwrap_or((0, 0));
    items.push(PrivacyItem {
        id: "clipboard_history".to_string(),
        name: "剪贴板历史（棱镜内）".to_string(),
        category: "clipboard".to_string(),
        path: "棱镜本地数据库".to_string(),
        entry_count: clip_count,
        size_bytes: clip_bytes,
        exists: clip_count > 0,
        detail: "只删未固定的历史条目；已固定条目保留".to_string(),
    });

    Ok(items)
}

/// 清理：sfl 移废纸篓，剪贴板未固定条目删除。返回实测计数。
#[tauri::command]
pub async fn clean_privacy_items(ids: Vec<String>) -> Result<String, String> {
    let ids = filter_known_ids(&ids);
    if ids.is_empty() {
        return Err("没有可清理的项目".to_string());
    }
    let mut sfl_count = 0usize;
    let mut freed = 0u64;
    let mut fails = Vec::new();
    for id in &ids {
        for path in candidates_for(id) {
            if !is_allowed_sfl_path(&path) {
                continue;
            }
            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            match crate::modules::move_to_trash(&path) {
                Ok(_) => {
                    sfl_count += 1;
                    freed += size;
                }
                Err(e) => fails.push(format!("{}: {}", path.display(), e)),
            }
        }
    }

    let mut clip_count = 0usize;
    if ids.iter().any(|i| i == "clipboard_history") {
        clip_count = tokio::task::spawn_blocking(|| {
            crate::db::with_db(|conn| {
                Ok(conn.execute("DELETE FROM clip_entries WHERE pinned = 0", [])?)
            })
        })
        .await
        .map_err(|e| e.to_string())??;
    }

    if sfl_count == 0 && clip_count == 0 {
        return Err(format!("没有实际清理任何项目{}",
            if fails.is_empty() { String::new() } else { format!("：{}", fails.join("；")) }));
    }
    let _ = crate::db::record_operation(
        crate::db::operation_actions::PRIVACY_CLEAN,
        &ids.join(","),
        freed,
        &format!("最近项目 {} 项，剪贴板 {} 条", sfl_count, clip_count),
    );

    let mut msg = format!(
        "已清理 Finder 最近项目 {} 项、剪贴板历史 {} 条，未删除任何原文件{}",
        sfl_count, clip_count,
        if freed > 0 { format!("（记录数据 {:.0} KB）", freed as f64 / 1024.0) } else { String::new() }
    );
    if !fails.is_empty() {
        msg.push_str(&format!("；部分项未完成：{}", fails.join("；")));
    }
    Ok(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_ids_dedupes_and_rejects_unknown() {
        let ids = vec![
            "recent_documents".to_string(),
            "recent_documents".to_string(),
            "browser_cookies".to_string(),
            "clipboard_history".to_string(),
        ];
        assert_eq!(
            filter_known_ids(&ids),
            vec!["recent_documents", "clipboard_history"]
        );
        assert!(filter_known_ids(&[]).is_empty());
    }

    #[test]
    fn sfl_path_whitelist_accepts_expected_files() {
        let base = Path::new("/Users/test/Library/Application Support/com.apple.sharedfilelist");
        assert!(is_allowed_sfl_path(&base.join("com.apple.LSSharedFileList.RecentDocuments.sfl2")));
        assert!(is_allowed_sfl_path(&base.join("com.apple.LSSharedFileList.RecentApplications.sfl")));
    }

    #[test]
    fn sfl_path_whitelist_rejects_other_locations() {
        assert!(!is_allowed_sfl_path(Path::new("/tmp/com.apple.LSSharedFileList.RecentDocuments.sfl2")));
        assert!(!is_allowed_sfl_path(Path::new(
            "/Users/test/Library/Application Support/com.apple.sharedfilelist/other.txt"
        )));
        assert!(!is_allowed_sfl_path(Path::new(
            "/Users/test/Library/Application Support/com.apple.sharedfilelist/../evil.sfl2"
        )));
    }

    #[test]
    fn browser_data_is_not_a_known_id() {
        let ids = vec!["browser_cookies".to_string(), "browser_history".to_string()];
        assert!(filter_known_ids(&ids).is_empty());
    }

    #[test]
    fn candidates_for_unknown_id_is_empty() {
        assert!(candidates_for("browser_cookies").is_empty());
    }

    /// SOP 验收：实跑剪贴板痕迹清理，核对原文件完好、固定条目保留、Finder 痕迹零变化。
    /// `com.apple.sharedfilelist` 受 TCC 保护，执行环境无法写入测试 sfl，
    /// 因此用 scan 前后快照验证 sfl 分支未被误触（该分支另有白名单单测覆盖）。
    /// 运行：`cargo test sop_privacy_clean_keeps_original_files -- --ignored --nocapture`
    struct PrivacySopGuard {
        originals: Vec<PathBuf>,
        token: String,
    }

    impl Drop for PrivacySopGuard {
        fn drop(&mut self) {
            for path in &self.originals {
                let _ = fs::remove_file(path);
            }
            let _ = crate::db::with_db(|conn| {
                conn.execute(
                    "DELETE FROM clip_entries WHERE content LIKE ?1",
                    rusqlite::params![format!("%{}%", self.token)],
                )?;
                Ok(())
            });
        }
    }

    #[tokio::test]
    #[ignore = "SOP 验收：会操作本机剪贴板数据库，需手动运行"]
    async fn sop_privacy_clean_keeps_original_files() {
        let _ = crate::db::init_db();
        let token = format!("prism_sop_privacy_{}", uuid::Uuid::new_v4().simple());

        // 两个「原文件」，剪贴板条目只记录它们的路径
        let originals: Vec<PathBuf> = ["a", "b"]
            .iter()
            .map(|s| std::env::temp_dir().join(format!("{}_{}.txt", token, s)))
            .collect();
        for (i, path) in originals.iter().enumerate() {
            fs::write(path, format!("original-{}", i)).unwrap();
        }

        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as f64;
        crate::db::with_db(|conn| {
            for (i, path) in originals.iter().enumerate() {
                conn.execute(
                    "INSERT INTO clip_entries (content, kind, created_at, pinned) VALUES (?1,'text',?2,0)",
                    rusqlite::params![format!("file://{}", path.display()), ts + i as f64],
                )?;
            }
            conn.execute(
                "INSERT INTO clip_entries (content, kind, created_at, pinned) VALUES (?1,'text',?2,1)",
                rusqlite::params![format!("file://{}", originals[0].display()), ts],
            )?;
            Ok(())
        })
        .unwrap();

        let guard = PrivacySopGuard {
            originals: originals.clone(),
            token: token.clone(),
        };

        let snapshot = |items: &[PrivacyItem]| -> Vec<(String, String, usize, u64, bool)> {
            items
                .iter()
                .filter(|i| i.category == "finder")
                .map(|i| (i.id.clone(), i.path.clone(), i.entry_count, i.size_bytes, i.exists))
                .collect()
        };
        let before = scan_privacy_items().unwrap();
        let finder_before = snapshot(&before);
        let clips_before = before.iter().find(|i| i.id == "clipboard_history").unwrap();
        assert!(clips_before.entry_count >= 2, "扫描应发现未固定剪贴板条目");

        let msg = clean_privacy_items(vec!["clipboard_history".to_string()])
            .await
            .expect("清理应成功");
        assert!(msg.contains("未删除任何原文件"));

        // Finder 最近项目痕迹前后完全一致
        let after = scan_privacy_items().unwrap();
        assert_eq!(snapshot(&after), finder_before, "未选中的 Finder 痕迹不应变化");

        let (unpinned, pinned) = crate::db::with_db(|conn| {
            let unpinned: i64 = conn.query_row(
                "SELECT COUNT(*) FROM clip_entries WHERE content LIKE ?1 AND pinned = 0",
                rusqlite::params![format!("%{}%", token)],
                |r| r.get(0),
            )?;
            let pinned: i64 = conn.query_row(
                "SELECT COUNT(*) FROM clip_entries WHERE content LIKE ?1 AND pinned = 1",
                rusqlite::params![format!("%{}%", token)],
                |r| r.get(0),
            )?;
            Ok((unpinned, pinned))
        })
        .unwrap();
        assert_eq!(unpinned, 0, "未固定条目应被清空");
        assert_eq!(pinned, 1, "固定条目必须保留");

        // 原文件完好
        for (i, path) in originals.iter().enumerate() {
            assert_eq!(
                fs::read_to_string(path).unwrap(),
                format!("original-{}", i),
                "原文件不应被清理"
            );
        }

        drop(guard);
    }
}
