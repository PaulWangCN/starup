import { randomUUID } from 'crypto';

/**
 * 审批作用域授权（Approval Grants）。
 *
 * 用户在审批卡上可以选择：仅本次、本会话、本任务、本工作区。除“仅本次”外，
 * 都会生成一条有期限的授权记录：同一个 actionKey 在作用域内、过期前不再询问。
 * 授权不是策略：策略的 deny / hardDeny 永远优先，授权只能把「需要询问」提升为自动允许。
 */
export type ApprovalGrantScope = 'session' | 'task' | 'workspace';

export type ScopedApprovalDecision = 'approve_once' | 'approve_session' | 'approve_task' | 'approve_workspace' | 'deny';

export const SCOPED_APPROVAL_DECISIONS: ScopedApprovalDecision[] = [
  'approve_once',
  'approve_session',
  'approve_task',
  'approve_workspace',
  'deny',
];

/** 各作用域的默认有效期：会话 12 小时、任务 7 天、工作区 30 天。 */
export const APPROVAL_GRANT_TTL_MS: Record<ApprovalGrantScope, number> = {
  session: 12 * 60 * 60 * 1000,
  task: 7 * 24 * 60 * 60 * 1000,
  workspace: 30 * 24 * 60 * 60 * 1000,
};

export const APPROVAL_GRANT_SCOPE_LABELS: Record<ApprovalGrantScope, string> = {
  session: '本会话',
  task: '本任务',
  workspace: '本工作区',
};

/** 写入 `approval_grants` 的持久记录。 */
export interface ApprovalGrant {
  id: string;
  scope: ApprovalGrantScope;
  scopeId: string;
  actionKey: string;
  category: string;
  toolName: string;
  title: string;
  approvalId: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

/** 查找有效授权时用于匹配作用域的上下文。 */
export interface ApprovalGrantContext {
  sessionId?: string | null;
  taskId?: string | null;
  workspaceId?: string | null;
}

export interface ResolveGrantInput {
  decision: unknown;
  approvalId: string;
  actionKey: string;
  category: string;
  toolName: string;
  title: string;
  sessionId: string;
  taskId?: string | null;
  workspaceId?: string | null;
  now?: number;
}

export type ResolveGrantResult =
  | { ok: true; decision: ScopedApprovalDecision; grant: ApprovalGrant | null }
  | { ok: false; error: string };

export function isScopedApprovalDecision(raw: unknown): raw is ScopedApprovalDecision {
  return typeof raw === 'string' && (SCOPED_APPROVAL_DECISIONS as string[]).includes(raw);
}

export function isGrantScope(raw: unknown): raw is ApprovalGrantScope {
  return raw === 'session' || raw === 'task' || raw === 'workspace';
}

export function isGrantActive(grant: Pick<ApprovalGrant, 'revokedAt' | 'expiresAt'>, now: number = Date.now()): boolean {
  if (grant.revokedAt !== null && grant.revokedAt !== undefined) return false;
  if (grant.expiresAt !== null && grant.expiresAt !== undefined && grant.expiresAt <= now) return false;
  return true;
}

/** 判断作用域是否覆盖给定上下文（不检查有效期）。 */
export function grantMatchesContext(grant: Pick<ApprovalGrant, 'scope' | 'scopeId'>, ctx: ApprovalGrantContext): boolean {
  if (grant.scope === 'session') return !!ctx.sessionId && grant.scopeId === ctx.sessionId;
  if (grant.scope === 'task') return !!ctx.taskId && grant.scopeId === ctx.taskId;
  if (grant.scope === 'workspace') return !!ctx.workspaceId && grant.scopeId === ctx.workspaceId;
  return false;
}

/**
 * 把一次审批决定解析成需要落库的授权（或 null 表示不产生持久授权）。
 * 纯函数：不校验审批单本身是否仍为 pending（由调用方/数据层负责）。
 */
export function resolveGrantForDecision(input: ResolveGrantInput): ResolveGrantResult {
  if (!isScopedApprovalDecision(input.decision)) {
    return { ok: false, error: 'decision 必须是 approve_once、approve_session、approve_task、approve_workspace 或 deny' };
  }
  const decision = input.decision;
  if (decision === 'approve_once' || decision === 'deny') {
    return { ok: true, decision, grant: null };
  }
  const now = input.now ?? Date.now();
  let scope: ApprovalGrantScope;
  let scopeId: string;
  if (decision === 'approve_session') {
    scope = 'session';
    scopeId = input.sessionId;
  } else if (decision === 'approve_task') {
    scope = 'task';
    if (!input.taskId) return { ok: false, error: '该操作不属于看板任务，不能授权“本任务”' };
    scopeId = input.taskId;
  } else {
    scope = 'workspace';
    if (!input.workspaceId) return { ok: false, error: '当前会话没有关联工作区，不能授权“本工作区”' };
    scopeId = input.workspaceId;
  }
  if (!scopeId) return { ok: false, error: '授权作用域缺少标识' };
  if (!input.actionKey) return { ok: false, error: '审批缺少 actionKey，无法生成授权' };
  const ttl = APPROVAL_GRANT_TTL_MS[scope];
  return {
    ok: true,
    decision,
    grant: {
      id: `agr-${randomUUID()}`,
      scope,
      scopeId,
      actionKey: input.actionKey,
      category: input.category || '',
      toolName: input.toolName || '',
      title: input.title || '',
      approvalId: input.approvalId,
      createdAt: now,
      expiresAt: now + ttl,
      revokedAt: null,
    },
  };
}

/** 给审计/任务事件用的可读描述，例如「本任务授权（7 天内同类操作自动允许）」。 */
export function describeGrant(grant: Pick<ApprovalGrant, 'scope' | 'expiresAt'>, now: number = Date.now()): string {
  const label = APPROVAL_GRANT_SCOPE_LABELS[grant.scope] || grant.scope;
  const remainMs = grant.expiresAt === null || grant.expiresAt === undefined ? null : grant.expiresAt - now;
  if (remainMs === null) return `${label}授权`;
  if (remainMs <= 0) return `${label}授权（已过期）`;
  const hours = Math.ceil(remainMs / (60 * 60 * 1000));
  if (hours < 48) return `${label}授权（约 ${hours} 小时内有效）`;
  const days = Math.ceil(hours / 24);
  return `${label}授权（约 ${days} 天内有效）`;
}
