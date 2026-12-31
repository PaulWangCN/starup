import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Clock, CornerDownRight, Loader2, Pencil, X } from 'lucide-react';
import { cx } from '../../lib/cx';
import { useToast } from '../ToastProvider';
import {
  canMoveQueuedMessage,
  queueItemActionLabel,
  queueItemBlocked,
  queueItemBusy,
  queueItemFailed,
  queueItemSummary,
} from '../../lib/taskChatQueue';

/** 排队消息的最小结构（对话页与任务页各自携带的附件类型不同，组件只读数量）。 */
export interface QueuedMessageLike {
  id: string;
  text: string;
  attachments: ReadonlyArray<unknown>;
}

export interface QueuedMessagesProps<T extends QueuedMessageLike> {
  items: ReadonlyArray<T>;
  /** 额外容器类名（任务页加 `task-chat-queue` 适配窄布局） */
  className?: string;
  steeringId: string | null;
  autoSendingId: string | null;
  /** 自动发送失败集合（本轮跳过自动重试的排队项） */
  failedIds: ReadonlySet<string>;
  /** 点击排队项立即插话 */
  onSteer: (id: string) => void;
  /** 移除排队项 */
  onRemove: (id: string) => void;
  /** 上移 / 下移一位（-1 上移，+1 下移），调整自动发送与插话顺序 */
  onMove: (id: string, direction: -1 | 1) => void;
  /** 保存编辑后的文本；返回 false 表示拒绝（保持编辑态） */
  onEdit: (id: string, text: string) => boolean | void;
}

/**
 * 运行中排队消息列表（对话页与任务页共用）：点击排队项立即插话；每条可上移 / 下移调整发送顺序，
 * 也可内联编辑文本（Enter 保存、Esc 取消）。在途（插话中 / 自动发送中）的排队项不可移动、编辑或移除。
 */
export function QueuedMessages<T extends QueuedMessageLike>({
  items,
  className,
  steeringId,
  autoSendingId,
  failedIds,
  onSteer,
  onRemove,
  onMove,
  onEdit,
}: QueuedMessagesProps<T>) {
  const toast = useToast();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  // 正在编辑的排队项被自动发送 / 插话 / 移除后退出编辑态，避免编辑草稿悬空。
  useEffect(() => {
    if (editingId && !items.some((q) => q.id === editingId)) {
      setEditingId(null);
      setDraft('');
    }
  }, [items, editingId]);

  if (items.length === 0) return null;

  const startEdit = (item: QueuedMessageLike) => {
    if (queueItemBusy(item.id, steeringId, autoSendingId)) return;
    setEditingId(item.id);
    setDraft(item.text);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft('');
  };

  const commitEdit = (id: string) => {
    if (!draft.trim()) {
      toast.error('排队消息内容不能为空');
      return;
    }
    if (onEdit(id, draft) === false) return;
    setEditingId(null);
    setDraft('');
  };

  return (
    <div className={cx('chat-queue', className)} role="region" aria-label="排队待发送消息">
      <div className="chat-queue-head">
        <Clock size={12} aria-hidden="true" />
        <span className="chat-queue-title">排队消息（{items.length}）</span>
        <span className="chat-queue-sub">
          当前运行结束后按顺序自动发送；点击排队项可立即插话，↑↓ 调整顺序，可编辑内容
        </span>
      </div>
      <ul className="chat-queue-list">
        {items.map((item) => {
          const busy = queueItemBusy(item.id, steeringId, autoSendingId);
          const blocked = queueItemBlocked(steeringId, autoSendingId);
          const failed = queueItemFailed(item.id, failedIds, busy);
          const summary = queueItemSummary(item.text);
          if (editingId === item.id) {
            return (
              <li key={item.id} className="chat-queue-item is-editing">
                <div className="chat-queue-edit">
                  <textarea
                    className="chat-queue-edit-input"
                    value={draft}
                    rows={2}
                    autoFocus
                    aria-label="编辑排队消息"
                    placeholder="修改这条排队消息的内容"
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        commitEdit(item.id);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEdit();
                      }
                    }}
                  />
                  <div className="chat-queue-edit-actions">
                    <button
                      type="button"
                      className="chat-queue-edit-btn is-primary"
                      onClick={() => commitEdit(item.id)}
                      title="保存修改（Enter）"
                    >
                      保存
                    </button>
                    <button type="button" className="chat-queue-edit-btn" onClick={cancelEdit} title="取消（Esc）">
                      取消
                    </button>
                  </div>
                </div>
              </li>
            );
          }
          const canUp = !busy && canMoveQueuedMessage(items, item.id, -1);
          const canDown = !busy && canMoveQueuedMessage(items, item.id, 1);
          return (
            <li key={item.id} className={cx('chat-queue-item', busy && 'is-busy', failed && 'is-failed')}>
              <button
                type="button"
                className="chat-queue-main"
                onClick={() => onSteer(item.id)}
                disabled={busy || blocked}
                title="立即发送给正在运行的总控，不等待本轮结束"
                aria-label={`立即插话：${summary || '（仅附件）'}`}
              >
                <CornerDownRight size={13} aria-hidden="true" className="chat-queue-steer-icon" />
                <span className="chat-queue-text">{summary || '（仅附件）'}</span>
                {item.attachments.length > 0 && (
                  <span className="chat-queue-attachments">附件 {item.attachments.length}</span>
                )}
                <span className="chat-queue-action">
                  {busy && <Loader2 size={12} className="spin" aria-hidden="true" />}
                  {queueItemActionLabel({
                    steering: steeringId === item.id,
                    autoSending: autoSendingId === item.id,
                    failed,
                  })}
                </span>
              </button>
              <div className="chat-queue-tools">
                <button
                  type="button"
                  className="chat-queue-tool"
                  onClick={() => onMove(item.id, -1)}
                  disabled={!canUp}
                  title="上移（更早发送）"
                  aria-label="上移排队消息"
                >
                  <ArrowUp size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="chat-queue-tool"
                  onClick={() => onMove(item.id, 1)}
                  disabled={!canDown}
                  title="下移（更晚发送）"
                  aria-label="下移排队消息"
                >
                  <ArrowDown size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="chat-queue-tool"
                  onClick={() => startEdit(item)}
                  disabled={busy}
                  title="编辑这条排队消息"
                  aria-label="编辑排队消息"
                >
                  <Pencil size={12} aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                className="chat-queue-remove"
                onClick={() => onRemove(item.id)}
                disabled={busy}
                title="移除这条排队消息"
                aria-label="移除排队消息"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
