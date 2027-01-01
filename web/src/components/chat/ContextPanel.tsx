import { Brain, Coins, Cpu, Folder, RefreshCw } from 'lucide-react';
import type { ProvidersResponse, Session, SessionUsageView } from '../../types';
import { IconButton } from '../ui';
import { BrainBlock, ModelBlock, UsageStats, useSessionContext } from '../context/SessionContextBlocks';

export interface ContextPanelProps {
  session: Session;
  providers: ProvidersResponse | null;
  /** 实时用量快照（SSE usage 事件 / 消息快照），用于展示本轮与会话累计 token */
  usage?: SessionUsageView | null;
  /** Git 操作成功或手动刷新时调用，重新拉取会话与消息快照 */
  onRefresh: () => void;
  onGoModels?: () => void;
}

export function ContextPanel({ session, providers, usage = null, onRefresh, onGoModels }: ContextPanelProps) {
  const ctx = useSessionContext(session.id, { refreshKey: session.updatedAt, onChanged: onRefresh });

  return (
    <aside className="ctx-panel" aria-label="会话上下文">
      <div className="ctx-head">
        <span className="ctx-title">上下文</span>
        <IconButton
          label="刷新会话状态"
          size="sm"
          onClick={() => {
            onRefresh();
            void ctx.reload();
          }}
        >
          <RefreshCw aria-hidden="true" size={13} />
        </IconButton>
      </div>

      <div className="ctx-body">
        <section className="ctx-section">
          <div className="ctx-label">模型</div>
          <ModelBlock session={session} providers={providers} onGoModels={onGoModels} />
        </section>

        <section className="ctx-section ctx-section-brain">
          <div className="ctx-label">
            <Brain size={12} aria-hidden="true" /> 会话记忆与压缩
          </div>
          <BrainBlock
            context={ctx.context}
            loading={ctx.loading}
            restoringBlock={ctx.restoringBlock}
            resetting={ctx.resetting}
            onRestoreBlock={(blockId) => void ctx.restoreBlock(blockId)}
            onResetSummary={() => void ctx.resetSummary()}
          />
        </section>

        <section className="ctx-section ctx-section-usage">
          <div className="ctx-label">
            <Coins size={12} aria-hidden="true" /> Token 用量
          </div>
          {usage ? <UsageStats usage={usage} /> : <div className="ctx-hint">暂无用量</div>}
        </section>

        <section className="ctx-section">
          <div className="ctx-label">工作区</div>
          <div className="ctx-row">
            <Folder size={14} className="ctx-icon" aria-hidden="true" />
            <div className="ctx-row-main">
              <div className="ctx-row-title">{session.workspaceName || '—'}</div>
              <div className="ctx-mono break">{session.workspacePath || '—'}</div>
            </div>
          </div>
        </section>

        <section className="ctx-section">
          <div className="ctx-label">当前目录</div>
          <div className="ctx-row">
            <Cpu size={14} className="ctx-icon" aria-hidden="true" />
            <div className="ctx-row-main">
              <div className="ctx-mono break">{session.cwd || '—'}</div>
            </div>
          </div>
        </section>
      </div>
    </aside>
  );
}
