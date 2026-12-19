import { LLMConfig, ConversationMessage } from '../../types';
import { logger } from '../../utils/Logger';
import { randomUUID } from 'crypto';

export interface LLMUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
}

export interface LLMStreamCallbacks {
  onChunk?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onUsage?: (usage: LLMUsage) => void;
}

export interface LLMRequestOptions {
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** 仅对支持的模型透传 thinking 参数；默认不发送。 */
  thinking?: boolean;
}

export interface LLMResult {
  content: string;
  tool_calls?: any[];
  reasoning_content?: string;
  usage?: LLMUsage;
}

type CompatMessage = ConversationMessage & { reasoning_content?: string; name?: string };

function providerLabel(provider: string): string {
  switch (provider) {
    case 'deepseek':
      return 'DeepSeek';
    case 'opencode-go':
      return 'OpenCode Go';
    case 'openai':
      return 'OpenAI';
    case 'ollama':
      return 'Ollama';
    default:
      return provider;
  }
}

/** 把配置里的 Base URL 归一化为 Chat Completions 完整地址。 */
export function resolveChatUrl(provider: string, baseUrl?: string | null): string {
  let root = (baseUrl || '').trim();
  if (!root) {
    if (provider === 'opencode-go') return 'https://opencode.ai/inference/go/openai/v1/chat/completions';
    if (provider === 'openai') return 'https://api.openai.com/v1/chat/completions';
    if (provider === 'ollama') return 'http://localhost:11434/api/chat';
    return 'https://api.deepseek.com/v1/chat/completions';
  }
  if (provider === 'ollama') {
    root = root.replace(/\/+$/, '');
    if (/\/api\/chat$/i.test(root)) return root;
    return `${root}/api/chat`;
  }
  root = root.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  return `${root}/chat/completions`;
}

function extractErrorDetail(error: any): string {
  if (!error) return 'Unknown error';
  if (error.name === 'AbortError') return 'Request aborted';
  if (error.code === 'ECONNABORTED') return 'Request timeout';
  const cause = error.cause;
  const causeCode = cause?.code || cause?.errno;
  const message = error.message || String(error);
  if (causeCode && !message.includes(String(causeCode))) return `${message} (${causeCode})`;
  return message;
}

function errorFromBody(status: number, bodyText: string): string {
  try {
    const data = JSON.parse(bodyText);
    const err = data?.error;
    const msg = typeof err === 'string' ? err : err?.message || data?.message || data?.detail || bodyText;
    return `HTTP ${status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`;
  } catch {
    const snippet = bodyText.trim().slice(0, 500);
    return `HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
  }
}

function pickDeltaText(value: any): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/**
 * LLM 服务：使用原生 fetch 实现 OpenAI 兼容的 Chat Completions（deepseek / opencode-go / openai），
 * 同时保留 Ollama 旧协议。支持流式 content / reasoning_content、tool_calls 合并、usage 与 AbortSignal。
 */
export class LLMService {
  private config!: LLMConfig;
  /** 未显式传入 sessionId 时的兜底会话头：同一实例内保持稳定。 */
  private readonly fallbackSessionId = `ses_starup_${randomUUID().replace(/-/g, '')}`;

  constructor(config: LLMConfig) {
    this.updateConfig(config);
  }

  updateConfig(config: Partial<LLMConfig>): void {
    this.config = { ...(this.config || ({} as LLMConfig)), ...config };
  }

  getConfig(): LLMConfig {
    return { ...this.config };
  }

  /** 发送对话请求（非流式） */
  async chat(messages: ConversationMessage[], tools?: any[], options?: LLMRequestOptions): Promise<LLMResult> {
    if (this.config.provider === 'ollama') return this.callOllama(messages, tools, options);
    return this.fetchOpenAICompatible(messages, tools, options, undefined);
  }

  /** 发送对话请求（SSE 流式）；无流式响应体时自动回退到完整 JSON。 */
  async chatStream(messages: ConversationMessage[], tools?: any[], callbacks?: LLMStreamCallbacks, options?: LLMRequestOptions): Promise<LLMResult> {
    if (this.config.provider === 'ollama') return this.callOllamaStream(messages, tools, callbacks, options);
    return this.fetchOpenAICompatible(messages, tools, options, callbacks);
  }

  private buildPayload(messages: ConversationMessage[], tools?: any[], options?: LLMRequestOptions): Record<string, any> {
    const cfg = this.config;
    const payload: Record<string, any> = {
      model: cfg.model,
      messages: (messages as CompatMessage[]).map((m) => {
        const out: Record<string, any> = { role: m.role, content: m.content ?? '' };
        if (m.tool_calls && m.tool_calls.length > 0) {
          out.tool_calls = m.tool_calls.map((tc: any) => ({
            id: tc.id,
            type: tc.type || 'function',
            function: { name: tc.function?.name, arguments: tc.function?.arguments ?? '' },
          }));
        }
        if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
        if (m.name) out.name = m.name;
        if (m.role === 'assistant' && m.reasoning_content) out.reasoning_content = m.reasoning_content;
        // 工具结果与空 assistant 消息统一为字符串；纯文本多段内容不改写
        if (typeof out.content !== 'string') out.content = String(out.content ?? '');
        return out;
      }),
      temperature: options?.temperature !== undefined ? options.temperature : cfg.temperature ?? 0.7,
      max_tokens: options?.maxTokens ?? cfg.maxTokens ?? 4096,
    };
    if (tools && tools.length > 0) payload.tools = tools;
    if (options?.thinking) {
      // 仅在调用方明确要求时透传；默认关闭以兼容不支持 thinking 的厂家。
      payload.thinking = { type: 'enabled' };
    }
    return payload;
  }

  private async fetchOpenAICompatible(
    messages: ConversationMessage[],
    tools: any[] | undefined,
    options: LLMRequestOptions | undefined,
    callbacks: LLMStreamCallbacks | undefined
  ): Promise<LLMResult> {
    const cfg = this.config;
    const label = providerLabel(cfg.provider);
    const stream = !!callbacks;
    const url = resolveChatUrl(cfg.provider, cfg.baseUrl);
    const payload = this.buildPayload(messages, tools, options);
    if (stream) payload.stream = true;
    const signal = options?.signal;

    let response: Response;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        'User-Agent': 'StarUp/2.0.0',
      };
      // OpenCode Go：要求客户端自报身份，并为每个会话发送稳定的路由/缓存头。
      if (cfg.provider === 'opencode-go') {
        headers['x-opencode-session'] = cfg.sessionId || this.fallbackSessionId;
      }
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error: any) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      const detail = extractErrorDetail(error);
      logger.error('LLMService', `${label} API error: ${detail}`);
      throw new Error(`${label} API error: ${detail}`);
    }

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        /* ignore */
      }
      const detail = errorFromBody(response.status, bodyText);
      logger.error('LLMService', `${label} API error: ${detail}`);
      throw new Error(`${label} API error: ${detail}`);
    }

    if (!stream) {
      let data: any;
      try {
        data = await response.json();
      } catch (error: any) {
        if (signal?.aborted) throw error;
        throw new Error(`${label} API error: 响应不是合法 JSON（${extractErrorDetail(error)}）`);
      }
      const choice = data?.choices?.[0];
      const msg = choice?.message || {};
      const reasoning = pickDeltaText(msg.reasoning_content ?? msg.reasoning);
      const cb = callbacks as LLMStreamCallbacks | undefined;
      if (reasoning) cb?.onReasoning?.(reasoning);
      if (typeof msg.content === 'string' && msg.content) cb?.onChunk?.(msg.content);
      if (data?.usage) cb?.onUsage?.(data.usage);
      return {
        content: typeof msg.content === 'string' ? msg.content : pickDeltaText(msg.content),
        tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(data?.usage ? { usage: data.usage } : {}),
      };
    }

    // 某些兼容网关忽略 stream=true 直接返回 JSON
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      let data: any;
      try {
        data = await response.json();
      } catch (error: any) {
        if (signal?.aborted) throw error;
        throw new Error(`${label} Stream API error: ${extractErrorDetail(error)}`);
      }
      const msg = data?.choices?.[0]?.message || {};
      const reasoning = pickDeltaText(msg.reasoning_content ?? msg.reasoning);
      const content = typeof msg.content === 'string' ? msg.content : pickDeltaText(msg.content);
      if (reasoning) callbacks?.onReasoning?.(reasoning);
      if (content) callbacks?.onChunk?.(content);
      if (data?.usage) callbacks?.onUsage?.(data.usage);
      return {
        content,
        tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(data?.usage ? { usage: data.usage } : {}),
      };
    }

    return this.readSSEStream(response, label, callbacks, signal);
  }

  private async readSSEStream(
    response: Response,
    label: string,
    callbacks: LLMStreamCallbacks,
    signal?: AbortSignal
  ): Promise<LLMResult> {
    if (!response.body) throw new Error(`${label} Stream API error: 响应没有可读的流`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoning = '';
    let usage: LLMUsage | undefined;
    const toolCalls: any[] = [];

    const applyData = (dataText: string): boolean => {
      const trimmed = dataText.trim();
      if (!trimmed) return false;
      if (trimmed === '[DONE]') return true;
      let data: any;
      try {
        data = JSON.parse(trimmed);
      } catch {
        // 容忍非 JSON 的注释/心跳行
        return false;
      }
      if (data?.error) {
        const err = data.error;
        const msg = typeof err === 'string' ? err : err.message || JSON.stringify(err);
        throw new Error(`${label} Stream API error: ${msg}`);
      }
      if (data?.usage) {
        usage = data.usage;
        callbacks.onUsage?.(data.usage);
      }
      const choice = data?.choices?.[0];
      const delta = choice?.delta ?? choice?.message;
      if (delta) {
        const piece = pickDeltaText(delta.content);
        if (piece) {
          content += piece;
          callbacks.onChunk?.(piece);
        }
        const reasonPiece = pickDeltaText(delta.reasoning_content ?? delta.reasoning);
        if (reasonPiece) {
          reasoning += reasonPiece;
          callbacks.onReasoning?.(reasonPiece);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const index = typeof part.index === 'number' ? part.index : toolCalls.length;
            const existing = toolCalls[index] || (toolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } });
            if (part.id) existing.id = part.id;
            if (part.type) existing.type = part.type;
            if (part.function) {
              if (part.function.name) {
                // 个别网关会分片发送 name：只在尚未出现相同名称时追加
                if (!existing.function.name) existing.function.name = part.function.name;
                else if (!existing.function.name.endsWith(part.function.name)) existing.function.name += part.function.name;
              }
              if (part.function.arguments) existing.function.arguments += part.function.arguments;
            }
          }
        }
      }
      return data?.choices?.[0]?.finish_reason === 'stop' && false; // 继续读到 [DONE] 或流关闭以确保 usage 完整
    };

    try {
      let done = false;
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        // 同时支持 \n 与 \r\n 行结束符
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (!line) continue;
          if (line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const dataText = line.slice(5).trimStart();
          if (applyData(dataText)) {
            done = true;
            break;
          }
        }
      }
      if (!done) {
        buffer += decoder.decode();
        for (const rawLine of buffer.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          if (applyData(line.slice(5).trimStart())) break;
        }
      }
      if (done) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
      }
    } catch (error: any) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      if (String(error?.message || '').startsWith(`${label} Stream API error`)) throw error;
      const detail = extractErrorDetail(error);
      logger.error('LLMService', `${label} Stream API error: ${detail}`);
      throw new Error(`${label} Stream API error: ${detail}`);
    }

    const cleanedToolCalls = toolCalls.filter(Boolean).map((tc, idx) => ({
      id: tc.id || `call_${Date.now()}_${idx}`,
      type: tc.type || 'function',
      function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '' },
    }));
    return {
      content,
      tool_calls: cleanedToolCalls.length ? cleanedToolCalls : undefined,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Ollama（旧协议保留）
  // ---------------------------------------------------------------------------
  private ollamaUrl(): string {
    return resolveChatUrl('ollama', this.config.baseUrl);
  }

  private async callOllama(messages: ConversationMessage[], tools?: any[], options?: LLMRequestOptions): Promise<LLMResult> {
    const url = this.ollamaUrl();
    const payload: Record<string, any> = {
      model: this.config.model,
      messages: (messages as CompatMessage[]).map((m) => ({ role: m.role, content: m.content ?? '' })),
      stream: false,
      options: { temperature: options?.temperature ?? this.config.temperature ?? 0.7 },
    };
    if (tools && tools.length > 0) payload.tools = tools;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: options?.signal,
      });
      if (!response.ok) throw new Error(errorFromBody(response.status, await response.text().catch(() => '')));
      const data: any = await response.json();
      return {
        content: data?.message?.content || '',
        tool_calls: Array.isArray(data?.message?.tool_calls) && data.message.tool_calls.length
          ? data.message.tool_calls.map((tc: any, idx: number) => ({
              id: tc.id || `call_ollama_${idx}`,
              type: 'function',
              function: { name: tc.function?.name || '', arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}) },
            }))
          : undefined,
      };
    } catch (error: any) {
      if (options?.signal?.aborted || error?.name === 'AbortError') throw error;
      const detail = extractErrorDetail(error);
      logger.error('LLMService', `Ollama API error: ${detail}`);
      throw new Error(`Ollama API error: ${detail}`);
    }
  }

  private async callOllamaStream(messages: ConversationMessage[], tools?: any[], callbacks?: LLMStreamCallbacks, options?: LLMRequestOptions): Promise<LLMResult> {
    if (!callbacks) return this.callOllama(messages, tools, options);
    const url = this.ollamaUrl();
    const payload: Record<string, any> = {
      model: this.config.model,
      messages: (messages as CompatMessage[]).map((m) => ({ role: m.role, content: m.content ?? '' })),
      stream: true,
      options: { temperature: options?.temperature ?? this.config.temperature ?? 0.7 },
    };
    if (tools && tools.length > 0) payload.tools = tools;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: options?.signal,
      });
    } catch (error: any) {
      if (options?.signal?.aborted || error?.name === 'AbortError') throw error;
      throw new Error(`Ollama Stream API error: ${extractErrorDetail(error)}`);
    }
    if (!response.ok) {
      throw new Error(`Ollama Stream API error: ${errorFromBody(response.status, await response.text().catch(() => ''))}`);
    }
    if (!response.body) throw new Error('Ollama Stream API error: 响应没有可读的流');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    const toolCalls: any[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let data: any;
          try {
            data = JSON.parse(line);
          } catch {
            continue;
          }
          if (data.error) throw new Error(`Ollama Stream API error: ${typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error)}`);
          const piece: string = data.message?.content || '';
          if (piece) {
            content += piece;
            callbacks.onChunk?.(piece);
          }
          if (Array.isArray(data.message?.tool_calls)) {
            for (const tc of data.message.tool_calls) {
              toolCalls.push({
                id: tc.id || `call_ollama_${toolCalls.length}`,
                type: 'function',
                function: { name: tc.function?.name || '', arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}) },
              });
            }
          }
        }
      }
    } catch (error: any) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      if (options?.signal?.aborted || error?.name === 'AbortError') throw error;
      throw new Error(`Ollama Stream API error: ${extractErrorDetail(error)}`);
    }
    return { content, tool_calls: toolCalls.length ? toolCalls : undefined };
  }
}
