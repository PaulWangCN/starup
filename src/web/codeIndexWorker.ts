/**
 * 后台代码索引 worker：仅负责 CPU 密集的解析与 SQLite 写入，不接触 HTTP/会话。
 * 输入 workerData = CodeIndexJobPayload；输出一条可序列化的 { ok, status | error } 消息后退出。
 */
import { parentPort, workerData } from 'worker_threads';
import { CodeIndexService, type CodeIndexJobPayload } from './codeIndex';

const payload = workerData as CodeIndexJobPayload;

// 维护 API 已改为 async（释放查询线程/迁移索引文件为异步窗口）：用 async IIFE 等待完成后再回传结果。
// 保持线程存活直到流程结束（纯同步体结束前若无活动句柄，worker 可能提前退出）；结束时清除。
const keepAlive = setInterval(() => undefined, 60_000);
void (async () => {
  try {
    if (!payload || (payload.mode !== 'rebuild' && payload.mode !== 'sync')) {
      throw new Error('后台索引任务参数无效');
    }
    const service = new CodeIndexService(payload.dataDir, payload.indexDir ? { indexDir: payload.indexDir } : undefined);
    try {
      const status =
        payload.mode === 'rebuild'
          ? await service.rebuild(payload.root, payload.info || {})
          : await service.sync(payload.root, { force: payload.force !== false });
      service.close();
      parentPort?.postMessage({
        ok: true,
        status: { ...status, syncing: false, jobError: null, jobStartedAt: null },
      });
    } catch (e) {
      try {
        service.close();
      } catch {
        // ignore
      }
      throw e;
    }
  } catch (e: any) {
    parentPort?.postMessage({
      ok: false,
      error: String(e?.message || e || '后台索引失败').slice(0, 400),
    });
  }
})().finally(() => clearInterval(keepAlive));
