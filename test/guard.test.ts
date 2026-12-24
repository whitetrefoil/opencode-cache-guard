import { describe, expect, test } from "bun:test";
import { findMemoryPartIndexes, planMemoryRestore } from "../src/guard";
import {
  asRecord,
  assistantText,
  caseParts,
  createHarness,
  eventTypes,
  makeEvent,
  memoryPart,
  textPart,
  userText,
} from "./helpers";

describe("前缀追加监控", () => {
  test("首条 context 只建基线，正常追加边记录 chain-edge 完整分母", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    expect(harness.events).toHaveLength(0);

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("好"), userText("二")]),
      "context",
    );

    expect(eventTypes(harness.events)).toEqual(["chain-edge"]);
    const edge = harness.events[0]!;
    expect(edge.kind).toBe("context");
    expect(edge.requestSeq).toBe(2);
    expect(edge.prevTotalBytes).toBe(edge.commonPrefixBytes);
    expect(edge.model).toEqual({ providerID: "test-provider", id: "test-model" });
  });

  test("system 任一 part 变化时判定违规，并记录首个分歧位置与摘录", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");

    const changedTail = textPart("围绕目标、约束和验收条件推进。但尾段被改写了。");
    const second = makeEvent([core, memory, changedTail], [userText("一")]);
    await harness.guard.handle(second, "context");

    expect(eventTypes(harness.events)).toEqual(["violation"]);
    const violation = harness.events[0]!;
    expect(violation.kind).toBe("context");
    expect(violation.prevKind).toBe("context");
    expect(violation.systemChanged).toBe(true);
    expect(violation.messagesChanged).toBe(false);
    expect(violation.fixed).toBe(false);

    const system = asRecord(violation.system);
    expect(system.changed).toBe(true);
    expect(system.firstDiffIndex).toBe(2);
    expect(typeof system.charIndex).toBe("number");
    const prev = asRecord(system.prev);
    const curr = asRecord(system.curr);
    expect(prev.textLength).toBe(tail.text.length);
    expect(curr.textLength).toBe(changedTail.text.length);
    expect(String(prev.after).length).toBeLessThanOrEqual(200);
    expect(String(curr.after).length).toBeLessThanOrEqual(200);

    const messages = asRecord(violation.messages);
    expect(messages.changed).toBe(false);
    expect(messages.appendOnly).toBe(true);
    expect(messages.prevLen).toBe(1);
    expect(messages.currLen).toBe(1);
  });

  test("已有消息被改写时判定违规（historyReplaced）", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("原始回复")]),
      "context",
    );
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("被替换的回复")]),
      "context",
    );

    expect(eventTypes(harness.events)).toEqual(["violation"]);
    const violation = harness.events[0]!;
    expect(violation.systemChanged).toBe(false);
    expect(violation.messagesChanged).toBe(true);

    const system = asRecord(violation.system);
    expect(system.changed).toBe(false);

    const messages = asRecord(violation.messages);
    expect(messages.changed).toBe(true);
    expect(messages.firstDiffIndex).toBe(1);
    expect(messages.historyReplaced).toBe(true);
    expect(messages.historyShortened).toBe(false);
    expect(asRecord(messages.prev).role).toBe("assistant");
    expect(asRecord(messages.curr).role).toBe("assistant");
  });

  test("消息历史缩短时判定违规（historyShortened）", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("好"), userText("二")]),
      "context",
    );
    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一"), assistantText("好")]), "context");

    expect(eventTypes(harness.events)).toEqual(["violation"]);
    const messages = asRecord(harness.events[0]!.messages);
    expect(messages.changed).toBe(true);
    expect(messages.firstDiffIndex).toBe(2);
    expect(messages.historyShortened).toBe(true);
    expect(messages.historyReplaced).toBe(false);
    expect(messages.curr).toBeNull();
    expect(asRecord(messages.prev).role).toBe("user");
  });

  test("generate 旁路不产生主链 violation，后续 context 仍与前一 context 比较", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    // generate 的截断历史没有任何主链意义：不报 violation，也不覆盖主链基线。
    await harness.guard.handle(makeEvent([core, memory, tail], []), "generate");
    expect(harness.events.some((event) => event.type === "violation")).toBe(false);
    expect(harness.state.get("ses_test")?.lastContext?.messages).toHaveLength(1);

    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), userText("二")]),
      "context",
    );

    expect(harness.events.some((event) => event.type === "violation")).toBe(false);
    const edge = harness.events.find((event) => event.type === "chain-edge")!;
    // generate 不消耗主链序号，也不成为比较前驱。
    expect(edge.requestSeq).toBe(2);
  });
});

describe("memory_context 修复", () => {
  test("情形 A：只丢失 mem part 时按原索引插回独立副本", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    expect(harness.events).toHaveLength(0);

    const warm = makeEvent([core, tail], [userText("一")]);
    await harness.guard.handle(warm, "generate");

    // generate 会额外写一条 phase 只读诊断；明确断言预期诊断，而不是过滤后忽略它。
    expect(eventTypes(harness.events)).toEqual(["fix", "phase-diagnostic"]);
    const fix = harness.events[0]!;
    expect(fix.rule).toBe("memory-context-restore");
    expect(fix.kind).toBe("generate");
    expect(fix.index).toBe(1);
    expect(fix.shape).toBe("A");
    expect(fix.memTextLength).toBe(memory.text.length);

    const diagnostic = harness.events[1]!;
    expect(diagnostic.kind).toBe("generate");
    expect(diagnostic.status).toBe("no-donor");
    expect(diagnostic.messageCount).toBe(1);
    expect(diagnostic.taggedPartCount).toBe(0);

    expect(warm.system).toHaveLength(3);
    expect(warm.system[1]).toEqual(memory);
    expect(warm.system.map((part) => part.text)).toEqual([core.text, memory.text, tail.text]);

    // 修复后系统与上一条完全一致，且消息只追加，因此没有 violation；
    // 这条正常主链边只新增 chain-edge 分母记录。
    const countAfterDiagnostic = harness.events.length;
    await harness.guard.handle(
      makeEvent([core, memory, tail], [userText("一"), assistantText("好")]),
      "context",
    );
    expect(harness.events.slice(countAfterDiagnostic).map((event) => event.type)).toEqual(["chain-edge"]);
  });

  test("情形 A 修复与消息违规独立：同一次请求可同时 fixed=true 且 messagesChanged=true", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");
    const warm = makeEvent([core, tail], [userText("被改写的消息")]);
    await harness.guard.handle(warm, "context");

    expect(eventTypes(harness.events)).toEqual(["fix", "violation"]);
    const violation = harness.events[1]!;
    expect(violation.fixed).toBe(true);
    expect(violation.systemChanged).toBe(false);
    expect(violation.messagesChanged).toBe(true);
  });

  test("情形 B：mem 及其后 part 一并丢失时追加到末尾，尾段丢失仍记录 violation", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");

    // 失败案例：warm 请求只剩核心指令，mem 与尾段都丢失。
    const warm = makeEvent([core], [userText("一")]);
    await harness.guard.handle(warm, "context");

    expect(eventTypes(harness.events)).toEqual(["fix", "violation"]);
    const fix = harness.events[0]!;
    expect(fix.index).toBe(1);
    expect(fix.shape).toBe("B");
    expect(warm.system).toHaveLength(2);
    expect(warm.system[1]).toEqual(memory);

    const violation = harness.events[1]!;
    expect(violation.fixed).toBe(true);
    expect(violation.systemChanged).toBe(true);
    const system = asRecord(violation.system);
    expect(system.firstDiffIndex).toBe(2);
    expect(asRecord(system.prev).textLength).toBe(tail.text.length);
    expect(system.curr).toBeNull();

    // lastContext 记录实际出站，修复参照保留完整尾段。
    const entry = harness.state.get("ses_test");
    expect(entry?.lastContext?.system).toHaveLength(2);
    expect(entry?.lastContextWithMemory?.parts).toHaveLength(3);
    expect(entry?.lastContextWithMemory?.memIndex).toBe(1);

    // 再次丢失时基于原始参照恢复，且不再产生 system violation（只记 fix 与正常边）。
    const warmAgain = makeEvent([core], [userText("一")]);
    await harness.guard.handle(warmAgain, "context");
    expect(eventTypes(harness.events)).toEqual(["fix", "violation", "fix", "chain-edge"]);
    expect(warmAgain.system).toHaveLength(2);
    expect(warmAgain.system[1]).toEqual(memory);
  });

  test("memory_context 文本改变时只记录 memory-changed，不修复，并更新参照", async () => {
    const harness = createHarness();
    const { core, tail } = caseParts();
    const memoryA = memoryPart("profile A");
    const memoryB = memoryPart("profile B");

    await harness.guard.handle(makeEvent([core, memoryA, tail], [userText("一")]), "context");

    const second = makeEvent([core, memoryB, tail], [userText("一")]);
    await harness.guard.handle(second, "context");

    expect(eventTypes(harness.events)).toEqual(["memory-changed", "violation"]);
    const changed = harness.events[0]!;
    expect(changed.rule).toBe("memory-context-restore");
    expect(changed.reason).toBe("text");
    expect(changed.prevIndex).toBe(1);
    expect(changed.currIndex).toBe(1);
    expect(changed.prevLength).toBe(memoryA.text.length);
    expect(changed.currLength).toBe(memoryB.text.length);
    expect(second.system[1]).toBe(memoryB);
    expect(harness.events[1]!.fixed).toBe(false);

    // 参照已更新为 memoryB；下一轮只缺 mem 时插回的是 memoryB。
    const warm = makeEvent([core, tail], [userText("一")]);
    await harness.guard.handle(warm, "context");
    expect(warm.system[1]).toEqual(memoryB);
    expect(eventTypes(harness.events).slice(-2)).toEqual(["fix", "chain-edge"]);
  });

  test("memory_context 索引变化时只记录 memory-changed，不修复", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");

    const moved = makeEvent([core, tail, memory], [userText("一")]);
    await harness.guard.handle(moved, "context");

    expect(eventTypes(harness.events)).toEqual(["memory-changed", "violation"]);
    const changed = harness.events[0]!;
    expect(changed.reason).toBe("index");
    expect(changed.prevIndex).toBe(1);
    expect(changed.currIndex).toBe(2);
    expect(moved.system[2]).toBe(memory);
    expect(harness.events[1]!.fixed).toBe(false);
    expect(harness.state.get("ses_test")?.lastContextWithMemory?.memIndex).toBe(2);
  });

  test("其余 system 部分同时变化时不修复，只记录 fix-skipped", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");

    const coreChanged = textPart(`${core.text}\n新增核心指令`);
    const tailChanged = textPart(`${tail.text}\n新增尾段`);
    const second = makeEvent([coreChanged, tailChanged], [userText("一")]);
    await harness.guard.handle(second, "context");

    expect(eventTypes(harness.events)).toEqual(["fix-skipped", "violation"]);
    const skipped = harness.events[0]!;
    expect(skipped.reason).toBe("system-mismatch");
    expect(skipped.prevLen).toBe(3);
    expect(skipped.currLen).toBe(2);
    expect(second.system).toHaveLength(2);
    expect(second.system).not.toContain(memory);
    expect(harness.state.get("ses_test")?.lastContextWithMemory?.parts).toHaveLength(3);
  });

  test("没有 mem 参照时不修复，只提示一次 no-baseline", async () => {
    const harness = createHarness();
    const { core, tail } = caseParts();

    // 首条请求只建基线，即使没有 mem 也不记日志。
    await harness.guard.handle(makeEvent([core, tail], [userText("一")]), "context");
    expect(harness.events).toHaveLength(0);

    const second = makeEvent([core], [userText("一"), assistantText("好")]);
    await harness.guard.handle(second, "context");
    expect(eventTypes(harness.events)).toEqual(["fix-skipped", "violation"]);
    expect(harness.events[0]!.reason).toBe("no-baseline");
    expect(second.system).toHaveLength(1);

    // 同一 session 不重复刷 no-baseline。
    await harness.guard.handle(
      makeEvent([core], [userText("一"), assistantText("好"), userText("二")]),
      "context",
    );
    expect(harness.events.filter((event) => event.type === "fix-skipped")).toHaveLength(1);
    expect(harness.events.some((event) => event.type === "fix")).toBe(false);
  });

  test("system 中存在多个 memory_context 时不修复，并保留旧参照", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const memoryExtra = memoryPart("extra");

    await harness.guard.handle(makeEvent([core, memory, tail], [userText("一")]), "context");

    const second = makeEvent([core, memory, memoryExtra, tail], [userText("一")]);
    await harness.guard.handle(second, "context");

    expect(eventTypes(harness.events)).toEqual(["fix-skipped", "violation"]);
    const skipped = harness.events[0]!;
    expect(skipped.reason).toBe("multiple-memory-parts");
    expect(skipped.memPartCount).toBe(2);
    expect(second.system).toHaveLength(4);

    const entry = harness.state.get("ses_test");
    expect(entry?.lastContextWithMemory?.parts).toHaveLength(3);
    expect(entry?.lastContextWithMemory?.memIndex).toBe(1);
  });

  test("首条请求即使有多个 memory_context 也只建基线，不记日志", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();

    const first = makeEvent([core, memory, memoryPart("extra"), tail], [userText("一")]);
    await harness.guard.handle(first, "context");

    expect(harness.events).toHaveLength(0);
    expect(first.system).toHaveLength(4);
    expect(harness.state.get("ses_test")?.lastContextWithMemory).toBeUndefined();
  });

  test("参照中的 mem part 不唯一时判定 ambiguous-baseline", () => {
    const { core, memory, tail } = caseParts();
    const plan = planMemoryRestore([core], {
      parts: [core, memory, memoryPart("extra"), tail],
      memIndex: 1,
    });

    expect(plan.kind).toBe("skip");
    if (plan.kind === "skip") {
      expect(plan.reason).toBe("ambiguous-baseline");
      expect(plan.details.memPartCount).toBe(2);
    }
  });

  test("violation 通过摘录截断把单事件控制在约 8KB 内", async () => {
    const harness = createHarness();
    const { core, memory } = caseParts();
    const longTail = textPart("a".repeat(20_000));

    await harness.guard.handle(makeEvent([core, memory, longTail], [userText("一")]), "context");
    await harness.guard.handle(
      makeEvent([core, memory, textPart("b".repeat(20_000))], [userText("二".repeat(10_000))]),
      "context",
    );

    const violation = harness.events.find((event) => event.type === "violation");
    expect(violation).toBeDefined();
    expect(JSON.stringify(violation).length).toBeLessThan(8 * 1024);
  });
});

describe("mem part 识别抗引用干扰", () => {
  // 复现实测案例：项目 AGENTS.md 引用了 opencode-mem 的注入模板文本，
  // 该指令 part 内含两个标签但并非独立 mem 块，不得被识别为 mem part。
  const quotePart = textPart(
    "注入格式为 `<memory_context>\\n${header}\\n\\n${parts.join(\"\\n\")}\\n</memory_context>`，其余说明从略。",
  );
  const tuningPart = textPart("<model_tuning>\n优先查官方文档。\n</model_tuning>");

  test("嵌入在长文本中的标签引用不算 mem part", () => {
    expect(findMemoryPartIndexes([quotePart])).toEqual([]);
    expect(findMemoryPartIndexes([textPart("<memory_context>开头但后面还有正文</memory_context> trailing")])).toEqual([]);
  });

  test("整段即块的 part 允许首尾空白", () => {
    expect(findMemoryPartIndexes([textPart(`\n${memoryPart().text}\n`)])).toEqual([0]);
  });

  test("含引用指令 part 的会话仍能建立参照并在 compaction 修复（实测案例形态）", async () => {
    const harness = createHarness();
    const { core, memory } = caseParts();

    // context 请求：核心 + 引用指令 + 真实 mem + model_tuning，恰一个 mem part。
    await harness.guard.handle(
      makeEvent([core, quotePart, memory, tuningPart], [userText("一")]),
      "context",
    );
    expect(harness.events).toHaveLength(0);
    expect(harness.state.get("ses_test")?.lastContextWithMemory?.memIndex).toBe(2);

    // compaction 请求：真实 mem 丢失，model_tuning 前移；消息只追加。
    const compaction = makeEvent(
      [core, quotePart, tuningPart],
      [userText("一"), assistantText("好"), userText("摘要请求")],
    );
    await harness.guard.handle(compaction, "compaction");

    const fix = harness.events.find((event) => event.type === "fix");
    expect(fix).toBeDefined();
    expect(fix?.shape).toBe("A");
    expect(fix?.index).toBe(2);
    expect(compaction.system.map((part) => part.text)).toEqual([
      core.text,
      quotePart.text,
      memory.text,
      tuningPart.text,
    ]);
    // 修复后 system 与上一轮完全一致、消息只追加：不应有 violation。
    expect(harness.events.some((event) => event.type === "violation")).toBe(false);
  });
});

describe("记忆基线隔离与同步提交", () => {
  test("同一会话交错写日志时按调用顺序更新状态", async () => {
    const { guard, state } = createHarness();
    const { core, memory } = caseParts();
    await guard.handle(makeEvent([core, memory]), "context");
    const first = guard.handle(makeEvent([core, memoryPart("先到")]), "context");
    const second = guard.handle(makeEvent([core, memory]), "context");
    await Promise.all([first, second]);
    expect(state.get("ses_test")?.lastContext?.system[1]?.text).toBe(memory.text);
    const next = makeEvent([core]);
    await guard.handle(next, "generate");
    expect(next.system[1]).toEqual(memory);
  });

  test("上游和出站对象的嵌套修改均不污染参照", async () => {
    const { guard } = createHarness();
    const { core, memory } = caseParts();
    const source = { ...memory, cache: { type: "ephemeral" }, metadata: { nested: [1] } };
    const expected = structuredClone(source);
    await guard.handle(makeEvent([core, source]), "context");
    source.text = memoryPart("后改").text;
    source.cache.type = "changed";
    const warm = makeEvent([core]);
    await guard.handle(warm, "generate");
    expect(warm.system[1]).toEqual(expected);
    (warm.system[1] as typeof source).metadata.nested.push(2);
    const next = makeEvent([core]);
    await guard.handle(next, "generate");
    expect(next.system[1]).toEqual(expected);
  });

  test("先丢失尾段再恢复尾段时仍可按情形 A 修复", async () => {
    const { guard } = createHarness();
    const { core, memory, tail } = caseParts();
    await guard.handle(makeEvent([core, memory, tail]), "context");
    await guard.handle(makeEvent([core]), "generate");
    const next = makeEvent([core, tail]);
    await guard.handle(next, "compaction");
    expect(next.system).toEqual([core, memory, tail]);
  });

  test("新记忆无法复制时作废旧参照", async () => {
    const { guard, state } = createHarness();
    const { core, memory } = caseParts();
    await guard.handle(makeEvent([core, memory]), "context");
    const bad = { ...memoryPart("新"), metadata: { unsupported: () => 1 } };
    await guard.handle(makeEvent([core, bad]), "context");
    expect(state.get("ses_test")?.lastContextWithMemory).toBeUndefined();
    const next = makeEvent([core]);
    await guard.handle(next, "generate");
    expect(next.system).toEqual([core]);
  });

  test("共享缓冲区及嵌套视图无法隔离时不建立参照", async () => {
    const { guard, state } = createHarness();
    const { core, memory } = caseParts();
    const buffer = new SharedArrayBuffer(8);
    for (const data of [buffer, new Map([["数据", new Uint8Array(buffer)]])]) {
      await guard.handle(makeEvent([core, { ...memory, metadata: { data } }]), "context");
      expect(state.get("ses_test")?.lastContextWithMemory).toBeUndefined();
    }
  });

  test("快照失败保持原请求与快照，赋值失败独立降级且不报修复成功", async () => {
    const { guard, state, events } = createHarness();
    const { core, memory } = caseParts();
    await guard.handle(makeEvent([core, memory]), "context");
    const previous = state.get("ses_test")?.lastContext;

    // 快照本身不可构造：error 通道，原请求与上次主链快照不变。
    const bad = makeEvent([core], [{ role: "user", get content() { throw new Error("读取失败"); } }]);
    await guard.handle(bad, "generate");
    expect(bad.system).toEqual([core]);
    expect(state.get("ses_test")?.lastContext).toBe(previous);
    expect(eventTypes(events)).toEqual(["error"]);

    // system 不可写：mem 赋值独立失败，取消 fix 成功声明并按实际未修复出站继续，
    // 不冒泡为整条请求的 error；generate 旁路不改变主链快照。
    const locked = makeEvent([core]);
    Object.freeze(locked);
    await guard.handle(locked, "generate");
    expect(locked.system).toEqual([core]);
    expect(state.get("ses_test")?.lastContext).toBe(previous);
    expect(eventTypes(events)).toEqual(["error", "fix-skipped", "phase-diagnostic"]);
    expect(events[1]?.reason).toBe("commit-failed");
    expect(events.some((event) => event.type === "fix")).toBe(false);
  });

  test("会话标识和异常对象本身不可读时仍放行", async () => {
    const { guard, events } = createHarness();
    const bad = makeEvent([]);
    Object.defineProperty(bad, "sessionID", { get() { throw Object.create(null); } });
    await expect(guard.handle(bad, "context")).resolves.toBeUndefined();
    const cause = new Error("失败");
    Object.defineProperty(cause, "stack", { get() { throw new Error("不可读"); } });
    const broken = makeEvent([], [{ role: "user", get content() { throw cause; } }]);
    await expect(guard.handle(broken, "context")).resolves.toBeUndefined();
    expect(eventTypes(events)).toEqual(["error", "error"]);
  });
});
