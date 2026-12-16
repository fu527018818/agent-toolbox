# Codex 与 Gemini 工作流设计与验证

本文记录 LangGraph.js 工作流的内部设计和验证范围。[Skill](../skills/codex-gemini-workflow/SKILL.md) 定义模式、分工和进度播报，[桌面用法](../skills/codex-gemini-workflow/references/usage.md) 定义调用和验收操作，[共享协议](../shared/worker/protocol.md) 说明通用协作原则。

## 1. 从桌面端发起一次任务

唯一用户入口是 `@gemini`。桌面主会话按任务意图选择模式，脚本用严格的 Zod 请求校验和 LangGraph 条件边路由。两条路径复用同一份图、执行与结果检查节点、工作区检查和进程管理。

```mermaid
flowchart TD
  U["@gemini · Codex App 主会话"] -->|exec_command| L["原生终端 · desktop.mjs --terminal"]
  U -->|短调用| N["Node REPL · 当前回合和授权任务"]
  N -->|本地命名管道 · 交接一次| L
  L -->|当前 App 回合和 stdin JSON| W["workflow.mjs · 校验请求与回合"]
  W -->|首次| B["START → baseline · Git 指纹和权限"]
  W -->|续接| C["检查原任务、权限、会话、工作区、轮次并消费凭据"]
  C -->|Command| H{"恢复对应 interrupt 节点"}
  B -->|delegate| X["execute · 内部 Gemini Worker"]
  B -->|collaborate| P["plan · SDK 新建只读会话"]
  P -->|ready| X
  X -->|本轮完整结果| I["inspect · 会话、结果和实际变更"]
  I -->|delegate 完成、提问或需核实| F["followup · 返回 Gemini 答复或问题"]
  I -->|collaborate 正常| R["review · SDK 新建只读会话"]
  R -->|rework 且还有轮次 · 复用当前 AGY| X
  R -->|pass| V["verify · 检查覆盖范围和证据"]
  V -->|完整| A["acceptance · 等待桌面独立验收"]
  P & I & R -->|协作决策或拒绝项| D["decision 或 needs_review"]
  F & A & D -->|interrupt| K["关闭 Worker 和 AGY · 复查 Git · 保存一次性凭据"]
  K --> O["stdout 最终 JSON 并退出"]
  H -->|规划前的决定| P
  H -->|委托回复或有余量的协作反馈| X
  H -->|验收或取消| E([END])
  B & P & X & I & R & V -->|冲突、失败、耗尽或取消| E
  E -->|清理本次运行进程| O
  W -.->|stderr 结构化事件| Q["desktop · 本地进度快照"]
  Q -->|首次启动确认| U
  Q -.->|仅卡片读取 get_progress| CUI["Gemini 进度卡片"]
  O -->|私有结果| L
  L -->|命名管道 · 完整结果和凭据| N
  L -->|原终端会话 · 最终摘要| U
  L -.->|IPC cancel| W
```

桌面主会话通过 `desktop.mjs` 启动工作流。启动标记、回合绑定、Worker 角色和读写校验共同防止误调用，无法隔离同权限的本机代码。子会话禁止递归委派。模型沿用原认证和计费方式，工作流不自动签收、提交或推送，无常驻服务。

## 2. 文件与调用接口

工作流位于 [skills/codex-gemini-workflow](../skills/codex-gemini-workflow/)。运行环境为 Windows 和 Node.js 22+。在 Skill 真实目录固定 LangGraph.js 1.8.1、@langchain/core 1.5.5、Zod 4.6.7 和 Codex SDK 0.177.4。安装器校验锁文件版本、平台二进制及模块导入。参考官方 [Graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api)、[暂停与恢复](https://docs.langchain.com/oss/javascript/langgraph/interrupts)和[检查点接口](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)。

| 文件 | 作用 |
| --- | --- |
| `SKILL.md`、`scripts/desktop.mjs`、`scripts/terminal.mjs` | 规定授权和验收边界。原生终端接收当前请求，启动和管理工作流进程，交回结果。 |
| `scripts/workflow.mjs` | 处理 JSON、取消、续接前置检查和图调用，每次启动只调用一次图。 |
| `scripts/graph.mjs`、`scripts/nodes.mjs` | 用 StateGraph 和条件边声明路径，各节点只执行所属阶段。 |
| `scripts/state.mjs`、`scripts/contracts.mjs` | 用 StateSchema 和 Zod 定义状态、输入及模型输出。两端共用由 Zod 导出的 JSON Schema。 |
| `scripts/checkpoints.mjs` | 从 MemorySaver 提取已暂停的检查点，校验一次性续接凭据，恢复到新进程。 |
| `scripts/workspace.mjs` | 保存基线指纹，比较实际累计差异，检查修改边界。 |
| `scripts/codex.mjs` | 封装 SDK 的只读规划和独立审查，解析结构化结果。 |
| `scripts/gemini.mjs` | 按任务构造提示词、权限和输出格式。写入前发现相关项目技能。 |
| `scripts/worker-client.mjs` | 启动内部 Worker。委托单次调用，协作按运行持有私有 IPC 通道，取消或交回时确认退出。 |
| `scripts/provider-status.mjs` | 区分提供方错误和普通诊断文本，判断额度限制、拒绝项及进程结果。 |
| `scripts/codex-turn.mjs` | 工作流和 Worker 共用回合绑定、中断标记与 Windows Job。 |
| [worker/run-gemini.mjs](../skills/codex-gemini-workflow/worker/run-gemini.mjs)、[worker/task-stream.mjs](../skills/codex-gemini-workflow/worker/task-stream.mjs) | 校验进程间请求和读写权限，调用 AGY。协作时串行收发请求，核对会话、进程设置和轮次。 |
| `scripts/events.mjs` | 统一事件结构，筛选统计字段，定义终态和唤醒条件。 |
| `tests/`、`package.json` 和锁文件 | 用模拟调用验证流程，固定 SDK 版本，使依赖独立于业务工程。 |

**桌面端 → 工作流**　主会话在原生终端启动 `desktop.mjs --terminal`。Node REPL 从当前请求元数据取得 `thread_id`、`turn_id`，通过本机命名管道交接[任务对象](../skills/codex-gemini-workflow/references/usage.md#准备任务)。原生进程只接收一次请求，按原回合启动工作流。终端命令行不含任务、凭据或会话信息。

**脚本 → Codex**　用 [`@openai/codex-sdk`](https://github.com/openai/codex/blob/main/sdk/typescript/README.md) 的 `codex.startThread({ workingDirectory: cwd, sandboxMode: "read-only" })` 创建会话。通过 [thread.runStreamed](https://github.com/openai/codex/blob/main/sdk/typescript/src/thread.ts) 传入 `outputSchema` 和 `signal`，消费真实活动，要求完整的 `turn.completed` 和最终结构化消息。仅无流式方法的适配器沿用 `run()`，流式异常不回退重发。每次审查都开新会话。禁止规划或审查会话继续委派。SDK 会话有独立上下文和用量。

规划和审查只接收目标、工作目录、既定决策、授权与排除路径、验收条件、检查命令、受保护文件的路径和原状态，以及派发前已通过的工作区检查。审查还接收轮次、Git 检出的累计变更、Gemini 报告的文件、自审和测试结果、上轮具体缺陷。完整 Git 基线和文件哈希留在工作流内。派发时的结论只覆盖当时的状态，审查后和暂停交接前仍需重新核对。

Windows 沙箱可能以不同用户执行 Git。基线或续接校验确认真实 Git 根目录后，只在 SDK 子进程和它的工具环境中追加该根目录的 [Git 命令作用域配置](https://git-scm.com/docs/git-config) `safe.directory`。不使用通配符，不更改用户或仓库配置，不扩大写入权限。已有配置项留在环境中，仅新增的键值经 [Codex 的 shell 环境设置](https://developers.openai.com/codex/config-reference/) 传给工具。宿主若限制变量继承，应按实际错误排查。

**工作流 → 内部 Worker**　[`gemini.mjs`](../skills/codex-gemini-workflow/scripts/gemini.mjs) 把桌面模式和操作分别存入 `workflowMode` 和 `taskAction`。Worker 的 `mode` 表示本次调用的操作，沿用会话时为 `"resume"`。单次委托走 stdin/stdout JSON，协作走本次进程树私有的 Node IPC。工作流检查授权范围，Worker 复核读写参数，工具执行时应用 Skill Gate。

**跨项目写入**　写入任务可通过 [`additionalWorkspaces`](../skills/codex-gemini-workflow/references/usage.md#跨项目写入) 声明额外的独立 Git 仓库。每个仓库单独采集基线、排除项和保护路径。仅这些附加根目录会交给 AGY 的 `--add-dir` 和只读 SDK 的 `additionalDirectories`。工作流依次锁定所涉及的仓库，用同一写入标识关联本次派发。续接时核对所有仓库的写入标识和合并指纹。主仓库用相对路径，附加仓库用绝对路径，验收逐一匹配实际变更与审查证据。

| 标识 | 使用范围 |
| --- | --- |
| App `thread_id` | 绑定原桌面会话，跨线程续接会被拒绝。 |
| App `turn_id` | 绑定当前请求的中断标记。每次启动从当前请求元数据重新读取。 |
| LangGraph `workflowId` | 随机 UUID，作为图的 `configurable.thread_id`。一次任务跨进程保持相同。 |
| SDK 线程 ID | 区分规划和各轮审查。由 SDK 管理。 |
| Gemini `sessionId` | 续接当前任务的实现上下文。只使用实际返回的 ID，保持同一工作目录。 |

## 3. 两种执行路径

### 全权委托

`delegate` 由基线节点直接进入共享的执行节点，按原任务调用分析、点评或授权实现。只读任务在工作区内自动取得 Git 指纹，禁止编辑，完成时核对实际差异。写入与协作使用相同的保护路径、Skill Gate 和实际差异检查。Gemini 的答复必须符合 `{status, message, questions, checks}`。程序检查会话、退出状态、拒绝项、测试退出码和工作区。结果归属于 Gemini，桌面只转达，不执行质量复验或签收。

只读任务按 [Skill](../skills/codex-gemini-workflow/SKILL.md#先判断用户意图) 选定的强度执行。提示词保留原始目标、授权边界、AGENTS.md、非递归 Skill、Git 只读命令和结构化结果要求。初次点评由适配器写入目标，追问沿用原任务。写入时发现项目 Skill，传入保护文件和检查要求。

每次启动只派发一次委托，不创建 SDK 线程。完成、提问和待核实的拒绝项在无副作用的 `followup` 节点保留[追问位置](../skills/codex-gemini-workflow/references/usage.md#全权委托的结果与追问)，随后退出。委托轮数统计用户明确发起的调用，不受协作五轮限制。

### 协作开发

协作采用 Evaluator-Optimizer 模式。每个任务先做一次基线检查和规划。每轮包含一次 Gemini 写入请求和随后的独立审查。返工从第 3 步继续。

1. **记录起点。** 桌面端检查项目规则、Git 状态、暂存及未暂存差异和未跟踪文件。在当前任务中保留区分已有改动与本任务改动所需的最少基线，随任务传给脚本。若同一文件的修改无法可靠区分，先确认范围，保护原有工作。
2. **规划。** SDK 只读查看相关规则和目标代码，得到步骤、具体路径与关键风险后返回 `ready`。不重新论证已有决策，不预写实现或做大规模枚举。深入调查、业务代码、测试及修复由 Gemini 完成。遇到待决问题返回 `blocked`。涉及未授权的架构、公开 API、依赖或范围变动时，先交回桌面端决策。只有已明确授权且计划在范围内才进入写入。
3. **执行。** 工作流给内部 Worker 的首次请求使用 `mode: "execute"`，返工使用 `mode: "resume"` 和原 `sessionId`。两者均为 `readOnly: false`、`keepSkills: true`、`rawPrompt: false`、`progress: true`。Gemini 汇报修改路径、自审发现、测试命令、退出码和阻塞项。
4. **审查。** 仅本轮收到完整结果，且会话、结构、错误项、拒绝项和工作区检查通过后才进入常规审查。SDK 直接查看工作区中本任务的累计变更，覆盖新文件、暂存和未暂存内容。逐项核对验收条件、范围、自审、测试命令和退出码，复验上轮问题，优先独立验证关键反例。证据不足、矛盾或涉及金额精度、数据一致性等高风险时再扩大验证或复跑全套。证据充分即结束，不设工具调用数上限。缺少必要证据时不得判定通过。SDK 不为复算基线调查工作流源码或阅读无关的受保护文件。
5. **分流。** 按下表决定下一步。最多执行 5 轮，首次写入计入上限。第 5 轮仍须审查，通过则交付，仍需返工则携带剩余问题返回桌面端。禁止自动重置计数。

| 审查结果 | 必须返回的内容 | 脚本动作 |
| --- | --- | --- |
| `pass` | 每条验收标准对应的文件、行为或检查证据 | 校验证据，完整后暂停并返回 `ready_for_acceptance`。 |
| `rework` | 文件位置、可复现问题、预期行为和复验方法 | 将具体反馈发回同一 Gemini 会话，随后重新审查。 |
| `blocked` | 需要决定的问题、理由和影响范围 | 停止写入，交回桌面端。 |

### 单次运行内复用 AGY

- 首次写入前完成范围和 Git 检查，按需启动一个绑定 App 回合的 Worker，由它占用一个 Gemini 并发名额并启动 AGY。复用仅限同一次运行、同一线程和回合、任务、工作目录及授权。规划阻塞、签收和取消暂停都不会启动 AGY。进程句柄只在内存中存在。
- 按 [AGY 的流式输入协议](https://antigravity.google/docs/cli/headless/)使用 `--input-format stream-json --output-format stream-json`。每次写入一条 `user`，等待当前 `result`。活动、输出、错误和工具计数按轮重置。AGY 报告累计用量，当前进程首次记录原值，后续记录可核对的增量。进程重启后不推算前一进程的用量。
- SDK 审查期间 Worker 保持空闲，不设轮间计时器。只有图明确决定返工才继续。工作流核对 App 线程、回合与任务摘要，Worker 核对目录、权限、设置、会话和连续轮次。禁止请求重叠。每轮重新检查 Git、发现适用 Skill 并传入具体反馈。图的五轮限制不依赖 AGY 的累计计数。
- 正常收尾时关闭 AGY 标准输入，进入 `shutdown` 阶段，不设退出时限。AGY 正常退出、输出管道关闭且 Worker 正常退出后，才复查工作区并签发暂停凭据。等待期间仍占用本任务的并发名额和工作区写入权限，可以随时取消。
- 非零退出、丢失 IPC、提前退出或重复返回结果都会终止任务并保留修改。若 SDK 正在审查，立即中断审查。取消、异常或宿主断开时，由私有 Job Object 回收后代进程。任何路径都不会自动重发写入。
- 桌面明确续接时重新校验一次性凭据、会话、权限和已用轮次。首次派发用新进程的 `--conversation <sessionId>` 恢复原会话。此后自动返工仍复用该新进程。不同运行即使工作目录、回合或图 ID 相同也不共享进程。

## 4. 事件、停止与验收

`workflow.mjs` 通过 stderr 发送逐行 JSON，固定字段为 `workflowId, sequence, source, type, stage, round, timestamp, data`。每次进程启动从 1 编号，续接保留工作流 ID。每次调用的最终结果单独经 stdout 输出。

| 来源 | 实际数据 |
| --- | --- |
| `workflow` | 启动、基线、节点阶段、终态、文件数和未决项数。 |
| `codex-sdk` | 只读规划与审查，真实工具类型和去重调用数、命令状态、耗时和空闲时长、审查结论、发现数量及可用 token 计数。 |
| `gemini` | 本次操作与只读标记、轮次、活动统计、实际工具步骤数、用量及执行结果。检查摘要区分 Git 累计文件数和 Gemini 报告的检查数及失败数。 |

进度事件可传固定操作和错误类别、计划状态、筛选过的短标题与统计、退出码、重试对应的步骤编号和可识别的工作区源码文件名。仅从 `update_steps` 的结构化标题提取最多 64 字符的单行文本，排除路径、常见命令和敏感标记。事件不转发推理、工具输出、命令参数、完整计划对象、源码或原始对话。

原生终端按序去重，启动和终态各交付一次，仅首次启动可附带卡片编号。阶段变化、返工和工具活动只更新卡片。桌面端通过[原终端会话](../skills/codex-gemini-workflow/references/usage.md#原生终端启动与收取结果)接收摘要。一次读取结束不影响进程，Node REPL 无需长时间调用 MCP。完整结果和一次性凭据经本地管道交给 `run.finished`，不写入卡片或终端输出。

Node REPL 的连接断开后，原生进程仍持有工作流。在任务结束前，同一 App 线程可凭原管道编号重新连接，不得重复传入任务。原生进程退出时若接收端缺失，摘要标记 `localResultLost`。此时保留现场，不自动重发或签收。

`scripts/progress.mjs` 根据已接收的事件生成卡片摘要，按桌面线程与工作流编号的组合摘要隔离。用户临时目录中的快照保留当前步骤与统计、最近 12 条活动、12 条脱敏工具记录和 8 条异常详情。24 小时未更新即过期，后续启动清理。合法续接沿用原编号，终态以进程退出后的桌面结果为准。调用统计、工具日志和单次工具异常仅供本地排查。

`progress/server.mjs` 只读指定卡片，无法派发、续接或取消任务。`show_progress` 省略 `outputSchema` 和 `structuredContent`，返回简短确认，在 `_meta.progressId` 中传递编号。卡片也可从工具输入取得同一编号。桌面程序可能把缺省字段序列化为 `null`，卡片在 SDK 校验前清理空值。首次加载和后续刷新都只调用应用可见的 `get_progress`。卡片展示任务步骤、最近四条活动、文件数和检查结果，受阻时提示影响及后续处理。展示失败不影响执行和签收。

脚本每 200 毫秒及各阶段间检查本回合的取消标记。持久会话另尝试只读查询 `thread_history_1.sqlite` 的 `interrupted` 状态，依赖本机表结构。显式取消或原生终端与工作流之间的父子 IPC 断开时向 SDK 传递 AbortSignal，Windows 私有 Job Object 回收本任务的进程树，包括审查期间空闲的 Worker 和 AGY。

| 情况 | 处理 |
| --- | --- |
| Worker 返回 `needs_review`，即使 `ok: true` | 暂停自动写入，返回错误、拒绝项和已改文件。桌面端核实后再决定是否带着修正指令续接。 |
| 缺失会话 ID、进程异常、`failed`、`incomplete`、SDK 输出不符合约定 | 报告失败阶段和已有证据。保留现场，不猜测会话、不自动重放。 |
| 最后一轮仍需返工、出现范围冲突或新决策 | 返回 `blocked`，附未解决事项和已用轮次。 |
| `model_at_capacity` 或额度受限 | 停止后续调用，保留原始原因，不自动切换模型。 |
| 用户中断或撤销授权 | 停止派发新步骤，取消当前 SDK 调用或终止本任务的 Worker，确认退出。保留已有修改，忽略迟到的成功结果。 |

最终结果包含 `mode`、原始 `action`、`workflowId`、`status`、`stage`、`reason`、`roundsUsed`、`sessionId`、`changedFiles`、`checks`、`evidence`、`unresolved` 和[本次运行统计](../skills/codex-gemini-workflow/references/usage.md#运行统计)。统计不写入续接凭据。不要把完整对话、源码或凭据写入额外日志。

协作验收由桌面端[提交复验证据](../skills/codex-gemini-workflow/references/usage.md#完成或取消暂停)。工作流核对暂停状态、写入标识、Git 指纹和证据格式。发现遗漏且还有轮次时，桌面端可提交[具体反馈](../skills/codex-gemini-workflow/references/usage.md#返回原会话返工)，后续改动须重新审查。

## 5. 状态、暂停和续接

- `StateSchema` 在进程内管理任务及原始基线、计划、反馈、Worker 结果、实际变更、审查、证据、用量及停止状态。使用 `UntrackedValue` 让自由文本仅在内存中存在。图的递归上限为每次调用 40 步，协作业务上限为跨进程累计 5 轮，两者独立。
- `followup`、`decision`、`needs_review` 和 `acceptance` 只调用 `interrupt` 并解释桌面答复。MemorySaver 在进程内维护检查点，仅在暂停或保留追问位置时向系统临时目录 `agent-toolbox-workflows-<用户目录摘要>` 写入一次性 JSON。文件含当前图检查点、中断、原回合及写入标识，业务状态仅含轮次、Gemini 会话 ID 和工作区摘要。无工作流数据库，不保存任务、源码、报告、凭据或完整历史。
- 桌面凭据包含 `mode`、`taskAction`、`workflowId`、`sessionId`、`roundsUsed` 和 `checkpoint`。规划阶段尚无 Gemini 会话，`sessionId` 为 `null`，已用轮次为 0。已有计划时，`plannedPaths` 参与摘要校验，不写入检查点。返工时按计划路径、实际差异和授权路径重新发现子目录 Skill。
- 新进程校验原任务、模式、权限、授权范围、App 线程、此前中断、最新写入、工作区、轮次和会话。校验通过后先原子删除检查点文件，再用原 `workflowId` 和 `Command({ resume })` 恢复，只有一个竞争进程能进入图。新决策追加到任务的 `decisions`。
- 额度不足、未知写入结果、越界、证据缺口和取消均不颁发返工凭据。临时文件丢失或进程异常退出时交回桌面核实，禁止自动重放。
- 每个 Git 工作区以真实根路径摘要区分，临时目录只为它保留最新写入的随机 UUID。可写任务从执行前复查到交回结果期间持有独占锁，签收和写后续接也要先获取同一把锁。竞争时返回 `workspace_busy`。派发写入前替换 UUID，任何后续写入尝试都会使此前写入的凭据失效，即使文件被改回原样。只读任务不更改标识。锁只协调本机共用该临时目录的工作流，外部修改仍按 Git 指纹检查。

进度事件独立于检查点，`sessionId` 仅关联 Gemini 会话。可用凭据和对应操作见[续接和验收](../skills/codex-gemini-workflow/references/usage.md#续接和验收)。

## 6. 验证范围

### 本地检索统计

SDK 和 Gemini Worker 在原有工具事件中解析读取与搜索，在本地生成按任务隔离的 HMAC 指纹。私有 IPC 只传递统计所需的指纹和分类，公开事件通过字段白名单过滤。文件版本取自元数据，目录版本复用工作区检查。采集过程不读取旧报告。每次有效运行独立发布一份统计文件，显式查询时才按 `workflowId` 合并。统计与进度卡片、模型上下文、续接凭据和验收决策相互独立。查询及口径见[检索统计](../skills/codex-gemini-workflow/references/usage.md#检索统计)。

### 卡片与模型上下文

Windows 上用 Codex App 自带的 `0.178.0-alpha.5` 程序启动隔离的 app-server，以本地固定响应模拟模型，检查实际发出的请求。直接调用和代码模式均只收到首次确认及宿主附加信息。每种模式通过应用接口读取进度 101 次，新增模型请求与工具消息均为零。显式开启下一轮后，请求仍只包含一次工具结果，没有刷新记录或快照。对同一份真实任务快照，直接调用的工具输出按 JSON 序列化后的 UTF-8 大小从 1,568 字节降至 130 字节。具体字节数会随内容和宿主包装变化。

卡片在内置浏览器中回放上述宿主数据，覆盖元数据传递、工具参数回退和空字段。自动测试还覆盖折叠、隐藏、手动与定时刷新，以及 12 小时模拟时间内 10,000 次活动的输出对比。上述验证未测量线上模型的计费 token，也未在已打开的聊天中替换运行中的 MCP 连接。

### 工作流回归

| 顺序 | 交付 | 通过条件 |
| --- | --- | --- |
| 1 | 建立 Skill 入口和两端调用，接入[安装器](../install.mjs)的 Codex 目标 | 在隔离目录验证链接、依赖恢复、卡片注册与资源读取。重复安装保留用户配置，其他目标不安装卡片。模拟调用能区分 App 线程和回合、图线程、SDK 线程和 Gemini 会话，旧的 Gemini 独立入口已移除。 |
| 2 | 完成一次规划、执行、审查和返回 | 用临时 Git 工程验证首轮通过。审查能发现 Gemini 报告遗漏的新文件和不通过的检查，已有用户修改保持原样。 |
| 3 | 加入同会话返工、停止分支和回合级取消 | 验证返工后通过、末轮通过、轮次耗尽、缺失 ID、拒绝、异常和额度受限。分别在规划、写入、两轮之间和审查时取消，确认没有后续调用，也不影响其他任务。 |
| 4 | 对接桌面验收，补齐用法与回归测试 | 覆盖单次签收、旧验收失效、桌面复核发现问题和重新验收。确认 SDK 子会话不会重复触发工作流。 |
| 5 | 使用隔离进程测试暂停与续接 | 覆盖技术决策、并发消费、工作区漂移、检查点隐私、异常退出后禁止重放、第五轮签收及取消。 |
| 6 | 统一入口与委托 | 分析、提交点评、全权实现和追问均为零 SDK 调用，拒绝跨模式或权限升级，委托无需签收。 |
| 7 | 原生终端和流式事件 | 验证单次派发、断线重连、来源、轮次、脱敏、取消、异常进程及管道清理。 |
| 8 | AGY 进程复用 | 用真实 Windows 子进程和模拟提供方核对连续五轮的 PID、暂停续接、同回合任务隔离、授权变更、慢速正常退出、异常退出、收尾期间取消和宿主断开。 |
| 9 | SDK 输入与审查 | 验证阶段字段白名单、无基线哈希、漏报路径和上轮证据。用购物车与计价模块的零数量反例检验首轮测试通过后仍可发现缺陷并返工。 |
| 10 | Git 环境与统计 | 用两个临时 Git 工程模拟所有权差异。验证只有目标根目录及其工作目录可用，原配置不变。检查工具事件去重、可用 token、异常退出、取消及跨进程续接计数。 |

**离线开销检查**　用相同目标构造 AGY 实际 stdin 的 `message.content`，分析、指定 HEAD 点评、点评追问三个样例从 2026、2341、2075 个字符降到 942、1230、991 个字符。另传的 JSON Schema 均为 452 个字符。这些数字不含 AGY 自身上下文，不能用于估算真实账单。回归测试检查样例长度和权限规则。

在临时 Git 工程中，成功的只读分析、点评或追问均采集 3 次指纹。基线或续接校验直接用于派发，执行后检查实际差异，交回前再核对是否出现迟到的修改。单轮协作还要在获得写锁后、SDK 审查后各核对一次，共 5 次。签收单独核对一次。每次指纹调用 `rev-parse`、`status` 并读取变更文件。

写入前按目标目录查找 `AGENTS.md`。没有规则文件时跳过技能目录扫描。同一次请求只读取一次共用的规则文本，仍按各子目录解析本地同名技能。下一轮重新发现规则，避免沿用过期内容。

**优先验证的集成风险**　现有 Worker 负责自身进程及其子进程。模拟提供方配合真实 SDK 和 Windows 子进程验证 AbortSignal、IPC、回合中断及子孙进程清理。真实桌面按钮和模型返回仍须单独验证。

**本地回归验证**　在工具箱根目录执行。新增测试默认用模拟 SDK、模拟 Worker 和系统临时目录中的 Git 工程，不消耗模型额度。

```cmd
node --test skills/codex-gemini-workflow/tests/workflow_test.mjs skills/codex-gemini-workflow/tests/events_test.mjs
node --test skills/codex-gemini-workflow/progress/test.mjs
node --test skills/codex-gemini-workflow/tests/retrieval_test.mjs
node --test tests/worker_shared_test.mjs tests/skill_gate_test.mjs skills/codex-gemini-workflow/tests/worker_test.mjs
node --test skills/codex-gemini-workflow/tests/desktop_test.mjs skills/codex-gemini-workflow/tests/interrupt_test.mjs skills/claude-consult/tests/interrupt_test.mjs
node --test tests/install_test.mjs tests/worker_install_test.mjs
git diff --check
```

后续性能对照沿用优惠券分摊的 143 项外部验收，另测跨模块任务。按相同任务和模型交替运行多个配对样本，分别比较总耗时、SDK 总 token、未缓存输入、工具调用和失败次数。规划 2～3 次工具调用、审查 4～6 次、SDK 总 token 降低 25% 是实验目标，不作为路由或验收条件。独立核对是否仍有重复计算指纹、调查无关工作流代码或反复触发 Git 所有权错误。

真实联调在获得相应授权后使用独立测试工程，至少走通一次“发现缺陷 → 原会话返工 → 重新审查 → 桌面验收”和一次中途取消。记录实际调用次数、测试结果、耗时和可获得的用量。模拟测试与真实联调分别报告。
