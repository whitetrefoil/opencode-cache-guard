import { describe, expect, test } from "bun:test";
import { StateStore } from "../src/state";

describe("session 状态 LRU", () => {
  test("默认容量为 32", () => {
    expect(new StateStore().capacity).toBe(32);
  });

  test("超出容量时淘汰最久未访问的 session", () => {
    const state = new StateStore(2);

    state.getOrCreate("a");
    state.getOrCreate("b");
    // 访问 a，使 b 成为最久未使用。
    state.get("a");
    state.getOrCreate("c");

    expect(state.size).toBe(2);
    expect(state.has("a")).toBe(true);
    expect(state.has("b")).toBe(false);
    expect(state.has("c")).toBe(true);
  });

  test("更新已有 session 会刷新其 LRU 位置", () => {
    const state = new StateStore(2);
    const first = state.getOrCreate("a");
    state.getOrCreate("b");

    first.lastContext = undefined;
    state.getOrCreate("a");
    state.getOrCreate("c");

    expect(state.has("a")).toBe(true);
    expect(state.has("b")).toBe(false);
  });

  test("delete 与 clear 可显式移除状态", () => {
    const state = new StateStore(2);
    state.getOrCreate("a");
    state.getOrCreate("b");

    expect(state.delete("a")).toBe(true);
    expect(state.has("a")).toBe(false);
    state.clear();
    expect(state.size).toBe(0);
  });

  test("非法容量被拒绝", () => {
    expect(() => new StateStore(0)).toThrow();
    expect(() => new StateStore(1.5)).toThrow();
  });
});
