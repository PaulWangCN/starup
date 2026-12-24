import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Image as ImageIcon, X } from 'lucide-react';
import { api } from '../../api';
import type { UiAttachment } from '../../types';
import { cx } from '../../lib/cx';
import { useDialogBehavior } from '../ui/dialog';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function imageLabel(attachment: UiAttachment): string {
  return attachment.name?.trim() || '用户上传的图片';
}

function AttachmentLightbox({
  attachment,
  onClose,
}: {
  attachment: UiAttachment;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [attachment.id]);

  useDialogBehavior(true, onClose, panelRef, 'first');

  const label = imageLabel(attachment);
  const sizeText = formatBytes(attachment.size);

  return createPortal(
    <div
      className="attachment-lightbox"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="attachment-lightbox-panel"
        role="dialog"
        aria-modal="true"
        aria-label={`查看大图：${label}`}
        tabIndex={-1}
      >
        <div className="attachment-lightbox-head">
          <div className="attachment-lightbox-meta">
            <ImageIcon size={14} aria-hidden="true" />
            <span className="attachment-lightbox-name" title={label}>
              {label}
            </span>
            {sizeText && <span className="attachment-lightbox-size">{sizeText}</span>}
          </div>
          <button
            type="button"
            className="attachment-lightbox-close"
            aria-label="关闭大图"
            title="关闭（Esc）"
            data-autofocus
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="attachment-lightbox-stage">
          {failed ? (
            <div className="attachment-lightbox-error" role="alert">
              <AlertCircle size={24} aria-hidden="true" />
              <span>图片加载失败，附件可能已被清理或暂时不可用</span>
            </div>
          ) : (
            <img
              className="attachment-lightbox-img"
              src={api.attachmentUrl(attachment.id)}
              alt={label}
              draggable={false}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * 用户消息内图片附件缩略图网格；点击任意缩略图打开可 Esc / 点遮罩关闭的大图查看器。
 */
export function MessageAttachments({ attachments }: { attachments: UiAttachment[] }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());

  const close = useCallback(() => setSelectedId(null), []);
  const selected = selectedId ? attachments.find((a) => a.id === selectedId) ?? null : null;

  useEffect(() => {
    // 附件列表刷新后，若被查看的图片已不存在则收起查看器。
    if (selectedId && !attachments.some((a) => a.id === selectedId)) setSelectedId(null);
  }, [attachments, selectedId]);

  if (!attachments || attachments.length === 0) return null;

  const layoutClass = attachments.length === 1 ? 'is-single' : attachments.length === 2 ? 'is-duo' : 'is-grid';

  const markFailed = (id: string) => {
    setFailedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  return (
    <>
      <div className={cx('msg-attachments', layoutClass)} role="group" aria-label={`图片附件 ${attachments.length} 张`}>
        {attachments.map((attachment, index) => {
          const failed = failedIds.has(attachment.id);
          const label = imageLabel(attachment);
          const alt = attachment.name?.trim() || `用户上传的图片 ${index + 1}`;
          return (
            <div
              key={attachment.id}
              className={cx('msg-attachment', failed && 'is-failed')}
            >
              {failed ? (
                <div className="msg-attachment-fallback" role="img" aria-label={`${alt} 加载失败`}>
                  <AlertCircle size={18} aria-hidden="true" />
                  <span>图片加载失败</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="msg-attachment-open"
                  aria-label={`查看大图：${label}`}
                  title="点击查看大图"
                  onClick={() => setSelectedId(attachment.id)}
                >
                  <img
                    className="msg-attachment-img"
                    src={api.attachmentUrl(attachment.id)}
                    alt={alt}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    onError={() => markFailed(attachment.id)}
                  />
                  <span className="msg-attachment-zoom" aria-hidden="true">
                    查看大图
                  </span>
                </button>
              )}
            </div>
          );
        })}
      </div>
      {selected && <AttachmentLightbox attachment={selected} onClose={close} />}
    </>
  );
}
