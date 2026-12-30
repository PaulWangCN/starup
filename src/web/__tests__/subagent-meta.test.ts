/**
 * 前端子代理卡片的解析/状态纯函数测试（web/src/components/chat/subagentMeta.ts）。
 * 只覆盖纯数据推导：结构化 meta 优先、旧数据文本兜底、状态映射。
 */
import {
  isSubagentTool,
  parseSubagentInfo,
  phaseLabel,
  resolveSubagentPhase,
} from '../../shared/subagentMeta';

const UUID = '11111111-2222-3333-4444-555555555555';

function delegateCall(overrides: Record<string, unknown> = {}) {
  return {
    id: 'call_1',
    name: 'delegate_task',
    arguments: JSON.stringify({ label: '只读调研', task: '读一下 README 并总结', systemPrompt: '你是只读专家' }),
    result: `只读子代理结论（仅供参考，主 Agent 需自行核实）\n[标签: 只读调研｜子代理: 临时专家｜模型: gpt-x｜轮次: 3｜耗时: 1.2s｜子会话: ${UUID}]\n\n## 结论\n\n内容`,
    success: true,
    durationMs: 1234,
    ...overrides,
  } as any;
}

function workerCall(overrides: Record<string, unknown> = {}) {
  return {
    id: 'call_2',
    name: 'dispatch_worker',
    arguments: JSON.stringify({ task: '实现前端', name: '前端实现', role: '实现' }),
    result: '已派发子代理「前端实现」（id: wrk-abcd1234，独立分支 feat/x）。它会异步执行；请用 wait_worker 等待其完成。',
    success: true,
    durationMs: 30,
    ...overrides,
  } as any;
}

describe('subagentMeta', () => {
  test('isSubagentTool 只识别 delegate_task / dispatch_worker', () => {
    expect(isSubagentTool('delegate_task')).toBe(true);
    expect(isSubagentTool('dispatch_worker')).toBe(true);
    expect(isSubagentTool('read')).toBe(false);
    expect(isSubagentTool(undefined)).toBe(false);
  });

  test('delegate：优先结构化 subagent meta', () => {
    const call = delegateCall({
      subagent: {
        kind: 'delegate',
        label: '只读调研',
        agentName: '临时专家',
        model: 'gpt-x',
        sessionId: UUID,
        turns: 3,
        durationMs: 1200,
      },
    });
    const info = parseSubagentInfo(call);
    expect(info.kind).toBe('delegate');
    expect(info.title).toBe('只读调研');
    expect(info.sessionId).toBe(UUID);
    expect(info.model).toBe('gpt-x');
    expect(info.turns).toBe(3);
    expect(info.prompt).toBe('读一下 README 并总结');
    expect(info.systemPrompt).toBe('你是只读专家');
    expect(info.resultText).toContain('## 结论');
    expect(info.resultText).not.toContain('只读子代理结论');
    expect(resolveSubagentPhase(call, info, null)).toBe('done');
    expect(phaseLabel('done', null)).toBe('已完成');
  });

  test('delegate：无 meta 时从结果文本兜底解析子会话与元信息', () => {
    const info = parseSubagentInfo(delegateCall());
    expect(info.sessionId).toBe(UUID);
    expect(info.agentName).toBe('临时专家');
    expect(info.model).toBe('gpt-x');
    expect(info.turns).toBe(3);
    expect(info.durationMs).toBe(1200);
    expect(info.resultText).toContain('内容');
  });

  test('delegate：运行中 / 失败 / 已停止的状态映射', () => {
    const running = delegateCall({ result: null, success: null, status: 'running', durationMs: null });
    const infoRunning = parseSubagentInfo(running);
    expect(resolveSubagentPhase(running, infoRunning, null)).toBe('running');
    expect(phaseLabel('running', null)).toBe('执行中');

    const stopped = delegateCall({ success: false, result: '已停止生成（只读子代理已随主流程取消）' });
    const infoStopped = parseSubagentInfo(stopped);
    expect(infoStopped.errorText).toContain('已停止');
    expect(resolveSubagentPhase(stopped, infoStopped, null)).toBe('stopped');

    const failed = delegateCall({ success: false, result: '只读子代理「x」执行失败：boom' });
    expect(resolveSubagentPhase(failed, parseSubagentInfo(failed), null)).toBe('failed');
  });

  test('worker：从结果文本解析 workerId / 名称，派发成功后仍视为执行中', () => {
    const call = workerCall();
    const info = parseSubagentInfo(call);
    expect(info.kind).toBe('worker');
    expect(info.workerId).toBe('wrk-abcd1234');
    expect(info.title).toBe('前端实现');
    expect(info.role).toBe('实现');
    expect(info.prompt).toBe('实现前端');
    expect(resolveSubagentPhase(call, info, null)).toBe('running');
    expect(phaseLabel('running', null)).toBe('执行中');
  });

  test('worker：按工作流 worker 状态映射终态', () => {
    const call = workerCall();
    const info = parseSubagentInfo(call);
    const w = (status: string) => ({ id: 'wrk-abcd1234', status }) as any;
    expect(resolveSubagentPhase(call, info, w('running'))).toBe('running');
    expect(resolveSubagentPhase(call, info, w('queued'))).toBe('running');
    expect(resolveSubagentPhase(call, info, w('reported'))).toBe('done');
    expect(resolveSubagentPhase(call, info, w('merged'))).toBe('done');
    expect(phaseLabel('done', w('merged'))).toBe('已合并');
    expect(resolveSubagentPhase(call, info, w('failed'))).toBe('failed');
    expect(resolveSubagentPhase(call, info, w('stopped'))).toBe('stopped');
  });

  test('worker：结构化 meta 优先于文本解析', () => {
    const call = workerCall({
      subagent: {
        kind: 'worker',
        label: '后端元数据',
        role: '实现',
        agentName: '后端元数据',
        sessionId: 'sess-worker-1',
        workerId: 'wrk-zzzz9999',
        model: 'm1',
      },
    });
    const info = parseSubagentInfo(call);
    expect(info.title).toBe('后端元数据');
    expect(info.workerId).toBe('wrk-zzzz9999');
    expect(info.sessionId).toBe('sess-worker-1');
    expect(info.model).toBe('m1');
  });
});
