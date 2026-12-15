# 桌面启动方法

在 Windows 和 Node.js 22+ 上，已授权安装时从工具箱根目录执行 `node install.mjs codex`。安装器按锁文件把 LangGraph.js、Zod、Codex SDK 和平台 CLI 放在 Skill 真实目录。内部 Worker 使用共用 Koffi。安装器不修改 Codex Hook 配置或信任状态。两种模式都使用已登录的 AGY，只有协作使用 Codex SDK 的独立上下文和额度。

## 选择模式与任务

用户入口只有 `@gemini`。桌面主会话依照 [Skill](../SKILL.md) 识别自然语言，脚本只校验结构化字段。只有名称、询问如何使用或讨论工作流本身时不调用。用户指定的模式优先，任务不清时不启动写入。后续请求默认继承原任务的模式和权限。

- `@gemini 点评一下`、`审查这次提交` 走 `delegate/review`。未指定目标默认检查暂存和未暂存差异，指定提交传 `review.commit`。分析、调查、给方案走 `delegate/analyze`。这两类始终只读。
- `全部交给 Gemini`、`Codex 只负责传话` 走 `delegate`。按原任务选只读操作，或在明确授权实现后用 `execute`。转达用户原话及必要上下文，技术决策、实现、自审、测试和自修交由 Gemini。不得调用 SDK、主动设计方案、复跑测试、安排返工或代为验收。超出授权时原样转交问题和答复。
- `@gemini 实现这个功能`、`修复这个问题` 默认走 `collaborate/execute`。桌面先确定方案、边界、检查和验收标准。只读请求不能填成协作写入。显式要求协作但只允许分析时，先澄清支持的组合。
- `继续刚才的任务` 使用原任务和最近一次凭据。换模式、切换任务或变更授权需重新核实现场和权限，不能借续接改动原范围。撤销授权立即停止。

## 从 Node REPL 启动

只导入真实路径下的 `scripts/desktop.mjs`。由启动器读取当前 `nodeRepl.requestMeta["x-codex-turn-metadata"]` 的 `thread_id` 和 `turn_id`，再启动 `workflow.mjs`。任务通过 stdin 传入一份 UTF-8 JSON。禁用直接调用 AGY、执行内部 Worker、导入底层 `runGemini()` 及临时包装脚本等旁路。入口标记、子会话检查和权限校验用于防误调用，普通 Node 模块与环境变量无法隔离同权限的本机代码。

```js
const fs = await import("node:fs")
const { pathToFileURL } = await import("node:url")
const home = fs.realpathSync("D:/codex/home/skills/codex-gemini-workflow")
const workflow = await import(pathToFileURL(home + "/scripts/desktop.mjs").href)
const cwd = "D:/code/example"
```

以下请求示例**只选一个**作为 `task`。保留原任务供续接。只读请求只需模式、操作、Git 工作区绝对目录和原始目标。工作流自动采集指纹。点评的可选 `review` 接受 `commit`、`base`、`uncommitted: true` 中的一项，可附加 `title`。

```js
const task = { mode: "delegate", action: "review", cwd,
  goal: "点评最近一次提交", review: { commit: "HEAD" } }
// 只读分析可改用 { mode: "delegate", action: "analyze", cwd, goal: "分析这个项目" }
```

全权委托写入必须传 `authorized: true`、允许路径及原始基线。用户已有的 `decisions`、`excludedPaths`、`acceptance`、`checks` 可一并传递，省略时默认空数组。不得自行扩大范围或追加技术要求。

```js
const task = { mode: "delegate", action: "execute", cwd, authorized: true,
  goal: "全权修复查询参数丢失问题", allowedPaths: ["src/parser.ts", "tests/parser.test.ts"],
  baseline: workflow.snapshot(cwd) }
```

协作写入要求全部数组字段，至少一条验收条件。没有适用的自动检查时可传空的 `checks` 并给出人工核验标准。兼容旧完整写入请求缺省的 `collaborate/execute`。新请求显式填写模式和操作。

```js
const task = {
  mode: "collaborate", action: "execute", authorized: true, cwd,
  goal: "保留查询参数的空值和重复键", decisions: ["维持现有公开 API"],
  allowedPaths: ["src/parser.ts", "tests/parser.test.ts"], excludedPaths: [],
  acceptance: ["a=&a=2 保留两个值", "解析器现有测试通过"],
  checks: ["node --test tests/parser.test.ts"], baseline: workflow.snapshot(cwd)
}
```

写入前核对项目规则和已有改动。路径按相对 `cwd` 的文件或目录填写，使用正斜杠，无尾斜杠和通配符。`.` 表示整个目录，排除项优先。初始已有改动的文件整文件受保护。脚本比较 HEAD、分支、暂存对象和工作区文件指纹，覆盖 Git 可见的未跟踪文件。冲突和脏子模块会阻止运行。Git 忽略的产物和仓库外路径不在差异检测范围内。检查发现异常时保留现场，不自动回滚。

## 按事件等待

启动一次，在同一个持久 Node REPL 中等待。长等待的工具参数建议设 `timeout_ms: 300000`，给默认 240000 毫秒的内部等待预留余量。

```js
const run = workflow.launch(nodeRepl.requestMeta, task)
nodeRepl.write(await run.waitForEvent())
```

后续等待只执行下一行。不要重复启动、手写计时器、每隔十几秒查询进度或反复查 Git。

```js
nodeRepl.write(await run.waitForEvent())
```

- 等待由子进程事件驱动。每次返回一个重要事件，先到的事件排队，最多保留最近 64 条，同一时间只能有一个等待者。规划、执行和审查开始、检查摘要、返工要求以及终态会唤醒等待。普通心跳和工具活动只更新 `run.progress()` 中按来源区分的最新快照，不消费队列。
- `{ type: "wait_timeout" }` 只表示这次等待到期。用原 `run` 续等。宿主超时也不能当作模型失败。若宿主重置了 REPL 或已失去进程句柄，先核实进程和现场，禁止重发。当前宿主已验证单次等待超过默认 30 秒，未确认最大时限。脚本只能让正在等待的工具返回，无法保证主动唤醒已经结束的 App 对话。
- stderr 每行一条 `{workflowId, sequence, source, type, stage, round, timestamp, data}`。序号在本次启动内递增，续接沿用图 ID、重新编号。只汇报有信息增量的事件。用 `[Codex SDK]` 标注规划、独立审查和实际发现数，用 `[Gemini]` 标注任务类型、轮次及其报告的测试结果，用 `[Workflow]` 标注实际差异、阻塞、验收或终止。不要混淆桌面会话、SDK 和 Gemini。不得根据心跳推断在读写哪个文件、编造百分比或转发工具原文。
- `checks_completed` 中 `files` 为工作流核对的累计变更数，`checks` 和 `failed` 来自 Gemini 报告。只有 `stage_started` 的 `action: "resume"` 才表示已经开始续接。第五轮的 `rework_required` 若 `remaining: 0` 不再执行。
- 终态为 `decision_required`、`needs_review`、`ready_for_acceptance`、`completed`、`blocked`、`failed`、`cancelled` 或 `model_at_capacity`。进程退出并处理输出后仅交付一次，再等待返回 `null`。以下调用读取 stdout 的最终结果。也可直接等待 `finished`，需考虑宿主时限。进程异常且没有可信结果时 Promise 会拒绝，检查部分写入。

```js
const { code, result } = await run.finished
nodeRepl.write({ code, result })
```

仅 `completed`、`ready_for_acceptance` 和桌面明确签收后的 `accepted` 返回退出码 0，完整结论以 `result.status` 为准。

## 停止与取消

用户撤销授权时调用 `run.cancel()` 并等待 `run.finished`。桌面端中断依赖已信任的[共享 Interrupt Hook](../../claude-consult/hooks.example.json)、本回合已启用的守卫中断钩子或持久会话的可用索引。确认进程退出，检查已写文件。强制结束可能没有最终 JSON。如果无法确认上次写入是否完成，检查 Git 和进程，向用户说明现场。禁止重新发送原请求或自动续跑。

每个受管进程使用独立的 Windows Job Object。外层脚本每 200 毫秒检查本回合的取消标记，并在各阶段之间复查。持久会话还会尝试从 `thread_history_1.sqlite` 只读查询本回合的 `interrupted` 状态，此备用方式依赖本机表结构。临时会话需要可用的中断钩子。取消会向 SDK 传递 AbortSignal，或结束正在写入的子进程。不要按进程名批量结束其他任务。

## 续接和验收

每次有效调用返回 `mode`、原始 `action`、`workflowId`、`status`、`stage`、`reason`、`roundsUsed`、`sessionId`、`changedFiles`、`checks`、`evidence`、`unresolved`、本次耗时和本次进程分开的 `usage.sdk`、`usage.gemini`。首次执行算第 1 轮。协作模式的第 5 轮仍审查，只有 SDK 确认通过且证据完整才进入桌面验收。

### 全权委托的结果与追问

`completed` 只表示 Gemini 报告完成且程序检查通过。标明来源，如实转达 `message` 和 `checks`。遇到 `blocked/decision_required` 原样转达 `questions`。`needs_review` 转达异常和拒绝项，核实是否还能继续，不自动重试。委托不签收，不自动返工，每次明确的追问或回复仅执行一次。成功结果可带 `continuation` 供用户继续，不需要额外关闭流程。

```js
const followup = workflow.launch(nodeRepl.requestMeta, {
  ...task, action: "resume", resume: { ...result.continuation, message: userReply }
})
nodeRepl.write(await followup.waitForEvent())
```

`userReply` 取用户实际回复。顶层 `action: "resume"` 继承凭据中的原始 `taskAction` 和模式，底层沿用原 Gemini 会话。不能只传会话 ID。撤销时将 `message` 替换成 `action: "cancel"`。不得将协作的 `resume.action` 决策或验收指令用于委托。

#### 同回合只读追问复用（可选）

仅在 Windows 的同一个存活 Node REPL、同一 `thread_id` 与 `turn_id`、同一工作区和同一 `delegate/analyze` 任务内，可显式传入 `{ reuse: true }` 复用当前受管只读 AGY 进程，减少连续追问的冷启动开销。不传选项、`delegate/review`、全部写入、跨任务或过期凭据仍走原单次启动。

```js
const run = workflow.launch(nodeRepl.requestMeta, task, { reuse: true })
const { result } = await run.finished
const followup = workflow.launch(nodeRepl.requestMeta, {
  ...task, action: "resume", resume: { ...result.continuation, message: userReply }
}, { reuse: true })
const { result: next } = await followup.finished
await followup.close() // 追问结束可提前释放空闲进程；旧句柄 close() 不会影响后续活动请求
```

- 进程内最多缓存一条空闲链，空闲 120 秒自动退出并释放并发槽位（不会中断进行中的请求）。仅当结果 `status === "completed"` 且携带最新 `continuation` 时保留复用。
- 仅在复用链已明确不可用（如空闲超时或空闲 AGY 自退出）、且尚未消费一次性凭据、尚未提交给 AGY 时，追问才允许回退一次单次冷启动，最多发送一次；若已发送、状态不明、已取消或校验失败（如工作区漂移、凭据失效），严禁重放或回退。
- 以 `result.processReused`（及 `result.worker.processReused`）判断真实复用状态：首轮新建进程为 `false`，热复用追问为 `true`；回退单次启动时不带该标记。
- 复用链中的 `usage` 与 `numTurns` 标注为 `session_cumulative`（会话累计口径），不得将各轮数值直接相加。
- `close()` 会等待当前进行中的追问实际完成及旧链退出（即使先调用 `close()`、随后收到 `idle_closed` 并切换冷启动，也不会在冷请求完成前提前返回）；空闲时调用会立即关闭并释放槽位，旧句柄的 `close()` 不会影响后续活动请求。
- 显式 `cancel()` 具有有界收尾：若子进程保持 IPC 连接却不响应取消，宽限期后会终止直接持有的存活子进程并结束等待，不给正常长任务增加运行上限。取消、中断、断连、容量告警、工作区漂移、权限拒绝或发送后失败会立即终止并清理进程，绝不自动重发；需先核实状态再由用户决定是否重新发起。

### 协作状态和通用停止条件

| 状态 | 桌面端动作 |
| --- | --- |
| `ready_for_acceptance` | 检查基线以来的真实变更，阅读新增文件，独立验证关键行为及检查结果。 |
| `needs_review` | 逐项核实 `worker.errors`、`worker.deniedActions` 和实际改动。只有确认可以继续并给出具体修正指令后才续接。 |
| `blocked` 且 `reason: "decision_required"` | 汇报 `unresolved` 的问题、原因和影响。拿到明确决策并确认存在 `continuation` 后，按下面的决策示例继续。 |
| 其他 `blocked` | 报告范围冲突、现场变化、证据缺口或轮次耗尽。不得重新计数。 |
| `accepted` | 桌面端已明确提交验收结论，图已结束。 |
| `failed`、`model_at_capacity`、`cancelled` | 保留失败阶段和原始原因，停止派发。不要猜测会话、自动重试或切换模型。 |

LangGraph 在协作模式正常返工时连续执行。需要桌面介入时调用 `interrupt`，返回结果后进程退出。由桌面端保存原始任务、基线、累计决策、检查和验收证据。以下操作都是独立示例，每个检查点最多消费一次。

- `workflowId` 是图线程 UUID。它与 App 的 `thread_id`、`turn_id`、SDK 各次的 `usage.sdk[].threadId` 和 Gemini 的 `sessionId` 分开使用。续接必须留在同一 App 线程，每次都从当前请求读取真实回合 ID。
- 协作 `pause` 包含 `mode`、`taskAction`、`workflowId`、`sessionId`、`roundsUsed` 和 `checkpoint`。还有写入轮次时同时返回 `continuation`。第五轮审查通过仅返回 `pause`，允许验收或取消。规划时还没有 Gemini 会话，`sessionId` 为 `null`，已用轮次为 0。
- 已有实施计划时，桌面端收到的凭据还包含 `plannedPaths`。续接时请原样展开整份凭据，删改计划路径会导致校验失败。返工会根据原计划路径、Git 实际变更和授权路径重新查找子目录中的 Skill。排除项和已有修改仍受保护，计划路径不会扩大写入权限，也不会写入临时检查点文件。
- 仅安全暂停点会写入系统临时目录 `agent-toolbox-workflows-<用户目录摘要>`。文件只含 LangGraph 继续调度所需的元数据、轮次、Gemini 会话 ID、工作区摘要和原回合及守卫标识。无工作流数据库或常驻服务。任务、源码、报告、凭据及完整历史不写入检查点。
- 脚本重新核对授权、任务、工作区、会话、守卫和轮次，在真正恢复前消费一次性文件。文件被清理、重复请求、进程异常退出、工作区漂移或无法确认上次写入时先核实现场。不能用重新启动首轮的方式绕过限制。升级前的空标记无法用于新图。

### 返回原会话返工

仅在 `ready_for_acceptance` 发现遗漏，或 `needs_review` 的问题已核实且获得继续授权时使用。每项反馈都要给出位置、复现、预期和复验方法。

```js
const feedback = [{
  location: "src/parser.ts:41", problem: "parse('a=&a=2') 丢掉首个空值",
  expected: "按顺序返回空字符串和 2", verify: "补充该输入并复跑解析器测试"
}]
const repair = workflow.launch(nodeRepl.requestMeta, {
  ...task, resume: { ...result.continuation, feedback }
})
```

### 解决技术决策

仅限 `blocked` 且 `reason === "decision_required"` 并有 `continuation`。保留原范围、验收条件和基线。规划暂停后，补充决策会重新只读规划。已有写入时，必须同时附上具体 `feedback`，下一轮沿用原会话。若用户改动授权范围，先另行核实现场和授权。

```js
const decisions = ["保留原有公开签名，空值仍作为字符串"]
const decided = workflow.launch(nodeRepl.requestMeta, {
  ...task, resume: { ...result.continuation, action: "decide", decisions,
    ...(result.roundsUsed ? { feedback } : {}) }
})
const next = await decided.finished
// 仅当得到新的暂停凭据时，后续请求才沿用这份追加了决策的任务
const nextTask = { ...task, decisions: [...task.decisions, ...decisions] }
```

### 完成或取消暂停

`guardActive` 表示本回合已由注册钩子登记。单独核对 Stop 是否受信任并启用。按[守卫说明](#验收守卫)提交独立检查证据，或如实登记阻塞。脚本只登记 SDK 审查状态，永不代签。未启用时由桌面端直接给出独立核验结论。

只有桌面端独立复核通过，且启用守卫时已对写入所属回合完成下节的签收，才可用真实的 `diff` 和 `checks` 结束图。该操作不启动模型，也不会替桌面端向守卫提交证据。启用守卫时两项内容须与已登记的证据一致。

```js
const closed = workflow.launch(nodeRepl.requestMeta, {
  ...task, resume: { ...result.pause, action: "accept", diff, checks }
})
nodeRepl.write(await closed.finished)
```

暂停期间用户撤销授权时，改用 `resume: { ...result.pause, action: "cancel" }`。这会消费检查点并返回 `cancelled`，保留文件修改。若此前回合已有取消标记，换回合重启也不会恢复写入。两种情况下都会重新扫描 Git，`changedFiles` 列出相对原基线的当前差异，可能包含暂停后其他人做的修改。扫描失败时会在 `unresolved` 中说明原因，此时不能根据空列表推断工作区没有变更。

## 验收守卫

可选。将[示例配置](../../gemini-worker/guard.example.json)的命令组按事件合并到 `$CODEX_HOME/hooks.json`，保留其他钩子。按工具箱真实路径填写命令，并在 Codex 设置中检查信任及启用状态。`UserPromptSubmit` 登记回合，`Interrupt` 标记中断，`Stop` 只在协作写入缺少验收结论时纠偏一次。守卫分开记录两种模式的写入。只读委托不影响验收，委托写入无需独立审查或签收，同一工作区后续写入使旧验收失效。中断、容量耗尽或 `stop_hook_active` 时跳过纠偏。系统临时目录仅保留运行标识、状态和证据摘要。

仅协作模式下，桌面端独立核对最新写入后，在 REPL 中用实际差异和复验结果填写 `diff`、`checks`。使用最后一次写入所属回合的真实元数据及最新结果中的会话 ID。下面示例在该回合内执行。只有 SDK 已审查通过且写入进程已退出才允许签收，后续写入使旧验收失效。

```js
const decision = workflow.recordDecision(nodeRepl.requestMeta, {
  sessionId: result.sessionId, diff, checks
})
nodeRepl.write(decision)
```

确认返回 `{"accepted":true}`。如写入后确有阻塞，将第二个参数改为 `{ reason }` 并说明具体原因。返回 `{"blocked":true}` 只表示登记了阻塞。中断后不要签收。
