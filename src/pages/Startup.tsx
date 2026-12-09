import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ItemInsight from '../components/ItemInsight';
import ConfirmDialog from '../components/ConfirmDialog';

interface StartupItem {
  label: string;
  name: string;
  path: string;
  source: string;
  enabled: boolean;
  risk: string;
  description: string;
}

const RISK_META: Record<string, { label: string; cls: string; dot: string }> = {
  safe: {
    label: '安全',
    cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-300 dark:ring-emerald-800',
    dot: 'bg-emerald-500',
  },
  caution: {
    label: '谨慎',
    cls: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-900/20 dark:text-amber-300 dark:ring-amber-800',
    dot: 'bg-amber-500',
  },
  high: {
    label: '高风险',
    cls: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-900/20 dark:text-rose-300 dark:ring-rose-800',
    dot: 'bg-rose-500',
  },
};

const SOURCE_LABELS: Record<string, string> = {
  user: '用户级',
  system: '系统级',
  daemon: '守护进程',
  disabled: '已禁用',
};

// 用 label 生成稳定的头像色，视觉上区分同名可执行程序（如三个 node）
const AVATAR_COLORS = [
  'bg-indigo-100 text-indigo-600 dark:bg-indigo-900/40 dark:text-indigo-300',
  'bg-sky-100 text-sky-600 dark:bg-sky-900/40 dark:text-sky-300',
  'bg-violet-100 text-violet-600 dark:bg-violet-900/40 dark:text-violet-300',
  'bg-teal-100 text-teal-600 dark:bg-teal-900/40 dark:text-teal-300',
  'bg-orange-100 text-orange-600 dark:bg-orange-900/40 dark:text-orange-300',
];
function avatarColor(label: string): string {
  let h = 0;
  for (const c of label) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function initials(label: string): string {
  const parts = label.split(/[.\-_]/).filter(Boolean);
  if (parts.length >= 2) return (parts[parts.length - 2][0] + parts[parts.length - 1][0]).toUpperCase();
  return (parts[0] ?? label).slice(0, 2).toUpperCase();
}

function shortPath(path: string): string {
  const home = '/Users/';
  if (path.startsWith(home)) {
    const rest = path.slice(home.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? `~${rest.slice(slash)}` : path;
  }
  return path;
}

export default function Startup() {
  const [items, setItems] = useState<StartupItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [pending, setPending] = useState<{ item: StartupItem; action: 'disable' | 'enable' } | null>(null);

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

  const act = (item: StartupItem, action: 'disable' | 'enable') => {
    setPending({ item, action });
  };

  const confirmAct = async () => {
    if (!pending) return;
    const { item, action } = pending;
    setPending(null);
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
    <div className="mx-auto max-w-5xl space-y-5">
      {/* 页头 */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-2xl font-semibold tracking-tight text-gray-900 dark:text-white">启动项管理</h2>
            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">
              只读扫描
            </span>
          </div>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            按服务标识区分开机自启项；禁用会把配置移到废纸篓，随时可恢复
          </p>
        </div>
        <button
          onClick={() => void scan()}
          disabled={loading}
          className="shrink-0 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:opacity-50"
        >
          {loading ? '扫描中…' : '重新扫描'}
        </button>
      </div>

      {/* 统计 */}
      <div className="grid grid-cols-3 gap-3">
        {[
          { label: '发现的启动项', value: items.length, tone: 'text-gray-900 dark:text-white' },
          { label: '当前启用', value: enabledCount, tone: 'text-indigo-600 dark:text-indigo-400' },
          { label: '已禁用 · 可恢复', value: items.length - enabledCount, tone: 'text-amber-600 dark:text-amber-400' },
        ].map((s) => (
          <div key={s.label} className="rounded-xl border border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-800">
            <p className="text-xs text-gray-500 dark:text-gray-400">{s.label}</p>
            <p className={`mt-0.5 text-2xl font-semibold tabular-nums ${s.tone}`}>{s.value}</p>
          </div>
        ))}
      </div>

      {/* 筛选 */}
      <div className="flex items-center gap-1 rounded-lg bg-gray-100 p-1 dark:bg-gray-800 w-fit">
        {(['all', 'enabled', 'disabled'] as const).map((key) => (
          <button
            key={key}
            onClick={() => setFilter(key)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-all ${
              filter === key
                ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-white'
                : 'text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'
            }`}
          >
            {key === 'all' ? `全部 ${items.length}` : key === 'enabled' ? `已启用 ${enabledCount}` : `已禁用 ${items.length - enabledCount}`}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-900/50 dark:bg-rose-900/20 dark:text-rose-300">{error}</div>
      )}
      {message && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-900/20 dark:text-emerald-300">{message}</div>
      )}

      {/* 列表 */}
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
        {visible.length === 0 && (
          <p className="p-8 text-center text-sm text-gray-500 dark:text-gray-400">
            没有匹配的启动项（系统「登录项与扩展」需在系统设置中管理，本工具不修改该区域）
          </p>
        )}
        {visible.map((item) => {
          const risk = RISK_META[item.risk] ?? RISK_META.caution;
          const protectedItem = item.risk === 'high' && item.enabled;
          // description 里的「来源：」与上方来源徽章重复，不再单独铺一行
          const note = item.description.startsWith('来源：') ? '' : item.description;
          return (
            <div key={item.label} className="border-b border-gray-100 px-4 py-3.5 last:border-0 dark:border-gray-700/60">
              <div className="flex items-start gap-3">
                <div className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold ${avatarColor(item.label)}`}>
                  {initials(item.label)}
                </div>

                <div className="min-w-0 flex-1">
                  {/* 主标题 = 真正可辨识的服务标识 */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all font-mono text-[13px] font-semibold text-gray-900 dark:text-white">{item.label}</span>
                  </div>
                  {/* 副信息：程序名 + 来源 + 状态 + 风险，一行收敛 */}
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-gray-600 dark:bg-gray-700 dark:text-gray-300" title="实际执行的程序">
                      {item.name}
                    </span>
                    <span className="text-gray-400 dark:text-gray-500">{SOURCE_LABELS[item.source] ?? item.source}</span>
                    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 ring-1 ring-inset ${risk.cls}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${risk.dot}`} />
                      {risk.label}
                    </span>
                    <span className={item.enabled
                      ? 'rounded bg-indigo-50 px-1.5 py-0.5 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-300'
                      : 'rounded bg-gray-100 px-1.5 py-0.5 text-gray-500 dark:bg-gray-700 dark:text-gray-400'}>
                      {item.enabled ? '已启用' : '已禁用'}
                    </span>
                  </div>
                  {/* 路径：单行省略，完整路径放 title，不再重复铺两遍 */}
                  <p
                    className="mt-1.5 truncate font-mono text-[11px] text-gray-400 dark:text-gray-500"
                    title={item.path}
                  >
                    {shortPath(item.path)}
                  </p>
                  {note && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{note}</p>}

                  <ItemInsight kind="startup" id={item.label} label={item.label} compact />
                </div>

                <button
                  onClick={() => void act(item, item.enabled ? 'disable' : 'enable')}
                  disabled={busyLabel === item.label || protectedItem}
                  title={protectedItem ? '系统关键项不可禁用' : undefined}
                  className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 ${
                    item.enabled
                      ? 'bg-rose-50 text-rose-600 hover:bg-rose-100 dark:bg-rose-900/20 dark:text-rose-300'
                      : 'bg-indigo-50 text-indigo-600 hover:bg-indigo-100 dark:bg-indigo-900/20 dark:text-indigo-300'
                  }`}
                >
                  {busyLabel === item.label ? '处理中…' : item.enabled ? '禁用' : '恢复'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl bg-gray-50 px-4 py-3 text-xs leading-relaxed text-gray-500 dark:bg-gray-800/50 dark:text-gray-400 space-y-1">
        <p>· 系统关键项（com.apple.* / loginwindow / WindowServer）在本工具内禁止禁用。</p>
        <p>· 禁用不删除磁盘数据，只是移走 plist 并卸载任务；可从废纸篓恢复。</p>
        <p>· macOS「系统设置 → 通用 → 登录项与扩展」由系统管理，本工具不越权修改。</p>
      </div>

      <ConfirmDialog
        open={!!pending}
        title={`${pending?.action === 'disable' ? '禁用' : '恢复'}启动项「${pending?.item.label ?? ''}」`}
        description={pending?.action === 'disable'
          ? `将停止「${pending.item.label}」开机自启，并把配置文件移到废纸篓。`
          : `将把「${pending?.item.label ?? ''}」的配置从废纸篓移回并重新加载。`}
        notice={pending?.action === 'disable'
          ? '部分应用可能会在下次打开时重新注册启动项；配置在废纸篓中可随时恢复。'
          : '请确认原位置没有同名文件。恢复后可在「系统设置 → 登录项」中核对。'}
        confirmLabel={pending?.action === 'disable' ? '确认禁用' : '确认恢复'}
        busy={!!busyLabel}
        onConfirm={() => void confirmAct()}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
