---
name: codex-gemini-workflow
description: >-
  Use for @gemini, $codex-gemini-workflow, or an explicit request in Windows
  Codex App to have Gemini analyze, design, review, implement, test or continue
  a task. Relay fully delegated work or collaborate with read-only Codex SDK
  planning and review. Discussion alone never authorizes a model call or edit.
---

# Gemini 委托与协作

所有 Gemini 任务共用一个入口。仅桌面端主会话可按[桌面用法](references/usage.md)调用 `scripts/desktop.mjs` 的 `launch(nodeRepl.requestMeta, task, options)`，由它启动 `workflow.mjs` 和 LangGraph。`worker/` 是本技能内部的执行层。禁止直接运行 AGY、执行或导入内部 Worker、另写启动脚本。SDK 子会话、Gemini 和其他受托执行者禁止递归委派。

## 先判断用户意图

用户明确指定的模式优先。单独的 `@gemini`、讨论工作流或询问怎么用，都不启动任务。只读请求不得变成写入。用户要求的模式与权限无法同时满足时先澄清。

| 用户要求 | mode | action |
| --- | --- | --- |
| 点评、审查提交或差异 | delegate | review，只读 |
| 调查、分析、给出方案 | delegate | analyze，只读 |
| 全权实现、全部交给 Gemini、Codex 只传话 | delegate | 依原任务选 analyze、review 或已授权的 execute |
| 实现功能、修复问题 | collaborate | execute |
| 继续同一任务、回答 Gemini 的提问 | 继承原模式 | resume，带最新一次性凭据和原任务 |

对同一目标、同一授权范围的关联只读问题，保留用户原话和必要背景，一次交给 Gemini。不同任务或权限分开处理。简单定位用 `analyze` 的 `effort: "low"` 或默认的 `"medium"`，项目分析用 `"medium"`，复杂技术方案用 `"high"`。点评固定为 `"high"`。实现和返工沿用 AGY 默认设置。

同一任务沿用原模式、权限、推理强度和会话。用户切换模式、任务或授权时核实现场，按新范围发起新任务。禁止改写旧凭据、猜测会话或把只读续接升级为可写。取消后不得自动恢复。

## 按模式执行

- **delegate** 传递原任务、必要上下文和授权边界。Gemini 自行调查、设计和决策，获准写入时自行实现、测试、自审和修复。桌面端只转达进度、原问题、用户答复和最终结果，并处理权限、异常和取消。不制定方案、不安排返工、不复跑测试、不调用 Codex SDK 或要求独立质量验收。明确标注结论来自 Gemini。超出授权的决定原样交给用户。
- **collaborate** 按[协作协议](../../shared/worker/protocol.md)确认目标、决策、范围、验收条件和验证命令。SDK 只读规划步骤、目标文件和关键风险。Gemini 负责深入调查、全部业务代码和测试的编写、自审、验证与返工。工作流核对实际变更，SDK 每轮新开只读线程独立审查。只有明确的 `rework` 才自动返回原会话。首次计入五轮上限，第五轮仍审查。仅在 `ready_for_acceptance` 后独立复核累计差异、新文件和关键验证。发现遗漏且有余量时带具体反馈续接。复验通过后用最新 `pause` 和真实的 `diff`、`checks` 提交一次 `resume.action: "accept"`。只有 `accepted` 才表示已签收。不能复验时说明阻塞原因。

协作时桌面端负责决策、授权和最终验收，不代写实现或修复。工作区指纹由脚本核对。SDK 审查和桌面复验都要检查实际变更，优先核实关键反例和遗漏。证据有缺口、相互矛盾或风险高时再扩大验证范围。

协作自动返工由工作流在同一次运行内串行复用 AGY 进程。SDK 审查期间保持原 `run`，不要另起任务。暂停后进程已关闭，续接仍用原任务和最新凭据。进程意外退出或结果不明时先核实现场，禁止重发写入。

Windows 下仅对显式传 `{ reuse: true }` 的 `delegate/analyze` 支持同回合只读进程复用；其他模式与默认调用保持原语义。仅同一桌面进程、同一线程与回合、同一真实目录、同一任务和 `effort`（`low`/`medium`/`high`），且携带最新有效一次性 `continuation` 的连续追问才复用同一只读 Worker 与 AGY，空闲上限 120 秒且请求进行中不计时。`await run.close()` 等待活跃请求返回结果后优雅关闭空闲进程，`run.cancel()` 立即中断并清理整棵进程树。仅在发送前确认不可复用时退回原单次路径；发送结果不确定、断连或异常时失败关闭并释放资源，绝不自动重发或混用读写权限。

## 启动和等待

1. 核实适用的 AGENTS.md 和用户授权。写入前保存 Git 基线、允许和排除路径。初始已改文件整文件受保护，保留原工作区和索引。保留原任务、基线、累计决策、最新结果和凭据。
2. 用 `await run.waitForEvent()` 长等待。普通心跳仅内部缓存。只按真实事件的来源和轮次汇总有信息增量的进展，区分 `[Codex SDK]`、`[Gemini]`、`[Workflow]`。避免短间隔查询、反复检查 Git 或猜测模型动作。等待超时后复用同一个 `run`。终态读取 `await run.finished`。
3. 用户撤销授权时调用 `run.cancel()` 并等待退出。暂停、拒绝、额度不足、范围冲突、取消和进程异常分别处理。无法确认上次写入时保留现场，停止自动执行。禁止自动重放、换模型、重置轮次、提交或推送。按[续接和验收](references/usage.md#续接和验收)使用当前回合元数据继续。
