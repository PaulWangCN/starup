import { isValidElement, memo, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ImageOff } from 'lucide-react';
import { cx } from '../lib/cx';
import { copyText } from '../lib/clipboard';
import { useToast } from './ToastProvider';
import rehypeHighlightSelected from './rehypeHighlightSelected';
import { AcpRefTag, buildAcpRefInfo, decodeAcpMarker, encodeAcpMarker, parseAcpAttrs, splitAcpText } from './chat/AcpRefTag';
import './markdown.css';

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ language, className, children }: { language?: string; className?: string; children?: ReactNode }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const raw = extractText(children).replace(/\n$/, '');

  const handleCopy = async () => {
    const ok = await copyText(raw);
    if (ok) {
      setCopied(true);
      toast.success('已复制');
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error('复制失败，请手动选择文本复制');
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="code-lang">{language || 'text'}</span>
        <button type="button" className="code-copy" onClick={handleCopy} aria-label="复制代码">
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="code-block-pre">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

function PreBlock({ children }: { children?: ReactNode }) {
  const items = (Array.isArray(children) ? children : [children]).filter(
    (c) => c !== null && c !== undefined && c !== '' && c !== false && c !== true,
  );
  if (items.length === 1 && isValidElement<{ className?: string; children?: ReactNode }>(items[0])) {
    const child = items[0];
    const className = typeof child.props.className === 'string' ? child.props.className : '';
    const match = /language-([\w+#.-]+)/.exec(className);
    return (
      <CodeBlock language={match ? match[1] : undefined} className={className} children={child.props.children} />
    );
  }
  return (
    <pre className="code-block-pre">
      <code>{children}</code>
    </pre>
  );
}

// ── 外链图片：默认不自动加载跨源图片（隐私 / 追踪像素），点击后再请求 ──────────

type MarkdownImageProps = ComponentProps<'img'> & { node?: unknown };

/**
 * 按浏览器规则把图片地址解析为绝对 URL：反斜杠在 WHATWG URL 解析里等价于斜杠
 * （如 `\\evil.example/x.png`、`/\evil.example/x.png` 都会解析到 evil.example），
 * 这里先统一替换再解析，避免协议相对 / 反斜杠形式绕过同源比较。
 */
function parseImageUrl(src: string): URL | null {
  const value = src.trim();
  if (!value) return null;
  try {
    const base = typeof window !== 'undefined' && window.location ? window.location.href : undefined;
    return new URL(value.replace(/\\/g, '/'), base);
  } catch {
    return null;
  }
}

function classifyImageSrc(src: string): 'direct' | 'external' | 'blocked' {
  const value = src.trim();
  if (!value) return 'blocked';
  if (/^(data|blob):/i.test(value)) return 'direct';
  // javascript: / file: 等非 http(s) 协议一律不加载
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:/i.test(value)) return 'blocked';
  const looksAbsolute = /^https?:/i.test(value) || /^(https?:)?[\/\\]{2}/i.test(value);
  const parsed = parseImageUrl(value);
  if (!parsed) {
    // 无法解析：疑似绝对 / 协议相对 / 反斜杠地址按外部处理，其余相对路径按同源
    return looksAbsolute ? 'external' : 'direct';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'blocked';
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
  // 无 window（非浏览器环境）时无法比较源：绝对地址按外部处理，相对路径按同源
  if (!origin) return looksAbsolute ? 'external' : 'direct';
  return parsed.origin === origin ? 'direct' : 'external';
}

function imageHost(src: string): string {
  return parseImageUrl(src)?.host ?? '';
}

function toPixel(value: number | string | undefined): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function MarkdownImage(props: MarkdownImageProps) {
  // react-markdown 会附带 AST 节点 node，不能透传到 DOM。
  const { node: _node, src, alt, title, width, height, className, ...rest } = props;
  void _node;
  const [loaded, setLoaded] = useState(false);
  const source = typeof src === 'string' ? src : '';
  const safeAlt = typeof alt === 'string' ? alt : '';
  const kind = classifyImageSrc(source);
  // 追踪像素特征：宽高都声明且都不超过 2px —— 只显示占位，不自动加载也不提供加载入口。
  const w = toPixel(width);
  const h = toPixel(height);
  const trackingPixel = Number.isFinite(w) && Number.isFinite(h) && w <= 2 && h <= 2;

  if (kind === 'direct' && !trackingPixel) {
    return (
      <img
        src={source}
        alt={safeAlt}
        title={title}
        width={width}
        height={height}
        className={cx('md-image', className)}
        {...rest}
      />
    );
  }

  if (kind === 'blocked' || trackingPixel) {
    const label = trackingPixel ? '已阻止加载追踪图片' : '外部图片已阻止加载';
    return (
      <span className="md-ext-image is-blocked" role="img" aria-label={safeAlt ? `${safeAlt}（${label}）` : label}>
        <ImageOff size={14} aria-hidden="true" />
        <span className="md-ext-image-text">{label}</span>
      </span>
    );
  }

  if (loaded) {
    return (
      <img
        src={source}
        alt={safeAlt}
        title={title}
        width={width}
        height={height}
        className={cx('md-image', className)}
        {...rest}
      />
    );
  }

  const host = imageHost(source);
  return (
    <button
      type="button"
      className="md-ext-image"
      onClick={() => setLoaded(true)}
      aria-label={
        safeAlt
          ? `外部图片：${safeAlt}${host ? `（来自 ${host}）` : ''}，点击加载`
          : `外部图片${host ? `（来自 ${host}）` : ''}，点击加载`
      }
      title="外部图片不会自动加载，点击后才会请求该地址"
    >
      <ImageOff size={14} aria-hidden="true" />
      <span className="md-ext-image-text">外部图片 · 点击加载</span>
      {host && <span className="md-ext-image-host">{host}</span>}
    </button>
  );
}

const ACP_OPEN_TAG = /^<acp\s+([^<>]*?)>$/;
const ACP_CLOSE_TAG = /^<\/acp\s*>$/;

// 模型有时会把发给它的 `<acp tokens type>mNNNNN</acp>` 引用标签复述进正文；react-markdown 默认把它当裸 HTML
// 文本转义，视觉上很突兀。这里在 mdast 层把标签换成带哨兵的内联代码节点，由下面的 code 组件还原成
// 与「思考过程」「工具卡片」同款的折叠卡片；代码块/行内代码里的同名文本不是 html 节点，不会被改写。
// remark 通常把 `<acp …>mNNNNN</acp>` 拆成三个兄弟节点：html(开标签) + text(引用号) + html(闭标签)，两种形态都要处理。
function remarkAcpRefTags() {
  const convert = (node: any) => {
    if (!node || !Array.isArray(node.children)) return;
    const blockParent = node.type === 'root' || node.type === 'blockquote' || node.type === 'listItem';
    const next: any[] = [];
    const kids = node.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child && child.type === 'html' && typeof child.value === 'string') {
        // 形态一：单个 html 节点里含完整标签（少见）
        const parts = splitAcpText(child.value);
        if (parts) {
          const inline = parts.map((p) =>
            p.kind === 'text' ? { type: 'text', value: p.value } : { type: 'inlineCode', value: encodeAcpMarker(p.info) }
          );
          if (blockParent) next.push({ type: 'paragraph', children: inline });
          else next.push(...inline);
          continue;
        }
        // 形态二：开标签 html + 文本 + 闭标签 html（remark 的常见拆法）
        const open = ACP_OPEN_TAG.exec(child.value.trim());
        if (open) {
          let j = i + 1;
          let ref = '';
          let closed = false;
          for (; j < kids.length; j++) {
            const k = kids[j];
            if (k && k.type === 'html' && typeof k.value === 'string' && ACP_CLOSE_TAG.test(k.value.trim())) {
              closed = true;
              break;
            }
            if (k && k.type === 'text' && typeof k.value === 'string') {
              ref += k.value;
              continue;
            }
            break; // 中间夹了别的结构（强调、链接等）就放弃识别，保持原文
          }
          if (closed && ref.trim()) {
            const raw = `${child.value}${ref}${kids[j].value}`;
            const marker = { type: 'inlineCode', value: encodeAcpMarker(buildAcpRefInfo(parseAcpAttrs(open[1]), ref, raw)) };
            if (blockParent) next.push({ type: 'paragraph', children: [marker] });
            else next.push(marker);
            i = j;
            continue;
          }
        }
      }
      convert(child);
      next.push(child);
    }
    node.children = next;
  };
  return convert;
}

const REMARK_PLUGINS = [remarkGfm, remarkAcpRefTags];
const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [rehypeHighlightSelected];

const COMPONENTS: ComponentProps<typeof ReactMarkdown>['components'] = {
  pre: ({ children }) => <PreBlock>{children}</PreBlock>,
  code: ({ className, children, ...props }) => {
    const info = decodeAcpMarker(extractText(children));
    if (info) return <AcpRefTag info={info} />;
    return (
      <code className={cx('md-inline-code', className)} {...props}>
        {children}
      </code>
    );
  },
  a: ({ href, children, ...props }) => (
    <a href={href} target="_blank" rel="noreferrer" className="md-link" {...props}>
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
  img: (props) => <MarkdownImage {...props} />,
};

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
