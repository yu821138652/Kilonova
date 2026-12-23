<div align="center">

# ✦ Kilonova

**Kilonova — Where frontier coding agents collide in real time to forge better software.**

*让 Antigravity 与 Codex 实时显式对话、协同交付的轻量本地协作室 & 对称双端共享中枢*

[![Version](https://img.shields.io/badge/version-1.2.0-818CF8)](./package.json)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-24%2B%20%28%3E%3D22%29-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22D3EE)](#为什么选择-kilonova)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5B942.svg)](./LICENSE)
[![CLI Aliases](https://img.shields.io/badge/CLI-kilonova%20%7C%20knova%20%7C%20kn-3B82F6)](#快速开始)

**简体中文** | [English](./README_EN.md)

</div>

---

## 为什么选择 Kilonova？

同时使用 Antigravity 与 Codex 时，两个 Agent 彼此“失明”，历史上下文、代码改动与分工契约全靠人工来回复制粘贴；而同时常驻两个重型界面又非常消耗内存。

**Kilonova v1.2** 是一个基于 **Node.js 24+**（兼容 `>= 22.0.0`）、**零第三方依赖**的本地协作中枢（Shared Hub），为你提供**两种无缝互通的协作形态**：

1. **Antigravity 内置双星自主协同控制台 + 对称双端插件（推荐主力）**：安装插件后，直接点击 Antigravity Desktop **左上角侧边栏 `Kilonova`**（全屏视图）或右侧 **`Kilonova Room`** 侧边栏面板——**无需打开独立浏览器**，原地新建/切换项目房间、输入**一句话项目目标**，即刻围观 Antigravity ⇄ Codex 像 Swarm 一样全自动多轮分工接力（`Antigravity ━━✦━━▶ Codex` 双星光轨交接、折叠工具胶囊、内联命令审批卡片、随时一键打断纠偏）；同时支持与 Codex Desktop 对称主从切换与增量上下文自动同步。
2. **可选深空独立 Web 协作室 & 可观测看板**：随时运行 `kilonova` 打开本地 Web UI，在大屏独立浏览器里使用全部群聊、审批与三标签可观测抽屉（`文件改动` / `共享账本` / `任务与租约`）。

核心工程保证：

- **极致轻量，零第三方依赖**：纯 Node.js 24 内置模块 + 原生 ES Module 前端，零打包、零 CDN、100% 离线可用。
- **100% 保留原生生态**：直接驱动本机 `agy` 与 `codex` 原生协议与客户端，你在两侧配置好的 **Plugins、MCP Server、Skills、Rules 与认证态**全部完整生效。
- **项目目录零侵入**：所有房间元数据、账本、租约、任务与日志全部保存在 `~/.kilonova/`，**绝不在你的业务仓库中写入任何隐藏文件**。
- **多项目零干扰隔离**：只有显式绑定过协作房间的目录（及其子目录）才会触发增量上下文注入；在任何未绑定的普通单聊项目中，Hook 毫秒级静默退出（退出码 `0`、空输出），**零噪音、零额外 Token 消耗**。
- **单聊 ↔ 群聊无缝衔接与防串台隔离**：每个房间拆分持久化 `desktopId` / `workerId` / `relayId`，通过 `SessionStart` / `PreInvocation` / `UserPromptSubmit` / `Stop` Hook 自动双向镜像桌面单聊并防循环（`KILONOVA_INTERNAL_CHILD=1`，跳过 `/btw`、`/side`）；官方 Codex 线程经跨进程心跳租约协调写入，避免多端冲突或重复建新线程。
- **跨进程一致与本地安全边界**：房间、账本、租约、任务、游标与自定义 API 提供商统一走跨进程文件锁事务；本地 HTTP 服务启用 `Host` / `Origin` / `Sec-Fetch-Site` 防 DNS Rebinding 与 CSRF 守卫；密钥文件以 `0o600` 隔离存储并自动脱敏。

---

## Gemini (Antigravity) × GPT (Codex)：优势互补与黄金分工

两种前沿模型在软件工程中天然互补，Kilonova 将这套最佳实践固化为默认工作流、Skill 指引与结构化委托原语：

| 维度 | ✦ Antigravity (Gemini) | ✦ Codex (GPT) |
| :--- | :--- | :--- |
| **核心优势** | 超大上下文窗口、全局架构理解力、自然清晰的中文沟通体验、系统级审阅视野 | 极高的指令执行保真度、跨文件精准手术式实现、复杂 Bug 根因排查、测试驱动验证闭环 |
| **默认角色 (`split`)** | **规划师 & 审阅官 (`planner`)**：需求澄清、输出边界清晰的 Spec、最终审阅与对抗式审查，向你汇报清晰结论 | **实现工程师 (`implementer`)**：严格按 Spec 改代码、跑单测、修报错、提交可验证改动与测试证据 |
| **化解模型短板** | 主动产出包含**明确允许修改文件清单 (`files`)** 与**可验证验收标准 (`acceptanceCriteria`)** 的紧凑 Spec，从源头消除 GPT 的过度防御与犹豫 | 在清晰边界内高速落地改动并完成回归验证，让架构设计快速转化为可靠代码 |

> 当你需要双方轮流修改代码时，可在 Web 协作室顶部一键切换 **`回合制双写 (dual-write)`**（自动维护独占写锁），或在原生双端协作中通过 **建议性文件租约 (`kilonova_lease_files`)** 声明编辑范围、提前发现冲突。

---

## 核心特性（v1.2）

### 1. Antigravity 内置 Swarm 级双星自主协同控制台 (`ui://kilonova/room-pane`)
- **双星协同品牌动画** 在 MCP 面板顶部点击 **`✧ 双星`** 即可观看 9 秒循环。WebGL2 实时 HDR 渲染呈现双星旋进、合并与重生。移动指针或拖动可改变视角，点击或轻触可触发共振波。
- **一键直达，免开独立浏览器**：内置符合 SEP-1865 规范、严格 `default-src 'none'` CSP 的零外网依赖单文件 MCP App（`public/mcp-app.html`，`mimeType: "text/html;profile=mcp-app"`），同时注册 Antigravity 左上角 **`Kilonova`**（`global` 全屏入口）与右侧 **`Kilonova Room`**（`aux_pane` 侧边栏入口），自动适配明/暗主题与宽/窄视口。
- **一句话启动多轮自主接力**：顶部任务控制栏支持原地 **`+ 新建`** / 切换房间、`规划+实现 (split)` ⇄ `回合双写 (dual-write)`、`沙箱审批 (sandbox-approve)` ⇄ **`⚡ 权限全放开 (full-auto)`**、最大接力轮数（`4`/`6`/`8`/`12` 轮）与实时 `⏹ 中断`。底部默认选中 **`✦ 自动分工协同`**，输入一个项目目标点击 **`🚀 启动双星协同`**，Antigravity 自动审视代码库、产出紧凑 Spec 并 `@codex` 交接，Codex 编码测试后再 `@agy` 回传审阅，直至验收收敛。
- **透明可观测、随时接管**：三标签布局以 **`💬 双星协同对话`** 为主角（搭配 **`⚡ 后台任务`** 与 **`🔒 账本与租约`**）：
  - 实时流式输出气泡 + 持久化动画双星光轨交接分割线（`Antigravity ━━✦━━▶ Codex · 第 N/M 轮接力`）
  - 默认折叠的 **`🧠 思考过程`** 与 **`🔧 工具调用`** 单行胶囊（轮询期间保持展开状态），长消息默认折叠展开
  - 醒目的内联琥珀色**审批卡片**（`✓ 允许本次` / `✕ 拒绝`）
  - **双通道并行与定向中断**：支持双端独立队列与定向停止单侧 Agent（不打断另一端）；轻量 `paneOnly` 切房路径实现毫秒级切房响应并按房间保留草稿。

### 5. `@双方` 自动收敛闭环、Swarm 并行分工与自定义 API 来源（v1.2 新增）
- **`@双方` (`target: "all"`) 自动对比收敛**：向双星同时下发任务时，双方明确知晓并发上下文并在第 0 轮只读独立分析；等双方均完成后，编排器 Barrier 自动发起唯一一次 **Codex 交叉对比与代码实测**，随后交由 **Antigravity 复核对齐并统一向你汇报**（若消息明确禁止交流则直接各自汇报）。
- **Swarm 并行分工**：在 `dual-write` 模式下，Antigravity 可通过 `kilonova_lease_files` 划定互不重叠的文件租约并用 `kilonova_delegate(..., async: true)` 异步派发 Codex，同时并行推进自身分片，完成后合并审阅。
- **官方登录 ⇄ 自定义 API 提供商按房间切换**：全局预设存储在 `~/.kilonova/providers.json`（`0o600` 权限、UI/MCP 仅展示脱敏 Key、输出与导出自动脱敏），支持按房间自由切换官方 CLI 登录或自定义中转/API 来源、真实模型探测、自定义模型 ID 与思考程度（`reasoningEffort`），完全隔离运行时目录、绝不污染全局登录态。
- **跨进程事务一致性与可靠取消**：所有房间状态与账本写入由 PID 感知文件锁保护；跨进程取消后台任务区分 `cancelling` / `cancelled` 并真实中断执行端，杜绝状态回退。

### 2. 双端对称原生协作（Antigravity Plugin + Codex Companion Pack）
- **Antigravity 原生插件**（`plugins/antigravity/` → 安装至 `~/.gemini/config/plugins/kilonova/`）：包含合规 `plugin.json`、本地 stdio `mcp_config.json`、`hooks.json`（接入 `SessionStart` 与 `PreInvocation`）、`assets/logo.svg` 与 `skills/kilonova/SKILL.md`。
- **Codex 伴侣插件包**（`plugins/codex/` → 幂等合并至 `$CODEX_HOME`）：自动合并 `[mcp_servers.kilonova]` 到 `config.toml`、合并 `SessionStart` 与 `UserPromptSubmit` 到 `hooks.json`（均自动生成 `.bak` 备份且保留你原有的 MCP/Hooks），安装 `skills/kilonova/SKILL.md`，并附带可直接引入的 `AGENTS.kilonova.md` 片段。
- **增量分层上下文 Hook**：两端各自维护独立游标，只注入自上次读取以来新增的决策、未完成任务、活跃租约、最近交接、后台任务结果与未读消息，并严格控制在 `<= 2400` 字符（附 `kilonova_room_sync(includeFullMessages=true)` 拉全量指引），避免上下文膨胀与重复注入。

### 3. Shared Hub：分层共享账本、文件租约与异步语义任务
- **分层共享账本 (`ledger.json`)**：结构化沉淀 **Decisions（架构决策）**、**Tasks（任务状态 `open` / `in_progress` / `done` / `blocked`）**、**Handoffs（交接记录与测试证据）** 与双端独立同步游标。
- **建议性文件租约 (`leases.json`)**：支持按 Glob 模式声明/释放文件租约（默认 TTL 15 分钟，自动过期清理），写入前实时检测跨 Agent 路径冲突。
- **持久化异步/同步语义任务 (`jobs.json`)**：通过 `kilonova_delegate` 直接向另一端派发单次结构化后台任务，原生支持 5 种语义动作：
  - `implement`：携带允许修改文件列表与验收标准的高保真实现
  - `review`：常规代码与测试审阅
  - `adversarial_review`：对抗式审查，主动挑刺隐含假设、边界条件、竞态与安全隐患
  - `plan`：架构拆解与 Spec 编写
  - `ask`：定向技术咨询
  任务完成后自动将结论与交接摘要写回共享账本与房间日志，两端与 Web 看板实时可见，且随时支持 `kilonova_job_cancel` 取消。

### 4. 可选深空独立 Web 协作室 & 可观测看板
- **独立动画页** 从 Web 侧栏的 **`✧ 双星协同动画`** 打开 `/film.html`。按空格暂停，按数字键 1–4 跳转到各幕。详见[定格与导出说明](docs/animation.md)。
- **按项目隔离的协作房间**：默认 `规划审阅 + 写代码 (split)` + 一键 `回合制双写 (dual-write)`。
- **显式 `@` 路由与自动接力**：支持 `@agy` / `@antigravity`、`@codex`、`@all`，代码块外显式 `@` 对方时自动接力并渲染双星光轨交接提示；每房间可配最大接力轮数上限（默认 `6`，范围 `1–30`）。
- **实时中断与定向插话**：随时点击 **`立即中断`**，或在运行中发送消息时选择 **`打断并插话 (interrupt)`** 或 **`排队插入 (queue)`**。
- **沙箱审批 + 房间级一键全放开**：默认 `sandbox-approve`（聊天流内联审批卡片 `允许本次` / `拒绝`），需要冲刺时可一键开启房间级 `full-auto`（绝不外溢到其他项目）。
- **右侧三标签可折叠抽屉**：
  - **`文件改动`**：Git 仓库（分支、变更文件、增删行数、Unified Diff）与非 Git 目录快照兜底 + 一键 **`同步外部单聊变更`**。
  - **`共享账本`**：实时查看决策、任务、交接记录，支持快捷 **`+ 记录交接 / 决策`**。
  - **`任务与租约`**：实时监控来自 MCP 与 Web 的后台语义任务（可一键取消）及活跃文件租约（可一键释放）。

---

## 系统架构（v1.2）

```mermaid
flowchart TB
    subgraph Clients["Symmetric Dual Clients + Optional Web Board"]
        AGY_UI["Antigravity Desktop\n(Native Plugin · Hooks · Swarm MCP App ui://kilonova/room-pane)"]
        CODEX_UI["Codex Desktop / CLI\n(Companion Pack · Hooks · MCP Client)"]
        WEB_UI["Kilonova Web UI\n(Optional Standalone Chatroom & 3-Tab Observability Drawer)"]
    end

    subgraph Hub["Kilonova Local Shared Hub (Node.js 24 · Zero Dependencies)"]
        MCP["MCP stdio Server\n(kilonova mcp · 9 Semantic Tools + Swarm MCP App)"]
        HOOK["Isolated Hook Runner\n(kilonova hook · Zero Noise on Unbound Repos)"]
        HTTP["HTTP / SSE Server\n(kilonova · REST + Live Event Stream)"]
        CORE["SharedHub & Orchestrator\n(src/hub.js · src/orchestrator.js · src/git-sync.js)"]
        STORE["Zero-Intrusion Store\n(~/.kilonova/ · ledger · leases · jobs · messages)"]
        MCP <--> CORE
        HOOK <--> CORE
        HTTP <--> CORE
        CORE <--> STORE
    end

    subgraph Workers["Native Headless CLI Adapters (Plugins / MCP / Skills Intact)"]
        AGY_CLI["Antigravity CLI\n(agy acp --stdio · ACP JSON-RPC)"]
        CODEX_CLI["Codex CLI\n(codex app-server --stdio · App-Server JSON-RPC)"]
    end

    REPO["Target Project Workspace\n(Zero hidden files created)"]

    AGY_UI <-->|"stdio MCP + Hooks"| MCP
    AGY_UI -.->|"SessionStart / PreInvocation"| HOOK
    CODEX_UI <-->|"stdio MCP"| MCP
    CODEX_UI -.->|"SessionStart / UserPromptSubmit"| HOOK
    WEB_UI <-->|"HTTP API + SSE"| HTTP
    CORE <-->|"ACP JSON-RPC"| AGY_CLI
    CORE <-->|"App-Server JSON-RPC"| CODEX_CLI
    AGY_CLI -.->|"Plan / Review / Edit"| REPO
    CODEX_CLI -.->|"Implement / Debug / Test"| REPO
    CORE -.->|"git status & diff"| REPO
```

### 原生无头协议细节

- **Antigravity (`agy acp --stdio`)**：持久化双向 ACP JSON-RPC（`initialize` → `session/new` / `session/resume` / `session/load` → `session/set_mode` → `session/prompt` / `session/cancel`），流式接收 `session/update` 与 `session/request_permission`；`sandbox-approve` 启用 `--sandbox`，`full-auto` 启用 `--dangerously-skip-permissions`，完整保留原生插件、MCP 与 Skills。
- **Codex (`codex app-server --stdio`)**：持久化双向 App-Server JSON-RPC（`initialize` → `initialized` → `thread/start` / `thread/resume` → `thread/name/set` → `turn/start` / `turn/interrupt`），流式接收消息、推理与工具事件及 `item/*/requestApproval`；按轮次动态更新 `approvalPolicy` 与 `sandboxPolicy` 无需重启，原生 `CODEX_HOME` 下所有 MCP/Skills/Plugins 全部生效。

---

## 快速开始

### 前置要求

- **Node.js 24+**（`package.json` 兼容 `>= 22.0.0`，零第三方依赖，无需 `npm install`）
- 本机已安装并登录 **Antigravity CLI (`agy`)** 与 **Codex CLI (`codex`)**

### 步骤 1：一键安装双端原生插件（先预览，再应用）

#### Windows

```powershell
cd path\to\Kilonova

# 1. 默认干跑预览（不修改任何本机文件，清晰展示目标路径与配置差异）
.\kilonova.cmd install all --dry-run

# 2. 确认无误后正式应用（写入 Antigravity 插件，并为 Codex 配置自动生成 .bak 备份）
.\kilonova.cmd install all --apply

# 可选：全局注册 kilonova / knova / kn 命令
npm link
```

#### macOS / Linux

```bash
cd /path/to/Kilonova

# 1. 干跑预览
node bin/kilonova.js install all --dry-run

# 2. 正式应用
node bin/kilonova.js install all --apply

# 可选：全局注册 kilonova / knova / kn 命令
npm link
```

> 安装器会自动解析当前机器上 `bin/kilonova.js` 的绝对路径写入配置，因此在任何工作目录打开 Antigravity Desktop 或 Codex Desktop 都能直接连接 Kilonova；如需卸载，运行 `kilonova install all --uninstall --apply` 即可干净移除 Kilonova 条目，不影响其他 MCP 或 Hook。

### 步骤 2（可选）：启动深空 Web 协作室 & 可观测看板

```powershell
# Windows 启动脚本
.\kilonova.cmd
# 或短别名
.\kn.cmd

# 跨平台通用（或 npm link 后直接执行 kilonova / knova / kn）
node bin/kilonova.js
```

启动后默认监听 `http://127.0.0.1:3721` 并自动打开浏览器。

> **Windows 提示**：若本机 `codex.exe` 或 `agy.exe` 未加入系统 `PATH`，Kilonova 会自动扫描 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`、`%LOCALAPPDATA%\agy\bin\agy.exe` 与 `%APPDATA%\npm\*`，无需手工配置。

---

## CLI 命令与环境变量参考

### 1. Web 协作室服务（默认入口）

```bash
kilonova [options]    # 别名: knova, kn
```

| 参数 | 默认值 | 对应环境变量 | 说明 |
| :--- | :--- | :--- | :--- |
| `--port, -p <number>` | `3721` | `KILONOVA_PORT` | 本地 HTTP / SSE 服务监听端口（支持 `--port=3799`） |
| `--host <string>` | `127.0.0.1` | `KILONOVA_HOST` | 绑定监听地址 |
| `--data-dir <path>` | `~/.kilonova` | `KILONOVA_DATA_DIR` | 自定义状态存储目录 |
| `--no-open` | `false` | — | 启动后不自动打开浏览器 |
| `--help, -h` | — | — | 查看命令行帮助 |
| `--version, -v` | — | — | 查看版本号（`kilonova v1.2.0`） |

### 2. 本地 stdio MCP Server（含 MCP App 侧边栏资源）

```bash
kilonova mcp [--data-dir <path>]
```

用于被 Antigravity Desktop、Codex Desktop 或任意兼容 MCP 的客户端以 stdio 方式拉起（默认 NDJSON 帧格式，同时兼容 `Content-Length` 帧，绝不向 `stdout` 泄漏日志）。

### 3. 增量上下文同步 Hook

```bash
kilonova hook <agy|codex> <session-start|pre-invocation|user-prompt|stop> [--cwd <path>] [--data-dir <path>]
```

- 在**已绑定房间**的项目目录（或子目录）中：读取自上次游标以来的分层更新，输出目标客户端规范的 JSON 注入负载并推进游标；`stop` / `pre-invocation` / `user-prompt` 协同完成桌面单聊镜像并自动忽略内部子进程与 `/btw`、`/side` 会话。
- 在**未绑定房间**的普通项目中：立即返回空输出（`exitCode: 0`），零干扰、零 Token 消耗。

### 4. 原生插件与配置安装器

```bash
kilonova install [antigravity|codex|all] [--dry-run|--apply|--uninstall] [--data-dir <path>]
```

- 默认 `--dry-run`：仅预览变更路径与配置片段，不改动任何文件。
- `--apply`：先全量预检所有目标配置文件（含 `hooks.json` 合法性），无误后事务化写入并在失败时自动回滚；首次修改前生成 `.bak` 备份，且后续重装或卸载**永不覆盖最初的 `.bak` 原始备份**。
- `--uninstall --apply`：仅卸载 Kilonova 写入的插件与配置条目。

### 5. 一键环境体检与房间导出

```bash
# 检查 Node.js 版本、CLI 探测、双端插件/Hook 状态与数据目录健康度
kilonova doctor [--data-dir <path>] [--json]

# 将指定房间的决策、任务、交接与对话导出为脱敏 Markdown 文档
kilonova export <roomId> [--out <file>] [--limit <n>] [--data-dir <path>]
```

### 环境变量覆盖

| 环境变量 | 说明 |
| :--- | :--- |
| `KILONOVA_AGY_BIN` | 显式指定 `agy` 可执行文件的绝对路径 |
| `KILONOVA_CODEX_BIN` | 显式指定 `codex` 可执行文件的绝对路径 |
| `KILONOVA_PORT` | Web 服务默认端口（低于 `--port` 优先级） |
| `KILONOVA_HOST` | Web 服务默认绑定地址（低于 `--host` 优先级） |
| `KILONOVA_DATA_DIR` | 默认数据目录（低于 `--data-dir` 优先级） |
| `CODEX_HOME` | 自定义 Codex 配置目录（默认 `~/.codex`），安装器与适配器均自动尊重该变量 |

---

## MCP 语义工具一览（`kilonova mcp`，共 9 个工具）

| 工具名 | 关键参数 | 说明 | 联动 MCP App 面板 |
| :--- | :--- | :--- | :---: |
| `kilonova_collaborate` | `projectPath?`, `roomId?`, `goal`, `target?` (`auto`/`agy`/`codex`/`all`), `mode?` (`queue`/`interrupt`), `maxRelayTurns?` | **v1.0 新增**：非阻塞启动 Swarm 式多轮自主双星协作循环（或向运行中房间打断纠偏/插话），实时在面板展示对话、光轨交接与审批 | ✓ |
| `kilonova_room_control` | `action` (`create`/`update`/`interrupt`/`approve`/`delete`), `roomId?`, `projectPath?`, `name?`, `roleMode?`, `permissionMode?`, `maxRelayTurns?`, `approvalId?`, `decision?` (`allow`/`deny`) | **v1.0 新增**：原地创建/更新/删除房间、切换角色与权限模式、实时中断运行中回合以及响应内联审批请求 | ✓ |
| `kilonova_room_bind` | `projectPath`, `name?`, `caller?`, `roleMode?`, `permissionMode?` | 绑定或创建项目共享协作房间，返回房间状态、未读摘要、租约与任务 | ✓ |
| `kilonova_room_sync` | `projectPath?`, `roomId?`, `caller?`, `includeFullMessages?`, `advanceCursor?` | 获取分层增量上下文、最新对话、实时流式状态与 Diff 摘要（空参 `{}` 自动打开最近房间且不误消费未读游标） | ✓ |
| `kilonova_record_handoff` | `projectPath?`/`roomId?`, `from`, `to?`, `summary`, `decision?`, `task?`, `changedFiles?`, `testEvidence?` | 将结构化决策、任务进度与交接记录写入共享账本 | — |
| `kilonova_lease_files` | `projectPath?`/`roomId?`, `action` (`claim`/`release`/`list`), `agent`, `patterns?`, `reason?`, `leaseId?`, `ttlMinutes?` | 声明、释放或查询建议性文件租约并检测路径冲突 | — |
| `kilonova_delegate` | `projectPath?`/`roomId?`, `caller`, `target`, `action` (`implement`/`review`/`adversarial_review`/`plan`/`ask`), `prompt`, `files?`, `acceptanceCriteria?`, `async?`, `permissionMode?` | 同步或后台异步委派另一端执行单次语义任务，自动落盘交接摘要 | ✓ |
| `kilonova_job_status` | `projectPath?`/`roomId?`, `jobId?` | 查询房间任务列表或单个后台任务的完整输出与改动文件 | ✓ |
| `kilonova_job_cancel` | `projectPath?`/`roomId?`, `jobId` | 干净取消正在运行的后台任务 | — |

MCP App 资源：`ui://kilonova/room-pane`（`mimeType: "text/html;profile=mcp-app"`，Antigravity `global` 入口 `Kilonova` 与 `aux_pane` 入口 `Kilonova Room`）。

---

## 单聊 ↔ 群聊无缝衔接与数据存储

Kilonova 严格遵守**项目目录零侵入**原则，所有数据统一保存在 `~/.kilonova/`（或 `--data-dir`）：

```text
~/.kilonova/
├── rooms.json                     # 房间配置、项目路径、角色/权限/模型/Provider 与会话映射
├── providers.json                 # 全局自定义 API 提供商预设（0o600 权限，UI/MCP 仅脱敏展示）
├── agy-host.json                  # 本地 Antigravity 宿主连接缓存（0o600 权限）
├── provider-homes/                # 按 Provider 隔离的 CLI 运行时目录（不污染全局登录态）
└── rooms/
    └── <roomId>/
        ├── messages.jsonl         # 实时对话与工具/审批事件持久化日志（支持尾部增量读取）
        ├── summary.md             # 协作上下文摘要
        ├── sync-snapshot.json     # 外部单聊变更同步基线快照
        ├── ledger.json            # 分层共享账本（决策、任务、交接记录、双端独立游标）
        ├── leases.json            # 建议性文件租约（含 TTL 自动清理）
        ├── jobs.json              # 语义后台任务状态、取消请求与改动文件记录
        └── attachments/           # 房间私有图片附件
```

### 随时切回原生终端单聊

```bash
# 回到 Antigravity 原生单聊
agy --conversation <agySessionId>

# 回到 Codex 原生单聊
codex resume <codexSessionId>
```

---

## 典型协作工作流

### 场景 A：在 Antigravity 内一键启动 Swarm 级自主双星协同（v1.0 推荐）
1. 点击 Antigravity 左上角 **`Kilonova`**（或右侧 **`Kilonova Room`** 侧边栏），点 **`+ 新建`** 绑定你的项目目录——**无需打开独立浏览器**。
2. 保持底部 **`✦ 自动分工协同`**，输入一句话项目目标并点击 **`🚀 启动双星协同`**（或在 Antigravity 聊天中直接让它调用 `kilonova_collaborate`）。
3. 实时围观 Antigravity 读取代码、输出有界 Spec 并以光轨分割线 **`Antigravity ━━✦━━▶ Codex`** 自动交接，Codex 编码测试后自动回传审阅；遇敏感操作直接在卡片点击 **`✓ 允许本次`** / **`✕ 拒绝`**，随时点击 **`⚡ 打断并纠偏`** 介入，无需任何人工复制粘贴。

### 场景 B：随时切到 Codex Desktop 接管主导权
1. 打开 Codex Desktop 进入同一仓库，`SessionStart` Hook 自动增量注入 Antigravity 刚留下的决策、任务与交接记录。
2. Codex 通过 `kilonova_lease_files` 声明待编辑文件、完成深度调试，需要全局架构建议或挑刺时调用 `kilonova_delegate(target="agy", action="adversarial_review")`，或调用 `kilonova_collaborate` 启动新一轮双星接力。

### 场景 C（可选）：打开独立深空 Web 协作室
运行 `kilonova` 打开浏览器（`http://127.0.0.1:3721`），在大屏独立界面里查看全部历史对话、文件 Diff、共享账本、后台任务与文件租约。

---

## 常见问题

- **提示 `Authentication required` 或登录凭证过期？**  
  默认复用你本机 CLI 的原生认证态；若 `agy` 或 `codex` 报登录过期，直接在终端运行一次 `agy` 或 `codex` 重新登录即可恢复（也可在面板「⚙ 设置」中为单个房间切换自定义 API 提供商，密钥仅以 `0o600` 保存在 `~/.kilonova/providers.json`）。
- **如何快速排查安装或运行问题？**  
  直接运行 `kilonova doctor` 一键检查 Node 版本、CLI 路径、插件/Hook 状态与数据目录健康度。
- **关于 Node.js 版本与 `node:sqlite`？**  
  支持 Node.js `>= 22.0.0`（推荐 Node 24 LTS）。桌面父会话溯源优先使用内置 `node:sqlite`，在不支持的旧版 Node 22 小版本下会自动优雅降级到本地宿主 API，不影响核心功能。
- **安装插件后会影响我其他不想双端协作的单聊项目吗？**  
  **完全不会。** 只有显式绑定过协作房间的目录（及其子目录）才会触发上下文注入；未绑定目录中 Hook 会立刻静默退出，不产生任何提示词或 Token 开销。
- **未在业务仓库看到任何 `.kilonova` 配置文件？**  
  这是预期设计。所有协作状态均存放在 `~/.kilonova/`，保证业务仓库的 Git 工作区始终干净。

---

## 开发、安全与贡献

- 更新日志：[CHANGELOG.md](./CHANGELOG.md)
- 安全策略：[SECURITY.md](./SECURITY.md)
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)

```bash
# 运行全部单元测试（Node.js 内置 node:test，覆盖并发、安全、安装器、MCP、Hooks、Providers、Adapters）
npm test
# 或
node --test test/*.test.js
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
