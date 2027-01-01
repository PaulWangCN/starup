import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AudioLines, CheckCircle2, Mic, RefreshCw, Trash2 } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { SpeechConfig, SpeechProvider } from '../../types';
import { cx } from '../../lib/cx';
import { useToast } from '../ToastProvider';
import { Badge, Button, Field, Input } from '../ui';

const LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

function validateBaseUrl(raw: string): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '服务地址不是合法 URL，请填写完整的 http(s) 地址';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '服务地址仅支持 http 或 https';
  if (url.username || url.password) return '服务地址不要包含用户名或密码，请把密钥填到下方 API Key 输入框';
  return null;
}

/**
 * 对话语音输入设置：默认使用浏览器 Web Speech 实时听写（零配置）；
 * 也可切换到 OpenAI 兼容的 /audio/transcriptions 服务端转写。
 */
export function SpeechPanel() {
  const toast = useToast();
  const [config, setConfig] = useState<SpeechConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [provider, setProvider] = useState<SpeechProvider>('browser');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('whisper-1');
  const [language, setLanguage] = useState('zh-CN');
  const [apiKey, setApiKey] = useState('');

  const reqRef = useRef(0);

  const applyConfig = useCallback((next: SpeechConfig, keepKeyInput = false) => {
    setConfig(next);
    setProvider(next.provider);
    setBaseUrl(next.baseUrl);
    setModel(next.model || 'whisper-1');
    setLanguage(next.language || 'zh-CN');
    if (!keepKeyInput) setApiKey('');
  }, []);

  const load = useCallback(async () => {
    const reqId = ++reqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await api.getSpeechConfig();
      if (reqId !== reqRef.current) return;
      applyConfig(next);
      setFormError(null);
    } catch (e) {
      if (reqId !== reqRef.current) return;
      setLoadError(errMsg(e, '加载语音输入设置失败'));
    } finally {
      if (reqId === reqRef.current) setLoading(false);
    }
  }, [applyConfig]);

  useEffect(() => {
    void load();
    return () => {
      reqRef.current += 1;
    };
  }, [load]);

  const save = async () => {
    if (saving || loading) return;
    const cleanUrl = baseUrl.trim();
    const cleanModel = model.trim() || 'whisper-1';
    const cleanLanguage = language.trim() || 'zh-CN';
    const cleanKey = apiKey.trim();

    if (provider === 'openai-compatible' && !cleanUrl) {
      setFormError('服务端转写需要填写 OpenAI 兼容的服务地址（Base URL）');
      return;
    }
    const urlError = validateBaseUrl(cleanUrl);
    if (urlError) {
      setFormError(urlError);
      return;
    }
    if (!LANGUAGE_RE.test(cleanLanguage)) {
      setFormError('听写语言格式无效，请填写 BCP 47 语言代码（如 zh-CN、en、ja-JP）');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const next = await api.putSpeechConfig({
        provider,
        baseUrl: cleanUrl,
        model: cleanModel,
        language: cleanLanguage,
        ...(cleanKey ? { apiKey: cleanKey } : {}),
      });
      applyConfig(next);
      toast.success('语音输入设置已保存，新的对话听写立即生效');
    } catch (e) {
      const message = errMsg(e, '保存语音输入设置失败');
      setFormError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const clearKey = async () => {
    if (saving || loading || !config?.hasApiKey) return;
    setSaving(true);
    setFormError(null);
    try {
      const next = await api.putSpeechConfig({ clearApiKey: true });
      // 仅清除密钥，保留表单里尚未保存的其他编辑内容。
      setConfig(next);
      setApiKey('');
      toast.success('已清除保存的 API Key');
    } catch (e) {
      const message = errMsg(e, '清除 API Key 失败');
      setFormError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const statusBadge = useMemo(() => {
    if (!config) {
      return (
        <Badge variant="neutral" dot>
          读取中
        </Badge>
      );
    }
    if (config.provider === 'browser') {
      return (
        <Badge variant="success" dot>
          浏览器听写
        </Badge>
      );
    }
    return config.configured ? (
      <Badge variant="success" dot>
        服务端转写已就绪
      </Badge>
    ) : (
      <Badge variant="warn" dot>
        服务端转写待完善
      </Badge>
    );
  }, [config]);

  return (
    <section className="section-card" aria-labelledby="settings-speech-title">
      <div className="section-head">
        <div className="section-head-main">
          <h2 className="section-title" id="settings-speech-title">
            <span className="section-icon">
              <AudioLines size={16} aria-hidden="true" />
            </span>
            语音输入
          </h2>
          <p className="section-desc">
            控制对话输入框的麦克风按钮如何把语音变成文字。默认使用浏览器内置的 Web Speech API 实时听写，零配置、无需填写密钥；
            也可以接入任意 OpenAI 兼容的 <code className="mono">/audio/transcriptions</code> 服务（如 whisper-1）进行录音转写。
            API Key 只保存在本机数据目录，界面不会回显明文；输入框留空表示保持现有密钥不变。
          </p>
        </div>
        <div className="section-head-side">{statusBadge}</div>
      </div>

      {loadError && !config ? (
        <div className="speech-load-error">
          <div className="utility-model-error" role="alert">
            <span>{loadError}</span>
            <Button variant="ghost" size="sm" onClick={() => void load()}>
              重试
            </Button>
          </div>
        </div>
      ) : loading && !config ? (
        <div className="speech-skeleton" aria-busy="true">
          <div className="skeleton skeleton-line" style={{ width: '100%', height: 58, borderRadius: 11 }} />
          <div className="skeleton skeleton-line" style={{ width: '64%', height: 34 }} />
          <div className="skeleton skeleton-line" style={{ width: '48%', height: 34 }} />
        </div>
      ) : (
        <div className="speech-settings">
          <div className="speech-current">
            <span className="speech-current-label">当前生效</span>
            <div className="speech-current-value">
              {config ? (
                config.provider === 'browser' ? (
                  <>
                    <strong>浏览器实时听写（零配置）</strong>
                    <span className="speech-current-note">
                      听写语言 {config.language || 'zh-CN'}。在 Chrome / Edge 中点击麦克风后实时追加文字，录音不会上传到 StarUp 服务。
                    </span>
                  </>
                ) : (
                  <>
                    <strong>服务端转写 · {config.model || 'whisper-1'}</strong>
                    <code className="speech-current-url mono" title={config.baseUrl}>
                      {config.baseUrl || '（未填写服务地址）'}
                    </code>
                    <span className="speech-current-note">
                      听写语言 {config.language || 'zh-CN'} ·{' '}
                      {config.hasApiKey
                        ? `已保存 API Key（${config.apiKeyMasked || '已隐藏'}）`
                        : '未保存 API Key（仅适用于无需鉴权的本地 / 自建端点）'}
                      {config.configured ? '' : ' · 配置尚不完整，请补全服务地址与模型后保存'}
                    </span>
                  </>
                )
              ) : (
                <span className="speech-current-note">尚未读取到语音配置。</span>
              )}
            </div>
          </div>

          <div className="speech-section-label" id="speech-provider-label">
            输入方式
          </div>
          <div className="speech-provider-options" role="radiogroup" aria-labelledby="speech-provider-label">
            <button
              type="button"
              role="radio"
              aria-checked={provider === 'browser'}
              className={cx('speech-provider-option', provider === 'browser' && 'is-selected')}
              disabled={saving}
              onClick={() => {
                setProvider('browser');
                setFormError(null);
              }}
            >
              <span className="speech-provider-icon" aria-hidden="true">
                <Mic aria-hidden="true" size={16} />
              </span>
              <span className="speech-provider-text">
                <strong>浏览器实时听写</strong>
                <span>零配置，边说边出字，适合 Chrome / Edge；不记录原始音频。</span>
              </span>
              <span className="speech-provider-check" aria-hidden="true">
                {provider === 'browser' && <CheckCircle2 aria-hidden="true" size={16} />}
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={provider === 'openai-compatible'}
              className={cx('speech-provider-option', provider === 'openai-compatible' && 'is-selected')}
              disabled={saving}
              onClick={() => {
                setProvider('openai-compatible');
                setFormError(null);
              }}
            >
              <span className="speech-provider-icon" aria-hidden="true">
                <AudioLines aria-hidden="true" size={16} />
              </span>
              <span className="speech-provider-text">
                <strong>服务端转写</strong>
                <span>点击录音、再次点击停止并转写；适用于浏览器不支持实时听写或需要私有 Whisper 服务时。</span>
              </span>
              <span className="speech-provider-check" aria-hidden="true">
                {provider === 'openai-compatible' && <CheckCircle2 aria-hidden="true" size={16} />}
              </span>
            </button>
          </div>

          <div className="speech-form">
            <div className="speech-form-grid">
              {provider === 'openai-compatible' && (
                <>
                  <Field
                    className="speech-field speech-field-wide"
                    label="服务地址（Base URL）"
                    htmlFor="speech-base-url"
                    hint="填写到 /v1 即可，保存或转写时会自动补全 /audio/transcriptions。也支持直接填写完整转写端点。"
                  >
                    <Input
                      id="speech-base-url"
                      mono
                      value={baseUrl}
                      placeholder="https://api.openai.com/v1"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={saving}
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  </Field>

                  <Field
                    className="speech-field"
                    label="转写模型"
                    htmlFor="speech-model"
                    hint="常用 whisper-1，或服务端提供的其他转写模型名。"
                  >
                    <Input
                      id="speech-model"
                      mono
                      value={model}
                      placeholder="whisper-1"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={saving}
                      onChange={(e) => setModel(e.target.value)}
                    />
                  </Field>

                  <Field
                    className="speech-field"
                    label="API Key（可选）"
                    htmlFor="speech-api-key"
                    hint={
                      config?.hasApiKey
                        ? `已保存密钥 ${config.apiKeyMasked || '（已隐藏）'}；留空保存不会修改，填写新值会覆盖。`
                        : '本地或无需鉴权的自建端点可留空；OpenAI 等云端服务需填写。'
                    }
                    extra={
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<Trash2 aria-hidden="true" size={12} />}
                        disabled={saving || loading || !config?.hasApiKey}
                        onClick={() => void clearKey()}
                      >
                        清除已保存的 Key
                      </Button>
                    }
                  >
                    <Input
                      id="speech-api-key"
                      type="password"
                      mono
                      value={apiKey}
                      placeholder={config?.hasApiKey ? '已保存，留空表示不修改' : 'sk-…（可留空）'}
                      spellCheck={false}
                      autoComplete="new-password"
                      disabled={saving}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  </Field>
                </>
              )}

              <Field
                className="speech-field"
                label="听写语言"
                htmlFor="speech-language"
                hint="BCP 47 语言代码，默认 zh-CN。浏览器听写与服务端转写共用。"
              >
                <Input
                  id="speech-language"
                  mono
                  list="speech-language-options"
                  value={language}
                  placeholder="zh-CN"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={saving}
                  onChange={(e) => setLanguage(e.target.value)}
                />
                <datalist id="speech-language-options">
                  <option value="zh-CN">简体中文</option>
                  <option value="zh-TW">繁体中文</option>
                  <option value="en">English</option>
                  <option value="ja-JP">日本語</option>
                  <option value="ko-KR">한국어</option>
                </datalist>
              </Field>
            </div>

            {formError && (
              <div className="speech-form-error" role="alert">
                <AlertCircle size={14} aria-hidden="true" />
                <span>{formError}</span>
              </div>
            )}

            <div className="speech-actions">
              <span className="speech-actions-hint">
                {provider === 'browser'
                  ? '无需填写服务地址与密钥，保存后直接点击输入框的麦克风即可。'
                  : '保存后立即生效；转写失败的原因会显示在输入框下方与语音小面板中。'}
              </span>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw aria-hidden="true" size={13} />}
                disabled={saving || loading}
                onClick={() => void load()}
              >
                重新读取
              </Button>
              <Button variant="primary" size="sm" loading={saving} disabled={saving || loading} onClick={() => void save()}>
                保存语音设置
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
