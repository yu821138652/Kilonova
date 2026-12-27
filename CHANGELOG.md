# Changelog

All notable changes to **Kilonova** are documented in this file.

## [1.3.0] — 2026-12-27

### Added
- **Interactive Line-by-Line Diff Review & One-Click Send-Back (`public/diff-review.js`)**:
  - Added a zero-dependency universal ESM diff parser & prompt builder (`parseUnifiedDiff`, `formatLineRef`, `extractSnippetFromParsed`, `formatDiffReviewPrompt`) supporting Git unified diffs and non-Git workspace notices in both Chinese and English.
  - Added `kilonova_room_control(action="get_diff")` in the MCP server and `SharedHub.getRoomDiff()`.
  - Upgraded both the Antigravity MCP side pane (`public/mcp-app.html`) and standalone Web Console (`public/index.html`, `public/app.js`) with clickable diff lines, `Shift+Click` / range-picker multi-line selection, inline comment editing, and a batch review bar to send or interrupt-steer structured review feedback back to the agents in one click.
- **Automatic Quota & Rate-Limit Provider Failover**:
  - Added `isQuotaOrRateLimitError()` in `src/providers.js` to detect HTTP `429`, `RESOURCE_EXHAUSTED`, `insufficient_quota`, and Chinese/English quota exhaustion errors while ignoring cancellations and regular errors.
  - Added per-room `agyFallbackProviderId` and `codexFallbackProviderId` persistence (`src/store.js`, `src/hub.js`, `src/server.js`, `src/mcp/server.js`) and UI selectors in both MCP Settings and Web Settings.
  - Both live relay turns (`RoomSession._executeTask`) and delegated worker jobs (`SharedHub.startJob`) automatically switch to the configured backup provider on quota exhaustion, replay room history seamlessly, emit a failover notice, and complete the turn without manual intervention.
- **Web Console Autonomous Mode & Settings Polish**:
  - Added the **`✦ 自动协同` (`auto`)** route target pill (and Diff send-back option) to the standalone Web Console composer alongside `@Antigravity`, `@Codex`, and `@双方`.
  - Added a dedicated **`⚙ 设置`** modal in the Web Console for managing per-room primary providers, quota auto-failover backup providers, and connection tests.

### Fixed
- Fixed a typo in `public/app.js` where the Web Console folder picker button called `apiJson` instead of `apiFetch`.
- Ensured deleting a custom provider automatically clears any room's `agyFallbackProviderId` / `codexFallbackProviderId` references pointing to it.

## [1.2.0] — 2026-12-24

### Added
- **Parallel Dual-Star Convergence (`@all` / `@双方`) & Swarm Split**:
  - Real human target (`@all`, `@auto`, `@agy`, `@codex`) is now preserved in turn prompts so both agents know when they are running in parallel.
  - `@all` first-round turns run independently in read-only `planner` mode, wait for both participants via a barrier, and automatically trigger a single Codex cross-comparison turn followed by Antigravity review and a single unified report (skipped automatically when the user explicitly forbids discussion).
  - Documented and wired Swarm-style parallel implementation workflow (`kilonova_lease_files` disjoint claims + async `kilonova_delegate` + combined review).
- **Per-Room Official vs Custom API Providers (`src/providers.js`)**:
  - Global provider presets stored in `~/.kilonova/providers.json` (`0o600`), with masked keys in UI/MCP and automatic secret redaction in outputs/logs.
  - Isolated per-provider CLI runtimes for Antigravity (`--app-data-dir` / `--cli_dir_name` + env) and Codex (`CODEX_HOME` + `-c model_provider=...`) with zero global login pollution and zero project-directory files.
  - Live remote model probing, custom model IDs, and per-room model + reasoning effort selection.
- **CLI Utilities (`kilonova doctor` & `kilonova export`)**:
  - `kilonova doctor [--json]` checks Node.js version, CLI discovery, Antigravity plugin & Codex config/hooks integrity, and `~/.kilonova/` health/stale locks.
  - `kilonova export <roomId> [--out <file>] [--limit <n>]` exports structured Markdown room transcripts with stored API keys automatically redacted.
- **Cross-Process Concurrency & Lease Infrastructure (`src/file-lock.js`)**:
  - Shared PID-aware exclusive file lock and heartbeat process lease covering `rooms.json`, per-room JSON state (`ledger.json`, `leases.json`, `jobs.json`, `sync-snapshot.json`), `providers.json`, and cross-process Codex single-thread writer coordination.
- **Open-Source Release Infrastructure**:
  - Explicit `package.json` `files` allowlist and metadata, `.gitattributes` line-ending policy, `SECURITY.md`, `CONTRIBUTING.md`, and multi-platform GitHub Actions CI (Linux / macOS / Windows × Node 22 & 24).

### Changed & Improved
- **Instant Room Switching, Workspace Grouping & Composer Polish**:
  - Added `paneOnly` lightweight sync path in `kilonova_room_sync` so room switches and background polling no longer block on full workspace Git diffs or remote model probes.
  - Manual room clicks preempt background polling immediately, discard superseded out-of-order responses, remember per-room scroll positions, preserve per-room draft text, and offer inline retry on failure.
  - Grouped rooms by project in activity order with disambiguated names, collapsed room summaries, active/pending-approval/unread indicators, and on-demand pagination for earlier history.
  - Added one-click **Resend (`重发`)** and **Edit (`修改`)** actions on the latest human prompt in both the MCP App pane and standalone Web UI (restoring text, route target, and attached images without clearing drafts on resend).
- **Dual-Channel Parallelism & Targeted Interrupt** (carried from v1.1.0):
  - Independent `agy` / `codex` queues and active turns, targeted per-agent interrupt, and full-length collapsible messages.
- **Desktop Session Identity & Bidirectional 1-on-1 Mirroring**:
  - Deterministic `desktopId` / `workerId` / `relayId` separation prevents cross-talk across multi-room workspaces and avoids duplicate Codex desktop threads.
  - Bidirectional `PreInvocation` / `UserPromptSubmit` / `Stop` mirroring with `KILONOVA_INTERNAL_CHILD=1` loop prevention and `/btw` / `/side` exclusion.
- **Performance**:
  - Tail-chunk reading for `RoomStore.getMessages(roomId, { limit })` avoids full-file parsing on long histories.
  - Workspace diff expansion capped at 100 changed files per sync to protect large dirty repositories.

### Fixed
- **Cross-Process Data Loss**: Eliminated lost rooms and lost ledger/lease/job/cursor updates under concurrent multi-process writes.
- **Cross-Instance Job Cancellation**: Distinguished `cancelling` vs `cancelled` states, polled cancellation requests inside worker loops so adapters receive real `interrupt()`, and prevented stale completions from overwriting cancelled jobs back to `done`.
- **Web Server Wiring & Lifecycle**: Reused `hub.orchestrator` in `src/server.js` (preserving Codex writer coordination), routed `DELETE /api/rooms/:id` through `hub.deleteRoom()`, and added `messages.jsonl` watching to Web SSE pollers.
- **Security Hardening**:
  - Added `Host`, `Origin`, and `Sec-Fetch-Site` validation to the local HTTP server (`127.0.0.1`) to block DNS rebinding and cross-origin CSRF.
  - Added `assertSafeRoomId()` path-traversal guards in `RoomStore.getRoomDir()`.
  - Hardened `agy-host.json` writes to atomic `0o600` permissions.
  - Switched macOS folder picker (`src/folder-picker.js`) to `osascript` `on run argv` parameter passing.
- **Installer Reliability**: Preflight-validated all Codex config files before writing, added rollback on partial write failure, and preserved original pre-Kilonova `.bak` backups across updates and uninstalls.
- **Encoding & Streaming**: Fixed 6 UTF-8 mojibake strings in `src/hub.js` and switched CLI probe output parsing in `src/cli-detect.js` to `StringDecoder('utf8')`.

## [1.0.0] — 2026-12-13

- Initial open-source release with Antigravity built-in Swarm MCP App (`ui://kilonova/room-pane`), symmetric Antigravity & Codex native plugins/hooks, Shared Hub (ledger, advisory file leases, async semantic jobs), standalone Web UI, and zero runtime dependencies.
