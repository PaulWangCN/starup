import { useMemo, useState } from 'react';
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
  }, [providers, override]);

  const selectedValue = override ? `${override.configId}::${override.model}` : '';
  const effective = session.model;
  const sourceLabel = effective ? SOURCE_LABEL[effective.source] ?? effective.source : '无可用模型';
  const followLabel = effective
    ? `跟随默认（当前：${sourceLabel}）`
    : '跟随默认（当前：无可用模型）';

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
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.items.map((it) => (
              <option key={it.value} value={it.value}>
                {it.label}
              </option>
            ))}
          </optgroup>
        ))}
      </Select>
      {busy && <Loader2 size={13} className="spin model-switch-busy" aria-hidden="true" />}
      {effective && (
        <span className={`model-source source-${effective.source}`} title="有效模型来源">
          {sourceLabel}
        </span>
      )}
    </div>
  );
}
