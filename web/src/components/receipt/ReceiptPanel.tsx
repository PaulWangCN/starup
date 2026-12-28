import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Lightbulb,
  ListChecks,
  Loader2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { ApiError, api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Button } from '../ui';
import { cx } from '../../lib/cx';
import { useInvalidate } from '../../lib/events';
import { fmtDuration, fmtTime } from '../../lib/taskStatusText';
import type { DeliveryReceipt, DeliveryReceiptStatus, ReceiptCheck, ReceiptSettings } from '../../types';
import '../../styles/receipt.css';

const STATUS_META: Record<DeliveryReceiptStatus, { label: string; tone: 'pass' | 'fail' | 'warn'; icon: LucideIcon }> = {
  verified: { label: '已验证', tone: 'pass', icon: CheckCircle2 },
  failed: { label: '未通过', tone: 'fail', icon: XCircle },
  inconclusive: { label: '无法判定', tone: 'warn', icon: AlertTriangle },
};

const CHECK_META: Record<ReceiptCheck['status'], { icon: LucideIcon; tone: 'pass' | 'fail' | 'warn' }> = {
  passed: { icon: CheckCircle2, tone: 'pass' },
  failed: { icon: XCircle, tone: 'fail' },
  error: { icon: AlertTriangle, tone: 'warn' },
};

function checkExitLabel(c: ReceiptCheck): string {
  if (c.timedOut) return '超时';
  if (c.status === 'error' || c.exitCode === null) return '未执行';
  return `退出码 ${c.exitCode}`;
}

function worktreeLabel(receipt: DeliveryReceipt): string {
  if (receipt.noRepo) return '非 Git 仓库';
  if (receipt.clean) return '干净（与 HEAD 一致）';
  if (receipt.dirty) return `有 ${receipt.dirtyFiles.length} 个未提交改动`;
  return '—';
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return (text || '').replace(ANSI_RE, '');
}

/** 失败检查的输出摘要：错误通常出现在输出末尾，取末尾若干字符并清理终端控制序列。 */
function tailExcerpt(text: string, maxChars = 700): string {
  const clean = stripAnsi(text).trim();
  if (clean.length <= maxChars) return clean;
  return `…${clean.slice(-(maxChars - 1))}`;
}

function checkAdvice(c: ReceiptCheck): string {
  if (c.timedOut) return '该检查运行超时：可在「验证设置」调高单条检查超时，或拆分耗时命令后重新生成回执。';
  if (c.status === 'error') return '该检查未能正常执行：请确认依赖已安装、命令可在当前环境启动后重新生成回执。';
  return '查看输出末尾的报错并修复后，点击「重新生成回执」复验。';
}

/** 默认展开未通过的检查项；全部通过时保持折叠，避免长输出淹没回执。 */
function expandedFor(receipt: DeliveryReceipt | null): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  receipt?.checks.forEach((c, i) => {
    if (c.status !== 'passed') out[`${i}`] = true;
  });
  return out;
}

export interface ReceiptPanelProps {
  taskId: string;
  /** 当前任务阶段；阶段变化（例如进入待验收）时自动刷新回执。 */
  phase?: string;
}

/**
 * 交付回执面板：展示机器可核验的交付证据（Git 事实、逐项检查、退出码与输出），
 * 支持生成 / 重新生成、刷新、完整性校验与 JSON / JUnit 导出。
 */
export function ReceiptPanel({ taskId, phase }: ReceiptPanelProps) {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [receipt, setReceipt] = useState<DeliveryReceipt | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ valid: boolean; expected: string; actual: string } | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showFiles, setShowFiles] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // 回执设置（自动生成开关、自定义验证命令、单检查超时）：折叠在头部「验证设置」里，按需展开。
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<ReceiptSettings | null>(null);
  const [settingsEnabled, setSettingsEnabled] = useState(true);
  const [settingsCommands, setSettingsCommands] = useState('');
  const [settingsTimeoutSec, setSettingsTimeoutSec] = useState('300');
  const [savingSettings, setSavingSettings] = useState(false);
  const reqSeq = useRef(0);
  const lastReceiptId = useRef<string | null>(null);

  const load = useCallback(
    async (silent = true) => {
      const seq = ++reqSeq.current;
      if (!silent) setLoading(true);
      try {
        const next = await api.getTaskReceipt(taskId);
        if (seq !== reqSeq.current) return;
        const nextId = next?.id ?? null;
        if (lastReceiptId.current !== nextId) {
          lastReceiptId.current = nextId;
          setVerifyResult(null);
          setExpanded(expandedFor(next));
          setShowFiles(false);
        }
        setReceipt(next);
        setLoadError(null);
      } catch (e) {
        if (seq !== reqSeq.current) return;
        // 尚未生成回执是正常空态（404），不当成读取失败，也不弹错误提示。
        if (e instanceof ApiError && e.status === 404) {
          lastReceiptId.current = null;
          setReceipt(null);
          setVerifyResult(null);
          setExpanded({});
          setShowFiles(false);
          setLoadError(null);
          return;
        }
        setLoadError(errMsg(e, '读取交付回执失败'));
        if (!silent) toastRef.current.error(errMsg(e, '读取交付回执失败'));
      } finally {
        if (seq === reqSeq.current) {
          setLoading(false);
          setLoaded(true);
        }
      }
    },
    [taskId]
  );

  // 任务切换时重置并重新读取最新回执。
  useEffect(() => {
    lastReceiptId.current = null;
    setReceipt(null);
    setVerifyResult(null);
    setExpanded({});
    setShowFiles(false);
    setLoadError(null);
    setLoaded(false);
    void load(true);
    return () => {
      reqSeq.current++;
    };
  }, [taskId, load]);

  // 阶段变化（例如评审结束进入待验收）时静默刷新；编排器也会通过 invalidate('receipt' | 'tasks') 推送。
  const lastPhase = useRef<string | undefined>(phase);
  useEffect(() => {
    if (lastPhase.current === phase) return;
    lastPhase.current = phase;
    void load(true);
  }, [phase, load]);

  useInvalidate(['receipt', 'tasks'], () => {
    void load(true);
  });

  const refresh = async () => {
    if (loading || generating) return;
    await load(false);
  };

  const generate = async () => {
    if (generating) return;
    setGenerating(true);
    try {
      const next = await api.generateTaskReceipt(taskId, {});
      lastReceiptId.current = next.id;
      setReceipt(next);
      setVerifyResult(null);
      setExpanded(expandedFor(next));
      setShowFiles(false);
      setLoadError(null);
      setLoaded(true);
      if (next.status === 'verified') toastRef.current.success('交付回执已生成：全部验证检查通过');
      else if (next.status === 'failed')
        toastRef.current.info('回执已生成，但机器验证未通过：请查看标出的失败检查项、退出码与修复建议');
      else toastRef.current.info('交付回执已生成：无法判定，详见回执说明');
    } catch (e) {
      toastRef.current.error(errMsg(e, '生成交付回执失败'));
    } finally {
      setGenerating(false);
    }
  };

  const verify = async () => {
    if (!receipt || verifying || generating) return;
    setVerifying(true);
    try {
      const res = await api.verifyReceipt(receipt.id);
      setVerifyResult(res);
      if (res.valid) toastRef.current.success('回执完整性校验通过');
      else toastRef.current.error('回执内容与 payload_hash 不一致，可能已被篡改');
    } catch (e) {
      toastRef.current.error(errMsg(e, '校验回执失败'));
    } finally {
      setVerifying(false);
    }
  };

  const toggleSettings = async () => {
    if (settingsOpen) {
      setSettingsOpen(false);
      return;
    }
    setSettingsOpen(true);
    setSettings(null);
    try {
      const s = await api.getReceiptSettings();
      setSettings(s);
      setSettingsEnabled(s.enabled);
      setSettingsCommands((s.commands ?? []).map((c) => c.command).join('\n'));
      setSettingsTimeoutSec(String(Math.max(1, Math.round(s.timeoutMs / 1000))));
    } catch (e) {
      setSettingsOpen(false);
      toastRef.current.error(errMsg(e, '读取回执设置失败'));
    }
  };

  const saveSettings = async () => {
    if (savingSettings) return;
    const sec = Number(settingsTimeoutSec);
    if (!Number.isFinite(sec) || sec < 1 || sec > 3600) {
      toastRef.current.error('单条检查超时需在 1–3600 秒之间');
      return;
    }
    const commands = settingsCommands
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSavingSettings(true);
    try {
      const next = await api.updateReceiptSettings({
        enabled: settingsEnabled,
        commands: commands.length > 0 ? commands : null,
        timeoutMs: Math.round(sec * 1000),
      });
      setSettings(next);
      setSettingsOpen(false);
      toastRef.current.success('回执设置已保存');
    } catch (e) {
      toastRef.current.error(errMsg(e, '保存回执设置失败'));
    } finally {
      setSavingSettings(false);
    }
  };

  const statusMeta = receipt ? STATUS_META[receipt.status] : null;
  const StatusIcon = statusMeta?.icon;
  const checks = receipt?.checks ?? [];
  const passedCount = checks.filter((c) => c.status === 'passed').length;
  const nonPassedChecks = checks.filter((c) => c.status !== 'passed');
  const fileList = receipt ? (receipt.dirtyFiles.length > 0 ? receipt.dirtyFiles : receipt.changedFiles) : [];

  return (
    <section className={cx('task-card', 'receipt-panel')} aria-label="交付回执">
      <div className="task-card-head receipt-head">
        <div className="task-card-title">
          <ShieldCheck size={15} aria-hidden="true" />
          <h2>交付回执</h2>
          {statusMeta && StatusIcon && (
            <span className={cx('receipt-status', `is-${statusMeta.tone}`)}>
              <StatusIcon size={12} aria-hidden="true" />
              {statusMeta.label}
            </span>
          )}
        </div>
        <div className="receipt-head-actions">
          <Button
            variant="ghost"
            size="sm"
            icon={<Settings2 size={13} />}
            aria-expanded={settingsOpen}
            disabled={generating}
            onClick={() => void toggleSettings()}
          >
            验证设置
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw size={13} />}
            loading={loading && !generating}
            disabled={generating}
            onClick={() => void refresh()}
          >
            刷新
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<ShieldCheck size={13} />}
            loading={generating}
            disabled={loading}
            onClick={() => void generate()}
          >
            {receipt ? '重新生成回执' : '生成回执'}
          </Button>
        </div>
      </div>

      {settingsOpen && (
        <div className="receipt-settings" role="region" aria-label="交付回执设置">
          {!settings ? (
            <div className="receipt-skeleton" aria-busy="true">
              <Loader2 size={14} className="spin" aria-hidden="true" /> 正在读取回执设置…
            </div>
          ) : (
            <>
              <label className="receipt-setting-check">
                <input
                  type="checkbox"
                  checked={settingsEnabled}
                  onChange={(e) => setSettingsEnabled(e.target.checked)}
                />
                <span>评审通过后自动生成回执；机器验证失败会自动返工（需要执行阶段可继续）</span>
              </label>
              <div className="receipt-setting-field">
                <label htmlFor="receipt-setting-commands">验证命令（每行一条，按顺序执行）</label>
                <textarea
                  id="receipt-setting-commands"
                  rows={3}
                  spellCheck={false}
                  value={settingsCommands}
                  onChange={(e) => setSettingsCommands(e.target.value)}
                  placeholder={'留空 = 自动探测 package.json 的 typecheck / type-check / build / test 脚本\n例如：npm run test -- --maxWorkers=50%'}
                />
              </div>
              <div className="receipt-setting-row">
                <label htmlFor="receipt-setting-timeout">
                  单条检查超时（秒）
                  <input
                    id="receipt-setting-timeout"
                    type="number"
                    min={1}
                    max={3600}
                    step={1}
                    value={settingsTimeoutSec}
                    onChange={(e) => setSettingsTimeoutSec(e.target.value)}
                  />
                </label>
                <span className="receipt-hint">留空命令时自动探测；修改设置后，下次自动或手动生成回执时生效。</span>
              </div>
              <div className="receipt-settings-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Settings2 size={13} />}
                  loading={savingSettings}
                  onClick={() => void saveSettings()}
                >
                  保存设置
                </Button>
                <Button variant="ghost" size="sm" disabled={savingSettings} onClick={() => setSettingsOpen(false)}>
                  取消
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {generating && (
        <div className="receipt-running" role="status">
          <Loader2 size={13} className="spin" aria-hidden="true" />
          <span>正在工作目录中运行验证检查并采集 Git 事实（逐项独立超时，可能需要一些时间）…</span>
        </div>
      )}

      {!loaded && !receipt ? (
        <div className="receipt-skeleton" aria-busy="true">
          <Loader2 size={14} className="spin" aria-hidden="true" /> 正在读取交付回执…
        </div>
      ) : !receipt ? (
        loadError ? (
          <div className="receipt-empty">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <p className="receipt-empty-title">暂时无法读取交付回执</p>
              <p className="receipt-empty-desc">{loadError}</p>
              <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void refresh()}>
                重试
              </Button>
            </div>
          </div>
        ) : (
          <div className="receipt-empty">
            <div className="receipt-empty-icon" aria-hidden="true">
              <ShieldCheck size={18} />
            </div>
            <div>
              <p className="receipt-empty-title">还没有交付回执</p>
              <p className="receipt-empty-desc">
                把「说做完了」变成机器可核验的交付证据：采集当前分支、提交与改动快照，运行验证命令并记录退出码、耗时与输出尾部，生成后可用 sha256 校验完整性。评审通过、进入验收前也会自动生成。
              </p>
            </div>
          </div>
        )
      ) : (
        <>
          <div className={cx('receipt-summary-row', `is-${STATUS_META[receipt.status].tone}`)}>
            <p className="receipt-summary">{receipt.summary || '—'}</p>
          </div>

          {receipt.status === 'failed' && (
            <div className="receipt-failures" role="group" aria-label="未通过的检查">
              <div className="receipt-failures-head">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>回执已生成，但机器验证未通过</span>
                {nonPassedChecks.length > 0 && (
                  <span className="receipt-failures-count">{nonPassedChecks.length} 项需处理</span>
                )}
              </div>
              {nonPassedChecks.map((c, i) => (
                <div key={`${i}-${c.command}`} className="receipt-failure">
                  <div className="receipt-failure-top">
                    <span className="receipt-failure-label">{c.label || c.command}</span>
                    <span className={cx('receipt-check-exit', `is-${CHECK_META[c.status].tone}`)}>
                      {checkExitLabel(c)}
                    </span>
                    <span className="receipt-check-time">{fmtDuration(c.durationMs)}</span>
                  </div>
                  <code className="receipt-failure-cmd">{c.command}</code>
                  {c.output ? (
                    <pre className="receipt-failure-output">{tailExcerpt(c.output)}</pre>
                  ) : (
                    <p className="receipt-failure-no-output">
                      该检查没有产生输出{c.timedOut ? '（运行超时被中止）' : ''}。
                    </p>
                  )}
                  <p className="receipt-failure-advice">
                    <Lightbulb size={12} aria-hidden="true" />
                    <span>{checkAdvice(c)}</span>
                  </p>
                </div>
              ))}
              <p className="receipt-failure-next">
                建议：按上述提示修复后点击「重新生成回执」复验；在机器验证通过前，这份回执不能作为可验收的交付证据。
              </p>
            </div>
          )}

          {receipt.status === 'inconclusive' && (
            <div className="receipt-inconclusive-advice">
              <Lightbulb size={13} aria-hidden="true" />
              <p>
                回执已生成，但机器无法判定是否通过。建议：在「验证设置」中补充可执行的验证命令（如
                typecheck / build / test），或确认工作目录可用后点击「重新生成回执」。
              </p>
            </div>
          )}

          <dl className="receipt-meta">
            <div>
              <dt>生成时间</dt>
              <dd>{fmtTime(receipt.createdAt)}</dd>
            </div>
            <div>
              <dt>提交</dt>
              <dd className="receipt-mono" title={receipt.commit || undefined}>
                {receipt.commit ? receipt.commit.slice(0, 10) : receipt.noRepo ? '非 Git 仓库' : '无提交'}
              </dd>
            </div>
            <div>
              <dt>分支</dt>
              <dd className="receipt-mono">{receipt.branch || '—'}</dd>
            </div>
            <div>
              <dt>工作树</dt>
              <dd>{worktreeLabel(receipt)}</dd>
            </div>
            <div>
              <dt>验证方式</dt>
              <dd>{receipt.mode === 'worktree' ? '干净临时工作树（HEAD）' : '真实工作目录'}</dd>
            </div>
            <div>
              <dt>耗时</dt>
              <dd>{fmtDuration(receipt.durationMs)}</dd>
            </div>
          </dl>

          {receipt.reason && (
            <div
              className={cx(
                'receipt-reason',
                receipt.status === 'failed' && 'is-fail',
                receipt.status === 'inconclusive' && 'is-warn'
              )}
            >
              <AlertTriangle size={13} aria-hidden="true" />
              <p>{receipt.reason}</p>
            </div>
          )}

          <div className="receipt-checks">
            <div className="receipt-section-label">
              <ListChecks size={13} aria-hidden="true" />
              <span>验证检查</span>
              {checks.length > 0 && (
                <span className="receipt-section-count">
                  {passedCount}/{checks.length} 通过
                </span>
              )}
            </div>
            {checks.length === 0 ? (
              <p className="receipt-no-checks">本次回执没有执行任何检查。</p>
            ) : (
              checks.map((c, i) => {
                const key = `${i}`;
                const open = !!expanded[key];
                const meta = CHECK_META[c.status];
                const CheckIcon = meta.icon;
                return (
                  <div key={key} className={cx('receipt-check', `is-${meta.tone}`)}>
                    <button
                      type="button"
                      className="receipt-check-head"
                      aria-expanded={open}
                      onClick={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
                    >
                      <span className="receipt-check-icon" aria-hidden="true">
                        <CheckIcon size={15} />
                      </span>
                      <span className="receipt-check-main">
                        <span className="receipt-check-label">{c.label || c.command}</span>
                        <code className="receipt-check-cmd">{c.command}</code>
                      </span>
                      <span className="receipt-check-metrics">
                        <span className={cx('receipt-check-exit', `is-${meta.tone}`)}>{checkExitLabel(c)}</span>
                        <span className="receipt-check-time">{fmtDuration(c.durationMs)}</span>
                        {open ? (
                          <ChevronDown size={14} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} aria-hidden="true" />
                        )}
                      </span>
                    </button>
                    {open && (
                      <div className="receipt-check-body">
                        {c.output ? (
                          <pre className="receipt-output">{c.output}</pre>
                        ) : (
                          <div className="receipt-output is-empty">该命令没有产生输出。</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {fileList.length > 0 && (
            <div className="receipt-files">
              <button
                type="button"
                className="receipt-files-toggle"
                aria-expanded={showFiles}
                onClick={() => setShowFiles((v) => !v)}
              >
                {showFiles ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                <span>
                  改动文件（未提交 {receipt.dirtyFiles.length} / 相对 HEAD {receipt.changedFiles.length}）
                </span>
              </button>
              {showFiles && (
                <div className="receipt-files-body">
                  {receipt.diffStat && <pre className="receipt-diffstat">{receipt.diffStat}</pre>}
                  <ul className="receipt-file-list">
                    {fileList.slice(0, 100).map((f) => {
                      const dirty = receipt.dirtyFiles.includes(f);
                      return (
                        <li key={f}>
                          <span className={cx('receipt-file-flag', dirty && 'is-dirty')}>{dirty ? 'M' : '·'}</span>
                          <code>{f}</code>
                        </li>
                      );
                    })}
                  </ul>
                  {fileList.length > 100 && <p className="receipt-hint">仅显示前 100 个文件，其余请导出 JSON 查看。</p>}
                </div>
              )}
            </div>
          )}

          {verifyResult && (
            <div className={cx('receipt-verify', verifyResult.valid ? 'is-pass' : 'is-fail')} role="status">
              {verifyResult.valid ? (
                <CheckCircle2 size={13} aria-hidden="true" />
              ) : (
                <XCircle size={13} aria-hidden="true" />
              )}
              <div>
                <p>
                  {verifyResult.valid
                    ? '完整性校验通过：回执内容与 payload_hash 一致，生成后未被改动。'
                    : '完整性校验失败：回执内容与 payload_hash 不一致，回执可能已被篡改或损坏。'}
                </p>
                {!verifyResult.valid && (
                  <p className="receipt-verify-hash">
                    重算：{verifyResult.expected || '（无法计算）'}
                    <br />
                    保存：{verifyResult.actual || '（缺失）'}
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="receipt-footer">
            <div className="receipt-footer-actions">
              <Button
                variant="ghost"
                size="sm"
                icon={<ShieldCheck size={13} />}
                loading={verifying}
                disabled={generating}
                onClick={() => void verify()}
              >
                校验完整性
              </Button>
              <a
                className="btn btn-ghost btn-sm receipt-export"
                href={api.receiptExportUrl(receipt.id, 'json')}
                download
              >
                <Download size={13} aria-hidden="true" />
                <span className="btn-label">导出 JSON</span>
              </a>
              <a
                className="btn btn-ghost btn-sm receipt-export"
                href={api.receiptExportUrl(receipt.id, 'junit')}
                download
              >
                <Download size={13} aria-hidden="true" />
                <span className="btn-label">导出 JUnit</span>
              </a>
            </div>
            <span className="receipt-hash" title={`payload_hash：${receipt.payloadHash}`}>
              sha256 {receipt.payloadHash.slice(0, 12)}…
            </span>
          </div>
        </>
      )}
    </section>
  );
}
