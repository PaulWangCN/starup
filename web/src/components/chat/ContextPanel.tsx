import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  Coins,
  Cpu,
  Eraser,
  Folder,
  Minimize2,
  RefreshCw,
} from 'lucide-react';
import type { ProvidersResponse, Session, SessionContextView, SessionUsageView } from '../../types';
import { api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Badge, Button, IconButton } from '../ui';

const SOURCE_LABEL: Record<string, string> = {
  session: '会话覆盖',
  agent: 'Agent 指定',
  global: '全局默认',
};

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
  const toast = useToast();
  const [context, setContext] = useState<SessionContextView | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [restoringBlock, setRestoringBlock] = useState<string | null>(null);

  const loadContext = useCallback(async () => {
    setContextLoading(true);
    try {
      const res = await api.getSessionContext(session.id);
      setContext(res.context);
    } catch {
      // 上下文面板加载失败不阻塞其它会话操作
    } finally {
      setContextLoading(false);
    }
  }, [session.id]);

  useEffect(() => {
    setContext(null);
    void loadContext();
  }, [session.id, session.updatedAt, loadContext]);

  const compactNow = async () => {
    setCompacting(true);
    try {
      const res = await api.compactSession(session.id);
      setContext(res.context);
      if (res.compacted) {
        toast.success('已将较早的对话压缩为摘要，最近的消息保持原样');
        onRefresh();
      } else {
        toast.info(res.reason || '当前上下文无需压缩');
      }
    } catch (e) {
      toast.error(errMsg(e, '压缩上下文失败'));
    } finally {
      setCompacting(false);
    }
  };

  const resetSummary = async () => {
    if (!context?.summary && !(context?.acp?.activeBlocks || 0)) return;
    setResetting(true);
    try {
      const res = await api.resetSessionSummary(session.id);
      setContext(res.context);
      toast.success('已恢复全部原文，压缩块与旧摘要均已展开');
      onRefresh();
    } catch (e) {
      toast.error(errMsg(e, '恢复原文失败'));
    } finally {
      setResetting(false);
    }
  };

  const restoreBlock = async (blockId: string) => {
    setRestoringBlock(blockId);
    try {
      const res = await api.decompressAcpBlock(session.id, blockId);
      setContext(res.context);
      toast.success(`已展开压缩块 ${blockId}，原始消息重新进入上下文`);
      onRefresh();
    } catch (e) {
      toast.error(errMsg(e, '展开压缩块失败'));
    } finally {
      setRestoringBlock(null);
    }
  };

  const model = session.model;
  const modelConfig = model ? providers?.providers.find((p) => p.id === model.configId) : undefined;
  // 上下文窗口占用百分比（0–100）：展示「当前上下文占模型窗口的比例」，而非占自动压缩阈值的进度。
  const contextPct = context
    ? Math.max(
        0,
        Math.min(
          100,
          typeof context.contextPercent === 'number' && Number.isFinite(context.contextPercent)
            ? context.contextPercent
            : context.contextWindow > 0
              ? (context.estimatedTokens / context.contextWindow) * 100
              : 0,
        ),
      )
    : 0;
  const thresholdPct =
    context && context.contextWindow > 0 ? Math.round((context.threshold / context.contextWindow) * 100) : null;
  const usageCostText =
    usage && usage.session.pricedCalls > 0
      ? `$${usage.session.costUsd.toFixed(4)}${usage.session.unpricedCalls > 0 ? `（另有 ${usage.session.unpricedCalls} 次调用未配参考单价）` : ''}`
      : '';

  return (
    <aside className="ctx-panel" aria-label="会话上下文">
      <div className="ctx-head">
        <span className="ctx-title">上下文</span>
        <IconButton label="刷新会话状态" size="sm" onClick={() => { onRefresh(); void loadContext(); }}>
          <RefreshCw size={13} />
        </IconButton>
      </div>

      <div className="ctx-body">
        <section className="ctx-section">
          <div className="ctx-label">模型</div>
          {model ? (
            <div className="ctx-card">
              <div className="ctx-model-name mono break">{model.model}</div>
              <div className="ctx-model-meta">
                <span>{modelConfig?.name ?? model.configName}</span>
                <Badge variant={model.source === 'session' ? 'accent' : model.source === 'agent' ? 'purple' : 'neutral'} dot>
                  {SOURCE_LABEL[model.source] ?? '默认'}
                </Badge>
              </div>
            </div>
          ) : (
            <div className="ctx-warning">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>
                未配置可用模型。
                {onGoModels && (
                  <button type="button" className="link-btn" onClick={onGoModels}>
                    前往模型设置
                  </button>
                )}
              </span>
            </div>
          )}
        </section>

        <section className="ctx-section ctx-section-brain">
          <div className="ctx-label"><Brain size={12} aria-hidden="true" /> 会话记忆与压缩</div>
          {!context ? (
            <div className="ctx-hint">{contextLoading ? '读取上下文状态…' : '暂无法读取上下文状态'}</div>
          ) : (
            <div className="ctx-card ctx-brain-card">
              <div className="ctx-brain-top">
                <span className="ctx-brain-pct" title="当前上下文估算 token 占模型上下文窗口的比例">
                  {Math.round(contextPct)}%
                </span>
                <span className="ctx-hint">
                  占上下文窗口 · {context.estimatedTokens.toLocaleString()} / {context.contextWindow.toLocaleString()} tokens
                </span>
                <Badge variant={context.autoCompact ? 'success' : 'neutral'} dot>
                  {context.autoCompact ? 'ACP 主动压缩' : '仅手动'}
                </Badge>
              </div>
              <div
                className={'ctx-brain-bar' + (contextPct >= 90 ? ' is-danger' : contextPct >= 75 ? ' is-warn' : '')}
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(contextPct)}
                aria-label="上下文窗口占用比例"
              >
                <span style={{ width: `${Math.max(2, Math.min(100, contextPct))}%` }} />
              </div>
              <div className="ctx-brain-meta">
                <span>
                  压缩提醒阈值{thresholdPct !== null ? ` ${thresholdPct}%` : ''}（{context.threshold.toLocaleString()} tokens，当前已用阈值进度{' '}
                  {Math.round(context.usagePercent)}%）
                </span>
                {context.acp ? (
                  <>
                    <span>
                      ACP 压缩块 {context.acp.activeBlocks} 活跃 / {context.acp.totalBlocks} 个 · 覆盖 {context.acp.coveredRefs} 条引用
                    </span>
                    <span>
                      已分配 {context.acp.refCount} 条消息引用 {context.acp.savedTokens > 0 ? `· 节省约 ${context.acp.savedTokens.toLocaleString()} tokens` : ''}
                    </span>
                  </>
                ) : (
                  <span>已压缩 {context.coveredMessages} / {context.totalMessages} 条 · 摘要 {context.summaryTokens.toLocaleString()} tokens</span>
                )}
              </div>
              {context.acp && context.acp.blocks.length > 0 && (
                <div className="ctx-acp-blocks">
                  <div className="ctx-brain-savings">
                    ACP 压缩块（消息带 mNNNNN 引用标签，由模型通过 compress 创建；原始消息始终保留）
                  </div>
                  {context.acp.blocks
                    .slice()
                    .reverse()
                    .map((b) => (
                      <div key={b.id} className="ctx-acp-block">
                        <div className="ctx-acp-block-head">
                          <span className="ctx-acp-block-id mono">{b.id}</span>
                          <Badge variant={b.active ? 'success' : 'neutral'} dot>
                            {b.active ? '已压缩' : '已展开'}
                          </Badge>
                          <span className="ctx-acp-block-topic">{b.topic || '未命名主题'}</span>
                        </div>
                        <div className="ctx-hint">
                          {b.startRef}–{b.endRef} · 第 {b.tier} 层 · {b.refCount} 条片段 ·{' '}
                          {b.tokensBefore.toLocaleString()} → {b.tokensAfter.toLocaleString()} tokens
                        </div>
                        <div className="ctx-acp-block-summary">{b.summary}</div>
                        {b.active && (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={restoringBlock === b.id}
                            disabled={restoringBlock !== null || resetting || compacting}
                            onClick={() => void restoreBlock(b.id)}
                            title="恢复该块覆盖的原始消息到上下文，并移除对应摘要"
                          >
                            展开原文
                          </Button>
                        )}
                      </div>
                    ))}
                </div>
              )}
              {context.summary ? (
                <details className="ctx-brain-summary" open>
                  <summary>
                    会话摘要
                    {context.summaryUpdatedAt && (
                      <span className="ctx-hint"> · {new Date(context.summaryUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })} 更新</span>
                    )}
                  </summary>
                  <div className="ctx-brain-summary-text">{context.summary}</div>
                </details>
              ) : (
                <div className="ctx-hint">
                  还没有旧版滚动摘要。上下文治理由模型主动完成：对话变长或接近阈值时，模型会收到提醒并用 compress 把较早的 mNNNNN 区间压缩成摘要块，原始消息始终保留，可随时展开还原。
                </div>
              )}
              {(context.compactions > 0 || context.tokensSaved > 0) && (
                <div className="ctx-brain-savings">
                  已压缩 {context.compactions} 次 · 节省约 {context.tokensSaved.toLocaleString()} tokens
                </div>
              )}
              <div className="ctx-brain-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Minimize2 size={12} />}
                  loading={compacting}
                  disabled={context.totalMessages === 0 || resetting || restoringBlock !== null || (context.acp?.activeBlocks || 0) > 0}
                  onClick={() => void compactNow()}
                  title={
                    (context.acp?.activeBlocks || 0) > 0
                      ? '已有活跃的 ACP 压缩块；请先展开全部原文再使用旧版滚动摘要'
                      : '调用辅助模型把较早的对话整理为旧版滚动摘要（ACP 未覆盖时的后备）；日常压缩由模型用 compress 主动完成'
                  }
                >
                  旧版总结
                </Button>
                {(context.summary || (context.acp?.activeBlocks || 0) > 0) && (
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    icon={<Eraser size={12} />}
                    loading={resetting}
                    disabled={compacting}
                    onClick={() => void resetSummary()}
                    title="展开全部 ACP 压缩块并删除旧版滚动摘要，恢复使用全部原始消息"
                  >
                    恢复全部原文
                  </Button>
                )}
              </div>
            </div>
          )}
        </section>

        <section className="ctx-section ctx-section-usage">
          <div className="ctx-label">
            <Coins size={12} aria-hidden="true" /> Token 用量
          </div>
          {!usage ? (
            <div className="ctx-hint">发送消息后，这里会实时显示本轮与会话累计的 token 消耗、缓存命中与估算成本。</div>
          ) : (
            <div className="ctx-card ctx-usage-card">
              <div className="ctx-usage-row">
                <span>本轮</span>
                <strong>{usage.run.totalTokens.toLocaleString()} tokens</strong>
                <em>{usage.run.calls} 次调用</em>
              </div>
              <div className="ctx-usage-row">
                <span>会话累计</span>
                <strong>{usage.session.totalTokens.toLocaleString()} tokens</strong>
                <em>{usage.session.calls} 次调用</em>
              </div>
              <div className="ctx-usage-split">
                <span>
                  输入 <strong>{usage.session.promptTokens.toLocaleString()}</strong>
                </span>
                <span>
                  输出 <strong>{usage.session.completionTokens.toLocaleString()}</strong>
                </span>
                {usage.session.cachedTokens > 0 && (
                  <span>
                    缓存命中 <strong>{usage.session.cachedTokens.toLocaleString()}</strong>
                  </span>
                )}
                {usage.session.reasoningTokens > 0 && (
                  <span>
                    推理 <strong>{usage.session.reasoningTokens.toLocaleString()}</strong>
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
              {usageCostText && <div className="ctx-hint">累计估算成本 {usageCostText}（按模型参考单价估算，实际以账单为准）。</div>}
            </div>
          )}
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
