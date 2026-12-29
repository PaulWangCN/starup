import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, SquareTerminal } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Session } from '../../types';
import { useToast } from '../ToastProvider';

export interface ConsultExecToggleProps {
  session: Session;
  onChanged: (session: Session) => void;
  running?: boolean;
}

/**
 * 对话页输入框底栏（思考强度右侧）的「咨询命令」开关：仅普通咨询会话（kind === 'chat'）显示。
 * 默认关闭（固定只读）；开启后咨询轮可执行只读/查询类命令，但每条命令仍需逐条审批，
 * 会改动工作区/远端、删除、安装依赖或读取凭据的命令会被硬拒绝并提示先创建任务；write/edit 仍不可用。
 * 运行中切换仅对下一次请求生效。
 */
export function ConsultExecToggle({ session, onChanged, running = false }: ConsultExecToggleProps) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<boolean | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const enabled = session.allowConsultExec === true;
  const shown = busy !== null ? busy : enabled;
  // 防止切换会话后旧弹层残留
  useEffect(() => {
    setOpen(false);
  }, [session.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const apply = async (allow: boolean) => {
    if (busy !== null) return;
    setOpen(false);
    if (allow === enabled) return;
    setBusy(allow);
    try {
      const res = await api.setSessionConsultExec(session.id, allow);
      onChanged(res.session);
      const base = allow ? '咨询命令已开启' : '咨询命令已关闭，恢复固定只读';
      toast.success(running ? `${base}，将在下一次请求生效` : base);
    } catch (e) {
      toast.error(errMsg(e, '切换咨询命令权限失败'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="consult-switch" ref={wrapRef}>
      <button
        type="button"
        className={'consult-switch-btn' + (open ? ' is-open' : '') + (enabled ? ' is-on' : '')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`咨询命令：${shown ? '开' : '关'}`}
        title={
          enabled
            ? '咨询命令：开（咨询轮可执行只读命令，逐条审批；仅当前会话）'
            : '咨询命令：关（咨询轮固定只读；仅当前会话）'
        }
        disabled={busy !== null}
        onClick={() => setOpen((v) => !v)}
      >
        {busy !== null ? (
          <Loader2 size={13} className="spin" aria-hidden="true" />
        ) : (
          <SquareTerminal size={13} aria-hidden="true" />
        )}
        <span className="consult-switch-label">
          命令 <strong>{shown ? '开' : '关'}</strong>
        </span>
        <ChevronDown size={12} aria-hidden="true" className="consult-switch-caret" />
      </button>
      {open && (
        <div className="consult-menu" role="dialog" aria-label="咨询命令执行权限">
          <div className="consult-menu-head">
            <span>咨询命令执行</span>
            <em>{running ? '运行中切换 → 下一次请求生效' : '仅作用于当前会话'}</em>
          </div>
          <ul className="consult-menu-points">
            <li>开启后，咨询轮可执行只读/查询类命令（在会话隔离工作区内），每条命令仍需你逐条批准。</li>
            <li>会改动文件、提交、推送、安装依赖或读取凭据的命令会被拒绝，并提示先创建任务。</li>
            <li>咨询轮仍不能写文件（write / edit 不可用）。</li>
            <li>关闭后恢复固定只读。</li>
          </ul>
          <div className="consult-menu-actions">
            <button
              type="button"
              className={'consult-menu-action' + (enabled ? ' is-active' : '')}
              aria-pressed={enabled}
              disabled={busy !== null || enabled}
              onClick={() => void apply(true)}
            >
              {enabled && <Check size={13} aria-hidden="true" />}
              开启
            </button>
            <button
              type="button"
              className={'consult-menu-action' + (!enabled ? ' is-active' : '')}
              aria-pressed={!enabled}
              disabled={busy !== null || !enabled}
              onClick={() => void apply(false)}
            >
              {!enabled && <Check size={13} aria-hidden="true" />}
              关闭
            </button>
          </div>
          <div className="consult-menu-foot">该开关默认关闭；仅当前会话生效，不改变其他对话与全局默认。</div>
        </div>
      )}
    </div>
  );
}
