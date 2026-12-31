import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type {
  SearchCacheDetailResponse,
  SearchCacheEntryStatus,
  SearchCacheEntrySummary,
  SearchCacheItem,
  SearchCacheItemStatus,
  SearchCacheListResponse,
} from '../types';
import { useToast } from '../components/ToastProvider';
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, Spinner } from '../components/ui';
import { cx } from '../lib/cx';
import '../styles/search-cache.css';

type BadgeVariant = 'neutral' | 'accent' | 'success' | 'danger' | 'warn' | 'outline';

const ENTRY_STATUS_META: Record<SearchCacheEntryStatus, { label: string; variant: BadgeVariant }> = {
  valid: { label: '有效', variant: 'success' },
  stale: { label: '已过期', variant: 'warn' },
  manual_invalid: { label: '已标失效', variant: 'danger' },
};

const ITEM_STATUS_META: Record<SearchCacheItemStatus, { label: string; variant: BadgeVariant }> = {
  valid: { label: '有效', variant: 'success' },
  dead: { label: '死链', variant: 'danger' },
  changed: { label: '内容已变化', variant: 'warn' },
  unverified: { label: '未验证', variant: 'neutral' },
  manual_invalid: { label: '已标失效', variant: 'danger' },
};

const STATUS_FILTERS: Array<{ value: '' | SearchCacheEntryStatus; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'valid', label: '有效（valid）' },
  { value: 'stale', label: '已过期（stale）' },
  { value: 'manual_invalid', label: '已标失效（manual_invalid）' },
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

function entryStatusMeta(status: SearchCacheEntryStatus | string): { label: string; variant: BadgeVariant } {
  return ENTRY_STATUS_META[status as SearchCacheEntryStatus] ?? { label: status, variant: 'neutral' };
}

function itemStatusMeta(status: SearchCacheItemStatus | string): { label: string; variant: BadgeVariant } {
  return ITEM_STATUS_META[status as SearchCacheItemStatus] ?? { label: status, variant: 'neutral' };
}

export function SearchCachePage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [status, setStatus] = useState<'' | SearchCacheEntryStatus>('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<SearchCacheListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SearchCacheDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<SearchCacheEntrySummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const reqRef = useRef(0);
  const detailReqRef = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const reqId = ++reqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.listSearchCache({
          query: appliedQuery || undefined,
          status: status || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        if (reqId !== reqRef.current) return;
        setData(res);
        setError(null);
      } catch (e) {
        if (reqId !== reqRef.current) return;
        if (!silent) setError(errMsg(e, '加载搜索缓存失败'));
        else toast.error(errMsg(e, '刷新搜索缓存失败'));
      } finally {
        if (reqId === reqRef.current && !silent) setLoading(false);
      }
    },
    [appliedQuery, status, offset, toast]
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

  const loadDetail = useCallback(
    async (id: string, silent = false) => {
      const reqId = ++detailReqRef.current;
      if (!silent) {
        setDetail(null);
        setDetailLoading(true);
      }
      setDetailError(null);
      try {
        const res = await api.getSearchCacheEntry(id);
        if (reqId !== detailReqRef.current) return;
        setDetail(res);
      } catch (e) {
        if (reqId !== detailReqRef.current) return;
        setDetailError(errMsg(e, '加载缓存详情失败'));
      } finally {
        if (reqId === detailReqRef.current) setDetailLoading(false);
      }
    },
    []
  );

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    if (expandedId) await loadDetail(expandedId, true);
    setRefreshing(false);
  };

  const toggleExpand = (entry: SearchCacheEntrySummary) => {
    if (expandedId === entry.id) {
      detailReqRef.current += 1;
      setExpandedId(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    setExpandedId(entry.id);
    void loadDetail(entry.id);
  };

  const submitSearch = () => {
    setOffset(0);
    setAppliedQuery(queryInput.trim());
  };

  const clearFilters = () => {
    setQueryInput('');
    setAppliedQuery('');
    setStatus('');
    setOffset(0);
  };

  const changeStatus = (next: '' | SearchCacheEntryStatus) => {
    setOffset(0);
    setStatus(next);
  };

  const applyDetailResponse = (id: string, res: SearchCacheDetailResponse | null | undefined) => {
    if (!res || !res.entry) {
      void loadDetail(id, true);
      return;
    }
    setDetail(res);
    setDetailError(null);
  };

  const revalidateEntry = async (entry: SearchCacheEntrySummary) => {
    const key = `revalidate:${entry.id}`;
    if (busy) return;
    setBusy(key);
    try {
      const res = await api.revalidateSearchCache(entry.id);
      if (expandedId === entry.id) applyDetailResponse(entry.id, res);
      toast.success(`已复核「${entry.query}」`);
      await reload(true);
    } catch (e) {
      toast.error(errMsg(e, '复核缓存失败'));
    } finally {
      setBusy(null);
    }
  };

  const toggleEntryStatus = async (entry: SearchCacheEntrySummary) => {
    const key = `entry:${entry.id}`;
    if (busy) return;
    const next: 'valid' | 'manual_invalid' = entry.status === 'manual_invalid' ? 'valid' : 'manual_invalid';
    setBusy(key);
    try {
      const res = await api.setSearchCacheStatus(entry.id, next);
      if (expandedId === entry.id) applyDetailResponse(entry.id, res);
      toast.success(next === 'valid' ? `已恢复「${entry.query}」为有效` : `已把「${entry.query}」标为失效`);
      await reload(true);
    } catch (e) {
      toast.error(errMsg(e, next === 'valid' ? '恢复缓存失败' : '标记失效失败'));
    } finally {
      setBusy(null);
    }
  };

  const toggleItemStatus = async (entry: SearchCacheEntrySummary, item: SearchCacheItem) => {
    const key = `item:${item.id}`;
    if (busy) return;
    const next: 'valid' | 'manual_invalid' = item.status === 'manual_invalid' ? 'valid' : 'manual_invalid';
    setBusy(key);
    try {
      const res = await api.setSearchCacheItemStatus(item.id, next);
      applyDetailResponse(entry.id, res);
      toast.success(next === 'valid' ? '已恢复该结果项' : '已把该结果项标为失效');
      await reload(true);
    } catch (e) {
      toast.error(errMsg(e, next === 'valid' ? '恢复结果项失败' : '标记结果项失败'));
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    const entry = pendingDelete;
    if (!entry || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.deleteSearchCacheEntry(entry.id);
      if (entry.id === expandedId) {
        detailReqRef.current += 1;
        setExpandedId(null);
        setDetail(null);
        setDetailError(null);
      }
      setPendingDelete(null);
      toast.success(res.deleted ? `已删除缓存「${entry.query}」` : `缓存「${entry.query}」已不存在`);
      // 删除后当前页可能已空，回退到上一页
      if (data && data.entries.length <= 1 && offset > 0) setOffset(Math.max(0, offset - PAGE_SIZE));
      else await reload(true);
    } catch (e) {
      setDeleteError(errMsg(e, '删除缓存失败'));
    } finally {
      setDeleting(false);
    }
  };

  const total = data?.total ?? 0;
  const entries = data?.entries ?? [];
  const rangeFrom = total === 0 ? 0 : offset + 1;
  const rangeTo = offset + entries.length;
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;
  const filtered = !!appliedQuery || !!status;

  const headActions = (
    <Button
      variant="ghost"
      size="sm"
      icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />}
      onClick={() => void refresh()}
    >
      刷新
    </Button>
  );

  return (
    <div className={cx(!embedded && 'page', 'sc-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="sc-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <BookmarkCheck size={16} />
                </span>
                搜索缓存
              </h2>
              <p className="embed-desc">
                联网搜索的本地缓存：同一查询在 TTL 内直接复用结果集，减少上游请求。可查看每条缓存及其结果项状态（有效 / 死链 / 内容已变化 / 未验证 / 手动失效），并按需复核、标失效或删除。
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
                <BookmarkCheck size={18} />
              </span>
              <h1 className="page-title">搜索缓存</h1>
            </div>
            <p className="page-desc">
              联网搜索的本地缓存：同一查询在 TTL 内直接复用结果集，减少上游请求。可查看每条缓存及其结果项状态（有效 / 死链 / 内容已变化 / 未验证 / 手动失效），并按需复核、标失效或删除。
            </p>
          </div>
          <div className="page-actions">{headActions}</div>
        </div>
      )}

      <div className="sc-toolbar" role="search">
        <div className="sc-search">
          <Search size={14} aria-hidden="true" />
          <input
            className="sc-search-input"
            type="search"
            aria-label="按查询词搜索缓存"
            placeholder="按查询词搜索缓存…"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitSearch();
            }}
            spellCheck={false}
          />
        </div>
        <select
          className="sc-select"
          aria-label="按状态筛选"
          value={status}
          onChange={(e) => changeStatus(e.target.value as '' | SearchCacheEntryStatus)}
        >
          {STATUS_FILTERS.map((f) => (
            <option key={f.value || 'all'} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <Button variant="secondary" size="sm" icon={<Search size={13} />} onClick={submitSearch}>
          搜索
        </Button>
        {filtered && (
          <button type="button" className="sc-clear" onClick={clearFilters}>
            清除筛选
          </button>
        )}
        <span className="sc-total">
          共 {total} 条{filtered ? '（已筛选）' : ''}
        </span>
      </div>

      {error && (
        <ErrorBanner message={error} onRetry={() => void load()} />
      )}

      {loading && !data ? (
        <div className="sc-loading" aria-busy="true">
          <Spinner size={16} />
          <span>正在读取搜索缓存…</span>
        </div>
      ) : entries.length === 0 ? (
        <EmptyState
          icon={<BookmarkCheck size={24} />}
          title={filtered ? '没有匹配的缓存条目' : '还没有搜索缓存'}
          description={
            filtered
              ? '换个查询词或状态再试，或清除筛选查看全部缓存。'
              : '对话或任务里的 web_search 命中缓存后，这里会出现对应的结果集；也可以先到「设置 → 联网搜索」运行一次测试搜索。'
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
          <div className="sc-list" role="list" aria-label="搜索缓存条目">
            {entries.map((entry) => {
              const statusMeta = entryStatusMeta(entry.status);
              const isExpanded = expandedId === entry.id;
              const invalid = entry.status === 'manual_invalid';
              const revalidating = busy === `revalidate:${entry.id}`;
              const toggling = busy === `entry:${entry.id}`;
              return (
                <div key={entry.id} className={cx('sc-card', isExpanded && 'is-expanded')} role="listitem">
                  <div className="sc-card-head">
                    <button
                      type="button"
                      className="sc-card-toggle"
                      aria-expanded={isExpanded}
                      aria-label={isExpanded ? '收起详情' : '查看详情'}
                      title={isExpanded ? '收起详情' : '查看详情'}
                      onClick={() => toggleExpand(entry)}
                    >
                      {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </button>
                    <div className="sc-card-main">
                      <div className="sc-card-title-row">
                        <span className="sc-query" title={entry.query}>
                          {entry.query}
                        </span>
                        <Badge variant={statusMeta.variant} dot>
                          {statusMeta.label}
                        </Badge>
                      </div>
                      <div className="sc-meta">
                        <span>
                          来源 <strong>{entry.provider}</strong>
                        </span>
                        <span>创建 {fmtDateTime(entry.createdAt)}</span>
                        <span>
                          有效 {entry.validCount} / {entry.resultCount} 条
                        </span>
                        {entry.site && <span>站点 {entry.site}</span>}
                        {entry.freshness && <span>时效 {entry.freshness}</span>}
                      </div>
                    </div>
                    <div className="sc-card-actions">
                      <button type="button" className="sc-link-btn" onClick={() => toggleExpand(entry)}>
                        {isExpanded ? '收起' : '查看'}
                      </button>
                      <button
                        type="button"
                        className="sc-link-btn"
                        disabled={revalidating || !!busy}
                        onClick={() => void revalidateEntry(entry)}
                        title="重新检查链接可用性与内容变化"
                      >
                        <RefreshCw size={12} className={cx(revalidating && 'spin')} />
                        {revalidating ? '复核中…' : '复核'}
                      </button>
                      <button
                        type="button"
                        className={cx('sc-link-btn', invalid ? 'is-ok' : 'is-warn')}
                        disabled={toggling || !!busy}
                        onClick={() => void toggleEntryStatus(entry)}
                      >
                        {invalid ? <RotateCcw size={12} /> : <ShieldOff size={12} />}
                        {invalid ? '恢复' : '标失效'}
                      </button>
                      <button
                        type="button"
                        className="sc-link-btn is-danger"
                        disabled={deleting}
                        onClick={() => {
                          setDeleteError(null);
                          setPendingDelete(entry);
                        }}
                      >
                        <Trash2 size={12} />
                        删除
                      </button>
                    </div>
                  </div>
                  {isExpanded && (
                    <div className="sc-detail">
                      {detailLoading && (!detail || detail.entry.id !== entry.id) ? (
                        <div className="sc-detail-loading" aria-busy="true">
                          <Spinner size={14} />
                          <span>正在读取缓存详情…</span>
                        </div>
                      ) : detailError && (!detail || detail.entry.id !== entry.id) ? (
                        <div className="sc-detail-error" role="alert">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span>{detailError}</span>
                          <Button variant="secondary" size="sm" onClick={() => void loadDetail(entry.id)}>
                            重试
                          </Button>
                        </div>
                      ) : detail && detail.entry.id === entry.id ? (
                        <>
                          <div className="sc-detail-meta">
                            <span>最近命中 {fmtDateTime(detail.entry.lastHitAt)}</span>
                            <span>最近验证 {fmtDateTime(detail.entry.lastVerifiedAt)}</span>
                            <span>过期时间 {fmtDateTime(detail.entry.expiresAt)}</span>
                            <span>
                              缓存 ID <code className="mono">{detail.entry.id}</code>
                            </span>
                          </div>
                          {detail.items.length === 0 ? (
                            <div className="sc-detail-empty">该缓存没有结果项</div>
                          ) : (
                            <ul className="sc-items">
                              {detail.items.map((item) => {
                                const itemMeta = itemStatusMeta(item.status);
                                const itemInvalid = item.status === 'manual_invalid';
                                const itemBusy = busy === `item:${item.id}`;
                                return (
                                  <li key={item.id} className={cx('sc-item', `is-${item.status}`)}>
                                    <div className="sc-item-head">
                                      <span className="sc-item-rank">{item.rank}</span>
                                      <Badge variant={itemMeta.variant} dot>
                                        {itemMeta.label}
                                      </Badge>
                                      <a
                                        className="sc-item-title"
                                        href={item.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={item.title || item.url}
                                      >
                                        <span>{item.title || item.url}</span>
                                        <ExternalLink size={11} aria-hidden="true" />
                                      </a>
                                    </div>
                                    <div className="sc-item-url mono" title={item.url}>
                                      {item.url}
                                    </div>
                                    {item.snippet && <p className="sc-item-snippet">{item.snippet}</p>}
                                    <div className="sc-item-foot">
                                      <span>来源 {item.source || '—'}</span>
                                      <span>最后检查 {fmtDateTime(item.lastCheckedAt)}</span>
                                      {item.publishedAt && <span>发布 {item.publishedAt}</span>}
                                      <button
                                        type="button"
                                        className={cx('sc-link-btn', itemInvalid ? 'is-ok' : 'is-warn')}
                                        disabled={itemBusy || !!busy}
                                        onClick={() => void toggleItemStatus(entry, item)}
                                      >
                                        {itemInvalid ? <RotateCcw size={12} /> : <ShieldOff size={12} />}
                                        {itemBusy ? '处理中…' : itemInvalid ? '恢复' : '标失效'}
                                      </button>
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {total > entries.length && (
            <div className="sc-pager">
              <span className="sc-pager-info">
                第 {rangeFrom}–{rangeTo} 条 / 共 {total} 条
              </span>
              <div className="sc-pager-actions">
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
        title="删除缓存条目"
        description={
          pendingDelete
            ? `将删除查询「${pendingDelete.query}」的缓存结果集（${pendingDelete.resultCount} 条结果项）及其正文文件，删除后下次搜索会重新请求上游。`
            : undefined
        }
        confirmLabel="删除缓存"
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
    </div>
  );
}
