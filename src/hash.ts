import { createHash } from "node:crypto";

/**
 * 通用指纹工具。
 *
 * 原先位于 guard.ts；phase 逻辑也需要稳定序列化，因此独立成模块，
 * 避免 guard 与 phase 之间形成循环依赖。
 */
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

export function safeString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
