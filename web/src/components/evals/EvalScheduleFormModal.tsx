// 评测页 · 定时回归计划的新建 / 编辑弹层：按间隔分钟或 5 字段 Cron（本机时区）触发。
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, Clock3, Info, Plus, Repeat } from 'lucide-react';
import { api, errMsg } from '../../api';
import type {
  EvalSchedule,
  EvalScheduleCreateInput,
  EvalScheduleTriggerType,
  EvalScheduleUpdateInput,
} from '../../types';
import { Button, Field, InlineError, Input, Modal, Switch } from '../ui';
import { cx } from '../../lib/cx';
import { formatInterval, intervalHuman } from './evalWatchShared';

export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 525600;
export const MAX_SCHEDULE_NAME = 80;

const CRON_EXAMPLES: Array<{ expr: string; label: string }> = [
  { expr: '*/30 * * * *', label: '每 30 分钟' },
  { expr: '0 2 * * *', label: '每天 02:00' },
  { expr: '0 9 * * 1-5', label: '工作日 09:00' },
];

const INTERVAL_HINT =
  '1–525600 之间的整数分钟。例：30 = 每 30 分钟；60 = 每小时；1440 = 每天。';
const CRON_HINT =
  '5 字段 Cron：分 时 日 月 周（本机时区）。例：*/30 * * * * 每 30 分钟；0 2 * * * 每天 02:00；0 9 * * 1-5 工作日 09:00。';

interface FieldErrors {
  name?: string;
  interval?: string;
  cron?: string;
}

function intervalPreview(raw: string): string | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isInteger(n) || n < MIN_INTERVAL_MINUTES || n > MAX_INTERVAL_MINUTES) return null;
  const base = `将按「${formatInterval(n)}」自动运行`;
  if (n < 60) return base;
  return `${base}（${n.toLocaleString('zh-CN')} 分钟 = ${intervalHuman(n)}）`;
}

export interface EvalScheduleFormModalProps {
  mode: 'create' | 'edit';
  /** 编辑时传入当前计划；创建时不传。 */
  schedule?: EvalSchedule;
  workspaceId: string;
  workspaceName?: string;
  onClose: () => void;
  /** 创建 / 更新成功后回调；由页面负责关闭弹层、toast 与刷新。 */
  onSaved: (saved: EvalSchedule, mode: 'create' | 'edit') => void;
}

export function EvalScheduleFormModal({
  mode,
  schedule,
  workspaceId,
  workspaceName,
  onClose,
  onSaved,
}: EvalScheduleFormModalProps) {
  const isEdit = mode === 'edit' && !!schedule;
  const formId = useId();
  const nameId = `${formId}-name`;
  const triggerLabelId = `${formId}-trigger-label`;
  const intervalId = `${formId}-interval`;
  const cronId = `${formId}-cron`;
  const enabledId = `${formId}-enabled`;

  const [name, setName] = useState(schedule?.name ?? '');
  const [triggerType, setTriggerType] = useState<EvalScheduleTriggerType>(schedule?.triggerType ?? 'interval');
  const [intervalText, setIntervalText] = useState(
    schedule?.triggerType === 'interval' && schedule?.intervalMinutes != null
      ? String(schedule.intervalMinutes)
      : '30',
  );
  const [cronExpr, setCronExpr] = useState(schedule?.triggerType === 'cron' && schedule?.cronExpr ? schedule.cronExpr : '');
  const [enabled, setEnabled] = useState(isEdit ? schedule!.enabled : true);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const savingRef = useRef(false);
  const aliveRef = useRef(true);
  const intervalBtnRef = useRef<HTMLButtonElement>(null);
  const cronBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const close = useCallback(() => {
    if (!savingRef.current) onClose();
  }, [onClose]);

  const chooseTrigger = (next: EvalScheduleTriggerType) => {
    setTriggerType(next);
    setErrors((prev) => {
      if (next === 'interval') {
        if (!prev.cron) return prev;
        return { ...prev, cron: undefined };
      }
      if (!prev.interval) return prev;
      return { ...prev, interval: undefined };
    });
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const next: EvalScheduleTriggerType =
      event.key === 'Home' ? 'interval' : event.key === 'End' ? 'cron' : triggerType === 'interval' ? 'cron' : 'interval';
    chooseTrigger(next);
    (next === 'interval' ? intervalBtnRef : cronBtnRef).current?.focus();
  };

  const preview = triggerType === 'interval' ? intervalPreview(intervalText) : null;
  const hasFieldErrors = !!(errors.name || errors.interval || errors.cron);
  const autoPaused = !!schedule?.autoPausedAt;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRef.current) return;

    const nextErrors: FieldErrors = {};
    const nameValue = name.trim();
    if (nameValue.length > MAX_SCHEDULE_NAME) {
      nextErrors.name = `名称最多 ${MAX_SCHEDULE_NAME} 个字符`;
    }

    let intervalValue: number | undefined;
    let cronValue: string | undefined;
    if (triggerType === 'interval') {
      const raw = intervalText.trim();
      if (!/^\d+$/.test(raw)) {
        nextErrors.interval = `请输入 ${MIN_INTERVAL_MINUTES}–${MAX_INTERVAL_MINUTES} 之间的整数分钟`;
      } else {
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed < MIN_INTERVAL_MINUTES || parsed > MAX_INTERVAL_MINUTES) {
          nextErrors.interval = `请输入 ${MIN_INTERVAL_MINUTES}–${MAX_INTERVAL_MINUTES} 之间的整数分钟`;
        } else {
          intervalValue = parsed;
        }
      }
    } else {
      cronValue = cronExpr.trim().replace(/\s+/g, ' ');
      if (!cronValue) {
        nextErrors.cron = '请填写 Cron 表达式';
      } else if (cronValue.split(' ').length !== 5) {
        nextErrors.cron = 'Cron 表达式需为 5 个字段：分 时 日 月 周（以空格分隔），例如 0 2 * * *';
      }
    }

    setErrors(nextErrors);
    setSubmitError(null);
    if (nextErrors.name || nextErrors.interval || nextErrors.cron) return;

    savingRef.current = true;
    setSaving(true);
    try {
      let saved: EvalSchedule;
      if (isEdit && schedule) {
        const patch: EvalScheduleUpdateInput = { triggerType };
        // 只在启停状态确实变化时发送 enabled：自动暂停的计划（enabled=false）仅改名或调整触发方式时
        // 保持自动暂停原状，避免被后端当成一次手动停用；开启（true）才会清零连续失败计数并重新排期。
        if (enabled !== schedule.enabled) patch.enabled = enabled;
        // 编辑时留空名称视为保持原名称，不发送 name 字段。
        if (nameValue) patch.name = nameValue;
        if (triggerType === 'interval') patch.intervalMinutes = intervalValue;
        else patch.cronExpr = cronValue;
        const res = await api.updateEvalSchedule(schedule.id, patch);
        saved = res.schedule;
      } else {
        const input: EvalScheduleCreateInput = { workspaceId, triggerType, enabled };
        if (nameValue) input.name = nameValue;
        if (triggerType === 'interval') input.intervalMinutes = intervalValue;
        else input.cronExpr = cronValue;
        const res = await api.createEvalSchedule(input);
        saved = res.schedule;
      }
      if (!aliveRef.current) return;
      onSaved(saved, isEdit ? 'edit' : 'create');
    } catch (e) {
      if (aliveRef.current) setSubmitError(errMsg(e, isEdit ? '保存定时计划失败' : '创建定时计划失败'));
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  };

  const enabledHint = autoPaused
    ? enabled
      ? '该计划此前因连续失败已自动暂停；保存后启用会清零连续失败计数并重新排期。'
      : '该计划因连续失败已自动暂停；开启后保存可重新启用并清零连续失败计数。'
    : enabled
      ? triggerType === 'interval'
        ? preview
          ? `${preview}。`
          : '保存后按间隔分钟自动运行回归门。'
        : '保存后按 Cron（本机时区）自动运行回归门。'
      : '保存后先保持暂停，不参与排期；之后可在列表中随时启用。';

  return (
    <Modal
      open
      onClose={close}
      width={580}
      title={isEdit ? '编辑定时回归计划' : '新建定时回归计划'}
      subtitle={
        isEdit
          ? `工作区「${workspaceName || '当前工作区'}」· 保存后按新的触发设置重新排期`
          : `工作区「${workspaceName || '当前工作区'}」· 到点后按回归门口径运行全部已启用用例`
      }
      ariaLabel={isEdit ? '编辑定时回归计划' : '新建定时回归计划'}
      bodyClassName="evals-sched-form-body"
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            loading={saving}
            icon={isEdit ? <Check size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
          >
            {isEdit ? '保存修改' : '创建计划'}
          </Button>
        </>
      }
    >
      <form id={formId} className="evals-sched-form" onSubmit={submit} noValidate>
        {submitError && <InlineError message={submitError} />}
        {hasFieldErrors && !submitError && <InlineError message="请先修正下面标出的字段。" />}

        <Field
          label="计划名称"
          htmlFor={nameId}
          hint={isEdit ? '可选，最多 80 个字符；留空则保持当前名称。' : '可选，最多 80 个字符；留空由系统自动命名。'}
          error={errors.name}
        >
          <Input
            id={nameId}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
            }}
            placeholder={isEdit ? '留空保持当前名称' : '例如：夜间回归门'}
            maxLength={MAX_SCHEDULE_NAME}
            autoComplete="off"
            invalid={!!errors.name}
            aria-invalid={!!errors.name || undefined}
            disabled={saving}
            data-autofocus
          />
        </Field>

        <div className="field evals-sched-trigger-field">
          <span className="field-label" id={triggerLabelId}>
            触发方式
          </span>
          <div className="evals-seg" role="radiogroup" aria-labelledby={triggerLabelId} onKeyDown={handleTriggerKeyDown}>
            <button
              ref={intervalBtnRef}
              type="button"
              role="radio"
              aria-checked={triggerType === 'interval'}
              tabIndex={triggerType === 'interval' ? 0 : -1}
              className={cx('evals-seg-item', triggerType === 'interval' && 'is-active')}
              disabled={saving}
              onClick={() => chooseTrigger('interval')}
            >
              <Repeat size={13} aria-hidden="true" />
              按间隔
            </button>
            <button
              ref={cronBtnRef}
              type="button"
              role="radio"
              aria-checked={triggerType === 'cron'}
              tabIndex={triggerType === 'cron' ? 0 : -1}
              className={cx('evals-seg-item', triggerType === 'cron' && 'is-active')}
              disabled={saving}
              onClick={() => chooseTrigger('cron')}
            >
              <Clock3 size={13} aria-hidden="true" />
              Cron 表达式
            </button>
          </div>
        </div>

        {triggerType === 'interval' ? (
          <Field
            label="间隔（分钟）"
            htmlFor={intervalId}
            required
            hint={preview ? `${preview}。` : INTERVAL_HINT}
            error={errors.interval}
          >
            <div className="evals-sched-interval-row">
              <Input
                id={intervalId}
                className="evals-sched-interval-input"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={intervalText}
                onChange={(e) => {
                  const next = e.target.value.replace(/[^\d]/g, '').slice(0, 7);
                  setIntervalText(next);
                  if (errors.interval) setErrors((prev) => ({ ...prev, interval: undefined }));
                }}
                placeholder="30"
                autoComplete="off"
                invalid={!!errors.interval}
                aria-invalid={!!errors.interval || undefined}
                disabled={saving}
              />
              <span className="evals-sched-interval-unit">分钟</span>
              <span className="evals-sched-interval-eg" aria-hidden="true">
                1 = 每分钟 · 1440 = 每天
              </span>
            </div>
          </Field>
        ) : (
          <Field
            label="Cron 表达式"
            htmlFor={cronId}
            required
            hint={CRON_HINT}
            error={errors.cron}
          >
            <Input
              id={cronId}
              mono
              value={cronExpr}
              onChange={(e) => {
                setCronExpr(e.target.value);
                if (errors.cron) setErrors((prev) => ({ ...prev, cron: undefined }));
              }}
              placeholder="*/30 * * * *"
              maxLength={200}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              invalid={!!errors.cron}
              aria-invalid={!!errors.cron || undefined}
              disabled={saving}
            />
            <div className="evals-cron-examples" aria-label="Cron 示例，点击填入">
              <span className="evals-cron-examples-label">示例</span>
              {CRON_EXAMPLES.map((ex) => (
                <button
                  key={ex.expr}
                  type="button"
                  className="evals-cron-example"
                  disabled={saving}
                  title={`填入 ${ex.expr}（${ex.label}）`}
                  aria-label={`填入示例 ${ex.expr}，${ex.label}`}
                  onClick={() => {
                    setCronExpr(ex.expr);
                    if (errors.cron) setErrors((prev) => ({ ...prev, cron: undefined }));
                  }}
                >
                  <code>{ex.expr}</code>
                  <span>{ex.label}</span>
                </button>
              ))}
            </div>
          </Field>
        )}

        <div className="evals-sched-enabled-row">
          <div className="evals-sched-enabled-text">
            <span className="evals-sched-enabled-label">{isEdit ? '启用此计划' : '创建后立即启用'}</span>
            <span className="evals-sched-enabled-hint" id={`${enabledId}-hint`}>
              {enabledHint}
            </span>
          </div>
          <Switch
            id={enabledId}
            checked={enabled}
            onChange={setEnabled}
            label={enabled ? '停用此计划' : '启用此计划'}
            loading={false}
            disabled={saving}
            className="evals-sched-enabled-switch"
          />
        </div>

        <p className="evals-sched-form-note">
          <Info size={13} aria-hidden="true" />
          <span>
            计划只运行当前工作区已启用的回归用例，走回归门禁口径且不调用模型；发现回退会生成告警，后续通过自动恢复。连续 5 次运行失败会自动暂停。
          </span>
        </p>
      </form>
    </Modal>
  );
}
