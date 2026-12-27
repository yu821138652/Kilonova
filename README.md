<div align="center">

<img src="./plugins/antigravity/assets/logo.svg" width="88" height="88" alt="Kilonova Logo" />

# ✦ Kilonova

**Where frontier coding agents collide in real time to forge better software.**

*让 Antigravity 与 Codex 实时对话、自动收敛、并行交付的零依赖本地双星协作中枢*

[![Release](https://img.shields.io/badge/release-v1.3.0-818CF8)](https://github.com/yu821138652/Kilonova/releases/tag/v1.3.0)
[![CI](https://github.com/yu821138652/Kilonova/actions/workflows/ci.yml/badge.svg)](https://github.com/yu821138652/Kilonova/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-24%2B%20%28%3E%3D22%29-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22D3EE)](#核心工程保证)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5B942.svg)](./LICENSE)

**简体中文** · [English](./README_EN.md) · [更新日志](./CHANGELOG.md) · [安全策略](./SECURITY.md)

[界面演示](#界面演示) · [30 秒快速开始](#30-秒快速开始) · [双星协作模式](#双星协作模式一览) · [系统架构](#系统架构) · [CLI 与 MCP 参考](#cli-与-mcp-完整参考)

<br />

<img src="./docs/images/mcp-workspace.png" alt="Kilonova Antigravity 内置全屏双星工作台" width="100%" />

*Antigravity 内置全屏工作台：按项目分组的协作房间、双星实时光轨接力（`Antigravity ━━✦━━ Codex`）、可折叠思考与工具胶囊、最近指令一键重发/修改、以及桌面单聊同步状态。*

</div>

---

## 为什么做 Kilonova？

同时使用 **Antigravity (Gemini)** 与 **Codex (GPT)** 时，两个 Agent 彼此“失明”——架构设计、代码 Diff、测试结论全靠人工来回复制粘贴；同时开多个重型窗口又吃掉大量内存。

**Kilonova v1.3** 用纯 **Node.js（零第三方依赖）** 在本机搭起一座轻量的 **Shared Hub**，把 Antigravity 与 Codex 融合成一对能互相看见、能自动分工接力、也能随时切回原生单聊的“双星引擎”：

- **Antigravity 原生内置双星控制台（推荐主力）**：安装插件后直接点开 Antigravity 左上角 **`Kilonova`**（全屏工作台）或右侧 **`Kilonova`**（侧边栏），**免开浏览器**原地发目标、看实时流式对话、点内联审批。
- **Diff 逐行批注一键打回**：内置代码改动抽屉支持点击任意行或框选多行区间添加行级批注，汇总生成带文件路径、精确行号与差异片段的审查指令，一键排队打回或打断重派。
- **额度耗尽自动切换备用中转源**：支持按房间为 Antigravity / Codex 配置备用 API 来源，触发 `429` 限流或官方额度耗尽时自动无缝切源并携带完整上下文续跑当前回合。
- **对称双端自动同步**：同时接入 Antigravity Desktop 与 Codex Desktop 原生 Hook + MCP，双方通过增量游标与共享账本保持上下文一致，官方 Codex 线程经心跳租约协调写入，不重复建乱线程。
- **可选独立深空 Web 协作室**：随时运行 `kilonova` 在独立大屏浏览器里打开完整群聊（支持 `✦ 自动协同` / `@Antigravity` / `@Codex` / `@双方`）与三标签可观测台（`文件改动与批注` / `共享账本` / `任务与租约`）。

---

## 界面演示

### 1. 自适应双布局：全屏工作台 ↔ 右侧原生侧边栏

<table>
  <tr>
    <td width="68%" valign="top">
      <img src="./docs/images/mcp-workspace.png" alt="全屏工作台视图" />
      <p align="center"><b>宽屏全屏工作台（Global View）</b><br />项目分组侧栏（含运行中/待审批/未读角标）、策略开关、模型与思考程度选择、完整双星对话流</p>
    </td>
    <td width="32%" valign="top">
      <img src="./docs/images/mcp-sidepane.png" alt="右侧边栏窄屏视图" />
      <p align="center"><b>右侧原生侧边栏（Aux Pane）</b><br />边单聊边盯进度，顶部快捷胶囊 + 紧凑流式气泡，零跳转打断</p>
    </td>
  </tr>
</table>

### 2. 官方登录 ⇄ 自定义 API 来源按房间隔离切换

<p align="center">
  <img src="./docs/images/settings-providers.png" alt="统一设置与自定义 API 来源管理" width="90%" />
</p>

- 支持按房间自由切换 **官方 CLI 登录** 或 **自定义中转 / API 提供商**，支持实时模型探测、自定义模型 ID 与思考程度（`reasoningEffort`）。
- 密钥仅以 `0o600` 权限保存在 `~/.kilonova/providers.json`，UI/MCP 仅展示脱敏后四位（如 `****8e4f`），输出与导出自动脱敏；独立运行时目录**绝不污染你的全局登录态或业务仓库**。

### 3. 独立深空 Web 协作室 & 三标签可观测台

<p align="center">
  <img src="./docs/images/web-console.png" alt="Kilonova 独立 Web 协作室与右侧可观测台" width="100%" />
</p>

- 随时运行 `kilonova` 打开本地 Web 面板（默认 `http://127.0.0.1:3721`）：实时 SSE 推送、Git / 非 Git 工作区 Unified Diff、共享决策/任务/交接账本、后台任务取消与文件租约管理，底部一键复制原生单聊延续命令。


<p align="center">
  <img src="./docs/images/dual-star-film.jpg" alt="Kilonova 双星协同 WebGL2 HDR 品牌动画" width="90%" />
</p>


## 30 秒快速开始

### 前置要求
- **Node.js 24+**（兼容 `>= 22.0.0`，**零 npm 依赖，无需 `npm install`**）
- 本机已安装并登录 **Antigravity CLI (`agy`)** 与 **Codex CLI (`codex`)**

### 第 1 步：克隆并一键安装双端插件（先预览，再应用）

```bash
git clone https://github.com/yu821138652/Kilonova.git
cd Kilonova

# 1. 干跑预览（不改动任何本机文件，清晰展示写入路径与配置差异）
node bin/kilonova.js install all --dry-run

# 2. 正式安装（写入 Antigravity 插件，并为 Codex 配置保留最初的 .bak 原始备份）
node bin/kilonova.js install all --apply

# 可选：全局注册 kilonova / knova / kn 命令
npm link
```

> Windows 也可直接使用仓库内置的 `.\kilonova.cmd install all --apply` 与 `.\kn.cmd`。需要卸载时执行 `kilonova install all --uninstall --apply`，仅清理 Kilonova 条目并**完整保留首次安装前的 `.bak` 备份**。

### 第 2 步：一键体检环境

```bash
node bin/kilonova.js doctor
```

自动检查 Node.js 版本、`agy`/`codex` 探测、Antigravity 插件与 Codex Hook 完整性以及 `~/.kilonova/` 健康状态，有问题会直接给出修复指令。

### 第 3 步：开始双星协作
- **方式 A（推荐）**：重启或打开 Antigravity Desktop，点击左侧导航栏 **`Kilonova`**，点击 **`+ 新建`** 绑定你的项目目录即可开聊。
- **方式 B（可选独立浏览器）**：运行 `node bin/kilonova.js`（或 `kn`），自动打开 `http://127.0.0.1:3721`。

---

## 双星协作模式一览

| 触发方式 | 系统执行的行为 | 适用场景 |
| :--- | :--- | :--- |
| **`✦ 自动协同` (`auto`)** | Antigravity 审视代码产出有界 Spec → 自动 `@codex` 编码跑测 → 自动回传 Antigravity 审阅收敛 | 端到端交付功能、重构、排查并修复复杂 Bug |
| **`@双方` (`all`)** | 双方明确知晓并发上下文，第 0 轮各自只读独立分析 → 等双方完成后编排器 Barrier **自动触发唯一一次 Codex 交叉对比验证** → **Antigravity 复核对齐并统一汇报**（若消息含「禁止交流」则各自独立汇报） | 架构评审、技术选型、全面代码体检、疑难根因排查 |
| **Swarm 并行拆分** | 在 `回合双写 (dual-write)` 下，Antigravity 用 `kilonova_lease_files` 划定互不重叠的文件租约并异步委托 Codex（`kilonova_delegate(..., async=true)`），自己并行实施另一片，完成后汇总交叉审阅 | 相互独立的多模块/前后端并行开发 |
| **`@AGY` / `@Codex`** | 定向发给单个 Agent 独立处理，不惊动另一端；支持定向停止单侧 Agent | 定向提问、单点排查、只用一端模型 |

### 黄金分工：为什么 Gemini × GPT 搭配更强？

| 维度 | ✦ Antigravity (Gemini) | ✦ Codex (GPT) |
| :--- | :--- | :--- |
| **核心优势** | 超大上下文、全局架构理解、清晰结构化沟通、系统级交叉审阅 | 高指令保真度、跨文件精准手术式实现、深度根因调试与测试闭环 |
| **默认角色 (`split`)** | **规划师 & 审阅官 (`planner`)**：澄清需求、输出含允许修改清单与验收标准的紧凑 Spec、最终把关 | **实现工程师 (`implementer`)**：严格按边界高速改代码、跑测试、修报错、提交可验证改动 |

---

## 核心工程保证

- **零第三方依赖**：纯 Node.js 内置模块 + 原生 ES Module 前端，零打包、零 CDN、100% 离线可用。
- **项目目录零侵入**：所有房间数据、账本、租约、附件与自定义预设全部保存在 `~/.kilonova/`，**绝不在你的业务仓库中写入任何隐藏文件**；未绑定的单聊项目 Hook 毫秒级静默退出（零 Token 损耗）。
- **跨进程一致性与可靠取消**：PID 感知文件锁与心跳租约（[src/file-lock.js](./src/file-lock.js)）保护多进程并发读写不丢数据、官方 Codex 单线程不撞车；跨实例取消区分 `cancelling` / `cancelled` 并真实中断执行端。
- **本地优先安全边界**：HTTP 服务强制校验 `Host` / `Origin` / `Sec-Fetch-Site` 防 DNS Rebinding 与 CSRF；`roomId` 路径防穿越；敏感文件 `0o600` 原子写入；API Key 全链路脱敏（详见 [SECURITY.md](./SECURITY.md)）。
- **100% 保留原生生态**：直接驱动本机 `agy acp --stdio` 与 `codex app-server --stdio`，你已有的 Plugins、MCP、Skills、Rules 与认证态全部无缝生效。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Clients["双端原生客户端 + 可选 Web 控制台"]
        AGY_UI["Antigravity Desktop\n(原生插件 · Hooks · MCP App ui://kilonova/room-pane)"]
        CODEX_UI["Codex Desktop / CLI\n(伴侣配置包 · Hooks · MCP Client)"]
        WEB_UI["Kilonova Web UI\n(独立深空协作室 · 三标签可观测台)"]
    end

    subgraph Hub["Kilonova Local Shared Hub (Node.js 24 · Zero Dependencies)"]
        MCP["MCP stdio Server\n(9 语义工具 + paneOnly 轻量切房)"]
        HOOK["Isolated Hook Runner\n(SessionStart / PreInvocation / UserPrompt / Stop)"]
        HTTP["Local HTTP / SSE Server\n(Host/Origin 防护 + 实时事件流)"]
        CORE["SharedHub & Orchestrator\n(双通道并行 · @all 收敛 Barrier · 跨进程取消)"]
        LOCK["File Lock & Heartbeat Lease\n(跨进程事务锁 + Codex 写协调)"]
        STORE["Zero-Intrusion Store (~/.kilonova/)\n(尾部增量读取 · 账本 · 租约 · 0o600 Providers)"]
        MCP <--> CORE
        HOOK <--> CORE
        HTTP <--> CORE
        CORE <--> LOCK
        CORE <--> STORE
    end

    subgraph Workers["Native Headless CLI Adapters"]
        AGY_CLI["Antigravity CLI\n(agy acp --stdio · 隔离运行时)"]
        CODEX_CLI["Codex CLI\n(codex app-server --stdio · 共享线程/隔离 Provider)"]
    end

    REPO["Target Project Workspace\n(项目目录零侵入)"]

    AGY_UI <-->|"stdio MCP + Hooks"| MCP
    AGY_UI -.-> HOOK
    CODEX_UI <-->|"stdio MCP + Hooks"| MCP
    CODEX_UI -.-> HOOK
    WEB_UI <-->|"HTTP + SSE"| HTTP
    CORE <--> AGY_CLI
    CORE <--> CODEX_CLI
    AGY_CLI -.-> REPO
    CODEX_CLI -.-> REPO
    CORE -.->|"Git / Snapshot Diff"| REPO
```

---

## CLI 与 MCP 完整参考

<details>
<summary><b>展开查看 CLI 命令、参数与环境变量</b></summary>

### 常用子命令

```bash
kilonova [options]                                   # 启动独立 Web 协作室（别名: knova, kn）
kilonova mcp [--data-dir <path>]                     # 启动 stdio MCP Server（含 MCP App）
kilonova hook <agy|codex> <event> [options]          # 运行增量上下文/镜像 Hook
kilonova install [antigravity|codex|all] [options]   # 预览/安装/卸载双端原生插件与配置
kilonova doctor [--data-dir <path>] [--json]         # 一键环境与配置体检
kilonova export <roomId> [--out <file>] [--limit N]  # 导出脱敏 Markdown 复盘文档
```

| 参数 / 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `--port, -p` / `KILONOVA_PORT` | `3721` | Web 服务监听端口 |
| `--host` / `KILONOVA_HOST` | `127.0.0.1` | 绑定监听地址 |
| `--data-dir` / `KILONOVA_DATA_DIR` | `~/.kilonova` | 状态存储目录 |
| `--no-open` | `false` | 启动时不自动打开浏览器 |
| `KILONOVA_AGY_BIN` / `KILONOVA_CODEX_BIN` | 自动探测 | 显式指定 `agy` / `codex` 可执行文件路径 |
| `CODEX_HOME` | `~/.codex` | 自定义 Codex 配置目录（安装器、体检与适配器均尊重） |

Hook 事件支持：`session-start` | `pre-invocation` | `user-prompt` | `stop`。

</details>

<details>
<summary><b>展开查看 9 个 MCP 语义工具</b></summary>

| 工具名 | 说明 |
| :--- | :--- |
| `kilonova_collaborate` | 启动或打断纠偏多轮双星协作循环（支持 `auto` / `agy` / `codex` / `all` 与图片附件） |
| `kilonova_room_control` | 创建/更新/删除房间、切换角色/权限/模型/Provider、定向中断、审批操作、分页拉取历史与导出同步 |
| `kilonova_room_bind` | 为项目绑定或新建协作房间并关联原生桌面会话 ID |
| `kilonova_room_sync` | 拉取分层增量上下文与实时状态（支持 `paneOnly` 轻量秒切路径） |
| `kilonova_record_handoff` | 将决策、任务状态、交接摘要与测试证据写入共享账本 |
| `kilonova_lease_files` | 声明、释放或查询建议性文件租约并检测路径冲突 |
| `kilonova_delegate` | 同步或异步委派单次语义任务（`implement` / `review` / `adversarial_review` / `plan` / `ask`） |
| `kilonova_job_status` | 查询房间后台任务列表或单个任务输出与改动文件 |
| `kilonova_job_cancel` | 可靠取消正在运行的后台任务（跨进程区分 `cancelling` / `cancelled`） |

</details>

<details>
<summary><b>展开查看本地数据目录结构（~/.kilonova/）</b></summary>

```text
~/.kilonova/
├── rooms.json                     # 房间配置、模式、模型/Provider 与 desktop/worker/relay 会话映射
├── providers.json                 # 全局自定义 API 预设（0o600 权限，UI/MCP 仅脱敏展示）
├── agy-host.json                  # Antigravity 本地宿主连接缓存（0o600 权限）
├── provider-homes/                # 按自定义 Provider 隔离的 CLI 运行时目录
└── rooms/
    └── <roomId>/
        ├── messages.jsonl         # 对话与工具/审批日志（支持尾部按块增量读取）
        ├── summary.md             # 协作上下文摘要
        ├── sync-snapshot.json     # 工作区 Diff 同步基线
        ├── ledger.json            # 决策、任务、交接与双端游标
        ├── leases.json            # 建议性文件租约（自动 TTL 清理）
        ├── jobs.json              # 后台任务状态与取消请求记录
        └── attachments/           # 房间私有图片附件
```

随时切回原生终端单聊：`agy --conversation <agySessionId>` / `codex resume <codexSessionId>`。

</details>

<details>
<summary><b>展开查看常见问题与排障</b></summary>

- **如何快速定位环境或配置问题？** 运行 `node bin/kilonova.js doctor`，一站式检查 Node 版本、CLI 探测、插件/Hook 状态与数据目录锁健康度。
- **提示登录过期或 `Authentication required`？** 默认直接复用本机 CLI 原生登录态，在终端执行一次 `agy` 或 `codex` 登录即可；也可在面板「⚙ 设置」中为单个房间切换自定义 API 来源。
- **关于 Node.js 版本与 `node:sqlite`？** 支持 Node.js `>= 22.0.0`（推荐 Node 24 LTS）。桌面父会话追踪优先使用内置 `node:sqlite`，在不支持的旧版 Node 22 小版本下自动优雅降级到本地宿主 API。
- **会影响未绑定的普通单聊项目吗？** 不会。未绑定目录中 Hook 立即静默退出（`exitCode: 0`、空输出），零噪音、零 Token 消耗。

</details>

---

## 开发、安全与贡献

- 更新日志：[CHANGELOG.md](./CHANGELOG.md) · 安全策略：[SECURITY.md](./SECURITY.md) · 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)

```bash
# 运行完整测试套件（Node.js 内置 node:test，覆盖并发、安全、安装器、MCP、Hooks、Providers、Adapters）
npm test
```

本项目基于 [MIT License](./LICENSE) 开源。
