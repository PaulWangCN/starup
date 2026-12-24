import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/skills.css';
import {
  Activity,
  BookOpen,
  ChevronRight,
  Copy,
  FileCode2,
  Globe2,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { Skill } from '../types';
import { useInvalidate } from '../lib/events';
import { copyText } from '../lib/clipboard';
import { useToast } from '../components/ToastProvider';
import { SkillEditorModal } from '../components/skills/SkillEditorModal';
import {
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  EmptyState,
  ErrorBanner,
  IconButton,
  Spinner,
  Switch,
} from '../components/ui';
import { cx } from '../lib/cx';

type SkillTab = 'all' | 'public' | 'normal';

const TABS: Array<{ id: SkillTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'public', label: '公共 Skills' },
  { id: 'normal', label: '私有 Skills' },
];

const SCOPE_META = {
  public: { label: '公共', icon: <Globe2 size={11} aria-hidden="true" /> },
  normal: { label: '私有', icon: <Layers size={11} aria-hidden="true" /> },
} as const;

function formatLastUsed(ts: number | null, short = false): string {
  if (!ts) return '从未调用';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return short && d.getFullYear() === new Date().getFullYear() ? `${date} ${time}` : `${d.getFullYear()}-${date} ${time}`;
}

export function SkillsPage() {
  const toast = useToast();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<SkillTab>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState<Set<string>>(() => new Set());
  const togglingRef = useRef<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Skill | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<Skill | null>(null);
  const [editorScope, setEditorScope] = useState<'public' | 'normal'>('normal');
  const reqRef = useRef(0);

  const load = useCallback(async (silent: boolean) => {
    const reqId = ++reqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await api.listSkills();
      if (reqId !== reqRef.current) return;
      setSkills(res.skills);
      setError(null);
    } catch (e) {
      if (reqId !== reqRef.current) return;
      setError(errMsg(e, '加载 Skills 失败'));
    } finally {
      if (reqId === reqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    return () => {
      reqRef.current++;
    };
  }, [load]);

  useInvalidate(
    ['skills'],
    () => {
      void load(true);
    },
    400,
  );

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const publicSkills = useMemo(() => skills.filter((s) => s.scope === 'public'), [skills]);
  const normalSkills = useMemo(() => skills.filter((s) => s.scope !== 'public'), [skills]);
  const enabledCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills]);
  const totalCalls = useMemo(() => skills.reduce((sum, s) => sum + (s.callCount || 0), 0), [skills]);
  const publicEnabled = useMemo(() => publicSkills.filter((s) => s.enabled).length, [publicSkills]);
  const normalEnabled = useMemo(() => normalSkills.filter((s) => s.enabled).length, [normalSkills]);
  const selected = useMemo(() => skills.find((s) => s.id === selectedId) ?? null, [skills, selectedId]);

  const tabCounts: Record<SkillTab, number> = {
    all: skills.length,
    public: publicSkills.length,
    normal: normalSkills.length,
  };

  const baseSkills = tab === 'public' ? publicSkills : tab === 'normal' ? normalSkills : skills;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return baseSkills;
    return baseSkills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        (s.description ?? '').toLowerCase().includes(q) ||
        (s.path ?? '').toLowerCase().includes(q),
    );
  }, [baseSkills, query]);

  const setBusy = (id: string, busy: boolean) => {
    if (busy) togglingRef.current.add(id);
    else togglingRef.current.delete(id);
    setToggling(new Set(togglingRef.current));
  };

  const toggleSkill = async (skill: Skill, next: boolean) => {
    if (togglingRef.current.has(skill.id)) return;
    const prev = skill;
    setBusy(skill.id, true);
    // 乐观更新
    setSkills((list) => list.map((s) => (s.id === skill.id ? { ...s, enabled: next, effective: next } : s)));
    try {
      const res = await api.toggleSkill(skill.id, next);
      setSkills((list) => list.map((s) => (s.id === res.skill.id ? res.skill : s)));
      const kind = skill.scope === 'public' ? '公共 Skill' : '私有 Skill';
      toast.success(
        next
          ? skill.scope === 'public'
            ? `已启用公共 Skill「${res.skill.name}」，将自动下发到全部 Agent`
            : `已启用${kind}「${res.skill.name}」`
          : skill.scope === 'public'
            ? `已停用公共 Skill「${res.skill.name}」，已从全部 Agent 移除`
            : `已停用${kind}「${res.skill.name}」`,
      );
    } catch (e) {
      // 失败回滚
      setSkills((list) => list.map((s) => (s.id === prev.id ? prev : s)));
      toast.error(errMsg(e, next ? '启用 Skill 失败' : '停用 Skill 失败'));
    } finally {
      setBusy(skill.id, false);
    }
  };

  const copy = async (text: string, okMsg: string) => {
    const ok = await copyText(text);
    if (ok) toast.success(okMsg);
    else toast.error('复制失败，请手动选择文本复制');
  };

  const openCreate = () => {
    setEditingSkill(null);
    setEditorScope(tab === 'public' ? 'public' : 'normal');
    setEditorOpen(true);
  };

  const openEdit = (skill: Skill) => {
    setEditingSkill(skill);
    setEditorScope(skill.scope);
    setEditorOpen(true);
  };

  const handleSaved = (saved: Skill, created: boolean) => {
    setSkills((prev) => {
      const exists = prev.some((s) => s.id === saved.id);
      return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
    });
    if (created) setTab(saved.scope);
    void load(true);
  };

  const requestDelete = (skill: Skill) => {
    setDeleteError(null);
    setDeleting(skill);
  };

  const closeDelete = () => {
    if (deleteBusy) return;
    setDeleting(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const target = deleting;
    try {
      await api.deleteSkill(target.id);
      toast.success(`已删除 Skill「${target.name}」`);
      setDeleting(null);
      setSkills((list) => list.filter((s) => s.id !== target.id));
      setSelectedId((cur) => (cur === target.id ? null : cur));
    } catch (e) {
      const msg = errMsg(e, '删除 Skill 失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleteBusy(false);
    }
  };

  const q = query.trim();
  const tabLabel = tab === 'public' ? '公共 Skills' : tab === 'normal' ? '私有 Skills' : 'Skills';

  const tabDescription =
    tab === 'public' ? (
      <>
        <Globe2 size={13} aria-hidden="true" />
        <span>
          公共 Skill 全局启用时<strong>自动下发到全部 Agent</strong>，无需逐个勾选；停用后对所有 Agent 不可见、不可调用。
        </span>
      </>
    ) : tab === 'normal' ? (
      <>
        <Layers size={13} aria-hidden="true" />
        <span>
          私有 Skill 需要在 Agent 中<strong>勾选且全局启用</strong>时才生效；新建 Agent 默认勾选全部已启用的私有 Skill。
        </span>
      </>
    ) : (
      <>
        <Sparkles size={13} aria-hidden="true" />
        <span>
          公共 Skill 全局启用后自动下发到全部 Agent；私有 Skill 按需分配给 Agent。两类 Skill 都支持一键启停、创建与手动编辑。
        </span>
      </>
    );

  return (
    <div className="page skills-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Sparkles size={20} />
            </span>
            <h1 className="page-title">Skills</h1>
            {!loading && (
              <span className="count-chip">
                共 {skills.length} 个 · 已启用 {enabledCount}
                {' '}· 累计调用 {totalCalls.toLocaleString()}
              </span>
            )}
          </div>
          <p className="page-desc">
            管理本机的 SKILL.md 技能：查看内容与位置、调用次数、新建或手动编辑、一键启停与删除。禁用后模型完全不可见、不可调用；删除会移除整个 Skill 目录，不可恢复。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新 Skills"
            icon={refreshing ? <Spinner size={15} /> : <RefreshCw size={15} />}
            onClick={() => void refresh()}
            disabled={refreshing || loading}
          />
          <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
            新建 Skill
          </Button>
        </div>
      </header>

      <div className="skills-toolbar">
        <div className="search-box skills-search">
          <span className="search-icon" aria-hidden="true">
            <Search size={15} />
          </span>
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索名称、描述、ID 或路径…"
            aria-label="搜索 Skills"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <X size={13} />
            </button>
          )}
        </div>
        <span className="skills-toolbar-hint">
          来源：数据目录下的 <code className="mono">skills/</code> · 每个 Skill 一个目录（内含{' '}
          <code className="mono">SKILL.md</code>）· 点击任意 Skill 查看详情与原文
        </span>
      </div>

      <div className="skills-tabs-row">
        <div className="skills-tabs" role="tablist" aria-label="Skill 分类">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={cx('skills-tab', tab === t.id && 'is-active')}
              onClick={() => setTab(t.id)}
            >
              <span>{t.label}</span>
              <span className="skills-tab-count">{tabCounts[t.id]}</span>
            </button>
          ))}
        </div>
        <div className="skills-scope-summary" aria-label="按分类统计的启用情况">
          <span className="skills-scope-chip is-public">
            <Globe2 size={12} aria-hidden="true" />
            公共 <strong>{publicEnabled}</strong> / {publicSkills.length} 已启用
          </span>
          <span className="skills-scope-chip">
            <Layers size={12} aria-hidden="true" />
            私有 <strong>{normalEnabled}</strong> / {normalSkills.length} 已启用
          </span>
        </div>
      </div>
      <div className="skills-tab-desc" role="note">
        {tabDescription}
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void refresh()} />}

      {loading ? (
        <div className="skills-list" aria-busy="true" aria-label="正在加载 Skills">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skill-row is-skeleton">
              <span className="skeleton skeleton-tile" />
              <div className="skill-row-main">
                <span className="skeleton skeleton-line w-30" />
                <span className="skeleton skeleton-line w-80" />
                <span className="skeleton skeleton-line w-50" />
              </div>
            </div>
          ))}
        </div>
      ) : skills.length === 0 ? (
        <div className="page-surface">
          <EmptyState
            icon={<BookOpen size={26} />}
            title="还没有 Skills"
            description="点击「新建 Skill」创建第一个技能，或把包含 SKILL.md 的目录放入数据目录的 skills/ 后刷新。新建时可选择作为公共 Skill（自动下发）或私有 Skill（按需分配给 Agent），之后可随时手动编辑正文。"
            action={
              <div className="skills-empty-actions">
                <Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>
                  新建 Skill
                </Button>
                <Button variant="secondary" icon={<RefreshCw size={14} />} loading={refreshing} onClick={() => void refresh()}>
                  刷新
                </Button>
              </div>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="page-surface">
          {q ? (
            <EmptyState
              icon={<SearchX size={26} />}
              title="没有匹配的 Skills"
              description={`没有名称、描述、ID 或路径包含「${q}」的${tabLabel}。`}
              action={
                <div className="skills-empty-actions">
                  <Button variant="secondary" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                  {tab !== 'all' && (
                    <Button variant="ghost" onClick={() => setTab('all')}>
                      查看全部 Skills
                    </Button>
                  )}
                </div>
              }
            />
          ) : tab === 'public' ? (
            <EmptyState
              icon={<Globe2 size={26} />}
              title="还没有公共 Skills"
              description="把私有 Skill 的分类改为「公共」，或在新建时选择公共分类；全局启用后即可自动下发到全部 Agent。"
              action={
                <div className="skills-empty-actions">
                  <Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>
                    新建公共 Skill
                  </Button>
                  <Button variant="ghost" onClick={() => setTab('normal')}>
                    查看私有 Skills
                  </Button>
                </div>
              }
            />
          ) : (
            <EmptyState
              icon={<Layers size={26} />}
              title="还没有私有 Skills"
              description="新建一个私有 Skill 后，在 Agent 中勾选并保持全局启用即可生效。"
              action={
                <div className="skills-empty-actions">
                  <Button variant="primary" icon={<Plus size={14} />} onClick={openCreate}>
                    新建私有 Skill
                  </Button>
                  <Button variant="ghost" onClick={() => setTab('public')}>
                    查看公共 Skills
                  </Button>
                </div>
              }
            />
          )}
        </div>
      ) : (
        <>
          {q && (
            <div className="skills-filter-note">
              {tabLabel}中匹配 <strong>{filtered.length}</strong> / {baseSkills.length} 个
              <button type="button" className="link-btn" onClick={() => setQuery('')}>
                清除搜索
              </button>
            </div>
          )}
          <div className="skills-list" role="list" aria-label={`${tabLabel}列表`}>
            {filtered.map((s) => {
              const busy = toggling.has(s.id);
              const isPublic = s.scope === 'public';
              const scopeMeta = SCOPE_META[s.scope] ?? SCOPE_META.normal;
              return (
                <div
                  key={s.id}
                  role="listitem"
                  className={cx('skill-row', !s.enabled && 'is-disabled', busy && 'is-busy')}
                >
                  <button
                    type="button"
                    className="skill-main"
                    aria-label={`查看 ${s.name} 详情`}
                    onClick={() => setSelectedId(s.id)}
                  >
                    <span className={cx('skill-icon', isPublic && 'is-public', !s.enabled && 'is-off')} aria-hidden="true">
                      {isPublic ? <Globe2 size={18} /> : <FileCode2 size={18} />}
                    </span>
                    <span className="skill-row-main">
                      <span className="skill-row-head">
                        <span className="skill-name mono">{s.name}</span>
                        <Badge variant={isPublic ? 'accent' : 'neutral'} icon={scopeMeta.icon} className="skill-kind-badge">
                          {scopeMeta.label}
                        </Badge>
                        <Badge variant={s.enabled ? 'success' : 'neutral'} dot>
                          {s.enabled ? '已启用' : '已停用'}
                        </Badge>
                        {s.version && (
                          <span className="skill-version mono" title="版本">
                            v{s.version.replace(/^v/i, '')}
                          </span>
                        )}
                        <span
                          className={cx('skill-usage-chip', s.callCount > 0 && 'is-used')}
                          title={`最近调用：${formatLastUsed(s.lastUsedAt)}`}
                        >
                          <Activity size={11} aria-hidden="true" />
                          调用 {s.callCount.toLocaleString()}
                        </span>
                      </span>
                      <span className={cx('skill-desc', !s.description && 'is-empty')}>
                        {s.description || '（未填写 description）'}
                      </span>
                      <span className="skill-path mono" title={s.path}>
                        {s.path}
                      </span>
                    </span>
                  </button>
                  <div className="skill-row-side">
                    <IconButton
                      label={`编辑 Skill ${s.name}`}
                      size="sm"
                      icon={<Pencil size={14} />}
                      disabled={busy}
                      onClick={() => openEdit(s)}
                    />
                    <Switch
                      checked={s.enabled}
                      loading={busy}
                      onChange={(next) => void toggleSkill(s, next)}
                      label={`${s.enabled ? '停用' : '启用'} Skill ${s.name}`}
                    />
                    <button
                      type="button"
                      className="skill-enter"
                      aria-label={`打开 ${s.name} 详情`}
                      title="查看 SKILL.md 原文"
                      onClick={() => setSelectedId(s.id)}
                    >
                      <ChevronRight size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <Drawer
        open={!!selected}
        onClose={() => setSelectedId(null)}
        width={700}
        title={selected?.name ?? 'Skill 详情'}
        subtitle={
          selected
            ? selected.scope === 'public'
              ? '公共 Skill · 自动下发到全部 Agent'
              : '私有 Skill · 在 Agent 中按需分配'
            : 'Skill 详情'
        }
        ariaLabel={selected ? `Skill ${selected.name} 详情` : 'Skill 详情'}
        footer={
          <>
            <span className="drawer-foot-note">
              {selected ? (
                <>
                  当前状态：<strong>{selected.enabled ? '全局已启用' : '全局已停用'}</strong>
                  {selected.enabled && selected.scope === 'public' && ' · 自动下发给全部 Agent'}
                </>
              ) : (
                ''
              )}
            </span>
            {selected && (
              <Button
                variant="secondary"
                icon={<Pencil size={14} />}
                disabled={toggling.has(selected.id) || deleteBusy || deleting?.id === selected.id}
                onClick={() => openEdit(selected)}
              >
                编辑
              </Button>
            )}
            {selected && (
              <Button
                variant="danger-ghost"
                icon={<Trash2 size={14} />}
                disabled={toggling.has(selected.id) || deleteBusy || deleting?.id === selected.id}
                onClick={() => requestDelete(selected)}
              >
                删除 Skill
              </Button>
            )}
            <Button variant="secondary" onClick={() => setSelectedId(null)}>
              关闭
            </Button>
            {selected && (
              <Button
                variant={selected.enabled ? 'danger' : 'primary'}
                loading={toggling.has(selected.id)}
                disabled={toggling.has(selected.id)}
                onClick={() => void toggleSkill(selected, !selected.enabled)}
              >
                {selected.enabled ? '全局停用该 Skill' : '全局启用该 Skill'}
              </Button>
            )}
          </>
        }
      >
        {selected && (
          <div className="skill-detail">
            <div className="skill-detail-head">
              <span
                className={cx('skill-icon', 'lg', selected.scope === 'public' && 'is-public', !selected.enabled && 'is-off')}
                aria-hidden="true"
              >
                {selected.scope === 'public' ? <Globe2 size={22} /> : <FileCode2 size={22} />}
              </span>
              <div className="skill-detail-head-main">
                <div className="skill-detail-name-row">
                  <h2 className="skill-detail-name mono">{selected.name}</h2>
                  <Badge
                    variant={selected.scope === 'public' ? 'accent' : 'neutral'}
                    icon={SCOPE_META[selected.scope]?.icon}
                  >
                    {SCOPE_META[selected.scope]?.label ?? '私有'} Skill
                  </Badge>
                  <Badge variant={selected.enabled ? 'success' : 'neutral'} dot>
                    {selected.enabled ? '已启用' : '已停用'}
                  </Badge>
                  {selected.version && <Badge variant="outline">v{selected.version.replace(/^v/i, '')}</Badge>}
                </div>
                <p className={cx('skill-detail-desc', !selected.description && 'is-empty')}>
                  {selected.description || '（未填写 description）'}
                </p>
              </div>
            </div>

            <dl className="skill-detail-meta">
              <div className="skill-meta-row">
                <dt>分类</dt>
                <dd>
                  {selected.scope === 'public'
                    ? '公共 Skill：全局启用时自动下发到全部 Agent，无需在 Agent 中勾选。'
                    : '私有 Skill：在 Agent 中勾选且全局启用时才会加载到该 Agent。'}
                </dd>
              </div>
              <div className="skill-meta-row">
                <dt>状态</dt>
                <dd>
                  {selected.scope === 'public'
                    ? selected.enabled
                      ? '全局启用：自动下发至全部 Agent，模型可见并可按需调用。'
                      : '全局停用：对所有 Agent 不可见、不可调用；重新启用后自动恢复下发。'
                    : selected.enabled
                      ? '全局启用：模型可见该 Skill；Agent 仍需勾选才会加载。'
                      : '全局停用：模型完全不可见、不可调用；Agent 已勾选的配置会保留，重新启用后恢复生效。'}
                </dd>
              </div>
              <div className="skill-meta-row">
                <dt>版本</dt>
                <dd className="mono">{selected.version || '未标注'}</dd>
              </div>
              <div className="skill-meta-row">
                <dt>调用次数</dt>
                <dd>
                  <strong className="skill-usage-count">{selected.callCount.toLocaleString()}</strong> 次
                  <span className="skill-usage-last"> · 最近调用：{formatLastUsed(selected.lastUsedAt)}</span>
                </dd>
              </div>
              <div className="skill-meta-row">
                <dt>ID</dt>
                <dd>
                  <span className="skill-path-row">
                    <code className="mono skill-path-code">{selected.id}</code>
                    <IconButton
                      label="复制 Skill ID"
                      icon={<Copy size={14} />}
                      variant="ghost"
                      onClick={() => void copy(selected.id, '已复制 Skill ID')}
                    />
                  </span>
                </dd>
              </div>
              <div className="skill-meta-row">
                <dt>路径</dt>
                <dd>
                  <span className="skill-path-row">
                    <code className="mono skill-path-code">{selected.path}</code>
                    <IconButton
                      label="复制 Skill 路径"
                      icon={<Copy size={14} />}
                      variant="ghost"
                      onClick={() => void copy(selected.path, '已复制 Skill 路径')}
                    />
                  </span>
                </dd>
              </div>
            </dl>

            <div className="callout callout-info skill-detail-note">
              <Sparkles size={14} aria-hidden="true" />
              <span>
                启停开关只保存到数据库覆盖层，不修改磁盘文件；「编辑」会直接更新该目录下的{' '}
                <code className="mono">SKILL.md</code>，保存后立即生效。每次 Agent 成功通过{' '}
                <code className="mono">load_skill</code> 读取正文记 1 次调用；删除会永久移除整个 Skill 目录及其统计。
              </span>
            </div>

            <div className="skill-content">
              <div className="skill-content-head">
                <div className="skill-content-title">
                  <span>SKILL.md 原文</span>
                  <span className="skill-content-sub">
                    {selected.content ? `${selected.content.length.toLocaleString()} 字符` : '空文件'}
                    {selected.version ? ` · 版本 ${selected.version}` : ''}
                  </span>
                </div>
                <div className="skill-content-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Pencil size={13} />}
                    disabled={toggling.has(selected.id)}
                    onClick={() => openEdit(selected)}
                  >
                    编辑内容
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Copy size={13} />}
                    disabled={!selected.content}
                    onClick={() => void copy(selected.content, '已复制 SKILL.md 原文')}
                  >
                    复制原文
                  </Button>
                </div>
              </div>
              <pre className="skill-content-pre mono" tabIndex={0} aria-label={`${selected.name} 的 SKILL.md 原文`}>
                {selected.content || '（空文件）'}
              </pre>
              <div className="skill-content-foot">
                <span className="mono">{selected.path}</span>
                {selected.version && <span>版本 {selected.version}</span>}
              </div>
            </div>
          </div>
        )}
      </Drawer>

      <SkillEditorModal
        open={editorOpen}
        skill={editingSkill}
        initialScope={editorScope}
        onClose={() => setEditorOpen(false)}
        onSaved={handleSaved}
      />

      <ConfirmDialog
        open={!!deleting}
        title={deleting ? `删除 Skill「${deleting.name}」？` : '删除 Skill？'}
        confirmLabel="永久删除"
        danger
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={closeDelete}
      >
        <div className="confirm-body">
          <p className="confirm-desc">
            将从磁盘永久删除该 Skill 的整个目录及其中所有文件，并从所有 Agent 的 Skills 分配中移除。此操作不可恢复。
          </p>
          {deleting && (
            <div className="confirm-list">
              <div className="kv-row">
                <span className="kv-key">名称</span>
                <span className="kv-val">
                  {deleting.name} <span className="mono">· {deleting.id}</span>
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">分类</span>
                <span className="kv-val">{deleting.scope === 'public' ? '公共 Skill' : '私有 Skill'}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">路径</span>
                <span className="kv-val mono">{deleting.path}</span>
              </div>
            </div>
          )}
        </div>
      </ConfirmDialog>
    </div>
  );
}
