<div align="center">

# ✦ Kilonova

**Kilonova — Where frontier coding agents collide in real time to forge better software.**

*A lightweight local Shared Hub, symmetric dual-client plugin suite, and real-time collaboration room for Antigravity and Codex.*

[![Version](https://img.shields.io/badge/version-1.2.0-818CF8)](./package.json)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-24%2B%20%28%3E%3D22%29-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22D3EE)](#why-kilonova)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5B942.svg)](./LICENSE)
[![CLI Aliases](https://img.shields.io/badge/CLI-kilonova%20%7C%20knova%20%7C%20kn-3B82F6)](#quickstart)

[简体中文](./README.md) | **English**

</div>

---

## Why Kilonova?

Running Antigravity and Codex side by side usually leaves both agents blind to each other—forcing you to copy-paste specs, diffs, and review comments back and forth while burning gigabytes of RAM across duplicate Electron windows.

**Kilonova v1.2** is a **zero-dependency Node.js 24+** (`>= 22.0.0`) **Local Shared Hub** that gives you **two seamlessly connected ways to collaborate**:

1. **In-IDE Swarm-Grade Autonomous Collaboration Console + Symmetric Dual Plugins (Recommended)**: After installing the plugins, click **`Kilonova`** right in Antigravity Desktop's top-left sidebar (full-page view) or **`Kilonova Room`** in the right side pane—**no separate browser needed**. Create or switch project rooms in place, type **ONE project goal**, and watch Antigravity ⇄ Codex run an autonomous multi-round Swarm-style collaboration loop live (`Antigravity ━━✦━━▶ Codex` light-rail handoffs, collapsible tool capsules, inline approval cards, instant interrupt/steer), while staying symmetrically synced with Codex Desktop via automatic incremental hooks.
2. **Optional Standalone Deep-Space Web Chatroom & Observability Board**: Run `kilonova` anytime to launch the standalone browser UI with full streaming chat, inline approvals, and the 3-tab observability drawer (Workspace Diff, Shared Ledger, Jobs & Leases).

Core engineering guarantees:

- **Ultra-lightweight, zero npm dependencies**: Pure Node.js 24 built-ins + vanilla ES Module frontend. Zero build step, zero external CDN requests, 100% offline-capable.
- **100% native ecosystem preserved**: Drives your installed `agy` and `codex` CLIs and native clients directly—keeping all **Plugins, MCP servers, Skills, Rules, and auth state** completely intact.
- **Zero project-directory intrusion**: All room state, ledgers, leases, jobs, and transcripts live under `~/.kilonova/`. Kilonova **never writes hidden files into your repositories**.
- **Zero-interference multi-project isolation**: Incremental context hooks only activate inside directories (and subdirectories) bound to a Kilonova room. On any unbound solo project, hooks exit immediately (`exitCode: 0`, empty stdout) with **zero noise and zero extra token cost**.
- **Deterministic solo ↔ group continuity & anti-cross-talk**: Rooms separate `desktopId`, `workerId`, and `relayId` slots, mirror 1-on-1 desktop chats cleanly via `SessionStart` / `PreInvocation` / `UserPromptSubmit` / `Stop` hooks (`KILONOVA_INTERNAL_CHILD=1` loop guard, skipping `/btw` and `/side`), and coordinate official Codex single-thread writes across processes via heartbeat leases.
- **Cross-process consistency & local-first security**: PID-aware file locks protect room, ledger, lease, job, cursor, and provider writes across processes; the local HTTP server validates `Host` / `Origin` / `Sec-Fetch-Site` against DNS rebinding and CSRF; sensitive files use `0o600` permissions with automatic secret redaction.

---

## Gemini (Antigravity) vs GPT (Codex): Strengths & Golden Division of Labor

Frontier model families bring complementary strengths. Kilonova encodes this division of labor into its default mode, agent skills, and structured delegation actions:

| Dimension | ✦ Antigravity (Gemini) | ✦ Codex (GPT) |
| :--- | :--- | :--- |
| **Core Strengths** | Ultra-large context window, holistic architecture understanding, clear human-facing communication, system-wide code review | High execution fidelity, multi-file surgical implementation, deep root-cause debugging, test-driven verification loops |
| **Default Role (`split`)** | **Planner & Reviewer (`planner`)**: clarifies requirements, authors crisp bounded Specs, runs final & adversarial code reviews, summarizes outcomes cleanly | **Implementer (`implementer`)**: edits files strictly to spec, runs tests, fixes failures, delivers verified diffs with test evidence |
| **Countering Weaknesses** | Eliminates GPT's defensiveness/over-cautiousness by supplying bounded Specs with **explicit allowed `files`** and **verifiable `acceptanceCriteria`** | Turns architectural plans into tested, working code rapidly without getting stuck in meta-discussion |

> Need both agents to edit code? Toggle **Turn-Based Dual-Write (`dual-write`)** in the Web UI (exclusive write lock for the active speaker), or use **Advisory File Leases (`kilonova_lease_files`)** from either native desktop client to reserve edit scopes and catch overlaps early.

---

## Core Capabilities (v1.2)

### 1. In-Antigravity Swarm-Grade Autonomous Collaboration Console (`ui://kilonova/room-pane`)
- **Dual-star animation** — Select **`✧ 双星`** at the top of the MCP panel to watch a nine-second loop of two stars spiraling together, merging, and forming again. WebGL2 renders the scene in HDR in real time. Move the pointer or drag to change the view, then click or tap to send out a ripple.
- **Zero-Browser Native Experience**: Self-contained, zero-network SEP-1865 MCP App (`public/mcp-app.html`, `mimeType: "text/html;profile=mcp-app"`, strict `default-src 'none'; connect-src 'none'` CSP) registered on both Antigravity's top-left **`Kilonova`** (`global`) entrypoint and right **`Kilonova Room`** (`aux_pane`) side pane—adapting cleanly to host light/dark themes and both wide (`1280px+`) and narrow (`440px`) viewports.
- **One Goal → Autonomous Multi-Round Collaboration**: Use the top Mission Control bar to create/switch rooms (`+ New`), toggle `split` ⇄ `dual-write`, toggle `sandbox-approve` ⇄ room-scoped **`⚡ Full Auto`**, pick max relay turns (`4`/`6`/`8`/`12`), or hit **`⏹ Interrupt`**. With **`✦ Auto Collaboration`** selected by default in the bottom composer, type one project goal and launch—Antigravity inspects the codebase, writes a bounded Spec, passes the baton to `@codex`, and reviews Codex's real diff/tests until complete.
- **Full Live Observability & Control**: 3-tab layout putting **`💬 Dual-Star Dialogue`** front and center alongside **`⚡ Background Jobs`** and **`🔒 Ledger & Leases`**:
  - Live streaming agent bubbles + persisted animated light-rail handoff dividers (`Antigravity ━━✦━━▶ Codex · Relay N/M`)
  - Collapsible **`🧠 Thinking`** and **`🔧 Tool`** capsules (preserving expanded state across polls) and collapsible long messages
  - Inline interactive amber **Approval Cards** (`Allow` / `Deny`)
  - **Dual-channel parallelism & targeted interrupt**: Independent `agy`/`codex` queues and per-agent stop without disrupting the peer; lightweight `paneOnly` room switching responds immediately and preserves per-room drafts.

### 5. `@all` Auto-Convergence, Swarm Parallel Split & Custom API Providers (New in v1.2)
- **`@all` Parallel-Then-Converge Barrier**: When sending a prompt to both agents (`target: "all"`), both know they are running in parallel and complete Turn 0 read-only independently; once both finish, the orchestrator automatically dispatches one Codex cross-comparison & verification turn, followed by Antigravity's review and final unified report (skipped when the user explicitly forbids discussion).
- **Swarm Parallel Implementation**: In `dual-write` mode, Antigravity can claim disjoint advisory file leases (`kilonova_lease_files`), launch Codex asynchronously (`kilonova_delegate(..., async: true)`), implement its own disjoint slice concurrently, and merge/review before reporting.
- **Per-Room Official vs Custom API Providers**: Global presets live in `~/.kilonova/providers.json` (`0o600`, masked keys in UI/MCP, redacted outputs/exports) with isolated per-provider runtimes, live model probing, custom model IDs, and per-room reasoning effort without polluting global CLI logins.
- **Cross-Process Consistency & Reliable Cancellation**: Shared PID-aware file locks prevent lost writes across processes; cross-instance job cancellation distinguishes `cancelling` vs `cancelled`, genuinely interrupts the executing adapter, and prevents late completions from overwriting cancelled status.

### 2. Symmetric Dual-Harness Plugins & Incremental Sync Hooks
- **Antigravity Desktop Plugin** (`plugins/antigravity/` → installed to `~/.gemini/config/plugins/kilonova/`): Spec-compliant `plugin.json`, stdio `mcp_config.json`, `hooks.json` (`SessionStart` & `PreInvocation`), `assets/logo.svg`, and `skills/kilonova/SKILL.md`.
- **Codex Companion Pack** (`plugins/codex/` → idempotently merged into `$CODEX_HOME`): Safely merges `[mcp_servers.kilonova]` into `config.toml` and `SessionStart` / `UserPromptSubmit` into `hooks.json` (with automatic `.bak` backups preserving all existing MCP servers and hooks), installs `skills/kilonova/SKILL.md`, and includes a drop-in `AGENTS.kilonova.md` snippet.
- **Layered Cursor-Based Context Hooks**: Independent read cursors per client (`agy` / `codex`) inject only unseen decisions, open tasks, active leases, recent handoffs, finished jobs, and unseen messages—cleanly capped at `<= 2400` chars with a pointer to `kilonova_room_sync(includeFullMessages=true)`.

### 3. Shared Hub: Layered Ledger, Advisory File Leases & Async Semantic Jobs
- **Layered Room Ledger (`ledger.json`)**: Structured **Decisions**, **Tasks** (`open` / `in_progress` / `done` / `blocked`), **Handoffs** (with changed files & test evidence), and per-client incremental sync cursors.
- **Advisory File Leases (`leases.json`)**: Glob-based file reservation (`claim` / `release` / `list`) with overlap conflict detection and automatic TTL expiry (default 15 minutes).
- **Persistent Async & Sync Semantic Worker Jobs (`jobs.json`)**: Delegate single-shot structured work across agents via `kilonova_delegate` using five semantic actions:
  - `implement`: bounded multi-file coding with explicit `files` & `acceptanceCriteria`
  - `review`: code quality and test verification review
  - `adversarial_review`: challenges hidden assumptions, edge cases, race conditions, and security risks
  - `plan`: architectural decomposition and bounded Spec authoring
  - `ask`: focused technical Q&A
  Completed jobs automatically persist outputs and handoffs into the room ledger and message log, visible across both native clients and the Web UI, and running jobs can be stopped anytime via `kilonova_job_cancel`.

### 4. Optional Standalone Deep-Space Web Chatroom & Observability Board
- **Standalone animation** — Select **`✧ 双星协同动画`** in the Web sidebar to open `/film.html`. Press Space to pause or 1–4 to jump to an act. See the [guide to still frames and exports](docs/animation.md).
- **Per-Project Rooms**: Default `split` mode + 1-click turn-based `dual-write`.
- **Explicit `@` Routing & Auto-Relay**: Route to `@agy` / `@antigravity`, `@codex`, or `@all`; peer mentions outside code blocks auto-relay with an animated Kilonova dual-star handoff divider up to `maxRelayTurns` (default `6`, range `1–30`).
- **Live Interrupt & Targeted Human Interjection**: Abort active turns anytime, or interject via **Interrupt & Interject (`interrupt`)** or **Queue Next (`queue`)**.
- **Sandbox Auto + Inline Approval Cards + Room-Scoped Full Auto**: Default `sandbox-approve` surfaces inline Allow/Deny approval cards; 1-click `full-auto` applies strictly to the current room.
- **3-Tab Collapsible Right Drawer**:
  - **Workspace Diff (`文件改动`)**: Git repo diff (`status`, branch, `+add/-del`, unified diff) + non-Git folder snapshot fallback + 1-click **Sync Solo Changes**.
  - **Shared Ledger (`共享账本`)**: Live Decisions, Tasks, Handoffs + quick inline Record Handoff / Decision form.
  - **Jobs & Leases (`任务与租约`)**: Live MCP/Web worker jobs with Cancel button + active File Leases with Release button.

---

## Architecture (v1.2)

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

### Native Headless Protocol Details

- **Antigravity (`agy acp --stdio`)**: Persistent bidirectional ACP JSON-RPC (`initialize` → `session/new` / `session/resume` / `session/load` → `session/set_mode` → `session/prompt` / `session/cancel`), streaming `session/update` and `session/request_permission`. Uses `--sandbox` in `sandbox-approve` mode and `--dangerously-skip-permissions` in `full-auto` mode while preserving all native plugins, MCP servers, and skills.
- **Codex (`codex app-server --stdio`)**: Persistent bidirectional App-Server JSON-RPC (`initialize` → `initialized` → `thread/start` / `thread/resume` → `thread/name/set` → `turn/start` / `turn/interrupt`), streaming message, reasoning, and tool events plus `item/*/requestApproval`. Dynamically updates `approvalPolicy` and `sandboxPolicy` per turn with no restart, preserving all native `CODEX_HOME` MCP servers, skills, and plugins.

---

## Quickstart

### Prerequisites

- **Node.js 24+** (`package.json` supports `>= 22.0.0`; zero external dependencies—no `npm install` needed)
- Locally installed and authenticated **Antigravity CLI (`agy`)** and **Codex CLI (`codex`)**

### Step 1: Install Dual Native Plugins (Preview First, Then Apply)

#### Windows

```powershell
cd path\to\Kilonova

# 1. Preview exact target paths and config diffs (default --dry-run modifies nothing)
.\kilonova.cmd install all --dry-run

# 2. Apply installation (installs Antigravity plugin & merges Codex configs with .bak backups)
.\kilonova.cmd install all --apply

# Optional: register global kilonova / knova / kn commands
npm link
```

#### macOS / Linux

```bash
cd /path/to/Kilonova

# 1. Dry-run preview
node bin/kilonova.js install all --dry-run

# 2. Apply installation
node bin/kilonova.js install all --apply

# Optional: register global kilonova / knova / kn commands
npm link
```

> The installer embeds the concrete absolute path to `bin/kilonova.js` so installed plugins work from any directory. To cleanly remove only Kilonova's entries later, run `kilonova install all --uninstall --apply`.

### Step 2 (Optional): Launch the Deep-Space Web Chatroom & Observability Board

```powershell
# Windows launchers
.\kilonova.cmd
# or short alias
.\kn.cmd

# Cross-platform (or run kilonova / knova / kn after npm link)
node bin/kilonova.js
```

Kilonova starts on `http://127.0.0.1:3721` and opens your browser automatically.

> **Windows Note**: If `codex.exe` or `agy.exe` is not on your `PATH`, Kilonova automatically discovers `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`, `%LOCALAPPDATA%\agy\bin\agy.exe`, and `%APPDATA%\npm\*`.

---

## CLI Reference & Environment Overrides

### 1. Web Server & Live Chatroom (Default)

```bash
kilonova [options]    # aliases: knova, kn
```

| Flag | Default | Env Variable | Description |
| :--- | :--- | :--- | :--- |
| `--port, -p <number>` | `3721` | `KILONOVA_PORT` | Local HTTP / SSE server port (also `--port=3799`) |
| `--host <string>` | `127.0.0.1` | `KILONOVA_HOST` | Host interface to bind |
| `--data-dir <path>` | `~/.kilonova` | `KILONOVA_DATA_DIR` | Custom state directory |
| `--no-open` | `false` | — | Do not auto-open the browser on startup |
| `--help, -h` | — | — | Show CLI help |
| `--version, -v` | — | — | Print version (`kilonova v1.2.0`) |

### 2. Local stdio MCP Server (with MCP App Pane)

```bash
kilonova mcp [--data-dir <path>]
```

Starts the zero-dependency stdio JSON-RPC 2.0 MCP server (NDJSON framing by default with transparent `Content-Length` support and zero stdout log leakage).

### 3. Incremental Context Sync Hooks

```bash
kilonova hook <agy|codex> <session-start|pre-invocation|user-prompt|stop> [--cwd <path>] [--data-dir <path>]
```

- **Bound workspace (or subdirectory)**: Emits valid client-specific JSON with unseen layered context (`<= 2400` chars) and advances that client's cursor; `stop` / `pre-invocation` / `user-prompt` coordinate 1-on-1 desktop chat mirroring while ignoring internal child processes and `/btw` / `/side` chats.
- **Unbound workspace**: Immediately exits `0` with empty stdout—zero noise, zero token overhead.

### 4. Native Plugin & Config Installer

```bash
kilonova install [antigravity|codex|all] [--dry-run|--apply|--uninstall] [--data-dir <path>]
```

- `--dry-run` (default): Previews target paths and diffs without writing files.
- `--apply`: Preflight-validates all target config files (including `hooks.json` JSON syntax) before writing, rolls back on partial write failure, and **preserves your original pre-Kilonova `.bak` backups** across subsequent updates and uninstalls.
- `--uninstall --apply`: Removes only Kilonova plugin/config entries cleanly.

### 5. Environment Diagnostics & Room Export

```bash
# Check Node.js version, CLI discovery, plugin/hook status, and data directory health
kilonova doctor [--data-dir <path>] [--json]

# Export a room's decisions, tasks, handoffs, and dialogue to redacted Markdown
kilonova export <roomId> [--out <file>] [--limit <n>] [--data-dir <path>]
```

### Environment Overrides

| Variable | Description |
| :--- | :--- |
| `KILONOVA_AGY_BIN` | Explicit absolute path to the `agy` executable |
| `KILONOVA_CODEX_BIN` | Explicit absolute path to the `codex` executable |
| `KILONOVA_PORT` | Default Web server port (overridden by `--port`) |
| `KILONOVA_HOST` | Default bind host (overridden by `--host`) |
| `KILONOVA_DATA_DIR` | Default state directory (overridden by `--data-dir`) |
| `CODEX_HOME` | Custom Codex config directory (default `~/.codex`), respected by installer and adapter |

---

## MCP Semantic Tools (`kilonova mcp` — 9 Tools)

| Tool | Key Arguments | Purpose | MCP App Pane |
| :--- | :--- | :--- | :---: |
| `kilonova_collaborate` | `projectPath?`, `roomId?`, `goal`, `target?` (`auto`/`agy`/`codex`/`all`), `mode?` (`queue`/`interrupt`), `maxRelayTurns?` | **New in v1.0**: Starts an autonomous multi-round Swarm-like dual-star collaboration loop non-blockingly (or interrupts/steers an active room), streaming live in the Kilonova pane | ✓ |
| `kilonova_room_control` | `action` (`create`/`update`/`interrupt`/`approve`/`delete`), `roomId?`, `projectPath?`, `name?`, `roleMode?`, `permissionMode?`, `maxRelayTurns?`, `approvalId?`, `decision?` (`allow`/`deny`) | **New in v1.0**: Creates/updates/deletes rooms, toggles role/permission modes, interrupts active turns, and resolves inline approval requests | ✓ |
| `kilonova_room_bind` | `projectPath`, `name?`, `caller?`, `roleMode?`, `permissionMode?` | Bind or create a shared project room; returns room state, unread digest, leases, and jobs | ✓ |
| `kilonova_room_sync` | `projectPath?`, `roomId?`, `caller?`, `includeFullMessages?`, `advanceCursor?` | Fetch layered incremental context, recent messages, live status & diff summary (`{}` opens most recent room without advancing cursor) | ✓ |
| `kilonova_record_handoff` | `projectPath?`/`roomId?`, `from`, `to?`, `summary`, `decision?`, `task?`, `changedFiles?`, `testEvidence?` | Persist structured decisions, task updates, and handoffs to the shared ledger | — |
| `kilonova_lease_files` | `projectPath?`/`roomId?`, `action` (`claim`/`release`/`list`), `agent`, `patterns?`, `reason?`, `leaseId?`, `ttlMinutes?` | Claim, release, or list advisory file leases and check path overlaps | — |
| `kilonova_delegate` | `projectPath?`/`roomId?`, `caller`, `target`, `action` (`implement`/`review`/`adversarial_review`/`plan`/`ask`), `prompt`, `files?`, `acceptanceCriteria?`, `async?`, `permissionMode?` | Dispatch a single-shot sync or async semantic worker job to the peer agent and persist results | ✓ |
| `kilonova_job_status` | `projectPath?`/`roomId?`, `jobId?` | List room jobs or inspect a single job's status, output, and changed files | ✓ |
| `kilonova_job_cancel` | `projectPath?`/`roomId?`, `jobId` | Cancel a running background worker job cleanly | — |

MCP App resource: `ui://kilonova/room-pane` (`mimeType: "text/html;profile=mcp-app"`, registered on Antigravity's `global` `Kilonova` and `aux_pane` `Kilonova Room` entrypoints).

---

## Solo ↔ Group Continuity & Storage Layout

All Kilonova state lives cleanly outside your project under `~/.kilonova/` (or `--data-dir`):

```text
~/.kilonova/
├── rooms.json                     # Rooms, project paths, modes, models, providers & session bindings
├── providers.json                 # Global custom API provider presets (0o600, masked in UI/MCP)
├── agy-host.json                  # Local Antigravity host connection cache (0o600)
├── provider-homes/                # Isolated per-provider CLI runtime homes (never touches global login)
└── rooms/
    └── <roomId>/
        ├── messages.jsonl         # Persistent conversation, tool, and approval log (tail-read indexed)
        ├── summary.md             # Collaboration summary
        ├── sync-snapshot.json     # Baseline snapshot for solo-to-group workspace diff sync
        ├── ledger.json            # Layered ledger (decisions, tasks, handoffs, per-client cursors)
        ├── leases.json            # Advisory file leases (with automatic TTL pruning)
        ├── jobs.json              # Persistent semantic worker jobs, cancel state & changed files
        └── attachments/           # Room-private image attachments
```

### Resume Native Solo CLI Sessions Anytime

```bash
# Resume Antigravity standalone
agy --conversation <agySessionId>

# Resume Codex standalone
codex resume <codexSessionId>
```

---

## Typical Workflows

### Workflow A: Launch Autonomous Dual-Star Swarm Collaboration Right Inside Antigravity (Recommended in v1.0)
1. Click **`Kilonova`** in Antigravity Desktop's top-left sidebar (or **`Kilonova Room`** in the right side pane) and click **`+ New`** to bind your project folder—**no separate browser required**.
2. Leave **`✦ Auto Collaboration`** selected, enter one project goal, and launch (or ask Antigravity to call `kilonova_collaborate`).
3. Watch Antigravity inspect the codebase, author a bounded Spec, hand off via the glowing **`Antigravity ━━✦━━▶ Codex`** light-rail divider, and review Codex's real implementation & test results automatically—approving actions inline or clicking **`⚡ Interrupt & Steer`** whenever you want to chime in.

### Workflow B: Take Over as Primary Host in Codex Desktop
1. Open the same repo in Codex Desktop—`SessionStart` automatically injects Antigravity's unseen decisions, tasks, and handoffs.
2. Codex claims file leases (`kilonova_lease_files`), debugs/edits, and calls `kilonova_delegate(target="agy", action="adversarial_review")` or launches a fresh multi-round loop via `kilonova_collaborate`.

### Workflow C (Optional): Standalone Deep-Space Web UI
Run `kilonova` to open `http://127.0.0.1:3721` whenever you want a full browser window for live 3-way supervision, workspace diffs, shared ledger, jobs, and leases.

---

## Troubleshooting

- **`Authentication required` or expired CLI credentials?**  
  By default Kilonova reuses your native CLI authentication directly. Run `agy` or `codex` in your terminal to sign in once, or configure a custom API provider preset in the pane's **Settings** dialog (stored with `0o600` permissions in `~/.kilonova/providers.json`).
- **How do I quickly diagnose setup or environment issues?**  
  Run `kilonova doctor` to inspect your Node.js version, CLI binaries, installed plugins/hooks, and `~/.kilonova/` health.
- **Node.js version & `node:sqlite` support?**  
  Requires Node.js `>= 22.0.0` (Node 24 LTS recommended). Desktop parent-conversation lookup uses built-in `node:sqlite` when available and gracefully falls back to the local host API on older Node 22 patch releases.
- **Will installing plugins affect my unrelated solo projects?**  
  **No.** Hooks check `rooms.json` first and immediately exit `0` with empty stdout on any unbound workspace—zero prompts injected, zero tokens spent.
- **Why are there no Kilonova files inside my project repo?**  
  By design! Everything lives under `~/.kilonova/` so your Git working tree remains spotless.

---

## Development, Security & Contributing

- Release notes: [CHANGELOG.md](./CHANGELOG.md)
- Security policy: [SECURITY.md](./SECURITY.md)
- Contributing guide: [CONTRIBUTING.md](./CONTRIBUTING.md)

```bash
# Run the full Node.js test suite (concurrency, security, installer, MCP, hooks, providers, adapters)
npm test
# or
node --test test/*.test.js
```

---

## License

Released under the [MIT License](./LICENSE).
