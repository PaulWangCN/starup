import { useCallback, useEffect, useState } from 'react';
import '../styles/insights.css';
import {
  Archive,
  Brain,
  Check,
  Eraser,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
} from 'lucide-react';
import { api, errMsg, type MemoryPayload } from '../api';
import type {
  MemoryArchiveEntry,
  MemoryCandidate,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemorySettings,
  MemoryStats,
} from '../types';
import { Badge, Button, Field, Input, Modal, Select, Switch, Textarea, EmptyState } from '../components/ui';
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

interface Draft {
  title: string;
  content: string;
  scope: MemoryScope;
  category: MemoryCategory;
  tags: string;
  pinned: boolean;
}
const EMPTY_DRAFT: Draft = { title: '', content: '', scope: 'project', category: 'convention', tags: '', pinned: false };

export function MemoryPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [candidates, setCandidates] = useState<MemoryCandidate[]>([]);
  const [archive, setArchive] = useState<MemoryArchiveEntry[]>([]);
  const [consolidating, setConsolidating] = useState(false);
  const [busyCandId, setBusyCandId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 候选 / 归档面板的加载状态：失败时用页内错误条提示（不标红主列表），并记录是否已完成过一次加载
  const [sideError, setSideError] = useState<string | null>(null);
  const [sideLoaded, setSideLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [category, setCategory] = useState('');
  const [enabledOnly, setEnabledOnly] = useState(false);

  const [maxInjected, setMaxInjected] = useState('6');
  const [maxChars, setMaxChars] = useState('3200');
  const [savingSettings, setSavingSettings] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<MemoryRecord | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const res = await api.getMemory({
        query: query.trim() || undefined,
        scope: scope || undefined,
        category: category || undefined,
        enabled: enabledOnly ? true : undefined,
      });
      setMemories(res.memories);
      setSettings(res.settings);
      setStats(res.stats);
      setMaxInjected(String(res.settings.maxInjected));
      setMaxChars(String(res.settings.maxChars));
      setError(null);
      // 候选 / 归档面板单独加载：失败不影响主列表，但必须让失败可见（分别提示，另一侧成功的仍正常展示）
      const [candRes, archRes] = await Promise.allSettled([api.getMemoryCandidates(), api.getMemoryArchive()]);
      const sideErrors: string[] = [];
      if (candRes.status === 'fulfilled') {
        setCandidates(candRes.value.candidates);
      } else {
        sideErrors.push(`候选记忆加载失败：${errMsg(candRes.reason, '请稍后重试')}`);
      }
      if (archRes.status === 'fulfilled') {
        setArchive(archRes.value.archive);
      } else {
        sideErrors.push(`归档记忆加载失败：${errMsg(archRes.reason, '请稍后重试')}`);
      }
      setSideError(sideErrors.length ? sideErrors.join('；') : null);
      setSideLoaded(true);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载长期记忆失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [query, scope, category, enabledOnly]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(false), 220);
    return () => window.clearTimeout(timer);
  }, [load]);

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
      title: m.title,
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
      title: draft.title.trim(),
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

  const remove = async (m: MemoryRecord) => {
    if (!window.confirm(`确定删除记忆「${m.title}」吗？删除后不再注入到任何对话。`)) return;
    setBusyId(m.id);
    try {
      await api.deleteMemory(m.id);
      toast.success('记忆已删除');
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '删除记忆失败'));
    } finally {
      setBusyId(null);
    }
  };

  const decideCandidate = async (c: MemoryCandidate, decision: 'promote' | 'dismiss') => {
    setBusyCandId(c.id);
    try {
      const res = await api.decideMemoryCandidate(c.id, decision, decision === 'promote' ? '用户手动采纳' : '用户手动忽略');
      toast.success(res.message || '候选已处理');
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '处理候选记忆失败'));
    } finally {
      setBusyCandId(null);
    }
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
    setBusyCandId(a.id);
    try {
      await api.restoreMemoryArchive(a.id);
      toast.success('已恢复到正式记忆');
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '恢复归档失败'));
    } finally {
      setBusyCandId(null);
    }
  };

  const deleteArchive = async (a: MemoryArchiveEntry) => {
    if (!window.confirm('确定永久删除这条归档记忆吗？')) return;
    setBusyCandId(a.id);
    try {
      await api.deleteMemoryArchive(a.id);
      toast.success('归档记忆已删除');
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '删除归档失败'));
    } finally {
      setBusyCandId(null);
    }
  };

  const headActions = (
    <>
      <Button variant="ghost" size="sm" icon={<Archive size={13} />} loading={consolidating} onClick={() => void consolidate()}>
        整理记忆
      </Button>
      <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
        刷新
      </Button>
      <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={openCreate}>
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
                  <Brain size={16} />
                </span>
                记忆
              </h2>
              <p className="embed-desc">
                团队长期记忆 · 跨会话复用：把项目约定、关键决策、偏好和踩坑经验记下来（一条一件事，200 字以内）。新会话首次生成一份固定记忆摘要注入系统提示；对话中出现「记住 / 以后 / 不要 / 必须」等信号词时，相关事实先进入候选，由 AI 裁决、24 小时内你可覆盖，超时未被覆盖才正式生效。
              </p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <header className="ins-head">
          <div>
            <div className="ins-eyebrow"><Brain size={13} /> 团队长期记忆 · 跨会话复用</div>
            <h1>记忆</h1>
            <p>把项目约定、关键决策、偏好和踩坑经验记下来（一条一件事，200 字以内）。新会话首次生成一份固定记忆摘要注入系统提示；对话中出现「记住 / 以后 / 不要 / 必须」等信号词时，相关事实先进入候选，由 AI 裁决、24 小时内你可覆盖，超时未被覆盖才正式生效。</p>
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
        <div className="ins-stat"><span className="ins-stat-label">待处理候选</span><strong>{stats?.candidates ?? '—'}</strong><span className="ins-stat-sub">来自对话信号词</span></div>
        <div className="ins-stat"><span className="ins-stat-label">已归档</span><strong>{stats?.archived ?? '—'}</strong><span className="ins-stat-sub">合并/超限的旧事实</span></div>
        <div className="ins-stat"><span className="ins-stat-label">被引用次数</span><strong>{stats?.totalUses ?? '—'}</strong><span className="ins-stat-sub">累计注入对话</span></div>
      </section>

      {settings && (
        <section className="ins-card ins-settings">
          <div className="ins-card-head">
            <div>
              <h2>注入与提炼设置</h2>
              <p>关闭「自动注入」后记忆只保留在库中，不再进入模型上下文；关闭「自动捕获候选」后仅保留你手动添加或 AI 通过 add_memory 工具写入的记忆。</p>
            </div>
          </div>
          <div className="ins-settings-grid">
            <label className="ins-switch-row">
              <Switch checked={settings.injectionEnabled} onChange={(v) => void patchSettings({ injectionEnabled: v })} label="自动注入记忆" />
              <div><strong>自动注入记忆</strong><span>每个新会话首次生成固定摘要（全局 + 当前项目，新条目优先、预算内展示），同会话内保持不变</span></div>
            </label>
            <label className="ins-switch-row">
              <Switch checked={settings.autoExtract} onChange={(v) => void patchSettings({ autoExtract: v })} label="自动捕获候选记忆" />
              <div><strong>自动捕获候选记忆</strong><span>用户消息命中触发词时只记录候选（不额外调用模型），由 AI 用 decide_memory_candidate 工具裁决，24 小时后未被覆盖才生效</span></div>
            </label>
            <div className="ins-limit-row">
              <Field label="每次最多注入" hint="1 ~ 60 条（每组取最新，全局最多 16、项目最多 12）">
                <Input value={maxInjected} onChange={(e) => setMaxInjected(e.target.value)} mono inputMode="numeric" />
              </Field>
              <Field label="注入字符预算" hint="400 ~ 24000 字符">
                <Input value={maxChars} onChange={(e) => setMaxChars(e.target.value)} mono inputMode="numeric" />
              </Field>
              <Button variant="secondary" icon={<Check size={14} />} loading={savingSettings} onClick={() => void saveLimitSettings()}>
                保存上限
              </Button>
            </div>
          </div>
        </section>
      )}

      <section className="ins-toolbar">
        <div className="ins-search">
          <Search size={14} aria-hidden="true" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索标题、内容或标签…" />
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
      </section>

      {sideLoaded && !sideError && (stats?.candidates ?? 0) > 0 && candidates.length === 0 && (
        <section className="ins-card" aria-label="候选记忆">
          <div className="ins-card-head">
            <div>
              <h2>候选记忆</h2>
              <p>
                统计显示有 {stats?.candidates} 条待处理候选，但候选列表返回 0 条（可能被筛选条件过滤或当前工作区无匹配）。点击右侧按钮重新加载；若仍为空，请检查候选接口返回。
              </p>
            </div>
            <Button variant="secondary" size="sm" icon={<RefreshCw size={13} />} onClick={() => void load(true)}>
              重新加载候选
            </Button>
          </div>
        </section>
      )}

      {candidates.length > 0 && (
        <section className="ins-card" aria-label="候选记忆">
          <div className="ins-card-head">
            <div>
              <h2>候选记忆</h2>
              <p>来自对话信号词的待定事实。点击「采纳」立即写入正式记忆，点击「忽略」丢弃；不处理时由 AI 在下次对话裁决，24 小时内你可以覆盖。</p>
            </div>
          </div>
          <div className="form-stack">
            {candidates.map((c) => (
              <div key={c.id} className="ins-switch-row" style={{ alignItems: 'center' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 4 }}>
                    <Badge variant="outline">{c.scope === 'project' ? '项目' : '全局'}</Badge>
                    {c.decision ? (
                      <Badge variant={c.decision === 'promote' ? 'warn' : 'neutral'}>
                        AI 建议：{c.decision === 'promote' ? '采纳' : '忽略'}
                      </Badge>
                    ) : (
                      <Badge variant="neutral">等待 AI 裁决</Badge>
                    )}
                    <span className="ins-mem-meta">来源 {c.src} · {relativeTime(c.createdAt)}</span>
                  </div>
                  <div>{c.text}</div>
                  {c.decision && c.decisionReason && <div className="ins-mem-meta">理由：{c.decisionReason}</div>}
                </div>
                {!c.decision && (
                  <div className="ins-mem-actions">
                    <button type="button" title="采纳为正式记忆" onClick={() => void decideCandidate(c, 'promote')} disabled={busyCandId === c.id}>
                      <Check size={13} />
                    </button>
                    <button type="button" title="忽略该候选" className="is-danger" onClick={() => void decideCandidate(c, 'dismiss')} disabled={busyCandId === c.id}>
                      <Eraser size={13} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {loading && !memories.length && !stats ? (
        <div className="ov-loading">正在加载记忆…</div>
      ) : memories.length === 0 ? (
        <EmptyState
          icon={<Brain size={22} />}
          title={query || scope || category || enabledOnly ? '没有符合条件的记忆' : '还没有长期记忆'}
          description={query || scope || category || enabledOnly ? '换个关键词或清除筛选条件试试。' : '添加团队约定、架构决策或踩坑经验，AI 下次对话时就会记住。'}
          action={<Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>添加第一条记忆</Button>}
        />
      ) : (
        <div className="ins-mem-grid">
          {memories.map((m) => (
            <article key={m.id} className={cx('ins-mem-card', !m.enabled && 'is-disabled', m.pinned && 'is-pinned')}>
              <div className="ins-mem-top">
                <div className="ins-mem-badges">
                  {m.pinned && <Badge variant="warn" icon={<Pin size={10} />}>置顶</Badge>}
                  <Badge variant="outline">{SCOPE_LABEL[m.scope] ?? m.scope}</Badge>
                  <Badge variant={m.category === 'pitfall' ? 'danger' : m.category === 'decision' ? 'purple' : 'neutral'}>
                    {CATEGORY_LABEL[m.category] ?? m.category}
                  </Badge>
                  {!m.enabled && <Badge variant="neutral">已停用</Badge>}
                </div>
                <Switch checked={m.enabled} disabled={busyId === m.id} onChange={(v) => void toggle(m, v)} label={`启用记忆 ${m.title}`} />
              </div>
              <h3>{m.title}</h3>
              <p className="ins-mem-content">{m.content}</p>
              {m.tags.length > 0 && (
                <div className="ins-mem-tags">{m.tags.map((t) => <span key={t}>#{t}</span>)}</div>
              )}
              <div className="ins-mem-foot">
                <span className="ins-mem-meta">
                  {SOURCE_LABEL[m.source] ?? m.source} · 引用 {m.useCount} 次{m.lastUsedAt ? ` · 最近 ${relativeTime(m.lastUsedAt)}` : ''}
                </span>
                <div className="ins-mem-actions">
                  <button type="button" title={m.pinned ? '取消置顶' : '置顶'} onClick={() => void togglePin(m)} disabled={busyId === m.id}>
                    <Pin size={13} />
                  </button>
                  <button type="button" title="编辑" onClick={() => openEdit(m)} disabled={busyId === m.id}>
                    <Pencil size={13} />
                  </button>
                  <button type="button" title="删除" className="is-danger" onClick={() => void remove(m)} disabled={busyId === m.id}>
                    <Eraser size={13} />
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
                  <button type="button" title="恢复为正式记忆" onClick={() => void restoreArchive(a)} disabled={busyCandId === a.id}>
                    <RotateCcw size={13} />
                  </button>
                  <button type="button" title="永久删除" className="is-danger" onClick={() => void deleteArchive(a)} disabled={busyCandId === a.id}>
                    <Eraser size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? '编辑记忆' : '添加长期记忆'}
        subtitle="一条记忆只写一件事：场景 + 结论 + 原因，200 字以内。写得越具体，AI 下次越容易正确复用。"
        width={620}
        footer={
          <>
            <Button onClick={() => setModalOpen(false)} disabled={saving}>取消</Button>
            <Button variant="primary" icon={<Sparkles size={14} />} loading={saving} onClick={() => void submit()}>
              {editing ? '保存修改' : '保存记忆'}
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="标题" htmlFor="mem-title" hint="可留空，默认取内容开头">
            <Input id="mem-title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="例如：接口错误统一返回 { error } 字段" maxLength={120} />
          </Field>
          <Field label="内容" htmlFor="mem-content" required hint={`写下事实本身、适用范围和原因，最多 200 字（当前 ${draft.content.trim().length} 字）。`}>
            <Textarea id="mem-content" rows={6} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} placeholder="具体约定 / 决策 / 踩坑经验与原因…" maxLength={200} />
          </Field>
          <div className="form-grid-2">
            <Field label="范围">
              <Select value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value as MemoryScope })}>
                {Object.entries(SCOPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label="类别">
              <Select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as MemoryCategory })}>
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
