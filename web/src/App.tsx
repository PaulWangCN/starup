import { useEffect } from 'react';
import { ThemeProvider } from './hooks/useTheme';
import { ToastProvider } from './components/ToastProvider';
import { AppShell } from './components/layout/AppShell';
import { navigate, useHashRoute, type RouteName } from './router';
import { ChatPage } from './pages/ChatPage';
import { BoardPage } from './pages/BoardPage';
import { AgentsPage } from './pages/AgentsPage';
import { ModelsPage } from './pages/ModelsPage';
import { SkillsPage } from './pages/SkillsPage';
import { McpPage } from './pages/McpPage';
import { SettingsPage } from './pages/SettingsPage';

const PAGE_TITLES: Record<RouteName, string> = {
  chat: '对话',
  board: '看板',
  agents: 'Agent',
  models: '模型',
  skills: 'Skills',
  mcp: 'MCP',
  settings: '设置',
};

export function App() {
  const route = useHashRoute();

  useEffect(() => {
    if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
      navigate('/chat');
    }
  }, []);

  useEffect(() => {
    document.title = `${PAGE_TITLES[route.name]} · StarUp 2.0`;
  }, [route.name]);

  return (
    <ThemeProvider>
      <ToastProvider>
        <AppShell routeName={route.name}>
          {route.name === 'chat' && <ChatPage sessionId={route.id} />}
          {route.name === 'board' && <BoardPage />}
          {route.name === 'agents' && <AgentsPage />}
          {route.name === 'models' && <ModelsPage />}
          {route.name === 'skills' && <SkillsPage />}
          {route.name === 'mcp' && <McpPage />}
          {route.name === 'settings' && <SettingsPage />}
        </AppShell>
      </ToastProvider>
    </ThemeProvider>
  );
}
