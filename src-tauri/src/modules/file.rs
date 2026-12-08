//! Module for file management (large files, cleanup, duplicates)

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Serialize, Clone, Debug)]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub size_mb: f64,
    pub modified: String,
}

/// 目录树节点（供 treemap 空间可视化）。size_bytes = 自身及所有子孙文件大小之和。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StorageNode {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub file_count: usize,
    pub children: Vec<StorageNode>,
}

/// 一个 treemap 矩形（Rust 端算好布局，前端零依赖直接画）。
#[derive(Serialize, Clone, Debug)]
pub struct TreemapRect {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub file_count: usize,
    /// 归一化坐标 0..1，前端乘以画布宽高
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub depth: usize,
}

const MB: u64 = 1_000_000u64;

// ─── 用户可配置的扫描目录 / 忽略目录 ─────────────────────────

const KEY_SCAN_DIRS: &str = "file_scan_dirs";
const KEY_IGNORE_DIRS: &str = "file_ignore_dirs";

/// 默认扫描根目录（用户未配置时使用）
fn default_scan_dirs() -> Vec<String> {
    let home = dirs::home_dir().unwrap_or_default();
    ["Downloads", "Desktop", "Documents", "Videos", "Music"]
        .iter()
        .map(|d| home.join(d).to_string_lossy().to_string())
        .collect()
}

/// 默认忽略项：按目录名匹配（任意层级），避免扫到代码依赖/版本库/系统库
fn default_ignore_dirs() -> Vec<String> {
    vec![
        "node_modules".into(),
        ".git".into(),
        "Library".into(),
        ".cache".into(),
    ]
}

/// 从 settings 读取 JSON 数组；未配置时返回 default
fn read_list(key: &str, default: Vec<String>) -> Vec<String> {
    let raw = crate::db::get_setting_inner(key).unwrap_or_default();
    if raw.trim().is_empty() {
        return default;
    }
    serde_json::from_str::<Vec<String>>(&raw).unwrap_or(default)
}

fn write_list(key: &str, list: &[String]) -> Result<(), String> {
    let raw = serde_json::to_string(list).map_err(|e| e.to_string())?;
    crate::db::with_db(|conn| {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, raw],
        )?;
        Ok(())
    })
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileScanConfig {
    pub scan_dirs: Vec<String>,
    pub ignore_dirs: Vec<String>,
}

/// 读取完整配置（扫描目录 + 忽略目录）
#[tauri::command]
pub fn file_get_config() -> FileScanConfig {
    FileScanConfig {
        scan_dirs: read_list(KEY_SCAN_DIRS, default_scan_dirs()),
        ignore_dirs: read_list(KEY_IGNORE_DIRS, default_ignore_dirs()),
    }
}

#[tauri::command]
pub fn file_set_scan_dirs(dirs: Vec<String>) -> Result<(), String> {
    write_list(KEY_SCAN_DIRS, &dirs)
}

#[tauri::command]
pub fn file_set_ignore_dirs(dirs: Vec<String>) -> Result<(), String> {
    write_list(KEY_IGNORE_DIRS, &dirs)
}

/// 判断某个目录是否应被忽略。
/// 规则（对每条 ignore 项）：
/// 1. 含路径分隔符 / 或以 ~ 开头 → 视为路径：规范化后判断是否为该路径本身或其子目录
/// 2. 否则 → 视为目录名：路径中任一层文件名与之相等即忽略（任意层级）
fn is_ignored(path: &Path, ignores: &[String]) -> bool {
    if ignores.is_empty() {
        return false;
    }
    // 目录名逐层比对（一次遍历同时覆盖「名称匹配」）
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    // 解析符号链接：macOS 原生文件夹对话框返回的是链接指向的真实路径，
    // 但扫描可能从 ~/Downloads 下的符号链接入口进入。两边都 canonicalize 后比较
    // 才能让「忽略真实路径」对「链接入口」同样生效。
    let path_canon = fs::canonicalize(path).ok();
    for rule in ignores {
        let rule = rule.trim();
        if rule.is_empty() {
            continue;
        }
        if rule.contains('/') || rule.starts_with('~') {
            // 路径规则：展开 ~ 后先做字符串前缀匹配
            let expanded = expand_tilde(rule);
            let rule_path = PathBuf::from(&expanded);
            if path == rule_path || path.starts_with(&rule_path) {
                return true;
            }
            // 再做符号链接解析后的匹配（真实路径 vs 真实路径）
            if let Some(pc) = &path_canon {
                if let Ok(rc) = fs::canonicalize(&rule_path) {
                    if *pc == rc || pc.starts_with(&rc) {
                        return true;
                    }
                }
            }
        } else if name == rule {
            // 目录名规则
            return true;
        }
    }
    false
}

fn expand_tilde(s: &str) -> String {
    if s == "~" {
        return dirs::home_dir().unwrap_or_default().to_string_lossy().to_string();
    }
    if let Some(rest) = s.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    s.to_string()
}

fn dir_size(path: &Path) -> Result<u64, std::io::Error> {
    let mut size = 0u64;
    if path.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let p = entry.path();
            if p.is_dir() {
                size += dir_size(&p)?;
            } else if let Ok(meta) = fs::metadata(&p) {
                size += meta.len();
            }
        }
    }
    Ok(size)
}

async fn collect_files(dir: &Path, threshold: u64, results: &mut Vec<FileEntry>, ignores: &[String]) {
    if !dir.exists() || !dir.is_dir() { return; }
    // 入口目录本身若被忽略（例如用户把某个扫描根加入了忽略），直接跳过
    if is_ignored(dir, ignores) { return; }
    let entries = match fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if is_ignored(&path, ignores) {
                continue;
            }
            if path.components().count() - dir.components().count() < 3 {
                Box::pin(collect_files(&path, threshold, results, ignores)).await;
            }
        } else if let Ok(meta) = fs::metadata(&path) {
            if meta.len() >= threshold {
                results.push(FileEntry {
                    path: path.to_string_lossy().to_string(),
                    name: entry.file_name().to_string_lossy().to_string(),
                    size_mb: meta.len() as f64 / MB as f64,
                    modified: format!("{:?}", meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)),
                });
            }
        }
    }
}

/// Scan Downloads for large files
#[tauri::command]
pub async fn scan_downloads(threshold_mb: Option<f64>) -> Result<Vec<FileEntry>, String> {
    let threshold = (threshold_mb.unwrap_or(100.0) * MB as f64) as u64;
    // dirs::download_dir() 已指向 ~/Downloads，切勿再 join("Downloads") 造成嵌套
    let download_dir = dirs::download_dir().ok_or("Cannot find Downloads directory")?;
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let mut results = Vec::new();
    collect_files(&download_dir, threshold, &mut results, &ignores).await;
    results.sort_by(|a, b| b.size_mb.partial_cmp(&a.size_mb).unwrap());
    Ok(results)
}

/// List large files across common user directories
#[tauri::command]
pub async fn list_large_files(threshold_mb: f64, limit: usize) -> Result<Vec<FileEntry>, String> {
    let threshold = (threshold_mb * MB as f64) as u64;
    let scan_dirs = read_list(KEY_SCAN_DIRS, default_scan_dirs());
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let mut results = Vec::new();
    for dir_str in &scan_dirs {
        let dir = PathBuf::from(expand_tilde(dir_str));
        if dir.exists() { collect_files(&dir, threshold, &mut results, &ignores).await; }
    }
    results.sort_by(|a, b| b.size_mb.partial_cmp(&a.size_mb).unwrap());
    results.truncate(limit);
    Ok(results)
}

/// 判断 Spotlight 结果路径是否应排除：系统关键路径或 .app 包内部。
fn spotlight_path_excluded(path: &Path) -> bool {
    let canon = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let canon_str = canon.to_string_lossy().to_string();
    let forbidden = ["/System", "/usr", "/bin", "/sbin", "/Library", "/private"];
    if forbidden.iter().any(|p| canon_str == *p || canon_str.starts_with(&format!("{}/", p))) {
        return true;
    }
    // 应用包内部资源不属于用户文稿
    path.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app"))
}

/// 全盘扫描大文件：基于 macOS Spotlight 元数据（mdfind），0.1 秒级覆盖整个磁盘，
/// 与系统「储存空间 → 文稿」用同一套索引。这是大文件列表的默认方式——
/// 旧的递归扫描只覆盖 Downloads/Documents 等少数目录，模型文件（~/Models）、
/// 归档（~/Archive）等大文件根本扫不到。
///
/// 过滤规则：
/// - 应用只按大小查普通文件（kMDItemFSSize > bytes），再逐个 metadata 复核；
/// - 排除 .app 包内部（属于应用，不算用户文稿）、系统关键路径、用户忽略项；
/// - Spotlight 不可用（命令失败）时返回明确错误，由前端提示改用目录扫描。
#[tauri::command]
pub async fn scan_all_large_files(threshold_mb: f64, limit: usize) -> Result<Vec<FileEntry>, String> {
    let threshold = (threshold_mb * MB as f64) as u64;
    if threshold == 0 {
        return Err("阈值必须大于 0 MB".into());
    }
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let query = format!("kMDItemFSSize > {}", threshold);

    let out = tokio::process::Command::new("/usr/bin/mdfind")
        .arg(&query)
        .output()
        .await
        .map_err(|e| format!("无法调用 Spotlight 扫描: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("Spotlight 扫描失败: {}", if err.is_empty() { "未知错误" } else { &err }));
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut results: Vec<FileEntry> = Vec::new();
    for line in stdout.lines() {
        let path_str = line.trim();
        if path_str.is_empty() { continue; }
        let path = PathBuf::from(path_str);

        // 只处理普通文件；.app 包内部（应用资源）不算用户文稿
        if !path.is_file() { continue; }
        if path.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app")) { continue; }

        // 系统关键路径 / 应用包内部一律排除
        if spotlight_path_excluded(&path) { continue; }

        // 用户忽略项（路径规则 + 名称规则）
        if is_ignored(&path, &ignores) { continue; }

        let meta = match fs::metadata(&path) { Ok(m) => m, Err(_) => continue };
        if meta.len() < threshold { continue; }
        results.push(FileEntry {
            path: path_str.to_string(),
            name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            size_mb: meta.len() as f64 / MB as f64,
            modified: format!("{:?}", meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)),
        });
    }
    results.sort_by(|a, b| b.size_mb.partial_cmp(&a.size_mb).unwrap());
    results.truncate(limit);
    Ok(results)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrashFailure {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrashResult {
    pub moved: Vec<String>,
    pub failed: Vec<TrashFailure>,
    /// 成功移到废纸篓的文件总字节数（供操作历史记录）
    #[serde(default)]
    pub freed_bytes: u64,
}

/// 把用户勾选的大文件移到废纸篓（可恢复，绝不永久删除）。
/// 安全约束：只接受普通文件；拒绝系统关键目录、废纸篓自身内的路径；
/// 同名文件加时间戳后缀避免覆盖。跨磁盘移动失败时返回明确原因。
#[tauri::command]
pub fn trash_files(paths: Vec<String>) -> Result<TrashResult, String> {
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let trash = home.join(".Trash");
    fs::create_dir_all(&trash).map_err(|e| format!("无法访问废纸篓: {}", e))?;
    let result = trash_files_to(paths, &trash);
    // 埋点：记录本次删除（失败不影响主流程）
    if !result.moved.is_empty() {
        let target = if result.moved.len() == 1 {
            result.moved[0].clone()
        } else {
            format!("{} 个文件", result.moved.len())
        };
        let detail = format!("移到废纸篓，可恢复{}项", result.moved.len());
        let _ = crate::db::record_operation(
            crate::db::operation_actions::TRASH_FILES,
            &target,
            result.freed_bytes,
            &detail,
        );
    }
    Ok(result)
}

/// 核心逻辑（trash 路径可注入，便于测试）
fn trash_files_to(paths: Vec<String>, trash: &Path) -> TrashResult {
    let trash_canon = trash.canonicalize().unwrap_or_else(|_| trash.to_path_buf());

    // 系统关键目录前缀，一律拒绝。注意不能笼统拒绝 /private——
    // macOS 的临时目录 canonicalize 后正是 /private/var/folders/...
    let forbidden = [
        "/System", "/usr", "/bin", "/sbin", "/Library",
        "/private/etc", "/private/var/db", "/private/var/root",
        "/.Trash",
    ];

    let mut moved = Vec::new();
    let mut failed = Vec::new();
    let mut freed_bytes = 0u64;

    for raw in paths {
        let expanded = expand_tilde(&raw);
        let path = PathBuf::from(&expanded);

        // 只处理普通文件，目录一律跳过（防止误删整个文件夹）
        if !path.is_file() {
            failed.push(TrashFailure {
                path: raw,
                reason: "不是普通文件或文件已不存在，已跳过".into(),
            });
            continue;
        }

        let canon = match path.canonicalize() {
            Ok(c) => c,
            Err(e) => {
                failed.push(TrashFailure { path: raw, reason: format!("无法解析路径: {}", e) });
                continue;
            }
        };

        let canon_str = canon.to_string_lossy().to_string();
        if forbidden.iter().any(|p| canon_str == *p || canon_str.starts_with(&format!("{}/", p))) {
            failed.push(TrashFailure {
                path: raw,
                reason: "系统关键路径，出于安全考虑拒绝删除".into(),
            });
            continue;
        }
        if canon.starts_with(&trash_canon) {
            failed.push(TrashFailure {
                path: raw,
                reason: "文件已在废纸篓中".into(),
            });
            continue;
        }

        let name = canon.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.is_empty() {
            failed.push(TrashFailure { path: raw, reason: "无法获取文件名".into() });
            continue;
        }

        let mut dest = trash.join(name);
        if dest.exists() {
            let stamp = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            dest = trash.join(format!("{}.{}", name, stamp));
        }

        match fs::rename(&canon, &dest) {
            Ok(_) => {
                // 用移动前的文件大小累计释放量（元数据此时仍可读）
                if let Ok(meta) = fs::metadata(&dest) {
                    freed_bytes = freed_bytes.saturating_add(meta.len());
                }
                moved.push(raw)
            }
            Err(e) => {
                let reason = if e.raw_os_error() == Some(18) {
                    "跨磁盘移动失败，请手动处理".into()
                } else {
                    format!("移动失败: {}", e)
                };
                failed.push(TrashFailure { path: raw, reason });
            }
        }
    }

    TrashResult { moved, failed, freed_bytes }
}

/// Clean temp/cache files: actually move them to Trash (recoverable).
/// 缓存清理的目标目录（与环境无关，供预估与清理共用，避免两处逻辑漂移）
fn temp_cache_targets() -> Vec<PathBuf> {
    let mut targets: Vec<PathBuf> = Vec::new();
    if let Some(cache) = dirs::cache_dir() {
        targets.push(cache.join("Tencent"));
    }
    if let Some(home) = dirs::home_dir() {
        targets.push(home.join(".cache"));
    }
    targets
}

#[tauri::command]
pub async fn clean_temp_files() -> Result<serde_json::Value, String> {
    let mut freed_bytes = 0u64;
    let mut cleaned_count = 0usize;
    let mut fails: Vec<String> = Vec::new();

    // 只针对明确的缓存目录整体处理，避免误伤用户数据
    let targets = temp_cache_targets();

    for path in targets {
        if !path.exists() || !path.is_dir() {
            continue;
        }
        let size = dir_size(&path).unwrap_or(0);
        match crate::modules::move_to_trash(&path) {
            Ok(_) => {
                freed_bytes += size;
                cleaned_count += 1;
            }
            Err(e) => fails.push(format!(
                "{}: {}",
                path.file_name().unwrap_or_default().to_string_lossy(),
                e
            )),
        }
    }

    let message = format!(
        "已清理 {} 项缓存，释放约 {:.1} MB（已移到废纸篓，可恢复）{}",
        cleaned_count,
        freed_bytes as f64 / 1_000_000.0,
        if fails.is_empty() { String::new() } else { format!("\n失败 {} 项：{}", fails.len(), fails.join("; ")) }
    );
    // 埋点：记录本次缓存清理
    if cleaned_count > 0 {
        let target = temp_cache_targets()
            .iter()
            .map(|p| p.file_name().unwrap_or_default().to_string_lossy().to_string())
            .collect::<Vec<_>>().join("、");
        let _ = crate::db::record_operation(
            crate::db::operation_actions::CLEAN_TEMP,
            &target,
            freed_bytes,
            &format!("{} 项缓存，可恢复", cleaned_count),
        );
    }
    Ok(serde_json::json!({
        "freed_bytes": freed_bytes,
        "cleaned_count": cleaned_count,
        "message": message
    }))
}

/// 内容指纹：FNV-1a 64 位哈希。纯标准库实现，零新依赖。
/// 分块读取避免大文件占用内存，块内按字节累加。
fn file_fingerprint(path: &Path) -> std::io::Result<u64> {
    const OFFSET: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let mut f = fs::File::open(path)?;
    let mut hash = OFFSET;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 { break; }
        for byte in &buf[..n] {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(PRIME);
        }
    }
    Ok(hash)
}

/// 快速采样指纹：只读文件头/尾/中间各 16KB，用于第一遍筛掉绝大多数不同文件，
/// 避免对全盘每个文件都做全量哈希。返回 (size, quick_hash)。
fn quick_fingerprint(path: &Path) -> std::io::Result<(u64, u64)> {
    const OFFSET: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let meta = fs::metadata(path)?;
    let size = meta.len();
    let mut f = fs::File::open(path)?;
    let mut hash = OFFSET ^ size;
    let sample = 16 * 1024usize;
    let mut buf = vec![0u8; sample];
    let feed = |hash: &mut u64, data: &[u8]| {
        for byte in data {
            *hash ^= *byte as u64;
            *hash = hash.wrapping_mul(PRIME);
        }
    };
    // 头部
    let n = f.read(&mut buf)?;
    feed(&mut hash, &buf[..n]);
    // 尾部（文件够大时）
    if size > sample as u64 {
        f.seek(SeekFrom::End(-(sample as i64)))?;
        let n = f.read(&mut buf)?;
        feed(&mut hash, &buf[..n]);
    }
    // 中部（文件 > 3 倍采样区时）
    if size > sample as u64 * 3 {
        f.seek(SeekFrom::Start(size / 2))?;
        let n = f.read(&mut buf)?;
        feed(&mut hash, &buf[..n]);
    }
    Ok((size, hash))
}

/// 判断一组文件是否真正重复：先按 (size, 采样指纹) 粗分组，组内再做全量哈希确认。
/// 返回按浪费空间降序排列的重复组（每组 ≥2 个文件）。
/// 从 SystemTime 的 Debug 串中取出秒级时间戳，用于「保留更新的一份」判据。
fn modified_secs(entry: &FileEntry) -> i64 {
    let s = &entry.modified;
    let Some(i) = s.find("tv_sec:") else { return 0 };
    s[i + 7..]
        .split(|c: char| !c.is_ascii_digit())
        .find(|p| !p.is_empty())
        .and_then(|p| p.parse().ok())
        .unwrap_or(0)
}

/// 副本保留优先级评分：分数越低越应该保留。
/// 优先保留正式目录、文件名干净的原件；下载/缓存目录与带副本后缀的优先删。
fn keep_score(entry: &FileEntry) -> i32 {
    let mut score = 0i32;
    let path = entry.path.to_lowercase();
    let name = entry.name.to_lowercase();

    // 明显的副本命名：copy / (1) / 副本 / 2 等
    let copy_marks = [" copy", "copy ", "(1)", "(2)", "(3)", "副本", " - 副本", "_copy", "-copy"];
    if copy_marks.iter().any(|m| name.contains(m)) {
        score += 6;
    }
    // 可再生/临时位置优先删
    let disposable = ["/downloads/", "/caches/", "/cache/", "/temporaryitems/", "/tmp/", "/trash/"];
    if disposable.iter().any(|p| path.contains(p)) {
        score += 4;
    }
    // 路径越深越可能是中间产物
    if PathBuf::from(&entry.path).components().count() > 6 {
        score += 1;
    }
    score
}

/// 把每组里最该保留的一份排到首位，其余按评分与路径稳定排序。
/// 同分时新修改的优先保留，再同分按路径字典序，保证结果确定。
fn order_keep_first(group: &mut Vec<FileEntry>) {
    group.sort_by(|a, b| {
        keep_score(a).cmp(&keep_score(b))
            .then_with(|| modified_secs(b).cmp(&modified_secs(a)))
            .then_with(|| a.path.cmp(&b.path))
    });
}

fn group_duplicates(files: Vec<FileEntry>) -> Vec<Vec<FileEntry>> {
    use std::collections::HashMap;
    // 第一遍：采样指纹粗分组（只排除明显不同的文件）
    let mut quick: HashMap<(u64, u64), Vec<FileEntry>> = HashMap::new();
    for f in files {
        let p = PathBuf::from(&f.path);
        match quick_fingerprint(&p) {
            Ok(key) => quick.entry(key).or_default().push(f),
            Err(_) => continue, // 读不到的文件跳过
        }
    }
    // 第二遍：粗分组内做全量哈希确认，杜绝采样碰撞导致的误报
    let mut final_groups: HashMap<u64, Vec<FileEntry>> = HashMap::new();
    for (_, candidates) in quick {
        if candidates.len() < 2 { continue; }
        let mut hashed: HashMap<u64, Vec<FileEntry>> = HashMap::new();
        for f in candidates {
            match file_fingerprint(&PathBuf::from(&f.path)) {
                Ok(h) => hashed.entry(h).or_default().push(f),
                Err(_) => continue,
            }
        }
        for (h, group) in hashed {
            if group.len() > 1 { final_groups.insert(h, group); }
        }
    }
    let mut groups: Vec<Vec<FileEntry>> = final_groups.into_values().collect();
    // 每组把最该保留的一份排到首位，前端默认保留它、其余可切换。
    for group in &mut groups {
        order_keep_first(group);
    }
    groups.sort_by(|a, b| {
        let wa = (a.len() - 1) as f64 * a[0].size_mb;
        let wb = (b.len() - 1) as f64 * b[0].size_mb;
        wb.partial_cmp(&wa).unwrap()
    });
    groups
}

fn entry_from_path(path: &Path, size: u64) -> FileEntry {
    FileEntry {
        path: path.to_string_lossy().to_string(),
        name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        size_mb: size as f64 / MB as f64,
        modified: fs::metadata(path)
            .and_then(|m| m.modified())
            .map(|t| format!("{:?}", t))
            .unwrap_or_default(),
    }
}

/// 在指定路径查找真正的内容重复文件（全量哈希确认，非仅按大小）。
#[tauri::command]
pub async fn find_duplicates(paths: Vec<String>) -> Result<Vec<Vec<FileEntry>>, String> {
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let mut candidates: Vec<FileEntry> = Vec::new();
    for path_str in paths {
        let path = PathBuf::from(expand_tilde(&path_str));
        if !path.exists() || !path.is_dir() { continue; }
        let mut stack = vec![path.clone()];
        while let Some(current) = stack.pop() {
            if is_ignored(&current, &ignores) { continue; }
            if let Ok(entries) = fs::read_dir(&current) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        if !is_ignored(&p, &ignores) && current.components().count() < 8 {
                            stack.push(p.clone());
                        }
                    } else if let Ok(meta) = fs::metadata(&p) {
                        if meta.len() >= 1024 { // 跳过极小的文件（哈希开销 > 收益）
                            candidates.push(entry_from_path(&p, meta.len()));
                        }
                    }
                }
            }
        }
    }
    Ok(group_duplicates(candidates))
}

/// 全盘扫描重复文件：Spotlight 找大文件 → 采样指纹粗分 → 全量哈希确认。
/// threshold_mb 过滤小文件（默认 10MB 以上才有清理意义），limit 限制返回组数。
#[tauri::command]
pub async fn find_duplicates_all(threshold_mb: f64, limit: usize) -> Result<Vec<Vec<FileEntry>>, String> {
    let threshold = (threshold_mb * MB as f64) as u64;
    if threshold == 0 { return Err("阈值必须大于 0 MB".into()); }
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let query = format!("kMDItemFSSize > {}", threshold);
    let out = tokio::process::Command::new("/usr/bin/mdfind")
        .arg(&query)
        .output()
        .await
        .map_err(|e| format!("无法调用 Spotlight 扫描: {}", e))?;
    if !out.status.success() {
        return Err("Spotlight 扫描失败，请改用指定目录扫描".into());
    }
    let mut candidates: Vec<FileEntry> = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let path = PathBuf::from(line.trim());
        if !path.is_file() { continue; }
        if spotlight_path_excluded(&path) { continue; }
        if is_ignored(&path, &ignores) { continue; }
        let size = match fs::metadata(&path) { Ok(m) => m.len(), Err(_) => continue };
        if size < threshold { continue; }
        candidates.push(entry_from_path(&path, size));
    }
    let mut groups = group_duplicates(candidates);
    groups.truncate(limit);
    Ok(groups)
}

// ─── 存储目录树 + treemap 布局 ──────────────────────────────

/// 内部可变树节点：先把 Spotlight 扁平结果沿路径插成树，再转成可序列化的 StorageNode。
#[derive(Default)]
struct TreeNode {
    name: String,
    path: String,
    size: u64,
    file_count: usize,
    children: std::collections::HashMap<String, TreeNode>,
}

impl TreeNode {
    fn insert_file(&mut self, parts: &[String], size: u64) {
        self.size = self.size.saturating_add(size);
        self.file_count += 1;
        if parts.is_empty() { return; }
        let child = self.children.entry(parts[0].clone()).or_insert_with(|| TreeNode {
            name: parts[0].clone(),
            path: if self.path == "/" {
                format!("/{}", parts[0])
            } else {
                format!("{}/{}", self.path, parts[0])
            },
            ..Default::default()
        });
        child.insert_file(&parts[1..], size);
    }

    fn to_storage_node(self, depth: usize, max_depth: usize) -> StorageNode {
        let mut kids: Vec<StorageNode> = self.children.into_values()
            .map(|c| c.to_storage_node(depth + 1, max_depth))
            .collect();
        kids.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
        // 超过深度的节点合并计数到自身，不再展开（避免 treemap 过碎）
        if depth >= max_depth {
            return StorageNode {
                name: self.name, path: self.path, size_bytes: self.size,
                file_count: self.file_count, children: Vec::new(),
            };
        }
        StorageNode {
            name: self.name,
            path: self.path,
            size_bytes: self.size,
            file_count: self.file_count,
            children: kids,
        }
    }
}

/// 把 (路径, 字节数) 列表聚合成目录树。公开以便单测。
fn build_storage_tree(entries: &[(String, u64)], max_depth: usize) -> StorageNode {
    let mut root = TreeNode {
        name: "全部".into(), path: "/".into(), ..Default::default()
    };
    for (path, size) in entries {
        let parts: Vec<String> = Path::new(path)
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                _ => None, // 跳过根目录 "/" 与 "." 等非普通组件
            })
            .collect();
        root.insert_file(&parts, *size);
    }
    root.to_storage_node(0, max_depth)
}

/// squarified treemap：把节点按面积切成尽量接近正方形的矩形（Bruls 等算法）。
/// 输入归一化到 0..1 的画布，输出带坐标的矩形列表，前端零依赖直接渲染。
fn squarify(nodes: &[StorageNode], x: f64, y: f64, w: f64, h: f64, depth: usize, out: &mut Vec<TreemapRect>) {
    if nodes.is_empty() || w <= 0.0 || h <= 0.0 { return; }
    let total: u64 = nodes.iter().map(|n| n.size_bytes).sum();
    if total == 0 { return; }

    // 按面积降序，逐个填充当前行，让行内矩形长宽比尽量接近 1
    let mut items: Vec<&StorageNode> = nodes.iter().collect();
    items.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    let scale = w * h / total as f64;
    let areas: Vec<f64> = items.iter().map(|n| n.size_bytes as f64 * scale).collect();

    let mut row: Vec<usize> = Vec::new();
    let mut cursor = 0.0; // 沿短边的进度
    let short = w.min(h);

    let flush = |out: &mut Vec<TreemapRect>, row: &[usize], areas: &[f64], cursor: &mut f64,
                 x: f64, y: f64, w: f64, h: f64, short: f64, items: &[&StorageNode]| {
        if row.is_empty() { return; }
        let row_total: f64 = row.iter().map(|&i| areas[i]).sum();
        let thickness = if short > 0.0 { row_total / short } else { 0.0 };
        // cursor = 当前行沿主方向的起始位置；off = 行内沿短边的偏移
        let mut off = 0.0;
        for &i in row {
            let len = if thickness > 0.0 { areas[i] / thickness } else { 0.0 };
            let (rx, ry, rw, rh) = if w >= h {
                // 宽画布：一列列往右推进，列内从上到下排
                (x + *cursor, y + off, thickness, len)
            } else {
                // 高画布：一行行往下推进，行内从左到右排
                (x + off, y + *cursor, len, thickness)
            };
            let n = items[i];
            out.push(TreemapRect {
                name: n.name.clone(), path: n.path.clone(), size_bytes: n.size_bytes,
                file_count: n.file_count, x: rx, y: ry, w: rw, h: rh, depth,
            });
            off += len;
        }
        *cursor += thickness;
    };

    // 判断把下一项加入当前行是否让最差长宽比变差（Bruls 判据）
    let worst = |row: &[usize], areas: &[f64], short: f64| -> f64 {
        if row.is_empty() || short <= 0.0 { return f64::INFINITY; }
        let sum: f64 = row.iter().map(|&i| areas[i]).sum();
        let max_a = row.iter().map(|&i| areas[i]).fold(0.0f64, f64::max);
        let min_a = row.iter().map(|&i| areas[i]).fold(f64::INFINITY, f64::min);
        let s2 = sum * sum;
        let t2 = short * short;
        ((t2 * max_a) / s2).max(s2 / (t2 * min_a))
    };

    for idx in 0..items.len() {
        let mut trial = row.clone();
        trial.push(idx);
        let current = worst(&row, &areas, short);
        let next = worst(&trial, &areas, short);
        if row.is_empty() || next <= current {
            row = trial;
        } else {
            flush(out, &row, &areas, &mut cursor, x, y, w, h, short, &items);
            row = vec![idx];
        }
    }
    flush(out, &row, &areas, &mut cursor, x, y, w, h, short, &items);
}

/// 全盘目录树聚合：Spotlight 找 >阈值 文件 → 沿路径聚合成树（目录大小=子项和）。
#[tauri::command]
pub async fn scan_storage_tree(threshold_mb: f64, max_depth: usize) -> Result<StorageNode, String> {
    let threshold = (threshold_mb * MB as f64) as u64;
    if threshold == 0 { return Err("阈值必须大于 0 MB".into()); }
    let ignores = read_list(KEY_IGNORE_DIRS, default_ignore_dirs());
    let query = format!("kMDItemFSSize > {}", threshold);
    let out = tokio::process::Command::new("/usr/bin/mdfind")
        .arg(&query)
        .output()
        .await
        .map_err(|e| format!("无法调用 Spotlight 扫描: {}", e))?;
    if !out.status.success() {
        return Err("Spotlight 扫描失败，请稍后重试".into());
    }
    let mut entries: Vec<(String, u64)> = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let path = PathBuf::from(line.trim());
        if !path.is_file() { continue; }
        if spotlight_path_excluded(&path) { continue; }
        if is_ignored(&path, &ignores) { continue; }
        let size = match fs::metadata(&path) { Ok(m) => m.len(), Err(_) => continue };
        if size >= threshold {
            entries.push((path.to_string_lossy().to_string(), size));
        }
    }
    let depth = if max_depth == 0 { 4 } else { max_depth.min(8) };
    Ok(build_storage_tree(&entries, depth))
}

/// 把目录树转成 treemap 矩形列表。
/// 自动跳过「只有一个子目录」的单链（如 / → Users → jindy），
/// 展开到真正有分支的层级再铺图，否则整张图只有一个色块没有意义。
#[tauri::command]
pub fn storage_treemap(tree: StorageNode, max_items: usize) -> Vec<TreemapRect> {
    let mut out = Vec::new();
    let cap = if max_items == 0 { 60 } else { max_items.min(300) };
    let mut node = tree;
    // 沿单链下钻：只有一个子节点且它还有子节点时展开（最多跳 6 层防御异常树）
    for _ in 0..6 {
        if node.children.len() == 1 && node.children[0].children.len() >= 2 {
            node = node.children.remove(0);
        } else {
            break;
        }
    }
    let mut kids = node.children;
    kids.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    kids.truncate(cap);
    squarify(&kids, 0.0, 0.0, 1.0, 1.0, 0, &mut out);
    out
}

/// 一个旭日图扇区（Rust 端算好角度/半径，前端零依赖直接画 SVG path）。
/// 角度单位弧度，范围 0..2π；半径归一化到 0..1，前端乘画布半径。
#[derive(Serialize, Clone, Debug)]
pub struct SunburstSegment {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub file_count: usize,
    /// 0 = 最内圈（根节点的第一层子目录）
    pub depth: usize,
    pub start_angle: f64,
    pub end_angle: f64,
    pub inner_radius: f64,
    pub outer_radius: f64,
    /// 同一顶层分支共享色板索引，子圈由前端按 depth 调透明度
    pub color_index: usize,
}

/// 超过 max_items 时把尾部合并成「其他 N 项」，保证同层角度总和始终是 2π。
fn capped_children(node: &StorageNode, cap: usize) -> Vec<StorageNode> {
    let mut kids = node.children.clone();
    kids.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    if kids.len() <= cap {
        return kids;
    }
    let tail = kids.split_off(cap - 1);
    let mut other = StorageNode {
        name: format!("其他 {} 项", tail.len()),
        path: format!("{}/(其他)", node.path),
        size_bytes: 0,
        file_count: 0,
        children: Vec::new(),
    };
    for item in tail {
        other.size_bytes = other.size_bytes.saturating_add(item.size_bytes);
        other.file_count = other.file_count.saturating_add(item.file_count);
    }
    kids.push(other);
    kids
}

fn sunburst_recurse(
    node: &StorageNode,
    depth: usize,
    max_depth: usize,
    cap: usize,
    start: f64,
    end: f64,
    parent_color: usize,
    out: &mut Vec<SunburstSegment>,
) {
    if depth >= max_depth || end <= start {
        return;
    }
    let kids = capped_children(node, cap);
    let total: u64 = kids.iter().map(|n| n.size_bytes).sum();
    if total == 0 {
        return;
    }
    let band = 1.0 / max_depth as f64;
    let inner = depth as f64 * band;
    let outer = (depth + 1) as f64 * band;
    let span = end - start;
    let mut cursor = start;
    for (i, kid) in kids.iter().enumerate() {
        let frac = kid.size_bytes as f64 / total as f64;
        // 最后一项直接取父区间的终点，避免浮点累积误差导致同层角度和 != 2π
        let kid_end = if i + 1 == kids.len() { end } else { cursor + span * frac };
        let color = if depth == 0 { i } else { parent_color };
        out.push(SunburstSegment {
            name: kid.name.clone(),
            path: kid.path.clone(),
            size_bytes: kid.size_bytes,
            file_count: kid.file_count,
            depth,
            start_angle: cursor,
            end_angle: kid_end,
            inner_radius: inner,
            outer_radius: outer,
            color_index: color,
        });
        sunburst_recurse(kid, depth + 1, max_depth, cap, cursor, kid_end, color, out);
        cursor = kid_end;
    }
}

/// 把目录树转成旭日图扇区列表。
#[tauri::command]
pub fn sunburst_segments(tree: StorageNode, max_depth: usize, max_items: usize) -> Vec<SunburstSegment> {
    let max_depth = if max_depth == 0 { 3 } else { max_depth.clamp(1, 6) };
    let cap = if max_items == 0 { 20 } else { max_items.clamp(2, 100) };
    let mut root = tree;
    // 与 treemap 一致：跳过 / → Users → jindy 这类单链，直接展示有分支的层
    for _ in 0..6 {
        if root.children.len() == 1 && !root.children[0].children.is_empty() {
            root = root.children.remove(0);
        } else {
            break;
        }
    }
    let mut out = Vec::new();
    sunburst_recurse(&root, 0, max_depth, cap, 0.0, std::f64::consts::PI * 2.0, 0, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dup_entry(path: &str, modified_sec: i64) -> FileEntry {
        FileEntry {
            path: path.to_string(),
            name: PathBuf::from(path).file_name().unwrap().to_string_lossy().to_string(),
            size_mb: 10.0,
            modified: format!("SystemTime {{ tv_sec: {}, tv_nsec: 0 }}", modified_sec),
        }
    }

    #[test]
    fn duplicate_keep_score_prefers_original_over_copy_and_downloads() {
        let original = dup_entry("/Users/me/Documents/report.pdf", 100);
        let downloaded = dup_entry("/Users/me/Downloads/report (1).pdf", 200);
        assert!(keep_score(&original) < keep_score(&downloaded));
        assert_eq!(keep_score(&original), 0);
        assert!(keep_score(&downloaded) >= 10);
    }

    #[test]
    fn duplicate_order_puts_best_keep_candidate_first() {
        let mut group = vec![
            dup_entry("/Users/me/Downloads/photo (1).jpg", 300),
            dup_entry("/Users/me/Pictures/photo.jpg", 100),
            dup_entry("/Users/me/Caches/photo.jpg", 200),
        ];
        order_keep_first(&mut group);
        assert_eq!(group[0].path, "/Users/me/Pictures/photo.jpg");
        assert_eq!(modified_secs(&group[0]), 100);
    }

    #[test]
    fn duplicate_order_prefers_newer_when_scores_tie() {
        let mut group = vec![
            dup_entry("/Users/me/Pictures/old.jpg", 100),
            dup_entry("/Users/me/Pictures/new.jpg", 900),
        ];
        order_keep_first(&mut group);
        assert_eq!(group[0].path, "/Users/me/Pictures/new.jpg");
    }

    fn find_by_path<'a>(node: &'a StorageNode, path: &str) -> Option<&'a StorageNode> {
        if node.path == path { return Some(node); }
        for c in &node.children {
            if let Some(found) = find_by_path(c, path) { return Some(found); }
        }
        None
    }

    #[test]
    fn storage_tree_aggregates_sizes_along_paths() {
        let entries = vec![
            ("/Users/me/Models/a.gguf".to_string(), 100u64),
            ("/Users/me/Models/b.gguf".to_string(), 50),
            ("/Users/me/Docs/c.pdf".to_string(), 20),
        ];
        let tree = build_storage_tree(&entries, 4);
        assert_eq!(tree.size_bytes, 170);
        assert_eq!(tree.file_count, 3);
        let models = find_by_path(&tree, "/Users/me/Models").expect("应有 Models 节点");
        assert_eq!(models.size_bytes, 150, "目录大小应等于子项和");
        assert_eq!(models.file_count, 2);
        assert_eq!(models.children.len(), 2);
        let users = find_by_path(&tree, "/Users").expect("应有 Users 节点");
        assert_eq!(users.size_bytes, 170);
    }

    #[test]
    fn treemap_rects_cover_canvas_and_are_bounded() {
        let entries = vec![
            ("/Users/me/Models/a.gguf".to_string(), 1000u64),
            ("/Users/me/Models/b.gguf".to_string(), 500),
            ("/Users/me/Docs/c.pdf".to_string(), 200),
            ("/Users/me/Docs/d.pdf".to_string(), 100),
        ];
        let tree = build_storage_tree(&entries, 4);
        let me = find_by_path(&tree, "/Users/me").expect("应有 me 节点");
        let mut rects = Vec::new();
        squarify(&me.children, 0.0, 0.0, 1.0, 1.0, 0, &mut rects);
        assert_eq!(rects.len(), 2, "me 下应有 Models 与 Docs 两个矩形");
        let area: f64 = rects.iter().map(|r| r.w * r.h).sum();
        assert!((area - 1.0).abs() < 1e-6, "矩形总面积应铺满画布: {}", area);
        for r in &rects {
            assert!(r.x >= -1e-9 && r.y >= -1e-9);
            assert!(r.x + r.w <= 1.0 + 1e-9 && r.y + r.h <= 1.0 + 1e-9);
        }
    }

    #[test]
    fn ignore_by_name_matches_any_level() {
        let ignores = vec!["node_modules".to_string(), ".git".to_string()];
        assert!(is_ignored(Path::new("/Users/me/proj/node_modules"), &ignores));
        assert!(is_ignored(Path::new("/Users/me/a/b/c/.git"), &ignores));
        assert!(!is_ignored(Path::new("/Users/me/Documents/report.pdf"), &ignores));
    }

    #[test]
    fn ignore_by_absolute_path_matches_self_and_children() {
        let ignores = vec!["/Users/me/Library".to_string()];
        assert!(is_ignored(Path::new("/Users/me/Library"), &ignores));
        assert!(is_ignored(Path::new("/Users/me/Library/Caches"), &ignores));
        assert!(!is_ignored(Path::new("/Users/me/Documents"), &ignores));
        // 同为 Library 结尾但不同父目录，不应被路径规则命中
        assert!(!is_ignored(Path::new("/Users/other/Library"), &ignores));
    }

    #[test]
    fn ignore_path_rule_matches_symlink_entry() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join("gj_ignore_symlink_test");
        let _ = fs::remove_dir_all(&root);
        let real = root.join("real_target");
        let link = root.join("link_entry");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir_all(real.join("sub")).unwrap();
        symlink(&real, &link).unwrap();

        // 规则用真实路径（模拟原生对话框返回的值）
        let ignores = vec![real.to_string_lossy().to_string()];
        // 从符号链接入口进入时也应被忽略
        assert!(is_ignored(&link, &ignores), "符号链接入口应命中真实路径规则");
        assert!(is_ignored(&link.join("sub"), &ignores));
        // 反向：规则用链接路径，真实路径也应命中
        let link_rules = vec![link.to_string_lossy().to_string()];
        assert!(is_ignored(&real, &link_rules), "真实路径应命中链接路径规则");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn empty_ignores_ignore_nothing() {
        assert!(!is_ignored(Path::new("/anything"), &[]));
    }

    #[test]
    fn content_fingerprint_detects_identical_and_differs_on_content() {
        let dir = std::env::temp_dir().join(format!("guanji_dup_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.bin");
        let b = dir.join("b.bin");
        let c = dir.join("c.bin");
        let data = b"identical content across two files";
        fs::write(&a, data).unwrap();
        fs::write(&b, data).unwrap();
        fs::write(&c, b"different content entirely!!!!").unwrap();
        assert_eq!(file_fingerprint(&a).unwrap(), file_fingerprint(&b).unwrap());
        assert_ne!(file_fingerprint(&a).unwrap(), file_fingerprint(&c).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quick_fingerprint_matches_content_for_identical_files() {
        let dir = std::env::temp_dir().join(format!("guanji_quick_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.bin");
        let b = dir.join("b.bin");
        let payload: Vec<u8> = (0..100_000).map(|i| (i % 251) as u8).collect();
        fs::write(&a, &payload).unwrap();
        fs::write(&b, &payload).unwrap();
        assert_eq!(quick_fingerprint(&a).unwrap(), quick_fingerprint(&b).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn group_duplicates_only_returns_same_content_groups() {
        let base = std::env::temp_dir().join(format!("guanji_group_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let p1 = base.join("1.bin");
        let p2 = base.join("2.bin");
        let p3 = base.join("3.bin");
        fs::write(&p1, b"same bytes here").unwrap();
        fs::write(&p2, b"same bytes here").unwrap();
        fs::write(&p3, b"other bytes!!!").unwrap();
        let files = [&p1, &p2, &p3].iter().map(|p| FileEntry {
            path: p.to_string_lossy().to_string(),
            name: p.file_name().unwrap().to_string_lossy().to_string(),
            size_mb: 15.0 / MB as f64,
            modified: String::new(),
        }).collect();
        let groups = group_duplicates(files);
        assert_eq!(groups.len(), 1, "只有内容相同的两个文件成组");
        assert_eq!(groups[0].len(), 2);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn tilde_rule_uses_home() {
        let home = dirs::home_dir().unwrap_or_default();
        let ignores = vec!["~/Pictures".to_string()];
        let pics = home.join("Pictures");
        assert!(is_ignored(&pics, &ignores));
        assert!(is_ignored(&pics.join("sub"), &ignores));
    }

    #[test]
    fn spotlight_excludes_system_and_app_bundle_paths() {
        // 系统路径
        assert!(spotlight_path_excluded(Path::new("/System/Library/foo")));
        assert!(spotlight_path_excluded(Path::new("/usr/bin/foo")));
        assert!(spotlight_path_excluded(Path::new("/private/var/foo")));
        // 应用包内部
        assert!(spotlight_path_excluded(Path::new("/Applications/WeChat.app/Contents/MacOS/foo")));
        assert!(spotlight_path_excluded(Path::new("/Users/me/Applications/Xcode.app/Contents/foo")));
        // 用户文件应保留
        assert!(!spotlight_path_excluded(Path::new("/Users/me/Models/big.gguf")));
        assert!(!spotlight_path_excluded(Path::new("/Users/me/Archive/model.safetensors")));
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    #[test]
    fn collect_files_respects_ignore_rules() {
        let root = std::env::temp_dir().join("gj_collect_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        // 造两个超过阈值的文件（阈值设很低，1 byte 即算大文件）
        fs::write(root.join("src").join("keep.bin"), b"aaaa").unwrap();
        fs::write(root.join("node_modules").join("skip.bin"), b"bbbbbbbb").unwrap();

        // 不忽略：应拿到 2 个文件
        let mut r1 = Vec::new();
        futures_lite_block_on(collect_files(&root, 1, &mut r1, &[]));
        assert_eq!(r1.len(), 2, "未配置忽略时应扫到 2 个文件");

        // 忽略 node_modules：应只剩 1 个
        let ignores = vec!["node_modules".to_string()];
        let mut r2 = Vec::new();
        futures_lite_block_on(collect_files(&root, 1, &mut r2, &ignores));
        assert_eq!(r2.len(), 1, "忽略 node_modules 后应只剩 1 个文件");
        assert!(r2[0].name == "keep.bin");

        let _ = fs::remove_dir_all(&root);
    }

    // collect_files 是 async 但只用了 await 递归，无真正 I/O 阻塞点；
    // 这里用一个极简 block_on 驱动，避免引入 tokio 依赖到测试。
    fn futures_lite_block_on<F: std::future::Future>(fut: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn noop(_: *const ()) {}
        fn clone(p: *const ()) -> RawWaker { RawWaker::new(p, &VTABLE) }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = Box::pin(fut);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(v) => return v,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    #[test]
    fn trash_moves_file_and_skips_dirs_and_missing() {
        let root = std::env::temp_dir().join("gj_trash_test");
        let _ = fs::remove_dir_all(&root);
        let trash = root.join("trash");
        let src_dir = root.join("src");
        fs::create_dir_all(&trash).unwrap();
        fs::create_dir_all(src_dir.join("subdir")).unwrap();
        let f1 = src_dir.join("big.bin");
        fs::write(&f1, b"hello").unwrap();

        let r = trash_files_to(
            vec![
                f1.to_string_lossy().to_string(),
                src_dir.join("subdir").to_string_lossy().to_string(),
                src_dir.join("missing.bin").to_string_lossy().to_string(),
            ],
            &trash,
        );

        assert_eq!(r.moved.len(), 1, "只有普通文件应被移动");
        assert_eq!(r.failed.len(), 2, "目录和不存在的文件应被跳过");
        assert!(trash.join("big.bin").exists(), "文件应出现在废纸篓");
        assert!(!f1.exists(), "原位置文件应消失");
        assert!(src_dir.join("subdir").exists(), "目录绝不能被删除");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_handles_name_collision_without_overwrite() {
        let root = std::env::temp_dir().join("gj_trash_collision");
        let _ = fs::remove_dir_all(&root);
        let trash = root.join("trash");
        let src = root.join("dup.bin");
        fs::create_dir_all(&trash).unwrap();
        fs::write(&src, b"new").unwrap();
        fs::write(trash.join("dup.bin"), b"old").unwrap();

        let r = trash_files_to(vec![src.to_string_lossy().to_string()], &trash);
        assert_eq!(r.moved.len(), 1);
        assert_eq!(fs::read(trash.join("dup.bin")).unwrap(), b"old", "已有文件不能被覆盖");
        let renamed = fs::read_dir(&trash).unwrap().map(|e| e.unwrap().path())
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with("dup.bin."))
            .expect("应生成带后缀的副本");
        assert_eq!(fs::read(&renamed).unwrap(), b"new");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_rejects_system_paths() {
        let root = std::env::temp_dir().join("gj_trash_sys");
        let trash = root.join("trash");
        fs::create_dir_all(&trash).unwrap();
        if Path::new("/etc/hosts").exists() {
            let r = trash_files_to(vec!["/etc/hosts".into()], &trash);
            assert!(r.failed.iter().any(|f| f.reason.contains("系统关键路径")));
            assert!(Path::new("/etc/hosts").exists(), "系统文件必须保持原样");
        }
        let _ = fs::remove_dir_all(&root);
    }

    fn sunburst_test_tree() -> StorageNode {
        let entries = vec![
            ("/Users/me/Models/a.gguf".to_string(), 100u64),
            ("/Users/me/Models/b.gguf".to_string(), 50),
            ("/Users/me/Docs/c.pdf".to_string(), 20),
            ("/Users/me/Downloads/d.zip".to_string(), 30),
        ];
        build_storage_tree(&entries, 4)
    }

    #[test]
    fn sunburst_root_ring_spans_full_circle() {
        let segs = sunburst_segments(sunburst_test_tree(), 3, 20);
        let root: Vec<&SunburstSegment> = segs.iter().filter(|s| s.depth == 0).collect();
        assert_eq!(root.len(), 3, "Models / Docs / Downloads 三个分支");
        let total: f64 = root.iter().map(|s| s.end_angle - s.start_angle).sum();
        assert!((total - std::f64::consts::PI * 2.0).abs() < 1e-9);
    }

    #[test]
    fn sunburst_children_stay_inside_parent_angles_and_rings() {
        let segs = sunburst_segments(sunburst_test_tree(), 3, 20);
        for parent in segs.iter().filter(|s| s.depth == 0) {
            for child in segs.iter().filter(|s| s.depth == 1 && s.color_index == parent.color_index) {
                assert!(child.start_angle >= parent.start_angle - 1e-9);
                assert!(child.end_angle <= parent.end_angle + 1e-9);
                assert!((child.inner_radius - parent.outer_radius).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn sunburst_coordinates_are_bounded() {
        let segs = sunburst_segments(sunburst_test_tree(), 4, 20);
        assert!(!segs.is_empty());
        for s in &segs {
            assert!(s.start_angle >= 0.0 && s.start_angle <= std::f64::consts::PI * 2.0);
            assert!(s.end_angle >= s.start_angle && s.end_angle <= std::f64::consts::PI * 2.0 + 1e-9);
            assert!(s.inner_radius >= 0.0 && s.inner_radius < s.outer_radius);
            assert!(s.outer_radius <= 1.0 + 1e-9);
        }
    }

    #[test]
    fn sunburst_honors_max_depth() {
        let segs = sunburst_segments(sunburst_test_tree(), 2, 20);
        assert!(segs.iter().all(|s| s.depth < 2));
        assert!(segs.iter().any(|s| s.depth == 1));
    }

    #[test]
    fn sunburst_caps_items_without_losing_angles() {
        let entries: Vec<(String, u64)> = (0..12)
            .map(|i| (format!("/Users/me/Dir{}/file.bin", i), 100 - i))
            .collect();
        let segs = sunburst_segments(build_storage_tree(&entries, 4), 2, 5);
        let root: Vec<&SunburstSegment> = segs.iter().filter(|s| s.depth == 0).collect();
        assert_eq!(root.len(), 5, "4 个最大分支 + 1 个「其他」");
        assert!(root.iter().any(|s| s.name.starts_with("其他")));
        let total: f64 = root.iter().map(|s| s.end_angle - s.start_angle).sum();
        assert!((total - std::f64::consts::PI * 2.0).abs() < 1e-9);
    }

    #[test]
    fn sunburst_skips_single_chain_root() {
        let entries = vec![
            ("/Users/me/Projects/A/a.bin".to_string(), 60u64),
            ("/Users/me/Projects/B/b.bin".to_string(), 40),
        ];
        let segs = sunburst_segments(build_storage_tree(&entries, 4), 2, 20);
        assert!(segs.iter().any(|s| s.name == "A"));
        assert!(segs.iter().any(|s| s.name == "B"));
        assert!(segs.iter().all(|s| s.name != "me" && s.name != "Users"));
    }
}

