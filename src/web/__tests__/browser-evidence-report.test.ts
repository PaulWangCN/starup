/**
 * 浏览器证据接入验收单：步骤关联、失败风险、只读截图接口路径、分享快照内嵌截图。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildAcceptanceReport, createAcceptanceReportShare } from '../acceptanceReport';
import { BrowserEvidence } from '../browserEvidence';
import { SessionRow } from '../types';

function taskSession(title: string, now: number): SessionRow {
  return {
    id: 'task-1',
    kind: 'task',
    title,
    description: '给登录页补充浏览器验收证据',
    workspaceId: 'ws-1',
    workspacePath: '',
    agentId: 'agent-1',
    agentName: '全栈工程师',
    agentIcon: 'code',
    agentColor: '#5b8cff',
    cwd: '',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: 1,
    statusChangedAt: now,
    boardId: null,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
  };
}

describe('浏览器证据接入验收单与分享快照', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-evidence-report-'));
    store = new WebStore(path.join(tmp, 'data'));
    store.createTask(taskSession('登录验收', 1000), 1000);
    fs.mkdirSync(path.join(store.dataDir, 'evidence', 'task-1'), { recursive: true });
    fs.writeFileSync(path.join(store.dataDir, 'evidence', 'task-1', 'be-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function insertEvidence(overrides: Partial<BrowserEvidence> = {}): void {
    store.insertBrowserEvidence({
      id: 'be-1',
      taskId: 'task-1',
      stepId: 'step-1',
      url: 'http://127.0.0.1:3217/login',
      finalUrl: 'http://127.0.0.1:3217/login',
      title: '登录页',
      status: 'passed',
      screenshotFile: 'evidence/task-1/be-1.png',
      consoleErrors: [],
      networkFailures: [],
      error: null,
      createdAt: 2000,
      ...overrides,
    });
  }

  const orchestrator = {
    getWorkflow: () => ({
      phase: 'awaiting_acceptance',
      phaseLabel: '等待验收',
      plan: { version: 1, summary: '完成登录页', status: 'awaiting_acceptance', acceptedAt: null, reworkCount: 0 },
      steps: [{ id: 'step-1', seq: 1, title: '实现登录页', status: 'completed', attempts: 1, startedAt: 1000, finishedAt: 2000, output: 'done' }],
      artifacts: [],
      checkpoints: [],
      runs: [],
    }),
  };

  test('聚合步骤信息与截图地址，失败证据计入风险', async () => {
    insertEvidence();
    insertEvidence({
      id: 'be-2',
      stepId: null,
      status: 'failed',
      screenshotFile: null,
      consoleErrors: ['TypeError: boom'],
      networkFailures: [{ url: 'http://127.0.0.1:3217/api/login', status: 500 }],
      createdAt: 3000,
    });
    const report = await buildAcceptanceReport(store, orchestrator, 'task-1', 5000);
    expect(report.browserEvidence).toHaveLength(2);
    const first = report.browserEvidence[0];
    expect(first.stepSeq).toBe(1);
    expect(first.stepTitle).toBe('实现登录页');
    expect(first.screenshotUrl).toBe('/api/evidence/be-1/screenshot');
    const second = report.browserEvidence[1];
    expect(second.stepSeq).toBeNull();
    expect(second.screenshotUrl).toBeNull();
    expect(second.consoleErrors).toEqual(['TypeError: boom']);
    expect(report.risks.some((r) => r.includes('浏览器验收证据未通过'))).toBe(true);
    expect(report.contentMarkdown).toContain('## 浏览器验收证据');
    expect(report.contentMarkdown).toContain('TypeError: boom');
    expect(report.contentHtml).toContain('/api/evidence/be-1/screenshot');
    expect(report.contentHtml).toContain('浏览器验收证据');
  });

  test('分享快照把截图内嵌为 data URI，不暴露本机证据接口', async () => {
    insertEvidence();
    const report = await buildAcceptanceReport(store, orchestrator, 'task-1', 5000);
    const share = createAcceptanceReportShare(store, report, 'http://127.0.0.1:3299');
    const stored = store.getAcceptanceReportByToken(share.token);
    expect(stored).not.toBeNull();
    expect(stored!.html).toContain('data:image/png;base64,');
    expect(stored!.html).not.toContain('/api/evidence/be-1/screenshot');
    expect(stored!.html).toContain('登录页');
  });

  test('截图文件缺失时报告不给出坏图地址', async () => {
    fs.rmSync(path.join(store.dataDir, 'evidence', 'task-1', 'be-1.png'));
    insertEvidence();
    const report = await buildAcceptanceReport(store, orchestrator, 'task-1', 5000);
    expect(report.browserEvidence[0].screenshotUrl).toBeNull();
  });
});
