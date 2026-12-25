/**
 * 静态密钥保护：Provider API Key 落盘前用 AES-256-GCM 加密。
 *
 * 密文格式：enc:v1:<iv(base64)>:<authTag(base64)>:<ciphertext(base64)>
 * 主密钥来源优先级：
 *   1. 调用方显式传入的 masterKey（hex 或 base64 编码的 32 字节；Electron 由 safeStorage 解出）；
 *   2. 数据目录下的 .secret.key（首次自动生成，权限 0600，Windows 下尽力设置）。
 *
 * 容错：无法解密（密钥不匹配/密文损坏）时保留密文、返回空串并告警，不抛异常、不崩服务；
 * 历史明文（无 enc:v1: 前缀）按原样读取，由 Store 在启动时统一迁移为密文。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const ENCRYPTED_PREFIX = 'enc:v1:';
export const KEY_FILE_NAME = '.secret.key';
export const SECRET_ALGO = 'aes-256-gcm';
export const SECRET_WARN_PREFIX = '[starup:secrets]';
export type SecretKeySource = 'masterKey' | 'safeStorage' | 'keyfile';

export interface SecretKeyResolution {
  key: Buffer;
  source: SecretKeySource;
  warning?: string;
}

const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;

/** 解析 32 字节主密钥（hex 或 base64/base64url）；无效返回 null。 */
export function parseMasterKey(raw: string | Buffer | null | undefined): Buffer | null {
  if (raw === undefined || raw === null) return null;
  if (Buffer.isBuffer(raw)) return raw.length === 32 ? Buffer.from(raw) : null;
  const text = String(raw).trim();
  if (!text) return null;
  if (KEY_HEX_RE.test(text)) return Buffer.from(text, 'hex');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  try {
    const buf = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}

function bestEffort0600(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 或受限文件系统上忽略：至少已用 mode: 0o600 创建 */
  }
}

/** 读取密钥文件；不存在或内容无效返回 null。 */
export function readKeyFile(dataDir: string): Buffer | null {
  const file = path.join(dataDir, KEY_FILE_NAME);
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8').trim();
    return parseMasterKey(text);
  } catch {
    return null;
  }
}

/** 读取数据目录密钥文件；不存在则生成随机 32 字节并写入（0600）。内容损坏时备份旧文件后重新生成。 */
export function ensureKeyFile(dataDir: string): Buffer {
  const file = path.join(dataDir, KEY_FILE_NAME);
  const existing = readKeyFile(dataDir);
  if (existing) {
    bestEffort0600(file);
    return existing;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(file)) {
    // 存在但无法解析：保留原文件供排查，再生成新密钥（旧密文将无法解密，由调用方容错）。
    try {
      fs.renameSync(file, `${file}.invalid-${Date.now()}`);
      console.warn(`${SECRET_WARN_PREFIX} 密钥文件内容无效，已备份原文件并重新生成`);
    } catch {
      /* ignore */
    }
  }
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e: any) {
    if (e?.code === 'EEXIST') {
      const raced = readKeyFile(dataDir);
      if (raced) return raced;
    }
    throw e;
  }
  bestEffort0600(file);
  return key;
}

/** 解析最终生效的主密钥（不创建 SecretBox，便于测试）。 */
export function resolveSecretKey(dataDir: string, opts: SecretBoxOptions = {}): SecretKeyResolution {
  let key: Buffer | null = null;
  let source: SecretKeySource = 'keyfile';
  let warning: string | undefined;
  const provided = opts.masterKey;
  if (provided !== undefined && provided !== null && provided !== '') {
    key = parseMasterKey(provided);
    if (key) source = opts.masterKeySource === 'safeStorage' ? 'safeStorage' : 'masterKey';
    else warning = '传入的 masterKey 无效（需 32 字节 hex/base64），已回退到数据目录密钥文件';
  }
  if (!key) {
    key = ensureKeyFile(dataDir);
    source = 'keyfile';
  }
  if (warning) console.warn(`${SECRET_WARN_PREFIX} ${warning}`);
  return { key, source, warning };
}

export interface SecretBoxOptions {
  /** 32 字节主密钥（hex/base64），优先级高于数据目录密钥文件。 */
  masterKey?: string | Buffer;
  /** 主密钥来源标记：Electron safeStorage 解出的密钥传 'safeStorage'，其余默认 'masterKey'。 */
  masterKeySource?: 'masterKey' | 'safeStorage';
}

/** AES-256-GCM 加解密器。 */
export class SecretBox {
  private readonly key: Buffer;
  readonly keySource: SecretKeySource;
  readonly keyWarning?: string;
  private readonly warned = new Set<string>();

  constructor(key: Buffer, keySource: SecretKeySource = 'keyfile', keyWarning?: string) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('SecretBox 需要 32 字节密钥');
    this.key = Buffer.from(key);
    this.keySource = keySource;
    this.keyWarning = keyWarning;
  }

  static isEncrypted(value: unknown): boolean {
    return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
  }

  isEncrypted(value: unknown): boolean {
    return SecretBox.isEncrypted(value);
  }

  /** 加密明文；空值返回空串；已是 enc:v1: 密文则原样返回（不二次加密）。 */
  encrypt(plain: string | null | undefined): string {
    if (plain === undefined || plain === null) return '';
    const text = String(plain);
    if (!text) return '';
    if (SecretBox.isEncrypted(text)) return text;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENCRYPTED_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
  }

  /**
   * 解密；无前缀视为历史明文原样返回；解密失败返回空串并告警（密文本身保持不变）。
   */
  decrypt(stored: string | null | undefined, context = ''): string {
    if (stored === undefined || stored === null) return '';
    const text = String(stored);
    if (!SecretBox.isEncrypted(text)) return text;
    try {
      const parts = text.slice(ENCRYPTED_PREFIX.length).split(':');
      if (parts.length !== 3) throw new Error('密文格式不正确');
      const iv = Buffer.from(parts[0], 'base64');
      const tag = Buffer.from(parts[1], 'base64');
      const ct = Buffer.from(parts[2], 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error('密文参数长度不正确');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch (e: any) {
      const msg = `无法解密已保存的密文（密钥不匹配或数据损坏），已保留密文：${e?.message || e}${context ? `（${context}）` : ''}`;
      if (!this.warned.has(msg) && this.warned.size < 50) {
        this.warned.add(msg);
        console.warn(`${SECRET_WARN_PREFIX} ${msg}`);
      }
      return '';
    }
  }
}

/** 按优先级解析密钥并构造 SecretBox。 */
export function createSecretBox(dataDir: string, opts: SecretBoxOptions = {}): SecretBox {
  const resolved = resolveSecretKey(dataDir, opts);
  return new SecretBox(resolved.key, resolved.source, resolved.warning);
}
