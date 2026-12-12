import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, defaultLogDir, LOG_FILE_NAME, summarize } from "../src/log";

const temporaryDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-cache-guard-"));
  temporaryDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("JSONL 日志", () => {
  test("事件按行追加落盘，并自动补 ts", async () => {
    const dir = await makeTempDir();
    const warnings: string[] = [];
    const logger = createLogger({ dir, warn: (message) => warnings.push(message) });

    await logger.write({ type: "violation", sessionID: "ses_1", kind: "context", systemChanged: true, fixed: false });
    await logger.write({ type: "fix", rule: "memory-context-restore", sessionID: "ses_1", kind: "generate", index: 1 });

    const raw = await readFile(join(dir, LOG_FILE_NAME), "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(first.type).toBe("violation");
    expect(first.sessionID).toBe("ses_1");
    expect(typeof first.ts).toBe("string");
    expect(Number.isNaN(Date.parse(String(first.ts)))).toBe(false);
    expect(second.type).toBe("fix");
    expect(second.index).toBe(1);

    // 每条事件同时输出单行摘要。
    expect(warnings).toHaveLength(2);
    expect(warnings.every((line) => !line.includes("\n"))).toBe(true);
    expect(warnings[0]).toContain("violation");
  });

  test("console 摘要会压掉换行并限长", () => {
    const summary = summarize({
      type: "error",
      message: `第一行\n第二行\t${"x".repeat(1000)}`,
    });
    expect(summary).not.toContain("\n");
    expect(summary.length).toBeLessThanOrEqual(501);
  });

  test("phase-diagnostic 摘要包含状态与计数", () => {
    const summary = summarize({
      type: "phase-diagnostic",
      sessionID: "ses_1",
      status: "history-mismatch",
      messageCount: 5,
      taggedPartCount: 0,
    });
    expect(summary).toContain("status=history-mismatch");
    expect(summary).toContain("messages=5");
    expect(summary).toContain("tags=0");
  });

  test("日志目录不可写时 write 仍 resolve，只报告 console.error", async () => {
    const root = await makeTempDir();
    const blocker = join(root, "blocker");
    await writeFile(blocker, "not a directory", "utf8");

    const errors: unknown[] = [];
    const logger = createLogger({
      dir: join(blocker, "nested"),
      warn: () => undefined,
      error: (_message, cause) => errors.push(cause),
    });

    await expect(logger.write({ type: "error", message: "测试写入失败" })).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  test("默认目录位于 opencode 数据目录下", () => {
    expect(defaultLogDir()).toEndWith(join(".local", "share", "opencode", "cache-guard"));
  });
});

test("轮转保留三份备份，多个实例并发追加不丢行并收紧旧权限", async () => {
  const dir = await makeTempDir();
  const file = join(dir, LOG_FILE_NAME);
  await chmod(dir, 0o755);
  await writeFile(file, "旧日志");
  await chmod(file, 0o644);
  await truncate(file, 10 * 1024 * 1024 - 80);
  for (let i = 1; i <= 3; i++) await writeFile(file + "." + i, String(i));
  await chmod(file + ".1", 0o644);
  const loggers = [0, 1].map(() => createLogger({ dir, warn: () => {} }));
  await Promise.all(loggers.map((logger, i) => logger.write({ type: "fix", i, text: "记".repeat(20) })));
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(file + ".1")).mode & 0o777).toBe(0o600);
  expect((await stat(file + ".2")).mode & 0o777).toBe(0o600);
  expect(await readFile(file + ".2", "utf8")).toBe("1");
  expect(await readFile(file + ".3", "utf8")).toBe("2");
  expect(await Bun.file(file + ".4").exists()).toBe(false);
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  expect(lines.map((line) => JSON.parse(line).i)).toEqual([0, 1]);
});

test("错误正文限长且不进入控制台，时钟抛错后仍能继续写入", async () => {
  const dir = await makeTempDir();
  const warnings: string[] = [];
  let first = true;
  const logger = createLogger({
    dir, warn: (line) => warnings.push(line), error: () => {},
    now() {
      if (first) { first = false; throw new Error("时钟异常"); }
      return new Date();
    },
  });
  await expect(logger.write({ type: "error" })).resolves.toBeUndefined();
  await logger.write({ type: "error", message: "敏感".repeat(800), stack: "栈".repeat(5000) });
  const record = JSON.parse(await readFile(join(dir, LOG_FILE_NAME), "utf8"));
  expect(record.message.length).toBe(1000);
  expect(record.stack.length).toBe(4000);
  expect(warnings.join("")).not.toContain("敏感");
});
