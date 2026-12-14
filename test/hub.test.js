import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  SharedHub,
  createSharedHub,
  isPathWithin,
  normalizeProjectPath,
  patternsOverlap,
} from '../src/hub.js';
import { createKilonovaServer } from '../src/server.js';

class MockWorkerAdapter extends EventEmitter {
  constructor(agent, options, handler) {
    super();
    this.agent = agent;
    this.options = options;
    this.roleMode = options.roleMode;
    this.permissionMode = options.permissionMode;
    this.sessionId = options.sessionId || `sess_${agent}_hub`;
    this.roomName = options.roomName || null;
    this.handler = handler;
    this.calls = [];
    this._abort = null;
  }

  async start() {
    this.emit('session_info', { agent: this.agent, sessionId: this.sessionId });
    return { sessionId: this.sessionId };
  }

  async updateConfig({ roleMode, permissionMode }) {
    if (roleMode) this.roleMode = roleMode;
    if (permissionMode) this.permissionMode = permissionMode;
  }

  async sendTurn({ turnId, text, systemContext }) {
    this.calls.push({ turnId, text, systemContext, roleMode: this.roleMode, permissionMode: this.permissionMode });
    try {
      const res = await this.handler(this, { turnId, text, systemContext });
      return {
        text: res?.text ?? '',
        sessionId: res?.sessionId ?? this.sessionId,
        aborted: Boolean(res?.aborted),
      };
    } finally {
      this._abort = null;
    }
  }

  async interrupt() {
    if (this._abort) this._abort();
  }

  async respondApproval() {}

  async dispose() {
    this.removeAllListeners();
  }
}

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function httpJson(baseUrl, pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('path matching and glob overlap helpers handle nested rooms and wildcards', () => {
  const root = path.join(os.tmpdir(), 'kilonova-path-root');
  const child = path.join(root, 'packages', 'core');
  const sibling = path.join(os.tmpdir(), 'kilonova-path-root-other');

  assert.equal(isPathWithin(root, root), true);
  assert.equal(isPathWithin(child, root), true);
  assert.equal(isPathWithin(sibling, root), false);
  if (process.platform === 'win32') {
    assert.equal(
      normalizeProjectPath(root.toUpperCase()),
      normalizeProjectPath(root.toLowerCase()),
    );
  }

  assert.equal(patternsOverlap('src/hub.js', 'src/hub.js'), true);
  assert.equal(patternsOverlap('src/mcp/**', 'src/mcp/server.js'), true);
  assert.equal(patternsOverlap('src/mcp/*.js', 'src/mcp/server.js'), true);
  assert.equal(patternsOverlap('src/mcp/*.js', 'src/hub.js'), false);
  assert.equal(patternsOverlap('src/hooks', 'src/hooks/runner.js'), true);
  assert.equal(patternsOverlap('src/hooks/*.js', 'src/hooks/sub/*.js'), true);
});

test('SharedHub binds rooms by exact path, child subdir, and prefers deepest nested room', async () => {
  const dataDir = await makeTempDir('kn-hub-bind-data-');
  const monoDir = await makeTempDir('kn-hub-mono-');
  const subDir = path.join(monoDir, 'apps', 'web');
  const deeperDir = path.join(subDir, 'src');
  const unrelatedDir = await makeTempDir('kn-hub-other-');
  await fs.mkdir(deeperDir, { recursive: true });

  const hub = createSharedHub({ dataDir });
  try {
    const first = await hub.bindRoom({ projectPath: monoDir, name: 'Monorepo' });
    assert.equal(first.created, true);

    // Re-binding same path returns existing room by default
    const again = await hub.bindRoom({ projectPath: monoDir });
    assert.equal(again.created, false);
    assert.equal(again.room.id, first.room.id);

    // Passing createNew: true creates a distinct room for the same projectPath
    const secondSamePath = await hub.bindRoom({ projectPath: monoDir, name: 'Monorepo Topic 2', createNew: true });
    assert.equal(secondSamePath.created, true);
    assert.notEqual(secondSamePath.room.id, first.room.id);
    assert.equal(secondSamePath.room.name, 'Monorepo Topic 2');

    // Child directory resolves to parent room (most recently updated matching room)
    const foundFromChild = await hub.findRoomByPath(deeperDir);
    assert.ok(foundFromChild?.id === first.room.id || foundFromChild?.id === secondSamePath.room.id);

    // Binding a nested room makes deeperDir match the more specific room
    const nested = await hub.bindRoom({ projectPath: subDir, name: 'Web App' });
    assert.equal(nested.created, true);
    const foundDeepest = await hub.findRoomByPath(deeperDir);
    assert.equal(foundDeepest?.id, nested.room.id);

    // Unbound directory returns null (strict isolation!)
    const missing = await hub.findRoomByPath(unrelatedDir);
    assert.equal(missing, null);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(monoDir, { recursive: true, force: true });
    await fs.rm(unrelatedDir, { recursive: true, force: true });
  }
});

test('SharedHub layered ledger records decisions, tasks, handoffs, and incremental cursors', async () => {
  const dataDir = await makeTempDir('kn-hub-ledger-data-');
  const projDir = await makeTempDir('kn-hub-ledger-proj-');
  const hub = createSharedHub({ dataDir });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Ledger Room' });

    await hub.recordDecision(room.id, {
      title: 'Zero external deps',
      summary: 'Use Node 24 built-ins only',
      author: 'agy',
    });

    const t1 = await hub.upsertTask(room.id, {
      title: 'Implement MCP server',
      status: 'in_progress',
      owner: 'codex',
    });
    assert.equal(t1.task.status, 'in_progress');

    // Update existing task by title
    const t1Done = await hub.upsertTask(room.id, {
      title: 'Implement MCP server',
      status: 'done',
      evidence: '8/8 tests pass',
    });
    assert.equal(t1Done.task.id, t1.task.id);
    assert.equal(t1Done.task.status, 'done');

    await hub.recordHandoff(room.id, {
      from: 'agy',
      to: 'codex',
      summary: 'Spec approved for hub.js',
      changedFiles: ['src/hub.js'],
      testEvidence: 'pending',
      task: { title: 'Write hub tests', status: 'open', owner: 'codex' },
    });

    // First sync for codex sees updates & advances cursor
    const ctx1 = await hub.getIncrementalContext(room.id, 'codex', { advanceCursor: true, includeDiff: false });
    assert.equal(ctx1.hasUpdates, true);
    assert.equal(ctx1.decisions.length, 1);
    assert.equal(ctx1.openTasks.length, 1);
    assert.equal(ctx1.openTasks[0].title, 'Write hub tests');
    assert.equal(ctx1.recentHandoffs.length, 1);
    assert.equal(ctx1.unseenCount, 1);
    assert.ok(ctx1.markdown.includes('Zero external deps'));

    // Second sync for codex with no new mutations sees 0 unseen messages & hasUpdates false
    const ctx2 = await hub.getIncrementalContext(room.id, 'codex', { advanceCursor: true, includeDiff: false });
    assert.equal(ctx2.unseenCount, 0);
    assert.equal(ctx2.hasUpdates, false);

    // Agy has its own independent cursor and still sees the unseen message!
    const ctxAgy = await hub.getIncrementalContext(room.id, 'agy', { advanceCursor: false, includeDiff: false });
    assert.equal(ctxAgy.unseenCount, 1);
    assert.equal(ctxAgy.hasUpdates, true);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('SharedHub advisory file leases detect cross-agent conflicts and auto-prune expired TTLs', async () => {
  const dataDir = await makeTempDir('kn-hub-lease-data-');
  const projDir = await makeTempDir('kn-hub-lease-proj-');
  const hub = createSharedHub({ dataDir });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Lease Room' });

    const c1 = await hub.claimLease(room.id, {
      agent: 'codex',
      patterns: ['src/hub.js', 'src/mcp/**'],
      reason: 'Implementing v0.2 hub',
      ttlMs: 60_000,
    });
    assert.equal(c1.conflicts.length, 0);
    assert.equal(c1.leases.length, 1);

    // Agy claiming an overlapping file reports a conflict
    const c2 = await hub.claimLease(room.id, {
      agent: 'agy',
      patterns: ['src/mcp/server.js'],
      reason: 'Reviewing MCP',
      ttlMs: 60_000,
    });
    assert.equal(c2.conflicts.length, 1);
    assert.equal(c2.conflicts[0].lease.agent, 'codex');

    // Release codex's lease
    const rel = await hub.releaseLease(room.id, { agent: 'codex', leaseId: c1.lease.id });
    assert.equal(rel.releasedCount, 1);

    const conflictsAfter = await hub.checkLeaseConflicts(room.id, {
      agent: 'agy',
      paths: ['src/mcp/server.js'],
    });
    assert.equal(conflictsAfter.length, 0);

    // Manually write an already-expired lease and verify listLeases prunes it
    await hub.store.writeLeases(room.id, {
      version: 1,
      leases: [
        ...rel.leases,
        {
          id: 'lease_expired',
          roomId: room.id,
          agent: 'codex',
          patterns: ['expired.js'],
          reason: 'old',
          createdAt: new Date(Date.now() - 10_000).toISOString(),
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      ],
    });
    const pruned = await hub.listLeases(room.id);
    assert.equal(pruned.some((l) => l.id === 'lease_expired'), false);
    assert.equal(pruned.length, 1);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('SharedHub worker jobs support sync implement/adversarial_review and async cancel', async () => {
  const dataDir = await makeTempDir('kn-hub-job-data-');
  const projDir = await makeTempDir('kn-hub-job-proj-');

  const adaptersCreated = [];
  let slowStarted;
  const slowStartedPromise = new Promise((r) => { slowStarted = r; });

  const hub = new SharedHub({
    dataDir,
    adapterFactories: {
      codex: (opts) => {
        const adapter = new MockWorkerAdapter('codex', opts, async (self, { turnId, text }) => {
          if (text.includes('LONG_ASYNC')) {
            return new Promise((resolve) => {
              self.emit('text_delta', { turnId, delta: 'Streaming progress...' });
              self.emit('thought_delta', { turnId, delta: 'Inspecting the workspace.' });
              self.emit('tool_event', {
                turnId,
                toolId: 'tool_async_progress',
                name: 'workspace_check',
                status: 'running',
                summary: 'Checking workspace',
              });
              self._abort = () => resolve({ text: 'partial', aborted: true });
              slowStarted();
            });
          }
          self.emit('text_delta', { turnId, delta: 'Implemented widget & passed tests.' });
          return { text: 'Implemented widget & passed tests.', sessionId: 'codex_job_sess', aborted: false };
        });
        adaptersCreated.push(adapter);
        return adapter;
      },
      agy: (opts) => {
        const adapter = new MockWorkerAdapter('agy', opts, async (self, { turnId, systemContext }) => {
          assert.ok(systemContext.includes('Adversarial Red-Team Reviewer'));
          self.emit('text_delta', { turnId, delta: 'High finding: validate input.' });
          return { text: 'High finding: validate input.', sessionId: 'agy_job_sess', aborted: false };
        });
        adaptersCreated.push(adapter);
        return adapter;
      },
    },
  });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Worker Room' });

    // 1. Synchronous implement job on codex
    const { job: implJob } = await hub.startJob(room.id, {
      caller: 'agy',
      target: 'codex',
      action: 'implement',
      prompt: 'Build the widget module',
      files: ['src/widget.js'],
      acceptanceCriteria: ['Exports createWidget()', 'Tests pass'],
    });
    assert.equal(implJob.status, 'done');
    assert.equal(implJob.output, 'Implemented widget & passed tests.');
    assert.equal(implJob.sessionId, 'codex_job_sess');
    assert.equal(adaptersCreated[0].roomName, 'Worker Room');
    assert.ok(adaptersCreated[0].calls[0].text.includes('src/widget.js'));
    assert.ok(adaptersCreated[0].calls[0].text.includes('Exports createWidget()'));
    const messagesAfterDone = await hub.store.getMessages(room.id);
    assert.ok(messagesAfterDone.some((m) => m.meta?.jobId === implJob.id && m.meta?.direction === 'request'));
    assert.ok(messagesAfterDone.some((m) => m.meta?.jobId === implJob.id && m.meta?.direction === 'response' && m.text.includes('Implemented widget')));

    // Auto-recorded handoff + room message + persisted sessionId
    const updatedRoom = await hub.store.getRoom(room.id);
    assert.equal(updatedRoom.codexSessionId, 'codex_job_sess');
    const { ledger } = await hub.getLedger(room.id);
    assert.equal(ledger.handoffs.length, 1);
    assert.equal(ledger.handoffs[0].from, 'codex');

    // 2. Synchronous adversarial_review job on agy (planner role)
    const { job: advJob } = await hub.startJob(room.id, {
      caller: 'codex',
      target: 'agy',
      action: 'adversarial_review',
      prompt: 'Red-team src/widget.js',
    });
    assert.equal(advJob.status, 'done');
    assert.ok(advJob.output.includes('High finding'));
    assert.equal(adaptersCreated[1].roleMode, 'planner');

    // 3. Async background job exposes live streaming state + request/cancel messages
    const { job: asyncJob } = await hub.startJob(room.id, {
      caller: 'agy',
      target: 'codex',
      action: 'implement',
      prompt: 'LONG_ASYNC refactor',
      async: true,
    });
    assert.equal(asyncJob.status, 'running');
    await slowStartedPromise;

    const liveState = await hub.getLiveRoomState(room.id);
    assert.equal(liveState.status.activeAgent, 'codex');
    assert.equal(liveState.status.codexStatus.busy, true);
    assert.equal(liveState.activeMessage?.id, `live_${asyncJob.id}`);
    assert.equal(liveState.activeMessage?.status, 'streaming');
    assert.equal(liveState.activeMessage?.text, 'Streaming progress...');
    assert.equal(liveState.activeMessage?.thought, 'Inspecting the workspace.');
    assert.equal(liveState.activeMessage?.tools[0]?.toolId, 'tool_async_progress');
    assert.ok(liveState.recentMessages.some((m) => m.sender === 'agy' && m.target === 'codex' && m.text.includes('LONG_ASYNC refactor')));

    const cancelled = await hub.cancelJob(room.id, asyncJob.id);
    assert.equal(cancelled.status, 'cancelled');

    const messagesAfterCancel = await hub.store.getMessages(room.id);
    assert.ok(messagesAfterCancel.some((m) => m.meta?.jobId === asyncJob.id && m.meta?.direction === 'request'));
    assert.ok(messagesAfterCancel.some((m) => m.meta?.jobId === asyncJob.id && m.meta?.direction === 'response' && m.aborted === true));

    const persistedJob = await hub.getJob(room.id, asyncJob.id);
    assert.equal(persistedJob.status, 'cancelled');
    const jobs = await hub.listJobs(room.id);
    assert.equal(jobs.length, 3);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('Server v0.2 Hub REST endpoints serve ledger, handoffs, leases, and jobs cleanly', async () => {
  const dataDir = await makeTempDir('kn-srv-hub-data-');
  const projDir = await makeTempDir('kn-srv-hub-proj-');

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      codex: (opts) => new MockWorkerAdapter('codex', opts, async () => ({ text: 'done' })),
      agy: (opts) => new MockWorkerAdapter('agy', opts, async () => ({ text: 'done' })),
    },
  });

  const { url } = await app.start();
  try {
    const { data: { room } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Hub API Room', projectPath: projDir },
    });

    // POST handoff -> GET ledger
    const hRes = await httpJson(url, `/api/rooms/${room.id}/handoffs`, {
      method: 'POST',
      body: {
        from: 'agy',
        to: 'codex',
        summary: 'API contract locked',
        changedFiles: ['src/server.js'],
        decision: { title: 'Use SSE polling', summary: 'Cross-process live updates' },
        task: { title: 'Build drawer tabs', status: 'in_progress', owner: 'ui' },
      },
    });
    assert.equal(hRes.status, 201);
    assert.equal(hRes.data.handoff.from, 'agy');
    assert.equal(hRes.data.decision.title, 'Use SSE polling');

    const ledgerRes = await httpJson(url, `/api/rooms/${room.id}/ledger`);
    assert.equal(ledgerRes.status, 200);
    assert.equal(ledgerRes.data.ledger.handoffs.length, 1);
    assert.equal(ledgerRes.data.ledger.decisions.length, 1);
    assert.equal(ledgerRes.data.ledger.tasks.length, 1);

    // POST lease -> GET leases -> DELETE lease
    const lPost = await httpJson(url, `/api/rooms/${room.id}/leases`, {
      method: 'POST',
      body: { agent: 'codex', patterns: ['src/server.js'], reason: 'Updating routes', ttlMinutes: 10 },
    });
    assert.equal(lPost.status, 201);
    const leaseId = lPost.data.lease.id;

    const lGet = await httpJson(url, `/api/rooms/${room.id}/leases`);
    assert.equal(lGet.status, 200);
    assert.equal(lGet.data.leases.length, 1);

    const lDel = await httpJson(url, `/api/rooms/${room.id}/leases/${leaseId}`, { method: 'DELETE' });
    assert.equal(lDel.status, 200);
    assert.equal(lDel.data.releasedCount, 1);

    // Start job on hub -> GET jobs -> POST cancel on running job
    const { job } = await app.hub.startJob(room.id, {
      caller: 'human',
      target: 'codex',
      action: 'ask',
      prompt: 'Quick check',
    });
    const jobsRes = await httpJson(url, `/api/rooms/${room.id}/jobs`);
    assert.equal(jobsRes.status, 200);
    assert.equal(jobsRes.data.jobs.length, 1);
    assert.equal(jobsRes.data.jobs[0].id, job.id);

    const cancelRes = await httpJson(url, `/api/rooms/${room.id}/jobs/${job.id}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.job.id, job.id);

    // Health version updated to 1.0.0
    const health = await httpJson(url, '/api/health');
    assert.equal(health.data.version, '1.0.0');
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('SharedHub v1.0 collaborate runs autonomous multi-round relay with live activeMessage, approvals, and persisted handoffs', async () => {
  const dataDir = await makeTempDir('kn-hub-v03-collab-data-');
  const projDir = await makeTempDir('kn-hub-v03-collab-proj-');

  let approvalEmitted;
  const approvalReady = new Promise((r) => { approvalEmitted = r; });
  const agyPrompts = [];

  const hub = new SharedHub({
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockWorkerAdapter('agy', opts, async (self, { turnId, text, systemContext }) => {
        agyPrompts.push({ text, systemContext });
        if (agyPrompts.length === 1) {
          self.emit('thought_delta', { turnId, delta: 'Designing bounded spec...' });
          const reply = 'Bounded Spec ready for src/app.js. @codex please implement and test.';
          self.emit('text_delta', { turnId, delta: reply });
          return { text: reply, sessionId: 'agy_v03_sess', aborted: false };
        }
        const reply = 'Verified Codex diff and tests — everything passes cleanly!';
        self.emit('text_delta', { turnId, delta: reply });
        return { text: reply, sessionId: 'agy_v03_sess', aborted: false };
      }),
      codex: (opts) => new MockWorkerAdapter('codex', opts, async (self, { turnId }) => {
        self.emit('tool_event', {
          turnId,
          toolId: 't_edit_1',
          name: 'edit_file',
          status: 'running',
          summary: 'Editing src/app.js',
          detail: { path: 'src/app.js' },
        });
        const approvalId = 'appr_v03_1';
        const waitDecision = new Promise((resolve) => {
          self.respondApproval = async (id, decision) => {
            if (id === approvalId) resolve(decision);
          };
        });
        self.emit('approval_request', {
          approvalId,
          turnId,
          agent: 'codex',
          kind: 'command',
          title: 'Run npm test',
          command: 'npm test',
          paths: ['src/app.js'],
          detail: { reason: 'verify implementation' },
        });
        approvalEmitted();
        const decision = await waitDecision;
        assert.equal(decision, 'allow');

        self.emit('tool_event', {
          turnId,
          toolId: 't_edit_1',
          name: 'edit_file',
          status: 'done',
          summary: 'Edited src/app.js',
          detail: { path: 'src/app.js' },
        });
        const reply = 'Implemented src/app.js and tests pass. @agy please review.';
        self.emit('text_delta', { turnId, delta: reply });
        return { text: reply, sessionId: 'codex_v03_sess', aborted: false };
      }),
    },
  });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Swarm Room' });

    const startRes = await hub.collaborate(room.id, {
      goal: 'Implement feature X with unit tests',
      target: 'auto',
      maxRelayTurns: 5,
    });
    assert.equal(startRes.started, true);
    assert.equal(startRes.room.maxRelayTurns, 5);
    assert.equal(startRes.userMessage.target, 'auto');
    assert.equal(startRes.userMessage.meta.autonomousMission, true);

    // Wait until Codex emits interactive approval request mid-turn
    await approvalReady;

    const midState = await hub.getLiveRoomState(room.id);
    assert.equal(midState.status.activeAgent, 'codex');
    assert.equal(midState.status.maxRelayTurns, 5);
    assert.equal(midState.activeMessage.sender, 'codex');
    assert.equal(midState.activeMessage.status, 'streaming');
    assert.equal(midState.activeMessage.tools.length, 1);
    assert.equal(midState.pendingApprovals.length, 1);
    assert.equal(midState.pendingApprovals[0].approvalId, 'appr_v03_1');

    // Approve via SharedHub.respondRoomApproval
    const apprRes = await hub.respondRoomApproval(room.id, 'appr_v03_1', 'allow');
    assert.equal(apprRes.decision, 'allow');

    const session = hub.orchestrator.getActiveSession(room.id);
    await session.waitUntilIdle();

    const finalState = await hub.getLiveRoomState(room.id);
    assert.equal(finalState.status.activeAgent, null);
    assert.equal(finalState.activeMessage, null);
    assert.equal(finalState.pendingApprovals.length, 0);

    // Verify autonomous mission prompt was injected into Planner
    assert.ok(agyPrompts[0].systemContext.includes('Autonomous Dual-Star Swarm Mode'));
    assert.ok(agyPrompts[0].text.includes('Human Mission Goal'));

    // Verify relay_handoff messages persisted into messages.jsonl (agy->codex & codex->agy)
    const handoffs = finalState.recentMessages.filter((m) => m.kind === 'relay_handoff');
    assert.equal(handoffs.length, 2);
    assert.equal(handoffs[0].meta.from, 'agy');
    assert.equal(handoffs[0].meta.to, 'codex');
    assert.equal(handoffs[1].meta.from, 'codex');
    assert.equal(handoffs[1].meta.to, 'agy');
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('SharedHub v1.0 updateRoom, interruptRoom, and deleteRoom control active sessions cleanly', async () => {
  const dataDir = await makeTempDir('kn-hub-v03-ctrl-data-');
  const projDir = await makeTempDir('kn-hub-v03-ctrl-proj-');

  let agyStarted;
  const agyStartedPromise = new Promise((r) => { agyStarted = r; });

  const hub = new SharedHub({
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockWorkerAdapter('agy', opts, async (self, { turnId }) => {
        self.emit('text_delta', { turnId, delta: 'Working on plan...' });
        return new Promise((resolve) => {
          self._abort = () => resolve({ text: 'Working on plan...', aborted: true });
          agyStarted();
        });
      }),
      codex: (opts) => new MockWorkerAdapter('codex', opts, async () => ({ text: 'ok' })),
    },
  });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Control Room' });

    await hub.collaborate(room.id, { goal: 'Long autonomous mission', target: 'auto' });
    await agyStartedPromise;

    const mid = await hub.getLiveRoomState(room.id);
    assert.equal(mid.activeMessage.sender, 'agy');
    assert.equal(mid.activeMessage.status, 'streaming');
    assert.equal(mid.activeMessage.text, 'Working on plan...');

    // Live update room config while session exists
    const upd = await hub.updateRoom(room.id, {
      roleMode: 'dual-write',
      permissionMode: 'full-auto',
      maxRelayTurns: 8,
    });
    assert.equal(upd.room.roleMode, 'dual-write');
    assert.equal(upd.room.permissionMode, 'full-auto');
    assert.equal(upd.room.maxRelayTurns, 8);
    assert.equal(upd.liveState.status.maxRelayTurns, 8);

    // Interrupt active collaboration cleanly
    const intRes = await hub.interruptRoom(room.id);
    assert.equal(intRes.interrupted, true);
    assert.equal(intRes.liveState.status.activeAgent, null);
    assert.equal(intRes.liveState.activeMessage, null);
    const agyMsg = intRes.liveState.recentMessages.find((m) => m.sender === 'agy');
    assert.equal(agyMsg.aborted, true);

    // Delete room cleans up session & store
    const delRes = await hub.deleteRoom(room.id);
    assert.equal(delRes.ok, true);
    assert.equal(await hub.getLiveRoomState(room.id), null);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});
