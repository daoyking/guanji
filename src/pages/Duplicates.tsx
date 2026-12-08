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
      .then((c) => setScanDirs(c.scan_dirs))
      .catch(() => {});
  }, []);

  const keepIndex = (gi: number) => keepIndexes[gi] ?? 0;
  const redundantPaths = (group: FileEntry[], gi: number) =>
    group.filter((_, i) => i !== keepIndex(gi)).map((f) => f.path);

  const setKeep = (gi: number, fi: number, group: FileEntry[]) => {
    const oldKeep = group[keepIndex(gi)];
    const newKeep = group[fi];
    setKeepIndexes((prev) => ({ ...prev, [gi]: fi }));
    setSelected((prev) => {
      const next = new Set(prev);
      if (oldKeep) next.add(oldKeep.path);
      if (newKeep) next.delete(newKeep.path);
      return next;
    });
  };

  const toggle = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  const toggleGroup = (group: FileEntry[], gi: number) => {
    const redundant = redundantPaths(group, gi);
    const allSelected = redundant.every((p) => selected.has(p));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const p of redundant) { if (allSelected) next.delete(p); else next.add(p); }
      return next;
    });
  };

  const selectedFiles = groups.flat().filter((f) => selected.has(f.path));
  const selectedCount = selectedFiles.length;
  const selectedMb = selectedFiles.reduce((s, f) => s + (f.size_mb || 0), 0);
  const affectedGroups = groups.filter((g) => g.some((f) => selected.has(f.path)));
  const wastedMb = groups.reduce((s, g) => s + (g.length - 1) * (g[0]?.size_mb || 0), 0);
  const formatSize = (mb: number) => mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;

  const deleteSelected = async () => {
    const files = [...selectedFiles];
    const paths = files.map((f) => f.path);
    if (!paths.length) return;
    setConfirmOpen(false);
    setDeleting(true);
    setActionError('');
    try {
      const trashResult = await invoke<TrashResult>('trash_files', { paths });
      const moved = new Set(trashResult.moved);
      const freedMb = files.filter((f) => moved.has(f.path)).reduce((s, f) => s + (f.size_mb || 0), 0);
      setResult({ moved: trashResult.moved.length, failed: trashResult.failed, freedMb });
      await scan(mode, threshold, mode === 'dirs' ? scanDirs : undefined);
    } catch (e) {
      setActionError(String(e));
    } finally {
      setDeleting(false);
    }
  };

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
    <div className="flex min-h-0 flex-col gap-4 pb-24">
      <div>
        <h2 className="text-xl font-semibold text-[#3d3228]">重复文件清理</h2>
        <p className="mt-0.5 text-xs text-[#9a8a76]">
          基于文件内容哈希比对，同尺寸但内容不同的文件不会被误判。每组自动保留最像「原件」的一份，也可手动切换保留项。
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[#e8ddce] bg-white px-4 py-3">
        <span className="text-xs text-[#6b5c4b]">发现 <b className="text-[#3d3228]">{groups.length}</b> 组重复文件</span>
        <span className="text-xs text-[#6b5c4b]">可释放 <b className="text-orange-700">{formatSize(wastedMb)}</b></span>
        <span className="ml-auto text-xs text-[#6b5c4b]">
          扫描范围
          <select value={mode} onChange={(e) => { const m = e.target.value as 'all' | 'dirs'; setMode(m); scan(m, threshold); }} className="ml-2 rounded-md border border-[#e4d7c5] bg-white px-2 py-1 text-xs text-[#3d3228]">
            <option value="all">全盘（Spotlight）</option>
            <option value="dirs">指定目录</option>
          </select>
        </span>
        <span className="text-xs text-[#6b5c4b]">
          最小文件
          <select value={threshold} onChange={(e) => { const t = Number(e.target.value); setThreshold(t); scan(mode, t); }} className="ml-2 rounded-md border border-[#e4d7c5] bg-white px-2 py-1 text-xs text-[#3d3228]">
            {THRESHOLDS.map((t) => <option key={t} value={t}>{t} MB</option>)}
          </select>
        </span>
        <button onClick={() => scan(mode, threshold)} disabled={loading} className="rounded-lg bg-orange-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-orange-700 disabled:opacity-50">
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      {mode === 'dirs' && (
        <div className="rounded-xl border border-[#e8ddce] bg-white p-3">
          <div className="flex gap-2">
            <input value={dirInput} onChange={(e) => setDirInput(e.target.value)} placeholder="输入目录路径，如 /Users/jindy/Models" className="flex-1 rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228]" />
            <button onClick={() => { if (dirInput.trim()) { const next = [...scanDirs, dirInput.trim()]; setScanDirs(next); setDirInput(''); scan('dirs', threshold, next); } }} className="rounded-lg bg-orange-600 px-3 py-1.5 text-xs text-white">添加</button>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {scanDirs.map((d, i) => (
              <span key={d} className="inline-flex items-center gap-1 rounded bg-orange-50 px-2 py-1 text-[11px] text-orange-700">
                {shortPath(d)}
                <button onClick={() => { const next = scanDirs.filter((_, j) => j !== i); setScanDirs(next); scan('dirs', threshold, next); }} className="hover:text-red-500">×</button>
              </span>
            ))}
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-600">{error}</p>}

      {loading ? (
        <p className="py-16 text-center text-xs text-[#9a8a76]">正在扫描并比对文件内容...</p>
      ) : groups.length === 0 ? (
        <p className="py-16 text-center text-xs text-[#9a8a76]">{error ? '扫描失败，请调整范围或重试' : '未发现重复文件（可按「重新扫描」再试）'}</p>
      ) : (
        <div className="flex-1 space-y-3">
          {groups.map((group, gi) => (
            <div key={gi} className="rounded-xl border border-[#e8ddce] bg-white p-4">
              <div className="mb-2 flex items-center justify-between gap-3">
                <button onClick={() => toggleGroup(group, gi)} className="text-xs text-orange-700 hover:underline">
                  {redundantPaths(group, gi).every((p) => selected.has(p)) ? '取消全选本组' : '选中本组冗余'}
                </button>
                <span className="text-[11px] text-[#9a8a76]">
                  {group.length} 个相同文件 · 每个 {group[0].size_mb.toFixed(1)} MB · 可释放 {((group.length - 1) * group[0].size_mb).toFixed(1)} MB
                </span>
                <span className="max-w-[220px] truncate text-[11px] text-green-700" title={group[keepIndex(gi)]?.path}>
                  保留：{group[keepIndex(gi)]?.name}
                </span>
              </div>
              <div className="space-y-1">
                {group.map((f, fi) => (
                  <label key={f.path} className={`flex items-center gap-3 rounded-lg px-2 py-1.5 ${selected.has(f.path) ? 'bg-orange-50' : 'hover:bg-[#faf4ea]'}`}>
                    <input type="checkbox" checked={fi === keepIndex(gi) ? false : selected.has(f.path)} disabled={fi === keepIndex(gi)} onChange={() => toggle(f.path)} className="h-4 w-4 accent-orange-600" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-[#3d3228]">{f.name}</span>
                      <span className="block truncate text-[10px] text-[#9a8a76]" title={f.path}>{shortPath(f.path)}</span>
                    </span>
                    {fi === keepIndex(gi) ? (
                      <span className="shrink-0 rounded bg-green-100 px-2 py-0.5 text-[10px] text-green-700">保留</span>
                    ) : (
                      <button onClick={() => setKeep(gi, fi, group)} className="shrink-0 rounded border border-[#e4d7c5] px-2 py-0.5 text-[10px] text-[#6b5c4b] hover:border-orange-400 hover:text-orange-700" title="改为保留这一份，原保留项转为冗余">
                        设为保留
                      </button>
                    )}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 底部固定操作条 */}
      <div className="fixed bottom-0 left-44 right-0 z-20 flex items-center gap-4 border-t border-[#e8ddce] bg-[#fffdf9]/95 px-5 py-3 backdrop-blur">
        <span className="text-xs text-[#6b5c4b]">已选 <b className="text-[#3d3228]">{selectedCount}</b> 个冗余文件</span>
        <span className="text-xs text-[#6b5c4b]">预计释放 <b className="text-orange-700">{formatSize(selectedMb)}</b></span>
        <span className="ml-auto text-[11px] text-[#a08e7a]">每组至少保留一份 · 可从废纸篓恢复</span>
        <button onClick={() => setConfirmOpen(true)} disabled={selectedCount === 0 || deleting} className="rounded-lg bg-orange-600 px-5 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40">
          {deleting ? '清理中...' : '移到废纸篓'}
        </button>
      </div>

      {/* 自定义确认面板 */}
      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => setConfirmOpen(false)}>
          <div className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[#e8ddce] bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="min-h-0 flex-1 overflow-y-auto p-6 pb-4">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5 text-orange-600">
                    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-[#3d3228]">移到废纸篓</h3>
                  <p className="mt-1 text-xs text-[#9a8a76]">将清理 {selectedCount} 个冗余副本，涉及 {affectedGroups.length} 个重复组。</p>
                </div>
              </div>
              <div className="mt-5 grid grid-cols-3 gap-3">
                <div className="rounded-xl bg-[#faf4ea] p-3">
                  <p className="text-[11px] text-[#9a8a76]">冗余文件</p>
                  <p className="mt-1 text-xl font-semibold text-[#3d3228]">{selectedCount} <span className="text-[11px] font-normal text-[#a08e7a]">个</span></p>
                </div>
                <div className="rounded-xl bg-orange-50 p-3">
                  <p className="text-[11px] text-orange-700">预计释放</p>
                  <p className="mt-1 text-xl font-semibold text-orange-700">{formatSize(selectedMb)}</p>
                </div>
                <div className="rounded-xl bg-green-50 p-3">
                  <p className="text-[11px] text-green-700">保留原件</p>
                  <p className="mt-1 text-xl font-semibold text-green-700">{affectedGroups.length} <span className="text-[11px] font-normal text-green-600/70">份</span></p>
                </div>
              </div>
              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-xs font-semibold text-[#3d3228]">将清理的文件</p>
                  <span className="text-[10px] text-[#b0a08b]">按大小排列，最多展示 6 个</span>
                </div>
                <div className="overflow-hidden rounded-lg border border-[#efe5d7]">
                  {[...selectedFiles].sort((a, b) => b.size_mb - a.size_mb).slice(0, 6).map((f) => (
                    <div key={f.path} className="flex items-center gap-3 border-b border-[#f5efe6] px-3 py-2 last:border-b-0">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-[#3d3228]">{f.name}</span>
                        <span className="block truncate text-[10px] text-[#a08e7a]" title={f.path}>{shortPath(f.path)}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-[#6b5c4b]">{formatSize(f.size_mb)}</span>
                    </div>
                  ))}
                  {selectedFiles.length > 6 && <div className="bg-[#faf4ea] px-3 py-2 text-[10px] text-[#9a8a76]">还有 {selectedFiles.length - 6} 个文件未展示</div>}
                </div>
              </div>
            </div>
            <div className="shrink-0 px-6 pb-3">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] text-emerald-700">
                每组已保留一份原件，不会被删光。文件移到废纸篓后可随时恢复。
                {selectedCount >= 50 && <span className="mt-1 block text-amber-700">本次文件较多，建议先核对上方保留项与文件预览。</span>}
              </div>
            </div>
            <div className="flex shrink-0 justify-end gap-3 border-t border-[#f0e8dc] px-6 py-4">
              <button onClick={() => setConfirmOpen(false)} className="rounded-lg px-4 py-2 text-xs text-[#6b5c4b] hover:bg-[#faf4ea]">取消</button>
              <button onClick={() => void deleteSelected()} className="rounded-lg bg-orange-600 px-4 py-2 text-xs font-semibold text-white hover:bg-orange-700">确认移到废纸篓</button>
            </div>
          </div>
        </div>
      )}

      {result && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => setResult(null)}>
          <div className="w-full max-w-md rounded-2xl border border-[#e8ddce] bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-green-100 text-green-600">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5"><path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-[#3d3228]">清理完成</h3>
                <p className="mt-0.5 text-xs text-[#9a8a76]">已把 {result.moved} 个文件移到废纸篓，释放约 {formatSize(result.freedMb)}。</p>
              </div>
            </div>
            {result.failed.length > 0 && (
              <div className="mt-4 max-h-40 overflow-y-auto rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="mb-1 text-xs font-medium text-amber-700">{result.failed.length} 个文件未能清理：</p>
                {result.failed.slice(0, 10).map((f) => (
                  <p key={f.path} className="truncate text-[11px] text-amber-700" title={`${f.path}：${f.reason}`}>· {f.path.split('/').pop()}：{f.reason}</p>
                ))}
              </div>
            )}
            <div className="mt-5 flex justify-end">
              <button onClick={() => setResult(null)} className="rounded-lg bg-orange-600 px-4 py-2 text-xs text-white hover:bg-orange-700">完成</button>
            </div>
          </div>
        </div>
      )}

      {actionError && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => setActionError('')}>
          <div className="w-full max-w-md rounded-2xl border border-red-200 bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-red-700">清理失败</h3>
            <p className="mt-2 break-all text-xs text-[#6b5c4b]">{actionError}</p>
            <div className="mt-5 flex justify-end">
              <button onClick={() => setActionError('')} className="rounded-lg bg-[#6b5c4b] px-4 py-2 text-xs text-white">关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
