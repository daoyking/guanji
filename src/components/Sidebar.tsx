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

// 顺序与分组对齐 MangoDisk：先存储空间，再隐私安全、系统工具，最后助手与配置。
const navGroups: { title: string; items: NavItem[] }[] = [
  {
    title: '存储空间',
    items: [
      { id: 'deepclean', label: '深度清理', icon: '🧹' },
      { id: 'files', label: '大文件清理', icon: '📂' },
      { id: 'duplicates', label: '重复文件清理', icon: '🗂️' },
      { id: 'storage', label: '磁盘空间分析', icon: '🗺️' },
      { id: 'dashboard', label: '系统概览', icon: '📊' },
    ],
  },
  {
    title: '隐私安全',
    items: [
      { id: 'privacy', label: '隐私清理', icon: '🕶️' },
    ],
  },
  {
    title: '系统工具',
    items: [
      { id: 'apps', label: '应用卸载', icon: '📱' },
      { id: 'packages', label: '包管理器', icon: '📦' },
      { id: 'startup', label: '启动项管理', icon: '🚀' },
      { id: 'processes', label: '进程管理', icon: '⚙️' },
      { id: 'activity', label: '活动监视器', icon: '📈' },
      { id: 'services', label: '本地服务', icon: '🔗' },
    ],
  },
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
    title: '记录与配置',
    items: [
      { id: 'history', label: '操作历史', icon: '📜' },
      { id: 'clipboard', label: '剪贴板', icon: '📋' },
      { id: 'models', label: '模型管理', icon: '🤖' },
      { id: 'settings', label: '设置', icon: '🔧' },
    ],
  },
];

function BrandMark() {
  return (
    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-orange-500 shadow-sm shadow-orange-500/25">
      <svg viewBox="0 0 24 24" className="h-4 w-4 text-white" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3 L21 19 H3 Z" />
        <path d="M12 3 L12 19" opacity="0.55" />
      </svg>
    </div>
  );
}

export default function Sidebar({ currentPage, onPageChange }: SidebarProps) {
  return (
    <aside className="flex w-44 shrink-0 flex-col border-r border-[#e8ddce] bg-[#f5efe6]">
      {/* 品牌区 */}
      <div className="flex items-center gap-2 border-b border-[#e8ddce] px-3 py-3.5">
        <BrandMark />
        <div className="min-w-0">
          <h1 className="truncate text-[13px] font-semibold leading-tight text-[#4a3b2c]">棱镜 Prism</h1>
          <p className="mt-0.5 truncate text-[10px] leading-tight text-[#a08e7a]">看清 · 理解 · 再动手</p>
        </div>
      </div>

      {/* 分组导航 */}
      <nav className="flex-1 overflow-y-auto px-1.5 py-1.5">
        {navGroups.map((group) => (
          <div key={group.title} className="mb-0.5">
            <p className="px-2 pb-0.5 pt-2.5 text-[10px] font-medium tracking-wide text-[#a1917d]">
              {group.title}
            </p>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = currentPage === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => onPageChange(item.id)}
                    className={`relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] transition-colors ${
                      active
                        ? 'bg-orange-100 font-semibold text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'
                        : 'text-[#6b5c4b] hover:bg-[#efe5d7] dark:text-gray-400 dark:hover:bg-gray-700/50'
                    }`}
                  >
                    {active && (
                      <span className="absolute left-0 top-1/2 h-4 -translate-y-1/2 rounded-r-full bg-orange-500" style={{ width: 3 }} />
                    )}
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[13px] leading-none" aria-hidden>{item.icon}</span>
                    <span className="truncate">{item.label}</span>
                    {item.featured && (
                      <span className="ml-auto shrink-0 rounded bg-orange-200/70 px-1 py-0.5 text-[9px] font-semibold text-orange-700">AI</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* 页脚 */}
      <div className="flex items-center gap-1.5 border-t border-[#e8ddce] px-3 py-2.5">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" title="本地运行" />
        <p className="text-[10px] text-[#a08e7a]">v0.31.0 · Alpha</p>
      </div>
    </aside>
  );
}
