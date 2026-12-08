import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface FileEntry {
  path: string;
  name: string;
  size_mb: number;
  modified: string;
}

interface TrashFailure { path: string; reason: string }
interface TrashResult { moved: string[]; failed: TrashFailure[] }

const THRESHOLDS = [1, 10, 50, 100, 500];

export default function Duplicates() {
  const [groups, setGroups] = useState<FileEntry[][]>([]);
  const [mode, setMode] = useState<'all' | 'dirs'>('all');
  const [threshold, setThreshold] = useState(10);
  const [scanDirs, setScanDirs] = useState<string[]>([]);
  const [dirInput, setDirInput] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [keepIndexes, setKeepIndexes] = useState<Record<number, number>>({});
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [result, setResult] = useState<{ moved: number; failed: TrashFailure[]; freedMb: number } | null>(null);
  const [actionError, setActionError] = useState('');

  const scan = useCallback(async (nextMode: 'all' | 'dirs', nextThreshold: number, dirs?: string[]) => {
    setLoading(true);
    setError('');
    setSelected(new Set());
    setKeepIndexes({});
    try {
      let result: FileEntry[][];
      if (nextMode === 'all') {
        result = await invoke<FileEntry[][]>('find_duplicates_all', { thresholdMb: nextThreshold, limit: 30 });
      } else {
        const paths = dirs && dirs.length ? dirs : scanDirs;
        if (!paths.length) { setError('请先添加至少一个扫描目录'); setGroups([]); return; }
        setScanDirs(paths);
        result = await invoke<FileEntry[][]>('find_duplicates', { paths });
      }
      setGroups(result);
      // 后端已把每组「最该保留」的一份排到首位；其余默认预选为冗余。
      const preselected = new Set<string>();
      for (const group of result) for (const f of group.slice(1)) preselected.add(f.path);
      setSelected(preselected);
    } catch (e) {
      setError(String(e));
      setGroups([]);
    } finally {
      setLoading(false);
    }
  }, [scanDirs]);

  useEffect(() => {
    scan('all', 10);
    invoke<{ scan_dirs: string[] }>('file_get_config')
      .then(c => setScanDirs(c.scan_dirs))
      .catch(() => {});
  }, []);

  const keepIndex = (gi: number) => keepIndexes[gi] ?? 0;
  const redundantPaths = (group: FileEntry[], gi: number) =>
    group.filter((_, i) => i !== keepIndex(gi)).map(f => f.path);

  /// 切换某组的保留项：旧保留项变为冗余（选中），新保留项取消选中。
  const setKeep = (gi: number, fi: number, group: FileEntry[]) => {
    const oldKeep = group[keepIndex(gi)];
    const newKeep = group[fi];
    setKeepIndexes(prev => ({ ...prev, [gi]: fi }));
    setSelected(prev => {
      const next = new Set(prev);
      if (oldKeep) next.add(oldKeep.path);
      if (newKeep) next.delete(newKeep.path);
      return next;
    });
  };

  const toggle = (path: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  const toggleGroup = (group: FileEntry[], gi: number) => {
    const redundant = redundantPaths(group, gi);
    const allSelected = redundant.every(p => selected.has(p));
    setSelected(prev => {
      const next = new Set(prev);
      for (const p of redundant) { if (allSelected) next.delete(p); else next.add(p); }
      return next;
    });
  };

  const selectedFiles = groups.flat().filter(f => selected.has(f.path));
  const selectedCount = selectedFiles.length;
  const selectedMb = selectedFiles.reduce((s, f) => s + (f.size_mb || 0), 0);
  const affectedGroups = groups.filter(g => g.some(f => selected.has(f.path)));
  const wastedMb = groups.reduce((s, g) => s + (g.length - 1) * (g[0]?.size_mb || 0), 0);
  const formatSize = (mb: number) => mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;

  const deleteSelected = async () => {
    const files = [...selectedFiles];
    const paths = files.map(f => f.path);
    if (!paths.length) return;
    setConfirmOpen(false);
    setDeleting(true);
    setActionError('');
    try {
      const trashResult = await invoke<TrashResult>('trash_files', { paths });
      const moved = new Set(trashResult.moved);
      const freedMb = files.filter(f => moved.has(f.path)).reduce((s, f) => s + (f.size_mb || 0), 0);
      setResult({ moved: trashResult.moved.length, failed: trashResult.failed, freedMb });
      await scan(mode, threshold, mode === 'dirs' ? scanDirs : undefined);
    } catch (e) {
      setActionError(String(e));
    } finally {
      setDeleting(false);
    }
  };

  // 弹窗支持 Esc 关闭
  useEffect(() => {
    if (!confirmOpen && !result && !actionError) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setConfirmOpen(false); setResult(null); setActionError(''); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmOpen, result, actionError]);

  const shortPath = (path: string) => {
    const home = '/Users/jindy/';
    return path.startsWith(home) ? '~/' + path.slice(home.length) : path;
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">重复文件</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          基于文件内容哈希比对，同尺寸但内容不同的文件不会被误判。每组自动保留最像「原件」的一份（正式目录、文件名干净、修改更新），也可手动切换保留项；其余可一键移到废纸篓。
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-gray-800 rounded-xl p-4 card-shadow">
          <p className="text-sm text-gray-500 dark:text-gray-400">重复组</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{groups.length}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-xl p-4 card-shadow">
          <p className="text-sm text-gray-500 dark:text-gray-400">可释放空间</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{wastedMb.toFixed(0)} MB</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-xl p-4 card-shadow">
          <p className="text-sm text-gray-500 dark:text-gray-400">已选冗余文件</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{selectedCount}</p>
        </div>
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <div className="flex flex-wrap items-center gap-4 mb-4">
          <div className="flex items-center gap-2">
            <span className="text-sm text-gray-600 dark:text-gray-300">扫描范围</span>
            <select
              value={mode}
              onChange={e => { const m = e.target.value as 'all' | 'dirs'; setMode(m); scan(m, threshold); }}
              className="px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
            >
              <option value="all">全盘（Spotlight，秒级）</option>
              <option value="dirs">指定目录</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-gray-600 dark:text-gray-300">最小文件</span>
            <select
              value={threshold}
              onChange={e => { const t = Number(e.target.value); setThreshold(t); scan(mode, t); }}
              className="px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
            >
              {THRESHOLDS.map(t => <option key={t} value={t}>{t} MB</option>)}
            </select>
          </div>
          <button
            onClick={() => scan(mode, threshold)}
            disabled={loading}
            className="ml-auto px-4 py-1.5 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? '扫描中（内容比对需要一点时间）...' : '重新扫描'}
          </button>
        </div>

        {mode === 'dirs' && (
          <div className="mb-4 p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
            <div className="flex gap-2">
              <input
                value={dirInput}
                onChange={e => setDirInput(e.target.value)}
                placeholder="输入目录路径，如 /Users/jindy/Models"
                className="flex-1 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
              />
              <button
                onClick={() => { if (dirInput.trim()) { const next = [...scanDirs, dirInput.trim()]; setScanDirs(next); setDirInput(''); scan('dirs', threshold, next); } }}
                className="px-3 py-1.5 bg-gray-600 text-white rounded-lg text-sm"
              >添加</button>
            </div>
            <div className="flex flex-wrap gap-2 mt-2">
              {scanDirs.map((d, i) => (
                <span key={d} className="inline-flex items-center gap-1 px-2 py-1 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded text-xs">
                  {shortPath(d)}
                  <button onClick={() => { const next = scanDirs.filter((_, j) => j !== i); setScanDirs(next); scan('dirs', threshold, next); }} className="hover:text-red-500">×</button>
                </span>
              ))}
            </div>
          </div>
        )}

        {error && <p className="mb-4 text-sm text-red-600 dark:text-red-400">{error}</p>}

        {selectedCount > 0 && (
          <div className="mb-4 flex items-center gap-4 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
            <span className="text-sm text-blue-800 dark:text-blue-200">
              已选 {selectedCount} 个冗余文件，约 {selectedMb.toFixed(1)} MB
            </span>
            <button
              onClick={() => setConfirmOpen(true)}
              disabled={deleting}
              className="ml-auto px-4 py-1.5 bg-red-600 text-white rounded-lg text-sm hover:bg-red-700 disabled:opacity-50"
            >
              {deleting ? '清理中...' : '移到废纸篓'}
            </button>
          </div>
        )}

        {loading ? (
          <p className="text-gray-500 text-sm text-center py-8">正在扫描并比对文件内容...</p>
        ) : groups.length === 0 ? (
          <p className="text-gray-500 text-sm text-center py-8">
            {error ? '扫描失败，请调整范围或重试' : '未发现重复文件（可按「重新扫描」再试）'}
          </p>
        ) : (
          <div className="space-y-4">
            {groups.map((group, gi) => (
              <div key={gi} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => toggleGroup(group, gi)}
                      className="text-sm text-blue-600 hover:text-blue-700"
                    >
                      {redundantPaths(group, gi).every(p => selected.has(p)) ? '取消全选本组' : '选中本组冗余'}
                    </button>
                    <span className="text-sm text-gray-600 dark:text-gray-300">
                      {group.length} 个相同文件 · 每个 {group[0].size_mb.toFixed(1)} MB · 可释放 {((group.length - 1) * group[0].size_mb).toFixed(1)} MB
                    </span>
                  </div>
                  <span className="text-xs text-green-600 dark:text-green-400 truncate max-w-[200px]" title={group[keepIndex(gi)]?.path}>
                    保留：{group[keepIndex(gi)]?.name}
                  </span>
                </div>
                <div className="space-y-2">
                  {group.map((f, fi) => (
                    <label
                      key={f.path}
                      className={`flex items-center gap-3 p-2 rounded-lg cursor-pointer ${
                        selected.has(f.path) ? 'bg-red-50 dark:bg-red-900/20' : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={fi === keepIndex(gi) ? false : selected.has(f.path)}
                        disabled={fi === keepIndex(gi)}
                        onChange={() => toggle(f.path)}
                        className="w-4 h-4"
                      />
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm text-gray-900 dark:text-white truncate">{f.name}</span>
                        <span className="block text-xs text-gray-500 dark:text-gray-400 truncate" title={f.path}>{shortPath(f.path)}</span>
                      </span>
                      {fi === keepIndex(gi) ? (
                        <span className="text-xs px-2 py-0.5 bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300 rounded shrink-0">保留</span>
                      ) : (
                        <button
                          onClick={() => setKeep(gi, fi, group)}
                          className="text-xs px-2 py-0.5 border border-gray-300 dark:border-gray-600 text-gray-500 dark:text-gray-400 rounded hover:border-green-500 hover:text-green-600 shrink-0"
                          title="改为保留这一份，原保留项转为冗余"
                        >设为保留</button>
                      )}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 自定义确认面板：替代浏览器原生 confirm，保持暗色主题一致 */}
      {confirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={() => setConfirmOpen(false)}
        >
          <div
            className="w-full max-w-lg max-h-[88vh] flex flex-col overflow-hidden rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="p-6 pb-4 overflow-y-auto flex-1 min-h-0">
              <div className="flex items-start gap-3">
                <div className="flex items-center justify-center w-10 h-10 shrink-0 rounded-full bg-red-100 dark:bg-red-900/30">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="w-5 h-5 text-red-600 dark:text-red-400">
                    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-white">移到废纸篓</h3>
                  <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    将清理 {selectedCount} 个冗余副本，涉及 {affectedGroups.length} 个重复组。
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3 mt-5">
                <div className="rounded-xl bg-gray-50 dark:bg-gray-700/50 p-3">
                  <p className="text-xs text-gray-500 dark:text-gray-400">冗余文件</p>
                  <p className="mt-1 text-xl font-semibold text-gray-900 dark:text-white">{selectedCount} <span className="text-xs font-normal text-gray-500">个</span></p>
                </div>
                <div className="rounded-xl bg-red-50 dark:bg-red-900/20 p-3">
                  <p className="text-xs text-red-600 dark:text-red-400">预计释放</p>
                  <p className="mt-1 text-xl font-semibold text-red-700 dark:text-red-300">{formatSize(selectedMb)}</p>
                </div>
                <div className="rounded-xl bg-green-50 dark:bg-green-900/20 p-3">
                  <p className="text-xs text-green-700 dark:text-green-400">保留原件</p>
                  <p className="mt-1 text-xl font-semibold text-green-700 dark:text-green-300">{affectedGroups.length} <span className="text-xs font-normal text-green-600/70">份</span></p>
                </div>
              </div>

              <div className="mt-5">
                <div className="flex items-center justify-between mb-2">
                  <p className="text-sm font-medium text-gray-800 dark:text-gray-200">将清理的文件</p>
                  <span className="text-xs text-gray-400">按大小排列，最多展示 6 个</span>
                </div>
                <div className="rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
                  {[...selectedFiles].sort((a, b) => b.size_mb - a.size_mb).slice(0, 6).map(f => (
                    <div key={f.path} className="flex items-center gap-3 px-3 py-2 border-b last:border-b-0 border-gray-100 dark:border-gray-700/70">
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm text-gray-800 dark:text-gray-200 truncate">{f.name}</span>
                        <span className="block text-[11px] text-gray-400 truncate" title={f.path}>{shortPath(f.path)}</span>
                      </span>
                      <span className="shrink-0 text-xs text-gray-600 dark:text-gray-300">{formatSize(f.size_mb)}</span>
                    </div>
                  ))}
                  {selectedFiles.length > 6 && (
                    <div className="px-3 py-2 text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-700/30">
                      还有 {selectedFiles.length - 6} 个文件未展示
                    </div>
                  )}
                </div>
              </div>

            </div>

            <div className="px-6 pb-3 shrink-0">
              <div className="rounded-lg bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/60 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                每组已保留一份原件，不会被删光。文件移到废纸篓后可随时恢复。
                {selectedCount >= 50 && <span className="block mt-1 text-amber-700 dark:text-amber-300">本次文件较多，建议先核对上方保留项与文件预览。</span>}
              </div>
            </div>

            <div className="flex justify-end gap-3 px-6 py-4 border-t border-gray-100 dark:border-gray-700 shrink-0">
              <button onClick={() => setConfirmOpen(false)} className="px-4 py-2 rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700">取消</button>
              <button onClick={deleteSelected} className="px-4 py-2 rounded-lg bg-red-600 text-white hover:bg-red-700">确认移到废纸篓</button>
            </div>
          </div>
        </div>
      )}

      {/* 清理结果反馈：替代原生 alert */}
      {result && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={() => setResult(null)}>
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-2xl p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-9 h-9 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-5 h-5"><path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </div>
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">清理完成</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">已把 {result.moved} 个文件移到废纸篓，释放约 {formatSize(result.freedMb)}。</p>
              </div>
            </div>
            {result.failed.length > 0 && (
              <div className="mt-4 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/60 p-3 max-h-40 overflow-y-auto">
                <p className="text-sm font-medium text-amber-700 dark:text-amber-300 mb-1">{result.failed.length} 个文件未能清理：</p>
                {result.failed.slice(0, 10).map(f => (
                  <p key={f.path} className="text-xs text-amber-700 dark:text-amber-300 truncate" title={`${f.path}：${f.reason}`}>· {f.path.split('/').pop()}：{f.reason}</p>
                ))}
                {result.failed.length > 10 && <p className="text-xs text-amber-600 mt-1">还有 {result.failed.length - 10} 个未展示</p>}
              </div>
            )}
            <div className="mt-5 flex justify-end">
              <button onClick={() => setResult(null)} className="px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700">完成</button>
            </div>
          </div>
        </div>
      )}

      {actionError && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={() => setActionError('')}>
          <div className="w-full max-w-md rounded-2xl border border-red-200 dark:border-red-800 bg-white dark:bg-gray-800 shadow-2xl p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-lg font-semibold text-red-700 dark:text-red-400">清理失败</h3>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-300 break-all">{actionError}</p>
            <div className="mt-5 flex justify-end">
              <button onClick={() => setActionError('')} className="px-4 py-2 rounded-lg bg-gray-600 text-white hover:bg-gray-700">关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
