/**
 * 产品度量（设置 → 产品度量 → 可以删减的复杂度）后端回归：
 * 时间窗口与 fallback、上一窗口对比、建议规则触发/不触发、死规则回归、
 * 忽略/恢复生命周期与三条路由。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { startWebServer, RunningWebServer } from '../server';
import type { Board, SessionRow, TaskPlan } from '../types';
import {
  computeProductMetrics,
  normalizeDismissDays,
  pickMetricsWindowWorkspace,
  PRODUCT_METRICS_DISMISS_DAYS,
  PRODUCT_METRICS_MAX_DISMISS_DAYS,
  PRODUCT_METRICS_MIN_ACCEPTED,
  PRODUCT_METRICS_MIN_REVIEW_SAMPLES,
  PRODUCT_METRICS_WINDOW_DAYS,
} from '../metrics';
import { buildVerificationRecord, formatVerificationContent } from '../verificationRecord';

jest.setTimeout(60000);

const DAY = 24 * 60 * 60 * 1000;
/** 固定基准时间：2027-01-01T00:00:00Z 附近，避免与真实系统时间耦合。 */
const NOW = 1_800_000_000_000;

let tmpRoot = '';
const unitStores: WebStore[] = [];
const unitDirs: string[] = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-product-metrics-'));
});

afterEach(() => {
  while (unitStores.length) {
    try {
      unitStores.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (unitDirs.length) {
    try {
      fs.rmSync(unitDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    /* ignore */
  }
});

function mkStore(name: string): WebStore {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  unitDirs.push(dir);
  const store = new WebStore(dir);
  unitStores.push(store);
  return store;
}

function taskRow(store: WebStore, id: string, over: Partial<SessionRow> = {}): SessionRow {
  const boardId = store.listBoardRows().find((b) => b.isDefault)?.id ?? null;
  return {
    id,
    kind: 'task',
    title: `度量任务 ${id}`,
    description: '',
    workspaceId: 'ws-a',
    workspacePath: '',
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: '',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'done',
    taskOrder: null,
    statusChangedAt: null,
    boardId,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastMessageAt: NOW,
    ...over,
  };
}

interface SeedAcceptedOpts {
  acceptedAt: number;
  createdAt?: number;
  reworkCount?: number;
  human?: number;
  workspaceId?: string;
  reviews?: Array<{ passed: boolean; createdAt: number; title?: string; content?: string }>;
}

function seedAccepted(store: WebStore, id: string, opts: SeedAcceptedOpts): void {
  const createdAt = opts.createdAt ?? opts.acceptedAt - DAY;
  store.insertSession(
    taskRow(store, id, {
      createdAt,
      updatedAt: createdAt,
      lastMessageAt: createdAt,
      workspaceId: opts.workspaceId ?? 'ws-a',
    })
  );
  const plan: TaskPlan = {
    taskId: id,
    summary: '计划',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: createdAt,
    acceptedAt: opts.acceptedAt,
    reworkCount: opts.reworkCount ?? 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 2,
    createdAt,
    updatedAt: opts.acceptedAt,
  };
  store.upsertTaskPlan(plan);
  for (let i = 0; i < (opts.human ?? 0); i += 1) {
    store.insertTaskEvent({
      id: `${id}-human-${i}`,
      taskId: id,
      type: 'user_message',
      phase: 'understand',
      actorKind: 'user',
      actorName: '你',
      title: '',
      detail: '',
      status: 'info',
      parentId: null,
      runId: null,
      startedAt: createdAt + i + 1,
      endedAt: null,
      artifactId: null,
      payload: {},
    });
  }
  (opts.reviews ?? []).forEach((r, i) => {
    store.insertTaskArtifact({
      id: `${id}-review-${i}`,
      taskId: id,
      stepId: null,
      stageId: null,
      type: 'review',
      title: r.title ?? (r.passed ? '验收通过' : '验收未通过'),
      content: r.content ?? (r.passed ? '验证通过' : '验证未通过'),
      createdAt: r.createdAt,
    });
  });
}

function seedOpenTask(store: WebStore, id: string, createdAt: number, workspaceId = 'ws-a'): void {
  store.insertSession(
    taskRow(store, id, {
      taskStatus: 'in_progress',
      createdAt,
      updatedAt: createdAt,
      lastMessageAt: createdAt,
      workspaceId,
    })
  );
}

function seedApproval(store: WebStore, id: string, status: 'approved' | 'denied', decidedAt: number): void {
  store.insertApproval({
    id,
    taskId: null,
    sessionId: 'sess-approval',
    runId: null,
    agentName: '总控助手',
    toolName: 'bash',
    actionKey: 'exec:bash',
    category: 'exec',
    title: `审批 ${id}`,
    detail: '',
    target: '',
    effect: '',
    risk: 'low',
    rationale: null,
    status,
    decisionNote: '',
    createdAt: decidedAt - 1000,
    decidedAt,
  });
}

function suggestionIds(metrics: ReturnType<typeof computeProductMetrics>): string[] {
  return metrics.suggestions.map((s) => s.id);
}

describe('时间窗口与窗口化指标', () => {
  test('当前窗口的已验收任务/评审/人工介入进入 windowed，上一等长窗口单独对比，全量字段不变', () => {
    const store = mkStore('window');
    seedAccepted(store, 'cur-1', {
      acceptedAt: NOW - 5 * DAY,
      human: 2,
      reviews: [{ passed: true, createdAt: NOW - 4 * DAY }],
    });
    seedAccepted(store, 'cur-2', {
      acceptedAt: NOW - 4 * DAY,
      human: 1,
      reviews: [{ passed: false, createdAt: NOW - 3 * DAY }],
    });
    seedAccepted(store, 'cur-3', { acceptedAt: NOW - 3 * DAY, reworkCount: 1, reviews: [{ passed: true, createdAt: NOW - 2 * DAY }] });
    seedAccepted(store, 'cur-4', { acceptedAt: NOW - 2 * DAY, reworkCount: 1 });
    seedAccepted(store, 'cur-5', { acceptedAt: NOW - 1 * DAY });
    seedAccepted(store, 'cur-6', { acceptedAt: NOW - 1 * DAY });
    seedOpenTask(store, 'cur-open', NOW - 1 * DAY);
    // 上一等长窗口 [now-60d, now-30d)
    seedAccepted(store, 'prev-1', { acceptedAt: NOW - 40 * DAY, reviews: [{ passed: false, createdAt: NOW - 39 * DAY }] });
    seedAccepted(store, 'prev-2', { acceptedAt: NOW - 35 * DAY, reworkCount: 1 });
    // 更早历史
    seedAccepted(store, 'old-1', { acceptedAt: NOW - 90 * DAY });

    const m = computeProductMetrics(store, NOW);
    expect(m.window.days).toBe(PRODUCT_METRICS_WINDOW_DAYS);
    expect(m.window.since).toBe(NOW - PRODUCT_METRICS_WINDOW_DAYS * DAY);
    expect(m.window.acceptedTasks).toBe(6);
    expect(m.window.totalTasks).toBe(7);
    expect(m.window.fallback).toBe(false);
    expect(m.window.label).toBe('近 30 天 · 6 个已验收任务');

    expect(m.windowed.acceptedTasks).toBe(6);
    expect(m.windowed.firstPassAcceptanceRate).toBeCloseTo(4 / 6, 6);
    expect(m.windowed.reworkRate).toBeCloseTo(2 / 6, 6);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(1 / 3, 6);
    expect(m.windowed.avgHumanInterventionsPerTask).toBeCloseTo(3 / 6, 6);

    expect(m.previousWindow.acceptedTasks).toBe(2);
    expect(m.previousWindow.firstPassAcceptanceRate).toBeCloseTo(1 / 2, 6);
    expect(m.previousWindow.reworkRate).toBeCloseTo(1 / 2, 6);
    expect(m.previousWindow.falseCompletionRate).toBe(1);

    // 全量字段仍覆盖全部历史任务与评审。
    expect(m.quality.accepted).toBe(9);
    expect(m.quality.reviewPassed).toBe(2);
    expect(m.quality.reviewFailed).toBe(2);
    expect(m.tasks.total).toBe(10);
  });

  test('窗口内已验收样本不足时 fallback 到全部历史，label 说明回落', () => {
    const store = mkStore('fallback');
    seedAccepted(store, 'cur-1', { acceptedAt: NOW - 2 * DAY, workspaceId: 'ws-window' });
    seedAccepted(store, 'cur-2', { acceptedAt: NOW - 1 * DAY, workspaceId: 'ws-window', reworkCount: 1 });
    seedAccepted(store, 'old-1', {
      acceptedAt: NOW - 100 * DAY,
      workspaceId: 'ws-old',
      reviews: [{ passed: false, createdAt: NOW - 99 * DAY }],
    });
    seedAccepted(store, 'old-2', {
      acceptedAt: NOW - 110 * DAY,
      workspaceId: 'ws-old',
      human: 4,
      reviews: [{ passed: true, createdAt: NOW - 109 * DAY }],
    });
    seedAccepted(store, 'old-3', { acceptedAt: NOW - 120 * DAY, workspaceId: 'ws-old' });

    const m = computeProductMetrics(store, NOW);
    expect(PRODUCT_METRICS_MIN_ACCEPTED).toBe(5);
    expect(m.window.acceptedTasks).toBe(2);
    expect(m.window.fallback).toBe(true);
    expect(m.window.label).toContain('样本不足');
    expect(m.window.label).toContain('全部历史（5 个）');
    expect(m.windowed.acceptedTasks).toBe(5);
    expect(m.windowed.firstPassAcceptanceRate).toBeCloseTo(4 / 5, 6);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(1 / 2, 6);
    expect(m.windowed.avgHumanInterventionsPerTask).toBeCloseTo(4 / 5, 6);

    // 上一窗口无数据：比率为 null、acceptedTasks 为 0。
    expect(m.previousWindow).toEqual({
      acceptedTasks: 0,
      firstPassAcceptanceRate: null,
      falseCompletionRate: null,
      reworkRate: null,
      avgHumanInterventionsPerTask: null,
    });
    // 工作区选择同样按回落口径取全量已验收任务里出现最多的 workspaceId。
    expect(pickMetricsWindowWorkspace(store, NOW)).toBe('ws-old');
    expect(pickMetricsWindowWorkspace(store, NOW, { windowDays: 3650 })).toBe('ws-old');
  });

  test('opts.windowDays 可调窗口长度；窗口不足时回落并给出对应天数文案', () => {
    const store = mkStore('custom-window');
    seedAccepted(store, 'a1', { acceptedAt: NOW - 2 * DAY, workspaceId: 'ws-window' });
    seedAccepted(store, 'a2', { acceptedAt: NOW - 6 * DAY, workspaceId: 'ws-window' });
    for (let i = 0; i < 4; i += 1) seedAccepted(store, `wide-${i}`, { acceptedAt: NOW - (10 + i) * DAY });

    const wide = computeProductMetrics(store, NOW);
    expect(wide.window.days).toBe(30);
    expect(wide.window.acceptedTasks).toBe(6);
    expect(wide.window.fallback).toBe(false);
    expect(wide.window.label).toBe('近 30 天 · 6 个已验收任务');

    const narrow = computeProductMetrics(store, NOW, { windowDays: 7 });
    expect(narrow.window.days).toBe(7);
    expect(narrow.window.since).toBe(NOW - 7 * DAY);
    expect(narrow.window.acceptedTasks).toBe(2);
    expect(narrow.window.fallback).toBe(true);
    expect(narrow.window.label).toContain('近 7 天仅 2 个已验收任务');
    expect(narrow.windowed.acceptedTasks).toBe(6);
  });
});

function quietBaseStore(name: string): WebStore {
  // 5 个窗口内一次通过的已验收任务：窗口样本充足，且不触发任何建议。
  const store = mkStore(name);
  for (let i = 0; i < 5; i += 1) seedAccepted(store, `${name}-base-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
  return store;
}

describe('建议规则（窗口样本）', () => {
  test('样本清洁时没有任何建议', () => {
    expect(computeProductMetrics(quietBaseStore('quiet'), NOW).suggestions).toEqual([]);
  });

  test('approval-policy：有效已决定审批 ≥5 且 0 拒绝才触发，带 jump 动作与样本量', () => {
    const store = quietBaseStore('approval-ok');
    for (let i = 0; i < 4; i += 1) seedApproval(store, `ap-ok-${i}`, 'approved', NOW - (i + 1) * DAY);
    expect(suggestionIds(computeProductMetrics(store, NOW))).not.toContain('approval-policy');
    seedApproval(store, 'ap-ok-4', 'approved', NOW - 1 * DAY);
    const m = computeProductMetrics(store, NOW);
    const s = m.suggestions.find((x) => x.id === 'approval-policy');
    expect(s).toBeTruthy();
    expect(s!.sampleSize).toBe(5);
    expect(s!.detail).toContain('5 个受控动作');
    expect(s!.action).toEqual({ kind: 'jump', label: '去放宽自主权限', section: 'workstyle', anchor: 'asst-policy' });

    const denied = quietBaseStore('approval-denied');
    for (let i = 0; i < 4; i += 1) seedApproval(denied, `ap-d-${i}`, 'approved', NOW - (i + 1) * DAY);
    seedApproval(denied, 'ap-d-4', 'denied', NOW - 1 * DAY);
    expect(suggestionIds(computeProductMetrics(denied, NOW))).not.toContain('approval-policy');

    // 审批决定时间在窗口外：窗口样本不足（且未回落）→ 不触发。
    const outside = quietBaseStore('approval-old');
    for (let i = 0; i < 6; i += 1) seedApproval(outside, `ap-old-${i}`, 'approved', NOW - (40 + i) * DAY);
    const oldMetrics = computeProductMetrics(outside, NOW);
    expect(oldMetrics.window.fallback).toBe(false);
    expect(suggestionIds(oldMetrics)).not.toContain('approval-policy');
  });

  test('false-completion：有效验证评审 ≥5 且未通过率 >0.2 才触发，带 create-task 动作', () => {
    const store = mkStore('false-completion');
    for (let i = 0; i < 5; i += 1) {
      seedAccepted(store, `fc-${i}`, {
        acceptedAt: NOW - (i + 1) * DAY,
        reviews: [{ passed: i >= 2, createdAt: NOW - (i + 1) * DAY + 1 }],
      });
    }
    const m = computeProductMetrics(store, NOW);
    expect(m.window.fallback).toBe(false);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(2 / 5, 6);
    const s = m.suggestions.find((x) => x.id === 'false-completion');
    expect(s).toBeTruthy();
    expect(s!.sampleSize).toBe(5);
    expect(s!.title).toContain('40%');
    expect(s!.action).toEqual({ kind: 'create-task', label: '转成任务理清验证未通过' });

    // 样本不足 5（4 次评审，50% 未通过）→ 不触发。
    const tooFew = mkStore('fc-too-few');
    seedAccepted(tooFew, 'fc-t1', {
      acceptedAt: NOW - DAY,
      reviews: [
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: false, createdAt: NOW - 2 * DAY },
        { passed: false, createdAt: NOW - 2 * DAY },
      ],
    });
    expect(suggestionIds(computeProductMetrics(tooFew, NOW))).not.toContain('false-completion');

    // 恰好 20% 未通过（1/5）不算 > 0.2 → 不触发。
    const atThreshold = mkStore('fc-threshold');
    seedAccepted(atThreshold, 'fc-t2', {
      acceptedAt: NOW - DAY,
      reviews: [
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: true, createdAt: NOW - 2 * DAY },
        { passed: false, createdAt: NOW - 2 * DAY },
      ],
    });
    const boundary = computeProductMetrics(atThreshold, NOW);
    expect(boundary.windowed.falseCompletionRate).toBeCloseTo(0.2, 6);
    expect(suggestionIds(boundary)).not.toContain('false-completion');

    // 窗口外评审不计入（未回落时）：窗口内 5 个已验收但 0 次评审 → 不触发。
    const outside = quietBaseStore('fc-outside');
    seedAccepted(outside, 'fc-old', {
      acceptedAt: NOW - 45 * DAY,
      reviews: [
        { passed: false, createdAt: NOW - 44 * DAY },
        { passed: false, createdAt: NOW - 44 * DAY },
      ],
    });
    const oldMetrics = computeProductMetrics(outside, NOW);
    expect(oldMetrics.window.fallback).toBe(false);
    expect(oldMetrics.windowed.falseCompletionRate).toBeNull();
    expect(suggestionIds(oldMetrics)).not.toContain('false-completion');
  });

  test('low-first-pass：有效已验收 ≥5 且一次通过率 <0.6 才触发，带 create-task 动作', () => {
    const store = mkStore('low-first-pass');
    for (let i = 0; i < 5; i += 1) seedAccepted(store, `lp-${i}`, { acceptedAt: NOW - (i + 1) * DAY, reworkCount: i < 3 ? 1 : 0 });
    const m = computeProductMetrics(store, NOW);
    expect(m.windowed.firstPassAcceptanceRate).toBeCloseTo(2 / 5, 6);
    const s = m.suggestions.find((x) => x.id === 'low-first-pass');
    expect(s).toBeTruthy();
    expect(s!.sampleSize).toBe(5);
    expect(s!.title).toContain('40%');
    expect(s!.action).toEqual({ kind: 'create-task', label: '转成任务收敛验收标准' });

    // 恰好 0.6（3/5 一次通过）不触发。
    const exact = mkStore('low-first-pass-exact');
    for (let i = 0; i < 5; i += 1) seedAccepted(exact, `lx-${i}`, { acceptedAt: NOW - (i + 1) * DAY, reworkCount: i < 2 ? 1 : 0 });
    const exactMetrics = computeProductMetrics(exact, NOW);
    expect(exactMetrics.windowed.firstPassAcceptanceRate).toBeCloseTo(0.6, 6);
    expect(suggestionIds(exactMetrics)).not.toContain('low-first-pass');

    // 有效样本不足 5（4 个已验收全部返工，回落仍是 4 个）→ 不触发。
    const few = mkStore('low-first-pass-few');
    for (let i = 0; i < 4; i += 1) seedAccepted(few, `lf-${i}`, { acceptedAt: NOW - (i + 1) * DAY, reworkCount: 1 });
    const fewMetrics = computeProductMetrics(few, NOW);
    expect(fewMetrics.window.fallback).toBe(true);
    expect(fewMetrics.windowed.acceptedTasks).toBe(4);
    expect(suggestionIds(fewMetrics)).not.toContain('low-first-pass');
  });
});

describe('系统侧无效验证记录不计入验证评审样本', () => {
  function invalidReview(): { title: string; content: string } {
    const record = buildVerificationRecord(
      { passed: false, summary: '验证子代理未调用 record_verification 提交结构化验证结论', findings: [] },
      { round: 1 }
    );
    return { title: '验收未通过 · 第 1 轮', content: formatVerificationContent(record) };
  }
  function realFailReview(): { title: string; content: string } {
    const record = buildVerificationRecord(
      {
        passed: false,
        summary: '发现 1 项未解决的重要问题',
        findings: [
          { severity: 'important', file: 'src/a.ts', line: 12, title: '空指针', evidence: '第 12 行未判空', disposition: 'open' },
        ],
      },
      { round: 1 }
    );
    return { title: '验收未通过 · 第 1 轮', content: formatVerificationContent(record) };
  }
  function passReview(): { title: string; content: string } {
    const record = buildVerificationRecord({ passed: true, summary: '验证通过', findings: [] }, { round: 1 });
    return { title: '验收通过 · 第 1 轮', content: formatVerificationContent(record) };
  }

  test('混入无效记录：quality 与 windowed 的未通过率都只算真实评审（1/2 而非 2/3）', () => {
    const store = mkStore('invalid-mixed');
    for (let i = 0; i < 4; i += 1) {
      seedAccepted(store, `mixed-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    }
    const pass = passReview();
    const fail = realFailReview();
    const invalid = invalidReview();
    seedAccepted(store, 'mixed-reviews', {
      acceptedAt: NOW - DAY,
      reviews: [
        { passed: true, createdAt: NOW - DAY + 1, ...pass },
        { passed: false, createdAt: NOW - DAY + 2, ...fail },
        { passed: false, createdAt: NOW - DAY + 3, ...invalid },
      ],
    });
    const m = computeProductMetrics(store, NOW);
    expect(m.window.fallback).toBe(false);
    expect(m.quality.reviewPassed).toBe(1);
    expect(m.quality.reviewFailed).toBe(1);
    expect(m.quality.falseCompletionRate).toBeCloseTo(1 / 2, 6);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(1 / 2, 6);
    expect(suggestionIds(m)).not.toContain('false-completion');
  });

  test('达到样本门槛时：无效记录不吃掉通过样本，也不推高未通过率触发 false-completion', () => {
    expect(PRODUCT_METRICS_MIN_REVIEW_SAMPLES).toBe(5);
    // 5 条真实通过 + 1 条无效记录 → 有效样本 5，未通过率 0，不触发建议。
    const store = mkStore('invalid-threshold');
    for (let i = 0; i < 4; i += 1) {
      seedAccepted(store, `th-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    }
    const pass = passReview();
    const invalid = invalidReview();
    const reviews = [];
    for (let i = 0; i < 5; i += 1) {
      reviews.push({ passed: true, createdAt: NOW - DAY + i, ...pass });
    }
    reviews.push({ passed: false, createdAt: NOW - DAY + 10, ...invalid });
    seedAccepted(store, 'th-reviews', { acceptedAt: NOW - DAY, reviews });
    const m = computeProductMetrics(store, NOW);
    expect(m.window.fallback).toBe(false);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(0, 6);
    expect(m.quality.reviewPassed).toBe(5);
    expect(m.quality.reviewFailed).toBe(0);
    expect(suggestionIds(m)).not.toContain('false-completion');

    // 4 条真实通过 + 2 条无效记录：有效样本只有 4（< 门槛）→ 不触发；
    // 若无效记录被当成未通过样本，则 6 样本 33% 会误触发建议。
    const sparse = mkStore('invalid-sparse');
    for (let i = 0; i < 4; i += 1) {
      seedAccepted(sparse, `sp-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    }
    const sparseReviews = [];
    for (let i = 0; i < 4; i += 1) {
      sparseReviews.push({ passed: true, createdAt: NOW - DAY + i, ...pass });
    }
    sparseReviews.push({ passed: false, createdAt: NOW - DAY + 10, ...invalid });
    sparseReviews.push({ passed: false, createdAt: NOW - DAY + 11, ...invalid });
    seedAccepted(sparse, 'sp-reviews', { acceptedAt: NOW - DAY, reviews: sparseReviews });
    const sm = computeProductMetrics(sparse, NOW);
    expect(sm.windowed.falseCompletionRate).toBeCloseTo(0, 6);
    expect(sm.quality.reviewPassed).toBe(4);
    expect(sm.quality.reviewFailed).toBe(0);
    expect(suggestionIds(sm)).not.toContain('false-completion');

    // 3 通过 + 2 真实未通过 + 1 无效：有效样本 5、40% → 触发，sampleSize 不含无效记录。
    const trig = mkStore('invalid-trigger');
    for (let i = 0; i < 4; i += 1) {
      seedAccepted(trig, `tg-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    }
    const fail = realFailReview();
    seedAccepted(trig, 'tg-reviews', {
      acceptedAt: NOW - DAY,
      reviews: [
        { passed: true, createdAt: NOW - DAY + 1, ...pass },
        { passed: true, createdAt: NOW - DAY + 2, ...pass },
        { passed: true, createdAt: NOW - DAY + 3, ...pass },
        { passed: false, createdAt: NOW - DAY + 4, ...fail },
        { passed: false, createdAt: NOW - DAY + 5, ...fail },
        { passed: false, createdAt: NOW - DAY + 6, ...invalid },
      ],
    });
    const tm = computeProductMetrics(trig, NOW);
    expect(tm.windowed.falseCompletionRate).toBeCloseTo(2 / 5, 6);
    const s = tm.suggestions.find((x) => x.id === 'false-completion');
    expect(s).toBeTruthy();
    expect(s!.sampleSize).toBe(5);
    expect(s!.title).toContain('40%');
  });

  test('旧格式未通过评审（无结构化块）仍算作未通过样本', () => {
    const store = mkStore('legacy-review');
    for (let i = 0; i < 4; i += 1) {
      seedAccepted(store, `lg-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    }
    seedAccepted(store, 'lg-reviews', {
      acceptedAt: NOW - DAY,
      reviews: [
        { passed: true, createdAt: NOW - DAY + 1 },
        {
          passed: false,
          createdAt: NOW - DAY + 2,
          title: '验证中 · 验收未通过',
          content: '验证中：未通过，发现 1 个问题（旧格式，无结构化块）',
        },
      ],
    });
    const m = computeProductMetrics(store, NOW);
    expect(m.window.fallback).toBe(false);
    expect(m.quality.reviewPassed).toBe(1);
    expect(m.quality.reviewFailed).toBe(1);
    expect(m.windowed.falseCompletionRate).toBeCloseTo(1 / 2, 6);
  });
});

describe('死规则回归与建议结构', () => {
  test('未使用自定义 agent、自定义看板、plan_edited 事件不再产生任何建议', () => {
    const store = quietBaseStore('dead-rules');
    store.insertAgent({
      id: 'agent-custom-unused',
      name: '旧角色',
      description: '',
      icon: '◆',
      color: '#888888',
      systemPrompt: '',
      modelConfigId: null,
      modelId: null,
      enabled: true,
      mcpServerIds: [],
      builtin: false,
      roleKey: null,
      origin: 'user',
      sourceTaskId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const defaultBoard = store.listBoardRows().find((b) => b.isDefault) ?? store.listBoardRows()[0];
    const customBoard: Board = {
      ...defaultBoard,
      id: 'board-custom',
      name: '自定义看板',
      builtin: false,
      isDefault: false,
      agentIds: [],
      coordinatorAgentId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    store.insertBoard(customBoard);
    store.insertSession(taskRow(store, 'custom-board-task', { boardId: 'board-custom' }));
    store.upsertTaskPlan({
      taskId: 'custom-board-task',
      summary: '计划',
      status: 'completed',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 1,
      version: 1,
      approvedAt: NOW - DAY,
      acceptedAt: NOW - DAY,
      reworkCount: 0,
      autoReworkCount: 0,
      feedback: null,
      degraded: false,
      schedulingVersion: 2,
      createdAt: NOW - 2 * DAY,
      updatedAt: NOW - DAY,
    });
    store.insertTaskEvent({
      id: 'plan-edited-ev',
      taskId: 'custom-board-task',
      type: 'plan_edited',
      phase: 'system',
      actorKind: 'user',
      actorName: '你',
      title: '',
      detail: '',
      status: 'info',
      parentId: null,
      runId: null,
      startedAt: NOW - DAY,
      endedAt: null,
      artifactId: null,
      payload: {},
    });

    const m = computeProductMetrics(store, NOW);
    // 全量字段仍如实记录这些使用情况。
    expect(m.adoption.agentsCustom).toBeGreaterThanOrEqual(1);
    expect(m.adoption.boardsCustom).toBeGreaterThanOrEqual(1);
    expect(m.adoption.tasksWithPlanEdits).toBeGreaterThanOrEqual(1);
    // 但不再产生任何建议（三条死规则已删除）。
    expect(m.suggestions).toEqual([]);
    const ids = suggestionIds(m);
    expect(ids).not.toContain('unused-agents');
    expect(ids).not.toContain('advanced-config');
    expect(ids).not.toContain('plan-edits');
  });

  test('no-data：全量 0 任务时给出无动作提示，有任务后消失', () => {
    const empty = mkStore('no-data');
    const m = computeProductMetrics(empty, NOW);
    expect(m.suggestions.map((s) => s.id)).toEqual(['no-data']);
    expect(m.suggestions[0].sampleSize).toBe(0);
    expect(m.suggestions[0].action).toBeUndefined();
    expect(m.window.fallback).toBe(true);
    expect(m.windowed.acceptedTasks).toBe(0);
    expect(m.windowed.firstPassAcceptanceRate).toBeNull();
    empty.insertSession(taskRow(empty, 'only-open', { taskStatus: 'in_progress' }));
    expect(suggestionIds(computeProductMetrics(empty, NOW))).not.toContain('no-data');
  });

  test('所有活动建议都带稳定 id、sampleSize，且有可执行 action（no-data 除外）', () => {
    const store = mkStore('all-rules');
    for (let i = 0; i < 5; i += 1) {
      seedAccepted(store, `all-${i}`, {
        acceptedAt: NOW - (i + 1) * DAY,
        reworkCount: i < 3 ? 1 : 0,
        reviews: [{ passed: i >= 2, createdAt: NOW - (i + 1) * DAY + 1 }],
      });
      seedApproval(store, `all-ap-${i}`, 'approved', NOW - (i + 1) * DAY);
    }
    const m = computeProductMetrics(store, NOW);
    expect(m.suggestions.map((s) => s.id).sort()).toEqual(['approval-policy', 'false-completion', 'low-first-pass']);
    for (const s of m.suggestions) {
      expect(typeof s.id).toBe('string');
      expect(s.id).not.toMatch(/\d{4,}/);
      expect(s.title.length).toBeGreaterThan(0);
      expect(s.detail.length).toBeGreaterThan(0);
      expect(typeof s.sampleSize).toBe('number');
      expect(s.sampleSize).toBeGreaterThan(0);
      expect(s.action).toBeTruthy();
      expect(s.action!.label.length).toBeGreaterThan(0);
      if (s.action!.kind === 'jump') {
        expect(s.action!.section).toBe('workstyle');
        expect(s.action!.anchor).toBe('asst-policy');
      } else {
        expect(s.action!.kind).toBe('create-task');
      }
    }
    // 同一状态重复计算结果稳定（id 不随数字变化）。
    expect(suggestionIds(computeProductMetrics(store, NOW))).toEqual(suggestionIds(m));
  });
});

describe('忽略与恢复', () => {
  test('dismiss → 消失并进 dismissedSuggestions → 到期自动恢复 → restore 立即恢复', () => {
    const store = mkStore('dismiss');
    for (let i = 0; i < 5; i += 1) seedAccepted(store, `dm-acc-${i}`, { acceptedAt: NOW - (i + 1) * DAY });
    for (let i = 0; i < 5; i += 1) seedApproval(store, `dm-ap-${i}`, 'approved', NOW - (i + 1) * DAY);
    const before = computeProductMetrics(store, NOW);
    const s = before.suggestions.find((x) => x.id === 'approval-policy');
    expect(s).toBeTruthy();

    const until = NOW + 10 * DAY;
    store.dismissMetricSuggestion('approval-policy', s!.title, until, NOW);
    expect(store.listMetricSuggestionDismissals(NOW).map((d) => d.id)).toEqual(['approval-policy']);

    const during = computeProductMetrics(store, NOW + DAY);
    expect(suggestionIds(during)).not.toContain('approval-policy');
    expect(during.dismissedSuggestions).toEqual([{ id: 'approval-policy', title: s!.title, dismissedUntil: until }]);

    // 到期自动恢复（无需清理行）。
    const expired = computeProductMetrics(store, until + 1);
    expect(suggestionIds(expired)).toContain('approval-policy');
    expect(expired.dismissedSuggestions).toEqual([]);
    expect(store.listMetricSuggestionDismissals(until).length).toBe(0);

    // restore 立即恢复。
    store.dismissMetricSuggestion('approval-policy', s!.title, NOW + 20 * DAY, NOW);
    expect(suggestionIds(computeProductMetrics(store, NOW + DAY))).not.toContain('approval-policy');
    store.restoreMetricSuggestion('approval-policy');
    const restored = computeProductMetrics(store, NOW + DAY);
    expect(suggestionIds(restored)).toContain('approval-policy');
    expect(restored.dismissedSuggestions).toEqual([]);
    expect(() => store.restoreMetricSuggestion('no-such-id')).not.toThrow();

    // upsert：同一 id 再次忽略会覆盖标题与到期时间，不产生重复行。
    store.dismissMetricSuggestion('approval-policy', '旧标题', NOW + 100 * DAY, NOW);
    store.dismissMetricSuggestion('approval-policy', '新标题', NOW + 5 * DAY, NOW);
    expect(store.listMetricSuggestionDismissals(NOW)).toEqual([
      { id: 'approval-policy', title: '新标题', dismissedUntil: NOW + 5 * DAY },
    ]);
  });

  test('normalizeDismissDays：默认 30 天并 clamp 到 1..365', () => {
    expect(normalizeDismissDays(undefined)).toBe(PRODUCT_METRICS_DISMISS_DAYS);
    expect(normalizeDismissDays(null)).toBe(30);
    expect(normalizeDismissDays('')).toBe(30);
    expect(normalizeDismissDays('abc')).toBe(30);
    expect(normalizeDismissDays(0)).toBe(1);
    expect(normalizeDismissDays(-5)).toBe(1);
    expect(normalizeDismissDays(7)).toBe(7);
    expect(normalizeDismissDays(12.9)).toBe(12);
    expect(normalizeDismissDays(9999)).toBe(PRODUCT_METRICS_MAX_DISMISS_DAYS);
  });

  test('pickMetricsWindowWorkspace：无已验收任务时返回 null', () => {
    const store = mkStore('no-workspace');
    expect(pickMetricsWindowWorkspace(store, NOW)).toBeNull();
  });
});

describe('度量建议路由（HTTP）', () => {
  let srv: RunningWebServer;
  let routeDir = '';
  let wsId = '';
  const createdCalls: any[] = [];

  async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(`${srv.url}/api${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  beforeAll(async () => {
    routeDir = fs.mkdtempSync(path.join(tmpRoot, 'routes-'));
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(routeDir, 'default-workspace-root');
    srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(routeDir, 'data'), apiOnly: true });
    const repoDir = path.join(routeDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# metrics routes\n', 'utf8');
    const w = await api('POST', '/workspaces', { path: repoDir, name: '度量路由工作区' });
    expect(w.status).toBe(201);
    wsId = w.data.workspace.id;
    // 窗口内 5 个已验收任务：3 个返工 → 只触发 low-first-pass。
    const t = Date.now();
    for (let i = 0; i < 5; i += 1) {
      seedAccepted(srv.store, `route-acc-${i}`, {
        acceptedAt: t - (i + 1) * DAY,
        workspaceId: wsId,
        reworkCount: i < 3 ? 1 : 0,
      });
    }
    // 真实 createTask(autoFlow:true) 会启动编排器调用模型；这里仅捕获参数并返回桩任务。
    srv.runner.createTask = (async (body: any) => {
      createdCalls.push(body);
      return {
        task: { id: 'mock-task-1', title: body.title, workspaceId: body.workspaceId, autoFlow: body.autoFlow },
        runId: null,
      };
    }) as any;
  });

  afterAll(async () => {
    try {
      await srv.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(routeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
    if (process.env.STARUP_DEFAULT_WORKSPACE_ROOT && process.env.STARUP_DEFAULT_WORKSPACE_ROOT.startsWith(routeDir)) {
      delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    }
  });

  test('GET /api/metrics 返回窗口、忽略列表与带动作的建议', async () => {
    const res = await api('GET', '/metrics');
    expect(res.status).toBe(200);
    expect(res.data.window).toEqual(expect.objectContaining({ days: 30, fallback: false, acceptedTasks: 5 }));
    expect(typeof res.data.window.since).toBe('number');
    expect(res.data.window.label).toContain('近 30 天');
    expect(res.data.windowed).toEqual(expect.objectContaining({ acceptedTasks: 5 }));
    expect(res.data.windowed.firstPassAcceptanceRate).toBeCloseTo(0.4, 6);
    expect(res.data.previousWindow).toEqual({
      acceptedTasks: 0,
      firstPassAcceptanceRate: null,
      falseCompletionRate: null,
      reworkRate: null,
      avgHumanInterventionsPerTask: null,
    });
    expect(res.data.dismissedSuggestions).toEqual([]);
    const s = res.data.suggestions.find((x: any) => x.id === 'low-first-pass');
    expect(s).toBeTruthy();
    expect(s.sampleSize).toBe(5);
    expect(s.action).toEqual({ kind: 'create-task', label: '转成任务收敛验收标准' });
  });

  test('POST/DELETE dismiss：忽略后消失并进 dismissedSuggestions，恢复后回来；404 与幂等', async () => {
    const cached = await api('GET', '/metrics');
    expect(cached.data.suggestions.map((x: any) => x.id)).toContain('low-first-pass');

    const before = Date.now();
    const res = await api('POST', '/metrics/suggestions/low-first-pass/dismiss', { days: 10 });
    expect(res.status).toBe(200);
    expect(res.data.id).toBe('low-first-pass');
    expect(res.data.dismissedUntil).toBeGreaterThanOrEqual(before + 10 * DAY - 2000);
    expect(res.data.dismissedUntil).toBeLessThanOrEqual(Date.now() + 10 * DAY + 2000);

    // 写库已让 /api/metrics 只读缓存失效，无需额外失效动作。
    const after = await api('GET', '/metrics');
    expect(after.status).toBe(200);
    expect(after.data.suggestions.map((x: any) => x.id)).not.toContain('low-first-pass');
    expect(after.data.dismissedSuggestions).toEqual([
      { id: 'low-first-pass', title: '一次通过率仅 40%', dismissedUntil: res.data.dismissedUntil },
    ]);

    const again = await api('POST', '/metrics/suggestions/low-first-pass/dismiss', {});
    expect(again.status).toBe(404);
    const unknown = await api('POST', '/metrics/suggestions/no-such/dismiss', { days: 1 });
    expect(unknown.status).toBe(404);

    const restored = await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');
    expect(restored.status).toBe(200);
    expect(restored.data).toEqual({ ok: true });
    const shownAgain = await api('GET', '/metrics');
    expect(shownAgain.data.suggestions.map((x: any) => x.id)).toContain('low-first-pass');
    expect(shownAgain.data.dismissedSuggestions).toEqual([]);
    const idempotent = await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');
    expect(idempotent.status).toBe(200);
    expect(idempotent.data).toEqual({ ok: true });
  });

  test('POST dismiss 的 days 缺省 30、clamp 1..365', async () => {
    const t0 = Date.now();
    const def = await api('POST', '/metrics/suggestions/low-first-pass/dismiss', {});
    expect(def.status).toBe(200);
    expect(def.data.dismissedUntil).toBeGreaterThanOrEqual(t0 + 30 * DAY - 2000);
    expect(def.data.dismissedUntil).toBeLessThanOrEqual(Date.now() + 30 * DAY + 2000);
    await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');

    const min = await api('POST', '/metrics/suggestions/low-first-pass/dismiss', { days: 0 });
    expect(min.status).toBe(200);
    expect(min.data.dismissedUntil).toBeLessThanOrEqual(Date.now() + 1 * DAY + 2000);
    expect(min.data.dismissedUntil).toBeGreaterThanOrEqual(Date.now() + 1 * DAY - 5000);
    await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');

    const max = await api('POST', '/metrics/suggestions/low-first-pass/dismiss', { days: 9999 });
    expect(max.status).toBe(200);
    expect(max.data.dismissedUntil).toBeGreaterThanOrEqual(t0 + 365 * DAY - 2000);
    expect(max.data.dismissedUntil).toBeLessThanOrEqual(Date.now() + 365 * DAY + 2000);
    await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');
  });

  test('POST /task：按窗口工作区创建任务并返回 {task}；不存在或已忽略 → 404', async () => {
    createdCalls.length = 0;
    const res = await api('POST', '/metrics/suggestions/low-first-pass/task', {});
    expect(res.status).toBe(201);
    expect(res.data.task).toEqual(
      expect.objectContaining({ id: 'mock-task-1', title: '复杂度评审：一次通过率仅 40%' })
    );
    expect(createdCalls.length).toBe(1);
    const call = createdCalls[0];
    expect(call.title).toBe('复杂度评审：一次通过率仅 40%');
    expect(call.workspaceId).toBe(wsId);
    expect(call.autoFlow).toBe(true);
    expect(call.description).toContain('一次通过率仅 40%');
    expect(call.description).toContain('样本量：5');
    expect(call.description).toContain('验收标准');

    createdCalls.length = 0;
    const explicit = await api('POST', '/metrics/suggestions/low-first-pass/task', { workspaceId: 'ws-explicit' });
    expect(explicit.status).toBe(201);
    expect(createdCalls[0].workspaceId).toBe('ws-explicit');

    const missing = await api('POST', '/metrics/suggestions/no-such/task', {});
    expect(missing.status).toBe(404);

    await api('POST', '/metrics/suggestions/low-first-pass/dismiss', { days: 5 });
    const dismissed = await api('POST', '/metrics/suggestions/low-first-pass/task', {});
    expect(dismissed.status).toBe(404);
    await api('DELETE', '/metrics/suggestions/low-first-pass/dismiss');
  });

  test('POST /task：没有任何可用工作区时返回 400', async () => {
    const emptyDir = fs.mkdtempSync(path.join(tmpRoot, 'routes-empty-'));
    const emptySrv = await startWebServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(emptyDir, 'data'),
      apiOnly: true,
    });
    try {
      const res = await fetch(`${emptySrv.url}/api/metrics/suggestions/no-data/task`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data: any = await res.json();
      expect(res.status).toBe(400);
      expect(String(data?.error || '')).toContain('工作区');
    } finally {
      try {
        await emptySrv.close();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* ignore */
      }
    }
  });

});






