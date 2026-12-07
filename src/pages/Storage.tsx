import { useState, useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface StorageNode {
  name: string;
  path: string;
  size_bytes: number;
  file_count: number;
  children: StorageNode[];
}

interface TreemapRect {
  name: string;
  path: string;
  size_bytes: number;
  file_count: number;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
}

// 色板：按大小排名取色，深浅交替，避免相邻块撞色
const PALETTE = [
  '#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4',
  '#6366f1', '#a855f7', '#ef4444', '#14b8a6', '#f97316', '#84cc16',
];

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

// 从根节点中按 path 找到目标节点
function findNode(root: StorageNode, path: string): StorageNode | null {
  if (root.path === path) return root;
  for (const child of root.children) {
    const found = findNode(child, path);
    if (found) return found;
  }
  return null;
}

const W = 1000;
const H = 560;

export default function Storage() {
  const [tree, setTree] = useState<StorageNode | null>(null);
  const [rects, setRects] = useState<TreemapRect[]>([]);
  const [threshold, setThreshold] = useState('100');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [drillPath, setDrillPath] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);

  const scan = async () => {
    setLoading(true);
    setError('');
    setDrillPath(null);
    try {
      const t = await invoke<StorageNode>('scan_storage_tree', {
        thresholdMb: Number(threshold) || 100,
        maxDepth: 4,
      });
      const r = await invoke<TreemapRect[]>('storage_treemap', { tree: t, maxItems: 60 });
      setTree(t);
      setRects(r);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { scan(); }, []);

  // 下钻：选中目录的子节点重新布局（调后端算 squarified，保持一致）
  const drill = async (nodePath: string) => {
    if (!tree) return;
    const node = findNode(tree, nodePath);
    if (!node || node.children.length === 0) return;
    try {
      const r = await invoke<TreemapRect[]>('storage_treemap', { tree: node, maxItems: 60 });
      setRects(r);
      setDrillPath(nodePath);
    } catch (e) {
      setError(String(e));
    }
  };

  const back = async () => {
    if (!tree) return;
    const r = await invoke<TreemapRect[]>('storage_treemap', { tree, maxItems: 60 });
    setRects(r);
    setDrillPath(null);
  };

  const sorted = useMemo(
    () => [...rects].sort((a, b) => b.size_bytes - a.size_bytes),
    [rects],
  );

  const hoverRect = rects.find(r => r.path === hovered);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">空间分析</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            基于 Spotlight 秒级扫描全盘，按目录聚合占用 · 点击色块下钻
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-sm text-gray-500 dark:text-gray-400">阈值</label>
          <select
            value={threshold}
            onChange={e => setThreshold(e.target.value)}
            className="px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm"
          >
            {['10', '50', '100', '500', '1000', '5000'].map(v => (
              <option key={v} value={v}>{Number(v) >= 1000 ? `${Number(v) / 1000} GB` : `${v} MB`}</option>
            ))}
          </select>
          <button
            onClick={scan}
            disabled={loading}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? '扫描中...' : '重新扫描'}
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {tree && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <StatBox title="已索引大小" value={formatSize(tree.size_bytes)} description={`${threshold} MB 以上文件`} icon="💾" />
          <StatBox title="文件总数" value={String(tree.file_count)} description="符合阈值的文件" icon="📄" />
          <StatBox title="顶层目录" value={String(tree.children.length)} description="点击色块可下钻" icon="📁" />
        </div>
      )}

      <div className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-medium text-gray-900 dark:text-white flex items-center gap-2">
            {drillPath ? (
              <>
                <button onClick={back} className="text-blue-600 hover:text-blue-700 dark:text-blue-400">← 返回</button>
                <span className="text-sm text-gray-500 dark:text-gray-400 truncate" title={drillPath}>{drillPath}</span>
              </>
            ) : (
              '磁盘占用地图'
            )}
          </h3>
          {hoverRect && (
            <span className="text-sm text-gray-600 dark:text-gray-300">
              <span className="font-medium">{hoverRect.name}</span> · {formatSize(hoverRect.size_bytes)} · {hoverRect.file_count} 文件
            </span>
          )}
        </div>

        {loading ? (
          <div className="flex items-center justify-center h-96 text-gray-500">扫描中，通常不到 1 秒...</div>
        ) : rects.length === 0 ? (
          <div className="flex items-center justify-center h-96 text-gray-500 text-sm">没有符合条件的大文件</div>
        ) : (
          <div className="relative w-full overflow-hidden rounded-lg" style={{ aspectRatio: `${W} / ${H}` }}>
            <svg viewBox={`0 0 ${W} ${H}`} className="absolute inset-0 w-full h-full">
              {rects.map((r, i) => {
                const pad = 2;
                const x = r.x * W + pad;
                const y = r.y * H + pad;
                const w = Math.max(0, r.w * W - pad * 2);
                const h = Math.max(0, r.h * H - pad * 2);
                const color = PALETTE[i % PALETTE.length];
                const showLabel = w > 60 && h > 32;
                return (
                  <g
                    key={`${r.path}-${i}`}
                    onMouseEnter={() => setHovered(r.path)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => drill(r.path)}
                    className="cursor-pointer"
                  >
                    <rect x={x} y={y} width={w} height={h} rx={4} fill={color}
                      opacity={hovered && hovered !== r.path ? 0.55 : 0.92}
                      className="transition-opacity" />
                    {showLabel && (
                      <>
                        <text x={x + 10} y={y + 22} fill="white" fontSize="14" fontWeight="600"
                          className="pointer-events-none" style={{ textShadow: '0 1px 2px rgba(0,0,0,.3)' }}>
                          {r.name.length > 18 ? r.name.slice(0, 17) + '…' : r.name}
                        </text>
                        <text x={x + 10} y={y + 40} fill="white" fontSize="12" opacity="0.9"
                          className="pointer-events-none" style={{ textShadow: '0 1px 2px rgba(0,0,0,.3)' }}>
                          {formatSize(r.size_bytes)}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">占用排行</h3>
        <div className="space-y-2">
          {sorted.map((r, i) => (
            <button
              key={`${r.path}-${i}`}
              onClick={() => drill(r.path)}
              className="w-full flex items-center gap-3 p-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-left"
            >
              <span className="w-6 h-6 rounded flex items-center justify-center text-white text-xs font-bold shrink-0"
                style={{ background: PALETTE[i % PALETTE.length] }}>{i + 1}</span>
              <span className="flex-1 min-w-0 truncate text-sm text-gray-900 dark:text-white" title={r.path}>{r.name}</span>
              <span className="text-xs text-gray-400 dark:text-gray-500 shrink-0">{r.file_count} 文件</span>
              <span className="text-sm font-medium text-gray-900 dark:text-white shrink-0 w-20 text-right">{formatSize(r.size_bytes)}</span>
              <span className="w-24 bg-gray-100 dark:bg-gray-700 rounded-full h-2 overflow-hidden shrink-0">
                <span className="block h-full rounded-full" style={{
                  width: `${Math.max(2, (r.size_bytes / (sorted[0]?.size_bytes || 1)) * 100)}%`,
                  background: PALETTE[i % PALETTE.length],
                }} />
              </span>
            </button>
          ))}
        </div>
      </div>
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
