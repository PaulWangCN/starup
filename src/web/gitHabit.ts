/**
 * 工作区 git 交付习惯：来源优先级 工作区设置（gitHabit 文本） > 工作区根 AGENTS.md / CLAUDE.md 的 git 相关小节 > none。
 *
 * 约定文本只做保守解析：否定优先（如「不要推送」→ 未授权）；条件/询问句（如「推送前先问我」）否决该动作；
 * 只有显式授权词出现在动作词之前才算授权（如「可以推送」「直接合并到基线」→ 授权）。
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
/**
 * 条件/询问/前置约束（非授权与否决位）：
 * 如「推送前先问我」「推送前请先运行测试」「合并前需要先 rebase」「动手前先问我」「执行前先征得我同意」。
 * 命中即视为该句不构成授权，且作为否决位；不含动作词的询问句（「先问我」「动手前先确认」）否决全部动作。
 */
const CONDITIONAL_RE = /((推送|合并|推|合入|并入|push|merge)\s*(?:之)?前|动手前|执行前|操作前|开始前|做完前|前先|前请|前需|前要|先问|问我|问一下我|询问|确认|同意|是否|如果|若|视情况|需要先|要先|先要|先运行|先跑|先测试|先执行|先做|先\s*rebase|征求|点头|批准|告知我|告诉我|等我|before\s+(push|merge|pushing|merging))/i;
/** 显式授权词（通用）：必须出现在动作词之前才算授权该动作（「不出现授权词只提到动作」不算授权）。 */
const AUTH_RE = /(可以|允许|可直接|直接|自动|务必|记得|然后|随后|必须|大胆|放心|一并|\b(ok|okay|allowed|yes|auto(?:matically)?|may|should|must)\b)/i;
/** 时间性授权词：只对「推送」授予（「合并后推送」表示合并已发生、允许随后推送，不代表授权执行合并）。 */
const AFTER_AUTH_RE = /(完成后|验收后|提交后|合并后)/;
/** 强制词：与推送同句出现时表示「约定要求推送」，交付闭环需要推送完成。 */
const REQUIRED_PUSH_RE = /(必须|务必|记得|一定要|要求|需要)/;

/** 授权词命中且出现在动作词之前（同一句内、顺序敏感）。 */
function authorizedBefore(clause: string, actionIndex: number, allowAfter: boolean): boolean {
  const g = AUTH_RE.exec(clause);
  if (g && g.index + g[0].length <= actionIndex) return true;
  if (allowAfter) {
    const af = AFTER_AUTH_RE.exec(clause);
    if (af && af.index + af[0].length <= actionIndex) return true;
  }
  return false;
}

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
 * - 条件/询问句否决：任一句对某动作附加条件或要求先询问（如「推送前先问我」「合并前需要先 rebase」）→ 该动作未授权，
 *   不能被另一句的显式授权覆盖（「可以推送，但推送前要先问我」→ 未授权）；
 * - 肯定：存在对某动作的肯定表述，且没有否定/条件句 → 授权；
 * - 空文本 → source='none'、text=''、均未授权。
 */
export function parseGitHabit(text: string, source: GitHabit['source']): GitHabit {
  const raw = String(text ?? '').trim().slice(0, MAX_GIT_HABIT_CHARS);
  if (!raw) return { source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false };
  let pushPos = false;
  let pushNeg = false;
  let pushBlocked = false;
  let pushRequired = false;
  let mergePos = false;
  let mergeNeg = false;
  let mergeBlocked = false;
  for (const clause of splitClauses(raw)) {
    const neg = NEGATIVE_RE.test(clause);
    // 条件/询问句（如「推送前先问我」）：不授权，而且作为否决位，不能被其他分句的授权覆盖。
    // 注意：不依赖 neg——「不过需要我点头」这类含虚词「不」的转折句也要作为否决位。
    const conditional = CONDITIONAL_RE.test(clause);
    const pushM = PUSH_RE.exec(clause);
    const mergeM = MERGE_RE.exec(clause);
    if (conditional && !pushM && !mergeM) {
      // 不含动作词的询问/条件句（如「动手前先问我」「先征得我同意」）：对全部动作设否决位。
      pushBlocked = true;
      mergeBlocked = true;
    }
    if (pushM) {
      if (neg) pushNeg = true;
      else if (conditional) pushBlocked = true;
      else if (authorizedBefore(clause, pushM.index, true)) {
        pushPos = true;
        if (REQUIRED_PUSH_RE.test(clause)) pushRequired = true;
      }
    }
    if (mergeM) {
      if (neg) mergeNeg = true;
      else if (conditional) mergeBlocked = true;
      else if (authorizedBefore(clause, mergeM.index, false)) mergePos = true;
    }
  }
  const allowsPush = pushPos && !pushNeg && !pushBlocked;
  return {
    source,
    text: raw,
    allowsMerge: mergePos && !mergeNeg && !mergeBlocked,
    allowsPush,
    requiresPush: allowsPush && pushRequired && !pushNeg && !pushBlocked,
  };
}

/** 约定文本互不干扰：解析出的是整段文本，但判定只看文本内容。 */
export function noneGitHabit(): GitHabit {
  return { source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false };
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
export function resolveGitHabitSync(
  store: WebStore,
  workspaceId: string | null | undefined,
  workspacePath: string | null | undefined
): GitHabit {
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

/** 异步兼容入口（同步实现本身不执行 IO 等待）；保留原导出供既有调用方使用。 */
export async function resolveGitHabit(
  store: WebStore,
  workspaceId: string | null | undefined,
  workspacePath: string | null | undefined
): Promise<GitHabit> {
  return resolveGitHabitSync(store, workspaceId, workspacePath);
}
