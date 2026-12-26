/**
 * StarUp 核心类型定义
 */

// ==================== Session 类型 ====================

export type SessionType = 'main' | 'sub' | 'acp';
export type SessionStatus = 'active' | 'idle' | 'completed' | 'error';

export interface Session {
  id: string;
  type: SessionType;
  status: SessionStatus;
  parentId?: string;           // 子代理的父会话ID
  createdAt: number;
  updatedAt: number;
  context: ConversationContext;
  memory: SessionMemory;
  allowedTools: string[];
  memoryAccess: 'none' | 'read' | 'write';
  timeout: number;
  callbackToParent: boolean;
}

export interface SpawnOptions {
  task: string;
  tools?: string[];
  memory_access?: 'none' | 'read' | 'write';
  timeout?: number;
  parent_callback?: boolean;
  /** 是否继承父会话的上下文（消息历史），默认 false */
  inherit_context?: boolean;
}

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

/**
 * 提取消息中的纯文本；图片块统一折叠为「[图片]」占位，不把 base64 当文字计数、压缩或展示。
 * 仅多模态模型调用路径保留完整 content parts（由 LLMService 按协议编码）。
 */
export function messageContentText(content: ConversationMessage['content'] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (part?.type === 'text') return String(part.text ?? '');
      if (part?.type === 'image_url') return '[图片]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ConversationContext {
  messages: ConversationMessage[];
  tokenCount: number;
  compressed: boolean;
  lastCompactAt?: number;
  compactCount?: number;
}

// ==================== Memory 类型 ====================

export interface SessionMemory {
  shortTerm: string[];         // 短期记忆（当前会话）
  dailyLog: string;            // 日记忆文件路径
  longTerm: string;            // 长期记忆文件路径
}

/**
 * 记忆类型
 * - user: 用户画像、偏好、背景知识（始终私有）
 * - feedback: 用户对工作方式的指导（默认私有）
 * - project: 项目进展、目标、事件（偏向团队）
 * - reference: 外部系统指针（通常团队）
 */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference' | 'autodream';

/**
 * 记忆文件 frontmatter 结构
 */
export interface MemoryFrontmatter {
  name: string;
  description: string;
  type: MemoryType | 'autodream';
  created?: string;            // ISO 日期
  updated?: string;            // ISO 日期
  tags?: string[];
}

/**
 * 解析后的记忆条目
 */
export interface ParsedMemory {
  path: string;                // 文件路径
  frontmatter: MemoryFrontmatter;
  content: string;             // 正文内容（不含 frontmatter）
  mtime: number;               // 修改时间
}

/**
 * AI 召回结果
 */
export interface RelevantMemory {
  memory: ParsedMemory;
  reason: string;              // 为什么相关
  freshness: string;           // 新鲜度描述
}

// ==================== Tool 类型 ====================

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameter[];
  handler: ToolHandler;
}

export interface ToolParameter {
  name: string;
  type: string;
  description: string;
  required: boolean;
  default?: any;
}

export type ToolHandler = (args: any, session: Session) => Promise<ToolResult>;

export interface ToolResult {
  success: boolean;
  data?: any;
  error?: string;
}

// ==================== Skill v1.1 类型（兼容） ====================

export interface SkillMetadata {
  name: string;
  description: string;
  version?: string;
  license?: string;
  tools?: string[];
  parameters?: SkillParameter[];
}

export interface SkillParameter {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

export interface Skill {
  id: string;
  metadata: SkillMetadata;
  content: string;             // SKILL.md 内容
  path: string;                // Skill 目录路径
  scripts?: Map<string, string>;
  resources?: Map<string, string>;
}

// ==================== Skill v1.2 新类型 ====================

// Skill 运行时类型
export type SkillRuntimeType = 'javascript' | 'python' | 'wasm';

// Skill 状态
export type SkillStatus = 'installed' | 'active' | 'disabled' | 'unloaded' | 'error' | 'upgrading';

// 权限范围
export interface NetworkPermissionScope {
  allow: string[];
  deny: string[];
}

export interface MemoryPermissionScope {
  scope: string[];
  retention?: string;          // 如 "7d", "24h"
  limit?: number;
}

// 权限声明
export interface Permission {
  id: string;
  scope: string[] | NetworkPermissionScope | MemoryPermissionScope;
}

// 依赖声明
export interface Dependency {
  id: string;
  version: string;             // semver 范围
  optional?: boolean;
  registry?: string;           // 私有源
}

// 运行时配置
export interface RuntimeConfig {
  type: SkillRuntimeType;
  entry: string;
  compatible_with?: string[];  // 如 ["node18", "bun1.0"]
}

// 集成配置
export interface IntentIntegration {
  model: 'light' | 'standard' | 'heavy';
  examples: string[];
}

export interface ContextIntegration {
  retention_turns: number;
}

export interface IntegrationsConfig {
  intent_recognition?: IntentIntegration;
  context?: ContextIntegration;
}

// 资源限制
export interface ResourceLimits {
  max_memory?: string;         // 如 "128mb"
  timeout_ms?: number;
  max_cpu_percent?: number;
}

// manifest.yaml 结构
export interface SkillManifest {
  id: string;                  // 反向域名格式
  name: string;
  version: string;             // semver
  api_version: string;         // 如 "1.2"
  author: string;
  license: string;
  description: string;
  homepage?: string;
  
  runtime: RuntimeConfig;
  permissions: Permission[];
  dependencies?: Dependency[];
  integrations?: IntegrationsConfig;
  resources?: ResourceLimits;
}

// Skill 包（v1.2）
export interface SkillPackage {
  manifest: SkillManifest;
  path: string;                // 安装路径
  content?: string;            // SKILL.md/PROMPT.md 内容
  assets?: Map<string, string>;
  schemas?: Map<string, any>;
  status: SkillStatus;
  installedAt: number;
  updatedAt: number;
}

// ==================== Channel 类型 ====================

export interface ChannelConfig {
  name: string;
  enabled: boolean;
  credentials: Record<string, string>;
  options?: Record<string, any>;
}

// ==================== Cron & Heartbeat ====================

export interface ScheduledTask {
  id: string;
  name: string;
  schedule: string;            // crontab 格式
  prompt: string;              // 触发时发送给 AI 的提示词
  enabled: boolean;
  createdAt: number;
  lastRun?: number;
  runCount: number;
}

export interface TaskExecutor {
  execute: (prompt: string) => Promise<void>;
}

export interface CronJob {
  id: string;
  schedule: string;            // crontab 格式
  action: 'skill' | 'message' | 'spawn';
  target: string;
  parameters?: any;
  enabled: boolean;
}

export interface HeartbeatConfig {
  interval: number;            // 毫秒，默认 30 分钟
  tasks: HeartbeatTask[];
}

export interface HeartbeatTask {
  name: string;
  handler: () => Promise<void>;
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

// ==================== 系统配置 ====================

export interface RegistryConfig {
  name: string;
  url: string;
  priority: number;
  auth?: {
    type: 'token' | 'oauth';
    token?: string;
    client_id?: string;
  };
}

export interface SecurityConfig {
  allowed_registries?: string[];
  require_signature?: boolean;
  permission_policy?: {
    deny_permissions?: string[];
    require_approval?: string[];
    max_network_domains?: number;
  };
}

export interface SystemConfig {
  llm: LLMConfig;
  channels: ChannelConfig[];
  cron: CronJob[];
  heartbeat: HeartbeatConfig;
  memory: {
    compressionThreshold: number;
    vectorDbEnabled: boolean;
  };
  sandbox: {
    enabled: boolean;
    timeout: number;
  };
  // v1.2 新增
  registries?: RegistryConfig[];
  install?: {
    default_registry: string;
    auto_update: boolean;
    verify_signature: boolean;
  };
  dependency?: {
    resolution: 'auto' | 'conservative' | 'latest';
    allow_multi_version: boolean;
    cache_ttl: string;
  };
  security?: SecurityConfig;
}
