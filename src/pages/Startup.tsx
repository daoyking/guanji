import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface StartupItem {
  label: string;
  name: string;
  path: string;
  source: string;
  enabled: boolean;
  risk: string;
  description: string;
}

const RISK_META: Record<string, { label: string; cls: string }> = {
  safe: { label: '安全', cls: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300' },
  caution: { label: '谨慎', cls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  high: { label: '高风险', cls: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
};

const SOURCE_LABELS: Record<string, string> = {
  user: '用户登录项',
  system: '系统登录项',
  daemon: '系统守护进程',
  disabled: '已禁用',
};

export default function Startup() {
  const [items, setItems] = useState<StartupItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'enabled' | 'disabled'>('all');

  const scan = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setItems(await invoke<StartupItem[]>('list_startup_items'));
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

  const act = async (item: StartupItem, action: 'disable' | 'enable') => {
    const verb = action === 'disable' ? '禁用' : '恢复';
    const reason = action === 'disable'
      ? `将停止「${item.name}」开机自启，并把配置文件移到废纸篓（可恢复）。部分应用可能会在下次打开时重新注册启动项。`
      : `将把「${item.name}」的配置从废纸篓移回并重新加载。请确认原位置没有同名文件。`;
    if (!window.confirm(`${verb}确认\n\n${reason}`)) return;
    setBusyLabel(item.label);
    setError('');
    setMessage('');
    try {
      const res = await invoke<string>(
        action === 'disable' ? 'disable_startup_item' : 'enable_startup_item',
        { label: item.label },
      );
      setMessage(res);
      await scan();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyLabel('');
    }
  };

  const visible = items.filter((i) =>
    filter === 'all' ? true : filter === 'enabled' ? i.enabled : !i.enabled,
  );
  const enabledCount = items.filter((i) => i.enabled).length;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">启动项管理</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            只读扫描开机自启项；禁用会把配置移到废纸篓，随时可恢复
          </p>
        </div>
        <button
          onClick={() => void scan()}
          disabled={loading}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
        >
          {loading ? '扫描中...' : '重新扫描'}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">发现的启动项</p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{items.length}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">当前启用</p>
          <p className="text-2xl font-semibold text-blue-600 dark:text-blue-400 mt-1">{enabledCount}</p>
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
          <p className="text-xs text-gray-500 dark:text-gray-400">已禁用（可恢复）</p>
          <p className="text-2xl font-semibold text-amber-600 dark:text-amber-400 mt-1">
            {items.length - enabledCount}
          </p>
        </div>
      </div>

      <div className="flex gap-2">
        {(['all', 'enabled', 'disabled'] as const).map((key) => (
          <button
            key={key}
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
              filter === key
                ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700'
            }`}
          >
            {key === 'all' ? '全部' : key === 'enabled' ? '已启用' : '已禁用'}
          </button>
        ))}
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
        {visible.length === 0 && (
          <p className="p-6 text-sm text-gray-500 dark:text-gray-400 text-center">
            没有匹配的启动项（系统「登录项与扩展」需在系统设置中管理，管家不修改该区域）
          </p>
        )}
        {visible.map((item) => {
          const risk = RISK_META[item.risk] ?? RISK_META.caution;
          const protectedItem = item.risk === 'high' && item.enabled;
          return (
            <div key={item.label} className="p-4 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-medium text-gray-900 dark:text-white">{item.name}</p>
                  <span className={`text-[11px] px-2 py-0.5 rounded ${risk.cls}`}>{risk.label}</span>
                  <span className="text-[11px] px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
                    {SOURCE_LABELS[item.source] ?? item.source}
                  </span>
                  <span className={`text-[11px] px-2 py-0.5 rounded ${
                    item.enabled
                      ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                      : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                  }`}>
                    {item.enabled ? '已启用' : '已禁用'}
                  </span>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 break-all">{item.label}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 break-all">{item.path}</p>
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">{item.description}</p>
              </div>
              <button
                onClick={() => void act(item, item.enabled ? 'disable' : 'enable')}
                disabled={busyLabel === item.label || protectedItem}
                title={protectedItem ? '系统关键项不可禁用' : undefined}
                className={`shrink-0 px-3 py-1.5 text-sm rounded-lg transition-colors disabled:opacity-40 ${
                  item.enabled
                    ? 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-300'
                    : 'bg-blue-50 text-blue-600 hover:bg-blue-100 dark:bg-blue-900/20 dark:text-blue-300'
                }`}
              >
                {busyLabel === item.label ? '处理中...' : item.enabled ? '禁用' : '恢复'}
              </button>
            </div>
          );
        })}
      </div>

      <div className="rounded-lg bg-gray-100 dark:bg-gray-800/60 p-4 text-xs text-gray-600 dark:text-gray-400 space-y-1">
        <p>· 系统关键项（com.apple.* / loginwindow / WindowServer）在管家内禁止禁用。</p>
        <p>· 禁用不会直接删除磁盘数据，只是移走 plist 并卸载任务；可从废纸篓恢复。</p>
        <p>· macOS「系统设置 → 通用 → 登录项与扩展」由系统管理，需手动调整，管家不越权修改。</p>
      </div>
    </div>
  );
}
