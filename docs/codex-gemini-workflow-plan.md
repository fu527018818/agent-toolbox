# Codex 与 Gemini 工作流设计与验证

**状态**　已用 LangGraph.js 重构，见[桌面启动与验收](../skills/codex-gemini-workflow/references/usage.md)。本轮验证限于模拟模型、隔离安装和 Windows 进程测试，尚未进行真实模型联调。现有 Worker 的权限、会话和结果语义以[协作协议](../shared/worker/protocol.md)和 [工作流用法](../skills/codex-gemini-workflow/references/usage.md)为准。

## 1. 从桌面端发起一次任务

唯一用户入口是 `@gemini`。桌面主会话按任务意图选择模式，脚本用严格的 Zod 请求校验和 LangGraph 条件边路由。两条路径复用同一份图、执行与结果检查节点、工作区检查和进程管理。

```mermaid
flowchart TD
  U["@gemini · Codex App 主会话"] --> L["desktop.mjs · launch"]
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
  W -.->|stderr 结构化事件| Q["desktop · 事件队列和进度快照"]
  Q -->|waitForEvent| U
  O -->|finished| U
  L -.->|IPC cancel| W
```

| 组件 | 职责 |
| --- | --- |
| 桌面端 Codex | 识别意图、确认授权、转达进度与问题。仅在协作模式确定方案、独立复核并最终验收。 |
| LangGraph.js | 用同一张 StateGraph 管理状态、节点、条件分支、返工循环、暂停和显式恢复。 |
| 工作区检查 | 对比 HEAD、分支、索引和文件哈希，识别受保护路径及越界修改。 |
| Codex SDK | 仅用于协作。只读规划，独立检查各轮实际差异和测试证据，给出结构化判断。 |
| Gemini | 委托时自行调查和决策，授权写入时实现、自审、测试和自修。协作时按计划执行及返工。 |

仅 `desktop.mjs` 是公开启动接口。工作流检查启动标记和回合，Worker 检查调用角色、操作和读写权限，子会话禁止递归。不直接调用 AGY、运行或导入内部 Worker，也不另写入口。模块和环境变量只防误用，不能隔离同权限的本机代码。模型沿用原认证和计费方式。图不签收、不自动提交或推送，不启动常驻服务。

## 2. 文件与调用接口

工作流位于 [skills/codex-gemini-workflow](../skills/codex-gemini-workflow/)。运行环境为 Windows 和 Node.js 22+。在 Skill 真实目录固定 LangGraph.js 1.8.1、@langchain/core 1.5.5、Zod 4.6.7 和 Codex SDK 0.177.4。安装器校验锁文件版本、平台二进制及模块导入。参考官方 [Graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api)、[暂停与恢复](https://docs.langchain.com/oss/javascript/langgraph/interrupts)和[检查点接口](https://docs.langchain.com/oss/javascript/langgraph/checkpointers)。

| 文件 | 作用 |
| --- | --- |
| `SKILL.md`、`scripts/desktop.mjs` | 规定授权和验收边界，从桌面当前请求读取 App 标识并启动独立 CLI。 |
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

**桌面端 → 脚本**　`mode` 指定 `delegate` 或 `collaborate`。`action` 为 `analyze`、`review`、`execute` 或 `resume`。只读委托只需绝对工作目录和用户目标，还可指定点评对象。写入必需 `authorized: true`、原始基线和非空允许范围。协作还需已定决策、排除项、验收条件和验证命令。桌面端启动器从当前请求元数据取得真实的 `thread_id`、`turn_id`，通过参数传给脚本。脚本子进程不能假设自己能访问桌面端的 `nodeRepl` 对象。

**脚本 → Codex**　用 [`@openai/codex-sdk`](https://github.com/openai/codex/blob/main/sdk/typescript/README.md) 的 `codex.startThread({ workingDirectory: cwd, sandboxMode: "read-only" })` 创建会话。通过 [thread.runStreamed](https://github.com/openai/codex/blob/main/sdk/typescript/src/thread.ts) 传入 `outputSchema` 和 `signal`，消费真实活动，要求完整的 `turn.completed` 和最终结构化消息。仅无流式方法的适配器沿用 `run()`，流式异常不回退重发。每次审查都开新会话。禁止规划或审查会话继续委派。SDK 会话有独立上下文和用量。

规划和审查只接收目标、工作目录、既定决策、授权与排除路径、验收条件、检查命令、受保护文件的路径和原状态，以及派发前已通过的工作区检查。审查还接收轮次、Git 检出的累计变更、Gemini 报告的文件、自审和测试结果、上轮具体缺陷。完整 Git 基线和文件哈希留在工作流内。派发时的结论只覆盖当时的状态，审查后和暂停交接前仍需重新核对。

Windows 沙箱可能以不同用户执行 Git。基线或续接校验确认真实 Git 根目录后，只在 SDK 子进程和它的工具环境中追加该根目录的 [Git 命令作用域配置](https://git-scm.com/docs/git-config) `safe.directory`。不使用通配符，不更改用户或仓库配置，不扩大写入权限。已有配置项留在环境中，仅新增的键值经 [Codex 的 shell 环境设置](https://developers.openai.com/codex/config-reference/) 传给工具。宿主若限制变量继承，应按实际错误排查。

**脚本 → Gemini**　工作流从本技能的 `worker/` 目录解析 Worker 真实路径。单次委托使用 stdin/stdout JSON，协作使用本次进程树私有的 Node IPC。桌面端仍通过 stdin 提交任务、stdout 取得最终结果、stderr 接收进度。工作流生成请求时检查授权范围，Worker 收到请求时核对实际读写参数。Skill Gate 继续在工具执行时生效。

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

同目标、同权限的关联只读问题由桌面合并，脚本只校验字段。分析的 `effort` 可选 low、medium（默认）或 high。点评固定 high，只读追问沿用原设置。写入和返工不传强度或模型。只读提示词保留原始目标、授权边界、AGENTS.md、非递归 Skill、Git 只读命令和结构化结果要求。初次点评由适配器写入目标，追问时通过原任务保留目标。写入仍会发现项目 Skill、传入保护文件和检查要求。

每次启动只能派发一次委托。完成返回 `completed` 和可选追问凭据，提问返回 `blocked/decision_required`，需要核实的拒绝项返回 `needs_review`。这些结果在无副作用的 `followup` 节点保留续接位置，进程退出。收到用户回复时，用原任务、顶层 `action: "resume"` 和 `resume: { ...result.continuation, message: userReply }` 恢复。既不创建 SDK 线程，也不自动返工。委托计数表示明确发起的调用次数，五轮限制只约束协作。

### 协作开发

协作采用 Evaluator-Optimizer 模式。每个任务先做一次基线检查和规划。每轮包含一次 Gemini 写入请求和随后的独立审查。返工从第 3 步继续。

1. **记录起点。** 桌面端检查项目规则、Git 状态、暂存及未暂存差异和未跟踪文件。在当前任务中保留区分已有改动与本任务改动所需的最少基线，随任务传给脚本。若同一文件的修改无法可靠区分，先确认范围，保护原有工作。
2. **规划。** SDK 只读查看相关规则和目标代码，得到步骤、具体路径与关键风险后返回 `ready`。不重新论证已有决策，不预写实现或做大规模枚举。深入调查、业务代码、测试及修复由 Gemini 完成。遇到待决问题返回 `blocked`。涉及未授权的架构、公开 API、依赖或范围变动时，先交回桌面端决策。只有已明确授权且计划在范围内才进入写入。
3. **执行。** 首次使用 `mode: "execute"`。返工使用 `mode: "resume"`、原 `sessionId` 和 `readOnly: false`。保持 `keepSkills: true` 与 `rawPrompt: false`，开启 `progress: true`。要求 Gemini 汇报修改路径、自审发现、测试命令、退出码和阻塞项。
4. **审查。** 仅本轮收到完整结果，且会话、结构、错误项、拒绝项和工作区检查通过后才进入常规审查。SDK 直接查看工作区中本任务的累计变更，覆盖新文件、暂存和未暂存内容。逐项核对验收条件、范围、自审、测试命令和退出码，复验上轮问题，优先独立验证关键反例。证据不足、矛盾或涉及金额精度、数据一致性等高风险时再扩大验证或复跑全套。证据充分即结束，不设工具调用数上限。缺少必要证据时不得判定通过。SDK 不为复算基线调查工作流源码或阅读无关的受保护文件。
5. **分流。** 按下表决定下一步。最多执行 5 轮，首次写入计入上限。第 5 轮仍须审查，通过则交付，仍需返工则携带剩余问题返回桌面端。禁止自动重置计数。

| 审查结果 | 必须返回的内容 | 脚本动作 |
| --- | --- | --- |
| `pass` | 每条验收标准对应的文件、行为或检查证据 | 校验证据，完整后暂停并返回 `ready_for_acceptance`。 |
| `rework` | 文件位置、可复现问题、预期行为和复验方法 | 将具体反馈发回同一 Gemini 会话，随后重新审查。 |
| `blocked` | 需要决定的问题、理由和影响范围 | 停止写入，交回桌面端。 |

原会话返工使用 `resume: { ...result.continuation, feedback }`。反馈中的 `location`、`problem`、`expected` 和 `verify` 均为必填项。决策、签收和取消分别通过嵌套的 `resume.action` 指定 `decide`、`accept` 或 `cancel`。详见[桌面请求示例](../skills/codex-gemini-workflow/references/usage.md)。

### 单次运行内复用 AGY

- 首次写入前完成范围和 Git 检查，按需启动一个绑定 App 回合的 Worker，由它占用一个 Gemini 并发名额并启动 AGY。规划阻塞、签收和取消暂停都不会启动 AGY。进程句柄只在本次运行内存中存在，完全独立于 LangGraph 检查点。
- 按 [AGY 的流式输入协议](https://antigravity.google/docs/cli/headless/)使用 `--input-format stream-json --output-format stream-json`。每次写入一条 `user`，等待当前 `result`。活动、输出、错误和工具计数按轮重置。AGY 报告累计用量，当前进程首次记录原值，后续记录可核对的增量。进程重启后不推算前一进程的用量。
- SDK 审查期间 Worker 保持空闲，不设轮间计时器。只有图明确决定返工才继续。工作流核对 App 线程、回合与任务摘要，Worker 核对目录、权限、设置、会话和连续轮次。禁止请求重叠。每轮重新检查 Git、发现适用 Skill 并传入具体反馈。图的五轮限制不依赖 AGY 的累计计数。
- 正常收尾时结束 AGY 标准输入，核对 AGY 和 Worker 实际退出状态，再复查工作区并签发暂停凭据。若关闭超时、丢失 IPC、提前退出或重复返回结果，终止任务并保留修改。若 SDK 此时正在审查，立即中断审查。取消、异常或宿主断开时，由私有 Job Object 回收后代进程。任何路径都不会自动重发写入。
- 桌面明确续接时重新校验一次性凭据、会话、权限和已用轮次。首次派发用新进程的 `--conversation <sessionId>` 恢复原会话。此后自动返工仍复用该新进程。不同运行即使工作目录、回合或图 ID 相同也不共享进程。

## 4. 事件、停止与验收

`workflow.mjs` 通过 stderr 发送逐行 JSON，固定字段为 `workflowId, sequence, source, type, stage, round, timestamp, data`。每次进程启动从 1 编号，续接保留工作流 ID。每次调用的最终结果单独经 stdout 输出。

| 来源 | 实际数据 |
| --- | --- |
| `workflow` | 启动、基线、节点阶段、终态、文件数和未决项数。 |
| `codex-sdk` | 只读规划与审查，真实工具类型和去重调用数、命令状态、耗时和空闲时长、审查结论、发现数量及可用 token 计数。 |
| `gemini` | 本次操作与只读标记、轮次、活动统计、实际工具步骤数、用量及执行结果。检查摘要区分 Git 累计文件数和 Gemini 报告的检查数及失败数。 |

事件只传固定标签和筛选过的统计，不转发推理、工具正文、命令参数、源码或原始对话。桌面端用 Promise 等待重要阶段、检查、返工或终态，普通活动只更新快照。单个等待者、最多 64 条待消费事件，按序去重。终态在子进程关闭后交付一次。等待到期返回 `wait_timeout`，复用原对象继续等。退出异常、管道断开和取消均有清理路径。该机制不依赖外部服务，也无法保证唤醒已结束的 App 对话。


| 情况 | 处理 |
| --- | --- |
| Worker 返回 `needs_review`，即使 `ok: true` | 暂停自动写入，返回错误、拒绝项和已改文件。桌面端核实后再决定是否带着修正指令续接。 |
| 缺失会话 ID、进程异常、`failed`、`incomplete`、SDK 输出不符合约定 | 报告失败阶段和已有证据。保留现场，不猜测会话、不自动重放。 |
| 最后一轮仍需返工、出现范围冲突或新决策 | 返回 `blocked`，附未解决事项和已用轮次。 |
| `model_at_capacity` 或额度受限 | 停止后续调用，保留原始原因，不自动切换模型。 |
| 用户中断或撤销授权 | 停止派发新步骤，取消当前 SDK 调用或终止本任务的 Worker，确认退出。保留已有修改，忽略迟到的成功结果。 |

工作流通过 stderr 报告阶段、轮次和检查摘要，通过 stdout 返回一份最终 JSON，包含停止原因、已用轮次、Gemini 会话 ID、变更文件、验证证据和待解决问题。[运行统计](../skills/codex-gemini-workflow/references/usage.md#运行统计)只覆盖当前进程。`metrics.stages` 记录节点耗时和各模型阶段去重后的工具调用、失败次数。`usage` 分开保留 SDK 与 Gemini 的可用 token 计数。协作返工、AGY 启动和复用分别统计。跨进程续接保留原轮次，签收不会重复计算前次用量。不要把完整对话、源文件或凭据写入额外日志。

桌面端 Codex 收到 `ready_for_acceptance` 后，独立检查当前实际差异和关键验证结果。若发现遗漏且还有剩余轮次，桌面端把原任务、基线、已用轮次、原 `sessionId` 和具体反馈传回脚本，从执行步骤续接。后续改动须重新审查。只有桌面端可以确认验收。

协作只需一次显式签收。桌面端提交真实差异和复验结果，工作流核对暂停状态、写入标识、Git 指纹及证据格式，不代填或自动签收。委托无需独立验收。宿主不再用 Stop Hook 提醒补签，旧配置见[升级说明](../skills/codex-gemini-workflow/references/usage.md#从旧版升级)。

## 5. 状态、暂停和续接

- `StateSchema` 在进程内管理任务及原始基线、计划、反馈、Worker 结果、实际变更、审查、证据、用量及停止状态。使用 `UntrackedValue` 让自由文本仅在内存中存在。图的递归上限为每次调用 40 步，协作业务上限为跨进程累计 5 轮，两者独立。
- `followup`、`decision`、`needs_review` 和 `acceptance` 只调用 `interrupt` 并解释桌面答复。写入、审查和等待分别执行。正常返工不保存图历史。MemorySaver 维护进程内检查点。暂停或保留委托追问位置时只把当前 LangGraph 检查点、待处理的中断和关联标识写入用户临时目录。业务状态仅保存轮数、Gemini 会话 ID 和工作区摘要。没有工作流数据库、完整历史、源文件或凭据。
- 桌面端保留原任务、基线、每次返回的报告和最新凭据。带决策或具体反馈启动新进程时，检查原任务、模式、读写权限、授权范围、App 线程、此前中断、最新写入、工作区、轮数和会话。通过后先原子删除凭据文件，再用相同 workflowId 和 `Command({ resume })` 恢复。只有一个竞争进程能进入图。新决策追加到任务的 decisions，后续续接沿用累计决策。
- 第五轮通过仅允许桌面验收或取消。技术阻塞在写入前可补充决策重新规划，已有写入后还须附具体修正反馈。额度、未知写入结果、越界、证据缺口和取消均不颁发返工凭据。临时文件丢失或进程异常退出时交回桌面检查，禁止自动重放。取消信号同时交给图、SDK 和 Worker，等待在途操作清理，Windows 私有 Job Object 负责回收进程树。
- 每个 Git 工作区以真实根路径摘要区分，临时目录只为它保留最新写入的随机 UUID。可写任务从执行前复查到交回结果期间持有独占锁，签收和写后续接也要先获取同一把锁。竞争时返回 `workspace_busy`。派发写入前替换 UUID，任何后续写入尝试都会使此前写入的凭据失效，即使文件被改回原样。只读任务不更改标识。锁只协调本机共用该临时目录的工作流，外部修改仍按 Git 指纹检查。
- 协作时桌面端独立复验后明确提交 `resume.action: "accept"`、`diff` 和 `checks` 结束图。详细格式见[续接和验收](../skills/codex-gemini-workflow/references/usage.md#续接和验收)。

进度事件独立于检查点，不写入续接文件。`sessionId` 仅关联 Gemini 会话，不能单独作为续接凭证。

## 6. 验证范围

| 顺序 | 交付 | 通过条件 |
| --- | --- | --- |
| 1 | 建立 Skill 入口和两端调用，接入[安装器](../install.mjs)的 Codex 目标 | 在隔离目录验证链接、依赖和路径解析。模拟调用能区分 App 线程和回合、图线程、SDK 线程和 Gemini 会话，其他安装目标不变，旧的 Gemini 独立入口已移除。 |
| 2 | 完成一次规划、执行、审查和返回 | 用临时 Git 工程验证首轮通过。审查能发现 Gemini 报告遗漏的新文件和不通过的检查，已有用户修改保持原样。 |
| 3 | 加入同会话返工、停止分支和回合级取消 | 验证返工后通过、末轮通过、轮次耗尽、缺失 ID、拒绝、异常和额度受限。分别在规划、写入、两轮之间和审查时取消，确认没有后续调用，也不影响其他任务。 |
| 4 | 对接桌面验收，补齐用法与回归测试 | 覆盖单次签收、旧验收失效、桌面复核发现问题和重新验收。确认 SDK 子会话不会重复触发工作流。 |
| 5 | 使用隔离进程测试暂停与续接 | 覆盖技术决策、并发消费、工作区漂移、检查点隐私、异常退出后禁止重放、第五轮签收及取消。 |
| 6 | 统一入口与委托 | 分析、提交点评、全权实现和追问均为零 SDK 调用，拒绝跨模式或权限升级，委托无需签收。 |
| 7 | 流式事件和等待 | 验证来源、轮次、脱敏、队列边界、等待到期、取消、异常进程及管道清理。 |
| 8 | AGY 进程复用 | 用真实 Windows 子进程和模拟提供方核对连续五轮的 PID、暂停续接、同回合任务隔离、授权变更、异常退出、取消和宿主断开。 |
| 9 | SDK 输入与审查 | 验证阶段字段白名单、无基线哈希、漏报路径和上轮证据。用购物车与计价模块的零数量反例检验首轮测试通过后仍可发现缺陷并返工。 |
| 10 | Git 环境与统计 | 用两个临时 Git 工程模拟所有权差异。验证只有目标根目录及其工作目录可用，原配置不变。检查工具事件去重、可用 token、异常退出、取消及跨进程续接计数。 |

**离线开销检查**　用相同目标构造 AGY 实际 stdin 的 `message.content`，分析、指定 HEAD 点评、点评追问三个样例从 2026、2341、2075 个字符降到 942、1230、991 个字符。另传的 JSON Schema 均为 452 个字符。这些数字不含 AGY 自身上下文，不能用于估算真实账单。回归测试检查样例长度和权限规则。

在临时 Git 工程中，成功的只读分析、点评或追问均采集 3 次指纹。基线或续接校验直接用于派发，执行后检查实际差异，交回前再核对是否出现迟到的修改。单轮协作还要在获得写锁后、SDK 审查后各核对一次，共 5 次。签收单独核对一次。每次指纹调用 `rev-parse`、`status` 并读取变更文件。

写入前按目标目录查找 `AGENTS.md`。没有规则文件时跳过技能目录扫描。同一次请求只读取一次共用的规则文本，仍按各子目录解析本地同名技能。下一轮重新发现规则，避免沿用过期内容。

**优先验证的集成风险**　现有 Worker 负责自身进程及其子进程。模拟提供方配合真实 SDK 和 Windows 子进程验证 AbortSignal、IPC、回合中断及子孙进程清理。真实桌面按钮和模型返回仍须单独验证。

**本地回归验证**　在工具箱根目录执行。新增测试默认用模拟 SDK、模拟 Worker 和系统临时目录中的 Git 工程，不消耗模型额度。

```cmd
node --test skills/codex-gemini-workflow/tests/workflow_test.mjs skills/codex-gemini-workflow/tests/events_test.mjs
node --test tests/worker_shared_test.mjs tests/skill_gate_test.mjs skills/codex-gemini-workflow/tests/worker_test.mjs
node --test skills/codex-gemini-workflow/tests/desktop_test.mjs skills/codex-gemini-workflow/tests/interrupt_test.mjs skills/claude-consult/tests/interrupt_test.mjs
node --test tests/install_test.mjs tests/worker_install_test.mjs
git diff --check
```

后续性能对照沿用优惠券分摊的 143 项外部验收，另测跨模块任务。按相同任务和模型交替运行多个配对样本，分别比较总耗时、SDK 总 token、未缓存输入、工具调用和失败次数。规划 2～3 次工具调用、审查 4～6 次、SDK 总 token 降低 25% 是实验目标，不作为路由或验收条件。独立核对是否仍有重复计算指纹、调查无关工作流代码或反复触发 Git 所有权错误。

真实联调在获得相应授权后使用独立测试工程，至少走通一次“发现缺陷 → 原会话返工 → 重新审查 → 桌面验收”和一次中途取消。记录实际调用次数、测试结果、耗时和可获得的用量。模拟测试与真实联调分别报告。
