import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ItemInsight from '../components/ItemInsight';
import ConfirmDialog from '../components/ConfirmDialog';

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

const CATEGORY_ICONS: Record<string, string> = {
  system: '🧹',
  browser: '🌐',
  developer: '🛠️',
  container: '📦',
  ai: '🤖',
  app: '🧩',
};

const RISK_META: Record<string, { label: string; cls: string }> = {
  safe: { label: '安全', cls: 'bg-green-100 text-green-700' },
  caution: { label: '谨慎', cls: 'bg-amber-100 text-amber-700' },
  high: { label: '高风险', cls: 'bg-red-100 text-red-700' },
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
  const [customConfirm, setCustomConfirm] = useState(false);

  /// 智能建议：只默认勾选明确标记为可自动清理的低风险缓存。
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
    setCustomConfirm(false);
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
  const activeCategoryItems = items.filter((i) => category === 'all' || i.category === category);
  const activeCategoryBytes = activeCategoryItems.reduce((s, i) => s + i.size_bytes, 0);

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
    <div className="flex min-h-0 flex-col gap-4 pb-24">
      {/* 标题栏 */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-[#3d3228]">深度清理</h2>
          <p className="mt-0.5 text-xs text-[#9a8a76]">
            按可审计规则扫描缓存与构建产物，所有清理都移到废纸篓，可恢复
          </p>
        </div>
        <button
          onClick={() => void scan()}
          disabled={loading || cleaning}
          className="rounded-lg border border-[#e4d7c5] bg-white px-3.5 py-1.5 text-xs font-medium text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-50"
        >
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      {result && (
        <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-xs text-green-800 whitespace-pre-line">
          {result.message}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">{error}</div>
      )}

      {/* 自定义扫描：默认收起 */}
      <div className="rounded-xl border border-[#e8ddce] bg-white">
        <button
          onClick={() => setCustomOpen((v) => !v)}
          className="flex w-full items-center justify-between px-4 py-2.5 text-left"
        >
          <span className="text-xs text-[#6b5c4b]">
            <b className="font-semibold text-[#3d3228]">自定义扫描</b>
            <span className="ml-2 text-[#9a8a76]">按目录 / 文件名 / 大小 / 修改时间找残留，只读扫描</span>
          </span>
          <span className="text-[11px] text-[#9a8a76]">{customOpen ? '收起 ▲' : '展开 ▼'}</span>
        </button>
        {customOpen && (
          <div className="border-t border-[#f0e8dc] px-4 pb-4 pt-3">
            <div className="flex flex-wrap gap-3">
              <label className="min-w-[220px] flex-1">
                <span className="mb-1 block text-[11px] text-[#9a8a76]">扫描根目录</span>
                <input value={customRoot} onChange={(e) => setCustomRoot(e.target.value)} placeholder="~/Library/Caches" className="w-full rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228]" />
              </label>
              <label className="min-w-[160px] flex-1">
                <span className="mb-1 block text-[11px] text-[#9a8a76]">文件名关键词（留空=全部）</span>
                <input value={customKeyword} onChange={(e) => setCustomKeyword(e.target.value)} placeholder="如 log / cache" className="w-full rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228]" />
              </label>
              <label className="w-24">
                <span className="mb-1 block text-[11px] text-[#9a8a76]">最小 MB</span>
                <input type="number" min="0" value={customMinMb} onChange={(e) => setCustomMinMb(e.target.value)} className="w-full rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228]" />
              </label>
              <label className="w-28">
                <span className="mb-1 block text-[11px] text-[#9a8a76]">N 天未修改</span>
                <input type="number" min="0" value={customAge} onChange={(e) => setCustomAge(e.target.value)} className="w-full rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228]" />
              </label>
              <button onClick={() => void runCustomScan()} disabled={customLoading} className="self-end rounded-lg bg-orange-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-orange-700 disabled:opacity-50">
                {customLoading ? '扫描中...' : '开始扫描'}
              </button>
            </div>
            <p className="mt-2 text-[10px] text-[#b0a08b]">最多返回 100 个文件，不扫描符号链接；系统关键目录与用户主目录整体禁止作为根目录。</p>
            {customError && <p className="mt-2 text-xs text-red-600">{customError}</p>}
            {customResult && <p className="mt-2 text-xs text-green-600">{customResult}</p>}
            {customItems.length > 0 && (
              <>
                <div className="mt-3 flex items-center gap-3">
                  <span className="text-xs text-[#6b5c4b]">命中 {customItems.length} 个，已选 {customSelected.size} 个（约 {formatSize(customItems.filter((i) => customSelected.has(i.path)).reduce((s, i) => s + i.size_bytes, 0))}）</span>
                  <button onClick={() => setCustomConfirm(true)} disabled={customSelected.size === 0} className="ml-auto rounded-lg bg-orange-600 px-3 py-1.5 text-xs text-white hover:bg-orange-700 disabled:opacity-50">移到废纸篓</button>
                </div>
                <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-[#f0e8dc]">
                  {customItems.map((item) => (
                    <label key={item.path} className={`flex items-center gap-3 border-b border-[#f5efe6] px-3 py-2 last:border-b-0 ${customSelected.has(item.path) ? 'bg-orange-50' : ''}`}>
                      <input type="checkbox" checked={customSelected.has(item.path)} onChange={() => toggleCustom(item.path)} className="h-4 w-4 accent-orange-600" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-[#3d3228]">{item.name}</span>
                        <span className="block truncate text-[10px] text-[#9a8a76]" title={item.path}>{item.path}</span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block text-xs text-[#3d3228]">{formatSize(item.size_bytes)}</span>
                        <span className="block text-[10px] text-[#b0a08b]">{item.age_days} 天未改</span>
                      </span>
                    </label>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* 主内容：左类别 + 右条目 */}
      <div className="flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-xl border border-[#e8ddce] bg-white md:flex-row">
        {/* 左侧类别列表 */}
        <div className="w-full shrink-0 border-b border-[#f0e8dc] md:w-52 md:border-b-0 md:border-r">
          <button
            onClick={() => setCategory('all')}
            className={`flex w-full items-center gap-2 px-3 py-2.5 text-left text-xs ${
              category === 'all' ? 'border-l-[3px] border-orange-500 bg-orange-50 font-semibold text-orange-700' : 'text-[#6b5c4b] hover:bg-[#faf4ea]'
            }`}
          >
            <span className="text-sm">🗂️</span>
            <span className="min-w-0 flex-1 truncate">全部规则</span>
            <span className="text-[10px] text-[#a08e7a]">{items.filter((i) => i.exists).length} 项</span>
          </button>
          {categories.map((c) => {
            const list = items.filter((i) => i.category === c);
            const bytes = list.reduce((s, i) => s + i.size_bytes, 0);
            const active = category === c;
            return (
              <button
                key={c}
                onClick={() => setCategory(c)}
                className={`flex w-full items-center gap-2 px-3 py-2.5 text-left text-xs ${
                  active ? 'border-l-[3px] border-orange-500 bg-orange-50 font-semibold text-orange-700' : 'text-[#6b5c4b] hover:bg-[#faf4ea]'
                }`}
              >
                <span className="text-sm">{CATEGORY_ICONS[c] || '📁'}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{CATEGORY_LABELS[c] || c}</span>
                  <span className="block text-[10px] text-[#a08e7a]">{list.length} 项 · {formatSize(bytes)}</span>
                </span>
              </button>
            );
          })}
        </div>

        {/* 右侧条目 */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-3 border-b border-[#f0e8dc] px-4 py-2.5">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[#3d3228]">
                {category === 'all' ? '全部可清理项' : CATEGORY_LABELS[category] || category}
              </p>
              <p className="mt-0.5 text-[10px] text-[#a08e7a]">
                已选 {formatSize(selectedBytes)} / 当前分类可清理 {formatSize(activeCategoryBytes)}
              </p>
            </div>
            <button
              onClick={() => setSelected((prev) => {
                const next = new Set(prev);
                const ids = activeCategoryItems.filter((i) => i.exists).map((i) => i.id);
                const allOn = ids.every((id) => next.has(id));
                for (const id of ids) { if (allOn) next.delete(id); else next.add(id); }
                return next;
              })}
              className="ml-auto shrink-0 rounded-md border border-[#e4d7c5] px-2.5 py-1 text-[11px] text-[#6b5c4b] hover:bg-[#faf4ea]"
            >
              {activeCategoryItems.filter((i) => i.exists).every((i) => selected.has(i.id)) ? '取消全选' : '全选'}
            </button>
          </div>

          <div className="max-h-[520px] flex-1 overflow-y-auto">
            {loading ? (
              <p className="py-16 text-center text-xs text-[#9a8a76]">正在扫描规则与实测占用...</p>
            ) : visible.length === 0 ? (
              <p className="py-16 text-center text-xs text-[#9a8a76]">该分类下没有扫描结果</p>
            ) : (
              visible.map((item, vi) => {
                const risk = RISK_META[item.risk] || { label: item.risk, cls: 'bg-gray-100 text-gray-600' };
                const showDivider = vi > 0 && recommendedIds.has(item.id) && !recommendedIds.has(visible[vi - 1].id);
                return (
                  <Fragment key={item.id}>
                    {showDivider && (
                      <div className="flex items-center gap-3 px-4 py-2 text-[10px] text-[#b0a08b]">
                        <span className="h-px flex-1 bg-[#efe5d7]" />
                        以下项未纳入智能建议
                        <span className="h-px flex-1 bg-[#efe5d7]" />
                      </div>
                    )}
                    <div className={`flex items-start gap-3 border-b border-[#f5efe6] px-4 py-3 ${selected.has(item.id) ? 'bg-orange-50/40' : ''}`}>
                      <input
                        type="checkbox"
                        checked={selected.has(item.id)}
                        onChange={() => toggle(item.id)}
                        disabled={!item.exists}
                        className="mt-0.5 h-4 w-4 accent-orange-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-[#3d3228]">{item.name}</span>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] ${risk.cls}`}>{risk.label}</span>
                          {!item.exists && <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500">本机未发现</span>}
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-[#9a8a76]">{item.description}</p>
                        <button
                          onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                          className="mt-1 text-[11px] text-orange-700 hover:underline"
                        >
                          {expanded === item.id ? '收起路径' : `查看路径 (${item.matched_paths.length})`}
                        </button>
                        {expanded === item.id && (
                          <div className="mt-1.5 space-y-0.5">
                            {item.matched_paths.length
                              ? item.matched_paths.map((p) => <p key={p} className="break-all font-mono text-[10px] text-[#9a8a76]">{p}</p>)
                              : <p className="text-[10px] text-[#9a8a76]">该规则当前没有命中的路径</p>}
                          </div>
                        )}
                        <ItemInsight kind="clean" id={item.id} label={item.name} compact />
                      </div>
                      <button onClick={() => setExpanded(expanded === item.id ? null : item.id)} className="shrink-0 text-right">
                        <span className="block text-xs font-semibold text-[#3d3228]">{formatSize(item.size_bytes)}</span>
                        <span className="block text-[10px] text-[#b0a08b]">{expanded === item.id ? '收起' : '详情'}</span>
                      </button>
                    </div>
                  </Fragment>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* 底部固定操作条 */}
      <div className="fixed bottom-0 left-44 right-0 z-20 flex items-center gap-4 border-t border-[#e8ddce] bg-[#fffdf9]/95 px-5 py-3 backdrop-blur">
        <span className="text-xs text-[#6b5c4b]">已选择 <b className="text-[#3d3228]">{selected.size}</b> 项</span>
        <span className="text-xs text-[#6b5c4b]">预计释放 <b className="text-orange-700">{formatSize(selectedBytes)}</b></span>
        <span className="ml-auto text-[11px] text-[#a08e7a]">共发现 {items.filter((i) => i.exists).length} 项 · {formatSize(totalBytes)}</span>
        <button
          onClick={() => setSelected(smartIds(items))}
          className="rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#6b5c4b] hover:bg-[#faf4ea]"
        >
          智能推荐
        </button>
        <button
          onClick={() => void clean()}
          disabled={selected.size === 0 || cleaning}
          className="rounded-lg bg-orange-600 px-6 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40"
        >
          {cleaning ? '清理中...' : '清理'}
        </button>
      </div>

      <ConfirmDialog
        open={customConfirm}
        title="移到废纸篓确认"
        description={`将自定义扫描中选中的 ${customSelected.size} 个文件移到废纸篓。`}
        stats={[{ label: '文件数', value: `${customSelected.size} 个`, tone: 'warn' }]}
        notice="文件可从废纸篓恢复，不会永久删除。"
        details={{
          title: '本次移动的文件',
          items: [...customSelected].slice(0, 6).map((path) => ({ label: path.split('/').pop() ?? path, sub: path })),
          empty: '未选择文件',
        }}
        confirmLabel="移到废纸篓"
        tone="danger"
        onConfirm={() => void cleanCustom()}
        onCancel={() => setCustomConfirm(false)}
      />
    </div>
  );
}
