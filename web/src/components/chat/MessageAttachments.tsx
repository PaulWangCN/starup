import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  BookmarkCheck,
  BookPlus,
  Download,
  FileText,
  Image as ImageIcon,
  Loader2,
  X,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type { UiAttachment } from '../../types';
import { cx } from '../../lib/cx';
import { useDialogBehavior } from '../ui/dialog';

/** 文本附件「存入知识库」按钮状态：idle → loading → done（新建）/ exists（已有并刷新）/ error（可重试）。 */
type DepositStatus = 'idle' | 'loading' | 'done' | 'exists' | 'error';
interface DepositState {
  status: DepositStatus;
  error?: string;
}

const DEPOSIT_LABEL: Record<DepositStatus, string> = {
  idle: '存入知识库',
  loading: '存入中…',
  done: '已存入',
  exists: '已存在',
  error: '重试存入',
};

function depositTitle(state: DepositState | undefined): string {
  switch (state?.status) {
    case 'loading':
      return '正在把这份文本附件存入知识库…';
    case 'done':
      return '已存入知识库，可在「知识库」页检索与查看';
    case 'exists':
      return '知识库已有该附件，已刷新为最新正文';
    case 'error':
      return state.error || '存入知识库失败，点击重试';
    default:
      return '把这份文本附件存入知识库，后续可检索与复用';
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function imageLabel(attachment: UiAttachment): string {
  return attachment.name?.trim() || '用户上传的图片';
}

function fileLabel(attachment: UiAttachment): string {
  return attachment.name?.trim() || '文本附件.txt';
}

function isTextAttachment(attachment: UiAttachment): boolean {
  return attachment.kind === 'text';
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

/** 文本附件预览：复用大图查看器的遮罩与面板骨架，读取服务端原文并支持下载。 */
function TextAttachmentPreview({
  attachment,
  onClose,
}: {
  attachment: UiAttachment;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useDialogBehavior(true, onClose, panelRef, 'first');

  useEffect(() => {
    setText(null);
    setFailed(false);
    const controller = new AbortController();
    let cancelled = false;
    void fetch(api.attachmentUrl(attachment.id), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const content = await response.text();
        if (!cancelled) setText(content);
      })
      .catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) return;
        setFailed(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attachment.id, attempt]);

  const label = fileLabel(attachment);
  const sizeText = formatBytes(attachment.size);
  const href = api.attachmentUrl(attachment.id);

  return createPortal(
    <div
      className="attachment-lightbox attachment-file-lightbox"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="attachment-lightbox-panel attachment-file-panel"
        role="dialog"
        aria-modal="true"
        aria-label={`查看文本附件：${label}`}
        tabIndex={-1}
      >
        <div className="attachment-lightbox-head">
          <div className="attachment-lightbox-meta">
            <FileText size={14} aria-hidden="true" />
            <span className="attachment-lightbox-name" title={label}>
              {label}
            </span>
            {sizeText && <span className="attachment-lightbox-size">{sizeText}</span>}
          </div>
          <button
            type="button"
            className="attachment-lightbox-close"
            aria-label="关闭文本附件预览"
            title="关闭（Esc）"
            data-autofocus
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="attachment-file-body">
          {failed ? (
            <div className="attachment-lightbox-error" role="alert">
              <AlertCircle size={24} aria-hidden="true" />
              <span>文本附件加载失败，附件可能已被清理或暂时不可用</span>
              <button
                type="button"
                className="attachment-file-retry"
                onClick={() => setAttempt((value) => value + 1)}
              >
                重试
              </button>
            </div>
          ) : text === null ? (
            <div className="attachment-file-loading" role="status" aria-live="polite">
              <Loader2 size={18} className="spin" aria-hidden="true" />
              <span>正在加载文本附件…</span>
            </div>
          ) : (
            <pre className="attachment-file-content" tabIndex={0} aria-label={`${label} 的文本内容`}>
              {text}
            </pre>
          )}
        </div>
        <div className="attachment-file-foot">
          <a className="attachment-file-download" href={href} download={label}>
            <Download size={14} aria-hidden="true" />
            下载文件
          </a>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * 用户消息内的附件：图片走缩略图网格 + 大图查看器，文本附件走文件卡片 + 文本预览对话框。
 * 两种附件同时存在时都能展示（图片网格在上、文本卡片在下）。
 */
export function MessageAttachments({ attachments }: { attachments: UiAttachment[] }) {
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [depositStates, setDepositStates] = useState<Record<string, DepositState>>({});
  const depositInflight = useRef<Set<string>>(new Set());

  const closeImage = useCallback(() => setSelectedImageId(null), []);
  const closeText = useCallback(() => setSelectedTextId(null), []);

  const depositAttachment = useCallback(async (attachment: UiAttachment) => {
    const id = attachment.id;
    if (depositInflight.current.has(id)) return;
    depositInflight.current.add(id);
    setDepositStates((prev) => ({ ...prev, [id]: { status: 'loading' } }));
    try {
      const res = await api.depositKnowledgeFromAttachment(id);
      setDepositStates((prev) => ({ ...prev, [id]: { status: res.created ? 'done' : 'exists' } }));
    } catch (e) {
      setDepositStates((prev) => ({ ...prev, [id]: { status: 'error', error: errMsg(e, '存入知识库失败') } }));
    } finally {
      depositInflight.current.delete(id);
    }
  }, []);

  const images = attachments.filter((attachment) => !isTextAttachment(attachment));
  const textFiles = attachments.filter((attachment) => isTextAttachment(attachment));

  const selectedImage = selectedImageId
    ? attachments.find((a) => a.id === selectedImageId && !isTextAttachment(a)) ?? null
    : null;
  const selectedText = selectedTextId
    ? attachments.find((a) => a.id === selectedTextId && isTextAttachment(a)) ?? null
    : null;

  useEffect(() => {
    // 附件列表刷新后，若被查看的附件已不存在或类型变化则收起查看器。
    if (selectedImageId && !attachments.some((a) => a.id === selectedImageId && !isTextAttachment(a))) {
      setSelectedImageId(null);
    }
    if (selectedTextId && !attachments.some((a) => a.id === selectedTextId && isTextAttachment(a))) {
      setSelectedTextId(null);
    }
  }, [attachments, selectedImageId, selectedTextId]);

  if (!attachments || attachments.length === 0) return null;
  if (images.length === 0 && textFiles.length === 0) return null;

  // 图片网格的布局类只按图片数量计算，不受文本附件影响。
  const layoutClass = images.length === 1 ? 'is-single' : images.length === 2 ? 'is-duo' : 'is-grid';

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
      {images.length > 0 && (
        <div className={cx('msg-attachments', layoutClass)} role="group" aria-label={`图片附件 ${images.length} 张`}>
          {images.map((attachment, index) => {
            const failed = failedIds.has(attachment.id);
            const label = imageLabel(attachment);
            const alt = attachment.name?.trim() || `用户上传的图片 ${index + 1}`;
            return (
              <div key={attachment.id} className={cx('msg-attachment', failed && 'is-failed')}>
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
                    onClick={() => setSelectedImageId(attachment.id)}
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
      )}
      {textFiles.length > 0 && (
        <div className="msg-file-attachments" role="group" aria-label={`文本附件 ${textFiles.length} 个`}>
          {textFiles.map((attachment) => {
            const label = fileLabel(attachment);
            const sizeText = formatBytes(attachment.size);
            const depositState = depositStates[attachment.id];
            const depositStatus: DepositStatus = depositState?.status ?? 'idle';
            const settled = depositStatus === 'done' || depositStatus === 'exists';
            return (
              <div key={attachment.id} className="msg-file-row">
                <button
                  type="button"
                  className="msg-file-card"
                  aria-label={`查看文本附件：${label}${sizeText ? `（${sizeText}）` : ''}`}
                  title={`点击查看 ${label}`}
                  onClick={() => setSelectedTextId(attachment.id)}
                >
                  <span className="msg-file-card-icon" aria-hidden="true">
                    <FileText aria-hidden="true" size={16} />
                  </span>
                  <span className="msg-file-card-meta">
                    <span className="msg-file-card-name">{label}</span>
                    <span className="msg-file-card-sub">文本文件{sizeText ? ` · ${sizeText}` : ''}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={cx(
                    'msg-file-deposit',
                    depositStatus === 'loading' && 'is-loading',
                    settled && 'is-done',
                    depositStatus === 'error' && 'is-error',
                  )}
                  disabled={depositStatus === 'loading' || settled}
                  aria-label={`${DEPOSIT_LABEL[depositStatus]}：${label}`}
                  title={depositTitle(depositState)}
                  onClick={() => void depositAttachment(attachment)}
                >
                  {depositStatus === 'loading' ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : settled ? (
                    <BookmarkCheck size={13} aria-hidden="true" />
                  ) : depositStatus === 'error' ? (
                    <AlertCircle size={13} aria-hidden="true" />
                  ) : (
                    <BookPlus size={13} aria-hidden="true" />
                  )}
                  <span>{DEPOSIT_LABEL[depositStatus]}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {selectedImage && <AttachmentLightbox attachment={selectedImage} onClose={closeImage} />}
      {selectedText && <TextAttachmentPreview attachment={selectedText} onClose={closeText} />}
    </>
  );
}
