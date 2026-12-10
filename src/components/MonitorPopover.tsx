import { useState, useEffect, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';

/** 与后端 MonitorTick / DeviceInfo / ProcessInfo 对应的最小视图模型 */
export interface TickView {
  ts: number;
  cpu_percent: number;
  core_count: number;
  per_core: number[];
  memory: { total_mb: number; used_mb: number; free_mb: number; used_percent: number };
  disk: { mount_point: string; total_gb: number; available_gb: number; used_percent: number };
  network: { received_kbps: number; transmitted_kbps: number };
}

export interface DeviceView {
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

/** 与后端 modules::device::HardwareMetrics 对应 */
export interface HardwareMetrics {
  cpu_temp_c: number | null;
  gpu_temp_c: number | null;
  battery_temp_c: number | null;
  disk_read_mbps: number | null;
  disk_write_mbps: number | null;
  smc_key_cpu: string;
  smc_key_gpu: string;
}

interface ProcView {
  pid: number;
  name: string;
  cpu_percent: number;
  memory_mb: number;
  disk_read_mb: number;
  disk_written_mb: number;
}

type Tab = 'overview' | 'cpu' | 'gpu' | 'memory' | 'disk' | 'network' | 'power';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'cpu', label: 'CPU' },
  { id: 'gpu', label: 'GPU' },
  { id: 'memory', label: '内存' },
  { id: 'disk', label: '磁盘' },
  { id: 'network', label: '网络' },
  { id: 'power', label: '电源' },
];

const fmtMb = (v: number) => v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${v.toFixed(0)} MB`;
const fmtSecs = (s: number) => {
  if (!s) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d} 天 ${h} 小时 ${m} 分钟`;
};
const level = (p: number) => p >= 90 ? '#e8605f' : p >= 70 ? '#e0a243' : '#5aa36b';

/** 折线图：无第三方图表库 */
function Sparkline({ values, color = '#e0a243', height = 46 }: { values: number[]; color?: string; height?: number }) {
  const w = 300;
  const pts = values.length > 1
    ? values.map((v, i) => {
        const x = (i / (values.length - 1)) * w;
        const y = height - 3 - (Math.min(100, Math.max(0, v)) / 100) * (height - 6);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ')
    : '';
  const area = pts ? `M 0,${height} L ${pts.replace(/ /g, ' L ')} L ${w},${height} Z` : '';
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="h-[46px] w-full">
      <defs>
        <linearGradient id={`spark-${color.replace('#', '')}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.35" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {area && <path d={area} fill={`url(#spark-${color.replace('#', '')})`} />}
      {pts && <polyline points={pts} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      {!pts && <line x1="0" y1={height - 3} x2={w} y2={height - 3} stroke="#4a4440" strokeDasharray="3 4" />}
    </svg>
  );
}

function Metric({ label, value, percent, icon }: { label: string; value: string; percent?: number | null; icon: string }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1 text-[10px] text-[#948980]"><span>{icon}</span>{label}</div>
      <div className="mt-0.5 truncate text-[15px] font-semibold tabular-nums" style={{ color: percent == null ? '#ece5dc' : level(percent) }}>{value}</div>
      {percent != null && (
        <div className="mt-1 h-[3px] overflow-hidden rounded-full bg-[#4a4440]">
          <div className="h-full rounded-full transition-all duration-500" style={{ width: `${Math.min(percent, 100)}%`, background: level(percent) }} />
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between border-b border-[#37322e] py-[7px] last:border-0">
      <span className="text-[11px] text-[#948980]">{label}</span>
      <span className="max-w-[62%] truncate text-[11px] font-medium tabular-nums text-[#ece5dc]" title={value}>{value || '—'}</span>
    </div>
  );
}

function Ranking({ procs, metric, title }: { procs: ProcView[]; metric: 'cpu_percent' | 'memory_mb' | 'io'; title: string }) {
  const [q, setQ] = useState('');
  const list = [...procs]
    .filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => metric === 'io'
      ? (b.disk_read_mb + b.disk_written_mb) - (a.disk_read_mb + a.disk_written_mb)
      : b[metric] - a[metric])
    .slice(0, 10);
  const valueOf = (p: ProcView) => metric === 'cpu_percent'
    ? `${p.cpu_percent.toFixed(1)}%`
    : metric === 'memory_mb' ? fmtMb(p.memory_mb) : fmtMb(p.disk_read_mb + p.disk_written_mb);
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-[11px] font-medium text-[#c9bfb4]">{title}</span>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="🔍 搜索"
          className="w-24 rounded border border-[#4a4440] bg-[#2e2a27] px-2 py-0.5 text-[10px] text-[#ece5dc] outline-none placeholder:text-[#6f655d] focus:border-[#d9a05b]"
        />
      </div>
      <div className="space-y-0.5">
        {list.length === 0 && <div className="py-3 text-center text-[10px] text-[#6f655d]">暂无进程数据</div>}
        {list.map((p, i) => (
          <div key={p.pid} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[#302b28]">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[#4a4038] text-[9px] font-semibold text-[#e0b879]">
              {p.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 truncate text-[11px] text-[#dcd3c8]" title={p.name}>{p.name}</span>
            <span className="shrink-0 text-[10px] tabular-nums text-[#948980]">{valueOf(p)}</span>
            <span className="w-3 text-right text-[9px] text-[#6f655d]">{i + 1}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface Props {
  tick: TickView | null;
  device: DeviceView | null;
  hw: HardwareMetrics | null;
  onClose: () => void;
  onNavigate: (hash: string) => void;
}

export default function MonitorPopover({ tick, device, hw, onClose, onNavigate }: Props) {
  const [tab, setTab] = useState<Tab>('overview');
  const [pinned, setPinned] = useState(false);
  const [procs, setProcs] = useState<ProcView[]>([]);
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState<{ cpu: number; mem: number; net: number; disk: number }[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!tick) return;
    setHistory((h) => [...h, {
      cpu: tick.cpu_percent,
      mem: tick.memory.used_percent,
      net: Math.min(100, (tick.network.received_kbps + tick.network.transmitted_kbps) / 100),
      disk: tick.disk.used_percent,
    }].slice(-60));
  }, [tick?.ts]);

  const refreshProcs = useCallback(async () => {
    try { setProcs(await invoke<ProcView[]>('get_processes')); } catch { /* 浮层不阻塞 */ }
  }, []);
  useEffect(() => {
    void refreshProcs();
    const id = window.setInterval(() => void refreshProcs(), 2500);
    return () => window.clearInterval(id);
  }, [refreshProcs]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!pinned && rootRef.current && !rootRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [pinned, onClose]);

  const cpu = tick?.cpu_percent ?? 0;
  const mem = tick?.memory.used_percent ?? 0;
  const disk = tick?.disk.used_percent ?? 0;
  const rx = tick?.network.received_kbps ?? 0;
  const tx = tick?.network.transmitted_kbps ?? 0;
  const gpuProcs = procs.filter((p) => /gpu|renderer|webkit/i.test(p.name));
  const perfCores = Math.max(1, Math.round((device?.logical_cores || 8) * 0.75));

  const content = () => {
    switch (tab) {
      case 'overview':
        return (
          <div className="space-y-4">
            <div className="flex divide-x divide-[#3d3834]">
              <Metric label="CPU" value={`${cpu.toFixed(0)}%`} percent={cpu} icon="🧠" />
              <Metric label="内存" value={`${mem.toFixed(0)}%`} percent={mem} icon="💾" />
              <Metric label="GPU" value={hw?.gpu_temp_c != null ? `${hw.gpu_temp_c.toFixed(0)}°C` : '—'} icon="🎮" />
              <Metric label="温度" value={hw?.cpu_temp_c != null ? `${hw.cpu_temp_c.toFixed(0)}°C` : '—'} icon="🌡️" />
            </div>
            <div className="rounded-lg bg-[#2e2a27] p-3">
              <Row label="Wi-Fi 上传" value={`${rx.toFixed(1)} KB/s`} />
              <Row label="Wi-Fi 下载" value={`${tx.toFixed(1)} KB/s`} />
              <Row label="磁盘读取" value={hw?.disk_read_mbps != null ? `${hw.disk_read_mbps.toFixed(1)} MB/s` : '—'} />
              <Row label="磁盘写入" value={hw?.disk_write_mbps != null ? `${hw.disk_write_mbps.toFixed(1)} MB/s` : '—'} />
            </div>
            <div className="rounded-lg bg-[#2e2a27] p-3">
              <div className="mb-1 text-[10px] text-[#948980]">CPU 使用率（最近 60 次采样）</div>
              <Sparkline values={history.map((h) => h.cpu)} />
            </div>
            <button onClick={() => setTab('cpu')} className="w-full rounded-lg border border-[#4a4440] py-1.5 text-[11px] text-[#c9bfb4] hover:bg-[#332e2a]">查看 CPU 详情 ›</button>
          </div>
        );
      case 'cpu':
        return (
          <div>
            <div className="text-[11px] font-medium text-[#c9bfb4]">{device?.cpu || 'Apple Silicon'}</div>
            <div className="mt-3 flex items-baseline justify-between">
              <span className="text-[11px] text-[#948980]">使用率</span>
              <span className="text-[19px] font-semibold tabular-nums" style={{ color: level(cpu) }}>{cpu.toFixed(0)}%</span>
            </div>
            <Sparkline values={history.map((h) => h.cpu)} color={level(cpu)} />
            <div className="mt-3">
              <div className="flex items-center justify-between text-[11px]"><span className="flex items-center gap-1 text-[#948980]">温度 <span title={hw?.smc_key_cpu ? `SMC ${hw.smc_key_cpu}` : 'SMC 传感器'}>ⓘ</span></span><span className="font-medium text-[#ece5dc]">{hw?.cpu_temp_c != null ? `${hw.cpu_temp_c.toFixed(1)}°C` : '—'}</span></div>
              <div className="mt-1.5 h-[5px] overflow-hidden rounded-full bg-[#4a4440]"><div className="h-full rounded-full bg-[#e0a243] transition-all duration-500" style={{ width: `${hw?.cpu_temp_c != null ? Math.min(100, hw.cpu_temp_c) : 0}%` }} /></div>
            </div>
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="能效核心" value={`${Math.max(1, (device?.physical_cores || 8) - perfCores)} 核`} />
              <Row label="性能核心" value={`${perfCores} 核`} />
              <Row label="逻辑线程" value={`${device?.logical_cores || 8} 线程`} />
            </div>
            <Ranking procs={procs} metric="cpu_percent" title="CPU 占用排行" />
          </div>
        );
      case 'gpu':
        return (
          <div>
            <div className="text-[11px] font-medium text-[#c9bfb4]">{device?.gpu || 'Apple GPU'}</div>
            <div className="mt-3 flex items-baseline justify-between">
              <span className="text-[11px] text-[#948980]">使用率</span>
              <span className="text-[19px] font-semibold text-[#ece5dc]">—</span>
            </div>
            <Sparkline values={[]} color="#e0a243" />
            <div className="mt-1 text-[10px] text-[#6f655d]">macOS 未开放 GPU 使用率接口</div>
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="温度" value={hw?.gpu_temp_c != null ? `${hw.gpu_temp_c.toFixed(1)}°C` : '—'} />
              <Row label="核心" value={`${device?.logical_cores || 8}`} />
              <Row label="GPU 相关进程" value={`${gpuProcs.length}`} />
            </div>
            <Ranking procs={gpuProcs} metric="cpu_percent" title="GPU 占用排行" />
          </div>
        );
      case 'memory': {
        const used = tick?.memory.used_mb ?? 0;
        const total = tick?.memory.total_mb ?? 0;
        return (
          <div>
            <div className="flex items-baseline justify-between">
              <span className="text-[11px] text-[#948980]">使用率</span>
              <span className="text-[19px] font-semibold tabular-nums" style={{ color: level(mem) }}>{mem.toFixed(0)}%</span>
            </div>
            <Sparkline values={history.map((h) => h.mem)} color={level(mem)} />
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="已用内存" value={`${(used / 1024).toFixed(1)} GB / ${(total / 1024).toFixed(1)} GB`} />
              <Row label="空闲内存" value={`${((tick?.memory.free_mb ?? 0) / 1024).toFixed(1)} GB`} />
              <Row label="交换空间" value="—" />
            </div>
            <button
              onClick={async () => { try { const r = await invoke<{ message?: string }>('clean_temp_files'); setNotice(r?.message || '已清理临时文件'); } catch (e) { setNotice(String(e)); } }}
              className="mt-3 w-full rounded-lg bg-[#d9a05b] py-1.5 text-[11px] font-medium text-[#2a2118] hover:bg-[#e6b272]"
            >释放内存（清理临时文件）</button>
            {notice && <div className="mt-1.5 text-center text-[10px] text-[#948980]">{notice}</div>}
            <Ranking procs={procs} metric="memory_mb" title="内存占用排行" />
          </div>
        );
      }
      case 'disk':
        return (
          <div>
            <div className="flex items-baseline justify-between">
              <span className="text-[11px] text-[#948980]">{tick?.disk.mount_point || 'Macintosh HD'}</span>
              <span className="text-[19px] font-semibold tabular-nums" style={{ color: level(disk) }}>{disk.toFixed(0)}%</span>
            </div>
            <Sparkline values={history.map((h) => h.disk)} color={level(disk)} />
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="总容量" value={`${(tick?.disk.total_gb ?? 0).toFixed(1)} GB`} />
              <Row label="可用空间" value={`${(tick?.disk.available_gb ?? 0).toFixed(1)} GB`} />
              <Row label="读取速率" value={hw?.disk_read_mbps != null ? `${hw.disk_read_mbps.toFixed(1)} MB/s` : '—'} />
              <Row label="写入速率" value={hw?.disk_write_mbps != null ? `${hw.disk_write_mbps.toFixed(1)} MB/s` : '—'} />
            </div>
            <Ranking procs={procs} metric="io" title="磁盘占用排行" />
          </div>
        );
      case 'network':
        return (
          <div>
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg bg-[#2e2a27] p-3">
                <div className="text-[10px] text-[#948980]">↑ 上传</div>
                <div className="mt-1 text-[16px] font-semibold tabular-nums text-[#e0a243]">{rx.toFixed(1)} <span className="text-[10px] font-normal">KB/s</span></div>
              </div>
              <div className="rounded-lg bg-[#2e2a27] p-3">
                <div className="text-[10px] text-[#948980]">↓ 下载</div>
                <div className="mt-1 text-[16px] font-semibold tabular-nums text-[#5aa36b]">{tx.toFixed(1)} <span className="text-[10px] font-normal">KB/s</span></div>
              </div>
            </div>
            <div className="mt-3 rounded-lg bg-[#2e2a27] p-3">
              <div className="mb-1 text-[10px] text-[#948980]">网络流量（最近 60 次采样）</div>
              <Sparkline values={history.map((h) => h.net)} color="#5aa36b" />
            </div>
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="接口" value="Wi-Fi" />
              <Row label="统计口径" value="采样间隔增量" />
            </div>
          </div>
        );
      case 'power':
        return (
          <div>
            <div className="rounded-lg bg-[#2e2a27] p-3">
              <div className="text-[11px] text-[#948980]">供电状态</div>
              <div className="mt-1 text-[16px] font-semibold text-[#ece5dc]">电池 / 电源适配器</div>
            </div>
            <div className="mt-3 rounded-lg bg-[#2e2a27] px-3">
              <Row label="运行时间" value={fmtSecs(device?.uptime_secs ?? 0)} />
              <Row label="电池健康" value="—" />
              <Row label="剩余电量" value="—" />
              <Row label="循环次数" value="—" />
            </div>
            <div className="mt-3 text-[10px] text-[#6f655d]">电池明细需要系统私有接口，暂不展示估算值。</div>
            <Ranking procs={procs} metric="cpu_percent" title="能耗影响排行（按 CPU）" />
          </div>
        );
    }
  };

  return (
    <div
      ref={rootRef}
      className="fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-60px)] w-[360px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[14px] border border-[#48423c] shadow-[0_24px_70px_rgba(0,0,0,0.5)]"
      style={{ background: '#24211f' }}
      role="dialog"
      aria-label="系统实时监控"
    >
      {/* 标签栏 */}
      <div className="flex shrink-0 items-center border-b border-[#37322e] px-2">
        <div className="flex min-w-0 flex-1 items-center overflow-x-auto">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`shrink-0 px-2 py-2.5 text-[11px] transition-colors ${tab === t.id ? 'font-semibold text-[#e8b06b]' : 'text-[#948980] hover:text-[#dcd3c8]'}`}
              style={tab === t.id ? { boxShadow: 'inset 0 -2px 0 #e8b06b' } : undefined}
            >{t.label}</button>
          ))}
        </div>
        <button
          onClick={() => setPinned((v) => !v)}
          className={`ml-1 shrink-0 rounded px-1.5 py-1 text-[13px] ${pinned ? 'bg-[#4a3b2a] text-[#e8b06b]' : 'text-[#7d7268] hover:text-[#dcd3c8]'}`}
          title={pinned ? '取消固定（点击外部可关闭）' : '固定浮层'}
        >{pinned ? '📌' : '📍'}</button>
      </div>

      {/* 内容 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{content()}</div>

      {/* 底部栏 */}
      <div className="flex shrink-0 items-center justify-between border-t border-[#37322e] px-4 py-2">
        <button onClick={() => onNavigate('#settings')} className="text-[13px] text-[#7d7268] hover:text-[#dcd3c8]" title="设置">⚙️</button>
        <button onClick={() => { onClose(); onNavigate('#activity'); }} className="text-[11px] text-[#948980] hover:text-[#e8b06b]">打开活动监视器</button>
        <button onClick={onClose} className="text-[13px] text-[#7d7268] hover:text-[#dcd3c8]" title="关闭浮层">⏻</button>
      </div>
    </div>
  );
}
