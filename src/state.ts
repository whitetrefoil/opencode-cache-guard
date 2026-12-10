import type { PhaseDiagnosticStatus, PhaseDonor } from "./phase";
import type { MemoryBaseline, RequestSnapshot } from "./types";

export interface SessionEntry {
  /** 最近一次请求（mem 修复后的最终状态）。 */
  last?: RequestSnapshot;
  /** 最近一次 system 恰含一个 memory_context part 的请求。 */
  lastWithMemory?: MemoryBaseline;
  /**
   * 已经记录过「没有修复参照」的日志。首条请求只建基线不记日志；
   * 对从未出现 memory_context 的 session，此标记避免之后每轮都刷同样的日志。
   */
  noBaselineReported?: boolean;
  /**
   * 最近一次正常 context 请求建立且仍有效的 phase reminder donor；
   * 后续 context 无 reminder、出现歧义或含无法精确编码的值时会清空。与 last 完全独立。
   */
  phaseDonor?: PhaseDonor;
  /**
   * 最近一次 generate phase 诊断的状态。仅用于去重：
   * warming 可能频繁发生，相同诊断状态不重复写日志。
   */
  lastPhaseDiagnostic?: PhaseDiagnosticStatus;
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
