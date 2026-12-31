import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Info,
  Loader2,
  Minus,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { DeliveryAction, TaskDeliveryView, TaskOutcomeView } from '../../types';
import { Badge, Button, ConfirmDialog } from '../ui';
import { cx } from '../../lib/cx';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 交付时间戳：MM-DD HH:mm（本地时区）。 */
export function fmtDeliveryTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function shortHash(commit: string | null | undefined): string {
  return commit ? commit.slice(0, 8) : '';
}

const ACTION_LABEL: Record<DeliveryAction, string> = {
  commit: '提交',
  merge: '合并',
  push: '推送',
};

const ACTION_BUTTON_LABEL: Record<DeliveryAction, string> = {
  commit: '提交并保留分支',
  merge: '合并到基线',
  push: '推送到远端',
};

/** 进行中的交付状态：此时按钮一律禁用，并展示进度文案。 */
const ACTIVE_DELIVERY_STATUSES: ReadonlySet<TaskDeliveryView['status']> = new Set([
  'pending',
  'committing',
  'merging',
  'pushing',
  'resolving',
]);

/** 最近一次交付动作是否仍在进行中（pending / committing / merging / pushing / resolving）。 */
export function isDeliveryInProgress(delivery: TaskDeliveryView | null | undefined): boolean {
  return !!delivery && ACTIVE_DELIVERY_STATUSES.has(delivery.status);
}

const HABIT_SOURCE_LABEL: Record<TaskOutcomeView['habit']['source'], string> = {
  workspace: '工作区设置',
  agents_md: '工作区 AGENTS.md',
  none: '未约定',
};

type DeliveryTone = 'idle' | 'done' | 'active' | 'failed' | 'skipped';

interface DeliverySummary {
  tone: DeliveryTone;
  label: string;
  title: string;
  /** 进行中的动作（用于旋转图标）。 */
  spinning: boolean;
}

/** 合并冲突涉及的文件（过滤空值）。 */
export function conflictFilesOf(delivery: TaskDeliveryView | null | undefined): string[] {
  return (delivery?.conflictFiles ?? []).map((f) => String(f).trim()).filter(Boolean);
}

/** 「正在解决合并冲突（第 N 次）」文案；次数缺失时退化为「正在解决合并冲突」。 */
function resolvingLabel(delivery: TaskDeliveryView | null | undefined): string {
  const n = delivery?.conflictAttempts;
  return typeof n === 'number' && n > 0 ? `正在解决合并冲突（第 ${n} 次）` : '正在解决合并冲突';
}

/** 冲突文件说明行；无文件时返回空串。 */
function conflictFilesLine(files: string[]): string {
  return files.length > 0 ? `冲突文件：${files.join('、')}` : '';
}

/** failed 且是合并动作 + 有冲突文件：合并冲突失败。 */
function isMergeConflictFailure(delivery: TaskDeliveryView | null | undefined): boolean {
  return !!delivery && delivery.status === 'failed' && delivery.action === 'merge' && conflictFilesOf(delivery).length > 0;
}

/**
 * 把「最近一次交付动作」的事实翻译成一句话：
 * 已完成未交付 / 正在提交·合并·推送 / 正在解决合并冲突 / 已提交 / 已合并 / 已推送 / 交付失败 / 合并冲突 / 无需交付。
 * 交付只是「成果与交付」里由用户按需触发的动作，不再是一个任务阶段：验收通过后任务即为已完成。
 */
function summarizeDelivery(
  delivery: TaskDeliveryView | null | undefined,
  acceptedAt?: number | null,
): DeliverySummary | null {
  const base = delivery?.baseBranch || '基线分支';
  const branch = delivery?.branch || '任务分支';
  if (!delivery) {
    if (!acceptedAt) return null;
    return {
      tone: 'idle',
      label: '已完成 · 未交付',
      title: '验收通过后任务即为已完成，不执行 git 操作；代码仍保留在任务分支 / 工作树，提交 / 合并 / 推送由用户或总控按需触发',
      spinning: false,
    };
  }
  switch (delivery.status) {
    case 'committing':
      return { tone: 'active', label: '正在提交…', title: '正在把任务工作区的改动提交到任务分支', spinning: true };
    case 'merging':
      return { tone: 'active', label: '正在合并…', title: `正在把 ${branch} 合并到 ${base}`, spinning: true };
    case 'pushing':
      return { tone: 'active', label: '正在推送…', title: '正在推送到远端 origin', spinning: true };
    case 'pending':
      return { tone: 'active', label: '正在交付…', title: '交付动作已开始', spinning: true };
    case 'resolving': {
      const files = conflictFilesOf(delivery);
      const filesLine = conflictFilesLine(files);
      return {
        tone: 'active',
        label: resolvingLabel(delivery),
        title: [
          `正在自动解决 ${branch} 合并到 ${base} 时的冲突（${resolvingLabel(delivery)}）`,
          filesLine,
          '完成后会继续合并，无需操作',
        ]
          .filter(Boolean)
          .join('；'),
        spinning: true,
      };
    }
    case 'failed': {
      if (isMergeConflictFailure(delivery)) {
        const files = conflictFilesOf(delivery);
        const err = delivery.error?.trim();
        return {
          tone: 'failed',
          label: '合并冲突，交付失败',
          title: [
            `合并到 ${base} 时出现冲突，自动解决未成功（${files.length} 个冲突文件）`,
            `冲突文件：${files.join('、')}`,
            err || null,
          ]
            .filter(Boolean)
            .join('；'),
          spinning: false,
        };
      }
      return {
        tone: 'failed',
        label: '交付失败',
        title: delivery.error?.trim() || `${ACTION_LABEL[delivery.action ?? 'commit'] ?? '交付'}失败`,
        spinning: false,
      };
    }
    case 'skipped':
      return {
        tone: 'skipped',
        label: '已完成 · 无改动',
        title: '工作区没有可交付的改动',
        spinning: false,
      };
    case 'done':
    default:
      if (delivery.pushedAt) {
        return {
          tone: 'done',
          label: '已推送',
          title: `已推送到远端 origin${delivery.commit ? ` ${delivery.commit}` : ''}`,
          spinning: false,
        };
      }
      if (delivery.mergedAt || delivery.mergeCommit) {
        return {
          tone: 'done',
          label: '已合并',
          title: `已合并到 ${base}${delivery.mergeCommit ? ` ${delivery.mergeCommit}` : ''}（未推送到远端）`,
          spinning: false,
        };
      }
      if (delivery.commit) {
        return {
          tone: 'done',
          label: '已提交',
          title: `已提交到 ${branch}${delivery.commit ? ` ${delivery.commit}` : ''}（未合并、未推送）`,
          spinning: false,
        };
      }
      return {
        tone: 'idle',
        label: '已完成 · 未交付',
        title: '验收通过后任务即为已完成，不执行 git 操作；代码仍保留在任务分支 / 工作树，提交 / 合并 / 推送由用户或总控按需触发',
        spinning: false,
      };
  }
}

export interface DeliveryChipProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
}

/** 任务头部的小型交付状态徽标（仅在有验收或交付记录时渲染）。 */
export function DeliveryChip({ delivery, acceptedAt }: DeliveryChipProps) {
  const info = summarizeDelivery(delivery, acceptedAt);
  if (!info) return null;
  return (
    <span className={cx('task-delivery-chip', `is-${info.tone}`)} title={info.title}>
      {info.spinning ? (
        <Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />
      ) : info.tone === 'failed' ? (
        <AlertTriangle size={11} aria-hidden="true" />
      ) : info.tone === 'done' ? (
        <CheckCircle2 size={11} aria-hidden="true" />
      ) : null}
      <span>{info.label}</span>
    </span>
  );
}

export interface DeliveryStatusBadgeProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
}

/** 概览「此刻」卡片右上角的交付状态徽章：与头部徽标同一套语义。 */
export function DeliveryStatusBadge({ delivery, acceptedAt }: DeliveryStatusBadgeProps) {
  const info = summarizeDelivery(delivery, acceptedAt);
  if (!info) return null;
  const variant =
    info.tone === 'done' ? 'success' : info.tone === 'failed' ? 'danger' : info.tone === 'active' ? 'accent' : 'neutral';
  const icon = info.spinning ? (
    <Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />
  ) : info.tone === 'failed' ? (
    <AlertTriangle size={11} aria-hidden="true" />
  ) : info.tone === 'done' ? (
    <CheckCircle2 size={11} aria-hidden="true" />
  ) : info.tone === 'skipped' ? (
    <Minus size={11} aria-hidden="true" />
  ) : undefined;
  return (
    <Badge variant={variant} icon={icon} title={info.title}>
      {info.label}
    </Badge>
  );
}

interface Fact {
  key: string;
  label: string;
  value: string;
  mono?: boolean;
  title?: string;
  tone?: 'ok' | 'warn' | 'muted';
}

function Facts({ items }: { items: Fact[] }) {
  if (items.length === 0) return null;
  return (
    <dl className="task-outcome-facts">
      {items.map((it) => (
        <div key={it.key} className="task-outcome-fact">
          <dt>{it.label}</dt>
          <dd className={cx(it.mono && 'is-mono', it.tone && `is-${it.tone}`)} title={it.title}>
            {it.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 代码位置：分支 → 基线、worktree / 工作目录、dirty、改动统计、领先基线提交数、是否有 origin。 */
function CodeLocationBlock({ outcome }: { outcome: TaskOutcomeView }) {
  const git = outcome.git;
  if (!git) {
    return (
      <div className="task-outcome-block">
        <div className="task-outcome-block-head">
          <GitBranch size={13} aria-hidden="true" /> 代码位置
        </div>
        <p className="task-outcome-note">
          <Info size={13} aria-hidden="true" />
          当前工作区不是 Git 仓库（或尚无提交），无法执行提交、合并或推送；改动直接保存在工作区目录里。
        </p>
      </div>
    );
  }
  const route = git.branch && git.baseBranch && git.branch !== git.baseBranch ? `${git.branch} → ${git.baseBranch}` : git.branch || git.baseBranch;
  const items: Fact[] = [
    { key: 'route', label: '分支 → 基线', value: route || '—', mono: true, title: route },
    {
      key: 'worktree',
      label: '工作树',
      value: git.worktreePath ? git.worktreePath : '直接工作区（无独立 worktree）',
      mono: !!git.worktreePath,
      title: git.worktreePath ?? git.workDir,
    },
    {
      key: 'workdir',
      label: '工作目录',
      value: git.workDirExists ? git.workDir : `${git.workDir}（已不存在）`,
      mono: true,
      tone: git.workDirExists ? undefined : 'warn',
      title: git.workDir,
    },
    {
      key: 'dirty',
      label: '工作区',
      value: git.dirty ? '有未提交改动' : '干净',
      tone: git.dirty ? 'warn' : 'ok',
    },
    {
      key: 'ahead',
      label: '领先基线',
      value: `${git.commitsAhead} 个提交`,
      title: `相对 ${git.baseBranch} 领先 ${git.commitsAhead} 个提交`,
    },
    {
      key: 'origin',
      label: '远端 origin',
      value: git.hasOrigin ? '已配置' : '未配置',
      tone: git.hasOrigin ? 'ok' : 'muted',
      title: git.hasOrigin ? '可推送到 origin' : '没有 origin 远端，无法推送',
    },
  ];
  return (
    <div className="task-outcome-block">
      <div className="task-outcome-block-head">
        <GitBranch size={13} aria-hidden="true" /> 代码位置
      </div>
      <Facts items={items} />
      <p className="task-outcome-diffstat">
        <span>
          改动 <strong>{git.filesChanged}</strong> 个文件
        </span>
        <span className="is-add">+{git.insertions}</span>
        <span className="is-del">-{git.deletions}</span>
      </p>
    </div>
  );
}

/** 验证证据：最近一次只读验证的轮次、结论、摘要与命令退出码。 */
function VerificationBlock({ outcome }: { outcome: TaskOutcomeView }) {
  const v = outcome.verification;
  if (!v) return null;
  return (
    <div className="task-outcome-block">
      <div className="task-outcome-block-head">
        <ShieldCheck size={13} aria-hidden="true" /> 验证证据
        <span className={cx('task-outcome-verdict', v.passed ? 'is-pass' : 'is-fail')}>
          {v.passed ? '通过' : '未通过'}
        </span>
      </div>
      <p className="task-outcome-meta">
        第 {v.round} 轮{v.verifiedAt ? ` · ${fmtDeliveryTime(v.verifiedAt)}` : ''}
      </p>
      {v.summary && <p className="task-outcome-summary">{v.summary}</p>}
      {v.commands.length > 0 && (
        <ul className="task-outcome-commands">
          {v.commands.map((c, i) => (
            <li key={i}>
              <code title={c.command}>{c.command}</code>
              <span className={cx('task-outcome-exit', c.exitCode === 0 ? 'is-ok' : 'is-fail')}>
                {c.exitCode === null ? '无退出码' : `退出码 ${c.exitCode}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 工作区 git 习惯：来源 + 约定文本 + 是否授权合并/推送。 */
function HabitBlock({ outcome }: { outcome: TaskOutcomeView }) {
  const habit = outcome.habit;
  return (
    <div className="task-outcome-block">
      <div className="task-outcome-block-head">
        <GitCommitHorizontal size={13} aria-hidden="true" /> 工作区 git 习惯
        <span className="task-outcome-habit-source">{HABIT_SOURCE_LABEL[habit.source] ?? habit.source}</span>
      </div>
      {habit.text ? (
        <pre className="task-outcome-habit-text">{habit.text}</pre>
      ) : (
        <p className="task-outcome-note">
          <Info size={13} aria-hidden="true" />
          工作区没有约定 git 习惯：合并与推送前会先询问你（可在工作区设置或 AGENTS.md 里写明）。
        </p>
      )}
      <p className="task-outcome-meta">
        合并：{habit.allowsMerge ? '已授权，可直接合并' : '未授权，执行前会先确认'} · 推送：
        {habit.allowsPush ? '已授权，可直接推送' : '未授权，执行前会先确认'}
      </p>
    </div>
  );
}

/** 最近一次交付动作的事实与错误。 */
function DeliveryBlock({
  delivery,
  actionError,
}: {
  delivery: TaskDeliveryView | null | undefined;
  actionError?: string | null;
}) {
  if (!delivery && !actionError) return null;
  const items: Fact[] = [];
  if (delivery) {
    const action = delivery.action ? ACTION_LABEL[delivery.action] : null;
    const summary = summarizeDelivery(delivery);
    items.push({
      key: 'action',
      label: '最近动作',
      value: `${action ? `${action} · ` : ''}${summary?.label ?? delivery.status}`,
      tone: delivery.status === 'failed' || delivery.status === 'resolving' ? 'warn' : undefined,
      title: summary?.title ?? delivery.error ?? undefined,
    });
    if (delivery.status === 'resolving') {
      const attempts = delivery.conflictAttempts;
      items.push({
        key: 'conflictAttempts',
        label: '自动解决冲突',
        value: typeof attempts === 'number' && attempts > 0 ? `第 ${attempts} 次进行中` : '进行中',
        tone: 'warn',
      });
    }
    const conflictFiles = conflictFilesOf(delivery);
    if (conflictFiles.length > 0 && (delivery.status === 'resolving' || delivery.status === 'failed')) {
      items.push({
        key: 'conflictFiles',
        label: '冲突文件',
        value:
          conflictFiles.length > 3
            ? `${conflictFiles.slice(0, 3).join('、')} 等 ${conflictFiles.length} 个`
            : conflictFiles.join('、'),
        mono: conflictFiles.length <= 3,
        tone: 'warn',
        title: conflictFiles.join('\n'),
      });
    }
    if (delivery.commit) {
      items.push({ key: 'commit', label: '提交', value: shortHash(delivery.commit), mono: true, title: delivery.commit });
    }
    if (delivery.mergeCommit) {
      items.push({
        key: 'merge',
        label: '合并提交',
        value: shortHash(delivery.mergeCommit),
        mono: true,
        title: delivery.mergeCommit,
      });
    }
    if (delivery.mergedAt) items.push({ key: 'mergedAt', label: '合并时间', value: fmtDeliveryTime(delivery.mergedAt) });
    if (delivery.pushedAt) items.push({ key: 'pushedAt', label: '推送时间', value: fmtDeliveryTime(delivery.pushedAt) });
    if (delivery.updatedAt) items.push({ key: 'updatedAt', label: '更新于', value: fmtDeliveryTime(delivery.updatedAt) });
  }
  return (
    <div className="task-outcome-block">
      <div className="task-outcome-block-head">
        <GitMerge size={13} aria-hidden="true" /> 最近交付
      </div>
      <Facts items={items} />
      {delivery?.status === 'resolving' && (
        <p className="task-outcome-note">
          <Loader2 size={13} className="task-delivery-spin" aria-hidden="true" />
          {resolvingLabel(delivery)}：大模型正在自动解决合并冲突，完成后会继续合并，无需操作。
        </p>
      )}
      {isMergeConflictFailure(delivery) && (
        <p className="task-outcome-note is-warn">
          <AlertTriangle size={13} aria-hidden="true" />
          合并冲突未能自动解决：请查看冲突文件，在工作区处理好或直接点击「合并到基线」重试；也可以在「与 AI 对话」里继续反馈。
        </p>
      )}
      {delivery?.error && delivery.status === 'failed' && (
        <pre className="task-delivery-error">{delivery.error.trim() || '交付动作失败，未返回错误详情。'}</pre>
      )}
      {actionError && (
        <pre className="task-delivery-error" role="alert">
          {actionError}
        </pre>
      )}
    </div>
  );
}

export interface TaskOutcomePanelProps {
  outcome: TaskOutcomeView | null | undefined;
  loading?: boolean;
  /** 加载 outcome 失败的原因。 */
  error?: string | null;
  /** 正在执行的交付动作；null 表示空闲。 */
  busyAction?: DeliveryAction | null;
  /** 最近一次交付动作未能启动 / 请求失败的原因。 */
  actionError?: string | null;
  /** 触发按需交付动作；commit 无需确认，merge / push 未获授权时 confirmed 为 true。 */
  onDeliver: (action: DeliveryAction, confirmed: boolean) => void;
  onRefresh?: () => void;
  /** preview：待验收时提前查看成果；completed：验收通过（已完成）后的成果与交付。 */
  mode?: 'preview' | 'completed';
}

/**
 * 「成果与交付」面板：先给事实（代码在哪、改了多少、验证证据、工作区 git 习惯、最近交付记录），
 * 再给用户按需触发的三个独立动作：提交并保留分支 / 合并到基线 / 推送到远端。
 * 验收本身不做任何 git 操作；未获工作区约定授权的合并与推送先弹确认。
 */
export function TaskOutcomePanel({
  outcome,
  loading,
  error,
  busyAction,
  actionError,
  onDeliver,
  onRefresh,
  mode = 'completed',
}: TaskOutcomePanelProps) {
  const [confirmAction, setConfirmAction] = useState<DeliveryAction | null>(null);
  const git = outcome?.git ?? null;
  const delivery = outcome?.delivery ?? null;
  const deliveryActive = isDeliveryInProgress(delivery);
  const busy = !!busyAction || deliveryActive;
  const canOperate = !!git && git.workDirExists;
  const sameBranch = !!git && !!git.branch && git.branch === git.baseBranch;

  const needsConfirm = (action: DeliveryAction): boolean => {
    if (!outcome) return false;
    if (action === 'merge') return !outcome.habit.allowsMerge;
    if (action === 'push') return !outcome.habit.allowsPush;
    return false;
  };

  const request = (action: DeliveryAction) => {
    if (busy || !canOperate) return;
    if (action !== 'commit' && needsConfirm(action)) {
      setConfirmAction(action);
      return;
    }
    // 未弹确认的直接触发不带 confirmed：若工作区习惯实际未授权，后端会拒绝而不是绕过确认。
    onDeliver(action, false);
  };

  // 进行中：优先展示后端交付状态（pending / committing / merging / pushing / resolving）；
  // 请求刚发出、状态尚未回到面板时用已点击的动作兜底。
  const deliveryInfo = deliveryActive ? summarizeDelivery(delivery, outcome?.acceptedAt) : null;
  const busyLabel = deliveryInfo?.label ?? (busyAction ? `${ACTION_BUTTON_LABEL[busyAction]}进行中…` : '');
  const busyDetail = deliveryInfo?.title ?? (busyAction ? '请求已发出，正在等待 git 动作完成，请稍候…' : '');

  const habitLabel = HABIT_SOURCE_LABEL[outcome?.habit.source ?? 'none'] ?? '未约定';
  const habitPrefix =
    outcome?.habit.source === 'none'
      ? '工作区未约定 git 交付习惯'
      : `工作区 git 交付习惯（${habitLabel}）未授权该动作`;

  const confirmText = (() => {
    if (!confirmAction || !git) return '';
    const base = git.baseBranch || '基线分支';
    const branch = git.branch || '任务分支';
    if (confirmAction === 'merge') {
      return `${habitPrefix}，合并前需要你确认：会在本地把 ${branch} 合并进 ${base}，不会推送到远端，也不会删除任务工作树与分支。`;
    }
    const merged = !!delivery && (!!delivery.mergedAt || !!delivery.mergeCommit || sameBranch);
    return `${habitPrefix}，推送前需要你确认：会把 ${merged ? base : branch} 推送到远端 origin，远端分支会被更新。`;
  })();

  const disableReason = (action: DeliveryAction): string | null => {
    if (!git) return '当前工作区不是 Git 仓库，无法执行 git 操作';
    if (!git.workDirExists) return '任务工作目录已不存在，无法执行 git 操作';
    if (action === 'merge' && sameBranch) return `代码已在基线分支 ${git.baseBranch} 上，无需合并`;
    if (action === 'push' && !git.hasOrigin) return '未配置远端 origin，无法推送';
    return null;
  };

  return (
    <div className={cx('task-outcome', `is-${mode}`)} aria-live="polite" aria-busy={busy || undefined}>
      <div className="task-outcome-head">
        <span className="task-outcome-eyebrow">
          {mode === 'preview' ? '成果预览' : '成果与交付'}
        </span>
        {onRefresh && (
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw size={12} className={loading ? 'task-delivery-spin' : undefined} aria-hidden="true" />}
            disabled={!!loading}
            onClick={onRefresh}
          >
            刷新技术事实
          </Button>
        )}
      </div>

      {!outcome && loading && (
        <p className="task-outcome-pending">
          <Loader2 size={13} className="task-delivery-spin" aria-hidden="true" /> 正在读取代码位置与改动概况…
        </p>
      )}

      {!outcome && !loading && error && (
        <div className="task-outcome-block" role="alert">
          <p className="task-outcome-note is-warn">
            <AlertTriangle size={13} aria-hidden="true" /> 读取成果信息失败：{error}
          </p>
        </div>
      )}

      {outcome && (
        <>
          <CodeLocationBlock outcome={outcome} />
          <VerificationBlock outcome={outcome} />
          <HabitBlock outcome={outcome} />
          <DeliveryBlock delivery={delivery} actionError={actionError} />

          <p className="task-outcome-hint">
            {mode === 'preview'
              ? '接受交付只标记任务完成，不会执行任何 git 操作；代码保留在任务分支 / 工作树。提交 / 合并 / 推送由下方按钮或总控按需触发。'
              : '验收通过后任务即为「已完成」；提交只写入任务分支并保留工作树，合并与推送需要由下方按钮或总控单独触发，失败可随时重试。'}
          </p>

          {git && (
            <>
              <div className="task-outcome-actions" role="group" aria-label="git 交付动作">
                {(['commit', 'merge', 'push'] as DeliveryAction[]).map((action) => {
                  const reason = disableReason(action);
                  const icon =
                    action === 'commit' ? (
                      <GitCommitHorizontal size={13} aria-hidden="true" />
                    ) : action === 'merge' ? (
                      <GitMerge size={13} aria-hidden="true" />
                    ) : (
                      <Upload size={13} aria-hidden="true" />
                    );
                  const title = reason
                    ? reason
                    : busy
                      ? busyLabel || '交付动作进行中'
                      : needsConfirm(action)
                        ? '未获工作区约定授权，点击后会先弹确认'
                        : undefined;
                  return (
                    <Button
                      key={action}
                      variant={action === 'commit' ? 'primary' : 'secondary'}
                      size="sm"
                      icon={icon}
                      loading={busyAction === action}
                      disabled={busy || !!reason}
                      title={title}
                      onClick={() => request(action)}
                    >
                      {ACTION_BUTTON_LABEL[action]}
                    </Button>
                  );
                })}
              </div>
              {busy && (
                <p className="task-outcome-note" role="status">
                  <Loader2 size={13} className="task-delivery-spin" aria-hidden="true" />
                  <span>
                    {busyLabel}
                    {busyDetail ? `：${busyDetail}` : ''}
                  </span>
                </p>
              )}
              {git.hasOrigin === false && (
                <p className="task-outcome-note">
                  <Info size={13} aria-hidden="true" />
                  当前仓库没有配置远端 origin，「推送到远端」不可用；提交与合并仍可用于本地代码。
                </p>
              )}
            </>
          )}
        </>
      )}

      <ConfirmDialog
        open={!!confirmAction}
        title={confirmAction === 'merge' ? '确认合并到基线分支？' : '确认推送到远端？'}
        description={confirmText}
        confirmLabel={confirmAction ? ACTION_BUTTON_LABEL[confirmAction] : '确认'}
        danger={confirmAction === 'push'}
        onClose={() => setConfirmAction(null)}
        onConfirm={() => {
          const action = confirmAction;
          setConfirmAction(null);
          if (action) onDeliver(action, true);
        }}
      />
    </div>
  );
}
