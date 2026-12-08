interface SidebarProps {
  currentPage: string;
  onPageChange: (page: string) => void;
}

interface NavItem {
  id: string;
  label: string;
  icon: string;
  featured?: boolean;
}

const navGroups: { title: string; items: NavItem[] }[] = [
  {
    title: '智能助手',
    items: [
      { id: 'agent', label: 'AI 助手', icon: '✨', featured: true },
      { id: 'memories', label: '记忆系统', icon: '🧠' },
      { id: 'tasks', label: '定时任务', icon: '⏰' },
      { id: 'notifications', label: '推送中心', icon: '📬' },
    ],
  },
  {
    title: '空间与文件',
    items: [
      { id: 'dashboard', label: '概览', icon: '📊' },
      { id: 'files', label: '文件', icon: '📂' },
      { id: 'duplicates', label: '重复文件', icon: '🗂️' },
      { id: 'deepclean', label: '深度清理', icon: '🧹' },
      { id: 'storage', label: '空间分析', icon: '🗺️' },
    ],
  },
  {
    title: '系统维护',
    items: [
      { id: 'startup', label: '启动项管理', icon: '🚀' },
      { id: 'privacy', label: '隐私清理', icon: '🕶️' },
      { id: 'processes', label: '进程', icon: '⚙️' },
      { id: 'apps', label: '应用', icon: '📱' },
      { id: 'services', label: '服务', icon: '🔗' },
    ],
  },
  {
    title: '记录与配置',
    items: [
      { id: 'history', label: '操作历史', icon: '📜' },
      { id: 'clipboard', label: '剪贴板', icon: '📋' },
      { id: 'models', label: '模型', icon: '🤖' },
      { id: 'settings', label: '设置', icon: '🔧' },
    ],
  },
];

function BrandMark() {
  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 shadow-sm shadow-indigo-500/30">
      <svg viewBox="0 0 24 24" className="h-5 w-5 text-white" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3 L21 19 H3 Z" />
        <path d="M12 3 L12 19" opacity="0.55" />
      </svg>
    </div>
  );
}

export default function Sidebar({ currentPage, onPageChange }: SidebarProps) {
  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-gray-200/80 bg-white dark:border-gray-700/70 dark:bg-gray-800">
      {/* 品牌区 */}
      <div className="flex items-center gap-2.5 border-b border-gray-200/80 px-4 py-4 dark:border-gray-700/70">
        <BrandMark />
        <div className="min-w-0">
          <h1 className="truncate text-[17px] font-semibold leading-tight tracking-tight text-gray-900 dark:text-white">棱镜 Prism</h1>
          <p className="mt-0.5 truncate text-[11px] leading-tight text-gray-400 dark:text-gray-500">看清 · 理解 · 再动手</p>
        </div>
      </div>

      {/* 分组导航 */}
      <nav className="flex-1 overflow-y-auto px-2.5 py-2">
        {navGroups.map((group) => (
          <div key={group.title} className="mb-1">
            <p className="px-2.5 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-[0.12em] text-gray-400 dark:text-gray-500">
              {group.title}
            </p>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = currentPage === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => onPageChange(item.id)}
                    className={`relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors ${
                      active
                        ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/25 dark:text-indigo-300'
                        : 'text-gray-600 hover:bg-gray-100/80 dark:text-gray-400 dark:hover:bg-gray-700/50'
                    } ${item.featured ? 'ring-1 ring-inset ring-indigo-200 dark:ring-indigo-800/70' : ''}`}
                  >
                    {active && (
                      <span className="absolute left-0 top-1/2 h-5 -translate-y-1/2 rounded-r-full bg-indigo-500 dark:bg-indigo-400" style={{ width: 3 }} />
                    )}
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center text-[15px] leading-none" aria-hidden>{item.icon}</span>
                    <span className="truncate">{item.label}</span>
                    {item.featured && (
                      <span className="ml-auto shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-indigo-600 dark:bg-indigo-900/50 dark:text-indigo-300">AI</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* 页脚 */}
      <div className="flex items-center gap-2 border-t border-gray-200/80 px-4 py-3 dark:border-gray-700/70">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" title="本地运行" />
        <p className="text-[11px] text-gray-400 dark:text-gray-500">v0.26.3 · Alpha</p>
      </div>
    </aside>
  );
}
