/**
 * 文本文件附件校验纯函数测试：覆盖 Composer「+ → 文本文件」抽取出的数量上限、原始体积上限、
 * 内容校验（NUL / 空白 / UTF-8 字节超限）的边界与文案，以及与前后端共享常量（6 个 / 256KB）的一致性。
 * 被测模块在 web/src，按运行时 require 加载，不写顶层 import。
 */
interface TextAttachmentRulesModule {
  attachmentLimitError(total: number, max: number): string | null;
  validateTextAttachmentSize(name: string, size: number, maxBytes: number): string | null;
  validateTextAttachmentText(
    name: string,
    text: string,
    maxBytes: number,
    utf8ByteLength: (text: string) => number,
  ): string | null;
}
interface PastedTextModule {
  MAX_ATTACHMENTS_PER_MESSAGE: number;
  MAX_TEXT_ATTACHMENT_BYTES: number;
}

const {
  attachmentLimitError,
  validateTextAttachmentSize,
  validateTextAttachmentText,
} = require('../../../web/src/components/chat/textAttachmentRules') as TextAttachmentRulesModule;
const { MAX_ATTACHMENTS_PER_MESSAGE, MAX_TEXT_ATTACHMENT_BYTES } = require('../../../src/shared/pastedText') as PastedTextModule;
const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).length;

describe('共享常量', () => {
  test('附件总数上限 6，文本附件字节上限 256KB', () => {
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(6);
    expect(MAX_TEXT_ATTACHMENT_BYTES).toBe(256 * 1024);
  });
});

describe('attachmentLimitError：附件总数上限', () => {
  test('未达上限返回 null，刚好达到或超过返回统一文案', () => {
    expect(attachmentLimitError(0, 6)).toBeNull();
    expect(attachmentLimitError(5, 6)).toBeNull();
    expect(attachmentLimitError(6, 6)).toBe('最多添加 6 个附件');
    expect(attachmentLimitError(7, 6)).toBe('最多添加 6 个附件');
  });

  test('使用传入的 max 拼接文案', () => {
    expect(attachmentLimitError(10, 10)).toBe('最多添加 10 个附件');
  });
});

describe('validateTextAttachmentSize：原始文件体积上限', () => {
  const max = MAX_TEXT_ATTACHMENT_BYTES;

  test('刚好等于上限合法、超过 1 字节即拒绝', () => {
    expect(validateTextAttachmentSize('a.txt', max, max)).toBeNull();
    expect(validateTextAttachmentSize('a.txt', max + 1, max)).toBe('a.txt 超过 256KB 文本附件上限');
  });

  test('明显超限与小文件', () => {
    expect(validateTextAttachmentSize('notes.md', max * 2, max)).toBe('notes.md 超过 256KB 文本附件上限');
    expect(validateTextAttachmentSize('notes.md', 0, max)).toBeNull();
    expect(validateTextAttachmentSize('notes.md', 1024, max)).toBeNull();
  });

  test('上限不是整 KB 时向下取整显示', () => {
    expect(validateTextAttachmentSize('x.txt', 2500, 2500 - 1)).toBe('x.txt 超过 2KB 文本附件上限');
  });
});

describe('validateTextAttachmentText：内容校验', () => {
  const max = MAX_TEXT_ATTACHMENT_BYTES;

  test('合法文本返回 null', () => {
    expect(validateTextAttachmentText('a.txt', 'hello world', max, utf8ByteLength)).toBeNull();
    expect(validateTextAttachmentText('中文.md', '# 标题\n内容', max, utf8ByteLength)).toBeNull();
  });

  test('包含 NUL 字节：按非文本文件拒绝（优先于空白与超限）', () => {
    expect(validateTextAttachmentText('bin.dat', 'abc\u0000def', max, utf8ByteLength)).toBe(
      'bin.dat 不是文本文件（包含 NUL 字节），未添加',
    );
    // 同时含 NUL 与超长：仍先报 NUL
    expect(validateTextAttachmentText('bin.dat', `\u0000${'a'.repeat(max + 1)}`, max, utf8ByteLength)).toBe(
      'bin.dat 不是文本文件（包含 NUL 字节），未添加',
    );
  });

  test('空白内容（空串 / 仅空白字符）拒绝', () => {
    expect(validateTextAttachmentText('empty.txt', '', max, utf8ByteLength)).toBe('empty.txt 内容为空，未添加');
    expect(validateTextAttachmentText('empty.txt', '  \n\t\r\n ', max, utf8ByteLength)).toBe(
      'empty.txt 内容为空，未添加',
    );
  });

  test('UTF-8 字节数刚好等于上限合法，超过 1 字节拒绝', () => {
    const exactly = 'a'.repeat(max);
    expect(validateTextAttachmentText('big.txt', exactly, max, utf8ByteLength)).toBeNull();
    expect(validateTextAttachmentText('big.txt', `${exactly}a`, max, utf8ByteLength)).toBe(
      'big.txt 超过 256KB 文本附件上限',
    );
  });

  test('多字节 UTF-8（中文）按 UTF-8 字节计：字符数未超但字节数超限仍拒绝', () => {
    // 每个中文字符 3 字节：87382 字符 = 262146 字节 > 262144 字节，但字符数远小于上限
    const chinese = '中'.repeat(87382);
    expect(chinese.length).toBeLessThan(max);
    expect(utf8ByteLength(chinese)).toBe(262146);
    expect(validateTextAttachmentText('长文.txt', chinese, max, utf8ByteLength)).toBe('长文.txt 超过 256KB 文本附件上限');

    // 87381 个中文 + 1 字节 ASCII：87381 * 3 + 1 = 262144，刚好等于上限
    const exact = `${'中'.repeat(87381)}a`;
    expect(utf8ByteLength(exact)).toBe(max);
    expect(validateTextAttachmentText('长文.txt', exact, max, utf8ByteLength)).toBeNull();
  });

  test('注入的 utf8ByteLength 被用于超限判定', () => {
    const calls: string[] = [];
    const stub = (text: string): number => {
      calls.push(text);
      return 2000;
    };
    expect(validateTextAttachmentText('a.txt', 'ok', 1024, stub)).toBe('a.txt 超过 1KB 文本附件上限');
    expect(calls).toEqual(['ok']);
    // 早期拒绝路径不调用 utf8ByteLength
    calls.length = 0;
    expect(validateTextAttachmentText('a.txt', '   ', 1024, stub)).toBe('a.txt 内容为空，未添加');
    expect(calls).toEqual([]);
  });
});
