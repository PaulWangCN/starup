import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import '../styles/settings.css';
import '../styles/settings-assistant.css';
import '../styles/capabilities.css';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  ExternalLink,
  FileText,
  FileJson,
  FolderOpen,
  GitBranch,
  HardDrive,
  Info,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { ApprovalGrant, HealthInfo, SettingsInfo, Workspace, WorktreeRecord } from '../types';
import { useToast } from '../components/ToastProvider';
import { Badge, Button, EmptyState, ErrorBanner, IconButton, Select, Spinner } from '../components/ui';
import { FsPicker } from '../components/FsPicker';
import { CleanupDialog, type CleanupTarget } from '../components/git/GitDialogs';
import { AssistantPanel } from '../components/settings/AssistantPanel';
import { DesktopCompanionPanel } from '../components/settings/DesktopCompanionPanel';
import { WebSearchPanel } from '../components/settings/WebSearchPanel';
import { SpeechPanel } from '../components/settings/SpeechPanel';
import { UtilityModelPanel } from '../components/settings/UtilityModelPanel';
import { useUpdate } from '../components/update/UpdateProvider';
import { useTheme } from '../hooks/useTheme';
import { copyText } from '../lib/clipboard';
import { cx } from '../lib/cx';
import { basename, formatBytes, formatDateTime, formatDuration, relativeTime } from '../lib/format';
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
      <Copy size={13} />
    </IconButton>
  );
}

interface SetupLink {
  href: string;
  icon: ReactNode;
  title: string;
  tag: string;
  desc: string;
}

/** 仍归设置管理的两个配置入口；Skills、MCP、Hooks 等可选能力已归入侧栏一级「能力」。 */
const SETUP_LINKS: SetupLink[] = [
  {
    href: '#/models',
    icon: <Cpu size={18} aria-hidden="true" />,
    title: '模型',
    tag: '供应商与默认',
    desc: '配置模型供应商、API Key 与全局默认模型。',
  },
];

interface WorktreeCardProps {
  record: WorktreeRecord;
  busy?: boolean;
  sizePending?: boolean;
  onCleanup: (record: WorktreeRecord) => void;
  onCopied: (label: string) => void;
  onCopyFailed: () => void;
}

function WorktreeCard({ record, busy, sizePending, onCleanup, onCopied, onCopyFailed }: WorktreeCardProps) {
  const missing = record.status === 'missing';
  const dirName = basename(record.path);
  const dirty = record.dirty === true;
  const unmerged = record.merged === false;
  const hasIssue = dirty || unmerged || missing;
  const probing = record.status === 'active' && record.dirty == null && record.merged == null && !record.error;

  return (
    <article className={cx('wt-card', missing && 'is-missing', hasIssue && 'is-warn')}>
      <div className="wt-card-main">
        <div className="wt-card-title-row">
          <span className="wt-branch mono" title="Worktree 分支">
            <GitBranch size={14} aria-hidden="true" />
            {record.branch || '（未知分支）'}
          </span>
          {dirName && <span className="wt-dirname mono">{dirName}</span>}
          <span className="wt-badges">
            {missing ? (
              <Badge variant="danger" dot>
                目录缺失
              </Badge>
            ) : (
              <Badge variant="success" dot>
                目录正常
              </Badge>
            )}
            {probing && (
              <Badge variant="neutral" dot>
                检测中
              </Badge>
            )}
            {record.dirty === false && (
              <Badge variant="neutral" dot>
                干净
              </Badge>
            )}
            {dirty && (
              <Badge variant="danger" dot>
                有未提交改动
              </Badge>
            )}
            {record.merged === true && (
              <Badge variant="accent" dot>
                已合并
              </Badge>
            )}
            {unmerged && (
              <Badge variant="danger" dot>
                未合并
              </Badge>
            )}
          </span>
        </div>

        <div className="wt-meta">
          <div className="wt-meta-item">
            <span className="wt-meta-label">仓库</span>
            <span className="wt-meta-value">
              <span className="wt-repo-name">{record.repoName}</span>
              {record.repoRoot && (
                <span className="wt-repo-root mono" title={record.repoRoot}>
                  {record.repoRoot}
                </span>
              )}
            </span>
          </div>
          <div className="wt-meta-item">
            <span className="wt-meta-label">所属会话</span>
            <span className="wt-meta-value wt-session-value">
              {record.sessionExists && record.sessionId ? (
                <>
                  <a className="wt-session-link" href={`#/chat/${encodeURIComponent(record.sessionId)}`} title="在对话中打开">
                    {record.sessionTitle || '未命名会话'}
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                </>
              ) : (
                <>
                  <Badge variant="warn">任务已删除</Badge>
                  {record.sessionTitle && <span className="wt-meta-muted">{record.sessionTitle}</span>}
                  {!record.sessionId && <span className="wt-meta-muted">orphan worktree</span>}
                </>
              )}
            </span>
          </div>
          <div className="wt-meta-item">
            <span className="wt-meta-label">路径</span>
            <span className="wt-meta-value wt-path-value">
              <code className="wt-path mono" title={record.path}>
                {record.path}
              </code>
              <CopyButton text={record.path} label="路径" onCopied={onCopied} onFailed={onCopyFailed} />
            </span>
          </div>
          <div className="wt-meta-item">
            <span className="wt-meta-label">占用</span>
            <span className="wt-meta-value">
              <span className="mono">
                {record.sizeBytes == null
                  ? (missing || record.error || !sizePending ? '—' : '统计中…')
                  : formatBytes(record.sizeBytes)}
              </span>
              <span className="wt-meta-muted">
                基线 {record.baseBranch || '—'} · 创建于 {relativeTime(record.createdAt)}
              </span>
            </span>
          </div>
          {record.error && (
            <div className="wt-meta-item">
              <span className="wt-meta-label">说明</span>
              <span className="wt-meta-value">
                <span className="wt-meta-muted">{record.error}</span>
              </span>
            </div>
          )}
        </div>
      </div>

      <div className="wt-card-side">
        <Button
          variant="secondary"
          size="sm"
          icon={<Trash2 size={13} />}
          loading={busy}
          title={missing ? '从受管记录中销账（目录已不存在）' : '清理该 worktree 目录'}
          onClick={() => onCleanup(record)}
        >
          清理
        </Button>
      </div>
    </article>
  );
}

export function SettingsPage() {
  const toast = useToast();
  const { theme, setTheme } = useTheme();
  const update = useUpdate();
  const desktop = isDesktop();

  const [settings, setSettings] = useState<SettingsInfo | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [worktrees, setWorktrees] = useState<WorktreeRecord[] | null>(null);
  const [wtLoading, setWtLoading] = useState(true);
  const [wtHydrating, setWtHydrating] = useState(false);
  const [wtSizing, setWtSizing] = useState(false);
  const [wtError, setWtError] = useState<string | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);

  const [fsOpen, setFsOpen] = useState(false);
  const [savingRoot, setSavingRoot] = useState(false);
  const [cleanupTarget, setCleanupTarget] = useState<CleanupTarget | null>(null);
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
  const wtReqRef = useRef(0);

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

  const loadWorktrees = useCallback(async () => {
    const reqId = ++wtReqRef.current;
    setWtLoading(true);
    setWtHydrating(false);
    setWtSizing(false);
    setWtError(null);
    try {
      const res = await api.getWorktrees();
      if (reqId !== wtReqRef.current) return;
      setWorktrees(res.worktrees);
      setWtLoading(false);
      const queue = res.worktrees.filter((w) => w.status !== 'removed').map((w) => w.id);
      if (queue.length === 0) return;
      setWtHydrating(true);
      const activeCount = res.worktrees.filter((w) => w.status === 'active').length;
      if (activeCount > 0) setWtSizing(true);
      const sizesPromise = activeCount > 0
        ? api.getWorktreeSizes()
            .then(({ sizes }) => {
              if (reqId !== wtReqRef.current) return;
              setWorktrees((prev) => prev ? prev.map((w) => (
                w.status === 'active' && typeof sizes[w.id] === 'number' ? { ...w, sizeBytes: sizes[w.id] } : w
              )) : prev);
            })
            .catch(() => {})
            .finally(() => {
              if (reqId === wtReqRef.current) setWtSizing(false);
            })
        : Promise.resolve();
      let cursor = 0;
      const worker = async () => {
        while (cursor < queue.length) {
          if (reqId !== wtReqRef.current) return;
          const id = queue[cursor++];
          try {
            const detail = await api.getWorktree(id);
            if (reqId !== wtReqRef.current) return;
            setWorktrees((prev) => prev ? prev.map((w) => (w.id === id ? { ...w, ...detail.worktree } : w)) : prev);
          } catch {
            /* 单条探测失败保留摘要，下一次刷新会重试。 */
          }
        }
      };
      await Promise.all([
        Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker())),
        sizesPromise,
      ]);
    } catch (e) {
      if (reqId !== wtReqRef.current) return;
      setWtError(errMsg(e, '加载受管 Worktree 列表失败'));
    } finally {
      if (reqId === wtReqRef.current) {
        setWtLoading(false);
        setWtHydrating(false);
        setWtSizing(false);
      }
    }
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
    void loadWorktrees();
    void loadWorkspaces();
    void loadGrants();
  }, [loadSettings, loadWorktrees, loadWorkspaces, loadGrants]);

  useEffect(() => () => { wtReqRef.current++; }, []);

  useEffect(() => {
    if (settings?.defaultWorkspaceId) setDefaultWsChoice(settings.defaultWorkspaceId);
  }, [settings?.defaultWorkspaceId]);

  useInvalidate(['worktrees', 'workspaces'], () => {
    void loadWorktrees();
    void loadWorkspaces();
  });

  useInvalidate(['approvals'], () => {
    void loadGrants();
  });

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

  const active = useMemo(() => (worktrees ?? []).filter((w) => w.status !== 'removed'), [worktrees]);
  const removed = useMemo(
    () => (worktrees ?? []).filter((w) => w.status === 'removed').sort((a, b) => (b.removedAt ?? 0) - (a.removedAt ?? 0)),
    [worktrees],
  );
  const dirtyCount = active.filter((w) => w.dirty === true).length;
  const missingCount = active.filter((w) => w.status === 'missing').length;

  const refreshAll = () => {
    void loadSettings(settings !== null);
    void loadWorktrees();
    void loadWorkspaces();
  };

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <h1 className="page-title">
              <Settings size={20} aria-hidden="true" />
              设置
            </h1>
          </div>
          <p className="page-desc">模型、外观、自主权与工作区等设置。修改即时生效并持久化到本机数据目录；Skills、MCP、Hooks 等可选能力在侧栏「能力」中按需进入。</p>
        </div>
        <div className="page-actions">
          <IconButton label="刷新设置与 Worktree 列表" variant="ghost" onClick={refreshAll} loading={loading || wtLoading}>
            <RefreshCw size={15} />
          </IconButton>
        </div>
      </div>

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
        <div className="settings-stack">
          {/* ---------- 模型（设置侧入口） ---------- */}
          <section className="section-card" aria-labelledby="settings-setup-title">
            <div className="section-head">
              <div className="section-head-main">
                <h2 className="section-title" id="settings-setup-title">
                  <span className="section-icon">
                    <Cpu size={16} aria-hidden="true" />
                  </span>
                  模型
                </h2>
                <p className="section-desc">
                  配置留在设置里；Skills、MCP、Hooks 等可选能力已归入侧栏「能力」，需要时从那里进入。
                </p>
              </div>
            </div>
            <div className="settings-entry-grid">
              {SETUP_LINKS.map((item) => (
                <a key={item.href} href={item.href} className="cap-card" title={item.desc}>
                  <span className="cap-card-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="cap-card-body">
                    <span className="cap-card-head">
                      <span className="cap-card-title">{item.title}</span>
                      <span className="cap-card-tag">{item.tag}</span>
                    </span>
                    <span className="cap-card-desc">{item.desc}</span>
                  </span>
                  <ChevronRight size={15} className="cap-card-arrow" aria-hidden="true" />
                </a>
              ))}
            </div>
          </section>

          {/* ---------- 2.1 工作方式与自主权 / 产品度量 ---------- */}
          <AssistantPanel settings={settings} onSettings={setSettings} />

          {/* ---------- 联网搜索（WebSearch） ---------- */}
          <WebSearchPanel />

          {/* ---------- 2.5 辅助模型 ---------- */}
          <UtilityModelPanel settings={settings} onSettings={setSettings} />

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
                  新会话默认自动创建独立 worktree；系统设置只决定这些目录放在哪，避免占满系统盘 / C 盘；旧 worktree 不随根目录修改而移动。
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
                    icon={<RefreshCw size={13} className={grantsLoading ? 'spin' : undefined} />}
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
                    icon={<ShieldCheck size={26} />}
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
                            icon={<Trash2 size={13} />}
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
                  icon={<FolderOpen size={14} />}
                  disabled={savingRoot}
                  onClick={() => setFsOpen(true)}
                >
                  修改
                </Button>
              </div>
            </div>

            <div className="wt-list-head">
              <div className="wt-list-title-row">
                <h3 className="wt-list-title">受管 Worktree</h3>
                {worktrees !== null && (
                  <span className="wt-list-count">
                    共 {active.length} 个
                    {dirtyCount > 0 && <span className="wt-count-warn"> · 有未提交改动 {dirtyCount}</span>}
                    {missingCount > 0 && <span className="wt-count-warn"> · 目录缺失 {missingCount}</span>}
                  </span>
                )}
                {(wtLoading || wtHydrating) && (
                  <span className="wt-list-loading">
                    <Spinner size={13} />
                    {wtLoading ? '正在加载受管 Worktree…' : '正在检测 Git 状态与占用…'}
                  </span>
                )}
              </div>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} className={wtLoading ? 'spin' : undefined} />}
                onClick={() => void loadWorktrees()}
                disabled={wtLoading}
              >
                刷新
              </Button>
            </div>

            {wtError ? (
              <ErrorBanner message={wtError} onRetry={() => void loadWorktrees()} />
            ) : worktrees === null ? (
              <div className="wt-skeletons" aria-busy="true">
                {[0, 1].map((i) => (
                  <div key={i} className="wt-card wt-card-skeleton">
                    <div className="skeleton skeleton-line" style={{ width: '38%', height: 16 }} />
                    <div className="skeleton skeleton-line" style={{ width: '72%' }} />
                    <div className="skeleton skeleton-line" style={{ width: '55%' }} />
                  </div>
                ))}
              </div>
            ) : active.length === 0 ? (
              <div className="wt-empty">
                <EmptyState
                  compact
                  icon={<GitBranch size={26} />}
                  title="还没有受管的 Worktree"
                  description="新建会话或任务时开启「独立 worktree」，系统会在上面的根目录下自动创建并在此列出。清理后目录会从磁盘移除，分支可按需保留。"
                />
              </div>
            ) : (
              <div className="wt-list">
                {active.map((w) => (
                  <WorktreeCard
                    key={w.id}
                    record={w}
                    sizePending={wtSizing}
                    onCleanup={(r) =>
                      setCleanupTarget({ kind: 'worktree', id: r.id, branch: r.branch, path: r.path, label: r.branch || r.repoName })
                    }
                    onCopied={onCopied}
                    onCopyFailed={onCopyFailed}
                  />
                ))}
              </div>
            )}

            {removed.length > 0 && (
              <div className={cx('wt-history', showRemoved && 'is-open')}>
                <button
                  type="button"
                  className="wt-history-toggle"
                  aria-expanded={showRemoved}
                  onClick={() => setShowRemoved((v) => !v)}
                >
                  <ChevronDown size={14} className="wt-history-chevron" aria-hidden="true" />
                  已清理记录
                  <span className="wt-history-count">{removed.length}</span>
                  <span className="wt-history-hint">{showRemoved ? '收起' : '展开查看'}</span>
                </button>
                {showRemoved && (
                  <div className="wt-history-list">
                    {removed.map((w) => (
                      <div key={w.id} className="wt-history-row">
                        <div className="wt-history-main">
                          <code className="wt-history-branch mono">{w.branch || '（未知分支）'}</code>
                          <Badge variant="neutral" dot>
                            已清理
                          </Badge>
                          {w.merged === true && <Badge variant="outline">已合并</Badge>}
                          {w.merged === false && <Badge variant="outline">未合并</Badge>}
                          {!w.sessionExists && <Badge variant="warn">任务已删除</Badge>}
                        </div>
                        <div className="wt-history-sub">
                          <span className="mono wt-history-path" title={w.path}>
                            {w.path}
                          </span>
                          <span>
                            {w.repoName} · {w.sizeBytes == null ? '大小未知' : formatBytes(w.sizeBytes)} · 清理于{' '}
                            {w.removedAt ? `${formatDateTime(w.removedAt)}（${formatDuration(Date.now() - w.removedAt)}前）` : '—'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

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
                  选择界面主题，立即生效并持久化到浏览器 <code className="mono">localStorage['starup.theme']</code>；侧栏底部也提供快捷切换。
                </p>
              </div>
            </div>
            <div className="theme-cards" role="group" aria-label="界面主题">
              <button
                type="button"
                className={cx('theme-card', theme === 'dark' && 'is-active')}
                aria-pressed={theme === 'dark'}
                onClick={() => setTheme('dark')}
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
                  <span className={cx('theme-card-check', theme === 'dark' && 'is-on')} aria-hidden="true">
                    {theme === 'dark' && <Check size={13} strokeWidth={3} />}
                  </span>
                </span>
              </button>
              <button
                type="button"
                className={cx('theme-card', theme === 'light' && 'is-active')}
                aria-pressed={theme === 'light'}
                onClick={() => setTheme('light')}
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
                  <span className={cx('theme-card-check', theme === 'light' && 'is-on')} aria-hidden="true">
                    {theme === 'light' && <Check size={13} strokeWidth={3} />}
                  </span>
                </span>
              </button>
            </div>
          </section>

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
                        icon={<ArrowUpCircle size={13} />}
                        onClick={() => update?.openPanel()}
                      >
                        查看更新
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<RefreshCw size={13} />}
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
                      icon={<FolderOpen size={13} />}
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
                      icon={<FolderOpen size={13} />}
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
                  <FolderOpen size={14} aria-hidden="true" />
                  Skills 目录
                </span>
                <span className="about-val">
                  <code className="about-code mono" title={settings.skillsDir}>
                    {settings.skillsDir}
                  </code>
                </span>
                <span className="about-action">
                  <CopyButton text={settings.skillsDir} label="Skills 目录" onCopied={onCopied} onFailed={onCopyFailed} />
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

          {/* ---------- 语音输入（浏览器听写 / OpenAI 兼容服务端转写） ---------- */}
          <SpeechPanel />

          {/* ---------- 桌面顺手包（仅桌面端）：运行中防休眠 / 收件箱桌面通知 / 通知静音 ---------- */}
          {desktop && <DesktopCompanionPanel />}
        </div>
      ) : null}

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

      <CleanupDialog
        open={!!cleanupTarget}
        target={cleanupTarget}
        onClose={() => setCleanupTarget(null)}
        onDone={() => {
          void loadWorktrees();
        }}
      />
    </div>
  );
}
