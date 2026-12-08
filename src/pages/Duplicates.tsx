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

  const selectedCount = selected.size;
  const selectedMb = groups.flat().filter(f => selected.has(f.path)).reduce((s, f) => s + (f.size_mb || 0), 0);
  const wastedMb = groups.reduce((s, g) => s + (g.length - 1) * (g[0]?.size_mb || 0), 0);

  const deleteSelected = async () => {
    const paths = [...selected];
    if (!paths.length) return;
    if (!confirm(`确定把选中的 ${paths.length} 个重复文件（约 ${selectedMb.toFixed(1)} MB）移到废纸篓吗？\n\n每组已自动保留一份，不会删光。文件可从废纸篓恢复。`)) return;
    setDeleting(true);
    try {
      const result = await invoke<TrashResult>('trash_files', { paths });
      const lines = [`已移到废纸篓：${result.moved.length} 个（约 ${selectedMb.toFixed(1)} MB）`];
      if (result.failed.length) {
        lines.push(`失败 ${result.failed.length} 个：\n${result.failed.map(f => `· ${f.path.split('/').pop()}：${f.reason}`).join('\n')}`);
      }
      alert(lines.join('\n\n'));
      await scan(mode, threshold, mode === 'dirs' ? scanDirs : undefined);
    } catch (e) {
      alert(`删除失败: ${e}`);
    } finally {
      setDeleting(false);
    }
  };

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
              onClick={deleteSelected}
              disabled={deleting}
              className="ml-auto px-4 py-1.5 bg-red-600 text-white rounded-lg text-sm hover:bg-red-700 disabled:opacity-50"
            >
              {deleting ? '清理中...' : `移到废纸篓（保留每组一份）`}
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
    </div>
  );
}
