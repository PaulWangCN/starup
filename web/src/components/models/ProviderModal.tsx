import { useEffect, useState } from 'react';
import { ChevronDown, Eye, EyeOff, Plus, RefreshCw, Star, X } from 'lucide-react';
import { api, errMsg, type ProviderPayload } from '../../api';
import type { ProviderConfig, ProviderKind } from '../../types';
import { PROVIDER_DEFAULT_BASE_URL, mergeModels, providerLabel } from '../../lib/format';
import { useToast } from '../ToastProvider';
import { Badge, Button, Field, IconButton, Input, Modal, Select } from '../ui';
import { cx } from '../../lib/cx';

type ModelDraft = { id: string; name?: string };

export interface ProviderModalProps {
  open: boolean;
  /** null 表示新建 */
  provider: ProviderConfig | null;
  onClose: () => void;
  /** apiKeyEntered 仅新建时非空，供页面在后台自动获取模型 */
  onSaved: (provider: ProviderConfig, created: boolean, apiKeyEntered: string) => void;
}

const KIND_OPTIONS: ProviderKind[] = ['deepseek', 'opencode-go'];

const DEFAULT_KEY_HINT: Record<ProviderKind, string> = {
  deepseek: 'DeepSeek 开放平台的 API Key（sk- 开头），用于调用 DeepSeek 对话模型',
  'opencode-go': 'OpenCode Go 的 API Key，用于调用其提供的 OpenAI 兼容推理服务',
};

export function ProviderModal({ open, provider, onClose, onSaved }: ProviderModalProps) {
  const toast = useToast();
  const isEdit = !!provider;

  const [name, setName] = useState('');
  const [kind, setKind] = useState<ProviderKind>('deepseek');
  const [baseUrl, setBaseUrl] = useState(PROVIDER_DEFAULT_BASE_URL.deepseek);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelDraft[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [newModelId, setNewModelId] = useState('');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [nameError, setNameError] = useState<string | undefined>();
  const [tempError, setTempError] = useState<string | undefined>();
  const [maxError, setMaxError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);

  // 打开时初始化
  useEffect(() => {
    if (!open) return;
    if (provider) {
      setName(provider.name);
      setKind(provider.provider);
      setBaseUrl(provider.baseUrl || PROVIDER_DEFAULT_BASE_URL[provider.provider]);
      setApiKey('');
      setShowKey(false);
      setModels(provider.models.map((m) => ({ ...m })));
      setDefaultModel(provider.defaultModel || '');
      setTemperature(
        provider.temperature === undefined || provider.temperature === null ? '' : String(provider.temperature),
      );
      setMaxTokens(provider.maxTokens === undefined || provider.maxTokens === null ? '' : String(provider.maxTokens));
      setAdvancedOpen(false);
    } else {
      setName('');
      setKind('deepseek');
      setBaseUrl(PROVIDER_DEFAULT_BASE_URL.deepseek);
      setApiKey('');
      setShowKey(false);
      setModels([]);
      setDefaultModel('');
      setTemperature('');
      setMaxTokens('');
      setAdvancedOpen(false);
    }
    setNewModelId('');
    setNameError(undefined);
    setTempError(undefined);
    setMaxError(undefined);
    setFormError(null);
    setSaving(false);
    setFetching(false);
  }, [open, provider]);

  const handleKindChange = (next: ProviderKind) => {
    const prevDefault = PROVIDER_DEFAULT_BASE_URL[kind];
    const current = baseUrl.trim().replace(/\/+$/, '');
    if (!current || current === prevDefault.replace(/\/+$/, '')) {
      setBaseUrl(PROVIDER_DEFAULT_BASE_URL[next]);
    }
    setKind(next);
  };

  const addModel = () => {
    const id = newModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      toast.info(`模型「${id}」已在列表中`);
      return;
    }
    const next = [...models, { id }];
    setModels(next);
    setNewModelId('');
    if (!defaultModel || !next.some((m) => m.id === defaultModel)) setDefaultModel(id);
  };

  const removeModel = (id: string) => {
    const next = models.filter((m) => m.id !== id);
    setModels(next);
    if (defaultModel === id || !next.some((m) => m.id === defaultModel)) {
      setDefaultModel(next[0]?.id ?? '');
    }
  };

  const handleDefaultModelChange = (value: string) => {
    if (value && !models.some((m) => m.id === value)) {
      // 允许直接从输入框手输一个模型 ID 作为默认
      const trimmed = value.trim();
      if (trimmed) {
        setModels((prev) => (prev.some((m) => m.id === trimmed) ? prev : [...prev, { id: trimmed }]));
        setDefaultModel(trimmed);
      }
      return;
    }
    setDefaultModel(value);
  };

  // 编辑已保存的配置：从厂家拉取模型并合并进当前表单（保存后生效）
  const fetchModels = async () => {
    if (!provider || fetching) return;
    setFetching(true);
    try {
      const res = await api.fetchProviderModels(provider.id);
      const merged = mergeModels(models, res.models);
      setModels(merged);
      if (!defaultModel || !merged.some((m) => m.id === defaultModel)) {
        setDefaultModel(merged[0]?.id ?? '');
      }
      toast.success(`已获取 ${res.models.length} 个模型，合并后共 ${merged.length} 个（保存后生效）`);
    } catch (e) {
      toast.error(errMsg(e, '获取可用模型失败'));
    } finally {
      setFetching(false);
    }
  };

  const save = async () => {
    if (saving) return;
    const nextName = name.trim();
    let hasError = false;
    if (!nextName) {
      setNameError('请输入配置名称');
      hasError = true;
    } else {
      setNameError(undefined);
    }

    let tempValue: number | null = null;
    const tempStr = temperature.trim();
    if (tempStr) {
      const t = Number(tempStr);
      if (!Number.isFinite(t) || t < 0 || t > 2) {
        setTempError('temperature 需为 0 ~ 2 之间的数字');
        hasError = true;
      } else {
        tempValue = t;
        setTempError(undefined);
      }
    } else {
      setTempError(undefined);
    }

    let maxValue: number | null = null;
    const maxStr = maxTokens.trim();
    if (maxStr) {
      const m = Number(maxStr);
      if (!Number.isInteger(m) || m < 1) {
        setMaxError('maxTokens 需为正整数');
        hasError = true;
      } else {
        maxValue = m;
        setMaxError(undefined);
      }
    } else {
      setMaxError(undefined);
    }

    if (hasError) return;

    // 确保默认模型在模型列表中
    let finalDefault = defaultModel.trim();
    let finalModels = models;
    if (finalDefault && !finalModels.some((m) => m.id === finalDefault)) {
      finalModels = [...finalModels, { id: finalDefault }];
    }
    if (!finalDefault && finalModels.length > 0) {
      finalDefault = finalModels[0].id;
    }

    const key = apiKey.trim();
    const payload: ProviderPayload = {
      name: nextName,
      provider: kind,
      baseUrl: baseUrl.trim() || undefined,
      models: finalModels,
      ...(finalDefault || isEdit ? { defaultModel: finalDefault } : {}),
      ...(tempValue !== null ? { temperature: tempValue } : {}),
      ...(maxValue !== null ? { maxTokens: maxValue } : {}),
      ...(key ? { apiKey: key } : {}),
    };

    setSaving(true);
    setFormError(null);
    try {
      const res = provider ? await api.updateProvider(provider.id, payload) : await api.createProvider(payload);
      toast.success(provider ? `已保存模型配置「${res.provider.name}」` : `已添加模型配置「${res.provider.name}」`);
      onSaved(res.provider, !provider, key);
      onClose();
    } catch (e) {
      const msg = errMsg(e, provider ? '保存模型配置失败' : '添加模型配置失败');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const defaultSelectValue = models.some((m) => m.id === defaultModel) ? defaultModel : '';
  const baseUrlPlaceholder = PROVIDER_DEFAULT_BASE_URL[kind];

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      title={isEdit ? '编辑模型配置' : '添加模型配置'}
      subtitle={
        isEdit
          ? 'API Key 留空表示保持原 Key 不变；模型与默认模型修改后点击保存生效'
          : '配置厂家、API Key 与模型列表；保存后可在卡片上测试连接、获取模型并设为全局默认'
      }
      width={580}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={saving}>
            {isEdit ? '保存修改' : '添加配置'}
          </Button>
        </>
      }
      ariaLabel={isEdit ? '编辑模型配置' : '添加模型配置'}
    >
      <div className="form-stack">
        <div className="form-grid-2">
          <Field label="名称" htmlFor="pv-name" required error={nameError}>
            <Input
              id="pv-name"
              value={name}
              maxLength={60}
              placeholder="例如：DeepSeek 主力"
              invalid={!!nameError}
              data-autofocus
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(undefined);
              }}
            />
          </Field>
          <Field label="厂家" htmlFor="pv-kind" required hint="决定默认 Base URL 与接口特性">
            <Select id="pv-kind" value={kind} onChange={(e) => handleKindChange(e.target.value as ProviderKind)}>
              {KIND_OPTIONS.map((k) => (
                <option key={k} value={k}>
                  {providerLabel(k)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field
          label="API Key"
          htmlFor="pv-key"
          hint={
            isEdit
              ? '出于安全考虑不回显明文；留空表示保持原 Key 不变'
              : DEFAULT_KEY_HINT[kind]
          }
          extra={
            isEdit ? (
              <Badge variant={provider?.hasApiKey ? 'success' : 'warn'} dot>
                {provider?.hasApiKey ? provider.apiKeyMasked || '已保存 Key' : '尚未配置 Key'}
              </Badge>
            ) : undefined
          }
        >
          <div className="input-with-btn">
            <Input
              id="pv-key"
              type={showKey ? 'text' : 'password'}
              mono
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              placeholder={
                isEdit
                  ? provider?.hasApiKey
                    ? `${provider.apiKeyMasked || '已保存'}（留空则不修改）`
                    : '尚未配置，输入新的 API Key'
                  : 'sk-…（可稍后补充，建议现在填写）'
              }
              onChange={(e) => setApiKey(e.target.value)}
            />
            <IconButton
              label={showKey ? '隐藏 API Key' : '显示 API Key'}
              icon={showKey ? <EyeOff size={15} /> : <Eye size={15} />}
              variant="ghost"
              onClick={() => setShowKey((v) => !v)}
            />
          </div>
        </Field>

        <Field
          label="Base URL"
          htmlFor="pv-base"
          hint={
            baseUrl.trim() === baseUrlPlaceholder ? (
              <>
                厂家默认地址（OpenAI 兼容）；DeepSeek 也接受完整 <code className="mono">/chat/completions</code> 地址。
              </>
            ) : (
              <>自定义 OpenAI 兼容地址；留空或改回 <code className="mono">{baseUrlPlaceholder}</code> 即使用厂家默认。</>
            )
          }
        >
          <Input
            id="pv-base"
            mono
            spellCheck={false}
            value={baseUrl}
            placeholder={baseUrlPlaceholder}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>

        {/* 使用模型 */}
        <Field
          label="使用模型"
          htmlFor="pv-default-model"
          hint="会话与 Agent 未单独指定模型时使用这里的默认模型；也是「设为全局默认」时激活的模型"
        >
          <div className="model-editor">
            <div className="model-editor-default">
              <Select
                id="pv-default-model"
                value={defaultSelectValue}
                onChange={(e) => handleDefaultModelChange(e.target.value)}
              >
                {models.length === 0 && <option value="">暂无模型（可在下方手输模型 ID）</option>}
                {models.length > 0 && (
                  <option value="" disabled>
                    请选择默认模型…
                  </option>
                )}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                    {m.name && m.name !== m.id ? ` · ${m.name}` : ''}
                  </option>
                ))}
              </Select>
              <span className="model-editor-default-label">
                <Star size={12} aria-hidden="true" fill="currentColor" className="star-default-icon" /> 默认模型
              </span>
            </div>

            {models.length > 0 && (
              <div className="model-chips" aria-label="已添加的模型">
                {models.map((m) => (
                  <span
                    key={m.id}
                    className={cx('model-chip', 'mono', m.id === defaultModel && 'is-default')}
                    title={m.id === defaultModel ? `${m.id}（默认模型）` : m.name ? `${m.id} · ${m.name}` : m.id}
                  >
                    {m.id === defaultModel && (
                      <Star size={11} aria-hidden="true" fill="currentColor" className="star-default-icon" />
                    )}
                    <span className="model-chip-text">{m.id}</span>
                    <button
                      type="button"
                      className="model-chip-remove"
                      aria-label={`移除模型 ${m.id}`}
                      title="移除模型"
                      onClick={() => removeModel(m.id)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="model-add-row">
              <Input
                mono
                spellCheck={false}
                value={newModelId}
                placeholder="手输模型 ID，例如 deepseek-chat"
                aria-label="要添加的模型 ID"
                onChange={(e) => setNewModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addModel();
                  }
                }}
              />
              <Button variant="secondary" icon={<Plus size={14} />} onClick={addModel} disabled={!newModelId.trim()}>
                添加
              </Button>
            </div>

            {isEdit ? (
              <div className="model-fetch-row">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw size={13} />}
                  loading={fetching}
                  onClick={() => void fetchModels()}
                  disabled={fetching}
                >
                  获取可用模型
                </Button>
                <span className="model-fetch-hint">
                  从 <code className="mono">{baseUrl.trim() || baseUrlPlaceholder}</code> 拉取模型并合并进列表（保留已手填项，保存后生效）
                </span>
              </div>
            ) : (
              <p className="model-fetch-hint">
                尚未保存的新配置暂不支持获取模型；保存后会在卡片上自动尝试获取，也可在卡片上点击「获取模型」。
              </p>
            )}
          </div>
        </Field>

        {/* 高级 */}
        <div className={cx('advanced-box', advancedOpen && 'is-open')}>
          <button
            type="button"
            className="advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <ChevronDown size={14} className="advanced-chevron" aria-hidden="true" />
            高级参数
            <span className="advanced-summary mono">
              temperature {temperature.trim() || (provider ? String(provider.temperature) : '默认')} · maxTokens{' '}
              {maxTokens.trim() || (provider ? String(provider.maxTokens) : '默认')}
            </span>
          </button>
          {advancedOpen && (
            <div className="advanced-body form-grid-2">
              <Field
                label="temperature"
                htmlFor="pv-temp"
                error={tempError}
                hint={isEdit ? '留空保持当前值；范围 0 ~ 2' : '范围 0 ~ 2，留空使用厂家默认值'}
              >
                <Input
                  id="pv-temp"
                  mono
                  inputMode="decimal"
                  value={temperature}
                  placeholder={provider ? String(provider.temperature) : '默认'}
                  invalid={!!tempError}
                  onChange={(e) => {
                    setTemperature(e.target.value);
                    if (tempError) setTempError(undefined);
                  }}
                />
              </Field>
              <Field
                label="maxTokens"
                htmlFor="pv-maxtokens"
                error={maxError}
                hint={isEdit ? '留空保持当前值；正整数' : '正整数，留空使用厂家默认值'}
              >
                <Input
                  id="pv-maxtokens"
                  mono
                  inputMode="numeric"
                  value={maxTokens}
                  placeholder={provider ? String(provider.maxTokens) : '默认'}
                  invalid={!!maxError}
                  onChange={(e) => {
                    setMaxTokens(e.target.value);
                    if (maxError) setMaxError(undefined);
                  }}
                />
              </Field>
            </div>
          )}
        </div>

        {formError && (
          <div className="inline-error" role="alert">
            {formError}
          </div>
        )}
      </div>
    </Modal>
  );
}
