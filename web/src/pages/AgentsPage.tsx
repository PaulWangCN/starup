import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeCheck,
  Bot,
  Clock3,
  Cpu,
  Info,
  Lock,
  MessageSquare,
  Pencil,
  Plug,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { Agent, McpServer, ProvidersResponse, Session, Skill } from '../types';
import { api, errMsg, type AgentPayload } from '../api';
import { navigate } from '../router';
import { cx } from '../lib/cx';
import { useInvalidate } from '../lib/events';
import { useProviders } from '../hooks/useProviders';
import { useToast } from '../components/ToastProvider';
import { AgentTile } from '../components/AgentTile';
import { AgentDrawer } from '../components/agents/AgentDrawer';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  IconButton,
} from '../components/ui';
import '../styles/agents.css';

/** 总控助手：与后端内置保护一致（不可停用、不可删除，可编辑 / 重置）。 */
function isAssistantAgent(agent: Agent): boolean {
  return agent.id === 'builtin-assistant' || (!!agent.builtin && agent.roleKey === 'assistant');
}

function shortId(raw: string): string {
  const id = raw.replace(/^session:/, '').replace(/^task-/, '');
  return (id || raw).slice(0, 8);
}

function toPayload(agent: Agent, overrides: Partial<AgentPayload> = {}): AgentPayload {
  return {
    name: agent.name,
    description: agent.description,
    icon: agent.icon,
    color: agent.color,
    systemPrompt: agent.systemPrompt,
    modelConfigId: agent.modelConfigId,
    modelId: agent.modelId,
    enabled: agent.enabled,
    skillIds: agent.skillIds,
    mcpServerIds: agent.mcpServerIds,
    ...overrides,
  };
}

function summarize(text: string, max = 280): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function formatDate(ts: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function modelText(agent: Agent, providers: ProvidersResponse | null): string {
  if (!agent.modelConfigId || !agent.modelId) return '继承全局默认';
  const cfg = providers?.providers.find((p) => p.id === agent.modelConfigId);
  return cfg ? `${cfg.name} · ${agent.modelId}` : agent.modelId;
}

interface DynamicGroup {
  /** 原始 sourceTaskId（任务 id 或 session:<会话 id>） */
  key: string;
  kind: 'task' | 'session' | 'other';
  label: string;
  fullLabel: string;
  experts: Agent[];
  latest: number;
}

export function AgentsPage() {
  const toast = useToast();
  const providers = useProviders();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const agentsReq = useRef(0);
  const tasksReq = useRef(0);

  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<Agent | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const loadAgents = useCallback(async () => {
    const req = ++agentsReq.current;
    try {
      // 一次性拿到长期 Agent 与总控按任务/对话动态生成的专家；两者在页面上分区展示。
      const res = await api.listAgents(true);
      if (req !== agentsReq.current) return;
      setAgents(res.agents);
      setError(null);
    } catch (e) {
      if (req !== agentsReq.current) return;
      setError(errMsg(e, '加载 Agent 失败'));
    } finally {
      if (req === agentsReq.current) setLoading(false);
    }
  }, []);

  // 来源标题是锦上添花：拿不到时退回截断 id，不阻断 Agent 列表。
  const loadTasks = useCallback(async () => {
    const req = ++tasksReq.current;
    try {
      const res = await api.listTasks();
      if (req !== tasksReq.current) return;
      setTasks(res.tasks);
    } catch {
      /* 来源名称可选 */
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    const [skillsRes, mcpRes] = await Promise.allSettled([api.listSkills(), api.getMcp()]);
    if (skillsRes.status === 'fulfilled') setSkills(skillsRes.value.skills);
    if (mcpRes.status === 'fulfilled') setMcpServers(mcpRes.value.servers);
    setCatalogLoading(false);
  }, []);

  useEffect(() => {
    void loadAgents();
    void loadTasks();
    void loadCatalog();
  }, [loadAgents, loadTasks, loadCatalog]);

  useInvalidate(['agents'], () => {
    void loadAgents();
    void loadTasks();
  });
  useInvalidate(['tasks'], loadTasks, 600);
  useInvalidate(['skills', 'mcp'], loadCatalog);
  useInvalidate(['providers'], () => {
    void providers.reload();
  });

  // 长期 Agent：总控助手永远排第一，其余启用优先、最近更新在前，保证列表顺序稳定。
  const longTerm = useMemo(() => {
    return agents
      .filter((a) => a.origin !== 'dynamic')
      .sort((a, b) => {
        const aa = isAssistantAgent(a) ? 0 : 1;
        const bb = isAssistantAgent(b) ? 0 : 1;
        if (aa !== bb) return aa - bb;
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.name.localeCompare(b.name, 'zh-Hans-CN');
      });
  }, [agents]);

  const dynamicAgents = useMemo(() => agents.filter((a) => a.origin === 'dynamic'), [agents]);

  const titleByTask = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of tasks) {
      const title = (t.title || '').trim();
      if (title) map.set(t.id, title);
    }
    return map;
  }, [tasks]);

  // 按来源分组；组内按生成时间升序（稳定），组间按最近生成时间倒序、同时间按 key 排序。
  const dynamicGroups = useMemo<DynamicGroup[]>(() => {
    const groups = new Map<string, DynamicGroup>();
    const sorted = [...dynamicAgents].sort(
      (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id),
    );
    for (const expert of sorted) {
      const raw = expert.sourceTaskId ?? '';
      const key = raw || '__unknown__';
      let group = groups.get(key);
      if (!group) {
        if (raw.startsWith('session:')) {
          const sid = raw.slice('session:'.length);
          const label = `对话 ${shortId(raw)}`;
          group = {
            key,
            kind: 'session',
            label,
            fullLabel: `来源对话 ${sid}`,
            experts: [],
            latest: 0,
          };
        } else if (raw) {
          const title = titleByTask.get(raw);
          const label = title ? `任务 · ${title}` : `任务 ${shortId(raw)}`;
          group = {
            key,
            kind: 'task',
            label,
            fullLabel: title ? `任务「${title}」· ${raw}` : `来源任务 ${raw}`,
            experts: [],
            latest: 0,
          };
        } else {
          group = {
            key,
            kind: 'other',
            label: '未标明来源',
            fullLabel: '未标明来源的临时专家',
            experts: [],
            latest: 0,
          };
        }
        groups.set(key, group);
      }
      group.experts.push(expert);
      group.latest = Math.max(group.latest, expert.updatedAt ?? 0, expert.createdAt ?? 0);
    }
    return Array.from(groups.values()).sort(
      (a, b) => b.latest - a.latest || a.key.localeCompare(b.key),
    );
  }, [dynamicAgents, titleByTask]);

  const openCreate = () => {
    setEditing(null);
    setDrawerOpen(true);
  };

  const openEdit = (agent: Agent) => {
    setEditing(agent);
    setDrawerOpen(true);
  };

  const handleSaved = (saved: Agent, created: boolean) => {
    setAgents((prev) => {
      const exists = prev.some((a) => a.id === saved.id);
      if (exists) return prev.map((a) => (a.id === saved.id ? saved : a));
      return [...prev, saved];
    });
    // 新建 / 编辑后拉一次最新列表，确保排序与其他派生字段与后端一致。
    if (created) void loadAgents();
  };

  const toggleAgent = async (agent: Agent) => {
    if (isAssistantAgent(agent) && agent.enabled) {
      toast.info('总控助手是默认常驻 Agent，不能停用');
      return;
    }
    if (togglingId) return;
    setTogglingId(agent.id);
    try {
      const res = await api.updateAgent(agent.id, toPayload(agent, { enabled: !agent.enabled }));
      setAgents((prev) => prev.map((a) => (a.id === res.agent.id ? res.agent : a)));
      toast.success(agent.enabled ? `已停用「${agent.name}」` : `已启用「${agent.name}」`);
    } catch (e) {
      toast.error(errMsg(e, agent.enabled ? '停用 Agent 失败' : '启用 Agent 失败'));
    } finally {
      setTogglingId(null);
    }
  };

  const requestDelete = (agent: Agent) => {
    if (isAssistantAgent(agent)) {
      toast.info('总控助手是系统默认 Agent，不能删除；可以编辑或重置为默认人设');
      return;
    }
    setDeleteError(null);
    setDeleteTarget(agent);
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteAgent(deleteTarget.id);
      const removed = deleteTarget;
      setDeleteTarget(null);
      setAgents((prev) => prev.filter((a) => a.id !== removed.id));
      toast.success(`已删除「${removed.name}」`);
    } catch (e) {
      setDeleteError(errMsg(e, '删除 Agent 失败'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const refreshing = loading && agents.length === 0;

  return (
    <div className="page agents-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Bot size={17} />
            </span>
            <h1 className="page-title">Agent</h1>
            {!refreshing && (
              <span className="count-chip" title="长期 Agent 数量（总控 + 用户自建）">
                长期 {longTerm.length}
              </span>
            )}
          </div>
          <p className="page-desc">
            默认只需要总控助手。专家由总控在任务中按需生成、用完自动清理；只有需要长期专用的成员时，才需要新建长期 Agent。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新 Agent 列表"
            icon={<RefreshCw size={15} />}
            onClick={() => {
              void loadAgents();
              void loadTasks();
            }}
            disabled={refreshing}
          />
          <Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={openCreate}>
            新建长期 Agent
          </Button>
        </div>
      </header>

      <div className="agents-convention" role="note">
        <span className="agents-convention-icon" aria-hidden="true">
          <Sparkles size={16} />
        </span>
        <div className="agents-convention-body">
          <div className="agents-convention-title">默认由总控助手完成工作，专家按需生成</div>
          <p className="agents-convention-text">
            系统不预置多角色团队，也无需逐个配置 Agent。总控会在任务规划或需要独立调研时自动生成专家，任务结束后自动清理；只有需要长期复用的专用成员时，才需要新建长期 Agent。
          </p>
        </div>
      </div>

      {error && (
        <ErrorBanner
          className="agents-error"
          message={error}
          onRetry={() => {
            void loadAgents();
            void loadTasks();
          }}
        />
      )}

      <section className="agents-section" aria-labelledby="agents-longterm-title">
        <div className="agents-section-head">
          <div className="agents-section-head-main">
            <div className="agents-section-title-row">
              <h2 className="agents-section-title" id="agents-longterm-title">
                <ShieldCheck size={15} aria-hidden="true" /> 长期 Agent
              </h2>
              {!refreshing && <span className="count-chip">{longTerm.length}</span>}
              <span className="agents-section-note">总控 + 你创建的专用 Agent</span>
            </div>
            <p className="agents-section-desc">
              总控助手默认常驻，可编辑提示词与模型、或重置为默认人设，但不能停用或删除；用户自建的长期 Agent 可随时启停。
            </p>
          </div>
        </div>

        {refreshing && longTerm.length === 0 ? (
          <div className="agents-grid" aria-hidden="true">
            {[0, 1].map((i) => (
              <div key={i} className="agent-card is-skeleton">
                <div className="agent-card-head">
                  <span className="skeleton skeleton-tile" />
                  <div className="agent-card-head-main">
                    <span className="skeleton skeleton-line w-40" />
                    <span className="skeleton skeleton-line w-80" />
                  </div>
                </div>
                <span className="skeleton skeleton-line w-90" />
                <span className="skeleton skeleton-line w-70" />
                <div className="agent-card-foot">
                  <span className="skeleton skeleton-line w-30" />
                  <span className="skeleton skeleton-line w-25" />
                </div>
              </div>
            ))}
          </div>
        ) : longTerm.length === 0 ? (
          !loading && (
            <EmptyState
              compact
              icon={<Bot size={20} />}
              title="还没有长期 Agent"
              description="刷新列表，或新建一个需要长期复用的专用 Agent。"
              action={
                <Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={openCreate}>
                  新建长期 Agent
                </Button>
              }
            />
          )
        ) : (
          <div className="agents-grid">
            {longTerm.map((agent) => {
              const assistant = isAssistantAgent(agent);
              const model = modelText(agent, providers.data);
              return (
                <article
                  key={agent.id}
                  className={cx(
                    'agent-card',
                    !agent.enabled && 'is-disabled',
                    assistant && 'is-assistant',
                  )}
                  aria-label={`${agent.name}${assistant ? '（总控助手）' : ''}`}
                >
                  <div className="agent-card-head">
                    <AgentTile icon={agent.icon} color={agent.color} size="lg" dim={!agent.enabled} />
                    <div className="agent-card-head-main">
                      <div className="agent-card-title-row">
                        <h3 className="agent-card-name">{agent.name}</h3>
                        {assistant && (
                          <Badge variant="accent" dot>
                            总控
                          </Badge>
                        )}
                        {assistant && (
                          <Badge variant="outline" icon={<BadgeCheck size={11} />}>
                            内置
                          </Badge>
                        )}
                        {!agent.enabled && <Badge variant="neutral">已停用</Badge>}
                      </div>
                      <p className={cx('agent-card-desc', !agent.description && 'is-empty')}>
                        {agent.description ||
                          (assistant
                            ? '默认总控助手：理解目标、推进任务，并按需生成专家。'
                            : '暂无描述')}
                      </p>
                    </div>
                  </div>

                  <dl className="agent-card-meta">
                    <div className="agent-meta-row">
                      <dt>
                        <Cpu size={12} aria-hidden="true" /> 模型
                      </dt>
                      <dd>
                        <span title={model}>{model}</span>
                      </dd>
                    </div>
                    <div className="agent-meta-row">
                      <dt>
                        <Wrench size={12} aria-hidden="true" /> Skills
                      </dt>
                      <dd>
                        {(agent.skillIds?.length ?? 0) > 0 ? (
                          `已选 ${agent.skillIds.length} 个`
                        ) : (
                          <span className="is-muted">未单独绑定</span>
                        )}
                      </dd>
                    </div>
                    <div className="agent-meta-row">
                      <dt>
                        <Plug size={12} aria-hidden="true" /> MCP
                      </dt>
                      <dd>
                        {(agent.mcpServerIds?.length ?? 0) > 0 ? (
                          `${agent.mcpServerIds.length} 个服务`
                        ) : (
                          <span className="is-muted">未单独绑定</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  <div className="agent-card-foot">
                    <div className="agent-card-stats">
                      <span className="agent-stat">
                        会话引用 <strong>{agent.sessionCount ?? 0}</strong>
                      </span>
                      <span className="agent-stat" title={new Date(agent.updatedAt).toLocaleString()}>
                        <Clock3 size={12} aria-hidden="true" /> 更新 {formatDate(agent.updatedAt)}
                      </span>
                    </div>
                    <div className="agent-card-actions">
                      <IconButton
                        label={`编辑 ${agent.name}`}
                        icon={<Pencil size={14} />}
                        onClick={() => openEdit(agent)}
                      />
                      {(!assistant || !agent.enabled) && (
                        <IconButton
                          label={
                            assistant
                              ? '启用总控助手'
                              : agent.enabled
                                ? `停用 ${agent.name}`
                                : `启用 ${agent.name}`
                          }
                          icon={agent.enabled ? <PowerOff size={14} /> : <Power size={14} />}
                          loading={togglingId === agent.id}
                          disabled={togglingId !== null}
                          onClick={() => void toggleAgent(agent)}
                        />
                      )}
                      {assistant ? (
                        <IconButton
                          label="总控助手是系统默认 Agent，不能删除"
                          icon={<Trash2 size={14} />}
                          disabled
                        />
                      ) : (
                        <IconButton
                          label={`删除 ${agent.name}`}
                          variant="danger-ghost"
                          icon={<Trash2 size={14} />}
                          onClick={() => requestDelete(agent)}
                        />
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="agents-section" aria-labelledby="agents-dynamic-title">
        <div className="agents-section-head">
          <div className="agents-section-head-main">
            <div className="agents-section-title-row">
              <h2 className="agents-section-title" id="agents-dynamic-title">
                <Sparkles size={15} aria-hidden="true" /> 本次任务生成
              </h2>
              {!loading && <span className="count-chip">{dynamicAgents.length}</span>}
              <span className="agents-section-note">只读 · 任务结束后自动清理</span>
            </div>
            <p className="agents-section-desc">
              总控在任务规划或对话里按需生成的临时专家。这里仅用于查看，不需要也不会被要求预先配置或管理。
            </p>
          </div>
        </div>

        {dynamicGroups.length === 0 ? (
          <div className="agents-dynamic-empty">
            <span className="agents-dynamic-empty-icon" aria-hidden="true">
              <Sparkles size={16} />
            </span>
            <p className="agents-dynamic-empty-text">
              还没有自动生成的专家。总控会在任务规划或需要独立调研时按需生成，任务结束后自动清理。
            </p>
          </div>
        ) : (
          <div className="agents-dynamic-groups">
            {dynamicGroups.map((group) => (
              <div className="dyn-group" key={group.key}>
                <div className="dyn-group-head">
                  <span
                    className={cx(
                      'dyn-source-icon',
                      group.kind === 'session' && 'is-session',
                      group.kind === 'task' && 'is-task',
                    )}
                    aria-hidden="true"
                  >
                    {group.kind === 'session' ? (
                      <MessageSquare size={13} />
                    ) : group.kind === 'task' ? (
                      <SquareKanban size={13} />
                    ) : (
                      <Sparkles size={13} />
                    )}
                  </span>
                  <h3 className="dyn-group-title" title={group.fullLabel}>
                    {group.label}
                  </h3>
                  <span className="dyn-group-count">{group.experts.length} 位专家</span>
                </div>
                <div className="agents-grid agents-grid-dynamic">
                  {group.experts.map((expert) => (
                    <article className="agent-card agent-card-dynamic" key={expert.id}>
                      <div className="agent-card-head">
                        <AgentTile icon={expert.icon} color={expert.color} size="md" />
                        <div className="agent-card-head-main">
                          <div className="agent-card-title-row">
                            <h4 className="agent-card-name">{expert.name}</h4>
                            <Badge variant="outline" icon={<Lock size={10} />}>
                              按需生成 · 只读
                            </Badge>
                          </div>
                          <p className="agent-card-desc">
                            {expert.description || '总控按任务需要生成的临时专家。'}
                          </p>
                        </div>
                      </div>
                      {expert.systemPrompt?.trim() && (
                        <div className="agent-card-prompt-wrap">
                          <span className="agent-card-prompt-label">职责提示词摘要</span>
                          <p className="agent-card-prompt">{summarize(expert.systemPrompt)}</p>
                        </div>
                      )}
                      <div className="agent-card-foot agent-card-foot-dynamic">
                        <span className="dyn-card-source" title={group.fullLabel}>
                          来源：{group.label}
                        </span>
                        <span className="dyn-card-readonly">
                          <Lock size={11} aria-hidden="true" /> 只读 · 自动清理
                        </span>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <p className="agents-foot-hint">
        <Info size={13} aria-hidden="true" /> 动态专家由总控自动维护，任务结束后自动清理，无需手动整理；长期
        Agent 可在新建会话或任务时选用。
      </p>

      <AgentDrawer
        open={drawerOpen}
        agent={editing}
        skills={skills}
        mcpServers={mcpServers}
        catalogLoading={catalogLoading}
        providers={providers.data}
        onClose={() => setDrawerOpen(false)}
        onSaved={handleSaved}
        onGoModels={() => {
          setDrawerOpen(false);
          navigate('/models');
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title={`删除 Agent「${deleteTarget?.name ?? ''}」？`}
        description={
          deleteTarget && (deleteTarget.sessionCount ?? 0) > 0
            ? `该 Agent 被 ${deleteTarget.sessionCount} 个会话引用。删除后这些会话会失去 Agent 关联，可重新指定总控或其他 Agent；此操作不可恢复。`
            : '删除后不可恢复；已有会话若引用它，将回退到总控助手。'
        }
        confirmLabel="删除 Agent"
        danger
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (!deleteBusy) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      />
    </div>
  );
}
