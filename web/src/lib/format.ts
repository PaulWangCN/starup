// 通用格式化 / 小工具
import type { ProviderKind, TaskStatus } from '../types';

export function relativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return '—';
  const diff = now - ts;
  if (diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day} 天前`;
  return formatDate(ts);
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) {
    return `${mm}-${dd} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', deepseek: 'DeepSeek',
  openrouter: 'OpenRouter', 'opencode-go': 'OpenCode Go', opencode: 'OpenCode Zen',
  'siliconflow-cn': '硅基流动', 'alibaba-cn': '阿里云百炼', zhipuai: '智谱 GLM', zai: 'Z.ai',
  'moonshotai-cn': 'Kimi / Moonshot', 'tencent-tokenhub': '腾讯云 TokenHub', volcengine: '火山方舟',
  qianfan: '百度千帆', iflytek: '讯飞星火', stepfun: '阶跃星辰', lingyiwanwu: '零一万物',
  minimax: 'MiniMax', baichuan: '百川智能', groq: 'Groq', cerebras: 'Cerebras', mistral: 'Mistral',
  cohere: 'Cohere', xai: 'xAI', togetherai: 'Together AI', 'fireworks-ai': 'Fireworks AI',
  'deepinfra': 'DeepInfra', nebius: 'Nebius', hyperbolic: 'Hyperbolic', 'novita-ai': 'Novita AI',
  sambanova: 'SambaNova', lambda: 'Lambda', modelscope: '魔搭 ModelScope', requesty: 'Requesty',
  poe: 'Poe', portkey: 'Portkey', azure: 'Azure OpenAI', 'google-vertex': 'Google Vertex AI',
  'cloudflare-workers-ai': 'Cloudflare Workers AI', ollama: 'Ollama', lmstudio: 'LM Studio',
  vllm: 'vLLM', llamacpp: 'llama.cpp', localai: 'LocalAI', 'litellm-proxy': 'LiteLLM',
  'github-models': 'GitHub Models', perplexity: 'Perplexity',
};

export const PROVIDER_DEFAULT_BASE_URL: Record<string, string> = {
  deepseek: 'https://api.deepseek.com/v1',
  'opencode-go': 'https://opencode.ai/inference/go/openai/v1',
};

export function providerLabel(kind: string): string {
  return PROVIDER_LABELS[kind] || kind;
}

export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

/** 把 #rrggbb 颜色转成带透明度的 rgba；解析失败时退回强调色 */
export function colorWithAlpha(color: string | null | undefined, alpha: number, fallback = '91,140,255'): string {
  if (!color) return `rgba(${fallback}, ${alpha})`;
  let hex = color.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (m) {
    const num = parseInt(m[1], 16);
    return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
  }
  return `rgba(${fallback}, ${alpha})`;
}

export function prettyJson(raw: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function firstLine(text: string): string {
  return (text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
}

export function statusLabel(status: TaskStatus): string {
  switch (status) {
    case 'discussion':
      return '讨论中';
    case 'todo':
      return '待执行';
    case 'in_progress':
      return '执行中';
    case 'to_test':
      return '待测试';
    case 'testing':
      return '测试中';
    case 'done':
      return '已完成';
    case 'cancelled':
      return '已取消';
    default:
      return status || '未知阶段';
  }
}

export function sameModelList(a: { id: string; name?: string }[], b: { id: string; name?: string }[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || (a[i].name ?? '') !== (b[i].name ?? '')) return false;
  }
  return true;
}

export function mergeModels(
  existing: { id: string; name?: string }[],
  incoming: { id: string; name?: string }[],
): { id: string; name?: string }[] {
  const seen = new Set(existing.map((m) => m.id));
  const out = existing.map((m) => ({ ...m }));
  for (const m of incoming) {
    if (!m || !m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m.name ? { id: m.id, name: m.name } : { id: m.id });
  }
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
