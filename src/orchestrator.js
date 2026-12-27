import { probeProviderModels } from './cli-detect.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildProviderHistory, getProviderHistory, isQuotaOrRateLimitError, ProviderStore, redactSecrets } from './providers.js';
import { getProviderSession, MAX_MESSAGE_ATTACHMENTS, roomProviderKey, runtimeSessionId, usesProviderHistory } from './store.js';
import { EventEmitter } from 'node:events';
import {
  AGENT_DISPLAY_NAMES,
  buildSystemContext,
  buildTurnPrompt,
  buildSessionRecoveryContext,
  extractRelayPeer,
  getEffectiveRole,
  parseMentionTargets,
} from './prompts.js';
import { sendRecoverableTurn } from './adapters/base.js';
import {
  inspectWorkspaceDiff,
  syncWorkspaceChanges,
  toPublicDiff,
} from './git-sync.js';

const AGENTS = ['agy', 'codex'];

export async function readDesktopContext(id, messages, brain = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')) {
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) return '';
  const file = path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    const rows = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (size > buffer.length) rows.shift();
    const seen = new Set(messages.map(m => m.text?.trim()));
    const history = [];
    let side = false;
    for (const row of rows) {
      let step;
      try { step = JSON.parse(row); } catch { continue; }
      if (!['USER_INPUT', 'PLANNER_RESPONSE'].includes(step.type)) continue;
      const human = step.type === 'USER_INPUT';
      let text = typeof step.content === 'string' ? step.content.trim() : '';
      if (human) {
        text = (text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)?.[1] || text).trim();
        side = /^\/(btw|side)\b/i.test(text);
      }
      if (!text || side || seen.has(text)) continue;
      seen.add(text);
      history.push(JSON.stringify({ sender: human ? 'human' : 'agy', text: text.slice(0, 800) }));
    }
    return history.length ? '[Antigravity Desktop History]\n' + history.slice(-8).join('\n') : '';
  } catch {
    return '';
  } finally {
    await handle?.close();
  }
}
const IS_WINDOWS = process.platform === 'win32';

function normalizePattern(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return IS_WINDOWS ? s.toLowerCase() : s;
}

function hasGlobChars(pattern) {
  return /[*?]/.test(pattern);
}

function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // ** matches across path separators
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, IS_WINDOWS ? 'i' : '');
}

function staticDirPrefix(pattern) {
  const idx = pattern.search(/[*?]/);
  if (idx === -1) return pattern;
  const before = pattern.slice(0, idx);
  const slash = before.lastIndexOf('/');
  return slash === -1 ? '' : before.slice(0, slash);
}

function isDirPrefixOrEqual(a, b) {
  if (!a || !b) return true;
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

/**
 * Determine whether two workspace-relative file paths or glob patterns overlap.
 */
export function patternsOverlap(rawA, rawB) {
  const a = normalizePattern(rawA);
  const b = normalizePattern(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === '*' || a === '**' || a === '**/*' || b === '*' || b === '**' || b === '**/*') {
    return true;
  }

  const aGlob = hasGlobChars(a);
  const bGlob = hasGlobChars(b);

  if (!aGlob && !bGlob) {
    return isDirPrefixOrEqual(a, b);
  }
  if (aGlob && !bGlob) {
    if (globToRegExp(a).test(b)) return true;
    // Also check if b is a parent directory containing pattern a (e.g. b='src', a='src/*.js')
    const prefA = staticDirPrefix(a);
    return Boolean(prefA) && (prefA === b || prefA.startsWith(`${b}/`));
  }
  if (!aGlob && bGlob) {
    if (globToRegExp(b).test(a)) return true;
    const prefB = staticDirPrefix(b);
    return Boolean(prefB) && (prefB === a || prefB.startsWith(`${a}/`));
  }

  // Both are globs: compare static directory prefixes
  const prefA = staticDirPrefix(a);
  const prefB = staticDirPrefix(b);
  return isDirPrefixOrEqual(prefA, prefB);
}

function agentsFor(target) {
  if (target === 'all') return AGENTS;
  if (!AGENTS.includes(target)) throw new Error('Invalid agent target: ' + target);
  return [target];
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

async function defaultAdapterFactory(agent, options) {
  if (agent === 'agy') {
    const mod = await import('./adapters/agy-adapter.js');
    return new mod.AgyAdapter(options);
  }
  if (agent === 'codex') {
    const mod = await import('./adapters/codex-adapter.js');
    return new mod.CodexAdapter(options);
  }
  throw new Error(`Unknown agent: ${agent}`);
}

export class RoomSession extends EventEmitter {
  constructor({ room, store, getCliInfo, adapterFactories = null, claimCodexWriter = null }) {
    super();
    this.room = { ...room };
    this.store = store;
    this.providers = new ProviderStore(store.dataDir);
    this.getCliInfo = getCliInfo;
    this.adapterFactories = adapterFactories;
    this.claimCodexWriter = claimCodexWriter;

    this.adapters = { agy: null, codex: null };
    this._adapterStarts = { agy: null, codex: null };
    this._changingProvider = new Set();
    this._pendingApprovals = new Map();
    this._queues = { agy: [], codex: [] };
    this._activeTurns = { agy: null, codex: null };
    this._processing = { agy: false, codex: false };
    this._generations = { agy: 0, codex: 0 };
    this._latestHumanChainId = null;
    this._summaryWrites = Promise.resolve();
    this._turnCount = 0;
    this._disposed = false;

    this._lastSeenCount = { agy: null, codex: null };
    this._pendingSyncSummary = { agy: null, codex: null };
    this._idleWaiters = [];
  }

  broadcast(event, data) {
    this.emit('sse', { event, data });
  }

  getAdapterStatus(agent) {
    const adapter = this.adapters[agent];
    if (adapter && typeof adapter.getStatus === 'function') {
      return adapter.getStatus();
    }
    return {
      agent,
      ready: false,
      busy: Boolean(this._activeTurns[agent]),
      sessionId: agent === 'agy' ? this.room.agySessionId : this.room.codexSessionId,
      roleMode: getEffectiveRole(this.room.roleMode, agent),
      permissionMode: this.room.permissionMode,
      binaryPath: null,
    };
  }

  getStatus() {
    const activeAgents = AGENTS.filter(agent => this._activeTurns[agent]);
    const queueLengths = { agy: this._queues.agy.length, codex: this._queues.codex.length };
    return {
      activeAgents,
      activeAgent: activeAgents[0] || null,
      turnCount: this._turnCount,
      relayActive: AGENTS.some(agent => this._activeTurns[agent]?.relayTurn > 0
        || this._queues[agent].some(task => task.relayTurn > 0)),
      maxRelayTurns: this.room.maxRelayTurns,
      queueLengths,
      queueLength: queueLengths.agy + queueLengths.codex,
      agyStatus: this.getAdapterStatus('agy'),
      codexStatus: this.getAdapterStatus('codex'),
    };
  }

  getActiveMessages() {
    return AGENTS.map(agent => this._activeTurns[agent]?.message).filter(Boolean)
      .map(message => ({ ...message, status: 'streaming', tools: structuredClone(message.tools) }));
  }

  getActiveMessage() {
    return this.getActiveMessages()[0] || null;
  }

  getPendingApprovals() {
    return Array.from(this._pendingApprovals.values());
  }

  async getLiveSnapshot({ limit = 40, separateActive = false } = {}) {
    const page = limit > 0
      ? await this.store.getMessagesPage(this.room.id, { limit })
      : { messages: await this.store.getMessages(this.room.id), hasMore: false, nextCursor: 0 };
    const activeMessages = this.getActiveMessages();
    // Legacy consumers expect active turns appended after the complete persisted window.
    if (!separateActive) {
      for (const message of activeMessages) {
        if (!page.messages.some(m => m.id === message.id)) page.messages.push(message);
      }
    }
    return {
      room: { ...this.room },
      status: this.getStatus(),
      activeMessages,
      activeMessage: activeMessages[0] || null,
      pendingApprovals: this.getPendingApprovals(),
      recentMessages: page.messages,
      hasMoreMessages: page.hasMore,
      historyCursor: page.nextCursor,
    };
  }

  async getSnapshot({ limit = 0 } = {}) {
    const { recentMessages: messages, historyCursor, hasMoreMessages, ...snapshot } =
      await this.getLiveSnapshot({ limit, separateActive: limit > 0 });
    return limit > 0 ? { ...snapshot, messages, historyCursor, hasMoreMessages } : { ...snapshot, messages };
  }

  async ensureBaselineSnapshot() {
    const existing = await this.store.readSyncSnapshot(this.room.id);
    if (existing) return existing;
    try {
      const report = await inspectWorkspaceDiff(this.room.projectPath, null);
      // For git repos with pre-existing dirty files, record HEAD & empty dirty map so
      // clicking Sync immediately surfaces pre-existing solo edits as changed.
      const baseline = report._snapshot.isGit
        ? {
            ...report._snapshot,
            fileFingerprints: {},
          }
        : report._snapshot;
      await this.store.writeSyncSnapshot(this.room.id, baseline);
      return baseline;
    } catch {
      return null;
    }
  }

  async _ensureAdapter(agent, fresh = false, readOnly = false) {
    const stored = await this.store.getRoom(this.room.id);
    if (stored) this.room = stored;
    const providerKey = roomProviderKey(this.room, agent);
    const provider = await this.providers.resolve(agent, this.room[`${agent}ProviderId`]);
    const version = provider.updatedAt;
    const desiredRole = readOnly ? 'planner' : getEffectiveRole(this.room.roleMode, agent);
    const desiredSessionId = fresh ? null : runtimeSessionId(this.room, agent, 'relayId');
    if (this.adapters[agent] && (
      (this.adapters[agent].providerKey && (this.adapters[agent].providerKey !== providerKey || this.adapters[agent].providerVersion !== version))
      || (agent === 'codex' && providerKey === 'codex-cli-default' && desiredSessionId && this.adapters[agent].sessionId && this.adapters[agent].sessionId !== desiredSessionId)
    )) {
      await this.adapters[agent].dispose();
      this.adapters[agent] = null;
    }
    if (this.adapters[agent]) {
      const adapter = this.adapters[agent];
      const desiredPerm = this.room.permissionMode;
      const desiredModel = this.room[`${agent}Model`] || provider.defaultModel || null;
      const desiredEffort = agent === 'agy' ? this.room.agyEffort : this.room.codexEffort;
      const status = typeof adapter.getStatus === 'function' ? adapter.getStatus() : adapter;
      if (
        typeof adapter.updateConfig === 'function' &&
        status &&
        (status.roleMode !== desiredRole || status.permissionMode !== desiredPerm || status.model !== (desiredModel ?? null) || status.reasoningEffort !== (desiredEffort ?? null))
      ) {
        await adapter.updateConfig({
          roleMode: desiredRole,
          permissionMode: desiredPerm,
          model: desiredModel ?? null,
          reasoningEffort: desiredEffort ?? null,
        });
      }
      return adapter;
    }

    if (this._adapterStarts[agent]) {
      return this._adapterStarts[agent];
    }

    const startPromise = (async () => {
      const cliInfo = this.getCliInfo ? await this.getCliInfo() : null;
      const binaryPath = cliInfo?.[agent]?.path || null;
      const runtime = await this.providers.runtime(agent, this.room[`${agent}ProviderId`]);
      const catalog = provider.mode === 'api' ? await probeProviderModels(provider) : null;
      const selectedModel = this.room[`${agent}Model`] || provider.defaultModel || null;
      if (selectedModel && catalog?.source === 'remote' && !catalog.models.some(m => m.id === selectedModel)) throw new Error('所选模型不在此 API 来源的模型列表中');
      const options = {
        ...runtime,
        apiProvider: provider.mode === 'api',
        providerModels: catalog?.models || [],
        cwd: this.room.projectPath,
        binaryPath,
        sessionId: desiredSessionId,
        roleMode: desiredRole,
        permissionMode: this.room.permissionMode,
        model: selectedModel,
        reasoningEffort: agent === 'agy' ? this.room.agyEffort : this.room.codexEffort,
        roomName: this.room.name,
      };

      const factory = this.adapterFactories?.[agent];
      const adapter = factory
        ? await factory(options)
        : await defaultAdapterFactory(agent, options);
      adapter.providerKey = providerKey;
      adapter.providerVersion = version;
      if (!fresh && agent === 'agy' && provider.mode === 'cli' && !options.sessionId) {
        adapter.bootstrapDesktopId = this.room.sessions?.agy?.desktopId;
      }

      const secrets = [provider.apiKey, process.env[provider.apiKeyEnv]].filter(Boolean);
      if (secrets.length) {
        const emit = adapter.emit.bind(adapter);
        adapter.emit = (name, ...args) => emit(name, ...args.map(v => redactSecrets(v, secrets)));
        for (const method of ['start', 'sendTurn', 'updateConfig', 'resetSession']) {
          if (!adapter[method]) continue;
          const original = adapter[method].bind(adapter);
          adapter[method] = async (...args) => { try { return redactSecrets(await original(...args), secrets); } catch (e) { throw new Error(redactSecrets(e.message, secrets)); } };
        }
      }
      this._attachAdapterListeners(agent, adapter);
      let startRes;
      try {
        startRes = await adapter.start();
      } catch (err) {
        await adapter.dispose?.().catch(() => {});
        throw err;
      }
      this.adapters[agent] = adapter;

      if (startRes?.sessionId) {
        await this._recordSessionId(agent, startRes.sessionId, providerKey, undefined, adapter.replacedThreadId);
      }
      this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
      return adapter;
    })();

    this._adapterStarts[agent] = startPromise;
    try {
      return await startPromise;
    } finally {
      this._adapterStarts[agent] = null;
    }
  }

  _attachAdapterListeners(agent, adapter) {
    adapter.on('session_info', async (payload = {}) => {
      if (payload.sessionId) {
        await this._recordSessionId(agent, payload.sessionId, adapter.providerKey);
      }
    });

    adapter.on('text_delta', (payload = {}) => {
      const active = this._activeTurns[agent];
      if (!active || active.agent !== agent) return;
      if (payload.turnId && payload.turnId !== active.turnId) return;
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      active.message.text += delta;
      this.broadcast('message_delta', {
        messageId: active.message.id,
        turnId: active.turnId,
        sender: agent,
        delta,
      });
    });

    adapter.on('thought_delta', (payload = {}) => {
      const active = this._activeTurns[agent];
      if (!active || active.agent !== agent) return;
      if (payload.turnId && payload.turnId !== active.turnId) return;
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      active.message.thought += delta;
      this.broadcast('thought_delta', {
        messageId: active.message.id,
        turnId: active.turnId,
        sender: agent,
        delta,
      });
    });

    adapter.on('tool_event', (payload = {}) => {
      const active = this._activeTurns[agent];
      if (!active || active.agent !== agent) return;
      if (payload.turnId && payload.turnId !== active.turnId) return;

      const toolId = payload.toolId || makeId('tool');
      const entry = {
        toolId,
        name: payload.name || 'tool',
        status: payload.status || 'running',
        summary: payload.summary || payload.name || '',
        detail: payload.detail ?? null,
      };
      const idx = active.message.tools.findIndex((t) => t.toolId === toolId);
      if (idx >= 0) {
        active.message.tools[idx] = { ...active.message.tools[idx], ...entry };
      } else {
        active.message.tools.push(entry);
      }

      this.broadcast('tool_event', {
        messageId: active.message.id,
        turnId: active.turnId,
        sender: agent,
        ...entry,
      });
    });

    adapter.on('approval_request', (payload = {}) => {
      const approvalId = payload.approvalId || makeId('appr');
      const record = {
        approvalId,
        turnId: payload.turnId || this._activeTurns[agent]?.turnId || null,
        agent,
        kind: payload.kind || 'other',
        title: payload.title || '需要权限确认',
        command: payload.command || null,
        paths: Array.isArray(payload.paths) ? payload.paths : [],
        detail: payload.detail ?? null,
        createdAt: new Date().toISOString(),
      };
      this._pendingApprovals.set(approvalId, record);
      this.broadcast('approval_request', record);
    });

    adapter.on('error', (payload = {}) => {
      const notice = {
        turnId: payload.turnId || this._activeTurns[agent]?.turnId || null,
        agent,
        message: payload.message || 'Unknown adapter error',
        fatal: Boolean(payload.fatal),
        createdAt: new Date().toISOString(),
      };
      this.broadcast('error_notice', notice);
    });
  }

  async _recordSessionId(agent, sessionId, providerKey, checkpoint, replacedThreadId) {
    if (!sessionId || typeof sessionId !== 'string') return;
    const updated = await this.store.updateRuntimeSession(this.room.id, agent, 'relayId', sessionId, {
      providerKey,
      checkpoint,
      replacedThreadId,
    });
    if (updated) {
      this.room = updated;
      this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    }
  }

  async _withProviderReset(agents, update) {
    for (const agent of agents) this._changingProvider.add(agent);
    try {
      for (const agent of agents) {
        if (this._adapterStarts[agent]) await this._adapterStarts[agent].catch(() => {});
        await this.interrupt({ target: agent, keepQueue: true });
        if (this.adapters[agent]) await this.adapters[agent].dispose();
        this.adapters[agent] = null;
      }
      return await update();
    } finally {
      for (const agent of agents) this._changingProvider.delete(agent);
      this._kickAll();
    }
  }
  async resetProviderAdapter(agent) {
    return this._withProviderReset([agent], async () => {});
  }

  async updateRoomConfig(patch) {
    const switching = [];
    for (const agent of ['agy', 'codex']) {
      if (patch[`${agent}ProviderId`] !== undefined) {
        await this.providers.resolve(agent, patch[`${agent}ProviderId`]);
        if (roomProviderKey(this.room, agent) !== roomProviderKey({ ...this.room, ...patch }, agent)) switching.push(agent);
      }
      const fbField = `${agent}FallbackProviderId`;
      if (patch[fbField]) {
        await this.providers.resolve(agent, patch[fbField]);
      }
    }
    return this._withProviderReset(switching, () => this._applyRoomConfig(patch));
  }

  async _applyRoomConfig(patch) {
    const prevAgySid = this.room.agySessionId;
    const prevCodexSid = this.room.codexSessionId;

    const updated = await this.store.updateRoom(this.room.id, patch);
    if (!updated) return null;
    this.room = updated;

    // If user explicitly replaced a sessionId, dispose that adapter so next turn resumes the new one.
    if (patch.agySessionId !== undefined && updated.agySessionId !== prevAgySid && this.adapters.agy) {
      await this.adapters.agy.dispose().catch(() => {});
      this.adapters.agy = null;
    }
    if (patch.codexSessionId !== undefined && updated.codexSessionId !== prevCodexSid && this.adapters.codex) {
      await this.adapters.codex.dispose().catch(() => {});
      this.adapters.codex = null;
    }

    // Apply live role/permission/model updates to active adapters.
    for (const agent of ['agy', 'codex']) {
      const adapter = this.adapters[agent];
      if (!adapter || typeof adapter.updateConfig !== 'function') continue;
      const provider = await this.providers.resolve(agent, this.room[`${agent}ProviderId`]);
      try {
        await adapter.updateConfig({
          roleMode: this._activeTurns[agent]?.readOnly ? 'planner' : getEffectiveRole(this.room.roleMode, agent),
          permissionMode: this.room.permissionMode,
          model: (agent === 'agy' ? this.room.agyModel : this.room.codexModel) || provider.defaultModel || null,
          reasoningEffort: (agent === 'agy' ? this.room.agyEffort : this.room.codexEffort) ?? null,
          roomName: this.room.name,
        });
      } catch (err) {
        this.broadcast('error_notice', {
          turnId: null,
          agent,
          message: `更新配置失败: ${err.message}`,
          fatal: false,
          createdAt: new Date().toISOString(),
        });
      }
    }

    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    return { ...this.room };
  }

  async sendHumanMessage(options) {
    return this.postHumanMessage(options);
  }

  async postHumanMessage({ text, target, mode = 'queue', interruptTarget = null, autonomousMission = false, images = [] }) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!Array.isArray(images) || images.length > MAX_MESSAGE_ATTACHMENTS) throw new Error('At most 6 images are allowed per message');
    const savedAttachments = [];
    try {
      for (const image of images) savedAttachments.push(await this.store.saveAttachment(this.room.id, image));
    } catch (err) {
      const fs = await import('node:fs/promises');
      await Promise.all(savedAttachments.map((att) => fs.unlink(att.path)));
      throw err;
    }
    if (!trimmed && !savedAttachments.length) {
      throw new Error('Message text or images is required');
    }

    const isAutoTarget = target === 'auto';
    const isAutonomous = Boolean(autonomousMission || isAutoTarget);
    let resolvedTarget = target;
    if (isAutoTarget) {
      // Antigravity leads planning -> @codex -> review loop in both split & dual-write modes
      resolvedTarget = 'agy';
    } else if (!['agy', 'codex', 'all'].includes(resolvedTarget)) {
      const mentions = parseMentionTargets(trimmed);
      if (mentions.includes('all') || (mentions.includes('agy') && mentions.includes('codex'))) {
        resolvedTarget = 'all';
      } else if (mentions.includes('codex')) {
        resolvedTarget = 'codex';
      } else {
        resolvedTarget = 'agy';
      }
    }

    const resolvedMode = mode === 'interrupt' ? 'interrupt' : 'queue';
    if (resolvedMode === 'interrupt') {
      const busyTarget = !isAutoTarget && resolvedTarget !== 'all'
        && (this._activeTurns[resolvedTarget] || this._queues[resolvedTarget].length);
      await this.interrupt({ target: interruptTarget ?? (busyTarget ? resolvedTarget : 'all') });
    }

    const humanTarget = isAutoTarget ? 'auto' : resolvedTarget;
    const noDiscussion = /(?<!没有|并未|并非|未)禁止(?:交流|沟通)|不要(?:沟通|交流)|各自独立汇报|\b(?:no discussion|do not discuss)\b/i.test(trimmed);
    const humanMessage = await this.store.appendMessage(this.room.id, {
      id: makeId('msg'),
      sender: 'human',
      role: 'human',
      target: humanTarget,
      kind: 'chat',
      text: trimmed,
      attachments: savedAttachments,
      thought: '',
      tools: [],
      aborted: false,
      relayTurn: null,
      meta: {
        mode: resolvedMode,
        targetMode: humanTarget,
        noDiscussion,
        autonomousMission: isAutonomous,
      },
    });

    this.broadcast('message_start', {
      messageId: humanMessage.id,
      turnId: null,
      sender: 'human',
      role: 'human',
      message: humanMessage,
    });
    this.broadcast('message_complete', {
      messageId: humanMessage.id,
      turnId: null,
      sender: 'human',
      text: humanMessage.text,
      aborted: false,
      sessionId: null,
      message: humanMessage,
    });

    const chainId = makeId('chain');
    this._latestHumanChainId = chainId;
    const targets = resolvedTarget === 'all' ? ['agy', 'codex'] : [resolvedTarget];
    // Only the two sibling tasks retain this barrier. Superseded chains cannot relay.
    const barrier = humanTarget === 'all' && !noDiscussion
      ? { replies: {}, generations: { ...this._generations } } : null;
    for (const agent of targets) {
      this._queues[agent].push({
        agent,
        humanTarget, noDiscussion, barrier,
        triggerSender: 'human',
        triggerText: trimmed,
        triggerAttachments: savedAttachments,
        triggerMessageId: humanMessage.id,
        relayTurn: 0,
        isHumanTriggered: true,
        autonomousMission: isAutonomous,
        relayChainId: chainId,
      });
    }

    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    this._kickAll();
    await this._updateRollingSummary(humanMessage);
    return humanMessage;
  }

  async interrupt(opts = {}) {
    const target = typeof opts === 'string' ? opts : opts.target ?? 'all';
    const agents = agentsFor(target);
    for (const agent of agents) {
      this._generations[agent]++;
      if (!opts.keepQueue) this._queues[agent].length = 0;
      if (this._activeTurns[agent]) this._activeTurns[agent].aborted = true;
    }
    this._notifyIdleWaiters();
    await Promise.all(agents.map(async agent => {
      const adapter = this.adapters[agent];
      const active = this._activeTurns[agent];
      for (const [approvalId, appr] of this._pendingApprovals) {
        if (appr.agent !== agent) continue;
        this._pendingApprovals.delete(approvalId);
        await adapter?.respondApproval?.(approvalId, 'deny').catch(() => {});
        this.broadcast('approval_resolved', {
          approvalId, agent, decision: 'deny', resolvedAt: new Date().toISOString(),
        });
      }
      if (active && this._activeTurns[agent] === active) await adapter?.interrupt?.().catch(() => {});
    }));
    await this.waitUntilIdle(target, { ignoreQueued: Boolean(opts.keepQueue) });
    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    return true;
  }

  async respondApproval(approvalId, decision) {
    if (decision !== 'allow' && decision !== 'deny') {
      throw new Error(`Invalid decision: ${decision}`);
    }
    const pending = this._pendingApprovals.get(approvalId);
    if (!pending) {
      return null;
    }

    const adapter = this.adapters[pending.agent];
    if (!adapter || typeof adapter.respondApproval !== 'function') {
      throw new Error(`Adapter ${pending.agent} is not available`);
    }

    this._pendingApprovals.delete(approvalId);
    await adapter.respondApproval(approvalId, decision);

    const payload = {
      approvalId,
      agent: pending.agent,
      decision,
      resolvedAt: new Date().toISOString(),
    };
    this.broadcast('approval_resolved', payload);
    return payload;
  }

  async getDiff() {
    const prevSnapshot = await this.store.readSyncSnapshot(this.room.id);
    const report = await inspectWorkspaceDiff(this.room.projectPath, prevSnapshot);
    return toPublicDiff(report);
  }

  async syncWorkspace() {
    const prevSnapshot = await this.store.readSyncSnapshot(this.room.id);
    const result = await syncWorkspaceChanges(this.room.projectPath, prevSnapshot);
    await this.store.writeSyncSnapshot(this.room.id, result.snapshot);

    const now = new Date().toISOString();
    const updatedRoom = await this.store.updateRoom(this.room.id, { lastSyncAt: now });
    if (updatedRoom) {
      this.room = updatedRoom;
    }

    this.broadcast('diff_updated', result.diff);

    if (result.changed) {
      this._pendingSyncSummary.agy = result.summary;
      this._pendingSyncSummary.codex = result.summary;

      const syncMessage = await this.store.appendMessage(this.room.id, {
        id: makeId('msg'),
        sender: 'system',
        role: 'system',
        target: 'all',
        kind: 'sync',
        text: `🔄 外部工作区变更已同步：\n${result.summary}`,
        meta: {
          isGit: result.diff.isGit,
          branch: result.diff.branch,
          fileCount: result.diff.files.length,
        },
      });

      this.broadcast('message_start', {
        messageId: syncMessage.id,
        turnId: null,
        sender: 'system',
        role: 'system',
        message: syncMessage,
      });
      this.broadcast('message_complete', {
        messageId: syncMessage.id,
        turnId: null,
        sender: 'system',
        text: syncMessage.text,
        aborted: false,
        sessionId: null,
        message: syncMessage,
      });

      await this._updateRollingSummary(syncMessage);
    }

    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });

    return {
      ok: true,
      changed: result.changed,
      summary: result.summary,
      diff: result.diff,
    };
  }

  _isIdle(target, ignoreQueued = false) {
    return agentsFor(target).every(agent => !this._processing[agent]
      && !this._activeTurns[agent] && (ignoreQueued || !this._queues[agent].length));
  }

  waitUntilIdle(target = 'all', { ignoreQueued = false } = {}) {
    if (this._isIdle(target, ignoreQueued)) return Promise.resolve();
    return new Promise(resolve => this._idleWaiters.push({ target, ignoreQueued, resolve }));
  }

  _notifyIdleWaiters() {
    this._idleWaiters = this._idleWaiters.filter(({ target, ignoreQueued, resolve }) => {
      if (!this._isIdle(target, ignoreQueued)) return true;
      resolve();
      return false;
    });
  }

  _kickAll() {
    for (const agent of AGENTS) this._kickAgent(agent);
  }

  _kickAgent(agent) {
    if (this._disposed || this._changingProvider.has(agent) || this._processing[agent] || !this._queues[agent].length) return;
    this._processing[agent] = true;
    let blockedBy = null;
    this._runAgentLoop(agent).then(turn => { blockedBy = turn; }).catch(err => {
      this.broadcast('error_notice', {
        turnId: null, agent, message: err.message, fatal: false, createdAt: new Date().toISOString(),
      });
    }).finally(() => {
      this._processing[agent] = false;
      this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
      this._notifyIdleWaiters();
      // A blocked queue is woken by the peer's completion, never by polling.
      const peer = agent === 'agy' ? 'codex' : 'agy';
      if (!blockedBy || blockedBy !== this._activeTurns[peer]) this._kickAgent(agent);
    });
  }

  async _hasDualWriteLeaseConflict(agent) {
    const leases = await this.store.readLeases(this.room.id);
    const now = Date.now();
    const active = (leases?.leases || []).filter(l => Date.parse(l.expiresAt) > now);
    const paths = owner => active.filter(l => l.agent === owner).flatMap(l => l.patterns || []);
    const other = paths(agent === 'agy' ? 'codex' : 'agy');
    return paths(agent).some(a => other.some(b => patternsOverlap(a, b)));
  }

  async _runAgentLoop(agent) {
    const queue = this._queues[agent];
    const peer = agent === 'agy' ? 'codex' : 'agy';
    while (queue.length && !this._disposed && !this._changingProvider.has(agent)) {
      // Reserve the first turn synchronously before the other channel can enter.
      const otherTurn = this._activeTurns[peer];
      if (this.room.roleMode === 'dual-write' && otherTurn) {
        const conflict = await this._hasDualWriteLeaseConflict(agent);
        if (this._disposed || this._changingProvider.has(agent) || !queue.length) return;
        if (this._activeTurns[peer] !== otherTurn) continue;
        if (conflict) return otherTurn;
      }
      const task = queue.shift();
      if (!task.isHumanTriggered && task.relayChainId !== this._latestHumanChainId) continue;
      try {
        await this._executeTask(task, this._generations[agent]);
      } finally {
        this._activeTurns[agent] = null;
        this._kickAll();
      }
    }
  }

  async _executeTask(task, runGeneration) {
    const {
      agent,
      triggerSender,
      triggerText,
      triggerMessageId,
      relayTurn,
      relayChainId,
      autonomousMission = false,
    } = task;
    const readOnly = task.humanTarget === 'all' && relayTurn <= 1;
    const effectiveRole = readOnly ? 'planner' : getEffectiveRole(this.room.roleMode, agent);
    let turnId = makeId('turn');
    const messageId = makeId('msg');
    const createdAt = new Date().toISOString();

    this._turnCount += 1;


    const liveMessage = {
      id: messageId,
      roomId: this.room.id,
      turnId,
      sender: agent,
      role: effectiveRole,
      target: null,
      kind: 'chat',
      text: '',
      thought: '',
      tools: [],
      aborted: false,
      relayTurn: relayTurn > 0 ? relayTurn : null,
      meta: null,
      createdAt,
      completedAt: null,
    };

    this._activeTurns[agent] = {
      turnId,
      agent,
      readOnly,
      message: liveMessage,
      aborted: false,
      relayTurn,
      relayChainId,
    };

    this.broadcast('message_start', {
      messageId,
      turnId,
      sender: agent,
      role: effectiveRole,
      message: { ...liveMessage },
    });
    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });

    let result = { text: '', sessionId: null, aborted: false };
    let failedError = null;
    let continuity = null;
    let releaseCodexWriter = null;

    try {
      const latestRoom = await this.store.getRoom(this.room.id);
      if (latestRoom) this.room = latestRoom;
      if (agent === 'codex' && roomProviderKey(this.room, 'codex') === 'codex-cli-default' && typeof this.claimCodexWriter === 'function') {
        releaseCodexWriter = await this.claimCodexWriter(this.room.id, 'relay');
      }
      let adapter = await this._ensureAdapter(agent, false, readOnly);

      // Compute unseen room messages since this agent's last turn
      const allMessages = await this.store.getMessages(this.room.id);
      const saved = getProviderSession(this.room, agent, 'relayId');
      const carryHistory = usesProviderHistory(this.room, agent);
      const checkpoint = saved?.id === adapter.sessionId ? saved?.checkpoint : null;
      if (this._lastSeenCount[agent] === null) {
        // First turn in this server process: avoid replaying stale history that native session already has
        const triggerIndex = allMessages.findIndex((m) => m.id === triggerMessageId);
        const humanIndex = allMessages.findLastIndex((m, i) => i <= triggerIndex && m.sender === 'human');
        this._lastSeenCount[agent] = Math.max(0, humanIndex >= 0 ? humanIndex : allMessages.length - 1);
      }
      // A delayed first turn must not receive the faster sibling's independent answer.
      const triggerPos = allMessages.findIndex(m => m.id === triggerMessageId);
      const history = task.humanTarget === 'all' && !relayTurn && triggerPos >= 0
        ? allMessages.slice(0, triggerPos + 1) : allMessages;
      const unseenSlice = carryHistory ? getProviderHistory(history, checkpoint, triggerMessageId) : history
        .slice(this._lastSeenCount[agent])
        .filter((m) => m.id !== triggerMessageId && m.sender !== agent && (m.kind === 'chat' || m.kind === 'sync'));

      // Peer replies arriving during this turn must remain unseen for the next prompt.
      this._lastSeenCount[agent] = history.length;
      const syncSummary = this._pendingSyncSummary[agent];
      const uniqueAttachments = new Map();
      for (const att of [...unseenSlice.flatMap((m) => m.attachments || []), ...(task.triggerAttachments || [])]) uniqueAttachments.set(att.id, att);
      let turnAttachments = [...uniqueAttachments.values()].slice(-MAX_MESSAGE_ATTACHMENTS);
      const systemContext = buildSystemContext({
        room: this.room,
        agent,
        effectiveRole,
        humanTarget: task.humanTarget, noDiscussion: task.noDiscussion,
        syncSummary,
        relayTurn,
        autonomousMission,
      });

      const prompt = {
        agent,
        humanTarget: task.humanTarget, noDiscussion: task.noDiscussion,
        triggerSender,
        triggerText,
        triggerAttachments: task.triggerAttachments || [],
        language: this.room.language,
        unseenMessages: unseenSlice,
        syncSummary,
        relayTurn,
        maxRelayTurns: this.room.maxRelayTurns,
        autonomousMission,
      };

      this._pendingSyncSummary[agent] = null;

      const stopped = () => this._activeTurns[agent]?.aborted || runGeneration !== this._generations[agent];
      const send = (text) => sendRecoverableTurn(adapter, {
        turnId, text, systemContext, attachments: turnAttachments,
      }, () => liveMessage.text);
      const ledger = carryHistory ? await this.store.readLedger(this.room.id) : null;
      const initialPrompt = carryHistory
        ? { ...prompt, unseenMessages: [], recoveryContext: buildProviderHistory(unseenSlice, ledger, this.room.language) }
        : prompt;
      if (adapter.bootstrapDesktopId) {
        const desktop = await readDesktopContext(adapter.bootstrapDesktopId, allMessages);
        initialPrompt.recoveryContext = [desktop, initialPrompt.recoveryContext].filter(Boolean).join('\n\n');
        adapter.bootstrapDesktopId = null;
      }
      let activeCarryHistory = carryHistory;
      let primaryFailure = null;
      try {
        result = stopped() ? { aborted: true } : await send(buildTurnPrompt(initialPrompt));
      } catch (sendErr) {
        primaryFailure = sendErr;
      }

      const quotaReason = primaryFailure?.message || result?.error || result?.poisonedReason || '';
      const currentProviderKey = roomProviderKey(this.room, agent);
      const fallbackId = this.room[`${agent}FallbackProviderId`];
      if (
        !stopped()
        && !result?.aborted
        && quotaReason
        && isQuotaOrRateLimitError(quotaReason)
        && fallbackId
        && fallbackId !== currentProviderKey
      ) {
        const fbProvider = await this.providers.resolve(agent, fallbackId).catch(() => null);
        if (fbProvider) {
          if (agent === 'codex' && releaseCodexWriter && fbProvider.mode !== 'cli') {
            await releaseCodexWriter();
            releaseCodexWriter = null;
          } else if (agent === 'codex' && !releaseCodexWriter && fbProvider.mode === 'cli' && typeof this.claimCodexWriter === 'function') {
            releaseCodexWriter = await this.claimCodexWriter(this.room.id, 'relay');
          }
          await adapter?.dispose?.().catch(() => {});
          this.adapters[agent] = null;
          const nextModel = fbProvider.defaultModel || null;
          const updatedRoom = await this.store.updateRoom(this.room.id, {
            [`${agent}ProviderId`]: fbProvider.id,
            [`${agent}Model`]: nextModel,
          });
          if (updatedRoom) this.room = updatedRoom;
          activeCarryHistory = usesProviderHistory(this.room, agent);

          const reasonShort = String(quotaReason).replace(/\s+/g, ' ').trim().slice(0, 140);
          const failoverMsg = await this.store.appendMessage(this.room.id, {
            id: makeId('msg'),
            sender: 'system',
            role: 'system',
            target: agent,
            kind: 'system',
            text: `⚡ ${AGENT_DISPLAY_NAMES[agent]} 当前来源触发额度或限流（${reasonShort}），已自动切换至备用来源「${fbProvider.name}」并无缝续跑当前回合。`,
            meta: {
              reason: 'quota_auto_failover',
              agent,
              fromProviderId: currentProviderKey,
              toProviderId: fbProvider.id,
              toProviderName: fbProvider.name,
            },
          });
          this.broadcast('message_start', {
            messageId: failoverMsg.id,
            turnId: null,
            sender: 'system',
            role: 'system',
            message: failoverMsg,
          });
          this.broadcast('message_complete', {
            messageId: failoverMsg.id,
            turnId: null,
            sender: 'system',
            text: failoverMsg.text,
            aborted: false,
            sessionId: null,
            message: failoverMsg,
          });
          this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });

          adapter = await this._ensureAdapter(agent, true, readOnly);
          primaryFailure = null;
          result = {};
          turnId = makeId('turn');
          if (this._activeTurns[agent]) this._activeTurns[agent].turnId = turnId;
          Object.assign(liveMessage, {
            turnId, text: '', thought: '', tools: [],
            meta: { ...(liveMessage.meta || {}), autoFailoverFrom: currentProviderKey, autoFailoverTo: fbProvider.id },
          });
          this.broadcast('message_start', {
            messageId, turnId, sender: agent, role: effectiveRole, message: { ...liveMessage },
          });
          const replay = getProviderHistory(history, null, triggerMessageId);
          const images = [...replay.flatMap(m => m.attachments || []), ...(task.triggerAttachments || [])];
          turnAttachments = [...new Map(images.map(att => [att.id, att])).values()].slice(-MAX_MESSAGE_ATTACHMENTS);
          const fbLedger = await this.store.readLedger(this.room.id);
          const recoveryContext = buildProviderHistory(replay, fbLedger, this.room.language);
          if (!stopped()) {
            result = await send(buildTurnPrompt({ ...prompt, unseenMessages: [], recoveryContext }));
          }
        }
      }
      if (primaryFailure) throw primaryFailure;

      if (result.poisonedReason && !result.aborted && !stopped()) {
        if (activeCarryHistory && !checkpoint) {
          throw new Error(`当前来源无法载入房间上下文：${result.poisonedReason}`);
        }
        const previousSessionId = adapter.sessionId || null;
        const recoveryReason = result.poisonedReason.slice(0, 200);
        if (adapter.resetSession) {
          const next = await adapter.resetSession();
          await this._recordSessionId(agent, next?.sessionId || adapter.sessionId, adapter.providerKey);
        } else {
          this.room = await this.store.updateRuntimeSession(this.room.id, agent, 'relayId', null);
          await adapter.dispose?.();
          this.adapters[agent] = null;
          adapter = await this._ensureAdapter(agent, true, readOnly);
        }
        result = {};
        turnId = makeId('turn');
        this._activeTurns[agent].turnId = turnId;
        Object.assign(liveMessage, {
          turnId, text: '', thought: '', tools: [],
          meta: { sessionRecovered: true, previousSessionId, recoveryReason },
        });
        this.broadcast('message_start', {
          messageId, turnId, sender: agent, role: effectiveRole, message: { ...liveMessage },
        });
        const replay = activeCarryHistory ? getProviderHistory(history, null, triggerMessageId) : null;
        if (replay) {
          const images = [...replay.flatMap(m => m.attachments || []), ...(task.triggerAttachments || [])];
          turnAttachments = [...new Map(images.map(att => [att.id, att])).values()].slice(-MAX_MESSAGE_ATTACHMENTS);
        }
        const recoveryContext = replay ? buildProviderHistory(replay, ledger || await this.store.readLedger(this.room.id), this.room.language) : buildSessionRecoveryContext({
          messages: history, ledger: await this.store.readLedger(this.room.id),
          excludeMessageId: triggerMessageId, language: this.room.language,
        });
        // The filtered history replaces the original unseen slice on retry.
        if (!stopped()) result = await send(buildTurnPrompt({ ...prompt, unseenMessages: [], recoveryContext }));
      }
      if (!result.aborted && !stopped() && (result.error || result.poisonedReason)) {
        throw new Error(result.error || result.poisonedReason);
      }

      if (result.sessionId) {
        await this._recordSessionId(agent, result.sessionId, adapter.providerKey);
      }
      if (activeCarryHistory) continuity = {
        providerKey: adapter.providerKey, sessionId: result.sessionId || adapter.sessionId,
        throughId: history.at(-1)?.id,
      };
    } catch (err) {
      failedError = err;
      this.broadcast('error_notice', {
        turnId,
        agent,
        message: err?.message || `${AGENT_DISPLAY_NAMES[agent]} turn failed`,
        fatal: false,
        createdAt: new Date().toISOString(),
      });
    } finally {
      await releaseCodexWriter?.();
    }

    const wasAborted = Boolean(
      this._activeTurns[agent]?.aborted || result?.aborted || runGeneration !== this._generations[agent],
    );

    // If adapter returned full text without streaming deltas, capture it cleanly
    if (typeof result?.text === 'string' && result.text.length > liveMessage.text.length) {
      const missingDelta = result.text.startsWith(liveMessage.text)
        ? result.text.slice(liveMessage.text.length)
        : result.text;
      liveMessage.text = result.text;
      if (missingDelta) {
        this.broadcast('message_delta', {
          messageId,
          turnId,
          sender: agent,
          delta: missingDelta,
        });
      }
    }

    if (failedError && !liveMessage.text) {
      liveMessage.text = `⚠️ ${AGENT_DISPLAY_NAMES[agent]} 执行出错：${failedError.message}`;
    }

    liveMessage.aborted = wasAborted;
    liveMessage.completedAt = new Date().toISOString();

    this._activeTurns[agent] = null;

    const persisted = await this.store.appendMessage(this.room.id, liveMessage);
    if (continuity && !wasAborted && !failedError) {
      await this._recordSessionId(agent, continuity.sessionId, continuity.providerKey, {
        throughId: continuity.throughId, replyId: persisted.id,
      });
    }
    if (
      agent === 'codex'
      && !wasAborted
      && !failedError
      && roomProviderKey(this.room, 'codex') === 'codex-cli-default'
      && this.room.sessions?.codex?.desktopId
      && (result?.sessionId || this.adapters.codex?.sessionId) === this.room.sessions.codex.desktopId
    ) {
      const totalAfter = (await this.store.getMessages(this.room.id)).length;
      const syncedAt = persisted.completedAt || persisted.createdAt || new Date().toISOString();
      await this.store.updateRoomJson(this.room.id, 'ledger.json', (raw) => {
        const ledger = raw && typeof raw === 'object'
          ? { decisions: [], tasks: [], handoffs: [], cursors: {}, desktopCursors: {}, ...raw }
          : { version: 1, roomId: this.room.id, updatedAt: syncedAt, decisions: [], tasks: [], handoffs: [], cursors: {}, desktopCursors: {} };
        ledger.desktopCursors = ledger.desktopCursors && typeof ledger.desktopCursors === 'object' ? { ...ledger.desktopCursors } : {};
        const cur = ledger.desktopCursors.codex || {};
        ledger.desktopCursors.codex = {
          messageSeq: Math.max(cur.messageSeq || 0, totalAfter),
          ledgerUpdatedAt: ledger.updatedAt || syncedAt,
          updatedAt: syncedAt,
        };
        return ledger;
      }, null).catch(() => {});
    }

    await this._updateRollingSummary(persisted);

    this.broadcast('message_complete', {
      messageId: persisted.id,
      turnId,
      sender: agent,
      text: persisted.text,
      aborted: wasAborted,
      sessionId: result?.sessionId || (agent === 'agy' ? this.room.agySessionId : this.room.codexSessionId),
      message: persisted,
    });

    // Refresh workspace diff after implementer turns so Diff Drawer stays live
    if (effectiveRole === 'implementer') {
      try {
        const diffReport = await inspectWorkspaceDiff(this.room.projectPath, await this.store.readSyncSnapshot(this.room.id));
        this.broadcast('diff_updated', toPublicDiff(diffReport));
      } catch {
        // Non-fatal
      }
    }

    // Decide automatic peer relay if turn completed cleanly and wasn't interrupted
    if (!task.noDiscussion && !wasAborted && !failedError && runGeneration === this._generations[agent]) {
      await this._maybeScheduleRelay({
        fromAgent: agent,
        humanTarget: task.humanTarget,
        barrier: task.barrier,
        originalGoal: task.triggerText,
        replyText: persisted.text,
        replyMessageId: persisted.id,
        relayTurn,
        relayChainId,
        autonomousMission,
      });
    }

    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
  }

  async _maybeScheduleRelay({
    fromAgent,
    replyText,
    replyMessageId,
    relayTurn,
    relayChainId,
    autonomousMission = false,
    humanTarget,
    barrier,
    originalGoal,
  }) {
    if (this._latestHumanChainId !== relayChainId) return;
    let peer;
    if (humanTarget === 'all' && relayTurn === 0) {
      if (!barrier || barrier.scheduled || AGENTS.some(a => barrier.generations[a] !== this._generations[a])) return;
      barrier.replies[fromAgent] = { text: replyText, id: replyMessageId };
      const { agy, codex } = barrier.replies;
      if (!agy || !codex) return;
      // Claim synchronously before the first await, regardless of completion order.
      barrier.scheduled = true;
      peer = 'codex';
      fromAgent = 'agy';
      replyMessageId = agy.id;
      replyText = [
        '[Original @all goal]', originalGoal,
        '[Antigravity independent findings]', agy.text,
        '[Codex independent findings]', codex.text,
      ].join('\n');
    } else if (humanTarget === 'all' && relayTurn === 1 && fromAgent === 'codex') {
      peer = 'agy';
    } else {
      peer = extractRelayPeer(replyText, fromAgent);
    }
    if (!peer) return;
    const generation = this._generations[peer];

    const maxTurns = this.room.maxRelayTurns;
    if (relayTurn >= maxTurns) {
      const capMsg = await this.store.appendMessage(this.room.id, {
        id: makeId('msg'),
        sender: 'system',
        role: 'system',
        target: null,
        kind: 'system',
        text: `已达到本房间最大自动接力轮数（${maxTurns}/${maxTurns}），接力已自动暂停，等待你的进一步指令。`,
        meta: { reason: 'max_relay_reached', maxTurns },
      });
      this.broadcast('message_start', {
        messageId: capMsg.id,
        turnId: null,
        sender: 'system',
        role: 'system',
        message: capMsg,
      });
      this.broadcast('message_complete', {
        messageId: capMsg.id,
        turnId: null,
        sender: 'system',
        text: capMsg.text,
        aborted: false,
        sessionId: null,
        message: capMsg,
      });
      return;
    }

    const nextRelayTurn = relayTurn + 1;
    const handoffId = makeId('handoff');
    const createdAt = new Date().toISOString();

    const handoffPayload = {
      id: handoffId,
      from: fromAgent,
      to: peer,
      turn: nextRelayTurn,
      maxTurns,
      createdAt,
    };

    await this.store.appendMessage(this.room.id, {
      id: handoffId,
      sender: 'system',
      role: 'system',
      target: peer,
      kind: 'relay_handoff',
      text: `${AGENT_DISPLAY_NAMES[fromAgent]} ━━✦━━▶ ${AGENT_DISPLAY_NAMES[peer]} · 第 ${nextRelayTurn}/${maxTurns} 轮接力`,
      relayTurn: nextRelayTurn,
      meta: handoffPayload,
      createdAt,
      completedAt: createdAt,
    });

    this.broadcast('relay_handoff', handoffPayload);


    const relayTask = {
      agent: peer,
      humanTarget,
      triggerSender: fromAgent,
      triggerText: replyText,
      triggerMessageId: replyMessageId,
      relayTurn: nextRelayTurn,
      isHumanTriggered: false,
      autonomousMission,
      relayChainId,
    };

    if (generation !== this._generations[peer] || this._disposed || this._latestHumanChainId !== relayChainId) return;
    this._queues[peer].push(relayTask);
    this._kickAgent(peer);
  }

  _updateRollingSummary(message) {
    this._summaryWrites = this._summaryWrites.then(() => this._appendSummary(message));
    return this._summaryWrites;
  }

  async _appendSummary(message) {
    try {
      const existing = await this.store.readSummary(this.room.id);
      const header = existing
        ? existing.trimEnd()
        : `# Kilonova Room Summary: ${this.room.name}\n\nProject: \`${this.room.projectPath}\`\n`;
      const snippet = ((message.text || '').replace(/\s+/g, ' ').trim().slice(0, 260)
        + (message.attachments?.length ? ` [附带 ${message.attachments.length} 张图片]` : '')).trim();
      if (!snippet) return;
      const line = `- [${message.createdAt}] **${AGENT_DISPLAY_NAMES[message.sender] || message.sender}**: ${snippet}`;
      const combined = `${header}\n${line}\n`;
      // Keep rolling summary concise (last ~80 lines)
      const lines = combined.split('\n');
      const trimmed = lines.length > 90
        ? [...lines.slice(0, 4), '...', ...lines.slice(-80)].join('\n')
        : combined;
      await this.store.writeSummary(this.room.id, trimmed);
    } catch {
      // Non-fatal
    }
  }

  async dispose() {
    this._disposed = true;
    for (const agent of AGENTS) {
      this._generations[agent]++;
      this._queues[agent].length = 0;
    }
    this._pendingApprovals.clear();
    for (const agent of ['agy', 'codex']) {
      if (this.adapters[agent]) {
        await this.adapters[agent].dispose().catch(() => {});
        this.adapters[agent] = null;
      }
    }
    this.removeAllListeners();
    this._notifyIdleWaiters();
  }
}

export class OrchestratorManager {
  constructor({ store, detectClisFn = null, adapterFactories = null, claimCodexWriter = null } = {}) {
    this.store = store;
    this.providers = new ProviderStore(store.dataDir);
    this.detectClisFn = detectClisFn;
    this.adapterFactories = adapterFactories;
    this.claimCodexWriter = claimCodexWriter;
    this._sessions = new Map();
    this._cliInfoCache = null;
  }

  async getCliInfo({ refresh = false } = {}) {
    if (this._cliInfoCache && !refresh) {
      return this._cliInfoCache;
    }
    if (typeof this.detectClisFn === 'function') {
      this._cliInfoCache = await this.detectClisFn();
      return this._cliInfoCache;
    }
    try {
      const mod = await import('./cli-detect.js');
      this._cliInfoCache = await mod.detectClis();
      return this._cliInfoCache;
    } catch {
      return {
        agy: { found: false, path: null, version: null },
        codex: { found: false, path: null, version: null },
      };
    }
  }

  async listRooms(runningJobs = []) {
    const workers = new Map();
    for (const { roomId, target, job } of runningJobs) {
      if (job.status !== 'running') continue;
      if (!workers.has(roomId)) workers.set(roomId, new Set());
      workers.get(roomId).add(target);
    }
    const rooms = await this.store.listRooms();
    return rooms.map((room) => {
      const session = this._sessions.get(room.id);
      const status = session?.getStatus();
      const activeAgents = [...new Set([...(status?.activeAgents || []), ...(workers.get(room.id) || [])])];
      return {
        ...room,
        activeAgents,
        busy: activeAgents.length > 0,
        pendingApprovalsCount: session?.getPendingApprovals().length ?? 0,
        latestMessageId: room.latestMessageId ?? null,
        status: status || {
          activeAgent: null,
          activeAgents: [],
          queueLengths: { agy: 0, codex: 0 },
          turnCount: 0,
          relayActive: false,
          queueLength: 0,
          agyStatus: {
            agent: 'agy',
            ready: false,
            busy: false,
            sessionId: room.agySessionId,
            roleMode: getEffectiveRole(room.roleMode, 'agy'),
            permissionMode: room.permissionMode,
            binaryPath: null,
          },
          codexStatus: {
            agent: 'codex',
            ready: false,
            busy: false,
            sessionId: room.codexSessionId,
            roleMode: getEffectiveRole(room.roleMode, 'codex'),
            permissionMode: room.permissionMode,
            binaryPath: null,
          },
        },
      };
    });
  }

  async createRoom(input) {
    const room = await this.store.createRoom(input);
    const session = this._getOrCreateSession(room);
    await session.ensureBaselineSnapshot();
    return room;
  }

  async getSession(roomId) {
    if (this._sessions.has(roomId)) {
      return this._sessions.get(roomId);
    }
    const room = await this.store.getRoom(roomId);
    if (!room) return null;
    return this._getOrCreateSession(room);
  }

  async getOrCreateSession(roomId) {
    return this.getSession(roomId);
  }

  getActiveSession(roomId) {
    return this._sessions.get(roomId) || null;
  }

  _getOrCreateSession(room) {
    if (this._sessions.has(room.id)) {
      return this._sessions.get(room.id);
    }
    const session = new RoomSession({
      room,
      store: this.store,
      getCliInfo: () => this.getCliInfo(),
      adapterFactories: this.adapterFactories,
      claimCodexWriter: this.claimCodexWriter,
    });
    this._sessions.set(room.id, session);
    return session;
  }

  async deleteRoom(roomId) {
    const session = this._sessions.get(roomId);
    if (session) {
      await session.dispose();
      this._sessions.delete(roomId);
    }
    return this.store.deleteRoom(roomId);
  }

  async disposeAll() {
    for (const session of this._sessions.values()) {
      await session.dispose();
    }
    this._sessions.clear();
  }
}
