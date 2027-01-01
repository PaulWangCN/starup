/**
 * 内置工具命名的集成测试：
 * 1) 工具定义 / schema（read/write/edit/glob/grep/bash）与描述只推荐规范名、不声明无效参数；
 * 2) 旧工具名（read_file/write_file/…/list_dir/fetch_url）与旧参数键已被移除：不再识别、不再执行；
 * 3) 通过 executeBuiltinTool 以规范名与规范参数真实执行文件工具、glob、grep 与 bash（description/timeoutMs/workdir）；
 * 4) policy 分类、只读子代理白名单与审批展示文本；
 * 5) 任务事件分类与 agentDocs 目标路径提取只认规范名。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DELEGATE_READONLY_TOOL_NAMES,
  DELEGATE_TASK_TOOL_DEF,
  builtinToolDefs,
  executeBuiltinTool,
  isBuiltinToolName,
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

  test('核心工具只暴露规范名；旧名、list_dir 与 fetch_url 不再出现在工具定义中', () => {
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash']) {
      expect(byName.has(name)).toBe(true);
    }
    for (const legacy of ['read_file', 'write_file', 'edit_file', 'grep_search', 'exec_command', 'list_dir', 'fetch_url']) {
      expect(byName.has(legacy)).toBe(false);
    }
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

  test('核心工具 description 只推荐规范名与规范参数', () => {
    const legacyPattern = /\b(read_file|write_file|edit_file|grep_search|exec_command|list_dir|fetch_url)\b/;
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

    // delegate_task 的只读子代理工具清单只列现行工具名
    expect(DELEGATE_TASK_TOOL_DEF.function.description).toContain('read/glob/grep/code_search');
    expect(DELEGATE_TASK_TOOL_DEF.function.description).toContain('knowledge_search/knowledge_read');
    expect(DELEGATE_TASK_TOOL_DEF.function.description).not.toContain('list_dir');
    expect(DELEGATE_TASK_TOOL_DEF.function.description).not.toContain('fetch_url');
    // 知识库工具为只读检索工具，纳入只读委派白名单
    expect(DELEGATE_READONLY_TOOL_NAMES.has('knowledge_search')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('knowledge_read')).toBe(true);
    // 参数 schema 只含声明字段
    expect(Object.keys(byName.get('knowledge_search')!.parameters.properties)).toEqual(['query', 'sourceType', 'limit']);
    expect(Object.keys(byName.get('knowledge_read')!.parameters.properties)).toEqual(['id', 'offset', 'length']);
  });
});

describe('旧工具名 / 旧参数键已移除', () => {
  test('isBuiltinToolName 只认现行工具名；旧名、list_dir 与 fetch_url 不再识别', () => {
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'bash', 'web_fetch', 'web_search', 'add_memory']) {
      expect(isBuiltinToolName(name)).toBe(true);
    }
    for (const removed of [
      'read_file',
      'write_file',
      'edit_file',
      'grep_search',
      'exec_command',
      'list_dir',
      'fetch_url',
      'memory',
      'memory_search',
      'memory_save',
      'apply_patch',
      'pwsh',
    ]) {
      expect(isBuiltinToolName(removed)).toBe(false);
    }
  });

  test('记忆工具：6 个具名工具可识别（候选工具与旧名 memory/memory_search/memory_save 均已移除），只读白名单只放只读工具', () => {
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
    // 候选记忆机制与旧记忆工具名都已移除：不再是内置工具名，也不在任何白名单里
    for (const removed of [
      'list_memory_candidates',
      'decide_memory_candidate',
      'dismiss_memory_candidate',
      'memory',
      'memory_search',
      'memory_save',
    ]) {
      expect(isBuiltinToolName(removed)).toBe(false);
      expect(AUTO_TOOLS.has(removed)).toBe(false);
      expect(DELEGATE_READONLY_TOOL_NAMES.has(removed)).toBe(false);
    }
    for (const name of MEMORY_NAMES) {
      expect(isBuiltinToolName(name)).toBe(true);
      expect(AUTO_TOOLS.has(name)).toBe(true);
    }
    // 只读子代理白名单：只放只读新名；写类/裁决类新名一律不在其中
    for (const name of READONLY_NEW) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(true);
    }
    for (const name of WRITE_NEW) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(false);
    }
    // 只有具名工具进入工具定义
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

  test('旧参数键不再被归一：read/write/edit 只认 file_path/old_string/new_string，grep 只认 include', async () => {
    const dir = mkTmp();
    const ctx: any = { cwd: dir };

    // write 缺 file_path（只给旧键 path）→ 明确报错
    const missingPath = await executeBuiltinTool('write', { path: 'a.txt', content: 'x' }, ctx);
    expect(missingPath.success).toBe(false);
    expect(String(missingPath.error)).toContain('file_path');

    const wrote = await executeBuiltinTool('write', { file_path: 'a.txt', content: 'needle\n' }, ctx);
    expect(wrote.success).toBe(true);
    // read 只给旧键 path → 明确报错
    const readOld = await executeBuiltinTool('read', { path: 'a.txt' }, ctx);
    expect(readOld.success).toBe(false);
    expect(String(readOld.error)).toContain('file_path');
    // edit 只给旧键 old_text/new_text → 明确报错
    const editOld = await executeBuiltinTool('edit', { file_path: 'a.txt', old_text: 'needle', new_text: 'hay' }, ctx);
    expect(editOld.success).toBe(false);
    expect(String(editOld.error)).toContain('old_string');

    // grep 只给旧键 glob 不再作为 include 过滤（.js 文件也会被搜到）
    put(dir, 'b.js', 'needle\n');
    const grepOld = await executeBuiltinTool('grep', { pattern: 'needle', path: '.', glob: '*.ts' }, ctx);
    expect(grepOld.success).toBe(true);
    expect(String(grepOld.result)).toContain('b.js');
  });
});

describe('executeBuiltinTool：规范名与规范参数真实生效', () => {
  test('read/write/edit 以规范名与规范参数执行', async () => {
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

  test('已移除的旧工具名不再可执行：返回未知工具', async () => {
    const ctx: any = { cwd: mkTmp() };
    for (const name of ['read_file', 'write_file', 'edit_file', 'grep_search', 'exec_command', 'list_dir', 'fetch_url']) {
      const res = await executeBuiltinTool(
        name,
        { path: 'a.txt', file_path: 'a.txt', content: 'x', command: 'echo hi', url: 'https://example.com/' },
        ctx
      );
      expect(res.success).toBe(false);
      expect(String(res.error)).toContain(`未知工具：${name}`);
    }
  });

  test('glob(pattern, path) 发现文件', async () => {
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
  });

  test('grep 使用 include/path 与 ignore_case 语义', async () => {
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
  });
});

describe('bash 参数与工作目录边界', () => {
  test('description / workdir / timeoutMs 真实生效', async () => {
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

describe('policy：分类、只读子代理白名单与审批展示', () => {
  const permissive: any = { read: 'auto', write: 'auto', exec: 'auto', network: 'auto', publish: 'auto', secrets: 'auto', delete: 'auto' };

  test('只读工具：规范名归类到对应动作键与目标', () => {
    expect(assessToolCall('read', { file_path: 'src/a.ts' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      effect: 'auto',
      actionKey: 'read:read',
      target: 'src/a.ts',
    });
    expect(assessToolCall('glob', { pattern: '*.ts', path: 'src' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      actionKey: 'read:glob',
      target: 'src',
    });
    expect(assessToolCall('grep', { pattern: 'x', path: 'src' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'read',
      actionKey: 'read:grep',
      target: 'src',
    });
  });

  test('写/改工具：审批展示读取规范参数', () => {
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
  });

  test('命令类：bash 命令分类；只读阶段硬拒绝写入与危险命令', () => {
    expect(assessToolCall('bash', { command: 'npm test', timeoutMs: 5000 }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'exec',
      effect: 'auto',
      actionKey: 'exec:command',
    });
    expect(assessToolCall('bash', { command: 'git push origin main' }, 'chat', DEFAULT_AUTONOMY_POLICY)).toMatchObject({
      category: 'publish',
      effect: 'ask',
      actionKey: 'publish:git-push',
    });
    const rw = assessToolCall('write', { file_path: 'a.ts', content: 'x' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(rw.effect).toBe('deny');
    expect(rw.hardDeny).toContain('验证阶段是只读');
    const rdel = assessToolCall('bash', { command: 'rm -rf build' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(rdel).toMatchObject({ category: 'delete', effect: 'deny' });
    expect(rdel.hardDeny).toContain('验证阶段只读');
    expect(assessToolCall('edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }, 'plan', DEFAULT_AUTONOMY_POLICY).effect).toBe('deny');
  });

  test('只读子代理白名单：白名单内自动放行，其余硬拒绝（含已移除的旧名）', () => {
    expect(DELEGATE_READONLY_TOOL_NAMES.has('read')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('glob')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('grep')).toBe(true);
    for (const forbidden of ['write', 'edit', 'bash', 'read_file', 'write_file', 'exec_command', 'list_dir', 'fetch_url']) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(forbidden)).toBe(false);
    }

    const allowed: Array<[string, Record<string, any>]> = [
      ['read', { file_path: 'a.ts' }],
      ['glob', { pattern: '*.ts' }],
      ['grep', { pattern: 'x' }],
    ];
    for (const [name, args] of allowed) {
      const verdict = assessToolCall(name, args, 'delegate', permissive);
      expect(verdict).toMatchObject({ category: 'read', effect: 'auto', actionKey: `read:${name}` });
    }

    for (const name of ['write', 'edit', 'bash', 'delegate_task', 'read_file', 'fetch_url']) {
      const verdict = assessToolCall(name, { path: 'a.ts', command: 'ls' }, 'delegate', permissive);
      expect(verdict.effect).toBe('deny');
      expect(verdict.category).toBe('exec');
      expect(verdict.actionKey).toBe(`delegate:deny:${name}`);
      expect(verdict.hardDeny).toContain(`禁止调用 ${name}`);
    }
  });
});

describe('事件分类与约定文档路径提取', () => {
  test('toolEventType 只认现行工具名：旧名不再映射为文件修改/命令执行', () => {
    for (const n of ['write', 'edit', 'apply_patch']) {
      expect(toolEventType(n)).toEqual({ type: 'file_changed', phase: 'execute' });
    }
    expect(toolEventType('bash')).toEqual({ type: 'command_run', phase: 'execute' });
    for (const n of ['read', 'glob', 'grep']) {
      expect(toolEventType(n)).toEqual({ type: 'tool_call', phase: 'execute' });
    }
    for (const removed of ['write_file', 'edit_file', 'exec_command', 'read_file', 'list_dir']) {
      expect(toolEventType(removed)).toEqual({ type: 'tool_call', phase: 'execute' });
    }
  });

  test('agentDocsTargetForToolCall：只认现行工具名与规范参数，旧名返回 null', () => {
    expect(AGENT_DOCS_TOOL_PATH_ARGS.read).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.write).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.edit).toBe('file_path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.glob).toBe('path');
    expect(AGENT_DOCS_TOOL_PATH_ARGS.grep).toBe('path');
    expect((AGENT_DOCS_TOOL_PATH_ARGS as any).list_dir).toBeUndefined();

    expect(agentDocsTargetForToolCall('read', { file_path: 'src/b.ts' })).toBe('src/b.ts');
    expect(agentDocsTargetForToolCall('write', { file_path: 'src/c.ts' })).toBe('src/c.ts');
    expect(agentDocsTargetForToolCall('edit', { file_path: 'src/d.ts', old_string: 'a', new_string: 'b' })).toBe('src/d.ts');
    expect(agentDocsTargetForToolCall('glob', { pattern: '*.ts', path: 'src' })).toBe('src');
    expect(agentDocsTargetForToolCall('grep', { pattern: 'x', path: 'lib' })).toBe('lib');
    expect(agentDocsTargetForToolCall('read', '{"file_path":"src/e.ts"}')).toBe('src/e.ts');
    expect(agentDocsTargetForToolCall('bash', { command: 'ls' })).toBeNull();
    expect(agentDocsTargetForToolCall('read', {})).toBeNull();
    // 旧工具名与旧参数键不再提取目标路径
    expect(agentDocsTargetForToolCall('read_file', { path: 'src/a.ts' })).toBeNull();
    expect(agentDocsTargetForToolCall('write_file', { path: 'src/c.ts' })).toBeNull();
    expect(agentDocsTargetForToolCall('list_dir', { path: 'docs' })).toBeNull();
    expect(agentDocsTargetForToolCall('read', { path: 'src/a.ts' })).toBeNull();
  });
});
