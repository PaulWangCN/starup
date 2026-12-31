/**
 * 代码图谱统计归属、worktree 索引复用与自然语言多词搜索回退。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeIndexService } from '../codeIndex';

jest.setTimeout(60000);

function write(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

describe('代码图谱统计归属与索引复用', () => {
  let tmp: string;
  let ws: string;
  let wt: string;
  let service: CodeIndexService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-usage-'));
    ws = path.join(tmp, 'workspace');
    wt = path.join(tmp, 'worktree');
    write(ws, 'src/a.ts', 'export function alpha() { return 1; }\n');
    write(ws, 'src/b.ts', 'export const beta = 2;\n');
    write(wt, 'src/a.ts', 'export function alpha() { return 1; }\n');
    write(wt, 'src/b.ts', 'export const beta = 2;\nexport const gamma = 3;\n');
    service = new CodeIndexService(path.join(tmp, 'data'));
  });

  afterEach(() => {
    try {
      service.close();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('worktree 调用用量记入所属工作区，并从工作区索引播种复用', async () => {
    await service.rebuild(ws, { workspaceId: 'ws-1' });
    const seededBuiltAt = service.status(ws).builtAt;
    expect(seededBuiltAt).toBeTruthy();

    const res = service.search(wt, 'gamma', { record: true, usageRoot: ws, seedRoot: ws });
    expect(res.results.some((r) => r.file === 'src/b.ts')).toBe(true);

    // 统计归到工作区根目录，而不是孤立的 worktree 库。
    const wsStatus = service.status(ws);
    expect(wsStatus.usage.searches).toBe(1);
    expect(wsStatus.usage.toolCalls).toBe(1);
    expect(wsStatus.recentActivity[0]?.kind).toBe('search');

    const wtStatus = service.status(wt);
    expect(wtStatus.indexed).toBe(true);
    expect(wtStatus.usage.toolCalls).toBe(0);
    // 播种复用：索引库与 builtAt 来自工作区快照，只对内容变化的文件重解析。
    expect(wtStatus.builtAt).toBe(seededBuiltAt);
    expect(wtStatus.files).toBe(2);

    // 未变化的 a.ts 内容可从种子复用；已变化 b.ts 的 gamma 可查到。
    const sym = service.search(wt, 'alpha', { mode: 'symbol', record: false });
    expect(sym.results.some((r) => r.file === 'src/a.ts')).toBe(true);
    const added = service.search(wt, 'gamma', { mode: 'symbol', record: false });
    expect(added.results.some((r) => r.file === 'src/b.ts')).toBe(true);
  });

  test('code_impact 计入 impacts 与 toolCalls，并支持 usageRoot 归属', async () => {
    await service.rebuild(ws, { workspaceId: 'ws-1' });
    const result = service.impact(ws, { file: 'src/a.ts', record: true, usageRoot: ws });
    expect(result.graphSource).toBe('index');
    const st = service.status(ws);
    expect(st.usage.impacts).toBe(1);
    expect(st.usage.toolCalls).toBe(1);
    expect(st.recentActivity[0]?.kind).toBe('impact');
  });

  test('自然语言多词查询在全词无命中时按相关性回退', async () => {
    write(ws, 'src/code.ts', 'export function loadCodeGraph() { return 1; }\n');
    write(ws, 'src/usage.ts', 'export const usageCount = 0;\n');
    await service.rebuild(ws, { workspaceId: 'ws-1' });
    // 没有任何一行同时包含 code / graph / usage / statistics 四个词。
    const res = service.search(ws, 'code graph usage statistics', { mode: 'text', record: false });
    expect(res.total).toBeGreaterThan(0);
    expect(res.results.some((r) => r.file === 'src/code.ts')).toBe(true);
    expect(res.results.some((r) => r.file === 'src/usage.ts')).toBe(true);
  });
});
