import { createHash } from "node:crypto";
import type { Logger } from "./log";
import { StateStore } from "./state";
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

/** 内置修复规则标识。初版只有这一条规则，固定启用、无配置开关。 */
export const MEMORY_RULE = "memory-context-restore";
export const MEMORY_OPEN_TAG = "<memory_context>";
export const MEMORY_CLOSE_TAG = "</memory_context>";

const SYSTEM_EXCERPT_LIMIT = 200;
const MESSAGE_EXCERPT_LIMIT = 120;

export interface Guard {
  /**
   * 处理一次请求 hook。内部错误会被捕获并记录，绝不会向 opencode 抛出。
   * 直接修改 event.system 以完成 mem 修复。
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
      try {
        await processRequest(event, kind, state, logger, now);
      } catch (cause) {
        // 任何内部错误都只记录 error 事件；请求本身继续原样放行。
        await writeEvent(logger, {
          type: "error",
          scope: "hook",
          kind,
          sessionID: safeString(event?.sessionID),
          message: errorMessage(cause),
          stack: errorStack(cause),
        });
      }
    },
  };
}

async function processRequest(
  event: GuardEventLike,
  kind: RequestKind,
  state: StateStore,
  logger: Logger,
  now: () => number,
): Promise<void> {
  const session = state.getOrCreate(event.sessionID);
  const previous = session.last;
  const baseline = session.lastWithMemory;
  let fixed = false;

  const memIndexes = findMemoryPartIndexes(event.system);

  if (memIndexes.length === 0) {
    if (baseline) {
      const plan = planMemoryRestore(event.system, baseline);
      if (plan.kind === "restore") {
        // 原对象插回，连同 cache 字段一起恢复，确保前缀与上一轮完全一致。
        event.system.splice(plan.index, 0, plan.part);
        fixed = true;
        await writeEvent(logger, {
          type: "fix",
          rule: MEMORY_RULE,
          sessionID: event.sessionID,
          kind,
          index: plan.index,
          memTextLength: plan.part.text.length,
          shape: plan.shape,
        });
      } else {
        await writeEvent(logger, {
          type: "fix-skipped",
          rule: MEMORY_RULE,
          sessionID: event.sessionID,
          kind,
          prevKind: previous?.kind ?? null,
          reason: plan.reason,
          ...plan.details,
        });
      }
    } else if (previous && !session.noBaselineReported) {
      // 首条请求只建基线、不记日志。对从未出现过 memory_context 的 session，
      // 这里只提示一次「没有参照」，避免每轮请求都刷同样一行。
      session.noBaselineReported = true;
      await writeEvent(logger, {
        type: "fix-skipped",
        rule: MEMORY_RULE,
        sessionID: event.sessionID,
        kind,
        prevKind: previous.kind,
        reason: "no-baseline",
        prevLen: event.system.length,
      });
    }
  } else if (memIndexes.length === 1) {
    if (baseline) {
      const currentIndex = memIndexes[0]!;
      const currentPart = event.system[currentIndex]!;
      const baselinePart = baseline.parts[baseline.memIndex];
      if (baselinePart && currentPart.text !== baselinePart.text) {
        const charIndex = commonPrefixLength(baselinePart.text, currentPart.text);
        await writeEvent(logger, {
          type: "memory-changed",
          rule: MEMORY_RULE,
          sessionID: event.sessionID,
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
        await writeEvent(logger, {
          type: "memory-changed",
          rule: MEMORY_RULE,
          sessionID: event.sessionID,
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
      await writeEvent(logger, {
        type: "fix-skipped",
        rule: MEMORY_RULE,
        sessionID: event.sessionID,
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
  const current = snapshotRequest(event, kind, now());
  if (previous) {
    const diff = diffRequestSnapshots(previous, current);
    if (diff) {
      await writeEvent(logger, {
        type: "violation",
        sessionID: event.sessionID,
        kind,
        prevKind: previous.kind,
        agent: event.agent ?? null,
        model: snapshotModel(event.model),
        systemChanged: diff.systemChanged,
        messagesChanged: diff.messagesChanged,
        system: diff.system,
        messages: diff.messages,
        fixed,
      });
    }
  }

  session.last = current;

  // 只有「恰含一个 mem part」的请求才能成为修复参照；多个或零个都保留旧参照。
  const finalMemIndexes = findMemoryPartIndexes(event.system);
  if (finalMemIndexes.length === 1) {
    session.lastWithMemory = {
      parts: [...event.system],
      memIndex: finalMemIndexes[0]!,
    };
  }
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

function safeString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

function errorStack(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || !cause.stack) return undefined;
  return cause.stack.length <= 4000 ? cause.stack : cause.stack.slice(0, 4000);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 键排序的稳定序列化；用于让对象 part 的指纹不受键顺序影响。 */
export function stableStringify(value: unknown): string {
  return serialize(value, new Set<object>());
}

function serialize(value: unknown, stack: Set<object>): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";

  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return `${JSON.stringify(value.toString())}n`;
    case "symbol":
    case "function":
      return JSON.stringify(String(value));
    default:
      break;
  }

  if (value instanceof Uint8Array) {
    const digest = createHash("sha256").update(value).digest("hex");
    return `{"$bytes":${JSON.stringify(digest)},"byteLength":${value.byteLength}}`;
  }

  if (Array.isArray(value)) {
    if (stack.has(value)) return JSON.stringify("[circular]");
    stack.add(value);
    const result = `[${value.map((item) => serialize(item, stack)).join(",")}]`;
    stack.delete(value);
    return result;
  }

  if (typeof value === "object") {
    if (stack.has(value)) return JSON.stringify("[circular]");
    stack.add(value);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const result = `{${keys
      .map((key) => `${JSON.stringify(key)}:${serialize(record[key], stack)}`)
      .join(",")}}`;
    stack.delete(value);
    return result;
  }

  return JSON.stringify(String(value));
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
