# 桌面启动方法

在 Windows 和 Node.js 22+ 上，已授权安装时从工具箱根目录执行 `node install.mjs codex`。安装器按锁文件把 LangGraph.js、Zod、Codex SDK 和平台 CLI 放在 Skill 真实目录。内部 Worker 使用共用 Koffi。安装器不修改 Codex Hook 配置或信任状态。两种模式都使用已登录的 AGY，只有协作使用 Codex SDK 的独立上下文和额度。

## 选择模式与任务

用户入口只有 `@gemini`。桌面主会话依照 [Skill](../SKILL.md) 识别自然语言，脚本只校验结构化字段。只有名称、询问如何使用或讨论工作流本身时不调用。用户指定的模式优先，任务不清时不启动写入。后续请求默认继承原任务的模式和权限。

- `@gemini 点评一下`、`审查这次提交` 走 `delegate/review`。未指定目标默认检查暂存和未暂存差异，指定提交传 `review.commit`。分析、调查、给方案走 `delegate/analyze`。这两类始终只读。
- `全部交给 Gemini`、`Codex 只负责传话` 走 `delegate`。按原任务选只读操作，或在明确授权实现后用 `execute`。转达用户原话及必要上下文，技术决策、实现、自审、测试和自修交由 Gemini。不得调用 SDK、主动设计方案、复跑测试、安排返工或代为验收。超出授权时原样转交问题和答复。
- `@gemini 实现这个功能`、`修复这个问题` 默认走 `collaborate/execute`。桌面先确定方案、边界、检查和验收标准。只读请求不能填成协作写入。显式要求协作但只允许分析时，先澄清支持的组合。
- `继续刚才的任务` 使用原任务和最近一次凭据。换模式、切换任务或变更授权需重新核实现场和权限，不能借续接改动原范围。撤销授权立即停止。

合并同一目标下可以一起回答的只读问题，保留用户原话、点评范围和限制。例如，“找出入口、梳理调用关系并解释取消如何传递”可以发一次 `analyze`。不要跨仓库或权限合并，不为已知的关联问题逐条启动新会话。

仅 `delegate/analyze` 接受可选的 `effort`。简单定位可选 `"low"` 或 `"medium"`，常规项目分析默认 `"medium"`，复杂方案比较可选 `"high"`。点评固定 `"high"`。只读追问原样带回初始任务，沿用最初的设置。实现和返工不传 `effort`，保留 AGY 当前设置。脚本不推断问题难度，不自动切换模型或降级重试。

## 从 Node REPL 启动

只导入真实路径下的 `scripts/desktop.mjs`。由启动器读取当前 `nodeRepl.requestMeta["x-codex-turn-metadata"]` 的 `thread_id` 和 `turn_id`，再启动 `workflow.mjs`。默认单次路径通过 stdin 传入一份 UTF-8 JSON；Windows 上显式开启 `{ reuse: true }` 的只读 `delegate/analyze` 复用路径通过 Node IPC 传递任务、事件与结果。禁用直接调用 AGY、执行内部 Worker、导入底层 `runGemini()` 及临时包装脚本等旁路。入口标记、子会话检查和权限校验用于防误调用，普通 Node 模块与环境变量无法隔离同权限的本机代码。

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
// 简单定位可改用 { mode: "delegate", action: "analyze", cwd, goal: "找出 CLI 入口", effort: "low" }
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
- 默认单次路径通过 stderr 每行输出一条 `{workflowId, sequence, source, type, stage, round, timestamp, data}`；显式只读复用路径通过 IPC 传递相同结构的事件对象。序号在单次请求内递增，续接沿用图 ID、重新编号。只汇报有信息增量的事件。用 `[Codex SDK]` 标注规划、独立审查和实际发现数，用 `[Gemini]` 标注任务类型、轮次及其报告的测试结果，用 `[Workflow]` 标注实际差异、阻塞、验收或终止。不要混淆桌面会话、SDK 和 Gemini。不得根据心跳推断在读写哪个文件、编造百分比或转发工具原文。
- `checks_completed` 中 `files` 为工作流核对的累计变更数，`checks` 和 `failed` 来自 Gemini 报告。只有 `stage_started` 的 `action: "resume"` 才表示已经开始续接。第五轮的 `rework_required` 若 `remaining: 0` 不再执行。
- 终态为 `decision_required`、`needs_review`、`ready_for_acceptance`、`completed`、`blocked`、`failed`、`cancelled` 或 `model_at_capacity`。终态事件每轮仅交付一次，再等待返回 `null`。默认单次路径在进程退出并处理完 stdout 后交付终态并兑现 `finished`；显式只读复用路径在当前请求完成并收到 IPC 结果后交付终态并兑现 `finished`，此时复用进程在成功签发 `continuation` 后仍可能存活并处于空闲状态。确认资源已释放需调用 `await run.close()` 或等待空闲到期。也可直接等待 `finished`，需考虑宿主时限。进程异常且没有可信结果时 Promise 会拒绝，检查部分写入。

```js
const { code, result } = await run.finished
nodeRepl.write({ code, result })
```

仅 `completed`、`ready_for_acceptance` 和桌面明确签收后的 `accepted` 返回退出码 0，完整结论以 `result.status` 为准。

## 协作中的进程复用

桌面调用方式不变。默认情况下，只读分析、点评和全权委托每次启动仍只派发一次（仅 Windows 显式传入 `{ reuse: true }` 的 `delegate/analyze` 启用同回合只读进程复用，见下节）。协作规划通过并完成写入前检查后，工作流才启动 Worker 和 AGY。SDK 审查期间二者保持空闲，仍占一个 Gemini 并发名额。只有明确的 `rework` 才会触发下一条请求，最多五轮。每轮单独报告活动和检查结果。

复用仅限同一次 `workflow.mjs` 运行、同一 App 线程和回合、同一任务、工作目录及授权。工作流等待本轮完整结果，再独立检查 Git 和审查。进程意外退出、会话变化、结果不完整或无法确认正常关闭时，不启动替代进程、不自动重放、不颁发续接凭据。核实已写入文件和实际进程状态后再处理。

桌面决策、人工核查、最终验收或任务结束前，工作流关闭进程并回收子进程。之后即便仍在同一回合，显式返工也会新建进程，以原 `sessionId` 恢复会话，累计轮次不变。仅签收或取消暂停不会启动 AGY。

## 只读分析的同回合进程复用

仅在 Windows 上显式调用 `workflow.launch(nodeRepl.requestMeta, task, { reuse: true })` 且任务为只读 `delegate/analyze` 时启用。可选 `idleTimeoutMs` 须为 `1` 到 `120000` 之间的整数，默认 `120000`（120 秒）。`delegate/review`、`delegate/execute`、`collaborate/execute` 以及未传 `{ reuse: true }` 的调用均保持原单次或协作语义。

```js
const run1 = workflow.launch(nodeRepl.requestMeta, task, { reuse: true })
// 按事件等待并读取结果
const { result: first } = await run1.finished

// 同一回合内带原任务（含原 effort）和最新 continuation 连续追问，复用同一 Worker 与 AGY
const run2 = workflow.launch(nodeRepl.requestMeta, {
  ...task, action: "resume", resume: { ...first.continuation, message: userReply }
}, { reuse: true })
const { result: second } = await run2.finished

// 不再追问时主动释放空闲进程（幂等）
await run2.close()
```

- **复用条件与隔离**：同一桌面进程最多缓存一个空闲只读工作流进程。连续追问必须同时匹配同一桌面进程、同一 `thread_id` 与 `turn_id`、同一真实目录、同一任务与 `effort`（`low`/`medium`/`high`，缺省按原任务固定），以及最新完整的一次性 `continuation`。底层 Worker 核对固定配置、轮次递增、会话 ID 与 `sessionReadOnly`，绝不与可写权限混用。
- **进程与会话生命周期**：复用路径通过 IPC 传输任务、事件与最终结果。`await run.finished` 仅表示当前这一轮请求完成，不代表复用进程已退出；仅当本轮返回 `completed` 且签发了有效的新 `continuation` 时才保留空闲进程（空闲期间仍占一个 Gemini 并发名额），确认资源释放须等待 `await run.close()` 或空闲到期。空闲计时仅在请求之间生效，活跃请求进行中不会超时；发起追问前会按实际到期时间再次校验。跨回合、空闲到期、发起新的可复用首问、不带 `{ reuse: true }` 续接或提交 `resume.action: "cancel"` 都会关闭旧空闲进程；只要凭据仍有效且尚未消费，单次路径仍按原 `sessionId` 恢复同一 Gemini 会话。
- **`close()` 与 `cancel()` 区别**：`await run.close()` 是幂等的优雅关闭；若该轮仍在执行，会先等待当前请求返回完整结果，再关闭空闲工作流、Worker 与 AGY；若后续轮次已接管同一进程，旧句柄的 `close()` 不会影响新轮次。`run.cancel()` 会立即中断当前活跃请求、消费待处理凭据并终止整棵进程树。所有 `launch` 返回的句柄均提供 `close()`，单次路径上为空操作。
- **不自动重发边界**：只有在向空闲进程发送请求之前确定无法复用（如空闲已到期、跨回合、任务/effort 或凭据不匹配、非 `delegate/analyze`）时，才走原单次路径。一旦尝试向复用进程派发请求，遇到 IPC 发送错误、断连、空闲竞态关闭、进程异常退出或 Worker 故障时一律失败关闭并清理资源，不颁发新凭据，绝不自动重发或故障切换。
- **计量口径**：首问记 `metrics.agyStarts: 1, agyReuses: 0`，复用追问记 `metrics.agyStarts: 0, agyReuses: 1`；每轮独立报告事件序列与 `usage.gemini` 增量，不调用 Codex SDK。

## 停止与取消

Windows PowerShell 宿主按[共享中断配置](../../../README.md#windows-停止联动)取得本机绝对路径命令并检查信任状态。用户撤销授权时调用 `run.cancel()` 并等待 `run.finished`。桌面端中断依赖已信任的[共享 Interrupt Hook](../../claude-consult/hooks.example.json)或持久会话的可用索引。确认进程退出，检查已写文件。强制结束可能没有最终 JSON。如果无法确认上次写入是否完成，检查 Git 和进程，向用户说明现场。禁止重新发送原请求或自动续跑。

每个受管进程使用独立的 Windows Job Object。外层脚本每 200 毫秒检查本回合的取消标记，并在各阶段之间复查。持久会话还会尝试从 `thread_history_1.sqlite` 只读查询本回合的 `interrupted` 状态，此备用方式依赖本机表结构。临时会话需要可用的中断钩子。取消或桌面 IPC 断开会向 SDK 传递 AbortSignal，并关闭本次运行的 Worker、AGY 及子进程，包括审查期间处于空闲状态的进程。不要按进程名批量结束其他任务。

## 续接和验收

每次有效调用返回 `mode`、原始 `action`、`workflowId`、`status`、`stage`、`reason`、`roundsUsed`、`sessionId`、`changedFiles`、`checks`、`evidence`、`unresolved`、本次耗时和本次进程分开的 `usage.sdk`、`usage.gemini`。首次执行算第 1 轮。协作模式的第 5 轮仍审查，只有 SDK 确认通过且证据完整才进入桌面验收。

### 运行统计

`run.finished` 中的 `result.durationMs` 是工作流进程内总耗时。`result.metrics` 和 `result.usage` 只覆盖这次启动。跨进程比较时按 `workflowId` 归组，分别保存每次返回的统计，不要把累计的 `roundsUsed` 相加。

| 字段 | 口径 |
| --- | --- |
| `metrics.stages[]` | 按执行顺序给出 `stage`、`source`、`round`、`elapsedMs`。规划为第 0 轮。耗时包含本节点的准备、等待和检查。进程启动、关闭及暂停交接等开销可能不在节点内。 |
| `toolCalls`、`toolFailures` | 模型阶段按 SDK 工具项 ID 或 Gemini 步骤序号去重。失败指观察到工具错误、失败状态或命令非零退出。一次工具调用可能执行多条命令，不能据此推算模型请求数。 |
| `metrics.implementationRounds`、`metrics.reworkRounds` | 本次实际派发的协作首轮和后续轮数。预检阻塞不计入。委托模式两项均为 0。 |
| `metrics.agyStarts`、`metrics.agyReuses` | AGY 进程成功启动次数、向同一进程追加请求次数。暂停后用原会话启动新进程计为启动。 |
| `usage.sdk[]`、`usage.gemini[]` | 按轮次对应规划、审查或执行阶段。保留提供方报告的输入、缓存读写、输出、推理或思考及总量字段。不要把缓存或推理数再次加进总量。 |

中断或失败时只保留已观测数据。缺失字段或 `null` 表示不可用。心跳提供累计快照，不要累加。统计中不含工具参数、命令正文、对话或源码，不写入续接凭据。

### 全权委托的结果与追问

`completed` 只表示 Gemini 报告完成且程序检查通过。标明来源，如实转达 `message` 和 `checks`。遇到 `blocked/decision_required` 原样转达 `questions`。`needs_review` 转达异常和拒绝项，核实是否还能继续，不自动重试。委托不签收，不自动返工，每次明确的追问或回复仅执行一次。成功结果可带 `continuation` 供用户继续，不需要额外关闭流程。

```js
const followup = workflow.launch(nodeRepl.requestMeta, {
  ...task, action: "resume", resume: { ...result.continuation, message: userReply }
})
nodeRepl.write(await followup.waitForEvent())
```

`userReply` 取用户实际回复。顶层 `action: "resume"` 继承凭据中的原始 `taskAction` 和模式，底层沿用原 Gemini 会话。不能只传会话 ID。撤销时将 `message` 替换成 `action: "cancel"`。不得将协作的 `resume.action` 决策或验收指令用于委托。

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
- 安全暂停点保存在系统临时目录 `agent-toolbox-workflows-<用户目录摘要>`。文件只含 LangGraph 继续调度所需的元数据、轮次、Gemini 会话 ID、工作区摘要和原回合及写入标识。无工作流数据库或常驻服务。任务、源码、报告、凭据及完整历史不写入检查点。
- 脚本重新核对授权、任务、工作区、会话、最新写入和轮次，在真正恢复前消费一次性文件。文件被清理、重复请求、进程异常退出、工作区漂移或无法确认上次写入时先核实现场。不能用重新启动首轮的方式绕过限制。同一 Git 工作区的可写任务和签收共用临时目录中的独占锁。遇到 `workspace_busy` 时先核实正在执行的任务。每次派发写入前更新该工作区的随机标识。后续写入即使失败或最终文件相同，也会使旧凭据失效（`superseded_write`）。只读和其他工作区互不影响。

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

只有 `ready_for_acceptance` 才能签收。桌面端独立复核后，用 `diff` 说明实际变更及核查范围，`checks` 写明复验命令和结果，或无自动检查时的人工复验过程及结论。两项去除首尾空白后各至少 8 个字符。脚本核对暂停类型、最新写入、工作区和字段格式，证据真实性由桌面负责。提交一次即可，无需启动模型。仅返回 `accepted` 时报告签收。无法复核时列明阻塞原因，禁止代填。

```js
const closed = workflow.launch(nodeRepl.requestMeta, {
  ...task, resume: { ...result.pause, action: "accept", diff, checks }
})
nodeRepl.write(await closed.finished)
```

暂停期间用户撤销授权时，改用 `resume: { ...result.pause, action: "cancel" }`。这会消费检查点并返回 `cancelled`，保留文件修改。若此前回合已有取消标记，换回合重启也不会恢复写入。两种情况下都会重新扫描 Git，`changedFiles` 列出相对原基线的当前差异，可能包含暂停后其他人做的修改。扫描失败时会在 `unresolved` 中说明原因，此时不能根据空列表推断工作区没有变更。

## 从旧版升级

Gemini Worker 已随 `codex-gemini-workflow` 一起安装在技能内的 `worker/` 目录。桌面调用方式不变。升级安装仅清理直接指向本仓库旧 `skills/gemini-worker` 路径的链接，包括目标已移走的链接。个人目录和指向其他仓库的链接均保留。

专用验收 Hook 已移除。宿主结束回合时不再自动提醒补签，也不再返回 `guardActive`。桌面端直接按上节完成一次签收。旧版写入凭据缺少可核实的写入标识时返回 `unverifiable_write`，仅可取消。先检查已有文件和上次执行结果，禁止重放。

若曾手动安装，获得授权后在 `$CODEX_HOME/hooks.json` 中按脚本路径清理。仅移除指向 `gemini-worker/scripts/codex-guard-hook.mjs` 的命令。检查 `UserPromptSubmit`、`Stop`、`Interrupt`，更早的配置还可能在 `PreToolUse` 和 `SessionEnd` 中登记。保留同一事件下的其他命令，不要删除整个事件。

`claude-consult/scripts/interrupt.ps1` 属于共享停止机制。经授权升级时，用[共享中断配置](../../../README.md#windows-停止联动)生成的 `Interrupt` 和 `SessionEnd` 命令替换原有共享命令，避免重复注册。重新检查信任和启用状态。安装器不会改动本机配置。
