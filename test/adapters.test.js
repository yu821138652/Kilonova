import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { detectCli, detectClis } from '../src/cli-detect.js';
import {
  JsonRpcLineClient,
  PERMISSION_MODES,
  ROLE_MODES,
} from '../src/adapters/base.js';
import { CodexAdapter } from '../src/adapters/codex-adapter.js';
import { AgyAdapter } from '../src/adapters/agy-adapter.js';

/**
 * Create a lightweight in-memory mock child process with piped stdio
 * so adapter protocol state machines can be tested deterministically.
 */
function createMockChildProcess(onClientMessage) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.pid = 99999;
  proc.exitCode = null;
  proc.signalCode = null;

  const sentToServer = [];
  let buf = '';

  const sendToClient = (obj) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      sentToServer.push(msg);
      if (onClientMessage) {
        onClientMessage(msg, { sendToClient, proc });
      }
    }
  });

  proc.kill = (sig = 'SIGTERM') => {
    if (proc.exitCode !== null) return true;
    proc.exitCode = 0;
    proc.signalCode = sig;
    proc.stdout.end();
    proc.stderr.end();
    setImmediate(() => {
      proc.emit('exit', 0, sig);
      proc.emit('close', 0, sig);
    });
    return true;
  };

  return { proc, sentToServer, sendToClient };
}

test('cli-detect: env override takes precedence over PATH and known locations', async () => {
  const res = await detectCli('codex', {
    env: { KILONOVA_CODEX_BIN: '/custom/path/codex.exe', PATH: '' },
    isExecutableFile: async (p) => p === '/custom/path/codex.exe',
    probeVersionFn: async () => 'codex-cli 9.9.9',
  });
  assert.equal(res.found, true);
  assert.equal(res.path, '/custom/path/codex.exe');
  assert.equal(res.version, 'codex-cli 9.9.9');
  assert.equal(res.source, 'env');
});

test('cli-detect: detects both real local agy and codex binaries', async () => {
  const clis = await detectClis();
  assert.equal(clis.agy.found, true, 'expected local agy CLI to be detected');
  assert.ok(clis.agy.path, 'expected non-empty agy path');
  assert.ok(clis.agy.version, 'expected agy version string');

  assert.equal(clis.codex.found, true, 'expected local codex CLI to be detected');
  assert.ok(clis.codex.path, 'expected non-empty codex path');
  assert.ok(clis.codex.version, 'expected codex version string');
});

test('JsonRpcLineClient: handles split multi-byte UTF-8 chunks and omitted jsonrpc field', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new JsonRpcLineClient({ input, output });

  const notifications = [];
  client.on('notification', (n) => notifications.push(n));

  // Codex app-server omits "jsonrpc": "2.0" on server notifications & responses.
  const payload = Buffer.from(
    `${JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '你好，Kilonova双星协作！' } })}\n`,
    'utf8',
  );
  // Split right inside a 3-byte Chinese UTF-8 sequence.
  const mid = payload.indexOf(Buffer.from('你', 'utf8')) + 1;
  input.write(payload.subarray(0, mid));
  input.write(payload.subarray(mid));

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].method, 'item/agentMessage/delta');
  assert.equal(notifications[0].params.delta, '你好，Kilonova双星协作！');

  // Verify request/response matching when response omits jsonrpc field.
  const reqPromise = client.request('initialize', { foo: 'bar' });
  input.write(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
  const res = await reqPromise;
  assert.deepEqual(res, { ok: true });

  client.close();
});

test('CodexAdapter: handshake, streaming, interactive approval, dynamic config, and interrupt', async () => {
  const spawnedArgs = [];
  let mockHandle;
  let lastTurnStartParams = null;
  let pendingApprovalDecision = null;
  let interruptReceived = false;

  const spawnFn = (_bin, args) => {
    spawnedArgs.push(args);
    mockHandle = createMockChildProcess((msg, { sendToClient }) => {
      if (msg.method === 'initialize') {
        sendToClient({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } });
        return;
      }
      if (msg.method === 'thread/start') {
        sendToClient({
          id: msg.id,
          result: { thread: { id: 'codex-thread-001', sessionId: 'codex-thread-001' } },
        });
        return;
      }
      if (msg.method === 'turn/start') {
        lastTurnStartParams = msg.params;
        const turnId = `cturn_${msg.id}`;
        sendToClient({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });

        if (msg.params.input[0].text.includes('TRIGGER_APPROVAL')) {
          sendToClient({
            id: 700,
            method: 'item/commandExecution/requestApproval',
            params: {
              kind: 'command',
              threadId: 'codex-thread-001',
              turnId,
              itemId: 'cmd_1',
              startedAtMs: Date.now(),
              command: 'npm test',
              cwd: '/tmp/proj',
              reason: 'Run project tests',
            },
          });
          return;
        }

        if (msg.params.input[0].text.includes('TRIGGER_INTERRUPT')) {
          sendToClient({
            method: 'item/agentMessage/delta',
            params: { threadId: 'codex-thread-001', turnId, itemId: 'm_int', delta: 'Partial ' },
          });
          return;
        }

        // Normal streaming turn with thought + tool + text.
        sendToClient({
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId: 'codex-thread-001', turnId, itemId: 'r1', delta: 'Checking files...' },
        });
        sendToClient({
          method: 'item/started',
          params: {
            threadId: 'codex-thread-001',
            turnId,
            item: { type: 'commandExecution', id: 'cmd_run_1', command: 'git status', cwd: '/tmp/proj', status: 'inProgress' },
          },
        });
        sendToClient({
          method: 'item/completed',
          params: {
            threadId: 'codex-thread-001',
            turnId,
            item: { type: 'commandExecution', id: 'cmd_run_1', command: 'git status', cwd: '/tmp/proj', status: 'completed', exitCode: 0 },
          },
        });
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-001', turnId, itemId: 'm1', delta: 'Done! ' },
        });
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-001', turnId, itemId: 'm1', delta: '@agy please review.' },
        });
        sendToClient({
          method: 'turn/completed',
          params: { threadId: 'codex-thread-001', turn: { id: turnId, status: 'completed', items: [] } },
        });
        return;
      }

      if (msg.method === 'turn/interrupt') {
        interruptReceived = true;
        sendToClient({ id: msg.id, result: {} });
        sendToClient({
          method: 'turn/completed',
          params: { threadId: 'codex-thread-001', turn: { id: msg.params.turnId, status: 'interrupted', items: [] } },
        });
        return;
      }

      // Response from adapter to server-initiated approval request (id: 700)
      if (msg.id === 700 && msg.result) {
        pendingApprovalDecision = msg.result.decision;
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-001', turnId: 'cturn_4', itemId: 'm2', delta: `Approval=${msg.result.decision}` },
        });
        sendToClient({
          method: 'turn/completed',
          params: { threadId: 'codex-thread-001', turn: { id: 'cturn_4', status: 'completed', items: [] } },
        });
      }
    });
    return mockHandle.proc;
  };

  const adapter = new CodexAdapter({
    cwd: '/tmp/proj',
    binaryPath: '/fake/codex.exe',
    roleMode: ROLE_MODES.IMPLEMENTER,
    permissionMode: PERMISSION_MODES.SANDBOX_APPROVE,
    spawnFn,
  });

  const events = { session: [], text: [], thought: [], tools: [], approvals: [], complete: [] };
  adapter.on('session_info', (e) => events.session.push(e));
  adapter.on('text_delta', (e) => events.text.push(e));
  adapter.on('thought_delta', (e) => events.thought.push(e));
  adapter.on('tool_event', (e) => events.tools.push(e));
  adapter.on('approval_request', (e) => events.approvals.push(e));
  adapter.on('turn_complete', (e) => events.complete.push(e));

  const startRes = await adapter.start();
  assert.equal(startRes.sessionId, 'codex-thread-001');
  assert.deepEqual(spawnedArgs[0], ['app-server', '--stdio']);
  assert.equal(events.session.length, 1);

  // 1. Streaming turn
  const t1 = await adapter.sendTurn({ turnId: 't1', text: 'Inspect repo', systemContext: 'Role: implementer' });
  assert.equal(t1.text, 'Done! @agy please review.');
  assert.equal(t1.aborted, false);
  assert.equal(events.thought[0].delta, 'Checking files...');
  assert.equal(events.tools.length, 2);
  assert.equal(events.tools[0].status, 'running');
  assert.equal(events.tools[1].status, 'done');
  assert.equal(lastTurnStartParams.approvalPolicy, 'on-request');
  assert.equal(lastTurnStartParams.sandboxPolicy.type, 'workspaceWrite');

  // 2. Interactive approval forwarding in sandbox-approve mode
  const t2Promise = adapter.sendTurn({ turnId: 't2', text: 'TRIGGER_APPROVAL' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.approvals.length, 1);
  assert.equal(events.approvals[0].kind, 'command');
  assert.equal(events.approvals[0].command, 'npm test');
  await adapter.respondApproval(events.approvals[0].approvalId, 'allow');
  const t2 = await t2Promise;
  assert.equal(pendingApprovalDecision, 'accept');
  assert.equal(t2.text, 'Approval=accept');

  // 3. Dynamic updateConfig without process restart + full-auto instant approve
  await adapter.updateConfig({ roleMode: ROLE_MODES.PLANNER, permissionMode: PERMISSION_MODES.FULL_AUTO, model: 'gpt-test' });
  assert.equal(spawnedArgs.length, 1, 'CodexAdapter should not restart process on updateConfig');

  pendingApprovalDecision = null;
  const t3 = await adapter.sendTurn({ turnId: 't3', text: 'TRIGGER_APPROVAL' });
  assert.equal(events.approvals.length, 1, 'full-auto must NOT emit approval_request');
  assert.equal(pendingApprovalDecision, 'accept');
  assert.equal(lastTurnStartParams.approvalPolicy, 'never');
  assert.equal(lastTurnStartParams.sandboxPolicy.type, 'readOnly');
  assert.equal(lastTurnStartParams.model, 'gpt-test');
  assert.ok(t3.text.includes('Approval=accept'));

  // 4. Interrupt active turn
  const t4Promise = adapter.sendTurn({ turnId: 't4', text: 'TRIGGER_INTERRUPT' });
  await new Promise((r) => setTimeout(r, 20));
  await adapter.interrupt();
  const t4 = await t4Promise;
  assert.equal(interruptReceived, true);
  assert.equal(t4.aborted, true);
  assert.equal(t4.text, 'Partial ');

  await adapter.dispose();
  assert.equal(adapter.getStatus().ready, false);
});

test('CodexAdapter: inserts paragraph separator between distinct agentMessage items in one turn', async () => {
  const spawnFn = () => {
    const mock = createMockChildProcess((msg, { sendToClient }) => {
      if (msg.method === 'initialize') {
        sendToClient({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } });
        return;
      }
      if (msg.method === 'thread/start') {
        sendToClient({ id: msg.id, result: { thread: { id: 'codex-thread-sep' } } });
        return;
      }
      if (msg.method === 'turn/start') {
        const turnId = 'cturn_sep';
        sendToClient({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        // Preamble message before tool call
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-sep', turnId, itemId: 'msg_preamble', delta: '我先查看代码。' },
        });
        sendToClient({
          method: 'item/started',
          params: {
            threadId: 'codex-thread-sep',
            turnId,
            item: { type: 'commandExecution', id: 'cmd_sep', command: 'cat index.js', cwd: '/tmp', status: 'inProgress' },
          },
        });
        sendToClient({
          method: 'item/completed',
          params: {
            threadId: 'codex-thread-sep',
            turnId,
            item: { type: 'commandExecution', id: 'cmd_sep', command: 'cat index.js', cwd: '/tmp', status: 'completed', exitCode: 0 },
          },
        });
        // Final answer in a new agentMessage itemId
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-sep', turnId, itemId: 'msg_final', delta: 'add(a, b) ' },
        });
        sendToClient({
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex-thread-sep', turnId, itemId: 'msg_final', delta: '返回两数之和。' },
        });
        sendToClient({
          method: 'turn/completed',
          params: { threadId: 'codex-thread-sep', turn: { id: turnId, status: 'completed', items: [] } },
        });
      }
    });
    return mock.proc;
  };

  const adapter = new CodexAdapter({ cwd: '/tmp', binaryPath: '/fake/codex.exe', spawnFn });
  const deltas = [];
  adapter.on('text_delta', (e) => deltas.push(e.delta));

  await adapter.start();
  const res = await adapter.sendTurn({ turnId: 't_sep', text: 'Explain add()' });
  assert.equal(res.text, '我先查看代码。\n\nadd(a, b) 返回两数之和。');
  assert.deepEqual(deltas, ['我先查看代码。', '\n\n', 'add(a, b) ', '返回两数之和。']);
  await adapter.dispose();
});

test('CodexAdapter: calls thread/name/set when roomName is provided and ignores unsupported errors', async () => {
  const seenNameCalls = [];
  const spawnFn = () => {
    const mock = createMockChildProcess((msg, { sendToClient }) => {
      if (msg.method === 'initialize') {
        sendToClient({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } });
        return;
      }
      if (msg.method === 'thread/start') {
        sendToClient({ id: msg.id, result: { thread: { id: 'codex-named-1' } } });
        return;
      }
      if (msg.method === 'thread/name/set') {
        seenNameCalls.push(msg.params);
        // Simulate server returning Method not found — adapter must still start cleanly.
        sendToClient({ id: msg.id, error: { code: -32601, message: 'Unsupported' } });
      }
    });
    return mock.proc;
  };

  const adapter = new CodexAdapter({
    cwd: '/tmp',
    binaryPath: '/fake/codex.exe',
    roomName: 'Kilonova Demo Room',
    spawnFn,
  });

  const res = await adapter.start();
  assert.equal(res.sessionId, 'codex-named-1');
  assert.equal(adapter.getStatus().ready, true);
  assert.deepEqual(seenNameCalls, [{ threadId: 'codex-named-1', name: 'Kilonova Demo Room' }]);
  await adapter.dispose();
});

test('AgyAdapter: ACP handshake, streaming, interactive approval, full-auto restart preserving sessionId, and interrupt', async () => {
  const spawnCalls = [];
  const methodsSeen = [];
  let lastPermissionOutcome = null;
  let cancelNotified = false;
  let activePromptRpcId = null;
  let activeSendToClient = null;

  const spawnFn = (_bin, args) => {
    spawnCalls.push(args);
    const mock = createMockChildProcess((msg, { sendToClient }) => {
      activeSendToClient = sendToClient;
      if (msg.method) methodsSeen.push(msg.method);

      if (msg.method === 'initialize') {
        sendToClient({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Mock', version: '1.5.11' },
            agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
          },
        });
        return;
      }

      if (msg.method === 'session/new') {
        sendToClient({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'agy-sess-123',
            modes: {
              currentModeId: 'accept-edits',
              availableModes: [
                { id: 'plan', name: 'Plan' },
                { id: 'accept-edits', name: 'Accept Edits' },
              ],
            },
          },
        });
        return;
      }

      if (msg.method === 'session/resume') {
        sendToClient({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: msg.params.sessionId,
            modes: {
              currentModeId: 'plan',
              availableModes: [
                { id: 'plan', name: 'Plan' },
                { id: 'accept-edits', name: 'Accept Edits' },
              ],
            },
          },
        });
        return;
      }

      if (msg.method === 'session/set_mode') {
        sendToClient({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      if (msg.method === 'session/prompt') {
        activePromptRpcId = msg.id;
        const promptText = msg.params.prompt[0].text;

        if (promptText.includes('TRIGGER_PERM')) {
          sendToClient({
            jsonrpc: '2.0',
            id: 501,
            method: 'session/request_permission',
            params: {
              sessionId: msg.params.sessionId,
              toolCall: {
                toolCallId: 'tc_edit_1',
                title: 'Edit src/app.js',
                kind: 'edit',
                locations: [{ path: 'src/app.js' }],
              },
              options: [
                { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
              ],
            },
          });
          return;
        }

        if (promptText.includes('TRIGGER_CANCEL')) {
          sendToClient({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } },
            },
          });
          return;
        }

        sendToClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Designing spec...' } },
          },
        });
        sendToClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_read_1',
              title: 'Read package.json',
              kind: 'read',
              status: 'in_progress',
              locations: [{ path: 'package.json' }],
            },
          },
        });
        sendToClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_read_1',
              status: 'completed',
            },
          },
        });
        sendToClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Spec ready. @codex implement.' } },
          },
        });
        sendToClient({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
        return;
      }

      if (msg.method === 'session/cancel') {
        cancelNotified = true;
        if (activePromptRpcId !== null) {
          sendToClient({ jsonrpc: '2.0', id: activePromptRpcId, result: { stopReason: 'cancelled' } });
          activePromptRpcId = null;
        }
        return;
      }

      // Response to session/request_permission (id: 501)
      if (msg.id === 501 && msg.result) {
        lastPermissionOutcome = msg.result.outcome;
        sendToClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'agy-sess-123',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Outcome=${msg.result.outcome.optionId}` },
            },
          },
        });
        sendToClient({ jsonrpc: '2.0', id: activePromptRpcId, result: { stopReason: 'end_turn' } });
        activePromptRpcId = null;
      }
    });
    return mock.proc;
  };

  const adapter = new AgyAdapter({
    cwd: '/tmp/proj',
    binaryPath: '/fake/agy.exe',
    roleMode: ROLE_MODES.PLANNER,
    permissionMode: PERMISSION_MODES.SANDBOX_APPROVE,
    spawnFn,
  });

  const events = { text: [], thought: [], tools: [], approvals: [], complete: [] };
  adapter.on('text_delta', (e) => events.text.push(e));
  adapter.on('thought_delta', (e) => events.thought.push(e));
  adapter.on('tool_event', (e) => events.tools.push(e));
  adapter.on('approval_request', (e) => events.approvals.push(e));
  adapter.on('turn_complete', (e) => events.complete.push(e));

  const startRes = await adapter.start();
  assert.equal(startRes.sessionId, 'agy-sess-123');
  assert.deepEqual(spawnCalls[0], ['acp', '--stdio', '--sandbox']);
  assert.ok(methodsSeen.includes('session/set_mode'), 'planner role should trigger session/set_mode');

  // 1. Streaming turn
  const t1 = await adapter.sendTurn({ turnId: 'a1', text: 'Plan architecture' });
  assert.equal(t1.text, 'Spec ready. @codex implement.');
  assert.equal(t1.aborted, false);
  assert.equal(events.thought[0].delta, 'Designing spec...');
  assert.equal(events.tools.length, 2);
  assert.equal(events.tools[0].status, 'running');
  assert.equal(events.tools[1].status, 'done');

  // 2. Interactive permission forwarding in sandbox-approve mode (deny)
  const t2Promise = adapter.sendTurn({ turnId: 'a2', text: 'TRIGGER_PERM' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.approvals.length, 1);
  assert.equal(events.approvals[0].kind, 'file');
  assert.deepEqual(events.approvals[0].paths, ['src/app.js']);
  await adapter.respondApproval(events.approvals[0].approvalId, 'deny');
  const t2 = await t2Promise;
  assert.deepEqual(lastPermissionOutcome, { outcome: 'selected', optionId: 'reject-once' });
  assert.equal(t2.text, 'Outcome=reject-once');

  // 3. Switching permissionMode to full-auto restarts child with --dangerously-skip-permissions and resumes sessionId
  await adapter.updateConfig({ permissionMode: PERMISSION_MODES.FULL_AUTO });
  assert.equal(spawnCalls.length, 2);
  assert.deepEqual(spawnCalls[1], ['acp', '--stdio', '--dangerously-skip-permissions']);
  assert.ok(methodsSeen.includes('session/resume'), 'restart should resume preserved sessionId');
  assert.equal(adapter.sessionId, 'agy-sess-123');

  // Full-auto auto-approves immediately without emitting approval_request
  const t3 = await adapter.sendTurn({ turnId: 'a3', text: 'TRIGGER_PERM' });
  assert.equal(events.approvals.length, 1, 'full-auto must NOT emit approval_request');
  assert.deepEqual(lastPermissionOutcome, { outcome: 'selected', optionId: 'allow-once' });
  assert.equal(t3.text, 'Outcome=allow-once');

  // 4. Interrupt sends session/cancel and resolves aborted=true
  const t4Promise = adapter.sendTurn({ turnId: 'a4', text: 'TRIGGER_CANCEL' });
  await new Promise((r) => setTimeout(r, 20));
  await adapter.interrupt();
  const t4 = await t4Promise;
  assert.equal(cancelNotified, true);
  assert.equal(t4.aborted, true);
  assert.equal(t4.text, 'Working...');

  assert.ok(activeSendToClient);
  await adapter.dispose();
  assert.equal(adapter.getStatus().ready, false);
});

test('LIVE SMOKE: CodexAdapter performs real codex app-server --stdio handshake and thread/start', { timeout: 45000 }, async () => {
  const clis = await detectClis();
  assert.equal(clis.codex.found, true, 'local codex binary required for live smoke test');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-live-codex-'));
  const adapter = new CodexAdapter({
    cwd: tmpDir,
    binaryPath: clis.codex.path,
    roleMode: ROLE_MODES.PLANNER,
    permissionMode: PERMISSION_MODES.SANDBOX_APPROVE,
  });

  try {
    const { sessionId } = await adapter.start();
    assert.ok(sessionId && typeof sessionId === 'string', 'expected real Codex thread/session ID');
    assert.equal(adapter.getStatus().ready, true);
    assert.ok(adapter.serverInfo?.userAgent, 'expected real initialize response from codex app-server');
  } finally {
    await adapter.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('LIVE SMOKE: AgyAdapter performs real agy acp --stdio initialize handshake', { timeout: 45000 }, async () => {
  const clis = await detectClis();
  assert.equal(clis.agy.found, true, 'local agy binary required for live smoke test');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-live-agy-'));
  const adapter = new AgyAdapter({
    cwd: tmpDir,
    binaryPath: clis.agy.path,
    roleMode: ROLE_MODES.PLANNER,
    permissionMode: PERMISSION_MODES.SANDBOX_APPROVE,
  });

  try {
    try {
      const { sessionId } = await adapter.start();
      assert.ok(adapter.serverInfo?.name, 'expected real ACP serverInfo from agy acp');
      assert.ok(sessionId && typeof sessionId === 'string', 'expected real ACP sessionId when signed in');
    } catch (err) {
      // If local `agy` CLI keyring token is expired/unsigned-in, initialize still
      // succeeded and session/new must surface the actionable auth-required error.
      assert.ok(
        adapter.serverInfo?.name && /Antigravity/i.test(adapter.serverInfo.name),
        `expected real Antigravity ACP initialize handshake before auth error, got: ${err.message}`,
      );
      assert.match(err.message, /authentication required/i);
    }
  } finally {
    await adapter.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
