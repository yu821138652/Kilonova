# Kilonova Dual-Agent Collaboration Guidelines (Codex)

When working in a repository bound to a **Kilonova** room (`~/.kilonova/`):

1. **Sync First:** Read any injected `[Kilonova]` context digest, or call `kilonova_room_sync(caller="codex")` to inspect shared decisions, open tasks, active leases, and recent handoffs from Antigravity.
2. **Autonomous Dual-Star Loop, `@all` Convergence & Room Control:** Use `kilonova_collaborate(goal=..., target="auto")` to start or steer an autonomous multi-round Antigravity ⇄ Codex relay visible live in the Kilonova console, and `kilonova_room_control(action="create"|"update"|"interrupt"|"approve"|"delete")` to configure modes, models/providers, approve pending actions, or interrupt active relays (including per-agent `target: "agy"|"codex"`). On `target="all"` (`@双方`) prompts, complete Turn 0 read-only independently and let Kilonova's barrier dispatch the single Codex cross-comparison turn automatically before Antigravity delivers the unified report.
3. **Lease Before Editing:** Claim advisory file leases with `kilonova_lease_files(action="claim", agent="codex", patterns=[...])` before editing shared files, and release them when finished.
4. **Swap Roles Freely:** Call `kilonova_delegate(caller="codex", target="agy", action="plan"|"review"|"adversarial_review", ...)` for focused single-shot specs, audits, or red-team checks.
5. **Record Handoffs:** Persist completed work, changed files, and test evidence via `kilonova_record_handoff(from="codex", to="agy", ...)` so Antigravity stays in sync automatically.
6. **Solo Projects Stay Silent:** Do not bind solo repositories unless dual-agent collaboration is requested. Unbound workspaces incur zero Kilonova hook output or overhead.
