import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronRight,
  Copy,
  FileCode2,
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

export function SkillsPage() {
  const toast = useToast();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState<Set<string>>(() => new Set());
  const togglingRef = useRef<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Skill | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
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

  const enabledCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills]);
  const selected = useMemo(() => skills.find((s) => s.id === selectedId) ?? null, [skills, selectedId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description ?? '').toLowerCase().includes(q) ||
        (s.path ?? '').toLowerCase().includes(q),
    );
  }, [skills, query]);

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
      toast.success(next ? `已启用「${res.skill.name}」` : `已停用「${res.skill.name}」`);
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
              </span>
            )}
          </div>
          <p className="page-desc">
            查看 SKILL.md 原文、名称与位置；启停仅保存全局覆盖层，不修改磁盘文件。禁用后模型完全不可见、不可调用；Agent 仍需勾选才会加载。删除会移除整个 Skill 目录，不可恢复。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新 Skills"
            icon={refreshing ? <Spinner size={15} /> : <RefreshCw size={15} />}
            onClick={() => void refresh()}
            disabled={refreshing || loading}
          />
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
            placeholder="搜索 Skills 名称、描述或路径…"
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
          来源：数据目录下的 <code className="mono">skills/</code> · 点击任意 Skill 查看 SKILL.md 原文
        </span>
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
            title="还没有可用的 Skills"
            description="Skills 扫描自数据目录下的 skills/ 文件夹（本机默认为 .starup/skills）。将包含 SKILL.md 的 Skill 目录放入后，点击刷新即可在此查看并启停。"
            action={
              <Button variant="secondary" icon={<RefreshCw size={14} />} loading={refreshing} onClick={() => void refresh()}>
                刷新
              </Button>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="page-surface">
          <EmptyState
            icon={<SearchX size={26} />}
            title="没有匹配的 Skills"
            description={`没有名称、描述或路径包含「${q}」的 Skill。`}
            action={
              <Button variant="secondary" onClick={() => setQuery('')}>
                清除搜索
              </Button>
            }
          />
        </div>
      ) : (
        <>
          {q && (
            <div className="skills-filter-note">
              匹配 <strong>{filtered.length}</strong> / {skills.length} 个 Skills
              <button type="button" className="link-btn" onClick={() => setQuery('')}>
                清除搜索
              </button>
            </div>
          )}
          <div className="skills-list" role="list" aria-label="Skills 列表">
            {filtered.map((s) => {
              const busy = toggling.has(s.id);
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
                    <span className={cx('skill-icon', !s.enabled && 'is-off')} aria-hidden="true">
                      <FileCode2 size={18} />
                    </span>
                    <span className="skill-row-main">
                      <span className="skill-row-head">
                        <span className="skill-name mono">{s.name}</span>
                        <Badge variant={s.enabled ? 'success' : 'neutral'} dot>
                          {s.enabled ? '已启用' : '已停用'}
                        </Badge>
                        {s.version && (
                          <span className="skill-version mono" title="版本">
                            v{s.version.replace(/^v/i, '')}
                          </span>
                        )}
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
        subtitle="Skill 详情"
        ariaLabel={selected ? `Skill ${selected.name} 详情` : 'Skill 详情'}
        footer={
          <>
            <span className="drawer-foot-note">
              {selected ? (
                <>
                  当前状态：<strong>{selected.enabled ? '全局已启用' : '全局已停用'}</strong>
                  {selected.effective !== selected.enabled && '（effective 与开关不一致）'}
                </>
              ) : (
                ''
              )}
            </span>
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
              <span className={cx('skill-icon', 'lg', !selected.enabled && 'is-off')} aria-hidden="true">
                <FileCode2 size={22} />
              </span>
              <div className="skill-detail-head-main">
                <div className="skill-detail-name-row">
                  <h2 className="skill-detail-name mono">{selected.name}</h2>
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
                <dt>状态</dt>
                <dd>
                  {selected.enabled
                    ? '全局启用：模型可见该 Skill；Agent 仍需勾选才会加载。'
                    : '全局停用：模型完全不可见、不可调用；Agent 已勾选的配置会保留，解锁后恢复生效。'}
                </dd>
              </div>
              <div className="skill-meta-row">
                <dt>版本</dt>
                <dd className="mono">{selected.version || '未标注'}</dd>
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
                启停只写入数据库覆盖层，不会修改磁盘上的 <code className="mono">SKILL.md</code>。如需移除整个 Skill，请使用底部「删除 Skill」，对应目录会被永久删除。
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
