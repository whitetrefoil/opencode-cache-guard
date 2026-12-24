import { Plugin } from "@opencode/plugin";
import { createGuard } from "./guard";
import { createLogger, errorDetails, type Logger } from "./log";
import { StateStore } from "./state";

export const PLUGIN_ID = "opencode-cache-guard";

// title 完全不参与主链监控，因此不注册；generate 只做旁路修复与只读诊断。
const HOOK_KINDS = ["context", "compaction", "generate"] as const;

const EVENT_TYPES = ["session.step.ended", "session.step.failed", "session.compaction.ended", "session.compaction.failed"] as const;

interface RegistrationLike {
  dispose(): Promise<void>;
}

interface PluginListContext {
  readonly plugin: {
    list(): Promise<unknown>;
  };
  readonly event?: {
    subscribe(options?: {
      readonly types?: readonly string[];
      readonly signal?: AbortSignal;
    }): AsyncIterable<unknown>;
  };
}

/**
 * opencode-cache-guard：放在 plugins 数组末尾的只读观察者 + 内置修复。
 *
 * - 注册 context/compaction/generate 三种 hook（title 不注册），共用单主链状态；
 * - 另订阅 step/compaction 公开事件做 usage 记录与 compaction 生命周期绑定，
 *   事件订阅失败只降级为日志错误，不影响 hook 工作；
 * - 通过 ctx.plugin.list() 尽力检查自己是否位于非内建插件末尾，不满足时写 warning 事件；
 * - setup 返回 cleanup，卸载时 abort 事件订阅并释放全部 hook 注册。
 */
export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const logger = createLogger();
    const guard = createGuard({
      state: new StateStore(),
      logger,
    });
    const registrations: RegistrationLike[] = [];

    try {
      for (const kind of HOOK_KINDS) {
        // 同一回调注册到三种 hook；kind 决定日志里的 prevKind 与当前请求类型。
        const registration = await ctx.session.hook(kind, (event) => guard.handle(event, kind));
        registrations.push(registration);
      }
    } catch (cause) {
      // 部分注册失败时先释放已注册的 hook，避免留下半套监听。
      await disposeAll(registrations);
      await writeSetupError(logger, cause);
      throw cause;
    }

    // 公开事件订阅独立于请求 hook：失败只记日志错误并降级，请求监控照常工作。
    const controller = new AbortController();
    const eventLoop = startEventLoop(ctx, guard, controller, logger);

    await warnIfNotLast(ctx, logger);

    return async () => {
      controller.abort();
      await waitEventLoop(eventLoop);
      await disposeAll(registrations);
    };
  },
});

/**
 * 启动公开事件订阅循环。usage 只在独立事件循环中异步记录，
 * 请求 hook 从不等待模型响应；循环内单条失败不影响其余事件。
 * 返回 Promise 恒不 reject（订阅不可用或被 abort 时直接结束）。
 */
function startEventLoop(
  ctx: PluginListContext,
  guard: { handlePublicEvent(event: unknown): Promise<void> },
  controller: AbortController,
  logger: Logger,
): Promise<void> {
  let stream: AsyncIterable<unknown>;
  try {
    if (!ctx.event) return Promise.resolve();
    stream = ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal });
  } catch (cause) {
    void writeSetupError(logger, cause, "event-subscription");
    return Promise.resolve();
  }
  return runPublicEventLoop(stream, guard, controller, logger);
}

/**
 * 公开事件主循环：逐条同步触发 handlePublicEvent（其状态处理在首个 await 前完成），
 * 不等待单条日志落盘才处理下一条——logger 内部串行写入保证日志顺序。
 * 在途任务统一收集，流收尾（abort/结束/出错）时再等待其结算；
 * 每条任务都包一层吞错处理，绝不产生 unhandled rejection。
 */
export async function runPublicEventLoop(
  stream: AsyncIterable<unknown>,
  guard: { handlePublicEvent(event: unknown): Promise<void> },
  controller: AbortController,
  logger: Logger,
): Promise<void> {
  const pending = new Set<Promise<void>>();
  let streamError: unknown;
  let hasStreamError = false;
  try {
    for await (const event of stream) {
      if (controller.signal.aborted) break;
      let task: Promise<void>;
      try {
        task = guard.handlePublicEvent(event);
      } catch {
        continue;
      }
      const tracked: Promise<void> = task.then(
        () => undefined,
        () => undefined,
      );
      pending.add(tracked);
      void tracked.finally(() => {
        pending.delete(tracked);
      });
    }
  } catch (cause) {
    if (!controller.signal.aborted) {
      streamError = cause;
      hasStreamError = true;
    }
  }
  await Promise.allSettled([...pending]);
  if (hasStreamError) {
    try {
      await logger.write({ type: "error", scope: "event-subscription", ...errorDetails(streamError) });
    } catch {
      // 日志失败不得再冒泡。
    }
  }
}

/** cleanup 时等待事件循环收尾；订阅实现若忽略 abort，最多等 1 秒后放弃等待。 */
async function waitEventLoop(loop: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 1000);
  });
  try {
    await Promise.race([loop.then(() => undefined, () => undefined), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function warnIfNotLast(ctx: PluginListContext, logger: Logger): Promise<void> {
  try {
    await inspectPluginOrder(ctx, logger);
  } catch {
    // 顺序检查是纯防御性提示：任何失败都不得影响插件加载或请求。
  }
}

export async function inspectPluginOrder(ctx: PluginListContext, logger: Logger): Promise<void> {
  let result: unknown;
  try {
    result = await ctx.plugin.list();
  } catch {
    // 防御式检查：调用失败或 shape 不符时静默跳过，不影响插件工作。
    return;
  }

  // 内建插件的相对位置不受用户配置控制，不参与顺序告警；缺少 source 的旧形状仍按普通插件处理。
  const data = pluginListData(result)?.filter((entry) => !isBuiltinPlugin(entry));
  if (!data || data.length === 0) return;

  let index = -1;
  for (let cursor = 0; cursor < data.length; cursor += 1) {
    const entry = data[cursor];
    if (entry && typeof entry === "object" && (entry as { id?: unknown }).id === PLUGIN_ID) {
      index = cursor;
    }
  }

  // 找不到自己（id 可能未暴露）时无法判断，跳过检查。
  if (index === -1 || index === data.length - 1) return;

  await logger.write({
    type: "warning",
    code: "plugin-order",
    pluginID: PLUGIN_ID,
    index,
    total: data.length,
    message:
      "本插件未排在 plugins 数组末尾，可能看不到其他插件对 system/messages 的最终修改；请把 opencode-cache-guard 放到末尾。",
  });
}

function isBuiltinPlugin(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const source = (entry as { source?: unknown }).source;
  return Boolean(source && typeof source === "object" && (source as { type?: unknown }).type === "builtin");
}

function pluginListData(result: unknown): unknown[] | undefined {
  if (!result || typeof result !== "object") return undefined;
  const data = (result as { data?: unknown }).data;
  return Array.isArray(data) ? data : undefined;
}

async function writeSetupError(logger: Logger, cause: unknown, scope = "setup"): Promise<void> {
  try {
    await logger.write({
      type: "error",
      scope,
      ...errorDetails(cause),
    });
  } catch {
    // 日志失败不得掩盖原始 setup 错误。
  }
}

async function disposeAll(registrations: readonly RegistrationLike[]): Promise<void> {
  await Promise.all(
    registrations.map(async (registration) => {
      try {
        await registration.dispose();
      } catch {
        // cleanup 尽力而为，单个失败不影响其余注册释放。
      }
    }),
  );
}
