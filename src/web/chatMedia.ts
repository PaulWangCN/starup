import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestError, NotFoundError, StoredAttachment, UiAttachment } from './types';
import type { WebStore } from './store';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_TEXT_ATTACHMENT_BYTES } from '../shared/pastedText';

/** 单张图片字节上限（与前端的即时校验一致）。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const DATA_URL_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_TEXT_ATTACHMENT_NAME = '粘贴文本.txt';

export interface ImageUploadInput {
  dataUrl?: unknown;
  name?: unknown;
}

export interface TextUploadInput {
  text?: unknown;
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

/** 文本附件名：无扩展名（或以点结尾）补 `.txt`；已有扩展名（如 `.md`）保留原样。 */
function textAttachmentName(baseName: string): string {
  const ext = path.extname(baseName);
  if (ext.length > 1) return baseName;
  const stem = baseName.replace(/\.+$/, '').trim() || '粘贴文本';
  return `${stem}.txt`;
}

/** 会话附件目录名：会话 id 的哈希（分叉复制附件时，store 需要按同一规则构造新会话的相对文件名）。 */
export function sessionDirName(sessionId: string): string {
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
    kind: row.kind === 'text' ? 'text' : 'image',
    mime: row.mime,
    name: row.name,
    size: row.size,
    createdAt: row.createdAt,
  };
}

/**
 * 对话附件（image 图片 / text 文本文件）的磁盘读写与校验。
 * 数据库只存元数据与相对文件名，不保存 base64；模型调用前才从磁盘读成 data URL 或文本。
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

  /** 解析并校验图片上传（data URL）：返回原始字节、按魔数嗅探的类型与规范化文件名。 */
  private normalizeImageUpload(input: ImageUploadInput): { buf: Buffer; kind: ImageKind; name: string } {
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
    const baseName = sanitizeName(input.name, `image.${kind.ext}`);
    const name = path.extname(baseName) ? baseName : `${baseName}.${kind.ext}`;
    return { buf, kind, name };
  }

  /** 解析并校验文本附件上传：返回 UTF-8 字节与规范化文件名。 */
  private normalizeTextUpload(input: TextUploadInput): { buf: Buffer; name: string } {
    const raw = input?.text;
    if (typeof raw !== 'string') throw new BadRequestError('缺少文本内容（text 必须为字符串）');
    if (!raw.trim()) throw new BadRequestError('文本内容不能为空');
    if (raw.includes('\u0000')) throw new BadRequestError('文本内容包含非法字符（NUL）');
    const buf = Buffer.from(raw, 'utf8');
    if (buf.byteLength > MAX_TEXT_ATTACHMENT_BYTES) {
      throw new BadRequestError(`文本附件过大：单个文本文件最多 ${MAX_TEXT_ATTACHMENT_BYTES / 1024}KB`);
    }
    const name = textAttachmentName(sanitizeName(input.name, DEFAULT_TEXT_ATTACHMENT_NAME));
    return { buf, name };
  }

  /** 在会话附件目录内写入一个附件文件（sessionId 经哈希映射为目录名），返回相对文件名。 */
  private writeAttachmentFile(sessionId: string, fileName: string, buf: Buffer): string {
    const dirName = sessionDirName(sessionId);
    const dir = path.resolve(this.root, dirName);
    if (!dir.startsWith(this.root + path.sep)) throw new BadRequestError('非法的会话附件目录');
    const relName = `${dirName}/${fileName}`;
    const absPath = path.resolve(this.root, relName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(absPath, buf, { flag: 'wx' });
    return relName;
  }

  /** 解析并保存一张图片（data URL）。返回给前端的元数据不含磁盘路径。 */
  saveImage(sessionId: string, input: ImageUploadInput): UiAttachment {
    if (!this.store.getSessionRow(sessionId)) throw new NotFoundError('会话不存在');
    const { buf, kind, name } = this.normalizeImageUpload(input);
    // 以魔数判定为准，不信任扩展名/客户端 MIME，存储文件名也来自随机 UUID。
    const id = randomUUID();
    const relName = this.writeAttachmentFile(sessionId, `${id}.${kind.ext}`, buf);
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

  /** 保存一段文本为文本文件附件（UTF-8 落盘）。返回给前端的元数据不含磁盘路径。 */
  saveText(sessionId: string, input: TextUploadInput): UiAttachment {
    if (!this.store.getSessionRow(sessionId)) throw new NotFoundError('会话不存在');
    const { buf, name } = this.normalizeTextUpload(input);
    const id = randomUUID();
    const relName = this.writeAttachmentFile(sessionId, `${id}.txt`, buf);
    try {
      return toUiAttachment(
        this.store.insertAttachment({
          id,
          sessionId,
          messageId: null,
          kind: 'text',
          mime: 'text/plain',
          name,
          size: buf.byteLength,
          fileName: relName,
          createdAt: this.now(),
        })
      );
    } catch (err) {
      this.safeUnlink(relName);
      throw err;
    }
  }

  // ------------------------------------------------------------------ 草稿附件（输入框里尚未发送的附件）

  private assertDraftAttachmentRoom(sessionId: string): void {
    if (this.store.listDraftAttachments(sessionId).length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new BadRequestError(`草稿附件最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个（图片或文本文件）`);
    }
  }

  private insertDraftAttachment(
    sessionId: string,
    kind: 'image' | 'text',
    mime: string,
    name: string,
    buf: Buffer,
    ext: string
  ): UiAttachment {
    const id = randomUUID();
    // 与消息附件共用会话附件目录，文件名加 draft- 前缀与消息附件区分；目录名经哈希避免路径注入。
    const relName = this.writeAttachmentFile(sessionId, `draft-${id}.${ext}`, buf);
    try {
      return toUiAttachment(
        this.store.insertDraftAttachment({
          id,
          sessionId,
          messageId: null,
          kind,
          mime,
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

  /** 保存一张草稿图片附件（与消息图片附件同一套校验：格式/大小/字节上限）。 */
  saveDraftImage(sessionId: string, input: ImageUploadInput): UiAttachment {
    if (!this.store.getSessionRow(sessionId)) throw new NotFoundError('会话不存在');
    this.assertDraftAttachmentRoom(sessionId);
    const { buf, kind, name } = this.normalizeImageUpload(input);
    return this.insertDraftAttachment(sessionId, 'image', kind.mime, name, buf, kind.ext);
  }

  /** 保存一个草稿文本附件（与消息文本附件同一套校验：非空、无 NUL、字节上限）。 */
  saveDraftText(sessionId: string, input: TextUploadInput): UiAttachment {
    if (!this.store.getSessionRow(sessionId)) throw new NotFoundError('会话不存在');
    this.assertDraftAttachmentRoom(sessionId);
    const { buf, name } = this.normalizeTextUpload(input);
    return this.insertDraftAttachment(sessionId, 'text', 'text/plain', name, buf, 'txt');
  }

  /** 列出会话的草稿附件元数据（按添加顺序）。 */
  listDraftAttachments(sessionId: string): UiAttachment[] {
    return this.store.listDraftAttachments(sessionId).map((r) => toUiAttachment(r));
  }

  /** 读取草稿附件记录与原始字节（供 GET /api/draft-attachments/:id）。 */
  readDraftAttachment(id: string): { attachment: StoredAttachment; buffer: Buffer } {
    const attachment = this.store.getDraftAttachment(id);
    if (!attachment) throw new NotFoundError('草稿附件不存在');
    const abs = this.resolveFile(attachment.fileName);
    if (!abs || !fs.existsSync(abs)) throw new NotFoundError('草稿附件文件已丢失');
    return { attachment, buffer: fs.readFileSync(abs) };
  }

  /** 删除单个草稿附件（校验归属会话）；不存在或不属于该会话返回 false。 */
  deleteDraftAttachment(sessionId: string, id: string): boolean {
    const row = this.store.getDraftAttachment(id);
    if (!row || row.sessionId !== sessionId) return false;
    this.store.deleteDraftAttachment(id);
    this.safeUnlink(row.fileName);
    return true;
  }

  /** 清空会话的全部草稿附件，返回删除数量。 */
  clearDraftAttachments(sessionId: string): number {
    const rows = this.store.deleteDraftAttachmentsBySession(sessionId);
    for (const row of rows) this.safeUnlink(row.fileName);
    return rows.length;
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

  /** 读取文本附件内容（UTF-8）；附件不存在、不是文本附件或磁盘文件丢失时返回 null。 */
  textForAttachment(id: string): string | null {
    const record = this.store.getAttachmentRecord(id);
    if (!record || record.kind !== 'text') return null;
    const abs = this.resolveFile(record.fileName);
    if (!abs || !fs.existsSync(abs)) return null;
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  }

  /** 查询附件类型；附件记录不存在时返回 null。 */
  kindForAttachment(id: string): 'image' | 'text' | null {
    const record = this.store.getAttachmentRecord(id);
    if (!record) return null;
    return record.kind === 'text' ? 'text' : 'image';
  }

  /** 校验一组附件可用于当前消息（归属会话、尚未绑定、数量上限；图片与文本附件共用上限）。 */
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
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new BadRequestError(`单条消息最多附带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件（图片或文本文件）`);
    }
    for (const id of ids) {
      const rec = this.store.getAttachmentRecord(id);
      if (!rec || rec.sessionId !== sessionId) throw new BadRequestError('附件不存在或不属于当前会话');
      if (rec.messageId) throw new BadRequestError('附件已经随其它消息发送，不能重复使用');
    }
    return ids;
  }
}
