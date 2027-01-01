import { useEffect, useState, type MouseEvent } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import { useTheme } from '../../hooks/useTheme';
import { navigate } from '../../router';
import {
  controlDesktopWindow,
  onDesktopWindowState,
  showDesktopAppMenu,
  syncDesktopTitleBarTheme,
} from '../../lib/desktop';
import './desktop-titlebar.css';

interface DesktopTitleBarProps {
  version: string;
}

/**
 * 桌面端自绘标题条（Windows / Linux）。
 * Windows 右侧留给系统标题栏按钮覆盖层；Linux 渲染自绘的最小化 / 最大化 / 关闭按钮。
 * 顶部只保留「文件」「帮助」两个菜单入口，点击弹出原生菜单。
 */
export function DesktopTitleBar({ version }: DesktopTitleBarProps) {
  const { theme } = useTheme();
  const [maximized, setMaximized] = useState(false);
  const isWindows = typeof window !== 'undefined' && window.starupDesktop?.platform === 'win32';

  useEffect(() => {
    void syncDesktopTitleBarTheme(theme);
  }, [theme]);

  useEffect(() => onDesktopWindowState((state) => setMaximized(state.maximized)), []);

  const openMenu = (event: MouseEvent<HTMLButtonElement>, name: 'file' | 'help') => {
    const rect = event.currentTarget.getBoundingClientRect();
    showDesktopAppMenu(name, rect.left, rect.bottom + 2);
  };

  const windowControl = (action: 'minimize' | 'maximize' | 'close') => {
    void controlDesktopWindow(action).then((result) => {
      if (result && action === 'maximize') setMaximized(result.maximized);
    });
  };

  return (
    <header
      className={`desktop-titlebar${isWindows ? ' desktop-titlebar--win32' : ' desktop-titlebar--linux'}`}
      aria-label="窗口标题栏"
    >
      <button
        type="button"
        className="desktop-titlebar-brand"
        onClick={() => navigate('/chat')}
        title={`StarUp${version ? ` ${version}` : ''}`}
      >
        <span className="desktop-titlebar-mark" aria-hidden="true">
          S
        </span>
        <span className="desktop-titlebar-name">StarUp</span>
        {version && <span className="desktop-titlebar-version">{version}</span>}
      </button>

      <span className="desktop-titlebar-divider" aria-hidden="true" />

      <nav className="desktop-titlebar-menus" aria-label="主菜单">
        <button
          type="button"
          className="desktop-titlebar-menu-button"
          onClick={(event) => openMenu(event, 'file')}
          aria-haspopup="menu"
        >
          文件
        </button>
        <button
          type="button"
          className="desktop-titlebar-menu-button"
          onClick={(event) => openMenu(event, 'help')}
          aria-haspopup="menu"
        >
          帮助
        </button>
      </nav>

      {!isWindows && (
        <div className="desktop-titlebar-window-controls" aria-label="窗口控制">
          <button
            type="button"
            className="desktop-titlebar-window-button"
            onClick={() => windowControl('minimize')}
            aria-label="最小化"
            title="最小化"
          >
            <Minus aria-hidden="true" size={15} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="desktop-titlebar-window-button"
            onClick={() => windowControl('maximize')}
            aria-label={maximized ? '还原' : '最大化'}
            title={maximized ? '还原' : '最大化'}
          >
            {maximized ? <Copy aria-hidden="true" size={13} strokeWidth={1.6} /> : <Square aria-hidden="true" size={13} strokeWidth={1.6} />}
          </button>
          <button
            type="button"
            className="desktop-titlebar-window-button desktop-titlebar-window-button--close"
            onClick={() => windowControl('close')}
            aria-label="关闭"
            title="关闭"
          >
            <X aria-hidden="true" size={16} strokeWidth={1.6} />
          </button>
        </div>
      )}
    </header>
  );
}
