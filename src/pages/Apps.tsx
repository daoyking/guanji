import { useState, useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface AppEntry {
  id: string;
  name: string;
  path: string;
  size_mb: number;
  data_size_mb: number;
  total_size_mb: number;
  category: string;
  running: boolean;
  uninstallable: boolean;
  needs_admin: boolean;
  version: string;
  last_used: string;
  install_date: string;
}

interface AppDataItem {
  path: string;
  name: string;
  size_mb: number;
  kind: string;
}

interface AppInspect {
  app_path: string;
  app_size_mb: number;
  data_items: AppDataItem[];
  data_size_mb: number;
  running: boolean;
  uninstallable: boolean;
  notes: string[];
}

type AppTab = 'all' | 'uninstallable' | 'admin' | 'running' | 'system';

/** 与 MangoDisk 一致的四类互斥状态：不可卸载 > 需关闭 > 需管理员 > 可卸载 */
type AppStatus = 'uninstallable' | 'admin' | 'running' | 'system';
const appStatus = (a: AppEntry): AppStatus =>
  !a.uninstallable ? 'system'
  : a.running ? 'running'
  : a.needs_admin ? 'admin'
  : 'uninstallable';

const statusLabels: Record<AppStatus, string> = {
  uninstallable: '可卸载',
  admin: '需管理员权限',
  running: '需关闭应用',
  system: '不可卸载',
};

const categoryLabels: Record<string, string> = {
  Productivity: '生产力',
  Development: '开发工具',
  Communication: '通讯社交',
  Entertainment: '娱乐',
  Utility: '工具',
  Other: '其他',
};

const formatSize = (mb: number) =>
  mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`;

export default function Apps() {
  const [apps, setApps] = useState<AppEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<AppTab>('all');
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>('');
  const [showConfirm, setShowConfirm] = useState<AppEntry | null>(null);
  const [inspect, setInspect] = useState<AppInspect | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [loadError, setLoadError] = useState<string>('');

  const loadApps = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const result = await invoke<AppEntry[]>('list_installed_apps');
      setApps(result);
      setSelected(new Set());
    } catch (e) {
      setLoadError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadApps();
  }, []);

  const openUninstall = async (app: AppEntry) => {
    setShowConfirm(app);
    setInspect(null);
    setInspecting(true);
    try {
      setInspect(await invoke<AppInspect>('inspect_app', { path: app.path }));
    } catch (e) {
      setNotice(String(e));
      setShowConfirm(null);
    } finally {
      setInspecting(false);
    }
  };

  const uninstallApp = async (app: AppEntry) => {
    setShowConfirm(null);
    setInspect(null);
    try {
      setNotice(await invoke<string>('uninstall_app', { path: app.path }));
      await loadApps();
    } catch (e) {
      setNotice(String(e));
    }
  };

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const counts = useMemo(() => {
    const c = { all: apps.length, uninstallable: 0, admin: 0, running: 0, system: 0 };
    apps.forEach((a) => { c[appStatus(a)] += 1; });
    return c;
  }, [apps]);

  const filtered = apps.filter((a) => {
    const byTab = tab === 'all' || appStatus(a) === tab;
    const q = keyword.trim().toLowerCase();
    const byKeyword = !q || a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q) || a.path.toLowerCase().includes(q);
    return byTab && byKeyword;
  });

  const selectedApps = apps.filter((a) => selected.has(a.id));
  const selectedBytes = selectedApps.reduce((s, a) => s + (a.total_size_mb || a.size_mb + a.data_size_mb), 0);
  const totalBytes = apps.reduce((s, a) => s + (a.total_size_mb || a.size_mb + a.data_size_mb), 0);

  const uninstallSelected = async () => {
    const targets = selectedApps.filter((a) => appStatus(a) === 'uninstallable');
    for (const app of targets) {
      try {
        await invoke<string>('uninstall_app', { path: app.path });
      } catch (e) {
        setNotice(`${app.name} 卸载失败：${e}`);
      }
    }
    setNotice(`已尝试卸载 ${targets.length} 个应用`);
    await loadApps();
  };

  const tabs: { id: AppTab; label: string }[] = [
    { id: 'all', label: '全部' },
    { id: 'uninstallable', label: '可卸载' },
    { id: 'admin', label: '需管理员权限' },
    { id: 'running', label: '需关闭应用' },
    { id: 'system', label: '不可卸载' },
  ];

  return (
    <div className="flex min-h-0 flex-col gap-4 pb-24">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-[#3d3228]">应用卸载</h2>
          <p className="mt-0.5 text-xs text-[#9a8a76]">发现 {apps.length} 个应用 · 估计总大小 {formatSize(totalBytes)}</p>
        </div>
        <button onClick={() => void loadApps()} disabled={loading} className="rounded-lg border border-[#e4d7c5] bg-white px-3.5 py-1.5 text-xs font-medium text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-50">
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      {notice && (
        <div className="flex items-center gap-3 rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-xs text-orange-800">
          <span className="min-w-0 flex-1">{notice}</span>
          <button onClick={() => setNotice('')} className="text-orange-600 hover:text-orange-800">关闭</button>
        </div>
      )}
      {loadError && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">读取应用列表失败：{loadError}</div>}

      {/* 标签与搜索 */}
      <div className="flex flex-wrap items-center gap-2">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-md px-3 py-1.5 text-xs transition-colors ${
              tab === t.id ? 'bg-orange-100 font-semibold text-orange-700' : 'text-[#6b5c4b] hover:bg-[#f2e9dd]'
            }`}
          >
            {t.label} <span className="ml-1 text-[10px] opacity-70">{counts[t.id]}</span>
          </button>
        ))}
        <div className="ml-auto">
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索应用或开发者"
            className="w-56 rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228] placeholder:text-[#b0a08b]"
          />
        </div>
      </div>

      {/* 表格 */}
      <div className="min-h-[420px] flex-1 overflow-hidden rounded-xl border border-[#e8ddce] bg-white">
        <div className="flex items-center border-b border-[#efe5d7] bg-[#fdfaf5] px-4 py-2 text-[11px] text-[#9a8a76]">
          <span className="w-8" />
          <span className="flex-1">应用名称</span>
          <span className="w-28">状态</span>
          <span className="w-28 text-right">总大小</span>
          <span className="w-24 text-right">关联数据</span>
          <span className="w-12" />
        </div>
        <div className="max-h-[560px] overflow-y-auto">
          {loading && <p className="py-16 text-center text-xs text-[#9a8a76]">正在读取已安装应用...</p>}
          {!loading && filtered.length === 0 && <p className="py-16 text-center text-xs text-[#9a8a76]">当前筛选条件下没有应用</p>}
          {filtered.map((app) => {
            const isOpen = expanded === app.id;
            return (
              <div key={app.id} className="border-b border-[#f5efe6] last:border-b-0">
                <div className={`flex items-center px-4 py-2.5 text-xs ${selected.has(app.id) ? 'bg-orange-50/50' : ''}`}>
                  <span className="w-8">
                    <input type="checkbox" checked={selected.has(app.id)} onChange={() => toggle(app.id)} className="h-4 w-4 accent-orange-600" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-[#3d3228]">{app.name}</span>
                    <span className="block truncate text-[10px] text-[#a08e7a]" title={app.path}>
                      {app.version && <span className="mr-1.5 text-[#8a7a66]">v{app.version}</span>}
                      {app.id} · {categoryLabels[app.category] || app.category}
                    </span>
                  </span>
                  <span className="w-28">
                    <span className={`rounded px-2 py-0.5 text-[10px] ${
                      appStatus(app) === 'uninstallable' ? 'bg-green-100 text-green-700'
                      : appStatus(app) === 'running' ? 'bg-amber-100 text-amber-700'
                      : appStatus(app) === 'admin' ? 'bg-blue-100 text-blue-700'
                      : 'bg-gray-100 text-gray-600'
                    }`}>{statusLabels[appStatus(app)]}</span>
                  </span>
                  <span className="w-28 text-right font-medium text-[#3d3228]">{formatSize(app.total_size_mb || app.size_mb + app.data_size_mb)}</span>
                  <span className="w-24 text-right text-[#6b5c4b]">{app.data_size_mb > 0 ? formatSize(app.data_size_mb) : '—'}</span>
                  <button onClick={() => setExpanded(isOpen ? null : app.id)} className="w-12 text-right text-[11px] text-orange-700">
                    {isOpen ? '收起' : '详情'}
                  </button>
                </div>
                {isOpen && (
                  <div className="bg-[#fdfaf5] px-12 py-2.5 text-[11px] text-[#6b5c4b]">
                    <div className="flex items-center gap-3">
                      <span className="min-w-0 flex-1 truncate" title={app.path}>{app.path}</span>
                      <span>上次使用 <b className="text-[#6b5c4b]">{app.last_used || '—'}</b></span>
                      <span>安装日期 <b className="text-[#6b5c4b]">{app.install_date || '—'}</b></span>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[10px] text-[#a08e7a]">本体 {formatSize(app.size_mb)} + 关联数据 {formatSize(app.data_size_mb)}</span>
                      <button onClick={() => void openUninstall(app)} className="rounded border border-[#e4d7c5] bg-white px-2.5 py-1 hover:bg-[#faf4ea]">查看关联项</button>
                      <button onClick={() => void openUninstall(app)} disabled={appStatus(app) !== 'uninstallable'} className="rounded bg-orange-600 px-2.5 py-1 text-white hover:bg-orange-700 disabled:opacity-40">卸载</button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 底部固定操作条 */}
      <div className="fixed bottom-0 left-44 right-0 z-20 flex items-center gap-4 border-t border-[#e8ddce] bg-[#fffdf9]/95 px-5 py-3 backdrop-blur">
        <span className="text-xs text-[#6b5c4b]">已选择 <b className="text-[#3d3228]">{selected.size}</b> 个应用</span>
        <span className="text-xs text-[#6b5c4b]">预计释放 <b className="text-orange-700">{formatSize(selectedBytes)}</b></span>
        <button onClick={() => setSelected(new Set())} className="ml-4 text-xs text-[#9a8a76] hover:text-[#6b5c4b]">清除选择</button>
        <button onClick={() => void uninstallSelected()} disabled={!selectedApps.some((a) => appStatus(a) === 'uninstallable')} className="ml-auto rounded-lg bg-orange-600 px-5 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40">
          卸载选中应用
        </button>
      </div>

      {/* 卸载确认：真实关联项明细 */}
      {showConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setShowConfirm(null)}>
          <div className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-[#e8ddce] bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-[#3d3228]">确认卸载「{showConfirm.name}」</h3>
            {inspecting && <div className="py-10 text-center text-xs text-[#9a8a76]">正在检查关联数据…</div>}
            {inspect && (
              <>
                <div className="mt-2 flex gap-4 text-xs text-[#9a8a76]">
                  <span>应用本体 <b className="text-[#3d3228]">{formatSize(inspect.app_size_mb)}</b></span>
                  <span>关联数据 <b className="text-[#3d3228]">{formatSize(inspect.data_size_mb)}</b></span>
                  <span>共 {inspect.data_items.length} 项</span>
                </div>
                {inspect.notes.length > 0 && (
                  <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-700">
                    {inspect.notes.map((n, i) => <div key={i}>· {n}</div>)}
                  </div>
                )}
                <div className="mt-3 max-h-64 overflow-y-auto rounded-lg border border-[#f0e8dc]">
                  {inspect.data_items.length === 0 ? (
                    <div className="p-4 text-center text-xs text-[#a08e7a]">未发现该应用的关联数据</div>
                  ) : inspect.data_items.map((item) => (
                    <div key={item.path} className="flex items-center justify-between gap-3 border-b border-[#f5efe6] px-3 py-2 last:border-b-0">
                      <div className="min-w-0">
                        <div className="truncate text-xs text-[#3d3228]">{item.name}</div>
                        <div className="truncate text-[10px] text-[#a08e7a]" title={item.path}>{item.path}</div>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="text-xs text-[#3d3228]">{formatSize(item.size_mb)}</div>
                        <div className="text-[10px] text-[#a08e7a]">{item.kind}</div>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="mt-3 text-[11px] text-green-700">应用本体与以上关联项均移到废纸篓，程序坞图标与注册记录一并清理，可从废纸篓恢复。</p>
              </>
            )}
            <div className="mt-auto flex justify-end gap-3 pt-4">
              <button onClick={() => { setShowConfirm(null); setInspect(null); }} className="rounded-lg px-4 py-2 text-xs text-[#6b5c4b] hover:bg-[#faf4ea]">取消</button>
              <button onClick={() => void uninstallApp(showConfirm)} disabled={!inspect || appStatus(showConfirm) !== 'uninstallable'} className="rounded-lg bg-orange-600 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40">确认卸载</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
