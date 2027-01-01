import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CornerDownLeft, FileSearch, Filter, Loader2, ScanSearch, Search, X } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { CodeSearchItem, CodeSearchResult } from '../../types';
import { Badge, Button, EmptyState, ErrorBanner } from '../ui';
import { cx } from '../../lib/cx';
import { fmtInt } from './format';

type SearchMode = 'auto' | 'symbol' | 'text';

const MODES: { value: SearchMode; label: string; hint: string }[] = [
  { value: 'auto', label: '自动', hint: '符号、文本与路径混合检索，符号命中优先排序' },
  { value: 'symbol', label: '符号', hint: '只匹配函数、类、变量等符号' },
  { value: 'text', label: '文本', hint: '在索引的代码行里做全文匹配' },
];

const KIND_LABEL: Record<CodeSearchItem['kind'], string> = {
  symbol: '符号',
  text: '文本',
  import: '导入',
  path: '路径',
  regex: '正则',
};

const KIND_VARIANT: Record<CodeSearchItem['kind'], 'accent' | 'neutral' | 'purple' | 'outline' | 'warn'> = {
  symbol: 'accent',
  text: 'neutral',
  import: 'purple',
  path: 'outline',
  regex: 'warn',
};

const RESULT_MODE_LABEL: Record<CodeSearchResult['mode'], string> = {
  symbol: '符号',
  text: '文本',
  regex: '正则',
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildRegex(query: string, regexMode: boolean): RegExp | null {
  const q = query.trim();
  if (!q) return null;
  try {
    return new RegExp(regexMode ? q : escapeRe(q), 'gi');
  } catch {
    return null;
  }
}

/** 只截取命中位置附近的一段，避免超长代码行撑爆结果卡片。 */
function clipText(text: string, regex: RegExp | null): string {
  const raw = text ?? '';
  const MAX = 340;
  if (raw.length <= MAX) return raw;
  let idx = 0;
  if (regex) {
    regex.lastIndex = 0;
    const m = regex.exec(raw);
    if (m) idx = m.index;
  }
  const start = Math.max(0, idx - 70);
  const end = Math.min(raw.length, start + MAX);
  return `${start > 0 ? '…' : ''}${raw.slice(start, end)}${end < raw.length ? '…' : ''}`;
}

interface Part {
  text: string;
  hit: boolean;
}

/** 纯文本切分高亮：不使用 dangerouslySetInnerHTML，查询词始终作为文本节点渲染。 */
function Highlighted({ text, query, regexMode }: { text: string; query: string; regexMode: boolean }) {
  const parts = useMemo<Part[]>(() => {
    const probe = buildRegex(query, regexMode);
    const clipped = clipText(text, probe);
    const re = buildRegex(query, regexMode);
    if (!re) return [{ text: clipped, hit: false }];
    const out: Part[] = [];
    let last = 0;
    let hits = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clipped)) !== null && hits < 16) {
      if (!m[0].length) {
        re.lastIndex += 1;
        if (re.lastIndex > clipped.length) break;
        continue;
      }
      if (m.index > last) out.push({ text: clipped.slice(last, m.index), hit: false });
      out.push({ text: m[0], hit: true });
      last = m.index + m[0].length;
      hits += 1;
    }
    if (last < clipped.length) out.push({ text: clipped.slice(last), hit: false });
    return out.length ? out : [{ text: clipped, hit: false }];
  }, [text, query, regexMode]);

  return (
    <>
      {parts.map((p, i) => (p.hit ? <mark key={i} className="cg-mark">{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}

export interface SearchPanelProps {
  workspaceId: string;
  /** 从图谱顶层符号里抽取的快捷搜索词（可为空） */
  suggestions: string[];
}

export function SearchPanel({ workspaceId, suggestions }: SearchPanelProps) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('auto');
  const [file, setFile] = useState('');
  const [result, setResult] = useState<CodeSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ q: string; mode: SearchMode; file: string } | null>(null);
  const seqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // 切换工作区时丢弃旧结果（父组件也会用 key 重新挂载，这里作为兜底）
  useEffect(() => {
    seqRef.current += 1;
    setQuery('');
    setFile('');
    setResult(null);
    setError(null);
    setLoading(false);
    setSubmitted(null);
  }, [workspaceId]);

  const runSearch = useCallback(
    async (overrides?: { q?: string; mode?: SearchMode; file?: string }) => {
      const q = (overrides?.q ?? query).trim();
      const useMode = overrides?.mode ?? mode;
      const useFile = (overrides?.file ?? file).trim();
      if (!q) {
        inputRef.current?.focus();
        return;
      }
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      setSubmitted({ q, mode: useMode, file: useFile });
      try {
        const res = await api.searchCodeGraph({
          workspaceId,
          q,
          mode: useMode,
          limit: 12,
          file: useFile || undefined,
        });
        if (seq !== seqRef.current) return;
        setResult(res);
      } catch (e) {
        if (seq !== seqRef.current) return;
        setResult(null);
        setError(errMsg(e, '检索失败，请稍后重试'));
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [query, mode, file, workspaceId],
  );

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void runSearch();
  };

  const onQueryChange = (next: string) => {
    setQuery(next);
    if (!next.trim()) {
      seqRef.current += 1;
      setResult(null);
      setError(null);
      setLoading(false);
      setSubmitted(null);
    }
  };

  const changeMode = (next: SearchMode) => {
    if (next === mode) return;
    setMode(next);
    // 已经搜索过时切换模式立即重搜，否则只记录选择
    if (submitted && query.trim()) void runSearch({ mode: next });
  };

  const clearAll = () => {
    seqRef.current += 1;
    setQuery('');
    setFile('');
    setResult(null);
    setError(null);
    setLoading(false);
    setSubmitted(null);
    inputRef.current?.focus();
  };

  const pickSuggestion = (name: string) => {
    setQuery(name);
    setFile('');
    void runSearch({ q: name, file: '' });
  };

  const regexMode = result?.mode === 'regex';
  const shown = result?.results.length ?? 0;
  const currentModeHint = MODES.find((m) => m.value === mode)?.hint ?? '';

  return (
    <section className="cg-panel cg-search-panel" aria-label="符号与代码检索">
      <div className="cg-panel-head">
        <div>
          <h2>
            <ScanSearch aria-hidden="true" size={15} />
            符号与代码检索
          </h2>
          <p>直接在本地索引里定位符号、导入或代码片段，不用把整个文件读进上下文。</p>
        </div>
        <span className="cg-search-limit mono" title="单次最多返回 12 条命中，按相关度排序">
          TOP 12
        </span>
      </div>

      <form className="cg-search-form" onSubmit={onSubmit} role="search">
        <div className="cg-searchbox">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            className="input cg-search-input"
            type="text"
            inputMode="search"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="输入符号名、函数名或一段代码文本…"
            aria-label="搜索符号或代码文本"
          />
          {query && (
            <button type="button" className="cg-searchbox-clear" aria-label="清空搜索" title="清空" onClick={clearAll}>
              <X aria-hidden="true" size={14} />
            </button>
          )}
        </div>
        <Button type="submit" variant="primary" className="cg-search-submit" loading={loading} icon={<Search aria-hidden="true" size={14} />}>
          搜索
        </Button>
      </form>

      <div className="cg-search-opts">
        <div className="cg-seg" role="group" aria-label="检索模式">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              className={cx('cg-seg-btn', mode === m.value && 'is-active')}
              aria-pressed={mode === m.value}
              title={m.hint}
              onClick={() => changeMode(m.value)}
            >
              {m.label}
            </button>
          ))}
        </div>
        <div className="cg-file-filter">
          <Filter size={12} aria-hidden="true" />
          <input
            className="input mono"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={file}
            onChange={(e) => setFile(e.target.value)}
            placeholder="限定路径，如 src/web 或 .ts"
            aria-label="限定路径过滤"
          />
        </div>
        <span className="cg-search-modehint">{currentModeHint}</span>
      </div>

      {loading && (
        <div className="cg-search-loading" role="status" aria-live="polite">
          <div className="cg-search-loading-line">
            <Loader2 size={13} className="spin" aria-hidden="true" />
            <span>正在索引中检索「{submitted?.q ?? query.trim()}」…</span>
          </div>
          <div className="cg-skel-row" aria-hidden="true" />
          <div className="cg-skel-row" aria-hidden="true" />
          <div className="cg-skel-row" aria-hidden="true" />
        </div>
      )}

      {!loading && error && <ErrorBanner message={error} onRetry={() => void runSearch()} />}

      {!loading && !error && !submitted && (
        <div className="cg-search-idle">
          <div>
            <CornerDownLeft size={14} aria-hidden="true" />
            <span>
              输入关键词后按 <kbd>Enter</kbd> 开始检索。索引会返回命中文件、行号与符号签名，Agent 也能通过同名工具获得同样的结果。
            </span>
          </div>
          {suggestions.length > 0 && (
            <div className="cg-suggest">
              <span className="cg-suggest-label">试试图谱里的高频符号</span>
              {suggestions.map((name) => (
                <button key={name} type="button" className="cg-chip" title={`搜索符号 ${name}`} onClick={() => pickSuggestion(name)}>
                  <Search size={10} aria-hidden="true" />
                  {name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!loading && !error && submitted && result && (
        <>
          <div className="cg-search-meta" role="status" aria-live="polite">
            <span>
              找到 <strong>{fmtInt(result.total)}</strong> 条
            </span>
            <i className="cg-search-meta-sep" aria-hidden="true" />
            <span className="mono">{result.tookMs} ms</span>
            <i className="cg-search-meta-sep" aria-hidden="true" />
            <span>
              已按{' '}
              <strong>
                {result.mode === 'text' && submitted.mode === 'auto'
                  ? '自动（符号优先 + 文本补充）'
                  : RESULT_MODE_LABEL[result.mode] ?? result.mode}
              </strong>{' '}
              检索
            </span>
            {submitted.file && (
              <>
                <i className="cg-search-meta-sep" aria-hidden="true" />
                <span>
                  路径含 <span className="mono cg-search-meta-file">{submitted.file}</span>
                </span>
              </>
            )}
            {result.total > shown && (
              <Badge variant={result.truncated ? 'warn' : 'outline'}>
                {result.truncated ? '结果已截断 · ' : ''}展示前 {shown} 条
              </Badge>
            )}
          </div>

          {result.results.length === 0 ? (
            <EmptyState
              compact
              icon={<FileSearch aria-hidden="true" size={22} />}
              title="没有找到匹配结果"
              description={
                submitted.file
                  ? `在限定路径「${submitted.file}」下没有命中。可以清空路径过滤、换个关键词，或改用文本模式再试。`
                  : '换个关键词试试，或切换检索模式 / 检查拼写后再搜一次。'
              }
              action={
                <div className="cg-empty-actions-row">
                  {mode !== 'text' && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<Search aria-hidden="true" size={12} />}
                      onClick={() => {
                        setMode('text');
                        void runSearch({ mode: 'text' });
                      }}
                    >
                      改用文本模式重试
                    </Button>
                  )}
                  {submitted.file && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setFile('');
                        void runSearch({ file: '' });
                      }}
                    >
                      清空路径过滤
                    </Button>
                  )}
                </div>
              }
            />
          ) : (
            <ul className="cg-search-results" aria-label="检索结果">
              {result.results.map((item, idx) => {
                const sig = item.symbol?.signature?.trim() ?? '';
                const primary = sig || (item.text ?? '').trim() || item.symbol?.name || '';
                const secondary =
                  sig && item.text && item.text.trim() && item.text.trim() !== sig ? item.text.trim() : '';
                const symbolName = item.symbol?.name ?? '';
                const showNameTag = !!symbolName && !primary.includes(symbolName);
                return (
                  <li
                    key={`${item.file}:${item.line}:${idx}`}
                    className="cg-result"
                    style={{ animationDelay: `${Math.min(idx, 8) * 22}ms` }}
                  >
                    <div className="cg-result-top">
                      <Badge
                        variant={KIND_VARIANT[item.kind] ?? 'neutral'}
                        className={cx('cg-kind-badge', `is-${item.kind}`)}
                      >
                        {KIND_LABEL[item.kind] ?? item.kind}
                      </Badge>
                      <span className="cg-result-loc mono" title={`${item.file}:${item.line}`}>
                        <span className="cg-result-file">{item.file}</span>
                        <span className="cg-result-line">:{item.line}</span>
                      </span>
                      {showNameTag && (
                        <span className="cg-result-tag is-name" title="符号名">
                          {symbolName}
                        </span>
                      )}
                      {item.symbol?.kind && <span className="cg-result-tag">{item.symbol.kind}</span>}
                      {item.symbol?.exported && (
                        <span className="cg-result-tag is-exported" title="已导出的符号">
                          exported
                        </span>
                      )}
                    </div>
                    <code className="cg-result-code">
                      <Highlighted text={primary} query={result.query || submitted.q} regexMode={regexMode} />
                    </code>
                    {secondary && (
                      <span className="cg-result-snippet">
                        <Highlighted text={secondary} query={result.query || submitted.q} regexMode={regexMode} />
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
