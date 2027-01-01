/**
 * StarUp 2.0 Web 控制台 — Express 应用工厂。
 * REST + SSE；本地单用户，默认只监听 127.0.0.1。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { WebStore } from './store';
import { registerAutoStartRoute, registerRuntimeRoutes, type RuntimeRouteDeps } from './runtimeRoutes';
import {
  generateDeliveryReceipt,
  getReceiptSettingsView,
  normalizeReceiptCommands,
  receiptToJson,
  receiptToJunit,
  saveReceiptSettings,
  verifyDeliveryReceipt,
} from './receipt';
import { BadRequestError, ConflictError, HttpError, NotFoundError, type SearchResponse } from './types';
import { MAX_CHAT_DRAFT_CHARS } from '../shared/chatDraft';
import {
  activateProvider,
  createProvider,
  deleteProvider,
  discoverProviderModels,
  fetchRemoteModels,
  getDefaultState,
  refreshProviderModels,
  toPublicProvider,
  updateProvider,
} from './providers';
import {
  archiveWorkspaceSessions,
  createWorkspace,
  defaultWorkspaceRoot,
  defaultWorktreeRoot,
  deleteWorkspace,
  ensureDefaultWorkspace,
  FolderOpener,
  getManagedWorktree,
  getWorktreeRoot,
  listManagedWorktrees,
  listWorkspaces,
  measureWorktreeSizes,
  revealWorkspace,
  setDefaultWorkspace,
  setWorktreeRoot,
  updateWorkspace,
  cleanupWorktree,
} from './workspaces';
import { detachMcpFromAgents, listAgents } from './agents';
import { listBoards } from './boards';
import { HooksTrustError, getHooksView, setHooksTrust } from './hooks';
import { buildReliabilityOverview, buildTaskTrace } from './trace';
import { createHostOriginGuard } from './hostGuard';
import { buildOtlpTrace, getOtelExporterStatus, pushOtlpTrace } from './otel';
import { WebSearchError } from './webSearch';
import { loadSearchCacheDetail, revalidateSearchCacheEntry } from './searchCacheBackend';
import type { SearchCacheDetailResponse, SearchCacheListResponse } from '../shared/searchCacheTypes';
import {
  McpManager,
  buildMcpRow,
  importOpencodeServers,
  opencodeConfigPath,
  readOpencodeMcp,
} from './mcp';
import { MAX_MAX_ITERATIONS, MIN_MAX_ITERATIONS, WebRunner, resolveMaxIterations } from './runner';
import { WorkflowOrchestrator } from './orchestrator';
import { liveInstances, type RuntimeInstanceState } from './runtimeRegistry';
import { hasCoexistingRuntime, watchCoexistenceEnd } from './runtimeCoexistence';
import { buildInbox } from './inbox';
import { computeProductMetrics, normalizeDismissDays, pickMetricsWindowWorkspace } from './metrics';
import { POLICY_CATEGORIES, loadPolicy, savePolicy } from './policy';
import { listTaskEventsWithProjection } from './taskEvents';
import { catalogView } from './providerCatalog';
import { WebMemoryService } from './memory';
import { SpeechService } from './speech';
import { UsageService } from './usage';
import { buildCostReport, redactCostReport, renderCostReportCsv, renderCostReportMarkdown } from './costReport';
import { LLMService } from '../core/llm/LLMService';
import { resolveEffectiveModel, resolveSubagentModel, resolveUtilityModel } from './providers';
import { budgetBlockReason } from './budget';
import { ScheduleService } from './scheduler';
import { preflightWorkspace, prepareWorkspaceDependencies } from './preflight';
import { discoverWorkspaceAgentDocs } from './agentDocs';
import { resolveGitHabit } from './gitHabit';
import { buildAcceptanceReport, createAcceptanceReportShare } from './acceptanceReport';
import { captureBrowserEvidence, readEvidenceScreenshot } from './browserEvidence';
import {
  collectSelfIterationStatus,
  createTaskFromSuggestion,
  updateSelfIterationSettings,
} from './selfIteration';
import {
  acceptEvolutionPreference,
  buildEvolutionOverview,
  createEvolutionPreference,
  deleteEvolutionPreference,
  dismissEvolutionPreference,
  learnEvolutionPreferences,
  setAutoLearn,
  updateEvolutionPreference,
} from './evolution';
import {
  EXEC_BACKEND_SETTING,
  EXEC_DOCKER_IMAGE_SETTING,
  EXEC_ENV_PASSTHROUGH_SETTING,
  getExecBackendStatus,
  isValidDockerImage,
  loadExecPolicy,
  parseEnvPassthrough,
} from './sandbox';

const express = require('express');

/** 全局搜索（GET /api/search）：查询词上限、默认与最大返回条数。 */
const SEARCH_QUERY_MAX_CHARS = 200;
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;

export interface WebAppOptions {
  version?: string;
  distDir?: string;
  /** 关闭静态资源托管（仅 API，测试时可不用）。 */
  apiOnly?: boolean;
  orchestrator?: WorkflowOrchestrator;
  /** 注入「在文件夹显示」的系统打开函数（自动化测试用；默认调用系统资源管理器）。 */
  revealOpener?: FolderOpener;
  /**
   * 桌面端本机令牌。设置后所有请求（含静态资源、/api 与 SSE）都必须携带
   * X-StarUp-Desktop-Token 请求头，防止本机其他程序或网页直接调用桌面端接口。
   * 浏览器 Web 模式不设置，保持原有行为。
   */
  authToken?: string;
  /** 桌面端模式：启用首次启动引导状态（/api/setup）与桌面端专用行为。 */
  desktop?: boolean;
  /**
   * 来源守卫：追加允许的 Host（默认仅允许回环 127.0.0.1 / localhost / ::1 与实际端口）。
   * 接受数组或逗号分隔字符串；同时合并环境变量 STARUP_ALLOWED_HOSTS。
   */
  allowedHosts?: readonly string[] | string;
  /**
   * 来源守卫：追加允许的 Origin（默认仅允许回环来源任意端口）。
   * 接受数组或逗号分隔字符串；同时合并环境变量 STARUP_ALLOWED_ORIGINS。
   */
  allowedOrigins?: readonly string[] | string;
  /**
   * 运行时进程化：传入后注册 /api/runtime/status 与 /api/runtime/drain 控制接口
   * （由 runtimeMain 或嵌入方提供 runtimeId/version/control）。
   */
  runtime?: RuntimeRouteDeps;
}

interface GlobalClient {
  res: any;
  heartbeat: NodeJS.Timeout;
}

export interface WebAppContext {
  app: any;
  broadcast: (entity: string, id?: string) => void;
  closeSse: () => void;
}

function packageVersion(): string {
  try {
    // src/web/app.ts 与 dist/web/app.js 到仓库根目录层级一致
    const pkg = require('../../package.json');
    return String(pkg?.version || '2.0.0');
  } catch {
    return '2.0.0';
  }
}

/** 4.0 改动页行内批注：统一校验并裁剪请求体。 */
function parseReviewCommentBody(body: any): {
  filePath: string;
  lineNo: number;
  side: 'new' | 'old' | 'context';
  lineText: string;
  body: string;
} {
  const filePath = typeof body?.filePath === 'string' ? body.filePath.trim().replace(/\\/g, '/') : '';
  if (!filePath) throw new BadRequestError('filePath 不能为空');
  if (filePath.length > 500) throw new BadRequestError('filePath 过长（最多 500 字）');
  const lineNo = typeof body?.lineNo === 'number' ? body.lineNo : Number(body?.lineNo);
  if (!Number.isInteger(lineNo) || lineNo < 1) throw new BadRequestError('lineNo 必须是从 1 开始的行号');
  if (body?.side !== undefined && !['new', 'old', 'context'].includes(body.side)) {
    throw new BadRequestError('side 只能是 new / old / context');
  }
  const side = (body?.side ?? 'new') as 'new' | 'old' | 'context';
  const lineText = (typeof body?.lineText === 'string' ? body.lineText.trim() : '').slice(0, 500);
  const commentBody = typeof body?.body === 'string' ? body.body.trim() : '';
  if (!commentBody) throw new BadRequestError('批注内容不能为空');
  if (commentBody.length > 2000) throw new BadRequestError('单条批注最多 2000 字');
  return { filePath, lineNo, side, lineText, body: commentBody };
}

/** 滚动升级共存期：轮询其它 runtime 实例是否已全部退出（退出后再做一次收尾恢复）。 */
const RUNTIME_COEXISTENCE_POLL_MS = 2000;

export function createWebApp(
  store: WebStore,
  mcp: McpManager,
  runner: WebRunner,
  opts: WebAppOptions = {}
): WebAppContext {
  const app: any = express();
  const version = opts.version || packageVersion();
  const distDir = opts.distDir || path.resolve(__dirname, '../../web/dist');
  const orchestrator =
    opts.orchestrator ||
    new WorkflowOrchestrator(store, runner, {
      // 更新恢复：仍由存活 runtime 认领的任务整任务跳过（存活判定见 runtimeRegistry 心跳 + pid）。
      listLiveRuntimeIds: () => {
        try {
          return liveInstances(store.dataDir).map((inst) => inst.id);
        } catch {
          return [];
        }
      },
    });
  if (!opts.orchestrator) {
    // 版本升级识别：上一版本收尾时被打断的活跃计划（旧同进程版本没有 runtime_claims，只能靠版本信号识别）
    // 一次性收敛为「更新中断」并自动续跑；同一版本内的崩溃重启仍按 runtime_error 等人工重试。
    const previousVersion = (() => {
      try {
        return store.getSetting('last_runtime_version');
      } catch {
        return null;
      }
    })();
    const upgradeSignal = previousVersion !== version;
    const selfRuntimeId = opts.runtime?.runtimeId;
    const listLive = (): RuntimeInstanceState[] => {
      try {
        return liveInstances(store.dataDir);
      } catch {
        return [];
      }
    };
    const finishRecovery = (fromUpgrade: boolean): void => {
      orchestrator.recoverInterrupted(fromUpgrade ? { fromUpgrade: true } : undefined);
      try {
        store.setSetting('last_runtime_version', version);
      } catch {
        /* 版本记录失败不影响启动 */
      }
      // 编排器先收口并接管活动计划中的限流等待；普通会话/无活动计划的会话由此处自动续跑。
      runner.recoverRateLimitedSessions();
    };

    if (!hasCoexistingRuntime(listLive(), selfRuntimeId)) {
      finishRecovery(upgradeSignal);
    } else {
      // 滚动升级共存期：先不收敛也不续跑——无认领的活跃计划可能属于老 runtime 两轮之间的任务，
      // 抢着续跑会并发；同时不消费升级信号。等老 runtime 退出（实例不再存活）后再做一次收尾：
      // 旧 runtime 排空期间写成 paused + interrupted_by_update 的任务此时自动续跑，
      // 其余活跃计划按同版本崩溃语义落 runtime_error 等人工重试。
      watchCoexistenceEnd({
        dataDir: store.dataDir,
        selfRuntimeId,
        intervalMs: RUNTIME_COEXISTENCE_POLL_MS,
        onEnd: () => finishRecovery(false),
      });
    }
  }
  // 2.6：上一个进程遗留的 pending 审批不会再有人处理，启动时统一标记过期。
  store.expireStaleApprovals();
  // 清理 30 天前已过期/已撤销的授权记录；有效授权保留，供启动后继续生效。
  store.pruneApprovalGrants();
  // 4.0：同理，上一个进程遗留的 pending 提问标记取消，收件箱不再显示无法回答的问题。
  store.expireStaleQuestions();
  const memorySvc = new WebMemoryService(store);
  const usageSvc = new UsageService(store);
  const speechSvc = new SpeechService(store);
  const contextSvc = runner.contextService;
  const scheduleSvc = new ScheduleService(store, runner, orchestrator, (entity, id) => broadcast(entity, id));
  // 测试进程不自动轮询；其余环境启动后自动轮询。
  scheduleSvc.start(!process.env.JEST_WORKER_ID && process.env.STARUP_DISABLE_SCHEDULES !== '1');

  // ------------------------------------------------------------ 全局 SSE 失效通道
  const clients = new Set<GlobalClient>();
  // 任何失效广播也立即作废只读响应缓存：即使某次变更没有写库，前端收到 invalidate 后
  // 立即重新拉取时也不会命中旧响应。
  let readCacheEpoch = 0;

  function broadcast(entity: string, id?: string): void {
    readCacheEpoch += 1;
    const payload: any = { type: 'invalidate', entity, at: Date.now() };
    if (id !== undefined) payload.id = id;
    const chunk = `data: ${JSON.stringify(payload)}\n\n`;
    for (const c of [...clients]) {
      try {
        c.res.write(chunk);
      } catch {
        /* 连接已断开，由 close 事件清理 */
      }
    }
  }

  function closeSse(): void {
    scheduleSvc.stop();
    for (const c of [...clients]) {
      clearInterval(c.heartbeat);
      clients.delete(c);
      try {
        c.res.end();
      } catch {
        /* ignore */
      }
    }
  }

  /** 删除任务证据截图目录；只允许落在 dataDir/evidence 下，避免路径拼接误删。 */
  function removeTaskEvidenceFiles(taskId: string): void {
    try {
      const root = path.resolve(store.dataDir, 'evidence');
      const dir = path.resolve(root, taskId);
      if (dir.startsWith(root + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 文件清理失败不影响任务删除 */
    }
  }

  // ------------------------------------------------------------ 通用中间件
  app.disable('x-powered-by');
  app.use((req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // 来源守卫（Host / Origin / Sec-Fetch-Site）放在最前且先于桌面令牌校验：DNS rebinding（非法 Host）
  // 与跨站请求直接 403，不会落到 401 或进入任何业务路由。Host 只允许回环名与实际监听端口
  // （req.socket.localPort）；回环 Origin 任意端口放行，兼容 Vite 开发服务器 http://localhost:5173；
  // 可通过 allowedHosts / allowedOrigins 选项或 STARUP_ALLOWED_HOSTS / STARUP_ALLOWED_ORIGINS 追加外部来源。
  app.use(
    createHostOriginGuard({
      allowedHosts: opts.allowedHosts,
      allowedOrigins: opts.allowedOrigins,
    })
  );

  // 桌面端只监听 127.0.0.1，并额外要求本机令牌；令牌只保存在 Electron 主进程与预加载层，
  // 不进入页面脚本。浏览器首次导航带 ?desktop_token=<一次性入口>，校验后换成 HttpOnly +
  // SameSite=Strict 的会话 Cookie 并 302 去掉地址栏里的令牌；此后页面脚本的 fetch / EventSource /
  // 静态资源都由浏览器自动携带 Cookie，无需也不应把令牌暴露给渲染层。API 调用方也可直接带
  // X-StarUp-Desktop-Token 请求头。检查必须在 express.json 之前，未授权请求不会进入任何业务路由。
  if (opts.authToken) {
    const expected = Buffer.from(String(opts.authToken), 'utf8');
    const cookieName = 'starup_desktop_session';
    const safeEqual = (value: unknown): boolean => {
      const provided = Buffer.from(typeof value === 'string' ? value : '', 'utf8');
      return provided.length === expected.length && provided.length > 0 && timingSafeEqual(provided, expected);
    };
    const readCookie = (header: unknown, name: string): string => {
      if (typeof header !== 'string') return '';
      for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        if (part.slice(0, idx).trim() !== name) continue;
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          return '';
        }
      }
      return '';
    };
    app.use((req: any, res: any, next: any) => {
      const raw = req.get('x-starup-desktop-token');
      const cookieToken = readCookie(req.headers.cookie, cookieName);
      const queryToken = req.method === 'GET' ? req.query.desktop_token : undefined;
      let authorized = safeEqual(raw) || (!raw && safeEqual(cookieToken));
      if (!authorized && typeof queryToken === 'string' && safeEqual(queryToken)) {
        // 首次页面导航：用查询参数换取 HttpOnly 会话 Cookie，随后重定向到不带令牌的同一地址。
        res.setHeader(
          'Set-Cookie',
          `${cookieName}=${encodeURIComponent(queryToken)}; Path=/; HttpOnly; SameSite=Strict`
        );
        authorized = true;
      }
      if (!authorized) return res.status(401).json({ error: '未授权的本机请求' });
      if (req.method === 'GET' && typeof queryToken === 'string') {
        try {
          const clean = new URL(req.originalUrl, 'http://127.0.0.1');
          clean.searchParams.delete('desktop_token');
          return res.redirect(302, `${clean.pathname}${clean.search}`);
        } catch {
          return res.redirect(302, '/');
        }
      }
      next();
    });
  }
  // 单张对话图片上限 8MiB，data URL 约 10.7MiB；与文本请求共用 20mb 上限。
  app.use('/api', express.json({ limit: '20mb' }));

  // 只读热路径的响应缓存：任务/会话/收件箱/指标等轮询接口每次都要把同一份派生视图重新推导、
  // JSON.stringify 并传输数百 KB。这里按「库写版本 + 失效广播纪元 + 短 TTL」缓存最终响应体与 gzip 字节：
  // 写操作（含运行器、调度器等任何走同一 WebStore 的写入）立刻递增版本使缓存失效；
  // 任何 broadcast 也递增纪元使缓存失效；运行器内存态（running / busy）变化前后都会写库；
  // 纯文件系统来源（外部 git 切分支）最多滞后一个 TTL。TTL 取 5 秒与看板/收件箱 4.5–5 秒、
  // 任务页 2.5 秒的轮询节奏对齐：没有新事件时轮询直接命中，有写入/广播时立即失效。
  // 只缓存明确列入白名单的只读视图，不缓存 SSE、文件/进程诊断、技能目录等外部扫描。
  const READ_CACHE_TTL_MS = 5000;
  const READ_CACHE_LIMIT = 256;
  const READ_GZIP_MIN_BYTES = 32 * 1024;
  const READ_CACHE_PATHS = new Set([
    '/api/tasks',
    '/api/sessions',
    '/api/boards',
    '/api/inbox',
    '/api/metrics',
    '/api/agents',
    '/api/settings',
    '/api/providers',
    '/api/usage',
    '/api/cost-report',
    '/api/memory',
    '/api/memory/archive',
    '/api/questions',
    '/api/approvals',
    '/api/approval-grants',
    '/api/schedules',
    '/api/schedules/runs',
    '/api/receipts/settings',
    '/api/reliability/overview',
    '/api/evolution/overview',
    '/api/evolution/preferences',
    '/api/self-iteration',
    '/api/code-index',
    '/api/worktrees',
    '/api/worktrees/sizes',
    '/api/security/status',
    '/api/security/audit',
    '/api/web-search/config',
  ]);
  const READ_CACHE_PATTERNS = [
    // 只读聚合视图：全部由数据库推导（或仅带短 TTL 的 git/文件探测），写版本 + 广播纪元失效，
    // 避免看板/可靠性/自我迭代页轮询时反复全表读取与运行 git 子进程。
    /^\/api\/tasks\/[^/]+\/workflow$/,
    /^\/api\/tasks\/[^/]+\/events$/,
    /^\/api\/tasks\/[^/]+\/outcome$/,
    /^\/api\/tasks\/[^/]+\/acceptance-report$/,
    /^\/api\/tasks\/[^/]+\/history$/,
    /^\/api\/tasks\/[^/]+\/plan\/revisions$/,
    /^\/api\/tasks\/[^/]+\/review-comments$/,
    /^\/api\/tasks\/[^/]+\/receipt$/,
    /^\/api\/sessions\/[^/]+$/,
    /^\/api\/sessions\/[^/]+\/messages$/,
    /^\/api\/sessions\/[^/]+\/context$/,
    /^\/api\/traces\/[^/]+$/,
    /^\/api\/reliability\/overview$/,
    /^\/api\/usage$/,
    /^\/api\/self-iteration$/,
    /^\/api\/evolution\/overview$/,
    /^\/api\/evolution\/preferences$/,
    /^\/api\/schedules\/[^/]+$/,
    /^\/api\/schedules\/[^/]+\/runs$/,
    /^\/api\/code-index\/graph$/,
    /^\/api\/mcp\/[^/]+\/logs$/,
    /^\/api\/receipts\/[^/]+$/,
    /^\/api\/worktrees\/[^/]+$/,
    // 工作区环境预检：探测 git 状态、node/npm 版本与磁盘空间（多次子进程）。结果只随工作区路径/基线与依赖
    // 安装变化；写库递增版本、广播（含 prepare 后的 broadcast('preflight')）递增纪元即时失效，外部环境变化最多滞后 TTL。
    /^\/api\/workspaces\/[^/]+\/preflight$/,
  ];
  const isCacheableRead = (reqPath: string): boolean =>
    READ_CACHE_PATHS.has(reqPath) || READ_CACHE_PATTERNS.some((re) => re.test(reqPath));
  const acceptsGzip = (req: any): boolean => {
    const header = String(req.headers?.['accept-encoding'] || '');
    return /\bgzip\b/i.test(header) && !/\bgzip\s*;\s*q=0(?:\.0+)?(?:\s*,|\s*$)/i.test(header);
  };
  // gzip 按需在 libuv 线程池异步压缩并回填到缓存项：大响应第一次被 gzip 客户端读取时不再阻塞主进程事件循环
  // （Electron 桌面端 UI 与 HTTP 服务共用主线程，同步 gzipSync 数百 KB 会在双任务轮询时造成可见卡顿）。
  type ReadCacheEntry = { version: number; epoch: number; at: number; body: string; size: number; gzip: Buffer | null; etag: string; cacheControl: string | null };
  const readCache = new Map<string, ReadCacheEntry>();
  const etagOf = (text: string): string => `"${createHash('sha1').update(text).digest('base64url')}"`;
  const etagMatches = (req: any, etag: string): boolean => {
    const raw = req.headers?.['if-none-match'];
    if (!raw) return false;
    const header = Array.isArray(raw) ? raw.join(',') : String(raw);
    if (header.trim() === '*') return true;
    return header.split(',').some((part) => {
      const candidate = part.trim().replace(/^W\//, '');
      return candidate.length > 0 && candidate === etag;
    });
  };
  const sendNotModified = (res: any): any => {
    res.statusCode = 304;
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Length');
    res.removeHeader('Content-Encoding');
    return res.end();
  };
  const sendGzipBody = (res: any, buf: Buffer): any => {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', buf.length);
    return res.end(buf);
  };
  const sendReadBody = (req: any, res: any, entry: ReadCacheEntry): any => {
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', entry.cacheControl ?? 'no-cache');
    if (acceptsGzip(req) && entry.size >= READ_GZIP_MIN_BYTES) {
      if (entry.gzip) return sendGzipBody(res, entry.gzip);
      zlib.gzip(entry.body, { level: 4 }, (err, buf) => {
        if (err) {
          res.setHeader('Content-Length', entry.size);
          res.end(entry.body);
          return;
        }
        entry.gzip = buf;
        sendGzipBody(res, buf);
      });
      return;
    }
    res.setHeader('Content-Length', entry.size);
    return res.end(entry.body);
  };
  app.use((req: any, res: any, next: any) => {
    if (req.method !== 'GET' || !isCacheableRead(req.path)) return next();
    const key = req.originalUrl;
    const hit = readCache.get(key);
    if (
      hit &&
      hit.version === store.readVersion &&
      hit.epoch === readCacheEpoch &&
      Date.now() - hit.at < READ_CACHE_TTL_MS
    ) {
      res.setHeader('X-StarUp-Cache', 'hit');
      res.setHeader('ETag', hit.etag);
      res.setHeader('Cache-Control', hit.cacheControl ?? 'no-cache');
      if (etagMatches(req, hit.etag)) return sendNotModified(res);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return sendReadBody(req, res, hit);
    }
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode !== 200 || res.headersSent) return originalJson(body);
      let text: string;
      try {
        text = JSON.stringify(body);
      } catch {
        return originalJson(body);
      }
      if (typeof text !== 'string') return originalJson(body);
      const cacheControlHeader = res.getHeader('cache-control');
      const entry: ReadCacheEntry = {
        version: store.readVersion,
        epoch: readCacheEpoch,
        at: Date.now(),
        body: text,
        size: Buffer.byteLength(text),
        gzip: null,
        etag: etagOf(text),
        cacheControl: typeof cacheControlHeader === 'string' ? cacheControlHeader : null,
      };
      if (readCache.size >= READ_CACHE_LIMIT) {
        const oldest = readCache.keys().next().value;
        if (oldest !== undefined) readCache.delete(oldest);
      }
      readCache.delete(key);
      readCache.set(key, entry);
      res.setHeader('X-StarUp-Cache', 'miss');
      res.setHeader('ETag', entry.etag);
      res.setHeader('Cache-Control', entry.cacheControl ?? 'no-cache');
      // 版本变化后内容可能与客户端已有副本完全一致（例如别的实体广播触发失效）：此时仍回 304。
      if (etagMatches(req, entry.etag)) return sendNotModified(res);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      sendReadBody(req, res, entry);
      return res;
    };
    next();
  });

  // 包装异步 handler，把错误交给统一错误中间件
  const h =
    (fn: (req: any, res: any, next: any) => any) =>
    (req: any, res: any, next: any) => {
      Promise.resolve()
        .then(() => fn(req, res, next))
        .catch(next);
    };

  const parseBool = (v: any, field: string, fallback: boolean): boolean => {
    if (v === undefined || v === null) return fallback;
    if (typeof v === 'boolean') return v;
    throw new BadRequestError(`${field} 必须是布尔值`);
  };

  // ------------------------------------------------------------ 系统
  app.get('/api/health', (req: any, res: any) => {
    res.json({
      ok: true,
      version,
      dataDir: store.dataDir,
      webDbPath: path.join(store.dataDir, 'web.db'),
    });
  });

  // ------------------------------------------------------------ 桌面端首次启动引导
  const setupStatus = () => {
    const completed = opts.desktop ? Boolean(store.getSetting('desktop_setup_completed')) : true;
    const hasProvider = store.listProviderRecords().length > 0;
    const hasWorkspace = store.listWorkspaceRows().length > 0;
    const skipped = opts.desktop ? store.getSetting('desktop_setup_skipped') === '1' : false;
    return { completed, hasProvider, hasWorkspace, skipped };
  };

  app.get('/api/setup', (req: any, res: any) => {
    res.json(setupStatus());
  });

  app.post(
    '/api/setup/complete',
    h((req: any, res: any) => {
      if (opts.desktop) {
        // 完成/跳过引导时确保默认工作区可用，首次进入对话页即可直接创建会话。
        // 引导里选中了工作区时把它设为默认工作区，之后新建会话默认选中它；
        // 未知或目录已失效的选择不阻断引导完成，回退到现有默认工作区。
        const previousDefaultId = store.getSetting('default_workspace_id') ?? '';
        const chosenId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId.trim() : '';
        if (chosenId) {
          try {
            setDefaultWorkspace(store, chosenId);
          } catch {
            /* 选择已失效：保留现有默认工作区 */
          }
        }
        ensureDefaultWorkspace(store);
        const hasProvider = store.listProviderRecords().length > 0;
        store.setSetting('desktop_setup_skipped', hasProvider ? '0' : '1');
        store.setSetting('desktop_setup_completed', String(Date.now()));
        broadcast('setup');
        if ((store.getSetting('default_workspace_id') ?? '') !== previousDefaultId) {
          broadcast('workspaces');
          broadcast('settings', 'defaultWorkspaceId');
        }
      }
      res.json(setupStatus());
    })
  );

  app.get('/api/events', (req: any, res: any) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');
    const client: GlobalClient = {
      res,
      heartbeat: setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 15000),
    };
    clients.add(client);
    req.on('close', () => {
      clearInterval(client.heartbeat);
      clients.delete(client);
    });
  });

  // ------------------------------------------------------------ 模型配置
  const providersView = () => {
    const def = getDefaultState(store);
    return {
      providers: store.listProviderRecords().map(toPublicProvider),
      defaultConfigId: def.defaultConfigId,
      defaultModel: def.defaultModel,
    };
  };

  app.get('/api/providers', (req: any, res: any) => {
    res.json(providersView());
  });

  app.get('/api/providers/catalog', (req: any, res: any) => {
    res.json(catalogView());
  });

  app.post(
    '/api/providers/discover-models',
    h(async (req: any, res: any) => {
      const result = await discoverProviderModels(store, req.body || {});
      res.json(result);
    })
  );

  app.post(
    '/api/providers',
    h((req: any, res: any) => {
      const rec = createProvider(store, req.body || {});
      broadcast('providers');
      res.status(201).json({ provider: rec });
    })
  );

  app.put(
    '/api/providers/:id',
    h((req: any, res: any) => {
      const rec = updateProvider(store, req.params.id, req.body || {});
      broadcast('providers');
      broadcast('sessions');
      broadcast('tasks');
      res.json({ provider: rec });
    })
  );

  app.delete(
    '/api/providers/:id',
    h((req: any, res: any) => {
      const result = deleteProvider(store, req.params.id);
      broadcast('providers');
      broadcast('sessions');
      broadcast('tasks');
      broadcast('agents');
      res.json(result);
    })
  );

  app.post(
    '/api/providers/:id/test',
    h(async (req: any, res: any) => {
      const rec = store.getProviderRecord(req.params.id);
      if (!rec) throw new NotFoundError('模型配置不存在');
      const overrides: any = {};
      for (const k of ['apiKey', 'baseUrl', 'protocol', 'provider']) {
        if (typeof req.body?.[k] === 'string' && req.body[k].trim()) overrides[k] = req.body[k].trim();
      }
      const models = await fetchRemoteModels({ ...rec, ...overrides });
      res.json({
        ok: true,
        message: `连接成功，可用模型 ${models.length} 个`,
        modelCount: models.length,
        models,
      });
    })
  );

  app.post(
    '/api/providers/:id/fetch-models',
    h(async (req: any, res: any) => {
      const rec = store.getProviderRecord(req.params.id);
      if (!rec) throw new NotFoundError('模型配置不存在');
      const overrides: any = {};
      for (const k of ['apiKey', 'baseUrl', 'protocol', 'provider']) {
        if (typeof req.body?.[k] === 'string' && req.body[k].trim()) overrides[k] = req.body[k].trim();
      }
      const models = await fetchRemoteModels({ ...rec, ...overrides });
      res.json({ models });
    })
  );

  app.post(
    '/api/providers/:id/refresh-models',
    h(async (req: any, res: any) => {
      const result = await refreshProviderModels(store, req.params.id);
      broadcast('providers');
      broadcast('sessions');
      broadcast('tasks');
      res.json({
        provider: toPublicProvider(result.provider),
        fetchedAt: result.fetchedAt,
        remoteCount: result.remoteCount,
      });
    })
  );

  app.post(
    '/api/providers/:id/activate',
    h((req: any, res: any) => {
      const result = activateProvider(store, req.params.id, req.body?.model);
      broadcast('providers');
      broadcast('sessions');
      broadcast('tasks');
      res.json(result);
    })
  );

  // ------------------------------------------------------------ 工作区 / 文件系统
  app.get(
    '/api/workspaces',
    h(async (req: any, res: any) => {
      res.json({ workspaces: await listWorkspaces(store) });
    })
  );

  app.post(
    '/api/workspaces',
    h(async (req: any, res: any) => {
      const workspace = await createWorkspace(store, req.body || {});
      broadcast('workspaces');
      res.status(201).json({ workspace });
    })
  );

  app.put(
    '/api/workspaces/:id',
    h(async (req: any, res: any) => {
      const workspace = await updateWorkspace(store, req.params.id, req.body || {});
      broadcast('workspaces');
      broadcast('sessions');
      broadcast('tasks');
      res.json({ workspace });
    })
  );

  app.delete(
    '/api/workspaces/:id',
    h((req: any, res: any) => {
      const result = deleteWorkspace(store, req.params.id);
      broadcast('workspaces');
      broadcast('sessions');
      broadcast('tasks');
      broadcast('worktrees');
      res.json(result);
    })
  );

  app.post(
    '/api/workspaces/:id/archive',
    h((req: any, res: any) => {
      const result = archiveWorkspaceSessions(store, req.params.id);
      broadcast('sessions');
      broadcast('tasks');
      res.json(result);
    })
  );

  app.post(
    '/api/workspaces/:id/reveal',
    h((req: any, res: any) => {
      const result = revealWorkspace(store, req.params.id, opts.revealOpener);
      res.json(result);
    })
  );

  // 工作区约定文档（AGENTS.md）：只返回工作区内已发现文档的元信息与合并字符数，不返回全文。
  app.get(
    '/api/workspaces/:id/agents-docs',
    h(async (req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      res.json(discoverWorkspaceAgentDocs(row.path));
    })
  );

  // 工作区 git 交付习惯（工作区设置 > AGENTS.md / CLAUDE.md 的 git 小节 > 无约定）。
  app.get(
    '/api/workspaces/:id/git-habit',
    h(async (req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      const habit = await resolveGitHabit(store, row.id, row.path);
      res.json({ habit });
    })
  );

  app.put(
    '/api/workspaces/:id/git-habit',
    h(async (req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (typeof body.text !== 'string') throw new BadRequestError('text 必须是字符串');
      await updateWorkspace(store, row.id, { gitHabit: body.text });
      const fresh = store.getWorkspaceRow(row.id);
      const habit = await resolveGitHabit(store, row.id, fresh?.path ?? row.path);
      broadcast('workspaces', row.id);
      res.json({ habit });
    })
  );

  // ------------------------------------------------------------ 2.3 工作区生命周期 Hooks（.starup/hooks.json）
  // 读取视图：清单元数据 / sha256 指纹 / 校验诊断 / 信任状态 / 审计摘要与最近审计。只读，不执行任何命令。
  app.get(
    '/api/workspaces/:id/hooks',
    h((req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      const auditLimit = typeof req.query.auditLimit === 'string' ? Number(req.query.auditLimit) : undefined;
      res.json(getHooksView(store, row.id, row.path, { auditLimit }));
    })
  );

  // 显式启用 / 停用（信任记录）。启用时核对当前清单指纹：可传 expectedHash 防 TOCTOU，指纹不一致返回 409。
  // 仓库内文件本身无法声明“已信任”：没有这条 API 的显式写入，任何钩子都不会执行；停用立即生效。
  app.put(
    '/api/workspaces/:id/hooks/trust',
    h((req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (typeof body.enabled !== 'boolean') throw new BadRequestError('enabled 必须是布尔值');
      if (body.expectedHash !== undefined && body.expectedHash !== null && typeof body.expectedHash !== 'string') {
        throw new BadRequestError('expectedHash 必须是字符串');
      }
      try {
        const view = setHooksTrust(store, row.id, row.path, body.enabled, { expectedHash: body.expectedHash ?? null });
        broadcast('workspaces', row.id);
        broadcast('hooks', row.id);
        res.json(view);
      } catch (e: any) {
        if (e instanceof HooksTrustError) {
          if (e.statusCode === 409) throw new ConflictError(e.message);
          throw new BadRequestError(e.message);
        }
        throw e;
      }
    })
  );

  // 审计记录（时间倒序）+ 汇总。limit 1..200，默认 50。
  app.get(
    '/api/workspaces/:id/hooks/audit',
    h((req: any, res: any) => {
      const row = store.getWorkspaceRow(req.params.id);
      if (!row) throw new NotFoundError('工作区不存在');
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : NaN;
      const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.trunc(limitRaw))) : 50;
      res.json({ audit: store.listHookAudit(row.id, limit), summary: store.getHookAuditSummary(row.id) });
    })
  );

  // ------------------------------------------------------------ 2.4 工作区环境预检 / 依赖准备
  app.get(
    '/api/workspaces/:id/preflight',
    h(async (req: any, res: any) => {
      res.json(await preflightWorkspace(store, req.params.id));
    })
  );

  app.post(
    '/api/workspaces/:id/prepare',
    h(async (req: any, res: any) => {
      const result = await prepareWorkspaceDependencies(store, req.params.id);
      broadcast('workspaces', req.params.id);
      broadcast('preflight');
      res.json(result);
    })
  );

  app.get('/api/fs/list', (req: any, res: any) => {
    const raw = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    const dirs: Array<{ name: string; path: string }> = [];
    if (!raw) {
      if (process.platform === 'win32') {
        for (let c = 65; c <= 90; c++) {
          const root = `${String.fromCharCode(c)}:\\`;
          try {
            if (fs.existsSync(root)) dirs.push({ name: root, path: root });
          } catch {
            /* ignore */
          }
        }
        res.json({ path: '', parent: null, directories: dirs });
        return;
      }
      res.json({
        path: '/',
        parent: null,
        directories: listSubdirs('/'),
      });
      return;
    }
    const resolved = path.resolve(raw);
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      throw new BadRequestError(`目录不存在或无法访问：${resolved}`);
    }
    if (!st.isDirectory()) throw new BadRequestError(`路径不是目录：${resolved}`);
    const parentDir = path.dirname(resolved);
    res.json({
      path: resolved,
      parent: parentDir === resolved ? null : parentDir,
      directories: listSubdirs(resolved),
    });
  });

  function listSubdirs(dir: string): Array<{ name: string; path: string }> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: Array<{ name: string; path: string }> = [];
    for (const ent of entries) {
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        try {
          isDir = fs.statSync(path.join(dir, ent.name)).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      out.push({ name: ent.name, path: path.join(dir, ent.name) });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
  }

  // ------------------------------------------------------------ 全局搜索（命令面板 ⌘K）
  // 独立路径 /api/search，不与 /api/sessions/:id 之类通配冲突；q 去空白后为空或过长都按 400 拒绝。
  app.get(
    '/api/search',
    h((req: any, res: any) => {
      const raw = typeof req.query.q === 'string' ? req.query.q : '';
      const q = raw.trim();
      if (!q) throw new BadRequestError('q 不能为空');
      if (q.length > SEARCH_QUERY_MAX_CHARS) {
        throw new BadRequestError(`q 过长（最多 ${SEARCH_QUERY_MAX_CHARS} 字符）`);
      }
      let limit = SEARCH_DEFAULT_LIMIT;
      const rawLimit = req.query.limit;
      if (rawLimit !== undefined && rawLimit !== '') {
        const n = Number(rawLimit);
        if (!Number.isFinite(n)) throw new BadRequestError(`limit 必须是 1–${SEARCH_MAX_LIMIT} 的整数`);
        limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(n)));
      }
      const items = store.searchAll(q, limit);
      const payload: SearchResponse = { query: q, total: items.length, items };
      res.json(payload);
    })
  );

  // ------------------------------------------------------------ 会话 / 消息
  app.get(
    '/api/sessions',
    h(async (req: any, res: any) => {
      const kindRaw = req.query.kind;
      let kind: 'chat' | 'task' | undefined;
      if (kindRaw !== undefined && kindRaw !== '') {
        if (kindRaw !== 'chat' && kindRaw !== 'task') {
          throw new BadRequestError('kind 只能是 chat 或 task');
        }
        kind = kindRaw;
      }
      const workspaceId =
        typeof req.query.workspaceId === 'string' && req.query.workspaceId
          ? req.query.workspaceId
          : undefined;
      const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
      const sessions = await runner.listSessions(kind, workspaceId, { includeArchived });
      res.json({ sessions });
    })
  );

  app.post(
    '/api/sessions',
    h(async (req: any, res: any) => {
      const session = await runner.createChatSession(req.body || {});
      res.status(201).json({ session });
    })
  );

  // 对话分叉：把源对话截至 messageId（含）的历史复制成一个新的普通对话会话；缺省 messageId 复制全部消息。
  // 源会话保持不变；仅普通对话（kind='chat'）支持分叉，任务/流程步骤会话返回 409。
  app.post(
    '/api/sessions/:id/fork',
    h(async (req: any, res: any) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawMessageId = body.messageId;
      if (rawMessageId !== undefined && rawMessageId !== null && typeof rawMessageId !== 'string') {
        throw new BadRequestError('messageId 必须是字符串');
      }
      const messageId = typeof rawMessageId === 'string' && rawMessageId ? rawMessageId : undefined;
      const row = store.forkSession(req.params.id, messageId);
      const session = await runner.sessionDetail(row);
      broadcast('sessions', session.id);
      res.status(201).json({ session });
    })
  );

  app.get(
    '/api/sessions/:id',
    h(async (req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row) throw new NotFoundError('会话不存在');
      res.json({ session: await runner.sessionDetail(row) });
    })
  );

  app.patch(
    '/api/sessions/:id',
    h(async (req: any, res: any) => {
      const body = req.body || {};
      const session =
        body.archived === true
          ? await runner.archiveSession(req.params.id)
          : body.archived === false
            ? await runner.restoreSession(req.params.id)
            : await runner.updateSessionTitle(req.params.id, body);
      broadcast('sessions', session.id);
      if (session.kind === 'task') broadcast('tasks', session.id);
      res.json({ session });
    })
  );

  app.delete(
    '/api/sessions/:id',
    h(async (req: any, res: any) => {
      const result = await runner.deleteSession(req.params.id);
      removeTaskEvidenceFiles(req.params.id);
      broadcast('sessions', req.params.id);
      broadcast('tasks', req.params.id);
      broadcast('worktrees');
      res.json(result);
    })
  );

  // 对话输入框草稿：按会话保存文字与待发送附件（不入消息、不进模型上下文），切换页面/会话或重启应用后可恢复。
  app.get(
    '/api/sessions/:id/draft',
    h(async (req: any, res: any) => {
      if (!store.getSessionRow(req.params.id)) throw new NotFoundError('会话不存在');
      res.json({
        draft: store.getSessionDraft(req.params.id),
        attachments: runner.mediaService.listDraftAttachments(req.params.id),
      });
    })
  );

  app.put(
    '/api/sessions/:id/draft',
    h(async (req: any, res: any) => {
      if (!store.getSessionRow(req.params.id)) throw new NotFoundError('会话不存在');
      const text = req.body?.text;
      if (typeof text !== 'string') throw new BadRequestError('text 必须是字符串');
      if (text.length > MAX_CHAT_DRAFT_CHARS) {
        throw new BadRequestError(`草稿过长（最多 ${MAX_CHAT_DRAFT_CHARS} 字符）`);
      }
      store.saveSessionDraft(req.params.id, text);
      res.json({ ok: true });
    })
  );

  // 草稿附件：添加一个待发送附件（与消息附件同一套校验与上限：最多 6 个、图片 ≤8MB、文本 ≤256KB）。
  app.post(
    '/api/sessions/:id/draft/attachments',
    h(async (req: any, res: any) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const isText = body.kind === 'text' || (typeof body.text === 'string' && !body.dataUrl);
      const attachment = isText
        ? runner.mediaService.saveDraftText(req.params.id, body)
        : runner.mediaService.saveDraftImage(req.params.id, body);
      res.status(201).json({ ok: true, attachment });
    })
  );

  // 清空会话的全部草稿附件（发送成功时调用）。
  app.delete(
    '/api/sessions/:id/draft/attachments',
    h(async (req: any, res: any) => {
      if (!store.getSessionRow(req.params.id)) throw new NotFoundError('会话不存在');
      const removed = runner.mediaService.clearDraftAttachments(req.params.id);
      res.json({ ok: true, removed });
    })
  );

  // 移除单个草稿附件（附件必须属于该会话）。
  app.delete(
    '/api/sessions/:id/draft/attachments/:attachmentId',
    h(async (req: any, res: any) => {
      const removed = runner.mediaService.deleteDraftAttachment(req.params.id, req.params.attachmentId);
      if (!removed) throw new NotFoundError('草稿附件不存在');
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/sessions/:id/model',
    h(async (req: any, res: any) => {
      const session = await runner.setSessionModel(req.params.id, req.body || {});
      broadcast('sessions', session.id);
      if (session.kind === 'task') broadcast('tasks', session.id);
      res.json({ session });
    })
  );

  app.post(
    '/api/sessions/:id/thinking',
    h(async (req: any, res: any) => {
      const session = await runner.setSessionThinkingEffort(req.params.id, req.body || {});
      broadcast('sessions', session.id);
      if (session.kind === 'task') broadcast('tasks', session.id);
      res.json({ session });
    })
  );

  app.get(
    '/api/sessions/:id/messages',
    h(async (req: any, res: any) => {
      const view = await runner.getMessagesView(req.params.id);
      res.json(view);
    })
  );

  app.post(
    '/api/sessions/:id/messages',
    h(async (req: any, res: any) => {
      const result = await runner.sendMessage(req.params.id, req.body?.content, {
        attachmentIds: req.body?.attachmentIds,
      });
      res.status(202).json(result);
    })
  );

  // 运行中插话（steer）：有活跃 run 时消息落库并排入插话队列（mode:'steered'），
  // 在下一轮模型调用前注入；无活跃 run 时回退为普通发送（mode:'sent'，含 runId/eventSeq）。
  app.post(
    '/api/sessions/:id/steer',
    h(async (req: any, res: any) => {
      const result = await runner.steerMessage(req.params.id, req.body?.content, {
        attachmentIds: req.body?.attachmentIds,
      });
      res.status(202).json(result);
    })
  );

  // ------------------------------------------------------------ 多模态：图片/文本附件与语音输入
  app.post(
    '/api/sessions/:id/attachments',
    h((req: any, res: any) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // 文本附件：显式声明 kind='text'，或携带 text 字符串且未提供 dataUrl；其余保持旧的图片契约 { dataUrl, name }。
      const isText = body.kind === 'text' || (typeof body.text === 'string' && !body.dataUrl);
      const attachment = isText
        ? runner.mediaService.saveText(req.params.id, body)
        : runner.mediaService.saveImage(req.params.id, body);
      res.status(201).json({ ok: true, attachment });
    })
  );

  app.get(
    '/api/chat/attachments/:id',
    h((req: any, res: any) => {
      const { attachment, buffer } = runner.mediaService.readAttachment(req.params.id);
      const isText = attachment.kind === 'text';
      res.setHeader('Content-Type', isText ? 'text/plain; charset=utf-8' : attachment.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (isText) {
        // RFC 5987：剔除引号/控制字符后再做 UTF-8 百分号编码，避免响应头注入。
        const safeName = attachment.name.replace(/[\u0000-\u001f\u007f"]/g, '_') || 'attachment.txt';
        const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encoded}`);
      }
      res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
      res.setHeader('Content-Length', String(buffer.length));
      res.end(buffer);
    })
  );

  // 草稿附件内容（输入框恢复草稿时取回图片/文本字节；只读草稿附件表，不触碰已发送消息附件）。
  app.get(
    '/api/draft-attachments/:id',
    h((req: any, res: any) => {
      const { attachment, buffer } = runner.mediaService.readDraftAttachment(req.params.id);
      const isText = attachment.kind === 'text';
      res.setHeader('Content-Type', isText ? 'text/plain; charset=utf-8' : attachment.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // 草稿附件随时可能被移除或发送后清空，不做缓存。
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(buffer.length));
      res.end(buffer);
    })
  );

  app.get(
    '/api/speech/config',
    h((req: any, res: any) => {
      res.json({ config: speechSvc.getConfig() });
    })
  );

  app.put(
    '/api/speech/config',
    h((req: any, res: any) => {
      res.json({ ok: true, config: speechSvc.updateConfig(req.body) });
    })
  );

  app.post(
    '/api/speech/transcribe',
    h(async (req: any, res: any) => {
      const result = await speechSvc.transcribe(req.body || {});
      res.json(result);
    })
  );

  app.post(
    '/api/sessions/:id/retry',
    h(async (req: any, res: any) => {
      const result = await runner.retryLast(req.params.id);
      res.status(202).json(result);
    })
  );

  app.post(
    '/api/sessions/:id/stop',
    h((req: any, res: any) => {
      const result = runner.stopSession(req.params.id);
      res.json(result);
    })
  );

  // ------------------------------------------------------------ 上下文压缩 / 长期记忆 / 用量
  app.get(
    '/api/sessions/:id/context',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row) throw new NotFoundError('会话不存在');
      res.json({ context: contextSvc.status(req.params.id) });
    })
  );

  app.delete(
    '/api/sessions/:id/context/summary',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row) throw new NotFoundError('会话不存在');
      if (runner.isSessionRunning(req.params.id)) throw new ConflictError('当前会话正在执行，暂不能清空摘要');
      contextSvc.reset(req.params.id);
      broadcast('sessions', req.params.id);
      res.json({ ok: true, context: contextSvc.status(req.params.id) });
    })
  );

  // ACP 主动上下文压缩（对齐 billion-context）：手动展开单个压缩块（下一轮或下次读取时恢复原文）。
  app.post(
    '/api/sessions/:id/context/acp/decompress',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row) throw new NotFoundError('会话不存在');
      if (runner.isSessionRunning(req.params.id)) throw new ConflictError('当前会话正在执行，暂不能恢复压缩块');
      const blockId = typeof req.body?.blockId === 'string' ? req.body.blockId.trim() : req.body?.blockId;
      if (!blockId) throw new BadRequestError('缺少 blockId（例如 "b3"）');
      const out = contextSvc.acpService.decompress(req.params.id, blockId, {});
      if (!out.ok) throw new BadRequestError(out.error || '恢复压缩块失败');
      broadcast('sessions', req.params.id);
      res.json({ ok: true, result: out.text, context: contextSvc.status(req.params.id) });
    })
  );

  app.get(
    '/api/memory',
    h((req: any, res: any) => {
      const filter: any = { limit: 500 };
      for (const k of ['query', 'scope', 'category', 'sessionId', 'workspaceId', 'agentId']) {
        if (typeof req.query?.[k] === 'string' && req.query[k]) filter[k] = req.query[k];
      }
      if (req.query?.enabled === '1' || req.query?.enabled === 'true') filter.enabled = true;
      if (req.query?.enabled === '0' || req.query?.enabled === 'false') filter.enabled = false;
      res.json({ memories: memorySvc.list(filter), stats: memorySvc.stats(), settings: memorySvc.settings() });
    })
  );

  app.post(
    '/api/memory',
    h((req: any, res: any) => {
      const rec = memorySvc.create(req.body || {}, 'manual');
      broadcast('memory');
      res.status(201).json({ memory: rec });
    })
  );

  app.put(
    '/api/memory/settings',
    h((req: any, res: any) => {
      const b = req.body || {};
      const patch: any = {};
      if (b.injectionEnabled !== undefined) patch.injectionEnabled = !!b.injectionEnabled;
      if (b.maxInjected !== undefined) patch.maxInjected = Number(b.maxInjected);
      if (b.maxChars !== undefined) patch.maxChars = Number(b.maxChars);
      const settings = memorySvc.updateSettings(patch);
      broadcast('memory');
      res.json({ settings });
    })
  );

  app.put(
    '/api/memory/:id',
    h((req: any, res: any) => {
      const rec = memorySvc.update(req.params.id, req.body || {});
      broadcast('memory');
      res.json({ memory: rec });
    })
  );

  app.delete(
    '/api/memory/:id',
    h((req: any, res: any) => {
      memorySvc.remove(req.params.id);
      broadcast('memory');
      res.json({ ok: true });
    })
  );

  // 候选记忆机制已移除：不再提供候选记忆的查看/裁决路由。

  // 立即整理：合并近似重复（旧条进归档）+ 超限最旧条目归档。
  app.post(
    '/api/memory/consolidate',
    h((_req: any, res: any) => {
      const result = memorySvc.consolidate();
      broadcast('memory');
      res.json({ result, stats: memorySvc.stats() });
    })
  );

  // 归档（整理移出的旧事实，可恢复或永久删除）。
  app.get(
    '/api/memory/archive',
    h((req: any, res: any) => {
      const workspaceId = typeof req.query?.workspaceId === 'string' && req.query.workspaceId ? req.query.workspaceId : undefined;
      const limit = Number(req.query?.limit) || 100;
      res.json({ archive: memorySvc.listArchive(workspaceId ?? null, Math.max(1, Math.min(500, Math.floor(limit)))) });
    })
  );

  app.post(
    '/api/memory/archive/:id/restore',
    h((req: any, res: any) => {
      const memory = memorySvc.restoreArchive(req.params.id);
      broadcast('memory');
      res.json({ memory });
    })
  );

  app.delete(
    '/api/memory/archive/:id',
    h((req: any, res: any) => {
      memorySvc.deleteArchive(req.params.id);
      broadcast('memory');
      res.json({ ok: true });
    })
  );

  app.get(
    '/api/usage',
    h((req: any, res: any) => {
      const days = Number(req.query?.days) || 30;
      res.json(usageSvc.summary(days));
    })
  );

  // 2.6 成本归因报表：按任务 / Agent / 模型 / 来源聚合，并附带未定价与预算告警（只读）。
  app.get(
    '/api/cost-report',
    h((req: any, res: any) => {
      const days = Number(req.query?.days) || 30;
      const format = String(req.query?.format || '').toLowerCase();
      const redact = ['1', 'true', 'yes'].includes(String(req.query?.redact || '').toLowerCase());
      const report = buildCostReport(store, days);
      if (!format) {
        res.json(report);
        return;
      }
      const safeReport = redact ? redactCostReport(report) : report;
      const suffix = redact ? '-redacted' : '';
      if (format === 'markdown' || format === 'md') {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="starup-cost-report-${safeReport.days}d${suffix}.md"`);
        res.send(renderCostReportMarkdown(safeReport));
        return;
      }
      if (format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="starup-cost-report-${safeReport.days}d${suffix}.csv"`);
        res.send(renderCostReportCsv(safeReport));
        return;
      }
      res.status(400).json({ error: '不支持的成本报表格式（可选 markdown 或 csv）' });
    })
  );

  // 对话 → 开发任务：界面「开始开发」按钮与 AI 的 start_task 工具共用同一实现
  app.post(
    '/api/sessions/:id/start-task',
    h(async (req: any, res: any) => {
      const result = await runner.startTaskFromChat(req.params.id, req.body || {});
      broadcast('sessions', req.params.id);
      broadcast('tasks', req.params.id);
      res.status(201).json(result);
    })
  );

  app.get('/api/sessions/:id/events', (req: any, res: any) => {
    const sessionId = req.params.id;
    if (!store.getSessionRow(sessionId)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    const headerRaw = req.headers['last-event-id'];
    const raw = (Array.isArray(headerRaw) ? headerRaw[0] : headerRaw) ?? req.query.after;
    const afterNum = Number(raw);
    const after = Number.isFinite(afterNum) ? afterNum : 0;

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    let closed = false;
    const unsubscribe = runner.subscribeEvents(sessionId, after, (ev) => {
      if (closed) return;
      try {
        res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch {
        /* ignore */
      }
    });
    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  // ------------------------------------------------------------ Git / 工作树
  app.get(
    '/api/sessions/:id/git/status',
    h(async (req: any, res: any) => {
      res.json(await runner.gitStatus(req.params.id));
    })
  );

  app.get(
    '/api/sessions/:id/git/diff',
    h(async (req: any, res: any) => {
      res.json(await runner.gitDiff(req.params.id, req.query.path));
    })
  );

  app.post(
    '/api/sessions/:id/git/draft-commit',
    h(async (req: any, res: any) => {
      res.json(await runner.draftCommitMessage(req.params.id));
    })
  );

  app.post(
    '/api/sessions/:id/git/commit',
    h(async (req: any, res: any) => {
      const result = await runner.commitSession(req.params.id, req.body?.message);
      broadcast('sessions', req.params.id);
      broadcast('tasks', req.params.id);
      res.json(result);
    })
  );

  app.post(
    '/api/sessions/:id/merge',
    h(async (req: any, res: any) => {
      const result = await runner.mergeSession(req.params.id);
      broadcast('sessions', req.params.id);
      broadcast('tasks', req.params.id);
      broadcast('worktrees');
      res.json(result);
    })
  );

  app.post(
    '/api/sessions/:id/worktree/cleanup',
    h(async (req: any, res: any) => {
      const result = await runner.cleanupSessionWorktree(req.params.id, req.body || {});
      broadcast('sessions', req.params.id);
      broadcast('tasks', req.params.id);
      broadcast('worktrees');
      res.json(result);
    })
  );

  app.post(
    '/api/worktrees/:id/cleanup',
    h(async (req: any, res: any) => {
      const result = await cleanupWorktree(store, req.params.id, {
        force: parseBool(req.body?.force, 'force', false),
        deleteBranch: parseBool(req.body?.deleteBranch, 'deleteBranch', false),
      });
      broadcast('worktrees');
      broadcast('sessions');
      broadcast('tasks');
      res.json(result);
    })
  );

  app.get(
    '/api/worktrees',
    h(async (req: any, res: any) => {
      const probe = req.query.probe === '1' || req.query.probe === 'true';
      res.json({ worktrees: await listManagedWorktrees(store, { probe }) });
    })
  );

  app.get(
    '/api/worktrees/sizes',
    h(async (_req: any, res: any) => {
      res.json({ sizes: await measureWorktreeSizes(store) });
    })
  );

  app.get(
    '/api/worktrees/:id',
    h(async (req: any, res: any) => {
      const includeSize = req.query.size === '1' || req.query.size === 'true';
      res.json({ worktree: await getManagedWorktree(store, req.params.id, { includeSize }) });
    })
  );

  // ------------------------------------------------------------ 看板任务
  app.get(
    '/api/tasks',
    h(async (req: any, res: any) => {
      const summary = req.query.summary === '1' || req.query.summary === 'true';
      res.json({ tasks: summary ? await runner.listTaskSummaries() : await runner.listTasks() });
    })
  );

  app.post(
    '/api/tasks',
    h(async (req: any, res: any) => {
      const result = await runner.createTask(req.body || {});
      broadcast('tasks');
      broadcast('sessions');
      broadcast('worktrees');
      res.status(201).json(result);
    })
  );

  app.patch(
    '/api/tasks/:id',
    h(async (req: any, res: any) => {
      const task = await runner.updateTask(req.params.id, req.body || {});
      broadcast('tasks', task.id);
      broadcast('sessions', task.id);
      res.json({ task });
    })
  );

  app.get(
    '/api/tasks/:id/history',
    h(async (req: any, res: any) => {
      res.json({ history: await runner.getTaskHistory(req.params.id) });
    })
  );

  // ------------------------------------------------------------ 任务协作工作流（规划 → 逐步执行 → 验收）
  app.get(
    '/api/tasks/:id/workflow',
    h((req: any, res: any) => {
      res.json({ workflow: orchestrator.getWorkflow(req.params.id) });
    })
  );

  app.post(
    '/api/tasks/:id/workflow/:action',
    h(async (req: any, res: any) => {
      const id = req.params.id;
      const action = req.params.action;
      let workflow;
      if (action === 'start') workflow = orchestrator.start(id);
      else if (action === 'pause') workflow = orchestrator.pause(id, req.body?.reason);
      else if (action === 'resume') workflow = orchestrator.resume(id);
      else if (action === 'retry') workflow = orchestrator.retry(id);
      else if (action === 'cancel') workflow = orchestrator.cancel(id);
      else if (action === 'approve') workflow = orchestrator.approvePlan(id);
      else if (action === 'accept') workflow = orchestrator.accept(id);
      else if (action === 'rework') workflow = orchestrator.rework(id, req.body?.reason);
      else if (action === 'verification-continue') workflow = await orchestrator.continueAfterVerificationCap(id);
      else if (action === 'verification-rework')
        workflow = await orchestrator.reworkAfterVerificationCap(id, req.body?.reason);
      else if (action === 'verification-accept') workflow = await orchestrator.acceptCurrentDelivery(id);
      else throw new NotFoundError(`不支持的工作流动作：${action}`);
      broadcast('tasks', id);
      broadcast('sessions', id);
      if (action === 'accept' || action === 'verification-accept') broadcast('inbox');
      res.json({ workflow });
    })
  );

  // ------------------------------------------------------------ 任务协作 2.1：计划确认 / 计划编辑 / 验收 / 补充说明
  app.post(
    '/api/tasks/:id/plan/approve',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.approvePlan(id);
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ workflow });
    })
  );

  app.put(
    '/api/tasks/:id/plan',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.editPlan(id, req.body || {});
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ workflow });
    })
  );

  app.post(
    '/api/tasks/:id/plan/regenerate',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.regeneratePlan(id, req.body?.feedback);
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ workflow });
    })
  );

  app.get(
    '/api/tasks/:id/plan/revisions',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      res.json({ revisions: store.listPlanRevisions(req.params.id) });
    })
  );

  app.post(
    '/api/tasks/:id/accept',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.accept(id);
      broadcast('tasks', id);
      broadcast('sessions', id);
      broadcast('inbox');
      res.json({ workflow });
    })
  );

  // 强制收口（任务页「确认完成」）：无条件把任务置为已完成（不走验收门禁、不执行任何 git 操作）。
  app.post(
    '/api/tasks/:id/force-complete',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.forceComplete(id);
      broadcast('tasks', id);
      broadcast('sessions', id);
      broadcast('inbox');
      res.json({ workflow });
    })
  );

  // 成果事实包：代码当前位置、改动概况、最近验证结论、git 习惯与交付状态（只读）。
  app.get(
    '/api/tasks/:id/outcome',
    h(async (req: any, res: any) => {
      res.json({ outcome: await orchestrator.getOutcome(req.params.id) });
    })
  );

  // 按需 git 交付动作（commit / merge / push）：完成后返回最新交付状态与成果事实包；无法启动时返回 409。
  app.post(
    '/api/tasks/:id/deliver/:action',
    h(async (req: any, res: any) => {
      const id = req.params.id;
      const action = String(req.params.action || '');
      if (action !== 'commit' && action !== 'merge' && action !== 'push') {
        throw new BadRequestError(`不支持的交付动作：${action}`);
      }
      const row = store.getSessionRow(id);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const commitMessage =
        typeof body.commit_message === 'string'
          ? body.commit_message
          : typeof body.commitMessage === 'string'
            ? body.commitMessage
            : undefined;
      const result = await orchestrator.delivery.startAction(id, action, {
        confirmed: body.confirmed === true,
        commitMessage,
      });
      if (!result.started) {
        throw new ConflictError(result.reason || '交付动作无法启动');
      }
      await orchestrator.delivery.waitForIdle(id);
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ delivery: orchestrator.delivery.getDelivery(id), outcome: await orchestrator.getOutcome(id) });
    })
  );

  app.post(
    '/api/tasks/:id/rework',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.rework(id, req.body?.reason);
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ workflow });
    })
  );

  app.post(
    '/api/tasks/:id/instructions',
    h((req: any, res: any) => {
      const id = req.params.id;
      const workflow = orchestrator.addInstruction(id, req.body?.content);
      broadcast('tasks', id);
      broadcast('sessions', id);
      res.json({ workflow });
    })
  );

  // ------------------------------------------------------------ 任务工作区检查点（2.3 可恢复执行）
  app.post(
    '/api/tasks/:id/checkpoints',
    h(async (req: any, res: any) => {
      const workflow = await orchestrator.createCheckpoint(req.params.id, req.body || {});
      broadcast('tasks', req.params.id);
      broadcast('sessions', req.params.id);
      res.status(201).json({ workflow });
    })
  );

  app.post(
    '/api/tasks/:id/checkpoints/:checkpointId/rollback',
    h(async (req: any, res: any) => {
      const workflow = await orchestrator.rollbackCheckpoint(req.params.id, req.params.checkpointId);
      broadcast('tasks', req.params.id);
      broadcast('sessions', req.params.id);
      res.json({ workflow });
    })
  );

  app.get(
    '/api/tasks/:id/events',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const afterNum = Number(req.query.after ?? 0);
      const after = Number.isFinite(afterNum) && afterNum > 0 ? afterNum : 0;
      const events = listTaskEventsWithProjection(store, req.params.id, after);
      res.json({ taskId: req.params.id, events });
    })
  );

  // ------------------------------------------------------------ 4.0 Agent 结构化提问（ask_user）
  app.get(
    '/api/questions',
    h((req: any, res: any) => {
      const statusRaw = typeof req.query.status === 'string' ? req.query.status : '';
      if (statusRaw && !['pending', 'answered', 'cancelled'].includes(statusRaw)) {
        throw new BadRequestError('status 只能是 pending / answered / cancelled');
      }
      const taskId = typeof req.query.taskId === 'string' && req.query.taskId ? req.query.taskId : undefined;
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.trunc(limitRaw)) : 100;
      const questions = store.listQuestions({
        status: (statusRaw || undefined) as 'pending' | 'answered' | 'cancelled' | undefined,
        taskId,
        sessionId,
        limit,
      });
      res.json({ questions });
    })
  );

  app.post(
    '/api/questions/:id/answer',
    h(async (req: any, res: any) => {
      const question = await runner.answerQuestion(req.params.id, req.body || {});
      broadcast('sessions', question.sessionId);
      if (question.taskId) broadcast('tasks', question.taskId);
      res.json({ question });
    })
  );

  app.post(
    '/api/questions/:id/cancel',
    h(async (req: any, res: any) => {
      const question = await runner.cancelQuestion(req.params.id);
      broadcast('sessions', question.sessionId);
      if (question.taskId) broadcast('tasks', question.taskId);
      res.json({ question });
    })
  );

  // ------------------------------------------------------------ 4.0 改动页 Diff 行内批注
  app.get(
    '/api/tasks/:id/review-comments',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const statusRaw = typeof req.query.status === 'string' ? req.query.status : '';
      if (statusRaw && statusRaw !== 'open' && statusRaw !== 'sent') {
        throw new BadRequestError('status 只能是 open / sent');
      }
      const comments = store.listReviewComments(req.params.id, statusRaw || undefined);
      res.json({ comments });
    })
  );

  app.post(
    '/api/tasks/:id/review-comments',
    h((req: any, res: any) => {
      const row = store.getSessionRow(req.params.id);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const input = parseReviewCommentBody(req.body || {});
      const comment = {
        id: `rc-${randomUUID()}`,
        taskId: req.params.id,
        ...input,
        status: 'open' as const,
        createdAt: Date.now(),
        sentAt: null,
      };
      store.insertReviewComment(comment);
      broadcast('tasks', req.params.id);
      res.status(201).json({ comment });
    })
  );

  app.delete(
    '/api/tasks/:id/review-comments/:commentId',
    h((req: any, res: any) => {
      const comment = store.getReviewComment(req.params.commentId);
      if (!comment || comment.taskId !== req.params.id) throw new NotFoundError('批注不存在');
      if (comment.status !== 'open') throw new ConflictError('已发送给 Agent 的批注不能删除');
      if (!store.deleteReviewComment(req.params.id, req.params.commentId)) throw new NotFoundError('批注不存在');
      broadcast('tasks', req.params.id);
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/tasks/:id/review-comments/send',
    h((req: any, res: any) => {
      const raw = req.body?.ids;
      if (raw !== undefined && (!Array.isArray(raw) || raw.some((x: any) => typeof x !== 'string'))) {
        throw new BadRequestError('ids 必须是批注 id 字符串数组');
      }
      const result = orchestrator.addReviewComments(req.params.id, raw as string[] | undefined);
      broadcast('tasks', req.params.id);
      broadcast('sessions', req.params.id);
      res.json(result);
    })
  );

  // ------------------------------------------------------------ 统一收件箱 / 待批准动作 / 度量
  app.get('/api/inbox', (req: any, res: any) => {
    res.json(buildInbox(store));
  });

  app.get('/api/approvals', (req: any, res: any) => {
    const statusRaw = typeof req.query.status === 'string' ? req.query.status : '';
    const status =
      statusRaw === 'pending' || statusRaw === 'approved' || statusRaw === 'denied' || statusRaw === 'cancelled' || statusRaw === 'expired'
        ? (statusRaw as 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired')
        : undefined;
    const taskId = typeof req.query.taskId === 'string' && req.query.taskId ? req.query.taskId : undefined;
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
    res.json({ approvals: store.listApprovals({ status, taskId, sessionId, limit: 200 }) });
  });

  app.post(
    '/api/approvals/:id',
    h(async (req: any, res: any) => {
      const approval = await runner.decideApproval(req.params.id, req.body || {});
      broadcast('inbox');
      broadcast('approvals', approval.id);
      if (approval.taskId) broadcast('tasks', approval.taskId);
      broadcast('sessions', approval.sessionId);
      res.json({ approval });
    })
  );

  // 审批作用域授权：查看仍有效的授权，或提前撤销（只读审计记录仍保留在 approval_grants 中）。
  app.get('/api/approval-grants', (req: any, res: any) => {
    const includeInactive = req.query.all === '1' || req.query.includeInactive === '1';
    res.json({ grants: store.listApprovalGrants({ includeInactive }) });
  });

  app.delete(
    '/api/approval-grants/:id',
    h(async (req: any, res: any) => {
      const grant = store.revokeApprovalGrant(req.params.id, Date.now());
      if (!grant) throw new NotFoundError('授权不存在或已清理');
      broadcast('approvals', grant.id);
      res.json({ grant });
    })
  );

  app.get('/api/metrics', (req: any, res: any) => {
    res.json(computeProductMetrics(store));
  });

  // 产品度量建议：忽略（到期自动恢复）/ 立即恢复 / 转成看板任务。
  app.post(
    '/api/metrics/suggestions/:id/dismiss',
    h(async (req: any, res: any) => {
      const id = String(req.params.id || '');
      const days = normalizeDismissDays(req.body?.days);
      const now = Date.now();
      const current = computeProductMetrics(store, now);
      const suggestion = current.suggestions.find((s) => s.id === id);
      if (!suggestion) throw new NotFoundError('建议不存在、已被忽略或已失效，请刷新后重试');
      const dismissedUntil = now + days * 24 * 60 * 60 * 1000;
      store.dismissMetricSuggestion(id, suggestion.title, dismissedUntil, now);
      res.json({ id, dismissedUntil });
    })
  );

  app.delete(
    '/api/metrics/suggestions/:id/dismiss',
    h(async (req: any, res: any) => {
      store.restoreMetricSuggestion(String(req.params.id || ''));
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/metrics/suggestions/:id/task',
    h(async (req: any, res: any) => {
      const id = String(req.params.id || '');
      const now = Date.now();
      const current = computeProductMetrics(store, now);
      const suggestion = current.suggestions.find((s) => s.id === id);
      if (!suggestion) throw new NotFoundError('建议不存在、已被忽略或已失效，请刷新后重试');
      const bodyWorkspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId.trim() : '';
      const workspaceId = bodyWorkspaceId || pickMetricsWindowWorkspace(store, now);
      if (!workspaceId) {
        throw new BadRequestError('请先把建议关联到一个工作区（或先完成并验收几个任务）再转成看板任务');
      }
      const description = [
        `产品度量建议：${suggestion.title}`,
        '',
        suggestion.detail,
        '',
        `样本量：${suggestion.sampleSize}`,
        '',
        '验收标准：',
        '1. 针对上述情况给出并落实可验证的改动（代码或配置）；',
        '2. 相关构建与自动化测试通过，并在任务验收单里列出可复核的证据；',
        '3. 完成后重新查看「设置 → 产品度量」，确认对应建议不再出现或指标有改善。',
      ].join('\n');
      const result = await runner.createTask({
        title: `复杂度评审：${suggestion.title}`,
        description,
        workspaceId,
        autoFlow: true,
      });
      broadcast('tasks');
      broadcast('sessions');
      broadcast('worktrees');
      res.status(201).json({ task: result.task });
    })
  );

  app.delete(
    '/api/tasks/:id',
    h(async (req: any, res: any) => {
      const result = await runner.deleteSession(req.params.id);
      removeTaskEvidenceFiles(req.params.id);
      broadcast('tasks', req.params.id);
      broadcast('sessions', req.params.id);
      broadcast('worktrees');
      res.json(result);
    })
  );

  // ------------------------------------------------------------ Agent（只读总控 + 动态专家）
  // Agent 管理已删除：总控助手 builtin-assistant 为系统内置只读成员，不能创建/编辑/删除/重置；
  // 动态专家由主控在任务/会话中按需生成，只在 includeDynamic=1 时附带返回。
  app.get('/api/agents', (req: any, res: any) => {
    const includeDynamic = req.query?.includeDynamic === '1' || req.query?.includeDynamic === 'true';
    res.json({ agents: listAgents(store, { includeDynamic }) });
  });

  // ------------------------------------------------------------ 看板（只读总览）
  app.get('/api/boards', (req: any, res: any) => {
    res.json({ boards: listBoards(store) });
  });

  // ------------------------------------------------------------ MCP
  app.get('/api/mcp', (req: any, res: any) => {
    res.json({ servers: mcp.listServers() });
  });

  // 必须在 /api/mcp/:id 之前注册
  app.get('/api/mcp/import/opencode', (req: any, res: any) => {
    res.json(readOpencodeMcp(store));
  });

  app.post(
    '/api/mcp/import/opencode',
    h((req: any, res: any) => {
      const names = Array.isArray(req.body?.names)
        ? req.body.names.filter((n: any) => typeof n === 'string')
        : undefined;
      const rows = importOpencodeServers(store, names);
      const imported = rows.map((r) => mcp.getServer(store.getMcpRow(r.id) as any));
      broadcast('mcp');
      res.json({ imported });
    })
  );

  app.post(
    '/api/mcp',
    h(async (req: any, res: any) => {
      const row = buildMcpRow(store, req.body || {});
      store.insertMcp(row);
      if (row.enabled && row.autoStart) await mcp.start(row.id);
      const fresh = store.getMcpRow(row.id) as any;
      broadcast('mcp', row.id);
      res.status(201).json({ server: mcp.getServer(fresh) });
    })
  );

  app.put(
    '/api/mcp/:id',
    h(async (req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      const rt = mcp.getRuntime(existing.id);
      if (rt.status !== 'stopped') await mcp.stop(existing.id, true);
      const row = buildMcpRow(store, req.body || {}, existing);
      store.updateMcp(row);
      if (row.enabled && row.autoStart) await mcp.start(row.id);
      const fresh = store.getMcpRow(row.id) as any;
      broadcast('mcp', row.id);
      res.json({ server: mcp.getServer(fresh) });
    })
  );

  app.delete(
    '/api/mcp/:id',
    h((req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      mcp.remove(existing.id);
      store.deleteMcp(existing.id);
      detachMcpFromAgents(store, existing.id);
      broadcast('mcp', existing.id);
      broadcast('agents');
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/mcp/:id/start',
    h(async (req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      const server = await mcp.start(existing.id);
      broadcast('mcp', existing.id);
      res.json({ server });
    })
  );

  app.post(
    '/api/mcp/:id/stop',
    h(async (req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      await mcp.stop(existing.id, false);
      broadcast('mcp', existing.id);
      res.json({ server: mcp.getServer(store.getMcpRow(existing.id) as any) });
    })
  );

  app.post(
    '/api/mcp/:id/restart',
    h(async (req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      const server = await mcp.restart(existing.id);
      broadcast('mcp', existing.id);
      res.json({ server });
    })
  );

  app.get(
    '/api/mcp/:id/logs',
    h((req: any, res: any) => {
      const existing = store.getMcpRow(req.params.id);
      if (!existing) throw new NotFoundError('MCP 服务不存在');
      res.json({ logs: mcp.getLogs(existing.id), runtime: mcp.getRuntime(existing.id) });
    })
  );

  // ------------------------------------------------------------ 系统设置
  const settingsView = () => {
    const def = defaultWorktreeRoot(store.dataDir);
    const root = getWorktreeRoot(store);
    const execPolicy = loadExecPolicy(store);
    const cfgPath = opencodeConfigPath();
    const defaultWorkspace = ensureDefaultWorkspace(store);
    return {
      worktreeRoot: root,
      defaultWorktreeRoot: def,
      defaultWorkspaceId: defaultWorkspace.id,
      defaultWorkspaceName: defaultWorkspace.name,
      defaultWorkspacePath: defaultWorkspace.path,
      defaultWorkspaceAutoRoot: defaultWorkspaceRoot(store.dataDir),
      dataDir: store.dataDir,
      version,
      opencodeConfigPath: cfgPath,
      opencodeConfigAvailable: fs.existsSync(cfgPath),
      isDefaultWorktreeRoot:
        path.resolve(def).toLowerCase() === path.resolve(root).toLowerCase(),
      // 风险驱动默认：交互式新任务不再一律先审计划；显式设为 always 时仍要求先确认（设置界面会回显 always）。
      planApprovalDefault: store.getSetting('plan_approval_default') === 'always' ? 'always' : 'auto',
      maxIterations: resolveMaxIterations(store),
      execBackend: execPolicy.backend,
      execDockerImage: execPolicy.dockerImage,
      execEnvPassthrough: execPolicy.envPassthrough,
      autonomyPolicy: loadPolicy(store),
      policyCategories: POLICY_CATEGORIES,
      utilityModelConfigId: store.getSetting('utility_model_config_id') || '',
      utilityModelId: store.getSetting('utility_model_id') || '',
      utilityModelResolved: (() => {
        const u = resolveUtilityModel(store);
        return u ? { configId: u.configId, model: u.model, source: u.source } : null;
      })(),
      subagentModelConfigId: store.getSetting('subagent_model_config_id') || '',
      subagentModelId: store.getSetting('subagent_model_id') || '',
      subagentModelResolved: (() => {
        const s = resolveSubagentModel(store);
        return s ? { configId: s.configId, model: s.model, source: s.source } : null;
      })(),
    };
  };

  app.get('/api/settings', (req: any, res: any) => {
    res.json(settingsView());
  });

  app.put(
    '/api/settings',
    h((req: any, res: any) => {
      if (req.body && req.body.worktreeRoot !== undefined) {
        setWorktreeRoot(store, req.body.worktreeRoot);
        broadcast('settings', 'worktreeRoot');
      }
      if (req.body && req.body.defaultWorkspaceId !== undefined) {
        setDefaultWorkspace(store, req.body.defaultWorkspaceId);
        broadcast('workspaces');
        broadcast('settings', 'defaultWorkspaceId');
      }
      if (req.body && req.body.planApprovalDefault !== undefined) {
        if (req.body.planApprovalDefault !== 'always' && req.body.planApprovalDefault !== 'auto') {
          throw new BadRequestError('planApprovalDefault 只能是 always 或 auto');
        }
        store.setSetting('plan_approval_default', req.body.planApprovalDefault);
        broadcast('settings', 'planApprovalDefault');
      }
      if (req.body && req.body.maxIterations !== undefined) {
        const raw = req.body.maxIterations;
        const n = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_MAX_ITERATIONS || n > MAX_MAX_ITERATIONS) {
          throw new BadRequestError(`maxIterations 必须是 ${MIN_MAX_ITERATIONS}–${MAX_MAX_ITERATIONS} 之间的整数`);
        }
        store.setSetting('max_iterations', String(n));
        broadcast('settings', 'maxIterations');
      }
      if (req.body && req.body.execBackend !== undefined) {
        const backend = req.body.execBackend;
        if (backend !== 'local' && backend !== 'docker' && backend !== 'auto') {
          throw new BadRequestError('execBackend 只能是 local、docker 或 auto');
        }
        store.setSetting(EXEC_BACKEND_SETTING, backend);
        broadcast('settings', 'execBackend');
      }
      if (req.body && req.body.execDockerImage !== undefined) {
        const image = typeof req.body.execDockerImage === 'string' ? req.body.execDockerImage.trim() : '';
        if (!image || !isValidDockerImage(image)) {
          throw new BadRequestError('execDockerImage 不是合法的容器镜像名');
        }
        store.setSetting(EXEC_DOCKER_IMAGE_SETTING, image);
        broadcast('settings', 'execDockerImage');
      }
      if (req.body && req.body.execEnvPassthrough !== undefined) {
        const raw = req.body.execEnvPassthrough;
        if (!Array.isArray(raw)) throw new BadRequestError('execEnvPassthrough 必须是变量名数组');
        const parsed = parseEnvPassthrough(raw);
        if (parsed.rejected.length) {
          throw new BadRequestError(`敏感变量不允许透传给命令：${parsed.rejected.join('、')}`);
        }
        store.setSetting(EXEC_ENV_PASSTHROUGH_SETTING, JSON.stringify(parsed.names));
        broadcast('settings', 'execEnvPassthrough');
      }
      if (req.body && req.body.autonomyPolicy !== undefined) {
        savePolicy(store, req.body.autonomyPolicy);
        broadcast('settings', 'autonomyPolicy');
      }
      if (req.body && (req.body.utilityModelConfigId !== undefined || req.body.utilityModelId !== undefined)) {
        const cfgId = String(req.body.utilityModelConfigId ?? '').trim();
        const modelId = String(req.body.utilityModelId ?? '').trim();
        if (!cfgId || !modelId) {
          store.setSetting('utility_model_config_id', '');
          store.setSetting('utility_model_id', '');
        } else {
          const rec = store.getProviderRecord(cfgId);
          if (!rec) throw new BadRequestError('辅助模型配置不存在，请重新选择');
          if (!Array.isArray(rec.models) || !rec.models.some((m) => m && m.id === modelId)) {
            throw new BadRequestError('辅助模型不在所选配置的模型列表中，请重新选择');
          }
          store.setSetting('utility_model_config_id', cfgId);
          store.setSetting('utility_model_id', modelId);
        }
        broadcast('settings', 'utilityModel');
      }
      if (req.body && (req.body.subagentModelConfigId !== undefined || req.body.subagentModelId !== undefined)) {
        const cfgId = String(req.body.subagentModelConfigId ?? '').trim();
        const modelId = String(req.body.subagentModelId ?? '').trim();
        if (!cfgId || !modelId) {
          store.setSetting('subagent_model_config_id', '');
          store.setSetting('subagent_model_id', '');
        } else {
          const rec = store.getProviderRecord(cfgId);
          if (!rec) throw new BadRequestError('子代理模型配置不存在，请重新选择');
          if (!Array.isArray(rec.models) || !rec.models.some((m) => m && m.id === modelId)) {
            throw new BadRequestError('子代理模型不在所选配置的模型列表中，请重新选择');
          }
          store.setSetting('subagent_model_config_id', cfgId);
          store.setSetting('subagent_model_id', modelId);
        }
        broadcast('settings', 'subagentModel');
      }
      res.json(settingsView());
    })
  );

  // ------------------------------------------------------------ 联网搜索（WebSearch：配置、测试）
  // 配置与密钥都不进 /api/settings 大对象；密钥只经 WebSearchService 加密存储，视图只给掩码。
  const webSearchService = () => runner.webSearchService;
  app.get(
    '/api/web-search/config',
    h((req: any, res: any) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(webSearchService().getConfig());
    })
  );
  app.put(
    '/api/web-search/config',
    h((req: any, res: any) => {
      try {
        const view = webSearchService().updateConfig(req.body);
        broadcast('settings', 'webSearch');
        res.setHeader('Cache-Control', 'no-store');
        res.json(view);
      } catch (err) {
        if (err instanceof WebSearchError) throw new BadRequestError(err.message);
        throw err;
      }
    })
  );
  app.post(
    '/api/web-search/test',
    h(async (req: any, res: any) => {
      const result = await webSearchService().testConnection(req.body);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    })
  );

  // ------------------------------------------------------------ 联网搜索缓存（引擎健康 / 列表 / 详情 / 复验 / 手动失效 / 删除）
  // 全部 no-store：缓存命中时间、复验状态随每次搜索与复验变化，不走只读热路径缓存。
  const SEARCH_CACHE_ENTRY_STATUSES = ['valid', 'stale', 'manual_invalid'];
  const SEARCH_CACHE_MANUAL_STATUSES = ['valid', 'manual_invalid'];
  const searchCacheDetailOrThrow = (id: string): SearchCacheDetailResponse => {
    const detail = loadSearchCacheDetail(store, id);
    if (!detail) throw new NotFoundError('搜索缓存条目不存在');
    return detail;
  };

  app.get(
    '/api/web-search/engines',
    h((req: any, res: any) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ engines: webSearchService().engineHealth(), generatedAt: Date.now() });
    })
  );

  app.get(
    '/api/search-cache',
    h((req: any, res: any) => {
      const query = typeof req.query?.query === 'string' ? req.query.query : '';
      const status = typeof req.query?.status === 'string' ? req.query.status.trim() : '';
      if (status && !SEARCH_CACHE_ENTRY_STATUSES.includes(status)) {
        throw new BadRequestError(`status 只能是 ${SEARCH_CACHE_ENTRY_STATUSES.join(' / ')}`);
      }
      const rawLimit = Number(req.query?.limit);
      const rawOffset = Number(req.query?.offset);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50;
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
      const body: SearchCacheListResponse = {
        total: store.countSearchCacheEntries({ query, status }),
        entries: store.listSearchCacheEntries({ query, status, limit, offset }),
      };
      res.setHeader('Cache-Control', 'no-store');
      res.json(body);
    })
  );

  app.get(
    '/api/search-cache/:id',
    h((req: any, res: any) => {
      const detail = searchCacheDetailOrThrow(req.params.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  app.post(
    '/api/search-cache/:id/revalidate',
    h(async (req: any, res: any) => {
      // 复核走安全抓取，必须沿用联网搜索配置里的出站代理（代理环境下直连必然失败）。
      const proxyUrl = webSearchService().getConfig().proxyUrl;
      const detail = await revalidateSearchCacheEntry(store, req.params.id, proxyUrl ? { proxyUrl } : {});
      if (!detail) throw new NotFoundError('搜索缓存条目不存在');
      broadcast('searchCache', detail.entry.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  app.post(
    '/api/search-cache/:id/status',
    h((req: any, res: any) => {
      const status = String(req.body?.status ?? '').trim();
      if (!SEARCH_CACHE_MANUAL_STATUSES.includes(status)) {
        throw new BadRequestError(`status 只能是 ${SEARCH_CACHE_MANUAL_STATUSES.join(' / ')}`);
      }
      if (!store.getSearchCacheEntry(req.params.id)) throw new NotFoundError('搜索缓存条目不存在');
      store.setSearchCacheEntryStatus(req.params.id, status as 'valid' | 'manual_invalid');
      broadcast('searchCache', req.params.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(searchCacheDetailOrThrow(req.params.id));
    })
  );

  app.post(
    '/api/search-cache/items/:itemId/status',
    h((req: any, res: any) => {
      const status = String(req.body?.status ?? '').trim();
      if (!SEARCH_CACHE_MANUAL_STATUSES.includes(status)) {
        throw new BadRequestError(`status 只能是 ${SEARCH_CACHE_MANUAL_STATUSES.join(' / ')}`);
      }
      const item = store.getSearchCacheItem(req.params.itemId);
      if (!item) throw new NotFoundError('搜索缓存结果项不存在');
      if (!store.setSearchCacheItemStatus(item.id, status as 'valid' | 'manual_invalid')) {
        throw new NotFoundError('搜索缓存结果项不存在');
      }
      broadcast('searchCache', item.entryId);
      res.setHeader('Cache-Control', 'no-store');
      res.json(searchCacheDetailOrThrow(item.entryId));
    })
  );

  app.delete(
    '/api/search-cache/:id',
    h((req: any, res: any) => {
      const deleted = store.deleteSearchCacheEntry(req.params.id);
      if (deleted) broadcast('searchCache', req.params.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ deleted });
    })
  );

  // ------------------------------------------------------------ 安全状态与命令执行审计
  app.get(
    '/api/security/status',
    h(async (req: any, res: any) => {
      const policy = loadExecPolicy(store);
      const exec = await getExecBackendStatus(policy);
      res.json({
        exec,
        secrets: store.getSecretStatus(),
        audit: { count: store.countExecAudit(), recent: store.listExecAudit(20) },
      });
    })
  );

  app.get(
    '/api/security/audit',
    h((req: any, res: any) => {
      const raw = Number(req.query?.limit);
      const limit = Number.isFinite(raw) && raw > 0 ? Math.min(200, Math.max(1, Math.trunc(raw))) : 20;
      res.json({ count: store.countExecAudit(), records: store.listExecAudit(limit) });
    })
  );

  // ------------------------------------------------------------ 2.4 分享验收单
  // 验收单 GET 会探测工作区 Git 状态、diff 统计、运行与事件流；同一写版本内（5s TTL）复用结果。
  // 证据采集、手动分享等主动刷新路径传 fresh 重新计算并回填缓存；任何写库/广播都会改变版本或纪元。
  const acceptanceReportCache = new Map<
    string,
    { version: number; epoch: number; at: number; report: Awaited<ReturnType<typeof buildAcceptanceReport>> }
  >();
  const acceptanceReportFor = async (
    taskId: string,
    opts: { fresh?: boolean } = {}
  ): Promise<Awaited<ReturnType<typeof buildAcceptanceReport>>> => {
    const hit = acceptanceReportCache.get(taskId);
    if (
      !opts.fresh &&
      hit &&
      hit.version === store.readVersion &&
      hit.epoch === readCacheEpoch &&
      Date.now() - hit.at < READ_CACHE_TTL_MS
    ) {
      return hit.report;
    }
    const report = await buildAcceptanceReport(store, orchestrator, taskId);
    if (acceptanceReportCache.size >= 64) {
      const oldest = acceptanceReportCache.keys().next().value;
      if (oldest !== undefined) acceptanceReportCache.delete(oldest);
    }
    acceptanceReportCache.delete(taskId);
    acceptanceReportCache.set(taskId, { version: store.readVersion, epoch: readCacheEpoch, at: Date.now(), report });
    return report;
  };
  // 2.6 浏览器验收证据：本机只读截图接口（仅返回落库证据自己的 PNG），不暴露数据目录。
  app.get(
    '/api/evidence/:id/screenshot',
    h((req: any, res: any) => {
      const evidence = store.getBrowserEvidence(req.params.id);
      const buf = readEvidenceScreenshot(store.dataDir, evidence);
      if (!buf) {
        res.status(404).type('text/plain; charset=utf-8').send('证据截图不存在');
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.end(buf);
    })
  );

  // 人工从验收单弹窗采集页面证据：打开真实页面，记录截图、控制台错误与失败请求。
  app.post(
    '/api/tasks/:id/acceptance-report/evidence',
    h(async (req: any, res: any) => {
      const taskId = req.params.id;
      const row = store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const body = req.body || {};
      if (body.stepId !== undefined && body.stepId !== null && typeof body.stepId !== 'string') {
        throw new BadRequestError('stepId 必须是字符串');
      }
      let stepId = typeof body.stepId === 'string' && body.stepId.trim() ? body.stepId.trim() : null;
      if (stepId) {
        const wf = orchestrator.getWorkflow(taskId);
        if (!(wf.steps || []).some((s: any) => s.id === stepId)) throw new BadRequestError('指定步骤不属于当前任务');
      } else {
        stepId = null;
      }
      const captured = await captureBrowserEvidence(store, store.dataDir, {
        taskId,
        url: body.url,
        stepId,
        waitMs: typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? body.waitMs : undefined,
        fullPage: body.fullPage === true,
        timeoutMs: typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined,
      });
      broadcast('tasks', taskId);
      const report = await acceptanceReportFor(taskId, { fresh: true });
      const evidence = report.browserEvidence.find((e) => e.id === captured.id) ?? report.browserEvidence[report.browserEvidence.length - 1];
      res.status(201).json({ evidence, report });
    })
  );

  app.get(
    '/api/tasks/:id/acceptance-report',
    h(async (req: any, res: any) => {
      res.json(await acceptanceReportFor(req.params.id));
    })
  );

  app.post(
    '/api/tasks/:id/acceptance-report/share',
    h(async (req: any, res: any) => {
      const report = await acceptanceReportFor(req.params.id, { fresh: true });
      const supplied = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl.trim().replace(/\/+$/, '') : '';
      const baseUrl = supplied || `${req.protocol}://${req.get('host')}`;
      const share = createAcceptanceReportShare(store, report, baseUrl);
      res.json({ share, report });
    })
  );

  // 公开只读验收单：只包含已汇总的报告 HTML，不暴露任何 API 或数据目录。
  app.get('/share/report/:token', (req: any, res: any) => {
    const share = store.getAcceptanceReportByToken(req.params.token);
    if (!share) {
      res.status(404).type('text/plain; charset=utf-8').send('验收单不存在或已被删除');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/html; charset=utf-8').send(share.html);
  });

  // ------------------------------------------------------------ 2.4 自迭代中心
  app.get(
    '/api/self-iteration',
    h(async (req: any, res: any) => {
      res.json(await collectSelfIterationStatus(store, { version }));
    })
  );

  app.put(
    '/api/self-iteration/settings',
    h(async (req: any, res: any) => {
      updateSelfIterationSettings(store, req.body || {});
      broadcast('self-iteration');
      broadcast('settings', 'selfIteration');
      res.json(await collectSelfIterationStatus(store, { version }));
    })
  );

  app.post(
    '/api/self-iteration/suggestions/:id/task',
    h(async (req: any, res: any) => {
      const result = await createTaskFromSuggestion(store, runner, req.params.id, { version });
      broadcast('tasks');
      broadcast('sessions');
      broadcast('worktrees');
      res.status(201).json(result);
    })
  );

  // ------------------------------------------------------------ 2.5 AI 自我迭代（Evolution）
  // 个人习惯档案（手工 + 从真实反馈推导的候选）与基于任务数据的指标/趋势/洞察。
  const evolutionChanged = (): void => {
    broadcast('evolution');
    broadcast('self-iteration');
    broadcast('settings');
  };

  app.get(
    '/api/evolution/overview',
    h(async (req: any, res: any) => {
      res.json(buildEvolutionOverview(store));
    })
  );

  app.get(
    '/api/evolution/preferences',
    h(async (req: any, res: any) => {
      const overview = buildEvolutionOverview(store);
      res.json({ preferences: overview.preferences });
    })
  );

  app.post(
    '/api/evolution/preferences',
    h(async (req: any, res: any) => {
      const pref = createEvolutionPreference(store, req.body || {});
      evolutionChanged();
      res.status(201).json(pref);
    })
  );

  app.patch(
    '/api/evolution/preferences/:id',
    h(async (req: any, res: any) => {
      const pref = updateEvolutionPreference(store, req.params.id, req.body || {});
      evolutionChanged();
      res.json(pref);
    })
  );

  app.delete(
    '/api/evolution/preferences/:id',
    h(async (req: any, res: any) => {
      const result = deleteEvolutionPreference(store, req.params.id);
      evolutionChanged();
      res.json(result);
    })
  );

  app.post(
    '/api/evolution/preferences/:id/accept',
    h(async (req: any, res: any) => {
      const pref = acceptEvolutionPreference(store, req.params.id);
      evolutionChanged();
      res.json(pref);
    })
  );

  app.post(
    '/api/evolution/preferences/:id/dismiss',
    h(async (req: any, res: any) => {
      const pref = dismissEvolutionPreference(store, req.params.id);
      evolutionChanged();
      res.json(pref);
    })
  );

  app.post(
    '/api/evolution/preferences/:id/ignore',
    h(async (req: any, res: any) => {
      const pref = dismissEvolutionPreference(store, req.params.id);
      evolutionChanged();
      res.json(pref);
    })
  );

  app.post(
    '/api/evolution/learn',
    h(async (req: any, res: any) => {
      const now = Date.now();
      const learned = learnEvolutionPreferences(store, { now, force: true });
      if (learned.created.length > 0) evolutionChanged();
      res.json({ ...learned, overview: buildEvolutionOverview(store, { now, skipAutoLearn: true }) });
    })
  );

  app.put(
    '/api/evolution/settings',
    h(async (req: any, res: any) => {
      const body = req.body || {};
      const keys = Object.keys(body);
      if (keys.some((k) => k !== 'autoLearn')) throw new BadRequestError('仅支持设置 autoLearn');
      if (typeof body.autoLearn !== 'boolean') throw new BadRequestError('autoLearn 必须是布尔值');
      const overview = setAutoLearn(store, body.autoLearn);
      evolutionChanged();
      res.json(overview);
    })
  );

  // ------------------------------------------------------------ 代码图谱 / 本地增量代码索引
  // 约定：所有响应直接返回对应资源对象（CodeGraphStatus / CodeGraphData / CodeSearchResult），不额外包一层。
  const codeWorkspace = async (raw: any): Promise<{ id: string; name: string; root: string }> => {
    const q = String(raw ?? '').trim();
    if (q) {
      // 快速路径：直接按 id 取工作区行。listWorkspaces 会为每个工作区起 git 子进程探测状态，
      // 而这里只需要 id/name/path；原先每个 code-index 请求都为一个 git 探测多花 100ms 以上。
      const row = store.getWorkspaceRow(q);
      if (row) return { id: row.id, name: row.name, root: row.path };
      const rows = store.listWorkspaceRows();
      const byPath = rows.find((w) => path.resolve(w.path).toLowerCase() === path.resolve(q).toLowerCase());
      if (byPath) return { id: byPath.id, name: byPath.name, root: byPath.path };
      // 兼容直接传本机绝对目录（必须存在且为目录；不会创建或索引不存在的路径）。
      if (path.isAbsolute(q)) {
        try {
          if (fs.statSync(q).isDirectory()) return { id: q, name: path.basename(q) || q, root: fs.realpathSync.native(q) };
        } catch {
          /* fallthrough to NotFound */
        }
      }
      // 保持原有副作用：未命中时也确保默认工作区已就绪（旧实现对任何请求都会先调 ensureDefaultWorkspace）。
      try {
        ensureDefaultWorkspace(store);
      } catch {
        /* 默认工作区不可用时不影响本次 NotFound */
      }
      throw new NotFoundError('工作区不存在');
    }
    const all = await listWorkspaces(store);
    if (!all.length) throw new NotFoundError('尚未配置工作区');
    const def = all.find((w) => w.isDefault) || all[0];
    return { id: def.id, name: def.name, root: def.path };
  };
  const codeInfo = (ws: { id: string; name: string }) => ({ workspaceId: ws.id, workspaceName: ws.name });
  const codeErr = (e: any): Error => (e instanceof HttpError ? e : new BadRequestError(e?.message || String(e)));
  const optNum = (v: any): number | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const codeSvc = runner.codeIndexService;

  app.get(
    '/api/code-index',
    h(async (req: any, res: any) => {
      const ws = await codeWorkspace(req.query.workspaceId);
      res.json(codeSvc.status(ws.root, codeInfo(ws)));
    })
  );

  app.get(
    '/api/code-index/graph',
    h(async (req: any, res: any) => {
      const ws = await codeWorkspace(req.query.workspaceId);
      try {
        const limit = optNum(req.query.limit);
        const depth = optNum(req.query.depth);
        res.json(
          await runner.codeIndexQuery.graph(ws.root, {
            ...codeInfo(ws),
            limit: limit === undefined ? undefined : Math.max(10, Math.min(200, Math.trunc(limit))),
            depth: depth === undefined ? undefined : Math.max(0, Math.min(2, Math.trunc(depth))),
            focus: typeof req.query.focus === 'string' && req.query.focus.trim() ? req.query.focus.trim() : undefined,
          })
        );
      } catch (e: any) {
        throw codeErr(e);
      }
    })
  );

  app.get(
    '/api/code-index/search',
    h(async (req: any, res: any) => {
      const ws = await codeWorkspace(req.query.workspaceId);
      try {
        const q = String(req.query.q ?? '').trim();
        if (!q) throw new Error('缺少查询参数 q');
        const modeRaw = String(req.query.mode ?? 'auto').trim();
        if (!['auto', 'symbol', 'text', 'regex'].includes(modeRaw)) throw new Error(`不支持的搜索模式：${modeRaw}`);
        const limit = optNum(req.query.limit);
        res.json(
          await runner.codeIndexQuery.search(ws.root, q, {
            ...codeInfo(ws),
            mode: modeRaw as any,
            file: typeof req.query.file === 'string' ? req.query.file : undefined,
            limit: limit === undefined ? undefined : Math.max(1, Math.min(50, Math.trunc(limit))),
            record: false,
          })
        );
      } catch (e: any) {
        throw codeErr(e);
      }
    })
  );

  app.post(
    '/api/code-index/rebuild',
    h(async (req: any, res: any) => {
      const body = req.body || {};
      const ws = await codeWorkspace(body.workspaceId);
      try {
        // 编译环境在后台 worker 中重建，接口立即返回 syncing=true；完成后通过 SSE 通知页面刷新。
        const status = await codeSvc.startBackgroundRebuild(ws.root, codeInfo(ws), () => broadcast('code-index', ws.id));
        res.json(status);
      } catch (e: any) {
        throw codeErr(e);
      }
    })
  );

  app.post(
    '/api/code-index/sync',
    h(async (req: any, res: any) => {
      const body = req.body || {};
      const ws = await codeWorkspace(body.workspaceId);
      try {
        const status = await codeSvc.startBackgroundSync(ws.root, codeInfo(ws), {
          force: body.force !== false,
          onDone: () => broadcast('code-index', ws.id),
        });
        res.json(status);
      } catch (e: any) {
        throw codeErr(e);
      }
    })
  );

  app.post(
    '/api/code-index/config',
    h(async (req: any, res: any) => {
      const body = req.body || {};
      const ws = await codeWorkspace(body.workspaceId);
      const patch: { enabled?: boolean; indexDir?: string } = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw new BadRequestError('enabled 必须是布尔值');
        patch.enabled = body.enabled;
      }
      if (body.indexDir !== undefined) {
        if (typeof body.indexDir !== 'string') throw new BadRequestError('indexDir 必须是字符串');
        patch.indexDir = body.indexDir;
      }
      try {
        await codeSvc.updateSettings(patch);
        broadcast('code-index', ws.id);
        broadcast('settings', 'codeGraph');
        res.json(codeSvc.status(ws.root, codeInfo(ws)));
      } catch (e: any) {
        throw codeErr(e);
      }
    })
  );

  // ------------------------------------------------------------ 5.0 定时任务 / 自动化
  app.get('/api/schedules', (req: any, res: any) => {
    res.json({ schedules: scheduleSvc.listSchedules(), meta: scheduleSvc.meta() });
  });

  app.get('/api/schedules/runs', (req: any, res: any) => {
    const limitRaw = optNum(req.query.limit);
    const limit = limitRaw === undefined ? 50 : Math.max(1, Math.min(200, Math.trunc(limitRaw)));
    res.json({ runs: scheduleSvc.listRuns(undefined, limit) });
  });

  app.post(
    '/api/schedules',
    h(async (req: any, res: any) => {
      const schedule = await scheduleSvc.createSchedule(req.body || {});
      res.status(201).json({ schedule });
    })
  );

  app.get('/api/schedules/:id', (req: any, res: any) => {
    res.json({ schedule: scheduleSvc.getSchedule(req.params.id) });
  });

  app.patch(
    '/api/schedules/:id',
    h(async (req: any, res: any) => {
      const schedule = await scheduleSvc.updateSchedule(req.params.id, req.body || {});
      res.json({ schedule });
    })
  );

  app.delete(
    '/api/schedules/:id',
    h(async (req: any, res: any) => {
      scheduleSvc.removeSchedule(req.params.id);
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/schedules/:id/pause',
    h(async (req: any, res: any) => {
      const schedule = scheduleSvc.pauseSchedule(req.params.id);
      res.json({ schedule });
    })
  );

  app.post(
    '/api/schedules/:id/resume',
    h(async (req: any, res: any) => {
      const schedule = await scheduleSvc.resumeSchedule(req.params.id);
      res.json({ schedule });
    })
  );

  app.post(
    '/api/schedules/:id/run',
    h(async (req: any, res: any) => {
      const run = await scheduleSvc.runNow(req.params.id);
      res.json({ ok: run.status === 'started', run, error: run.error || undefined });
    })
  );

  app.get('/api/schedules/:id/runs', (req: any, res: any) => {
    const limitRaw = optNum(req.query.limit);
    const limit = limitRaw === undefined ? 50 : Math.max(1, Math.min(200, Math.trunc(limitRaw)));
    res.json({ runs: scheduleSvc.listRuns(req.params.id, limit) });
  });

  // ------------------------------------------------------------ 交付回执（Delivery Receipt）
  // 机器可核验的交付证据：POST 生成（同步执行验证检查）→ GET 最新 / 详情 → verify 重算哈希 → export 下载。
  app.post(
    '/api/tasks/:id/receipt',
    h(async (req: any, res: any) => {
      const taskId = req.params.id;
      const row = store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      if (!row.cwd) throw new BadRequestError('任务没有可用的工作区目录，无法生成交付回执');
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let commands: unknown;
      if (body.commands !== undefined) {
        try {
          commands = normalizeReceiptCommands(body.commands, { strict: true });
        } catch (e) {
          throw new BadRequestError(e instanceof Error ? e.message : 'commands 格式不正确');
        }
      }
      if (body.clean !== undefined && typeof body.clean !== 'boolean') {
        throw new BadRequestError('clean 必须是布尔值');
      }
      let timeoutMs: number | undefined;
      if (body.timeoutMs !== undefined) {
        const n = Number(body.timeoutMs);
        if (!Number.isFinite(n) || n <= 0) throw new BadRequestError('timeoutMs 必须是正数（毫秒）');
        timeoutMs = n;
      }
      const receipt = await generateDeliveryReceipt(
        { store },
        {
          taskId,
          sessionId: row.id,
          workspaceId: row.workspaceId ?? null,
          cwd: row.cwd,
          commands,
          clean: body.clean,
          timeoutMs,
        }
      );
      try {
        broadcast('receipt', taskId);
        broadcast('tasks', taskId);
      } catch {
        /* ignore */
      }
      res.status(201).json(receipt);
    })
  );

  app.get(
    '/api/tasks/:id/receipt',
    h(async (req: any, res: any) => {
      const taskId = req.params.id;
      const row = store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
      const receipt = store.getLatestDeliveryReceiptByTask(taskId);
      if (!receipt) throw new NotFoundError('该任务还没有交付回执');
      res.json(receipt);
    })
  );

  app.get(
    '/api/receipts/settings',
    h(async (req: any, res: any) => {
      res.json(getReceiptSettingsView({ store }));
    })
  );

  app.put(
    '/api/receipts/settings',
    h(async (req: any, res: any) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      try {
        const view = saveReceiptSettings({ store }, body);
        try {
          broadcast('receipt', 'settings');
        } catch {
          /* ignore */
        }
        res.json(view);
      } catch (e) {
        throw new BadRequestError(e instanceof Error ? e.message : '回执设置不正确');
      }
    })
  );

  app.get(
    '/api/receipts/:id',
    h(async (req: any, res: any) => {
      const receipt = store.getDeliveryReceipt(req.params.id);
      if (!receipt) throw new NotFoundError('回执不存在');
      res.json(receipt);
    })
  );

  app.post(
    '/api/receipts/:id/verify',
    h(async (req: any, res: any) => {
      const receipt = store.getDeliveryReceipt(req.params.id);
      if (!receipt) throw new NotFoundError('回执不存在');
      res.json(verifyDeliveryReceipt(receipt));
    })
  );

  app.get(
    '/api/receipts/:id/export',
    h(async (req: any, res: any) => {
      const format = String(req.query?.format ?? 'json').trim().toLowerCase();
      if (format !== 'json' && format !== 'junit') {
        throw new BadRequestError('format 仅支持 json 或 junit');
      }
      const receipt = store.getDeliveryReceipt(req.params.id);
      if (!receipt) throw new NotFoundError('回执不存在');
      const base = `receipt-${receipt.taskId || 'task'}-${receipt.id}`.replace(/[^a-zA-Z0-9._-]/g, '_');
      if (format === 'json') {
        res.setHeader('Content-Disposition', `attachment; filename="${base}.json"`);
        res.type('application/json; charset=utf-8');
        res.send(receiptToJson(receipt));
      } else {
        res.setHeader('Content-Disposition', `attachment; filename="${base}.junit.xml"`);
        res.type('application/xml; charset=utf-8');
        res.send(receiptToJunit(receipt));
      }
    })
  );

  // ------------------------------------------------------------ Trace 与可靠性（v1）
  // ------------------------------------------------------------ OTLP 可观测性导出（阶段七）
  // 只读导出 / 单次推送；配置来自 OTEL_* 环境变量，status 绝不暴露请求头值、路径或完整 URL。
  app.get(
    '/api/otel/status',
    h((req: any, res: any) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(getOtelExporterStatus());
    })
  );

  // 更具体的 /otlp 路由放在 /api/traces/:taskId 之前（Express 本身也不会把多段路径匹配到单段参数）。
  app.get(
    '/api/traces/:taskId/otlp',
    h((req: any, res: any) => {
      const trace = buildTaskTrace(store, req.params.taskId);
      const doc = buildOtlpTrace(trace, { version });
      const safe = String(req.params.taskId ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Disposition', `attachment; filename="starup-otlp-${safe}.json"`);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(JSON.stringify(doc));
    })
  );

  app.post(
    '/api/traces/:taskId/otlp',
    h(async (req: any, res: any) => {
      const trace = buildTaskTrace(store, req.params.taskId);
      const result = await pushOtlpTrace(trace, { version });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    })
  );

  app.get(
    '/api/traces/:taskId',
    h((req: any, res: any) => {
      res.json(buildTaskTrace(store, req.params.taskId));
    })
  );

  app.get(
    '/api/reliability/overview',
    h((req: any, res: any) => {
      // 非法/缺省值由 buildReliabilityOverview 统一归一：NaN→50，越界钳制到 1..200。
      const raw = req.query.limit;
      // 缺省 / 空串 → undefined（默认 50）；非数字 → NaN（默认 50）；数字越界 → 钳制到 1..200。
      const rawLimit = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : undefined;
      res.json(buildReliabilityOverview(store, { limit: rawLimit }));
    })
  );

  // ------------------------------------------------------------ 静态前端 / SPA 回退
  if (!opts.apiOnly) {
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res: any, filePath: string) => {
          if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        },
      })
    );
    app.get(/^(?!\/api(?:\/|$)).*/, (req: any, res: any, next: any) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const indexHtml = path.join(distDir, 'index.html');
      if (!fs.existsSync(indexHtml)) {
        res
          .status(503)
          .type('text/plain; charset=utf-8')
          .send('前端尚未构建：请先在项目根目录运行 npm run web:build，然后刷新页面。');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml);
    });
  }

  // runtime 进程化控制接口：必须在 /api 404 兜底之前注册，否则会被兜底拦截。
  // 自动开始冻结（更新时机策略）缺省落到 runner：未启用 runtime 控制面时也提供 /api/runtime/autostart，
  // 但 /api/runtime/status 与 /api/runtime/drain 保持不暴露（仍走 /api 404 兜底）。
  const setAutoStartFrozen =
    opts.runtime?.setAutoStartFrozen ?? ((frozen: boolean) => runner.setAutoStartFrozen(frozen));
  if (opts.runtime) {
    registerRuntimeRoutes(app, {
      ...opts.runtime,
      version: opts.runtime.version || version,
      setAutoStartFrozen,
      isAutoStartFrozen: opts.runtime.isAutoStartFrozen ?? (() => runner.isAutoStartFrozen()),
      listPendingAutoStart: opts.runtime.listPendingAutoStart ?? (() => runner.listPendingAutoStart()),
    });
  } else {
    registerAutoStartRoute(app, setAutoStartFrozen);
  }

  // API 404 与统一错误处理
  app.use('/api', (req: any, res: any) => {
    res.status(404).json({ error: `接口不存在：${req.method} ${req.originalUrl}` });
  });

  app.use((err: any, req: any, res: any, next: any) => {
    if (res.headersSent) {
      if (typeof next === 'function') next(err);
      return;
    }
    let status = 500;
    let message = '服务器内部错误';
    if (err instanceof HttpError) {
      status = err.status;
      message = err.message;
    } else if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
      status = err.status;
      if (err.type === 'entity.parse.failed') message = '请求体不是合法的 JSON';
      else if (err.type === 'entity.too.large') message = '请求体过大';
      else message = err.message || '请求无效';
    } else if (err && err.message) {
      message = `服务器内部错误：${err.message}`;
      console.error('[web] 未处理异常:', err);
    }
    try {
      res.status(status).json({ error: message });
    } catch {
      /* ignore */
    }
  });

  return { app, broadcast, closeSse };
}
