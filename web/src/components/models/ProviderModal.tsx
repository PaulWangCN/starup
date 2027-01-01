import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, Eye, EyeOff, Plus, RefreshCw, Search, Star, X } from 'lucide-react';
import { api, errMsg, type ProviderPayload } from '../../api';
import type {
  ModelsSource,
  ModelRef,
  ProviderCatalogView,
  ProviderConfig,
  ProviderPreset,
  ProviderProtocol,
} from '../../types';
import { formatSyncTime, providerLabel } from '../../lib/format';
import {
  formatContextWindow,
  formatPriceUsd,
  pricingSourceLabel,
  windowSourceLabel,
} from '../../lib/modelCatalog';
import type { ModelCatalog } from '../../hooks/useModelCatalog';
import { useToast } from '../ToastProvider';
import { Badge, Button, Field, IconButton, Input, Modal, Select } from '../ui';

type ModelDraft = ModelRef;
const MODELS_STALE_MS = 24 * 60 * 60 * 1000;

interface SyncInput {
  kind: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  name: string;
  providerId?: string;
  requiresApiKey: boolean;
}

function syncKeyOf(kind: string, protocol: string, baseUrl: string, apiKey: string, providerId?: string): string {
  return [kind, protocol, baseUrl.trim(), apiKey.trim(), providerId ?? ''].join('|');
}

function deriveModelsSource(models: ModelDraft[], fallback: ModelsSource): ModelsSource {
  if (models.some((m) => m.source === 'vendor-api')) return 'vendor-api';
  if (models.some((m) => m.source === 'preset')) return 'preset';
  if (models.length > 0) return 'manual';
  return fallback;
}

export interface ProviderModalProps {
  open: boolean;
  /** null 表示新建 */
  provider: ProviderConfig | null;
  /** 内置模型目录（由页面按需异步加载后传入，用于解析上下文窗口与参考价格） */
  modelCatalog: ModelCatalog;
  onClose: () => void;
  /** apiKeyEntered 仅新建时非空；页面现在会自行同步过期目录，此参数保留兼容 */
  onSaved: (provider: ProviderConfig, created: boolean, apiKeyEntered: string) => void;
}

export function ProviderModal({ open, provider, modelCatalog, onClose, onSaved }: ProviderModalProps) {
  const toast = useToast();
  const isEdit = !!provider;

  const [catalog, setCatalog] = useState<ProviderCatalogView | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('all');
  const [presetQuery, setPresetQuery] = useState('');

  const [name, setName] = useState('');
  const [kind, setKind] = useState<string>('deepseek');
  const [protocol, setProtocol] = useState<ProviderProtocol>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelDraft[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [modelsSource, setModelsSource] = useState<ModelsSource>('unknown');
  const [modelsFetchedAt, setModelsFetchedAt] = useState<number | null>(null);
  const [newModelId, setNewModelId] = useState('');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [nameError, setNameError] = useState<string | undefined>();
  const [urlError, setUrlError] = useState<string | undefined>();
  const [tempError, setTempError] = useState<string | undefined>();
  const [maxError, setMaxError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);
  const syncSeqRef = useRef(0);
  const skipAutoSyncKeyRef = useRef<string | null>(null);
  const modelsRef = useRef<ModelDraft[]>([]);
  modelsRef.current = models;

  const presets = catalog?.presets ?? [];
  const preset: ProviderPreset | undefined = useMemo(
    () => presets.find((p) => p.id === kind),
    [presets, kind],
  );
  const requiresKey = preset ? preset.requiresApiKey : (provider?.requiresApiKey ?? !['ollama', 'lmstudio', 'vllm', 'llamacpp', 'localai'].includes(kind));
  const categories = catalog?.categories ?? [];
  const protocols = catalog?.protocols ?? [];

  // 打开时初始化并加载模型目录
  useEffect(() => {
    if (!open) return;
    syncSeqRef.current += 1;
    if (provider) {
      setName(provider.name);
      setKind(provider.provider);
      setProtocol(provider.protocol || 'openai');
      setBaseUrl(provider.baseUrl || '');
      setApiKey('');
      setShowKey(false);
      setModels(provider.models.map((m) => ({ ...m })));
      setDefaultModel(provider.defaultModel || '');
      setModelsSource(provider.modelsSource ?? deriveModelsSource(provider.models, 'unknown'));
      setModelsFetchedAt(provider.modelsFetchedAt ?? null);
      const freshVendor =
        provider.modelsSource === 'vendor-api' &&
        typeof provider.modelsFetchedAt === 'number' &&
        Date.now() - provider.modelsFetchedAt < MODELS_STALE_MS;
      skipAutoSyncKeyRef.current = freshVendor
        ? syncKeyOf(provider.provider, provider.protocol || 'openai', provider.baseUrl || '', '', provider.id)
        : null;
      setTemperature(
        provider.temperature === undefined || provider.temperature === null ? '' : String(provider.temperature),
      );
      setMaxTokens(provider.maxTokens === undefined || provider.maxTokens === null ? '' : String(provider.maxTokens));
      setCategory('all');
      setPresetQuery('');
      setAdvancedOpen(false);
    } else {
      setName('');
      setKind('deepseek');
      setProtocol('openai');
      setBaseUrl('');
      setApiKey('');
      setShowKey(false);
      setModels([]);
      setDefaultModel('');
      setModelsSource('unknown');
      setModelsFetchedAt(null);
      setTemperature('');
      setMaxTokens('');
      setAdvancedOpen(false);
      skipAutoSyncKeyRef.current = null;
      const first = catalog?.presets.find((p) => p.id === 'deepseek') ?? catalog?.presets[0];
      if (first) applyPreset(first, true);
    }
    setNewModelId('');
    setNameError(undefined);
    setUrlError(undefined);
    setTempError(undefined);
    setMaxError(undefined);
    setFormError(null);
    setRemoteError(null);
    setSaving(false);
    setFetching(false);
    setCatalogError(null);
    if (!catalog) {
      void api.getProviderCatalog()
        .then((res) => setCatalog(res))
        .catch((e) => setCatalogError(errMsg(e, '加载模型供应商目录失败')));
    }
  }, [open, provider]);

  // 新建时等目录加载完成后自动选中默认供应商
  useEffect(() => {
    if (!open || provider || !catalog) return;
    const first = catalog.presets.find((p) => p.id === 'deepseek') ?? catalog.presets[0];
    if (first && !name && !baseUrl) applyPreset(first, true);
  }, [open, provider, catalog]);

  function applyPreset(next: ProviderPreset, resetName: boolean) {
    setKind(next.id);
    setProtocol(next.protocol);
    setBaseUrl(next.baseUrl);
    setModels(next.models.map((m) => ({ ...m, source: 'preset' as const })));
    const first = next.models[0]?.id ?? '';
    setDefaultModel(first);
    setModelsSource('preset');
    setModelsFetchedAt(null);
    setRemoteError(null);
    skipAutoSyncKeyRef.current = null;
    if (resetName) setName(next.label);
    setUrlError(undefined);
  }

  const handlePresetChange = (nextId: string) => {
    const next = presets.find((p) => p.id === nextId);
    if (!next) {
      setKind(nextId);
      return;
    }
    applyPreset(next, !isEdit || !name.trim() || name === preset?.label);
  };

  const visiblePresets = useMemo(() => {
    const q = presetQuery.trim().toLowerCase();
    return presets.filter((p) => {
      if (category !== 'all' && p.category !== category) return false;
      if (!q) return true;
      return (
        p.id.toLowerCase().includes(q) ||
        p.label.toLowerCase().includes(q) ||
        providerLabel(p.id).toLowerCase().includes(q) ||
        p.models.some((m) => m.id.toLowerCase().includes(q))
      );
    });
  }, [presets, category, presetQuery]);

  const activePreset = preset ?? presets.find((p) => p.id === kind);
  const editingUnknown = isEdit && !activePreset;

  const addModel = () => {
    const id = newModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      toast.info(`模型「${id}」已在列表中`);
      return;
    }
    const next: ModelDraft[] = [...models, { id, source: 'manual' }];
    setModels(next);
    setModelsSource((prev) => deriveModelsSource(next, prev === 'unknown' ? 'manual' : prev));
    setNewModelId('');
    if (!defaultModel || !next.some((m) => m.id === defaultModel)) setDefaultModel(id);
  };

  const removeModel = (id: string) => {
    const next = models.filter((m) => m.id !== id);
    setModels(next);
    setModelsSource((prev) => deriveModelsSource(next, prev === 'unknown' ? 'manual' : prev));
    if (defaultModel === id || !next.some((m) => m.id === defaultModel)) {
      setDefaultModel(next[0]?.id ?? '');
    }
  };

  const defaultModelDraft = models.find((m) => m.id === defaultModel);
  const updateModelPrice = (field: 'inputPrice' | 'outputPrice' | 'cacheReadPrice' | 'cacheWritePrice', raw: string) => {
    if (!defaultModel) return;
    const value = raw.trim() === '' ? undefined : Number(raw);
    setModels((prev) => prev.map((m) => (m.id === defaultModel ? { ...m, [field]: value } : m)));
  };
  /** 图片（多模态）能力手动覆盖：auto=跟随厂商能力标签与内置目录，yes=支持，no=不支持。同步模型时保留。 */
  const setModelVision = (id: string, raw: string) => {
    const value = raw === 'yes' ? true : raw === 'no' ? false : undefined;
    setModels((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const next = { ...m };
        if (value === undefined) delete next.visionOverride;
        else next.visionOverride = value;
        return next;
      }),
    );
  };

  // 内置模型目录解析：用户显式值 > 目录（按 provider id / baseUrl 识别）> 启发式推断。
  const catalogQuery = {
    provider: kind,
    providerId: isEdit ? provider?.id ?? null : null,
    baseUrl: baseUrl.trim() || null,
  };
  const fallbackMaxOutputTokens =
    maxTokens.trim() !== '' && Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Number(maxTokens) : undefined;
  const priceNow = Date.now();
  const windowOf = (m: ModelDraft) => modelCatalog.resolveModelWindow(m.id, m, { ...catalogQuery, fallbackMaxOutputTokens });
  const pricingOf = (m: ModelDraft) => modelCatalog.resolveModelPricing(kind, m.id, m, priceNow, catalogQuery);

  /**
   * 直接向厂商 /models 拉取目录（不依赖先保存配置）。
   * 远程结果权威：旧预设中已下线/停用的模型会被移除，仅保留带 source=manual 的手动模型。
   */
  const syncFromRemote = async (input: SyncInput, baseModels: ModelDraft[], mode: 'auto' | 'manual') => {
    const seq = ++syncSeqRef.current;
    setFetching(true);
    if (mode === 'manual') setRemoteError(null);
    try {
      const res = await api.discoverProviderModels({
        provider: input.kind,
        protocol: input.protocol,
        baseUrl: input.baseUrl.trim(),
        apiKey: input.apiKey.trim() || undefined,
        name: input.name.trim() || undefined,
        providerId: input.providerId,
        requiresApiKey: input.requiresApiKey,
      });
      if (seq !== syncSeqRef.current) return;
      const manual = baseModels.filter((m) => m.source === 'manual');
      // 手动指定的图片能力覆盖不随厂商同步丢失（厂商 /models 的能力标签可能不完整或未包含多模态）。
      const next: ModelDraft[] = res.models.map((m) => {
        const prev = baseModels.find((x) => x.id === m.id);
        return prev?.visionOverride !== undefined
          ? { ...m, source: 'vendor-api' as const, visionOverride: prev.visionOverride }
          : { ...m, source: 'vendor-api' as const };
      });
      for (const m of manual) {
        if (!next.some((x) => x.id === m.id)) next.push(m);
      }
      const removed = baseModels.filter(
        (m) => m.source !== 'manual' && !res.models.some((x) => x.id === m.id),
      ).length;
      setModels(next);
      setModelsSource('vendor-api');
      setModelsFetchedAt(res.fetchedAt);
      setRemoteError(null);
      setDefaultModel((prev) => (prev && next.some((m) => m.id === prev) ? prev : res.models[0]?.id || next[0]?.id || ''));
      if (mode === 'manual') {
        toast.success(
          `已从厂商同步 ${res.models.length} 个模型` +
            (removed ? `，移除 ${removed} 个已下线模型` : '') +
            (manual.length ? `，保留 ${manual.length} 个手动模型` : ''),
        );
      }
    } catch (e) {
      if (seq !== syncSeqRef.current) return;
      const msg = errMsg(e, '无法从厂商获取模型列表');
      setRemoteError(msg);
      if (mode === 'manual') toast.error(msg);
    } finally {
      if (seq === syncSeqRef.current) setFetching(false);
    }
  };

  function buildPayload(validate: boolean): ProviderPayload {
    const payload: ProviderPayload = {
      name: name.trim(),
      provider: kind,
      protocol,
      baseUrl: baseUrl.trim(),
      models: models.map((m) => ({ ...m })),
      defaultModel,
      modelsSource,
      modelsFetchedAt: modelsSource === 'vendor-api' ? modelsFetchedAt : null,
      temperature: temperature.trim() === '' ? undefined : Number(temperature),
      maxTokens: maxTokens.trim() === '' ? undefined : Number(maxTokens),
    };
    if (apiKey.trim()) payload.apiKey = apiKey.trim();
    if (validate) {
      // 校验失败由 submit 处理
    }
    return payload;
  }

  const currentSyncKey = syncKeyOf(kind, protocol, baseUrl, apiKey, isEdit ? provider?.id : undefined);
  const usesSavedKey =
    !!provider?.hasApiKey &&
    kind === provider.provider &&
    protocol === provider.protocol &&
    baseUrl.trim() === (provider.baseUrl || '').trim();

  // 打开编辑、切换供应商、修改地址/协议或输入 Key 后自动同步厂商目录（防抖，不阻塞保存）。
  useEffect(() => {
    if (!open) return;
    if (!/^https?:\/\//i.test(baseUrl.trim())) return;
    if (skipAutoSyncKeyRef.current === currentSyncKey) return;
    const hasKey = apiKey.trim().length > 0 || usesSavedKey;
    if (requiresKey && !hasKey) return;
    const timer = window.setTimeout(() => {
      void syncFromRemote(
        {
          kind,
          protocol,
          baseUrl,
          apiKey,
          name,
          providerId: isEdit ? provider?.id : undefined,
          requiresApiKey: requiresKey,
        },
        modelsRef.current,
        'auto',
      );
    }, 600);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentSyncKey, requiresKey, isEdit, provider?.id, provider?.hasApiKey]);

  // 关闭弹窗或卸载时让仍在途的请求失效。
  useEffect(() => {
    if (!open) return;
    return () => {
      syncSeqRef.current += 1;
    };
  }, [open]);

  const submit = async () => {
    let bad = false;
    if (!name.trim()) {
      setNameError('请填写配置名称');
      bad = true;
    } else setNameError(undefined);
    if (!baseUrl.trim() || !/^https?:\/\//i.test(baseUrl.trim())) {
      setUrlError('请填写以 http:// 或 https:// 开头的接口地址');
      bad = true;
    } else setUrlError(undefined);
    if (temperature.trim() !== '' && (Number.isNaN(Number(temperature)) || Number(temperature) < 0 || Number(temperature) > 2)) {
      setTempError('temperature 需在 0 到 2 之间');
      bad = true;
    } else setTempError(undefined);
    if (maxTokens.trim() !== '' && (!Number.isInteger(Number(maxTokens)) || Number(maxTokens) <= 0)) {
      setMaxError('maxTokens 需为正整数');
      bad = true;
    } else setMaxError(undefined);
    if (!models.length) {
      setFormError('至少保留一个模型，可从预设自动带出或手动添加模型 ID');
      bad = true;
    }
    if (!defaultModel || !models.some((m) => m.id === defaultModel)) {
      setFormError('请选择一个默认模型');
      bad = true;
    }
    if (models.some((m) =>
      [m.inputPrice, m.outputPrice, m.cacheReadPrice, m.cacheWritePrice].some((v) => v !== undefined && (!Number.isFinite(v) || v < 0 || v > 100_000)),
    )) {
      setFormError('参考价格需为 0 ~ 100000 之间的数字（单位：USD / 百万 tokens）');
      bad = true;
    }
    if (requiresKey && !isEdit && !apiKey.trim()) {
      // 无 Key 也允许保存配置，页面会以「未配置」提示；不阻塞保存
    }
    if (bad) return;
    setSaving(true);
    setFormError(null);
    try {
      const payload = buildPayload(true);
      const res = isEdit
        ? await api.updateProvider(provider.id, payload)
        : await api.createProvider(payload);
      onSaved(res.provider, !isEdit, apiKey.trim());
    } catch (e) {
      setFormError(errMsg(e, '保存模型配置失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? '编辑模型配置' : '接入模型供应商'}
      subtitle="支持 OpenAI 兼容、Anthropic Messages、Google Gemini 与 Ollama 四种协议；没有 Key 也可先保存配置。"
      width={640}
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>取消</Button>
          <Button variant="primary" onClick={() => void submit()} loading={saving}>
            {isEdit ? '保存修改' : '保存配置'}
          </Button>
        </>
      }
    >
      <div className="form-stack provider-catalog-form">
        {catalogError && <div className="inline-error">{catalogError}</div>}
        <div className="form-grid-2">
          <Field label="供应商 / 平台" htmlFor="pm-preset" required>
            <div className="provider-catalog-picker">
              <div className="provider-cat-tabs" role="tablist" aria-label="供应商分类">
                <button
                  type="button"
                  className={'provider-cat-tab' + (category === 'all' ? ' is-active' : '')}
                  onClick={() => setCategory('all')}
                >
                  全部 <span>{presets.length}</span>
                </button>
                {categories.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={'provider-cat-tab' + (category === c.id ? ' is-active' : '')}
                    onClick={() => setCategory(c.id)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <div className="provider-preset-search">
                <Search size={13} aria-hidden="true" />
                <Input
                  value={presetQuery}
                  onChange={(e) => setPresetQuery(e.target.value)}
                  placeholder="搜索平台或模型，例如 Kimi、GLM、qwen"
                  aria-label="搜索平台或模型"
                />
              </div>
              <Select
                id="pm-preset"
                value={visiblePresets.some((p) => p.id === kind) || editingUnknown ? kind : ''}
                onChange={(e) => handlePresetChange(e.target.value)}
              >
                {editingUnknown && <option value={kind}>{providerLabel(kind)}（自定义）</option>}
                {!visiblePresets.some((p) => p.id === kind) && !editingUnknown && (
                  <option value="" disabled>请选择供应商</option>
                )}
                {visiblePresets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} · {providerLabel(p.id)}
                  </option>
                ))}
              </Select>
            </div>
          </Field>
          <Field label="显示名称" htmlFor="pm-name" required error={nameError}>
            <Input
              id="pm-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：团队 DeepSeek"
              invalid={!!nameError}
            />
          </Field>
        </div>

        {activePreset && (
          <div className="provider-preset-note">
            <div className="provider-preset-note-head">
              <Badge variant="outline">{providerLabel(activePreset.protocol)}</Badge>
              {activePreset.tags?.map((t) => <span key={t} className="provider-tag">{t}</span>)}
              {activePreset.keyUrl && (
                <a href={activePreset.keyUrl} target="_blank" rel="noreferrer">获取 API Key ↗</a>
              )}
              {activePreset.docsUrl && (
                <a href={activePreset.docsUrl} target="_blank" rel="noreferrer">接口文档 ↗</a>
              )}
            </div>
            {activePreset.notes && <p>{activePreset.notes}</p>}
          </div>
        )}

        <div className="form-grid-2">
          <Field
            label="接口协议"
            htmlFor="pm-protocol"
            hint={protocols.find((p) => p.id === protocol)?.description}
          >
            <Select id="pm-protocol" value={protocol} onChange={(e) => setProtocol(e.target.value as ProviderProtocol)}>
              {protocols.length ? protocols.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              )) : (
                <>
                  <option value="openai">OpenAI 兼容</option>
                  <option value="anthropic">Anthropic Messages</option>
                  <option value="gemini">Google Gemini</option>
                  <option value="ollama">Ollama 原生</option>
                </>
              )}
            </Select>
          </Field>
          <Field label="Base URL" htmlFor="pm-url" required error={urlError} hint="包含版本路径，例如 https://api.example.com/v1">
            <Input
              id="pm-url"
              className="mono"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.example.com/v1"
              invalid={!!urlError}
            />
          </Field>
        </div>

        <Field
          label="API Key"
          htmlFor="pm-key"
          hint={
            isEdit && provider.hasApiKey
              ? `已保存 ${provider.apiKeyMasked || '（已配置）'}，留空表示保持不变。`
              : requiresKey
                ? '也可以先留空保存配置，调用前再补充 Key。'
                : '本地或免鉴权端点可留空。'
          }
        >
          <div className="input-with-btn">
            <Input
              id="pm-key"
              className="mono"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={isEdit && provider.hasApiKey ? provider.apiKeyMasked || '留空保持不变' : requiresKey ? 'sk-...' : '可留空'}
              autoComplete="off"
            />
            <IconButton label={showKey ? '隐藏 Key' : '显示 Key'} onClick={() => setShowKey((s) => !s)}>
              {showKey ? <EyeOff aria-hidden="true" size={16} /> : <Eye aria-hidden="true" size={16} />}
            </IconButton>
          </div>
        </Field>

        <Field
          label={`可用模型（${models.length}）`}
          hint="默认从厂商模型接口自动获取最新列表；点击星标可设为默认，手动添加的模型会在同步时保留。图片能力可逐个模型设为「自动 / 支持 / 不支持」，手动选择后即使同步模型也不会被覆盖。"
        >
          <div className="model-editor">
            <div className="model-sync-row">
              <span className={'model-source-badge is-' + modelsSource}>
                {modelsSource === 'vendor-api'
                  ? '厂商实时目录'
                  : modelsSource === 'preset'
                    ? '预设参考（可能过期）'
                    : modelsSource === 'manual'
                      ? '手动维护'
                      : '来源未知'}
              </span>
              <span className="model-sync-text">
                {fetching
                  ? '正在从厂商同步最新模型…'
                  : modelsSource === 'vendor-api' && modelsFetchedAt
                    ? `上次同步：${formatSyncTime(modelsFetchedAt)}`
                    : modelsSource === 'preset'
                      ? '填写 API Key 后会自动从厂商获取最新模型'
                      : modelsSource === 'manual'
                        ? '手动维护；可随时从厂商同步并保留手动项'
                        : '列表可能已过期，建议从厂商同步最新模型'}
              </span>
            </div>
            {remoteError && (
              <div className="model-sync-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{remoteError}</span>
              </div>
            )}
            <div className="model-editor-default">
              <span className="model-editor-default-label"><Star aria-hidden="true" size={12} fill="currentColor" /> 默认模型</span>
              <Select value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} aria-label="默认模型">
                {!models.length && <option value="">尚无模型</option>}
                {models.map((m) => <option key={m.id} value={m.id}>{m.id}{m.name ? `（${m.name}）` : ''}</option>)}
              </Select>
            </div>
            {models.length > 0 && (
              <div className="model-chips provider-model-chips">
                {models.map((m) => {
                  const win = windowOf(m);
                  const pr = pricingOf(m);
                  return (
                  <span key={m.id} className={'model-chip' + (m.id === defaultModel ? ' is-default' : '')}>
                    <button
                      type="button"
                      className="model-chip-star"
                      title="设为默认模型"
                      onClick={() => setDefaultModel(m.id)}
                      aria-label={`将 ${m.id} 设为默认模型`}
                    >
                      <Star aria-hidden="true" size={11} fill={m.id === defaultModel ? 'currentColor' : 'none'} />
                    </button>
                    <span className="model-chip-text mono">{m.id}</span>
                    {m.source === 'manual' && <span className="model-chip-source">手动</span>}
                    <label
                      className={
                        'model-chip-vision' +
                        (m.visionOverride === true ? ' is-yes' : m.visionOverride === false ? ' is-no' : '')
                      }
                      title="图片（多模态）输入能力：自动=按厂商能力标签与内置模型目录判断；支持 / 不支持=手动覆盖，同步模型后仍保留"
                    >
                      <span>图片</span>
                      <select
                        className="model-chip-vision-select"
                        aria-label={`${m.id} 的图片（多模态）输入能力`}
                        value={m.visionOverride === true ? 'yes' : m.visionOverride === false ? 'no' : 'auto'}
                        onChange={(e) => setModelVision(m.id, e.target.value)}
                      >
                        <option value="auto">自动</option>
                        <option value="yes">支持</option>
                        <option value="no">不支持</option>
                      </select>
                    </label>
                    <span
                      className="model-chip-meta"
                      title={`上下文 ${win.contextWindow.toLocaleString()} tokens · 来源：${windowSourceLabel(win.contextSource)}${win.catalogProvider ? `（目录 ${win.catalogProvider}/${win.catalogModel}）` : ''}`}
                    >
                      {formatContextWindow(win.contextWindow)}
                    </span>
                    <span
                      className={`model-price-badge is-${pr.source}`}
                      title={`输入 ${formatPriceUsd(pr.input)} · 输出 ${formatPriceUsd(pr.output)} · 缓存读 ${formatPriceUsd(pr.cacheRead)} · 缓存写 ${formatPriceUsd(pr.cacheWrite)}（USD / 百万 tokens，${pricingSourceLabel(pr.source)}）`}
                    >
                      {pricingSourceLabel(pr.source)}
                    </span>
                    <button
                      type="button"
                      className="model-chip-remove"
                      onClick={() => removeModel(m.id)}
                      aria-label={`移除模型 ${m.id}`}
                      title={`移除模型 ${m.id}`}
                    >
                      <X aria-hidden="true" size={11} />
                    </button>
                  </span>
                  );
                })}
              </div>
            )}
            <div className="model-add-row">
              <Input
                value={newModelId}
                onChange={(e) => setNewModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addModel();
                  }
                }}
                placeholder="手动添加模型 ID，例如 my-finetuned-model"
                aria-label="手动添加模型 ID"
                mono
              />
              <Button icon={<Plus aria-hidden="true" size={14} />} onClick={addModel} disabled={!newModelId.trim()}>添加</Button>
            </div>
            <div className="model-fetch-row">
              <Button
                icon={<RefreshCw aria-hidden="true" size={14} />}
                loading={fetching}
                disabled={fetching || (requiresKey && !apiKey.trim() && !usesSavedKey)}
                onClick={() =>
                  void syncFromRemote(
                    {
                      kind,
                      protocol,
                      baseUrl,
                      apiKey,
                      name,
                      providerId: isEdit ? provider?.id : undefined,
                      requiresApiKey: requiresKey,
                    },
                    models,
                    'manual',
                  )
                }
              >
                {modelsSource === 'vendor-api' ? '重新同步厂商模型' : '从厂商获取最新模型'}
              </Button>
              <span className="model-fetch-hint">
                {requiresKey && !apiKey.trim() && !usesSavedKey
                  ? '填写 API Key 后会自动从厂商获取最新模型'
                  : '以厂商接口返回为准；移除已下线模型，保留手动添加项'}
              </span>
            </div>
          </div>
        </Field>

        <div className={'advanced-box' + (advancedOpen ? ' is-open' : '')}>
          <button type="button" className="advanced-toggle" onClick={() => setAdvancedOpen((o) => !o)}>
            <ChevronDown size={15} className="advanced-chevron" aria-hidden="true" />
            <span>高级参数</span>
            <span className="advanced-summary mono">
              temperature {temperature || '默认'} · maxTokens {maxTokens || '默认'}
            </span>
          </button>
          <div className="advanced-body form-grid-2">
            <Field label="temperature" htmlFor="pm-temp" error={tempError} hint="0 ~ 2，留空使用默认值">
              <Input id="pm-temp" value={temperature} onChange={(e) => setTemperature(e.target.value)} placeholder="例如 0.7" mono />
            </Field>
            <Field label="maxTokens" htmlFor="pm-max" error={maxError} hint="单次回复最大 token，留空使用默认值">
              <Input id="pm-max" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder="例如 8192" mono />
            </Field>
            {defaultModel && (
              <>
                <Field label="输入参考价（默认模型）" htmlFor="pm-price-in" hint="USD / 百万 tokens；留空使用内置模型目录自动价，目录未收录则未定价（不猜价）">
                  <Input
                    id="pm-price-in"
                    type="number"
                    min="0"
                    step="any"
                    value={defaultModelDraft?.inputPrice ?? ''}
                    onChange={(e) => updateModelPrice('inputPrice', e.target.value)}
                    placeholder="例如 0.5"
                    mono
                  />
                </Field>
                <Field label="输出参考价（默认模型）" htmlFor="pm-price-out" hint="留空使用内置模型目录自动价；实际账单以供应商为准">
                  <Input
                    id="pm-price-out"
                    type="number"
                    min="0"
                    step="any"
                    value={defaultModelDraft?.outputPrice ?? ''}
                    onChange={(e) => updateModelPrice('outputPrice', e.target.value)}
                    placeholder="例如 2"
                    mono
                  />
                </Field>
                <Field label="缓存读取参考价（默认模型）" htmlFor="pm-price-cache" hint="留空时采用目录缓存读价，仍缺省则按输入参考价计算">
                  <Input
                    id="pm-price-cache"
                    type="number"
                    min="0"
                    step="any"
                    value={defaultModelDraft?.cacheReadPrice ?? ''}
                    onChange={(e) => updateModelPrice('cacheReadPrice', e.target.value)}
                    placeholder="例如 0.05"
                    mono
                  />
                </Field>
                <Field label="缓存写入参考价（默认模型）" htmlFor="pm-price-cache-write" hint="对应 Anthropic cache_creation_input_tokens；留空时采用目录缓存写价，仍缺省则按输入参考价计算">
                  <Input
                    id="pm-price-cache-write"
                    type="number"
                    min="0"
                    step="any"
                    value={defaultModelDraft?.cacheWritePrice ?? ''}
                    onChange={(e) => updateModelPrice('cacheWritePrice', e.target.value)}
                    placeholder="例如 0.6"
                    mono
                  />
                </Field>
                {defaultModelDraft && (() => {
                  const pr = pricingOf(defaultModelDraft);
                  return (
                    <div className={`model-price-effective is-${pr.source}`}>
                      <div className="model-price-effective-head">
                        <span className="model-price-effective-title">当前生效参考价</span>
                        <span className={`model-price-badge is-${pr.source}`}>{pricingSourceLabel(pr.source)}</span>
                      </div>
                      {pr.source === 'unknown' ? (
                        <p className="model-price-effective-text">
                          未定价：该模型不在内置目录中且未填写输入/输出参考价，本机不会猜测价格，调用将记为「未定价」而非 $0。
                        </p>
                      ) : (
                        <p className="model-price-effective-text mono">
                          输入 {formatPriceUsd(pr.input)} · 输出 {formatPriceUsd(pr.output)} · 缓存读 {formatPriceUsd(pr.cacheRead)} · 缓存写 {formatPriceUsd(pr.cacheWrite)}
                          <span className="model-price-effective-unit"> USD / 百万 tokens</span>
                        </p>
                      )}
                      <p className="model-price-effective-hint">
                        {pr.source === 'explicit'
                          ? '手动覆盖优先于内置模型目录；清空输入框即恢复目录自动价。'
                          : pr.source === 'catalog'
                            ? '来自随包内置模型目录（离线快照）；任意字段均可手动覆盖。'
                            : '可填写参考价手动覆盖，或从厂商同步模型 / 升级内置快照。'}
                      </p>
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        </div>

        {formError && <div className="inline-error">{formError}</div>}
      </div>
    </Modal>
  );
}
