import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ConfirmDialog from '../components/ConfirmDialog';
import ResultDialog from '../components/ResultDialog';

interface OperationItem {
  id: number;
  action: string;
  target: string;
  freed_bytes: number;
  detail: string;
  created_at: string;
}

interface Summary {
  total_bytes: number;
  total_count: number;
}

const ACTION_META: Record<string, { icon: string; label: string; color: string }> = {
  trash_files: { icon: '🗑️', label: '删除文件', color: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  clean_temp: { icon: '🧹', label: '清理缓存', color: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  uninstall_app: { icon: '📱', label: '卸载应用', color: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300' },
  clean_app_data: { icon: '🧹', label: '清理应用数据', color: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-300' },
  clean_memory: { icon: '⚡', label: '整理内存', color: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
};

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatTime(s: string): string {
  // SQLite datetime('now') 存的是 UTC，如 "2026-11-27 12:34:56"
  if (!s) return '—';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  if (isNaN(d.getTime())) return s;
  return d.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export default function History() {
  const [items, setItems] = useState<OperationItem[]>([]);
  const [summary, setSummary] = useState<Summary>({ total_bytes: 0, total_count: 0 });
  const [loading, setLoading] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [result, setResult] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [list, sum] = await Promise.all([
        invoke<OperationItem[]>('list_operations', { limit: 200 }),
        invoke<Summary>('operations_summary'),
      ]);
      setItems(list);
      setSummary(sum);
    } catch (e) {
      console.error('Failed to load operations:', e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const clearAll = () => {
    if (!items.length) return;
    setConfirmOpen(true);
  };

  const confirmClear = async () => {
    setConfirmOpen(false);
    try {
      await invoke('clear_operations');
      await load();
      setResult({ message: '操作记录已清空。', tone: 'success' });
    } catch (e) {
      setResult({ message: `清空失败: ${String(e)}`, tone: 'error' });
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">操作历史</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            所有清理、卸载、删除动作都会记录在这里，重启后依然保留
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={load} className="px-3 py-2 text-sm text-blue-600 hover:text-blue-700 dark:text-blue-400">
            刷新
          </button>
          {items.length > 0 && (
            <button onClick={clearAll} className="px-3 py-2 text-sm text-red-600 hover:text-red-700 dark:text-red-400">
              清空记录
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <StatBox title="累计释放" value={formatSize(summary.total_bytes)} description="所有操作汇总" icon="💾" />
        <StatBox title="操作次数" value={String(summary.total_count)} description="已记录的动作" icon="📝" />
        <StatBox title="可恢复性" value="100%" description="删除类操作均移到废纸篓" icon="♻️" />
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">时间线</h3>
        {loading ? (
          <p className="text-gray-500 text-sm text-center py-8">加载中...</p>
        ) : items.length === 0 ? (
          <div className="text-center py-12">
            <p className="text-4xl mb-3">📭</p>
            <p className="text-gray-500 dark:text-gray-400 text-sm">还没有操作记录</p>
            <p className="text-gray-400 dark:text-gray-500 text-xs mt-1">清理文件、缓存或卸载应用后，记录会出现在这里</p>
          </div>
        ) : (
          <div className="relative">
            <div className="absolute left-4 top-2 bottom-2 w-px bg-gray-200 dark:bg-gray-700" />
            <div className="space-y-1">
              {items.map((op) => {
                const meta = ACTION_META[op.action] || { icon: '📌', label: op.action, color: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' };
                return (
                  <div key={op.id} className="relative flex gap-4 pl-1 py-3 group">
                    <div className="relative z-10 w-8 h-8 rounded-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 flex items-center justify-center text-base shrink-0">
                      {meta.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0">
                          <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${meta.color}`}>{meta.label}</span>
                          <span className="ml-2 text-sm text-gray-900 dark:text-white truncate" title={op.target}>{op.target}</span>
                        </div>
                        <span className="text-xs text-gray-400 dark:text-gray-500 shrink-0">{formatTime(op.created_at)}</span>
                      </div>
                      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400 flex items-center gap-3 flex-wrap">
                        {op.freed_bytes > 0 && (
                          <span className="font-medium text-green-600 dark:text-green-400">释放 {formatSize(op.freed_bytes)}</span>
                        )}
                        {op.detail && <span>{op.detail}</span>}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title="清空操作记录"
        description={`将清空全部 ${summary.total_count} 条操作记录。`}
        stats={summary.total_bytes > 0 ? [{ label: '累计释放', value: formatSize(summary.total_bytes), tone: 'good' }] : undefined}
        notice="只删除历史记录本身，不会影响已清理的文件，也不会撤销任何操作。"
        confirmLabel="确认清空"
        tone="danger"
        onConfirm={() => void confirmClear()}
        onCancel={() => setConfirmOpen(false)}
      />

      <ResultDialog
        open={!!result}
        title={result?.tone === 'error' ? '清空失败' : '清空完成'}
        message={result?.message ?? ''}
        tone={result?.tone ?? 'success'}
        onClose={() => setResult(null)}
      />
    </div>
  );
}

function StatBox({ title, value, description, icon }: { title: string; value: string; description: string; icon?: string }) {
  return (
    <div className="bg-white dark:bg-gray-800 rounded-xl p-5 card-shadow">
      <div className="flex items-center justify-between">
        <span className="text-sm text-gray-500 dark:text-gray-400">{title}</span>
        {icon && <span className="text-xl">{icon}</span>}
      </div>
      <p className="text-2xl font-bold text-gray-900 dark:text-white mt-2">{value}</p>
      <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">{description}</p>
    </div>
  );
}
