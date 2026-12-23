import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ProviderStore, sanitizeProvider, prepareAgyRuntime, prepareCodexRuntime } from '../src/providers.js';
import { SharedHub } from '../src/hub.js';
import { probeProviderModels } from '../src/cli-detect.js';
import { AgyAdapter } from '../src/adapters/agy-adapter.js';
import { buildProviderHistory, PROVIDER_HISTORY_LIMIT } from '../src/providers.js';

test('provider history keeps recent dialogue and short tool summaries without megabytes of output', () => {
  const messages = Array.from({ length: 60 }, (_, i) => ({ sender: 'human', text: 'entry-' + i + ' ' + 'x'.repeat(2000) }));
  messages.push({ sender: 'agy', text: 'most recent reply', tools: [{
    name: 'review', status: 'done', summary: 'checks passed', detail: { output: 'huge'.repeat(600000) },
  }] });
  const history = buildProviderHistory(messages, { decisions: [{ title: 'x'.repeat(90000) }] });
  assert.ok(history.length <= PROVIDER_HISTORY_LIMIT);
  assert.match(history, /entry-59/);
  assert.doesNotMatch(history, /entry-0 |huge|detail/);
  const last = history.split('\n').slice(2).map(JSON.parse).find(m => m.text === 'most recent reply');
  assert.deepEqual(last.tools, [{ name: 'review', status: 'done', summary: 'checks passed' }]);
});

async function fixture(t) {
  const base = path.resolve('.work-v120'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'provider-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}
const input = { agent: 'codex', name: 'local relay', mode: 'api', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-provider-secret-9876', customModels: 'custom-a,custom-b\ncustom-a' };
test('provider CRUD persists atomically, builtins read-only, blank key preserved and clear explicit', async t => {
  const root = await fixture(t); const store = new ProviderStore(root);
  assert.equal((await store.list()).length, 2);
  const p = await store.create(input);
  assert.equal('apiKey' in p, false); assert.equal(p.hasApiKey, true); assert.equal(p.apiKeyMasked, '****9876');
  assert.equal(JSON.stringify(await store.list()).includes(input.apiKey), false);
  assert.equal((await new ProviderStore(root).getRaw(p.id)).apiKey, input.apiKey);
  await store.update(p.id, { apiKey: '', name: 'renamed' }); assert.equal((await store.getRaw(p.id)).apiKey, input.apiKey);
  await store.update(p.id, { clearApiKey: true }); assert.equal((await store.getRaw(p.id)).apiKey, '');
  assert.deepEqual((await store.getRaw(p.id)).customModels, ['custom-a', 'custom-b']);
  await assert.rejects(store.delete('codex-cli-default'), /read-only/);
  await assert.rejects(store.update('agy-cli-default', {}), /read-only/);
  await store.delete(p.id); assert.equal(await store.getRaw(p.id), null);
  assert.deepEqual((await fs.readdir(root)).filter(n => /tmp|lock/.test(n)), []);
  assert.equal(sanitizeProvider({ apiKey: 'short' }).apiKeyMasked.includes('short'), false);
});
test('separate store instances serialize concurrent changes without losing presets', async t => {
  const root = await fixture(t);
  await Promise.all(Array.from({ length: 8 }, (_, n) => new ProviderStore(root).create({ ...input, name: `relay${n}` })));
  assert.equal((await new ProviderStore(root).list()).length, 10);
});
test('isolated AGY/Codex runtime writes no keys/config into project or original homes', async t => {
  const root = await fixture(t); const store = new ProviderStore(path.join(root, 'data'));
  const fakeHome = path.join(root, 'original-home'); await fs.mkdir(fakeHome);
  const env = { USERPROFILE: fakeHome, HOME: fakeHome, CODEX_HOME: fakeHome, TEST_PROVIDER_KEY: 'env-secret' };
  const codex = { ...input, id: 'relay', apiKey: '', apiKeyEnv: 'TEST_PROVIDER_KEY' };
  const cr = await prepareCodexRuntime(codex, { dataDir: store.dataDir, env });
  const ar = await prepareAgyRuntime({ ...codex, agent: 'agy' }, { dataDir: store.dataDir, env });
  assert.equal(cr.env.KILONOVA_PROVIDER_API_KEY, 'env-secret'); assert.equal(cr.env.KILONOVA_INTERNAL_CHILD, '1');
  assert.equal(cr.env.CODEX_HOME, path.join(store.dataDir, 'provider-homes', 'codex', 'relay'));
  assert.equal(cr.extraArgs.join(' ').includes('env-secret'), false);
  assert.ok(cr.extraArgs.includes('model_providers.kilonova.env_key="KILONOVA_PROVIDER_API_KEY"'));
  const agyHome = path.join(store.dataDir, 'provider-homes', 'agy', 'relay');
  assert.deepEqual(ar.extraArgs, ['--app-data-dir', 'antigravity-cli', '--cli_dir_name', 'relay']);
  assert.equal(ar.env.USERPROFILE, agyHome);
  assert.equal(ar.env.GEMINI_API_KEY, 'env-secret');
  const settings = await fs.readFile(path.join(agyHome, '.gemini/antigravity-cli/relay/settings.json'), 'utf8');
  assert.equal(JSON.parse(settings).modelProvider, 'gemini'); assert.equal(settings.includes('env-secret'), false);
  assert.deepEqual(await fs.readdir(fakeHome), []);
  assert.deepEqual((await prepareCodexRuntime({ mode: 'cli' }, { env })).extraArgs, []);
  await assert.rejects(prepareAgyRuntime({ ...codex, agent: 'agy', id: '../escape' }, { dataDir: store.dataDir }), /Invalid/);
});
test('model probe uses authoritative remote lists, records failures and supports user model IDs', async () => {
  const remote = await probeProviderModels(input, { fetchFn: async () => ({ ok: true, json: async () => ({ data: [{ id: 'actual-model' }] }) }) });
  assert.deepEqual(remote.models.map(m => m.id), ['actual-model']); assert.equal(remote.connected, true);
  const configured = await probeProviderModels({ ...input, customModels: ['user-model'] }, { fetchFn: async () => { throw new Error(input.apiKey); } });
  assert.equal(configured.status, 'configured'); assert.equal(configured.connected, false);
  assert.equal(JSON.stringify(configured).includes(input.apiKey), false);
});
test('provider switches and edits rebuild only selected workers/relay and deletion resets room binding', async t => {
  const root = await fixture(t); const created = [];
  const factory = agent => options => {
    const a = new EventEmitter(); a.options = options; a.agent = agent;
    a.start = async () => ({ sessionId: `${agent}-${created.length}` });
    a.updateConfig = async () => {}; a.interrupt = async () => {}; a.dispose = async () => { a.disposed = true; };
    created.push(a); return a;
  };
  const hub = new SharedHub({ dataDir: path.join(root, 'data'), detectClisFn: async () => ({}), adapterFactories: { agy: factory('agy'), codex: factory('codex') } });
  t.after(() => hub.dispose());
  const { room } = await hub.bindRoom({ projectPath: root });
  const agy = await hub._getOrStartWorkerAdapter(room, 'agy', 'planner', 'sandbox-approve');
  const codex = await hub._getOrStartWorkerAdapter(room, 'codex', 'implementer', 'sandbox-approve');
  const p = await hub.saveProvider(input);
  await hub.updateRoom(room.id, { codexProviderId: p.id });
  assert.equal(codex.disposed, true); assert.equal(agy.disposed, undefined);
  let updated = await hub.store.getRoom(room.id);
  const custom = await hub._getOrStartWorkerAdapter(updated, 'codex', 'implementer', 'sandbox-approve');
  assert.equal(custom.options.sessionId, null); assert.equal(custom.options.env.KILONOVA_PROVIDER_API_KEY, input.apiKey);
  const session = await hub.orchestrator.getSession(room.id);
  const relayAgy = await session._ensureAdapter('agy'); const relayCodex = await session._ensureAdapter('codex');
  await hub.saveProvider({ id: p.id, name: 'changed' });
  assert.equal(custom.disposed, true); assert.equal(relayCodex.disposed, true); assert.equal(relayAgy.disposed, undefined); assert.equal(agy.disposed, undefined);
  await hub.deleteProvider(p.id); updated = await hub.store.getRoom(room.id);
  assert.equal(updated.codexProviderId, null);
  assert.equal((await hub.listProviders()).length, 2);
});

test('API runtime sessions never auto-claim desktop identity and adapter output redacts secrets', async t => {
  const root = await fixture(t);
  const hub = new SharedHub({ dataDir: path.join(root, 'data'), detectClisFn: async () => ({}) });
  t.after(() => hub.dispose());
  const p = await hub.saveProvider(input);
  const { room } = await hub.bindRoom({ projectPath: root, codexProviderId: p.id });
  const updated = await hub.store.updateRuntimeSession(room.id, 'codex', 'workerId', 'api-worker');
  assert.equal(updated.sessions.codex.desktopId, null);
  const adapter = new EventEmitter(); let emitted;
  adapter.on('text_delta', event => { emitted = event.delta; });
  adapter.start = async () => ({ text: input.apiKey });
  adapter.sendTurn = async () => { throw new Error(`connection failed ${input.apiKey}`); };
  adapter.resetSession = async () => { throw new Error(input.apiKey); };
  hub.protectAdapter(adapter, await hub.providers.getRaw(p.id));
  adapter.emit('text_delta', { delta: input.apiKey }); assert.equal(emitted, '[REDACTED]');
  assert.equal((await adapter.start()).text, '[REDACTED]');
  await assert.rejects(adapter.sendTurn(), error => !error.message.includes(input.apiKey));
  await assert.rejects(adapter.resetSession(), error => !error.message.includes(input.apiKey));
});

test('one relay conversation continues official → API A → API B → official → API A across server restarts', async t => {
  const root = await fixture(t);
  const seen = [];
  let serial = 0;
  const options = {
    dataDir: path.join(root, 'data'),
    detectClisFn: async () => ({}),
    adapterFactories: {
      codex: config => {
        const adapter = new EventEmitter();
        adapter.sessionId = config.sessionId || `native-${++serial}`;
        adapter.start = async () => ({ sessionId: adapter.sessionId });
        adapter.dispose = async () => {};
        adapter.interrupt = async () => {};
        adapter.updateConfig = async () => {};
        adapter.sendTurn = async turn => {
          seen.push({ ...turn, resumed: config.sessionId, id: adapter.sessionId, effort: config.reasoningEffort });
          return { sessionId: adapter.sessionId, text: `reply-${seen.length}` };
        };
        return adapter;
      },
    },
  };
  let hub = new SharedHub(options);
  t.after(() => hub.dispose());
  const { room } = await hub.bindRoom({ projectPath: root, codexDesktopSessionId: 'original-desktop', codexEffort: 'high' });
  const a = await hub.saveProvider(input);
  const b = await hub.saveProvider({ ...input, name: 'API B' });
  const turn = async text => {
    const session = await hub.orchestrator.getSession(room.id);
    await session.postHumanMessage({ target: 'codex', text });
    await session.waitUntilIdle();
    return seen.at(-1);
  };

  const official = await turn('original task details');
  assert.equal(official.resumed, 'original-desktop');
  await hub.store.appendMessage(room.id, {
    kind: 'chat', sender: 'agy', text: 'inspection complete',
    attachments: [{ id: 'att_test', name: 'evidence.png', path: path.join(root, 'evidence.png') }],
    tools: [{ name: 'test', detail: '435 validation records' }],
  });
  await hub.updateRoom(room.id, { codexProviderId: a.id });
  const firstA = await turn('progress on A');
  assert.equal(firstA.resumed, null);
  assert.equal(firstA.effort, 'high');
  assert.match(firstA.text, /original task details/);
  assert.match(firstA.text, /435 validation records/);
  assert.match(firstA.text, /evidence\.png/);
  assert.equal(firstA.attachments[0].name, 'evidence.png');
  const nextA = await turn('more on A');
  assert.equal(nextA.id, firstA.id);
  assert.doesNotMatch(nextA.text, /original task details|progress on A/);
  await hub.updateRoom(room.id, { codexProviderId: b.id });
  const firstB = await turn('progress on B');
  assert.equal(firstB.resumed, null);
  assert.match(firstB.text, /more on A/);
  await hub.dispose();
  hub = new SharedHub(options);
  await hub.updateRoom(room.id, { codexProviderId: null });
  const returnedOfficial = await turn('back to official');
  assert.equal(returnedOfficial.resumed, official.id);
  assert.match(returnedOfficial.text, /progress on B/);
  await hub.updateRoom(room.id, { codexProviderId: a.id });
  const returnedA = await turn('back to A');
  assert.equal(returnedA.resumed, firstA.id);
  assert.match(returnedA.text, /back to official/);
  assert.doesNotMatch(returnedA.text, /more on A|original task details/);
  assert.equal((await hub.store.getRoom(room.id)).sessions.codex.desktopId, 'original-desktop');
});

test('AGY sends the selected ACP effort, restores its initial value, and surfaces a rejected choice', async () => {
  const adapter = new AgyAdapter({ apiProvider: true, sessionId: 'mock-acp', reasoningEffort: 'high' });
  adapter.on('error', () => {});
  adapter.ready = true;
  const option = { id: 'thinking', category: 'thought_level', currentValue: 'MEDIUM', options: [
    { group: 'levels', options: [{ value: 'HIGH' }, { value: 'MEDIUM' }] },
  ] };
  adapter._configOptions = [option];
  adapter._defaultEffort = option.currentValue;
  const requests = [];
  adapter.rpc = { request: async (method, params) => {
    requests.push([method, params]);
    if (params.value === 'xhigh') throw new Error('level unavailable');
    return { configOptions: [{ ...option, currentValue: params.value }] };
  } };
  await adapter._applyReasoningEffort();
  assert.deepEqual(requests[0], ['session/set_config_option', { sessionId: 'mock-acp', configId: 'thinking', value: 'HIGH' }]);
  assert.equal(adapter.getStatus().reasoningEffortAccepted, 'high');
  await adapter.updateConfig({ reasoningEffort: null });
  assert.equal(requests[1][1].value, 'MEDIUM');
  await adapter.updateConfig({ reasoningEffort: 'xhigh' });
  assert.match(adapter.getStatus().reasoningEffortError, /xhigh.*level unavailable/);
  await assert.rejects(adapter.sendTurn({ text: 'continue' }), /level unavailable/);
  assert.equal(requests.length, 3);
});

test('a delegated job can resume its prior provider session with work completed on another source', async t => {
  const root = await fixture(t);
  const requests = [];
  let serial = 0;
  const hub = new SharedHub({
    dataDir: path.join(root, 'data'),
    detectClisFn: async () => ({}),
    adapterFactories: { codex: options => {
      const adapter = new EventEmitter();
      adapter.sessionId = options.sessionId || `worker-${++serial}`;
      adapter.start = async () => ({ sessionId: adapter.sessionId });
      adapter.updateConfig = async () => {};
      adapter.dispose = async () => {};
      adapter.interrupt = async () => {};
      adapter.sendTurn = async request => {
        requests.push({ ...request, resumed: options.sessionId, id: adapter.sessionId });
        return { sessionId: adapter.sessionId, text: `job result ${requests.length}` };
      };
      return adapter;
    } },
  });
  t.after(() => hub.dispose());
  const a = await hub.saveProvider(input);
  const { room } = await hub.bindRoom({ projectPath: root, codexProviderId: a.id });
  const job = async prompt => {
    const result = await hub.startJob(room.id, { target: 'codex', action: 'review', prompt });
    assert.equal(result.job.status, 'done', result.job.error);
    return requests.at(-1);
  };
  const first = await job('review first change');
  await hub.updateRoom(room.id, { codexProviderId: null });
  const official = await job('review second change');
  assert.match(official.text, /job result 1/);
  await hub.updateRoom(room.id, { codexProviderId: a.id });
  const back = await job('review third change');
  assert.equal(back.resumed, first.id);
  assert.match(back.text, /job result 2/);
  assert.doesNotMatch(back.text, /review first change/);
});
