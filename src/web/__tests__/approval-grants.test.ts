import {
  APPROVAL_GRANT_TTL_MS,
  ApprovalGrant,
  describeGrant,
  grantMatchesContext,
  isGrantActive,
  isScopedApprovalDecision,
  resolveGrantForDecision,
} from '../approvalGrants';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { savePolicy } from '../policy';
import type { SessionRow } from '../types';

const NOW = 1_800_000_000_000;

function baseInput(overrides: Record<string, any> = {}) {
  return {
    decision: 'approve_session',
    approvalId: 'apr-1',
    actionKey: 'exec:git push',
    category: 'publish',
    toolName: 'exec_command',
    title: '推送代码',
    sessionId: 'sess-1',
    taskId: 'task-1',
    workspaceId: 'ws-1',
    now: NOW,
    ...overrides,
  };
}

describe('approvalGrants 纯函数', () => {
  test('只接受白名单内的决定', () => {
    for (const d of ['approve_once', 'approve_session', 'approve_task', 'approve_workspace', 'deny']) {
      expect(isScopedApprovalDecision(d)).toBe(true);
    }
    expect(isScopedApprovalDecision('approve_all')).toBe(false);
    expect(isScopedApprovalDecision('')).toBe(false);
    expect(isScopedApprovalDecision(null)).toBe(false);
    expect(resolveGrantForDecision(baseInput({ decision: 'allow' })).ok).toBe(false);
  });

  test('approve_once 与 deny 不产生持久授权', () => {
    for (const decision of ['approve_once', 'deny']) {
      const resolved = resolveGrantForDecision(baseInput({ decision }));
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.decision).toBe(decision);
        expect(resolved.grant).toBeNull();
      }
    }
  });

  test('approve_session 生成带有效期的会话作用域授权', () => {
    const resolved = resolveGrantForDecision(baseInput());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || !resolved.grant) throw new Error('expected grant');
    expect(resolved.grant.scope).toBe('session');
    expect(resolved.grant.scopeId).toBe('sess-1');
    expect(resolved.grant.actionKey).toBe('exec:git push');
    expect(resolved.grant.approvalId).toBe('apr-1');
    expect(resolved.grant.createdAt).toBe(NOW);
    expect(resolved.grant.expiresAt).toBe(NOW + APPROVAL_GRANT_TTL_MS.session);
    expect(resolved.grant.revokedAt).toBeNull();
    expect(resolved.grant.id).toMatch(/^agr-/);
  });

  test('approve_task 需要任务标识，作用域为任务且有效期为 7 天', () => {
    const resolved = resolveGrantForDecision(baseInput({ decision: 'approve_task' }));
    expect(resolved.ok).toBe(true);
    if (resolved.ok && resolved.grant) {
      expect(resolved.grant.scope).toBe('task');
      expect(resolved.grant.scopeId).toBe('task-1');
      expect(resolved.grant.expiresAt).toBe(NOW + 7 * 24 * 60 * 60 * 1000);
    } else {
      throw new Error('expected task grant');
    }
    const missing = resolveGrantForDecision(baseInput({ decision: 'approve_task', taskId: null }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain('本任务');
  });

  test('approve_workspace 需要工作区标识，作用域为工作区且有效期为 30 天', () => {
    const resolved = resolveGrantForDecision(baseInput({ decision: 'approve_workspace' }));
    expect(resolved.ok).toBe(true);
    if (resolved.ok && resolved.grant) {
      expect(resolved.grant.scope).toBe('workspace');
      expect(resolved.grant.scopeId).toBe('ws-1');
      expect(resolved.grant.expiresAt).toBe(NOW + 30 * 24 * 60 * 60 * 1000);
    } else {
      throw new Error('expected workspace grant');
    }
    const missing = resolveGrantForDecision(baseInput({ decision: 'approve_workspace', workspaceId: '' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain('工作区');
  });

  test('缺少 actionKey 时拒绝生成授权', () => {
    const resolved = resolveGrantForDecision(baseInput({ actionKey: '' }));
    expect(resolved.ok).toBe(false);
  });

  test('授权按作用域匹配上下文，不会跨作用域放行', () => {
    const session: Pick<ApprovalGrant, 'scope' | 'scopeId'> = { scope: 'session', scopeId: 'sess-1' };
    const task: Pick<ApprovalGrant, 'scope' | 'scopeId'> = { scope: 'task', scopeId: 'task-1' };
    const workspace: Pick<ApprovalGrant, 'scope' | 'scopeId'> = { scope: 'workspace', scopeId: 'ws-1' };
    const ctx = { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-1' };
    expect(grantMatchesContext(session, ctx)).toBe(true);
    expect(grantMatchesContext(task, ctx)).toBe(true);
    expect(grantMatchesContext(workspace, ctx)).toBe(true);
    expect(grantMatchesContext(session, { sessionId: 'sess-2', taskId: 'task-1', workspaceId: 'ws-1' })).toBe(false);
    expect(grantMatchesContext(task, { sessionId: 'sess-1', taskId: 'task-2', workspaceId: 'ws-1' })).toBe(false);
    expect(grantMatchesContext(task, { sessionId: 'sess-1', taskId: null, workspaceId: 'ws-1' })).toBe(false);
    expect(grantMatchesContext(workspace, { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-2' })).toBe(false);
  });

  test('授权过期或被撤销后不再有效', () => {
    const base = { revokedAt: null, expiresAt: NOW + 1000 };
    expect(isGrantActive(base, NOW)).toBe(true);
    expect(isGrantActive(base, NOW + 999)).toBe(true);
    expect(isGrantActive(base, NOW + 1000)).toBe(false);
    expect(isGrantActive({ revokedAt: NOW - 1, expiresAt: NOW + 1000 }, NOW)).toBe(false);
    expect(isGrantActive({ revokedAt: null, expiresAt: null }, NOW)).toBe(true);
  });

  test('describeGrant 给出人类可读的作用域与剩余有效期', () => {
    const grant = { scope: 'task' as const, expiresAt: NOW + 60 * 60 * 1000 };
    expect(describeGrant(grant, NOW)).toContain('本任务');
    expect(describeGrant(grant, NOW)).toContain('1 小时');
    expect(describeGrant({ scope: 'workspace', expiresAt: NOW + 20 * 24 * 60 * 60 * 1000 }, NOW)).toContain('20 天');
    expect(describeGrant({ scope: 'session', expiresAt: NOW - 1 }, NOW)).toContain('已过期');
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeSessionRow(
  id: string,
  kind: SessionRow['kind'],
  cwd: string,
  workspaceId: string = 'ws-test',
  parentTaskId: string | null = null
): SessionRow {
  const now = Date.now();
  return {
    id,
    kind,
    title: `授权单测-${id}`,
    description: '',
    workspaceId,
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#000',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: kind === 'task' ? 'discussion' : null,
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
    autoFlow: false,
    parentTaskId,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
  };
}

describe('审批作用域授权 — Store 持久化', () => {
  let tmp = '';
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-grants-store-'));
    store = new WebStore(path.join(tmp, 'data'));
  });
  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('写入、按上下文查找（会话 > 任务 > 工作区）、撤销与清理', () => {
    const now = 1_800_000_000_000;
    const mk = (over: Partial<ApprovalGrant> = {}): ApprovalGrant => ({
      id: `agr-${Math.random().toString(36).slice(2)}`,
      scope: 'session',
      scopeId: 'sess-1',
      actionKey: 'write:write_file',
      category: 'write',
      toolName: 'write_file',
      title: '写入文件',
      approvalId: 'apr-1',
      createdAt: now,
      expiresAt: now + 60_000,
      revokedAt: null,
      ...over,
    });
    const wsGrant = store.insertApprovalGrant(mk({ scope: 'workspace', scopeId: 'ws-1', createdAt: now - 3000 }));
    const taskGrant = store.insertApprovalGrant(mk({ scope: 'task', scopeId: 'task-1', createdAt: now - 2000 }));
    const sessGrant = store.insertApprovalGrant(mk({ createdAt: now - 1000 }));
    // 查找优先级：会话 > 任务 > 工作区
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-1' }, now)?.id).toBe(sessGrant.id);
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-2', taskId: 'task-1', workspaceId: 'ws-1' }, now)?.id).toBe(taskGrant.id);
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-2', taskId: 'task-2', workspaceId: 'ws-1' }, now)?.id).toBe(wsGrant.id);
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-2', taskId: 'task-2', workspaceId: 'ws-2' }, now)).toBeNull();
    // 其他动作键不匹配；过期不匹配
    expect(store.findActiveApprovalGrant('publish:git-push', { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-1' }, now)).toBeNull();
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-1' }, now + 60_000)).toBeNull();

    // 撤销：幂等、立即失效；不存在返回 null
    const revoked = store.revokeApprovalGrant(sessGrant.id, now + 10);
    expect(revoked?.revokedAt).toBe(now + 10);
    expect(store.revokeApprovalGrant(sessGrant.id, now + 20)?.revokedAt).toBe(now + 10);
    expect(store.revokeApprovalGrant('missing', now)).toBeNull();
    expect(store.findActiveApprovalGrant('write:write_file', { sessionId: 'sess-1', taskId: 'task-1', workspaceId: 'ws-1' }, now + 20)?.id).toBe(taskGrant.id);

    // 默认列表只有有效未撤销；all 模式返回全部
    expect(store.listApprovalGrants({}, now).map((g) => g.id).sort()).toEqual([taskGrant.id, wsGrant.id].sort());
    expect(store.listApprovalGrants({ includeInactive: true }, now).map((g) => g.id).sort()).toEqual(
      [sessGrant.id, taskGrant.id, wsGrant.id].sort()
    );

    // 清理：保留最近 30 天，删除更早的过期/撤销记录（含过期未撤销的）
    const old = store.insertApprovalGrant(mk({ scope: 'session', scopeId: 'sess-old', createdAt: now - 40 * 86400000, expiresAt: now - 31 * 86400000 }));
    const recentExpired = store.insertApprovalGrant(mk({ scope: 'session', scopeId: 'sess-recent', createdAt: now - 2 * 86400000, expiresAt: now - 86400000 }));
    const deleted = store.pruneApprovalGrants(now, 30 * 86400000);
    expect(deleted).toBe(1);
    expect(store.getApprovalGrant(old.id)).toBeNull();
    expect(store.getApprovalGrant(recentExpired.id)).toBeTruthy();
    expect(store.getApprovalGrant(taskGrant.id)).toBeTruthy();
  });
});

describe('审批作用域授权 — Runner 集成与 API', () => {
  let tmp = '';
  let cwd = '';
  let store: WebStore;
  let runner: WebRunner;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-grants-run-'));
    cwd = path.join(tmp, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
    runner = new WebRunner(store, {} as any, () => undefined);
    savePolicy(store, { write: 'ask' });
  });

  afterEach(async () => {
    try {
      await (runner as any).shutdown?.();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function seedTask(id: string, workspaceId: string = 'ws-test'): SessionRow {
    const row = makeSessionRow(id, 'task', cwd, workspaceId);
    store.createTask(row, Date.now());
    return row;
  }

  function toolset(): any {
    return { defs: [], mcpMap: new Map(), skills: [], workflow: null, memory: null };
  }

  function callWrite(row: SessionRow, relPath: string, content = 'grant test'): Promise<{ success: boolean; result?: string; error?: string }> {
    return (runner as any).executeOneTool(
      row,
      { id: `tc-${Date.now()}-${Math.random()}`, name: 'write_file', arguments: '' },
      JSON.stringify({ path: relPath, content }),
      toolset(),
      new AbortController().signal
    );
  }

  async function pendingApproval(): Promise<any> {
    await waitFor(() => store.listApprovals({ status: 'pending' }).length === 1);
    return store.listApprovals({ status: 'pending' })[0];
  }

  test('本会话授权：后续调用自动允许并写审计；其他会话仍需审批；跨 Runner 重启仍生效', async () => {
    const a = seedTask('task-grant-a');
    const first = callWrite(a, 'a1.txt');
    const ap = await pendingApproval();
    expect(ap.actionKey).toBe('write:write_file');
    const decided = await runner.decideApproval(ap.id, { decision: 'approve_session', note: '这个任务里可以写' });
    expect(decided.status).toBe('approved');
    expect((await first).success).toBe(true);

    const grants = store.listApprovalGrants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ scope: 'session', scopeId: a.id, actionKey: ap.actionKey, approvalId: ap.id });
    const decidedEvent = store.listTaskEvents(a.id).find((e) => e.type === 'approval_decided');
    expect(decidedEvent?.payload).toMatchObject({ decision: 'approve_session', grantId: grants[0].id, grantScope: 'session' });
    expect(decidedEvent?.title).toContain('本会话授权');

    const second = await callWrite(a, 'a2.txt');
    expect(second.success).toBe(true);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);
    const audit = store.listTaskEvents(a.id).find((e) => e.payload?.autoAllowedByGrant === true);
    expect(audit).toBeTruthy();
    expect(audit!.status).toBe('done');
    expect(audit!.title).toContain('自动允许');
    expect(audit!.payload).toMatchObject({ tool: 'write_file', grantId: grants[0].id, grantScope: 'session', actionKey: ap.actionKey });
    // 自动允许的调用不会再产生 approval_requested
    expect(store.listTaskEvents(a.id).filter((e) => e.type === 'approval_requested')).toHaveLength(1);

    // 另起一个 Runner 模拟重启：授权从 SQLite 读取，仍然自动允许
    await (runner as any).shutdown?.();
    runner = new WebRunner(store, {} as any, () => undefined);
    const afterRestart = await callWrite(a, 'a3.txt');
    expect(afterRestart.success).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'a3.txt'), 'utf8')).toBe('grant test');
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);

    // 其他会话不受该会话授权影响
    const b = seedTask('task-grant-b');
    const other = callWrite(b, 'b1.txt');
    const otherAp = await pendingApproval();
    expect(otherAp.id).not.toBe(ap.id);
    await runner.decideApproval(otherAp.id, { decision: 'deny', note: '先不改这里' });
    const otherResult = await other;
    expect(otherResult.success).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'b1.txt'))).toBe(false);
  });

  test('本任务授权：同任务自动允许，其他任务仍需审批；普通对话不能选择本任务', async () => {
    const a = seedTask('task-scope-a');
    const first = callWrite(a, 'ta1.txt');
    const ap = await pendingApproval();
    await runner.decideApproval(ap.id, { decision: 'approve_task', note: '' });
    expect((await first).success).toBe(true);
    const grant = store.listApprovalGrants()[0];
    expect(grant).toMatchObject({ scope: 'task', scopeId: a.id });
    expect(grant.expiresAt! - grant.createdAt).toBe(7 * 24 * 60 * 60 * 1000);
    expect((await callWrite(a, 'ta2.txt')).success).toBe(true);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);

    const b = seedTask('task-scope-b');
    const bCall = callWrite(b, 'tb1.txt');
    const bAp = await pendingApproval();
    await runner.decideApproval(bAp.id, { decision: 'deny' });
    expect((await bCall).success).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'tb1.txt'))).toBe(false);

    // 普通对话会话：approve_task 被拒绝且审批保持 pending
    const chat = makeSessionRow('chat-scope', 'chat', cwd, 'ws-test');
    store.insertSession(chat);
    const chatCall = callWrite(chat, 'chat1.txt');
    const chatAp = await pendingApproval();
    await expect(runner.decideApproval(chatAp.id, { decision: 'approve_task' })).rejects.toThrow(/本任务/);
    expect(store.getApproval(chatAp.id)?.status).toBe('pending');
    expect(store.listApprovalGrants().filter((g) => g.scope === 'task')).toHaveLength(1);
    await runner.decideApproval(chatAp.id, { decision: 'deny' });
    expect((await chatCall).success).toBe(false);
  });

  test('本工作区授权：同工作区的其他任务/会话自动允许，其他工作区仍需审批', async () => {
    const a = seedTask('task-ws-a');
    const first = callWrite(a, 'wa1.txt');
    const ap = await pendingApproval();
    await runner.decideApproval(ap.id, { decision: 'approve_workspace', note: '' });
    expect((await first).success).toBe(true);
    const grant = store.listApprovalGrants()[0];
    expect(grant).toMatchObject({ scope: 'workspace', scopeId: 'ws-test' });
    expect(grant.expiresAt! - grant.createdAt).toBe(30 * 24 * 60 * 60 * 1000);

    const b = seedTask('task-ws-b');
    expect((await callWrite(b, 'wb1.txt')).success).toBe(true);
    const chat = makeSessionRow('chat-ws', 'chat', cwd, 'ws-test');
    store.insertSession(chat);
    expect((await callWrite(chat, 'wc1.txt')).success).toBe(true);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);

    const other = seedTask('task-ws-other', 'ws-other');
    const otherCall = callWrite(other, 'wo1.txt');
    const otherAp = await pendingApproval();
    expect(otherAp.actionKey).toBe('write:write_file');
    await runner.decideApproval(otherAp.id, { decision: 'deny' });
    expect((await otherCall).success).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'wo1.txt'))).toBe(false);
  });

  test('仅本次与拒绝不产生授权；非法决定不把审批单改成已处理', async () => {
    const a = seedTask('task-once');
    const first = callWrite(a, 'o1.txt');
    const ap = await pendingApproval();
    await expect(runner.decideApproval(ap.id, { decision: 'approve_all' })).rejects.toThrow(/decision/);
    expect(store.getApproval(ap.id)?.status).toBe('pending');
    await runner.decideApproval(ap.id, { decision: 'approve_once' });
    expect((await first).success).toBe(true);
    expect(store.listApprovalGrants()).toHaveLength(0);

    const second = callWrite(a, 'o2.txt');
    const ap2 = await pendingApproval();
    await runner.decideApproval(ap2.id, { decision: 'deny', note: '不继续' });
    expect((await second).success).toBe(false);
    expect(store.listApprovalGrants()).toHaveLength(0);
  });

  test('API 查看/撤销授权；撤销后下次调用重新进入审批，过期授权同样失效', async () => {
    const a = seedTask('task-api');
    const first = callWrite(a, 'api1.txt');
    const ap = await pendingApproval();
    await runner.decideApproval(ap.id, { decision: 'approve_session' });
    expect((await first).success).toBe(true);
    const grant = store.listApprovalGrants()[0];

    const ctx = createWebApp(store, {} as any, runner, { apiOnly: true } as any);
    const server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
    try {
      const listed = await fetch(`${base}/approval-grants`);
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as any).grants.map((g: any) => g.id)).toContain(grant.id);

      const revoked = await fetch(`${base}/approval-grants/${encodeURIComponent(grant.id)}`, { method: 'DELETE' });
      expect(revoked.status).toBe(200);
      const revokedBody: any = await revoked.json();
      expect(revokedBody.grant.revokedAt).toBeGreaterThan(0);

      const missing = await fetch(`${base}/approval-grants/agr-missing`, { method: 'DELETE' });
      expect(missing.status).toBe(404);

      // 撤销后同会话再次请求写文件必须重新审批
      const afterRevoke = callWrite(a, 'api2.txt');
      const pending = await pendingApproval();
      expect(pending.id).not.toBe(ap.id);
      await runner.decideApproval(pending.id, { decision: 'deny' });
      expect((await afterRevoke).success).toBe(false);
      expect(fs.existsSync(path.join(cwd, 'api2.txt'))).toBe(false);

      // 默认列表不包含已撤销授权，all=1 包含
      const activeList: any = await (await fetch(`${base}/approval-grants`)).json();
      expect(activeList.grants.map((g: any) => g.id)).not.toContain(grant.id);
      const allList: any = await (await fetch(`${base}/approval-grants?all=1`)).json();
      expect(allList.grants.map((g: any) => g.id)).toContain(grant.id);

      // 过期授权不再自动允许：直接写入一条已过期的会话授权，然后把上一张有效授权撤销
      const b = seedTask('task-api-expired');
      const bCall = callWrite(b, 'api3.txt');
      const pending2 = await pendingApproval();
      await runner.decideApproval(pending2.id, { decision: 'approve_session' });
      expect((await bCall).success).toBe(true);
      store.revokeApprovalGrant(store.listApprovalGrants().find((g) => g.scopeId === b.id)!.id);
      const expired: ApprovalGrant = {
        ...grant,
        id: 'agr-expired-1',
        scope: 'session',
        scopeId: b.id,
        approvalId: 'apr-old',
        createdAt: Date.now() - 10_000,
        expiresAt: Date.now() - 1,
        revokedAt: null,
      };
      store.insertApprovalGrant(expired);
      const expiredCall = callWrite(b, 'api4.txt');
      const pending3 = await pendingApproval();
      await runner.decideApproval(pending3.id, { decision: 'deny' });
      expect((await expiredCall).success).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
