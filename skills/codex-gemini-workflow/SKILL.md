---
name: codex-gemini-workflow
description: >-
  Use for @gemini, $codex-gemini-workflow, or an explicit request in Windows
  Codex App to have Gemini analyze, design, review, implement, test or continue
  a task. Relay fully delegated work or collaborate with read-only Codex SDK
  planning and review. Discussion alone never authorizes a model call or edit.
---

# Gemini 委托与协作

仅 Codex App 主会话可按[桌面用法](references/usage.md)从 `scripts/desktop.mjs` 启动。禁止直接调用 AGY、执行或导入内部 Worker、另写入口或递归委派。

## 先判断用户意图

单独提及 `@gemini`、讨论流程或询问用法时不启动。用户指定的模式优先。只读不得升级为写入，模式与权限冲突时先澄清。

| 用户要求 | mode | action |
| --- | --- | --- |
| 点评提交或差异 | delegate | review，只读 |
| 调查、分析、给方案 | delegate | analyze，只读 |
| 全权交给 Gemini、Codex 只传话 | delegate | 按原任务选 analyze、review 或已授权的 execute |
| 实现、修复 | collaborate | execute |
| 继续原任务、回答提问 | 继承 | resume，带原任务和最新一次性凭据 |

同仓库、同目标、同权限的关联只读问题合并一次，保留原话和必要背景。仅 `analyze` 可传 `effort`，默认 `medium`，简单定位可选 `low`，复杂方案用 `high`。点评固定 `high`，实现和返工沿用 AGY 设置。

用户在 A 项目中明确要求修改下游 B 时，按[跨项目写入](references/usage.md#跨项目写入)选择工作区。只需 B 时直接以 B 为 `cwd`。同时需要 A 的上下文时，保留 A 并将 B 加入 `additionalWorkspaces`，只授权用户指定的改动。已明确的项目和范围无需重复确认。不要通过扩大到共同父目录或关闭沙箱解决跨仓库问题。

## 按模式执行

**全权委托**时，Gemini 在授权内自行调查、决策，获准写入时自行实现、测试、自审和修复。桌面端只转达原任务、进度、问题、答复和结果，处理权限、异常与取消。超出授权原样询问用户。不得规划、调用 SDK、复跑测试、安排返工或独立验收。

**协作开发**按[协作协议](../../shared/worker/protocol.md)分工。

| 角色 | 职责 |
| --- | --- |
| Codex App | 确认方案、授权范围、验收条件和验证命令，独立复验并签收，不代写代码 |
| Codex SDK | 只读规划步骤、路径和风险，每轮用新线程独立审查实际差异和证据 |
| Gemini | 深入调查，编写业务代码和测试，自审、验证、返工 |
| Workflow | 核对工作区，仅在明确要求 `rework` 且有余量时自动返工。含首轮最多五轮，末轮仍审查 |

## 启动和等待

1. 核实 AGENTS.md 和授权。写入前保存 Git 基线、允许和排除路径，保护已有修改和索引。
2. [按事件等待](references/usage.md#按事件等待)。仅初次启动时读取一次 `await run.waitForEvent()`。首个事件含 `cardId` 且工具可用时，调用一次 `mcp__gemini_progress__show_progress`，传 `{ id: cardId }`，只回传确认文本。后续在同一 REPL 直接等待 `const { result } = await run.finished`，仅输出 `workflow.summary(result)`。完整结果和凭据留在本地。不要轮询、打印阶段事件、输出整份结果或调用 `get_progress`。
3. [续接](references/usage.md#续接和验收)沿用原任务、基线、累计决策、模式、权限、强度和会话。目标、模式或授权改变时核实现场后另开任务。
4. 协作返回 `ready_for_acceptance` 后独立复验，通过后[签收一次](references/usage.md#完成或取消暂停)。仅 `accepted` 表示已签收。
5. 撤销授权立即[取消](references/usage.md#停止与取消)。结果不明时保留现场。禁止猜测会话、自动重放、换模型、重置轮次、提交或推送。

## 进度播报

只有用户主动查询[检索统计](references/usage.md#检索统计)时才运行本地报告。查询本身不启动 Gemini 或 SDK。不要把指纹、重合率或报告自动发到卡片、提示词或任务结果中。

进度卡片自行读取任务步骤、最近活动、变更文件数和检查结果。工具调用统计、日志和单次工具异常留在本地，仅在明确需要排查时按项读取。聊天只保留启动确认、需要决定或授权的阻塞、重要异常、必要的审查和验收结论及最终结果。任务暂停时，说明影响和是否需要用户介入。续接、返工、取消和签收沿用原卡片，别把编号或内部事件贴到聊天。卡片不可用时直接等待结果，不重复创建卡片、轮询或重新派发。

只报新增事实。**每段只写一个任务的一个来源，段间留一个空行**。段首加粗来源标签，多任务时一并加粗任务名。按实际轮次汇报，不从心跳推测动作或百分比，不转发工具原文。

- `[Workflow]` 实际变更、阻塞、签收和终止。
- `[Codex SDK]` 规划、独立审查、发现和复验结果。
- `[Gemini]` Gemini 报告的测试或结论。
- `[Codex App]` 桌面端自己的决策、复验和统计说明。仅用于聊天，不作为工作流事件来源。

双任务播报示例

**[Workflow] B 版** 已签收。

**[Gemini] A 版** 需要确认是否保留旧接口。
