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

interface SunburstSegment {
  name: string;
  path: string;
  size_bytes: number;
  file_count: number;
  depth: number;
  start_angle: number;
  end_angle: number;
  inner_radius: number;
  outer_radius: number;
  color_index: number;
}

// 色板：按顶层分支取色，深浅交替，避免相邻块撞色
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
const SUN_SIZE = 760;
const SUN_CENTER = SUN_SIZE / 2;
const SUN_RADIUS = SUN_SIZE / 2 - 24;
const CENTER_HOLE = 0.14; // 中心信息圆占比

// 把 Rust 算好的角度/半径画成环形扇区 SVG path
function arcPath(s: SunburstSegment, hole = CENTER_HOLE): string {
  const ri = (hole + s.inner_radius * (1 - hole)) * SUN_RADIUS;
  const ro = (hole + s.outer_radius * (1 - hole)) * SUN_RADIUS;
  const a0 = s.start_angle - Math.PI / 2;
  const a1 = s.end_angle - Math.PI / 2;
  const large = s.end_angle - s.start_angle > Math.PI ? 1 : 0;
  const point = (r: number, a: number) =>
    `${(SUN_CENTER + r * Math.cos(a)).toFixed(2)},${(SUN_CENTER + r * Math.sin(a)).toFixed(2)}`;
  return `M ${point(ro, a0)} A ${ro.toFixed(2)},${ro.toFixed(2)} 0 ${large} 1 ${point(ro, a1)} ` +
    `L ${point(ri, a1)} A ${ri.toFixed(2)},${ri.toFixed(2)} 0 ${large} 0 ${point(ri, a0)} Z`;
}

type View = 'treemap' | 'sunburst';

export default function Storage() {
  const [tree, setTree] = useState<StorageNode | null>(null);
  const [rects, setRects] = useState<TreemapRect[]>([]);
  const [segments, setSegments] = useState<SunburstSegment[]>([]);
  const [threshold, setThreshold] = useState('100');
  const [depth, setDepth] = useState(3);
  const [view, setView] = useState<View>('treemap');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [drillPath, setDrillPath] = useState<string | null>(null);
  const [sunDrillPath, setSunDrillPath] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);

  const scan = async () => {
    setLoading(true);
    setError('');
    setDrillPath(null);
    setSunDrillPath(null);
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

  useEffect(() => { void scan(); }, []);

  // 旭日图随深度/下钻层级重算；不重跑 Spotlight 扫描
  useEffect(() => {
    if (!tree) return;
    const node = sunDrillPath ? findNode(tree, sunDrillPath) : tree;
    if (!node) return;
    void invoke<SunburstSegment[]>('sunburst_segments', {
      tree: node,
      maxDepth: depth,
      maxItems: 20,
    }).then(setSegments).catch((e) => setError(String(e)));
  }, [tree, depth, sunDrillPath]);

  // 矩形图下钻：选中目录的子节点重新布局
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

  const drillSun = (segment: SunburstSegment) => {
    if (!tree || segment.name.startsWith('其他')) return;
    const node = findNode(tree, segment.path);
    if (!node || node.children.length === 0) return;
    setHovered(null);
    setSunDrillPath(segment.path);
  };

  const sorted = useMemo(
    () => [...(view === 'sunburst' ? segments : rects)]
      .sort((a, b) => b.size_bytes - a.size_bytes),
    [view, rects, segments],
  );

  const hoverRect = view === 'treemap' ? rects.find(r => r.path === hovered) : undefined;
  const hoverSeg = view === 'sunburst' ? segments.find(s => s.path === hovered) : undefined;
  const hoveredInfo = hoverRect ?? hoverSeg;
  const activePath = view === 'sunburst' ? sunDrillPath : drillPath;
  const goBack = () => { if (view === 'sunburst') setSunDrillPath(null); else void back(); };
  const currentNode = tree && activePath ? findNode(tree, activePath) : null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">空间分析</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            基于 Spotlight 秒级扫描全盘，按目录聚合占用 · 矩形图 / 旭日图双视图
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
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
            onClick={() => void scan()}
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
        <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
          <div className="flex items-center gap-3 flex-wrap">
            <h3 className="text-lg font-medium text-gray-900 dark:text-white">
              {activePath ? (
                <>
                  <button onClick={goBack} className="text-blue-600 hover:text-blue-700 dark:text-blue-400">← 返回</button>
                  <span className="ml-2 text-sm text-gray-500 dark:text-gray-400 truncate" title={activePath}>{activePath}</span>
                </>
              ) : (
                view === 'sunburst' ? '磁盘旭日图' : '磁盘占用地图'
              )}
            </h3>
            <div className="flex rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
              {(['treemap', 'sunburst'] as const).map((v) => (
                <button
                  key={v}
                  onClick={() => { setView(v); setHovered(null); }}
                  className={`px-3 py-1 text-xs transition-colors ${
                    view === v
                      ? 'bg-blue-600 text-white'
                      : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                  }`}
                >
                  {v === 'treemap' ? '矩形图' : '旭日图'}
                </button>
              ))}
            </div>
            {view === 'sunburst' && (
              <label className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                层级
                <input
                  type="range" min={1} max={4} value={depth}
                  onChange={e => setDepth(Number(e.target.value))}
                  className="w-24 accent-blue-600"
                />
                <span className="w-4 text-center">{depth}</span>
              </label>
            )}
          </div>
          {hoveredInfo && (
            <span className="text-sm text-gray-600 dark:text-gray-300">
              <span className="font-medium">{hoveredInfo.name}</span> · {formatSize(hoveredInfo.size_bytes)} · {hoveredInfo.file_count} 文件
            </span>
          )}
        </div>

        {loading ? (
          <div className="flex items-center justify-center h-96 text-gray-500">扫描中，通常不到 1 秒...</div>
        ) : view === 'sunburst' ? (
          segments.length === 0 ? (
            <div className="flex items-center justify-center h-96 text-gray-500 text-sm">没有符合层级条件的大文件</div>
          ) : (
            <div className="relative mx-auto w-full max-w-[760px]" style={{ aspectRatio: '1 / 1' }}>
              <svg viewBox={`0 0 ${SUN_SIZE} ${SUN_SIZE}`} className="absolute inset-0 w-full h-full">
                {segments.map((s, i) => {
                  const color = PALETTE[s.color_index % PALETTE.length];
                  const dim = hovered && hovered !== s.path;
                  const span = s.end_angle - s.start_angle;
                  const mid = (s.start_angle + s.end_angle) / 2 - Math.PI / 2;
                  const rMid = (CENTER_HOLE + (s.inner_radius + s.outer_radius) / 2 * (1 - CENTER_HOLE)) * SUN_RADIUS;
                  const labelX = SUN_CENTER + rMid * Math.cos(mid);
                  const labelY = SUN_CENTER + rMid * Math.sin(mid);
                  const showLabel = span > 0.22 && s.depth <= 1;
                  return (
                    <g
                      key={`${s.path}-${i}`}
                      onMouseEnter={() => setHovered(s.path)}
                      onMouseLeave={() => setHovered(null)}
                      onClick={() => drillSun(s)}
                      className={s.name.startsWith('其他') ? '' : 'cursor-pointer'}
                    >
                      <path
                        d={arcPath(s)}
                        fill={color}
                        opacity={dim ? 0.45 : Math.max(0.55, 0.95 - s.depth * 0.12)}
                        stroke="var(--card-bg, #ffffff)"
                        strokeWidth={1.5}
                        className="transition-opacity"
                      />
                      {showLabel && !dim && (
                        <text
                          x={labelX} y={labelY}
                          fill="white" fontSize={s.depth === 0 ? 13 : 11} fontWeight="600"
                          textAnchor={Math.cos(mid) > 0 ? 'start' : 'end'}
                          dominantBaseline="middle"
                          className="pointer-events-none"
                          style={{ textShadow: '0 1px 3px rgba(0,0,0,.45)' }}
                        >
                          {s.name.length > 12 ? `${s.name.slice(0, 11)}…` : s.name}
                        </text>
                      )}
                    </g>
                  );
                })}
                <circle
                  cx={SUN_CENTER} cy={SUN_CENTER} r={CENTER_HOLE * SUN_RADIUS - 6}
                  fill="currentColor" className="text-gray-50 dark:text-gray-900"
                />
                <text x={SUN_CENTER} y={SUN_CENTER - 6} textAnchor="middle" className="fill-gray-800 dark:fill-gray-100" fontSize="13" fontWeight="700">
                  {currentNode ? (currentNode.name.length > 12 ? `${currentNode.name.slice(0, 11)}…` : currentNode.name) : '全部'}
                </text>
                <text x={SUN_CENTER} y={SUN_CENTER + 15} textAnchor="middle" className="fill-gray-500 dark:fill-gray-400" fontSize="11">
                  {formatSize(currentNode?.size_bytes ?? tree?.size_bytes ?? 0)}
                </text>
              </svg>
            </div>
          )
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
                    onClick={() => void drill(r.path)}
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
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">
          {view === 'sunburst' ? '当前层级占用排行' : '占用排行'}
        </h3>
        <div className="space-y-2">
          {sorted.map((r, i) => (
            <button
              key={`${r.path}-${i}`}
              onClick={() => view === 'sunburst' ? drillSun(r as SunburstSegment) : void drill(r.path)}
              className="w-full flex items-center gap-3 p-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-left"
            >
              <span className="w-6 h-6 rounded flex items-center justify-center text-white text-xs font-bold shrink-0"
                style={{ background: PALETTE[(view === 'sunburst' ? (r as SunburstSegment).color_index : i) % PALETTE.length] }}>
                {i + 1}
              </span>
              <span className="flex-1 min-w-0 truncate text-sm text-gray-900 dark:text-white" title={r.path}>{r.name}</span>
              <span className="text-xs text-gray-400 dark:text-gray-500 shrink-0">{r.file_count} 文件</span>
              <span className="text-sm font-medium text-gray-900 dark:text-white shrink-0 w-20 text-right">{formatSize(r.size_bytes)}</span>
              <span className="w-24 bg-gray-100 dark:bg-gray-700 rounded-full h-2 overflow-hidden shrink-0">
                <span className="block h-full rounded-full" style={{
                  width: `${Math.max(2, (r.size_bytes / (sorted[0]?.size_bytes || 1)) * 100)}%`,
                  background: PALETTE[(view === 'sunburst' ? (r as SunburstSegment).color_index : i) % PALETTE.length],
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
