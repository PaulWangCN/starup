import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Star,
  Trash2,
  Users,
} from 'lucide-react';
import { api, errMsg, type BoardPayload, type BoardStagePayload } from '../../api';
import {
  STAGE_KINDS,
  type Agent,
  type Board,
  type BoardStage,
  type StageKind,
} from '../../types';
import { AgentTile } from '../AgentTile';
import { useToast } from '../ToastProvider';
import {
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  ErrorBanner,
  IconButton,
  InlineError,
  Input,
  Menu,
  Select,
  Switch,
  Textarea,
  type MenuItem,
} from '../ui';
import { cx } from '../../lib/cx';
import {
  COLOR_RE,
  isTerminalKind,
  KIND_ORDER,
  STAGE_DESCRIPTION_MAX,
  STAGE_ID_RE,
  STAGE_KIND_MAP,
  STAGE_NAME_MAX,
} from './flowMeta';

const BOARD_NAME_MAX = 40;
const BOARD_DESC_MAX = 400;
const BOARD_ICON_MAX = 8;
const BOARD_COLORS = ['#6c8cff', '#4fb8d8', '#58c08a', '#e0a84f', '#d47df0', '#f0836f', '#7a8296', '#e06c9f'];
const ICON_PRESETS = ['🚀', '🧭', '🧪', '🛠️', '📊', '📝', '🔬', '🎯'];
const STAGE_COLORS = ['#6c8cff', '#e0a84f', '#4fb8d8', '#d47df0', '#f08a5d', '#58c08a', '#7a8296', '#e06c9f'];
const ADDABLE_KINDS: StageKind[] = ['review', 'testing'];

interface DraftStage extends BoardStage {
  color: string;
}

interface BoardDraft {
  name: string;
  description: string;
  icon: string;
  color: string;
  autoFlow: boolean;
  agentIds: string[];
  coordinatorAgentId: string;
  maxSteps: string;
  maxAttempts: string;
  maxRuns: string;
  stages: DraftStage[];
}

interface DraftErrors {
  name?: string;
  color?: string;
  agentIds?: string;
  coordinator?: string;
  maxSteps?: string;
  maxAttempts?: string;
  maxRuns?: string;
}

interface ValidationResult {
  ok: boolean;
  errors: DraftErrors;
  stageErrors: Record<number, string>;
  orderError: string | null;
  count: number;
}

function createEmptyDraft(agents: Agent[]): BoardDraft {
  const agentIds = agents.map((a) => a.id);
  const coordinatorAgentId =
    agents.find((a) => a.id === 'builtin-assistant')?.id ?? agents[0]?.id ?? '';
  const stages: DraftStage[] = [
    { id: '', name: '讨论中', description: '', agentId: null, autoAdvance: false, kind: 'discussion', color: '#6c8cff' },
    { id: '', name: '待执行', description: '', agentId: null, autoAdvance: true, kind: 'planning', color: '#e0a84f' },
    { id: '', name: '执行中', description: '', agentId: null, autoAdvance: true, kind: 'execution', color: '#4fb8d8' },
    { id: '', name: '待测试', description: '', agentId: null, autoAdvance: false, kind: 'review', color: '#d47df0' },
    { id: '', name: '已完成', description: '', agentId: null, autoAdvance: false, kind: 'done', color: '#58c08a' },
    { id: '', name: '已取消', description: '', agentId: null, autoAdvance: false, kind: 'cancelled', color: '#7a8296' },
  ];
  return {
    name: '',
    description: '',
    icon: '🧭',
    color: '#6c8cff',
    autoFlow: false,
    agentIds,
    coordinatorAgentId,
    maxSteps: '12',
    maxAttempts: '2',
    maxRuns: '40',
    stages,
  };
}

function fromBoard(board: Board): BoardDraft {
  return {
    name: board.name,
    description: board.description ?? '',
    icon: board.icon || '🧭',
    color: COLOR_RE.test(board.color) ? board.color : '#6c8cff',
    autoFlow: board.autoFlow === true,
    agentIds: [...board.agentIds],
    coordinatorAgentId: board.coordinatorAgentId ?? '',
    maxSteps: String(board.maxSteps),
    maxAttempts: String(board.maxAttempts),
    maxRuns: String(board.maxRuns),
    stages: board.stages.map((s) => ({
      ...s,
      description: s.description ?? '',
      agentId: s.agentId ?? null,
      autoAdvance: s.autoAdvance === true,
      color: COLOR_RE.test(s.color) ? s.color : '#6c8cff',
    })),
  };
}

function parseIntInRange(raw: string, min: number, max: number, label: string): { value?: number; error?: string } {
  const text = raw.trim();
  if (!text) return { error: `${label}不能为空` };
  if (!/^\d+$/.test(text)) return { error: `${label}必须是整数` };
  const n = Number(text);
  if (!Number.isFinite(n) || n < min || n > max) return { error: `${label}需在 ${min}–${max} 之间` };
  return { value: n };
}

function validateDraft(draft: BoardDraft, agents: Agent[], boards: Board[], selfId: string | null): ValidationResult {
  const errors: DraftErrors = {};
  const stageErrors: Record<number, string> = {};
  let orderError: string | null = null;

  const name = draft.name.trim();
  if (!name) errors.name = '请填写看板名称';
  else if (boards.some((b) => b.id !== selfId && b.name.trim().toLowerCase() === name.toLowerCase())) {
    errors.name = `已存在同名看板「${name}」，请换一个名称`;
  }

  const icon = draft.icon.trim();
  if (icon && [...icon].length > BOARD_ICON_MAX) errors.name = errors.name ?? `图标最多 ${BOARD_ICON_MAX} 个字符`;

  if (draft.color && !COLOR_RE.test(draft.color)) errors.color = '颜色需为 #RRGGBB 或 #RGB 格式';

  const known = new Map(agents.map((a) => [a.id, a]));
  const pool = draft.agentIds.filter((id) => known.has(id));
  if (pool.length === 0) errors.agentIds = '看板至少需要包含一个 Agent';
  if (!draft.coordinatorAgentId) errors.coordinator = '请选择总控 Agent';
  else if (!pool.includes(draft.coordinatorAgentId)) errors.coordinator = '总控 Agent 必须在已勾选的参与 Agent 之中';

  const steps = parseIntInRange(draft.maxSteps, 1, 30, '步骤上限');
  if (steps.error) errors.maxSteps = steps.error;
  const attempts = parseIntInRange(draft.maxAttempts, 1, 5, '重试上限');
  if (attempts.error) errors.maxAttempts = attempts.error;
  const runs = parseIntInRange(draft.maxRuns, 1, 200, '调用预算');
  if (runs.error) errors.maxRuns = runs.error;

  // 阶段校验
  const seenNames = new Map<string, number>();
  const seenIds = new Map<string, number>();
  draft.stages.forEach((stage, index) => {
    let msg: string | undefined;
    const stageName = stage.name.trim();
    if (!stageName) msg = '阶段名称不能为空';
    else if (stageName.length > STAGE_NAME_MAX) msg = `阶段名称最多 ${STAGE_NAME_MAX} 个字符`;
    else if (seenNames.has(stageName.toLowerCase())) {
      msg = `阶段名称「${stageName}」与第 ${(seenNames.get(stageName.toLowerCase()) ?? 0) + 1} 个阶段重复`;
    }
    if (stageName) seenNames.set(stageName.toLowerCase(), index);
    if (!msg) {
      if (stage.id && !STAGE_ID_RE.test(stage.id)) msg = '阶段 ID 需为小写字母、数字、下划线或连字符';
      else if (stage.id && seenIds.has(stage.id)) msg = `阶段 ID「${stage.id}」与第 ${(seenIds.get(stage.id) ?? 0) + 1} 个阶段重复`;
      if (stage.id) seenIds.set(stage.id, index);
    }
    if (!msg && !COLOR_RE.test(stage.color)) msg = '阶段颜色需为 #RRGGBB 格式';
    if (!msg && (stage.description ?? '').length > STAGE_DESCRIPTION_MAX) {
      msg = `阶段说明最多 ${STAGE_DESCRIPTION_MAX} 个字符`;
    }
    if (!msg && stage.agentId) {
      if (!known.has(stage.agentId)) msg = '指定的 Agent 不存在，请重新选择';
      else if (!pool.includes(stage.agentId)) msg = `负责人「${known.get(stage.agentId)?.name ?? stage.agentId}」不在看板的参与 Agent 中`;
    }
    if (msg) stageErrors[index] = msg;
  });

  // 语义顺序：讨论 → 规划 → 执行 → [验收] → [测试] → 完成 → 取消
  const kinds = draft.stages.map((s) => s.kind);
  const n = kinds.length;
  if (n < 5) {
    orderError = '阶段数量不足：至少需要「讨论、规划、执行、已完成、已取消」5 个阶段，验收与测试为可选的附加阶段';
  } else if (kinds[0] !== 'discussion' || kinds[n - 2] !== 'done' || kinds[n - 1] !== 'cancelled') {
    orderError = '阶段顺序必须为：讨论 → 待执行（规划）→ 执行中 → [验收] → [测试] → 已完成 → 已取消，且最后两个阶段固定为「已完成」「已取消」';
  } else {
    const middle = kinds.slice(1, n - 2);
    const expected = KIND_ORDER.filter((k) => middle.includes(k));
    if (
      !middle.includes('planning') ||
      !middle.includes('execution') ||
      middle.length !== expected.length ||
      middle.some((k, i) => k !== expected[i])
    ) {
      orderError =
        '中间阶段顺序不正确：规划与执行必须存在且顺序固定，验收（review）与测试（testing）为可选阶段并需按此先后排列';
    }
  }

  const errorCount = Object.keys(errors).length + Object.keys(stageErrors).length + (orderError ? 1 : 0);
  return { ok: errorCount === 0, errors, stageErrors, orderError, count: errorCount };
}

function toPayload(draft: BoardDraft): BoardPayload {
  const stages: BoardStagePayload[] = draft.stages.map((s) => {
    const item: BoardStagePayload = {
      name: s.name.trim(),
      color: s.color,
      kind: s.kind,
      description: (s.description ?? '').trim(),
      agentId: s.agentId || null,
      autoAdvance: isTerminalKind(s.kind) ? false : s.autoAdvance,
    };
    if (s.id) item.id = s.id;
    return item;
  });
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    icon: draft.icon.trim() || '🧭',
    color: draft.color,
    autoFlow: draft.autoFlow,
    agentIds: draft.agentIds,
    coordinatorAgentId: draft.coordinatorAgentId,
    maxSteps: Number(draft.maxSteps),
    maxAttempts: Number(draft.maxAttempts),
    maxRuns: Number(draft.maxRuns),
    stages,
  };
}

function sortByCanonicalOrder(stages: DraftStage[]): DraftStage[] {
  const rank = (k: StageKind) => KIND_ORDER.indexOf(k);
  return [...stages].sort((a, b) => rank(a.kind) - rank(b.kind));
}

export interface BoardManagerDrawerProps {
  open: boolean;
  onClose: () => void;
  agents: Agent[];
  initialBoardId?: string | null;
  /** 看板列表发生增删改或默认值变化后回调（已是最新列表） */
  onBoardsChanged: (boards: Board[], meta?: { createdId?: string }) => void;
}

export function BoardManagerDrawer({ open, onClose, agents, initialBoardId, onBoardsChanged }: BoardManagerDrawerProps) {
  const toast = useToast();
  const [list, setList] = useState<Board[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [draft, setDraft] = useState<BoardDraft | null>(null);
  const [baseline, setBaseline] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const agentsRef = agents;

  const mode: 'new' | 'edit' = target === 'new' ? 'new' : 'edit';
  const editingBoard = useMemo(
    () => (mode === 'edit' && target ? list.find((b) => b.id === target) ?? null : null),
    [list, mode, target],
  );
  const dirty = draft !== null && JSON.stringify(draft) !== baseline;

  const validation = useMemo(
    () => (draft ? validateDraft(draft, agents, list, mode === 'edit' ? target : null) : null),
    [agents, draft, list, mode, target],
  );

  const makeDraft = useCallback(
    (id: string, boards: Board[], agentList: Agent[]): BoardDraft => {
      if (id === 'new') return createEmptyDraft(agentList);
      const board = boards.find((b) => b.id === id);
      return board ? fromBoard(board) : createEmptyDraft(agentList);
    },
    [],
  );

  const applyTarget = useCallback((id: string, boards: Board[], agentList: Agent[]) => {
    const next = makeDraft(id, boards, agentList);
    setTarget(id);
    setDraft(next);
    setBaseline(JSON.stringify(next));
    setAttempted(false);
    setSaveError(null);
    setExpanded(new Set());
  }, [makeDraft]);

  // 打开时加载最新看板列表，并定位到初始看板
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setListError(null);
    setSaveError(null);
    setAttempted(false);
    setDeleteOpen(false);
    setDeleteError(null);
    setDiscardTarget(null);
    setExpanded(new Set());
    setListLoading(true);
    (async () => {
      let boards: Board[] = [];
      try {
        const res = await api.listBoards();
        boards = res.boards;
        if (cancelled) return;
        setList(boards);
        setListError(null);
      } catch (e) {
        if (cancelled) return;
        setListError(errMsg(e, '加载看板列表失败'));
      } finally {
        if (!cancelled) setListLoading(false);
      }
      if (cancelled) return;
      const wanted =
        initialBoardId && boards.some((b) => b.id === initialBoardId)
          ? initialBoardId
          : boards.find((b) => b.isDefault)?.id ?? boards[0]?.id ?? 'new';
      applyTarget(wanted, boards, agentsRef);
    })();
    return () => {
      cancelled = true;
    };
    // 仅在打开/初始看板变化时重新加载；agents 通过 ref 读取，避免聊天刷新触发重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialBoardId]);

  // 新建草稿时若 Agent 列表后到，补全默认勾选
  useEffect(() => {
    if (!open || target !== 'new' || !draft) return;
    if (agents.length === 0 || draft.agentIds.length > 0) return;
    const fresh = createEmptyDraft(agents);
    setDraft(fresh);
    setBaseline(JSON.stringify(fresh));
  }, [agents, draft, open, target]);

  const deleteBlockReason = useMemo(() => {
    if (!editingBoard) return null;
    if (editingBoard.builtin) return '内置默认看板不可删除，可修改其阶段、Agent 与预算。';
    if (editingBoard.isDefault) return '默认看板不可删除，请先将其他看板设为默认。';
    if ((editingBoard.taskCount ?? 0) > 0) {
      return `看板内还有 ${editingBoard.taskCount} 个任务，请先迁移或删除这些任务后再删除看板。`;
    }
    return null;
  }, [editingBoard]);

  const requestClose = () => {
    if (saving || deleting) return;
    if (dirty) {
      setDiscardTarget('__close__');
      return;
    }
    onClose();
  };

  const requestSelect = (id: string) => {
    if (id === target) return;
    if (saving || deleting) return;
    if (dirty) {
      setDiscardTarget(id);
      return;
    }
    applyTarget(id, list, agents);
  };

  const confirmDiscard = () => {
    const next = discardTarget;
    setDiscardTarget(null);
    if (!next) return;
    if (next === '__close__') {
      onClose();
      return;
    }
    applyTarget(next, list, agents);
  };

  const refreshFromServer = async (meta?: { createdId?: string }): Promise<Board[] | null> => {
    try {
      const res = await api.listBoards();
      setList(res.boards);
      setListError(null);
      onBoardsChanged(res.boards, meta);
      return res.boards;
    } catch (e) {
      toast.error(errMsg(e, '刷新看板列表失败，请点击列表上方的刷新重试'));
      return null;
    }
  };

  /** 切换目标，同时清理所有输入状态 */
  const applyDraft = (id: string, next: BoardDraft) => {
    setTarget(id);
    setDraft(next);
    setBaseline(JSON.stringify(next));
    setAttempted(false);
    setSaveError(null);
    setExpanded(new Set());
  };

  const handleSave = async () => {
    if (!draft || saving || deleting) return;
    if (!validation || !validation.ok) {
      setAttempted(true);
      setSaveError(null);
      toast.error('请先修正表单中标红的问题');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const payload = toPayload(draft);
      if (mode === 'new') {
        const res = await api.createBoard(payload);
        toast.success(`已创建看板「${res.board.name}」`);
        const boards = (await refreshFromServer({ createdId: res.board.id })) ?? [...list, res.board];
        const fresh = boards.find((b) => b.id === res.board.id) ?? res.board;
        applyDraft(fresh.id, fromBoard(fresh));
      } else if (target) {
        const res = await api.updateBoard(target, payload);
        toast.success(`已保存看板「${res.board.name}」`);
        const boards = await refreshFromServer();
        const fresh = boards?.find((b) => b.id === res.board.id) ?? res.board;
        applyDraft(fresh.id, fromBoard(fresh));
      }
      setAttempted(false);
    } catch (e) {
      const msg = errMsg(e, mode === 'new' ? '创建看板失败' : '保存看板失败');
      setSaveError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingBoard || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteBoard(editingBoard.id);
      toast.success(`已删除看板「${editingBoard.name}」`);
      setDeleteOpen(false);
      const boards = (await refreshFromServer()) ?? list.filter((b) => b.id !== editingBoard.id);
      const next = boards.find((b) => b.isDefault)?.id ?? boards[0]?.id ?? 'new';
      applyTarget(next, boards, agents);
    } catch (e) {
      const msg = errMsg(e, '删除看板失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleting(false);
    }
  };

  const handleSetDefault = async () => {
    if (!editingBoard || settingDefault) return;
    setSettingDefault(true);
    try {
      const res = await api.setDefaultBoard(editingBoard.id);
      toast.success(`已将「${res.board.name}」设为默认看板`);
      const boards = (await refreshFromServer()) ?? list.map((b) => ({ ...b, isDefault: b.id === res.board.id }));
      setList(boards);
    } catch (e) {
      toast.error(errMsg(e, '设为默认看板失败'));
    } finally {
      setSettingDefault(false);
    }
  };

  const patch = (updater: (d: BoardDraft) => BoardDraft) => {
    setDraft((d) => (d ? updater(d) : d));
  };

  const toggleAgent = (agentId: string) => {
    patch((d) => {
      const has = d.agentIds.includes(agentId);
      if (has && d.agentIds.length <= 1) {
        toast.info('看板至少需要保留一个 Agent');
        return d;
      }
      const agentIds = has ? d.agentIds.filter((x) => x !== agentId) : [...d.agentIds, agentId];
      let coordinatorAgentId = d.coordinatorAgentId;
      if (has && coordinatorAgentId === agentId) {
        const remaining = agentIds.filter((id) => agents.some((a) => a.id === id));
        coordinatorAgentId = remaining[0] ?? '';
      }
      if (!has && !coordinatorAgentId) coordinatorAgentId = agentId;
      return { ...d, agentIds, coordinatorAgentId };
    });
  };

  const updateStage = (index: number, p: Partial<DraftStage>) => {
    patch((d) => ({ ...d, stages: d.stages.map((s, i) => (i === index ? { ...s, ...p } : s)) }));
  };

  const changeStageKind = (index: number, kind: StageKind) => {
    patch((d) => {
      const current = d.stages[index];
      if (!current || current.kind === kind) return d;
      const otherIndex = d.stages.findIndex((s, i) => i !== index && s.kind === kind);
      if (otherIndex >= 0) {
        const other = d.stages[otherIndex];
        const stages = d.stages.map((s, i) => {
          if (i === index) {
            return {
              ...s,
              kind,
              autoAdvance: isTerminalKind(kind) ? false : other.autoAdvance,
              ...(isTerminalKind(kind) ? { agentId: null } : {}),
            };
          }
          if (i === otherIndex) {
            return {
              ...s,
              kind: current.kind,
              autoAdvance: isTerminalKind(current.kind) ? false : current.autoAdvance,
              ...(isTerminalKind(current.kind) ? { agentId: null } : {}),
            };
          }
          return s;
        });
        return { ...d, stages };
      }
      const patchStage: Partial<DraftStage> = { kind };
      if (isTerminalKind(kind)) {
        patchStage.autoAdvance = false;
        patchStage.agentId = null;
      }
      return { ...d, stages: d.stages.map((s, i) => (i === index ? { ...s, ...patchStage } : s)) };
    });
  };

  const moveStage = (index: number, delta: number) => {
    const to = index + delta;
    patch((d) => {
      if (to < 0 || to >= d.stages.length) return d;
      const stages = [...d.stages];
      [stages[index], stages[to]] = [stages[to], stages[index]];
      return { ...d, stages };
    });
    // 展开状态跟随阶段移动
    setExpanded((prev) => {
      if (!prev.has(index)) return prev;
      const next = new Set(prev);
      next.delete(index);
      if (to >= 0 && to < (draft?.stages.length ?? 0)) next.add(to);
      return next;
    });
  };

  const removeStage = (index: number) => {
    patch((d) => {
      if (d.stages.length <= 5) return d;
      return { ...d, stages: d.stages.filter((_, i) => i !== index) };
    });
    setExpanded((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<number>();
      prev.forEach((i) => {
        if (i < index) next.add(i);
        else if (i > index) next.add(i - 1);
      });
      return next;
    });
  };

  const addStage = (kind: StageKind) => {
    patch((d) => {
      if (d.stages.some((s) => s.kind === kind)) return d;
      const meta = STAGE_KIND_MAP[kind];
      const stage: DraftStage = {
        id: '',
        name: meta.label,
        description: meta.hint,
        agentId: null,
        autoAdvance: kind === 'testing',
        kind,
        color: meta.color,
      };
      const doneIdx = d.stages.findIndex((s) => s.kind === 'done');
      const stages = [...d.stages];
      stages.splice(doneIdx >= 0 ? doneIdx : stages.length, 0, stage);
      return { ...d, stages };
    });
  };

  const fixOrder = () => {
    patch((d) => ({ ...d, stages: sortByCanonicalOrder(d.stages) }));
    setExpanded(new Set());
  };

  const toggleExpanded = (index: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const showErrors = attempted;
  const errors = validation?.errors ?? {};
  const stageErrors = attempted ? validation?.stageErrors ?? {} : {};
  const orderError = attempted ? validation?.orderError ?? null : null;

  const missingKinds = draft ? ADDABLE_KINDS.filter((k) => !draft.stages.some((s) => s.kind === k)) : [];
  const addMenuItems: MenuItem[] = missingKinds.map((kind) => {
    const meta = STAGE_KIND_MAP[kind];
    return {
      key: kind,
      label: `添加「${meta.label}」阶段`,
      icon: <span className="wf-kind-dot" style={{ background: meta.color }} aria-hidden="true" />,
      onSelect: () => addStage(kind),
    };
  });

  const coordinatorOptions = draft
    ? agents.filter((a) => draft.agentIds.includes(a.id))
    : [];
  const coordinatorMissing = mode === 'edit' && draft?.coordinatorAgentId && !coordinatorOptions.some((a) => a.id === draft.coordinatorAgentId);

  const expandAll = () => {
    if (!draft) return;
    setExpanded(new Set(draft.stages.map((_, i) => i)));
  };
  const collapseAll = () => setExpanded(new Set());

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      width={900}
      title="管理看板"
      subtitle="自定义阶段、角色与自动流转预算 · 保存后立即生效"
      bodyClassName="wf-bm-body"
      ariaLabel="管理看板"
    >
      <aside className="wf-bm-side" aria-label="看板列表">
        <div className="wf-bm-side-head">
          <span className="wf-bm-side-title">全部看板</span>
          <span className="wf-bm-side-count">{list.length}</span>
          <IconButton
            label="刷新看板列表"
            variant="ghost"
            size="sm"
            className="wf-bm-side-refresh"
            disabled={saving || deleting || listLoading}
            loading={listLoading}
            onClick={() => {
              setListLoading(true);
              void api
                .listBoards()
                .then((res) => {
                  setList(res.boards);
                  setListError(null);
                  onBoardsChanged(res.boards);
                  // 当前草稿若未修改，同步最新服务端数据
                  if (!dirty) {
                    const wanted = target && (target === 'new' || res.boards.some((b) => b.id === target))
                      ? target
                      : res.boards.find((b) => b.isDefault)?.id ?? res.boards[0]?.id ?? 'new';
                    applyTarget(wanted, res.boards, agents);
                  }
                })
                .catch((e) => {
                  setListError(errMsg(e, '加载看板列表失败'));
                  toast.error(errMsg(e, '加载看板列表失败'));
                })
                .finally(() => setListLoading(false));
            }}
          >
            <RefreshCw size={13} />
          </IconButton>
        </div>
        {listError && list.length === 0 ? (
          <div className="wf-bm-side-error">
            <ErrorBanner
              message={listError}
              onRetry={() => {
                setListLoading(true);
                setListError(null);
                void api
                  .listBoards()
                  .then((res) => {
                    setList(res.boards);
                    const wanted = res.boards.find((b) => b.isDefault)?.id ?? res.boards[0]?.id ?? 'new';
                    applyTarget(wanted, res.boards, agents);
                  })
                  .catch((e) => setListError(errMsg(e, '加载看板列表失败')))
                  .finally(() => setListLoading(false));
              }}
            />
          </div>
        ) : listLoading && list.length === 0 ? (
          <div className="wf-bm-list-skeleton" aria-hidden="true">
            <span /><span /><span />
          </div>
        ) : (
          <ul className="wf-bm-list">
            {list.map((b) => (
              <li key={b.id}>
                <button
                  type="button"
                  className={cx('wf-bm-item', mode === 'edit' && target === b.id && 'is-active')}
                  onClick={() => requestSelect(b.id)}
                  title={b.description || b.name}
                  aria-current={mode === 'edit' && target === b.id ? 'true' : undefined}
                >
                  <span className="wf-bm-item-icon" aria-hidden="true">{b.icon || '🧭'}</span>
                  <span className="wf-bm-item-main">
                    <span className="wf-bm-item-name">{b.name}</span>
                    <span className="wf-bm-item-sub">
                      {b.stages.length} 个阶段{b.taskCount !== undefined ? ` · ${b.taskCount} 个任务` : ''}
                    </span>
                  </span>
                  {(b.isDefault || b.builtin) && (
                    <span className="wf-bm-item-flags" aria-hidden="true">
                      {b.isDefault && <Star size={11} fill="currentColor" />}
                    </span>
                  )}
                </button>
              </li>
            ))}
            {mode === 'new' && (
              <li>
                <div className="wf-bm-item wf-bm-item-new is-active" aria-current="true">
                  <span className="wf-bm-item-icon" aria-hidden="true">✨</span>
                  <span className="wf-bm-item-main">
                    <span className="wf-bm-item-name">新建看板</span>
                    <span className="wf-bm-item-sub">尚未保存</span>
                  </span>
                </div>
              </li>
            )}
          </ul>
        )}
        {listError && list.length > 0 && (
          <div className="wf-bm-side-error">
            <InlineError message={listError} />
          </div>
        )}
        <div className="wf-bm-side-foot">
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            icon={<Plus size={14} />}
            className="wf-bm-new"
            disabled={saving || deleting}
            onClick={() => requestSelect('new')}
          >
            新建看板
          </Button>
        </div>
      </aside>

      <section className="wf-bm-main" aria-label={mode === 'new' ? '新建看板' : `编辑看板 ${draft?.name ?? ''}`}>
        {!draft ? (
          <div className="wf-bm-placeholder">
            <div className="wf-bm-placeholder-icon" aria-hidden="true">🧭</div>
            <p>{listLoading ? '正在加载看板…' : '从左侧选择一个看板开始编辑，或新建一个看板。'}</p>
          </div>
        ) : (
          <>
            <div className="wf-bm-scroll">
              {mode === 'edit' && editingBoard && (
                <div className="wf-bm-banner">
                  <div className="wf-bm-banner-main">
                    <span className="wf-bm-badge-icon" aria-hidden="true">{editingBoard.icon || '🧭'}</span>
                    <div className="wf-bm-banner-text">
                      <div className="wf-bm-banner-title">
                        <span>{editingBoard.name}</span>
                        {editingBoard.builtin && <Badge variant="neutral">内置</Badge>}
                        {editingBoard.isDefault && <Badge variant="accent" icon={<Star size={10} fill="currentColor" />}>默认</Badge>}
                        <Badge variant="outline">{editingBoard.taskCount ?? 0} 个任务</Badge>
                      </div>
                      <div className="wf-bm-banner-sub">
                        修改会即时写入数据；正在运行中的任务会在当前步骤结束后按新配置继续。
                      </div>
                    </div>
                  </div>
                  <div className="wf-bm-banner-actions">
                    {!editingBoard.isDefault && (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Star size={13} />}
                        loading={settingDefault}
                        disabled={saving || deleting || editingBoard.builtin}
                        onClick={() => void handleSetDefault()}
                      >
                        设为默认
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="danger-ghost"
                      icon={<Trash2 size={13} />}
                      disabled={saving || deleting || !!deleteBlockReason}
                      title={deleteBlockReason ?? '删除该看板'}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteOpen(true);
                      }}
                    >
                      删除
                    </Button>
                  </div>
                  {deleteBlockReason && (
                    <div className="wf-bm-delete-note">
                      <Info size={13} aria-hidden="true" />
                      <span>{deleteBlockReason}</span>
                    </div>
                  )}
                </div>
              )}
              {mode === 'new' && (
                <div className="wf-bm-banner wf-bm-banner-new">
                  <div className="wf-bm-banner-main">
                    <span className="wf-bm-badge-icon" aria-hidden="true">✨</span>
                    <div className="wf-bm-banner-text">
                      <div className="wf-bm-banner-title">
                        <span>新建看板</span>
                        <Badge variant="accent">草稿</Badge>
                      </div>
                      <div className="wf-bm-banner-sub">
                        为不同类型的任务配置专属流水线。创建后可在新建任务时选择该看板。
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {attempted && validation && !validation.ok && (
                <div className="wf-bm-error-summary" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>还有 {validation.count} 项需要修正，已在下面对应位置标红。</span>
                </div>
              )}

              {/* 基本信息 */}
              <section className="wf-bm-section">
                <h3 className="wf-bm-section-title">
                  <SlidersHorizontal size={14} aria-hidden="true" /> 基本信息
                </h3>
                <div className="wf-bm-grid">
                  <div className="wf-bm-field wf-bm-field-name">
                    <label className="field-label" htmlFor="wf-bm-name">
                      看板名称 <span className="field-required">*</span>
                    </label>
                    <Input
                      id="wf-bm-name"
                      value={draft.name}
                      maxLength={BOARD_NAME_MAX}
                      placeholder="例如：内容创作流水线"
                      invalid={showErrors && !!errors.name}
                      onChange={(e) => patch((d) => ({ ...d, name: e.target.value }))}
                    />
                    {showErrors && errors.name ? (
                      <InlineError message={errors.name} />
                    ) : (
                      <span className="field-hint">最多 {BOARD_NAME_MAX} 个字符，不可与已有看板重名</span>
                    )}
                  </div>
                  <div className="wf-bm-field wf-bm-field-icon">
                    <label className="field-label" htmlFor="wf-bm-icon">
                      图标
                    </label>
                    <div className="wf-icon-picker">
                      <Input
                        id="wf-bm-icon"
                        className="wf-icon-input"
                        value={draft.icon}
                        maxLength={BOARD_ICON_MAX}
                        placeholder="🧭"
                        aria-label="看板图标（可输入 Emoji）"
                        onChange={(e) => patch((d) => ({ ...d, icon: e.target.value }))}
                      />
                      <div className="wf-icon-presets" role="group" aria-label="常用图标">
                        {ICON_PRESETS.map((ic) => (
                          <button
                            key={ic}
                            type="button"
                            className={cx('wf-icon-preset', draft.icon === ic && 'is-active')}
                            aria-label={`使用图标 ${ic}`}
                            aria-pressed={draft.icon === ic}
                            onClick={() => patch((d) => ({ ...d, icon: ic }))}
                          >
                            {ic}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="wf-bm-field">
                  <label className="field-label" htmlFor="wf-bm-desc">
                    简介
                  </label>
                  <Textarea
                    id="wf-bm-desc"
                    rows={2}
                    value={draft.description}
                    maxLength={BOARD_DESC_MAX}
                    placeholder="说明这个看板适用于哪类任务（选填）"
                    onChange={(e) => patch((d) => ({ ...d, description: e.target.value }))}
                  />
                  <span className="field-hint">展示在新建任务弹窗中，帮助选择正确的看板</span>
                </div>
                <div className="wf-bm-field">
                  <span className="field-label">看板颜色</span>
                  <div className="wf-color-row">
                    <div className="wf-color-swatches" role="group" aria-label="看板颜色">
                      {BOARD_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          className={cx('wf-swatch', draft.color.toLowerCase() === c.toLowerCase() && 'is-active')}
                          style={{ background: c }}
                          aria-label={`选择颜色 ${c}`}
                          aria-pressed={draft.color.toLowerCase() === c.toLowerCase()}
                          onClick={() => patch((d) => ({ ...d, color: c }))}
                        >
                          {draft.color.toLowerCase() === c.toLowerCase() && <Check size={12} aria-hidden="true" />}
                        </button>
                      ))}
                    </div>
                    <label className="wf-color-custom" title="自定义颜色">
                      <input
                        type="color"
                        value={/^#[0-9a-fA-F]{6}$/.test(draft.color) ? draft.color : '#6c8cff'}
                        aria-label="自定义看板颜色"
                        onChange={(e) => patch((d) => ({ ...d, color: e.target.value }))}
                      />
                      <span className="wf-color-value">{draft.color}</span>
                    </label>
                  </div>
                  {showErrors && errors.color && <InlineError message={errors.color} />}
                </div>
                <div className="wf-bm-toggle-row">
                  <div className="wf-bm-toggle-text">
                    <div className="wf-bm-toggle-title">新建任务时默认开启自动流转</div>
                    <div className="wf-bm-toggle-hint">
                      开启后，新任务默认自动进入「规划 → 执行 → 验收 → 测试」；仍可在新建任务时单独关闭。关闭时任务从「讨论中」开始，由你手动启动。
                    </div>
                  </div>
                  <Switch
                    label="新建任务时默认开启自动流转"
                    checked={draft.autoFlow}
                    onChange={(next) => patch((d) => ({ ...d, autoFlow: next }))}
                  />
                </div>
              </section>

              {/* 阶段配置 */}
              <section className="wf-bm-section">
                <div className="wf-bm-section-head">
                  <div>
                    <h3 className="wf-bm-section-title">阶段配置</h3>
                    <p className="wf-bm-section-desc">
                      看板列即阶段。每个阶段有固定的语义类型，决定自动流转时执行什么动作；顺序遵循
                      <span className="wf-mono"> 讨论 → 规划 → 执行 → [验收] → [测试] → 完成 → 取消</span>。
                    </p>
                  </div>
                  <div className="wf-bm-section-actions">
                    {expanded.size > 0 ? (
                      <Button size="sm" variant="ghost" onClick={collapseAll}>
                        收起全部
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" onClick={expandAll}>
                        展开全部设置
                      </Button>
                    )}
                    {missingKinds.length > 0 ? (
                      <Menu
                        label="添加阶段"
                        icon={<Plus size={14} />}
                        variant="secondary"
                        size="sm"
                        align="right"
                        items={addMenuItems}
                      />
                    ) : (
                      <Button size="sm" variant="secondary" icon={<Plus size={14} />} disabled title="7 类语义阶段已全部启用">
                        添加阶段
                      </Button>
                    )}
                  </div>
                </div>

                {orderError && (
                  <div className="callout callout-danger wf-order-error" role="alert">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <div className="callout-body">
                      <div className="callout-title">阶段顺序需要调整</div>
                      <div className="callout-sub">{orderError}</div>
                      <div className="wf-order-error-actions">
                        <Button size="sm" variant="secondary" onClick={fixOrder}>
                          按语义规范排序
                        </Button>
                      </div>
                    </div>
                  </div>
                )}

                <ol className="wf-stage-list">
                  {draft.stages.map((stage, index) => (
                    <StageRow
                      key={`${stage.kind}-${index}`}
                      stage={stage}
                      index={index}
                      total={draft.stages.length}
                      agents={agents}
                      poolIds={draft.agentIds}
                      expanded={expanded.has(index)}
                      error={stageErrors[index]}
                      onToggleExpand={() => toggleExpanded(index)}
                      onUpdate={(p) => updateStage(index, p)}
                      onKindChange={(kind) => changeStageKind(index, kind)}
                      onMove={(delta) => moveStage(index, delta)}
                      onRemove={() => removeStage(index)}
                    />
                  ))}
                </ol>
                <p className="wf-bm-hint">
                  <Info size={13} aria-hidden="true" />
                  <span>
                    关闭「自动流转」的阶段相当于人工确认门：流程到达该阶段时会暂停，等待你在任务面板中点击「继续」。终态阶段（已完成 / 已取消）不会继续流转。
                  </span>
                </p>
              </section>

              {/* Agent 与总控 */}
              <section className="wf-bm-section">
                <h3 className="wf-bm-section-title">
                  <Users size={14} aria-hidden="true" /> 参与的 Agent 与总控
                </h3>
                <div className="wf-bm-field">
                  <label className="field-label" htmlFor="wf-bm-coordinator">
                    总控 Agent <span className="field-required">*</span>
                  </label>
                  <Select
                    id="wf-bm-coordinator"
                    value={draft.coordinatorAgentId}
                    invalid={showErrors && !!errors.coordinator}
                    onChange={(e) => patch((d) => ({ ...d, coordinatorAgentId: e.target.value }))}
                  >
                    <option value="">请选择总控 Agent</option>
                    {coordinatorOptions.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.icon} {a.name}{a.enabled === false ? '（已停用）' : ''}
                      </option>
                    ))}
                    {coordinatorMissing && (
                      <option value={draft.coordinatorAgentId}>
                        {draft.coordinatorAgentId}（不在参与列表中，请重新选择）
                      </option>
                    )}
                  </Select>
                  {showErrors && errors.coordinator ? (
                    <InlineError message={errors.coordinator} />
                  ) : (
                    <span className="field-hint">负责拆解计划、分派步骤与验收协调，必须属于下方勾选的参与 Agent</span>
                  )}
                </div>
                <div className="wf-bm-field">
                  <div className="wf-bm-field-head">
                    <span className="field-label">
                      参与的 Agent <span className="field-required">*</span>
                    </span>
                    <span className="wf-bm-count">已选 {draft.agentIds.length} / {agents.length}</span>
                  </div>
                  {agents.length === 0 ? (
                    <div className="callout callout-warn">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <div className="callout-body">
                        <div className="callout-title">还没有任何 Agent</div>
                        <div className="callout-sub">请先前往「Agent」页面创建至少一个 Agent，再回来配置看板。</div>
                      </div>
                    </div>
                  ) : (
                    <div className="wf-pool" role="group" aria-label="参与的 Agent">
                      {agents.map((agent) => {
                        const checked = draft.agentIds.includes(agent.id);
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            className={cx('wf-pool-item', checked && 'is-checked', agent.enabled === false && 'is-disabled')}
                            onClick={() => toggleAgent(agent.id)}
                          >
                            <AgentTile icon={agent.icon} color={agent.color} size="xs" />
                            <span className="wf-pool-name">{agent.name}</span>
                            {agent.enabled === false && <span className="wf-pool-tag">已停用</span>}
                            <span className="wf-pool-check" aria-hidden="true">{checked && <Check size={12} />}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {showErrors && errors.agentIds && <InlineError message={errors.agentIds} />}
                  <span className="field-hint">
                    只有勾选的 Agent 才能被指定为阶段负责人，也才会出现在新建任务与任务面板的 Agent 选择中
                  </span>
                </div>
              </section>

              {/* 流转预算 */}
              <section className="wf-bm-section">
                <h3 className="wf-bm-section-title">
                  <Info size={14} aria-hidden="true" /> 流转预算
                </h3>
                <div className="wf-budget-grid">
                  <div className="wf-bm-field">
                    <label className="field-label" htmlFor="wf-bm-maxSteps">
                      步骤上限 <span className="field-required">*</span>
                    </label>
                    <Input
                      id="wf-bm-maxSteps"
                      className="wf-num-input"
                      type="number"
                      min={1}
                      max={30}
                      step={1}
                      inputMode="numeric"
                      value={draft.maxSteps}
                      invalid={(showErrors && !!errors.maxSteps) || (!!draft.maxSteps && (Number(draft.maxSteps) < 1 || Number(draft.maxSteps) > 30))}
                      onChange={(e) => patch((d) => ({ ...d, maxSteps: e.target.value }))}
                    />
                    {showErrors && errors.maxSteps ? (
                      <InlineError message={errors.maxSteps} />
                    ) : (
                      <span className="field-hint">1–30，单次流转最多执行的步骤数</span>
                    )}
                  </div>
                  <div className="wf-bm-field">
                    <label className="field-label" htmlFor="wf-bm-maxAttempts">
                      单步重试上限 <span className="field-required">*</span>
                    </label>
                    <Input
                      id="wf-bm-maxAttempts"
                      className="wf-num-input"
                      type="number"
                      min={1}
                      max={5}
                      step={1}
                      inputMode="numeric"
                      value={draft.maxAttempts}
                      invalid={(showErrors && !!errors.maxAttempts) || (!!draft.maxAttempts && (Number(draft.maxAttempts) < 1 || Number(draft.maxAttempts) > 5))}
                      onChange={(e) => patch((d) => ({ ...d, maxAttempts: e.target.value }))}
                    />
                    {showErrors && errors.maxAttempts ? (
                      <InlineError message={errors.maxAttempts} />
                    ) : (
                      <span className="field-hint">1–5，同一步骤连续失败后的最大尝试次数</span>
                    )}
                  </div>
                  <div className="wf-bm-field">
                    <label className="field-label" htmlFor="wf-bm-maxRuns">
                      模型调用预算 <span className="field-required">*</span>
                    </label>
                    <Input
                      id="wf-bm-maxRuns"
                      className="wf-num-input"
                      type="number"
                      min={1}
                      max={200}
                      step={1}
                      inputMode="numeric"
                      value={draft.maxRuns}
                      invalid={(showErrors && !!errors.maxRuns) || (!!draft.maxRuns && (Number(draft.maxRuns) < 1 || Number(draft.maxRuns) > 200))}
                      onChange={(e) => patch((d) => ({ ...d, maxRuns: e.target.value }))}
                    />
                    {showErrors && errors.maxRuns ? (
                      <InlineError message={errors.maxRuns} />
                    ) : (
                      <span className="field-hint">1–200，规划、步骤与验收的模型调用总次数上限</span>
                    )}
                  </div>
                </div>
                <p className="wf-bm-hint">
                  <Info size={13} aria-hidden="true" />
                  <span>
                    达到步骤上限或调用预算时流程会自动暂停并保留现场，你可以调整后点击「继续」恢复，不会丢失已完成的步骤。
                  </span>
                </p>
              </section>

              {saveError && (
                <div className="wf-bm-save-error">
                  <ErrorBanner message={saveError} />
                </div>
              )}
            </div>

            <footer className="wf-bm-foot">
              <span className={cx('wf-bm-foot-note', dirty && 'is-dirty')} role="status">
                {mode === 'new'
                  ? dirty
                    ? '有未保存的修改'
                    : '填写信息并创建看板'
                  : dirty
                    ? '有未保存的修改'
                    : '所有修改已保存'}
              </span>
              <Button variant="secondary" onClick={requestClose} disabled={saving || deleting}>
                取消
              </Button>
              <Button
                variant="primary"
                icon={<Check size={15} />}
                loading={saving}
                disabled={deleting || (mode === 'edit' && !dirty)}
                onClick={() => void handleSave()}
              >
                {mode === 'new' ? '创建看板' : '保存修改'}
              </Button>
            </footer>
          </>
        )}
      </section>

      <ConfirmDialog
        open={discardTarget !== null}
        title="放弃未保存的修改？"
        description={
          discardTarget === '__close__'
            ? '当前看板有尚未保存的修改，关闭后这些修改将会丢失。'
            : '当前看板有尚未保存的修改，切换后这些修改将会丢失。'
        }
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        danger
        onConfirm={confirmDiscard}
        onClose={() => setDiscardTarget(null)}
      />

      <ConfirmDialog
        open={deleteOpen && !!editingBoard}
        title={editingBoard ? `删除看板「${editingBoard.name}」？` : '删除看板？'}
        description="删除后不可恢复。看板中的任务不会被删除，但需要先迁移或删除看板内任务后才能删除看板。"
        confirmLabel="删除看板"
        danger
        loading={deleting}
        error={deleteError}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (deleting) return;
          setDeleteOpen(false);
          setDeleteError(null);
        }}
      />
    </Drawer>
  );
}

interface StageRowProps {
  stage: DraftStage;
  index: number;
  total: number;
  agents: Agent[];
  poolIds: string[];
  expanded: boolean;
  error?: string;
  onToggleExpand: () => void;
  onUpdate: (patch: Partial<DraftStage>) => void;
  onKindChange: (kind: StageKind) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
}

function StageRow({
  stage,
  index,
  total,
  agents,
  poolIds,
  expanded,
  error,
  onToggleExpand,
  onUpdate,
  onKindChange,
  onMove,
  onRemove,
}: StageRowProps) {
  const meta = STAGE_KIND_MAP[stage.kind];
  const terminal = isTerminalKind(stage.kind);
  const stageLabel = stage.name.trim() || meta.label;
  const canMoveUp = index > 0;
  const canMoveDown = index < total - 1;
  const canRemove = total > 5;
  const visibleAgents = agents.filter((a) => poolIds.includes(a.id) || a.id === stage.agentId);
  const agentMissing = !!stage.agentId && !visibleAgents.some((a) => a.id === stage.agentId);

  const removeTitle = canRemove
    ? `删除阶段「${stageLabel}」`
    : '至少保留 5 个阶段（讨论、规划、执行、已完成、已取消）';

  return (
    <li className={cx('wf-stage-card', expanded && 'is-open', error && 'is-invalid', terminal && 'is-terminal')}>
      <div className="wf-stage-head">
        <span className="wf-stage-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        <span className="wf-stage-swatch" style={{ background: stage.color }} aria-hidden="true" />
        <Input
          className="wf-stage-name"
          value={stage.name}
          maxLength={STAGE_NAME_MAX}
          placeholder="阶段名称"
          aria-label={`阶段 ${index + 1} 名称`}
          invalid={!!error && !stage.name.trim()}
          onChange={(e) => onUpdate({ name: e.target.value })}
        />
        <Select
          className="wf-stage-kind"
          wrapperClassName="wf-stage-kind-wrap"
          value={stage.kind}
          aria-label={`阶段 ${index + 1} 语义类型`}
          title={`${meta.label}：${meta.hint}`}
          onChange={(e) => onKindChange(e.target.value as StageKind)}
        >
          {STAGE_KINDS.map((k) => (
            <option key={k.key} value={k.key}>
              {k.label}
            </option>
          ))}
        </Select>
        <span
          className={cx('wf-stage-gate-chip', terminal ? 'is-terminal' : stage.autoAdvance ? 'is-auto' : 'is-gate')}
          title={
            terminal
              ? '终态阶段：流程到达后结束'
              : stage.autoAdvance
                ? '自动流转：Agent 完成后自动进入下一阶段'
                : '人工门：到达后暂停，等待你手动继续'
          }
        >
          {terminal ? '终态' : stage.autoAdvance ? '自动' : '人工门'}
        </span>
        <div className="wf-stage-tools">
          <IconButton
            label={`上移阶段「${stageLabel}」`}
            size="sm"
            variant="ghost"
            disabled={!canMoveUp}
            onClick={() => onMove(-1)}
          >
            <ChevronUp size={15} />
          </IconButton>
          <IconButton
            label={`下移阶段「${stageLabel}」`}
            size="sm"
            variant="ghost"
            disabled={!canMoveDown}
            onClick={() => onMove(1)}
          >
            <ChevronDown size={15} />
          </IconButton>
          <IconButton
            label={expanded ? `收起阶段「${stageLabel}」的详细设置` : `展开阶段「${stageLabel}」的详细设置`}
            size="sm"
            variant="ghost"
            active={expanded}
            aria-expanded={expanded}
            onClick={onToggleExpand}
          >
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </IconButton>
          <IconButton
            label={removeTitle}
            title={removeTitle}
            size="sm"
            variant="danger-ghost"
            disabled={!canRemove}
            onClick={onRemove}
          >
            <Trash2 size={14} />
          </IconButton>
        </div>
      </div>

      {error && (
        <div className="wf-stage-error">
          <InlineError message={error} />
        </div>
      )}

      {expanded && (
        <div className="wf-stage-body">
          <div className="wf-stage-grid">
            <div className="wf-bm-field">
              <label className="field-label" htmlFor={`wf-stage-agent-${index}`}>
                负责人 Agent
              </label>
              <Select
                id={`wf-stage-agent-${index}`}
                value={stage.agentId ?? ''}
                invalid={!!error && !!stage.agentId && agentMissing}
                onChange={(e) => onUpdate({ agentId: e.target.value || null })}
              >
                <option value="">不指定 · 由总控 Agent 调度</option>
                {visibleAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.icon} {a.name}{a.enabled === false ? '（已停用）' : ''}
                  </option>
                ))}
                {agentMissing && (
                  <option value={stage.agentId ?? ''}>{stage.agentId}（不可用，请重新选择）</option>
                )}
              </Select>
              <span className="field-hint">
                阶段产出与验收由该 Agent 负责；不指定时由总控 Agent 直接处理
              </span>
            </div>
            <div className="wf-bm-field">
              <span className="field-label">颜色</span>
              <div className="wf-color-row wf-color-row-sm">
                <div className="wf-color-swatches" role="group" aria-label={`阶段「${stageLabel}」颜色`}>
                  {STAGE_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={cx('wf-swatch wf-swatch-sm', stage.color.toLowerCase() === c.toLowerCase() && 'is-active')}
                      style={{ background: c }}
                      aria-label={`设置颜色 ${c}`}
                      aria-pressed={stage.color.toLowerCase() === c.toLowerCase()}
                      onClick={() => onUpdate({ color: c })}
                    >
                      {stage.color.toLowerCase() === c.toLowerCase() && <Check size={10} aria-hidden="true" />}
                    </button>
                  ))}
                </div>
                <label className="wf-color-custom wf-color-custom-sm" title="自定义颜色">
                  <input
                    type="color"
                    value={/^#[0-9a-fA-F]{6}$/.test(stage.color) ? stage.color : '#6c8cff'}
                    aria-label={`自定义阶段「${stageLabel}」颜色`}
                    onChange={(e) => onUpdate({ color: e.target.value })}
                  />
                  <span className="wf-color-value">{stage.color}</span>
                </label>
              </div>
            </div>
            <div className="wf-bm-field wf-bm-field-full">
              <label className="field-label" htmlFor={`wf-stage-desc-${index}`}>
                阶段说明
              </label>
              <Textarea
                id={`wf-stage-desc-${index}`}
                rows={2}
                value={stage.description ?? ''}
                maxLength={STAGE_DESCRIPTION_MAX}
                placeholder={meta.hint}
                onChange={(e) => onUpdate({ description: e.target.value })}
              />
              <span className="field-hint">
                {meta.label}：{meta.hint}。说明会作为流程上下文提供给 Agent，最多 {STAGE_DESCRIPTION_MAX} 个字符。
              </span>
            </div>
            <div className="wf-bm-field wf-bm-field-full">
              <div className="wf-bm-toggle-row wf-bm-toggle-row-compact">
                <div className="wf-bm-toggle-text">
                  <div className="wf-bm-toggle-title">自动流转</div>
                  <div className="wf-bm-toggle-hint">
                    {terminal
                      ? '终态阶段始终不会自动流转，任务在此结束。'
                      : stage.autoAdvance
                        ? '开启：Agent 完成本阶段后自动进入下一阶段；若下一阶段是人工门，则停在下一阶段等待确认。'
                        : '关闭：人工确认门。流程到达本阶段后暂停，由你检查产出后手动点击「继续」。'}
                  </div>
                </div>
                <Switch
                  label={`阶段「${stageLabel}」自动流转`}
                  checked={!terminal && stage.autoAdvance}
                  disabled={terminal}
                  onChange={(next) => onUpdate({ autoAdvance: next })}
                />
              </div>
            </div>
            {stage.id && (
              <div className="wf-stage-id">
                <Bot size={12} aria-hidden="true" />
                <span>阶段 ID：</span>
                <code>{stage.id}</code>
                <span className="wf-stage-id-hint">已有任务的所在列关联此 ID，不可修改</span>
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
