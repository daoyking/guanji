import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ItemInsight from '../components/ItemInsight';

interface CleanItem {
  id: string;
  name: string;
  category: string;
  risk: string;
  description: string;
  path: string;
  matched_paths: string[];
  size_bytes: number;
  exists: boolean;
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

  const scan = useCallback(async () => {
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const data = await invoke<CleanItem[]>('scan_clean_items');
      setItems(data);
      // 智能推荐：只默认勾选真实存在、风险为「安全」的项
      setSelected(new Set(data.filter((i) => i.exists && i.risk === 'safe').map((i) => i.id)));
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

  const visible = items.filter((item) => category === 'all' || item.category === category);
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
            按可审计规则扫描缓存与构建产物，所有清理都移到废纸篓，可恢复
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
        {visible.map((item) => {
          const risk = RISK_META[item.risk] || { label: item.risk, cls: 'bg-gray-100 text-gray-600' };
          return (
            <div
              key={item.id}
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
