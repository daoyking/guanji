import { useState, useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ConfirmDialog from '../components/ConfirmDialog';
import ResultDialog from '../components/ResultDialog';

interface ManagerInfo {
  id: string;
  name: string;
  icon: string;
  available: boolean;
  version: string;
  binary: string;
  root: string;
  hint: string;
}

interface PackageEntry {
  id: string;
  manager: string;
  kind: string;
  name: string;
  version: string;
  size_mb: number;
  path: string;
  removable: boolean;
}

interface ScanResult {
  manager: string;
  packages: PackageEntry[];
  root: string;
  error: string;
}

interface UninstallResult {
  ok: string[];
  failed: { name: string; reason: string }[];
  message: string;
}

interface DialogState {
  title: string;
  message: string;
  tone: 'success' | 'error' | 'info';
  failures?: { label: string; reason: string }[];
}

const kindLabels: Record<string, string> = {
  formula: 'Formula',
  cask: 'Cask',
  global: '全局包',
  package: 'Python 包',
  binary: '命令行工具',
};

const formatSize = (mb: number) =>
  mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`;

export default function Packages() {
  const [managers, setManagers] = useState<ManagerInfo[]>([]);
  const [active, setActive] = useState('brew');
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loadingManagers, setLoadingManagers] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [loadError, setLoadError] = useState('');

  const loadManagers = async () => {
    setLoadingManagers(true);
    setLoadError('');
    try {
      const list = await invoke<ManagerInfo[]>('list_package_managers');
      setManagers(list);
      const first = list.find((m) => m.available);
      if (first) setActive(first.id);
    } catch (e) {
      setLoadError(String(e));
    } finally {
      setLoadingManagers(false);
    }
  };

  const loadPackages = async (manager: string) => {
    setScanning(true);
    setLoadError('');
    try {
      const result = await invoke<ScanResult>('scan_packages', { manager });
      setScan(result);
      setSelected(new Set());
      if (result.error && result.packages.length === 0) setLoadError(result.error);
    } catch (e) {
      setLoadError(String(e));
      setScan(null);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    void loadManagers();
  }, []);

  useEffect(() => {
    if (!loadingManagers) void loadPackages(active);
  }, [active, loadingManagers]);

  const manager = managers.find((m) => m.id === active);
  const packages = scan?.packages ?? [];

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return packages.filter((p) =>
      !q || p.name.toLowerCase().includes(q) || p.version.includes(q) || p.kind.toLowerCase().includes(q)
    );
  }, [packages, keyword]);

  const selectedPackages = packages.filter((p) => selected.has(p.id) && p.removable);
  const selectedMb = selectedPackages.reduce((s, p) => s + p.size_mb, 0);
  const totalMb = packages.reduce((s, p) => s + p.size_mb, 0);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => prev.size === filtered.length
      ? new Set()
      : new Set(filtered.map((p) => p.id)));
  };

  const doUninstall = async () => {
    if (!selectedPackages.length) return;
    setUninstalling(true);
    try {
      const result = await invoke<UninstallResult>('uninstall_packages', {
        manager: active,
        items: selectedPackages.map((p) => ({ name: p.name, kind: p.kind })),
      });
      setDialog({
        title: result.failed.length ? '部分卸载失败' : '卸载完成',
        message: result.message,
        tone: result.failed.length ? 'info' : 'success',
        failures: result.failed.map((f) => ({ label: f.name, reason: f.reason })),
      });
      setConfirmOpen(false);
      await loadPackages(active);
    } catch (e) {
      setDialog({ title: '卸载失败', message: String(e), tone: 'error' });
      setConfirmOpen(false);
    } finally {
      setUninstalling(false);
    }
  };

  const switchManager = (id: string) => {
    if (id === active) return;
    setActive(id);
    setKeyword('');
  };

  return (
    <div className="flex min-h-0 flex-col gap-4 pb-24">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold text-[#3d3228]">包管理器管理</h2>
          <p className="mt-0.5 text-xs text-[#9a8a76]">
            查看并管理 Homebrew / Node / Python / Rust 安装的包 · 只读扫描，卸载需确认
          </p>
        </div>
        <button
          onClick={() => void loadManagers()}
          disabled={loadingManagers}
          className="rounded-lg border border-[#e4d7c5] bg-white px-3.5 py-1.5 text-xs font-medium text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-50"
        >
          {loadingManagers ? '检测中...' : '重新检测'}
        </button>
      </div>

      {loadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          {loadError}
        </div>
      )}

      {/* 工具状态卡 */}
      <div className="grid grid-cols-4 gap-3">
        {managers.map((m) => (
          <button
            key={m.id}
            onClick={() => switchManager(m.id)}
            className={`rounded-xl border p-3.5 text-left transition-colors ${
              active === m.id
                ? 'border-orange-300 bg-orange-50/70'
                : 'border-[#e8ddce] bg-white hover:bg-[#faf7f2]'
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="text-lg leading-none">{m.icon}</span>
              <span className={`min-w-0 flex-1 truncate text-xs font-semibold ${active === m.id ? 'text-orange-800' : 'text-[#3d3228]'}`}>
                {m.name}
              </span>
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${m.available ? 'bg-emerald-500' : 'bg-gray-300'}`} />
            </div>
            <p className="mt-2 truncate text-[10px] text-[#9a8a76]" title={m.version}>
              {m.available ? m.version : '未检测到'}
            </p>
            <p className="mt-0.5 truncate text-[10px] text-[#b0a08b]" title={m.hint}>{m.hint}</p>
          </button>
        ))}
      </div>

      {/* 当前工具路径与统计 */}
      {manager?.available && (
        <div className="flex items-center gap-4 rounded-lg border border-[#efe5d7] bg-[#fdfaf5] px-3 py-2 text-[11px] text-[#6b5c4b]">
          <span className="shrink-0">安装位置</span>
          <span className="min-w-0 flex-1 truncate" title={manager.root}>{manager.root || '—'}</span>
          <span className="shrink-0">{packages.length} 个包</span>
          <span className="shrink-0">共 {formatSize(totalMb)}</span>
        </div>
      )}

      {/* 搜索与全选 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={toggleAll}
          disabled={filtered.length === 0}
          className="rounded-md border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#6b5c4b] hover:bg-[#faf4ea] disabled:opacity-40"
        >
          {selected.size === filtered.length && filtered.length > 0 ? '取消全选' : '全选当前结果'}
        </button>
        <div className="ml-auto">
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索包名 / 版本 / 类型"
            className="w-64 rounded-lg border border-[#e4d7c5] bg-white px-3 py-1.5 text-xs text-[#3d3228] placeholder:text-[#b0a08b]"
          />
        </div>
      </div>

      {/* 包列表 */}
      <div className="min-h-[380px] flex-1 overflow-hidden rounded-xl border border-[#e8ddce] bg-white">
        <div className="flex items-center border-b border-[#efe5d7] bg-[#fdfaf5] px-4 py-2 text-[11px] text-[#9a8a76]">
          <span className="w-8" />
          <span className="flex-1">包名</span>
          <span className="w-32">类型</span>
          <span className="w-28">版本</span>
          <span className="w-24 text-right">占用</span>
        </div>
        <div className="max-h-[540px] overflow-y-auto">
          {scanning && <p className="py-16 text-center text-xs text-[#9a8a76]">正在扫描 {manager?.name ?? active} 的包…</p>}
          {!scanning && !manager?.available && (
            <p className="py-16 text-center text-xs text-[#9a8a76]">未检测到该包管理器，请确认已安装并重启棱镜</p>
          )}
          {!scanning && manager?.available && filtered.length === 0 && (
            <p className="py-16 text-center text-xs text-[#9a8a76]">
              {keyword ? '没有匹配的包' : '未发现已安装的包'}
            </p>
          )}
          {!scanning && filtered.map((p) => (
            <div key={p.id} className={`flex items-center border-b border-[#f5efe6] px-4 py-2 text-xs last:border-b-0 ${selected.has(p.id) ? 'bg-orange-50/50' : ''}`}>
              <span className="w-8">
                <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)} className="h-4 w-4 accent-orange-600" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-[#3d3228]" title={p.path}>{p.name}</span>
                <span className="block truncate text-[10px] text-[#a08e7a]" title={p.path}>{p.path}</span>
              </span>
              <span className="w-32">
                <span className="rounded bg-[#f3f0ea] px-2 py-0.5 text-[10px] text-[#6b5c4b]">
                  {kindLabels[p.kind] ?? p.kind}
                </span>
              </span>
              <span className="w-28 truncate text-[#6b5c4b]" title={p.version}>{p.version || '—'}</span>
              <span className="w-24 text-right font-medium text-[#3d3228]">
                {p.size_mb > 0 ? formatSize(p.size_mb) : '—'}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* 底部固定操作条 */}
      <div className="fixed bottom-0 left-44 right-0 z-20 flex items-center gap-4 border-t border-[#e8ddce] bg-[#fffdf9]/95 px-5 py-3 backdrop-blur">
        <span className="text-xs text-[#6b5c4b]">已选择 <b className="text-[#3d3228]">{selectedPackages.length}</b> 个包</span>
        <span className="text-xs text-[#6b5c4b]">可释放约 <b className="text-orange-700">{formatSize(selectedMb)}</b></span>
        <button onClick={() => setSelected(new Set())} className="ml-4 text-xs text-[#9a8a76] hover:text-[#6b5c4b]">清除选择</button>
        <button
          onClick={() => setConfirmOpen(true)}
          disabled={selectedPackages.length === 0}
          className="ml-auto rounded-lg bg-orange-600 px-5 py-2 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-40"
        >
          卸载选中包
        </button>
      </div>

      {/* 卸载确认 */}
      <ConfirmDialog
        open={confirmOpen}
        title={`确认卸载 ${selectedPackages.length} 个包`}
        description={`将调用 ${manager?.name ?? active} 的卸载命令移除选中的包。此操作不可撤销，如需使用需重新安装。`}
        stats={[
          { label: '选中包数', value: String(selectedPackages.length) },
          { label: '可释放空间', value: formatSize(selectedMb), tone: 'warn' },
        ]}
        details={{
          title: '将卸载以下包',
          hint: `${manager?.name ?? active}`,
          items: selectedPackages.slice(0, 20).map((p) => ({
            label: p.name,
            sub: p.kind,
            right: p.version,
          })),
          empty: '无',
        }}
        notice="卸载命令由棱镜按白名单构造，不会删除包的配置文件与用户数据。"
        confirmLabel="确认卸载"
        tone="danger"
        busy={uninstalling}
        onConfirm={() => void doUninstall()}
        onCancel={() => setConfirmOpen(false)}
      />

      {/* 结果反馈 */}
      <ResultDialog
        open={dialog !== null}
        title={dialog?.title ?? ''}
        message={dialog?.message ?? ''}
        tone={dialog?.tone}
        failures={dialog?.failures}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
