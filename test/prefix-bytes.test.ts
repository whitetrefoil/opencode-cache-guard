import { describe, expect, test } from "bun:test";
import {
  diffRequestSnapshots,
  estimatePrefixBreakBytes,
  snapshotRequest,
  snapshotSystemPart,
  stableStringify,
} from "../src/guard";
import type { MessageLike, RequestSnapshot, SystemPartLike } from "../src/types";
import {
  asRecord,
  assistantText,
  caseParts,
  createHarness,
  eventTypes,
  makeEvent,
  message,
  textPart,
  userText,
} from "./helpers";

function makeSnapshot(
  system: readonly SystemPartLike[],
  messages: readonly MessageLike[] = [],
): RequestSnapshot {
  return snapshotRequest(makeEvent([...system], [...messages]), "context", 1_700_000_000_000);
}

describe("violation 字节估算的字节口径", () => {
  test("UTF-8 多字节字符与 emoji 代理对按 UTF-8 字节数而非 .length 计算", () => {
    const text = "中文😀";
    expect(text.length).toBe(4);
    expect(Buffer.byteLength(text, "utf8")).toBe(10);

    const systemPart = snapshotSystemPart(textPart(text));
    expect(systemPart.bytes).toBe(10);

    const fromTextPart = makeSnapshot([], [message("user", [{ type: "text", text }])]);
    expect(fromTextPart.messageParts?.[0]?.[0]?.bytes).toBe(10);

    const fromString = makeSnapshot([], [assistantText(text)]);
    expect(fromString.messageParts?.[0]?.[0]?.bytes).toBe(10);
  });

  test("公共前缀落入半边 emoji 代理对时回退到完整码点边界", () => {
    // 😀 与 😁 共用同一个高代理（0xD83D），只差低代理：朴素字符前缀会停在代理对中间，
    // 必须回退一步，只保留回退点之前的完整字符字节。
    const prev = makeSnapshot([textPart("😀x")]);
    const curr = makeSnapshot([textPart("😁x")]);
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 5, commonPrefixBytes: 0 });

    const prevWithPrefix = makeSnapshot([textPart("a😀b")]);
    const currWithPrefix = makeSnapshot([textPart("a😁b")]);
    expect(estimatePrefixBreakBytes(prevWithPrefix, currWithPrefix)).toEqual({
      prevTotalBytes: 6,
      commonPrefixBytes: 1,
    });
  });

  test("prevTotalBytes 汇总 system 与文本、非文本 part，非文本 part 字节数大于 0", () => {
    const toolPart = { type: "tool-result", output: "hi" };
    expect(stableStringify(toolPart)).toBe('{"output":"hi","type":"tool-result"}');

    const system = [textPart("abc")];
    const messages: MessageLike[] = [
      userText("中文"),
      message("tool", [toolPart]),
      message("user", [{ type: "text", text: "a😀" }]),
    ];
    const prev = makeSnapshot(system, messages);
    // system 3 + user「中文」6 + 非文本序列化 36 + 「a😀」5 = 50
    expect(prev.messages[1]?.textLength).toBe(0);
    expect(prev.messageParts?.[1]?.[0]?.bytes).toBe(36);

    // 内容完全相同的两个快照，公共前缀应等于上一轮总量。
    expect(estimatePrefixBreakBytes(prev, makeSnapshot(system, messages))).toEqual({
      prevTotalBytes: 50,
      commonPrefixBytes: 50,
    });
  });
});

describe("violation 字节估算的 system 分歧", () => {
  test("system 首个 part 中段修改时公共字节为前缀的精确 UTF-8 字节数", () => {
    const prev = makeSnapshot([textPart("hello世界"), textPart("tail")], [userText("msg")]);
    const curr = makeSnapshot([textPart("hello世X"), textPart("tail")], [userText("msg")]);
    // 公共前缀「hello世」= 5 + 3 = 8；总量 11 + 4 + 3 = 18
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 18, commonPrefixBytes: 8 });
  });

  test("system 仅 type/cache 变化但 text 相同时该 part 计 0 公共字节", () => {
    const prev = makeSnapshot(
      [textPart("first"), textPart("same"), textPart("third")],
      [userText("hello")],
    );
    const curr = makeSnapshot(
      [textPart("first"), { ...textPart("same"), cache: { type: "ephemeral" } }, textPart("third")],
      [userText("hello")],
    );
    // 只有第一个 part「first」的 5 字节是公共前缀
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 19, commonPrefixBytes: 5 });
  });

  test("system 尾部 part 被删除时公共字节停在保留 part 末尾", () => {
    const prev = makeSnapshot([textPart("ab"), textPart("cdef")], [userText("xy")]);
    const curr = makeSnapshot([textPart("ab")], [userText("xy")]);
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 8, commonPrefixBytes: 2 });
  });

  test("system 已分歧时即使 messages 完全相同也不计入任何 messages 字节", () => {
    const prev = makeSnapshot([textPart("AB"), textPart("CD")], [userText("123456")]);
    const curr = makeSnapshot([textPart("AX"), textPart("CD")], [userText("123456")]);
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 10, commonPrefixBytes: 1 });
  });
});

describe("violation 字节估算的 messages 分歧", () => {
  test("首条 user 消息末尾追加独立 part 时该消息前面的 part 字节全部计入公共前缀", () => {
    const prev = makeSnapshot(
      [textPart("sys")],
      [
        message("user", [
          { type: "text", text: "hello" },
          { type: "text", text: "second" },
        ]),
        assistantText("ok"),
      ],
    );
    const curr = makeSnapshot(
      [textPart("sys")],
      [
        message("user", [
          { type: "text", text: "hello" },
          { type: "text", text: "second" },
          {
            type: "text",
            text: "<phase-reminder>…</phase-reminder>",
            synthetic: true,
            metadata: { "oh-my-opencode-slim.phaseReminder": true },
          },
        ]),
        assistantText("ok"),
      ],
    );

    expect(diffRequestSnapshots(prev, curr)).not.toBeNull();
    // system 3 + 「hello」5 + 「second」6 = 14；追加 part 之后的内容都不在公共前缀内
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 16, commonPrefixBytes: 14 });
  });

  test("中间 tool part 内容变化时只保住该分歧 part 之前的字节", () => {
    const prev = makeSnapshot(
      [textPart("s")],
      [
        message("user", [
          { type: "text", text: "keep" },
          { type: "tool-result", output: "old" },
          { type: "text", text: "after" },
        ]),
      ],
    );
    const curr = makeSnapshot(
      [textPart("s")],
      [
        message("user", [
          { type: "text", text: "keep" },
          { type: "tool-result", output: "new!" },
          { type: "text", text: "after" },
        ]),
      ],
    );

    expect(prev.messageParts?.[0]?.[1]?.bytes).toBe(37);
    // system 1 + 「keep」4 = 5；总量 1 + 4 + 37 + 5 = 47
    expect(estimatePrefixBreakBytes(prev, curr)).toEqual({ prevTotalBytes: 47, commonPrefixBytes: 5 });
  });

  test("整条消息被改写时公共字节停在该消息起点（只含 system 字节）", () => {
    const byRole = estimatePrefixBreakBytes(
      makeSnapshot([textPart("sys!")], [userText("hello")]),
      makeSnapshot([textPart("sys!")], [assistantText("hello")]),
    );
    expect(byRole).toEqual({ prevTotalBytes: 9, commonPrefixBytes: 4 });

    const byFirstPart = estimatePrefixBreakBytes(
      makeSnapshot([textPart("sys!")], [userText("hello"), assistantText("world")]),
      makeSnapshot([textPart("sys!")], [userText("HELLO"), assistantText("world")]),
    );
    expect(byFirstPart).toEqual({ prevTotalBytes: 14, commonPrefixBytes: 4 });
  });

  test("尾部纯截断时差值等于被截掉的尾部消息字节数", () => {
    const prev = makeSnapshot(
      [textPart("sys")],
      [userText("one"), assistantText("two!!"), userText("three")],
    );
    const curr = makeSnapshot([textPart("sys")], [userText("one")]);

    const estimate = estimatePrefixBreakBytes(prev, curr);
    expect(estimate).toEqual({ prevTotalBytes: 16, commonPrefixBytes: 6 });
    expect(estimate.prevTotalBytes - estimate.commonPrefixBytes).toBe(10);
  });

  test("纯末尾追加不产生 violation", async () => {
    const prev = makeSnapshot([textPart("sys")], [userText("one")]);
    const curr = makeSnapshot([textPart("sys")], [userText("one"), assistantText("two")]);
    expect(diffRequestSnapshots(prev, curr)).toBeNull();

    const harness = createHarness();
    await harness.guard.handle(makeEvent([textPart("sys")], [userText("one")]), "context");
    await harness.guard.handle(
      makeEvent([textPart("sys")], [userText("one"), assistantText("two")]),
      "context",
    );
    expect(harness.events.some((event) => event.type === "violation")).toBe(false);
  });

  test("内部逐 part 跨度或 system 字节缺失时有合理降级", () => {
    const prev = makeSnapshot(
      [textPart("sys")],
      [
        message("user", [
          { type: "text", text: "hello" },
          { type: "text", text: "second" },
        ]),
      ],
    );
    const curr = makeSnapshot(
      [textPart("sys")],
      [
        message("user", [
          { type: "text", text: "hello" },
          { type: "text", text: "second" },
          { type: "text", text: "extra" },
        ]),
      ],
    );
    // 无逐 part 跨度时退为整条消息哈希比较：哈希不同即停在该消息起点
    const degradedPrev: RequestSnapshot = { ...prev, messageParts: undefined };
    const degradedCurr: RequestSnapshot = { ...curr, messageParts: undefined };
    expect(estimatePrefixBreakBytes(degradedPrev, degradedCurr)).toEqual({
      prevTotalBytes: 14,
      commonPrefixBytes: 3,
    });

    // system part 缺 bytes 时按 text 现算字节数继续精确比对
    const sysPrev = makeSnapshot([textPart("hello世界")]);
    const sysCurr = makeSnapshot([textPart("hello世X")]);
    const strippedPrev: RequestSnapshot = {
      ...sysPrev,
      system: sysPrev.system.map((part) => ({ ...part, bytes: undefined })),
    };
    const strippedCurr: RequestSnapshot = {
      ...sysCurr,
      system: sysCurr.system.map((part) => ({ ...part, bytes: undefined })),
    };
    expect(estimatePrefixBreakBytes(strippedPrev, strippedCurr)).toEqual({
      prevTotalBytes: 11,
      commonPrefixBytes: 8,
    });
  });
});

describe("violation 日志的字节字段契约", () => {
  test("violation 顶层字段契约且既有子对象键集合完全不变", async () => {
    const harness = createHarness();
    await harness.guard.handle(
      makeEvent(
        [textPart("alpha"), textPart("beta!")],
        [userText("hello"), assistantText("world")],
      ),
      "context",
    );
    await harness.guard.handle(
      makeEvent(
        [textPart("alpha"), textPart("beta?")],
        [userText("HELLO"), assistantText("world")],
      ),
      "context",
    );

    // 本场景无 memory_context 参照，第二条请求会先记一次 fix-skipped(no-baseline)；
    // 这里只定位 violation 并核对它顶层新增的两键。
    const violation = harness.events.find((event) => event.type === "violation")!;
    expect(violation).toBeDefined();
    // system「alpha」5 + 分歧 part 内前缀「beta」4 = 9；总量 5 + 5 + 5 + 5 = 20
    expect(violation.prevTotalBytes).toBe(20);
    expect(violation.commonPrefixBytes).toBe(9);
    expect(Number.isSafeInteger(violation.prevTotalBytes)).toBe(true);
    expect(Number.isSafeInteger(violation.commonPrefixBytes)).toBe(true);

    const serialized = JSON.parse(JSON.stringify(violation)) as Record<string, unknown>;
    expect(Object.keys(serialized).sort()).toEqual([
      "agent",
      "commonPrefixBytes",
      "fixed",
      "kind",
      "messages",
      "messagesChanged",
      "model",
      "prevKind",
      "prevTotalBytes",
      "requestSeq",
      "sessionID",
      "system",
      "systemChanged",
      "transition",
      "type",
    ]);
    expect(JSON.stringify(serialized)).not.toContain('"messageParts"');
    expect(JSON.stringify(serialized)).not.toContain('"bytes":');

    const system = asRecord(serialized.system);
    expect(Object.keys(asRecord(system.prev)).sort()).toEqual(["after", "before", "textLength", "type"]);
    expect(Object.keys(asRecord(system.curr)).sort()).toEqual(["after", "before", "textLength", "type"]);

    const messages = asRecord(serialized.messages);
    expect(Object.keys(asRecord(messages.prev)).sort()).toEqual([
      "hash",
      "head",
      "partCount",
      "role",
      "tail",
      "textLength",
    ]);
    expect(Object.keys(asRecord(messages.curr)).sort()).toEqual([
      "hash",
      "head",
      "partCount",
      "role",
      "tail",
      "textLength",
    ]);

    // 逐 part 跨度只存在于内存快照的独立字段，不污染 MessageSnapshot 本身
    const entry = harness.state.get("ses_test");
    expect(Object.keys(entry!.lastContext!.messages[0]!).sort()).toEqual([
      "hash",
      "head",
      "partCount",
      "role",
      "tail",
      "textLength",
    ]);
    expect(entry!.lastContext!.messageParts?.[0]?.[0]?.bytes).toBe(5);
  });

  test("fix 等其他事件不带 prevTotalBytes 与 commonPrefixBytes", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, tail], [userText("一")]), "generate");

    expect(eventTypes(harness.events)).toEqual(["fix", "phase-diagnostic"]);
    for (const event of harness.events) {
      expect("prevTotalBytes" in event).toBe(false);
      expect("commonPrefixBytes" in event).toBe(false);
    }
  });
});
