import { useMemo, useState } from 'react';
import { Braces, Link2, Loader2, Map as MapIcon, ShieldCheck, SlidersHorizontal, Sparkles, Waypoints } from 'lucide-react';
import type { CodeGraphStatus } from '../../types';
import { Switch } from '../ui';
import { cx } from '../../lib/cx';

const TOKEN_PRESETS = [400, 800, 1200, 2000];

export interface CodeGraphConfigPatch {
  enabled?: boolean;
  autoInject?: boolean;
  maxMapTokens?: number;
}

export interface SettingsPanelProps {
  status: CodeGraphStatus;
  /** 保存设置；成功返回 true。successMessage 用于 toast 文案。 */
  onUpdate: (patch: CodeGraphConfigPatch, successMessage: string) => Promise<boolean>;
}

/** Agent 接入设置：全局开关、按需读取说明、仓库地图 token 预算。 */
export function SettingsPanel({ status, onUpdate }: SettingsPanelProps) {
  const { settings } = status;
  const [pending, setPending] = useState<string | null>(null);

  const budgetOptions = useMemo(() => {
    const current = settings.maxMapTokens;
    if (!Number.isFinite(current) || current <= 0) return TOKEN_PRESETS;
    return TOKEN_PRESETS.includes(current) ? TOKEN_PRESETS : [...TOKEN_PRESETS, current].sort((a, b) => a - b);
  }, [settings.maxMapTokens]);

  const apply = async (key: string, patch: CodeGraphConfigPatch, message: string) => {
    if (pending) return;
    setPending(key);
    try {
      await onUpdate(patch, message);
    } finally {
      setPending(null);
    }
  };

  const toggleEnabled = (next: boolean) => {
    void apply('enabled', { enabled: next }, next ? '代码图谱已启用：Agent 将按需使用代码检索工具' : '代码图谱已停用：不再提供代码索引与检索工具');
  };

  const pickBudget = (tokens: number) => {
    if (tokens === settings.maxMapTokens) return;
    void apply(`tokens-${tokens}`, { maxMapTokens: tokens }, `仓库地图预算已设为 ${tokens} tokens`);
  };

  const busy = pending !== null;

  return (
    <section className="cg-panel cg-settings-panel" aria-label="Agent 接入设置">
      <div className="cg-panel-head">
        <div>
          <h2>
            <SlidersHorizontal size={15} />
            Agent 接入
          </h2>
          <p>控制代码图谱是否对 Agent 开放，以及仓库地图的 token 预算。设置对所有工作区生效。</p>
        </div>
      </div>

      <div className="cg-set-list">
        <div className="cg-set-row">
          <div className="cg-set-text">
            <strong>
              启用代码图谱
              {status.indexed && <span className="cg-set-state is-ready">已索引</span>}
            </strong>
            <span>总开关。关闭后不再向 Agent 提供代码索引与检索工具；本地索引数据保留，可随时重新启用。</span>
          </div>
          <Switch
            checked={settings.enabled}
            onChange={toggleEnabled}
            loading={pending === 'enabled'}
            disabled={busy && pending !== 'enabled'}
            label="启用代码图谱"
          />
        </div>

        <div className={cx('cg-set-row cg-set-row-note', !settings.enabled && 'is-disabled')}>
          <div className="cg-set-text">
            <strong>
              按需检索
              <span className="cg-set-state is-quiet">不再自动注入</span>
            </strong>
            <span>
              Agent 需要时自己调用 <code>code_search</code>、<code>code_references</code>、<code>code_context</code>，不再每轮预先读取仓库地图；旧版「提示词自动注入」开关已停用。
            </span>
          </div>
          <Waypoints size={15} className="cg-set-glyph" aria-hidden="true" />
        </div>

        <div className={cx('cg-set-block', !settings.enabled && 'is-disabled')}>
          <div className="cg-set-block-head">
            <strong>仓库地图 token 预算</strong>
            <span>
              当前 <span className="mono">{settings.maxMapTokens}</span> tokens
              {pending?.startsWith('tokens-') && <Loader2 size={11} className="spin cg-set-spin" aria-hidden="true" />}
            </span>
          </div>
          <div className="cg-tokens" role="group" aria-label="仓库地图 token 预算">
            {budgetOptions.map((tokens) => {
              const active = tokens === settings.maxMapTokens;
              return (
                <button
                  key={tokens}
                  type="button"
                  className={cx('cg-token-btn', active && 'is-active')}
                  aria-pressed={active}
                  disabled={!settings.enabled || busy}
                  onClick={() => pickBudget(tokens)}
                >
                  {pending === `tokens-${tokens}` ? <Loader2 size={12} className="spin" aria-hidden="true" /> : null}
                  {tokens}
                </button>
              );
            })}
          </div>
          <span className="cg-set-foot">预算越大，仓库地图能覆盖越多关键符号；预算越小，越省 token。地图只用于本地预览，不再进入提示词。</span>
        </div>
      </div>

      <div className={cx('cg-explain', !settings.enabled && 'is-muted')}>
        <span className="cg-explain-title">
          <Sparkles size={12} />
          启用后 Agent 可以
        </span>
        <ul>
          <li>
            <Waypoints size={12} aria-hidden="true" />
            <span>
              <strong>按需检索</strong>不再每轮预先读取仓库地图；需要了解哪段代码，就让工具去找哪段。
            </span>
          </li>
          <li>
            <Link2 size={12} aria-hidden="true" />
            <span>
              用 <code>code_search</code>、<code>code_references</code>、<code>code_context</code> 按符号定位、追踪引用与取用上下文片段。
            </span>
          </li>
          <li>
            <ShieldCheck size={12} aria-hidden="true" />
            <span>
              只读子代理同样可用这些工具，委派出去的子任务也能直接定位代码。
            </span>
          </li>
        </ul>
        <div className="cg-explain-foot">
          <span>
            <Braces size={11} aria-hidden="true" /> 索引、解析与检索全部在本机完成
          </span>
          <span>
            <MapIcon size={11} aria-hidden="true" /> 仓库地图 {fmtTokens(settings.maxMapTokens)} tokens 预算上限
          </span>
        </div>
      </div>
    </section>
  );
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return Math.max(0, Math.round(n)).toLocaleString('zh-CN');
}
