import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface Fact {
  label: string;
  value: string;
}

interface ExplainResult {
  kind: string;
  id: string;
  title: string;
  facts: Fact[];
  note: string;
  answer: string;
  /** "ai" | "facts" */
  source: string;
}

export type InsightKind = 'startup' | 'clean' | 'privacy' | 'file';

interface Props {
  kind: InsightKind;
  id: string;
  /** 用于无障碍与提示，不参与请求 */
  label?: string;
  /** compact = 仅图标按钮，用于密集列表 */
  compact?: boolean;
}

/**
 * 条目级 AI 解读：先取本机实测事实，再由模型解读；模型不可用时自动降级为事实清单。
 * 结果按 (kind,id) 缓存在组件内，重复展开不重复请求。
 */
export default function ItemInsight({ kind, id, label, compact = false }: Props) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ExplainResult | null>(null);
  const [showFacts, setShowFacts] = useState(false);

  const load = async () => {
    if (result || loading) return;
    setLoading(true);
    setError('');
    try {
      setResult(await invoke<ExplainResult>('explain_item_ai', { kind, id }));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) void load();
  };

  return (
    <div className="mt-2">
      <button
        onClick={toggle}
        aria-expanded={open}
        aria-label={`解读${label ?? id}`}
        className={`inline-flex items-center gap-1.5 rounded-md border text-xs font-medium transition-all ${
          open
            ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
            : 'border-gray-200 bg-white text-gray-600 hover:border-indigo-300 hover:text-indigo-600 dark:border-gray-600 dark:bg-gray-700/40 dark:text-gray-300 dark:hover:border-indigo-600 dark:hover:text-indigo-300'
        } ${compact ? 'px-2 py-1' : 'px-2.5 py-1.5'}`}
      >
        <span aria-hidden>✦</span>
        {!compact && <span>AI 解读</span>}
        <span className={`text-[10px] transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden>⌄</span>
      </button>

      {open && (
        <div className="mt-2 rounded-lg border border-indigo-100 bg-gradient-to-br from-indigo-50/70 to-white p-3.5 dark:border-indigo-900/40 dark:from-indigo-900/20 dark:to-gray-800/40">
          {loading && (
            <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-indigo-300 border-t-indigo-600" />
              正在读取本机实测信息并生成解读…
            </div>
          )}

          {error && (
            <div className="text-xs text-red-600 dark:text-red-400">
              解读失败：{error}
              <button onClick={() => void load()} className="ml-2 underline hover:no-underline">重试</button>
            </div>
          )}

          {result && !loading && (
            <>
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold tracking-wide text-indigo-700 dark:text-indigo-300">
                  {result.title}
                </span>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    result.source === 'ai'
                      ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/50 dark:text-indigo-300'
                      : 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-400'
                  }`}
                  title={result.source === 'ai' ? '由当前所选模型生成' : '模型不可用，展示本机实测事实'}
                >
                  {result.source === 'ai' ? '✦ AI 解读' : '事实清单 · 已降级'}
                </span>
              </div>

              <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-gray-700 dark:text-gray-200">
                {result.answer}
              </p>

              <button
                onClick={() => setShowFacts((v) => !v)}
                className="mt-2.5 flex items-center gap-1 text-[11px] text-gray-500 hover:text-indigo-600 dark:text-gray-400 dark:hover:text-indigo-300"
              >
                <span className={`transition-transform ${showFacts ? 'rotate-90' : ''}`} aria-hidden>▸</span>
                {showFacts ? '收起' : '查看'}本机实测事实（{result.facts.length} 项）
              </button>

              {showFacts && (
                <dl className="mt-2 divide-y divide-gray-200/70 rounded-md border border-gray-200/70 bg-white/60 dark:divide-gray-700 dark:border-gray-700 dark:bg-gray-900/30">
                  {result.facts.map((f, i) => (
                    <div key={`${f.label}-${i}`} className="flex gap-3 px-2.5 py-1.5 text-[11px]">
                      <dt className="w-20 shrink-0 text-gray-500 dark:text-gray-400">{f.label}</dt>
                      <dd className="min-w-0 break-all font-mono text-gray-700 dark:text-gray-200">{f.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
