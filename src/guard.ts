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
import { processPublicEvent } from "./usage";
import type {
  GuardEventLike,
  LogEvent,
  MemoryBaseline,
  MessageLike,
  MessagePartSpan,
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
   * 主链基线是每 session 的 lastContext：context 更新它，
   * compaction 只与它比较、generate 完全旁路（只保留 mem 修复与 phase 只读诊断）。
   */
  handle(event: GuardEventLike, kind: RequestKind): Promise<void>;
  /**
   * 处理一条公开事件（step/compaction 生命周期与 usage）。
   * 同步完成状态变更后异步写日志，绝不抛出，也不等待模型响应。
   */
  handlePublicEvent(event: unknown): Promise<void>;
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
        // 本条 context 的一次性转换标记绝不能泄漏到下一条：即使快照等步骤抛错也立即作废。
        if (kind === "context" && sessionID) {
          try {
            const entry = state.get(sessionID);
            if (entry) entry.pendingTransition = undefined;
          } catch {
            // 清理失败不得掩盖原始错误通道。
          }
        }
      }
      await Promise.all(logs.map((record) => writeEvent(logger, record)));
    },
    async handlePublicEvent(event) {
      const logs: LogEvent[] = [];
      let sessionID: string | undefined;
      try {
        sessionID = processPublicEvent(event, state, logs);
      } catch (cause) {
        logs.length = 0;
        logs.push({ type: "error", scope: "event", sessionID, ...errorDetails(cause) });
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

  // 单主链：前驱恒为上一条主链 context。compaction 只与它比较而不覆盖它；
  // generate 旁路，不进入主链 violation，也不更新主链基线与 mem 参照。
  const previous = session.lastContext;
  const predecessorSeq = session.lastContextSeq ?? 0;
  const baseline = session.lastContextWithMemory;
  // 上游已预置 compaction 结果时本次没有真实模型请求：不做 mem 修复与主链判定，
  // 历史转换仍由 ended/failed 决定。唯一例外是能明确识别的 Live Compact 预置结果：
  // 只对它的 native.messages 运行既有 phase 恢复计划并单次提交恢复结果（见下方），
  // 仍不建快照、不报 violation/model-switch；不能识别的预置结果保持完全只读。
  const presetCompactionResult = kind === "compaction" && event.result !== undefined;
  const liveCompactNative = presetCompactionResult ? readLiveCompactNative(event.result) : undefined;
  // 本次请求的内部序号先只预留，状态提交成功时才写入计数器，避免失败请求留下空洞。
  const seq = (session.requestSeq ?? 0) + 1;
  // compaction 成功后等待消费的转换标记必须仍绑定当前主链前驱才有效。
  const transition =
    kind === "context" && session.pendingTransition?.prevSeq === predecessorSeq
      ? session.pendingTransition
      : undefined;
  // 立即从 session 摘除转换标记（本条处理内用本地变量判定）：
  // 后续任何步骤抛错都不会让它泄漏到下一条 context；提交时再清除是幂等兜底。
  if (kind === "context") session.pendingTransition = undefined;

  let fixed = false;
  let memFixLogIndex = -1;
  let memFixIndex = 0;
  let memFixShape: string | undefined;

  const upstreamSystem = event.system;
  let system = upstreamSystem;
  let reportNoBaseline = false;
  const memIndexes = presetCompactionResult ? [] : findMemoryPartIndexes(system);

  if (presetCompactionResult) {
    // 预置结果跳过真实请求：mem 不检查、不修复。phase 仅在识别到 Live Compact
    // native 时于下方另行判定，其余预置结果不产生任何修复诊断。
  } else if (memIndexes.length === 0) {
    if (baseline) {
      const plan = planMemoryRestore(system, baseline);
      if (plan.kind === "restore") {
        // 先构造候选数组，出站副本与参照隔离。所有检查成功后再一次性替换。
        system = [...system];
        system.splice(plan.index, 0, structuredClone(plan.part));
        fixed = true;
        memFixIndex = plan.index;
        memFixShape = plan.shape;
        logs.push({
          type: "fix",
          rule: MEMORY_RULE,
          sessionID,
          kind,
          index: plan.index,
          memTextLength: plan.part.text.length,
          shape: plan.shape,
        });
        memFixLogIndex = logs.length - 1;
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

  // mem 与 phase 在同一次比较时点统一处理：先在本地构造修复后的候选
  // （mem 候选 system、phase 候选 messages），对候选做快照并与主链前驱比较。
  // phase 恢复候选包含插回的 reminder 与末尾追加的临时提示；提示只是末尾追加，
  // 不会造成前缀破坏，且临时提示不进入主链快照（compaction 本就不提交主链）。
  // mem 与 phase 的出站赋值独立提交、互不回滚：哪一项成功就按哪一项的实际出站评估，
  // 由下方预先备好各组合快照（全部从本地已知候选构造，不重新读取 event.system/messages）。
  // 普通 compaction 对出站 messages 判定；Live Compact 预置结果没有真实出站请求，
  // 改为对将被持久化的 native.messages 判定（同一 donor、同一窄回退语义）。
  // 非 Live Compact 的预置结果不运行计划，保持完全只读且不记修复诊断。
  const plan =
    previous && kind === "compaction"
      ? presetCompactionResult
        ? liveCompactNative
          ? planPhaseCompaction(liveCompactNative.messages, session.phaseDonor)
          : undefined
        : planPhaseCompaction(messages, session.phaseDonor)
      : undefined;
  const phaseRestore = plan?.kind === "restore" ? plan : undefined;

  let current: RequestSnapshot | undefined;
  let noPhaseCurrent: RequestSnapshot | undefined;
  let noMemCurrent: RequestSnapshot | undefined;
  let neitherCurrent: RequestSnapshot | undefined;
  if (!presetCompactionResult) {
    const at = now();
    const snapshotOf = (candidateSystem: SystemPartLike[], candidateMessages: MessageLike[]): RequestSnapshot =>
      snapshotRequest(
        { system: candidateSystem, messages: candidateMessages, model: event.model, agent: event.agent, sessionID },
        kind,
        at,
      );
    const candidateMessages = phaseRestore ? phaseRestore.messages : messages;
    current = snapshotOf(system, candidateMessages);
    if (phaseRestore) noPhaseCurrent = snapshotOf(system, messages);
    if (fixed) noMemCurrent = snapshotOf(upstreamSystem, candidateMessages);
    if (fixed && phaseRestore) neitherCurrent = snapshotOf(upstreamSystem, messages);
  }

  // 出站赋值在状态提交之前完成，但两项独立：mem 赋值失败取消其 fix 成功声明，
  // 按实际未修复 system 继续快照比较与状态推进/转换消费，phase 仍可独立尝试；
  // phase 赋值失败同理按实际未恢复 messages 评估。
  let phaseFixed = false;
  let memApplied = fixed;
  if (!presetCompactionResult) {
    if (fixed) {
      try {
        event.system = system;
      } catch {
        memApplied = false;
        if (memFixLogIndex >= 0) {
          logs[memFixLogIndex] = {
            type: "fix-skipped",
            rule: MEMORY_RULE,
            sessionID,
            kind,
            prevKind: previous?.kind ?? null,
            reason: "commit-failed",
            index: memFixIndex,
            shape: memFixShape,
          };
        }
        current = noMemCurrent ?? current;
      }
    }
    if (plan) {
      if (plan.kind === "skip") {
        logs.push({
          type: "fix-skipped",
          rule: PHASE_RULE,
          sessionID,
          kind,
          reason: plan.reason,
          ...plan.details,
        });
      } else if (applyPhaseRestore(event, plan)) {
        phaseFixed = true;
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
      } else {
        logs.push({
          type: "fix-skipped",
          rule: PHASE_RULE,
          sessionID,
          kind: "compaction",
          reason: "history-mismatch",
          messageCount: plan.messageCount,
          taggedPartCount: 0,
          hostShapeOk: false,
          firstMismatchMessageIndex: null,
          firstMismatchPartIndex: null,
          firstMismatchReason: "commit-failed",
        });
        // 按实际已提交组合选快照：mem 已提交用未恢复候选，未提交用两者皆未提交的候选。
        current = memApplied ? (noPhaseCurrent ?? current) : (neitherCurrent ?? noPhaseCurrent ?? current);
      }
    }
  } else if (liveCompactNative && plan) {
    // Live Compact 预置结果的唯一提交：把恢复后的历史单次赋给 native.messages。
    // 不改 event.messages、不修改原消息对象（恢复计划已构造新宿主对象与新数组），
    // 也不触碰 result 的其他字段。成功与跳过沿用普通 phase 的 fix/fix-skipped 语义；
    // 一次性提示只服务真实 summary 出站请求，预置结果没有该请求且 native 将被持久化，
    // 故提交时去掉计划末尾的提示并记 hintAppended: false。
    if (plan.kind === "skip") {
      logs.push({
        type: "fix-skipped",
        rule: PHASE_RULE,
        sessionID,
        kind,
        reason: plan.reason,
        ...plan.details,
      });
    } else if (applyLiveCompactNativeRestore(liveCompactNative.native, plan)) {
      logs.push({
        type: "fix",
        rule: PHASE_RULE,
        sessionID,
        kind,
        index: plan.messageIndex,
        partIndex: plan.partIndex,
        messageCount: plan.messageCount,
        reminderTextLength: reminderTextLength(plan.part),
        hintAppended: false,
      });
    } else {
      logs.push({
        type: "fix-skipped",
        rule: PHASE_RULE,
        sessionID,
        kind: "compaction",
        reason: "history-mismatch",
        messageCount: plan.messageCount,
        taggedPartCount: 0,
        hostShapeOk: false,
        firstMismatchMessageIndex: null,
        firstMismatchPartIndex: null,
        firstMismatchReason: "commit-failed",
      });
    }
  }

  // violation 表示安全修复后实际出站请求仍存在的非追加主链变化；
  // 修复前的问题只看 fix 诊断，完全修复后不虚报残余 violation。
  const diff = previous && current ? diffRequestSnapshots(previous, current) : null;
  const bytes = previous && current ? estimatePrefixBreakBytes(previous, current) : { prevTotalBytes: 0, commonPrefixBytes: 0 };
  const anyFixed = memApplied || phaseFixed;
  const modelChanged =
    previous && current ? stableStringify(previous.model) !== stableStringify(current.model) : false;

  if (kind === "context" && previous && current) {
    if (transition) {
      logs.push({
        type: "transition",
        sessionID,
        kind: "context",
        requestSeq: seq,
        compactionSeq: transition.compactionSeq,
        prevRequestSeq: predecessorSeq,
        systemChanged: diff?.systemChanged ?? false,
        messagesChanged: diff?.messagesChanged ?? false,
        prevTotalBytes: bytes.prevTotalBytes,
        commonPrefixBytes: bytes.commonPrefixBytes,
        model: current.model,
        prevModel: previous.model,
      });
      // 历史替换本身是预期转换，不进主链异常统计。
      if (modelChanged) {
        // 同缓存域才报意外 violation：跨模型时 system 差异不按普通改写报告，只单列切换。
        logs.push({
          type: "model-switch",
          sessionID,
          kind: "context",
          requestSeq: seq,
          prevRequestSeq: predecessorSeq,
          prevModel: previous.model,
          model: current.model,
          systemChanged: diff?.systemChanged ?? false,
          messagesChanged: diff?.messagesChanged ?? false,
        });
      } else if (diff?.systemChanged) {
        // 同模型下的独立 system 异常仍须以 violation 可见，不得被转换吞掉。
        logs.push(violationLog(sessionID, kind, previous, current, diff, bytes, anyFixed, seq, true));
      }
    } else if (modelChanged) {
      // provider/model 切换后前缀不再属于同一可比缓存域：重建基线，不按普通改写报告。
      logs.push({
        type: "model-switch",
        sessionID,
        kind: "context",
        requestSeq: seq,
        prevRequestSeq: predecessorSeq,
        prevModel: previous.model,
        model: current.model,
        systemChanged: diff?.systemChanged ?? false,
        messagesChanged: diff?.messagesChanged ?? false,
      });
    } else if (diff) {
      logs.push(violationLog(sessionID, kind, previous, current, diff, bytes, anyFixed, seq, false));
    } else {
      // 正常可比的追加边：记录分母，使全链字节比例可统计。这只是结构估算，不是实际 token 损失。
      logs.push({
        type: "chain-edge",
        sessionID,
        kind: "context",
        requestSeq: seq,
        prevRequestSeq: predecessorSeq,
        prevTotalBytes: bytes.prevTotalBytes,
        commonPrefixBytes: bytes.commonPrefixBytes,
        model: current.model,
      });
    }
  } else if (kind === "compaction" && previous && current && modelChanged) {
    // compaction 模型与主链不在同一可比缓存域：不按普通改写报 violation，
    // 只记模型切换并保留尝试绑定，转换仍由 ended/failed 决定。
    logs.push({
      type: "model-switch",
      sessionID,
      kind: "compaction",
      requestSeq: seq,
      prevRequestSeq: predecessorSeq,
      prevModel: previous.model,
      model: current.model,
      systemChanged: diff?.systemChanged ?? false,
      messagesChanged: diff?.messagesChanged ?? false,
    });
  } else if (kind === "compaction" && previous && current && diff) {
    logs.push(violationLog(sessionID, kind, previous, current, diff, bytes, anyFixed, seq, false));
  }

  // 自动补回的记忆不作为新参照，尤其不能让情形 B 丢掉原始尾段；
  // 只有主链 context 才更新 mem 参照，generate/compaction 只读使用。
  const nextBaseline =
    kind === "context" && memIndexes.length === 1 ? captureMemory(system, memIndexes[0]!) : baseline;
  const diagnostic = previous && kind === "generate" ? diagnosePhase(messages, session.phaseDonor) : undefined;

  if (kind === "context" && current) {
    current.seq = seq;
    session.lastContext = current;
    session.lastContextSeq = seq;
    session.requestSeq = seq;
    session.lastContextWithMemory = nextBaseline;
    if (reportNoBaseline) session.noBaselineReported = true;
    // 本条 context 已消费转换标记（匹配时）或判定其过期（不匹配时），
    // 都不得让迟到的标记豁免下一条。pendingCompaction 不在此清除：
    // 主链推进不忘记未终止尝试，其迟到终止只能按未结算计数与前驱匹配结算。
    session.pendingTransition = undefined;
  } else if (kind === "compaction") {
    session.requestSeq = seq;
    // 只记录本次尝试并绑定主链前驱，不表示历史已转换，也不覆盖主链基线。
    // primary usage 不绑定 Guard 序号（保守收敛），此处不登记任何 step 等待状态。
    const unsettled = (session.unsettledCompactionCount ?? 0) + 1;
    session.unsettledCompactionCount = unsettled;
    session.pendingCompaction = {
      seq,
      prevSeq: predecessorSeq,
      ambiguous: unsettled > 1,
    };
  } else if (kind === "generate") {
    if (reportNoBaseline) session.noBaselineReported = true;
    if (diagnostic && session.lastPhaseDiagnostic !== diagnostic.status) {
      session.lastPhaseDiagnostic = diagnostic.status;
      logs.push({ type: "phase-diagnostic", sessionID, kind, ...diagnostic });
    }
  }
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

/**
 * 构造 violation 日志。仅顶层新增字节数字段供下游计算近似缓存破坏率；
 * 既有 system/messages 子对象键集合保持不变，其他事件不带这两个字段。
 * requestSeq 是 Guard 内部序号；transition 标记该 violation 发生在预期转换边上
 * （独立 system 异常），普通主链边为 false。
 */
function violationLog(
  sessionID: string,
  kind: RequestKind,
  previous: RequestSnapshot,
  current: RequestSnapshot,
  diff: SnapshotDiff,
  bytes: PrefixBreakEstimate,
  fixed: boolean,
  seq: number,
  transition: boolean,
): LogEvent {
  return {
    type: "violation",
    sessionID,
    kind,
    prevKind: previous.kind,
    agent: current.agent ?? null,
    model: current.model,
    systemChanged: diff.systemChanged,
    messagesChanged: diff.messagesChanged,
    prevTotalBytes: bytes.prevTotalBytes,
    commonPrefixBytes: bytes.commonPrefixBytes,
    requestSeq: seq,
    transition,
    system: diff.system,
    messages: diff.messages,
    fixed,
  };
}

/**
 * Live Compact 预置结果的识别结果：native 容器与判定时的消息数组。
 * 只在同一条 hook 的同步处理内使用，提交时对捕获的 native 做单次赋值；
 * 不重新读取 event.result，避免判定与提交读到不同对象。
 */
interface LiveCompactNative {
  readonly native: Record<string, unknown>;
  readonly messages: MessageLike[];
}

/** Live Compact 实际写入的两种标记：noop 全量回放与真实 replacement（见其 replacement.ts）。 */
const LIVE_COMPACT_MARKERS = new Set(["replacement-noop", "replacement-v1"]);

/** 读取自有可枚举数据属性；访问器、不可枚举属性或非对象容器一律失败（不触发 getter）。 */
function readOwnDataValue(
  record: unknown,
  key: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return { ok: false };
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor?.enumerable || !("value" in descriptor)) return { ok: false };
  return { ok: true, value: descriptor.value };
}

/**
 * 判定预置结果是否可明确识别为 Live Compact 的 native 结果。条件全部按其源码实际产物：
 * metadata.liveCompact 为 noop/replacement 标记、keepID 为 null、liveCompactInputID 为非空
 * 字符串，且 native.messages 为数组。任一条件不符、形状畸形或读取抛错都按普通预置结果
 * 处理（完全只读），本函数绝不抛出。消息数组的内部形状仍由 planPhaseCompaction 严格判定。
 */
function readLiveCompactNative(result: unknown): LiveCompactNative | undefined {
  try {
    const metadata = readOwnDataValue(result, "metadata");
    const native = readOwnDataValue(result, "native");
    if (!metadata.ok || !native.ok) return undefined;
    const marker = readOwnDataValue(metadata.value, "liveCompact");
    const keepID = readOwnDataValue(metadata.value, "keepID");
    const inputID = readOwnDataValue(metadata.value, "liveCompactInputID");
    if (!marker.ok || typeof marker.value !== "string" || !LIVE_COMPACT_MARKERS.has(marker.value)) return undefined;
    if (!keepID.ok || keepID.value !== null) return undefined;
    if (!inputID.ok || typeof inputID.value !== "string" || inputID.value.length === 0) return undefined;
    if (native.value === null || typeof native.value !== "object" || Array.isArray(native.value)) return undefined;
    const messages = readOwnDataValue(native.value, "messages");
    if (!messages.ok || !Array.isArray(messages.value)) return undefined;
    return { native: native.value as Record<string, unknown>, messages: messages.value as MessageLike[] };
  } catch {
    return undefined;
  }
}

/**
 * 把恢复后的历史提交到 Live Compact 的 native：计划数组末尾是普通 compaction 专属的一次性
 * 提示，预置结果没有 summary 出站请求，故去掉末尾提示后以新数组单次赋值。slice 产生新数组，
 * 不修改判定时的 native 数组，也不修改任何原消息对象；赋值失败由调用方记 commit-failed。
 */
function applyLiveCompactNativeRestore(
  native: Record<string, unknown>,
  plan: Extract<PhaseCompactionPlan, { kind: "restore" }>,
): boolean {
  try {
    native.messages = plan.messages.slice(0, -1);
    return true;
  } catch {
    return false;
  }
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
  // 顶层稀疏 messages 必须在任何出站赋值前拒绝：map 会保留空洞并在后续比较才爆，
  // 那时 mem 可能已提交。所有组合快照都在赋值前构造，故在此显式检查所有索引存在并抛错。
  const messages = event.messages;
  for (let index = 0; index < messages.length; index += 1) {
    if (!(index in messages)) {
      throw new Error("messages 数组存在空洞，无法精确快照");
    }
  }
  // 同一次规范化同时产出消息快照与内部逐 part 跨度，避免为字节数重复读取/序列化。
  const normalizedMessages = messages.map(normalizeMessageWithParts);
  return {
    kind,
    agent: event.agent,
    model: snapshotModel(event.model),
    system: event.system.map(snapshotSystemPart),
    messages: normalizedMessages.map((entry) => entry.snapshot),
    messageParts: normalizedMessages.map((entry) => entry.parts),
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
    // UTF-8 字节数（非 .length 的 UTF-16 码元数）；只进内存快照，不进日志诊断对象。
    bytes: Buffer.byteLength(text, "utf8"),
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
  return normalizeMessageWithParts(message).snapshot;
}

/**
 * 规范化一条消息并同时保留内部逐 part 跨度（hash + UTF-8 字节数）。
 * 跨度只供快照字节估算使用，不进入 `MessageSnapshot`、不会写入日志。
 */
function normalizeMessageWithParts(message: MessageLike): {
  snapshot: MessageSnapshot;
  parts: readonly MessagePartSpan[];
} {
  const role = safeString(message?.role) ?? "unknown";
  const rawParts = contentParts(message?.content);
  const hashes: string[] = [];
  const texts: string[] = [];
  const parts: MessagePartSpan[] = [];
  let textLength = 0;

  for (const rawPart of rawParts) {
    const normalized = normalizeContentPart(rawPart);
    hashes.push(normalized.hash);
    parts.push({ hash: normalized.hash, bytes: normalized.bytes });
    textLength += normalized.text.length;
    if (normalized.text.length > 0) texts.push(normalized.text);
  }

  const display = texts.join("\n");
  const snapshot: MessageSnapshot = {
    role,
    hash: sha256(`message\u0000${role}\u0000${hashes.join("\u0001")}`),
    textLength,
    head: head(display, MESSAGE_EXCERPT_LIMIT),
    tail: tail(display, MESSAGE_EXCERPT_LIMIT),
    partCount: rawParts.length,
  };
  return { snapshot, parts };
}

function contentParts(content: unknown): unknown[] {
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) return content;
  return [content];
}

function normalizeContentPart(rawPart: unknown): { hash: string; text: string; bytes: number } {
  if (typeof rawPart === "string") {
    return textPartNormalized(rawPart);
  }
  if (rawPart && typeof rawPart === "object") {
    const part = rawPart as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string") {
      return textPartNormalized(part.text);
    }
  }
  // 复用下面哈希所需的同一份稳定序列化结果计算字节数，不再重复序列化。
  const serialized = stableStringify(rawPart);
  return {
    hash: sha256(`part\u0000${serialized}`),
    text: "",
    bytes: Buffer.byteLength(serialized, "utf8"),
  };
}

function textPartNormalized(text: string): { hash: string; text: string; bytes: number } {
  return { hash: sha256(`text\u0000${text}`), text, bytes: Buffer.byteLength(text, "utf8") };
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

export interface PrefixBreakEstimate {
  readonly prevTotalBytes: number;
  readonly commonPrefixBytes: number;
}

/**
 * 按「system 在前、messages 在后」的拼接内容流，估算上一轮请求与本轮请求的
 * 公共前缀字节数，以及上一轮请求的总字节数。下游据此计算近似缓存破坏率
 * `(prevTotalBytes - commonPrefixBytes) / prevTotalBytes`，和变更点后原本
 * 还有多少字节 `prevTotalBytes - commonPrefixBytes`。
 *
 * 口径（明确接受的近似）：
 * - 只统计 system + messages，不含 tools；
 * - 只累加内容 part 的字节（text part 的文本、非文本 part 的稳定序列化），
 *   不含 role、JSON 外壳、分隔符等框架字节，也不含 tokenizer 边界；
 * - system 在首个分歧 part 内精确到码点边界（且不落入 UTF-16 代理对中间），
 *   messages 只精确到 part 边界：分歧 part 之后的字节都不计入公共前缀；
 * - 以原请求（上一轮）为基准衡量「首个分歧点之后原本有多少字节」：尾部纯
 *   截断时 `prevTotalBytes - commonPrefixBytes` 等于被截掉的尾部字节数，
 *   但当前更短的请求本身仍可能全量命中缓存，不能直接读作破坏率。
 */
export function estimatePrefixBreakBytes(
  previous: RequestSnapshot,
  current: RequestSnapshot,
): PrefixBreakEstimate {
  const prevTotalBytes = requestTotalBytes(previous);
  let commonPrefixBytes = 0;
  const finish = (): PrefixBreakEstimate => ({
    prevTotalBytes,
    // 保证契约 `0 <= commonPrefixBytes <= prevTotalBytes`，即使手写快照的
    // 字节字段与文本不一致也不会溢出。
    commonPrefixBytes: Math.min(Math.max(commonPrefixBytes, 0), prevTotalBytes),
  });

  // 先比 system：任一分歧都会截断整个拼接流，后面的 messages 不再累加。
  let systemIntact = true;
  const commonSystem = Math.min(previous.system.length, current.system.length);
  for (let index = 0; index < commonSystem; index += 1) {
    const prevPart = previous.system[index]!;
    const currPart = current.system[index]!;
    if (prevPart.hash === currPart.hash) {
      commonPrefixBytes += systemPartBytes(prevPart);
      continue;
    }
    if (prevPart.text !== currPart.text) {
      let charIndex = commonPrefixLength(prevPart.text, currPart.text);
      // 避免 charIndex 落在 UTF-16 代理对中间：回退到完整码点边界。
      while (charIndex > 0) {
        const code = prevPart.text.charCodeAt(charIndex - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          charIndex -= 1;
        } else {
          break;
        }
      }
      commonPrefixBytes += Buffer.byteLength(prevPart.text.slice(0, charIndex), "utf8");
    }
    // 两侧 text 相同时仅 type/cache 不同：该 part 不贡献公共字节，从该 part 起算分歧。
    systemIntact = false;
    break;
  }
  if (systemIntact && previous.system.length !== current.system.length) {
    // 公共下标全同但 part 数不同：公共字节停在已累加部分，段内已分歧。
    systemIntact = false;
  }
  if (!systemIntact) return finish();

  // 仅当 system 完全一致时才进入 messages 的逐 part 比对。
  const commonMessages = Math.min(previous.messages.length, current.messages.length);
  for (let index = 0; index < commonMessages; index += 1) {
    const prevMessage = previous.messages[index]!;
    const currMessage = current.messages[index]!;
    if (prevMessage.role !== currMessage.role) break;

    const prevParts = previous.messageParts?.[index];
    const currParts = current.messageParts?.[index];
    if (prevParts && currParts) {
      const commonParts = Math.min(prevParts.length, currParts.length);
      let diverged = false;
      for (let partIndex = 0; partIndex < commonParts; partIndex += 1) {
        if (prevParts[partIndex]!.hash !== currParts[partIndex]!.hash) {
          diverged = true;
          break;
        }
        commonPrefixBytes += spanBytes(prevParts[partIndex]!);
      }
      // 首个不同 part 或某侧 part 用尽（数量不同）即停止整个扫描：
      // 本条消息内追加/缺失 part 后，其余内容都位于分歧点之后。
      if (diverged || prevParts.length !== currParts.length) break;
      continue;
    }

    // 降级：内部逐 part 跨度不可用时退为按整条消息哈希比较，
    // 哈希相同则累加上一轮该消息的全部 part 字节，不同则停止。
    if (prevMessage.hash !== currMessage.hash) break;
    commonPrefixBytes += messageTotalBytes(previous, index);
  }
  return finish();
}

function sanitizeByteCount(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

function systemPartBytes(part: SystemPartSnapshot): number {
  // 手写快照缺 bytes 时按 text 现算降级；生产快照恒由 snapshotSystemPart 提供。
  const text = typeof part?.text === "string" ? part.text : "";
  return sanitizeByteCount(part?.bytes, Buffer.byteLength(text, "utf8"));
}

function spanBytes(span: MessagePartSpan): number {
  return sanitizeByteCount(span?.bytes, 0);
}

function messageTotalBytes(snapshot: RequestSnapshot, index: number): number {
  const parts = snapshot.messageParts?.[index];
  if (parts) {
    let total = 0;
    for (const part of parts) total += spanBytes(part);
    return total;
  }
  // 手写/旧快照没有逐 part 跨度时只能按 textLength 近似降级（生产快照恒有 messageParts）。
  return sanitizeByteCount(snapshot.messages[index]?.textLength, 0);
}

function requestTotalBytes(snapshot: RequestSnapshot): number {
  let total = 0;
  for (const part of snapshot.system) total += systemPartBytes(part);
  for (let index = 0; index < snapshot.messages.length; index += 1) {
    total += messageTotalBytes(snapshot, index);
  }
  return total;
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
