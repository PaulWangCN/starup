import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  Coins,
  Cpu,
  Eraser,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Minimize2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { ProvidersResponse, Session, SessionContextView, SessionUsageView } from '../../types';
import { api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Badge, Button, IconButton } from '../ui';
import { CleanupDialog, CommitDialog, MergeDialog, type CleanupTarget } from '../git/GitDialogs';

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
  const [commitOpen, setCommitOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [context, setContext] = useState<SessionContextView | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [resetting, setResetting] = useState(false);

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
    if (!context?.summary) return;
    setResetting(true);
    try {
      const res = await api.resetSessionSummary(session.id);
      setContext(res.context);
      toast.success('已清除摘要，全部原始消息重新进入上下文');
      onRefresh();
    } catch (e) {
      toast.error(errMsg(e, '清除摘要失败'));
    } finally {
      setResetting(false);
    }
  };

  const wt = session.worktree;
  const isWorktree = session.gitMode === 'worktree';
  const removedAt = wt?.removedAt ?? null;
  const activeWorktree = isWorktree && !!wt && removedAt === null;
  const canMerge = activeWorktree && !!wt?.branch;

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

  const cleanupTarget: CleanupTarget = {
    kind: 'session',
    sessionId: session.id,
    branch: wt?.branch ?? session.branch,
    path: wt?.path ?? null,
    label: session.title,
  };

  const refresh = () => {
    setCommitOpen(false);
    setMergeOpen(false);
    setCleanupOpen(false);
    onRefresh();
  };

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

        <section className="ctx-section">
          <div className="ctx-label">Agent</div>
          <div className="ctx-row">
            <span
              className="agent-mini-tile"
              style={{ ['--agent-color' as string]: session.agentColor }}
              aria-hidden="true"
            >
              {session.agentIcon || '🤖'}
            </span>
            <div className="ctx-row-main">
              <div className="ctx-row-title">{session.agentName || '未知 Agent'}</div>
            </div>
          </div>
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
                  {context.autoCompact ? '自动压缩' : '仅手动'}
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
                  自动压缩阈值{thresholdPct !== null ? ` ${thresholdPct}%` : ''}（{context.threshold.toLocaleString()} tokens，当前已用阈值进度{' '}
                  {Math.round(context.usagePercent)}%）
                </span>
                <span>已压缩 {context.coveredMessages} / {context.totalMessages} 条</span>
                <span>摘要 {context.summaryTokens.toLocaleString()} tokens</span>
              </div>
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
                <div className="ctx-hint">还没有摘要。对话较长或接近阈值时，系统会自动把早期对话压缩成摘要以节省 token。</div>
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
                  disabled={context.totalMessages === 0 || resetting}
                  onClick={() => void compactNow()}
                  title="把较早的对话整理成摘要，保留摘要与最近消息"
                >
                  立即压缩
                </Button>
                {context.summary && (
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    icon={<Eraser size={12} />}
                    loading={resetting}
                    disabled={compacting}
                    onClick={() => void resetSummary()}
                    title="删除摘要，恢复使用全部原始消息"
                  >
                    清除摘要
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
              {removedAt !== null && <div className="ctx-hint">worktree 已清理，该目录已不存在</div>}
            </div>
          </div>
        </section>

        <section className="ctx-section">
          <div className="ctx-label">分支</div>
          <div className="ctx-row">
            <GitBranch size={14} className="ctx-icon" aria-hidden="true" />
            <div className="ctx-row-main">
              {isWorktree && removedAt !== null && wt?.branch ? (
                <>
                  <div className="ctx-mono">{wt.branch}</div>
                  <div className="ctx-hint">worktree 已清理 · 分支保留在仓库中</div>
                </>
              ) : isWorktree && wt?.baseBranch && wt?.branch ? (
                <>
                  <div className="ctx-branch-line">
                    <span className="ctx-mono">{wt.baseBranch}</span>
                    <span className="ctx-arrow">→</span>
                    <span className="ctx-mono">{wt.branch}</span>
                  </div>
                  <div className="ctx-hint">worktree 分支 · 合并回基线目标 {wt.baseBranch}</div>
                </>
              ) : (
                <>
                  <div className="ctx-mono">{session.branch || '（未在分支上）'}</div>
                  {session.baseBranch && <div className="ctx-hint">基线分支 {session.baseBranch}</div>}
                </>
              )}
            </div>
          </div>
        </section>

        <section className="ctx-section">
          <div className="ctx-label">执行模式</div>
          <div className="ctx-badges">
            <Badge variant="accent" icon={<ShieldCheck size={11} />}>
            自主执行 · 动作级审批
            </Badge>
            <Badge variant="neutral">{isWorktree ? '独立 worktree' : '直接模式'}</Badge>
          </div>
        </section>

        {isWorktree && (
          <section className="ctx-section">
            <div className="ctx-label">Worktree</div>
            <div className="ctx-card">
              <div className="ctx-mono break">{wt?.path || '—'}</div>
              <div className="ctx-badges" style={{ marginTop: 8 }}>
                {removedAt !== null ? (
                  <Badge variant="warn">已清理</Badge>
                ) : !wt ? (
                  <Badge variant="neutral">尚未创建</Badge>
                ) : wt.exists === false ? (
                  <Badge variant="danger">目录缺失</Badge>
                ) : (
                  <Badge variant="success" dot>
                    目录正常
                  </Badge>
                )}
                {wt?.branch && <Badge variant="neutral" mono>{wt.branch}</Badge>}
              </div>
            </div>
            {activeWorktree ? (
              <div className="ctx-actions">
                <Button size="sm" variant="secondary" icon={<GitCommitHorizontal size={13} />} onClick={() => setCommitOpen(true)}>
                  提交更改
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<GitMerge size={13} />}
                  disabled={!canMerge}
                  title={canMerge ? '使用 --no-ff 合并回基线分支' : '缺少分支信息，无法合并'}
                  onClick={() => setMergeOpen(true)}
                >
                  合并回基线
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Trash2 size={13} />}
                  title="清理该会话的独立 worktree"
                  onClick={() => setCleanupOpen(true)}
                >
                  清理
                </Button>
              </div>
            ) : (
              <div className="ctx-hint">
                {removedAt !== null
                  ? '该会话的 worktree 已被清理，磁盘目录已移除，Git 操作已关闭。需要继续执行请新建对话或看板任务；原分支仍保留在仓库中。'
                  : 'worktree 尚未创建完成，暂时无法执行 Git 操作。'}
              </div>
            )}
          </section>
        )}

        {!isWorktree && (
          <section className="ctx-section">
            <div className="ctx-label">Git 操作</div>
            <div className="ctx-actions">
              <Button size="sm" variant="secondary" icon={<GitCommitHorizontal size={13} />} onClick={() => setCommitOpen(true)}>
                提交更改
              </Button>
            </div>
            <div className="ctx-hint">直接模式不创建独立 worktree，只支持在当前目录提交更改。</div>
          </section>
        )}
      </div>

      <CommitDialog
        open={commitOpen}
        sessionId={session.id}
        branch={wt?.branch ?? session.branch}
        onClose={() => setCommitOpen(false)}
        onDone={refresh}
      />
      <MergeDialog
        open={mergeOpen}
        sessionId={session.id}
        branch={wt?.branch ?? session.branch ?? ''}
        baseBranch={wt?.baseBranch ?? session.baseBranch ?? 'main'}
        onClose={() => setMergeOpen(false)}
        onDone={refresh}
      />
      <CleanupDialog
        open={cleanupOpen}
        target={cleanupTarget}
        onClose={() => setCleanupOpen(false)}
        onDone={() => refresh()}
      />
    </aside>
  );
}
