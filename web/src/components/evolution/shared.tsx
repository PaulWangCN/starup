import type { ReactNode } from 'react';
import type {
  EvolutionMetrics,
  EvolutionPreferenceCategory,
  EvolutionPreferenceStatus,
  EvolutionPreferenceSource,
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
  proposal: '历史提案启用',
};
export const PREF_STATUS_LABELS: Record<EvolutionPreferenceStatus, string> = {
  active: '生效中',
  candidate: '待采纳',
  archived: '已归档',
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

/** 指标条：一次通过率 / 平均返工 / 失败率 / 每交付成本。 */
export function MetricsStrip({ metrics }: { metrics: EvolutionMetrics }) {
  const items: Array<{ label: string; value: string; hint: string }> = [
    {
      label: '一次通过率',
      value: fmtPct(metrics.passRate),
      hint: metrics.deliveredCount > 0 ? `${metrics.deliveredCount} 个已验收任务` : '还没有已验收任务',
    },
    {
      label: '平均返工',
      value: fmtNum(metrics.avgReworks),
      hint: metrics.reworkRate !== null ? `返工率 ${fmtPct(metrics.reworkRate)}` : '暂无返工记录',
    },
    {
      label: '失败率',
      value: fmtPct(metrics.failureRate),
      hint: `${metrics.failedCount} 个失败 / ${metrics.sampleCount} 个终态任务`,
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
          <strong className="evo-metric-value">{it.value}</strong>
          <span className="evo-metric-hint">{it.hint}</span>
        </div>
      ))}
    </div>
  );
}
