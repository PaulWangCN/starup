/**
 * StarUp 2.4 自迭代中心后端：把「用 StarUp 开发 StarUp」需要的必要条件显式化。
 * 本模块不直接改自己的源码：只做源码绑定、就绪检查、确定性建议与路线图；
 * 真正的修改通过普通开发任务（计划确认、验证、验收、检查点、Git）完成，保留人工验收与回滚。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execGit, getGitInfo } from './git';
import { WebStore } from './store';
import { computeProductMetrics } from './metrics';
import { UsageService } from './usage';
import { getDefaultState } from './providers';
import {
  BadRequestError,
  NotFoundError,
  PreflightStatus,
  SelfIterationCheck,
  SelfIterationSettings,
  SelfIterationStatus,
  SelfIterationSuggestion,
} from './types';

const SETTING_SOURCE = 'self_iteration.source_workspace_id';
const SETTING_AUTO = 'self_iteration.auto_suggest';

export function runtimeRootDir(): string {
  return path.resolve(__dirname, '../..');
}

export function getSelfIterationSettings(store: WebStore): SelfIterationSettings {
  const raw = store.getSetting(SETTING_SOURCE);
  const auto = store.getSetting(SETTING_AUTO);
  return {
    sourceWorkspaceId: raw && raw.trim() ? raw.trim() : null,
    autoSuggest: auto === null || auto === undefined || auto === '' ? true : auto !== 'false' && auto !== '0',
  };
}

export function updateSelfIterationSettings(store: WebStore, patch: Record<string, any>): SelfIterationSettings {
  if (patch?.sourceWorkspaceId !== undefined) {
    if (patch.sourceWorkspaceId === null || patch.sourceWorkspaceId === '') {
      store.setSetting(SETTING_SOURCE, '');
    } else {
      const id = String(patch.sourceWorkspaceId).trim();
      if (!store.getWorkspaceRow(id)) throw new BadRequestError('要绑定的源码工作区不存在');
      store.setSetting(SETTING_SOURCE, id);
    }
  }
  if (patch?.autoSuggest !== undefined) {
    if (typeof patch.autoSuggest !== 'boolean') throw new BadRequestError('autoSuggest 必须是布尔值');
    store.setSetting(SETTING_AUTO, patch.autoSuggest ? 'true' : 'false');
  }
  return getSelfIterationSettings(store);
}

function readPkg(dir: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function countDirty(dir: string): Promise<number | null> {
  try {
    const r = await execGit(dir, ['status', '--porcelain'], { timeoutMs: 8000, allowFailure: true });
    if (r.code !== 0) return null;
    return r.stdout.split(/\r?\n/).filter((l) => l.trim()).length;
  } catch {
    return null;
  }
}

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** 自迭代路线图：明确哪些能力已经具备、哪些仍是必要缺口。 */
function buildLoop(input: {
  sourceOk: boolean;
  sourceSame: boolean;
  dirtyFiles: number | null;
  modelReady: boolean;
  memoryEnabled: number;
  hasTestScript: boolean;
  gitReady: boolean;
  delivered: number;
  meta: string;
}): SelfIterationStatus['loop'] {
  const { sourceOk, sourceSame, dirtyFiles, modelReady, memoryEnabled, hasTestScript, gitReady, delivered } = input;
  return [
    {
      key: 'source_identity',
      title: '知道自己在改哪份源码',
      detail: sourceOk
        ? sourceSame
          ? '源码工作区绑定到当前运行实例所在的 StarUp 仓库；任务能改代码，构建后新版本可再次被检验。'
          : '源码工作区是另一份 StarUp 仓库，可演进它，但不会自动替换当前运行实例；需要通过 Git 合并/发布并在新实例验证。'
        : '尚缺：绑定 StarUp 源码工作区并识别 package.json / Git 版本，否则建议没有明确落点。',
      ready: sourceOk,
    },
    {
      key: 'clean_baseline',
      title: '可回滚的干净基线',
      detail: gitReady
        ? dirtyFiles && dirtyFiles > 0
          ? `有 ${dirtyFiles} 个未提交改动：先收口或提交，再让 AI 自我修改，才能用检查点安全回滚。`
          : 'Git 基线干净，可用隔离 worktree、自动检查点与回滚保护自修改。'
        : '尚缺 Git 仓库/提交；没有版本基线时 AI 修改源码无法审计与回滚。',
      ready: gitReady && (dirtyFiles ?? 0) === 0,
    },
    {
      key: 'model_and_budget',
      title: '能调用模型并看见成本',
      detail: modelReady
        ? '已配置可用模型；用量与成本账本会记录自迭代任务的消耗。'
        : '尚缺：配置并激活一个模型；否则建议只能看，不能转成自动开发任务。',
      ready: modelReady,
    },
    {
      key: 'proposal_to_task',
      title: '建议一键变成开发任务',
      detail: '建议带证据、改动方向与验收标准，可直接转成源码工作区的任务；之后走计划确认 → 只读验证 → 你验收。',
      ready: sourceOk,
    },
    {
      key: 'safe_conversational_tuning',
      title: '在对话里安全调整工作台本身',
      detail:
        '已具备动作级自主权策略与计划确认；尚缺「自然语言 → 受限设置/角色配置变更」的白名单意图路由：不是让 AI 任意改数据库，而是把“以后先跑测试再汇报”等请求翻译成可审计、可撤销的工作台配置变更。',
      ready: false,
    },
    {
      key: 'experience_and_learning',
      title: '从每次任务里学习但不污染记忆',
      detail: memoryEnabled > 0
        ? `已有 ${memoryEnabled} 条启用记忆，配合上下文压缩保存决策与偏好；自迭代经验需要人工确认后才会进入长期记忆。`
        : '尚缺：把验收反馈、返工原因沉淀为可审阅的长期记忆（当前记忆已启用但尚无条目）。',
      ready: memoryEnabled > 0,
    },
    {
      key: 'regression_and_acceptance',
      title: '自动回归 + 人工验收',
      detail: hasTestScript
        ? `已具备计划确认、独立验证者、人工验收与分享验收单；源码自身已有测试脚本，已交付 ${delivered} 个任务可作为回归基线。`
        : '尚缺：源码仓库的自动化测试脚本；没有基线测试，自我修改无法证明没有破坏旧功能。',
      ready: hasTestScript,
    },
    {
      key: 'deploy_guard',
      title: '发布、重启与失败恢复',
      detail:
        '已具备 Git 提交推送、工作区检查点与回滚指引；尚缺一键灰度/发布守护与自动回退：目前构建后需重启实例，若新版本不可用要人工用 Git/检查点恢复。',
      ready: false,
    },
  ];
}

/** 汇总当前就绪状态、基于行为数据的建议与自迭代路线图。 */
export async function collectSelfIterationStatus(
  store: WebStore,
  opts: { version?: string; now?: number; runtimeRoot?: string } = {}
): Promise<SelfIterationStatus> {
  const now = opts.now ?? Date.now();
  const runtimeRoot = opts.runtimeRoot ?? runtimeRootDir();
  const settings = getSelfIterationSettings(store);
  let runtimeVersion = opts.version ?? 'unknown';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'package.json'), 'utf8'));
    if (!opts.version && pkg?.version) runtimeVersion = String(pkg.version);
  } catch {
    /* 保留传入版本 */
  }

  let source: SelfIterationStatus['source'] = {
    workspaceId: null,
    workspaceName: null,
    path: null,
    exists: false,
    isStarUpRepo: false,
    repoVersion: null,
    branch: null,
    dirtyFiles: null,
    relation: 'unknown',
    note: '尚未绑定源码工作区：把 StarUp 自身的仓库添加为工作区并在下方选择。',
  };
  if (settings.sourceWorkspaceId) {
    const ws = store.getWorkspaceRow(settings.sourceWorkspaceId);
    if (!ws) {
      source = { ...source, workspaceId: settings.sourceWorkspaceId, note: '绑定的工作区已被删除，请重新绑定。' };
    } else {
      const exists = fs.existsSync(ws.path) && fs.statSync(ws.path).isDirectory();
      const pkg = exists ? readPkg(ws.path) : null;
      const isStarUpRepo = !!pkg && (pkg.name === 'starup' || /starup/i.test(String(pkg.name || ''))) && !!pkg.scripts?.['web:build'];
      let git: any = null;
      if (exists) {
        try {
          git = await getGitInfo(ws.path, ws.baseBranch || null);
        } catch {
          git = null;
        }
      }
      const dirtyFiles = git?.isRepo ? await countDirty(ws.path) : null;
      const relation = !exists ? 'unknown' : samePath(ws.path, runtimeRoot) ? 'same' : 'different';
      const note = !exists
        ? '绑定的工作区目录不存在。'
        : relation === 'same'
          ? '正在用同一份 StarUp 源码做自迭代：任务提交/合入后重新构建并重启即可由新版本检验；修改前请保持基线干净。'
          : '绑定的是一份 StarUp 源码副本，与当前运行实例所在目录不同；自迭代成果需要合并/发布到运行实例才会生效。';
      source = {
        workspaceId: ws.id,
        workspaceName: ws.name,
        path: ws.path,
        exists,
        isStarUpRepo,
        repoVersion: pkg?.version ? String(pkg.version) : null,
        branch: git?.currentBranch ?? null,
        dirtyFiles,
        relation,
        note,
      };
    }
  }

  const metrics = computeProductMetrics(store, now);
  const usage = new UsageService(store).summary(30, now);
  const memories = store.listMemories({ limit: 2000 });
  const enabledMemories = memories.filter((m) => m.enabled).length;
  const providers = store.listProviderRecords();
  const def = getDefaultState(store);
  const defRec = def.defaultConfigId ? providers.find((p) => p.id === def.defaultConfigId) : undefined;
  const modelReady = !!defRec && !!def.defaultModel && (!defRec.requiresApiKey || !!defRec.apiKey);
  const sourcePkg = source.path && source.exists ? readPkg(source.path) : null;
  const hasTestScript = !!sourcePkg?.scripts?.test;
  const sourcePkgScripts = !!sourcePkg?.scripts && Object.keys(sourcePkg.scripts).length > 0;
  // branch + dirtyFiles 只在源码目录是带提交的 Git 仓库时才会同时读出。
  const gitReady = !!source.branch && source.dirtyFiles !== null;
  const sourceOk = !!(source.workspaceId && source.exists && source.isStarUpRepo);

  const readiness: SelfIterationCheck[] = [
    {
      id: 'source_bound',
      label: '源码工作区已绑定',
      status: source.workspaceId ? (source.exists ? (source.isStarUpRepo ? 'pass' : 'fail') : 'fail') : 'fail',
      detail: !source.workspaceId
        ? '尚未选择源码工作区'
        : !source.exists
          ? '工作区目录不存在'
          : source.isStarUpRepo
            ? `${source.workspaceName} · ${source.path}`
            : '已绑定目录不是 StarUp 源码（package.json name 需包含 starup 且含 web:build 脚本）',
    },
    {
      id: 'source_version',
      label: '源码版本与实例关系',
      status: !source.workspaceId ? 'warn' : source.isStarUpRepo ? (source.relation === 'same' ? 'pass' : 'warn') : 'fail',
      detail: !source.workspaceId
        ? '绑定后可见源码版本与分支'
        : source.isStarUpRepo
          ? `源码 v${source.repoVersion ?? '?'} · 当前运行 v${runtimeVersion} · ${source.relation === 'same' ? '同一目录' : '独立副本，需要合并发布'}`
          : '无法读取 StarUp 版本',
    },
    {
      id: 'git_baseline',
      label: 'Git 基线',
      status: gitReady ? ((source.dirtyFiles ?? 0) > 0 ? 'warn' : 'pass') : 'fail',
      detail: gitReady
        ? `${source.branch ?? 'detached HEAD'} · ${source.dirtyFiles ? `${source.dirtyFiles} 个未提交改动` : '工作区干净'}`
        : '源码工作区不是带提交的 Git 仓库',
    },
    {
      id: 'model',
      label: '模型可用',
      status: !defRec ? 'fail' : modelReady ? 'pass' : 'warn',
      detail: !defRec
        ? '尚未添加模型配置'
        : modelReady
          ? `${defRec.name} · ${def.defaultModel}`
          : `${defRec.name} 缺少 API Key，调用会失败`,
    },
    {
      id: 'regression',
      label: '自动化回归基线',
      status: sourcePkg ? (hasTestScript ? 'pass' : 'warn') : 'warn',
      detail: sourcePkg
        ? hasTestScript
          ? `测试脚本可用：${Object.keys(sourcePkg.scripts ?? {})
              .filter((k) => k === 'test' || k === 'build' || k === 'web:build')
              .map((k) => `npm run ${k}`)
              .join(' / ')}`
          : '源码仓库未定义 test 脚本，回归只能靠人工核对'
        : '绑定源码工作区后检查 package.json 脚本',
    },
    {
      id: 'learning',
      label: '记忆与复盘',
      status: enabledMemories > 0 ? 'pass' : 'warn',
      detail: enabledMemories > 0 ? `${enabledMemories} 条启用记忆可被注入；`
        + `已发生 ${usage.savings.compactions} 次上下文压缩，节省约 ${usage.savings.tokensSaved} tokens` : '尚无启用记忆：验收反馈与返工原因还没有沉淀',
    },
  ];

  const suggestions: SelfIterationSuggestion[] = [];
  const add = (s: Omit<SelfIterationSuggestion, 'taskPrompt' | 'evidence' | 'acceptance'> & Partial<Pick<SelfIterationSuggestion, 'taskPrompt' | 'evidence' | 'acceptance'>>) => {
    const evidence = s.evidence ?? '由 StarUp 行为指标生成';
    const acceptance = s.acceptance ?? '改动可构建、自动化测试通过，并在任务验收单中列出可复核的证据。';
    suggestions.push({
      ...s,
      evidence,
      acceptance,
      taskPrompt: s.taskPrompt ?? `背景：${s.detail}\n证据：${evidence}\n请提出最小可行改动并完成开发、测试与验证；验收标准：${acceptance}\n改动前先跑现有测试确认基线，完成后给出改动摘要、测试命令与结果；不要修改与本建议无关的文件。`,
    });
  };

  if (!sourceOk) {
    add({
      id: 'bind-source',
      title: '先让自迭代有真实落点',
      category: 'operations',
      priority: 'high',
      detail: '把 StarUp 自身仓库绑定为源码工作区，保证建议对应到真实代码、版本与分支，而不是停留在聊天建议。',
      evidence: source.workspaceId ? source.note : '当前未绑定源码工作区',
      proposedChange: '在自迭代中心绑定仓库路径，确认识别为 StarUp 且 Git 基线干净；后续建议统一转为该工作区的任务。',
      acceptance: '自迭代中心显示源码版本、分支与干净的 Git 基线，并能把一条建议转成开发任务。',
    });
  } else if ((source.dirtyFiles ?? 0) > 0) {
    add({
      id: 'clean-dirty-baseline',
      title: `先收口 ${source.dirtyFiles} 个未提交改动`,
      category: 'operations',
      priority: 'high',
      detail: '自迭代开始前保留可回滚的干净基线；未提交改动会被检查点与回滚混在一起，难以判断是哪次修改引入的问题。',
      evidence: `源码工作区 ${source.workspaceName} 当前有 ${source.dirtyFiles} 个未提交改动`,
      proposedChange: '人工确认并提交/清理未提交改动，或为这些改动创建独立分支；不要在脏工作区上直接开启自我修改。',
      acceptance: 'Git 状态干净（或改动已隔离到独立分支），自迭代就绪检查通过。',
    });
  } else if (sourceOk) {
    add({
      id: 'baseline-tests',
      title: '把回归测试变成自迭代的护栏',
      category: 'reliability',
      priority: 'medium',
      detail: 'AI 越能自主改代码，越需要先证明没改坏既有能力；每次自迭代任务都应先跑基线测试，并在验收单里保留结果。',
      evidence: hasTestScript
        ? `已检测到 test 脚本；已完成 ${metrics.tasks.delivered} 个任务，其中已验收 ${metrics.quality.accepted} 个`
        : '源码工作区尚未发现 test 脚本',
      proposedChange: hasTestScript
        ? '梳理现有测试覆盖的薄弱环节（上下文压缩、检查点、模型适配、权限审批），补齐回归测试并纳入任务验证。'
        : '新增最小可运行的测试脚本与关键路径冒烟测试（服务启动、任务创建、计划批准、检查点回滚）。',
      acceptance: 'npm test 可在 5 分钟内稳定通过，测试数量与已覆盖能力在 README 中可查。',
    });
  }

  if (metrics.quality.firstPassAcceptanceRate !== null && metrics.quality.accepted >= 3 && metrics.quality.firstPassAcceptanceRate < 0.65) {
    add({
      id: 'reduce-rework',
      title: '降低首次验收返工率',
      category: 'quality',
      priority: 'high',
      detail: '首次交付常需要返工，说明任务目标或验收标准还不够具体；在对话里说清目标与验收标准比事后修 bug 更省成本。',
      evidence: `首次验收通过率 ${Math.round(metrics.quality.firstPassAcceptanceRate * 100)}%（${metrics.quality.firstPassAccepted}/${metrics.quality.accepted}），返工 ${metrics.quality.reworked} 次`,
      proposedChange: '在计划生成时强制列出可验证的验收标准，并让验证者逐条对照测试与产物输出结论；把常见返工原因沉淀为团队记忆。',
      acceptance: '连续 5 个已完成任务的首次验收通过率提升，返工原因在任务事件流中可追踪。',
    });
  }
  if (metrics.quality.reviewFailed > 0) {
    add({
      id: 'review-failure-loop',
      title: '验证失败时先定位再重试',
      category: 'reliability',
      priority: 'high',
      detail: '验证未通过是真实质量信号；需要把失败摘要、失败测试与代码改动关联起来，避免 AI 在信息不足时反复重试。',
      evidence: `已发生 ${metrics.quality.reviewFailed} 次验证未通过（验证通过 ${metrics.quality.reviewPassed} 次）`,
      proposedChange: '失败后自动汇总最后一次测试输出与相关改动，生成带假设的修复步骤；重试次数达到阈值时停下等待人工决定。',
      acceptance: '验证失败后事件流与验收单能直接定位失败步骤/测试；重试不会无上限循环。',
    });
  }
  if (metrics.tasks.awaitingAcceptance > 0) {
    add({
      id: 'acceptance-backlog',
      title: '清空等待你验收的交付',
      category: 'operations',
      priority: 'medium',
      detail: '待验收任务是已经消耗了模型与验证成本、却尚未产生价值的库存；尽快验收或明确打回，能让后续计划更准确。',
      evidence: `当前有 ${metrics.tasks.awaitingAcceptance} 个任务等待验收`,
      proposedChange: '对待验收任务生成分享验收单，逐项核对验证结论与改动文件后接受交付或填写原因打回。',
      acceptance: '等待验收数量下降，打回任务都带明确原因并进入下一轮修复。',
    });
  }
  if (usage.totals.unpricedCalls > 0) {
    add({
      id: 'price-coverage',
      title: '补齐未计价模型的成本账本',
      category: 'operations',
      priority: 'medium',
      detail: '自迭代会持续消耗模型调用；缺少价格配置时只能看到 token，无法判断一次改进是否值得。',
      evidence: `${usage.totals.unpricedCalls}/${usage.totals.calls} 次模型调用没有价格`,
      proposedChange: '为常用模型补充输入/输出价格，或在用量页显示未计价提醒；价格未知时不要用 0 成本误导决策。',
      acceptance: '用量页能区分已计价与未计价调用，并给出 30 天估算成本或明确的未知提示。',
    });
  }
  if (usage.savings.compactions > 0 || usage.savings.memoryUses > 0) {
    add({
      id: 'context-tuning',
      title: '把上下文压缩阈值调到适合本机模型',
      category: 'throughput',
      priority: 'low',
      detail: '自动压缩与记忆注入已经在节省 token；阈值过低会增加摘要成本，过高则可能在长任务里触发上下文溢出。',
      evidence: `近 30 天压缩 ${usage.savings.compactions} 次、节省约 ${usage.savings.tokensSaved} tokens，记忆引用 ${usage.savings.memoryUses} 次`,
      proposedChange: '结合模型上下文窗口与真实任务长度，评估触发阈值并增加长任务回归样例，观察压缩后任务成功率。',
      acceptance: '任务可配置阈值生效且有测试覆盖，长任务不因上下文溢出失败，压缩率与成本可观测。',
    });
  }
  if (enabledMemories === 0) {
    add({
      id: 'seed-memories',
      title: '沉淀第一批可复用记忆',
      category: 'experience',
      priority: 'medium',
      detail: '没有长期记忆时，每次任务都要重新解释偏好与项目约束；先沉淀少量高价值、可审阅的事实，比堆很多自动记忆更安全。',
      evidence: '记忆库当前没有启用条目',
      proposedChange: '在记忆页手动添加项目约定（例如运行命令、验证要求、禁止修改的目录）与个人偏好，并确认作用域。',
      acceptance: '新任务上下文能引用这些记忆，且记忆页显示引用次数与启用状态。',
    });
  }

  const remaining = buildLoop({
    sourceOk,
    sourceSame: source.relation === 'same',
    dirtyFiles: source.dirtyFiles,
    modelReady,
    memoryEnabled: enabledMemories,
    hasTestScript,
    gitReady,
    delivered: metrics.tasks.delivered,
    meta: '',
  });

  const stats = {
    tasks: metrics.tasks.total,
    delivered: metrics.tasks.delivered,
    awaitingAcceptance: metrics.tasks.awaitingAcceptance,
    failed: metrics.quality.reworked,
    memories: enabledMemories,
    enabledProviders: providers.length,
  };

  return {
    generatedAt: now,
    runtimeVersion,
    source,
    settings,
    readiness,
    suggestions: settings.autoSuggest ? suggestions : [],
    loop: remaining,
    deploy: {
      previewRequired: true,
      restartRequired: true,
      commands: [
        { label: '回归测试', command: 'npm test', description: '先确认现有测试全绿，作为自修改的基线。' },
        { label: '构建后端', command: 'npm run build', description: '生成 dist；后端改动通常需要重启实例后生效。' },
        { label: '构建前端', command: 'npm run web:build', description: '生成 web/dist；静态资源在页面刷新后加载。' },
        { label: '启动新实例验收', command: 'node dist/web/cli.js --port 3211', description: '用独立数据目录或端口先验证新版本，再替换正在使用的实例。' },
      ],
      rollback:
        '任一阶段不通过：先不要合并/推送；已提交则在源码工作区用 git revert <提交> 或任务检查点回滚，重启上一版 dist 与 web/dist 后复核。',
      caveats: [
        '不要把自迭代任务直接指向正在运行且存在未提交改动的工作区；先提交或使用隔离 worktree。',
        '修改后端源码后即使热重载也只影响页面资源，Express 进程仍需重启才能加载新的 dist。',
        '验收单中的测试结果只是证据快照，正式发布前仍需在当前代码上重新跑全量测试。',
      ],
    },
    stats,
  };
}

/** 把一条自迭代建议转为源码工作区里的普通开发任务。 */
export async function createTaskFromSuggestion(
  store: WebStore,
  runner: { createTask(body: any): Promise<any> },
  suggestionId: string,
  opts: { version?: string; runtimeRoot?: string } = {}
): Promise<{ task: any; suggestion: SelfIterationSuggestion; status: SelfIterationStatus }> {
  const status = await collectSelfIterationStatus(store, opts);
  if (!status.settings.autoSuggest) throw new BadRequestError('自动建议已关闭，请先打开再转成任务');
  if (!status.source.workspaceId || !status.source.exists) {
    throw new BadRequestError('请先绑定可用的 StarUp 源码工作区，再把建议转成开发任务');
  }
  if (!status.source.isStarUpRepo) {
    throw new BadRequestError('绑定的工作区不是 StarUp 源码，请重新选择仓库');
  }
  const suggestion = status.suggestions.find((s) => s.id === suggestionId);
  if (!suggestion) throw new NotFoundError('建议不存在或已过期，请刷新后重试');
  const title = `自迭代：${suggestion.title}`;
  const result = await runner.createTask({
    title,
    description: suggestion.taskPrompt,
    workspaceId: status.source.workspaceId,
    autoFlow: true,
  });
  return { ...result, suggestion, status };
}
