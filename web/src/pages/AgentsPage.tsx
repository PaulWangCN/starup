import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeCheck,
  Bot,
  Clock3,
  Cpu,
  Info,
  Pencil,
  Plug,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { Agent, McpServer, ProvidersResponse, Skill } from '../types';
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

export function AgentsPage() {
  const toast = useToast();
  const providers = useProviders();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const agentsReq = useRef(0);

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
      // Agent 页只管理长期 Agent（总控 + 用户自建）；临时专家在对应任务详情中按任务查看。
      const res = await api.listAgents();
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

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    const [skillsRes, mcpRes] = await Promise.allSettled([api.listSkills(), api.getMcp()]);
    if (skillsRes.status === 'fulfilled') setSkills(skillsRes.value.skills);
    if (mcpRes.status === 'fulfilled') setMcpServers(mcpRes.value.servers);
    setCatalogLoading(false);
  }, []);

  useEffect(() => {
    void loadAgents();
    void loadCatalog();
  }, [loadAgents, loadCatalog]);

  useInvalidate(['agents'], () => {
    void loadAgents();
  });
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
            默认只需要总控助手。临时专家由总控按任务自动生成，在对应任务详情的「本任务专家」中查看；只有需要长期专用的成员时，才需要新建长期 Agent。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新 Agent 列表"
            icon={<RefreshCw size={15} />}
            onClick={() => {
              void loadAgents();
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
            系统不预置多角色团队，也无需逐个配置 Agent。总控会在任务规划或需要独立调研时自动生成专家，任务结束后自动清理；临时专家可在对应任务详情的「本任务专家」中查看。只有需要长期复用的专用成员时，才需要新建长期 Agent。
          </p>
        </div>
      </div>

      {error && (
        <ErrorBanner
          className="agents-error"
          message={error}
          onRetry={() => {
            void loadAgents();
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

      <p className="agents-foot-hint">
        <Info size={13} aria-hidden="true" /> 临时专家由总控按任务自动生成，在对应任务详情的「本任务专家」中查看；长期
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
