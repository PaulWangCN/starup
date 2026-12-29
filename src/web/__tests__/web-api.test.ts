/**
 * Web 控制台后端集成测试（不访问外网、不调用真实大模型）。
 * 覆盖：模型配置脱敏/激活、工作区与目录浏览、Skills 覆盖层/删除、
 *       Agent 只读总控（写接口 404、固定 builtin-assistant、历史 agentId 回退）、
 *       Worktree 创建/提交/合并/清理、看板任务、MCP stdio 启停与工具发现/调用、SSE 握手。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { getAgent } from '../agents';
import { assignedEffectiveSkills, listSkills } from '../skills';
import type { SessionRow } from '../types';

jest.setTimeout(90000);

let tmpBase = '';
let dataDir = '';
let repoDir = '';
let nonGitDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let port = 0;
let base = '';
let providerId = '';
let gitWorkspaceId = '';
let nonGitWorkspaceId = '';
const agentId = 'builtin-assistant';
let chatSessionId = '';
let worktreeRoot = '';
const revealedDirs: string[] = [];
const fixture = path.join(process.cwd(), 'src', 'web', '__tests__', 'fixtures', 'echo-mcp-server.cjs');

function sh(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function git(cwd: string, ...args: string[]): string {
  return sh('git', args, cwd);
}

async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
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
}

function firstSseChunk(urlPath: string, timeoutMs = 4000): Promise<{ contentType: string; chunk: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      const contentType = String(res.headers['content-type'] || '');
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (c: string) => {
        buf += c;
        if (buf.includes('\n\n')) {
          req.destroy();
          resolve({ contentType, chunk: buf });
        }
      });
    });
    req.on('error', (err: any) => {
      if (err?.code === 'ECONNRESET') return;
      reject(err);
    });
    const timer = setTimeout(() => {
      req.destroy();
      resolve({ contentType: '', chunk: '' });
    }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
  });
}

/** 直接落库一条历史会话/任务行（模拟 Agent 管理删除前创建的、agentId 指向旧长期 Agent 的记录）。 */
function legacySessionRow(
  id: string,
  kind: 'chat' | 'task',
  legacyAgentId: string,
  extra: Partial<SessionRow> = {}
): SessionRow {
  const now = Date.now();
  return {
    id,
    kind,
    title: `历史${kind === 'task' ? '任务' : '会话'} ${id}`,
    description: '',
    workspaceId: '',
    workspacePath: '',
    agentId: legacyAgentId,
    agentName: '旧版自建助手',
    agentIcon: '◆',
    agentColor: '#888888',
    cwd: '',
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
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    ...extra,
  };
}

/** 历史遗留的长期 Agent 行（Agent 管理删除后不再可写，保留在库中不物理删除）。 */
function legacyUserAgentRow(id: string, skillIds: string[] = []): any {
  const now = Date.now();
  return {
    id,
    name: '旧版自建助手',
    description: 'Agent 管理删除前创建的长期 Agent（仅保留库中行，不再对外暴露）',
    icon: '◆',
    color: '#888888',
    systemPrompt: '旧版长期 Agent 的提示词',
    modelConfigId: null,
    modelId: null,
    enabled: true,
    skillIds,
    mcpServerIds: [],
    builtin: false,
    roleKey: null,
    origin: 'user',
    sourceTaskId: null,
    createdAt: now,
    updatedAt: now,
  };
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-web-'));
  dataDir = path.join(tmpBase, 'data');
  // 隔离默认工作区的自动创建位置，避免测试在真实磁盘（如 C:\starup-workspace）留下目录
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpBase, 'default-workspace-root');
  fs.mkdirSync(path.join(dataDir, 'skills', 'demo-skill'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'skills', 'other-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: 演示技能\ndescription: 用于集成测试的演示技能\nversion: 1.2.0\n---\n\n# 演示技能\n\n这是完整正文，模型按需通过 load_skill 读取。\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dataDir, 'skills', 'other-skill', 'SKILL.md'),
    '---\nname: 另一项技能\ndescription: 另一项可启停技能\n---\n\n另一项正文。\n',
    'utf8'
  );

  repoDir = path.join(tmpBase, 'repo');
  nonGitDir = path.join(tmpBase, 'plain-dir');
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'StarUp Tester');
  git(repoDir, 'config', 'user.email', 'tester@starup.local');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-m', 'init demo');

  store = new WebStore(dataDir);
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  const ctx = createWebApp(store, mcp, runner, {
    apiOnly: true,
    revealOpener: (dir) => {
      revealedDirs.push(dir);
    },
  });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  port = addr.port;
  base = `http://127.0.0.1:${port}/api`;
  worktreeRoot = path.join(tmpBase, 'worktrees');
});

afterAll(async () => {
  try {
    await mcp.shutdown();
  } catch {
    /* ignore */
  }
  try {
    await runner.shutdown();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (process.env.OPENCODE_CONFIG && process.env.OPENCODE_CONFIG.startsWith(tmpBase)) delete process.env.OPENCODE_CONFIG;
  if (
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT &&
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT.startsWith(tmpBase)
  ) {
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  }
});

test('health 与全局 SSE 握手', async () => {
  const h = await api('GET', '/health');
  expect(h.status).toBe(200);
  expect(h.data.ok).toBe(true);
  expect(h.data.version).toBe(require('../../../package.json').version);
  const sse = await firstSseChunk('/api/events', 2500);
  expect(sse.contentType).toContain('text/event-stream');
  expect(sse.chunk.length).toBeGreaterThan(0);
});

test('模型配置：创建、脱敏、留空保留 key、激活、删除', async () => {
  const empty = await api('GET', '/providers');
  expect(empty.status).toBe(200);
  expect(empty.data.providers).toEqual([]);
  expect(empty.data.defaultConfigId).toBeNull();

  const bad = await api('POST', '/providers', { name: '坏配置', provider: 'unknown' });
  expect(bad.status).toBe(400);

  const c = await api('POST', '/providers', {
    name: 'DeepSeek 测试',
    provider: 'deepseek',
    apiKey: 'sk-test-1234567890-secret',
    defaultModel: 'deepseek-chat',
    temperature: 0.4,
    maxTokens: 2048,
  });
  expect(c.status).toBe(201);
  providerId = c.data.provider.id;
  expect(c.data.provider.hasApiKey).toBe(true);
  expect(c.data.provider.apiKeyMasked).not.toContain('secret');
  expect(JSON.stringify(c.data)).not.toContain('sk-test-1234567890-secret');
  expect(c.data.provider.baseUrl).toContain('api.deepseek.com');

  const u = await api('PUT', `/providers/${providerId}`, { name: 'DeepSeek 改名', apiKey: '' });
  expect(u.status).toBe(200);
  expect(u.data.provider.name).toBe('DeepSeek 改名');
  expect(u.data.provider.hasApiKey).toBe(true);
  expect(u.data.provider.apiKeyMasked).toBe(c.data.provider.apiKeyMasked);

  const list = await api('GET', '/providers');
  expect(list.data.defaultConfigId).toBe(providerId);
  expect(JSON.stringify(list.data)).not.toContain('sk-test-1234567890-secret');

  const opencode = await api('POST', '/providers', {
    name: 'OpenCode Go 测试',
    provider: 'opencode-go',
    apiKey: 'oc_sk-test-abcdefghijklmnop',
    models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214' }],
    defaultModel: 'deepseek-v4.1-flash',
  });
  expect(opencode.status).toBe(201);
  expect(opencode.data.provider.baseUrl).toContain('opencode.ai');
  expect(JSON.stringify(opencode.data)).not.toContain('oc_sk-test-abcdefghijklmnop');
  const ocId = opencode.data.provider.id;

  const act = await api('POST', `/providers/${ocId}/activate`, { model: 'deepseek-v4.1-flash' });
  expect(act.status).toBe(200);
  expect(act.data.defaultConfigId).toBe(ocId);
  expect(act.data.defaultModel).toBe('deepseek-v4.1-flash');

  const del = await api('DELETE', `/providers/${ocId}`);
  expect(del.status).toBe(200);
  expect(del.data.ok).toBe(true);
  expect(del.data.defaultConfigId).toBe(providerId);

  const unknown = await api('POST', '/providers/no-such/test');
  expect(unknown.status).toBe(404);
});

test('系统设置、目录浏览、工作区校验', async () => {
  const set = await api('PUT', '/settings', { worktreeRoot });
  expect(set.status).toBe(200);
  expect(path.resolve(set.data.worktreeRoot)).toBe(path.resolve(worktreeRoot));
  expect(set.data.isDefaultWorktreeRoot).toBe(false);

  const badSet = await api('PUT', '/settings', { worktreeRoot: 'relative/path' });
  expect(badSet.status).toBe(400);

  // 默认工作区会在隔离的默认位置自动创建，并体现在设置与工作区列表中
  const defaults = await api('GET', '/workspaces');
  expect(defaults.status).toBe(200);
  const defaultWorkspaces = defaults.data.workspaces.filter((w: any) => w.isDefault);
  expect(defaultWorkspaces).toHaveLength(1);
  expect(defaultWorkspaces[0].name).toBe('默认工作区');
  const expectedDefaultDir = fs.realpathSync.native(path.join(tmpBase, 'default-workspace-root'));
  expect(path.resolve(defaultWorkspaces[0].path).toLowerCase()).toBe(expectedDefaultDir.toLowerCase());
  expect(set.data.defaultWorkspaceId).toBe(defaultWorkspaces[0].id);
  expect(path.resolve(set.data.defaultWorkspacePath).toLowerCase()).toBe(expectedDefaultDir.toLowerCase());

  const drives = await api('GET', '/fs/list?path=');
  expect(drives.status).toBe(200);
  expect(Array.isArray(drives.data.directories)).toBe(true);
  expect(drives.data.parent).toBeNull();

  const listed = await api('GET', `/fs/list?path=${encodeURIComponent(tmpBase)}`);
  expect(listed.status).toBe(200);
  expect(listed.data.directories.map((d: any) => d.name)).toEqual(expect.arrayContaining(['repo', 'plain-dir']));
  const bad = await api('GET', `/fs/list?path=${encodeURIComponent(path.join(tmpBase, 'nope'))}`);
  expect(bad.status).toBe(400);

  const noGit = await api('POST', '/workspaces', { path: nonGitDir });
  expect(noGit.status).toBe(201);
  nonGitWorkspaceId = noGit.data.workspace.id;
  expect(noGit.data.workspace.git.isRepo).toBe(false);
  expect(noGit.data.workspace.git.canWorktree).toBe(false);

  const g = await api('POST', '/workspaces', { path: repoDir, name: '演示仓库' });
  expect(g.status).toBe(201);
  gitWorkspaceId = g.data.workspace.id;
  expect(g.data.workspace.name).toBe('演示仓库');
  expect(g.data.workspace.git.isRepo).toBe(true);
  expect(g.data.workspace.git.hasCommits).toBe(true);
  expect(g.data.workspace.git.canWorktree).toBe(true);

  const dup = await api('POST', '/workspaces', { path: repoDir });
  expect(dup.status).toBe(409);

  const nonAbs = await api('POST', '/workspaces', { path: 'relative' });
  expect(nonAbs.status).toBe(400);
});

test('Skills 扫描/启停覆盖层与总控只读技能视图', async () => {
  const list = await api('GET', '/skills');
  expect(list.status).toBe(200);
  const skills = list.data.skills;
  expect(skills.map((s: any) => s.id).sort()).toEqual(['demo-skill', 'other-skill']);
  const demo = skills.find((s: any) => s.id === 'demo-skill');
  expect(demo.name).toBe('演示技能');
  expect(demo.enabled).toBe(true);
  expect(demo.effective).toBe(true);
  expect(demo.version).toBe('1.2.0');
  expect(demo.path).toBe(path.join(dataDir, 'skills', 'demo-skill'));
  expect(demo.content).toContain('这是完整正文');
  expect(demo.content).toContain('name: 演示技能');

  const off = await api('PUT', '/skills/demo-skill/toggle', { enabled: false });
  expect(off.status).toBe(200);
  expect(off.data.skill.enabled).toBe(false);
  expect(off.data.skill.effective).toBe(false);
  expect(off.data.skill.content).toContain('这是完整正文');
  // 只写 DB 覆盖层，不改 SKILL.md 原文
  expect(fs.readFileSync(path.join(dataDir, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')).toContain('这是完整正文');

  const missing = await api('PUT', '/skills/no-such/toggle', { enabled: false });
  expect(missing.status).toBe(404);

  // Agent 管理已删除：长期 Agent 的写接口全部下线（404），只读模板路由一并移除
  expect((await api('POST', '/agents', { name: '主助手', description: '负责联调' })).status).toBe(404);
  expect((await api('PUT', `/agents/${agentId}`, { skillIds: ['demo-skill'] })).status).toBe(404);
  expect((await api('PATCH', `/agents/${agentId}`, { enabled: false })).status).toBe(404);
  expect((await api('DELETE', `/agents/${agentId}`)).status).toBe(404);
  expect((await api('POST', `/agents/${agentId}/reset`)).status).toBe(404);
  expect((await api('GET', '/agent-templates')).status).toBe(404);

  // GET /api/agents 只读：只有内置总控助手；技能直接取全局启用项（demo-skill 当前已停用，不在其中）
  const agentsRes = await api('GET', '/agents');
  expect(agentsRes.status).toBe(200);
  expect(agentsRes.data.agents.map((a: any) => a.id)).toEqual([agentId]);
  const coordinator = agentsRes.data.agents[0];
  expect(coordinator).toMatchObject({
    id: 'builtin-assistant',
    name: '总控助手',
    builtin: true,
    origin: 'builtin',
    enabled: true,
    modelConfigId: null,
    modelId: null,
    skillIds: ['other-skill'],
  });
  expect(coordinator.icon).toBeTruthy();

  // 全局重新启用后，总控可用技能跟随全局启用项
  const back = await api('PUT', '/skills/demo-skill/toggle', { enabled: true });
  expect(back.data.skill.enabled).toBe(true);
  const afterEnable = (await api('GET', '/agents')).data.agents[0];
  expect([...afterEnable.skillIds].sort()).toEqual(['demo-skill', 'other-skill']);
  const effective = assignedEffectiveSkills(store, repoDir, listSkills(store), afterEnable.skillIds);
  expect(effective.map((s: any) => s.id).sort()).toEqual(['demo-skill', 'other-skill']);
});

test('Skills 删除：移除目录、清理启停覆盖层与 Agent 引用，且不越界', async () => {
  const victimDir = path.join(dataDir, 'skills', 'delete-me');
  fs.mkdirSync(victimDir, { recursive: true });
  fs.writeFileSync(
    path.join(victimDir, 'SKILL.md'),
    '---\nname: 待删除技能\ndescription: 用于删除测试\n---\n\n待删除正文。\n',
    'utf8'
  );
  fs.writeFileSync(path.join(victimDir, 'notes.txt'), '随目录一起删除', 'utf8');
  const outsideDir = path.join(tmpBase, 'outside-skill');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'keep.txt'), '不能删', 'utf8');

  // 先停用，并写入一条历史遗留的长期 Agent 行（仍带 skillIds 引用），删除时应同时清理覆盖层与引用
  const off = await api('PUT', '/skills/delete-me/toggle', { enabled: false });
  expect(off.status).toBe(200);
  expect(store.getSkillSettings().get('delete-me')).toBe(false);
  expect([...getAgent(store, agentId).skillIds].sort()).toEqual(['demo-skill', 'other-skill']);
  expect(store.getAgentRow('agent-legacy-skills')).toBeNull();
  store.insertAgent(legacyUserAgentRow('agent-legacy-skills', ['delete-me', 'demo-skill']));

  const del = await api('DELETE', '/skills/delete-me');
  expect(del.status).toBe(200);
  expect(del.data).toEqual({ ok: true, id: 'delete-me', name: '待删除技能' });
  expect(fs.existsSync(victimDir)).toBe(false);
  expect(store.getSkillSettings().has('delete-me')).toBe(false);
  expect(store.getAgentRow('agent-legacy-skills')!.skillIds).toEqual(['demo-skill']);
  // 历史遗留 Agent 行不出现在只读目录里
  expect((await api('GET', '/agents')).data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const list = await api('GET', '/skills');
  const ids = list.data.skills.map((s: any) => s.id);
  expect(ids).not.toContain('delete-me');
  expect(ids).toContain('demo-skill');

  // 再次删除返回 404；路径穿越不能删除受管目录之外的内容
  expect((await api('DELETE', '/skills/delete-me')).status).toBe(404);
  expect((await api('DELETE', `/skills/${encodeURIComponent('../outside-skill')}`)).status).toBe(404);
  expect((await api('DELETE', `/skills/${encodeURIComponent('..\\outside-skill')}`)).status).toBe(404);
  expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);
});

test('Skills 创建、手动编辑与公共 / 私有分类', async () => {
  // 参数校验：缺少 ID 或非法 ID 不落盘
  expect((await api('POST', '/skills', { name: '缺 ID', description: 'd', body: 'b' })).status).toBe(400);
  expect((await api('POST', '/skills', { id: '../escape', name: '坏', description: 'd', body: 'b' })).status).toBe(400);

  const created = await api('POST', '/skills', {
    id: 'created-skill',
    name: '新建技能',
    description: '创建测试技能',
    version: '0.1.0',
    scope: 'normal',
    body: '# 第一版\n\n请按步骤执行。',
  });
  expect(created.status).toBe(201);
  expect(created.data.skill).toMatchObject({
    id: 'created-skill',
    name: '新建技能',
    description: '创建测试技能',
    version: '0.1.0',
    scope: 'normal',
    enabled: true,
    effective: true,
    callCount: 0,
    lastUsedAt: null,
  });
  expect(created.data.skill.body).toContain('请按步骤执行');
  const csFile = path.join(dataDir, 'skills', 'created-skill', 'SKILL.md');
  expect(fs.existsSync(csFile)).toBe(true);
  const raw1 = fs.readFileSync(csFile, 'utf8');
  expect(raw1).toContain('name: 新建技能');
  expect(raw1).toContain('请按步骤执行');
  expect((await api('POST', '/skills', { id: 'created-skill', name: '重复', description: 'd', body: 'b' })).status).toBe(409);

  // 模拟手工在磁盘上补充扩展字段，编辑后未知 frontmatter 必须保留
  fs.writeFileSync(csFile, raw1.replace('version: 0.1.0\n', 'version: 0.1.0\nlicense: MIT\n'), 'utf8');
  const edited = await api('PUT', '/skills/created-skill', {
    name: '新建技能（修订）',
    description: '创建测试技能',
    version: '0.2.0',
    scope: 'public',
    body: '# 第二版\n\n公共正文。',
  });
  expect(edited.status).toBe(200);
  expect(edited.data.skill).toMatchObject({
    name: '新建技能（修订）',
    version: '0.2.0',
    scope: 'public',
    enabled: true,
    effective: true,
  });
  expect(edited.data.skill.body).toContain('公共正文');
  const raw2 = fs.readFileSync(csFile, 'utf8');
  expect(raw2).toContain('license: MIT');
  expect(raw2).toContain('公共正文');
  expect(raw2).not.toContain('请按步骤执行');
  expect((await api('PUT', '/skills/no-such-skill', { name: 'x' })).status).toBe(404);
  expect((await api('PUT', '/skills/created-skill', { name: '' })).status).toBe(400);
  expect(fs.readFileSync(csFile, 'utf8')).toContain('新建技能（修订）');

  // Agent 管理已删除：不再有按 Agent 的技能勾选（写接口 404）；总控助手直接使用全局启用的全部 Skills
  expect((await api('PATCH', `/agents/${agentId}`, { skillIds: ['demo-skill'] })).status).toBe(404);
  const coordinatorSkills = (await api('GET', '/agents')).data.agents[0].skillIds;
  expect([...coordinatorSkills].sort()).toEqual(['created-skill', 'demo-skill', 'other-skill']);
  let effective = assignedEffectiveSkills(store, dataDir, listSkills(store), coordinatorSkills);
  expect(effective.map((s: any) => s.id).sort()).toEqual(['created-skill', 'demo-skill', 'other-skill']);

  // 全局停用公共 Skill：总控不再可见；重新启用后恢复
  const off = await api('PUT', '/skills/created-skill/toggle', { enabled: false });
  expect(off.data.skill.effective).toBe(false);
  expect((await api('GET', '/agents')).data.agents[0].skillIds).not.toContain('created-skill');
  effective = assignedEffectiveSkills(store, dataDir, listSkills(store), (await api('GET', '/agents')).data.agents[0].skillIds);
  expect(effective.map((s: any) => s.id).sort()).toEqual(['demo-skill', 'other-skill']);
  await api('PUT', '/skills/created-skill/toggle', { enabled: true });

  // 公共 → 私有 → 公共：分类（scope）仍可保存，但总控始终取全局启用项，与分类无关
  const toNormal = await api('PUT', '/skills/created-skill', { scope: 'normal' });
  expect(toNormal.status).toBe(200);
  expect(toNormal.data.skill.scope).toBe('normal');
  expect(getAgent(store, agentId).skillIds).toContain('created-skill');
  const toPublic = await api('PUT', '/skills/created-skill', { scope: 'public' });
  expect(toPublic.status).toBe(200);
  expect(toPublic.data.skill.scope).toBe('public');
  expect(getAgent(store, agentId).skillIds).toContain('created-skill');

  // 调用统计：Agent 成功通过 load_skill 读取一次正文累计一次；失败不计数
  const callLoadSkill = (skillId: string) =>
    (runner as any).executeOneTool(
      { cwd: dataDir },
      { id: 'usage-test', name: 'load_skill', arguments: '' },
      JSON.stringify({ skillId }),
      { defs: [], mcpMap: new Map(), skills: listSkills(store) },
      new AbortController().signal
    );
  const readSkill = async () =>
    (await api('GET', '/skills')).data.skills.find((s: any) => s.id === 'created-skill');
  const firstRead = await callLoadSkill('created-skill');
  expect(firstRead.success).toBe(true);
  const afterFirstRead = await readSkill();
  expect(afterFirstRead.callCount).toBe(1);
  expect(typeof afterFirstRead.lastUsedAt).toBe('number');
  const missingRead = await callLoadSkill('no-such-skill');
  expect(missingRead.success).toBe(false);
  expect((await readSkill()).callCount).toBe(1);
  await callLoadSkill('created-skill');
  expect((await readSkill()).callCount).toBe(2);
  // 目录扫描缓存：手工在磁盘修改正文后列表必须读到新内容，而不是旧缓存
  fs.writeFileSync(csFile, fs.readFileSync(csFile, 'utf8').replace('公共正文', '公共正文（缓存失效校验）'), 'utf8');
  expect((await readSkill()).content).toContain('缓存失效校验');

  // 清理，避免影响后续测试
  const del = await api('DELETE', '/skills/created-skill');
  expect(del.status).toBe(200);
  expect(fs.existsSync(path.dirname(csFile))).toBe(false);
  expect(store.getSkillScopes().has('created-skill')).toBe(false);
  expect(store.getSkillUsage().has('created-skill')).toBe(false);
});

test('会话隔离：非 Git 只能直连；Worktree 创建、写文件、提交、合并、自动清理', async () => {
  // 非 Git 工作区使用隔离模式应拒绝
  const reject = await api('POST', '/sessions', { workspaceId: nonGitWorkspaceId, agentId, title: '隔离失败', isolation: true });
  expect(reject.status).toBe(400);
  expect(String(reject.data.error)).toContain('Git');

  // 非 Git 工作区直接运行可用
  const direct = await api('POST', '/sessions', { workspaceId: nonGitWorkspaceId, agentId, title: '直连对话', isolation: false });
  expect(direct.status).toBe(201);
  expect(direct.data.session.gitMode).toBe('direct');
  expect(direct.data.session.cwd.toLowerCase()).toBe(path.resolve(nonGitDir).toLowerCase());
  const delDirect = await api('DELETE', `/sessions/${direct.data.session.id}`);
  expect(delDirect.status).toBe(200);

  // Git 工作区默认隔离：自动创建 worktree + 分支
  const created = await api('POST', '/sessions', { workspaceId: gitWorkspaceId, agentId, title: '实现新功能' });
  expect(created.status).toBe(201);
  chatSessionId = created.data.session.id;
  const session = created.data.session;
  expect(session.gitMode).toBe('worktree');
  expect(session.isolation).toBe(true);
  expect(session.worktree).toBeTruthy();
  const wtPath = session.cwd as string;
  expect(wtPath.toLowerCase().startsWith(path.resolve(worktreeRoot).toLowerCase())).toBe(true);
  expect(session.worktree.path).toBe(wtPath);
  expect(fs.existsSync(wtPath)).toBe(true);
  expect(git(wtPath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(session.worktree.branch);
  expect(session.branch).toBe(session.worktree.branch);

  // 消息上下文初始为空；空消息校验
  const msgs = await api('GET', `/sessions/${chatSessionId}/messages`);
  expect(msgs.status).toBe(200);
  expect(msgs.data.messages).toEqual([]);
  expect(msgs.data.running).toBe(false);
  expect(msgs.data.live).toBeNull();
  const emptyMsg = await api('POST', `/sessions/${chatSessionId}/messages`, { content: '   ' });
  expect(emptyMsg.status).toBe(400);
  const stop = await api('POST', `/sessions/${chatSessionId}/stop`);
  expect(stop.status).toBe(200);
  expect(stop.data.stopping).toBe(false);
  const retry = await api('POST', `/sessions/${chatSessionId}/retry`, {});
  expect(retry.status).toBe(400);

  // 会话 SSE 握手
  const sse = await firstSseChunk(`/api/sessions/${chatSessionId}/events?after=0`, 2500);
  expect(sse.contentType).toContain('text/event-stream');
  expect(sse.chunk).toContain('connected');

  // 在 worktree 中写文件 → 状态变脏 → 通过接口提交 → 工作树干净
  // 回归：已跟踪文件被修改时 porcelain 首行是 " M README.md"，前导空格不能被 trim 掉，
  // 否则路径会被切成 "EADME.md"（前端冒烟发现）。
  fs.appendFileSync(path.join(wtPath, 'README.md'), '\n修改说明\n', 'utf8');
  const stTracked = await api('GET', `/sessions/${chatSessionId}/git/status`);
  expect(stTracked.status).toBe(200);
  const tracked = stTracked.data.changedFiles.find((f: any) => f.path === 'README.md');
  expect(tracked).toBeTruthy();
  expect(tracked.status).toBe(' M');
  expect(stTracked.data.changedFiles.some((f: any) => f.path === 'EADME.md')).toBe(false);

  fs.writeFileSync(path.join(wtPath, 'note.txt'), '来自隔离会话\n', 'utf8');
  const st = await api('GET', `/sessions/${chatSessionId}/git/status`);
  expect(st.status).toBe(200);
  expect(st.data.isRepo).toBe(true);
  expect(st.data.dirty).toBe(true);
  expect(st.data.isWorktree).toBe(true);
  expect(st.data.worktreePath).toBe(wtPath);
  expect(st.data.changedFiles.some((f: any) => f.path === 'note.txt')).toBe(true);

  // 改动差异：已跟踪文件返回真实 unified diff；未跟踪新文件按新增文本展示；不在改动列表的路径拒绝读取。
  const trackedDiff = await api('GET', `/sessions/${chatSessionId}/git/diff?path=${encodeURIComponent('README.md')}`);
  expect(trackedDiff.status).toBe(200);
  expect(trackedDiff.data.path).toBe('README.md');
  expect(trackedDiff.data.untracked).toBe(false);
  expect(trackedDiff.data.binary).toBe(false);
  expect(trackedDiff.data.diff).toContain('修改说明');
  expect(trackedDiff.data.diff).toMatch(/^\+\+\+ b\/README\.md/m);
  const newDiff = await api('GET', `/sessions/${chatSessionId}/git/diff?path=${encodeURIComponent('note.txt')}`);
  expect(newDiff.status).toBe(200);
  expect(newDiff.data.untracked).toBe(true);
  expect(newDiff.data.diff).toContain('+来自隔离会话');
  const blockedDiff = await api('GET', `/sessions/${chatSessionId}/git/diff?path=${encodeURIComponent('../outside.txt')}`);
  expect(blockedDiff.status).toBe(400);
  const emptyDiff = await api('GET', `/sessions/${chatSessionId}/git/diff`);
  expect(emptyDiff.status).toBe(400);

  const commit = await api('POST', `/sessions/${chatSessionId}/git/commit`, { message: 'test: 添加隔离会话文件' });
  expect(commit.status).toBe(200);
  expect(commit.data.ok).toBe(true);
  expect(commit.data.hash).toMatch(/^[0-9a-f]{40}$/);
  expect(commit.data.shortHash.length).toBeGreaterThanOrEqual(7);
  expect(git(wtPath, 'log', '-1', '--pretty=%s')).toBe('test: 添加隔离会话文件');

  const clean = await api('GET', `/sessions/${chatSessionId}/git/status`);
  expect(clean.data.dirty).toBe(false);
  const emptyCommit = await api('POST', `/sessions/${chatSessionId}/git/commit`, { message: 'test: 空提交' });
  expect(emptyCommit.status).toBeGreaterThanOrEqual(400);

  // 看板任务（稍后）共用主工作区前先合并回 main：自动清理干净的已合并 worktree，保留分支
  const merge = await api('POST', `/sessions/${chatSessionId}/merge`);
  expect(merge.status).toBe(200);
  expect(merge.data.ok).toBe(true);
  expect(merge.data.worktreeCleaned).toBe(true);
  expect(merge.data.baseBranch).toBe('main');
  expect(merge.data.branch).toBe(session.worktree.branch);
  expect(merge.data.mergeCommit).toMatch(/^[0-9a-f]{7,40}$/);
  expect(fs.existsSync(path.join(repoDir, 'note.txt'))).toBe(true);
  expect(git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  expect(git(repoDir, 'status', '--porcelain')).toBe('');
  expect(git(repoDir, 'branch', '--list', session.worktree.branch)).toContain(session.worktree.branch);

  // 在文件夹显示：通过注入的 opener 验证，不真的弹出资源管理器；工作区仍然保留
  const revealedBefore = revealedDirs.length;
  const reveal = await api('POST', `/workspaces/${gitWorkspaceId}/reveal`);
  expect(reveal.status).toBe(200);
  expect(reveal.data.ok).toBe(true);
  expect(path.resolve(reveal.data.path).toLowerCase()).toBe(fs.realpathSync.native(repoDir).toLowerCase());
  expect(revealedDirs.length).toBe(revealedBefore + 1);
  expect(path.resolve(revealedDirs[revealedDirs.length - 1]).toLowerCase()).toBe(fs.realpathSync.native(repoDir).toLowerCase());
  const missingReveal = await api('POST', '/workspaces/no-such-workspace/reveal');
  expect(missingReveal.status).toBe(404);
});

test('看板任务：创建即执行中、状态历史、排序与 worktree 清理', async () => {
  const empty = await api('POST', '/tasks', { title: '仅建卡任务', agentId, workspaceId: gitWorkspaceId, description: '   ' });
  expect(empty.status).toBe(201);
  expect(empty.data.runId).toBeNull();
  const task = empty.data.task;
  expect(task.task.status).toBe('in_progress');
  expect(task.kind).toBe('task');
  expect(task.gitMode).toBe('worktree');
  expect(fs.existsSync(task.cwd)).toBe(true);
  const taskId = task.id;
  const taskWorktreeId = task.worktree.id;

  const extra = await api('POST', '/tasks', { title: '临时任务', agentId, workspaceId: gitWorkspaceId, description: '' });
  expect(extra.status).toBe(201);
  await api('DELETE', `/tasks/${extra.data.task.id}`);

  const badTitle = await api('POST', '/tasks', { title: '', agentId, workspaceId: gitWorkspaceId });
  expect(badTitle.status).toBe(400);
  // Agent 管理已删除：新任务固定由内置总控承担，请求里的旧/未知 agentId 不再报错也不再生效
  const legacyAgentTask = await api('POST', '/tasks', {
    title: '旧 agentId 回退总控',
    agentId: 'legacy-user-agent',
    workspaceId: gitWorkspaceId,
    autoFlow: false,
  });
  expect(legacyAgentTask.status).toBe(201);
  expect(legacyAgentTask.data.task.agentId).toBe('builtin-assistant');
  expect(legacyAgentTask.data.task.agentName).toBe('总控助手');
  expect((await api('DELETE', `/tasks/${legacyAgentTask.data.task.id}`)).status).toBe(200);

  const moved = await api('PATCH', `/tasks/${taskId}`, { status: 'done' });
  expect(moved.status).toBe(200);
  expect(moved.data.task.task.status).toBe('done');
  const ordered = await api('PATCH', `/tasks/${taskId}`, { order: 42 });
  expect(ordered.status).toBe(200);
  expect(ordered.data.task.task.order).toBe(42);
  const badStatus = await api('PATCH', `/tasks/${taskId}`, { status: 'nonsense' });
  expect(badStatus.status).toBe(400);

  const history = await api('GET', `/tasks/${taskId}/history`);
  expect(history.status).toBe(200);
  expect(history.data.history.map((h: any) => h.toStatus)).toEqual(['in_progress', 'done']);
  expect(history.data.history[0].fromStatus).toBeNull();

  const board = await api('GET', '/tasks');
  expect(board.status).toBe(200);
  const inBoard = board.data.tasks.find((x: any) => x.id === taskId);
  expect(inBoard.task.status).toBe('done');
  expect(inBoard.task.order).toBe(42);

  // 清理 worktree（保留会话），再删除任务
  const cleanup = await api('POST', `/sessions/${taskId}/worktree/cleanup`, { deleteBranch: true });
  expect(cleanup.status).toBe(200);
  expect(cleanup.data.removed).toBe(true);
  expect(fs.existsSync(task.cwd)).toBe(false);

  const wts = await api('GET', '/worktrees');
  expect(wts.status).toBe(200);
  const rec = wts.data.worktrees.find((w: any) => w.id === taskWorktreeId);
  expect(rec.status).toBe('removed');

  const del = await api('DELETE', `/tasks/${taskId}`);
  expect(del.status).toBe(200);
  expect(del.data.ok).toBe(true);
  const after = await api('GET', `/sessions/${taskId}`);
  expect(after.status).toBe(404);
});

test('MCP：OpenCode 导入、stdio 启停、工具发现/调用、注入与解绑', async () => {
  const opencodeConfig = path.join(tmpBase, 'opencode.json');
  fs.writeFileSync(
    opencodeConfig,
    JSON.stringify({
      mcp: {
        servers: {
          'imported-echo': {
            type: 'local',
            command: ['node', 'x.js'],
            environment: { SAMPLE_FLAG: '1' },
            enabled: true,
          },
        },
      },
    }),
    'utf8'
  );
  process.env.OPENCODE_CONFIG = opencodeConfig;

  const preview = await api('GET', '/mcp/import/opencode');
  expect(preview.status).toBe(200);
  expect(preview.data.available).toBe(true);
  expect(preview.data.sourcePath).toBe(opencodeConfig);
  expect(preview.data.candidates).toHaveLength(1);
  const cand = preview.data.candidates[0];
  expect(cand.name).toBe('imported-echo');
  expect(cand.transport).toBe('stdio');
  expect(cand.command).toBe('node');
  expect(cand.args).toEqual(['x.js']);
  expect(cand.env).toEqual({ SAMPLE_FLAG: '1' });
  expect(cand.alreadyExists).toBe(false);

  const imported = await api('POST', '/mcp/import/opencode', {});
  expect(imported.status).toBe(200);
  expect(imported.data.imported).toHaveLength(1);
  const imp = imported.data.imported[0];
  expect(imp.name).toBe('imported-echo');
  expect(imp.enabled).toBe(true);
  expect(imp.autoStart).toBe(false);
  expect(imp.runtime.status).toBe('stopped');
  await api('DELETE', `/mcp/${imp.id}`);

  const created = await api('POST', '/mcp', {
    name: 'Echo Fixture',
    transport: 'stdio',
    command: process.execPath,
    args: [fixture],
    enabled: true,
    autoStart: true,
  });
  expect(created.status).toBe(201);
  const srv = created.data.server;
  expect(srv.runtime).toMatchObject({ status: 'running' });
  expect(srv.runtime.tools.map((t: any) => t.name)).toEqual(['echo']);
  expect(srv.slug).toBe('echo-fixture');
  const mcpId = srv.id as string;

  const dup = await api('POST', '/mcp', {
    name: 'echo fixture',
    transport: 'stdio',
    command: process.execPath,
    args: [fixture],
    enabled: false,
    autoStart: false,
  });
  expect(dup.status).toBe(409);

  const call = await mcp.callTool(mcpId, 'echo', { text: 'hello-mcp' });
  expect(call.success).toBe(true);
  expect(String(call.result)).toContain('echo:hello-mcp');
  const missingTool = await mcp.callTool(mcpId, 'no_such_tool', {});
  expect(missingTool.success).toBe(false);

  // Agent 管理已删除：总控助手直接使用全局启用的 MCP（不再有按 Agent 的绑定写接口）
  const coordinator = (await api('GET', '/agents')).data.agents.find((a: any) => a.id === 'builtin-assistant');
  expect(coordinator).toBeTruthy();
  expect(coordinator.mcpServerIds).toContain(mcpId);
  expect((await api('PUT', '/agents/builtin-assistant', { mcpServerIds: [mcpId] })).status).toBe(404);
  expect((await api('POST', '/agents', { name: 'MCP 助手', mcpServerIds: [mcpId] })).status).toBe(404);

  // 常规会话只读边界不注入 MCP；编排器真实任务工具集必须能看到绑定的 MCP。
  const consult = await api('POST', '/sessions', {
    workspaceId: gitWorkspaceId, agentId: 'builtin-assistant', title: 'MCP 咨询', isolation: false,
  });
  expect(consult.status).toBe(201);
  const consultRow = store.getSessionRow(consult.data.session.id);
  if (!consultRow) throw new Error('missing consult session');
  const consultTools = await (runner as any).buildToolset(consultRow, getAgent(store, 'builtin-assistant'), undefined, '', false);
  expect(consultTools.defs.map((d: any) => d.function.name)).not.toContain(`mcp__${srv.slug}__echo`);
  const createdTask = await api('POST', '/tasks', {
    title: 'MCP 执行', workspaceId: gitWorkspaceId, description: '',
  });
  expect(createdTask.status).toBe(201);
  expect(createdTask.data.task.agentId).toBe('builtin-assistant');
  const taskId = createdTask.data.task.id as string;
  const executionTaskId = taskId;
  const taskRow = store.getSessionRow(taskId);
  if (!taskRow) throw new Error('missing execution task');
  const taskTools = async () => {
    const toolset = await (runner as any).buildToolset(taskRow, getAgent(store, taskRow.agentId), { mode: 'plan' }, '', false);
    return toolset.defs.map((d: any) => d.function.name as string);
  };
  expect(await taskTools()).toContain(`mcp__${srv.slug}__echo`);

  // 停止后不再注入
  const stopped = await api('POST', `/mcp/${mcpId}/stop`);
  expect(stopped.status).toBe(200);
  expect(stopped.data.server.runtime.status).toBe('stopped');
  expect(await taskTools()).not.toContain(`mcp__${srv.slug}__echo`);
  const callStopped = await mcp.callTool(mcpId, 'echo', { text: 'x' });
  expect(callStopped.success).toBe(false);

  // 重启恢复
  const restarted = await api('POST', `/mcp/${mcpId}/restart`);
  expect(restarted.status).toBe(200);
  expect(restarted.data.server.runtime.status).toBe('running');
  expect(await taskTools()).toContain(`mcp__${srv.slug}__echo`);

  // 停用服务 → 停止且不可注入
  const disabled = await api('PUT', `/mcp/${mcpId}`, { enabled: false });
  expect(disabled.status).toBe(200);
  expect(disabled.data.server.enabled).toBe(false);
  expect(disabled.data.server.runtime.status).toBe('stopped');
  expect(await taskTools()).not.toContain(`mcp__${srv.slug}__echo`);

  const logs = await api('GET', `/mcp/${mcpId}/logs`);
  expect(logs.status).toBe(200);
  expect(Array.isArray(logs.data.logs)).toBe(true);

  const removed = await api('DELETE', `/mcp/${mcpId}`);
  expect(removed.status).toBe(200);
  if (executionTaskId) {
    const cwd = store.getSessionRow(executionTaskId)?.cwd || '';
    const cleanup = await api('POST', `/sessions/${executionTaskId}/worktree/cleanup`, { deleteBranch: true });
    expect(cleanup.status).toBe(200);
    expect(cleanup.data.removed).toBe(true);
    expect(fs.existsSync(cwd)).toBe(false);
    expect((await api('DELETE', `/tasks/${executionTaskId}`)).status).toBe(200);
  }
  // 服务被停用/删除后，总控的只读视图与运行时工具集都不再注入它
  const agentsAfter = await api('GET', '/agents');
  const coordinatorAfter = agentsAfter.data.agents.find((a: any) => a.id === 'builtin-assistant');
  expect(coordinatorAfter.mcpServerIds).not.toContain(mcpId);
});

test('资源删除：会话与工作区清理，内置总控不可删除/停用', async () => {
  // 总控是内置只读成员：删除/停用/重置一律 404（不再有“引用保护/停用”分支）
  expect((await api('DELETE', `/agents/${agentId}`)).status).toBe(404);
  expect((await api('PATCH', `/agents/${agentId}`, { enabled: false })).status).toBe(404);
  expect((await api('POST', `/agents/${agentId}/reset`)).status).toBe(404);
  // 请求里传旧 agentId 也不会失败：新会话固定由内置总控承担
  const stillCreated = await api('POST', '/sessions', {
    workspaceId: gitWorkspaceId,
    agentId: 'legacy-user-agent',
    title: '新会话固定总控',
    isolation: false,
  });
  expect(stillCreated.status).toBe(201);
  expect(stillCreated.data.session.agentId).toBe('builtin-assistant');
  expect(stillCreated.data.session.agentName).toBe('总控助手');
  expect((await api('DELETE', `/sessions/${stillCreated.data.session.id}`)).status).toBe(200);

  const delSession = await api('DELETE', `/sessions/${chatSessionId}`);
  expect(delSession.status).toBe(200);
  expect(delSession.data.ok).toBe(true);

  const delWs = await api('DELETE', `/workspaces/${gitWorkspaceId}`);
  expect(delWs.status).toBe(200);
  const delNonGit = await api('DELETE', `/workspaces/${nonGitWorkspaceId}`);
  expect(delNonGit.status).toBe(200);

  const unknown = await api('GET', '/no-such-endpoint');
  expect(unknown.status).toBe(404);
});

test('默认工作区：设置切换、归档/恢复与删除迁移', async () => {
  const settingsRes = await api('GET', '/settings');
  expect(settingsRes.status).toBe(200);
  const defaultId = settingsRes.data.defaultWorkspaceId as string;
  const defaultDir = settingsRes.data.defaultWorkspacePath as string;
  expect(path.resolve(defaultDir).toLowerCase()).toBe(
    fs.realpathSync.native(path.join(tmpBase, 'default-workspace-root')).toLowerCase()
  );
  expect(path.resolve(settingsRes.data.defaultWorkspaceAutoRoot).toLowerCase()).toBe(
    path.resolve(path.join(tmpBase, 'default-workspace-root')).toLowerCase()
  );

  const wsA = await api('POST', '/workspaces', { path: nonGitDir, name: 'A 工作区' });
  expect(wsA.status).toBe(201);
  const wsAId = wsA.data.workspace.id as string;
  const plainB = path.join(tmpBase, 'plain-dir-b');
  fs.mkdirSync(plainB, { recursive: true });
  const wsB = await api('POST', '/workspaces', { path: plainB, name: 'B 工作区' });
  expect(wsB.status).toBe(201);

  // Agent 管理已删除：下面创建的会话与任务固定使用内置总控
  const testAgentId = 'builtin-assistant';

  // 未指定工作区的新会话自动归入默认工作区
  const fallbackSession = await api('POST', '/sessions', {
    agentId: testAgentId,
    title: '未指定工作区',
    isolation: false,
  });
  expect(fallbackSession.status).toBe(201);
  expect(fallbackSession.data.session.workspaceId).toBe(defaultId);
  expect(fallbackSession.data.session.archivedAt).toBeNull();

  // 在 A 工作区创建普通会话与一个看板任务
  const chatA = await api('POST', '/sessions', {
    workspaceId: wsAId,
    agentId: testAgentId,
    title: 'A 工作区会话',
    isolation: false,
  });
  expect(chatA.status).toBe(201);
  const chatAId = chatA.data.session.id as string;
  const taskA = await api('POST', '/tasks', {
    title: 'A 工作区任务',
    agentId: testAgentId,
    workspaceId: wsAId,
    description: '',
    isolation: false,
    // 本用例只验证工作区归档/删除时的会话迁移，显式关闭自动流转，避免后台计划任务与归档操作竞态。
    autoFlow: false,
  });
  expect(taskA.status).toBe(201);
  expect(taskA.data.runId).toBeNull();
  const taskAId = taskA.data.task.id as string;

  // 切换默认工作区到 A，并校验非法设置
  const setA = await api('PUT', '/settings', { defaultWorkspaceId: wsAId });
  expect(setA.status).toBe(200);
  expect(setA.data.defaultWorkspaceId).toBe(wsAId);
  expect(setA.data.defaultWorkspaceName).toBe('A 工作区');
  const afterSet = await api('GET', '/workspaces');
  expect(afterSet.data.workspaces.filter((w: any) => w.isDefault).map((w: any) => w.id)).toEqual([wsAId]);
  const badDefault = await api('PUT', '/settings', { defaultWorkspaceId: 'no-such-workspace' });
  expect(badDefault.status).toBe(404);
  const emptyDefault = await api('PUT', '/settings', { defaultWorkspaceId: '' });
  expect(emptyDefault.status).toBe(400);

  // 当前默认工作区不可删除
  const blockedDelete = await api('DELETE', `/workspaces/${wsAId}`);
  expect(blockedDelete.status).toBe(409);
  expect(String(blockedDelete.data.error)).toContain('默认工作区不能删除');

  // 归档工作区：普通会话与任务都从默认列表隐藏，但任务仍留在看板且可恢复
  const archivedAll = await api('POST', `/workspaces/${wsAId}/archive`);
  expect(archivedAll.status).toBe(200);
  expect(archivedAll.data.archived).toBe(2);
  const plainSessions = await api('GET', '/sessions');
  const plainIds = plainSessions.data.sessions.map((s: any) => s.id);
  expect(plainIds).not.toContain(chatAId);
  expect(plainIds).not.toContain(taskAId);
  expect(plainIds).toContain(fallbackSession.data.session.id);
  expect(plainSessions.data.sessions.find((s: any) => s.id === fallbackSession.data.session.id).workspaceId).toBe(
    defaultId
  );
  const allSessions = await api('GET', '/sessions?includeArchived=true');
  const archivedChat = allSessions.data.sessions.find((s: any) => s.id === chatAId);
  const archivedTask = allSessions.data.sessions.find((s: any) => s.id === taskAId);
  expect(archivedChat.archivedAt).toEqual(expect.any(Number));
  expect(archivedTask.archivedAt).toEqual(expect.any(Number));
  const tasksAfterArchive = await api('GET', '/tasks');
  expect(tasksAfterArchive.status).toBe(200);
  expect(tasksAfterArchive.data.tasks.map((t: any) => t.id)).toContain(taskAId);
  const history = await api('GET', `/tasks/${taskAId}/history`);
  expect(history.status).toBe(200);
  const again = await api('POST', `/workspaces/${wsAId}/archive`);
  expect(again.data.archived).toBe(0);

  // 单独恢复一个会话；发送消息也会自动取消归档（这里只验证 PATCH 恢复与默认列表）
  const restored = await api('PATCH', `/sessions/${chatAId}`, { archived: false });
  expect(restored.status).toBe(200);
  expect(restored.data.session.archivedAt).toBeNull();
  const plainAfterRestore = await api('GET', '/sessions');
  expect(plainAfterRestore.data.sessions.map((s: any) => s.id)).toContain(chatAId);
  const restoreTask = await api('PATCH', `/sessions/${taskAId}`, { archived: false });
  expect(restoreTask.status).toBe(200);
  expect(restoreTask.data.session.archivedAt).toBeNull();

  // 暂时把默认工作区切回初始默认，再把已归档的一个会话和一个任务归档后测试删除迁移
  const backToInitial = await api('PUT', '/settings', { defaultWorkspaceId: defaultId });
  expect(backToInitial.status).toBe(200);
  expect(backToInitial.data.defaultWorkspaceId).toBe(defaultId);

  // 先把任务再次归档，确认删除工作区时归档任务也会一并迁移
  expect((await api('PATCH', `/sessions/${taskAId}`, { archived: true })).status).toBe(200);
  const removed = await api('DELETE', `/workspaces/${wsAId}`);
  expect(removed.status).toBe(200);
  expect(removed.data.ok).toBe(true);
  expect(removed.data.movedSessions).toBe(2);
  expect(removed.data.movedTasks).toBe(1);
  expect(removed.data.defaultWorkspaceId).toBe(defaultId);
  expect(String(removed.data.message)).toContain('默认工作区');
  const wsAfterDelete = await api('GET', '/workspaces');
  expect(wsAfterDelete.data.workspaces.map((w: any) => w.id)).not.toContain(wsAId);
  expect(wsAfterDelete.data.workspaces.filter((w: any) => w.isDefault).map((w: any) => w.id)).toEqual([defaultId]);

  const listedAfterDelete = await api('GET', '/sessions?includeArchived=true');
  const movedChat = listedAfterDelete.data.sessions.find((s: any) => s.id === chatAId);
  const movedTask = listedAfterDelete.data.sessions.find((s: any) => s.id === taskAId);
  expect(movedChat.workspaceId).toBe(defaultId);
  expect(movedChat.archivedAt).toBeNull();
  expect(path.resolve(movedChat.cwd).toLowerCase()).toBe(fs.realpathSync.native(nonGitDir).toLowerCase());
  expect(movedTask.workspaceId).toBe(defaultId);
  expect(movedTask.archivedAt).toEqual(expect.any(Number));
  // 磁盘目录与执行目录不因删除工作区被删
  expect(fs.existsSync(nonGitDir)).toBe(true);
  expect(fs.existsSync(movedChat.cwd)).toBe(true);
  // 归档任务仍在看板上，删除工作区后仍可继续管理
  const tasksAfterDelete = await api('GET', '/tasks');
  expect(tasksAfterDelete.data.tasks.map((t: any) => t.id)).toContain(taskAId);

  // 没有会话的工作区删除也应成功并返回 0
  const removedB = await api('DELETE', `/workspaces/${wsB.data.workspace.id}`);
  expect(removedB.status).toBe(200);
  expect(removedB.data.movedSessions).toBe(0);
  const missingDelete = await api('DELETE', '/workspaces/no-such-workspace');
  expect(missingDelete.status).toBe(404);
  const missingArchive = await api('POST', '/workspaces/no-such-workspace/archive');
  expect(missingArchive.status).toBe(404);

  // 清理本测试创建的会话，避免影响后续
  for (const id of [fallbackSession.data.session.id, chatAId]) {
    expect((await api('DELETE', `/sessions/${id}`)).status).toBe(200);
  }
  expect((await api('DELETE', `/tasks/${taskAId}`)).status).toBe(200);
});

test('模型供应商目录：内置预设、协议与分类可见', async () => {
  const res = await api('GET', '/providers/catalog');
  expect(res.status).toBe(200);
  expect(Array.isArray(res.data.presets)).toBe(true);
  expect(res.data.presets.length).toBeGreaterThanOrEqual(45);
  const ids = res.data.presets.map((p: any) => p.id);
  for (const id of ['openai', 'anthropic', 'google', 'deepseek', 'openrouter', 'ollama', 'lmstudio', 'azure', 'google-vertex', 'cloudflare-workers-ai', 'opencode-go', 'opencode', 'alibaba-cn', 'zhipuai', 'siliconflow-cn', 'tencent-tokenhub', 'iflytek', 'nebius', 'hyperbolic', 'lambda', 'poe']) {
    expect(ids).toContain(id);
  }
  const protoIds = res.data.protocols.map((p: any) => p.id);
  expect(protoIds).toEqual(expect.arrayContaining(['openai', 'anthropic', 'gemini', 'ollama']));
  expect(res.data.categories.length).toBeGreaterThanOrEqual(4);
  const openai = res.data.presets.find((p: any) => p.id === 'openai');
  expect(openai.label).toBeTruthy();
  expect(openai.baseUrl).toContain('openai.com');
});

test('长期记忆：CRUD、筛选、注入设置与统计', async () => {
  const empty = await api('GET', '/memory');
  expect(empty.status).toBe(200);
  expect(Array.isArray(empty.data.memories)).toBe(true);
  expect(empty.data.settings.injectionEnabled).toBe(true);

  const bad = await api('POST', '/memory', { title: '空内容', content: '  ' });
  expect(bad.status).toBe(400);

  const created = await api('POST', '/memory', {
    title: '接口约定',
    content: '所有新增 REST 路由统一挂在 /api 下',
    scope: 'project',
    category: 'convention',
    tags: ['api', 'rest'],
  });
  expect(created.status).toBe(201);
  const id = created.data.memory.id as string;
  expect(created.data.memory.source).toBe('manual');
  expect(created.data.memory.enabled).toBe(true);

  const searched = await api('GET', '/memory?query=响应格式&scope=project');
  expect(searched.status).toBe(200);
  expect(searched.data.memories.map((m: any) => m.id)).toContain(id);
  const otherScope = await api('GET', '/memory?query=响应格式&scope=user');
  expect(otherScope.data.memories.map((m: any) => m.id)).not.toContain(id);

  const updated = await api('PUT', `/memory/${id}`, { content: '所有新增 REST 路由统一挂在 /api 下，并返回 JSON', enabled: false });
  expect(updated.status).toBe(200);
  expect(updated.data.memory.content).toContain('返回 JSON');
  expect(updated.data.memory.enabled).toBe(false);
  expect(searched.data.stats).toBeTruthy();

  const settings = await api('PUT', '/memory/settings', { injectionEnabled: true, autoExtract: false, maxInjected: 5, maxChars: 1500 });
  expect(settings.status).toBe(200);
  expect(settings.data.settings.autoExtract).toBe(false);
  expect(settings.data.settings.maxInjected).toBe(5);
  expect(settings.data.settings.maxChars).toBe(1500);
  // 恢复默认，避免影响其它测试
  await api('PUT', '/memory/settings', { autoExtract: true, maxInjected: 12 });

  const removed = await api('DELETE', `/memory/${id}`);
  expect(removed.status).toBe(200);
  const after = await api('GET', '/memory?query=响应格式');
  expect(after.data.memories.map((m: any) => m.id)).not.toContain(id);
  const delMissing = await api('DELETE', `/memory/${id}`);
  expect(delMissing.status).toBe(404);
});

test('会话上下文状态、手动压缩入口与用量汇总', async () => {
  // Agent 管理已删除：新会话固定使用内置总控，无需再创建一个临时长期 Agent
  const created = await api('POST', '/sessions', { title: '上下文压缩测试', isolation: false });
  expect(created.status).toBe(201);
  expect(created.data.session.agentId).toBe('builtin-assistant');
  expect(created.data.session.agentName).toBe('总控助手');
  const sid = created.data.session.id as string;

  const ctx = await api('GET', `/sessions/${sid}/context`);
  expect(ctx.status).toBe(200);
  // 接口契约与前端一致：{ context: SessionContextView }
  expect(ctx.data.context.totalMessages).toBe(0);
  expect(ctx.data.context.autoCompact).toBe(true);
  expect(ctx.data.context.estimatedTokens).toBeGreaterThanOrEqual(0);
  expect(ctx.data.context.contextWindow).toBeGreaterThan(0);

  const compact = await api('POST', `/sessions/${sid}/compact`, {});
  expect(compact.status).toBe(200);
  expect(compact.data.compacted).toBe(false);
  expect(String(compact.data.reason)).toContain('还没有消息');
  expect(compact.data.context.totalMessages).toBe(0);

  const reset = await api('DELETE', `/sessions/${sid}/context/summary`);
  expect(reset.status).toBe(200);
  expect(reset.data.ok).toBe(true);
  expect(reset.data.context.summary).toBeFalsy();

  const usage = await api('GET', '/usage?days=30');
  expect(usage.status).toBe(200);
  expect(usage.data).toHaveProperty('totals');
  expect(usage.data).toHaveProperty('byModel');
  expect(usage.data).toHaveProperty('bySource');
  expect(usage.data).toHaveProperty('byDay');

  const missing = await api('GET', '/sessions/no-such-session/context');
  expect(missing.status).toBe(404);

  expect((await api('DELETE', `/sessions/${sid}`)).status).toBe(200);
});

test('2.4 工作区环境预检与夜航队列 API', async () => {
  const nightWsDir = path.join(tmpBase, 'night-ws');
  fs.mkdirSync(nightWsDir, { recursive: true });
  git(nightWsDir, 'init', '-b', 'main');
  git(nightWsDir, 'config', 'user.name', 'StarUp Tester');
  git(nightWsDir, 'config', 'user.email', 'tester@starup.local');
  fs.writeFileSync(path.join(nightWsDir, 'package.json'), JSON.stringify({ name: 'night-demo', scripts: { test: 'jest' } }), 'utf8');
  git(nightWsDir, 'add', '-A');
  git(nightWsDir, 'commit', '-m', 'init night demo');
  const nightWs = await api('POST', '/workspaces', { path: nightWsDir, name: '夜航测试工作区' });
  expect(nightWs.status).toBe(201);
  const nightWorkspaceId = nightWs.data.workspace.id as string;

  const preflight = await api('GET', `/workspaces/${nightWorkspaceId}/preflight`);
  expect(preflight.status).toBe(200);
  expect(preflight.data.workspaceId).toBe(nightWorkspaceId);
  expect(Array.isArray(preflight.data.checks)).toBe(true);
  expect(preflight.data.checks.map((c: any) => c.id)).toEqual(
    expect.arrayContaining(['path', 'git', 'node', 'package', 'dependencies', 'scripts'])
  );
  expect(preflight.data.checks.find((c: any) => c.id === 'git').status).toBe('pass');

  const missing = await api('GET', '/workspaces/no-such-workspace/preflight');
  expect(missing.status).toBe(404);
  expect((await api('GET', '/night-shift')).status).toBe(200);
  expect((await api('POST', '/night-shift/jobs', { prompt: '   ' })).status).toBe(400);

  const future = Date.now() + 60 * 60 * 1000;
  const created = await api('POST', '/night-shift/jobs', {
    prompt: '早上前整理一份 README 待办清单，但不修改文件',
    scheduledFor: future,
    autoApprovePlan: false,
    workspaceId: nightWorkspaceId,
  });
  expect(created.status).toBe(201);
  const jobId = created.data.job.id as string;
  expect(created.data.job.status).toBe('queued');
  expect(created.data.job.title).toContain('早上前整理');
  expect(created.data.job.autoApprovePlan).toBe(false);

  const patched = await api('PATCH', `/night-shift/jobs/${jobId}`, { title: '夜航：只读整理待办', autoApprovePlan: true });
  expect(patched.status).toBe(200);
  expect(patched.data.job.title).toBe('夜航：只读整理待办');
  expect(patched.data.job.autoApprovePlan).toBe(true);

  const list = await api('GET', '/night-shift');
  expect(list.status).toBe(200);
  expect(list.data.jobs.map((j: any) => j.id)).toContain(jobId);
  const afterFuture = Date.now() + 2 * 60 * 60 * 1000;
  const report = await api('GET', `/night-shift/report?since=0&until=${afterFuture}`);
  expect(report.status).toBe(200);
  expect(report.data.title).toBe('夜航早报');
  expect(report.data.counts.active).toBeGreaterThanOrEqual(1);
  expect(report.data.groups.map((g: any) => g.key)).toEqual([
    'completed',
    'awaitingAcceptance',
    'awaitingPlan',
    'failed',
    'active',
    'cancelled',
  ]);
  // 未到点且手动巡检不应消耗模型
  const tick = await api('POST', '/night-shift/tick');
  expect(tick.status).toBe(200);
  expect(tick.data.jobs.find((j: any) => j.id === jobId).status).toBe('queued');

  const cancelled = await api('POST', `/night-shift/jobs/${jobId}/cancel`);
  expect(cancelled.status).toBe(200);
  expect(cancelled.data.job.status).toBe('cancelled');
  expect((await api('POST', `/night-shift/jobs/${jobId}/cancel`)).status).toBe(400);
  expect((await api('DELETE', `/night-shift/jobs/${jobId}`)).status).toBe(200);
  expect((await api('GET', '/night-shift')).data.jobs.map((j: any) => j.id)).not.toContain(jobId);
  expect((await api('DELETE', `/workspaces/${nightWorkspaceId}`)).status).toBe(200);
});

test('2.4 自迭代中心：绑定源码仓库、就绪状态与建议', async () => {
  const srcDir = path.join(tmpBase, 'self-src');
  fs.mkdirSync(srcDir, { recursive: true });
  git(srcDir, 'init', '-b', 'main');
  git(srcDir, 'config', 'user.name', 'StarUp Tester');
  git(srcDir, 'config', 'user.email', 'tester@starup.local');
  fs.writeFileSync(
    path.join(srcDir, 'package.json'),
    JSON.stringify({ name: 'starup', version: '2.4.0-test', scripts: { test: 'jest', build: 'tsc', 'web:build': 'vite build' } }, null, 2),
    'utf8'
  );
  git(srcDir, 'add', '-A');
  git(srcDir, 'commit', '-m', 'init starup source');

  const ws = await api('POST', '/workspaces', { path: srcDir, name: 'StarUp 源码' });
  expect(ws.status).toBe(201);
  const wsId = ws.data.workspace.id as string;
  const before = await api('GET', '/self-iteration');
  expect(before.status).toBe(200);
  expect(before.data.loop.length).toBeGreaterThanOrEqual(6);
  expect(before.data.loop.find((l: any) => l.key === 'safe_conversational_tuning').ready).toBe(false);
  expect(before.data.loop.find((l: any) => l.key === 'deploy_guard').ready).toBe(false);

  const bound = await api('PUT', '/self-iteration/settings', { sourceWorkspaceId: wsId, autoSuggest: true });
  expect(bound.status).toBe(200);
  expect(bound.data.source.workspaceId).toBe(wsId);
  expect(bound.data.source.isStarUpRepo).toBe(true);
  expect(bound.data.source.exists).toBe(true);
  expect(bound.data.source.repoVersion).toBe('2.4.0-test');
  expect(bound.data.source.branch).toBe('main');
  expect(bound.data.source.dirtyFiles).toBe(0);
  expect(bound.data.source.relation).toBe('different');
  const sourceCheck = bound.data.readiness.find((c: any) => c.id === 'source_bound');
  expect(sourceCheck.status).toBe('pass');
  expect(bound.data.readiness.find((c: any) => c.id === 'source_version').status).toBe('warn');
  expect(bound.data.readiness.find((c: any) => c.id === 'regression').status).toBe('pass');
  expect(bound.data.suggestions.length).toBeGreaterThan(0);
  expect(bound.data.suggestions[0]).toHaveProperty('taskPrompt');
  expect(bound.data.deploy.commands.map((c: any) => c.command)).toContain('npm test');
  expect(bound.data.stats.enabledProviders).toBeGreaterThanOrEqual(1);

  const off = await api('PUT', '/self-iteration/settings', { autoSuggest: false });
  expect(off.data.suggestions).toEqual([]);
  const expired = await api('POST', '/self-iteration/suggestions/not-exist/task');
  expect(expired.status).toBe(400);
  const on = await api('PUT', '/self-iteration/settings', { autoSuggest: true });
  expect(on.data.suggestions.length).toBeGreaterThan(0);
  const missing = await api('POST', '/self-iteration/suggestions/not-exist/task');
  expect(missing.status).toBe(404);
  const unknownWs = await api('PUT', '/self-iteration/settings', { sourceWorkspaceId: 'no-such-workspace' });
  expect(unknownWs.status).toBe(400);
  await api('PUT', '/self-iteration/settings', { sourceWorkspaceId: null, autoSuggest: true });
});

test('2.4 验收单汇总与可分享只读链接', async () => {
  const acceptWsDir = path.join(tmpBase, 'accept-ws');
  fs.mkdirSync(acceptWsDir, { recursive: true });
  git(acceptWsDir, 'init', '-b', 'main');
  git(acceptWsDir, 'config', 'user.name', 'StarUp Tester');
  git(acceptWsDir, 'config', 'user.email', 'tester@starup.local');
  fs.writeFileSync(path.join(acceptWsDir, 'README.md'), '# accept demo\n', 'utf8');
  git(acceptWsDir, 'add', '-A');
  git(acceptWsDir, 'commit', '-m', 'init accept demo');
  const acceptWs = await api('POST', '/workspaces', { path: acceptWsDir, name: '验收单测试工作区' });
  expect(acceptWs.status).toBe(201);
  const acceptWorkspaceId = acceptWs.data.workspace.id as string;
  const agents = await api('GET', '/agents');
  const agentsList = agents.data.agents || [];
  // 只读目录仅有内置总控，任务固定由它承担
  expect(agentsList.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const pickedAgent = agentsList[0];
  const agentId = pickedAgent.id as string;
  const created = await api('POST', '/tasks', {
    title: '验收单分享测试 <script>alert(1)</script>',
    description: '',
    agentId,
    workspaceId: acceptWorkspaceId,
    isolation: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id as string;

  const report = await api('GET', `/tasks/${taskId}/acceptance-report`);
  expect(report.status).toBe(200);
  expect(report.data.taskId).toBe(taskId);
  expect(report.data.title).toContain('验收单分享测试');
  expect(report.data).toHaveProperty('verification');
  expect(report.data).toHaveProperty('changes');
  expect(report.data).toHaveProperty('risks');
  expect(typeof report.data.conclusion).toBe('string');

  const shared = await api('POST', `/tasks/${taskId}/acceptance-report/share`, {});
  expect(shared.status).toBe(200);
  expect(shared.data.share.url).toContain('/share/report/');
  expect(shared.data.share.token.length).toBeGreaterThan(16);
  const origin = base.replace(/\/api$/, '');
  const page = await fetch(origin + shared.data.share.path);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-type')).toContain('text/html');
  const html = await page.text();
  expect(html).toContain('验收单');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).not.toContain('<script>alert(1)</script>');
  const missing = await fetch(origin + '/share/report/not-a-real-token');
  expect(missing.status).toBe(404);

  expect((await api('GET', '/tasks/no-such-task/acceptance-report')).status).toBe(404);
  expect((await api('DELETE', `/tasks/${taskId}`)).status).toBe(200);
  await api('DELETE', `/workspaces/${acceptWorkspaceId}`);
});

test('Agent 管理已删除：只读总控、写接口 404、固定 builtin-assistant 与历史 agentId 回退', async () => {
  // 1) 只读目录：默认只有内置总控；人设来自 roles.ts，模型留空（走会话覆盖 > 全局默认）
  const list = await api('GET', '/agents');
  expect(list.status).toBe(200);
  expect(list.data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const coordinator = list.data.agents[0];
  expect(coordinator).toMatchObject({ builtin: true, origin: 'builtin', enabled: true, name: '总控助手' });
  expect(coordinator.modelConfigId).toBeNull();
  expect(coordinator.modelId).toBeNull();

  // 2) 长期 Agent 写接口全部下线（404），只读模板路由一并移除
  expect((await api('POST', '/agents', { name: '新长期助手' })).status).toBe(404);
  expect((await api('PUT', '/agents/builtin-assistant', { name: '改名' })).status).toBe(404);
  expect((await api('PATCH', '/agents/builtin-assistant', { systemPrompt: '改写提示词' })).status).toBe(404);
  expect((await api('DELETE', '/agents/builtin-assistant')).status).toBe(404);
  expect((await api('POST', '/agents/builtin-assistant/reset')).status).toBe(404);
  expect((await api('GET', '/agent-templates')).status).toBe(404);

  // 3) 历史遗留的长期 Agent 行仍在库中，但列表不暴露；旧 agentId 的新会话/新任务固定回退到内置总控
  if (!store.getAgentRow('agent-legacy-chat')) store.insertAgent(legacyUserAgentRow('agent-legacy-chat'));
  expect((await api('GET', '/agents')).data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const legacyChat = await api('POST', '/sessions', {
    agentId: 'agent-legacy-chat',
    title: '旧 agentId 新会话',
    isolation: false,
  });
  expect(legacyChat.status).toBe(201);
  expect(legacyChat.data.session.agentId).toBe('builtin-assistant');
  expect(legacyChat.data.session.agentName).toBe('总控助手');
  const legacyTask = await api('POST', '/tasks', {
    title: '旧 agentId 新任务',
    agentId: 'agent-legacy-chat',
    description: '',
    isolation: false,
    autoFlow: false,
  });
  expect(legacyTask.status).toBe(201);
  expect(legacyTask.data.task.agentId).toBe('builtin-assistant');
  expect(legacyTask.data.task.agentName).toBe('总控助手');

  // 4) 历史任务/会话（库中 agentId 仍指向旧长期 Agent）可正常打开，并统一回退显示为总控
  const defaultWs = (await api('GET', '/workspaces')).data.workspaces.find((w: any) => w.isDefault);
  const defaultWsDir = defaultWs.path as string;
  const now = Date.now();
  store.insertSession(
    legacySessionRow('legacy-chat-row', 'chat', 'agent-legacy-chat', {
      title: '历史会话',
      workspaceId: defaultWs.id,
      workspacePath: defaultWsDir,
      cwd: defaultWsDir,
    })
  );
  store.insertSession(
    legacySessionRow('legacy-task-row', 'task', 'agent-legacy-chat', {
      title: '历史任务',
      workspaceId: defaultWs.id,
      workspacePath: defaultWsDir,
      cwd: defaultWsDir,
      boardId: 'board-default',
      taskStatus: 'todo',
      taskOrder: 1,
      statusChangedAt: now,
    })
  );
  const openedChat = await api('GET', '/sessions/legacy-chat-row');
  expect(openedChat.status).toBe(200);
  expect(openedChat.data.session.agentId).toBe('builtin-assistant');
  expect(openedChat.data.session.agentName).toBe('总控助手');
  const openedTask = await api('GET', '/sessions/legacy-task-row');
  expect(openedTask.status).toBe(200);
  expect(openedTask.data.session.kind).toBe('task');
  expect(openedTask.data.session.agentId).toBe('builtin-assistant');
  expect(openedTask.data.session.agentName).toBe('总控助手');
  const listed = await api('GET', '/sessions');
  const listedLegacy = listed.data.sessions.find((s: any) => s.id === 'legacy-chat-row');
  expect(listedLegacy.agentId).toBe('builtin-assistant');
  expect(listedLegacy.agentName).toBe('总控助手');

  // 5) GET /api/agents?includeDynamic=1 仍返回动态专家（默认只读列表不暴露）
  store.insertAgent({
    id: 'dyn-task-legacy00000001',
    name: '数据库架构师',
    description: '主控在任务中按需生成的动态专家',
    icon: '✦',
    color: '#2c5f63',
    systemPrompt: '你是数据库架构师：负责本任务的数据模型设计，给出可验证的迁移步骤与回滚方案。',
    modelConfigId: null,
    modelId: null,
    enabled: true,
    skillIds: [],
    mcpServerIds: [],
    builtin: false,
    roleKey: 'db-expert',
    origin: 'dynamic',
    sourceTaskId: 'legacy-task-row',
    createdAt: now,
    updatedAt: now,
  });
  expect((await api('GET', '/agents')).data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const withDynamic = (await api('GET', '/agents?includeDynamic=1')).data.agents;
  expect(withDynamic.filter((a: any) => a.origin === 'builtin').map((a: any) => a.id)).toEqual(['builtin-assistant']);
  const dyn = withDynamic.find((a: any) => a.id === 'dyn-task-legacy00000001');
  expect(dyn).toMatchObject({ origin: 'dynamic', name: '数据库架构师', sourceTaskId: 'legacy-task-row', enabled: true });

  // 6) 清理：删除会话/任务时动态专家级联清理
  expect((await api('DELETE', '/sessions/legacy-chat-row')).status).toBe(200);
  expect((await api('DELETE', '/sessions/legacy-task-row')).status).toBe(200);
  expect((await api('DELETE', `/sessions/${legacyChat.data.session.id}`)).status).toBe(200);
  expect((await api('DELETE', `/tasks/${legacyTask.data.task.id}`)).status).toBe(200);
  const afterCleanup = (await api('GET', '/agents?includeDynamic=1')).data.agents;
  expect(afterCleanup.some((a: any) => a.id === 'dyn-task-legacy00000001')).toBe(false);
});
