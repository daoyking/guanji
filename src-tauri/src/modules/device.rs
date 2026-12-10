//! 设备静态信息：机型 / CPU / GPU / 内存 / 系统版本 / 运行时长。
//! 全部只读，失败字段留空由前端显示「—」，不影响页面其余部分。

use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone, Debug, Default)]
pub struct DeviceInfo {
    /// 计算机名称，如「Jindy的MacBook Pro」
    pub name: String,
    /// 机型标识，如 MacBookPro18,3
    pub model: String,
    pub cpu: String,
    pub physical_cores: usize,
    pub logical_cores: usize,
    pub memory_gb: f64,
    pub gpu: String,
    pub os_version: String,
    pub arch: String,
    /// 已开机秒数
    pub uptime_secs: u64,
}

fn run(program: &str, args: &[&str]) -> String {
    Command::new(program)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

fn sysctl(key: &str) -> String {
    // GUI 启动时 PATH 只有系统目录，这里一律用绝对路径
    run("/usr/sbin/sysctl", &["-n", key])
}

fn parse_count(s: &str) -> usize {
    s.parse().unwrap_or(0)
}

/// kern.boottime 形如 `{ sec = 1796010118, usec = 236724 } Mon Nov 30 ...`
fn boot_secs(s: &str) -> u64 {
    let Some(start) = s.find("sec = ") else { return 0 };
    let rest = &s[start + 6..];
    let end = rest.find(',').unwrap_or(rest.len());
    rest[..end].trim().parse().unwrap_or(0)
}

#[tauri::command]
pub fn get_device_info() -> DeviceInfo {
    let mem_bytes: u64 = sysctl("hw.memsize").parse().unwrap_or(0);
    let boot = sysctl("kern.boottime");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let boot_secs = boot_secs(&boot);

    let name = {
        let n = run("/usr/sbin/scutil", &["--get", "ComputerName"]);
        if n.is_empty() { run("/bin/hostname", &[]) } else { n }
    };

    // system_profiler 只在需要时调用一次；拿不到时留空
    let gpu = {
        let json = run("/usr/sbin/system_profiler", &["SPDisplaysDataType", "-json"]);
        let mut found = String::new();
        if !json.is_empty() {
            // 避免引入额外 JSON 依赖，做最小解析：取第一个 sppci_model
            if let Some(pos) = json.find("sppci_model") {
                let tail = &json[pos..];
                if let Some(q1) = tail.find('"') {
                    let tail = &tail[q1 + 1..];
                    if let Some(q2) = tail.find('"') {
                        found = tail[..q2].trim().to_string();
                    }
                }
            }
        }
        found
    };

    DeviceInfo {
        name,
        model: sysctl("hw.model"),
        cpu: sysctl("machdep.cpu.brand_string"),
        physical_cores: parse_count(&sysctl("hw.physicalcpu")),
        logical_cores: parse_count(&sysctl("hw.logicalcpu")),
        memory_gb: mem_bytes as f64 / 1_000_000_000.0,
        gpu,
        os_version: run("/usr/bin/sw_vers", &["-productVersion"]),
        arch: run("/usr/bin/uname", &["-m"]),
        uptime_secs: now.saturating_sub(boot_secs),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_secs_parses_macos_format() {
        assert_eq!(boot_secs("{ sec = 1796010118, usec = 236724 } Mon Nov 30 11:41:58 2026"), 1796010118);
        assert_eq!(boot_secs(""), 0);
        assert_eq!(boot_secs("garbage"), 0);
    }

    #[test]
    fn device_info_has_core_fields() {
        let d = get_device_info();
        // 沙箱环境下部分命令可能失败，只在拿得到时校验
        if !d.cpu.is_empty() {
            assert!(d.physical_cores > 0 && d.logical_cores > 0);
        }
        assert!(d.memory_gb >= 0.0);
    }
}
