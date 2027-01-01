import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Eraser } from 'lucide-react';
import type { ProvidersResponse, Session, SessionContextView, SessionUsageView } from '../../types';
import { api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Badge, Button } from '../ui';

const SOURCE_LABEL: Record<string, string> = {
  session: '会话覆盖',
  agent: 'Agent 指定',
  global: '全局默认',
};

const SOURCE_VARIANT: Record<string, 'accent' | 'purple' | 'neutral'> = {
  session: 'accent',
  agent: 'purple',
  global: 'neutral',
};

/* ── 数据 hook ─────────────────────────────────────────────────── */

export interface UseSessionContextOptions {
  /** 变化时重新拉取上下文（如会话 updatedAt 或手动刷新信号）。 */
  refreshKey?: unknown;
  /** 恢复/展开成功后回调，供调用方刷新会话数据。 */
  onChanged?: () => void;
}

export interface SessionContextStore {
  context: SessionContextView | null;
  loading: boolean;
  reload: () => Promise<void>;
  restoringBlock: string | null;
  resetting: boolean;
  restoreBlock: (blockId: string) => Promise<void>;
  resetSummary: () => Promise<void>;
}

/**
 * 会话上下文（记忆与压缩）状态：拉取、展开单个 ACP 压缩块、恢复全部原文。
 * 加载失败静默（不阻塞会话其它操作），写操作失败走 toast。
 */
export function useSessionContext(sessionId: string, opts: UseSessionContextOptions = {}): SessionContextStore {
  const { refreshKey, onChanged } = opts;
  const toast = useToast();
  const [context, setContext] = useState<SessionContextView | null>(null);
  const [loading, setLoading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [restoringBlock, setRestoringBlock] = useState<string | null>(null);
  const onChangedRef = useRef(onChanged);
  const contextRef = useRef<SessionContextView | null>(null);
  const seqRef = useRef(0);
  const loadedSessionRef = useRef<string | null>(null);

  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await api.getSessionContext(sessionId);
      if (seq !== seqRef.current) return;
      contextRef.current = res.context;
      setContext(res.context);
    } catch {
      // 上下文状态加载失败不阻塞其它会话操作
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    // 切换会话时先清空，避免短暂展示上一个会话的上下文；同一会话刷新不清空（避免闪烁）。
    if (loadedSessionRef.current !== sessionId) {
      loadedSessionRef.current = sessionId;
      contextRef.current = null;
      setContext(null);
    }
    void reload();
  }, [sessionId, refreshKey, reload]);

  const resetSummary = useCallback(async () => {
    const current = contextRef.current;
    if (!current?.summary && !(current?.acp?.activeBlocks || 0)) return;
    setResetting(true);
    try {
      const res = await api.resetSessionSummary(sessionId);
      contextRef.current = res.context;
      setContext(res.context);
      toast.success('已恢复全部原文');
      onChangedRef.current?.();
    } catch (e) {
      toast.error(errMsg(e, '恢复原文失败'));
    } finally {
      setResetting(false);
    }
  }, [sessionId, toast]);

  const restoreBlock = useCallback(
    async (blockId: string) => {
      setRestoringBlock(blockId);
      try {
        const res = await api.decompressAcpBlock(sessionId, blockId);
        contextRef.current = res.context;
        setContext(res.context);
        toast.success(`已展开压缩块 ${blockId}`);
        onChangedRef.current?.();
      } catch (e) {
        toast.error(errMsg(e, '展开压缩块失败'));
      } finally {
        setRestoringBlock(null);
      }
    },
    [sessionId, toast],
  );

  return { context, loading, reload, restoringBlock, resetting, restoreBlock, resetSummary };
}

/* ── 当前模型 ──────────────────────────────────────────────────── */

export interface ModelBlockProps {
  session: Session;
  providers: ProvidersResponse | null;
  onGoModels?: () => void;
}

export function ModelBlock({ session, providers, onGoModels }: ModelBlockProps) {
  const model = session.model;
  const modelConfig = model ? providers?.providers.find((p) => p.id === model.configId) : undefined;

  if (!model) {
    return (
      <div className="ctx-warning">
        <AlertTriangle size={13} aria-hidden="true" />
        <span>
          未配置可用模型
          {onGoModels && (
            <button type="button" className="link-btn" onClick={onGoModels}>
              前往模型设置
            </button>
          )}
        </span>
      </div>
    );
  }

  return (
    <div className="ctx-card">
      <div className="ctx-model-name mono break">{model.model}</div>
      <div className="ctx-model-meta">
        <span>{modelConfig?.name ?? model.configName}</span>
        <Badge variant={SOURCE_VARIANT[model.source] ?? 'neutral'} dot>
          {SOURCE_LABEL[model.source] ?? '默认'}
        </Badge>
      </div>
    </div>
  );
}

/* ── 记忆与压缩（ACP 上下文） ──────────────────────────────────── */

export interface BrainBlockProps {
  context: SessionContextView | null;
  loading?: boolean;
  restoringBlock?: string | null;
  resetting?: boolean;
  onRestoreBlock?: (blockId: string) => void;
  onResetSummary?: () => void;
}

function clampPercent(context: SessionContextView): number {
  const raw =
    typeof context.contextPercent === 'number' && Number.isFinite(context.contextPercent)
      ? context.contextPercent
      : context.contextWindow > 0
        ? (context.estimatedTokens / context.contextWindow) * 100
        : 0;
  return Math.max(0, Math.min(100, raw));
}

export function BrainBlock({
  context,
  loading = false,
  restoringBlock = null,
  resetting = false,
  onRestoreBlock,
  onResetSummary,
}: BrainBlockProps) {
  if (!context) {
    return <div className="ctx-hint">{loading ? '读取上下文状态…' : '暂无法读取上下文状态'}</div>;
  }

  const pct = clampPercent(context);
  const thresholdPct = context.contextWindow > 0 ? Math.round((context.threshold / context.contextWindow) * 100) : null;
  const acp = context.acp;
  const blocks = acp ? acp.blocks.slice().reverse() : [];
  const canReset = Boolean(context.summary) || (acp?.activeBlocks ?? 0) > 0;

  return (
    <div className="ctx-card ctx-brain-card">
      <div className="ctx-brain-top">
        <span className="ctx-brain-pct" title="当前上下文估算 token 占模型上下文窗口的比例">
          {Math.round(pct)}%
        </span>
        <span className="ctx-hint">
          占上下文窗口 · {context.estimatedTokens.toLocaleString()} / {context.contextWindow.toLocaleString()} tokens
        </span>
        <Badge variant={context.autoCompact ? 'success' : 'neutral'} dot>
          {context.autoCompact ? 'ACP 自动压缩' : '仅模型主动'}
        </Badge>
      </div>

      <div
        className={'ctx-brain-bar' + (pct >= 90 ? ' is-danger' : pct >= 75 ? ' is-warn' : '')}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-label="上下文窗口占用比例"
      >
        <span style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
      </div>

      <div className="ctx-brain-meta">
        <span
          title={`${context.threshold.toLocaleString()} tokens · 已用阈值进度 ${Math.round(context.usagePercent)}%`}
        >
          自动压缩阈值{thresholdPct !== null ? ` ${thresholdPct}%` : ''}
        </span>
        {acp ? (
          <span>
            压缩块 {acp.activeBlocks} 活跃 / {acp.totalBlocks} · 引用 {acp.refCount} 条
            {acp.savedTokens > 0 ? ` · 节省 ${acp.savedTokens.toLocaleString()} tokens` : ''}
          </span>
        ) : (
          <span>
            已压缩 {context.coveredMessages} / {context.totalMessages} 条 · 摘要{' '}
            {context.summaryTokens.toLocaleString()} tokens
          </span>
        )}
      </div>

      {blocks.length > 0 && (
        <div className="ctx-acp-blocks">
          {blocks.map((b) => (
            <div key={b.id} className="ctx-acp-block">
              <div className="ctx-acp-block-head">
                <span className="ctx-acp-block-id mono">{b.id}</span>
                <Badge variant={b.active ? 'success' : 'neutral'} dot>
                  {b.active ? '已压缩' : '已展开'}
                </Badge>
                <span className="ctx-acp-block-topic">{b.topic || '未命名主题'}</span>
              </div>
              <div className="ctx-hint">
                {b.startRef}–{b.endRef} · {b.refCount} 条 · {b.tokensBefore.toLocaleString()} →{' '}
                {b.tokensAfter.toLocaleString()} tokens
              </div>
              <div className="ctx-acp-block-summary">{b.summary}</div>
              {b.active && (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={restoringBlock === b.id}
                  disabled={restoringBlock !== null || resetting || !onRestoreBlock}
                  onClick={() => onRestoreBlock?.(b.id)}
                  title="恢复该块覆盖的原始消息到上下文，并移除对应摘要"
                  ariaLabel={`展开压缩块 ${b.id} 的原文`}
                >
                  展开原文
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {context.summary && (
        <details className="ctx-brain-summary" open>
          <summary>
            会话摘要
            {context.summaryUpdatedAt && (
              <span className="ctx-hint">
                {' '}
                · {new Date(context.summaryUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })} 更新
              </span>
            )}
          </summary>
          <div className="ctx-brain-summary-text">{context.summary}</div>
        </details>
      )}

      {(context.compactions > 0 || context.tokensSaved > 0) && (
        <div className="ctx-brain-savings">
          已压缩 {context.compactions} 次 · 节省 {context.tokensSaved.toLocaleString()} tokens
        </div>
      )}

      {canReset && (
        <div className="ctx-brain-actions">
          <Button
            size="sm"
            variant="danger-ghost"
            icon={<Eraser aria-hidden="true" size={12} />}
            loading={resetting}
            disabled={!onResetSummary || restoringBlock !== null}
            onClick={() => onResetSummary?.()}
            title="展开全部 ACP 压缩块并清除旧版摘要，恢复使用全部原始消息"
          >
            恢复全部原文
          </Button>
        </div>
      )}
    </div>
  );
}

/* ── Token 用量 ────────────────────────────────────────────────── */

export interface UsageStatsProps {
  usage: SessionUsageView | null;
  /** 隐藏估算成本（如由调用方统一展示成本时）。 */
  hideCost?: boolean;
}

export function UsageStats({ usage, hideCost = false }: UsageStatsProps) {
  if (!usage) return null;

  const s = usage.session;
  const showCost = !hideCost && s.pricedCalls > 0;

  return (
    <div className="ctx-card ctx-usage-card">
      <div className="ctx-usage-row">
        <span>本轮</span>
        <strong>{usage.run.totalTokens.toLocaleString()} tokens</strong>
        <em>{usage.run.calls} 次调用</em>
      </div>
      <div className="ctx-usage-row">
        <span>会话累计</span>
        <strong>{s.totalTokens.toLocaleString()} tokens</strong>
        <em>{s.calls} 次调用</em>
      </div>
      <div className="ctx-usage-split">
        <span>
          输入 <strong>{s.promptTokens.toLocaleString()}</strong>
        </span>
        <span>
          输出 <strong>{s.completionTokens.toLocaleString()}</strong>
        </span>
        {s.cachedTokens > 0 && (
          <span>
            缓存命中 <strong>{s.cachedTokens.toLocaleString()}</strong>
          </span>
        )}
        {s.reasoningTokens > 0 && (
          <span>
            推理 <strong>{s.reasoningTokens.toLocaleString()}</strong>
          </span>
        )}
      </div>
      {usage.lastCall && (
        <div className="ctx-usage-last">
          <span>最近调用</span>
          <strong title={usage.lastCall.model || undefined}>{usage.lastCall.model || '—'}</strong>
          <em>
            {usage.lastCall.totalTokens.toLocaleString()} tokens ·{' '}
            {new Date(usage.lastCall.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
          </em>
        </div>
      )}
      {showCost && (
        <div className="ctx-usage-cost" title="按模型参考单价估算，实际以账单为准">
          估算成本 <strong>${s.costUsd.toFixed(4)}</strong>
          {s.unpricedCalls > 0 && <em>{s.unpricedCalls} 次未定价</em>}
        </div>
      )}
    </div>
  );
}
