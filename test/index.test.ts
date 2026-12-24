import { describe, expect, test } from "bun:test";
import plugin, { inspectPluginOrder, runPublicEventLoop } from "../src/index";
import type { LogEvent } from "../src/types";

describe("插件接线", () => {
  test("注册三种 hook 并订阅公开事件，cleanup 时 abort 并释放全部注册", async () => {
    const registered: string[] = [];
    let disposed = 0;
    let subscribedTypes: readonly string[] | undefined;
    let capturedSignal: AbortSignal | undefined;
    const ctx = {
      session: {
        async hook(name: string, _callback: unknown) {
          registered.push(name);
          return {
            async dispose() {
              disposed += 1;
            },
          };
        },
      },
      event: {
        subscribe(options?: { types?: readonly string[]; signal?: AbortSignal }) {
          subscribedTypes = options?.types;
          capturedSignal = options?.signal;
          const signal = options?.signal;
          // 模拟尊重 abort 的事件流：abort 前一直等待，abort 后结束。
          return (async function* () {
            await new Promise<void>((resolve) => {
              if (!signal) return resolve();
              if (signal.aborted) return resolve();
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          })();
        },
      },
      plugin: {
        async list() {
          // 本插件排在最后，顺序检查不会写日志。
          return { data: [{ id: "opencode-mem" }, { id: "opencode-cache-guard" }] };
        },
      },
    };

    const setup = plugin.setup as unknown as (context: unknown) => Promise<() => Promise<void>>;
    const cleanup = await setup(ctx);

    // title 不注册：它完全不参与主链监控。
    expect(registered).toEqual(["context", "compaction", "generate"]);
    // 首版只订阅四类终止事件，不订阅 step.started。
    expect(subscribedTypes).toEqual([
      "session.step.ended",
      "session.step.failed",
      "session.compaction.ended",
      "session.compaction.failed",
    ]);
    expect(capturedSignal?.aborted).toBe(false);
    expect(typeof cleanup).toBe("function");

    await cleanup();
    expect(capturedSignal?.aborted).toBe(true);
    expect(disposed).toBe(3);
  });

  test("顺序检查忽略内建插件，后面仍有普通插件时保留告警", async () => {
    const events: LogEvent[] = [];
    const logger = {
      async write(event: LogEvent): Promise<void> {
        events.push(event);
      },
    };
    const contextWith = (data: unknown[]) => ({
      plugin: {
        async list() {
          return { data };
        },
      },
    });

    await inspectPluginOrder(
      contextWith([
        { id: "opencode-cache-guard", source: { type: "local" } },
        { id: "opencode.config.instruction", source: { type: "builtin" } },
        { id: "opencode.config.agent", source: { type: "builtin" } },
      ]),
      logger,
    );
    expect(events).toEqual([]);

    await inspectPluginOrder(
      contextWith([
        { id: "opencode-cache-guard", source: { type: "local" } },
        { id: "opencode.config.instruction", source: { type: "builtin" } },
        { id: "another-plugin", source: { type: "package" } },
      ]),
      logger,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "warning", code: "plugin-order", index: 0, total: 2 });
  });

  test("事件订阅不可用时仍能注册 hook 并正常 cleanup", async () => {
    const registered: string[] = [];
    let disposed = 0;
    const ctx = {
      session: {
        async hook(name: string, _callback: unknown) {
          registered.push(name);
          return {
            async dispose() {
              disposed += 1;
            },
          };
        },
      },
      plugin: {
        async list() {
          return { data: [{ id: "opencode-cache-guard" }] };
        },
      },
    };

    const setup = plugin.setup as unknown as (context: unknown) => Promise<() => Promise<void>>;
    const cleanup = await setup(ctx);
    expect(registered).toEqual(["context", "compaction", "generate"]);

    await cleanup();
    expect(disposed).toBe(3);
  });

  test("事件循环不等待上一条日志落盘，下一条事件同步状态已先处理，收尾统一等待且不抛错", async () => {
    const processed: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const guard = {
      async handlePublicEvent(event: unknown): Promise<void> {
        const id = String((event as { id?: unknown }).id);
        processed.push(id);
        if (id === "evt-1") await gate;
        if (id === "evt-3") throw new Error("单条处理失败不应中断循环");
      },
    };
    const logger = {
      async write(): Promise<void> {},
    };
    const controller = new AbortController();
    const stream = (async function* () {
      yield { id: "evt-1", type: "session.step.ended", data: {} };
      yield { id: "evt-2", type: "session.step.ended", data: {} };
      yield { id: "evt-3", type: "session.step.ended", data: {} };
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    })();

    let settled = false;
    const loop = runPublicEventLoop(stream, guard, controller, logger).then(() => {
      settled = true;
    });

    // 让事件流推进：第一条的日志处理仍挂起时，后续事件的同步处理应已发生。
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(processed).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(settled).toBe(false);

    // abort 后流收尾，但循环仍等待在途的第一条任务。
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    // 在途任务完成后统一收尾：不抛错（evt-3 的失败被吞掉），不产生未处理拒绝。
    releaseFirst();
    await loop;
    expect(settled).toBe(true);
  });
});
