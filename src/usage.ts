import type { SessionEntry, StateStore } from "./state";
import type { LogEvent } from "./types";

/**
 * 公开事件 usage 与 compaction 生命周期处理。
 *
 * 只订阅公开事件（step.ended/failed、compaction.ended/failed），不订阅 step.started。
 * primary usage 不自动绑定 Guard 内部 requestSeq（恒 null）：事件顺序无法证明与
 * hook 的对应关系，assistantMessageID 本身供外部（如 ocstat）精确 join。
 * 不解析 HTTP 响应。所有字段读取都走防御式取值：抛错的访问器视为缺失，绝不冒泡。
 * 未上报的 tokens 一律记 null/unreported，绝不把缺失当作 0；五项全 0 才记 zero。
 * 日志只含计数、标识与状态，不含提示词、错误正文或 native 内容。
 */

const STEP_ENDED = "session.step.ended";
const STEP_FAILED = "session.step.failed";
const COMPACTION_ENDED = "session.compaction.ended";
const COMPACTION_FAILED = "session.compaction.failed";

/** 去重集合的上限：按插入顺序淘汰最旧元素，避免长期运行无限增长。 */
const SEEN_LIMIT = 256;

export interface ParsedTokens {
  readonly tokensState: "reported" | "unreported" | "zero";
  readonly tokens: {
    readonly input: number | null;
    readonly output: number | null;
    readonly reasoning: number | null;
    readonly cacheRead: number | null;
    readonly cacheWrite: number | null;
  } | null;
}

function readProp(value: unknown, key: string): unknown {
  try {
    if (value === null || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readString(value: unknown, key: string): string | undefined {
  const field = readProp(value, key);
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function remember(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return true;
  seen.add(key);
  while (seen.size > SEEN_LIMIT) {
    const oldest = seen.values().next();
    if (oldest.done) break;
    seen.delete(oldest.value);
  }
  return false;
}

/**
 * 解析 TokenUsageInfo 的五项计数。
 * 只要有任一项是有限数字即视为已上报（缺失项记 null，绝不补 0）；
 * 五项全为 0 时记 zero；整体缺失或无任何有效数字时记 unreported 且 tokens 为 null。
 */
export function parseTokens(raw: unknown): ParsedTokens {
  const cache = readProp(raw, "cache");
  const values = {
    input: readNumber(readProp(raw, "input")),
    output: readNumber(readProp(raw, "output")),
    reasoning: readNumber(readProp(raw, "reasoning")),
    cacheRead: readNumber(readProp(cache, "read")),
    cacheWrite: readNumber(readProp(cache, "write")),
  };
  const all = [values.input, values.output, values.reasoning, values.cacheRead, values.cacheWrite];
  if (all.every((value) => value === null)) {
    return { tokensState: "unreported", tokens: null };
  }
  const tokensState = all.every((value) => value === 0) ? "zero" : "reported";
  return { tokensState, tokens: values };
}

function handleStepTerminal(
  session: SessionEntry,
  sessionID: string,
  data: unknown,
  source: "step-ended" | "step-failed",
  logs: LogEvent[],
): void {
  const assistantMessageID = readString(data, "assistantMessageID");
  if (!assistantMessageID) return;
  const terminals = (session.seenStepTerminals ??= new Set<string>());
  if (remember(terminals, assistantMessageID)) return; // 重复终止只记一次。
  // 保守收敛：primary 不自动绑定 Guard requestSeq，恒 null；assistantMessageID 原样保留供外部精确 join。
  const requestSeq: number | null = null;
  const { tokensState, tokens } = parseTokens(readProp(data, "tokens"));
  logs.push({
    type: "usage",
    sessionID,
    kind: "primary",
    source,
    assistantMessageID,
    finish: readString(data, "finish") ?? null,
    requestSeq,
    tokensState,
    tokens,
  });
}

/**
 * 结算一次 compaction 终止事件。按未结算尝试计数与整批粘滞歧义决策：
 * - 无未结算尝试：终止与任何登记无关（迟到重复），不结算、不置转换；
 * - 多于一个未结算：当前终止无法唯一对应哪一次尝试，只递减计数，不绑定 seq、不置转换；
 *   本批最近尝试的 ambiguous 置真后整批粘滞，递减不恢复 false；
 * - 恰一个未结算：结算该尝试；仅当 ambiguous 为 false 且其绑定的主链前驱仍是当前前驱时
 *   才回填 seq，ended 时同时置转换标记。ambiguous 为 true 时整批作废：
 *   usage 照记、seq 为 null、不置转换，计数归零后下一批新尝试重新判定。
 *   前驱已被新 context 超过的旧尝试只结算不豁免。
 */
function settleCompaction(session: SessionEntry, ended: boolean): number | null {
  const count = session.unsettledCompactionCount ?? 0;
  if (count <= 0) return null;
  if (count > 1) {
    session.unsettledCompactionCount = count - 1;
    const pending = session.pendingCompaction;
    if (pending && !pending.ambiguous) {
      session.pendingCompaction = { ...pending, ambiguous: true };
    }
    return null;
  }
  session.unsettledCompactionCount = 0;
  const pending = session.pendingCompaction;
  session.pendingCompaction = undefined;
  if (!pending || pending.ambiguous) return null;
  if (pending.prevSeq !== (session.lastContextSeq ?? 0)) return null;
  if (ended) {
    session.pendingTransition = { compactionSeq: pending.seq, prevSeq: pending.prevSeq };
  }
  return pending.seq;
}

function handleCompactionEnded(session: SessionEntry, sessionID: string, data: unknown, logs: LogEvent[]): void {
  const requestSeq = settleCompaction(session, true);
  const { tokensState, tokens } = parseTokens(readProp(data, "tokens"));
  logs.push({
    type: "usage",
    sessionID,
    kind: "compaction",
    source: "compaction-ended",
    assistantMessageID: null,
    finish: null,
    requestSeq,
    tokensState,
    tokens,
  });
}

function handleCompactionFailed(session: SessionEntry, sessionID: string, data: unknown, logs: LogEvent[]): void {
  const requestSeq = settleCompaction(session, false);
  const { tokensState, tokens } = parseTokens(readProp(data, "tokens"));
  logs.push({
    type: "usage",
    sessionID,
    kind: "compaction",
    source: "compaction-failed",
    assistantMessageID: null,
    finish: null,
    requestSeq,
    tokensState,
    tokens,
  });
}

/**
 * 同步处理一条公开事件：先完成全部状态变更再产出日志，
 * 调用方随后异步写日志；任何读取异常都不会冒泡到宿主。
 */
export function processPublicEvent(event: unknown, state: StateStore, logs: LogEvent[]): string | undefined {
  const type = readString(event, "type");
  if (
    type !== STEP_ENDED &&
    type !== STEP_FAILED &&
    type !== COMPACTION_ENDED &&
    type !== COMPACTION_FAILED
  ) {
    return undefined;
  }
  const data = readProp(event, "data");
  const sessionID = readString(data, "sessionID");
  if (!sessionID) return undefined;

  const session = state.getOrCreate(sessionID);
  const eventID = readString(event, "id");
  if (eventID) {
    const seen = (session.seenPublicEventIDs ??= new Set<string>());
    if (remember(seen, eventID)) return sessionID; // 重复投递整条忽略（含其生命周期效果）。
  }

  switch (type) {
    case STEP_ENDED:
      handleStepTerminal(session, sessionID, data, "step-ended", logs);
      break;
    case STEP_FAILED:
      handleStepTerminal(session, sessionID, data, "step-failed", logs);
      break;
    case COMPACTION_ENDED:
      handleCompactionEnded(session, sessionID, data, logs);
      break;
    case COMPACTION_FAILED:
      handleCompactionFailed(session, sessionID, data, logs);
      break;
  }
  return sessionID;
}
