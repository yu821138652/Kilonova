---
name: kilonova
description: >-
  Use this skill when collaborating with Codex via Kilonova: launching autonomous
  Swarm-style multi-round Antigravity <-> Codex collaboration, managing rooms and
  live controls, binding or syncing shared room state, writing bounded specs,
  delegating single-shot coding or adversarial reviews, managing advisory file
  leases, or recording handoffs.
---

# Kilonova — Antigravity <-> Codex Collaboration Playbook

Kilonova connects Antigravity Desktop and Codex Desktop through a shared local hub
under `~/.kilonova/` with **zero files written into your project repository** and
**zero interference on unbound solo projects**.

## Choosing the Right Collaboration Mode

- **Autonomous Multi-Round Swarm Collaboration (`kilonova_collaborate`)**:
  Use when the user wants Antigravity and Codex to autonomously divide labor,
  pass the baton back and forth across multiple turns (`Antigravity -> @codex -> @agy -> done`),
  and watch the live transparent dialogue, tool capsules, and approval cards inside
  the **Kilonova** sidebar / **Kilonova Room** side pane (like `/swarm`).
  - When `target: "all"` (`@双方`) is used, both agents run Turn 0 independently in read-only mode; once both complete, Kilonova's barrier automatically triggers a single Codex cross-comparison turn followed by Antigravity's review and final unified report (unless the user explicitly forbids discussion).
- **Swarm Parallel Split (`kilonova_lease_files` + async `kilonova_delegate`)**:
  In `dual-write` mode when work divides cleanly into disjoint files, claim separate leases for `agy` and `codex`, verify zero conflicts, launch `kilonova_delegate(..., async: true, files: [...])` for Codex while implementing your own disjoint slice in parallel, wait via `kilonova_job_status`, review the combined diff/tests, and release leases before reporting.
- **Single-Shot Sub-Task Delegation (`kilonova_delegate`)**:
  Use when you want to stay the single primary driver and dispatch one bounded
  coding (`implement`), `review`, `adversarial_review`, `plan`, or `ask` worker job
  to Codex.

## Golden Division of Labor (Symmetric Master-Slave Swap)

- **Antigravity excels at:** architecture discovery, cross-file analysis, crisp
  bounded specifications, UX/product reasoning, and adversarial reviews.
- **Codex excels at:** focused multi-file implementation, surgical refactors,
  test execution, and verification.
- Either agent can act as the **primary host** and swap roles at any time through
  the same shared room ledger, advisory leases, and MCP tools.

## Session Binding & Multi-Room Discipline (Important!)

A single repository can host multiple topic-specific Kilonova rooms at once. To prevent cross-talk between conversations:
- Whenever creating or binding a room (`kilonova_room_bind` or `kilonova_room_control(action="create")`), **ALWAYS pass your current Antigravity `Conversation ID` as `agySessionId`**.
- Save the returned `roomId` and **ALWAYS pass explicit `roomId`** on every subsequent `kilonova_room_sync`, `kilonova_delegate`, `kilonova_collaborate`, `kilonova_room_control`, `kilonova_lease_files`, and `kilonova_record_handoff` call.
- To bind or rebind a room to a specific desktop conversation later, call `kilonova_room_control({ action: "bind_session", roomId, client: "agy", sessionId: "<conversation-id>", force: true })`.

## Core Workflow

### 1. Launch Autonomous Dual-Star Collaboration (`kilonova_collaborate`)

When the user gives a project goal and wants Antigravity and Codex to collaborate
autonomously with live visibility in the Kilonova pane, call `kilonova_collaborate`:

```json
{
  "projectPath": "<abs-repo-path>",
  "goal": "Design and implement rate-limiting middleware with full unit tests",
  "target": "auto",
  "mode": "queue",
  "maxRelayTurns": 6
}
```

- `target: "auto"` (default) lets Antigravity inspect the codebase, write a crisp
  bounded Spec, and immediately pass `@codex` to implement and verify — looping
  until verified or concluded.
- To steer or interrupt an in-flight collaboration loop, pass `"mode": "interrupt"`
  with a corrective `goal` (or use `kilonova_room_control`).
- `kilonova_collaborate` starts asynchronously and returns immediately. Right after calling it, invoke `kilonova_room_sync({ roomId, advanceCursor: false, includeFullMessages: true })` so Antigravity auto-opens the right-hand **Kilonova** side pane (`aux_pane`) and streams live progress.

### 2. Manage Rooms & Live Controls (`kilonova_room_control`)

Use `kilonova_room_control` to create, configure, approve, interrupt, or delete rooms:

- **Create room (supports multiple rooms per project):** `{ "action": "create", "projectPath": "<abs-repo-path>", "name": "My Topic", "roleMode": "split", "permissionMode": "sandbox-approve", "maxRelayTurns": 6 }` — always creates a distinct new room even if `projectPath` already has other rooms.
- **Update room settings:** `{ "action": "update", "roomId": "<id>", "roleMode": "split"|"dual-write", "permissionMode": "sandbox-approve"|"full-auto", "maxRelayTurns": 8, "agyModel": "...", "codexModel": "...", "agyEffort": "high", "codexEffort": "high", "agyProviderId": "...", "codexProviderId": "..." }`
- **Interrupt active relay / jobs (supports targeted per-agent stop):** `{ "action": "interrupt", "roomId": "<id>", "target": "all"|"agy"|"codex" }`
- **Approve or deny pending command:** `{ "action": "approve", "roomId": "<id>", "approvalId": "<approvalId>", "decision": "allow"|"deny" }`
- **Delete room:** `{ "action": "delete", "roomId": "<id>" }`

### 3. Bind or Sync the Shared Room

- **Bind workspace:** call `kilonova_room_bind({ "projectPath": "<abs-repo-path>", "caller": "agy" })`
  to attach/create the shared room in `~/.kilonova/` (pass `"createNew": true` to create a fresh room for a new topic/conversation on the same project).
- **Open & sync the side pane (`aux_pane`):** `kilonova_room_sync` is the dedicated Kilonova side-pane entrypoint. Immediately after `kilonova_room_bind`, `kilonova_collaborate`, or `kilonova_delegate(..., async: true)`, call:
  ```json
  { "roomId": "<roomId>", "advanceCursor": false, "includeFullMessages": true }
  ```
  so Antigravity automatically opens/updates the right-hand **Kilonova** side pane without cluttering the chat stream with inline iframes.
- **Incremental sync:** Lifecycle hooks (`SessionStart` / `PreInvocation`)
  automatically inject compact unseen updates for bound workspaces. Pass `"caller": "agy"` to `kilonova_room_sync` when you want to advance your read cursor.

### 4. Write Crisp, Bounded Specs for Single-Shot Delegation (`kilonova_delegate`)

GPT/Codex models become defensive or over-cautious when prompts are vague or
open-ended. Before calling `kilonova_delegate(target="codex", action="implement")`,
always narrow the blast radius:

- State the exact **goal** and non-goals in 2–4 bullets.
- List the exact **allowed files** (`files: ["src/foo.js", "test/foo.test.js"]`).
- Provide concrete, verifiable **acceptanceCriteria** (`["npm test passes", ...]`).
- Mention any active decisions or invariants from the room ledger.

```json
{
  "projectPath": "<abs-repo-path>",
  "caller": "agy",
  "target": "codex",
  "action": "implement",
  "prompt": "Implement ...",
  "files": ["src/example.js", "test/example.test.js"],
  "acceptanceCriteria": ["Unit tests pass", "Zero external dependencies"],
  "async": true
}
```

- Prefer `"async": true` for interactive delegation, and immediately call `kilonova_room_sync({ roomId, advanceCursor: false, includeFullMessages: true })` so the user sees both your outgoing instruction (`Antigravity → Codex`) and Codex's live streaming progress in the side pane.
- Use `"action": "review"` or `"action": "adversarial_review"` for independent
  code audits and red-team edge-case checks.
- Monitor or cancel background jobs with `kilonova_job_status` / `kilonova_job_cancel`.

### 5. Coordinate Parallel Edits with Advisory File Leases (`kilonova_lease_files`)

Before editing files that Codex may also touch, call `kilonova_lease_files` to
claim an advisory lease and check for conflicts:

```json
{
  "projectPath": "<abs-repo-path>",
  "action": "claim",
  "agent": "agy",
  "patterns": ["src/api/**"],
  "reason": "Refactoring route validation"
}
```

Always release leases once your edits finish (`"action": "release"`).

### 6. Persist Decisions, Tasks, and Handoffs (`kilonova_record_handoff`)

After completing a milestone, design decision, or review, call
`kilonova_record_handoff` so Codex Desktop receives the structured update on its
very next prompt:

```json
{
  "projectPath": "<abs-repo-path>",
  "from": "agy",
  "to": "codex",
  "summary": "Spec finalized for auth token refresh; ready for implementation.",
  "decision": {
    "title": "Token rotation window",
    "summary": "Refresh tokens rotate 60s before expiry with single-flight lock."
  },
  "task": {
    "title": "Implement refresh single-flight lock",
    "status": "open",
    "owner": "codex"
  },
  "changedFiles": [],
  "testEvidence": "Spec verified against existing auth tests"
}
```

## Solo Project Rule

Do **not** bind a workspace unless the user intends to collaborate across
Antigravity and Codex. Unbound workspaces stay completely untouched and incur
zero hook output or token overhead.
