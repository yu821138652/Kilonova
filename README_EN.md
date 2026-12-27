<div align="center">

<img src="./plugins/antigravity/assets/logo.svg" width="88" height="88" alt="Kilonova Logo" />

# ✦ Kilonova

**Where frontier coding agents collide in real time to forge better software.**

*A zero-dependency local Shared Hub & symmetric dual-client collaboration console for Antigravity and Codex.*

[![Release](https://img.shields.io/badge/release-v1.3.0-818CF8)](https://github.com/yu821138652/Kilonova/releases/tag/v1.3.0)
[![CI](https://img.shields.io/badge/CI-GitHub%20Actions-2088FF)](https://github.com/yu821138652/Kilonova/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-24%2B%20%28%3E%3D22%29-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22D3EE)](#core-engineering-guarantees)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5B942.svg)](./LICENSE)

[简体中文](./README.md) · **English** · [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md)

[Screenshots](#visual-tour) · [30-Second Quickstart](#30-second-quickstart) · [Collaboration Modes](#collaboration-modes-at-a-glance) · [Architecture](#architecture) · [CLI & MCP Reference](#cli--mcp-reference)

<br />

<img src="./docs/images/mcp-workspace.png" alt="Kilonova In-Antigravity Dual-Star Workspace" width="100%" />

*Built-in Antigravity full-page workspace: project-grouped rooms, live dual-star relay light rail (`Antigravity ━━✦━━ Codex`), collapsible thinking & tool capsules, one-click Resend/Edit on your latest prompt, and per-client desktop sync status.*

</div>

---

## Why Kilonova?

Running **Antigravity (Gemini)** and **Codex (GPT)** side by side usually leaves both agents blind to each other—forcing you to copy-paste specs, diffs, and test outputs back and forth while burning gigabytes of RAM across duplicate windows.

**Kilonova v1.3** is a **zero-dependency Node.js Shared Hub** that turns Antigravity and Codex into a coordinated dual-star team with full native ecosystem fidelity:

- **In-IDE Dual-Star Console (Recommended)**: After installing the plugins, open **`Kilonova`** directly inside Antigravity Desktop's left sidebar (full-page view) or right **`Kilonova`** side pane—**no separate browser needed**.
- **Interactive Line-by-Line Diff Review**: Click any line or select multi-line ranges in the built-in Diff drawer to leave inline review annotations and dispatch structured fix instructions (queue or interrupt-steer) in one click.
- **Automatic Quota / Rate-Limit Failover**: Configure per-room fallback API providers for Antigravity and Codex; on `429` or `RESOURCE_EXHAUSTED`, Kilonova automatically switches to the backup relay and replays room context mid-turn.
- **Symmetric Dual-Client Sync**: Native plugins, MCP, and lifecycle hooks keep Antigravity Desktop and Codex Desktop synced incrementally, with heartbeat-leased single-thread coordination so Codex never spawns duplicate desktop threads.
- **Optional Standalone Deep-Space Web UI**: Run `kilonova` anytime for a standalone browser workspace (with `✦ Auto-Collaborate`, `@Antigravity`, `@Codex`, `@All`) and a 3-tab observability drawer (`Workspace Diff & Review` / `Shared Ledger` / `Jobs & Leases`).

---

## Visual Tour

### 1. Adaptive Dual Layout: Full-Page Workspace ↔ Right Side Pane

<table>
  <tr>
    <td width="68%" valign="top">
      <img src="./docs/images/mcp-workspace.png" alt="Wide Full-Page Workspace" />
      <p align="center"><b>Wide Workspace (Global View)</b><br />Project-grouped rooms with active/approval/unread badges, mode toggles, provider/model/effort selectors & full live dialogue</p>
    </td>
    <td width="32%" valign="top">
      <img src="./docs/images/mcp-sidepane.png" alt="Narrow Right Side Pane" />
      <p align="center"><b>Right Side Pane (Aux Pane)</b><br />Monitor relays alongside your 1-on-1 chat with compact inline controls and zero context switching</p>
    </td>
  </tr>
</table>

### 2. Per-Room Official Login ⇄ Custom API Providers

<p align="center">
  <img src="./docs/images/settings-providers.png" alt="Unified Settings and Custom API Providers Modal" width="90%" />
</p>

- Switch any room seamlessly between **Official CLI Login** and **Custom API Providers / Relays**, with live model probing, custom model IDs, and per-room reasoning effort.
- Keys live solely in `~/.kilonova/providers.json` (`0o600`), masked in UI/MCP (`****8e4f`), and redacted from outputs & exports; isolated provider homes **never pollute your global CLI logins or project repos**.

### 3. Standalone Deep-Space Web Console & 3-Tab Observability Drawer

<p align="center">
  <img src="./docs/images/web-console.png" alt="Standalone Deep-Space Web Console" width="100%" />
</p>

- Launch `kilonova` (`http://127.0.0.1:3721`) for live 3-way supervision, Git/non-Git workspace diffs, structured ledger (Decisions, Tasks, Handoffs), active jobs/leases, and 1-click native solo CLI resume commands.

### 4. WebGL2 HDR Dual-Star Brand Animation

<p align="center">
  <img src="./docs/images/dual-star-film.jpg" alt="Kilonova WebGL2 HDR Dual-Star Animation" width="90%" />
</p>

- Click **`✧ 双星`** in the panel header or open `/film.html` to watch the real-time 9-second HDR binary inspiral, merger, and rebirth loop (interactive camera & click ripples; see [docs/animation.md](./docs/animation.md)).

---

## 30-Second Quickstart

### Prerequisites
- **Node.js 24+** (`>= 22.0.0` supported; **zero npm dependencies — no `npm install` needed**)
- Locally installed and signed-in **Antigravity CLI (`agy`)** and **Codex CLI (`codex`)**

### Step 1: Clone & Install Dual Native Plugins (Preview First, Then Apply)

```bash
git clone https://github.com/yu821138652/Kilonova.git
cd Kilonova

# 1. Dry-run preview (modifies nothing; shows exact target paths & diffs)
node bin/kilonova.js install all --dry-run

# 2. Apply installation (installs Antigravity plugin & merges Codex config while preserving original .bak backups)
node bin/kilonova.js install all --apply

# Optional: register global kilonova / knova / kn CLI aliases
npm link
```

> On Windows, you can also run `.\kilonova.cmd install all --apply` and `.\kn.cmd`. To uninstall cleanly later without overwriting your original `.bak` backups, run `kilonova install all --uninstall --apply`.

### Step 2: Verify Your Environment

```bash
node bin/kilonova.js doctor
```

Checks Node.js runtime, `agy`/`codex` discovery, Antigravity plugin & Codex hooks integrity, and `~/.kilonova/` health with actionable fix commands.

### Step 3: Start Collaborating
- **Option A (Recommended)**: Restart or open Antigravity Desktop, click **`Kilonova`** in the left sidebar, and click **`+ New`** to bind a project folder.
- **Option B (Standalone Web UI)**: Run `node bin/kilonova.js` (or `kn`) to open `http://127.0.0.1:3721`.

---

## Collaboration Modes at a Glance

| Target / Mode | Behavior | Best For |
| :--- | :--- | :--- |
| **`✦ Auto Collaboration` (`auto`)** | Antigravity inspects the repo & writes a bounded Spec → relays `@codex` to implement & test → reviews real diffs until verified | End-to-end features, refactors, root-cause bug fixes |
| **`@All` (`all`)** | Both agents know they are running in parallel; Turn 0 runs independently read-only → barrier waits for both → **auto-triggers 1 Codex cross-comparison turn** → **Antigravity reviews & delivers one unified report** (skipped if discussion is explicitly forbidden) | Architecture audits, design trade-offs, full codebase reviews |
| **Swarm Parallel Split** | In `dual-write` mode, Antigravity claims disjoint file leases (`kilonova_lease_files`), launches Codex asynchronously (`kilonova_delegate(..., async=true)`), edits its own disjoint slice concurrently, then merges & reviews | Independent multi-module or backend/frontend slices in parallel |
| **`@AGY` / `@Codex`** | Routes directly to one agent without waking the peer; supports per-agent targeted interrupt | Focused single-agent Q&A or isolated debugging |

### Golden Division of Labor: Gemini × GPT

| Dimension | ✦ Antigravity (Gemini) | ✦ Codex (GPT) |
| :--- | :--- | :--- |
| **Strengths** | Ultra-large context window, holistic architecture reasoning, clear human-facing synthesis, system-wide review | High execution fidelity, surgical multi-file edits, deep debugging, test-driven verification loops |
| **Default Role (`split`)** | **Planner & Reviewer (`planner`)**: clarifies requirements, authors bounded Specs (`files` + `acceptanceCriteria`), verifies outcomes | **Implementer (`implementer`)**: executes edits faithfully, runs tests, fixes failures, delivers concrete evidence |

---

## Core Engineering Guarantees

- **Zero Runtime Dependencies**: Pure Node.js built-ins + vanilla ES Modules—no bundler, no CDN, 100% offline-capable.
- **Zero Project-Directory Intrusion**: All state, ledgers, leases, attachments, and provider presets live under `~/.kilonova/`—**never writes hidden files into your repositories**; unbound solo projects exit hooks immediately with zero token cost.
- **Cross-Process Consistency & Reliable Cancellation**: PID-aware file locks and heartbeat leases ([src/file-lock.js](./src/file-lock.js)) prevent lost multi-process writes and coordinate Codex single-thread access; cross-instance cancellation distinguishes `cancelling` vs `cancelled` and genuinely interrupts running adapters.
- **Local-First Security**: HTTP `Host` / `Origin` / `Sec-Fetch-Site` DNS-rebinding & CSRF protection, `roomId` path-traversal guards, atomic `0o600` credential files, and automatic secret redaction (see [SECURITY.md](./SECURITY.md)).
- **100% Native Ecosystem Preserved**: Drives your installed `agy acp --stdio` and `codex app-server --stdio` directly—all existing Plugins, MCP servers, Skills, Rules, and logins keep working.

---

## Architecture

```mermaid
flowchart TB
    subgraph Clients["Symmetric Dual Clients + Optional Web Console"]
        AGY_UI["Antigravity Desktop\n(Native Plugin · Hooks · MCP App ui://kilonova/room-pane)"]
        CODEX_UI["Codex Desktop / CLI\n(Companion Pack · Hooks · MCP Client)"]
        WEB_UI["Kilonova Web UI\n(Standalone Chatroom · 3-Tab Observability Drawer)"]
    end

    subgraph Hub["Kilonova Local Shared Hub (Node.js 24 · Zero Dependencies)"]
        MCP["MCP stdio Server\n(9 Semantic Tools + paneOnly Fast Switch)"]
        HOOK["Isolated Hook Runner\n(SessionStart / PreInvocation / UserPrompt / Stop)"]
        HTTP["Local HTTP / SSE Server\n(Host/Origin Guard + Live Event Stream)"]
        CORE["SharedHub & Orchestrator\n(Dual-Channel · @all Barrier · Cross-Process Cancel)"]
        LOCK["File Lock & Heartbeat Lease\n(Cross-Process Txns + Codex Writer Coordination)"]
        STORE["Zero-Intrusion Store (~/.kilonova/)\n(Tail-Read JSONL · Ledger · Leases · 0o600 Providers)"]
        MCP <--> CORE
        HOOK <--> CORE
        HTTP <--> CORE
        CORE <--> LOCK
        CORE <--> STORE
    end

    subgraph Workers["Native Headless CLI Adapters"]
        AGY_CLI["Antigravity CLI\n(agy acp --stdio · Isolated Runtime)"]
        CODEX_CLI["Codex CLI\n(codex app-server --stdio · Shared Thread / Isolated Provider)"]
    end

    REPO["Target Project Workspace\n(Zero hidden files created)"]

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

## CLI & MCP Reference

<details>
<summary><b>CLI Subcommands, Flags & Environment Variables</b></summary>

```bash
kilonova [options]                                   # Launch standalone Web UI (aliases: knova, kn)
kilonova mcp [--data-dir <path>]                     # Start stdio MCP Server (with MCP App pane)
kilonova hook <agy|codex> <event> [options]          # Run incremental context / mirroring hook
kilonova install [antigravity|codex|all] [options]   # Dry-run, apply, or uninstall native plugins/configs
kilonova doctor [--data-dir <path>] [--json]         # Diagnose runtime, CLIs, plugins, hooks & data dir
kilonova export <roomId> [--out <file>] [--limit N]  # Export redacted Markdown room transcript
```

| Flag / Env Variable | Default | Description |
| :--- | :--- | :--- |
| `--port, -p` / `KILONOVA_PORT` | `3721` | Local HTTP / SSE server port |
| `--host` / `KILONOVA_HOST` | `127.0.0.1` | Host interface to bind |
| `--data-dir` / `KILONOVA_DATA_DIR` | `~/.kilonova` | Custom state directory |
| `--no-open` | `false` | Do not auto-open the browser on startup |
| `KILONOVA_AGY_BIN` / `KILONOVA_CODEX_BIN` | Auto-detected | Explicit paths to `agy` / `codex` binaries |
| `CODEX_HOME` | `~/.codex` | Custom Codex home respected by installer, doctor & adapter |

Supported hook events: `session-start` | `pre-invocation` | `user-prompt` | `stop`.

</details>

<details>
<summary><b>9 Semantic MCP Tools (kilonova mcp)</b></summary>

| Tool | Purpose |
| :--- | :--- |
| `kilonova_collaborate` | Launch or steer multi-round dual-star collaboration (`auto` / `agy` / `codex` / `all`, plus image attachments) |
| `kilonova_room_control` | Create/update/delete rooms, toggle modes/models/providers, targeted interrupt, inline approvals, paginate history & export sync |
| `kilonova_room_bind` | Bind or create a shared room and link native desktop session IDs |
| `kilonova_room_sync` | Fetch layered incremental context & live state (supports `paneOnly` fast room switching) |
| `kilonova_record_handoff` | Persist decisions, task status, handoffs, and test evidence into the shared ledger |
| `kilonova_lease_files` | Claim, release, or list advisory file leases with overlap conflict detection |
| `kilonova_delegate` | Run sync or async single-shot jobs (`implement` / `review` / `adversarial_review` / `plan` / `ask`) |
| `kilonova_job_status` | List room worker jobs or inspect a single job's output and changed files |
| `kilonova_job_cancel` | Cancel running worker jobs cleanly across processes (`cancelling` → `cancelled`) |

</details>

<details>
<summary><b>Local Storage Layout (~/.kilonova/)</b></summary>

```text
~/.kilonova/
├── rooms.json                     # Rooms, modes, models/providers & desktop/worker/relay session bindings
├── providers.json                 # Global custom API presets (0o600, masked in UI/MCP)
├── agy-host.json                  # Local Antigravity host connection cache (0o600)
├── provider-homes/                # Isolated per-provider CLI runtime homes
└── rooms/
    └── <roomId>/
        ├── messages.jsonl         # Conversation, tool & approval log (tail-chunk readable)
        ├── summary.md             # Collaboration summary
        ├── sync-snapshot.json     # Workspace diff baseline snapshot
        ├── ledger.json            # Decisions, tasks, handoffs & per-client cursors
        ├── leases.json            # Advisory file leases (auto-pruned by TTL)
        ├── jobs.json              # Background worker jobs & cancel requests
        └── attachments/           # Room-private image attachments
```

Resume native solo CLI sessions anytime: `agy --conversation <agySessionId>` / `codex resume <codexSessionId>`.

</details>

<details>
<summary><b>Troubleshooting</b></summary>

- **Quick environment check**: Run `node bin/kilonova.js doctor` to inspect Node.js version, CLI binaries, plugins/hooks, and data directory health.
- **`Authentication required` or expired CLI login?** By default Kilonova reuses your native CLI logins—sign in once via `agy` or `codex`, or switch a room to a custom API provider in the **Settings** dialog.
- **Node.js & `node:sqlite` support**: Supports Node.js `>= 22.0.0` (Node 24 LTS recommended). Desktop parent-conversation lookup uses built-in `node:sqlite` when available and gracefully falls back to the local host API on older Node 22 patch releases.
- **Impact on unrelated solo projects?** None—hooks exit immediately (`exitCode: 0`, empty stdout) in unbound directories.

</details>

---

## Development, Security & Contributing

- Release notes: [CHANGELOG.md](./CHANGELOG.md) · Security policy: [SECURITY.md](./SECURITY.md) · Contributing guide: [CONTRIBUTING.md](./CONTRIBUTING.md)

```bash
# Run the full Node.js test suite (concurrency, security, installer, MCP, hooks, providers, adapters)
npm test
```

Released under the [MIT License](./LICENSE).
