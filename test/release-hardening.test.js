import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { createKilonovaServer } from '../src/server.js';
import { runInstall } from '../src/installer.js';
import { pickFolder } from '../src/folder-picker.js';
import { runDoctor } from '../src/doctor.js';
import { exportRoomMarkdown } from '../src/export.js';
import { PACKAGE_VERSION } from '../src/version.js';

const tempDirs = [];

async function makeTempDir(prefix = 'kilonova-hardening-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/api/health', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Release hardening — HTTP server, wiring, security & SSE', () => {
  it('reuses hub.orchestrator with claimCodexWriter intact and blocks DNS-rebinding/cross-origin requests', async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, 'proj');
    await fs.mkdir(projectDir, { recursive: true });

    const app = await createKilonovaServer({
      port: 0,
      dataDir: path.join(root, 'data'),
      detectClisFn: async () => ({ agy: { found: false }, codex: { found: false } }),
    });
    const { port } = await app.start();

    try {
      assert.strictEqual(app.orchestrator, app.hub.orchestrator);
      assert.equal(typeof app.orchestrator.claimCodexWriter, 'function');
      assert.equal(app.version, PACKAGE_VERSION);

      // Valid localhost request succeeds
      const okRes = await rawHttpRequest({
        port,
        reqPath: '/api/health',
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(okRes.status, 200);

      // DNS-rebinding Host rejected
      const badHost = await rawHttpRequest({
        port,
        reqPath: '/api/health',
        headers: { Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      // Cross-origin POST rejected
      const badOrigin = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/rooms',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://attacker.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ projectPath: projectDir }),
      });
      assert.equal(badOrigin.status, 403);

      // Cross-site Sec-Fetch-Site rejected
      const badFetchSite = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/rooms',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ projectPath: projectDir }),
      });
      assert.equal(badFetchSite.status, 403);

      // Same-origin POST succeeds
      const goodOrigin = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/api/rooms',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ projectPath: projectDir, name: 'Hardening Room' }),
      });
      assert.equal(goodOrigin.status, 201);
      const created = JSON.parse(goodOrigin.body).room;

      // DELETE /api/rooms/:id routes through hub.deleteRoom
      let hubDeleteCalledWith = null;
      const origDeleteRoom = app.hub.deleteRoom.bind(app.hub);
      app.hub.deleteRoom = async (roomId) => {
        hubDeleteCalledWith = roomId;
        return origDeleteRoom(roomId);
      };
      const delRes = await rawHttpRequest({
        port,
        method: 'DELETE',
        reqPath: `/api/rooms/${created.id}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(delRes.status, 200);
      assert.equal(hubDeleteCalledWith, created.id);
    } finally {
      await app.stop();
    }
  });
});

describe('Release hardening — installer preflight & original backup preservation', () => {
  it('refuses to mutate config.toml when Codex hooks.json is malformed JSON', async () => {
    const root = await makeTempDir();
    const codexHome = path.join(root, '.codex');
    await fs.mkdir(codexHome, { recursive: true });
    const origToml = '[features]\nfoo = true\n';
    const brokenHooks = '{ not valid json';
    await fs.writeFile(path.join(codexHome, 'config.toml'), origToml, 'utf8');
    await fs.writeFile(path.join(codexHome, 'hooks.json'), brokenHooks, 'utf8');

    await assert.rejects(
      () => runInstall({ target: 'codex', apply: true, codexHome, homeDir: root }),
      /Cannot parse existing Codex hooks\.json/,
    );

    assert.equal(await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8'), origToml);
    assert.equal(await fs.readFile(path.join(codexHome, 'hooks.json'), 'utf8'), brokenHooks);
    await assert.rejects(() => fs.access(path.join(codexHome, 'config.toml.bak')));
  });

  it('preserves the original pre-Kilonova .bak file across install and uninstall', async () => {
    const root = await makeTempDir();
    const codexHome = path.join(root, '.codex');
    await fs.mkdir(codexHome, { recursive: true });
    const origToml = '[mcp_servers.other]\ncommand = "echo"\n';
    const origHooks = `${JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo orig' }] }] } }, null, 2)}\n`;
    await fs.writeFile(path.join(codexHome, 'config.toml'), origToml, 'utf8');
    await fs.writeFile(path.join(codexHome, 'hooks.json'), origHooks, 'utf8');

    await runInstall({ target: 'codex', apply: true, codexHome, homeDir: root });
    assert.equal(await fs.readFile(path.join(codexHome, 'config.toml.bak'), 'utf8'), origToml);
    assert.equal(await fs.readFile(path.join(codexHome, 'hooks.json.bak'), 'utf8'), origHooks);

    // Uninstall must NOT overwrite original .bak with the Kilonova-modified config
    await runInstall({ target: 'codex', apply: true, uninstall: true, codexHome, homeDir: root });
    assert.equal(await fs.readFile(path.join(codexHome, 'config.toml.bak'), 'utf8'), origToml);
    assert.equal(await fs.readFile(path.join(codexHome, 'hooks.json.bak'), 'utf8'), origHooks);
  });
});

describe('Release hardening — macOS folder-picker argv safety, doctor & export', () => {
  it('passes macOS osascript prompt and initialDir via argv instead of string interpolation', async () => {
    const root = await makeTempDir();
    let capturedCmd = null;
    let capturedArgs = null;

    const fakeSpawn = (cmd, args) => {
      capturedCmd = cmd;
      capturedArgs = args;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => {};
      queueMicrotask(() => {
        child.stdout.emit('data', `${root}\n`);
        child.emit('close', 0);
      });
      return child;
    };

    const res = await pickFolder({
      platform: 'darwin',
      initialDir: root,
      title: 'Pick "dir"\nwith newline',
      spawnFn: fakeSpawn,
    });

    assert.equal(capturedCmd, 'osascript');
    assert.equal(capturedArgs[0], '-e');
    assert.match(capturedArgs[1], /^on run argv/);
    assert.ok(!capturedArgs[1].includes('with newline'));
    assert.equal(capturedArgs[2], '--');
    assert.equal(capturedArgs[3], 'Pick "dir" with newline');
    assert.equal(capturedArgs[4], root);
    assert.equal(res.cancelled, false);
    assert.equal(res.path, root);
  });

  it('runs kilonova doctor cleanly on an isolated environment', async () => {
    const root = await makeTempDir();
    const res = await runDoctor({
      dataDir: path.join(root, 'data'),
      homeDir: root,
      detectClisFn: async () => ({
        agy: { found: true, path: '/usr/local/bin/agy', version: '1.0.0' },
        codex: { found: true, path: '/usr/local/bin/codex', version: '1.0.0' },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.version, PACKAGE_VERSION);
    assert.match(res.summary, /Kilonova Doctor/);
  });

  it('exports room markdown and redacts stored provider API keys', async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'repo');
    await fs.mkdir(projectDir, { recursive: true });

    const { RoomStore } = await import('../src/store.js');
    const { ProviderStore } = await import('../src/providers.js');
    const store = new RoomStore(dataDir);
    await store.init();
    const providers = new ProviderStore(dataDir);
    await providers.create({
      agent: 'codex',
      name: 'Secret Provider',
      mode: 'api',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-super-secret-value-123456',
    });
    const room = await store.createRoom({ name: 'Export Test', projectPath: projectDir });
    await store.appendMessage(room.id, {
      sender: 'human',
      role: 'human',
      text: 'Leaked token sk-super-secret-value-123456 should be redacted',
    });

    const outFile = path.join(root, 'exports', 'room.md');
    const res = await exportRoomMarkdown(room.id, { dataDir, outFile });
    assert.equal(res.ok, true);
    assert.equal(res.messageCount, 1);
    assert.ok(!res.markdown.includes('sk-super-secret-value-123456'));
    assert.ok(res.markdown.includes('[REDACTED]'));
    assert.equal(await fs.readFile(outFile, 'utf8'), res.markdown);
  });

  it('tracks Codex shared native thread sync accurately and aligns desktop sync copy', async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'repo');
    await fs.mkdir(projectDir, { recursive: true });

    const { SharedHub } = await import('../src/hub.js');
    const hub = new SharedHub({ dataDir, detectClisFn: async () => ({}) });
    await hub.init();

    const room = await hub.store.createRoom({
      name: 'Codex Shared Sync',
      projectPath: projectDir,
      codexSessionId: 'thr_shared_123',
    });
    await hub.store.updateRuntimeSession(room.id, 'codex', 'relayId', 'thr_shared_123');

    await hub.store.appendMessage(room.id, { sender: 'human', role: 'human', target: 'auto', text: 'Goal 1', meta: { autonomousMission: true } });
    await hub.store.appendMessage(room.id, { sender: 'codex', role: 'implementer', text: 'Done 1' });

    // Codex already participated on the shared native thread -> 0 pending!
    const statusAfterCodex = await hub.getDesktopSyncStatus(room.id);
    assert.equal(statusAfterCodex.codex.sharedNativeThread, true);
    assert.equal(statusAfterCodex.codex.pendingCount, 0);
    assert.ok(statusAfterCodex.codex.lastSyncedAt);

    // Subsequent autonomous dialogue after Codex's last turn IS counted as pending
    await hub.store.appendMessage(room.id, { sender: 'human', role: 'human', target: 'auto', text: 'Follow-up after Codex', meta: { autonomousMission: true } });
    await hub.store.appendMessage(room.id, { sender: 'agy', role: 'planner', text: 'AGY answered follow-up' });

    const statusAfterAgy = await hub.getDesktopSyncStatus(room.id);
    assert.equal(statusAfterAgy.codex.pendingCount, 2);

    const desktopCtx = await hub.getIncrementalContext(room.id, 'codex', {
      desktopSync: true,
      advanceCursor: false,
      includeDiff: false,
    });
    assert.equal(desktopCtx.unseenMessages.length, 2);
    assert.equal(desktopCtx.unseenMessages[0].text, 'Follow-up after Codex');

    // UI copy alignment check
    const html = await fs.readFile(path.resolve('public/mcp-app.html'), 'utf8');
    assert.ok(!html.includes('下次桌面发言自动同步'));
    const matches = html.match(/下次桌面单聊发言自动同步/g) || [];
    assert.equal(matches.length, 2);
  });

  it('adds resend and edit actions only to the latest human prompt and preserves draft/target/images', async () => {
    const source = await fs.readFile(path.resolve('public/mcp-app.html'), 'utf8');
    const slice = (from, to) => {
      const start = source.indexOf(from);
      const end = source.indexOf(to, start);
      assert.ok(start >= 0 && end > start, `Missing slice ${from} .. ${to}`);
      return source.slice(start, end);
    };

    const calls = [];
    const pills = ['auto', 'codex', 'agy', 'all'].map((t) => ({
      dataset: { target: t },
      active: t === 'auto',
      classList: { toggle(cls, on) { if (cls === 'active') this.active = Boolean(on); } },
    }));
    pills.forEach((p) => { p.classList.toggle = (cls, on) => { if (cls === 'active') p.active = Boolean(on); }; });

    let focused = false;
    let selection = null;
    const dom = {
      composerInput: {
        value: 'unsent draft',
        focus() { focused = true; },
        setSelectionRange(a, b) { selection = [a, b]; },
      },
      routePills: {
        addEventListener() {},
        querySelectorAll() { return pills; },
      },
      stream: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 },
      streamInner: { innerHTML: '' },
      btnJump: { classList: { toggle() {} } },
    };

    const messages = [
      { id: 'msg_h1', sender: 'human', kind: 'chat', target: 'agy', text: 'First prompt', createdAt: '2026-12-24T00:00:00Z' },
      { id: 'msg_a1', sender: 'agy', kind: 'chat', text: 'First reply', createdAt: '2026-12-24T00:01:00Z' },
      {
        id: 'msg_h2',
        sender: 'human',
        kind: 'chat',
        target: 'all',
        meta: { targetMode: 'all' },
        text: 'Latest prompt with image',
        attachments: [{ id: 'att_1', name: 'shot.png', mimeType: 'image/png' }],
        createdAt: '2026-12-24T00:02:00Z',
      },
      { id: 'msg_m1', sender: 'human', kind: 'chat', meta: { mirrored: true, client: 'agy' }, text: 'Mirrored solo', createdAt: '2026-12-24T00:03:00Z' },
    ];

    const state = {
      connected: true,
      roomId: 'rm_demo',
      room: { id: 'rm_demo', name: 'Demo', projectPath: '/demo' },
      roomEpoch: 1,
      roomLoad: '',
      target: 'auto',
      submitting: false,
      autoScroll: true,
      hasMoreMessages: false,
      historyCursor: null,
      historyRequest: null,
      roomHistoryCache: new Map(),
      pendingImages: [],
      pendingApprovals: [],
      attachmentCache: new Map(),
      attachmentLoading: new Set(),
      attachmentFailed: new Set(),
      expandAll: false,
      expandedMsgs: new Set(),
      collapsedMsgs: new Set(),
      openDetails: new Set(),
      lastStreamSig: '',
    };

    const ctx = vm.createContext({
      state,
      dom,
      getTimeline: () => messages,
      getActiveAgents: () => [],
      classifyAudience: (m) => (m.sender === 'human' ? { kind: 'user', peer: m.target || 'auto' } : { kind: 'report' }),
      isLongMessage: () => false,
      shouldCollapseMessage: () => false,
      actionLabel: () => '',
      agentName: (a) => a,
      esc: (s) => String(s ?? ''),
      fmtTime: () => '00:00',
      renderMarkdown: (s) => String(s ?? ''),
      renderAttachmentGrid: () => '',
      renderRoomsAndControls() {},
      renderPendingImages() {},
      autoGrow() {},
      showToast() {},
      mergePayload() {},
      schedulePoll() {},
      toggleCreateDrawer() {},
      readView: () => null,
      restoreView() {},
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'kilonova_room_control' && args.action === 'get_attachment') {
          return { dataUrl: 'data:image/png;base64,AAAA' };
        }
        if (name === 'kilonova_collaborate') {
          return { userMessage: { id: 'msg_h3', attachments: [{ id: 'att_new' }] } };
        }
        return {};
      },
    });

    const code = [
      slice('function renderStream(force = false)', 'async function updateRoomPatch(patch)'),
      slice('function setRouteTarget(nextTarget)', 'function autoGrow()'),
      slice('function resolveMessageTarget(message)', 'dom.btnSend.addEventListener'),
      'this.renderStream = renderStream; this.resendHumanMessage = resendHumanMessage; this.editHumanMessage = editHumanMessage;',
    ].join('\n');
    vm.runInContext(code, ctx);

    // 1. Only msg_h2 (latest non-mirrored human prompt) gets resend/edit buttons
    ctx.renderStream(true);
    assert.ok(dom.streamInner.innerHTML.includes('data-resend-msg="msg_h2"'));
    assert.ok(dom.streamInner.innerHTML.includes('data-edit-msg="msg_h2"'));
    assert.ok(!dom.streamInner.innerHTML.includes('data-resend-msg="msg_h1"'));
    assert.ok(!dom.streamInner.innerHTML.includes('data-resend-msg="msg_m1"'));

    // 2. Resend sends original text, target='all', and resolved image WITHOUT clearing composer draft
    await ctx.resendHumanMessage('msg_h2');
    const collabCall = calls.find((c) => c.name === 'kilonova_collaborate');
    assert.ok(collabCall);
    assert.equal(collabCall.args.goal, 'Latest prompt with image');
    assert.equal(collabCall.args.target, 'all');
    assert.equal(collabCall.args.images.length, 1);
    assert.equal(collabCall.args.images[0].dataUrl, 'data:image/png;base64,AAAA');
    assert.equal(dom.composerInput.value, 'unsent draft');

    // 3. Edit loads text, images, and route target into composer and focuses at end
    await ctx.editHumanMessage('msg_h2');
    assert.equal(dom.composerInput.value, 'Latest prompt with image');
    assert.equal(state.target, 'all');
    assert.equal(pills.find((p) => p.dataset.target === 'all').active, true);
    assert.equal(state.pendingImages.length, 1);
    assert.equal(focused, true);
    assert.deepEqual(selection, ['Latest prompt with image'.length, 'Latest prompt with image'.length]);
  });
});
