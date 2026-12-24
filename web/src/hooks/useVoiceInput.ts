// 对话语音输入：浏览器 Web Speech 实时听写 / MediaRecorder + OpenAI 兼容服务端转写。
// 语音识别构造器只在局部声明，避免污染全局类型；所有计时器与麦克风轨在停止/卸载时释放。
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api';

export type VoiceInputState = 'idle' | 'starting' | 'listening' | 'recording' | 'transcribing';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function speechErrorMessage(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return '麦克风权限被拒绝或不可用，请在浏览器地址栏允许使用麦克风后重试';
    case 'audio-capture':
      return '未检测到可用麦克风，请检查设备连接后重试';
    case 'no-speech':
      return '没有检测到语音，请靠近麦克风后重试';
    case 'network':
      return '浏览器听写服务暂时不可用（网络或语音服务不可达），可重试或在语音设置中改用服务端转写';
    case 'language-not-supported':
      return '当前浏览器不支持所选听写语言，请在「设置 → 语音输入」更换语言，或改用服务端转写';
    case 'bad-grammar':
      return '听写语法配置无效，请重试或改用服务端转写';
    case 'aborted':
      return '听写已中断，请重新点击麦克风开始';
    default:
      return `浏览器听写失败（${code || '未知错误'}），请重试或改用服务端转写`;
  }
}

export interface UseVoiceInputOptions {
  /** 浏览器模式：每轮识别的最新组合文本（已确认 final + 当前 interim），用于实时覆盖草稿中的语音部分。 */
  onBrowserText: (text: string) => void;
  /** 服务端模式：转写完成后的最终文本，用于追加到草稿。 */
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}

export interface VoiceInputApi {
  state: VoiceInputState;
  /** 开始浏览器实时听写；不支持或已在录音/转写中返回 false。 */
  startBrowser: (language?: string) => boolean;
  /** 申请麦克风并开始录音；权限被拒绝或设备不可用时返回 false 并触发 onError。 */
  startRecording: (language?: string) => Promise<boolean>;
  /** 停止当前听写/录音；录音停止后自动转写并触发 onTranscript。 */
  stop: () => void;
  /** 取消并立即释放麦克风、识别与计时器（不触发回调）。 */
  cancel: () => void;
}

function releaseStream(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) track.stop();
  } catch {
    // 部分浏览器在设备已断开时会抛错，忽略以继续清理其余状态。
  }
}

function detachRecognition(rec: SpeechRecognitionLike): void {
  rec.onstart = null;
  rec.onresult = null;
  rec.onerror = null;
  rec.onend = null;
}

function pickRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined;
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4',
  ];
  return candidates.find((type) => {
    try {
      return MediaRecorder.isTypeSupported(type);
    } catch {
      return false;
    }
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma >= 0) resolve(result.slice(comma + 1));
      else reject(new Error('录音编码失败'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('录音读取失败'));
    reader.onabort = () => reject(new Error('录音读取已取消'));
    reader.readAsDataURL(blob);
  });
}

function mapMicrophoneError(err: unknown): string {
  const name =
    typeof err === 'object' && err !== null && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return '麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风后重试';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '未检测到可用麦克风，请检查设备连接后重试';
    case 'NotReadableError':
    case 'TrackStartError':
      return '麦克风被其他应用占用或无法读取，请关闭占用程序后重试';
    case 'OverconstrainedError':
      return '当前麦克风不支持所需的录音参数，请更换设备后重试';
    case 'AbortError':
      return '麦克风启动被中断，请重试';
    default: {
      const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
      return detail ? `无法开始录音：${detail}` : '无法开始录音，请检查麦克风权限与设备连接';
    }
  }
}

export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputApi {
  const [state, setState] = useState<VoiceInputState>('idle');
  const stateRef = useRef<VoiceInputState>('idle');
  const mountedRef = useRef(true);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // 浏览器实时听写
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const browserActiveRef = useRef(false);
  const browserStopRequestedRef = useRef(false);
  const committedRef = useRef('');
  const instanceFinalRef = useRef('');
  const interimRef = useRef('');
  const restartTimerRef = useRef<number | null>(null);

  // 录音 + 服务端转写
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordingSessionRef = useRef(0);
  const recordingLanguageRef = useRef('');
  const recorderStoppingRef = useRef(false);

  const updateState = useCallback((next: VoiceInputState) => {
    stateRef.current = next;
    if (mountedRef.current) setState(next);
  }, []);

  // 经函数读取当前状态，避免 await 前后对 ref 的类型收窄误判。
  const readVoiceState = (): VoiceInputState => stateRef.current;

  const clearRestartTimer = useCallback(() => {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }, []);

  const cleanupAll = useCallback(() => {
    // 使进行中的转写结果失效，并阻止任何后续状态更新/回调。
    recordingSessionRef.current += 1;
    recorderStoppingRef.current = false;

    clearRestartTimer();
    browserActiveRef.current = false;
    browserStopRequestedRef.current = true;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      detachRecognition(rec);
      try {
        rec.abort();
      } catch {
        // 已结束的识别对象 abort 可能抛错，忽略。
      }
    }
    committedRef.current = '';
    instanceFinalRef.current = '';
    interimRef.current = '';

    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // 录音器可能已被浏览器回收，忽略。
      }
    }
    const stream = streamRef.current;
    streamRef.current = null;
    releaseStream(stream);
    chunksRef.current = [];
  }, [clearRestartTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupAll();
    };
  }, [cleanupAll]);

  const finishRecorder = useCallback(
    async (session: number, recorder: MediaRecorder) => {
      if (session !== recordingSessionRef.current) return;
      releaseStream(streamRef.current);
      streamRef.current = null;
      recorderRef.current = null;
      recorderStoppingRef.current = false;

      const mimeType = recorder.mimeType || chunksRef.current[0]?.type || 'audio/webm';
      const chunks = chunksRef.current;
      chunksRef.current = [];
      if (!mountedRef.current || session !== recordingSessionRef.current) return;

      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size === 0) {
        updateState('idle');
        optionsRef.current.onError('没有录到音频，请检查麦克风后重试');
        return;
      }

      updateState('transcribing');
      let audioBase64: string;
      try {
        audioBase64 = await blobToBase64(blob);
      } catch (e) {
        if (!mountedRef.current || session !== recordingSessionRef.current) return;
        updateState('idle');
        optionsRef.current.onError(errMsg(e, '录音读取失败，请重试'));
        return;
      }
      if (!mountedRef.current || session !== recordingSessionRef.current) return;

      const language = recordingLanguageRef.current || undefined;
      try {
        const res = await api.transcribeSpeech({
          audioBase64,
          mimeType: blob.type || mimeType,
          ...(language ? { language } : {}),
        });
        if (!mountedRef.current || session !== recordingSessionRef.current) return;
        const text = (res.text || '').trim();
        updateState('idle');
        if (text) optionsRef.current.onTranscript(text);
        else optionsRef.current.onError('未识别到语音内容，请靠近麦克风重试');
      } catch (e) {
        if (!mountedRef.current || session !== recordingSessionRef.current) return;
        updateState('idle');
        optionsRef.current.onError(errMsg(e, '语音转写失败，请稍后重试'));
      }
    },
    [updateState],
  );

  const failRecording = useCallback(
    (message: string) => {
      recordingSessionRef.current += 1;
      releaseStream(streamRef.current);
      streamRef.current = null;
      recorderRef.current = null;
      recorderStoppingRef.current = false;
      chunksRef.current = [];
      updateState('idle');
      optionsRef.current.onError(message);
    },
    [updateState],
  );

  const startBrowser = useCallback(
    (language?: string): boolean => {
      if (readVoiceState() !== 'idle') return false;
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) return false;

      browserStopRequestedRef.current = false;
      browserActiveRef.current = true;
      committedRef.current = '';
      instanceFinalRef.current = '';
      interimRef.current = '';
      updateState('listening');

      const emit = () => {
        if (!mountedRef.current || !browserActiveRef.current) return;
        optionsRef.current.onBrowserText(
          committedRef.current + instanceFinalRef.current + interimRef.current,
        );
      };

      const failBrowser = (message: string) => {
        browserActiveRef.current = false;
        clearRestartTimer();
        const current = recognitionRef.current;
        recognitionRef.current = null;
        if (current) {
          detachRecognition(current);
          try {
            current.abort();
          } catch {
            // 忽略已结束的识别对象。
          }
        }
        updateState('idle');
        if (mountedRef.current) optionsRef.current.onError(message);
      };

      const launch = () => {
        if (!mountedRef.current || !browserActiveRef.current || browserStopRequestedRef.current) return;
        let rec: SpeechRecognitionLike;
        try {
          rec = new Ctor();
        } catch {
          failBrowser('无法启动浏览器听写，请改用新版 Chrome / Edge 或在语音设置中配置服务端转写');
          return;
        }
        rec.lang = language || 'zh-CN';
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;

        rec.onstart = () => {
          if (recognitionRef.current === rec && browserActiveRef.current) updateState('listening');
        };
        rec.onresult = (event: SpeechRecognitionEventLike) => {
          if (recognitionRef.current !== rec || !browserActiveRef.current) return;
          let finalText = '';
          let interimText = '';
          const results = event.results;
          for (let i = 0; i < results.length; i += 1) {
            const result = results[i];
            if (!result) continue;
            const transcript = result[0]?.transcript ?? '';
            if (result.isFinal) finalText += transcript;
            else interimText += transcript;
          }
          instanceFinalRef.current = finalText;
          interimRef.current = interimText;
          emit();
        };
        rec.onerror = (event: SpeechRecognitionErrorEventLike) => {
          if (recognitionRef.current !== rec) return;
          const code = event?.error || 'unknown';
          // stop()/abort() 引发的 aborted 属于正常收尾，不作为错误提示。
          if (code === 'aborted' && browserStopRequestedRef.current) return;
          failBrowser(speechErrorMessage(code));
        };
        rec.onend = () => {
          if (recognitionRef.current !== rec) return;
          recognitionRef.current = null;
          detachRecognition(rec);
          if (!browserActiveRef.current) return;

          // 连续识别：实例结束时把尚未 final 的 interim 固化为已确认文本，避免丢字。
          committedRef.current += instanceFinalRef.current + interimRef.current;
          instanceFinalRef.current = '';
          interimRef.current = '';
          emit();

          if (browserStopRequestedRef.current || !mountedRef.current) {
            browserActiveRef.current = false;
            updateState('idle');
            return;
          }
          // 浏览器静默超时等原因会自动 end：短暂延迟后无缝重新开始，保持“正在听写”状态。
          clearRestartTimer();
          restartTimerRef.current = window.setTimeout(() => {
            restartTimerRef.current = null;
            launch();
          }, 160);
        };

        recognitionRef.current = rec;
        try {
          rec.start();
        } catch {
          failBrowser('无法启动浏览器听写，请关闭其他占用麦克风的页面后重试');
        }
      };

      launch();
      return true;
    },
    [clearRestartTimer, updateState],
  );

  const startRecording = useCallback(
    async (language?: string): Promise<boolean> => {
      if (readVoiceState() !== 'idle') return false;
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function' ||
        typeof MediaRecorder === 'undefined'
      ) {
        optionsRef.current.onError('当前浏览器不支持麦克风录音，请更换新版 Chrome / Edge，或在语音设置中改用浏览器听写');
        return false;
      }

      updateState('starting');
      recordingLanguageRef.current = language || '';
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (!mountedRef.current) return false;
        updateState('idle');
        optionsRef.current.onError(mapMicrophoneError(err));
        return false;
      }

      // 等待麦克风授权期间可能被 cancel/卸载。
      if (!mountedRef.current || readVoiceState() !== 'starting') {
        releaseStream(stream);
        if (mountedRef.current && readVoiceState() === 'starting') updateState('idle');
        return false;
      }

      let recorder: MediaRecorder;
      try {
        const mimeType = pickRecorderMime();
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      } catch (err) {
        releaseStream(stream);
        if (!mountedRef.current) return false;
        updateState('idle');
        optionsRef.current.onError(errMsg(err, '无法初始化录音，请重试或更换浏览器'));
        return false;
      }

      const session = recordingSessionRef.current + 1;
      recordingSessionRef.current = session;
      streamRef.current = stream;
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorderStoppingRef.current = false;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (session === recordingSessionRef.current && event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };
      recorder.onerror = (event: Event) => {
        if (session !== recordingSessionRef.current) return;
        const detail = event as unknown as { error?: { message?: string; name?: string } };
        failRecording(`录音失败：${detail.error?.message || detail.error?.name || '请检查麦克风是否可用'}`);
      };
      recorder.onstop = () => {
        void finishRecorder(session, recorder);
      };

      try {
        recorder.start();
      } catch (err) {
        failRecording(errMsg(err, '无法开始录音，请检查麦克风后重试'));
        return false;
      }
      updateState('recording');
      return true;
    },
    [failRecording, finishRecorder, updateState],
  );

  const stopBrowser = useCallback(() => {
    if (!browserActiveRef.current) return;
    if (browserStopRequestedRef.current) return;
    browserStopRequestedRef.current = true;
    clearRestartTimer();
    const rec = recognitionRef.current;
    if (!rec) {
      // 正处于两次识别之间的重启延迟：直接收尾。
      browserActiveRef.current = false;
      committedRef.current += instanceFinalRef.current + interimRef.current;
      instanceFinalRef.current = '';
      interimRef.current = '';
      updateState('idle');
      return;
    }
    try {
      rec.stop();
    } catch {
      // 识别对象可能已结束但未触发 onend，主动清理以免卡在听写状态。
      recognitionRef.current = null;
      detachRecognition(rec);
      try {
        rec.abort();
      } catch {
        // ignore
      }
      browserActiveRef.current = false;
      updateState('idle');
    }
  }, [clearRestartTimer, updateState]);

  const stop = useCallback(() => {
    const current = stateRef.current;
    if (current === 'listening') {
      stopBrowser();
      return;
    }
    if (current === 'recording') {
      if (recorderStoppingRef.current) return;
      const recorder = recorderRef.current;
      if (!recorder) {
        updateState('idle');
        return;
      }
      recorderStoppingRef.current = true;
      updateState('transcribing');
      const session = recordingSessionRef.current;
      if (recorder.state === 'inactive') {
        void finishRecorder(session, recorder);
        return;
      }
      try {
        recorder.stop();
      } catch (err) {
        failRecording(errMsg(err, '停止录音失败，请重试'));
      }
    }
  }, [failRecording, finishRecorder, stopBrowser, updateState]);

  const cancel = useCallback(() => {
    cleanupAll();
    updateState('idle');
  }, [cleanupAll, updateState]);

  return { state, startBrowser, startRecording, stop, cancel };
}
