import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "./types";

export interface Logger {
  /** 写入一条 JSONL 事件。实现必须自行吞掉写入错误，永不 reject。 */
  write(event: LogEvent): Promise<void>;
}

export interface LoggerOptions {
  /** 插件专用目录，初始化时收紧权限。默认 `~/.local/share/opencode/cache-guard`。 */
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

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const BACKUP_COUNT = 3;
const ERROR_MESSAGE_LIMIT = 1000;
const ERROR_STACK_LIMIT = 4000;
const pendingWrites = new Map<string, Promise<void>>();

async function prepareDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error("日志路径必须是独立目录");
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  for (let index = 1; index <= BACKUP_COUNT; index++) {
    const backup = join(dir, LOG_FILE_NAME + "." + index);
    const prior = await lstat(backup).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "ENOENT") throw cause;
    });
    if (!prior) continue;
    if (!prior.isFile()) throw new Error("日志备份必须是普通文件");
    if ((prior.mode & 0o777) !== 0o600) await chmod(backup, 0o600);
  }
}

async function rotate(file: string): Promise<void> {
  for (let index = BACKUP_COUNT; index > 0; index--) {
    const source = index === 1 ? file : file + "." + (index - 1);
    try {
      await rename(source, file + "." + index);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }
}

async function appendLine(file: string, line: string): Promise<void> {
  const bytes = Buffer.byteLength(line);
  if (bytes > MAX_FILE_BYTES) throw new Error("单条日志超过文件大小上限");
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const handle = await open(file, flags, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("日志路径必须是普通文件");
    if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    if (info.size + bytes <= MAX_FILE_BYTES) {
      await handle.writeFile(line);
      return;
    }
  } finally {
    await handle.close();
  }
  await rotate(file);
  const next = await open(file, flags, 0o600);
  try {
    await next.writeFile(line);
  } finally {
    await next.close();
  }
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

  let ready = false;
  const appendOne = async (line: string): Promise<void> => {
    if (!ready) {
      await prepareDirectory(dir);
      ready = true;
    }
    await appendLine(file, line);
  };

  const write = (event: LogEvent): Promise<void> => {
    let record: LogEvent;
    let line: string;
    try {
      record = { ts: now().toISOString(), ...event };
      if (record.type === "error") {
        if (typeof record.message === "string") record.message = record.message.slice(0, ERROR_MESSAGE_LIMIT);
        if (typeof record.stack === "string") record.stack = record.stack.slice(0, ERROR_STACK_LIMIT);
      }
      line = JSON.stringify(record) + "\n";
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

    // 同一进程内多个插件实例也可能共用文件，轮转和追加必须串行。
    const previous = pendingWrites.get(file) ?? Promise.resolve();
    const task = previous.then(() => appendOne(line)).catch((cause: unknown) => {
      ready = false;
      try {
        error(`[opencode-cache-guard] 日志写入失败：${file}`, cause);
      } catch {
        // 最后一道保险：任何日志问题都不得冒泡到请求。
      }
    });
    pendingWrites.set(file, task);
    return task.finally(() => {
      if (pendingWrites.get(file) === task) pendingWrites.delete(file);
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
    case "chain-edge":
    case "transition":
      parts.push(
        `seq=${String(record.requestSeq)} prevBytes=${String(record.prevTotalBytes)} commonBytes=${String(record.commonPrefixBytes)}`,
      );
      break;
    case "model-switch":
      parts.push(`seq=${String(record.requestSeq)}`);
      break;
    case "usage":
      parts.push(
        `source=${String(record.source)} tokensState=${String(record.tokensState)} seq=${String(record.requestSeq)}`,
      );
      break;
    case "warning":
      parts.push(`code=${String(record.code)} ${truncate(String(record.message ?? ""), 200)}`);
      break;
    case "error":
      parts.push(`scope=${String(record.scope ?? "unknown")}`);
      break;
  }

  return truncate(parts.map((part) => String(part)).join(" ").replace(/\s+/g, " "), 500);
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 异常本身可能带抛错的访问器或无法转换为字符串。 */
export function errorDetails(cause: unknown): { message: string; stack?: string } {
  let message = "无法读取异常信息";
  try {
    message = String(cause instanceof Error ? cause.message : cause).slice(0, ERROR_MESSAGE_LIMIT);
  } catch {
    // 保留默认提示。
  }
  try {
    const stack = cause instanceof Error ? cause.stack : undefined;
    if (typeof stack === "string") return { message, stack: stack.slice(0, ERROR_STACK_LIMIT) };
  } catch {
    // 无法读取堆栈仍保留错误信息。
  }
  return { message };
}
