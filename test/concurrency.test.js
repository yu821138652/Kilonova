import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireProcessLease, withFileLock } from '../src/file-lock.js';
import { SharedHub } from '../src/hub.js';
import { RoomStore } from '../src/store.js';
import { ProviderStore } from '../src/providers.js';
import { inspectWorkspaceDiff } from '../src/git-sync.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kn-concurrency-'));
  const projectPath = path.join(root, 'project');
  await fs.mkdir(projectPath);
  const dataDir = path.join(root, 'data');
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, dataDir, projectPath, cleanup };
}

const workerScript = `
  import { SharedHub } from './src/hub.js';
  const [, dataDir, projectPath, owner] = process.argv;
  const hub = new SharedHub({ dataDir, detectClisFn: async () => ({}) });
  await hub.init();
  let release;
  process.on('message', async ({ op, roomId, n }) => {
    switch (op) {
      case 'create':
        process.send((await hub.store.createRoom({ name: owner, projectPath })).id);
        break;
      case 'decision':
        await hub.recordDecision(roomId, { title: owner + n });
        process.send(true);
        break;
      case 'metadata': {
        const agent = owner === 'relay' ? 'agy' : 'codex';
        await hub.upsertTask(roomId, { title: owner });
        await hub.claimLease(roomId, { agent, patterns: [owner + '.js'] });
        await hub._saveJob(roomId, { id: owner, status: 'done' });
        await hub.getIncrementalContext(roomId, agent, { includeDiff: false });
        process.send(true);
        break;
      }
      case 'claim':
        try { release = await hub._claimCodexWriter(roomId, owner); }
        catch (err) {
          if (!err.message.includes('其他进程')) throw err;
          process.send(false);
          break;
        }
        process.send(true);
        break;
      case 'release':
        await release?.();
        process.send(true);
        break;
    }
  });
  process.send('ready');
`;

test('two Node processes retain both rooms and all 20 decisions, with one Codex writer', { timeout: 20000 }, async t => {
  const { dataDir, projectPath, cleanup } = await fixture(t);
  const workers = await Promise.all(['relay', 'worker'].map(async owner => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, dataDir, projectPath, owner], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    cleanup.push(async () => {
      if (child.connected) child.disconnect();
      await exited;
    });
    const receive = async () => {
      const [value] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
      return value;
    };
    assert.equal(await receive(), 'ready');
    return msg => {
      const reply = receive();
      child.send(msg);
      return reply;
    };
  }));
  const both = msg => Promise.all(workers.map(send => send(msg)));
  const ids = await both({ op: 'create' });
  const store = new RoomStore(dataDir);
  assert.deepEqual((await store.listRooms()).map(r => r.id).sort(), [...ids].sort());
  const roomId = ids[0];
  for (let n = 0; n < 10; n++) await both({ op: 'decision', n, roomId });
  const { decisions } = await store.readLedger(roomId);
  assert.equal(decisions.length, 20);
  assert.equal(new Set(decisions.map(d => d.title)).size, 20);
  await store.appendMessage(roomId, { sender: 'human', text: 'cursor marker' });
  await both({ op: 'metadata', roomId });
  const ledger = await store.readLedger(roomId);
  assert.equal(ledger.tasks.length, 2);
  assert.equal(ledger.decisions.length, 20);
  assert.equal(ledger.cursors.agy.messageSeq, 1);
  assert.equal(ledger.cursors.codex.messageSeq, 1);
  assert.equal((await store.readLeases(roomId)).leases.length, 2);
  assert.equal((await store.readJobs(roomId)).jobs.length, 2);
  const claimed = await both({ op: 'claim', roomId });
  assert.equal(claimed.filter(Boolean).length, 1);
  await both({ op: 'release' });
  assert.equal(await workers[claimed.indexOf(false)]({ op: 'claim', roomId }), true);
  await both({ op: 'release' });
});

test('remote cancellation interrupts the execution owner once and survives late progress and success', { timeout: 10000 }, async t => {
  const { projectPath, dataDir, cleanup } = await fixture(t);
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let interrupts = 0;
  const adapter = Object.assign(new EventEmitter(), {
    sessionId: 'mock',
    async start() { return { sessionId: this.sessionId }; },
    async sendTurn() { started.resolve(); return reply.promise; },
    async interrupt() { interrupts++; reply.resolve({ text: 'late result' }); },
    async dispose() {},
  });
  const options = { dataDir, detectClisFn: async () => ({}) };
  const owner = new SharedHub({ ...options, adapterFactories: { codex: () => adapter } });
  const remote = new SharedHub(options);
  cleanup.push(async () => {
    reply.resolve({ aborted: true });
    await Promise.all([remote.dispose(), owner.dispose()]);
  });
  await owner.init();
  const { id } = await owner.store.createRoom({ name: 'cancel', projectPath });
  const { job } = await owner.startJob(id, { target: 'codex', prompt: 'wait', async: true, timeoutMs: 5000 });
  const done = owner.waitForJob(job.id);
  await started.promise;
  const requested = await remote.cancelJob(id, job.id);
  assert.equal(requested.status, 'cancelling');
  assert.ok(requested.cancelRequestedAt);
  await owner._saveJob(id, { ...job, status: 'running' });
  assert.equal((await done).status, 'cancelled');
  assert.equal(interrupts, 1);
  await owner._saveJob(id, { ...job, status: 'done', completedAt: new Date().toISOString() });
  const saved = await remote.getJob(id, job.id);
  assert.equal(saved.cancelRequestedAt, requested.cancelRequestedAt);
  assert.equal(saved.status, 'cancelled');
  assert.equal((await owner.store.getMessages(id)).some(m => m.text === 'late result'), false);
});

test('room paths are confined and bytewise JSONL tails match full history', async t => {
  const { dataDir, projectPath } = await fixture(t);
  const store = new RoomStore(dataDir);
  for (const id of ['', null, '..', '../x', 'a/b', 'a\\b', 'a\n', 'C:foo', '\0']) {
    assert.throws(() => store.getRoomDir(id), /Invalid roomId/);
  }
  await store.init();
  const { id } = await store.createRoom({ projectPath, name: 'tail' });
  const file = path.join(store.getRoomDir(id), 'messages.jsonl');
  const lines = ['{"id":1}', '', JSON.stringify({ text: '中文🌟'.repeat(22000) }), 'broken', '{"id":3}'];
  for (const suffix of ['', '\n', '\r\n{']) {
    await fs.writeFile(file, lines.join('\r\n') + suffix);
    const full = await store.getMessages(id);
    assert.equal(full.length, 3);
    for (const limit of [1, 2, 3, 20]) assert.deepEqual(await store.getMessages(id, { limit }), full.slice(-limit));
  }
});

test('leases heartbeat, preserve live owners, recover dead PIDs and release only their own token', async t => {
  const { root, cleanup } = await fixture(t);
  const file = path.join(root, 'lease');
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  const release = await acquireProcessLease(file, { owner: 'relay', heartbeatMs: 20 });
  cleanup.push(release);
  const initial = await read();
  await delay(100);
  assert.ok((await read()).updatedAt > initial.updatedAt);
  await assert.rejects(withFileLock(file, () => assert.fail(), { staleMs: 0, timeoutMs: 20 }), { code: 'ELOCKED' });
  await fs.rename(file, file + '.old');
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  await once(child, 'exit');
  await fs.writeFile(file, JSON.stringify({ pid: child.pid, token: 'replacement', updatedAt: 1 }));
  await release();
  assert.equal((await read()).token, 'replacement');
  await withFileLock(file, async () => assert.equal((await read()).pid, process.pid), { staleMs: 10 });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('provider mutations recover a stale empty legacy lock', async t => {
  const { root } = await fixture(t);
  const provider = new ProviderStore(root);
  const file = provider.file + '.lock';
  await fs.writeFile(file, '');
  await fs.utimes(file, new Date(0), new Date(0));
  const preset = await provider.create({ agent: 'codex', name: 'local', mode: 'cli' });
  assert.equal((await provider.getRaw(preset.id)).name, 'local');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('large Git diffs are limited to 100 files and report omitted entries', async t => {
  const { projectPath } = await fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: projectPath, windowsHide: true });
  await Promise.all(Array.from({ length: 105 }, (_, i) => fs.writeFile(path.join(projectPath, 'f' + i), 'test')));
  const result = await inspectWorkspaceDiff(projectPath);
  assert.equal(result.files.length, 100);
  assert.match(result.summary, /另有 5 个未展开/);
});
