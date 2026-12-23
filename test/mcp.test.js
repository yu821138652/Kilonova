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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { PACKAGE_VERSION } from '../src/version.js';

test('pane switches immediately during polling and ignores superseded replies, including A → B → C → A', async () => {
  const source = await fs.readFile('public/mcp-app.html', 'utf8');
  const requests = [];
  const rooms = ['A', 'B', 'C'].map(id => ({ id, name: id, projectPath: '/' + id }));
  const dom = { composerInput: { value: 'draft A' }, drawerRename: { classList: { add() {} } } };
  const ctx = vm.createContext({
    dom, window: { addEventListener() {} }, document: { hidden: true },
    autoGrow() {}, renderAll() {}, renderStream() {}, renderPendingImages() {}, showToast() {},
    sendRequest: (_, params) => new Promise((resolve, reject) => requests.push({ params, resolve, reject })),
  });
  const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
  vm.runInContext(slice('const PROTOCOL_VERSION =', 'const dom =') +
    slice('function extractPayload(', "document.addEventListener('visibilitychange'") + '\nthis.state = state;', ctx);
  const { state, syncRoom } = ctx;
  Object.assign(state, { connected: true, rooms, room: rooms[0], roomId: 'A', messages: [{ text: 'old' }],
    pendingApprovals: [{ id: 1 }], liveStatus: { activeAgents: ['agy'] } });
  const reply = (index, room, text) => requests[index].resolve({ structuredContent: { room, recentMessages: [{ text }] } });
  const poll = syncRoom({ silent: true });
  const b = syncRoom({ roomIdOverride: 'B' });
  assert.equal(state.roomId, 'B');
  assert.equal(state.roomLoad, 'loading');
  assert.equal(state.messages.length + state.pendingApprovals.length + state.liveStatus.activeAgents.length, 0);
  assert.equal(dom.composerInput.value, '');
  await syncRoom({ silent: true });
  const c = syncRoom({ roomIdOverride: 'C' });
  const a = syncRoom({ roomIdOverride: 'A' });
  assert.equal(dom.composerInput.value, 'draft A');
  assert.deepEqual(requests.map(r => r.params.arguments.roomId), ['A', 'B', 'C', 'A']);
  assert.ok(requests.every(r => r.params.arguments.paneOnly));
  reply(3, rooms[0], 'new');
  await a;
  reply(1, rooms[1], 'stale B');
  requests[2].reject(new Error('stale C'));
  reply(0, rooms[0], 'stale A');
  await Promise.all([poll, b, c]);
  assert.equal(state.roomId, 'A');
  assert.equal(state.messages[0].text, 'new');
  const failed = syncRoom({ roomIdOverride: 'C' });
  requests[4].reject(new Error('offline'));
  await failed;
  assert.equal(state.roomLoad, 'error');
  const retry = syncRoom();
  reply(5, rooms[2], 'recovered');
  await retry;
  assert.equal(state.roomLoad, '');
  assert.equal(state.messages[0].text, 'recovered');
});

test('paneOnly returns dialogue without waiting for probes, scanning workspace or advancing cursors', { timeout: 5000 }, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-pane-'));
  const gate = Promise.withResolvers();
  const hub = createSharedHub({ dataDir });
  const server = createMcpServer({ hub, detectClisFn: () => gate.promise });
  t.after(async () => {
    gate.resolve({});
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await hub.init();
  const room = await hub.store.createRoom({ projectPath: dataDir, codexProviderId: 'slow' });
  const text = '长消息'.repeat(2000);
  await hub.store.appendMessage(room.id, { sender: 'human', target: 'all', text });
  const before = await hub.store.readLedger(room.id);
  let probes = 0, contexts = 0, reads = 0;
  hub.testProvider = () => { probes++; return gate.promise; };
  hub.getIncrementalContext = () => { contexts++; throw new Error('unexpected context fetch'); };
  const getMessages = hub.store.getMessages.bind(hub.store);
  hub.store.getMessages = (...args) => { reads++; return getMessages(...args); };
  const { structuredContent: data } = await server.executeTool('kilonova_room_sync', {
    roomId: room.id, paneOnly: true, includeFullMessages: true, caller: 'agy', advanceCursor: true,
  });
  assert.equal(data.recentMessages[0].text, text);
  assert.equal(data.desktopSync.agy.pendingCount, 1);
  assert.equal(data.desktopSync.codex.pendingCount, 1);
  assert.equal(data.paneOnly, true);
  assert.equal(probes, 1);
  assert.equal(contexts, 0);
  assert.equal(reads, 2);
  assert.deepEqual(await hub.store.readLedger(room.id), before);
});

test('both image composers handle paste, file selection, drop, limits, deletion, lightbox and failed-send rollback', async () => {
  class Element {
    constructor() { this.children = []; this.events = {}; this.hidden = true; this.value = ''; this.dataset = {}; this.classes = new Set(); this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c) }; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    addEventListener(name, callback) { this.events[name] = callback; }
    focus() { this.focused = true; }
    click() { this.clicked = true; this.onclick?.({ target: this }); }
    contains(other) { return other === this || this.children.includes(other); }
    closest() { return this.container; }
    querySelector(selector) { return this.children.find((el) => el.tag === selector); }
  }
  for (const file of ['public/app.js', 'public/mcp-app.html']) {
    const source = await fs.readFile(file, 'utf8');
    const mcp = file.endsWith('.html');
    const nodes = Object.fromEntries(['pending-images', 'image-picker', 'btn-add-image', 'image-lightbox'].map((id) => [id, new Element()]));
    const image = new Element(); image.tag = 'img';
    const close = new Element(); close.tag = 'button';
    nodes['image-lightbox'].append(image, close);
    const input = new Element(); input.container = new Element();
    const docEvents = {};
    const notices = [];
    const state = { activeRoomId: 'room-a', roomId: 'room-a', pendingImages: [], imageReadQueue: Promise.resolve(), submitting: false, connected: true, target: 'agy' };
    const area = new Element();
    const dom = { composerInput: input, roomView: area };
    const win = new Element();
    const context = vm.createContext({ state, dom, window: win,
      document: { querySelector: (selector) => selector === '.main-column' && area, getElementById: (id) => nodes[id], createElement: () => new Element(), addEventListener: (event, fn) => { docEvents[event] = fn; } },
      FileReader: class { readAsDataURL(file) { this.result = 'data:' + file.type + ';base64,YQ=='; this.onload(); } },
      showToast: (...args) => notices.push(args), autoGrow: () => {}, autoGrowTextarea: () => {},
      apiFetch: async () => { throw new Error('offline'); }, callTool: async () => { throw new Error('offline'); },
    });
    const common = source.slice(source.indexOf('const IMAGE_TYPES ='), source.indexOf(mcp ? 'function renderAttachmentGrid' : 'function renderMessageAttachments'));
    vm.runInContext(common + '\nbindImageComposer();', context);
    const fileImage = { name: 'screen.png', type: 'image/png', size: 1 };
    let prevented = 0;
    const paste = (text, target = area) => docEvents.paste({ target, clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => fileImage }], files: [fileImage], getData: () => text }, preventDefault: () => prevented++ });
    paste('', { closest: (selector) => selector.includes('input') });
    await state.imageReadQueue;
    assert.equal(state.pendingImages.length, 0);
    assert.equal(prevented, 0);
    paste(''); await state.imageReadQueue;
    assert.equal(prevented, 1);
    assert.equal(state.pendingImages.length, 1, 'items and files must not double count the same clipboard image');
    paste('accompanying text', input); await state.imageReadQueue;
    assert.equal(prevented, 1, 'ordinary text paste must remain available');
    assert.equal(state.pendingImages.length, 2);
    docEvents.paste({ clipboardData: { items: [], files: [fileImage], getData: () => '' }, preventDefault: () => prevented++ });
    await state.imageReadQueue;
    assert.equal(state.pendingImages.length, 3, 'clipboard files fallback must work');
    nodes['btn-add-image'].onclick(); assert.equal(nodes['image-picker'].clicked, true);
    nodes['image-picker'].files = [fileImage]; nodes['image-picker'].onchange(); await state.imageReadQueue;
    assert.equal(state.pendingImages.length, 4);
    area.events.dragover({ preventDefault() {} }); assert.ok(input.container.classes.has('drag-over'));
    area.events.drop({ preventDefault() {}, dataTransfer: { files: [fileImage] } }); await state.imageReadQueue;
    assert.equal(state.pendingImages.length, 5); assert.equal(input.container.classes.has('drag-over'), false);
    await context.queueImageFiles([{ ...fileImage, type: 'image/svg+xml' }, { ...fileImage, size: 8 * 1024 * 1024 + 1 }, fileImage, fileImage]);
    assert.equal(state.pendingImages.length, 6); assert.equal(notices.length, 3);
    nodes['pending-images'].children[0].children[0].onclick();
    assert.equal(nodes['image-lightbox'].hidden, false); assert.equal(image.src, state.pendingImages[0].dataUrl);
    docEvents.keydown({ key: 'Escape' }); assert.equal(nodes['image-lightbox'].hidden, true);
    nodes['pending-images'].children[0].children[1].onclick(); assert.equal(state.pendingImages.length, 5);
    state.pendingImages = [];
    let blocked = 0;
    const drag = { preventDefault() { blocked++; }, dataTransfer: { files: [], items: [] } };
    win.events.dragover(drag);
    win.events.drop(drag);
    assert.equal(blocked, 2);
    area.events.dragenter(drag);
    assert.equal(drag.dataTransfer.dropEffect, 'copy');
    area.events.dragenter(drag);
    area.events.dragleave();
    assert.ok(input.container.classes.has('drag-over'));
    area.events.dragleave();
    assert.ok(!input.container.classes.has('drag-over'));
    area.events.drop(drag);
    assert.match(notices.at(-1)[0], /当前宿主环境限制.*Ctrl\+V/);
    assert.equal(notices.at(-1)[1], 'warn');
    drag.dataTransfer.items.push({ kind: 'file', getAsFile: () => ({ ...fileImage, type: '', name: 'file.PNG' }) });
    area.events.drop(drag);
    await context.queueImageFiles(['', 'application/octet-stream', 'IMAGE/X-PNG', 'image/jpg'].map(type => ({ ...fileImage, name: 'photo.JPG', type })));
    context.document.createElement = tag => tag === 'template' ? {
      content: { querySelectorAll: () => [{ getAttribute: () => 'data:image/gif;base64,YQ==' }] },
    } : new Element();
    docEvents.paste({ target: area, clipboardData: { getData: key => key === 'text/html' ? '<img src="data:image/gif;base64,YQ==">' : '' }, preventDefault() {} });
    await state.imageReadQueue;
    assert.equal(state.pendingImages.length, 6);
    ['png', 'jpeg', 'jpeg', 'png', 'jpeg', 'gif'].forEach((ext, i) => {
      assert.equal(state.pendingImages[i].mimeType, 'image/' + ext);
      assert.equal(state.pendingImages[i].dataUrl, 'data:image/' + ext + ';base64,YQ==');
    });
    state.pendingImages = [];
    const bmp = { ...fileImage, type: 'image/bmp', name: 'screenshot.bmp' };
    await context.queueImageFiles([bmp]);
    assert.match(notices.at(-1)[0], /BMP 转换失败/);
    context.Image = class { set src(value) { this.onload(); } };
    context.document.createElement = tag => tag === 'canvas' ? {
      getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,Yg==',
    } : new Element();
    await context.queueImageFiles([bmp]);
    assert.equal(state.pendingImages[0].dataUrl, 'data:image/png;base64,Yg==');
    assert.equal(state.pendingImages[0].mimeType, 'image/png');
    assert.equal(state.pendingImages[0].name, 'screenshot.png');
    state.pendingImages = [];
    const held = context.queueImageFiles([fileImage]); state.activeRoomId = state.roomId = 'room-b'; await held;
    assert.equal(state.pendingImages.length, 0, 'a pending read must not carry files into a new room');
    state.activeRoomId = state.roomId = 'room-a';
    await context.queueImageFiles([fileImage]);
    input.value = 'restore me';
    const start = source.indexOf(mcp ? 'async function sendGoal(mode)' : "async function sendMessage(mode = 'queue')");
    const end = source.indexOf(mcp ? '      dom.btnSend.addEventListener' : 'async function handleInterrupt()', start);
    vm.runInContext(source.slice(start, end), context);
    await (mcp ? context.sendGoal('queue') : context.sendMessage('queue'));
    assert.equal(input.value, 'restore me'); assert.equal(state.pendingImages.length, 1); assert.equal(state.submitting, false);
    input.value = '';
    let sentBody;
    const attachment = { id: 'att_aabb', fileName: 'att_aabb.png', name: 'screen.png' };
    context.renderStream = () => {};
    context.schedulePoll = () => {};
    context.scrollToBottom = () => {};
    context.addOrUpdateMessageFromPayload = () => {};
    context.mergePayload = () => {};
    state.attachmentCache = new Map();
    state.attachmentLoading = new Set();
    state.attachmentFailed = new Set();
    context.callTool = async (_tool, args) => { sentBody = args; return { userMessage: { attachments: [attachment] } }; };
    context.apiFetch = async (_url, args) => { sentBody = args.body; return {}; };
    await (mcp ? context.sendGoal('queue') : context.sendMessage('queue'));
    assert.equal(sentBody.images.length, 1);
    assert.equal(mcp ? sentBody.goal : sentBody.text, '');
    assert.equal(state.pendingImages.length, 0);
    if (mcp) {
      assert.ok(state.attachmentCache.has(attachment.id), 'successful send seeds local image cache');
      state.attachmentCache.clear();
      let resolveLoad;
      let loads = 0;
      context.esc = String;
      context.callTool = async (_name, args, options) => {
        loads++;
        assert.equal(args.action, 'get_attachment'); assert.equal(options.merge, false);
        return new Promise((resolve) => { resolveLoad = resolve; });
      };
      const gridStart = source.indexOf('function renderAttachmentGrid');
      vm.runInContext(source.slice(gridStart, source.indexOf('bindImageComposer();', gridStart)), context);
      const oldMessage = { roomId: 'room-a', attachments: [attachment] };
      context.renderAttachmentGrid(oldMessage); context.renderAttachmentGrid(oldMessage);
      assert.equal(loads, 1, 'concurrent renders share one attachment load');
      resolveLoad({ dataUrl: 'data:image/png;base64,YQ==' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(context.renderAttachmentGrid(oldMessage), /src="data:image\/png;base64,YQ=="/);
      assert.equal(loads, 1, 'cached history images do not fetch again');
      const noticesBeforeFailure = notices.length;
      const missingMessage = { roomId: 'room-a', attachments: [{ id: 'att_missing', name: 'missing.png' }] };
      context.callTool = async () => { loads++; throw new Error('Attachment not found'); };
      assert.match(context.renderAttachmentGrid(missingMessage), /图片加载中/);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(state.attachmentLoading.has('att_missing'), false);
      assert.equal(state.attachmentFailed.has('att_missing'), true);
      for (let i = 0; i < 5; i++) assert.match(context.renderAttachmentGrid(missingMessage), /图片加载失败/);
      assert.equal(loads, 2, 'missing attachment must not retry on subsequent stream renders');
      assert.equal(notices.length, noticesBeforeFailure + 1, 'a missing attachment emits only one toast');
      context.callTool = async () => { loads++; return null; };
      const emptyMessage = { attachments: [{ id: 'att_empty' }] };
      context.renderAttachmentGrid(emptyMessage);
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(context.renderAttachmentGrid(emptyMessage), /图片加载失败/);
      assert.equal(loads, 3, 'empty attachment responses must also stop retrying');
      dom.stream = new Element();
      const previewStart = source.indexOf("dom.stream.addEventListener('click', (ev) => { const button = ev.target.closest('[data-image-id]');");
      vm.runInContext(source.slice(previewStart, source.indexOf('\n', previewStart)), context);
      let opened = 0;
      context.openImage = () => { opened++; };
      dom.stream.events.click({ target: { closest: () => ({ dataset: { imageId: 'att_missing' } }) } });
      assert.equal(opened, 0, 'missing cached source cannot open the lightbox');
      dom.stream.events.click({ target: { closest: () => ({ dataset: { imageId: attachment.id } }) } });
      assert.equal(opened, 1, 'cached images remain previewable');
    }
  }
});

test('MCP image-only collaboration persists metadata and lazily retrieves room-owned image data', async (t) => {
  await fs.mkdir(path.resolve('tmp'), { recursive: true });
  const root = await fs.mkdtemp(path.resolve('tmp/image-mcp-'));
  const projectPath = path.join(root, 'project');
  await fs.mkdir(projectPath);
  await promisify(execFile)('git', ['init'], { cwd: projectPath, windowsHide: true });
  const projectEntries = await fs.readdir(projectPath);
  const hub = createSharedHub({ dataDir: path.join(root, 'data'), detectClisFn: async () => ({}), adapterFactories: {
    agy: createMockAdapterFactory('agy'), codex: createMockAdapterFactory('codex'),
  } });
  const server = createMcpServer({ hub, detectClisFn: async () => ({}) });
  t.after(async () => { await server.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const { room } = await hub.bindRoom({ projectPath });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0f8AAAAASUVORK5CYII=';
  const sent = await server.executeTool('kilonova_collaborate', { roomId: room.id, target: 'codex', images: [{ name: 'screen.png', mimeType: 'image/png', data }] });
  const att = sent.structuredContent.userMessage.attachments[0];
  assert.match(sent.content[0].text, /\*\*Goal\*\*: \[附带 1 张图片\]/);
  await assert.rejects(server.executeTool('kilonova_room_control', { action: 'invalid' }), /"get_attachment"/);
  assert.equal(sent.structuredContent.userMessage.text, '');
  assert.deepEqual(Object.keys(att).sort(), ['id', 'kind', 'name', 'mimeType', 'fileName', 'size', 'createdAt'].sort());
  assert.ok(sent.structuredContent.recentMessages.some((m) => m.attachments?.[0]?.id === att.id));
  const refreshed = await server.executeTool('kilonova_room_sync', { roomId: room.id });
  assert.equal(refreshed.structuredContent.recentMessages.find((m) => m.sender === 'human').attachments[0].id, att.id);
  const image = await server.executeTool('kilonova_room_control', { action: 'get_attachment', roomId: room.id, attachmentId: att.id });
  assert.equal(image.structuredContent.dataUrl, `data:image/png;base64,${data}`);
  assert.equal(image.structuredContent.mimeType, 'image/png');
  await assert.rejects(server.executeTool('kilonova_room_control', { action: 'get_attachment', roomId: room.id, attachmentId: '../rooms.json' }), /Invalid attachment id/);
  const { room: other } = await hub.bindRoom({ projectPath, createNew: true });
  await assert.rejects(server.executeTool('kilonova_room_control', { action: 'get_attachment', roomId: other.id, attachmentId: att.id }), /Attachment not found/);
  await assert.rejects(server.executeTool('kilonova_collaborate', { roomId: room.id }), /goal or images/);
  assert.deepEqual(await fs.readdir(projectPath), projectEntries);
});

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
  assert.equal(initRes.result.serverInfo.version, PACKAGE_VERSION);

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
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);
  for (const byte of frame) input.write(Buffer.from([byte]));

  const resp = await received;
  assert.equal(resp.id, 42);
  assert.equal(resp.error.code, -32601);

  await server.close();
});

test('MCP server: kilonova_room_control(action="pick_folder") returns picked path or cancelled cleanly', async () => {
  const calls = [];
  let nextResult = { cancelled: false, path: 'G:\\github_programs\\Kilonova' };
  const server = createMcpServer({
    pickFolderFn: async (opts) => {
      calls.push(opts);
      return nextResult;
    },
  });

  const pickedResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'kilonova_room_control',
      arguments: { action: 'pick_folder', projectPath: 'G:\\github_programs', name: 'Open workspace' },
    },
  });
  assert.equal(pickedResp.result.isError, undefined);
  assert.equal(pickedResp.result.structuredContent.action, 'pick_folder');
  assert.equal(pickedResp.result.structuredContent.cancelled, false);
  assert.equal(pickedResp.result.structuredContent.pickedPath, 'G:\\github_programs\\Kilonova');
  assert.deepEqual(calls[0], { initialDir: 'G:\\github_programs', title: 'Open workspace' });

  nextResult = { cancelled: true, path: null };
  const cancelResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'kilonova_room_control',
      arguments: { action: 'pick_folder' },
    },
  });
  assert.equal(cancelResp.result.isError, undefined);
  assert.equal(cancelResp.result.structuredContent.cancelled, true);
  assert.equal(cancelResp.result.structuredContent.pickedPath, null);

  await server.close();
});

test('MCP server: bind_session enforces unique desktop bindings and rejects ambiguous multi-room writes without roomId', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-bind-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'multi-room-proj');
  await fs.mkdir(projectDir, { recursive: true });

  const server = createMcpServer({ dataDir });
  try {
    const r1 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_bind',
        arguments: { projectPath: projectDir, name: 'Topic One', agySessionId: 'conv-topic-1', createNew: true },
      },
    });
    assert.equal(r1.result.isError, undefined);
    const room1 = r1.result.structuredContent.room;
    assert.equal(room1.sessions.agy.desktopId, 'conv-topic-1');

    const r2 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_control',
        arguments: { action: 'create', projectPath: projectDir, name: 'Topic Two', agySessionId: 'conv-topic-2' },
      },
    });
    assert.equal(r2.result.isError, undefined);
    const room2 = r2.result.structuredContent.room;
    assert.equal(room2.sessions.agy.desktopId, 'conv-topic-2');

    // Ambiguous update by projectPath without roomId must fail loudly
    const ambigUpdate = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_control',
        arguments: { action: 'update', projectPath: projectDir, name: 'Should Fail' },
      },
    });
    assert.equal(ambigUpdate.result.isError, true);
    assert.match(ambigUpdate.result.content[0].text, /Multiple Kilonova rooms match/);

    // Explicit bind_session conflict rejected unless force=true
    const conflictBind = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_control',
        arguments: { action: 'bind_session', roomId: room2.id, client: 'agy', sessionId: 'conv-topic-1' },
      },
    });
    assert.equal(conflictBind.result.isError, true);

    const forceBind = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_control',
        arguments: { action: 'bind_session', roomId: room2.id, client: 'agy', sessionId: 'conv-topic-1', force: true },
      },
    });
    assert.equal(forceBind.result.isError, undefined);
    assert.equal(forceBind.result.structuredContent.room.sessions.agy.desktopId, 'conv-topic-1');
  } finally {
    await server.close();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
});

test('MCP server: preserves full untruncated long messages and supports targeted interrupt + dual activeMessages', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-fullmsg-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'proj');
  await fs.mkdir(projectDir, { recursive: true });

  const longText = `START_HEADER\n${'长消息正文内容。'.repeat(2500)}\nEND_FOOTER_MARKER`;
  const longThought = `THOUGHT_START\n${'深度思考步骤。'.repeat(1200)}\nTHOUGHT_END`;
  assert.ok(longText.length > 18000);

  const interruptCalls = [];
  const hub = createSharedHub({ dataDir });
  await hub.init();
  const { room } = await hub.bindRoom({ projectPath: projectDir, name: 'FullMsg Room' });
  await hub.store.appendMessage(room.id, {
    sender: 'codex',
    role: 'implementer',
    target: 'agy',
    kind: 'chat',
    text: longText,
    thought: longThought,
  });

  const origGetLive = hub.getLiveRoomState.bind(hub);
  hub.getLiveRoomState = async (rid, opts) => {
    const base = await origGetLive(rid, opts);
    return {
      ...base,
      status: {
        ...base.status,
        activeAgent: 'agy',
        activeAgents: ['agy', 'codex'],
        queueLengths: { agy: 0, codex: 1 },
      },
      activeMessage: { id: 'live_agy', sender: 'agy', text: longText, status: 'streaming' },
      activeMessages: [
        { id: 'live_agy', sender: 'agy', text: longText, status: 'streaming' },
        { id: 'live_codex', sender: 'codex', text: 'Codex streaming concurrently', status: 'streaming' },
      ],
    };
  };
  hub.interruptRoom = async (rid, opts = {}) => {
    interruptCalls.push({ rid, opts });
    return { interrupted: true, liveState: null };
  };

  const server = createMcpServer({ hub });
  try {
    const syncRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'kilonova_room_sync', arguments: { roomId: room.id } },
    });
    assert.equal(syncRes.result.isError, undefined);
    const sc = syncRes.result.structuredContent;
    const storedMsg = sc.recentMessages.find((m) => m.sender === 'codex');
    assert.equal(storedMsg.text, longText, 'recentMessages text must not be truncated');
    assert.equal(storedMsg.thought, longThought, 'recentMessages thought must not be truncated');
    assert.equal(sc.activeMessages.length, 2, 'dual concurrent activeMessages should be exposed');
    assert.equal(sc.activeMessages[0].text, longText, 'activeMessages text must not be truncated');
    assert.deepEqual(sc.liveStatus.activeAgents, ['agy', 'codex']);

    const intRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'kilonova_room_control',
        arguments: { action: 'interrupt', roomId: room.id, target: 'codex' },
      },
    });
    assert.equal(intRes.result.isError, undefined);
    assert.deepEqual(interruptCalls, [{ rid: room.id, opts: { target: 'codex' } }]);
    assert.match(intRes.result.structuredContent.notice, /Interrupted Codex/);
  } finally {
    await server.close();
    await hub.dispose();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
});

test('MCP provider CRUD/test masks keys, binds rooms and validates remote model membership', async t => {
  const rootBase = path.resolve('.work-v120'); await fs.mkdir(rootBase, { recursive: true });
  const root = await fs.mkdtemp(path.join(rootBase, 'mcp-provider-'));
  const hub = createSharedHub({ dataDir: path.join(root, 'data'), detectClisFn: async () => ({}) });
  const server = createMcpServer({ hub, detectClisFn: async () => ({}) });
  t.after(async () => { await server.close(); await hub.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  const secret = 'sk-mcp-provider-secret-6543';
  const save = await server.executeTool('kilonova_room_control', { action: 'save_provider', provider: { agent: 'codex', name: 'test relay', baseUrl: 'http://127.0.0.1:9/v1', apiKey: secret, customModels: ['my-model'] } });
  assert.equal(JSON.stringify(save).includes(secret), false);
  const id = save.structuredContent.provider.id;
  const originalProbe = hub.testProvider.bind(hub);
  hub.testProvider = (id, options) => originalProbe(id, { ...options, fetchFn: async () => ({ ok: true, json: async () => ({ data: [{ id: 'remote-only' }] }) }) });
  const tested = await server.executeTool('kilonova_room_control', { action: 'test_provider', providerId: id });
  assert.equal(tested.structuredContent.providerModels.connected, true);
  assert.equal(tested.structuredContent.providerModels.modelCount, 1);
  const bound = await server.executeTool('kilonova_room_bind', { projectPath: root, codexProviderId: id });
  const roomId = bound.structuredContent.room.id;
  assert.equal(bound.structuredContent.room.codexProviderId, id);
  await assert.rejects(server.executeTool('kilonova_room_control', { action: 'update', roomId, codexModel: 'made-up' }));
  const changed = await server.executeTool('kilonova_room_control', { action: 'update', roomId, codexModel: 'remote-only' });
  assert.equal(changed.structuredContent.room.codexModel, 'remote-only');
  const edit = await server.executeTool('kilonova_room_control', { action: 'save_provider', roomId, provider: { id, apiKey: '', name: 'edited' } });
  assert.equal((await hub.providers.getRaw(id)).apiKey, secret);
  assert.equal(edit.structuredContent.modelCatalog.codex.models[0].id, 'remote-only');
  const deleted = await server.executeTool('kilonova_room_control', { action: 'delete_provider', providerId: id, roomId });
  assert.equal(deleted.structuredContent.room.codexProviderId, null);
  for (const response of [tested, bound, changed, edit, deleted]) assert.equal(JSON.stringify(response).includes(secret), false);
  const roomFiles = await fs.readdir(hub.store.getRoomDir(roomId));
  for (const name of roomFiles) if (name.endsWith('.json') || name.endsWith('.jsonl')) assert.equal((await fs.readFile(path.join(hub.store.getRoomDir(roomId), name), 'utf8')).includes(secret), false);
});

test('MCP exposes desktopSync status, exports desktop sync markdown without advancing hook cursor, and seeds desktop conversation when requested', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kilonova-mcp-desksync-'));
  const dataDir = path.join(tmpBase, 'data');
  const projectDir = path.join(tmpBase, 'repo');
  await fs.mkdir(projectDir, { recursive: true });

  const createdCalls = [];
  const hub = createSharedHub({
    dataDir,
    detectClisFn: async () => ({ agy: { found: true }, codex: { found: true } }),
    createAgyConversationFn: async (opts) => {
      createdCalls.push(opts);
      return { created: true, conversationId: 'conv-seeded-123', projectId: 'proj-1', reason: 'ok' };
    },
  });
  const server = createMcpServer({ hub, detectClisFn: async () => ({ agy: { found: true }, codex: { found: true } }) });
  t.after(async () => {
    await server.close();
    await hub.dispose();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  });

  const { room } = await hub.bindRoom({
    projectPath: projectDir,
    name: 'DesktopSyncTest',
    agyDesktopSessionId: 'conv-orig-1',
    autoCreateAgyDesktop: false,
  });
  // Peer-only solo chat with Codex must NOT count toward AGY desktop sync
  await hub.store.appendMessage(room.id, { sender: 'human', role: 'human', target: 'codex', kind: 'chat', text: '仅和Codex单聊的私密指令' });
  await hub.store.appendMessage(room.id, { sender: 'codex', role: 'implementer', target: 'human', kind: 'chat', text: '仅Codex单聊回复' });
  // Collaboration messages involving AGY DO count toward AGY desktop sync
  await hub.store.appendMessage(room.id, { sender: 'human', role: 'human', target: 'auto', kind: 'chat', text: '把履带方案统一成每节双驱', meta: { autonomousMission: true } });
  await hub.store.appendMessage(room.id, { sender: 'codex', role: 'implementer', target: 'agy', kind: 'chat', relayTurn: 1, text: '已完成每节双驱方案与物料表更新' });

  const syncRes = await server.executeTool('kilonova_room_sync', { roomId: room.id, advanceCursor: false, includeFullMessages: true });
  assert.equal(syncRes.structuredContent.desktopSync.agy.desktopId, 'conv-orig-1');
  assert.equal(syncRes.structuredContent.desktopSync.agy.pendingCount, 2);
  assert.equal(syncRes.structuredContent.desktopSync.agy.lastSyncedAt, null);

  const exportRes = await server.executeTool('kilonova_room_control', {
    action: 'export_desktop_sync',
    roomId: room.id,
    client: 'agy',
  });
  assert.equal(exportRes.structuredContent.pendingCount, 2);
  assert.match(exportRes.structuredContent.markdown, /把履带方案统一成每节双驱/);
  assert.match(exportRes.structuredContent.markdown, /已完成每节双驱方案与物料表更新/);
  assert.doesNotMatch(exportRes.structuredContent.markdown, /仅和Codex单聊的私密指令/);
  assert.doesNotMatch(exportRes.structuredContent.markdown, /仅Codex单聊回复/);
  const diskMd = await fs.readFile(exportRes.structuredContent.syncFile, 'utf8');
  assert.match(diskMd, /已完成每节双驱方案与物料表更新/);

  // Exporting sync markdown must NOT advance desktopCursors
  const afterExport = await hub.getDesktopSyncStatus(room.id);
  assert.equal(afterExport.agy.pendingCount, 2);
  assert.equal(afterExport.agy.syncFileExists, true);

  // Explicit continue-in-desktop with seedPrompt=true passes synced context to CreateConversation
  const seedRes = await server.executeTool('kilonova_room_control', {
    action: 'create_desktop_conversation',
    roomId: room.id,
    force: true,
    seedPrompt: true,
  });
  assert.equal(seedRes.structuredContent.desktopConversation.created, true);
  assert.equal(seedRes.structuredContent.desktopConversation.conversationId, 'conv-seeded-123');
  assert.equal(createdCalls.length, 1);
  assert.match(createdCalls[0].prompt || '', /已完成每节双驱方案与物料表更新/);
  assert.match(createdCalls[0].prompt || '', /desktop-sync-agy\.md/);
});

test('pane pages isolate live turns, summarize peer activity and load older records without probes', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kn-pane-pages-'));
  const hub = createSharedHub({ dataDir });
  const server = createMcpServer({ hub, detectClisFn: async () => ({}) });
  t.after(async () => {
    hub._runningJobs.delete('worker');
    await server.close();
    await hub.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await hub.init();
  const room = await hub.store.createRoom({ projectPath: dataDir });
  const peer = await hub.store.createRoom({ projectPath: dataDir });
  const msg = await hub.store.appendMessage(peer.id, { text: 'peer' });
  await hub.store.updateRoom(peer.id, { name: 'renamed' });
  const session = await hub.orchestrator.getSession(room.id);
  const other = await hub.orchestrator.getSession(peer.id);
  other.getPendingApprovals = () => [{ approvalId: 'q' }];
  other.getStatus = () => ({ activeAgents: ['agy'] });
  hub._runningJobs.set('worker', { roomId: peer.id, target: 'codex', job: { status: 'running' } });
  session.getActiveMessages = () => ['agy', 'codex'].map(sender => ({ id: 'live_' + sender, sender, text: '…' }));
  const rows = Array.from({ length: 143 }, (_, i) => JSON.stringify({ id: 'm' + i, sender: 'human', text: String(i) }));
  await fs.writeFile(path.join(hub.store.getRoomDir(room.id), 'messages.jsonl'), rows.join('\n') + '\n');
  const reads = [];
  const get = hub.store.getMessages.bind(hub.store);
  hub.store.getMessages = (id, opts) => { reads.push(id); return get(id, opts); };
  const { structuredContent: pane } = await server.executeTool('kilonova_room_sync', { roomId: room.id, paneOnly: true });
  assert.equal(pane.recentMessages.length, 40);
  assert.equal(pane.recentMessages[0].id, 'm103');
  assert.equal(pane.activeMessages.length, 2);
  assert.equal(pane.hasMoreMessages, true);
  const summary = pane.rooms.find(r => r.id === peer.id);
  assert.equal(summary.latestMessageId, msg.id);
  assert.deepEqual(summary.activeAgents, ['agy', 'codex']);
  assert.equal(summary.busy, true);
  assert.equal(summary.pendingApprovalsCount, 1);
  assert.ok(reads.every(id => id === room.id));
  const args = { action: 'load_messages', roomId: room.id, beforeOffset: pane.historyCursor };
  hub.getDesktopSyncStatus = () => assert.fail('unexpected sync');
  hub.listProviders = () => assert.fail('unexpected catalog');
  const { structuredContent: page } = await server.executeTool('kilonova_room_control', { ...args, limit: 120 });
  assert.equal(page.messages.length, 100);
  assert.equal(page.messages.at(-1).id, 'm102');
  assert.equal(page.roomId, room.id);
  assert.equal('room' in page, false);
  const { structuredContent: oldest } = await server.executeTool('kilonova_room_control', { ...args, beforeOffset: page.historyCursor });
  assert.deepEqual(oldest.messages.map(m => m.id), ['m0', 'm1', 'm2']);
  assert.equal(oldest.hasMoreMessages, false);
});

test('MCP and Web group projects in activity order, disambiguate names and summarize collapsed rooms', async () => {
  for (const file of ['public/mcp-app.html', 'public/app.js']) {
    const source = await fs.readFile(file, 'utf8');
    const mcp = file.endsWith('.html');
    const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
    const state = { collapsedProjects: new Set() };
    const context = vm.createContext({ state, esc: String, escapeHtml: String });
    vm.runInContext(slice('function projectKey(', mcp ? 'function mergePayload(' : 'function formatTime(')
      + slice('function projectMarkup(', mcp ? 'function roomSignals(' : 'function renderRoomsList('), context);
    const { projectKey, groupRooms, projectMarkup } = context;
    assert.equal(projectKey(' C:\\ '), 'c:/');
    assert.equal(projectKey('/'), '/');
    assert.equal(projectKey('\\\\HOST\\Share\\Repo\\'), projectKey('//host/share/repo'));
    assert.notEqual(projectKey('/Work/A'), projectKey('/work/A'));
    const paths = ['G:\\Team\\Orbit\\', 'D:/Work/Orbit', 'g:/team/ORBIT/', '', '/home/Studio', null];
    const rooms = paths.map((projectPath, id) => ({ id, projectPath }));
    const groups = groupRooms(rooms);
    assert.deepEqual(Array.from(groups, g => g.name), ['Team/Orbit', 'Work/Orbit', '未绑定路径', 'Studio']);
    assert.deepEqual(Array.from(groups[0].rooms, r => r.id), [0, 2]);
    assert.equal(groups[2].key, '__unbound__');
    assert.equal(groups[2].rooms.length, 2);
    const indicators = new Map([[0, { approvals: 2, running: true }], [2, { approvals: 1, unread: true }]]);
    const render = () => projectMarkup(groups[0], indicators, 0, r => 'child-' + r.id);
    assert.match(render(), /aria-expanded="true"[\s\S]*child-0child-2/);
    state.collapsedProjects.add(groups[0].key);
    const closed = render();
    assert.match(closed, /contains-active/);
    assert.match(closed, /aria-expanded="false"/);
    assert.match(closed, /待审批 3/);
    assert.match(closed, /project-running/);
    assert.match(closed, /project-unread/);
    assert.doesNotMatch(closed, /child-/);
  }
});
