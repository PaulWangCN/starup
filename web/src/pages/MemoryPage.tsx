import { useCallback, useEffect, useState } from 'react';
import '../styles/insights.css';
import {
  Brain,
  Check,
  Eraser,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { api, errMsg, type MemoryPayload } from '../api';
import type {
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

export function MemoryPage() {
  const toast = useToast();
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    if (!Number.isInteger(n) || n < 1 || n > 30) {
      toast.error('每次注入条数需为 1 ~ 30 的整数');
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
    if (!draft.title.trim()) {
      setFormError('请填写记忆标题');
      return;
    }
    if (!draft.content.trim()) {
      setFormError('请填写记忆内容');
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

  return (
    <div className="ins-page">
      <header className="ins-head">
        <div>
          <div className="ins-eyebrow"><Brain size={13} /> 团队长期记忆 · 跨会话复用</div>
          <h1>记忆</h1>
          <p>把项目约定、关键决策、偏好和踩坑经验记下来。每次对话会把相关记忆注入系统提示，AI 也会在合适时机自动提炼值得长期保留的事实。</p>
        </div>
        <div className="ins-head-actions">
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
          <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={openCreate}>
            添加记忆
          </Button>
        </div>
      </header>

      {error && (
        <div className="ov-error" role="alert">
          {error}
          <button type="button" onClick={() => void load(false)}>重试</button>
        </div>
      )}

      <section className="ins-stats" aria-label="记忆概览">
        <div className="ins-stat"><span className="ins-stat-label">全部记忆</span><strong>{stats?.total ?? '—'}</strong><span className="ins-stat-sub">已启用 {stats?.enabled ?? 0}</span></div>
        <div className="ins-stat"><span className="ins-stat-label">置顶</span><strong>{stats?.pinned ?? '—'}</strong><span className="ins-stat-sub">始终优先注入</span></div>
        <div className="ins-stat"><span className="ins-stat-label">AI 自动提炼</span><strong>{stats?.autoCount ?? '—'}</strong><span className="ins-stat-sub">共 {stats?.total ?? 0} 条</span></div>
        <div className="ins-stat"><span className="ins-stat-label">被引用次数</span><strong>{stats?.totalUses ?? '—'}</strong><span className="ins-stat-sub">累计注入对话</span></div>
      </section>

      {settings && (
        <section className="ins-card ins-settings">
          <div className="ins-card-head">
            <div>
              <h2>注入与提炼设置</h2>
              <p>关闭「自动注入」后记忆只保留在库中，不再进入模型上下文；关闭「自动提炼」后仅保留你手动添加或工具写入的记忆。</p>
            </div>
          </div>
          <div className="ins-settings-grid">
            <label className="ins-switch-row">
              <Switch checked={settings.injectionEnabled} onChange={(v) => void patchSettings({ injectionEnabled: v })} label="自动注入记忆" />
              <div><strong>自动注入记忆</strong><span>对话开始时按相关性挑选已启用记忆，注入系统提示</span></div>
            </label>
            <label className="ins-switch-row">
              <Switch checked={settings.autoExtract} onChange={(v) => void patchSettings({ autoExtract: v })} label="自动提炼记忆" />
              <div><strong>自动提炼记忆</strong><span>对话达到一定轮次后，让模型总结值得长期保留的约定与决策</span></div>
            </label>
            <div className="ins-limit-row">
              <Field label="每次最多注入" hint="1 ~ 30 条，置顶优先">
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

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? '编辑记忆' : '添加长期记忆'}
        subtitle="一条记忆只写一件事：场景 + 结论 + 原因。写得越具体，AI 下次越容易正确复用。"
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
          <Field label="标题" htmlFor="mem-title" required>
            <Input id="mem-title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="例如：接口错误统一返回 { error } 字段" maxLength={120} />
          </Field>
          <Field label="内容" htmlFor="mem-content" required hint="写下事实本身、适用范围和原因，避免只写「按约定执行」这类模糊描述。">
            <Textarea id="mem-content" rows={6} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} placeholder="具体约定 / 决策 / 踩坑经验与原因…" maxLength={4000} />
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
