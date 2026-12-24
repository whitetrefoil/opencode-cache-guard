# AGENTS.md

本文件面向机器与后续维护 agent，说明仓库结构、验证方式和不可偏离的约束。人类使用说明见 `README.md`。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | `Plugin.define`；仅注册 `context`/`compaction`/`generate` 三种 hook；只订阅四类终止公开事件做 usage 与 compaction 生命周期；`ctx.plugin.list()` 顺序检查（忽略 builtin）；cleanup abort 订阅并释放全部注册 |
| `dist/index.js` | `bun run build` 生成的运行时入口（`package.json` 的 `exports["."]` 指向它），已 gitignore、不提交；`@opencode/plugin` 保持 external、由宿主在运行时解析；改 `src/` 后必须重新 build 才更新它（见「验证命令」） |
| `src/guard.ts` | 纯逻辑核心：system/message 规范化与哈希、追加性比对与字节估算、单主链判定（`violation`/`chain-edge`/`transition`/`model-switch`）、`memory_context` 修复判定、mem/phase 独立提交（组合快照预构造）、Live Compact 预置结果的明确识别与 native phase 单次提交、公开事件处理入口 |
| `src/phase.ts` | phase reminder donor、逐消息/逐 part 精确前缀比对、compaction 恢复计划、generate 只读诊断 |
| `src/usage.ts` | 四类终止公开事件防御式解析、primary 恒 `null` 序号与终止去重、`tokens` 五项解析、compaction 未结算计数与整批粘滞歧义结算 |
| `src/hash.ts` | sha256、稳定序列化、safeString 等共享工具 |
| `src/state.ts` | 每 session 状态与 LRU（默认 32）：`lastContext`/`lastContextSeq`/`requestSeq`/`lastContextWithMemory`/`phaseDonor`/`pendingCompaction`/`unsettledCompactionCount`/`pendingTransition`、已终止 step 与公开事件去重集合（无 step 候选/绑定字段） |
| `src/log.ts` | JSONL logger、目录创建、写入串行化、console 单行摘要（含 `chain-edge`/`transition`/`model-switch`/`usage` 摘要分支） |
| `src/types.ts` | 与 opencode 事件结构兼容的本地结构类型；`RequestKind` 仅三种 hook，`GuardEventLike.result` 为预置 compaction 结果的检测位；普通预置结果只读，仅明确识别的 Live Compact 结果允许对 `native.messages` 单次赋值 |
| `test/*.test.ts` | `bun test` 单元测试，标题用简体中文；`main-chain.test.ts` 覆盖单主链旁路、转换状态机与合成公开事件 usage |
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
- usage/转换单测使用合成公开事件，只证明本仓库解析、去重与状态机，**不证明**真实宿主事件顺序、abort 行为或预置 `result` 可见性（见「运行时未知」）。Live Compact 预置 native 单测同理只用合成结果证明识别、判定、赋值与日志，**不证明**真实宿主中 `native.messages` 可写或被原样采用。
- 依赖版本固定：`@opencode/plugin@2.5.0`；devDependencies 使用近期稳定的 TypeScript 与 `@types/bun`。
- 提交信息使用简体中文；`bun.lock` 必须提交。

## 关键约束

### 通用

- **标识符一律 ASCII 英文**（变量、函数、类型、字段、包名、模块名）；文档、注释、日志文本、测试标题使用简体中文。
- **无配置开关**：不读取 `ctx.options`，不新增环境变量或配置项；所有行为固定启用。
- **本插件必须排在 opencode `plugins` 数组末尾**：hook 按注册顺序执行，只有最后注册才能看到其他普通插件对 `system`/`messages` 的最终修改。顺序检查忽略 `source.type === "builtin"` 的内建插件（其相对位置不受用户配置控制），只对后面仍有普通插件的情况尽力提示，失败必须静默跳过。
- **hook 与事件回调绝不能抛错**：`guard.handle`/`handlePublicEvent` 全程 try/catch，内部错误写 `error`（scope 为 `hook`/`event`/`setup`/`event-subscription`）后原样放行。logger 的 `write` 永不 reject，写入失败只 `console.error`。
- **范围控制**：插件只读写 `event.system`（mem 修复）与出站 `event.messages`（phase 恢复/提示），只读检测预置 `result`；唯一例外是能明确识别为 Live Compact 的预置结果，只对 `native.messages` 单次赋 phase 恢复后的历史（见「预置结果」一节，不改 `event.messages`、不替换 `result` 本身）。订阅公开事件（只读），写自身内存状态与日志目录；不解析 HTTP、不做轮询/回扫、不修改仓库外其他文件。测试只使用系统临时目录。

### 单主链与 hook

- **只注册三种 hook，title 完全不注册**：不处理 title 事件，不产生自身或 `title → context` 的 violation，不建不更新任何基线。`RequestKind` 仅 `"context" | "compaction" | "generate"`。
- **`lastContext` 是唯一主链前驱**：只由 `context` 在安全修复后提交（快照含修复后 system 与候选 messages）。`compaction` 只与它比较、不覆盖它；`generate` 完全旁路主链。每 session 状态按 `sessionID` 隔离（含独立 session 的 btw 子会话），LRU 上限 32，状态只在内存。
- **请求序号**：每 session `requestSeq` 计数器仅由已提交的 `context`/`compaction` 推进，`generate` 不占号。序号是 Guard 内部序号；primary `usage.requestSeq` 恒 `null`、不与该序号绑定，禁止以事件顺序猜测对应关系对外宣称。
- **比较在修复后进行，mem/phase 独立提交**：先构造 mem 候选（system）、phase 候选（messages）并预构造各实际组合快照（本地候选，不重新读取事件属性），再对实际出站组合与 `lastContext` 比较；`violation` 只表示修复后实际出站的残余变化，完全修复后不虚报。两项出站赋值各自单属性提交、互不回滚，**不得宣称跨属性整体原子**：mem 赋值失败按未修复 system 快照继续，phase 失败按实际已提交组合选快照，`fixed` 只统计实际成功项（见 mem/phase 一节）。`snapshotRequest` 在规范化与任何出站赋值前显式拒绝顶层稀疏 `messages`（空洞抛错走安全 `error`，避免 mem 已提交后 diff 才失败）；该保证只针对顶层数组，不扩大声称到 `content` 数组。
- **判定优先级不可改变**（已存在主链前驱时）：`context` 的 transition 分支优先——同边可同写 `transition` 与 `model-switch`（跨模型时 `system` 差异不写 `violation`），同模型独立 `system` 异常才写 `transition: true` 的 `violation`；非 transition 边为 `model-switch` > `violation` > `chain-edge`。`compaction` 为 `model-switch` > `violation`；`generate` 无主链判定。模型比较用稳定序列化比较 `providerID`/`id`/`variant`，任一不同即切换。
- **`chain-edge` 提供分母**：仅正常可比的 `context` 追加边写 `chain-edge`（`requestSeq`/`prevRequestSeq`/`prevTotalBytes`/`commonPrefixBytes`/`model`），与正常边 `violation` 同字节口径可加总。`model-switch` 单列、不进普通破坏率分母；`transition` 边字节仅作转换诊断、单列，且与 `model-switch` 同边双记时字节只在 `transition` 一条上、勿双计。三类事件带字节字段，`model-switch` 及其他事件不带。
- **首条请求**：首条 `context` 只建主链基线且不写主链边日志（mem 诊断类日志在无前驱时按既有门槛抑制）；无主链前驱的 `compaction` 只登记尝试（前驱序号 0）；无主链前驱的 `generate` 不写 `phase-diagnostic`。`no-baseline` 对每 session 最多提示一次。
- **状态同步提交后再写日志**：请求判定与状态提交全程同步完成，日志写入等待不得让旧请求回写新状态；未捕获异常（如快照不可构造）丢弃本轮待写日志且不提交主链快照，只记 `error`——但已先行生效的 donor 重判定与 transition 摘除不回滚（见生命周期一节）。

### `generate` 旁路（保留项不得误删）

- `generate` 不进入主链：不产生 `violation`/`chain-edge`/`transition`/`model-switch`，不更新 `lastContext`/`lastContextSeq`/`requestSeq`/`lastContextWithMemory`/`phaseDonor`，不消费/不清除 `pendingTransition`、`pendingCompaction` 或未结算计数。
- 旁路仍保留两项既有能力，改代码时不得以「旁路」为由删除：只读使用 mem 参照作判定并可修改本次出站 `system`（记 `fix`/`memory-changed`/`fix-skipped`）；phase 只读诊断（见下）。

### compaction 生命周期与 transition 状态机

- `compaction` 提交登记尝试并令 `unsettledCompactionCount` 加一，`pendingCompaction` 保存最近一次尝试 `{ seq, prevSeq, ambiguous }`，并推进 `requestSeq`。预置 `result` 时同样登记尝试。主链推进不遗忘旧尝试：已提交 `context` 只清除 `pendingTransition`，不得清除未结算计数或 `pendingCompaction`。
- **终止结算按计数与整批粘滞歧义**：同一批次内一旦出现多个未结算尝试，最近尝试的 `ambiguous` 置真并整批粘滞，计数递减不恢复 `false`。无未结算尝试时不结算、不置转换（usage `requestSeq: null`）；多于一个未结算时只递减计数，usage `requestSeq: null`、不置转换；恰一个未结算时结算最近尝试——**最终只有 `pendingCompaction` 存在、`ambiguous: false` 且 `prevSeq` 仍匹配当前 `lastContextSeq`（无基线为 0）时才回填 usage `requestSeq`，且仅 `ended` 置 `pendingTransition`**。歧义整批最终同样 `seq: null`、不置转换；计数归零后下一批新尝试重新判定、可恢复。前驱已被超过的旧尝试只结算不豁免。不同事件 `id` 的重复真实终止与另一次尝试的真实终止无法区分归属，可能误递减/误结算，此为剩余限制；相同事件 `id` 重复投递整条去重。
- **转换消费不可泄漏**：`context` 处理开始即把当前 `pendingTransition` 从 session 摘除（匹配者用本地变量判定，不匹配者作废），后续快照构造等任何步骤抛错时标记已作废，不得留给下一条 `context`；已提交 `context` 时再次幂等清除。无主链前驱时不得为首条 `context` 写 `transition`；`generate` 不得消费或清除标记。
- `transition` 吸收预期历史替换：模型同时切换时同边写 `transition` + `model-switch`，跨模型 `system` 差异不写 `violation`；同模型独立 `systemChanged` 时仍写 `transition: true` 的 `violation`，不得吞掉。
- **预置结果**：`kind === "compaction" && event.result !== undefined` 时不做 mem 检查/修复、快照与一切主链判定（不记 `violation`、`model-switch`），只登记尝试；转换仍只由 ended/failed 决定。普通预置结果完全只读，并不记修复诊断。唯一例外：能按 Live Compact 源码实际产物明确识别时——`result.metadata.liveCompact` 为 `replacement-noop`/`replacement-v1`、`keepID === null`、`liveCompactInputID` 为非空字符串且 `native.messages` 为数组（字段只按自有可枚举数据属性读取，读取失败/畸形即不识别）——才对 `native.messages` 运行既有 `planPhaseCompaction`（同一 donor/窄回退），成功时去掉计划末尾的一次性提示后把恢复历史以新数组单次赋给捕获的 `native.messages`，不改 `event.messages` 或任何原消息对象、不替换 `result` 或其其他字段；记 phase `fix` 且 `hintAppended: false`。无 donor/已有 reminder/历史不匹配记既有 `fix-skipped`；提交失败记 `history-mismatch`/`commit-failed` 且不改原数组。识别与提交失败不得抛错冒泡。

### mem 修复（保留既有约束）

- **判定口径**：system 逐 part 完全相等（顺序、数量、`type`、`text`、`cache` 任一不同即变化；part `metadata` 不参与）。messages 只允许末尾追加（长度不得缩短、公共前缀逐条哈希一致），消息元素级 `metadata` 不参与；content 可为 string、单 part 或 part 数组，string 与单个 text part 必须等价。
- **识别**：「整段即块」——trim 后以 `<memory_context>` 开头、`</memory_context>` 结尾；禁止用「包含两个标签」判定，避免引用模板文本误判。
- **只处理两种无歧义形态**：A：`C === P 去掉 mem part` → 插回索引 `k`；B：`C === P.slice(0, k)` → 追加到末尾。其他只记 `fix-skipped`。文本改变/索引移动只记 `memory-changed`，绝不覆盖新内容。
- **参照隔离**：`lastContextWithMemory` 只由恰含一个记忆块的主链 `context` 深拷贝更新，复制失败或含共享内存则清空；`compaction`/`generate` 只读使用。自动修复单独复制记忆块，组合快照预构造后对 `event.system` 单属性赋值；修复副本不得成为新参照（尤其情形 B 不得丢失原尾段）。
- **独立提交与失败降级**：mem 赋值与 phase 赋值互不回滚，禁止宣称整体原子。`event.system` 赋值失败时撤销本次 fix 成功声明，改记 `fix-skipped(reason: "commit-failed", index, shape)`，并按实际未修复（上游）system 的预构造快照继续比较、状态推进与转换消费；后续阶段抛错才走外层 `error` 丢弃路径。
- **只补 `memory_context`**：尾段 part 丢失不修，残余进入 `violation`。多 mem part、`ambiguous-baseline`、`no-baseline`、`commit-failed` 按 README 枚举记录，不得猜测。

### phase 逻辑（保留既有约束）

- **独立于通用快照**：donor 只从 `context` 建立；完整恢复判定要求「donor 去掉 reminder part 后逐消息、逐 part 精确等于当前公共前缀」，允许末尾追加任意新消息（不限制 suffix 角色/类型）。完整匹配失败时只做窄回退：`match.commonMessageCount > donor.messageIndex`（宿主消息及其之前历史精确匹配，计数含 ephemeral 窄例外的容忍结果）时允许继续既有宿主形状校验并恢复，宿主之后的历史可截断或变化；宿主本身或其之前历史不一致时仍为 `history-mismatch`。不得放宽 `scan.invalid`、已有 reminder 等既有安全检查；该回退只作用于 `planPhaseCompaction`，`diagnosePhase`/`matchPhasePrefixSnapshots` 的完整匹配口径（`matched`）不变。
- **每次 `context` 最早同步阶段先清空旧 donor**，仅成功确认新合法唯一 donor 后才赋值；`absent`/`ambiguous`/形状异常/无法精确编码值一律保持失效，后续抛错或交错不得留下旧 donor。`compaction`/`generate` 不建立、更新或清空 donor。
- **识别严格**：`type === "text"`、`synthetic === true`、`metadata["oh-my-opencode-slim.phaseReminder"] === true`；宿主必须是 user、content 为 part 数组且至少有一个非 reminder part。
- **指纹**：在 role 与逐 part 内容外精确包含稳定消息 ID、消息级 `native` 与 `providerMetadata`；不得影响通用 `violation`/mem 哈希。字段与出站重建只使用自有可枚举数据属性，保留原消息原型并用 `Object.defineProperty` 复制键（含 `__proto__`），禁止 `{}` + 赋值触发继承 setter；getter、空洞、稀疏数组、额外数组属性等保守跳过。Date/Map/Set/函数/symbol/循环引用及 ArrayBuffer/SharedArrayBuffer/TypedArray/DataView 等二进制媒体统一不支持、禁止退化为 `{}` 或 base64 编码；共享 `hash.ts` 语义保持不变。
- **恢复单属性提交**：基于判定阶段同一稳定快照本地构造完整下一 `messages` 数组，最后由 guard 对 `event.messages` 单次赋值，禁止重新读取 `event.messages` 判定。赋值失败记 `fix-skipped(history-mismatch, firstMismatchReason: "commit-failed")`，评估按实际已提交组合选预构造快照（mem 已提交用未恢复候选，未提交用两者皆未提交的候选）；phase 失败不得回滚已成功的 mem，反之亦然，禁止宣称跨属性整体原子。`MessageLike.content` 保持 readonly；只替换原宿主消息 + 末尾追加固定独立 user 提示 `{ role: "user", content: [{ type: "text", text }] }`，不附加额外 metadata、不并入既有消息。Live Compact 预置例外同为单属性提交，但目标是捕获的 `native.messages`：去掉计划末尾提示后以新数组赋值，不改 `event.messages`/原消息对象，失败同样记 `commit-failed`（见「预置结果」）。
- **出站隔离**：恢复的 reminder 与提示不得进入已提交的 `lastContext` 快照、`lastContextWithMemory` 或 `phaseDonor`；`compaction` 的恢复候选快照只用于当次残余评估，不落主链。Live Compact 预置例外下，恢复后的历史（无提示）进入 `native.messages` 持久化视图是其目的，但仍不得进入上述快照/参照/donor；提示在该路径一律不落盘。
- **ephemeral 窄例外**：仅整份 donor 均为 part 数组形态、仅 donor 记录精确位置在 compaction 对应位置保持同一 `{ type: "ephemeral" }` 或完全无 cache 时容忍；strip 后索引单独计算（marker 与 reminder 同宿主且在其后才减一；marker 在 reminder 自身不建对应位置）；其他 cache 位置/类型、其他字段变化在宿主本身或其之前历史仍 `history-mismatch`（该容忍结果计入 `commonMessageCount`，参与窄回退阈值判定）。禁止全局忽略 cache，禁止为既有消息补写 cache hint；恢复 part 按 donor 深拷贝原样插回。
- **`generate` 只读诊断**：phase 部分不得修改 event（mem 出站修复除外）；仅当存在主链前驱且状态变化时写 `phase-diagnostic`（`no-donor`/`reminder-present`/`reminder-missing-with-matching-prefix`/`history-mismatch`），只记计数/索引，不记正文；状态经 `lastPhaseDiagnostic` 去重。该诊断仍按完整匹配口径判定，不采用 compaction 窄回退。

### 公开事件、usage 与运行时未知

- **订阅范围与循环**：`src/index.ts` 通过 `ctx.event.subscribe({ types, signal })` **只订阅四类终止事件** `session.step.ended/failed`、`session.compaction.ended/failed`，不订阅、不处理 `session.step.started`；`processPublicEvent` 对四类之外的类型静默忽略；`ctx.event` 缺失、订阅抛错或流出错时只记 `error` 并降级为无 usage/无转换，hook 照常工作。循环逐条触发 `handlePublicEvent`（状态在首个 await 前同步完成）但**不等单条日志落盘**才处理下一条，在途任务收集后于流收尾时统一 `Promise.allSettled` 等待结算（logger 串行写入保证顺序）；cleanup 时 abort，`waitEventLoop` 仍保留至多 1 秒兜底。单条失败吞错不影响其余，不得产生 unhandled rejection。
- **不做回扫与 HTTP 解析**：用量只来自上述终止事件；禁止新增 idle 回扫、轮询或响应解析。缺失用量记 `unreported`，禁止补 0、禁止用其他来源猜测。
- **`tokens` 解析**：只取 `data.tokens.{input,output,reasoning}` 与 `data.tokens.cache.{read,write}` → 输出 `input/output/reasoning/cacheRead/cacheWrite`；非有限数字按缺失记 `null`。五项全缺失 → `tokensState: "unreported"` 且 `tokens: null`；五项全 0 → `"zero"`；其余 → `"reported"`（缺失项为 `null`）。
- **`usage` 字段冻结**：`{ type: "usage", sessionID, kind, source, assistantMessageID, finish, requestSeq, tokensState, tokens }`。step 来源 `kind: "primary"`、`assistantMessageID` 取数据字符串、`finish` 取字符串或 `null`；compaction 来源 `kind: "compaction"`、`assistantMessageID` 与 `finish` 恒 `null`。禁止写入 `cost`、错误正文、提示词/响应正文、`native`/`providerMetadata`、agent 或模型对象。
- **primary 不绑定序号**：step 终止事件缺少非空 `assistantMessageID` 时不记；重复终止按 `assistantMessageID` 去重只记一条。`usage.requestSeq` 对 primary **恒为 `null`**，不建立任何候选、绑定表或 started 状态；准确的 `assistantMessageID` 原样保留，供 `ocstats` 等外部按 ID 精确 join。compaction usage 的 `requestSeq` 只按未结算计数与整批粘滞歧义的结算规则填写（见生命周期），禁止按事件顺序猜测回填。
- **去重上限**：公开事件 `id`（每 session）集合与已终止 `assistantMessageID` 集合上限均为 256，按插入顺序淘汰最旧；重复 `id` 整条忽略（含生命周期效果），无 `id` 不去重。畸形事件、缺 `sessionID`、step 缺 `assistantMessageID` 静默忽略，抛错访问器按缺失处理，绝不冒泡。
- **运行时未知（不得写成已验证）**：真实宿主 `ctx.event.subscribe` 可用性与四类终止事件的真实形状、abort 时发 failed/ended 的行为、一般预置 `compaction.result` 可见性均尚未实测；Live Compact 预置结果的识别字段与本次 `native.messages` 提交方式按其本机源码与合成单测验证，只证明本仓库的识别/判定/赋值/日志，不证明真实宿主中 `native.messages` 属性可写或后续原样采用恢复数组。文档与结论只能引用单测证据层级（合成终止事件），live 验证前不得宣称 compaction 终止必然回填 `seq` 或置转换。

### 日志

- **轮转与权限**：当前文件上限 10 MiB，保留 3 份备份；POSIX 专用目录 `0700`、文件 `0600`。异常正文与堆栈分别限 1000/4000 字符，控制台摘要省略异常正文。
- **摘录限制**：单条 `violation` 约 8KB 内；system 摘录每侧 ≤200 字符，消息摘录首尾各 ≤120 字符；`usage`/`phase-diagnostic` 只记计数与标识，不记正文。
- **逐 part 字节只存内存快照**：`{hash, bytes}` 放 `RequestSnapshot.messageParts` 与 `SystemPartSnapshot.bytes`，只用于 `prevTotalBytes`/`commonPrefixBytes`；禁止把逐 part 数组或 `bytes` 写入 `MessageSnapshot`、诊断子对象或任何日志事件。既有子对象键集合保持不变。
- **下游联动**：`ocstats` 当前尚未识别 `chain-edge`/`transition`/`model-switch`/`usage`，同步拆为后续阶段；本仓库文档不得声称统计界面已完整展示这些事件，控制台摘要与 JSONL 原始字段为准。新增事件类型时同步更新 `README.md` 事件表与本节。

## API 事实来源

实现以本仓库安装的 2.5.0 类型为准（该类型包含 title 字段，但本插件按单主链设计**不注册 title**）：

- `node_modules/@opencode/plugin/dist/promise/plugin.d.ts`
  - `Plugin.define({ id, setup(ctx) })`；`ctx.session.hook(name, cb)` 返回 `{ dispose() }`；
  - `ctx.plugin.list()`；公开事件订阅在本仓库以防御式本地接口声明（可选 `ctx.event.subscribe`），真实可用性未实测。
- `node_modules/@opencode/plugin/dist/promise/session.d.ts`
  - `SessionContext` / `SessionCompaction` / `SessionGenerate` 字段（`SessionTitle` 存在但不使用）；
  - hook 名与事件字段：`sessionID`、`model`、`system`、`messages`、`options`、`agent`、`tools`。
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
  - `dist/server/index.js` 约 5880-5886 行：context 路径在发现 phase/council/backgroundJobBoard tagged part 后，对最后一个非 volatile、content 非空消息的末 part，若 `cache === undefined` 则设置 `cache: { type: "ephemeral" }`；该标记是 request-scoped，本插件窄例外只针对此精确形状。
  - `dist/server/index.js` 约 5960-5984 行的 v2 compaction bridge 只遍历 `event.messages` 的 `content` 过滤 tagged part（phase reminder、council inject、goal pointer）；若消息只剩空 parts 会删除整条消息；不补写 ephemeral 标记。
  - `generate`（warming）路径不注入、也不 strip phase reminder；本插件在 generate 上只做只读 phase 诊断（messages 不改），mem 出站修复仍可改 system。
- `opencode-live-compact`（本机同工作区，只读参考）`src/hooks/replacement.ts`：其 compaction hook 无论 noop 全量回放还是真实 replacement 都在 `event.result` 预置结果，`metadata` 含 `keepID: null` 与计划 id，`liveCompact` 分别为 `replacement-noop`、`replacement-v1`，且 `native.messages` 为最终持久化/后续请求使用的消息视图；本插件只按此明确形态识别并单次赋值 `native.messages`（见「预置结果」）。
- 失败案例：`/Users/zhangxiao/Downloads/compaction_debug_2.md`（只读）。结构为「核心指令 part + memory_context part + 尾段 part」；warm/compaction 请求只剩核心指令。
- compaction hook 执行时 summary prompt 尚未追加（已知宿主行为，本插件快照天然缺该条）；OpenCode v2.5.1 中 compaction hook 对 `messages` 的修改只影响 outgoing summary call，不写回持久历史，上游预置 `result` 时则无实际出站请求（预置形态的 live 可见性未实测）。
- 实测（2026-12-09 历史记录）：相邻 context 请求间 tool part 状态过渡会产生预期内 violation；「包含两个标签」识别曾误判 AGENTS.md 引用的模板文本，现改为「整段即块」并有回归测试。

## 日志 schema（摘要）

默认 `~/.local/share/opencode/cache-guard/events.jsonl`，一行一个 JSON，logger 自动补 `ts`。`kind`/`prevKind` 取触发 hook 名，仅 `context`/`compaction`/`generate`。字节字段仅 `violation`/`chain-edge`/`transition` 带（`prevTotalBytes`、`commonPrefixBytes`，UTF-8 字节）：只统计 system + messages 内容 part（不含 tools 与框架字节），按「system 在前、messages 在后」拼接流计算，`0 <= commonPrefixBytes <= prevTotalBytes`；system 精确到分歧 part 内码点边界，messages 精确到 part 边界；纯尾部截断时差值是被截尾部字节，当前更短请求仍可能全量命中。下游近似破坏率 `(prevTotalBytes - commonPrefixBytes) / prevTotalBytes`，分母为 0 时自理；普通主链分母 = `chain-edge` + 正常边 `violation`，`model-switch` 与 `transition` 单列。

- `violation`：`sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、字节字段、`requestSeq`、`transition`（普通边 `false`，transition 边上的独立 system 异常为 `true`）、`system`（含 `firstDiffIndex`/`charIndex`/摘录）、`messages`（含长度/`historyReplaced`/`historyShortened`）、`fixed`（任一安全修复执行成功）。
- `chain-edge`：`sessionID`、`kind: "context"`、`requestSeq`、`prevRequestSeq`、字节字段、`model`。
- `transition`：`sessionID`、`kind: "context"`、`requestSeq`、`compactionSeq`、`prevRequestSeq`、`systemChanged`、`messagesChanged`、字节字段、`model`、`prevModel`。
- `model-switch`：`sessionID`、`kind`（`context`/`compaction`）、`requestSeq`、`prevRequestSeq`、`prevModel`、`model`、`systemChanged`、`messagesChanged`；无字节字段。
- `usage`：`sessionID`、`kind: "primary" | "compaction"`、`source: "step-ended" | "step-failed" | "compaction-ended" | "compaction-failed"`、`assistantMessageID`（compaction 为 `null`）、`finish`（compaction 为 `null`）、`requestSeq`（primary 恒 `null`，靠 `assistantMessageID` 外部 join；compaction 按未结算计数与整批粘滞歧义结算，未结算/歧义/前驱过期时为 `null`）、`tokensState: "reported" | "zero" | "unreported"`、`tokens: { input, output, reasoning, cacheRead, cacheWrite } | null`（缺失项为 `null`；整体缺失时 `tokens` 为 `null` 且状态 `unreported`）。
- `memory-changed`：`reason: "text" | "index"`、`prevIndex`、`currIndex`，及按 reason 不同的长度/摘录字段。
- `fix`：
  - mem：`rule: "memory-context-restore"`、`kind`、`index`、`memTextLength`、`shape`；
  - phase：`rule: "phase-reminder-restore"`、`kind: "compaction"`、`index`（消息索引）、`partIndex`、`messageCount`、`reminderTextLength`、`hintAppended`（普通 compaction 为 `true`；Live Compact 预置 native 恢复不持久化提示，为 `false`，是该路径成功的唯一日志区分，无新字段）。
- `fix-skipped`：
  - mem reason：`no-baseline` / `system-mismatch` / `multiple-memory-parts` / `ambiguous-baseline` / `commit-failed`（附 `index`、`shape`）；
  - phase reason：`no-donor` / `reminder-present` / `history-mismatch`（含 `commit-failed` 首异原因）；附 `messageCount`、`taggedPartCount`、donor 索引与 `commonMessageCount`/`truncated` 等计数指标；`history-mismatch` 另含 `firstMismatchMessageIndex`、`firstMismatchPartIndex`、`firstMismatchReason`（枚举见 README 事件表），只记索引与类别，不记正文。
- `phase-diagnostic`：`kind: "generate"`、`status` ∈ `no-donor` / `reminder-present` / `reminder-missing-with-matching-prefix` / `history-mismatch`，以及 `messageCount`、`taggedPartCount`、`donorMessageCount`、`donorMessageIndex`、`donorPartIndex`、`commonMessageCount`、`truncated`；相同状态不重复写。
- `warning`：`code: "plugin-order"`。
- `error`：`scope`、`message`、`stack`。
