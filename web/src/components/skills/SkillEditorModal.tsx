import { useEffect, useState, type FormEvent } from 'react';
import { Check, FileCode2, Globe2, Info, Layers, Save } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Skill, SkillScope } from '../../types';
import { cx } from '../../lib/cx';
import { useToast } from '../ToastProvider';
import { Badge, Button, Field, InlineError, Input, Modal, Textarea } from '../ui';

export interface SkillEditorModalProps {
  open: boolean;
  /** null 表示新建 */
  skill: Skill | null;
  /** 新建时的默认分类 */
  initialScope?: SkillScope;
  onClose: () => void;
  onSaved: (skill: Skill, created: boolean) => void;
}

interface FieldErrors {
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  body?: string;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function slugifySkillId(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64);
}

function normalizeIdInput(value: string): string {
  return value.toLowerCase().replace(/\s+/g, '-').slice(0, 64);
}

const SCOPE_OPTIONS: Array<{ value: SkillScope; title: string; desc: string }> = [
  {
    value: 'normal',
    title: '普通 Skill',
    desc: '按需分配：在 Agent 中勾选且全局启用时才生效。',
  },
  {
    value: 'public',
    title: '公共 Skill',
    desc: '全局启用时自动下发到全部 Agent，无需逐个勾选。',
  },
];

/** Skills 新建 / 手动编辑弹窗（宽度 680） */
export function SkillEditorModal({ open, skill, initialScope = 'normal', onClose, onSaved }: SkillEditorModalProps) {
  const toast = useToast();
  const isEdit = !!skill;

  const [skillId, setSkillId] = useState('');
  const [idTouched, setIdTouched] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [version, setVersion] = useState('1.0.0');
  const [scope, setScope] = useState<SkillScope>('normal');
  const [body, setBody] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSkillId(skill?.id ?? '');
    setIdTouched(false);
    setName(skill?.name ?? '');
    setDescription(skill?.description ?? '');
    setVersion(skill?.version ?? '1.0.0');
    setScope(skill?.scope ?? initialScope);
    setBody(skill?.body ?? '');
    setErrors({});
    setFormError(null);
    setSaving(false);
    setSavedOk(false);
  }, [open, skill, initialScope]);

  const clearError = (key: keyof FieldErrors) => {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (formError) setFormError(null);
  };

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    const id = skillId.trim();
    if (!isEdit) {
      if (!id) next.id = '请输入 Skill ID';
      else if (!ID_RE.test(id)) next.id = '需以小写字母或数字开头，只能包含小写字母、数字、-、_，最长 64 位';
    }
    const n = name.trim();
    if (!n) next.name = '请输入 Skill 名称';
    else if (n.length > 120) next.name = '名称不能超过 120 个字符';
    const d = description.trim();
    if (!d) next.description = '请输入描述，模型会据此判断何时使用该 Skill';
    else if (d.length > 2000) next.description = '描述不能超过 2000 个字符';
    const v = version.trim();
    if (v.length > 30 || /[\r\n]/.test(version)) next.version = '版本号不超过 30 个字符，且不能换行';
    if (!body.trim()) next.body = '请输入 Skill 正文（Markdown）';
    else if (body.length > 200000) next.body = '正文不能超过 200000 个字符';
    return next;
  };

  const focusFirstError = (next: FieldErrors) => {
    const order: Array<keyof FieldErrors> = ['id', 'name', 'description', 'version', 'body'];
    const first = order.find((k) => next[k]);
    if (first) document.getElementById(`skill-editor-${first}`)?.focus();
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (saving || savedOk) return;
    const next = validate();
    setErrors(next);
    if (Object.keys(next).length > 0) {
      focusFirstError(next);
      return;
    }
    setFormError(null);
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        version: version.trim(),
        body,
        scope,
      };
      const res = skill
        ? await api.updateSkill(skill.id, payload)
        : await api.createSkill({ ...payload, id: skillId.trim() });
      setSavedOk(true);
      toast.success(skill ? `已保存 Skill「${res.skill.name}」` : `已创建 Skill「${res.skill.name}」`);
      onSaved(res.skill, !skill);
      onClose();
    } catch (err) {
      const msg = errMsg(err, skill ? '保存 Skill 失败' : '创建 Skill 失败');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (saving) return;
    onClose();
  };

  const handleNameChange = (value: string) => {
    setName(value);
    clearError('name');
    if (!isEdit && !idTouched) {
      setSkillId(slugifySkillId(value));
      clearError('id');
    }
  };

  const selectedOption = SCOPE_OPTIONS.find((o) => o.value === scope) ?? SCOPE_OPTIONS[0];

  return (
    <Modal
      open={open}
      onClose={close}
      width={680}
      className="skill-editor-modal"
      title={isEdit ? '编辑 Skill' : '新建 Skill'}
      subtitle={
        isEdit ? (
          <>
            修改将直接写入磁盘上的 <code className="mono">{skill?.id}/SKILL.md</code>，保存后立即生效。
          </>
        ) : (
          '在数据目录的 skills/ 下创建一个标准 SKILL.md，保存后即可启用并分配给 Agent。'
        )
      }
      footer={
        <>
          <span className="modal-foot-note">
            <FileCode2 size={12} aria-hidden="true" /> 保存后立即生效，无需重启
          </span>
          <Button variant="secondary" onClick={close} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="skill-editor-form"
            icon={<Save size={14} />}
            loading={saving}
          >
            {isEdit ? '保存修改' : '创建 Skill'}
          </Button>
        </>
      }
    >
      <form id="skill-editor-form" className="skill-editor-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
        {formError && <InlineError message={formError} />}

        <div className="skill-editor-grid">
          <Field
            label="Skill ID"
            htmlFor="skill-editor-id"
            required={!isEdit}
            error={errors.id}
            hint={
              isEdit
                ? 'Skill ID 是稳定标识，创建后不可修改。'
                : '小写字母、数字、- 或 _，以字母或数字开头，最长 64 位；创建后不可修改。'
            }
          >
            <Input
              id="skill-editor-id"
              className="mono"
              value={skillId}
              disabled={isEdit || saving}
              invalid={!!errors.id}
              placeholder="例如 code-review"
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              onChange={(e) => {
                setIdTouched(true);
                setSkillId(normalizeIdInput(e.target.value));
                clearError('id');
              }}
            />
          </Field>

          <Field label="版本" htmlFor="skill-editor-version" error={errors.version} hint="可选，用于在详情与列表中标识版本。">
            <Input
              id="skill-editor-version"
              className="mono"
              value={version}
              disabled={saving}
              invalid={!!errors.version}
              placeholder="1.0.0"
              autoComplete="off"
              spellCheck={false}
              maxLength={30}
              onChange={(e) => {
                setVersion(e.target.value);
                clearError('version');
              }}
            />
          </Field>
        </div>

        <Field label="名称" htmlFor="skill-editor-name" required error={errors.name} hint="展示在 Skills 列表、Agent 配置与模型提示词中。">
          <Input
            id="skill-editor-name"
            value={name}
            disabled={saving}
            invalid={!!errors.name}
            placeholder="例如：代码审查助手"
            autoFocus={!isEdit}
            maxLength={120}
            onChange={(e) => handleNameChange(e.target.value)}
          />
        </Field>

        <Field
          label="描述"
          htmlFor="skill-editor-description"
          required
          error={errors.description}
          hint="一句话说明这个 Skill 能做什么、什么时候该用；模型根据描述决定是否调用 load_skill。"
          extra={<span className="skill-editor-count">{description.length} / 2000</span>}
        >
          <Textarea
            id="skill-editor-description"
            rows={2}
            value={description}
            disabled={saving}
            invalid={!!errors.description}
            placeholder="例如：审查代码变更中的缺陷、安全风险与可维护性问题，并输出结构化审查意见。"
            maxLength={2000}
            onChange={(e) => {
              setDescription(e.target.value);
              clearError('description');
            }}
          />
        </Field>

        <Field label="分类" hint={selectedOption.desc}>
          <div className="skill-scope-options" role="radiogroup" aria-label="Skill 分类">
            {SCOPE_OPTIONS.map((opt) => {
              const active = scope === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={saving}
                  className={cx('skill-scope-option', active && 'is-active')}
                  onClick={() => {
                    setScope(opt.value);
                  }}
                >
                  <span className={cx('skill-scope-radio', active && 'is-checked')} aria-hidden="true">
                    {active && <Check size={11} strokeWidth={3} />}
                  </span>
                  <span className="skill-scope-copy">
                    <span className="skill-scope-name">
                      {opt.value === 'public' ? <Globe2 size={13} aria-hidden="true" /> : <Layers size={13} aria-hidden="true" />}
                      {opt.title}
                      {opt.value === 'public' && (
                        <Badge variant="accent" className="skill-scope-badge">
                          自动下发
                        </Badge>
                      )}
                    </span>
                    <span className="skill-scope-desc">{opt.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </Field>

        {isEdit && skill?.scope === 'normal' && scope === 'public' && (
          <div className="callout callout-info skill-editor-callout">
            <Info size={14} aria-hidden="true" />
            <div>
              改为公共 Skill 后，会自动从各 Agent 的单独勾选列表中移除并统一下发；全局停用时对所有 Agent 不可见。
            </div>
          </div>
        )}
        {isEdit && skill?.scope === 'public' && scope === 'normal' && (
          <div className="callout callout-info skill-editor-callout">
            <Info size={14} aria-hidden="true" />
            <div>
              改为普通 Skill 后，将不再自动下发；需要在各 Agent 中单独勾选并保持全局启用才会生效。
            </div>
          </div>
        )}

        <Field
          label="正文（Markdown）"
          htmlFor="skill-editor-body"
          required
          error={errors.body}
          hint="写清楚执行步骤、约束与示例。无需重复填写名称与描述，保存时会自动写入 frontmatter。"
          extra={<span className="skill-editor-count">{body.length.toLocaleString()} 字符</span>}
        >
          <Textarea
            id="skill-editor-body"
            className="skill-editor-body"
            mono
            rows={13}
            value={body}
            disabled={saving}
            invalid={!!errors.body}
            placeholder={'# 使用说明\n\n1. 先读取相关文件，确认上下文……\n2. 按步骤执行并检查结果……\n\n## 约束\n\n- 不修改无关文件……'}
            spellCheck={false}
            maxLength={200000}
            onChange={(e) => {
              setBody(e.target.value);
              clearError('body');
            }}
          />
        </Field>
      </form>
    </Modal>
  );
}
