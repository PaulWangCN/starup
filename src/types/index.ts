/**
 * StarUp 核心类型定义
 * 仅保留 Web 控制台 / 桌面端与 LLM 调用链路仍在使用的对话与模型配置类型。
 */

// ==================== 对话上下文 ====================

/** 协议无关的多模态内容块：文本 + 图片 data URL；由各协议适配器转成对应格式。 */
export type ConversationContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ConversationContentPart[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  timestamp: number;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

// ==================== LLM 配置 ====================

export type LLMProvider = 
  | 'deepseek' 
  | 'opencode-go'
  | 'openai' 
  | 'anthropic' 
  | 'google' 
  | 'alibaba' 
  | 'moonshot' 
  | 'baichuan'
  | 'ollama';

/** 线协议：OpenAI 兼容 / Anthropic Messages / Gemini generateContent / Ollama。 */
export type LLMProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama';

export interface LLMConfig {
  provider: LLMProvider | (string & {});
  apiKey: string;
  baseUrl?: string;
  model: string;
  /** 不指定时按 provider 名称推断：anthropic/google/gemini/ollama 走原生协议，其余走 OpenAI 兼容。 */
  protocol?: LLMProtocol;
  temperature?: number;
  maxTokens?: number;
  /** 会话标识：用于 OpenCode Go 的 x-opencode-session 路由/缓存头，同一会话保持稳定。 */
  sessionId?: string;
  /** 共享限流门控的供应商标识（同 key 的请求共享冷却与并发额度）；缺省按 provider + baseUrl + model 推导。 */
  rateLimitKey?: string;
}
