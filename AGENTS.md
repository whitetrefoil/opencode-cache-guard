# AGENTS.md

本文件面向机器与后续维护 agent，说明仓库结构、验证方式和不可偏离的约束。人类使用说明见 `README.md`。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | `Plugin.define`；注册 `context`/`compaction`/`generate`/`title` 四种 hook；`ctx.plugin.list()` 顺序检查；cleanup 释放全部注册 |
| `dist/index.js` | `bun run build` 生成的运行时入口（`package.json` 的 `exports["."]` 指向它），已 gitignore、不提交；`@opencode/plugin` 保持 external、由宿主在运行时解析；改 `src/` 后必须重新 build 才更新它（见「验证命令」） |
| `src/guard.ts` | 纯逻辑核心：system/message 规范化、哈希、追加性比对、`memory_context` 修复判定与执行、phase 逻辑接线 |
| `src/phase.ts` | phase reminder donor、逐消息/逐 part 精确前缀比对、compaction 恢复计划、generate 只读诊断 |
| `src/hash.ts` | sha256、稳定序列化、safeString 等共享工具 |
| `src/state.ts` | 每 session 状态与 LRU（默认 32），含独立的 `phaseDonor` 与 generate 诊断去重状态 |
| `src/log.ts` | JSONL logger、目录创建、写入串行化、console 单行摘要 |
| `src/types.ts` | 与 opencode 事件结构兼容的本地结构类型 |
| `test/*.test.ts` | `bun test` 单元测试，标题用简体中文 |
| `test/helpers.ts` | 测试夹具：内存 logger、合成 system/message |

## 验证命令

```bash
bun install
bun test
bunx tsc --noEmit
# 仅在明确要更新运行时版本 / 安装时才执行（会更新当前 OpenCode 实际加载的 dist）：
bun run build
```

- 提交前必须同时通过 `bun test` 与 `bunx tsc --noEmit`。
- **开发过程中不能用 `bun run build` 做验证**：根 `package.json` 的 `exports` 指向 `dist/index.js`，而本机全局配置按本地路径直接加载本仓库，build 会立即替换当前 OpenCode 运行实例加载的 `dist`（重启/重载后即生效），属于有副作用的运行时变更，不是无副作用的验证手段。日常开发/回归只跑 `bun test` 与 `bunx tsc --noEmit`；只有明确要更新运行版本时才执行 `bun run build`。`dist/` 已 gitignore、不提交。
- phase reminder 单测只验证消息形状、匹配/跳过与快照隔离，**不证明 provider 缓存命中**；实际收益需以 `cache_read`/`cache_write` 与 checkpoint 观测。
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
- **mem 参照与出站隔离**：只用上游恰含一个记忆块的 system 深拷贝更新参照，复制失败则清空。自动修复单独复制记忆块，在快照和比对后一次性替换 `event.system`，只更新 `last`。所有请求同步提交状态后再等待日志。
- **只补 `memory_context`**：尾段 part 丢失不修，留给 violation 记录与其他修复。
- **phase 逻辑独立于 mem/通用快照**：donor 只从 `context` 建立；`compaction` 必须满足「donor 去掉 reminder part 后，逐消息、逐 part 精确等于当前公共前缀」才恢复；允许末尾追加任意新消息（当前不限制 suffix 的角色/类型）。
- **每次 `context` 都在最早同步阶段重新判定 donor**：先清空旧 donor，只有成功确认新的合法唯一 donor 后才设置新值；`absent`、`ambiguous`、宿主形状异常、参与 phase 指纹的字段含无法精确编码的值等一律保持失效。该同步段位于任何 phase 检查抛错点和任何 await 之前，后续异常/并发交错不得留下旧 donor。`compaction`/`generate`/`title` 不建立、更新或清空 donor。
- **phase part 识别严格**：`type === "text"`、`synthetic === true`、`metadata["oh-my-opencode-slim.phaseReminder"] === true`；宿主消息必须是 user、content 为 part 数组，且至少有一个非 reminder part，否则不建立 donor。
- **phase 专用指纹包含消息 ID/native/providerMetadata**：在 role 与逐 part 内容之外，还精确包含稳定消息 ID、消息级 `native` 与 `providerMetadata`，同文换 ID 或 native 变化必须拒绝。该指纹不得影响通用 `violation`/mem 哈希。
- **phase 读取必须走严格描述符**：消息容器允许 SDK 类实例（如普通文本 `UserMessage`），不要求原型为 `Object.prototype`/`null`；字段与出站重建只使用自有可枚举数据属性，重建时保留原消息原型，并用 `Object.defineProperty` 复制键（含 `__proto__` 等自有数据键），不得通过 `{}` + 赋值触发继承 setter。part tag、metadata tag、content 数组及其索引仍严格读取；顶层 getter、访问器、空洞、稀疏数组、额外数组属性等一律视为无法精确检查并保守跳过。compaction 的扫描、前缀比对与出站构造必须复用同一份稳定快照，不得重新读取 `event.messages`；快照无法复制宿主字段（访问器、symbol 等）时跳过恢复，参与指纹的嵌套值仍严格拒绝访问器和特殊对象。
- **phase 指纹使用独立严格编码**：Date、Map、Set、函数、symbol、循环引用，以及 ArrayBuffer/SharedArrayBuffer/TypedArray/DataView 等特殊对象/二进制媒体统一返回不支持并保守跳过；不得像共享 `stableStringify` 那样把不同非普通对象退化成 `{}` 或 `String()`。二进制媒体不做 base64/逐字节编码。共享 `hash.ts` 语义保持不变。
- **phase 恢复只做两件事**：按原 text/metadata/synthetic/索引插回原消息；在全部既有消息后追加一条固定独立 user 提示。已有 reminder、无 donor、其他 part 改变、重排/截断、文本/索引/元数据变化或任何歧义一律跳过，绝不覆盖或重复注入。
- **phase 出站替换必须原子**：基于判定阶段同一份稳定快照在本地构造完整的下一 `messages` 数组（替换 host + 追加 hint），最后一次性赋给 `event.messages`；guard 只负责这一次赋值，绝不重新读取 `event.messages`。任何快照或赋值失败都不得留下半修改。`MessageLike.content` 保持 readonly，`GuardEventLike` 仅允许替换 `messages` 和 `system` 两个出站数组。
- **phase 出站修改必须在 `session.last`/快照与 `lastWithMemory` 更新之后**：恢复的 reminder 与临时提示不得进入 `RequestSnapshot`、普通 `last` 或 `phaseDonor`。
- **已知 ephemeral cache 窄例外**：omo-slim 3.0.9 context 路径可能给最后一个非 volatile 消息的末 part 添加 `cache: { type: "ephemeral" }`；compaction bridge strip tagged part（含 reminder）、不补该标记。只有整份 donor 的 content 都符合 omo-slim 标记前要求的 part 数组形态时才允许该例外；混合字符串 content 不得因末消息带 marker 而容忍。donor 记录原始 part 索引，strip reminder 后的比较索引单独计算：仅当 marker 与 reminder 同宿主且位于其后时减一；marker 在 reminder 自身上时不建立对应位置。仅允许 donor 记录的该精确位置在 compaction 对应位置保持同一标记或完全没有 cache；其他 cache 类型、其他位置、其他 part/metadata/content 变化仍 `history-mismatch`。不得全局忽略 cache，也不得为既有消息额外补写 cache hint；恢复的 reminder part 仍按 donor 深拷贝原样插回。
- **generate 的 phase 诊断只读**：phase 逻辑不得修改 event；仅在状态变化时写 `phase-diagnostic`，状态覆盖 `no-donor` / `reminder-present` / `reminder-missing-with-matching-prefix` / `history-mismatch`，只记计数类指标，不记提示词正文。该限制不改变既有 mem 修复：同一次 `generate` 仍可能修改 `system`。
- **phase 提示消息形状**：追加的临时提示为 `{ role: "user", content: [{ type: "text", text }] }`，与安装的 `@opencode/ai` UserMessage/content 形状一致；不附加额外 metadata，也不把提示文本并入既有消息。
- **首条请求只建基线、不记日志**（包括不记 `fix-skipped` 与 `phase-diagnostic`）。`no-baseline` 对每个 session 最多提示一次，避免刷屏。
- **状态只在内存**：不持久化，LRU 上限 32；重启后首条请求重建基线。
- **日志轮转与权限**：当前文件上限 10 MiB，保留 3 份备份。POSIX 专用目录权限 0700，文件 0600。异常正文和堆栈分别限制 1000 和 4000 字符，控制台摘要省略异常正文。
- **日志包含提示词摘录**：单条 `violation` 控制在约 8KB 内；system 摘录每侧 ≤200 字符，消息摘录首尾各 ≤120 字符。
- **`violation` 逐 part 字节只存内存快照**：逐 part `{hash, bytes}` 放在 `RequestSnapshot.messageParts`（与 `messages` 下标平行）及 `SystemPartSnapshot.bytes` 中，只用于计算顶层 `prevTotalBytes`/`commonPrefixBytes`；禁止把逐 part 数组或 `bytes` 加进 `MessageSnapshot`/`messages.prev`/`messages.curr` 或 system 诊断对象，否则会把整串数组序列化进 JSONL 并突破单条约 8KB 约束。既有子对象键集合必须保持不变。
- **范围控制**：插件只读写 `event.system`（mem 修复）与出站 `event.messages`（phase 恢复/提示）、自身内存状态与日志目录；测试只使用系统临时目录。除日志目录与测试临时目录外，不修改仓库外文件。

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
- `oh-my-opencode-slim@3.0.9`：
  - `dist/server/index.js` 约 524-552 行的 phase reminder hook 向首个 orchestrator 用户消息追加 `{ type: "text", synthetic: true, text, metadata: { "oh-my-opencode-slim.phaseReminder": true } }`。
  - `dist/server/index.js` 约 5880-5886 行：context 路径在发现 phase/council/backgroundJobBoard tagged part 后，对最后一个非 volatile、content 非空消息的末 part，若 `cache === undefined` 则设置 `cache: { type: "ephemeral" }`。该标记是 request-scoped；本插件的 phase 窄例外只针对这一精确形状。
  - `dist/server/index.js` 约 5960-5984 行的 v2 compaction bridge 只遍历 `event.messages` 的 `content` 过滤 tagged part（phase reminder、council inject、goal pointer）；若消息只剩空 parts 会删除整条消息。它不会补写上面的 ephemeral cache 标记。
  - `generate`（warming）路径不注入、也不 strip phase reminder；本轮 phase 逻辑只做只读诊断，不修改 messages，但既有 mem 修复仍可能修改 system。
- 失败案例：`/Users/zhangxiao/Downloads/compaction_debug_2.md`（只读）。结构为「核心指令 part + memory_context part + 尾段 part」；warm/compaction 请求只剩核心指令。
- compaction hook 执行时，summary prompt 尚未由 opencode 追加；因此本插件快照天然缺这条，属于已知局限。OpenCode v2.5.1 中 compaction hook 对 `messages` 的修改只影响 outgoing summary call，不写回持久历史；phase 的恢复与临时提示正是利用这一点做隔离。
- 实测（2026-12-09）：相邻 context 请求间 tool part 状态过渡会产生预期内 violation。曾出现 `multiple-memory-parts` 误报：根因是 AGENTS.md 引用的注入模板文本被「包含两个标签」的旧识别规则误判为 mem part，已改为「整段即块」（trim 后以开标签开头、闭标签结尾）并加回归测试。详见 README 局限。

## 日志 schema（摘要）

默认 `~/.local/share/opencode/cache-guard/events.jsonl`，一行一个 JSON，logger 自动补 `ts`。`kind`/`prevKind` 取触发 hook 名：`context` / `compaction` / `generate` / `title`。

- `violation`：`sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、`prevTotalBytes`、`commonPrefixBytes`（顶层新增的两个整数，单位 UTF-8 字节；仅 `violation` 带，其他事件不带）、`system`（含 `firstDiffIndex`/`charIndex`/摘录）、`messages`（含长度/`historyReplaced`/`historyShortened`）、`fixed`。字节口径：只统计 system + messages（不含 tools）的内容 part 字节（文本 part 为文本字节数，非文本 part 为其稳定序列化字节数），不含 role/JSON 外壳/分隔符等框架字节；`prevTotalBytes` 为上一轮（mem 修复后）快照总字节数，`commonPrefixBytes` 为按「system 在前、messages 在后」拼接流计算的公共前缀字节数（`0 <= commonPrefixBytes <= prevTotalBytes`）。system 精确到首个分歧 part 内的码点边界（避免落入 UTF-16 代理对中间），messages 只精确到 part 边界；该指标以原请求为基准，尾部纯截断时差值是被截掉的尾部字节数，当前更短的请求本身仍可能全量命中缓存。下游近似缓存破坏率 = `(prevTotalBytes - commonPrefixBytes) / prevTotalBytes`（`prevTotalBytes` 为 0 时自行处理除零）。
- `memory-changed`：`reason: "text" | "index"`、`prevIndex`、`currIndex`、长度与摘录。
- `fix`：
  - mem 规则：`rule: "memory-context-restore"`、`kind`、`index`、`memTextLength`、`shape`；
  - phase 规则：`rule: "phase-reminder-restore"`、`kind: "compaction"`、`index`（消息索引）、`partIndex`、`messageCount`、`reminderTextLength`、`hintAppended`。
- `fix-skipped`：
  - mem 规则 reason：`no-baseline` / `system-mismatch` / `multiple-memory-parts` / `ambiguous-baseline`；
  - phase 规则 reason：`no-donor` / `reminder-present` / `history-mismatch`；附 `messageCount`、`taggedPartCount`、donor 索引与 `commonMessageCount`/`truncated` 等计数指标；`history-mismatch` 另含首异诊断 `firstMismatchMessageIndex`、`firstMismatchPartIndex`（消息级字段、截断或整体无效时为 `null`）、`firstMismatchReason`（`role`/`id`/`native`/`providerMetadata`/`content-shape`/`part-count`/`part-type`/`part-text`/`part-metadata`/`part-synthetic`/`part-cache`/`part-native`/`part-other`/`unsupported-value`/`truncated`/`host-shape`/`invalid-shape`/`commit-failed`/`unknown`），只记索引与原因类别，不含提示词正文。
- `phase-diagnostic`：`kind: "generate"`、`status` ∈ `no-donor` / `reminder-present` / `reminder-missing-with-matching-prefix` / `history-mismatch`，以及 `messageCount`、`taggedPartCount`、`donorMessageCount`、`donorMessageIndex`、`donorPartIndex`、`commonMessageCount`、`truncated`；相同状态不重复写。
- `warning`：`code: "plugin-order"`。
- `error`：`scope`、`message`、`stack`。

新增事件类型时同步更新 `README.md` 的事件表与本节。
