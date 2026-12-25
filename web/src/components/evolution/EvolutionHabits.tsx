import { useState } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import {
  evolutionApi,
  evoErrMsg,
  type EvolutionOverview,
  type EvolutionPreference,
  type EvolutionPreferenceCategory,
} from '../../evolutionApi';
import { CATEGORY_LABELS, CATEGORY_ORDER, Chip, PREF_STATUS_LABELS, SOURCE_LABELS, fmtShortTime } from './shared';

interface ToastLike {
  success: (message: string) => void;
  error: (message: string) => void;
}

interface Props {
  overview: EvolutionOverview;
  reload: (silent?: boolean) => Promise<void>;
  toast: ToastLike;
}

interface PrefDraft {
  title: string;
  instruction: string;
  category: EvolutionPreferenceCategory;
}

const EMPTY_DRAFT: PrefDraft = { title: '', instruction: '', category: 'general' };

function evidenceLine(p: EvolutionPreference): string {
  const ev = p.evidence;
  if (!ev || !ev.summary) return '';
  const parts: string[] = [];
  if (typeof ev.count === 'number' && ev.count > 0) parts.push(`命中 ${ev.count} 次`);
  if (typeof ev.distinctTasks === 'number' && ev.distinctTasks > 0) parts.push(`涉及 ${ev.distinctTasks} 个任务`);
  if (typeof ev.windowTasks === 'number' && ev.windowTasks > 0) parts.push(`分析 ${ev.windowTasks} 个近期任务`);
  return parts.length > 0 ? `${parts.join(' · ')} — ${ev.summary}` : ev.summary;
}

export function EvolutionHabits({ overview, reload, toast }: Props) {
  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState<PrefDraft>(EMPTY_DRAFT);
  const [addError, setAddError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<PrefDraft>(EMPTY_DRAFT);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const prefs = overview.preferences;
  const active = prefs.filter((p) => p.status === 'active');
  const candidates = prefs.filter((p) => p.status === 'candidate');
  const archived = prefs.filter((p) => p.status === 'archived');
  const autoLearn = overview.learning.autoLearn;

  const validate = (d: PrefDraft): string | null => {
    const title = d.title.trim();
    const instruction = d.instruction.trim();
    if (!title) return '请填写习惯标题';
    if (title.length > 80) return '标题最多 80 个字';
    if (!instruction) return '请填写要注入给模型的具体规则';
    if (instruction.length > 500) return `规则最多 500 个字（当前 ${instruction.length} 字）`;
    return null;
  };

  const run = async (key: string, fn: () => Promise<unknown>, okMsg: string): Promise<boolean> => {
    setBusy(key);
    try {
      await fn();
      await reload(true);
      toast.success(okMsg);
      return true;
    } catch (e) {
      toast.error(evoErrMsg(e, '操作失败'));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const submitAdd = async () => {
    const err = validate(addDraft);
    if (err) {
      setAddError(err);
      return;
    }
    setAddError(null);
    const ok = await run(
      'add',
      () =>
        evolutionApi.createPreference({
          title: addDraft.title.trim(),
          instruction: addDraft.instruction.trim(),
          category: addDraft.category,
        }),
      '已新增习惯，下一次任务开始生效'
    );
    if (ok) {
      setAddDraft(EMPTY_DRAFT);
      setAdding(false);
    }
  };

  const startEdit = (p: EvolutionPreference) => {
    setEditingId(p.id);
    setEditDraft({ title: p.title, instruction: p.instruction, category: p.category });
    setEditError(null);
  };

  const submitEdit = async (p: EvolutionPreference) => {
    const err = validate(editDraft);
    if (err) {
      setEditError(err);
      return;
    }
    setEditError(null);
    const ok = await run(
      `edit-${p.id}`,
      () =>
        evolutionApi.updatePreference(p.id, {
          title: editDraft.title.trim(),
          instruction: editDraft.instruction.trim(),
          category: editDraft.category,
        }),
      '习惯已更新'
    );
    if (ok) setEditingId(null);
  };

  const toggleStatus = async (p: EvolutionPreference) => {
    const next = p.status === 'active' ? 'archived' : 'active';
    await run(`status-${p.id}`, () => evolutionApi.updatePreference(p.id, { status: next }), next === 'active' ? '已启用该习惯' : '已停用该习惯');
  };

  const remove = async (p: EvolutionPreference) => {
    const ok = await run(`delete-${p.id}`, () => evolutionApi.deletePreference(p.id), '习惯已删除');
    if (ok) setConfirmDeleteId(null);
  };

  const accept = async (p: EvolutionPreference) => {
    await run(`accept-${p.id}`, () => evolutionApi.acceptPreference(p.id), '已采纳，下一次任务开始生效');
  };

  const dismiss = async (p: EvolutionPreference) => {
    await run(`dismiss-${p.id}`, () => evolutionApi.dismissPreference(p.id), '已忽略该候选，同类模式不会重复打扰');
  };

  const toggleAutoLearn = async () => {
    setBusy('auto-learn');
    try {
      await evolutionApi.setAutoLearn(!autoLearn);
      await reload(true);
      toast.success(!autoLearn ? '已开启自动学习' : '已关闭自动学习');
    } catch (e) {
      toast.error(evoErrMsg(e, '保存失败'));
    } finally {
      setBusy(null);
    }
  };

  const renderEditor = (
    draft: PrefDraft,
    setDraft: (d: PrefDraft) => void,
    error: string | null,
    onSave: () => void,
    onCancel: () => void,
    busyKey: string | null,
    saveLabel: string
  ) => (
    <div className="evo-pref-editor">
      <div className="evo-form-row">
        <label className="evo-field evo-field-grow">
          <span>标题</span>
          <input
            className="evo-input"
            value={draft.title}
            maxLength={80}
            placeholder="例如：交付前先跑测试"
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
        </label>
        <label className="evo-field">
          <span>分类</span>
          <select
            className="evo-input evo-select"
            value={draft.category}
            onChange={(e) => setDraft({ ...draft, category: e.target.value as EvolutionPreferenceCategory })}
          >
            {CATEGORY_ORDER.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABELS[c]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="evo-field">
        <span>
          规则（注入给模型的原文）<em className={draft.instruction.length > 500 ? 'is-over' : ''}>{draft.instruction.length}/500</em>
        </span>
        <textarea
          className="evo-input evo-textarea"
          rows={3}
          value={draft.instruction}
          placeholder="写一条可执行、可检查的规则，例如：完成改动后必须运行相关测试，并在交付回执中写明运行的命令与结果。"
          onChange={(e) => setDraft({ ...draft, instruction: e.target.value })}
        />
      </label>
      {error && (
        <p className="evo-inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="evo-form-actions">
        <button type="button" className="evo-btn evo-btn-primary" disabled={busyKey !== null} onClick={onSave}>
          <Check size={13} strokeWidth={1.8} aria-hidden /> {busyKey !== null ? '保存中…' : saveLabel}
        </button>
        <button type="button" className="evo-btn" disabled={busyKey !== null} onClick={onCancel}>
          <X size={13} strokeWidth={1.8} aria-hidden /> 取消
        </button>
      </div>
    </div>
  );

  return (
    <section className="evo-panel" aria-label="我的习惯">
      <div className="evo-panel-head">
        <div>
          <h2>我的习惯</h2>
          <p>生效中的习惯会随每次任务注入系统提示，让 StarUp 按照你的偏好工作。候选建议只来自真实的验收驳回、评审返工与补充指令，证据不足不会生成。</p>
        </div>
        <div className="evo-panel-actions">
          <button
            type="button"
            className={`evo-switch ${autoLearn ? 'is-on' : ''}`}
            role="switch"
            aria-checked={autoLearn}
            aria-label="自动学习"
            disabled={busy === 'auto-learn'}
            onClick={() => void toggleAutoLearn()}
          >
            <span className="evo-switch-track">
              <span className="evo-switch-thumb" />
            </span>
            <span className="evo-switch-label">自动学习{autoLearn ? '已开启' : '已关闭'}</span>
          </button>
          <button
            type="button"
            className="evo-btn evo-btn-primary"
            onClick={() => {
              setAdding((v) => !v);
              setAddError(null);
            }}
          >
            {adding ? <X size={13} strokeWidth={1.8} aria-hidden /> : <Plus size={14} strokeWidth={1.8} aria-hidden />} {adding ? '收起' : '新增习惯'}
          </button>
        </div>
      </div>

      {adding && <div className="evo-add-box">{renderEditor(addDraft, setAddDraft, addError, () => void submitAdd(), () => setAdding(false), busy === 'add' ? 'add' : null, '保存习惯')}</div>}

      <div className="evo-subhead">
        <h3>生效中</h3>
        <span>
          {active.length} 条
          {overview.learning.lastLearnedAt ? ` · 最近学习 ${fmtShortTime(overview.learning.lastLearnedAt)}` : ' · 尚未学习'}
        </span>
      </div>

      {active.length === 0 && candidates.length === 0 && archived.length === 0 ? (
        <div className="evo-empty">
          <strong>还没有任何习惯</strong>
          <p>你可以手动新增一条规则（例如「回答先给结论」「交付前必须运行测试」），或点右上角「重新分析」让 StarUp 从真实任务记录里学习。</p>
        </div>
      ) : active.length === 0 ? (
        <div className="evo-empty evo-empty-sm">
          <strong>暂无生效中的习惯</strong>
          <p>从下方候选里采纳一条，或手动新增。</p>
        </div>
      ) : (
        <ul className="evo-pref-list">
          {active.map((p) => (
            <li key={p.id} className="evo-pref">
              {editingId === p.id ? (
                renderEditor(
                  editDraft,
                  setEditDraft,
                  editError,
                  () => void submitEdit(p),
                  () => setEditingId(null),
                  busy === `edit-${p.id}` ? 'edit' : null,
                  '保存修改'
                )
              ) : (
                <>
                  <div className="evo-pref-head">
                    <div className="evo-pref-title">
                      <strong>{p.title}</strong>
                      <Chip tone="line">{CATEGORY_LABELS[p.category] || p.category}</Chip>
                      <Chip tone={p.source === 'user' ? 'accent' : 'neutral'}>{SOURCE_LABELS[p.source] || p.source}</Chip>
                      {p.appliedCount > 0 && (
                        <span className="evo-muted" title={p.lastAppliedAt ? `最近应用 ${fmtShortTime(p.lastAppliedAt)}` : undefined}>
                          已随 {p.appliedCount} 个版本生效
                        </span>
                      )}
                    </div>
                    <div className="evo-row-actions">
                      {confirmDeleteId === p.id ? (
                        <>
                          <span className="evo-confirm-text">永久删除？</span>
                          <button type="button" className="evo-btn evo-btn-danger evo-btn-xs" disabled={busy === `delete-${p.id}`} onClick={() => void remove(p)}>
                            {busy === `delete-${p.id}` ? '删除中…' : '确认删除'}
                          </button>
                          <button type="button" className="evo-btn evo-btn-xs" onClick={() => setConfirmDeleteId(null)}>
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="evo-icon-btn" title="编辑" aria-label={`编辑 ${p.title}`} onClick={() => startEdit(p)}>
                            <Pencil size={13} strokeWidth={1.7} aria-hidden />
                          </button>
                          <button
                            type="button"
                            className="evo-btn evo-btn-xs"
                            disabled={busy === `status-${p.id}`}
                            onClick={() => void toggleStatus(p)}
                          >
                            {busy === `status-${p.id}` ? '保存中…' : '停用'}
                          </button>
                          <button
                            type="button"
                            className="evo-icon-btn evo-icon-btn-danger"
                            title="删除"
                            aria-label={`删除 ${p.title}`}
                            onClick={() => setConfirmDeleteId(p.id)}
                          >
                            <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <p className="evo-pref-instruction">{p.instruction}</p>
                  {p.source !== 'user' && evidenceLine(p) && <p className="evo-pref-evidence">{evidenceLine(p)}</p>}
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {candidates.length > 0 && (
        <>
          <div className="evo-subhead evo-subhead-candidates">
            <h3>候选建议</h3>
            <span>{candidates.length} 条待你决定 · 采纳后才注入提示词</span>
          </div>
          <ul className="evo-pref-list evo-candidate-list">
            {candidates.map((p) => (
              <li key={p.id} className="evo-pref evo-pref-candidate">
                <div className="evo-pref-head">
                  <div className="evo-pref-title">
                    <strong>{p.title}</strong>
                    <Chip tone="line">{CATEGORY_LABELS[p.category] || p.category}</Chip>
                    <Chip tone="warn">{PREF_STATUS_LABELS[p.status]}</Chip>
                  </div>
                  <div className="evo-row-actions">
                    <button
                      type="button"
                      className="evo-btn evo-btn-primary evo-btn-xs"
                      disabled={busy !== null}
                      onClick={() => void accept(p)}
                    >
                      <Check size={13} strokeWidth={1.8} aria-hidden /> {busy === `accept-${p.id}` ? '采纳中…' : '采纳'}
                    </button>
                    <button
                      type="button"
                      className="evo-btn evo-btn-xs"
                      disabled={busy !== null}
                      onClick={() => void dismiss(p)}
                    >
                      {busy === `dismiss-${p.id}` ? '忽略中…' : '忽略'}
                    </button>
                  </div>
                </div>
                <p className="evo-pref-instruction">{p.instruction}</p>
                {evidenceLine(p) && <p className="evo-pref-evidence">{evidenceLine(p)}</p>}
                {p.evidence?.sampleTasks && p.evidence.sampleTasks.length > 0 && (
                  <ul className="evo-samples">
                    {p.evidence.sampleTasks.slice(0, 3).map((s) => (
                      <li key={`${s.id}-${s.kind}`}>
                        <span className="evo-sample-task" title={`任务 ${s.id}`}>
                          {s.title || s.id.slice(0, 8)}
                          {s.at ? ` · ${fmtShortTime(s.at)}` : ''}
                        </span>
                        {s.quote && <q className="evo-sample-quote">{s.quote.length > 90 ? `${s.quote.slice(0, 90)}…` : s.quote}</q>}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {archived.length > 0 && (
        <div className="evo-archived">
          <button type="button" className="evo-link-btn" onClick={() => setShowArchived((v) => !v)} aria-expanded={showArchived}>
            {showArchived ? '收起' : '查看'}已归档 / 停用的习惯（{archived.length}）
          </button>
          {showArchived && (
            <ul className="evo-pref-list evo-archived-list">
              {archived.map((p) => (
                <li key={p.id} className="evo-pref evo-pref-archived">
                  <div className="evo-pref-head">
                    <div className="evo-pref-title">
                      <strong>{p.title}</strong>
                      <Chip tone="line">{CATEGORY_LABELS[p.category] || p.category}</Chip>
                      <Chip tone="neutral">{PREF_STATUS_LABELS[p.status]}</Chip>
                      <Chip tone="neutral">{SOURCE_LABELS[p.source] || p.source}</Chip>
                    </div>
                    <div className="evo-row-actions">
                      {confirmDeleteId === p.id ? (
                        <>
                          <span className="evo-confirm-text">永久删除？</span>
                          <button type="button" className="evo-btn evo-btn-danger evo-btn-xs" disabled={busy === `delete-${p.id}`} onClick={() => void remove(p)}>
                            {busy === `delete-${p.id}` ? '删除中…' : '确认删除'}
                          </button>
                          <button type="button" className="evo-btn evo-btn-xs" onClick={() => setConfirmDeleteId(null)}>
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="evo-btn evo-btn-xs" disabled={busy === `status-${p.id}`} onClick={() => void toggleStatus(p)}>
                            {busy === `status-${p.id}` ? '保存中…' : '重新启用'}
                          </button>
                          <button
                            type="button"
                            className="evo-icon-btn evo-icon-btn-danger"
                            title="删除"
                            aria-label={`删除 ${p.title}`}
                            onClick={() => setConfirmDeleteId(p.id)}
                          >
                            <Trash2 size={13} strokeWidth={1.7} aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <p className="evo-pref-instruction evo-muted">{p.instruction}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
