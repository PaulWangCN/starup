import { useState } from 'react';
import { Braces, Link2, ShieldCheck, SlidersHorizontal, Sparkles, Waypoints } from 'lucide-react';
import type { CodeGraphStatus } from '../../types';
import { Switch } from '../ui';
import { cx } from '../../lib/cx';

export interface CodeGraphConfigPatch {
  enabled?: boolean;
}

export interface SettingsPanelProps {
  status: CodeGraphStatus;
  /** 保存设置；成功返回 true。successMessage 用于 toast 文案。 */
  onUpdate: (patch: CodeGraphConfigPatch, successMessage: string) => Promise<boolean>;
}

/** Agent 接入设置：全局开关与按需检索说明。 */
export function SettingsPanel({ status, onUpdate }: SettingsPanelProps) {
  const { settings } = status;
  const [pending, setPending] = useState<string | null>(null);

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

  const busy = pending !== null;

  return (
    <section className="cg-panel cg-settings-panel" aria-label="Agent 接入设置">
      <div className="cg-panel-head">
        <div>
          <h2>
            <SlidersHorizontal size={15} />
            Agent 接入
          </h2>
          <p>控制代码图谱是否对 Agent 开放；设置对所有工作区生效。</p>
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
              <span className="cg-set-state is-quiet">按符号取用</span>
            </strong>
            <span>
              依赖图与符号索引用于页面可视化、修改影响面分析与按需检索；Agent 需要时自己调用 <code>code_search</code>、<code>code_references</code>、<code>code_impact</code>、<code>code_context</code> 定位代码。
            </span>
          </div>
          <Waypoints size={15} className="cg-set-glyph" aria-hidden="true" />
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
              <strong>按需检索</strong>需要了解哪段代码，就让工具按符号去找哪段；依赖图与符号索引用于可视化、影响面分析与按需检索。
            </span>
          </li>
          <li>
            <Link2 size={12} aria-hidden="true" />
            <span>
              用 <code>code_search</code>、<code>code_references</code>、<code>code_impact</code>、<code>code_context</code> 按符号定位、追踪引用、评估修改影响面与取用上下文片段。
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
        </div>
      </div>
    </section>
  );
}
