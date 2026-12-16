# Codex App 与 Gemini 工作流设计与验证

[技能入口](../skills/codex-gemini-workflow/SKILL.md)定义分工和路由，[桌面用法](../skills/codex-gemini-workflow/references/usage.md)给出请求与续接示例。以下记录实现边界和验证方法。代码位于 [skills/codex-gemini-workflow](../skills/codex-gemini-workflow/)。

## App 决策和单次派发

```mermaid
flowchart TD
  A["Codex App 主会话"] -->|已获授权且需要共同规划| P["collaborate / plan"]
  A -->|方案明确| X["collaborate / execute"]
  A -->|全权委托、只读分析或点评| D["delegate"]
  P --> G["Gemini 只读调查"]
  G -->|planned| B{"App 定稿"}
  B -->|追问，原会话只读| G
  B -->|最终提示词和可选门禁| X
  X --> W["Gemini 执行"]
  D --> W
  W --> V["程序核对会话、工作区、退出状态和门禁"]
  V -->|completed| F["App 汇报改动和实际测试"]
  G & V -->|需决策、操作被拒| Q["暂停并交回 App"]
  Q -->|有明确答复及有效凭据| R["原阶段、原会话续接"]
  G & V -->|失败、额度限制或取消| S["停止，保留现场"]
```

App 在调用之间掌握决策权。任务简单或已有明确方案时，直接执行只产生一次 Gemini 调用。联合规划通过多次只读调用收集依据，App 在最终提示词里确定方案和测试门禁。脚本不推断任务难度，不调用其他模型生成提示词，也没有自动审查、返工、复测或签收节点。用户主动要求的 `delegate/review` 保持只读。

[graph.mjs](../skills/codex-gemini-workflow/scripts/graph.mjs) 保留 LangGraph 的状态、暂停和恢复能力。新任务按 `baseline → dispatch → inspect` 执行。每次图调用最多派发一次。`plan_ready` 和 `followup` 仅负责暂停和接收回复，恢复时从 `dispatch` 继续。操作取消后直接结束。用户可明确追问已完成的任务，完成无需额外请求。

## 规划到执行的权限边界

[contracts.mjs](../skills/codex-gemini-workflow/scripts/contracts.mjs) 区分三类权限。

| 请求 | 允许的行为 |
| --- | --- |
| `delegate/analyze`、`delegate/review` | 只读调查或点评。续接时不能改变原操作、模式或权限。 |
| `collaborate/plan` | 用户已授权后续实现，当前调用仍只读。所有仓库在调查期间的 Git 可见变化都会阻止交接。 |
| `collaborate/execute`、`delegate/execute` | 只能在获准范围写入。对用户已有文件修改、索引、排除路径和 Git 根目录的保护继续生效。 |

1. App 传入各项目基线和授权路径。规划阶段只向 Gemini 提供受保护的路径，不传文件指纹。`additionalWorkspaces` 对应独立仓库，工作区不得重叠。
2. 只读请求禁止编辑工具，提示词禁止改变状态。终端命令仍可能写入，因此 [workspace.mjs](../skills/codex-gemini-workflow/scripts/workspace.mjs) 还会在调用前后核对文件指纹、分支和 HEAD。Git 指纹不覆盖忽略文件和仓库外内容。
3. 仅成功的 `planned` 可以交接。App 同时提供 `action: "execute"`、`resume.action: "execute"` 和非空 `instructions`，可另给 `paths` 和 `checks`。用原规划字段重建摘要，确认目标、既定约束、基线、项目和权限未变。任何规划建议均不能自行扩大授权。
4. 工作流按稳定顺序取得所有写锁，复查现场和计划路径。若任务已开始写入，续接还须匹配最新写入标识。后续写入尝试会使旧的写入凭据失效，即使最终字节相同。写锁协调共用同一系统临时目录的本地任务。
5. 每次调用启动新的 AGY 进程。交接时使用 `--conversation` 恢复原 Gemini 会话，按当次权限生成参数和沙箱设置。规划与执行不共享进程。会话缺失或变更时立即停止。交接后新的凭据绑定完整执行请求，普通追问不能更改定稿或门禁。

## 结果与门禁

[gemini.mjs](../skills/codex-gemini-workflow/scripts/gemini.mjs) 与 [Gemini 适配器](../skills/codex-gemini-workflow/worker/gemini-adapter.mjs) 共同构建最终提示词，使用同一输出格式 `{status, message, questions, checks}`。无门禁时不要求测试，也不要求填自审证明。独立的 Codex Worker 保留原有规则。

[nodes.mjs](../skills/codex-gemini-workflow/scripts/nodes.mjs) 使用 Git 核对实际累计改动。实现请求中每个 `checks` 命令都须按原文报告，最后一次退出码须为零。Worker 在代理脱敏前按原命令匹配门禁，工作流按序号核对报告与工具事件。同一命令重试时，按工具步骤顺序取最后一次结果。漏报、失败或与已观察结果冲突时，门禁未通过。工具未提供可匹配的证据时，沿用 Gemini 报告。程序不会复跑命令。

终态保留每次尝试。Git 核对失败或报告不合规时，仍从已收到的结果中提取格式有效的检查记录，仅用于汇报。错误摘要只引用门禁序号，避免回显原命令中的代理凭据。

| 结果 | 含义 |
| --- | --- |
| `planned` | 已有只读建议，App 可以讨论或定稿。 |
| `completed` | Gemini 报告完成，程序校验通过。 |
| `blocked/decision_required` | Gemini 提出需解决的问题，交由 App 处理。 |
| `needs_review` | 工具错误或拒绝项需要核实。 |
| 其他 `blocked` | 范围冲突、工作区发生变化、凭据失效等。 |
| `failed`、`cancelled`、`model_at_capacity` | 停止派发并保留已知的变更与检查结果。不自动重放或切换模型。 |

## 会话与检查点

- App 的 `thread_id` 绑定原聊天，`turn_id` 绑定当前回合的取消信号。`workflowId` 是 LangGraph 任务 ID，与 Gemini 的 `sessionId` 分开校验。
- [checkpoints.mjs](../skills/codex-gemini-workflow/scripts/checkpoints.mjs) 只将暂停边界保存在用户系统临时目录。业务状态跨进程只保留调用次数、会话 ID 和工作区摘要。原请求、报告和提示词由 App 保留。磁盘不存完整对话、源码或可直接重放的请求。
- 恢复前核对原任务摘要、回合中断、会话、次数、工作区和写入标识。进入图前原子消费检查点。竞争者只有一个能继续。损坏、过期、旧版本或已消费的凭据不能恢复。升级前应先处理现有暂停任务。
- `roundsUsed` 是累计 Gemini 请求数，含只读规划和明确追问。没有自动循环或固定的讨论轮数。用量、阶段和工具计数只覆盖本次启动。

## 中断和退出

[desktop.mjs](../skills/codex-gemini-workflow/scripts/desktop.mjs) 在原生终端启动。[terminal.mjs](../skills/codex-gemini-workflow/scripts/terminal.mjs) 通过本机命名管道接收一次任务。Node REPL 断开时原终端继续运行，可在任务结束前从同一 App 线程重新连接。原终端仅输出启动确认和最终摘要，完整结果与凭据经私有管道交回。接收端失联时标记 `localResultLost`，不得重新派发。

委托用标准输入输出，协作用私有 IPC，后者支持流式活动、检索统计和独立的进程收尾核对。协作进程拒绝第二次派发。工作流等待 AGY 和 Worker 正常退出，重新核对工作区后才交回续接凭据。退出异常、丢失 IPC、重复结果或迟到的改动均阻止交接。

脚本每 200 毫秒和各阶段间检查本回合的中断标记。持久会话还尝试只读查询 `thread_history_1.sqlite` 的 `interrupted` 状态。取消、原生宿主丢失或通信异常时，由 Windows 私有 Job Object 回收本任务的子进程。停止不回滚已有改动。

## 进度和统计

- [安装器](../install.mjs) 直接安装固定版本的 Codex CLI，仅用于本机进度卡片注册。工作流无 Codex SDK 依赖。卡片通过 MCP Apps SDK 提供只读视图。
- `workflow` 和 `gemini` 事件只携带筛选后的类别、标题、文件名、计数及状态。卡片使用原任务 ID，规划和执行沿用一张卡片。完整命令、原始输出、源码和凭据不写入卡片。进度快照 24 小时后过期。
- [检索统计](../skills/codex-gemini-workflow/references/usage.md#检索统计) 在原有工具事件中生成任务隔离的 HMAC 指纹，默认仅在协作路径采集，保留 30 天。新记录按 Gemini 规划和执行分组，跨阶段计算自身重复。历史版本在查询时保留原来源和重合率。采集不添加模型调用，也不参与任务决策。

## 验证范围

自动化测试使用临时 Git 工程、模拟 Gemini 和真实 Windows 子进程。覆盖直接写入、多轮只读讨论、授权交接、普通只读防升级、测试门禁、跨项目范围、一次性凭据、并发、断线重连、取消、异常退出、卡片隐私、历史统计及隔离安装。真实 AGY 联调使用独立临时工程，对比规划和执行的会话 ID、实际变更和指定检查，另测直接执行无门禁。

在仓库根目录运行以下离线回归命令。安装测试会在隔离目录恢复锁定依赖。

```cmd
node --test skills/codex-gemini-workflow/tests/workflow_test.mjs skills/codex-gemini-workflow/tests/events_test.mjs
node --test skills/codex-gemini-workflow/progress/test.mjs
node --test skills/codex-gemini-workflow/tests/retrieval_test.mjs
node --test tests/worker_shared_test.mjs tests/skill_gate_test.mjs skills/codex-gemini-workflow/tests/worker_test.mjs
node --test skills/codex-gemini-workflow/tests/desktop_test.mjs skills/codex-gemini-workflow/tests/interrupt_test.mjs skills/claude-consult/tests/interrupt_test.mjs
node --test tests/install_test.mjs tests/worker_install_test.mjs
git diff --check
```

### 既有卡片测量记录

以下结果来自旧版卡片的隔离验证，仅作为历史记录。Windows 上用 Codex App 自带的 `0.178.0-alpha.5` 程序启动隔离的 app-server，以本地固定响应模拟模型，检查实际发出的请求。直接调用和代码模式均只收到首次确认及宿主附加信息。每种模式通过应用接口读取进度 101 次，新增模型请求与工具消息均为零。显式开启下一轮后，请求仍只包含一次工具结果，没有刷新记录或快照。对同一份真实任务快照，直接调用的工具输出按 JSON 序列化后的 UTF-8 大小从 1,568 字节降至 130 字节。具体字节数会随内容和宿主包装变化。

卡片在内置浏览器中回放上述宿主数据，覆盖元数据传递、工具参数回退和空字段。自动测试还覆盖折叠、隐藏、手动与定时刷新，以及 12 小时模拟时间内 10,000 次活动的输出对比。上述验证未测量线上模型的计费 token，也未在已打开的聊天中替换运行中的 MCP 连接。
