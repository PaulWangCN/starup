import type { CSSProperties } from 'react';
import { colorWithAlpha } from '../lib/format';
import { cx } from '../lib/cx';

export type AgentTileSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface AgentTileProps {
  icon?: string | null;
  color?: string | null;
  size?: AgentTileSize;
  /** 停用 / 降饱和 */
  dim?: boolean;
  className?: string;
}

/** Agent 头像色块：emoji 图标 + 由 Agent 主题色派生的淡底与描边 */
export function AgentTile({ icon, color, size = 'sm', dim, className }: AgentTileProps) {
  const c = color || '#6c8cff';
  const style: CSSProperties = {
    background: colorWithAlpha(c, 0.16),
    borderColor: colorWithAlpha(c, 0.4),
    color: c,
  };
  return (
    <span
      className={cx('agent-tile', `agent-tile-${size}`, dim && 'is-dim', className)}
      style={style}
      aria-hidden="true"
    >
      {icon || '🤖'}
    </span>
  );
}
