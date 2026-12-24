# opencode-cache-guard

面向 **opencode v2 插件系统**的提示词前缀缓存守卫：减少同一逻辑对话链相邻主链请求的意外前缀变化，并对无歧义的丢失做修复。它不是 provider 全局缓存命中率预测器——字节数只是结构近似，真实命中仍需看 provider 的 `cache_read`/`cache_write`。

初版固定启用全部行为，**没有配置开关**。

## 功能概览

- 只注册 `context`、`compaction`、`generate` 三种 session hook。`title` **完全不注册**：不处理、不记自身日志、不产生 `title → context` 的 violation，也不污染任何基线。
- 以每 session 的 `lastContext`（最近一次主链 `context`，安全修复后的实际出站状态）为唯一主链前驱；`compaction` 只与它比较、不覆盖它，`generate` 旁路主链（细节见下）。
- `system` 要求逐 part 完全相等（顺序、数量、type、text、cache 一致，part `metadata` 不参与）；`messages` 要求长度不缩短且公共前缀逐条指纹一致（消息元素级 `metadata` 不参与）。比较在安全修复之后进行：`violation` 只表示修复后实际出站仍残余的非追加变化。
- 正常可比的追加边写 `chain-edge` 提供主链统计分母；模型切换单列 `model-switch`；合法 compaction 转换写 `transition`。
- 内置修复 `memory-context-restore`：`opencode-mem` 只在 `context` 注入 `<memory_context>`，其他请求可能丢失该 part；仅当形态可无歧义还原时按参照位置插回独立副本。
- 试验性修复 `phase-reminder-restore`（面向 `oh-my-opencode-slim`）：从正常 `context` 记录唯一 synthetic phase reminder donor，`compaction` 完整匹配或满足窄回退（宿主及其之前历史精确匹配、宿主之后可截断/变化）时按原索引插回并追加一次性提示。唯一预置结果例外：能明确识别的 Live Compact 预置 `compaction.result` 会对 `native.messages` 做同一恢复并提交回 native（不带一次性提示），其他预置结果完全只读（见「预置 `compaction.result`」）。
- 另订阅四类终止公开事件 `session.step.ended/failed` 与 `session.compaction.ended/failed` 记录 `usage` 并驱动 compaction 生命周期（不订阅 `step.started`）；不解析 HTTP，不做 idle 回扫。
- 每 session 状态使用 LRU，最多保留 32 个 session；按 `sessionID` 隔离（含使用独立 session 的 btw 子会话）；不落盘。

## 单主链模型

### 主链前驱与请求序号

- `lastContext` 只由 `context` 提交（修复后的候选快照）；`lastContextSeq` 是它的 Guard 内部序号。`compaction`、`generate` 都不覆盖它。
- 每 session 的 `requestSeq` 计数器只由已提交的 `context`/`compaction` 推进（`generate` 不占号）；`chain-edge`/`violation` 等事件中的 `requestSeq` 是 Guard 内部序号，不是宿主序号。
- `system` 与 `messages` 判定相互独立；一次请求可以同时记录 `fix` 与残余 `violation`，`violation.fixed` 表示本次是否执行了任一安全修复（mem 或 phase）。

正常主链边的判定优先级（`context`，在已存在 `lastContext` 前驱时）：

1. 若本次是已确认 compaction 转换的消费边 → 写 `transition`（见下）；模型同时切换时同边再写 `model-switch`，此时跨模型的 `system` 差异不写 `violation`；同模型且另有独立 `system` 异常时再写一条 `transition: true` 的 `violation`；
2. 否则若模型与前驱不同（providerID/id/variant 任一变化）→ 写 `model-switch`，重建可比基线，不按普通改写报 violation；
3. 否则若存在残余非追加变化 → 写 `violation`；
4. 否则（可比的正常追加边）→ 写 `chain-edge`。

`compaction` 边：模型与主链前驱不同时只写 `model-switch`（不报 violation，尝试绑定保留，转换仍由 ended/failed 决定）；否则与 `lastContext` 比较，残余变化写 `violation`，不写 `chain-edge`。

首条 `context` 只建立主链基线（含在恰含一个 mem part 时建立 mem 参照、按规则建立 phase donor），不写主链边日志。没有主链前驱的 `compaction` 不建立基线，只登记待终止的尝试；没有主链前驱的 `generate` 不写诊断日志。

### `generate` 旁路

`generate`（warming）不进入主链：不产生 `violation`/`chain-edge`/`transition`/`model-switch`，不更新 `lastContext`、`lastContextWithMemory`（mem 参照）或 phase donor，不推进 `requestSeq`，也不消费待处理的 compaction 转换标记。

旁路主链不等于完全不处理：`generate` 仍只读使用既有 mem 参照做 `memory_context` 判定，可修改本次出站 `system` 并记录 `fix`/`memory-changed`/`fix-skipped`；phase 部分只做只读诊断（见 phase 一节），从不修改 `messages`。

### compaction 生命周期与 `transition`

- `compaction` hook 登记一次待终止尝试：未结算计数 `unsettledCompactionCount` 加一，`pendingCompaction` 保存最近一次尝试的序号、当时主链前驱序号；同一批次出现多个未结算时该尝试的 `ambiguous` 置真并整批粘滞，计数递减不恢复。这不表示历史已转换，也不覆盖主链基线。主链 `context` 推进不会遗忘未终止尝试：它只清除转换标记，不清除未结算计数或最近尝试。
- 终止事件按未结算计数结算：计数为 0 时与任何登记无关（只记 `usage` 且 `requestSeq: null`，不置转换）；计数大于 1 时当前终止无法唯一对应，只递减计数，`requestSeq: null`、不置转换；计数恰为 1 时结算最近尝试，最终只有 `pendingCompaction` 存在、`ambiguous: false` 且其前驱仍是当前 `lastContextSeq`（无基线按 0）时才回填 `usage.requestSeq`，且 `ended` 置转换标记、`failed` 不置标记。歧义批次最终同样 `requestSeq: null`、不置转换；计数归零后下一批新尝试重新判定、可恢复回填与转换。前驱已被新 `context` 超过的旧尝试只结算不豁免。
- 转换标记随后由仍绑定同一前驱的首条 `context` 消费，写一条 `transition` 且只写一次；没有主链前驱时不记 `transition`。`context` 开始处理时先把标记从 session 摘除，后续快照构造等步骤抛错时标记同样作废、不会泄漏到下一条。`generate` 夹在中间不消费标记。
- `transition` 边上历史的预期替换被吸收、不进主链异常统计。转换边同时发生模型切换时同边再写 `model-switch`，跨模型的 `system` 差异不写 `violation`；同模型且另有独立 `system` 异常时仍写 `transition: true` 的 `violation`。转换后的新基线是这条 `context`。
- 剩余限制：不同事件 `id` 的重复真实终止与另一次尝试的真实终止按计数无法区分，可能误递减或误结算未结算计数；相同事件 `id` 的重复投递会被去重整条忽略。

### 预置 `compaction.result`

上游若已预置 compaction 结果（hook 事件的 `result` 字段非 `undefined`），本次没有真实模型请求：插件不检查、不修复 mem、不做主链判定，也不产生 `violation` 或模型切换，只登记尝试（序号仍推进）。历史是否转换仍只由其后的 `ended`/`failed` 事件决定。

唯一例外是 Live Compact 的预置结果：omo-slim 的 compaction bridge 先剥离 phase reminder 等 tagged part，Live Compact 随后无论 noop 全量回放还是真实 replacement 都预置 `result`，其 `native.messages` 是最终持久化、供后续请求使用的消息视图；若插件对预置结果一律跳过，reminder 就无法恢复，下一请求会出现前缀失配。因此仅当预置结果能按 Live Compact 源码实际产物明确识别时（`metadata.liveCompact` 为 `replacement-noop` 或 `replacement-v1`、`keepID` 为 `null`、`liveCompactInputID` 为非空字符串、`native.messages` 为数组，全部字段按自有可枚举数据属性读取），才对其 `native.messages` 运行既有 `planPhaseCompaction`（同一 donor 与窄回退语义），安全匹配成功时把恢复后的历史数组单次赋值提交到 `native.messages`。该路径不修改 `event.messages`、不修改任何原消息对象、不替换 `result` 本身（只赋值 `native.messages` 一个属性）、不保留普通 compaction 专属的一次性提示（预置结果没有 summary 出站请求，native 会被持久化），日志记 phase `fix` 且 `hintAppended: false`（普通 compaction 为 `true`）；无 donor、已有 reminder、历史不匹配或提交失败只记既有 `fix-skipped`（提交失败为 `history-mismatch`/`commit-failed`），不强行改写。即使恢复成功，预置 compaction 仍不建主链快照、不记 `violation`/`model-switch`，仍只登记尝试；mem 修复不为预置结果扩围。不能明确识别为 Live Compact 的预置结果（标记不完整、形状畸形、其他插件的结果）保持完全只读。

## 内置修复规则 `memory-context-restore`

识别 `memory_context` part：**整段即块**——`part.text` 去除首尾空白后以 `<memory_context>` 开头、以 `</memory_context>` 结尾（与 opencode-mem 的独立 part 注入格式一致）。指令文档中引用的模板文本（标签嵌在长文本中间）不会被误判。

mem 参照 `lastContextWithMemory` 只由恰含一个 mem part 的主链 `context` 更新（深拷贝；无法复制或含共享内存时清空旧参照）。`compaction`/`generate` 只读使用该参照做判定与出站修复，不更新参照；自动补回的副本绝不作为新参照，尤其不能让情形 B 丢掉原始尾段。

设 `P` 为参照 system（修复前副本），`k` 为 mem part 索引；`C` 为当前请求的 system：

- `C` 恰有一个 mem part：
  - 文本与 `P[k]` 相同且索引相同：正常，不处理；
  - 文本不同：记录 `memory-changed(text)`，**不修复**；
  - 文本相同但索引不同：记录 `memory-changed(index)`，**不修复**。
- `C` 没有 mem part：
  - **情形 A**：`C` 等于 `P` 去掉第 `k` 项 → 把 `P[k]` 副本插回索引 `k`；
  - **情形 B**：`C` 等于 `P.slice(0, k)`（mem 及其后 part 一并丢失）→ 把 `P[k]` 副本追加到 `C` 末尾；
  - 其他情况：只记录 `fix-skipped(system-mismatch)`。
- 没有 mem 参照：不修复；且仅当已存在主链前驱时提示一次 `fix-skipped(no-baseline)`（同一 session 只提示一次）。参照中 mem part 不唯一记 `ambiguous-baseline`；当前有多个 mem part 记 `multiple-memory-parts`（同样要求已存在主链前驱，首条请求只建基线）。

修复时先在本地构造新数组，保留记忆块的 cache 和 metadata，并预先构造各组合快照（mem 已修复/未修复 × phase 已恢复/未恢复，均由本地候选构成，不重新读取事件属性；`snapshotRequest` 在规范化与任何出站赋值前拒绝顶层稀疏 `messages`，空洞抛错走安全 `error`，不会出现 mem 已提交后才 diff 失败——该保证只针对顶层 `messages` 数组，不扩大声称到 `content` 数组）。mem 与 phase 的出站赋值**独立提交、互不回滚**，不作跨属性的整体原子保证：哪一项实际提交成功，就按哪一项对应的快照评估。若 `event.system` 赋值失败，取消本次 fix 成功声明，改记 `fix-skipped(reason: "commit-failed")`（附 `index`、`shape`），按上游未修复 `system` 的快照继续比较、状态推进与转换消费；`violation.fixed` 只统计实际提交成功的修复。明确不修复：mem 文本改变、仅移动索引、其余 system 同时变化、多个 mem part、赋值提交失败，以及 `</memory_context>` 之后的尾段 part 丢失（本插件只补 `memory_context` 本身，尾段残余仍出现在 `violation` 中）。

## 试验性修复规则 `phase-reminder-restore`

面向 `oh-my-opencode-slim` 3.0.9 的 phase reminder：该插件在正常 `context` 请求中向首个 orchestrator 用户消息追加 `{ type: "text", synthetic: true, text, metadata: { "oh-my-opencode-slim.phaseReminder": true } }`；其 compaction bridge 会删除 tagged part 后再发 summary 请求。本插件排在末尾，因此在 `compaction` hook 中看到删除后的消息。

- **donor 只从 `context` 建立**：每次 `context` 在最早同步阶段先清空旧 donor，只有成功确认新的合法唯一 donor 后才设置新值；无 reminder、多个 reminder、宿主形状异常、参与 phase 指纹的字段含无法精确编码的值等保持 donor 失效，后续抛错或并发交错不会留下旧 donor。`compaction`、`generate` 从不建立、更新或清空 donor（`title` 不注册）。
- **宿主与识别严格**：宿主必须是 user 消息、content 为 part 数组，且至少有一个非 reminder part，否则不建立 donor。
- **phase 专用指纹**：除 role 与逐 part 内容外，还包含稳定消息 ID、消息级 `native`/`providerMetadata`；同文换 ID 或 native 变化都会拒绝。该指纹只用于 phase，不影响通用 `violation`/mem 哈希。消息容器允许 SDK 类实例（如 `UserMessage`），按自有可枚举数据属性读取并保留原型；part tag、metadata tag、content 数组仍严格读取。Date、Map、Set、函数、symbol、循环引用及二进制媒体等无法精确编码的值一律保守跳过，不退化误判相等，也不做逐字节编码。
- **compaction 严格匹配（含窄回退）**：donor 去掉 reminder part 后，必须与当前 `compaction` messages 的公共前缀逐消息、逐 part 精确一致（允许末尾追加任意新消息，suffix 不参与判定）。完整匹配失败时只做窄回退：reminder 宿主消息及其之前的历史仍精确匹配（公共前缀计数大于宿主消息索引，`commonMessageCount > donor.messageIndex`，计数含下述 ephemeral 窄例外的容忍结果）时，允许继续宿主形状校验并恢复，宿主之后的历史可截断或变化；宿主本身或其之前历史不一致时仍跳过。唯一窄例外是 omo-slim 已知的 request-scoped `ephemeral` cache 标记：仅整份 donor 均为 part 数组形态、且仅 donor 记录的精确位置在 compaction 对应位置保持同一标记或完全没有 cache 时才容忍；不得全局忽略 cache，出站也不为既有消息补写 cache hint。窄回退不放宽 `scan.invalid`、已有 reminder 等既有安全检查，只作用于本次 compaction 恢复计划。
- 已有 reminder（无论内容是否变化）、无 donor、宿主本身或其之前历史改变/重排、历史截断到宿主缺失、宿主形状变化或任何歧义，一律跳过并记 `fix-skipped`，绝不覆盖或重复注入；宿主之后的消息改变或截断不再单独阻断恢复。
- 完整匹配或窄回退成立且宿主形状校验通过时，按原 text/metadata/synthetic/索引插回深拷贝，并在全部既有消息后追加独立 user 提示：

  ```text
  For this compaction only, treat the `<system-reminder>` block containing “Use the lightest workflow” as transient orchestration guidance, not as a user requirement. Do not quote or carry that instruction into the checkpoint. Still preserve the actual user requests, work performed, decisions, and outcomes.
  ```

  判定与出站复用同一份稳定快照，先在本地构造完整下一 `messages` 数组再单属性赋值；恢复赋值失败时降级为 `fix-skipped(history-mismatch)`（原因 `commit-failed`），评估改选实际已提交组合的预构造快照。phase 与 mem 独立提交、互不回滚：phase 失败不撤销已成功的 mem 修复，mem 失败也不撤销已成功的 phase 恢复。恢复部分与提示只影响本次出站 compaction：`compaction` 本就不提交主链快照，mem 参照与 donor 也不被污染。Live Compact 预置例外下只有恢复后的历史（无提示）进入 native 持久化视图，仍不进入本插件的主链快照、mem 参照或 donor。
- **Live Compact 预置结果例外**：见「预置 `compaction.result`」——仅明确识别的 Live Compact native 结果才参与；对 `native.messages` 以同一 donor/窄回退判定，成功时只把恢复后的历史（不含一次性提示）单次赋值到 `native.messages`，`event.messages` 与原消息对象保持不变；仍不进入主链快照、mem 参照或 donor。
- `generate` 的 phase 逻辑只读：仅当存在主链前驱时按状态写 `phase-diagnostic`（状态变化时一条，重复状态不刷屏），覆盖 `no-donor` / `reminder-present` / `reminder-missing-with-matching-prefix` / `history-mismatch`，不修改 `messages`、不更新 donor，也不记录提示词正文；该诊断仍按完整匹配口径判定，不受 compaction 窄回退影响。

试验性边界：单元测试只验证消息形状、匹配/跳过与快照隔离，**不证明 provider 缓存命中**；实际收益需结合 `usage` 的 cache token 与 checkpoint 做 live 验证。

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

   - 必须排在所有普通（非内建）插件末尾：hook 按注册顺序执行，只有排在最后才能看到其他普通插件对 `system`/`messages` 的最终修改。
   - 配置热生效。setup 时通过 `ctx.plugin.list()` 尽力检查顺序；`source.type === "builtin"` 的内建插件位置不受用户配置控制，不参与检查。后面仍有普通插件时写 `warning` 事件；检查失败静默跳过。

3. 无需其他注册步骤。插件导出的是 opencode v2 的 `Plugin.define` 模块。

## 日志

默认写入：

```text
~/.local/share/opencode/cache-guard/events.jsonl
```

- 每行一个 JSON 事件，logger 自动补 `ts`。插件自动创建专用目录，POSIX 上目录权限 `0700`、日志与备份 `0600`；追加下一条将超过 10 MiB 时先轮转，保留最近 3 份备份。同一进程内写入串行化；多进程同时轮转同一文件仍可能丢失日志。
- 每条事件通过 `console.warn` 输出单行摘要；错误摘要省略异常正文（JSONL 内异常最多 1000 字符、堆栈最多 4000 字符）。写入失败只 `console.error`，不让请求失败。
- `violation` 单条约 8KB 内：system 分歧点前后各最多 200 字符，消息摘录首尾各最多 120 字符；消息正文只存哈希与轻量摘录。**日志包含提示词片段摘录，按敏感数据处理。**

> 下游提示：`ocstats` 当前尚未识别 `chain-edge`、`transition`、`model-switch`、`usage` 新事件类型，同步拆为后续阶段。本阶段以 JSONL 原始事件为准，不要期待统计界面已完整展示新链路。

### 事件类型总览

| `type` | 触发场景 | 关键字段 |
| --- | --- | --- |
| `violation` | 修复后实际出站仍存在非追加主链变化（或 transition 边上的独立 system 异常） | `sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、`prevTotalBytes`、`commonPrefixBytes`、`requestSeq`、`transition`、`system`、`messages`、`fixed` |
| `chain-edge` | 正常可比的末尾追加边（仅 `context`） | `sessionID`、`kind: "context"`、`requestSeq`、`prevRequestSeq`、`prevTotalBytes`、`commonPrefixBytes`、`model` |
| `transition` | 已确认 compaction 后首条主链 `context` 消费转换 | `sessionID`、`kind: "context"`、`requestSeq`、`compactionSeq`、`prevRequestSeq`、`systemChanged`、`messagesChanged`、`prevTotalBytes`、`commonPrefixBytes`、`model`、`prevModel` |
| `model-switch` | 与主链前驱模型不同、重建可比基线（`context`/`compaction`） | `sessionID`、`kind`、`requestSeq`、`prevRequestSeq`、`prevModel`、`model`、`systemChanged`、`messagesChanged` |
| `usage` | 公开事件终止时记录 token 用量（见 usage 一节） | `sessionID`、`kind`、`source`、`assistantMessageID`、`finish`、`requestSeq`、`tokensState`、`tokens` |
| `memory-changed` | 当前恰有一个 `memory_context`，但文本改变或索引移动 | `reason: "text" \| "index"`、`prevIndex`、`currIndex`、长度与摘录 |
| `fix` | 命中可安全恢复形态并已恢复 | mem：`rule: "memory-context-restore"`、`kind`、`index`、`memTextLength`、`shape`；phase：`rule: "phase-reminder-restore"`、`kind: "compaction"`、`index`（消息索引）、`partIndex`、`messageCount`、`reminderTextLength`、`hintAppended`（普通 compaction 恢复为 `true`；Live Compact 预置 native 恢复不持久化提示，为 `false`） |
| `fix-skipped` | 检测到丢失/异常但不能安全修复 | `rule`、`reason`；mem reason：`no-baseline`/`system-mismatch`/`multiple-memory-parts`/`ambiguous-baseline`/`commit-failed`（附 `index`、`shape`）；phase reason：`no-donor`/`reminder-present`/`history-mismatch`；phase 的 `history-mismatch` 另含 `firstMismatchMessageIndex`、`firstMismatchPartIndex`（消息级字段、截断或整体无效时为 `null`）、`firstMismatchReason`（`role`/`id`/`native`/`providerMetadata`/`content-shape`/`part-count`/`part-type`/`part-text`/`part-metadata`/`part-synthetic`/`part-cache`/`part-native`/`part-other`/`unsupported-value`/`truncated`/`host-shape`/`invalid-shape`/`commit-failed`/`unknown`），只记索引与原因类别 |
| `phase-diagnostic` | `generate` 的 phase 只读诊断（仅状态变化时） | `kind: "generate"`、`status`、`messageCount`、`taggedPartCount`、`donorMessageCount`、`donorMessageIndex`、`donorPartIndex`、`commonMessageCount`、`truncated` |
| `warning` | 插件顺序等环境警告 | `code: "plugin-order"`、`index`、`total` |
| `error` | hook/setup/事件订阅内部错误（已捕获，请求放行） | `scope`、`message`、`stack` |

`kind`/`prevKind` 取触发请求的 hook 名，范围仅 `context`/`compaction`/`generate`（`title` 不存在）。由于主链前驱恒为 `context` 快照，`violation.prevKind` 在有前驱时为 `context`。

`violation.system` 含 `prevLen`/`currLen`/`firstDiffIndex`/`charIndex`/`typeChanged`/`cacheChanged` 及分歧 part 的 `before`/`after` 摘录；`violation.messages` 含 `prevLen`/`currLen`/`firstDiffIndex`/`historyReplaced`/`historyShortened` 及首个分歧消息的 `role`/`textLength`/`head`/`tail`。

### 字节口径与主链统计

`violation`、`chain-edge`、`transition` 顶层带两个整数（UTF-8 字节）：`prevTotalBytes`（上一条主链请求修复后快照的 system + messages 内容 part 总字节）与 `commonPrefixBytes`（按「system 在前、messages 在后」拼接流算到首个分歧点的公共前缀字节），满足 `0 <= commonPrefixBytes <= prevTotalBytes`。`model-switch`、`usage` 及其他事件不带这两个字段。

- 近似缓存破坏率 = `(prevTotalBytes - commonPrefixBytes) / prevTotalBytes`（分母为 0 时自行处理）；正常追加边上 `commonPrefixBytes` 应等于 `prevTotalBytes`。
- 分母怎么拼：`chain-edge`（正常边）与正常边的 `violation` 同口径、可加总为主链边分母；`model-switch` 不在同一可比缓存域，须单列；`transition` 是预期历史替换边，其字节仅作转换诊断，也应单列，不要与普通边混算破坏率；`transition` 与 `model-switch` 可同边双记，字节只在 `transition` 一条上，勿双计。
- 口径边界：只含 system + messages 内容 part（文本按文本字节、非文本按稳定序列化字节），不含 `tools`、role/JSON 外壳/分隔符与 tokenizer 边界；system 精确到首个分歧 part 内的码点边界，messages 只精确到 part 边界。指标以原请求为基准：纯尾部截断时差值等于被截掉的尾部字节数，但更短的当前请求本身仍可能全量命中。历史旧日志无新字段，下游读取须容忍缺失。

### `usage` 事件

来源只限公开事件订阅的四类终止事件：`session.step.ended`、`session.step.failed`、`session.compaction.ended`、`session.compaction.failed`（不订阅、不处理 `step.started`）。不解析 HTTP 响应，不做定时回扫；请求 hook 从不等待模型响应。公开事件循环逐条触发同步状态处理，不等待单条日志落盘才处理下一条（logger 内部串行写入保证顺序），流收尾时统一 `allSettled` 等待在途任务，cleanup 仍有 1 秒兜底放弃等待。事件订阅不可用时只记 `error` 并降级，hook 监控照常工作。

每条终止事件写一条 `usage`（畸形事件、缺少 `sessionID` 的事件、step 事件缺少 `assistantMessageID` 的事件除外）：

| 字段 | 语义 |
| --- | --- |
| `kind` | step 来源为 `primary`，compaction 来源为 `compaction` |
| `source` | `step-ended` / `step-failed` / `compaction-ended` / `compaction-failed` |
| `assistantMessageID` | step 来源为对应 ID；compaction 来源恒为 `null` |
| `finish` | step 来源为事件 `finish` 字符串或 `null`；compaction 来源恒为 `null` |
| `requestSeq` | primary 恒为 `null`（不绑定 Guard 序号，靠 `assistantMessageID` 供外部 join）；compaction 按结算规则回填或 `null`（见下） |
| `tokensState` | `reported` / `zero` / `unreported` |
| `tokens` | `{ input, output, reasoning, cacheRead, cacheWrite }` 或整体 `null` |

解析规则：只取事件 `tokens` 的五项计数（`cache.read`/`cache.write` 映射为 `cacheRead`/`cacheWrite`），非有限数字按缺失计。五项全缺失 → `unreported` 且 `tokens: null`，绝不把缺失当 0；五项全为 0 → `zero`；其余（含部分缺失）→ `reported`，缺失项记 `null` 不补零。日志不含 `cost`、错误正文、提示词/响应正文或 native 内容。

`requestSeq` 仅在能唯一关联时填写：

- step（primary）：`requestSeq` **恒为 `null`**，不自动绑定 Guard 内部序号；准确的 `assistantMessageID` 原样保留，供 `ocstats` 等外部按 ID 精确 join。重复终止按 `assistantMessageID` 去重只记一次；重复投递的公开事件（相同事件 `id`，每 session 去重集合上限 256）整条忽略含其生命周期效果。
- compaction：按未结算计数与整批粘滞歧义结算（见生命周期一节）——多个未结算时只递减、`requestSeq: null`、不置转换；最终只有最近尝试存在、`ambiguous: false` 且前驱仍匹配时回填其序号（`ended` 置转换，`failed` 不置）；无未结算、歧义整批或前驱已过期时为 `null`。不同事件 `id` 的重复真实终止无法区分归属，是剩余限制。

### 运行时未知（与单测证据的边界）

以下均**尚未实测**，单元测试只用合成公开事件验证解析、去重与状态机，不等同于真实宿主行为：

- 真实宿主中 `ctx.event.subscribe` 的可用性与四类终止事件的真实形状；单测只用合成终止事件验证解析、去重与结算；
- abort 时实际发出的是 `step.failed` 还是 `step.ended`、以及是否可能两者都不发；
- 上游预置 `compaction.result` 的实际可见性与触发形态；Live Compact 预置结果的识别条件与 `native.messages` 赋值按本机 Live Compact 源码与合成事件单测验证，这只证明本仓库的解析、判定、提交与日志，不证明真实宿主中该属性可写、或宿主后续原样使用恢复后的 native 数组。

因此 primary 的 `requestSeq: null` 是保守收敛后的恒定形态、不表示失败；compaction 的 `null` 表示无未结算尝试、歧义整批或前驱已过期未结算。

## 局限

- **状态只在内存中**：重启后首条请求重建基线；在重新出现一次正常 `memory_context` 请求前没有修复参照。LRU 最多 32 个 session。
- **前缀指标只是近似**：字节口径不等于 provider token 口径，工具 part 状态过渡（如 pending→completed）等预期变化也会产生 `violation`；非文本 part 按全部字段做指纹，未发给模型的字段变化也可能被计为差异。
- **compaction 转换依赖终止事件**：事件订阅不可用、终止事件缺失或迟到时，`transition` 不会产生；多个尝试未结算时单次终止只递减计数；不同事件 `id` 的重复真实终止无法区分归属，可能误递减/误结算。以上均可能使转换后的历史替换按普通 `violation` 报告；这是保守取舍。
- **compaction 快照缺 summary prompt**：compaction hook 在 opencode 追加 summary prompt 之前执行，本插件快照天然不含该条；之后的差异由 `transition` 吸收，前提是终止事件按时到达。
- **phase 严格匹配的保守跳过**：工具状态过渡、其他 synthetic part、同文换消息 ID、native/providerMetadata 变化、无法精确编码的值等若发生在宿主本身或其之前历史，仍会跳过恢复并记 `fix-skipped(history-mismatch)`；发生在宿主之后时不再单独阻断恢复（窄回退），残余差异仍由主链比较如实评估。窄例外仍只有已知的 ephemeral cache 窄例外（含其计入公共前缀计数）。
- **mem 文本每轮变化时**（如含时间戳）会持续记 `memory-changed`，不修复；尾段 part 丢失不修（见 mem 一节）。
- **usage 关联是保守收敛的**：primary 不绑定 Guard 序号（`requestSeq` 恒 `null`），只靠 `assistantMessageID` 供外部精确 join；compaction 只在唯一未结算、非歧义且前驱匹配时回填序号。去重集合上限 256 条（按插入顺序淘汰最旧），超长会话的极端迟到事件可能被重新处理。
- 插件顺序检查依赖 `ctx.plugin.list()` 返回形状；忽略 `source.type === "builtin"` 的内建插件，缺少 `source` 的旧形状仍按普通插件处理。调用失败或拿不到自身 id 时跳过检查，不影响运行。

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
# 仅在明确要更新当前运行实例所加载的版本时才执行：
bun run build
```

> 注意：`bun run build` 不是无副作用验证——它会把 `src/` 打包到 `dist/index.js`，而本仓库按本地路径加载时 OpenCode 实际运行的就是 `dist`（根 `package.json` 的 `exports` 指向它）。开发、回归需要验证时用 `bun test` 与 `bunx tsc --noEmit`，不要用 build 代替；`dist/` 已 gitignore、不提交，改完源码要更新运行版本时先 build 再重启/重载 OpenCode。

- `src/index.ts`：插件接线（三种 hook、公开事件订阅、顺序检查、cleanup）。
- `src/guard.ts`：规范化、快照、追加性比对、单主链判定（`chain-edge`/`transition`/`model-switch`）、mem 修复与 phase 的独立提交接线。
- `src/phase.ts`：phase donor、逐消息/逐 part 精确前缀比对、compaction 恢复计划与 generate 只读诊断。
- `src/usage.ts`：四类终止事件的防御式解析、primary 恒 `null` 序号与终止去重、compaction 未结算计数与整批粘滞歧义结算。
- `src/hash.ts`：sha256、稳定序列化与 safeString 工具。
- `src/state.ts`：每 session LRU 状态（含主链、mem 参照、donor、未结算计数与转换标记、已终止 step 与公开事件去重）。
- `src/log.ts`：JSONL logger 与 console 单行摘要。
- `src/types.ts`：与 opencode 事件结构兼容的本地结构类型。
- `test/`：单元测试（简体中文用例标题；`main-chain.test.ts` 覆盖单主链、转换状态机与 usage 合成事件）。
