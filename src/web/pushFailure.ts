/**
 * 推送失败分类（纯模块：不依赖 store / fs，便于单测）。
 *
 * 交付时 `git push` 失败的 stderr/stdout 往往混杂了进度行、远端提示与退出信息，
 * 这里按「用户下一步该做什么」把失败归为五类，并给出面向用户可操作的 label / hint：
 * - non-fast-forward：远端分支已有新提交（非快进被拒绝）→ 直接重试交付会重新 fetch 基线并重新合并；
 * - protected：分支保护规则 / 远端策略拒绝 → 重试不会自动解决，需要管理员或专用分支流程；
 * - auth：认证或权限不足 → 修复凭据/权限后重试；
 * - network：网络不可达或连接中断 → 修复网络后重试；
 * - other：兜底（保留原有「修复网络或凭据后重试」的通用表述）。
 *
 * 匹配顺序固定：先 non-fast-forward 与 protected（两者输出里都可能出现 `rejected` 字样，
 * 例如 `! [rejected] … (fetch first)` 与 `! [remote rejected] … (pre-receive hook declined)`），
 * 再 auth，再 network，最后 other。
 */

export type PushFailureKind = 'non-fast-forward' | 'protected' | 'auth' | 'network' | 'other';

export interface PushFailureClass {
  kind: PushFailureKind;
  /** 简短分类名（用于拼接失败文案）。 */
  label: string;
  /** 面向用户的可操作提示。 */
  hint: string;
}

/** 非快进：本地提交无法在远端 tip 之上一路快进（远端有别人的新提交）。 */
const NON_FAST_FORWARD_RE =
  /non-fast-forward|fetch first|\(stale info\)|Updates were rejected because|failed to push some refs.*rejected|\[rejected\].*\(fetch first\)/i;

/** 分支保护 / 远端钩子 / 策略拒绝：重试不会自动解决。 */
const PROTECTED_RE =
  /protected branch|pre-receive hook declined|GH006|GH013|Branch protection|push declined due to|refusing to allow|policy.*reject|deny updating a hidden ref/i;

/** 认证或权限失败。 */
const AUTH_RE =
  /Authentication failed|Permission denied|could not read Username|could not read Password|Invalid username|Invalid token|bad credentials|terminal prompts disabled|403|401|Write access to repository not granted|Repository not found|Host key verification failed|permission to .* denied/i;

/** 网络不可达 / 连接中断 / 传输层失败。 */
const NETWORK_RE =
  /Could not resolve host|unable to access|Failed to connect|Couldn't connect to server|Connection timed out|Connection reset|Operation timed out|The remote end hung up unexpectedly|early EOF|RPC failed|Network is unreachable|SSL|TLS|timed out/i;

const CLASSES: Record<PushFailureKind, PushFailureClass> = {
  'non-fast-forward': {
    kind: 'non-fast-forward',
    label: '远端有新提交',
    hint: '远端分支已有新提交（非快进推送被拒绝）。直接重试交付会重新 fetch 最新基线并重新合并，无需也不应强制推送',
  },
  protected: {
    kind: 'protected',
    label: '分支保护或远端策略拒绝',
    hint: '远端分支保护规则或仓库策略拒绝了本次推送。请联系仓库管理员确认分支保护规则后重试，或改为由有权限的分支流程处理（重试不会自动解决）',
  },
  auth: {
    kind: 'auth',
    label: '认证或权限失败',
    hint: '远端认证或权限不足（凭据、令牌、SSH key 或仓库写权限）。修复凭据/权限后重试即可，本地已保存的结果不会丢失',
  },
  network: {
    kind: 'network',
    label: '网络连接失败',
    hint: '无法连接远端（DNS 解析、代理、连接超时或中断）。修复网络后重试即可，本地已保存的结果不会丢失',
  },
  other: {
    kind: 'other',
    label: '推送失败',
    hint: '请根据错误信息排查后重试；本地已保存的结果不会丢失，重试不会重复合并/提交',
  },
};

/**
 * 按 git push 的 stderr / stdout 判定失败类别。入参可以是截断后的摘要文本：
 * 匹配只依赖关键词，不依赖整段原文。
 */
export function classifyPushFailure(stderr: string, stdout: string): PushFailureClass {
  const text = `${String(stderr ?? '')}\n${String(stdout ?? '')}`;
  if (!text.trim()) return CLASSES.other;
  if (NON_FAST_FORWARD_RE.test(text)) return CLASSES['non-fast-forward'];
  if (PROTECTED_RE.test(text)) return CLASSES.protected;
  if (AUTH_RE.test(text)) return CLASSES.auth;
  if (NETWORK_RE.test(text)) return CLASSES.network;
  return CLASSES.other;
}

export interface PushFailureMessages {
  /** 落盘到 task_deliveries.error 的失败原因（由调用方 clipError 截断）。 */
  error: string;
  /** 作为 failure 事件 detail 的简短文本。 */
  eventDetail: string;
}

/**
 * 根据分类生成推送失败文案。
 * @param cls classifyPushFailure 的结果
 * @param gitDetail git 输出摘要（stderr/stdout 归纳后的短文本）
 * @param saved 本地已保存结果的说明，如「合并结果已保存在本地 master（abc12345）」或「提交已保存在本地分支 master（abc12345）」
 * @param opts.direct direct 模式（推送的是当前分支本身，不存在「重新合并」语义）
 */
export function buildPushFailureMessages(
  cls: PushFailureClass,
  gitDetail: string,
  saved: string,
  opts: { direct?: boolean } = {}
): PushFailureMessages {
  const detail = String(gitDetail ?? '').trim() || 'git push 失败';
  const savedText = String(saved ?? '').trim() || '本地结果已保存';
  const tail = opts.direct ? '不会重复提交' : '不会重复合并';
  switch (cls.kind) {
    case 'non-fast-forward': {
      const headline = '推送被远端拒绝（远端有新提交）';
      const next = opts.direct
        ? '远端分支已有新提交，请先同步远端（例如拉取并整合远端提交）后再重试，不要强制推送'
        : '直接重试交付会重新拉取远端最新基线并重新合并，无需也不应强制推送';
      return {
        error: `${headline}：${detail}。${savedText}，${next}`,
        eventDetail: `${headline}：${detail}\n${savedText}，${next}。`,
      };
    }
    case 'protected': {
      const headline = '推送被远端拒绝（分支保护/远端策略）';
      const advice = '请联系仓库管理员确认分支保护规则后重试，或改为由有权限的分支流程处理（重试不会自动解决）';
      return {
        error: `${headline}：${detail}。${savedText}，${advice}`,
        eventDetail: `${headline}：${detail}\n${savedText}。${advice}。`,
      };
    }
    case 'auth': {
      const headline = `推送失败（${cls.label}）`;
      const advice = `修复凭据或权限后重试即可，${tail}`;
      return {
        error: `${headline}：${detail}。${savedText}，${advice}`,
        eventDetail: `${headline}：${detail}\n${savedText}，${advice}。`,
      };
    }
    case 'network': {
      const headline = `推送失败（${cls.label}）`;
      const advice = `修复网络后重试即可，${tail}`;
      return {
        error: `${headline}：${detail}。${savedText}，${advice}`,
        eventDetail: `${headline}：${detail}\n${savedText}，${advice}。`,
      };
    }
    default:
      // other：保持既有文案不变（兼容既有测试与用户预期）。
      return {
        error: `推送失败：${detail}。${savedText}，修复网络或凭据后重试即可，${tail}`,
        eventDetail: `推送失败：${detail}\n${savedText}，可直接重试。`,
      };
  }
}
