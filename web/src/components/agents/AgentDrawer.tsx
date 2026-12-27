import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Cpu, Globe2, Info, RotateCcw, Sparkles } from 'lucide-react';
import { api, errMsg, type AgentPayload } from '../../api';
import type { Agent, AgentRoleTemplate, McpServer, ProvidersResponse, Skill } from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, ConfirmDialog, Drawer, Field, Input, Select, Switch, Textarea } from '../ui';
import { cx } from '../../lib/cx';

export const AGENT_ICON_PRESETS = ['🤖', '🧭', '🛠️', '🔬', '✍️', '📊', '🧪', '🎯'];
export const AGENT_COLOR_PRESETS = [
  { value: '#6c8cff', name: '靛蓝' },
  { value: '#4fc3d9', name: '湖蓝' },
  { value: '#56b980', name: '翠绿' },
  { value: '#f0a94a', name: '琥珀' },
  { value: '#ee6a72', name: '珊瑚' },
  { value: '#b18cff', name: '紫藤' },
  { value: '#e879b9', name: '洋红' },
  { value: '#8b9bb4', name: '岩灰' },
];

const MCP_STATUS_LABEL: Record<McpServer['runtime']['status'], string> = {
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  error: '异常',
};

export interface AgentDrawerProps {
  open: boolean;
  /** null 表示新建 */
  agent: Agent | null;
  skills: Skill[];
  mcpServers: McpServer[];
  catalogLoading?: boolean;
  providers: ProvidersResponse | null;
  onClose: () => void;
  onSaved: (agent: Agent, created: boolean) => void;
  onGoModels: () => void;
}

/** Agent 新建 / 编辑抽屉（宽 560） */
export function AgentDrawer({
  open,
  agent,
  skills,
  mcpServers,
  catalogLoading,
  providers,
  onClose,
  onSaved,
  onGoModels,
}: AgentDrawerProps) {
  const toast = useToast();
  const isEdit = !!agent;
  // 总控助手：系统默认常驻 Agent。可编辑 / 重置，但不能停用或删除（与后端删除保护一致）。
  const isAssistant =
    !!agent && (agent.id === 'builtin-assistant' || (!!agent.builtin && agent.roleKey === 'assistant'));

  const [name, setName] = useState('');
  const [iconDraft, setIconDraft] = useState('🤖');
  const [color, setColor] = useState('#6c8cff');
  const [description, setDescription] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);

  const [modelMode, setModelMode] = useState<'inherit' | 'specific'>('inherit');
  const [modelConfigId, setModelConfigId] = useState('');
  const [modelId, setModelId] = useState('');
  const [manualModel, setManualModel] = useState(false);

  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [skillsDirty, setSkillsDirty] = useState(false);
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([]);

  const [nameError, setNameError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState<AgentRoleTemplate[]>([]);
  const [appliedTemplate, setAppliedTemplate] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const providersList = providers?.providers ?? [];
  const selectedConfig = providersList.find((p) => p.id === modelConfigId) ?? null;
  // 约定式 Agent：模板只作为可选的起点；总控助手本身不作为「新建模板」重复提供。
  const usableTemplates = useMemo(
    () => templates.filter((tpl) => tpl.key !== 'assistant'),
    [templates],
  );

  // 新建时加载可用角色模板（来自后端 /agent-templates）；模板是可选项，加载失败不打扰用户。
  useEffect(() => {
    if (!open || agent) return;
    let alive = true;
    api
      .listAgentTemplates()
      .then((res) => {
        if (!alive) return;
        setTemplates(res.templates);
      })
      .catch(() => {
        if (!alive) return;
        setTemplates([]);
      });
    return () => {
      alive = false;
    };
  }, [open, agent]);

  // 打开时初始化 / 切换编辑对象
  useEffect(() => {
    if (!open) return;
    if (agent) {
      setName(agent.name);
      setIconDraft(agent.icon || '🤖');
      setColor(agent.color || '#6c8cff');
      setDescription(agent.description ?? '');
      setSystemPrompt(agent.systemPrompt ?? '');
      setEnabled(agent.enabled);
      const cfg = providers?.providers.find((p) => p.id === agent.modelConfigId) ?? null;
      if (agent.modelConfigId && agent.modelId) {
        setModelMode('specific');
        setModelConfigId(agent.modelConfigId);
        setModelId(agent.modelId);
        setManualModel(!cfg || !cfg.models.some((m) => m.id === agent.modelId));
      } else {
        setModelMode('inherit');
        setModelConfigId('');
        setModelId('');
        setManualModel(false);
      }
      const publicIds = new Set(skills.filter((s) => s.scope === 'public').map((s) => s.id));
      setSelectedSkillIds(Array.from(new Set(agent.skillIds ?? [])).filter((id) => !publicIds.has(id)));
      setSelectedMcpIds(Array.from(new Set(agent.mcpServerIds ?? [])));
      setSkillsDirty(true);
    } else {
      setName('');
      setIconDraft('🤖');
      setColor('#6c8cff');
      setDescription('');
      setSystemPrompt('');
      setEnabled(true);
      setModelMode('inherit');
      setModelConfigId('');
      setModelId('');
      setManualModel(false);
      setSelectedSkillIds([]);
      setSelectedMcpIds([]);
      setSkillsDirty(false);
      setAppliedTemplate(null);
    }
    setNameError(undefined);
    setFormError(null);
    setSaving(false);
    setResetOpen(false);
    setResetError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agent]);

  // 新建 Agent：默认选中全部全局已启用的「私有」Skills；公共 Skills 自动下发，不进入勾选列表
  useEffect(() => {
    if (!open || isEdit || skillsDirty) return;
    if (skills.length === 0) return;
    setSelectedSkillIds(skills.filter((s) => s.enabled && s.scope !== 'public').map((s) => s.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isEdit, skills, skillsDirty]);

  // 切到「指定模型」时给一个合理的初始配置
  useEffect(() => {
    if (!open || modelMode !== 'specific') return;
    if (!modelConfigId && providersList.length > 0) {
      const first = providersList[0];
      setModelConfigId(first.id);
      const pick =
        first.defaultModel && first.models.some((m) => m.id === first.defaultModel)
          ? first.defaultModel
          : first.models[0]?.id ?? '';
      setModelId(pick);
      setManualModel(!pick);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, modelMode, modelConfigId, providersList.length]);

  const modelOptions = selectedConfig?.models ?? [];
  const modelSelectValue = manualModel || !modelOptions.some((m) => m.id === modelId) ? '__manual__' : modelId;

  const publicSkills = useMemo(() => skills.filter((s) => s.scope === 'public'), [skills]);
  const publicSkillSet = useMemo(() => new Set(publicSkills.map((s) => s.id)), [publicSkills]);
  const normalSkills = useMemo(() => skills.filter((s) => s.scope !== 'public'), [skills]);
  const enabledSkills = useMemo(() => normalSkills.filter((s) => s.enabled), [normalSkills]);
  const enabledPublicCount = useMemo(() => publicSkills.filter((s) => s.enabled).length, [publicSkills]);
  const selectedSkillSet = useMemo(() => new Set(selectedSkillIds), [selectedSkillIds]);
  const selectedMcpSet = useMemo(() => new Set(selectedMcpIds), [selectedMcpIds]);

  const toggleSkill = (skill: Skill) => {
    setSkillsDirty(true);
    setSelectedSkillIds((prev) => {
      if (prev.includes(skill.id)) return prev.filter((id) => id !== skill.id);
      if (!skill.enabled) return prev;
      return [...prev, skill.id];
    });
  };

  const selectAllEnabledSkills = () => {
    setSkillsDirty(true);
    setSelectedSkillIds(enabledSkills.map((s) => s.id));
  };

  const clearSkills = () => {
    setSkillsDirty(true);
    setSelectedSkillIds([]);
  };

  const applyTemplate = (tpl: AgentRoleTemplate) => {
    setName(tpl.name);
    setIconDraft(tpl.icon || '🤖');
    setColor(tpl.color || '#6c8cff');
    setDescription(tpl.description || '');
    setSystemPrompt(tpl.systemPrompt || '');
    setAppliedTemplate(tpl.key);
    setNameError(undefined);
    if (tpl.suggestedSkillIds && tpl.suggestedSkillIds.length > 0) {
      const enabledNormal = new Set(skills.filter((s) => s.enabled && s.scope !== 'public').map((s) => s.id));
      setSelectedSkillIds(tpl.suggestedSkillIds.filter((id) => enabledNormal.has(id)));
      setSkillsDirty(true);
    }
  };

  const resetBuiltin = async () => {
    if (!agent || resetting) return;
    setResetting(true);
    setResetError(null);
    try {
      const res = await api.resetAgent(agent.id);
      const a = res.agent;
      setName(a.name);
      setIconDraft(a.icon || '🤖');
      setColor(a.color || '#6c8cff');
      setDescription(a.description ?? '');
      setSystemPrompt(a.systemPrompt ?? '');
      setEnabled(a.enabled);
      toast.success(`已恢复「${a.name}」的默认人设`);
      onSaved(a, false);
      setResetOpen(false);
    } catch (e) {
      const msg = errMsg(e, '重置内置角色失败');
      setResetError(msg);
      toast.error(msg);
    } finally {
      setResetting(false);
    }
  };

  const toggleMcp = (id: string) => {
    setSelectedMcpIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleConfigChange = (id: string) => {
    setModelConfigId(id);
    const cfg = providersList.find((p) => p.id === id) ?? null;
    if (!cfg || cfg.models.length === 0) {
      setManualModel(true);
      setModelId('');
      return;
    }
    setManualModel(false);
    const pick =
      cfg.defaultModel && cfg.models.some((m) => m.id === cfg.defaultModel) ? cfg.defaultModel : cfg.models[0].id;
    setModelId(pick);
  };

  const save = async () => {
    if (saving) return;
    const nextName = name.trim();
    if (!nextName) {
      setNameError('请输入 Agent 名称');
      setFormError(null);
      return;
    }
    setNameError(undefined);
    let payloadModelConfigId: string | null = null;
    let payloadModelId: string | null = null;
    if (modelMode === 'specific') {
      if (!modelConfigId) {
        setFormError('请选择模型配置，或切换为「继承全局默认」');
        return;
      }
      const mid = modelId.trim();
      if (!mid) {
        setFormError('请选择或输入模型 ID，或切换为「继承全局默认」');
        return;
      }
      payloadModelConfigId = modelConfigId;
      payloadModelId = mid;
    }
    setFormError(null);

    const payload: AgentPayload = {
      name: nextName,
      description: description.trim(),
      icon: (iconDraft.trim() || '🤖').slice(0, 8),
      color,
      systemPrompt,
      modelConfigId: payloadModelConfigId,
      modelId: payloadModelId,
      enabled: isAssistant ? true : enabled,
      skillIds: selectedSkillIds.filter((id) => !publicSkillSet.has(id)),
      mcpServerIds: selectedMcpIds,
    };

    setSaving(true);
    try {
      const res = agent ? await api.updateAgent(agent.id, payload) : await api.createAgent(payload);
      toast.success(agent ? '已保存 Agent' : `已创建 Agent「${res.agent.name}」`);
      onSaved(res.agent, !agent);
      onClose();
    } catch (e) {
      const msg = errMsg(e, agent ? '保存 Agent 失败' : '创建 Agent 失败');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const customColor = !AGENT_COLOR_PRESETS.some((c) => c.value.toLowerCase() === color.toLowerCase());

  const footer = (
    <>
      <span className="drawer-foot-note">
        {agent
          ? `${agent.builtin ? '内置总控助手' : '自定义角色'} · 会话引用 ${agent.sessionCount ?? 0} 个`
          : '不新建也可以：总控会按需自动生成专家'}
      </span>
      {agent?.builtin && (
        <Button
          variant="ghost"
          icon={<RotateCcw size={14} />}
          onClick={() => {
            setResetError(null);
            setResetOpen(true);
          }}
          disabled={saving || resetting}
          title="恢复默认人设（提示词、名称、描述、图标与颜色）；保留模型、Skills、MCP 配置"
        >
          重置为默认
        </Button>
      )}
      <Button variant="secondary" onClick={onClose} disabled={saving}>
        取消
      </Button>
      <Button variant="primary" onClick={() => void save()} loading={saving}>
        {agent ? '保存修改' : '创建 Agent'}
      </Button>
    </>
  );

  return (
    <>
    <Drawer
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      width={560}
      title={isEdit ? '编辑 Agent' : '新建 Agent'}
      subtitle={
        isEdit
          ? isAssistant
            ? '总控助手是默认常驻 Agent，不能停用；可编辑提示词、模型与配置，或重置为默认人设'
            : `创建于 ${new Date(agent.createdAt).toLocaleDateString()} · 停用后不可用于新会话，已有会话可继续`
          : '只有需要长期复用的专用成员时才需新建 Agent；总控会在任务中按需生成专家，任务结束后自动清理'
      }
      footer={footer}
      ariaLabel={isEdit ? '编辑 Agent' : '新建 Agent'}
    >
      <div className="form-stack">
        {isEdit && agent?.builtin && (
          <div className="agent-builtin-note" role="note">
            <Badge variant="accent" dot>
              内置 · 总控助手
            </Badge>
            <span>
              总控助手是系统默认常驻的 Agent：可编辑提示词、模型与配置，也可重置为默认人设；不能停用或删除。
            </span>
          </div>
        )}

        {!isEdit && usableTemplates.length > 0 && (
          <div className="agent-template-picker" aria-label="从可选角色模板开始">
            <div className="agent-template-head">
              <div>
                <div className="agent-template-title">
                  <Sparkles size={14} aria-hidden="true" /> 从可选模板开始
                </div>
                <div className="agent-template-sub">
                  模板只是起点，可自动填入名称、图标、颜色、描述与系统提示词；不选也可以直接创建。
                </div>
              </div>
              {appliedTemplate && (
                <button type="button" className="link-btn" onClick={() => setAppliedTemplate(null)}>
                  已应用模板 · 清除标记
                </button>
              )}
            </div>
            <div className="agent-template-grid" role="group" aria-label="可选角色模板">
                {usableTemplates.map((tpl) => {
                  const active = appliedTemplate === tpl.key;
                  return (
                    <button
                      key={tpl.key}
                      type="button"
                      className={cx('agent-template-card', active && 'is-active')}
                      aria-pressed={active}
                      title={`${tpl.name} · ${tpl.title} — ${tpl.description}`}
                      onClick={() => applyTemplate(tpl)}
                    >
                      <span
                        className="agent-template-icon"
                        style={{ background: `${tpl.color}26`, borderColor: `${tpl.color}55` }}
                        aria-hidden="true"
                      >
                        {tpl.icon}
                      </span>
                      <span className="agent-template-main">
                        <span className="agent-template-name">{tpl.name}</span>
                        <span className="agent-template-role">{tpl.title}</span>
                      </span>
                      {active && <Check size={14} className="agent-template-check" aria-hidden="true" />}
                    </button>
                  );
                })}
            </div>
          </div>
        )}

        {/* 名称 + 启用 */}
        <div className="field-row-2">
          <Field label="名称" htmlFor="ag-name" required error={nameError}>
            <Input
              id="ag-name"
              value={name}
              maxLength={80}
              placeholder="例如：架构评审专家"
              invalid={!!nameError}
              data-autofocus
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(undefined);
              }}
            />
          </Field>
          <Field
            label="启用"
            htmlFor="ag-enabled"
            hint={
              isAssistant
                ? '总控助手是默认常驻 Agent，不能停用'
                : enabled
                  ? '可用于新建会话与任务'
                  : '停用后不出现在新建选择中'
            }
          >
            <div className="switch-field">
              <Switch
                id="ag-enabled"
                checked={isAssistant ? true : enabled}
                onChange={isAssistant ? () => {} : setEnabled}
                disabled={isAssistant}
                label="启用 Agent"
              />
              <span className="switch-field-text">{isAssistant ? '常驻启用' : enabled ? '已启用' : '已停用'}</span>
            </div>
          </Field>
        </div>

        {/* 图标 */}
        <Field label="图标" htmlFor="ag-icon" hint="显示在会话与卡片中的头像表情（可自定义单个 emoji）">
          <div className="icon-editor">
            <div
              className="icon-editor-preview"
              style={{
                background: `${color}26`,
                borderColor: `${color}66`,
              }}
              aria-hidden="true"
            >
              {iconDraft.trim() || '🤖'}
            </div>
            <div className="icon-editor-main">
              <div className="icon-presets" role="group" aria-label="常用图标">
                {AGENT_ICON_PRESETS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={cx('icon-preset-btn', iconDraft === p && 'is-active')}
                    aria-pressed={iconDraft === p}
                    title={`使用 ${p}`}
                    onClick={() => setIconDraft(p)}
                  >
                    {p}
                  </button>
                ))}
              </div>
              <Input
                id="ag-icon"
                value={iconDraft}
                maxLength={8}
                placeholder="自定义 emoji"
                className="icon-custom-input"
                onChange={(e) => setIconDraft(e.target.value)}
              />
            </div>
          </div>
        </Field>

        {/* 颜色 */}
        <Field label="主题色" htmlFor="ag-color" hint="用于卡片、上下文面板与工具标记的点缀色">
          <div className="color-editor">
            {AGENT_COLOR_PRESETS.map((c) => (
              <button
                key={c.value}
                type="button"
                className={cx('color-swatch', color.toLowerCase() === c.value.toLowerCase() && 'is-active')}
                style={{ background: c.value }}
                title={c.name}
                aria-label={`颜色 ${c.name}`}
                aria-pressed={color.toLowerCase() === c.value.toLowerCase()}
                onClick={() => setColor(c.value)}
              >
                {color.toLowerCase() === c.value.toLowerCase() && <Check size={13} strokeWidth={3} aria-hidden="true" />}
              </button>
            ))}
            <label className={cx('color-custom', customColor && 'is-active')} title="自定义颜色">
              <input
                id="ag-color"
                type="color"
                value={color}
                aria-label="自定义颜色"
                onChange={(e) => setColor(e.target.value)}
              />
              <span className="color-custom-dot" style={{ background: color }} aria-hidden="true" />
              <span className="mono color-custom-hex">{color}</span>
            </label>
          </div>
        </Field>

        <Field label="描述" htmlFor="ag-desc" hint="一句话说明这个 Agent 擅长什么（显示在卡片与选择列表）">
          <Input
            id="ag-desc"
            value={description}
            maxLength={240}
            placeholder="例如：负责代码审查，指出风险与可维护性问题"
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>

        <Field label="系统提示词" htmlFor="ag-prompt" hint="注入到每次会话的角色指令；可留空使用默认">
          <Textarea
            id="ag-prompt"
            rows={8}
            className="prompt-textarea"
            value={systemPrompt}
            placeholder="你是一名资深…&#10;&#10;工作要求：&#10;- 先阅读相关代码再动手&#10;- 小步修改并说明验证方式"
            onChange={(e) => setSystemPrompt(e.target.value)}
          />
        </Field>

        {/* 模型 */}
        <Field
          label="模型"
          hint={
            modelMode === 'inherit'
              ? '跟随全局默认模型；配置变更后自动生效'
              : '为本 Agent 指定固定配置与模型；优先级高于全局默认、低于会话覆盖'
          }
        >
          <div className="segmented" role="radiogroup" aria-label="模型选择方式">
            <button
              type="button"
              role="radio"
              aria-checked={modelMode === 'inherit'}
              className={cx('segmented-item', modelMode === 'inherit' && 'is-active')}
              onClick={() => setModelMode('inherit')}
            >
              继承全局默认
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={modelMode === 'specific'}
              className={cx('segmented-item', modelMode === 'specific' && 'is-active')}
              onClick={() => setModelMode('specific')}
            >
              指定模型
            </button>
          </div>

          {modelMode === 'specific' && (
            <div className="model-picker">
              {providersList.length === 0 ? (
                <div className="callout callout-warn">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <div>
                    尚未配置任何模型，无法指定。请先到「设置 → 模型与 Agent → 模型」添加配置，或切换为「继承全局默认」。
                    <div style={{ marginTop: 8 }}>
                      <Button variant="secondary" size="sm" onClick={onGoModels}>
                        前往模型设置
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="form-grid-2">
                    <Field label="模型配置" htmlFor="ag-model-cfg" required>
                      <Select
                        id="ag-model-cfg"
                        value={modelConfigId}
                        onChange={(e) => handleConfigChange(e.target.value)}
                      >
                        {providersList.length === 0 && <option value="">暂无配置</option>}
                        {providersList.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="模型" htmlFor="ag-model-id" required>
                      <Select
                        id="ag-model-id"
                        value={modelSelectValue}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === '__manual__') {
                            setManualModel(true);
                            if (modelOptions.some((m) => m.id === modelId)) setModelId('');
                          } else {
                            setManualModel(false);
                            setModelId(v);
                          }
                        }}
                      >
                        {modelOptions.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id}
                            {m.name && m.name !== m.id ? ` · ${m.name}` : ''}
                          </option>
                        ))}
                        <option value="__manual__">手动输入模型 ID…</option>
                      </Select>
                    </Field>
                  </div>

                  {manualModel && (
                    <Field
                      label="模型 ID"
                      htmlFor="ag-model-manual"
                      required
                      hint={
                        selectedConfig
                          ? `直接填写该配置可用的模型 ID（${selectedConfig.name} 的模型列表为空或未列出目标模型时使用）`
                          : '直接填写模型 ID'
                      }
                    >
                      <Input
                        id="ag-model-manual"
                        mono
                        spellCheck={false}
                        value={modelId}
                        placeholder="例如 deepseek-flash / deepseek-v4-pro"
                        onChange={(e) => setModelId(e.target.value)}
                      />
                    </Field>
                  )}
                  {selectedConfig && (
                    <div className="model-picker-note">
                      <Cpu size={12} aria-hidden="true" />
                      <span>
                        配置 <strong>{selectedConfig.name}</strong> · 可用模型 {modelOptions.length} 个 · 当前选择{' '}
                        <code className="mono">{modelId || '未选择'}</code>
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </Field>

        {/* Skills */}
        <Field
          label="Skills"
          extra={
            <span className="field-extra-actions">
              <button type="button" className="link-btn" onClick={selectAllEnabledSkills} disabled={enabledSkills.length === 0}>
                全选（已启用）
              </button>
              <span className="field-extra-sep">·</span>
              <button type="button" className="link-btn" onClick={clearSkills} disabled={selectedSkillIds.length === 0}>
                清空
              </button>
            </span>
          }
          hint="公共 Skill 随全局开关自动下发到全部 Agent；私有 Skill 只有勾选且全局启用时才加载到该 Agent。"
        >
          {catalogLoading && skills.length === 0 ? (
            <div className="pick-loading">正在加载 Skills…</div>
          ) : skills.length === 0 ? (
            <div className="pick-empty">暂无 Skills（位于数据目录的 skills/ 下）。</div>
          ) : (
            <>
              {publicSkills.length > 0 && (
                <div className="pick-public" role="group" aria-label="公共 Skills（自动下发）">
                  <div className="pick-public-head">
                    <Globe2 size={13} aria-hidden="true" />
                    <span className="pick-public-title">公共 Skills</span>
                    <span className="pick-public-sub">自动下发至全部 Agent · 已启用 {enabledPublicCount} / {publicSkills.length}</span>
                  </div>
                  <div className="pick-public-list">
                    {publicSkills.map((s) => (
                      <div key={s.id} className={cx('pick-public-row', !s.enabled && 'is-off')}>
                        <span className={cx('pick-public-state', s.enabled ? 'is-on' : 'is-off')} aria-hidden="true">
                          {s.enabled && <Check size={11} strokeWidth={3} />}
                        </span>
                        <span className="pick-row-main">
                          <span className="pick-row-title">
                            <span className="pick-name mono">{s.name}</span>
                            {s.enabled ? (
                              <Badge variant="success" className="pick-badge">
                                已下发
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="pick-badge">
                                全局已停用
                              </Badge>
                            )}
                          </span>
                          {s.description && <span className="pick-row-desc">{s.description}</span>}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="pick-public-note">公共 Skills 无需在此勾选，在「Skills」页切换启停即可对所有 Agent 生效。</div>
                </div>
              )}
              <div className="pick-group-label">
                <span className="pick-group-title">{publicSkills.length > 0 ? '私有 Skills' : 'Skills'}</span>
                <span className="pick-group-sub">仅勾选后对本 Agent 生效</span>
              </div>
              <div className="pick-list" role="group" aria-label="选择私有 Skills">
                {normalSkills.length === 0 ? (
                  <div className="pick-empty pick-empty-inline">暂无私有 Skill，可在 Skills 页创建。</div>
                ) : (
                  normalSkills.map((s) => {
                    const checked = selectedSkillSet.has(s.id);
                    const blocked = !s.enabled && !checked;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={blocked}
                        className={cx('pick-row', checked && 'is-checked', !s.enabled && 'is-global-off', blocked && 'is-blocked')}
                        title={blocked ? '该 Skill 已在全局停用，无法为新 Agent 勾选' : s.description}
                        onClick={() => toggleSkill(s)}
                      >
                        <span className={cx('pick-check', checked && 'is-checked')} aria-hidden="true">
                          {checked && <Check size={12} strokeWidth={3} />}
                        </span>
                        <span className="pick-row-main">
                          <span className="pick-row-title">
                            <span className="pick-name mono">{s.name}</span>
                            {!s.enabled && (
                              <Badge variant="outline" className="pick-badge">
                                全局已停用
                              </Badge>
                            )}
                            {checked && s.enabled && (
                              <Badge variant="success" className="pick-badge">
                                已选
                              </Badge>
                            )}
                          </span>
                          {s.description && <span className="pick-row-desc">{s.description}</span>}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          )}
          <div className="pick-count">
            <Sparkles size={12} aria-hidden="true" /> 已选 {selectedSkillIds.filter((id) => !publicSkillSet.has(id)).length} 个私有 Skill / 私有启用 {enabledSkills.length} 个 / 公共自动下发 {enabledPublicCount} 个
          </div>
        </Field>

        {/* MCP */}
        <Field
          label="MCP 服务"
          hint="仅勾选且处于「运行中」的 MCP 服务，其工具才会注入该 Agent；服务与启用状态在 MCP 页管理。"
        >
          {catalogLoading && mcpServers.length === 0 ? (
            <div className="pick-loading">正在加载 MCP 服务…</div>
          ) : mcpServers.length === 0 ? (
            <div className="pick-empty">还没有 MCP 服务，可在 MCP 页添加或从 OpenCode 导入。</div>
          ) : (
            <div className="pick-list" role="group" aria-label="选择 MCP 服务">
              {mcpServers.map((srv) => {
                const checked = selectedMcpSet.has(srv.id);
                const st = srv.runtime.status;
                return (
                  <button
                    key={srv.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    className={cx('pick-row', checked && 'is-checked')}
                    title={st === 'running' ? `${srv.name} · 运行中 · ${srv.runtime.tools.length} 个工具` : `${srv.name} · ${MCP_STATUS_LABEL[st]}`}
                    onClick={() => toggleMcp(srv.id)}
                  >
                    <span className={cx('pick-check', checked && 'is-checked')} aria-hidden="true">
                      {checked && <Check size={12} strokeWidth={3} />}
                    </span>
                    <span className="pick-row-main">
                      <span className="pick-row-title">
                        <span className="pick-name">{srv.name}</span>
                        <span className={cx('mcp-mini-status', `is-${st}`)}>
                          <span className={cx('status-dot', st === 'running' && 'is-pulsing')} aria-hidden="true" />
                          {MCP_STATUS_LABEL[st]}
                        </span>
                        {!srv.enabled && (
                          <Badge variant="outline" className="pick-badge">
                            已禁用
                          </Badge>
                        )}
                      </span>
                      <span className="pick-row-desc">
                        {srv.transport.toUpperCase()} · {st === 'running' ? `${srv.runtime.tools.length} 个工具可用` : '当前未运行'}
                        {st === 'error' && srv.runtime.error ? ` · ${srv.runtime.error}` : ''}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="pick-count">
            <Info size={12} aria-hidden="true" /> 已选 {selectedMcpIds.length} / 共 {mcpServers.length}
          </div>
        </Field>

        {formError && (
          <div className="inline-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        )}
      </div>
    </Drawer>
    <ConfirmDialog
      open={resetOpen}
      title={agent ? `重置内置角色「${agent.name}」？` : '重置内置角色？'}
      description="将把名称、描述、图标、颜色与系统提示词恢复为内置默认值；你的模型、Skills 与 MCP 选择会保留，已保存的手工修改会被覆盖。"
      confirmLabel="重置为默认"
      danger
      loading={resetting}
      error={resetError}
      onConfirm={() => void resetBuiltin()}
      onClose={() => {
        if (resetting) return;
        setResetOpen(false);
        setResetError(null);
      }}
    />
    </>
  );
}
