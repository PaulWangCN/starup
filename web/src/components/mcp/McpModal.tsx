import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api, errMsg, type McpPayload } from '../../api';
import type { McpServer, McpTransport } from '../../types';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select, Switch, Textarea } from '../ui';
import { cx } from '../../lib/cx';

export interface McpModalProps {
  open: boolean;
  /** null 表示新建 */
  server: McpServer | null;
  onClose: () => void;
  onSaved: (server: McpServer, created: boolean) => void;
}

const TRANSPORT_OPTIONS: { value: McpTransport; label: string }[] = [
  { value: 'stdio', label: 'stdio — 本地子进程' },
  { value: 'http', label: 'http — Streamable HTTP' },
  { value: 'sse', label: 'sse — SSE' },
];

function envToText(env: Record<string, string>): string {
  return Object.entries(env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function headersToText(headers: Record<string, string>): string {
  return Object.entries(headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function parseEnv(text: string): { value: Record<string, string>; error?: string } {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    const idx = raw.indexOf('=');
    if (idx <= 0) {
      return { value: out, error: `环境变量第 ${i + 1} 行格式应为 KEY=VALUE` };
    }
    const key = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1).trim();
    if (!key) return { value: out, error: `环境变量第 ${i + 1} 行缺少变量名` };
    out[key] = val;
  }
  return { value: out };
}

function parseHeaders(text: string): { value: Record<string, string>; error?: string } {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    const colon = raw.indexOf(':');
    const eq = raw.indexOf('=');
    let idx = -1;
    if (colon > 0 && eq > 0) idx = Math.min(colon, eq);
    else idx = colon > 0 ? colon : eq;
    if (idx <= 0) {
      return { value: out, error: `请求头第 ${i + 1} 行格式应为 Name: Value` };
    }
    const key = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1).trim();
    if (!key) return { value: out, error: `请求头第 ${i + 1} 行缺少名称` };
    out[key] = val;
  }
  return { value: out };
}

export function McpModal({ open, server, onClose, onSaved }: McpModalProps) {
  const toast = useToast();
  const isEdit = !!server;

  const [name, setName] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [envText, setEnvText] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [autoStart, setAutoStart] = useState(true);

  const [nameError, setNameError] = useState<string | undefined>();
  const [commandError, setCommandError] = useState<string | undefined>();
  const [urlError, setUrlError] = useState<string | undefined>();
  const [envError, setEnvError] = useState<string | undefined>();
  const [headersError, setHeadersError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (server) {
      setName(server.name);
      setTransport(server.transport);
      setCommand(server.command ?? '');
      setArgsText((server.args ?? []).join('\n'));
      setCwd(server.cwd ?? '');
      setEnvText(envToText(server.env));
      setUrl(server.url ?? '');
      setHeadersText(headersToText(server.headers));
      setEnabled(server.enabled);
      setAutoStart(server.autoStart);
      setAdvancedOpen(!!server.cwd || Object.keys(server.env ?? {}).length > 0);
    } else {
      setName('');
      setTransport('stdio');
      setCommand('');
      setArgsText('');
      setCwd('');
      setEnvText('');
      setUrl('');
      setHeadersText('');
      setEnabled(true);
      setAutoStart(true);
      setAdvancedOpen(false);
    }
    setNameError(undefined);
    setCommandError(undefined);
    setUrlError(undefined);
    setEnvError(undefined);
    setHeadersError(undefined);
    setFormError(null);
    setSaving(false);
  }, [open, server]);

  const save = async () => {
    if (saving) return;
    let hasError = false;
    const nextName = name.trim();
    if (!nextName) {
      setNameError('请输入服务名称');
      hasError = true;
    } else setNameError(undefined);

    const payload: McpPayload = {
      name: nextName,
      transport,
      enabled,
      autoStart,
    };

    if (transport === 'stdio') {
      const cmd = command.trim();
      if (!cmd) {
        setCommandError('stdio 传输需要填写启动命令');
        hasError = true;
      } else {
        setCommandError(undefined);
        payload.command = cmd;
        payload.args = argsText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        payload.cwd = cwd.trim();
      }
      const env = parseEnv(envText);
      if (env.error) {
        setEnvError(env.error);
        hasError = true;
      } else {
        setEnvError(undefined);
        payload.env = env.value;
      }
    } else {
      const u = url.trim();
      if (!u) {
        setUrlError('http / sse 传输需要填写服务 URL');
        hasError = true;
      } else if (!/^https?:\/\//i.test(u)) {
        setUrlError('URL 需以 http:// 或 https:// 开头');
        hasError = true;
      } else {
        setUrlError(undefined);
        payload.url = u;
      }
      const headers = parseHeaders(headersText);
      if (headers.error) {
        setHeadersError(headers.error);
        hasError = true;
      } else {
        setHeadersError(undefined);
        payload.headers = headers.value;
      }
    }

    if (hasError) return;

    setSaving(true);
    setFormError(null);
    try {
      const res = server ? await api.updateMcp(server.id, payload) : await api.createMcp(payload);
      const srv = res.server;
      if (srv.runtime.status === 'error') {
        toast.error(`「${srv.name}」已保存，但启动失败：${srv.runtime.error || '未知错误'}（请查看日志）`);
      } else {
        toast.success(server ? `已保存 MCP 服务「${srv.name}」` : `已添加 MCP 服务「${srv.name}」`);
      }
      onSaved(srv, !server);
      onClose();
    } catch (e) {
      const msg = errMsg(e, server ? '保存 MCP 服务失败' : '添加 MCP 服务失败');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      title={isEdit ? '编辑 MCP 服务' : '添加 MCP 服务'}
      subtitle={
        isEdit
          ? '保存后会先按新配置停止旧连接；启用且开启自动启动时会立即尝试启动，可能耗时数秒'
          : 'stdio 托管本地子进程；HTTP / SSE 仅做连接探测；只有 Tools 会注入模型'
      }
      width={580}
      footer={
        <>
          <span className="modal-foot-note">
            {transport === 'stdio' ? '启动时通过 stdio 与本地子进程通信' : '需要远端服务支持 MCP Streamable HTTP / SSE'}
          </span>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={saving}>
            {isEdit ? '保存修改' : '添加服务'}
          </Button>
        </>
      }
      ariaLabel={isEdit ? '编辑 MCP 服务' : '添加 MCP 服务'}
    >
      <div className="form-stack">
        <div className="form-grid-2">
          <Field label="名称" htmlFor="mcp-name" required error={nameError} hint="同一时间名称唯一（忽略大小写），用于工具命名与列表展示">
            <Input
              id="mcp-name"
              value={name}
              maxLength={80}
              placeholder="例如：filesystem / github"
              invalid={!!nameError}
              data-autofocus
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(undefined);
              }}
            />
          </Field>
          <Field label="传输方式" htmlFor="mcp-transport" required>
            <Select
              id="mcp-transport"
              value={transport}
              onChange={(e) => setTransport(e.target.value as McpTransport)}
            >
              {TRANSPORT_OPTIONS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {transport === 'stdio' ? (
          <>
            <Field label="命令" htmlFor="mcp-command" required error={commandError} hint="可执行文件或命令名，例如 npx、uvx、node、python">
              <Input
                id="mcp-command"
                mono
                spellCheck={false}
                value={command}
                placeholder="例如：npx"
                invalid={!!commandError}
                onChange={(e) => {
                  setCommand(e.target.value);
                  if (commandError) setCommandError(undefined);
                }}
              />
            </Field>
            <Field label="参数" htmlFor="mcp-args" hint="每行一个参数，忽略空行；不要给含空格的参数加引号，整行即一个参数">
              <Textarea
                id="mcp-args"
                mono
                rows={4}
                spellCheck={false}
                value={argsText}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:\\workspace'}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </Field>
            <div className={cx('advanced-box', advancedOpen && 'is-open')}>
              <button
                type="button"
                className="advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <ChevronDown size={14} className="advanced-chevron" aria-hidden="true" />
                高级：工作目录与环境变量
                <span className="advanced-summary">
                  {cwd.trim() ? '已设置 cwd' : '默认 cwd'} · {envText.trim() ? '已设置环境变量' : '无环境变量'}
                </span>
              </button>
              {advancedOpen && (
                <div className="advanced-body">
                  <Field label="工作目录 cwd" htmlFor="mcp-cwd" hint="子进程的工作目录（绝对路径）；留空使用服务默认目录">
                    <Input
                      id="mcp-cwd"
                      mono
                      spellCheck={false}
                      value={cwd}
                      placeholder="例如：D:\workspace\my-mcp-server"
                      onChange={(e) => setCwd(e.target.value)}
                    />
                  </Field>
                  <Field
                    label="环境变量"
                    htmlFor="mcp-env"
                    error={envError}
                    hint="每行一条 KEY=VALUE；等号分割，首尾去空白，值可包含等号；以 # 开头的行忽略"
                  >
                    <Textarea
                      id="mcp-env"
                      mono
                      rows={3}
                      spellCheck={false}
                      value={envText}
                      placeholder={'GITHUB_TOKEN=ghp_xxx\nLOG_LEVEL=info'}
                      invalid={!!envError}
                      onChange={(e) => {
                        setEnvText(e.target.value);
                        if (envError) setEnvError(undefined);
                      }}
                    />
                  </Field>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <Field
              label="URL"
              htmlFor="mcp-url"
              required
              error={urlError}
              hint={transport === 'http' ? 'Streamable HTTP 端点，例如 http://127.0.0.1:3000/mcp' : 'SSE 端点，例如 http://127.0.0.1:3000/sse'}
            >
              <Input
                id="mcp-url"
                mono
                spellCheck={false}
                type="url"
                value={url}
                placeholder="http://127.0.0.1:3000/mcp"
                invalid={!!urlError}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (urlError) setUrlError(undefined);
                }}
              />
            </Field>
            <Field
              label="请求头"
              htmlFor="mcp-headers"
              error={headersError}
              hint="每行一条 Name: Value（也支持 Name=Value）；用于 Authorization 等鉴权信息，以 # 开头的行忽略"
            >
              <Textarea
                id="mcp-headers"
                mono
                rows={3}
                spellCheck={false}
                value={headersText}
                placeholder={'Authorization: Bearer <token>\nX-Api-Key: ...'}
                invalid={!!headersError}
                onChange={(e) => {
                  setHeadersText(e.target.value);
                  if (headersError) setHeadersError(undefined);
                }}
              />
            </Field>
          </>
        )}

        <div className="mcp-switch-panel">
          <div className="mcp-switch-row">
            <div className="mcp-switch-text">
              <span className="mcp-switch-title">启用</span>
              <span className="mcp-switch-hint">停用会立即停止服务，且不会向任何 Agent 注入工具</span>
            </div>
            <Switch checked={enabled} onChange={setEnabled} label="启用该 MCP 服务" />
          </div>
          <div className="mcp-switch-row">
            <div className="mcp-switch-text">
              <span className="mcp-switch-title">自动启动</span>
              <span className="mcp-switch-hint">启用且开启时，Web 服务启动后会自动启动该服务</span>
            </div>
            <Switch checked={autoStart} onChange={setAutoStart} label="自动启动该 MCP 服务" />
          </div>
        </div>

        {formError && (
          <div className="inline-error" role="alert">
            {formError}
          </div>
        )}
      </div>
    </Modal>
  );
}
