/**
 * runtime_claims 任务认领表测试：upsert、跨 runtime 覆盖、release、list/get，
 * 以及多 WebStore 同时打开同一 web.db（busy_timeout + WAL）不互相阻塞。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';

let tmpBase = '';

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-runtime-claims-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function openStore(name: string): { store: WebStore; dataDir: string } {
  const dataDir = path.join(tmpBase, name);
  fs.mkdirSync(dataDir, { recursive: true });
  return { store: new WebStore(dataDir), dataDir };
}

describe('WebStore runtime claims', () => {
  test('认领 → 查询 → 列表 → 释放', () => {
    const { store } = openStore('basic');
    try {
      expect(store.getTaskClaim('task-1')).toBeNull();
      expect(store.listRuntimeClaims()).toEqual([]);

      store.claimTaskForRuntime('rt-a', 'task-1', 'run-1');
      const claim = store.getTaskClaim('task-1');
      expect(claim).toMatchObject({ runtimeId: 'rt-a', taskId: 'task-1', runId: 'run-1' });
      expect(claim && claim.claimedAt).toBeGreaterThan(0);
      expect(store.listRuntimeClaims()).toHaveLength(1);
      expect(store.listRuntimeClaims('rt-a')).toHaveLength(1);
      expect(store.listRuntimeClaims('rt-other')).toEqual([]);

      store.claimTaskForRuntime('rt-a', 'task-2', null);
      const all = store.listRuntimeClaims();
      expect(all.map((c) => c.taskId).sort()).toEqual(['task-1', 'task-2']);
      expect(all.find((c) => c.taskId === 'task-2')?.runId).toBeNull();
      expect(store.listRuntimeClaims('rt-a')).toHaveLength(2);

      store.releaseRuntimeClaim('rt-a', 'task-1');
      expect(store.getTaskClaim('task-1')).toBeNull();
      expect(store.listRuntimeClaims('rt-a').map((c) => c.taskId)).toEqual(['task-2']);
      // 释放不存在的认领是幂等的
      expect(() => store.releaseRuntimeClaim('rt-a', 'task-1')).not.toThrow();
    } finally {
      store.close();
    }
  });

  test('同一 runtime 再次认领同任务时 upsert（更新 runId 与 claimedAt）', async () => {
    const { store } = openStore('upsert');
    try {
      store.claimTaskForRuntime('rt-a', 'task-1', 'run-old');
      const before = store.getTaskClaim('task-1');
      await new Promise((resolve) => setTimeout(resolve, 5));
      store.claimTaskForRuntime('rt-a', 'task-1', 'run-new');
      const after = store.getTaskClaim('task-1');
      expect(after?.runtimeId).toBe('rt-a');
      expect(after?.runId).toBe('run-new');
      expect(after!.claimedAt).toBeGreaterThanOrEqual(before!.claimedAt);
      expect(store.listRuntimeClaims()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('同任务被新 runtime 认领时覆盖旧行（一个任务只归一个 runtime）', () => {
    const { store } = openStore('takeover');
    try {
      store.claimTaskForRuntime('rt-a', 'task-1', 'run-1');
      store.claimTaskForRuntime('rt-a', 'task-2', 'run-2');
      store.claimTaskForRuntime('rt-b', 'task-1', 'run-9');
      expect(store.listRuntimeClaims()).toHaveLength(2);
      expect(store.listRuntimeClaims('rt-a').map((c) => c.taskId)).toEqual(['task-2']);
      expect(store.getTaskClaim('task-1')).toMatchObject({ runtimeId: 'rt-b', runId: 'run-9' });
    } finally {
      store.close();
    }
  });

  test('releaseClaimsForRuntime 只清掉该 runtime 的全部认领', () => {
    const { store } = openStore('release');
    try {
      store.claimTaskForRuntime('rt-a', 'task-1', null);
      store.claimTaskForRuntime('rt-a', 'task-2', null);
      store.claimTaskForRuntime('rt-b', 'task-3', null);
      store.releaseClaimsForRuntime('rt-a');
      expect(store.listRuntimeClaims('rt-a')).toEqual([]);
      expect(store.getTaskClaim('task-1')).toBeNull();
      expect(store.getTaskClaim('task-2')).toBeNull();
      expect(store.getTaskClaim('task-3')).toMatchObject({ runtimeId: 'rt-b', taskId: 'task-3' });
      expect(store.listRuntimeClaims()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('两个 WebStore 同时打开同一 web.db 可各自读写认领（多 runtime 进程共存）', () => {
    const dataDir = path.join(tmpBase, 'shared');
    fs.mkdirSync(dataDir, { recursive: true });
    const a = new WebStore(dataDir);
    const b = new WebStore(dataDir);
    try {
      a.claimTaskForRuntime('rt-a', 'task-a', 'run-a');
      b.claimTaskForRuntime('rt-b', 'task-b', 'run-b');
      expect(a.getTaskClaim('task-b')).toMatchObject({ runtimeId: 'rt-b', runId: 'run-b' });
      expect(b.getTaskClaim('task-a')).toMatchObject({ runtimeId: 'rt-a', runId: 'run-a' });
      // 认领互相覆盖后两侧读到的都是一致的最新行
      b.claimTaskForRuntime('rt-b', 'task-a', 'run-b2');
      expect(a.getTaskClaim('task-a')).toMatchObject({ runtimeId: 'rt-b', runId: 'run-b2' });
      expect(b.listRuntimeClaims('rt-a')).toEqual([]);
      // 空参数拒绝
      expect(() => a.claimTaskForRuntime('', 'task-x', null)).toThrow();
      expect(() => a.claimTaskForRuntime('rt-a', '', null)).toThrow();
    } finally {
      a.close();
      b.close();
    }
  });
});
