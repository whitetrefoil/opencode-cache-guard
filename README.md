# opencode-cache-guard

面向 **opencode v2 插件系统**的提示词前缀缓存守卫。它监控同一 session 的相邻请求是否只在上一轮提示词末尾追加内容，并把非追加变化写入 JSONL 日志；同时内置 `opencode-mem` 的 `memory_context` 丢失修复，以及 `oh-my-opencode-slim` phase-reminder 的试验性 compaction 恢复。

初版固定启用全部行为，**没有配置开关**。

## 功能

- 注册 `context`、`compaction`、`generate`、`title` 四种 session hook，覆盖主请求与辅助请求。
- 每个 session 保存上一轮请求快照：
  - `system` 要求**逐 part 完全相等**（顺序、数量、文本、cache 提示均一致，`metadata` 不参与）；
  - `messages` 要求长度不缩短，且公共前缀逐条指纹一致；
  - 任一条件不满足就写 `violation` 事件，并附首个分歧位置、长度和截断摘录。
- 内置修复 `memory-context-restore`：
  - `opencode-mem` 只在 `context` hook 注入 `<memory_context>`，`generate`、`compaction` 等请求会丢失该 part；
  - 仅当丢失形态可无歧义还原时，按上游参照的位置插回 `memory_context` 的独立副本；
  - 文本被改变、位置移动、其余 system 也变化等情况只记录，不修复。
- 试验性修复 `phase-reminder-restore`（面向 `oh-my-opencode-slim`）：
  - 只从正常 `context` 请求记录唯一的 synthetic phase reminder donor；任何不再是新合法唯一 donor 的 `context`（无 reminder、多个 reminder、宿主形状异常、含无法精确编码的值等）都会清空旧 donor；
  - `compaction` 请求中，仅当 donor 去掉该 part 后与当前公共前缀逐消息、逐 part 精确一致时，才按原索引插回；唯一窄例外是 omo-slim 已知的 request-scoped `ephemeral` cache 标记；
  - 成功后追加一条固定用户提示，说明该块只对本次 compaction 生效；`generate` 的 phase 诊断只读，不修改 `messages`（同一次请求的既有 `memory_context` 修复仍可能修改 `system`）。
- 每 session 状态使用 LRU，最多保留 32 个 session；不落盘。

## 安装与注册

1. 在本仓库安装依赖并构建运行时入口（插件运行所需依赖固定为 `@opencode/plugin@2.5.0`；根 `package.json` 的 `exports` 指向构建产物 `dist/index.js`，不 build 则插件无入口可加载）：

   ```bash
   cd /path/to/opencode-cache-guard
   bun install
   bun run build
   ```

2. 编辑全局配置 `~/.config/opencode/opencode.json`，把本仓库的**绝对路径**放到 `plugins` 数组的**末尾**：

   ```json
   {
     "plugins": [
       "opencode-mem",
       "/absolute/path/to/opencode-cache-guard"
     ]
   }
   ```

   - 必须使用绝对路径；可在仓库内执行 `pwd` 获取。
   - **必须排在所有插件末尾**：hook 按插件注册顺序执行，只有排在最后才能看到其他插件（尤其 `opencode-mem`）对 `system`/`messages` 的最终修改。
   - 配置热生效，无需重启 opencode。插件 setup 时会尽力通过 `ctx.plugin.list()` 检查顺序，发现不在末尾会写一条 `warning` 事件。

3. 无需其他注册步骤。插件导出的是 opencode v2 的 `Plugin.define` 模块。

## 日志

默认写入：

```text
~/.local/share/opencode/cache-guard/events.jsonl
```

- 每行一个 JSON 事件。插件自动创建专用目录，在 POSIX 系统上将目录权限收紧到 `0700`、日志和备份权限收紧到 `0600`。
- 追加下一条记录将超过 10 MiB 时先轮转，保留最近 3 份备份（`events.jsonl.1` 最新）。首次轮转前已超限的旧日志会整份转为备份。单条超限时跳过并报告错误。
- 同一进程内共享写入队列，多个独立进程同时轮转同一文件时仍可能丢失日志。
- 每条事件同时通过 `console.warn` 输出一行摘要，可在 opencode 服务日志中直接看到。错误摘要省略异常正文，JSONL 内的异常信息最多 1000 字符，堆栈最多 4000 字符。
- 日志写入失败只输出 `console.error`，不会让请求失败，也不会中断插件。
- `violation` 单条事件控制在约 8KB 内：system 分歧点前后各最多 200 字符，消息摘录首尾各最多 120 字符；消息正文只存哈希与轻量摘录，不存全文。
- **日志会包含提示词片段的摘录，按敏感数据处理。**

### 事件类型

| `type` | 触发场景 | 关键字段 |
| --- | --- | --- |
| `violation` | 相邻请求的 system 不完全相同，或 messages 不是纯末尾追加 | `sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、`prevTotalBytes`、`commonPrefixBytes`、`system`、`messages`、`fixed` |
| `memory-changed` | 当前请求恰有一个 `memory_context`，但文本改变或索引移动 | `reason: "text" \| "index"`、`prevIndex`、`currIndex`、长度与摘录 |
| `fix` | 命中可安全恢复的 `memory_context` 或 phase reminder 丢失形态并已恢复 | `rule`、`kind`、`index`（phase 规则为消息索引）；mem 规则另有 `memTextLength`、`shape`，phase 规则另有 `partIndex`、`messageCount`、`reminderTextLength`、`hintAppended` |
| `fix-skipped` | 检测到 mem/phase 丢失或异常，但不能安全修复 | `rule`、`reason`；mem 规则 reason：`no-baseline`、`system-mismatch`、`multiple-memory-parts`、`ambiguous-baseline`；phase 规则 reason：`no-donor`、`reminder-present`、`history-mismatch`；phase 的 `history-mismatch` 另含 `firstMismatchMessageIndex`、`firstMismatchPartIndex`（消息级字段、截断或整体无效时为 `null`）、`firstMismatchReason`（`role`/`id`/`native`/`providerMetadata`/`content-shape`/`part-count`/`part-type`/`part-text`/`part-metadata`/`part-synthetic`/`part-cache`/`part-native`/`part-other`/`unsupported-value`/`truncated`/`host-shape`/`invalid-shape`/`commit-failed`/`unknown`），只记索引与原因类别，不含提示词正文 |
| `phase-diagnostic` | `generate` 请求的 phase 只读诊断（仅状态变化时写一次） | `status`：`no-donor`、`reminder-present`、`reminder-missing-with-matching-prefix`、`history-mismatch`；`messageCount`、`taggedPartCount`、`donorMessageCount`、`donorMessageIndex`、`donorPartIndex`、`commonMessageCount`、`truncated` |
| `warning` | 插件顺序等环境警告 | `code: "plugin-order"`、`index`、`total` |
| `error` | hook 或 setup 内部错误（已捕获，请求继续放行） | `scope`、`message`、`stack` |

`violation.system` 包含 `prevLen`、`currLen`、`firstDiffIndex`、`charIndex`、`typeChanged`、`cacheChanged`，以及分歧 part 的 `before`/`after` 摘录。`violation.messages` 包含 `prevLen`、`currLen`、`firstDiffIndex`、`historyReplaced`、`historyShortened`，以及首个分歧消息的 `role`、`textLength`、`head`/`tail`。

`violation` 顶层另有两个整数（单位：UTF-8 字节；只有 `violation` 带，其他事件不带）：

- `prevTotalBytes`：上一轮请求（mem 修复后的快照）system + messages 全部内容 part 的总字节数，满足 `0 <= commonPrefixBytes <= prevTotalBytes`；
- `commonPrefixBytes`：按「system 在前、messages 在后」的拼接内容流口径，上一轮与本轮从开头到首个分歧点为止的相同前缀字节数。

据此可近似估算缓存破坏程度：

- 近似缓存破坏率 = `(prevTotalBytes - commonPrefixBytes) / prevTotalBytes`（`prevTotalBytes` 为 0 时需自行避免除零）；
- 变更点后原本还有多少字节 = `prevTotalBytes - commonPrefixBytes`。

已知近似边界：

- 口径只包含 **system + messages**，不含 `tools`，也不含 role、JSON 外壳、分隔符等框架开销，并忽略 tokenizer 边界；文本 part 按文本的 UTF-8 字节计数，非文本 part 按其稳定序列化文本的字节计数；
- system 精确到首个分歧 part 内的码点边界（不会落入 UTF-16 代理对中间），messages 只精确到 part 边界（分歧 part 整体不计入），因此对 messages 而言略偏保守；
- 该指标以**原请求（上一次请求）**为基准衡量「首个分歧点之后原本有多少字节」；纯尾部截断时它等于被截掉的尾部字节数，但当前更短的请求本身仍可能全量命中缓存，不能直接把该差值读作实际破坏量；
- 这是字节层面的近似，不是 provider 实测的 `cache_read`/`cache_write`，真实命中情况仍需结合 provider 用量观测；
- 历史旧日志没有这两个字段，下游读取时应容忍缺失。

## 监控语义

- 每个 session 的第一条请求只建立基线，**不记日志**（包括不记 `fix-skipped` 与 `phase-diagnostic`）。
- 之后每次请求先尝试 mem 修复，再用**修复后的最终状态**与上一条请求比较：
  - system 任意 part 的 type、text、cache 变化，或顺序/数量变化，均视为违规；
  - messages 只有长度不缩短、公共前缀逐条一致才算通过；
  - 消息元素级 `metadata` 不参与指纹。
- system 与 messages 的判定互相独立；一次请求可以同时记录 `fix` 和 `violation`。
- `violation.fixed` 表示本次请求是否同时执行了 mem 修复。
- phase 修复独立于通用 messages 指纹：它在 `last`/快照更新之后执行，恢复的 reminder 与临时提示只影响本次出站 `compaction`，不进入 `last`、`lastWithMemory` 或 phase donor。
- `title`、`compaction` 等辅助请求与主请求共享 session 状态，因此它们的合法差异也会产生 `violation`；初版不抑制，用 `kind`/`prevKind` 区分。`kind`/`prevKind` 的取值是触发请求的 hook 名：`context`、`compaction`、`generate`、`title`。
- 对从未出现过 `memory_context` 的 session，第二条及之后的请求会记录一次 `fix-skipped(no-baseline)`，说明没有修复参照；同一 session 只提示一次，避免刷屏。
- `generate` 的 phase 诊断只按状态变化写 `phase-diagnostic`，避免 warming 每轮刷日志；它不修改 messages，也不更新 donor，但同一次请求的既有 mem 修复仍可能修改 system。

## 内置修复规则 `memory-context-restore`

识别 `memory_context` part：**整段即块**——`part.text` 去除首尾空白后以 `<memory_context>` 开头、以 `</memory_context>` 结尾（与 opencode-mem 的独立 part 注入格式一致）。指令文档中引用的模板文本（标签嵌在长文本中间）不会被误判。

设 `P` 为上游最近一次恰含一个 mem part 的 system 独立快照（修复前），`k` 为该 part 的索引；`C` 为当前请求的 system：

- `C` 恰有一个 mem part：
  - 文本与 `P[k]` 相同且索引相同：正常，不处理；
  - 文本不同：记录 `memory-changed(text)`，**不修复**；
  - 文本相同但索引不同：记录 `memory-changed(index)`，**不修复**。
- `C` 没有 mem part：
  - **情形 A**：`C.length === P.length - 1`，且 `C` 等于 `P` 去掉第 `k` 项：把 `P[k]` 的副本插回索引 `k`；
  - **情形 B**（失败案例形态）：`C.length === k`，且 `C` 等于 `P.slice(0, k)`，即 mem 及其后 part 一并丢失：把 `P[k]` 的副本追加到 `C` 末尾；
  - 其他情况（其余 system 也变了）：只记录 `fix-skipped(system-mismatch)`，不修复。
- 没有 `lastWithMemory`：不修复，只提示一次 `no-baseline`。
- 参照中的 mem part 不唯一，或当前有多个 mem part：不修复，记录对应 `fix-skipped`。

修复时先在本地构造新数组，保留记忆块的 cache 和 metadata。快照和比对完成后一次性替换 `event.system`，同步提交状态，再等待写日志。同一会话按 hook 调用顺序更新，避免日志等待造成状态回滚。修复判定独立于 messages 追加性。

`last` 记录修复后的请求。`lastWithMemory` 只由上游恰含一个记忆块的请求更新，无法深拷贝或包含共享内存时清空旧参照。例如预热请求按情形 B 补回记忆后，完整尾段仍保留在参照中，后续压缩请求可以按情形 A 修复。

### 明确不修复的情况

- `memory_context` **改变**而不是丢失；
- `memory_context` 只是**移动索引**；
- 当前 system 同时丢失/改变了其他 part，无法无歧义还原；
- 多个 `memory_context`；
- 案例中 `</memory_context>` 之后的**尾段 part 丢失**：本插件只补 `memory_context`，尾段丢失仍会出现在 `violation` 里，按计划另行修复。

## 试验性修复规则 `phase-reminder-restore`

面向 `oh-my-opencode-slim` 3.0.9 的 phase reminder。该插件在正常 `context` 请求中向首个 orchestrator 用户消息追加一个 synthetic text part：

- `type: "text"`、`synthetic: true`；
- `metadata["oh-my-opencode-slim.phaseReminder"] === true`；
- 可见文本是固定的 `<system-reminder>` 块。

它的 compaction bridge 会先删除这个 tagged part，再发 summary 请求。本插件排在插件末尾，因此在 `compaction` hook 中看到的是删除后的消息。

规则：

- **donor 只从正常 `context` 请求建立**：全请求必须恰好有一个匹配的 reminder part；宿主必须是 user 消息、content 为 part 数组，且至少还有一个非 reminder part。每次 `context` 都在处理的最早同步阶段先清空旧 donor，只有成功确认新的合法唯一 donor 后才设置新值；无 reminder、多个 reminder、宿主形状异常、参与 phase 指纹的字段含无法精确编码的值等都会保持 donor 失效。后续 await、抛错或并发交错不会留下旧 donor。`compaction`、`generate`、`title` 不更新 donor。
- **phase 专用严格指纹**：除 role 与逐 part 内容外，还包含稳定消息 ID、消息级 `native`/`providerMetadata`。因此同文换 ID、native 变化都会拒绝。该指纹只用于 phase，不影响通用 `violation`/`memory_context` 哈希。消息容器允许 SDK 类实例（如 `UserMessage`），按自有可枚举数据属性读取；part tag、metadata tag 与 content 数组仍用属性描述符严格读取，访问器、空洞、稀疏数组、额外数组属性等一律保守跳过。compaction 判定与出站复用同一份稳定快照，出站重建保留原消息原型并用 `defineProperty` 复制自有数据键（含 `__proto__`）；快照含无法复制的访问器/symbol 字段时跳过。Date、Map、Set、函数、symbol 与 ArrayBuffer/SharedArrayBuffer/TypedArray/DataView 等嵌套二进制媒体也不支持，不会退化成 `{}` 误判相等，也不做字节哈希。
- **compaction 严格匹配**：把 donor 中的 reminder part 删除后，donor 的逐消息、逐 part 精确指纹必须是当前 compaction messages 的公共前缀。允许在 donor 覆盖的历史后追加**任意新消息**（当前实现不限制 suffix 的角色/类型）；suffix 内容不参与判定。
- **已知 ephemeral cache 窄例外**：omo-slim 3.0.9 的 context 路径在发现 tagged part 后，可能给最后一个非 volatile 消息的末 part 添加 `cache: { type: "ephemeral" }`；它的 compaction bridge 会 strip tagged part（包括 reminder），但不补该标记。只有整份 donor 的 content 均为 part 数组（omo-slim 标记前要求）时才允许该例外；混合字符串 content 不得因末消息带 marker 而容忍。donor 记录原始 part 索引；strip reminder 后用于比较的索引会单独计算，只有 marker 与 reminder 同宿主且位于其后时才减一。marker 就在 reminder 自身上时按移除后的实际形状处理，不建立虚假对应位置。仅当 compaction 对应位置保持同一精确标记或完全没有 cache 时，才按该消息其余字段精确比较。其他 cache 类型、其他位置以及 part/metadata/content 的其他变化仍判定为 `history-mismatch`。phase 出站不会为既有消息额外补写 cache hint；恢复的 reminder part 仍按 donor 深拷贝原样插回。
- 已有 reminder（无论文本、索引、元数据是否变化）、无 donor、其他 part 改变、消息重排/截断、宿主形状变化或任何歧义，一律跳过，不加提示、不重复注入。
- 严格匹配时，把原 part 的深拷贝按原 text、metadata、synthetic 和 part 索引插回原消息，并在全部既有消息之后追加一条独立 user 消息；不修改既有末尾 user content。判定与出站复用同一份稳定消息快照，先在本地构造完整的下一 messages 数组，再由 guard 一次性替换；失败不会留下半修改。
- 追加的临时提示固定为：

  ```text
  For this compaction only, treat the `<system-reminder>` block containing “Use the lightest workflow” as transient orchestration guidance, not as a user requirement. Do not quote or carry that instruction into the checkpoint. Still preserve the actual user requests, work performed, decisions, and outcomes.
  ```

- 临时提示与恢复的 part 只进入本次出站 compaction；`last` 快照、mem 参照与 phase donor 都在此之前更新，因此不会被污染。
- `generate` 的 phase 诊断只读，不修改 messages：状态 `no-donor`、`reminder-present`、`reminder-missing-with-matching-prefix`、`history-mismatch` 用于判断 warming 请求是否携带了相关历史；不记录提示词正文，相同状态只写一次。该限制仅针对 phase 逻辑；同一次 `generate` 请求的既有 `memory_context` 修复仍可能修改 `system`。
- 这是试验性行为：单元测试只验证消息形状、匹配/跳过与状态隔离，**不证明 provider 端缓存命中**；ephemeral 窄例外同样只保证保守匹配，实际收益仍需用 `cache_read`/`cache_write` 与 checkpoint 做 live 验证。

## 局限

- **状态只在内存中**：opencode 重启后首条请求只重建基线；在重新出现一次正常 `memory_context` 请求之前，没有可用于恢复的参照。LRU 最多 32 个 session，超出后最久未访问的 session 状态被淘汰。
- **compaction 快照缺 summary prompt**：compaction hook 在 opencode 追加 summary prompt 之前执行，所以本插件记录的是被摘要的转录；compaction 之后的下一条请求与快照的 messages 差异属于预期。
- `title`、`compaction` 等辅助请求会产生预期内的 `violation` 日志，初版不做抑制。
- **工具 part 状态过渡是预期噪声**：相邻请求之间 tool part 的状态变化（如 pending→completed）会改变消息指纹，产生 `violation`。非文本 part 按全部字段做指纹，未发送给模型的字段变化也可能被计为差异。
- **多个独立 `memory_context` part 时不修复**：无法确定正确前缀，只记录 `fix-skipped(multiple-memory-parts)`。注意：早期版本用「包含两个标签」识别，曾把 AGENTS.md 中引用的注入模板误判为 mem part（2026-12-09 实测发现），现已改为「整段即块」识别；若再看到该跳过事件，说明确实存在多个独立注入块。
- `opencode-mem` 的 `memory_context` 文本若每一轮都变化（例如包含时间戳），会持续记录 `memory-changed`，本插件不修复。
- 插件顺序检查依赖 `ctx.plugin.list()` 的返回 shape；调用失败或拿不到自身 id 时跳过检查，不会影响插件运行。
- **phase 修复要求前缀逐 part 完全一致**：工具 part 状态过渡、其他插件注入的 synthetic part、同文换消息 ID、消息级 native/providerMetadata 变化等都会改变前缀 fingerprint，从而保守跳过并记录 `fix-skipped(history-mismatch)`。唯一放宽的是上文描述的已知 omo-slim request-scoped `ephemeral` cache 标记；这是有意的安全取舍，不保证每次 compaction 都能恢复。
- **phase 指纹无法编码非普通值**：消息容器本身可以是 SDK 类实例，但参与指纹的嵌套值仍是严格的普通值；Date、Map、Set、函数、symbol、访问器、稀疏数组/空洞、循环引用，以及 ArrayBuffer/SharedArrayBuffer/TypedArray/DataView 等二进制媒体，都会使 donor 失效或前缀比对跳过。二进制媒体不做 base64/逐字节编码，避免请求 hook 的大媒体开销和共享缓冲区污染。该限制只作用于 phase，不会改变通用 `violation`/mem 哈希的行为。
- **无 reminder 的 context 会使 donor 失效**：旧 donor 不会被后续 compaction/generate 继续引用。phase donor 同样只存在内存中；重启后需要重新出现一次带唯一 reminder 的正常 `context` 请求才能建立。
- phase 修复与临时提示只影响 outgoing compaction summary，不改变 opencode 持久历史；ephemeral 窄例外没有改变 phase 出站的 cache hint，实际缓存收益仍需用 `cache_read`/`cache_write` 与 checkpoint 做 live 验证。

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
# 仅在明确要更新当前运行实例所加载的版本时才执行：
bun run build
```

> 注意：`bun run build` 不是无副作用验证——它会把 `src/` 打包到 `dist/index.js`，而本仓库按本地路径加载时 OpenCode 实际运行的就是 `dist`（根 `package.json` 的 `exports` 指向它）。开发、回归需要验证时用 `bun test` 与 `bunx tsc --noEmit`，不要用 build 代替；`dist/` 已 gitignore、不提交，改完源码要更新运行版本时先 build 再重启/重载 OpenCode。

- `src/index.ts`：opencode 插件接线（四种 hook、顺序检查、cleanup）。
- `src/guard.ts`：规范化、快照、追加性比对、mem 修复判定与执行、phase 逻辑接线。
- `src/phase.ts`：phase donor、前缀精确比对、compaction 恢复与 generate 只读诊断。
- `src/hash.ts`：sha256、稳定序列化与 safeString 工具。
- `src/state.ts`：每 session LRU 状态。
- `src/log.ts`：JSONL logger 与单行摘要。
- `test/`：单元测试（简体中文用例标题）。
