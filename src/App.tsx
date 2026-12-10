import { useState } from 'react';
import Sidebar from './components/Sidebar';
import Dashboard from './pages/Dashboard';
import Files from './pages/Files';
import Duplicates from './pages/Duplicates';
import DeepClean from './pages/DeepClean';
import Startup from './pages/Startup';
import Privacy from './pages/Privacy';
import History from './pages/History';
import Storage from './pages/Storage';
import Processes from './pages/Processes';
import ActivityMonitor from './pages/ActivityMonitor';
import Apps from './pages/Apps';
import Packages from './pages/Packages';
import Models from './pages/Models';
import Tasks from './pages/Tasks';
import Services from './pages/Services';
import Clipboard from './pages/Clipboard';
import Memories from './pages/Memories';
import Notifications from './pages/Notifications';
import Settings from './pages/Settings';
import AgentChat from './pages/AgentChat';
import { useEffect } from 'react';

type Page = 'agent' | 'dashboard' | 'files' | 'duplicates' | 'deepclean' | 'startup' | 'privacy' | 'storage' | 'history' | 'processes' | 'activity' | 'apps' | 'packages' | 'models' | 'tasks' | 'services' | 'clipboard' | 'memories' | 'notifications' | 'settings';

const PAGES: Page[] = [
  'agent', 'dashboard', 'files', 'duplicates', 'deepclean', 'startup', 'privacy', 'storage',
  'history', 'processes', 'activity', 'apps', 'packages', 'models', 'tasks', 'services', 'clipboard', 'memories',
  'notifications', 'settings',
];

function pageFromHash(): Page {
  const h = window.location.hash.replace(/^#/, '') as Page;
  return PAGES.includes(h) ? h : 'agent';
}

export default function App() {
  const [currentPage, setCurrentPage] = useState<Page>(pageFromHash);

  // 仪表盘快捷入口通过 location.hash 跳转，这里必须监听，否则按钮点了没反应
  useEffect(() => {
    const sync = () => setCurrentPage(pageFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const changePage = (page: Page) => {
    window.location.hash = page;
    setCurrentPage(page);
  };
  // v0.27 一次性迁移到 MangoDisk 暖色浅主题；之后尊重用户在设置里的手动切换。
  // Rust 侧在页面加载前注入 DB 中的主题，React 挂载后这里的 effect 会按 localStorage 覆盖，顺序正确。
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (!localStorage.getItem('prism-theme-v27')) return false;
    return localStorage.getItem('guanji-theme') === 'dark';
  });

  useEffect(() => {
    if (!localStorage.getItem('prism-theme-v27')) {
      localStorage.setItem('guanji-theme', 'light');
      localStorage.setItem('prism-theme-v27', '1');
      // 清掉旧版本残留的 hash，避免一进来就停在设置页而不是默认首页
      window.history.replaceState(null, '', window.location.pathname);
      setCurrentPage('agent');
    }
  }, []);

  // Sync localStorage when user toggles
  useEffect(() => {
    localStorage.setItem('guanji-theme', isDark ? 'dark' : 'light');
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  const renderPage = () => {
    switch (currentPage) {
      case 'agent': return <AgentChat />;
      case 'dashboard': return <Dashboard />;
      case 'files': return <Files />;
      case 'duplicates': return <Duplicates />;
      case 'deepclean': return <DeepClean />;
      case 'startup': return <Startup />;
      case 'privacy': return <Privacy />;
      case 'storage': return <Storage />;
      case 'history': return <History />;
      case 'processes': return <Processes />;
      case 'activity': return <ActivityMonitor />;
      case 'apps': return <Apps />;
      case 'packages': return <Packages />;
      case 'models': return <Models />;
      case 'tasks': return <Tasks />;
      case 'services': return <Services />;
      case 'clipboard': return <Clipboard />;
      case 'memories': return <Memories />;
      case 'notifications': return <Notifications />;
      case 'settings': return <Settings isDark={isDark} onToggleTheme={setIsDark} />;
      default: return <Dashboard />;
    }
  };

  return (
    <div className={`flex h-screen bg-gray-50 dark:bg-gray-900 overflow-hidden transition-colors duration-300 ${isDark ? 'dark' : ''}`}>
      <Sidebar currentPage={currentPage} onPageChange={(page) => changePage(page as Page)} />
      <main className="flex-1 overflow-y-auto p-6">
        {renderPage()}
      </main>
    </div>
  );
}
