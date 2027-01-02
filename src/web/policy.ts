import {
  AutonomyPolicy,
  PolicyCategory,
  PolicyEffect,
} from './types';
import { Store } from './store';
import { DELEGATE_READONLY_TOOL_NAMES, MEMORY_TOOL_NAMES } from './tools';

export const AUTONOMY_SETTING_KEY = 'autonomy_policy';

export const DEFAULT_AUTONOMY_POLICY: AutonomyPolicy = {
  read: 'auto',
  write: 'auto',
  exec: 'auto',
  network: 'auto',
  publish: 'ask',
  secrets: 'ask',
  delete: 'ask',
};

export const POLICY_CATEGORIES: Array<{ key: PolicyCategory; label: string; description: string }> = [
  { key: 'read', label: '读取与检索', description: '读文件、列目录、搜索代码' },
  { key: 'write', label: '修改代码与文档', description: '写入/编辑工作区文件' },
  { key: 'exec', label: '执行命令与测试', description: '运行终端命令、构建、测试' },
  { key: 'network', label: '访问网络', description: '抓取网页、拉取远端资源' },
  { key: 'publish', label: '发布与推送', description: 'git push、提 PR、合并、发包、部署' },
  { key: 'secrets', label: '密钥与敏感配置', description: '访问 .env、凭据、token 等' },
  { key: 'delete', label: '删除与破坏性操作', description: '递归删除、reset --hard、删库等' },
];

const EFFECTS: PolicyEffect[] = ['auto', 'ask', 'deny'];

export function normalizePolicy(raw: unknown): AutonomyPolicy {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_AUTONOMY_POLICY };
  for (const { key } of POLICY_CATEGORIES) {
    const value = input[key];
    if (typeof value === 'string' && (EFFECTS as string[]).includes(value)) out[key] = value as PolicyEffect;
  }
  return out;
}

export function loadPolicy(store: Store): AutonomyPolicy {
  const raw = store.getSetting(AUTONOMY_SETTING_KEY);
  if (!raw) return { ...DEFAULT_AUTONOMY_POLICY };
  try {
    return normalizePolicy(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_AUTONOMY_POLICY };
  }
}

export function savePolicy(store: Store, patch: unknown): AutonomyPolicy {
  const current = loadPolicy(store);
  const merged = normalizePolicy({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  store.setSetting(AUTONOMY_SETTING_KEY, JSON.stringify(merged));
  return merged;
}

/**
 * delegate：只读子代理运行模式（只允许只读检索工具，其余一律硬拒绝）。
 * merge：任务对话里的「合并冲突自动处理」运行模式（非 consult、非只读；不提供编排工具）。
 */
export type WorkMode = 'chat' | 'plan' | 'step' | 'review' | 'merge' | 'delegate' | 'coordinator' | 'worker';

export interface ToolAssessment {
  category: PolicyCategory;
  effect: PolicyEffect;
  /** 同一动作的稳定标识：本任务内"始终允许"按它生效。 */
  actionKey: string;
  title: string;
  detail: string;
  target: string;
  effectText: string;
  risk: 'low' | 'medium' | 'high';
  /** 与策略无关的硬性禁止（例如验证者只读），命中后直接拒绝且不产生审批。 */
  hardDeny?: string;
}

export const AUTO_TOOLS = new Set([
  'submit_plan',
  'report_review',
  'save_artifact',
  // 长期记忆具名工具（add_memory / search_memory / list_memories / update_memory / forget_memory /
  // consolidate_memories）。
  ...MEMORY_TOOL_NAMES,
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'delegate_task',
  'code_diagnostics',
  'code_impact',
  'dispatch_worker',
  'message_worker',
  'wait_worker',
  'list_workers',
  'merge_worker',
  'stop_worker',
  'submit_report',
  'submit_verification',
  'complete_task',
  'update_progress',
  'record_verification',
]);
/** 写入/编辑类工具。 */
const WRITE_TOOLS = new Set(['write', 'edit']);

function clip(text: string, max = 240): string {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 写/改工具的审批展示文本：参数 content / new_string / old_string。 */
function editDetailText(args: Record<string, any>): string {
  const v = args?.content ?? args?.new_string ?? args?.old_string ?? '';
  return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v);
}

const REDIRECT_IGNORED_TARGET = /^(\/dev\/(null|stdout|stderr)|\$null|nul)$/i;

/** 命令位置（行首或 ; & | 之后）是否出现指定动词之一。 */
function hasCommandVerb(command: string, verbs: string): boolean {
  return new RegExp(`(?:^|[;&|])\\s*(?:${verbs})\\b`, 'i').test(command || '');
}

/**
 * 命令是否包含会写入文件的输出重定向（> / >>）。
 * 忽略 fd 复制（2>&1、>&2）、黑洞目标（/dev/null、$null、NUL）以及比较/箭头运算符（>=、=>）。
 */
export function hasWriteRedirect(command: string): boolean {
  const cleaned = (command || '').replace(/\d*>&\d+/g, ' ');
  const re = /(^|[^<>=&\-])(>>?)\s*([^\s&|;<>]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned))) {
    const rawTarget = m[3] || '';
    const target = rawTarget.replace(/^['"]|['"]$/g, '');
    if (!target) continue;
    if (rawTarget.startsWith('=')) continue;
    if (REDIRECT_IGNORED_TARGET.test(target)) continue;
    if (/^&?\d+$/.test(target)) continue;
    return true;
  }
  return false;
}

export function classifyCommand(command: string): {
  category: PolicyCategory;
  actionKey: string;
  label: string;
  risk: 'low' | 'medium' | 'high';
  effectText: string;
} {
  const cmd = (command || '').trim();
  const lower = cmd.toLowerCase();
  if (/\bgit\s+push\b/.test(lower)) {
    return {
      category: 'publish',
      actionKey: 'publish:git-push',
      label: '推送代码到远端',
      risk: 'high',
      effectText: '会把本地提交推送到远端分支，协作方与 CI 会立即看到；可能触发自动部署。',
    };
  }
  if (/\bgh\s+pr\s+(merge|create|edit|close)\b/.test(lower) || /\bgh\s+release\b/.test(lower)) {
    return {
      category: 'publish',
      actionKey: 'publish:gh-pr',
      label: '创建或合并 Pull Request',
      risk: 'high',
      effectText: '会在 GitHub 上创建/修改/合并 PR，影响远端仓库与协作者。',
    };
  }
  if (/\b(npm|pnpm|yarn|bun)\s+publish\b|\btwine\s+upload\b|\bdocker\s+push\b/.test(lower)) {
    return {
      category: 'publish',
      actionKey: 'publish:release',
      label: '发布软件包或镜像',
      risk: 'high',
      effectText: '会把产物发布到包仓库或镜像仓库，外部用户可能立即获取。',
    };
  }
  if (/\b(kubectl\s+(apply|delete|rollout)|terraform\s+(apply|destroy)|vercel\s+(deploy|--prod)|netlify\s+deploy|wrangler\s+(deploy|publish)|serverless\s+deploy|helm\s+(install|upgrade))\b/.test(lower)) {
    return {
      category: 'publish',
      actionKey: 'publish:deploy',
      label: '部署到运行环境',
      risk: 'high',
      effectText: '会改动线上或预发环境，可能影响真实用户流量。',
    };
  }
  if (
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-rf|-fr)\b/.test(lower) ||
    /\bremove-item\b[^\n]*-recurse\b/.test(lower) ||
    /\b(rmdir|rd)\s+\/s\b/.test(lower) ||
    /\bdel\s+\/[a-z]*[fsq]/.test(lower)
  ) {
    return {
      category: 'delete',
      actionKey: 'delete:recursive-remove',
      label: '递归删除文件',
      risk: 'high',
      effectText: '会批量且通常不可恢复地删除文件或目录，可能包含未提交的工作。',
    };
  }
  if (/\bgit\s+reset\s+--hard\b/.test(lower)) {
    return {
      category: 'delete',
      actionKey: 'delete:git-reset-hard',
      label: '强制重置工作区',
      risk: 'high',
      effectText: 'git reset --hard 会丢弃所有未提交改动并移动分支指针，不可恢复。',
    };
  }
  if (/\bgit\s+clean\s+-[a-z]*f/.test(lower)) {
    return {
      category: 'delete',
      actionKey: 'delete:git-clean',
      label: '清理未跟踪文件',
      risk: 'high',
      effectText: 'git clean -f 会永久删除未跟踪的文件与目录。',
    };
  }
  if (/\bgit\s+branch\s+-d\b|\bgit\s+branch\s+--delete\b|--force\b[^\n]*\bgit\s+branch\b|\bgit\s+branch\b[^\n]*\s-D\b/.test(lower)) {
    return {
      category: 'delete',
      actionKey: 'delete:git-branch-delete',
      label: '删除代码分支',
      risk: 'high',
      effectText: '会删除分支引用，未合并的提交可能难以找回。',
    };
  }
  if (/\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bdelete\s+from\b/.test(lower)) {
    return {
      category: 'delete',
      actionKey: 'delete:database',
      label: '删除数据库数据',
      risk: 'high',
      effectText: '会删除表结构或数据，可能不可恢复。',
    };
  }
  if (
    /(^|[\s"'=])(\.env(\.[a-z0-9_-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?|id_rsa|id_ed25519|secrets?\.(json|ya?ml|txt))([\s"']|$)/i.test(cmd) ||
    /\b(printenv|env)\b\s*($|\|)|\$env:[a-z_]*key|\bprocess\.env\b|\bget-childitem\s+env:|\baws\s+configure\s+get\b/.test(lower)
    || /\bgit\s+credential\b|\bgh\s+auth\s+token\b/.test(lower)
  ) {
    return {
      category: 'secrets',
      actionKey: 'secrets:read',
      label: '访问密钥或敏感配置',
      risk: 'high',
      effectText: '命令可能读取密钥、令牌或私有配置，内容可能被写入日志或发送到外部。',
    };
  }
  if (
    /\b(curl|wget|invoke-webrequest|invoke-restmethod|ssh|scp|sftp|ftp|nc|ncat|telnet)\b/.test(lower) ||
    /\bgit\s+(clone|fetch|pull|ls-remote)\b/.test(lower) ||
    /\b(npm|pnpm|yarn|bun)\s+(install|add|update|ci|i|uninstall|remove|link)\b|\bpip3?\s+install\b|\bcargo\s+add\b|\bgo\s+get\b/.test(lower)
  ) {
    return {
      category: 'network',
      actionKey: 'network:command',
      label: '通过网络获取或同步资源',
      risk: 'medium',
      effectText: '命令会访问外部网络，可能下载并执行第三方代码或同步远端改动。',
    };
  }
  // ---- 删除类补充：非递归删除；git rm ----
  if (/\bgit\s+rm\b/.test(lower)) {
    return {
      category: 'delete',
      actionKey: 'delete:git-rm',
      label: '删除 Git 跟踪的文件',
      risk: 'high',
      effectText: 'git rm 会删除工作区文件并暂存删除记录。',
    };
  }
  if (hasCommandVerb(cmd, 'rm|del|erase|remove-item|rmdir|rd')) {
    return {
      category: 'delete',
      actionKey: 'delete:file',
      label: '删除文件或目录',
      risk: 'high',
      effectText: '会删除工作区内的文件或目录，可能不可恢复。',
    };
  }
  // ---- 写入类：重定向/写入命令，会改动工作区文件或 Git 元数据 ----
  if (hasWriteRedirect(cmd)) {
    return {
      category: 'write',
      actionKey: 'write:shell-redirect',
      label: '重定向写入文件',
      risk: 'high',
      effectText: '会用 > 或 >> 把输出写入文件，覆盖或追加现有内容。',
    };
  }
  if (hasCommandVerb(cmd, 'tee')) {
    return { category: 'write', actionKey: 'write:tee', label: '写入文件（tee）', risk: 'high', effectText: 'tee 会把内容写入文件。' };
  }
  if (/\b(sed|perl)\b[^\n\r]*\s-i(\s|\.|$)/.test(cmd)) {
    return { category: 'write', actionKey: 'write:in-place-edit', label: '原地编辑文件', risk: 'high', effectText: 'sed/perl -i 会原地改写文件内容。' };
  }
  if (hasCommandVerb(cmd, 'set-content|out-file|add-content|new-item|copy-item|move-item|rename-item|clear-content|set-item|export-csv|copy|move|ren|rename|xcopy|robocopy')) {
    return { category: 'write', actionKey: 'write:file-op', label: '创建或改写文件', risk: 'high', effectText: '该命令会创建、复制、移动或改写文件。' };
  }
  if (hasCommandVerb(cmd, 'touch|mkdir|cp|mv|ln|chmod|chown|dd|patch|truncate|rsync')) {
    return { category: 'write', actionKey: 'write:file-op', label: '创建或改写文件', risk: 'high', effectText: '该命令会创建、复制、移动或改写文件，或改动文件属性。' };
  }
  if (/\b(prettier|eslint|stylelint|ruff|biome)\b[^\n\r]*\s--(write|fix)\b/.test(lower) || /\b(cargo\s+fmt|go\s+fmt|gofmt|rustfmt)\b/.test(lower)) {
    return { category: 'write', actionKey: 'write:formatter', label: '格式化改写源码', risk: 'medium', effectText: '格式化/自动修复会改写工作区源码文件。' };
  }
  if (/\bgit\s+(?:-\S+\s+\S+\s+)?(add|commit|checkout|switch|stash|merge|rebase|cherry-pick|revert|restore|mv|apply|am|init|worktree|reset)\b/.test(lower)) {
    return { category: 'write', actionKey: 'write:git-mutate', label: '修改 Git 工作区或提交历史', risk: 'medium', effectText: '该 Git 子命令会改动工作区文件、索引或提交历史。' };
  }
  if (/\b(node|deno|bun)\b[^\n\r]*\s(-e|--eval|-p|--print)\b/.test(lower) || /\bpython3?\b[^\n\r]*\s-c\b/.test(lower)) {
    if (/(writefilesync|writefile|appendfile|createwritestream|unlink|rmsync|renamesync|mkdirsync|copyfile|open\s*\([^)]*['"][wax])/.test(lower)) {
      return { category: 'write', actionKey: 'write:inline-script', label: '内联脚本写入文件', risk: 'high', effectText: '内联脚本包含写文件/删除文件调用。' };
    }
  }
  if (/\b((powershell|pwsh)(\.exe)?\b[^\n\r]*\s-(c|command)\b|cmd(\.exe)?\s+\/c\b)/.test(lower)) {
    return { category: 'write', actionKey: 'write:shell-wrapper', label: '内联 Shell 包装命令', risk: 'high', effectText: '包装执行的 Shell 命令无法保证只读，按会改动工作区处理。' };
  }
  return {
    category: 'exec',
    actionKey: 'exec:command',
    label: '执行终端命令',
    risk: 'low',
    effectText: '在当前任务的隔离工作区内执行命令，并在会话中展示结果。',
  };
}

export function assessToolCall(
  toolName: string,
  argsRaw: Record<string, any>,
  mode: WorkMode,
  policy: AutonomyPolicy,
  opts: { consultExec?: boolean } = {}
): ToolAssessment {
  const name = typeof toolName === 'string' ? toolName : String(toolName ?? '');
  const args: Record<string, any> = argsRaw && typeof argsRaw === 'object' ? argsRaw : {};
  // 只读子代理（delegate）：只能调用只读检索白名单；其他任何工具（含写入、执行、MCP、发布、递归 delegate_task）一律硬拒绝，
  // 不走 ask/审批，也不受自主权策略放宽。这是「工具集不提供」之外的第二道硬保障，防止模型幻觉调用。
  if (mode === 'delegate') {
    if (DELEGATE_READONLY_TOOL_NAMES.has(name) && name !== 'delegate_task') {
      const target = String(args?.file_path ?? args?.path ?? args?.pattern ?? args?.url ?? args?.query ?? args?.file ?? args?.symbol ?? '');
      return {
        category: 'read',
        effect: 'auto',
        actionKey: `read:${name}`,
        title: `只读子代理读取：${clip(target, 80) || '工作区'}`,
        detail: `工具 ${name}`,
        target,
        effectText: '只读子代理只能读取工作区内容。',
        risk: 'low',
      };
    }
    const allowText =
      'read、glob、grep、code_search、code_references、code_context、code_diagnostics、code_impact、search_memory、list_memories、web_search、web_fetch、knowledge_search、knowledge_read';
    return {
      category: 'exec',
      effect: 'deny',
      actionKey: `delegate:deny:${name}`,
      title: `只读子代理越权调用：${name}`,
      detail: clip(JSON.stringify(args ?? {}), 300),
      target: name,
      effectText: '',
      risk: 'high',
      hardDeny: `只读子代理只能调用只读检索工具（${allowText}），禁止调用 ${name}。请直接基于已读到的内容作答，不要尝试写入、执行命令或再次委派；需要改动或进一步检查时在结论里写明建议，由主 Agent 处理。`,
    };
  }
  const readonlyMode = mode === 'plan' || mode === 'review';
  // 浏览器验收证据：执行/验收阶段可用，只访问 http/https 并被本机浏览器读取；按网络策略授权。
  if (name === 'capture_browser_evidence') {
    if (mode === 'step' || mode === 'review') {
      return {
        category: 'network',
        effect: policy.network,
        actionKey: 'network:capture-browser-evidence',
        title: `采集浏览器验收证据：${clip(String(args?.url ?? ''), 100)}`,
        detail: String(args?.url ?? ''),
        target: String(args?.url ?? ''),
        effectText: '会用本机无头浏览器访问该页面，并把截图、控制台错误与失败请求作为验收证据保存。',
        risk: 'low',
      };
    }
    return {
      category: 'exec',
      effect: 'deny',
      actionKey: 'evidence:unavailable',
      title: '采集浏览器验收证据',
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
      hardDeny: 'capture_browser_evidence 仅在任务工作流的执行（step）/验收（review）阶段可用；当前模式不提供该工具。',
    };
  }
  // 只读子代理委派：工作流执行/验收阶段与普通对话（含任务对话）可用（delegate_task 已加入 AUTO_TOOLS，这里收紧模式范围并自动放行）。
  // 规划阶段与只读子代理自身即便模型幻觉调用也会被策略层硬拒绝。
  if (name === 'delegate_task') {
    if (mode === 'step' || mode === 'review' || mode === 'chat') {
      return {
        category: 'read',
        effect: 'auto',
        actionKey: 'auto:delegate_task',
        title: `只读子代理委派：${clip(String(args?.label ?? ''), 40) || '未命名'}`,
        detail: '',
        target: String(args?.label ?? ''),
        effectText: '',
        risk: 'low',
      };
    }
    return {
      category: 'exec',
      effect: 'deny',
      actionKey: 'delegate:unavailable',
      title: '只读子代理委派',
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
      hardDeny: 'delegate_task 仅在工作流执行（step）/验收（review）或对话模式可用；当前模式不提供该工具。',
    };
  }
  // 结构化提问：只向用户收集决策/信息，不触达工作区或外部系统，所有非委派模式一律自动放行。
  // 真正调用前由 runner 先做参数校验；即使参数无效也不会产生副作用。
  if (name === 'ask_user') {
    return {
      category: 'exec',
      effect: 'auto',
      actionKey: 'auto:ask_user',
      title: `向用户提问：${clip(String(args?.title ?? ''), 60) || '等待你的决定'}`,
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
    };
  }
  // git 交付动作（commit / merge / push）：确认门禁内建在动作与工具内（merge/push 未获工作区约定授权时需 confirmed），策略层不额外拦截。
  if (name === 'git_deliver') {
    const action = String(args?.action ?? '').trim() || '未知动作';
    return {
      category: 'exec',
      effect: 'auto',
      actionKey: 'exec:git_deliver',
      title: `git 交付动作：${clip(action, 20)}`,
      detail: clip(JSON.stringify(args ?? {}), 300),
      target: action,
      effectText: '会按用户确认与工作区约定对任务分支执行 commit / merge / push。',
      risk: 'medium',
    };
  }
  // 联网搜索/抓取：只读检索外部公开网页，风险低；按「访问网络」策略控制（默认 auto，无需审批），只读子代理经白名单自动放行。
  if (name === 'web_search') {
    const query = String(args?.query ?? '').trim();
    const site = typeof args?.site === 'string' && args.site.trim() ? `（站内：${clip(args.site.trim(), 80)}）` : '';
    return {
      category: 'network',
      effect: policy.network,
      actionKey: 'network:web-search',
      title: `联网搜索：${clip(query, 100) || '（未提供 query）'}`,
      detail: clip(`query=${query}${site}`, 300),
      target: clip(query, 120),
      effectText: '会向公开搜索引擎或已配置的搜索 API 发起外部请求，查询词对服务方可见。',
      risk: 'low',
    };
  }
  if (name === 'web_fetch') {
    const url = String(args?.url ?? '').trim();
    return {
      category: 'network',
      effect: policy.network,
      actionKey: 'network:web-fetch',
      title: `访问网页：${clip(url, 100)}`,
      detail: clip(url, 300),
      target: clip(url, 120),
      effectText: '会发起外部网络请求（仅公网 http/https），目标站点可以看到请求来源。',
      risk: 'low',
    };
  }
  // 交互式浏览器：验证任务/Worker 可用（按网络策略）；截图落盘按写文件策略，只读阶段拒绝。
  if (name === 'browser') {
    const action = String(args?.action ?? '').trim().toLowerCase() || '未知动作';
    const target = clip(
      String(args?.url ?? args?.selector ?? args?.ref ?? args?.text ?? args?.label ?? args?.expression ?? ''),
      100
    );
    if (mode === 'chat') {
      return {
        category: 'exec',
        effect: 'deny',
        actionKey: 'browser:unavailable',
        title: `交互式浏览器：${action}`,
        detail: '',
        target: '',
        effectText: '',
        risk: 'low',
        hardDeny: 'browser 仅在任务工作区运行中可用：普通咨询对话没有可操作的项目工作区。请先调用 start_task 创建任务（或让用户点「开始开发」），再启动开发服务器并用浏览器验证。',
      };
    }
    if (action === 'screenshot') {
      const a: ToolAssessment = {
        category: 'write',
        effect: policy.write,
        actionKey: 'write:browser-screenshot',
        title: `浏览器截图：${target || '当前页面'}`,
        detail: clip(JSON.stringify({ path: args?.path, fullPage: args?.fullPage }), 200),
        target,
        effectText: '会把页面截图保存到会话工作目录内的 PNG 文件。',
        risk: 'low',
      };
      if (readonlyMode) {
        a.effect = 'deny';
        a.hardDeny = `${mode === 'review' ? '验证阶段' : '规划阶段'}只读：不能把截图写入工作区文件；需要截图证据请用 capture_browser_evidence（写入验收证据库），或只用 snapshot / console 检查页面。`;
      }
      return a;
    }
    return {
      category: 'network',
      effect: policy.network,
      actionKey: `network:browser-${action}`,
      title: `浏览器操作：${action}${target ? ` ${target}` : ''}`,
      detail: clip(JSON.stringify(args ?? {}), 300),
      target,
      effectText:
        action === 'evaluate'
          ? '会在真实浏览器页面中执行 JavaScript 并读取返回值。'
          : '会用本机无头浏览器访问/操作页面：公网请求逐个做 SSRF 校验，回环地址仅对主动导航到 localhost 的页面开放。',
      risk: action === 'evaluate' ? 'medium' : 'low',
    };
  }
  // 本地 Web 开发服务器：后台常驻进程，启动命令按 bash 的命令分类套用策略；只读阶段禁止改文件/发布/删除/凭据类启动命令。
  if (name === 'web_server') {
    if (mode === 'chat') {
      return {
        category: 'exec',
        effect: 'deny',
        actionKey: 'web_server:unavailable',
        title: 'Web 开发服务器',
        detail: '',
        target: '',
        effectText: '',
        risk: 'low',
        hardDeny: 'web_server 仅在任务工作区运行中可用：普通咨询对话没有任务工作区。请先调用 start_task 创建任务（或让用户点「开始开发」）。',
      };
    }
    const action = String(args?.action ?? 'start').trim().toLowerCase() || 'start';
    if (action === 'start') {
      const command = String(args?.command ?? '');
      const cls = classifyCommand(command || 'web_server');
      const a: ToolAssessment = {
        category: cls.category,
        effect: policy[cls.category],
        actionKey: `exec:web_server:${cls.actionKey}`,
        title: `启动 Web 服务器：${clip(command, 100)}`,
        detail: `$ ${clip(command, 600)}${args?.port ? `（端口 ${String(args.port)}）` : ''}`,
        target: clip(command, 120),
        effectText: `在后台启动本地开发/预览服务器并等待端口就绪；进程由本次运行托管并在结束时自动停止。${cls.effectText ? ` ${cls.effectText}` : ''}`,
        risk: cls.risk,
      };
      if (readonlyMode && (cls.category === 'write' || cls.category === 'publish' || cls.category === 'delete' || cls.category === 'secrets')) {
        a.hardDeny = `${mode === 'review' ? '验证阶段' : '规划阶段'}只读：不能启动${cls.label}类的开发服务器命令。`;
        a.effect = 'deny';
      }
      if (mode === 'plan') {
        a.hardDeny = '规划阶段只读：不能启动本地开发服务器；请在执行阶段用 web_server 启动并验证。';
        a.effect = 'deny';
      }
      return a;
    }
    if (action === 'logs' || action === 'list') {
      return {
        category: 'read',
        effect: policy.read,
        actionKey: `read:web_server:${action}`,
        title: `查看 Web 服务器${action === 'logs' ? '日志' : '列表'}`,
        detail: clip(JSON.stringify(args ?? {}), 200),
        target: String(args?.serverId ?? ''),
        effectText: '只读取本次运行启动的服务器状态与输出。',
        risk: 'low',
      };
    }
    if (action === 'stop') {
      return {
        category: 'exec',
        effect: policy.exec,
        actionKey: 'exec:web_server:stop',
        title: `停止 Web 服务器${args?.serverId ? `：${clip(String(args.serverId), 20)}` : '（全部）'}`,
        detail: clip(JSON.stringify(args ?? {}), 200),
        target: String(args?.serverId ?? ''),
        effectText: '会结束本次运行启动的本地开发服务器进程树。',
        risk: 'low',
      };
    }
    return {
      category: 'exec',
      effect: 'deny',
      actionKey: 'web_server:unknown',
      title: `Web 开发服务器：${clip(action, 30)}`,
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
      hardDeny: `未知的 web_server action：${action}（支持 start / logs / stop / list）。`,
    };
  }
  // 合并冲突自动处理（merge）：不是规划/验收阶段，不提供 submit_plan / report_review。
  // 模型幻觉调用时直接拒绝，避免在冲突处理回合误触发计划提交或验收。
  // 本地知识库工具（knowledge_search / knowledge_read）：只读、无副作用；与 read/glob/grep 同级（读取策略，默认 auto）。
  // 只读子代理已在上面的 delegate 白名单分支自动放行。
  if (name === 'knowledge_search' || name === 'knowledge_read') {
    const target =
      name === 'knowledge_search'
        ? String(args?.query ?? '').trim()
        : String(args?.id ?? '').trim();
    return {
      category: 'read',
      effect: policy.read,
      actionKey: `read:${name}`,
      title:
        name === 'knowledge_search'
          ? `检索本地知识库：${clip(target, 100) || '（未提供 query）'}`
          : `读取知识文档：${clip(target, 100) || '（未提供 id）'}`,
      detail: clip(
        name === 'knowledge_search'
          ? `query=${target}${args?.sourceType ? `，sourceType=${String(args.sourceType)}` : ''}`
          : `id=${target}${args?.offset !== undefined ? `，offset=${String(args.offset)}` : ''}`,
        300
      ),
      target: clip(target, 120),
      effectText: '只读取本地知识库（网络检索沉淀 / 用户上传文件 / 手动笔记），不修改工作区或外部内容。',
      risk: 'low',
    };
  }
  if (mode === 'merge' && (name === 'submit_plan' || name === 'report_review')) {
    return {
      category: 'exec',
      effect: 'deny',
      actionKey: `merge:unavailable:${name}`,
      title: `合并冲突处理不可调用：${name}`,
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
      hardDeny: `${name} 在「合并冲突自动处理」模式不提供：请直接解决冲突（无实质矛盾时保留双方有效改动并验证），功能矛盾时调用 ask_user 让用户选择，并在本轮结束前完成处理。`,
    };
  }
  if (AUTO_TOOLS.has(name)) {
    return {
      category: 'read',
      effect: 'auto',
      actionKey: `auto:${name}`,
      title: name,
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
    };
  }
  if (
    name === 'read' ||
    name === 'glob' ||
    name === 'grep' ||
    name === 'code_search' ||
    name === 'code_references' ||
    name === 'code_context' ||
    name === 'code_diagnostics' ||
    name === 'code_impact'
  ) {
    const target = String(args.file_path ?? args.path ?? args.pattern ?? args.query ?? args.symbol ?? args.file ?? '');
    return {
      category: 'read',
      effect: policy.read,
      actionKey: `read:${name}`,
      title: `读取：${clip(target, 80) || '工作区'}`,
      detail: `工具 ${name}`,
      target,
      effectText: '只读取工作区内容。',
      risk: 'low',
    };
  }
  if (WRITE_TOOLS.has(name)) {
    const filePath = String(args.file_path ?? '');
    const actionKey = `write:${name}`;
    if (readonlyMode) {
      return {
        category: 'write',
        effect: 'deny',
        actionKey,
        title: `修改文件：${filePath}`,
        detail: `${mode === 'review' ? '验证者' : '规划阶段'}只读，不允许修改工作区文件。`,
        target: filePath,
        effectText: '',
        risk: 'medium',
        hardDeny:
          mode === 'review'
            ? '验证阶段是只读的：不能修改工作区文件。请把问题与证据写进 record_verification 的 findings，交回总控派工修复。'
            : '规划阶段是只读的：请先在计划里写清楚要改什么，批准后再修改文件。',
      };
    }
    return {
      category: 'write',
      effect: policy.write,
      actionKey,
      title: `修改文件：${filePath}`,
      detail: clip(editDetailText(args), 200),
      target: filePath,
      effectText: '会修改当前任务工作区里的文件。',
      risk: 'medium',
    };
  }
  if (name === 'bash') {
    const command = String(args.command ?? '');
    const cls = classifyCommand(command);
    // 咨询轮受控命令（普通 chat 会话默认启用）：变更/凭据/网络类命令硬拒绝并引导建任务；观察类命令强制逐条审批。
    if (opts.consultExec) {
      const blocking =
        cls.category === 'write' ||
        cls.category === 'delete' ||
        cls.category === 'publish' ||
        cls.category === 'secrets' ||
        cls.category === 'network';
      if (blocking) {
        return {
          category: cls.category,
          effect: 'deny',
          actionKey: cls.actionKey,
          title: `${cls.label}：${clip(command, 100)}`,
          detail: `$ ${clip(command, 600)}`,
          target: clip(command, 120),
          effectText: cls.effectText,
          risk: cls.risk,
          hardDeny: `咨询轮不能执行会改动工作区或远端、删除或读取凭据的命令（${cls.label}）。如确需执行，请先调用 start_task 创建任务（或让用户点「开始开发」），由任务工作区执行。`,
        };
      }
      return {
        category: cls.category,
        effect: policy.exec === 'deny' ? 'deny' : 'ask',
        actionKey: cls.actionKey,
        title: `${cls.label}：${clip(command, 100)}`,
        detail: `$ ${clip(command, 600)}`,
        target: clip(command, 120),
        effectText: '在会话隔离工作区内执行只读/查询类命令；咨询轮每条命令需你逐条批准，结果会写入会话时间线与执行审计。',
        risk: 'low',
      };
    }
    const effect = policy[cls.category];
    const a: ToolAssessment = {
      category: cls.category,
      effect,
      actionKey: cls.actionKey,
      title: `${cls.label}：${clip(command, 100)}`,
      detail: `$ ${clip(command, 600)}`,
      target: clip(command, 120),
      effectText: cls.effectText,
      risk: cls.risk,
    };
    if (readonlyMode && (cls.category === 'write' || cls.category === 'publish' || cls.category === 'delete' || cls.category === 'secrets')) {
      a.hardDeny = `${mode === 'review' ? '验证阶段' : '规划阶段'}只读：不能执行${cls.label}类命令。`;
      a.effect = 'deny';
    }
    return a;
  }
  // MCP 或其他动态工具：归入 exec。
  return {
    category: 'exec',
    effect: policy.exec,
    actionKey: `exec:tool:${name}`,
    title: `调用工具：${name}`,
    detail: clip(JSON.stringify(args ?? {}), 300),
    target: name,
    effectText: '会调用外部工具或 MCP 服务。',
    risk: 'medium',
  };
}
