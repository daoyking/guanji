import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ItemInsight from '../components/ItemInsight';

interface CleanItem {
  id: string;
  name: string;
  category: string;
  risk: string;
  description: string;
  auto_clean?: boolean;
  path: string;
  matched_paths: string[];
  size_bytes: number;
  exists: boolean;
}

interface CustomItem {
  path: string;
  name: string;
  size_bytes: number;
  age_days: number;
}

interface TrashResult {
  moved: string[];
  failed: { path: string; reason: string }[];
}

interface CleanResult {
  freed_bytes: number;
  cleaned_count: number;
  selected: string[];
  fails: string[];
  message: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  system: '系统缓存',
  browser: '浏览器',
  developer: '开发工具',
  container: '容器工具',
  ai: 'AI 工具',
  app: '应用缓存',
};

const RISK_META: Record<string, { label: string; cls: string }> = {
  safe: {
    label: '安全',
    cls: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300',
  },
  caution: {
    label: '谨慎',
    cls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  },
  high: {
    label: '高风险',
    cls: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300',
  },
};

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

export default function DeepClean() {
  const [items, setItems] = useState<CleanItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [result, setResult] = useState<CleanResult | null>(null);
  const [error, setError] = useState('');
  const [category, setCategory] = useState('all');
  const [expanded, setExpanded] = useState<string | null>(null);

  // 自定义扫描（独立面板，清理复用 trash_files，不引入新命令）
  const [customOpen, setCustomOpen] = useState(false);
  const [customRoot, setCustomRoot] = useState('~/Library/Caches');
  const [customKeyword, setCustomKeyword] = useState('');
  const [customMinMb, setCustomMinMb] = useState('100');
  const [customAge, setCustomAge] = useState('7');
  const [customItems, setCustomItems] = useState<CustomItem[]>([]);
  const [customSelected, setCustomSelected] = useState<Set<string>>(new Set());
  const [customLoading, setCustomLoading] = useState(false);
  const [customError, setCustomError] = useState('');
  const [customResult, setCustomResult] = useState('');

  /// 智能建议：只默认勾选明确标记为可自动清理的低风险缓存，
  /// 浏览器缓存等虽标 safe 但可能承载登录态/离线数据的规则不盲选。
  const smartIds = (data: CleanItem[]) => {
    const auto = data.filter((i) => i.exists && i.auto_clean);
    const source = auto.length ? auto : data.filter((i) => i.exists && i.risk === 'safe');
    return new Set(source.map((i) => i.id));
  };

  const scan = useCallback(async () => {
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const data = await invoke<CleanItem[]>('scan_clean_items');
      // 按实测占用降序：最大的可清理项排在最前，智能建议也按同一顺序呈现
      const sorted = [...data].sort((a, b) => b.size_bytes - a.size_bytes);
      setItems(sorted);
      setSelected(smartIds(sorted));
    } catch (e) {
      setError(String(e));
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void scan();
  }, [scan]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runCustomScan = async () => {
    setCustomLoading(true);
    setCustomError('');
    setCustomResult('');
    setCustomSelected(new Set());
    try {
      const result = await invoke<CustomItem[]>('custom_clean_scan', {
        root: customRoot,
        keyword: customKeyword,
        minMb: Number(customMinMb) || 0,
        maxAgeDays: Number(customAge) || 0,
        limit: 100,
      });
      setCustomItems(result);
      setCustomSelected(new Set(result.map((i) => i.path)));
    } catch (e) {
      setCustomError(String(e));
      setCustomItems([]);
    } finally {
      setCustomLoading(false);
    }
  };

  const cleanCustom = async () => {
    const paths = Array.from(customSelected);
    if (!paths.length) return;
    if (!confirm(`确定把选中的 ${paths.length} 个文件移到废纸篓吗？可随时恢复。`)) return;
    try {
      const res = await invoke<TrashResult>('trash_files', { paths });
      setCustomResult(
        `已移到废纸篓 ${res.moved.length} 个${res.failed.length ? `，失败 ${res.failed.length} 个：${res.failed.map((f) => f.path.split('/').pop()).join('、')}` : ''}`
      );
      await runCustomScan();
    } catch (e) {
      setCustomError(String(e));
    }
  };

  const toggleCustom = (path: string) => {
    setCustomSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  /// 智能建议项单独置顶，组内仍按实测占用降序；其余项在后，同样按大小排。
  const recommendedIds = useMemo(() => smartIds(items), [items]);
  const visible = items
    .filter((item) => category === 'all' || item.category === category)
    .sort((a, b) => {
      const ra = recommendedIds.has(a.id) ? 0 : 1;
      const rb = recommendedIds.has(b.id) ? 0 : 1;
      return ra - rb || b.size_bytes - a.size_bytes;
    });
  const categories = Array.from(new Set(items.map((i) => i.category)));
  const totalBytes = items.reduce((sum, i) => sum + i.size_bytes, 0);
  const selectedBytes = items
    .filter((i) => selected.has(i.id))
    .reduce((sum, i) => sum + i.size_bytes, 0);

  const clean = async () => {
    if (selected.size === 0) return;
    setCleaning(true);
    setError('');
    try {
      const res = await invoke<CleanResult>('apply_clean_items', { ids: Array.from(selected) });
      setResult(res);
      await scan();
    } catch (e) {
      setError(String(e));
    } finally {
      setCleaning(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">深度清理</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            按可审计规则扫描缓存与构建产物；智能建议项置顶、组内按实测占用从大到小排列；所有清理都移到废纸篓，可恢复
          </p>
        </div>
        <button
          onClick={() => void scan()}
          disabled={loading || cleaning}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
        >
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">命中规则</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">
            {items.filter((i) => i.exists).length} / {items.length}
          </p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">可清理空间</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{formatSize(totalBytes)}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">已选中</p>
          <p className="text-2xl font-semibold text-blue-600 dark:text-blue-400 mt-1">
            {formatSize(selectedBytes)}
          </p>
        </div>
      </div>

      {result && (
        <div className="rounded-lg border border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20 p-4 text-sm text-green-800 dark:text-green-200 whitespace-pre-line">
          {result.message}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-4 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 自定义扫描面板 */}
      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
        <button
          onClick={() => setCustomOpen((v) => !v)}
          className="w-full px-4 py-3 text-left flex items-center justify-between"
        >
          <span>
            <span className="font-medium text-gray-900 dark:text-white">自定义扫描</span>
            <span className="text-xs text-gray-500 dark:text-gray-400 ml-2">按目录 / 文件名 / 大小 / 修改时间找残留，只读扫描</span>
          </span>
          <span className="text-gray-400">{customOpen ? '收起 ▲' : '展开 ▼'}</span>
        </button>
        {customOpen && (
          <div className="px-4 pb-4 border-t border-gray-100 dark:border-gray-700">
            <div className="flex flex-wrap gap-3 mt-4">
              <label className="flex-1 min-w-[220px]">
                <span className="block text-xs text-gray-500 mb-1">扫描根目录</span>
                <input
                  value={customRoot}
                  onChange={(e) => setCustomRoot(e.target.value)}
                  placeholder="~/Library/Caches"
                  className="w-full px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
                />
              </label>
              <label className="flex-1 min-w-[160px]">
                <span className="block text-xs text-gray-500 mb-1">文件名关键词（留空=全部）</span>
                <input
                  value={customKeyword}
                  onChange={(e) => setCustomKeyword(e.target.value)}
                  placeholder="如 log / cache"
                  className="w-full px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
                />
              </label>
              <label className="w-28">
                <span className="block text-xs text-gray-500 mb-1">最小 MB</span>
                <input
                  type="number"
                  min="0"
                  value={customMinMb}
                  onChange={(e) => setCustomMinMb(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
                />
              </label>
              <label className="w-32">
                <span className="block text-xs text-gray-500 mb-1">N 天未修改</span>
                <input
                  type="number"
                  min="0"
                  value={customAge}
                  onChange={(e) => setCustomAge(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
                />
              </label>
              <button
                onClick={() => void runCustomScan()}
                disabled={customLoading}
                className="self-end px-4 py-1.5 rounded-lg text-sm bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {customLoading ? '扫描中...' : '开始扫描'}
              </button>
            </div>
            <p className="text-[11px] text-gray-400 mt-2">
              最多返回 100 个文件，不扫描符号链接，不递归到 6 层以下；系统关键目录与用户主目录整体禁止作为根目录。
            </p>

            {customError && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{customError}</p>}
            {customResult && <p className="mt-3 text-sm text-green-600 dark:text-green-400">{customResult}</p>}

            {customItems.length > 0 && (
              <>
                <div className="mt-4 flex items-center gap-3">
                  <span className="text-sm text-gray-600 dark:text-gray-300">
                    命中 {customItems.length} 个文件，已选 {customSelected.size} 个（约 {formatSize(customItems.filter((i) => customSelected.has(i.path)).reduce((s, i) => s + i.size_bytes, 0))}）
                  </span>
                  <button
                    onClick={() => void cleanCustom()}
                    disabled={customSelected.size === 0}
                    className="ml-auto px-4 py-1.5 rounded-lg text-sm bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    移到废纸篓
                  </button>
                </div>
                <div className="mt-3 max-h-80 overflow-y-auto rounded-lg border border-gray-100 dark:border-gray-700">
                  {customItems.map((item) => (
                    <label
                      key={item.path}
                      className={`flex items-center gap-3 px-3 py-2 border-b last:border-b-0 border-gray-100 dark:border-gray-700 cursor-pointer ${
                        customSelected.has(item.path) ? 'bg-red-50 dark:bg-red-900/20' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={customSelected.has(item.path)}
                        onChange={() => toggleCustom(item.path)}
                        className="w-4 h-4 accent-blue-600"
                      />
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm text-gray-900 dark:text-white truncate">{item.name}</span>
                        <span className="block text-xs text-gray-500 dark:text-gray-400 truncate" title={item.path}>{item.path}</span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block text-sm text-gray-700 dark:text-gray-200">{formatSize(item.size_bytes)}</span>
                        <span className="block text-[11px] text-gray-400">{item.age_days} 天未改</span>
                      </span>
                    </label>
                  ))}
                </div>
              </>
            )}
            {!customLoading && customItems.length === 0 && !customError && (
              <p className="mt-3 text-sm text-gray-400 text-center py-4">尚未扫描，或没有符合条件的文件</p>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setCategory('all')}
          className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
            category === 'all'
              ? 'bg-blue-600 text-white'
              : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
          }`}
        >
          全部
        </button>
        {categories.map((c) => (
          <button
            key={c}
            onClick={() => setCategory(c)}
            className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
              category === c
                ? 'bg-blue-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
            }`}
          >
            {CATEGORY_LABELS[c] || c}
          </button>
        ))}
        <div className="ml-auto flex gap-2">
          <button
            onClick={() => setSelected(smartIds(items))}
            className="px-3 py-1.5 rounded-lg text-sm border border-green-300 dark:border-green-700 text-green-700 dark:text-green-300 hover:bg-green-50 dark:hover:bg-green-900/20"
            title="只勾选明确标记为可自动清理的低风险缓存，浏览器缓存等不盲选"
          >
            智能建议
          </button>
          <button
            onClick={() =>
              setSelected(new Set(items.filter((i) => i.exists && i.risk === 'safe').map((i) => i.id)))
            }
            className="px-3 py-1.5 rounded-lg text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            仅选安全项
          </button>
          <button
            onClick={() => void clean()}
            disabled={selected.size === 0 || cleaning}
            className="px-4 py-1.5 rounded-lg text-sm bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors"
          >
            {cleaning ? '清理中...' : `清理所选 (${selected.size})`}
          </button>
        </div>
      </div>

      <div className="space-y-3">
        {visible.map((item, vi) => {
          const risk = RISK_META[item.risk] || { label: item.risk, cls: 'bg-gray-100 text-gray-600' };
          const showDivider =
            vi > 0 && recommendedIds.has(item.id) && !recommendedIds.has(visible[vi - 1].id);
          return (
            <Fragment key={item.id}>
            {showDivider && (
              <div className="flex items-center gap-3 pt-2 text-xs text-gray-400 dark:text-gray-500">
                <span className="flex-1 h-px bg-gray-200 dark:bg-gray-700" />
                以下项未纳入智能建议
                <span className="flex-1 h-px bg-gray-200 dark:bg-gray-700" />
              </div>
            )}
            <div
              className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4"
            >
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={selected.has(item.id)}
                  onChange={() => toggle(item.id)}
                  disabled={!item.exists}
                  className="mt-1 w-4 h-4 accent-blue-600"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-gray-900 dark:text-white">{item.name}</span>
                    <span className={`text-[11px] px-2 py-0.5 rounded ${risk.cls}`}>{risk.label}</span>
                    <span className="text-[11px] px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
                      {CATEGORY_LABELS[item.category] || item.category}
                    </span>
                    {!item.exists && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">
                        本机未发现
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{item.description}</p>
                  <button
                    onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                    className="text-xs text-blue-600 dark:text-blue-400 mt-2 hover:underline"
                  >
                    {expanded === item.id ? '收起路径' : `查看路径 (${item.matched_paths.length})`}
                  </button>
                  {expanded === item.id && (
                    <div className="mt-2 space-y-1">
                      {item.matched_paths.length ? (
                        item.matched_paths.map((p) => (
                          <p key={p} className="text-xs font-mono text-gray-500 dark:text-gray-400 break-all">
                            {p}
                          </p>
                        ))
                      ) : (
                        <p className="text-xs text-gray-500 dark:text-gray-400">该规则当前没有命中的路径</p>
                      )}
                    </div>
                  )}
                  <ItemInsight kind="clean" id={item.id} label={item.name} compact />
                </div>
                <div className="text-right shrink-0">
                  <p className="font-semibold text-gray-900 dark:text-white">{formatSize(item.size_bytes)}</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">实测占用</p>
                </div>
              </div>
            </div>
            </Fragment>
          );
        })}
        {!loading && visible.length === 0 && (
          <div className="text-center py-12 text-gray-500 dark:text-gray-400">
            没有扫描结果，试试重新扫描
          </div>
        )}
      </div>
    </div>
  );
}
