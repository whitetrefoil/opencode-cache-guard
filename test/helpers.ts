import { createGuard, type Guard } from "../src/guard";
import type { Logger } from "../src/log";
import { StateStore } from "../src/state";
import type {
  GuardEventLike,
  LogEvent,
  MessageLike,
  SystemPartLike,
} from "../src/types";

export type CapturedEvent = Record<string, unknown> & { type: string };

export interface Harness {
  readonly guard: Guard;
  readonly state: StateStore;
  readonly events: CapturedEvent[];
}

/** 内存 logger + 可控时钟的测试夹具；不触碰真实日志目录。 */
export function createHarness(capacity = 32): Harness {
  const events: CapturedEvent[] = [];
  const logger: Logger = {
    async write(event: LogEvent): Promise<void> {
      events.push(structuredClone(event) as CapturedEvent);
    },
  };
  let clock = 1_700_000_000_000;
  const state = new StateStore(capacity);
  const guard = createGuard({
    state,
    logger,
    now: () => {
      clock += 1000;
      return clock;
    },
  });
  return { guard, state, events };
}

export function textPart(text: string): SystemPartLike {
  return { type: "text", text };
}

export function memoryPart(marker = "user profile"): SystemPartLike {
  return textPart(
    `<memory_context>\nThe following block is reference context injected from the memory system.\n\n<user_profile>\n${marker}\n</user_profile>\n</memory_context>`,
  );
}

export function message(role: string, content: unknown): MessageLike {
  return { role, content };
}

export function userText(text: string): MessageLike {
  return message("user", [{ type: "text", text }]);
}

export function assistantText(text: string): MessageLike {
  return message("assistant", text);
}

/**
 * 与失败案例一致的三段结构：核心指令 + memory_context + 尾段。
 * mem part 的文本以开标签开头、闭标签结尾。
 */
export function caseParts(): {
  core: SystemPartLike;
  memory: SystemPartLike;
  tail: SystemPartLike;
} {
  return {
    core: textPart("<Role>\nOrchestrator core instructions\n</Role>\n\n<Workflow>\n- plan\n- verify\n</Workflow>"),
    memory: memoryPart(),
    tail: textPart("围绕目标、约束和验收条件推进。缺少事实就先查证。"),
  };
}

export function makeEvent(
  system: readonly SystemPartLike[],
  messages: readonly MessageLike[] = [],
  overrides: Partial<GuardEventLike> = {},
): GuardEventLike {
  return {
    sessionID: "ses_test",
    model: { providerID: "test-provider", id: "test-model" },
    system: [...system],
    messages: [...messages],
    agent: "build",
    ...overrides,
  };
}

export function eventTypes(events: readonly CapturedEvent[]): string[] {
  return events.map((event) => event.type);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}
