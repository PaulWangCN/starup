import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Globe, KeyRound, RefreshCw, Search, ShieldCheck, XCircle } from 'lucide-react';
import { api, errMsg } from '../../api';
import type {
  WebSearchConfigUpdate,
  WebSearchConfigView,
  WebSearchEngineId,
  WebSearchKeyedProvider,
  WebSearchProviderId,
  WebSearchTestResult,
} from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, Spinner } from '../ui';
import '../../styles/settings-websearch.css';

const ENGINE_LABEL: Record<WebSearchEngineId, string> = {
  'bing-rss': 'Bing RSS',
  duckduckgo: 'DuckDuckGo',
  wikipedia: '维基百科',
  searxng: 'SearXNG',
  tavily: 'Tavily',
  brave: 'Brave Search',
  exa: 'Exa',
};

const MODE_GROUPS: Array<{ label: string; options: Array<{ value: WebSearchProviderId; label: string }> }> = [
  {
    label: '推荐',
    options: [
      { value: 'auto', label: '自动（增强源优先，免费来源兜底）' },
      { value: 'keyless', label: '仅免费无密钥来源' },
    ],
  },
  {
    label: '自建 / 增强 API',
    options: [
      { value: 'searxng', label: 'SearXNG 实例' },
      { value: 'tavily', label: 'Tavily API' },
      { value: 'brave', label: 'Brave Search API' },
      { value: 'exa', label: 'Exa API' },
    ],
  },
  {
    label: '指定免费来源',
    options: [
      { value: 'bing-rss', label: 'Bing RSS' },
      { value: 'duckduckgo', label: 'DuckDuckGo' },
      { value: 'wikipedia', label: '维基百科' },
    ],
  },
];

const KEY_PROVIDERS: Array<{ id: WebSearchKeyedProvider; label: string; hint: string }> = [
  { id: 'tavily', label: 'Tavily API Key', hint: '每月有一定免费额度，结果稳定，适合作为主力搜索源' },
  { id: 'brave', label: 'Brave Search API Key', hint: '独立索引，免费档每月 2000 次查询' },
  { id: 'exa', label: 'Exa API Key', hint: '语义检索，适合技术资料与文档' },
];

const LIMITS = {
  maxResults: { min: 1, max: 10, def: 6 },
  fetchPages: { min: 0, max: 3, def: 1 },
  timeoutMs: { min: 1000, max: 30000, def: 10000 },
};

interface FormState {
  mode: WebSearchProviderId;
  maxResults: string;
  fetchPages: string;
  timeoutMs: string;
  proxyUrl: string;
  searxngUrl: string;
  keys: Record<WebSearchKeyedProvider, string>;
  clear: Record<WebSearchKeyedProvider, boolean>;
}

function formFromView(view: WebSearchConfigView): FormState {
  return {
    mode: view.mode,
    maxResults: String(view.maxResults),
    fetchPages: String(view.fetchPages),
    timeoutMs: String(view.timeoutMs),
    proxyUrl: view.proxyUrl,
    searxngUrl: view.searxngUrl,
    keys: { tavily: '', brave: '', exa: '' },
    clear: { tavily: false, brave: false, exa: false },
  };
}

function parseBounded(raw: string, limit: { min: number; max: number; def: number }): number | null {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < limit.min || n > limit.max) return null;
  return n;
}

export function WebSearchPanel() {
  const toast = useToast();
  const [config, setConfig] = useState<WebSearchConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<WebSearchTestResult | null>(null);

  const applyView = useCallback((view: WebSearchConfigView) => {
    setConfig(view);
    const next = formFromView(view);
    setForm(next);
    setSavedSnapshot(JSON.stringify(next));
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const view = await api.getWebSearchConfig();
        applyView(view);
        setLoadError(null);
      } catch (e) {
        if (!silent) setLoadError(errMsg(e, '加载联网搜索配置失败'));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [applyView]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const patch = (p: Partial<FormState>) => setForm((prev) => (prev ? { ...prev, ...p } : prev));

  const parsed = useMemo(() => {
    if (!form) return null;
    return {
      maxResults: parseBounded(form.maxResults, LIMITS.maxResults),
      fetchPages: parseBounded(form.fetchPages, LIMITS.fetchPages),
      timeoutMs: parseBounded(form.timeoutMs, LIMITS.timeoutMs),
    };
  }, [form]);

  const dirty = !!form && JSON.stringify(form) !== savedSnapshot;
  const valid = !!form && !!parsed && parsed.maxResults !== null && parsed.fetchPages !== null && parsed.timeoutMs !== null;
  const rangeErrors = useMemo(() => {
    if (!form || !parsed) return [];
    const errs: string[] = [];
    if (parsed.maxResults === null) errs.push(`最大结果数需为 ${LIMITS.maxResults.min}–${LIMITS.maxResults.max} 的整数`);
    if (parsed.fetchPages === null) errs.push(`自动抓取页数需为 ${LIMITS.fetchPages.min}–${LIMITS.fetchPages.max} 的整数`);
    if (parsed.timeoutMs === null) errs.push(`单次超时需为 ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max} 毫秒的整数`);
    return errs;
  }, [form, parsed]);

  const save = async () => {
    if (!form || !parsed || !valid || !dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    const body: WebSearchConfigUpdate = {
      mode: form.mode,
      maxResults: parsed.maxResults as number,
      fetchPages: parsed.fetchPages as number,
      timeoutMs: parsed.timeoutMs as number,
      proxyUrl: form.proxyUrl.trim(),
      searxngUrl: form.searxngUrl.trim(),
    };
    const apiKeys: Partial<Record<WebSearchKeyedProvider, string>> = {};
    const clearApiKeys: WebSearchKeyedProvider[] = [];
    for (const { id } of KEY_PROVIDERS) {
      if (form.clear[id]) clearApiKeys.push(id);
      else if (form.keys[id].trim()) apiKeys[id] = form.keys[id].trim();
    }
    if (Object.keys(apiKeys).length > 0) body.apiKeys = apiKeys;
    if (clearApiKeys.length > 0) body.clearApiKeys = clearApiKeys;
    try {
      const view = await api.putWebSearchConfig(body);
      applyView(view);
      setTestResult(null);
      toast.success('联网搜索配置已保存，下一次工具调用即生效');
    } catch (e) {
      const msg = errMsg(e, '保存联网搜索配置失败');
      setSaveError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testWebSearch({ query: 'StarUp harness agent' });
      setTestResult(res);
      if (res.ok) toast.success(`搜索可用：${res.provider ? ENGINE_LABEL[res.provider] : '未知引擎'} · ${res.resultCount ?? 0} 条结果`);
      else toast.error(res.error || '搜索测试未返回结果，请检查网络或代理配置');
    } catch (e) {
      const msg = errMsg(e, '测试联网搜索失败');
      setTestResult({ ok: false, provider: null, error: msg });
      toast.error(msg);
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="section-card ws-card" aria-labelledby="settings-websearch-title">
      <div className="section-head">
        <div className="section-head-main">
          <h2 className="section-title" id="settings-websearch-title">
            <span className="section-icon">
              <Globe size={16} aria-hidden="true" />
            </span>
            联网搜索
          </h2>
          <p className="section-desc">
            Agent 通过内置 <code className="mono">web_search</code> 与 <code className="mono">web_fetch</code> 工具检索并阅读网页。默认<strong>自动模式</strong>
            优先使用你配置的增强源，没有则直接用免费无密钥来源（Bing RSS / DuckDuckGo / 维基百科），单个来源失败会依次回退并自动熔断。抓取页面仅允许公网
            HTTP(S)，每一跳重定向都会重新校验并拒绝内网、回环与元数据地址，结果按「外部不可信内容」标注。
          </p>
        </div>
        <div className="ws-head-actions">
          <Badge variant={config?.configError ? 'warn' : 'success'} dot>
            {config?.configError ? '配置需修正' : '开箱可用'}
          </Badge>
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw size={13} />}
            loading={loading}
            onClick={() => void load()}
          >
            刷新
          </Button>
        </div>
      </div>

      {loading && !config && !loadError && (
        <div className="ws-loading" aria-busy="true">
          <Spinner size={16} />
          <span>正在读取联网搜索配置…</span>
        </div>
      )}

      {loadError && !config && (
        <div className="ws-inline-error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{loadError}</span>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}

      {config && form && (
        <>
          {config.configError && (
            <div className="ws-callout is-warn" role="status">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{config.configError}</span>
            </div>
          )}

          <div className="ws-chain" aria-label="当前搜索尝试顺序">
            <span className="ws-chain-label">当前尝试顺序</span>
            <div className="ws-chain-items">
              {config.activeChain.length === 0 ? (
                <span className="ws-chain-empty">无可用引擎：请配置密钥、SearXNG 地址或切回自动 / 免费模式</span>
              ) : (
                config.activeChain.map((engine, index) => (
                  <span className="ws-chain-item" key={`${engine}-${index}`}>
                    <span className="ws-chain-index">{index + 1}</span>
                    {ENGINE_LABEL[engine]}
                  </span>
                ))
              )}
            </div>
          </div>

          <div className="ws-grid">
            <label className="ws-field">
              <span className="ws-field-label">搜索模式</span>
              <select
                className="ws-input"
                aria-label="搜索模式"
                value={form.mode}
                onChange={(e) => patch({ mode: e.target.value as WebSearchProviderId })}
              >
                {MODE_GROUPS.map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>

            <label className="ws-field">
              <span className="ws-field-label">最大结果数</span>
              <input
                className="ws-input"
                aria-label="最大结果数"
                type="number"
                inputMode="numeric"
                min={LIMITS.maxResults.min}
                max={LIMITS.maxResults.max}
                step={1}
                value={form.maxResults}
                onChange={(e) => patch({ maxResults: e.target.value })}
              />
              <span className="ws-field-hint">
                {LIMITS.maxResults.min}–{LIMITS.maxResults.max} 条，默认 {LIMITS.maxResults.def}
              </span>
            </label>

            <label className="ws-field">
              <span className="ws-field-label">自动抓取页数</span>
              <input
                className="ws-input"
                aria-label="自动抓取页数"
                type="number"
                inputMode="numeric"
                min={LIMITS.fetchPages.min}
                max={LIMITS.fetchPages.max}
                step={1}
                value={form.fetchPages}
                onChange={(e) => patch({ fetchPages: e.target.value })}
              />
              <span className="ws-field-hint">
                搜索结果中自动阅读前 N 篇正文（0–{LIMITS.fetchPages.max}），默认 {LIMITS.fetchPages.def}
              </span>
            </label>

            <label className="ws-field">
              <span className="ws-field-label">单次超时（毫秒）</span>
              <input
                className="ws-input"
                aria-label="单次超时毫秒"
                type="number"
                inputMode="numeric"
                min={LIMITS.timeoutMs.min}
                max={LIMITS.timeoutMs.max}
                step={500}
                value={form.timeoutMs}
                onChange={(e) => patch({ timeoutMs: e.target.value })}
              />
              <span className="ws-field-hint">
                {LIMITS.timeoutMs.min}–{LIMITS.timeoutMs.max} ms，默认 {LIMITS.timeoutMs.def}
              </span>
            </label>

            <label className="ws-field ws-field-wide">
              <span className="ws-field-label">SearXNG 实例地址（可选）</span>
              <input
                className="ws-input"
                aria-label="SearXNG 实例地址"
                type="url"
                placeholder="例如 https://searx.example.com（自建或可信公共实例）"
                value={form.searxngUrl}
                onChange={(e) => patch({ searxngUrl: e.target.value })}
                spellCheck={false}
              />
              <span className="ws-field-hint">选择 SearXNG 模式时必填；留空则不启用</span>
            </label>

            <label className="ws-field ws-field-wide">
              <span className="ws-field-label">代理地址（可选）</span>
              <input
                className="ws-input"
                aria-label="代理地址"
                type="url"
                placeholder="例如 http://127.0.0.1:7890（留空表示直连）"
                value={form.proxyUrl}
                onChange={(e) => patch({ proxyUrl: e.target.value })}
                spellCheck={false}
              />
              <span className="ws-field-hint">仅用于联网搜索与网页抓取，支持 http(s) 代理；凭据不会出现在界面与日志中</span>
            </label>
          </div>

          <div className="ws-keys">
            <div className="ws-keys-head">
              <KeyRound size={14} aria-hidden="true" />
              <span>可选增强源密钥</span>
              <span className="ws-keys-note">均为可选；密钥使用本机主密钥 AES-256-GCM 加密保存，界面只显示掩码</span>
            </div>
            {KEY_PROVIDERS.map(({ id, label, hint }) => {
              const status = config.keys[id];
              const clearing = form.clear[id];
              return (
                <div className="ws-key-row" key={id}>
                  <div className="ws-key-meta">
                    <span className="ws-key-label">{label}</span>
                    <span className="ws-key-hint">{hint}</span>
                  </div>
                  <div className="ws-key-control">
                    {status.configured ? (
                      <Badge variant={clearing ? 'neutral' : 'accent'} dot>
                        {clearing ? '保存后清除' : `已配置 ${status.masked}`}
                      </Badge>
                    ) : (
                      <Badge variant="neutral">未配置</Badge>
                    )}
                    <input
                      className="ws-input ws-key-input"
                      aria-label={label}
                      type="password"
                      autoComplete="off"
                      placeholder={status.configured ? '输入新密钥可替换（留空保持不变）' : '粘贴 API Key'}
                      value={form.keys[id]}
                      disabled={clearing}
                      onChange={(e) => patch({ keys: { ...form.keys, [id]: e.target.value } })}
                      spellCheck={false}
                    />
                    {status.configured && (
                      <button
                        type="button"
                        className="ws-key-clear"
                        aria-pressed={clearing}
                        onClick={() => patch({ clear: { ...form.clear, [id]: !clearing }, keys: clearing ? form.keys : { ...form.keys, [id]: '' } })}
                      >
                        {clearing ? '撤销清除' : '清除密钥'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="ws-safety">
            <ShieldCheck size={14} aria-hidden="true" />
            <span>联网搜索与网页抓取均为只读工具；抓取内容会带不可信边界提示，不会执行页面中的指令。可用性取决于你的网络环境，中国大陆网络建议配置代理或使用 Tavily / SearXNG。</span>
          </div>

          {rangeErrors.length > 0 && (
            <div className="ws-inline-error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{rangeErrors.join('；')}</span>
            </div>
          )}
          {saveError && (
            <div className="ws-inline-error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{saveError}</span>
            </div>
          )}

          <div className="ws-actions">
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!valid || !dirty || saving}
              onClick={() => void save()}
            >
              {dirty ? '保存配置' : '配置已保存'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<Search size={13} />}
              loading={testing}
              onClick={() => void runTest()}
            >
              测试搜索
            </Button>
            {dirty && valid && <span className="ws-actions-note">有未保存的修改，保存后测试才会使用新配置</span>}
          </div>

          {testResult && (
            <div className={`ws-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`} role="status" aria-live="polite">
              <div className="ws-test-head">
                {testResult.ok ? (
                  <CheckCircle2 size={15} aria-hidden="true" />
                ) : (
                  <XCircle size={15} aria-hidden="true" />
                )}
                <strong>
                  {testResult.ok
                    ? `测试通过 · ${testResult.provider ? ENGINE_LABEL[testResult.provider] : '未知引擎'} · ${testResult.resultCount ?? 0} 条结果${
                        typeof testResult.totalMs === 'number' ? ` · ${testResult.totalMs}ms` : ''
                      }`
                    : `测试未通过${testResult.error ? `：${testResult.error}` : ''}`}
                </strong>
              </div>
              {testResult.ok && testResult.sample && testResult.sample.length > 0 && (
                <ul className="ws-test-sample">
                  {testResult.sample.map((item, idx) => (
                    <li key={`${item.url}-${idx}`}>
                      <span className="ws-test-sample-title">{item.title}</span>
                      <span className="ws-test-sample-url">{item.url}</span>
                    </li>
                  ))}
                </ul>
              )}
              {testResult.attempts && testResult.attempts.length > 0 && (
                <div className="ws-test-attempts">
                  {testResult.attempts.map((attempt, idx) => (
                    <span
                      key={`${attempt.engine}-${idx}`}
                      className={`ws-attempt ${attempt.ok ? 'is-ok' : attempt.skipped ? 'is-skip' : 'is-fail'}`}
                      title={attempt.error || (attempt.skipped ? '熔断期内跳过' : `耗时 ${attempt.durationMs}ms`)}
                    >
                      {ENGINE_LABEL[attempt.engine]} · {attempt.ok ? `${attempt.resultCount ?? 0} 条` : attempt.skipped ? '熔断跳过' : `失败（${attempt.durationMs}ms）`}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
