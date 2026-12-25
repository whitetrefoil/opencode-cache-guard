/**
 * 插件内部共享的结构化类型。
 *
 * 这里刻意不直接依赖 `@opencode/plugin` 的事件类型：
 * 核心逻辑只需用到 `sessionID`、`model`、`system`、`messages`、`agent`
 * 这几个字段，保持结构兼容可以让纯逻辑单测不依赖 opencode 运行时。
 */

/** 本插件注册的三种 session hook。title 完全不参与主链监控，不在此注册。 */
export type RequestKind = "context" | "compaction" | "generate";

export interface ModelRefLike {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

/**
 * system 中的文本段。真实类型来自 `@opencode/ai` 的 SystemPart；
 * 这里只声明本插件会读取的字段，并允许额外字段存在。
 */
export interface SystemPartLike {
  readonly type: "text";
  readonly text: string;
  readonly cache?: unknown;
  readonly metadata?: Record<string, unknown>;
}

/** hook 事件中的消息。content 的形态不固定，交由规范化函数防御式处理。 */
export interface MessageLike {
  /** 稳定消息 ID；phase 专用指纹会包含它，避免同文换 ID 被误判为同一前缀。 */
  readonly id?: string;
  readonly role: string;
  /** 真实事件中 content 为 part 数组；phase 恢复通过替换整个消息对象来更新。 */
  readonly content: unknown;
  /** 宿主存储元数据；SDK 明确不发给模型，通用与 phase 指纹都不使用。 */
  readonly metadata?: Record<string, unknown>;
  /** 消息级 provider native 数据；phase 专用指纹会精确包含。 */
  readonly native?: Record<string, Record<string, unknown>>;
  /** `native` 的旧字段名；phase 专用指纹同样精确包含。 */
  readonly providerMetadata?: Record<string, Record<string, unknown>>;
}

/** 三种 hook 事件的公共结构。 */
export interface GuardEventLike {
  readonly sessionID: string;
  readonly model: ModelRefLike;
  system: SystemPartLike[];
  /**
   * compaction 事件可能被上游预置结果，从而跳过真实模型请求。
   * Guard 在最后执行，能看到该字段；非 undefined 表示本次不是实际出站请求。
   * 所有预置结果（含 Live Compact）一律完全只读：不修改 native.messages、
   * event.messages 或 result 本身。synthetic phase reminder 是请求级瞬态内容，
   * 不得持久化进 native.messages，否则宿主下次重新注入时会累积重复 reminder。
   */
  readonly result?: unknown;
  /**
   * 真实 hook 事件的 messages 属性可替换；phase 恢复会先在本地构造完整下一数组，
   * 再一次性赋值，避免恢复 host 与追加提示之间出现半修改。
   */
  messages: MessageLike[];
  readonly agent?: string;
}

/** system part 的快照。保留全文，便于计算分歧位置和摘录；metadata 被排除。 */
export interface SystemPartSnapshot {
  readonly type: string;
  readonly text: string;
  /** cache 字段的稳定序列化，用于精确比较和诊断。 */
  readonly cache: string;
  /** type + text + cache 的 sha256。 */
  readonly hash: string;
  /**
   * text 的 UTF-8 字节数（`Buffer.byteLength(text, "utf8")`）。
   * `snapshotSystemPart` 恒提供该字段；设为可选仅为兼容手写快照字面量，
   * 缺失时由字节估算函数按 text 现算降级。该字段仅存于内存快照，不写入日志
   * （日志走新建的诊断对象，键集合不变）。
   */
  readonly bytes?: number;
}

/**
 * 消息内单个 part 的内部跨度信息：哈希与 UTF-8 字节数。
 * 只放在 `RequestSnapshot.messageParts` 中，绝不写入 `MessageSnapshot`，
 * 避免 `violation` 日志序列化 `messages.prev/curr` 时把逐 part 数组带进
 * JSONL 单条约 8KB 的约束之外。
 */
export interface MessagePartSpan {
  /** 与规范化时计算的 part 指纹相同。 */
  readonly hash: string;
  /**
   * 该 part 的 UTF-8 字节数：文本 part 为文本字节数，非文本 part 为
   * `stableStringify(rawPart)` 的字节数（复用规范化已算出的序列化结果）。
   */
  readonly bytes: number;
}

/**
 * 消息快照。只存哈希与轻量诊断信息，不保留全文，避免长会话占用过多内存。
 * `head`/`tail` 是文本段拼接后的首尾摘录，最多各 120 字符。
 */
export interface MessageSnapshot {
  readonly role: string;
  readonly hash: string;
  readonly textLength: number;
  readonly head: string;
  readonly tail: string;
  readonly partCount: number;
}

export interface ModelSnapshot {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

/** 主链上最近一次 context 请求（安全修复后的实际出站状态）。 */
export interface RequestSnapshot {
  readonly kind: RequestKind;
  readonly agent?: string;
  readonly model: ModelSnapshot;
  readonly system: readonly SystemPartSnapshot[];
  readonly messages: readonly MessageSnapshot[];
  /**
   * 与 `messages` 下标平行的逐 part `{hash, bytes}` 内部列表，仅用于计算
   * `violation` 顶层 `prevTotalBytes`/`commonPrefixBytes`。
   * 设为可选：手写快照字面量缺失时按整条消息哈希降级比较。
   * 它不属于 `MessageSnapshot`，不会被写入日志。
   */
  readonly messageParts?: readonly (readonly MessagePartSpan[])[] | undefined;
  readonly at: number;
  /** Guard 内部的每 session 请求序号（仅主链 context 提交时写入快照），不写入日志对象本身。 */
  seq?: number;
}

/** 上游最近一次只含一个记忆块的独立副本，自动修复不覆盖此参照。 */
export interface MemoryBaseline {
  readonly parts: readonly SystemPartLike[];
  readonly memIndex: number;
}

/**
 * 公开事件订阅收到的原始事件（防御式读取）。
 * 真实形状为 `{ id, type, data }`，本插件只读取 type/id/data 中的计数与标识字段。
 */
export interface PublicEventLike {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly data?: unknown;
}

/** JSONL 日志事件。所有事件至少包含 type，ts 由 logger 补齐。 */
export type LogEvent = Record<string, unknown> & {
  readonly type: string;
  readonly ts?: string;
};
