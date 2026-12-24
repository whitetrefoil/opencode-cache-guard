import type { PhaseDiagnosticStatus, PhaseDonor } from "./phase";
import type { MemoryBaseline, RequestSnapshot } from "./types";

/** 一次 compaction hook 尝试与当时主链前驱的绑定。 */
export interface PendingCompaction {
  /** Guard 内部请求序号（compaction hook 的序号）。 */
  readonly seq: number;
  /** 尝试发生时主链 context 的序号；无主链基线时为 0。 */
  readonly prevSeq: number;
  /** 同一批次内一旦出现多个未结算尝试即整批粘滞为 true，计数递减不恢复；计数归零后下一批次重新判定。 */
  readonly ambiguous: boolean;
}

/** compaction.ended 成功后、等待下一条主链 context 消费的转换标记。 */
export interface PendingTransition {
  readonly compactionSeq: number;
  /** 转换绑定的主链前驱序号；无主链基线时为 0。 */
  readonly prevSeq: number;
}

export interface SessionEntry {
  /** 主链最近一次 context（安全修复后的实际出站状态）。compaction/generate 都不覆盖它。 */
  lastContext?: RequestSnapshot;
  /** 主链 seq：即 lastContext 的请求序号；无基线时未设置。 */
  lastContextSeq?: number;
  /** 最近一次已提交的 context/compaction 请求序号计数器。generate 不计数。 */
  requestSeq?: number;
  /** 主链 mem 参照：只由 context 更新，generate/compaction 只读使用。 */
  lastContextWithMemory?: MemoryBaseline;
  /**
   * 已经记录过「没有修复参照」的日志。首条主链请求只建基线不记日志；
   * 对从未出现 memory_context 的 session，此标记避免之后每轮都刷同样的日志。
   */
  noBaselineReported?: boolean;
  /**
   * 最近一次正常 context 请求建立且仍有效的 phase reminder donor；
   * 后续 context 无 reminder、出现歧义或含无法精确编码的值时会清空。与 lastContext 独立。
   */
  phaseDonor?: PhaseDonor;
  /**
   * 最近一次 generate phase 诊断的状态。仅用于去重：
   * warming 可能频繁发生，相同诊断状态不重复写日志。
   */
  lastPhaseDiagnostic?: PhaseDiagnosticStatus;
  /** 最近一次登记的未终止 compaction 尝试（结算候选）；主链推进不会遗忘它。 */
  pendingCompaction?: PendingCompaction;
  /** 已登记但尚未收到终止事件的 compaction 尝试数量。多个未结算时终止事件无法唯一对应。 */
  unsettledCompactionCount?: number;
  /** 已收到 compaction.ended、等待首条后续 context 消费的转换标记。 */
  pendingTransition?: PendingTransition;
  /** 已收到终止事件的 assistantMessageID，拒绝重复/迟到终止重复记账。 */
  seenStepTerminals?: Set<string>;
  /** 已处理过的公开事件 id（每 session），重复投递直接忽略。 */
  seenPublicEventIDs?: Set<string>;
}

/**
 * 每 session 状态的 LRU 容器。
 *
 * 使用 Map 的插入顺序实现 LRU：每次 get/getOrCreate 都把条目移到末尾；
 * 超出容量时淘汰最久未使用的 session。默认上限 32，与设计稿一致。
 */
export class StateStore {
  readonly capacity: number;
  private readonly entries = new Map<string, SessionEntry>();

  constructor(capacity = 32) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`StateStore 容量必须是正整数，收到 ${capacity}`);
    }
    this.capacity = capacity;
  }

  get size(): number {
    return this.entries.size;
  }

  has(sessionID: string): boolean {
    return this.entries.has(sessionID);
  }

  get(sessionID: string): SessionEntry | undefined {
    const entry = this.entries.get(sessionID);
    if (!entry) return undefined;
    this.touch(sessionID, entry);
    return entry;
  }

  getOrCreate(sessionID: string): SessionEntry {
    const existing = this.entries.get(sessionID);
    if (existing) {
      this.touch(sessionID, existing);
      return existing;
    }
    const entry: SessionEntry = {};
    this.entries.set(sessionID, entry);
    this.evict();
    return entry;
  }

  delete(sessionID: string): boolean {
    return this.entries.delete(sessionID);
  }

  clear(): void {
    this.entries.clear();
  }

  private touch(sessionID: string, entry: SessionEntry): void {
    this.entries.delete(sessionID);
    this.entries.set(sessionID, entry);
  }

  private evict(): void {
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      this.entries.delete(oldest.value);
    }
  }
}
