/**
 * MCP 通用配置导入测试：多来源探测、解析（JSON/JSONC/TOML）、预览、导入与设置摘要。
 * 全部用临时目录 + USERPROFILE/HOME/APPDATA/OPENCODE_CONFIG 隔离，不依赖真实用户目录。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';

jest.setTimeout(30000);

let tmpBase = '';
let tempHome = '';
let tempAppData = '';
let ws1 = '';
let ws2 = '';
let store: WebStore;
let mcp: McpManager;
let server: http.Server;
let base = '';
const savedEnv: Record<string, string | undefined> = {};

function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
  return fetch(base + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (res) => {
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  });
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function desktopConfigPath(): string {
  const home = tempHome;
  if (process.platform === 'win32') return path.join(tempAppData, 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

function vscodeUserPath(): string {
  const home = tempHome;
  if (process.platform === 'win32') return path.join(tempAppData, 'Code', 'User', 'mcp.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  return path.join(home, '.config', 'Code', 'User', 'mcp.json');
}

function sourceOf(sources: any[], id: string): any {
  return sources.find((s: any) => s.id === id);
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-mcp-import-'));
  tempHome = path.join(tmpBase, 'home');
  tempAppData = path.join(tmpBase, 'appdata');
  ws1 = path.join(tmpBase, 'ws1');
  ws2 = path.join(tmpBase, 'ws2');
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(tempAppData, { recursive: true });
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  for (const k of ['USERPROFILE', 'HOME', 'APPDATA', 'OPENCODE_CONFIG']) savedEnv[k] = process.env[k];
  process.env.USERPROFILE = tempHome;
  process.env.HOME = tempHome;
  process.env.APPDATA = tempAppData;
  delete process.env.OPENCODE_CONFIG;

  store = new WebStore(path.join(tmpBase, 'data'));
  const now = Date.now();
  for (const [id, dir] of [
    ['ws-mcp-1', ws1],
    ['ws-mcp-2', ws2],
  ] as Array<[string, string]>) {
    store.insertWorkspace({
      id,
      name: id,
      path: fs.realpathSync.native(dir),
      baseBranch: null,
      color: null,
      gitHabit: '',
      createdAt: now,
      updatedAt: now,
    });
  }
  mcp = new McpManager(store, () => undefined);
  const runner = new WebRunner(store, mcp, () => undefined);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  base = `http://127.0.0.1:${addr.port}/api`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    await mcp.shutdown();
  } catch {
    /* ignore */
  }
  try {
    store.close();
  } catch {
    /* ignore */
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  delete process.env.OPENCODE_CONFIG;
  fs.rmSync(tempHome, { recursive: true, force: true });
  fs.rmSync(tempAppData, { recursive: true, force: true });
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(tempAppData, { recursive: true });
  for (const r of store.listMcpRows()) store.deleteMcp(r.id);
});

test('8 个来源固定顺序、label/paths/available 与存在性摘要', async () => {
  const res = await api('GET', '/mcp/import/sources');
  expect(res.status).toBe(200);
  const sources = res.data.sources;
  expect(sources.map((s: any) => s.id)).toEqual([
    'opencode', 'claude-code', 'claude-desktop', 'cursor', 'windsurf', 'vscode', 'gemini-cli', 'codex',
  ]);
  expect(sources.map((s: any) => s.label)).toEqual([
    'OpenCode', 'Claude Code', 'Claude Desktop', 'Cursor', 'Windsurf', 'VS Code', 'Gemini CLI', 'Codex',
  ]);
  for (const s of sources) {
    expect(s.available).toBe(false);
    expect(s.candidates).toEqual([]);
    expect(s.paths.every((p: string) => path.isAbsolute(p))).toBe(true);
  }
  expect(sourceOf(sources, 'opencode').paths).toEqual([
    path.join(tempHome, '.config', 'opencode', 'opencode.json'),
    path.join(tempHome, '.config', 'opencode', 'opencode.jsonc'),
  ]);
  expect(sourceOf(sources, 'codex').paths).toEqual([path.join(tempHome, '.codex', 'config.toml')]);
  expect(sourceOf(sources, 'claude-code').paths).toContain(path.join(tempHome, '.claude.json'));
  expect(sourceOf(sources, 'claude-code').paths).toContain(path.join(fs.realpathSync.native(ws1), '.mcp.json'));
  expect(sourceOf(sources, 'vscode').paths).toContain(path.join(fs.realpathSync.native(ws1), '.vscode', 'mcp.json'));
  expect(sourceOf(sources, 'cursor').paths).toContain(path.join(fs.realpathSync.native(ws1), '.cursor', 'mcp.json'));
  expect(sourceOf(sources, 'claude-desktop').paths).toEqual([desktopConfigPath()]);
  expect(sourceOf(sources, 'vscode').paths).toContain(vscodeUserPath());

  let settings = await api('GET', '/settings');
  expect(settings.data.mcpImportSummary).toEqual({ total: 8, available: 0, labels: [] });
  expect(settings.data.opencodeConfigPath).toBeUndefined();
  expect(settings.data.opencodeConfigAvailable).toBeUndefined();

  writeFile(path.join(tempHome, '.gemini', 'settings.json'), '{}');
  writeFile(path.join(tempHome, '.codex', 'config.toml'), '');
  // /api/settings 有 5s 读缓存，先做一次写操作让缓存失效
  expect((await api('PUT', '/settings', { planApprovalDefault: 'auto' })).status).toBe(200);
  settings = await api('GET', '/settings');
  expect(settings.data.mcpImportSummary).toEqual({ total: 8, available: 2, labels: ['Gemini CLI', 'Codex'] });
  const after = await api('GET', '/mcp/import/sources');
  expect(sourceOf(after.data.sources, 'gemini-cli').available).toBe(true);
  expect(sourceOf(after.data.sources, 'codex').available).toBe(true);
  expect(sourceOf(after.data.sources, 'opencode').available).toBe(false);
});

test('多来源解析：结构识别、transport 映射、去重与已存在标记', async () => {
  writeFile(
    path.join(tempHome, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        'cc-stdio': { command: 'npx', args: ['-y', 'pkg'], env: { FLAG: '1' } },
        'cc-off': { command: 'x', disabled: true },
      },
      projects: {
        'proj-a': {
          mcpServers: {
            'cc-stdio': { command: 'dup-ignored' },
            'cc-proj': { type: 'sse', url: 'http://proj/sse' },
          },
        },
      },
    })
  );
  writeFile(path.join(fs.realpathSync.native(ws1), '.mcp.json'), JSON.stringify({ mcpServers: { 'ws-stdio': { command: 'node', args: ['a.js'] } } }));
  writeFile(
    path.join(fs.realpathSync.native(ws1), '.vscode', 'mcp.json'),
    JSON.stringify({
      servers: {
        'vs-http': { type: 'http', url: 'https://vs.example/mcp', headers: { Authorization: 'Bearer t' } },
        'vs-off': { type: 'stdio', command: 'x', disabled: true },
        'vs-local': { command: 'node', args: ['v.js'] },
      },
    })
  );
  writeFile(
    path.join(tempHome, '.gemini', 'settings.json'),
    JSON.stringify({
      mcpServers: {
        'g-stdio': { command: 'node', args: ['s.js'], env: { K: 'V' } },
        'g-http': { httpUrl: 'https://g.example/mcp' },
        'g-sse': { url: 'https://g.example/sse', headers: { X: '1' } },
      },
    })
  );
  writeFile(
    path.join(tempHome, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { 'cur-stdio': { command: 'node', args: ['c.js'] } } })
  );
  writeFile(
    path.join(tempHome, '.codeium', 'windsurf', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { 'wf-sse': { url: 'https://wf.example/sse' } } })
  );
  writeFile(desktopConfigPath(), JSON.stringify({ mcpServers: { 'desk-http': { type: 'streamableHttp', url: 'https://d.example/mcp' } } }));
  const ocFile = path.join(tmpBase, 'custom-opencode.json');
  writeFile(ocFile, JSON.stringify({ mcp: { 'oc-http': { type: 'remote', url: 'https://oc.example/mcp' } } }));
  process.env.OPENCODE_CONFIG = ocFile;

  await api('POST', '/mcp', { name: 'cc-stdio', transport: 'stdio', command: 'node', enabled: false, autoStart: false });

  const res = await api('GET', '/mcp/import/sources');
  expect(res.status).toBe(200);
  const sources = res.data.sources;

  const cc = sourceOf(sources, 'claude-code');
  expect(cc.available).toBe(true);
  expect(cc.candidates.map((c: any) => c.name)).toEqual(['cc-stdio', 'cc-proj', 'ws-stdio']);
  const ccStdio = cc.candidates[0];
  expect(ccStdio).toMatchObject({
    transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { FLAG: '1' }, alreadyExists: true,
    sourceId: 'claude-code', sourcePath: path.join(tempHome, '.claude.json'),
  });
  expect(cc.candidates[1]).toMatchObject({ transport: 'sse', url: 'http://proj/sse', alreadyExists: false });
  expect(cc.candidates[1].sourcePath).toBe(path.join(tempHome, '.claude.json'));
  expect(cc.candidates[2].sourcePath).toBe(path.join(fs.realpathSync.native(ws1), '.mcp.json'));

  const vs = sourceOf(sources, 'vscode');
  expect(vs.candidates.map((c: any) => c.name)).toEqual(['vs-http', 'vs-local']);
  expect(vs.candidates[0]).toMatchObject({ transport: 'http', url: 'https://vs.example/mcp', headers: { Authorization: 'Bearer t' } });
  expect(vs.candidates[1]).toMatchObject({ transport: 'stdio', command: 'node', args: ['v.js'] });

  const gem = sourceOf(sources, 'gemini-cli');
  expect(gem.candidates.map((c: any) => [c.name, c.transport])).toEqual([
    ['g-stdio', 'stdio'],
    ['g-http', 'http'],
    ['g-sse', 'sse'],
  ]);
  expect(gem.candidates[0].env).toEqual({ K: 'V' });
  expect(gem.candidates[2].headers).toEqual({ X: '1' });

  expect(sourceOf(sources, 'cursor').candidates.map((c: any) => c.name)).toEqual(['cur-stdio']);
  expect(sourceOf(sources, 'windsurf').candidates[0]).toMatchObject({ name: 'wf-sse', transport: 'sse' });
  expect(sourceOf(sources, 'claude-desktop').candidates[0]).toMatchObject({ name: 'desk-http', transport: 'http' });
  const oc = sourceOf(sources, 'opencode');
  expect(oc.paths).toEqual([ocFile]);
  expect(oc.candidates[0]).toMatchObject({ name: 'oc-http', transport: 'http', url: 'https://oc.example/mcp' });
});

test('Codex TOML 子集解析：表、env 子表、注释、多行数组与内联表', async () => {
  writeFile(
    path.join(tempHome, '.codex', 'config.toml'),
    [
      '# 顶层注释',
      'model = "gpt-5"',
      '',
      '[mcp_servers.codex-one]',
      'command = "npx" # 行内注释',
      'args = [',
      '  "-y",',
      '  "some-pkg",',
      ']',
      'enabled = true',
      '',
      '[mcp_servers.codex-one.env]',
      'API_KEY = "secret"',
      '',
      '[mcp_servers."codex-http"]',
      'url = "https://codex.example/mcp"',
      'http_headers = { Authorization = "Bearer z" }',
      '',
      '[mcp_servers.codex-sse]',
      'type = "sse"',
      'url = "https://codex.example/sse"',
      '',
      '[mcp_servers.codex-off]',
      'command = "x"',
      'enabled = false',
    ].join('\n') + '\n'
  );
  const res = await api('GET', '/mcp/import/sources');
  const codex = sourceOf(res.data.sources, 'codex');
  expect(codex.available).toBe(true);
  expect(codex.error).toBeUndefined();
  expect(codex.candidates.map((c: any) => c.name)).toEqual(['codex-one', 'codex-http', 'codex-sse']);
  expect(codex.candidates[0]).toMatchObject({
    transport: 'stdio', command: 'npx', args: ['-y', 'some-pkg'], env: { API_KEY: 'secret' },
    sourceId: 'codex', sourcePath: path.join(tempHome, '.codex', 'config.toml'),
  });
  expect(codex.candidates[1]).toMatchObject({
    transport: 'http', url: 'https://codex.example/mcp', headers: { Authorization: 'Bearer z' },
  });
  expect(codex.candidates[2]).toMatchObject({ transport: 'sse', url: 'https://codex.example/sse' });
});

test('预览：粘贴 JSONC/TOML 与指定 filePath，错误输入返回 400', async () => {
  const jsonc = [
    '{',
    '  // 注释',
    '  "mcpServers": {',
    '    "p-stdio": { "command": ["uvx", "mcp-server"], "environment": { "A": "1" }, },',
    '    "p-sse": { "type": "sse", "url": "https://x.example/sse" },',
    '    "p-remote": { "transport": "local", "command": "node", "args": ["a.js"] },',
    '    "p-off": { "command": "x", "enabled": false },',
    '    "p-disabled": { "command": "y", "disabled": true },',
    '  },',
    '}',
  ].join('\n');
  const pasted = await api('POST', '/mcp/import/preview', { content: jsonc });
  expect(pasted.status).toBe(200);
  expect(pasted.data.sourcePath).toBe('');
  expect(pasted.data.candidates.map((c: any) => c.name)).toEqual(['p-stdio', 'p-sse', 'p-remote']);
  expect(pasted.data.candidates[0]).toMatchObject({
    transport: 'stdio', command: 'uvx', args: ['mcp-server'], env: { A: '1' },
    alreadyExists: false, sourceId: 'custom', sourcePath: '',
  });
  expect(pasted.data.candidates[1]).toMatchObject({ transport: 'sse', url: 'https://x.example/sse' });
  expect(pasted.data.candidates[2]).toMatchObject({ transport: 'stdio', command: 'node', args: ['a.js'] });

  const tomlFile = path.join(tmpBase, 'pasted-codex.toml');
  writeFile(tomlFile, '[mcp_servers.file-srv]\ncommand = "node"\nargs = ["f.js"]\n');
  const byFile = await api('POST', '/mcp/import/preview', { filePath: tomlFile });
  expect(byFile.status).toBe(200);
  expect(byFile.data.sourcePath).toBe(tomlFile);
  expect(byFile.data.candidates[0]).toMatchObject({
    name: 'file-srv', transport: 'stdio', command: 'node', args: ['f.js'], sourceId: 'custom', sourcePath: tomlFile,
  });

  const tomlContent = await api('POST', '/mcp/import/preview', {
    content: '[mcp_servers.pasted-toml]\ncommand = "uvx"\n',
  });
  expect(tomlContent.status).toBe(200);
  expect(tomlContent.data.candidates[0]).toMatchObject({ name: 'pasted-toml', transport: 'stdio', command: 'uvx' });

  expect((await api('POST', '/mcp/import/preview', {})).status).toBe(400);
  expect((await api('POST', '/mcp/import/preview', { filePath: tomlFile, content: jsonc })).status).toBe(400);
  expect((await api('POST', '/mcp/import/preview', { filePath: path.join(tmpBase, 'missing.json') })).status).toBe(400);
  expect((await api('POST', '/mcp/import/preview', { content: '{ not json' })).status).toBe(400);
});

test('导入：按来源/粘贴/文件导入、names 过滤、跳过同名已存在与冲突校验', async () => {
  writeFile(
    path.join(tempHome, '.gemini', 'settings.json'),
    JSON.stringify({
      mcpServers: {
        'imp-stdio': { command: 'node', args: ['i.js'], env: { X: '1' } },
        'imp-http': { httpUrl: 'https://imp.example/mcp' },
      },
    })
  );
  const r1 = await api('POST', '/mcp/import', { sourceId: 'gemini-cli' });
  expect(r1.status).toBe(200);
  expect(r1.data.imported.map((s: any) => s.name)).toEqual(['imp-stdio', 'imp-http']);
  expect(r1.data.skipped).toEqual([]);
  for (const s of r1.data.imported) {
    expect(s.enabled).toBe(true);
    expect(s.autoStart).toBe(false);
    expect(s.runtime.status).toBe('stopped');
  }
  const r2 = await api('POST', '/mcp/import', { sourceId: 'gemini-cli' });
  expect(r2.status).toBe(200);
  expect(r2.data.imported).toEqual([]);
  expect(r2.data.skipped).toEqual(['imp-stdio', 'imp-http']);

  const content = JSON.stringify({
    mcpServers: {
      'imp-a': { command: 'node', args: ['a.js'] },
      'imp-b': { command: 'node', args: ['b.js'] },
    },
  });
  const r3 = await api('POST', '/mcp/import', { content, names: ['imp-b', 'imp-a'] });
  expect(r3.status).toBe(200);
  expect(r3.data.imported.map((s: any) => s.name).sort()).toEqual(['imp-a', 'imp-b']);
  const r4 = await api('POST', '/mcp/import', { content, names: ['imp-a'] });
  expect(r4.data.imported).toEqual([]);
  expect(r4.data.skipped).toEqual(['imp-a']);

  const file = path.join(tmpBase, 'import-file.json');
  writeFile(file, JSON.stringify({ context_servers: { 'imp-file': { url: 'https://f.example' } } }));
  const r5 = await api('POST', '/mcp/import', { filePath: file });
  expect(r5.status).toBe(200);
  expect(r5.data.imported[0]).toMatchObject({ name: 'imp-file', transport: 'http', url: 'https://f.example' });

  expect((await api('POST', '/mcp/import', {})).status).toBe(400);
  expect((await api('POST', '/mcp/import', { sourceId: 'gemini-cli', content })).status).toBe(400);
  expect((await api('POST', '/mcp/import', { sourceId: 'nope' })).status).toBe(400);

  const list = await api('GET', '/mcp');
  expect(list.data.servers.map((s: any) => s.name)).toEqual(
    expect.arrayContaining(['imp-stdio', 'imp-http', 'imp-a', 'imp-b', 'imp-file'])
  );
});

test('无效配置写入 error 不抛出，仍返回其余来源', async () => {
  writeFile(path.join(tempHome, '.config', 'opencode', 'opencode.json'), '{ broken');
  const res = await api('GET', '/mcp/import/sources');
  expect(res.status).toBe(200);
  const oc = sourceOf(res.data.sources, 'opencode');
  expect(oc.available).toBe(true);
  expect(oc.candidates).toEqual([]);
  expect(typeof oc.error).toBe('string');
  expect(oc.error.length).toBeGreaterThan(0);
});

