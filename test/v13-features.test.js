import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isQuotaOrRateLimitError } from '../src/providers.js';
import { SharedHub } from '../src/hub.js';
import { createMcpServer } from '../src/mcp/server.js';

const tempDirs = [];

async function makeTempDir(prefix = 'kilonova-v13-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeAdapter extends EventEmitter {
  constructor(options, behavior) {
    super();
    this.options = options;
    this.behavior = behavior;
    this.sessionId = options.sessionId || `sess_${Math.random().toString(36).slice(2, 8)}`;
    this.ready = false;
  }
  async start() {
    this.ready = true;
    return { sessionId: this.sessionId };
  }
  async sendTurn(params) {
    return this.behavior(params, this);
  }
  async updateConfig() {}
  async interrupt() {}
  async dispose() { this.ready = false; }
  getStatus() {
    return { agent: 'codex', ready: this.ready, busy: false, sessionId: this.sessionId };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('v1.3 Quota exhaustion auto-failover', () => {
  it('classifies quota/rate-limit errors accurately without false positives on cancellation', () => {
    assert.equal(isQuotaOrRateLimitError('HTTP 429 Too Many Requests'), true);
    assert.equal(isQuotaOrRateLimitError('RESOURCE_EXHAUSTED: insufficient_quota'), true);
    assert.equal(isQuotaOrRateLimitError('官方额度耗尽，请稍后再试'), true);
    assert.equal(isQuotaOrRateLimitError('Job cancelled before start'), false);
    assert.equal(isQuotaOrRateLimitError('ENOENT: file not found'), false);
  });

  it('auto-switches RoomSession to fallback provider on 429 and replays room history seamlessly', async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, 'repo');
    await fs.mkdir(projectDir, { recursive: true });

    const seenCalls = [];
    const hub = new SharedHub({
      dataDir: path.join(root, 'data'),
      detectClisFn: async () => ({ agy: { found: true }, codex: { found: true } }),
      adapterFactories: {
        codex: async (opts) => new FakeAdapter(opts, async (params, adapter) => {
          seenCalls.push({ apiProvider: opts.apiProvider, text: params.text });
          if (!opts.apiProvider) {
            throw new Error('HTTP 429 Too Many Requests: quota_exceeded');
          }
          const reply = 'Recovered via backup relay provider!';
          adapter.emit('text_delta', { turnId: params.turnId, delta: reply });
          return { text: reply, sessionId: adapter.sessionId, aborted: false };
        }),
      },
    });
    await hub.init();

    try {
      const backup = await hub.saveProvider({
        agent: 'codex',
        name: 'Backup Relay',
        mode: 'api',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-backup-test',
        defaultModel: 'gpt-backup',
      });
      hub._providerCatalogs.set(backup.id, {
        at: Date.now(),
        promise: Promise.resolve({ status: 'ok', source: 'custom', models: [{ id: 'gpt-backup' }] }),
        result: { status: 'ok', source: 'custom', models: [{ id: 'gpt-backup' }] },
      });

      const room = await hub.orchestrator.createRoom({
        name: 'Failover Room',
        projectPath: projectDir,
        codexFallbackProviderId: backup.id,
      });
      const session = await hub.orchestrator.getSession(room.id);
      await session.postHumanMessage({ text: 'Run task please', target: 'codex' });
      await session.waitUntilIdle('all');

      const updatedRoom = await hub.store.getRoom(room.id);
      assert.equal(updatedRoom.codexProviderId, backup.id);
      assert.equal(seenCalls.length, 2);
      assert.equal(seenCalls[0].apiProvider, false);
      assert.equal(seenCalls[1].apiProvider, true);

      const messages = await hub.store.getMessages(room.id);
      assert.ok(messages.some((m) => m.meta?.reason === 'quota_auto_failover' && m.meta?.toProviderId === backup.id));
      assert.ok(messages.some((m) => m.sender === 'codex' && m.text.includes('Recovered via backup relay provider!')));

      await hub.updateRoom(room.id, { codexProviderId: null, codexFallbackProviderId: backup.id });
      await hub.deleteProvider(backup.id);
      const afterDel = await hub.store.getRoom(room.id);
      assert.equal(afterDel.codexFallbackProviderId, null);
    } finally {
      await hub.dispose();
    }
  });

  it('auto-switches delegated worker jobs (SharedHub.startJob) on RESOURCE_EXHAUSTED', async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, 'repo');
    await fs.mkdir(projectDir, { recursive: true });

    const hub = new SharedHub({
      dataDir: path.join(root, 'data'),
      detectClisFn: async () => ({ agy: { found: true }, codex: { found: true } }),
      adapterFactories: {
        codex: async (opts) => new FakeAdapter(opts, async (params, adapter) => {
          if (!opts.apiProvider) {
            return { text: '', error: 'RESOURCE_EXHAUSTED: out of quota', aborted: false };
          }
          const reply = 'Worker succeeded on fallback provider';
          adapter.emit('text_delta', { turnId: params.turnId, delta: reply });
          return { text: reply, sessionId: adapter.sessionId, aborted: false };
        }),
      },
    });
    await hub.init();

    try {
      const backup = await hub.saveProvider({
        agent: 'codex',
        name: 'Worker Backup',
        mode: 'api',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-worker-backup',
        defaultModel: 'gpt-worker',
      });
      hub._providerCatalogs.set(backup.id, {
        at: Date.now(),
        promise: Promise.resolve({ status: 'ok', source: 'custom', models: [{ id: 'gpt-worker' }] }),
        result: { status: 'ok', source: 'custom', models: [{ id: 'gpt-worker' }] },
      });

      const { room } = await hub.bindRoom({
        projectPath: projectDir,
        name: 'Worker Failover',
        codexFallbackProviderId: backup.id,
      });

      const { job } = await hub.startJob(room.id, {
        caller: 'agy',
        target: 'codex',
        action: 'ask',
        prompt: 'Check failover',
      });

      assert.equal(job.status, 'done');
      assert.match(job.output, /Worker succeeded on fallback provider/);
      const updatedRoom = await hub.store.getRoom(room.id);
      assert.equal(updatedRoom.codexProviderId, backup.id);
    } finally {
      await hub.dispose();
    }
  });
});

describe('v1.3 MCP server actions (get_diff & fallback provider)', () => {
  it('supports get_diff and fallback provider updates via kilonova_room_control', async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, 'proj');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'hello.js'), 'export const x = 1;\n', 'utf8');

    const mcp = createMcpServer({
      dataDir: path.join(root, 'data'),
      detectClisFn: async () => ({ agy: { found: true }, codex: { found: true } }),
    });

    try {
      const bound = await mcp.executeTool('kilonova_room_bind', { projectPath: projectDir, name: 'MCP v1.3' });
      const roomId = bound.structuredContent.room.id;

      const savedProv = await mcp.executeTool('kilonova_room_control', {
        action: 'save_provider',
        provider: { agent: 'codex', name: 'MCP Backup', mode: 'api', baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-1' },
      });
      const backupId = savedProv.structuredContent.provider.id;

      const updated = await mcp.executeTool('kilonova_room_control', {
        action: 'update',
        roomId,
        codexFallbackProviderId: backupId,
      });
      assert.equal(updated.structuredContent.room.codexFallbackProviderId, backupId);

      const diffRes = await mcp.executeTool('kilonova_room_control', { action: 'get_diff', roomId });
      assert.equal(diffRes.structuredContent.action, 'get_diff');
      assert.ok(diffRes.structuredContent.diff);
    } finally {
      await mcp.close();
    }
  });
});
