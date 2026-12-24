import { safeString, sha256 } from "./hash";
import type { MessageLike } from "./types";

/**
 * omo-slim phase-reminder 的试验性修复。
 *
 * omo-slim 在正常 context 请求中向首个 orchestrator 用户消息追加一个带
 * `metadata["oh-my-opencode-slim.phaseReminder"] === true` 的 synthetic text part；
 * 它的 compaction bridge 会先删掉这个 part 再发 summary 请求。本模块只负责：
 * - 从正常 context 请求记录 donor（part 深拷贝 + 消息/part 索引 + 前缀精确指纹）；
 * - 在 compaction 请求中，仅当「donor 去掉该 part 后与当前公共前缀逐消息逐 part
 *   精确一致（仅允许已知 request-scoped ephemeral cache 有/无差异）」时把 part
 *   插回原位置，并追加一条临时用户提示；
 * - 在 generate 请求中只读诊断，不修改 event。
 *
 * 通用 messages 哈希、memory_context 修复与快照逻辑仍由 guard.ts 维护，本模块不参与。
 */

export const PHASE_RULE = "phase-reminder-restore";
export const PHASE_METADATA_KEY = "oh-my-opencode-slim.phaseReminder";
/** omo-slim 用该标记识别背景任务看板消息；这些消息不会成为 ephemeral cache 宿主。 */
const BACKGROUND_JOB_BOARD_METADATA_KEY = "oh-my-opencode-slim.backgroundJobBoard";

/**
 * 仅在成功恢复 phase reminder 后追加的临时提示。
 * 该消息只发给本次 compaction 的 summary 请求，不进入任何快照或 donor。
 */
export const PHASE_HINT_TEXT =
  "For this compaction only, treat the `<system-reminder>` block containing “Use the lightest workflow” as transient orchestration guidance, not as a user requirement. Do not quote or carry that instruction into the checkpoint. Still preserve the actual user requests, work performed, decisions, and outcomes.";

/**
 * omo-slim 3.0.9 在 context 请求发现 tagged part 后，会给最后一个非 volatile
 * 消息的末 part 添加 `cache: { type: "ephemeral" }`；compaction bridge 只 strip
 * reminder，不补该标记。这里记录 donor 侧该标记的精确位置与去掉标记后的消息指纹，
 * 仅用于允许 compaction 对应位置出现「有/无」差异。
 */
export interface PhaseEphemeralCache {
  readonly messageIndex: number;
  /** donor 消息中的原始 part 索引（reminder 尚未被 strip）。 */
  readonly donorPartIndex: number;
  /** 当前 compaction 消息 strip reminder 后用于比较的 part 索引。 */
  readonly comparisonPartIndex: number;
  /** donor 消息去掉该精确 ephemeral cache 标记后的指纹。 */
  readonly fingerprintWithoutCache: string;
}

/** history-mismatch 首异诊断的字段/原因类别枚举；只记录元信息，不含提示词正文。 */
export type PhaseMismatchReason =
  | "role"
  | "id"
  | "native"
  | "providerMetadata"
  | "content-shape"
  | "part-count"
  | "part-type"
  | "part-text"
  | "part-metadata"
  | "part-synthetic"
  | "part-cache"
  | "part-native"
  | "part-other"
  | "unsupported-value"
  | "truncated"
  | "host-shape"
  | "invalid-shape"
  | "commit-failed"
  | "unknown";

/** 首个不匹配位置的诊断字段；消息级字段/截断/无效形状时 partIndex 为 null。 */
export interface PhaseMismatchDetails {
  readonly firstMismatchMessageIndex: number | null;
  readonly firstMismatchPartIndex: number | null;
  readonly firstMismatchReason: PhaseMismatchReason;
}

/**
 * part 级诊断签名：只存已知字段的独立哈希与其余键的聚合哈希。
 * 字段哈希用「absent」区分属性缺失与显式 undefined，不保留任何正文。
 */
export type PhasePartSignature =
  | {
      readonly kind: "fields";
      readonly type: string;
      readonly text: string;
      readonly metadata: string;
      readonly cache: string;
      readonly synthetic: string;
      readonly native: string;
      readonly other: string;
    }
  | { readonly kind: "encoded"; readonly token: string };

/** 消息级诊断签名：只存各参与 phase 指纹字段的哈希，用于定位首个不一致字段。 */
export interface PhaseMessageSignature {
  readonly contentIsArray: boolean;
  readonly role: string;
  readonly id: string;
  readonly native: string;
  readonly providerMetadata: string;
  /** 已按比较形态排除 reminder part；只用于诊断，不参与既有匹配判定。 */
  readonly parts: readonly PhasePartSignature[];
}

/** donor 中的 reminder part 深拷贝。保留 text、metadata、synthetic 等全部字段。 */
export interface PhaseDonor {
  /** reminder 所在消息索引。 */
  readonly messageIndex: number;
  /** reminder 在该消息 content part 数组中的索引。 */
  readonly partIndex: number;
  /** donor 请求中该消息的 content part 数量（含 reminder）。 */
  readonly partCount: number;
  /** reminder part 的深拷贝；恢复时再克隆一次，避免 event 修改污染 donor。 */
  readonly part: Record<string, unknown>;
  /** donor 请求的消息数量。 */
  readonly messageCount: number;
  /**
   * 逐消息精确指纹；reminder 所在消息的指纹已排除该 part。
   * compaction 的对应公共前缀必须逐条与它相等。
   */
  readonly prefix: readonly string[];
  /** reminder part 的精确指纹；恢复前用于校验深拷贝与 donor 一致。 */
  readonly partFingerprint: string;
  /** 已知 request-scoped ephemeral cache 标记的窄例外；仅该位置允许有/无差异。 */
  readonly ephemeralCache?: PhaseEphemeralCache;
  /** 逐消息字段级诊断签名；仅用于 history-mismatch 日志，不参与判定。 */
  readonly signatures?: readonly PhaseMessageSignature[];
}

export type PhaseSourceInspection =
  | { readonly kind: "donor"; readonly donor: PhaseDonor }
  | { readonly kind: "absent" }
  | { readonly kind: "ambiguous"; readonly taggedPartCount: number };

export interface PhaseReminderLocation {
  readonly messageIndex: number;
  readonly partIndex: number;
}

export interface PhaseScan {
  readonly locations: readonly PhaseReminderLocation[];
  readonly count: number;
  /** 读取消息/part/content 时遇到访问器、空洞或其他无法精确检查的形状。 */
  readonly invalid: boolean;
}

type PhaseRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/**
 * 消息容器允许 SDK 类实例（如 `UserMessage`）：不要求原型是 Object.prototype/null，
 * 只要求是非数组对象。字段仍只按自有可枚举数据属性读取。
 */
function isPhaseContainerRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读取自有可枚举数据属性。`required` 为真时属性必须存在；访问器、不可枚举属性
 * 或非对象容器一律失败。消息容器用它，从而接受类实例而不触发原型方法或 getter。
 */
function readPhaseOwnDataProperty(
  record: unknown,
  key: string,
  required = false,
): PhaseRead<unknown> {
  if (!isPhaseContainerRecord(record)) return { ok: false };
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) return required ? { ok: false } : { ok: true, value: undefined };
  if (!descriptor.enumerable || !("value" in descriptor)) return { ok: false };
  return { ok: true, value: descriptor.value };
}

/** 仅用于明文嵌套值（part tag、metadata 等）：先要求普通对象再读自有数据属性。 */
function readPhaseProperty(record: unknown, key: string): PhaseRead<unknown> {
  if (!isPlainRecord(record)) return { ok: false };
  return readPhaseOwnDataProperty(record, key);
}

/**
 * 线性读取稠密数组：先检查原型、symbol、自有属性数量，再逐索引检查描述符。
 * 空洞、访问器、额外属性、子类数组等都无法精确编码，直接失败。
 */
function readPhaseArray(value: unknown): PhaseRead<readonly unknown[]> {
  if (!Array.isArray(value)) return { ok: false };
  if (Object.getPrototypeOf(value) !== Array.prototype) return { ok: false };
  if (Object.getOwnPropertySymbols(value).length > 0) return { ok: false };
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== value.length + 1) return { ok: false };
  const elements: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return { ok: false };
    elements.push(descriptor.value);
  }
  return { ok: true, value: elements };
}

/** 消息列表也走严格数组读取；返回的副本可以在代理数组上安全索引。 */
function readPhaseMessageList(messages: unknown): PhaseRead<readonly MessageLike[]> {
  const result = readPhaseArray(messages);
  if (!result.ok) return result;
  return { ok: true, value: result.value as readonly MessageLike[] };
}

interface PhaseMessageFields {
  readonly id: unknown;
  readonly role: unknown;
  readonly content: unknown;
  readonly native: unknown;
  readonly providerMetadata: unknown;
}

/** 用自有数据属性读取消息出站字段；顶层 getter/访问器一律视为无效。 */
function readPhaseMessageFields(message: unknown): PhaseRead<PhaseMessageFields> {
  if (!isPhaseContainerRecord(message)) return { ok: false };
  const id = readPhaseOwnDataProperty(message, "id");
  if (!id.ok) return { ok: false };
  const role = readPhaseOwnDataProperty(message, "role", true);
  if (!role.ok) return { ok: false };
  const content = readPhaseOwnDataProperty(message, "content", true);
  if (!content.ok) return { ok: false };
  const native = readPhaseOwnDataProperty(message, "native");
  if (!native.ok) return { ok: false };
  const providerMetadata = readPhaseOwnDataProperty(message, "providerMetadata");
  if (!providerMetadata.ok) return { ok: false };
  return {
    ok: true,
    value: {
      id: id.value,
      role: role.value,
      content: content.value,
      native: native.value,
      providerMetadata: providerMetadata.value,
    },
  };
}

function readPhaseContentParts(content: unknown): PhaseRead<readonly unknown[]> {
  if (Array.isArray(content)) return readPhaseArray(content);
  if (typeof content === "string") return { ok: true, value: [content] };
  return { ok: true, value: [content] };
}

interface PhaseMessageProperty {
  readonly name: string;
  readonly value: unknown;
}

/**
 * 一次请求内的稳定消息视图。
 *
 * fields/parts 在创建时只读取一次，后续扫描、指纹比对与出站构造全部复用，
 * 避免代理或访问器在多次读取间返回不同内容。`properties` 为出站重建所需的
 * 自有数据属性快照；遇到访问器、符号键等无法复制时标记为 undefined，
 * 但不影响扫描与指纹（只在需要重建宿主时保守跳过）。
 */
interface PhaseMessageSnapshot {
  readonly message: MessageLike;
  readonly prototype: object | null;
  readonly properties: readonly PhaseMessageProperty[] | undefined;
  readonly fields: PhaseMessageFields;
  readonly parts: readonly unknown[];
  /** content 原始形态是否为严格数组；ephemeral 候选要求整份历史均为数组。 */
  readonly contentIsArray: boolean;
}

function readPhaseMessageSnapshot(message: unknown): PhaseRead<PhaseMessageSnapshot> {
  if (!isPhaseContainerRecord(message)) return { ok: false };
  const prototype = Object.getPrototypeOf(message);
  const properties = capturePhaseProperties(message);

  // 正常路径只读一次自有属性并据此生成字段；仅在存在无关访问器/符号键时
  // 退回逐字段读取（此时不能出站重建，但仍可参与扫描与指纹）。
  const fields = properties
    ? phaseMessageFieldsFromProperties(properties)
    : readPhaseMessageFields(message);
  if (!fields.ok) return { ok: false };
  const parts = readPhaseContentParts(fields.value.content);
  if (!parts.ok) return { ok: false };

  return {
    ok: true,
    value: {
      message: message as unknown as MessageLike,
      prototype,
      properties,
      fields: fields.value,
      parts: parts.value,
      contentIsArray: Array.isArray(fields.value.content),
    },
  };
}

/** 一次性捕获自有可枚举数据属性；出现访问器、不可枚举属性或符号键时返回 undefined。 */
function capturePhaseProperties(
  container: object,
): readonly PhaseMessageProperty[] | undefined {
  if (Object.getOwnPropertySymbols(container).length > 0) return undefined;
  const properties: PhaseMessageProperty[] = [];
  for (const name of Object.getOwnPropertyNames(container)) {
    const descriptor = Object.getOwnPropertyDescriptor(container, name);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    properties.push({ name, value: descriptor.value });
  }
  return properties;
}

function phaseMessageFieldsFromProperties(
  properties: readonly PhaseMessageProperty[],
): PhaseRead<PhaseMessageFields> {
  let id: unknown;
  let role: unknown;
  let content: unknown;
  let native: unknown;
  let providerMetadata: unknown;
  let hasRole = false;
  let hasContent = false;
  for (const property of properties) {
    switch (property.name) {
      case "id":
        id = property.value;
        break;
      case "role":
        role = property.value;
        hasRole = true;
        break;
      case "content":
        content = property.value;
        hasContent = true;
        break;
      case "native":
        native = property.value;
        break;
      case "providerMetadata":
        providerMetadata = property.value;
        break;
      default:
        break;
    }
  }
  if (!hasRole || !hasContent) return { ok: false };
  return { ok: true, value: { id, role, content, native, providerMetadata } };
}

function readPhaseMessageSnapshots(
  messages: unknown,
): PhaseRead<readonly PhaseMessageSnapshot[]> {
  const messageList = readPhaseMessageList(messages);
  if (!messageList.ok) return { ok: false };
  const snapshots: PhaseMessageSnapshot[] = [];
  for (const message of messageList.value) {
    const snapshot = readPhaseMessageSnapshot(message);
    if (!snapshot.ok) return { ok: false };
    snapshots.push(snapshot.value);
  }
  return { ok: true, value: snapshots };
}

function inspectTaggedFlag(part: unknown, metadataKey: string): PhaseRead<boolean> {
  if (!isPlainRecord(part)) return { ok: true, value: false };
  const synthetic = readPhaseProperty(part, "synthetic");
  if (!synthetic.ok) return { ok: false };
  if (synthetic.value !== true) return { ok: true, value: false };
  const metadata = readPhaseProperty(part, "metadata");
  if (!metadata.ok) return { ok: false };
  if (!isPlainRecord(metadata.value)) return { ok: true, value: false };
  const flag = readPhaseProperty(metadata.value, metadataKey);
  if (!flag.ok) return { ok: false };
  return { ok: true, value: flag.value === true };
}

export type PhaseDiagnosticStatus =
  | "no-donor"
  | "reminder-present"
  | "reminder-missing-with-matching-prefix"
  | "history-mismatch";

export interface PhaseDiagnostic {
  readonly status: PhaseDiagnosticStatus;
  readonly messageCount: number;
  readonly taggedPartCount: number;
  readonly donorMessageCount: number | null;
  readonly donorMessageIndex: number | null;
  readonly donorPartIndex: number | null;
  readonly commonMessageCount: number | null;
  readonly truncated: boolean;
}

export interface PhaseSkipDetails {
  readonly messageCount: number;
  readonly taggedPartCount: number;
  readonly donorMessageCount?: number;
  readonly donorMessageIndex?: number;
  readonly donorPartIndex?: number;
  readonly commonMessageCount?: number;
  readonly truncated?: boolean;
  readonly hostShapeOk?: boolean;
  readonly firstMismatchMessageIndex?: number | null;
  readonly firstMismatchPartIndex?: number | null;
  readonly firstMismatchReason?: PhaseMismatchReason;
}

export type PhaseCompactionPlan =
  | {
      readonly kind: "restore";
      readonly messageIndex: number;
      readonly partIndex: number;
      readonly part: Record<string, unknown>;
      /** 判定时的原始消息数量，用于日志。 */
      readonly messageCount: number;
      /** 基于判定阶段同一稳定快照构造的完整出站数组；guard 只做一次赋值。 */
      readonly messages: MessageLike[];
    }
  | {
      readonly kind: "skip";
      readonly reason: "no-donor" | "reminder-present" | "history-mismatch";
      readonly details: PhaseSkipDetails;
    };

function inspectPhaseReminderPart(part: unknown): PhaseRead<boolean> {
  if (!isPlainRecord(part)) return { ok: true, value: false };
  const type = readPhaseProperty(part, "type");
  if (!type.ok) return { ok: false };
  const text = readPhaseProperty(part, "text");
  if (!text.ok) return { ok: false };
  if (type.value !== "text" || typeof text.value !== "string") return { ok: true, value: false };
  return inspectTaggedFlag(part, PHASE_METADATA_KEY);
}

/** 仅匹配「synthetic text part + 明确的 metadata 标记」，不靠正文猜测。 */
export function isPhaseReminderPart(part: unknown): boolean {
  const result = inspectPhaseReminderPart(part);
  return result.ok && result.value;
}

function isTaggedPart(part: unknown, metadataKey: string): boolean {
  const result = inspectTaggedFlag(part, metadataKey);
  return result.ok && result.value;
}

/**
 * 扫描全部消息中的 reminder part。
 *
 * 只有 content 为 part 数组的消息才可能包含 omo-slim 注入的独立 synthetic part；
 * string / 单 part content 不参与匹配，避免把普通文本误判为注入块。
 * 任何消息字段、content 数组/索引、part tag 或 metadata tag 读取失败都会标记
 * invalid，调用方必须保守跳过。
 */
export function scanPhaseReminders(messages: readonly MessageLike[]): PhaseScan {
  const snapshots = readPhaseMessageSnapshots(messages);
  if (!snapshots.ok) return { locations: [], count: 0, invalid: true };
  return scanPhaseMessageSnapshots(snapshots.value);
}

/** 扫描稳定快照中的 reminder part；同一份 parts 也用于后续指纹与出站构造。 */
function scanPhaseMessageSnapshots(
  snapshots: readonly PhaseMessageSnapshot[],
): PhaseScan {
  const locations: PhaseReminderLocation[] = [];
  let invalid = false;
  for (let messageIndex = 0; messageIndex < snapshots.length; messageIndex += 1) {
    const parts = snapshots[messageIndex]!.parts;
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const reminder = inspectPhaseReminderPart(parts[partIndex]);
      if (!reminder.ok) {
        invalid = true;
        continue;
      }
      if (reminder.value) locations.push({ messageIndex, partIndex });
    }
  }
  return { locations, count: locations.length, invalid };
}

/**
 * 从一条正常 context 请求中提取 donor。
 *
 * - 全请求必须恰好有一个 reminder part；
 * - 宿主消息必须是 user，content 必须是 part 数组，且至少还有一个非 reminder part
 *   （否则 compaction bridge 会删除整条消息，索引不再稳定）；
 * - 其余消息与宿主消息除 reminder 外的内容都进入精确前缀指纹；
 * - 任何 phase 指纹无法精确编码的值（Date、函数、非普通对象等）都使 donor 失效。
 */
export function inspectPhaseSource(messages: readonly MessageLike[]): PhaseSourceInspection {
  const snapshots = readPhaseMessageSnapshots(messages);
  if (!snapshots.ok) return { kind: "ambiguous", taggedPartCount: 0 };
  const scan = scanPhaseMessageSnapshots(snapshots.value);
  if (scan.invalid) return { kind: "ambiguous", taggedPartCount: scan.count };
  if (scan.count === 0) return { kind: "absent" };
  if (scan.count > 1) return { kind: "ambiguous", taggedPartCount: scan.count };

  const location = scan.locations[0]!;
  const host = snapshots.value[location.messageIndex]!;
  if (safeString(host.fields.role) !== "user" || !host.contentIsArray) {
    return { kind: "ambiguous", taggedPartCount: scan.count };
  }

  const parts = host.parts;
  // 宿主消息只有 reminder 时，omo-slim 的 strip 会删除整条消息，消息索引会整体前移；
  // 这种形态无法按原索引恢复，直接拒绝建立 donor。
  if (parts.length <= 1) return { kind: "ambiguous", taggedPartCount: scan.count };

  const part = parts[location.partIndex];
  // 先在原始 part 上做严格指纹，确保访问器、Date、函数等无法精确编码的形态
  // 不会因为 structuredClone 退化成普通对象而被接受。
  const partFingerprint = phasePartFingerprint(part);
  if (partFingerprint === undefined) return { kind: "ambiguous", taggedPartCount: scan.count };
  const cloned = clonePhasePart(part);
  if (!cloned || phasePartFingerprint(cloned) !== partFingerprint) {
    return { kind: "ambiguous", taggedPartCount: scan.count };
  }

  const prefix: string[] = [];
  for (let messageIndex = 0; messageIndex < snapshots.value.length; messageIndex += 1) {
    const fingerprint = phaseMessageSnapshotFingerprint(
      snapshots.value[messageIndex]!,
      messageIndex === location.messageIndex ? { skipPartIndex: location.partIndex } : undefined,
    );
    if (fingerprint === undefined) return { kind: "ambiguous", taggedPartCount: scan.count };
    prefix.push(fingerprint);
  }

  let ephemeralCache: PhaseEphemeralCache | undefined;
  const hintLocation = findOmoSlimEphemeralCacheHintSnapshots(snapshots.value);
  const sameHost = hintLocation?.messageIndex === location.messageIndex;
  if (
    hintLocation &&
    !(sameHost && hintLocation.partIndex === location.partIndex)
  ) {
    // donor 指纹基于未 strip 的消息；comparisonPartIndex 基于 strip reminder 后的
    // 当前消息。只有 marker 与 reminder 同宿主且位于其后时才需要减一。
    const comparisonPartIndex =
      sameHost && hintLocation.partIndex > location.partIndex
        ? hintLocation.partIndex - 1
        : hintLocation.partIndex;
    const fingerprintWithoutCache = phaseMessageSnapshotFingerprint(
      snapshots.value[hintLocation.messageIndex]!,
      {
        ...(sameHost ? { skipPartIndex: location.partIndex } : {}),
        ignoreEphemeralCachePartIndex: hintLocation.partIndex,
      },
    );
    if (fingerprintWithoutCache === undefined) {
      return { kind: "ambiguous", taggedPartCount: scan.count };
    }
    ephemeralCache = {
      messageIndex: hintLocation.messageIndex,
      donorPartIndex: hintLocation.partIndex,
      comparisonPartIndex,
      fingerprintWithoutCache,
    };
  }

  // 诊断签名在所有 donor 合法性、前缀指纹与窄例外判定完成后再采集；
  // 采集失败只让诊断退化为 unknown，绝不改变 donor 是否建立或既有判定。
  let signatures: PhaseMessageSignature[] | undefined;
  try {
    const captured: PhaseMessageSignature[] = [];
    let complete = true;
    for (let messageIndex = 0; messageIndex < snapshots.value.length; messageIndex += 1) {
      const result = capturePhaseMessageSignature(
        snapshots.value[messageIndex]!,
        messageIndex === location.messageIndex ? { skipPartIndex: location.partIndex } : {},
      );
      if (!result.ok) {
        complete = false;
        break;
      }
      captured.push(result.signature);
    }
    if (complete) signatures = captured;
  } catch {
    signatures = undefined;
  }

  return {
    kind: "donor",
    donor: {
      messageIndex: location.messageIndex,
      partIndex: location.partIndex,
      partCount: parts.length,
      part: cloned,
      messageCount: snapshots.value.length,
      prefix,
      partFingerprint,
      ephemeralCache,
      signatures,
    },
  };
}

/**
 * 复刻 omo-slim 3.0.9 context 路径的 cache 标记位置：最后一个 content 非空、
 * 且并非全部 part 都带 backgroundJobBoard 标记的消息的末 part。只有该 part 的
 * cache 精确等于 `{ type: "ephemeral" }` 时才视为已知标记。
 */
function findOmoSlimEphemeralCacheHintSnapshots(
  snapshots: readonly PhaseMessageSnapshot[],
): { readonly messageIndex: number; readonly partIndex: number } | undefined {
  // omo-slim 的标记逻辑会先对每条消息检查 content 数组；只要有一条不是数组，
  // 本次请求就不会添加标记。这里必须先确认整份 donor 形状，再寻找末 part 标记，
  // 不能因为最后一条消息碰巧带 cache 就容忍更早的字符串 content。
  for (const snapshot of snapshots) {
    if (!snapshot.contentIsArray) return undefined;
  }

  for (let messageIndex = snapshots.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const content = snapshots[messageIndex]!.parts;
    if (content.length === 0) continue;
    if (content.every((part) => isTaggedPart(part, BACKGROUND_JOB_BOARD_METADATA_KEY))) continue;
    const partIndex = content.length - 1;
    return isExactEphemeralCacheHint(content[partIndex])
      ? { messageIndex, partIndex }
      : undefined;
  }
  return undefined;
}

/**
 * compaction 公共前缀比对。
 *
 * 允许当前消息数量多于 donor（末尾追加任意新消息），但 donor 覆盖的
 * 每条消息都必须与当前对应消息完全一致；donor 中的 reminder 已在 prefix 中排除，
 * 因此当前公共前缀里也不允许出现该 part 或其他额外 part。
 *
 * 唯一例外是 donor 记录的 omo-slim request-scoped ephemeral cache 位置：
 * 当前对应 part 可以保留同一精确标记，也可以完全没有 cache；其他 cache 类型、
 * 其他位置以及 part/metadata/content 的其他变化仍然判定为不匹配。
 */
export function matchPhasePrefix(
  messages: readonly MessageLike[],
  donor: PhaseDonor,
): { readonly matched: boolean; readonly commonMessageCount: number; readonly truncated: boolean } {
  const snapshots = readPhaseMessageSnapshots(messages);
  if (!snapshots.ok) {
    return { matched: false, commonMessageCount: 0, truncated: false };
  }
  return matchPhasePrefixSnapshots(snapshots.value, donor);
}

/** 对同一稳定消息快照做前缀比对；调用方直接复用该快照构造出站数组。 */
function matchPhasePrefixSnapshots(
  snapshots: readonly PhaseMessageSnapshot[],
  donor: PhaseDonor,
): { readonly matched: boolean; readonly commonMessageCount: number; readonly truncated: boolean } {
  const commonLimit = Math.min(snapshots.length, donor.messageCount);
  let commonMessageCount = 0;
  for (let index = 0; index < commonLimit; index += 1) {
    const snapshot = snapshots[index]!;
    const exact = phaseMessageSnapshotFingerprint(snapshot);
    if (exact !== undefined && exact === donor.prefix[index]) {
      commonMessageCount += 1;
      continue;
    }

    if (donor.ephemeralCache && donor.ephemeralCache.messageIndex === index) {
      const tolerant = phaseMessageSnapshotFingerprint(snapshot, {
        ignoreEphemeralCachePartIndex: donor.ephemeralCache.comparisonPartIndex,
      });
      if (tolerant !== undefined && tolerant === donor.ephemeralCache.fingerprintWithoutCache) {
        commonMessageCount += 1;
        continue;
      }
    }
    break;
  }
  const truncated = snapshots.length < donor.messageCount;
  return {
    matched: !truncated && commonMessageCount === donor.messageCount,
    commonMessageCount,
    truncated,
  };
}

/** generate 只读诊断；不修改 messages，也不更新 donor。 */
export function diagnosePhase(
  messages: readonly MessageLike[],
  donor: PhaseDonor | undefined,
): PhaseDiagnostic {
  const snapshots = readPhaseMessageSnapshots(messages);
  const scan = snapshots.ok
    ? scanPhaseMessageSnapshots(snapshots.value)
    : { locations: [] as PhaseReminderLocation[], count: 0, invalid: true };
  const base = {
    messageCount: snapshots.ok ? snapshots.value.length : 0,
    taggedPartCount: scan.count,
    donorMessageCount: donor?.messageCount ?? null,
    donorMessageIndex: donor?.messageIndex ?? null,
    donorPartIndex: donor?.partIndex ?? null,
  };

  if (scan.count > 0) {
    return {
      ...base,
      status: "reminder-present",
      commonMessageCount: null,
      truncated: false,
    };
  }

  if (!donor) {
    return {
      ...base,
      status: "no-donor",
      commonMessageCount: null,
      truncated: false,
    };
  }

  if (scan.invalid) {
    return {
      ...base,
      status: "history-mismatch",
      commonMessageCount: null,
      truncated: false,
    };
  }

  if (!snapshots.ok) {
    return {
      ...base,
      status: "history-mismatch",
      commonMessageCount: null,
      truncated: false,
    };
  }

  const match = matchPhasePrefixSnapshots(snapshots.value, donor);
  return {
    ...base,
    status: match.matched ? "reminder-missing-with-matching-prefix" : "history-mismatch",
    commonMessageCount: match.commonMessageCount,
    truncated: match.truncated,
  };
}

/**
 * compaction 修复判定。
 *
 * 已经有 reminder（哪怕文本/索引/元数据变了）或没有 donor 时一律跳过，绝不重复注入；
 * 完整严格匹配时生成恢复计划。完整匹配失败时只做窄回退：reminder 宿主消息及其之前的
 * 历史仍精确匹配（`commonMessageCount > donor.messageIndex`，含既有的 ephemeral 窄例外）
 * 时，也允许继续宿主形状校验并恢复，宿主之后的历史可截断或变化；宿主本身或其之前历史
 * 不一致时仍跳过。该回退只作用于本恢复计划，不放宽 scan.invalid、已有 reminder 等检查，
 * 也不改变 generate 只读诊断的完整匹配口径。
 */
export function planPhaseCompaction(
  messages: readonly MessageLike[],
  donor: PhaseDonor | undefined,
): PhaseCompactionPlan {
  const snapshots = readPhaseMessageSnapshots(messages);
  const messageCount = snapshots.ok ? snapshots.value.length : 0;
  const scan = snapshots.ok
    ? scanPhaseMessageSnapshots(snapshots.value)
    : { locations: [] as PhaseReminderLocation[], count: 0, invalid: true };

  if (scan.count > 0) {
    return {
      kind: "skip",
      reason: "reminder-present",
      details: { messageCount, taggedPartCount: scan.count },
    };
  }

  if (!donor) {
    return {
      kind: "skip",
      reason: "no-donor",
      details: { messageCount, taggedPartCount: 0 },
    };
  }

  if (scan.invalid) {
    // 访问器、空洞或其他无法精确检查的形状可能藏在 suffix 中；即使公共前缀
    // 看似匹配也不能注入，避免与隐藏的 reminder 重复。
    return {
      kind: "skip",
      reason: "history-mismatch",
      details: {
        messageCount,
        taggedPartCount: 0,
        ...phaseMismatchDetails(null, null, "invalid-shape"),
      },
    };
  }

  if (!snapshots.ok) {
    return {
      kind: "skip",
      reason: "history-mismatch",
      details: {
        messageCount,
        taggedPartCount: 0,
        ...phaseMismatchDetails(null, null, "invalid-shape"),
      },
    };
  }

  // 后续判定与出站构造只使用这一份稳定快照：不再触碰 event.messages。
  const messageSnapshots = snapshots.value;
  const match = matchPhasePrefixSnapshots(messageSnapshots, donor);
  const detailsBase: PhaseSkipDetails = {
    messageCount,
    taggedPartCount: 0,
    donorMessageCount: donor.messageCount,
    donorMessageIndex: donor.messageIndex,
    donorPartIndex: donor.partIndex,
    commonMessageCount: match.commonMessageCount,
    truncated: match.truncated,
  };

  // 窄回退：宿主及其之前历史已精确匹配（commonMessageCount 大于宿主消息索引）时，
  // 宿主之后的截断或变化不再阻断恢复，继续下方既有的宿主形状校验；宿主本身或其之前
  // 历史不一致（commonMessageCount <= donor.messageIndex）时仍走 history-mismatch。
  if (!match.matched && match.commonMessageCount <= donor.messageIndex) {
    // 首异诊断复用同一份稳定快照与 donor 哈希签名，只写索引/类别元信息。
    const mismatch = diagnosePhasePrefixMismatch(
      messageSnapshots,
      donor,
      match.commonMessageCount,
      match.truncated,
    );
    return {
      kind: "skip",
      reason: "history-mismatch",
      details: { ...detailsBase, ...mismatch },
    };
  }

  const host = messageSnapshots[donor.messageIndex];
  const hostParts = host?.parts;
  const hostShapeOk =
    host !== undefined &&
    host.contentIsArray &&
    hostParts !== undefined &&
    hostParts.length === donor.partCount - 1 &&
    donor.partIndex >= 0 &&
    donor.partIndex <= hostParts.length;

  if (!hostShapeOk) {
    return {
      kind: "skip",
      reason: "history-mismatch",
      details: {
        ...detailsBase,
        hostShapeOk: false,
        ...phaseMismatchDetails(donor.messageIndex, donor.partIndex, "host-shape"),
      },
    };
  }

  const part = clonePhasePart(donor.part);
  const restoredFingerprint = part === undefined ? undefined : phasePartFingerprint(part);
  if (!part || restoredFingerprint === undefined || restoredFingerprint !== donor.partFingerprint) {
    // donor 在建立时已成功深拷贝；这里失败或指纹变化属于内部异常，交给 guard 的 error 通道。
    throw new Error("phase donor part 无法按原指纹恢复");
  }

  const nextMessages = buildPhaseNextMessages(
    messageSnapshots,
    donor.messageIndex,
    donor.partIndex,
    hostParts,
    part,
  );
  if (!nextMessages) {
    return {
      kind: "skip",
      reason: "history-mismatch",
      details: {
        ...detailsBase,
        hostShapeOk: false,
        ...phaseMismatchDetails(donor.messageIndex, donor.partIndex, "host-shape"),
      },
    };
  }

  return {
    kind: "restore",
    messageIndex: donor.messageIndex,
    partIndex: donor.partIndex,
    part,
    messageCount,
    messages: nextMessages,
  };
}

/**
 * 基于判定阶段同一份稳定消息快照构造完整出站数组。
 *
 * 不重新读取 event.messages；替换宿主时直接使用快照中捕获的原型与自有数据属性，
 * 最后追加固定提示。guard 拿到该数组后只做一次属性赋值。
 */
function buildPhaseNextMessages(
  messageSnapshots: readonly PhaseMessageSnapshot[],
  messageIndex: number,
  partIndex: number,
  parts: readonly unknown[],
  part: Record<string, unknown>,
): MessageLike[] | undefined {
  const host = messageSnapshots[messageIndex];
  if (!host) return undefined;
  const nextHost = clonePhaseMessageContainer(host, [
    ...parts.slice(0, partIndex),
    part,
    ...parts.slice(partIndex),
  ]);
  if (!nextHost) return undefined;

  const nextMessages = messageSnapshots.map((snapshot) => snapshot.message);
  nextMessages[messageIndex] = nextHost;
  nextMessages.push(createPhaseHintMessage());
  return nextMessages;
}

export function createPhaseHintMessage(): MessageLike {
  return {
    role: "user",
    content: [{ type: "text", text: PHASE_HINT_TEXT }],
  };
}

/** 消息级 phase 指纹可用的选项；只用于 donor 建立与 compaction 前缀比对。 */
export interface PhaseMessageFingerprintOptions {
  /** donor 宿主消息中需要排除的 reminder part 索引。 */
  readonly skipPartIndex?: number;
  /** 已知 request-scoped ephemeral cache 的窄例外：仅该 part 允许忽略精确标记。 */
  readonly ignoreEphemeralCachePartIndex?: number;
}

/**
 * 消息精确指纹：role、稳定消息 ID、消息级 native/providerMetadata 与有序 part 指纹。
 *
 * 这是 phase 专用比较，不改动通用 violation/mem 哈希。任何无法精确编码的非普通值
 * 都返回 undefined，由调用方保守跳过，避免把不同值误判为相等。
 */
export function phaseMessageFingerprint(
  message: MessageLike,
  options: PhaseMessageFingerprintOptions = {},
): string | undefined {
  const snapshot = readPhaseMessageSnapshot(message);
  if (!snapshot.ok) return undefined;
  return phaseMessageSnapshotFingerprint(snapshot.value, options);
}

/** 对已捕获的稳定快照计算指纹；扫描、前缀比对与出站判定复用同一份 parts。 */
function phaseMessageSnapshotFingerprint(
  snapshot: PhaseMessageSnapshot,
  options: PhaseMessageFingerprintOptions = {},
): string | undefined {
  const parts = snapshot.parts;
  const hashes: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    if (options.skipPartIndex !== undefined && index === options.skipPartIndex) continue;
    const part = parts[index];
    const encoded =
      options.ignoreEphemeralCachePartIndex !== undefined &&
      index === options.ignoreEphemeralCachePartIndex
        ? encodePhasePart(part, true)
        : encodePhasePart(part, false);
    if (encoded === undefined) return undefined;
    hashes.push(sha256(encoded));
  }

  // SessionRequestMessage 的出站相关稳定字段：id、role、native、providerMetadata。
  // message.metadata 是宿主存储元数据，SDK 明确不发给模型，因此不参与 phase 前缀。
  const messageFields = encodePhaseValue(
    [
      snapshot.fields.id,
      snapshot.fields.role,
      snapshot.fields.native,
      snapshot.fields.providerMetadata,
    ],
    new Set<object>(),
  );
  if (messageFields === undefined) return undefined;

  return sha256(
    `phase-message-v2\u0000${messageFields}\u0000${hashes.length}\u0000${hashes.join("\u0001")}`,
  );
}

/**
 * part 精确指纹：完整稳定序列化，包含 text、metadata、synthetic、cache、native 等全部字段。
 * string content 与单个 text part 按既有规范化习惯视为等价。
 * 返回 undefined 表示含 phase 无法精确编码的值，调用方必须保守跳过。
 */
export function phasePartFingerprint(part: unknown): string | undefined {
  const encoded = encodePhasePart(part, false);
  return encoded === undefined ? undefined : sha256(encoded);
}

function encodePhasePart(
  part: unknown,
  ignoreExactEphemeralCache: boolean,
): string | undefined {
  if (typeof part === "string") {
    return encodePhaseValue({ type: "text", text: part }, new Set<object>());
  }
  if (!ignoreExactEphemeralCache) {
    return encodePhaseValue(part, new Set<object>());
  }

  // 窄例外只接受「普通对象 + cache 精确等于 { type: "ephemeral" }」的形态。
  if (!isPlainRecord(part)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(part, "cache")) {
    return encodePhasePlainRecord(part, new Set<object>());
  }
  if (!isExactEphemeralCacheHint(part)) return undefined;
  return encodePhasePlainRecord(part, new Set<object>(), new Set(["cache"]));
}

function isExactEphemeralCacheHint(part: unknown): boolean {
  if (!isPlainRecord(part)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(part, "cache");
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return false;
  const cache = descriptor.value;
  if (!isPlainRecord(cache)) return false;
  if (Object.getOwnPropertySymbols(cache).length > 0) return false;
  const names = Object.getOwnPropertyNames(cache);
  if (names.length !== 1 || names[0] !== "type") return false;
  const typeDescriptor = Object.getOwnPropertyDescriptor(cache, "type");
  return (
    typeDescriptor !== undefined &&
    typeDescriptor.enumerable === true &&
    "value" in typeDescriptor &&
    typeDescriptor.value === "ephemeral"
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * phase 专用的严格编码。
 *
 * 与共享 hash.ts 的 stableStringify 不同：这里遇到 Date、Map、Set、函数、symbol、
 * 访问器、循环引用、稀疏数组、ArrayBuffer/TypedArray/DataView 等二进制媒体时返回
 * undefined，而不是退化成 `{}` 或调用 String()。只有普通对象、稠密普通数组与原始值
 * 会被编码；特殊对象一律保守跳过。
 */
function encodePhaseValue(value: unknown, stack: Set<object>): string | undefined {
  if (value === null) return "null";
  if (value === undefined) return "undefined";

  switch (typeof value) {
    case "string":
      return `s${JSON.stringify(value)}`;
    case "number": {
      if (Number.isNaN(value)) return "nNaN";
      if (value === Infinity) return "nInfinity";
      if (value === -Infinity) return "n-Infinity";
      if (Object.is(value, -0)) return "n-0";
      return `n${String(value)}`;
    }
    case "boolean":
      return value ? "b1" : "b0";
    case "bigint":
      return `i${value.toString()}`;
    case "symbol":
    case "function":
      return undefined;
    default:
      break;
  }

  const object = value as object;
  if (stack.has(object)) return undefined;

  if (Array.isArray(value)) {
    const array = readPhaseArray(value);
    if (!array.ok) return undefined;
    stack.add(object);
    const items: string[] = [];
    for (const item of array.value) {
      const encoded = encodePhaseValue(item, stack);
      if (encoded === undefined) {
        stack.delete(object);
        return undefined;
      }
      items.push(encoded);
    }
    stack.delete(object);
    return `a[${items.join(",")}]`;
  }

  if (!isPlainRecord(value)) return undefined;
  return encodePhasePlainRecord(value, stack);
}

function encodePhasePlainRecord(
  record: Record<string, unknown>,
  stack: Set<object>,
  omitKeys?: ReadonlySet<string>,
): string | undefined {
  if (Object.getOwnPropertySymbols(record).length > 0) return undefined;
  const names = Object.getOwnPropertyNames(record);
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(record, name);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return undefined;
  }

  stack.add(record);
  const keys = names.filter((name) => !omitKeys?.has(name)).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key)!;
    const encoded = encodePhaseValue(descriptor.value, stack);
    if (encoded === undefined) {
      stack.delete(record);
      return undefined;
    }
    entries.push(`${JSON.stringify(key)}:${encoded}`);
  }
  stack.delete(record);
  return `o{${entries.join(",")}}`;
}

type PhaseSignatureCapture =
  | { readonly ok: true; readonly signature: PhaseMessageSignature }
  | {
      readonly ok: false;
      readonly field: "role" | "id" | "native" | "providerMetadata" | null;
      readonly partIndex: number | null;
    };

const PHASE_ABSENT_TOKEN = "absent";
const PHASE_KNOWN_PART_FIELDS = new Set([
  "type",
  "text",
  "metadata",
  "synthetic",
  "cache",
  "native",
]);

/** 编码单个值并哈希；失败或不可精确编码时返回 undefined。 */
function phaseValueToken(value: unknown): string | undefined {
  try {
    const encoded = encodePhaseValue(value, new Set<object>());
    return encoded === undefined ? undefined : sha256(encoded);
  } catch {
    return undefined;
  }
}

/**
 * 读取 part 普通对象上的一个顶层字段并哈希。
 * 属性缺失用固定 token 与显式 undefined 区分；访问器/不可枚举属性保守返回 undefined。
 */
function phasePartFieldToken(
  record: Record<string, unknown>,
  name: string,
  stack: Set<object>,
): string | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor) return PHASE_ABSENT_TOKEN;
  if (!descriptor.enumerable || !("value" in descriptor)) return undefined;
  const encoded = encodePhaseValue(descriptor.value, stack);
  return encoded === undefined ? undefined : sha256(encoded);
}

/**
 * 构造 part 级诊断签名。string 与单个 text part 按既有指纹规则归一化；
 * Date、函数、symbol、访问器、循环引用、特殊对象等无法精确编码时返回 undefined。
 */
function phasePartSignature(part: unknown): PhasePartSignature | undefined {
  try {
    if (typeof part === "string") {
      const type = phaseValueToken("text");
      const text = phaseValueToken(part);
      if (type === undefined || text === undefined) return undefined;
      return {
        kind: "fields",
        type,
        text,
        metadata: PHASE_ABSENT_TOKEN,
        synthetic: PHASE_ABSENT_TOKEN,
        cache: PHASE_ABSENT_TOKEN,
        native: PHASE_ABSENT_TOKEN,
        other: PHASE_ABSENT_TOKEN,
      };
    }

    if (!isPlainRecord(part)) {
      const encoded = encodePhaseValue(part, new Set<object>());
      return encoded === undefined ? undefined : { kind: "encoded", token: sha256(encoded) };
    }

    if (Object.getOwnPropertySymbols(part).length > 0) return undefined;
    const names = Object.getOwnPropertyNames(part);
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(part, name);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    }

    const stack = new Set<object>([part]);
    const type = phasePartFieldToken(part, "type", stack);
    const text = phasePartFieldToken(part, "text", stack);
    const metadata = phasePartFieldToken(part, "metadata", stack);
    const synthetic = phasePartFieldToken(part, "synthetic", stack);
    const cache = phasePartFieldToken(part, "cache", stack);
    const native = phasePartFieldToken(part, "native", stack);
    if (
      type === undefined ||
      text === undefined ||
      metadata === undefined ||
      synthetic === undefined ||
      cache === undefined ||
      native === undefined
    ) {
      return undefined;
    }

    const otherNames = names.filter((name) => !PHASE_KNOWN_PART_FIELDS.has(name)).sort();
    let other = PHASE_ABSENT_TOKEN;
    if (otherNames.length > 0) {
      const entries: string[] = [];
      for (const name of otherNames) {
        const descriptor = Object.getOwnPropertyDescriptor(part, name)!;
        const encoded = encodePhaseValue(descriptor.value, stack);
        if (encoded === undefined) return undefined;
        entries.push(`${JSON.stringify(name)}:${encoded}`);
      }
      other = sha256(`o{${entries.join(",")}}`);
    }

    return { kind: "fields", type, text, metadata, cache, synthetic, native, other };
  } catch {
    return undefined;
  }
}

/**
 * 从已有的稳定消息快照采集诊断签名，不重新读取 event.messages。
 * 失败时返回定位信息，供 unsupported-value 诊断使用；绝不抛错。
 */
function capturePhaseMessageSignature(
  snapshot: PhaseMessageSnapshot,
  options: { readonly skipPartIndex?: number } = {},
): PhaseSignatureCapture {
  try {
    const role = phaseValueToken(snapshot.fields.role);
    if (role === undefined) return { ok: false, field: "role", partIndex: null };
    const id = phaseValueToken(snapshot.fields.id);
    if (id === undefined) return { ok: false, field: "id", partIndex: null };
    const native = phaseValueToken(snapshot.fields.native);
    if (native === undefined) return { ok: false, field: "native", partIndex: null };
    const providerMetadata = phaseValueToken(snapshot.fields.providerMetadata);
    if (providerMetadata === undefined) {
      return { ok: false, field: "providerMetadata", partIndex: null };
    }

    const parts: PhasePartSignature[] = [];
    for (let index = 0; index < snapshot.parts.length; index += 1) {
      if (options.skipPartIndex !== undefined && index === options.skipPartIndex) continue;
      const part = phasePartSignature(snapshot.parts[index]);
      if (part === undefined) return { ok: false, field: null, partIndex: index };
      parts.push(part);
    }

    return {
      ok: true,
      signature: {
        contentIsArray: snapshot.contentIsArray,
        role,
        id,
        native,
        providerMetadata,
        parts,
      },
    };
  } catch {
    return { ok: false, field: null, partIndex: null };
  }
}

function phaseMismatchDetails(
  messageIndex: number | null,
  partIndex: number | null,
  reason: PhaseMismatchReason,
): PhaseMismatchDetails {
  return {
    firstMismatchMessageIndex: messageIndex,
    firstMismatchPartIndex: partIndex,
    firstMismatchReason: reason,
  };
}

function comparePhasePartSignatures(
  donorPart: PhasePartSignature,
  currentPart: PhasePartSignature,
  ignoreEphemeralCache: boolean,
): PhaseMismatchReason | undefined {
  if (donorPart.kind === "encoded" && currentPart.kind === "encoded") {
    return donorPart.token === currentPart.token ? undefined : "part-other";
  }
  if (donorPart.kind !== "fields" || currentPart.kind !== "fields") return "part-other";

  if (donorPart.type !== currentPart.type) return "part-type";
  if (donorPart.text !== currentPart.text) return "part-text";
  if (donorPart.metadata !== currentPart.metadata) return "part-metadata";
  if (donorPart.synthetic !== currentPart.synthetic) return "part-synthetic";
  if (donorPart.cache !== currentPart.cache) {
    const allowedAbsent = ignoreEphemeralCache && currentPart.cache === PHASE_ABSENT_TOKEN;
    if (!allowedAbsent) return "part-cache";
  }
  if (donorPart.native !== currentPart.native) return "part-native";
  if (donorPart.other !== currentPart.other) return "part-other";
  return undefined;
}

function classifyPhaseMessageMismatch(
  donorSignature: PhaseMessageSignature,
  currentSignature: PhaseMessageSignature,
  messageIndex: number,
  donor: PhaseDonor,
): PhaseMismatchDetails {
  // 消息级字段按固定顺序比较：role → id → native → providerMetadata。
  if (donorSignature.role !== currentSignature.role) {
    return phaseMismatchDetails(messageIndex, null, "role");
  }
  if (donorSignature.id !== currentSignature.id) {
    return phaseMismatchDetails(messageIndex, null, "id");
  }
  if (donorSignature.native !== currentSignature.native) {
    return phaseMismatchDetails(messageIndex, null, "native");
  }
  if (donorSignature.providerMetadata !== currentSignature.providerMetadata) {
    return phaseMismatchDetails(messageIndex, null, "providerMetadata");
  }

  const ignorePartIndex =
    donor.ephemeralCache && donor.ephemeralCache.messageIndex === messageIndex
      ? donor.ephemeralCache.comparisonPartIndex
      : undefined;
  const commonPartCount = Math.min(
    donorSignature.parts.length,
    currentSignature.parts.length,
  );
  for (let partIndex = 0; partIndex < commonPartCount; partIndex += 1) {
    const diff = comparePhasePartSignatures(
      donorSignature.parts[partIndex]!,
      currentSignature.parts[partIndex]!,
      partIndex === ignorePartIndex,
    );
    if (diff !== undefined) return phaseMismatchDetails(messageIndex, partIndex, diff);
  }

  if (donorSignature.parts.length !== currentSignature.parts.length) {
    const reason: PhaseMismatchReason =
      donorSignature.contentIsArray !== currentSignature.contentIsArray
        ? "content-shape"
        : "part-count";
    return phaseMismatchDetails(messageIndex, commonPartCount, reason);
  }

  return phaseMismatchDetails(messageIndex, null, "unknown");
}

/**
 * 基于既有稳定快照定位首个不匹配位置。
 * 只读取快照和 donor 中的哈希签名，不记录正文；任何诊断失败退化为 unknown，不抛错。
 */
function diagnosePhasePrefixMismatch(
  snapshots: readonly PhaseMessageSnapshot[],
  donor: PhaseDonor,
  commonMessageCount: number,
  truncated: boolean,
): PhaseMismatchDetails {
  try {
    if (truncated) {
      return phaseMismatchDetails(commonMessageCount, null, "truncated");
    }
    const messageIndex = commonMessageCount;
    const snapshot = snapshots[messageIndex];
    const donorSignature = donor.signatures?.[messageIndex];
    if (!snapshot || !donorSignature) {
      return phaseMismatchDetails(messageIndex, null, "unknown");
    }

    const current = capturePhaseMessageSignature(snapshot);
    if (!current.ok) {
      return phaseMismatchDetails(messageIndex, current.partIndex, "unsupported-value");
    }
    return classifyPhaseMessageMismatch(donorSignature, current.signature, messageIndex, donor);
  } catch {
    return phaseMismatchDetails(commonMessageCount, null, "unknown");
  }
}

function clonePhasePart(part: unknown): Record<string, unknown> | undefined {
  try {
    const cloned = structuredClone(part);
    if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return undefined;
    return cloned as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * 基于稳定快照复制消息容器并替换 content。
 *
 * 允许 SDK 类实例：新对象沿用快照记录的原型。所有键通过 `defineProperty` 写成数据属性，
 * 避免 `__proto__` 等自有键触发 `{}` 上的继承 setter。快照标记为不可复制时返回 undefined。
 */
function clonePhaseMessageContainer(
  snapshot: PhaseMessageSnapshot,
  content: readonly unknown[],
): MessageLike | undefined {
  const properties = snapshot.properties;
  if (!properties) return undefined;

  let hasContent = false;
  const clone = Object.create(snapshot.prototype) as Record<string, unknown>;
  for (const property of properties) {
    if (property.name === "content") hasContent = true;
    Object.defineProperty(clone, property.name, {
      value: property.name === "content" ? content : property.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (!hasContent) return undefined;
  return clone as unknown as MessageLike;
}
