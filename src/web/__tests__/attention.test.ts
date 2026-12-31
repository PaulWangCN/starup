/**
 * 「待你处理」感知计数共享模块单测（web/src/lib/attention.ts）：
 * 计数归一化、订阅通知、标题前缀格式（>99 显示 99+，0 保持页面名）。
 */
interface AttentionModule {
  getAttentionCount(): number;
  setAttentionCount(next: unknown): void;
  subscribeAttentionCount(listener: () => void): () => void;
  resetAttentionCount(): void;
  formatAttentionPrefix(count: unknown): string;
  formatDocumentTitle(pageTitle: string, count: unknown): string;
}

const attention = require('../../../web/src/lib/attention') as AttentionModule;

describe('attention · 待处理计数与标题前缀', () => {
  afterEach(() => attention.resetAttentionCount());

  test('计数归一化：非数字/负数归零，小数向下取整；相同值不重复通知', () => {
    attention.setAttentionCount(3);
    expect(attention.getAttentionCount()).toBe(3);
    attention.setAttentionCount(-5);
    expect(attention.getAttentionCount()).toBe(0);
    attention.setAttentionCount(Number.NaN);
    expect(attention.getAttentionCount()).toBe(0);
    attention.setAttentionCount(2.9);
    expect(attention.getAttentionCount()).toBe(2);

    const calls: number[] = [];
    const unsubscribe = attention.subscribeAttentionCount(() => calls.push(attention.getAttentionCount()));
    attention.setAttentionCount(2);
    expect(calls).toEqual([]);
    attention.setAttentionCount(4);
    expect(calls).toEqual([4]);
    unsubscribe();
    attention.setAttentionCount(6);
    expect(calls).toEqual([4]);
  });

  test('标题前缀与完整标题：0 保持页面名，>99 显示 99+', () => {
    expect(attention.formatAttentionPrefix(0)).toBe('');
    expect(attention.formatAttentionPrefix(-1)).toBe('');
    expect(attention.formatDocumentTitle('对话', 0)).toBe('对话 · StarUp');
    expect(attention.formatDocumentTitle('对话', 3)).toBe('(3) 待处理 · 对话 · StarUp');
    expect(attention.formatDocumentTitle('收件箱', 99)).toBe('(99) 待处理 · 收件箱 · StarUp');
    expect(attention.formatDocumentTitle('收件箱', 100)).toBe('(99+) 待处理 · 收件箱 · StarUp');
  });
});
