import { useState } from 'react';
import { ChevronDown, Link2 } from 'lucide-react';
import { cx } from '../../lib/cx';

/** ACP 上下文引用标签解析结果（`<acp tokens="81" type="assistant">m00087</acp>`）。 */
export interface AcpRefInfo {
  tokens: string;
  type: string;
  ref: string;
  raw: string;
}

type AcpTextPart = { kind: 'text'; value: string } | { kind: 'tag'; info: AcpRefInfo };

const ACP_TAG_SOURCE = '<acp\\s+([^<>]*?)>([^<>]+)<\\/acp>';

export function parseAcpAttrs(attrs: string): { tokens: string; type: string } {
  const tokens = /tokens="([^"]*)"/.exec(attrs);
  const type = /type="([^"]*)"/.exec(attrs);
  return { tokens: tokens ? tokens[1] : '', type: type ? type[1] : '' };
}

export function buildAcpRefInfo(attrs: { tokens: string; type: string }, ref: string, raw: string): AcpRefInfo {
  return { tokens: attrs.tokens, type: attrs.type, ref: ref.trim(), raw };
}

/**
 * 把一段文本按 `<acp …>mNNNNN</acp>` 标签切片。没有标签时返回 null，
 * 调用方按原文渲染即可（避免为绝大多数普通文本分配新数组）。
 */
export function splitAcpText(text: string): AcpTextPart[] | null {
  const probe = new RegExp(ACP_TAG_SOURCE);
  if (!probe.test(text)) return null;
  const re = new RegExp(ACP_TAG_SOURCE, 'g');
  const parts: AcpTextPart[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ kind: 'text', value: text.slice(last, m.index) });
    const attrs = parseAcpAttrs(m[1]);
    parts.push({ kind: 'tag', info: buildAcpRefInfo(attrs, m[2], m[0]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
}

// Markdown 渲染时，remark 插件把标签节点改写成带哨兵前缀的内联代码节点，再由 components.code 还原成组件。
const ACP_MARKER_PREFIX = '\uE000acp:';
const ACP_MARKER_SUFFIX = '\uE000';

export function encodeAcpMarker(info: AcpRefInfo): string {
  return `${ACP_MARKER_PREFIX}${JSON.stringify(info)}${ACP_MARKER_SUFFIX}`;
}

export function decodeAcpMarker(value: string): AcpRefInfo | null {
  if (!value.startsWith(ACP_MARKER_PREFIX) || !value.endsWith(ACP_MARKER_SUFFIX)) return null;
  try {
    const parsed = JSON.parse(value.slice(ACP_MARKER_PREFIX.length, value.length - ACP_MARKER_SUFFIX.length));
    if (parsed && typeof parsed === 'object' && typeof parsed.ref === 'string') {
      return {
        tokens: typeof parsed.tokens === 'string' ? parsed.tokens : '',
        type: typeof parsed.type === 'string' ? parsed.type : '',
        ref: parsed.ref,
        raw: typeof parsed.raw === 'string' ? parsed.raw : '',
      };
    }
  } catch {
    /* 非法标记按普通内联代码处理 */
  }
  return null;
}

/** 单个 ACP 引用标签：与「思考过程」「工具卡片」同款边框/圆角/字号的可折叠小卡片。 */
export function AcpRefTag({ info }: { info: AcpRefInfo }) {
  const [open, setOpen] = useState(false);
  const meta = [info.type, info.tokens ? `${info.tokens} tokens` : ''].filter(Boolean).join(' · ');
  return (
    <span className={cx('acp-ref', open && 'is-open')}>
      <button
        type="button"
        className="acp-ref-head"
        aria-expanded={open}
        title={info.raw}
        onClick={() => setOpen((o) => !o)}
      >
        <Link2 size={12} className="acp-ref-icon" aria-hidden="true" />
        <span className="acp-ref-label">上下文引用</span>
        <span className="acp-ref-id">{info.ref}</span>
        {meta && <span className="acp-ref-meta">{meta}</span>}
        <ChevronDown size={12} className="acp-ref-chev" aria-hidden="true" />
      </button>
      {open && (
        <span className="acp-ref-body">
          <code className="acp-ref-raw">{info.raw}</code>
          <span className="acp-ref-hint">
            ACP 消息片段的稳定引用标签（只出现在发给模型的上下文里，用于 compress / decompress 定位区间），不是用户内容。
          </span>
        </span>
      )}
    </span>
  );
}

/** 纯文本（思考正文、流式回退、任务对话等）里的 ACP 标签渲染：标签变成折叠卡片，其余文本原样输出。 */
export function AcpRefText({ text }: { text: string }) {
  const parts = splitAcpText(text);
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) => (p.kind === 'text' ? <span key={i}>{p.value}</span> : <AcpRefTag key={i} info={p.info} />))}
    </>
  );
}
