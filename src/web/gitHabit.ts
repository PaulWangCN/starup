/**
 * 工作区 git 交付习惯：来源优先级 工作区设置（gitHabit 文本） > 工作区根 AGENTS.md / CLAUDE.md 的 git 相关小节 > none。
 *
 * 约定文本只做保守解析：否定优先（如「不要推送」→ 未授权），肯定才算授权（如「可以推送」「推送 origin」→ 授权）。
 * 未约定时 allowsMerge / allowsPush 均为 false，由调用方回退为询问用户。
 */
import * as fs from 'fs';
import * as path from 'path';
import type { WebStore } from './store';
import type { GitHabit } from './types';
import { MAX_GIT_HABIT_CHARS } from './workspaces';

/** 否定词（中英文）；命中即判为未授权（否定优先）。 */
const NEGATIVE_RE = /(不要|不得|禁止|不能|不可|不允许|无需|不用|无须|别|勿|不自动|不\s*自动|不|\bno\b|\bdon't\b|\bdo\s+not\b|\bnever\b|\bmust\s+not\b|\bavoid\b|\bforbid(?:den)?\b)/i;
const PUSH_RE = /(推送|推到|推至|推送到|推送到\s*origin|\bpush(?:ed|es|ing)?\b)/i;
const MERGE_RE = /(合并|合入|并入|\bmerge(?:d|es|ing)?\b)/i;

/** 按句读（中英文标点与换行）拆分约定文本为短句，逐句判断，避免跨句误判。 */
function splitClauses(text: string): string[] {
  return String(text ?? '')
    .split(/[。；;！!？?\n\r，,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 解析 git 习惯文本。
 * - 否定优先：任一句对某动作出现否定表述 → 该动作未授权；
 * - 肯定：存在对某动作的肯定表述且没有否定表述 → 授权；
 * - 空文本 → source='none'、text=''、均未授权。
 */
export function parseGitHabit(text: string, source: GitHabit['source']): GitHabit {
  const raw = String(text ?? '').trim().slice(0, MAX_GIT_HABIT_CHARS);
  if (!raw) return { source: 'none', text: '', allowsMerge: false, allowsPush: false };
  let pushPos = false;
  let pushNeg = false;
  let mergePos = false;
  let mergeNeg = false;
  for (const clause of splitClauses(raw)) {
    if (PUSH_RE.test(clause)) {
      if (NEGATIVE_RE.test(clause)) pushNeg = true;
      else pushPos = true;
    }
    if (MERGE_RE.test(clause)) {
      if (NEGATIVE_RE.test(clause)) mergeNeg = true;
      else mergePos = true;
    }
  }
  return {
    source,
    text: raw,
    allowsMerge: mergePos && !mergeNeg,
    allowsPush: pushPos && !pushNeg,
  };
}

/** 约定文本互不干扰：解析出的是整段文本，但判定只看文本内容。 */
export function noneGitHabit(): GitHabit {
  return { source: 'none', text: '', allowsMerge: false, allowsPush: false };
}

const GIT_SECTION_HEADING_RE = /(git|提交|合并|推送|交付|分支|commit|push|merge)/i;

/**
 * 从 markdown 文本中抽取标题命中 git 相关关键词的小节（含其正文与更深层子节）。
 * 未命中任何小节时返回空字符串。
 */
export function extractGitHabitSections(markdown: string): string {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const picked: string[] = [];
  let collecting = false;
  let collectLevel = 0;
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      const level = m[1].length;
      const heading = m[2].trim();
      if (collecting && level <= collectLevel) {
        collecting = false;
      }
      if (!collecting && GIT_SECTION_HEADING_RE.test(heading)) {
        collecting = true;
        collectLevel = level;
      }
    }
    if (collecting) picked.push(line);
  }
  return picked.join('\n').trim().slice(0, MAX_GIT_HABIT_CHARS);
}

function readWorkspaceHabitDoc(workspacePath: string | null | undefined): string {
  const root = String(workspacePath ?? '').trim();
  if (!root) return '';
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(root, name);
    try {
      if (!fs.statSync(file).isFile()) continue;
      const content = fs.readFileSync(file, 'utf8');
      return extractGitHabitSections(content);
    } catch {
      /* 文件不存在或不可读，回退下一个候选 */
    }
  }
  return '';
}

/**
 * 解析工作区 git 习惯：工作区设置（非空）→ 根 AGENTS.md / CLAUDE.md 的 git 小节 → none。
 * 任何读取失败都降级为 none，不抛错。
 */
export async function resolveGitHabit(
  store: WebStore,
  workspaceId: string | null | undefined,
  workspacePath: string | null | undefined
): Promise<GitHabit> {
  let rootPath = String(workspacePath ?? '').trim();
  try {
    const id = String(workspaceId ?? '').trim();
    if (id && store) {
      const row = store.getWorkspaceRow(id);
      if (row) {
        if (!rootPath) rootPath = String(row.path ?? '').trim();
        const saved = String(row.gitHabit ?? '').trim();
        if (saved) return parseGitHabit(saved, 'workspace');
      }
    }
  } catch {
    /* 工作区读取失败按无设置处理 */
  }
  try {
    const section = readWorkspaceHabitDoc(rootPath);
    if (section) return parseGitHabit(section, 'agents_md');
  } catch {
    /* 读取约定文档失败按无约定处理 */
  }
  return noneGitHabit();
}
