/**
 * 输入框草稿持久化：共享纯逻辑（键名、读回、清除、异常/配额降级）单元测试。
 */
import {
  CHAT_DRAFT_KEY_PREFIX,
  MAX_CHAT_DRAFT_CHARS,
  chatDraftKey,
  clearChatDraft,
  decideServerDraftReconcile,
  isChatDraftKey,
  readChatDraft,
  sessionIdFromDraftKey,
  writeChatDraft,
  type DraftStorage,
} from '../../shared/chatDraft';

/** 内存版 localStorage：可注入写入/读取故障，模拟隐私模式与配额超限。 */
class MemoryStorage implements DraftStorage {
  readonly map = new Map<string, string>();
  failSetFor: ((key: string, value: string) => boolean) | null = null;
  failGet = false;
  failRemove = false;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error('storage read blocked');
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    if (this.failSetFor?.(key, value)) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failRemove) throw new Error('storage remove blocked');
    this.map.delete(key);
  }
}

describe('草稿键命名', () => {
  test('按会话 ID 生成独立键，格式沿用 starup.* 前缀', () => {
    expect(chatDraftKey('sess-1')).toBe(`${CHAT_DRAFT_KEY_PREFIX}sess-1`);
    expect(chatDraftKey('sess-1')).not.toBe(chatDraftKey('sess-2'));
    expect(CHAT_DRAFT_KEY_PREFIX).toBe('starup.draft.');
  });

  test('isChatDraftKey / sessionIdFromDraftKey 只认带会话 ID 的草稿键', () => {
    expect(isChatDraftKey(chatDraftKey('abc'))).toBe(true);
    expect(sessionIdFromDraftKey(chatDraftKey('abc'))).toBe('abc');
    expect(isChatDraftKey(CHAT_DRAFT_KEY_PREFIX)).toBe(false);
    expect(isChatDraftKey('starup.theme')).toBe(false);
    expect(sessionIdFromDraftKey('starup.contextOpen')).toBeNull();
    // 会话 ID 中含点号/连字符时原样还原
    expect(sessionIdFromDraftKey(chatDraftKey('a.b-c_d'))).toBe('a.b-c_d');
  });
});

describe('writeChatDraft / readChatDraft / clearChatDraft', () => {
  test('写入后按会话原样读回，多个会话互不串扰', () => {
    const storage = new MemoryStorage();
    expect(writeChatDraft(storage, 'sess-a', '帮我看看登录接口')).toBe(true);
    expect(writeChatDraft(storage, 'sess-b', '另一个会话的草稿')).toBe(true);
    expect(readChatDraft(storage, 'sess-a')).toBe('帮我看看登录接口');
    expect(readChatDraft(storage, 'sess-b')).toBe('另一个会话的草稿');
    expect(readChatDraft(storage, 'sess-c')).toBe('');
  });

  test('保留首尾空白与多行文本原样（不 trim）', () => {
    const storage = new MemoryStorage();
    const text = '  第一行\n\n第二行  \n';
    writeChatDraft(storage, 'sess-a', text);
    expect(readChatDraft(storage, 'sess-a')).toBe(text);
  });

  test('空文本等价于删除该会话条目', () => {
    const storage = new MemoryStorage();
    writeChatDraft(storage, 'sess-a', '草稿');
    expect(storage.map.has(chatDraftKey('sess-a'))).toBe(true);
    expect(writeChatDraft(storage, 'sess-a', '')).toBe(true);
    expect(storage.map.has(chatDraftKey('sess-a'))).toBe(false);
    expect(readChatDraft(storage, 'sess-a')).toBe('');
  });

  test('clearChatDraft 只删除目标会话草稿', () => {
    const storage = new MemoryStorage();
    writeChatDraft(storage, 'sess-a', 'A');
    writeChatDraft(storage, 'sess-b', 'B');
    clearChatDraft(storage, 'sess-a');
    expect(readChatDraft(storage, 'sess-a')).toBe('');
    expect(readChatDraft(storage, 'sess-b')).toBe('B');
  });

  test('会话 ID 为空时不读写任何键', () => {
    const storage = new MemoryStorage();
    expect(writeChatDraft(storage, '', 'x')).toBe(false);
    expect(readChatDraft(storage, '')).toBe('');
    clearChatDraft(storage, '');
    expect(storage.map.size).toBe(0);
  });
});

describe('存储不可用与配额超限的静默降级', () => {
  test('storage 为 null（localStorage 不可用）时读回空串、写入返回 false、清除不抛错', () => {
    expect(readChatDraft(null, 'sess-a')).toBe('');
    expect(writeChatDraft(null, 'sess-a', '草稿')).toBe(false);
    expect(() => clearChatDraft(null, 'sess-a')).not.toThrow();
    expect(readChatDraft(undefined, 'sess-a')).toBe('');
    expect(writeChatDraft(undefined, 'sess-a', '草稿')).toBe(false);
  });

  test('写入抛配额异常时返回 false 且不覆盖旧草稿', () => {
    const storage = new MemoryStorage();
    writeChatDraft(storage, 'sess-a', '旧草稿');
    storage.failSetFor = () => true;
    expect(() => writeChatDraft(storage, 'sess-a', '新草稿')).not.toThrow();
    expect(writeChatDraft(storage, 'sess-a', '新草稿')).toBe(false);
    expect(readChatDraft(storage, 'sess-a')).toBe('旧草稿');
  });

  test('读取/删除抛异常时静默回退', () => {
    const storage = new MemoryStorage();
    writeChatDraft(storage, 'sess-a', '草稿');
    storage.failGet = true;
    storage.failRemove = true;
    expect(readChatDraft(storage, 'sess-a')).toBe('');
    expect(writeChatDraft(storage, 'sess-a', '')).toBe(false);
    expect(() => clearChatDraft(storage, 'sess-a')).not.toThrow();
  });

  test('存储中读到非字符串异常值时回退为空串', () => {
    const storage = new MemoryStorage();
    (storage.map as Map<string, unknown>).set(chatDraftKey('sess-a'), 42);
    expect(readChatDraft(storage, 'sess-a')).toBe('');
  });

  test('超过最大长度不落盘，避免占满配额', () => {
    const storage = new MemoryStorage();
    writeChatDraft(storage, 'sess-a', '短草稿');
    const huge = 'x'.repeat(MAX_CHAT_DRAFT_CHARS + 1);
    expect(writeChatDraft(storage, 'sess-a', huge)).toBe(false);
    expect(readChatDraft(storage, 'sess-a')).toBe('短草稿');
    // 边界：正好等于上限可以写入
    const exact = 'y'.repeat(MAX_CHAT_DRAFT_CHARS);
    expect(writeChatDraft(storage, 'sess-b', exact)).toBe(true);
    expect(readChatDraft(storage, 'sess-b').length).toBe(MAX_CHAT_DRAFT_CHARS);
  });
});

describe('decideServerDraftReconcile：服务端草稿与本地对齐', () => {
  test('本地为空（首次打开 / 桌面端换 origin 重启 / 换端）时用服务端草稿恢复', () => {
    expect(decideServerDraftReconcile('', '服务端草稿', false)).toBe('adopt-server');
  });

  test('两端一致（含都为空）时不动作', () => {
    expect(decideServerDraftReconcile('', '', false)).toBe('in-sync');
    expect(decideServerDraftReconcile('', '', true)).toBe('in-sync');
    expect(decideServerDraftReconcile('同样内容', '同样内容', false)).toBe('in-sync');
    expect(decideServerDraftReconcile('同样内容', '同样内容', true)).toBe('in-sync');
  });

  test('本地缓存有内容且与服务端不同时保留本地，并补写回服务端', () => {
    expect(decideServerDraftReconcile('本地草稿', '服务端旧稿', false)).toBe('keep-local');
    expect(decideServerDraftReconcile('本地草稿', '', false)).toBe('keep-local');
  });

  test('拉取期间本地被编辑/清空：绝不用服务端覆盖本地', () => {
    // 输入后被发送清空：服务端返回的旧稿不能把已发送内容塞回输入框
    expect(decideServerDraftReconcile('', '发送前的旧稿', true)).toBe('keep-local');
    expect(decideServerDraftReconcile('刚输入的新稿', '旧稿', true)).toBe('keep-local');
    expect(decideServerDraftReconcile('刚输入的新稿', '', true)).toBe('keep-local');
  });
});
