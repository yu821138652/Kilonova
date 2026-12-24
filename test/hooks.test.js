import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import { createSharedHub } from '../src/hub.js';
import {
  DEFAULT_MAX_CHARS,
  runHook,
  capMarkdown,
} from '../src/hooks/runner.js';
import {
  runInstall,
  mergeCodexToml,
  removeCodexToml,
  mergeCodexHooks,
  removeCodexHooks,
  resolveKilonovaBin,
} from '../src/installer.js';

import { PACKAGE_VERSION } from '../src/version.js';

// Avoid parent KILONOVA_INTERNAL_CHILD=1 leaking into hook tests when run inside an agent shell
delete process.env.KILONOVA_INTERNAL_CHILD;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function makeTempDir(prefix = 'kilonova-hooks-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('Kilonova Hooks Runner (src/hooks/runner.js)', () => {
  let tmpRoot;
  let dataDir;
  let boundRepo;
  let unboundRepo;
  let siblingPrefixRepo;

  beforeEach(async () => {
    tmpRoot = await makeTempDir();
    dataDir = path.join(tmpRoot, 'kilonova-data');
    boundRepo = path.join(tmpRoot, 'project-alpha');
    unboundRepo = path.join(tmpRoot, 'solo-beta');
    siblingPrefixRepo = path.join(tmpRoot, 'project-alpha-solo');
    await fs.mkdir(path.join(boundRepo, 'src', 'nested'), { recursive: true });
    await fs.mkdir(unboundRepo, { recursive: true });
    await fs.mkdir(siblingPrefixRepo, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('prioritizes dialogue over a large ledger, saves full text and acknowledges only the delivered snapshot', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, agyDesktopSessionId: 'desk' });
    const options = { hub, client: 'agy', event: 'pre-invocation', cwd: boundRepo, env: {},
      stdinText: JSON.stringify({ conversationId: 'desk' }) };
    const decisions = Array.from({ length: 15 }, () => ({ title: 'old decision', summary: 'x'.repeat(1000) }));
    await hub.store.writeLedger(room.id, { decisions, updatedAt: new Date().toISOString() });
    for (let i = 0; i < 18; i++) {
      await hub.store.appendMessage(room.id, { sender: 'codex', kind: 'chat', text: 'answer-' + i + ' ' + 'y'.repeat(1400) + ' end-' + i });
    }
    await hub.store.appendMessage(room.id, { sender: 'human', kind: 'chat', text: 'latest question' });
    await hub.store.appendMessage(room.id, { sender: 'agy', kind: 'chat', text: 'latest reply',
      attachments: [{ name: 'plan.png' }], tools: [{ name: 'inspect', status: 'done' }] });
    await hub.store.appendMessage(room.id, { sender: 'agy', kind: 'chat', text: 'Error: corrupted file' });
    await hub.getIncrementalContext(room.id, 'agy', { advanceCursor: true, includeDiff: false });
    const file = path.join(hub.store.getRoomDir(room.id), 'desktop-sync-agy.md');
    await fs.mkdir(file);
    await assert.rejects(runHook(options));
    assert.equal((await hub.store.readLedger(room.id)).desktopCursors?.agy, undefined);
    await fs.rmdir(file);
    const acknowledge = hub.acknowledgeDesktopSync.bind(hub);
    hub.acknowledgeDesktopSync = async ctx => {
      await hub.store.appendMessage(room.id, { sender: 'codex', kind: 'chat', text: 'arrived during sync' });
      await acknowledge(ctx);
    };
    const first = await runHook(options);
    hub.acknowledgeDesktopSync = acknowledge;
    const step = JSON.parse(first.stdout).injectSteps[0].systemMessage;
    assert.ok(step.systemMessage.length <= 12000 && step.systemMessage.length > 8400);
    assert.match(step.systemMessage, /Unseen Kilonova Dialogue[\s\S]*latest question[\s\S]*plan.png.*inspect/);
    assert.doesNotMatch(step.systemMessage, /corrupted file/);
    assert.ok(step.systemMessage.includes(file));
    assert.match(step.metadata.user_markdown, /20 条对话[\s\S]*latest question[\s\S]*latest reply/);
    assert.ok(step.metadata.user_markdown.includes(file));
    const full = await fs.readFile(file, 'utf8');
    assert.match(full, /answer-0 .*end-0[\s\S]*end-17/);
    const next = await runHook({ ...options, maxChars: 400 });
    assert.ok(next.markdown.length <= 400);
    assert.match(next.markdown, /arrived during sync/);
    assert.doesNotMatch(next.markdown, /old decision|latest question/);
    assert.equal((await runHook(options)).stdout, '');
    await hub.dispose();
  });

  it('follows a fork across two generations without taking a sibling room or changing runtime IDs', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, agyDesktopSessionId: 'root' });
    await hub.updateRuntimeSession(room.id, 'agy', 'relayId', 'relay');
    const { room: sibling } = await hub.bindRoom({ projectPath: boundRepo, createNew: true, agyDesktopSessionId: 'other' });
    const options = { hub, client: 'agy', event: 'session-start', cwd: boundRepo, env: {},
      stdinText: JSON.stringify({ conversationId: 'child' }),
      resolveParent: id => ({ child: 'middle', middle: 'root' })[id] };
    const result = await runHook(options);
    assert.equal(result.reason, 'matched-forked-desktop-session');
    assert.equal(result.roomId, room.id);
    assert.deepEqual((await hub.store.getRoom(room.id)).sessions.agy,
      { desktopId: 'child', workerId: null, relayId: 'relay' });
    assert.equal((await hub.store.getRoom(sibling.id)).sessions.agy.desktopId, 'other');
    const cycle = await runHook({ ...options, stdinText: '{"conversationId":"unknown"}', resolveParent: id => id });
    assert.equal(cycle.matched, false);
    await hub.dispose();
  });

  it('refreshes host cache before ignoring subsequent invocations, but never from internal workers', async () => {
    await fs.mkdir(dataDir);
    const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:12345', ANTIGRAVITY_CSRF_TOKEN: 'fixture' };
    const options = { dataDir, env, client: 'agy', event: 'pre-invocation', stdinText: '{"invocationNum":3}' };
    await runHook(options);
    await runHook({ ...options, env: { ...env, KILONOVA_INTERNAL_CHILD: '1', ANTIGRAVITY_LS_ADDRESS: 'localhost:45678' } });
    assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'agy-host.json'), 'utf8')).lsAddress, env.ANTIGRAVITY_LS_ADDRESS);
  });

  it('stays completely silent and zero-touch when dataDir has no rooms.json', async () => {
    const res = await runHook({
      client: 'agy',
      event: 'session-start',
      cwd: unboundRepo,
      dataDir,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.matched, false);
    assert.equal(res.injected, false);

    // Must not even create dataDir on disk for an unbound solo project
    await assert.rejects(() => fs.access(dataDir));
  });

  it('enforces strict multi-project isolation on unbound & prefix-similar directories', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, name: 'Alpha' });
    await hub.recordDecision(room.id, {
      title: 'Use ESM',
      summary: 'All modules use native Node ESM.',
      author: 'agy',
    });

    for (const dir of [unboundRepo, siblingPrefixRepo]) {
      for (const [client, event] of [
        ['agy', 'session-start'],
        ['agy', 'pre-invocation'],
        ['codex', 'session-start'],
        ['codex', 'user-prompt'],
      ]) {
        const res = await runHook({ client, event, cwd: dir, dataDir });
        assert.equal(res.exitCode, 0, `${client}/${event} on ${dir}`);
        assert.equal(res.stdout, '', `${client}/${event} must output empty string on unbound dir`);
        assert.equal(res.matched, false);
      }
    }
  });

  it('matches bound room from subdirectory, stdin workspacePaths, and Windows case variants', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, name: 'Alpha' });
    await hub.recordDecision(room.id, {
      title: 'Zero deps',
      summary: 'No external runtime npm dependencies.',
      author: 'agy',
    });

    // Subdirectory match via stdin workspacePaths (no explicit cwd)
    const nestedDir = path.join(boundRepo, 'src', 'nested');
    const stdinPayload = JSON.stringify({
      conversationId: 'conv-1',
      workspacePaths: [unboundRepo, nestedDir],
      hookEventName: 'SessionStart',
    });
    const res1 = await runHook({
      client: 'agy',
      event: 'session-start',
      dataDir,
      stdinText: stdinPayload,
    });
    assert.equal(res1.exitCode, 0);
    assert.equal(res1.matched, true);
    assert.equal(res1.injected, true);
    assert.equal(res1.roomId, room.id);

    // Case-variant match on Windows (codex client has its own cursor)
    const variantPath = process.platform === 'win32' ? boundRepo.toUpperCase() : boundRepo;
    const res2 = await runHook({
      client: 'codex',
      event: 'session-start',
      cwd: variantPath,
      dataDir,
    });
    assert.equal(res2.exitCode, 0);
    assert.equal(res2.matched, true);
    assert.equal(res2.injected, true);
    assert.equal(res2.roomId, room.id);
  });

  it('emits spec-compliant Antigravity & Codex JSON schemas with layered incremental context', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, name: 'Alpha' });
    await hub.recordDecision(room.id, {
      title: 'Shared Hub Architecture',
      summary: 'Store all room state under ~/.kilonova with zero workspace pollution.',
      author: 'agy',
    });
    await hub.upsertTask(room.id, {
      title: 'Implement hook runner',
      status: 'in_progress',
      owner: 'codex',
    });
    await hub.claimLease(room.id, {
      agent: 'codex',
      patterns: ['src/hooks/**'],
      reason: 'Building lifecycle hook runner',
    });
    await hub.recordHandoff(room.id, {
      from: 'codex',
      to: 'agy',
      summary: 'Hook runner skeleton ready for review.',
      changedFiles: ['src/hooks/runner.js'],
      testEvidence: 'node --test passing',
    });

    // 1. Antigravity SessionStart schema (strict protojson)
    const agyStart = await runHook({
      client: 'agy',
      event: 'session-start',
      cwd: boundRepo,
      dataDir,
    });
    assert.equal(agyStart.exitCode, 0);
    assert.ok(agyStart.stdout.length > 0);
    const agyStartJson = JSON.parse(agyStart.stdout);
    assert.deepEqual(Object.keys(agyStartJson), ['injectSteps']);
    assert.equal(agyStartJson.injectSteps.length, 1);
    const agyStep = agyStartJson.injectSteps[0].systemMessage;
    assert.equal(typeof agyStep.systemMessage, 'string');
    assert.match(agyStep.systemMessage, /Shared Hub Architecture/);
    assert.match(agyStep.systemMessage, /Implement hook runner/);
    assert.match(agyStep.systemMessage, /src\/hooks\/\*\*/);
    assert.match(agyStep.systemMessage, /Hook runner skeleton ready for review/);
    assert.equal(typeof agyStep.metadata?.user_markdown, 'string');
    assert.match(agyStep.metadata.user_markdown, /Kilonova/);
    assert.match(agyStep.metadata.user_markdown, /Alpha/);

    // 2. Immediate Antigravity PreInvocation with NO new updates -> silent (no duplicate injection)
    const agyRepeat = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ invocationNum: 0, cwd: boundRepo }),
    });
    assert.equal(agyRepeat.exitCode, 0);
    assert.equal(agyRepeat.stdout, '');
    assert.equal(agyRepeat.matched, true);
    assert.equal(agyRepeat.injected, false);

    // 3. Peer posts a new handoff -> Antigravity mid-turn invocationNum=1 is debounced
    await hub.recordHandoff(room.id, {
      from: 'codex',
      to: 'agy',
      summary: 'Added size capping and cursor tests.',
      changedFiles: ['test/hooks.test.js'],
    });

    const agyMidTurn = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ invocationNum: 1, cwd: boundRepo }),
    });
    assert.equal(agyMidTurn.exitCode, 0);
    assert.equal(agyMidTurn.stdout, '');
    assert.equal(agyMidTurn.skipped, true);

    // 4. Next turn (invocationNum=0) receives the unseen handoff with valid PreInvocation schema
    const agyPre = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ invocationNum: 0, cwd: boundRepo }),
    });
    assert.equal(agyPre.exitCode, 0);
    const agyPreJson = JSON.parse(agyPre.stdout);
    assert.deepEqual(Object.keys(agyPreJson).sort(), ['injectSteps', 'terminationBehavior']);
    assert.equal(agyPreJson.terminationBehavior, '');
    assert.match(
      agyPreJson.injectSteps[0].systemMessage.systemMessage,
      /Added size capping and cursor tests/,
    );

    // 5. Codex independent cursor: SessionStart injects, then immediate UserPromptSubmit is silent
    const codexStart = await runHook({
      client: 'codex',
      event: 'session-start',
      cwd: boundRepo,
      dataDir,
    });
    assert.equal(codexStart.exitCode, 0);
    const codexStartJson = JSON.parse(codexStart.stdout);
    assert.deepEqual(Object.keys(codexStartJson), ['hookSpecificOutput']);
    assert.equal(codexStartJson.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(codexStartJson.hookSpecificOutput.additionalContext, /Shared Hub Architecture/);

    const codexSilent = await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
    });
    assert.equal(codexSilent.exitCode, 0);
    assert.equal(codexSilent.stdout, '');
    assert.equal(codexSilent.injected, false);

    // 6. Antigravity posts a new handoff -> Codex UserPromptSubmit injects it with exact schema
    await hub.recordHandoff(room.id, {
      from: 'agy',
      to: 'codex',
      summary: 'Spec approved, proceed with installer tests.',
    });
    const codexPrompt = await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
    });
    assert.equal(codexPrompt.exitCode, 0);
    const codexPromptJson = JSON.parse(codexPrompt.stdout);
    assert.deepEqual(Object.keys(codexPromptJson), ['hookSpecificOutput']);
    assert.equal(codexPromptJson.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(
      codexPromptJson.hookSpecificOutput.additionalContext,
      /Spec approved, proceed with installer tests/,
    );
  });

  it('caps large injected markdown cleanly to <= 2400 chars with kilonova_room_sync pointer', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({ projectPath: boundRepo, name: 'LargeRoom' });

    for (let i = 0; i < 15; i += 1) {
      await hub.recordDecision(room.id, {
        title: `Architecture Decision #${i}`,
        summary: `Detailed rationale for item ${i}: ${'x'.repeat(250)}`,
        author: 'agy',
      });
      await hub.upsertTask(room.id, {
        title: `Task item #${i} with very descriptive specification ${'y'.repeat(120)}`,
        status: 'open',
        owner: 'codex',
        evidence: `Verification log ${'z'.repeat(120)}`,
      });
      await hub.recordHandoff(room.id, {
        from: 'codex',
        to: 'agy',
        summary: `Completed batch ${i} with full details: ${'w'.repeat(260)}`,
        changedFiles: [`src/mod_${i}.js`, `test/mod_${i}.test.js`],
      });
    }

    const res = await runHook({
      client: 'codex',
      event: 'session-start',
      cwd: boundRepo,
      dataDir,
    });
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout);
    const injected = parsed.hookSpecificOutput.additionalContext;
    assert.ok(
      injected.length <= DEFAULT_MAX_CHARS,
      `expected length <= ${DEFAULT_MAX_CHARS}, got ${injected.length}`,
    );
    assert.match(injected, /kilonova_room_sync\(includeFullMessages=true\)/);

    // Direct capMarkdown check with strict smaller cap
    const tight = capMarkdown('A'.repeat(5000), 300);
    assert.ok(tight.length <= 300);
    assert.match(tight, /kilonova_room_sync\(includeFullMessages=true\)/);
  });

  it('mirrors Antigravity 1-on-1 pre-invocation & stop transcript into room without duplicates or self-injection', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'AgyMirrorRoom',
      agySessionId: 'conv-agy-mirror-1',
    });

    // Advance agy cursor first via session-start so we can test zero self-injection
    await runHook({
      client: 'agy',
      event: 'session-start',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ conversationId: 'conv-agy-mirror-1', cwd: boundRepo }),
    });

    // 1. User sends a desktop prompt (pre-invocation, invocationNum: 0)
    const preRes = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-mirror-1',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '<USER_REQUEST>\n帮我看下路由守卫逻辑\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      }),
    });
    assert.equal(preRes.exitCode, 0);
    assert.equal(preRes.injected, false, 'own mirrored prompt should not self-inject');

    // 2. Antigravity finishes with transcript.jsonl containing USER_INPUT, non-empty PLANNER_RESPONSE, and trailing empty tool-only PLANNER_RESPONSE
    const transcriptFile = path.join(tmpRoot, 'agy-transcript.jsonl');
    const transcriptLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n帮我看下路由守卫逻辑\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '路由守卫在 src/router.js 第 42 行校验 token。' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: '' }),
    ];
    await fs.writeFile(transcriptFile, `${transcriptLines.join('\n')}\n`, 'utf8');

    const stopRes = await runHook({
      client: 'agy',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-mirror-1',
        cwd: boundRepo,
        transcriptPath: transcriptFile,
      }),
    });
    assert.equal(stopRes.exitCode, 0);
    assert.equal(stopRes.stdout, '', 'stop hook must return empty non-blocking stdout');
    assert.equal(stopRes.injected, false);

    // 3. Re-running stop with the same transcript must not create duplicate messages
    const stopDupRes = await runHook({
      client: 'agy',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-mirror-1',
        cwd: boundRepo,
        transcriptPath: transcriptFile,
      }),
    });
    assert.equal(stopDupRes.exitCode, 0);
    assert.equal(stopDupRes.stdout, '');

    const messages = await hub.store.getMessages(room.id);
    assert.equal(messages.length, 2, 'should contain exactly 1 human prompt and 1 agy reply');
    assert.equal(messages[0].sender, 'human');
    assert.equal(messages[0].target, 'agy');
    assert.equal(messages[0].text, '帮我看下路由守卫逻辑');
    assert.equal(messages[0].meta.mirrored, true);
    assert.equal(messages[0].meta.client, 'agy');

    assert.equal(messages[1].sender, 'agy');
    assert.equal(messages[1].target, 'human');
    assert.equal(messages[1].text, '路由守卫在 src/router.js 第 42 行校验 token。');
    assert.equal(messages[1].meta.mirrored, true);
    assert.equal(messages[1].meta.stepIndex, 2);

    // 4. Codex desktop hook does NOT inject Antigravity's 1-on-1 solo chat (peer solo chats stay out of desktop sync),
    // while Kilonova collaboration messages involving Codex DO sync cleanly.
    const codexPeerSync = await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ session_id: 'codex-sess-1', cwd: boundRepo, prompt: '接着改一下测试' }),
    });
    assert.equal(codexPeerSync.exitCode, 0);
    assert.equal(codexPeerSync.injected, false, 'peer 1-on-1 solo chat should not be injected into the other agent desktop');

    // Collaboration turn targeting auto/codex IS synced to Codex desktop
    await hub.store.appendMessage(room.id, {
      sender: 'agy',
      role: 'planner',
      target: 'codex',
      kind: 'chat',
      relayTurn: 1,
      text: '@codex 请补充路由守卫单测',
    });
    const codexCollabSync = await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ session_id: 'codex-sess-1', cwd: boundRepo, prompt: '好的马上补' }),
    });
    assert.equal(codexCollabSync.exitCode, 0);
    assert.equal(codexCollabSync.injected, true, 'collaboration messages involving Codex must sync to Codex desktop');
    const codexPayload = JSON.parse(codexCollabSync.stdout);
    assert.match(codexPayload.hookSpecificOutput.additionalContext, /请补充路由守卫单测/);
    assert.doesNotMatch(codexPayload.hookSpecificOutput.additionalContext, /路由守卫在 src\/router\.js/, 'peer solo chat must stay excluded');
    assert.doesNotMatch(codexPayload.hookSpecificOutput.additionalContext, /好的马上补/, 'Codex must not self-inject its own mirrored prompt');
  });

  it('mirrors Codex 1-on-1 user-prompt & stop and deduplicates repeated stop calls', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'CodexMirrorRoom',
      codexSessionId: 'codex-mirror-1',
    });

    const promptRes = await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-mirror-1',
        cwd: boundRepo,
        prompt: '给 store.js 补一个单元测试',
      }),
    });
    assert.equal(promptRes.exitCode, 0);

    const stopRes = await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-mirror-1',
        cwd: boundRepo,
        last_assistant_message: '已补充 store.js 测试，全部 12 项通过。',
      }),
    });
    assert.equal(stopRes.exitCode, 0);
    assert.equal(stopRes.stdout, '');

    // Duplicate stop call is ignored
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-mirror-1',
        cwd: boundRepo,
        last_assistant_message: '已补充 store.js 测试，全部 12 项通过。',
      }),
    });

    const messages = await hub.store.getMessages(room.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].sender, 'human');
    assert.equal(messages[0].target, 'codex');
    assert.equal(messages[0].text, '给 store.js 补一个单元测试');
    assert.equal(messages[1].sender, 'codex');
    assert.equal(messages[1].target, 'human');
    assert.equal(messages[1].text, '已补充 store.js 测试，全部 12 项通过。');
    assert.equal(messages[1].meta.mirrored, true);
  });

  it('skips mirroring when mirrorDesktopChat is false or KILONOVA_INTERNAL_CHILD=1', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'GuardRoom',
      mirrorDesktopChat: false,
    });

    await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ cwd: boundRepo, invocationNum: 0, lastUserInput: 'should not mirror when disabled' }),
    });
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({ cwd: boundRepo, last_assistant_message: 'should not mirror when disabled' }),
    });
    assert.equal((await hub.store.getMessages(room.id)).length, 0);

    // Enable mirroring, then verify KILONOVA_INTERNAL_CHILD=1 still prevents loop mirroring
    await hub.store.updateRoom(room.id, { mirrorDesktopChat: true });
    await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      env: { ...process.env, KILONOVA_INTERNAL_CHILD: '1' },
      stdinText: JSON.stringify({ cwd: boundRepo, prompt: 'internal child prompt' }),
    });
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      env: { ...process.env, KILONOVA_INTERNAL_CHILD: '1' },
      stdinText: JSON.stringify({ cwd: boundRepo, last_assistant_message: 'internal child reply' }),
    });
    assert.equal((await hub.store.getMessages(room.id)).length, 0);
  });

  it('matches room by agySessionId before falling back to cwd when multiple rooms share projectPath', async () => {
    const hub = createSharedHub({ dataDir });
    const { room: roomA } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'Room A',
      agySessionId: 'conv-room-a',
      createNew: true,
    });
    const { room: roomB } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'Room B',
      agySessionId: 'conv-room-b',
      createNew: true,
    });

    const res = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-room-b',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '只发给 Room B 的消息',
      }),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.roomId, roomB.id);

    const msgsA = await hub.store.getMessages(roomA.id);
    const msgsB = await hub.store.getMessages(roomB.id);
    assert.equal(msgsA.length, 0);
    assert.equal(msgsB.length, 1);
    assert.equal(msgsB[0].text, '只发给 Room B 的消息');
  });

  it('skips mirroring /btw and /side chats (both prompt and stop reply) for Antigravity and Codex, then resumes on normal turns', async () => {
    const hub = createSharedHub({ dataDir });
    const { room } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'NoSideMirrorRoom',
      agySessionId: 'conv-agy-side',
      codexSessionId: 'codex-sess-side',
    });

    // 1. Antigravity /btw prompt + stop transcript -> completely skipped
    await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-side',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '<USER_REQUEST>\n/btw 顺便问下这个正则啥意思\n</USER_REQUEST>',
      }),
    });
    const agyBtwTranscript = path.join(tmpRoot, 'agy-btw.jsonl');
    await fs.writeFile(
      agyBtwTranscript,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n/btw 顺便问下这个正则啥意思\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '这是匹配空白字符的正则。' }),
      ].join('\n') + '\n',
      'utf8',
    );
    await runHook({
      client: 'agy',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-side',
        cwd: boundRepo,
        transcriptPath: agyBtwTranscript,
      }),
    });

    // 2. Antigravity /side (with mention prefix) + metadata flag -> skipped
    await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-side',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '@[plugin:kilonova] /side 临时查个参数',
      }),
    });
    await runHook({
      client: 'agy',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-agy-side',
        cwd: boundRepo,
        isSide: true,
        transcriptPath: agyBtwTranscript,
      }),
    });

    // 3. Codex /side prompt + stop WITHOUT prompt/transcript_path -> suppressNextStop skips reply too
    await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        prompt: '/side 快速查一下端口占用命令',
      }),
    });
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        last_assistant_message: '可以用 Get-NetTCPConnection 查看端口占用。',
      }),
    });

    // 4. Codex /btw prompt + stop -> skipped
    await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        prompt: '/BTW: quick question',
      }),
    });
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        last_assistant_message: 'Quick answer.',
      }),
    });

    assert.equal((await hub.store.getMessages(room.id)).length, 0, '/btw and /side turns must not be mirrored');

    // 5. Subsequent normal Codex turn mirrors normally (suppression cleared)
    await runHook({
      client: 'codex',
      event: 'user-prompt',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        prompt: '现在开始正式修改 runner.js',
      }),
    });
    await runHook({
      client: 'codex',
      event: 'stop',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        session_id: 'codex-sess-side',
        cwd: boundRepo,
        last_assistant_message: '已完成 runner.js 修改。',
      }),
    });

    const msgs = await hub.store.getMessages(room.id);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].text, '现在开始正式修改 runner.js');
    assert.equal(msgs[1].text, '已完成 runner.js 修改。');
  });

  it('prevents cross-talk on multi-room dirs and single rooms bound to a different desktop session, while auto-claiming unbound single rooms', async () => {
    const hub = createSharedHub({ dataDir });
    const { room: singleRoom } = await hub.bindRoom({
      projectPath: boundRepo,
      name: 'Single Unbound Room',
    });

    // 1. Single room with desktopId=null -> conv-first auto-claims it
    const claimRes = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-first',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '认领单房间',
      }),
    });
    assert.equal(claimRes.matched, true);
    assert.equal(claimRes.roomId, singleRoom.id);

    // 2. Different conversation in the same single-room dir must NOT cross-talk
    const intruderRes = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-intruder',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '不应该串台进单房间',
      }),
    });
    assert.equal(intruderRes.matched, false);
    assert.equal(intruderRes.injected, false);
    assert.equal(intruderRes.reason, 'session-bound-to-different-conversation');

    // 3. Add a second room in the same projectPath -> unknown session must NOT match either room
    await hub.bindRoom({
      projectPath: boundRepo,
      name: 'Second Room',
      agySessionId: 'conv-second',
      createNew: true,
    });
    const ambigRes = await runHook({
      client: 'agy',
      event: 'pre-invocation',
      cwd: boundRepo,
      dataDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-unknown-multi',
        cwd: boundRepo,
        invocationNum: 0,
        lastUserInput: '不应该串台进多房间目录',
      }),
    });
    assert.equal(ambigRes.matched, false);
    assert.equal(ambigRes.injected, false);
    assert.equal(ambigRes.reason, 'ambiguous-multi-room-for-unbound-session');

    // 4. KILONOVA_INTERNAL_CHILD=1 exits silently without mirroring OR injecting
    const childRes = await runHook({
      client: 'agy',
      event: 'session-start',
      cwd: boundRepo,
      dataDir,
      env: { ...process.env, KILONOVA_INTERNAL_CHILD: '1' },
      stdinText: JSON.stringify({ conversationId: 'conv-first', cwd: boundRepo }),
    });
    assert.equal(childRes.matched, false);
    assert.equal(childRes.injected, false);
    assert.equal(childRes.reason, 'internal-kilonova-child');
  });
});

describe('Kilonova Plugin Bundles Spec Compliance', () => {
  it('validates Antigravity plugin bundle schema and layout', async () => {
    const agyDir = path.join(REPO_ROOT, 'plugins', 'antigravity');
    const manifest = JSON.parse(await fs.readFile(path.join(agyDir, 'plugin.json'), 'utf8'));

    const allowedFields = new Set([
      'name',
      'displayName',
      'description',
      'version',
      'author',
      'homepage',
      'repository',
      'logo',
      'suggestedPrompts',
      'disabled',
    ]);
    for (const key of Object.keys(manifest)) {
      assert.ok(allowedFields.has(key), `unexpected plugin.json field: ${key}`);
    }
    assert.equal(manifest.name, 'kilonova');
    assert.equal(manifest.version, PACKAGE_VERSION);
    assert.ok(manifest.description && manifest.description.length > 20);
    assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);

    // Logo exists and is relative SVG
    assert.match(manifest.logo, /^assets\/.*\.svg$/);
    await fs.access(path.join(agyDir, manifest.logo));

    // Native Antigravity plugin MUST place hooks.json at plugin root
    const hooks = JSON.parse(await fs.readFile(path.join(agyDir, 'hooks.json'), 'utf8'));
    assert.ok(hooks['kilonova-sync']);
    assert.ok(Array.isArray(hooks['kilonova-sync'].SessionStart));
    assert.ok(Array.isArray(hooks['kilonova-sync'].PreInvocation));
    assert.ok(Array.isArray(hooks['kilonova-sync'].Stop));
    assert.equal(hooks['kilonova-sync'].SessionStart[0].type, 'command');
    assert.match(hooks['kilonova-sync'].SessionStart[0].command, /hook agy session-start/);
    assert.match(hooks['kilonova-sync'].PreInvocation[0].command, /hook agy pre-invocation/);
    assert.match(hooks['kilonova-sync'].Stop[0].command, /hook agy stop/);

    // MCP config
    const mcp = JSON.parse(await fs.readFile(path.join(agyDir, 'mcp_config.json'), 'utf8'));
    assert.equal(mcp.mcpServers.kilonova.command, 'node');
    assert.deepEqual(mcp.mcpServers.kilonova.args, ['{{KILONOVA_BIN}}', 'mcp']);

    // Skill frontmatter + tool references (including v1.0 Swarm tools)
    const skill = await fs.readFile(path.join(agyDir, 'skills', 'kilonova', 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\r?\nname:\s*kilonova\r?\n/);
    for (const toolName of [
      'kilonova_collaborate',
      'kilonova_room_control',
      'kilonova_room_bind',
      'kilonova_room_sync',
      'kilonova_delegate',
      'kilonova_lease_files',
      'kilonova_record_handoff',
    ]) {
      assert.ok(skill.includes(toolName), `Antigravity SKILL.md should reference ${toolName}`);
    }
  });

  it('validates Codex companion pack layout and schemas', async () => {
    const codexDir = path.join(REPO_ROOT, 'plugins', 'codex');

    const tomlSnippet = await fs.readFile(path.join(codexDir, 'config.toml.snippet'), 'utf8');
    assert.match(tomlSnippet, /\[mcp_servers\.kilonova\]/);
    assert.match(tomlSnippet, /command\s*=\s*"node"/);

    const hooks = JSON.parse(await fs.readFile(path.join(codexDir, 'hooks.json'), 'utf8'));
    assert.ok(Array.isArray(hooks.hooks.SessionStart));
    assert.ok(Array.isArray(hooks.hooks.UserPromptSubmit));
    assert.ok(Array.isArray(hooks.hooks.Stop));
    assert.match(hooks.hooks.SessionStart[0].hooks[0].command, /hook codex session-start/);
    assert.match(hooks.hooks.UserPromptSubmit[0].hooks[0].command, /hook codex user-prompt/);
    assert.match(hooks.hooks.Stop[0].hooks[0].command, /hook codex stop/);

    const skill = await fs.readFile(path.join(codexDir, 'skills', 'kilonova', 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\r?\nname:\s*kilonova\r?\n/);
    for (const toolName of [
      'kilonova_collaborate',
      'kilonova_room_control',
      'kilonova_room_sync',
      'kilonova_lease_files',
      'kilonova_delegate',
      'kilonova_record_handoff',
    ]) {
      assert.ok(skill.includes(toolName), `Codex SKILL.md should reference ${toolName}`);
    }

    const agentsSnippet = await fs.readFile(path.join(codexDir, 'AGENTS.kilonova.md'), 'utf8');
    assert.ok(agentsSnippet.includes('kilonova_room_sync'));
    assert.ok(agentsSnippet.includes('kilonova_collaborate'));
    assert.ok(agentsSnippet.includes('kilonova_room_control'));
  });
});

describe('Kilonova Installer (src/installer.js)', () => {
  let tmpRoot;
  let antigravityConfigDir;
  let codexHome;

  const ORIGINAL_CODEX_TOML = [
    'model = "gpt-6.3-astra"',
    '',
    '[mcp_servers.node_repl]',
    'command = "node_repl"',
    'args = []',
    '',
    '[features]',
    'memories = true',
    '',
  ].join('\n');

  const ORIGINAL_CODEX_HOOKS = {
    hooks: {
      SessionStart: [
        {
          matcher: 'startup',
          hooks: [
            {
              type: 'command',
              command: 'echo existing-session-hook',
              timeout: 5,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: 'shell',
          hooks: [
            {
              type: 'command',
              command: 'echo guard',
            },
          ],
        },
      ],
    },
  };

  beforeEach(async () => {
    tmpRoot = await makeTempDir('kilonova-installer-test-');
    antigravityConfigDir = path.join(tmpRoot, '.gemini', 'config');
    codexHome = path.join(tmpRoot, '.codex');
    await fs.mkdir(antigravityConfigDir, { recursive: true });
    await fs.mkdir(codexHome, { recursive: true });

    await fs.writeFile(
      path.join(antigravityConfigDir, 'config.json'),
      JSON.stringify({ userSettings: { theme: 'dark' } }, null, 2),
      'utf8',
    );
    await fs.writeFile(path.join(codexHome, 'config.toml'), ORIGINAL_CODEX_TOML, 'utf8');
    await fs.writeFile(
      path.join(codexHome, 'hooks.json'),
      `${JSON.stringify(ORIGINAL_CODEX_HOOKS, null, 2)}\n`,
      'utf8',
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('dry-run reports exact target paths and diffs without modifying any host files', async () => {
    const res = await runInstall({
      target: 'all',
      dryRun: true,
      kilonovaRoot: REPO_ROOT,
      antigravityConfigDir,
      codexHome,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.dryRun, true);
    assert.equal(res.binPath, resolveKilonovaBin(REPO_ROOT));
    assert.match(res.summary, /DRY RUN/);
    assert.match(res.summary, /plugins[\\/]kilonova[\\/]plugin\.json/);
    assert.match(res.summary, /config\.toml/);
    assert.match(res.summary, /hooks\.json/);

    // Host files must remain 100% untouched
    await assert.rejects(() => fs.access(path.join(antigravityConfigDir, 'plugins', 'kilonova')));
    assert.equal(await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8'), ORIGINAL_CODEX_TOML);
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(codexHome, 'hooks.json'), 'utf8')),
      ORIGINAL_CODEX_HOOKS,
    );
  });

  it('apply installs Antigravity bundle and safely merges Codex config with .bak backups, idempotently, and uninstalls cleanly', async () => {
    const expectedBin = resolveKilonovaBin(REPO_ROOT);

    // 1. Apply install
    const applied = await runInstall({
      target: 'all',
      dryRun: false,
      kilonovaRoot: REPO_ROOT,
      antigravityConfigDir,
      codexHome,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.dryRun, false);
    assert.equal(applied.backups.length, 2);

    // Antigravity plugin bundle checks
    const agyPluginDir = path.join(antigravityConfigDir, 'plugins', 'kilonova');
    const agyMcp = JSON.parse(await fs.readFile(path.join(agyPluginDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyMcp.mcpServers.kilonova.args, [expectedBin, 'mcp']);
    const agyHooks = JSON.parse(await fs.readFile(path.join(agyPluginDir, 'hooks.json'), 'utf8'));
    assert.ok(!JSON.stringify(agyHooks).includes('{{KILONOVA_BIN}}'));
    assert.ok(agyHooks['kilonova-sync'].SessionStart[0].command.includes(expectedBin));
    await fs.access(path.join(agyPluginDir, 'skills', 'kilonova', 'SKILL.md'));
    await fs.access(path.join(agyPluginDir, 'assets', 'logo.svg'));

    // Never hand-edits Antigravity config.json
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(antigravityConfigDir, 'config.json'), 'utf8')),
      { userSettings: { theme: 'dark' } },
    );

    // Codex backups preserved originals
    assert.equal(await fs.readFile(path.join(codexHome, 'config.toml.bak'), 'utf8'), ORIGINAL_CODEX_TOML);
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(codexHome, 'hooks.json.bak'), 'utf8')),
      ORIGINAL_CODEX_HOOKS,
    );

    // Codex config.toml merged without clobbering existing sections
    const nextToml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(nextToml, /\[mcp_servers\.node_repl\]/);
    assert.match(nextToml, /\[features\]/);
    assert.match(nextToml, /\[mcp_servers\.kilonova\]/);
    assert.ok(nextToml.includes(expectedBin));

    // Codex hooks.json merged without clobbering existing hooks
    const nextHooks = JSON.parse(await fs.readFile(path.join(codexHome, 'hooks.json'), 'utf8'));
    assert.equal(nextHooks.hooks.PreToolUse.length, 1);
    assert.equal(nextHooks.hooks.SessionStart.length, 2);
    assert.equal(nextHooks.hooks.SessionStart[0].hooks[0].command, 'echo existing-session-hook');
    assert.ok(nextHooks.hooks.SessionStart[1].hooks[0].command.includes(expectedBin));
    assert.equal(nextHooks.hooks.UserPromptSubmit.length, 1);
    assert.ok(nextHooks.hooks.UserPromptSubmit[0].hooks[0].command.includes(expectedBin));

    // Codex skill installed
    await fs.access(path.join(codexHome, 'skills', 'kilonova', 'SKILL.md'));

    // 2. Idempotent re-apply
    const reapply = await runInstall({
      target: 'all',
      dryRun: false,
      kilonovaRoot: REPO_ROOT,
      antigravityConfigDir,
      codexHome,
    });
    assert.ok(reapply.actions.every((a) => a.action === 'noop'));

    // 3. Uninstall removes ONLY Kilonova entries & preserves unrelated host config
    const uninstalled = await runInstall({
      target: 'all',
      uninstall: true,
      dryRun: false,
      kilonovaRoot: REPO_ROOT,
      antigravityConfigDir,
      codexHome,
    });
    assert.equal(uninstalled.ok, true);
    await assert.rejects(() => fs.access(agyPluginDir));
    await assert.rejects(() => fs.access(path.join(codexHome, 'skills', 'kilonova')));

    const afterUninstallToml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    assert.ok(!afterUninstallToml.includes('[mcp_servers.kilonova]'));
    assert.match(afterUninstallToml, /\[mcp_servers\.node_repl\]/);
    assert.match(afterUninstallToml, /\[features\]/);

    const afterUninstallHooks = JSON.parse(await fs.readFile(path.join(codexHome, 'hooks.json'), 'utf8'));
    assert.equal(afterUninstallHooks.hooks.PreToolUse.length, 1);
    assert.equal(afterUninstallHooks.hooks.SessionStart.length, 1);
    assert.equal(afterUninstallHooks.hooks.SessionStart[0].hooks[0].command, 'echo existing-session-hook');
    assert.equal(afterUninstallHooks.hooks.UserPromptSubmit, undefined);
  });

  it('merge/remove pure helpers handle edge cases cleanly', () => {
    const merged = mergeCodexToml('', 'C:/tools/kilonova/bin/kilonova.js');
    assert.equal(merged.action, 'create');
    assert.match(merged.content, /\[mcp_servers\.kilonova\]/);

    const removed = removeCodexToml(merged.content);
    assert.equal(removed.changed, true);
    assert.equal(removed.content, '');

    const hMerged = mergeCodexHooks(null, 'C:/tools/kilonova/bin/kilonova.js');
    assert.equal(hMerged.action, 'create');
    const hRemoved = removeCodexHooks(hMerged.object);
    assert.equal(hRemoved.changed, true);
    assert.deepEqual(hRemoved.object, { hooks: {} });
  });

  it('CLI subcommands `kilonova hook` and `kilonova install all --dry-run` work end-to-end', async () => {
    const binPath = path.join(REPO_ROOT, 'bin', 'kilonova.js');
    const cliTmp = await makeTempDir('kilonova-cli-e2e-');
    try {
      const cliDataDir = path.join(cliTmp, 'data');
      const cliBound = path.join(cliTmp, 'repo-bound');
      const cliUnbound = path.join(cliTmp, 'repo-unbound');
      await fs.mkdir(cliBound, { recursive: true });
      await fs.mkdir(cliUnbound, { recursive: true });

      const hub = createSharedHub({ dataDir: cliDataDir });
      const { room } = await hub.bindRoom({ projectPath: cliBound, name: 'CliTest' });
      await hub.recordHandoff(room.id, {
        from: 'codex',
        to: 'agy',
        summary: 'CLI hook E2E verified.',
      });

      // Unbound dir -> empty stdout, exit 0
      const unboundOut = await execFileAsync(
        process.execPath,
        [binPath, 'hook', 'agy', 'session-start', '--cwd', cliUnbound, '--data-dir', cliDataDir],
        { windowsHide: true },
      );
      assert.equal(unboundOut.stdout, '');

      // Bound dir -> valid Antigravity JSON payload
      const boundOut = await execFileAsync(
        process.execPath,
        [binPath, 'hook', 'agy', 'session-start', '--cwd', cliBound, '--data-dir', cliDataDir],
        { windowsHide: true },
      );
      const parsed = JSON.parse(boundOut.stdout);
      assert.ok(Array.isArray(parsed.injectSteps));
      assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /CLI hook E2E verified/);

      // Second invocation -> empty stdout (cursor advanced)
      const repeatOut = await execFileAsync(
        process.execPath,
        [binPath, 'hook', 'agy', 'pre-invocation', '--cwd', cliBound, '--data-dir', cliDataDir],
        { windowsHide: true },
      );
      assert.equal(repeatOut.stdout, '');

      // Installer dry-run CLI
      const installOut = await execFileAsync(
        process.execPath,
        [binPath, 'install', 'all', '--dry-run'],
        { windowsHide: true },
      );
      assert.match(installOut.stdout, /DRY RUN/);
      assert.match(installOut.stdout, /plugin\.json/);
      assert.match(installOut.stdout, /config\.toml/);
    } finally {
      await fs.rm(cliTmp, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('keeps desktopCursors aligned when mirroring desktop chat and formats zero-dialogue banner cleanly', async () => {
    const tmp = await makeTempDir('kilonova-hook-mirror-cursor-');
    try {
      const dDir = path.join(tmp, 'data');
      const repo = path.join(tmp, 'repo');
      await fs.mkdir(repo, { recursive: true });
      const hub = createSharedHub({ dataDir: dDir });
      const { room } = await hub.bindRoom({
        projectPath: repo,
        name: 'MirrorCursorRoom',
        agyDesktopSessionId: 'conv-mc-1',
        autoCreateAgyDesktop: false,
      });

      // Only a decision (0 dialogue messages) -> user_markdown should not say "同步 0 条对话"
      await hub.recordDecision(room.id, { title: 'Use WAL read-only', summary: 'Never write desktop DB directly', author: 'agy' });
      const first = await runHook({
        client: 'agy',
        event: 'session-start',
        cwd: repo,
        dataDir: dDir,
        env: { ...process.env, KILONOVA_INTERNAL_CHILD: '' },
        stdinText: JSON.stringify({ conversationId: 'conv-mc-1', cwd: repo }),
      });
      assert.equal(first.injected, true);
      const firstBanner = JSON.parse(first.stdout).injectSteps[0].systemMessage.metadata.user_markdown;
      assert.doesNotMatch(firstBanner, /同步 0 条对话/);
      assert.match(firstBanner, /1 项决策/);

      // Mirror a desktop prompt; desktopCursors.agy.messageSeq should advance safely with it
      const pre = await runHook({
        client: 'agy',
        event: 'pre-invocation',
        cwd: repo,
        dataDir: dDir,
        env: { ...process.env, KILONOVA_INTERNAL_CHILD: '' },
        stdinText: JSON.stringify({ conversationId: 'conv-mc-1', cwd: repo, invocationNum: 0, lastUserInput: '只读验证通过' }),
      });
      assert.equal(pre.injected, false);
      const ledger = await hub.store.readLedger(room.id);
      assert.equal(ledger.desktopCursors.agy.messageSeq, 1);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
});
