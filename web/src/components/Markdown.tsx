import { isValidElement, memo, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy } from 'lucide-react';
import { cx } from '../lib/cx';
import { copyText } from '../lib/clipboard';
import { useToast } from './ToastProvider';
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

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [[rehypeHighlight, { detect: false, ignoreMissing: true }]];

const COMPONENTS: ComponentProps<typeof ReactMarkdown>['components'] = {
  pre: ({ children }) => <PreBlock>{children}</PreBlock>,
  code: ({ className, children, ...props }) => (
    <code className={cx('md-inline-code', className)} {...props}>
      {children}
    </code>
  ),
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
