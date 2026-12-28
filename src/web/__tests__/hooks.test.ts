/**
 * 工作区生命周期 Hooks（Hooks v1）测试。
 *
 * 覆盖：清单严格校验与拒绝非法清单、显式信任与指纹失效、pre/post/session 钩子的执行语义（阻止、放行、失败不阻塞、输出追加与截断、预算）、
 * 审计写入、Runner.executeOneTool / executeRun 的真实集成路径（不调用真实大模型）、以及 `/api/workspaces/:id/hooks*` 路由。
 * 所有命令都是写入临时目录的 node 小脚本（通过 sandbox.runControlledExec 受控执行），不读写真实 `.starup` 或用户目录。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import { McpManager } from '../mcp';
import { createWebApp } from '../app';
import { seedBuiltinAgents } from '../seed';
import { createProvider } from '../providers';
import { composeSystemPrompt, systemPromptSectionOrder } from '../promptAssembly';
import {
  HOOK_MAX_HOOKS,
  HOOK_MAX_MANIFEST_BYTES,
  HOOK_MANIFEST_RELATIVE_PATH,
  HooksTrustError,
  getHooksView,
  hookManifestPath,
  matchHookTool,
  readHooksManifest,
  runPostToolUseHooks,
  runPreToolUseHooks,
  runSessionEndHooks,
  runSessionStartHooks,
  setHooksTrust,
  sha256Hex,
  validateHookManifest,
} from '../hooks';
import type { SessionRow } from '../types';

const WS = 'ws-hooks-test';
const NODE_BIN = process.execPath;
const SCRIPT_DIR = 'scripts';

/** 钩子脚本共用的前置代码：读 stdin、解析 payload、追加调用日志、输出/退出辅助。 */
const PREAMBLE = [
  "const fs = require('fs');",
  "const path = require('path');",
  'const chunks = [];',
  'process.stdin.on("data", (c) => chunks.push(c));',
  'process.stdin.on("end", () => {',
  '  const raw = Buffer.concat(chunks).toString("utf8");',
  '  let payload = null;',
  '  try { payload = JSON.parse(raw); } catch (e) { payload = null; }',
  '  const appendLog = (entry) => {',
  '    try { fs.appendFileSync(path.join(process.cwd(), "hook-log.jsonl"), JSON.stringify(entry) + "\\n", "utf8"); } catch (e) {}',
  "  };",
  '  try {',
  '    run(payload, appendLog);',
  '  } catch (e) {',
  '    process.stderr.write(String((e && e.stack) || e));',
  '    process.exit(1);',
  '  }',
  '});',
].join('\n');

/** 每个脚本里的 `run(payload, appendLog)` 实现。 */
const SCRIPTS: Record<string, string> = {
  'block-json': [
    'function run(payload, appendLog) {',
    '  const input = (payload && payload.toolInput) || {};',
    '  appendLog({',
    '    tag: "block-json",',
    '    event: payload && payload.hookEvent,',
    '    id: payload && payload.hookId,',
    '    tool: payload && payload.toolName,',
    '    toolUseId: payload && payload.toolUseId,',
    '    sessionId: payload && payload.sessionId,',
    '    runId: payload && payload.runId,',
    '    taskId: payload && payload.taskId,',
    '    toolInput: input,',
    '    cwd: process.cwd(),',
    '    env: {',
    '      event: process.env.STARUP_HOOK_EVENT,',
    '      tool: process.env.STARUP_HOOK_TOOL,',
    '      hookId: process.env.STARUP_HOOK_ID,',
    '      hookName: process.env.STARUP_HOOK_NAME,',
    '      workspace: process.env.STARUP_HOOK_WORKSPACE,',
    '      sessionId: process.env.STARUP_HOOK_SESSION_ID,',
    '      runId: process.env.STARUP_HOOK_RUN_ID,',
    '      taskId: process.env.STARUP_HOOK_TASK_ID,',
    '      testApiKey: process.env.STARUP_TEST_API_KEY || null,',
    '    },',
    '  });',
    '  const target = String(input.file_path || input.path || "");',
    '  if (target === "src/protected" || target.startsWith("src/protected/")) {',
    '    process.stdout.write(JSON.stringify({ decision: "block", reason: "禁止修改受保护路径 src/protected" }));',
    '    return;',
    '  }',
    '  process.stdout.write(JSON.stringify({ decision: "allow", reason: "路径允许修改" }));',
    '}',
  ].join('\n'),
  'block-exit2': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "block-exit2", event: payload && payload.hookEvent, tool: payload && payload.toolName });',
    '  process.stderr.write("受保护路径：禁止写入\\n");',
    '  process.exit(2);',
    '}',
  ].join('\n'),
  allow: [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "allow", event: payload && payload.hookEvent, tool: payload && payload.toolName });',
    '  process.stdout.write(JSON.stringify({ decision: "allow", reason: "依赖检查通过", additionalContext: "pre 上下文：已确认 package.json 未被篡改" }));',
    '}',
  ].join('\n'),
  'pre-fail': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "pre-fail", event: payload && payload.hookEvent });',
    '  process.stderr.write("pre 检查脚本崩溃了\\n");',
    '  process.exit(1);',
    '}',
  ].join('\n'),
  'pre-timeout': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "pre-timeout", event: payload && payload.hookEvent });',
    '  setTimeout(() => {}, 60000);',
    '}',
  ].join('\n'),
  'pre-unknown': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "pre-unknown", event: payload && payload.hookEvent });',
    '  process.stdout.write(JSON.stringify({ decision: "maybe" }));',
    '}',
  ].join('\n'),
  'pre-plain': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "pre-plain", event: payload && payload.hookEvent });',
    '  process.stdout.write("依赖缓存已命中\\n");',
    '}',
  ].join('\n'),
  'pre-noop': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "pre-noop", event: payload && payload.hookEvent });',
    '}',
  ].join('\n'),
  'post-format': [
    'function run(payload, appendLog) {',
    '  appendLog({',
    '    tag: "post-format",',
    '    event: payload && payload.hookEvent,',
    '    tool: payload && payload.toolName,',
    '    toolSuccess: payload && payload.toolSuccess,',
    '    toolResult: payload && payload.toolResult,',
    '    toolInput: payload && payload.toolInput,',
    '    envTool: process.env.STARUP_HOOK_TOOL,',
    '  });',
    '  process.stdout.write("已格式化 src/app.ts（prettier 模拟输出）\\n");',
    '}',
  ].join('\n'),
  'post-json': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "post-json", event: payload && payload.hookEvent, tool: payload && payload.toolName });',
    '  process.stdout.write(JSON.stringify({ additionalContext: "post 诊断：发现 1 条 lint 警告" }));',
    '}',
  ].join('\n'),
  'post-fail': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "post-fail", event: payload && payload.hookEvent });',
    '  process.stderr.write("post lint 崩溃了\\n");',
    '  process.exit(1);',
    '}',
  ].join('\n'),
  'post-big': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "post-big", event: payload && payload.hookEvent });',
    '  process.stdout.write("A".repeat(5200));',
    '}',
  ].join('\n'),
  'post-block': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "post-block", event: payload && payload.hookEvent });',
    '  process.stdout.write(JSON.stringify({ decision: "block", reason: "不应回滚" }));',
    '}',
  ].join('\n'),
  'session-start': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "session-start", event: payload && payload.hookEvent, sessionId: payload && payload.sessionId });',
    '  process.stdout.write("本次运行提示：先读 docs/design.md 再动手。\\n");',
    '}',
  ].join('\n'),
  'session-start-block': [
    'function run(payload, appendLog) {',
    '  appendLog({ tag: "session-start-block", event: payload && payload.hookEvent });',
    '  process.stdout.write(JSON.stringify({ decision: "block", reason: "会话不能阻止" }));',
    '}',
  ].join('\n'),
  'session-end': [
    'function run(payload, appendLog) {',
    '  fs.writeFileSync(',
    '    path.join(process.cwd(), "session-end.json"),',
    '    JSON.stringify({',
    '      tag: "session-end",',
    '      event: payload && payload.hookEvent,',
    '      hookId: payload && payload.hookId,',
    '      sessionId: payload && payload.sessionId,',
    '      runId: payload && payload.runId,',
    '      taskId: payload && payload.taskId,',
    '      toolName: payload && payload.toolName,',
    '      cwd: process.cwd(),',
    '    }),',
    '    "utf8"',
    '  );',
    '  process.stdout.write("清理完成\\n");',
    '}',
  ].join('\n'),
  'session-end-fail': [
    'function run(payload, appendLog) {',
    '  fs.writeFileSync(path.join(process.cwd(), "session-end-fail.json"), JSON.stringify({ ran: true }), "utf8");',
    '  process.stderr.write("清理脚本失败\\n");',
    '  process.exit(3);',
    '}',
  ].join('\n'),
};

/** 生成调用本测试脚本的 hook command（workspace 相对路径，node 绝对路径含空格时加引号）。 */
function hookCommand(script: string): string {
  const exe = /\s/.test(NODE_BIN) ? `"${NODE_BIN}"` : NODE_BIN;
  return `${exe} ${SCRIPT_DIR}/${script}.cjs`;
}

function installScripts(work: string): void {
  const dir = path.join(work, SCRIPT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(SCRIPTS)) {
    fs.writeFileSync(path.join(dir, `${name}.cjs`), `${PREAMBLE}\n${body}\n`, 'utf8');
  }
}

function readLog(work: string): any[] {
  const file = path.join(work, 'hook-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function clearLog(work: string): void {
  fs.rmSync(path.join(work, 'hook-log.jsonl'), { force: true });
}

function writeManifest(work: string, manifest: unknown): string {
  const file = hookManifestPath(work);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2), 'utf8');
  return file;
}

type HookSpec = {
  id: string;
  name?: string;
  events: string[];
  matcher?: string;
  command: string;
  timeoutMs?: number;
  description?: string;
};

function manifestOf(hooks: HookSpec[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, hooks, ...extra };
}

/** 测试用工具级 hook 上下文。 */
function toolCtx(work: string, over: Record<string, unknown> = {}): any {
  return {
    workspaceId: WS,
    cwd: work,
    workspacePath: work,
    sessionId: 'sess-1',
    runId: 'run-1',
    taskId: 'task-1',
    toolName: 'write_file',
    toolUseId: 'call-1',
    toolInput: { path: 'src/a.ts', content: 'export const a = 1;' },
    signal: new AbortController().signal,
    ...over,
  };
}

/** 测试用会话级 hook 上下文。 */
function sessionCtx(work: string, over: Record<string, unknown> = {}): any {
  return {
    workspaceId: WS,
    cwd: work,
    workspacePath: work,
    sessionId: 'sess-1',
    runId: 'run-1',
    taskId: 'task-1',
    toolName: null,
    toolUseId: null,
    signal: new AbortController().signal,
    ...over,
  };
}

function expectInvalid(raw: unknown, keyword: string | RegExp): void {
  const res = validateHookManifest(raw);
  expect(res.valid).toBe(false);
  expect(res.hooks).toEqual([]);
  const errors = res.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);
  expect(errors.length).toBeGreaterThan(0);
  const hit = errors.some((m) => (typeof keyword === 'string' ? m.includes(keyword) : keyword.test(m)));
  // 失败时把真实诊断打出来，便于定位是校验漏了还是测试关键字写错了
  if (!hit) throw new Error(`期望诊断包含 ${String(keyword)}，实际诊断：\n- ${errors.join('\n- ')}`);
  expect(hit).toBe(true);
}

// ---------------------------------------------------------------------------- A. 清单校验与读取

describe('Hooks — 清单校验与读取', () => {
  let tmp = '';
  let work = '';
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-manifest-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(work, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const baseHook = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'fmt',
    name: '格式化',
    events: ['pre_tool_use'],
    matcher: 'write_file',
    command: 'node fmt.cjs',
    ...over,
  });

  test('合法清单：规范化默认值、保留白名单字段', () => {
    const res = validateHookManifest({
      version: 1,
      hooks: [
        baseHook(),
        { id: 'start-1', events: ['session_start', 'session_end'], command: 'echo hi', timeoutMs: 5000, description: '启动提示' },
        { id: 'post_1', events: ['post_tool_use'], command: 'node post.cjs' },
      ],
    });
    expect(res.valid).toBe(true);
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(res.hooks.map((h) => h.id)).toEqual(['fmt', 'start-1', 'post_1']);
    expect(res.hooks[0]).toMatchObject({ id: 'fmt', name: '格式化', matcher: 'write_file', timeoutMs: 15000, description: '' });
    expect(res.hooks[1]).toMatchObject({ id: 'start-1', name: 'start-1', matcher: null, timeoutMs: 5000, description: '启动提示' });
    expect(res.hooks[1].events).toEqual(['session_start', 'session_end']);
    expect(res.hooks[2]).toMatchObject({ id: 'post_1', name: 'post_1', matcher: null, timeoutMs: 15000, description: '' });
  });

  test('非法清单被整体拒绝并给出可读诊断', () => {
    expectInvalid(null, '必须是 JSON 对象');
    expectInvalid([], '必须是 JSON 对象');
    expectInvalid('hooks', '必须是 JSON 对象');
    expectInvalid({ hooks: [] }, '缺少 version');
    expectInvalid({ version: 2, hooks: [] }, '不支持的清单版本');
    expectInvalid({ version: 1 }, '缺少 hooks 数组');
    expectInvalid({ version: 1, hooks: {} }, 'hooks 必须是数组');
    expectInvalid({ version: 1, hooks: [null] }, '必须是对象');
    expectInvalid({ version: 1, hooks: ['x'] }, '必须是对象');

    // id
    expectInvalid({ version: 1, hooks: [baseHook({ id: undefined })] }, '缺少 id');
    expectInvalid({ version: 1, hooks: [baseHook({ id: '' })] }, '非法');
    expectInvalid({ version: 1, hooks: [baseHook({ id: '有 空格' })] }, '非法');
    expectInvalid({ version: 1, hooks: [baseHook({ id: 'a'.repeat(65) })] }, '非法');
    expectInvalid({ version: 1, hooks: [baseHook({ id: 'dup' }), baseHook({ id: 'dup' })] }, '重复');

    // name / description
    expectInvalid({ version: 1, hooks: [baseHook({ name: 42 })] }, 'name 必须是字符串');
    expectInvalid({ version: 1, hooks: [baseHook({ name: 'n'.repeat(121) })] }, 'name 最长 120');
    expectInvalid({ version: 1, hooks: [baseHook({ description: 7 })] }, 'description 必须是字符串');

    // events
    expectInvalid({ version: 1, hooks: [baseHook({ events: undefined })] }, '缺少 events');
    expectInvalid({ version: 1, hooks: [baseHook({ events: [] })] }, 'events 必须是非空数组');
    expectInvalid({ version: 1, hooks: [baseHook({ events: 'pre_tool_use' })] }, 'events 必须是非空数组');
    expectInvalid({ version: 1, hooks: [baseHook({ events: ['pre_tool_use', 'on_save'] })] }, '未知事件');

    // matcher
    expectInvalid({ version: 1, hooks: [baseHook({ matcher: '[' })] }, 'matcher 不是合法的正则表达式');
    expectInvalid({ version: 1, hooks: [baseHook({ matcher: 5 })] }, 'matcher 必须是字符串');
    expectInvalid({ version: 1, hooks: [baseHook({ matcher: 'm'.repeat(201) })] }, 'matcher 最长 200');

    // command
    expectInvalid({ version: 1, hooks: [baseHook({ command: undefined })] }, '缺少 command');
    expectInvalid({ version: 1, hooks: [baseHook({ command: 42 })] }, 'command 必须是字符串');
    expectInvalid({ version: 1, hooks: [baseHook({ command: '   ' })] }, 'command 不能为空');
    expectInvalid({ version: 1, hooks: [baseHook({ command: 'echo\u0000x' })] }, 'command 不能包含空字符');

    // timeoutMs
    expectInvalid({ version: 1, hooks: [baseHook({ timeoutMs: 'abc' })] }, 'timeoutMs 必须是数字');

    // 数量上限
    const many = Array.from({ length: HOOK_MAX_HOOKS + 1 }, (_, i) => baseHook({ id: `h${i}` }));
    expectInvalid({ version: 1, hooks: many }, `超过上限 ${HOOK_MAX_HOOKS}`);

    // 全有或全无：一条非法则整份清单不生效
    const mixed = validateHookManifest({ version: 1, hooks: [baseHook(), { id: 'broken', events: ['pre_tool_use'], matcher: 'x' }] });
    expect(mixed.valid).toBe(false);
    expect(mixed.hooks).toEqual([]);
    expect(mixed.diagnostics.filter((d) => d.severity === 'error').some((d) => d.message.includes('缺少 command'))).toBe(true);
  });

  test('超时钳制、仅工具事件使用 matcher、清单不能自行声明信任（只告警）', () => {
    const res = validateHookManifest({
      version: 1,
      trusted: true,
      hooks: [
        baseHook({ id: 'low', timeoutMs: 10 }),
        baseHook({ id: 'high', timeoutMs: 999999 }),
        { id: 'sess', events: ['session_start'], matcher: 'write_.*', command: 'echo ok', extraField: 1 },
      ],
    });
    expect(res.valid).toBe(true);
    expect(res.hooks[0].timeoutMs).toBe(1000);
    expect(res.hooks[1].timeoutMs).toBe(60000);
    expect(res.hooks[2].matcher).toBeNull();
    const warnings = res.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.message).join('\n');
    expect(warnings).toContain('已钳制为 1000');
    expect(warnings).toContain('已钳制为 60000');
    expect(warnings).toContain('不能自行声明信任');
    expect(warnings).toContain('matcher 仅对工具事件');
    expect(warnings).toContain('忽略未知字段 "extraField"');

    const empty = validateHookManifest({ version: 1, hooks: [] });
    expect(empty.valid).toBe(true);
    expect(empty.diagnostics.some((d) => d.severity === 'warning' && d.message.includes('没有任何 Hook'))).toBe(true);
  });

  test('matcher 语义：简单通配符整串匹配；含 .* / | / ^ / $ / 括号等按正则 search', () => {
    // 通配符：整串匹配
    expect(matchHookTool('*', 'write_file')).toBe(true);
    expect(matchHookTool('write_*', 'write_file')).toBe(true);
    expect(matchHookTool('write_*', 'edit_file')).toBe(false);
    expect(matchHookTool('write_*', 'my_write_file')).toBe(false);
    expect(matchHookTool('*file', 'write_file')).toBe(true);
    expect(matchHookTool('mcp__srv__*', 'mcp__srv__ping')).toBe(true);
    expect(matchHookTool('file?', 'files')).toBe(true);
    // 正则：search 语义（不要求整串相等）
    expect(matchHookTool('write_.*', 'write_file')).toBe(true);
    expect(matchHookTool('write_.*', 'write_files')).toBe(true);
    expect(matchHookTool('write_.*', 'edit_file')).toBe(false);
    expect(matchHookTool('^(write|edit)_.*$', 'edit_file')).toBe(true);
    expect(matchHookTool('^(write|edit)_.*$', 'my_edit_file')).toBe(false);
    expect(matchHookTool('file$', 'write_file')).toBe(true);
    expect(matchHookTool('mcp__[a-z]+__ping', 'mcp__srv__ping')).toBe(true);
    // 空 / 空白：匹配全部工具
    expect(matchHookTool('', 'anything')).toBe(true);
    expect(matchHookTool(null, 'anything')).toBe(true);
    expect(matchHookTool(undefined, 'anything')).toBe(true);
    // 非法正则：不匹配、不抛错
    expect(matchHookTool('([', 'write_file')).toBe(false);
  });

  test('readHooksManifest：缺失、非法 JSON、超大、非普通文件、BOM 与指纹', () => {
    // 缺失
    const missing = readHooksManifest(work);
    expect(missing).toMatchObject({ exists: false, valid: false, hash: null, hooks: [], relativePath: HOOK_MANIFEST_RELATIVE_PATH });
    expect(missing.diagnostics[0]).toMatchObject({ severity: 'warning' });
    expect(missing.diagnostics[0].message).toContain('.starup/hooks.json');

    // 非法 JSON：保留原始字节指纹，便于 UI 区分“内容变了”与“内容合法”
    const bad = path.join(tmp, 'bad-json');
    fs.mkdirSync(path.dirname(hookManifestPath(bad)), { recursive: true });
    fs.writeFileSync(hookManifestPath(bad), '{ not json', 'utf8');
    const badRes = readHooksManifest(bad);
    expect(badRes).toMatchObject({ exists: true, valid: false, hooks: [] });
    expect(badRes.parseError).toBeTruthy();
    expect(badRes.diagnostics.some((d) => d.severity === 'error' && d.message.includes('不是合法的 JSON'))).toBe(true);
    expect(badRes.hash).toBe(sha256Hex(fs.readFileSync(hookManifestPath(bad))));

    // 合法 + 带 UTF-8 BOM：指纹按原始字节计算
    const bomDir = path.join(tmp, 'bom');
    fs.mkdirSync(path.dirname(hookManifestPath(bomDir)), { recursive: true });
    const bomContent = '\uFEFF' + JSON.stringify(manifestOf([{ id: 'fmt', events: ['pre_tool_use'], command: 'echo ok' }]));
    fs.writeFileSync(hookManifestPath(bomDir), bomContent, 'utf8');
    const bomRes = readHooksManifest(bomDir);
    expect(bomRes).toMatchObject({ exists: true, valid: true });
    expect(bomRes.hooks.map((h) => h.id)).toEqual(['fmt']);
    expect(bomRes.hash).toBe(sha256Hex(fs.readFileSync(hookManifestPath(bomDir))));
    expect(bomRes.path).toBe(path.resolve(hookManifestPath(bomDir)));

    // 非法清单（语义错误）：仍给出 hash，便于 UI 展示“当前文件指纹”
    const invalidDir = path.join(tmp, 'invalid');
    writeManifest(invalidDir, manifestOf([{ id: 'bad id', events: ['pre_tool_use'], command: 'echo ok' } as any]));
    const invalidRes = readHooksManifest(invalidDir);
    expect(invalidRes).toMatchObject({ exists: true, valid: false, hooks: [] });
    expect(invalidRes.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(invalidRes.diagnostics.some((d) => d.severity === 'error')).toBe(true);

    // 超大文件：拒绝读取
    const hugeDir = path.join(tmp, 'huge');
    fs.mkdirSync(path.dirname(hookManifestPath(hugeDir)), { recursive: true });
    fs.writeFileSync(hookManifestPath(hugeDir), '{"version":1,"hooks":[]}' + ' '.repeat(HOOK_MAX_MANIFEST_BYTES + 16), 'utf8');
    const hugeRes = readHooksManifest(hugeDir);
    expect(hugeRes).toMatchObject({ exists: true, valid: false, hooks: [], hash: null });
    expect(hugeRes.diagnostics.some((d) => d.severity === 'error' && d.message.includes('过大'))).toBe(true);

    // 不是普通文件（同名目录）
    const dirDir = path.join(tmp, 'as-dir');
    fs.mkdirSync(hookManifestPath(dirDir), { recursive: true });
    const dirRes = readHooksManifest(dirDir);
    expect(dirRes).toMatchObject({ exists: true, valid: false, hooks: [], hash: null });
    expect(dirRes.diagnostics.some((d) => d.severity === 'error' && d.message.includes('不是普通文件'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------- B. 显式信任与指纹失效

describe('Hooks — 显式信任与指纹失效', () => {
  let tmp = '';
  let work = '';
  let dataDir = '';
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-trust-'));
    work = path.join(tmp, 'work');
    dataDir = path.join(tmp, 'data');
    fs.mkdirSync(work, { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(dataDir);
  });
  afterEach(() => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('缺失或非法清单：状态可读、拒绝信任、不写入信任记录', () => {
    const v0 = getHooksView(store, WS, work);
    expect(v0).toMatchObject({ state: 'missing', effective: false, manifest: { exists: false, valid: false, hash: null } });
    expect(v0.trust).toMatchObject({ enabled: false, effective: false });
    expect(v0.stateMessage).toContain('未找到');
    expect(() => setHooksTrust(store, WS, work, true)).toThrow(HooksTrustError);
    try {
      setHooksTrust(store, WS, work, true);
      throw new Error('应当抛错');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HooksTrustError);
      expect(e.statusCode).toBe(400);
      expect(e.message).toContain('未找到');
    }
    expect(store.getHookTrust(WS)).toBeNull();

    writeManifest(work, { version: 1, hooks: [{ id: 'bad', events: ['pre_tool_use'], command: '' }] });
    const v1 = getHooksView(store, WS, work);
    expect(v1.state).toBe('invalid');
    expect(v1.effective).toBe(false);
    expect(v1.manifest.exists).toBe(true);
    expect(v1.manifest.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(v1.manifest.diagnostics.some((d) => d.severity === 'error')).toBe(true);
    expect(v1.stateMessage).toContain('校验未通过');
    try {
      setHooksTrust(store, WS, work, true);
      throw new Error('应当抛错');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HooksTrustError);
      expect(e.statusCode).toBe(400);
      expect(e.message).toContain('校验未通过');
    }
    expect(store.getHookTrust(WS)).toBeNull();
  });

  test('未启用不执行；启用后生效；清单变更即失效；旧指纹重新启用被拒绝；禁用立即停止', async () => {
    const manifest = manifestOf([
      { id: 'guard', name: '守卫', events: ['pre_tool_use'], matcher: 'write_file', command: hookCommand('block-json') },
    ]);
    writeManifest(work, manifest);

    // 仅有清单不算授权
    const before = getHooksView(store, WS, work);
    expect(before.state).toBe('disabled');
    expect(before.effective).toBe(false);
    expect(before.manifest.valid).toBe(true);
    const hash1 = before.manifest.hash as string;
    expect(hash1).toBe(sha256Hex(fs.readFileSync(hookManifestPath(work))));
    expect(getHooksView(store, 'ws-other', work).state).toBe('disabled');

    const pre0 = await runPreToolUseHooks(store, toolCtx(work));
    expect(pre0.blocked).toBe(false);
    expect(pre0.audit).toEqual([]);
    expect(readLog(work)).toHaveLength(0);
    expect(store.getHookAuditSummary(WS).total).toBe(0);

    // 显式启用（verify 当前指纹）
    const trusted = setHooksTrust(store, WS, work, true, { expectedHash: hash1 });
    expect(trusted).toMatchObject({ state: 'trusted', effective: true });
    expect(trusted.trust).toMatchObject({ enabled: true, manifestHash: hash1, effective: true });
    expect(trusted.trust.enabledAt).toBeGreaterThan(0);
    expect(store.getHookTrust(WS)).toMatchObject({ enabled: true, manifestHash: hash1 });
    expect(getHooksView(store, WS, work).state).toBe('trusted');

    // 指纹不一致时验证启用被拒绝（409），原信任记录不被悄悄改写
    try {
      setHooksTrust(store, WS, work, true, { expectedHash: '0'.repeat(64) });
      throw new Error('应当抛错');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HooksTrustError);
      expect(e.statusCode).toBe(409);
      expect(e.message).toContain('指纹不一致');
    }
    expect(store.getHookTrust(WS)!.manifestHash).toBe(hash1);

    // manifest 变更（哪怕只是空白/注释）→ 指纹变化 → 自动视为未授权
    fs.appendFileSync(hookManifestPath(work), '\n', 'utf8');
    const stale = getHooksView(store, WS, work);
    expect(stale.state).toBe('stale');
    expect(stale.effective).toBe(false);
    expect(stale.trust.enabled).toBe(true);
    expect(stale.trust.effective).toBe(false);
    expect(stale.trust.manifestHash).toBe(hash1);
    expect(stale.manifest.hash).not.toBe(hash1);
    expect(stale.stateMessage).toContain('指纹不一致');

    const preStale = await runPreToolUseHooks(store, toolCtx(work));
    expect(preStale.blocked).toBe(false);
    expect(preStale.audit).toEqual([]);
    expect(readLog(work)).toHaveLength(0);
    expect(store.getHookAuditSummary(WS).total).toBe(0);

    // 用旧指纹重新启用被拒绝
    try {
      setHooksTrust(store, WS, work, true, { expectedHash: hash1 });
      throw new Error('应当抛错');
    } catch (e: any) {
      expect(e).toBeInstanceOf(HooksTrustError);
      expect(e.statusCode).toBe(409);
    }
    expect(getHooksView(store, WS, work).state).toBe('stale');

    // 重新确认（按当前指纹）→ 生效
    const retrusted = setHooksTrust(store, WS, work, true);
    expect(retrusted.state).toBe('trusted');
    expect(retrusted.trust.manifestHash).toBe(stale.manifest.hash);
    expect(retrusted.effective).toBe(true);
    const blocked = await runPreToolUseHooks(store, toolCtx(work, { toolInput: { path: 'src/protected/x.ts', content: 'x' } }));
    expect(blocked.blocked).toBe(true);
    expect(blocked.blockedBy).toMatchObject({ id: 'guard', name: '守卫', reason: '禁止修改受保护路径 src/protected' });
    expect(readLog(work)).toHaveLength(1);

    // 禁用立即停止：后续工具调用不再触发 hook，也不再写审计
    const auditCount = store.getHookAuditSummary(WS).total;
    const disabled = setHooksTrust(store, WS, work, false);
    expect(disabled.state).toBe('disabled');
    expect(disabled.effective).toBe(false);
    expect(disabled.trust.enabled).toBe(false);
    expect(store.getHookTrust(WS)!.enabled).toBe(false);
    clearLog(work);
    const preDisabled = await runPreToolUseHooks(store, toolCtx(work));
    expect(preDisabled.blocked).toBe(false);
    expect(readLog(work)).toHaveLength(0);
    expect(store.getHookAuditSummary(WS).total).toBe(auditCount);
    expect(getHooksView(store, WS, work).recentAudit.length).toBeGreaterThanOrEqual(1);
  });

  test('信任状态持久化到 node:sqlite；清单里自写 trusted/enabled 不会生效', async () => {
    writeManifest(
      work,
      manifestOf([{ id: 'guard', events: ['pre_tool_use'], command: hookCommand('block-json') }], { trusted: true, enabled: true })
    );
    const v0 = getHooksView(store, WS, work);
    expect(v0.state).toBe('disabled');
    expect(v0.effective).toBe(false);
    expect(v0.manifest.diagnostics.some((d) => d.severity === 'warning' && d.message.includes('不能自行声明信任'))).toBe(true);
    expect((await runPreToolUseHooks(store, toolCtx(work))).blocked).toBe(false);
    expect(readLog(work)).toHaveLength(0);

    setHooksTrust(store, WS, work, true);
    store.close();
    store = new WebStore(dataDir);
    expect(getHooksView(store, WS, work).state).toBe('trusted');
    expect(store.getHookTrust(WS)!.enabled).toBe(true);
    expect((await runPreToolUseHooks(store, toolCtx(work, { toolInput: { path: 'src/protected/db.ts', content: 'x' } }))).blocked).toBe(true);
  });
});

// ---------------------------------------------------------------------------- C. pre_tool_use

describe('Hooks — pre_tool_use 执行语义', () => {
  let tmp = '';
  let work = '';
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-pre-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(work, { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
  });
  afterEach(() => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function trustWith(hooks: HookSpec[], extra: Record<string, unknown> = {}): Promise<string> {
    writeManifest(work, manifestOf(hooks, extra));
    const view = setHooksTrust(store, WS, work, true);
    expect(view.state).toBe('trusted');
    return view.manifest.hash as string;
  }

  test('工程化场景：禁止修改受保护路径（JSON block），且 payload/env/cwd/审计完整', async () => {
    await trustWith([
      {
        id: 'guard-protected',
        name: '守卫-禁改路径',
        events: ['pre_tool_use'],
        matcher: 'write_file',
        command: hookCommand('block-json'),
        timeoutMs: 10000,
        description: '禁止写入 src/protected',
      },
    ]);
    process.env.STARUP_TEST_API_KEY = 'sk-hook-secret-value';
    try {
      const prev = process.env.STARUP_TEST_API_KEY;
      expect(prev).toBe('sk-hook-secret-value');
      const ctx = toolCtx(work, { toolInput: { path: 'src/protected/db.ts', content: 'x' }, toolUseId: 'call-42' });
      const out = await runPreToolUseHooks(store, ctx);

      expect(out.blocked).toBe(true);
      expect(out.blockedBy).toMatchObject({ id: 'guard-protected', name: '守卫-禁改路径', reason: '禁止修改受保护路径 src/protected' });
      expect(typeof out.blockedBy!.auditId).toBe('string');

      // 子进程确实在 workspace cwd 下运行，stdin/env 均符合约定
      const log = readLog(work);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({
        tag: 'block-json',
        event: 'pre_tool_use',
        id: 'guard-protected',
        tool: 'write_file',
        toolUseId: 'call-42',
        sessionId: 'sess-1',
        runId: 'run-1',
        taskId: 'task-1',
        toolInput: { path: 'src/protected/db.ts', content: 'x' },
        env: {
          event: 'pre_tool_use',
          tool: 'write_file',
          hookId: 'guard-protected',
          hookName: '守卫-禁改路径',
          sessionId: 'sess-1',
          runId: 'run-1',
          taskId: 'task-1',
          // 宿主敏感环境变量不会透传给 hook 进程
          testApiKey: null,
        },
      });
      expect(fs.realpathSync(log[0].cwd)).toBe(fs.realpathSync(work));
      expect(log[0].env.workspace).toBe(work);

      // 审计：阻止记录字段齐全
      const audit = store.listHookAudit(WS);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        workspaceId: WS,
        hookId: 'guard-protected',
        hookName: '守卫-禁改路径',
        event: 'pre_tool_use',
        sessionId: 'sess-1',
        taskId: 'task-1',
        runId: 'run-1',
        toolName: 'write_file',
        status: 'blocked',
        exitCode: 0,
        reason: '禁止修改受保护路径 src/protected',
      });
      expect(audit[0].durationMs).toBeGreaterThanOrEqual(0);
      expect(audit[0].outputExcerpt).toContain('' + '"decision":"block"');
      expect(audit[0].command).toContain('block-json.cjs');
      expect(audit[0].createdAt).toBeGreaterThan(0);
      expect(out.audit).toHaveLength(1);
      expect(out.audit[0].id).toBe(audit[0].id);

      // 工作区维度的摘要与视图
      expect(store.getHookAuditSummary(WS)).toEqual({ total: 1, allowed: 0, blocked: 1, error: 0, timeout: 0, skipped: 0 });
      expect(getHooksView(store, WS, work).recentAudit[0].id).toBe(audit[0].id);
      expect(getHooksView(store, 'ws-other', work).recentAudit).toEqual([]);

      // 同一 hook 对未受保护路径放行
      const ctx2 = toolCtx(work, { toolInput: { path: 'src/app.ts', content: 'ok' }, toolUseId: 'call-43' });
      const out2 = await runPreToolUseHooks(store, ctx2);
      expect(out2.blocked).toBe(false);
      expect(out2.additionalContext).toBe('');
      expect(out2.hadError).toBe(false);
      expect(store.listHookAudit(WS)[0]).toMatchObject({ status: 'allowed', reason: '路径允许修改', toolName: 'write_file' });
    } finally {
      delete process.env.STARUP_TEST_API_KEY;
    }
  });

  test('工程化场景：退出码 2 阻止并采用 stderr 作为原因', async () => {
    await trustWith([{ id: 'guard-exit2', name: '守卫-退出码2', events: ['pre_tool_use'], matcher: 'write_file', command: hookCommand('block-exit2') }]);
    const out = await runPreToolUseHooks(store, toolCtx(work));
    expect(out.blocked).toBe(true);
    expect(out.blockedBy).toMatchObject({ id: 'guard-exit2', reason: '受保护路径：禁止写入' });
    const audit = store.listHookAudit(WS);
    expect(audit[0]).toMatchObject({ status: 'blocked', exitCode: 2, hookId: 'guard-exit2', event: 'pre_tool_use' });
    expect(audit[0].outputExcerpt).toContain('受保护路径：禁止写入');
  });

  test('exit 0 + allow：放行并附加 additionalContext', async () => {
    await trustWith([{ id: 'allow-pre', name: '依赖检查', events: ['pre_tool_use'], matcher: 'write_.*', command: hookCommand('allow') }]);
    const out = await runPreToolUseHooks(store, toolCtx(work, { toolName: 'write_file' }));
    expect(out.blocked).toBe(false);
    expect(out.additionalContext).toBe('pre 上下文：已确认 package.json 未被篡改');
    expect(out.hadError).toBe(false);
    expect(out.notices).toEqual([]);
    const audit = store.listHookAudit(WS);
    expect(audit[0]).toMatchObject({ status: 'allowed', exitCode: 0, reason: '依赖检查通过', hookName: '依赖检查', event: 'pre_tool_use', toolName: 'write_file' });
  });

  test('pre 失败默认不阻塞：非零退出、超时、未知 decision 放行并审计 error/timeout', async () => {
    // 非零退出
    await trustWith([{ id: 'pre-fail', name: 'pre-崩溃', events: ['pre_tool_use'], command: hookCommand('pre-fail') }]);
    const failed = await runPreToolUseHooks(store, toolCtx(work));
    expect(failed.blocked).toBe(false);
    expect(failed.hadError).toBe(true);
    expect(failed.notices).toHaveLength(1);
    expect(failed.notices[0]).toContain('pre-崩溃');
    expect(failed.notices[0]).toContain('退出码 1');
    expect(failed.notices[0]).toContain('pre 检查脚本崩溃了');
    expect(store.listHookAudit(WS)[0]).toMatchObject({ status: 'error', exitCode: 1, hookId: 'pre-fail' });
    expect(store.listHookAudit(WS)[0].reason).toContain('退出码 1');

    // 超时（timeoutMs 钳制到下限 1000ms）
    await trustWith([{ id: 'pre-timeout', name: 'pre-超时', events: ['pre_tool_use'], command: hookCommand('pre-timeout'), timeoutMs: 1000 }]);
    const started = Date.now();
    const timedOut = await runPreToolUseHooks(store, toolCtx(work));
    const elapsed = Date.now() - started;
    expect(timedOut.blocked).toBe(false);
    expect(timedOut.hadError).toBe(true);
    expect(timedOut.notices[0]).toContain('超时');
    expect(timedOut.notices[0]).toContain('1000ms');
    const tAudit = store.listHookAudit(WS)[0];
    expect(tAudit).toMatchObject({ status: 'timeout', hookId: 'pre-timeout', exitCode: null });
    expect(tAudit.reason).toContain('超时');
    expect(elapsed).toBeLessThan(15000);

    // 未知 decision：忽略并放行
    await trustWith([{ id: 'pre-unknown', events: ['pre_tool_use'], command: hookCommand('pre-unknown') }]);
    const unknown = await runPreToolUseHooks(store, toolCtx(work));
    expect(unknown.blocked).toBe(false);
    expect(unknown.hadError).toBe(true);
    expect(unknown.notices[0]).toContain('maybe');
    expect(store.listHookAudit(WS)[0]).toMatchObject({ status: 'error', hookId: 'pre-unknown' });

    // 非 JSON 的 stdout：放行并把文本作为提示/原因
    await trustWith([{ id: 'pre-plain', events: ['pre_tool_use'], command: hookCommand('pre-plain') }]);
    const plain = await runPreToolUseHooks(store, toolCtx(work));
    expect(plain.blocked).toBe(false);
    expect(plain.hadError).toBe(false);
    expect(plain.notices).toEqual(['[hook:pre-plain] 依赖缓存已命中']);
    expect(store.listHookAudit(WS)[0]).toMatchObject({ status: 'allowed', hookId: 'pre-plain', reason: '依赖缓存已命中' });
  });

  test('多 hook 顺序执行：allow 的 additionalContext 保留，遇到 block 立即短路', async () => {
    await trustWith([
      { id: 'pre-allow', name: '允许', events: ['pre_tool_use'], command: hookCommand('allow') },
      { id: 'guard', name: '守卫', events: ['pre_tool_use'], command: hookCommand('block-json') },
      { id: 'pre-after', name: '不应执行', events: ['pre_tool_use'], command: hookCommand('pre-noop') },
    ]);
    const out = await runPreToolUseHooks(store, toolCtx(work, { toolInput: { path: 'src/protected/x.ts' } }));
    expect(out.blocked).toBe(true);
    expect(out.additionalContext).toBe('pre 上下文：已确认 package.json 未被篡改');
    expect(out.blockedBy).toMatchObject({ id: 'guard', reason: '禁止修改受保护路径 src/protected' });
    expect(readLog(work).map((l) => l.tag)).toEqual(['allow', 'block-json']);
    // 审计按执行顺序（同一毫秒内也稳定）倒序返回：最近一条是守卫
    expect(store.listHookAudit(WS).map((a) => [a.hookId, a.status])).toEqual([
      ['guard', 'blocked'],
      ['pre-allow', 'allowed'],
    ]);
    expect(out.audit.map((a) => [a.hookId, a.status])).toEqual([
      ['pre-allow', 'allowed'],
      ['guard', 'blocked'],
    ]);
  });

  test('运行已停止（signal aborted）时不启动新的 hook', async () => {
    await trustWith([{ id: 'pre-noop', name: '空操作', events: ['pre_tool_use'], command: hookCommand('pre-noop') }]);
    const controller = new AbortController();
    controller.abort();
    const out = await runPreToolUseHooks(store, toolCtx(work, { signal: controller.signal }));
    expect(out.blocked).toBe(false);
    expect(out.audit).toEqual([]);
    expect(readLog(work)).toHaveLength(0);
    expect(store.getHookAuditSummary(WS).total).toBe(0);
  });
});

// ---------------------------------------------------------------------------- D. post_tool_use

describe('Hooks — post_tool_use 执行语义', () => {
  let tmp = '';
  let work = '';
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-post-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(work, { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
  });
  afterEach(() => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function trustWith(hooks: HookSpec[]): Promise<void> {
    writeManifest(work, manifestOf(hooks));
    expect(setHooksTrust(store, WS, work, true).state).toBe('trusted');
  }

  const postCtx = (over: Record<string, unknown> = {}): any =>
    toolCtx(work, { toolName: 'write_file', toolUseId: 'call-post-1', toolSuccess: true, toolResult: '已写入 src/app.ts（20 字节，1 行）', ...over });

  test('格式化 hook：在工具之后运行；stdout 追加到工具结果并写审计', async () => {
    await trustWith([{ id: 'post-format', name: '格式化', events: ['post_tool_use'], matcher: 'write_.*', command: hookCommand('post-format') }]);
    const out = await runPostToolUseHooks(store, postCtx());
    expect(out.appendText).toBe('[hook:格式化]\n已格式化 src/app.ts（prettier 模拟输出）');
    expect(out.audit).toHaveLength(1);
    expect(out.audit[0]).toMatchObject({
      hookId: 'post-format',
      hookName: '格式化',
      event: 'post_tool_use',
      status: 'allowed',
      exitCode: 0,
      toolName: 'write_file',
      sessionId: 'sess-1',
      taskId: 'task-1',
      runId: 'run-1',
    });
    expect(out.audit[0].outputExcerpt).toContain('已格式化 src/app.ts');
    const log = readLog(work);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      tag: 'post-format',
      event: 'post_tool_use',
      tool: 'write_file',
      toolSuccess: true,
      toolResult: '已写入 src/app.ts（20 字节，1 行）',
      envTool: 'write_file',
    });
    expect(store.listHookAudit(WS)[0]).toMatchObject({ status: 'allowed', hookId: 'post-format', reason: '完成' });

    // matcher 不匹配的工具不会触发
    clearLog(work);
    const other = await runPostToolUseHooks(store, postCtx({ toolName: 'exec_command' }));
    expect(other).toEqual({ appendText: '', audit: [] });
    expect(readLog(work)).toHaveLength(0);
    // 匹配 write_file 以外的 write_*（例如 write_files）仍生效
    const writeFiles = await runPostToolUseHooks(store, postCtx({ toolName: 'write_files' }));
    expect(writeFiles.appendText).toContain('[hook:格式化]');
  });

  test('post JSON additionalContext 追加；超长输出截断到 4000 字符', async () => {
    await trustWith([{ id: 'post-json', name: 'lint 诊断', events: ['post_tool_use'], command: hookCommand('post-json') }]);
    const jsonOut = await runPostToolUseHooks(store, postCtx({ toolName: 'edit_file' }));
    expect(jsonOut.appendText).toBe('[hook:lint 诊断]\npost 诊断：发现 1 条 lint 警告');
    expect(jsonOut.audit[0]).toMatchObject({ status: 'allowed', hookId: 'post-json', toolName: 'edit_file' });

    await trustWith([{ id: 'post-big', name: '大输出', events: ['post_tool_use'], command: hookCommand('post-big') }]);
    const big = await runPostToolUseHooks(store, postCtx());
    const prefix = '[hook:大输出]\n';
    expect(big.appendText.startsWith(prefix)).toBe(true);
    const body = big.appendText.slice(prefix.length);
    // 总长度限制 4000（含截断提示），A 的数量不超过 4000
    expect(big.appendText.length).toBeLessThanOrEqual(4000);
    const aCount = (body.match(/A/g) || []).length;
    expect(aCount).toBeGreaterThan(3000);
    expect(aCount).toBeLessThan(4000);
    // 截断标记是省略号（clip），长度按最终追加的整块文本（含 [hook:name] 前缀）计入 4000 上限
    expect(body.endsWith('…')).toBe(true);
    expect(big.appendText.length).toBeLessThanOrEqual(4000);
  });

  test('post 失败/超时：不影响原工具成败，只审计并附加提示', async () => {
    await trustWith([{ id: 'post-fail', name: 'post- lint', events: ['post_tool_use'], command: hookCommand('post-fail') }]);
    const failed = await runPostToolUseHooks(store, postCtx());
    expect(failed.appendText).toContain('[hook:post- lint]');
    expect(failed.appendText).toContain('退出码 1');
    expect(failed.appendText).toContain('post lint 崩溃了');
    expect(failed.appendText.length).toBeLessThanOrEqual(600);
    expect(failed.audit[0]).toMatchObject({ status: 'error', exitCode: 1, hookId: 'post-fail', event: 'post_tool_use', toolName: 'write_file' });
    expect(failed.audit[0].reason).toContain('退出码 1');
    expect(store.getHookAuditSummary(WS)).toMatchObject({ total: 1, allowed: 0, blocked: 0, error: 1, timeout: 0, skipped: 0 });
  });

  test('post 的 block 决策不能回滚工具，仅审计与说明', async () => {
    await trustWith([{ id: 'post-block', name: 'post-阻止', events: ['post_tool_use'], command: hookCommand('post-block') }]);
    const out = await runPostToolUseHooks(store, postCtx());
    expect(out.appendText).toBe('');
    expect(out.audit).toHaveLength(1);
    expect(out.audit[0]).toMatchObject({ status: 'allowed', exitCode: 0, hookId: 'post-block', event: 'post_tool_use' });
    expect(out.audit[0].reason).toContain('不能回滚');
    expect(store.listHookAudit(WS)[0].reason).toContain('不能回滚');
  });

  test('未启用 / 停用 / 运行已停止：post 不执行', async () => {
    writeManifest(work, manifestOf([{ id: 'post-format', events: ['post_tool_use'], command: hookCommand('post-format') }]));
    // 未启用
    expect(await runPostToolUseHooks(store, postCtx())).toEqual({ appendText: '', audit: [] });
    expect(readLog(work)).toHaveLength(0);
    // 启用
    setHooksTrust(store, WS, work, true);
    expect((await runPostToolUseHooks(store, postCtx())).appendText).toContain('[hook:post-format]');
    expect(readLog(work)).toHaveLength(1);
    // 停用
    setHooksTrust(store, WS, work, false);
    clearLog(work);
    expect(await runPostToolUseHooks(store, postCtx())).toEqual({ appendText: '', audit: [] });
    expect(readLog(work)).toHaveLength(0);
    // 重新启用后，运行已停止（signal aborted）
    setHooksTrust(store, WS, work, true);
    const controller = new AbortController();
    controller.abort();
    const aborted = await runPostToolUseHooks(store, postCtx({ signal: controller.signal }));
    expect(aborted.appendText).toBe('');
    expect(aborted.audit).toHaveLength(1);
    expect(aborted.audit[0]).toMatchObject({ status: 'skipped', hookId: 'post-format', event: 'post_tool_use' });
    expect(readLog(work)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------- E. session_start / session_end

describe('Hooks — session_start / session_end', () => {
  let tmp = '';
  let work = '';
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-session-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(work, { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
  });
  afterEach(() => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function trustWith(hooks: HookSpec[]): Promise<void> {
    writeManifest(work, manifestOf(hooks));
    expect(setHooksTrust(store, WS, work, true).state).toBe('trusted');
  }

  test('session_start：stdout 作为动态提示块注入（位于静态前缀之后）并写审计；未启用不执行', async () => {
    writeManifest(
      work,
      manifestOf([
        { id: 'start', name: '启动提示', events: ['session_start'], command: hookCommand('session-start') },
        { id: 'end', name: '结束清理', events: ['session_end'], command: hookCommand('session-end') },
      ])
    );
    // 未启用：不执行也不写审计
    const off = await runSessionStartHooks(store, sessionCtx(work));
    expect(off).toMatchObject({ promptBlock: '', audit: [] });
    expect(readLog(work)).toHaveLength(0);

    setHooksTrust(store, WS, work, true);
    const out = await runSessionStartHooks(store, sessionCtx(work));
    expect(out.promptBlock).toContain('## 工作区 Hook 上下文（session_start）');
    expect(out.promptBlock).toContain('本次运行提示：先读 docs/design.md 再动手。');
    expect(out.promptBlock).toContain('### 启动提示（start）');
    expect(out.promptBlock).not.toContain('结束清理');
    expect(out.audit).toHaveLength(1);
    expect(out.audit[0]).toMatchObject({
      hookId: 'start',
      hookName: '启动提示',
      event: 'session_start',
      status: 'allowed',
      exitCode: 0,
      sessionId: 'sess-1',
      runId: 'run-1',
      taskId: 'task-1',
    });
    expect(out.audit[0].outputExcerpt).toContain('先读 docs/design.md');
    expect(store.listHookAudit(WS)).toHaveLength(1);
    expect(store.listHookAudit(WS)[0].event).toBe('session_start');
    expect(readLog(work)).toHaveLength(1);
    expect(readLog(work)[0]).toMatchObject({ tag: 'session-start', event: 'session_start', sessionId: 'sess-1' });

    // 拼进系统提示：静态提示保持稳定前缀，动态块全部在后
    const staticPrompt = '你是 StarUp 的编程助手。STATIC-PREFIX';
    const composed = composeSystemPrompt(staticPrompt, { extra: [out.promptBlock] });
    expect(composed.startsWith(staticPrompt)).toBe(true);
    expect(composed.indexOf('工作区 Hook 上下文')).toBeGreaterThan(composed.indexOf('STATIC-PREFIX'));
    expect(systemPromptSectionOrder(staticPrompt, { extra: [out.promptBlock] })).toEqual(['static', 'extra']);
    // 没有动态块时顺序不变
    expect(systemPromptSectionOrder(staticPrompt, {})).toEqual(['static']);
  });

  test('session_start 不支持阻止语义：block 决策被忽略；退出码 2 记为 error 且不注入文本', async () => {
    await trustWith([
      { id: 'start-block', name: '阻止型', events: ['session_start'], command: hookCommand('session-start-block') },
      { id: 'start-exit2', name: '退出码2', events: ['session_start'], command: hookCommand('block-exit2') },
    ]);
    const out = await runSessionStartHooks(store, sessionCtx(work));
    expect(out.promptBlock).toBe('');
    expect(out.audit.map((a) => [a.hookId, a.status])).toEqual([
      ['start-block', 'allowed'],
      ['start-exit2', 'error'],
    ]);
    expect(out.audit[0].reason).toContain('不能阻止');
    expect(out.audit[1].exitCode).toBe(2);
    expect(out.audit[1].reason).toContain('退出码 2');
    expect(out.audit[1].reason).toContain('受保护路径：禁止写入');
  });

  test('session_end：尽力执行、写审计与标记文件；单个失败不阻塞其余 hook 且不抛出', async () => {
    await trustWith([
      { id: 'end-fail', name: '结束-失败', events: ['session_end'], command: hookCommand('session-end-fail') },
      { id: 'end-ok', name: '结束-清理', events: ['session_end'], command: hookCommand('session-end') },
    ]);
    const out = await runSessionEndHooks(store, sessionCtx(work));
    expect(out.audit.map((a) => [a.hookId, a.status, a.exitCode])).toEqual([
      ['end-fail', 'error', 3],
      ['end-ok', 'allowed', 0],
    ]);
    expect(out.audit[0].reason).toContain('退出码 3');
    expect(out.audit[0].reason).toContain('清理脚本失败');
    expect(out.audit[1].event).toBe('session_end');

    const marker = JSON.parse(fs.readFileSync(path.join(work, 'session-end.json'), 'utf8'));
    expect(marker).toMatchObject({
      tag: 'session-end',
      event: 'session_end',
      hookId: 'end-ok',
      sessionId: 'sess-1',
      runId: 'run-1',
      taskId: 'task-1',
      toolName: null,
    });
    expect(fs.realpathSync(marker.cwd)).toBe(fs.realpathSync(work));
    expect(fs.existsSync(path.join(work, 'session-end-fail.json'))).toBe(true);

    const audit = store.listHookAudit(WS);
    expect(audit.map((a) => a.status)).toEqual(['allowed', 'error']);
    expect(store.getHookAuditSummary(WS)).toMatchObject({ total: 2, allowed: 1, error: 1, blocked: 0, timeout: 0, skipped: 0 });
  });

  test('session_end 预算耗尽时跳过剩余 hook 并记 skipped；未启用/非法清单不执行', async () => {
    // 未启用
    writeManifest(work, manifestOf([{ id: 'end-ok', events: ['session_end'], command: hookCommand('session-end') }]));
    expect((await runSessionEndHooks(store, sessionCtx(work))).audit).toEqual([]);
    expect(fs.existsSync(path.join(work, 'session-end.json'))).toBe(false);

    // 启用但预算为 0：直接跳过
    setHooksTrust(store, WS, work, true);
    const skipped = await runSessionEndHooks(store, sessionCtx(work), { budgetMs: 0 });
    expect(skipped.audit).toHaveLength(1);
    expect(skipped.audit[0]).toMatchObject({ hookId: 'end-ok', status: 'skipped', event: 'session_end' });
    expect(skipped.audit[0].reason).toContain('预算');
    expect(fs.existsSync(path.join(work, 'session-end.json'))).toBe(false);

    // 清单变非法：不执行
    fs.appendFileSync(hookManifestPath(work), '\n', 'utf8');
    expect((await runSessionEndHooks(store, sessionCtx(work))).audit).toEqual([]);
  });
});

// ---------------------------------------------------------------------------- F. Runner 集成

describe('Hooks — Runner 集成（真实工具分派，不调用模型）', () => {
  let tmp = '';
  let work = '';
  let store: WebStore;
  let runner: WebRunner;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-runner-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
    // 仅 executeRun 用例需要：内置 Agent 与一个“指向不可达本地端口”的模型配置，确保 run 能走到 session_start 之后、
    // 在“没有用户消息”处失败而不会真正调用任何模型。
    seedBuiltinAgents(store);
    const provider = createProvider(store, {
      name: 'Hooks 测试模拟供应商',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-mock-hooks-test',
      defaultModel: 'mock-model',
      models: [{ id: 'mock-model', source: 'manual' }],
      maxTokens: 64,
    });
    store.setSetting('default_config_id', provider.id);
    store.setSetting('default_model', provider.defaultModel || 'mock-model');
    const mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
  });
  afterEach(async () => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    try {
      await (runner as any).shutdown?.();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function sessionRow(over: Partial<SessionRow> = {}): SessionRow {
    const now = Date.now();
    return {
      id: 'sess-hooks',
      kind: 'chat',
      title: 'Hooks 集成测试',
      description: '',
      workspaceId: WS,
      workspacePath: work,
      agentId: 'builtin-assistant',
      agentName: '总控助手',
      agentIcon: 'assistant',
      agentColor: '#2c5f63',
      cwd: work,
      isolation: false,
      gitMode: 'direct',
      branch: null,
      baseBranch: null,
      worktreeId: null,
      modelConfigId: null,
      modelId: null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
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
      ...over,
    } as SessionRow;
  }

  let callSeq = 0;
  async function callTool(
    row: SessionRow,
    name: string,
    args: Record<string, unknown>,
    opts: { run?: any; callId?: string; signal?: AbortSignal } = {}
  ): Promise<{ success: boolean; result?: string; error?: string }> {
    callSeq += 1;
    const toolset = { defs: [], mcpMap: new Map(), skills: [], workflow: null, memory: null };
    return (runner as any).executeOneTool(
      row,
      { id: opts.callId ?? `call-hook-${callSeq}`, name, arguments: '' },
      JSON.stringify(args),
      toolset,
      opts.signal ?? new AbortController().signal,
      opts.run
    );
  }

  async function trustWith(hooks: HookSpec[]): Promise<void> {
    writeManifest(work, manifestOf(hooks));
    expect(setHooksTrust(store, WS, work, true).state).toBe('trusted');
  }

  test('禁改路径 hook：pre block 在真实写入前拦截，不执行工具，返回错误并写审计/任务事件', async () => {
    await trustWith([
      { id: 'guard-protected', name: '守卫-禁改路径', events: ['pre_tool_use'], matcher: 'write', command: hookCommand('block-json') },
    ]);
    // 任务事件只挂在看板任务（kind='task'）上：用任务主会话行，才能验证 hook 阻止/格式化后写入时间线
    const row = sessionRow({ id: 'sess-hooks-task-block', kind: 'task', taskStatus: 'executing' });
    store.createTask(row, Date.now());
    const blockedPath = path.join(work, 'src', 'protected', 'secret.ts');

    const blocked = await callTool(row, 'write', { file_path: 'src/protected/secret.ts', content: 'tampered' }, { callId: 'call-block', run: { runId: 'run-1', workflow: null } });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toBe('Hook "守卫-禁改路径" 阻止了该操作：禁止修改受保护路径 src/protected');
    // 工具没有执行：文件不存在，也没有 post hook 的日志
    expect(fs.existsSync(blockedPath)).toBe(false);
    const log = readLog(work);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ tag: 'block-json', event: 'pre_tool_use', tool: 'write', toolUseId: 'call-block' });
    expect(fs.realpathSync(log[0].cwd)).toBe(fs.realpathSync(work));

    // 审计
    const audit = store.listHookAudit(WS);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      hookId: 'guard-protected',
      hookName: '守卫-禁改路径',
      event: 'pre_tool_use',
      toolName: 'write',
      status: 'blocked',
      exitCode: 0,
      reason: '禁止修改受保护路径 src/protected',
      workspaceId: WS,
      sessionId: row.id,
      taskId: row.id,
      runId: 'run-1',
    });

    // 任务事件：tool_call / failed / hookBlocked 载荷
    const events = store.listTaskEvents(row.id);
    const blockedEvents = events.filter((e: any) => e.type === 'tool_call' && e.payload && (e.payload as any).hookBlocked === true);
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toMatchObject({ status: 'failed', actorName: 'Hook 守卫-禁改路径' });
    expect((blockedEvents[0].payload as any)).toMatchObject({
      tool: 'write',
      hookBlocked: true,
      hookEvent: 'pre_tool_use',
      hookId: 'guard-protected',
      hookName: '守卫-禁改路径',
      reason: '禁止修改受保护路径 src/protected',
    });
    expect(blockedEvents[0].detail).toContain('Hook "守卫-禁改路径" 阻止了该操作：禁止修改受保护路径 src/protected');
  });

  test('pre allow + post 格式化：工具真实执行，pre 附加内容与 post 输出依次追加到工具结果', async () => {
    await trustWith([
      { id: 'allow-pre', name: '依赖检查', events: ['pre_tool_use'], matcher: 'write', command: hookCommand('allow') },
      { id: 'post-format', name: '格式化', events: ['post_tool_use'], matcher: 'write', command: hookCommand('post-format') },
    ]);
    const row = sessionRow({ id: 'sess-hooks-task-ok', kind: 'task', taskStatus: 'executing' });
    store.createTask(row, Date.now());
    const result = await callTool(row, 'write', { file_path: 'src/app.ts', content: 'const a=1\n' }, { callId: 'call-ok' });
    expect(result.success).toBe(true);
    // 工具真的写了文件
    expect(fs.readFileSync(path.join(work, 'src', 'app.ts'), 'utf8')).toBe('const a=1\n');

    const text = String(result.result || '');
    const idxTool = text.indexOf('已写入 src/app.ts');
    const idxPre = text.indexOf('pre 上下文：已确认 package.json 未被篡改');
    const idxPost = text.indexOf('[hook:格式化]\n已格式化 src/app.ts（prettier 模拟输出）');
    expect(idxTool).toBeGreaterThanOrEqual(0);
    expect(idxPre).toBeGreaterThan(idxTool);
    expect(idxPost).toBeGreaterThan(idxPre);
    expect(text).toBe('已写入 src/app.ts（10 字节，2 行）\n\npre 上下文：已确认 package.json 未被篡改\n\n[hook:格式化]\n已格式化 src/app.ts（prettier 模拟输出）');

    // 两个 hook 都在工具真实执行前后运行，且能看到工具输入/结果
    const log = readLog(work);
    expect(log.map((l) => l.tag)).toEqual(['allow', 'post-format']);
    expect(log[1]).toMatchObject({
      event: 'post_tool_use',
      tool: 'write',
      toolSuccess: true,
      toolResult: '已写入 src/app.ts（10 字节，2 行）',
      toolInput: { file_path: 'src/app.ts', content: 'const a=1\n' },
      envTool: 'write',
    });

    // 审计：pre allowed + post allowed；任务事件 detail 含格式化输出
    const auditNewestFirst = store.listHookAudit(WS);
    expect(auditNewestFirst.map((a) => [a.hookId, a.event, a.status])).toEqual([
      ['post-format', 'post_tool_use', 'allowed'],
      ['allow-pre', 'pre_tool_use', 'allowed'],
    ]);
    expect(auditNewestFirst.every((a) => a.toolName === 'write' && a.sessionId === row.id && a.taskId === row.id)).toBe(true);

    // write 的时间线事件类型是 file_changed（工具事件），按 canonical 名 payload.tool 定位本次调用
    const toolEvents = store.listTaskEvents(row.id).filter((e: any) => e.status === 'done' && e.payload && (e.payload as any).tool === 'write');
    expect(toolEvents.length).toBeGreaterThanOrEqual(1);
    expect(String(toolEvents[toolEvents.length - 1].detail)).toContain('[hook:格式化]');
    expect(String(toolEvents[toolEvents.length - 1].detail)).toContain('已写入 src/app.ts');
  });

  test('旧名别名与旧参数键：模型调用 write_file + path 仍可执行；Hook 按原名匹配且同时看到 canonical 与旧参数键', async () => {
    await trustWith([
      { id: 'legacy-post', name: '旧名兼容-格式化', events: ['post_tool_use'], matcher: 'write_file', command: hookCommand('post-format') },
    ]);
    const row = sessionRow({ id: 'sess-hooks-task-legacy', kind: 'task', taskStatus: 'executing' });
    store.createTask(row, Date.now());
    const result = await callTool(row, 'write_file', { path: 'src/legacy.ts', content: 'export const legacy = 1;\n' }, { callId: 'call-legacy' });
    expect(result.success).toBe(true);
    // 工具真实执行（旧名映射到 canonical write，旧键 path 映射到 file_path）
    expect(fs.readFileSync(path.join(work, 'src', 'legacy.ts'), 'utf8')).toBe('export const legacy = 1;\n');
    expect(String(result.result || '')).toContain('已写入 src/legacy.ts');

    // Hook matcher 仍按模型实际调用的旧名匹配；toolInput 同时带 canonical 参数与旧参数键（过渡期兼容既有 Hook 脚本）
    const log = readLog(work);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ tag: 'post-format', event: 'post_tool_use', tool: 'write_file', envTool: 'write_file' });
    expect((log[0] as any).toolInput).toMatchObject({
      file_path: 'src/legacy.ts',
      path: 'src/legacy.ts',
      content: 'export const legacy = 1;\n',
    });

    // 审计保留原名；任务事件与权限分类统一使用 canonical 名 write（file_changed 事件类型）
    expect(store.listHookAudit(WS)[0]).toMatchObject({ hookId: 'legacy-post', status: 'allowed', toolName: 'write_file' });
    const changed = store.listTaskEvents(row.id).filter((e: any) => e.type === 'file_changed');
    expect(changed.length).toBeGreaterThanOrEqual(1);
    expect((changed[changed.length - 1].payload as any).tool).toBe('write');
    expect(store.listTaskEvents(row.id).some((e: any) => e.payload && (e.payload as any).tool === 'write_file')).toBe(false);
  });

  test('pre hook 失败不阻塞：工具照常执行，错误提示附加到工具结果，审计记 error', async () => {
    await trustWith([{ id: 'pre-fail', name: 'pre-崩溃', events: ['pre_tool_use'], matcher: 'write', command: hookCommand('pre-fail') }]);
    const row = sessionRow();
    const result = await callTool(row, 'write', { file_path: 'src/ok.ts', content: 'export const ok = true;\n' }, { callId: 'call-fail' });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(work, 'src', 'ok.ts'), 'utf8')).toBe('export const ok = true;\n');
    const text = String(result.result || '');
    expect(text).toContain('已写入 src/ok.ts');
    expect(text).toContain('[hook:pre-崩溃]');
    expect(text).toContain('退出码 1');
    expect(text).toContain('pre 检查脚本崩溃了');
    const audit = store.listHookAudit(WS);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ hookId: 'pre-fail', status: 'error', exitCode: 1, toolName: 'write', sessionId: row.id });
  });

  test('委派子 run 的工具同样受 pre/post hook 约束（payload 带子 runId 与父任务 taskId）', async () => {
    await trustWith([
      { id: 'guard-protected', name: '守卫-禁改路径', events: ['pre_tool_use'], matcher: 'read', command: hookCommand('block-json') },
    ]);
    const parentRow = sessionRow({ id: 'sess-parent', kind: 'task', taskStatus: 'executing' });
    store.createTask(parentRow, Date.now());
    const childRow = sessionRow({ id: 'sess-child', kind: 'chat', parentTaskId: parentRow.id, agentId: 'builtin-explorer' });
    const run = {
      runId: 'run-child-1',
      controller: new AbortController(),
      stopRequested: false,
      delegation: { label: '只读探索', parentSessionId: parentRow.id },
      maxIterations: 10,
      terminalToolSuccess: false,
    };
    // block-json 只拦截 src/protected 下的路径；对受保护路径的读取同样会被 pre hook 阻止
    fs.mkdirSync(path.join(work, 'src', 'protected'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'protected', 'secret.ts'), 'export const secret = 1;\n', 'utf8');
    const blocked = await callTool(childRow, 'read', { file_path: 'src/protected/secret.ts' }, { run, callId: 'call-child' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('Hook "守卫-禁改路径" 阻止了该操作');
    const log = readLog(work);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ tag: 'block-json', event: 'pre_tool_use', tool: 'read', runId: 'run-child-1', taskId: parentRow.id, sessionId: childRow.id });
    const audit = store.listHookAudit(WS);
    expect(audit[0]).toMatchObject({ hookId: 'guard-protected', status: 'blocked', runId: 'run-child-1', taskId: parentRow.id, sessionId: childRow.id, toolName: 'read' });
  });

  test('executeRun：session_start 注入动态块；run 失败时 session_end 仍在 finally 中尽力执行；委派 run 不触发会话级 hook', async () => {
    await trustWith([
      { id: 'start', name: '启动提示', events: ['session_start'], command: hookCommand('session-start') },
      { id: 'end', name: '结束清理', events: ['session_end'], command: hookCommand('session-end') },
    ]);
    const row = sessionRow({ id: 'sess-execrun' });
    // 只落会话行、不落用户消息：run 会依次经过 Agent 校验、模型解析、工具集/提示词组装与 session_start 钩子，
    // 随后在“会话中没有用户消息，无法执行”处抛错进入 catch/finally——全程不会调用任何模型。
    store.insertSession(row);

    function makeRun(runId: string, delegation?: { label: string; parentSessionId: string }): any {
      let resolveDone!: () => void;
      let resolveOutcome!: (r: any) => void;
      return {
        runId,
        controller: new AbortController(),
        stopRequested: false,
        done: new Promise<void>((resolve) => {
          resolveDone = resolve;
        }),
        resolveDone: () => resolveDone(),
        outcome: new Promise((resolve) => {
          resolveOutcome = resolve;
        }),
        resolveOutcome: (r: any) => resolveOutcome(r),
        maxIterations: 3,
        terminalToolSuccess: false,
        ...(delegation ? { delegation } : {}),
      };
    }

    // 1) 委派 run：不执行 session_start / session_end
    const child = makeRun('run-delegated', { label: '只读子代理', parentSessionId: row.id });
    await (runner as any).executeRun(row.id, child).catch(() => undefined);
    expect(readLog(work).map((l) => l.tag)).toEqual([]);
    expect(fs.existsSync(path.join(work, 'session-end.json'))).toBe(false);
    expect(store.listHookAudit(WS)).toHaveLength(0);

    // 2) 非委派 run：session_start 在失败前已执行；run 抛错后 finally 中仍尽力执行 session_end（异步等待完成于 executeRun 返回前）
    const main = makeRun('run-main');
    await (runner as any).executeRun(row.id, main).catch(() => undefined);
    const markerPath = path.join(work, 'session-end.json');
    expect(fs.existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(marker).toMatchObject({ tag: 'session-end', event: 'session_end', hookId: 'end', sessionId: row.id, runId: 'run-main', taskId: null });

    const auditNewestFirst = store.listHookAudit(WS);
    expect(auditNewestFirst.map((a) => [a.hookId, a.event, a.status])).toEqual([
      ['end', 'session_end', 'allowed'],
      ['start', 'session_start', 'allowed'],
    ]);
    expect(auditNewestFirst.every((a) => a.sessionId === row.id && a.runId === 'run-main' && a.taskId === null)).toBe(true);
    // 两条审计的输出摘要都来自各自 hook 的 stdout
    expect(auditNewestFirst[0].outputExcerpt).toContain('清理完成');
    expect(auditNewestFirst[1].outputExcerpt).toContain('先读 docs/design.md');
    // 只执行过一次 start / end（委派 run 没有触发）
    expect(readLog(work).map((l) => l.tag)).toEqual(['session-start']);

    // 3) 失败 run 的错误消息已写入会话，且 session_end 的运行日志记录了 workspace cwd
    expect(store.listMessages(row.id).some((m: any) => m.role === 'error')).toBe(true);
    expect(systemPromptSectionOrder('STATIC', { extra: ['## 工作区 Hook 上下文（session_start）\n\n本次运行提示'] })).toEqual(['static', 'extra']);
  });
});

// ---------------------------------------------------------------------------- G. HTTP API

describe('Hooks — HTTP API', () => {
  let tmp = '';
  let work = '';
  let store: WebStore;
  let runner: WebRunner;
  let server: http.Server;
  let base = '';
  let wsId = '';

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-hooks-api-'));
    work = path.join(tmp, 'work');
    fs.mkdirSync(work, { recursive: true });
    installScripts(work);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
    store = new WebStore(path.join(tmp, 'data'));
    const mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}/api`;
    const created = await fetch(`${base}/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: work, name: 'Hooks 测试工作区' }),
    });
    expect(created.status).toBe(201);
    const body: any = await created.json();
    wsId = body.workspace.id;
  });

  afterEach(async () => {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await (runner as any).shutdown?.();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function getJson(pathname: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`${base}${pathname}`);
    return { status: res.status, body: await res.json() };
  }
  async function putJson(pathname: string, payload: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(`${base}${pathname}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  }

  test('完整生命周期：缺失 → 非法 → 待启用 → 启用 → 审计 → 变更待确认 → 重新确认 → 停用', async () => {
    // 未知工作区 404
    expect((await getJson('/workspaces/ws-not-exist/hooks')).status).toBe(404);
    expect((await getJson('/workspaces/ws-not-exist/hooks/audit')).status).toBe(404);

    // 缺失
    const missing = await getJson(`/workspaces/${wsId}/hooks`);
    expect(missing.status).toBe(200);
    expect(missing.body).toMatchObject({ state: 'missing', effective: false, manifest: { exists: false, valid: false, hash: null } });
    expect(Array.isArray(missing.body.recentAudit)).toBe(true);
    const trustMissing = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true });
    expect(trustMissing.status).toBe(400);
    expect(String(trustMissing.body.error)).toContain('未找到');

    // 非法清单
    writeManifest(work, { version: 1, hooks: [{ id: 'guard', events: ['pre_tool_use'] }] });
    const invalid = await getJson(`/workspaces/${wsId}/hooks`);
    expect(invalid.body.state).toBe('invalid');
    expect(invalid.body.manifest.diagnostics.some((d: any) => d.severity === 'error' && String(d.message).includes('缺少 command'))).toBe(true);
    const trustInvalid = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true });
    expect(trustInvalid.status).toBe(400);
    expect(String(trustInvalid.body.error)).toContain('校验未通过');
    expect((await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: 'yes' })).status).toBe(400);

    // 合法清单：待启用
    writeManifest(work, manifestOf([{ id: 'post-format', name: '格式化', events: ['post_tool_use'], matcher: 'write', command: hookCommand('post-format'), description: '写入后格式化' }]));
    const disabled = await getJson(`/workspaces/${wsId}/hooks`);
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ state: 'disabled', effective: false });
    expect(disabled.body.workspacePath).toBeTruthy();
    expect(disabled.body.manifest.hooks).toHaveLength(1);
    expect(disabled.body.manifest.hooks[0]).toMatchObject({ id: 'post-format', name: '格式化', events: ['post_tool_use'], matcher: 'write', timeoutMs: 15000, description: '写入后格式化' });
    const hash = disabled.body.manifest.hash as string;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // 指纹不一致（TOCTOU 防护）→ 409
    const mismatch = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true, expectedHash: 'f'.repeat(64) });
    expect(mismatch.status).toBe(409);
    expect(String(mismatch.body.error)).toContain('指纹不一致');
    expect((await getJson(`/workspaces/${wsId}/hooks`)).body.state).toBe('disabled');

    // 启用
    const trusted = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true, expectedHash: hash });
    expect(trusted.status).toBe(200);
    expect(trusted.body).toMatchObject({ state: 'trusted', effective: true });
    expect(trusted.body.trust).toMatchObject({ enabled: true, manifestHash: hash, effective: true });

    // 真实工具调用 → post hook 执行并审计
    const row = sessionRowForApi(work, wsId);
    const toolset = { defs: [], mcpMap: new Map(), skills: [], workflow: null, memory: null };
    const execResult = await (runner as any).executeOneTool(
      row,
      { id: 'call-api-1', name: 'write', arguments: '' },
      JSON.stringify({ file_path: 'src/api.ts', content: 'export const api = 1;\n' }),
      toolset,
      new AbortController().signal
    );
    expect(execResult.success).toBe(true);
    expect(String(execResult.result)).toContain('[hook:格式化]');
    expect(fs.readFileSync(path.join(work, 'src', 'api.ts'), 'utf8')).toBe('export const api = 1;\n');

    // 审计列表 + 摘要 + 视图内嵌最近审计
    const auditRes = await getJson(`/workspaces/${wsId}/hooks/audit?limit=10`);
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.summary).toEqual({ total: 1, allowed: 1, blocked: 0, error: 0, timeout: 0, skipped: 0 });
    expect(auditRes.body.audit).toHaveLength(1);
    expect(auditRes.body.audit[0]).toMatchObject({
      workspaceId: wsId,
      hookId: 'post-format',
      hookName: '格式化',
      event: 'post_tool_use',
      toolName: 'write',
      status: 'allowed',
      exitCode: 0,
      reason: '完成',
    });
    expect(auditRes.body.audit[0].outputExcerpt).toContain('已格式化');
    expect(typeof auditRes.body.audit[0].durationMs).toBe('number');
    expect(auditRes.body.audit[0].createdAt).toBeGreaterThan(0);
    const viewAfter = await getJson(`/workspaces/${wsId}/hooks?auditLimit=5`);
    expect(viewAfter.body.recentAudit).toHaveLength(1);
    expect(viewAfter.body.recentAudit[0].id).toBe(auditRes.body.audit[0].id);

    // 非法 limit 回退默认值
    const badLimit = await getJson(`/workspaces/${wsId}/hooks/audit?limit=abc`);
    expect(badLimit.status).toBe(200);
    expect(badLimit.body.audit).toHaveLength(1);

    // manifest 变更 → stale，需要重新确认
    fs.writeFileSync(
      hookManifestPath(work),
      JSON.stringify(manifestOf([{ id: 'post-format', name: '格式化', events: ['post_tool_use'], matcher: 'write', command: hookCommand('post-format'), description: '写入后格式化（已更新）' }]), null, 2),
      'utf8'
    );
    const stale = await getJson(`/workspaces/${wsId}/hooks`);
    expect(stale.body.state).toBe('stale');
    expect(stale.body.effective).toBe(false);
    expect(stale.body.trust).toMatchObject({ enabled: true, manifestHash: hash, effective: false });
    // 旧指纹启用被拒绝
    expect((await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true, expectedHash: hash })).status).toBe(409);
    // 确认当前新指纹 → 重新生效
    const reEnable = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: true, expectedHash: stale.body.manifest.hash });
    expect(reEnable.status).toBe(200);
    expect(reEnable.body).toMatchObject({ state: 'trusted', effective: true });
    // 停用
    const disable = await putJson(`/workspaces/${wsId}/hooks/trust`, { enabled: false });
    expect(disable.status).toBe(200);
    expect(disable.body).toMatchObject({ state: 'disabled', effective: false });
    expect(disable.body.trust.enabled).toBe(false);
  });
});

function sessionRowForApi(work: string, workspaceId: string): SessionRow {
  const now = Date.now();
  return {
    id: 'sess-hooks-api',
    kind: 'chat',
    title: 'Hooks API 测试',
    description: '',
    workspaceId,
    workspacePath: work,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: work,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: null,
    taskOrder: null,
    statusChangedAt: null,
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
  } as SessionRow;
}
