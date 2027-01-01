/**
 * 滚动升级共存期判定 + 收尾监听：等其它 runtime 全部退出后回调一次。
 */
import { hasCoexistingRuntime, watchCoexistenceEnd } from '../runtimeCoexistence';
import type { RuntimeInstanceState } from '../runtimeRegistry';

function inst(over: Partial<RuntimeInstanceState>): RuntimeInstanceState {
  return {
    id: 'rt-1',
    version: '1.0.0',
    pid: 1000,
    port: 4000,
    url: 'http://127.0.0.1:4000',
    state: 'active',
    startedAt: 1,
    heartbeatAt: Date.now(),
    ...over,
  };
}

describe('runtimeCoexistence', () => {
  test('hasCoexistingRuntime：忽略自己，active/draining 的其它实例算共存', () => {
    expect(hasCoexistingRuntime([inst({ id: 'self' })], 'self')).toBe(false);
    expect(hasCoexistingRuntime([], 'self')).toBe(false);
    expect(hasCoexistingRuntime([inst({ id: 'self' }), inst({ id: 'old' })], 'self')).toBe(true);
    expect(hasCoexistingRuntime([inst({ id: 'self' }), inst({ id: 'old', state: 'draining' })], 'self')).toBe(true);
    expect(hasCoexistingRuntime([inst({ id: 'self' }), inst({ id: 'old', state: 'stopped' })], 'self')).toBe(false);
  });

  test('watchCoexistenceEnd：老 runtime 存续期间不回调，退出后回调一次并停止轮询', async () => {
    let live = [inst({ id: 'self' }), inst({ id: 'old', state: 'active' })];
    let calls = 0;
    const cancel = watchCoexistenceEnd({
      dataDir: 'ignored',
      selfRuntimeId: 'self',
      intervalMs: 10,
      listLive: () => live,
      onEnd: () => {
        calls += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 45));
    expect(calls).toBe(0);

    live = [inst({ id: 'self' })];
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1); // 只回调一次
    cancel();
  });

  test('watchCoexistenceEnd：取消后不再回调', async () => {
    let calls = 0;
    const cancel = watchCoexistenceEnd({
      dataDir: 'ignored',
      selfRuntimeId: 'self',
      intervalMs: 10,
      listLive: () => [inst({ id: 'self' })],
      onEnd: () => {
        calls += 1;
      },
    });
    cancel();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(0);
  });
});
