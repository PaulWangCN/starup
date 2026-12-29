/**
 * ACP（Active Context Pruning / 模型主动上下文压缩）：对齐 billion-context。
 *
 * 核心语义：
 * - 每条实际发送给模型的消息片段都带稳定的 `<acp tokens type>mNNNNN</acp>` 引用标签；
 * - 由模型自己决定压缩哪段引用（而不是辅助模型自动摘要整段历史），原始消息永远保留；
 * - 压缩结果是一个有 topic + summary 的块（bN），上下文构建时以摘要消息替代被覆盖区间；
 * - 检索（search_context）只返回相关块摘要，不解压；解压（decompress）把块恢复为原文；
 * - 每个上下文构建步骤只做投影，不调用模型。
 */
import type { AcpBlockView, SessionAcpView } from '../shared/apiTypes';
import type { StoredAcpBlock, WebStore } from './store';

export const ACP_MAX_SUMMARY_CHARS = 32000;
export const ACP_DEFAULT_SEARCH_LIMIT = 5;
export const ACP_DEFAULT_INLINE_CHARS = 24000;

export function acpRefId(refNo: number): string {
  return `m${String(Math.max(0, Math.floor(refNo))).padStart(5, '0')}`;
}

export function acpBlockId(seq: number): string {
  return `b${seq}`;
}

/** 解析 m00012 / 12。非法返回 null。 */
export function parseAcpRef(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^m?(\d{1,9})$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 解析 b3 / 3。非法返回 null。 */
export function parseAcpBlockId(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^b?(\d{1,9})$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function estimateAcpTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef)) cjk += 1;
  }
  const other = Math.max(0, text.length - cjk);
  return Math.ceil(cjk * 1.05 + other / 4);
}

export function formatAcpTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** 注入到上下文里的压缩块摘要消息（投影时放在最早被覆盖消息的位置）。 */
export function formatAcpBlockSummary(block: Pick<StoredAcpBlock, 'seq' | 'topic' | 'summary' | 'tier' | 'startRef' | 'endRef'>): string {
  const title = block.topic || '未命名主题';
  const lines = [
    `[Compressed conversation section] — ${title}（${acpBlockId(block.seq)}，${acpRefId(block.startRef)}–${acpRefId(block.endRef)}，第 ${block.tier} 层）`,
    '以下历史消息已被压缩并从上下文中移除，摘要如下。摘要只描述已发生的事实，继续以最新用户消息为准：',
    block.summary.trim(),
    `需要细节时调用 decompress({"blockId":"${acpBlockId(block.seq)}"}) 可恢复原始消息；检索已压缩历史用 search_context。`,
  ];
  return lines.join('\n');
}

export interface AcpCompressRange {
  startRef: number;
  endRef: number;
  topic: string;
  summary: string;
}

export interface AcpCompressParseResult {
  ranges?: AcpCompressRange[];
  error?: string;
}

const RANGE_HEADER = /^m?(\d{1,9})\s*(?:[–—\-~～]|to)\s*m?(\d{1,9})(?:\s+(.*))?$/i;

/**
 * 解析模型传入的 compress content：
 *   m00001–m00010 主题（可选）
 *   摘要正文...
 *
 *   m00020–m00035 另一个主题
 *   摘要正文...
 */
export function parseAcpCompressContent(content: string): AcpCompressParseResult {
  if (typeof content !== 'string' || !content.trim()) return { error: 'content 不能为空。格式：m00001–m00010 主题（可选）\\n摘要正文...' };
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const ranges: Array<{ startRef: number; endRef: number; topic: string; summaryLines: string[] }> = [];
  let current: { startRef: number; endRef: number; topic: string; summaryLines: string[] } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const m = trimmed.match(RANGE_HEADER);
    if (m) {
      const startRef = Number(m[1]);
      const endRef = Number(m[2]);
      current = { startRef, endRef, topic: (m[3] || '').trim().slice(0, 120), summaryLines: [] };
      ranges.push(current);
      continue;
    }
    if (!current) {
      if (!trimmed) continue;
      return { error: `content 第 ${i + 1} 行不是合法的区间头。第一行必须是「m00001–m00010 主题」（支持 m 前缀、–/—/-/~ 或 to 连接）。` };
    }
    current.summaryLines.push(raw);
  }
  if (!ranges.length) return { error: '未找到区间头。格式：m00001–m00010 主题（可选）\\n摘要正文...' };
  const out: AcpCompressRange[] = [];
  for (const r of ranges) {
    if (!Number.isInteger(r.startRef) || !Number.isInteger(r.endRef) || r.startRef <= 0 || r.endRef <= 0) {
      return { error: `区间 ${r.startRef}–${r.endRef} 非法：引用编号必须是正整数。` };
    }
    if (r.startRef > r.endRef) return { error: `区间 ${acpRefId(r.startRef)}–${acpRefId(r.endRef)} 非法：起始引用不能大于结束引用。` };
    const summary = r.summaryLines.join('\n').trim();
    if (!summary) return { error: `区间 ${acpRefId(r.startRef)}–${acpRefId(r.endRef)} 缺少摘要正文；每个区间头后都需要非空摘要。` };
    if (summary.length > ACP_MAX_SUMMARY_CHARS) {
      return { error: `区间 ${acpRefId(r.startRef)}–${acpRefId(r.endRef)} 的摘要过长（${summary.length} 字符，上限 ${ACP_MAX_SUMMARY_CHARS}）。请精简摘要。` };
    }
    out.push({ startRef: r.startRef, endRef: r.endRef, topic: r.topic, summary });
  }
  const sorted = [...out].sort((a, b) => a.startRef - b.startRef);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startRef <= sorted[i - 1].endRef) {
      return { error: `一次 compress 中的区间重叠：${acpRefId(sorted[i - 1].startRef)}–${acpRefId(sorted[i - 1].endRef)} 与 ${acpRefId(sorted[i].startRef)}–${acpRefId(sorted[i].endRef)}。` };
    }
  }
  return { ranges: out };
}

export interface AcpDecompressOptions {
  full?: boolean;
  toFile?: string;
  /** 由上下文服务提供的原文渲染（区间内仍存在的原始消息）。 */
  renderRange?: (startRef: number, endRef: number) => string;
  /** 在会话 cwd 内安全写入文件，返回用于展示的路径。 */
  writeFile?: (relPath: string, content: string) => string;
  maxInlineChars?: number;
}

export interface AcpDecompressResult {
  ok: boolean;
  error?: string;
  text?: string;
  block?: StoredAcpBlock;
}

export interface AcpSearchMatch {
  block: StoredAcpBlock;
  score: number;
  snippet: string;
}

export class AcpService {
  constructor(private store: WebStore, private now: () => number = () => Date.now()) {}

  blockView(block: StoredAcpBlock, refs?: Array<{ refNo: number }>): AcpBlockView {
    const all = refs || this.store.listAcpRefs(block.sessionId);
    const refCount = all.filter((r) => r.refNo >= block.startRef && r.refNo <= block.endRef).length;
    return {
      id: acpBlockId(block.seq),
      topic: block.topic,
      summary: block.summary,
      tier: block.tier,
      active: block.active,
      startRef: acpRefId(block.startRef),
      endRef: acpRefId(block.endRef),
      startRefNo: block.startRef,
      endRefNo: block.endRef,
      refCount,
      tokensBefore: block.tokensBefore,
      tokensAfter: block.tokensAfter,
      createdAt: block.createdAt,
      restoredAt: block.restoredAt,
    };
  }

  listBlocks(sessionId: string): StoredAcpBlock[] {
    return this.store.listAcpBlocks(sessionId);
  }

  view(sessionId: string): SessionAcpView {
    const refs = this.store.listAcpRefs(sessionId);
    const blocks = this.store.listAcpBlocks(sessionId);
    const active = blocks.filter((b) => b.active);
    const covered = new Set<number>();
    for (const b of active) {
      for (const r of refs) if (r.refNo >= b.startRef && r.refNo <= b.endRef) covered.add(r.refNo);
    }
    let summaryTokens = 0;
    let savedTokens = 0;
    for (const b of active) {
      summaryTokens += b.tokensAfter;
      savedTokens += Math.max(0, b.tokensBefore - b.tokensAfter);
    }
    return {
      refCount: refs.length,
      activeBlocks: active.length,
      totalBlocks: blocks.length,
      coveredRefs: covered.size,
      summaryTokens,
      savedTokens,
      blocks: blocks.map((b) => this.blockView(b, refs)),
    };
  }

  /**
   * 压缩模型指定的 1..N 个引用区间。只做格式/边界/重叠校验，不调用模型。
   * 校验失败时不写入任何块。
   */
  compress(sessionId: string, content: string): { ok: boolean; blocks?: StoredAcpBlock[]; error?: string; text?: string } {
    const parsed = parseAcpCompressContent(content);
    if (parsed.error || !parsed.ranges) return { ok: false, error: parsed.error || '无法解析压缩内容' };
    const refs = this.store.listAcpRefs(sessionId);
    const refMap = new Map<number, { refNo: number; messageId: string; partIndex: number; partCount: number; tokens: number }>();
    for (const r of refs) refMap.set(r.refNo, r);
    const activeBlocks = this.store.listAcpBlocks(sessionId).filter((b) => b.active);
    // 保护当前轮：最新消息片段（通常是当前用户消息或刚产生的工具结果）不可被压缩；
    // 最新一条用户消息也不能被压进摘要，否则模型会丢失当前任务指令。
    const latestRef = refs.length ? refs[refs.length - 1].refNo : 0;
    const userMessages = this.store.listMessages(sessionId).filter((m) => m.role === 'user');
    const latestUser = userMessages.length ? userMessages[userMessages.length - 1] : null;
    const latestUserRef = latestUser ? refs.find((r) => r.messageId === latestUser.id)?.refNo ?? 0 : 0;
    const validated: Array<{ startRef: number; endRef: number; topic: string; summary: string; tokensBefore: number; tokensAfter: number; refCount: number }> = [];
    for (const range of parsed.ranges) {
      const startInfo = refMap.get(range.startRef);
      const endInfo = refMap.get(range.endRef);
      if (!startInfo || !endInfo) {
        const missing = !startInfo ? acpRefId(range.startRef) : acpRefId(range.endRef);
        return {
          ok: false,
          error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 引用了不存在的消息标签 ${missing}。请以当前上下文中实际出现的 mNNNNN 标签为准（可用 acp_status 查看已分配范围）。`,
        };
      }
      if (startInfo.partIndex !== 0) {
        return {
          ok: false,
          error: `区间起点 ${acpRefId(range.startRef)} 不是一条消息的首个片段（属于同一条消息的后续片段）。请把起点向前扩展到该消息的首个标签，避免拆散工具调用与结果。`,
        };
      }
      if (endInfo.partIndex !== endInfo.partCount - 1) {
        return {
          ok: false,
          error: `区间终点 ${acpRefId(range.endRef)} 不是一条消息的最后一个片段。请把终点向后扩展到该消息的最后一个标签，避免拆散工具调用与结果。`,
        };
      }
      for (const b of validated) {
        if (range.startRef <= b.endRef && range.endRef >= b.startRef) {
          return { ok: false, error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 与本次提交的另一区间重叠。` };
        }
      }
      for (const b of activeBlocks) {
        if (range.startRef <= b.endRef && range.endRef >= b.startRef) {
          return {
            ok: false,
            error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 与活跃压缩块 ${acpBlockId(b.seq)}（${acpRefId(b.startRef)}–${acpRefId(b.endRef)}）重叠。请勿重复压缩已压缩内容；如需重压缩，先 decompress({"blockId":"${acpBlockId(b.seq)}"}) 再操作。`,
          };
        }
      }
      if (latestRef > 0 && range.endRef >= latestRef) {
        return {
          ok: false,
          error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 覆盖了最新消息片段 ${acpRefId(latestRef)}。请至少保留最新一条消息在当前上下文中，只压缩更早的区间。`,
        };
      }
      if (latestUserRef > 0 && range.startRef <= latestUserRef && range.endRef >= latestUserRef) {
        return {
          ok: false,
          error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 覆盖了最新用户消息 ${acpRefId(latestUserRef)}。当前用户需求必须保留在上下文中；可以压缩它之前的历史，或它之后的旧工具结果（但不要包含最新消息）。`,
        };
      }
      const covered = refs.filter((r) => r.refNo >= range.startRef && r.refNo <= range.endRef);
      if (covered.length < 2) {
        return {
          ok: false,
          error: `区间 ${acpRefId(range.startRef)}–${acpRefId(range.endRef)} 只覆盖 ${covered.length} 条消息片段；一次至少压缩 2 条片段。`,
        };
      }
      const tokensBefore = covered.reduce((sum, r) => sum + Math.max(0, r.tokens), 0);
      const preview: StoredAcpBlock = {
        sessionId,
        seq: 0,
        topic: range.topic,
        summary: range.summary,
        tier: 1,
        active: true,
        startRef: range.startRef,
        endRef: range.endRef,
        tokensBefore,
        tokensAfter: 0,
        createdAt: this.now(),
        updatedAt: this.now(),
        restoredAt: null,
      };
      preview.tokensAfter = estimateAcpTokens(formatAcpBlockSummary(preview));
      validated.push({ ...range, tokensBefore, tokensAfter: preview.tokensAfter, refCount: covered.length });
    }
    const now = this.now();
    const blocks = this.store.insertAcpBlocks(
      sessionId,
      validated.map((v) => ({
        topic: v.topic,
        summary: v.summary,
        tier: 1,
        active: true,
        startRef: v.startRef,
        endRef: v.endRef,
        tokensBefore: v.tokensBefore,
        tokensAfter: v.tokensAfter,
      })),
      now
    );
    const lines = [`已压缩 ${blocks.length} 个区间，生成 ${blocks.length} 个 ACP 压缩块：`];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const v = validated[i];
      lines.push(
        `- ${acpBlockId(b.seq)}：${acpRefId(b.startRef)}–${acpRefId(b.endRef)} · ${b.topic || '未命名主题'}（覆盖 ${v.refCount} 条片段，约 ${formatAcpTokens(v.tokensBefore)} → ${formatAcpTokens(v.tokensAfter)} tokens）`
      );
    }
    lines.push('下一轮上下文构建时，这些区间会由摘要消息替代；原始消息仍保留在会话中。');
    lines.push('需要细节时调用 decompress({"blockId":"bX"}) 恢复对应块；用 search_context 检索已压缩块摘要。');
    return { ok: true, blocks, text: lines.join('\n') };
  }

  /**
   * 恢复一个压缩块：将其标记为非活跃，下一轮上下文构建重新包含原始消息区间。
   * full=true 额外返回原文（可能截断到 maxInlineChars）；toFile 写入会话 cwd 内文件。
   */
  decompress(sessionId: string, blockIdRaw: unknown, opts: AcpDecompressOptions = {}): AcpDecompressResult {
    const seq = parseAcpBlockId(blockIdRaw);
    if (!seq) {
      return { ok: false, error: 'blockId 非法。应为压缩块 id（例如 "b3"）。可用 acp_status 查看当前会话的压缩块。' };
    }
    const block = this.store.getAcpBlock(sessionId, seq);
    if (!block) {
      return { ok: false, error: `未找到压缩块 ${acpBlockId(seq)}。可用 acp_status 查看当前会话已有的压缩块。` };
    }
    const rangeLabel = `${acpRefId(block.startRef)}–${acpRefId(block.endRef)}`;
    const topicLabel = block.topic || '未命名主题';
    const wantsContent = !!opts.full || !!opts.toFile;
    let original = '';
    let writtenPath = '';
    if (wantsContent) {
      if (!opts.renderRange) return { ok: false, error: '当前环境不支持还原原文，只能恢复块到上下文。' };
      try {
        original = opts.renderRange(block.startRef, block.endRef);
      } catch (err) {
        return { ok: false, error: `读取原始消息失败：${err instanceof Error ? err.message : String(err)}` };
      }
      if (!original.trim()) {
        return { ok: false, error: `压缩块 ${acpBlockId(block.seq)}（${rangeLabel}）对应的原始消息已不存在（可能被删除），无法还原原文。若块仍活跃可用 decompress 不带 full/toFile 将其移除。` };
      }
      if (opts.toFile) {
        if (!opts.writeFile) return { ok: false, error: '当前环境不支持写入文件。' };
        try {
          writtenPath = opts.writeFile(opts.toFile, original);
        } catch (err) {
          return { ok: false, error: `写入文件失败：${err instanceof Error ? err.message : String(err)}` };
        }
      }
    }
    const wasActive = block.active;
    let updated = block;
    if (wasActive) {
      updated =
        this.store.updateAcpBlock(sessionId, seq, { active: false, restoredAt: this.now() }, this.now()) ||
        { ...block, active: false, restoredAt: this.now() };
    }
    const head = wasActive
      ? `已恢复压缩块 ${acpBlockId(block.seq)}（${rangeLabel} · ${topicLabel}）。该块已标记为展开，下一轮上下文构建将移除摘要并重新包含原始消息。`
      : `压缩块 ${acpBlockId(block.seq)}（${rangeLabel} · ${topicLabel}）已处于展开状态，原始消息已在上下文中。`;
    const parts: string[] = [head];
    if (opts.toFile) {
      parts.push(`原始内容（${original.length} 字符）已写入 ${writtenPath}。`);
    } else if (opts.full) {
      const maxChars = Math.max(1000, opts.maxInlineChars ?? ACP_DEFAULT_INLINE_CHARS);
      if (original.length > maxChars) {
        parts.push(`原始内容过长（${original.length} 字符），以下仅展示前 ${maxChars} 字符；可改用 toFile 写入文件后查看：`);
        parts.push(original.slice(0, maxChars));
        parts.push(`…（已截断 ${original.length - maxChars} 字符）`);
      } else {
        parts.push('原始内容如下：');
        parts.push(original);
      }
    }
    return { ok: true, text: parts.join('\n'), block: updated };
  }

  /**
   * 在已压缩块摘要里做关键词检索；不解压、不改变状态。返回最相关的前 limit 个块。
   */
  search(sessionId: string, query: string, limit = ACP_DEFAULT_SEARCH_LIMIT): { ok: boolean; error?: string; matches: AcpSearchMatch[]; text: string } {
    const q = (query || '').trim();
    if (!q) return { ok: false, error: 'query 不能为空。', matches: [], text: '' };
    const max = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 20) : ACP_DEFAULT_SEARCH_LIMIT;
    const lower = q.toLowerCase();
    const terms = lower.split(/\s+/).filter(Boolean);
    const blocks = this.store.listAcpBlocks(sessionId);
    const matches: AcpSearchMatch[] = [];
    for (const b of blocks) {
      const hay = `${b.topic}\n${b.summary}`.toLowerCase();
      let score = 0;
      if (hay.includes(lower)) score += 5;
      for (const t of terms) {
        if (!t) continue;
        let idx = 0;
        let count = 0;
        while (count < 5) {
          const hit = hay.indexOf(t, idx);
          if (hit < 0) break;
          count += 1;
          idx = hit + t.length;
        }
        score += count;
      }
      if (score <= 0) continue;
      const flat = b.summary.replace(/\s+/g, ' ').trim();
      const snippet = flat.length > 900 ? `${flat.slice(0, 900)}…` : flat;
      matches.push({ block: b, score, snippet });
    }
    matches.sort((a, b) => b.score - a.score || b.block.seq - a.block.seq);
    const top = matches.slice(0, max);
    if (!top.length) {
      return {
        ok: true,
        matches: [],
        text: `没有在已压缩历史中找到与「${q}」匹配的块。可换更短的关键词；若内容从未被压缩，请直接查看当前上下文或原始消息。`,
      };
    }
    const lines = [`找到 ${top.length} 个相关压缩块（按相关度排序）：`];
    for (const m of top) {
      const b = m.block;
      lines.push(
        `- ${acpBlockId(b.seq)} [${b.active ? '已压缩' : '已恢复'}] ${acpRefId(b.startRef)}–${acpRefId(b.endRef)} · ${b.topic || '未命名主题'}\n  ${m.snippet}`
      );
    }
    lines.push('需要完整原文时调用 decompress({"blockId":"bX"})（默认恢复原文到下一轮上下文，full=true 可在本轮直接查看原文，toFile 可写入文件）。');
    return { ok: true, matches: top, text: lines.join('\n') };
  }

  /** acp_status 的可读文本；统计只来自数据库与块投影，不调用模型。 */
  statusText(sessionId: string): string {
    const refs = this.store.listAcpRefs(sessionId);
    const blocks = this.store.listAcpBlocks(sessionId);
    const active = blocks.filter((b) => b.active);
    const restored = blocks.filter((b) => !b.active);
    const view = this.view(sessionId);
    const lines: string[] = ['ACP 上下文压缩状态'];
    if (!refs.length) {
      lines.push('- 已分配消息引用：0 条（还没有可引用的历史消息）');
    } else {
      lines.push(`- 已分配消息引用：${refs.length} 条（${acpRefId(Math.min(...refs.map((r) => r.refNo)))}–${acpRefId(Math.max(...refs.map((r) => r.refNo)))}）`);
    }
    lines.push(`- 活跃压缩块：${active.length} 个；历史块共 ${blocks.length} 个（已展开 ${restored.length} 个）`);
    lines.push(
      `- 已压缩引用：${view.coveredRefs} 条；活跃块摘要约 ${formatAcpTokens(view.summaryTokens)} tokens，原内容约 ${formatAcpTokens(view.summaryTokens + view.savedTokens)} tokens（估算节省 ${formatAcpTokens(view.savedTokens)} tokens）`
    );
    if (active.length) {
      lines.push('活跃块：');
      for (const b of active) {
        const count = refs.filter((r) => r.refNo >= b.startRef && r.refNo <= b.endRef).length;
        lines.push(
          `- ${acpBlockId(b.seq)} [tier ${b.tier}] ${acpRefId(b.startRef)}–${acpRefId(b.endRef)} · ${b.topic || '未命名主题'}（${count} 片段，约 ${formatAcpTokens(b.tokensBefore)} → ${formatAcpTokens(b.tokensAfter)} tokens，创建于 ${new Date(b.createdAt).toISOString()}）`
        );
      }
    }
    if (restored.length) {
      lines.push('已展开块：');
      for (const b of restored.slice(-10)) {
        lines.push(
          `- ${acpBlockId(b.seq)} ${acpRefId(b.startRef)}–${acpRefId(b.endRef)} · ${b.topic || '未命名主题'}${b.restoredAt ? `（恢复于 ${new Date(b.restoredAt).toISOString()}）` : ''}`
        );
      }
      if (restored.length > 10) lines.push(`  …另有 ${restored.length - 10} 个较早的已展开块`);
    }
    lines.push('提示：旧消息不要再依赖记忆，超长时可调用 compress 主动压缩指定 mNNNNN 区间；已压缩内容用 search_context 检索、decompress 恢复。');
    return lines.join('\n');
  }

  /** 恢复全部活跃块（清空摘要入口 / 用户重置），返回恢复数量。 */
  restoreAll(sessionId: string): number {
    return this.store.deactivateAllAcpBlocks(sessionId, this.now());
  }
}
