import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import '../styles/settings.css';
import '../styles/settings-assistant.css';
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  AudioLines,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  FileText,
  FileJson,
  FolderOpen,
  Globe,
  HardDrive,
  Info,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { ApprovalGrant, HealthInfo, SettingsInfo, Workspace } from '../types';
import { useToast } from '../components/ToastProvider';
import { Badge, Button, EmptyState, ErrorBanner, IconButton, Select, Spinner } from '../components/ui';
import { FsPicker } from '../components/FsPicker';
import { AssistantPanel } from '../components/settings/AssistantPanel';
import { DesktopCompanionPanel } from '../components/settings/DesktopCompanionPanel';
import { WebSearchPanel } from '../components/settings/WebSearchPanel';
import { SpeechPanel } from '../components/settings/SpeechPanel';
import { UtilityModelPanel } from '../components/settings/UtilityModelPanel';
import { SubagentModelPanel } from '../components/settings/SubagentModelPanel';
import { ModelsPage } from './ModelsPage';
import { useUpdate } from '../components/update/UpdateProvider';
import { useTheme } from '../hooks/useTheme';
import { useReadingPrefs } from '../hooks/useReadingPrefs';
import type { ReadingPrefs } from '../lib/readingPrefs';
import { copyText } from '../lib/clipboard';
import { cx } from '../lib/cx';
import { formatDateTime, relativeTime } from '../lib/format';
import { useInvalidate } from '../lib/events';
import { isDesktop, openDesktopDataDir, openDesktopLogsDir } from '../lib/desktop';

function CopyButton({ text, label, onCopied, onFailed }: { text: string; label: string; onCopied: (label: string) => void; onFailed: () => void }) {
  return (
    <IconButton
      label={`复制${label}`}
      variant="ghost"
      size="sm"
      disabled={!text}
      onClick={async () => {
        const ok = await copyText(text);
        if (ok) onCopied(label);
        else onFailed();
      }}
    >
      <Copy aria-hidden="true" size={13} />
    </IconButton>
  );
}

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/** 轻量分段单选按钮组：role=radiogroup，左右方向键切换并移动焦点。 */
function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange: (next: T) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return;
    }
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    const index = options.findIndex((option) => option.value === value);
    if (index < 0) return;
    event.preventDefault();
    const next = options[(index + delta + options.length) % options.length];
    onChange(next.value);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-value="${next.value}"]`)?.focus();
  };

  return (
    <div className="reading-seg" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            data-value={option.value}
            className={cx('reading-seg-btn', active && 'is-active')}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const READING_WIDTH_OPTIONS: SegmentedOption<ReadingPrefs['width']>[] = [
  { value: 'standard', label: '标准' },
  { value: 'wide', label: '宽屏' },
  { value: 'full', label: '铺满' },
];

const READING_FONT_SIZE_OPTIONS: SegmentedOption<ReadingPrefs['fontSize']>[] = [
  { value: 'small', label: '小' },
  { value: 'standard', label: '标准' },
  { value: 'large', label: '大' },
];

const READING_DENSITY_OPTIONS: SegmentedOption<ReadingPrefs['density']>[] = [
  { value: 'comfortable', label: '舒适' },
  { value: 'compact', label: '紧凑' },
];

const READING_MOTION_OPTIONS: SegmentedOption<ReadingPrefs['motion']>[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'reduce', label: '减少动效' },
];

type SettingsSectionId =
  | 'models'
  | 'utility'
  | 'subagent'
  | 'websearch'
  | 'workstyle'
  | 'metrics'
  | 'workspace'
  | 'appearance'
  | 'speech'
  | 'desktop'
  | 'about';

interface SettingsSectionItem {
  id: SettingsSectionId;
  label: string;
  hint: string;
  icon: ReactNode;
  /** 仅在桌面端（Electron）显示该菜单项。 */
  desktopOnly?: boolean;
}

interface SettingsSectionGroup {
  id: string;
  label: string;
  items: SettingsSectionItem[];
}

/** 设置页二级菜单：分组与顺序即菜单展示顺序；每项对应下面内容区的一到多个区块。 */
const SETTINGS_SECTION_GROUPS: SettingsSectionGroup[] = [
  {
    id: 'models-capabilities',
    label: '模型与能力',
    items: [
      { id: 'models', label: '模型', hint: '模型供应商、API Key 与全局默认模型', icon: <Cpu size={15} aria-hidden="true" /> },
      { id: 'utility', label: 'AI 辅助功能模型', hint: '会话标题生成、上下文压缩、记忆提炼等 AI 辅助功能使用的模型', icon: <Sparkles size={15} aria-hidden="true" /> },
      { id: 'subagent', label: '子代理模型', hint: '工作子代理与只读子代理使用的模型', icon: <Bot size={15} aria-hidden="true" /> },
      { id: 'websearch', label: '联网搜索', hint: '搜索服务与联网工具配置', icon: <Globe size={15} aria-hidden="true" /> },
    ],
  },
  {
    id: 'assistant-behavior',
    label: '助手行为',
    items: [
      { id: 'workstyle', label: '工作方式与自主权', hint: '最大推理轮数与动作级自主权', icon: <ShieldCheck size={15} aria-hidden="true" /> },
      { id: 'metrics', label: '产品度量', hint: '一次通过率、人工介入与高级配置使用率', icon: <Activity size={15} aria-hidden="true" /> },
    ],
  },
  {
    id: 'workspace',
    label: '工作区',
    items: [
      { id: 'workspace', label: '工作区与 Worktree', hint: '默认工作区、已记住的授权与 Worktree 根目录', icon: <HardDrive size={15} aria-hidden="true" /> },
    ],
  },
  {
    id: 'interface',
    label: '界面与输入',
    items: [
      { id: 'appearance', label: '外观', hint: '深色 / 浅色主题', icon: <Sun size={15} aria-hidden="true" /> },
      { id: 'speech', label: '语音输入', hint: '浏览器听写与服务端转写', icon: <AudioLines size={15} aria-hidden="true" /> },
      { id: 'desktop', label: '桌面顺手包', hint: '防休眠、桌面通知与通知静音（仅桌面端）', icon: <Monitor size={15} aria-hidden="true" />, desktopOnly: true },
    ],
  },
  {
    id: 'system',
    label: '系统',
    items: [
      { id: 'about', label: '关于', hint: '版本、本机目录与运行状态', icon: <Info size={15} aria-hidden="true" /> },
    ],
  },
];

export function SettingsPage() {
  const toast = useToast();
  const { preference, setPreference } = useTheme();
  const [readingPrefs, updateReadingPrefs] = useReadingPrefs();
  const update = useUpdate();
  const desktop = isDesktop();
  const [section, setSection] = useState<SettingsSectionId>('models');
  const pageRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const navItemRefs = useRef<Partial<Record<SettingsSectionId, HTMLButtonElement | null>>>({});
  const sectionRef = useRef<SettingsSectionId>(section);
  /** 待执行的「跳到某分区 + anchor」（来自产品度量建议的可执行动作）。 */
  const pendingJumpRef = useRef<{ section: SettingsSectionId; anchor: string | null } | null>(null);

  const [settings, setSettings] = useState<SettingsInfo | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fsOpen, setFsOpen] = useState(false);
  const [savingRoot, setSavingRoot] = useState(false);
  const [openingDir, setOpeningDir] = useState<'data' | 'logs' | null>(null);

  // 审批时“记住”的作用域授权
  const [grants, setGrants] = useState<ApprovalGrant[] | null>(null);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const [grantsLoading, setGrantsLoading] = useState(false);
  const [revokingGrant, setRevokingGrant] = useState<string | null>(null);
  const [showInactiveGrants, setShowInactiveGrants] = useState(false);

  // 默认工作区
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [defaultWsChoice, setDefaultWsChoice] = useState('');
  const [defaultWsError, setDefaultWsError] = useState<string | null>(null);
  const [savingDefaultWs, setSavingDefaultWs] = useState(false);

  const settingsReqRef = useRef(0);

  const loadSettings = useCallback(async (silent = false) => {
    const reqId = ++settingsReqRef.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    const [sRes, hRes] = await Promise.allSettled([api.getSettings(), api.health()]);
    if (reqId !== settingsReqRef.current) return;
    if (sRes.status === 'fulfilled') {
      setSettings(sRes.value);
      setError(null);
    } else if (!silent) {
      setError(errMsg(sRes.reason, '加载系统设置失败'));
    }
    if (hRes.status === 'fulfilled') setHealth(hRes.value);
    if (!silent) setLoading(false);
  }, []);

  const loadWorkspaces = useCallback(async () => {
    setDefaultWsError(null);
    try {
      const res = await api.getWorkspaces();
      setWorkspaces(res.workspaces);
    } catch (e) {
      setDefaultWsError(errMsg(e, '加载工作区列表失败'));
    }
  }, []);

  const loadGrants = useCallback(async () => {
    setGrantsLoading(true);
    setGrantsError(null);
    try {
      const res = await api.listApprovalGrants(true);
      setGrants(res.grants);
    } catch (e) {
      setGrantsError(errMsg(e, '加载已记住的授权失败'));
    } finally {
      setGrantsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
    void loadWorkspaces();
    void loadGrants();
  }, [loadSettings, loadWorkspaces, loadGrants]);

  useEffect(() => {
    if (settings?.defaultWorkspaceId) setDefaultWsChoice(settings.defaultWorkspaceId);
  }, [settings?.defaultWorkspaceId]);

  useInvalidate(['workspaces'], () => {
    void loadWorkspaces();
  });

  useInvalidate(['approvals'], () => {
    void loadGrants();
  });

  /** 滚动到待定位的 anchor（找不到可见 anchor 时回落到分区顶部）。 */
  const scrollToPendingJump = useCallback(() => {
    const jump = pendingJumpRef.current;
    if (!jump) return;
    pendingJumpRef.current = null;
    const anchorEl = jump.anchor ? document.getElementById(jump.anchor) : null;
    // 目标元素在当前分区里且未被 hidden 包住时才定位；否则滚到分区顶部。
    const target = anchorEl && !anchorEl.closest('[hidden]') ? anchorEl : null;
    if (target) {
      target.scrollIntoView({ block: 'center' });
      return;
    }
    const el = contentRef.current;
    if (el) {
      if (typeof el.scrollTo === 'function') el.scrollTo({ top: 0 });
      else el.scrollTop = 0;
    }
    const pageEl = pageRef.current;
    if (pageEl) {
      if (typeof pageEl.scrollTo === 'function') pageEl.scrollTo({ top: 0 });
      else pageEl.scrollTop = 0;
    }
  }, []);

  /** 产品度量建议的「跳到设置分区」：切分区后在下一帧滚到 anchor（不存在则停在分区顶部）。 */
  const jumpToSettingsSection = useCallback(
    (target: string, anchor?: string) => {
      const next = target as SettingsSectionId;
      const known = SETTINGS_SECTION_GROUPS.some((group) => group.items.some((item) => item.id === next));
      if (!known) {
        toast.error('没有找到对应的设置分区');
        return;
      }
      pendingJumpRef.current = { section: next, anchor: anchor ?? null };
      if (next === sectionRef.current) {
        window.requestAnimationFrame(() => scrollToPendingJump());
        return;
      }
      setSection(next);
    },
    [scrollToPendingJump, toast],
  );

  // 切换二级菜单后，右侧内容区滚动回顶部；来自建议的跳转则定位到 anchor。
  // 宽屏滚动容器是 .settings-content；窄屏（<=900px）页面整体滚动，需要同时复位 .settings-page。
  useEffect(() => {
    sectionRef.current = section;
    if (pendingJumpRef.current && pendingJumpRef.current.section === section) {
      window.requestAnimationFrame(() => scrollToPendingJump());
      return;
    }
    const el = contentRef.current;
    if (el) {
      if (typeof el.scrollTo === 'function') el.scrollTo({ top: 0 });
      else el.scrollTop = 0;
    }
    const pageEl = pageRef.current;
    if (pageEl) {
      if (typeof pageEl.scrollTo === 'function') pageEl.scrollTo({ top: 0 });
      else pageEl.scrollTop = 0;
    }
  }, [section, scrollToPendingJump]);

  // 窄屏横向二级菜单：把选中项滚入可视区域。
  useEffect(() => {
    const nav = navRef.current;
    const item = navItemRefs.current[section];
    if (!nav || !item) return;
    const navRect = nav.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.left < navRect.left) nav.scrollLeft += itemRect.left - navRect.left - 12;
    else if (itemRect.right > navRect.right) nav.scrollLeft += itemRect.right - navRect.right + 12;
  }, [section]);

  const visibleGroups = SETTINGS_SECTION_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.desktopOnly || desktop),
  })).filter((group) => group.items.length > 0);

  const revokeGrant = async (grant: ApprovalGrant) => {
    setRevokingGrant(grant.id);
    try {
      await api.revokeApprovalGrant(grant.id);
      toast.success('已撤销该授权，同类操作将重新逐次询问');
      await loadGrants();
    } catch (e) {
      toast.error(errMsg(e, '撤销授权失败'));
    } finally {
      setRevokingGrant(null);
    }
  };

  const grantScopeLabel: Record<ApprovalGrant['scope'], string> = {
    session: '本会话',
    task: '本任务',
    workspace: '本工作区',
  };
  const grantsNow = Date.now();
  const grantIsActive = (g: ApprovalGrant) => !g.revokedAt && (g.expiresAt == null || g.expiresAt > grantsNow);
  const activeGrants = (grants ?? []).filter(grantIsActive);
  const inactiveGrants = (grants ?? []).filter((g) => !grantIsActive(g));
  const visibleGrants = showInactiveGrants ? [...activeGrants, ...inactiveGrants] : activeGrants;

  const onCopied = (label: string) => toast.success(`已复制${label}`);
  const onCopyFailed = () => toast.error('复制失败，请手动选择文本复制');

  // 桌面更新：版本行按钮与更新中心共用 UpdateProvider 的状态与动作。
  const updateState = desktop ? (update?.state ?? null) : null;
  const updatePhase = updateState?.phase ?? 'idle';
  const updateChecking = updatePhase === 'checking';
  const updateReady = updatePhase === 'ready';
  const updatePercent = Math.min(100, Math.max(0, Math.round(updateState?.percent ?? 0)));
  const updateLatest = updateState?.latestVersion ?? '';
  let updateStatus: { tone: 'ok' | 'accent' | 'warn' | 'muted'; label: string } | null = null;
  if (updateState) {
    switch (updatePhase) {
      case 'checking':
        updateStatus = { tone: 'muted', label: '正在检查更新…' };
        break;
      case 'up-to-date':
        updateStatus = { tone: 'ok', label: '已是最新版本' };
        break;
      case 'available':
        updateStatus = { tone: 'accent', label: updateLatest ? `发现新版本 v${updateLatest}` : '发现新版本' };
        break;
      case 'downloading':
        updateStatus = { tone: 'accent', label: `正在下载更新 ${updatePercent}%` };
        break;
      case 'verifying':
        updateStatus = { tone: 'accent', label: '正在校验安装包' };
        break;
      case 'paused':
        updateStatus = {
          tone: 'warn',
          label: updateLatest ? `更新已暂停 ${updatePercent}% · v${updateLatest}` : `更新已暂停 ${updatePercent}%`,
        };
        break;
      case 'ready':
        updateStatus = { tone: 'ok', label: updateLatest ? `更新已就绪 v${updateLatest}` : '更新已就绪' };
        break;
      case 'installing':
        updateStatus = { tone: 'accent', label: '正在重启更新…' };
        break;
      case 'error':
        updateStatus = { tone: 'warn', label: updateLatest ? '更新下载失败' : '上次检查失败' };
        break;
      default:
        updateStatus = null;
    }
  }

  const handleOpenDir = async (kind: 'data' | 'logs') => {
    if (openingDir) return;
    setOpeningDir(kind);
    try {
      const ok = kind === 'data' ? await openDesktopDataDir() : await openDesktopLogsDir();
      if (!ok) toast.error(kind === 'data' ? '无法打开数据目录' : '无法打开日志目录');
    } catch (e) {
      toast.error(errMsg(e, kind === 'data' ? '打开数据目录失败' : '打开日志目录失败'));
    } finally {
      setOpeningDir(null);
    }
  };

  const saveRoot = async (path: string) => {
    setSavingRoot(true);
    try {
      const res = await api.putSettings({ worktreeRoot: path });
      setSettings(res);
      const isDefault = res.isDefaultWorktreeRoot;
      toast.success(isDefault ? `已恢复默认 Worktree 根目录：${res.worktreeRoot}` : `Worktree 根目录已更新为 ${res.worktreeRoot}`);
    } catch (e) {
      toast.error(errMsg(e, '保存 Worktree 根目录失败'));
    } finally {
      setSavingRoot(false);
    }
  };

  const saveDefaultWorkspace = async () => {
    if (!settings || !defaultWsChoice || savingDefaultWs || defaultWsChoice === settings.defaultWorkspaceId) return;
    setSavingDefaultWs(true);
    try {
      const res = await api.putSettings({ defaultWorkspaceId: defaultWsChoice });
      setSettings(res);
      setDefaultWsChoice(res.defaultWorkspaceId);
      toast.success(`已将「${res.defaultWorkspaceName}」设为默认工作区`);
      void loadWorkspaces();
    } catch (e) {
      toast.error(errMsg(e, '设置默认工作区失败'));
    } finally {
      setSavingDefaultWs(false);
    }
  };

  const refreshAll = () => {
    void loadSettings(settings !== null);
    void loadWorkspaces();
  };

  return (
    <div className="page settings-page" ref={pageRef}>
      <div className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Settings aria-hidden="true" size={18} />
            </span>
            <h1 className="page-title">设置</h1>
          </div>
          <p className="page-desc">模型、外观、自主权与工作区等设置。修改即时生效并持久化到本机数据目录；MCP、Hooks 等可选能力在侧栏「能力」中按需进入。</p>
        </div>
        <div className="page-actions">
          <IconButton label="刷新设置" variant="ghost" onClick={refreshAll} loading={loading}>
            <RefreshCw aria-hidden="true" size={15} />
          </IconButton>
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分区" ref={navRef}>
          {visibleGroups.map((group) => (
            <div className="settings-nav-group" key={group.id}>
              <div className="settings-nav-group-label">{group.label}</div>
              <div className="settings-nav-items">
                {group.items.map((item) => {
                  const active = section === item.id;
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        navItemRefs.current[item.id] = el;
                      }}
                      type="button"
                      className={cx('settings-nav-item', active && 'is-active')}
                      aria-current={active ? 'true' : undefined}
                      title={item.hint}
                      onClick={() => setSection(item.id)}
                    >
                      <span className="settings-nav-icon" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="settings-nav-label">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="settings-content" ref={contentRef}>
          {error && !settings ? (
            <ErrorBanner message={error} onRetry={() => void loadSettings()} />
          ) : loading && !settings ? (
            <div className="settings-stack" aria-busy="true">
              <div className="section-card">
                <div className="skeleton skeleton-line" style={{ width: '24%', height: 18 }} />
                <div className="skeleton skeleton-line" style={{ width: '85%' }} />
                <div className="skeleton skeleton-line" style={{ width: '60%' }} />
              </div>
            </div>
          ) : settings ? (
            <>
              <div className="settings-panel" hidden={section !== 'models'}>
                {/* ---------- 模型：直接展示供应商与模型列表，不再经过中间入口卡片 ---------- */}
                <ModelsPage embedded />
              </div>
              <div className="settings-panel" hidden={section !== 'utility'}>
                <UtilityModelPanel settings={settings} onSettings={setSettings} />
              </div>
              <div className="settings-panel" hidden={section !== 'subagent'}>
                <SubagentModelPanel settings={settings} onSettings={setSettings} />
              </div>
              <div className="settings-panel" hidden={section !== 'websearch'}>
                <WebSearchPanel />
              </div>
              <div className="settings-panel" hidden={section !== 'workstyle'}>
                <AssistantPanel settings={settings} onSettings={setSettings} section="workstyle" />
              </div>
              <div className="settings-panel" hidden={section !== 'metrics'}>
                <AssistantPanel settings={settings} onSettings={setSettings} section="metrics" onJumpToSection={jumpToSettingsSection} />
              </div>
              <div className="settings-panel" hidden={section !== 'workspace'}>
                {/* ---------- 工作区与 Worktree ---------- */}
                <section className="section-card" aria-labelledby="settings-worktree-title">
                  <div className="section-head">
                    <div className="section-head-main">
                      <h2 className="section-title" id="settings-worktree-title">
                        <span className="section-icon">
                          <HardDrive size={16} aria-hidden="true" />
                        </span>
                        工作区与 Worktree
                      </h2>
                      <p className="section-desc">
                        新建任务默认创建独立 worktree；新建对话默认在开始开发（转为任务）时才创建。系统设置只决定这些目录放在哪，避免占满系统盘 / C 盘；旧 worktree 不随根目录修改而移动。
                        默认规则：取数据目录所在盘的 <code className="mono">&lt;盘符&gt;:\starup-worktrees</code>。
                      </p>
                    </div>
                  </div>

                  <div className="wt-root-card default-ws-card">
                    <div className="wt-root-main">
                      <div className="wt-root-label-row">
                        <span className="wt-root-label">当前默认工作区</span>
                        <Badge variant="accent" dot>
                          默认
                        </Badge>
                      </div>
                      <div className="default-ws-head">
                        <strong className="default-ws-name">{settings.defaultWorkspaceName}</strong>
                        <div className="wt-root-path-row">
                          <code className="wt-root-path mono" title={settings.defaultWorkspacePath}>
                            {settings.defaultWorkspacePath}
                          </code>
                          <CopyButton
                            text={settings.defaultWorkspacePath}
                            label="默认工作区路径"
                            onCopied={onCopied}
                            onFailed={onCopyFailed}
                          />
                        </div>
                      </div>
                      <div className="wt-root-hint">
                        未指定工作区的新会话都会归入这里；删除其他工作区时，其下的会话与任务也会自动迁移到这里。未手动指定时，系统会自动在合适的位置创建默认工作区：
                        <code className="mono">{settings.defaultWorkspaceAutoRoot}</code>
                      </div>
                    </div>
                    <div className="wt-root-actions default-ws-actions">
                      {defaultWsError ? (
                        <button type="button" className="link-btn" onClick={() => void loadWorkspaces()}>
                          工作区列表加载失败，重试
                        </button>
                      ) : (
                        <Select
                          aria-label="选择默认工作区"
                          wrapperClassName="default-ws-select"
                          value={defaultWsChoice}
                          disabled={savingDefaultWs || workspaces.length === 0}
                          onChange={(e) => setDefaultWsChoice(e.target.value)}
                        >
                          {!workspaces.some((w) => w.id === defaultWsChoice) && settings.defaultWorkspaceId && (
                            <option value={settings.defaultWorkspaceId}>{settings.defaultWorkspaceName}</option>
                          )}
                          {workspaces.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.name}
                              {ws.isDefault ? '（当前默认）' : ''}
                            </option>
                          ))}
                        </Select>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={savingDefaultWs}
                        disabled={defaultWsError !== null || !defaultWsChoice || defaultWsChoice === settings.defaultWorkspaceId}
                        onClick={() => void saveDefaultWorkspace()}
                      >
                        设为默认
                      </Button>
                    </div>
                  </div>

                  <div className="grants-card">
                    <div className="wt-list-head">
                      <div className="wt-list-title-row">
                        <h3 className="wt-list-title">已记住的授权</h3>
                        {grants !== null && (
                          <span className="wt-list-count">
                            有效 {activeGrants.length} 条{inactiveGrants.length > 0 ? ` · 已失效 ${inactiveGrants.length} 条` : ''}
                          </span>
                        )}
                        {grantsLoading && (
                          <span className="wt-list-loading">
                            <Spinner size={13} />
                            正在加载…
                          </span>
                        )}
                      </div>
                      <div className="grants-head-actions">
                        {inactiveGrants.length > 0 && (
                          <label className="grants-inactive-toggle">
                            <input
                              type="checkbox"
                              checked={showInactiveGrants}
                              onChange={(e) => setShowInactiveGrants(e.target.checked)}
                            />
                            显示已失效
                          </label>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={<RefreshCw aria-hidden="true" size={13} className={grantsLoading ? 'spin' : undefined} />}
                          onClick={() => void loadGrants()}
                          disabled={grantsLoading}
                        >
                          刷新
                        </Button>
                      </div>
                    </div>
                    <p className="grants-hint">
                      审批时选择「本会话 / 本任务 / 本工作区内都允许」后，同类操作会在有效期内自动放行并写入审计。
                      授权只匹配同一个动作键（例如 <code className="mono">write:write</code>、<code className="mono">publish:git-push</code>），
                      不同动作仍需单独批准；硬性拒绝、策略明确禁止与只读隔离永远不受授权影响。撤销后立即恢复逐次审批。
                    </p>
                    {grantsError ? (
                      <ErrorBanner message={grantsError} onRetry={() => void loadGrants()} />
                    ) : grants === null ? (
                      <div className="wt-skeletons" aria-busy="true">
                        <div className="wt-card wt-card-skeleton">
                          <div className="skeleton skeleton-line" style={{ width: '34%', height: 16 }} />
                          <div className="skeleton skeleton-line" style={{ width: '62%' }} />
                        </div>
                      </div>
                    ) : visibleGrants.length === 0 ? (
                      <div className="wt-empty">
                        <EmptyState
                          compact
                          icon={<ShieldCheck aria-hidden="true" size={26} />}
                          title={showInactiveGrants && inactiveGrants.length > 0 ? '暂无有效的授权' : '还没有记住任何授权'}
                          description="当某个操作反复需要你确认时，可以在审批卡片上选择作用域授权；之后同类操作会自动放行并留下审计记录，随时可以在这里撤销。"
                        />
                      </div>
                    ) : (
                      <div className="grants-list">
                        {visibleGrants.map((g) => {
                          const active = grantIsActive(g);
                          const expired = !g.revokedAt && g.expiresAt != null && g.expiresAt <= grantsNow;
                          return (
                            <div key={g.id} className={cx('grants-row', !active && 'is-inactive')}>
                              <div className="grants-row-main">
                                <div className="grants-row-title">
                                  <Badge variant={active ? 'accent' : 'neutral'} dot>
                                    {grantScopeLabel[g.scope]}
                                  </Badge>
                                  <span className="grants-row-name">{g.title || g.toolName || g.actionKey}</span>
                                  <code className="mono grants-row-key">{g.actionKey}</code>
                                  {g.revokedAt ? (
                                    <Badge variant="neutral">已撤销</Badge>
                                  ) : expired ? (
                                    <Badge variant="warn">已过期</Badge>
                                  ) : (
                                    <Badge variant="success">有效</Badge>
                                  )}
                                </div>
                                <div className="grants-row-meta">
                                  <span>作用域 ID：<code className="mono">{g.scopeId}</code></span>
                                  <span>审批于 {formatDateTime(g.createdAt)}</span>
                                  {g.revokedAt
                                    ? ` · 撤销于 ${formatDateTime(g.revokedAt)}`
                                    : expired
                                      ? ` · 过期于 ${formatDateTime(g.expiresAt ?? 0)}`
                                      : g.expiresAt == null
                                        ? ' · 长期有效'
                                        : ` · 有效至 ${formatDateTime(g.expiresAt)}（${relativeTime(g.expiresAt, grantsNow)}）`}
                                </div>
                              </div>
                              {active && (
                                <Button
                                  variant="danger-ghost"
                                  size="sm"
                                  icon={<Trash2 aria-hidden="true" size={13} />}
                                  loading={revokingGrant === g.id}
                                  disabled={revokingGrant !== null}
                                  onClick={() => void revokeGrant(g)}
                                >
                                  撤销
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="wt-root-card">
                    <div className="wt-root-main">
                      <div className="wt-root-label-row">
                        <span className="wt-root-label">当前 Worktree 根目录</span>
                        {settings.isDefaultWorktreeRoot ? (
                          <Badge variant="neutral" dot>
                            默认位置
                          </Badge>
                        ) : (
                          <Badge variant="accent" dot>
                            自定义位置
                          </Badge>
                        )}
                      </div>
                      <div className="wt-root-path-row">
                        <code className="wt-root-path mono" title={settings.worktreeRoot}>
                          {settings.worktreeRoot || '（未设置）'}
                        </code>
                        <CopyButton text={settings.worktreeRoot} label="根目录路径" onCopied={onCopied} onFailed={onCopyFailed} />
                      </div>
                      <div className="wt-root-hint">
                        仅影响之后新建的 worktree；修改时会自动创建不存在的新目录。默认位置：
                        <code className="mono">{settings.defaultWorktreeRoot}</code>
                      </div>
                    </div>
                    <div className="wt-root-actions">
                      {!settings.isDefaultWorktreeRoot && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={savingRoot}
                          onClick={() => void saveRoot(settings.defaultWorktreeRoot)}
                        >
                          恢复默认
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<FolderOpen aria-hidden="true" size={14} />}
                        disabled={savingRoot}
                        onClick={() => setFsOpen(true)}
                      >
                        修改
                      </Button>
                    </div>
                  </div>
                </section>
              </div>
              <div className="settings-panel" hidden={section !== 'appearance'}>
                {/* ---------- 外观 ---------- */}
                <section className="section-card" aria-labelledby="settings-appearance-title">
                  <div className="section-head">
                    <div className="section-head-main">
                      <h2 className="section-title" id="settings-appearance-title">
                        <span className="section-icon">
                          <Sun size={16} aria-hidden="true" />
                        </span>
                        外观
                      </h2>
                      <p className="section-desc">
                        选择界面主题，立即生效并持久化到浏览器 <code className="mono">localStorage['starup.theme']</code>；「跟随系统」会随系统的深浅色设置自动切换。侧栏底部也提供快捷切换。
                      </p>
                    </div>
                  </div>
                  <div className="theme-cards" role="group" aria-label="界面主题">
                    <button
                      type="button"
                      className={cx('theme-card', preference === 'dark' && 'is-active')}
                      aria-pressed={preference === 'dark'}
                      onClick={() => setPreference('dark')}
                    >
                      <span className="theme-preview theme-preview-dark" aria-hidden="true">
                        <span className="tp-side">
                          <span className="tp-dot is-accent" />
                          <span className="tp-line" style={{ width: '70%' }} />
                          <span className="tp-line" style={{ width: '55%' }} />
                          <span className="tp-line is-active" style={{ width: '82%' }} />
                          <span className="tp-line" style={{ width: '60%' }} />
                        </span>
                        <span className="tp-main">
                          <span className="tp-line is-title" style={{ width: '40%' }} />
                          <span className="tp-bubble is-user" />
                          <span className="tp-bubble is-ai" />
                          <span className="tp-bubble is-ai is-short" />
                        </span>
                      </span>
                      <span className="theme-card-foot">
                        <span className="theme-card-name">
                          <Moon size={15} aria-hidden="true" />
                          深色
                        </span>
                        <span className="theme-card-desc">低亮度黑灰层级，适合长时间专注</span>
                        <span className={cx('theme-card-check', preference === 'dark' && 'is-on')} aria-hidden="true">
                          {preference === 'dark' && <Check aria-hidden="true" size={13} strokeWidth={3} />}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={cx('theme-card', preference === 'light' && 'is-active')}
                      aria-pressed={preference === 'light'}
                      onClick={() => setPreference('light')}
                    >
                      <span className="theme-preview theme-preview-light" aria-hidden="true">
                        <span className="tp-side">
                          <span className="tp-dot is-accent" />
                          <span className="tp-line" style={{ width: '70%' }} />
                          <span className="tp-line" style={{ width: '55%' }} />
                          <span className="tp-line is-active" style={{ width: '82%' }} />
                          <span className="tp-line" style={{ width: '60%' }} />
                        </span>
                        <span className="tp-main">
                          <span className="tp-line is-title" style={{ width: '40%' }} />
                          <span className="tp-bubble is-user" />
                          <span className="tp-bubble is-ai" />
                          <span className="tp-bubble is-ai is-short" />
                        </span>
                      </span>
                      <span className="theme-card-foot">
                        <span className="theme-card-name">
                          <Sun size={15} aria-hidden="true" />
                          浅色
                        </span>
                        <span className="theme-card-desc">明亮白底与清晰边框，适合白天与投屏</span>
                        <span className={cx('theme-card-check', preference === 'light' && 'is-on')} aria-hidden="true">
                          {preference === 'light' && <Check aria-hidden="true" size={13} strokeWidth={3} />}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={cx('theme-card', preference === 'system' && 'is-active')}
                      aria-pressed={preference === 'system'}
                      onClick={() => setPreference('system')}
                    >
                      <span className="theme-preview theme-preview-system" aria-hidden="true">
                        <span className="tp-side">
                          <span className="tp-dot is-accent" />
                          <span className="tp-line" style={{ width: '70%' }} />
                          <span className="tp-line" style={{ width: '55%' }} />
                          <span className="tp-line is-active" style={{ width: '82%' }} />
                          <span className="tp-line" style={{ width: '60%' }} />
                        </span>
                        <span className="tp-main">
                          <span className="tp-line is-title" style={{ width: '40%' }} />
                          <span className="tp-bubble is-user" />
                          <span className="tp-bubble is-ai" />
                          <span className="tp-bubble is-ai is-short" />
                        </span>
                      </span>
                      <span className="theme-card-foot">
                        <span className="theme-card-name">
                          <Monitor size={15} aria-hidden="true" />
                          跟随系统
                        </span>
                        <span className="theme-card-desc">跟随操作系统的深浅色设置自动切换</span>
                        <span className={cx('theme-card-check', preference === 'system' && 'is-on')} aria-hidden="true">
                          {preference === 'system' && <Check aria-hidden="true" size={13} strokeWidth={3} />}
                        </span>
                      </span>
                    </button>
                  </div>

                  {/* ---------- 阅读 ---------- */}
                  <div className="reading-settings" role="group" aria-labelledby="settings-reading-title">
                    <div className="reading-settings-head">
                      <h3 className="reading-settings-title" id="settings-reading-title">
                        阅读
                      </h3>
                      <p className="reading-settings-desc">
                        调整正文与消息的阅读宽度、内容字号、信息密度和动效；改动立即生效并持久化到浏览器{' '}
                        <code className="mono">localStorage['starup.reading']</code>。
                      </p>
                    </div>
                    <div className="reading-rows">
                      <div className="reading-row">
                        <div className="reading-row-main">
                          <span className="reading-row-label" id="reading-width-label">
                            阅读宽度
                          </span>
                          <span className="reading-row-hint">标准保持现有版心；宽屏 / 铺满放宽对话正文列与输入区</span>
                        </div>
                        <SegmentedControl
                          label="阅读宽度"
                          value={readingPrefs.width}
                          options={READING_WIDTH_OPTIONS}
                          onChange={(width) => updateReadingPrefs({ width })}
                        />
                      </div>
                      <div className="reading-row">
                        <div className="reading-row-main">
                          <span className="reading-row-label" id="reading-font-size-label">
                            内容字号
                          </span>
                          <span className="reading-row-hint">只作用于 Markdown 正文与消息正文，不放大界面其他区域</span>
                        </div>
                        <SegmentedControl
                          label="内容字号"
                          value={readingPrefs.fontSize}
                          options={READING_FONT_SIZE_OPTIONS}
                          onChange={(fontSize) => updateReadingPrefs({ fontSize })}
                        />
                      </div>
                      <div className="reading-row">
                        <div className="reading-row-main">
                          <span className="reading-row-label" id="reading-density-label">
                            信息密度
                          </span>
                          <span className="reading-row-hint">紧凑会略微收紧消息、列表与卡片间距</span>
                        </div>
                        <SegmentedControl
                          label="信息密度"
                          value={readingPrefs.density}
                          options={READING_DENSITY_OPTIONS}
                          onChange={(density) => updateReadingPrefs({ density })}
                        />
                      </div>
                      <div className="reading-row">
                        <div className="reading-row-main">
                          <span className="reading-row-label" id="reading-motion-label">
                            动效
                          </span>
                          <span className="reading-row-hint">跟随系统时沿用系统的「减少动态效果」设置</span>
                        </div>
                        <SegmentedControl
                          label="动效"
                          value={readingPrefs.motion}
                          options={READING_MOTION_OPTIONS}
                          onChange={(motion) => updateReadingPrefs({ motion })}
                        />
                      </div>
                    </div>
                  </div>
                </section>
              </div>
              <div className="settings-panel" hidden={section !== 'speech'}>
                <SpeechPanel />
              </div>
              {desktop && (
                <div className="settings-panel" hidden={section !== 'desktop'}>
                  <DesktopCompanionPanel />
                </div>
              )}
              <div className="settings-panel" hidden={section !== 'about'}>
                {/* ---------- 关于 ---------- */}
                <section className="section-card" aria-labelledby="settings-about-title">
                  <div className="section-head">
                    <div className="section-head-main">
                      <h2 className="section-title" id="settings-about-title">
                        <span className="section-icon">
                          <Info size={16} aria-hidden="true" />
                        </span>
                        关于
                      </h2>
                      <p className="section-desc">版本、本机目录与运行状态。桌面版可在这里检查更新，或直接打开数据目录与日志目录；以上信息只读。</p>
                    </div>
                    <div className="section-head-side">
                      {health?.ok ? (
                        <Badge variant="success" dot>
                          服务运行正常
                        </Badge>
                      ) : health ? (
                        <Badge variant="danger" dot>
                          服务状态异常
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  <div className="about-grid">
                    <div className="about-row">
                      <span className="about-key">
                        <Zap size={14} aria-hidden="true" />
                        版本
                      </span>
                      <span className="about-val">
                        <Badge variant="outline" mono>
                          StarUp v{settings.version}
                        </Badge>
                        {desktop && <Badge variant="accent">桌面版</Badge>}
                        {updateStatus && (
                          <span
                            className={`update-settings-status is-${updateStatus.tone}`}
                            role="status"
                            aria-live="polite"
                          >
                            <span className="update-settings-dot" aria-hidden="true" />
                            {updateStatus.label}
                          </span>
                        )}
                      </span>
                      <span className="about-action">
                        {desktop && (
                          updateReady ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={<ArrowUpCircle aria-hidden="true" size={13} />}
                              onClick={() => update?.openPanel()}
                            >
                              查看更新
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={<RefreshCw aria-hidden="true" size={13} />}
                              loading={updateChecking}
                              disabled={updateChecking || !update}
                              onClick={() => void update?.checkNow()}
                            >
                              {updateChecking ? '检查中…' : '检查更新'}
                            </Button>
                          )
                        )}
                      </span>
                    </div>
                    <div className="about-row">
                      <span className="about-key">
                        <Database size={14} aria-hidden="true" />
                        数据目录
                      </span>
                      <span className="about-val">
                        <code className="about-code mono" title={settings.dataDir}>
                          {settings.dataDir}
                        </code>
                      </span>
                      <span className="about-action">
                        {desktop && (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<FolderOpen aria-hidden="true" size={13} />}
                            loading={openingDir === 'data'}
                            onClick={() => void handleOpenDir('data')}
                          >
                            打开文件夹
                          </Button>
                        )}
                        <CopyButton text={settings.dataDir} label="数据目录" onCopied={onCopied} onFailed={onCopyFailed} />
                      </span>
                    </div>
                    {desktop && (
                      <div className="about-row">
                        <span className="about-key">
                          <FileText size={14} aria-hidden="true" />
                          日志目录
                        </span>
                        <span className="about-val">
                          <span className="about-muted">运行日志与后台服务输出，排查问题时可先查看这里。</span>
                        </span>
                        <span className="about-action">
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<FolderOpen aria-hidden="true" size={13} />}
                            loading={openingDir === 'logs'}
                            onClick={() => void handleOpenDir('logs')}
                          >
                            打开日志目录
                          </Button>
                        </span>
                      </div>
                    )}
                    <div className="about-row">
                      <span className="about-key">
                        <Database size={14} aria-hidden="true" />
                        Web 数据库
                      </span>
                      <span className="about-val">
                        {health?.webDbPath ? (
                          <code className="about-code mono" title={health.webDbPath}>
                            {health.webDbPath}
                          </code>
                        ) : (
                          <span className="about-muted">{health ? '未提供' : '读取中…'}</span>
                        )}
                      </span>
                      <span className="about-action">
                        <CopyButton text={health?.webDbPath ?? ''} label="Web 数据库路径" onCopied={onCopied} onFailed={onCopyFailed} />
                      </span>
                    </div>
                    <div className="about-row">
                      <span className="about-key">
                        <FileJson size={14} aria-hidden="true" />
                        OpenCode 配置
                      </span>
                      <span className="about-val">
                        <code className="about-code mono" title={settings.opencodeConfigPath}>
                          {settings.opencodeConfigPath || '—'}
                        </code>
                        {settings.opencodeConfigAvailable ? (
                          <Badge variant="success" dot>
                            已检测到
                          </Badge>
                        ) : (
                          <Badge variant="neutral" dot>
                            未找到
                          </Badge>
                        )}
                      </span>
                      <span className="about-action">
                        <CopyButton text={settings.opencodeConfigPath} label="OpenCode 配置路径" onCopied={onCopied} onFailed={onCopyFailed} />
                      </span>
                    </div>
                  </div>

                  <div className="callout callout-info exec-note">
                    <Zap size={15} aria-hidden="true" />
                    <div className="callout-sub">
                      <strong>执行模式</strong>
                      <span>自主执行 · 动作级自主权可配置 · Git 命令不设禁止清单 · 仅在用户发送消息/创建带描述任务时驱动 AI · 提交需在任务面板确认</span>
                    </div>
                    <span className="exec-note-side">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      动作级策略
                    </span>
                  </div>

                  {health && !health.ok && (
                    <div className="callout callout-danger settings-health-warn" role="alert">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <div className="callout-sub">
                        <strong>健康检查未通过</strong>
                        <span>后端 /health 返回异常，请检查服务日志与数据目录权限。</span>
                      </div>
                    </div>
                  )}
                </section>
              </div>
            </>
          ) : null}
        </div>
      </div>

      <FsPicker
        open={fsOpen}
        title="选择 Worktree 根目录"
        initialPath={settings?.worktreeRoot ?? ''}
        onClose={() => setFsOpen(false)}
        onSelect={(path) => {
          setFsOpen(false);
          if (path && path !== settings?.worktreeRoot) void saveRoot(path);
        }}
      />
    </div>
  );
}
