import { AutonomyPolicy, PolicyCategory, PolicyEffect } from './types';
import { Store } from './store';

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

export type WorkMode = 'chat' | 'plan' | 'step' | 'review';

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

const AUTO_TOOLS = new Set(['submit_plan', 'report_review', 'save_artifact', 'load_skill', 'memory_search', 'memory_save']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);

function clip(text: string, max = 240): string {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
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
    /\b(npm|pnpm|yarn|bun)\s+(install|add|update)\b|\bpip3?\s+install\b|\bcargo\s+add\b|\bgo\s+get\b/.test(lower)
  ) {
    return {
      category: 'network',
      actionKey: 'network:command',
      label: '通过网络获取或同步资源',
      risk: 'medium',
      effectText: '命令会访问外部网络，可能下载并执行第三方代码或同步远端改动。',
    };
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
  args: Record<string, any>,
  mode: WorkMode,
  policy: AutonomyPolicy
): ToolAssessment {
  const readonlyMode = mode === 'plan' || mode === 'review';
  if (AUTO_TOOLS.has(toolName)) {
    return {
      category: 'read',
      effect: 'auto',
      actionKey: `auto:${toolName}`,
      title: toolName,
      detail: '',
      target: '',
      effectText: '',
      risk: 'low',
    };
  }
  if (toolName === 'read_file' || toolName === 'list_dir' || toolName === 'grep_search') {
    const target = String(args.path ?? args.pattern ?? '');
    return {
      category: 'read',
      effect: policy.read,
      actionKey: `read:${toolName}`,
      title: `读取：${clip(target, 80) || '工作区'}`,
      detail: `工具 ${toolName}`,
      target,
      effectText: '只读取工作区内容。',
      risk: 'low',
    };
  }
  if (WRITE_TOOLS.has(toolName)) {
    const path = String(args.path ?? '');
    const actionKey = `write:${toolName}`;
    if (readonlyMode) {
      return {
        category: 'write',
        effect: 'deny',
        actionKey,
        title: `修改文件：${path}`,
        detail: `${mode === 'review' ? '验证者' : '规划阶段'}只读，不允许修改工作区文件。`,
        target: path,
        effectText: '',
        risk: 'medium',
        hardDeny:
          mode === 'review'
            ? '验证阶段是只读的：不能修改工作区文件。请把需要修改的内容写进 report_review 的结论/问题清单，交回主控执行。'
            : '规划阶段是只读的：请先在计划里写清楚要改什么，批准后再修改文件。',
      };
    }
    return {
      category: 'write',
      effect: policy.write,
      actionKey,
      title: `修改文件：${path}`,
      detail: clip(args.content ?? args.newText ?? args.oldText ?? '', 200),
      target: path,
      effectText: '会修改当前任务工作区里的文件。',
      risk: 'medium',
    };
  }
  if (toolName === 'exec_command') {
    const command = String(args.command ?? '');
    const cls = classifyCommand(command);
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
    if (readonlyMode && (cls.category === 'publish' || cls.category === 'delete' || cls.category === 'secrets')) {
      a.hardDeny = `${mode === 'review' ? '验证阶段' : '规划阶段'}只读：不能执行${cls.label}类命令。`;
      a.effect = 'deny';
    }
    return a;
  }
  if (toolName === 'fetch_url') {
    return {
      category: 'network',
      effect: policy.network,
      actionKey: 'network:fetch-url',
      title: `访问网页：${clip(String(args.url ?? ''), 100)}`,
      detail: String(args.url ?? ''),
      target: String(args.url ?? ''),
      effectText: '会发起外部网络请求，目标站点可以看到请求来源。',
      risk: 'medium',
    };
  }
  // MCP 或其他动态工具：归入 exec。
  return {
    category: 'exec',
    effect: policy.exec,
    actionKey: `exec:tool:${toolName}`,
    title: `调用工具：${toolName}`,
    detail: clip(JSON.stringify(args ?? {}), 300),
    target: toolName,
    effectText: '会调用外部工具或 MCP 服务。',
    risk: 'medium',
  };
}

export function policyEffectLabel(effect: PolicyEffect): string {
  return effect === 'auto' ? '自动允许' : effect === 'ask' ? '需要我批准' : '禁止';
}
