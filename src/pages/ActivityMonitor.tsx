import { useState, useEffect, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import ConfirmDialog from '../components/ConfirmDialog';
import ResultDialog from '../components/ResultDialog';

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

/** 与后端 ProcessInfo 一一对应 */
interface ProcessEntry {
  pid: number;
  name: string;
  exe: string;
  threads: number;
  run_time_secs: number;
  parent_pid: number | null;
  disk_read_mb: number;
  disk_written_mb: number;
  cpu_percent: number;
  memory_mb: number;
  status: string;
  kill_risk: 'dangerous' | 'caution' | 'safe';
  kill_recommend: string;
  kill_reason: string;
  kill_impact: string;
}

type SortKey = 'cpu_percent' | 'memory_mb' | 'disk_read_mb' | 'disk_written_mb' | 'run_time_secs' | 'threads' | 'name' | 'pid';
type RiskFilter = 'all' | 'safe' | 'caution' | 'dangerous';

const RISK_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
  safe: { label: '可终止', cls: 'text-emerald-700 bg-emerald-50', dot: 'bg-emerald-500' },
  caution: { label: '谨慎', cls: 'text-amber-700 bg-amber-50', dot: 'bg-amber-500' },
  dangerous: { label: '系统关键', cls: 'text-red-700 bg-red-50', dot: 'bg-red-500' },
};

/** 秒 → 易读时长 */
function fmtUptime(secs: number): string {
  if (!secs || secs <= 0) return '—';
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** MB → 自适应单位 */
function fmtMb(mb: number): string {
  if (!mb || mb <= 0) return '—';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb < 1) return `${(mb * 1024).toFixed(0)} KB`;
  return `${mb.toFixed(1)} MB`;
}

/** 折线图：把历史采样点映射到 SVG polyline */
function Sparkline({ values, color, height = 56 }: { values: number[]; color: string; height?: number }) {
  const width = 600;
  if (values.length < 2) {
    return <div className="flex items-center justify-center text-[11px] text-[#a08e7a]" style={{ height }}>采集中…</div>;
  }
  const data = values.slice(-60);
  const max = Math.max(100, ...data);
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width;
    const y = height - (v / max) * (height - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const area = `0,${height} ${pts} ${width},${height}`;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }} aria-hidden="true">
      <polygon points={area} fill={color} opacity="0.12" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

function MetricCard({ label, value, unit, sub, tone }: { label: string; value: string; unit?: string; sub: string; tone: string }) {
  return (
    <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] p-4">
      <p className="text-xs text-[#9a8a76]">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums" style={{ color: tone }}>
        {value}<span className="ml-1 text-sm font-normal">{unit}</span>
      </p>
      <p className="mt-1 text-[11px] text-[#a08e7a] truncate">{sub}</p>
    </div>
  );
}

export default function ActivityMonitor() {
  const [tick, setTick] = useState<MonitorTick | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [memHistory, setMemHistory] = useState<number[]>([]);
  const [netHistory, setNetHistory] = useState<number[]>([]);
  const [procs, setProcs] = useState<ProcessEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [search, setSearch] = useState('');
  const [riskFilter, setRiskFilter] = useState<RiskFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('cpu_percent');
  const [sortDesc, setSortDesc] = useState(true);
  const [pending, setPending] = useState<ProcessEntry | null>(null);
  const [blocked, setBlocked] = useState<ProcessEntry | null>(null);
  const [result, setResult] = useState<{ title: string; message: string; tone: 'success' | 'error' } | null>(null);
  const busyRef = useRef(false);

  const loadProcesses = useCallback(async () => {
    try {
      const list = await invoke<ProcessEntry[]>('get_processes', { limit: 300 });
      setProcs(list);
      setError('');
    } catch (e) {
      setError(`加载进程失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  // 首帧系统信息（tick 每 2 秒才来一次，避免空白）
  useEffect(() => {
    invoke<{ cpu?: { usage_percent: number; core_count: number }; memory?: { used_percent: number; total_mb: number; used_mb: number }; disks?: { name: string; used_percent: number; total_gb: number; available_gb: number }[] }>('get_system_info')
      .then((info) => {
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
      })
      .catch(() => {});
    void loadProcesses();
  }, [loadProcesses]);

  // 实时采样
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<MonitorTick>('monitor://tick', (event) => {
      if (cancelled) return;
      const t = event.payload;
      setTick(t);
      setCpuHistory((h) => [...h, t.cpu_percent].slice(-60));
      setMemHistory((h) => [...h, t.memory.used_percent].slice(-60));
      setNetHistory((h) => [...h, t.network.received_kbps + t.network.transmitted_kbps].slice(-60));
    }).then((f) => { if (cancelled) f(); else unlisten = f; }).catch(() => {});
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  // 进程列表随采样刷新（CPU 占比需要多次采样才有意义）
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => { void loadProcesses(); }, 4000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadProcesses]);

  const handleKill = (p: ProcessEntry) => {
    if (p.kill_risk === 'dangerous') { setBlocked(p); return; }
    setPending(p);
  };

  const confirmKill = async () => {
    if (!pending || busyRef.current) return;
    busyRef.current = true;
    const p = pending;
    setPending(null);
    try {
      const msg = await invoke<string>('kill_process', { pid: p.pid });
      setResult({ title: '终止完成', message: msg || `已终止进程「${p.name}」`, tone: 'success' });
      await loadProcesses();
    } catch (e) {
      setResult({ title: '终止失败', message: String(e), tone: 'error' });
    } finally {
      busyRef.current = false;
    }
  };

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) setSortDesc(!sortDesc);
    else { setSortBy(key); setSortDesc(key !== 'name'); }
  };

  const filtered = procs
    .filter((p) => riskFilter === 'all' || p.kill_risk === riskFilter)
    .filter((p) => {
      if (!search.trim()) return true;
      const q = search.trim().toLowerCase();
      return p.name.toLowerCase().includes(q) || String(p.pid).includes(q) || p.exe.toLowerCase().includes(q);
    })
    .sort((a, b) => {
      const av = a[sortBy];
      const bv = b[sortBy];
      const cmp = typeof av === 'string' ? String(av).localeCompare(String(bv)) : (av as number) - (bv as number);
      return sortDesc ? -cmp : cmp;
    });

  const arrow = (key: SortKey) => sortBy === key ? (sortDesc ? ' ↓' : ' ↑') : '';

  return (
    <div className="space-y-5">
      {/* 标题栏 */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-2xl font-semibold text-[#3d3228]">活动监视器</h2>
          <p className="mt-1 text-sm text-[#9a8a76]">实时掌握 CPU、内存、磁盘与网络，并安全地结束进程</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-[#6b5c4b] cursor-pointer select-none">
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} className="accent-orange-600 w-4 h-4" />
            自动刷新（4 秒）
          </label>
          <button onClick={() => void loadProcesses()} disabled={loading} className="px-4 py-2 text-sm bg-orange-600 text-white rounded-lg hover:bg-orange-700 disabled:opacity-50">
            {loading ? '刷新中…' : '立即刷新'}
          </button>
        </div>
      </div>

      {/* 实时指标卡 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard label="CPU" value={(tick?.cpu_percent ?? 0).toFixed(1)} unit="%" sub={`${tick?.core_count ?? 0} 核 · ${(tick?.per_core ?? []).length} 核实时`} tone="#c2410c" />
        <MetricCard label="内存" value={(tick?.memory.used_percent ?? 0).toFixed(1)} unit="%" sub={`${fmtMb(tick?.memory.used_mb ?? 0)} / ${fmtMb(tick?.memory.total_mb ?? 0)}`} tone="#7c3aed" />
        <MetricCard label="磁盘" value={(tick?.disk.used_percent ?? 0).toFixed(1)} unit="%" sub={`${tick?.disk.mount_point ?? '—'} · 可用 ${(tick?.disk.available_gb ?? 0).toFixed(0)} GB`} tone="#b45309" />
        <MetricCard label="网络" value={((tick?.network.received_kbps ?? 0) + (tick?.network.transmitted_kbps ?? 0)).toFixed(1)} unit="KB/s" sub={`↓ ${(tick?.network.received_kbps ?? 0).toFixed(1)} · ↑ ${(tick?.network.transmitted_kbps ?? 0).toFixed(1)}`} tone="#0f766e" />
      </div>

      {/* 历史曲线 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] p-4">
          <p className="text-xs font-medium text-[#6b5c4b] mb-1">CPU 使用率 <span className="text-[#a08e7a]">（最近 60 次采样）</span></p>
          <Sparkline values={cpuHistory} color="#ea580c" />
        </div>
        <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] p-4">
          <p className="text-xs font-medium text-[#6b5c4b] mb-1">内存压力</p>
          <Sparkline values={memHistory} color="#7c3aed" />
        </div>
        <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] p-4">
          <p className="text-xs font-medium text-[#6b5c4b] mb-1">网络流量</p>
          <Sparkline values={netHistory} color="#0f766e" />
        </div>
      </div>

      {/* 各核心 */}
      {(tick?.per_core ?? []).length > 0 && (
        <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] p-4">
          <p className="text-xs font-medium text-[#6b5c4b] mb-3">各核心负载</p>
          <div className="flex items-end gap-1.5 h-10">
            {tick!.per_core.map((usage, i) => (
              <div key={i} className="flex-1 flex flex-col justify-end h-full rounded-sm bg-[#f3f0ea] overflow-hidden" title={`核心 ${i + 1}: ${usage.toFixed(1)}%`}>
                <div className="w-full bg-orange-500 transition-all duration-700" style={{ height: `${Math.max(3, Math.min(usage, 100))}%` }} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 进程表格 */}
      <div className="bg-[#fffdf9] rounded-xl border border-[#e8ddce] overflow-hidden">
        <div className="p-4 border-b border-[#e8ddce] flex flex-wrap items-center gap-3 justify-between">
          <div className="flex items-center gap-3 flex-wrap">
            <h3 className="text-sm font-semibold text-[#3d3228]">进程 <span className="text-[#a08e7a] font-normal">({filtered.length})</span></h3>
            <div className="flex gap-1">
              {(['all', 'safe', 'caution', 'dangerous'] as RiskFilter[]).map((f) => (
                <button key={f} onClick={() => setRiskFilter(f)} className={`px-2.5 py-1 text-xs rounded-md ${riskFilter === f ? 'bg-orange-600 text-white' : 'bg-[#f3f0ea] text-[#6b5c4b] hover:bg-[#e8ddce]'}`}>
                  {f === 'all' ? '全部' : RISK_STYLE[f].label}
                </button>
              ))}
            </div>
          </div>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索进程名 / PID / 路径" className="w-64 px-3 py-1.5 text-xs rounded-lg border border-[#e8ddce] bg-white text-[#3d3228] placeholder:text-[#b0a08b] focus:outline-none focus:border-orange-400" />
        </div>

        {error && <div className="mx-4 mt-3 px-3 py-2 rounded-lg bg-red-50 text-red-700 text-xs">{error}</div>}

        <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
          <table className="w-full text-xs border-collapse">
            <thead className="sticky top-0 bg-[#faf7f2] z-10">
              <tr className="text-[#6b5c4b] text-left">
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 whitespace-nowrap" onClick={() => toggleSort('name')}>进程名称{arrow('name')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 whitespace-nowrap" onClick={() => toggleSort('pid')}>PID{arrow('pid')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('cpu_percent')}>% CPU{arrow('cpu_percent')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('memory_mb')}>内存{arrow('memory_mb')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('threads')}>线程{arrow('threads')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('run_time_secs')}>运行时间{arrow('run_time_secs')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('disk_read_mb')}>磁盘读{arrow('disk_read_mb')}</th>
                <th className="px-3 py-2 font-medium cursor-pointer hover:text-orange-700 text-right whitespace-nowrap" onClick={() => toggleSort('disk_written_mb')}>磁盘写{arrow('disk_written_mb')}</th>
                <th className="px-3 py-2 font-medium whitespace-nowrap">状态</th>
                <th className="px-3 py-2 font-medium text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => {
                const risk = RISK_STYLE[p.kill_risk] ?? RISK_STYLE.caution;
                return (
                  <tr key={p.pid} className="border-t border-[#f0e9df] hover:bg-[#faf7f2]">
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${risk.dot}`} />
                        <span className="text-[#3d3228] font-medium truncate max-w-[220px]" title={p.exe || p.name}>{p.name}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-[#9a8a76] tabular-nums">{p.pid}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#3d3228]">{p.cpu_percent.toFixed(1)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#3d3228]">{fmtMb(p.memory_mb)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#6b5c4b]">{p.threads || '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#6b5c4b]">{fmtUptime(p.run_time_secs)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#6b5c4b]">{fmtMb(p.disk_read_mb)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#6b5c4b]">{fmtMb(p.disk_written_mb)}</td>
                    <td className="px-3 py-2"><span className={`px-2 py-0.5 rounded-full ${risk.cls}`}>{risk.label}</span></td>
                    <td className="px-3 py-2 text-right">
                      <button onClick={() => handleKill(p)} className={`px-2.5 py-1 rounded-md text-xs ${p.kill_risk === 'dangerous' ? 'text-[#a08e7a] bg-[#f3f0ea]' : 'text-red-700 bg-red-50 hover:bg-red-100'}`}>
                        {p.kill_risk === 'dangerous' ? '查看原因' : '终止'}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && !loading && (
                <tr><td colSpan={10} className="px-4 py-10 text-center text-[#a08e7a]">没有匹配的进程</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="px-4 py-2 border-t border-[#e8ddce] text-[11px] text-[#a08e7a]">
          终止操作均需二次确认；系统关键进程禁止在棱镜内终止。线程数与磁盘 IO 在部分 macOS 版本可能无法获取，显示为「—」。
        </div>
      </div>

      <ConfirmDialog
        open={!!pending}
        title={`终止进程「${pending?.name ?? ''}」`}
        description={pending ? `${pending.kill_reason}\n进程号 PID ${pending.pid}` : ''}
        stats={pending ? [
          { label: 'CPU', value: `${pending.cpu_percent.toFixed(1)}%` },
          { label: '内存', value: fmtMb(pending.memory_mb) },
          { label: '已运行', value: fmtUptime(pending.run_time_secs) },
        ] : undefined}
        notice={pending?.kill_risk === 'caution' ? `终止影响：${pending.kill_impact}。请先保存该应用中的工作。` : `终止影响：${pending?.kill_impact ?? ''}`}
        confirmLabel="仍要终止"
        tone="danger"
        onConfirm={() => void confirmKill()}
        onCancel={() => setPending(null)}
      />

      <ConfirmDialog
        open={!!blocked}
        title={`已阻止终止「${blocked?.name ?? ''}」`}
        description={blocked ? `${blocked.kill_reason}\n\n影响：${blocked.kill_impact}` : ''}
        notice="该项属于系统关键进程，棱镜内禁止终止；如需处理请使用系统自带的「活动监视器」。"
        confirmLabel="知道了"
        cancelLabel="关闭"
        tone="primary"
        onConfirm={() => setBlocked(null)}
        onCancel={() => setBlocked(null)}
      />

      <ResultDialog
        open={!!result}
        title={result?.title ?? ''}
        message={result?.message ?? ''}
        tone={result?.tone ?? 'success'}
        onClose={() => setResult(null)}
      />
    </div>
  );
}
