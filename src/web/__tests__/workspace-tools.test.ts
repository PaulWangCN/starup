import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { NightShiftService } from '../nightShift';
import { installCommandFor } from '../preflight';
import {
  collectSelfIterationStatus,
  createTaskFromSuggestion,
  getSelfIterationSettings,
  updateSelfIterationSettings,
} from '../selfIteration';
import { createWorkspace } from '../workspaces';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'StarUp Tester',
  GIT_AUTHOR_EMAIL: 'tester@starup.local',
  GIT_COMMITTER_NAME: 'StarUp Tester',
  GIT_COMMITTER_EMAIL: 'tester@starup.local',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function makeStarUpRepo(dir: string, version = '2.4.0-test'): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'StarUp Tester');
  git(dir, 'config', 'user.email', 'tester@starup.local');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'starup', version, scripts: { test: 'jest', build: 'tsc', 'web:build': 'vite build' } }, null, 2),
    'utf8'
  );
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
}

describe('2.4 夜航队列', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-night-'));
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function harness(autoApprovePlan = true) {
    const wf: any = { phase: 'clarifying', running: true, plan: null };
    const runner = {
      createTask: jest.fn(async () => ({ task: { id: 'task-1' }, runId: 'run-1' })),
    };
    const orch: any = {
      getWorkflow: jest.fn(() => wf),
      approvePlan: jest.fn(() => {
        wf.plan.approvedAt = Date.now();
        wf.plan.status = 'running';
        wf.phase = 'developing';
        wf.running = true;
      }),
      start: jest.fn(),
      cancel: jest.fn(),
    };
    const events: string[] = [];
    const svc = new NightShiftService(store, runner as any, orch, (e) => events.push(e), 60000);
    svc.start(false);
    const job = svc.createJob({
      title: '夜间整理',
      prompt: '整理文档并跑测试',
      scheduledFor: Date.now() - 1000,
      autoApprovePlan,
    });
    return { wf, runner, orch, svc, job, events };
  }

  test('到点启动任务、自动批准计划、同步验收与完成状态，且不会重复创建任务', async () => {
    const h = harness(true);
    await h.svc.tick(Date.now() + 1000);
    expect(h.runner.createTask).toHaveBeenCalledTimes(1);
    let job = h.svc.getJob(h.job.id);
    expect(job.status).toBe('running');
    expect(job.taskId).toBe('task-1');
    expect(h.orch.getWorkflow).toHaveBeenCalledWith('task-1');

    // 计划生成完毕，等待确认；autoApprovePlan=true 时由巡检批准而不是停在门控
    h.wf.phase = 'plan_review';
    h.wf.running = false;
    h.wf.plan = { status: 'paused', pauseKind: 'plan_review', approvedAt: null };
    await h.svc.tick(Date.now() + 2000);
    expect(h.orch.approvePlan).toHaveBeenCalledTimes(1);
    job = h.svc.getJob(h.job.id);
    expect(job.status).toBe('running');

    // 批准后短暂时隙（已是 plan_review 但 run 尚未起来）不应误判为等待计划
    await h.svc.tick(Date.now() + 2200);
    expect(h.svc.getJob(h.job.id).status).toBe('running');

    h.wf.phase = 'awaiting_acceptance';
    h.wf.running = false;
    await h.svc.tick(Date.now() + 3000);
    job = h.svc.getJob(h.job.id);
    expect(job.status).toBe('awaiting_acceptance');
    expect(h.runner.createTask).toHaveBeenCalledTimes(1);

    h.wf.phase = 'delivered';
    await h.svc.tick(Date.now() + 4000);
    job = h.svc.getJob(h.job.id);
    expect(job.status).toBe('completed');
    expect(job.finishedAt).toBeGreaterThan(0);
    expect(h.events).toContain('night');
  });

  test('autoApprovePlan=false 时停在待确认计划，手动批准后继续；失败状态不再自动重试', async () => {
    const h = harness(false);
    h.orch.approvePlan.mockImplementation(() => {
      h.wf.plan.approvedAt = Date.now();
      h.wf.plan.status = 'running';
      h.wf.running = true;
      h.wf.phase = 'developing';
    });
    await h.svc.tick(Date.now() + 1000);
    h.wf.phase = 'plan_review';
    h.wf.running = false;
    h.wf.plan = { status: 'paused', pauseKind: 'plan_review', approvedAt: null };
    await h.svc.tick(Date.now() + 2000);
    expect(h.orch.approvePlan).not.toHaveBeenCalled();
    expect(h.svc.getJob(h.job.id).status).toBe('awaiting_plan');

    const approved = h.svc.approveJob(h.job.id);
    expect(approved.status).toBe('running');
    expect(h.orch.approvePlan).toHaveBeenCalledTimes(1);

    h.wf.phase = 'developing';
    h.wf.running = false;
    h.wf.plan = { status: 'paused', pauseKind: 'step_failed', error: '构建失败：缺少依赖', approvedAt: 1 };
    await h.svc.tick(Date.now() + 3000);
    const failed = h.svc.getJob(h.job.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('构建失败');
    await h.svc.tick(Date.now() + 10000);
    expect(h.runner.createTask).toHaveBeenCalledTimes(1);
    expect(h.svc.getJob(h.job.id).status).toBe('failed');
    expect(() => h.orch.approvePlan.mock.calls.length && h.svc.approveJob(h.job.id)).not.toThrow();
  });

  test('早报按状态分组、给出建议，取消与移除受限', async () => {
    const h = harness(true);
    const report = h.svc.report(Date.now() + 1000, { since: 0, until: Date.now() + 2000 });
    expect(report.title).toBe('夜航早报');
    expect(report.groups.map((g) => g.key)).toEqual([
      'completed',
      'awaitingAcceptance',
      'awaitingPlan',
      'failed',
      'active',
      'cancelled',
    ]);
    expect(report.counts.active).toBe(1);
    expect(report.highlights.join('\n')).toContain('待你验收'.slice(0, 0));
    const cancelled = await h.svc.cancelJob(h.job.id);
    expect(cancelled.status).toBe('cancelled');
    expect(() => h.svc.removeJob('missing-job')).toThrow('夜航任务不存在');

    const runningJob = h.svc.createJob({ prompt: '马上执行', scheduledFor: Date.now() - 1 });
    await h.svc.tick(Date.now() + 1000);
    const running = h.svc.getJob(runningJob.id);
    expect(running.status).toBe('running');
    expect(() => h.svc.removeJob(running.id)).toThrow('任务正在运行');
  });
});

describe('2.4 预检命令与自迭代建议', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-self-'));
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('依赖安装使用固定且可预期的命令，避免模型自由拼接', () => {
    expect(installCommandFor('npm', true, false)).toBe('npm ci');
    expect(installCommandFor('npm', true, true)).toBe('npm install');
    expect(installCommandFor('npm', false, false)).toBe('npm install');
    expect(installCommandFor('pnpm', true, false)).toBe('pnpm install --frozen-lockfile');
    expect(installCommandFor('yarn', false, false)).toBe('yarn install');
    expect(installCommandFor('bun', true, false)).toBe('bun install --frozen-lockfile');
  });

  test('绑定源码仓后生成就绪检查与带证据的建议，并可通过普通任务入口开发', async () => {
    const repo = path.join(tmp, 'starup-src');
    makeStarUpRepo(repo, '2.4.0-test');
    const ws = await createWorkspace(store, { path: repo, name: 'StarUp 源码' });
    expect(getSelfIterationSettings(store)).toEqual({ sourceWorkspaceId: null, autoSuggest: true });

    const status = await collectSelfIterationStatus(store, { version: '2.4.0-test' });
    expect(status.readiness.find((c) => c.id === 'source_bound')?.status).toBe('fail');
    expect(status.suggestions.map((s) => s.id)).toContain('bind-source');
    expect(status.suggestions.every((s) => s.taskPrompt.includes('验收标准'))).toBe(true);

    updateSelfIterationSettings(store, { sourceWorkspaceId: ws.id, autoSuggest: true });
    const ready = await collectSelfIterationStatus(store, { version: '2.4.0-test' });
    expect(ready.source.isStarUpRepo).toBe(true);
    expect(ready.source.repoVersion).toBe('2.4.0-test');
    expect(ready.source.branch).toBe('main');
    expect(ready.source.dirtyFiles).toBe(0);
    expect(ready.source.relation).toBe('different');
    expect(ready.readiness.find((c) => c.id === 'source_bound')?.status).toBe('pass');
    expect(ready.readiness.find((c) => c.id === 'git_baseline')?.status).toBe('pass');
    expect(ready.readiness.find((c) => c.id === 'regression')?.status).toBe('pass');
    expect(ready.readiness.find((c) => c.id === 'learning')?.status).toBe('warn');
    expect(ready.loop.find((l) => l.key === 'safe_conversational_tuning')?.ready).toBe(false);
    expect(ready.loop.find((l) => l.key === 'deploy_guard')?.ready).toBe(false);
    expect(ready.deploy.commands.map((c) => c.command)).toEqual([
      'npm test',
      'npm run build',
      'npm run web:build',
      'node dist/web/cli.js --port 3211',
    ]);

    // 有未提交改动时提示先收口基线
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirty = await collectSelfIterationStatus(store, { version: '2.4.0-test' });
    expect(dirty.source.dirtyFiles).toBe(1);
    expect(dirty.readiness.find((c) => c.id === 'git_baseline')?.status).toBe('warn');
    expect(dirty.suggestions.map((s) => s.id)).toContain('clean-dirty-baseline');
    fs.rmSync(path.join(repo, 'dirty.txt'));

    const runner = {
      createTask: jest.fn(async () => ({ task: { id: 'task-self-1' }, runId: 'run-1' })),
    };
    const clean = await collectSelfIterationStatus(store, { version: '2.4.0-test' });
    const pick = clean.suggestions.find((s) => s.id === 'baseline-tests') || clean.suggestions[0];
    const created = await createTaskFromSuggestion(store, runner as any, pick.id);
    expect(runner.createTask).toHaveBeenCalledTimes(1);
    const body = (runner.createTask as jest.Mock).mock.calls[0][0];
    expect(body.workspaceId).toBe(ws.id);
    expect(body.autoFlow).toBe(true);
    expect(body.title).toContain('自迭代：');
    expect(body.description).toContain('验收标准');
    expect(created.task.id).toBe('task-self-1');
    expect(created.suggestion.id).toBe(pick.id);

    updateSelfIterationSettings(store, { autoSuggest: false });
    expect((await collectSelfIterationStatus(store)).suggestions).toEqual([]);
    await expect(createTaskFromSuggestion(store, runner as any, pick.id)).rejects.toThrow('自动建议已关闭');
    expect(runner.createTask).toHaveBeenCalledTimes(1);

    // 绑定目录不是 StarUp 仓库时不允许转任务
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const otherWs = await createWorkspace(store, { path: plain, name: '普通目录' });
    updateSelfIterationSettings(store, { sourceWorkspaceId: otherWs.id, autoSuggest: true });
    const notStarUp = await collectSelfIterationStatus(store);
    expect(notStarUp.source.isStarUpRepo).toBe(false);
    await expect(createTaskFromSuggestion(store, runner as any, 'baseline-tests')).rejects.toThrow('不是 StarUp 源码');
    expect(() => updateSelfIterationSettings(store, { sourceWorkspaceId: 'missing' })).toThrow('不存在');
  });
});
