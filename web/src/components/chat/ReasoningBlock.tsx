import { useMemo, useState } from 'react';
import { Brain, ChevronDown } from 'lucide-react';
import { cx } from '../../lib/cx';
import { AcpRefText } from './AcpRefTag';

export function ReasoningBlock({
  text,
  streaming = false,
  defaultOpen = false,
}: {
  text: string;
  streaming?: boolean;
  /** 默认展开（例如在已展开的「执行过程」折叠体内，用户点一次就该看到思考原文） */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // 思考文本在整个流式期间每个 flush 都会重渲染，但只有文本变化时才需要重算字数（整段正则扫描不便宜）。
  const chars = useMemo(() => text.replace(/\s+/g, '').length, [text]);

  return (
    <div className={cx('reasoning', open && 'is-open', streaming && 'is-streaming')}>
      <button
        type="button"
        className="reasoning-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Brain size={14} className="reasoning-icon" aria-hidden="true" />
        <span className="reasoning-title">思考过程</span>
        {streaming && (
          <span className="reasoning-live">
            <span className="pulse-dot" aria-hidden="true" />
            思考中
          </span>
        )}
        <span className="reasoning-count">{chars} 字</span>
        <ChevronDown size={14} className="reasoning-chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="reasoning-body">
          <AcpRefText text={text} />
        </div>
      )}
    </div>
  );
}
