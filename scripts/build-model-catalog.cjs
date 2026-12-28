#!/usr/bin/env node
'use strict';
/**
 * 生成 StarUp 内置模型目录快照（上下文窗口 + 参考价格 + 峰谷/历史价元数据）。
 *
 * 来源（仅构建期读取，运行时绝不访问这些目录）：
 *   1. 本机安装的 DeepSeek Harness / pi-ai 模型数据：
 *      <app.asar>/dsh/node_modules/@earendil-works/pi-ai/dist/providers/data/*.json
 *   2. dsh-cost-meter 的价格快照（可选）：
 *      <profile>/node_modules/dsh-cost-meter/docs/provider-pricing.json
 *      只取 USD 计价条目；峰谷价、rateHistory、源链接按 provider+model 合并进快照。
 *
 * 用法：
 *   node scripts/build-model-catalog.cjs [--asar <app.asar>] [--cost-meter <provider-pricing.json>] [--out <file>] [--no-cost-meter]
 * 缺省自动探测常见安装路径；找不到任何来源时以非零退出，不覆盖现有快照。
 *
 * 快照只含静态参考信息：不猜价、不联网；未出现在快照里的模型由运行时标为「未定价」。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'src', 'web', 'modelCatalogData.ts');

const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
const OUT = argValue('--out') || DEFAULT_OUT;
const NO_COST_METER = args.includes('--no-cost-meter');

function firstExisting(candidates) {
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

function findAsar() {
  const explicit = argValue('--asar');
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--asar 不存在: ${explicit}`);
    return explicit;
  }
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    'D:/tools/dsh/install/DeepSeek Harness/resources/app.asar',
    'C:/Program Files/DeepSeek Harness/resources/app.asar',
    'C:/Program Files/dsh/resources/app.asar',
    local && path.join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
    local && path.join(local, 'Programs', 'dsh', 'resources', 'app.asar'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',
    '/Applications/dsh.app/Contents/Resources/app.asar',
  ];
  const found = firstExisting(candidates);
  if (!found) throw new Error('找不到 DeepSeek Harness 的 app.asar，请用 --asar 指定');
  return found;
}

function findCostMeter() {
  if (NO_COST_METER) return null;
  const explicit = argValue('--cost-meter');
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--cost-meter 不存在: ${explicit}`);
    return explicit;
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [
    'C:/Users/92455/.dsh/profiles/desktop/node_modules/dsh-cost-meter/docs/provider-pricing.json',
    home && path.join(home, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-cost-meter', 'docs', 'provider-pricing.json'),
    '/Users/92455/.dsh/profiles/desktop/node_modules/dsh-cost-meter/docs/provider-pricing.json',
  ];
  return firstExisting(candidates);
}

// ---- 读取 asar 内的 pi-ai 模型数据（只读，无第三方依赖） ----
function readAsarPiAi(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const headerSize = head.readUInt32LE(4);
    const jsonLength = head.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLength);
    fs.readSync(fd, jsonBuf, 0, jsonLength, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const dataOffset = headerSize + 8;
    const marker = '/node_modules/@earendil-works/pi-ai/dist/providers/data/';
    const results = {};
    const walk = (node, rel) => {
      for (const [name, entry] of Object.entries(node.files || {})) {
        const p = rel ? `${rel}/${name}` : name;
        if (entry.files) { walk(entry, p); continue; }
        if (!p.endsWith('.json')) continue;
        const markerIdx = p.indexOf(marker);
        if (markerIdx < 0) continue;
        const base = p.slice(markerIdx + marker.length);
        if (!base || base.includes('/')) continue;
        if (base === '.manifest.json' || base === 'index.json' || base === 'meta.json') continue;
        const buf = Buffer.alloc(entry.size);
        fs.readSync(fd, buf, 0, entry.size, dataOffset + Number(entry.offset));
        results[base.replace(/\.json$/, '')] = JSON.parse(buf.toString('utf8'));
      }
    };
    walk(header, '');
    if (!Object.keys(results).length) throw new Error('asar 中未找到 pi-ai providers data');
    return results;
  } finally {
    fs.closeSync(fd);
  }
}

// ---- 整理 pi-ai 提供方数据 ----
function pickCost(cost) {
  if (!cost || typeof cost !== 'object') return undefined;
  const out = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    const v = cost[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  if (Array.isArray(cost.tiers) && cost.tiers.length) {
    out.tiers = cost.tiers.map((t) => {
      const tier = {};
      if (typeof t.inputTokensAbove === 'number') tier.inputTokensAbove = t.inputTokensAbove;
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        if (typeof t[key] === 'number' && Number.isFinite(t[key])) tier[key] = t[key];
      }
      return tier;
    });
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    let pathname = u.pathname;
    try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
    return { host: u.hostname.toLowerCase(), path: pathname.replace(/\/+$/, '').toLowerCase() };
  } catch {
    return null;
  }
}

function buildProviders(piAiFiles) {
  const providers = {};
  for (const [fileKey, fileData] of Object.entries(piAiFiles)) {
    const models = {};
    const urls = [];
    for (const apiGroup of Object.values(fileData || {})) {
      if (!apiGroup || typeof apiGroup !== 'object') continue;
      for (const [modelKey, raw] of Object.entries(apiGroup)) {
        if (!modelKey.startsWith('chat:') || !raw || typeof raw !== 'object') continue;
        const id = typeof raw.id === 'string' && raw.id ? raw.id : modelKey.slice(5);
        const existing = models[id];
        if (existing) {
          // 同一模型挂多个协议时保留字段更完整的一条
          if ((existing.contextWindow != null || existing.cost) && !(raw.contextWindow != null && raw.cost)) continue;
        }
        if (typeof raw.baseUrl === 'string') {
          const n = normalizeUrl(raw.baseUrl);
          if (n) urls.push(n);
        }
        const model = { id };
        if (typeof raw.name === 'string' && raw.name && raw.name !== id) model.name = raw.name;
        // pi-ai 的 `input` 声明模型接受的输入模态（text / image）；用于内置多模态能力判断。
        if (Array.isArray(raw.input)) {
          const modalities = [...new Set(raw.input.filter((x) => x === 'text' || x === 'image'))];
          if (modalities.length) model.inputModalities = modalities;
        }
        if (typeof raw.contextWindow === 'number' && raw.contextWindow > 0) model.contextWindow = raw.contextWindow;
        if (typeof raw.maxTokens === 'number' && raw.maxTokens > 0) model.maxTokens = raw.maxTokens;
        const cost = pickCost(raw.cost);
        if (cost) model.cost = cost;
        models[id] = model;
      }
    }
    if (Object.keys(models).length) providers[fileKey] = { models, _urls: urls };
  }
  return providers;
}

// ---- 合并 dsh-cost-meter 价格（USD，仅元数据与缺失价补充） ----
const COST_METER_MAP = {
  'opencode-go': 'opencode-go',
  'opencode': 'opencode',
  'zai': 'z-ai',
  'fireworks': 'fireworks',
  'together': 'together',
  'openai': 'openai',
  'anthropic': 'anthropic',
  'google': 'google',
  'xai': 'xai',
  'mistral': 'mistral',
  'cerebras': 'cerebras',
  'nvidia': 'nvidia',
  'huggingface': 'huggingface',
  'vercel-ai-gateway': 'vercel-ai-gateway',
  'cloudflare-ai-gateway': 'cloudflare-ai-gateway',
  'cloudflare-workers-ai': 'cloudflare-workers-ai',
  'github-copilot': 'github-copilot',
  'baseten': 'baseten',
  'azure': 'azure',
};

function rateSet(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  const map = { cacheMiss: 'input', cacheHit: 'cacheRead', cacheWrite: 'cacheWrite', output: 'output', input: 'input', cacheRead: 'cacheRead' };
  for (const [k, v] of Object.entries(src)) {
    if (!(k in map)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[map[k]] = v;
  }
  return out;
}

function utcWeekdaySchedule() {
  // dsh-cost-meter 的 opencode-go 峰谷规则：UTC 周一至周五 01:00–04:00、06:00–10:00 为峰时，周末全谷时。
  return { kind: 'utc-weekdays', windows: [[1, 4], [6, 10]] };
}

function mergeCostMeter(providers, pricingJson) {
  const stats = { providers: 0, models: 0, metadata: 0 };
  for (const [providerKey, costProviderKey] of Object.entries(COST_METER_MAP)) {
    const provider = providers[providerKey];
    const costProvider = pricingJson.providers && pricingJson.providers[costProviderKey];
    if (!provider || !costProvider || !costProvider.models) continue;
    let touched = false;
    for (const [modelId, model] of Object.entries(provider.models)) {
      const entry = costProvider.models[modelId];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.currency && entry.currency !== 'USD') continue;
      const billingMode = typeof entry.billingMode === 'string' ? entry.billingMode : undefined;
      const unpriced = billingMode === 'unpriced' || billingMode === 'free';
      const base = rateSet(entry);
      const baseInput = base.input != null ? base.input : (typeof entry.input === 'number' ? entry.input : undefined);
      const baseOutput = base.output != null ? base.output : (typeof entry.output === 'number' ? entry.output : undefined);
      const baseCacheRead = base.cacheRead != null ? base.cacheRead : (typeof entry.cachedInput === 'number' ? entry.cachedInput : undefined);
      const baseCacheWrite = base.cacheWrite != null ? base.cacheWrite : undefined;
      if (!unpriced && (baseInput != null || baseOutput != null)) {
        // 只补缺失基础价；已有 pi-ai 价格时以 pi-ai 快照为准（同一官方价源，避免两套快照混用）。
        if (!model.cost || model.cost.input == null || model.cost.output == null) {
          model.cost = model.cost || {};
          if (model.cost.input == null && baseInput != null) model.cost.input = baseInput;
          if (model.cost.output == null && baseOutput != null) model.cost.output = baseOutput;
          if (model.cost.cacheRead == null && baseCacheRead != null) model.cost.cacheRead = baseCacheRead;
          if (model.cost.cacheWrite == null && baseCacheWrite != null) model.cost.cacheWrite = baseCacheWrite;
        }
      }
      const pricing = {};
      if (billingMode && billingMode !== 'flat') pricing.billingMode = billingMode;
      const history = Array.isArray(entry.rateHistory) ? entry.rateHistory : [];
      if (history.length) {
        const mapped = history.map((h) => {
          const set = rateSet(h);
          return { before: h.before, ...set };
        }).filter((h) => typeof h.before === 'string' && Object.keys(h).length > 1);
        if (mapped.length) pricing.rateHistory = mapped;
      }
      const peak = entry.peak ? rateSet(entry.peak) : null;
      const offPeak = entry.offPeak ? rateSet(entry.offPeak) : null;
      if (peak && offPeak && Object.keys(peak).length && Object.keys(offPeak).length) {
        pricing.peak = peak;
        pricing.offPeak = offPeak;
        if (billingMode === 'utc-peak') pricing.schedule = utcWeekdaySchedule();
      }
      const meaningful = pricing.rateHistory || pricing.peak || pricing.offPeak;
      if (meaningful) {
        if (typeof entry.sourceUrl === 'string') pricing.sourceUrl = entry.sourceUrl;
        if (typeof entry.checkedAt === 'string') pricing.checkedAt = entry.checkedAt;
        if (typeof entry.notes === 'string' && entry.notes) pricing.notes = entry.notes.slice(0, 240);
        model.pricing = pricing;
        stats.metadata += 1;
      } else if (typeof entry.sourceUrl === 'string' && !model.cost) {
        // 无可计费信息，不留空壳
      }
      touched = true;
      stats.models += 1;
    }
    if (touched) stats.providers += 1;
  }
  return stats;
}

// ---- 由各 provider 的 baseUrl 推导连接线索（供自建/自定义配置按地址识别目录） ----
function buildEndpoints(providers) {
  const hostProviders = new Map(); // host -> Set(provider)
  const pathHints = new Map(); // `${provider}|${host}|${path}` -> { host, path, provider }
  for (const [providerKey, provider] of Object.entries(providers)) {
    const byHost = new Map();
    for (const u of provider._urls) {
      if (!byHost.has(u.host)) byHost.set(u.host, []);
      byHost.get(u.host).push(u.path);
    }
    for (const [host, paths] of byHost.entries()) {
      if (!hostProviders.has(host)) hostProviders.set(host, new Set());
      hostProviders.get(host).add(providerKey);
      if (host.includes('{') || host.includes('*')) continue;
      // 公共路径段前缀；遇到占位符段停止
      const split = paths.map((p) => p.split('/').filter(Boolean));
      const first = split[0] || [];
      let prefix = [];
      for (let i = 0; i < first.length; i++) {
        const seg = first[i];
        if (seg.includes('{') || seg.includes('}')) break;
        if (split.every((segs) => segs[i] === seg)) prefix.push(seg); else break;
      }
      const prefixPath = prefix.length ? `/${prefix.join('/')}` : '';
      if (!prefixPath) continue; // 无路径前缀的线索走 host-only（只在 host 唯一归属时生成）
      const key = `${providerKey}|${host}|${prefixPath}`;
      if (!pathHints.has(key)) pathHints.set(key, { host, path: prefixPath, provider: providerKey });
    }
  }
  const out = [...pathHints.values()];
  for (const [host, set] of hostProviders.entries()) {
    if (host.includes('{') || host.includes('*')) continue;
    if (set.size === 1) out.push({ host, path: '/', provider: [...set][0] });
  }
  // 更具体的路径在前，便于运行时按最长前缀匹配
  out.sort((a, b) => (b.path.length - a.path.length) || a.provider.localeCompare(b.provider) || a.host.localeCompare(b.host));
  return out;
}

function serializeProviders(providers) {
  const clean = {};
  for (const key of Object.keys(providers).sort()) {
    const models = providers[key].models;
    const sortedModels = {};
    for (const id of Object.keys(models).sort()) sortedModels[id] = models[id];
    clean[key] = { models: sortedModels };
  }
  return clean;
}

function main() {
  const asarPath = findAsar();
  const piAiFiles = readAsarPiAi(asarPath);
  const providers = buildProviders(piAiFiles);
  let mergeStats = null;
  let pricingPath = null;
  if (!NO_COST_METER) {
    pricingPath = findCostMeter();
    if (pricingPath) {
      const pricingJson = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
      mergeStats = mergeCostMeter(providers, pricingJson);
    }
  }
  const endpoints = buildEndpoints(providers);
  for (const p of Object.values(providers)) delete p._urls;
  const snapshot = serializeProviders(providers);
  const modelCount = Object.values(snapshot).reduce((n, p) => n + Object.keys(p.models).length, 0);
  const now = new Date();
  const iso = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;

  const sourceName = (s) => s.replace(/\\/g, '/').split('/').slice(-3).join('/');
  const lines = [];
  lines.push('// AUTO-GENERATED by scripts/build-model-catalog.cjs — 请勿手工编辑；重新生成请运行该脚本。');
  lines.push('// 来源（仅构建期读取，运行时绝不读取 DSH 目录或任何网络）：');
  lines.push('//   - @earendil-works/pi-ai dist/providers/data（DeepSeek Harness 安装包内快照）');
  if (pricingPath) lines.push('//   - dsh-cost-meter docs/provider-pricing.json（USD 条目；仅合并峰谷/历史价/缺失基础价）');
  lines.push(`// 生成日期（UTC）：${iso}`);
  lines.push(`// 覆盖 ${Object.keys(snapshot).length} 个 provider、${modelCount} 个模型；价格单位为美元 / 百万 tokens。`);
  lines.push('');
  lines.push('export interface ModelCatalogCostTier {');
  lines.push('  inputTokensAbove: number;');
  lines.push('  input?: number;');
  lines.push('  output?: number;');
  lines.push('  cacheRead?: number;');
  lines.push('  cacheWrite?: number;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogCost {');
  lines.push('  input?: number;');
  lines.push('  output?: number;');
  lines.push('  cacheRead?: number;');
  lines.push('  cacheWrite?: number;');
  lines.push('  tiers?: ModelCatalogCostTier[];');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogRateSet {');
  lines.push('  input?: number;');
  lines.push('  output?: number;');
  lines.push('  cacheRead?: number;');
  lines.push('  cacheWrite?: number;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogRateHistoryEntry extends ModelCatalogRateSet {');
  lines.push('  /** 该时刻（UTC ISO）之前适用；解析时取当前时间之后最早的边界对应的历史价，否则用当前基准价。 */');
  lines.push('  before: string;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogPeakSchedule {');
  lines.push("  kind: 'utc-weekdays';");
  lines.push('  /** UTC 小时窗口 [start, end)，start 含、end 不含；支持跨零点（start > end）。 */');
  lines.push('  windows: Array<[number, number]>;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogPricing {');
  lines.push('  billingMode?: string;');
  lines.push('  schedule?: ModelCatalogPeakSchedule;');
  lines.push('  peak?: ModelCatalogRateSet;');
  lines.push('  offPeak?: ModelCatalogRateSet;');
  lines.push('  rateHistory?: ModelCatalogRateHistoryEntry[];');
  lines.push('  sourceUrl?: string;');
  lines.push('  checkedAt?: string;');
  lines.push('  notes?: string;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogModel {');
  lines.push('  id: string;');
  lines.push('  name?: string;');
  lines.push('  contextWindow?: number;');
  lines.push('  maxTokens?: number;');
  lines.push('  /** 声明支持的输入模态（text / image）；来自 pi-ai 模型元数据。 */');
  lines.push('  inputModalities?: string[];');
  lines.push('  cost?: ModelCatalogCost;');
  lines.push('  pricing?: ModelCatalogPricing;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogProvider {');
  lines.push('  models: Record<string, ModelCatalogModel>;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ModelCatalogEndpoint {');
  lines.push('  host: string;');
  lines.push('  path: string;');
  lines.push('  provider: string;');
  lines.push('}');
  lines.push('');
  lines.push(`export const MODEL_CATALOG_GENERATED_AT = ${JSON.stringify(`${iso}T00:00:00Z`)};`);
  lines.push('');
  lines.push('export const MODEL_CATALOG_ENDPOINTS: ModelCatalogEndpoint[] = ' + JSON.stringify(endpoints, null, 0) + ';');
  lines.push('');
  lines.push('export const MODEL_CATALOG: Record<string, ModelCatalogProvider> = ' + JSON.stringify(snapshot, null, 0) + ';');
  lines.push('');
  const text = lines.join('\n');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text, 'utf8');
  console.log(`[model-catalog] asar: ${asarPath}`);
  console.log(`[model-catalog] cost-meter: ${pricingPath || '(未使用)'}${mergeStats ? ` (providers=${mergeStats.providers}, models=${mergeStats.models}, peak/rateHistory metadata=${mergeStats.metadata})` : ''}`);
  console.log(`[model-catalog] providers=${Object.keys(snapshot).length}, models=${modelCount}, endpoints=${endpoints.length}, bytes=${Buffer.byteLength(text)} -> ${path.relative(ROOT, OUT)}`);
}

main();
