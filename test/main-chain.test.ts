import { describe, expect, test } from "bun:test";
import { PHASE_RULE } from "../src/phase";
import type { CapturedEvent, Harness } from "./helpers";
import {
  assistantText,
  caseParts,
  createHarness,
  makeEvent,
  memoryPart,
  message,
  textPart,
  userText,
} from "./helpers";

const TOKENS = { input: 100, output: 10, reasoning: 2, cache: { read: 50, write: 5 } };

function ofType(harness: Harness, type: string): CapturedEvent[] {
  return harness.events.filter((event) => event.type === type);
}

async function publicEvent(harness: Harness, id: string, type: string, data: Record<string, unknown>): Promise<void> {
  await harness.guard.handlePublicEvent({ id, type, data });
}

async function compactionEnded(harness: Harness, id: string, tokens: unknown = TOKENS): Promise<void> {
  const data: Record<string, unknown> = { sessionID: "ses_test", reason: "auto", text: "摘要正文" };
  if (tokens !== undefined) data.tokens = tokens;
  await publicEvent(harness, id, "session.compaction.ended", data);
}

async function compactionFailed(harness: Harness, id: string, tokens?: unknown): Promise<void> {
  const data: Record<string, unknown> = { sessionID: "ses_test", reason: "auto", error: { message: "不应进入日志" } };
  if (tokens !== undefined) data.tokens = tokens;
  await publicEvent(harness, id, "session.compaction.failed", data);
}

describe("单主链旁路与基线隔离", () => {
  test("generate 改写 mem 文本不污染主链参照，后续 context 仍按原参照修复", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const memoryB = memoryPart("另一份画像");

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const before = harness.events.length;
    await harness.guard.handle(makeEvent([core, memoryB, tail], []), "generate");

    // generate 只记诊断：memory-changed 与 phase 只读诊断，没有主链 violation。
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["memory-changed", "phase-diagnostic"]);
    expect(ofType(harness, "violation")).toHaveLength(0);
    // 主链 mem 参照仍是原始 memory，未被 generate 的文本更新。
    expect(harness.state.get("ses_test")?.lastContextWithMemory?.parts[1]?.text).toBe(memory.text);

    const warm = makeEvent([core, tail], [userText("一"), userText("二")]);
    await harness.guard.handle(warm, "context");
    // 插回的是原始参照而非 generate 带来的新文本。
    expect(warm.system[1]).toEqual(memory);
    expect(ofType(harness, "violation")).toHaveLength(0);
    expect(ofType(harness, "chain-edge")[0]?.requestSeq).toBe(2);
  });

  test("多个 session 按 sessionID 隔离基线，fork 首条只建基线", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("甲")], { sessionID: "ses_a" }), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("乙")], { sessionID: "ses_b" }), "context");
    expect(harness.events).toHaveLength(0);

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("甲"), userText("甲二")], { sessionID: "ses_a" }),
      "context",
    );
    const changedTail = textPart("另一段尾巴");
    await harness.guard.handle(
      makeEvent([core, memory, changedTail], [userText("乙")], { sessionID: "ses_b" }),
      "context",
    );

    const edges = ofType(harness, "chain-edge");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.sessionID).toBe("ses_a");
    expect(edges[0]?.requestSeq).toBe(2);
    const violations = ofType(harness, "violation");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.sessionID).toBe("ses_b");
    expect(violations[0]?.requestSeq).toBe(2);
  });

  test("模型切换只重建可比基线不报 violation，随后同模型边正常记录", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const otherModel = { providerID: "other-provider", id: "other-model" };

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")], { model: otherModel }),
      "context",
    );

    expect(ofType(harness, "violation")).toHaveLength(0);
    expect(ofType(harness, "chain-edge")).toHaveLength(0);
    const switched = ofType(harness, "model-switch");
    expect(switched).toHaveLength(1);
    expect(switched[0]?.requestSeq).toBe(2);
    expect(switched[0]?.prevModel).toEqual({ providerID: "test-provider", id: "test-model" });
    expect(switched[0]?.model).toEqual(otherModel);
    expect(switched[0]?.systemChanged).toBe(false);

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二"), userText("三")], { model: otherModel }),
      "context",
    );
    const edge = ofType(harness, "chain-edge")[0]!;
    expect(edge.requestSeq).toBe(3);
    expect(edge.model).toEqual(otherModel);
  });

  test("compaction 模型与主链不同时只记 model-switch，尝试仍被 ended 转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const otherModel = { providerID: "other-provider", id: "other-model" };

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要请求")], { model: otherModel }),
      "compaction",
    );
    const slice = harness.events.slice(before);
    expect(slice.some((event) => event.type === "violation")).toBe(false);
    const switched = slice.find((event) => event.type === "model-switch")!;
    expect(switched.kind).toBe("compaction");
    expect(switched.requestSeq).toBe(2);
    expect(switched.model).toEqual(otherModel);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);

    await compactionEnded(harness, "evt-ended-model");
    const beforeContext = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要后的历史")]),
      "context",
    );
    expect(harness.events.slice(beforeContext).map((event) => event.type)).toEqual(["transition"]);
  });
});

describe("compaction 生命周期与转换", () => {
  test("compaction 只记录尝试不覆盖主链，成功后首条 context 只记一次 transition", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;
    expect(baselineRef).toBeDefined();

    const compaction = makeEvent([core, tail], [userText("一"), userText("二")]);
    await harness.guard.handle(compaction, "compaction");
    // mem 情形 A 已修复，修复后无残余 violation；但主链快照没有被 compaction 覆盖。
    expect(ofType(harness, "fix").some((event) => event.rule === "memory-context-restore")).toBe(true);
    expect(ofType(harness, "violation")).toHaveLength(0);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
    expect(harness.state.get("ses_test")?.pendingCompaction?.prevSeq).toBe(1);

    await compactionEnded(harness, "evt-ended-1");
    const usage = ofType(harness, "usage").at(-1)!;
    expect(usage.kind).toBe("compaction");
    expect(usage.requestSeq).toBe(2);
    expect(usage.tokensState).toBe("reported");

    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要"), userText("新问题")]),
      "context",
    );
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["transition"]);
    const transition = ofType(harness, "transition")[0]!;
    expect(transition.requestSeq).toBe(3);
    expect(transition.compactionSeq).toBe(2);
    expect(transition.systemChanged).toBe(false);
    expect(transition.messagesChanged).toBe(true);

    const beforeAppend = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要"), userText("新问题"), userText("继续")]),
      "context",
    );
    expect(harness.events.slice(beforeAppend).map((event) => event.type)).toEqual(["chain-edge"]);
    expect(ofType(harness, "transition")).toHaveLength(1);
  });

  test("compaction 尾段不可恢复时仍报残余 violation，转换后基线已更新", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;

    // 情形 B 只补回 mem，尾段仍缺失：这是修复后的残余 system 变化。
    await harness.guard.handle(makeEvent([core], [userText("一")]), "compaction");
    const violation = ofType(harness, "violation")[0]!;
    expect(violation.kind).toBe("compaction");
    expect(violation.prevKind).toBe("context");
    expect(violation.systemChanged).toBe(true);
    expect(violation.fixed).toBe(true);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);

    await compactionEnded(harness, "evt-ended-tail");
    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("新的历史")]),
      "context",
    );
    // system 与转换前主链一致，历史替换被 transition 吸收，不再报 violation。
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["transition"]);
  });

  test("phase reminder 在 compaction 完整恢复时无残余 violation 且不进入主链快照", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const reminder = {
      type: "text",
      synthetic: true,
      text: "<system-reminder>\nphase 提醒\n</system-reminder>",
      metadata: { "oh-my-opencode-slim.phaseReminder": true },
    };
    const donorMessages = [
      message("user", [{ type: "text", text: "请实现功能" }, reminder]),
      assistantText("先看代码"),
      userText("继续"),
    ];
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;

    const stripped = [
      message("user", [{ type: "text", text: "请实现功能" }]),
      assistantText("先看代码"),
      userText("继续"),
      assistantText("工具后的回复"),
    ];
    const compaction = makeEvent([core], stripped);
    await harness.guard.handle(compaction, "compaction");

    const phaseFix = ofType(harness, "fix").find((event) => event.rule === PHASE_RULE)!;
    expect(phaseFix).toBeDefined();
    // 恢复后的出站评估包含已恢复的 reminder；临时 hint 只是末尾追加。
    expect(ofType(harness, "violation")).toHaveLength(0);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    const restoredParts = compaction.messages[0]!.content as unknown[];
    expect(restoredParts).toHaveLength(2);
    expect(compaction.messages).toHaveLength(stripped.length + 1);
  });

  test("compaction 失败后旧主链继续正常比较", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionFailed(harness, "evt-failed-1");
    const usage = ofType(harness, "usage").at(-1)!;
    expect(usage.source).toBe("compaction-failed");
    expect(usage.requestSeq).toBe(2);
    expect(usage.tokensState).toBe("unreported");
    expect(usage.tokens).toBeNull();
    expect(JSON.stringify(usage)).not.toContain("不应进入日志");
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();

    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("被替换的历史")]),
      "context",
    );
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["violation"]);
    expect(ofType(harness, "transition")).toHaveLength(0);
  });

  test("transition 同时有独立 system 异常时仍以 violation 可见", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-sys");

    const changedTail = textPart("被独立改写的尾段");
    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, changedTail], [userText("摘要后的历史")]),
      "context",
    );
    const slice = harness.events.slice(before);
    expect(slice.map((event) => event.type)).toEqual(["transition", "violation"]);
    const violation = slice[1]!;
    expect(violation.transition).toBe(true);
    expect(violation.systemChanged).toBe(true);

    // 转换后的新基线是这条 context：后续同 system 的追加是正常边。
    const beforeAppend = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, changedTail], [userText("摘要后的历史"), userText("继续")]),
      "context",
    );
    expect(harness.events.slice(beforeAppend).map((event) => event.type)).toEqual(["chain-edge"]);
  });

  test("没有 compaction 尝试时 ended 不产生转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await compactionEnded(harness, "evt-ended-orphan");
    expect(ofType(harness, "usage")[0]?.requestSeq).toBeNull();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("替换")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);
  });

  test("compaction 与 ended 之间插入 context 后，迟到的 ended 不豁免其后请求", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    await compactionEnded(harness, "evt-ended-late");

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("被替换")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);
  });

  test("重复 ended 只记一次 usage 且只转换一次", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-dup");
    await compactionEnded(harness, "evt-ended-dup");
    expect(ofType(harness, "usage")).toHaveLength(1);

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("摘要")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(1);
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要"), userText("继续")]),
      "context",
    );
    expect(ofType(harness, "transition")).toHaveLength(1);
    expect(ofType(harness, "violation")).toHaveLength(0);
  });

  test("连续两次 compaction 尝试后 ended 因歧义不产生转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-ambiguous");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("替换")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);
  });

  test("failed 之后的迟到 ended 不产生转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionFailed(harness, "evt-failed-late");
    await compactionEnded(harness, "evt-ended-after-failed");

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("替换")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);
  });

  test("上游预置 compaction.result 时不当作实际请求破坏，转换仍由 ended 决定", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;

    const preset = makeEvent([core], [], { result: { summary: "预置摘要" } });
    const before = harness.events.length;
    await harness.guard.handle(preset, "compaction");
    // 没有真实模型请求：不修复、不报 violation、不写修复诊断。
    expect(harness.events.slice(before)).toHaveLength(0);
    expect(preset.system).toHaveLength(1);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);

    await compactionEnded(harness, "evt-ended-preset", null);
    expect(ofType(harness, "usage").at(-1)?.tokensState).toBe("unreported");

    const beforeContext = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要后的历史")]),
      "context",
    );
    expect(harness.events.slice(beforeContext).map((event) => event.type)).toEqual(["transition"]);
  });

  test("generate 夹在 ended 与转换 context 之间不消费转换标记", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-generate");
    await harness.guard.handle(makeEvent([core], []), "generate");

    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要后的历史")]),
      "context",
    );
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["transition"]);
  });

  test("无主链前驱时 ended 不给首条 context 记 transition", async () => {
    const harness = createHarness();
    const { core } = caseParts();

    await harness.guard.handle(makeEvent([core], [userText("一")]), "compaction");
    await publicEvent(harness, "evt-ended-first", "session.compaction.ended", {
      sessionID: "ses_test",
      reason: "manual",
      text: "摘要",
    });
    const before = harness.events.length;
    await harness.guard.handle(makeEvent([core], [userText("一")]), "context");
    expect(harness.events.slice(before)).toHaveLength(0);
    expect(ofType(harness, "transition")).toHaveLength(0);
  });
});

describe("正常边分母", () => {
  test("chain-edge 与 violation 共享字节口径可加总为主链分母", async () => {
    const harness = createHarness();

    await harness.guard.handle(makeEvent([textPart("sys")], [userText("one")]), "context");
    expect(harness.events).toHaveLength(0);
    await harness.guard.handle(
      makeEvent([textPart("sys")], [userText("one"), assistantText("two")]),
      "context",
    );
    await harness.guard.handle(makeEvent([textPart("sys")], [userText("ONE")]), "context");

    const edge = ofType(harness, "chain-edge")[0]!;
    // system「sys」3 +「one」3 = 6，正常追加边公共前缀等于上一轮总量。
    expect(edge.prevTotalBytes).toBe(6);
    expect(edge.commonPrefixBytes).toBe(6);
    expect(edge.requestSeq).toBe(2);
    const violation = ofType(harness, "violation")[0]!;
    // 上一轮总量 3+3+3=9，首条消息正文在 part 边界处分歧，只保住 system 的 3 字节。
    expect(violation.prevTotalBytes).toBe(9);
    expect(violation.commonPrefixBytes).toBe(3);
    expect(violation.requestSeq).toBe(3);
    expect(violation.transition).toBe(false);
    expect(Number(edge.prevTotalBytes) + Number(violation.prevTotalBytes)).toBe(15);
  });
});

describe("usage 公开事件", () => {
  test("step ended 记录 reported 与 zero，failed 无 tokens 记 unreported", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await publicEvent(harness, "evt-end-1", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_1",
      finish: "stop",
      cost: 1.5,
      tokens: TOKENS,
    });
    let usage = ofType(harness, "usage").at(-1)!;
    expect(usage.kind).toBe("primary");
    expect(usage.source).toBe("step-ended");
    expect(usage.assistantMessageID).toBe("msg_1");
    expect(usage.finish).toBe("stop");
    // 保守收敛：primary usage 不自动绑定 Guard 序号，恒 null；assistantMessageID 供外部精确 join。
    expect(usage.requestSeq).toBeNull();
    expect(usage.tokensState).toBe("reported");
    expect(usage.tokens).toEqual({ input: 100, output: 10, reasoning: 2, cacheRead: 50, cacheWrite: 5 });
    expect("cost" in usage).toBe(false);

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("好")]),
      "context",
    );
    await publicEvent(harness, "evt-end-2", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_2",
      finish: "stop",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    usage = ofType(harness, "usage").at(-1)!;
    expect(usage.tokensState).toBe("zero");
    expect(usage.tokens).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    expect(usage.requestSeq).toBeNull();

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("好"), userText("二")]),
      "context",
    );
    await publicEvent(harness, "evt-fail-3", "session.step.failed", {
      sessionID: "ses_test",
      assistantMessageID: "msg_3",
      error: { message: "秘密错误正文不应进入日志" },
    });
    usage = ofType(harness, "usage").at(-1)!;
    expect(usage.source).toBe("step-failed");
    expect(usage.tokensState).toBe("unreported");
    expect(usage.tokens).toBeNull();
    expect(usage.finish).toBeNull();
    expect(usage.requestSeq).toBeNull();
    expect(JSON.stringify(usage)).not.toContain("秘密错误正文");
  });

  test("交错投递 started 被忽略，两个 primary usage 均 requestSeq 为 null 且 ID 与 tokens 不丢", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    // started(A) → context#1 → started(B) → context#2 → ended(A) → ended(B)：
    // 首版不再订阅/处理 started，即使外部直接投递也应被忽略、不产生任何绑定或日志。
    await publicEvent(harness, "evt-a-start", "session.step.started", {
      sessionID: "ses_test",
      assistantMessageID: "msg_a",
    });
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await publicEvent(harness, "evt-b-start", "session.step.started", {
      sessionID: "ses_test",
      assistantMessageID: "msg_b",
    });
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    await publicEvent(harness, "evt-a-end", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_a",
      finish: "stop",
      tokens: TOKENS,
    });
    await publicEvent(harness, "evt-b-end", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_b",
      finish: "stop",
      tokens: TOKENS,
    });

    const usages = ofType(harness, "usage");
    expect(usages).toHaveLength(2);
    expect(usages.map((event) => event.assistantMessageID)).toEqual(["msg_a", "msg_b"]);
    expect(usages.map((event) => event.requestSeq)).toEqual([null, null]);
    for (const usage of usages) {
      expect(usage.tokensState).toBe("reported");
      expect(usage.tokens).toEqual({ input: 100, output: 10, reasoning: 2, cacheRead: 50, cacheWrite: 5 });
    }
  });

  test("重复 ended 与迟到终止不重复记账，started 投递被忽略", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await publicEvent(harness, "evt-start-dup", "session.step.started", {
      sessionID: "ses_test",
      assistantMessageID: "msg_dup",
    });
    await publicEvent(harness, "evt-end-dup", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_dup",
      finish: "stop",
      tokens: TOKENS,
    });
    // 同一事件 id 重投与不同 id 的重复终止都只记一次（terminal 按 assistantMessageID 去重）。
    await publicEvent(harness, "evt-end-dup", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_dup",
      finish: "stop",
      tokens: TOKENS,
    });
    await publicEvent(harness, "evt-end-dup-other-id", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_dup",
      finish: "stop",
      tokens: TOKENS,
    });
    expect(ofType(harness, "usage")).toHaveLength(1);
    expect(ofType(harness, "usage")[0]?.requestSeq).toBeNull();
    expect(ofType(harness, "usage")[0]?.assistantMessageID).toBe("msg_dup");

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    // 下一轮迟到的重复终止仍被去重；新的终止正常记录且序号恒 null。
    await publicEvent(harness, "evt-end-late-dup", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_dup",
      finish: "stop",
      tokens: TOKENS,
    });
    await publicEvent(harness, "evt-end-next", "session.step.ended", {
      sessionID: "ses_test",
      assistantMessageID: "msg_next",
      finish: "stop",
      tokens: TOKENS,
    });
    expect(ofType(harness, "usage")).toHaveLength(2);
    expect(ofType(harness, "usage").at(-1)?.assistantMessageID).toBe("msg_next");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
  });

  test("畸形公开事件被忽略且不抛错", async () => {
    const harness = createHarness();
    await expect(harness.guard.handlePublicEvent(null)).resolves.toBeUndefined();
    await expect(harness.guard.handlePublicEvent({})).resolves.toBeUndefined();
    await expect(
      harness.guard.handlePublicEvent({ type: "session.unknown", data: { sessionID: "ses_test" } }),
    ).resolves.toBeUndefined();
    await expect(
      harness.guard.handlePublicEvent({ type: "session.step.ended", data: null }),
    ).resolves.toBeUndefined();
    await expect(
      harness.guard.handlePublicEvent({ type: "session.step.ended", data: {} }),
    ).resolves.toBeUndefined();
    expect(harness.events).toHaveLength(0);
  });

  test("部分缺失的 tokens 保留已报计数，缺失项记 null 不补零", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-partial", { input: 7 });
    const usage = ofType(harness, "usage").at(-1)!;
    expect(usage.kind).toBe("compaction");
    expect(usage.requestSeq).toBe(2);
    expect(usage.tokensState).toBe("reported");
    expect(usage.tokens).toEqual({ input: 7, output: null, reasoning: null, cacheRead: null, cacheWrite: null });
  });
});

describe("arbiter 回归：未结算 compaction 计数与整批粘滞", () => {
  test("旧 A 过期后迟到 ended 不得结算新 B，整批歧义粘滞不恢复", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "compaction",
    );
    const entry = harness.state.get("ses_test")!;
    expect(entry.unsettledCompactionCount).toBe(2);
    expect(entry.pendingCompaction?.seq).toBe(4);
    expect(entry.pendingCompaction?.ambiguous).toBe(true);

    // 迟到的 A 的 ended：只递减计数，歧义整批粘滞，不结算 B、不置转换。
    await compactionEnded(harness, "evt-late-a-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(4);
    expect(harness.state.get("ses_test")?.pendingCompaction?.ambiguous).toBe(true);
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();
    expect(harness.state.get("ses_test")?.unsettledCompactionCount).toBe(1);

    // B 的终止到达时计数虽降到 1，但整批已歧义：仍不回填 seq、不置转换。
    await compactionEnded(harness, "evt-b-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();
    expect(harness.state.get("ses_test")?.unsettledCompactionCount).toBe(0);

    const before = harness.events.length;
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("摘要")]), "context");
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["violation"]);
    expect(ofType(harness, "transition")).toHaveLength(0);
  });

  test("旧 A 过期后迟到 failed 不得清除新 B，整批最终不置转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "compaction",
    );

    await compactionFailed(harness, "evt-late-a-failed");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(4);
    expect(harness.state.get("ses_test")?.pendingCompaction?.ambiguous).toBe(true);
    expect(harness.state.get("ses_test")?.unsettledCompactionCount).toBe(1);

    await compactionEnded(harness, "evt-b-ended-after-late-failed");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("摘要")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);
  });

  test("反序终止整批作废后，全新无歧义 compaction 可恢复转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    // context#1 → compaction A#2 → context#3 → compaction B#4 → failed(B) → ended(A旧) → context#5：
    // 两个终止都不得错绑（整批歧义），#5 不得被 transition 豁免。
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "compaction",
    );
    await compactionFailed(harness, "evt-b-failed-first");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    await compactionEnded(harness, "evt-a-ended-late");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.unsettledCompactionCount).toBe(0);

    const before = harness.events.length;
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("被替换的历史")]), "context");
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["violation"]);
    expect(ofType(harness, "transition")).toHaveLength(0);

    // 计数归零后新批次无歧义：正常结算并转换。
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("被替换的历史")]),
      "compaction",
    );
    await compactionEnded(harness, "evt-fresh-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBe(6);
    const beforeTransition = harness.events.length;
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("新摘要")]), "context");
    expect(harness.events.slice(beforeTransition).map((event) => event.type)).toEqual(["transition"]);
    expect(ofType(harness, "transition")).toHaveLength(1);
  });

  test("连续两次尝试的两个终止都因整批歧义不绑定，额外重复终止不二次转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");

    await compactionEnded(harness, "evt-batch-first-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();

    await compactionEnded(harness, "evt-batch-second-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("摘要")]), "context");
    expect(ofType(harness, "transition")).toHaveLength(0);
    expect(ofType(harness, "violation")).toHaveLength(1);

    // 重复的额外 ended（不同 id）：无未结算尝试，只记 usage null，不再置转换。
    await compactionEnded(harness, "evt-batch-extra-ended");
    expect(ofType(harness, "usage").at(-1)?.requestSeq).toBeNull();
    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("摘要"), userText("继续")]),
      "context",
    );
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["chain-edge"]);
    expect(ofType(harness, "transition")).toHaveLength(0);
  });
});

describe("arbiter 回归：独立提交与转换不泄漏", () => {
  const reminderPart = {
    type: "text",
    synthetic: true,
    text: "<system-reminder>\nphase 提醒\n</system-reminder>",
    metadata: { "oh-my-opencode-slim.phaseReminder": true },
  };

  function donorMessages(): Array<ReturnType<typeof message>> {
    return [
      message("user", [{ type: "text", text: "请实现功能" }, reminderPart]),
      assistantText("先看代码"),
      userText("继续"),
    ];
  }

  function strippedMessages(): Array<ReturnType<typeof message>> {
    return [
      message("user", [{ type: "text", text: "请实现功能" }]),
      assistantText("先看代码"),
      userText("继续"),
    ];
  }

  test("transition 首条 context 的 system 不可写时仍推进主链并消费转换", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-unwritable");

    // 首条转换 context 缺 mem 且 event 被冻结：mem 赋值失败独立降级，
    // 按实际未修复 system 继续转换判定与主链推进，不泄漏标记到下一条。
    const frozenContext = makeEvent([core, tail], [userText("摘要后的历史")]);
    Object.freeze(frozenContext);
    const before = harness.events.length;
    await harness.guard.handle(frozenContext, "context");
    const slice = harness.events.slice(before);
    expect(slice.map((event) => event.type)).toEqual(["fix-skipped", "transition", "violation"]);
    expect(slice[0]?.reason).toBe("commit-failed");
    expect(slice[0]?.rule).toBe("memory-context-restore");
    expect(slice[2]?.transition).toBe(true);
    expect(slice[2]?.fixed).toBe(false);
    expect(frozenContext.system).toHaveLength(2);
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();
    expect(harness.state.get("ses_test")?.lastContext?.system).toHaveLength(2);

    // 下一条不再被迟到的转换标记豁免或重复标记：mem 参照仍是原始三段，
    // 本次恢复出站与上一条实际未修复出站不同，应为普通 violation（非 transition）。
    const beforeAppend = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, tail], [userText("摘要后的历史"), userText("继续")]),
      "context",
    );
    const appendSlice = harness.events.slice(beforeAppend);
    expect(appendSlice.map((event) => event.type)).toEqual(["fix", "violation"]);
    expect(appendSlice[1]?.transition).toBe(false);
    expect(ofType(harness, "transition")).toHaveLength(1);
  });

  test("mem 成功而 phase messages 不可写时两项独立提交", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], donorMessages()), "context");
    const compaction = makeEvent([core, tail], strippedMessages());
    Object.defineProperty(compaction, "messages", {
      value: compaction.messages,
      writable: false,
      configurable: false,
    });

    await harness.guard.handle(compaction, "compaction");

    // mem 已实际恢复出站并计入 fixed；phase 赋值失败降级，评估按未恢复 messages。
    expect(compaction.system.map((part) => part.text)).toEqual([core.text, memory.text, tail.text]);
    expect(ofType(harness, "fix").some((event) => event.rule === "memory-context-restore")).toBe(true);
    expect(ofType(harness, "fix").some((event) => event.rule === PHASE_RULE)).toBe(false);
    const skipped = ofType(harness, "fix-skipped").find((event) => event.rule === PHASE_RULE)!;
    expect(skipped.firstMismatchReason).toBe("commit-failed");
    const violation = ofType(harness, "violation")[0]!;
    expect(violation.fixed).toBe(true);
    expect(violation.systemChanged).toBe(false);
    expect(violation.messagesChanged).toBe(true);
  });

  test("phase 成功而 mem system 不可写时两项独立提交", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], donorMessages()), "context");
    const compaction = makeEvent([core, tail], strippedMessages());
    Object.defineProperty(compaction, "system", {
      value: compaction.system,
      writable: false,
      configurable: false,
    });

    await harness.guard.handle(compaction, "compaction");

    // phase 已实际恢复（含临时提示）并计入 fixed；mem 赋值失败降级，
    // 评估按实际未修复 system：残余 system 变化进入 violation。
    expect(compaction.system).toHaveLength(2);
    expect(ofType(harness, "fix").some((event) => event.rule === PHASE_RULE)).toBe(true);
    const memSkipped = ofType(harness, "fix-skipped").find((event) => event.rule === "memory-context-restore")!;
    expect(memSkipped.reason).toBe("commit-failed");
    expect(compaction.messages).toHaveLength(strippedMessages().length + 1);
    const violation = ofType(harness, "violation")[0]!;
    expect(violation.fixed).toBe(true);
    expect(violation.systemChanged).toBe(true);
  });

  test("快照不可构造的 context 不泄漏一次性 transition", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-snapshot-fail");
    expect(harness.state.get("ses_test")?.pendingTransition).toBeDefined();

    const broken = makeEvent([core, memory, tail], [
      { role: "user", get content() { throw new Error("读取失败"); } },
    ]);
    const before = harness.events.length;
    await harness.guard.handle(broken, "context");
    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["error"]);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.pendingTransition).toBeUndefined();

    // 下一条替换历史的 context 是普通变化（violation），不再享受已失效的转换豁免。
    const beforeNext = harness.events.length;
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("替换")]), "context");
    expect(harness.events.slice(beforeNext).map((event) => event.type)).toEqual(["violation"]);
    expect(ofType(harness, "transition")).toHaveLength(0);
  });

  test("transition 与模型切换同时发生时只记 transition 与 model-switch，不报跨模型 violation", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const otherModel = { providerID: "other-provider", id: "other-model" };

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "compaction");
    await compactionEnded(harness, "evt-ended-model-switch");

    const changedTail = textPart("跨模型后不同的尾段");
    const before = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, changedTail], [userText("摘要后的历史")], { model: otherModel }),
      "context",
    );
    const slice = harness.events.slice(before);
    expect(slice.map((event) => event.type)).toEqual(["transition", "model-switch"]);
    expect(slice.some((event) => event.type === "violation")).toBe(false);
    expect(slice[0]?.prevModel).toEqual({ providerID: "test-provider", id: "test-model" });
    expect(slice[0]?.model).toEqual(otherModel);
    expect(slice[1]?.systemChanged).toBe(true);

    // 新基线已建立：同模型追加为正常边，转换不重复。
    const beforeAppend = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, changedTail], [userText("摘要后的历史"), userText("继续")], { model: otherModel }),
      "context",
    );
    expect(harness.events.slice(beforeAppend).map((event) => event.type)).toEqual(["chain-edge"]);
    expect(ofType(harness, "transition")).toHaveLength(1);
  });

  test("符合 mem 恢复但 messages 稀疏时在赋值前拒绝，不写成功 fix", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;

    // 顶层 messages 有空洞（索引 1 不存在）：组合快照在赋值前构造时即被拒绝，
    // mem 候选不得已提交，走安全 error 路径（待写日志只剩 error）。
    const sparseMessages: Array<ReturnType<typeof userText> | undefined> = [userText("一")];
    sparseMessages.length = 2;
    const compaction = makeEvent([core, tail], [userText("一")]);
    // 直接替换为带空洞的同一数组引用（makeEvent 的展开会把空洞填成 undefined）。
    Object.defineProperty(compaction, "messages", { value: sparseMessages, writable: true });
    const before = harness.events.length;
    await harness.guard.handle(compaction, "compaction");

    expect(harness.events.slice(before).map((event) => event.type)).toEqual(["error"]);
    expect(ofType(harness, "fix")).toHaveLength(0);
    expect(compaction.system.map((part) => part.text)).toEqual([core.text, tail.text]);
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
  });
});
