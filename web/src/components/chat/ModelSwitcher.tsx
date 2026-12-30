import { memo, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, errMsg } from '../../api';
import { providerLabel } from '../../lib/format';
import type { ProvidersResponse, Session } from '../../types';
import { useToast } from '../ToastProvider';
import { Select } from '../ui';

const SOURCE_LABEL: Record<string, string> = {
  session: '会话覆盖',
  agent: 'Agent 指定',
  global: '全局默认',
};

interface ModelOptionGroup {
  label: string;
  items: { value: string; label: string }[];
}

/**
 * 模型选项列表单独 memo：providers 不变时不重建（单个供应商可能有数百个模型，
 * 流式期间父级高频重渲染时重建整份 <option> 代价很大）。
 */
const ModelOptions = memo(function ModelOptions({ groups }: { groups: ModelOptionGroup[] }) {
  return (
    <>
      {groups.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.items.map((it) => (
            <option key={it.value} value={it.value}>
              {it.label}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
});

export interface ModelSwitcherProps {
  session: Session;
  providers: ProvidersResponse | null;
  onChanged: (session: Session) => void;
}

/** 会话模型切换器：跟随默认（清除覆盖）或指定任意「配置 · 模型」 */
export function ModelSwitcher({ session, providers, onChanged }: ModelSwitcherProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const override = session.modelOverride;
  // 快照每次都会给出新的 modelOverride 对象；按值做依赖，避免对象引用变化导致 option 列表重算。
  const overrideConfigId = override?.configId ?? null;
  const overrideModel = override?.model ?? null;

  const groups = useMemo<ModelOptionGroup[]>(() => {
    const list: ModelOptionGroup[] = (providers?.providers ?? []).map((p) => ({
      label: `${p.name} · ${providerLabel(p.provider)}`,
      items: (p.models ?? []).map((m) => ({
        value: `${p.id}::${m.id}`,
        label: m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id,
      })),
    }));
    if (override) {
      const val = `${override.configId}::${override.model}`;
      const exists = list.some((g) => g.items.some((it) => it.value === val));
      if (!exists) {
        const cfg = providers?.providers.find((p) => p.id === override.configId);
        list.unshift({
          label: cfg ? `${cfg.name} · ${providerLabel(cfg.provider)}` : '当前会话覆盖',
          items: [{ value: val, label: override.model }],
        });
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只依赖 modelOverride 的值；对象引用变化不重算
  }, [providers, overrideConfigId, overrideModel]);

  const selectedValue = override ? `${override.configId}::${override.model}` : '';
  const effective = session.model;
  const sourceLabel = effective ? SOURCE_LABEL[effective.source] ?? effective.source : '无可用模型';
  // 无会话覆盖时，Select 关闭态直接显示当前实际生效的模型名称；有覆盖时该选项仅用于切回跟随默认。
  let effectiveLabel = '无可用模型';
  if (effective) {
    const cfg = providers?.providers.find((p) => p.id === effective.configId);
    const model = cfg?.models.find((m) => m.id === effective.model);
    effectiveLabel =
      model && model.name && model.name !== model.id
        ? model.name
        : model?.id ?? (effective.model || effective.configName);
  }
  const followLabel = override ? '跟随默认' : effectiveLabel;

  const handleChange = async (value: string) => {
    if (busy) return;
    setBusy(true);
    try {
      let res: { session: Session };
      if (!value) {
        res = await api.setSessionModel(session.id, null, null);
      } else {
        const idx = value.indexOf('::');
        const configId = value.slice(0, idx);
        const model = value.slice(idx + 2);
        res = await api.setSessionModel(session.id, configId, model);
      }
      onChanged(res.session);
    } catch (e) {
      toast.error(errMsg(e, '切换模型失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="model-switch">
      <Select
        className="model-switch-select"
        wrapperClassName="model-switch-wrap"
        aria-label="切换会话模型"
        value={selectedValue}
        disabled={busy}
        onChange={(e) => void handleChange(e.target.value)}
        title={
          effective
            ? `有效模型：${effective.configName} · ${effective.model}（${sourceLabel}）`
            : '当前会话没有可用模型'
        }
      >
        <option value="">{followLabel}</option>
        <ModelOptions groups={groups} />
      </Select>
      {busy && <Loader2 size={13} className="spin model-switch-busy" aria-hidden="true" />}
    </div>
  );
}
