import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import ResultDialog from '../components/ResultDialog';

interface MemoryItem {
  id: number;
  content: string;
  created_at: string;
}

interface AutoCleanReport {
  ran: boolean;
  reason: string;
  threshold_gb: number;
  candidates: string[];
  cleaned: string[];
  skipped: { name: string; reason: string }[];
  freed_bytes: number;
  message: string;
  checked_at: string;
}

interface SettingsProps {
  isDark: boolean;
  onToggleTheme: (dark: boolean) => void;
}

export default function Settings({ isDark, onToggleTheme }: SettingsProps) {
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [newNote, setNewNote] = useState('');
  const [autoStart, setAutoStart] = useState(false);
  const [notifPermission, setNotifPermission] = useState<'unauthorized' | 'authorized'>('unauthorized');
  const [autoMode, setAutoMode] = useState<'ask' | 'safe' | 'all'>('safe');
  const [autoMsg, setAutoMsg] = useState('');
  const [autoCleanEnabled, setAutoCleanEnabled] = useState(true);
  const [autoCleanThreshold, setAutoCleanThreshold] = useState('3');
  const [autoCleanMsg, setAutoCleanMsg] = useState('');
  const [autoCleanReport, setAutoCleanReport] = useState<AutoCleanReport | null>(null);
  const [dialog, setDialog] = useState<{ title: string; message: string; tone: 'success' | 'error' | 'info' } | null>(null);

  useEffect(() => {
    loadMemories();
    checkNotificationPermission();
    loadAutoSettings();
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<AutoCleanReport>('auto-clean://done', (event) => {
      setAutoCleanReport(event.payload);
    })
      .then((fn) => { unlisten = fn; })
      .catch(() => { /* 事件不可用时保持上次读取的静态结果 */ });
    return () => { unlisten?.(); };
  }, []);

  const loadAutoSettings = async () => {
    try {
      const mode = await invoke<string>('get_setting', { key: 'agent_auto_mode' });
      if (mode === 'safe' || mode === 'all' || mode === 'ask') setAutoMode(mode);
      const enabled = await invoke<string>('get_setting', { key: 'auto_clean_enabled' });
      setAutoCleanEnabled(enabled !== 'false' && enabled !== '0');
      const threshold = await invoke<string>('get_setting', { key: 'auto_clean_threshold_gb' });
      if (threshold) setAutoCleanThreshold(threshold);
      const report = await invoke<string>('get_setting', { key: 'auto_clean_last_report' });
      if (report) {
        try { setAutoCleanReport(JSON.parse(report) as AutoCleanReport); } catch { /* 忽略损坏的历史结果 */ }
      }
    } catch { /* 首次运行无配置，保持默认 */ }
  };

  const saveAutoCleanEnabled = async (enabled: boolean) => {
    setAutoCleanEnabled(enabled);
    await invoke('set_setting', {
      key: 'auto_clean_enabled',
      value: enabled ? 'true' : 'false',
    });
    setAutoCleanMsg(enabled ? '已开启：每天最多自动清理一次低风险缓存' : '已关闭自动清理');
  };

  const saveAutoCleanThreshold = async () => {
    const gb = Number(autoCleanThreshold);
    if (!Number.isFinite(gb) || gb < 0.5 || gb > 100) {
      setAutoCleanMsg('阈值需在 0.5 ~ 100 GB 之间');
      return;
    }
    const normalized = String(gb);
    setAutoCleanThreshold(normalized);
    await invoke('set_setting', { key: 'auto_clean_threshold_gb', value: normalized });
    setAutoCleanMsg(`阈值已保存为 ${normalized} GB，下次检查生效`);
  };

  const saveAutoMode = async (mode: 'ask' | 'safe' | 'all') => {
    setAutoMode(mode);
    await invoke('set_setting', { key: 'agent_auto_mode', value: mode });
    setAutoMsg('已保存，下次对话立即生效');
  };

  const loadMemories = async () => {
    try {
      const list = await invoke<MemoryItem[]>('list_memories');
      setMemories(list);
    } catch (e) {
      console.error(e);
    }
  };

  const addMemory = async () => {
    if (!newNote.trim()) return;
    try {
      await invoke<number>('add_memory', { content: newNote });
      setNewNote('');
      await loadMemories();
    } catch (e) {
      setDialog({ title: '操作失败', message: String(e), tone: 'error' });
    }
  };

  const deleteMemory = async (id: number) => {
    try {
      await invoke<void>('delete_memory', { id });
      await loadMemories();
    } catch (e) {
      setDialog({ title: '操作失败', message: String(e), tone: 'error' });
    }
  };

  const checkNotificationPermission = async () => {
    try {
      const perm = await invoke<string>('check_notification_permission');
      setNotifPermission(perm === 'granted' ? 'authorized' : 'unauthorized');
    } catch {
      setNotifPermission('unauthorized');
    }
  };

  const requestPermission = () => {
    window.open('x-apple.systempreferences:com.apple.preference.notifications', '_blank');
  };

  const sendTestNotification = async () => {
    try {
      await invoke('send_notification', { title: '棱镜测试', body: '这是一条测试通知' });
    } catch (e) {
      setDialog({ title: '操作失败', message: String(e), tone: 'error' });
    }
  };

  const handleToggleTheme = async (dark: boolean) => {
    onToggleTheme(dark);
    await invoke('set_setting', { key: 'theme', value: dark ? 'dark' : 'light' });
  };

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">设置</h2>

      {/* Appearance */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">外观</h3>
        <div className="flex items-center justify-between">
          <span className="text-gray-600 dark:text-gray-400">深色模式</span>
          <button
            onClick={() => handleToggleTheme(!isDark)}
            className={`relative w-12 h-6 rounded-full transition-colors ${isDark ? 'bg-blue-600' : 'bg-gray-300'}`}
          >
            <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transform transition-transform ${isDark ? 'translate-x-6' : ''}`} />
          </button>
        </div>
      </section>

      {/* Notifications */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">通知</h3>
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-gray-600 dark:text-gray-400">桌面通知权限</span>
            <span className={`px-3 py-1 rounded-full text-sm ${notifPermission === 'authorized' ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'}`}>
              {notifPermission === 'authorized' ? '已授权' : '未授权'}
            </span>
          </div>
          <div className="flex gap-3">
            <button onClick={requestPermission} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 rounded-lg text-sm hover:bg-gray-200 dark:hover:bg-gray-600">
              打开系统设置
            </button>
            <button onClick={sendTestNotification} className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700">
              发送测试通知
            </button>
          </div>
        </div>
      </section>

      {/* Agent 自动执行 */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">Agent 自动执行</h3>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
          按操作类型决定是否弹窗确认：<span className="font-medium text-green-600 dark:text-green-400">内存整理直接执行</span>（不删文件、可恢复），
          <span className="font-medium text-orange-600 dark:text-orange-400">磁盘清理/删除仍需你确认</span>。
        </p>
        <div className="space-y-3">
          {([
            { key: 'ask', label: '每次都确认', desc: '所有删除/命令/写入/内存整理操作都弹窗确认，最保守' },
            { key: 'safe', label: '内存自动、磁盘确认（默认）', desc: '内存整理直接执行；清理磁盘文件、执行命令、写入文件仍需确认' },
            { key: 'all', label: '信任模式：全部自动', desc: '所有工具调用不再询问，适合完全信任本机环境' },
          ] as const).map((opt) => (
            <button
              key={opt.key}
              onClick={() => saveAutoMode(opt.key)}
              className={`w-full text-left p-3 rounded-lg border transition-colors ${
                autoMode === opt.key
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-200 dark:border-gray-700 hover:border-blue-300 dark:hover:border-blue-700'
              }`}
            >
              <div className="flex items-center gap-2">
                <span className={`w-4 h-4 rounded-full border-2 ${autoMode === opt.key ? 'border-blue-600 bg-blue-600' : 'border-gray-400'}`} />
                <span className="font-medium text-gray-900 dark:text-white">{opt.label}</span>
              </div>
              <p className="mt-1 ml-6 text-sm text-gray-500 dark:text-gray-400">{opt.desc}</p>
            </button>
          ))}
          {autoMsg && <p className="text-sm text-green-600 dark:text-green-400">{autoMsg}</p>}
        </div>
      </section>

      {/* 低风险缓存自动清理 */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-lg font-medium text-gray-900 dark:text-white">低风险缓存自动清理</h3>
          <button
            onClick={() => saveAutoCleanEnabled(!autoCleanEnabled)}
            className={`relative w-12 h-6 rounded-full transition-colors ${autoCleanEnabled ? 'bg-blue-600' : 'bg-gray-300'}`}
            aria-label="切换自动清理"
          >
            <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transform transition-transform ${autoCleanEnabled ? 'translate-x-6' : ''}`} />
          </button>
        </div>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          仅自动清理明确白名单里的应用缓存，且单项达到阈值。应用正在运行、24 小时内有写入、距上次清理不足 7 天的条目都会跳过；
          每天最多执行一次。清理只移到废纸篓，可在操作历史查看并恢复。
        </p>
        <div className="mt-4 flex items-center flex-wrap gap-3">
          <span className="text-sm text-gray-600 dark:text-gray-400">单项触发阈值</span>
          <input
            type="number"
            min="0.5"
            max="100"
            step="0.5"
            value={autoCleanThreshold}
            onChange={e => setAutoCleanThreshold(e.target.value)}
            className="w-24 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
          <span className="text-sm text-gray-500 dark:text-gray-400">GB</span>
          <button
            onClick={saveAutoCleanThreshold}
            className="px-4 py-1.5 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700"
          >
            保存阈值
          </button>
        </div>
        <div className="mt-4 p-3 rounded-lg bg-gray-50 dark:bg-gray-900/40 text-xs text-gray-500 dark:text-gray-400 space-y-1">
          <p className="font-medium text-gray-700 dark:text-gray-300">永不自动清理</p>
          <p>模型权重（Hugging Face / Ollama / Models）、Xcode 与 Gradle / Maven 构建缓存、Application Support 应用数据、Documents / Downloads / Desktop、系统目录。</p>
        </div>
        {autoCleanReport && (
          <div className="mt-4 pt-3 border-t border-gray-200 dark:border-gray-700 text-sm">
            <p className="font-medium text-gray-900 dark:text-white">{autoCleanReport.message}</p>
            <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
              {autoCleanReport.checked_at} · 阈值 {autoCleanReport.threshold_gb} GB · 清理 {autoCleanReport.cleaned.length} 项 ·
              释放 {(autoCleanReport.freed_bytes / 1e9).toFixed(2)} GB
              {!autoCleanReport.ran && ` · 未执行：${autoCleanReport.reason}`}
            </p>
            {autoCleanReport.candidates.length > 0 && (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                本次候选：{autoCleanReport.candidates.join('、')}
              </p>
            )}
            {autoCleanReport.skipped.length > 0 && (
              <details className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                <summary className="cursor-pointer">查看 {autoCleanReport.skipped.length} 项跳过原因</summary>
                <ul className="mt-1 space-y-0.5">
                  {autoCleanReport.skipped.map((s, i) => (
                    <li key={`${s.name}-${i}`}>{s.name}：{s.reason}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {autoCleanMsg && <p className="mt-2 text-sm text-green-600 dark:text-green-400">{autoCleanMsg}</p>}
      </section>

      {/* Quick Notes */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">快速笔记</h3>
        <div className="flex gap-3 mb-4">
          <input
            value={newNote}
            onChange={e => setNewNote(e.target.value)}
            placeholder="输入一条备忘..."
            onKeyDown={e => e.key === 'Enter' && addMemory()}
            className="flex-1 px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
          <button onClick={addMemory} className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">
            添加
          </button>
        </div>
        <div className="space-y-2 max-h-60 overflow-y-auto">
          {memories.length === 0 ? (
            <p className="text-sm text-gray-400 dark:text-gray-500 text-center py-4">暂无笔记</p>
          ) : memories.map(m => (
            <div key={m.id} className="flex items-start justify-between p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
              <div>
                <p className="text-sm text-gray-700 dark:text-gray-300">{m.content}</p>
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">{m.created_at}</p>
              </div>
              <button onClick={() => deleteMemory(m.id)} className="text-red-400 hover:text-red-600 ml-2 shrink-0">✕</button>
            </div>
          ))}
        </div>
      </section>

      {/* About */}
      <section className="bg-white dark:bg-gray-800 rounded-xl p-6 card-shadow">
        <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-4">关于</h3>
        <div className="space-y-2 text-sm text-gray-600 dark:text-gray-400">
          <p><strong>版本:</strong> v0.25.0</p>
          <p><strong>作者:</strong> jindy</p>
          <p><strong>协议:</strong> MIT License</p>
          <p className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
            棱镜 Prism · 看清你的电脑<br />
            支持系统监控、文件管理、进程控制、定时任务等能力。
          </p>
        </div>
      </section>

    <ResultDialog
      open={dialog !== null}
      title={dialog?.title ?? ''}
      message={dialog?.message ?? ''}
      tone={dialog?.tone}
      onClose={() => setDialog(null)}
    />
    </div>
  );
}
