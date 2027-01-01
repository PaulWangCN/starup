import { useEffect, useMemo, useState } from 'react';
import '../styles/questions.css';
import { AlertCircle, Check, MessageCircleQuestion, Send, X } from 'lucide-react';
import { api, errMsg } from '../api';
import type { AgentQuestion } from '../types';
import { Button, Badge } from './ui';
import { useToast } from './ToastProvider';
import { cx } from '../lib/cx';

export interface AgentQuestionCardProps {
  question: AgentQuestion;
  /** 紧凑模式：用于收件箱内联或对话底部停靠区，减少留白 */
  compact?: boolean;
  /** 回答成功或取消成功后回调；父级据此刷新列表并重新拉取任务/会话状态 */
  onResolved?: (question: AgentQuestion, action: 'answered' | 'cancelled') => void;
}

/**
 * 结构化提问卡片（4.0 人机协作闭环）。
 * 展示 Agent 的提问标题、说明、单选/多选选项与可选自由回答；提交后原地恢复等待中的运行。
 * 仅用于 pending 状态的问题；已回答/已取消的问题不会出现在待回答列表中。
 */
export function AgentQuestionCard({ question, compact = false, onResolved }: AgentQuestionCardProps) {
  const toast = useToast();
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<null | 'answer' | 'cancel'>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const options = useMemo(() => (Array.isArray(question.options) ? question.options.filter((o) => typeof o === 'string' && o.length > 0) : []), [question.options]);
  const allowMultiple = !!question.allowMultiple;
  const allowFreeText = !!question.allowFreeText;

  // 轮询可能返回同一问题的更新对象；仅在切换到另一条问题时重置草稿，避免打断正在输入的内容。
  useEffect(() => {
    setSelected([]);
    setText('');
    setBusy(null);
    setError(null);
    setConfirmCancel(false);
  }, [question.id]);

  // 二次确认状态 4 秒后自动复位，避免误触。
  useEffect(() => {
    if (!confirmCancel) return;
    const timer = window.setTimeout(() => setConfirmCancel(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmCancel]);

  const disabled = busy !== null;
  const trimmed = text.trim();
  const canSubmit = !disabled && (selected.length > 0 || (allowFreeText && trimmed.length > 0));

  const toggleOption = (option: string) => {
    if (disabled) return;
    setError(null);
    setSelected((prev) => {
      if (prev.includes(option)) return prev.filter((x) => x !== option);
      return allowMultiple ? [...prev, option] : [option];
    });
  };

  const submit = async () => {
    if (!canSubmit) return;
    const body: { selected?: string[]; text?: string } = {};
    if (selected.length > 0) body.selected = selected;
    if (allowFreeText && trimmed) body.text = trimmed;
    if (!body.selected && !body.text) return;
    setBusy('answer');
    setError(null);
    setConfirmCancel(false);
    try {
      const res = await api.answerQuestion(question.id, body);
      toast.success('已提交回答，Agent 会继续执行');
      onResolved?.(
        res?.question ?? { ...question, status: 'answered', selected: body.selected ?? [], answerText: body.text ?? '' },
        'answered',
      );
    } catch (e) {
      const message = errMsg(e, '提交回答失败，请重试');
      setError(message);
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (disabled) return;
    if (!confirmCancel) {
      setConfirmCancel(true);
      setError(null);
      return;
    }
    setConfirmCancel(false);
    setBusy('cancel');
    setError(null);
    try {
      const res = await api.cancelQuestion(question.id);
      toast.info('已取消该提问，Agent 不会收到答案');
      onResolved?.(res?.question ?? { ...question, status: 'cancelled', selected: [], answerText: '' }, 'cancelled');
    } catch (e) {
      const message = errMsg(e, '取消提问失败，请重试');
      setError(message);
      setBusy(null);
    }
  };

  const hint =
    options.length === 0
      ? '请填写回答后提交'
      : selected.length === 0 && !trimmed
        ? allowMultiple
          ? '可选择多项'
          : '请选择一个选项'
        : allowMultiple
          ? `已选 ${selected.length} 项`
          : selected.length > 0
            ? '已选择'
            : '可直接提交你的回答';

  return (
    <article
      className={cx('aq-card', compact && 'is-compact', disabled && 'is-busy')}
      aria-label={`Agent 提问：${question.title || '等待你回答'}`}
      aria-busy={disabled || undefined}
    >
      <div className="aq-head">
        <span className="aq-icon" aria-hidden="true">
          <MessageCircleQuestion aria-hidden="true" size={compact ? 15 : 17} />
        </span>
        <div className="aq-head-main">
          <div className="aq-kicker">
            <span className="aq-kicker-label">Agent 在等你回答</span>
            <Badge variant="purple">{question.agentName || 'Agent'}</Badge>
            {options.length > 0 && <span className="aq-mode">{allowMultiple ? '可多选' : '单选'}</span>}
            {allowFreeText && options.length > 0 && <span className="aq-mode">可补充文字</span>}
          </div>
          <h3 className="aq-title">{question.title || '需要你补充信息'}</h3>
        </div>
      </div>

      {question.detail && <p className="aq-detail">{question.detail}</p>}

      {options.length > 0 && (
        <div
          className="aq-options"
          role={allowMultiple ? 'group' : 'radiogroup'}
          aria-label={allowMultiple ? '可选回答（多选）' : '可选回答（单选）'}
        >
          {options.map((opt, i) => {
            const active = selected.includes(opt);
            return (
              <button
                key={`${i}-${opt}`}
                type="button"
                role={allowMultiple ? 'checkbox' : 'radio'}
                aria-checked={active}
                className={cx('aq-option', active && 'is-selected', !allowMultiple && 'is-single')}
                disabled={disabled}
                onClick={() => toggleOption(opt)}
              >
                <span className="aq-option-mark" aria-hidden="true">
                  {active && <Check aria-hidden="true" size={12} />}
                </span>
                <span className="aq-option-text">{opt}</span>
              </button>
            );
          })}
        </div>
      )}

      {allowFreeText && (
        <label className="aq-free">
          <span className="aq-free-label">{options.length > 0 ? '补充说明（可选）' : '你的回答'}</span>
          <textarea
            className="aq-textarea"
            rows={compact ? 2 : 3}
            maxLength={4000}
            placeholder={options.length > 0 ? '有其他想法或补充条件，可以写在这里…' : '输入你的回答…（Ctrl/Cmd + Enter 提交）'}
            value={text}
            disabled={disabled}
            onChange={(e) => {
              setText(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </label>
      )}

      <div className="aq-foot">
        <span className="aq-hint">{hint}</span>
        <div className="aq-actions">
          <Button
            variant={confirmCancel ? 'danger-ghost' : 'ghost'}
            size="sm"
            icon={confirmCancel ? <AlertCircle aria-hidden="true" size={13} /> : <X aria-hidden="true" size={13} />}
            disabled={disabled}
            title={confirmCancel ? '再次点击确认取消；Agent 不会收到答案' : '取消这次提问，让 Agent 不再等待'}
            onClick={() => void cancel()}
          >
            {busy === 'cancel' ? '取消中…' : confirmCancel ? '确认取消？' : '取消提问'}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<Send aria-hidden="true" size={13} />}
            loading={busy === 'answer'}
            disabled={!canSubmit || busy === 'cancel'}
            onClick={() => void submit()}
          >
            提交回答
          </Button>
        </div>
      </div>

      {error && (
        <div className="aq-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </article>
  );
}
