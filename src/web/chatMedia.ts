import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestError, NotFoundError, StoredAttachment, UiAttachment } from './types';
import type { WebStore } from './store';

/** 单张图片与单条消息图片数量上限（与前端的即时校验一致）。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 6;
const MAX_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const DATA_URL_CACHE_BYTES = 32 * 1024 * 1024;

export interface ImageUploadInput {
  dataUrl?: unknown;
  name?: unknown;
}

type ImageKind = { mime: string; ext: string };

/** 只接受浏览器可直接安全内联显示的位图格式；SVG/HTML/未知二进制一律拒绝。 */
export function sniffImageMime(buf: Buffer): ImageKind | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function sanitizeName(raw: unknown, fallback: string): string {
  let name = typeof raw === 'string' ? raw : '';
  name = name.replace(/\\/g, '/');
  name = name.slice(name.lastIndexOf('/') + 1);
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) name = fallback;
  if (name.length > 120) {
    const ext = path.extname(name).slice(0, 12);
    name = name.slice(0, 120 - ext.length) + ext;
  }
  return name;
}

function sessionDirName(sessionId: string): string {
  // 用哈希当目录名，避免任何会话 id 字符影响磁盘路径；原 session_id 仍由数据库校验归属。
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

/** 删除某会话的附件目录；由 WebStore.deleteSession 调用（同步、容错）。 */
export function removeSessionAttachmentDir(dataDir: string, sessionId: string): void {
  try {
    const root = path.resolve(dataDir, 'chat-attachments');
    const dir = path.resolve(root, sessionDirName(sessionId));
    if (dir.startsWith(root + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 磁盘清理失败不影响会话删除 */
  }
}

function toUiAttachment(row: StoredAttachment): UiAttachment {
  return {
    id: row.id,
    kind: 'image',
    mime: row.mime,
    name: row.name,
    size: row.size,
    createdAt: row.createdAt,
  };
}

/**
 * 对话图片附件的磁盘读写与校验。
 * 数据库只存元数据与相对文件名，不保存 base64；模型调用前才从磁盘读成 data URL。
 */
export class ChatMediaService {
  private readonly root: string;
  private readonly dataUrlCache = new Map<string, string>();
  private cacheBytes = 0;

  constructor(private readonly store: WebStore, private readonly now = () => Date.now()) {
    this.root = path.resolve(store.dataDir, 'chat-attachments');
    this.cleanupOrphans();
  }

  private cleanupOrphans(): void {
    try {
      const cutoff = this.now() - MAX_ORPHAN_AGE_MS;
      for (const orphan of this.store.listUnboundAttachmentsBefore(cutoff)) {
        this.safeUnlink(orphan.fileName);
        this.store.deleteAttachmentRecord(orphan.id);
      }
    } catch {
      /* 启动清理失败不阻塞服务 */
    }
  }

  private safeUnlink(fileName: string): void {
    try {
      const resolved = path.resolve(this.root, fileName);
      if (resolved.startsWith(this.root + path.sep)) fs.rmSync(resolved, { force: true });
    } catch {
      /* ignore */
    }
  }

  /** 解析并保存一张图片（data URL）。返回给前端的元数据不含磁盘路径。 */
  saveImage(sessionId: string, input: ImageUploadInput): UiAttachment {
    if (!this.store.getSessionRow(sessionId)) throw new NotFoundError('会话不存在');
    const raw = typeof input?.dataUrl === 'string' ? input.dataUrl.trim() : '';
    if (!raw) throw new BadRequestError('缺少图片数据（dataUrl）');
    const match = /^data:([^;,]*);base64,([\s\S]+)$/i.exec(raw);
    if (!match) throw new BadRequestError('图片格式无效：仅支持 base64 data URL');
    const base64 = match[2].replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
      throw new BadRequestError('图片数据不是合法的 base64');
    }
    // 解码前先按体积上限拒绝，避免为超大负载分配内存（base64 膨胀约 4/3）。
    if (base64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) {
      throw new BadRequestError(`图片过大：单张最多 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    }
    let buf: Buffer;
    try {
      buf = Buffer.from(base64, 'base64');
    } catch {
      throw new BadRequestError('图片数据不是合法的 base64');
    }
    if (!buf.length) throw new BadRequestError('图片内容为空');
    if (buf.length > MAX_IMAGE_BYTES) throw new BadRequestError(`图片过大：单张最多 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    const kind = sniffImageMime(buf);
    if (!kind) throw new BadRequestError('不支持的图片格式：仅支持 PNG、JPEG、WebP、GIF 位图（不接受 SVG 等可执行内容）');
    const declared = (match[1] || '').toLowerCase().trim();
    if (declared && !declared.startsWith('image/') && declared !== 'application/octet-stream') {
      throw new BadRequestError('上传内容不是图片');
    }
    // 以魔数判定为准，不信任扩展名/客户端 MIME，存储文件名也来自随机 UUID。
    const id = randomUUID();
    const dirName = sessionDirName(sessionId);
    const dir = path.resolve(this.root, dirName);
    if (!dir.startsWith(this.root + path.sep)) throw new BadRequestError('非法的会话附件目录');
    const relName = `${dirName}/${id}.${kind.ext}`;
    const absPath = path.resolve(this.root, relName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(absPath, buf, { flag: 'wx' });
    const baseName = sanitizeName(input.name, `image.${kind.ext}`);
    const name = path.extname(baseName) ? baseName : `${baseName}.${kind.ext}`;
    try {
      return toUiAttachment(
        this.store.insertAttachment({
          id,
          sessionId,
          messageId: null,
          kind: 'image',
          mime: kind.mime,
          name,
          size: buf.length,
          fileName: relName,
          createdAt: this.now(),
        })
      );
    } catch (err) {
      this.safeUnlink(relName);
      throw err;
    }
  }

  /** 读取附件记录与原始字节（供 GET /api/chat/attachments/:id）。 */
  readAttachment(id: string): { attachment: StoredAttachment; buffer: Buffer } {
    const attachment = this.store.getAttachmentRecord(id);
    if (!attachment) throw new NotFoundError('附件不存在');
    const abs = this.resolveFile(attachment.fileName);
    if (!abs || !fs.existsSync(abs)) throw new NotFoundError('附件文件已丢失');
    return { attachment, buffer: fs.readFileSync(abs) };
  }

  private resolveFile(fileName: string): string | null {
    const abs = path.resolve(this.root, fileName);
    return abs.startsWith(this.root + path.sep) ? abs : null;
  }

  /** 同步读取并缓存 data URL；用于组装模型上下文，不写入消息表。 */
  dataUrlForAttachment(id: string): string | null {
    const hit = this.dataUrlCache.get(id);
    if (hit) {
      // 刷新 LRU 顺序
      this.dataUrlCache.delete(id);
      this.dataUrlCache.set(id, hit);
      return hit;
    }
    const record = this.store.getAttachmentRecord(id);
    if (!record) return null;
    const abs = this.resolveFile(record.fileName);
    if (!abs || !fs.existsSync(abs)) return null;
    try {
      const buf = fs.readFileSync(abs);
      const url = `data:${record.mime};base64,${buf.toString('base64')}`;
      if (url.length <= DATA_URL_CACHE_BYTES) {
        this.dataUrlCache.set(id, url);
        this.cacheBytes += url.length;
        while (this.cacheBytes > DATA_URL_CACHE_BYTES && this.dataUrlCache.size > 1) {
          const oldest = this.dataUrlCache.keys().next().value as string;
          const old = this.dataUrlCache.get(oldest) || '';
          this.dataUrlCache.delete(oldest);
          this.cacheBytes -= old.length;
        }
      }
      return url;
    } catch {
      return null;
    }
  }

  /** 校验一组附件可用于当前消息（归属会话、尚未绑定、数量上限）。 */
  validateForMessage(sessionId: string, attachmentIds: unknown): string[] {
    if (attachmentIds === undefined || attachmentIds === null) return [];
    if (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== 'string')) {
      throw new BadRequestError('attachmentIds 必须是字符串数组');
    }
    const ids = Array.from(new Set((attachmentIds as string[]).map((id) => id.trim()).filter(Boolean)));
    if (attachmentIds.length !== ids.length) {
      // 允许重复？重复 id 无意义；直接拒绝比静默截断更便于调用方排查。
      if (attachmentIds.length > ids.length) throw new BadRequestError('attachmentIds 不能包含重复或空 id');
    }
    if (ids.length > MAX_IMAGES_PER_MESSAGE) {
      throw new BadRequestError(`单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
    }
    for (const id of ids) {
      const rec = this.store.getAttachmentRecord(id);
      if (!rec || rec.sessionId !== sessionId) throw new BadRequestError('附件不存在或不属于当前会话');
      if (rec.messageId) throw new BadRequestError('附件已经随其它消息发送，不能重复使用');
    }
    return ids;
  }
}
