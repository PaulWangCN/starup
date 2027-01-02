import { useCallback, useEffect, useRef, useState } from 'react';
import '../styles/insights.css';
import {
  Archive,
  ArrowDownWideNarrow,
  ArrowUpDown,
  ArrowUpNarrowWide,
  Brain,
  Check,
  Eraser,
  Loader2,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { api, errMsg, type MemoryPayload, type MemorySort } from '../api';
import type {
  MemoryArchiveEntry,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemorySettings,
  MemoryStats,
} from '../types';
import { Badge, Button, ConfirmDialog, Field, Input, Modal, Select, Switch, Textarea, EmptyState } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { cx } from '../lib/cx';
import { relativeTime } from '../lib/format';

const SCOPE_LABEL: Record<MemoryScope, string> = {
  user: '用户偏好',
  project: '项目约定',
  reference: '参考资料',
  session: '会话经验',
};
const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  preference: '偏好',
  convention: '约定',
  decision: '决策',
  pitfall: '踩坑',
  fact: '事实',
  reference: '参考',
};
const SOURCE_LABEL: Record<string, string> = { manual: '手动添加', auto: 'AI 自动提炼', tool: '工具写入' };

/** 列表排序三态循环：默认（置顶 → 更新时间新到旧）→ 引用次数从高到低 → 从低到高 → 回到默认。 */
type SortState = MemorySort | null;
type SortKey = 'default' | MemorySort;
const SORT_CYCLE: readonly SortState[] = [null, 'uses_desc', 'uses_asc'];
const SORT_TEXT: Record<SortKey, string> = {
  default: '默认排序',
  uses_desc: '引用最多优先',
  uses_asc: '引用最少优先',
};
/** 按钮 title / aria-label 用的完整说法：默认态注明默认规则，非默认态写明引用次数方向。 */
const SORT_DESC: Record<SortKey, string> = {
  default: '默认排序（置顶 → 最近更新）',
  uses_desc: '引用次数从高到低',
  uses_asc: '引用次数从低到高',
};
const sortKeyOf = (sort: SortState): SortKey => sort ?? 'default';
function nextSortOf(sort: SortState): SortState {
  return SORT_CYCLE[(SORT_CYCLE.indexOf(sort) + 1) % SORT_CYCLE.length];
}

interface Draft {
  content: string;
  scope: MemoryScope;
  category: MemoryCategory;
  tags: string;
  pinned: boolean;
}
const EMPTY_DRAFT: Draft = { content: '', scope: 'project', category: 'convention', tags: '', pinned: false };

/** 待确认的删除目标：正式记忆（不再注入）或归档记忆（永久删除）。 */
type DeleteTarget =
  | { kind: 'memory'; id: string; summary: string }
  | { kind: 'archive'; id: string; summary: string };
/** 记忆没有独立标题：确认框与无障碍标签统一用内容摘要指代一条记忆。 */
function contentSummary(content: string, max = 22): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function MemoryPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [archive, setArchive] = useState<MemoryArchiveEntry[]>([]);
  const [consolidating, setConsolidating] = useState(false);
  const [busyArchiveId, setBusyArchiveId] = useState<string | null>(null);
  // 删除正式记忆 / 永久删除归档：统一用 ConfirmDialog（原生 confirm 在 Electron 桌面端不可用）。
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 归档面板的加载状态：失败时用页内错误条提示（不标红主列表）
  const [sideError, setSideError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [category, setCategory] = useState('');
  const [enabledOnly, setEnabledOnly] = useState(false);
  // 排序是页面级 UI 状态（进入页面为默认态），不属于筛选条件：不进入 filterLabel，「清除筛选」不重置它
  const [sort, setSort] = useState<SortState>(null);

  const [maxInjected, setMaxInjected] = useState('6');
  const [maxChars, setMaxChars] = useState('3200');
  const [savingSettings, setSavingSettings] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<MemoryRecord | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadSeq = useRef(0);
  // silent：不进入「搜索中」态（不置灰已有列表）；reportError：silent 时是否仍显示错误条（默认跟随 !silent）。
  const load = useCallback(async (silent = false, reportError = !silent) => {
    const seq = ++loadSeq.current;
    try {
      if (!silent) setLoading(true);
      const res = await api.getMemory({
        query: query.trim() || undefined,
        scope: scope || undefined,
        category: category || undefined,
        enabled: enabledOnly ? true : undefined,
        sort: sort ?? undefined,
      });
      // 搜索/筛选连续触发时丢弃过期响应，避免旧结果覆盖新结果
      if (seq !== loadSeq.current) return;
      setMemories(res.memories);
      setSettings(res.settings);
      setStats(res.stats);
      setMaxInjected(String(res.settings.maxInjected));
      setMaxChars(String(res.settings.maxChars));
      setError(null);
      // 归档面板单独加载：失败不影响主列表，但必须让失败可见
      try {
        const archRes = await api.getMemoryArchive();
        if (seq !== loadSeq.current) return;
        setArchive(archRes.archive);
        setSideError(null);
      } catch (e) {
        if (seq === loadSeq.current) setSideError(`归档记忆加载失败：${errMsg(e, '请稍后重试')}`);
      }
    } catch (e) {
      if (seq === loadSeq.current && reportError) setError(errMsg(e, '加载长期记忆失败'));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [query, scope, category, enabledOnly, sort]);

  const searchTimer = useRef<number | null>(null);
  // 搜索词/筛选走 220ms 防抖（合并连续输入）；排序切换是明确的点击意图，跳过防抖立即拉取。
  // 依赖数组里只有 [load, sort]：排序变化时上一次 effect 的 cleanup 先清掉待触发的防抖定时器，
  // 再进入本分支立即 load —— 每次点击排序只发一次请求，不会与防抖叠加成两次。
  // 排序切换走静默刷新（silent=true）：不把已有列表置灰闪烁，但失败仍显示错误条。
  const appliedSort = useRef<SortState>(sort);
  useEffect(() => {
    if (appliedSort.current !== sort) {
      appliedSort.current = sort;
      void load(true, true);
      return;
    }
    searchTimer.current = window.setTimeout(() => void load(false), 220);
    return () => {
      if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    };
  }, [load, sort]);

  // 回车立即搜索：跳过剩余防抖等待
  const searchNow = () => {
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    void load(false);
  };

  const trimmedQuery = query.trim();
  const hasFilter = Boolean(trimmedQuery || scope || category || enabledOnly);
  const filterLabel = [
    trimmedQuery ? `搜索 “${trimmedQuery}”` : '',
    scope ? `范围 ${SCOPE_LABEL[scope as MemoryScope] ?? scope}` : '',
    category ? `类别 ${CATEGORY_LABEL[category as MemoryCategory] ?? category}` : '',
    enabledOnly ? '只看已启用' : '',
  ].filter(Boolean).join(' · ');
  const sortKey = sortKeyOf(sort);
  const nextSortKey = sortKeyOf(nextSortOf(sort));
  const SortIcon = sort === 'uses_desc' ? ArrowDownWideNarrow : sort === 'uses_asc' ? ArrowUpNarrowWide : ArrowUpDown;
  // 首次加载用骨架，之后的条件变更只做轻量提示（不闪掉已有列表）
  const firstLoad = loading && !stats && memories.length === 0;
  const searching = loading && !firstLoad;

  const clearFilters = () => {
    setQuery('');
    setScope('');
    setCategory('');
    setEnabledOnly(false);
  };

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const patchSettings = async (patch: Partial<MemorySettings>) => {
    try {
      const res = await api.updateMemorySettings(patch);
      setSettings(res.settings);
    } catch (e) {
      toast.error(errMsg(e, '保存记忆设置失败'));
      await load(true);
    }
  };

  const saveLimitSettings = async () => {
    const n = Number(maxInjected);
    const c = Number(maxChars);
    if (!Number.isInteger(n) || n < 1 || n > 60) {
      toast.error('每次注入条数需为 1 ~ 60 的整数');
      return;
    }
    if (!Number.isInteger(c) || c < 400 || c > 24000) {
      toast.error('注入字符预算需为 400 ~ 24000 的整数');
      return;
    }
    setSavingSettings(true);
    try {
      const res = await api.updateMemorySettings({ maxInjected: n, maxChars: c });
      setSettings(res.settings);
      toast.success('记忆注入设置已保存');
    } catch (e) {
      toast.error(errMsg(e, '保存记忆设置失败'));
    } finally {
      setSavingSettings(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setFormError(null);
    setModalOpen(true);
  };
  const openEdit = (m: MemoryRecord) => {
    setEditing(m);
    setDraft({
      content: m.content,
      scope: m.scope,
      category: m.category,
      tags: m.tags.join('、'),
      pinned: m.pinned,
    });
    setFormError(null);
    setModalOpen(true);
  };

  const submit = async () => {
    if (!draft.content.trim()) {
      setFormError('请填写记忆内容');
      return;
    }
    if (draft.content.trim().length > 200) {
      setFormError('单条记忆不能超过 200 字，请拆成多条事实分别保存');
      return;
    }
    const payload: MemoryPayload = {
      content: draft.content.trim(),
      scope: draft.scope,
      category: draft.category,
      tags: draft.tags.split(/[、,，\s]+/).map((t) => t.trim()).filter(Boolean),
      pinned: draft.pinned,
    };
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        await api.updateMemory(editing.id, payload);
        toast.success('记忆已更新');
      } else {
        await api.createMemory(payload);
        toast.success('已添加到长期记忆');
      }
      setModalOpen(false);
      await load(true);
    } catch (e) {
      setFormError(errMsg(e, '保存记忆失败'));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (m: MemoryRecord, enabled: boolean) => {
    setBusyId(m.id);
    try {
      await api.updateMemory(m.id, { enabled });
      setMemories((list) => list.map((x) => (x.id === m.id ? { ...x, enabled } : x)));
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '切换记忆状态失败'));
    } finally {
      setBusyId(null);
    }
  };

  const togglePin = async (m: MemoryRecord) => {
    setBusyId(m.id);
    try {
      await api.updateMemory(m.id, { pinned: !m.pinned });
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '切换置顶失败'));
    } finally {
      setBusyId(null);
    }
  };

  const askRemove = (m: MemoryRecord) => {
    if (deleteLoading) return;
    setDeleteError(null);
    setDeleteTarget({ kind: 'memory', id: m.id, summary: contentSummary(m.content) });
  };

  const consolidate = async () => {
    setConsolidating(true);
    try {
      const res = await api.consolidateMemory();
      toast.success(`整理完成：合并重复 ${res.result.merged} 条，归档 ${res.result.archived} 条`);
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '整理记忆失败'));
    } finally {
      setConsolidating(false);
    }
  };

  const restoreArchive = async (a: MemoryArchiveEntry) => {
    setBusyArchiveId(a.id);
    try {
      await api.restoreMemoryArchive(a.id);
      toast.success('已恢复到正式记忆');
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '恢复归档失败'));
    } finally {
      setBusyArchiveId(null);
    }
  };

  const askDeleteArchive = (a: MemoryArchiveEntry) => {
    if (deleteLoading) return;
    setDeleteError(null);
    setDeleteTarget({ kind: 'archive', id: a.id, summary: contentSummary(a.content) });
  };

  const closeDelete = () => {
    if (deleteLoading) return;
    setDeleteTarget(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteLoading) return;
    const target = deleteTarget;
    setDeleteLoading(true);
    setDeleteError(null);
    if (target.kind === 'memory') setBusyId(target.id);
    else setBusyArchiveId(target.id);
    try {
      if (target.kind === 'memory') {
        await api.deleteMemory(target.id);
        toast.success('记忆已删除');
      } else {
        await api.deleteMemoryArchive(target.id);
        toast.success('归档记忆已删除');
      }
      setDeleteTarget(null);
      await load(true);
    } catch (e) {
      const msg = errMsg(e, target.kind === 'memory' ? '删除记忆失败' : '删除归档失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleteLoading(false);
      if (target.kind === 'memory') setBusyId(null);
      else setBusyArchiveId(null);
    }
  };

  const headActions = (
    <>
      <Button variant="ghost" size="sm" icon={<Archive aria-hidden="true" size={13} />} loading={consolidating} onClick={() => void consolidate()}>
        整理记忆
      </Button>
      <Button variant="ghost" size="sm" icon={<RefreshCw aria-hidden="true" size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
        刷新
      </Button>
      <Button variant="primary" size="sm" icon={<Plus aria-hidden="true" size={14} />} onClick={openCreate}>
        添加记忆
      </Button>
    </>
  );

  return (
    <div className={cx('ins-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="ins-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <Brain aria-hidden="true" size={16} />
                </span>
                记忆
              </h2>
              <p className="embed-desc">
                团队长期记忆 · 跨会话复用：把项目约定、关键决策、偏好和踩坑经验记下来（一条一件事，200 字以内）。新会话首次生成一份固定记忆摘要注入系统提示；对话中确认的事实由 AI 通过 memory 工具写入正式记忆。
              </p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <header className="ins-head">
          <div>
            <div className="ins-eyebrow"><Brain aria-hidden="true" size={13} /> 团队长期记忆 · 跨会话复用</div>
            <h1>记忆</h1>
            <p>把项目约定、关键决策、偏好和踩坑经验记下来（一条一件事，200 字以内）。新会话首次生成一份固定记忆摘要注入系统提示；对话中确认的事实由 AI 通过 memory 工具写入正式记忆。</p>
          </div>
          <div className="ins-head-actions">{headActions}</div>
        </header>
      )}

      {error && (
        <div className="ov-error" role="alert">
          {error}
          <button type="button" onClick={() => void load(false)}>重试</button>
        </div>
      )}

      {sideError && (
        <div className="ov-error" role="alert">
          {sideError}
          <button type="button" onClick={() => void load(true)}>重试</button>
        </div>
      )}

      <section className="ins-stats" aria-label="记忆概览">
        <div className="ins-stat"><span className="ins-stat-label">全部记忆</span><strong>{stats?.total ?? '—'}</strong><span className="ins-stat-sub">已启用 {stats?.enabled ?? 0}</span></div>
        <div className="ins-stat"><span className="ins-stat-label">已归档</span><strong>{stats?.archived ?? '—'}</strong><span className="ins-stat-sub">合并/超限的旧事实</span></div>
        <div className="ins-stat"><span className="ins-stat-label">被引用次数</span><strong>{stats?.totalUses ?? '—'}</strong><span className="ins-stat-sub">累计注入对话</span></div>
      </section>

      {settings && (
        <section className="ins-card ins-settings">
          <div className="ins-card-head">
            <div>
              <h2>注入与提炼设置</h2>
              <p>关闭「自动注入」后记忆只保留在库中，不再进入模型上下文；新记忆来自你手动添加或 AI 通过 add_memory 工具写入。</p>
            </div>
          </div>
          <div className="ins-settings-grid">
            <label className="ins-switch-row">
              <Switch checked={settings.injectionEnabled} onChange={(v) => void patchSettings({ injectionEnabled: v })} label="自动注入记忆" />
              <div><strong>自动注入记忆</strong><span>每个新会话首次生成固定摘要（全局 + 当前项目，新条目优先、预算内展示），同会话内保持不变</span></div>
            </label>
            <div className="ins-limit-row">
              <Field label="每次最多注入" hint="1 ~ 60 条（每组取最新，全局最多 16、项目最多 12）">
                <Input value={maxInjected} onChange={(e) => setMaxInjected(e.target.value)} mono inputMode="numeric" aria-label="每次最多注入" />
              </Field>
              <Field label="注入字符预算" hint="400 ~ 24000 字符">
                <Input value={maxChars} onChange={(e) => setMaxChars(e.target.value)} mono inputMode="numeric" aria-label="注入字符预算" />
              </Field>
              <Button variant="secondary" icon={<Check aria-hidden="true" size={14} />} loading={savingSettings} onClick={() => void saveLimitSettings()}>
                保存上限
              </Button>
            </div>
          </div>
        </section>
      )}

      <section className="ins-toolbar">
        <div className={cx('ins-search', query && 'has-clear')}>
          <Search size={14} aria-hidden="true" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) searchNow();
            }}
            placeholder="搜索内容或标签…"
            aria-label="搜索记忆内容或标签"
            spellCheck={false}
          />
          {query && (
            <button type="button" className="search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
              <X aria-hidden="true" size={13} />
            </button>
          )}
        </div>
        <Select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="按范围筛选">
          <option value="">全部范围</option>
          {Object.entries(SCOPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <Select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="按类别筛选">
          <option value="">全部类别</option>
          {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <label className="ins-check">
          <input type="checkbox" checked={enabledOnly} onChange={(e) => setEnabledOnly(e.target.checked)} /> 只看已启用
        </label>
        <Button
          variant="secondary"
          size="sm"
          className={cx('ins-sort-btn', sort !== null && 'is-active')}
          icon={<SortIcon aria-hidden="true" size={13} />}
          ariaLabel={`排序：${SORT_DESC[sortKey]}，点击切换为${SORT_DESC[nextSortKey]}`}
          title={`排序：${SORT_DESC[sortKey]} · 点击切换为${SORT_DESC[nextSortKey]}`}
          onClick={() => setSort(nextSortOf(sort))}
        >
          {SORT_TEXT[sortKey]}
        </Button>
      </section>

      {!firstLoad && (hasFilter || searching) && (
        <div className={cx('ins-mem-result', searching && 'is-searching')} role="status" aria-live="polite">
          {searching ? (
            <><Loader2 size={13} className="spin" aria-hidden="true" /> 搜索中…</>
          ) : (
            <>
              <Search size={13} aria-hidden="true" />
              <span>{filterLabel} · 命中 {memories.length} 条</span>
              <button type="button" className="ins-mem-result-clear" onClick={clearFilters}>清除筛选</button>
            </>
          )}
        </div>
      )}

      {firstLoad ? (
        <div className="ov-loading">正在加载记忆…</div>
      ) : memories.length === 0 ? (
        searching ? (
          <div className="ov-loading"><Loader2 size={15} className="spin" aria-hidden="true" /> 搜索中…</div>
        ) : (
          <EmptyState
            icon={<Brain aria-hidden="true" size={22} />}
            title={hasFilter ? '没有符合条件的记忆' : '还没有长期记忆'}
            description={hasFilter ? '换个关键词或清除筛选条件试试。' : '添加团队约定、架构决策或踩坑经验，AI 下次对话时就会记住。'}
            action={
              <>
                {hasFilter && (
                  <Button variant="secondary" icon={<X aria-hidden="true" size={14} />} onClick={clearFilters}>清除筛选</Button>
                )}
                <Button variant="primary" icon={<Plus aria-hidden="true" size={14} />} onClick={openCreate}>添加第一条记忆</Button>
              </>
            }
          />
        )
      ) : (
        <div className={cx('ins-mem-grid', searching && 'is-searching')}>
          {memories.map((m) => (
            <article key={m.id} className={cx('ins-mem-card', !m.enabled && 'is-disabled', m.pinned && 'is-pinned')}>
              <div className="ins-mem-top">
                <div className="ins-mem-badges">
                  {m.pinned && <Badge variant="warn" icon={<Pin aria-hidden="true" size={10} />}>置顶</Badge>}
                  <Badge variant="outline">{SCOPE_LABEL[m.scope] ?? m.scope}</Badge>
                  <Badge variant={m.category === 'pitfall' ? 'danger' : m.category === 'decision' ? 'purple' : 'neutral'}>
                    {CATEGORY_LABEL[m.category] ?? m.category}
                  </Badge>
                  {!m.enabled && <Badge variant="neutral">已停用</Badge>}
                </div>
                <Switch checked={m.enabled} disabled={busyId === m.id} onChange={(v) => void toggle(m, v)} label={`启用记忆 ${contentSummary(m.content)}`} />
              </div>
              <p className="ins-mem-content">{m.content}</p>
              {m.tags.length > 0 && (
                <div className="ins-mem-tags">{m.tags.map((t) => <span key={t}>#{t}</span>)}</div>
              )}
              <div className="ins-mem-foot">
                <span className="ins-mem-meta">
                  {SOURCE_LABEL[m.source] ?? m.source} · 引用 {m.useCount} 次{m.lastUsedAt ? ` · 最近 ${relativeTime(m.lastUsedAt)}` : ''}
                </span>
                <div className="ins-mem-actions">
                  <button type="button" title={m.pinned ? '取消置顶' : '置顶'} aria-label={m.pinned ? `取消置顶：${contentSummary(m.content)}` : `置顶：${contentSummary(m.content)}`} onClick={() => void togglePin(m)} disabled={busyId === m.id}>
                    <Pin size={13} aria-hidden="true" />
                  </button>
                  <button type="button" title="编辑" aria-label={`编辑记忆：${contentSummary(m.content)}`} onClick={() => openEdit(m)} disabled={busyId === m.id}>
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                  <button type="button" title="删除" aria-label={`删除记忆：${contentSummary(m.content)}`} className="is-danger" onClick={() => askRemove(m)} disabled={busyId === m.id}>
                    <Eraser size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {archive.length > 0 && (
        <details className="ins-card" aria-label="归档记忆">
          <summary style={{ cursor: 'pointer' }}>
            <strong>归档记忆（{archive.length}）</strong>
            <span className="ins-mem-meta"> · 整理时被合并或超出单组上限（60 条）的旧事实，不再注入也不参与检索；可恢复或永久删除</span>
          </summary>
          <div className="form-stack" style={{ marginTop: 12 }}>
            {archive.map((a) => (
              <div key={a.id} className="ins-switch-row" style={{ alignItems: 'center' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="ins-mem-meta">
                    {CATEGORY_LABEL[a.category] ?? a.category} · {a.reason} · 归档于 {relativeTime(a.archivedAt)}
                  </div>
                  <div>{a.content}</div>
                </div>
                <div className="ins-mem-actions">
                  <button type="button" title="恢复为正式记忆" aria-label={`恢复为正式记忆：${contentSummary(a.content)}`} onClick={() => void restoreArchive(a)} disabled={busyArchiveId === a.id}>
                    <RotateCcw size={13} aria-hidden="true" />
                  </button>
                  <button type="button" title="永久删除" aria-label={`永久删除归档记忆：${contentSummary(a.content)}`} className="is-danger" onClick={() => askDeleteArchive(a)} disabled={busyArchiveId === a.id}>
                    <Eraser size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget?.kind === 'archive' ? '永久删除这条归档记忆？' : '删除这条记忆？'}
        description={
          deleteTarget?.kind === 'archive'
            ? `将永久删除归档记忆「${deleteTarget.summary}」，删除后无法恢复。`
            : deleteTarget
              ? `将删除记忆「${deleteTarget.summary}」，删除后不再注入到任何对话。`
              : undefined
        }
        confirmLabel={deleteTarget?.kind === 'archive' ? '永久删除' : '删除记忆'}
        cancelLabel="保留"
        danger
        loading={deleteLoading}
        error={deleteError}
        onClose={closeDelete}
        onConfirm={() => void confirmDelete()}
      />

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? '编辑记忆' : '添加长期记忆'}
        subtitle="一条记忆只写一件事：场景 + 结论 + 原因，200 字以内。写得越具体，AI 下次越容易正确复用。"
        width={620}
        footer={
          <>
            <Button onClick={() => setModalOpen(false)} disabled={saving}>取消</Button>
            <Button variant="primary" icon={<Sparkles aria-hidden="true" size={14} />} loading={saving} onClick={() => void submit()}>
              {editing ? '保存修改' : '保存记忆'}
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="内容" htmlFor="mem-content" required hint={`写下事实本身、适用范围和原因，最多 200 字（当前 ${draft.content.trim().length} 字）。`}>
            <Textarea id="mem-content" rows={6} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} placeholder="具体约定 / 决策 / 踩坑经验与原因…" maxLength={200} />
          </Field>
          <div className="form-grid-2">
            <Field label="范围">
              <Select value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value as MemoryScope })} aria-label="记忆范围">
                {Object.entries(SCOPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label="类别">
              <Select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as MemoryCategory })} aria-label="记忆类别">
                {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="标签" htmlFor="mem-tags" hint="用逗号、顿号或空格分隔，例如：api、错误码、rest">
            <Input id="mem-tags" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} placeholder="api、错误码" />
          </Field>
          <label className="ins-switch-row ins-switch-inline">
            <Switch checked={draft.pinned} onChange={(v) => setDraft({ ...draft, pinned: v })} label="置顶记忆" />
            <div><strong>置顶这条记忆</strong><span>置顶记忆会优先被注入，适合必须始终遵守的约定</span></div>
          </label>
          {formError && <div className="inline-error">{formError}</div>}
        </div>
      </Modal>
    </div>
  );
}
