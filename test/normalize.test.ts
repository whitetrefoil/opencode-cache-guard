import { describe, expect, test } from "bun:test";
import { normalizeMessage, stableStringify } from "../src/guard";
import { message } from "./helpers";

describe("消息规范化", () => {
  test("content 为 string、单个 text part、text part 数组时指纹等价", () => {
    const fromString = normalizeMessage(message("user", "hello world"));
    const fromSinglePart = normalizeMessage(message("user", { type: "text", text: "hello world" }));
    const fromArray = normalizeMessage(message("user", [{ type: "text", text: "hello world" }]));

    expect(fromString.hash).toBe(fromSinglePart.hash);
    expect(fromString.hash).toBe(fromArray.hash);
    expect(fromString.textLength).toBe(11);
    expect(fromString.head).toBe("hello world");
    expect(fromString.tail).toBe("hello world");
  });

  test("排除消息元素级 metadata；role 和文本相同则指纹相同", () => {
    const plain = normalizeMessage({ role: "user", content: "hello" });
    const withMetadata = normalizeMessage({
      role: "user",
      content: "hello",
      metadata: { storedOnly: true, timestamp: 123 },
    });
    const withPlainObjectMetadata = normalizeMessage({
      role: "user",
      content: "hello",
      metadata: { storedOnly: false },
    });

    expect(withMetadata.hash).toBe(plain.hash);
    expect(withPlainObjectMetadata.hash).toBe(plain.hash);
  });

  test("非文本 part 使用键排序后的稳定序列化，键顺序不影响指纹", () => {
    const left = normalizeMessage(
      message("tool", { type: "tool-result", result: { alpha: 1, beta: { x: true, y: false } } }),
    );
    const right = normalizeMessage(
      message("tool", { type: "tool-result", result: { beta: { y: false, x: true }, alpha: 1 } }),
    );

    expect(left.hash).toBe(right.hash);
    expect(left.textLength).toBe(0);
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });

  test("role 不同则消息指纹不同", () => {
    const user = normalizeMessage(message("user", "same"));
    const assistant = normalizeMessage(message("assistant", "same"));
    expect(user.hash).not.toBe(assistant.hash);
  });
});
