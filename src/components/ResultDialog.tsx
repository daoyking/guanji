import { useEffect } from 'react';

interface Props {
  open: boolean;
  title: string;
  /** 结果摘要，支持 \n 换行分段 */
  message: string;
  /** 失败项明细 */
  failures?: { label: string; reason: string }[];
  tone?: 'success' | 'error' | 'info';
  onClose: () => void;
}

/** 应用内结果反馈：替代浏览器原生 alert，统一暖米色风格。 */
export default function ResultDialog({ open, title, message, failures = [], tone = 'success', onClose }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const toneCls = tone === 'error'
    ? { icon: 'bg-red-100 text-red-600', box: 'border-red-200 bg-red-50 text-red-700' }
    : tone === 'info'
      ? { icon: 'bg-orange-100 text-orange-600', box: 'border-orange-200 bg-orange-50 text-orange-700' }
      : { icon: 'bg-emerald-100 text-emerald-600', box: 'border-emerald-200 bg-emerald-50 text-emerald-700' };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#2b2118]/50 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-[#e8ddce] bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="p-6">
          <div className="flex items-start gap-3">
            <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${toneCls.icon}`}>
              {tone === 'error' ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5"><path d="M12 8v5m0 3h.01" strokeLinecap="round" /><circle cx="12" cy="12" r="9" /></svg>
              ) : tone === 'info' ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5"><circle cx="12" cy="12" r="9" /><path d="M12 8v5m0 3h.01" strokeLinecap="round" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5"><path d="m5 13 4 4L19 7" strokeLinecap="round" strokeLinejoin="round" /></svg>
              )}
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-[#3d3228]">{title}</h3>
              <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-[#6b5c4b]">{message}</p>
            </div>
          </div>

          {failures.length > 0 && (
            <div className="mt-4 max-h-48 overflow-y-auto rounded-lg border border-[#efe5d7]">
              {failures.map((f, i) => (
                <div key={`${f.label}-${i}`} className="flex items-start gap-2 border-b border-[#f5efe6] px-3 py-2 last:border-b-0">
                  <span className="min-w-0 flex-1 truncate text-[11px] text-[#3d3228]" title={f.label}>{f.label}</span>
                  <span className="shrink-0 text-[10px] text-red-600">{f.reason}</span>
                </div>
              ))}
            </div>
          )}

          <div className={`mt-4 rounded-lg border px-3 py-2 text-[11px] leading-relaxed ${toneCls.box}`}>
            {tone === 'error' ? '操作未完成，可按需重试。' : '操作已记录到「历史」，可随时查看。'}
          </div>
        </div>

        <div className="flex justify-end border-t border-[#f0e8dc] px-6 py-4">
          <button onClick={onClose} className="rounded-lg bg-orange-600 px-5 py-2 text-xs font-semibold text-white hover:bg-orange-700">
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
