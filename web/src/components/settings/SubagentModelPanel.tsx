import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { ProviderConfig, SettingsInfo } from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, Select } from '../ui';

interface Props {
  settings: SettingsInfo;
  onSettings: (s: SettingsInfo) => void;
}

/**
 * 2.6 子代理模型：dispatch_worker 派发的工作子代理与 delegate_task 只读子代理走这里选定的模型；
 * 未绑定（或绑定失效）时，新派发的子代理继承总控/任务会话的有效模型。
 * 显式指定并绑定模型的动态专家不受这里影响。
 */
export function SubagentModelPanel({ settings, onSettings }: Props) {
  const toast = useToast();
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [configId, setConfigId] = useState(settings.subagentModelConfigId ?? '');
  const [modelId, setModelId] = useState(settings.subagentModelId ?? '');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getProviders();
      setProviders(res.providers);
    } catch (e) {
      setError(errMsg(e, '加载模型配置失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 后端保存后返回最新设置；若用户在别处改了，重置本地编辑态。
  useEffect(() => {
    setConfigId(settings.subagentModelConfigId ?? '');
    setModelId(settings.subagentModelId ?? '');
  }, [settings.subagentModelConfigId, settings.subagentModelId]);

  const selectedConfig = useMemo(() => providers.find((p) => p.id === configId) ?? null, [providers, configId]);
  const modelOptions = useMemo(
    () => (selectedConfig?.models ?? []).map((m) => ({ id: m.id, name: m.name || m.id })),
    [selectedConfig],
  );

  // 绑定配置里的模型被删除/替换后，不把不存在的旧 modelId 继续塞进下拉框；
  // 自动落到该配置的默认模型或第一个可用模型，用户保存后前后端保持一致。
  useEffect(() => {
    if (!selectedConfig) return;
    const exists = selectedConfig.models.some((m) => m.id === modelId);
    if (exists) return;
    const fallback = selectedConfig.models.find((m) => m.id === selectedConfig.defaultModel) || selectedConfig.models[0];
    setModelId(fallback?.id ?? '');
  }, [selectedConfig, modelId]);

  const dirty =
    configId !== (settings.subagentModelConfigId ?? '') || modelId !== (settings.subagentModelId ?? '');

  const onConfigChange = (next: string) => {
    setConfigId(next);
    const p = providers.find((x) => x.id === next);
    if (!p) {
      setModelId('');
      return;
    }
    // 优先沿用当前子代理模型（若属于该配置），否则选配置默认模型 / 第一个模型。
    const keep = modelId && p.models.some((m) => m.id === modelId);
    setModelId(keep ? modelId : p.defaultModel || p.models[0]?.id || '');
  };

  const save = async (clear = false) => {
    if (saving) return;
    if (!clear && (!configId || !modelId)) {
      toast.error('请同时选择模型配置与模型；如需取消绑定请点「恢复继承」');
      return;
    }
    setSaving(true);
    try {
      const res = await api.putSettings(
        clear
          ? { subagentModelConfigId: '', subagentModelId: '' }
          : { subagentModelConfigId: configId, subagentModelId: modelId },
      );
      onSettings(res);
      toast.success(clear ? '已恢复继承总控/任务模型' : '子代理模型已更新，新派发的子代理立即生效');
    } catch (e) {
      toast.error(errMsg(e, '保存子代理模型失败'));
    } finally {
      setSaving(false);
    }
  };

  const resolved = settings.subagentModelResolved ?? null;
  const resolvedName = resolved
    ? `${providers.find((p) => p.id === resolved.configId)?.name || resolved.configId} · ${resolved.model}`
    : null;

  return (
    <section className="section-card" aria-labelledby="settings-subagent-title">
      <div className="section-head">
        <div className="section-head-main">
          <h2 className="section-title" id="settings-subagent-title">
            <span className="section-icon">
              <Bot size={16} aria-hidden="true" />
            </span>
            子代理模型
          </h2>
          <p className="section-desc">
            用于 dispatch_worker 派发的工作子代理与 delegate_task 只读子代理。主控可以使用更强的模型，子代理可改用更便宜、更快的模型；
            未设置时子代理继承总控/任务会话当前使用的模型。显式指定并绑定模型的动态专家不受这里影响。
          </p>
        </div>
        <div className="section-head-side">
          <Badge variant={resolved ? 'accent' : 'neutral'} dot>
            {resolved ? '独立子代理模型' : '继承总控/任务模型'}
          </Badge>
        </div>
      </div>

      <div className="utility-model-current">
        <span className="utility-model-current-label">当前生效</span>
        <span className="utility-model-current-value">
          {resolvedName ? (
            <>
              <strong>{resolvedName}</strong>
              <span className="utility-model-current-note">来自下方子代理模型绑定</span>
            </>
          ) : (
            <span className="utility-model-current-note">
              未绑定独立子代理模型；新派发的子代理将继承总控/任务会话的有效模型。
            </span>
          )}
        </span>
      </div>

      {error ? (
        <div className="utility-model-error" role="alert">
          <span>{error}</span>
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : loading && providers.length === 0 ? (
        <div className="utility-model-skeleton" aria-busy="true">
          <div className="skeleton skeleton-line" style={{ width: '36%', height: 34 }} />
          <div className="skeleton skeleton-line" style={{ width: '36%', height: 34 }} />
        </div>
      ) : (
        <div className="utility-model-form">
          <label className="utility-model-field">
            <span>模型配置</span>
            <Select
              aria-label="选择子代理模型配置"
              value={configId}
              disabled={saving || providers.length === 0}
              onChange={(e) => onConfigChange(e.target.value)}
            >
              <option value="">{providers.length === 0 ? '尚无模型配置' : '未绑定（继承总控/任务模型）'}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.hasApiKey || !p.requiresApiKey ? '' : '（未填 Key）'}
                </option>
              ))}
            </Select>
          </label>
          <label className="utility-model-field">
            <span>模型</span>
            <Select
              aria-label="选择子代理模型"
              value={modelId}
              disabled={saving || !selectedConfig || modelOptions.length === 0}
              onChange={(e) => setModelId(e.target.value)}
            >
              {!selectedConfig && <option value="">先选择模型配置</option>}
              {selectedConfig && modelOptions.length === 0 && <option value="">该配置还没有模型</option>}
              {selectedConfig &&
                modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
            </Select>
          </label>
          <div className="utility-model-actions">
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw aria-hidden="true" size={13} />}
              disabled={saving || loading}
              onClick={() => void load()}
            >
              刷新配置
            </Button>
            <span className="utility-model-spacer" />
            <Button
              variant="ghost"
              size="sm"
              disabled={saving || (!settings.subagentModelConfigId && !settings.subagentModelId)}
              onClick={() => void save(true)}
            >
              恢复继承
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || !dirty}
              loading={saving}
              onClick={() => void save(false)}
            >
              保存子代理模型
            </Button>
          </div>
          {providers.length === 0 && (
            <p className="utility-model-hint">
              还没有模型配置。先到「设置 → 模型」添加一个供应商并填写模型；即使暂时没有真实 API Key 也可以先保存。
            </p>
          )}
          {configId && selectedConfig && modelOptions.length === 0 && (
            <p className="utility-model-hint">
              该配置尚未添加模型。请到「设置 → 模型」编辑此配置并添加可用模型后再绑定。
            </p>
          )}
        </div>
      )}
    </section>
  );
}
