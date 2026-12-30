/**
 * AI 自我迭代（Evolution）底座测试。
 * 覆盖：习惯档案 CRUD 与 candidate→active、提示词块装配与截断、历史 promptAdditions 迁移、
 * 从真实任务/评审/验收/指令信号推导候选、指标/趋势/overview 契约与 API 冒烟。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import {
  EVOLUTION_SETTING_AUTO_LEARN,
  EVOLUTION_SETTING_PROMPT_ADDITIONS,
  PROFILE_PROMPT_MAX_CHARS,
  acceptEvolutionPreference,
  buildEvolutionOverview,
  buildEvolutionTaskSamples,
  buildProfilePromptBlock,
  computeEvolutionMetrics,
  createEvolutionPreference,
  deleteEvolutionPreference,
  derivePreferenceCandidates,
  dismissEvolutionPreference,
  getEvolutionPromptAdditions,
  isAutoLearnEnabled,
  learnEvolutionPreferences,
  setAutoLearn,
  updateEvolutionPreference,
  type EvolutionTaskSample,
} from '../evolution';
import type { EvolutionVersionRow } from '../types';

jest.setTimeout(60000);

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const tmpDirs: string[] = [];
const ORIGINAL_DEFAULT_WORKSPACE_ROOT = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;

function tmpStore(): WebStore {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-evo-'));
  tmpDirs.push(root);
  return new WebStore(path.join(root, 'data'));
}

afterAll(() => {
  if (ORIGINAL_DEFAULT_WORKSPACE_ROOT === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = ORIGINAL_DEFAULT_WORKSPACE_ROOT;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 忽略清理失败 */
    }
  }
});

interface SeedOpts {
  at: number;
  outcome?: 'accepted' | 'failed' | 'open';
  title?: string;
  reworks?: string[];
  reviewFailures?: string[];
  comments?: string[];
  instructions?: string[];
  cost?: number;
  tokens?: number;
  pauseKind?: string;
  error?: string;
  planFailed?: boolean;
  isolation?: boolean;
  compactionSummary?: string;
}

/** 直接向 Store 写入一个仿真任务：会话、计划、运行、事件、用量、评审意见与补充指令。 */
function seedTask(store: WebStore, id: string, o: SeedOpts): void {
  const createdAt = o.at - 3 * HOUR;
  const startedAt = o.at - 2 * HOUR;
  const outcome = o.outcome ?? 'accepted';
  const taskStatus = outcome === 'accepted' ? 'done' : outcome === 'failed' ? 'failed' : 'executing';
  store.createTask(
    {
      id,
      kind: 'task',
      title: o.title ?? `任务 ${id}`,
      description: `描述 ${id}`,
      workspaceId: 'ws-test',
      workspacePath: '/tmp/project',
      cwd: '/tmp/project',
      agentId: 'agent-test',
      agentName: 'Tester',
      agentIcon: '',
      agentColor: '#888888',
      isolation: o.isolation ?? true,
      gitMode: 'worktree',
      branch: null,
      baseBranch: null,
      worktreeId: null,
      modelConfigId: null,
      modelId: null,
      taskStatus,
      taskOrder: 0,
      statusChangedAt: o.at,
      boardId: null,
      autoFlow: false,
      parentTaskId: null,
      planStepId: null,
      budgetMaxCostUsd: 0,
      budgetMaxTokens: 0,
      budgetMaxWallMinutes: 0,
      archivedAt: null,
      createdAt,
      updatedAt: o.at,
      lastMessageAt: o.at,
    } as any,
    createdAt
  );

  if (outcome === 'open') {
    store.upsertTaskPlan({
      taskId: id,
      summary: '',
      status: 'executing',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 1,
      version: 1,
      approvedAt: startedAt,
      acceptedAt: null,
      reworkCount: 0,
      createdAt,
      updatedAt: o.at,
    });
    return;
  }

  const reworks = o.reworks ?? [];
  for (let i = 0; i < reworks.length; i++) {
    store.insertTaskEvent({
      id: randomUUID(),
      taskId: id,
      type: 'rework_requested',
      phase: 'feedback',
      actorKind: 'user',
      actorName: '用户',
      title: '要求返工',
      detail: reworks[i],
      status: 'info',
      parentId: null,
      runId: null,
      startedAt: createdAt + 10 * 60_000 * (i + 1),
      endedAt: null,
      artifactId: null,
      payload: {},
    });
  }
  for (let i = 0; i < (o.reviewFailures ?? []).length; i++) {
    store.insertTaskEvent({
      id: randomUUID(),
      taskId: id,
      type: 'review_submitted',
      phase: 'verify',
      actorKind: 'agent',
      actorName: '评审',
      title: '验收未通过',
      detail: o.reviewFailures![i],
      status: 'failed',
      parentId: null,
      runId: null,
      startedAt: o.at - 15 * 60_000 - i * 60_000,
      endedAt: null,
      artifactId: null,
      payload: {},
    });
  }
  for (let i = 0; i < (o.instructions ?? []).length; i++) {
    store.insertInstruction({
      id: randomUUID(),
      taskId: id,
      content: o.instructions![i],
      status: 'applied',
      createdAt: createdAt + 5 * 60_000 + i * 60_000,
      appliedAt: createdAt + 6 * 60_000 + i * 60_000,
    });
  }
  for (let i = 0; i < (o.comments ?? []).length; i++) {
    store.insertReviewComment({
      id: randomUUID(),
      taskId: id,
      filePath: 'src/app.ts',
      lineNo: 12 + i,
      side: 'new',
      lineText: 'const x = 1;',
      body: o.comments![i],
      status: 'open',
      createdAt: o.at - 40 * 60_000 - i * 60_000,
      sentAt: null,
    });
  }
  if (o.compactionSummary) {
    store.insertCompaction({
      id: randomUUID(),
      sessionId: `session-${id}`,
      cutoffPosition: 10,
      summaryTokens: 300,
      savedTokens: 1200,
      model: 'test-model',
      summary: o.compactionSummary,
      createdAt: o.at - 90 * 60_000,
    } as any);
  }

  if (outcome === 'accepted') {
    store.upsertTaskPlan({
      taskId: id,
      summary: '',
      status: 'completed',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: reworks.length + 1,
      version: reworks.length + 1,
      approvedAt: startedAt,
      acceptedAt: o.at,
      reworkCount: reworks.length,
      createdAt,
      updatedAt: o.at,
    });
  } else {
    store.upsertTaskPlan({
      taskId: id,
      summary: '',
      status: 'paused',
      pauseReason: o.error ?? '执行失败',
      pauseKind: (o.pauseKind ?? (o.planFailed ? 'plan_failed' : 'step_failed')) as any,
      error: o.error ?? '执行失败',
      runCount: 1,
      version: 1,
      approvedAt: startedAt,
      acceptedAt: null,
      reworkCount: 0,
      createdAt,
      updatedAt: o.at,
    });
    store.insertTaskRun({
      id: randomUUID(),
      taskId: id,
      stepId: null,
      stageId: 'stage-1',
      agentId: 'agent-test',
      kind: o.planFailed ? 'plan' : 'step',
      status: 'failed',
      sessionId: null,
      error: o.error ?? '执行失败',
      summary: null,
      startedAt,
      finishedAt: o.at,
    });
  }

  store.insertUsage({
    id: randomUUID(),
    sessionId: `session-${id}`,
    runId: null,
    taskId: id,
    agentId: 'agent-test',
    configId: null,
    provider: 'test',
    model: 'test-model',
    protocol: 'openai',
    promptTokens: Math.round((o.tokens ?? 1000) / 2),
    completionTokens: Math.round((o.tokens ?? 1000) / 2),
    totalTokens: o.tokens ?? 1000,
    cachedTokens: 0,
    reasoningTokens: 0,
    costUsd: o.cost ?? 0.1,
    source: 'task',
    createdAt: o.at,
  });
}

// ---------------------------------------------------------------- A. 习惯档案

describe('习惯档案 CRUD 与候选采纳', () => {
  test('手工新增直接 active，可编辑、归档、删除；输入校验生效', () => {
    const store = tmpStore();
    const pref = createEvolutionPreference(
      store,
      { title: '  回执用中文  ', instruction: '  所有回执与汇报使用简体中文，结论先行。 ', category: 'communication' },
      { now: NOW }
    );
    expect(pref.status).toBe('active');
    expect(pref.source).toBe('user');
    expect(pref.title).toBe('回执用中文');
    expect(pref.instruction).toContain('简体中文');
    expect(pref.category).toBe('communication');

    const edited = updateEvolutionPreference(store, pref.id, { title: '回执使用中文', instruction: '回执与汇报统一使用简体中文。', status: 'archived' }, { now: NOW + 1000 });
    expect(edited.title).toBe('回执使用中文');
    expect(edited.status).toBe('archived');

    const reactivated = updateEvolutionPreference(store, pref.id, { status: 'active' }, { now: NOW + 2000 });
    expect(reactivated.status).toBe('active');

    expect(() => createEvolutionPreference(store, { title: '', instruction: 'x' })).toThrow();
    expect(() => createEvolutionPreference(store, { title: 't', instruction: '' })).toThrow();
    expect(() => createEvolutionPreference(store, { title: 't', instruction: '长'.repeat(501) })).toThrow();
    expect(() => updateEvolutionPreference(store, 'not-exist', { title: 'x' })).toThrow();

    const del = deleteEvolutionPreference(store, pref.id);
    expect(del).toEqual({ ok: true, id: pref.id });
    expect(store.getEvolutionPreference(pref.id)).toBeNull();
    expect(buildProfilePromptBlock(store)).toBe('');
  });

  test('候选只能通过 accept 激活，可忽略归档且不再被同一模式重复生成', () => {
    const store = tmpStore();
    const cand = createEvolutionPreference(
      store,
      {
        title: '交付前必须写变更说明',
        instruction: '每次交付都在回执中写明改动文件与验证方式。',
        category: 'workflow',
        source: 'learned',
        evidence: { count: 2, summary: '2 个任务被要求补充变更说明', patternKey: 'manual-test-pattern' },
      },
      { now: NOW }
    );
    expect(cand.status).toBe('candidate');
    expect(cand.evidence.count).toBe(2);

    // 不允许绕过 accept 直接把候选改成 active
    expect(() => updateEvolutionPreference(store, cand.id, { status: 'active' })).toThrow();

    const accepted = acceptEvolutionPreference(store, cand.id, { now: NOW + 5000 });
    expect(accepted.status).toBe('active');
    expect(accepted.acceptedAt).toBe(NOW + 5000);
    expect(buildProfilePromptBlock(store, { now: NOW + 5000 })).toContain('每次交付都在回执中写明改动文件与验证方式');

    const cand2 = createEvolutionPreference(
      store,
      { title: '忽略我', instruction: '这是一条将被忽略的候选。', category: 'general', source: 'learned', evidence: { count: 2, summary: 'x', patternKey: 'ignore-me' } },
      { now: NOW }
    );
    const dismissed = dismissEvolutionPreference(store, cand2.id, { now: NOW + 6000 });
    expect(dismissed.status).toBe('archived');
    // 「忽略」只是归档，不会物理删除；归档后可按需重新启用
    const ignoredUser = dismissEvolutionPreference(store, accepted.id, { now: NOW + 7000 });
    expect(ignoredUser.status).toBe('archived');
    expect(store.getEvolutionPreference(accepted.id)).not.toBeNull();
  });
});

describe('buildProfilePromptBlock', () => {
  test('空档案返回空串；只包含 active 偏好，不含候选/归档，带来源标注', () => {
    const store = tmpStore();
    expect(buildProfilePromptBlock(store)).toBe('');
    createEvolutionPreference(store, { title: '活跃习惯', instruction: 'ACTIVE-RULE-请始终使用中文回执。', category: 'communication' }, { now: NOW });
    createEvolutionPreference(store, { title: '候选习惯', instruction: 'CANDIDATE-RULE-不应出现。', category: 'workflow', source: 'learned', evidence: { count: 2, summary: 's' } }, { now: NOW });
    const archived = createEvolutionPreference(store, { title: '归档习惯', instruction: 'ARCHIVED-RULE-不应出现。', category: 'workflow' }, { now: NOW });
    updateEvolutionPreference(store, archived.id, { status: 'archived' }, { now: NOW });

    const block = buildProfilePromptBlock(store, { now: NOW });
    expect(block).toContain('ACTIVE-RULE-请始终使用中文回执。');
    expect(block).toContain('活跃习惯');
    expect(block).toContain('来源：你亲自设定');
    expect(block).not.toContain('CANDIDATE-RULE');
    expect(block).not.toContain('ARCHIVED-RULE');
    expect(block.length).toBeLessThanOrEqual(PROFILE_PROMPT_MAX_CHARS);
  });

  test('超出上限时截断且总长度不超过 4000 字符', () => {
    const store = tmpStore();
    for (let i = 0; i < 18; i++) {
      createEvolutionPreference(
        store,
        { title: `习惯${i}`, instruction: `[${i}]` + '请严格检查每个交付步骤并说明验证证据。'.repeat(14).slice(0, 440), category: 'verification' },
        { now: NOW }
      );
    }
    const block = buildProfilePromptBlock(store, { now: NOW });
    expect(block.length).toBeLessThanOrEqual(PROFILE_PROMPT_MAX_CHARS);
    // 最新创建的习惯优先注入，直到达到上限
    expect(block).toContain('习惯17');
    expect(block).not.toContain('习惯0：');
    expect(block).toContain('已达注入上限');
  });

  test('提示词补充来自 setting evolution.prompt_additions，章节标题不带版本号', () => {
    const store = tmpStore();
    expect(buildProfilePromptBlock(store)).toBe('');
    store.setSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS, JSON.stringify(['EXTRA-RULE-回复先给结论']));
    const block = buildProfilePromptBlock(store, { now: NOW });
    expect(block).toContain('EXTRA-RULE-回复先给结论');
    expect(block).toContain('补充提示词');
    expect(block).not.toContain('harness v');
    expect(block.length).toBeLessThanOrEqual(PROFILE_PROMPT_MAX_CHARS);
  });

  test('旧数据：版本快照里的 promptAdditions 首次读取时固化到 setting，之后不再读版本表', () => {
    const store = tmpStore();
    const legacy: EvolutionVersionRow = {
      id: 'ver-legacy',
      version: 3,
      created_at: NOW - DAY,
      note: '旧版本',
      proposal_id: null,
      parent_version_id: null,
      kind: 'apply',
      snapshot: JSON.stringify({ promptAdditions: ['LEGACY-RULE-先写测试再改代码'], settings: {}, preferenceIds: [], preferenceStates: {} }),
      prev_snapshot: null,
      status: 'active',
      trial: 0,
      baseline: null,
      rolled_back_at: null,
    };
    store.insertEvolutionVersion(legacy);
    expect(store.getSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS)).toBeNull();

    const block = buildProfilePromptBlock(store, { now: NOW });
    expect(block).toContain('LEGACY-RULE-先写测试再改代码');
    expect(block).not.toContain('harness v');
    expect(JSON.parse(store.getSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS)!)).toEqual(['LEGACY-RULE-先写测试再改代码']);

    // 固化后不再读版本表：旧版本状态变化、快照清空都不影响结果
    store.updateEvolutionVersion('ver-legacy', { status: 'superseded', snapshot: JSON.stringify({ promptAdditions: [] }) });
    expect(getEvolutionPromptAdditions(store)).toEqual(['LEGACY-RULE-先写测试再改代码']);
    expect(buildProfilePromptBlock(store, { now: NOW + 1000 })).toContain('LEGACY-RULE-先写测试再改代码');
  });

  test('setting 已存在时优先级高于版本快照', () => {
    const store = tmpStore();
    store.setSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS, JSON.stringify(['SETTING-RULE-以设置项为准']));
    store.insertEvolutionVersion({
      id: 'ver-legacy-2',
      version: 1,
      created_at: NOW - DAY,
      note: '旧版本',
      proposal_id: null,
      parent_version_id: null,
      kind: 'apply',
      snapshot: JSON.stringify({ promptAdditions: ['SNAPSHOT-RULE-不应出现'], settings: {}, preferenceIds: [], preferenceStates: {} }),
      prev_snapshot: null,
      status: 'active',
      trial: 0,
      baseline: null,
      rolled_back_at: null,
    });
    const block = buildProfilePromptBlock(store, { now: NOW });
    expect(block).toContain('SETTING-RULE-以设置项为准');
    expect(block).not.toContain('SNAPSHOT-RULE');
  });
});

// ---------------------------------------------------------------- 候选推导

describe('从真实信号推导候选偏好', () => {
  test('证据不足不生成候选', () => {
    const store = tmpStore();
    seedTask(store, 't1', { at: NOW - DAY, reviewFailures: ['未运行测试，缺少验证'] });
    expect(derivePreferenceCandidates(buildEvolutionTaskSamples(store), NOW)).toEqual([]);
    const res = learnEvolutionPreferences(store, { now: NOW });
    expect(res.created).toEqual([]);
    expect(buildEvolutionOverview(store, { now: NOW, skipAutoLearn: true }).preferences).toEqual([]);
  });

  test('多次因未验证/范围蔓延/验收遗漏被退回时生成带计数与示例任务的候选', () => {
    const store = tmpStore();
    seedTask(store, 'v1', { at: NOW - 3 * DAY, reworks: ['未运行测试，缺少验证'], reviewFailures: ['没有实际执行验证，测试未通过'] });
    seedTask(store, 'v2', { at: NOW - 2 * DAY, comments: ['请补充测试运行结果，缺少验证证据'], reviewFailures: ['缺少实际验证'] });
    seedTask(store, 'v3', { at: NOW - DAY, reworks: ['交付前没有运行 npm test，未验证'] });

    seedTask(store, 's1', { at: NOW - 4 * DAY, reworks: ['改动超出范围，夹带了无关重构'] });
    seedTask(store, 's2', { at: NOW - 2 * DAY, reviewFailures: ['范围蔓延，包含了与任务无关的改动'] });

    seedTask(store, 'c1', { at: NOW - 3 * DAY, reviewFailures: ['不满足验收标准，遗漏需求'], instructions: ['请逐条自查验收项'] });
    seedTask(store, 'c2', { at: NOW - DAY, reworks: ['验收标准未核对，再次返工后才通过'] });

    seedTask(store, 'r1', { at: NOW - 3 * DAY, instructions: ['涉及删除数据，请先说明风险并给出回滚方案'] });
    seedTask(store, 'r2', { at: NOW - DAY, instructions: ['改生产环境前先确认回滚方式和备份'] });

    seedTask(store, 'm1', { at: NOW - 3 * DAY, instructions: ['回复太啰嗦，请精简输出'] });
    seedTask(store, 'm2', { at: NOW - DAY, instructions: ['汇报请结论先行，不要展开过程'] });

    const drafts = derivePreferenceCandidates(buildEvolutionTaskSamples(store), NOW);
    const keys = drafts.map((d) => d.patternKey);
    expect(keys).toEqual(expect.arrayContaining(['verify_before_deliver', 'minimal_delivery_scope', 'self_check_acceptance', 'state_risks_and_rollback', 'concise_report']));

    const verify = drafts.find((d) => d.patternKey === 'verify_before_deliver')!;
    expect(verify.evidence.count).toBeGreaterThanOrEqual(3);
    expect(verify.evidence.distinctTasks).toBe(3);
    expect(verify.evidence.sampleTasks!.length).toBeGreaterThan(0);
    expect(verify.evidence.sampleTasks!.map((s) => s.id)).toEqual(expect.arrayContaining(['v1', 'v2', 'v3']));
    for (const sample of verify.evidence.sampleTasks!) expect(sample.quote.length).toBeGreaterThan(0);
    expect(verify.instruction.length).toBeLessThanOrEqual(500);
    expect(verify.category).toBe('verification');

    const scope = drafts.find((d) => d.patternKey === 'minimal_delivery_scope')!;
    expect(scope.evidence.count).toBe(2);
    expect(scope.evidence.distinctTasks).toBe(2);
  });

  test('学习落库为候选：同一模式不重复生成，已忽略的模式不会复活', () => {
    const store = tmpStore();
    seedTask(store, 'a1', { at: NOW - 2 * DAY, reworks: ['缺少验证'] });
    seedTask(store, 'a2', { at: NOW - DAY, reworks: ['没有运行测试'] });

    const first = learnEvolutionPreferences(store, { now: NOW });
    expect(first.created).toHaveLength(1);
    const pref = first.created[0];
    expect(pref.patternKey).toBe('verify_before_deliver');
    expect(pref.status).toBe('candidate');
    expect(pref.source).toBe('learned');

    const second = learnEvolutionPreferences(store, { now: NOW + 1000 });
    expect(second.created).toEqual([]);
    expect(buildEvolutionOverview(store, { now: NOW + 1000, skipAutoLearn: true }).preferences).toHaveLength(1);

    dismissEvolutionPreference(store, pref.id, { now: NOW + 2000 });
    const third = learnEvolutionPreferences(store, { now: NOW + 3000 });
    expect(third.created).toEqual([]);
    const overview = buildEvolutionOverview(store, { now: NOW + 3000, skipAutoLearn: true });
    expect(overview.preferences).toHaveLength(1);
    expect(overview.preferences[0].status).toBe('archived');
  });

  test('自动学习开关：默认开启，关闭后不生成候选，强制学习可手动触发', () => {
    const store = tmpStore();
    expect(isAutoLearnEnabled(store)).toBe(true);
    seedTask(store, 'a1', { at: NOW - 2 * DAY, reworks: ['缺少验证'] });
    seedTask(store, 'a2', { at: NOW - DAY, reworks: ['没有运行测试'] });

    setAutoLearn(store, false, { now: NOW - 1000 });
    expect(store.getSetting(EVOLUTION_SETTING_AUTO_LEARN)).toBe('0');
    expect(isAutoLearnEnabled(store)).toBe(false);
    const overview = buildEvolutionOverview(store, { now: NOW });
    expect(overview.learning.autoLearn).toBe(false);
    expect(overview.preferences).toHaveLength(0);

    const forced = learnEvolutionPreferences(store, { now: NOW, force: true });
    expect(forced.created).toHaveLength(1);
    expect(buildEvolutionOverview(store, { now: NOW + 1000, skipAutoLearn: true }).learning.lastLearnedAt).toBe(NOW);
  });

  test('预算耗尽 / 超时等失败聚合：工具循环或超时反复出现时给出失败模式信号', () => {
    const store = tmpStore();
    seedTask(store, 'f1', { at: NOW - 3 * DAY, outcome: 'failed', pauseKind: 'budget', error: '达到最大工具调用次数上限（工具循环）' });
    seedTask(store, 'f2', { at: NOW - 2 * DAY, outcome: 'failed', pauseKind: 'runtime_error', error: '运行超时：超过 30 分钟' });
    seedTask(store, 'f3', { at: NOW - DAY, outcome: 'failed', pauseKind: 'budget', error: 'Token 预算耗尽' });
    const overview = buildEvolutionOverview(store, { now: NOW, skipAutoLearn: true });
    expect(overview.metrics.overall.failedCount).toBe(3);
    expect(overview.metrics.overall.sampleCount).toBe(3);
    expect(overview.metrics.overall.failureRate).toBe(1);
    expect(overview.insights.some((i) => /失败|超时|预算|循环/.test(i.title + i.detail))).toBe(true);
  });
});

// ---------------------------------------------------------------- B. 指标与趋势

describe('指标快照与趋势', () => {
  test('computeEvolutionMetrics 按定义计算；空样本指标为 null', () => {
    const empty = computeEvolutionMetrics([]);
    expect(empty.sampleCount).toBe(0);
    expect(empty.passRate).toBeNull();
    expect(empty.failureRate).toBeNull();
    expect(empty.avgCostPerDelivered).toBeNull();

    const mk = (id: string, outcome: 'accepted' | 'failed' | 'open', reworkCount = 0, costUsd = 1, tokens = 500): EvolutionTaskSample =>
      ({
        id,
        title: id,
        createdAt: NOW,
        startedAt: NOW,
        acceptedAt: outcome === 'accepted' ? NOW : null,
        completedAt: outcome === 'open' ? null : NOW,
        outcome,
        reworkCount,
        costUsd,
        tokens,
        hasUsage: true,
        durationMin: 10,
        compactions: 0,
        isolation: true,
        planFailed: false,
        runFailureCount: outcome === 'failed' ? 1 : 0,
        instructionCount: 0,
        reviewCommentCount: 0,
        reworkTexts: [],
        reviewFailureTexts: [],
        commentTexts: [],
        instructionTexts: [],
        failureTexts: [],
        failureKind: outcome === 'failed' ? 'step_failed' : null,
      }) as EvolutionTaskSample;

    const m = computeEvolutionMetrics([mk('a', 'accepted', 0, 1), mk('b', 'accepted', 2, 3), mk('c', 'failed', 0, 4), mk('d', 'open', 0, 5)]);
    expect(m.sampleCount).toBe(3);
    expect(m.deliveredCount).toBe(2);
    expect(m.failedCount).toBe(1);
    expect(m.passRate).toBeCloseTo(0.5, 5);
    expect(m.reworkRate).toBeCloseTo(0.5, 5);
    expect(m.avgReworks).toBeCloseTo(1, 5);
    expect(m.failureRate).toBeCloseTo(1 / 3, 5);
    expect(m.avgCostPerDelivered).toBeCloseTo(2, 5);
    expect(m.avgTokensPerDelivered).toBeCloseTo(500, 5);
    expect(m.avgDurationMin).toBeCloseTo(10, 5);
  });

  test('overview 包含 14 天趋势、指标、洞察与学习状态；空库优雅返回', () => {
    const store = tmpStore();
    const empty = buildEvolutionOverview(store, { now: NOW });
    expect(empty.generatedAt).toBe(NOW);
    expect(empty.preferences).toEqual([]);
    // 自动调优契约已移除：不再返回提案 / 版本 / 白名单 / 事件 / 设置与试用指标
    expect(empty).not.toHaveProperty('proposals');
    expect(empty).not.toHaveProperty('version');
    expect(empty).not.toHaveProperty('whitelist');
    expect(empty).not.toHaveProperty('settings');
    expect(empty).not.toHaveProperty('events');
    expect(empty.metrics).not.toHaveProperty('baseline');
    expect(empty.metrics).not.toHaveProperty('trial');
    expect(empty.metrics.overall.sampleCount).toBe(0);
    expect(empty.metrics.trend).toHaveLength(14);
    expect(empty.learning.autoLearn).toBe(true);
    // 自动学习扫描会记录最近一次分析时间；关闭自动学习时不会扫描
    expect(empty.learning.lastLearnedAt).toBe(NOW);
    expect(buildEvolutionOverview(tmpStore(), { now: NOW }).learning.lastLearnedAt).toBe(NOW);
    expect(buildEvolutionOverview(tmpStore(), { now: NOW, skipAutoLearn: true }).learning.lastLearnedAt).toBeNull();
    expect(empty.samples).toEqual({ windowTasks: 0, windowDays: 30, inProgress: 0, terminal: 0 });

    seedTask(store, 't1', { at: NOW - DAY, reworks: [], cost: 0.2, tokens: 1000 });
    seedTask(store, 't2', { at: NOW - 2 * DAY, outcome: 'failed', error: '执行失败' });
    seedTask(store, 't3', { at: NOW - 3 * DAY, outcome: 'open' });
    const o = buildEvolutionOverview(store, { now: NOW, skipAutoLearn: true });
    expect(o.metrics.overall.sampleCount).toBe(2);
    expect(o.metrics.overall.deliveredCount).toBe(1);
    expect(o.metrics.overall.failedCount).toBe(1);
    expect(o.metrics.trend).toHaveLength(14);
    const day = new Date(NOW - DAY);
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const slot = o.metrics.trend.find((t) => t.date === key)!;
    expect(slot).toBeTruthy();
    expect(slot.deliveredCount).toBe(1);
    expect(slot.failedCount).toBe(0);
    expect(slot.passRate).toBe(1);
    expect(typeof o.insights).toBe('object');
  });
});

// ---------------------------------------------------------------- C. API 冒烟

describe('Evolution API', () => {
  let root = '';
  let store: WebStore;
  let server: http.Server;
  let base = '';

  const api = async (method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> => {
    const res = await fetch(base + urlPath, {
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
  };

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-evo-api-'));
    tmpDirs.push(root);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(root, 'default-workspace-root');
    const dataDir = path.join(root, 'data');
    store = new WebStore(dataDir);
    const noop = () => undefined;
    const mcp = new McpManager(store, noop);
    const runner = new WebRunner(store, mcp, noop);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    base = `http://127.0.0.1:${port}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('overview / 偏好 CRUD / accept / 设置开关', async () => {
    const empty = await api('GET', '/evolution/overview');
    expect(empty.status).toBe(200);
    expect(empty.data).not.toHaveProperty('proposals');
    expect(empty.data).not.toHaveProperty('version');
    expect(empty.data).not.toHaveProperty('whitelist');
    expect(empty.data).not.toHaveProperty('settings');
    expect(empty.data).not.toHaveProperty('events');
    expect(empty.data.metrics).not.toHaveProperty('baseline');
    expect(empty.data.metrics).not.toHaveProperty('trial');
    expect(empty.data.metrics.trend).toHaveLength(14);
    expect(empty.data.learning.autoLearn).toBe(true);

    const created = await api('POST', '/evolution/preferences', { title: '中文回执', instruction: '所有回执使用简体中文。', category: 'communication' });
    expect(created.status).toBe(201);
    expect(created.data.status).toBe('active');
    const id = created.data.id;

    const patched = await api('PATCH', `/evolution/preferences/${id}`, { title: '中文回执（改）' });
    expect(patched.status).toBe(200);
    expect(patched.data.title).toBe('中文回执（改）');

    const badCreate = await api('POST', '/evolution/preferences', { title: '', instruction: '' });
    expect(badCreate.status).toBeGreaterThanOrEqual(400);
    expect(badCreate.status).toBeLessThan(500);

    const cand = createEvolutionPreference(
      store,
      { title: '候选', instruction: '候选规则：先写测试。', category: 'verification', source: 'learned', evidence: { count: 2, summary: 's', patternKey: 'api-test-pattern' } },
      { now: NOW }
    );
    const notDirect = await api('PATCH', `/evolution/preferences/${cand.id}`, { status: 'active' });
    expect(notDirect.status).toBeGreaterThanOrEqual(400);
    const accepted = await api('POST', `/evolution/preferences/${cand.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.data.status).toBe('active');

    const off = await api('PUT', '/evolution/settings', { autoLearn: false });
    expect(off.status).toBe(200);
    expect(off.data.learning.autoLearn).toBe(false);
    const badSetting = await api('PUT', '/evolution/settings', { autoLearn: true, exec_backend: 'local' });
    expect(badSetting.status).toBeGreaterThanOrEqual(400);
    expect(String(badSetting.data?.error ?? '')).toContain('仅支持设置 autoLearn');

    const removed = await api('DELETE', `/evolution/preferences/${id}`);
    expect([200, 204]).toContain(removed.status);
    const missing = await api('PATCH', '/evolution/preferences/not-there', { title: 'x' });
    expect(missing.status).toBe(404);
  });

  test('learn 生成候选；已移除的调优/版本路由返回 404', async () => {
    // 通过 Store 播种真实任务信号，再走 HTTP
    seedTask(store, 'api-v1', { at: Date.now() - 3 * DAY, reworks: ['缺少验证，没有运行测试'] });
    seedTask(store, 'api-v2', { at: Date.now() - 2 * DAY, reworks: ['未实际验证，测试缺失'] });
    seedTask(store, 'api-v3', { at: Date.now() - DAY, reworks: ['交付前没有运行测试'] });
    seedTask(store, 'api-s1', { at: Date.now() - 2 * DAY, reworks: ['改动超出范围'] });
    seedTask(store, 'api-s2', { at: Date.now() - DAY, reworks: ['范围蔓延，无关重构'] });

    const learned = await api('POST', '/evolution/learn');
    expect(learned.status).toBe(200);
    expect(learned.data.created.length).toBeGreaterThanOrEqual(1);
    expect(learned.data.overview.preferences.some((p: any) => p.status === 'candidate')).toBe(true);
    expect(learned.data.overview).not.toHaveProperty('proposals');
    expect(learned.data.overview).not.toHaveProperty('version');

    const removedRoutes: Array<[string, string, any?]> = [
      ['GET', '/evolution/versions'],
      ['POST', '/evolution/proposals/generate', {}],
      ['POST', '/evolution/proposals/any-id/apply', { mode: 'trial' }],
      ['POST', '/evolution/proposals/any-id/reject', {}],
      ['POST', '/evolution/proposals/any-id/rollback', {}],
      ['POST', '/evolution/versions/1/rollback', {}],
    ];
    for (const [method, urlPath, body] of removedRoutes) {
      const res = await api(method, urlPath, body);
      expect(res.status).toBe(404);
    }

    // 旧接口保持可用
    const legacy = await api('GET', '/self-iteration');
    expect(legacy.status).toBe(200);
    const legacySettings = await api('PUT', '/self-iteration/settings', { autoSuggest: true });
    expect(legacySettings.status).toBe(200);
  });
});
