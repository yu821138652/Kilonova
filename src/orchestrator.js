import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  AGENT_DISPLAY_NAMES,
  buildSystemContext,
  buildTurnPrompt,
  extractRelayPeer,
  getEffectiveRole,
  parseMentionTargets,
} from './prompts.js';
import {
  inspectWorkspaceDiff,
  syncWorkspaceChanges,
  toPublicDiff,
} from './git-sync.js';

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
  constructor({ room, store, getCliInfo, adapterFactories = null }) {
    super();
    this.room = { ...room };
    this.store = store;
    this.getCliInfo = getCliInfo;
    this.adapterFactories = adapterFactories;

    this.adapters = { agy: null, codex: null };
    this._adapterStarts = { agy: null, codex: null };
    this._pendingApprovals = new Map();
    this._queue = [];
    this._activeTurn = null;
    this._processing = false;
    this._generation = 0;
    this._turnCount = 0;
    this._relayActive = false;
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
      busy: this._activeTurn?.agent === agent,
      sessionId: agent === 'agy' ? this.room.agySessionId : this.room.codexSessionId,
      roleMode: getEffectiveRole(this.room.roleMode, agent),
      permissionMode: this.room.permissionMode,
      binaryPath: null,
    };
  }

  getStatus() {
    return {
      activeAgent: this._activeTurn ? this._activeTurn.agent : null,
      turnCount: this._turnCount,
      relayActive: this._relayActive,
      maxRelayTurns: this.room.maxRelayTurns,
      queueLength: this._queue.length,
      agyStatus: this.getAdapterStatus('agy'),
      codexStatus: this.getAdapterStatus('codex'),
    };
  }

  getActiveMessage() {
    if (!this._activeTurn?.message) return null;
    return {
      ...this._activeTurn.message,
      status: 'streaming',
      tools: this._activeTurn.message.tools.map((t) => ({ ...t })),
    };
  }

  getPendingApprovals() {
    return Array.from(this._pendingApprovals.values());
  }

  async getLiveSnapshot({ limit = 40 } = {}) {
    const stored = await this.store.getMessages(this.room.id, { limit });
    const recentMessages = stored.slice();
    const activeMessage = this.getActiveMessage();
    if (activeMessage && !recentMessages.some((m) => m.id === activeMessage.id)) {
      recentMessages.push(activeMessage);
    }
    return {
      room: { ...this.room },
      status: this.getStatus(),
      activeMessage,
      pendingApprovals: this.getPendingApprovals(),
      recentMessages,
    };
  }

  async getSnapshot() {
    const stored = await this.store.getMessages(this.room.id);
    const messages = stored.slice();
    const activeMessage = this.getActiveMessage();
    if (activeMessage && !messages.some((m) => m.id === activeMessage.id)) {
      messages.push(activeMessage);
    }
    return {
      room: { ...this.room },
      messages,
      pendingApprovals: this.getPendingApprovals(),
      status: this.getStatus(),
    };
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

  async _ensureAdapter(agent) {
    if (this.adapters[agent]) {
      const adapter = this.adapters[agent];
      const desiredRole = getEffectiveRole(this.room.roleMode, agent);
      const desiredPerm = this.room.permissionMode;
      const desiredModel = agent === 'agy' ? this.room.agyModel : this.room.codexModel;
      const desiredEffort = agent === 'agy' ? this.room.agyEffort : this.room.codexEffort;
      const status = typeof adapter.getStatus === 'function' ? adapter.getStatus() : null;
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
      const options = {
        cwd: this.room.projectPath,
        binaryPath,
        sessionId: agent === 'agy' ? this.room.agySessionId : this.room.codexSessionId,
        roleMode: getEffectiveRole(this.room.roleMode, agent),
        permissionMode: this.room.permissionMode,
        model: agent === 'agy' ? this.room.agyModel : this.room.codexModel,
        reasoningEffort: agent === 'agy' ? this.room.agyEffort : this.room.codexEffort,
        roomName: this.room.name,
      };

      const factory = this.adapterFactories?.[agent];
      const adapter = factory
        ? await factory(options)
        : await defaultAdapterFactory(agent, options);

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
        await this._recordSessionId(agent, startRes.sessionId);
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
        await this._recordSessionId(agent, payload.sessionId);
      }
    });

    adapter.on('text_delta', (payload = {}) => {
      const active = this._activeTurn;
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
      const active = this._activeTurn;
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
      const active = this._activeTurn;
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
        turnId: payload.turnId || this._activeTurn?.turnId || null,
        agent: payload.agent || agent,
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
        turnId: payload.turnId || this._activeTurn?.turnId || null,
        agent,
        message: payload.message || 'Unknown adapter error',
        fatal: Boolean(payload.fatal),
        createdAt: new Date().toISOString(),
      };
      this.broadcast('error_notice', notice);
    });
  }

  async _recordSessionId(agent, sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return;
    const field = agent === 'agy' ? 'agySessionId' : 'codexSessionId';
    if (this.room[field] === sessionId) return;
    const updated = await this.store.updateRoom(this.room.id, { [field]: sessionId });
    if (updated) {
      this.room = updated;
      this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    }
  }

  async updateRoomConfig(patch) {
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
      try {
        await adapter.updateConfig({
          roleMode: getEffectiveRole(this.room.roleMode, agent),
          permissionMode: this.room.permissionMode,
          model: (agent === 'agy' ? this.room.agyModel : this.room.codexModel) ?? null,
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

  async postHumanMessage({ text, target, mode = 'queue', autonomousMission = false }) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      throw new Error('Message text is required');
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
    if (resolvedMode === 'interrupt' && (this._activeTurn || this._queue.length > 0)) {
      await this.interrupt();
    }

    const humanMessage = await this.store.appendMessage(this.room.id, {
      id: makeId('msg'),
      sender: 'human',
      role: 'human',
      target: isAutoTarget ? 'auto' : resolvedTarget,
      kind: 'chat',
      text: trimmed,
      thought: '',
      tools: [],
      aborted: false,
      relayTurn: null,
      meta: {
        mode: resolvedMode,
        targetMode: isAutoTarget ? 'auto' : resolvedTarget,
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
    const targets = resolvedTarget === 'all' ? ['agy', 'codex'] : [resolvedTarget];
    for (const agent of targets) {
      this._queue.push({
        agent,
        triggerSender: 'human',
        triggerText: trimmed,
        triggerMessageId: humanMessage.id,
        relayTurn: 0,
        isHumanTriggered: true,
        autonomousMission: isAutonomous,
        relayChainId: chainId,
      });
    }

    this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
    this._kickLoop();
    return humanMessage;
  }

  async interrupt() {
    this._generation += 1;
    this._queue = [];
    this._relayActive = false;

    const active = this._activeTurn;
    if (active) {
      active.aborted = true;
      // Clear any pending approvals tied to the interrupted agent so nothing deadlocks.
      for (const [approvalId, appr] of Array.from(this._pendingApprovals.entries())) {
        if (appr.agent === active.agent) {
          this._pendingApprovals.delete(approvalId);
          const adapter = this.adapters[active.agent];
          if (adapter && typeof adapter.respondApproval === 'function') {
            await adapter.respondApproval(approvalId, 'deny').catch(() => {});
          }
          this.broadcast('approval_resolved', {
            approvalId,
            agent: appr.agent,
            decision: 'deny',
            resolvedAt: new Date().toISOString(),
          });
        }
      }

      const adapter = this.adapters[active.agent];
      if (adapter && typeof adapter.interrupt === 'function') {
        await adapter.interrupt().catch(() => {});
      }
      await this.waitUntilIdle();
    }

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

  waitUntilIdle() {
    if (!this._processing && !this._activeTurn && this._queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleWaiters.push(resolve);
    });
  }

  _notifyIdleWaiters() {
    if (this._processing || this._activeTurn || this._queue.length > 0) return;
    const waiters = this._idleWaiters.splice(0, this._idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  _kickLoop() {
    if (this._processing || this._disposed) return;
    this._processing = true;
    this._runLoop()
      .catch((err) => {
        this.broadcast('error_notice', {
          turnId: null,
          agent: null,
          message: err?.message || 'Orchestrator loop error',
          fatal: false,
          createdAt: new Date().toISOString(),
        });
      })
      .finally(() => {
        this._processing = false;
        this._relayActive = false;
        this.broadcast('room_updated', { room: { ...this.room }, status: this.getStatus() });
        this._notifyIdleWaiters();
        if (this._queue.length > 0 && !this._disposed) {
          this._kickLoop();
        }
      });
  }

  async _runLoop() {
    while (this._queue.length > 0 && !this._disposed) {
      const task = this._queue.shift();
      const runGeneration = this._generation;
      await this._executeTask(task, runGeneration);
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
    const effectiveRole = getEffectiveRole(this.room.roleMode, agent);
    const turnId = makeId('turn');
    const messageId = makeId('msg');
    const createdAt = new Date().toISOString();

    this._turnCount += 1;
    this._relayActive = relayTurn > 0;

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

    this._activeTurn = {
      turnId,
      agent,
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

    try {
      const adapter = await this._ensureAdapter(agent);

      // Compute unseen room messages since this agent's last turn
      const allMessages = await this.store.getMessages(this.room.id);
      if (this._lastSeenCount[agent] === null) {
        // First turn in this server process: avoid replaying stale history that native session already has
        this._lastSeenCount[agent] = Math.max(0, allMessages.length - 1);
      }
      const unseenSlice = allMessages
        .slice(this._lastSeenCount[agent])
        .filter((m) => m.id !== triggerMessageId && m.sender !== agent && (m.kind === 'chat' || m.kind === 'sync'));

      const syncSummary = this._pendingSyncSummary[agent];
      const systemContext = buildSystemContext({
        room: this.room,
        agent,
        effectiveRole,
        syncSummary,
        relayTurn,
        autonomousMission,
      });

      const promptText = buildTurnPrompt({
        agent,
        triggerSender,
        triggerText,
        unseenMessages: unseenSlice,
        syncSummary,
        relayTurn,
        maxRelayTurns: this.room.maxRelayTurns,
        autonomousMission,
      });

      this._pendingSyncSummary[agent] = null;

      result = await adapter.sendTurn({
        turnId,
        text: promptText,
        systemContext,
      }) || {};

      if (result.sessionId) {
        await this._recordSessionId(agent, result.sessionId);
      }
    } catch (err) {
      failedError = err;
      this.broadcast('error_notice', {
        turnId,
        agent,
        message: err?.message || `${AGENT_DISPLAY_NAMES[agent]} turn failed`,
        fatal: false,
        createdAt: new Date().toISOString(),
      });
    }

    const wasAborted = Boolean(
      this._activeTurn?.aborted || result?.aborted || runGeneration !== this._generation,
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

    this._activeTurn = null;

    const persisted = await this.store.appendMessage(this.room.id, liveMessage);
    const updatedMessages = await this.store.getMessages(this.room.id);
    this._lastSeenCount[agent] = updatedMessages.length;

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
    if (!wasAborted && !failedError && runGeneration === this._generation) {
      await this._maybeScheduleRelay({
        fromAgent: agent,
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
  }) {
    const peer = extractRelayPeer(replyText, fromAgent);
    if (!peer) return;

    // If the user queued a fresh interjection while this agent was speaking, honor the human first!
    const hasNewerHumanQueued = this._queue.some(
      (item) => item.isHumanTriggered && item.relayChainId !== relayChainId,
    );
    if (hasNewerHumanQueued) {
      return;
    }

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
    this._relayActive = true;

    const relayTask = {
      agent: peer,
      triggerSender: fromAgent,
      triggerText: replyText,
      triggerMessageId: replyMessageId,
      relayTurn: nextRelayTurn,
      isHumanTriggered: false,
      autonomousMission,
      relayChainId,
    };

    // If the head of queue is already the peer from the same @all human prompt,
    // upgrade it to this relay handoff instead of running the peer twice back-to-back.
    if (
      this._queue.length > 0 &&
      this._queue[0].agent === peer &&
      this._queue[0].relayChainId === relayChainId &&
      this._queue[0].relayTurn === 0
    ) {
      this._queue[0] = relayTask;
    } else {
      this._queue.unshift(relayTask);
    }
  }

  async _updateRollingSummary(message) {
    try {
      const existing = await this.store.readSummary(this.room.id);
      const header = existing
        ? existing.trimEnd()
        : `# Kilonova Room Summary: ${this.room.name}\n\nProject: \`${this.room.projectPath}\`\n`;
      const snippet = (message.text || '').replace(/\s+/g, ' ').trim().slice(0, 260);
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
    this._generation += 1;
    this._queue = [];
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
  constructor({ store, detectClisFn = null, adapterFactories = null } = {}) {
    this.store = store;
    this.detectClisFn = detectClisFn;
    this.adapterFactories = adapterFactories;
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

  async listRooms() {
    const rooms = await this.store.listRooms();
    return rooms.map((room) => {
      const session = this._sessions.get(room.id);
      return {
        ...room,
        status: session ? session.getStatus() : {
          activeAgent: null,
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
