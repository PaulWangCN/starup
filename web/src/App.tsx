import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { ThemeProvider } from './hooks/useTheme';
import { ToastProvider } from './components/ToastProvider';
import { UpdateProvider } from './components/update/UpdateProvider';
import { AppShell } from './components/layout/AppShell';
import { DesktopBootSplash, Onboarding } from './components/Onboarding';
import { api } from './api';
import { isDesktop, markPendingNewChat } from './lib/desktop';
import type { SetupState } from './types';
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
const ReliabilityPage = lazy(() => import('./pages/ReliabilityPage').then((m) => ({ default: m.ReliabilityPage })));
const EvalsPage = lazy(() => import('./pages/EvalsPage').then((m) => ({ default: m.EvalsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const NightShiftPage = lazy(() => import('./pages/NightShiftPage').then((m) => ({ default: m.NightShiftPage })));
const SchedulesPage = lazy(() => import('./pages/SchedulesPage').then((m) => ({ default: m.SchedulesPage })));
const CapabilitiesPage = lazy(() => import('./pages/CapabilitiesPage').then((m) => ({ default: m.CapabilitiesPage })));
const SelfIterationPage = lazy(() => import('./pages/SelfIterationPage').then((m) => ({ default: m.SelfIterationPage })));
const HooksPage = lazy(() => import('./pages/HooksPage').then((m) => ({ default: m.HooksPage })));
const CodeGraphPage = lazy(() => import('./pages/CodeGraphPage').then((m) => ({ default: m.CodeGraphPage })));

const PAGE_TITLES: Record<RouteName, string> = {
  chat: '对话',
  board: '看板',
  inbox: '收件箱',
  tasks: '任务',
  night: '夜航',
  schedules: '定时任务',
  capabilities: '能力',
  agents: 'Agent',
  models: '模型',
  codegraph: '代码图谱',
  skills: 'Skills',
  mcp: 'MCP',
  memory: '记忆',
  usage: '用量',
  reliability: '可靠性',
  evals: '评测',
  iteration: '自迭代',
  hooks: 'Hooks',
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
  // 桌面端启动时先探测首次引导状态；浏览器 Web 模式始终直接进入工作台。
  const [setupState, setSetupState] = useState<{ phase: 'checking' | 'done'; setup: SetupState | null }>(() =>
    isDesktop() ? { phase: 'checking', setup: null } : { phase: 'done', setup: null },
  );

  useEffect(() => {
    if (!isDesktop()) return;
    let cancelled = false;
    api
      .getSetup()
      .then((res) => {
        if (cancelled) return;
        setSetupState({ phase: 'done', setup: res });
      })
      .catch(() => {
        // 引导状态读取失败时回退到正常界面，不能把用户卡在启动页
        if (!cancelled) setSetupState({ phase: 'done', setup: null });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleOnboardingDone = useCallback((startNewChat: boolean) => {
    // 引导结束后统一进入对话页：对话页挂载时会消费会话级标记并自动打开“新建对话”弹窗，
    // 这样即使应用之前停留在其它 hash，也不会错过首启的新建对话入口。
    if (startNewChat) markPendingNewChat();
    navigate('/chat');
    setSetupState({ phase: 'done', setup: null });
  }, []);

  useEffect(() => {
    if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
      navigate('/chat');
    }
  }, []);

  useEffect(() => {
    document.title = `${PAGE_TITLES[route.name]} · StarUp`;
  }, [route.name]);

  const setup = setupState.setup;
  const showOnboarding = setupState.phase === 'done' && setup !== null && !setup.completed;

  return (
    <ThemeProvider>
      <ToastProvider>
        <UpdateProvider>
          {setupState.phase === 'checking' ? (
            <DesktopBootSplash />
          ) : showOnboarding ? (
            <Onboarding initialSetup={setup} onComplete={handleOnboardingDone} />
          ) : (
            <AppShell routeName={route.name}>
              <Suspense fallback={<PageFallback />}>
                {route.name === 'chat' && <ChatPage sessionId={route.id} />}
                {/* 主导航「任务」指向 #/tasks（任务总览）；看板路由 #/board 与任务详情 #/tasks/:id 保持可达。 */}
                {route.name === 'board' && <BoardPage />}
                {route.name === 'tasks' && !route.id && <BoardPage />}
                {route.name === 'inbox' && <InboxPage />}
                {route.name === 'tasks' && route.id && <TaskPage taskId={route.id} />}
                {route.name === 'night' && <NightShiftPage />}
                {route.name === 'schedules' && <SchedulesPage />}
                {route.name === 'capabilities' && <CapabilitiesPage />}
                {route.name === 'agents' && <AgentsPage />}
                {route.name === 'models' && <ModelsPage />}
                {route.name === 'codegraph' && <CodeGraphPage />}
                {route.name === 'skills' && <SkillsPage />}
                {route.name === 'mcp' && <McpPage />}
                {route.name === 'memory' && <MemoryPage />}
                {route.name === 'usage' && <UsagePage />}
                {route.name === 'reliability' && <ReliabilityPage />}
                {route.name === 'evals' && <EvalsPage />}
                {route.name === 'iteration' && <SelfIterationPage />}
                {route.name === 'hooks' && <HooksPage />}
                {route.name === 'settings' && <SettingsPage />}
              </Suspense>
            </AppShell>
          )}
        </UpdateProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
