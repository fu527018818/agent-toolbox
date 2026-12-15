# 桌面启动方法

在 Windows 和 Node.js 22+ 上，从工具箱根目录执行 `node install.mjs codex`。安装器把 SDK 和对应平台的 Codex CLI 安装到此 Skill 的真实目录，Worker 使用共用 Koffi。准备已登录的 Codex 和 AGY。桌面端、SDK、AGY 会分别使用自己的上下文和额度。安装器不更改 Codex Hook 配置或信任状态。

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
- 在后续 REPL 调用中用 `nodeRepl.write(run.progress())` 读取并清空近期 stderr 进度。用下面的有限等待轮询，保留原来的 `run`，不要重复启动。退出后读取 `const { code, result } = await run.finished`。stdout 只含最终 JSON，只有待桌面验收时退出码为 0。

```js
nodeRepl.write(await Promise.race([run.finished,
  new Promise(resolve => setTimeout(() => resolve(run.progress()), 10000))]))
```

## 停止与取消

用户撤销授权时调用 `run.cancel()` 并等待 `run.finished`。桌面端中断依赖已信任的[共享 Interrupt Hook](../../claude-consult/hooks.example.json)、本回合已启用的守卫中断钩子或持久会话的可用索引。确认进程退出，检查已写文件。强制结束可能没有最终 JSON。保持原会话，等待用户明确要求后再处理。

每个受管进程使用独立的 Windows Job Object。外层脚本每 200 毫秒检查本回合的取消标记，并在各阶段之间复查。持久会话还会尝试从 `thread_history_1.sqlite` 只读查询本回合的 `interrupted` 状态，此备用方式依赖本机表结构。临时会话需要可用的中断钩子。取消会向 SDK 传递 AbortSignal，或结束正在写入的子进程。不要按进程名批量结束其他任务。

## 续接和验收

结果含 `status`、`stage`、`reason`、`roundsUsed`、`sessionId`、`changedFiles`、`checks`、`evidence`、`unresolved`、本次耗时和分开的 `usage.sdk`、`usage.gemini`。首次执行算第 1 轮，第 5 轮仍审查。只有 SDK 确认通过且证据完整才交给桌面端。

| 状态 | 桌面端动作 |
| --- | --- |
| `ready_for_acceptance` | 检查基线以来的真实变更，阅读新增文件，独立验证关键行为及检查结果。 |
| `needs_review` | 逐项核实 `worker.errors`、`worker.deniedActions` 和实际改动。只有确认可以继续并给出具体修正指令后才续接。 |
| `blocked` | 报告未决问题、范围冲突、证据缺口或轮次耗尽。不得重新计数。 |
| `failed`、`model_at_capacity`、`cancelled` | 保留失败阶段和原始原因，停止派发。不要猜测会话、自动重试或切换模型。 |

桌面复核发现遗漏时，仅使用最近结果中的 `continuation`。保留原任务、原始基线和完整轮次信息，重新读取当前回合元数据。系统临时目录保存一次性续接标记，文件名仅含摘要。标记丢失或已消费、工作区变化、缺失会话、轮次耗尽或没有 `continuation` 时停止。每条反馈都要给出位置、复现、预期和复验方法。

```js
const feedback = [{
  location: "src/parser.ts:41", problem: "parse('a=&a=2') 丢掉首个空值",
  expected: "按顺序返回空字符串和 2", verify: "补充该输入并复跑解析器测试"
}]
const repair = workflow.launch(nodeRepl.requestMeta, {
  ...task, resume: { ...result.continuation, feedback }
})
```

`guardActive` 表示本回合已由注册钩子登记。单独核对 Stop 是否受信任并启用。按[守卫说明](#验收守卫)提交独立检查证据，或如实登记阻塞。脚本只登记 SDK 审查状态，永不代签。未启用时由桌面端直接给出独立核验结论。

## 验收守卫

可选。将[示例配置](../../gemini-worker/guard.example.json)的命令组按事件合并到 `$CODEX_HOME/hooks.json`，保留其他钩子。按工具箱真实路径填写命令，并在 Codex 设置中检查信任及启用状态。`UserPromptSubmit` 登记回合，`Interrupt` 标记中断，`Stop` 只在已写入且缺少验收结论时纠偏一次。中断、容量耗尽或 `stop_hook_active` 时跳过纠偏。系统临时目录仅保留运行标识、状态和证据摘要。

桌面端独立核对最新写入后，在 REPL 中用实际差异和复验结果填写 `diff`、`checks`。取当前回合元数据及最新结果中的会话 ID。只有 SDK 已审查通过且写入进程已退出才允许签收，后续写入使旧验收失效。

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
