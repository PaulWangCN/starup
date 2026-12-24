import { lazy, Suspense, useEffect } from 'react';
import { ThemeProvider } from './hooks/useTheme';
import { ToastProvider } from './components/ToastProvider';
import { AppShell } from './components/layout/AppShell';
import { navigate, useHashRoute, type RouteName } from './router';

// 按路由懒加载页面：首屏只下载当前页面代码，Markdown 渲染与代码高亮等重依赖留在对话页 chunk。
const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const BoardPage = lazy(() => import('./pages/BoardPage').then((m) => ({ default: m.BoardPage })));
const TaskPage = lazy(() => import('./pages/TaskPage').then((m) => ({ default: m.TaskPage })));
const InboxPage = lazy(() => import('./pages/InboxPage').then((m) => ({ default: m.InboxPage })));
const AgentsPage = lazy(() => import('./pages/AgentsPage').then((m) => ({ default: m.AgentsPage })));
const ModelsPage = lazy(() => import('./pages/ModelsPage').then((m) => ({ default: m.ModelsPage })));
const SkillsPage = lazy(() => import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage })));
const McpPage = lazy(() => import('./pages/McpPage').then((m) => ({ default: m.McpPage })));
const MemoryPage = lazy(() => import('./pages/MemoryPage').then((m) => ({ default: m.MemoryPage })));
const UsagePage = lazy(() => import('./pages/UsagePage').then((m) => ({ default: m.UsagePage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const NightShiftPage = lazy(() => import('./pages/NightShiftPage').then((m) => ({ default: m.NightShiftPage })));
const SchedulesPage = lazy(() => import('./pages/SchedulesPage').then((m) => ({ default: m.SchedulesPage })));
const SelfIterationPage = lazy(() => import('./pages/SelfIterationPage').then((m) => ({ default: m.SelfIterationPage })));
const CodeGraphPage = lazy(() => import('./pages/CodeGraphPage').then((m) => ({ default: m.CodeGraphPage })));

const PAGE_TITLES: Record<RouteName, string> = {
  chat: '对话',
  board: '看板',
  inbox: '收件箱',
  tasks: '任务',
  night: '夜航',
  schedules: '定时任务',
  agents: 'Agent',
  models: '模型',
  codegraph: '代码图谱',
  skills: 'Skills',
  mcp: 'MCP',
  memory: '记忆',
  usage: '用量',
  iteration: '自迭代',
  settings: '设置',
};

function PageFallback() {
  return (
    <div className="page-loading" role="status" aria-live="polite">
      <span className="page-loading-spinner" aria-hidden="true" />
      <span>页面加载中…</span>
    </div>
  );
}

export function App() {
  const route = useHashRoute();

  useEffect(() => {
    if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
      navigate('/chat');
    }
  }, []);

  useEffect(() => {
    document.title = `${PAGE_TITLES[route.name]} · StarUp`;
  }, [route.name]);

  return (
    <ThemeProvider>
      <ToastProvider>
        <AppShell routeName={route.name}>
          <Suspense fallback={<PageFallback />}>
            {route.name === 'chat' && <ChatPage sessionId={route.id} />}
            {route.name === 'board' && <BoardPage />}
            {route.name === 'inbox' && <InboxPage />}
            {route.name === 'tasks' && route.id && <TaskPage taskId={route.id} />}
            {route.name === 'night' && <NightShiftPage />}
            {route.name === 'schedules' && <SchedulesPage />}
            {route.name === 'agents' && <AgentsPage />}
            {route.name === 'models' && <ModelsPage />}
            {route.name === 'codegraph' && <CodeGraphPage />}
            {route.name === 'skills' && <SkillsPage />}
            {route.name === 'mcp' && <McpPage />}
            {route.name === 'memory' && <MemoryPage />}
            {route.name === 'usage' && <UsagePage />}
            {route.name === 'iteration' && <SelfIterationPage />}
            {route.name === 'settings' && <SettingsPage />}
          </Suspense>
        </AppShell>
      </ToastProvider>
    </ThemeProvider>
  );
}
