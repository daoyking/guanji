import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface AppEntry {
  id: string;
  name: string;
  path: string;
  size_mb: number;
  data_size_mb: number;
  category: string;
  running: boolean;
  uninstallable: boolean;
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
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [onlyUninstallable, setOnlyUninstallable] = useState(false);
  const [cleanupInfo, setCleanupInfo] = useState<string>('');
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
    } catch (e) {
      const msg = String(e);
      setLoadError(msg);
      console.error('Failed to load apps:', e);
    } finally {
      setLoading(false);
    }
  };

  const launchApp = async (path: string) => {
    try {
      await invoke('launch_app', { path });
    } catch (e) {
      alert(String(e));
    }
  };

  const cleanupAppData = async (path: string) => {
    try {
      const result = await invoke<string>('cleanup_app_data', { path });
      setCleanupInfo(result);
      alert(result);
    } catch (e) {
      alert(String(e));
    }
  };

  const openUninstall = async (app: AppEntry) => {
    setShowConfirm(app);
    setInspect(null);
    setInspecting(true);
    try {
      const result = await invoke<AppInspect>('inspect_app', { path: app.path });
      setInspect(result);
    } catch (e) {
      alert(String(e));
      setShowConfirm(null);
    } finally {
      setInspecting(false);
    }
  };

  const uninstallApp = async (app: AppEntry) => {
    setShowConfirm(null);
    setInspect(null);
    try {
      const result = await invoke<string>('uninstall_app', { path: app.path });
      alert(result);
      await loadApps();
    } catch (e) {
      alert(String(e));
    }
  };

  useEffect(() => {
    loadApps();
  }, []);

  const categories = ['All', ...Array.from(new Set(apps.map(a => a.category)))];
  const filtered = apps.filter(a =>
    (selectedCategory === 'All' || a.category === selectedCategory) &&
    (!onlyRunning || a.running) &&
    (!onlyUninstallable || a.uninstallable)
  );
  const runningCount = apps.filter(a => a.running).length;
  const uninstallableCount = apps.filter(a => a.uninstallable).length;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">应用管理</h2>
        <button onClick={loadApps} disabled={loading} className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50">
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      {/* Category Filter */}
      <div className="flex flex-wrap items-center gap-2">
        {categories.map(cat => (
          <button key={cat} onClick={() => setSelectedCategory(cat)} className={`px-3 py-1.5 rounded-full text-sm ${selectedCategory === cat ? 'bg-blue-600 text-white' : 'bg-gray-100 dark:bg-gray-700'}`}>
            {cat === 'All' ? '全部' : categoryLabels[cat] || cat} ({cat === 'All' ? apps.length : apps.filter(a => a.category === cat).length})
          </button>
        ))}
        <span className="w-px h-5 bg-gray-200 dark:bg-gray-600 mx-1" />
        <button onClick={() => setOnlyRunning(v => !v)} className={`px-3 py-1.5 rounded-full text-sm ${onlyRunning ? 'bg-red-500 text-white' : 'bg-gray-100 dark:bg-gray-700'}`}>
          运行中 ({runningCount})
        </button>
        <button onClick={() => setOnlyUninstallable(v => !v)} className={`px-3 py-1.5 rounded-full text-sm ${onlyUninstallable ? 'bg-blue-600 text-white' : 'bg-gray-100 dark:bg-gray-700'}`}>
          可卸载 ({uninstallableCount})
        </button>
      </div>

      {cleanupInfo && (
        <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-xl p-3 text-sm text-blue-700 dark:text-blue-300">
          {cleanupInfo}
        </div>
      )}

      {/* Load error */}
      {loadError && (
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 text-sm text-red-700 dark:text-red-300">
          读取应用列表失败：{loadError}
        </div>
      )}

      {/* Apps Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {!loading && !loadError && filtered.length === 0 && (
          <div className="col-span-full bg-white dark:bg-gray-800 rounded-xl p-10 text-center card-shadow">
            <p className="text-gray-500 dark:text-gray-400 text-sm">
              {apps.length === 0 ? '未扫描到应用' : '当前筛选条件下没有应用'}
            </p>
            <p className="text-xs text-gray-400 mt-2">
              {apps.length === 0 ? '扫描范围为 /Applications 与 ~/Applications' : '试试关闭筛选条件或切换到「全部」'}
            </p>
          </div>
        )}
        {filtered.map(app => (
          <div key={app.id} className="bg-white dark:bg-gray-800 rounded-xl p-4 card-shadow">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-medium text-gray-900 dark:text-white truncate">{app.name}</h3>
                <p className="text-xs text-gray-500 mt-1">{categoryLabels[app.category] || app.category}</p>
              </div>
              <div className="flex flex-col items-end gap-1 shrink-0">
                <span className="text-xs text-gray-400 bg-gray-100 dark:bg-gray-700 px-2 py-1 rounded">{formatSize(app.size_mb)}</span>
                {app.data_size_mb > 1 && (
                  <span className="text-[11px] text-gray-400">数据 {formatSize(app.data_size_mb)}</span>
                )}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {app.running && (
                <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-300">运行中</span>
              )}
              {!app.uninstallable && (
                <span className="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400">系统内置</span>
              )}
            </div>
            <div className="mt-4 flex gap-2">
              <button onClick={() => launchApp(app.path)} className="flex-1 px-3 py-1.5 bg-blue-600 text-white rounded text-sm hover:bg-blue-700">打开</button>
              <button onClick={() => cleanupAppData(app.path)} className="px-3 py-1.5 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 rounded text-sm hover:bg-gray-200">清理数据</button>
              <button
                onClick={() => openUninstall(app)}
                disabled={!app.uninstallable}
                className="px-3 py-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded text-sm disabled:opacity-40 disabled:cursor-not-allowed"
                title={app.uninstallable ? '卸载前可查看真实关联项' : '系统内置应用不允许卸载'}
              >
                卸载
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Uninstall Confirm Dialog with real associated items */}
      {showConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 rounded-xl p-6 max-w-xl w-full mx-4 max-h-[85vh] flex flex-col">
            <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">确认卸载「{showConfirm.name}」</h3>

            {inspecting && (
              <div className="py-10 text-center text-sm text-gray-500">正在检查关联数据…</div>
            )}

            {inspect && (
              <>
                <div className="flex gap-4 text-sm mb-3">
                  <span className="text-gray-500 dark:text-gray-400">应用本体 <b className="text-gray-800 dark:text-gray-200">{formatSize(inspect.app_size_mb)}</b></span>
                  <span className="text-gray-500 dark:text-gray-400">关联数据 <b className="text-gray-800 dark:text-gray-200">{formatSize(inspect.data_size_mb)}</b></span>
                  <span className="text-gray-500 dark:text-gray-400">共 {inspect.data_items.length} 项</span>
                </div>

                {inspect.notes.length > 0 && (
                  <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-3 mb-3 text-sm text-amber-700 dark:text-amber-300">
                    {inspect.notes.map((n, i) => <div key={i}>· {n}</div>)}
                  </div>
                )}

                <div className="overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-lg mb-4">
                  {inspect.data_items.length === 0 ? (
                    <div className="p-4 text-sm text-gray-400 text-center">未发现该应用的关联数据</div>
                  ) : inspect.data_items.map(item => (
                    <div key={item.path} className="flex items-center justify-between gap-3 px-3 py-2 border-b last:border-b-0 border-gray-100 dark:border-gray-700">
                      <div className="min-w-0">
                        <div className="text-sm text-gray-800 dark:text-gray-200 truncate">{item.name}</div>
                        <div className="text-[11px] text-gray-400 truncate" title={item.path}>{item.path}</div>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="text-xs text-gray-600 dark:text-gray-300">{formatSize(item.size_mb)}</div>
                        <div className="text-[11px] text-gray-400">{item.kind}</div>
                      </div>
                    </div>
                  ))}
                </div>

                <p className="text-xs text-green-600 dark:text-green-400 mb-4">
                  应用本体与以上关联项均移到废纸篓，程序坞图标与注册记录一并清理，可从废纸篓恢复。
                </p>
              </>
            )}

            <div className="flex gap-3 justify-end mt-auto">
              <button onClick={() => { setShowConfirm(null); setInspect(null); }} className="px-4 py-2 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg">取消</button>
              <button
                onClick={() => uninstallApp(showConfirm)}
                disabled={!inspect || inspect.running || !inspect.uninstallable}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                确认卸载
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
