import { describe, expect, test } from "bun:test";
import plugin from "../src/index";

describe("插件接线", () => {
  test("注册四种 hook，并在 cleanup 时释放全部注册", async () => {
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
          // 本插件排在最后，顺序检查不会写日志。
          return { data: [{ id: "opencode-mem" }, { id: "opencode-cache-guard" }] };
        },
      },
    };

    const setup = plugin.setup as unknown as (context: unknown) => Promise<() => Promise<void>>;
    const cleanup = await setup(ctx);

    expect(registered).toEqual(["context", "compaction", "generate", "title"]);
    expect(typeof cleanup).toBe("function");

    await cleanup();
    expect(disposed).toBe(4);
  });
});
