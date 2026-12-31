/**
 * Anthropic / Gemini 载荷规范化：role:'system' 消息会被提升进 system（systemInstruction）字段，
 * 提升后 messages/contents 可能为空、以 assistant/model 开头或以 assistant/model 结尾。
 * 这两种协议要求首轮是 user，且末尾 assistant/model 会被当作预填（Anthropic 开启 thinking 时直接 400），
 * 因此载荷构建必须用中立 user 占位补齐，且不得给正常对话插占位。
 */
import { LLMService } from '../../core/llm/LLMService';

function service(protocol: 'anthropic' | 'gemini'): LLMService {
  return new LLMService({
    provider: protocol === 'anthropic' ? 'anthropic' : 'google',
    protocol,
    apiKey: 'test-key',
    baseUrl: protocol === 'anthropic' ? 'https://mock.local' : 'https://mock.local/v1beta',
    model: protocol === 'anthropic' ? 'claude-sonnet-5' : 'gemini-2.5-pro',
  } as any);
}

function anthropicPayload(messages: any[]): any {
  return (service('anthropic') as any).buildAnthropicPayload(messages, undefined, undefined, false);
}

function geminiPayload(messages: any[]): any {
  return (service('gemini') as any).buildGeminiPayload(messages, undefined, undefined);
}

describe('Anthropic 载荷：system 提升后的消息规范化', () => {
  test('只有 system 消息：补中立 user 占位，system 内容完整保留', () => {
    const p = anthropicPayload([{ role: 'system', content: '本轮系统指令' }]);
    expect(p.messages).toHaveLength(1);
    expect(p.messages[0].role).toBe('user');
    expect(p.system).toBe('本轮系统指令');
  });

  test('system 开头的历史 + 末尾 assistant：首尾补 user 占位', () => {
    const p = anthropicPayload([
      { role: 'system', content: '开始任务记录' },
      { role: 'assistant', content: '上一轮回复' },
      { role: 'system', content: '本轮系统指令' },
    ]);
    expect(p.messages.length).toBeGreaterThanOrEqual(3);
    expect(p.messages[0].role).toBe('user');
    expect(p.messages[p.messages.length - 1].role).toBe('user');
    expect(p.system).toContain('开始任务记录');
    expect(p.system).toContain('本轮系统指令');
  });

  test('正常 user/assistant 对话不插任何占位', () => {
    const p = anthropicPayload([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
    ]);
    expect(p.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  test('中途 system 提醒被提升后以 assistant 结尾仍会补 user 占位', () => {
    const p = anthropicPayload([
      { role: 'user', content: '做吧' },
      { role: 'assistant', content: '中间回复' },
      { role: 'system', content: '[系统提醒] 继续' },
    ]);
    expect(p.messages[p.messages.length - 1].role).toBe('user');
    expect(p.system).toBe('[系统提醒] 继续');
  });
});

describe('Gemini 载荷：system 提升后的 contents 规范化', () => {
  test('只有 system 消息：补中立 user 占位', () => {
    const p = geminiPayload([{ role: 'system', content: '本轮系统指令' }]);
    expect(p.contents).toHaveLength(1);
    expect(p.contents[0].role).toBe('user');
    expect(p.systemInstruction.parts[0].text).toBe('本轮系统指令');
  });

  test('system 开头的历史 + 末尾 assistant：首尾补 user 占位', () => {
    const p = geminiPayload([
      { role: 'system', content: '开始任务记录' },
      { role: 'assistant', content: '上一轮回复' },
      { role: 'system', content: '本轮系统指令' },
    ]);
    expect(p.contents[0].role).toBe('user');
    expect(p.contents[p.contents.length - 1].role).toBe('user');
    expect(p.systemInstruction.parts[0].text).toContain('本轮系统指令');
  });

  test('正常 user/assistant 对话不插任何占位', () => {
    const p = geminiPayload([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
    ]);
    expect(p.contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user']);
  });
});
