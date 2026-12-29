#!/usr/bin/env node
/* StarUp 性能基准：生成可重复的合成数据集（独立数据目录），启动真实 Web 进程，测首响与只读 API 吞吐。
 * 用法：node scripts/bench-web.cjs --data D:\\dsh-space\\bench\\data-baseline --out D:\\dsh-space\\bench\\baseline.json
 * 仅写入 --data / --out 指定的位置，不触碰用户真实数据库。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const dataDir = path.resolve(arg('--data', path.join(process.env.TEMP || '.', 'starup-bench-data')));
const outFile = arg('--out', '');
const TASKS = Number(arg('--tasks', '400'));
const PORT = Number(arg('--port', '3299'));
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.resolve(__dirname, '..');
const { WebStore } = require(path.join(ROOT, 'dist', 'web', 'store.js'));
const Database = require(path.join(ROOT, 'dist', 'core', 'persistence', 'sqlite.js')).default;

function seed() {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  new WebStore(dataDir); // 正常迁移 + 内置种子
  const db = new Database(path.join(dataDir, 'web.db'));
  const now = Date.now();
  const wsDir = path.join(dataDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const agent = db.prepare("SELECT id, name, icon, color FROM agents WHERE id='builtin-assistant'").get()
    || db.prepare('SELECT id, name, icon, color FROM agents LIMIT 1').get();
  if (!agent) throw new Error('no seeded agent');
  const board = db.prepare('SELECT id FROM boards ORDER BY builtin DESC, created_at ASC LIMIT 1').get();
  if (!board) throw new Error('no seeded board');
  const wsId = 'bench-workspace';
  db.prepare('DELETE FROM workspaces WHERE id = ?').run(wsId);
  db.prepare('INSERT INTO workspaces (id, name, path, base_branch, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(wsId, '基准工作区', wsDir, 'main', '#6c8cff', now, now);

  const insSession = db.prepare(`INSERT INTO sessions (id, kind, title, description, workspace_id, workspace_path, agent_id, agent_name, agent_icon, agent_color,
    cwd, isolation, git_mode, branch, base_branch, worktree_id, model_config_id, model_id, task_status, task_order, status_changed_at, board_id, auto_flow,
    parent_task_id, plan_step_id, created_at, updated_at, last_message_at, archived_at)
    VALUES (@id,@kind,@title,@description,@workspaceId,@workspacePath,@agentId,@agentName,@agentIcon,@agentColor,
    @cwd,1,'worktree',@branch,'main',NULL,NULL,NULL,@taskStatus,@order,@at,@boardId,1,NULL,NULL,@at,@at,@at,NULL)`);
  const insPlan = db.prepare(`INSERT INTO task_plans (task_id, summary, status, pause_reason, pause_kind, error, run_count, version, approved_at, accepted_at, rework_count, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insStep = db.prepare(`INSERT INTO plan_steps (id, task_id, seq, title, description, instruction, agent_id, depends_on, acceptance, status, attempts, output, error, session_id, started_at, finished_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)`);
  const insMsg = db.prepare(`INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, created_at, run_id, stopped, is_error, position) VALUES (?,?,?,?,?,?,?,?,0,0,?)`);
  const insEvent = db.prepare(`INSERT INTO task_events (id, task_id, seq, type, phase, actor_kind, actor_name, title, detail, status, parent_id, run_id, started_at, ended_at, artifact_id, payload)
    VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,NULL,'{}')`);
  const insRun = db.prepare(`INSERT INTO task_runs (id, task_id, step_id, stage_id, agent_id, kind, status, session_id, error, summary, started_at, finished_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?,?)`);
  const insArt = db.prepare(`INSERT INTO task_artifacts (id, task_id, step_id, stage_id, type, title, content, created_at) VALUES (?,?,?,?,?,?,?,?)`);
  const insApproval = db.prepare(`INSERT INTO approvals (id, task_id, session_id, run_id, agent_name, tool_name, action_key, category, title, detail, target, effect, risk, status, decision_note, created_at, decided_at)
    VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?,?, 'pending', '', ?, NULL)`);
  const insSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');

  const phases = ['delivered', 'accept', 'running', 'plan_review'];
  const tx = db.transaction(() => {
    for (let i = 0; i < TASKS; i++) {
      const id = `bench-task-${String(i).padStart(4, '0')}`;
      const phase = phases[i % phases.length];
      const at = now - (TASKS - i) * 120000;
      let taskStatus = 'in_progress';
      let planStatus = 'running', pauseKind = null, pauseReason = null;
      let approvedAt = at + 5000, acceptedAt = null, reworkCount = 0;
      if (phase === 'delivered') { taskStatus = 'done'; planStatus = 'completed'; acceptedAt = at + 60000; }
      else if (phase === 'accept') { taskStatus = 'done'; planStatus = 'completed'; }
      else if (phase === 'plan_review') { taskStatus = 'todo'; planStatus = 'paused'; pauseKind = 'plan_review'; pauseReason = '计划待确认'; approvedAt = null; }
      else { pauseKind = i % 20 === 0 ? 'step_failed' : null; if (pauseKind) pauseReason = '合成失败用例'; }
      insSession.run({ id, kind: 'task', title: `基准任务 ${i + 1}`, description: '用于性能压测的合成任务', workspaceId: wsId, workspacePath: wsDir,
        agentId: agent.id, agentName: agent.name, agentIcon: agent.icon || '🤖', agentColor: agent.color || '#6c8cff', cwd: wsDir,
        branch: `starup/bench-${i}`, taskStatus, order: i, at, boardId: board.id });
      insPlan.run(id, '合成计划摘要', planStatus, pauseReason, pauseKind, null, 2, 2, approvedAt, acceptedAt, reworkCount, at, at + 30000);
      for (let s = 0; s < 6; s++) {
        const status = phase === 'delivered' || phase === 'accept' ? 'completed' : s < 2 ? 'completed' : s === 2 && phase === 'running' ? 'running' : 'pending';
        insStep.run(`${id}-s${s}`, id, s, `步骤 ${s + 1}：实现模块 ${s}`, '描述', '完成实现并运行测试', agent.id, '[]', '[]', status, 1, s < 2 ? '已完成' : null, null, status === 'running' ? at + 20000 : null, status === 'completed' ? at + 10000 : null, at + 30000);
      }
      for (let m = 0; m < 24; m++) {
        insMsg.run(`${id}-m${m}`, id, m % 3 === 0 ? 'user' : 'assistant', `消息 ${m}：${'实现与测试记录 '.repeat(8)}`, null, null, at + m * 1000, null, m);
      }
      for (let e = 0; e < 80; e++) {
        const status = e % 5 === 0 ? 'error' : e % 2 === 0 ? 'success' : 'info';
        insEvent.run(`${id}-e${e}`, id, e + 1, ['task_created', 'plan_submitted', 'plan_approved', 'step_started', 'step_finished', 'tool_call'][e % 6], ['system', 'plan', 'execute', 'verify'][e % 4], 'system', e % 3 === 0 ? '总控助手' : '编排器', `过程事件 ${e + 1}`, '合成事件详情'.repeat(4), status, at + e * 500, e % 2 === 0 ? at + e * 500 + 100 : null);
      }
      insSetting.run(`task_events_projected:${id}`, '1');
      for (let r = 0; r < 4; r++) insRun.run(`${id}-r${r}`, id, `${id}-s${r}`, 'in_progress', agent.id, r === 3 ? 'review' : 'step', 'completed', '合成摘要', at + r * 5000, at + r * 5000 + 3000);
      insArt.run(`${id}-a0`, id, null, null, 'review', '验证结论：通过', '全部检查通过，未发现阻塞问题。', at + 25000);
      insArt.run(`${id}-a1`, id, null, null, 'note', '实现说明', '模块实现与测试覆盖说明。', at + 20000);
      if (i % 10 === 0 && phase === 'running') {
        insApproval.run(`bench-approval-${i}`, id, id, agent.name, 'exec_command', 'exec:shell', 'exec', '请求执行命令', 'npm test', 'npm test', '执行测试', 'low', at + 10000);
      }
    }
  });
  tx();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
}

async function waitFor(url, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return Date.now() - start;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`server did not start within ${timeoutMs}ms`);
}

async function timeRequest(url, iterations) {
  // warmup
  for (let i = 0; i < 2; i++) { const r = await fetch(BASE + url); await r.arrayBuffer(); }
  const samples = [];
  let bytes = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint();
    const res = await fetch(BASE + url);
    const buf = await res.arrayBuffer();
    const t1 = process.hrtime.bigint();
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    samples.push(Number(t1 - t0) / 1e6);
    bytes += buf.byteLength;
  }
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return { url, iterations, meanMs: +mean.toFixed(2), p50Ms: +samples[Math.floor(samples.length / 2)].toFixed(2), minMs: +samples[0].toFixed(2), maxMs: +samples[samples.length - 1].toFixed(2), rps: +(1000 / mean).toFixed(2), avgBytes: Math.round(bytes / samples.length) };
}

// 条件请求（ETag / If-None-Match）基准：轮询端拿上次响应的 ETag 复验，无变化时服务端回 304 空体。
async function timeConditional(url, iterations) {
  let etag = '';
  for (let i = 0; i < 2; i++) {
    const r = await fetch(BASE + url);
    await r.arrayBuffer();
    etag = r.headers.get('etag') || etag;
  }
  if (!etag) return { url, error: 'no ETag header' };
  const samples = [];
  let status = 0;
  let bytes = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint();
    const res = await fetch(BASE + url, { headers: { 'If-None-Match': etag } });
    const buf = await res.arrayBuffer();
    const t1 = process.hrtime.bigint();
    status = res.status;
    samples.push(Number(t1 - t0) / 1e6);
    bytes += buf.byteLength;
  }
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return { url, iterations, status, meanMs: +mean.toFixed(2), p50Ms: +samples[Math.floor(samples.length / 2)].toFixed(2), minMs: +samples[0].toFixed(2), maxMs: +samples[samples.length - 1].toFixed(2), rps: +(1000 / mean).toFixed(2), avgBytes: Math.round(bytes / samples.length) };
}

async function main() {
  if (!fs.existsSync(path.join(dataDir, 'web.db'))) {
    console.log(`[bench] seeding ${TASKS} tasks -> ${dataDir}`);
    seed();
  }
  const startedAt = process.hrtime.bigint();
  const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'web', 'cli.js'), '--port', String(PORT), '--data-dir', dataDir], {
    cwd: ROOT,
    env: { ...process.env, STARUP_DISABLE_SCHEDULES: '1', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  try {
    const healthWait = await waitFor(`${BASE}/api/health`, 60000);
    const health = await (await fetch(`${BASE}/api/health`)).json();
    const startupMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const endpoints = [
      '/api/health', '/api/tasks', '/api/sessions', '/api/boards', '/api/inbox', '/api/metrics',
      '/api/tasks/bench-task-0000/workflow', '/api/sessions/bench-task-0000', '/api/tasks/bench-task-0000/events?after=75',
      '/api/agents', '/api/workspaces', '/api/settings',
    ];
    const iterations = Number(arg('--iterations', '9'));
    const results = [];
    for (const url of endpoints) results.push(await timeRequest(url, iterations));
    const suiteMs = results.reduce((s, r) => s + r.meanMs, 0);
    let conditional = null;
    if (process.argv.includes('--conditional')) {
      const conditionalResults = [];
      for (const url of ['/api/tasks', '/api/sessions']) conditionalResults.push(await timeConditional(url, iterations));
      const ok = conditionalResults.filter((r) => !r.error);
      conditional = {
        endpoints: ok.length,
        sumMeanMs: +ok.reduce((s, r) => s + r.meanMs, 0).toFixed(2),
        allNotModified: ok.length === 2 && ok.every((r) => r.status === 304 && r.avgBytes === 0),
        results: conditionalResults,
      };
    }
    const report = {
      label: arg('--label', 'run'),
      measuredAt: new Date().toISOString(),
      node: process.version,
      dataset: { tasks: TASKS, messagesPerTask: 24, eventsPerTask: 80, plans: 1, stepsPerTask: 6, runsPerTask: 4, artifactsPerTask: 2, approvals: Math.ceil(TASKS / 10 / 4) },
      startup: { spawnToHealthMs: +startupMs.toFixed(1), healthWaitMs: healthWait },
      health,
      suite: { endpoints: results.length, sumMeanMs: +suiteMs.toFixed(2), requestsPerSecond: +(1000 / suiteMs).toFixed(2) },
      endpoints: results,
      ...(conditional ? { conditional } : {}),
    };
    if (outFile) { fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true }); fs.writeFileSync(path.resolve(outFile), JSON.stringify(report, null, 2)); }
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error('benchmark failed:', err && err.message);
    console.error(log.slice(-3000));
    process.exitCode = 1;
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 150));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
