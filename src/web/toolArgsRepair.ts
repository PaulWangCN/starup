/**
 * 工具参数容错修复（纯函数、无 IO）：主控调用 dispatch_worker / submit_verification / complete_task 等结构化工具时，
 * 模型偶发输出裸控制字符、尾逗号，或思考预算耗尽把 JSON 截断在半截。
 * 这里先做最小必要的清洗，再在「最外层对象被截断」时保留完整成员与
 * steps 里的完整元素、补齐括号闭合并丢弃不完整尾部；无法恢复时给出
 * 明确分类（截断 / 非法）与位置，供 Runner 回给模型或记录任务事件。
 */

export const PLAN_SUBMIT_ADVICE =
  '请精简计划后重发：summary ≤ 1500 字、每步 instruction ≤ 600 字、steps ≤ 8；或减少 systemPrompt';

export type ToolArgsRepairResult =
  | { ok: true; value: unknown; repaired: boolean; notes: string[]; partial?: boolean }
  | { ok: false; error: string; kind: 'truncated' | 'invalid'; position?: number };

type SanitizeResult = { text: string; changed: boolean; escaped: number; stripped: number };

/** 去掉 BOM、首尾空白与 ```json 代码围栏（含被截断时只有开头围栏的情况）。 */
function normalizeToolArgs(raw: string): { text: string; fenced: boolean } {
  let text = typeof raw === 'string' ? raw : '';
  // 去 BOM（可能出现在最前或 trim 后）
  text = text.replace(/^\uFEFF+/, '');
  text = text.trim();
  if (text.startsWith('```')) {
    const firstLineEnd = text.indexOf('\n');
    if (firstLineEnd >= 0) {
      const header = text.slice(0, firstLineEnd).trim();
      if (/^```[a-zA-Z0-9_-]*$/.test(header)) {
        text = text.slice(firstLineEnd + 1);
        const lastFence = text.lastIndexOf('```');
        if (lastFence >= 0 && /^\s*$/.test(text.slice(lastFence + 3))) {
          text = text.slice(0, lastFence);
        }
        text = text.trim();
        return { text, fenced: true };
      }
    }
  }
  return { text, fenced: false };
}

/** 字符串字面量里的裸换行/回车/制表符/其它控制字符转义；字符串外只保留合法 JSON 空白。 */
function sanitizeControlChars(text: string): SanitizeResult {
  let out = '';
  let inString = false;
  let escaped = 0;
  let stripped = 0;
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = ch.charCodeAt(0);
    if (inString) {
      if (ch === '\\') {
        // 原样保留转义序列（含 \uXXXX 的后续字符），仅防止把转义引号当字符串结束
        out += ch;
        if (i + 1 < text.length) {
          out += text[i + 1];
          i++;
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        escaped++;
        changed = true;
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        escaped++;
        changed = true;
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        escaped++;
        changed = true;
        continue;
      }
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
        escaped++;
        changed = true;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // 字符串外：换行/回车/制表符是合法 JSON 空白；其余控制字符非法，直接剔除
    if (code < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      stripped++;
      changed = true;
      continue;
    }
    out += ch;
  }
  return { text: out, changed, escaped, stripped };
}

/** 去掉对象/数组最后一个成员后面的尾逗号（仅 `,` 后紧跟 `}` 或 `]` 的情况）。 */
function stripTrailingCommas(text: string): { text: string; removed: number } {
  let out = '';
  let inString = false;
  let removed = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') {
        removed++;
        continue; // 丢弃该逗号
      }
    }
    out += ch;
  }
  return { text: out, removed };
}

/** 从 i（指向开引号）扫描到闭合引号之后；未闭合返回 -1。 */
function scanStringEnd(text: string, i: number): number {
  if (text[i] !== '"') return -1;
  for (let j = i + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === '"') return j + 1;
    if (ch === '\n' || ch === '\r') return -1; // 未转义换行说明字符串未闭合
  }
  return -1;
}

/** 扫描一个 JSON 值，返回其结束位置（不含尾随空白）；不完整返回 -1，遇到明显非法也返回 -1。 */
function scanValueEnd(text: string, i: number): number {
  const n = text.length;
  if (i >= n) return -1;
  const ch = text[i];
  if (ch === '"') return scanStringEnd(text, i);
  if (ch === '{' || ch === '[') {
    let depth = 0;
    for (let j = i; j < n; j++) {
      const c = text[j];
      if (c === '"') {
        const end = scanStringEnd(text, j);
        if (end < 0) return -1;
        j = end - 1;
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return j + 1;
        if (depth < 0) return -1;
      }
    }
    return -1;
  }
  // 数字 / true / false / null 等字面量：读到分隔符（, } ] 或空白）为止
  let j = i;
  while (j < n && !/[\s,}\]]/.test(text[j])) j++;
  return j > i ? j : -1;
}

interface TopMember {
  key: string;
  rawValue: string;
  complete: boolean;
}

interface TopScan {
  members: TopMember[];
  closed: boolean;
  truncated: boolean;
  errorAt?: number;
}

/** 扫描最外层对象，收集成员；允许末尾成员不完整（截断），但中途语法错误会标记 errorAt。 */
function scanTopLevelObject(text: string): TopScan | null {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n && /\s/.test(text[i])) i++;
  };
  skipWs();
  if (text[i] !== '{') return null;
  i++;
  const members: TopMember[] = [];
  let closed = false;
  let truncated = false;
  let errorAt: number | undefined;
  for (;;) {
    skipWs();
    if (i >= n) {
      truncated = true;
      break;
    }
    if (text[i] === '}') {
      closed = true;
      i++;
      break;
    }
    if (text[i] !== '"') {
      errorAt = i;
      break;
    }
    const keyEnd = scanStringEnd(text, i);
    if (keyEnd < 0) {
      truncated = true;
      break;
    }
    let key: string;
    try {
      key = JSON.parse(text.slice(i, keyEnd)) as string;
    } catch {
      errorAt = i;
      break;
    }
    i = keyEnd;
    skipWs();
    if (i >= n) {
      truncated = true;
      break;
    }
    if (text[i] !== ':') {
      errorAt = i;
      break;
    }
    i++;
    skipWs();
    if (i >= n) {
      truncated = true;
      break;
    }
    const valueStart = i;
    const valueEnd = scanValueEnd(text, i);
    if (valueEnd < 0) {
      // 值不完整（截断或字符串未闭合）；保留原始片段，交给调用方决定能否使用
      members.push({ key, rawValue: text.slice(valueStart), complete: false });
      truncated = true;
      break;
    }
    members.push({ key, rawValue: text.slice(valueStart, valueEnd), complete: true });
    i = valueEnd;
    skipWs();
    if (i >= n) {
      truncated = true;
      break;
    }
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') {
      closed = true;
      i++;
      break;
    }
    errorAt = i;
    break;
  }
  return { members, closed, truncated, errorAt };
}

interface ArrayScan {
  elements: string[];
  dropped: number;
  completeElements: number;
}

/** 扫描（可能被截断的）数组：[ 开头，返回完整元素与尾部丢弃的未完成元素个数。 */
function scanArrayElements(text: string): ArrayScan | null {
  if (text[0] !== '[') return null;
  let i = 1;
  const n = text.length;
  const elements: string[] = [];
  let dropped = 0;
  let completeElements = 0;
  const skipWs = () => {
    while (i < n && /\s/.test(text[i])) i++;
  };
  for (;;) {
    skipWs();
    if (i >= n) {
      if (elements.length > 0 && elements[elements.length - 1] !== undefined && text.endsWith(',')) {
        // 尾逗号后没有任何片段，不算丢弃
      }
      break;
    }
    if (text[i] === ']') {
      completeElements = elements.length;
      break;
    }
    // 统计被丢弃的元素：从当前位置开始，每个元素起始的 '{' 或 '[' 或字面量都算一个
    const valueStart = i;
    const valueEnd = scanValueEnd(text, i);
    if (valueEnd < 0) {
      // 不完整尾部元素：粗略统计剩余片段中有几个元素起始
      let j = valueStart;
      let depth = 0;
      let count = 0;
      for (; j < n; j++) {
        const c = text[j];
        if (c === '"') {
          const end = scanStringEnd(text, j);
          if (end < 0) break;
          j = end - 1;
          continue;
        }
        if (c === '{' || c === '[') {
          if (depth === 0) count++;
          depth++;
          continue;
        }
        if (c === '}' || c === ']') {
          depth = Math.max(0, depth - 1);
          continue;
        }
        if (depth === 0 && c === ',' && count > 0) {
          // 仅在顶层数组中有新元素起始时才计数；这里保守处理
        }
      }
      dropped += Math.max(1, count);
      break;
    }
    elements.push(text.slice(valueStart, valueEnd));
    i = valueEnd;
    skipWs();
    if (i >= n) break;
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === ']') {
      completeElements = elements.length;
      break;
    }
    // 数组中间出现意外字符：结束，后续视为不完整
    dropped += 1;
    break;
  }
  return { elements, dropped, completeElements };
}

function parseErrorPosition(message: string): number | undefined {
  const byPos = /position (\d+)/i.exec(message);
  if (byPos) return Number(byPos[1]);
  const byLine = /line (\d+) column (\d+)/i.exec(message);
  if (byLine) return Number(byLine[2]);
  return undefined;
}

function aim(advice = PLAN_SUBMIT_ADVICE): string {
  return advice ? `；${advice}` : '';
}

/** 把任意原始参数文本修复为可解析 JSON；无法修复时给出分类与位置。 */
export function repairToolArguments(raw: string): ToolArgsRepairResult {
  const normalized = normalizeToolArgs(raw);
  const baseNotes: string[] = [];
  if (normalized.fenced) baseNotes.push('已移除 ```json 代码围栏');
  if (!normalized.text) {
    return { ok: false, kind: 'truncated', error: `工具参数为空，未输出任何内容${aim()}`, position: 0 };
  }

  // 1) 直接解析（去围栏/空白后已合法：不算修复）
  if (!normalized.fenced) {
    try {
      return { ok: true, value: JSON.parse(normalized.text), repaired: false, notes: [] };
    } catch {
      /* 继续修复 */
    }
  } else {
    try {
      return { ok: true, value: JSON.parse(normalized.text), repaired: true, notes: baseNotes };
    } catch {
      /* 继续修复 */
    }
  }

  // 2) 控制字符转义 + 尾逗号清理
  const san = sanitizeControlChars(normalized.text);
  if (san.changed) {
    if (san.escaped > 0) baseNotes.push(`已转义字符串内 ${san.escaped} 个非法控制字符`);
    if (san.stripped > 0) baseNotes.push(`已移除 ${san.stripped} 个非法控制字符`);
  }
  const comma = stripTrailingCommas(san.text);
  const cleaned = comma.text;
  if (comma.removed > 0) baseNotes.push(`已移除 ${comma.removed} 个尾逗号`);

  if (normalized.fenced || san.changed || comma.removed > 0) {
    try {
      const value = JSON.parse(cleaned);
      return { ok: true, value, repaired: true, notes: baseNotes };
    } catch {
      /* 可能是截断，继续 */
    }
  }

  // 3) 截断恢复：只处理最外层为对象的文本
  const top = scanTopLevelObject(cleaned);
  if (top && (top.truncated || !top.closed)) {
    // 仅在截断发生在值中间/末尾时尝试恢复
    if (top.errorAt === undefined) {
      const members = top.members;
      // 若「steps」成员不完整，提取其完整元素；丢弃半截尾部
      let droppedSteps = 0;
      let stepsIncomplete = false;
      let stepsPresent = false;
      const keptMembers: { key: string; rawValue: string }[] = [];
      for (const m of members) {
        if (m.key === 'steps') stepsPresent = true;
        if (!m.complete) {
          if (m.key === 'steps' && /^\s*\[/.test(m.rawValue)) {
            stepsIncomplete = true;
            const arr = scanArrayElements(m.rawValue.trimStart());
            if (arr) {
              droppedSteps = Math.max(0, arr.dropped);
              keptMembers.push({ key: m.key, rawValue: `[${arr.elements.join(',')}]` });
            }
          }
          // 其它不完整成员（如截断的 systemPrompt/reviewer）一律丢弃
          continue;
        }
        if (m.key === 'steps') {
          // steps 完整但数组可能带尾逗号（已被 strip 处理）
          keptMembers.push({ key: m.key, rawValue: m.rawValue });
        } else {
          keptMembers.push({ key: m.key, rawValue: m.rawValue });
        }
      }
      if (stepsPresent) {
        const rebuilt = `{${keptMembers.map((m) => `${JSON.stringify(m.key)}:${m.rawValue}`).join(',')}}`;
        const notes = [...baseNotes];
        if (!stepsIncomplete) {
          notes.push('已补全被截断的 JSON 结尾');
        } else if (droppedSteps > 0) {
          notes.push(`已自动丢弃 ${droppedSteps} 个不完整步骤并补全 JSON`);
        } else {
          notes.push('已补全被截断的 JSON 结尾');
        }
        const reSan = sanitizeControlChars(rebuilt);
        const reComma = stripTrailingCommas(reSan.text);
        try {
          const value = JSON.parse(reComma.text) as Record<string, unknown>;
          const summary = typeof value?.summary === 'string' ? value.summary.trim() : '';
          const steps = Array.isArray(value?.steps) ? value.steps : null;
          if (summary && steps && steps.length >= 1) {
            const partial = stepsIncomplete || droppedSteps > 0 || !top.closed || !members.every((m) => m.complete);
            return { ok: true, value, repaired: true, notes, partial };
          }
          if (summary && steps && steps.length === 0) {
            return {
              ok: false,
              kind: 'truncated',
              error: `工具参数在输出中被截断：steps 中没有任何完整步骤，无法恢复${aim()}`,
              position: normalized.text.length,
            };
          }
          return {
            ok: false,
            kind: 'truncated',
            error: `工具参数在输出中被截断：summary 不完整或为空，无法恢复${aim()}`,
            position: normalized.text.length,
          };
        } catch {
          /* 继续走失败分类 */
        }
      } else {
        return {
          ok: false,
          kind: 'truncated',
          error: `工具参数在输出中被截断：尚未输出 steps，无法恢复${aim()}`,
          position: normalized.text.length,
        };
      }
    }
    return {
      ok: false,
      kind: 'truncated',
      error: `工具参数在输出中被截断：JSON 语法不完整（已输出 ${normalized.text.length} 字符）${aim()}`,
      position: normalized.text.length,
    };
  }

  // 4) 非截断的非法 JSON：尝试给出位置与原因分类
  let parseMessage = '';
  let position: number | undefined;
  try {
    JSON.parse(cleaned);
  } catch (e) {
    parseMessage = e instanceof Error ? e.message : String(e);
    position = parseErrorPosition(parseMessage);
  }
  // 括号/字符串未闭合但顶层扫描失败（例如开头就不是对象）：仍按截断给出更贴切的分类
  const startsLikeJson = /^[\[{]/.test(cleaned);
  if (top && top.errorAt !== undefined) {
    // 顶层扫描停在某处语法错误：若是输入结尾（未闭合）已在上方处理；否则是非法
    position = top.errorAt;
  }
  const isUnclosed = !top && startsLikeJson && isStructurallyUnclosed(cleaned);
  if (isUnclosed) {
    return {
      ok: false,
      kind: 'truncated',
      error: `工具参数在输出中被截断：JSON 未闭合（已输出 ${normalized.text.length} 字符）${aim()}`,
      position: normalized.text.length,
    };
  }
  const around = position !== undefined && position >= 0 ? cleaned.slice(Math.max(0, position - 20), position + 20) : '';
  const where = position !== undefined ? `位置 ${position} 附近` : '无法定位具体位置';
  const snippet = around ? `（${JSON.stringify(around)}）` : '';
  const controlHint = /control character|Bad control/i.test(parseMessage) ? '控制字符：' : '';
  return {
    ok: false,
    kind: 'invalid',
    error: `工具参数不是合法的 JSON：${controlHint}${parseMessage || '语法错误'}；${where}${snippet}${aim()}`,
    position,
  };
}

/** 粗判文本是否因结构未闭合（括号/引号）而在末尾被截断。 */
function isStructurallyUnclosed(text: string): boolean {
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = scanStringEnd(text, i);
      if (end < 0) return true;
      i = end - 1;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      const want = stack.pop();
      if (want !== ch) return false;
    }
  }
  return stack.length > 0;
}
