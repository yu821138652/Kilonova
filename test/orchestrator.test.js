import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  extractRelayPeer,
  parseMentionTargets,
  stripCodeForMentions,
} from '../src/prompts.js';
import { RoomStore } from '../src/store.js';
import { createKilonovaServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

class MockAgentAdapter extends EventEmitter {
  constructor(agent, options, handler) {
    super();
    this.agent = agent;
    this.cwd = options.cwd;
    this.binaryPath = options.binaryPath || `/mock/${agent}`;
    this.sessionId = options.sessionId || `sess_${agent}_1`;
    this.roleMode = options.roleMode;
    this.permissionMode = options.permissionMode;
    this.model = options.model || null;
    this.handler = handler;

    this.ready = false;
    this.busy = false;
    this.disposed = false;
    this.calls = [];
    this.configUpdates = [];
    this.approvalsReceived = [];
    this._abortFn = null;
  }

  async start() {
    this.ready = true;
    this.emit('session_info', { agent: this.agent, sessionId: this.sessionId });
    return { sessionId: this.sessionId };
  }

  async sendTurn({ turnId, text, systemContext }) {
    this.busy = true;
    this.calls.push({ turnId, text, systemContext, roleMode: this.roleMode, permissionMode: this.permissionMode });
    try {
      const res = await this.handler(this, { turnId, text, systemContext });
      return {
        text: res?.text ?? '',
        sessionId: res?.sessionId ?? this.sessionId,
        aborted: Boolean(res?.aborted),
      };
    } finally {
      this.busy = false;
      this._abortFn = null;
    }
  }

  async interrupt() {
    if (this._abortFn) {
      this._abortFn();
    }
  }

  async respondApproval(approvalId, decision) {
    this.approvalsReceived.push({ approvalId, decision });
    this.emit(`_approval_${approvalId}`, decision);
  }

  async updateConfig({ roleMode, permissionMode, model }) {
    if (roleMode) this.roleMode = roleMode;
    if (permissionMode) this.permissionMode = permissionMode;
    if (model !== undefined) this.model = model;
    this.configUpdates.push({ roleMode: this.roleMode, permissionMode: this.permissionMode, model: this.model });
  }

  async dispose() {
    this.disposed = true;
    this.ready = false;
    this.removeAllListeners();
  }

  getStatus() {
    return {
      agent: this.agent,
      ready: this.ready,
      busy: this.busy,
      sessionId: this.sessionId,
      roleMode: this.roleMode,
      permissionMode: this.permissionMode,
      binaryPath: this.binaryPath,
    };
  }
}

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function initTempGitRepo() {
  const dir = await makeTempDir('kilonova-git-');
  await execFileAsync('git', ['init'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.email', 'test@kilonova.local'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.name', 'Kilonova Test'], { cwd: dir, windowsHide: true });
  await fs.writeFile(path.join(dir, 'hello.txt'), 'line1\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: dir, windowsHide: true });
  return dir;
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

function connectSse(baseUrl, roomId) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];

  const done = (async () => {
    const res = await fetch(`${baseUrl}/api/rooms/${roomId}/events`, {
      signal: controller.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!block.trim() || block.trim().startsWith(':')) continue;
        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (dataLine) {
          const parsed = { event: eventName, data: JSON.parse(dataLine) };
          events.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].pred(parsed)) {
              const w = waiters.splice(i, 1)[0];
              w.resolve(parsed);
            }
          }
        }
      }
    }
  })().catch(() => {});

  return {
    events,
    waitFor(pred, timeoutMs = 4000) {
      const existing = events.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event. Seen: ${events.map((e) => e.event).join(', ')}`));
        }, timeoutMs);
        waiters.push({
          pred,
          resolve: (ev) => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
    async close() {
      controller.abort();
      await done;
    },
  };
}

test('mention parsing ignores code blocks, inline code, and emails', () => {
  const sample = [
    'Here is a fenced code block:',
    '```js',
    '// @codex should not trigger here',
    'const s = "@agy";',
    '```',
    'And inline code `@codex` or email user@codex.dev should not trigger.',
    'Now handing off to @Antigravity!',
  ].join('\n');

  assert.equal(stripCodeForMentions(sample).includes('// @codex'), false);
  assert.deepEqual(parseMentionTargets(sample), ['agy']);
  assert.equal(extractRelayPeer(sample, 'codex'), 'agy');
  assert.equal(extractRelayPeer(sample, 'agy'), null);

  assert.equal(extractRelayPeer('Done! @codex please implement this spec.', 'agy'), 'codex');
  assert.equal(extractRelayPeer('Use `@codex` in your prompt.', 'agy'), null);
  assert.deepEqual(parseMentionTargets('Hi @all and @codex'), ['all', 'codex']);
});

test('store keeps all state in dataDir with zero intrusion into projectPath', async () => {
  const dataDir = await makeTempDir('kilonova-data-');
  const projectDir = await makeTempDir('kilonova-proj-');
  try {
    const store = new RoomStore(dataDir);
    await store.init();

    const room = await store.createRoom({
      name: 'Alpha',
      projectPath: projectDir,
      agySessionId: 'conv-123',
    });
    await store.appendMessage(room.id, {
      sender: 'human',
      role: 'human',
      text: 'Hello',
    });
    await store.writeSummary(room.id, '# Summary');

    const projectEntries = await fs.readdir(projectDir);
    assert.deepEqual(projectEntries, [], 'Project directory must remain 100% untouched');

    const loadedRooms = await store.listRooms();
    assert.equal(loadedRooms.length, 1);
    assert.equal(loadedRooms[0].agySessionId, 'conv-123');
    const msgs = await store.getMessages(room.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'Hello');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('HTTP + SSE end-to-end: auto-relay, turn cap, streaming, approvals, config isolation', async () => {
  const dataDir = await makeTempDir('kilonova-data-');
  const projectDir = await initTempGitRepo();
  const projectDir2 = await makeTempDir('kilonova-proj2-');
  const createdAdapters = { agy: [], codex: [] };

  let codexTurnNum = 0;

  const app = await createKilonovaServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    detectClisFn: async () => ({
      agy: { found: true, path: '/mock/agy', version: '1.0.0' },
      codex: { found: true, path: '/mock/codex', version: '0.100.0' },
    }),
    adapterFactories: {
      agy: (opts) => {
        const adapter = new MockAgentAdapter('agy', opts, async (self, { turnId, text }) => {
          self.emit('thought_delta', { turnId, delta: 'Analyzing request...' });
          if (text.includes('[Human -> @agy]')) {
            const reply = 'Spec ready. @codex please edit hello.txt.';
            self.emit('text_delta', { turnId, delta: reply });
            return { text: reply, sessionId: 'agy-sess-live', aborted: false };
          }
          // Review reply from relay (no @codex -> stops relay cleanly!)
          const reply = 'Review complete! Everything looks great.';
          self.emit('text_delta', { turnId, delta: reply });
          return { text: reply, sessionId: 'agy-sess-live', aborted: false };
        });
        createdAdapters.agy.push(adapter);
        return adapter;
      },
      codex: (opts) => {
        const adapter = new MockAgentAdapter('codex', opts, async (self, { turnId }) => {
          codexTurnNum += 1;
          self.emit('tool_event', {
            turnId,
            toolId: `tool_${codexTurnNum}`,
            name: 'edit_file',
            status: 'running',
            summary: 'Editing hello.txt',
            detail: { path: 'hello.txt' },
          });

          // Request interactive approval on first codex turn
          if (codexTurnNum === 1) {
            const approvalId = 'appr_test_1';
            const decisionPromise = new Promise((resolve) => {
              self.once(`_approval_${approvalId}`, resolve);
            });
            self.emit('approval_request', {
              approvalId,
              turnId,
              agent: 'codex',
              kind: 'command',
              title: 'Run tests',
              command: 'node --test',
              paths: ['hello.txt'],
              detail: { reason: 'verify change' },
            });
            const decision = await decisionPromise;
            assert.equal(decision, 'allow');
          }

          self.emit('tool_event', {
            turnId,
            toolId: `tool_${codexTurnNum}`,
            name: 'edit_file',
            status: 'done',
            summary: 'Edited hello.txt',
            detail: { path: 'hello.txt' },
          });

          const reply = 'Implemented and tested. @agy please review.';
          self.emit('text_delta', { turnId, delta: reply });
          return { text: reply, sessionId: 'codex-sess-live', aborted: false };
        });
        createdAdapters.codex.push(adapter);
        return adapter;
      },
    },
  });

  const { url } = await app.start();
  let sse = null;

  try {
    // 1. Health check
    const health = await httpJson(url, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.clis.agy.found, true);
    assert.equal(health.data.clis.codex.found, true);

    // 2. Create two rooms to verify room-scoped toggles
    const r1Res = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Main Room', projectPath: projectDir, maxRelayTurns: 4 },
    });
    assert.equal(r1Res.status, 201);
    const room1 = r1Res.data.room;

    const r2Res = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Room Two', projectPath: projectDir2 },
    });
    assert.equal(r2Res.status, 201);
    const room2 = r2Res.data.room;

    // 3. Connect SSE
    sse = connectSse(url, room1.id);
    const snapEv = await sse.waitFor((e) => e.event === 'snapshot');
    assert.equal(snapEv.data.room.id, room1.id);

    // 4. Send human message to agy -> relays to codex (triggers approval) -> relays back to agy -> stops
    const sendRes = await httpJson(url, `/api/rooms/${room1.id}/messages`, {
      method: 'POST',
      body: { text: 'Please add a greeting feature', target: 'agy' },
    });
    assert.equal(sendRes.status, 200);

    // Wait for approval_request from codex
    const apprEv = await sse.waitFor((e) => e.event === 'approval_request');
    assert.equal(apprEv.data.approvalId, 'appr_test_1');
    assert.equal(apprEv.data.agent, 'codex');

    // Verify GET /api/rooms/:id includes pendingApprovals
    const midState = await httpJson(url, `/api/rooms/${room1.id}`);
    assert.equal(midState.data.pendingApprovals.length, 1);
    assert.equal(midState.data.pendingApprovals[0].approvalId, 'appr_test_1');

    // Approve it
    const approveRes = await httpJson(url, `/api/rooms/${room1.id}/approvals/appr_test_1`, {
      method: 'POST',
      body: { decision: 'allow' },
    });
    assert.equal(approveRes.status, 200);
    await sse.waitFor((e) => e.event === 'approval_resolved' && e.data.approvalId === 'appr_test_1');

    // Wait for final agy review message to complete
    await sse.waitFor(
      (e) => e.event === 'message_complete' && e.data.sender === 'agy' && e.data.text.includes('Review complete'),
    );

    const session1 = await app.orchestrator.getSession(room1.id);
    await session1.waitUntilIdle();

    // Verify relay_handoff events fired twice (agy->codex turn 1, codex->agy turn 2)
    const handoffs = sse.events.filter((e) => e.event === 'relay_handoff');
    assert.equal(handoffs.length, 2);
    assert.equal(handoffs[0].data.from, 'agy');
    assert.equal(handoffs[0].data.to, 'codex');
    assert.equal(handoffs[0].data.turn, 1);
    assert.equal(handoffs[1].data.from, 'codex');
    assert.equal(handoffs[1].data.to, 'agy');
    assert.equal(handoffs[1].data.turn, 2);

    // Verify native session IDs were persisted
    const finalRoomRes = await httpJson(url, `/api/rooms/${room1.id}`);
    assert.equal(finalRoomRes.data.room.agySessionId, 'agy-sess-live');
    assert.equal(finalRoomRes.data.room.codexSessionId, 'codex-sess-live');
    assert.equal(finalRoomRes.data.pendingApprovals.length, 0);

    // Verify split roles were passed to adapters
    assert.equal(createdAdapters.agy[0].calls[0].roleMode, 'planner');
    assert.equal(createdAdapters.codex[0].calls[0].roleMode, 'implementer');

    // 5. Toggle room1 to dual-write + full-auto -> verify room2 stays untouched!
    const patchRes = await httpJson(url, `/api/rooms/${room1.id}`, {
      method: 'PATCH',
      body: { roleMode: 'dual-write', permissionMode: 'full-auto' },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.room.roleMode, 'dual-write');
    assert.equal(patchRes.data.room.permissionMode, 'full-auto');
    assert.equal(createdAdapters.agy[0].roleMode, 'implementer');
    assert.equal(createdAdapters.agy[0].permissionMode, 'full-auto');
    assert.equal(createdAdapters.codex[0].permissionMode, 'full-auto');

    const room2Check = await httpJson(url, `/api/rooms/${room2.id}`);
    assert.equal(room2Check.data.room.roleMode, 'split');
    assert.equal(room2Check.data.room.permissionMode, 'sandbox-approve');
  } finally {
    if (sse) await sse.close();
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(projectDir2, { recursive: true, force: true });
  }
});

test('relay cap stops infinite ping-pong cleanly at maxRelayTurns', async () => {
  const dataDir = await makeTempDir('kilonova-cap-');
  const projectDir = await makeTempDir('kilonova-cap-proj-');

  let agyTurns = 0;
  let codexTurns = 0;

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockAgentAdapter('agy', opts, async () => {
        agyTurns += 1;
        return { text: `Ping ${agyTurns} @codex` };
      }),
      codex: (opts) => new MockAgentAdapter('codex', opts, async () => {
        codexTurns += 1;
        return { text: `Pong ${codexTurns} @agy` };
      }),
    },
  });

  const { url } = await app.start();
  try {
    const { data: { room } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Cap Room', projectPath: projectDir, maxRelayTurns: 2 },
    });

    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'Start ping pong', target: 'agy' },
    });

    const session = await app.orchestrator.getSession(room.id);
    await session.waitUntilIdle();

    // Turn 0: agy -> relay 1: codex -> relay 2: agy -> hits cap (2/2), stops!
    assert.equal(agyTurns, 2);
    assert.equal(codexTurns, 1);

    const snap = await session.getSnapshot();
    const capMsg = snap.messages.find((m) => m.meta?.reason === 'max_relay_reached');
    assert.ok(capMsg, 'Expected max_relay_reached system notice');
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('interrupt mode aborts active turn immediately and queue mode runs after active turn', async () => {
  const dataDir = await makeTempDir('kilonova-int-');
  const projectDir = await makeTempDir('kilonova-int-proj-');

  let releaseSlowTurn = null;
  let slowTurnStarted = null;
  const slowStartedPromise = new Promise((r) => { slowTurnStarted = r; });

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockAgentAdapter('agy', opts, async (self, { text }) => {
        if (text.includes('SLOW')) {
          return new Promise((resolve) => {
            self._abortFn = () => resolve({ text: 'partial...', aborted: true });
            releaseSlowTurn = () => resolve({ text: 'finished slow @codex', aborted: false });
            slowTurnStarted();
          });
        }
        return { text: `Quick answer to: ${text}`, aborted: false };
      }),
      codex: (opts) => new MockAgentAdapter('codex', opts, async (self, { text }) => {
        return { text: `Codex handled: ${text}`, aborted: false };
      }),
    },
  });

  const { url } = await app.start();
  try {
    const { data: { room } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Interrupt Room', projectPath: projectDir },
    });

    // Start a slow turn on agy
    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'SLOW task', target: 'agy' },
    });
    await slowStartedPromise;

    // Interrupt with a new human message targeting codex
    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'URGENT fix now', target: 'codex', mode: 'interrupt' },
    });

    const session = await app.orchestrator.getSession(room.id);
    await session.waitUntilIdle();

    const snap = await session.getSnapshot();
    const agyMsg = snap.messages.find((m) => m.sender === 'agy');
    const codexMsg = snap.messages.find((m) => m.sender === 'codex');
    assert.equal(agyMsg.aborted, true);
    assert.ok(codexMsg.text.includes('URGENT fix now'));
    assert.equal(releaseSlowTurn !== null, true);
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('Git and non-Git solo-to-group workspace sync detects external edits and injects into next prompt', async () => {
  const dataDir = await makeTempDir('kilonova-sync-data-');
  const gitDir = await initTempGitRepo();
  const nonGitDir = await makeTempDir('kilonova-nongit-');
  await fs.writeFile(path.join(nonGitDir, 'notes.md'), 'initial', 'utf8');

  const capturedPrompts = [];

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockAgentAdapter('agy', opts, async (self, { text, systemContext }) => {
        capturedPrompts.push({ text, systemContext });
        return { text: 'Acknowledged external edits.' };
      }),
      codex: (opts) => new MockAgentAdapter('codex', opts, async () => ({ text: 'ok' })),
    },
  });

  const { url } = await app.start();
  try {
    // 1. Git repo sync
    const { data: { room: gitRoom } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Git Sync', projectPath: gitDir },
    });

    // Simulate solo edit outside Kilonova
    await fs.writeFile(path.join(gitDir, 'hello.txt'), 'line1\nline2 from solo\n', 'utf8');
    await fs.writeFile(path.join(gitDir, 'solo-new.js'), 'export const x = 42;\n', 'utf8');

    const diffRes = await httpJson(url, `/api/rooms/${gitRoom.id}/diff`);
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.data.isGit, true);
    assert.equal(diffRes.data.files.length, 2);

    const syncRes1 = await httpJson(url, `/api/rooms/${gitRoom.id}/sync`, { method: 'POST' });
    assert.equal(syncRes1.status, 200);
    assert.equal(syncRes1.data.changed, true);
    assert.ok(syncRes1.data.summary.includes('hello.txt'));
    assert.ok(syncRes1.data.summary.includes('solo-new.js'));

    // Second sync with no further edits reports changed: false
    const syncRes2 = await httpJson(url, `/api/rooms/${gitRoom.id}/sync`, { method: 'POST' });
    assert.equal(syncRes2.data.changed, false);

    // Next turn to agy receives the synced workspace summary in prompt & systemContext!
    await httpJson(url, `/api/rooms/${gitRoom.id}/messages`, {
      method: 'POST',
      body: { text: 'Review what changed', target: 'agy' },
    });
    const gitSession = await app.orchestrator.getSession(gitRoom.id);
    await gitSession.waitUntilIdle();
    assert.equal(capturedPrompts.length, 1);
    assert.ok(capturedPrompts[0].systemContext.includes('solo-new.js'));
    assert.ok(capturedPrompts[0].text.includes('Workspace Sync Notice'));

    // 2. Non-Git folder sync fallback
    const { data: { room: ngRoom } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'NonGit Sync', projectPath: nonGitDir },
    });

    await fs.writeFile(path.join(nonGitDir, 'added.txt'), 'hello non-git', 'utf8');
    const ngSync = await httpJson(url, `/api/rooms/${ngRoom.id}/sync`, { method: 'POST' });
    assert.equal(ngSync.status, 200);
    assert.equal(ngSync.data.changed, true);
    assert.ok(ngSync.data.summary.includes('added.txt'));

    const ngSync2 = await httpJson(url, `/api/rooms/${ngRoom.id}/sync`, { method: 'POST' });
    assert.equal(ngSync2.data.changed, false);
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(gitDir, { recursive: true, force: true });
    await fs.rm(nonGitDir, { recursive: true, force: true });
  }
});

test('queue mode prioritizes queued human interjection over auto-relay, and @all avoids duplicate peer runs', async () => {
  const dataDir = await makeTempDir('kilonova-queue-data-');
  const projectDir = await makeTempDir('kilonova-queue-proj-');

  let releaseAgy = null;
  let agyStarted = null;
  const agyStartedPromise = new Promise((r) => { agyStarted = r; });
  const codexReceived = [];

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockAgentAdapter('agy', opts, async (self, { text }) => {
        if (text.includes('FIRST_SLOW')) {
          return new Promise((resolve) => {
            releaseAgy = () => resolve({ text: 'Done slow @codex', aborted: false });
            agyStarted();
          });
        }
        return { text: 'Agy @all response tagging @codex', aborted: false };
      }),
      codex: (opts) => new MockAgentAdapter('codex', opts, async (self, { text }) => {
        codexReceived.push(text);
        return { text: 'Codex done', aborted: false };
      }),
    },
  });

  const { url } = await app.start();
  try {
    const { data: { room } } = await httpJson(url, '/api/rooms', {
      method: 'POST',
      body: { name: 'Queue Room', projectPath: projectDir },
    });

    // 1. Queue mode: human queues a message while agy is running
    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'FIRST_SLOW', target: 'agy' },
    });
    await agyStartedPromise;

    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'QUEUED_HUMAN_FOLLOWUP', target: 'codex', mode: 'queue' },
    });

    releaseAgy();
    const session = await app.orchestrator.getSession(room.id);
    await session.waitUntilIdle();

    // Codex should have run ONCE with QUEUED_HUMAN_FOLLOWUP (not double-triggered by stale relay)
    assert.equal(codexReceived.length, 1);
    assert.ok(codexReceived[0].includes('QUEUED_HUMAN_FOLLOWUP'));

    // 2. @all target where agy also tags @codex -> codex runs once (upgraded to relay), not twice
    codexReceived.length = 0;
    await httpJson(url, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: { text: 'Both weigh in', target: 'all' },
    });
    await session.waitUntilIdle();
    assert.equal(codexReceived.length, 1);

    // 3. Delete room cleans up cleanly
    const delRes = await httpJson(url, `/api/rooms/${room.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.ok, true);
    const getAfterDel = await httpJson(url, `/api/rooms/${room.id}`);
    assert.equal(getAfterDel.status, 404);
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});

test('static asset serving blocks path traversal and serves index.html', async () => {
  const dataDir = await makeTempDir('kilonova-static-data-');
  const publicDir = await makeTempDir('kilonova-static-pub-');
  await fs.writeFile(path.join(publicDir, 'index.html'), '<h1>Kilonova</h1>', 'utf8');

  const app = await createKilonovaServer({ port: 0, dataDir, publicDir });
  const { url } = await app.start();
  try {
    const res = await fetch(`${url}/`);
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/html'));
    assert.equal(await res.text(), '<h1>Kilonova</h1>');

    const trav = await fetch(`${url}/..%2Fpackage.json`);
    assert.ok(trav.status === 403 || trav.status === 404);
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(publicDir, { recursive: true, force: true });
  }
});

test('RoomSession.getLiveSnapshot exposes streaming activeMessage, maxRelayTurns, and persisted relay_handoff', async () => {
  const dataDir = await makeTempDir('kilonova-live-snap-data-');
  const projectDir = await makeTempDir('kilonova-live-snap-proj-');

  let releaseAgy;
  let agyReady;
  const agyReadyPromise = new Promise((r) => { agyReady = r; });

  const app = await createKilonovaServer({
    port: 0,
    dataDir,
    adapterFactories: {
      agy: (opts) => new MockAgentAdapter('agy', opts, async (self, { turnId }) => {
        self.emit('text_delta', { turnId, delta: 'Planning spec... @codex' });
        return new Promise((resolve) => {
          releaseAgy = () => resolve({ text: 'Planning spec... @codex', aborted: false });
          agyReady();
        });
      }),
      codex: (opts) => new MockAgentAdapter('codex', opts, async () => ({
        text: 'Implemented cleanly!',
        aborted: false,
      })),
    },
  });

  try {
    const room = await app.orchestrator.createRoom({
      name: 'Live Snap',
      projectPath: projectDir,
      maxRelayTurns: 4,
    });
    const session = await app.orchestrator.getOrCreateSession(room.id);

    await session.sendHumanMessage({ text: 'Build module Y', target: 'auto' });
    await agyReadyPromise;

    const liveSnap = await session.getLiveSnapshot();
    assert.equal(liveSnap.status.activeAgent, 'agy');
    assert.equal(liveSnap.status.maxRelayTurns, 4);
    assert.equal(liveSnap.activeMessage.status, 'streaming');
    assert.equal(liveSnap.activeMessage.text, 'Planning spec... @codex');
    assert.equal(
      liveSnap.recentMessages.filter((m) => m.id === liveSnap.activeMessage.id).length,
      1,
    );

    releaseAgy();
    await session.waitUntilIdle();

    const afterSnap = await session.getLiveSnapshot();
    assert.equal(afterSnap.activeMessage, null);
    assert.equal(afterSnap.status.activeAgent, null);
    const handoff = afterSnap.recentMessages.find((m) => m.kind === 'relay_handoff');
    assert.ok(handoff, 'Expected persisted relay_handoff message');
    assert.equal(handoff.meta.from, 'agy');
    assert.equal(handoff.meta.to, 'codex');
    assert.equal(handoff.meta.turn, 1);
    assert.equal(handoff.meta.maxTurns, 4);
  } finally {
    await app.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});


