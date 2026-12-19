import { useEffect, useRef, useState } from 'react';
import { Send, Square } from 'lucide-react';
import { Button } from '../ui';

export interface ComposerProps {
  running: boolean;
  stopping: boolean;
  sending: boolean;
  /** 会话没有可用模型时禁用发送（仍可输入） */
  sendDisabled?: boolean;
  sendDisabledReason?: string;
  streamState: 'idle' | 'connecting' | 'open' | 'reconnecting';
  onSend: (content: string) => Promise<boolean>;
  onStop: () => void;
}

/** 多行自适应输入框：Enter 发送、Shift+Enter 换行、中文输入法 composing 时不触发发送 */
export function Composer({
  running,
  stopping,
  sending,
  sendDisabled,
  sendDisabledReason,
  streamState,
  onSend,
  onStop,
}: ComposerProps) {
  const [value, setValue] = useState('');
  const taRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);

  const resize = () => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
  };

  useEffect(() => {
    resize();
  }, [value]);

  const submit = async () => {
    const text = value.trim();
    if (!text || running || sending || sendDisabled) return;
    const ok = await onSend(text);
    if (ok) {
      setValue('');
      window.requestAnimationFrame(() => {
        resize();
        taRef.current?.focus();
      });
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter') return;
    if (e.shiftKey) return;
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!running) void submit();
  };

  const cannotSend = running || sending || !!sendDisabled || !value.trim();

  return (
    <div className="composer-wrap">
      <div className={`composer ${running ? 'is-running' : ''}`}>
        <textarea
          ref={taRef}
          className="composer-input"
          rows={1}
          value={value}
          placeholder={sendDisabled ? sendDisabledReason || '当前不可发送消息…' : '输入消息，描述你想完成的事情…'}
          aria-label="消息输入框"
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />
        <div className="composer-foot">
          <span className="composer-hint">
            {streamState === 'reconnecting' && running ? (
              <span className="composer-hint-warn">实时连接中断，正在重连…</span>
            ) : (
              'Enter 发送 · Shift+Enter 换行 · 全自动执行'
            )}
          </span>
          <div className="composer-actions">
            {running ? (
              <Button
                variant="danger"
                size="sm"
                icon={<Square size={11} fill="currentColor" />}
                loading={stopping}
                onClick={onStop}
              >
                {stopping ? '正在停止…' : '停止生成'}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                icon={<Send size={13} />}
                loading={sending}
                disabled={cannotSend}
                onClick={() => void submit()}
              >
                发送
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
