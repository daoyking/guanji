//! 实时运行监控后台循环：每 2 秒采样 CPU、内存、磁盘、网络速率，
//! 通过 monitor://tick 事件推给前端，供仪表盘实时刷新。
//!
//! 与一次性查询的 get_system_info 不同，网络速率必须依赖「两次刷新之间的增量」，
//! 因此 System 与 Networks 实例必须跨 tick 持久化持有，否则 delta 恒为 0。

use serde::Serialize;
use std::time::Duration;
use sysinfo::System;
use tauri::{AppHandle, Emitter};
use tokio::time;

/// 单帧监控快照，推送给前端
#[derive(Serialize, Clone, Debug)]
pub struct MonitorTick {
    pub ts: i64,
    pub cpu_percent: f32,
    pub core_count: usize,
    /// 各核心利用率（百分比），用于折线图 / 条形展示
    pub per_core: Vec<f32>,
    pub memory: MemorySnap,
    pub disk: DiskSnap,
    pub network: NetworkSnap,
}

#[derive(Serialize, Clone, Debug)]
pub struct MemorySnap {
    pub total_mb: u64,
    pub used_mb: u64,
    pub free_mb: u64,
    pub used_percent: f32,
}

#[derive(Serialize, Clone, Debug)]
pub struct DiskSnap {
    pub mount_point: String,
    pub total_gb: f64,
    pub available_gb: f64,
    pub used_percent: f32,
}

#[derive(Serialize, Clone, Debug)]
pub struct NetworkSnap {
    pub received_kbps: f64,
    pub transmitted_kbps: f64,
}

/// 累加所有非环回接口的自启动以来累计字节数
fn total_network_bytes(nets: &sysinfo::Networks) -> (u64, u64) {
    let mut rx = 0u64;
    let mut tx = 0u64;
    for (name, data) in nets.list() {
        if name == "lo0" || name.contains("lo") {
            continue;
        }
        rx = rx.saturating_add(data.received());
        tx = tx.saturating_add(data.transmitted());
    }
    (rx, tx)
}

/// 采样器：跨 tick 持有 sysinfo 实例，保证 delta 语义正确
struct Sampler {
    sys: System,
    nets: sysinfo::Networks,
    core_count: usize,
    /// 上次累计收/发字节，用于算两次采样间的真实速率
    last_rx: u64,
    last_tx: u64,
    last_tick_at: std::time::Instant,
}

impl Sampler {
    fn new() -> Self {
        let mut sys = System::new_all();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        let core_count = sys.physical_core_count().unwrap_or(0);
        // 首次刷新只为拿到基线，delta 在下一 tick 才有效；先把 CPU/内存落一帧。
        sys.refresh_all();
        let nets = sysinfo::Networks::new_with_refreshed_list();
        let (rx, tx) = total_network_bytes(&nets);
        Sampler {
            sys,
            nets,
            core_count,
            last_rx: rx,
            last_tx: tx,
            last_tick_at: std::time::Instant::now(),
        }
    }

    fn tick(&mut self) -> MonitorTick {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
        self.nets.refresh(false);

        let per_core: Vec<f32> = self.sys.cpus().iter().map(|c| c.cpu_usage()).collect();

        // 网络：累计字节按两次采样间隔换算成 KB/s，不能把累计值直接当速率显示
        let (rx_total, tx_total) = total_network_bytes(&self.nets);
        let secs = self.last_tick_at.elapsed().as_secs_f64().max(0.001);
        let rx_delta = rx_total.saturating_sub(self.last_rx);
        let tx_delta = tx_total.saturating_sub(self.last_tx);
        let received = rx_delta as f64 / 1024.0 / secs;
        let transmitted = tx_delta as f64 / 1024.0 / secs;
        self.last_rx = rx_total;
        self.last_tx = tx_total;
        self.last_tick_at = std::time::Instant::now();

        let total = self.sys.total_memory();
        let free = self.sys.free_memory();
        let used = total.saturating_sub(free);
        let used_percent = if total > 0 { used as f32 / total as f32 * 100.0 } else { 0.0 };

        // 根分区容量（磁盘占用非高频变化，随 tick 一并上报便于前端统一刷新）
        let disk = self.root_disk_snapshot();

        MonitorTick {
            ts: chrono::Utc::now().timestamp(),
            cpu_percent: self.sys.global_cpu_usage(),
            core_count: self.core_count,
            per_core,
            memory: MemorySnap {
                total_mb: total / (1024 * 1024),
                used_mb: used / (1024 * 1024),
                free_mb: free / (1024 * 1024),
                used_percent,
            },
            disk,
            network: NetworkSnap {
                received_kbps: received,
                transmitted_kbps: transmitted,
            },
        }
    }

    fn root_disk_snapshot(&self) -> DiskSnap {
        use sysinfo::Disks;
        let disks = Disks::new_with_refreshed_list();
        for d in disks.iter() {
            if d.mount_point() == std::path::Path::new("/") {
                let total = d.total_space();
                let available = d.available_space();
                return DiskSnap {
                    mount_point: "/".to_string(),
                    total_gb: total as f64 / 1_000_000_000.0,
                    available_gb: available as f64 / 1_000_000_000.0,
                    used_percent: if total > 0 { (total - available) as f32 / total as f32 * 100.0 } else { 0.0 },
                };
            }
        }
        DiskSnap { mount_point: "/".to_string(), total_gb: 0.0, available_gb: 0.0, used_percent: 0.0 }
    }
}

/// 启动后台监控循环。在 setup 中调用，运行于专用 OS 线程。
pub fn spawn_monitor_runner(app: AppHandle) {
    std::thread::Builder::new()
        .name("monitor-runner".to_string())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("failed to build monitor runtime");
            rt.block_on(async move {
                let mut sampler = Sampler::new();
                // 先补一次网络基线采样，避免首帧 delta 为 0
                sampler.nets.refresh(false);
                loop {
                    time::sleep(Duration::from_millis(2000)).await;
                    let tick = sampler.tick();
                    // emit 失败（如窗口已关闭）不阻断循环，忽略即可
                    let _ = app.emit("monitor://tick", tick);
                }
            });
        })
        .expect("failed to spawn monitor-runner thread");
}

/// 供测试与调试：直接对一次采样做结构校验
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_has_finite_cpu_and_nonzero_cores() {
        let snap = {
            let mut s = Sampler::new();
            s.nets.refresh(false);
            s.tick()
        };
        assert!(snap.cpu_percent >= 0.0 && snap.cpu_percent <= 100.0);
        assert!(snap.core_count > 0);
        assert!(snap.memory.total_mb > 0);
        assert_eq!(snap.disk.mount_point, "/");
    }

    #[test]
    fn per_core_matches_core_count() {
        let snap = {
            let mut s = Sampler::new();
            s.nets.refresh(false);
            s.tick()
        };
        assert!(snap.per_core.len() >= snap.core_count);
    }

    #[test]
    fn tick_keeps_stable_on_second_call() {
        let mut s = Sampler::new();
        s.nets.refresh(false);
        let t1 = s.tick();
        let t2 = s.tick();
        assert_eq!(t1.core_count, t2.core_count);
        assert!(t2.memory.total_mb >= t1.memory.total_mb / 2);
    }
}
