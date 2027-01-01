import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, ArrowUp, CornerRightDown, Folder, HardDrive, Loader2, RefreshCw } from 'lucide-react';
import { api, errMsg } from '../api';
import { getDesktopBridge, pickNativeDirectory } from '../lib/desktop';
import type { FsListResponse } from '../types';
import { Button, Modal } from './ui';

export interface FsPickerProps {
  open: boolean;
  title?: string;
  /** 初始目录；空字符串表示驱动器列表 */
  initialPath?: string;
  onClose: () => void;
  onSelect: (path: string) => void;
}

function parentLabel(parent: string): string {
  if (parent === '') return '驱动器列表';
  const parts = parent.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : parent;
}

/** 目录选择器：驱动器列表 → 目录逐级进入；支持直接输入路径「前往」 */
export function FsPicker({ open, title = '选择目录', initialPath, onClose, onSelect }: FsPickerProps) {
  const [data, setData] = useState<FsListResponse | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listReqRef = useRef(0);

  // 桌面端（Electron preload 注入了 window.starupDesktop）用系统原生目录对话框替代 Web 弹窗
  const desktopAvailable = getDesktopBridge() !== null;
  const latestRef = useRef({ title, initialPath, onClose, onSelect });
  latestRef.current = { title, initialPath, onClose, onSelect };
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const nativeSeqRef = useRef(0);

  const load = useCallback(async (path: string) => {
    const reqId = ++listReqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.fsList(path || undefined);
      if (reqId !== listReqRef.current) return;
      setData(res);
      setInput(res.path);
    } catch (e) {
      if (reqId !== listReqRef.current) return;
      setError(errMsg(e, '读取目录失败'));
    } finally {
      if (reqId === listReqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || desktopAvailable) {
      listReqRef.current++;
      return;
    }
    setData(null);
    setError(null);
    setInput(initialPath ?? '');
    void load(initialPath ?? '');
  }, [open, initialPath, load, desktopAvailable]);

  // 仅在「打开」状态切换、桌面能力变化或用户点击重试时拉起原生对话框；
  // 父组件重渲染导致回调变化不会重复弹窗（回调从 latestRef 读取）。
  useEffect(() => {
    if (!open) {
      nativeSeqRef.current++;
      setNativeError(null);
      return;
    }
    if (!desktopAvailable) return;
    const seq = ++nativeSeqRef.current;
    setNativeError(null);
    const { title: pickTitle, initialPath: pickInitial, onClose: close, onSelect: select } = latestRef.current;
    void pickNativeDirectory({ title: pickTitle, defaultPath: pickInitial || undefined })
      .then((picked) => {
        if (seq !== nativeSeqRef.current) return;
        if (picked) select(picked);
        close();
      })
      .catch((e) => {
        if (seq !== nativeSeqRef.current) return;
        setNativeError(errMsg(e, '无法打开系统文件夹选择器'));
      });
    return () => {
      if (nativeSeqRef.current === seq) nativeSeqRef.current++;
    };
  }, [open, desktopAvailable, nativeAttempt]);

  const currentPath = data?.path ?? '';
  const isDriveList = currentPath === '';
  const parent = data?.parent ?? null;
  const dirs = data?.directories ?? [];

  const go = () => {
    const target = input.trim();
    if (loading && target === currentPath) return;
    void load(target);
  };

  const handleSelect = () => {
    if (!data || isDriveList || loading) return;
    onSelect(currentPath);
    onClose();
  };

  if (open && desktopAvailable) {
    return (
      <div className="desktop-native-layer">
        {nativeError ? (
          <div className="desktop-native-hint is-error" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span className="desktop-native-text">{nativeError}</span>
            <Button size="sm" variant="secondary" icon={<RefreshCw aria-hidden="true" size={12} />} onClick={() => setNativeAttempt((n) => n + 1)}>
              重试
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
          </div>
        ) : (
          <div className="desktop-native-hint" role="status" aria-live="polite">
            <Loader2 size={14} className="spin" aria-hidden="true" />
            <span className="desktop-native-text">正在打开文件夹选择器…</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width={560}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            icon={<CornerRightDown aria-hidden="true" size={14} />}
            onClick={handleSelect}
            disabled={!data || isDriveList || loading}
            title={isDriveList ? '请先进入一个目录（如 D:\\）再选择' : `选择 ${currentPath}`}
          >
            选择当前目录
          </Button>
        </>
      }
    >
      <div className="fs-picker">
        <div className="fs-bar">
          <input
            className="input mono fs-input"
            value={input}
            placeholder="输入或粘贴绝对路径，例如 D:\workspace"
            aria-label="目录路径"
            spellCheck={false}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                go();
              }
            }}
          />
          <Button variant="secondary" onClick={go} loading={loading && input.trim() !== currentPath} disabled={loading}>
            前往
          </Button>
        </div>

        <div className="fs-current" aria-live="polite">
          <span className="fs-current-icon" aria-hidden="true">
            {isDriveList ? <HardDrive aria-hidden="true" size={14} /> : <Folder aria-hidden="true" size={14} />}
          </span>
          <span className="fs-current-label">当前目录</span>
          <span className="fs-current-path mono" title={currentPath || '驱动器列表'}>
            {loading && !data ? '读取中…' : isDriveList ? '此电脑 · 驱动器列表' : currentPath}
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-ghost icon-btn-sm fs-refresh"
            aria-label="刷新当前目录"
            title="刷新当前目录"
            onClick={() => void load(currentPath)}
            disabled={loading}
          >
            <RefreshCw aria-hidden="true" size={13} className={loading ? 'spin' : undefined} />
          </button>
        </div>

        {error && (
          <div className="inline-error fs-error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="fs-error-text">{error}</span>
            <Button size="sm" variant="secondary" onClick={() => void load(currentPath)}>
              重试
            </Button>
          </div>
        )}

        <div className="fs-list" role="listbox" aria-label="子目录列表">
          {loading && !data ? (
            <div className="fs-state">
              <Loader2 size={15} className="spin" aria-hidden="true" /> 正在读取目录…
            </div>
          ) : data ? (
            <>
              {parent !== null && (
                <button type="button" className="fs-row fs-row-parent" onClick={() => void load(parent)}>
                  <span className="fs-row-icon" aria-hidden="true">
                    <ArrowUp aria-hidden="true" size={15} />
                  </span>
                  <span className="fs-row-name">.. 返回上级</span>
                  <span className="fs-row-sub mono">{parentLabel(parent)}</span>
                </button>
              )}
              {dirs.length === 0 ? (
                <div className="fs-state fs-state-empty">此目录下没有子目录</div>
              ) : (
                dirs.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    className="fs-row"
                    role="option"
                    aria-selected={false}
                    title={`进入 ${d.path}`}
                    onClick={() => void load(d.path)}
                  >
                    <span className="fs-row-icon" aria-hidden="true">
                      {isDriveList ? <HardDrive aria-hidden="true" size={15} /> : <Folder aria-hidden="true" size={15} />}
                    </span>
                    <span className="fs-row-name">{d.name}</span>
                    {isDriveList && (
                      <span className="fs-row-enter">
                        进入 <ArrowRight size={12} aria-hidden="true" />
                      </span>
                    )}
                  </button>
                ))
              )}
            </>
          ) : (
            !error && <div className="fs-state">暂无内容</div>
          )}
        </div>

        <div className="fs-hint">点击目录进入；也可在上方输入绝对路径后按 Enter 或点击「前往」。</div>
      </div>
    </Modal>
  );
}
