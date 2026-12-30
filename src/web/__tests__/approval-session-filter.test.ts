/**
 * GET /api/approvals 按会话过滤测试（不访问外网、不调用真实大模型）：
 * - sessionId 查询参数透传到 store.listApprovals，只返回该会话的审批
 * - 不带 sessionId（或空串/非字符串）时仍返回全部，不作为过滤条件
 * - status=pending + sessionId 不包含已决定（approved / denied）的审批
 * - 不同 query 的响应不会互相串用（只读热路径缓存按 originalUrl 分键）
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { ApprovalRequest } from '../types';

jest.setTimeout(60000);

let tmpBase = '';
let srv: RunningWebServer;
let prevDefaultWsRoot: string | undefined;

function approval(overrides: Partial<ApprovalRequest> & { id: string; sessionId: string }): ApprovalRequest {
  return {
    taskId: null,
    runId: 'run-filter',
    agentName: '总控助手',
    toolName: 'write',
    actionKey: 'write:file',
    category: 'write',
    title: overrides.id,
    detail: '在工作区写入文件',
    target: 'note.txt',
    effect: 'ask',
    risk: 'medium',
    status: 'pending',
    decisionNote: '',
    createdAt: 1700000000000,
    decidedAt: null,
    ...overrides,
  };
}

async function getApprovals(
  query: string
): Promise<{ status: number; ids: string[]; approvals: ApprovalRequest[]; cache: string | null }> {
  const res = await fetch(`${srv.url}/api/approvals${query}`);
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  const approvals = (data.approvals || []) as ApprovalRequest[];
  return {
    status: res.status,
    ids: approvals.map((a) => a.id).sort(),
    approvals,
    cache: res.headers.get('x-starup-cache'),
  };
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-approval-session-filter-'));
  prevDefaultWsRoot = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  // 隔离默认工作区的自动创建位置，避免测试在真实磁盘留下目录
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpBase, 'default-workspace-root');
  srv = await startWebServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpBase, 'data'),
    apiOnly: true,
  });
  // 直接落库：两个会话各有待审批，另有已通过与已拒绝的审批
  srv.store.insertApproval(approval({ id: 'a-pending-1', sessionId: 'sess-a', createdAt: 1700000001000 }));
  srv.store.insertApproval(approval({ id: 'a-pending-2', sessionId: 'sess-a', createdAt: 1700000002000 }));
  srv.store.insertApproval(
    approval({ id: 'a-approved', sessionId: 'sess-a', status: 'approved', createdAt: 1700000003000, decidedAt: 1700000003500 })
  );
  srv.store.insertApproval(
    approval({ id: 'a-denied', sessionId: 'sess-a', status: 'denied', createdAt: 1700000004000, decidedAt: 1700000004500 })
  );
  srv.store.insertApproval(approval({ id: 'b-pending-1', sessionId: 'sess-b', createdAt: 1700000005000 }));
});

afterAll(async () => {
  if (prevDefaultWsRoot === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = prevDefaultWsRoot;
  try {
    await srv?.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 偶发占用，临时目录失败不影响结论 */
  }
});

describe('GET /api/approvals 按会话过滤', () => {
  it('status=pending&sessionId=A 只返回会话 A 的待审批，不含已决定与其它会话', async () => {
    const res = await getApprovals('?status=pending&sessionId=sess-a');
    expect(res.status).toBe(200);
    expect(res.ids).toEqual(['a-pending-1', 'a-pending-2']);
    for (const item of res.approvals) {
      expect(item.sessionId).toBe('sess-a');
      expect(item.status).toBe('pending');
    }
    expect(res.ids).not.toContain('a-approved');
    expect(res.ids).not.toContain('a-denied');
    expect(res.ids).not.toContain('b-pending-1');
  });

  it('status=pending 不带 sessionId 仍返回全部会话的待审批', async () => {
    const res = await getApprovals('?status=pending');
    expect(res.status).toBe(200);
    expect(res.ids).toEqual(['a-pending-1', 'a-pending-2', 'b-pending-1']);
    // 已决定的审批不会出现在 pending 结果里
    expect(res.ids).not.toContain('a-approved');
    expect(res.ids).not.toContain('a-denied');
  });

  it('不带任何过滤条件时返回全部审批（含已决定）', async () => {
    const res = await getApprovals('');
    expect(res.status).toBe(200);
    expect(res.ids).toEqual(['a-approved', 'a-denied', 'a-pending-1', 'a-pending-2', 'b-pending-1']);
  });

  it('sessionId 为空串时视为未过滤，与不传一致', async () => {
    const res = await getApprovals('?status=pending&sessionId=');
    expect(res.status).toBe(200);
    expect(res.ids).toEqual(['a-pending-1', 'a-pending-2', 'b-pending-1']);
  });

  it('不同 sessionId 的请求互不串用（只读缓存按完整 URL 分键）', async () => {
    const a1 = await getApprovals('?status=pending&sessionId=sess-a');
    const b = await getApprovals('?status=pending&sessionId=sess-b');
    const a2 = await getApprovals('?status=pending&sessionId=sess-a');
    expect(a1.ids).toEqual(['a-pending-1', 'a-pending-2']);
    expect(b.ids).toEqual(['b-pending-1']);
    expect(a2.ids).toEqual(['a-pending-1', 'a-pending-2']);
  });

  // 放在最后：会真实改变 a-pending-2 的状态（对应会话页内联审批点「允许一次」后停靠栏消失）
  it('在会话内批准一条审批后，该会话的 pending 列表不再返回它', async () => {
    const decideRes = await fetch(`${srv.url}/api/approvals/a-pending-2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once', note: '用户在会话页允许一次' }),
    });
    expect(decideRes.status).toBe(200);
    const body = (await decideRes.json()) as { approval: ApprovalRequest };
    const decided = body.approval;
    expect(decided.status).toBe('approved');

    const after = await getApprovals('?status=pending&sessionId=sess-a');
    expect(after.ids).toEqual(['a-pending-1']);
    // 其它会话的待审批不受影响
    const other = await getApprovals('?status=pending&sessionId=sess-b');
    expect(other.ids).toEqual(['b-pending-1']);
  });
});
