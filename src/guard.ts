import { safeString, sha256, stableStringify } from "./hash";
import { errorDetails, type Logger } from "./log";
import {
  PHASE_RULE,
  diagnosePhase,
  inspectPhaseSource,
  planPhaseCompaction,
} from "./phase";
import type { PhaseCompactionPlan } from "./phase";
import { StateStore } from "./state";
import type { SessionEntry } from "./state";
import type {
  GuardEventLike,
  LogEvent,
  MemoryBaseline,
  MessageLike,
  MessageSnapshot,
  RequestKind,
  RequestSnapshot,
  SystemPartLike,
  SystemPartSnapshot,
} from "./types";

export { sha256, stableStringify };

/** 内置修复规则标识。固定启用、无配置开关。 */
export const MEMORY_RULE = "memory-context-restore";
export const MEMORY_OPEN_TAG = "<memory_context>";
export const MEMORY_CLOSE_TAG = "</memory_context>";

const SYSTEM_EXCERPT_LIMIT = 200;
const MESSAGE_EXCERPT_LIMIT = 120;

export interface Guard {
  /**
   * 处理一次请求 hook。内部错误会被捕获并记录，绝不会向 opencode 抛出。
   * 直接修改 event.system 以完成 mem 修复；phase 逻辑在快照之后修改出站 messages。
   */
  handle(event: GuardEventLike, kind: RequestKind): Promise<void>;
}

export interface GuardDependencies {
  readonly state: StateStore;
  readonly logger: Logger;
  /** 测试可注入时钟，默认 Date.now。 */
  readonly now?: () => number;
}

/**
 * 创建请求守卫。纯逻辑集中在导出的规范化/比对/修复判定函数中，
 * 这里只负责把状态、日志与事件串起来。
 */
export function createGuard(dependencies: GuardDependencies): Guard {
  const { state, logger } = dependencies;
  const now = dependencies.now ?? (() => Date.now());

  return {
    async handle(event, kind) {
      const logs: LogEvent[] = [];
      let sessionID: string | undefined;
      try {
        // 请求判定与提交全程同步，任何日志等待都不能让旧请求回写新状态。
        sessionID = event.sessionID;
        processRequest(event, kind, sessionID, state.getOrCreate(sessionID), logs, now);
      } catch (cause) {
        // 未提交的修复和差异日志一并丢弃，避免误报成功。
        logs.length = 0;
        logs.push({ type: "error", scope: "hook", kind, sessionID, ...errorDetails(cause) });
      }
      await Promise.all(logs.map((record) => writeEvent(logger, record)));
    },
  };
}

function processRequest(
  event: GuardEventLike,
  kind: RequestKind,
  sessionID: string,
  session: SessionEntry,
  logs: LogEvent[],
  now: () => number,
): void {
  // 正常 context 先在同步阶段使旧 donor 失效，再尝试确认新的合法唯一 donor。
  // 这一段位于任何 phase 读取、任何 await 之前：检查抛错或并发交错都不会留下旧 donor。
  if (kind === "context") session.phaseDonor = undefined;
  const messages = event.messages;
  if (kind === "context") {
    try {
      const inspection = inspectPhaseSource(messages);
      if (inspection.kind === "donor") session.phaseDonor = inspection.donor;
    } catch {
      // phase 检查失败保持 donor 失效；不得影响 mem 修复、快照或请求本身。
    }
  }

  const previous = session.last;
  const baseline = session.lastWithMemory;
  let fixed = false;

  let system = event.system;
  let reportNoBaseline = false;
  const memIndexes = findMemoryPartIndexes(system);

  if (memIndexes.length === 0) {
    if (baseline) {
      const plan = planMemoryRestore(system, baseline);
      if (plan.kind === "restore") {
        // 先构造候选数组，出站副本与参照隔离。所有检查成功后再一次性替换。
        system = [...system];
        system.splice(plan.index, 0, structuredClone(plan.part));
        fixed = true;
        logs.push({
          type: "fix",
          rule: MEMORY_RULE,
          sessionID,
          kind,
          index: plan.index,
          memTextLength: plan.part.text.length,
          shape: plan.shape,
        });
      } else {
        logs.push({
          type: "fix-skipped",
          rule: MEMORY_RULE,
          sessionID,
          kind,
          prevKind: previous?.kind ?? null,
          reason: plan.reason,
          ...plan.details,
        });
      }
    } else if (previous && !session.noBaselineReported) {
      // 首条请求只建基线、不记日志。对从未出现过 memory_context 的 session，
      // 这里只提示一次「没有参照」，避免每轮请求都刷同样一行。
      reportNoBaseline = true;
      logs.push({
        type: "fix-skipped",
        rule: MEMORY_RULE,
        sessionID,
        kind,
        prevKind: previous.kind,
        reason: "no-baseline",
        prevLen: system.length,
      });
    }
  } else if (memIndexes.length === 1) {
    if (baseline) {
      const currentIndex = memIndexes[0]!;
      const currentPart = system[currentIndex]!;
      const baselinePart = baseline.parts[baseline.memIndex];
      if (baselinePart && currentPart.text !== baselinePart.text) {
        const charIndex = commonPrefixLength(baselinePart.text, currentPart.text);
        logs.push({
          type: "memory-changed",
          rule: MEMORY_RULE,
          sessionID,
          kind,
          prevKind: previous?.kind ?? null,
          reason: "text",
          prevIndex: baseline.memIndex,
          currIndex: currentIndex,
          prevLength: baselinePart.text.length,
          currLength: currentPart.text.length,
          charIndex,
          prevExcerpt: excerptAround(baselinePart.text, charIndex, SYSTEM_EXCERPT_LIMIT),
          currExcerpt: excerptAround(currentPart.text, charIndex, SYSTEM_EXCERPT_LIMIT),
        });
      } else if (currentIndex !== baseline.memIndex) {
        logs.push({
          type: "memory-changed",
          rule: MEMORY_RULE,
          sessionID,
          kind,
          prevKind: previous?.kind ?? null,
          reason: "index",
          prevIndex: baseline.memIndex,
          currIndex: currentIndex,
          textLength: currentPart.text.length,
        });
      }
    }
  } else {
    // 多于一个 memory_context 时无法确定哪一个是正确前缀，一律只记录不修复。
    // 首条请求只建基线、不记日志，因此这里也要求存在上一条请求。
    if (previous) {
      logs.push({
        type: "fix-skipped",
        rule: MEMORY_RULE,
        sessionID,
        kind,
        prevKind: previous.kind,
        reason: "multiple-memory-parts",
        memPartCount: memIndexes.length,
        memIndexes: memIndexes.slice(0, 8),
        hasBaseline: baseline !== undefined,
      });
    }
  }

  // 先修复再快照：last 表示修复后的最终状态，用于「只追加」监控。
  const current = snapshotRequest(
    { system, messages, model: event.model, agent: event.agent, sessionID },
    kind,
    now(),
  );
  if (previous) {
    const diff = diffRequestSnapshots(previous, current);
    if (diff) {
      logs.push({
        type: "violation",
        sessionID,
        kind,
        prevKind: previous.kind,
        agent: current.agent ?? null,
        model: current.model,
        systemChanged: diff.systemChanged,
        messagesChanged: diff.messagesChanged,
        system: diff.system,
        messages: diff.messages,
        fixed,
      });
    }
  }

  // 自动补回的记忆不作为新参照，尤其不能让情形 B 丢掉原始尾段。
  const nextBaseline = memIndexes.length === 1 ? captureMemory(system, memIndexes[0]!) : baseline;
  const diagnostic = previous && kind === "generate" ? diagnosePhase(messages, session.phaseDonor) : undefined;
  const plan = previous && kind === "compaction" ? planPhaseCompaction(messages, session.phaseDonor) : undefined;

  if (fixed) event.system = system;
  session.last = current;
  session.lastWithMemory = nextBaseline;
  if (reportNoBaseline) session.noBaselineReported = true;

  if (diagnostic && session.lastPhaseDiagnostic !== diagnostic.status) {
    session.lastPhaseDiagnostic = diagnostic.status;
    logs.push({ type: "phase-diagnostic", sessionID, kind, ...diagnostic });
  }
  // phase 的临时提示只进入出站请求，不进入快照。
  if (plan) commitPhase(event, sessionID, plan, logs);
}

function captureMemory(system: SystemPartLike[], memIndex: number): MemoryBaseline | undefined {
  try {
    const parts = structuredClone(system);
    if (hasSharedMemory(parts, new Set())) return undefined;
    return { parts, memIndex };
  } catch {
    // 上游给出了新记忆但无法复制，旧参照也不能继续使用。
    return undefined;
  }
}

/** structuredClone 仍共享底层内存。只遍历副本，避免再次触发上游访问器。 */
function hasSharedMemory(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  if (value instanceof SharedArrayBuffer) return true;
  if (ArrayBuffer.isView(value)) return value.buffer instanceof SharedArrayBuffer;
  seen.add(value);
  if (value instanceof Map || value instanceof Set) {
    for (const entry of value) {
      if (hasSharedMemory(entry, seen)) return true;
    }
    return false;
  }
  return Object.getOwnPropertyNames(value).some((key) =>
    hasSharedMemory(Object.getOwnPropertyDescriptor(value, key)?.value, seen),
  );
}

function commitPhase(
  event: GuardEventLike,
  sessionID: string,
  plan: PhaseCompactionPlan,
  logs: LogEvent[],
): void {
  const kind = "compaction";
  if (plan.kind === "skip") {
    logs.push({
      type: "fix-skipped",
      rule: PHASE_RULE,
      sessionID,
      kind,
      reason: plan.reason,
      ...plan.details,
    });
    return;
  }

  if (!applyPhaseRestore(event, plan)) {
    logs.push({
      type: "fix-skipped",
      rule: PHASE_RULE,
      sessionID,
      kind,
      reason: "history-mismatch",
      messageCount: plan.messageCount,
      taggedPartCount: 0,
      hostShapeOk: false,
      firstMismatchMessageIndex: null,
      firstMismatchPartIndex: null,
      firstMismatchReason: "commit-failed",
    });
    return;
  }

  logs.push({
    type: "fix",
    rule: PHASE_RULE,
    sessionID,
    kind,
    index: plan.messageIndex,
    partIndex: plan.partIndex,
    messageCount: plan.messageCount,
    reminderTextLength: reminderTextLength(plan.part),
    hintAppended: true,
  });
}

/**
 * 只修改本次出站 compaction 的 messages：恢复数组已由 phase 模块基于判定阶段
 * 同一份稳定快照构造，这里只做单次属性赋值，不重新读取 event.messages。
 */
function applyPhaseRestore(
  event: GuardEventLike,
  plan: Extract<PhaseCompactionPlan, { kind: "restore" }>,
): boolean {
  try {
    // 真实 SessionRequest.messages 是可变属性；若事件对象被冻结/属性不可写，
    // 严格模式下会抛错并被下面的 catch 捕获。赋值未抛错即视为提交成功，
    // 不再读取 event.messages，避免 getter/代理产生额外副作用或错误判定。
    event.messages = plan.messages;
    return true;
  } catch {
    return false;
  }
}

function reminderTextLength(part: Record<string, unknown>): number {
  const text = part.text;
  return typeof text === "string" ? text.length : 0;
}

/* -------------------------------------------------------------------------- */
/* 快照与规范化                                                                */
/* -------------------------------------------------------------------------- */

export function snapshotRequest(event: GuardEventLike, kind: RequestKind, at: number): RequestSnapshot {
  return {
    kind,
    agent: event.agent,
    model: snapshotModel(event.model),
    system: event.system.map(snapshotSystemPart),
    messages: event.messages.map(normalizeMessage),
    at,
  };
}

function snapshotModel(model: GuardEventLike["model"]): RequestSnapshot["model"] {
  const base = {
    providerID: safeString(model?.providerID) ?? "",
    id: safeString(model?.id) ?? "",
  };
  const variant = safeString(model?.variant);
  return variant === undefined ? base : { ...base, variant };
}

export function snapshotSystemPart(part: SystemPartLike): SystemPartSnapshot {
  const type = safeString(part?.type) ?? "";
  const text = safeString(part?.text) ?? "";
  const cache = stableStringify(part?.cache);
  return {
    type,
    text,
    cache,
    hash: sha256(`system\u0000${type}\u0000${text}\u0000${cache}`),
  };
}

/** system part 指纹：type + text + cache（排除 metadata）。 */
export function systemPartFingerprint(part: SystemPartLike): string {
  return snapshotSystemPart(part).hash;
}

/**
 * 规范化一条消息。
 *
 * content 允许 string、单个 Part 或 Part 数组；string 与单个 text part
 * 必须得到完全相同的指纹。非文本 part 用键排序后的稳定序列化参与哈希。
 * 消息元素级 metadata 不参与指纹。
 */
export function normalizeMessage(message: MessageLike): MessageSnapshot {
  const role = safeString(message?.role) ?? "unknown";
  const rawParts = contentParts(message?.content);
  const hashes: string[] = [];
  const texts: string[] = [];
  let textLength = 0;

  for (const rawPart of rawParts) {
    const normalized = normalizeContentPart(rawPart);
    hashes.push(normalized.hash);
    textLength += normalized.text.length;
    if (normalized.text.length > 0) texts.push(normalized.text);
  }

  const display = texts.join("\n");
  return {
    role,
    hash: sha256(`message\u0000${role}\u0000${hashes.join("\u0001")}`),
    textLength,
    head: head(display, MESSAGE_EXCERPT_LIMIT),
    tail: tail(display, MESSAGE_EXCERPT_LIMIT),
    partCount: rawParts.length,
  };
}

function contentParts(content: unknown): unknown[] {
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) return content;
  return [content];
}

function normalizeContentPart(rawPart: unknown): { hash: string; text: string } {
  if (typeof rawPart === "string") {
    return textPartNormalized(rawPart);
  }
  if (rawPart && typeof rawPart === "object") {
    const part = rawPart as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string") {
      return textPartNormalized(part.text);
    }
  }
  return {
    hash: sha256(`part\u0000${stableStringify(rawPart)}`),
    text: "",
  };
}

function textPartNormalized(text: string): { hash: string; text: string } {
  return { hash: sha256(`text\u0000${text}`), text };
}

/* -------------------------------------------------------------------------- */
/* 追加性比对                                                                  */
/* -------------------------------------------------------------------------- */

export interface SystemDiff {
  readonly changed: boolean;
  readonly prevLen: number;
  readonly currLen: number;
  readonly firstDiffIndex: number | null;
  /** 文本首次分歧的字符位置；part 缺失或类型/cache 变化时为 null。 */
  readonly charIndex: number | null;
  readonly typeChanged: boolean;
  readonly cacheChanged: boolean;
  readonly prev: SystemPartDiagnostic | null;
  readonly curr: SystemPartDiagnostic | null;
}

export interface SystemPartDiagnostic {
  readonly type: string;
  readonly textLength: number;
  readonly before: string;
  readonly after: string;
}

export interface MessagesDiff {
  readonly changed: boolean;
  readonly appendOnly: boolean;
  readonly prevLen: number;
  readonly currLen: number;
  readonly firstDiffIndex: number | null;
  /** 已有消息被改写，而不是单纯末尾追加。 */
  readonly historyReplaced: boolean;
  /** 消息数量比上一轮少。 */
  readonly historyShortened: boolean;
  readonly prev: MessageSnapshot | null;
  readonly curr: MessageSnapshot | null;
}

export interface SnapshotDiff {
  readonly systemChanged: boolean;
  readonly messagesChanged: boolean;
  readonly system: SystemDiff;
  readonly messages: MessagesDiff;
}

/**
 * 返回 null 表示符合「同 session 前缀请求只追加」：
 * system 逐 part 完全一致，messages 长度不缩短且公共前缀逐条哈希一致。
 */
export function diffRequestSnapshots(previous: RequestSnapshot, current: RequestSnapshot): SnapshotDiff | null {
  const system = diffSystem(previous.system, current.system);
  const messages = diffMessages(previous.messages, current.messages);
  if (!system.changed && !messages.changed) return null;
  return {
    systemChanged: system.changed,
    messagesChanged: messages.changed,
    system,
    messages,
  };
}

export function diffSystem(previous: readonly SystemPartSnapshot[], current: readonly SystemPartSnapshot[]): SystemDiff {
  const common = Math.min(previous.length, current.length);
  let first = -1;
  for (let index = 0; index < common; index += 1) {
    if (previous[index]!.hash !== current[index]!.hash) {
      first = index;
      break;
    }
  }
  if (first === -1 && previous.length !== current.length) first = common;

  if (first === -1) {
    return {
      changed: false,
      prevLen: previous.length,
      currLen: current.length,
      firstDiffIndex: null,
      charIndex: null,
      typeChanged: false,
      cacheChanged: false,
      prev: null,
      curr: null,
    };
  }

  const prevPart = previous[first];
  const currPart = current[first];
  const bothText = prevPart !== undefined && currPart !== undefined;
  const charIndex = bothText && prevPart.text !== currPart.text
    ? commonPrefixLength(prevPart.text, currPart.text)
    : null;

  return {
    changed: true,
    prevLen: previous.length,
    currLen: current.length,
    firstDiffIndex: first,
    charIndex,
    typeChanged: bothText && prevPart.type !== currPart.type,
    cacheChanged: bothText && prevPart.cache !== currPart.cache,
    prev: systemPartDiagnostic(prevPart, charIndex),
    curr: systemPartDiagnostic(currPart, charIndex),
  };
}

function systemPartDiagnostic(
  part: SystemPartSnapshot | undefined,
  charIndex: number | null,
): SystemPartDiagnostic | null {
  if (!part) return null;
  const excerpt = excerptAround(part.text, charIndex, SYSTEM_EXCERPT_LIMIT);
  return {
    type: part.type,
    textLength: part.text.length,
    before: excerpt.before,
    after: excerpt.after,
  };
}

export function diffMessages(
  previous: readonly MessageSnapshot[],
  current: readonly MessageSnapshot[],
): MessagesDiff {
  const common = Math.min(previous.length, current.length);
  let first = -1;
  for (let index = 0; index < common; index += 1) {
    if (previous[index]!.hash !== current[index]!.hash) {
      first = index;
      break;
    }
  }

  const shortened = current.length < previous.length;
  const appendOnly = !shortened && first === -1;
  const changed = !appendOnly;
  if (!changed) {
    return {
      changed: false,
      appendOnly: true,
      prevLen: previous.length,
      currLen: current.length,
      firstDiffIndex: null,
      historyReplaced: false,
      historyShortened: false,
      prev: null,
      curr: null,
    };
  }

  const firstDiffIndex = first === -1 ? common : first;
  return {
    changed: true,
    appendOnly: false,
    prevLen: previous.length,
    currLen: current.length,
    firstDiffIndex,
    historyReplaced: first !== -1,
    historyShortened: shortened,
    prev: previous[firstDiffIndex] ?? null,
    curr: current[firstDiffIndex] ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* memory_context 修复                                                        */
/* -------------------------------------------------------------------------- */

export function isMemoryPart(part: SystemPartLike | undefined): boolean {
  // opencode-mem 注入的是「整段即块」的独立 part：trim 后以开标签开头、闭标签结尾。
  // 不能用「包含两个标签」判定：指令文档（如 AGENTS.md）里引用的模板文本也包含
  // 这两个标签，会被误判为 mem part，导致正常请求被当作多 mem 歧义而失去修复参照。
  const text = (safeString(part?.text) ?? "").trim();
  return text.startsWith(MEMORY_OPEN_TAG) && text.endsWith(MEMORY_CLOSE_TAG);
}

export function findMemoryPartIndexes(parts: readonly SystemPartLike[]): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    if (isMemoryPart(parts[index])) indexes.push(index);
  }
  return indexes;
}

export type RestorePlan =
  | {
      readonly kind: "restore";
      readonly index: number;
      readonly part: SystemPartLike;
      /** A：只丢了 mem part；B：mem 及其后 part 一并丢失。 */
      readonly shape: "A" | "B";
    }
  | {
      readonly kind: "skip";
      readonly reason: "ambiguous-baseline" | "system-mismatch";
      readonly details: Record<string, unknown>;
    };

/**
 * 判断当前 system 是否属于两种可安全恢复的形态。
 *
 * - 情形 A：C 等于 P 去掉 mem part，把 P[k] 插回索引 k。
 * - 情形 B：C 等于 P.slice(0, k)，即 mem 及其后 part 一起丢失，把 P[k] 追加到末尾。
 *
 * 其他任何差异都不修：只补 memory_context，不猜测其他 part 的去向。
 */
export function planMemoryRestore(
  current: readonly SystemPartLike[],
  baseline: MemoryBaseline,
): RestorePlan {
  const parts = baseline.parts;
  const indexes = findMemoryPartIndexes(parts);
  if (indexes.length !== 1) {
    return {
      kind: "skip",
      reason: "ambiguous-baseline",
      details: {
        prevLen: parts.length,
        currLen: current.length,
        memPartCount: indexes.length,
        memIndexes: indexes.slice(0, 8),
      },
    };
  }

  const index = indexes[0]!;
  const part = parts[index]!;
  const shapeA = current.length === parts.length - 1 && matchesWithoutMemory(current, parts, index);
  const shapeB = current.length === index && matchesPrefix(current, parts, index);

  if (shapeA) return { kind: "restore", index, part, shape: "A" };
  if (shapeB) return { kind: "restore", index, part, shape: "B" };

  return {
    kind: "skip",
    reason: "system-mismatch",
    details: {
      prevLen: parts.length,
      currLen: current.length,
      memIndex: index,
      shapeAMatched: shapeA,
      shapeBMatched: shapeB,
    },
  };
}

function matchesWithoutMemory(
  current: readonly SystemPartLike[],
  baseline: readonly SystemPartLike[],
  memIndex: number,
): boolean {
  if (current.length !== baseline.length - 1) return false;
  for (let index = 0; index < current.length; index += 1) {
    const baselineIndex = index < memIndex ? index : index + 1;
    if (systemPartFingerprint(current[index]!) !== systemPartFingerprint(baseline[baselineIndex]!)) {
      return false;
    }
  }
  return true;
}

function matchesPrefix(
  current: readonly SystemPartLike[],
  baseline: readonly SystemPartLike[],
  count: number,
): boolean {
  if (current.length !== count) return false;
  for (let index = 0; index < count; index += 1) {
    if (systemPartFingerprint(current[index]!) !== systemPartFingerprint(baseline[index]!)) {
      return false;
    }
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* 错误与通用工具                                                              */
/* -------------------------------------------------------------------------- */

async function writeEvent(logger: Logger, event: LogEvent): Promise<void> {
  try {
    await logger.write(event);
  } catch {
    // createLogger 已保证不 reject；这里再兜一层，防止注入的 logger 实现违约。
  }
}

export function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

export function excerptAround(
  text: string,
  charIndex: number | null,
  limit: number,
): { before: string; after: string } {
  if (charIndex === null) {
    return { before: "", after: head(text, limit) };
  }
  const start = Math.max(0, charIndex - limit);
  const end = Math.min(text.length, charIndex + limit);
  return {
    before: text.slice(start, charIndex),
    after: text.slice(charIndex, end),
  };
}

function head(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit);
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(-limit);
}
