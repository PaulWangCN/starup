import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { ThemeProvider } from './hooks/useTheme';
import { ToastProvider } from './components/ToastProvider';
import { UpdateProvider } from './components/update/UpdateProvider';
import { AppShell } from './components/layout/AppShell';
import { CommandPalette } from './components/CommandPalette';
import { DesktopBootSplash } from './components/DesktopBootSplash';
import { api } from './api';
import { isDesktop, markPendingNewChat } from './lib/desktop';
import { formatDocumentTitle, useAttentionCount } from './lib/attention';
import type { SetupState } from './types';
import { navigate, useHashRoute, type RouteName } from './router';

const Onboarding = lazy(() => import('./components/Onboarding').then((m) => ({ default: m.Onboarding })));

// 按路由懒加载页面：首屏只下载当前页面代码，Markdown 渲染与代码高亮等重依赖留在对话页 chunk。
const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const BoardPage = lazy(() => import('./pages/BoardPage').then((m) => ({ default: m.BoardPage })));
const TaskPage = lazy(() => import('./pages/TaskPage').then((m) => ({ default: m.TaskPage })));
const InboxPage = lazy(() => import('./pages/InboxPage').then((m) => ({ default: m.InboxPage })));

const ModelsPage = lazy(() => import('./pages/ModelsPage').then((m) => ({ default: m.ModelsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const SchedulesPage = lazy(() => import('./pages/SchedulesPage').then((m) => ({ default: m.SchedulesPage })));
const CapabilitiesPage = lazy(() => import('./pages/CapabilitiesPage').then((m) => ({ default: m.CapabilitiesPage })));

/**
 * 「能力」页壳承接的路由：入口 `#/capabilities` 与 7 个子页的原地址。
 * 这些地址统一渲染 `CapabilitiesPage`（由 routeName 决定选中的二级菜单项与内容），
 * 因此从 `#/capabilities` 切到 `#/mcp` 时组件类型不变、壳实例保持；子页面由壳内部按需懒加载。
 */
const CAPABILITY_ROUTE_NAMES: RouteName[] = [
  'capabilities',
  'mcp',
  'hooks',
  'codegraph',
  'memory',
  'usage',
  'reliability',
  'iteration',
  'searchcache',
];

const PAGE_TITLES: Record<RouteName, string> = {
  chat: '对话',
  board: '看板',
  inbox: '收件箱',
  tasks: '任务',
  schedules: '定时任务',
  capabilities: '能力',

  models: '模型',
  codegraph: '代码图谱',
  mcp: 'MCP',
  memory: '记忆',
  usage: '用量',
  reliability: '可靠性',
  iteration: '自迭代',
  searchcache: '搜索缓存',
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

  const attentionCount = useAttentionCount();
  useEffect(() => {
    // 待处理数 >0 时标题前缀 `(N) 待处理 · `（>99 显示 99+），为 0 时保持 `<页面名> · StarUp`
    document.title = formatDocumentTitle(PAGE_TITLES[route.name], attentionCount);
  }, [route.name, attentionCount]);

  const setup = setupState.setup;
  const showOnboarding = setupState.phase === 'done' && setup !== null && !setup.completed;

  return (
    <ThemeProvider>
      <ToastProvider>
        <UpdateProvider>
          {setupState.phase === 'checking' ? (
            <DesktopBootSplash />
          ) : showOnboarding ? (
            <Suspense fallback={<DesktopBootSplash />}>
              <Onboarding initialSetup={setup} onComplete={handleOnboardingDone} />
            </Suspense>
          ) : (
            <AppShell routeName={route.name}>
              <Suspense fallback={<PageFallback />}>
                {route.name === 'chat' && <ChatPage sessionId={route.id} />}
                {/* 主导航「任务」指向 #/tasks（任务总览）；看板路由 #/board 与任务详情 #/tasks/:id 保持可达。 */}
                {route.name === 'board' && <BoardPage />}
                {route.name === 'tasks' && !route.id && <BoardPage />}
                {route.name === 'inbox' && <InboxPage />}
                {route.name === 'tasks' && route.id && <TaskPage taskId={route.id} />}
                {route.name === 'schedules' && <SchedulesPage />}
                {CAPABILITY_ROUTE_NAMES.includes(route.name) && <CapabilitiesPage routeName={route.name} />}

                {route.name === 'models' && <ModelsPage />}
                {route.name === 'settings' && <SettingsPage />}
              </Suspense>
              {/* 全局命令面板（⌘/Ctrl+K）与快捷键：只挂载一次，面板本身以 portal 渲染到 body */}
              <CommandPalette />
            </AppShell>
          )}
        </UpdateProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
