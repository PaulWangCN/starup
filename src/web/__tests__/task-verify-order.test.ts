/**
 * 验证标签页展示顺序契约测试：最新一轮在最上、历史轮次向下。
 * 被测模块在前端目录（web/src/lib/verification.ts），按运行时 require 加载，不写顶层 import。
 */
export {};

interface Sortable {
  id: string;
  createdAt?: number;
  startedAt?: number;
}

interface VerificationLib {
  sortNewestFirst<T extends { id: string }>(items: readonly T[], timeOf: (item: T) => number): T[];
  parseVerificationRecord(content: string): { round: number; passed: boolean } | null;
}

const { sortNewestFirst, parseVerificationRecord } = require('../../../web/src/lib/verification') as VerificationLib;

const T = 1_700_000_000_000;

describe('验证标签页：最新在前排序', () => {
  test('多轮 review 产物按 createdAt 降序：第 3 轮在最上、第 1 轮在最下', () => {
    const asc: Sortable[] = [
      { id: 'a1', createdAt: T },
      { id: 'a2', createdAt: T + 60_000 },
      { id: 'a3', createdAt: T + 120_000 },
    ];
    const sorted = sortNewestFirst(asc, (a) => a.createdAt ?? 0);
    expect(sorted.map((a) => a.id)).toEqual(['a3', 'a2', 'a1']);
  });

  test('输入已是乱序时同样得到最新在前', () => {
    const mixed: Sortable[] = [
      { id: 'b2', createdAt: T + 2_000 },
      { id: 'b4', createdAt: T + 9_000 },
      { id: 'b1', createdAt: T },
      { id: 'b3', createdAt: T + 5_000 },
    ];
    expect(sortNewestFirst(mixed, (a) => a.createdAt ?? 0).map((a) => a.id)).toEqual(['b4', 'b3', 'b2', 'b1']);
  });

  test('时间相同用 id 倒序兜底：与输入顺序无关，结果稳定', () => {
    const x: Sortable[] = [
      { id: 'r10', createdAt: T },
      { id: 'r2', createdAt: T },
      { id: 'r7', createdAt: T },
    ];
    const y: Sortable[] = [x[2], x[0], x[1]];
    expect(sortNewestFirst(x, (a) => a.createdAt ?? 0).map((a) => a.id)).toEqual(['r7', 'r2', 'r10']);
    expect(sortNewestFirst(y, (a) => a.createdAt ?? 0).map((a) => a.id)).toEqual(['r7', 'r2', 'r10']);
  });

  test('不修改入参数组', () => {
    const asc: Sortable[] = [
      { id: 'c1', createdAt: T },
      { id: 'c2', createdAt: T + 1_000 },
    ];
    const sorted = sortNewestFirst(asc, (a) => a.createdAt ?? 0);
    expect(asc.map((a) => a.id)).toEqual(['c1', 'c2']);
    expect(sorted).not.toBe(asc);
  });

  test('评审运行 pill 同用该函数按 startedAt 降序（最新在前）', () => {
    const runs: Sortable[] = [
      { id: 'run1', startedAt: T },
      { id: 'run3', startedAt: T + 30_000 },
      { id: 'run2', startedAt: T + 10_000 },
    ];
    expect(sortNewestFirst(runs, (r) => r.startedAt ?? 0).map((r) => r.id)).toEqual(['run3', 'run2', 'run1']);
  });

  test('空列表返回空数组', () => {
    expect(sortNewestFirst([], (a: Sortable) => a.createdAt ?? 0)).toEqual([]);
  });

  test('排序不改变结构化验证记录解析（旧格式仍返回 null，新格式轮次不变）', () => {
    const block = '结论\n\n<!--starup-verification\n{"round":2,"passed":false,"summary":"s","findings":[]}\n-->';
    expect(parseVerificationRecord(block)).toMatchObject({ round: 2, passed: false });
    expect(parseVerificationRecord('纯文本旧格式结论')).toBeNull();
  });
});
