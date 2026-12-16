# 桌面启动方法

安装和登录要求见 [README](../../../README.md#gemini-委托与协作)。桌面主会话按 [Skill](../SKILL.md#先判断用户意图) 选择模式和推理强度。以下为桌面请求，勿传内部 Worker 的 `readOnly`、`progress` 等字段。

## 准备任务

在持久 Node REPL 中从真实路径导入 `desktop.mjs`。下例使用默认技能目录。若设置了 `CODEX_HOME`，将 `home` 的输入换成当前技能清单中 `codex-gemini-workflow/SKILL.md` 所在目录。每次启动传当前 `nodeRepl.requestMeta`，由入口读取 App 的 `thread_id` 和 `turn_id`。若当前 REPL 在升级前已加载旧入口，给导入地址加 `?terminal` 重新导入，保留现有任务句柄。

```js
const fs = await import("node:fs")
const { pathToFileURL } = await import("node:url")
const home = fs.realpathSync(nodeRepl.homeDir + "/.codex/skills/codex-gemini-workflow")
const workflow = await import(pathToFileURL(home + "/scripts/desktop.mjs").href)
const cwd = "D:/code/example"
```

以下 `task` 三选一，保留原请求供续接。`cwd` 为 Git 工作区绝对路径。只读任务自动采集基线。点评默认检查暂存和未暂存差异，`review` 可指定 `commit`、`base` 或 `uncommitted: true` 之一，另可附 `title`。

```js
const task = { mode: "delegate", action: "review", cwd,
  goal: "点评最近一次提交", review: { commit: "HEAD" } }
// 简单定位可改用 { mode: "delegate", action: "analyze", cwd, goal: "找出 CLI 入口", effort: "low" }
```

两种写入都要明确授权、至少一处允许写入的路径和各项目的原始基线。全权委托按用户要求传 `decisions`、`excludedPaths`、`acceptance`、`checks`，缺省为空数组，不自行追加要求。

```js
const task = { mode: "delegate", action: "execute", cwd, authorized: true,
  goal: "全权修复查询参数丢失问题", allowedPaths: ["src/parser.ts", "tests/parser.test.ts"],
  baseline: workflow.snapshot(cwd) }
```

协作须传齐数组，至少一条验收条件。无自动检查时传 `checks: []` 并给出人工核验标准。旧版完整写入请求默认 `collaborate/execute`，新请求显式填写两项。

```js
const task = {
  mode: "collaborate", action: "execute", authorized: true, cwd,
  goal: "保留查询参数的空值和重复键", decisions: ["维持现有公开 API"],
  allowedPaths: ["src/parser.ts", "tests/parser.test.ts"], excludedPaths: [],
  acceptance: ["a=&a=2 保留两个值", "解析器现有测试通过"],
  checks: ["node --test tests/parser.test.ts"], baseline: workflow.snapshot(cwd)
}
```

路径相对 `cwd`，使用正斜杠，不带尾斜杠或通配符。`.` 表示整个目录，排除项优先。初始已改文件整文件受保护。冲突和脏子模块会阻止运行。指纹覆盖 Git 可见的未跟踪文件，不含忽略文件及仓库外路径。异常时保留现场，不自动回滚。

### 跨项目写入

聊天打开在 A 时也可以直接修改用户指定的 B。只需 B 的文件时，以 B 为任务的 `cwd` 并在 B 采集基线。如果 A 和 B 在同一个 Git 仓库，使用仓库根目录作为 `cwd`，用相对路径分别授权。两个独立仓库需要一起处理时，用 `workflow.workspace(绝对目录, 允许路径, 排除路径)` 采集真实目录和基线。以下示例允许读取 A，仅授权修改 B 的调色板。

```js
const task = {
  mode: "delegate", action: "execute", authorized: true,
  goal: "读取 A 的主题色，同步到 B 的调色板",
  ...workflow.workspace("D:/code/A", []),
  additionalWorkspaces: [workflow.workspace("D:/code/B", ["src/palette.ts"])]
}
```

协作开发也支持相同的 `additionalWorkspaces`，同时传入决策、验收条件和检查命令。要同时修改 A 和 B，将 A 的空数组替换为获准修改的相对路径。每个附加项目都用独立的 Git 根目录，目录不可重叠，各自的允许和排除路径只作用于本项目。无需手动传入 `addDir`。只读分析和点评不接受附加写入范围。

工作流把附加仓库交给 AGY 的 `--add-dir` 和只读 SDK。沙箱以工作区为边界，文件级范围由规划检查、执行指令和写后 Git 核对共同约束。越界修改会阻止交付，保留现场。主项目的 `changedFiles` 用相对路径，附加项目用带正斜杠的绝对路径。续接、返工和签收均沿用首次任务的完整授权与基线。

## 原生终端启动与收取结果

每次派发都执行下面两段 `functions.exec`。在同一持久 REPL 里准备好上文的 `workflow`、`task`。示例中的 `slot`、`run` 和 `task` 分别是本次终端记录、REPL 句柄和请求变量。并行任务分别命名。不要把任务正文、凭据或回合标识放进命令行。

第一段启动一个空的原生 Node 进程。它只接受一次任务，十分钟内没有收到任务会自行退出。短暂调用 Node REPL，将当前回合和请求通过 Windows 本地命名管道交给它。交接后任务运行不限时。

```js
const slot = "gemini-main"
const dir = await tools.mcp__node_repl__js({ title: "定位已加载的技能", code: "nodeRepl.write(home)" })
if (dir.isError) throw new Error("请先在 REPL 中准备任务。")
const host = await tools.exec_command({
  shell: "C:\\Windows\\System32\\cmd.exe",
  workdir: dir.content[0].text,
  cmd: "node scripts\\desktop.mjs --terminal", yield_time_ms: 1000
})
if (!host.session_id) throw new Error("终端未启动，请检查入口和环境。")
const { id } = JSON.parse(host.output)
store(slot, { id, session_id: host.session_id })
const handoff = await tools.mcp__node_repl__js({
  title: "交接 Gemini 任务",
  code: `const run = await workflow.connect(nodeRepl.requestMeta, ${JSON.stringify(id)}, task)`
})
if (handoff.isError) throw new Error("交接状态不明，核查原终端，禁止重发。")
text("任务已交给原生终端。")
```

第二段只收取原终端的输出。终端会话仍在时，`write_stdin` 用空输入继续接收。单次读取返回空值不会影响任务，也无需调用模型。首次启动时展开卡片一次。若外层让出执行，用 `functions.wait` 继续原 cell。

```js
// @exec: {"yield_time_ms": 3600000}
const { session_id } = load("gemini-main")
let pending = "", started = false, result
for (;;) {
  const part = await tools.write_stdin({
    session_id, chars: "", yield_time_ms: started ? 300000 : 5000, max_output_tokens: 64000
  })
  const lines = (pending + part.output).split("\n")
  pending = lines.pop()
  for (const line of lines) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (event.type !== "workflow_started") { result = event; continue }
    started = true
    if (event.cardId && tools.mcp__gemini_progress__show_progress) {
      try {
        const card = await tools.mcp__gemini_progress__show_progress({ id: event.cardId })
        text(card.isError ? "卡片不可用，任务继续。" : card.content[0].text)
      } catch {
        text("卡片不可用，任务继续。")
      }
      await yield_control()
    }
  }
  if (!part.session_id) break
}
if (!result || pending.trim()) throw new Error("终端未交回完整结果，请核实现场。")
text(result)
```

- 终端只展示启动信息和最终摘要。收到摘要且没有 `localResultLost` 后，在原 REPL 用 `const { result } = await run.finished` 读取本地结果供复核或续接。不要打印完整结果。摘要的 `moreDetails` 表示可按需查阅 `result.unresolved` 或 `result.worker`。`connect` 的第四参数 `{ card: false }` 可关闭进度文件。
- **重连**。REPL 断开不会取消任务。若原终端仍在运行，重新导入模块，用 `load("gemini-main").id` 取回原编号，按第一段的短调用执行 `const run = await workflow.connect(nodeRepl.requestMeta, id)`，省略任务参数。用 `run.task` 取回原请求。保持原终端读取，禁止另开任务或再次传入请求。重连沿用首次派发的取消绑定。
- **异常**。管道交接报错、终端丢失、结果不完整或 `localResultLost` 时核查原进程和工作区。原终端结束时若接收端已断开，完整结果和凭据无法取回，禁止猜测凭据、重发、签收或自动续跑。对话结束后不会自动唤醒 Codex。
- 以 `result.status` 为准。仅 `completed`、`ready_for_acceptance`、`accepted` 返回退出码 0。决策请求对应 `blocked` 和 `reason: "decision_required"`。

## 进度卡片

Windows 上[安装或更新](../../../README.md#gemini-委托与协作)时，`node install.mjs codex` 自动安装卡片依赖并注册本机 stdio 服务，无需另装全局 Codex CLI 或开放端口。新注册指向当前用户的技能链接。移动仓库后重新运行同一命令即可更新链接。

安装输出中，`configured` 表示本次新增注册。重复运行不会重复写入。若 `skipped` 中出现 `disabled` 或 `name_conflict`，表示同名服务已禁用或指向其他入口，安装器保留原配置。可在 Codex 设置中核对该服务。希望长期关闭卡片时，禁用 `gemini_progress` 即可。删除注册后，下次安装会重新添加。

`show_progress` 只返回简短确认，卡片从 `_meta.progressId` 或原始工具参数取得编号。首次加载和后续刷新均由卡片调用仅应用可见的 `get_progress`。桌面端不转发快照，不向模型发送刷新通知。

卡片默认展开。顶部按任务模式列出已完成、当前和待办步骤。执行期间优先使用 `update_steps` 中经过筛选的简短标题。标题含路径、敏感字段或过长时，使用可识别的操作类别或进度计数。缺少计划或状态时，按实际工作流阶段展示。需要用户决定时，卡片会提示回到对话确认。等待 Codex 独立验收时无需用户操作。

最近活动最多显示四条，优先展示具体改动、计划进展和已知结果。单次工具失败、无匹配的搜索和无法识别用途的命令不会占用活动列表。检查数由 Gemini 报告，文件数来自工作流的 Git 检查。“已运行测试”只说明执行过测试，是否通过以检查结果为准。若任务暂停或停止，卡片会显示已知原因，并区分等待 Codex 复核和需要用户决定的情况。

工具调用次数、脱敏记录和异常详情留在本地供排查使用。快照不保存完整命令、搜索词、原始输出或对话。卡片展开时每两秒读取一次，待验收时每五秒读取一次，收起或隐藏时暂停，结束后停止。显式续接后可重新展开原卡片或点刷新。

## 协作中的进程复用

SDK 审查期间保留原终端会话，自动返工复用同一 Worker 和 AGY。暂停或结束后进程释放，显式返工沿用会话和累计轮次。异常退出或结果不明时先核实现场，不启动替代进程。详见[进程生命周期](../../../docs/codex-gemini-workflow-plan.md#单次运行内复用-agy)。

卡片显示“等待 Gemini 退出”时，工作流已停止派发，正在等待进程退出和输出管道关闭。正常收尾不限时。此时继续接收原终端的输出，或按用户要求[取消](#停止与取消)。只有收到最终结果后才能使用其中的验收或续接凭据。

## 停止与取消

运行中撤销授权，在原 REPL 调用 `run.cancel()`，通过原终端确认进程退出，检查已写文件。若管道已断，先按上文重连原任务。强制结束可能没有最终 JSON，结果不明时告知用户，禁止自动续跑或按进程名批量结束任务。已暂停时按下文消费凭据取消。

Windows PowerShell 宿主按[共享中断配置](../../../README.md#windows-停止联动)检查命令和信任状态。临时会话需要可信的 [Interrupt Hook](../../claude-consult/hooks.example.json)，持久会话另有[中断检测](../../../docs/codex-gemini-workflow-plan.md#4-事件停止与验收)。

## 续接和验收

保存原任务、基线、累计决策、每次结果和验收证据。每次只用最新凭据，在同一 App 线程传当前回合元数据。以下示例互相独立，每个检查点只消费一次。每个示例仅构造请求。按[原生终端启动与收取结果](#原生终端启动与收取结果)派发一次，将 `connect` 的第三个参数替换成对应的 `followup`、`repair`、`decided` 或 `closed`，保留原始 `task`。

### 检索统计

仅在用户主动查询时，从技能目录运行以下命令之一。省略筛选条件时查询最近 10 个任务。加 `--json` 可查看各轮次、工作区和检索类别的明细，输出不含指纹。

```cmd
node scripts\retrieval-report.mjs --last 10
node scripts\retrieval-report.mjs --days 7
node scripts\retrieval-report.mjs --workflow-id 00000000-0000-4000-8000-000000000000 --json
```

第三条命令使用实际的 `result.workflowId`。最近任务和天数按最近一次运行结束时间筛选。同一任务的续接、返工和签收会合并，保留窗口内的早期记录也会参与比较。

| 指标 | 口径 |
| --- | --- |
| 首轮重合率 | Gemini 第一轮可比检索中，命中同一任务 SDK 规划指纹的调用数除以可比调用数。跨任务按调用数汇总。缺少规划记录或分母为零时显示无可比数据。 |
| 可比覆盖率 | 成功且可比的调用数除以识别到的检索调用数。分母包含失败、未完成和版本或参数未确认的检索。完全无法识别用途的命令不在分母中，可对照各轮工具总数。 |
| 自身重复 | Gemini 在本任务中再次执行同一版本、同一范围的检索。第一轮和返工分别列出，可与规划重合同时发生。 |
| 版本变化后重读 | 同一文件和读取范围再次出现，文件版本标记与上次不同。版本标记来自文件元数据，文件时间变化也可能触发。 |
| 独立审查 | SDK 审查阶段的检索单独统计，不混入首轮指标。 |

默认仅采集协作开发。启动时可给 `connect` 传第四参数 `{ retrieval: false }` 关闭本次采集，或给工作流进程设置环境变量 `GEMINI_RETRIEVAL_STATS=0`。如需整个任务关闭，续接时沿用该配置。关闭后不补采以前的记录。文件位于当前用户系统临时目录的 `gemini-retrieval-*` 子目录，超过 30 天不参与查询，在后续写入时清理。统计不可用不阻止执行。

支持常见单文件读取、明确的行范围、简单的 `rg`、`grep` 和原生检索。未确认退出码的命令、复合命令和不支持的参数不判为重复。目录搜索只采用前后既有 Git 检查一致且未观察到写入风险的区间。不同工具的默认参数不确定时不合并。统计不会额外查询 Git、读取文件内容或调用模型。

先积累 10～20 个实际协作样本，结合覆盖率和独立审查需求再评估信息交接。重合可能来自必要复核，不能用次数推算可节省的 Token。

### 运行统计

`result.durationMs` 是进程内总耗时。`metrics` 和 `usage` 只覆盖本次启动。跨进程按 `workflowId` 归组，逐次保存，不累加 `roundsUsed` 或心跳快照。中断时只计已观测数据，缺失或 `null` 表示不可用。

| 字段 | 口径 |
| --- | --- |
| `metrics.stages[]` | 按序列出 `stage`、`source`、`round`、`elapsedMs`。规划为第 0 轮。节点耗时含准备、等待、检查，可能不含启停及交接。 |
| `toolCalls`、`toolFailures` | 按 SDK 工具项 ID 或 Gemini 步骤序号去重。工具错误、失败状态或命令非零退出计失败。调用数无法推算命令数或模型请求数。 |
| `metrics.implementationRounds`、`metrics.reworkRounds` | 实际派发的协作首轮和返工轮数。预检阻塞不计，委托均为 0。 |
| `metrics.agyStarts`、`metrics.agyReuses` | AGY 启动和同进程追加请求次数。暂停后恢复原会话计新启动。 |
| `usage.sdk[]`、`usage.gemini[]` | 分轮记录提供方报告的用量，缓存和推理数不再加进总量。 |

### 全权委托的结果与追问

`completed` 表示 Gemini 报告完成且程序检查通过。注明来源，转达 `message` 和 `checks`，无需签收。`blocked/decision_required` 原样转达 `questions`。`needs_review` 转达异常和拒绝项，核实能否继续。有 `continuation` 且用户明确追问或回复时才派发一次。

```js
const followup = {
  ...task, action: "resume", resume: { ...result.continuation, message: userReply }
}
```

`userReply` 用用户原话。顶层 `action: "resume"` 继承原操作和模式。撤销时将 `message` 换成 `action: "cancel"`。委托不接受协作决策或验收指令。

### 协作状态和通用停止条件

| 状态 | 桌面端动作 |
| --- | --- |
| `ready_for_acceptance` | 独立复核基线以来的实际差异、新文件和关键验证。优先核实反例和遗漏，证据不足、矛盾或风险高时扩大复验。 |
| `needs_review` | 逐项核实 `worker.errors`、`worker.deniedActions` 和实际改动。只有确认可以继续并给出具体修正指令后才续接。 |
| `blocked` 且 `reason: "decision_required"` | 汇报 `unresolved` 的问题、原因和影响。拿到明确决策并确认存在 `continuation` 后，按下面的决策示例继续。 |
| 其他 `blocked` | 报告范围冲突、现场变化、证据缺口或轮次耗尽。不得重新计数。 |
| `accepted` | 桌面端已明确提交验收结论，图已结束。 |
| `failed`、`model_at_capacity`、`cancelled` | 保留失败阶段和原始原因，停止派发。不要猜测会话、自动重试或切换模型。 |

- 原样展开最新凭据，不能只传 `sessionId`。协作用 `pause` 签收或取消，有 `continuation` 时才可返工或补充决策。第五轮通过只返回 `pause`。保留凭据中的 `plannedPaths`，计划路径不扩大权限。
- `workspace_busy` 时核实并发任务。后续写入尝试即使失败也会使旧凭据失效（`superseded_write`）。检查点丢失、已消费、进程异常或工作区变化时核实现场，不重启首轮绕过限制。详见[暂停与续接机制](../../../docs/codex-gemini-workflow-plan.md#5-状态暂停和续接)。

### 返回原会话返工

仅在验收发现遗漏，或已核实 `needs_review` 问题并获准继续时提交反馈。每项写明位置、复现、预期和复验方法。

```js
const feedback = [{
  location: "src/parser.ts:41", problem: "parse('a=&a=2') 丢掉首个空值",
  expected: "按顺序返回空字符串和 2", verify: "补充该输入并复跑解析器测试"
}]
const repair = {
  ...task, resume: { ...result.continuation, feedback }
}
```

### 解决技术决策

仅用于 `blocked/decision_required` 且有 `continuation` 的任务。保留原范围、验收条件和基线。规划暂停后重新只读规划，已有写入时须附上节格式的 `feedback`，沿用原会话。

```js
const decisions = ["保留原有公开签名，空值仍作为字符串"]
const decided = {
  ...task, resume: { ...result.continuation, action: "decide", decisions,
    ...(result.roundsUsed ? { feedback } : {}) }
}
```

仅当得到新的暂停凭据时，后续请求才沿用追加了决策的 `const nextTask = { ...task, decisions: [...task.decisions, ...decisions] }`。

### 完成或取消暂停

仅在 `ready_for_acceptance` 复验通过后签收一次。`diff` 说明实际变更及核查范围，`checks` 写明命令或人工复验过程及结果。两项去除首尾空白后各至少 8 个字符。桌面端负责证据真实性，无法复验时说明阻塞原因，禁止代填。仅返回 `accepted` 时报告签收。

```js
const closed = {
  ...task, resume: { ...result.pause, action: "accept", diff, checks }
}
```

撤销时改传 `resume: { ...result.pause, action: "cancel" }`，消费检查点并保留修改。已有取消标记时换回合也不能恢复写入。取消会重扫 Git，`changedFiles` 可能含暂停后他人的修改。若 `unresolved` 提示扫描失败，不能依据空列表判断无变更。

## 从旧版升级

- 安装器仅清理指向本仓库旧 `skills/gemini-worker` 的链接，含失效链接。保留个人目录和其他仓库的链接。Worker 现位于技能内的 `worker/`。
- 专用验收 Hook 和 `guardActive` 已移除，结束回合不再提醒补签。旧凭据缺少写入标识时返回 `unverifiable_write`，仅可取消。核实现场，禁止重放。
- 安装器不改 Hook 或信任状态。经授权后仅移除 `$CODEX_HOME/hooks.json` 中指向 `gemini-worker/scripts/codex-guard-hook.mjs` 的命令，检查 `UserPromptSubmit`、`Stop`、`Interrupt`、`PreToolUse` 和 `SessionEnd`，保留其他命令。
- `claude-consult/scripts/interrupt.ps1` 属于共享停止机制。经授权按[共享中断配置](../../../README.md#windows-停止联动)更新 `Interrupt` 和 `SessionEnd` 命令，避免重复，重新确认信任和启用状态。
