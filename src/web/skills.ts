import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import * as yaml from 'yaml';
import { WebStore } from './store';
import { BadRequestError, ConflictError, NotFoundError, Skill, SkillScope } from './types';

const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface ScannedSkill {
  id: string;
  name: string;
  description: string;
  version?: string;
  path: string;
  content: string;
  body: string;
  frontmatter: Record<string, any>;
}

interface SkillScanCacheEntry {
  signature: string;
  skills: ScannedSkill[];
}

/** 目录扫描结果缓存：指纹一致时跳过文件重读与 YAML 解析，外部手工改文件也能自动失效。 */
const scanCache = new Map<string, SkillScanCacheEntry>();
const SCAN_CACHE_LIMIT = 8;

function rememberScan(key: string, entry: SkillScanCacheEntry): void {
  scanCache.delete(key);
  scanCache.set(key, entry);
  while (scanCache.size > SCAN_CACHE_LIMIT) {
    const oldest = scanCache.keys().next().value;
    if (oldest === undefined) break;
    scanCache.delete(oldest);
  }
}

function invalidateScanCache(dataDir?: string): void {
  if (!dataDir) return;
  const resolved = path.resolve(dataDir);
  for (const key of [...scanCache.keys()]) {
    if (key === resolved) scanCache.delete(key);
  }
}

function fileFingerprint(file: string): string {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return '-';
  }
}

function readTextSafe(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function parseFrontmatter(raw: string): { data: Record<string, any>; body: string } {
  const text = raw.replace(/^\uFEFF/, '');
  const m = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!m) return { data: {}, body: text };
  let data: Record<string, any> = {};
  try {
    const parsed = yaml.parse(m[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, any>;
  } catch {
    data = {};
  }
  return { data, body: text.slice(m[0].length) };
}

function normalizeBody(text: string): string {
  return text.replace(/^\r?\n+/, '').replace(/\r\n/g, '\n').trim();
}

function firstMeaningfulLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('```')) continue;
    return t.replace(/^[-*>\d+.\s]+/, '').slice(0, 200);
  }
  return '';
}

function stringifyDescription(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.map((x) => String(x)).join(' ');
  return '';
}

function scanSkillDirs(dataDir: string): ScannedSkill[] {
  const cacheKey = path.resolve(dataDir);
  const root = path.join(cacheKey, 'skills');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    scanCache.delete(cacheKey);
    return [];
  }
  const dirs: Array<{ name: string; dir: string }> = [];
  const signatureParts: string[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const dir = path.join(root, ent.name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    dirs.push({ name: ent.name, dir });
    // SKILL.md 存在时扫描器只读它，无需再探测 manifest / PROMPT；只 stat 实际生效的文件，减少热路径系统调用。
    const skillFingerprint = fileFingerprint(path.join(dir, 'SKILL.md'));
    const effectiveFingerprint =
      skillFingerprint !== '-'
        ? `skill:${skillFingerprint}`
        : `manifest:${fileFingerprint(path.join(dir, 'manifest.yaml'))};prompt:${fileFingerprint(path.join(dir, 'PROMPT.md'))}`;
    signatureParts.push(`${ent.name}|${effectiveFingerprint}`);
  }
  const signature = signatureParts.join('\n');
  const cached = scanCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    rememberScan(cacheKey, cached);
    return cached.skills;
  }
  const out: ScannedSkill[] = [];
  for (const { name: dirName, dir } of dirs) {
    const skillFile = path.join(dir, 'SKILL.md');
    const manifestFile = path.join(dir, 'manifest.yaml');
    const promptFile = path.join(dir, 'PROMPT.md');
    let name = dirName;
    let description = '';
    let version: string | undefined;
    let content = '';
    let body = '';
    let frontmatter: Record<string, any> = {};
    let ok = false;
    if (fs.existsSync(skillFile)) {
      const raw = readTextSafe(skillFile);
      const parsed = parseFrontmatter(raw);
      const data = parsed.data;
      name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : dirName;
      description = stringifyDescription(data.description);
      if (data.version !== undefined && data.version !== null) version = String(data.version);
      content = raw.trim();
      body = normalizeBody(parsed.body);
      frontmatter = data;
      if (!description) description = firstMeaningfulLine(body);
      ok = true;
    } else if (fs.existsSync(manifestFile)) {
      const raw = readTextSafe(manifestFile);
      const { data } = parseFrontmatter(raw);
      const parsed = data && Object.keys(data).length > 0 ? data : parseFrontmatter(`---\n${raw}\n---\n`).data;
      name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : dirName;
      description = stringifyDescription(parsed.description);
      if (parsed.version !== undefined && parsed.version !== null) version = String(parsed.version);
      content = (fs.existsSync(promptFile) ? readTextSafe(promptFile) : raw).trim();
      body = content;
      frontmatter = parsed;
      if (!description) description = firstMeaningfulLine(content);
      ok = true;
    }
    if (!ok) continue;
    out.push({ id: dirName, name, description, ...(version ? { version } : {}), path: dir, content, body, frontmatter });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  rememberScan(cacheKey, { signature, skills: out });
  return out;
}

export function listSkills(store: WebStore, dataDir: string = store.dataDir): Skill[] {
  const overrides = store.getSkillSettings();
  const scopes = store.getSkillScopes();
  const usage = store.getSkillUsage();
  return scanSkillDirs(dataDir).map((s) => {
    const enabled = overrides.has(s.id) ? !!overrides.get(s.id) : true;
    const scope: SkillScope = scopes.get(s.id) ?? 'normal';
    const used = usage.get(s.id);
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      ...(s.version ? { version: s.version } : {}),
      path: s.path,
      content: s.content,
      body: s.body,
      scope,
      enabled,
      effective: enabled,
      callCount: used?.callCount ?? 0,
      lastUsedAt: used?.lastUsedAt ?? null,
    };
  });
}

export function setSkillEnabled(store: WebStore, dataDir: string, skillId: string, enabled: boolean): Skill {
  const found = scanSkillDirs(dataDir).find((s) => s.id === skillId);
  if (!found) throw new NotFoundError('Skill 不存在');
  store.setSkillEnabled(skillId, enabled);
  return listSkills(store, dataDir).find((s) => s.id === skillId) as Skill;
}

function requireString(v: unknown, label: string): string {
  if (typeof v !== 'string') throw new BadRequestError(`${label}必须是字符串`);
  return v;
}

function validateName(v: unknown): string {
  const name = requireString(v, 'Skill 名称').trim();
  if (!name) throw new BadRequestError('请填写 Skill 名称');
  if (name.length > 120) throw new BadRequestError('Skill 名称最多 120 个字符');
  if (/[\r\n]/.test(name)) throw new BadRequestError('Skill 名称不能包含换行');
  return name;
}

function validateDescription(v: unknown): string {
  const description = requireString(v, 'Skill 描述').trim();
  if (!description) throw new BadRequestError('请填写 Skill 描述');
  if (description.length > 2000) throw new BadRequestError('Skill 描述最多 2000 个字符');
  return description;
}

function validateVersion(v: unknown): string {
  if (v === undefined || v === null) return '';
  const version = requireString(v, '版本').trim();
  if (version.length > 30) throw new BadRequestError('版本最多 30 个字符');
  if (/[\r\n]/.test(version)) throw new BadRequestError('版本不能包含换行');
  return version;
}

function validateBody(v: unknown): string {
  const body = requireString(v, 'Skill 正文').replace(/\r\n/g, '\n').trim();
  if (!body) throw new BadRequestError('请填写 Skill 正文');
  if (body.length > 200000) throw new BadRequestError('Skill 正文最多 200000 个字符');
  return body;
}

function validateScope(v: unknown, fallback: SkillScope): SkillScope {
  if (v === undefined || v === null) return fallback;
  if (v !== 'public' && v !== 'normal') throw new BadRequestError('Skill 分类只能是 public（公共）或 normal（私有）');
  return v;
}

function serializeSkill(frontmatter: Record<string, any>, body: string): string {
  const front = yaml.stringify(frontmatter).trimEnd();
  return `---\n${front}\n---\n\n${body}\n`;
}

/** 新建 Skill：在受管 dataDir/skills/<id>/ 下写入 SKILL.md，并默认全局启用。 */
export function createSkill(store: WebStore, dataDir: string, input: any): Skill {
  const rawId = typeof input?.id === 'string' ? input.id.trim() : '';
  if (!rawId) throw new BadRequestError('请填写 Skill ID');
  if (!SKILL_ID_RE.test(rawId)) {
    throw new BadRequestError('Skill ID 仅支持小写字母、数字、连字符（-）和下划线（_），需以字母或数字开头，最长 64 个字符');
  }
  const id = rawId;
  const name = validateName(input?.name);
  const description = validateDescription(input?.description);
  const version = validateVersion(input?.version);
  const body = validateBody(input?.body);
  const scope = validateScope(input?.scope, 'normal');

  const root = path.resolve(dataDir, 'skills');
  const target = path.join(root, id);
  if (fs.existsSync(target)) throw new ConflictError(`Skill ID 已存在：${id}`);
  fs.mkdirSync(root, { recursive: true });
  try {
    fs.mkdirSync(target);
  } catch (err: any) {
    if (err && err.code === 'EEXIST') throw new ConflictError(`Skill ID 已存在：${id}`);
    throw err;
  }
  try {
    const frontmatter: Record<string, any> = { name, description, ...(version ? { version } : {}) };
    fs.writeFileSync(path.join(target, 'SKILL.md'), serializeSkill(frontmatter, body), { encoding: 'utf8', flag: 'wx' });
    store.setSkillScope(id, scope);
    invalidateScanCache(dataDir);
  } catch (err) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
    try {
      store.deleteSkillOverride(id);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  return listSkills(store, dataDir).find((s) => s.id === id) as Skill;
}

/**
 * 手动编辑 Skill：元数据与正文一起写回 SKILL.md（保留旧 frontmatter 中未知字段）。
 * scope 可同时修改；私有 → 公共时摘掉 Agent 中的显式勾选引用（公共由全局开关动态下发）。
 */
export function updateSkill(store: WebStore, dataDir: string, skillId: string, input: any): Skill {
  const found = scanSkillDirs(dataDir).find((s) => s.id === skillId);
  if (!found) throw new NotFoundError('Skill 不存在');
  const current = listSkills(store, dataDir).find((s) => s.id === skillId) as Skill;
  const name = input?.name !== undefined ? validateName(input.name) : current.name;
  const description = input?.description !== undefined ? validateDescription(input.description) : current.description;
  const version = input?.version !== undefined ? validateVersion(input.version) : current.version || '';
  const body = input?.body !== undefined ? validateBody(input.body) : validateBody(current.body);
  const scope = validateScope(input?.scope, current.scope);

  const extra: Record<string, any> = { ...found.frontmatter };
  delete extra.name;
  delete extra.description;
  delete extra.version;
  const frontmatter: Record<string, any> = {
    name,
    description,
    ...(version ? { version } : {}),
    ...extra,
  };
  const target = path.join(found.path, 'SKILL.md');
  const tmp = path.join(found.path, `.SKILL.md.${uuid()}.tmp`);
  try {
    fs.writeFileSync(tmp, serializeSkill(frontmatter, body), 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  invalidateScanCache(dataDir);
  store.setSkillScope(skillId, scope);
  if (scope === 'public') {
    const now = Date.now();
    for (const a of store.listAgentRows()) {
      if (!a.skillIds.includes(skillId)) continue;
      store.updateAgent({ ...a, skillIds: a.skillIds.filter((id) => id !== skillId), updatedAt: now });
    }
  }
  return listSkills(store, dataDir).find((s) => s.id === skillId) as Skill;
}

/**
 * 永久删除一个 Skill：移除磁盘上的 Skill 目录，并清理启停覆盖层与 Agent 分配引用。
 * 只允许删除受管 skills/ 目录下、且能被扫描为 Skill 的一级目录，避免越界删除。
 */
export function deleteSkill(
  store: WebStore,
  dataDir: string,
  skillId: string
): { ok: true; id: string; name: string } {
  const root = path.resolve(dataDir, 'skills');
  const found = scanSkillDirs(dataDir).find((s) => s.id === skillId);
  if (!found) throw new NotFoundError('Skill 不存在');
  const target = path.resolve(found.path);
  if (path.dirname(target) !== root || path.basename(target) !== found.id) {
    throw new BadRequestError('拒绝删除：Skill 路径不在受管目录内');
  }
  fs.rmSync(target, { recursive: true, force: false, maxRetries: 3, retryDelay: 100 });
  invalidateScanCache(dataDir);
  store.deleteSkillOverride(skillId);
  store.deleteSkillUsage(skillId);
  const now = Date.now();
  for (const a of store.listAgentRows()) {
    if (!a.skillIds.includes(skillId)) continue;
    store.updateAgent({ ...a, skillIds: a.skillIds.filter((id) => id !== skillId), updatedAt: now });
  }
  return { ok: true, id: skillId, name: found.name };
}

/** 给 Agent 提示词/load_skill 工具用：全局启用的公共 Skills ∪（全局启用 ∩ Agent 已勾选的私有 Skills）。 */
export function assignedEffectiveSkills(store: WebStore, cwd: string, allSkills: Skill[], agentSkillIds: string[]): Skill[] {
  const set = new Set(agentSkillIds);
  return allSkills.filter((s) => s.effective && (s.scope === 'public' || set.has(s.id)));
}

export function formatSkillDirectory(skills: Skill[]): string {
  if (skills.length === 0) return '（当前 Agent 没有可用的 Skills）';
  return skills
    .map((s) => `- id: ${s.id} | 名称: ${s.name} | 说明: ${s.description || '（无描述）'}`)
    .join('\n');
}
