import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Globe, RefreshCw, Search, ShieldCheck, XCircle } from 'lucide-react';
import { api, errMsg } from '../../api';
import type {
  WebSearchConfigUpdate,
  WebSearchConfigView,
  WebSearchEngineHealth,
  WebSearchEngineId,
  WebSearchProviderId,
  WebSearchTestResult,
} from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, Spinner, Switch } from '../ui';
import '../../styles/settings-websearch.css';

/** 全部搜索引擎（与服务端 WEB_SEARCH_ENGINES 顺序一致）。 */
const ENGINE_ORDER: WebSearchEngineId[] = [
  'deepseek',
  'bing-html',
  'baidu',
  'so360',
  'bing-rss',
  'duckduckgo',
  'wikipedia',
  'brave-html',
  'mojeek',
  'google-html',
  'marginalia',
];

const ENGINE_LABEL: Record<WebSearchEngineId, string> = {
  deepseek: 'DeepSeek 搜索 API',
  'bing-html': 'Bing 网页版',
  baidu: '百度',
  so360: '360 搜索',
  'bing-rss': 'Bing RSS',
  duckduckgo: 'DuckDuckGo',
  wikipedia: '维基百科',
  'brave-html': 'Brave（HTML）',
  mojeek: 'Mojeek',
  'google-html': 'Google（HTML）',
  marginalia: 'Marginalia',
};

interface EngineMeta {
  /** 该引擎是否通过抓取搜索页实现（best-effort，可能被限流或改版影响）。 */
  bestEffort: boolean;
  hint: string;
}

const ENGINE_META: Record<WebSearchEngineId, EngineMeta> = {
  deepseek: { bestEffort: false, hint: 'DeepSeek 官方搜索与网页抓取 API；结果质量最好，需要配置 API Key，默认启用' },
  'bing-html': { bestEffort: true, hint: '必应网页版搜索，标题与摘要相关性好；默认启用，best-effort' },
  baidu: { bestEffort: true, hint: '百度网页搜索；默认关闭（首次可返回，但连续请求很快触发安全验证）' },
  so360: { bestEffort: true, hint: '360 搜索网页版，中文备用来源；默认启用，best-effort' },
  'bing-rss': { bestEffort: false, hint: 'RSS 接口；默认关闭（实测结果相关性一般）' },
  duckduckgo: { bestEffort: true, hint: 'HTML 接口；默认关闭（常触发反爬验证）' },
  wikipedia: { bestEffort: false, hint: '维基百科条目检索；默认关闭（易被上游 429 限流）' },
  'brave-html': { bestEffort: true, hint: '独立索引；默认关闭（易被 429 限流）' },
  mojeek: { bestEffort: true, hint: '独立索引；默认关闭（易触发反爬）' },
  'google-html': { bestEffort: true, hint: '默认关闭；best-effort，易被限流或触发验证码' },
  marginalia: { bestEffort: true, hint: '小型独立索引，偏技术长文；默认关闭，best-effort' },
};

const MODE_GROUPS: Array<{ label: string; options: Array<{ value: WebSearchProviderId; label: string }> }> = [
  {
    label: '推荐',
    options: [
      { value: 'auto', label: '自动（并发查询全部已启用引擎，结果按 RRF 融合）' },
      { value: 'keyless', label: '仅免密钥网页双源（Bing 网页版 / 360 搜索）' },
    ],
  },
  {
    label: '指定单个搜索引擎',
    options: ENGINE_ORDER.map((id) => ({
      value: id as WebSearchProviderId,
      label: `${ENGINE_LABEL[id]}${ENGINE_META[id].bestEffort ? '（best-effort）' : ''}`,
    })),
  },
];

const LIMITS = {
  maxResults: { min: 1, max: 10, def: 6 },
  fetchPages: { min: 0, max: 3, def: 1 },
  timeoutMs: { min: 1000, max: 30000, def: 10000 },
};

/** 2027-01 实测可用的免密钥推荐引擎；恢复推荐时 DeepSeek 开关保持用户当前选择（未配 Key 时自动跳过）。 */
const RECOMMENDED_ON: WebSearchEngineId[] = ['bing-html', 'so360'];

interface FormState {
  mode: WebSearchProviderId;
  maxResults: string;
  fetchPages: string;
  timeoutMs: string;
  proxyUrl: string;
  engines: Record<WebSearchEngineId, boolean>;
  /** 新输入的 DeepSeek API Key（只随保存提交，不回显已保存的 Key）。 */
  deepseekApiKey: string;
  /** 勾选后保存时清除已加密保存的 Key。 */
  clearDeepseekKey: boolean;
}

function enginesFromView(view: WebSearchConfigView): Record<WebSearchEngineId, boolean> {
  const out = {} as Record<WebSearchEngineId, boolean>;
  for (const id of ENGINE_ORDER) out[id] = view.engines ? view.engines[id] === true : false;
  return out;
}

function recommendedEngines(current: Record<WebSearchEngineId, boolean>): Record<WebSearchEngineId, boolean> {
  const out = {} as Record<WebSearchEngineId, boolean>;
  for (const id of ENGINE_ORDER) out[id] = id === 'deepseek' ? current.deepseek : RECOMMENDED_ON.includes(id);
  return out;
}

function formFromView(view: WebSearchConfigView): FormState {
  return {
    mode: view.mode,
    maxResults: String(view.maxResults),
    fetchPages: String(view.fetchPages),
    timeoutMs: String(view.timeoutMs),
    proxyUrl: view.proxyUrl,
    engines: enginesFromView(view),
    deepseekApiKey: '',
    clearDeepseekKey: false,
  };
}

function parseBounded(raw: string, limit: { min: number; max: number; def: number }): number | null {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < limit.min || n > limit.max) return null;
  return n;
}

function engineLabel(engine: string): string {
  return ENGINE_LABEL[engine as WebSearchEngineId] ?? engine;
}

function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtLatency(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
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
  const [health, setHealth] = useState<WebSearchEngineHealth[] | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);

  const applyView = useCallback((view: WebSearchConfigView) => {
    setConfig(view);
    const next = formFromView(view);
    setForm(next);
    setSavedSnapshot(JSON.stringify(next));
  }, []);

  const loadHealth = useCallback(async () => {
    setHealthLoading(true);
    try {
      const res = await api.getWebSearchEngines();
      setHealth(res.engines);
      setHealthError(null);
    } catch (e) {
      setHealthError(errMsg(e, '加载引擎健康状态失败'));
    } finally {
      setHealthLoading(false);
    }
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
      void loadHealth();
    },
    [applyView, loadHealth]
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
  const deepseekKeyAvailable = !!form && (!!form.deepseekApiKey.trim() || (!!config?.hasDeepseekKey && !form.clearDeepseekKey));
  const deepseekNeedsKey = !!form && (form.engines.deepseek || form.mode === 'deepseek') && !deepseekKeyAvailable;
  const valid =
    !!form &&
    !!parsed &&
    parsed.maxResults !== null &&
    parsed.fetchPages !== null &&
    parsed.timeoutMs !== null &&
    !deepseekNeedsKey;
  const enabledCount = form ? ENGINE_ORDER.filter((id) => form.engines[id]).length : 0;
  const rangeErrors = useMemo(() => {
    if (!form || !parsed) return [];
    const errs: string[] = [];
    if (parsed.maxResults === null) errs.push(`最大结果数需为 ${LIMITS.maxResults.min}–${LIMITS.maxResults.max} 的整数`);
    if (parsed.fetchPages === null) errs.push(`自动抓取页数需为 ${LIMITS.fetchPages.min}–${LIMITS.fetchPages.max} 的整数`);
    if (parsed.timeoutMs === null) errs.push(`单次超时需为 ${LIMITS.timeoutMs.min}–${LIMITS.timeoutMs.max} 毫秒的整数`);
    if (deepseekNeedsKey) {
      const clearing = form.clearDeepseekKey && !form.deepseekApiKey.trim();
      errs.push(
        clearing
          ? '已取消清除 DeepSeek API Key 或关闭 DeepSeek 引擎，二者需满足其一'
          : '已启用 DeepSeek 搜索但未配置 API Key：请填写 DeepSeek API Key，或关闭 DeepSeek 引擎'
      );
    }
    return errs;
  }, [form, parsed, deepseekNeedsKey]);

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
      engines: { ...form.engines },
    };
    if (form.clearDeepseekKey) body.deepseekApiKey = null;
    else if (form.deepseekApiKey.trim()) body.deepseekApiKey = form.deepseekApiKey.trim();
    try {
      const view = await api.putWebSearchConfig(body);
      applyView(view);
      setTestResult(null);
      toast.success('联网搜索配置已保存，下一次工具调用即生效');
      void loadHealth();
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
      if (res.ok) toast.success(`搜索可用：${res.provider ? engineLabel(res.provider) : '未知引擎'} · ${res.resultCount ?? 0} 条结果`);
      else toast.error(res.error || '搜索测试未返回结果，请检查网络或代理配置');
    } catch (e) {
      const msg = errMsg(e, '测试联网搜索失败');
      setTestResult({ ok: false, provider: null, error: msg });
      toast.error(msg);
    } finally {
      setTesting(false);
      void loadHealth();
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
            Agent 通过内置 <code className="mono">web_search</code> 与 <code className="mono">web_fetch</code> 工具检索并阅读网页。默认只启用 2027-01
            实测稳定的来源：DeepSeek 搜索 API（需 Key，未配置时自动跳过）、Bing 网页版、360 搜索；<strong>自动模式</strong>
            并发查询全部已启用引擎后做 RRF 融合，单个引擎失败会自动熔断，并如实显示在下方「引擎健康」中。其余引擎保留为可选项（best-effort，可能受反爬或限流影响）。抓取页面仅允许公网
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
            icon={<RefreshCw aria-hidden="true" size={13} />}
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
            <span className="ws-chain-label">当前查询引擎</span>
            <div className="ws-chain-items">
              {config.activeChain.length === 0 ? (
                <span className="ws-chain-empty">无可用引擎：请启用至少一个搜索引擎，或切换搜索模式</span>
              ) : (
                config.activeChain.map((engine, index) => (
                  <span className="ws-chain-item" key={`${engine}-${index}`}>
                    <span className="ws-chain-index">{index + 1}</span>
                    {engineLabel(engine)}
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
              <span className="ws-field-hint">自动与仅免密钥双源模式只查询下方已启用的引擎；未配置 DeepSeek Key 时自动跳过 DeepSeek</span>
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

            <label className="ws-field ws-field-wide">
              <span className="ws-field-label">DeepSeek API Key（用于 DeepSeek 搜索与网页抓取兜底）</span>
              <input
                className="ws-input"
                aria-label="DeepSeek API Key"
                type="password"
                autoComplete="off"
                placeholder={config?.hasDeepseekKey ? '已配置（加密保存）；留空表示不修改' : 'sk-...（也可用环境变量 DEEPSEEK_API_KEY）'}
                value={form.deepseekApiKey}
                onChange={(e) => patch({ deepseekApiKey: e.target.value, clearDeepseekKey: false })}
                spellCheck={false}
              />
              <span className="ws-field-hint">
                {config?.hasDeepseekKey ? '当前已配置 Key' : '当前未配置 Key'}；保存后加密存储，界面与日志不再显示明文
              </span>
            </label>

            {config?.hasDeepseekKey && (
              <label className="ws-field ws-field-wide ws-checkbox-field">
                <input
                  type="checkbox"
                  checked={form.clearDeepseekKey}
                  onChange={(e) => patch({ clearDeepseekKey: e.target.checked, deepseekApiKey: '' })}
                />
                <span>清除已保存的 DeepSeek API Key（可改用环境变量 DEEPSEEK_API_KEY）</span>
              </label>
            )}
          </div>

          <div className="ws-engines">
            <div className="ws-engines-head">
              <span>启用的搜索引擎</span>
              <span className="ws-engines-note">
                已启用 {enabledCount} / {ENGINE_ORDER.length}；关闭的引擎不会被查询，「自动」模式会并发查询全部已启用引擎；恢复推荐不会改动 DeepSeek 开关
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="ws-engines-reset"
                onClick={() => patch({ engines: recommendedEngines(form.engines) })}
              >
                恢复推荐引擎
              </Button>
            </div>
            <div className="ws-engine-list">
              {ENGINE_ORDER.map((id) => {
                const meta = ENGINE_META[id];
                const on = form.engines[id];
                return (
                  <div className="ws-engine-row" key={id}>
                    <div className="ws-engine-meta">
                      <span className="ws-engine-label">
                        {ENGINE_LABEL[id]}
                        {meta.bestEffort && <Badge variant="outline">best-effort</Badge>}
                      </span>
                      <span className="ws-engine-hint">{meta.hint}</span>
                    </div>
                    <div className="ws-engine-control">
                      <span className="ws-engine-state">{on ? '已启用' : '未启用'}</span>
                      <Switch
                        checked={on}
                        label={`启用 ${ENGINE_LABEL[id]}`}
                        onChange={(next) => patch({ engines: { ...form.engines, [id]: next } })}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="ws-safety">
            <ShieldCheck size={14} aria-hidden="true" />
            <span>
              联网搜索与网页抓取均为只读工具；抓取内容会带不可信边界提示，不会执行页面中的指令。无密钥引擎可用性取决于你的网络环境，中国大陆网络建议配置代理；DeepSeek 搜索 API 需要单独配置 Key。
            </span>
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
              icon={<Search aria-hidden="true" size={13} />}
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
                    ? `测试通过 · ${testResult.provider ? engineLabel(testResult.provider) : '未知引擎'} · ${testResult.resultCount ?? 0} 条结果${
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
                      {engineLabel(attempt.engine)} · {attempt.ok ? `${attempt.resultCount ?? 0} 条` : attempt.skipped ? '熔断跳过' : `失败（${attempt.durationMs}ms）`}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="ws-health" aria-label="引擎健康">
            <div className="ws-health-head">
              <span className="ws-health-title">
                <Activity size={14} aria-hidden="true" />
                引擎健康
              </span>
              <span className="ws-health-note">
                进程内统计：调用次数、最近成功/失败与熔断状态（重启后清零），测试搜索后会刷新；「未验证」表示本次进程尚未调用过
              </span>
              <button
                type="button"
                className="ws-health-refresh"
                onClick={() => void loadHealth()}
                disabled={healthLoading}
              >
                {healthLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            {healthError && (
              <div className="ws-inline-error" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{healthError}</span>
              </div>
            )}

            {!health && !healthError && (
              <div className="ws-health-loading" aria-busy="true">
                <Spinner size={14} />
                <span>正在读取引擎健康…</span>
              </div>
            )}

            {health && health.length === 0 && <div className="ws-health-empty">暂无引擎健康数据</div>}

            {health && health.length > 0 && (
              <div className="ws-health-list">
                {health.map((item) => (
                  <div className="ws-health-row" key={item.engine}>
                    <div className="ws-health-main">
                      <span className="ws-health-name">{engineLabel(item.engine)}</span>
                      <span className="ws-health-badges">
                        <Badge variant={item.enabled ? 'success' : 'neutral'} dot>
                          {item.enabled ? '已启用' : '未启用'}
                        </Badge>
                        {(() => {
                          const status = item.status ?? (item.open ? 'open' : item.calls === 0 ? 'unverified' : item.lastErrorAt ? 'failing' : 'healthy');
                          const view =
                            status === 'open'
                              ? { variant: 'danger' as const, label: '熔断中' }
                              : status === 'failing'
                                ? { variant: 'danger' as const, label: '最近失败' }
                                : status === 'healthy'
                                  ? { variant: 'success' as const, label: '正常' }
                                  : { variant: 'neutral' as const, label: '未验证' };
                          return (
                            <Badge variant={view.variant} dot>
                              {view.label}
                            </Badge>
                          );
                        })()}
                      </span>
                    </div>
                    <div className="ws-health-metrics">
                      <span>调用 {item.calls} 次</span>
                      <span>失败 {item.failures} 次</span>
                      <span title="平均延迟">平均 {fmtLatency(item.avgLatencyMs)}</span>
                      <span title="最近一次成功时间">成功 {fmtTime(item.lastSuccessAt)}</span>
                    </div>
                    {(item.lastError || item.lastErrorAt) && (
                      <div className="ws-health-error" title={item.lastError ?? undefined}>
                        <AlertTriangle size={12} aria-hidden="true" />
                        <span>
                          {fmtTime(item.lastErrorAt)} · {item.lastError || '未知错误'}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

        </>
      )}
    </section>
  );
}
