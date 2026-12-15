# Codex 与 Gemini 协作工作流实现计划

**状态**　已用 LangGraph.js 重构，见[桌面启动与验收](../skills/codex-gemini-workflow/references/usage.md)。本轮验证限于模拟模型、隔离安装和 Windows 进程测试，尚未进行真实模型联调。现有 Worker 的权限、会话和结果语义以[协作协议](../shared/worker/protocol.md)和 [工作流用法](../skills/codex-gemini-workflow/references/usage.md)为准。

## 1. 从桌面端发起一次任务

用户在 Codex App 里授权协作并给出任务。桌面端 Codex 通过 Skill 启动一个本地 Node.js 脚本。脚本用 LangGraph.js 的 Evaluator-Optimizer 模式调度现有模型封装。Gemini 实现和返工，Codex SDK 独立评估。正常返工在同一进程内连续运行。需要桌面端介入时返回一份 JSON 并退出。

```mermaid
flowchart TD
  S([START]) --> B[baseline 核对授权和 Git 基线]
  B --> P[plan 只读规划]
  P --> X[execute 实现或同会话返工]
  X --> I[inspect 核对 Worker 和实际差异]
  I --> R[review 新建只读线程审查]
  R -->|rework 且还有轮次| X
  R -->|pass| V[verify 校验覆盖范围、检查和证据]
  V -->|完整| A[acceptance 等待桌面验收]
  A -->|桌面发现遗漏且还有轮次| X
  A -->|桌面明确签收| E([END])
  P & I & R -->|有待决问题| D[decision 等待桌面决策]
  D -->|尚未写入| P
  D -->|已有写入且附具体反馈| X
  I -->|needs_review| N[等待桌面复核]
  N -->|带反馈继续| X
  B & P & X & I & R & V -->|冲突、失败、耗尽或取消| T([停止并保留现场])
```

| 角色 | 负责的决定与动作 |
| --- | --- |
| 桌面端 Codex | 理解用户需求，确定架构、写入边界和验收标准，解决争议并作最终验收。 |
| LangGraph.js | 管理图状态、节点调度、条件边、返工循环和人工暂停点。 |
| 工作区检查 | 对比 HEAD、索引和文件哈希，识别受保护路径及越界修改。 |
| Codex SDK | 只读分析项目，独立检查每轮代码和测试证据，给出结构化判断。 |
| Gemini | 在批准范围内完成代码和测试修改、自审、验证及返工。 |

桌面端只有一个 `@gemini` 协作入口。可选 Stop Hook 只检查验收状态。图不签收、不自动提交或推送，不启动常驻服务。模型仍通过原 SDK 和 AGY 的本机认证调用。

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
| `scripts/gemini.mjs` | 用子进程调用已有 CLI，处理输入、输出和退出状态。 |
| `tests/`、`package.json` 和锁文件 | 用模拟调用验证流程，固定 SDK 版本，使依赖独立于业务工程。 |

**桌面端 → 脚本**　只对已授权的协作实现任务启动。普通提问、只读分析和仅写计划的请求不触发实现。通过 stdin 传入绝对工作目录、用户目标、已定决策、允许修改的范围、排除项、验收条件和验证命令。桌面端启动器从当前请求元数据取得真实的 `thread_id`、`turn_id`，通过参数传给脚本。脚本子进程不能假设自己能访问桌面端的 `nodeRepl` 对象。

**脚本 → Codex**　用 [`@openai/codex-sdk`](https://github.com/openai/codex/blob/main/sdk/typescript/README.md) 的 `codex.startThread({ workingDirectory: cwd, sandboxMode: "read-only" })` 创建会话。调用 `thread.run(prompt, { outputSchema, signal })` 并解析 `finalResponse`。每次审查都开新会话，明确传入原始任务、验收标准、工作区基线、当轮结果和上轮未解决的问题。禁止规划或审查会话继续委派。SDK 会话有独立上下文和用量。

**脚本 → Gemini**　直接用 `spawn(process.execPath, [cli, "--codex-turn", threadId, turnId], { cwd, windowsHide: true, stdio: "pipe" })` 启动 [run-gemini.mjs](../skills/gemini-worker/scripts/run-gemini.mjs)。`cli` 从工具箱真实目录解析为绝对路径。每次请求单独启动进程，用 UTF-8 JSON 经 stdin/stdout 交互，stderr 转发进度。进程退出后同时检查退出码、`outcome`、错误和拒绝项。复用 Worker 的技能发现、Skill Gate、权限和进程回收机制。

| 标识 | 使用范围 |
| --- | --- |
| App `thread_id` | 绑定原桌面会话，跨线程续接会被拒绝。 |
| App `turn_id` | 绑定当前请求的取消与守卫。每次启动从当前请求元数据重新读取。 |
| LangGraph `workflowId` | 随机 UUID，作为图的 `configurable.thread_id`。一次任务跨进程保持相同。 |
| SDK 线程 ID | 区分规划和各轮审查。由 SDK 管理。 |
| Gemini `sessionId` | 续接当前任务的实现上下文。只使用实际返回的 ID，保持同一工作目录。 |

## 3. 规划、执行与审查

每个任务先做一次基线检查和规划。每轮包含一次 Gemini 写入请求和随后的独立审查。返工从第 3 步继续。

1. **记录起点。** 桌面端检查项目规则、Git 状态、暂存及未暂存差异和未跟踪文件。在当前任务中保留区分已有改动与本任务改动所需的最少基线，随任务传给脚本。若同一文件的修改无法可靠区分，先确认范围，保护原有工作。
2. **规划。** SDK 返回 `ready` 和可执行步骤，或 `blocked` 和待决问题。涉及未授权的架构、公开 API、依赖或范围变动时，先交回桌面端决策。只有已明确授权且计划在范围内才进入写入。
3. **执行。** 首次使用 `mode: "execute"`。返工使用 `mode: "resume"`、原 `sessionId` 和 `readOnly: false`。保持 `keepSkills: true` 与 `rawPrompt: false`，开启 `progress: true`。要求 Gemini 汇报修改路径、自审发现、测试命令、退出码和阻塞项。
4. **审查。** 仅 Worker 返回 `outcome: "completed"` 且进程正常退出时进入常规审查。SDK 直接查看工作区中本任务的累计变更，覆盖新文件、暂存和未暂存内容。逐项核对验收条件、越界修改、测试结果及上轮问题。缺少必要证据时不得判定通过。
5. **分流。** 按下表决定下一步。最多执行 5 轮，首次写入计入上限。第 5 轮仍须审查，通过则交付，仍需返工则携带剩余问题返回桌面端。禁止自动重置计数。

| 审查结果 | 必须返回的内容 | 脚本动作 |
| --- | --- | --- |
| `pass` | 每条验收标准对应的文件、行为或检查证据 | 校验证据，完整后暂停并返回 `ready_for_acceptance`。 |
| `rework` | 文件位置、可复现问题、预期行为和复验方法 | 将具体反馈发回同一 Gemini 会话，随后重新审查。 |
| `blocked` | 需要决定的问题、理由和影响范围 | 停止写入，交回桌面端。 |

以下示例展示脚本如何将审查意见交回 Gemini。实际调用时，`cwd` 和 `sessionId` 分别取自原任务和首次执行结果。脚本将已批准的范围、验收标准和本轮反馈放入 `prompt`。

```json
{
  "mode": "resume",
  "cwd": "D:/code/example",
  "sessionId": "<首次执行返回的会话 ID>",
  "readOnly": false,
  "progress": true,
  "prompt": "仅修改 src/parser.ts 及对应测试。按原要求保留空值和重复键。当前 parse('a=&a=2') 丢掉首个空值，请修复并补充回归用例，复跑解析器测试并报告退出码。"
}
```

## 4. 停止与验收

| 情况 | 处理 |
| --- | --- |
| Worker 返回 `needs_review`，即使 `ok: true` | 暂停自动写入，返回错误、拒绝项和已改文件。桌面端核实后再决定是否带着修正指令续接。 |
| 缺失会话 ID、进程异常、`failed`、`incomplete`、SDK 输出不符合约定 | 报告失败阶段和已有证据。保留现场，不猜测会话、不自动重放。 |
| 最后一轮仍需返工、出现范围冲突或新决策 | 返回 `blocked`，附未解决事项和已用轮次。 |
| `model_at_capacity` 或额度受限 | 停止后续调用，保留原始原因，不自动切换模型。 |
| 用户中断或撤销授权 | 停止派发新步骤，取消当前 SDK 调用或终止本任务的 Worker，确认退出。保留已有修改，忽略迟到的成功结果。 |

工作流通过 stderr 报告阶段、轮次和检查摘要，通过 stdout 返回一份最终 JSON，包含停止原因、已用轮次、Gemini 会话 ID、变更文件、验证证据和待解决问题。分开记录 SDK 与 Gemini 可获得的用量。不要把完整对话、源文件或凭据写入额外日志。

桌面端 Codex 收到 `ready_for_acceptance` 后，独立检查当前实际差异和关键验证结果。若发现遗漏且还有剩余轮次，桌面端把原任务、基线、已用轮次、原 `sessionId` 和具体反馈传回脚本，从执行步骤续接。后续改动须重新审查。只有桌面端可以确认验收。

[协作守卫](../skills/codex-gemini-workflow/references/usage.md#验收守卫)提供 `accept.mjs` 和一次结束纠偏。启用后，由桌面端对最新一轮写入提交实际差异和检查证据。后续写入使旧验收失效。脚本不得自动签收、代填证据或把阻塞记为通过。未启用守卫时也保留桌面端验收步骤。

## 5. 状态、暂停和续接

- `StateSchema` 在进程内管理任务及原始基线、计划、反馈、Worker 结果、实际变更、审查、证据、用量及停止状态。使用 `UntrackedValue` 让自由文本仅在内存中存在。图的递归上限为每次调用 40 步，业务上限为跨进程累计 5 轮，两者独立。
- `decision`、`needs_review` 和 `acceptance` 只调用 `interrupt` 并解释桌面答复。写入、审查和等待分别执行。正常返工不落盘。显式暂停时只把当前 LangGraph 检查点、待处理的中断和关联标识写入用户临时目录。业务状态仅保存轮数、Gemini 会话 ID 和工作区摘要。没有工作流数据库、完整历史、源文件或凭据。
- 桌面端保留原任务、基线、每次返回的报告和最新凭据。带决策或具体反馈启动新进程时，检查原任务及授权、App 线程、此前中断、守卫、工作区、轮数和会话。通过后先原子删除凭据文件，再用相同 workflowId 和 `Command({ resume })` 恢复。只有一个竞争进程能进入图。新决策追加到任务的 decisions，后续续接沿用累计决策。
- 第五轮通过仅允许桌面验收或取消。技术阻塞在写入前可补充决策重新规划，已有写入后还须附具体修正反馈。额度、未知写入结果、越界、证据缺口和取消均不颁发返工凭据。临时文件丢失或进程异常退出时交回桌面检查，禁止自动重放。取消信号同时交给图、SDK 和 Worker，等待在途操作清理，Windows 私有 Job Object 负责回收进程树。
- 桌面端独立复验后可明确提交 `action: "accept"` 结束图。守卫启用时先通过 `accept.mjs` 登记，图只核对最新写入及证据摘要。未启用时仍须提供桌面取得的实际差异和验证说明。详细格式见[续接和验收](../skills/codex-gemini-workflow/references/usage.md#续接和验收)。

## 6. 验证范围

| 顺序 | 交付 | 通过条件 |
| --- | --- | --- |
| 1 | 建立 Skill 入口和两端调用，接入[安装器](../install.mjs)的 Codex 目标 | 在隔离目录验证链接、依赖和路径解析。模拟调用能区分 App 线程和回合、图线程、SDK 线程和 Gemini 会话，其他安装目标不变，旧的 Gemini 独立入口已移除。 |
| 2 | 完成一次规划、执行、审查和返回 | 用临时 Git 工程验证首轮通过。审查能发现 Gemini 报告遗漏的新文件和不通过的检查，已有用户修改保持原样。 |
| 3 | 加入同会话返工、停止分支和回合级取消 | 验证返工后通过、末轮通过、轮次耗尽、缺失 ID、拒绝、异常和额度受限。分别在规划、写入、两轮之间和审查时取消，确认没有后续调用，也不影响其他任务。 |
| 4 | 对接桌面验收，补齐用法与回归测试 | 覆盖守卫开关、旧验收失效、桌面复核发现问题和重新验收。确认 SDK 子会话不会重复触发工作流。 |
| 5 | 使用隔离进程测试暂停与续接 | 覆盖技术决策、并发消费、工作区漂移、检查点隐私、异常退出后禁止重放、第五轮签收及取消。 |

**优先验证的集成风险**　现有 Worker 负责自身进程及其子进程。模拟提供方配合真实 SDK 和 Windows 子进程验证 AbortSignal、IPC、回合中断及子孙进程清理。真实桌面按钮和模型返回仍须单独验证。

**本地回归验证**　在工具箱根目录执行。新增测试默认用模拟 SDK、模拟 Worker 和系统临时目录中的 Git 工程，不消耗模型额度。

```cmd
node --test skills/codex-gemini-workflow/tests/workflow_test.mjs
node --test tests/worker_shared_test.mjs tests/skill_gate_test.mjs skills/gemini-worker/tests/worker_test.mjs
node --test skills/gemini-worker/tests/guard_test.mjs skills/gemini-worker/tests/interrupt_test.mjs
node --test tests/install_test.mjs tests/worker_install_test.mjs
git diff --check
```

真实联调在获得相应授权后使用独立测试工程，至少走通一次“发现缺陷 → 原会话返工 → 重新审查 → 桌面验收”和一次中途取消。记录实际调用次数、测试结果、耗时和可获得的用量。模拟测试与真实联调分别报告。
