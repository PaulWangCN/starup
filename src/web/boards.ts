import {
  Agent,
  BadRequestError,
  Board,
  BoardStage,
  ConflictError,
  NotFoundError,
  STAGE_KINDS,
  StageKind,
} from './types';
import { WebStore } from './store';

export const DEFAULT_BOARD_ID = 'board-default';
const DEFAULT_BOARD_SETTING = 'default_board_id';
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function now(): number {
  return Date.now();
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function defaultBoardStages(): BoardStage[] {
  return [
    {
      id: 'discussion',
      name: '讨论中',
      color: '#6c8cff',
      kind: 'discussion',
      description: '与用户澄清目标、范围与验收标准；自动流程会从这里接收任务并进入规划。',
      agentId: null,
      autoAdvance: false,
    },
    {
      id: 'todo',
      name: '待执行',
      color: '#e0a84f',
      kind: 'planning',
      description: '总控助手拆解计划等待开始；开启自动流转后生成计划并进入执行阶段。',
      agentId: null,
      autoAdvance: true,
    },
    {
      id: 'in_progress',
      name: '执行中',
      color: '#4fb8d8',
      kind: 'execution',
      description: '按计划步骤依次由对应 Agent 执行，每步在独立工作树子会话中完成。',
      agentId: null,
      autoAdvance: true,
    },
    {
      id: 'to_test',
      name: '待测试',
      color: '#d47df0',
      kind: 'review',
      description: '测试工程师验收变更并给出通过/退回结论；默认需要人工确认后才进入测试阶段。',
      agentId: 'builtin-qa-engineer',
      autoAdvance: false,
    },
    {
      id: 'testing',
      name: '测试中',
      color: '#f08a5d',
      kind: 'testing',
      description: '安全工程师进行安全与交付复查；通过后自动进入已完成。',
      agentId: 'builtin-security-engineer',
      autoAdvance: true,
    },
    {
      id: 'done',
      name: '已完成',
      color: '#58c08a',
      kind: 'done',
      description: '任务已验收完成。仍可在任务抽屉或会话中继续沟通，但自动流程不会重启。',
      agentId: null,
      autoAdvance: false,
    },
    {
      id: 'cancelled',
      name: '已取消',
      color: '#7a8296',
      kind: 'cancelled',
      description: '任务已取消。可拖动回其他阶段或重新启动流程。',
      agentId: null,
      autoAdvance: false,
    },
  ];
}

export function createDefaultBoard(agentIds: string[], at = now()): Board {
  return {
    id: DEFAULT_BOARD_ID,
    name: '研发流水线',
    description: '内置默认看板：澄清讨论 → 规划拆解 → 分工执行 → 验收测试 → 完成。角色、阶段自动流转与预算均可按看板自定义。',
    icon: '🚀',
    color: '#6c8cff',
    stages: defaultBoardStages(),
    agentIds: [...new Set(agentIds)],
    coordinatorAgentId: agentIds.includes('builtin-assistant') ? 'builtin-assistant' : agentIds[0] ?? null,
    autoFlow: false,
    maxSteps: 12,
    maxAttempts: 2,
    maxRuns: 40,
    builtin: true,
    isDefault: true,
    createdAt: at,
    updatedAt: at,
  };
}

function validateStages(raw: unknown, agentIds: Set<string>, agents: Agent[]): BoardStage[] {
  if (!Array.isArray(raw)) throw new BadRequestError('看板 stages 必须是数组');
  const enabled = new Map(agents.map((a) => [a.id, a]));
  const stages: BoardStage[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new BadRequestError('阶段配置格式不正确');
    const r = item as Record<string, unknown>;
    const id = text(r.id, 32);
    if (!ID_RE.test(id)) throw new BadRequestError(`阶段 ID「${id || '(空)'}」需为小写字母、数字、下划线或连字符`);
    if (ids.has(id)) throw new BadRequestError(`阶段 ID「${id}」重复`);
    ids.add(id);
    const kind = r.kind as StageKind;
    if (!STAGE_KINDS.includes(kind)) throw new BadRequestError(`阶段「${id}」的 kind 不合法`);
    const name = text(r.name, 24);
    if (!name) throw new BadRequestError(`阶段「${id}」需要名称`);
    const color = typeof r.color === 'string' && COLOR_RE.test(r.color) ? r.color : '#6c8cff';
    const agentId = typeof r.agentId === 'string' && r.agentId ? r.agentId : null;
    if (agentId) {
      if (!enabled.has(agentId)) throw new BadRequestError(`阶段「${name}」指定的 Agent 不存在`);
      if (!agentIds.has(agentId)) throw new BadRequestError(`阶段「${name}」指定的 Agent 必须先在所属 Agent 中勾选`);
    }
    stages.push({
      id,
      name,
      color,
      kind,
      description: text(r.description, 240),
      agentId,
      autoAdvance: kind === 'done' || kind === 'cancelled' ? false : r.autoAdvance === true,
    });
  }
  const kinds = stages.map((s) => s.kind);
  const n = kinds.length;
  if (n < 5 || kinds[0] !== 'discussion' || kinds[n - 2] !== 'done' || kinds[n - 1] !== 'cancelled') {
    throw new BadRequestError('阶段顺序必须为：讨论 → 待执行(规划) → 执行中 → [待测试] → [测试中] → 已完成 → 已取消');
  }
  const middle = kinds.slice(1, n - 2);
  const expected = (['planning', 'execution', 'review', 'testing'] as StageKind[]).filter((k) => middle.includes(k));
  if (
    middle.includes('planning') === false ||
    middle.includes('execution') === false ||
    middle.length !== expected.length ||
    middle.some((k, i) => k !== expected[i]) ||
    ['discussion', 'done', 'cancelled'].some((k) => middle.includes(k as StageKind))
  ) {
    throw new BadRequestError('阶段顺序或数量不合法：讨论、规划、执行必须存在，验收与测试可选且各最多一个，最后两个必须是完成与取消');
  }
  return stages;
}

interface BoardFields {
  name: string;
  description: string;
  icon: string;
  color: string;
  stages: BoardStage[];
  agentIds: string[];
  coordinatorAgentId: string | null;
  autoFlow: boolean;
  maxSteps: number;
  maxAttempts: number;
  maxRuns: number;
}

function validateBoardInput(store: WebStore, raw: unknown, existing?: Board): BoardFields {
  if (!raw || typeof raw !== 'object') throw new BadRequestError('请求体格式不正确');
  const b = raw as Record<string, unknown>;
  const agents = store.listAgentRows();
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  if (b.agentIds !== undefined && (!Array.isArray(b.agentIds) || b.agentIds.some((id) => typeof id !== 'string'))) {
    throw new BadRequestError('agentIds 必须是字符串数组');
  }
  const requestedAgents =
    b.agentIds !== undefined ? [...new Set(b.agentIds as string[])] : existing?.agentIds ?? agents.map((a) => a.id);
  if (requestedAgents.length === 0) throw new BadRequestError('看板至少需要包含一个 Agent');
  for (const id of requestedAgents) {
    if (!agentMap.has(id)) throw new BadRequestError(`Agent「${id}」不存在`);
  }
  const agentSet = new Set(requestedAgents);
  const name = b.name !== undefined ? text(b.name, 40) : existing?.name ?? '';
  if (!name) throw new BadRequestError('看板名称不能为空');
  for (const other of store.listBoardRows()) {
    if (other.id !== existing?.id && other.name.toLowerCase() === name.toLowerCase()) {
      throw new ConflictError(`已存在同名看板「${name}」`);
    }
  }
  const fallbackStages = () =>
    defaultBoardStages().map((s) => (s.agentId && !agentSet.has(s.agentId) ? { ...s, agentId: null } : s));
  const stages = validateStages(
    b.stages !== undefined ? b.stages : existing?.stages ?? fallbackStages(),
    agentSet,
    agents
  );
  let coordinatorAgentId =
    b.coordinatorAgentId !== undefined
      ? typeof b.coordinatorAgentId === 'string' && b.coordinatorAgentId
        ? b.coordinatorAgentId
        : null
      : existing?.coordinatorAgentId ?? (agentSet.has('builtin-assistant') ? 'builtin-assistant' : requestedAgents[0]);
  if (!coordinatorAgentId || !agentSet.has(coordinatorAgentId)) {
    throw new BadRequestError('总控助手必须是所属 Agent 之一');
  }
  const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new BadRequestError('预算参数必须是数字');
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const color = typeof b.color === 'string' && COLOR_RE.test(b.color) ? b.color : existing?.color ?? '#6c8cff';
  return {
    name,
    description: b.description !== undefined ? text(b.description, 400) : existing?.description ?? '',
    icon: b.icon !== undefined ? text(b.icon, 8) || '🧭' : existing?.icon ?? '🧭',
    color,
    stages,
    agentIds: requestedAgents,
    coordinatorAgentId,
    autoFlow: b.autoFlow !== undefined ? b.autoFlow === true : existing?.autoFlow ?? false,
    maxSteps: clampInt(b.maxSteps, existing?.maxSteps ?? 12, 1, 30),
    maxAttempts: clampInt(b.maxAttempts, existing?.maxAttempts ?? 2, 1, 5),
    maxRuns: clampInt(b.maxRuns, existing?.maxRuns ?? 40, 1, 200),
  };
}

export function listBoards(store: WebStore): Board[] {
  ensureDefaultBoard(store);
  return store.listBoardRows().map((b) => ({ ...b, taskCount: store.countTasksByBoard(b.id) }));
}

export function getBoard(store: WebStore, id: string): Board {
  ensureDefaultBoard(store);
  const board = store.getBoardRow(id);
  if (!board) throw new NotFoundError('看板不存在');
  return { ...board, taskCount: store.countTasksByBoard(board.id) };
}

export function createBoard(store: WebStore, raw: unknown): Board {
  ensureDefaultBoard(store);
  const fields = validateBoardInput(store, raw);
  const at = now();
  const board: Board = {
    id: `board-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ...fields,
    builtin: false,
    isDefault: false,
    createdAt: at,
    updatedAt: at,
  };
  // validateBoardInput resolved defaults from an existing board context; for creation re-check fallbacks above.
  if (!board.coordinatorAgentId) throw new BadRequestError('总控助手不能为空');
  store.insertBoard(board);
  return { ...getBoard(store, board.id) };
}

export function updateBoard(store: WebStore, id: string, raw: unknown): Board {
  const existing = getBoard(store, id);
  const fields = validateBoardInput(store, raw, existing);
  // 已有任务所处的阶段不能被删除，否则请先迁移看板中的任务。
  const tasks = store.listTaskSessionRows(id);
  for (const t of tasks) {
    if (!fields.stages.some((s) => s.id === t.taskStatus)) {
      throw new ConflictError(`阶段「${t.taskStatus}」仍有任务「${t.title}」停留在其中，请先移动任务再删除阶段`);
    }
  }
  const next: Board = { ...existing, ...fields, updatedAt: now() };
  store.updateBoard(next);
  return getBoard(store, id);
}

export function deleteBoard(store: WebStore, id: string): void {
  const board = getBoard(store, id);
  if (board.builtin) throw new ConflictError('内置默认看板不可删除');
  if (board.isDefault) throw new ConflictError('默认看板不可删除，请先将其他看板设为默认');
  const count = store.countTasksByBoard(id);
  if (count > 0) throw new ConflictError(`看板内还有 ${count} 个任务，请先迁移或删除这些任务`);
  store.deleteBoard(id);
}

export function setDefaultBoard(store: WebStore, id: string): Board {
  getBoard(store, id);
  store.setSetting(DEFAULT_BOARD_SETTING, id);
  return getBoard(store, id);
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
