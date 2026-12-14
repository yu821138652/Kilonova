import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  createMcpServer,
} from '../src/mcp/server.js';
import { createSharedHub } from '../src/hub.js';

function createStdioRpcHarness(serverOptions) {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();

  const server = createMcpServer({
    ...serverOptions,
    input: clientToServer,
    output: serverToClient,
  });
  server.start();

  const pending = new Map();
  let nextId = 1;
  let buf = '';
  const rawFrames = [];

  serverToClient.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      rawFrames.push(line);
      const parsed = JSON.parse(line);
      if (parsed.id !== undefined && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id);
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });

  function request(method, params) {
    const id = nextId++;
    const frame = params === undefined
      ? { jsonrpc: '2.0', id, method }
      : { jsonrpc: '2.0', id, method, params };
    clientToServer.write(`${JSON.stringify(frame)}\n`);
    return new Promise((resolve) => pending.set(id, resolve));
  }

  function notify(method, params) {
    const frame = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    clientToServer.write(`${JSON.stringify(frame)}\n`);
  }

  return { server, request, notify, rawFrames, clientToServer, serverToClient };
}

function createMockAdapterFactory(agent, behavior = {}) {
  return (options) => {
    const adapter = new EventEmitter();
    adapter.agent = agent;
    adapter.sessionId = options.sessionId || `${agent}_sess_mock_1`;
    adapter.roleMode = options.roleMode;
    adapter.permissionMode = options.permissionMode;
    adapter.roomName = options.roomName || null;
    adapter.ready = false;
    adapter.busy = false;
    let activeAbort = null;

    adapter.start = async () => {
      adapter.ready = true;
      adapter.emit('session_info', { agent, sessionId: adapter.sessionId });
      return { sessionId: adapter.sessionId };
    };

    adapter.sendTurn = async ({ turnId, text }) => {
      adapter.busy = true;
      try {
        if (behavior.hangUntilInterrupt) {
          return await new Promise((resolve) => {
            adapter.emit('text_delta', { turnId, delta: 'Working on background job...' });
            activeAbort = () => {
              const res = { text: 'Working on background job...', sessionId: adapter.sessionId, aborted: true };
              adapter.emit('turn_complete', { turnId, ...res });
              resolve(res);
            };
          });
        }
        const reply = behavior.replyFn
          ? behavior.replyFn({ turnId, text, options })
          : `[${agent}] Completed task cleanly.`;
        adapter.emit('text_delta', { turnId, delta: reply });
        const res = { text: reply, sessionId: adapter.sessionId, aborted: false };
        adapter.emit('turn_complete', { turnId, ...res });
        return res;
      } finally {
        adapter.busy = false;
        activeAbort = null;
      }
    };

    adapter.interrupt = async () => {
      if (activeAbort) activeAbort();
    };

    adapter.updateConfig = async ({ roleMode, permissionMode }) => {
      if (roleMode) adapter.roleMode = roleMode;
      if (permissionMode) adapter.permissionMode = permissionMode;
    };

    adapter.dispose = async () => {
      if (activeAbort) activeAbort();
      adapter.ready = false;
      adapter.busy = false;
    };

    adapter.getStatus = () => ({
      agent,
      ready: adapter.ready,
      busy: adapter.busy,
      sessionId: adapter.sessionId,
      roleMode: adapter.roleMode,
      permissionMode: adapter.permissionMode,
      binaryPath: `/mock/${agent}`,
    });

    return adapter;
  };
}

test('MCP server: full stdio NDJSON lifecycle, MCP App metadata, and SharedHub tool flow', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-test-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'demo-project');
  const subDir = path.join(projectDir, 'src');
  const customHtmlPath = path.join(tmpBase, 'mcp-app.html');

  await fs.mkdir(subDir, { recursive: true });
  await fs.writeFile(path.join(subDir, 'app.js'), 'export const ok = true;\n', 'utf8');
  await fs.writeFile(customHtmlPath, '<!doctype html><html><body>Kilonova MCP App Test</body></html>', 'utf8');

  let hangNextCodexTurn = false;
  const hub = createSharedHub({
    dataDir,
    adapterFactories: {
      codex: (opts) => createMockAdapterFactory('codex', {
        hangUntilInterrupt: hangNextCodexTurn,
        replyFn: ({ text }) => `Implemented spec cleanly (${text.includes('acceptance') || text.includes('Criteria') ? 'bounded' : 'ok'}).`,
      })(opts),
      agy: (opts) => createMockAdapterFactory('agy', {
        replyFn: () => 'Adversarial review complete: no critical defects found.',
      })(opts),
    },
  });
  await hub.init();

  const harness = createStdioRpcHarness({
    hub,
    mcpAppHtmlPath: customHtmlPath,
    detectClisFn: async () => ({
      agy: { found: true, version: '1.5.11' },
      codex: { found: true, version: 'codex-cli 0.177.1' },
    }),
  });

  try {
    // 1. initialize + notifications/initialized + ping
    const initRes = await harness.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);
    assert.equal(initRes.result.serverInfo.name, 'kilonova');
    assert.equal(initRes.result.serverInfo.version, '1.0.0');

    harness.notify('notifications/initialized');
    const pingRes = await harness.request('ping');
    assert.deepEqual(pingRes.result, {});

    // 2. tools/list verifies all 9 tools + clean single aux_pane/global entrypoint on kilonova_room_sync
    const toolsRes = await harness.request('tools/list');
    const tools = toolsRes.result.tools;
    assert.equal(tools.length, 9);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.equal(byName.kilonova_room_sync._meta.ui.resourceUri, APP_RESOURCE_URI);
    assert.equal(byName.kilonova_room_bind._meta, undefined);
    assert.equal(byName.kilonova_collaborate._meta, undefined);
    assert.equal(byName.kilonova_room_control._meta, undefined);
    assert.equal(byName.kilonova_delegate._meta, undefined);
    assert.equal(byName.kilonova_job_status._meta, undefined);
    const entrypoints = byName.kilonova_room_sync._meta['com.google.antigravity/ui'].entrypoints;
    const auxEntry = entrypoints.find((e) => e.type === 'aux_pane');
    assert.ok(auxEntry);
    assert.equal(auxEntry.hideFloatingComposer, true);
    assert.ok(entrypoints.some((e) => e.type === 'global'));

    // 3. resources/list & resources/read return exact MCP App MIME type
    const resList = await harness.request('resources/list');
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, APP_RESOURCE_URI);
    assert.equal(resList.result.resources[0].mimeType, APP_MIME_TYPE);

    const resRead = await harness.request('resources/read', { uri: APP_RESOURCE_URI });
    assert.equal(resRead.result.contents[0].mimeType, APP_MIME_TYPE);
    assert.match(resRead.result.contents[0].text, /Kilonova MCP App Test/);

    const badRes = await harness.request('resources/read', { uri: 'ui://kilonova/nope' });
    assert.equal(badRes.error.code, -32002);

    // 4. kilonova_room_bind
    const bindRes = await harness.request('tools/call', {
      name: 'kilonova_room_bind',
      arguments: { projectPath: projectDir, name: 'Demo Collab Room', caller: 'agy' },
    });
    assert.equal(bindRes.result.isError, undefined);
    const roomId = bindRes.result.structuredContent.room.id;
    assert.ok(roomId);
    assert.equal(bindRes.result.structuredContent.room.name, 'Demo Collab Room');
    assert.match(bindRes.result.content[0].text, /Demo Collab Room/);

    // 5. kilonova_lease_files: claim -> conflict -> release
    const claimCodex = await harness.request('tools/call', {
      name: 'kilonova_lease_files',
      arguments: {
        roomId,
        action: 'claim',
        agent: 'codex',
        patterns: ['src/*.js'],
        reason: 'Implementing core handler',
        ttlMinutes: 10,
      },
    });
    assert.equal(claimCodex.result.structuredContent.leases.length, 1);
    assert.equal(claimCodex.result.structuredContent.conflicts.length, 0);

    const claimAgyConflict = await harness.request('tools/call', {
      name: 'kilonova_lease_files',
      arguments: {
        projectPath: subDir, // Subdirectory resolution must match bound parent room!
        action: 'claim',
        agent: 'agy',
        patterns: ['src/app.js'],
        reason: 'Quick edit attempt',
      },
    });
    assert.equal(claimAgyConflict.result.structuredContent.conflicts.length, 1);
    assert.equal(claimAgyConflict.result.structuredContent.conflicts[0].heldBy, 'codex');

    const releaseRes = await harness.request('tools/call', {
      name: 'kilonova_lease_files',
      arguments: { roomId, action: 'release', agent: 'codex' },
    });
    assert.equal(releaseRes.result.structuredContent.leases.length, 1);
    assert.equal(releaseRes.result.structuredContent.leases[0].agent, 'agy');

    // 6. kilonova_record_handoff with decision + task + evidence
    const handoffRes = await harness.request('tools/call', {
      name: 'kilonova_record_handoff',
      arguments: {
        roomId,
        from: 'agy',
        to: 'codex',
        summary: 'Spec finalized for app.js',
        decision: { title: 'Use ESM', summary: 'Zero external npm deps on Node 24' },
        task: { title: 'Implement app.js', status: 'in_progress', owner: 'codex' },
        changedFiles: ['src/app.js'],
        testEvidence: 'design reviewed',
      },
    });
    const ledger = handoffRes.result.structuredContent.ledger;
    assert.equal(ledger.decisions.length, 1);
    assert.equal(ledger.tasks.length, 1);
    assert.equal(ledger.handoffs.length, 1);

    // 7. kilonova_delegate sync implement
    const syncJobRes = await harness.request('tools/call', {
      name: 'kilonova_delegate',
      arguments: {
        roomId,
        caller: 'agy',
        target: 'codex',
        action: 'implement',
        prompt: 'Add greet() to src/app.js',
        files: ['src/app.js'],
        acceptanceCriteria: ['node --check passes'],
        async: false,
      },
    });
    assert.equal(syncJobRes.result.structuredContent.job.status, 'done');
    assert.match(syncJobRes.result.structuredContent.job.output, /Implemented spec cleanly/);

    // 8. kilonova_delegate async + kilonova_job_status + kilonova_job_cancel
    hangNextCodexTurn = true;
    const asyncJobRes = await harness.request('tools/call', {
      name: 'kilonova_delegate',
      arguments: {
        roomId,
        caller: 'agy',
        target: 'codex',
        action: 'adversarial_review',
        prompt: 'Audit edge cases in src/app.js',
        async: true,
      },
    });
    const asyncJobId = asyncJobRes.result.structuredContent.job.id;
    assert.equal(asyncJobRes.result.structuredContent.job.status, 'running');

    const statusRes = await harness.request('tools/call', {
      name: 'kilonova_job_status',
      arguments: { roomId, jobId: asyncJobId },
    });
    assert.equal(statusRes.result.structuredContent.job.id, asyncJobId);
    assert.equal(statusRes.result.structuredContent.job.status, 'running');
    assert.equal(statusRes.result.structuredContent.liveStatus.activeAgent, 'codex');
    assert.equal(statusRes.result.structuredContent.activeMessage?.id, `live_${asyncJobId}`);
    assert.ok(
      statusRes.result.structuredContent.recentMessages.some(
        (m) => m.sender === 'agy' && m.target === 'codex' && m.text.includes('Audit edge cases'),
      ),
    );

    const cancelRes = await harness.request('tools/call', {
      name: 'kilonova_job_cancel',
      arguments: { roomId, jobId: asyncJobId },
    });
    assert.equal(cancelRes.result.structuredContent.job.status, 'cancelled');

    // 8b. kilonova_room_control(action="create") allows creating a second distinct room for the same projectPath
    const secondRoomRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'create', projectPath: projectDir, name: 'Second Topic Room' },
    });
    assert.equal(secondRoomRes.result.isError, undefined);
    const secondRoomId = secondRoomRes.result.structuredContent.room.id;
    assert.notEqual(secondRoomId, roomId);
    assert.equal(secondRoomRes.result.structuredContent.rooms.length, 2);

    // 9. kilonova_room_sync with empty {} (Antigravity side-pane / global entrypoint launch)
    const emptySyncRes = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: {},
    });
    assert.equal(emptySyncRes.result.structuredContent.rooms.length, 2);
    const explicitOrigSync = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: { roomId },
    });
    assert.equal(explicitOrigSync.result.structuredContent.room.id, roomId);
    assert.ok(explicitOrigSync.result.structuredContent.jobs.length >= 2);
    assert.equal(explicitOrigSync.result.structuredContent.ledger.decisions.length, 1);

    // Every frame written to stdout must be valid JSON-RPC (no stray console logs).
    assert.ok(harness.rawFrames.length >= 10);
    for (const frame of harness.rawFrames) {
      const obj = JSON.parse(frame);
      assert.equal(obj.jsonrpc, '2.0');
    }
  } finally {
    await harness.server.close();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
});

test('MCP server: empty kilonova_room_sync({}) does not advance cursor and preserves recentMessages across refresh & job_status', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-refresh-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'room-proj');
  await fs.mkdir(projectDir, { recursive: true });

  const hub = createSharedHub({ dataDir });
  await hub.init();

  const { room } = await hub.bindRoom({ projectPath: projectDir, name: 'Kilonova测试' });
  await hub.store.appendMessage(room.id, { sender: 'human', role: 'human', kind: 'chat', text: '测试消息 1' });
  await hub.store.appendMessage(room.id, { sender: 'codex', role: 'implementer', kind: 'chat', text: '测试回复 2' });
  await hub.store.appendMessage(room.id, { sender: 'agy', role: 'planner', kind: 'chat', text: '测试评审 3' });

  const harness = createStdioRpcHarness({
    hub,
    detectClisFn: async () => ({
      agy: { found: true, version: '1.5.11' },
      codex: { found: true, version: 'codex-cli 0.177.1' },
    }),
  });
  try {
    // 1. First empty entrypoint call kilonova_room_sync({}) must NOT advance cursor
    const sync1 = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: {},
    });
    const sc1 = sync1.result.structuredContent;
    assert.equal(sc1.room.name, 'Kilonova测试');
    assert.equal(sc1.recentMessages.length, 3);
    assert.equal(sc1.unseenMessages.length, 3);

    // 2. Second empty entrypoint call must STILL see all 3 unseenMessages AND recentMessages
    const sync2 = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: {},
    });
    const sc2 = sync2.result.structuredContent;
    assert.equal(sc2.recentMessages.length, 3);
    assert.equal(sc2.unseenMessages.length, 3);

    // 3. Calling kilonova_job_status with 0 jobs must STILL preserve recentMessages
    const jobRes = await harness.request('tools/call', {
      name: 'kilonova_job_status',
      arguments: { roomId: room.id },
    });
    assert.equal(jobRes.result.structuredContent.jobs.length, 0);
    assert.equal(jobRes.result.structuredContent.recentMessages.length, 3);

    // 4. Explicit caller sync advances cursor, yet recentMessages still retains full room history
    const explicitSync1 = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: { roomId: room.id, caller: 'agy' },
    });
    assert.equal(explicitSync1.result.structuredContent.unseenMessages.length, 3);
    assert.equal(explicitSync1.result.structuredContent.recentMessages.length, 3);

    const explicitSync2 = await harness.request('tools/call', {
      name: 'kilonova_room_sync',
      arguments: { roomId: room.id, caller: 'agy' },
    });
    assert.equal(explicitSync2.result.structuredContent.unseenMessages.length, 0);
    assert.equal(explicitSync2.result.structuredContent.recentMessages.length, 3);
  } finally {
    await harness.server.close();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
});

test('MCP server v1.0: kilonova_room_control & kilonova_collaborate autonomous multi-round relay, live streaming, inline approval, and interrupt', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-v03-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'swarm-proj');
  await fs.mkdir(projectDir, { recursive: true });

  let agyTurnCount = 0;
  let codexTurnCount = 0;

  const adapterFactories = {
    agy: (options) => {
      const adapter = new EventEmitter();
      adapter.agent = 'agy';
      adapter.sessionId = options.sessionId || 'agy_swarm_1';
      adapter.roleMode = options.roleMode;
      adapter.permissionMode = options.permissionMode;
      adapter.ready = false;
      adapter.busy = false;
      let abortFn = null;

      adapter.start = async () => {
        adapter.ready = true;
        adapter.emit('session_info', { agent: 'agy', sessionId: adapter.sessionId });
        return { sessionId: adapter.sessionId };
      };
      adapter.sendTurn = async ({ turnId, text }) => {
        adapter.busy = true;
        agyTurnCount += 1;
        try {
          if (text.includes('HANG_FOR_INTERRUPT')) {
            adapter.emit('text_delta', { turnId, delta: 'Working before interrupt...' });
            return await new Promise((resolve) => {
              abortFn = () => {
                const res = { text: 'Working before interrupt...', sessionId: adapter.sessionId, aborted: true };
                adapter.emit('turn_complete', { turnId, ...res });
                resolve(res);
              };
            });
          }
          if (agyTurnCount === 1) {
            adapter.emit('thought_delta', { turnId, delta: 'Designing bounded spec...' });
            adapter.emit('tool_event', {
              turnId,
              toolId: 'agy_t1',
              name: 'read_file',
              status: 'done',
              summary: 'Read package.json',
              detail: { paths: ['package.json'] },
            });
            const reply = 'Spec ready: add greet(). @codex please implement and run tests.';
            adapter.emit('text_delta', { turnId, delta: reply });
            const res = { text: reply, sessionId: adapter.sessionId, aborted: false };
            adapter.emit('turn_complete', { turnId, ...res });
            return res;
          }
          const finalReply = '评审通过！Codex 的实现和测试全部达标，任务完成。';
          adapter.emit('text_delta', { turnId, delta: finalReply });
          const res = { text: finalReply, sessionId: adapter.sessionId, aborted: false };
          adapter.emit('turn_complete', { turnId, ...res });
          return res;
        } finally {
          adapter.busy = false;
          abortFn = null;
        }
      };
      adapter.interrupt = async () => {
        if (abortFn) abortFn();
      };
      adapter.updateConfig = async ({ roleMode, permissionMode }) => {
        if (roleMode) adapter.roleMode = roleMode;
        if (permissionMode) adapter.permissionMode = permissionMode;
      };
      adapter.dispose = async () => {
        if (abortFn) abortFn();
        adapter.ready = false;
        adapter.busy = false;
      };
      adapter.getStatus = () => ({
        agent: 'agy',
        ready: adapter.ready,
        busy: adapter.busy,
        sessionId: adapter.sessionId,
        roleMode: adapter.roleMode,
        permissionMode: adapter.permissionMode,
        binaryPath: '/mock/agy',
      });
      return adapter;
    },
    codex: (options) => {
      const adapter = new EventEmitter();
      adapter.agent = 'codex';
      adapter.sessionId = options.sessionId || 'codex_swarm_1';
      adapter.roleMode = options.roleMode;
      adapter.permissionMode = options.permissionMode;
      adapter.ready = false;
      adapter.busy = false;
      let pendingApprovalResolve = null;

      adapter.start = async () => {
        adapter.ready = true;
        adapter.emit('session_info', { agent: 'codex', sessionId: adapter.sessionId });
        return { sessionId: adapter.sessionId };
      };
      adapter.sendTurn = async ({ turnId }) => {
        adapter.busy = true;
        codexTurnCount += 1;
        try {
          adapter.emit('text_delta', { turnId, delta: 'Preparing tests...' });
          adapter.emit('tool_event', {
            turnId,
            toolId: 'codex_cmd_1',
            name: 'shell',
            status: 'running',
            summary: 'npm test',
            detail: { command: 'npm test' },
          });
          adapter.emit('approval_request', {
            approvalId: 'appr_test_1',
            turnId,
            agent: 'codex',
            kind: 'command',
            title: 'Run npm test',
            command: 'npm test',
            paths: [projectDir],
            detail: { command: 'npm test' },
          });
          const decision = await new Promise((resolve) => {
            pendingApprovalResolve = resolve;
          });
          adapter.emit('tool_event', {
            turnId,
            toolId: 'codex_cmd_1',
            name: 'shell',
            status: decision === 'allow' ? 'done' : 'error',
            summary: 'npm test',
            detail: { command: 'npm test', exitCode: decision === 'allow' ? 0 : 1 },
          });
          const reply = `Implemented greet() (approval=${decision}). @agy please review.`;
          adapter.emit('text_delta', { turnId, delta: `\n\n${reply}` });
          const res = { text: `Preparing tests...\n\n${reply}`, sessionId: adapter.sessionId, aborted: false };
          adapter.emit('turn_complete', { turnId, ...res });
          return res;
        } finally {
          adapter.busy = false;
          pendingApprovalResolve = null;
        }
      };
      adapter.respondApproval = async (_approvalId, decision) => {
        if (pendingApprovalResolve) {
          pendingApprovalResolve(decision);
          pendingApprovalResolve = null;
          return true;
        }
        return false;
      };
      adapter.interrupt = async () => {
        if (pendingApprovalResolve) pendingApprovalResolve('deny');
      };
      adapter.updateConfig = async ({ roleMode, permissionMode }) => {
        if (roleMode) adapter.roleMode = roleMode;
        if (permissionMode) adapter.permissionMode = permissionMode;
      };
      adapter.dispose = async () => {
        if (pendingApprovalResolve) pendingApprovalResolve('deny');
        adapter.ready = false;
        adapter.busy = false;
      };
      adapter.getStatus = () => ({
        agent: 'codex',
        ready: adapter.ready,
        busy: adapter.busy,
        sessionId: adapter.sessionId,
        roleMode: adapter.roleMode,
        permissionMode: adapter.permissionMode,
        binaryPath: '/mock/codex',
      });
      return adapter;
    },
  };

  const hub = createSharedHub({ dataDir, adapterFactories });
  await hub.init();

  const harness = createStdioRpcHarness({
    hub,
    detectClisFn: async () => ({
      agy: { found: true, version: '1.5.11' },
      codex: { found: true, version: 'codex-cli 0.177.1' },
    }),
  });

  try {
    // 1. Create room via kilonova_room_control
    const createRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: {
        action: 'create',
        projectPath: projectDir,
        name: 'Swarm Mission',
        roleMode: 'split',
        permissionMode: 'sandbox-approve',
        maxRelayTurns: 6,
      },
    });
    assert.equal(createRes.result.isError, undefined);
    const roomId = createRes.result.structuredContent.room.id;
    assert.equal(createRes.result.structuredContent.room.name, 'Swarm Mission');
    assert.equal(createRes.result.structuredContent.clis.agy.found, true);
    assert.equal(createRes.result.structuredContent.clis.codex.found, true);

    // 2. Update room settings via kilonova_room_control
    const updateRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: {
        action: 'update',
        roomId,
        roleMode: 'dual-write',
        permissionMode: 'sandbox-approve',
        maxRelayTurns: 8,
        agyModel: 'gemini-4-neon',
        codexModel: 'gpt-6.3-astra',
        agyEffort: 'max',
        codexEffort: 'ultra',
        language: 'en',
      },
    });
    assert.equal(updateRes.result.structuredContent.room.roleMode, 'dual-write');
    assert.equal(updateRes.result.structuredContent.room.maxRelayTurns, 8);
    assert.equal(updateRes.result.structuredContent.room.agyModel, 'gemini-4-neon');
    assert.equal(updateRes.result.structuredContent.room.codexModel, 'gpt-6.3-astra');
    assert.equal(updateRes.result.structuredContent.room.agyEffort, 'max');
    assert.equal(updateRes.result.structuredContent.room.codexEffort, 'ultra');
    assert.equal(updateRes.result.structuredContent.room.language, 'en');
    assert.ok(Array.isArray(updateRes.result.structuredContent.modelCatalog?.codex?.models));
    assert.ok(Array.isArray(updateRes.result.structuredContent.modelCatalog?.agy?.models));

    const resetModelRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'update', roomId, agyModel: '', language: 'zh' },
    });
    assert.equal(resetModelRes.result.structuredContent.room.agyModel, null);
    assert.equal(resetModelRes.result.structuredContent.room.language, 'zh');

    // Restore split mode for agy -> codex -> agy loop
    await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'update', roomId, roleMode: 'split' },
    });

    // 3. Launch autonomous multi-round collaboration via kilonova_collaborate
    const collabRes = await harness.request('tools/call', {
      name: 'kilonova_collaborate',
      arguments: {
        roomId,
        goal: 'Add greet() helper and verify with unit tests',
        target: 'auto',
      },
    });
    assert.equal(collabRes.result.isError, undefined);
    assert.match(collabRes.result.content[0].text, /Dual-Star Collaboration Started/i);

    // Wait until Codex reaches pending approval so we can verify live activeMessage + pendingApprovals!
    let syncWhileWaiting = null;
    for (let i = 0; i < 40; i += 1) {
      const s = await harness.request('tools/call', {
        name: 'kilonova_room_sync',
        arguments: { roomId, advanceCursor: false, includeFullMessages: true },
      });
      if (s.result.structuredContent.pendingApprovals.length > 0) {
        syncWhileWaiting = s.result.structuredContent;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(syncWhileWaiting, 'expected live pending approval while Codex waits');
    assert.equal(syncWhileWaiting.liveStatus.activeAgent, 'codex');
    assert.ok(syncWhileWaiting.activeMessage, 'expected live activeMessage during streaming turn');
    assert.equal(syncWhileWaiting.activeMessage.status, 'streaming');
    assert.equal(syncWhileWaiting.pendingApprovals[0].approvalId, 'appr_test_1');
    assert.equal(syncWhileWaiting.pendingApprovals[0].command, 'npm test');

    // 4. Approve inline via kilonova_room_control(action="approve")
    const approveRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: {
        action: 'approve',
        roomId,
        approvalId: 'appr_test_1',
        decision: 'allow',
      },
    });
    assert.equal(approveRes.result.isError, undefined);

    // Wait for autonomous relay (Codex -> @agy -> final review) to complete cleanly
    let finalSync = null;
    for (let i = 0; i < 40; i += 1) {
      const s = await harness.request('tools/call', {
        name: 'kilonova_room_sync',
        arguments: { roomId, advanceCursor: false, includeFullMessages: true },
      });
      const sc = s.result.structuredContent;
      if (!sc.liveStatus.activeAgent && !sc.liveStatus.relayActive && sc.recentMessages.some((m) => m.text.includes('评审通过'))) {
        finalSync = sc;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(finalSync, 'expected autonomous multi-round relay to finish');
    assert.equal(agyTurnCount, 2);
    assert.equal(codexTurnCount, 1);

    // Verify rich message fields (thought, tools, relay_handoff meta) are preserved!
    const agyFirst = finalSync.recentMessages.find((m) => m.sender === 'agy' && m.thought);
    assert.ok(agyFirst, 'expected Antigravity thought to be preserved in recentMessages');
    assert.match(agyFirst.thought, /Designing bounded spec/);
    assert.equal(agyFirst.tools.length, 1);
    assert.equal(agyFirst.tools[0].name, 'read_file');

    const handoffs = finalSync.recentMessages.filter((m) => m.kind === 'relay_handoff');
    assert.ok(handoffs.length >= 2, `expected at least 2 relay_handoff dividers, got ${handoffs.length}`);
    assert.equal(handoffs[0].meta.from, 'agy');
    assert.equal(handoffs[0].meta.to, 'codex');

    // 5. Test interrupt via kilonova_room_control(action="interrupt")
    await harness.request('tools/call', {
      name: 'kilonova_collaborate',
      arguments: { roomId, goal: 'HANG_FOR_INTERRUPT', target: 'agy' },
    });
    await new Promise((r) => setTimeout(r, 40));
    const intRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'interrupt', roomId },
    });
    assert.equal(intRes.result.isError, undefined);

    // 5b. Test restart via kilonova_room_control(action="restart")
    const restartRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'restart', roomId },
    });
    assert.equal(restartRes.result.isError, undefined);
    assert.equal(restartRes.result.structuredContent.room.id, roomId);
    assert.ok(restartRes.result.structuredContent.modelCatalog?.agy);
    assert.ok(restartRes.result.structuredContent.modelCatalog?.codex);

    // 6. Test delete via kilonova_room_control(action="delete")
    const delRes = await harness.request('tools/call', {
      name: 'kilonova_room_control',
      arguments: { action: 'delete', roomId },
    });
    assert.equal(delRes.result.isError, undefined);
    assert.equal(delRes.result.structuredContent.room, null);
    assert.equal(delRes.result.structuredContent.rooms.length, 0);
  } finally {
    await harness.server.close();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
});

test('MCP server: supports Content-Length framing transparently and returns -32601 for unknown methods', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer({ input, output });
  server.start();

  const received = new Promise((resolve) => {
    let raw = '';
    output.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      if (idx !== -1) {
        const match = raw.slice(0, idx).match(/Content-Length:\s*(\d+)/i);
        const len = Number(match[1]);
        const body = raw.slice(idx + 4);
        if (Buffer.byteLength(body, 'utf8') >= len) {
          resolve(JSON.parse(body));
        }
      }
    });
  });

  const payload = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'unknown/method' });
  input.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);

  const resp = await received;
  assert.equal(resp.id, 42);
  assert.equal(resp.error.code, -32601);

  await server.close();
});
