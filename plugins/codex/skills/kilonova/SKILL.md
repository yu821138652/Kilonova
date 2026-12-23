---
name: kilonova
description: >-
  Use this skill when collaborating with Antigravity via Kilonova from Codex:
  launching or steering autonomous multi-round dual-star collaboration, managing
  shared room controls, syncing shared specs and ledger state, claiming advisory
  file leases before editing, delegating architecture planning or adversarial
  reviews to Antigravity, and recording structured handoffs.
---

# Kilonova — Codex <-> Antigravity Collaboration Playbook

Kilonova lets Codex Desktop and Antigravity Desktop collaborate symmetrically
over a shared local hub in `~/.kilonova/`. You can act as the **implementer**
executing Antigravity's specs, take over as the **primary host** delegating
planning/reviews to Antigravity, or kick off a full **autonomous multi-round
dual-star collaboration loop**.

## Session Binding & Multi-Room Discipline

- When binding or creating a room (`kilonova_room_bind` or `kilonova_room_control(action="create")`), pass your current Codex `session_id` / thread ID as `codexSessionId` if known.
- Always pass the explicit `roomId` returned by `kilonova_room_bind` (or injected by Kilonova hooks) on all subsequent MCP calls so multi-room repositories never cross-talk.
- Use `kilonova_room_control({ action: "bind_session", roomId, client: "codex", sessionId, force: true })` to explicitly rebind a desktop thread to a room.

## Core Workflow

### 1. Launch or Steer Autonomous Dual-Star Collaboration (`kilonova_collaborate`)

When a task benefits from autonomous multi-turn Antigravity ⇄ Codex planning,
implementation, and review with full live visibility in the Kilonova console,
call `kilonova_collaborate`:

```json
{
  "projectPath": "<abs-repo-path>",
  "goal": "Refactor session storage and verify concurrency edge cases",
  "target": "auto",
  "mode": "queue",
  "maxRelayTurns": 6
}
```

- Pass `"mode": "interrupt"` with a corrective `goal` to steer an active loop.
- When the user uses `target: "all"` (`@双方`), both agents run Turn 0 independently in read-only mode; after both finish, Kilonova automatically triggers a single Codex cross-comparison & verification turn, followed by Antigravity's review and final unified report (unless the user explicitly forbids discussion).
- Use `kilonova_room_control` to create/update rooms (`roleMode`: `"split"` | `"dual-write"`,
  `permissionMode`: `"sandbox-approve"` | `"full-auto"`, `maxRelayTurns`, models, reasoning effort, and per-room API providers),
  interrupt active relays (`"action": "interrupt"`, optional `"target": "all"|"agy"|"codex"`), or resolve pending approvals
  (`"action": "approve"`, `"approvalId"`, `"decision": "allow"|"deny"`).

### 2. Sync Antigravity Specs & Shared Ledger

- For bound workspaces, Codex hooks (`SessionStart` / `UserPromptSubmit`)
  automatically inject compact unseen room updates into your context.
- To pull a fresh digest or bind a new collaborative workspace:
  - `kilonova_room_sync({ "projectPath": "<abs-repo-path>", "caller": "codex" })`
  - Pass `"includeFullMessages": true` only if you need verbatim message history.
  - To start collaboration on an unbound repo: `kilonova_room_bind({ "projectPath": "<abs-repo-path>", "caller": "codex" })` (pass `"createNew": true` to create a separate topic room for the same project).

### 3. Claim Advisory File Leases Before Editing (`kilonova_lease_files`)

Before modifying files in a shared room, call `kilonova_lease_files` to claim an
advisory lease so Antigravity knows which paths you own and detects overlap
early:

```json
{
  "projectPath": "<abs-repo-path>",
  "action": "claim",
  "agent": "codex",
  "patterns": ["src/auth/**", "test/auth.test.js"],
  "reason": "Implementing token refresh lock"
}
```

If conflicts are returned, inspect the active lease before editing. Release your
lease when done (`"action": "release"`).

### 4. Delegate Planning or Adversarial Review to Antigravity (`kilonova_delegate`)

For single-shot delegation when acting as primary host — or when you want an
independent second pair of eyes — delegate to Antigravity via `kilonova_delegate`:

```json
{
  "projectPath": "<abs-repo-path>",
  "caller": "codex",
  "target": "agy",
  "action": "adversarial_review",
  "prompt": "Challenge assumptions, edge cases, and concurrency hazards in src/auth/refresh.js.",
  "files": ["src/auth/refresh.js", "test/auth.test.js"],
  "acceptanceCriteria": ["Identify concrete failure modes with line references"]
}
```

Supported actions for `target: "agy"`:
- `"plan"` — architecture & bounded implementation plan
- `"review"` — structured code review
- `"adversarial_review"` — red-team edge-case, race-condition, and security audit
- `"ask"` — targeted technical question

Use `kilonova_job_status` / `kilonova_job_cancel` when running with `"async": true`.

### 5. Log Structured Handoffs After Every Milestone (`kilonova_record_handoff`)

When implementation, testing, or review finishes, call `kilonova_record_handoff`
to record the outcome in the shared ledger so Antigravity picks it up
automatically:

```json
{
  "projectPath": "<abs-repo-path>",
  "from": "codex",
  "to": "agy",
  "summary": "Implemented refresh single-flight lock and added concurrency tests.",
  "task": {
    "title": "Implement refresh single-flight lock",
    "status": "done",
    "owner": "codex",
    "evidence": "node --test test/auth.test.js (12/12 passing)"
  },
  "changedFiles": ["src/auth/refresh.js", "test/auth.test.js"],
  "testEvidence": "12/12 passing in node --test"
}
```

## Multi-Project Isolation

Unbound repositories stay 100% solo: Kilonova hooks stay completely silent and
never create files inside your workspace directory.
