# 桌面启动方法

在 Windows 和 Node.js 22+ 上，从工具箱根目录执行 `node install.mjs codex`。安装器按锁文件把 LangGraph.js、Zod、Codex SDK 和对应平台的 Codex CLI 安装到此 Skill 的真实目录，Worker 使用共用 Koffi。准备已登录的 Codex 和 AGY。桌面端、SDK、AGY 会分别使用自己的上下文和额度。安装器不更改 Codex Hook 配置或信任状态。

在 Codex App 输入 `@gemini 实现……` 即使用完整流程。通过链接打开 Skill 时，先用 `fs.realpathSync` 找到真实目录。相对它读取 `../../shared/worker/protocol.md`。检查 `git status --short --untracked-files=all`、`git diff --cached`、`git diff` 并阅读相关新文件。不要把完整源文件、会话记录或凭据复制进任务。

## 从 Node REPL 启动

在桌面端 Node REPL 中导入真实路径下的模块。以下目标、路径和检查仅为示例。先根据用户授权填写，再启动。

```js
const fs = await import("node:fs")
const { pathToFileURL } = await import("node:url")
const home = fs.realpathSync("D:/codex/home/skills/codex-gemini-workflow")
const workflow = await import(pathToFileURL(home + "/scripts/desktop.mjs").href)
const cwd = "D:/code/example"
const task = {
  authorized: true, cwd, goal: "保留查询参数的空值和重复键",
  decisions: ["维持现有公开 API"],
  allowedPaths: ["src/parser.ts", "tests/parser.test.ts"], excludedPaths: [],
  acceptance: ["a=&a=2 保留两个值", "解析器现有测试通过"],
  checks: ["node --test tests/parser.test.ts"],
  baseline: workflow.snapshot(cwd)
}
const run = workflow.launch(nodeRepl.requestMeta, task)
```

- `cwd` 是 Git 工作区内绝对目录。路径按相对 `cwd` 的文件或目录填写，使用正斜杠，无尾斜杠和通配符。`.` 表示整个目录，排除项优先。初始已有改动的文件受保护。脚本比较 HEAD、暂存对象和工作区文件指纹，覆盖 Git 可见的未跟踪文件。遇到冲突或脏子模块先处理基线。Git 忽略的产物和仓库外路径不在差异检测范围内。路径检查不能阻止所有越界写入，发现异常会停下并保留现场。
- 所有数组都要传。至少指定一个允许路径和一条验收条件。没有适用的自动检查时可传空的 `checks`，用可人工核验的验收条件说明如何判断。命令由 Gemini 执行并逐条报告退出码。桌面端独立复验。
- 启动器从本次 `nodeRepl.requestMeta["x-codex-turn-metadata"]` 读取 `thread_id` 和 `turn_id`，直接启动 `node scripts/workflow.mjs --codex-turn <thread_id> <turn_id>`，通过 stdin 传一份 UTF-8 JSON。子进程不读取 REPL。SDK 每次新建只读线程，AGY 在同一目录沿用其实际返回的 `sessionId`。
- 在后续 REPL 调用中用 `nodeRepl.write(run.progress())` 读取并清空近期 stderr 进度。用下面的有限等待轮询，保留原来的 `run`，不要重复启动。退出后读取 `const { code, result } = await run.finished`。stdout 只含最终 JSON，仅 `ready_for_acceptance` 和桌面明确签收后的 `accepted` 退出码为 0。其他状态读取 JSON 判断下一步。

```js
nodeRepl.write(await Promise.race([run.finished,
  new Promise(resolve => setTimeout(() => resolve(run.progress()), 10000))]))
```

## 停止与取消

用户撤销授权时调用 `run.cancel()` 并等待 `run.finished`。桌面端中断依赖已信任的[共享 Interrupt Hook](../../claude-consult/hooks.example.json)、本回合已启用的守卫中断钩子或持久会话的可用索引。确认进程退出，检查已写文件。强制结束可能没有最终 JSON。如果无法确认上次写入是否完成，检查 Git 和进程，向用户说明现场。禁止重新发送原请求或自动续跑。

每个受管进程使用独立的 Windows Job Object。外层脚本每 200 毫秒检查本回合的取消标记，并在各阶段之间复查。持久会话还会尝试从 `thread_history_1.sqlite` 只读查询本回合的 `interrupted` 状态，此备用方式依赖本机表结构。临时会话需要可用的中断钩子。取消会向 SDK 传递 AbortSignal，或结束正在写入的子进程。不要按进程名批量结束其他任务。

## 续接和验收

每次调用返回 `workflowId`、`status`、`stage`、`reason`、`roundsUsed`、`sessionId`、`changedFiles`、`checks`、`evidence`、`unresolved`、本次耗时和本次进程分开的 `usage.sdk`、`usage.gemini`。首次执行算第 1 轮，第 5 轮仍审查。只有 SDK 确认通过且证据完整才交给桌面端。

| 状态 | 桌面端动作 |
| --- | --- |
| `ready_for_acceptance` | 检查基线以来的真实变更，阅读新增文件，独立验证关键行为及检查结果。 |
| `needs_review` | 逐项核实 `worker.errors`、`worker.deniedActions` 和实际改动。只有确认可以继续并给出具体修正指令后才续接。 |
| `blocked` 且 `reason: "decision_required"` | 汇报 `unresolved` 的问题、原因和影响。拿到明确决策并确认存在 `continuation` 后，按下面的决策示例继续。 |
| 其他 `blocked` | 报告范围冲突、现场变化、证据缺口或轮次耗尽。不得重新计数。 |
| `accepted` | 桌面端已明确提交验收结论，图已结束。 |
| `failed`、`model_at_capacity`、`cancelled` | 保留失败阶段和原始原因，停止派发。不要猜测会话、自动重试或切换模型。 |

LangGraph 在正常返工时连续执行。需要桌面介入时调用 `interrupt`，返回结果后进程退出。由桌面端保存原始任务、基线、累计决策、检查和验收证据。以下操作都是独立示例，每个检查点最多消费一次。

- `workflowId` 是图线程 UUID。它与 App 的 `thread_id`、`turn_id`、SDK 各次的 `usage.sdk[].threadId` 和 Gemini 的 `sessionId` 分开使用。续接必须留在同一 App 线程，每次都从当前请求读取真实回合 ID。
- `pause` 包含 `workflowId`、`sessionId`、`roundsUsed` 和 `checkpoint`。还有写入轮次时同时返回兼容的 `continuation`。第五轮审查通过仅返回 `pause`，允许验收或取消。规划时还没有 Gemini 会话，`sessionId` 为 `null`，已用轮次为 0。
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

可选。将[示例配置](../../gemini-worker/guard.example.json)的命令组按事件合并到 `$CODEX_HOME/hooks.json`，保留其他钩子。按工具箱真实路径填写命令，并在 Codex 设置中检查信任及启用状态。`UserPromptSubmit` 登记回合，`Interrupt` 标记中断，`Stop` 只在已写入且缺少验收结论时纠偏一次。中断、容量耗尽或 `stop_hook_active` 时跳过纠偏。系统临时目录仅保留运行标识、状态和证据摘要。

桌面端独立核对最新写入后，在 REPL 中用实际差异和复验结果填写 `diff`、`checks`。使用最后一次写入所属回合的真实元数据及最新结果中的会话 ID。下面示例在该回合内执行。只有 SDK 已审查通过且写入进程已退出才允许签收，后续写入使旧验收失效。

```js
const { spawnSync } = await import("node:child_process")
const { thread_id, turn_id } = nodeRepl.requestMeta["x-codex-turn-metadata"]
const attestation = { threadId: thread_id, turnId: turn_id, sessionId: result.sessionId, diff, checks }
const decision = spawnSync("node", [home + "/../gemini-worker/scripts/accept.mjs"], {
  input: JSON.stringify(attestation), encoding: "utf8", windowsHide: true
})
nodeRepl.write({ code: decision.status, stdout: decision.stdout, stderr: decision.stderr })
```

检查退出码为 0 且返回 `{"accepted":true}`。如写入后确有阻塞，改传 `{ threadId, turnId, reason }` 并说明具体原因。返回 `{"blocked":true}` 只表示登记了阻塞。中断后不要签收。
