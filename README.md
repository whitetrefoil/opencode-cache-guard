# opencode-cache-guard

面向 **opencode v2 插件系统**的提示词前缀缓存守卫。它监控同一 session 的相邻请求是否只在上一轮提示词末尾追加内容，并把非追加变化写入 JSONL 日志；同时内置一条针对 `opencode-mem` 的 `memory_context` 丢失修复。

初版固定启用全部行为，**没有配置开关**。

## 功能

- 注册 `context`、`compaction`、`generate`、`title` 四种 session hook，覆盖主请求与辅助请求。
- 每个 session 保存上一轮请求快照：
  - `system` 要求**逐 part 完全相等**（顺序、数量、文本、cache 提示均一致，`metadata` 不参与）；
  - `messages` 要求长度不缩短，且公共前缀逐条指纹一致；
  - 任一条件不满足就写 `violation` 事件，并附首个分歧位置、长度和截断摘录。
- 内置修复 `memory-context-restore`：
  - `opencode-mem` 只在 `context` hook 注入 `<memory_context>`，`generate`、`compaction` 等请求会丢失该 part；
  - 仅当丢失形态可无歧义还原时，把上一轮同位置的 `memory_context` part 原样插回；
  - 文本被改变、位置移动、其余 system 也变化等情况只记录，不修复。
- 每 session 状态使用 LRU，最多保留 32 个 session；不落盘。

## 安装与注册

1. 在本仓库安装依赖（插件运行所需依赖固定为 `@opencode/plugin@2.5.0`）：

   ```bash
   cd /path/to/opencode-cache-guard
   bun install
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

- 目录不存在时自动递归创建；每行一个 JSON 事件。
- 每条事件同时通过 `console.warn` 输出一行摘要，可在 opencode 服务日志中直接看到。
- 日志写入失败只输出 `console.error`，不会让请求失败，也不会中断插件。
- `violation` 单条事件控制在约 8KB 内：system 分歧点前后各最多 200 字符，消息摘录首尾各最多 120 字符；消息正文只存哈希与轻量摘录，不存全文。
- **日志会包含提示词片段的摘录，按敏感数据处理。**

### 事件类型

| `type` | 触发场景 | 关键字段 |
| --- | --- | --- |
| `violation` | 相邻请求的 system 不完全相同，或 messages 不是纯末尾追加 | `sessionID`、`kind`、`prevKind`、`agent`、`model`、`systemChanged`、`messagesChanged`、`system`、`messages`、`fixed` |
| `memory-changed` | 当前请求恰有一个 `memory_context`，但文本改变或索引移动 | `reason: "text" \| "index"`、`prevIndex`、`currIndex`、长度与摘录 |
| `fix` | 命中可安全恢复的 `memory_context` 丢失形态并已插回 | `rule`、`kind`、`index`、`memTextLength`、`shape: "A" \| "B"` |
| `fix-skipped` | 检测到 mem 丢失/异常，但不能安全修复 | `reason`：`no-baseline`、`system-mismatch`、`multiple-memory-parts`、`ambiguous-baseline` |
| `warning` | 插件顺序等环境警告 | `code: "plugin-order"`、`index`、`total` |
| `error` | hook 或 setup 内部错误（已捕获，请求继续放行） | `scope`、`message`、`stack` |

`violation.system` 包含 `prevLen`、`currLen`、`firstDiffIndex`、`charIndex`、`typeChanged`、`cacheChanged`，以及分歧 part 的 `before`/`after` 摘录。`violation.messages` 包含 `prevLen`、`currLen`、`firstDiffIndex`、`historyReplaced`、`historyShortened`，以及首个分歧消息的 `role`、`textLength`、`head`/`tail`。

## 监控语义

- 每个 session 的第一条请求只建立基线，**不记日志**（包括不记 `fix-skipped`）。
- 之后每次请求先尝试 mem 修复，再用**修复后的最终状态**与上一条请求比较：
  - system 任意 part 的 type、text、cache 变化，或顺序/数量变化，均视为违规；
  - messages 只有长度不缩短、公共前缀逐条一致才算通过；
  - 消息元素级 `metadata` 不参与指纹。
- system 与 messages 的判定互相独立；一次请求可以同时记录 `fix` 和 `violation`。
- `violation.fixed` 表示本次请求是否同时执行了 mem 修复。
- `title`、`compaction` 等辅助请求与主请求共享 session 状态，因此它们的合法差异也会产生 `violation`；初版不抑制，用 `kind`/`prevKind` 区分。`kind`/`prevKind` 的取值是触发请求的 hook 名：`context`、`compaction`、`generate`、`title`。
- 对从未出现过 `memory_context` 的 session，第二条及之后的请求会记录一次 `fix-skipped(no-baseline)`，说明没有修复参照；同一 session 只提示一次，避免刷屏。

## 内置修复规则 `memory-context-restore`

识别 `memory_context` part：**整段即块**——`part.text` 去除首尾空白后以 `<memory_context>` 开头、以 `</memory_context>` 结尾（与 opencode-mem 的独立 part 注入格式一致）。指令文档中引用的模板文本（标签嵌在长文本中间）不会被误判。

设 `P` 为最近一次恰含一个 mem part 的请求的 system（修复后状态），`k` 为该 part 的索引；`C` 为当前请求的 system：

- `C` 恰有一个 mem part：
  - 文本与 `P[k]` 相同且索引相同：正常，不处理；
  - 文本不同：记录 `memory-changed(text)`，**不修复**；
  - 文本相同但索引不同：记录 `memory-changed(index)`，**不修复**。
- `C` 没有 mem part：
  - **情形 A**：`C.length === P.length - 1`，且 `C` 等于 `P` 去掉第 `k` 项：把 `P[k]` 原对象插回索引 `k`；
  - **情形 B**（失败案例形态）：`C.length === k`，且 `C` 等于 `P.slice(0, k)`，即 mem 及其后 part 一并丢失：把 `P[k]` 追加到 `C` 末尾；
  - 其他情况（其余 system 也变了）：只记录 `fix-skipped(system-mismatch)`，不修复。
- 没有 `lastWithMemory`：不修复，只提示一次 `no-baseline`。
- 参照中的 mem part 不唯一，或当前有多个 mem part：不修复，记录对应 `fix-skipped`。

修复直接修改 hook 事件的 `event.system`，并复用上一轮的 part 对象（保留 cache 等字段）。修复后更新 `last` 与 `lastWithMemory`。修复判定独立于 messages 追加性。

### 明确不修复的情况

- `memory_context` **改变**而不是丢失；
- `memory_context` 只是**移动索引**；
- 当前 system 同时丢失/改变了其他 part，无法无歧义还原；
- 多个 `memory_context`；
- 案例中 `</memory_context>` 之后的**尾段 part 丢失**：本插件只补 `memory_context`，尾段丢失仍会出现在 `violation` 里，按计划另行修复。

## 局限

- **状态只在内存中**：opencode 重启后首条请求只重建基线；在重新出现一次正常 `memory_context` 请求之前，没有可用于恢复的参照。LRU 最多 32 个 session，超出后最久未访问的 session 状态被淘汰。
- **compaction 快照缺 summary prompt**：compaction hook 在 opencode 追加 summary prompt 之前执行，所以本插件记录的是被摘要的转录；compaction 之后的下一条请求与快照的 messages 差异属于预期。
- `title`、`compaction` 等辅助请求会产生预期内的 `violation` 日志，初版不做抑制。
- **工具 part 状态过渡是预期噪声**：相邻请求之间 tool part 的状态变化（如 pending→completed）会改变消息指纹，产生 `violation`。非文本 part 按全部字段做指纹，未发送给模型的字段变化也可能被计为差异。
- **多个独立 `memory_context` part 时不修复**：无法确定正确前缀，只记录 `fix-skipped(multiple-memory-parts)`。注意：早期版本用「包含两个标签」识别，曾把 AGENTS.md 中引用的注入模板误判为 mem part（2026-12-09 实测发现），现已改为「整段即块」识别；若再看到该跳过事件，说明确实存在多个独立注入块。
- `opencode-mem` 的 `memory_context` 文本若每一轮都变化（例如包含时间戳），会持续记录 `memory-changed`，本插件不修复。
- 插件顺序检查依赖 `ctx.plugin.list()` 的返回 shape；调用失败或拿不到自身 id 时跳过检查，不会影响插件运行。

## 开发

```bash
bun install
bun test
bunx tsc --noEmit
```

- `src/index.ts`：opencode 插件接线（四种 hook、顺序检查、cleanup）。
- `src/guard.ts`：规范化、快照、追加性比对、mem 修复判定与执行。
- `src/state.ts`：每 session LRU 状态。
- `src/log.ts`：JSONL logger 与单行摘要。
- `test/`：单元测试（简体中文用例标题）。
