/**
 * StarUp 2.4 可分享验收单：从现有计划、步骤、验证评审、改动、检查点、事件和用量聚合。
 * 只读聚合，不改任务状态；分享时生成不可变快照，通过随机 token 在只读页面查看。
 * HTML 为自包含静态文档：所有用户/模型文本先转义，不加载外部脚本与资源。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { WebStore } from './store';
import {
  AcceptanceBrowserEvidence,
  AcceptanceReport,
  AcceptanceReportShare,
  NotFoundError,
  TaskArtifact,
  TaskEvent,
  VerificationFinding,
} from './types';
import { readEvidenceScreenshot } from './browserEvidence';
import { reviewPassed } from './taskEvents';
import { stripReviewGradesBlock } from './reviewCriteria';
import { parseVerificationRecord, stripVerificationBlock, unresolvedImportant } from './verificationRecord';
import { isFailurePause } from './taskPhase';
import { sessionGitStatus } from './workspaces';
import { execGit } from './git';

export interface ReportOrchestratorLike {
  getWorkflow(taskId: string): any;
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(t: number | null | undefined): string {
  if (!t) return '—';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

function excerpt(text: string | null | undefined, max = 360): string {
  const t = String(text ?? '').replace(/\r/g, '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function mdCell(v: unknown): string {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** 结构化验证记录里的严重度中文标签。 */
function findingSeverityLabel(s: VerificationFinding['severity']): string {
  if (s === 'important') return '重要';
  if (s === 'nit') return '提示';
  return '历史遗留';
}

/** 结构化验证记录里的处置状态中文标签（已驳回附带理由）。 */
function findingDispositionLabel(f: VerificationFinding): string {
  if (f.disposition === 'fixed') return '已修复';
  if (f.disposition === 'disputed') return `已驳回${f.dispositionNote ? `：${f.dispositionNote}` : ''}`;
  return '未解决';
}

async function worktreeDiffStats(cwd: string): Promise<{ insertions: number; deletions: number }> {
  let insertions = 0;
  let deletions = 0;
  try {
    // 两个只读 git 探测并行，省掉一次子进程往返（Windows 上约 100ms）。
    const [r, untracked] = await Promise.all([
      execGit(cwd, ['diff', '--numstat', 'HEAD'], { timeoutMs: 15000, allowFailure: true }),
      execGit(cwd, ['ls-files', '--others', '--exclude-standard'], { timeoutMs: 15000, allowFailure: true }),
    ]);
    if (r.code === 0) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length >= 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
          insertions += Number(parts[0]);
          deletions += Number(parts[1]);
        }
      }
    }
    // 未跟踪文本文件不在 git diff 中，至少把行数并入新增量，便于验收时判断规模。
    if (untracked.code === 0) {
      for (const rel of untracked.stdout.split(/\r?\n/).filter((x) => x.trim()).slice(0, 80)) {
        try {
          const buf = fs.readFileSync(require('path').join(cwd, rel));
          if (buf.length > 2 * 1024 * 1024 || buf.includes(0)) continue;
          insertions += buf.toString('utf8').split(/\r?\n/).length;
        } catch {
          /* 忽略无法读取的未跟踪项 */
        }
      }
    }
  } catch {
    /* 无 HEAD 或 git 不可用时只展示文件清单 */
  }
  return { insertions, deletions };
}

const HUMAN_EVENT_TYPES = new Set([
  'plan_approved',
  'plan_edited',
  'accepted',
  'rework_requested',
  'instruction_added',
  'approval_decided',
  'cancelled',
  'resumed',
  'plan_regenerated',
]);

/** 构建验收单数据模型与 HTML / Markdown 快照。 */
export async function buildAcceptanceReport(
  store: WebStore,
  orchestrator: ReportOrchestratorLike,
  taskId: string,
  now = Date.now()
): Promise<AcceptanceReport> {
  const row = store.getSessionRow(taskId);
  if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
  const wf = orchestrator.getWorkflow(taskId);
  const plan = wf.plan ?? null;
  const steps: any[] = wf.steps ?? [];
  const artifacts: TaskArtifact[] = wf.artifacts ?? [];
  const events: TaskEvent[] = store.listTaskEvents(taskId);
  const ws = row.workspaceId ? store.getWorkspaceRow(row.workspaceId) : null;

  let changes: AcceptanceReport['changes'] = {
    available: false,
    branch: row.branch ?? null,
    dirtyFiles: [],
    fileCount: 0,
    insertions: 0,
    deletions: 0,
    note: '工作区目录不存在或无法读取 Git 状态',
  };
  try {
    const cwdReady = !!row.cwd && fs.existsSync(row.cwd);
    const [status, stats] = await Promise.all([
      sessionGitStatus(store, row),
      cwdReady ? worktreeDiffStats(row.cwd) : Promise.resolve({ insertions: 0, deletions: 0 }),
    ]);
    const dirtyFiles = status.isRepo ? status.changedFiles : [];
    changes = {
      available: status.isRepo,
      branch: status.currentBranch ?? row.branch ?? null,
      dirtyFiles,
      fileCount: dirtyFiles.length,
      insertions: stats.insertions,
      deletions: stats.deletions,
      note: !status.isRepo
        ? '当前任务目录不是 Git 仓库，无法列出文件级改动。'
        : dirtyFiles.length === 0
          ? '工作区没有未提交的改动（改动可能已提交，或任务为纯对话/分析）。'
          : `检测到 ${dirtyFiles.length} 个未提交的改动文件（+${stats.insertions} / -${stats.deletions}）。`,
    };
  } catch {
    /* 保留默认说明 */
  }

  const reviewArts = artifacts.filter((a) => a.type === 'review');
  const reviews: AcceptanceReport['reviews'] = reviewArts.map((a) => {
    // 新格式：review 产物末尾带结构化验证记录（轮次 / 结论 / findings / 实际运行过的命令）。
    const record = parseVerificationRecord(a.content);
    if (record) {
      const summary = excerpt(record.summary || stripVerificationBlock(a.content), 300);
      return {
        title: a.title,
        passed: record.passed,
        summary,
        createdAt: a.createdAt,
        round: record.round,
        findings: record.findings,
        commands: record.commands,
      };
    }
    // 旧任务没有结构化块：沿用标题判断 + 逐条验收结果块剥离后的正文摘要。
    const passed = reviewPassed(a);
    let summary = '';
    try {
      const parsed = JSON.parse(stripReviewGradesBlock(a.content));
      summary = typeof parsed?.summary === 'string' ? parsed.summary : typeof parsed?.message === 'string' ? parsed.message : '';
    } catch {
      summary = excerpt(stripReviewGradesBlock(a.content), 300);
    }
    if (!summary) summary = excerpt(stripReviewGradesBlock(a.content), 300);
    return { title: a.title, passed, summary, createdAt: a.createdAt };
  });
  const reviewRuns = (wf.runs ?? []).filter((r: any) => r.kind === 'review').length;
  const testEvents = events.filter((e) => e.type === 'test_result');
  const lastTest = testEvents.slice().sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0];

  const usageRows = store.listUsageByTaskOrSession(taskId);
  const usage = usageRows.length
    ? {
        calls: usageRows.length,
        totalTokens: usageRows.reduce((n: number, u: any) => n + Number(u.totalTokens || 0), 0),
        costUsd: usageRows.reduce((n: number, u: any) => n + Number(u.costUsd || 0), 0),
        unpricedCalls: usageRows.filter((u: any) => u.priced === false).length,
      }
    : null;

  // 浏览器验收证据：步骤 id 对回序号/标题，截图由本机只读接口提供；分享时再内嵌为 data URI。
  const stepById = new Map<string, any>();
  for (const s of steps) if (s?.id) stepById.set(s.id, s);
  const browserEvidence: AcceptanceBrowserEvidence[] = store.listBrowserEvidenceByTask(taskId).map((e) => {
    const linked = e.stepId ? stepById.get(e.stepId) : null;
    const hasShot = !!e.screenshotFile && !!readEvidenceScreenshot(store.dataDir, e);
    return {
      id: e.id,
      taskId: e.taskId,
      stepId: e.stepId,
      stepSeq: linked?.seq ?? null,
      stepTitle: linked?.title ?? null,
      url: e.url,
      finalUrl: e.finalUrl,
      title: e.title,
      status: e.status,
      consoleErrors: e.consoleErrors,
      networkFailures: e.networkFailures,
      error: e.error,
      createdAt: e.createdAt,
      screenshotUrl: hasShot ? `/api/evidence/${encodeURIComponent(e.id)}/screenshot` : null,
    };
  });

  const computedSteps: AcceptanceReport['steps'] = steps.map((s: any) => ({
    seq: s.seq,
    title: s.title,
    status: s.status,
    attempts: s.attempts ?? 0,
    durationMs: s.startedAt ? (s.finishedAt ?? now) - s.startedAt : null,
    outputExcerpt: excerpt(s.output || (s.status === 'pending' ? '' : s.instruction || s.description || ''), 400),
    error: s.error ?? null,
  }));
  const checkpoints = (wf.checkpoints ?? []).map((c: any) => ({
    id: c.id,
    label: c.label,
    kind: c.kind,
    commit: c.commit,
    completedThrough: c.completedThrough,
    createdAt: c.createdAt,
  }));
  const failures = events
    .filter((e) => e.status === 'failed')
    .map((e) => ({ title: e.title, detail: excerpt(e.detail, 360), at: e.endedAt ?? e.startedAt }));
  const humanDecisions = events
    .filter((e) => e.actorKind === 'user' && HUMAN_EVENT_TYPES.has(e.type))
    .map((e) => ({ title: e.title, detail: excerpt(e.detail, 300), at: e.endedAt ?? e.startedAt }));
  const failedSteps = computedSteps.filter((s) => s.status === 'failed' || s.status === 'blocked');
  const passedCount = reviews.filter((r) => r.passed).length;
  const failedCount = reviews.filter((r) => !r.passed).length;

  const risks: string[] = [];
  if (failedCount > 0) risks.push(`${failedCount} 次验证评审未通过，请核对未解决问题后再验收。`);
  // 结构化验证记录里仍有未解决的重要问题：单独提示轮次与数量（与上面的未通过次数提示互补）。
  const latestUnresolvedReview = [...reviews].reverse().find((r) => unresolvedImportant(r.findings ?? []).length > 0);
  if (latestUnresolvedReview) {
    const unresolvedCount = unresolvedImportant(latestUnresolvedReview.findings ?? []).length;
    const roundLabel = latestUnresolvedReview.round ? `第 ${latestUnresolvedReview.round} 轮` : '最近一轮';
    risks.push(`${roundLabel}验证仍有 ${unresolvedCount} 项未解决的重要问题。`);
  }
  // 已验收但交付尚未闭环（delivering：提交/合并/冲突自动处理/交付失败待处理）。
  const acceptedInDelivery = wf.phase === 'delivering' && plan?.acceptedAt != null;
  if (reviewArts.length === 0 && (wf.phase === 'awaiting_acceptance' || wf.phase === 'delivered' || acceptedInDelivery)) {
    risks.push('没有找到验证评审记录：本次交付未经过独立验证者检查，请自行运行测试并核对改动。');
  }
  if (failedSteps.length > 0) risks.push(`${failedSteps.length} 个步骤处于失败/阻塞状态：${failedSteps.map((s) => `#${s.seq} ${s.title}`).join('、')}。`);
  if (wf.phase === 'cancelled') risks.push('任务已取消，交付物可能不完整，不应作为正式交付使用。');
  if (plan && (isFailurePause(plan.pauseKind) || plan.status === 'failed')) {
    risks.push(`任务执行中断：${String(plan.error || plan.pauseReason || '请查看失败步骤与事件记录')}`);
  }
  if (!acceptedInDelivery && wf.phase !== 'delivered' && wf.phase !== 'awaiting_acceptance' && wf.phase !== 'cancelled') {
    risks.push(`任务当前仍在「${wf.phaseLabel || wf.phase}」，尚未形成可验收交付。`);
  }
  if (changes.available && changes.fileCount === 0 && reviewArts.length === 0) {
    risks.push('没有检测到未提交改动，也没有验证记录：请确认是否只在对话中给了建议而未真正改代码。');
  }
  if ((plan?.reworkCount ?? 0) > 0) risks.push(`已返工 ${plan.reworkCount} 次，说明首次交付未满足验收标准。`);
  if (usage === null) risks.push('没有用量账本记录：可能未调用模型，或任务由其他入口创建。');
  const failedEvidence = browserEvidence.filter((e) => e.status === 'failed');
  if (failedEvidence.length > 0) {
    risks.push(`有 ${failedEvidence.length} 项浏览器验收证据未通过，请查看页面错误、控制台错误与失败请求。`);
  }

  let conclusion: string;
  if (wf.phase === 'delivered') {
    conclusion =
      failedCount > 0
        ? `已标记交付，但仍存在 ${failedCount} 次未通过的验证记录；请优先核对风险项。`
        : reviewArts.length > 0
          ? '已验收交付：计划步骤、改动与验证结论均已归档，可用于验收与复盘。'
          : '已标记交付，但缺少验证评审记录；建议补充人工核对。';
  } else if (acceptedInDelivery) {
    conclusion =
      wf.delivery?.status === 'failed'
        ? '已验收，但交付未完成（提交/合并失败或合并冲突未解决）；请在任务中处理交付，交付闭环后才算完成。'
        : '已验收，交付进行中（提交/合并到基线或自动解决合并冲突中）；交付闭环后才算完成。';
  } else if (wf.phase === 'awaiting_acceptance') {
    conclusion =
      failedCount > 0
        ? `开发流程已结束，但存在 ${failedCount} 次未通过的验证记录；不建议直接接受交付。`
        : reviewArts.length > 0
          ? '开发与验证已完成，等待你验收。确认改动与验证结论后接受交付，或打回重做。'
          : '开发步骤已完成，但尚未经过独立验证，等待你核对后决定是否验收。';
  } else if (wf.phase === 'cancelled') {
    conclusion = '任务已取消，未交付。';
  } else if (wf.phase === 'plan_review' && plan?.pauseKind === 'plan_review') {
    conclusion = '计划已生成，等待你确认后才会开始执行。';
  } else {
    conclusion = `任务当前在「${wf.phaseLabel || wf.phase}」，尚未完成交付，此单仅作当前进度快照。`;
  }
  const doneSteps = steps.filter((s: any) => s.status === 'completed' || s.status === 'skipped').length;

  const report: AcceptanceReport = {
    taskId,
    generatedAt: now,
    title: `验收单 · ${row.title}`,
    taskSummary: excerpt(plan?.summary || row.description || '（无任务描述）', 2000),
    phase: wf.phase,
    phaseLabel: wf.phaseLabel || wf.phase,
    workspaceName: ws?.name ?? '未知工作区',
    branch: changes.branch ?? row.branch ?? null,
    baseBranch: row.baseBranch ?? null,
    isolation: row.gitMode === 'worktree' ? 'worktree' : 'direct',
    plan: plan
      ? {
          version: plan.version ?? 1,
          summary: excerpt(plan.summary || '', 4000),
          status: plan.status,
          stepsTotal: steps.length,
          stepsCompleted: doneSteps,
          acceptedAt: plan.acceptedAt ?? null,
          reworkCount: plan.reworkCount ?? 0,
        }
      : null,
    steps: computedSteps,
    reviews,
    verification: {
      reviewRuns,
      reviewsPassed: passedCount,
      reviewsFailed: failedCount,
      testsRun: testEvents.length,
      testFailures: testEvents.filter((e) => e.status === 'failed').length,
      lastTestAt: lastTest ? lastTest.endedAt ?? lastTest.startedAt : null,
    },
    changes,
    artifacts: artifacts
      .filter((a) => a.type !== 'review')
      .map((a) => ({ id: a.id, type: a.type, title: a.title, excerpt: excerpt(a.content, 500), createdAt: a.createdAt })),
    checkpoints,
    events: { total: events.length, failures: failures.slice(0, 30), humanDecisions: humanDecisions.slice(0, 30) },
    usage,
    browserEvidence,
    risks,
    conclusion,
  };
  report.contentMarkdown = renderAcceptanceMarkdown(report);
  report.contentHtml = renderAcceptanceHtml(report);
  return report;
}

export function renderAcceptanceMarkdown(r: AcceptanceReport): string {
  const lines: string[] = [];
  lines.push(`# ${r.title}`);
  lines.push('');
  lines.push(`> 生成时间：${fmtTime(r.generatedAt)} · 当前阶段：${r.phaseLabel} · 工作区：${r.workspaceName} · 分支：${r.branch ?? '—'}（来源 ${r.baseBranch ?? '—'}，${r.isolation === 'worktree' ? '独立 worktree' : '直接工作区'}）`);
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  lines.push(r.conclusion);
  lines.push('');
  if (r.risks.length) {
    lines.push('### 需要留意');
    lines.push('');
    for (const risk of r.risks) lines.push(`- ${risk}`);
    lines.push('');
  }
  lines.push('## 任务摘要');
  lines.push('');
  lines.push(r.taskSummary || '（无）');
  lines.push('');
  lines.push('## 计划完成度');
  lines.push('');
  if (r.plan) {
    lines.push(`- 计划 v${r.plan.version} · 状态 ${r.plan.status} · 已完成 ${r.plan.stepsCompleted}/${r.plan.stepsTotal} 步 · 返工 ${r.plan.reworkCount} 次`);
    if (r.plan.acceptedAt) lines.push(`- 验收通过时间：${fmtTime(r.plan.acceptedAt)}`);
  } else {
    lines.push('- 尚未生成执行计划（任务未进入自动开发流程）。');
  }
  lines.push('');
  lines.push('## 步骤');
  lines.push('');
  if (r.steps.length) {
    lines.push(`| 步骤 | 标题 | 状态 | 尝试 | 耗时 | 输出摘要 |`);
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const s of r.steps) {
      lines.push(`| #${s.seq} | ${mdCell(s.title)} | ${s.status} | ${s.attempts} | ${fmtDuration(s.durationMs)} | ${mdCell(s.error ? `失败：${s.error}` : s.outputExcerpt)} |`);
    }
  } else lines.push('（暂无步骤）');
  lines.push('');
  lines.push('## 验证结论');
  lines.push('');
  lines.push(`- 验证运行 ${r.verification.reviewRuns} 次 · 通过 ${r.verification.reviewsPassed} · 未通过 ${r.verification.reviewsFailed} · 测试记录 ${r.verification.testsRun}（失败 ${r.verification.testFailures}）`);
  if (r.reviews.length) {
    for (const rev of r.reviews) {
      const roundLabel = rev.round ? `第 ${rev.round} 轮 · ` : '';
      lines.push(`- ${roundLabel}${rev.passed ? '通过' : '未通过'} · ${rev.title}（${fmtTime(rev.createdAt)}）：${rev.summary || '—'}`);
      const cmds = rev.commands ?? [];
      if (cmds.length) {
        lines.push('  - 验证命令：');
        for (const c of cmds) {
          const code = c.exitCode === null ? '未知' : String(c.exitCode);
          lines.push(`    - \`${mdCell(c.command)}\` → 退出码 ${code}${c.evidence ? `：${mdCell(excerpt(c.evidence, 240))}` : ''}`);
        }
      }
      const findings = rev.findings ?? [];
      if (findings.length) {
        lines.push('  - 问题清单：');
        for (const f of findings) {
          const disp = mdCell(findingDispositionLabel(f));
          lines.push(`    - [${findingSeverityLabel(f.severity)} · ${disp}] ${mdCell(f.file)}:${f.line} — ${mdCell(f.title || '（未填写问题标题）')}`);
          if (f.evidence) lines.push(`      - 证据：${mdCell(excerpt(f.evidence, 300))}`);
          if (f.suggestion) lines.push(`      - 建议：${mdCell(excerpt(f.suggestion, 240))}`);
        }
      }
    }
  } else lines.push('- 暂无验证评审记录。');
  lines.push('');
  lines.push('## 浏览器验收证据');
  lines.push('');
  const evidence = r.browserEvidence ?? [];
  if (evidence.length) {
    for (const ev of evidence) {
      const where = ev.stepSeq !== null ? `步骤 #${ev.stepSeq} ${ev.stepTitle ?? ''}` : '任务级';
      lines.push(`- ${ev.status === 'passed' ? '通过' : '需关注'} · ${ev.title || ev.finalUrl || ev.url} · ${where} · ${fmtTime(ev.createdAt)}`);
      lines.push(`  - 地址：${ev.finalUrl || ev.url}${ev.screenshotUrl ? '（有截图）' : ''}`);
      if (ev.error) lines.push(`  - 采集失败：${ev.error}`);
      for (const c of ev.consoleErrors.slice(0, 10)) lines.push(`  - 控制台错误：${c}`);
      for (const n of ev.networkFailures.slice(0, 10)) {
        lines.push(`  - 网络失败：${n.status ? `HTTP ${n.status}` : n.error || '请求失败'} · ${n.url}`);
      }
    }
  } else lines.push('暂无浏览器验收证据。');
  lines.push('');
  lines.push('## 改动');
  lines.push('');
  lines.push(r.changes.note);
  if (r.changes.dirtyFiles.length) {
    lines.push('');
    for (const f of r.changes.dirtyFiles) lines.push(`- \`${f.status.trim()}\` ${f.path}`);
  }
  lines.push('');
  lines.push('## 检查点');
  lines.push('');
  if (r.checkpoints.length) {
    for (const c of r.checkpoints) lines.push(`- ${c.label} · ${c.kind} · 第 ${c.completedThrough} 步 · 提交 ${c.commit.slice(0, 10)} · ${fmtTime(c.createdAt)}`);
  } else lines.push('（暂无检查点）');
  lines.push('');
  lines.push('## 产物');
  lines.push('');
  if (r.artifacts.length) {
    for (const a of r.artifacts) lines.push(`- [${a.type}] ${a.title}：${a.excerpt.replace(/\r?\n/g, ' ')}`);
  } else lines.push('（暂无产物）');
  lines.push('');
  lines.push('## 人工决定与失败记录');
  lines.push('');
  if (r.events.humanDecisions.length) {
    for (const d of r.events.humanDecisions) lines.push(`- ${fmtTime(d.at)} · ${d.title}${d.detail ? `：${d.detail.replace(/\r?\n/g, ' ')}` : ''}`);
  } else lines.push('- 暂无人工决定记录。');
  if (r.events.failures.length) {
    lines.push('');
    lines.push('失败事件：');
    for (const d of r.events.failures.slice(0, 10)) lines.push(`- ${fmtTime(d.at)} · ${d.title}：${d.detail.replace(/\r?\n/g, ' ')}`);
  }
  lines.push('');
  lines.push('## 用量');
  lines.push('');
  lines.push(
    r.usage
      ? `- 模型调用 ${r.usage.calls} 次 · 共 ${r.usage.totalTokens} tokens · 约 $${r.usage.costUsd.toFixed(4)}${r.usage.unpricedCalls ? ` · 其中 ${r.usage.unpricedCalls} 次未定价（成本偏低）` : ''}`
      : '- 暂无用量记录'
  );
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('本验收单由 StarUp 根据任务事件、验证产物、Git 状态与用量账本自动生成；分享链接为不可变快照，不会暴露本机工作区里的原始文件。');
  return lines.join('\n');
}

export function renderAcceptanceHtml(r: AcceptanceReport): string {
  const riskHtml = r.risks.length
    ? `<section class="risks"><h2>需要留意</h2><ul>${r.risks.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>`
    : '';
  const stepRows = r.steps.length
    ? r.steps
        .map(
          (s) => `<tr><td>#${s.seq}</td><td>${esc(s.title)}</td><td><span class="tag st-${esc(s.status)}">${esc(s.status)}</span></td><td>${s.attempts}</td><td>${esc(fmtDuration(s.durationMs))}</td><td class="excerpt">${esc(s.error ? `失败：${s.error}` : s.outputExcerpt)}</td></tr>`
        )
        .join('')
    : `<tr><td colspan="6" class="muted">暂无步骤</td></tr>`;
  const reviewHtml = r.reviews.length
    ? `<ul class="review-list">${r.reviews
        .map((rev) => {
          const roundTag = rev.round ? `<span class="tag">第 ${rev.round} 轮</span> ` : '';
          const cmds = rev.commands ?? [];
          const cmdHtml = cmds.length
            ? `<ul class="review-cmds">${cmds
                .map((c) => {
                  const exitTone = c.exitCode === null ? '' : c.exitCode === 0 ? 'ok' : 'bad';
                  const exitText = c.exitCode === null ? '退出码未知' : `退出码 ${esc(c.exitCode)}`;
                  return `<li><code>${esc(c.command)}</code> <span class="tag ${exitTone}">${exitText}</span>${c.evidence ? `<p class="muted">${esc(excerpt(c.evidence, 240))}</p>` : ''}</li>`;
                })
                .join('')}</ul>`
            : '';
          const findings = rev.findings ?? [];
          const findHtml = findings.length
            ? `<ul class="review-findings">${findings
                .map((f) => {
                  const blocking = f.severity === 'important' && f.disposition === 'open';
                  const tone = blocking ? 'bad' : f.severity === 'important' ? 'ok' : '';
                  return `<li><span class="tag ${tone}">${esc(findingSeverityLabel(f.severity))} · ${esc(findingDispositionLabel(f))}</span> <code>${esc(f.file)}:${esc(f.line)}</code> <strong>${esc(f.title || '（未填写问题标题）')}</strong>${f.evidence ? `<p class="muted">证据：${esc(excerpt(f.evidence, 300))}</p>` : ''}${f.suggestion ? `<p class="muted">建议：${esc(excerpt(f.suggestion, 240))}</p>` : ''}</li>`;
                })
                .join('')}</ul>`
            : '';
          return `<li><span class="tag ${rev.passed ? 'ok' : 'bad'}">${rev.passed ? '通过' : '未通过'}</span> ${roundTag}<strong>${esc(rev.title)}</strong> <span class="muted">${esc(fmtTime(rev.createdAt))}</span><p>${esc(rev.summary || '—')}</p>${cmdHtml}${findHtml}</li>`;
        })
        .join('')}</ul>`
    : `<p class="muted">暂无验证评审记录。</p>`;
  const filesHtml = r.changes.dirtyFiles.length
    ? `<ul class="mono-list">${r.changes.dirtyFiles.map((f) => `<li><code>${esc(f.status.trim())}</code> ${esc(f.path)}</li>`).join('')}</ul>`
    : '';
  const cps = r.checkpoints.length
    ? `<ul class="mono-list">${r.checkpoints
        .map((c) => `<li><strong>${esc(c.label)}</strong> <span class="muted">${esc(c.kind)} · 第 ${c.completedThrough} 步 · ${esc(fmtTime(c.createdAt))}</span> <code>${esc(c.commit.slice(0, 10))}</code></li>`)
        .join('')}</ul>`
    : `<p class="muted">暂无检查点。</p>`;
  const arts = r.artifacts.length
    ? `<div class="artifacts">${r.artifacts
        .map((a) => `<article><h3><span class="tag">${esc(a.type)}</span> ${esc(a.title)}</h3><p>${esc(a.excerpt)}</p></article>`)
        .join('')}</div>`
    : `<p class="muted">暂无产物。</p>`;
  const decisions = r.events.humanDecisions.length
    ? `<ul>${r.events.humanDecisions.map((d) => `<li><span class="muted">${esc(fmtTime(d.at))}</span> <strong>${esc(d.title)}</strong>${d.detail ? `<p>${esc(d.detail)}</p>` : ''}</li>`).join('')}</ul>`
    : `<p class="muted">暂无人工决定记录。</p>`;
  const failures = r.events.failures.length
    ? `<h3>失败事件</h3><ul>${r.events.failures.slice(0, 15).map((d) => `<li><span class="muted">${esc(fmtTime(d.at))}</span> <strong>${esc(d.title)}</strong><p>${esc(d.detail)}</p></li>`).join('')}</ul>`
    : '';
  const usageText = r.usage
    ? `${r.usage.calls} 次模型调用 · ${r.usage.totalTokens.toLocaleString('en-US')} tokens · 约 $${r.usage.costUsd.toFixed(4)}`
    : '暂无用量记录';
  const evidence = r.browserEvidence ?? [];
  const evidenceHtml = evidence.length
    ? `<div class="evidence-grid">${evidence
        .map((ev) => {
          const issues = [
            ev.error ? `采集失败：${ev.error}` : '',
            ...ev.consoleErrors.slice(0, 12).map((c) => `控制台：${c}`),
            ...ev.networkFailures.slice(0, 12).map((n) => `网络：${n.status ? `HTTP ${n.status}` : n.error || '请求失败'} · ${n.url}`),
          ].filter(Boolean);
          const where = ev.stepSeq !== null ? `步骤 #${ev.stepSeq} ${ev.stepTitle ?? ''}` : '任务级';
          return `<article class="evidence-card ${ev.status === 'passed' ? 'ok' : 'bad'}">
            <h3><span class="tag ${ev.status === 'passed' ? 'ok' : 'bad'}">${ev.status === 'passed' ? '通过' : '需关注'}</span> ${esc(ev.title || ev.finalUrl || ev.url)}</h3>
            <p class="muted">${esc(where)} · ${esc(fmtTime(ev.createdAt))}<br><code>${esc(ev.finalUrl || ev.url)}</code></p>
            ${issues.length ? `<ul class="evidence-issues">${issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${ev.screenshotUrl ? `<a class="shot" href="${esc(ev.screenshotUrl)}" target="_blank" rel="noreferrer"><img src="${esc(ev.screenshotUrl)}" alt="浏览器验收截图"></a>` : `<p class="muted">${ev.error ? '采集失败，无截图。' : '该证据无截图。'}</p>`}
          </article>`;
        })
        .join('')}</div>`
    : `<p class="muted">暂无浏览器验收证据。</p>`;
  const planLine = r.plan
    ? `计划 v${r.plan.version} · 已完成 ${r.plan.stepsCompleted}/${r.plan.stepsTotal} 步 · 返工 ${r.plan.reworkCount} 次${r.plan.acceptedAt ? ` · 验收于 ${esc(fmtTime(r.plan.acceptedAt))}` : ''}`
    : '尚未生成执行计划';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(r.title)}</title>
<style>
:root{color-scheme:dark light}
*{box-sizing:border-box}
body{margin:0;background:#0b0e14;color:#e6e9ef;font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:940px;margin:0 auto;padding:36px 22px 64px}
.hero{border:1px solid #2a3140;border-radius:16px;padding:26px 28px;background:linear-gradient(135deg,#141a24,#0f131b)}
.kicker{font-size:12px;letter-spacing:.14em;color:#7aa2ff;text-transform:uppercase;font-weight:700}
h1{margin:8px 0 12px;font-size:25px;line-height:1.3}
h2{margin:0 0 12px;font-size:15px;color:#c7d2fe;letter-spacing:.03em}
h3{margin:16px 0 8px;font-size:14px}
.meta{display:flex;flex-wrap:wrap;gap:8px 16px;color:#9aa4b8;font-size:13px}
.tag{display:inline-block;border:1px solid #334155;border-radius:999px;padding:1px 9px;font-size:12px;white-space:nowrap}
.st-completed,.ok{color:#6ee7b7;border-color:#2f6f5d;background:#10251f}
.st-failed,.st-blocked,.bad{color:#fca5a5;border-color:#7a3333;background:#2a1414}
.st-running{color:#93c5fd;border-color:#3b5b8a;background:#132033}
.verdict{margin:18px 0;border-radius:14px;padding:18px 22px;border:1px solid #4c5b78;background:#111a2a}
.risks{margin:16px 0;border-radius:14px;padding:16px 20px;border:1px solid #7a5a22;background:#241b0d;color:#fbd38d}
.risks h2{color:#fbbf24}
.card{margin:16px 0;border:1px solid #222a37;border-radius:14px;padding:18px 20px;background:#11151d}
.muted{color:#8b95a7}
p{margin:6px 0}
.summary{white-space:pre-wrap;color:#d6dbe6}
.grid{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;margin-top:8px}
.stat{background:#0d1118;border:1px solid #222a37;border-radius:10px;padding:10px 12px}
.stat b{display:block;font-size:20px}
.stat span{font-size:12px;color:#8b95a7}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;vertical-align:top;padding:9px 8px;border-bottom:1px solid #202733}
th{color:#95a1b6;font-weight:600;font-size:12px}
.excerpt{color:#c4ccda;white-space:pre-wrap;word-break:break-word;max-width:430px}
ul{margin:6px 0;padding-left:20px}
li{margin:6px 0}
.mono-list li{word-break:break-word}
.review-list>li{margin:8px 0}
.review-cmds,.review-findings{margin:6px 0 0;padding-left:18px}
.review-cmds li,.review-findings li{margin:4px 0}
.review-cmds code,.review-findings code{overflow-wrap:anywhere}
.review-cmds p,.review-findings p{margin:2px 0 0}
code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:#a5b4fc}
.artifacts article{border-top:1px solid #202733;padding:10px 0}
.artifacts p{color:#b7c0d0;white-space:pre-wrap;margin:4px 0}
.evidence-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.evidence-card{border:1px solid #222a37;border-radius:12px;padding:12px;background:#0d1118;min-width:0}
.evidence-card h3{margin:0 0 6px;font-size:13px;overflow-wrap:anywhere}
.evidence-card .muted{overflow-wrap:anywhere}
.evidence-issues{margin:8px 0;padding:8px 10px 8px 26px;border-radius:8px;background:#241b0d;color:#fbd38d;font-size:12px;overflow-wrap:anywhere}
.shot{display:block;margin-top:8px;border:1px solid #222a37;border-radius:8px;overflow:hidden;background:#0b0e14}
.shot img{display:block;width:100%;height:auto}
footer{margin-top:26px;color:#7d8798;font-size:12px}
@media(max-width:680px){.grid{grid-template-columns:repeat(2,1fr)}.excerpt{max-width:none}.evidence-grid{grid-template-columns:1fr}}
@media print{body{background:#fff;color:#111}.hero,.card,.verdict{background:#fff;border-color:#ccc}.kicker,h2,.muted{color:#444}}
</style>
</head>
<body>
<div class="wrap">
<header class="hero">
  <div class="kicker">StarUp Acceptance Report</div>
  <h1>${esc(r.title)}</h1>
  <div class="meta">
    <span>当前阶段：<strong>${esc(r.phaseLabel)}</strong></span>
    <span>生成时间：${esc(fmtTime(r.generatedAt))}</span>
    <span>工作区：${esc(r.workspaceName)}</span>
    <span>分支：${esc(r.branch ?? '—')}${r.baseBranch ? `（来源 ${esc(r.baseBranch)}）` : ''}</span>
    <span>${r.isolation === 'worktree' ? '独立 worktree 执行' : '直接在工作区执行'}</span>
  </div>
</header>
<div class="verdict"><strong>结论</strong><p>${esc(r.conclusion)}</p></div>
${riskHtml}
<section class="card">
  <h2>任务摘要</h2>
  <div class="summary">${esc(r.taskSummary || '（无）')}</div>
  <h3>计划完成度</h3>
  <p class="muted">${esc(planLine)}</p>
</section>
<section class="card">
  <h2>验证结论</h2>
  <div class="grid">
    <div class="stat"><b>${r.verification.reviewsPassed}</b><span>通过评审</span></div>
    <div class="stat"><b>${r.verification.reviewsFailed}</b><span>未通过</span></div>
    <div class="stat"><b>${r.verification.reviewRuns}</b><span>验证运行</span></div>
    <div class="stat"><b>${r.verification.testsRun}</b><span>测试记录</span></div>
    <div class="stat"><b>${r.verification.testFailures}</b><span>测试失败</span></div>
  </div>
  <h3>验证者评审</h3>
  ${reviewHtml}
</section>
<section class="card">
  <h2>浏览器验收证据</h2>
  ${evidenceHtml}
</section>
<section class="card">
  <h2>步骤明细</h2>
  <table><thead><tr><th>#</th><th>步骤</th><th>状态</th><th>尝试</th><th>耗时</th><th>输出 / 错误摘要</th></tr></thead><tbody>${stepRows}</tbody></table>
</section>
<section class="card">
  <h2>代码改动</h2>
  <p>${esc(r.changes.note)}</p>
  <p class="muted">+${r.changes.insertions} / -${r.changes.deletions} · 共 ${r.changes.fileCount} 个文件</p>
  ${filesHtml}
</section>
<section class="card">
  <h2>检查点与回滚</h2>
  ${cps}
</section>
<section class="card">
  <h2>产物</h2>
  ${arts}
</section>
<section class="card">
  <h2>人工决定与事件</h2>
  ${decisions}
  ${failures}
</section>
<section class="card">
  <h2>用量与成本</h2>
  <p>${esc(usageText)}</p>
</section>
<footer>本验收单由 StarUp 根据任务事件、验证产物、Git 状态与用量账本自动生成。分享链接是不可变快照，不会暴露本机工作区里的原始文件。</footer>
</div>
</body>
</html>`;
}

/** 生成不可变分享快照并持久化。`url` / `path` 均指向只读查看页。 */
export function createAcceptanceReportShare(store: WebStore, report: AcceptanceReport, baseUrl = ''): AcceptanceReportShare {
  // 分享快照必须自包含：把浏览器验收截图内嵌为 data URI（最多 4 张、总计 5MB），
  // 这样只读页面不依赖本机 API，也不会把本机地址带出去。
  const MAX_SHOTS = 4;
  const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
  let shotCount = 0;
  let shotBytes = 0;
  const shareEvidence: AcceptanceBrowserEvidence[] = (report.browserEvidence ?? []).map((ev) => {
    let dataUrl: string | null = null;
    if (shotCount < MAX_SHOTS && ev.screenshotUrl) {
      const row = store.getBrowserEvidence(ev.id);
      const buf = readEvidenceScreenshot(store.dataDir, row);
      if (buf && shotBytes + buf.length <= MAX_TOTAL_BYTES) {
        dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        shotCount++;
        shotBytes += buf.length;
      }
    }
    return { ...ev, screenshotUrl: dataUrl };
  });
  const shareReport: AcceptanceReport = { ...report, browserEvidence: shareEvidence };
  const html = renderAcceptanceHtml(shareReport);
  const markdown = report.contentMarkdown ?? renderAcceptanceMarkdown(report);
  const token = crypto.randomBytes(18).toString('base64url');
  const now = Date.now();
  const id = `ar-${crypto.randomUUID()}`;
  const title = report.title;
  store.insertAcceptanceReport({ id, token, taskId: report.taskId, title, html, markdown, createdAt: now });
  const p = `/share/report/${token}`;
  return { id, token, url: `${baseUrl.replace(/\/$/, '')}${p}`, path: p, taskId: report.taskId, createdAt: now, title };
}
