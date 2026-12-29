/**
 * 输入框粘贴长文本 → 文本文件附件：共享纯逻辑（阈值判定、文件名、注入块）单元测试。
 */
import {
  MAX_TEXT_ATTACHMENT_INJECT_CHARS,
  countPastedTextLines,
  formatTextAttachmentBlock,
  makePastedTextFileName,
  missingTextAttachmentBlock,
  shouldConvertPastedTextToFile,
} from '../../shared/pastedText';

describe('shouldConvertPastedTextToFile：字符数与行数阈值', () => {
  test('空文本与纯空白不转文件', () => {
    expect(shouldConvertPastedTextToFile('')).toBe(false);
    expect(shouldConvertPastedTextToFile('   \n\t  ')).toBe(false);
    // 很长但全是空白：trim 后为空，不转文件（不浪费附件配额）
    expect(shouldConvertPastedTextToFile(' '.repeat(3000))).toBe(false);
  });

  test('字符数阈值边界：1500 字符不转，1501 字符转', () => {
    expect(shouldConvertPastedTextToFile('a'.repeat(1500))).toBe(false);
    expect(shouldConvertPastedTextToFile('a'.repeat(1501))).toBe(true);
  });

  test('行数阈值边界：15 行不转，16 行转', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
    expect(countPastedTextLines(lines(15))).toBe(15);
    expect(shouldConvertPastedTextToFile(lines(15))).toBe(false);
    expect(countPastedTextLines(lines(16))).toBe(16);
    expect(shouldConvertPastedTextToFile(lines(16))).toBe(true);
  });

  test('CRLF 换行与 LF 等价计数', () => {
    const crlf = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\r\n');
    expect(countPastedTextLines(crlf(15))).toBe(15);
    expect(shouldConvertPastedTextToFile(crlf(15))).toBe(false);
    expect(countPastedTextLines(crlf(16))).toBe(16);
    expect(shouldConvertPastedTextToFile(crlf(16))).toBe(true);
    // 旧 Mac 的孤立 CR 也按换行处理
    expect(countPastedTextLines('a\rb\rc')).toBe(3);
  });

  test('末尾换行不算额外一行', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
    const withTrailing = lines(15).join('\n') + '\n';
    expect(countPastedTextLines(withTrailing)).toBe(15);
    expect(shouldConvertPastedTextToFile(withTrailing)).toBe(false);
    const withTrailing16 = lines(16).join('\n') + '\n';
    expect(countPastedTextLines(withTrailing16)).toBe(16);
    expect(shouldConvertPastedTextToFile(withTrailing16)).toBe(true);
    expect(countPastedTextLines('\n')).toBe(0);
  });
});

describe('makePastedTextFileName：时间戳与冲突避让', () => {
  const fixed = new Date(2026, 11, 30, 2, 52, 30);

  test('默认生成 粘贴文本-YYYYMMDD-HHmmss.txt', () => {
    expect(makePastedTextFileName(fixed)).toBe('粘贴文本-20261230-025230.txt');
    expect(makePastedTextFileName(fixed, [])).toBe('粘贴文本-20261230-025230.txt');
  });

  test('同秒冲突追加 -2、-3…', () => {
    expect(makePastedTextFileName(fixed, ['粘贴文本-20261230-025230.txt'])).toBe('粘贴文本-20261230-025230-2.txt');
    expect(
      makePastedTextFileName(fixed, ['粘贴文本-20261230-025230.txt', '粘贴文本-20261230-025230-2.txt'])
    ).toBe('粘贴文本-20261230-025230-3.txt');
    // 已有其它秒的文件名不影响本次命名
    expect(makePastedTextFileName(fixed, ['粘贴文本-20261229-000000.txt'])).toBe('粘贴文本-20261230-025230.txt');
  });

  test('冲突判定不区分大小写', () => {
    expect(makePastedTextFileName(fixed, ['粘贴文本-20261230-025230.TXT'])).toBe('粘贴文本-20261230-025230-2.txt');
    expect(
      makePastedTextFileName(fixed, ['粘贴文本-20261230-025230.txt', '粘贴文本-20261230-025230-2.TXT'])
    ).toBe('粘贴文本-20261230-025230-3.txt');
  });
});

describe('formatTextAttachmentBlock / missingTextAttachmentBlock', () => {
  test('带文件名包裹内容，并统一换行为 LF', () => {
    expect(formatTextAttachmentBlock('notes.txt', 'a\r\nb\rc')).toBe(
      '[文本附件：notes.txt]\na\nb\nc\n[/文本附件：notes.txt]'
    );
  });

  test('空文件名回退为「文本附件」', () => {
    expect(formatTextAttachmentBlock('   ', 'hello')).toBe('[文本附件：文本附件]\nhello\n[/文本附件：文本附件]');
    expect(missingTextAttachmentBlock('')).toBe('[文本附件：文本附件（内容不可用或已丢失）]');
  });

  test('未超过注入上限时不截断、不带截断提示', () => {
    const exact = 'x'.repeat(MAX_TEXT_ATTACHMENT_INJECT_CHARS);
    const block = formatTextAttachmentBlock('exact.txt', exact);
    expect(block).toBe(`[文本附件：exact.txt]\n${exact}\n[/文本附件：exact.txt]`);
    expect(block).not.toContain('已截断');
  });

  test('超过注入上限时按 MAX_TEXT_ATTACHMENT_INJECT_CHARS 截断并注明原文字符数', () => {
    const content = 'A'.repeat(MAX_TEXT_ATTACHMENT_INJECT_CHARS) + 'TAIL_MARKER';
    const block = formatTextAttachmentBlock('long.txt', content);
    expect(block).toContain('A'.repeat(MAX_TEXT_ATTACHMENT_INJECT_CHARS));
    expect(block).not.toContain('TAIL_MARKER');
    expect(block).toContain(`\n…（附件内容过长，已截断；原文共 ${content.length} 字符）\n[/文本附件：long.txt]`);
    expect(block.startsWith('[文本附件：long.txt]\n')).toBe(true);
    expect(block.endsWith('[/文本附件：long.txt]')).toBe(true);
  });

  test('缺失占位块', () => {
    expect(missingTextAttachmentBlock('lost.txt')).toBe('[文本附件：lost.txt（内容不可用或已丢失）]');
  });
});
