/**
 * 插件内部共享的结构化类型。
 *
 * 这里刻意不直接依赖 `@opencode/plugin` 的事件类型：
 * 核心逻辑只需用到 `sessionID`、`model`、`system`、`messages`、`agent`
 * 这几个字段，保持结构兼容可以让纯逻辑单测不依赖 opencode 运行时。
 */

/** 本插件注册的四种 session hook。 */
export type RequestKind = "context" | "compaction" | "generate" | "title";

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

/** 四种 hook 事件的公共结构。title 事件没有 agent 字段。 */
export interface GuardEventLike {
  readonly sessionID: string;
  readonly model: ModelRefLike;
  readonly system: SystemPartLike[];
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

/** 某 session 最近一次请求（mem 修复后的最终状态）。 */
export interface RequestSnapshot {
  readonly kind: RequestKind;
  readonly agent?: string;
  readonly model: ModelSnapshot;
  readonly system: readonly SystemPartSnapshot[];
  readonly messages: readonly MessageSnapshot[];
  readonly at: number;
}

/**
 * mem 修复参照：最近一次 system 中恰含一个 memory_context part 的请求。
 * `parts` 是 system 数组的浅拷贝，保留 part 对象本身，修复时可原样插回
 * （包括其 cache 等字段）。
 */
export interface MemoryBaseline {
  readonly parts: readonly SystemPartLike[];
  readonly memIndex: number;
}

/** JSONL 日志事件。所有事件至少包含 type，ts 由 logger 补齐。 */
export type LogEvent = Record<string, unknown> & {
  readonly type: string;
  readonly ts?: string;
};
