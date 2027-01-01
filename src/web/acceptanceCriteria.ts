/**
 * 任务验收标准结构化解析（纯函数，无副作用、不依赖 store/fs）。
 *
 * 背景：任务描述里「验收标准」小节经常写了明确条款，但交付方（总控）与只读验证子代理
 * 各自读原始描述，口径不一致、逐条核对容易漏项。这里把描述里的验收标准小节解析为固定
 * 编号清单（C1..Cn），让「总控交付前自查」与「只读验证子代理逐条核对」共享同一份编号。
 *
 * 解析规则（固定，测试覆盖）：
 * 1. 输入先规范化 `\r\n` → `\n`，逐行处理。
 * 2. 标题行：允许 `验收标准`、`## 验收标准`、`### 验收标准：`、`**验收标准**`、`验收标准：`、
 *    `验收标准:`（markdown 标题前缀、加粗符号、中英文冒号、前后空白均可）。
 * 3. 标题行内联条款：`验收标准：1. 甲；2. 乙`（按编号切分为多条，至少 1 条）。
 *    标题行只有标题时，条款从后续行读取。
 * 4. 条款项支持 `1.`、`1、`、`1)`、`（1）`、`(1)`、`-`、`*`、`•` 开头；
 *    不带标记但紧跟在某条之后的非空行视为上一条的续行（用空格拼接）。
 * 5. 空行：若下一个非空行不是条款项则小节结束；遇到新的 markdown 标题行（`#` 开头）
 *    或新的非条款段落（小节尚未出现条款项）也结束。
 * 6. 每条文本：去掉 `**`/`__`/反引号等行内标记，折叠连续空白，去掉结尾的 `；;。.` 与首尾空白；
 *    空文本丢弃。
 * 7. 最多 MAX_ACCEPTANCE_CRITERIA 条（超出截断）；单条超过 MAX_CRITERION_TEXT_CHARS 截断并追加 `…`。
 * 8. 编号 C1..Cn（1 起始、连续）。
 */

export interface AcceptanceCriterion {
  id: string;
  text: string;
}

export const MAX_ACCEPTANCE_CRITERIA = 12;
export const MAX_CRITERION_TEXT_CHARS = 200;

/** 去掉行内 markdown 标记、折叠空白并裁掉结尾标点；返回空串表示该条无效。 */
function cleanCriterionText(raw: string): string {
  let text = String(raw ?? '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/[；;。.]+$/g, '').trim();
  return text;
}

/** 行首是否为 markdown 标题（`# ` 开头）。 */
function isMarkdownHeadingLine(line: string): boolean {
  return /^#{1,6}\s+\S/.test(line.trim());
}

/**
 * 判断一行是否为「验收标准」小节标题；是则返回标题行的剩余内联内容（可能为空串），
 * 不是则返回 null。
 */
function matchAcceptanceHeading(rawLine: string): string | null {
  let s = rawLine.trim();
  if (!s) return null;
  // 去掉 markdown 标题前缀
  s = s.replace(/^#{1,6}\s*/, '');
  // 去掉开头的加粗符号
  s = s.replace(/^(?:\*\*|__)\s*/, '');
  if (!s.startsWith('验收标准')) return null;
  let rest = s.slice('验收标准'.length);
  // 标签后可能紧跟加粗收尾、冒号（中英文）、空白
  rest = rest.replace(/^\s*(?:\*\*|__)?\s*[:：]?\s*(?:\*\*|__)?\s*/, '');
  return rest.trim();
}

/** 判断一段文本是否以条款项标记开头。 */
function startsWithItemMarker(text: string): boolean {
  return /^\s*(?:\d+\s*[.、)、）]|[（(]\s*\d+\s*[)）]|[-*•]\s+)/.test(text);
}

/** 解析一行条款项：返回去掉标记后的文本（可能为空串），不是条款项返回 null。 */
function parseItemLine(line: string): string | null {
  const m = line.match(/^\s*(?:\d+\s*[.、)、）]|[（(]\s*\d+\s*[)）]|[-*•]\s+)\s*(.*)$/);
  return m ? m[1] : null;
}

/** 把标题行内联内容按条款标记切成多段（至少返回 1 段）。 */
function splitInlineItems(text: string): string[] {
  const marker = /(?:^|[\s；;])((?:\d+\s*[.、)、）]|[（(]\s*\d+\s*[)）]|[-*•]\s+))\s*/g;
  const starts: Array<{ index: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = marker.exec(text)) !== null) {
    // full match 包含前置分隔符；条款正文从匹配结束处开始
    starts.push({ index: m.index, end: m.index + m[0].length });
  }
  if (starts.length === 0) return [text];
  const parts: string[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i].end;
    const to = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const body = text.slice(from, to);
    if (body.trim()) parts.push(body);
  }
  return parts.length ? parts : [text];
}

/** 从任务描述解析「验收标准」小节为固定编号条款 [C1]..[Cn]；解析不到返回 []。 */
export function extractAcceptanceCriteria(description: string | null | undefined): AcceptanceCriterion[] {
  if (typeof description !== 'string' || !description.trim()) return [];
  const lines = description.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  let headingIdx = -1;
  let inline = '';
  for (let i = 0; i < lines.length; i += 1) {
    const rest = matchAcceptanceHeading(lines[i]);
    if (rest !== null) {
      headingIdx = i;
      inline = rest;
      break;
    }
  }
  if (headingIdx < 0) return [];

  const items: string[] = [];

  // 标题行内联条款
  if (inline) {
    if (startsWithItemMarker(inline)) {
      for (const part of splitInlineItems(inline)) items.push(part);
    } else {
      items.push(inline);
    }
  }

  // 后续行
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      // 空行：若下一个非空行不是条款项则小节结束
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j >= lines.length) break;
      const next = lines[j].trim();
      if (isMarkdownHeadingLine(next)) break;
      if (!startsWithItemMarker(next)) break;
      i = j - 1;
      continue;
    }
    if (isMarkdownHeadingLine(trimmed)) break;
    const body = parseItemLine(trimmed);
    if (body !== null) {
      items.push(body);
      continue;
    }
    // 不带标记的非空行：紧跟在某条之后视为续行，否则小节结束
    if (items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]} ${trimmed}`;
      continue;
    }
    break;
  }

  const out: AcceptanceCriterion[] = [];
  for (const raw of items) {
    if (out.length >= MAX_ACCEPTANCE_CRITERIA) break;
    let text = cleanCriterionText(raw);
    if (!text) continue;
    if (text.length > MAX_CRITERION_TEXT_CHARS) {
      text = `${text.slice(0, MAX_CRITERION_TEXT_CHARS)}…`;
    }
    out.push({ id: `C${out.length + 1}`, text });
  }
  return out;
}

/** 渲染成提示词用的清单行：`- [C1] 条款文本`，多条用换行分隔；无条款返回空字符串。 */
export function formatAcceptanceCriteriaList(criteria: AcceptanceCriterion[]): string {
  if (!criteria || criteria.length === 0) return '';
  return criteria
    .map((c, i) => `- [${c.id || `C${i + 1}`}] ${c.text}`)
    .join('\n');
}
