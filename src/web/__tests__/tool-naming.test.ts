/**
 * 内置工具命名对齐（方案 A）的集成测试：
 * 1) canonical 工具定义 / schema（read/write/edit/glob/grep/bash）与描述不推荐旧名、不声明无效参数；
 * 2) canonical ↔ legacy 工具名与参数键映射（normalizeToolArgs 不修改入参、canonical 优先、旧键删除）；
 * 3) 通过 executeBuiltinTool 以新名/旧名/旧参数键真实执行文件工具、glob、grep、list_dir 与 bash（description/timeoutMs/workdir）；
 * 4) policy 分类、只读子代理白名单与审批展示文本（含 old_text/new_text 既有 bug 修复）；
 * 5) 任务事件分类与 agentDocs 目标路径提取对 canonical/legacy 名一致。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DELEGATE_READONLY_TOOL_NAMES,
  DELEGATE_TASK_TOOL_DEF,
  LEGACY_TOOL_NAME_ALIASES,
  builtinToolDefs,
  canonicalToolName,
  executeBuiltinTool,
  isBuiltinToolName,
  normalizeToolArgs,
} from '../tools';
import { AUTO_TOOLS, DEFAULT_AUTONOMY_POLICY, assessToolCall } from '../policy';
import { toolEventType } from '../taskEvents';
import { AGENT_DOCS_TOOL_PATH_ARGS, agentDocsTargetForToolCall } from '../agentDocs';
import { DEFAULT_DOCKER_IMAGE } from '../sandbox';

jest.setTimeout(30000);

const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-tool-naming-'));
  tmpDirs.push(dir);
  return dir;
}

function put(dir: string, rel: string, content: string): string {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function bashCtx(dir: string, onAudit?: (e: any) => void): any {
  return {
    cwd: dir,
    signal: new AbortController().signal,
    exec: {
      policy: { backend: 'local', dockerImage: DEFAULT_DOCKER_IMAGE, envPassthrough: [] },
      onAudit: onAudit ?? (() => {}),
    },
  };
}

afterAll(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('canonical 工具定义与参数 schema', () => {
  const defs = builtinToolDefs();
  const byName = new Map(defs.map((d) => [d.function.name, d.function]));
  const props = (name: string) => Object.keys(byName.get(name)!.parameters.properties);
  const required = (name: string) => byName.get(name)!.parameters.required ?? [];

  test('核心工具只暴露 canonical 名；旧名与 list_dir 不再出现在工具定义中', () => {
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash']) {
      expect(byName.has(name)).toBe(true);
    }
    for (const legacy of ['read_file', 'write_file', 'edit_file', 'grep_search', 'exec_command', 'list_dir']) {
      expect(byName.has(legacy)).toBe(false);
    }
    expect(byName.has('fetch_url')).toBe(true);
    expect(byName.get('web_fetch')).toBeTruthy();
    expect(byName.get('web_search')).toBeTruthy();
    expect(byName.get('knowledge_search')).toBeTruthy();
    expect(byName.get('knowledge_read')).toBeTruthy();
  });

  test('参数 schema 与方案 A 一致，bash 不声明后台运行参数', () => {
    expect(props('read')).toEqual(['file_path', 'offset', 'limit']);
    expect(required('read')).toEqual(['file_path']);

    expect(props('write')).toEqual(['file_path', 'content']);
    expect(required('write')).toEqual(['file_path', 'content']);

    expect(props('edit')).toEqual(['file_path', 'old_string', 'new_string', 'replace_all']);
    expect(required('edit')).toEqual(['file_path', 'old_string', 'new_string']);

    expect(props('glob')).toEqual(['pattern', 'path']);
    expect(required('glob')).toEqual(['pattern']);

    expect(props('grep')).toEqual(['pattern', 'path', 'include']);
    expect(required('grep')).toEqual(['pattern']);

    expect(props('bash')).toEqual(['description', 'command', 'timeoutMs', 'workdir']);
    expect(required('bash')).toEqual(['command']);
    expect(props('bash')).not.toContain('run_in_background');
  });

  test('核心工具 description 只推荐 canonical 名与 canonical 参数；fetch_url 标记 deprecated', () => {
    const legacyPattern = /\b(read_file|write_file|edit_file|grep_search|exec_command|list_dir)\b/;
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash']) {
      expect(byName.get(name)!.description).not.toMatch(legacyPattern);
    }
    const bashParams = JSON.stringify(byName.get('bash')!.parameters);
    expect(bashParams).not.toContain('timeout_ms');
    const editParams = JSON.stringify(byName.get('edit')!.parameters);
    expect(editParams).not.toContain('old_text');
    expect(editParams).not.toContain('new_text');
    const grepParams = JSON.stringify(byName.get('grep')!.parameters);
    expect(grepParams).not.toContain('ignore_case');

    expect(byName.get('fetch_url')!.description).toContain('deprecated');
    expect(byName.get('fetch_url')!.description).toContain('web_fetch');
    // delegate_task 的只读子代理工具清单只列 canonical 名（不再提 list_dir）
    expect(DELEGATE_TASK_TOOL_DEF.function.description).toContain('read/glob/grep/code_search');
    expect(DELEGATE_TASK_TOOL_DEF.function.description).toContain('knowledge_search/knowledge_read');
    expect(DELEGATE_TASK_TOOL_DEF.function.description).not.toContain('list_dir');
    // 知识库工具为只读检索工具，纳入只读委派白名单
    expect(DELEGATE_READONLY_TOOL_NAMES.has('knowledge_search')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('knowledge_read')).toBe(true);
    // 参数 schema 只含声明字段
    expect(Object.keys(byName.get('knowledge_search')!.parameters.properties)).toEqual(['query', 'sourceType', 'limit']);
    expect(Object.keys(byName.get('knowledge_read')!.parameters.properties)).toEqual(['id', 'offset', 'length']);
  });
});

describe('canonical ↔ legacy 名称与参数映射', () => {
  test('canonicalToolName 映射旧名，新名与未知名原样返回', () => {
    expect(LEGACY_TOOL_NAME_ALIASES).toEqual({
      read_file: 'read',
      write_file: 'write',
      edit_file: 'edit',
      grep_search: 'grep',
      exec_command: 'bash',
    });
    expect(canonicalToolName('read_file')).toBe('read');
    expect(canonicalToolName('write_file')).toBe('write');
    expect(canonicalToolName('edit_file')).toBe('edit');
    expect(canonicalToolName('grep_search')).toBe('grep');
    expect(canonicalToolName('exec_command')).toBe('bash');
    expect(canonicalToolName('read')).toBe('read');
    expect(canonicalToolName('list_dir')).toBe('list_dir');
    expect(canonicalToolName('mcp__svc__tool')).toBe('mcp__svc__tool');
  });

  test('isBuiltinToolName 对 canonical、旧名与过渡兼容名一致', () => {
    for (const name of [
      'read',
      'read_file',
      'write',
      'write_file',
      'edit',
      'edit_file',
      'glob',
      'grep',
      'grep_search',
      'bash',
      'exec_command',
      'list_dir',
    ]) {
      expect(isBuiltinToolName(name)).toBe(true);
    }
    expect(isBuiltinToolName('apply_patch')).toBe(false);
    expect(isBuiltinToolName('pwsh')).toBe(false);
  });

  test('记忆工具改名：6 个具名工具可识别（候选工具已移除），旧名 memory/memory_search/memory_save 仍兼容，只读白名单只放只读新名', () => {
    const MEMORY_NAMES = [
      'add_memory',
      'search_memory',
      'list_memories',
      'update_memory',
      'forget_memory',
      'consolidate_memories',
    ];
    const READONLY_NEW = ['search_memory', 'list_memories'];
    const WRITE_NEW = [
      'add_memory',
      'update_memory',
      'forget_memory',
      'consolidate_memories',
    ];
    // 候选记忆机制已移除：候选具名工具不再是内置工具名，也不在任何白名单里
    for (const removed of ['list_memory_candidates', 'decide_memory_candidate', 'dismiss_memory_candidate']) {
      expect(isBuiltinToolName(removed)).toBe(false);
      expect(AUTO_TOOLS.has(removed)).toBe(false);
      expect(DELEGATE_READONLY_TOOL_NAMES.has(removed)).toBe(false);
    }
    for (const name of [...MEMORY_NAMES, 'memory', 'memory_search', 'memory_save']) {
      expect(isBuiltinToolName(name)).toBe(true);
      expect(AUTO_TOOLS.has(name)).toBe(true);
    }
    // 只读子代理白名单：只读新名 + 过渡兼容的 memory_search；写类/裁决类新名与旧 memory 单工具一律不在其中
    for (const name of [...READONLY_NEW, 'memory_search']) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(true);
    }
    for (const name of [...WRITE_NEW, 'memory', 'memory_save']) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(false);
    }
    // 只有具名工具进入工具定义（不再暴露旧单工具），旧名只保留执行层兼容
    const defined = new Set(builtinToolDefs().map((d) => d.function.name));
    for (const name of MEMORY_NAMES) expect(defined.has(name)).toBe(true);
    for (const legacy of ['memory', 'memory_search', 'memory_save']) expect(defined.has(legacy)).toBe(false);
    // delegate 模式策略：只读新名自动放行，写类/裁决类硬拒绝
    const permissive: any = { categories: {}, tools: {} };
    for (const name of READONLY_NEW) {
      const verdict = assessToolCall(name, { query: 'x' }, 'delegate', permissive);
      expect(verdict.effect).toBe('auto');
      expect(verdict.hardDeny).toBeUndefined();
    }
    for (const name of WRITE_NEW) {
      const verdict = assessToolCall(name, { text: 'x' }, 'delegate', permissive);
      expect(verdict.effect).toBe('deny');
      expect(verdict.hardDeny).toContain('只读子代理只能调用只读检索工具');
    }
  });

  test('normalizeToolArgs：旧键 → canonical 键，canonical 优先，旧键删除，不修改入参', () => {
    const readRaw = { path: 'src/a.ts', limit: 10 };
    const readNorm = normalizeToolArgs('read', readRaw);
    expect(readNorm).toEqual({ file_path: 'src/a.ts', limit: 10 });
    expect(readRaw).toEqual({ path: 'src/a.ts', limit: 10 });

    // 传入旧工具名同样能归一参数
    expect(normalizeToolArgs('write_file', { path: 'b.txt', content: 'x' })).toEqual({ file_path: 'b.txt', content: 'x' });
    expect(normalizeToolArgs('edit_file', { path: 'c.ts', old_text: 'a', new_text: 'b', replace_all: true })).toEqual({
      file_path: 'c.ts',
      old_string: 'a',
      new_string: 'b',
      replace_all: true,
    });
    // canonical 键已存在时以 canonical 为准，旧键仍被删除
    expect(normalizeToolArgs('edit', { file_path: 'keep.ts', path: 'drop.ts', old_string: 'S', old_text: 'T' })).toEqual({
      file_path: 'keep.ts',
      old_string: 'S',
    });
  });

  test('grep 的 glob → include，ignore_case 语义保留；bash 的 timeout_ms → timeoutMs', () => {
    expect(normalizeToolArgs('grep', { pattern: 'needle', glob: '*.ts', ignore_case: true })).toEqual({
      pattern: 'needle',
      include: '*.ts',
      ignore_case: true,
    });
    expect(normalizeToolArgs('grep_search', { pattern: 'x', path: 'src', glob: '*.{ts,tsx}' })).toEqual({
      pattern: 'x',
      path: 'src',
      include: '*.{ts,tsx}',
    });
    expect(normalizeToolArgs('bash', { command: 'npm test', timeout_ms: 5000, description: '跑测试' })).toEqual({
      command: 'npm test',
      timeoutMs: 5000,
      description: '跑测试',
    });
  });
});

describe('executeBuiltinTool：新名、旧名与旧参数键真实生效', () => {
  test('read/write/edit 以 canonical 名与 canonical 参数执行', async () => {
    const dir = mkTmp();
    const ctx: any = { cwd: dir };

    const w = await executeBuiltinTool('write', { file_path: 'notes/a.txt', content: 'hello\nworld\nworld\n' }, ctx);
    expect(w.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'notes/a.txt'), 'utf8')).toBe('hello\nworld\nworld\n');

    const r = await executeBuiltinTool('read', { file_path: 'notes/a.txt', offset: 2, limit: 1 }, ctx);
    expect(r.success).toBe(true);
    expect(String(r.result)).toContain('2: world');

    // old_string 不唯一且未 replace_all → 失败
    const dup = await executeBuiltinTool('edit', { file_path: 'notes/a.txt', old_string: 'world', new_string: 'there' }, ctx);
    expect(dup.success).toBe(false);
    expect(dup.error).toContain('出现了 2 次');

    const all = await executeBuiltinTool(
      'edit',
      { file_path: 'notes/a.txt', old_string: 'world', new_string: 'there', replace_all: true },
      ctx
    );
    expect(all.success).toBe(true);
    expect(String(all.result)).toContain('替换 2 处');
    expect(fs.readFileSync(path.join(dir, 'notes/a.txt'), 'utf8')).toBe('hello\nthere\nthere\n');
  });

  test('旧名与旧参数键仍可执行：write_file(path)/read_file(path)/edit_file(old_text,new_text)', async () => {
    const dir = mkTmp();
    const ctx: any = { cwd: dir };

    const w = await executeBuiltinTool('write_file', { path: 'legacy.txt', content: 'legacy\ndraft text\n' }, ctx);
    expect(w.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'legacy.txt'), 'utf8')).toBe('legacy\ndraft text\n');

    const r = await executeBuiltinTool('read_file', { path: 'legacy.txt' }, ctx);
    expect(r.success).toBe(true);
    expect(String(r.result)).toContain('draft text');

    const e = await executeBuiltinTool('edit_file', { path: 'legacy.txt', old_text: 'draft text', new_text: 'final text' }, ctx);
    expect(e.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'legacy.txt'), 'utf8')).toBe('legacy\nfinal text\n');
  });

  test('glob(pattern, path) 发现文件；list_dir 仅作为过渡兼容名仍可调用', async () => {
    const dir = mkTmp();
    const ctx: any = { cwd: dir };
    put(dir, 'src/a.ts', 'const needle = 1;\n');
    put(dir, 'src/nested/b.ts', 'const NEEDLE = 2;\n');
    put(dir, 'src/c.js', 'needle\n');
    put(dir, 'root.ts', 'export const root = true;\n');

    const g = await executeBuiltinTool('glob', { pattern: '*.ts', path: 'src' }, ctx);
    expect(g.success).toBe(true);
    expect(String(g.result)).toContain('src/a.ts');
    expect(String(g.result)).toContain('src/nested/b.ts');
    expect(String(g.result)).not.toContain('src/c.js');
    expect(String(g.result)).not.toContain('root.ts');

    const root = await executeBuiltinTool('glob', { pattern: 'root.ts' }, ctx);
    expect(root.success).toBe(true);
    expect(String(root.result).trim()).toBe('root.ts');

    // 越界 path 被拒绝
    const escaped = await executeBuiltinTool('glob', { pattern: '*.ts', path: '../' }, ctx);
    expect(escaped.success).toBe(false);

    // 过渡兼容：list_dir 不再推荐但旧调用仍可用
    const ls = await executeBuiltinTool('list_dir', { path: 'src' }, ctx);
    expect(ls.success).toBe(true);
    expect(String(ls.result)).toContain('a.ts');
  });

  test('grep 使用 include/path，兼容旧 glob 参数与 ignore_case 语义', async () => {
    const dir = mkTmp();
    const ctx: any = { cwd: dir };
    put(dir, 'src/a.ts', 'const needle = 1;\n');
    put(dir, 'src/nested/b.ts', 'const NEEDLE = 2;\n');
    put(dir, 'src/c.js', 'needle\n');

    const all = await executeBuiltinTool('grep', { pattern: 'needle', path: 'src' }, ctx);
    expect(all.success).toBe(true);
    expect(String(all.result)).toContain('src/a.ts');
    expect(String(all.result)).toContain('src/c.js');
    expect(String(all.result)).not.toContain('b.ts');

    const tsOnly = await executeBuiltinTool('grep', { pattern: 'needle', path: 'src', include: '*.ts', ignore_case: true }, ctx);
    expect(tsOnly.success).toBe(true);
    expect(String(tsOnly.result)).toContain('src/a.ts');
    expect(String(tsOnly.result)).toContain('src/nested/b.ts');
    expect(String(tsOnly.result)).not.toContain('src/c.js');

    // 旧名 grep_search + 旧参数 glob
    const legacy = await executeBuiltinTool('grep_search', { pattern: 'needle', path: 'src', glob: '*.js' }, ctx);
    expect(legacy.success).toBe(true);
    expect(String(legacy.result)).toContain('src/c.js');
    expect(String(legacy.result)).not.toContain('src/a.ts');
  });
});

describe('bash 参数与工作目录边界', () => {
  test('description / workdir / timeoutMs 真实生效，旧名 exec_command 与 timeout_ms 兼容', async () => {
    const dir = mkTmp();
    put(dir, 'sub/probe.js', 'process.stdout.write(process.cwd());\n');
    put(dir, 'hang.js', 'setInterval(() => {}, 1000);\n');
    const audits: any[] = [];

    const ok = await executeBuiltinTool(
      'bash',
      { command: 'node probe.js', description: '探测工作目录', timeoutMs: 15000, workdir: 'sub' },
      bashCtx(dir, (e) => audits.push(e))
    );
    expect(ok.success).toBe(true);
    expect(path.basename(String(ok.result).trim())).toBe('sub');
    expect(ok.metadata?.description).toBe('探测工作目录');
    expect(String(ok.metadata?.workdir ?? '').replace(/\\/g, '/').endsWith('sub')).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0].command).toBe('node probe.js');

    // 旧名 exec_command + 旧参数 timeout_ms 仍可执行
    const legacy = await executeBuiltinTool('exec_command', { command: 'node probe.js', timeout_ms: 15000, workdir: 'sub' }, bashCtx(dir));
    expect(legacy.success).toBe(true);
    expect(path.basename(String(legacy.result).trim())).toBe('sub');

    // workdir 边界：不存在 / 越界 / 非目录都被拒绝
    const missing = await executeBuiltinTool('bash', { command: 'node probe.js', workdir: 'missing-dir' }, bashCtx(dir));
    expect(missing.success).toBe(false);
    expect(String(missing.error)).toContain('不存在');
    const escaped = await executeBuiltinTool('bash', { command: 'node probe.js', workdir: '../' }, bashCtx(dir));
    expect(escaped.success).toBe(false);
    expect(String(escaped.error)).toContain('超出会话工作目录范围');
    const notDir = await executeBuiltinTool('bash', { command: 'node probe.js', workdir: 'sub/probe.js' }, bashCtx(dir));
    expect(notDir.success).toBe(false);
    expect(String(notDir.error)).toContain('不是目录');

    // timeoutMs 真实生效：挂起脚本按超时终止
    const timed = await executeBuiltinTool('bash', { command: 'node hang.js', timeoutMs: 1000 }, bashCtx(dir));
    expect(timed.success).toBe(false);
    expect(timed.metadata?.timedOut).toBe(true);
  });
});

describe('policy：canonical/legacy 分类、只读子代理白名单与审批展示', () => {
  const permissive: any = { read: 'auto', write: 'auto', exec: 'auto', network: 'auto', publish: 'auto', secrets: 'auto', delete: 'auto' };

  test('只读工具：canonical 名与旧名归类到同一动作键与目标', () => {
    expect(assessToolCall('read', { file_path: 'src/a.ts' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      effect: 'auto',
      actionKey: 'read:read',
      target: 'src/a.ts',
    });
    expect(assessToolCall('read_file', { path: 'src/a.ts' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      effect: 'auto',
      actionKey: 'read:read',
      target: 'src/a.ts',
    });
    expect(assessToolCall('glob', { pattern: '*.ts', path: 'src' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      actionKey: 'read:glob',
    });
    expect(assessToolCall('grep_search', { pattern: 'x', path: 'src' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      actionKey: 'read:grep',
    });
    expect(assessToolCall('list_dir', { path: 'src' }, 'chat', DEFAULT_AUTONOMY_POLICY).actionKey).toBe('read:list_dir');
  });

  test('写/改工具：审批展示读取 canonical 参数并兼容 old_text/new_text 与 newText/oldText（bug 修复）', () => {
    expect(assessToolCall('write', { file_path: 'a.ts', content: 'NEW CONTENT' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'write',
      effect: 'auto',
      actionKey: 'write:write',
      target: 'a.ts',
      detail: 'NEW CONTENT',
    });
    expect(
      assessToolCall('edit', { file_path: 'a.ts', old_string: 'OLD', new_string: 'NEW' }, 'chat', DEFAULT_AUTONOMY_POLICY)
    ).toMatchObject({ category: 'write', actionKey: 'write:edit', target: 'a.ts', detail: 'NEW' });
    // 旧名 + 旧参数键：修复前读取 args.content ?? args.newText ?? args.oldText 取不到内容
    expect(
      assessToolCall('edit_file', { path: 'a.ts', old_text: 'OLD', new_text: 'NEW VIA OLD KEYS' }, 'chat', DEFAULT_AUTONOMY_POLICY)
    ).toMatchObject({ category: 'write', actionKey: 'write:edit', target: 'a.ts', detail: 'NEW VIA OLD KEYS' });
    const camel = assessToolCall('edit', { path: 'a.ts', oldText: 'OLD', newText: 'CAMEL LEGACY' }, 'chat', DEFAULT_AUTONOMY_POLICY);
    expect(camel.detail).toBe('CAMEL LEGACY');
    expect(camel.target).toBe('a.ts');
  });

  test('命令类：bash 与 exec_command 使用同一命令分类；只读阶段硬拒绝写入与危险命令', () => {
    expect(assessToolCall('exec_command', { command: 'npm test', timeout_ms: 5000 }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'exec',
      effect: 'auto',
      actionKey: 'exec:command',
    });
    expect(assessToolCall('bash', { command: 'git push origin main' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'publish',
      effect: 'ask',
      actionKey: 'publish:git-push',
    });
    const rw = assessToolCall('write_file', { path: 'a.ts', content: 'x' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(rw.effect).toBe('deny');
    expect(rw.hardDeny).toContain('验证阶段是只读');
    const rdel = assessToolCall('exec_command', { command: 'rm -rf build' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(rdel).toMatchObject({ category: 'delete', effect: 'deny' });
    expect(rdel.hardDeny).toContain('验证阶段只读');
    expect(assessToolCall('edit_file', { path: 'a.ts', old_text: 'x', new_text: 'y' }, 'plan', DEFAULT_AUTONOMY_POLICY).effect).toBe('deny');
  });

  test('只读子代理白名单：canonical 名与旧名判定一致，越权文案使用 canonical 名', () => {
    expect(DELEGATE_READONLY_TOOL_NAMES.has('read')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('glob')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('grep')).toBe(true);
    for (const forbidden of ['write', 'edit', 'bash', 'write_file', 'edit_file', 'exec_command']) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(forbidden)).toBe(false);
    }

    const allowed: Array<[string, Record<string, any>]> = [
      ['read', { file_path: 'a.ts' }],
      ['read_file', { path: 'a.ts' }],
      ['glob', { pattern: '*.ts' }],
      ['grep', { pattern: 'x' }],
      ['grep_search', { pattern: 'x', path: '.' }],
      ['list_dir', { path: '.' }],
    ];
    for (const [name, args] of allowed) {
      const verdict = assessToolCall(name, args, 'delegate', permissive);
      expect(verdict).toMatchObject({ category: 'read', effect: 'auto', actionKey: `read:${canonicalToolName(name)}` });
    }

    const denied: Array<[string, string]> = [
      ['write', 'write'],
      ['write_file', 'write'],
      ['edit', 'edit'],
      ['edit_file', 'edit'],
      ['bash', 'bash'],
      ['exec_command', 'bash'],
      ['delegate_task', 'delegate_task'],
    ];
    for (const [name, canonical] of denied) {
      const verdict = assessToolCall(name, { path: 'a.ts', command: 'ls' }, 'delegate', permissive);
      expect(verdict.effect).toBe('deny');
      expect(verdict.category).toBe('exec');
      expect(verdict.actionKey).toBe(`delegate:deny:${canonical}`);
      expect(verdict.hardDeny).toContain(`禁止调用 ${canonical}`);
    }
  });
});

describe('事件分类与约定文档路径提取', () => {
  test('toolEventType 对 canonical 名与旧名分类一致', () => {
    for (const n of ['write', 'edit', 'write_file', 'edit_file', 'apply_patch']) {
      expect(toolEventType(n)).toEqual({ type: 'file_changed', phase: 'execute' });
    }
    for (const n of ['bash', 'exec_command']) {
      expect(toolEventType(n)).toEqual({ type: 'command_run', phase: 'execute' });
    }
    for (const n of ['read', 'read_file', 'glob', 'list_dir', 'grep']) {
      expect(toolEventType(n)).toEqual({ type: 'tool_call', phase: 'execute' });
    }
  });

  test('agentDocsTargetForToolCall：canonical 路径参数生效，旧名与旧键（path）同样能提取', () => {
    expect(AGENT_DOCS_TOOL_PATH_ARGS.read).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.write).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.edit).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.glob).toBe('path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.grep).toBe('path');

    expect(agentDocsTargetForToolCall('read_file', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(agentDocsTargetForToolCall('read', { file_path: 'src/b.ts' })).toBe('src/b.ts');
    expect(agentDocsTargetForToolCall('write_file', { path: 'src/c.ts' })).toBe('src/c.ts');
    expect(agentDocsTargetForToolCall('edit_file', { path: 'src/d.ts', old_text: 'a', new_text: 'b' })).toBe('src/d.ts');
    expect(agentDocsTargetForToolCall('glob', { pattern: '*.ts', path: 'src' })).toBe('src');
    expect(agentDocsTargetForToolCall('grep_search', { pattern: 'x', path: 'lib' })).toBe('lib');
    expect(agentDocsTargetForToolCall('list_dir', { path: 'docs' })).toBe('docs');
    expect(agentDocsTargetForToolCall('read', '{"file_path":"src/e.ts"}')).toBe('src/e.ts');
    expect(agentDocsTargetForToolCall('bash', { command: 'ls' })).toBeNull();
    expect(agentDocsTargetForToolCall('read', {})).toBeNull();
  });
});
