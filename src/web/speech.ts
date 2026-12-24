import { BadRequestError, HttpError, SpeechConfigView, SpeechProvider } from './types';
import type { WebStore } from './store';

const SETTINGS_KEY = 'speech_config';
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
const DEFAULT_LANGUAGE = 'zh-CN';
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const AUDIO_MIMES: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/flac': 'flac',
};

interface StoredSpeechConfig {
  provider: SpeechProvider;
  baseUrl: string;
  model: string;
  language: string;
  apiKey: string;
}

function defaults(): StoredSpeechConfig {
  return {
    provider: 'browser',
    baseUrl: '',
    model: 'whisper-1',
    language: DEFAULT_LANGUAGE,
    apiKey: '',
  };
}

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 4) return '••••';
  return `••••${key.slice(-4)}`;
}

function normalizeProvider(raw: unknown, fallback: SpeechProvider): SpeechProvider {
  if (raw === undefined) return fallback;
  if (raw === 'browser' || raw === 'openai-compatible') return raw;
  throw new BadRequestError('provider 只能是 browser 或 openai-compatible');
}

function optionalString(raw: unknown, field: string, current: string, maxLen: number): string {
  if (raw === undefined) return current;
  if (typeof raw !== 'string') throw new BadRequestError(`${field} 必须是字符串`);
  const value = raw.trim();
  if (value.length > maxLen) throw new BadRequestError(`${field} 过长（最多 ${maxLen} 字符）`);
  return value;
}

function validateLanguage(raw: unknown, current: string): string {
  if (raw === undefined) return current;
  if (typeof raw !== 'string') throw new BadRequestError('language 必须是语言代码字符串');
  const value = raw.trim();
  if (!value) return DEFAULT_LANGUAGE;
  if (!LANGUAGE_RE.test(value)) throw new BadRequestError('language 格式无效（示例：zh-CN、en）');
  return value;
}

function normalizeBaseUrl(raw: string): string {
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestError('baseUrl 必须是合法的 http(s) 地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BadRequestError('baseUrl 仅支持 http 或 https');
  if (url.username || url.password) throw new BadRequestError('baseUrl 不应包含用户名或密码，请使用 apiKey 字段');
  return raw.replace(/\/+$/, '');
}

/** OpenAI 兼容语音转写服务配置；密钥只保存在本地 SQLite，接口永不回传明文。 */
export class SpeechService {
  constructor(private readonly store: WebStore, private readonly fetchImpl: typeof fetch = fetch) {}

  private load(): StoredSpeechConfig {
    const raw = this.store.getSetting(SETTINGS_KEY);
    if (!raw) return defaults();
    try {
      const parsed = JSON.parse(raw);
      const provider = parsed?.provider === 'openai-compatible' ? 'openai-compatible' : 'browser';
      return {
        provider,
        baseUrl: typeof parsed?.baseUrl === 'string' ? parsed.baseUrl : '',
        model: typeof parsed?.model === 'string' && parsed.model ? parsed.model : 'whisper-1',
        language: typeof parsed?.language === 'string' && parsed.language ? parsed.language : DEFAULT_LANGUAGE,
        apiKey: typeof parsed?.apiKey === 'string' ? parsed.apiKey : '',
      };
    } catch {
      return defaults();
    }
  }

  private save(cfg: StoredSpeechConfig): void {
    this.store.setSetting(SETTINGS_KEY, JSON.stringify(cfg));
  }

  private view(cfg: StoredSpeechConfig): SpeechConfigView {
    const configured =
      cfg.provider === 'browser' || (cfg.provider === 'openai-compatible' && !!cfg.baseUrl && !!cfg.model);
    return {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      language: cfg.language,
      hasApiKey: !!cfg.apiKey,
      apiKeyMasked: maskKey(cfg.apiKey),
      configured,
      serverMaxBytes: MAX_AUDIO_BYTES,
      serverTimeoutMs: TRANSCRIBE_TIMEOUT_MS,
    };
  }

  getConfig(): SpeechConfigView {
    return this.view(this.load());
  }

  updateConfig(input: any): SpeechConfigView {
    if (!input || typeof input !== 'object') throw new BadRequestError('请求体必须是对象');
    const current = this.load();
    const next: StoredSpeechConfig = { ...current };
    next.provider = normalizeProvider(input.provider, current.provider);
    next.baseUrl = normalizeBaseUrl(optionalString(input.baseUrl, 'baseUrl', current.baseUrl, 500));
    next.model = optionalString(input.model, 'model', current.model, 120) || 'whisper-1';
    next.language = validateLanguage(input.language, current.language);
    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== 'string') throw new BadRequestError('apiKey 必须是字符串');
      const key = input.apiKey.trim();
      if (key.length > 1000) throw new BadRequestError('apiKey 过长');
      if (key) next.apiKey = key;
    }
    if (input.clearApiKey === true) next.apiKey = '';
    if (next.provider === 'openai-compatible') {
      if (!next.baseUrl) throw new BadRequestError('服务端转写需要填写 OpenAI 兼容服务地址（baseUrl）');
      if (!next.model) throw new BadRequestError('服务端转写需要填写转写模型（model）');
    }
    this.save(next);
    return this.view(next);
  }

  private transcriptionUrl(baseUrl: string): string {
    const clean = baseUrl.replace(/\/+$/, '');
    if (/\/audio\/transcriptions$/i.test(clean)) return clean;
    return `${clean}/audio/transcriptions`;
  }

  async transcribe(input: any): Promise<{ ok: true; text: string; model: string; provider: string }> {
    const cfg = this.load();
    if (cfg.provider === 'browser') {
      throw new BadRequestError('当前为浏览器听写模式，无需服务端转写；请在语音设置中切换为 OpenAI 兼容服务，或直接使用浏览器听写');
    }
    if (!cfg.baseUrl || !cfg.model) throw new BadRequestError('尚未配置服务端语音转写，请先到「设置 → 语音输入」填写服务地址与模型');
    const raw = typeof input?.audioBase64 === 'string' ? input.audioBase64.trim() : '';
    if (!raw) throw new BadRequestError('缺少录音数据（audioBase64）');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw.replace(/\s+/g, ''))) throw new BadRequestError('录音数据不是合法的 base64');
    const b64 = raw.replace(/\s+/g, '');
    if (b64.length > Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 8) {
      throw new BadRequestError('录音过长或过大：单段录音最多约 120 秒 / 10 MB');
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new BadRequestError('录音内容为空');
    if (buf.length > MAX_AUDIO_BYTES) throw new BadRequestError('录音过长或过大：单段录音最多约 120 秒 / 10 MB');
    const rawMime = typeof input?.mimeType === 'string' ? input.mimeType.toLowerCase().split(';')[0].trim() : '';
    const ext = AUDIO_MIMES[rawMime];
    if (!ext) throw new BadRequestError('不支持的录音格式（仅支持 WebM、OGG、WAV、MP3、M4A、FLAC）');
    const language =
      input?.language === undefined
        ? cfg.language
        : (() => {
            if (typeof input.language !== 'string') throw new BadRequestError('language 必须是语言代码字符串');
            const value = input.language.trim();
            if (!value) return cfg.language;
            if (!LANGUAGE_RE.test(value)) throw new BadRequestError('language 格式无效');
            return value;
          })();
    const form = new FormData();
    form.append('file', new Blob([buf], { type: rawMime }), `speech.${ext}`);
    form.append('model', cfg.model);
    if (language) form.append('language', language);
    form.append('response_format', 'json');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
    let response: Response;
    try {
      const headers: Record<string, string> = {};
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      response = await this.fetchImpl(this.transcriptionUrl(cfg.baseUrl), {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') throw new HttpError(504, '语音转写超时：服务未在 60 秒内返回结果，请稍后重试或检查服务状态');
      throw new HttpError(502, `语音转写服务连接失败：${err?.message || String(err)}`);
    } finally {
      clearTimeout(timer);
    }
    const rawText = await response.text().catch(() => '');
    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const detail = String(data?.error?.message || data?.message || rawText || '').replace(/\s+/g, ' ').slice(0, 400);
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(502, `语音转写服务鉴权失败（HTTP ${response.status}）：请检查 API Key 或模型权限${detail ? `：${detail}` : ''}`);
      }
      if (response.status === 429) throw new HttpError(502, `语音转写服务限流（HTTP 429），请稍后再试${detail ? `：${detail}` : ''}`);
      throw new HttpError(502, `语音转写服务返回错误（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
    }
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    if (!text) throw new HttpError(502, '语音转写服务返回成功，但没有识别到文字；请靠近麦克风重试');
    return { ok: true, text, model: typeof data?.model === 'string' ? data.model : cfg.model, provider: 'openai-compatible' };
  }
}
