//! 设备静态信息 + 硬件实时指标（SMC 温度 / 磁盘读写速率）。
//! 静态字段失败留空由前端显示「—」；实时指标走 SMC 与 IOKit 统计差分。

use lazy_static::lazy_static;
use serde::Serialize;
use std::process::Command;
use std::sync::Mutex;
use std::time::Instant;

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

    #[test]
    fn parse_iostat_bytes_extracts_largest_driver() {
        let sample = r#"
          "Statistics" = {"Operations (Write)"=0,"Bytes (Read)"=0,"Bytes (Write)"=0}
      |   "Statistics" = {"Operations (Write)"=48954450,"Bytes (Read)"=10909941743616,"Bytes (Write)"=730355109888}
          |   |   "Statistics" = {"Operations (Read)"=5915,"Bytes (Write)"=44150784,"Bytes (Read)"=26189824}
    "#;
        assert_eq!(parse_iostat_bytes(sample), Some((10909941743616, 730355109888)));
        assert_eq!(parse_iostat_bytes("no stats here"), None);
    }
}

/// 硬件实时指标：SMC 温度 + 磁盘读写速率
#[derive(Serialize, Clone, Debug, Default)]
pub struct HardwareMetrics {
    /// CPU package 温度 °C（SMC Tp0D）；Intel 机器回退到 TC0D
    pub cpu_temp_c: Option<f32>,
    /// GPU die 温度 °C（SMC Tg0D）；Intel 机器回退到 TC0D
    pub gpu_temp_c: Option<f32>,
    /// 电池温度 °C（SMC TB0T），可选
    pub battery_temp_c: Option<f32>,
    /// 磁盘读取速率 MB/s（iostat 差分）
    pub disk_read_mbps: Option<f64>,
    /// 磁盘写入速率 MB/s
    pub disk_write_mbps: Option<f64>,
    /// 实际使用的 SMC key（便于诊断展示）
    pub smc_key_cpu: String,
    pub smc_key_gpu: String,
}

/// 从 SMC 读一个温度 key；自动识别 flt 字节序（取 0~100 的合理解）
fn smc_temp(smc: &smc_lib::io::IOService, key: &[u8; 4]) -> Option<f32> {
    use smc_lib::value::SmcValue;
    let v = smc.read_key(key).ok()?;
    match v.data_value()? {
        SmcValue::F32 { le, be } => {
            // Apple Silicon 的 flt 是小端（AsahiLinux 文档提到部分 key 字节序反转）
            let c = if (0.0..=150.0).contains(&le) { le }
                    else if (0.0..=150.0).contains(&be) { be }
                    else { return None };
            Some(c)
        }
        SmcValue::U8(x) => Some(x as f32),
        SmcValue::U16(x) => Some(x as f32),
        SmcValue::I16(x) => Some(x as f32),
        _ => None,
    }
}

/// 磁盘累计字节缓存：用 ioreg Statistics 的 Bytes (Read)/(Write) 差分算速率
struct DiskBaseline {
    read_bytes: u64,
    write_bytes: u64,
    at: Instant,
}
lazy_static! {
    static ref DISK_BASE: Mutex<Option<DiskBaseline>> = Mutex::new(None);
}

/// 从 ioreg 输出解析 IOBlockStorageDriver 的最大一块盘的读写累计字节。
/// 取 Bytes (Read)/(Write) 数值最大的那个 driver（系统主盘），跳过 RAM disk。
fn parse_iostat_bytes(output: &str) -> Option<(u64, u64)> {
    let mut best: Option<(u64, u64)> = None;
    for line in output.lines() {
        if !line.contains("\"Statistics\"") { continue; }
        let mut read = 0u64;
        let mut write = 0u64;
        for part in line.split(',') {
            if let Some(v) = part.split('=').nth(1) {
                let v = v.trim().trim_matches(|c: char| c == '"' || c == '{' || c == '}');
                if part.contains("Bytes (Read)") { read = v.parse().unwrap_or(0); }
                if part.contains("Bytes (Write)") { write = v.parse().unwrap_or(0); }
            }
        }
        if read == 0 && write == 0 { continue; }
        if best.map(|(r, _)| read > r).unwrap_or(true) { best = Some((read, write)); }
    }
    best
}

fn disk_rates() -> (Option<f64>, Option<f64>) {
    let out = run("/usr/sbin/ioreg", &["-r", "-c", "IOBlockStorageDriver", "-l"]);
    let Some((read, write)) = parse_iostat_bytes(&out) else { return (None, None) };
    let now = Instant::now();
    let mut base = DISK_BASE.lock().unwrap();
    let result = match base.as_ref() {
        Some(b) if read >= b.read_bytes && write >= b.write_bytes => {
            let secs = now.duration_since(b.at).as_secs_f64();
            if secs > 0.01 {
                (Some((read - b.read_bytes) as f64 / secs / 1_000_000.0),
                 Some((write - b.write_bytes) as f64 / secs / 1_000_000.0))
            } else { (None, None) }
        }
        _ => (None, None),
    };
    *base = Some(DiskBaseline { read_bytes: read, write_bytes: write, at: now });
    result
}

/// Tauri 命令：硬件实时指标。SMC 只初始化一次调用，多次读取复用连接。
#[tauri::command]
pub fn get_hardware_metrics() -> HardwareMetrics {
    let mut m = HardwareMetrics::default();

    if let Ok(smc) = smc_lib::io::IOService::init() {
        // CPU: Apple Silicon 用 Tp0D；Intel 回退 TC0D/TC0P
        for key in [b"Tp0D", b"TC0D", b"TC0P", b"Tp0E"] {
            if let Some(t) = smc_temp(&smc, key) {
                m.cpu_temp_c = Some(t);
                m.smc_key_cpu = String::from_utf8_lossy(key).to_string();
                break;
            }
        }
        // GPU: Apple Silicon 用 Tg0D；Intel 回退 TC0D
        for key in [b"Tg0D", b"Tg0d", b"TC0D"] {
            if let Some(t) = smc_temp(&smc, key) {
                m.gpu_temp_c = Some(t);
                m.smc_key_gpu = String::from_utf8_lossy(key).to_string();
                break;
            }
        }
        m.battery_temp_c = smc_temp(&smc, b"TB0T");
    }

    let (read, write) = disk_rates();
    m.disk_read_mbps = read;
    m.disk_write_mbps = write;
    m
}

#[cfg(test)]
mod smc_probe_tests {
    use super::*;

    #[test]
    #[ignore = "需要真机 SMC，手动 --ignored 运行"]
    fn probe_hardware_metrics_command() {
        let _ = get_hardware_metrics(); // 第一次建立磁盘基线
        std::thread::sleep(std::time::Duration::from_millis(1200));
        let m = get_hardware_metrics();
        println!("cpu_temp={:?} gpu_temp={:?} batt={:?} read={:?}MB/s write={:?}MB/s keys={}/{}",
                 m.cpu_temp_c, m.gpu_temp_c, m.battery_temp_c,
                 m.disk_read_mbps, m.disk_write_mbps, m.smc_key_cpu, m.smc_key_gpu);
        assert!(m.cpu_temp_c.is_some(), "CPU 温度应可读");
        assert!(m.gpu_temp_c.is_some(), "GPU 温度应可读");
    }

    #[test]
    #[ignore = "需要真机 SMC，手动 --ignored 运行"]
    fn probe_smc_temperature_keys() {
        let smc = match smc_lib::io::IOService::init() {
            Ok(s) => s,
            Err(e) => { println!("SMC init failed: {}", e); return; }
        };
        println!("SMC connected");
        let smc = &smc;
        for key in [b"TC0D", b"TC0P", b"TC0C", b"TC0E", b"TC0F", b"Tg0d", b"Tg0D", b"Tp0D", b"Tp0C", b"Tp0E", b"TB0T", b"TM0D", b"TM0S", b"Ts0D"] {
            match smc.read_key(key) {
                Ok(v) => println!("{} => {}", String::from_utf8_lossy(&v.key), v),
                Err(e) => println!("{} => ERR {}", String::from_utf8_lossy(key), e),
            }
        }
    }
}
