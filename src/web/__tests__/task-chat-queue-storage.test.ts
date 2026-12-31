/**
 * 排队队列本地持久化测试：读写往返（图片 / 文本附件与 File 还原）、作用域隔离、损坏数据降级、
 * 数量与长度超限、QuotaExceeded 静默失败、storage=null 降级、清除后为空。
 * 被测模块在 web/src/lib，按运行时 require 加载，不写顶层 import。
 */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const queueStore = require('../../../web/src/lib/taskChatQueueStorage') as any;

const IMAGE_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function memoryStorage(failSet = false): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      if (failSet) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

const item = (id: string, text: string, attachments: any[] = []) => ({
  id,
  text,
  createdAt: 1700000000000,
  attachments,
});

describe('queueStorageKey：作用域隔离', () => {
  test('任务页 / 对话页键前缀不同且互不影响', () => {
    expect(queueStore.queueStorageKey('task', 'x')).toBe('starup.queue.v1.task.x');
    expect(queueStore.queueStorageKey('chat', 'x')).toBe('starup.queue.v1.chat.x');
    expect(queueStore.isQueueStorageKey('starup.queue.v1.task.x')).toBe(true);
    expect(queueStore.isQueueStorageKey('starup.draft.x')).toBe(false);
    const storage = memoryStorage();
    queueStore.writeStoredQueue(storage, 'task', 'same', [item('a', 't')]);
    queueStore.writeStoredQueue(storage, 'chat', 'same', [item('b', 'c')]);
    expect(queueStore.readStoredQueue(storage, 'task', 'same').map((x: any) => x.id)).toEqual(['a']);
    expect(queueStore.readStoredQueue(storage, 'chat', 'same').map((x: any) => x.id)).toEqual(['b']);
    queueStore.clearStoredQueue(storage, 'task', 'same');
    expect(queueStore.readStoredQueue(storage, 'task', 'same')).toEqual([]);
    expect(queueStore.readStoredQueue(storage, 'chat', 'same').map((x: any) => x.id)).toEqual(['b']);
  });
});

describe('读写往返：序列化 / 还原', () => {
  test('serializeQueue 注入回调编码附件，失败附件跳过并保留消息项', async () => {
    const image = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    const note = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const broken = new File(['x'], 'bad.bin', { type: 'application/octet-stream' });
    const stored = await queueStore.serializeQueue(
      [{ id: 'q1', text: '看图', attachments: [image, note, broken], createdAt: 123 }],
      async (file: File) => {
        if (file.name === 'shot.png') return { kind: 'image', name: file.name, dataUrl: IMAGE_DATA_URL };
        if (file.name === 'note.txt') return { kind: 'text', name: file.name, text: await file.text() };
        throw new Error('read failed');
      },
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].attachments).toEqual([
      { kind: 'image', name: 'shot.png', dataUrl: IMAGE_DATA_URL },
      { kind: 'text', name: 'note.txt', text: 'hello' },
    ]);
  });

  test('write → read → deserialize 还原 File 的 type / name / text()', async () => {
    const storage = memoryStorage();
    expect(
      queueStore.writeStoredQueue(storage, 'task', 't1', [
        item('q1', '一张图', [
          { kind: 'image', name: 'shot.png', dataUrl: IMAGE_DATA_URL },
          { kind: 'text', name: 'note.txt', text: '长文本内容' },
        ]),
        item('q2', '只有文字'),
      ]),
    ).toBe(true);
    expect(queueStore.readStoredQueue(storage, 'task', 't1').map((x: any) => x.id)).toEqual(['q1', 'q2']);
    const restored = queueStore.deserializeQueue(queueStore.readStoredQueue(storage, 'task', 't1'));
    expect(restored).toHaveLength(2);
    const [img, txt] = restored[0].attachments;
    expect(img).toBeInstanceOf(File);
    expect(img.name).toBe('shot.png');
    expect(img.type).toBe('image/png');
    expect(img.size).toBeGreaterThan(0);
    expect(txt.name).toBe('note.txt');
    expect(txt.type).toBe('text/plain');
    await expect(txt.text()).resolves.toBe('长文本内容');
    expect(restored[1].attachments).toEqual([]);
  });

  test('deserializeQueue 过滤非法记录与非法附件，不抛错', () => {
    expect(queueStore.deserializeQueue([])).toEqual([]);
    const restored = queueStore.deserializeQueue([
      { id: '', text: 'x', createdAt: 1, attachments: [] },
      { id: 'ok', text: '保留', createdAt: 1, attachments: [{ kind: 'image', name: 'bad', dataUrl: 'not-a-url' }] },
    ]);
    expect(restored.map((x: any) => x.id)).toEqual(['ok']);
    expect(restored[0].attachments).toEqual([]);
  });
});

describe('损坏数据降级', () => {
  test('损坏 JSON / 非对象 / 版本不符 / items 非数组 → 空队列', () => {
    const storage = memoryStorage();
    const key = queueStore.queueStorageKey('chat', 's1');
    for (const raw of ['{broken', 'null', '[]', '123', '{"v":2,"items":[]}', '{"v":1,"items":"nope"}', '']) {
      storage.map.set(key, raw);
      expect(queueStore.readStoredQueue(storage, 'chat', 's1')).toEqual([]);
    }
  });

  test('逐项与逐附件过滤非法字段并去重', () => {
    const storage = memoryStorage();
    storage.map.set(
      queueStore.queueStorageKey('task', 't1'),
      JSON.stringify({
        v: 1,
        items: [
          null,
          'x',
          { id: 1, text: 'x', createdAt: 1, attachments: [] },
          { id: 'no-text', createdAt: 1, attachments: [] },
          { id: 'bad-time', text: 'x', createdAt: 'now', attachments: [] },
          { id: 'empty', text: '', createdAt: 1, attachments: [] },
          {
            id: 'good',
            text: '保留',
            createdAt: 5,
            attachments: [
              { kind: 'image', name: 'bad', dataUrl: 'javascript:alert(1)' },
              { kind: 'text', name: 'too-big', text: 'x'.repeat(queueStore.MAX_ATTACHMENT_CHARS + 1) },
              { kind: 'unknown', name: 'u', text: 'x' },
              { kind: 'text', name: 'ok.txt', text: 'ok' },
            ],
          },
          { id: 'good', text: '重复', createdAt: 6, attachments: [] },
        ],
      }),
    );
    const items = queueStore.readStoredQueue(storage, 'task', 't1');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('good');
    expect(items[0].attachments).toEqual([{ kind: 'text', name: 'ok.txt', text: 'ok' }]);
  });
});

describe('上限处理', () => {
  test('超过 MAX_QUEUE_ITEMS 保留队首、从队尾丢弃', () => {
    const storage = memoryStorage();
    const many = Array.from({ length: queueStore.MAX_QUEUE_ITEMS + 5 }, (_, i) => item(`q${i}`, `msg ${i}`));
    expect(queueStore.writeStoredQueue(storage, 'task', 't1', many)).toBe(true);
    const items = queueStore.readStoredQueue(storage, 'task', 't1');
    expect(items).toHaveLength(queueStore.MAX_QUEUE_ITEMS);
    expect(items[0].id).toBe('q0');
    expect(items[queueStore.MAX_QUEUE_ITEMS - 1].id).toBe(`q${queueStore.MAX_QUEUE_ITEMS - 1}`);
  });

  test('单附件超限被跳过，消息项保留', () => {
    const storage = memoryStorage();
    expect(
      queueStore.writeStoredQueue(storage, 'task', 't1', [
        item('q1', '大附件', [
          { kind: 'text', name: 'huge.txt', text: 'x'.repeat(queueStore.MAX_ATTACHMENT_CHARS + 1) },
          { kind: 'text', name: 'small.txt', text: 'ok' },
        ]),
      ]),
    ).toBe(true);
    const items = queueStore.readStoredQueue(storage, 'task', 't1');
    expect(items).toHaveLength(1);
    expect(items[0].attachments.map((a: any) => a.name)).toEqual(['small.txt']);
  });

  test('总长度超限从队尾丢弃直至不超限；全部超限时清除', () => {
    const storage = memoryStorage();
    const chunk = 'y'.repeat(Math.floor(queueStore.MAX_TOTAL_CHARS / 2));
    expect(
      queueStore.writeStoredQueue(storage, 'task', 't1', [
        item('q1', chunk),
        item('q2', chunk),
        item('q3', chunk),
      ]),
    ).toBe(true);
    const key = queueStore.queueStorageKey('task', 't1');
    expect((storage.map.get(key) as string).length).toBeLessThanOrEqual(queueStore.MAX_TOTAL_CHARS);
    expect(queueStore.readStoredQueue(storage, 'task', 't1').map((x: any) => x.id)).toEqual(['q1']);

    const huge = 'z'.repeat(queueStore.MAX_TOTAL_CHARS + 10);
    expect(queueStore.writeStoredQueue(storage, 'task', 't1', [item('q1', huge)])).toBe(true);
    expect(queueStore.readStoredQueue(storage, 'task', 't1')).toEqual([]);
    expect(storage.map.has(key)).toBe(false);
  });
});

describe('容错与清除', () => {
  test('setItem 抛 QuotaExceededError 返回 false 不抛错', () => {
    const storage = memoryStorage(true);
    expect(queueStore.writeStoredQueue(storage, 'task', 't1', [item('q1', 'x')])).toBe(false);
  });

  test('storage 为 null / 空 id / 方法抛错时静默降级', () => {
    expect(queueStore.readStoredQueue(null, 'task', 't1')).toEqual([]);
    expect(queueStore.readStoredQueue(undefined, 'task', 't1')).toEqual([]);
    expect(queueStore.writeStoredQueue(null, 'task', 't1', [item('q', 'x')])).toBe(false);
    expect(() => queueStore.clearStoredQueue(null, 'task', 't1')).not.toThrow();
    const storage = memoryStorage();
    expect(queueStore.writeStoredQueue(storage, 'task', '', [item('q', 'x')])).toBe(false);
    expect(queueStore.readStoredQueue(storage, 'task', '')).toEqual([]);
    expect(storage.map.size).toBe(0);
    const throwing: StorageLike = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
      removeItem() {
        throw new Error('denied');
      },
    };
    expect(queueStore.readStoredQueue(throwing, 'chat', 's1')).toEqual([]);
    expect(queueStore.writeStoredQueue(throwing, 'chat', 's1', [item('q', 'x')])).toBe(false);
    expect(() => queueStore.clearStoredQueue(throwing, 'chat', 's1')).not.toThrow();
  });

  test('clearStoredQueue 后读取为空', () => {
    const storage = memoryStorage();
    queueStore.writeStoredQueue(storage, 'chat', 's1', [item('q1', 'x')]);
    expect(queueStore.readStoredQueue(storage, 'chat', 's1')).toHaveLength(1);
    queueStore.clearStoredQueue(storage, 'chat', 's1');
    expect(queueStore.readStoredQueue(storage, 'chat', 's1')).toEqual([]);
  });
});
