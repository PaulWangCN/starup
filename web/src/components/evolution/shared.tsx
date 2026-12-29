import type { ReactNode } from 'react';
import { ArrowDownRight, ArrowUpRight, Minus, RotateCcw, TriangleAlert } from 'lucide-react';
import type {
  EvolutionEvaluation,
  EvolutionMetrics,
  EvolutionPreferenceCategory,
  EvolutionPreferenceStatus,
  EvolutionPreferenceSource,
  EvolutionProposalKind,
  EvolutionProposalStatus,
  EvolutionVersion,
} from '../../evolutionApi';

export const CATEGORY_LABELS: Record<EvolutionPreferenceCategory, string> = {
  communication: '沟通表达',
  code_style: '代码风格',
  workflow: '工作流程',
  verification: '验证习惯',
  safety: '安全边界',
  general: '通用',
};
export const CATEGORY_ORDER: EvolutionPreferenceCategory[] = [
  'verification',
  'workflow',
  'code_style',
  'communication',
  'safety',
  'general',
];

export const SOURCE_LABELS: Record<EvolutionPreferenceSource, string> = {
  user: '你亲自设定',
  learned: '运行学习',
  proposal: '调优提案',
};
export const PREF_STATUS_LABELS: Record<EvolutionPreferenceStatus, string> = {
  active: '生效中',
  candidate: '待采纳',
  archived: '已归档',
};

export const KIND_LABELS: Record<EvolutionProposalKind, string> = {
  profile_prompt: '习惯提示',
  workflow: '工作流程',
  verification: '交付验证',
  autonomy: '自主权',
  model_route: '模型路由',
  context: '上下文',
};

export const PROPOSAL_STATUS_LABELS: Record<EvolutionProposalStatus, string> = {
  draft: '待决定',
  trial: '试用中',
  active: '已启用',
  rejected: '已忽略',
  rolled_back: '已回滚',
  superseded: '已被取代',
};

export const VERSION_STATUS_LABELS: Record<string, string> = {
  active: '当前生效',
  trial: '试用中',
  superseded: '已被取代',
  rolled_back: '已回滚',
};

export const EVAL_LABELS: Record<EvolutionEvaluation['status'], string> = {
  inconclusive: '无法判定',
  improving: '有改善',
  regressing: '出现回归',
  neutral: '无明显变化',
};

export function fmtPct(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

export function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return v.toFixed(digits);
}

export function fmtInt(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return String(Math.round(v));
}

export function fmtCost(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (v === 0) return '$0';
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

export function fmtTokens(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function fmtMinutes(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (v >= 60) return `${(v / 60).toFixed(1)}h`;
  return `${v.toFixed(1)}m`;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtShortTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtDay(day: string): string {
  // 后端以 YYYY-MM-DD 返回
  return day.length >= 10 ? day.slice(5).replace('-', '/') : day;
}

function signedPp(d: number | null | undefined): string {
  if (d === null || d === undefined || Number.isNaN(d)) return '—';
  const v = d * 100;
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}pp`;
}

function signedNum(d: number | null | undefined, digits = 2): string {
  if (d === null || d === undefined || Number.isNaN(d)) return '—';
  return `${d > 0 ? '+' : ''}${d.toFixed(digits)}`;
}

function signedRel(d: number | null | undefined, base: number | null | undefined): string {
  if (d === null || d === undefined || Number.isNaN(d)) return '—';
  if (base === null || base === undefined || Math.abs(base) < 1e-9) return signedNum(d, d !== 0 && Math.abs(d) < 0.01 ? 4 : 2);
  const pct = (d / base) * 100;
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

/** 评估里各指标的方向：true 表示变大是好事，false 表示变小是好事。 */
export function deltaGood(d: number | null | undefined, higherIsBetter: boolean): boolean | null {
  if (d === null || d === undefined || Number.isNaN(d) || Math.abs(d) < 1e-9) return null;
  return higherIsBetter ? d > 0 : d < 0;
}

export function Chip({
  tone = 'neutral',
  children,
  title,
}: {
  tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'line';
  children: ReactNode;
  title?: string;
}) {
  return (
    <span className={`evo-chip evo-chip-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function DeltaGlyph({ good }: { good: boolean | null }) {
  if (good === null) return <Minus size={12} strokeWidth={1.6} aria-hidden />;
  return good ? <ArrowDownRight size={12} strokeWidth={1.6} aria-hidden /> : <ArrowUpRight size={12} strokeWidth={1.6} aria-hidden />;
}

/** 试用版本效果评估：样本不足时如实说「无法判定」，回归时显著提示「建议回滚」。 */
export function EvoEvaluation({
  evaluation,
  onRollback,
  rollbackBusy = false,
  rollbackLabel = '回滚到试用前',
}: {
  evaluation: EvolutionEvaluation;
  onRollback?: () => void;
  rollbackBusy?: boolean;
  rollbackLabel?: string;
}) {
  const ev = evaluation;
  const statusTone = ev.status === 'improving' ? 'ok' : ev.status === 'regressing' ? 'danger' : 'neutral';
  const rows: Array<{ label: string; value: string; delta: string; good: boolean | null }> = [
    {
      label: '一次通过率',
      value: fmtPct(ev.trial.passRate),
      delta: signedPp(ev.deltas.passRate),
      good: deltaGood(ev.deltas.passRate, true),
    },
    {
      label: '失败率',
      value: fmtPct(ev.trial.failureRate),
      delta: signedPp(ev.deltas.failureRate),
      good: deltaGood(ev.deltas.failureRate, false),
    },
    {
      label: '平均返工',
      value: fmtNum(ev.trial.avgReworks),
      delta: signedNum(ev.deltas.avgReworks),
      good: deltaGood(ev.deltas.avgReworks, false),
    },
    {
      label: '每交付任务成本',
      value: fmtCost(ev.trial.avgCostPerDelivered),
      delta: signedRel(ev.deltas.avgCostPerDelivered, ev.baseline?.avgCostPerDelivered),
      good: deltaGood(ev.deltas.avgCostPerDelivered, false),
    },
    {
      label: '平均耗时',
      value: fmtMinutes(ev.trial.avgDurationMin),
      delta: signedRel(ev.deltas.avgDurationMin, ev.baseline?.avgDurationMin),
      good: deltaGood(ev.deltas.avgDurationMin, false),
    },
  ];
  return (
    <div className={`evo-eval evo-eval-${statusTone}`}>
      <div className="evo-eval-head">
        <Chip tone={statusTone}>{EVAL_LABELS[ev.status]}</Chip>
        <span className="evo-eval-samples">
          试用后样本 {ev.sampleSize} 个{ev.sampleSize < ev.minSamples ? `（至少需要 ${ev.minSamples} 个才可判定）` : ''} · 基线样本{' '}
          {ev.baselineSampleSize} 个
        </span>
      </div>
      {ev.status === 'inconclusive' && (
        <p className="evo-eval-note">
          {ev.reasons[0] ||
            (ev.baselineSampleSize === 0
              ? '应用前没有可用的基线样本，继续积累任务后再看效果。'
              : `试用期新终态任务还不足 ${ev.minSamples} 个，暂不下结论。`)}
        </p>
      )}
      {ev.baseline && (
        <div className="evo-eval-grid" role="table" aria-label="试用效果对比">
          <div className="evo-eval-row evo-eval-row-head" role="row">
            <span role="columnheader">指标</span>
            <span role="columnheader">基线</span>
            <span role="columnheader">试用后</span>
            <span role="columnheader">差值</span>
          </div>
          {rows.map((r) => (
            <div className="evo-eval-row" role="row" key={r.label}>
              <span role="cell">{r.label}</span>
              <span role="cell" className="evo-mono">
                {r.label === '一次通过率'
                  ? fmtPct(ev.baseline?.passRate)
                  : r.label === '失败率'
                    ? fmtPct(ev.baseline?.failureRate)
                    : r.label === '平均返工'
                      ? fmtNum(ev.baseline?.avgReworks)
                      : r.label === '每交付任务成本'
                        ? fmtCost(ev.baseline?.avgCostPerDelivered)
                        : fmtMinutes(ev.baseline?.avgDurationMin)}
              </span>
              <span role="cell" className="evo-mono">
                {r.value}
              </span>
              <span role="cell" className={`evo-mono evo-delta ${r.good === true ? 'is-good' : r.good === false ? 'is-bad' : ''}`}>
                <DeltaGlyph good={r.good} /> {r.delta}
              </span>
            </div>
          ))}
        </div>
      )}
      {(ev.regressions.length > 0 || ev.improvements.length > 0) && (
        <ul className="evo-eval-list">
          {ev.regressions.map((t) => (
            <li key={`r-${t}`} className="is-bad">
              {t}
            </li>
          ))}
          {ev.improvements.map((t) => (
            <li key={`i-${t}`} className="is-good">
              {t}
            </li>
          ))}
        </ul>
      )}
      {ev.recommendation === 'rollback' && (
        <div className="evo-eval-alert is-danger" role="alert">
          <TriangleAlert size={15} strokeWidth={1.8} aria-hidden />
          <div>
            <strong>建议回滚</strong>
            <p>试用版本的关键指标相对基线出现明显回归。StarUp 不会自动回滚，由你决定是否撤回。</p>
          </div>
          {onRollback && (
            <button type="button" className="evo-btn evo-btn-danger" disabled={rollbackBusy} onClick={onRollback}>
              <RotateCcw size={13} strokeWidth={1.7} aria-hidden /> {rollbackBusy ? '回滚中…' : rollbackLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 指标条：一次通过率 / 平均返工 / 失败率 / 每交付成本。 */
export function MetricsStrip({ metrics, baseline }: { metrics: EvolutionMetrics; baseline?: EvolutionMetrics | null }) {
  const items: Array<{ label: string; value: string; hint: string; delta?: string; good?: boolean | null }> = [
    {
      label: '一次通过率',
      value: fmtPct(metrics.passRate),
      hint: metrics.deliveredCount > 0 ? `${metrics.deliveredCount} 个已验收任务` : '还没有已验收任务',
      delta: baseline ? signedPp((metrics.passRate ?? 0) - (baseline.passRate ?? 0)) : undefined,
      good: baseline && metrics.passRate !== null && baseline.passRate !== null ? deltaGood(metrics.passRate - baseline.passRate, true) : null,
    },
    {
      label: '平均返工',
      value: fmtNum(metrics.avgReworks),
      hint: metrics.reworkRate !== null ? `返工率 ${fmtPct(metrics.reworkRate)}` : '暂无返工记录',
      delta: baseline ? signedNum((metrics.avgReworks ?? 0) - (baseline.avgReworks ?? 0)) : undefined,
      good: baseline && metrics.avgReworks !== null && baseline.avgReworks !== null ? deltaGood(metrics.avgReworks - baseline.avgReworks, false) : null,
    },
    {
      label: '失败率',
      value: fmtPct(metrics.failureRate),
      hint: `${metrics.failedCount} 个失败 / ${metrics.sampleCount} 个终态任务`,
      delta: baseline ? signedPp((metrics.failureRate ?? 0) - (baseline.failureRate ?? 0)) : undefined,
      good: baseline && metrics.failureRate !== null && baseline.failureRate !== null ? deltaGood(metrics.failureRate - baseline.failureRate, false) : null,
    },
    {
      label: '每交付任务成本',
      value: fmtCost(metrics.avgCostPerDelivered),
      hint:
        metrics.avgTokensPerDelivered !== null
          ? `约 ${fmtTokens(metrics.avgTokensPerDelivered)} tokens · 耗时 ${fmtMinutes(metrics.avgDurationMin)}`
          : '暂无用量账本数据',
    },
  ];
  return (
    <div className="evo-metrics">
      {items.map((it) => (
        <div className="evo-metric" key={it.label}>
          <span className="evo-metric-label">{it.label}</span>
          <div className="evo-metric-value-row">
            <strong className="evo-metric-value">{it.value}</strong>
            {it.delta && (
              <span className={`evo-metric-delta ${it.good === true ? 'is-good' : it.good === false ? 'is-bad' : ''}`}>
                <DeltaGlyph good={it.good ?? null} /> {it.delta}
              </span>
            )}
          </div>
          <span className="evo-metric-hint">{it.hint}</span>
        </div>
      ))}
    </div>
  );
}

/** 版本快照的简短说明（用于版本时间线）。 */
export function snapshotSummary(version: EvolutionVersion): string[] {
  const s = version.snapshot;
  const out: string[] = [];
  if (s.preferenceIds.length > 0) out.push(`生效偏好 ${s.preferenceIds.length} 条`);
  if (s.promptAdditions.length > 0) out.push(`补充提示词 ${s.promptAdditions.length} 条`);
  const keys = Object.keys(s.settings || {});
  if (keys.length > 0) out.push(`设置覆盖 ${keys.length} 项（${keys.join('、')}）`);
  if (out.length === 0) out.push('空快照（无偏好、无补充、无设置覆盖）');
  return out;
}

export { signedPp, signedNum, signedRel };
