import { Plugin } from "@opencode/plugin";
import { createGuard } from "./guard";
import { createLogger, type Logger } from "./log";
import { StateStore } from "./state";

export const PLUGIN_ID = "opencode-cache-guard";

const HOOK_KINDS = ["context", "compaction", "generate", "title"] as const;

interface RegistrationLike {
  dispose(): Promise<void>;
}

interface PluginListContext {
  readonly plugin: {
    list(): Promise<unknown>;
  };
}

/**
 * opencode-cache-guard：放在 plugins 数组末尾的只读观察者 + 单条内置修复。
 *
 * - 注册 context/compaction/generate/title 四种 hook，所有请求共用一套状态；
 * - 通过 ctx.plugin.list() 尽力检查自己是否位于末尾，不满足时写 warning 事件；
 * - setup 返回 cleanup，卸载时释放全部 hook 注册。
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
        // 同一回调注册到四种 hook；kind 决定日志里的 prevKind 与当前请求类型。
        const registration = await ctx.session.hook(kind, (event) => guard.handle(event, kind));
        registrations.push(registration);
      }
    } catch (cause) {
      // 部分注册失败时先释放已注册的 hook，避免留下半套监听。
      await disposeAll(registrations);
      await writeSetupError(logger, cause);
      throw cause;
    }

    await warnIfNotLast(ctx, logger);

    return async () => {
      await disposeAll(registrations);
    };
  },
});

async function warnIfNotLast(ctx: PluginListContext, logger: Logger): Promise<void> {
  try {
    await inspectPluginOrder(ctx, logger);
  } catch {
    // 顺序检查是纯防御性提示：任何失败都不得影响插件加载或请求。
  }
}

async function inspectPluginOrder(ctx: PluginListContext, logger: Logger): Promise<void> {
  let result: unknown;
  try {
    result = await ctx.plugin.list();
  } catch {
    // 防御式检查：调用失败或 shape 不符时静默跳过，不影响插件工作。
    return;
  }

  const data = pluginListData(result);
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

function pluginListData(result: unknown): unknown[] | undefined {
  if (!result || typeof result !== "object") return undefined;
  const data = (result as { data?: unknown }).data;
  return Array.isArray(data) ? data : undefined;
}

async function writeSetupError(logger: Logger, cause: unknown): Promise<void> {
  try {
    await logger.write({
      type: "error",
      scope: "setup",
      message: errorMessage(cause),
      stack: errorStack(cause),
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

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function errorStack(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || !cause.stack) return undefined;
  return cause.stack.length <= 4000 ? cause.stack : cause.stack.slice(0, 4000);
}
