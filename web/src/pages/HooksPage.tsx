import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/hooks.css';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  FileCode2,
  Info,
  ListChecks,
  Lock,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Terminal,
  Timer,
  Webhook,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type {
  HookAuditRecord,
  HookAuditStatus,
  HookDefinition,
  HookEvent,
  HookTrustState,
  HooksView,
  Workspace,
} from '../types';
import { useToast } from '../components/ToastProvider';
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, IconButton, Switch } from '../components/ui';
import { useInvalidate } from '../lib/events';
import { copyText } from '../lib/clipboard';
import { cx } from '../lib/cx';

type BadgeVariant = 'neutral' | 'accent' | 'success' | 'danger' | 'warn' | 'outline';
type AuditFilter = 'all' | HookAuditStatus;

interface EventMeta {
  hint: string;
}

const EVENT_META: Record<HookEvent, EventMeta> = {
  pre_tool_use: { hint: '工具执行前：可阻止（退出码 2 或 stdout 输出 block 决策）；其他失败默认放行' },
  post_tool_use: { hint: '工具执行后：输出附加到工具结果（约 4000 字符上限），不能回滚工具' },
  session_start: { hint: '会话开始：stdout 文本作为动态提示块注入，位于静态系统提示之后' },
  session_end: { hint: '会话结束（含失败或手动停止）：尽力执行并审计，不影响会话结果' },
};

const STATE_META: Record<HookTrustState, { label: string; variant: BadgeVariant; title: string }> = {
  trusted: { label: '已启用', variant: 'success', title: '已启用 · 清单指纹一致' },
  disabled: { label: '未启用', variant: 'neutral', title: '未启用 · 等待显式授权' },
  stale: { label: '需重新确认', variant: 'warn', title: '清单已变更 · 需要重新确认' },
  invalid: { label: '清单无效', variant: 'danger', title: '清单未通过校验 · 不会执行任何 Hook' },
  missing: { label: '未找到清单', variant: 'neutral', title: '未找到清单文件' },
};

const STATUS_META: Record<HookAuditStatus, { label: string; variant: BadgeVariant }> = {
  allowed: { label: '放行', variant: 'success' },
  blocked: { label: '阻止', variant: 'danger' },
  error: { label: '错误', variant: 'warn' },
  timeout: { label: '超时', variant: 'warn' },
  skipped: { label: '跳过', variant: 'neutral' },
};

const FILTERS: AuditFilter[] = ['all', 'allowed', 'blocked', 'error', 'timeout', 'skipped'];

/** 写入 `.starup/hooks.json` 的最小可用模板（示例命令是占位脚本，启用前请替换为你自己的命令）。 */
const HOOKS_TEMPLATE = [
  '{',
  '  "version": 1,',
  '  "hooks": [',
  '    {',
  '      "id": "protect-paths",',
  '      "name": "禁止修改受保护路径",',
  '      "events": ["pre_tool_use"],',
  '      "matcher": "write|edit",',
  '      "command": "node .starup/hooks/protect-paths.mjs",',
  '      "timeoutMs": 5000,',
  '      "description": "阻止写入受保护目录；命中时退出码 2，或输出 block 决策 JSON"',
  '    },',
  '    {',
  '      "id": "format-after-write",',
  '      "name": "写入后格式化",',
  '      "events": ["post_tool_use"],',
  '      "matcher": "write|edit",',
  '      "command": "node .starup/hooks/format-after-write.mjs",',
  '      "timeoutMs": 20000',
  '    }',
  '  ]',
  '}',
].join('\n');

const EVENT_DOCS: Array<{ event: HookEvent; title: string; lines: string[] }> = [
  {
    event: 'pre_tool_use',
    title: '工具调用前',
    lines: [
      '退出码 2，或 stdout 输出 {"decision":"block","reason":"..."}：阻止本次工具执行，reason 会返回给模型，不执行工具。',
      '退出码 0 且 stdout 输出 {"decision":"allow","reason"?,"additionalContext"?}：放行；additionalContext（以及 reason）会附加到工具结果供模型参考。',
      '其他非零退出、超时或无法识别的输出：视为失败——为安全起见默认不阻塞（放行），错误提示会附加给模型并写入审计（error / timeout）。',
    ],
  },
  {
    event: 'post_tool_use',
    title: '工具调用后',
    lines: [
      '在工具真实执行之后运行，不能回滚工具，也不影响原工具的成败。',
      '退出码 0：stdout 文本（或 JSON 的 additionalContext / reason）追加到工具结果，让模型看到格式化结果或诊断；单个 Hook 最多追加约 4000 字符，超长会截断。',
      '非零退出或超时：只审计（error / timeout），并附加一条简短提示到工具结果。block 决策在 post 事件中无效（仅审计说明）。',
    ],
  },
  {
    event: 'session_start',
    title: '会话开始',
    lines: [
      'stdout 文本（或 JSON additionalContext）作为该次运行的动态提示块注入，位于静态系统提示之后，不破坏前缀缓存。',
      '仅对非委派的主运行触发；退出码 2 / block 决策不具备阻止语义（按失败审计，不注入文本）。',
    ],
  },
  {
    event: 'session_end',
    title: '会话结束',
    lines: [
      '在会话结束（包含失败、停止）时尽力执行并审计，不影响会话结果；总预算约 15 秒，超出预算的 Hook 记为 skipped。',
      '仅对非委派的主运行触发；stdout 不会注入任何提示。',
    ],
  },
];

const PAYLOAD_DOC =
  'stdin 传入 JSON：{ hookEvent, hookId, hookName, timestamp, workspaceId, workspacePath, cwd, sessionId, runId, taskId, toolName, toolInput, toolUseId, ... }；post_tool_use 还包含 toolSuccess 与 toolResult。';

const ENV_DOC =
  '环境变量：STARUP_HOOK_EVENT、STARUP_HOOK_ID、STARUP_HOOK_NAME、STARUP_HOOK_WORKSPACE、STARUP_HOOK_CWD、STARUP_HOOK_SESSION_ID、STARUP_HOOK_RUN_ID、STARUP_HOOK_TASK_ID、STARUP_HOOK_TOOL、STARUP_HOOK_TOOL_USE_ID。';

const LIMIT_DOC =
  '限制：hooks 最多 64 个；清单文件不超过 256 KB；id 唯一且匹配 [a-zA-Z0-9_-]{1,64}；timeoutMs 范围 1000–60000（默认 15000，越界会被钳制并给出告警）；events 只能取上述四个事件；未知字段会被忽略并告警。';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function shortHash(hash: string | null): string {
  if (!hash) return '—';
  return hash.length <= 22 ? hash : `${hash.slice(0, 12)}…${hash.slice(-6)}`;
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

function shortId(id: string): string {
  return id.length <= 10 ? id : `${id.slice(0, 8)}…`;
}

export function HooksPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [wsId, setWsId] = useState('');
  const [view, setView] = useState<HooksView | null>(null);
  const [audit, setAudit] = useState<HookAuditRecord[]>([]);
  const [auditLimit, setAuditLimit] = useState(30);
  const [statusFilter, setStatusFilter] = useState<AuditFilter>('all');

  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [busyAction, setBusyAction] = useState<'enable' | 'disable' | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const reqRef = useRef(0);
  const lastWsRef = useRef('');
  const copiedTimer = useRef<number | null>(null);

  // ----- 工作区列表 -----
  const loadWorkspaces = useCallback(async () => {
    try {
      const [wsRes, settingsRes] = await Promise.all([api.getWorkspaces(), api.getSettings().catch(() => null)]);
      const list = wsRes.workspaces ?? [];
      setWorkspaces(list);
      setWsId((prev) =>
        prev && list.some((w) => w.id === prev)
          ? prev
          : list.find((w) => w.id === settingsRes?.defaultWorkspaceId)?.id || list.find((w) => w.isDefault)?.id || list[0]?.id || '',
      );
      setBootError(null);
    } catch (e) {
      setBootError(errMsg(e, '加载工作区列表失败'));
    }
  }, []);

  useEffect(() => {
    void loadWorkspaces();
    return () => {
      reqRef.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, [loadWorkspaces]);

  // ----- 当前工作区的 Hooks 视图 + 审计 -----
  const loadView = useCallback(async (workspaceId: string, limit: number, silent: boolean) => {
    if (!workspaceId) return;
    const reqId = ++reqRef.current;
    if (!silent) setLoading(true);
    try {
      const [v, a] = await Promise.all([
        api.getHooks(workspaceId, limit),
        api.getHooksAudit(workspaceId, limit).catch(() => null),
      ]);
      if (reqId !== reqRef.current) return;
      setView(v);
      setAudit(a ? a.audit : v.recentAudit);
      setError(null);
    } catch (e) {
      if (reqId !== reqRef.current) return;
      if (!silent) {
        setError(errMsg(e, '加载 Hooks 配置失败'));
        setView(null);
      }
    } finally {
      if (reqId === reqRef.current) setLoading(false);
    }
  }, []);

  // 切换工作区 / 调整审计条数时重新加载
  useEffect(() => {
    if (!wsId) {
      setLoading(false);
      return;
    }
    const changed = lastWsRef.current !== wsId;
    lastWsRef.current = wsId;
    if (changed) {
      setView(null);
      setAudit([]);
      setStatusFilter('all');
      setConfirmOpen(false);
      setTrustError(null);
    }
    void loadView(wsId, auditLimit, !changed);
  }, [wsId, auditLimit, loadView]);

  // 审计记录随运行产生：页面可见时每 5 秒静默刷新（且仅在存在已授权 Hooks 或已打开记录时）
  useEffect(() => {
    if (!wsId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadView(wsId, auditLimit, true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [wsId, auditLimit, loadView]);

  useInvalidate(['hooks'], () => {
    if (wsId) void loadView(wsId, auditLimit, true);
  });

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyText(text);
    if (!ok) {
      toast.error('复制失败，请手动选中文本复制');
      return;
    }
    setCopied(key);
    toast.success('已复制到剪贴板');
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      setCopied((cur) => (cur === key ? null : cur));
      copiedTimer.current = null;
    }, 1600);
  };

  // ----- 信任授权 -----
  const requestEnable = () => {
    if (!view || busyAction) return;
    if (!view.manifest.valid || !view.manifest.hash) {
      toast.info('清单未通过校验，修正后才能启用');
      return;
    }
    setTrustError(null);
    setConfirmOpen(true);
  };

  const confirmEnable = async () => {
    if (!wsId || !view || busyAction) return;
    const expectedHash = view.manifest.hash;
    setBusyAction('enable');
    setTrustError(null);
    try {
      // 带上确认时的清单指纹，防止确认期间清单被改动（TOCTOU）
      const next = await api.setHooksTrust(wsId, { enabled: true, expectedHash });
      setView(next);
      setConfirmOpen(false);
      toast.success(`已启用工作区 Hooks（${next.manifest.hooks.length} 个）`);
      void loadView(wsId, auditLimit, true);
    } catch (e) {
      setTrustError(errMsg(e, '启用 Hooks 失败'));
      // 可能是清单在确认期间发生变化：静默重读最新清单，供用户重新确认
      void loadView(wsId, auditLimit, true);
    } finally {
      setBusyAction(null);
    }
  };

  const disableTrust = async () => {
    if (!wsId || busyAction) return;
    setBusyAction('disable');
    try {
      const next = await api.setHooksTrust(wsId, { enabled: false });
      setView(next);
      setConfirmOpen(false);
      setTrustError(null);
      toast.success('已停用工作区 Hooks，后续不再执行任何钩子');
      void loadView(wsId, auditLimit, true);
    } catch (e) {
      toast.error(errMsg(e, '停用 Hooks 失败'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrustSwitch = (next: boolean) => {
    if (!view || busyAction) return;
    if (next) requestEnable();
    else void disableTrust();
  };

  const refreshAll = () => {
    void loadWorkspaces();
    if (wsId) void loadView(wsId, auditLimit, false);
  };

  // ----- 派生数据 -----
  const manifest = view?.manifest ?? null;
  const hooks: HookDefinition[] = useMemo(() => manifest?.hooks ?? [], [manifest]);
  const state: HookTrustState = view ? view.state : 'missing';
  const effective = view?.effective ?? false;
  const summary = view?.auditSummary ?? null;
  const diagnostics = manifest?.diagnostics ?? [];
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  const filteredAudit = useMemo(
    () => (statusFilter === 'all' ? audit : audit.filter((rec) => rec.status === statusFilter)),
    [audit, statusFilter],
  );

  const headActions = (
    <>
      {workspaces.length > 0 && (
        <label className="hooks-ws-picker">
          <span className="hooks-ws-picker-label">工作区</span>
          <select
            className="hooks-select"
            value={wsId}
            onChange={(e) => setWsId(e.target.value)}
            aria-label="选择工作区"
            disabled={busyAction !== null}
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} — {w.path}
              </option>
            ))}
          </select>
        </label>
      )}
      <IconButton label="刷新 Hooks 状态与审计" variant="ghost" onClick={refreshAll} loading={loading && !!view}>
        <RefreshCw aria-hidden="true" size={15} />
      </IconButton>
    </>
  );

  const titleBadges = (
    <>
      {view && (
        <Badge variant={STATE_META[state].variant} dot>
          {STATE_META[state].label}
        </Badge>
      )}
      {view && manifest?.exists && manifest.valid && (
        <Badge variant="neutral" mono>
          {hooks.length} 个 Hook
        </Badge>
      )}
    </>
  );

  const headDesc = (
    <>
      工作区级钩子来自工作区根目录的 <code className="hooks-inline-code">.starup/hooks.json</code>
      ：在工具调用前后、会话开始与结束时，以你的身份在工作区执行你写下的命令。默认绝不执行——只有你在这里显式启用，且清单指纹（sha256）与启用时一致才会生效；清单一旦改动立即失效，需要重新确认。
    </>
  );

  return (
    <div className={cx(!embedded && 'page', 'hooks-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="hooks-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <Webhook aria-hidden="true" size={16} />
                </span>
                生命周期 Hooks
                {titleBadges}
              </h2>
              <p className="embed-desc">{headDesc}</p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <div className="page-head">
          <div className="page-head-main">
            <div className="page-title-row">
              <span className="page-title-icon" aria-hidden="true">
                <Webhook aria-hidden="true" size={18} />
              </span>
              <h1 className="page-title">生命周期 Hooks</h1>
              {titleBadges}
            </div>
            <p className="page-desc">{headDesc}</p>
          </div>
          <div className="page-actions">{headActions}</div>
        </div>
      )}

      {bootError && workspaces.length === 0 ? (
        <ErrorBanner message={bootError} onRetry={() => void loadWorkspaces()} />
      ) : workspaces.length === 0 && !loading ? (
        <EmptyState
          icon={<Webhook aria-hidden="true" size={28} />}
          title="还没有工作区"
          description="Hooks 属于工作区。请先在对话或设置里创建 / 添加一个工作区，再回到这里启用它的生命周期钩子。"
        />
      ) : error && !view ? (
        <ErrorBanner message={error} onRetry={() => (wsId ? void loadView(wsId, auditLimit, false) : void loadWorkspaces())} />
      ) : !view ? (
        <div className="hooks-skeleton" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="hooks-card hooks-skeleton-card">
              <div className="skeleton skeleton-line" style={{ width: '28%', height: 18 }} />
              <div className="skeleton skeleton-line" style={{ width: '72%' }} />
              <div className="skeleton skeleton-line" style={{ width: '46%' }} />
            </div>
          ))}
        </div>
      ) : (
        <>
          {/* ---------- 授权状态卡 ---------- */}
          <section className={cx('hooks-card', 'hooks-status-card', `hooks-state-${state}`)} aria-label="Hooks 授权状态">
            <div className="hooks-status-main">
              <div className="hooks-status-icon" aria-hidden="true">
                {effective ? <ShieldCheck aria-hidden="true" size={22} /> : state === 'invalid' ? <AlertCircle aria-hidden="true" size={22} /> : <Lock aria-hidden="true" size={22} />}
              </div>
              <div className="hooks-status-text">
                <div className="hooks-status-title">
                  <span>{STATE_META[state].title}</span>
                  <Badge variant={effective ? 'success' : 'neutral'} dot>
                    {effective ? '生效中' : '未生效'}
                  </Badge>
                </div>
                <p className="hooks-status-msg">{view.stateMessage}</p>
                <div className="hooks-fingerprints">
                  <span className="hooks-fp">
                    <span className="hooks-fp-label">当前清单</span>
                    <code className="hooks-mono" title={manifest?.hash ?? undefined}>
                      {shortHash(manifest?.hash ?? null)}
                    </code>
                    {manifest?.hash && (
                      <button
                        type="button"
                        className="hooks-copy"
                        title="复制完整指纹"
                        aria-label="复制完整清单指纹"
                        onClick={() => void handleCopy('hash', manifest.hash ?? '')}
                      >
                        {copied === 'hash' ? <Check aria-hidden="true" size={13} /> : <Copy aria-hidden="true" size={13} />}
                      </button>
                    )}
                  </span>
                  {view.trust.manifestHash && view.trust.manifestHash !== manifest?.hash && (
                    <span className="hooks-fp">
                      <span className="hooks-fp-label">启用时指纹</span>
                      <code className="hooks-mono" title={view.trust.manifestHash}>
                        {shortHash(view.trust.manifestHash)}
                      </code>
                    </span>
                  )}
                  {view.trust.enabledAt && (
                    <span className="hooks-fp">
                      <span className="hooks-fp-label">最近确认</span>
                      <span className="hooks-fp-value">{fmtTime(view.trust.enabledAt)}</span>
                    </span>
                  )}
                  <span className="hooks-fp">
                    <span className="hooks-fp-label">清单</span>
                    <code className="hooks-mono hooks-path" title={manifest?.path}>
                      {view.workspacePath}
                      {manifest?.relativePath ? ` / ${manifest.relativePath.replace(/^\.starup\//, '.starup\\')}` : ''}
                    </code>
                  </span>
                </div>
              </div>
            </div>
            <div className="hooks-status-actions">
              {(state === 'trusted' || state === 'disabled') && (
                <div className="hooks-switch-wrap">
                  <span className="hooks-switch-label">{effective ? '已启用' : '未启用'}</span>
                  <Switch
                    checked={effective}
                    onChange={handleTrustSwitch}
                    disabled={busyAction !== null}
                    loading={busyAction === 'disable' && state === 'trusted'}
                    label="启用 / 停用工作区 Hooks"
                  />
                </div>
              )}
              {state === 'stale' && (
                <div className="hooks-stale-actions">
                  <Button
                    variant="primary"
                    icon={<ShieldCheck aria-hidden="true" size={15} />}
                    onClick={requestEnable}
                    disabled={busyAction !== null}
                  >
                    重新确认并启用
                  </Button>
                  <Button variant="ghost" onClick={() => void disableTrust()} loading={busyAction === 'disable'} disabled={busyAction === 'enable'}>
                    停用并清除授权
                  </Button>
                </div>
              )}
            </div>
          </section>

          {/* ---------- 非法清单：诊断 ---------- */}
          {manifest && manifest.exists && !manifest.valid && (
            <section className="hooks-card hooks-diagnostics-card" aria-label="清单校验诊断" role="alert">
              <header className="hooks-card-head">
                <div className="hooks-card-heading">
                  <h2 className="hooks-card-title hooks-title-danger">
                    <AlertCircle size={16} aria-hidden="true" />
                    清单未通过校验{errors.length > 0 ? `（${errors.length} 项错误）` : ''}—— 非法清单不会执行任何 Hook
                  </h2>
                  <span className="hooks-card-sub">
                    {manifest.parseError
                      ? `JSON 解析失败：${manifest.parseError}`
                      : '修正清单并保存后，页面会自动重新读取校验；校验通过前无法启用。'}
                  </span>
                </div>
              </header>
              <ul className="hooks-diag-list">
                {errors.map((d, i) => (
                  <li key={`${d.path}-${i}`} className="hooks-diag-item is-error">
                    <Badge variant="danger" dot>
                      错误
                    </Badge>
                    <code className="hooks-mono hooks-diag-path">{d.path}</code>
                    <span className="hooks-diag-msg">{d.message}</span>
                  </li>
                ))}
                {warnings.map((d, i) => (
                  <li key={`${d.path}-w-${i}`} className="hooks-diag-item is-warn">
                    <Badge variant="warn" dot>
                      告警
                    </Badge>
                    <code className="hooks-mono hooks-diag-path">{d.path}</code>
                    <span className="hooks-diag-msg">{d.message}</span>
                  </li>
                ))}
              </ul>
              <details className="hooks-details hooks-details-inner">
                <summary className="hooks-details-summary">
                  <span className="hooks-card-title">
                    <FileCode2 size={16} aria-hidden="true" />
                    查看清单格式与模板
                  </span>
                  <ChevronDown size={15} className="hooks-details-chevron" aria-hidden="true" />
                </summary>
                <div className="hooks-details-body">
                  <TemplateBlock template={HOOKS_TEMPLATE} copied={copied === 'template'} onCopy={() => void handleCopy('template', HOOKS_TEMPLATE)} />
                  <HookSpec />
                </div>
              </details>
            </section>
          )}

          {/* ---------- 缺失清单：三步上手 ---------- */}
          {state === 'missing' && (
            <section className="hooks-card hooks-guide-card" aria-label="如何创建 Hooks 清单">
              <header className="hooks-card-head">
                <div className="hooks-card-heading">
                  <h2 className="hooks-card-title">
                    <FileCode2 size={16} aria-hidden="true" />
                    三步开始使用 Hooks
                  </h2>
                  <span className="hooks-card-sub">
                    当前工作区：<code className="hooks-mono hooks-path">{view.workspacePath}</code>
                  </span>
                </div>
              </header>
              <ol className="hooks-steps">
                <li>
                  <span className="hooks-step-no">1</span>
                  <div>
                    <div className="hooks-step-title">
                      创建清单文件 <code className="hooks-inline-code">.starup/hooks.json</code>
                    </div>
                    <p className="hooks-step-desc">
                      在工作区根目录创建 <code className="hooks-inline-code">.starup</code> 目录并写入 <code className="hooks-inline-code">hooks.json</code>
                      ，可以复制下方模板作为起点。清单只描述“想运行什么”，不能在文件里声明自己已被信任。
                    </p>
                  </div>
                </li>
                <li>
                  <span className="hooks-step-no">2</span>
                  <div>
                    <div className="hooks-step-title">保存并确认校验通过</div>
                    <p className="hooks-step-desc">
                      保存后页面会自动重新读取（也可以点右上角刷新）。校验通过后这里会列出清单中的 Hook；有任何错误时不会展示可启用的列表。
                    </p>
                  </div>
                </li>
                <li>
                  <span className="hooks-step-no">3</span>
                  <div>
                    <div className="hooks-step-title">显式启用并确认</div>
                    <p className="hooks-step-desc">
                      点击「启用 Hooks」并在确认框中确认。授权记录会绑定当前清单的 sha256 指纹；之后只要文件内容有任何变化，钩子立即停止执行并显示「需重新确认」；停用后立即生效。
                    </p>
                  </div>
                </li>
              </ol>
              <TemplateBlock template={HOOKS_TEMPLATE} copied={copied === 'template'} onCopy={() => void handleCopy('template', HOOKS_TEMPLATE)} />
              <details className="hooks-details hooks-details-inner">
                <summary className="hooks-details-summary">
                  <span className="hooks-card-title">
                    <ListChecks size={16} aria-hidden="true" />
                    事件语义、输入输出与限制
                  </span>
                  <ChevronDown size={15} className="hooks-details-chevron" aria-hidden="true" />
                </summary>
                <div className="hooks-details-body">
                  <HookSpec />
                </div>
              </details>
            </section>
          )}

          {/* ---------- 校验通过：告警（如超时钳制、未知字段） ---------- */}
          {manifest && manifest.valid && warnings.length > 0 && (
            <div className="hooks-diagnostics is-info" role="status">
              <div className="hooks-diagnostics-head">
                <Info size={14} aria-hidden="true" />
                <span>清单已通过校验，但有 {warnings.length} 条提示：</span>
              </div>
              <ul className="hooks-diag-list">
                {warnings.map((d, i) => (
                  <li key={`${d.path}-w-${i}`} className="hooks-diag-item is-warn">
                    <Badge variant="warn" dot>
                      告警
                    </Badge>
                    <code className="hooks-mono hooks-diag-path">{d.path}</code>
                    <span className="hooks-diag-msg">{d.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* ---------- 清单中的 Hook ---------- */}
          {manifest && manifest.valid && (
            <section className="hooks-card hooks-list-card" aria-label="清单中的 Hook">
              <header className="hooks-card-head">
                <div className="hooks-card-heading">
                  <h2 className="hooks-card-title">
                    <ListChecks size={16} aria-hidden="true" />
                    清单中的 Hook
                  </h2>
                  <span className="hooks-card-sub">
                    {effective
                      ? '以下 Hook 已授权：将在匹配的事件上执行，每次执行都会写入下方审计。'
                      : '以下 Hook 尚未授权：不会执行，直到你在上方显式启用并确认清单指纹。'}
                  </span>
                </div>
              </header>
              {hooks.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Webhook aria-hidden="true" size={22} />}
                  title="清单里还没有 Hook"
                  description="在 .starup/hooks.json 的 hooks 数组里添加至少一个 Hook（参考上方模板），保存后会自动重新读取。"
                />
              ) : (
                <ul className="hooks-list">
                  {hooks.map((hook, i) => (
                    <li key={hook.id} className={cx('hooks-item', !effective && 'is-idle')}>
                      <div className="hooks-item-head">
                        <span className="hooks-item-index" aria-hidden="true">
                          {String(i + 1).padStart(2, '0')}
                        </span>
                        <div className="hooks-item-title-wrap">
                          <div className="hooks-item-title-row">
                            <span className="hooks-item-name">{hook.name || hook.id}</span>
                            <code className="hooks-item-id" title="Hook ID">
                              {hook.id}
                            </code>
                          </div>
                          {hook.description && <p className="hooks-item-desc">{hook.description}</p>}
                        </div>
                        <span className={cx('hooks-item-state', effective && 'is-on')} title={effective ? '已授权，将在匹配的事件上执行' : '未授权，不会执行'}>
                          <span className="hooks-dot" aria-hidden="true" />
                          {effective ? '生效中' : '未生效'}
                        </span>
                      </div>
                      <div className="hooks-item-meta">
                        {hook.events.map((ev) => (
                          <Badge key={ev} variant="outline" mono title={EVENT_META[ev].hint}>
                            {ev}
                          </Badge>
                        ))}
                        {hook.events.some((ev) => ev === 'pre_tool_use' || ev === 'post_tool_use') && (
                          <span className="hooks-meta-chip" title="工具名匹配器：纯 * / ? 通配符整串匹配；含 .*、|、括号等按正则表达式搜索">
                            <span className="hooks-meta-label">matcher</span>
                            <code className="hooks-mono">{hook.matcher ?? '*'}</code>
                          </span>
                        )}
                        <span className="hooks-meta-chip" title="单次执行的最长等待时间；超时会被终止并记入审计">
                          <Timer size={12} aria-hidden="true" />
                          <span className="hooks-meta-label">超时</span>
                          <span>{fmtDuration(hook.timeoutMs)}</span>
                        </span>
                      </div>
                      <pre className="hooks-cmd" title={hook.command}>
                        <span className="hooks-cmd-prompt" aria-hidden="true">
                          $
                        </span>{' '}
                        {hook.command}
                      </pre>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* ---------- 格式与语义速查（已通过校验时收起） ---------- */}
          {manifest && manifest.valid && (
            <details className="hooks-card hooks-guide-card hooks-details">
              <summary className="hooks-details-summary">
                <span className="hooks-card-title">
                  <FileCode2 size={16} aria-hidden="true" />
                  清单模板与事件语义速查
                </span>
                <ChevronDown size={15} className="hooks-details-chevron" aria-hidden="true" />
              </summary>
              <div className="hooks-details-body">
                <TemplateBlock template={HOOKS_TEMPLATE} copied={copied === 'template'} onCopy={() => void handleCopy('template', HOOKS_TEMPLATE)} />
                <HookSpec />
              </div>
            </details>
          )}

          {/* ---------- 审计记录 ---------- */}
          <section className="hooks-card hooks-audit-card" aria-label="Hook 审计记录">
            <header className="hooks-card-head">
              <div className="hooks-card-heading">
                <h2 className="hooks-card-title">
                  <ScrollText size={16} aria-hidden="true" />
                  执行审计
                </h2>
                <span className="hooks-card-sub">
                  每次实际执行（放行 / 阻止 / 错误 / 超时 / 跳过）都会落库，只保留输出摘要；当前显示 {audit.length} 条，最新在前。
                </span>
              </div>
              <IconButton
                label="刷新审计记录"
                variant="ghost"
                onClick={() => wsId && void loadView(wsId, auditLimit, true)}
              >
                <RefreshCw aria-hidden="true" size={14} />
              </IconButton>
            </header>

            {summary && summary.total > 0 && (
              <div className="hooks-summary-row">
                <SummaryTile label="总执行" value={summary.total} />
                <SummaryTile label="放行" value={summary.allowed} tone="ok" />
                <SummaryTile label="阻止" value={summary.blocked} tone={summary.blocked > 0 ? 'danger' : 'plain'} />
                <SummaryTile label="错误" value={summary.error} tone={summary.error > 0 ? 'warn' : 'plain'} />
                <SummaryTile label="超时" value={summary.timeout} tone={summary.timeout > 0 ? 'warn' : 'plain'} />
                <SummaryTile label="跳过" value={summary.skipped} tone="plain" />
              </div>
            )}

            <div className="hooks-audit-filters" role="tablist" aria-label="按审计状态筛选">
              {FILTERS.map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === key}
                  className={cx('hooks-filter', statusFilter === key && 'is-active')}
                  onClick={() => setStatusFilter(key)}
                >
                  {key === 'all' ? '全部' : STATUS_META[key].label}
                  <span className="hooks-filter-count">
                    {key === 'all' ? (summary?.total ?? audit.length) : (summary?.[key] ?? 0)}
                  </span>
                </button>
              ))}
            </div>

            {filteredAudit.length === 0 ? (
              <EmptyState
                compact
                icon={<ScrollText aria-hidden="true" size={22} />}
                title={audit.length === 0 ? '还没有执行记录' : '该状态下没有记录'}
                description={
                  audit.length === 0
                    ? effective
                      ? 'Hooks 已启用。下一次工具调用或会话开始 / 结束时，匹配到的钩子会在这里留下审计记录。'
                      : '只有在启用 Hooks 并触发匹配的事件后才会产生记录；未授权的钩子不会执行，也不会产生执行记录。'
                    : '换一个状态筛选看看。'
                }
              />
            ) : (
              <div className="hooks-audit-table-wrap">
                <table className="hooks-audit-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>Hook</th>
                      <th>事件</th>
                      <th>工具 / 会话</th>
                      <th>状态</th>
                      <th>耗时</th>
                      <th>退出码</th>
                      <th>输出 / 原因摘要</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAudit.map((rec) => {
                      const excerptTitle = [rec.reason ? `原因：${rec.reason}` : '', rec.outputExcerpt ? `输出：${rec.outputExcerpt}` : '']
                        .filter(Boolean)
                        .join('\n');
                      return (
                        <tr key={rec.id}>
                          <td className="hooks-audit-time" title={new Date(rec.createdAt).toLocaleString()}>
                            {fmtTime(rec.createdAt)}
                          </td>
                          <td>
                            <div className="hooks-audit-hook">
                              <span className="hooks-audit-hook-name">{rec.hookName || rec.hookId}</span>
                              <code className="hooks-mono hooks-audit-hook-id" title={`Hook ID：${rec.hookId}`}>
                                {rec.hookId}
                              </code>
                            </div>
                          </td>
                          <td>
                            <Badge variant="outline" mono title={EVENT_META[rec.event]?.hint}>
                              {rec.event}
                            </Badge>
                          </td>
                          <td>
                            {rec.toolName ? (
                              <code className="hooks-mono hooks-audit-tool" title={`工具：${rec.toolName}`}>
                                {rec.toolName}
                              </code>
                            ) : (
                              <span className="hooks-muted" title={rec.sessionId ? `会话：${rec.sessionId}${rec.taskId ? ` · 任务：${rec.taskId}` : ''}` : undefined}>
                                {rec.sessionId ? `会话 ${shortId(rec.sessionId)}` : '—'}
                              </span>
                            )}
                          </td>
                          <td>
                            <Badge variant={STATUS_META[rec.status].variant} dot>
                              {STATUS_META[rec.status].label}
                            </Badge>
                          </td>
                          <td className="hooks-audit-num">{fmtDuration(rec.durationMs)}</td>
                          <td className="hooks-audit-num">{rec.exitCode === null || rec.exitCode === undefined ? '—' : rec.exitCode}</td>
                          <td>
                            <div
                              className={cx('hooks-audit-excerpt', !rec.reason && !rec.outputExcerpt && 'is-empty')}
                              title={excerptTitle || undefined}
                            >
                              {rec.reason && <span className="hooks-audit-reason">{rec.reason}</span>}
                              {rec.outputExcerpt && <span className="hooks-audit-output">{rec.outputExcerpt}</span>}
                              {!rec.reason && !rec.outputExcerpt && '—'}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {audit.length >= auditLimit && auditLimit < 200 && (
              <div className="hooks-audit-more">
                <Button variant="secondary" size="sm" onClick={() => setAuditLimit((n) => Math.min(200, n + 30))}>
                  加载更多（已显示 {audit.length} 条）
                </Button>
              </div>
            )}
          </section>

          <ConfirmDialog
            open={confirmOpen}
            title={state === 'stale' ? '重新确认并启用 Hooks？' : '启用工作区 Hooks？'}
            description={
              <span>
                启用后，StarUp 会在匹配的事件上以当前用户身份在工作区{' '}
                <code className="hooks-inline-code hooks-inline-path">{view.workspacePath}</code>{' '}
                执行下面的命令。只有清单指纹与下方一致时才生效；文件改动后会自动停用并要求重新确认。
              </span>
            }
            confirmLabel={state === 'stale' ? '重新确认并启用' : '启用 Hooks'}
            loading={busyAction === 'enable'}
            error={trustError}
            onClose={() => {
              if (busyAction === 'enable') return;
              setConfirmOpen(false);
              setTrustError(null);
            }}
            onConfirm={() => void confirmEnable()}
          >
            <div className="hooks-confirm-box">
              <div className="hooks-confirm-fp">
                <span className="hooks-fp-label">清单指纹（sha256）</span>
                <code className="hooks-mono hooks-hash-full">{manifest?.hash ?? '—'}</code>
              </div>
              <div className="hooks-fp-label">将授权以下 {hooks.length} 个 Hook：</div>
              <ul className="hooks-confirm-list">
                {hooks.map((h) => (
                  <li key={h.id}>
                    <div className="hooks-confirm-li-head">
                      <code className="hooks-mono hooks-confirm-id">{h.id}</code>
                      <span className="hooks-confirm-ev">{h.events.join(' · ')}</span>
                    </div>
                    <code className="hooks-confirm-cmd">{h.command}</code>
                  </li>
                ))}
              </ul>
              <div className="hooks-confirm-warn">
                <Info size={13} aria-hidden="true" />
                <span>钩子以你的本机权限运行，不经过工具的逐次审批。请只启用你信任的清单与命令。</span>
              </div>
            </div>
          </ConfirmDialog>
        </>
      )}
    </div>
  );
}

function SummaryTile({ label, value, tone = 'plain' }: { label: string; value: number; tone?: 'plain' | 'ok' | 'warn' | 'danger' }) {
  return (
    <div className={cx('hooks-summary-tile', `is-${tone}`)}>
      <span className="hooks-summary-value">{value}</span>
      <span className="hooks-summary-label">{label}</span>
    </div>
  );
}

function TemplateBlock({ template, copied, onCopy }: { template: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="hooks-template">
      <div className="hooks-template-head">
        <span className="hooks-template-title">
          <Terminal size={14} aria-hidden="true" />
          .starup/hooks.json 模板（示例命令是占位脚本，启用前请替换为你自己的命令）
        </span>
        <Button size="sm" variant="secondary" icon={copied ? <Check aria-hidden="true" size={13} /> : <Copy aria-hidden="true" size={13} />} onClick={onCopy}>
          {copied ? '已复制' : '复制模板'}
        </Button>
      </div>
      <pre className="hooks-template-code">
        <code>{template}</code>
      </pre>
    </div>
  );
}

function HookSpec() {
  return (
    <div className="hooks-spec">
      <div className="hooks-spec-grid">
        {EVENT_DOCS.map((doc) => (
          <div key={doc.event} className="hooks-spec-item">
            <div className="hooks-spec-head">
              <Badge variant="outline" mono>
                {doc.event}
              </Badge>
              <span className="hooks-spec-title">{doc.title}</span>
            </div>
            <ul className="hooks-spec-lines">
              {doc.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="hooks-spec-notes">
        <p>
          <strong>输入</strong>：{PAYLOAD_DOC}
        </p>
        <p>
          <strong>环境</strong>：{ENV_DOC}
        </p>
        <p>
          <strong>执行</strong>：命令在工作区 / 会话 cwd 下经受控执行器运行（环境清洗、超时、进程树清理），stdout / stderr 只保留摘要进入审计；不会经过工具审批，也不会扩大工具权限。Hook 不能修改工具参数（v1）。
        </p>
        <p>
          <strong>{LIMIT_DOC}</strong>
        </p>
      </div>
    </div>
  );
}
