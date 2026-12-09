import { useEffect } from 'react';

export interface ConfirmAction {
  label: string;
  onClick: () => void;
  tone?: 'primary' | 'danger';
  disabled?: boolean;
}

interface Props {
  open: boolean;
  title: string;
  /** 一句话说明：将做什么、数量、影响范围 */
  description: string;
  /** 顶部图标下的强调指标（可选） */
  stats?: { label: string; value: string; tone?: 'default' | 'warn' | 'good' }[];
  /** 危险操作的醒目提示条 */
  notice?: string;
  /** 详情列表（如将删除的文件） */
  details?: { title: string; hint?: string; items: { label: string; sub?: string; right?: string }[]; empty?: string };
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** 额外的自定义按钮（如「仅本次」） */
  extraActions?: ConfirmAction[];
}

/** 应用内确认面板：替代浏览器原生 confirm，统一暖米色 + 橙色风格。
 *  支持 Esc 关闭、点遮罩关闭，危险操作用橙色实心按钮 + 提醒条。 */
export default function ConfirmDialog({
  open, title, description, stats, notice, details,
  confirmLabel = '确认', cancelLabel = '取消', tone = 'primary',
  busy = false, onConfirm, onCancel, extraActions,
}: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const danger = tone === 'danger';
  const accentIcon = danger ? (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5 text-orange-600">
      <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5 text-orange-600">
      <circle cx="12" cy="12" r="9" /><path d="M12 8v5m0 3h.01" strokeLinecap="round" />
    </svg>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#2b2118]/50 p-4 backdrop-blur-sm"
      onClick={() => { if (!busy) onCancel(); }}
      role="presentation"
    >
      <div
        className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[#e8ddce] bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-6 pb-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100">{accentIcon}</div>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-[#3d3228]">{title}</h3>
              <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-[#9a8a76]">{description}</p>
            </div>
          </div>

          {stats && stats.length > 0 && (
            <div className={`mt-5 grid gap-3 ${stats.length === 1 ? 'grid-cols-1' : stats.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
              {stats.map((s, i) => (
                <div
                  key={`${s.label}-${i}`}
                  className={`rounded-xl p-3 ${s.tone === 'warn' ? 'bg-orange-50' : s.tone === 'good' ? 'bg-green-50' : 'bg-[#faf4ea]'}`}
                >
                  <p className={`text-[11px] ${s.tone === 'warn' ? 'text-orange-700' : s.tone === 'good' ? 'text-green-700' : 'text-[#9a8a76]'}`}>{s.label}</p>
                  <p className={`mt-1 text-xl font-semibold ${s.tone === 'warn' ? 'text-orange-700' : s.tone === 'good' ? 'text-green-700' : 'text-[#3d3228]'}`}>{s.value}</p>
                </div>
              ))}
            </div>
          )}

          {details && (
            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between">
                <p className="text-xs font-semibold text-[#3d3228]">{details.title}</p>
                {details.hint && <span className="text-[10px] text-[#b0a08b]">{details.hint}</span>}
              </div>
              <div className="overflow-hidden rounded-lg border border-[#efe5d7]">
                {details.items.length === 0 ? (
                  <div className="bg-[#faf4ea] px-3 py-2 text-[11px] text-[#9a8a76]">{details.empty ?? '无'}</div>
                ) : details.items.map((it, i) => (
                  <div key={`${it.label}-${i}`} className="flex items-center gap-3 border-b border-[#f5efe6] px-3 py-2 last:border-b-0">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-[#3d3228]">{it.label}</span>
                      {it.sub && <span className="block truncate text-[10px] text-[#a08e7a]" title={it.sub}>{it.sub}</span>}
                    </span>
                    {it.right && <span className="shrink-0 text-[11px] text-[#6b5c4b]">{it.right}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {notice && (
          <div className="shrink-0 px-6 pb-3">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] leading-relaxed text-emerald-700">
              {notice}
            </div>
          </div>
        )}

        <div className="flex shrink-0 flex-wrap justify-end gap-3 border-t border-[#f0e8dc] px-6 py-4">
          {extraActions?.map((a) => (
            <button
              key={a.label}
              onClick={a.onClick}
              disabled={a.disabled || busy}
              className="rounded-lg border border-[#e4d7c5] bg-white px-3 py-2 text-xs text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-40"
            >
              {a.label}
            </button>
          ))}
          <button
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg px-4 py-2 text-xs text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-40"
          >
            {cancelLabel}
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className={`rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 ${
              danger ? 'bg-orange-600 hover:bg-orange-700' : 'bg-[#3d3228] hover:bg-[#2b2118]'
            }`}
          >
            {busy ? '处理中...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
