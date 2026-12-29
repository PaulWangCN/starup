/**
 * AI 自我迭代（Evolution）底座测试。
 * 覆盖：习惯档案 CRUD 与 candidate→active、提示词块装配与截断、
 * 从真实任务/评审/验收/指令信号推导候选、提案生成去重与白名单校验、
 * 版本应用（trial/active）、试用效果评估、回滚快照恢复、事件轨迹与 API 冒烟。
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
  PROFILE_PROMPT_MAX_CHARS,
  acceptEvolutionPreference,
  applyEvolutionProposal,
  buildEvolutionOverview,
  buildEvolutionTaskSamples,
  buildProfilePromptBlock,
  computeEvolutionMetrics,
  createEvolutionPreference,
  deleteEvolutionPreference,
  derivePreferenceCandidates,
  dismissEvolutionPreference,
  generateEvolutionProposals,
  isAutoLearnEnabled,
  learnEvolutionPreferences,
  normalizeEvolutionPatch,
  rejectEvolutionProposal,
  rollbackEvolutionProposal,
  rollbackEvolutionVersion,
  setAutoLearn,
  updateEvolutionPreference,
  type EvolutionTaskSample,
} from '../evolution';
import type { EvolutionProposalRow } from '../types';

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

  test('应用带 promptAdditions 的版本后，补充提示词进入档案块，回滚后移除', () => {
    const store = tmpStore();
    const row: EvolutionProposalRow = {
      id: 'manual-p1',
      kind: 'profile_prompt',
      title: '补充提示词',
      rationale: '测试',
      evidence: JSON.stringify({ signals: [{ label: 'x', value: 1 }], sampleTasks: [] }),
      patch: JSON.stringify({ promptAdditions: ['EXTRA-RULE-回复先给结论'] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: `manual:${randomUUID()}`,
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(row);
    expect(buildProfilePromptBlock(store)).not.toContain('EXTRA-RULE');
    const applied = applyEvolutionProposal(store, 'manual-p1', { mode: 'active', now: NOW });
    const block = buildProfilePromptBlock(store, { now: NOW + 1000 });
    expect(block).toContain('EXTRA-RULE-回复先给结论');
    expect(block.length).toBeLessThanOrEqual(PROFILE_PROMPT_MAX_CHARS);
    rollbackEvolutionVersion(store, applied.version.id, { now: NOW + 2000, reason: '测试回滚' });
    expect(buildProfilePromptBlock(store, { now: NOW + 3000 })).not.toContain('EXTRA-RULE');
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

// ---------------------------------------------------------------- B. 提案 / 版本

describe('提案生成与白名单校验', () => {
  test('normalizeEvolutionPatch 只接受白名单设置键、合法范围、真实偏好与长度受限的提示词', () => {
    const store = tmpStore();
    const pref = createEvolutionPreference(store, { title: 't', instruction: '交付前运行测试并写明结果。', category: 'verification' }, { now: NOW });
    const ok = normalizeEvolutionPatch(store, {
      promptAdditions: ['补充规则 A'],
      preferenceIds: [pref.id],
      settings: [
        { key: 'autoCompact', value: '0' },
        { key: 'memoryAutoExtract', value: '1' },
        { key: 'plan_approval_default', value: 'always' },
      ],
    });
    expect(ok.settings).toHaveLength(3);
    expect(ok.preferenceIds).toEqual([pref.id]);

    const invalidPatches: any[] = [
      { settings: [{ key: 'exec_backend', value: 'local' }] },
      { settings: [{ key: 'sandbox.enabled', value: '0' }] },
      { settings: [{ key: 'security.audit', value: 'off' }] },
      { settings: [{ key: 'provider.apiKey', value: 'sk-xxx' }] },
      { settings: [{ key: 'autoCompact', value: '5' }] },
      { settings: [{ key: 'autoCompact', value: 'true' }] },
      { settings: [{ key: 'plan_approval_default', value: 'sometimes' }] },
      { settings: [{ key: ' memoryAutoExtract ', value: '1' }] },
      { preferenceIds: ['does-not-exist'] },
      { preferenceIds: 'not-array' },
      { promptAdditions: ['x'.repeat(900)] },
      { promptAdditions: Array.from({ length: 20 }, (_, i) => `规则 ${i}`) },
      { promptAdditions: [123] },
      { unknownField: true, promptAdditions: ['合法规则'] },
      'not-an-object',
      [],
    ];
    for (const bad of invalidPatches) {
      expect(() => normalizeEvolutionPatch(store, bad)).toThrow();
    }
    // 空 patch 无意义，也不允许
    expect(() => normalizeEvolutionPatch(store, {})).toThrow();
  });

  test('有真实信号时生成具体提案；没有信号时返回空并说明，不为凑数编造', () => {
    const store = tmpStore();
    const empty = generateEvolutionProposals(store, { now: NOW });
    expect(empty.createdProposals).toEqual([]);
    expect(empty.createdPreferences).toEqual([]);
    expect(empty.message.length).toBeGreaterThan(0);
    expect(empty.proposals).toEqual([]);

    // 正常任务：不产生提案
    for (let i = 0; i < 4; i++) seedTask(store, `ok${i}`, { at: NOW - (i + 1) * DAY, reworks: [], cost: 0.05 });
    const healthy = generateEvolutionProposals(store, { now: NOW });
    expect(healthy.createdProposals).toEqual([]);
    expect(healthy.message.length).toBeGreaterThan(0);

    // 验证返工信号 + 上下文超限失败信号
    const store2 = tmpStore();
    seedTask(store2, 'v1', { at: NOW - 5 * DAY, reworks: ['缺少验证'] });
    seedTask(store2, 'v2', { at: NOW - 4 * DAY, reworks: ['没有运行测试'] });
    seedTask(store2, 'v3', { at: NOW - 3 * DAY, reworks: ['未实际验证'] });
    seedTask(store2, 'ok1', { at: NOW - 2 * DAY, reworks: [], cost: 0.05 });
    store2.setSetting('autoCompact', '0');
    seedTask(store2, 'cx1', { at: NOW - 2 * DAY, outcome: 'failed', pauseKind: 'step_failed', error: '上下文超限：context length exceeded, too many tokens' });
    seedTask(store2, 'cx2', { at: NOW - DAY, outcome: 'failed', pauseKind: 'step_failed', error: 'prompt too long: token limit exceeded' });

    const result = generateEvolutionProposals(store2, { now: NOW });
    expect(result.createdPreferences.map((p) => p.patternKey)).toEqual(expect.arrayContaining(['verify_before_deliver']));
    const created = result.createdProposals;
    expect(created.length).toBeGreaterThanOrEqual(2);
    expect(created.length).toBeLessThanOrEqual(6);
    for (const p of created) {
      expect(['profile_prompt', 'workflow', 'verification', 'autonomy', 'model_route', 'context']).toContain(p.kind);
      expect(p.status).toBe('draft');
      expect(p.rationale.length).toBeGreaterThan(0);
      expect(p.evidence.signals.length).toBeGreaterThan(0);
      expect(p.patchSummary.length).toBeGreaterThan(0);
    }
    const compactProposal = created.find((p) => p.patch.settings?.some((s) => s.key === 'autoCompact'))!;
    expect(compactProposal).toBeTruthy();
    expect(compactProposal.kind).toBe('context');
    expect(compactProposal.patch.settings).toEqual([{ key: 'autoCompact', value: '1' }]);
    expect(compactProposal.evidence.signals.some((s) => String(s.label).includes('上下文') || String(s.detail ?? '').includes('上下文'))).toBe(true);

    // 再次生成去重：不重复创建
    const again = generateEvolutionProposals(store2, { now: NOW + 60_000 });
    expect(again.createdProposals).toEqual([]);
    expect(again.proposals.length).toBe(created.length);

    // 应用 autoCompact 提案后，相关设置生效且不会再次建议
    const applied = applyEvolutionProposal(store2, compactProposal.id, { mode: 'active', now: NOW + 120_000 });
    expect(store2.getSetting('autoCompact')).toBe('1');
    expect(applied.version.snapshot.settings.autoCompact).toBe('1');
    const after = generateEvolutionProposals(store2, { now: NOW + 180_000 });
    expect(after.createdProposals.some((p) => p.patch.settings?.some((s) => s.key === 'autoCompact'))).toBe(false);
  });

  test('自动批准/计划失败信号会触发 plan_approval_default 提案', () => {
    const store = tmpStore();
    for (let i = 0; i < 4; i++) seedTask(store, `ok${i}`, { at: NOW - (i + 2) * DAY });
    seedTask(store, 'pf1', { at: NOW - 2 * DAY, outcome: 'failed', planFailed: true, pauseKind: 'plan_failed', error: '计划生成失败' });
    seedTask(store, 'pf2', { at: NOW - DAY, outcome: 'failed', planFailed: true, pauseKind: 'plan_failed', error: '计划解析失败' });
    const res = generateEvolutionProposals(store, { now: NOW });
    const plan = res.createdProposals.find((p) => p.patch.settings?.some((s) => s.key === 'plan_approval_default'));
    expect(plan).toBeTruthy();
    expect(plan!.patch.settings).toEqual([{ key: 'plan_approval_default', value: 'always' }]);
    const applied = applyEvolutionProposal(store, plan!.id, { mode: 'trial', now: NOW });
    expect(store.getSetting('plan_approval_default')).toBe('always');
    expect(applied.version.snapshot.settings.plan_approval_default).toBe('always');
  });

  test('apply 时会再次校验 proposal.patch，非法设置被拒绝且不产生版本', () => {
    const store = tmpStore();
    const bad: EvolutionProposalRow = {
      id: 'bad-1',
      kind: 'autonomy',
      title: '危险提案',
      rationale: 'x',
      evidence: JSON.stringify({ signals: [], sampleTasks: [] }),
      patch: JSON.stringify({ settings: [{ key: 'exec_backend', value: 'local' }] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: 'bad:exec_backend',
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(bad);
    expect(() => applyEvolutionProposal(store, 'bad-1', { now: NOW })).toThrow();
    expect(store.listEvolutionVersions()).toEqual([]);
    expect(store.getSetting('exec_backend')).toBeNull();
    expect(store.getEvolutionProposal('bad-1')!.status).toBe('draft');
  });

  test('reject 提案后不再可应用，并产生审计事件', () => {
    const store = tmpStore();
    const pref = createEvolutionPreference(store, { title: '偏好', instruction: '交付前运行测试。', source: 'learned', evidence: { count: 2, summary: 's', patternKey: 'p1' } }, { now: NOW });
    const row: EvolutionProposalRow = {
      id: 'rej-1',
      kind: 'profile_prompt',
      title: '启用偏好',
      rationale: 'x',
      evidence: JSON.stringify({ signals: [{ label: 'x', value: 1 }], sampleTasks: [] }),
      patch: JSON.stringify({ preferenceIds: [pref.id] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: `manual:${randomUUID()}`,
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(row);
    const res = rejectEvolutionProposal(store, 'rej-1', { now: NOW + 1000, reason: '暂不需要' });
    expect(res.proposal?.status ?? store.getEvolutionProposal('rej-1')!.status).toBe('rejected');
    expect(() => applyEvolutionProposal(store, 'rej-1', { now: NOW + 2000 })).toThrow();
    const events = buildEvolutionOverview(store, { now: NOW + 2000, skipAutoLearn: true }).events;
    expect(events.some((e) => e.type === 'proposal_rejected')).toBe(true);
  });
});

describe('版本化应用、试用评估与回滚', () => {
  /** 基线：4 个已交付任务，其中 2 个返工、1 次返工，另 1 个失败；成本偏高。 */
  function seedBaseline(store: WebStore, base: number): void {
    seedTask(store, 'b1', { at: base - 10 * DAY, reworks: ['缺少验证'], cost: 0.4 });
    seedTask(store, 'b2', { at: base - 9 * DAY, reworks: ['缺少验证'], cost: 0.4 });
    seedTask(store, 'b3', { at: base - 8 * DAY, reworks: [], cost: 0.4 });
    seedTask(store, 'b4', { at: base - 7 * DAY, outcome: 'failed', error: '执行失败', cost: 0.8 });
  }

  test('trial 应用：生成递增版本与基线快照，激活偏好；样本不足 3 个时不判定', () => {
    const store = tmpStore();
    seedBaseline(store, NOW);
    const cand = createEvolutionPreference(
      store,
      { title: '交付前运行验证', instruction: '交付前必须运行测试并在回执中写明结果。', category: 'verification', source: 'learned', evidence: { count: 3, summary: '3 个任务缺少验证', patternKey: 'verify_before_deliver' } },
      { now: NOW - DAY }
    );
    const row: EvolutionProposalRow = {
      id: 'trial-1',
      kind: 'verification',
      title: '启用交付前验证偏好',
      rationale: '近期多次因缺少验证被退回。',
      evidence: JSON.stringify({ signals: [{ label: '缺少验证的返工', value: 2 }], sampleTasks: [] }),
      patch: JSON.stringify({ preferenceIds: [cand.id], settings: [{ key: 'autoCompact', value: '0' }], promptAdditions: ['TRIAL-RULE-每次交付都列出运行的验证命令'] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: 'manual:trial-1',
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(row);

    const res = applyEvolutionProposal(store, 'trial-1', { mode: 'trial', now: NOW });
    expect(res.version.version).toBe(1);
    expect(res.version.status).toBe('trial');
    expect(res.version.trial).toBe(true);
    expect(res.proposal.status).toBe('trial');
    expect(res.proposal.versionId).toBe(res.version.id);
    expect(res.version.snapshot.promptAdditions).toEqual(['TRIAL-RULE-每次交付都列出运行的验证命令']);
    expect(res.version.snapshot.settings.autoCompact).toBe('0');
    expect(res.version.snapshot.preferenceIds).toContain(cand.id);
    expect(store.getSetting('autoCompact')).toBe('0');
    expect(store.getEvolutionPreference(cand.id)!.status).toBe('active');
    expect(store.getEvolutionPreference(cand.id)!.accepted_at).toBe(NOW);
    // 基线取自应用前的终态任务
    expect(res.version.baseline).toBeTruthy();
    expect(res.version.baseline!.metrics.sampleCount).toBe(4);
    expect(res.version.baseline!.metrics.passRate).toBeCloseTo(1 / 3, 5);
    expect(res.version.baseline!.metrics.failureRate).toBeCloseTo(0.25, 5);
    expect(res.version.baseline!.metrics.avgReworks).toBeCloseTo(2 / 3, 5);
    expect(res.version.baseline!.patchPreferencePreviousStates[cand.id]).toBe('candidate');
    expect(res.proposal.evaluation!.status).toBe('inconclusive');
    expect(res.proposal.evaluation!.recommendation).toBe('observe');

    const overview = buildEvolutionOverview(store, { now: NOW + 1000, skipAutoLearn: true });
    expect(overview.version.active!.version).toBe(1);
    expect(overview.version.history).toHaveLength(1);
    expect(overview.preferences.find((p) => p.id === cand.id)!.status).toBe('active');
    expect(overview.preferences.find((p) => p.id === cand.id)!.appliedCount).toBe(1);
    expect(overview.events.some((e) => e.type === 'applied')).toBe(true);
    expect(buildProfilePromptBlock(store, { now: NOW })).toContain('TRIAL-RULE-每次交付都列出运行的验证命令');

    // 已应用的提案不能再次应用
    expect(() => applyEvolutionProposal(store, 'trial-1', { now: NOW + 2000 })).toThrow();
  });

  test('试用后明显改善 → improving/keep；回滚恢复快照与偏好状态，并保留历史链', () => {
    const store = tmpStore();
    seedBaseline(store, NOW);
    const cand = createEvolutionPreference(
      store,
      { title: '交付前运行验证', instruction: '交付前必须运行测试并在回执中写明结果。', category: 'verification', source: 'learned', evidence: { count: 3, summary: 's', patternKey: 'verify_before_deliver' } },
      { now: NOW - DAY }
    );
    const row: EvolutionProposalRow = {
      id: 'imp-1',
      kind: 'verification',
      title: '启用交付前验证偏好',
      rationale: 'x',
      evidence: JSON.stringify({ signals: [], sampleTasks: [] }),
      patch: JSON.stringify({ preferenceIds: [cand.id], settings: [{ key: 'autoCompact', value: '0' }] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: 'manual:imp-1',
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(row);
    const applied = applyEvolutionProposal(store, 'imp-1', { mode: 'trial', now: NOW });

    // 试用期：4 个一次通过、低成本的任务
    for (let i = 1; i <= 4; i++) seedTask(store, `g${i}`, { at: NOW + i * DAY, reworks: [], cost: 0.1 });
    const now2 = NOW + 5 * DAY;
    const overview = buildEvolutionOverview(store, { now: now2, skipAutoLearn: true });
    const proposal = overview.proposals.find((p) => p.id === 'imp-1')!;
    expect(proposal.evaluation!.status).toBe('improving');
    expect(proposal.evaluation!.sampleSize).toBe(4);
    expect(proposal.evaluation!.trial.passRate).toBe(1);
    expect(proposal.evaluation!.baseline!.passRate).toBeCloseTo(1 / 3, 5);
    expect(proposal.evaluation!.deltas.passRate!).toBeGreaterThan(0);
    expect(proposal.evaluation!.deltas.failureRate!).toBeLessThan(0);
    expect(proposal.evaluation!.recommendation).toBe('keep');
    expect(proposal.recommendation).toBe('keep');
    expect(proposal.afterMetrics!.sampleCount).toBe(4);
    expect(overview.version.active!.evaluation!.status).toBe('improving');

    // 回滚：恢复快照
    const rb = rollbackEvolutionVersion(store, applied.version.id, { now: now2 + 1000, reason: '手动回滚测试' });
    expect(rb.version.version).toBe(2);
    expect(rb.version.status).toBe('active');
    expect(rb.version.kind).toBe('rollback');
    expect(rb.version.parentVersionId).toBe(applied.version.id);
    expect(rb.version.snapshot.promptAdditions).toEqual([]);
    expect(rb.version.snapshot.preferenceIds).not.toContain(cand.id);
    expect(store.getSetting('autoCompact')).toBeNull();
    expect(store.getEvolutionPreference(cand.id)!.status).toBe('candidate');

    const hist = buildEvolutionOverview(store, { now: now2 + 2000, skipAutoLearn: true });
    expect(hist.version.active!.version).toBe(2);
    expect(hist.version.history.map((v) => v.version)).toEqual([2, 1]);
    const old = hist.version.history.find((v) => v.version === 1)!;
    expect(old.status).toBe('rolled_back');
    expect(old.rolledBackAt).toBe(now2 + 1000);
    expect(hist.proposals.find((p) => p.id === 'imp-1')!.status).toBe('rolled_back');
    expect(hist.events.some((e) => e.type === 'rollback')).toBe(true);
    // 已回滚版本不能再次回滚
    expect(() => rollbackEvolutionVersion(store, applied.version.id, { now: now2 + 3000 })).toThrow();
    expect(() => rollbackEvolutionProposal(store, 'imp-1', { now: now2 + 3000 })).toThrow();
  });

  test('试用期明显回归 → regressing 且建议回滚（不自动回滚）；样本文本可回滚', () => {
    const store = tmpStore();
    // 基线：4 个全部一次通过、低成本
    for (let i = 0; i < 4; i++) seedTask(store, `good${i}`, { at: NOW - (6 - i) * DAY, reworks: [], cost: 0.1 });
    const row: EvolutionProposalRow = {
      id: 'reg-1',
      kind: 'profile_prompt',
      title: '增加一段提示词',
      rationale: 'x',
      evidence: JSON.stringify({ signals: [], sampleTasks: [] }),
      patch: JSON.stringify({ promptAdditions: ['REG-RULE-测试回滚提示词'] }),
      status: 'draft',
      mode: null,
      before_metrics: null,
      dedupe_key: 'manual:reg-1',
      created_at: NOW,
      applied_at: null,
      rolled_back_at: null,
      version_id: null,
    };
    store.insertEvolutionProposal(row);
    const applied = applyEvolutionProposal(store, 'reg-1', { mode: 'trial', now: NOW });

    // 试用期：4 个失败任务
    for (let i = 1; i <= 4; i++) seedTask(store, `bad${i}`, { at: NOW + i * DAY, outcome: 'failed', error: '执行失败', cost: 0.1 });
    const now2 = NOW + 5 * DAY;
    const overview = buildEvolutionOverview(store, { now: now2, skipAutoLearn: true });
    const proposal = overview.proposals.find((p) => p.id === 'reg-1')!;
    expect(proposal.status).toBe('trial');
    expect(proposal.evaluation!.status).toBe('regressing');
    expect(proposal.recommendation).toBe('rollback');
    expect(proposal.evaluation!.recommendation).toBe('rollback');
    expect(proposal.evaluation!.regressions.length).toBeGreaterThan(0);
    expect(proposal.evaluation!.trial.failureRate).toBe(1);
    expect(proposal.evaluation!.baseline!.failureRate).toBe(0);
    // 默认不自动回滚：版本仍为 trial
    expect(overview.version.active!.status).toBe('trial');

    const rb = rollbackEvolutionProposal(store, 'reg-1', { now: now2 + 1000 });
    expect(rb.version.snapshot.promptAdditions).toEqual([]);
    expect(store.getEvolutionProposal('reg-1')!.status).toBe('rolled_back');
    expect(buildProfilePromptBlock(store, { now: now2 + 2000 })).not.toContain('REG-RULE');
  });

  test('连续应用两个提案：第二个叠加第一个快照；回滚到上一个快照并保留 superseded 历史', () => {
    const store = tmpStore();
    seedBaseline(store, NOW);
    const mk = (id: string, patch: any, title: string): void => {
      store.insertEvolutionProposal({
        id,
        kind: 'profile_prompt',
        title,
        rationale: 'x',
        evidence: JSON.stringify({ signals: [], sampleTasks: [] }),
        patch: JSON.stringify(patch),
        status: 'draft',
        mode: null,
        before_metrics: null,
        dedupe_key: `manual:${id}`,
        created_at: NOW,
        applied_at: null,
        rolled_back_at: null,
        version_id: null,
      });
    };
    mk('s1', { promptAdditions: ['RULE-ONE'], settings: [{ key: 'autoCompact', value: '0' }] }, '提案一');
    mk('s2', { promptAdditions: ['RULE-TWO'], settings: [{ key: 'memoryAutoExtract', value: '1' }, { key: 'plan_approval_default', value: 'always' }] }, '提案二');

    const v1 = applyEvolutionProposal(store, 's1', { mode: 'active', now: NOW });
    expect(v1.version.version).toBe(1);
    expect(v1.version.status).toBe('active');
    const v2 = applyEvolutionProposal(store, 's2', { mode: 'trial', now: NOW + 10_000 });
    expect(v2.version.version).toBe(2);
    expect(v2.version.snapshot.promptAdditions).toEqual(['RULE-ONE', 'RULE-TWO']);
    expect(v2.version.snapshot.settings).toEqual({ autoCompact: '0', memoryAutoExtract: '1', plan_approval_default: 'always' });
    expect(store.getSetting('autoCompact')).toBe('0');
    expect(store.getSetting('memoryAutoExtract')).toBe('1');
    expect(store.getSetting('plan_approval_default')).toBe('always');
    expect(store.getEvolutionProposal('s1')!.status).toBe('superseded');
    expect(store.getEvolutionVersion(v1.version.id)!.status).toBe('superseded');

    const rb = rollbackEvolutionVersion(store, v2.version.id, { now: NOW + 20_000 });
    expect(rb.version.version).toBe(3);
    expect(rb.version.snapshot.promptAdditions).toEqual(['RULE-ONE']);
    expect(rb.version.snapshot.settings).toEqual({ autoCompact: '0' });
    expect(store.getSetting('autoCompact')).toBe('0');
    expect(store.getSetting('memoryAutoExtract')).toBeNull();
    expect(store.getSetting('plan_approval_default')).toBeNull();
    expect(store.getEvolutionProposal('s2')!.status).toBe('rolled_back');
    // 被取代的旧版本不可直接回滚
    expect(() => rollbackEvolutionVersion(store, v1.version.id, { now: NOW + 30_000 })).toThrow();
    // 可以回滚当前生效的 v3（恢复 v2 的快照链）
    const rb2 = rollbackEvolutionVersion(store, rb.version.id, { now: NOW + 40_000 });
    expect(rb2.version.version).toBe(4);
    expect(rb2.version.snapshot.promptAdditions).toEqual(['RULE-ONE', 'RULE-TWO']);
    expect(store.getSetting('plan_approval_default')).toBe('always');
    const all = store.listEvolutionVersions();
    expect(all.map((v) => v.version)).toEqual([4, 3, 2, 1]);
    expect(all.find((v) => v.version === 1)!.status).toBe('superseded');
    expect(all.find((v) => v.version === 2)!.status).toBe('rolled_back');
    expect(all.find((v) => v.version === 3)!.status).toBe('rolled_back');
    expect(all.find((v) => v.version === 4)!.status).toBe('active');
  });
});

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
    expect(empty.version.active).toBeNull();
    expect(empty.version.history).toEqual([]);
    expect(empty.preferences).toEqual([]);
    expect(empty.proposals).toEqual([]);
    expect(empty.metrics.overall.sampleCount).toBe(0);
    expect(empty.metrics.trend).toHaveLength(14);
    expect(empty.learning.autoLearn).toBe(true);
    // 自动学习扫描会记录最近一次分析时间；关闭自动学习时不会扫描
    expect(empty.learning.lastLearnedAt).toBe(NOW);
    expect(buildEvolutionOverview(tmpStore(), { now: NOW }).learning.lastLearnedAt).toBe(NOW);
    expect(buildEvolutionOverview(tmpStore(), { now: NOW, skipAutoLearn: true }).learning.lastLearnedAt).toBeNull();
    expect(Array.isArray(empty.events)).toBe(true);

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
    expect(empty.data.version.active).toBeNull();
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

    const removed = await api('DELETE', `/evolution/preferences/${id}`);
    expect([200, 204]).toContain(removed.status);
    const missing = await api('PATCH', '/evolution/preferences/not-there', { title: 'x' });
    expect(missing.status).toBe(404);
  });

  test('learn / generate / apply / rollback 全链路', async () => {
    // 通过 Store 播种真实任务信号，再走 HTTP 全链路
    seedTask(store, 'api-v1', { at: Date.now() - 3 * DAY, reworks: ['缺少验证，没有运行测试'] });
    seedTask(store, 'api-v2', { at: Date.now() - 2 * DAY, reworks: ['未实际验证，测试缺失'] });
    seedTask(store, 'api-v3', { at: Date.now() - DAY, reworks: ['交付前没有运行测试'] });
    seedTask(store, 'api-s1', { at: Date.now() - 2 * DAY, reworks: ['改动超出范围'] });
    seedTask(store, 'api-s2', { at: Date.now() - DAY, reworks: ['范围蔓延，无关重构'] });

    const learned = await api('POST', '/evolution/learn');
    expect(learned.status).toBe(200);
    expect(learned.data.created.length).toBeGreaterThanOrEqual(1);
    expect(learned.data.overview.preferences.some((p: any) => p.status === 'candidate')).toBe(true);

    const generated = await api('POST', '/evolution/proposals/generate');
    expect(generated.status).toBe(200);
    expect(generated.data.createdProposals.length).toBeGreaterThanOrEqual(1);
    for (const p of generated.data.createdProposals) expect(p.status).toBe('draft');
    const proposal = generated.data.createdProposals.find((p: any) => (p.patch.preferenceIds ?? []).length > 0);
    expect(proposal).toBeTruthy();

    const badMode = await api('POST', `/evolution/proposals/${proposal.id}/apply`, { mode: 'forever' });
    expect(badMode.status).toBeGreaterThanOrEqual(400);

    const applied = await api('POST', `/evolution/proposals/${proposal.id}/apply`, { mode: 'trial' });
    expect(applied.status).toBe(200);
    expect(applied.data.version.version).toBe(1);
    expect(applied.data.proposal.status).toBe('trial');
    expect(applied.data.overview.version.active.version).toBe(1);
    expect(applied.data.overview.preferences.some((p: any) => p.id === proposal.patch.preferenceIds[0] && p.status === 'active' && p.appliedCount === 1)).toBe(true);

    const versions = await api('GET', '/evolution/versions');
    expect(versions.status).toBe(200);
    expect(versions.data.active.version).toBe(1);
    expect(versions.data.history).toHaveLength(1);

    const rb = await api('POST', `/evolution/versions/${applied.data.version.id}/rollback`, { reason: 'API 冒烟回滚' });
    expect(rb.status).toBe(200);
    expect(rb.data.version.version).toBe(2);
    expect(rb.data.overview.version.active.version).toBe(2);
    expect(rb.data.overview.preferences.some((p: any) => p.id === proposal.patch.preferenceIds[0] && p.status === 'candidate')).toBe(true);
    expect(rb.data.overview.proposals.find((p: any) => p.id === proposal.id).status).toBe('rolled_back');

    // 再回滚已失效版本 → 4xx
    const again = await api('POST', `/evolution/proposals/${proposal.id}/rollback`);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);

    // 旧接口保持可用
    const legacy = await api('GET', '/self-iteration');
    expect(legacy.status).toBe(200);
    const legacySettings = await api('PUT', '/self-iteration/settings', { autoSuggest: true });
    expect(legacySettings.status).toBe(200);
  });
});
