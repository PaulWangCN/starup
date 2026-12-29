import { Board, BoardStage, NotFoundError, SessionRow } from './types';
import { WebStore } from './store';
import { LEGACY_BUILTIN_AGENT_IDS } from './roles';

export const DEFAULT_BOARD_ID = 'board-default';
const DEFAULT_BOARD_SETTING = 'default_board_id';
const RECOMMENDED_AGENTS = ['builtin-assistant'];

function now(): number {
  return Date.now();
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * 默认看板阶段：需求澄清发生在对话里，任务创建后直接进入「执行中」；
 * 验证由总控在执行过程中完成并沉淀为交付回执，不再有独立的「验证中」阶段。
 */
export function defaultBoardStages(): BoardStage[] {
  return [
    {
      id: 'in_progress',
      name: '执行中',
      color: '#4fb8d8',
      kind: 'execution',
      description: '总控直接开始推进任务：阅读相关代码、按需派发子代理并行执行、合并成果并运行验证。',
      agentId: null,
      autoAdvance: true,
    },
    {
      id: 'done',
      name: '已完成',
      color: '#58c08a',
      kind: 'done',
      description: '总控已确认完成，等待你验收（接受交付 / 打回重做）；验收后自动提交、合并并推送。',
      agentId: null,
      autoAdvance: false,
    },
    {
      id: 'cancelled',
      name: '已取消',
      color: '#7a8296',
      kind: 'cancelled',
      description: '任务已取消。历史记录与产出仍保留；如需重新开始，请新建任务。',
      agentId: null,
      autoAdvance: false,
    },
  ];
}

/** 新任务进入的初始阶段：优先「执行中」，自定义看板没有时回退第一个非终态阶段。 */
export function pickInitialTaskStage(board: Board): BoardStage | null {
  const stages = board.stages ?? [];
  return (
    stages.find((s) => s.kind === 'execution') ??
    stages.find((s) => s.kind !== 'done' && s.kind !== 'cancelled') ??
    stages[0] ??
    null
  );
}

function defaultStagesMatch(stages: BoardStage[]): boolean {
  const target = defaultBoardStages();
  if (stages.length !== target.length) return false;
  return target.every((t, i) => {
    const s = stages[i];
    return s.id === t.id && s.kind === t.kind && s.name === t.name && s.description === t.description && s.autoAdvance === t.autoAdvance;
  });
}

/**
 * 默认看板升级后，把仍停在已删除阶段（需求澄清/计划待确认/验证中/交付检查）的历史任务迁到新阶段：
 * 已验收或已完成 → 已完成；已取消 → 已取消；其余 → 执行中。
 */
function migrateDefaultBoardTaskStages(store: WebStore, board: Board): void {
  const valid = new Set(board.stages.map((s) => s.id));
  const execution = pickInitialTaskStage(board);
  const done = board.stages.find((s) => s.kind === 'done') ?? null;
  const cancelled = board.stages.find((s) => s.kind === 'cancelled') ?? null;
  let tasks: SessionRow[];
  try {
    tasks = store.listTaskSessionRows(board.id);
  } catch {
    return;
  }
  for (const task of tasks) {
    if (task.taskStatus && valid.has(task.taskStatus)) continue;
    let plan = null;
    try {
      plan = store.getTaskPlan(task.id);
    } catch {
      plan = null;
    }
    let target = execution;
    if (plan?.acceptedAt != null || plan?.status === 'completed' || task.taskStatus === 'done') {
      target = done ?? execution;
    } else if (plan?.status === 'cancelled' || task.taskStatus === 'cancelled') {
      target = cancelled ?? execution;
    }
    if (target && task.taskStatus !== target.id) {
      try {
        store.updateTask(task.id, { status: target.id });
      } catch {
        /* 单个任务迁移失败不影响默认看板升级与其他任务 */
      }
    }
  }
}

/** 新看板默认只带总控：约定大于配置，需要专家时由主控在任务里按需生成。 */
export function recommendedTeamIds(availableIds: string[]): string[] {
  const preferred = RECOMMENDED_AGENTS.filter((id) => availableIds.includes(id));
  if (preferred.length > 0) return preferred;
  const legacy = new Set(LEGACY_BUILTIN_AGENT_IDS);
  const fallback = availableIds.filter((id) => !legacy.has(id));
  return fallback.length > 0 ? fallback.slice(0, 1) : [...availableIds].slice(0, 1);
}

export function createDefaultBoard(agentIds: string[], at = now()): Board {
  const team = recommendedTeamIds(agentIds);
  return {
    id: DEFAULT_BOARD_ID,
    name: '研发流水线',
    description: '内置默认看板：执行中 → 已完成（待你验收）→ 已取消。需求澄清在对话中完成，总控直接开始执行并按需派发子代理，验证结果随交付呈现。团队默认只有总控，高级配置按需展开。',
    icon: '🚀',
    color: '#6c8cff',
    stages: defaultBoardStages(),
    agentIds: team,
    coordinatorAgentId: team.includes('builtin-assistant') ? 'builtin-assistant' : team[0] ?? null,
    autoFlow: true,
    // 风险驱动默认：计划提交后自动推进；真正的破坏性动作仍由动作级权限策略单独拦截。
    planApproval: 'auto',
    maxSteps: 12,
    maxAttempts: 2,
    maxRuns: 40,
    builtin: true,
    isDefault: true,
    createdAt: at,
    updatedAt: at,
  };
}

export function listBoards(store: WebStore): Board[] {
  ensureDefaultBoard(store);
  return store.listBoardRows();
}

/** 确保至少存在一个默认看板，并把旧版本没有 board_id 的任务归入默认看板。 */
export function ensureDefaultBoard(store: WebStore): Board {
  let rows = store.listBoardRows();
  if (rows.length === 0) {
    const agents = store.listAgentRows();
    const board = createDefaultBoard(agents.map((a) => a.id));
    store.insertBoard(board);
    store.setSetting(DEFAULT_BOARD_SETTING, board.id);
    rows = store.listBoardRows();
  }
  const currentId = store.getSetting(DEFAULT_BOARD_SETTING);
  let def = rows.find((b) => b.id === currentId);
  if (!def) {
    def = rows.find((b) => b.builtin) || rows[0];
    store.setSetting(DEFAULT_BOARD_SETTING, def.id);
  }
  // 内置默认看板的说明文案/阶段随版本升级，老库里的旧文案与死阶段在这里顺带刷新（不改用户自建看板）。
  if (def.builtin) {
    const latest = createDefaultBoard(store.listAgentRows().map((a) => a.id));
    const stagesOutdated = !defaultStagesMatch(def.stages ?? []);
    if (def.description !== latest.description || stagesOutdated) {
      store.updateBoard({
        ...def,
        description: latest.description,
        ...(stagesOutdated ? { stages: latest.stages } : {}),
        updatedAt: now(),
      });
      def = store.getBoardRow(def.id) as Board;
    }
    // 2.8 约定式升级：老的内置默认看板里残留的旧内置角色/验证阶段固定角色自动收敛为「只有总控」，
    // 需要专家时由主控在任务里动态生成。用户自建看板与用户自建 Agent 不受影响。
    const legacy = new Set(LEGACY_BUILTIN_AGENT_IDS);
    const hasLegacy =
      def.id === DEFAULT_BOARD_ID &&
      (def.agentIds.some((id) => legacy.has(id)) ||
        !!def.coordinatorAgentId && legacy.has(def.coordinatorAgentId) ||
        def.stages.some((s) => !!s.agentId && legacy.has(s.agentId)));
    if (hasLegacy) {
      applyRecommendedPreset(store, def.id);
      def = store.getBoardRow(def.id) as Board;
    }
    // 旧阶段任务（需求澄清/计划待确认/验证中/交付检查）迁到新的三段阶段，避免任务卡在已删除的列。
    migrateDefaultBoardTaskStages(store, def);
  }
  store.adoptOrphanTasks(def.id);
  return store.getBoardRow(def.id) as Board;
}

/** 新建自定义 Agent 后默认把它加入内置默认看板，便于直接被任务/总控使用。 */
export function attachAgentToDefaultBoard(store: WebStore, agentId: string): void {
  const def = store.getBoardRow(DEFAULT_BOARD_ID);
  if (!def || def.agentIds.includes(agentId)) return;
  const exists = store.getAgentRow(agentId);
  if (!exists) return;
  store.updateBoard({ ...def, agentIds: [...def.agentIds, agentId], updatedAt: now() });
}

/**
 * 「恢复推荐设置」：把已有看板升级到约定式推荐行为（团队只有总控、自动流转、评审默认由主控/任务内联评审承担）。
 * 只调整现有阶段的 autoAdvance 与角色引用，不删除阶段、不改阶段 ID，因此不会让在途任务失去所属阶段。
 */
export function applyRecommendedPreset(store: WebStore, id: string): Board {
  // 直接读表而不是走 getBoard，避免被 ensureDefaultBoard 的自动升级再次调入造成递归。
  const existing = store.getBoardRow(id);
  if (!existing) throw new NotFoundError('看板不存在');
  const agents = store.listAgentRows();
  const available = new Map(agents.map((a) => [a.id, a]));
  const defaults = defaultBoardStages();
  const agentIds = new Set(existing.agentIds);
  const legacy = new Set(LEGACY_BUILTIN_AGENT_IDS);
  // 内置/默认风格的看板：移除旧版预置角色、补齐内置总控；用户自建 Agent 保留。
  const recommendedStyle = existing.builtin || existing.agentIds.includes('builtin-assistant');
  if (recommendedStyle) {
    for (const id of [...agentIds]) {
      if (legacy.has(id)) agentIds.delete(id);
    }
    for (const id of RECOMMENDED_AGENTS) {
      if (available.has(id)) agentIds.add(id);
    }
  }
  const nextAgentIds = [...agentIds];
  const stages: BoardStage[] = existing.stages.map((s) => {
    const def = defaults.find((d) => d.kind === s.kind);
    if (!def) return s;
    let agentId = s.agentId;
    // 评审/交付检查不再绑定固定内置角色：旧内置角色被摘除后清空，让主控或任务内联 reviewer 承担。
    if ((s.kind === 'review' || s.kind === 'testing') && agentId && legacy.has(agentId)) agentId = null;
    if (recommendedStyle && (s.kind === 'review' || s.kind === 'testing') && agentId === def.agentId) agentId = null;
    if (agentId && !nextAgentIds.includes(agentId)) agentId = null;
    return { ...s, agentId, autoAdvance: def.autoAdvance };
  });
  const fallbackTeam = nextAgentIds.filter((id) => !legacy.has(id));
  const coordinatorAgentId =
    existing.coordinatorAgentId && nextAgentIds.includes(existing.coordinatorAgentId)
      ? existing.coordinatorAgentId
      : nextAgentIds.includes('builtin-assistant')
        ? 'builtin-assistant'
        : fallbackTeam[0] ?? null;
  const next: Board = {
    ...existing,
    stages,
    agentIds: nextAgentIds,
    coordinatorAgentId,
    autoFlow: true,
    // 恢复推荐设置同样采用风险驱动默认（不再强制先审计划）。
    planApproval: 'auto',
    updatedAt: now(),
  };
  store.updateBoard(next);
  const saved = store.getBoardRow(id) as Board;
  return { ...saved, taskCount: store.countTasksByBoard(id) };
}
