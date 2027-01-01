import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type {
  KnowledgeDocStatus,
  KnowledgeDocumentDetailResponse,
  KnowledgeDocumentSummary,
  KnowledgeListResponse,
  KnowledgeSourceType,
} from '../types';
import { useToast } from '../components/ToastProvider';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  Input,
  Modal,
  Spinner,
  Textarea,
} from '../components/ui';
import { cx } from '../lib/cx';
import '../styles/knowledge.css';

type BadgeVariant = 'neutral' | 'accent' | 'success' | 'danger' | 'warn' | 'outline';

const DOC_STATUS_META: Record<KnowledgeDocStatus, { label: string; variant: BadgeVariant }> = {
  valid: { label: '有效', variant: 'success' },
  dead: { label: '死链', variant: 'danger' },
  changed: { label: '内容已变化', variant: 'warn' },
  unverified: { label: '未验证', variant: 'neutral' },
  manual_invalid: { label: '已标失效', variant: 'danger' },
};

const SOURCE_TYPE_META: Record<KnowledgeSourceType, { label: string; variant: BadgeVariant }> = {
  web: { label: '网络', variant: 'accent' },
  file: { label: '文件', variant: 'neutral' },
  manual: { label: '手动笔记', variant: 'outline' },
};

const STATUS_FILTERS: Array<{ value: '' | KnowledgeDocStatus; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'valid', label: '有效（valid）' },
  { value: 'dead', label: '死链（dead）' },
  { value: 'changed', label: '内容已变化（changed）' },
  { value: 'unverified', label: '未验证（unverified）' },
  { value: 'manual_invalid', label: '已标失效（manual_invalid）' },
];

const SOURCE_TYPE_FILTERS: Array<{ value: '' | KnowledgeSourceType; label: string }> = [
  { value: '', label: '全部来源' },
  { value: 'web', label: '网络检索（web）' },
  { value: 'file', label: '文件（file）' },
  { value: 'manual', label: '手动笔记（manual）' },
];

const PAGE_SIZE = 20;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtDateTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function docStatusMeta(status: KnowledgeDocStatus | string): { label: string; variant: BadgeVariant } {
  return DOC_STATUS_META[status as KnowledgeDocStatus] ?? { label: status, variant: 'neutral' };
}

function sourceTypeMeta(sourceType: KnowledgeSourceType | string): { label: string; variant: BadgeVariant } {
  return SOURCE_TYPE_META[sourceType as KnowledgeSourceType] ?? { label: sourceType, variant: 'neutral' };
}

function docDisplayTitle(doc: KnowledgeDocumentSummary): string {
  return doc.title || doc.url || doc.sourceRef || doc.id;
}

/** 来源值的中文展示（web 搜索来自引擎名，保持原样；file / manual 的来源字段是写入方标记）。 */
function sourceLabel(source: string): string {
  if (source === 'upload') return '附件上传';
  if (source === 'manual') return '手动录入';
  return source || '—';
}

export function KnowledgePage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [status, setStatus] = useState<'' | KnowledgeDocStatus>('');
  const [sourceType, setSourceType] = useState<'' | KnowledgeSourceType>('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<KnowledgeListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<KnowledgeDocumentDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<KnowledgeDocumentSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // 添加笔记（手动条目）：固定入口的弹窗表单，提交成功后清空筛选刷新列表。
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  // 详情正文续读（按 offset 读取下一段）。
  const [bodyMoreLoading, setBodyMoreLoading] = useState(false);

  const reqRef = useRef(0);
  const detailReqRef = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const reqId = ++reqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.listKnowledge({
          query: appliedQuery || undefined,
          sourceType: sourceType || undefined,
          status: status || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        if (reqId !== reqRef.current) return;
        setData(res);
        setError(null);
      } catch (e) {
        if (reqId !== reqRef.current) return;
        if (!silent) setError(errMsg(e, '加载知识库失败'));
        else toast.error(errMsg(e, '刷新知识库失败'));
      } finally {
        if (reqId === reqRef.current && !silent) setLoading(false);
      }
    },
    [appliedQuery, sourceType, status, offset, toast]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const reload = useCallback(
    async (silent = true) => {
      await load(silent);
    },
    [load]
  );

  const loadDetail = useCallback(async (id: string, silent = false) => {
    const reqId = ++detailReqRef.current;
    if (!silent) {
      setDetail(null);
      setDetailLoading(true);
    }
    setBodyMoreLoading(false);
    setDetailError(null);
    try {
      const res = await api.getKnowledgeDocument(id);
      if (reqId !== detailReqRef.current) return;
      setDetail(res);
    } catch (e) {
      if (reqId !== detailReqRef.current) return;
      setDetailError(errMsg(e, '加载文档详情失败'));
    } finally {
      if (reqId === detailReqRef.current) setDetailLoading(false);
    }
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    if (expandedId) await loadDetail(expandedId, true);
    setRefreshing(false);
  };

  const toggleExpand = (doc: KnowledgeDocumentSummary) => {
    if (expandedId === doc.id) {
      detailReqRef.current += 1;
      setExpandedId(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    setExpandedId(doc.id);
    void loadDetail(doc.id);
  };

  const submitSearch = () => {
    setOffset(0);
    setAppliedQuery(queryInput.trim());
  };

  const clearFilters = () => {
    setQueryInput('');
    setAppliedQuery('');
    setStatus('');
    setSourceType('');
    setOffset(0);
  };

  const applyDetailResponse = (id: string, res: KnowledgeDocumentDetailResponse | null | undefined) => {
    if (!res || !res.document) {
      void loadDetail(id, true);
      return;
    }
    setDetail(res);
    setDetailError(null);
  };

  const revalidateDoc = async (doc: KnowledgeDocumentSummary) => {
    const key = `revalidate:${doc.id}`;
    if (busy) return;
    setBusy(key);
    try {
      const res = await api.revalidateKnowledge(doc.id);
      if (expandedId === doc.id) applyDetailResponse(doc.id, res);
      toast.success(`已复核「${docDisplayTitle(doc)}」`);
      await reload(true);
    } catch (e) {
      toast.error(errMsg(e, '复核文档失败'));
    } finally {
      setBusy(null);
    }
  };

  const toggleDocStatus = async (doc: KnowledgeDocumentSummary) => {
    const key = `doc:${doc.id}`;
    if (busy) return;
    const next: 'valid' | 'manual_invalid' = doc.status === 'manual_invalid' ? 'valid' : 'manual_invalid';
    setBusy(key);
    try {
      const res = await api.setKnowledgeStatus(doc.id, next);
      if (expandedId === doc.id) applyDetailResponse(doc.id, res);
      toast.success(next === 'valid' ? `已恢复「${docDisplayTitle(doc)}」为有效` : `已把「${docDisplayTitle(doc)}」标为失效`);
      await reload(true);
    } catch (e) {
      toast.error(errMsg(e, next === 'valid' ? '恢复文档失败' : '标记失效失败'));
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    const doc = pendingDelete;
    if (!doc || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.deleteKnowledge(doc.id);
      if (doc.id === expandedId) {
        detailReqRef.current += 1;
        setExpandedId(null);
        setDetail(null);
        setDetailError(null);
      }
      setPendingDelete(null);
      toast.success(res.deleted ? `已删除文档「${docDisplayTitle(doc)}」` : `文档「${docDisplayTitle(doc)}」已不存在`);
      // 删除后当前页可能已空，回退到上一页
      if (data && data.documents.length <= 1 && offset > 0) setOffset(Math.max(0, offset - PAGE_SIZE));
      else await reload(true);
    } catch (e) {
      setDeleteError(errMsg(e, '删除文档失败'));
    } finally {
      setDeleting(false);
    }
  };

  const loadMoreBody = async () => {
    if (!detail || bodyMoreLoading) return;
    const id = detail.document.id;
    if (expandedId !== id) return;
    setBodyMoreLoading(true);
    try {
      const res = await api.getKnowledgeDocument(id, { offset: detail.body.length });
      setDetail((prev) =>
        prev && prev.document.id === id
          ? {
              ...prev,
              document: res.document ?? prev.document,
              body: prev.body + res.body,
              bodyTruncated: res.bodyTruncated,
              totalChars: res.totalChars,
            }
          : prev,
      );
    } catch (e) {
      toast.error(errMsg(e, '读取更多正文失败'));
    } finally {
      setBodyMoreLoading(false);
    }
  };

  const openNoteModal = () => {
    setNoteTitle('');
    setNoteContent('');
    setNoteError(null);
    setNoteOpen(true);
  };

  const submitNote = async () => {
    if (noteSaving) return;
    if (!noteContent.trim()) {
      setNoteError('笔记内容不能为空');
      return;
    }
    setNoteSaving(true);
    setNoteError(null);
    try {
      const res = await api.addKnowledgeNote({ title: noteTitle.trim() || undefined, content: noteContent });
      setNoteOpen(false);
      setNoteTitle('');
      setNoteContent('');
      toast.success(`已添加笔记「${docDisplayTitle(res.document)}」`);
      // 清空筛选回到第一页，保证新笔记出现在列表顶部。
      if (filtered) clearFilters();
      else if (offset !== 0) setOffset(0);
      else await reload(true);
    } catch (e) {
      setNoteError(errMsg(e, '添加笔记失败'));
    } finally {
      setNoteSaving(false);
    }
  };

  const total = data?.total ?? 0;
  const documents = data?.documents ?? [];
  const rangeFrom = total === 0 ? 0 : offset + 1;
  const rangeTo = offset + documents.length;
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;
  const filtered = !!appliedQuery || !!status || !!sourceType;

  const headActions = (
    <Button
      variant="ghost"
      size="sm"
      icon={<RefreshCw aria-hidden="true" size={13} className={cx(refreshing && 'spin')} />}
      onClick={() => void refresh()}
    >
      刷新
    </Button>
  );

  return (
    <div className={cx(!embedded && 'page', 'kb-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="kb-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <BookmarkCheck aria-hidden="true" size={16} />
                </span>
                知识库
              </h2>
              <p className="embed-desc">
                统一知识库：联网搜索沉淀的网页、附件与手工条目。可按标题、摘要、URL 与正文检索，查看每篇文档状态（有效 / 死链 / 内容已变化 / 未验证 / 手动失效），并按需复核、标失效或删除。
              </p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <div className="page-head">
          <div className="page-head-main">
            <div className="page-title-row">
              <span className="page-title-icon" aria-hidden="true">
                <BookmarkCheck aria-hidden="true" size={18} />
              </span>
              <h1 className="page-title">知识库</h1>
            </div>
            <p className="page-desc">
              统一知识库：联网搜索沉淀的网页、附件与手工条目。可按标题、摘要、URL 与正文检索，查看每篇文档状态（有效 / 死链 / 内容已变化 / 未验证 / 手动失效），并按需复核、标失效或删除。
            </p>
          </div>
          <div className="page-actions">{headActions}</div>
        </div>
      )}

      <div className="kb-toolbar" role="search">
        <div className="kb-search">
          <Search size={14} aria-hidden="true" />
          <input
            className="kb-search-input"
            type="search"
            aria-label="按关键词搜索知识库"
            placeholder="按标题、摘要、URL 或正文搜索…"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitSearch();
            }}
            spellCheck={false}
          />
        </div>
        <select
          className="kb-select"
          aria-label="按来源类型筛选"
          value={sourceType}
          onChange={(e) => {
            setOffset(0);
            setSourceType(e.target.value as '' | KnowledgeSourceType);
          }}
        >
          {SOURCE_TYPE_FILTERS.map((f) => (
            <option key={f.value || 'all'} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <select
          className="kb-select"
          aria-label="按状态筛选"
          value={status}
          onChange={(e) => {
            setOffset(0);
            setStatus(e.target.value as '' | KnowledgeDocStatus);
          }}
        >
          {STATUS_FILTERS.map((f) => (
            <option key={f.value || 'all'} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <Button variant="secondary" size="sm" icon={<Search aria-hidden="true" size={13} />} onClick={submitSearch}>
          搜索
        </Button>
        {filtered && (
          <button type="button" className="kb-clear" onClick={clearFilters}>
            清除筛选
          </button>
        )}
        <Button variant="secondary" size="sm" icon={<Plus aria-hidden="true" size={13} />} onClick={openNoteModal}>
          添加笔记
        </Button>
        <span className="kb-total">
          共 {total} 条{filtered ? '（已筛选）' : ''}
        </span>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {loading && !data ? (
        <div className="kb-loading" aria-busy="true">
          <Spinner size={16} />
          <span>正在读取知识库…</span>
        </div>
      ) : documents.length === 0 ? (
        <EmptyState
          icon={<BookmarkCheck aria-hidden="true" size={24} />}
          title={filtered ? '没有匹配的知识条目' : '知识库还是空的'}
          description={
            filtered
              ? '换个关键词、来源类型或状态再试，或清除筛选查看全部条目。'
              : '对话或任务里的 web_search 命中结果后，网页会沉淀到这里；也可以把对话中的文本附件「存入知识库」，或点「添加笔记」手动录入。'
          }
          action={
            filtered ? (
              <Button variant="secondary" size="sm" onClick={clearFilters}>
                清除筛选
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="kb-list" role="list" aria-label="知识库文档">
            {documents.map((doc) => {
              const statusMeta = docStatusMeta(doc.status);
              const typeMeta = sourceTypeMeta(doc.sourceType);
              const isExpanded = expandedId === doc.id;
              const invalid = doc.status === 'manual_invalid';
              const revalidating = busy === `revalidate:${doc.id}`;
              const toggling = busy === `doc:${doc.id}`;
              const title = docDisplayTitle(doc);
              const expired = doc.expiresAt > 0 && doc.expiresAt <= Date.now();
              return (
                <div key={doc.id} className={cx('kb-card', isExpanded && 'is-expanded')} role="listitem">
                  <div className="kb-card-head">
                    <button
                      type="button"
                      className="kb-card-toggle"
                      aria-expanded={isExpanded}
                      aria-label={isExpanded ? '收起详情' : '查看详情'}
                      title={isExpanded ? '收起详情' : '查看详情'}
                      onClick={() => toggleExpand(doc)}
                    >
                      {isExpanded ? <ChevronDown aria-hidden="true" size={15} /> : <ChevronRight aria-hidden="true" size={15} />}
                    </button>
                    <div className="kb-card-main">
                      <div className="kb-card-title-row">
                        <span className="kb-query" title={title}>
                          {title}
                        </span>
                        <Badge variant={typeMeta.variant}>{typeMeta.label}</Badge>
                        <Badge variant={statusMeta.variant} dot>
                          {statusMeta.label}
                        </Badge>
                      </div>
                      <div className="kb-meta">
                        <span>
                          来源 <strong>{sourceLabel(doc.source)}</strong>
                        </span>
                        <span>更新 {fmtDateTime(doc.updatedAt)}</span>
                        {doc.bodyChars > 0 && <span>正文 {doc.bodyChars} 字</span>}
                        {doc.url && <span className="kb-meta-ref" title={doc.url}>链接 {doc.url}</span>}
                        {!doc.url && doc.sourceRef && (
                          <span className="kb-meta-ref" title={doc.sourceRef}>
                            {doc.sourceType === 'file' ? '附件引用' : '引用'} {doc.sourceRef}
                          </span>
                        )}
                        {doc.publishedAt && <span>发布 {doc.publishedAt}</span>}
                        {doc.expiresAt > 0 && (
                          <span className={cx(expired && 'is-expired')}>
                            {expired ? '已过期' : `有效期至 ${fmtDateTime(doc.expiresAt)}`}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="kb-card-actions">
                      <button type="button" className="kb-link-btn" onClick={() => toggleExpand(doc)}>
                        {isExpanded ? '收起' : '查看'}
                      </button>
                      {doc.sourceType === 'web' && (
                        <button
                          type="button"
                          className="kb-link-btn"
                          disabled={revalidating || !!busy}
                          onClick={() => void revalidateDoc(doc)}
                          title="重新检查链接可用性与内容变化"
                        >
                          <RefreshCw aria-hidden="true" size={12} className={cx(revalidating && 'spin')} />
                          {revalidating ? '复核中…' : '复核'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={cx('kb-link-btn', invalid ? 'is-ok' : 'is-warn')}
                        disabled={toggling || !!busy}
                        onClick={() => void toggleDocStatus(doc)}
                      >
                        {invalid ? <RotateCcw aria-hidden="true" size={12} /> : <ShieldOff aria-hidden="true" size={12} />}
                        {invalid ? '恢复' : '标失效'}
                      </button>
                      <button
                        type="button"
                        className="kb-link-btn is-danger"
                        disabled={deleting}
                        onClick={() => {
                          setDeleteError(null);
                          setPendingDelete(doc);
                        }}
                      >
                        <Trash2 aria-hidden="true" size={12} />
                        删除
                      </button>
                    </div>
                  </div>
                  {isExpanded && (
                    <div className="kb-detail">
                      {detailLoading && (!detail || detail.document.id !== doc.id) ? (
                        <div className="kb-detail-loading" aria-busy="true">
                          <Spinner size={14} />
                          <span>正在读取文档详情…</span>
                        </div>
                      ) : detailError && (!detail || detail.document.id !== doc.id) ? (
                        <div className="kb-detail-error" role="alert">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span>{detailError}</span>
                          <Button variant="secondary" size="sm" onClick={() => void loadDetail(doc.id)}>
                            重试
                          </Button>
                        </div>
                      ) : detail && detail.document.id === doc.id ? (
                        <>
                          <div className="kb-detail-meta">
                            <span>最近使用 {fmtDateTime(detail.document.lastUsedAt)}</span>
                            <span>最近验证 {fmtDateTime(detail.document.lastCheckedAt)}</span>
                            <span>创建 {fmtDateTime(detail.document.createdAt)}</span>
                            <span>
                              文档 ID <code className="mono">{detail.document.id}</code>
                            </span>
                          </div>
                          {detail.document.url && (
                            <a
                              className="kb-doc-link"
                              href={detail.document.url}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {detail.document.url}
                              <ExternalLink size={11} aria-hidden="true" />
                            </a>
                          )}
                          {detail.body ? (
                            <div className="kb-body">
                              <pre className="kb-body-text">{detail.body}</pre>
                              <div className="kb-body-more">
                                {detail.bodyTruncated ? (
                                  <>
                                    <span>
                                      仅显示正文前 {detail.body.length} 字，共 {detail.totalChars} 字（未显示完）
                                    </span>
                                    <button
                                      type="button"
                                      className="kb-link-btn"
                                      disabled={bodyMoreLoading}
                                      onClick={() => void loadMoreBody()}
                                    >
                                      {bodyMoreLoading ? '读取中…' : '读取更多'}
                                    </button>
                                  </>
                                ) : (
                                  <span>
                                    已显示全部正文（{detail.totalChars} 字）
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="kb-detail-empty">该文档暂无正文</div>
                          )}
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {total > documents.length && (
            <div className="kb-pager">
              <span className="kb-pager-info">
                第 {rangeFrom}–{rangeTo} 条 / 共 {total} 条
              </span>
              <div className="kb-pager-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canPrev}
                  onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                >
                  上一页
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canNext}
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  下一页
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={!!pendingDelete}
        title="删除知识文档"
        description={
          pendingDelete
            ? `将删除「${docDisplayTitle(pendingDelete)}」及其正文文件与查询关联，删除后无法恢复，下次搜索会重新请求上游。`
            : undefined
        }
        confirmLabel="删除文档"
        danger
        loading={deleting}
        error={deleteError}
        onClose={() => {
          if (deleting) return;
          setPendingDelete(null);
          setDeleteError(null);
        }}
        onConfirm={() => void confirmDelete()}
      />

      <Modal
        open={noteOpen}
        onClose={() => {
          if (noteSaving) return;
          setNoteOpen(false);
          setNoteError(null);
        }}
        title="添加笔记"
        subtitle="手动录入一条知识（manual 来源）：标题可选，缺省取正文首行；正文可被全文检索。"
        width={620}
        footer={
          <>
            <Button onClick={() => setNoteOpen(false)} disabled={noteSaving}>
              取消
            </Button>
            <Button variant="primary" icon={<Plus aria-hidden="true" size={14} />} loading={noteSaving} onClick={() => void submitNote()}>
              保存笔记
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="标题" htmlFor="kb-note-title" hint="可选；留空则取正文首行（最多 40 字）">
            <Input
              id="kb-note-title"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="例如：发布流程注意事项"
              maxLength={120}
            />
          </Field>
          <Field
            label="正文"
            htmlFor="kb-note-content"
            required
            hint={`纯文本，最多 200KB 字符（当前 ${noteContent.trim().length} 字）；内容会被全文索引并可被检索。`}
          >
            <Textarea
              id="kb-note-content"
              rows={10}
              value={noteContent}
              onChange={(e) => setNoteContent(e.target.value)}
              placeholder="写下要长期记住的知识、结论或步骤…"
            />
          </Field>
          {noteError && <div className="inline-error">{noteError}</div>}
        </div>
      </Modal>
    </div>
  );
}
