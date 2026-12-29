# agent-toolbox

个人 Agent 技能与服务器配套程序。仓库位于 `D:\code\agent-toolbox`，GitHub 仓库为 [so11y/agent-toolbox](https://github.com/so11y/agent-toolbox)。

## 目录归属

```text
shared/worker/                  两个本地 Worker 共用的协作规范、请求校验、执行与结果处理
skills/                         十三个技能的入口、说明和界面元数据
  claude-web/
    scripts/vnc.cjs             本地执行，随技能一起安装
  claude-consult/
    scripts/                    本地 SSH 调用、心跳发送、停止钩子和会话管理
    references/
    tests/                      本地停止测试和可选真实请求测试
  codex-worker/
    scripts/run-codex.mjs       本地无头调用 Codex CLI 的执行包装脚本（默认允许非递归技能，屏蔽递归委托与桌面噪音）
    references/
    tests/                      参数构建与 JSONL 解析测试
  codex-gemini-workflow/
    scripts/desktop.mjs         原生终端启动、取消和最终结果
    scripts/terminal.mjs        桌面回合交接和本地命名管道
    scripts/workflow.mjs        内部 JSON 入口、回合绑定和桌面续接
    scripts/events.mjs          工作流和 Gemini 事件、统计及唤醒规则
    scripts/retrieval-report.mjs  按需查询本地协作检索统计
    progress/                   本地 MCP 进度卡片，随 Windows Codex 目标安装
    scripts/graph.mjs           LangGraph.js 单次派发与续接路由
    scripts/nodes.mjs           基线、派发、结果与门禁核对
    scripts/workspace.mjs       Git 指纹、实际差异与授权范围检查
    scripts/gemini.mjs          项目技能发现与 Gemini 请求构造
    scripts/worker-client.mjs   单次派发、进程通信和回收
    worker/run-gemini.mjs       工作流内部的 Antigravity CLI（agy）入口
    worker/task-stream.mjs      协作请求的流式事件与退出确认
    references/
    tests/                      临时 Git 工程、模拟模型、Worker 和中断测试
  audit-refactor-project/
  code-analysis/
  concise-plan-docs/
  decision-lock/
  java-backend/
  test-engineering/
  tidy-code/
  ui-style-audit/
  web-frontend/
hooks/                          Antigravity 生命周期钩子脚本
  skill-gate.mjs                PreToolUse 硬门禁：直接编辑或无技能模式校验 AGENTS.md 与点名 SKILL.md，默认 Codex 委托校验 AGENTS.md
server/                         服务器独立安装的程序及其部署工具
  claude-consult/
    remote_review.mjs           服务器桥接入口
    run_control.mjs             服务器心跳超时、取消和进程组清理
    history.mjs                 服务器会话历史入口
    runtime.mjs                 项目锁、运行环境和文件读写
    snapshot.mjs                项目缓存和共享技能快照
  skills.json                   需要安装到 Claude 的技能名称
  install.mjs                   服务器安装器
  deploy.mjs                    本地执行的 SSH 部署入口
  tests/                        服务器隔离测试，完整验证需要 Linux
cloud-desktop/                  本地云桌面启动工具和连接模板
install.mjs                     本地技能目录链接安装器
tests/                          本地安装器的隔离测试
```

Gemini 工作流与 Codex Worker 运行时依赖仓库的 `shared/worker/`。请通过安装器引用仓库，单独复制技能子目录会缺少公共模块。两者共用[协作协议](shared/worker/protocol.md)。

`server/skills.json` 只选取技能名称。部署时从 `skills/` 读取源码，安装到服务器。

| 界面名称 | 技能源码 | 安装位置 |
| --- | --- | --- |
| Repository Audit | `skills/audit-refactor-project` | Codex、Cursor、Claude、Antigravity |
| Code Analysis | `skills/code-analysis` | Codex、Cursor、Claude、Antigravity |
| Concise Plan Documents | `skills/concise-plan-docs` | Codex、Cursor、Claude、Antigravity |
| Decision Lock | `skills/decision-lock` | Codex、Cursor、Claude、Antigravity |
| Java Backend | `skills/java-backend` | Codex、Cursor、Claude、Antigravity |
| Test Engineering | `skills/test-engineering` | Codex、Cursor、Claude、Antigravity |
| Tidy Code | `skills/tidy-code` | Codex、Cursor、Claude、Antigravity |
| UI Style Audit | `skills/ui-style-audit` | Codex、Cursor、Claude、Antigravity |
| Web Frontend | `skills/web-frontend` | Codex、Cursor、Claude、Antigravity |
| Claude Analysis, Codex Execution | `skills/claude-consult` | 本地 Codex |
| Claude Web | `skills/claude-web` | 本地 Codex |
| [Gemini](skills/codex-gemini-workflow/SKILL.md) | `skills/codex-gemini-workflow` | 本地 Windows Codex App |
| Codex Worker | `skills/codex-worker` | 本地 Antigravity |

Caveman、Find Skills、Codex 自带的 `.system` 技能和插件缓存不在本次范围内。

## 本地安装

从仓库根目录执行：

```powershell
node install.mjs codex cursor
```

安装器给完整技能目录建立链接：Windows 使用 Junction，其他系统使用目录符号链接。修改仓库文件后，工具通过链接读取同一份源码；通过链接编辑也会修改仓库。

Windows 上安装或升级 Worker 时，从本仓库根目录运行 `node install.mjs codex`（Gemini 工作流）或 `node install.mjs antigravity`（Codex Worker）。两者共用 `shared/worker/node_modules` 下的 Koffi 3.5.0。首次安装需要 npm 和对应架构的预编译包，安装器按锁文件执行 `npm ci` 并禁用安装脚本。依赖齐全时跳过安装。仅安装 Cursor、Claude 或使用非 Windows 系统时不会安装此依赖。

已有目录链接的用户拉取更新后也需安装一次依赖。重新运行安装器时，若已安装的 Koffi 包清单缺失、无法解析或版本不符，或运行所需文件缺失、为空，安装器会按锁文件重装。若只需强制重装依赖，可运行 `npm ci --prefix shared/worker --ignore-scripts --include=optional`。Worker 启动时不会自动下载依赖。全局环境和业务项目均无需安装 Koffi。

| 工具 | 安装入口 | 技能选择 |
| --- | --- | --- |
| Codex | `$CODEX_HOME/skills/`，未设置时为 `~/.codex/skills/` | 十二个技能（不含 `codex-worker`） |
| Cursor | `~/.cursor/skills/` | 表中的九个开发技能 |
| 本地 Claude | `~/.claude/skills/` | 九个开发技能。显式运行 `node install.mjs claude` 安装 |
| Antigravity | `~/.gemini/config/skills.json` | 九个开发技能 + `codex-worker`。直接引用仓库目录（避免 Windows Junction 被忽略），显式运行 `node install.mjs antigravity` 配置 |

省略参数时安装 Codex 和 Cursor。原有同名目录移到各工具真实配置目录中的 `skill-backups/<时间>/`，与技能入口位于同一磁盘并处于扫描目录之外；其他技能、`.system` 和插件保持原位。重复执行会保留正确的链接。移动仓库后重新运行安装器，更新链接目标。

`claude-consult` 的本机连接配置保存在 `~/.config/agent-toolbox/claude-consult.json`，独立于仓库与链接。首次安装会从旧 Codex 技能目录中的 `connection.json` 迁移配置，保留已有的新配置。新机器使用 `skills/claude-consult/connection.example.json` 填写该文件，设置 SSH 地址、用户、可执行文件和私钥路径；私钥单独保管。运行接口的 `configFile` 参数和服务器部署命令的可选参数可指定其他配置文件。

`claude-web` 使用随附的 `scripts/vnc.cjs` 操作现有 noVNC 桌面，需要 Node.js 22+ 和 Chrome/Edge/Chromium，无需额外 npm 包。

### Gemini 委托与协作

Windows 上需要 Node.js 22+ 和 npm。首次安装或拉取更新后，在仓库根目录运行 `node install.mjs codex`。安装器按锁文件校验并补齐工作流和[进度卡片](skills/codex-gemini-workflow/references/usage.md#进度卡片)的依赖，用随附的 Codex CLI 在当前用户的 `config.toml` 注册 `gemini_progress`。重复运行保留已有配置，包括已禁用或同名的自定义服务。

协作开发默认在系统临时目录保留 30 天匿名检索统计。需要查看 Gemini 规划和执行阶段的重复检索时，从仓库根目录运行 `node skills/codex-gemini-workflow/scripts/retrieval-report.mjs --last 10`。可用 `GEMINI_RETRIEVAL_STATS=0` 关闭采集。详见[检索统计](skills/codex-gemini-workflow/references/usage.md#检索统计)。

运行任务时使用已登录的 AGY，无需修改业务工程或配置 LangSmith。曾安装独立 Gemini Worker 或验收 Hook 时请看[升级说明](skills/codex-gemini-workflow/references/usage.md#从旧版升级)。

在 Codex App 中使用 `@gemini`。点评和分析默认只读。明确要求全权委托时，Gemini 在授权内独立完成任务。实现和修复由 Codex App 主导。简单或方案清晰时直接交付 Gemini。关键细节未定时，App 与 Gemini 先只读讨论，App 定稿后交给原会话执行。只有 `checks` 列出的测试才是门禁。实际跑过的测试都要汇报，完成后无需独立签收。随附的 Codex CLI 仅用于注册卡片，任务运行不调用 Codex SDK。

- [选择模式和查看进度](skills/codex-gemini-workflow/SKILL.md)
- [桌面调用、联合规划和续接](skills/codex-gemini-workflow/references/usage.md) · [运行统计](skills/codex-gemini-workflow/references/usage.md#运行统计)
- [流程图、会话交接和验证范围](docs/codex-gemini-workflow-plan.md)

### Windows Worker 代理

Codex Worker 和 Gemini 工作流共用环境变量 `AGENT_TOOLBOX_PROXY_MODE`。把它设在启动 Antigravity 或 Codex App 的环境中。每次启动模型 CLI 时应用一次，覆盖委托、联合规划、执行和续接。只调整子进程环境，系统设置和父进程保持原样。

| 取值 | 行为 |
| --- | --- |
| `auto`（默认） | 已有非空的 `HTTP_PROXY`、`HTTPS_PROXY` 或 `ALL_PROXY` 时直接继承，变量名忽略大小写。否则读取当前 Windows 用户的手动代理。 |
| `system` | 每次启动重新读取手动代理，适合代理端口经常变化的情况。确认已关闭时清除继承的三个代理变量，保留 `NO_PROXY`。读取失败或地址无效时保留原环境。 |
| `inherit` | 原样继承环境，跳过系统代理查询。 |

支持单一地址、按 HTTP 和 HTTPS 分开设置的地址及 SOCKS 代理。系统例外列表中的主机、IP、端口和 `*.example.com` 等域名后缀合并到 `NO_PROXY`。`<local>` 仅映射到 `localhost`、`127.0.0.1` 和 `::1`。复杂通配符、PAC 脚本和 WPAD 自动发现暂不支持。预览不会查询代理，Worker 会遮盖 CLI 输出中回显的已配置代理地址。

### Windows 停止联动

两个 Worker 共用 `shared/worker/job.mjs` 的 Windows 进程管理逻辑。每次受管调用由专用 Node 进程通过 Koffi 创建私有 Job Object，在启动 CLI 前绑定自身。正常退出、异常退出或被强制终止时，Windows 会回收这一组进程。已写入的文件会保留。绑定失败时不会启动 CLI。普通模块导入、`--protocol` 和 `dryRun` 不加载原生库。

- **AGY 调用 Codex** 时，直接在 AGY 的命令工具中启动 Worker。运行 `node install.mjs antigravity` 会将独立的 `Stop` 钩子合并到 `~/.gemini/config/hooks.json`，保留其他钩子。AGY 可以直接结束命令，也可以通过 `USER_CANCELED` 通知当前会话的 Worker。会话隔离和限制见 [Codex Worker 停止说明](skills/codex-worker/references/usage.md#stop-and-cancellation)。
- **Codex 调用 Gemini** 时须传入当前会话和回合 ID。Gemini Worker 与 Claude Consult 共用 `claude-consult/scripts/interrupt.mjs`。同一回合的已绑定 Worker 收到中断信号后会退出。配置要求、备用信号和限制见 [工作流停止说明](skills/codex-gemini-workflow/references/usage.md#停止与取消)。

配置 Codex 端的共用停止钩子时，请按以下步骤操作。

1. Windows PowerShell 宿主可从工具箱根目录运行 `node skills/claude-consult/scripts/interrupt.mjs --print-hooks`，取得适合本机的 [Hook 配置](skills/claude-consult/hooks.example.json)。命令使用当前 Node 和实际脚本的绝对路径，仅在 Hook 子进程中补齐 `.EXE`，保留原有扩展名和进程退出码。脚本只打印 JSON。
2. 经授权后，将 `Interrupt` 和 `SessionEnd` 两个命令组合并到 Codex 配置目录的 `hooks.json`，替换旧的同用途命令并保留其他钩子。Node 或仓库迁移后重新生成。每个事件超时 3 秒。
3. 在 Codex「设置 → Hooks」中重新核对信任和启用状态，新开会话验证实际触发。安装器不会替你登记或信任这两个 Hook。

停止会取消当前远端运行，保留会话供继续使用。接口和恢复流程见 [停止与恢复说明](skills/claude-consult/references/usage.md#stop-interruption-and-recovery)。

## 服务器安装

Claude Consult 的部署和运行使用 Node.js 22+，无需安装额外 npm 包。服务器需要 Linux 和已登录的 Claude CLI，请使用运行 Claude 的普通用户，并确保非交互式 SSH 会话也能找到 `node`。从旧版升级时，先结束正在运行的咨询和手动历史会话，再从本地仓库根目录重新部署。

```powershell
node server/deploy.mjs
```

部署入口读取上述本机连接配置，也可通过第一个参数指定其他配置文件，通过 SSH 把程序和选定技能交给 `server/install.mjs`。

| 仓库来源 | 服务器安装目标 |
| --- | --- |
| `server/claude-consult/*.mjs` | `~/.local/lib/project-consult/` |
| 连接配置中的代理地址 | `~/.local/lib/project-consult/history-config.json` |
| `skills/<server/skills.json 中的名称>/SKILL.md` | `~/.claude/skills/<名称>/SKILL.md` |
| 安装器生成的描述和 SHA-256 目录 | `~/.claude/skills/.project-consult.json` |
| 安装器生成的历史启动命令 | `~/.local/bin/claude-history` |

本地 `claude-consult` 每次只发送任务数据，调用已安装的 `remote_review.mjs`。`run_control.mjs` 在服务器监测心跳并清理本次运行的进程组。安装器保留服务器上其他无关技能、会话和项目缓存。

修改服务器程序或 `server/skills.json` 列出的共享技能后，重新执行部署命令。更新已有安装时，先结束正在运行的咨询；先部署服务器，再更新本地技能。安装器根据当前技能原始字节生成哈希目录，本仓库通过 `.gitattributes` 保持字节稳定。

## 验证

评估 Java Backend 的技能选择、版本兼容性、事务和数据访问行为时，参见[十四道评测题及评分标准](tests/java-backend.md)。

评估 Test Engineering 的用例设计、权限边界和结果判断时，参见[七道行为评测题及评分标准](tests/test-engineering.md)。

评估 UI Style Audit 的技能选择、渲染问题定位和跨环境验证时，参见[十四道评测题及评分标准](tests/ui-style-audit.md)。

评估 Web Frontend 的技能选择、PRD 风险识别、刷新生命周期与失败保旧态契约时，参见[十二道评测题及评分标准](tests/web-frontend.md)。

从仓库根目录运行：

```powershell
# 隔离的链接安装、配置迁移和重复安装测试
node --test tests/install_test.mjs

# Windows 上在临时副本中验证首次安装、依赖恢复、目录链接和 MCP 注册，会调用 npm
node --test tests/worker_install_test.mjs

# 用本地 stdio 核对卡片内容、任务隔离和脱敏
node --test skills/codex-gemini-workflow/progress/test.mjs

# 联合规划与直接执行，Windows 进程测试需先安装锁定依赖，不调用真实模型
node --test skills/codex-gemini-workflow/tests/workflow_test.mjs skills/codex-gemini-workflow/tests/events_test.mjs skills/codex-gemini-workflow/tests/desktop_test.mjs

# 两端 Worker 与技能门禁测试，Windows 上还会验证按回合停止及子进程回收
node --test tests/worker_shared_test.mjs tests/windows_proxy_test.mjs tests/skill_gate_test.mjs skills/codex-worker/tests/worker_test.mjs skills/codex-worker/tests/interrupt_test.mjs skills/codex-gemini-workflow/tests/worker_test.mjs skills/codex-gemini-workflow/tests/interrupt_test.mjs

# Windows 共享停止钩子，使用隔离环境，不连接 SSH
node --test skills/claude-consult/tests/interrupt_test.mjs

# 需要连接配置，使用隔离记录，通过 SSH 验证停止和恢复，不调用模型
node skills/claude-consult/tests/local_stop_test.mjs
```

服务器隔离测试可在本地运行，无需 SSH 或 Claude 账号。完整验证请在 Linux 普通用户下运行，包含历史启动器、进程组清理和项目锁释放。

```sh
node --test server/tests/install_test.mjs server/tests/snapshot_test.mjs server/tests/remote_stop_test.mjs
```

`skills/claude-consult/tests/live_stop_test.mjs` 接受相同的可选连接配置参数，会发起真实 Claude 请求，仅在需要验证时手动运行。脚本测试不等于已验证桌面停止按钮。

## 云桌面

`cloud-desktop/open-cloud-desktop.cmd` 调用同目录的 PowerShell 脚本。它使用本机 `~/.ssh/reverse_tunnel_ed25519` 建立 SSH 隧道，将本地 `127.0.0.1:16080` 转发到服务器的 `127.0.0.1:6080`。脚本保留 SSH 主机密钥检查，新机器需先核验服务器指纹。

仓库版启动链接已移除内嵌桌面密码。浏览器打开后手动输入自己的桌面密码；本机桌面文件夹中的原件未作改动。`接続情報.example.txt` 的密码字段只有占位值。更换服务器时需同步调整脚本和连接配置。

## 凭据与访问

本仓库不保存 SSH 私钥、桌面密码、Linux/sudo 密码、GitHub 令牌、应用登录凭据、会话数据或隧道日志。服务器地址、用户名和私钥文件路径本身不能用于完成 SSH 身份验证。

2026-11-04 只读检查时，服务器 SSH 仍同时提供 `publickey,password` 认证；VNC/noVNC 监听在服务器回环地址。因此，仅取得本仓库没有提供登录凭据，但“没有私钥就一定无法登录”并不成立：有效的 SSH 密码也能用于认证。本次未修改服务器认证设置。

GitHub 仓库已设为私有。原仓库当前目录已替换，Git 提交历史保留；私有化和删除当前文件不会撤回以前已经被下载的副本。
