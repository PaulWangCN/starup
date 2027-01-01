import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import type { DeliveryAction, TaskDeliveryView } from '../../types';
import { cx } from '../../lib/cx';

const ACTION_LABEL: Record<DeliveryAction, string> = {
  commit: '提交',
  merge: '合并',
  push: '推送',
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
function conflictFilesOf(delivery: TaskDeliveryView | null | undefined): string[] {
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
 * 交付只是由总控按需触发的动作，不再是一个任务阶段：验收通过后任务即为已完成。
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
      title: '验收通过后任务即为已完成，不执行 git 操作；代码仍保留在任务分支 / 工作树，提交 / 合并 / 推送由总控按需触发',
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
        title: '验收通过后任务即为已完成，不执行 git 操作；代码仍保留在任务分支 / 工作树，提交 / 合并 / 推送由总控按需触发',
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
