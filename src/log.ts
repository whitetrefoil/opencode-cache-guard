import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "./types";

export interface Logger {
  /** 写入一条 JSONL 事件。实现必须自行吞掉写入错误，永不 reject。 */
  write(event: LogEvent): Promise<void>;
}

export interface LoggerOptions {
  /** 日志目录；默认 `~/.local/share/opencode/cache-guard`。 */
  readonly dir?: string;
  /** 测试可注入时钟。 */
  readonly now?: () => Date;
  /** 测试可注入控制台输出。 */
  readonly warn?: (message: string) => void;
  readonly error?: (message: string, error?: unknown) => void;
}

export const LOG_FILE_NAME = "events.jsonl";

export function defaultLogDir(): string {
  return join(homedir(), ".local", "share", "opencode", "cache-guard");
}

/**
 * 创建 JSONL 追加写入 logger。
 *
 * 关键约束：
 * - 写入失败只报告到 console.error，绝不影响请求；
 * - 每条事件同时用 console.warn 输出一行摘要，摘要会进入 opencode 服务日志；
 * - 写入串行排队，避免同一进程内多请求并发时行级交错。
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const dir = options.dir ?? defaultLogDir();
  const file = join(dir, LOG_FILE_NAME);
  const now = options.now ?? (() => new Date());
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const error = options.error ?? ((message: string, cause?: unknown) => console.error(message, cause));

  // 目录初始化成功一次即可；失败时清掉缓存，让后续写入可以重试。
  let dirReady: Promise<void> | undefined;
  const ensureDir = (): Promise<void> => {
    if (!dirReady) {
      dirReady = mkdir(dir, { recursive: true }).then(
        () => undefined,
        (cause: unknown) => {
          dirReady = undefined;
          throw cause;
        },
      );
    }
    return dirReady;
  };

  // 用一条 promise 链串行化追加写；即使上一次失败，下一次仍继续尝试。
  let queue: Promise<void> = Promise.resolve();

  const appendOne = async (line: string): Promise<void> => {
    await ensureDir();
    await appendFile(file, line, "utf8");
  };

  const write = (event: LogEvent): Promise<void> => {
    const record: LogEvent = { ts: now().toISOString(), ...event };
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch (cause) {
      // 事件里混入 BigInt/循环引用等不可序列化内容时也不能抛给请求方。
      try {
        error("[opencode-cache-guard] 日志事件序列化失败", cause);
      } catch {
        // console 本身异常时同样忽略。
      }
      return Promise.resolve();
    }

    try {
      warn(summarize(record));
    } catch {
      // 控制台摘要失败不影响落盘。
    }

    const task = queue.then(
      () => appendOne(line),
      () => appendOne(line),
    );
    queue = task.catch(() => undefined);
    return task.catch((cause: unknown) => {
      try {
        error(`[opencode-cache-guard] 日志写入失败：${file}`, cause);
      } catch {
        // 最后一道保险：任何日志问题都不得冒泡到请求。
      }
    });
  };

  return { write };
}

/** 生成单行 console 摘要，压掉换行并限制长度。 */
export function summarize(record: LogEvent): string {
  const parts: unknown[] = ["[opencode-cache-guard]", record.type];
  if (record.sessionID !== undefined) parts.push(`session=${String(record.sessionID)}`);
  if (record.kind !== undefined) parts.push(`kind=${String(record.kind)}`);
  if (record.prevKind !== undefined) parts.push(`prev=${String(record.prevKind)}`);

  switch (record.type) {
    case "violation": {
      parts.push(`systemChanged=${record.systemChanged === true}`);
      const messages = record.messages;
      if (messages && typeof messages === "object" && (messages as { changed?: unknown }).changed === true) {
        parts.push("messagesChanged=true");
      }
      parts.push(`fixed=${record.fixed === true}`);
      break;
    }
    case "fix":
      parts.push(`rule=${String(record.rule)} index=${String(record.index)}`);
      break;
    case "memory-changed":
      parts.push(`reason=${String(record.reason)}`);
      break;
    case "fix-skipped":
      parts.push(`rule=${String(record.rule)} reason=${String(record.reason)}`);
      break;
    case "phase-diagnostic":
      parts.push(
        `status=${String(record.status)} messages=${String(record.messageCount)} tags=${String(record.taggedPartCount)}`,
      );
      break;
    case "warning":
      parts.push(`code=${String(record.code)} ${truncate(String(record.message ?? ""), 200)}`);
      break;
    case "error":
      parts.push(truncate(String(record.message ?? ""), 200));
      break;
  }

  return truncate(parts.map((part) => String(part)).join(" ").replace(/\s+/g, " "), 500);
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
