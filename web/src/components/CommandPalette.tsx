/**
 * 全局命令面板（⌘K / Ctrl+K）+ 全局快捷键 + 会话/任务/消息全文搜索。
 * - ⌘/Ctrl+K：打开/关闭面板（其它模态对话框已打开时不抢）；
 * - `?`：快捷键总览；`G` 之后按 C/T/I/A/K/M/S 跳转对应页面（2 秒超时）；
 * - 输入关键字：防抖调用 GET /api/search（任务 / 对话 / 消息分组，标题命中在前），↑↓ 选择、Enter 打开；
 * - 底部「交给智能体」：在当前停留会话所属工作区新建会话并预填本次输入为服务端草稿（复用现有会话 + 草稿 API，不改后端）。
 * 所有单键快捷键忽略输入法组合态、带修饰键、焦点在可编辑元素或其它对话框内的场景。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarClock,
  CornerDownLeft,
  Cpu,
  Inbox,
  Keyboard,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquareKanban,
  SunMoon,
} from 'lucide-react';
import { api, errMsg } from '../api';
import { navigate, useHashRoute } from '../router';
import { useTheme } from '../hooks/useTheme';
import { requestNewChat } from '../lib/desktop';
import { cx } from '../lib/cx';
import { messageRoleLabel } from '../lib/messageRole';
import { useDialogBehavior } from './ui/dialog';
import type { SearchHit } from '../types';
import './CommandPalette.css';

/** 一级页面跳转命令（G 序列的第二键与快捷键总览共用）。 */
const PAGE_COMMANDS: Array<{ label: string; path: string; seq: string; icon: ReactNode }> = [
  { label: '对话', path: '/chat', seq: 'C', icon: <MessageSquare aria-hidden="true" size={15} /> },
  { label: '任务', path: '/tasks', seq: 'T', icon: <SquareKanban aria-hidden="true" size={15} /> },
  { label: '收件箱', path: '/inbox', seq: 'I', icon: <Inbox aria-hidden="true" size={15} /> },
  { label: '自动化', path: '/schedules', seq: 'A', icon: <CalendarClock aria-hidden="true" size={15} /> },
  { label: '能力', path: '/capabilities', seq: 'K', icon: <LayoutGrid aria-hidden="true" size={15} /> },
  { label: '模型', path: '/models', seq: 'M', icon: <Cpu aria-hidden="true" size={15} /> },
  { label: '设置', path: '/settings', seq: 'S', icon: <Settings aria-hidden="true" size={15} /> },
];

/** G 序列第二键 → 路由。 */
const G_TARGETS: Record<string, string> = Object.fromEntries(PAGE_COMMANDS.map((p) => [p.seq.toLowerCase(), p.path]));

const G_SEQUENCE_TIMEOUT_MS = 2000;

interface PaletteRow {
  key: string;
  icon: ReactNode;
  title: string;
  subtitle?: string;
  badge?: string;
  run: () => void;
}

interface PaletteSection {
  key: string;
  label: string;
  rows: PaletteRow[];
}

function hitPath(hit: SearchHit): string {
  if (hit.kind === 'task') return `/tasks/${encodeURIComponent(hit.id)}`;
  return `/chat/${encodeURIComponent(hit.sessionId || hit.id)}`;
}

function hitIcon(kind: SearchHit['kind']): ReactNode {
  if (kind === 'task') return <SquareKanban aria-hidden="true" size={15} />;
  if (kind === 'session') return <MessageSquare aria-hidden="true" size={15} />;
  return <Sparkles aria-hidden="true" size={15} />;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return typeof el.closest === 'function' && !!el.closest('[contenteditable="true"], [contenteditable=""]');
}

/** 当前是否有其它模态对话框处于打开状态（命令面板自己打开时由调用方先行处理）。 */
function hasOpenDialog(): boolean {
  return !!document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
}

/** 快捷键总览分组。 */
const SHORTCUT_GROUPS: Array<{ label: string; items: Array<{ keys: string[]; desc: string }> }> = [
  {
    label: '全局',
    items: [
      { keys: ['Ctrl/⌘', 'K'], desc: '打开 / 关闭命令面板' },
      { keys: ['?'], desc: '打开快捷键总览' },
      { keys: ['Esc'], desc: '关闭命令面板或当前对话框' },
      { keys: ['↑', '↓'], desc: '在命令与搜索结果间移动' },
      { keys: ['Enter'], desc: '执行当前选中的命令或打开命中' },
    ],
  },
  {
    label: '跳转（先按 G 再按第二键）',
    items: [
      { keys: ['G → C'], desc: '对话' },
      { keys: ['G → T'], desc: '任务' },
      { keys: ['G → I'], desc: '收件箱' },
      { keys: ['G → A'], desc: '自动化' },
      { keys: ['G → K'], desc: '能力' },
      { keys: ['G → M'], desc: '模型' },
      { keys: ['G → S'], desc: '设置' },
    ],
  },
];

export function CommandPalette() {
  const { toggleTheme } = useTheme();
  const route = useHashRoute();
  const [open, setOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [gPending, setGPending] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const shortcutsRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const shortcutsOpenRef = useRef(shortcutsOpen);
  shortcutsOpenRef.current = shortcutsOpen;
  const searchSeq = useRef(0);

  const closePalette = useCallback(() => {
    searchSeq.current += 1; // 丢弃在途搜索，避免关闭后回填
    setOpen(false);
    setQuery('');
    setHits([]);
    setSearchError(null);
    setLoading(false);
    setAgentError(null);
    setAgentBusy(false);
  }, []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);

  useDialogBehavior(open, closePalette, panelRef, 'first');
  useDialogBehavior(shortcutsOpen, closeShortcuts, shortcutsRef, 'panel');

  const trimmed = query.trim();

  // 防抖 200ms 调后端搜索；用递增序号丢弃过期响应（只采用最新一次请求）
  useEffect(() => {
    if (!open) return;
    const seq = ++searchSeq.current;
    setSearchError(null);
    if (!trimmed) {
      setHits([]);
      setLoading(false);
      return;
    }
    setHits([]);
    setLoading(true);
    const timer = window.setTimeout(() => {
      api
        .search(trimmed)
        .then((res) => {
          if (seq !== searchSeq.current) return;
          setHits(Array.isArray(res.items) ? res.items : []);
          setLoading(false);
        })
        .catch((e) => {
          if (seq !== searchSeq.current) return;
          setHits([]);
          setLoading(false);
          setSearchError(errMsg(e, '搜索失败，请稍后重试'));
        });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open, trimmed]);

  // 命令与结果分组：页面/操作匹配（空查询时全量）在前，搜索命中按 任务 → 对话 → 消息 排列
  const sections = useMemo<PaletteSection[]>(() => {
    const ql = trimmed.toLowerCase();
    const match = (text: string) => !ql || text.toLowerCase().includes(ql);
    const out: PaletteSection[] = [];
    const go = (path: string) => {
      closePalette();
      navigate(path);
    };

    const pageRows: PaletteRow[] = PAGE_COMMANDS.filter((p) => match(p.label)).map((p) => ({
      key: `page-${p.path}`,
      icon: p.icon,
      title: p.label,
      badge: `G ${p.seq}`,
      run: () => go(p.path),
    }));
    if (pageRows.length) out.push({ key: 'pages', label: '跳转', rows: pageRows });

    const actions: PaletteRow[] = [
      {
        key: 'action-new-chat',
        icon: <Plus aria-hidden="true" size={15} />,
        title: '新会话',
        run: () => {
          closePalette();
          requestNewChat();
          navigate('/chat');
        },
      },
      {
        key: 'action-new-task',
        icon: <SquareKanban aria-hidden="true" size={15} />,
        title: '新建任务',
        subtitle: '前往任务总览创建',
        run: () => go('/tasks'),
      },
      {
        key: 'action-toggle-theme',
        icon: <SunMoon aria-hidden="true" size={15} />,
        title: '切换深浅主题',
        run: () => {
          closePalette();
          toggleTheme();
        },
      },
      {
        key: 'action-shortcuts',
        icon: <Keyboard aria-hidden="true" size={15} />,
        title: '快捷键总览',
        badge: '?',
        run: () => {
          closePalette();
          setShortcutsOpen(true);
        },
      },
    ];
    const actionRows = actions.filter((a) => match(a.title));
    if (actionRows.length) out.push({ key: 'actions', label: '操作', rows: actionRows });

    if (ql) {
      const pushHits = (kind: SearchHit['kind'], label: string) => {
        const rows: PaletteRow[] = hits
          .filter((h) => h.kind === kind)
          .map((h) => ({
            key: `hit-${kind}-${h.id}`,
            icon: hitIcon(kind),
            title: h.title || '未命名',
            subtitle: h.snippet || undefined,
            badge: kind === 'message' ? messageRoleLabel(h.role) : undefined,
            run: () => {
              closePalette();
              navigate(hitPath(h));
            },
          }));
        if (rows.length) out.push({ key: `hits-${kind}`, label, rows });
      };
      pushHits('task', '任务');
      pushHits('session', '对话');
      pushHits('message', '消息');
    }
    return out;
  }, [trimmed, hits, closePalette, toggleTheme]);

  const flat = useMemo(() => sections.flatMap((s) => s.rows), [sections]);

  // 查询或结果变化后回到第一项
  useEffect(() => {
    setActive(0);
  }, [trimmed, hits]);

  // 让当前高亮项始终可见
  useEffect(() => {
    if (!open) return;
    const el = panelRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [open, active, sections]);

  const runRow = useCallback((row: PaletteRow | undefined) => {
    if (row) row.run();
  }, []);

  /**
   * 交给智能体：复用现有会话 + 服务端草稿能力（不改后端）——
   * 新会话必须归属某个工作区：仅当当前路由停留在 /chat/:id 时取其会话的 workspaceId，
   * 否则不创建并提示「请先选择工作区」。
   * 新建会话 → 把输入写入该会话草稿 → 跳转到会话，输入框打开即带回这段文字，由用户确认后发送。
   */
  const handToAgent = useCallback(async () => {
    const text = trimmed;
    if (!text || agentBusy) return;
    setAgentBusy(true);
    setAgentError(null);
    try {
      if (route.name !== 'chat' || !route.id) {
        setAgentError('请先选择工作区：进入该工作区下的任一对话后再使用「交给智能体」');
        return;
      }
      const sesRes = await api.getSession(route.id);
      const workspaceId = sesRes.session.workspaceId;
      if (!workspaceId) {
        setAgentError('请先选择工作区：进入该工作区下的任一对话后再使用「交给智能体」');
        return;
      }
      const res = await api.createSession({ workspaceId, agentId: 'builtin-assistant', isolation: false });
      await api.saveSessionDraft(res.session.id, text);
      closePalette();
      navigate(`/chat/${encodeURIComponent(res.session.id)}`);
    } catch (e) {
      setAgentError(errMsg(e, '无法把这段输入交给智能体'));
    } finally {
      setAgentBusy(false);
    }
  }, [trimmed, agentBusy, closePalette, route.name, route.id]);

  const onPaletteKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // 输入法组合期间的 Enter/方向键不参与选择
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length === 0) return;
      setActive((i) => (e.key === 'ArrowDown' ? (i + 1) % flat.length : (i - 1 + flat.length) % flat.length));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      runRow(flat[active]);
    }
  };

  // 全局快捷键：⌘/Ctrl+K 切换面板、? 打开快捷键总览、G 序列跳转（2 秒超时）
  useEffect(() => {
    let gArmed = false;
    let gTimer: number | null = null;

    const resetG = () => {
      gArmed = false;
      if (gTimer !== null) {
        window.clearTimeout(gTimer);
        gTimer = null;
      }
      setGPending(false);
    };

    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // 输入法组合期间（e.isComposing）任何快捷键都不触发
      if (e.isComposing || e.keyCode === 229) return;
      const hasMod = e.ctrlKey || e.metaKey || e.altKey;

      if (hasMod && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
        if (openRef.current) {
          e.preventDefault();
          closePalette();
          return;
        }
        if (shortcutsOpenRef.current) {
          e.preventDefault();
          setShortcutsOpen(false);
          setOpen(true);
          return;
        }
        // 其它模态对话框已打开时不抢快捷键
        if (hasOpenDialog()) return;
        e.preventDefault();
        resetG();
        setOpen(true);
        return;
      }

      if (hasMod) return;
      if (openRef.current || shortcutsOpenRef.current) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (hasOpenDialog()) return;

      if (e.key === '?') {
        e.preventDefault();
        resetG();
        setShortcutsOpen(true);
        return;
      }

      const key = e.key.length === 1 ? e.key.toLowerCase() : '';
      if (!key) return;

      if (gArmed) {
        resetG();
        const target = G_TARGETS[key];
        if (target) {
          e.preventDefault();
          navigate(target);
        }
        return;
      }
      if (key === 'g') {
        gArmed = true;
        setGPending(true);
        gTimer = window.setTimeout(() => {
          gArmed = false;
          gTimer = null;
          setGPending(false);
        }, G_SEQUENCE_TIMEOUT_MS);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (gTimer !== null) window.clearTimeout(gTimer);
    };
  }, [closePalette]);

  return (
    <>
      {open &&
        createPortal(
          <div
            className="cmdk-overlay"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closePalette();
            }}
          >
            <div
              ref={panelRef}
              className="cmdk-panel"
              role="dialog"
              aria-modal="true"
              aria-label="命令面板"
              tabIndex={-1}
              onKeyDown={onPaletteKeyDown}
            >
              <div className="cmdk-search">
                <Search size={16} aria-hidden="true" />
                <input
                  className="cmdk-input"
                  data-autofocus
                  value={query}
                  placeholder="搜索任务、会话、消息，或跳到页面…"
                  aria-label="搜索任务、会话、消息，或跳到页面"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setQuery(e.target.value)}
                />
                {loading && <Loader2 size={15} className="cmdk-spin" aria-hidden="true" />}
              </div>

              <div className="cmdk-body" role="listbox" aria-label="命令与搜索结果">
                {trimmed !== '' && loading && <div className="cmdk-status">正在搜索…</div>}
                {searchError && (
                  <div className="cmdk-error" role="status">
                    {searchError}
                  </div>
                )}
                {sections.map((section) => (
                  <div key={section.key} className="cmdk-section">
                    <div className="cmdk-section-title">{section.label}</div>
                    {section.rows.map((row) => {
                      const index = flat.indexOf(row);
                      const isActive = index === active;
                      return (
                        <button
                          key={row.key}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-active={isActive ? 'true' : undefined}
                          className={cx('cmdk-row', isActive && 'is-active')}
                          onMouseMove={() => {
                            if (active !== index) setActive(index);
                          }}
                          onClick={() => row.run()}
                        >
                          <span className="cmdk-row-icon" aria-hidden="true">
                            {row.icon}
                          </span>
                          <span className="cmdk-row-main">
                            <span className="cmdk-row-title">{row.title}</span>
                            {row.subtitle && <span className="cmdk-row-sub">{row.subtitle}</span>}
                          </span>
                          {row.badge && <span className="cmdk-row-badge">{row.badge}</span>}
                        </button>
                      );
                    })}
                  </div>
                ))}
                {trimmed !== '' && !loading && !searchError && sections.length === 0 && (
                  <div className="cmdk-empty">没有匹配结果</div>
                )}
              </div>

              {trimmed !== '' && (
                <div className="cmdk-agent">
                  <button type="button" className="cmdk-agent-btn" disabled={agentBusy} onClick={() => void handToAgent()}>
                    <Sparkles size={14} aria-hidden="true" />
                    <span className="cmdk-agent-label">交给智能体：</span>
                    <span className="cmdk-agent-text">{trimmed}</span>
                    {agentBusy ? (
                      <Loader2 size={13} className="cmdk-spin" aria-hidden="true" />
                    ) : (
                      <CornerDownLeft size={13} aria-hidden="true" />
                    )}
                  </button>
                  {agentError && (
                    <div className="cmdk-error" role="status">
                      {agentError}
                    </div>
                  )}
                </div>
              )}

              <div className="cmdk-foot">
                <span className="cmdk-foot-item">
                  <kbd>↑</kbd>
                  <kbd>↓</kbd> 选择
                </span>
                <span className="cmdk-foot-item">
                  <kbd>Enter</kbd> 打开
                </span>
                <span className="cmdk-foot-item">
                  <kbd>Esc</kbd> 关闭
                </span>
                <span className="cmdk-foot-item cmdk-foot-tip">
                  按 <kbd>?</kbd> 查看全部快捷键
                </span>
              </div>
            </div>
          </div>,
          document.body,
        )}
      {shortcutsOpen &&
        createPortal(
          <div
            className="cmdk-overlay"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setShortcutsOpen(false);
            }}
          >
            <div
              ref={shortcutsRef}
              className="cmdk-panel cmdk-shortcuts"
              role="dialog"
              aria-modal="true"
              aria-label="快捷键总览"
              tabIndex={-1}
            >
              <div className="cmdk-shortcuts-head">
                <Keyboard size={16} aria-hidden="true" />
                <span className="cmdk-shortcuts-title">快捷键总览</span>
                <button
                  type="button"
                  className="cmdk-shortcuts-close"
                  aria-label="关闭快捷键总览"
                  onClick={() => setShortcutsOpen(false)}
                >
                  Esc
                </button>
              </div>
              <div className="cmdk-body">
                {SHORTCUT_GROUPS.map((group) => (
                  <div key={group.label} className="cmdk-section">
                    <div className="cmdk-section-title">{group.label}</div>
                    {group.items.map((item) => (
                      <div key={item.desc} className="cmdk-shortcut-row">
                        <span className="cmdk-shortcut-keys">
                          {item.keys.map((k) => (
                            <kbd key={k}>{k}</kbd>
                          ))}
                        </span>
                        <span className="cmdk-shortcut-desc">{item.desc}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>,
          document.body,
        )}
      {gPending && (
        <div className="cmdk-seq-hint" role="status" aria-live="polite">
          <kbd>G</kbd> 等待第二键…
        </div>
      )}
    </>
  );
}


