import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ItemInsight from '../components/ItemInsight';
import ConfirmDialog from '../components/ConfirmDialog';

interface PrivacyItem {
  id: string;
  name: string;
  category: string;
  path: string;
  entry_count: number;
  size_bytes: number;
  exists: boolean;
  detail: string;
}

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

export default function Privacy() {
  const [items, setItems] = useState<PrivacyItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingNames, setPendingNames] = useState('');

  const scan = useCallback(async () => {
    setLoading(true);
    setError('');
    setMessage('');
    try {
      const data = await invoke<PrivacyItem[]>('scan_privacy_items');
      setItems(data);
      setSelected(new Set(data.filter((i) => i.exists).map((i) => i.id)));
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

  const clean = () => {
    if (selected.size === 0) return;
    setPendingNames(items.filter((i) => selected.has(i.id)).map((i) => i.name).join('、'));
    setConfirmOpen(true);
  };

  const confirmClean = async () => {
    setConfirmOpen(false);
    setCleaning(true);
    setError('');
    setMessage('');
    try {
      const res = await invoke<string>('clean_privacy_items', { ids: Array.from(selected) });
      setMessage(res);
      await scan();
    } catch (e) {
      setError(String(e));
    } finally {
      setCleaning(false);
    }
  };

  const totalEntries = items.reduce((s, i) => s + i.entry_count, 0);
  const selectedEntries = items
    .filter((i) => selected.has(i.id))
    .reduce((s, i) => s + i.entry_count, 0);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">隐私清理</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            只清除本机活动痕迹，不碰你的文件本身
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
          <p className="text-xs text-gray-500 dark:text-gray-400">痕迹类别</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{items.length}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">发现记录</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{totalEntries}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">已选中</p>
          <p className="text-2xl font-semibold text-blue-600 dark:text-blue-400 mt-1">{selectedEntries} 条</p>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 px-4 py-3 text-sm">
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-lg border border-green-200 dark:border-green-900/50 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300 px-4 py-3 text-sm">
          {message}
        </div>
      )}

      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-700">
        {items.map((item) => (
          <div
            key={item.id}
            className="flex items-start gap-3 p-4 hover:bg-gray-50 dark:hover:bg-gray-700/40"
          >
            <input
              type="checkbox"
              checked={selected.has(item.id)}
              disabled={!item.exists}
              onChange={() => toggle(item.id)}
              aria-label={`选择 ${item.name}`}
              className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-blue-600"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <p className="font-medium text-gray-900 dark:text-white">{item.name}</p>
                <span className="text-[11px] px-2 py-0.5 rounded bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300">
                  低风险
                </span>
                {!item.exists && (
                  <span className="text-[11px] px-2 py-0.5 rounded bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400">
                    暂无记录
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {item.entry_count} 条 · {formatSize(item.size_bytes)} · {item.detail}
              </p>
              <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5 break-all" title={item.path}>{item.path}</p>
              <ItemInsight kind="privacy" id={item.id} label={item.name} compact />
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center gap-3">
        <button
          onClick={() => void clean()}
          disabled={selected.size === 0 || cleaning}
          className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
        >
          {cleaning ? '清理中...' : `清理选中 ${selected.size} 项`}
        </button>
        <span className="text-xs text-gray-500 dark:text-gray-400">
          Finder 最近项目移到废纸篓；剪贴板历史删除后不可恢复
        </span>
      </div>

      <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/40 p-4 text-xs text-amber-800 dark:text-amber-300 space-y-1">
        <p className="font-medium">范围说明（明确未覆盖）</p>
        <p>· 不清理浏览器 Cookie、浏览历史、下载记录、系统日志或任何用户文件。</p>
        <p>· 浏览器痕迹直接涉及账号登录状态与隐私边界，首期刻意不纳入，避免误伤。</p>
        <p>· 清理后 Finder「最近使用」可能需要重启 Finder 才会刷新；原始文件始终保留在原位置。</p>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title="清理隐私痕迹"
        description={`将清理：${pendingNames}`}
        notice="只清除痕迹记录，不会删除任何原文件；Finder 可能需要重启才会刷新「最近使用」。已固定的剪贴板条目保留。"
        confirmLabel="确认清理"
        busy={cleaning}
        onConfirm={() => void confirmClean()}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
