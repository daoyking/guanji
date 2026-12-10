import { useState, useEffect, useCallback, useMemo } from 'react';
import ResultDialog from '../components/ResultDialog';
import MonitorPopover, { type HardwareMetrics } from '../components/MonitorPopover';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { checkForUpdate } from '@/lib/versionCheck';

/** 与后端 modules::monitor::MonitorTick 一一对应 */
interface MonitorTick {
  ts: number;
  cpu_percent: number;
  core_count: number;
  per_core: number[];
  memory: { total_mb: number; used_mb: number; free_mb: number; used_percent: number };
  disk: { mount_point: string; total_gb: number; available_gb: number; used_percent: number };
  network: { received_kbps: number; transmitted_kbps: number };
}

interface DeviceInfo {
  name: string;
  model: string;
  cpu: string;
  physical_cores: number;
  logical_cores: number;
  memory_gb: number;
  gpu: string;
  os_version: string;
  arch: string;
  uptime_secs: number;
}

interface SystemInfo {
  cpu?: { usage_percent: number; core_count: number };
  memory?: { used_percent: number; total_mb: number; used_mb: number };
  disks?: { name: string; used_percent: number; total_gb: number; available_gb: number }[];
}

interface CleanItem {
  id: string;
  name: string;
  size_bytes: number;
  risk: string;
  auto_clean: boolean;
}

interface OperationItem {
  id: number;
  action: string;
  target: string;
  freed_bytes: number;
  created_at: string;
}

interface UpdateInfo {
  hasUpdate: boolean;
  version?: string;
  downloadUrl?: string;
}

type RangeDays = 7 | 30 | 90;

const gb = (v: number) => `${v.toFixed(2)} GB`;
const mb = (bytes: number) => bytes >= 1_000_000_000
  ? `${(bytes / 1_000_000_000).toFixed(2)} GB`
  : `${(bytes / 1_000_000).toFixed(2)} MB`;

/** <70 绿 / <90 黄 / >=90 红，统一语义色 */
type Level = 'good' | 'warn' | 'bad';
const levelOf = (p: number): Level => (p < 70 ? 'good' : p < 90 ? 'warn' : 'bad');
const barColor = (p: number) => levelOf(p) === 'good' ? '#5aa36b' : levelOf(p) === 'warn' ? '#e0a243' : '#dc5f5f';

function formatUptime(secs: number): string {
  if (!secs) return '—';
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return `${d} 天 ${h} 小时 ${m} 分钟`;
}

function utcDay(s: string): string {
  // SQLite datetime('now') 是 UTC，按 UTC 日期聚合避免本地时区把边界挪到前一天
  return s.slice(0, 10);
}

export default function Dashboard() {
  const [tick, setTick] = useState<MonitorTick | null>(null);
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [hw, setHw] = useState<HardwareMetrics | null>(null);
  const [cleanSize, setCleanSize] = useState(0);
  const [cleanAt, setCleanAt] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [operations, setOperations] = useState<OperationItem[]>([]);
  const [range, setRange] = useState<RangeDays>(30);
  const [live, setLive] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [result, setResult] = useState<{ title: string; message: string; tone: 'success' | 'error' } | null>(null);
  const [pageLoaded, setPageLoaded] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);

  const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

  const loadQuickClean = useCallback(async () => {
    setCleaning(true);
    try {
      const items = await invoke<CleanItem[]>('scan_clean_items');
      setCleanSize(items.reduce((s, i) => s + (i.size_bytes || 0), 0));
      setCleanAt(new Date().toLocaleString('zh-CN', { hour12: false }));
    } catch (e) {
      console.error('quick clean scan failed:', e);
    } finally {
      setCleaning(false);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const [info, dev, ops] = await Promise.all([
        invoke<SystemInfo>('get_system_info'),
        invoke<DeviceInfo>('get_device_info'),
        invoke<OperationItem[]>('list_operations', { limit: 1000 }),
      ]);
      const d = info.disks?.[0];
      setTick({
        ts: Math.floor(Date.now() / 1000),
        cpu_percent: info.cpu?.usage_percent ?? 0,
        core_count: info.cpu?.core_count ?? 0,
        per_core: [],
        memory: {
          total_mb: info.memory?.total_mb ?? 0,
          used_mb: info.memory?.used_mb ?? 0,
          free_mb: (info.memory?.total_mb ?? 0) - (info.memory?.used_mb ?? 0),
          used_percent: info.memory?.used_percent ?? 0,
        },
        disk: {
          mount_point: d?.name ?? '/',
          total_gb: d?.total_gb ?? 0,
          available_gb: d?.available_gb ?? 0,
          used_percent: d?.used_percent ?? 0,
        },
        network: { received_kbps: 0, transmitted_kbps: 0 },
      });
      setDevice(dev);
      setOperations(ops);
      setPageLoaded(true);
      void loadQuickClean();
    } catch (e) {
      console.error('Failed to load overview:', e);
    }
  }, [loadQuickClean]);

  useEffect(() => {
    void load();
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listen<MonitorTick>('monitor://tick', (event) => {
      if (cancelled) return;
      setTick(event.payload);
      setLive(true);
    }).then((f) => {
      if (cancelled) f(); else unlisten = f;
    }).catch((e) => console.error('Failed to listen monitor://tick:', e));
    return () => { cancelled = true; unlisten?.(); };
  }, [load]);

  useEffect(() => {
    checkForUpdate().then(setUpdateInfo).catch(console.error);
  }, []);

  // 硬件指标（SMC 温度 + 磁盘读写速率）每 2 秒轮询；磁盘速率依赖两次差分，首帧为 null
  useEffect(() => {
    let cancelled = false;
    const refresh = () => invoke<HardwareMetrics>('get_hardware_metrics')
      .then((m) => { if (!cancelled) setHw(m); })
      .catch((e) => console.error('hardware metrics failed:', e));
    void refresh();
    const id = window.setInterval(() => void refresh(), 2000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, []);

  // 清理记录按 UTC 日期聚合：过去 N 天，每天释放字节数
  const bars = useMemo(() => {
    const days: { key: string; bytes: number }[] = [];
    const today = new Date();
    for (let i = range - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
      days.push({ key: d.toISOString().slice(0, 10), bytes: 0 });
    }
    const index = new Map(days.map((d, i) => [d.key, i]));
    operations.forEach((op) => {
      const i = index.get(utcDay(op.created_at));
      if (i !== undefined) days[i].bytes += Math.max(0, op.freed_bytes || 0);
    });
    return days;
  }, [operations, range]);

  const rangeOps = useMemo(() => {
    const cutoff = new Date();
    cutoff.setUTCDate(cutoff.getUTCDate() - range);
    const key = cutoff.toISOString().slice(0, 10);
    return operations.filter((op) => utcDay(op.created_at) >= key);
  }, [operations, range]);
  const rangeFreed = rangeOps.reduce((s, op) => s + Math.max(0, op.freed_bytes || 0), 0);
  const maxBar = Math.max(...bars.map((b) => b.bytes), 1);

  const navigateTo = (hash: string) => { window.location.hash = hash; };

  const handleCleanTemp = async () => {
    try {
      const res = await invoke<{ message?: string }>('clean_temp_files');
      setResult({ title: '清理完成', message: res?.message || '临时文件已清理', tone: 'success' });
      await load();
    } catch (e) {
      setResult({ title: '清理失败', message: String(e), tone: 'error' });
    }
  };

  if (!tick && !pageLoaded) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="h-8 w-28 rounded-lg bg-[#e8ddce]" />
        <div className="grid grid-cols-2 gap-4">
          {[1, 2, 3, 4].map((i) => <div key={i} className="h-44 rounded-xl bg-white/70" />)}
        </div>
      </div>
    );
  }

  const cpuPct = tick?.cpu_percent ?? 0;
  const memPct = tick?.memory.used_percent ?? 0;
  const diskPct = tick?.disk.used_percent ?? 0;
  const rx = tick?.network.received_kbps ?? 0;
  const tx = tick?.network.transmitted_kbps ?? 0;

  const stat = (label: string, value: string, percent: number | null, icon: string) => (
    <div className="min-w-0 flex-1 px-3 first:pl-0 last:pr-0">
      <div className="flex items-center gap-1.5 text-[11px] text-[#9a8a76]">
        <span className="text-[13px]">{icon}</span><span>{label}</span>
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-xl font-semibold tabular-nums" style={{ color: percent === null ? '#3d3228' : barColor(percent) }}>{value}</span>
        {percent !== null && <span className="text-[10px] text-[#b0a08b]">{percent.toFixed(0)}%</span>}
      </div>
      {percent !== null && (
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[#efe5d7]">
          <div className="h-full rounded-full transition-all duration-700" style={{ width: `${Math.min(percent, 100)}%`, background: barColor(percent) }} />
        </div>
      )}
    </div>
  );

  const infoRow = (label: string, value: string, copy?: string) => (
    <div className="flex items-start justify-between gap-3 border-b border-[#f5efe6] py-1.5 last:border-b-0">
      <span className="shrink-0 text-[11px] text-[#9a8a76]">{label}</span>
      <span className="min-w-0 truncate text-right text-[11px] font-medium text-[#3d3228]" title={copy || value}>{value || '—'}</span>
    </div>
  );

  return (
    <div className={`flex min-h-0 flex-col gap-4 pb-6 transition-all duration-500 ${pageLoaded ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'}`}>
      {/* 顶部标题 */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold text-[#3d3228]">概览</h2>
            <span className={`rounded-full px-2 py-0.5 text-[10px] ${live ? 'bg-green-100 text-green-700' : 'bg-[#f0e8dc] text-[#9a8a76]'}`}>
              {live ? '● 实时监控' : '○ 连接中'}
            </span>
            {updateInfo?.hasUpdate && (
              <a href={updateInfo.downloadUrl} target="_blank" rel="noopener noreferrer" className="rounded-full bg-orange-500 px-2 py-0.5 text-[10px] text-white">
                新版 {updateInfo.version}
              </a>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-[#9a8a76]">本机运行状态与清理概览</p>
        </div>
        <button onClick={() => void load()} className="rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-[11px] text-[#6b5c4b] hover:bg-[#faf4ea]">🔄 刷新</button>
      </div>

      {/* 第一行：设备状态 + 设备信息 */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section className="rounded-xl border border-[#e8ddce] bg-white p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#3d3228]">设备状态</h3>
            <div className="flex items-center gap-2">
              <button onClick={() => setPopoverOpen(true)} className="text-[13px] text-orange-600 hover:text-orange-700" title="打开实时监控浮层">⤢</button>
              <button onClick={() => navigateTo('#activity')} className="text-[11px] text-orange-600 hover:text-orange-700" title="打开活动监视器">↗</button>
            </div>
          </div>
          <div className="flex divide-x divide-[#f0e8dc]">
            {stat('CPU', `${cpuPct.toFixed(0)}%`, cpuPct, '🧠')}
            {stat('内存', `${memPct.toFixed(0)}%`, memPct, '💾')}
            <div className="min-w-0 flex-1 px-3">
              <div className="flex items-center gap-1.5 text-[11px] text-[#9a8a76]"><span className="text-[13px]">🎮</span><span>GPU 温度</span></div>
              <div className="mt-1 text-xl font-semibold tabular-nums" style={{ color: hw?.gpu_temp_c == null ? '#3d3228' : barColor(hw.gpu_temp_c) }}>
                {hw?.gpu_temp_c != null ? `${hw.gpu_temp_c.toFixed(0)}°C` : '—'}
              </div>
              <div className="mt-1.5 text-[10px] text-[#b0a08b]">{hw?.smc_key_gpu ? `SMC ${hw.smc_key_gpu}` : '读取中'}</div>
            </div>
            <div className="min-w-0 flex-1 px-3 last:pr-0">
              <div className="flex items-center gap-1.5 text-[11px] text-[#9a8a76]"><span className="text-[13px]">🌡️</span><span>CPU 温度</span></div>
              <div className="mt-1 text-xl font-semibold tabular-nums" style={{ color: hw?.cpu_temp_c == null ? '#3d3228' : barColor(hw.cpu_temp_c) }}>
                {hw?.cpu_temp_c != null ? `${hw.cpu_temp_c.toFixed(0)}°C` : '—'}
              </div>
              <div className="mt-1.5 text-[10px] text-[#b0a08b]">{hw?.smc_key_cpu ? `SMC ${hw.smc_key_cpu}` : '读取中'}</div>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-[#f0e8dc] pt-3 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="flex shrink-0 items-center gap-1 text-[#9a8a76]">📶 Wi-Fi</span>
              <span className="tabular-nums text-[#6b5c4b]">上传 {rx.toFixed(1)} KB/s　下载 {tx.toFixed(1)} KB/s</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex shrink-0 items-center gap-1 text-[#9a8a76]">💽 磁盘</span>
              <span className={hw?.disk_read_mbps == null ? 'text-[#b0a08b]' : 'tabular-nums text-[#6b5c4b]'}>
                读取 {hw?.disk_read_mbps != null ? `${hw.disk_read_mbps.toFixed(1)} MB/s` : '—'}　写入 {hw?.disk_write_mbps != null ? `${hw.disk_write_mbps.toFixed(1)} MB/s` : '—'}
              </span>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-[#e8ddce] bg-white p-4">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#3d3228]">设备信息</h3>
            <button
              onClick={() => {
                const text = [device?.name, device?.cpu, device?.gpu, `${device?.memory_gb.toFixed(1)} GB`, `macOS ${device?.os_version} · ${device?.arch}`].filter(Boolean).join('\n');
                void navigator.clipboard?.writeText(text);
              }}
              className="text-[11px] text-orange-600 hover:text-orange-700" title="复制设备信息">⧉</button>
          </div>
          <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
            <div>
              {infoRow('名称', device?.name || '')}
              {infoRow('CPU', device?.cpu ? `${device.cpu} · ${device.logical_cores} 核 ${device.physical_cores} 线程` : '')}
              {infoRow('内存', device?.memory_gb ? `${device.memory_gb.toFixed(1)} GB` : '')}
            </div>
            <div>
              {infoRow('GPU', device?.gpu || '')}
              {infoRow('系统', device?.os_version ? `macOS ${device.os_version} · ${device.arch?.toUpperCase()}` : '')}
              {infoRow('运行时间', formatUptime(device?.uptime_secs || 0))}
            </div>
          </div>
        </section>
      </div>

      {/* 第二行：空间清理 + 磁盘空间 */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section className="relative overflow-hidden rounded-xl border border-[#e8ddce] bg-white p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#3d3228]">空间清理</h3>
            <span className="text-[10px] text-[#b0a08b]">快速检查结果</span>
          </div>
          <div className="mt-3 text-3xl font-semibold text-orange-600 tabular-nums">{mb(cleanSize)}</div>
          <p className="mt-1 text-[11px] text-[#9a8a76]">
            {tick?.disk.mount_point || 'Macintosh HD'} · 检测时间：{cleanAt || '—'}
          </p>
          <div className="pointer-events-none absolute right-5 top-9 text-5xl opacity-40">🧹</div>
          <div className="mt-4 flex items-center gap-3 border-t border-[#f0e8dc] pt-3">
            <button onClick={() => navigateTo('#deepclean')} className="text-[11px] font-medium text-orange-600 hover:text-orange-700">查看并清理 ›</button>
            <button onClick={() => void loadQuickClean()} disabled={cleaning} className="text-[11px] text-[#9a8a76] hover:text-[#6b5c4b] disabled:opacity-50">🔄 {cleaning ? '扫描中' : '重新检测'}</button>
            <button onClick={() => void handleCleanTemp()} className="ml-auto rounded-lg bg-orange-500 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-orange-600">一键清理缓存</button>
          </div>
        </section>

        <section className="rounded-xl border border-[#e8ddce] bg-white p-4">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#3d3228]">磁盘空间 <span className="text-[11px] font-normal text-[#9a8a76]">💽 {tick?.disk.mount_point || 'Macintosh HD'}</span></h3>
            <button onClick={() => navigateTo('#storage')} className="text-[11px] text-orange-600 hover:text-orange-700" title="打开磁盘空间分析">↗</button>
          </div>
          <p className="mt-3 text-[11px] text-[#9a8a76]">可用空间</p>
          <div className="mt-0.5 text-3xl font-semibold text-[#3d3228] tabular-nums">{gb(tick?.disk.available_gb || 0)}</div>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-[#efe5d7]">
            <div className="h-full rounded-full transition-all duration-700" style={{ width: `${Math.min(diskPct, 100)}%`, background: barColor(diskPct) }} />
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[10px] text-[#9a8a76]">
            <span>总容量 {gb(tick?.disk.total_gb || 0)}</span>
            <span>已用 {gb(Math.max(0, (tick?.disk.total_gb || 0) - (tick?.disk.available_gb || 0)))}</span>
          </div>
          <div className="mt-3 border-t border-[#f0e8dc] pt-3 text-right">
            <button onClick={() => navigateTo('#storage')} className="text-[11px] text-orange-600 hover:text-orange-700">空间分析 ›</button>
          </div>
        </section>
      </div>

      {/* 第三行：清理记录 */}
      <section className="rounded-xl border border-[#e8ddce] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-4">
            <h3 className="text-sm font-semibold text-[#3d3228]">清理记录</h3>
            <button onClick={() => navigateTo('#history')} className="text-[11px] text-[#9a8a76] hover:text-orange-600">操作历史 ›</button>
          </div>
          <div className="flex items-center gap-1 rounded-lg bg-[#f7f1e8] p-0.5">
            {([7, 30, 90] as RangeDays[]).map((d) => (
              <button key={d} onClick={() => setRange(d)} className={`rounded-md px-2.5 py-1 text-[11px] ${range === d ? 'bg-white font-semibold text-orange-600 shadow-sm' : 'text-[#9a8a76]'}`}>{d} 天</button>
            ))}
          </div>
        </div>
        <div className="mt-3 flex items-baseline gap-3 border-b border-[#f5efe6] pb-3">
          <span className="text-[11px] text-[#9a8a76]">已清理数据</span>
          <span className="text-xl font-semibold text-orange-600 tabular-nums">{mb(rangeFreed)}</span>
          <span className="text-[11px] text-[#9a8a76]">{rangeOps.length} 次清理</span>
        </div>
        {/* 柱状图：纯 flex 实现，按 UTC 日期 */}
        <div className="mt-4 flex h-32 items-end gap-1 overflow-hidden">
          {bars.map((b, i) => (
            <div key={b.key} className="group relative flex h-full min-w-0 flex-1 items-end" title={`${b.key} · ${mb(b.bytes)}`}>
              <div
                className="w-full rounded-t bg-orange-300 transition-all group-hover:bg-orange-500"
                style={{ height: b.bytes > 0 ? `${Math.max(4, (b.bytes / maxBar) * 100)}%` : '2px', background: b.bytes > 0 ? undefined : '#e8ddce' }}
              />
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex justify-between text-[10px] text-[#b0a08b]">
          <span>{bars[0]?.key.slice(5)}</span>
          <span>{bars[Math.floor(bars.length / 2)]?.key.slice(5)}</span>
          <span>{bars[bars.length - 1]?.key.slice(5)}</span>
        </div>
      </section>

      <ResultDialog
        open={!!result}
        title={result?.title ?? ''}
        message={result?.message ?? ''}
        tone={result?.tone ?? 'success'}
        onClose={() => setResult(null)}
      />

      {popoverOpen && (
        <MonitorPopover
          tick={tick}
          device={device}
          hw={hw}
          onClose={() => setPopoverOpen(false)}
          onNavigate={navigateTo}
        />
      )}
    </div>
  );
}
