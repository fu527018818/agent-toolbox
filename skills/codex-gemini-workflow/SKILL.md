---
name: codex-gemini-workflow
description: >-
  Use for @gemini, $codex-gemini-workflow, or an explicit request to have Gemini
  implement, fix, refactor or test code in Codex App on Windows. Codex SDK plans
  and reviews each round, Gemini implements and tests, and the desktop lead
  verifies the result. Do not start writes for questions, analysis or plans alone.
---

# Codex 与 Gemini 协作实现

LangGraph.js 在本地调度规划、实现、实际差异检查、审查和证据核验。只有明确的审查返工会自动继续。首次写入计入五轮上限，每轮都要独立审查。桌面端保留任务、原始基线、累计决策和最新结果。

`@gemini` 加上明确的实现任务即授权这套工作流。同一任务的后续修复仍走此流程，直到用户撤销授权。仅提问、只读分析、仅写计划或讨论入口时不启动写入。只有桌面端主会话可启动。不得直接调用 AGY 或内部 Worker 跳过规划、审查或验收。SDK 子会话、Gemini 和其他受托执行者禁止继续委派。

1. 确认用户授权协作实现和两端模型调用。核对适用的 AGENTS.md、项目约定及[协作协议](../../shared/worker/protocol.md)。先确定目标、架构、范围、排除项、逐条验收条件和验证命令。未授权的决策交还用户。
2. 检查 Git 状态、暂存和未暂存差异以及未跟踪文件。基线中有改动的文件一律受保护，即使只想改其他行。遇到重叠先确认范围，在独立的干净工作区实现或报告阻塞，保留原工作区和索引。使用[桌面启动方法](references/usage.md)记录基线并传入当前回合元数据。
3. 按阶段向原对话报告进度。用户停止或撤销授权时取消当前调用，等待退出，检查部分写入。禁止自动重放、切换模型、重置计数、提交或推送。进程异常退出或不确定写入是否完成时立即交回桌面端核实。
4. `blocked/decision_required` 或 `needs_review` 会结束本次进程。先解决问题，再用最新的 `continuation`、原任务、当前 App 回合元数据和具体决策或反馈[显式续接](references/usage.md#续接和验收)。检查点丢失、已消费、工作区变化或轮次耗尽时停止。
5. 仅在 `ready_for_acceptance` 后独立复核实际累计差异、新文件和关键验证，逐项确认目标。发现可复现缺陷且有剩余轮次时，携带具体反馈返回原会话。任何后续写入都须重新审查和验收。
6. 只有桌面端可签收。守卫启用时，对最新写入提交自己取得的差异和检查证据。未启用时仍执行同样核验。其他结果说明阶段、已用轮次、现场、未决事项和所需决定，禁止把阻塞当成通过。
