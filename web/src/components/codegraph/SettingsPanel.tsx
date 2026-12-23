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

/** Agent 接入设置：全局开关、提示词自动注入、仓库地图 token 预算。 */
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
    void apply('enabled', { enabled: next }, next ? '代码图谱已启用：Agent 将使用仓库地图与代码索引工具' : '代码图谱已停用：不再注入仓库地图，也不提供索引工具');
  };

  const toggleAutoInject = (next: boolean) => {
    void apply('autoInject', { autoInject: next }, next ? '已开启提示词自动注入' : '已关闭提示词自动注入');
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
          <p>控制仓库地图如何进入 Agent 的上下文。设置对所有工作区生效。</p>
        </div>
      </div>

      <div className="cg-set-list">
        <div className="cg-set-row">
          <div className="cg-set-text">
            <strong>
              启用代码图谱
              {status.indexed && <span className="cg-set-state is-ready">已索引</span>}
            </strong>
            <span>总开关。关闭后不再向 Agent 注入仓库地图，也不再提供代码索引工具；本地索引数据保留，可随时重新启用。</span>
          </div>
          <Switch
            checked={settings.enabled}
            onChange={toggleEnabled}
            loading={pending === 'enabled'}
            disabled={busy && pending !== 'enabled'}
            label="启用代码图谱"
          />
        </div>

        <div className={cx('cg-set-row', !settings.enabled && 'is-disabled')}>
          <div className="cg-set-text">
            <strong>提示词自动注入</strong>
            <span>Agent 生成计划与执行前，自动把紧凑的仓库地图放进提示词；关闭后仍可手动使用检索与引用工具。</span>
          </div>
          <Switch
            checked={settings.autoInject}
            onChange={toggleAutoInject}
            loading={pending === 'autoInject'}
            disabled={!settings.enabled || (busy && pending !== 'autoInject')}
            label="提示词自动注入仓库地图"
          />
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
          <span className="cg-set-foot">预算越大，地图能覆盖越多关键符号；预算越小，越省 token。</span>
        </div>
      </div>

      <div className={cx('cg-explain', !settings.enabled && 'is-muted')}>
        <span className="cg-explain-title">
          <Sparkles size={12} />
          {settings.enabled ? '启用后 Agent 将获得' : '启用后可获得'}
        </span>
        <ul>
          <li>
            <Waypoints size={12} aria-hidden="true" />
            <span>
              <strong>生成计划 / 执行前</strong>自动注入仓库地图，先看清目录与核心符号，再决定读哪些文件。
            </span>
          </li>
          <li>
            <Link2 size={12} aria-hidden="true" />
            <span>
              提供 <code>code_search</code>、<code>code_references</code>、<code>code_context</code> 工具，按符号定位与追踪引用。
            </span>
          </li>
          <li>
            <ShieldCheck size={12} aria-hidden="true" />
            <span>
              只读子代理同样可用这些工具与地图，委派出去的子任务也能直接定位代码。
            </span>
          </li>
        </ul>
        <div className="cg-explain-foot">
          <span>
            <Braces size={11} aria-hidden="true" /> 索引、解析与检索全部在本机完成
          </span>
          <span>
            <MapIcon size={11} aria-hidden="true" /> 仓库地图 {fmtTokens(settings.maxMapTokens)} tokens 上限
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
