import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  ListChecks,
  Loader2,
  MoonStar,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api, errMsg, type ProviderPayload } from '../api';
import type { ModelRef, ProviderCatalogView, ProviderPreset, SetupState, Workspace } from '../types';
import { useToast } from './ToastProvider';
import { Badge, Button, Input, Select } from './ui';
import { cx } from '../lib/cx';
import { getDesktopBridge, pickNativeDirectory } from '../lib/desktop';

type Step = 1 | 2 | 3;
type PresetTone = 'ocean' | 'green' | 'amber' | 'indigo' | 'violet' | 'cyan' | 'slate';

interface PresetMeta {
  blurb: string;
  mono: string;
  tone: PresetTone;
}

const STEPS: Array<{ id: Step; label: string }> = [
  { id: 1, label: '欢迎' },
  { id: 2, label: '连接模型' },
  { id: 3, label: '选择工作区' },
];

/** 推荐供应商及顺序；按预设实际 id（含别名）解析，缺失的自动跳过 */
const RECOMMENDED_ORDER: Array<{ key: string; ids: string[] }> = [
  { key: 'deepseek', ids: ['deepseek'] },
  { key: 'openai', ids: ['openai'] },
  { key: 'anthropic', ids: ['anthropic'] },
  { key: 'google', ids: ['google', 'gemini'] },
  { key: 'openrouter', ids: ['openrouter'] },
  { key: 'ollama', ids: ['ollama'] },
  { key: 'openai-compatible', ids: ['openai-compatible', 'openai_compatible', 'custom'] },
];

const PRESET_META: Record<string, PresetMeta> = {
  deepseek: { blurb: 'DeepSeek 官方 API，中文与推理能力均衡', mono: 'DS', tone: 'ocean' },
  openai: { blurb: 'OpenAI 官方 API，GPT 系列模型', mono: 'OA', tone: 'green' },
  anthropic: { blurb: 'Claude 系列，擅长长文理解与编码', mono: 'AN', tone: 'amber' },
  google: { blurb: 'Google Gemini 官方 API', mono: 'G', tone: 'indigo' },
  openrouter: { blurb: '一个 Key 调用多家厂商的聚合路由', mono: 'OR', tone: 'violet' },
  ollama: { blurb: '在本机运行开源模型，无需 API Key', mono: 'OL', tone: 'cyan' },
  'openai-compatible': { blurb: '任意 OpenAI 兼容端点，自填地址与模型', mono: '<>', tone: 'slate' },
};

const FALLBACK_TONES: PresetTone[] = ['ocean', 'green', 'amber', 'indigo', 'violet', 'cyan', 'slate'];

/** 把预设别名归一到推荐列表里的规范 key（例如 gemini → google） */
function canonicalKey(preset: ProviderPreset): string {
  if (preset.id === 'gemini') return 'google';
  if (preset.id === 'custom' || preset.id === 'openai_compatible') return 'openai-compatible';
  return preset.id;
}

function metaFor(preset: ProviderPreset, index = 0): PresetMeta {
  const known = PRESET_META[canonicalKey(preset)];
  if (known) return known;
  const letters = preset.label.replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase();
  const firstNote = preset.notes?.split(/[；。]/).map((s) => s.trim()).find(Boolean);
  return {
    blurb: firstNote || '自定义模型供应商',
    mono: letters || 'AI',
    tone: FALLBACK_TONES[index % FALLBACK_TONES.length],
  };
}

/** 自定义 / 无预设模型的供应商需要手动填写地址与模型 ID */
function isManualPreset(preset: ProviderPreset): boolean {
  return canonicalKey(preset) === 'openai-compatible' || preset.models.length === 0;
}

function pickRecommended(catalog: ProviderCatalogView | null): ProviderPreset[] {
  if (!catalog) return [];
  const picked: ProviderPreset[] = [];
  for (const entry of RECOMMENDED_ORDER) {
    for (const id of entry.ids) {
      const found = catalog.presets.find((p) => p.id === id);
      if (found && !picked.includes(found)) {
        picked.push(found);
        break;
      }
    }
  }
  return picked.length > 0 ? picked : catalog.presets.slice(0, 7);
}

/** 取路径最后一段作为工作区名称；根目录回退为“工作区” */
function folderName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) return '工作区';
  return last;
}

/** 路径比较归一：统一分隔符、去尾斜杠；Windows 盘符路径忽略大小写 */
function normalizePath(path: string): string {
  let s = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s)) s = s.toLowerCase();
  return s;
}

function findWorkspaceByPath(list: Workspace[], path: string): Workspace | null {
  const target = normalizePath(path);
  return list.find((w) => normalizePath(w.path) === target) ?? null;
}

interface FormErrors {
  baseUrl?: string;
  model?: string;
}

export interface OnboardingProps {
  initialSetup: SetupState | null;
  /**
   * 引导关闭：`startNewChat` 为 true 时由 App 写入 `starup.pendingNewChat` 并进入对话页，
   * 让对话页自动打开“新建对话”弹窗；稍后设置时为 false。
   */
  onComplete: (startNewChat: boolean) => void;
}

/** 桌面端启动时探测 /api/setup 的过渡画面，避免主界面闪现后再切到引导 */
export function DesktopBootSplash() {
  return (
    <div className="onboarding is-boot" role="status" aria-live="polite">
      <div className="ob-boot">
        <span className="ob-brand-mark is-lg" aria-hidden="true">
          <Sparkles size={22} strokeWidth={2.2} />
        </span>
        <span className="ob-boot-name">StarUp</span>
        <span className="ob-boot-hint">
          <Loader2 size={13} className="spin" aria-hidden="true" />
          正在准备桌面工作台…
        </span>
      </div>
    </div>
  );
}

/**
 * 桌面端首次启动引导：欢迎 → 连接模型 → 选择工作区。
 * 全屏固定展示，跟随应用主题变量；完成或跳过都会调用 POST /api/setup/complete。
 */
export function Onboarding({ initialSetup, onComplete }: OnboardingProps) {
  const toast = useToast();
  const bridge = getDesktopBridge();
  const version = bridge?.version ?? '';

  const [step, setStep] = useState<Step>(1);
  const [finishing, setFinishing] = useState<'finish' | 'skip' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  // ---------- 模型 ----------
  const [catalog, setCatalog] = useState<ProviderCatalogView | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [presetId, setPresetId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [manualModel, setManualModel] = useState('');
  const [formErrors, setFormErrors] = useState<FormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ id: string; label: string; model: string } | null>(null);
  /** 已创建但尚未成功激活的配置：激活失败后重试不重复创建 */
  const createdIdRef = useRef<string | null>(null);
  const createdLabelRef = useRef('');

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await api.getProviderCatalog();
      setCatalog(res);
    } catch (e) {
      setCatalogError(errMsg(e, '加载模型供应商列表失败'));
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const recommended = useMemo(() => pickRecommended(catalog), [catalog]);
  const preset = useMemo(() => recommended.find((p) => p.id === presetId) ?? null, [recommended, presetId]);
  const presetIndex = preset ? recommended.indexOf(preset) : 0;
  const meta = preset ? metaFor(preset, presetIndex) : null;
  const manual = preset ? isManualPreset(preset) : false;
  const showKeyField = !!preset && (manual || preset.requiresApiKey);
  const hasExistingProvider = initialSetup?.hasProvider === true;

  // 目录到达后默认选中 DeepSeek（不存在则取推荐列表第一个）
  useEffect(() => {
    if (!catalog || recommended.length === 0) return;
    if (presetId && recommended.some((p) => p.id === presetId)) return;
    const first = recommended.find((p) => p.id === 'deepseek') ?? recommended[0];
    setPresetId(first.id);
    setBaseUrlDraft(first.baseUrl ?? '');
    setSelectedModel(first.models[0]?.id ?? '');
  }, [catalog, recommended, presetId]);

  const clearCreated = useCallback(() => {
    createdIdRef.current = null;
    createdLabelRef.current = '';
  }, []);

  const selectPreset = (next: ProviderPreset) => {
    if (saving || finishing || next.id === presetId) return;
    setPresetId(next.id);
    setBaseUrlDraft(next.baseUrl ?? '');
    setSelectedModel(next.models[0]?.id ?? '');
    setManualModel('');
    setApiKey('');
    setShowKey(false);
    setFormErrors({});
    setSubmitError(null);
    clearCreated();
  };

  // ---------- 工作区 ----------
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selectedWsId, setSelectedWsId] = useState('');
  const [wsLoading, setWsLoading] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsNotice, setWsNotice] = useState<string | null>(null);
  const [wsBusy, setWsBusy] = useState<'pick' | 'create' | null>(null);
  const wsReqRef = useRef(0);

  const loadWorkspaces = useCallback(async () => {
    const reqId = ++wsReqRef.current;
    setWsLoading(true);
    setWsError(null);
    try {
      const res = await api.getWorkspaces();
      if (reqId !== wsReqRef.current) return;
      setWorkspaces(res.workspaces);
      setSelectedWsId((prev) => {
        if (prev && res.workspaces.some((w) => w.id === prev)) return prev;
        return (res.workspaces.find((w) => w.isDefault) ?? res.workspaces[0])?.id ?? '';
      });
    } catch (e) {
      if (reqId === wsReqRef.current) setWsError(errMsg(e, '加载工作区列表失败'));
    } finally {
      if (reqId === wsReqRef.current) setWsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (step === 3) void loadWorkspaces();
  }, [step, loadWorkspaces]);

  const selectedWs = workspaces.find((w) => w.id === selectedWsId) ?? null;

  // 切换步骤后将焦点移到标题，便于键盘与读屏用户感知当前步骤
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);

  const goTo = useCallback((next: Step) => {
    setActionError(null);
    setStep(next);
  }, []);

  /**
   * 完成引导并把引导里选中的工作区设为默认工作区（之后新建对话会优先选中它）。
   * 用户没有换掉默认工作区（或选择已失效）时不传参，保持系统现有默认不变。
   */
  const completeSetup = useCallback(async () => {
    const chosen = workspaces.find((w) => w.id === selectedWsId) ?? null;
    await api.completeSetup(chosen && !chosen.isDefault ? { workspaceId: chosen.id } : undefined);
  }, [workspaces, selectedWsId]);

  const handleSkip = async () => {
    if (finishing || saving || wsBusy) return;
    setFinishing('skip');
    setActionError(null);
    try {
      await completeSetup();
      onComplete(false);
    } catch (e) {
      const message = errMsg(e, '暂时无法跳过引导，请检查后端服务后重试');
      setActionError(message);
      toast.error(message);
      setFinishing(null);
    }
  };

  const handleFinish = async () => {
    if (finishing || saving || wsBusy) return;
    setFinishing('finish');
    setActionError(null);
    try {
      await completeSetup();
      onComplete(true);
    } catch (e) {
      const message = errMsg(e, '完成设置失败，请重试');
      setActionError(message);
      toast.error(message);
      setFinishing(null);
    }
  };

  const handleSaveProvider = async () => {
    if (!preset || saving || finishing) return;
    const errors: FormErrors = {};
    let baseUrl: string;
    let models: ModelRef[];
    let chosenModel: string;

    if (manual) {
      baseUrl = baseUrlDraft.trim();
      const customIds = Array.from(
        new Set(
          manualModel
            .split(/[\n,，]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      );
      if (!baseUrl) errors.baseUrl = '请填写接口地址，例如 https://api.example.com/v1';
      else if (!/^https?:\/\/\S+$/i.test(baseUrl)) errors.baseUrl = '接口地址需以 http:// 或 https:// 开头';
      if (customIds.length === 0) errors.model = '请填写模型 ID，例如 deepseek-chat 或本地模型名';
      models = customIds.map((id) => ({ id, name: id }));
      chosenModel = customIds[0] ?? '';
    } else {
      baseUrl = (preset.baseUrl ?? '').trim();
      models = preset.models.map((m) => ({ ...m }));
      chosenModel = models.some((m) => m.id === selectedModel) ? selectedModel : models[0]?.id ?? '';
      if (!baseUrl) errors.baseUrl = '该预设缺少接口地址，请改选其他预设';
      if (!chosenModel) errors.model = '该预设没有可选模型，请改选其他预设';
    }

    if (errors.baseUrl || errors.model) {
      setFormErrors(errors);
      setSubmitError(null);
      return;
    }

    setFormErrors({});
    setSubmitError(null);
    setSaving(true);
    try {
      let createdId = createdIdRef.current;
      if (!createdId) {
        const payload: ProviderPayload = {
          name: preset.label,
          provider: preset.id,
          protocol: preset.protocol,
          baseUrl,
          models,
          defaultModel: chosenModel,
          modelsSource: 'preset',
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        };
        const res = await api.createProvider(payload);
        createdId = res.provider.id;
        createdIdRef.current = createdId;
        createdLabelRef.current = res.provider.name || preset.label;
      }
      await api.activateProvider(createdId, chosenModel);
      const savedLabel = createdLabelRef.current || preset.label;
      setSaved({ id: createdId, label: savedLabel, model: chosenModel });
      // 保存成功后不再在内存中保留明文密钥
      setApiKey('');
      setShowKey(false);
      clearCreated();
      toast.success(`已保存「${savedLabel}」，并设为全局默认模型`);
      setSaving(false);
      goTo(3);
    } catch (e) {
      const raw = errMsg(e, '保存模型配置失败');
      const message = createdIdRef.current
        ? `模型配置已保存，但设为全局默认失败：${raw}。请重试，或稍后在「设置 → 模型与 Agent → 模型」手动设为默认。`
        : raw;
      setSubmitError(message);
      toast.error(message);
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleSaveProvider();
  };

  const handlePickDirectory = async () => {
    if (wsBusy || saving || finishing) return;
    setWsError(null);
    setWsNotice(null);
    setWsBusy('pick');
    let picked: string | null;
    try {
      picked = await pickNativeDirectory({ title: '选择工作区文件夹' });
    } catch (e) {
      const message = errMsg(e, '打开文件夹选择器失败');
      setWsError(message);
      toast.error(message);
      setWsBusy(null);
      return;
    }
    if (!picked) {
      setWsBusy(null);
      return;
    }
    setWsBusy('create');
    try {
      const res = await api.createWorkspace({ path: picked, name: folderName(picked) });
      setWorkspaces((prev) => [...prev.filter((w) => w.id !== res.workspace.id), res.workspace]);
      setSelectedWsId(res.workspace.id);
      const message = `已添加并选中工作区「${res.workspace.name}」`;
      setWsNotice(message);
      toast.success(message);
    } catch (e) {
      // 路径可能已存在：刷新列表后按路径匹配并选中已有工作区
      let existing = findWorkspaceByPath(workspaces, picked);
      if (!existing) {
        try {
          const res = await api.getWorkspaces();
          setWorkspaces(res.workspaces);
          existing = findWorkspaceByPath(res.workspaces, picked);
        } catch {
          /* 刷新失败时沿用原始错误提示 */
        }
      }
      if (existing) {
        setSelectedWsId(existing.id);
        const message = `该文件夹已存在，已为你选中工作区「${existing.name}」`;
        setWsNotice(message);
        toast.info(message);
      } else {
        const message = errMsg(e, '添加工作区失败');
        setWsError(message);
        toast.error(message);
      }
    } finally {
      setWsBusy(null);
    }
  };

  const locked = saving || finishing !== null || wsBusy !== null;
  const progressPct = (step / STEPS.length) * 100;

  let footNote: string;
  if (step === 1) footNote = '约 1 分钟即可完成 · 所有配置只保存在本机';
  else if (step === 2) footNote = 'API Key 仅提交给本机后端，不会写入浏览器存储';
          else if (!saved && !hasExistingProvider) footNote = '你还没有连接模型，稍后可在「设置 → 模型与 Agent → 模型」配置';
  else footNote = '稍后可在对话页随时切换或添加工作区';

  return (
    <div className="onboarding">
      <div className="ob-card" role="dialog" aria-modal="true" aria-labelledby="ob-title">
        <header className="ob-head">
          <div className="ob-brand">
            <span className="ob-brand-mark" aria-hidden="true">
              <Sparkles size={14} strokeWidth={2.3} />
            </span>
            <span className="ob-brand-name">StarUp</span>
            <span className="ob-brand-tag">桌面版</span>
          </div>

          <ol className="ob-steps" aria-label="设置进度">
            {STEPS.map((s) => {
              const state = step === s.id ? 'current' : step > s.id ? 'done' : 'todo';
              const canJump = s.id < step && !locked;
              return (
                <li key={s.id} className={`ob-step is-${state}`}>
                  <button
                    type="button"
                    className="ob-step-btn"
                    disabled={!canJump}
                    aria-current={state === 'current' ? 'step' : undefined}
                    onClick={() => canJump && goTo(s.id)}
                    title={canJump ? `返回「${s.label}」` : undefined}
                  >
                    <span className="ob-step-dot" aria-hidden="true">
                      {state === 'done' ? <Check size={12} strokeWidth={3} /> : s.id}
                    </span>
                    <span className="ob-step-label">{s.label}</span>
                  </button>
                </li>
              );
            })}
          </ol>

          <div className="ob-head-end">
            {step > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                className="ob-skip"
                loading={finishing === 'skip'}
                disabled={locked && finishing !== 'skip'}
                onClick={() => void handleSkip()}
              >
                {finishing === 'skip' ? '正在跳过…' : '稍后设置'}
              </Button>
            ) : version ? (
              <span className="ob-version mono">v{version}</span>
            ) : null}
          </div>
        </header>

        <div
          className="ob-track"
          role="progressbar"
          aria-label="设置进度"
          aria-valuemin={1}
          aria-valuemax={STEPS.length}
          aria-valuenow={step}
          aria-valuetext={`第 ${step} 步，共 ${STEPS.length} 步：${STEPS[step - 1].label}`}
        >
          <span className="ob-track-fill" style={{ width: `${progressPct}%` }} />
        </div>

        {step === 1 && (
          <div className="ob-body is-welcome" key="ob-welcome">
            <div className="ob-welcome">
              <div className="ob-emblem" aria-hidden="true">
                <span className="ob-emblem-core">S</span>
              </div>
              <p className="ob-eyebrow">
                <Sparkles size={12} aria-hidden="true" /> StarUp 桌面版{version ? ` · v${version}` : ''}
              </p>
              <h1 className="ob-title is-hero" id="ob-title" ref={headingRef} tabIndex={-1}>
                欢迎使用 StarUp
              </h1>
              <p className="ob-sub is-center">
                把需求直接交给总控助手，你只需确认计划、验收结果。花一分钟连接模型并选定工作区，就可以开始了。
              </p>

              <ul className="ob-values">
                <li className="ob-value">
                  <span className="ob-value-icon is-accent" aria-hidden="true">
                    <ShieldCheck size={18} />
                  </span>
                  <h2>本机运行，数据不出电脑</h2>
                  <p>对话、代码与配置都保存在这台电脑上，不经过第三方服务器。</p>
                </li>
                <li className="ob-value">
                  <span className="ob-value-icon is-purple" aria-hidden="true">
                    <ListChecks size={18} />
                  </span>
                  <h2>提需求，确认计划，验收结果</h2>
                  <p>把想法告诉总控助手，需要时它会在任务中自动安排专家，关键计划与动作先由你确认，结果由你验收。</p>
                </li>
                <li className="ob-value">
                  <span className="ob-value-icon is-star" aria-hidden="true">
                    <MoonStar size={18} />
                  </span>
                  <h2>夜航与定时任务后台自动干</h2>
                  <p>到点自动开工或巡检，第二天早上直接看结果与待办。</p>
                </li>
              </ul>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="ob-body" key="ob-provider">
            <div className="ob-heading">
              <p className="ob-eyebrow">第 2 步 / 共 3 步</p>
              <h1 className="ob-title" id="ob-title" ref={headingRef} tabIndex={-1}>
                连接 AI 模型
              </h1>
              <p className="ob-sub">
                选择一家模型供应商。暂时没有 API Key 也可以先保存，稍后在「设置 → 模型与 Agent → 模型」补填并测试连接。
              </p>
            </div>

            {hasExistingProvider && !saved && (
              <div className="ob-banner is-success" role="status">
                <span className="ob-banner-icon" aria-hidden="true">
                  <CheckCircle2 size={16} />
                </span>
                <div className="ob-banner-text">
                  <strong>检测到已有模型配置</strong>
                  <span>可以直接沿用现有配置，稍后也能在「设置 → 模型与 Agent → 模型」增删或切换全局默认。</span>
                </div>
                <Button variant="secondary" size="sm" onClick={() => goTo(3)} disabled={locked}>
                  使用已有配置
                </Button>
              </div>
            )}

            {saved && (
              <div className="ob-banner is-success" role="status">
                <span className="ob-banner-icon" aria-hidden="true">
                  <CheckCircle2 size={16} />
                </span>
                <div className="ob-banner-text">
                  <strong>已保存「{saved.label}」并设为全局默认</strong>
                  <span>
                    默认模型 <code className="mono">{saved.model}</code>
                    。你可以在下方继续更换供应商，或直接进入下一步。
                  </span>
                </div>
                <Button variant="secondary" size="sm" icon={<ArrowRight size={13} />} onClick={() => goTo(3)} disabled={locked}>
                  下一步
                </Button>
              </div>
            )}

            {catalogLoading && !catalog && (
              <div className="ob-catalog-loading" role="status" aria-live="polite">
                <div className="ob-catalog-loading-head">
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                  正在加载模型供应商…
                </div>
                <div className="ob-presets" aria-hidden="true">
                  {[0, 1, 2, 3].map((i) => (
                    <span key={i} className="ob-preset-skeleton" />
                  ))}
                </div>
              </div>
            )}

            {catalogError && !catalog && (
              <div className="ob-error-card" role="alert">
                <span className="ob-error-card-icon" aria-hidden="true">
                  <AlertCircle size={17} />
                </span>
                <div className="ob-error-card-text">
                  <strong>无法加载模型供应商目录</strong>
                  <span>{catalogError}</span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw size={13} />}
                  loading={catalogLoading}
                  onClick={() => void loadCatalog()}
                >
                  重试
                </Button>
              </div>
            )}

            {catalog && recommended.length === 0 && (
              <div className="ob-error-card" role="alert">
                <span className="ob-error-card-icon" aria-hidden="true">
                  <AlertCircle size={17} />
                </span>
                <div className="ob-error-card-text">
                  <strong>暂无可用的推荐供应商</strong>
                  <span>可以先跳过这一步，稍后在「设置 → 模型与 Agent → 模型」手动添加配置。</span>
                </div>
              </div>
            )}

            {recommended.length > 0 && (
              <div className="ob-presets" role="group" aria-label="选择模型供应商">
                {recommended.map((item, index) => {
                  const itemMeta = metaFor(item, index);
                  const active = item.id === presetId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={cx('ob-preset', active && 'is-selected')}
                      aria-pressed={active}
                      onClick={() => selectPreset(item)}
                      disabled={locked}
                    >
                      <span className={cx('ob-preset-badge', `is-${itemMeta.tone}`)} aria-hidden="true">
                        {itemMeta.mono}
                      </span>
                      <span className="ob-preset-text">
                        <span className="ob-preset-name">{item.label}</span>
                        <span className="ob-preset-desc" title={itemMeta.blurb}>
                          {itemMeta.blurb}
                        </span>
                      </span>
                      <span className="ob-preset-check" aria-hidden="true">
                        {active && <Check size={12} strokeWidth={3} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {preset && meta && (
              <form className="ob-form" id="ob-provider-form" onSubmit={handleSubmit} noValidate>
                <div className="ob-form-head">
                  <span className={cx('ob-preset-badge is-sm', `is-${meta.tone}`)} aria-hidden="true">
                    {meta.mono}
                  </span>
                  <div className="ob-form-title">
                    <strong>{preset.label}</strong>
                    <span className="mono">
                      {manual ? 'OpenAI 兼容协议 · 自定义端点' : `${preset.protocol} · ${preset.baseUrl}`}
                    </span>
                  </div>
                </div>

                {manual ? (
                  <>
                    <div className="ob-form-row is-single">
                      <div className="ob-field">
                        <label className="field-label" htmlFor="ob-base-url">
                          接口地址<span className="field-req">*</span>
                        </label>
                        <Input
                          id="ob-base-url"
                          mono
                          value={baseUrlDraft}
                          onChange={(e) => {
                            setBaseUrlDraft(e.target.value);
                            if (formErrors.baseUrl) setFormErrors((prev) => ({ ...prev, baseUrl: undefined }));
                            clearCreated();
                          }}
                          placeholder="https://api.example.com/v1"
                          invalid={!!formErrors.baseUrl}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={saving}
                          aria-describedby="ob-base-url-msg"
                        />
                        <FieldMessage id="ob-base-url-msg" error={formErrors.baseUrl} hint="完整的 Base URL，例如 https://api.example.com/v1" />
                      </div>
                    </div>
                    <div className="ob-form-row">
                      <div className="ob-field">
                        <label className="field-label" htmlFor="ob-model-id">
                          模型 ID<span className="field-req">*</span>
                        </label>
                        <Input
                          id="ob-model-id"
                          mono
                          value={manualModel}
                          onChange={(e) => {
                            setManualModel(e.target.value);
                            if (formErrors.model) setFormErrors((prev) => ({ ...prev, model: undefined }));
                            clearCreated();
                          }}
                          placeholder="例如 deepseek-chat"
                          invalid={!!formErrors.model}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={saving}
                          aria-describedby="ob-model-id-msg"
                        />
                        <FieldMessage id="ob-model-id-msg" error={formErrors.model} hint="多个模型用逗号分隔，第一个作为默认模型" />
                      </div>
                      <div className="ob-field">
                        <label className="field-label" htmlFor="ob-api-key">
                          API Key<span className="ob-optional">可选</span>
                        </label>
                        <KeyInput
                          id="ob-api-key"
                          value={apiKey}
                          visible={showKey}
                          onToggle={() => setShowKey((v) => !v)}
                          onChange={(value) => {
                            setApiKey(value);
                            clearCreated();
                          }}
                          placeholder="需要鉴权时填写"
                          disabled={saving}
                          describedBy="ob-api-key-msg"
                        />
                        <FieldMessage id="ob-api-key-msg" hint="仅保存在本机，不会写入浏览器存储" />
                      </div>
                    </div>
                  </>
                ) : (
                  <div className={cx('ob-form-row', !showKeyField && 'is-single')}>
                    {showKeyField && (
                      <div className="ob-field">
                        <label className="field-label" htmlFor="ob-api-key">
                          API Key
                        </label>
                        <KeyInput
                          id="ob-api-key"
                          value={apiKey}
                          visible={showKey}
                          onToggle={() => setShowKey((v) => !v)}
                          onChange={(value) => {
                            setApiKey(value);
                            clearCreated();
                          }}
                          placeholder="sk-…（可先留空）"
                          disabled={saving}
                          describedBy="ob-api-key-msg"
                        />
                        <FieldMessage id="ob-api-key-msg" hint="可先留空保存，稍后在「设置 → 模型与 Agent → 模型」补填并测试。" />
                      </div>
                    )}
                    <div className="ob-field">
                      <label className="field-label" htmlFor="ob-model">
                        默认模型
                      </label>
                      <Select
                        id="ob-model"
                        value={selectedModel}
                        onChange={(e) => {
                          setSelectedModel(e.target.value);
                          clearCreated();
                        }}
                        invalid={!!formErrors.model}
                        disabled={saving}
                        aria-describedby="ob-model-msg"
                      >
                        {preset.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name ? `${m.name}（${m.id}）` : m.id}
                          </option>
                        ))}
                      </Select>
                      <FieldMessage
                        id="ob-model-msg"
                        error={formErrors.model}
                        hint={
                          showKeyField
                            ? '创建后可在「设置 → 模型与 Agent → 模型」随时切换或同步最新模型。'
                            : '无需 API Key；请先确认本机的 Ollama 服务已启动。'
                        }
                      />
                    </div>
                  </div>
                )}

                {submitError && (
                  <div className="inline-error ob-submit-error" role="alert">
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>{submitError}</span>
                  </div>
                )}
              </form>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="ob-body" key="ob-workspace">
            <div className="ob-heading">
              <p className="ob-eyebrow">第 3 步 / 共 3 步</p>
              <h1 className="ob-title" id="ob-title" ref={headingRef} tabIndex={-1}>
                选择工作区
              </h1>
              <p className="ob-sub">
                工作区是总控助手读写代码与文件的目录。已经为你准备了默认工作区，也可以换成自己的项目文件夹。
              </p>
            </div>

            {wsLoading && workspaces.length === 0 ? (
              <div className="ob-ws-loading" role="status" aria-live="polite">
                <Loader2 size={15} className="spin" aria-hidden="true" /> 正在读取工作区…
              </div>
            ) : wsError && workspaces.length === 0 ? (
              <div className="ob-error-card" role="alert">
                <span className="ob-error-card-icon" aria-hidden="true">
                  <AlertCircle size={17} />
                </span>
                <div className="ob-error-card-text">
                  <strong>无法加载工作区列表</strong>
                  <span>{wsError}</span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw size={13} />}
                  loading={wsLoading}
                  onClick={() => void loadWorkspaces()}
                >
                  重试
                </Button>
              </div>
            ) : workspaces.length === 0 ? (
              <div className="ob-empty-ws">
                <span className="ob-empty-ws-icon" aria-hidden="true">
                  <FolderOpen size={18} />
                </span>
                <div>
                  <strong>还没有工作区</strong>
                  <p>点击下方按钮选择一个项目文件夹；完成设置时系统也会自动准备默认工作区。</p>
                </div>
              </div>
            ) : (
              <div className="ob-ws-list" role="group" aria-label="选择工作区">
                {workspaces.map((w) => {
                  const active = w.id === selectedWsId;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      className={cx('ob-ws', active && 'is-selected')}
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedWsId(w.id);
                        setWsNotice(null);
                      }}
                      disabled={locked}
                    >
                      <span className="ob-ws-icon" aria-hidden="true">
                        <FolderOpen size={17} />
                      </span>
                      <span className="ob-ws-main">
                        <span className="ob-ws-title-row">
                          <span className="ob-ws-name">{w.name}</span>
                          {w.isDefault && <Badge variant="outline">默认工作区</Badge>}
                          {active && (
                            <Badge variant="accent" dot>
                              当前使用
                            </Badge>
                          )}
                        </span>
                        <span className="ob-ws-path mono" title={w.path}>
                          {w.path}
                        </span>
                      </span>
                      <span className="ob-ws-check" aria-hidden="true">
                        {active && <Check size={13} strokeWidth={3} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="ob-ws-tools">
              <Button
                variant="secondary"
                icon={<FolderOpen size={15} />}
                loading={wsBusy === 'pick' || wsBusy === 'create'}
                disabled={saving || finishing !== null || wsBusy !== null}
                onClick={() => void handlePickDirectory()}
              >
                {wsBusy === 'pick' ? '正在打开文件夹选择器…' : wsBusy === 'create' ? '正在添加工作区…' : '选择其他文件夹…'}
              </Button>
              <span className="ob-ws-tools-hint">路径已存在时，会直接为你选中那个已有工作区。</span>
            </div>

            {wsNotice && (
              <div className="ob-banner is-info" role="status">
                <span className="ob-banner-icon" aria-hidden="true">
                  <Info size={16} />
                </span>
                <div className="ob-banner-text">
                  <span>{wsNotice}</span>
                </div>
              </div>
            )}

            {wsError && workspaces.length > 0 && (
              <div className="inline-error ob-ws-error" role="alert">
                <AlertCircle size={14} aria-hidden="true" />
                <span>{wsError}</span>
              </div>
            )}

            {selectedWs && (
              <div className="ob-ws-current" role="status" aria-live="polite">
                <span className="ob-ws-current-icon" aria-hidden="true">
                  <CheckCircle2 size={16} />
                </span>
                <div className="ob-ws-current-text">
                  <span className="ob-ws-current-label">当前选中的工作区</span>
                  <span className="ob-ws-current-name">
                    {selectedWs.name}
                    {selectedWs.isDefault ? ' · 默认工作区' : ''}
                    <code className="mono">{selectedWs.path}</code>
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {actionError && (
          <div className="ob-action-error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}

        <footer className="ob-foot">
          <div className="ob-foot-left">
            {step > 1 ? (
              <Button
                variant="ghost"
                icon={<ArrowLeft size={14} />}
                disabled={locked}
                onClick={() => goTo((step - 1) as Step)}
              >
                上一步
              </Button>
            ) : null}
            <span className="ob-foot-note">{footNote}</span>
          </div>

          <div className="ob-foot-right">
            {step === 1 && (
              <>
                <Button variant="ghost" className="ob-later" loading={finishing === 'skip'} disabled={locked && finishing !== 'skip'} onClick={() => void handleSkip()}>
                  {finishing === 'skip' ? '正在跳过…' : '先逛逛，稍后设置'}
                </Button>
                <Button variant="primary" className="ob-cta" icon={<ArrowRight size={15} />} disabled={locked} onClick={() => goTo(2)}>
                  开始设置
                </Button>
              </>
            )}

            {step === 2 && (
              <>
                <Button variant="ghost" disabled={locked || !catalog} onClick={() => goTo(3)}>
                  暂不配置模型
                </Button>
                <Button
                  variant="primary"
                  className="ob-cta"
                  type="submit"
                  form="ob-provider-form"
                  icon={<ArrowRight size={15} />}
                  loading={saving}
                  disabled={locked || !preset || !catalog}
                >
                  {saving ? '正在保存…' : '保存并继续'}
                </Button>
              </>
            )}

            {step === 3 && (
              <Button
                variant="primary"
                className="ob-cta"
                icon={<Sparkles size={15} />}
                loading={finishing === 'finish'}
                disabled={locked}
                onClick={() => void handleFinish()}
              >
                {finishing === 'finish' ? '正在进入…' : '开始使用 StarUp'}
              </Button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

/** 字段底部的错误 / 提示文案（错误优先），带固定 id 供 aria-describedby 引用 */
function FieldMessage({ id, error, hint }: { id: string; error?: string | null; hint?: ReactNode }) {
  if (error) {
    return (
      <div className="field-error ob-field-msg" id={id} role="alert">
        {error}
      </div>
    );
  }
  if (hint) {
    return (
      <div className="field-hint ob-field-msg" id={id}>
        {hint}
      </div>
    );
  }
  return null;
}

interface KeyInputProps {
  id: string;
  value: string;
  visible: boolean;
  onToggle: () => void;
  onChange: (value: string) => void;
  placeholder: string;
  disabled?: boolean;
  describedBy?: string;
}

/** API Key 密码输入：默认掩码，可临时切换明文；绝不做任何持久化 */
function KeyInput({ id, value, visible, onToggle, onChange, placeholder, disabled, describedBy }: KeyInputProps) {
  return (
    <div className="ob-key-wrap">
      <Input
        id={id}
        className="ob-key-input"
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        disabled={disabled}
        aria-describedby={describedBy}
      />
      <button
        type="button"
        className="ob-key-toggle"
        aria-label={visible ? '隐藏 API Key' : '显示 API Key'}
        title={visible ? '隐藏 API Key' : '显示 API Key'}
        aria-pressed={visible}
        onClick={onToggle}
        disabled={disabled}
      >
        {visible ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
      </button>
    </div>
  );
}
