/**
 * 桌面 runtime 控制接口客户端单测（纯逻辑，不启动 Electron / runtime）。
 */
import {
  RuntimeHttpClient,
  normalizeRuntimeStatus,
  type RuntimeFetchLike,
} from '../runtimeClient';

interface Call {
  url: string;
  init: any;
}

function makeFetch(responder: (call: Call) => any): { fetchImpl: RuntimeFetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: RuntimeFetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return responder(call);
  };
  return { fetchImpl, calls };
}

describe('normalizeRuntimeStatus', () => {
  it('归一 activeRuns / activeTaskIds / draining', () => {
    const status = normalizeRuntimeStatus({
      runtimeId: 'r1',
      version: '27.1.3',
      state: 'draining',
      draining: true,
      activeRuns: 2,
      activeTaskIds: ['t1', 't2', 3],
    });
    expect(status).toEqual({
      runtimeId: 'r1',
      version: '27.1.3',
      state: 'draining',
      draining: true,
      activeRuns: 2,
      activeTaskIds: ['t1', 't2'],
    });
  });

  it('state=draining 也判定为 draining；非法值安全归一', () => {
    expect(normalizeRuntimeStatus({ state: 'draining' })).toMatchObject({ draining: true, activeRuns: 0 });
    expect(normalizeRuntimeStatus({ activeRuns: -3, draining: false })).toMatchObject({ activeRuns: 0, draining: false });
    expect(normalizeRuntimeStatus({ activeRuns: 'x', activeTaskIds: 'nope' })).toMatchObject({
      activeRuns: 0,
      activeTaskIds: [],
    });
    expect(normalizeRuntimeStatus(null)).toBeNull();
    expect(normalizeRuntimeStatus([])).toBeNull();
    expect(normalizeRuntimeStatus('oops')).toBeNull();
  });
});

describe('RuntimeHttpClient', () => {
  it('status 带桌面令牌请求并解析响应', async () => {
    const { fetchImpl, calls } = makeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ runtimeId: 'r1', activeRuns: 3, activeTaskIds: ['a', 'b', 'c'], state: 'active' }),
    }));
    const client = new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:4567/', desktopToken: 'tok', fetchImpl });
    const status = await client.status();
    expect(status).toMatchObject({ runtimeId: 'r1', activeRuns: 3, activeTaskIds: ['a', 'b', 'c'], draining: false });
    expect(calls[0].url).toBe('http://127.0.0.1:4567/api/runtime/status');
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.headers['x-starup-desktop-token']).toBe('tok');
    expect(calls[0].init.body).toBeUndefined();
  });

  it('status 请求失败、非 2xx 或 JSON 异常时返回 null', async () => {
    const failing = makeFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    expect(await new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:1', desktopToken: 't', fetchImpl: failing.fetchImpl }).status()).toBeNull();

    const notOk = makeFetch(() => ({ ok: false, status: 401 }));
    expect(await new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:1', desktopToken: 't', fetchImpl: notOk.fetchImpl }).status()).toBeNull();

    const badJson = makeFetch(() => ({ ok: true, status: 200, json: async () => { throw new Error('bad'); } }));
    expect(await new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:1', desktopToken: 't', fetchImpl: badJson.fetchImpl }).status()).toBeNull();
  });

  it('drain 发送 mode（与可选 timeoutMs）', async () => {
    const { fetchImpl, calls } = makeFetch(() => ({ ok: true, status: 202 }));
    const client = new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:4567', desktopToken: 'tok', fetchImpl });
    expect(await client.drain('pause-at-boundary', 8000)).toBe(true);
    expect(calls[0].url).toBe('http://127.0.0.1:4567/api/runtime/drain');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body)).toEqual({ mode: 'pause-at-boundary', timeoutMs: 8000 });
    expect(calls[0].init.headers['x-starup-desktop-token']).toBe('tok');

    await client.drain('finish-tasks');
    expect(JSON.parse(calls[1].init.body)).toEqual({ mode: 'finish-tasks' });
  });

  it('drain 失败或非 2xx 返回 false', async () => {
    const { fetchImpl } = makeFetch(() => ({ ok: false, status: 404 }));
    expect(await new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:4567', desktopToken: 't', fetchImpl }).drain()).toBe(false);
    const throwing = makeFetch(() => {
      throw new Error('boom');
    });
    expect(await new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:4567', desktopToken: 't', fetchImpl: throwing.fetchImpl }).drain()).toBe(false);
  });

  it('autostart 冻结/解冻：成功 true，404（旧 runtime 无此路由）返回 false', async () => {
    let response: any = { ok: true, status: 202 };
    const { fetchImpl, calls } = makeFetch(() => response);
    const client = new RuntimeHttpClient({ baseUrl: 'http://127.0.0.1:4567', desktopToken: 'tok', fetchImpl });
    expect(await client.setAutostartFrozen(true)).toBe(true);
    expect(calls[0].url).toBe('http://127.0.0.1:4567/api/runtime/autostart');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body)).toEqual({ frozen: true });

    expect(await client.setAutostartFrozen(false)).toBe(true);
    expect(JSON.parse(calls[1].init.body)).toEqual({ frozen: false });

    response = { ok: false, status: 404 };
    expect(await client.setAutostartFrozen(true)).toBe(false);
  });

  it('缺少 baseUrl 时不发请求直接返回 null / false', async () => {
    const { fetchImpl, calls } = makeFetch(() => ({ ok: true, status: 200, json: async () => ({}) }));
    const client = new RuntimeHttpClient({ baseUrl: '', desktopToken: 'tok', fetchImpl });
    expect(await client.status()).toBeNull();
    expect(await client.drain()).toBe(false);
    expect(await client.setAutostartFrozen(true)).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
