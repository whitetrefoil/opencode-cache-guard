import { describe, expect, test } from "bun:test";
import { stableStringify } from "../src/guard";
import {
  PHASE_HINT_TEXT,
  PHASE_METADATA_KEY,
  PHASE_RULE,
  isPhaseReminderPart,
  phasePartFingerprint,
} from "../src/phase";
import type { MessageLike } from "../src/types";
import {
  assistantText,
  caseParts,
  createHarness,
  makeEvent,
  message,
  userText,
} from "./helpers";

const REMINDER_TEXT = `<system-reminder>
Use the lightest workflow: verify direct work; reconcile every writer before final checks.
</system-reminder>`;

function reminderPart(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "text",
    synthetic: true,
    text: REMINDER_TEXT,
    metadata: { [PHASE_METADATA_KEY]: true },
    ...overrides,
  };
}

function hostUserText(text: string, reminder: unknown = reminderPart()): MessageLike {
  return message("user", [{ type: "text", text }, reminder]);
}

function strippedHost(text: string): MessageLike {
  return message("user", [{ type: "text", text }]);
}

/** 正常 context 的三条历史：带 reminder 的首个用户消息 + assistant + 下一条用户消息。 */
function contextHistory(): { messages: MessageLike[] } {
  const reminder = reminderPart();
  return {
    messages: [hostUserText("请实现功能", reminder), assistantText("先看代码"), userText("继续")],
  };
}

/** 与 contextHistory 对应、但 reminder 已被 omo-slim compaction bridge 删除的历史。 */
function strippedHistory(): MessageLike[] {
  return [strippedHost("请实现功能"), assistantText("先看代码"), userText("继续")];
}

function phaseEvents(harness: ReturnType<typeof createHarness>, type: string): Record<string, unknown>[] {
  return harness.events.filter((event) => event.type === type);
}

function phaseFix(harness: ReturnType<typeof createHarness>): Record<string, unknown> | undefined {
  return phaseEvents(harness, "fix")
    .filter((event) => event.rule === PHASE_RULE)
    .at(-1);
}

function phaseSkip(harness: ReturnType<typeof createHarness>): Record<string, unknown> | undefined {
  return phaseEvents(harness, "fix-skipped")
    .filter((event) => event.rule === PHASE_RULE)
    .at(-1);
}

function containsHint(messages: readonly MessageLike[]): boolean {
  return messages.some((item) => {
    if (!Array.isArray(item.content)) return false;
    return item.content.some(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        (part as { text?: unknown }).text === PHASE_HINT_TEXT,
    );
  });
}

describe("phase reminder 恢复", () => {
  test("唯一 donor + compaction 删除 reminder + 追加 suffix：按原索引恢复并只追加一条固定提示", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const { messages: donorMessages } = contextHistory();

    await harness.guard.handle(makeEvent([core, memory, tail], donorMessages), "context");
    expect(harness.events).toHaveLength(0);

    const donor = harness.state.get("ses_test")?.phaseDonor;
    expect(donor).toBeDefined();
    expect(donor?.messageIndex).toBe(0);
    expect(donor?.partIndex).toBe(1);
    expect(donor?.messageCount).toBe(3);

    const suffix = assistantText("工具执行后的回复");
    const compactionMessages = [...strippedHistory(), suffix];
    const compaction = makeEvent([core, memory, tail], compactionMessages);
    await harness.guard.handle(compaction, "compaction");

    // 恢复后的公共前缀与正常 context 原消息逐字节等价；suffix 保持原样。
    expect(stableStringify(compaction.messages.slice(0, donorMessages.length))).toBe(
      stableStringify(donorMessages),
    );
    expect(stableStringify(compaction.messages.slice(donorMessages.length, -1))).toBe(
      stableStringify([suffix]),
    );

    // 既有消息之后只新增一条独立 user 提示，内容与要求完全一致。
    expect(compaction.messages).toHaveLength(compactionMessages.length + 1);
    const hint = compaction.messages[compaction.messages.length - 1]!;
    expect(hint.role).toBe("user");
    expect(hint.content).toEqual([{ type: "text", text: PHASE_HINT_TEXT }]);

    const fix = phaseFix(harness);
    expect(fix).toBeDefined();
    expect(fix?.kind).toBe("compaction");
    expect(fix?.index).toBe(0);
    expect(fix?.partIndex).toBe(1);
    expect(fix?.messageCount).toBe(4);
    expect(fix?.reminderTextLength).toBe(REMINDER_TEXT.length);
    expect(fix?.hintAppended).toBe(true);

    // compaction 不覆盖主链基线：lastContext 仍是 donor 的 context 快照，
    // 恢复只影响本次出站评估，临时提示与 suffix 都不进入主链快照。
    expect(harness.state.get("ses_test")?.lastContext?.messages).toHaveLength(donorMessages.length);
    expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(3);
  });

  test("donor 保存 reminder part 深拷贝，后续修改原对象不影响恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const reminder = reminderPart();
    const messages = [hostUserText("请实现功能", reminder), assistantText("先看代码"), userText("继续")];

    await harness.guard.handle(makeEvent([core], messages), "context");
    const donor = harness.state.get("ses_test")?.phaseDonor;
    expect(donor).toBeDefined();

    // 建立 donor 后改写原 part 及其 metadata，donor 不应受影响。
    reminder.text = "被改写";
    (reminder.metadata as Record<string, unknown>)[PHASE_METADATA_KEY] = false;

    const compaction = makeEvent([core], strippedHistory());
    await harness.guard.handle(compaction, "compaction");

    const restored = (compaction.messages[0]!.content as unknown[])[1] as Record<string, unknown>;
    expect(restored.text).toBe(REMINDER_TEXT);
    expect((restored.metadata as Record<string, unknown>)[PHASE_METADATA_KEY]).toBe(true);
    expect(donor?.part.text).toBe(REMINDER_TEXT);
  });

  test("reminder 不在宿主消息末尾时仍按原 part 索引插回", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const reminder = reminderPart();
    const host = message("user", [
      { type: "text", text: "前置" },
      reminder,
      { type: "text", text: "后置" },
    ]);
    await harness.guard.handle(makeEvent([core], [host]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.partIndex).toBe(1);

    const stripped = message("user", [
      { type: "text", text: "前置" },
      { type: "text", text: "后置" },
    ]);
    const compaction = makeEvent([core], [stripped]);
    await harness.guard.handle(compaction, "compaction");

    const parts = compaction.messages[0]!.content as unknown[];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ type: "text", text: "前置" });
    expect(parts[1]).toEqual(reminder);
    expect(parts[2]).toEqual({ type: "text", text: "后置" });
    expect(harness.state.get("ses_test")?.phaseDonor?.partIndex).toBe(1);
  });

  test("宿主在首条且其后历史截断或变化时仍按原索引恢复", async () => {
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();

    const cases: Array<{ readonly title: string; readonly messages: MessageLike[] }> = [
      {
        title: "donor 后续历史全部截断，只剩宿主",
        messages: [strippedHost("请实现功能")],
      },
      {
        title: "宿主之后的 assistant 消息改变",
        messages: [strippedHost("请实现功能"), assistantText("不同的回复"), userText("继续")],
      },
      {
        title: "宿主之后既改变又截断",
        messages: [strippedHost("请实现功能"), assistantText("不同的回复")],
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      expect(harness.state.get("ses_test")?.phaseDonor?.messageIndex).toBe(0);

      const compaction = makeEvent([core], testCase.messages);
      await harness.guard.handle(compaction, "compaction");

      // reminder 按原索引插回宿主，宿主之后的消息保持本次出站原样，最后只追加固定提示。
      const parts = compaction.messages[0]!.content as unknown[];
      expect(parts).toHaveLength(2);
      expect(parts[0]).toEqual({ type: "text", text: "请实现功能" });
      expect(parts[1]).toEqual(reminderPart());
      expect(compaction.messages.slice(1, -1)).toEqual(testCase.messages.slice(1));
      expect(compaction.messages).toHaveLength(testCase.messages.length + 1);
      expect(compaction.messages.at(-1)?.content).toEqual([{ type: "text", text: PHASE_HINT_TEXT }]);

      const fix = phaseFix(harness);
      expect(fix).toBeDefined();
      expect(fix?.kind).toBe("compaction");
      expect(fix?.index).toBe(0);
      expect(fix?.partIndex).toBe(1);
      expect(fix?.messageCount).toBe(testCase.messages.length);
      expect(fix?.hintAppended).toBe(true);
      expect(phaseSkip(harness)).toBeUndefined();

      // compaction 不覆盖主链基线，也不更新 donor：恢复只影响本次出站。
      expect(harness.state.get("ses_test")?.lastContext?.messages).toHaveLength(donorMessages.length);
      expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(donorMessages.length);
    }
  });

  test("宿主不在首条时：宿主前历史或宿主本身不一致仍跳过，仅宿主之后变化才恢复", async () => {
    const { core } = caseParts();
    // donor 共 4 条消息，reminder 宿主在索引 2。
    const donorMessages: MessageLike[] = [
      userText("首条"),
      assistantText("回复"),
      hostUserText("目标", reminderPart()),
      userText("后续"),
    ];

    const skipCases: Array<{
      readonly title: string;
      readonly messages: MessageLike[];
      readonly commonMessageCount: number;
      readonly truncated: boolean;
    }> = [
      {
        title: "宿主之前的首条消息改变",
        messages: [userText("首条被改写"), assistantText("回复"), strippedHost("目标"), userText("后续")],
        commonMessageCount: 0,
        truncated: false,
      },
      {
        title: "宿主本身改变",
        messages: [userText("首条"), assistantText("回复"), strippedHost("目标被改写"), userText("后续")],
        commonMessageCount: 2,
        truncated: false,
      },
      {
        title: "历史在宿主之前就截断（宿主缺失）",
        messages: [userText("首条"), assistantText("回复")],
        commonMessageCount: 2,
        truncated: true,
      },
    ];

    for (const testCase of skipCases) {
      const harness = createHarness();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      expect(harness.state.get("ses_test")?.phaseDonor?.messageIndex).toBe(2);

      const compaction = makeEvent([core], testCase.messages);
      const before = stableStringify(compaction.messages);
      await harness.guard.handle(compaction, "compaction");

      expect(stableStringify(compaction.messages)).toBe(before);
      const skipped = phaseSkip(harness);
      expect(skipped?.reason).toBe("history-mismatch");
      expect(skipped?.commonMessageCount).toBe(testCase.commonMessageCount);
      expect(skipped?.truncated).toBe(testCase.truncated);
      expect(phaseFix(harness)).toBeUndefined();
    }

    const harness = createHarness();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const compactionMessages: MessageLike[] = [
      userText("首条"),
      assistantText("回复"),
      strippedHost("目标"),
      userText("后续被改写"),
    ];
    const compaction = makeEvent([core], compactionMessages);
    await harness.guard.handle(compaction, "compaction");

    // commonMessageCount 为 3，大于宿主索引 2：仅宿主之后的变化不阻断恢复。
    const parts = compaction.messages[2]!.content as unknown[];
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ type: "text", text: "目标" });
    expect(parts[1]).toEqual(reminderPart());
    expect(compaction.messages.slice(0, 2)).toEqual(compactionMessages.slice(0, 2));
    expect(compaction.messages[3]).toEqual(userText("后续被改写"));
    expect(compaction.messages).toHaveLength(compactionMessages.length + 1);
    expect(containsHint(compaction.messages)).toBe(true);

    const fix = phaseFix(harness);
    expect(fix).toBeDefined();
    expect(fix?.index).toBe(2);
    expect(fix?.partIndex).toBe(1);
    expect(fix?.messageCount).toBe(4);
    expect(phaseSkip(harness)).toBeUndefined();
    expect(harness.state.get("ses_test")?.lastContext?.messages).toHaveLength(donorMessages.length);
    expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(donorMessages.length);
  });

  test("compaction 已含 reminder 时不重复注入、不追加提示", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const existing = [hostUserText("请实现功能"), assistantText("先看代码"), userText("继续")];
    const compaction = makeEvent([core], existing);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    const skipped = phaseSkip(harness);
    expect(skipped?.reason).toBe("reminder-present");
    expect(skipped?.taggedPartCount).toBe(1);
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("compaction 已含多个 reminder 时同样只跳过，不重复注入", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const host = message("user", [reminderPart(), { type: "text", text: "正文" }, reminderPart()]);
    const compaction = makeEvent([core], [host]);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    const skipped = phaseSkip(harness);
    expect(skipped?.reason).toBe("reminder-present");
    expect(skipped?.taggedPartCount).toBe(2);
    expect(phaseFix(harness)).toBeUndefined();
  });
});

describe("omo-slim request-scoped ephemeral cache 窄例外", () => {
  function ephemeralUserText(text: string): MessageLike {
    return message("user", [{ type: "text", text, cache: { type: "ephemeral" } }]);
  }

  /** 真实事件中 content 始终是 part 数组，这里也保持该形状。 */
  function assistantPartText(text: string): MessageLike {
    return message("assistant", [{ type: "text", text }]);
  }

  /** 真实 context 形状：reminder 在首条用户消息，cache 标记落在最后一条用户消息的末 part。 */
  function realShapeContext(): MessageLike[] {
    return [
      hostUserText("请实现功能", reminderPart()),
      assistantPartText("先看代码"),
      ephemeralUserText("继续"),
    ];
  }

  /** compaction bridge 只 strip reminder，不补最后一条消息的 ephemeral cache。 */
  function realShapeCompaction(): MessageLike[] {
    return [strippedHost("请实现功能"), assistantPartText("先看代码"), userText("继续")];
  }

  test("真实形状下 compaction 缺失 ephemeral 标记时仍恢复 reminder 与提示，且不补写 cache", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], realShapeContext()), "context");

    const donor = harness.state.get("ses_test")?.phaseDonor;
    expect(donor?.ephemeralCache).toEqual({
      messageIndex: 2,
      donorPartIndex: 0,
      comparisonPartIndex: 0,
      fingerprintWithoutCache: expect.any(String),
    });

    const compaction = makeEvent([core], realShapeCompaction());
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    expect(compaction.messages).toHaveLength(4);
    expect(compaction.messages[0]).toEqual(hostUserText("请实现功能", reminderPart()));
    expect(compaction.messages[1]).toEqual(assistantPartText("先看代码"));
    // 既有末尾 user content 不被改写，也不额外补 cache hint。
    expect(compaction.messages[2]).toEqual(userText("继续"));
    expect(containsHint(compaction.messages)).toBe(true);
    // 窄例外只放宽比较，不改变 phase 出站：末尾消息仍然没有 cache。
    expect((compaction.messages[2]!.content as { cache?: unknown }[])[0]?.cache).toBeUndefined();
  });

  test("compaction 保留同一 ephemeral 标记时同样正常恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], realShapeContext()), "context");

    const compactionMessages = [
      strippedHost("请实现功能"),
      assistantPartText("先看代码"),
      ephemeralUserText("继续"),
    ];
    const compaction = makeEvent([core], compactionMessages);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    expect(compaction.messages).toHaveLength(4);
    expect(compaction.messages[2]).toEqual(ephemeralUserText("继续"));
  });

  function sameHostContext(tailCache?: unknown): MessageLike {
    return message("user", [
      { type: "text", text: "正文" },
      reminderPart(),
      {
        type: "text",
        text: "尾段",
        ...(tailCache === undefined ? {} : { cache: tailCache }),
      },
    ]);
  }

  test("marker 与 reminder 同宿主且位于其后：按 strip 后索引比较并恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(
      makeEvent([core], [sameHostContext({ type: "ephemeral" })]),
      "context",
    );
    expect(harness.state.get("ses_test")?.phaseDonor?.ephemeralCache).toEqual({
      messageIndex: 0,
      donorPartIndex: 2,
      comparisonPartIndex: 1,
      fingerprintWithoutCache: expect.any(String),
    });

    const compaction = makeEvent([core], [
      message("user", [
        { type: "text", text: "正文" },
        { type: "text", text: "尾段" },
      ]),
    ]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    const parts = compaction.messages[0]!.content as unknown[];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ type: "text", text: "正文" });
    expect(parts[1]).toEqual(reminderPart());
    expect(parts[2]).toEqual({ type: "text", text: "尾段" });
    expect(containsHint(compaction.messages)).toBe(true);
  });

  test("同宿主 marker 不在记录位置时仍拒绝", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(
      makeEvent([core], [sameHostContext({ type: "ephemeral" })]),
      "context",
    );

    const compaction = makeEvent([core], [
      message("user", [
        { type: "text", text: "正文", cache: { type: "ephemeral" } },
        { type: "text", text: "尾段" },
      ]),
    ]);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("marker 在 reminder 自身上时不建立虚假比较位置，仍可正常恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const context = message("user", [
      { type: "text", text: "正文" },
      reminderPart({ cache: { type: "ephemeral" } }),
    ]);
    await harness.guard.handle(makeEvent([core], [context]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.ephemeralCache).toBeUndefined();

    const compaction = makeEvent([core], [message("user", [{ type: "text", text: "正文" }])]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    const parts = compaction.messages[0]!.content as unknown[];
    expect(parts).toHaveLength(2);
    expect(parts[1]).toEqual(reminderPart({ cache: { type: "ephemeral" } }));
    expect(containsHint(compaction.messages)).toBe(true);
  });

  test("宿主之后消息的 cache 类型或位置变化不再阻断恢复（窄回退）", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], realShapeContext()), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.ephemeralCache).toBeDefined();

    const cases: Array<{ readonly title: string; readonly messages: MessageLike[] }> = [
      {
        title: "同一位置换成 persistent",
        messages: [
          strippedHost("请实现功能"),
          assistantPartText("先看代码"),
          message("user", [{ type: "text", text: "继续", cache: { type: "persistent" } }]),
        ],
      },
      {
        title: "ephemeral 移到其他消息",
        messages: [
          strippedHost("请实现功能"),
          message("assistant", [{ type: "text", text: "先看代码", cache: { type: "ephemeral" } }]),
          userText("继续"),
        ],
      },
      {
        title: "同一位置缺少 cache 但正文也被改写",
        messages: [strippedHost("请实现功能"), assistantPartText("先看代码"), userText("被改写")],
      },
      {
        title: "同一位置缺少 cache 但 part metadata 变化",
        messages: [
          strippedHost("请实现功能"),
          assistantPartText("先看代码"),
          message("user", [{ type: "text", text: "继续", metadata: { changed: true } }]),
        ],
      },
    ];

    for (const testCase of cases) {
      const compaction = makeEvent([core], testCase.messages);
      await harness.guard.handle(compaction, "compaction");

      // 这些不匹配都发生在宿主（索引 0）之后：按窄回退恢复 reminder 并追加提示，
      // 宿主之后的消息保持本次出站原样（不改写 cache、不补提示到既有消息）。
      expect(phaseFix(harness)).toBeDefined();
      expect(phaseSkip(harness)).toBeUndefined();
      expect(compaction.messages).toHaveLength(testCase.messages.length + 1);
      expect(compaction.messages[0]).toEqual(hostUserText("请实现功能", reminderPart()));
      expect(stableStringify(compaction.messages.slice(1, -1))).toBe(
        stableStringify(testCase.messages.slice(1)),
      );
      expect(containsHint(compaction.messages)).toBe(true);
    }
  });

  test("donor 记录的是非 ephemeral cache 时不做有/无豁免", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    // persistent 标记落在宿主自身尾段：它不是已知的 ephemeral 窄例外，
    // compaction 缺失该标记时宿主本身不一致，仍须跳过。
    const contextMessages = [sameHostContext({ type: "persistent" })];
    await harness.guard.handle(makeEvent([core], contextMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.ephemeralCache).toBeUndefined();

    const compactionMessages = [
      message("user", [
        { type: "text", text: "正文" },
        { type: "text", text: "尾段" },
      ]),
    ];
    const compaction = makeEvent([core], compactionMessages);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
    expect(phaseFix(harness)).toBeUndefined();
  });
});

describe("phase donor 建立与安全跳过", () => {
  test("无 donor 时 compaction 安全跳过，不修改消息", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], [userText("一")]), "context");

    const compaction = makeEvent([core], [userText("一"), assistantText("好")]);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    expect(phaseSkip(harness)?.reason).toBe("no-donor");
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("context 中出现多个 reminder 时不建立 donor，并清除旧 donor", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const ambiguous = message("user", [reminderPart(), { type: "text", text: "正文" }, reminderPart()]);
    await harness.guard.handle(makeEvent([core], [ambiguous]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();

    const compaction = makeEvent([core], [strippedHost("正文")]);
    await harness.guard.handle(compaction, "compaction");
    expect(phaseSkip(harness)?.reason).toBe("no-donor");
  });

  test("新的 context 请求会刷新 donor 的消息范围", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: firstMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], firstMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(3);

    const secondMessages = [...firstMessages, assistantText("补充说明"), userText("再来一步")];
    await harness.guard.handle(makeEvent([core], secondMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(5);

    const compaction = makeEvent([core], [
      strippedHost("请实现功能"),
      assistantText("先看代码"),
      userText("继续"),
      assistantText("补充说明"),
      userText("再来一步"),
      assistantText("最后后缀"),
    ]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    expect(stableStringify(compaction.messages.slice(0, 5))).toBe(stableStringify(secondMessages));
    expect(compaction.messages).toHaveLength(7);
  });

  test("后续 context 无 reminder 时清空旧 donor，compaction 与 generate 都不再引用", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    // 同一 session 的正常 context 不再带 reminder：旧 donor 必须立即失效。
    await harness.guard.handle(makeEvent([core], strippedHistory()), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();

    const compactionMessages = strippedHistory();
    const compaction = makeEvent([core], compactionMessages);
    const compactionBefore = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");
    expect(stableStringify(compaction.messages)).toBe(compactionBefore);
    expect(phaseSkip(harness)?.reason).toBe("no-donor");
    expect(phaseFix(harness)).toBeUndefined();

    const generate = makeEvent([core], strippedHistory());
    const generateBefore = stableStringify(generate);
    await harness.guard.handle(generate, "generate");
    expect(stableStringify(generate)).toBe(generateBefore);
    const diagnostic = phaseEvents(harness, "phase-diagnostic").at(-1);
    expect(diagnostic?.status).toBe("no-donor");
    expect(diagnostic?.donorMessageCount).toBeNull();
    expect(diagnostic?.donorMessageIndex).toBeNull();
  });

  test("宿主消息只有 reminder 时不建立 donor，避免整条消息被删除后索引漂移", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(
      makeEvent([core], [message("user", [reminderPart()])]),
      "context",
    );
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();

    const compaction = makeEvent([core], [message("user", [])]);
    await harness.guard.handle(compaction, "compaction");
    expect(phaseSkip(harness)?.reason).toBe("no-donor");
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("宿主本身改变、丢失或消息重排时跳过恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const cases: Array<{ readonly title: string; readonly messages: MessageLike[]; readonly truncated: boolean }> = [
      {
        title: "宿主消息的正文改变",
        messages: [strippedHost("请实现另一个功能"), assistantText("先看代码"), userText("继续")],
        truncated: false,
      },
      {
        title: "宿主消息的正文 part 同时丢失",
        messages: [message("user", []), assistantText("先看代码"), userText("继续")],
        truncated: false,
      },
      {
        title: "消息顺序重排",
        messages: [assistantText("先看代码"), strippedHost("请实现功能"), userText("继续")],
        truncated: false,
      },
    ];

    for (const testCase of cases) {
      const beforeCount = harness.events.length;
      const compaction = makeEvent([core], testCase.messages);
      const before = stableStringify(compaction.messages);
      await harness.guard.handle(compaction, "compaction");

      expect(stableStringify(compaction.messages)).toBe(before);
      const skipped = phaseEvents(harness, "fix-skipped")
        .filter((event) => event.rule === PHASE_RULE)
        .at(-1);
      expect(skipped?.reason).toBe("history-mismatch");
      expect(skipped?.truncated).toBe(testCase.truncated);
      expect(phaseEvents(harness, "fix").filter((event) => event.rule === PHASE_RULE)).toHaveLength(0);
      expect(harness.events.length).toBeGreaterThan(beforeCount);
    }
  });

  test("reminder 文本、元数据或索引变化时不恢复也不重复注入", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const changedText = message("user", [
      { type: "text", text: "请实现功能" },
      reminderPart({ text: "<system-reminder>\n换了一段提示\n</system-reminder>" }),
    ]);
    const textChanged = makeEvent([core], [changedText, assistantText("先看代码"), userText("继续")]);
    await harness.guard.handle(textChanged, "compaction");
    expect(phaseSkip(harness)?.reason).toBe("reminder-present");

    const metadataChanged = message("user", [
      { type: "text", text: "请实现功能" },
      reminderPart({ metadata: {} }),
    ]);
    const metadataEvent = makeEvent([core], [metadataChanged, assistantText("先看代码"), userText("继续")]);
    await harness.guard.handle(metadataEvent, "compaction");
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");

    const indexMoved = message("user", [
      reminderPart(),
      { type: "text", text: "请实现功能" },
    ]);
    const indexEvent = makeEvent([core], [indexMoved, assistantText("先看代码"), userText("继续")]);
    await harness.guard.handle(indexEvent, "compaction");
    expect(phaseSkip(harness)?.reason).toBe("reminder-present");

    expect(phaseFix(harness)).toBeUndefined();
    for (const event of [textChanged, metadataEvent, indexEvent]) {
      expect(event.messages).toHaveLength(3);
      expect(containsHint(event.messages)).toBe(false);
    }
  });
});

describe("phase 严格读取与 donor 同步失效", () => {
  function getterMessage(getterKey: "native" | "content", getter: () => unknown): MessageLike {
    const result: { role: string; content: unknown } = { role: "user", content: [] };
    Object.defineProperty(result, getterKey, {
      enumerable: true,
      configurable: true,
      get: getter,
    });
    return result as MessageLike;
  }

  function contentWithHole(): MessageLike {
    const content: unknown[] = [{ type: "text", text: "hole-before" }];
    content.length = 2; // 索引 1 是空洞
    return message("assistant", content);
  }

  test("有效 donor 后遇到顶层抛错 getter 或 content 空洞：同步失效，旧前缀 compaction 跳过", async () => {
    let throwingGetterInvoked = false;
    const throwingGetter = getterMessage("native", () => {
      throwingGetterInvoked = true;
      throw new Error("phase getter boom");
    });

    const cases: Array<{ readonly title: string; readonly messages: MessageLike[] }> = [
      {
        title: "顶层 native getter 抛错",
        messages: [hostUserText("请实现功能", reminderPart()), throwingGetter],
      },
      {
        title: "content 数组空洞",
        messages: [hostUserText("请实现功能", reminderPart()), contentWithHole()],
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness();
      const { core } = caseParts();
      const { messages: donorMessages } = contextHistory();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

      const pending = harness.guard.handle(makeEvent([core], testCase.messages), "context");
      // 在任何 await 之前同步失效；即使检查抛错或消息形状无效也不会保留旧 donor。
      expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();
      await expect(pending).resolves.toBeUndefined();
      expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();

      const compaction = makeEvent([core], strippedHistory());
      const before = stableStringify(compaction.messages);
      await harness.guard.handle(compaction, "compaction");
      expect(stableStringify(compaction.messages)).toBe(before);
      expect(phaseSkip(harness)?.reason).toBe("no-donor");
      expect(phaseFix(harness)).toBeUndefined();
    }

    // descriptor 读取访问器时不执行 getter。
    expect(throwingGetterInvoked).toBe(false);
  });

  test("phase 检查本身抛错时也保持旧 donor 失效", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const throwingProxy = new Proxy(
      { role: "user", content: [] },
      {
        getOwnPropertyDescriptor() {
          throw new Error("phase descriptor boom");
        },
      },
    );
    const pending = harness.guard.handle(
      makeEvent([core], [throwingProxy as unknown as MessageLike]),
      "context",
    );

    // 同步段已先清空 donor；phase 检查抛错也不会恢复旧值。
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();
    await expect(pending).resolves.toBeUndefined();
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();
  });

  test("出站重建遇到宿主消息的无关访问器时也保守跳过", async () => {
    let getterInvoked = false;
    const hostWithAccessor = (includeReminder: boolean): MessageLike => {
      const content: unknown[] = [{ type: "text", text: "请实现功能" }];
      if (includeReminder) content.push(reminderPart());
      const host: { role: string; content: unknown } = { role: "user", content };
      Object.defineProperty(host, "extraField", {
        enumerable: true,
        configurable: true,
        get: () => {
          getterInvoked = true;
          return "must-not-run";
        },
      });
      return host as MessageLike;
    };

    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], [hostWithAccessor(true)]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();
    expect(getterInvoked).toBe(false);

    const compaction = makeEvent([core], [hostWithAccessor(false)]);
    const originalHost = compaction.messages[0];
    await harness.guard.handle(compaction, "compaction");

    // 判定阶段只看 phase 指纹相关字段；出站重建要求整条消息都是数据属性，
    // 因此含无关访问器时不复制、不调用 getter，原样放行。
    expect(getterInvoked).toBe(false);
    expect(compaction.messages).toHaveLength(1);
    expect(compaction.messages[0]).toBe(originalHost);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("顶层 content getter、part tag、metadata tag 与 content 索引访问器都使 donor 失效", async () => {
    const contentGetter = { role: "user", content: [] } as MessageLike;
    Object.defineProperty(contentGetter, "content", {
      enumerable: true,
      get: () => [{ type: "text", text: "getter content" }],
    });

    const partTypeGetter = {
      type: "text",
      text: "普通文本",
      synthetic: true,
      metadata: { [PHASE_METADATA_KEY]: true },
    };
    Object.defineProperty(partTypeGetter, "type", { enumerable: true, get: () => "text" });

    const partMetadataGetter = {
      type: "text",
      text: "普通文本",
      synthetic: true,
    };
    Object.defineProperty(partMetadataGetter, "metadata", { enumerable: true, get: () => ({}) });

    const metadataTagGetter: Record<string, unknown> = {};
    Object.defineProperty(metadataTagGetter, PHASE_METADATA_KEY, {
      enumerable: true,
      get: () => true,
    });
    const taggedMetadata = {
      type: "text",
      text: "普通文本",
      synthetic: true,
      metadata: metadataTagGetter,
    };

    const contentIndexGetter: unknown[] = [];
    Object.defineProperty(contentIndexGetter, "0", {
      enumerable: true,
      configurable: true,
      get: () => ({ type: "text", text: "getter index" }),
    });
    contentIndexGetter.length = 1;

    const cases: Array<{ readonly title: string; readonly messages: MessageLike[] }> = [
      {
        title: "顶层 content getter",
        messages: [hostUserText("请实现功能", reminderPart()), contentGetter],
      },
      {
        title: "part type getter",
        messages: [hostUserText("请实现功能", reminderPart()), message("assistant", [partTypeGetter])],
      },
      {
        title: "part metadata getter",
        messages: [
          hostUserText("请实现功能", reminderPart()),
          message("assistant", [partMetadataGetter]),
        ],
      },
      {
        title: "metadata tag getter",
        messages: [hostUserText("请实现功能", reminderPart()), message("assistant", [taggedMetadata])],
      },
      {
        title: "content 索引 getter",
        messages: [
          hostUserText("请实现功能", reminderPart()),
          message("assistant", contentIndexGetter),
        ],
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness();
      const { core } = caseParts();
      await harness.guard.handle(makeEvent([core], [hostUserText("请实现功能", reminderPart())]), "context");
      expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

      await expect(
        harness.guard.handle(makeEvent([core], testCase.messages), "context"),
      ).resolves.toBeUndefined();
      expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();
    }
  });
});

describe("phase 专用严格指纹", () => {
  test("同文但消息 ID 变化时前缀不匹配", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(
      makeEvent([core], [
        { ...hostUserText("请实现功能", reminderPart()), id: "msg_user_1" },
        { ...assistantText("先看代码"), id: "msg_assistant_1" },
        { ...userText("继续"), id: "msg_user_2" },
      ]),
      "context",
    );
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const compaction = makeEvent([core], [
      { ...strippedHost("请实现功能"), id: "msg_user_1_CHANGED" },
      { ...assistantText("先看代码"), id: "msg_assistant_1" },
      { ...userText("继续"), id: "msg_user_2" },
    ]);
    const before = stableStringify(compaction.messages);
    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("消息级 native 或 providerMetadata 变化时前缀不匹配", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(
      makeEvent([core], [
        { ...hostUserText("请实现功能", reminderPart()), id: "msg_user_1", native: { test: { trace: "a" } } },
        { ...assistantText("先看代码"), id: "msg_assistant_1" },
        { ...userText("继续"), id: "msg_user_2" },
      ]),
      "context",
    );

    const cases: Array<{ readonly title: string; readonly host: MessageLike }> = [
      {
        title: "消息级 native 变化",
        host: {
          ...strippedHost("请实现功能"),
          id: "msg_user_1",
          native: { test: { trace: "b" } },
        },
      },
      {
        title: "消息级 providerMetadata 变化",
        host: {
          ...strippedHost("请实现功能"),
          id: "msg_user_1",
          native: { test: { trace: "a" } },
          providerMetadata: { test: { trace: "c" } },
        },
      },
    ];

    for (const testCase of cases) {
      const compaction = makeEvent([core], [
        testCase.host,
        { ...assistantText("先看代码"), id: "msg_assistant_1" },
        { ...userText("继续"), id: "msg_user_2" },
      ]);
      const before = stableStringify(compaction.messages);
      await harness.guard.handle(compaction, "compaction");

      expect(stableStringify(compaction.messages)).toBe(before);
      expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
      expect(phaseFix(harness)).toBeUndefined();
    }
  });

  test("不同 Date 或函数都返回不支持，不会都退化成同一个 {} 指纹", () => {
    const dateA = phasePartFingerprint({
      type: "text",
      text: "x",
      native: { test: { at: new Date(0) } },
    });
    const dateB = phasePartFingerprint({
      type: "text",
      text: "x",
      native: { test: { at: new Date(1) } },
    });
    const callback = phasePartFingerprint({
      type: "text",
      text: "x",
      native: { test: { callback: () => "x" } },
    });

    expect(dateA).toBeUndefined();
    expect(dateB).toBeUndefined();
    expect(callback).toBeUndefined();
  });

  test("Date、函数等无法精确编码的值使 donor 失效或前缀跳过", async () => {
    const { core } = caseParts();

    // donor 自身含 Date：不能建立 donor，避免把 Date 序列化成 {} 后误判。
    const dateHarness = createHarness();
    await dateHarness.guard.handle(
      makeEvent([core], [
        hostUserText("请实现功能", reminderPart()),
        message("assistant", [
          { type: "text", text: "先看代码", native: { test: { at: new Date(0) } } },
        ]),
        userText("继续"),
      ]),
      "context",
    );
    expect(dateHarness.state.get("ses_test")?.phaseDonor).toBeUndefined();

    // donor 合法，但 compaction 宿主本身出现函数：必须保守跳过，而不是当作相等。
    const functionHarness = createHarness();
    await functionHarness.guard.handle(
      makeEvent([core], [hostUserText("请实现功能", reminderPart()), assistantText("先看代码"), userText("继续")]),
      "context",
    );
    expect(functionHarness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const compaction = makeEvent([core], [
      message("user", [
        { type: "text", text: "请实现功能", native: { test: { callback: () => "x" } } },
      ]),
      assistantText("先看代码"),
      userText("继续"),
    ]);
    const before = stableStringify(compaction.messages);
    await functionHarness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(before);
    expect(phaseSkip(functionHarness)?.reason).toBe("history-mismatch");
    expect(phaseFix(functionHarness)).toBeUndefined();
  });

  test("普通对象/数组循环、函数、symbol 与访问器都返回不支持", () => {
    const objectCycle: Record<string, unknown> = { type: "text", text: "x" };
    objectCycle.self = objectCycle;
    const arrayCycle: unknown[] = [{ type: "text", text: "x" }];
    arrayCycle.push(arrayCycle);

    const symbolKey: Record<PropertyKey, unknown> = { type: "text", text: "x" };
    symbolKey[Symbol("k")] = true;

    const accessorPart: Record<string, unknown> = { text: "x" };
    Object.defineProperty(accessorPart, "type", { enumerable: true, get: () => "text" });

    const accessorArray: unknown[] = [];
    Object.defineProperty(accessorArray, "0", { enumerable: true, get: () => "x" });
    accessorArray.length = 1;

    expect(phasePartFingerprint(objectCycle)).toBeUndefined();
    expect(phasePartFingerprint({ type: "text", text: "x", native: arrayCycle })).toBeUndefined();
    expect(phasePartFingerprint(symbolKey)).toBeUndefined();
    expect(phasePartFingerprint(accessorPart)).toBeUndefined();
    expect(phasePartFingerprint(accessorArray)).toBeUndefined();
    expect(
      phasePartFingerprint({ type: "text", text: "x", native: { callback: () => "x" } }),
    ).toBeUndefined();
  });

  test("二进制媒体与特殊对象一律不支持", () => {
    const values: unknown[] = [
      new Uint8Array([1, 2, 3]),
      new Float64Array([1.5]),
      new ArrayBuffer(4),
      new DataView(new ArrayBuffer(4)),
      new Date(0),
      new Map([["a", 1]]),
      new Set([1]),
    ];
    if (typeof SharedArrayBuffer !== "undefined") values.push(new SharedArrayBuffer(4));

    for (const value of values) {
      expect(
        phasePartFingerprint({ type: "text", text: "x", native: { test: { value } } }),
      ).toBeUndefined();
    }
  });

  test("大数组 content 走线性描述符检查并可用于恢复", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const largeParts = Array.from({ length: 5000 }, (_, index) => ({
      type: "text",
      text: `part-${index}`,
    }));
    await harness.guard.handle(
      makeEvent([core], [message("user", [...largeParts, reminderPart()])]),
      "context",
    );
    expect(harness.state.get("ses_test")?.phaseDonor?.partIndex).toBe(largeParts.length);

    const compaction = makeEvent([core], [message("user", largeParts)]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    expect(compaction.messages).toHaveLength(2);
    const parts = compaction.messages[0]!.content as unknown[];
    expect(parts).toHaveLength(largeParts.length + 1);
    expect(largeParts).toHaveLength(5000);
    expect(containsHint(compaction.messages)).toBe(true);
  });

  test("前缀中出现二进制媒体或其他特殊对象时保守跳过", async () => {
    const { core } = caseParts();
    const values: unknown[] = [
      new Uint8Array([1, 2, 3]),
      new ArrayBuffer(4),
      new DataView(new ArrayBuffer(4)),
      new Date(0),
      new Map(),
      new Set(),
    ];

    for (const value of values) {
      const harness = createHarness();
      const donorContext = [
        hostUserText("请实现功能", reminderPart()),
        message("assistant", [
          { type: "text", text: "先看代码", native: { test: { value: "ok" } } },
        ]),
        userText("继续"),
      ];
      await harness.guard.handle(makeEvent([core], donorContext), "context");
      expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

      // 二进制媒体等特殊对象放在宿主本身：宿主不一致必须保守跳过。
      const compaction = makeEvent([core], [
        message("user", [
          { type: "text", text: "请实现功能", native: { test: { value } } },
        ]),
        message("assistant", [
          { type: "text", text: "先看代码", native: { test: { value: "ok" } } },
        ]),
        userText("继续"),
      ]);
      const before = stableStringify(compaction.messages);
      await harness.guard.handle(compaction, "compaction");

      expect(stableStringify(compaction.messages)).toBe(before);
      expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
      expect(phaseFix(harness)).toBeUndefined();
    }
  });
});

describe("phase 状态隔离与只读诊断", () => {
  test("首条 generate/compaction 不建主链基线，也不写 phase 日志", async () => {
    const { core } = caseParts();
    const generateHarness = createHarness();
    await generateHarness.guard.handle(makeEvent([core], [userText("一")]), "generate");
    expect(generateHarness.events).toHaveLength(0);
    expect(generateHarness.state.get("ses_test")?.lastContext).toBeUndefined();

    const compactionHarness = createHarness();
    await compactionHarness.guard.handle(makeEvent([core], [userText("一")]), "compaction");
    expect(compactionHarness.events).toHaveLength(0);
    expect(compactionHarness.state.get("ses_test")?.lastContext).toBeUndefined();
  });

  test("临时提示不进入快照与 donor，后续相同请求不会仅因提示产生伪造差异", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const firstCompaction = makeEvent([core], [...strippedHistory(), assistantText("工具执行后的回复")]);
    await harness.guard.handle(firstCompaction, "compaction");
    expect(phaseFix(harness)).toBeDefined();

    const entry = harness.state.get("ses_test");
    // 主链快照仍是 donor 的 context（3 条），compaction 的 suffix 与临时提示都不进入它。
    expect(entry?.lastContext?.messages).toHaveLength(3);
    expect(entry?.phaseDonor?.messageCount).toBe(3);
    expect(entry?.phaseDonor?.part.text).toBe(REMINDER_TEXT);
    expect(JSON.stringify(entry?.lastContext)).not.toContain("For this compaction only");
    expect(JSON.stringify(entry?.phaseDonor)).not.toContain("For this compaction only");

    // 下一条主链 context 与 donor 历史一致时不应新增 violation：
    // 临时提示没有污染主链快照，因此不会制造伪造差异，只记正常 chain-edge。
    const beforeCount = harness.events.length;
    const sameAgain = makeEvent([core], structuredClone(donorMessages));
    await harness.guard.handle(sameAgain, "context");
    const newEvents = harness.events.slice(beforeCount);
    expect(newEvents.some((event) => event.type === "violation")).toBe(false);
    expect(newEvents.map((event) => event.type)).toContain("chain-edge");
  });

  test("同一 compaction 事件重入不会重复注入或追加提示", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const compaction = makeEvent([core], strippedHistory());
    await harness.guard.handle(compaction, "compaction");
    expect(phaseFix(harness)).toBeDefined();
    const afterFirst = stableStringify(compaction.messages);
    expect(compaction.messages).toHaveLength(4);

    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction.messages)).toBe(afterFirst);
    expect(compaction.messages).toHaveLength(4);
    expect(
      phaseEvents(harness, "fix").filter((event) => event.rule === PHASE_RULE),
    ).toHaveLength(1);
    expect(phaseSkip(harness)?.reason).toBe("reminder-present");
  });

  test("恢复后修改嵌套 metadata 不反污染 donor", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const reminder = reminderPart({
      metadata: { [PHASE_METADATA_KEY]: true, nested: { value: "原始" } },
    });
    await harness.guard.handle(
      makeEvent([core], [hostUserText("请实现功能", reminder), assistantText("先看代码"), userText("继续")]),
      "context",
    );
    const donorBefore = stableStringify(harness.state.get("ses_test")?.phaseDonor);

    const first = makeEvent([core], strippedHistory());
    await harness.guard.handle(first, "compaction");
    const restored = (first.messages[0]!.content as unknown[])[1] as {
      metadata?: { nested?: { value?: string } };
    };
    expect(restored.metadata?.nested?.value).toBe("原始");
    restored.metadata!.nested!.value = "被改写";

    expect(stableStringify(harness.state.get("ses_test")?.phaseDonor)).toBe(donorBefore);

    const second = makeEvent([core], strippedHistory());
    await harness.guard.handle(second, "compaction");
    const restoredAgain = (second.messages[0]!.content as unknown[])[1] as {
      metadata?: { nested?: { value?: string } };
    };
    expect(restoredAgain.metadata?.nested?.value).toBe("原始");
  });

  test("messages 属性不可写时不留下半修改", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const compaction = makeEvent([core], strippedHistory());
    const originalMessages = compaction.messages;
    Object.defineProperty(compaction, "messages", {
      value: originalMessages,
      writable: false,
      configurable: false,
    });
    const before = stableStringify(compaction);

    await harness.guard.handle(compaction, "compaction");

    expect(stableStringify(compaction)).toBe(before);
    expect(compaction.messages).toBe(originalMessages);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
    expect(phaseSkip(harness)?.hostShapeOk).toBe(false);
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("generate 各诊断状态可区分、按状态去重且 event 深度不变", async () => {
    const harness = createHarness();
    const { core } = caseParts();

    // 先建立一条无 reminder 的基线，使 generate 诊断可以写日志。
    await harness.guard.handle(makeEvent([core], [userText("一")]), "context");
    const noDonor = makeEvent([core], [userText("一"), assistantText("好")]);
    const noDonorBefore = stableStringify(noDonor);
    await harness.guard.handle(noDonor, "generate");
    expect(stableStringify(noDonor)).toBe(noDonorBefore);
    let diagnostic = phaseEvents(harness, "phase-diagnostic").at(-1);
    expect(diagnostic?.kind).toBe("generate");
    expect(diagnostic?.status).toBe("no-donor");
    expect(diagnostic?.messageCount).toBe(2);
    expect(diagnostic?.taggedPartCount).toBe(0);

    // 建立 donor。
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const donorSnapshot = stableStringify(harness.state.get("ses_test")?.phaseDonor);

    const present = makeEvent([core], donorMessages.map((item) => structuredClone(item)));
    await harness.guard.handle(present, "generate");
    expect(stableStringify(present.messages)).toBe(stableStringify(donorMessages));
    diagnostic = phaseEvents(harness, "phase-diagnostic").at(-1);
    expect(diagnostic?.status).toBe("reminder-present");
    expect(diagnostic?.taggedPartCount).toBe(1);

    const matchingMessages = strippedHistory();
    const matching = makeEvent([core], matchingMessages);
    const matchingBefore = stableStringify(matching);
    await harness.guard.handle(matching, "generate");
    expect(stableStringify(matching)).toBe(matchingBefore);
    diagnostic = phaseEvents(harness, "phase-diagnostic").at(-1);
    expect(diagnostic?.status).toBe("reminder-missing-with-matching-prefix");
    expect(diagnostic?.messageCount).toBe(3);
    expect(diagnostic?.donorMessageCount).toBe(3);

    // 相同状态不重复写日志。
    const matchingAgain = makeEvent([core], strippedHistory());
    await harness.guard.handle(matchingAgain, "generate");
    expect(
      phaseEvents(harness, "phase-diagnostic").filter(
        (event) => event.status === "reminder-missing-with-matching-prefix",
      ),
    ).toHaveLength(1);

    const mismatch = makeEvent([core], [strippedHost("被改写"), assistantText("先看代码"), userText("继续")]);
    await harness.guard.handle(mismatch, "generate");
    diagnostic = phaseEvents(harness, "phase-diagnostic").at(-1);
    expect(diagnostic?.status).toBe("history-mismatch");
    expect(diagnostic?.commonMessageCount).toBe(0);
    expect(diagnostic?.truncated).toBe(false);

    // generate 不更新 donor。
    expect(stableStringify(harness.state.get("ses_test")?.phaseDonor)).toBe(donorSnapshot);
  });

  test("generate 旁路与失败的 compaction 不更新 donor", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const donorSnapshot = stableStringify(harness.state.get("ses_test")?.phaseDonor);

    await harness.guard.handle(
      makeEvent([core], [userText("旁路生成请求")]),
      "generate",
    );
    await harness.guard.handle(
      makeEvent([core], [strippedHost("前缀不同"), assistantText("先看代码"), userText("继续")]),
      "compaction",
    );

    expect(stableStringify(harness.state.get("ses_test")?.phaseDonor)).toBe(donorSnapshot);
    expect(phaseFix(harness)).toBeUndefined();
  });

  test("compaction 遇到畸形消息时不抛错，只安全跳过", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const malformed = makeEvent([core], [
      null as unknown as MessageLike,
      { role: "user", content: undefined } as MessageLike,
    ]);
    await expect(harness.guard.handle(malformed, "compaction")).resolves.toBeUndefined();
    expect(malformed.messages).toHaveLength(2);
    expect(phaseSkip(harness)?.reason).toBe("history-mismatch");
  });

  test("phase 逻辑不干扰既有 memory_context 修复", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core, memory, tail], donorMessages), "context");

    // generate 丢失 memory_context，同时 messages 缺少 reminder 但前缀匹配。
    const warmMessages = strippedHistory();
    // 使用独立深快照，避免拿同一对象自比而掩盖 event 被修改。
    const warmMessagesSnapshot = structuredClone(warmMessages);
    const warm = makeEvent([core, tail], warmMessages);
    const warmBefore = stableStringify(warm.system);
    await harness.guard.handle(warm, "generate");

    // memory_context 仍按原规则插回；phase 只做只读诊断，不改 messages。
    expect(warm.system.map((part) => part.text)).toEqual([core.text, memory.text, tail.text]);
    expect(stableStringify(warm.system)).not.toBe(warmBefore);
    expect(stableStringify(warm.messages)).toBe(stableStringify(warmMessagesSnapshot));
    expect(stableStringify(warmMessages)).toBe(stableStringify(warmMessagesSnapshot));
    expect(phaseEvents(harness, "fix").some((event) => event.rule === "memory-context-restore")).toBe(true);
    expect(phaseEvents(harness, "phase-diagnostic").at(-1)?.status).toBe(
      "reminder-missing-with-matching-prefix",
    );
    expect(harness.state.get("ses_test")?.lastContextWithMemory?.memIndex).toBe(1);
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();
  });
});

describe("phase 消息容器与出站快照", () => {
  class UserMessageFixture {
    role: string;
    content: unknown;

    constructor(role: string, content: unknown) {
      this.role = role;
      this.content = content;
    }

    describeFixture(): string {
      return "user-message-fixture";
    }
  }

  test("类实例消息按自有数据属性读取，恢复后保留原型与字段", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const donorHost = new UserMessageFixture("user", [
      { type: "text", text: "请实现功能" },
      reminderPart(),
    ]);
    await harness.guard.handle(
      makeEvent([core], [
        donorHost as unknown as MessageLike,
        assistantText("先看代码"),
        userText("继续"),
      ]),
      "context",
    );
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const compactionHost = new UserMessageFixture("user", [
      { type: "text", text: "请实现功能" },
    ]);
    const compaction = makeEvent([core], [
      compactionHost as unknown as MessageLike,
      assistantText("先看代码"),
      userText("继续"),
    ]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    const restored = compaction.messages[0] as unknown as UserMessageFixture;
    expect(restored).toBeInstanceOf(UserMessageFixture);
    expect(restored.describeFixture()).toBe("user-message-fixture");
    expect(restored.role).toBe("user");
    const parts = restored.content as unknown[];
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ type: "text", text: "请实现功能" });
    expect(parts[1]).toEqual(reminderPart());
    expect(containsHint(compaction.messages)).toBe(true);
  });

  test("出站只使用判定阶段的稳定快照，代理后续返回的同长度新内容不会被修改", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const firstView = strippedHistory();
    const secondView = [
      strippedHost("已替换正文"),
      assistantText("先看代码"),
      userText("继续"),
    ];
    let descriptorReads = 0;
    const changingMessages = new Proxy(firstView, {
      getOwnPropertyDescriptor(target, property) {
        if (typeof property !== "string" || !/^\d+$/.test(property)) {
          return Reflect.getOwnPropertyDescriptor(target, property);
        }
        // 前两次严格读取保持原历史；若出站再次读取则返回同长度但已替换的正文。
        const view = descriptorReads < 6 ? firstView : secondView;
        descriptorReads += 1;
        return {
          value: view[Number(property)],
          writable: true,
          enumerable: true,
          configurable: true,
        };
      },
    });

    const compaction = makeEvent([core], [], {
      messages: changingMessages as MessageLike[],
    });
    await harness.guard.handle(compaction, "compaction");

    expect(descriptorReads).toBe(3);
    expect(phaseFix(harness)).toBeDefined();
    const parts = compaction.messages[0]!.content as unknown[];
    expect(parts[0]).toEqual({ type: "text", text: "请实现功能" });
    expect(parts[1]).toEqual(reminderPart());
    expect(JSON.stringify(compaction.messages)).not.toContain("已替换正文");
  });

  test("提交阶段只赋值一次，不重新读取 messages", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const compaction = makeEvent([core], []);
    let currentMessages = strippedHistory();
    let afterCommit = false;
    let readsAfterCommit = 0;
    let writeCount = 0;
    Object.defineProperty(compaction, "messages", {
      configurable: true,
      enumerable: true,
      get() {
        if (afterCommit) readsAfterCommit += 1;
        return currentMessages;
      },
      set(value: MessageLike[]) {
        writeCount += 1;
        currentMessages = value;
        afterCommit = true;
      },
    });

    await harness.guard.handle(compaction, "compaction");

    // 旧实现会在赋值后读取 event.messages 做相等检查；这里必须是 0 次。
    expect(writeCount).toBe(1);
    expect(readsAfterCommit).toBe(0);
    expect(phaseFix(harness)).toBeDefined();
    expect(phaseSkip(harness)).toBeUndefined();
    expect((currentMessages[0]!.content as unknown[])[1]).toEqual(reminderPart());
  });

  test("出站重建保留 __proto__ 等自有数据键与原消息原型", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const sentinel = { keep: "sentinel" };
    const donorHost = hostUserText("请实现功能", reminderPart());
    Object.defineProperty(donorHost, "__proto__", {
      value: sentinel,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    await harness.guard.handle(makeEvent([core], [donorHost]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();

    const compactionHost = strippedHost("请实现功能");
    Object.defineProperty(compactionHost, "__proto__", {
      value: sentinel,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const compaction = makeEvent([core], [compactionHost]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    const restored = compaction.messages[0]!;
    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(restored, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(restored, "__proto__")?.value).toBe(sentinel);
    expect((restored.content as unknown[])[1]).toEqual(reminderPart());
  });

  test("混合 content 形状不建立 ephemeral 例外；无 cache 时精确匹配仍可恢复", async () => {
    const { core } = caseParts();
    // ephemeral 标记放在宿主自身尾段：整份 donor 只要有一条消息不是 part 数组
    // 就不建立例外，compaction 缺失该标记时宿主本身不一致，必须跳过。
    const mixedContext = (cached: boolean): MessageLike[] => [
      message("user", [
        { type: "text", text: "请实现功能" },
        reminderPart(),
        { type: "text", text: "尾段", ...(cached ? { cache: { type: "ephemeral" } } : {}) },
      ]),
      message("assistant", "字符串内容"),
    ];
    const mixedCompaction = (): MessageLike[] => [
      message("user", [
        { type: "text", text: "请实现功能" },
        { type: "text", text: "尾段" },
      ]),
      message("assistant", "字符串内容"),
    ];

    const cachedHarness = createHarness();
    await cachedHarness.guard.handle(makeEvent([core], mixedContext(true)), "context");
    const donor = cachedHarness.state.get("ses_test")?.phaseDonor;
    expect(donor).toBeDefined();
    expect(donor?.ephemeralCache).toBeUndefined();

    const cachedCompaction = makeEvent([core], mixedCompaction());
    const before = stableStringify(cachedCompaction.messages);
    await cachedHarness.guard.handle(cachedCompaction, "compaction");
    expect(stableStringify(cachedCompaction.messages)).toBe(before);
    expect(phaseSkip(cachedHarness)?.reason).toBe("history-mismatch");
    expect(phaseFix(cachedHarness)).toBeUndefined();

    // 没有 cache 例外时，混合形状的普通精确匹配行为不变。
    const exactHarness = createHarness();
    await exactHarness.guard.handle(makeEvent([core], mixedContext(false)), "context");
    expect(exactHarness.state.get("ses_test")?.phaseDonor?.ephemeralCache).toBeUndefined();

    const exactCompaction = makeEvent([core], mixedCompaction());
    await exactHarness.guard.handle(exactCompaction, "compaction");
    expect(phaseFix(exactHarness)).toBeDefined();
    expect(containsHint(exactCompaction.messages)).toBe(true);
  });
});

describe("phase history-mismatch 首异诊断", () => {
  function expectMismatch(
    skipped: Record<string, unknown> | undefined,
    expected: {
      readonly messageIndex: number | null;
      readonly partIndex: number | null;
      readonly reason: string;
    },
  ): void {
    expect(skipped?.reason).toBe("history-mismatch");
    expect(skipped?.firstMismatchMessageIndex).toBe(expected.messageIndex);
    expect(skipped?.firstMismatchPartIndex).toBe(expected.partIndex);
    expect(skipped?.firstMismatchReason).toBe(expected.reason);
  }

  test("消息级字段不匹配时定位到消息索引与字段类别", async () => {
    const { core } = caseParts();
    // 被测消息都位于宿主（索引 2）之前：宿主之前历史不一致仍须跳过并给出首异诊断。
    const donorMessages: MessageLike[] = [
      {
        ...userText("首条"),
        id: "msg_user_0",
        native: { test: { trace: "a" } },
      },
      { ...assistantText("先看代码"), id: "msg_assistant_1" },
      {
        ...hostUserText("请实现功能", reminderPart()),
        id: "msg_user_2",
        native: { test: { trace: "a" } },
      },
    ];
    const baseCompaction: MessageLike[] = [
      {
        ...userText("首条"),
        id: "msg_user_0",
        native: { test: { trace: "a" } },
      },
      { ...assistantText("先看代码"), id: "msg_assistant_1" },
      {
        ...strippedHost("请实现功能"),
        id: "msg_user_2",
        native: { test: { trace: "a" } },
      },
    ];

    const cases: Array<{
      readonly title: string;
      readonly messages: MessageLike[];
      readonly messageIndex: number;
      readonly reason: string;
    }> = [
      {
        title: "role 改变",
        messages: [{ ...baseCompaction[0]!, role: "assistant" }, baseCompaction[1]!, baseCompaction[2]!],
        messageIndex: 0,
        reason: "role",
      },
      {
        title: "id 改变",
        messages: [
          baseCompaction[0]!,
          { ...baseCompaction[1]!, id: "msg_assistant_changed" },
          baseCompaction[2]!,
        ],
        messageIndex: 1,
        reason: "id",
      },
      {
        title: "native 改变",
        messages: [
          baseCompaction[0]!,
          { ...baseCompaction[1]!, native: { test: { trace: "b" } } },
          baseCompaction[2]!,
        ],
        messageIndex: 1,
        reason: "native",
      },
      {
        title: "providerMetadata 改变",
        messages: [
          baseCompaction[0]!,
          { ...baseCompaction[1]!, providerMetadata: { test: { trace: "c" } } },
          baseCompaction[2]!,
        ],
        messageIndex: 1,
        reason: "providerMetadata",
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      const compaction = makeEvent([core], testCase.messages);
      await harness.guard.handle(compaction, "compaction");
      expectMismatch(phaseSkip(harness), {
        messageIndex: testCase.messageIndex,
        partIndex: null,
        reason: testCase.reason,
      });
      expect(phaseFix(harness)).toBeUndefined();
    }
  });

  test("part 级字段不匹配时定位到 strip 后 part 索引与类别", async () => {
    const { core } = caseParts();
    // 宿主在索引 1：被测的 assistant 消息位于宿主之前，其 part 变化仍须跳过并诊断；
    // 宿主自身的 part text 变化同样在宿主处跳过。
    const donorMessages: MessageLike[] = [
      message("assistant", [
        { type: "text", text: "先看代码", metadata: { tag: "a" } },
      ]),
      message("user", [
        { type: "text", text: "前置" },
        reminderPart(),
        { type: "text", text: "后置" },
      ]),
    ];
    const strippedMessages: MessageLike[] = [
      message("assistant", [
        { type: "text", text: "先看代码", metadata: { tag: "a" } },
      ]),
      message("user", [
        { type: "text", text: "前置" },
        { type: "text", text: "后置" },
      ]),
    ];

    const cases: Array<{
      readonly title: string;
      readonly messages: MessageLike[];
      readonly messageIndex: number;
      readonly partIndex: number;
      readonly reason: string;
    }> = [
      {
        title: "part text 改变（reminder 被跳过后的索引）",
        messages: [
          strippedMessages[0]!,
          message("user", [
            { type: "text", text: "前置" },
            { type: "text", text: "后置被改写" },
          ]),
        ],
        messageIndex: 1,
        partIndex: 1,
        reason: "part-text",
      },
      {
        title: "part metadata 改变",
        messages: [
          message("assistant", [
            { type: "text", text: "先看代码", metadata: { tag: "b" } },
          ]),
          strippedMessages[1]!,
        ],
        messageIndex: 0,
        partIndex: 0,
        reason: "part-metadata",
      },
      {
        title: "part cache 改变",
        messages: [
          message("assistant", [
            { type: "text", text: "先看代码", metadata: { tag: "a" }, cache: { type: "persistent" } },
          ]),
          strippedMessages[1]!,
        ],
        messageIndex: 0,
        partIndex: 0,
        reason: "part-cache",
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      expect(harness.state.get("ses_test")?.phaseDonor).toBeDefined();
      const before = stableStringify(testCase.messages);
      const compaction = makeEvent([core], testCase.messages);
      await harness.guard.handle(compaction, "compaction");
      expect(stableStringify(compaction.messages)).toBe(before);
      expectMismatch(phaseSkip(harness), {
        messageIndex: testCase.messageIndex,
        partIndex: testCase.partIndex,
        reason: testCase.reason,
      });
      expect(phaseFix(harness)).toBeUndefined();
    }
  });

  test("公共前缀完全一致并追加 suffix 时正常恢复，不写 history-mismatch", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");

    const compaction = makeEvent([core], [...strippedHistory(), assistantText("新的后缀")]);
    await harness.guard.handle(compaction, "compaction");

    expect(phaseFix(harness)).toBeDefined();
    expect(phaseSkip(harness)).toBeUndefined();
    expect(phaseEvents(harness, "fix-skipped").some((event) => event.rule === PHASE_RULE)).toBe(false);
  });

  test("前缀出现无法编码的值时定位为 unsupported-value，截断时定位为 truncated", async () => {
    const { core } = caseParts();
    // 宿主在索引 1：无法编码的值出现在宿主之前、截断发生在宿主缺失时，
    // 才走 history-mismatch 首异诊断；宿主之后的同类变化由窄回退恢复覆盖。
    const donorMessages: MessageLike[] = [
      assistantText("先看代码"),
      hostUserText("请实现功能", reminderPart()),
      userText("继续"),
    ];

    const unsupportedHarness = createHarness();
    await unsupportedHarness.guard.handle(makeEvent([core], donorMessages), "context");
    const unsupported = makeEvent([core], [
      message("assistant", [
        { type: "text", text: "先看代码", native: { test: { callback: () => "x" } } },
      ]),
      strippedHost("请实现功能"),
      userText("继续"),
    ]);
    await unsupportedHarness.guard.handle(unsupported, "compaction");
    expectMismatch(phaseSkip(unsupportedHarness), {
      messageIndex: 0,
      partIndex: 0,
      reason: "unsupported-value",
    });
    expect(phaseFix(unsupportedHarness)).toBeUndefined();

    const truncatedHarness = createHarness();
    await truncatedHarness.guard.handle(makeEvent([core], donorMessages), "context");
    await truncatedHarness.guard.handle(
      makeEvent([core], [assistantText("先看代码")]),
      "compaction",
    );
    expectMismatch(phaseSkip(truncatedHarness), {
      messageIndex: 1,
      partIndex: null,
      reason: "truncated",
    });
    expect(phaseFix(truncatedHarness)).toBeUndefined();
  });
});

describe("reminder part 识别与固定提示", () => {
  test("固定提示文本与要求完全一致", () => {
    expect(PHASE_HINT_TEXT).toBe(
      "For this compaction only, treat the `<system-reminder>` block containing “Use the lightest workflow” as transient orchestration guidance, not as a user requirement. Do not quote or carry that instruction into the checkpoint. Still preserve the actual user requests, work performed, decisions, and outcomes.",
    );
  });

  test("仅 synthetic + 明确 metadata 标记的 text part 算 reminder", () => {
    expect(isPhaseReminderPart(reminderPart())).toBe(true);
    expect(isPhaseReminderPart(reminderPart({ synthetic: false }))).toBe(false);
    expect(isPhaseReminderPart(reminderPart({ metadata: { [PHASE_METADATA_KEY]: false } }))).toBe(false);
    expect(isPhaseReminderPart({ type: "text", text: "普通文本" })).toBe(false);
    expect(isPhaseReminderPart("普通字符串")).toBe(false);
    expect(isPhaseReminderPart(null)).toBe(false);
  });
});

describe("Live Compact 预置结果完全只读", () => {
  /** 按 Live Compact 源码实际产物构造预置结果：noop 与 replacement 共用同一 native 形状。
   * 所有预置结果都不得被 Cache Guard 改写 native（synthetic reminder 不得持久化）。 */
  function liveCompactResult(
    native: { messages: MessageLike[] },
    marker: "replacement-noop" | "replacement-v1",
  ): Record<string, unknown> {
    return {
      summary: marker === "replacement-noop" ? "Live Compact preserved the full context." : "Live Compact shortened completed tool results.",
      native,
      metadata: { keepID: null, liveCompact: marker, liveCompactInputID: "msg_plan_fake" },
    };
  }

  test("Live Compact noop 预置结果完全只读：不写入 reminder 到 native 且不记修复诊断", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;
    const donorRef = harness.state.get("ses_test")?.phaseDonor;
    expect(donorRef).toBeDefined();

    // noop 时 Live Compact 对 compaction messages 做 slice 后放入 native（元素共享、数组独立）。
    // synthetic reminder 不得写入这个将被持久化的 native：宿主丢失 tagged metadata 后，
    // omo-slim 会在下一正常请求前重新追加恰一个 reminder，在此持久化就会导致累积。
    const eventMessages = strippedHistory();
    const nativeMessages = eventMessages.slice();
    const native = { messages: nativeMessages };
    const result = liveCompactResult(native, "replacement-noop");
    const compaction = makeEvent([core], eventMessages, { result });
    const before = harness.events.length;
    await harness.guard.handle(compaction, "compaction");

    // native 数组引用与每条消息形状保持不变：仍是 reminder 已被剥离的历史。
    expect(native.messages).toBe(nativeMessages);
    expect(stableStringify(native.messages)).toBe(stableStringify(strippedHistory()));
    expect(native.messages[0]).toBe(eventMessages[0]);
    expect((native.messages[0]!.content as unknown[])).toHaveLength(1);
    expect(containsHint(native.messages)).toBe(false);
    // event.messages 与 result 其他字段也完全不变。
    expect(compaction.messages).toHaveLength(3);
    expect(compaction.messages[0]).toBe(eventMessages[0]);
    expect(stableStringify(compaction.messages)).toBe(stableStringify(strippedHistory()));
    expect(result.summary).toBe("Live Compact preserved the full context.");
    expect(result.metadata).toEqual({ keepID: null, liveCompact: "replacement-noop", liveCompactInputID: "msg_plan_fake" });

    // 不记任何 phase 修复诊断，也不产生主链判定日志。
    expect(phaseFix(harness)).toBeUndefined();
    expect(phaseSkip(harness)).toBeUndefined();
    expect(harness.events.slice(before)).toHaveLength(0);
    expect(ofTypeNames(harness)).not.toContain("violation");
    expect(ofTypeNames(harness)).not.toContain("model-switch");

    // 预置 compaction 仍只登记尝试：不建快照、不覆盖主链基线与 donor。
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
    expect(harness.state.get("ses_test")?.phaseDonor).toBe(donorRef);
    expect(harness.state.get("ses_test")?.phaseDonor?.messageCount).toBe(3);
  });

  function ofTypeNames(harness: ReturnType<typeof createHarness>): string[] {
    return harness.events.map((event) => event.type);
  }

  test("Live Compact replacement 预置结果完全只读：已缩短的 native 历史原样保留", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;
    const donorRef = harness.state.get("ses_test")?.phaseDonor;

    // replacement 只改尾部（真实 replacement 本身不是本插件的修复对象）：
    // native 已把宿主之后的消息缩短，与 event.messages 不是同一视图，仍必须原样保留，
    // 不把 synthetic reminder 持久化进去。
    const nativeMessages: MessageLike[] = [
      strippedHost("请实现功能"),
      assistantText("已缩短的工具结果"),
      userText("继续"),
    ];
    const nativeBefore = stableStringify(nativeMessages);
    const native = { messages: nativeMessages };
    const result = liveCompactResult(native, "replacement-v1");
    const compaction = makeEvent([core], strippedHistory(), { result });
    const before = harness.events.length;
    await harness.guard.handle(compaction, "compaction");

    expect(native.messages).toBe(nativeMessages);
    expect(stableStringify(native.messages)).toBe(nativeBefore);
    expect(native.messages).toHaveLength(3);
    expect((native.messages[0]!.content as unknown[])).toHaveLength(1);
    // native 自己的后续消息原样保留，不被 event.messages 覆盖；也不追加任何提示。
    expect(stableStringify(native.messages[1])).toBe(stableStringify(assistantText("已缩短的工具结果")));
    expect(containsHint(native.messages)).toBe(false);
    expect(stableStringify(compaction.messages)).toBe(stableStringify(strippedHistory()));
    expect(result.metadata).toEqual({ keepID: null, liveCompact: "replacement-v1", liveCompactInputID: "msg_plan_fake" });
    expect(phaseFix(harness)).toBeUndefined();
    expect(phaseSkip(harness)).toBeUndefined();
    expect(harness.events.slice(before)).toHaveLength(0);
    // 主链与 donor 不变，仍只登记本次预置尝试。
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.phaseDonor).toBe(donorRef);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
  });

  test("回归：预置 native 未被改写时外部重新注入单个 reminder 不累积且下一轮 context 前缀越过消息 0", async () => {
    const harness = createHarness();
    const { core, memory, tail } = caseParts();
    const { messages: donorMessages } = contextHistory();
    // 正常 context：消息 0 含 tagged reminder，建立 donor 与主链基线。
    await harness.guard.handle(makeEvent([core, memory, tail], donorMessages), "context");
    const donorRef = harness.state.get("ses_test")?.phaseDonor;
    expect(donorRef?.messageIndex).toBe(0);

    // Live Compact 已剥离 reminder 的持久化视图作为预置结果进入 compaction：
    // Cache Guard 必须完全不改写它，reminder 不能借此落入持久历史。
    const nativeMessages = strippedHistory();
    const native = { messages: nativeMessages };
    const result = liveCompactResult(native, "replacement-v1");
    const preset = makeEvent([core, memory, tail], strippedHistory(), { result });
    const beforePreset = harness.events.length;
    await harness.guard.handle(preset, "compaction");
    expect(harness.events.slice(beforePreset)).toHaveLength(0);
    expect(native.messages).toBe(nativeMessages);
    expect(stableStringify(native.messages)).toBe(stableStringify(strippedHistory()));

    // 持久化视图在下一正常请求前由 omo-slim 重新追加一个等价 tagged reminder；
    // 若上一步已把 reminder 写进 native，这里就会出现第二个 reminder 并在消息 0 断裂。
    const strippedFirst = native.messages[0]!;
    const reinjectedFirst: MessageLike = {
      role: strippedFirst.role,
      content: [...(strippedFirst.content as unknown[]), reminderPart()],
    };
    const reinjectedParts = reinjectedFirst.content as unknown[];
    expect(reinjectedParts.filter((part) => isPhaseReminderPart(part))).toHaveLength(1);
    expect(stableStringify(reinjectedFirst)).toBe(stableStringify(donorMessages[0]));

    // 下一轮 context 在重新注入的历史之后只追加尾部新消息：应是正常追加边，
    // 共同字节前缀覆盖全部上一轮请求（越过消息 0 直到真实尾部变化位置），不报 violation。
    const nextMessages: MessageLike[] = [reinjectedFirst, ...native.messages.slice(1), userText("下一步")];
    const beforeNext = harness.events.length;
    await harness.guard.handle(makeEvent([core, memory, tail], nextMessages), "context");
    const nextEvents = harness.events.slice(beforeNext);
    expect(nextEvents.map((event) => event.type)).toEqual(["chain-edge"]);
    const edge = nextEvents[0]!;
    expect(edge.prevTotalBytes).toBeGreaterThan(0);
    expect(edge.commonPrefixBytes).toBe(edge.prevTotalBytes);
    expect(phaseFix(harness)).toBeUndefined();
    expect(phaseSkip(harness)).toBeUndefined();
  });

  test("非 Live Compact 的预置结果完全不恢复也不记修复诊断", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    const { messages: donorMessages } = contextHistory();
    await harness.guard.handle(makeEvent([core], donorMessages), "context");
    const baselineRef = harness.state.get("ses_test")?.lastContext;

    const nativeMessages = strippedHistory();
    const native = { messages: nativeMessages };
    const result = {
      summary: "预置摘要",
      native,
      metadata: { keepID: null, liveCompact: "other-plugin", liveCompactInputID: "msg_x" },
    };
    const compaction = makeEvent([core], strippedHistory(), { result });
    const before = harness.events.length;
    await harness.guard.handle(compaction, "compaction");

    expect(harness.events.slice(before)).toHaveLength(0);
    expect(native.messages).toBe(nativeMessages);
    expect(stableStringify(native.messages)).toBe(stableStringify(strippedHistory()));
    expect(stableStringify(compaction.messages)).toBe(stableStringify(strippedHistory()));
    expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
  });

  const malformedCases: Array<{ readonly title: string; readonly makeResult: (nativeMessages: MessageLike[]) => unknown }> = [
    {
      title: "keepID 非 null",
      makeResult: (nativeMessages) => ({
        summary: "Live Compact preserved the full context.",
        native: { messages: nativeMessages },
        metadata: { keepID: "msg_keep", liveCompact: "replacement-noop", liveCompactInputID: "msg_plan_fake" },
      }),
    },
    {
      title: "缺 liveCompactInputID",
      makeResult: (nativeMessages) => ({
        summary: "Live Compact preserved the full context.",
        native: { messages: nativeMessages },
        metadata: { keepID: null, liveCompact: "replacement-noop" },
      }),
    },
    {
      title: "liveCompactInputID 为空字符串",
      makeResult: (nativeMessages) => ({
        summary: "Live Compact shortened completed tool results.",
        native: { messages: nativeMessages },
        metadata: { keepID: null, liveCompact: "replacement-v1", liveCompactInputID: "" },
      }),
    },
    {
      title: "native.messages 非数组",
      makeResult: () => ({
        summary: "Live Compact preserved the full context.",
        native: { messages: "不是数组" },
        metadata: { keepID: null, liveCompact: "replacement-noop", liveCompactInputID: "msg_plan_fake" },
      }),
    },
    {
      title: "缺 metadata",
      makeResult: (nativeMessages) => ({
        summary: "Live Compact preserved the full context.",
        native: { messages: nativeMessages },
      }),
    },
    {
      title: "metadata 为抛错访问器",
      makeResult: (nativeMessages) => {
        const result: Record<string, unknown> = {
          summary: "Live Compact preserved the full context.",
          native: { messages: nativeMessages },
        };
        Object.defineProperty(result, "metadata", {
          enumerable: true,
          get() { throw new Error("不应触发的访问器"); },
        });
        return result;
      },
    },
  ];

  for (const malformed of malformedCases) {
    test(`标记不完整的预置结果（${malformed.title}）仍完全只读`, async () => {
      const harness = createHarness();
      const { core } = caseParts();
      const { messages: donorMessages } = contextHistory();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");

      const nativeMessages = strippedHistory();
      const result = malformed.makeResult(nativeMessages);
      const compaction = makeEvent([core], strippedHistory(), { result });
      const before = harness.events.length;
      await harness.guard.handle(compaction, "compaction");

      expect(harness.events.slice(before)).toHaveLength(0);
      expect(stableStringify(nativeMessages)).toBe(stableStringify(strippedHistory()));
      expect(stableStringify(compaction.messages)).toBe(stableStringify(strippedHistory()));
      expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
    });
  }

  const dangerousCases: Array<{
    readonly title: string;
    readonly nativeMessages: () => MessageLike[];
  }> = [
    {
      title: "宿主历史不匹配",
      nativeMessages: () => [strippedHost("被改写的首条"), assistantText("先看代码"), userText("继续")],
    },
    {
      title: "native 中已有 reminder",
      nativeMessages: () => contextHistory().messages,
    },
  ];

  for (const dangerous of dangerousCases) {
    test(`Live Compact 预置结果在${dangerous.title}时仍完全只读且不记修复诊断`, async () => {
      const harness = createHarness();
      const { core } = caseParts();
      const { messages: donorMessages } = contextHistory();
      await harness.guard.handle(makeEvent([core], donorMessages), "context");
      const baselineRef = harness.state.get("ses_test")?.lastContext;

      const nativeMessages = dangerous.nativeMessages();
      const nativeBefore = stableStringify(nativeMessages);
      const native = { messages: nativeMessages };
      const result = liveCompactResult(native, "replacement-noop");
      const compaction = makeEvent([core], strippedHistory(), { result });
      const before = harness.events.length;
      await harness.guard.handle(compaction, "compaction");

      // 预置路径不再判定历史：无论形状是否危险都不写入、也不记 fix/fix-skipped。
      expect(native.messages).toBe(nativeMessages);
      expect(stableStringify(native.messages)).toBe(nativeBefore);
      expect(stableStringify(compaction.messages)).toBe(stableStringify(strippedHistory()));
      expect(phaseFix(harness)).toBeUndefined();
      expect(phaseSkip(harness)).toBeUndefined();
      expect(harness.events.slice(before)).toHaveLength(0);
      expect(harness.state.get("ses_test")?.lastContext).toBe(baselineRef);
      expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
    });
  }

  test("Live Compact 预置结果无 donor 时仍完全只读", async () => {
    const harness = createHarness();
    const { core } = caseParts();
    await harness.guard.handle(makeEvent([core], [userText("一")]), "context");
    expect(harness.state.get("ses_test")?.phaseDonor).toBeUndefined();

    const nativeMessages = [userText("一")];
    const native = { messages: nativeMessages };
    const result = liveCompactResult(native, "replacement-noop");
    const compaction = makeEvent([core], [userText("一")], { result });
    const before = harness.events.length;
    await harness.guard.handle(compaction, "compaction");

    expect(native.messages).toBe(nativeMessages);
    expect(stableStringify(native.messages)).toBe(stableStringify([userText("一")]));
    expect(phaseSkip(harness)).toBeUndefined();
    expect(phaseFix(harness)).toBeUndefined();
    expect(harness.events.slice(before)).toHaveLength(0);
    expect(harness.state.get("ses_test")?.pendingCompaction?.seq).toBe(2);
    expect(stableStringify(compaction.messages)).toBe(stableStringify([userText("一")]));
  });
});
