import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import ItemInsight from '../components/ItemInsight';
import ConfirmDialog from '../components/ConfirmDialog';
import ResultDialog from '../components/ResultDialog';

interface FileScanConfig {
  scan_dirs: string[];
  ignore_dirs: string[];
}

interface TrashFailure {
  path: string;
  reason: string;
}

interface TrashResult {
  moved: string[];
  failed: TrashFailure[];
}

interface DeleteAdvice {
  path: string;
  level: 'safe' | 'caution' | 'keep';
  label: string;
  reason: string;
}

const adviceStyle: Record<string, string> = {
  safe: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  caution: 'bg-amber-50 text-amber-700 border-amber-200',
  keep: 'bg-[#f3f0ea] text-[#7d6c57] border-[#e4d7c5]',
};

export default function Files() {
  const [largeFiles, setLargeFiles] = useState<any[]>([]);
  const [adviceMap, setAdviceMap] = useState<Record<string, DeleteAdvice>>({});
  const [onlyRecommended, setOnlyRecommended] = useState(false);
  const [tempStats, setTempStats] = useState<{freed_bytes: number; cleaned_count: number} | null>(null);
  const [loading, setLoading] = useState(false);
  const [config, setConfig] = useState<FileScanConfig>({ scan_dirs: [], ignore_dirs: [] });
  const [configOpen, setConfigOpen] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [thresholdMb, setThresholdMb] = useState(100);
  const [scanMode, setScanMode] = useState<'spotlight' | 'dirs'>('spotlight');
  const [scanError, setScanError] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [result, setResult] = useState<{ title: string; message: string; tone: 'success' | 'error' | 'info'; failures?: { label: string; reason: string }[] } | null>(null);

  const loadConfig = async () => {
    try {
      const cfg = await invoke<FileScanConfig>('file_get_config');
      setConfig(cfg);
    } catch (e) {
      console.error('Failed to load file config:', e);
    }
  };

  const loadLargeFiles = async (mode = scanMode, threshold = thresholdMb) => {
    setLoading(true);
    setScanError('');
    try {
      const files = mode === 'spotlight'
        ? await invoke<any[]>('scan_all_large_files', { thresholdMb: threshold, limit: 200 })
        : await invoke<any[]>('list_large_files', { thresholdMb: threshold, limit: 200 });
      setLargeFiles(files);
      // 批量取删除建议：纯路径规则，无模型调用，一次请求覆盖整页
      try {
        const advice = await invoke<Record<string, DeleteAdvice>>('explain_delete_advice', {
          paths: files.map((f) => f.path),
        });
        setAdviceMap(advice);
      } catch (e) {
        console.error('Failed to load delete advice:', e);
        setAdviceMap({});
      }
      // 清掉已不存在文件的选中态
      const valid = new Set(files.map((f) => f.path));
      setSelected((prev) => new Set([...prev].filter((p) => valid.has(p))));
    } catch (e) {
      const msg = String(e);
      setScanError(msg);
      console.error('Failed to load large files:', e);
    } finally {
      setLoading(false);
    }
  };

  const saveScanDirs = async (dirs: string[]) => {
    setSaving(true);
    try {
      await invoke('file_set_scan_dirs', { dirs });
      setConfig(prev => ({ ...prev, scan_dirs: dirs }));
      await loadLargeFiles('dirs');
    } catch (e) {
      setResult({ title: '保存失败', message: `扫描目录保存失败: ${String(e)}`, tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const saveIgnoreDirs = async (dirs: string[]) => {
    setSaving(true);
    try {
      await invoke('file_set_ignore_dirs', { dirs });
      setConfig(prev => ({ ...prev, ignore_dirs: dirs }));
      await loadLargeFiles();
    } catch (e) {
      setResult({ title: '保存失败', message: `忽略目录保存失败: ${String(e)}`, tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const addScanDir = async () => {
    const selected = await open({ directory: true, multiple: false, title: '选择要扫描的文件夹' });
    if (!selected || typeof selected !== 'string') return;
    if (config.scan_dirs.includes(selected)) return;
    await saveScanDirs([...config.scan_dirs, selected]);
  };

  const removeScanDir = async (dir: string) => {
    await saveScanDirs(config.scan_dirs.filter(d => d !== dir));
  };

  const addIgnoreDir = async () => {
    const selected = await open({ directory: true, multiple: false, title: '选择要忽略的文件夹' });
    if (!selected || typeof selected !== 'string') return;
    if (config.ignore_dirs.includes(selected)) return;
    await saveIgnoreDirs([...config.ignore_dirs, selected]);
  };

  const addIgnoreName = async () => {
    const name = nameInput.trim().replace(/^[/\\]+|[/\\]+$/g, '');
    if (!name) return;
    if (name.includes('/') || name.includes('\\')) {
      setResult({ title: '格式提示', message: '这里只填文件夹名称（不含路径）。要忽略具体路径请用「选择文件夹」。', tone: 'info' });
      return;
    }
    if (config.ignore_dirs.includes(name)) {
      setNameInput('');
      return;
    }
    await saveIgnoreDirs([...config.ignore_dirs, name]);
    setNameInput('');
  };

  const removeIgnoreDir = async (dir: string) => {
    await saveIgnoreDirs(config.ignore_dirs.filter(d => d !== dir));
  };

  const handleCleanTemp = async () => {
    try {
      const result = await invoke<{freed_bytes: number; cleaned_count: number; message?: string}>('clean_temp_files');
      setTempStats(result);
      setResult({ title: '清理完成', message: result?.message || `已清理 ${result.cleaned_count} 项`, tone: 'success' });
      await loadLargeFiles();
    } catch (e) {
      setResult({ title: '清理失败', message: String(e), tone: 'error' });
    }
  };

  const toggleSelect = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  const visibleFiles = onlyRecommended
    ? largeFiles.filter((f) => adviceMap[f.path]?.level === 'safe')
    : largeFiles;
  const recommendedCount = largeFiles.filter((f) => adviceMap[f.path]?.level === 'safe').length;

  const toggleAll = () => {
    const allSelected = visibleFiles.length > 0 && visibleFiles.every((f) => selected.has(f.path));
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        visibleFiles.forEach((f) => next.delete(f.path));
      } else {
        visibleFiles.forEach((f) => next.add(f.path));
      }
      return next;
    });
  };

  const selectedMb = largeFiles
    .filter((f) => selected.has(f.path))
    .reduce((sum, f) => sum + (f.size_mb || 0), 0);

  const deleteSelected = () => {
    if (!selected.size) return;
    setDeleteConfirm(true);
  };

  const confirmDelete = async () => {
    const paths = [...selected];
    setDeleteConfirm(false);
    setDeleting(true);
    try {
      const res = await invoke<TrashResult>('trash_files', { paths });
      setResult({
        title: res.failed.length ? '部分文件未能移动' : '已移到废纸篓',
        message: `成功 ${res.moved.length} 个${res.failed.length ? `，失败 ${res.failed.length} 个` : ''}。`,
        tone: res.failed.length ? 'error' : 'success',
        failures: res.failed.map((f) => ({ label: f.path.split('/').pop() ?? f.path, reason: f.reason })),
      });
      setSelected(new Set());
      await loadLargeFiles();
    } catch (e) {
      setResult({ title: '删除失败', message: String(e), tone: 'error' });
    } finally {
      setDeleting(false);
    }
  };

  useEffect(() => {
    loadConfig();
    loadLargeFiles('spotlight', 100);
  }, []);

  const changeMode = (mode: 'spotlight' | 'dirs') => {
    setScanMode(mode);
    loadLargeFiles(mode, thresholdMb);
  };

  const changeThreshold = (value: number) => {
    setThresholdMb(value);
    loadLargeFiles(scanMode, value);
  };

  const ruleKind = (rule: string) => (rule.includes('/') || rule.startsWith('~') ? '路径' : '名称');

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">文件</h2>
        <button
          onClick={() => setConfigOpen(!configOpen)}
          className="px-4 py-2 text-sm bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors"
        >
          {configOpen ? '收起设置' : '⚙ 扫描与忽略设置'}
        </button>
      </div>

      {configOpen && (
        <div className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow space-y-6">
          <p className="text-sm text-gray-500 dark:text-gray-400">
            「忽略的文件夹」对全盘扫描和指定目录扫描都生效。「扫描目录」仅在下方切换到「指定目录」模式时使用；
            全盘扫描基于 Spotlight 索引，无需配置扫描目录。
          </p>

          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-medium text-gray-900 dark:text-white">
                扫描目录 <span className="text-sm font-normal text-gray-400">({config.scan_dirs.length})</span>
              </h3>
              <button
                onClick={addScanDir}
                disabled={saving}
                className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                + 选择文件夹
              </button>
            </div>
            {config.scan_dirs.length === 0 ? (
              <p className="text-sm text-gray-400 py-2">未配置，使用默认目录</p>
            ) : (
              <div className="space-y-2">
                {config.scan_dirs.map((dir) => (
                  <div key={dir} className="flex items-center gap-2 p-2.5 bg-gray-50 dark:bg-gray-700 rounded-lg">
                    <span className="text-blue-500 text-xs">📁</span>
                    <span className="flex-1 text-sm text-gray-700 dark:text-gray-200 truncate" title={dir}>{dir}</span>
                    <button
                      onClick={() => removeScanDir(dir)}
                      disabled={saving}
                      className="px-2 py-0.5 text-xs text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded disabled:opacity-50"
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-gray-200 dark:border-gray-700 pt-6">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-medium text-gray-900 dark:text-white">
                忽略的文件夹 <span className="text-sm font-normal text-gray-400">({config.ignore_dirs.length})</span>
              </h3>
              <button
                onClick={addIgnoreDir}
                disabled={saving}
                className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                + 选择文件夹
              </button>
            </div>
            <div className="flex gap-2 mb-3">
              <input
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addIgnoreName(); }}
                placeholder="输入文件夹名称，如 node_modules（任意层级都忽略）"
                className="flex-1 px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <button
                onClick={addIgnoreName}
                disabled={saving || !nameInput.trim()}
                className="px-4 py-2 text-sm bg-gray-600 text-white rounded-lg hover:bg-gray-700 disabled:opacity-50 transition-colors"
              >
                添加名称
              </button>
            </div>
            {config.ignore_dirs.length === 0 ? (
              <p className="text-sm text-gray-400 py-2">未配置忽略规则</p>
            ) : (
              <div className="space-y-2">
                {config.ignore_dirs.map((dir) => (
                  <div key={dir} className="flex items-center gap-2 p-2.5 bg-gray-50 dark:bg-gray-700 rounded-lg">
                    <span className="px-1.5 py-0.5 text-[10px] bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-300 rounded">
                      {ruleKind(dir)}
                    </span>
                    <span className="flex-1 text-sm text-gray-700 dark:text-gray-200 truncate" title={dir}>{dir}</span>
                    <button
                      onClick={() => removeIgnoreDir(dir)}
                      disabled={saving}
                      className="px-2 py-0.5 text-xs text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded disabled:opacity-50"
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-3 text-xs text-gray-400">
              提示：「名称」规则会忽略任意层级下同名的文件夹（如所有 node_modules）；「路径」规则只忽略指定文件夹本身及其子目录。
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <StatBox title="临时文件" value={tempStats ? `${(tempStats.freed_bytes / 1_000_000).toFixed(1)} MB` : '--'} description={`${tempStats?.cleaned_count || 0} 个文件已清理`} />
        <StatBox title={`大文件 (>${thresholdMb}MB)`} value={largeFiles.length.toString()} description={scanMode === 'spotlight' ? '全盘扫描' : '仅扫描目录'} />
        <StatBox title="建议删除" value={recommendedCount.toString()} description="基于路径规则，可一键筛选" highlight />
      </div>

      <div id="files-clean" className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-3">清理临时文件</h3>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">清除系统缓存、日志和临时文件</p>
        <button
          onClick={handleCleanTemp}
          disabled={loading}
          className="rounded-lg bg-orange-600 px-6 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40"
        >
          {loading ? '清理中...' : '立即清理'}
        </button>
      </div>

      <div id="files-scan" className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <h3 className="text-lg font-medium text-gray-900 dark:text-white">
            大文件列表
            {largeFiles.length > 0 && (
              <span className="ml-2 text-sm font-normal text-gray-400">已选 {selected.size} / {largeFiles.length}</span>
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={() => setOnlyRecommended((v) => !v)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                onlyRecommended
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                  : 'border-[#e4d7c5] bg-white text-[#6b5c4b] hover:bg-[#faf4ea]'
              }`}
            >
              只看建议删除 ({recommendedCount})
            </button>
            {visibleFiles.length > 0 && (
              <button onClick={() => toggleAll()} className="text-xs text-orange-700 hover:underline">
                {visibleFiles.every((f) => selected.has(f.path)) ? '取消全选' : '全选'}
              </button>
            )}
            <button onClick={() => loadLargeFiles()} className="text-xs text-orange-700 hover:underline">刷新</button>
          </div>
        </div>

        {/* 扫描控制条 */}
        <div className="flex items-center flex-wrap gap-3 mb-3 p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
          <div className="flex items-center gap-1">
            {(['spotlight', 'dirs'] as const).map((m) => (
              <button
                key={m}
                onClick={() => changeMode(m)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${scanMode === m ? 'bg-orange-600 text-white' : 'border border-[#e4d7c5] bg-white text-[#6b5c4b] hover:bg-[#faf4ea]'}`}
              >
                {m === 'spotlight' ? '全盘扫描' : '指定目录'}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            大小超过
            <select
              value={thresholdMb}
              onChange={(e) => changeThreshold(Number(e.target.value))}
              className="px-2 py-1 text-sm border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              {[50, 100, 500, 1000, 5000].map((v) => <option key={v} value={v}>{v >= 1000 ? `${v / 1000} GB` : `${v} MB`}</option>)}
            </select>
          </label>
          <span className="text-xs text-gray-400 dark:text-gray-500">
            {scanMode === 'spotlight' ? '基于系统 Spotlight 索引，秒级覆盖全盘（含模型 / 归档 / 下载）' : '仅扫描下方「扫描目录」中配置的文件夹（递归 3 层）'}
          </span>
        </div>

        {scanError && (
          <div className="mb-3 p-3 text-sm bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-300">
            扫描失败：{scanError}
            {scanMode === 'spotlight' && <span className="block mt-1 text-xs">可切换到「指定目录」模式重试。</span>}
          </div>
        )}
        {loading ? (
          <p className="text-sm text-center py-8 text-[#9a8a76]">扫描中...</p>
        ) : largeFiles.length === 0 ? (
          <p className="text-sm text-center py-8 text-[#9a8a76]">
            {scanError ? '暂无结果' : '未发现大文件'}
          </p>
        ) : visibleFiles.length === 0 ? (
          <p className="text-sm text-center py-8 text-[#9a8a76]">
            当前没有「建议删除」的大文件，关闭筛选可查看全部 {largeFiles.length} 项
          </p>
        ) : (
          <>
            <div className="space-y-2">
              {largeFiles
                .filter((file) => !onlyRecommended || adviceMap[file.path]?.level === 'safe')
                .map((file, idx) => {
                  const advice = adviceMap[file.path];
                  return (
                    <div key={idx} className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 ${selected.has(file.path) ? 'border-orange-200 bg-orange-50/60' : 'border-[#f0e9df] bg-white'}`}>
                      <input
                        type="checkbox"
                        checked={selected.has(file.path)}
                        onChange={() => toggleSelect(file.path)}
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-orange-600"
                        title="选择此文件"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-xs font-medium text-[#3d3228]">{file.name}</span>
                          {advice && (
                            <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${adviceStyle[advice.level]}`}>
                              {advice.label}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-[#9a8a76]" title={file.path}>{file.path}</p>
                        {advice && (
                          <p className="mt-1 text-[11px] leading-relaxed text-[#6b5c4b]">
                            <span className="mr-1 text-[#a08e7a]">判断依据：</span>{advice.reason}
                          </p>
                        )}
                        <div className="mt-1">
                          <ItemInsight kind="file" id={file.path} label={file.name} compact />
                        </div>
                      </div>
                      <div className="shrink-0 text-right">
                        <span className="block rounded-full bg-[#fff4df] px-3 py-1 text-xs font-semibold text-[#a56a17]">
                          {file.size_mb.toFixed(1)} MB
                        </span>
                      </div>
                    </div>
                  );
                })}
            </div>
            {selected.size > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#efe5d7] pt-4">
                <p className="text-xs text-[#6b5c4b]">
                  已选 <b className="text-[#3d3228]">{selected.size}</b> 个文件，约 <b className="text-orange-700">{selectedMb.toFixed(1)} MB</b>
                </p>
                <button
                  onClick={deleteSelected}
                  disabled={deleting}
                  className="rounded-lg bg-orange-600 px-5 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40"
                >
                  {deleting ? '处理中...' : `移到废纸篓 (${selected.size})`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

    <ConfirmDialog
      open={deleteConfirm}
      title="移到废纸篓确认"
      description={`将选中的 ${selected.size} 个文件（约 ${selectedMb.toFixed(1)} MB）移到废纸篓。`}
      stats={[
        { label: '文件数', value: `${selected.size} 个` },
        { label: '占用空间', value: `${selectedMb.toFixed(1)} MB`, tone: 'warn' },
      ]}
      notice="文件可从废纸篓恢复，不会永久删除。系统关键目录中的文件可能移动失败，会逐条列出。"
      details={{
        title: '本次移动的文件',
        items: [...selected].slice(0, 6).map((path) => ({ label: path.split('/').pop() ?? path, sub: path })),
        empty: '未选择文件',
      }}
      confirmLabel="移到废纸篓"
      tone="danger"
      busy={deleting}
      onConfirm={confirmDelete}
      onCancel={() => setDeleteConfirm(false)}
    />
    <ResultDialog
      open={result !== null}
      title={result?.title ?? ''}
      message={result?.message ?? ''}
      tone={result?.tone}
      failures={result?.failures}
      onClose={() => setResult(null)}
    />
    </div>
  );
}

function StatBox({ title, value, description, highlight = false }: { title: string; value: string; description: string; highlight?: boolean }) {
  return (
    <div className="rounded-xl border border-[#e8ddce] bg-white p-6 card-shadow">
      <p className="text-sm text-[#8b7b68]">{title}</p>
      <p className={`mt-1 text-3xl font-bold ${highlight ? 'text-emerald-700' : 'text-[#3d3228]'}`}>{value}</p>
      <p className="mt-1 text-xs text-[#a08e7a]">{description}</p>
    </div>
  );
}
