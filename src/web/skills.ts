import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import { WebStore } from './store';
import { BadRequestError, NotFoundError, Skill } from './types';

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

function scanSkillDirs(dataDir: string): Array<{ id: string; name: string; description: string; version?: string; path: string; content: string }> {
  const root = path.join(dataDir, 'skills');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ id: string; name: string; description: string; version?: string; path: string; content: string }> = [];
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const dir = path.join(root, ent.name);
    let st: fs.Stats;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const skillFile = path.join(dir, 'SKILL.md');
    const manifestFile = path.join(dir, 'manifest.yaml');
    const promptFile = path.join(dir, 'PROMPT.md');
    let name = ent.name;
    let description = '';
    let version: string | undefined;
    let content = '';
    let ok = false;
    if (fs.existsSync(skillFile)) {
      const raw = readTextSafe(skillFile);
      const { data, body } = parseFrontmatter(raw);
      name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : ent.name;
      description = stringifyDescription(data.description);
      if (data.version !== undefined && data.version !== null) version = String(data.version);
      content = raw.trim();
      if (!description) description = firstMeaningfulLine(body);
      ok = true;
    } else if (fs.existsSync(manifestFile)) {
      const raw = readTextSafe(manifestFile);
      const { data } = parseFrontmatter(raw);
      const parsed = data && Object.keys(data).length > 0 ? data : parseFrontmatter(`---\n${raw}\n---\n`).data;
      name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : ent.name;
      description = stringifyDescription(parsed.description);
      if (parsed.version !== undefined && parsed.version !== null) version = String(parsed.version);
      content = (fs.existsSync(promptFile) ? readTextSafe(promptFile) : raw).trim();
      if (!description) description = firstMeaningfulLine(content);
      ok = true;
    }
    if (!ok) continue;
    out.push({ id: ent.name, name, description, ...(version ? { version } : {}), path: dir, content });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return out;
}

export function listSkills(store: WebStore, dataDir: string = store.dataDir): Skill[] {
  const overrides = store.getSkillSettings();
  return scanSkillDirs(dataDir).map((s) => {
    const enabled = overrides.has(s.id) ? !!overrides.get(s.id) : true;
    return { ...s, enabled, effective: enabled };
  });
}

export function setSkillEnabled(store: WebStore, dataDir: string, skillId: string, enabled: boolean): Skill {
  const found = scanSkillDirs(dataDir).find((s) => s.id === skillId);
  if (!found) throw new NotFoundError('Skill 不存在');
  store.setSkillEnabled(skillId, enabled);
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
  store.deleteSkillOverride(skillId);
  const now = Date.now();
  for (const a of store.listAgentRows()) {
    if (!a.skillIds.includes(skillId)) continue;
    store.updateAgent({ ...a, skillIds: a.skillIds.filter((id) => id !== skillId), updatedAt: now });
  }
  return { ok: true, id: skillId, name: found.name };
}

/** 给 Agent 提示词/load_skill 工具用：仅返回“全局启用 ∩ agent 已分配”的 skills。 */
export function assignedEffectiveSkills(store: WebStore, cwd: string, allSkills: Skill[], agentSkillIds: string[]): Skill[] {
  const set = new Set(agentSkillIds);
  return allSkills.filter((s) => s.effective && set.has(s.id));
}

export function formatSkillDirectory(skills: Skill[]): string {
  if (skills.length === 0) return '（当前 Agent 没有被分配可用的 Skills）';
  return skills
    .map((s) => `- id: ${s.id} | 名称: ${s.name} | 说明: ${s.description || '（无描述）'}`)
    .join('\n');
}
