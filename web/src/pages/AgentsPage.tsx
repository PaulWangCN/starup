import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/agents.css';
import {
  Bot,
  Cpu,
  Pencil,
  Plug,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { api, errMsg, type AgentPayload } from '../api';
import type { Agent, McpServer, Skill } from '../types';
import { useProviders } from '../hooks/useProviders';
import { useInvalidate } from '../lib/events';
import { relativeTime } from '../lib/format';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { AgentTile } from '../components/AgentTile';
import { AgentDrawer } from '../components/agents/AgentDrawer';
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, IconButton, Spinner } from '../components/ui';
import { cx } from '../lib/cx';

function toPayload(agent: Agent, overrides: Partial<AgentPayload> = {}): AgentPayload {
  return {
    name: agent.name,
    description: agent.description,
    icon: agent.icon,
    color: agent.color,
    systemPrompt: agent.systemPrompt,
    modelConfigId: agent.modelConfigId ?? null,
    modelId: agent.modelId ?? null,
    enabled: agent.enabled,
    skillIds: agent.skillIds ?? [],
    mcpServerIds: agent.mcpServerIds ?? [],
    ...overrides,
  };
}

export function AgentsPage() {
  const toast = useToast();
  const providers = useProviders();

  const [agents, setAgents] = useState<Agent[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<Agent | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const [deleting, setDeleting] = useState<Agent | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [roleFilter, setRoleFilter] = useState<'all' | 'builtin' | 'custom'>('all');

  const agentsReqRef = useRef(0);
  const catalogReqRef = useRef(0);

  const loadAgents = useCallback(async (silent: boolean) => {
    const reqId = ++agentsReqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await api.listAgents();
      if (reqId !== agentsReqRef.current) return;
      setAgents(res.agents);
      setError(null);
    } catch (e) {
      if (reqId !== agentsReqRef.current) return;
      setError(errMsg(e, '加载 Agent 列表失败'));
    } finally {
      if (reqId === agentsReqRef.current) setLoading(false);
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    const reqId = ++catalogReqRef.current;
    setCatalogLoading(true);
    const [sk, mc] = await Promise.allSettled([api.listSkills(), api.getMcp()]);
    if (reqId !== catalogReqRef.current) return;
    if (sk.status === 'fulfilled') setSkills(sk.value.skills);
    if (mc.status === 'fulfilled') setMcpServers(mc.value.servers);
    setCatalogLoading(false);
  }, []);

  useEffect(() => {
    void loadAgents(false);
    void loadCatalog();
    return () => {
      agentsReqRef.current++;
      catalogReqRef.current++;
    };
  }, [loadAgents, loadCatalog]);

  useInvalidate(
    ['agents'],
    () => {
      void loadAgents(true);
    },
    320,
  );
  useInvalidate(
    ['skills'],
    () => {
      void loadCatalog();
    },
    320,
  );
  useInvalidate(
    ['mcp'],
    () => {
      void loadCatalog();
    },
    320,
  );
  useInvalidate(
    ['providers'],
    () => {
      providers.reload();
    },
    320,
  );

  const refreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await Promise.all([loadAgents(true), loadCatalog(), Promise.resolve(providers.reload())]);
    setRefreshing(false);
  };

  const providerMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of providers.data?.providers ?? []) m.set(p.id, p.name);
    return m;
  }, [providers.data]);

  const openCreate = () => {
    setEditing(null);
    setDrawerOpen(true);
    void loadCatalog();
  };

  const openEdit = (agent: Agent) => {
    setEditing(agent);
    setDrawerOpen(true);
    void loadCatalog();
  };

  const handleSaved = (saved: Agent, created: boolean) => {
    setAgents((prev) => {
      if (created) {
        if (prev.some((a) => a.id === saved.id)) return prev.map((a) => (a.id === saved.id ? saved : a));
        return [...prev, saved];
      }
      return prev.map((a) => (a.id === saved.id ? saved : a));
    });
    void loadAgents(true);
  };

  const toggleAgent = async (agent: Agent) => {
    if (togglingId) return;
    setTogglingId(agent.id);
    try {
      const res = await api.updateAgent(agent.id, toPayload(agent, { enabled: !agent.enabled }));
      setAgents((prev) => prev.map((a) => (a.id === agent.id ? res.agent : a)));
      toast.success(res.agent.enabled ? `已启用「${res.agent.name}」` : `已停用「${res.agent.name}」`);
    } catch (e) {
      toast.error(errMsg(e, '切换启用状态失败'));
    } finally {
      setTogglingId(null);
    }
  };

  const requestDelete = (agent: Agent) => {
    if (agent.builtin) {
      toast.info(`「${agent.name}」是系统内置角色，不能删除；可停用或使用「重置为默认」恢复人设`);
      return;
    }
    if ((agent.sessionCount ?? 0) > 0) {
      toast.info(`「${agent.name}」已被 ${agent.sessionCount} 个会话引用，只能停用，无法删除`);
      return;
    }
    setDeleteError(null);
    setDeleting(agent);
  };

  const confirmDelete = async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteAgent(deleting.id);
      toast.success(`已删除 Agent「${deleting.name}」`);
      setAgents((prev) => prev.filter((a) => a.id !== deleting.id));
      setDeleting(null);
    } catch (e) {
      const msg = errMsg(e, '删除 Agent 失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleteBusy(false);
    }
  };

  const modelText = (agent: Agent) => {
    if (!agent.modelConfigId || !agent.modelId) return '继承全局默认';
    const cfgName = providerMap.get(agent.modelConfigId) ?? agent.modelConfigId;
    return `${cfgName} · ${agent.modelId}`;
  };

  const enabledCount = agents.filter((a) => a.enabled).length;
  const builtinCount = agents.filter((a) => a.builtin).length;
  const customCount = agents.length - builtinCount;
  const visibleAgents = agents.filter((a) =>
    roleFilter === 'all' ? true : roleFilter === 'builtin' ? !!a.builtin : !a.builtin,
  );

  return (
    <div className="page agents-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Bot size={20} />
            </span>
            <h1 className="page-title">Agent</h1>
            {!loading && (
              <span className="count-chip">
                共 {agents.length} 个 · 内置 {builtinCount} · 自定义 {customCount} · 已启用 {enabledCount}
              </span>
            )}
          </div>
          <p className="page-desc">
            内置产品、架构、前端、后端、测试、安全、文档与运维等可编排角色，也可以从模板创建自己的 Agent。每个 Agent 由系统提示词、模型、Skills 与 MCP 服务组合而成；停用后不可用于新会话，已有会话仍可继续。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新"
            icon={refreshing ? <Spinner size={15} /> : <RefreshCw size={15} />}
            onClick={() => void refreshAll()}
            disabled={refreshing}
          />
          <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
            新建 Agent
          </Button>
        </div>
      </header>

      {error && <ErrorBanner message={error} onRetry={() => void refreshAll()} />}

      {!loading && agents.length > 0 && (
        <div className="agent-filter-bar">
          <div className="segmented" role="tablist" aria-label="按来源筛选 Agent">
            {(
              [
                ['all', '全部', agents.length],
                ['builtin', '内置角色', builtinCount],
                ['custom', '自定义', customCount],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={roleFilter === key}
                className={cx('segmented-item', roleFilter === key && 'is-active')}
                onClick={() => setRoleFilter(key)}
              >
                {label}
                <span className="agent-filter-count">{count}</span>
              </button>
            ))}
          </div>
          <span className="agent-filter-hint">
            <ShieldCheck size={13} aria-hidden="true" /> 内置角色不可删除，可编辑、停用或重置为默认人设
          </span>
        </div>
      )}

      {loading ? (
        <div className="agents-grid" aria-busy="true" aria-label="正在加载 Agent">
          {[0, 1, 2].map((i) => (
            <div key={i} className="agent-card is-skeleton">
              <div className="agent-card-head">
                <span className="skeleton skeleton-tile" />
                <div className="agent-card-head-main">
                  <span className="skeleton skeleton-line w-40" />
                  <span className="skeleton skeleton-line w-70" />
                </div>
              </div>
              <span className="skeleton skeleton-line w-90" />
              <span className="skeleton skeleton-line w-60" />
              <span className="skeleton skeleton-line w-80" />
            </div>
          ))}
        </div>
      ) : agents.length === 0 ? (
        <div className="page-surface">
          <EmptyState
            icon={<Bot size={26} />}
            title="还没有 Agent"
            description="创建一个 Agent，配置它的提示词、模型与可用工具，然后在对话或任务中使用。"
            action={
              <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                新建 Agent
              </Button>
            }
          />
        </div>
      ) : visibleAgents.length === 0 ? (
        <div className="page-surface">
          <EmptyState
            icon={<Bot size={26} />}
            title={roleFilter === 'custom' ? '还没有自定义 Agent' : '该分类暂无 Agent'}
            description={
              roleFilter === 'custom'
                ? '点击「新建 Agent」，可以从内置角色模板开始，再按项目需要调整提示词、模型与技能。'
                : '切换筛选查看其它 Agent。'
            }
            action={
              <Button
                variant={roleFilter === 'custom' ? 'primary' : 'secondary'}
                icon={roleFilter === 'custom' ? <Plus size={15} /> : undefined}
                onClick={() => (roleFilter === 'custom' ? openCreate() : setRoleFilter('all'))}
              >
                {roleFilter === 'custom' ? '新建 Agent' : '查看全部'}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="agents-grid">
          {visibleAgents.map((agent) => {
            const busy = togglingId === agent.id;
            const normalSkillsCount = (agent.skillIds ?? []).length;
            const publicSkillsCount = skills.filter((s) => s.scope === 'public' && s.enabled).length;
            const skillsCount = normalSkillsCount + publicSkillsCount;
            const mcpCount = (agent.mcpServerIds ?? []).length;
            return (
              <article
                key={agent.id}
                className={cx('agent-card', !agent.enabled && 'is-disabled')}
                aria-label={`Agent ${agent.name}`}
              >
                <div className="agent-card-head">
                  <AgentTile icon={agent.icon} color={agent.color} size="lg" dim={!agent.enabled} />
                  <div className="agent-card-head-main">
                    <div className="agent-card-title-row">
                      <h2 className="agent-card-name">{agent.name}</h2>
                      {agent.builtin && (
                        <Badge variant="accent" icon={<ShieldCheck size={11} />} title={`内置角色模板：${agent.roleKey ?? 'builtin'}`}>
                          内置
                        </Badge>
                      )}
                      <Badge variant={agent.enabled ? 'success' : 'neutral'} dot>
                        {agent.enabled ? '已启用' : '已停用'}
                      </Badge>
                    </div>
                    <p className={cx('agent-card-desc', !agent.description && 'is-empty')}>
                      {agent.description || '未填写描述'}
                    </p>
                  </div>
                </div>

                <div className="agent-card-prompt" title={agent.systemPrompt || undefined}>
                  {agent.systemPrompt ? (
                    agent.systemPrompt.replace(/\s+/g, ' ').trim()
                  ) : (
                    <span className="agent-card-muted">未设置系统提示词，使用默认助手行为</span>
                  )}
                </div>

                <dl className="agent-card-meta">
                  <div className="agent-meta-row">
                    <dt>
                      <Cpu size={13} aria-hidden="true" /> 模型
                    </dt>
                    <dd className={cx('mono', !agent.modelId && 'is-muted')}>{modelText(agent)}</dd>
                  </div>
                  <div className="agent-meta-row">
                    <dt>
                      <Sparkles size={13} aria-hidden="true" /> Skills
                    </dt>
                    <dd
                      title={
                        publicSkillsCount > 0
                          ? `私有 ${normalSkillsCount} 个 · 公共 ${publicSkillsCount} 个自动下发`
                          : undefined
                      }
                    >
                      {skillsCount > 0 ? (
                        <>
                          {skillsCount} 个
                          {publicSkillsCount > 0 && (
                            <span className="agent-skill-public-note"> · 含公共 {publicSkillsCount}</span>
                          )}
                        </>
                      ) : (
                        <span className="is-muted">未选择</span>
                      )}
                    </dd>
                  </div>
                  <div className="agent-meta-row">
                    <dt>
                      <Plug size={13} aria-hidden="true" /> MCP
                    </dt>
                    <dd>{mcpCount > 0 ? `${mcpCount} 个服务` : <span className="is-muted">未选择</span>}</dd>
                  </div>
                </dl>

                <div className="agent-card-foot">
                  <div className="agent-card-stats">
                    <span className="agent-stat" title="引用该 Agent 的会话与任务数">
                      <Users size={13} aria-hidden="true" />
                      会话 <strong>{agent.sessionCount ?? 0}</strong>
                    </span>
                    <span className="agent-stat is-muted" title={new Date(agent.updatedAt).toLocaleString()}>
                      更新于 {relativeTime(agent.updatedAt)}
                    </span>
                  </div>
                  <div className="agent-card-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<Pencil size={13} />}
                      onClick={() => openEdit(agent)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={agent.enabled ? <PowerOff size={13} /> : <Power size={13} />}
                      loading={busy}
                      onClick={() => void toggleAgent(agent)}
                    >
                      {agent.enabled ? '停用' : '启用'}
                    </Button>
                    {agent.builtin ? (
                      <IconButton
                        label="内置角色不可删除；可在编辑中停用或重置为默认人设"
                        icon={<ShieldCheck size={15} />}
                        variant="ghost"
                        disabled
                      />
                    ) : (
                      <IconButton
                        label={
                          (agent.sessionCount ?? 0) > 0 ? '已被会话引用，只能停用' : `删除 Agent ${agent.name}`
                        }
                        icon={<Trash2 size={15} />}
                        variant="danger-ghost"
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

      {!loading && agents.length > 0 && (
        <p className="agents-foot-hint">
          提示：删除 Agent 前需先解除会话与任务引用；被引用的 Agent 可停用（已有会话与任务记录保持可读）。前往{' '}
          <button type="button" className="link-btn" onClick={() => navigate('/skills')}>
            Skills
          </button>{' '}
          或{' '}
          <button type="button" className="link-btn" onClick={() => navigate('/mcp')}>
            MCP
          </button>{' '}
          管理可用的工具来源。
        </p>
      )}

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
        open={!!deleting}
        title={deleting ? `删除 Agent「${deleting.name}」？` : '删除 Agent？'}
        description="删除后不可恢复。若 Agent 仍被会话或任务引用，后端会拒绝删除（请改为停用）。"
        confirmLabel="删除 Agent"
        danger
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (deleteBusy) return;
          setDeleting(null);
          setDeleteError(null);
        }}
      />
    </div>
  );
}
