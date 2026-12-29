import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeBuiltinTool } from '../tools';
import {
  UTF8_BOM,
  applyEol,
  detectEol,
  detectSiblingEol,
  editorConfigSectionMatches,
  eolLabel,
  hasTrailingNewline,
  hasUtf8Bom,
  normalizeToLf,
  resolveDefaultEol,
  resolveEditorConfigEol,
  stripBom,
} from '../textFormat';

const tmpDirs: string[] = [];
function mkTmp(prefix = 'starup-eol-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
function put(dir: string, rel: string, content: string): string {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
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

describe('textFormat 纯函数', () => {
  test('detectEol 统计 CRLF/LF/CR 并按多数确定主换行符', () => {
    expect(detectEol('')).toMatchObject({ eol: null, mixed: false });
    expect(detectEol('a\r\nb\r\n')).toMatchObject({ eol: '\r\n', mixed: false, counts: { crlf: 2, lf: 0, cr: 0 } });
    expect(detectEol('a\nb\nc\n')).toMatchObject({ eol: '\n', mixed: false, counts: { lf: 3 } });
    expect(detectEol('a\rb\r')).toMatchObject({ eol: '\r', mixed: false, counts: { cr: 2 } });
    const mixed = detectEol('a\r\nb\nc\r\nd\n');
    expect(mixed.mixed).toBe(true);
    expect(mixed.eol).toBe('\r\n');
    expect(mixed.counts).toEqual({ crlf: 2, lf: 2, cr: 0 });
  });

  test('BOM 检测与剥离、行尾归一/回写、末尾换行与标签', () => {
    expect(hasUtf8Bom(UTF8_BOM + 'x')).toBe(true);
    expect(hasUtf8Bom('x')).toBe(false);
    expect(stripBom(UTF8_BOM + 'x')).toBe('x');
    expect(normalizeToLf('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(applyEol('a\r\nb\nc', '\r\n')).toBe('a\r\nb\r\nc');
    expect(applyEol('a\r\nb\nc', '\n')).toBe('a\nb\nc');
    expect(hasTrailingNewline('a\n')).toBe(true);
    expect(hasTrailingNewline('a\r')).toBe(true);
    expect(hasTrailingNewline('a')).toBe(false);
    expect(hasTrailingNewline('')).toBe(false);
    expect(eolLabel('\r\n')).toBe('CRLF');
    expect(eolLabel('\n')).toBe('LF');
    expect(eolLabel('\r')).toBe('CR');
    expect(eolLabel(null)).toBe('无换行');
  });

  test('editorConfigSectionMatches 支持文件名、路径、花括号与通配', () => {
    expect(editorConfigSectionMatches('*', 'src/a.ts')).toBe(true);
    expect(editorConfigSectionMatches('*.ts', 'src/a.ts')).toBe(true);
    expect(editorConfigSectionMatches('*.ts', 'src/a.js')).toBe(false);
    expect(editorConfigSectionMatches('src/*.ts', 'src/a.ts')).toBe(true);
    expect(editorConfigSectionMatches('src/*.ts', 'src/sub/a.ts')).toBe(false);
    expect(editorConfigSectionMatches('src/**.ts', 'src/sub/a.ts')).toBe(true);
    expect(editorConfigSectionMatches('*.{ts,tsx}', 'a.tsx')).toBe(true);
  });

  test('resolveEditorConfigEol：就近覆盖、root 截止、按文件匹配', () => {
    const root = mkTmp();
    put(root, '.editorconfig', 'root = true\n\n[*]\nend_of_line = crlf\n\n[*.md]\nend_of_line = lf\n');
    put(root, 'sub/.editorconfig', '[*]\nend_of_line = lf\n');
    expect(resolveEditorConfigEol(root, path.join(root, 'a.ts'))).toBe('\r\n');
    expect(resolveEditorConfigEol(root, path.join(root, 'README.md'))).toBe('\n');
    expect(resolveEditorConfigEol(path.join(root, 'sub'), path.join(root, 'sub', 'a.ts'))).toBe('\n');
    const other = mkTmp();
    expect(resolveEditorConfigEol(other, path.join(other, 'a.ts'))).toBeNull();
  });

  test('detectSiblingEol 与 resolveDefaultEol：同目录多数风格与回退', () => {
    const dir = mkTmp();
    expect(detectSiblingEol(dir)).toBeNull();
    put(dir, 'a.txt', '1\r\n2\r\n');
    put(dir, 'b.txt', '3\r\n4\r\n');
    put(dir, 'c.txt', '5\n');
    expect(detectSiblingEol(dir)).toBe('\r\n');
    expect(resolveDefaultEol(dir, path.join(dir, 'new.ts'))).toBe('\r\n');

    const ecDir = mkTmp();
    put(ecDir, '.editorconfig', 'root = true\n[*]\nend_of_line = lf\n');
    put(ecDir, 'a.txt', '1\r\n2\r\n');
    expect(resolveDefaultEol(ecDir, path.join(ecDir, 'new.ts'))).toBe('\n');

    const empty = mkTmp();
    expect(resolveDefaultEol(empty, path.join(empty, 'new.ts'))).toBe('\n');
    expect(resolveDefaultEol(empty, path.join(empty, 'new.ts'), '\r\n')).toBe('\r\n');
  });
});

describe('read / write / edit 跨平台换行兼容', () => {
  const ctxOf = (dir: string) => ({ cwd: dir }) as any;

  test('read：剥离 BOM 展示，页脚标注换行格式/BOM/末尾换行', async () => {
    const dir = mkTmp();
    put(dir, 'crlf.txt', UTF8_BOM + 'alpha\r\nbeta\r\n');
    const r = await executeBuiltinTool('read', { file_path: 'crlf.txt' }, ctxOf(dir));
    expect(r.success).toBe(true);
    const out = String(r.result);
    expect(out).toContain('1: alpha');
    expect(out.startsWith('\uFEFF')).toBe(false);
    expect(out).not.toContain('\r');
    expect(out).toContain('换行 CRLF，有 BOM，末尾有换行');
    expect(r.metadata).toMatchObject({ eol: '\r\n', mixedEol: false, bom: true, trailingNewline: true });

    put(dir, 'lf.txt', 'one\ntwo\nthree\n');
    const r2 = await executeBuiltinTool('read', { file_path: 'lf.txt', offset: 2, limit: 1 }, ctxOf(dir));
    expect(r2.success).toBe(true);
    expect(String(r2.result)).toContain('2: two');
    expect(String(r2.result)).toContain('共 4 行');
    expect(String(r2.result)).toContain('换行 LF，无 BOM，末尾有换行');
  });

  test('edit：CRLF 文件用 LF 的 old_string 匹配成功，保留 CRLF、BOM 与末尾换行', async () => {
    const dir = mkTmp();
    put(dir, 'a.ts', UTF8_BOM + 'line1\r\nline2\r\nline3\r\n');
    const e = await executeBuiltinTool(
      'edit',
      { file_path: 'a.ts', old_string: 'line1\nline2', new_string: 'LINE1\nLINE2' },
      ctxOf(dir)
    );
    expect(e.success).toBe(true);
    expect(String(e.result)).toContain('归一匹配');
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe(UTF8_BOM + 'LINE1\r\nLINE2\r\nline3\r\n');
    expect(e.metadata).toMatchObject({ eol: '\r\n', matchedBy: 'normalized', bom: true, trailingNewline: true });
  });

  test('edit：LF 文件用 CRLF 的 old_string/new_string 匹配成功且写回 LF', async () => {
    const dir = mkTmp();
    put(dir, 'a.ts', 'a\nb\nc\n');
    const e = await executeBuiltinTool(
      'edit',
      { file_path: 'a.ts', old_string: 'b\r\nc', new_string: 'B\r\nC' },
      ctxOf(dir)
    );
    expect(e.success).toBe(true);
    expect(e.metadata).toMatchObject({ eol: '\n', matchedBy: 'normalized', trailingNewline: true });
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('a\nB\nC\n');
  });

  test('edit：单行精确匹配时插入的多行 new_string 自动适配文件 EOL', async () => {
    const dir = mkTmp();
    put(dir, 'a.ts', 'line1\r\nline2\r\nline3\r\n');
    const e = await executeBuiltinTool('edit', { file_path: 'a.ts', old_string: 'line2', new_string: 'X\nY' }, ctxOf(dir));
    expect(e.success).toBe(true);
    expect(e.metadata).toMatchObject({ matchedBy: 'exact' });
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('line1\r\nX\r\nY\r\nline3\r\n');
  });

  test('edit：保留无末尾换行状态，并保留 BOM 文件首行可编辑', async () => {
    const dir = mkTmp();
    put(dir, 'noeol.txt', 'one\r\ntwo');
    const e = await executeBuiltinTool('edit', { file_path: 'noeol.txt', old_string: 'one\ntwo', new_string: 'ONE\r\nTWO' }, ctxOf(dir));
    expect(e.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'noeol.txt'), 'utf8')).toBe('ONE\r\nTWO');

    put(dir, 'bom.ts', UTF8_BOM + "import a from 'a';\r\nconst x = 1;\r\n");
    const e2 = await executeBuiltinTool(
      'edit',
      { file_path: 'bom.ts', old_string: "import a from 'a';", new_string: "import b from 'b';" },
      ctxOf(dir)
    );
    expect(e2.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'bom.ts'), 'utf8')).toBe(UTF8_BOM + "import b from 'b';\r\nconst x = 1;\r\n");
  });

  test('edit：不唯一与未找到的语义保持，未找到时提示文件实际格式', async () => {
    const dir = mkTmp();
    put(dir, 'dup.txt', 'x\r\nx\r\n');
    const dup = await executeBuiltinTool('edit', { file_path: 'dup.txt', old_string: 'x', new_string: 'y' }, ctxOf(dir));
    expect(dup.success).toBe(false);
    expect(String(dup.error)).toContain('出现了 2 次');

    const all = await executeBuiltinTool(
      'edit',
      { file_path: 'dup.txt', old_string: 'x', new_string: 'y', replace_all: true },
      ctxOf(dir)
    );
    expect(all.success).toBe(true);
    expect(String(all.result)).toContain('替换 2 处');
    expect(fs.readFileSync(path.join(dir, 'dup.txt'), 'utf8')).toBe('y\r\ny\r\n');

    put(dir, 'miss.txt', 'only\r\none line');
    const miss = await executeBuiltinTool('edit', { file_path: 'miss.txt', old_string: 'absent', new_string: 'z' }, ctxOf(dir));
    expect(miss.success).toBe(false);
    expect(String(miss.error)).toContain('未找到 old_string');
    expect(String(miss.error)).toContain('CRLF');
    expect(String(miss.error)).toContain('末尾无换行');
  });

  test('write：覆盖已有 CRLF 文件时保留 CRLF、BOM 与末尾换行惯例', async () => {
    const dir = mkTmp();
    put(dir, 'a.ts', UTF8_BOM + 'old\r\n');
    const w = await executeBuiltinTool('write', { file_path: 'a.ts', content: 'new1\nnew2' }, ctxOf(dir));
    expect(w.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe(UTF8_BOM + 'new1\r\nnew2\r\n');
    expect(w.metadata).toMatchObject({ eol: '\r\n', bom: true, trailingNewline: true });

    put(dir, 'lf.ts', 'old\n');
    const w2 = await executeBuiltinTool('write', { file_path: 'lf.ts', content: 'a\r\nb\r\n' }, ctxOf(dir));
    expect(w2.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'lf.ts'), 'utf8')).toBe('a\nb\n');
  });

  test('write：新文件按 .editorconfig / 同目录多数风格 / 默认 LF 统一 EOL', async () => {
    const empty = mkTmp();
    const w = await executeBuiltinTool('write', { file_path: 'new.ts', content: 'a\nb\n' }, ctxOf(empty));
    expect(w.success).toBe(true);
    expect(fs.readFileSync(path.join(empty, 'new.ts'), 'utf8')).toBe('a\nb\n');

    const crlfDir = mkTmp();
    put(crlfDir, 'sibling.ts', 'export const a = 1;\r\nexport const b = 2;\r\n');
    const w2 = await executeBuiltinTool('write', { file_path: 'fresh.ts', content: 'x\ny\n' }, ctxOf(crlfDir));
    expect(w2.success).toBe(true);
    expect(fs.readFileSync(path.join(crlfDir, 'fresh.ts'), 'utf8')).toBe('x\r\ny\r\n');

    const ecDir = mkTmp();
    put(ecDir, '.editorconfig', 'root = true\n\n[*]\nend_of_line = crlf\n');
    put(ecDir, 'lf.ts', 'const a = 1;\n');
    const w3 = await executeBuiltinTool('write', { file_path: 'new.ts', content: 'a\nb\n' }, ctxOf(ecDir));
    expect(w3.success).toBe(true);
    expect(fs.readFileSync(path.join(ecDir, 'new.ts'), 'utf8')).toBe('a\r\nb\r\n');
  });
});
