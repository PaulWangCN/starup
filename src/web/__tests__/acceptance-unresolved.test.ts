/**
 * 验收卡片「未解决项」多选纯逻辑测试：覆盖可勾选范围（所有 disposition === 'open' 的 finding，
 * 含 nit / pre-existing 提示项；不含 fixed / disputed）、稳定 key、默认全选、切换、指令拼接
 * （严重度/状态、标题、文件:行、证据、建议与截断）以及旧格式 issues 的 key 与拼接；
 * 另覆盖指令总长上限 INSTRUCTION_MAX_CHARS（超量时只列前缀条目 + 末尾截断说明，绝不超上限）。
 * 被测模块在 web/src/lib，按运行时 require 加载，不写顶层 import。
 */
interface SelectableFinding {
  key: string;
  finding: VerificationFindingLike;
}

interface VerificationFindingLike {
  id: string;
  severity: 'important' | 'nit' | 'pre-existing';
  file: string;
  line: number;
  title: string;
  evidence: string;
  suggestion: string;
  disposition: 'open' | 'fixed' | 'disputed';
  dispositionNote?: string;
}

interface VerificationRecordLike {
  round: number;
  passed: boolean;
  summary: string;
  findings: VerificationFindingLike[];
  commands: Array<{ command: string; exitCode: number | null; evidence: string }>;
}

interface AcceptanceUnresolvedModule {
  UNRESOLVED_INSTRUCTION_HEADER: string;
  LEGACY_ISSUE_KEY_PREFIX: string;
  INSTRUCTION_EVIDENCE_MAX: number;
  INSTRUCTION_SUGGESTION_MAX: number;
  INSTRUCTION_MAX_CHARS: number;
  LEGACY_ISSUE_MAX: number;
  unresolvedTruncationNote(omitted: number): string;
  findingKeys(findings: ReadonlyArray<VerificationFindingLike>): string[];
  selectableFindings(record: VerificationRecordLike): SelectableFinding[];
  allSelected(keys: Iterable<string>): Set<string>;
  toggleSelection(selected: ReadonlySet<string>, key: string): Set<string>;
  legacyIssueKey(index: number): string;
  legacyIssueKeys(issues: ReadonlyArray<string>): string[];
  selectedFindings(record: VerificationRecordLike, selected: ReadonlySet<string>): VerificationFindingLike[];
  selectedLegacyIssues(issues: ReadonlyArray<string>, selected: ReadonlySet<string>): string[];
  formatFindingInstruction(f: VerificationFindingLike, index: number): string;
  buildFindingsInstruction(findings: ReadonlyArray<VerificationFindingLike>): string;
  buildLegacyIssuesInstruction(issues: ReadonlyArray<string>): string;
}

interface VerificationModule {
  parseVerificationRecord(content: string): VerificationRecordLike | null;
}

const mod = require('../../../web/src/lib/acceptanceUnresolved') as AcceptanceUnresolvedModule;
const verification = require('../../../web/src/lib/verification') as VerificationModule;

function finding(overrides: Partial<VerificationFindingLike> & { id: string }): VerificationFindingLike {
  return {
    severity: 'important',
    file: 'src/app.ts',
    line: 10,
    title: '默认标题',
    evidence: '默认证据',
    suggestion: '默认建议',
    disposition: 'open',
    ...overrides,
  };
}

function record(findings: VerificationFindingLike[]): VerificationRecordLike {
  return {
    round: 2,
    passed: false,
    summary: '有未解决问题',
    findings,
    commands: [{ command: 'npm test', exitCode: 1, evidence: '失败' }],
  };
}

const SAMPLE_FINDINGS: VerificationFindingLike[] = [
  finding({
    id: 'f-important-open',
    severity: 'important',
    file: 'src/auth.ts',
    line: 42,
    title: '未校验会话过期',
    evidence: '第 42 行直接信任 token',
    suggestion: '校验 exp 字段',
    disposition: 'open',
  }),
  finding({ id: 'f-important-fixed', severity: 'important', disposition: 'fixed', title: '已修复项' }),
  finding({ id: 'f-important-disputed', severity: 'important', disposition: 'disputed', title: '已驳回项' }),
  finding({
    id: 'f-nit-open',
    severity: 'nit',
    file: 'src/ui.tsx',
    line: 7,
    title: '命名不够清晰',
    evidence: '变量名 a/b',
    suggestion: '改为语义化命名',
    disposition: 'open',
  }),
  finding({ id: 'f-nit-fixed', severity: 'nit', disposition: 'fixed', title: 'nit 已修复' }),
  finding({
    id: 'f-pre-open',
    severity: 'pre-existing',
    file: 'src/legacy.ts',
    line: 0,
    title: '历史遗留的 any',
    evidence: '',
    suggestion: '',
    disposition: 'open',
  }),
];

describe('findingKeys：稳定 key', () => {
  test('有 id 用 finding:<id>，无 id 时按字段 + 下标兜底且与 record 顺序一致', () => {
    const keys = mod.findingKeys([
      finding({ id: 'abc' }),
      finding({ id: '', file: 'src/x.ts', line: 3, title: '无 id 项' }),
    ]);
    expect(keys[0]).toBe('finding:abc');
    expect(keys[1]).toBe('finding:important:src/x.ts:3:无 id 项#1');
  });

  test('重复 key 追加 #n 保证唯一', () => {
    const keys = mod.findingKeys([finding({ id: 'dup' }), finding({ id: 'dup' }), finding({ id: 'dup' })]);
    expect(keys).toEqual(['finding:dup', 'finding:dup#1', 'finding:dup#2']);
  });

  test('selectableFindings 的 key 与 findingKeys 对应下标一致', () => {
    const rec = record(SAMPLE_FINDINGS);
    const allKeys = mod.findingKeys(rec.findings);
    const selectable = mod.selectableFindings(rec);
    expect(selectable.map((s) => s.key)).toEqual([allKeys[0], allKeys[3], allKeys[5]]);
  });
});

describe('selectableFindings：只选 disposition === open', () => {
  test('包含 important open 与 nit / pre-existing 提示项，不含 fixed / disputed', () => {
    const selectable = mod.selectableFindings(record(SAMPLE_FINDINGS));
    expect(selectable.map((s) => s.finding.id)).toEqual(['f-important-open', 'f-nit-open', 'f-pre-open']);
    expect(selectable.some((s) => s.finding.disposition !== 'open')).toBe(false);
  });

  test('全部已修复/已驳回时为空', () => {
    const rec = record([
      finding({ id: 'a', disposition: 'fixed' }),
      finding({ id: 'b', disposition: 'disputed' }),
    ]);
    expect(mod.selectableFindings(rec)).toEqual([]);
  });

  test('与 parseVerificationRecord 解析结果配合：未知状态按 open 可勾选', () => {
    const content = [
      '验证结论',
      '',
      '<!--starup-verification',
      JSON.stringify({
        round: 1,
        passed: false,
        summary: 's',
        findings: [
          { id: 'p1', severity: 'important', file: 'a.ts', line: 1, title: '问题一', evidence: 'e', suggestion: 's', disposition: 'open' },
          { id: 'p2', severity: 'nit', file: 'b.ts', line: 2, title: '提示二', evidence: 'e', suggestion: 's', disposition: 'fixed' },
        ],
        commands: [],
      }),
      '-->',
    ].join('\n');
    const rec = verification.parseVerificationRecord(content)!;
    expect(mod.selectableFindings(rec).map((s) => s.key)).toEqual(['finding:p1']);
  });
});

describe('默认全选与切换', () => {
  test('allSelected 返回所有 key 的集合', () => {
    const keys = ['k1', 'k2', 'k3'];
    const selected = mod.allSelected(keys);
    expect(selected.size).toBe(3);
    expect(selected.has('k2')).toBe(true);
  });

  test('toggleSelection 取消/恢复勾选且不修改入参', () => {
    const base = mod.allSelected(['k1', 'k2']);
    const without = mod.toggleSelection(base, 'k1');
    expect(without.has('k1')).toBe(false);
    expect(without.has('k2')).toBe(true);
    expect(base.has('k1')).toBe(true);
    const again = mod.toggleSelection(without, 'k1');
    expect(again.has('k1')).toBe(true);
  });

  test('selectedFindings 保持 record 原始顺序，只返回已勾选的可选项', () => {
    const rec = record(SAMPLE_FINDINGS);
    const selected = new Set(['finding:f-pre-open', 'finding:f-important-open', 'finding:f-important-fixed']);
    expect(mod.selectedFindings(rec, selected).map((f) => f.id)).toEqual(['f-important-open', 'f-pre-open']);
  });
});

describe('buildFindingsInstruction：指令拼接', () => {
  test('空列表返回空串', () => {
    expect(mod.buildFindingsInstruction([])).toBe('');
  });

  test('开头为处理未解决指令说明，条目含严重度/状态、标题、文件:行、证据、建议', () => {
    const rec = record(SAMPLE_FINDINGS);
    const text = mod.buildFindingsInstruction(mod.selectedFindings(rec, mod.allSelected(mod.selectableFindings(rec).map((s) => s.key))));
    expect(text.startsWith(mod.UNRESOLVED_INSTRUCTION_HEADER)).toBe(true);
    expect(text).toContain('共 3 项');
    expect(text).toContain('1. [重要 · 未解决] 未校验会话过期');
    expect(text).toContain('位置：src/auth.ts:42');
    expect(text).toContain('证据：第 42 行直接信任 token');
    expect(text).toContain('建议：校验 exp 字段');
    expect(text).toContain('2. [提示 · 未解决] 命名不够清晰');
    expect(text).toContain('3. [历史遗留 · 未解决] 历史遗留的 any');
    // 已修复 / 已驳回项不会出现在指令里
    expect(text).not.toContain('已修复项');
    expect(text).not.toContain('已驳回项');
  });

  test('无行号时不追加 :0，无证据/建议时省略对应行', () => {
    const item = mod.formatFindingInstruction(
      finding({ id: 'x', file: 'src/a.ts', line: 0, title: '无行号项', evidence: '', suggestion: '' }),
      0,
    );
    expect(item).toContain('位置：src/a.ts');
    expect(item).not.toContain('src/a.ts:0');
    expect(item).not.toContain('证据：');
    expect(item).not.toContain('建议：');
  });

  test('证据与建议按上限截断', () => {
    const longEvidence = 'E'.repeat(mod.INSTRUCTION_EVIDENCE_MAX + 50);
    const longSuggestion = 'S'.repeat(mod.INSTRUCTION_SUGGESTION_MAX + 50);
    const item = mod.formatFindingInstruction(
      finding({ id: 'long', title: '超长项', evidence: longEvidence, suggestion: longSuggestion }),
      0,
    );
    expect(item).toContain(`证据：${'E'.repeat(mod.INSTRUCTION_EVIDENCE_MAX)}…`);
    expect(item).toContain(`建议：${'S'.repeat(mod.INSTRUCTION_SUGGESTION_MAX)}…`);
    expect(item).not.toContain('E'.repeat(mod.INSTRUCTION_EVIDENCE_MAX + 1));
  });
});

describe('旧格式 issues：key 与拼接', () => {
  test('legacyIssueKey / legacyIssueKeys 生成 legacy:<i>', () => {
    expect(mod.legacyIssueKey(0)).toBe('legacy:0');
    expect(mod.legacyIssueKey(2)).toBe('legacy:2');
    expect(mod.legacyIssueKeys(['a', 'b', 'c'])).toEqual(['legacy:0', 'legacy:1', 'legacy:2']);
  });

  test('selectedLegacyIssues 按原始顺序过滤已勾选问题', () => {
    const issues = ['问题一', '问题二', '问题三'];
    const selected = new Set(['legacy:2', 'legacy:0']);
    expect(mod.selectedLegacyIssues(issues, selected)).toEqual(['问题一', '问题三']);
  });

  test('buildLegacyIssuesInstruction 拼接编号问题并跳过空白；空列表返回空串', () => {
    const text = mod.buildLegacyIssuesInstruction(['缺少边界测试', '  ', '日志噪声过大']);
    expect(text.startsWith(mod.UNRESOLVED_INSTRUCTION_HEADER)).toBe(true);
    expect(text).toContain('共 2 项');
    expect(text).toContain('1. 缺少边界测试');
    expect(text).toContain('2. 日志噪声过大');
    expect(mod.buildLegacyIssuesInstruction([])).toBe('');
    expect(mod.buildLegacyIssuesInstruction(['   '])).toBe('');
  });
});

describe('指令总长上限：不超过 INSTRUCTION_MAX_CHARS（后端 8000 字符截断留余量）', () => {
  /** 每条都带超长证据 / 建议的 findings，用于撑爆预算。 */
  const bulkFindings = (n: number): VerificationFindingLike[] =>
    Array.from({ length: n }, (_, i) =>
      finding({
        id: `bulk-${i}`,
        title: `第 ${i + 1} 个问题`,
        evidence: 'E'.repeat(1000),
        suggestion: 'S'.repeat(1000),
      }),
    );

  test('少量条目：不超过上限、不加截断说明，头部保持「共 N 项：」', () => {
    const rec = record(SAMPLE_FINDINGS);
    const text = mod.buildFindingsInstruction(
      mod.selectedFindings(rec, mod.allSelected(mod.selectableFindings(rec).map((s) => s.key))),
    );
    expect(text.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    expect(text).toContain('共 3 项：');
    expect(text).not.toContain('因长度限制未列出');
  });

  test('大量 findings：只收录能放下的前缀条目，头部给出总数与已列条数，末尾带截断说明', () => {
    const text = mod.buildFindingsInstruction(bulkFindings(40));
    expect(text.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    expect(text.startsWith(mod.UNRESOLVED_INSTRUCTION_HEADER)).toBe(true);
    expect(text).toMatch(/共 40 项，以下列出 \d+ 项：/);
    const listed = Number(/以下列出 (\d+) 项/.exec(text)![1]);
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(40);
    // 顺序保留前缀条目且不截断到某条中间：第 1 条与第 listed 条完整存在，第 listed+1 条未出现
    expect(text).toContain('1. [重要 · 未解决] 第 1 个问题');
    expect(text).toContain(`${listed}. [重要 · 未解决] 第 ${listed} 个问题`);
    expect(text).not.toContain(`\n${listed + 1}. [重要`);
    // 末尾说明计入上限，且省略条数与总条数一致
    expect(text.endsWith(mod.unresolvedTruncationNote(40 - listed))).toBe(true);
    expect(text).toContain('因长度限制未列出，请优先处理以上条目');
    expect(text).toContain(`另有 ${40 - listed} 项`);
  });

  test('截断后的前缀条目单独下发（恰好放得下）：不再触发截断说明', () => {
    const findings = bulkFindings(40);
    const truncated = mod.buildFindingsInstruction(findings);
    const listed = Number(/以下列出 (\d+) 项/.exec(truncated)![1]);
    const prefix = mod.buildFindingsInstruction(findings.slice(0, listed));
    expect(prefix.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    expect(prefix).toContain(`共 ${listed} 项：`);
    expect(prefix).not.toContain('因长度限制未列出');
  });

  test('大量旧格式 issues：单条超长先压缩再参与总预算，结果不超上限并带截断说明', () => {
    const longTail = '细节'.repeat(600);
    const issues = Array.from({ length: 60 }, (_, i) => `问题 ${i + 1}：${longTail}`);
    const text = mod.buildLegacyIssuesInstruction(issues);
    expect(text.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    expect(text).toMatch(/共 60 项，以下列出 \d+ 项：/);
    expect(text).toContain('1. 问题 1：');
    expect(text).toContain('因长度限制未列出，请优先处理以上条目');
    // 单条 issue 被压到 LEGACY_ISSUE_MAX 量级，原始超长文本不会整段出现
    expect(text).not.toContain(longTail);
    expect(text).not.toContain('细节'.repeat(Math.ceil(mod.LEGACY_ISSUE_MAX / 2) + 2));
  });

  test('单条 finding 自身超长（标题 / 位置 / 证据 / 建议极大）：压缩后仍完整列出且不超上限', () => {
    const huge = 'X'.repeat(20000);
    const text = mod.buildFindingsInstruction([
      finding({ id: 'huge', file: `${huge}.ts`, line: 1, title: huge, evidence: huge, suggestion: huge }),
    ]);
    expect(text.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    expect(text).toContain('1. [重要 · 未解决]');
    expect(text).toContain('   位置：');
    expect(text).toContain('   证据：');
    expect(text).toContain('   建议：');
    // 单条就能放下：不需要截断说明
    expect(text).not.toContain('因长度限制未列出');
  });

  test('上界保证：随机长度 / 条数的极端输入都不会超过 INSTRUCTION_MAX_CHARS', () => {
    const cases: Array<() => string> = [
      () => mod.buildFindingsInstruction(Array.from({ length: 3 }, (_, i) => finding({ id: `p${i}`, title: 'T'.repeat(5000), evidence: 'E'.repeat(5000), suggestion: 'S'.repeat(5000) }))),
      () => mod.buildLegacyIssuesInstruction(['A'.repeat(50000), 'B'.repeat(50000), 'C'.repeat(50000)]),
      () => mod.buildLegacyIssuesInstruction(Array.from({ length: 500 }, (_, i) => `问题${i}：${'z'.repeat(500)}`)),
    ];
    for (const build of cases) {
      const text = build();
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(mod.INSTRUCTION_MAX_CHARS);
    }
  });
});
