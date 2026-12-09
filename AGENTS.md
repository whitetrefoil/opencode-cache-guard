# AGENTS.md

本文件面向机器与后续维护 agent，说明仓库结构、验证方式和不可偏离的约束。人类使用说明见 `README.md`。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | `Plugin.define`；注册 `context`/`compaction`/`generate`/`title` 四种 hook；`ctx.plugin.list()` 顺序检查；cleanup 释放全部注册 |
| `src/guard.ts` | 纯逻辑核心：system/message 规范化、哈希、追加性比对、`memory_context` 修复判定与执行 |
| `src/state.ts` | 每 session 状态与 LRU（默认 32） |
| `src/log.ts` | JSONL logger、目录创建、写入串行化、console 单行摘要 |
| `src/types.ts` | 与 opencode 事件结构兼容的本地结构类型 |
| `test/*.test.ts` | `bun test` 单元测试，标题用简体中文 |
| `test/helpers.ts` | 测试夹具：内存 logger、合成 system/message |

## 验证命令

```bash
bun install
bun test
bunx tsc --noEmit
```

- 提交前必须同时通过 `bun test` 与 `bunx tsc --noEmit`。
- 依赖版本固定：`@opencode/plugin@2.5.0`；devDependencies 使用近期稳定的 TypeScript 与 `@types/bun`。
- 提交信息使用简体中文；`bun.lock` 必须提交。

## 关键约束

- **标识符一律 ASCII 英文**（变量、函数、类型、字段、包名、模块名）；文档、注释、日志文本、测试标题使用简体中文。
- **初版无配置开关**：不读取 `ctx.options`，不新增环境变量或配置项；所有行为固定启用。
- **本插件必须排在 opencode `plugins` 数组末尾**：hook 按注册顺序执行，只有最后注册才能看到其他插件对 `system`/`messages` 的最终修改。顺序检查只是尽力提示，失败必须静默跳过。
- **hook 回调绝不能抛错**：`guard.handle` 全程 try/catch；内部错误写 `error` 事件后原样放行。logger 的 `write` 必须永不 reject，写入失败只 `console.error`。
- **system 判定要求逐 part 完全相等**：顺序、数量、`type`、`text`、`cache` 任一不同即违规；part 的 `metadata` 不参与指纹。
- **messages 判定只允许末尾追加**：长度不得缩短，公共前缀逐条哈希一致；消息元素级 `metadata` 不参与指纹。content 可为 string、单 part 或 part 数组，string 与单个 text part 必须等价。
- **mem part 识别为「整段即块」**：trim 后以 `<memory_context>` 开头、`</memory_context>` 结尾；不得用「包含两个标签」判定，避免指令文档引用的模板文本误判。
- **mem 修复只处理两种无歧义形态**：
  - A：`C === P 去掉 mem part` → 插回索引 `k`；
  - B：`C === P.slice(0, k)` → 追加到末尾；
  - 其他一律只记录，不修。mem 文本改变或索引移动只记 `memory-changed`，绝不覆盖新内容。
- **只补 `memory_context`**：尾段 part 丢失不修，留给 violation 记录与其他修复。
- **首条请求只建基线、不记日志**（包括不记 `fix-skipped`）。`no-baseline` 对每个 session 最多提示一次，避免刷屏。
- **状态只在内存**：不持久化，LRU 上限 32；重启后首条请求重建基线。
- **日志包含提示词摘录**：单条 `violation` 控制在约 8KB 内；system 摘录每侧 ≤200 字符，消息摘录首尾各 ≤120 字符。
- **范围控制**：插件只读写 `event.system`（mem 修复）、自身内存状态与日志目录；测试只使用系统临时目录。除日志目录与测试临时目录外，不修改仓库外文件。

## API 事实来源

实现时以**本仓库安装的 2.5.0 类型**为准：

- `node_modules/@opencode/plugin/dist/promise/plugin.d.ts`
  - `Plugin.define({ id, setup(ctx) })`；`ctx.session.hook(name, cb)` 返回 `{ dispose() }`；
  - `ctx.plugin.list()`。
- `node_modules/@opencode/plugin/dist/promise/session.d.ts`
  - `SessionContext` / `SessionCompaction` / `SessionGenerate` / `SessionTitle` 字段；
  - hook 名与事件字段：`sessionID`、`model`、`system`、`messages`、`options`、`agent`、`tools`；title 无 `agent`/`tools`。
- `node_modules/@opencode/ai/dist/schema/messages.d.ts`
  - `SystemPart = { type: "text"; text: string; cache?: CacheHint; metadata?: Record<string, unknown> }`；
  - `Message` 的 content 形态与 part 类型。
- 官方文档：<https://opencode.ai/docs/build/plugins/server>（hook 顺序与注册方式）。

被监控插件的已知行为（只读参考）：

- `opencode-mem@3.0.5`：
  - `dist/host/adapter.js` 约 155-179 行：只注册 `prompt` 与 `context` hook，并在 `context` 中 `event.system.push({ type: "text", text: injected })`；不注册 `compaction`/`generate`/`title`。
  - `dist/memory/context.js` 约 37-43 行：注入文本为 `<memory_context>\n${header}\n\n${parts.join("\n")}\n</memory_context>`。
- 失败案例：`/Users/zhangxiao/Downloads/compaction_debug_2.md`（只读）。结构为「核心指令 part + memory_context part + 尾段 part」；warm/compaction 请求只剩核心指令。
- compaction hook 执行时，summary prompt 尚未由 opencode 追加；因此本插件快照天然缺这条，属于已知局限。
- 实测（2026-12-09）：相邻 context 请求间 tool part 状态过渡会产生预期内 violation。曾出现 `multiple-memory-parts` 误报：根因是 AGENTS.md 引用的注入模板文本被「包含两个标签」的旧识别规则误判为 mem part，已改为「整段即块」（trim 后以开标签开头、闭标签结尾）并加回归测试。详见 README 局限。

## 日志 schema（摘要）

默认 `~/.local/share/opencode/cache-guard/events.jsonl`，一行一个 JSON，logger 自动补 `ts`。`kind`/`prevKind` 取触发 hook 名：`context` / `compaction` / `generate` / `title`。

- `violation`：`sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、`system`（含 `firstDiffIndex`/`charIndex`/摘录）、`messages`（含长度/`historyReplaced`/`historyShortened`）、`fixed`。
- `memory-changed`：`reason: "text" | "index"`、`prevIndex`、`currIndex`、长度与摘录。
- `fix`：`rule: "memory-context-restore"`、`kind`、`index`、`memTextLength`、`shape`。
- `fix-skipped`：`reason` ∈ `no-baseline` / `system-mismatch` / `multiple-memory-parts` / `ambiguous-baseline`。
- `warning`：`code: "plugin-order"`。
- `error`：`scope`、`message`、`stack`。

新增事件类型时同步更新 `README.md` 的事件表与本节。
