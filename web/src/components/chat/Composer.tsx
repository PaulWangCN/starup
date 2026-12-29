import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, KeyboardEvent, ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  FileText,
  ImagePlus,
  Loader2,
  Mic,
  Send,
  Settings2,
  Square,
  X,
} from 'lucide-react';
import { useVoiceInput, isSpeechRecognitionSupported } from '../../hooks/useVoiceInput';
import { api } from '../../api';
import type { SpeechConfig, SpeechProvider } from '../../types';
import { navigate } from '../../router';
import { cx } from '../../lib/cx';
import { Button } from '../ui';
import { useToast } from '../ToastProvider';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TEXT_ATTACHMENT_BYTES,
  makePastedTextFileName,
  shouldConvertPastedTextToFile,
} from '../../../../src/shared/pastedText';

const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
const ACCEPTED_IMAGE_ATTR = ACCEPTED_IMAGE_TYPES.join(',');
const DEFAULT_SPEECH_CONFIG: SpeechConfig = {
  provider: 'browser',
  baseUrl: '',
  model: 'whisper-1',
  language: 'zh-CN',
  hasApiKey: false,
  apiKeyMasked: '',
  configured: true,
};

interface PendingImage {
  id: string;
  file: File;
  previewUrl: string;
}

interface PendingTextFile {
  id: string;
  file: File;
  name: string;
  size: number;
}

export interface ComposerProps {
  running: boolean;
  stopping: boolean;
  sending: boolean;
  /** 会话没有可用模型/工作区不可用时禁用发送（仍可编辑草稿、添加图片与语音输入） */
  sendDisabled?: boolean;
  sendDisabledReason?: string;
  /** 可发送时的输入框占位提示（例如已交付任务提示可以继续反馈）。 */
  placeholderText?: string;
  streamState: 'idle' | 'connecting' | 'open' | 'reconnecting';
  /** 发送按钮左侧的附加控件（会话模型与思考强度切换器） */
  beforeSend?: ReactNode;
  /** 待发送附件：图片在前、粘贴生成的文本文件在后（由接收方按 file.type 区分） */
  onSend: (text: string, attachments: File[]) => Promise<boolean> | boolean | void;
  onStop: () => void;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isAcceptedImage(file: File): boolean {
  return (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.type);
}

function describeImage(file: File): string {
  return file.name || '未命名图片';
}

function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 文本附件上限按 UTF-8 编码后的字节数计算，与后端契约一致。 */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 把语音文本接到已有草稿后：中文直接相接，英文/数字相邻时补一个空格。 */
function appendVoiceText(base: string, addition: string): string {
  if (!addition) return base;
  if (!base) return addition;
  const needsSpace = /[A-Za-z0-9]$/.test(base) && /^[A-Za-z0-9]/.test(addition);
  return `${base}${needsSpace ? ' ' : ''}${addition}`;
}

export function Composer({
  running,
  stopping,
  sending,
  sendDisabled = false,
  sendDisabledReason,
  placeholderText,
  streamState,
  beforeSend,
  onSend,
  onStop,
}: ComposerProps) {
  const toast = useToast();
  const [value, setValue] = useState('');
  const [images, setImages] = useState<PendingImage[]>([]);
  const [textFiles, setTextFiles] = useState<PendingTextFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [voiceConfig, setVoiceConfig] = useState<SpeechConfig>(DEFAULT_SPEECH_CONFIG);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [speechSaving, setSpeechSaving] = useState(false);
  const [voicePopoverOpen, setVoicePopoverOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const voiceWrapRef = useRef<HTMLDivElement>(null);
  const voiceErrorRef = useRef<HTMLSpanElement>(null);
  const imagesRef = useRef<PendingImage[]>([]);
  const textFilesRef = useRef<PendingTextFile[]>([]);
  const submittingRef = useRef(false);
  const draftRef = useRef('');
  const baselineRef = useRef('');
  const dragDepthRef = useRef(0);
  const idCounterRef = useRef(0);
  const speechRequestRef = useRef(0);
  const speechMountedRef = useRef(true);

  const applyDraft = useCallback((next: string) => {
    draftRef.current = next;
    setValue(next);
  }, []);

  const voice = useVoiceInput({
    // 浏览器听写回调的是本轮完整文本（已确认 final + 当前 interim），以开始听写时的草稿为基线覆盖语音部分。
    onBrowserText: (text) => {
      applyDraft(appendVoiceText(baselineRef.current, text));
    },
    // 服务端录音转写只在停止后回调最终文本，追加到最新草稿。
    onTranscript: (text) => {
      applyDraft(appendVoiceText(draftRef.current, text));
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    onError: (message) => setVoiceError(message),
  });
  const { cancel: cancelVoice } = voice;
  const voiceState = voice.state;
  const voiceBusy = voiceState !== 'idle';
  const voiceActive = voiceState === 'listening' || voiceState === 'recording';
  const voiceWorking = voiceState === 'starting' || voiceState === 'transcribing';
  const speechRecognitionSupported = isSpeechRecognitionSupported();
  const { provider: speechProvider, configured: speechConfigured } = voiceConfig;
  const locked = sending || submitting;
  const reconnecting = streamState === 'reconnecting' && running;
  const attachmentCount = images.length + textFiles.length;
  // 输入区是否「有内容」：文字或图片/文本附件任一即可。运行中有内容允许发送（由 ChatPanel 排队），
  // 无内容时才把主按钮让给「停止生成」。
  const hasContent = value.trim().length > 0 || attachmentCount > 0;
  const canSend = hasContent && !locked && !sendDisabled;

  // 同步父组件可见的草稿引用。
  useEffect(() => {
    draftRef.current = value;
  }, [value]);

  // 卸载时释放本地预览 URL；麦克风与计时器由语音 hook 自行清理。
  useEffect(() => {
    speechMountedRef.current = true;
    return () => {
      speechMountedRef.current = false;
      speechRequestRef.current += 1;
      imagesRef.current.forEach((image) => URL.revokeObjectURL(image.previewUrl));
      imagesRef.current = [];
      textFilesRef.current = [];
    };
  }, []);

  // 读取语音配置用于选择麦克风行为；失败回退到零配置浏览器听写。
  useEffect(() => {
    let cancelled = false;
    const requestId = ++speechRequestRef.current;
    void api
      .getSpeechConfig()
      .then((config) => {
        if (cancelled || speechRequestRef.current !== requestId) return;
        setVoiceConfig(config);
        if (config.provider === 'openai-compatible' && !config.configured) {
          setSpeechError('服务端转写尚未配置完整，请点击设置或前往「设置 → 语音输入」。');
        }
      })
      .catch((err) => {
        if (cancelled || speechRequestRef.current !== requestId) return;
        setSpeechError(errorMessage(err, '读取语音配置失败，当前使用浏览器听写。'));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 输入框自适应高度。
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value, images.length, textFiles.length, focusKey, attachmentError]);

  // 点击语音快速设置外部或按 Esc 关闭。
  useEffect(() => {
    if (!voicePopoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!voiceWrapRef.current?.contains(event.target as Node)) setVoicePopoverOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setVoicePopoverOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [voicePopoverOpen]);

  // 切换标签页时停止收音；卸载由语音 hook 兜底释放麦克风。
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && voiceBusy) cancelVoice();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [cancelVoice, voiceBusy]);

  // 语音错误写入固定节点（位于附件区与底栏之间），不打断输入焦点。
  useEffect(() => {
    if (voiceErrorRef.current) voiceErrorRef.current.textContent = voiceError ?? '';
  }, [voiceError]);

  const removeImage = useCallback(
    (id: string) => {
      if (sending || submitting || submittingRef.current) return;
      const target = imagesRef.current.find((image) => image.id === id);
      if (!target) return;
      URL.revokeObjectURL(target.previewUrl);
      const next = imagesRef.current.filter((image) => image.id !== id);
      imagesRef.current = next;
      setImages(next);
      setAttachmentError(null);
      setFocusKey((key) => key + 1);
    },
    [sending, submitting],
  );

  const removeTextFile = useCallback(
    (id: string) => {
      if (sending || submitting || submittingRef.current) return;
      const next = textFilesRef.current.filter((item) => item.id !== id);
      if (next.length === textFilesRef.current.length) return;
      textFilesRef.current = next;
      setTextFiles(next);
      setAttachmentError(null);
      setFocusKey((key) => key + 1);
    },
    [sending, submitting],
  );

  const addPastedTextFile = useCallback((text: string, name: string) => {
    idCounterRef.current += 1;
    const file = new File([text], name, { type: 'text/plain' });
    const next: PendingTextFile[] = [
      ...textFilesRef.current,
      { id: `txt-${Date.now()}-${idCounterRef.current}`, file, name, size: utf8ByteLength(text) },
    ];
    textFilesRef.current = next;
    setTextFiles(next);
  }, []);

  const addImages = useCallback(
    (files: File[]) => {
      if (sending || submitting || submittingRef.current || files.length === 0) return;
      const rejected: string[] = [];
      const existing = imagesRef.current;
      const accepted: PendingImage[] = [];
      // 图片与文本附件共用总上限。
      let count = existing.length + textFilesRef.current.length;
      for (const file of files) {
        if (!isAcceptedImage(file)) {
          rejected.push(`${describeImage(file)} 不是受支持的图片格式`);
          continue;
        }
        if (file.size > MAX_IMAGE_SIZE) {
          rejected.push(`${describeImage(file)} 超过 8MB 上限`);
          continue;
        }
        if (count >= MAX_ATTACHMENTS_PER_MESSAGE) {
          rejected.push(`最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
          continue;
        }
        idCounterRef.current += 1;
        accepted.push({
          id: `img-${Date.now()}-${idCounterRef.current}`,
          file,
          previewUrl: URL.createObjectURL(file),
        });
        count += 1;
      }
      if (accepted.length > 0) {
        const next = [...existing, ...accepted];
        imagesRef.current = next;
        setImages(next);
        setAttachmentError(null);
        setFocusKey((key) => key + 1);
      }
      if (rejected.length > 0) {
        // 仅提示首个错误，避免一次拖入大量文件时堆砌文案。
        setAttachmentError(rejected[0]);
        toast.error(rejected[0]);
      }
    },
    [sending, submitting, toast],
  );

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (sending || submitting || submittingRef.current) return;
    const clipboard = event.clipboardData;
    // 剪贴板含图片项时完全沿用原有图片粘贴流程。
    const pastedImages = Array.from(clipboard?.items ?? [])
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (pastedImages.length > 0) {
      event.preventDefault();
      addImages(pastedImages);
      return;
    }
    const text = clipboard?.getData('text/plain') ?? '';
    if (!shouldConvertPastedTextToFile(text)) return;
    const total = imagesRef.current.length + textFilesRef.current.length;
    if (total >= MAX_ATTACHMENTS_PER_MESSAGE) {
      // 不拦截：让文字照常粘贴进输入框，只提示已达附件上限。
      const message = `最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，无法把长文本转为附件`;
      setAttachmentError(message);
      toast.error(message);
      return;
    }
    if (utf8ByteLength(text) > MAX_TEXT_ATTACHMENT_BYTES) {
      const message = `粘贴文本超过 ${MAX_TEXT_ATTACHMENT_BYTES / 1024}KB 文本附件上限，已按普通文本粘贴`;
      setAttachmentError(message);
      toast.error(message);
      return;
    }
    event.preventDefault();
    const existingNames = [
      ...imagesRef.current.map((image) => describeImage(image.file)),
      ...textFilesRef.current.map((item) => item.name),
    ];
    const name = makePastedTextFileName(new Date(), existingNames);
    addPastedTextFile(text, name);
    setAttachmentError(null);
    setFocusKey((key) => key + 1);
    toast.info(`长文本已转为文本附件：${name}`);
  };

  const dragHasFiles = (event: DragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files');

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (sending || submitting || submittingRef.current || !dragHasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (sending || submitting || submittingRef.current || !dragHasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!dragHasFiles(event) && !dragActive) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (dragDepthRef.current === 0 && !dragHasFiles(event) && files.length === 0) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (sending || submitting || submittingRef.current) return;
    if (files.length > 0) addImages(files);
  };

  const handleVoiceClick = async () => {
    if (locked || submittingRef.current || speechSaving) return;
    setVoiceError(null);
    if (voiceState === 'starting' || voiceState === 'transcribing') return;
    if (voiceActive) {
      voice.stop();
      return;
    }
    const config = voiceConfig;
    const recognitionSupported = isSpeechRecognitionSupported();
    if (config.provider === 'openai-compatible') {
      if (!config.configured) {
        const message = '服务端转写尚未配置完整，请点击设置或前往「设置 → 语音输入」。';
        setVoiceError(message);
        toast.error(message);
        return;
      }
      await voice.startRecording(config.language);
      return;
    }
    if (recognitionSupported) {
      // 记下本轮听写基线；onBrowserText 每次以「基线 + 本轮语音文本」覆盖，不会重复附录。
      baselineRef.current = draftRef.current;
      voice.startBrowser(config.language);
      return;
    }
    if (config.configured) {
      // 不支持 Web Speech API 时，若服务端转写已可用则降级为录音转写。
      const started = await voice.startRecording(config.language);
      if (!started) return;
      toast.info('当前浏览器不支持实时听写，已改用服务端录音转写。');
      return;
    }
    const message = '当前浏览器不支持语音听写，请更换新版 Chrome / Edge，或点击设置配置服务端转写。';
    setVoiceError(message);
    toast.error(message);
  };

  const changeProvider = async (provider: SpeechProvider) => {
    if (speechSaving || provider === voiceConfig.provider) return;
    const requestId = ++speechRequestRef.current;
    setSpeechSaving(true);
    setSpeechError(null);
    setVoiceError(null);
    try {
      const config = await api.putSpeechConfig({ provider });
      if (!speechMountedRef.current || speechRequestRef.current !== requestId) return;
      setVoiceConfig(config);
      if (provider === 'openai-compatible' && !config.configured) {
        setSpeechError('已选择服务端转写，但端点、模型或密钥尚未配置完整，请前往「设置 → 语音输入」完善。');
      }
      toast.success(provider === 'browser' ? '已切换到浏览器听写' : '已切换到服务端转写');
    } catch (err) {
      if (!speechMountedRef.current || speechRequestRef.current !== requestId) return;
      setSpeechError(errorMessage(err, '切换语音输入方式失败，请稍后重试。'));
    } finally {
      if (speechMountedRef.current) setSpeechSaving(false);
    }
  };

  const openSpeechSettings = () => {
    setVoicePopoverOpen(false);
    navigate('/settings');
  };

  const handleSend = async () => {
    if (sending || submitting || submittingRef.current || sendDisabled) return;
    if (!canSend) return;
    submittingRef.current = true;
    dragDepthRef.current = 0;
    setDragActive(false);
    setSubmitting(true);
    setError(null);
    try {
      // 图片在前、文本文件在后；接收方按 file.type 分流上传。
      const files = [
        ...imagesRef.current.map((image) => image.file),
        ...textFilesRef.current.map((item) => item.file),
      ];
      const ok = await onSend(draftRef.current, files);
      if (!ok) return;
      imagesRef.current.forEach((image) => URL.revokeObjectURL(image.previewUrl));
      imagesRef.current = [];
      setImages([]);
      textFilesRef.current = [];
      setTextFiles([]);
      setAttachmentError(null);
      setVoiceError(null);
      baselineRef.current = '';
      applyDraft('');
      setFocusKey((key) => key + 1);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      setError(errorMessage(err, '发送失败，请稍后重试。'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (canSend) void handleSend();
  };

  const voiceLabel =
    voiceState === 'listening'
      ? '停止听写'
      : voiceState === 'recording'
        ? '停止录音并转写'
        : voiceState === 'starting'
          ? '正在准备麦克风…'
          : voiceState === 'transcribing'
            ? '正在转写语音…'
            : speechProvider === 'openai-compatible' || !speechRecognitionSupported
              ? '开始录音（停止后转写）'
              : '开始语音输入';

  const voiceHint =
    voiceState === 'listening'
      ? '正在听写，再次点击麦克风结束'
      : voiceState === 'recording'
        ? '正在录音，再次点击麦克风停止并转写'
        : voiceState === 'starting'
          ? '正在请求麦克风权限…'
          : voiceState === 'transcribing'
            ? '正在转写语音，请稍候…'
            : null;

  const speechNote =
    voiceState === 'listening'
      ? '正在把听到的内容写入草稿。再次点击麦克风结束；若没有弹出麦克风授权，请检查地址栏权限。'
      : speechProvider === 'browser'
        ? '浏览器实时听写：使用当前 Chrome / Edge 的语音识别，可能需要麦克风授权。'
        : speechConfigured
          ? '服务端转写：点击麦克风录音，再次点击停止并自动转写为文字。'
          : '服务端转写尚未配置完整：请前往「设置 → 语音输入」填写端点、模型与密钥（本地端点可免密钥）。';

  const placeholder = submitting
    ? '正在上传附件…'
    : sending
      ? '正在发送…'
      : sendDisabled
        ? sendDisabledReason || '当前不可发送消息…'
        : voiceState === 'listening'
          ? '正在听写，请开始说话…'
          : voiceState === 'recording'
            ? '正在录音，可继续输入文字…'
            : running
              ? '运行中：输入内容后发送将排队，待本轮结束后自动发送…'
              : placeholderText || '输入消息，描述你想完成的事情…';

  return (
    <div className="composer-wrap">
      <div
        className={cx(
          'composer',
          running && 'is-running',
          dragActive && 'is-dragging',
          voiceActive && (voiceState === 'recording' ? 'is-voice-recording' : 'is-voice-listening'),
        )}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <textarea
          ref={textareaRef}
          className="composer-input"
          value={value}
          onChange={(event) => {
            draftRef.current = event.target.value;
            setValue(event.target.value);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          rows={1}
          readOnly={submitting || voiceState === 'listening'}
          aria-disabled={sendDisabled || undefined}
          aria-label="消息输入框"
          aria-busy={submitting || undefined}
        />

        {attachmentCount > 0 && (
          <div className={cx('composer-attachments', locked && 'is-locked')} aria-label="待发送附件">
            {images.map((image) => (
              <div key={image.id} className="composer-attachment">
                <img
                  src={image.previewUrl}
                  alt={`待发送预览：${describeImage(image.file)}`}
                  draggable={false}
                />
                <button
                  type="button"
                  className="composer-attachment-remove"
                  onClick={() => removeImage(image.id)}
                  disabled={locked}
                  aria-label={`移除图片 ${describeImage(image.file)}`}
                  title="移除图片"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
            {textFiles.map((item) => {
              const sizeText = formatAttachmentSize(item.size);
              return (
                <div key={item.id} className="composer-attachment composer-attachment-text" title={item.name}>
                  <FileText size={16} aria-hidden="true" />
                  <span className="composer-attachment-text-meta">
                    <span className="composer-attachment-text-name">{item.name}</span>
                    <span className="composer-attachment-text-size">{sizeText || '文本文件'}</span>
                  </span>
                  <button
                    type="button"
                    className="composer-attachment-remove"
                    onClick={() => removeTextFile(item.id)}
                    disabled={locked}
                    aria-label={`移除文本附件 ${item.name}`}
                    title="移除文本附件"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
            <span className="composer-attachments-count" aria-live="polite">
              {submitting ? '正在上传…' : locked ? '正在发送…' : `${attachmentCount}/${MAX_ATTACHMENTS_PER_MESSAGE}`}
            </span>
          </div>
        )}

        <div className="composer-notice-host composer-voice-error-host">
          <span ref={voiceErrorRef} role="alert" />
        </div>

        {attachmentError && (
          <div className="composer-notice is-error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="composer-notice-text">{attachmentError}</span>
            <button
              type="button"
              className="composer-notice-close"
              onClick={() => setAttachmentError(null)}
              aria-label="关闭附件提示"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {error && (
          <div className="composer-notice is-error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="composer-notice-text">{error}</span>
            <button
              type="button"
              className="composer-notice-close"
              onClick={() => setError(null)}
              aria-label="关闭发送错误提示"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="composer-foot">
          <div className="composer-tools">
            <input
              ref={fileInputRef}
              type="file"
              className="composer-file-input"
              accept={ACCEPTED_IMAGE_ATTR}
              multiple
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                addImages(files);
              }}
            />
            <button
              type="button"
              className="composer-tool-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={locked}
              aria-label="添加图片"
              title={`添加图片（单张不超过 8MB，支持 PNG / JPEG / WebP / GIF；图片与文本附件合计最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个）`}
            >
              <ImagePlus size={17} aria-hidden="true" />
            </button>

            <div className="composer-voice-wrap" ref={voiceWrapRef}>
              <button
                type="button"
                className={cx(
                  'composer-tool-btn',
                  'composer-voice-btn',
                  voiceActive && 'is-active',
                  voiceState === 'listening' && 'is-listening',
                  voiceState === 'recording' && 'is-recording',
                  voiceWorking && 'is-working',
                )}
                onClick={() => void handleVoiceClick()}
                disabled={locked || voiceWorking || speechSaving}
                aria-label={voiceLabel}
                aria-pressed={voiceActive}
                title={voiceLabel}
              >
                {voiceWorking ? (
                  <Loader2 size={17} className="spin" aria-hidden="true" />
                ) : voiceActive ? (
                  <Square size={12} fill="currentColor" aria-hidden="true" />
                ) : (
                  <Mic size={17} aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className="composer-tool-btn composer-voice-settings-btn"
                onClick={() => setVoicePopoverOpen((open) => !open)}
                aria-label="语音输入快速设置"
                aria-expanded={voicePopoverOpen}
                title="语音输入设置"
              >
                <Settings2 size={14} aria-hidden="true" />
              </button>

              {voicePopoverOpen && (
                <div className="composer-voice-pop" role="dialog" aria-label="语音输入快速设置">
                  <div className="composer-voice-pop-head">
                    <span>
                      <Mic size={13} aria-hidden="true" />
                      语音输入
                    </span>
                    <button
                      type="button"
                      className="composer-voice-pop-x"
                      onClick={() => setVoicePopoverOpen(false)}
                      aria-label="关闭语音设置"
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="composer-voice-options">
                    <label className={cx('composer-voice-option', speechProvider === 'browser' && 'is-selected')}>
                      <input
                        type="radio"
                        name="composer-voice-provider"
                        checked={speechProvider === 'browser'}
                        onChange={() => void changeProvider('browser')}
                        disabled={speechSaving || voiceBusy}
                      />
                      <span>
                        <strong>浏览器听写</strong>
                        <small>零配置，使用浏览器语音识别</small>
                      </span>
                      {speechProvider === 'browser' && <Check size={13} className="composer-voice-check" aria-hidden="true" />}
                    </label>
                    <label className={cx('composer-voice-option', speechProvider === 'openai-compatible' && 'is-selected')}>
                      <input
                        type="radio"
                        name="composer-voice-provider"
                        checked={speechProvider === 'openai-compatible'}
                        onChange={() => void changeProvider('openai-compatible')}
                        disabled={speechSaving || voiceBusy}
                      />
                      <span>
                        <strong>服务端转写</strong>
                        <small>录音后交给已配置的 Whisper 兼容接口转写</small>
                      </span>
                      {speechProvider === 'openai-compatible' && (
                        <Check size={13} className="composer-voice-check" aria-hidden="true" />
                      )}
                    </label>
                  </div>
                  {!speechRecognitionSupported && speechProvider === 'browser' && (
                    <p className="composer-voice-pop-note">
                      当前浏览器不支持实时听写。请更换 Chrome / Edge，或改用服务端转写。
                    </p>
                  )}
                  <p className="composer-voice-pop-note">{speechNote}</p>
                  {speechError && (
                    <p className="composer-voice-pop-note is-error" role="alert">
                      {speechError}
                    </p>
                  )}
                  <div className="composer-voice-pop-actions">
                    {speechProvider === 'openai-compatible' && !speechConfigured && (
                      <button
                        type="button"
                        className="composer-voice-pop-btn is-link"
                        onClick={openSpeechSettings}
                      >
                        <Settings2 size={12} aria-hidden="true" />
                        去完善语音设置
                      </button>
                    )}
                    {speechProvider !== 'openai-compatible' && (
                      <button
                        type="button"
                        className="composer-voice-pop-btn is-link"
                        onClick={openSpeechSettings}
                      >
                        <Settings2 size={12} aria-hidden="true" />
                        完整语音设置
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <span className={cx('composer-hint', voiceBusy && 'is-voice-hint')} aria-live="polite">
            {voiceHint ??
              (reconnecting ? (
                <span className="composer-hint-warn">实时连接中断，正在重连…</span>
              ) : running && hasContent ? (
                <span className="composer-hint-queue">
                  Enter 发送后排队，待当前运行结束后自动发送；清空输入可点「停止生成」
                </span>
              ) : (
                'Enter 发送 · Shift+Enter 换行 · 可粘贴或拖入图片，粘贴长文本自动转为文本附件'
              ))}
          </span>

          <div className="composer-actions">
            {beforeSend}
            {running && !hasContent ? (
              <Button
                variant="danger"
                size="sm"
                icon={<Square size={11} fill="currentColor" />}
                loading={stopping}
                onClick={onStop}
              >
                {stopping ? '正在停止…' : '停止生成'}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                icon={<Send size={13} />}
                loading={sending || submitting}
                disabled={!canSend}
                title={running ? '发送后排队，待当前运行结束后自动发送' : undefined}
                onClick={() => void handleSend()}
              >
                {sending ? '发送中…' : submitting ? '上传中…' : '发送'}
              </Button>
            )}
          </div>
        </div>

        {dragActive && !locked && (
          <div className="composer-drop-overlay" aria-hidden="true">
            <ImagePlus size={22} />
            <span>松开鼠标添加图片</span>
            <small>
              支持 PNG / JPEG / WebP / GIF，单张 ≤ 8MB；附件合计最多 {MAX_ATTACHMENTS_PER_MESSAGE} 个
            </small>
          </div>
        )}
      </div>
    </div>
  );
}
