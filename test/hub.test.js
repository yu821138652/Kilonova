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
import { RoomStore, normalizeRoomSessions } from '../src/store.js';
import { RoomSession } from '../src/orchestrator.js';
import { PACKAGE_VERSION } from '../src/version.js';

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

test('worker replaces poisoned session once, preserving desktop and prior context', async t => {
  let adapter;
  const { hub, projectPath } = await sessionTestHub(t, { adapterFactories: {
    agy: options => {
      adapter = new MockWorkerAdapter('agy', options, async (self, { turnId }) => {
        if (self.calls.length === 1) {
          self.emit('text_delta', { turnId, delta: 'discard old output' });
          self.emit('thought_delta', { turnId, delta: 'discard' });
          throw new Error('INVALID_ARGUMENT: unable to process input');
        }
        return { text: 'Done' };
      });
      adapter.resetSession = async () => {
        adapter.sessionId = 'fresh-worker';
        return { sessionId: adapter.sessionId };
      };
      return adapter;
    },
  } });
  const { room } = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'desktop' });
  await hub.store.appendMessage(room.id, { sender: 'human', kind: 'chat', text: 'prior note' });
  const { job } = await hub.startJob(room.id, { target: 'agy', action: 'review', prompt: 'recover job' });
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.output, 'Done');
  assert.equal(job.thought, '');
  assert.equal(adapter.calls.length, 2);
  assert.notEqual(adapter.calls[0].turnId, adapter.calls[1].turnId);
  assert.match(adapter.calls[1].text, /Session Recovery Context[\s\S]*prior note/);
  assert.deepEqual((await hub.store.getRoom(room.id)).sessions.agy, { desktopId: 'desktop', workerId: 'fresh-worker', relayId: null });
});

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

async function sessionTestHub(t, options = {}) {
  const tmpDir = path.resolve('tmp');
  await fs.mkdir(tmpDir, { recursive: true });
  const root = await fs.mkdtemp(path.join(tmpDir, 'session-isolation-'));
  const hub = createSharedHub({ dataDir: path.join(root, 'data'), detectClisFn: async () => ({}), ...options });
  t.after(async () => {
    await hub.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { hub, root, projectPath: path.join(root, 'project') };
}

test('session normalization preserves legacy IDs and explicit unbound runtime sessions across reloads', async (t) => {
  assert.deepEqual(normalizeRoomSessions({ agySessionId: ' old-agy ', codexDesktopSessionId: 'desktop-codex' }), {
    agy: { desktopId: 'old-agy', workerId: null, relayId: null },
    codex: { desktopId: 'desktop-codex', workerId: null, relayId: null },
  });
  assert.equal(normalizeRoomSessions({ agySessionId: 'legacy', sessions: { agy: { desktopId: null, workerId: 'worker' } } }).agy.desktopId, null);
  const { hub, projectPath } = await sessionTestHub(t);
  await hub.init();
  await fs.writeFile(hub.store.roomsFile, JSON.stringify({ version: 1, rooms: [
    { id: 'legacy-room', name: 'Legacy', projectPath, agySessionId: 'legacy-agy', extra: 'preserved' },
  ] }), 'utf8');
  const legacy = await hub.store.getRoom('legacy-room');
  assert.equal(legacy.sessions.agy.desktopId, 'legacy-agy');
  assert.equal(legacy.extra, 'preserved');
  await hub.bindDesktopSession(legacy.id, 'agy', null);
  await hub.updateRuntimeSession(legacy.id, 'agy', 'workerId', 'acp-worker');
  const reloaded = await new RoomStore(hub.dataDir).getRoom(legacy.id);
  assert.equal(reloaded.sessions.agy.desktopId, null);
  assert.equal(reloaded.sessions.agy.workerId, 'acp-worker');
  assert.equal(reloaded.agySessionId, 'acp-worker');
  reloaded.sessions.agy.desktopId = 'outside-mutation';
  assert.equal((await hub.store.getRoom(legacy.id)).sessions.agy.desktopId, null);
});

test('desktop session bindings are unique on create/update/bind and force transfers leave runtime slots intact', async (t) => {
  const { hub, projectPath } = await sessionTestHub(t);
  const { room: a } = await hub.bindRoom({ projectPath, name: 'Room A', agyDesktopSessionId: 'desktop-a', codexSessionId: 'desktop-c' });
  const { room: b } = await hub.bindRoom({ projectPath, name: 'Room B', createNew: true });
  for (const client of ['agy', 'codex']) {
    const sid = client === 'agy' ? 'desktop-a' : 'desktop-c';
    await assert.rejects(hub.bindDesktopSession(b.id, client, sid), (err) => err.message.includes(a.id) && err.message.includes(a.name));
    await assert.rejects(hub.store.updateRoom(b.id, { [`${client}SessionId`]: sid }), /already bound/);
    await assert.rejects(hub.bindRoom({ projectPath, createNew: true, [`${client}DesktopSessionId`]: sid }), /already bound/);
    await hub.updateRuntimeSession(a.id, client, 'relayId', `${client}-relay`);
    const transferred = await hub.bindDesktopSession(b.id, client, sid, { force: true });
    assert.equal(transferred.sessions[client].desktopId, sid);
    const cleared = await hub.store.getRoom(a.id);
    assert.equal(cleared.sessions[client].desktopId, null);
    assert.equal(cleared[`${client}SessionId`], `${client}-relay`);
    assert.equal((await hub.findRoomByDesktopSession(client.toUpperCase(), ` ${sid} `)).id, b.id);
    await hub.bindDesktopSession(b.id, client, '');
    assert.equal(await hub.findRoomByDesktopSession(client, sid), null);
  }
  assert.equal((await hub.store.listRooms()).length, 2, 'rejected creates must not leave orphan rooms');
  const rebound = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'late-desktop' });
  assert.equal(rebound.room.sessions.agy.desktopId, 'late-desktop');
  await hub.bindDesktopSession(a.id, 'agy', 'transfer-agy');
  await hub.bindDesktopSession(a.id, 'codex', 'transfer-codex');
  const moved = await hub.bindRoom({
    projectPath, createNew: true, force: true,
    agyDesktopSessionId: 'transfer-agy', codexDesktopSessionId: 'transfer-codex',
  });
  const previous = await hub.store.getRoom(a.id);
  assert.equal(previous.sessions.agy.desktopId, null);
  assert.equal(previous.sessions.codex.desktopId, null);
  assert.equal(moved.room.sessions.agy.desktopId, 'transfer-agy');
  assert.equal(moved.room.sessions.codex.desktopId, 'transfer-codex');
  await assert.rejects(hub.updateRuntimeSession(a.id, 'agy', 'desktopId', 'invalid'), /Invalid runtime session slot/);
});

test('findRoomsByPath returns every candidate at the deepest matching root', async (t) => {
  const { hub, projectPath } = await sessionTestHub(t);
  const { room: a } = await hub.bindRoom({ projectPath, name: 'A' });
  const { room: b } = await hub.bindRoom({ projectPath, name: 'B', createNew: true });
  await hub.store.updateRoom(a.id, { name: 'A updated' });
  const candidates = await hub.findRoomsByPath(path.join(projectPath, 'src'));
  assert.deepEqual(new Set(candidates.map((r) => r.id)), new Set([a.id, b.id]));
  assert.deepEqual(candidates.map((r) => r.updatedAt), candidates.map((r) => r.updatedAt).sort().reverse());
  const { room: nested } = await hub.bindRoom({ projectPath: path.join(projectPath, 'src') });
  assert.deepEqual((await hub.findRoomsByPath(path.join(projectPath, 'src', 'lib'))).map((r) => r.id), [nested.id]);
  assert.deepEqual(await hub.findRoomsByPath(path.join(projectPath, '..', 'unbound')), []);
});

test('runtime session updates preserve desktop identity and Codex claims only an unclaimed ID once', async (t) => {
  const { hub, projectPath } = await sessionTestHub(t);
  const { room: a } = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'agy-desktop', codexDesktopSessionId: 'codex-desktop' });
  const { room: b } = await hub.bindRoom({ projectPath, createNew: true });
  for (const client of ['agy', 'codex']) {
    await hub.updateRuntimeSession(a.id, client, 'workerId', `${client}-new-worker`);
    const result = await hub.updateRuntimeSession(a.id, client, 'relayId', `${client}-new-relay`);
    assert.equal(result.sessions[client].desktopId, `${client}-desktop`);
    assert.equal(result[`${client}SessionId`], `${client}-desktop`);
  }
  let result = await hub.updateRuntimeSession(b.id, 'agy', 'workerId', 'new-acp');
  assert.equal(result.sessions.agy.desktopId, null);
  result = await hub.updateRuntimeSession(b.id, 'codex', 'workerId', 'codex-desktop');
  assert.equal(result.sessions.codex.desktopId, null, 'another room owns this desktop thread');
  result = await hub.updateRuntimeSession(b.id, 'codex', 'relayId', 'new-thread');
  assert.equal(result.sessions.codex.desktopId, 'new-thread');
  result = await hub.updateRuntimeSession(b.id, 'codex', 'workerId', 'fallback-thread');
  assert.equal(result.sessions.codex.desktopId, 'new-thread');
  assert.equal(result.codexSessionId, 'new-thread');
});

test('worker resume fallback records start, notification, and completion IDs without replacing desktop bindings', async (t) => {
  const optionsSeen = {};
  const adapters = {};
  const factories = Object.fromEntries(['agy', 'codex'].map((client) => [client, (options) => {
    optionsSeen[client] = options;
    const adapter = new MockWorkerAdapter(client, options, async (self) => {
      self.emit('session_info', { sessionId: `${client}-notification` });
      return { text: 'Completed', sessionId: `${client}-completion` };
    });
    adapter.sessionId = `${client}-fallback`;
    adapters[client] = adapter;
    return adapter;
  }]));
  const { hub, projectPath } = await sessionTestHub(t, { adapterFactories: factories });
  const { room } = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'agy-desktop', codexDesktopSessionId: 'codex-desktop' });
  for (const client of ['agy', 'codex']) {
    await hub.updateRuntimeSession(room.id, client, 'relayId', `${client}-old-relay`);
    await hub.updateRuntimeSession(room.id, client, 'workerId', `${client}-old-worker`);
    await hub._getOrStartWorkerAdapter(await hub.store.getRoom(room.id), client, 'planner', 'sandbox-approve');
    let result = await hub.store.getRoom(room.id);
    assert.equal(optionsSeen[client].sessionId, client === 'codex' ? 'codex-desktop' : 'agy-old-worker');
    assert.equal(result.sessions[client].workerId, `${client}-fallback`);
    assert.equal(result[`${client}SessionId`], `${client}-desktop`);
    const writes = [];
    const original = hub.store.updateRuntimeSession.bind(hub.store);
    hub.store.updateRuntimeSession = async (...args) => { writes.push(args); return original(...args); };
    try {
      const { job } = await hub.startJob(room.id, { target: client, action: 'review', prompt: 'Check session isolation' });
      assert.equal(job.status, 'done');
      assert.ok(writes.some((args) => args[2] === 'workerId' && args[3] === `${client}-notification`));
      assert.ok(writes.some((args) => args[2] === 'workerId' && args[3] === `${client}-completion`));
    } finally {
      hub.store.updateRuntimeSession = original;
    }
    result = await hub.store.getRoom(room.id);
    assert.equal(result.sessions[client].workerId, `${client}-completion`);
    assert.equal(result.sessions[client].relayId, `${client}-old-relay`);
    assert.equal(result.sessions[client].desktopId, `${client}-desktop`);
  }
});

test('relay resume fallback updates only relay slots and uses relay before worker and desktop', async (t) => {
  const { hub, projectPath } = await sessionTestHub(t);
  const { room } = await hub.bindRoom({ projectPath, agySessionId: 'agy-desktop', codexSessionId: 'codex-desktop' });
  const seen = {};
  for (const client of ['agy', 'codex']) {
    await hub.updateRuntimeSession(room.id, client, 'relayId', `${client}-old-relay`);
    await hub.updateRuntimeSession(room.id, client, 'workerId', `${client}-old-worker`);
  }
  const relay = new RoomSession({
    room: await hub.store.getRoom(room.id), store: hub.store, getCliInfo: async () => ({}),
    adapterFactories: Object.fromEntries(['agy', 'codex'].map((client) => [client, (options) => {
      seen[client] = options;
      const adapter = new MockWorkerAdapter(client, options, async () => ({}));
      adapter.sessionId = `${client}-fresh-relay`;
      return adapter;
    }])),
  });
  t.after(() => relay.dispose());
  for (const client of ['agy', 'codex']) {
    await relay._ensureAdapter(client);
    assert.equal(seen[client].sessionId, client === 'codex' ? 'codex-desktop' : 'agy-old-relay');
    assert.equal(relay.room.sessions[client].relayId, `${client}-fresh-relay`);
    assert.equal(relay.room.sessions[client].workerId, `${client}-old-worker`);
    assert.equal(relay.room[`${client}SessionId`], `${client}-desktop`);
  }
});

test('room title sync targets desktop IDs, reports unavailable/failure states and awaits actual Codex RPC', async (t) => {
  const { hub, projectPath } = await sessionTestHub(t);
  const oldAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const oldToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  t.after(() => {
    if (oldAddress === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = oldAddress;
    if (oldToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = oldToken;
  });
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  const { room } = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'agy-desktop', codexDesktopSessionId: 'codex-desktop' });
  await hub.updateRuntimeSession(room.id, 'agy', 'workerId', 'acp-worker');
  assert.deepEqual((await hub.updateRoom(room.id, { name: 'No LS' })).titleSync, { agy: 'unavailable', codex: 'pending' });
  process.env.ANTIGRAVITY_LS_ADDRESS = 'mock-ls';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'mock-token';
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /ConversationService\/UpdateConversation$/);
    bodies.push(JSON.parse(options.body));
    return { ok: true };
  });
  const calls = [];
  hub._adapters.set(`${room.id}:codex`, {
    ready: true, sessionId: 'codex-desktop', updateConfig: async () => {}, dispose: async () => {},
    rpc: { request: async (...args) => calls.push(args) },
  });
  const result = await hub.updateRoom(room.id, { name: 'Renamed' });
  assert.deepEqual(result.titleSync, { agy: 'synced', codex: 'synced' });
  assert.deepEqual(bodies, [{ conversationId: 'agy-desktop', annotations: { title: 'Renamed' } }]);
  assert.deepEqual(calls[0].slice(0, 2), ['thread/name/set', { threadId: 'codex-desktop', name: 'Renamed' }]);
  globalThis.fetch = async () => ({ ok: false });
  hub._adapters.get(`${room.id}:codex`).rpc.request = async () => { throw new Error('unsupported'); };
  assert.deepEqual((await hub.updateRoom(room.id, { name: 'Failure' })).titleSync, { agy: 'failed', codex: 'failed' });
  await hub.bindDesktopSession(room.id, 'agy', null);
  await hub.bindDesktopSession(room.id, 'codex', null);
  assert.deepEqual((await hub.updateRoom(room.id, { name: 'Unbound' })).titleSync, { agy: 'unbound', codex: 'unbound' });
});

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
    assert.equal(updatedRoom.sessions.codex.workerId, 'codex_job_sess');
    assert.equal(updatedRoom.sessions.codex.desktopId, 'sess_codex_hub');
    assert.equal(updatedRoom.codexSessionId, 'sess_codex_hub');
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

    // Health version matches package.json
    const health = await httpJson(url, '/api/health');
    assert.equal(health.data.version, PACKAGE_VERSION);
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

test('SharedHub startJob renews idle timeout on activity, preserves partial output on timeout, and forbids nested kilonova_* MCP calls', async () => {
  const dataDir = await makeTempDir('kn-hub-timeout-data-');
  const projDir = await makeTempDir('kn-hub-timeout-proj-');
  const capturedSysPrompts = [];

  const hub = new SharedHub({
    dataDir,
    adapterFactories: {
      codex: (opts) => new MockWorkerAdapter('codex', opts, async (self, { turnId, text, systemContext }) => {
        capturedSysPrompts.push(systemContext);
        if (text.includes('ACTIVE_LONG_JOB')) {
          // Emit activity every 45ms for 225ms (> idleTimeoutMs=120ms, < maxTimeoutMs=1000ms)
          for (let i = 1; i <= 5; i += 1) {
            await new Promise((r) => setTimeout(r, 45));
            self.emit('text_delta', { turnId, delta: `chunk-${i} ` });
          }
          return { text: 'chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 ', aborted: false };
        }
        // Emit partial output then stall until idle timeout fires
        self.emit('text_delta', { turnId, delta: '已经生成的 20000 字完整方案核心内容。' });
        return new Promise((resolve) => {
          self._abort = () => resolve({ text: '已经生成的 20000 字完整方案核心内容。', aborted: true });
        });
      }),
    },
  });

  try {
    const { room } = await hub.bindRoom({ projectPath: projDir, name: 'Timeout Room' });

    // 1. Active streaming job survives beyond idleTimeoutMs because activity resets the timer
    const activeRes = await hub.startJob(room.id, {
      caller: 'agy',
      target: 'codex',
      action: 'plan',
      prompt: 'ACTIVE_LONG_JOB',
      idleTimeoutMs: 120,
      timeoutMs: 1000,
    });
    assert.equal(activeRes.job.status, 'done');
    assert.match(activeRes.job.output, /chunk-5/);
    assert.match(capturedSysPrompts[0], /Do NOT call any `kilonova_\*` MCP tools/);

    // 2. Stalled job times out on inactivity yet preserves full partial output in room messages + handoff
    const stalledRes = await hub.startJob(room.id, {
      caller: 'agy',
      target: 'codex',
      action: 'plan',
      prompt: 'STALLED_JOB',
      idleTimeoutMs: 80,
      timeoutMs: 1000,
    });
    assert.equal(stalledRes.job.status, 'error');
    assert.match(stalledRes.job.error, /timed out after 80ms of inactivity/);

    const messages = await hub.store.getMessages(room.id);
    const stalledMsg = messages.find((m) => m.meta?.jobId === stalledRes.job.id && m.meta?.direction === 'response');
    assert.ok(stalledMsg, 'response message should be persisted');
    assert.equal(stalledMsg.kind, 'chat', 'partial output should render as chat card rather than hiding behind error');
    assert.match(stalledMsg.text, /已经生成的 20000 字完整方案核心内容/);
    assert.match(stalledMsg.text, /timed out after 80ms of inactivity/);
    assert.equal(stalledMsg.meta.partial, true);

    const { ledger } = await hub.getLedger(room.id);
    assert.ok(
      ledger.handoffs.some((h) => h.summary.includes('已经生成的 20000 字完整方案核心内容')),
      'partial handoff should be recorded so peers can see the produced work',
    );
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('SharedHub auto-creates and binds Antigravity Desktop conversation using peer room projectId', async () => {
  const dataDir = await makeTempDir('kn-hub-agy-conv-data-');
  const projDir = await makeTempDir('kn-hub-agy-conv-proj-');
  const createCalls = [];
  const infoCalls = [];

  const hub = new SharedHub({
    dataDir,
    getAgyConversationInfoFn: async (cid) => {
      infoCalls.push(cid);
      return { id: cid, metadata: { projectId: 'proj-uuid-123' } };
    },
    createAgyConversationFn: async (opts) => {
      createCalls.push(opts);
      return { created: true, conversationId: 'agy-desktop-new-999', projectId: opts.projectId, reason: 'ok' };
    },
  });

  try {
    // Existing room in the same project already bound to a desktop conversation
    await hub.bindRoom({
      projectPath: projDir,
      name: 'Existing Room',
      agySessionId: 'agy-desktop-existing-111',
      createNew: true,
    });

    // Creating a second room with autoCreateAgyDesktop discovers projectId from peer & binds new desktop conversation
    const second = await hub.bindRoom({
      projectPath: projDir,
      name: 'UI与动画',
      createNew: true,
      autoCreateAgyDesktop: true,
    });

    assert.equal(second.created, true);
    assert.deepEqual(infoCalls, ['agy-desktop-existing-111']);
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].title, 'UI与动画');
    assert.equal(createCalls[0].projectId, 'proj-uuid-123');
    assert.equal(second.room.sessions.agy.desktopId, 'agy-desktop-new-999');
    assert.equal(second.room.agySessionId, 'agy-desktop-new-999');
    assert.equal(second.agyDesktopCreation.created, true);
  } finally {
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('Hub merges relay and worker streams and targets only the requested channel', { timeout: 10000 }, async t => {
  const started = { agy: Promise.withResolvers(), codex: Promise.withResolvers() };
  const factories = {};
  for (const agent of Object.keys(started)) {
    factories[agent] = opts => new MockWorkerAdapter(agent, opts, (self, { turnId }) => new Promise(resolve => {
      self.emit('text_delta', { turnId, delta: agent });
      self._abort = () => resolve({ text: agent, aborted: true });
      started[agent].resolve();
    }));
  }
  const { hub, projectPath } = await sessionTestHub(t, { adapterFactories: factories });
  const { room } = await hub.bindRoom({ projectPath, agyDesktopSessionId: 'desk' });
  await hub.collaborate(room.id, { goal: 'plan', target: 'agy' });
  const { job } = await hub.startJob(room.id, { target: 'codex', action: 'implement', prompt: 'work', async: true });
  await Promise.all([started.agy.promise, started.codex.promise]);
  const live = await hub.getLiveRoomState(room.id);
  assert.deepEqual(live.activeMessages.map(m => m.text), ['agy', 'codex']);
  assert.deepEqual(live.status.activeAgents, ['agy', 'codex']);
  assert.ok(live.status.agyStatus.busy && live.status.codexStatus.busy);
  const first = await hub.interruptRoom(room.id, { target: 'agy' });
  assert.deepEqual(first.liveState.status.activeAgents, ['codex']);
  assert.equal(first.liveState.activeMessage.meta.jobId, job.id);
  const last = await hub.interruptRoom(room.id, 'codex');
  assert.deepEqual(last.liveState.activeMessages, []);
  assert.equal((await hub.getJob(room.id, job.id)).status, 'cancelled');
});

test('Codex CLI relay and worker converge on canonical desktop thread, hand over writer ownership, reject concurrent writes, and track replacements across restarts', async (t) => {
  const created = [];
  let releaseWorkerTurn = null;
  let workerTurnStarted = Promise.withResolvers();
  let mode = 'normal';

  const factory = (opts) => {
    const record = { sessionId: opts.sessionId, disposed: false };
    created.push(record);
    const adapter = new MockWorkerAdapter('codex', opts, async (self) => {
      if (mode === 'hold-worker') {
        workerTurnStarted.resolve();
        await new Promise((r) => { releaseWorkerTurn = r; });
      }
      return { text: 'codex-ok', sessionId: self.sessionId };
    });
    const origStart = adapter.start.bind(adapter);
    adapter.start = async () => {
      const res = await origStart();
      if (mode === 'replace-missing') {
        adapter.replacedThreadId = opts.sessionId;
        adapter.sessionId = 'codex-replacement-thread';
        return { sessionId: 'codex-replacement-thread' };
      }
      return res;
    };
    const origDispose = adapter.dispose.bind(adapter);
    adapter.dispose = async () => {
      record.disposed = true;
      return origDispose();
    };
    return adapter;
  };

  const { hub, projectPath } = await sessionTestHub(t, { adapterFactories: { codex: factory } });
  const { room } = await hub.bindRoom({ projectPath, codexDesktopSessionId: 'codex-desk-main' });
  await hub.updateRuntimeSession(room.id, 'codex', 'relayId', 'codex-stale-relay');
  await hub.updateRuntimeSession(room.id, 'codex', 'workerId', 'codex-stale-worker');

  // 1. Worker starts on canonical desktopId
  const j1 = await hub.startJob(room.id, { target: 'codex', action: 'review', prompt: 'first worker' });
  assert.equal(j1.job.status, 'done');
  assert.equal(created[0].sessionId, 'codex-desk-main');
  assert.equal(created[0].disposed, false);

  // 2. Relay takes over: disposes idle worker adapter first and resumes the SAME desktopId
  await hub.collaborate(room.id, { goal: 'relay step', target: 'codex' });
  const session = hub.orchestrator.getActiveSession(room.id);
  await session.waitUntilIdle('codex');
  assert.equal(created[0].disposed, true, 'idle worker adapter must be disposed before relay starts');
  assert.equal(created[1].sessionId, 'codex-desk-main');

  // 3. Worker takes over from idle relay, then concurrent relay attempt is rejected without killing worker
  mode = 'hold-worker';
  const running = await hub.startJob(room.id, { target: 'codex', action: 'implement', prompt: 'busy worker', async: true });
  await workerTurnStarted.promise;
  assert.equal(created[1].disposed, true, 'idle relay adapter must be disposed before worker starts');
  assert.equal(created[2].sessionId, 'codex-desk-main');

  await hub.collaborate(room.id, { goal: 'concurrent relay should fail cleanly', target: 'codex' });
  await session.waitUntilIdle('codex');
  const msgs = await hub.store.getMessages(room.id);
  assert.match(msgs.at(-1).text, /后台委托任务/);
  assert.equal(created[2].disposed, false, 'busy worker must NOT be interrupted or disposed');

  releaseWorkerTurn();
  const finished = await hub.waitForJob(running.job.id);
  assert.equal(finished.status, 'done');

  // 4. Genuine missing-thread replacement persists across restart, and rebinding desktopId supersedes it
  mode = 'replace-missing';
  await hub.restartRuntime();
  const j2 = await hub.startJob(room.id, { target: 'codex', action: 'ask', prompt: 'trigger replacement' });
  assert.equal(j2.job.status, 'done');
  const afterReplace = await hub.store.getRoom(room.id);
  assert.equal(afterReplace.sessions.codex.desktopId, 'codex-desk-main');
  assert.deepEqual(afterReplace.codexCliReplacement, { desktopId: 'codex-desk-main', id: 'codex-replacement-thread' });

  mode = 'normal';
  await hub.restartRuntime();
  const j3 = await hub.startJob(room.id, { target: 'codex', action: 'ask', prompt: 'use replacement after restart' });
  assert.equal(j3.job.status, 'done');
  assert.equal(created.at(-1).sessionId, 'codex-replacement-thread');

  // Rebinding desktopId immediately switches back to the newly bound desktop thread
  await hub.bindDesktopSession(room.id, 'codex', 'codex-desk-rebound');
  const j4 = await hub.startJob(room.id, { target: 'codex', action: 'ask', prompt: 'use rebound desktop' });
  assert.equal(j4.job.status, 'done');
  assert.equal(created.at(-1).sessionId, 'codex-desk-rebound');
});

test('message pages keep UTF-8 byte boundaries and remain stable across appends', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kn-history-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = new RoomStore(dataDir);
  await store.init();
  const { id } = await store.createRoom({ projectPath: dataDir });
  const empty = { messages: [], nextCursor: 0, hasMore: false };
  assert.deepEqual(await store.getMessagesPage(id), empty);
  const first = await store.appendMessage(id, { text: '开头' });
  const big = await store.appendMessage(id, { text: '银河🌌'.repeat(17500) });
  const last = await store.appendMessage(id, { text: '最后' });
  const page = await store.getMessagesPage(id, { limit: 2, beforeOffset: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(page.messages, [big, last]);
  assert.equal(page.nextCursor, Buffer.byteLength(JSON.stringify(first) + '\n'));
  assert.equal(page.hasMore, true);
  await store.appendMessage(id, { text: '新到达' });
  for (const beforeOffset of [page.nextCursor, page.nextCursor + 90]) {
    assert.deepEqual(await store.getMessagesPage(id, { beforeOffset }),
      { messages: [first], nextCursor: 0, hasMore: false });
  }
  assert.deepEqual(await store.getMessagesPage(id, { beforeOffset: -1 }), empty);
  assert.equal((await store.getMessages(id)).length, 4);
  assert.equal((await store.getMessages(id, { limit: 1 }))[0].text, '新到达');
});
