import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  KeyRound,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, errMsg, type ProviderPayload } from '../api';
import type { ProviderConfig } from '../types';
import { useProviders } from '../hooks/useProviders';
import { useInvalidate } from '../lib/events';
import { mergeModels, providerLabel } from '../lib/format';
import { useToast } from '../components/ToastProvider';
import { ProviderModal } from '../components/models/ProviderModal';
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, IconButton, Spinner } from '../components/ui';
import { cx } from '../lib/cx';

type CardAction = 'activate' | 'test' | 'fetch';

export function ModelsPage() {
  const toast = useToast();
  const { data, loading, error, reload } = useProviders();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [action, setAction] = useState<{ id: string; type: CardAction } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [deleting, setDeleting] = useState<ProviderConfig | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useInvalidate(
    ['providers'],
    () => {
      void reload();
    },
    260,
  );

  const providers = data?.providers ?? [];
  const defaultConfigId = data?.defaultConfigId ?? null;
  const defaultModel = data?.defaultModel ?? null;
  const defaultProvider = providers.find((p) => p.id === defaultConfigId) ?? null;

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  };

  const openCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };

  const openEdit = (p: ProviderConfig) => {
    setEditing(p);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditing(null);
  };

  /** 新建且填了 key：后台自动获取模型并合并保存（非阻塞提示） */
  const autoFetchAfterCreate = async (p: ProviderConfig) => {
    try {
      const fetched = await api.fetchProviderModels(p.id);
      const merged = mergeModels(p.models, fetched.models);
      const nextDefault =
        p.defaultModel && merged.some((m) => m.id === p.defaultModel) ? p.defaultModel : merged[0]?.id ?? '';
      if (merged.length !== p.models.length || nextDefault !== p.defaultModel) {
        await api.updateProvider(p.id, { models: merged, defaultModel: nextDefault });
      }
      if (!mountedRef.current) return;
      toast.success(`已自动获取 ${fetched.models.length} 个可用模型（共 ${merged.length} 个）`);
      await reload();
    } catch (e) {
      if (!mountedRef.current) return;
      toast.info(`未能自动获取模型：${errMsg(e, '请求失败')}。可在卡片上点击「获取模型」重试`);
    }
  };

  const handleSaved = (saved: ProviderConfig, created: boolean, apiKeyEntered: string) => {
    void reload();
    if (created && apiKeyEntered.trim()) {
      void autoFetchAfterCreate(saved);
    }
  };

  const handleActivate = async (p: ProviderConfig) => {
    if (action) return;
    if (!p.defaultModel) {
      toast.info('请先编辑该配置并选择默认模型，保存后再设为全局默认');
      return;
    }
    setAction({ id: p.id, type: 'activate' });
    try {
      const res = await api.activateProvider(p.id);
      toast.success(`已设为全局默认：${p.name}${res.defaultModel ? ` · ${res.defaultModel}` : ''}`);
      await reload();
    } catch (e) {
      toast.error(errMsg(e, '设为默认失败'));
    } finally {
      setAction(null);
    }
  };

  const handleTest = async (p: ProviderConfig) => {
    if (action) return;
    setAction({ id: p.id, type: 'test' });
    try {
      const res = await api.testProvider(p.id);
      const raw = res.message || 'OK';
      // 后端 message 已是「连接成功，可用模型 N 个」，不要重复拼前缀。
      const base = raw.startsWith('连接成功') ? raw : `连接成功：${raw}`;
      toast.success(res.modelCount ? `${base}（厂家返回 ${res.modelCount} 个模型）` : base);
    } catch (e) {
      toast.error(errMsg(e, '测试连接失败'));
    } finally {
      setAction(null);
    }
  };

  const handleFetch = async (p: ProviderConfig) => {
    if (action) return;
    setAction({ id: p.id, type: 'fetch' });
    try {
      const fetched = await api.fetchProviderModels(p.id);
      const merged = mergeModels(p.models, fetched.models);
      const nextDefault =
        p.defaultModel && merged.some((m) => m.id === p.defaultModel) ? p.defaultModel : merged[0]?.id ?? '';
      const modelsChanged =
        merged.length !== p.models.length ||
        merged.some((m, i) => m.id !== p.models[i]?.id || (m.name ?? '') !== (p.models[i]?.name ?? ''));
      if (modelsChanged || nextDefault !== p.defaultModel) {
        const patch: ProviderPayload = { models: merged, defaultModel: nextDefault };
        await api.updateProvider(p.id, patch);
      }
      toast.success(`已获取 ${fetched.models.length} 个模型，合并后共 ${merged.length} 个`);
      await reload();
    } catch (e) {
      toast.error(errMsg(e, '获取模型失败'));
    } finally {
      setAction(null);
    }
  };

  const requestDelete = (p: ProviderConfig) => {
    setDeleteError(null);
    setDeleting(p);
  };

  const confirmDelete = async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const target = deleting;
    try {
      await api.deleteProvider(target.id);
      toast.success(`已删除模型配置「${target.name}」`);
      setDeleting(null);
      await reload();
    } catch (e) {
      const msg = errMsg(e, '删除模型配置失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleteBusy(false);
    }
  };

  const showSkeleton = loading && !data;

  return (
    <div className="page models-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Cpu size={20} />
            </span>
            <h1 className="page-title">模型</h1>
            {data && <span className="count-chip">共 {providers.length} 个配置</span>}
          </div>
          <p className="page-desc">
            管理模型厂家与 API Key。会话可选择模型：会话覆盖 ＞ Agent 指定 ＞ 全局默认；未单独指定时使用全局默认配置与模型。
          </p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新模型配置"
            icon={refreshing ? <Spinner size={15} /> : <RefreshCw size={15} />}
            onClick={() => void refresh()}
            disabled={refreshing}
          />
          <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
            添加模型配置
          </Button>
        </div>
      </header>

      {error && <ErrorBanner message={error} onRetry={() => void reload()} />}

      {/* 全局默认状态条 */}
      {data && (
        <div className={cx('global-default-bar', (!defaultProvider || !defaultModel) && 'is-warn')}>
          {defaultProvider && defaultModel ? (
            <>
              <span className="global-default-icon" aria-hidden="true">
                <Zap size={16} />
              </span>
              <div className="global-default-main">
                <span className="global-default-label">全局默认模型</span>
                <span className="global-default-value">
                  <strong>{defaultProvider.name}</strong>
                  <span className="global-default-sep">·</span>
                  <code className="mono">{defaultModel}</code>
                </span>
              </div>
              <Badge variant="accent" dot>
                {providerLabel(defaultProvider.provider)}
              </Badge>
            </>
          ) : (
            <>
              <span className="global-default-icon" aria-hidden="true">
                <AlertTriangle size={16} />
              </span>
              <div className="global-default-main">
                <span className="global-default-label">
                  {defaultProvider ? '全局默认配置缺少默认模型' : '尚未设置全局默认模型'}
                </span>
                <span className="global-default-hint">
                  {defaultProvider
                    ? '请编辑默认配置并选择「使用模型」，或在其他配置上点击「设为默认」。在此之前未指定模型的会话无法运行。'
                    : '请先为配置选择默认模型，然后在卡片上点击「设为默认」；在此之前未指定模型的会话无法运行。'}
                </span>
              </div>
            </>
          )}
        </div>
      )}

      {showSkeleton ? (
        <div className="providers-grid" aria-busy="true" aria-label="正在加载模型配置">
          {[0, 1].map((i) => (
            <div key={i} className="provider-card is-skeleton">
              <div className="provider-card-head">
                <span className="skeleton skeleton-tile" />
                <div className="provider-card-head-main">
                  <span className="skeleton skeleton-line w-40" />
                  <span className="skeleton skeleton-line w-70" />
                </div>
              </div>
              <span className="skeleton skeleton-line w-90" />
              <span className="skeleton skeleton-line w-60" />
              <span className="skeleton skeleton-line w-80" />
            </div>
          ))}
        </div>
      ) : providers.length === 0 ? (
        <div className="page-surface">
          <EmptyState
            icon={<Cpu size={26} />}
            title="还没有模型配置"
            description="添加 DeepSeek 或 OpenCode Go 的 API 配置，配置模型列表并设为全局默认后，即可在对话、任务与 Agent 中使用。"
            action={
              <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                添加模型配置
              </Button>
            }
          />
        </div>
      ) : (
        <div className="providers-grid">
          {providers.map((p) => {
            const isDefault = p.id === defaultConfigId;
            const busyType = action?.id === p.id ? action.type : null;
            const visibleModels = p.models.slice(0, 8);
            const restCount = p.models.length - visibleModels.length;
            return (
              <article key={p.id} className={cx('provider-card', isDefault && 'is-default', busyType && 'is-busy')}>
                <div className="provider-card-head">
                  <span className={cx('provider-logo', `is-${p.provider}`)} aria-hidden="true">
                    {p.provider === 'deepseek' ? 'DS' : 'OG'}
                  </span>
                  <div className="provider-card-head-main">
                    <div className="provider-card-title-row">
                      <h2 className="provider-card-name">{p.name}</h2>
                      <Badge variant="outline">{providerLabel(p.provider)}</Badge>
                      {isDefault && (
                        <Badge
                          variant="accent"
                          icon={<Star size={11} fill="currentColor" className="star-default-icon" aria-hidden="true" />}
                        >
                          全局默认
                        </Badge>
                      )}
                    </div>
                    <div className="provider-base-url mono" title={p.baseUrl}>
                      {p.baseUrl || '（厂家默认地址）'}
                    </div>
                  </div>
                  <Badge variant={p.hasApiKey ? 'success' : 'warn'} dot>
                    {p.hasApiKey ? '已配置 Key' : '未配置 Key'}
                  </Badge>
                </div>

                <div className="provider-meta-grid">
                  <div className="provider-meta-item">
                    <span className="provider-meta-label">
                      <KeyRound size={12} aria-hidden="true" /> API Key
                    </span>
                    <span className={cx('provider-meta-value mono', !p.hasApiKey && 'is-missing')}>
                      {p.hasApiKey ? p.apiKeyMasked || '已保存（不回显）' : '未配置'}
                    </span>
                  </div>
                  <div className="provider-meta-item">
                    <span className="provider-meta-label">
                      <Sparkles size={12} aria-hidden="true" /> 使用模型
                    </span>
                    <span className={cx('provider-meta-value mono', !p.defaultModel && 'is-missing')}>
                      {p.defaultModel || '未选择'}
                    </span>
                  </div>
                  <div className="provider-meta-item">
                    <span className="provider-meta-label">可用模型</span>
                    <span className="provider-meta-value">{p.models.length} 个</span>
                  </div>
                  <div className="provider-meta-item">
                    <span className="provider-meta-label">采样参数</span>
                    <span className="provider-meta-value mono">
                      T {p.temperature ?? '—'} · {p.maxTokens ?? '—'} tok
                    </span>
                  </div>
                </div>

                <div className="provider-models">
                  <div className="provider-models-label">模型列表</div>
                  {p.models.length === 0 ? (
                    <span className="provider-models-empty">尚未添加模型，可点击「获取模型」或编辑手动添加</span>
                  ) : (
                    <div className="model-chips">
                      {visibleModels.map((m) => (
                        <span
                          key={m.id}
                          className={cx('model-chip', 'sm', 'mono', m.id === p.defaultModel && 'is-default')}
                          title={m.id === p.defaultModel ? `${m.id}（默认模型）` : m.id}
                        >
                          {m.id === p.defaultModel && (
                            <Star size={10} aria-hidden="true" fill="currentColor" className="star-default-icon" />
                          )}
                          <span className="model-chip-text">{m.id}</span>
                        </span>
                      ))}
                      {restCount > 0 && <span className="model-chip sm mono model-chip-more">+{restCount}</span>}
                    </div>
                  )}
                </div>

                <div className="provider-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    className={cx(isDefault && 'is-default-action')}
                    aria-pressed={isDefault}
                    icon={
                      busyType === 'activate' ? undefined : (
                        <Star
                          size={13}
                          className={cx(isDefault && 'star-default-icon')}
                          fill={isDefault ? 'currentColor' : 'none'}
                          strokeWidth={isDefault ? 1.75 : 2}
                        />
                      )
                    }
                    loading={busyType === 'activate'}
                    disabled={!!action && busyType !== 'activate'}
                    title={
                      !p.defaultModel
                        ? '需先在编辑中为配置选择默认模型'
                        : isDefault
                          ? `当前全局默认：${p.name}${defaultModel ? ` · ${defaultModel}` : ''}`
                          : `将 ${p.name} 设为全局默认`
                    }
                    onClick={() => void handleActivate(p)}
                  >
                    设为默认
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={busyType === 'test' ? undefined : <Plug size={13} />}
                    loading={busyType === 'test'}
                    disabled={!!action && busyType !== 'test'}
                    title="用已保存的 Key 访问厂家 /models 验证连通性"
                    onClick={() => void handleTest(p)}
                  >
                    测试连接
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={busyType === 'fetch' ? undefined : <RefreshCw size={13} />}
                    loading={busyType === 'fetch'}
                    disabled={!!action && busyType !== 'fetch'}
                    title="从厂家拉取可用模型并合并保存"
                    onClick={() => void handleFetch(p)}
                  >
                    获取模型
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Pencil size={13} />}
                    disabled={!!action}
                    onClick={() => openEdit(p)}
                  >
                    编辑
                  </Button>
                  <IconButton
                    label={`删除模型配置 ${p.name}`}
                    icon={<Trash2 size={15} />}
                    variant="danger-ghost"
                    disabled={!!action}
                    onClick={() => requestDelete(p)}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {!showSkeleton && providers.length > 0 && (
        <p className="models-foot-hint">
          获取到的模型会保留已手填项并去重；删除被引用的配置后，相关 Agent 与会话自动回退为继承默认或全局默认。
        </p>
      )}

      <ProviderModal
        open={modalOpen}
        provider={editing}
        onClose={closeModal}
        onSaved={handleSaved}
      />

      <ConfirmDialog
        open={!!deleting}
        title={deleting ? `删除模型配置「${deleting.name}」？` : '删除模型配置？'}
        confirmLabel="删除配置"
        danger
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (deleteBusy) return;
          setDeleting(null);
          setDeleteError(null);
        }}
      >
        <div className="confirm-body">
          <p className="confirm-desc">删除后不可恢复，引用该配置的 Agent 与会话会自动回退为继承 / 全局默认。</p>
          {deleting && (
            <div className="confirm-list">
              <div className="kv-row">
                <span className="kv-key">配置</span>
                <span className="kv-val">
                  {deleting.name} <span className="mono">· {providerLabel(deleting.provider)}</span>
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">API Key</span>
                <span className="kv-val mono">{deleting.hasApiKey ? deleting.apiKeyMasked || '已保存' : '未配置'}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">模型</span>
                <span className="kv-val">{deleting.models.length} 个，默认 {deleting.defaultModel || '未选择'}</span>
              </div>
            </div>
          )}
          {deleting && deleting.id === defaultConfigId && providers.length > 1 && (
            <p className="confirm-note">这是当前的全局默认配置，删除后默认将回退到剩余配置中的第一个。</p>
          )}
          {deleting && deleting.id === defaultConfigId && providers.length === 1 && (
            <p className="confirm-note">这是唯一的全局默认配置，删除后将没有可用的全局默认模型，直到你添加新配置。</p>
          )}
        </div>
      </ConfirmDialog>
    </div>
  );
}
