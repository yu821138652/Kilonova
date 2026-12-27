import { acquireProcessLease } from './file-lock.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildProviderHistory, getProviderHistory, isQuotaOrRateLimitError, ProviderStore, redactSecrets } from './providers.js';
import { probeProviderModels } from './cli-detect.js';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_DATA_DIR,
  getProviderSession,
  MAX_MESSAGE_ATTACHMENTS,
  RoomStore,
  isPathWithin,
  normalizeProjectPath,
  roomProviderKey,
  runtimeSessionId,
  usesProviderHistory,
} from './store.js';
import { AGENT_DISPLAY_NAMES, buildLanguageRule, buildSessionRecoveryContext, getEffectiveRole } from './prompts.js';
import { isPoisonedSessionReply, sendRecoverableTurn } from './adapters/base.js';
import {
  createAgyDesktopConversation,
  getAgyConversationInfo,
  readAgyHostCache,
  syncAgyConversationTitle,
} from './cli-detect.js';
import { inspectWorkspaceDiff, toPublicDiff } from './git-sync.js';
import { OrchestratorManager, patternsOverlap, readDesktopContext } from './orchestrator.js';

export { isPathWithin, normalizeProjectPath };

export { patternsOverlap };
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_JOB_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_JOB_MAX_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_LEDGER_ITEMS = 100;
const MAX_JOBS_STORED = 80;

export const VALID_TASK_STATUSES = new Set(['open', 'in_progress', 'done', 'blocked']);
export const VALID_JOB_ACTIONS = new Set(['implement', 'review', 'adversarial_review', 'plan', 'ask']);

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function createEmptyLedger() {
  return {
    version: 1,
    updatedAt: null,
    decisions: [],
    tasks: [],
    handoffs: [],
    cursors: {
      agy: { messageSeq: 0, ledgerUpdatedAt: null, updatedAt: null },
      codex: { messageSeq: 0, ledgerUpdatedAt: null, updatedAt: null },
    },
  };
}

function normalizeLedger(raw) {
  const base = createEmptyLedger();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    updatedAt: raw.updatedAt || null,
    decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    handoffs: Array.isArray(raw.handoffs) ? raw.handoffs : [],
    desktopCursors: raw.desktopCursors || {},
    cursors: {
      agy: {
        messageSeq: Number(raw.cursors?.agy?.messageSeq) || 0,
        ledgerUpdatedAt: raw.cursors?.agy?.ledgerUpdatedAt || null,
        updatedAt: raw.cursors?.agy?.updatedAt || null,
      },
      codex: {
        messageSeq: Number(raw.cursors?.codex?.messageSeq) || 0,
        ledgerUpdatedAt: raw.cursors?.codex?.ledgerUpdatedAt || null,
        updatedAt: raw.cursors?.codex?.updatedAt || null,
      },
    },
  };
}

export function formatLedgerSummary(ledger) {
  const lines = [];
  const decisions = ledger.decisions || [];
  const openTasks = (ledger.tasks || []).filter((t) => t.status !== 'done');
  const handoffs = ledger.handoffs || [];

  if (decisions.length > 0) {
    lines.push('### Decisions');
    for (const d of decisions.slice(-8)) {
      lines.push(`- **${d.title}** (${d.author || 'system'}): ${d.summary}`);
    }
  }
  if (openTasks.length > 0) {
    lines.push('### Open Tasks');
    for (const t of openTasks.slice(-10)) {
      const owner = t.owner ? ` @${t.owner}` : '';
      const ev = t.evidence ? ` — ${t.evidence}` : '';
      lines.push(`- [${t.status}] ${t.title}${owner}${ev}`);
    }
  }
  if (handoffs.length > 0) {
    lines.push('### Recent Handoffs');
    for (const h of handoffs.slice(-5)) {
      const route = h.to ? `${h.from} -> ${h.to}` : h.from;
      const files = Array.isArray(h.changedFiles) && h.changedFiles.length > 0
        ? ` [files: ${h.changedFiles.slice(0, 6).join(', ')}]`
        : '';
      lines.push(`- (${route}): ${h.summary}${files}`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : '\u5171\u4eab\u8d26\u672c\u6682\u65e0\u8bb0\u5f55\u3002';
}

function getActionRoleMode(action, roomRoleMode, target) {
  if (action === 'implement') return 'implementer';
  if (action === 'plan' || action === 'review' || action === 'adversarial_review') {
    return 'planner';
  }
  return getEffectiveRole(roomRoleMode, target);
}

function buildWorkerPrompts({ room, caller, target, action, prompt, files, acceptanceCriteria, ledger, leases }) {
  const callerName = AGENT_DISPLAY_NAMES[caller] || caller;
  const targetName = AGENT_DISPLAY_NAMES[target] || target;
  const sysLines = [
    `You are **${targetName}** executing a delegated Kilonova **${action}** job requested by **${callerName}** for room "${room.name}" (${room.projectPath}).`,
    buildLanguageRule(room.language || 'zh'),
    `Important: You are already running inside a Kilonova-managed worker turn. Do NOT call any \`kilonova_*\` MCP tools (such as \`kilonova_room_sync\`, \`kilonova_record_handoff\`, or \`kilonova_delegate\`) — Kilonova automatically captures your full response, tool log, and handoff into the shared room.`,
  ];

  if (action === 'implement') {
    sysLines.push(
      `Role: **Implementer** (workspace-write).`,
      `- Follow the bounded specification faithfully with surgical, complete edits and run the relevant tests/checks.`,
      `- Avoid unnecessary hedging or refusing well-scoped edits; report exact modified files and concrete verification output.`,
    );
  } else if (action === 'review') {
    sysLines.push(
      `Role: **Code Reviewer** (read-only analysis).`,
      `- Inspect the relevant code and diffs carefully. Check correctness, spec adherence, edge cases, and maintainability.`,
      `- Do NOT modify project files. Provide a clear verdict and actionable feedback.`,
    );
  } else if (action === 'adversarial_review') {
    sysLines.push(
      `Role: **Adversarial Red-Team Reviewer** (read-only).`,
      `- Actively challenge every assumption in the implementation. Hunt for subtle bugs, race conditions, cross-process state hazards, error-handling gaps, security/injection issues, and unmet edge cases.`,
      `- Do NOT rubber-stamp. List concrete findings ranked by severity (High / Medium / Low) with exact file locations, failure scenarios, and recommended fixes. If truly clean, explicitly state what stress cases you verified.`,
    );
  } else if (action === 'plan') {
    sysLines.push(
      `Role: **Architect / Planner** (read-only).`,
      `- Produce a crisp, bounded implementation specification: explicit allowed files, exact interfaces/behaviors, edge cases, acceptance criteria, and verification command.`,
      `- Do NOT edit project files.`,
    );
  } else {
    sysLines.push(
      `Role: **Peer Collaborator**. Answer concisely and accurately grounded in the repository.`,
    );
  }

  const activeLeases = (leases || []).filter((l) => l.agent !== target);
  if (activeLeases.length > 0) {
    const leaseList = activeLeases
      .map((l) => `${l.agent}: ${l.patterns.join(', ')}${l.reason ? ` (${l.reason})` : ''}`)
      .join('; ');
    sysLines.push(`Advisory File Leases held by peers (avoid conflicting edits): ${leaseList}`);
  }

  const promptParts = [];
  const ledgerDigest = formatLedgerSummary(ledger);
  if (ledgerDigest && ledgerDigest !== '\u5171\u4eab\u8d26\u672c\u6682\u65e0\u8bb0\u5f55\u3002') {
    promptParts.push(`[Shared Room Ledger]\n${ledgerDigest}`);
  }

  const taskHeader = [`[Delegated Task — action: ${action}, requested by: ${callerName}]`];
  if (Array.isArray(files) && files.length > 0) {
    taskHeader.push(`Scoped / Allowed Files:\n${files.map((f) => `- ${f}`).join('\n')}`);
  }
  if (Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0) {
    taskHeader.push(`Acceptance Criteria:\n${acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`);
  }
  taskHeader.push(`Instructions:\n${prompt}`);
  promptParts.push(taskHeader.join('\n\n'));

  return {
    systemContext: sysLines.join('\n'),
    text: promptParts.join('\n\n---\n\n'),
  };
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

export class SharedHub extends EventEmitter {
  constructor({
    dataDir = DEFAULT_DATA_DIR,
    store = null,
    detectClisFn = null,
    adapterFactories = null,
    orchestrator = null,
    createAgyConversationFn = null,
    getAgyConversationInfoFn = null,
  } = {}) {
    super();
    this.store = store || new RoomStore(dataDir);
    this.dataDir = this.store.dataDir;
    this.providers = new ProviderStore(this.dataDir);
    this._providerCatalogs = new Map();
    this.detectClisFn = detectClisFn;
    this.adapterFactories = adapterFactories;
    this.createAgyConversationFn = createAgyConversationFn;
    this.getAgyConversationInfoFn = getAgyConversationInfoFn;

    this._ownsOrchestrator = !orchestrator;
    this._codexWriters = new Map();
    this.orchestrator = orchestrator || new OrchestratorManager({
      store: this.store,
      detectClisFn: this.detectClisFn,
      adapterFactories: this.adapterFactories,
      claimCodexWriter: (roomId, owner) => this._claimCodexWriter(roomId, owner),
    });

    this._initPromise = null;
    this._cliInfoCache = null;
    this._adapters = new Map();
    this._runningJobs = new Map(); // jobId -> { promise, roomId, target, cancelled, timer }
  }

  async _claimCodexWriter(roomId, owner) {
    const existing = this._codexWriters.get(roomId);
    if (existing) {
      throw new Error(
        existing.owner === 'worker'
          ? '当前房间的 Codex 线程正在执行后台委托任务，请等待其完成后再继续。'
          : '当前房间的 Codex 线程正在执行接力对话，请等待其完成后再委托。',
      );
    }
    const token = { owner };
    this._codexWriters.set(roomId, token);
    let release;
    try {
      release = await acquireProcessLease(path.join(this.store.getRoomDir(roomId), 'codex-writer.lease'), { owner });
      if (owner === 'worker') {
        const session = this.orchestrator.getActiveSession(roomId);
        if (session) {
          if (session._activeTurns?.codex || session._adapterStarts?.codex) {
            throw new Error('当前房间的 Codex 线程正在执行接力对话，请等待其完成后再委托。');
          }
          const relayAdapter = session.adapters?.codex;
          if (relayAdapter && (!relayAdapter.providerKey || relayAdapter.providerKey === 'codex-cli-default')) {
            session.adapters.codex = null;
            await relayAdapter.dispose?.().catch(() => {});
          }
        }
      } else if (owner === 'relay') {
        for (const state of this._runningJobs.values()) {
          if (state.roomId === roomId && state.target === 'codex' && state.job.status === 'running') {
            throw new Error('当前房间的 Codex 线程正在执行后台委托任务，请等待其完成后再继续。');
          }
        }
        const workerKey = `${roomId}:codex`;
        const workerAdapter = this._adapters.get(workerKey);
        if (workerAdapter && (!workerAdapter.providerKey || workerAdapter.providerKey === 'codex-cli-default')) {
          this._adapters.delete(workerKey);
          await workerAdapter.dispose?.().catch(() => {});
        }
      }
      return async () => {
        try { await release(); }
        finally {
          if (this._codexWriters.get(roomId) === token) this._codexWriters.delete(roomId);
        }
      };
    } catch (err) {
      if (this._codexWriters.get(roomId) === token) {
        this._codexWriters.delete(roomId);
      }
      await release?.();
      if (err.code === 'ELOCKED') throw new Error('其他进程正在使用当前房间的 Codex 线程，请稍后重试。');
      throw err;
    }
  }

  async init() {
    if (!this._initPromise) {
      this._initPromise = this.store.init();
    }
    await this._initPromise;
  }

  _withRoomLock(roomId, fn) {
    return this.store.withRoomJsonLock(roomId, 'ledger.json', fn);
  }

  async _updateLedger(roomId, mutate, { readOnly = false } = {}) {
    if (readOnly) return mutate(normalizeLedger(await this.store.readLedger(roomId)));
    let result;
    await this.store.updateRoomJson(roomId, 'ledger.json', raw => {
      const ledger = normalizeLedger(raw);
      result = mutate(ledger);
      return ledger;
    });
    return result;
  }

  async getCliInfo({ refresh = false } = {}) {
    if (this._cliInfoCache && !refresh) return this._cliInfoCache;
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

  // ---------------------------------------------------------------------------
  // Room binding & lookup
  // ---------------------------------------------------------------------------

  async findRoomByPath(projectPath) {
    await this.init();
    return this.store.findRoomByPath(projectPath);
  }

  async findRoomByCwd(cwd) {
    return this.findRoomByPath(cwd);
  }

  async findRoomsByPath(projectPath) {
    await this.init();
    return this.store.findRoomsByPath(projectPath);
  }

  async findRoomByDesktopSession(client, sessionId) {
    await this.init();
    return this.store.findRoomByDesktopSession(client, sessionId);
  }

  async bindDesktopSession(roomId, client, desktopId, opts) {
    await this.init();
    return this.store.bindDesktopSession(roomId, client, desktopId, opts);
  }

  async updateRuntimeSession(roomId, client, slot, sessionId) {
    await this.init();
    return this.store.updateRuntimeSession(roomId, client, slot, sessionId);
  }

  async resolveRoom({ roomId, projectPath } = {}) {
    await this.init();
    if (roomId) {
      return this.store.getRoom(roomId);
    }
    if (projectPath) {
      return this.store.findRoomByPath(projectPath);
    }
    return null;
  }

  async bindRoom({
    projectPath,
    name,
    roleMode,
    permissionMode,
    maxRelayTurns,
    agySessionId,
    codexSessionId,
    agyDesktopSessionId,
    codexDesktopSessionId,
    force = false,
    agyProviderId,
    codexProviderId,
    agyFallbackProviderId,
    codexFallbackProviderId,
    agyModel,
    codexModel,
    agyEffort,
    codexEffort,
    mirrorDesktopChat,
    language,
    createNew = false,
    autoCreateAgyDesktop = false,
    agyProjectId = null,
  } = {}) {
    await this.init();
    if (!projectPath || typeof projectPath !== 'string' || !projectPath.trim()) {
      throw new Error('projectPath is required');
    }

    const normTarget = normalizeProjectPath(projectPath);
    const rooms = await this.store.listRooms();
    let room = createNew
      ? null
      : (rooms.find((r) => normalizeProjectPath(r.projectPath) === normTarget) || null);
    let created = false;
    let agyDesktopCreation = null;

    if (!room) {
      await this.providers.resolve('agy', agyProviderId);
      await this.providers.resolve('codex', codexProviderId);
      if (agyFallbackProviderId) await this.providers.resolve('agy', agyFallbackProviderId);
      if (codexFallbackProviderId) await this.providers.resolve('codex', codexFallbackProviderId);
      room = await this.store.createRoom({
        projectPath,
        name,
        roleMode,
        permissionMode,
        maxRelayTurns,
        agySessionId,
        codexSessionId,
        agyDesktopSessionId,
        codexDesktopSessionId,
        force,
        agyProviderId,
        codexProviderId,
        agyFallbackProviderId,
        codexFallbackProviderId,
        agyModel,
        codexModel,
        agyEffort,
        codexEffort,
        mirrorDesktopChat,
        language,
      });
      created = true;
      const isNodeTest = process.execArgv.includes('--test') || Boolean(process.env.NODE_TEST_CONTEXT);
      const canAutoCreate = autoCreateAgyDesktop
        && !room.sessions?.agy?.desktopId
        && (typeof this.createAgyConversationFn === 'function' || !isNodeTest);
      if (canAutoCreate) {
        agyDesktopCreation = await this.ensureAgyDesktopConversation(room.id, {
          projectId: agyProjectId,
        }).catch((err) => ({ created: false, conversationId: null, reason: err?.message || 'failed' }));
        if (agyDesktopCreation?.room) {
          room = agyDesktopCreation.room;
        }
      }
      this.emit('room_updated', { roomId: room.id, room });
    } else {
      for (const [client, sid] of [
        ['agy', agyDesktopSessionId !== undefined ? agyDesktopSessionId : agySessionId],
        ['codex', codexDesktopSessionId !== undefined ? codexDesktopSessionId : codexSessionId],
      ]) {
        if (sid !== undefined && !room.sessions[client].desktopId) {
          room = await this.store.bindDesktopSession(room.id, client, sid, { force });
        }
      }
    }

    const { ledger } = await this.getLedger(room.id);
    const leases = await this.listLeases(room.id);
    const jobs = await this.listJobs(room.id);

    return { room, created, ledger, leases, jobs, agyDesktopCreation };
  }

  async ensureAgyDesktopConversation(roomId, { projectId = null, forceCreate = false, seedPrompt = false, env = process.env } = {}) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const existingDesktopId = room.sessions?.agy?.desktopId || null;
    if (existingDesktopId && !forceCreate) {
      return { created: false, conversationId: existingDesktopId, room, reason: 'already-bound' };
    }

    let resolvedProjectId = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null;
    const getInfoFn = typeof this.getAgyConversationInfoFn === 'function'
      ? this.getAgyConversationInfoFn
      : getAgyConversationInfo;

    if (!resolvedProjectId && room.projectPath) {
      // Discover Antigravity projectId from another room in the same repository via official GetConversation API
      const samePathRooms = await this.store.findRoomsByPath(room.projectPath);
      for (const peer of samePathRooms) {
        const peerDesktopId = peer?.sessions?.agy?.desktopId;
        if (!peerDesktopId || peer.id === room.id) continue;
        const info = await getInfoFn(peerDesktopId, { env, dataDir: this.dataDir }).catch(() => null);
        const pid = info?.metadata?.projectId;
        if (typeof pid === 'string' && pid.trim()) {
          resolvedProjectId = pid.trim();
          break;
        }
      }
    }

    let initialPrompt = null;
    if (seedPrompt) {
      const exported = await this.buildDesktopSyncMarkdown(room.id, 'agy', { writeFile: true }).catch(() => null);
      if (exported) {
        const isEn = room.language === 'en';
        const intro = isEn
          ? `Continue collaborating on Kilonova room "${room.name}" (${room.id}). Full synced room transcript has been written to \`${exported.syncFile}\`. Please acknowledge the synced context below briefly and wait for my next instruction.`
          : `这是从 Kilonova 房间「${room.name}」（\`${room.id}\`）接续过来的桌面端对话。完整同步记录已写入 \`${exported.syncFile}\`。请简要确认你已了解以下 Kilonova 对话进展，等待我的下一步指令。`;
        initialPrompt = `${intro}\n\n${exported.markdown.slice(0, 10000)}`;
      }
    }

    const creator = typeof this.createAgyConversationFn === 'function'
      ? this.createAgyConversationFn
      : createAgyDesktopConversation;

    const res = await creator({
      title: room.name,
      projectId: resolvedProjectId,
      projectPath: room.projectPath,
      ...(initialPrompt ? { prompt: initialPrompt } : {}),
      env,
      dataDir: this.dataDir,
    });
    if (!res?.created || !res.conversationId) {
      return {
        created: false,
        conversationId: null,
        projectId: res?.projectId || resolvedProjectId || null,
        room,
        reason: res?.reason || 'unavailable',
      };
    }

    const updatedRoom = await this.store.bindDesktopSession(room.id, 'agy', res.conversationId, { force: true });
    this.emit('room_updated', { roomId: updatedRoom.id, room: updatedRoom });
    return {
      created: true,
      conversationId: res.conversationId,
      projectId: res.projectId || resolvedProjectId || null,
      room: updatedRoom,
      reason: 'ok',
    };
  }

  // ---------------------------------------------------------------------------
  // Layered Room Ledger
  // ---------------------------------------------------------------------------

  async getLedger(roomId) {
    await this.init();
    const raw = await this.store.readLedger(roomId);
    const ledger = normalizeLedger(raw);
    return { ledger, summary: formatLedgerSummary(ledger) };
  }

  async recordDecision(roomId, { title, summary, author = 'system' } = {}) {
    await this.init();
    const cleanTitle = String(title || '').trim();
    const cleanSummary = String(summary || '').trim();
    if (!cleanTitle && !cleanSummary) {
      throw new Error('Decision title or summary is required');
    }

    const result = await this._updateLedger(roomId, ledger => {
      const now = new Date().toISOString();
      const decision = {
        id: makeId('dec'),
        title: cleanTitle || cleanSummary.slice(0, 60),
        summary: cleanSummary || cleanTitle,
        author: String(author || 'system'),
        createdAt: now,
      };
      ledger.decisions.push(decision);
      if (ledger.decisions.length > MAX_LEDGER_ITEMS) {
        ledger.decisions = ledger.decisions.slice(-MAX_LEDGER_ITEMS);
      }
      ledger.updatedAt = now;

      const digest = formatLedgerSummary(ledger);
      return { decision, ledger, summary: digest };
    });
    this.emit('ledger_updated', { roomId, ledger: result.ledger, summary: result.summary });
    return result;
  }

  async upsertTask(roomId, { id, title, status = 'open', owner = null, evidence = '' } = {}) {
    await this.init();
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const resolvedStatus = VALID_TASK_STATUSES.has(status) ? status : 'open';
    if (!id && !cleanTitle) {
      throw new Error('Task id or title is required');
    }

    const result = await this._updateLedger(roomId, ledger => {
      const now = new Date().toISOString();

      let existing = null;
      if (id) {
        existing = ledger.tasks.find((t) => t.id === id) || null;
      }
      if (!existing && cleanTitle) {
        existing = ledger.tasks.find((t) => t.title.toLowerCase() === cleanTitle.toLowerCase()) || null;
      }

      let task;
      if (existing) {
        if (cleanTitle) existing.title = cleanTitle;
        existing.status = resolvedStatus;
        if (owner !== undefined) existing.owner = owner;
        if (evidence !== undefined && evidence !== '') existing.evidence = String(evidence);
        existing.updatedAt = now;
        task = { ...existing };
      } else {
        task = {
          id: id || makeId('tsk'),
          title: cleanTitle || id,
          status: resolvedStatus,
          owner: owner ?? null,
          evidence: evidence ? String(evidence) : '',
          createdAt: now,
          updatedAt: now,
        };
        ledger.tasks.push(task);
      }

      if (ledger.tasks.length > MAX_LEDGER_ITEMS) {
        ledger.tasks = ledger.tasks.slice(-MAX_LEDGER_ITEMS);
      }
      ledger.updatedAt = now;

      const digest = formatLedgerSummary(ledger);
      return { task, ledger, summary: digest };
    });
    this.emit('ledger_updated', { roomId, ledger: result.ledger, summary: result.summary });
    return result;
  }

  async recordHandoff(roomId, {
    from,
    to = null,
    summary,
    changedFiles = [],
    testEvidence = '',
    decision = null,
    task = null,
    appendMessage = true,
  } = {}) {
    await this.init();
    const cleanSummary = String(summary || '').trim();
    if (!cleanSummary) {
      throw new Error('Handoff summary is required');
    }
    const cleanFrom = String(from || 'system').trim();
    const cleanTo = to ? String(to).trim() : null;
    const cleanFiles = Array.isArray(changedFiles)
      ? changedFiles.map((f) => String(f).trim()).filter(Boolean)
      : [];
    const cleanEvidence = testEvidence ? String(testEvidence).trim() : '';

    const result = await this._updateLedger(roomId, ledger => {
      const now = new Date().toISOString();

      const handoff = {
        id: makeId('hof'),
        from: cleanFrom,
        to: cleanTo,
        summary: cleanSummary,
        changedFiles: cleanFiles,
        testEvidence: cleanEvidence,
        createdAt: now,
      };
      ledger.handoffs.push(handoff);
      if (ledger.handoffs.length > MAX_LEDGER_ITEMS) {
        ledger.handoffs = ledger.handoffs.slice(-MAX_LEDGER_ITEMS);
      }

      let createdDecision = null;
      if (decision && (decision.title || decision.summary)) {
        createdDecision = {
          id: makeId('dec'),
          title: String(decision.title || decision.summary).trim(),
          summary: String(decision.summary || decision.title).trim(),
          author: String(decision.author || cleanFrom),
          createdAt: now,
        };
        ledger.decisions.push(createdDecision);
        if (ledger.decisions.length > MAX_LEDGER_ITEMS) {
          ledger.decisions = ledger.decisions.slice(-MAX_LEDGER_ITEMS);
        }
      }

      let upsertedTask = null;
      if (task && (task.id || task.title)) {
        const tTitle = typeof task.title === 'string' ? task.title.trim() : '';
        const tStatus = VALID_TASK_STATUSES.has(task.status) ? task.status : 'open';
        let existingTask = task.id
          ? ledger.tasks.find((t) => t.id === task.id)
          : null;
        if (!existingTask && tTitle) {
          existingTask = ledger.tasks.find((t) => t.title.toLowerCase() === tTitle.toLowerCase()) || null;
        }
        if (existingTask) {
          if (tTitle) existingTask.title = tTitle;
          existingTask.status = tStatus;
          if (task.owner !== undefined) existingTask.owner = task.owner;
          if (task.evidence !== undefined && task.evidence !== '') existingTask.evidence = String(task.evidence);
          existingTask.updatedAt = now;
          upsertedTask = { ...existingTask };
        } else {
          upsertedTask = {
            id: task.id || makeId('tsk'),
            title: tTitle || task.id,
            status: tStatus,
            owner: task.owner ?? cleanTo ?? cleanFrom,
            evidence: task.evidence ? String(task.evidence) : cleanEvidence,
            createdAt: now,
            updatedAt: now,
          };
          ledger.tasks.push(upsertedTask);
        }
        if (ledger.tasks.length > MAX_LEDGER_ITEMS) {
          ledger.tasks = ledger.tasks.slice(-MAX_LEDGER_ITEMS);
        }
      }

      ledger.updatedAt = now;

      const digest = formatLedgerSummary(ledger);
      return {
        handoff,
        decision: createdDecision,
        task: upsertedTask,
        ledger,
        summary: digest,
      };
    });

    if (appendMessage) {
      const routeLabel = cleanTo
        ? `${AGENT_DISPLAY_NAMES[cleanFrom] || cleanFrom} -> ${AGENT_DISPLAY_NAMES[cleanTo] || cleanTo}`
        : (AGENT_DISPLAY_NAMES[cleanFrom] || cleanFrom);
      const parts = [`[Handoff · ${routeLabel}] ${cleanSummary}`];
      if (cleanFiles.length > 0) parts.push(`Files: ${cleanFiles.join(', ')}`);
      if (cleanEvidence) parts.push(`Evidence: ${cleanEvidence}`);
      await this.store.appendMessage(roomId, {
        sender: ['agy', 'codex', 'human'].includes(cleanFrom) ? cleanFrom : 'system',
        role: cleanFrom === 'human' ? 'human' : 'system',
        target: cleanTo,
        kind: 'system',
        text: parts.join('\n'),
        meta: { handoffId: result.handoff.id, changedFiles: cleanFiles },
      });
    }

    this.emit('ledger_updated', {
      roomId,
      ledger: result.ledger,
      summary: result.summary,
    });
    return result;
  }

  // A manual MCP read must not acknowledge messages on behalf of the desktop hook.
  async acknowledgeDesktopSync(ctx) {
    return this._updateLedger(ctx.room.id, ledger => {
      ledger.desktopCursors ??= {};
      const current = ledger.desktopCursors[ctx.client];
      if (current && (current.updatedAt > ctx.snapshotAt || current.messageSeq > ctx.totalMessages)) return;
      ledger.desktopCursors[ctx.client] = {
        messageSeq: ctx.totalMessages,
        ledgerUpdatedAt: ctx.ledger.updatedAt,
        updatedAt: ctx.snapshotAt,
      };
    });
  }

  _isPeerOnlySoloMessage(m, clientKey, allMessages = null, index = -1) {
    if (!m || typeof m !== 'object') return false;
    const peer = clientKey === 'codex' ? 'agy' : 'codex';
    // Peer's 1-on-1 desktop chat mirrored into the room does not belong in this agent's desktop chat.
    if (m.meta?.mirrored === true && m.meta?.client === peer) {
      return true;
    }
    // Direct Human -> peer 1-on-1 prompt inside Kilonova (not autonomous/all/self)
    if (m.sender === 'human' && m.target === peer && !m.meta?.autonomousMission) {
      return true;
    }
    // Peer's standalone reply to a Human -> peer solo prompt (not a relay turn, not delegated, not targeting this client/all)
    if (
      m.sender === peer &&
      !m.relayTurn &&
      !m.meta?.delegated &&
      m.target !== clientKey &&
      m.target !== 'all'
    ) {
      if (m.target === 'human') return true;
      if (Array.isArray(allMessages) && index > 0) {
        for (let i = index - 1; i >= 0; i -= 1) {
          const prev = allMessages[i];
          if (prev?.sender === 'human') {
            return prev.target === peer && !prev.meta?.autonomousMission;
          }
        }
      }
    }
    return false;
  }

  _isDesktopSyncDialogue(m, clientKey = null) {
    if (clientKey && this._isPeerOnlySoloMessage(m, clientKey)) return false;
    return Boolean(
      m &&
      ['human', 'agy', 'codex'].includes(m.sender) &&
      (!m.kind || ['chat', 'sync'].includes(m.kind)) &&
      (m.text?.trim() || m.attachments?.length || m.tools?.length) &&
      !isPoisonedSessionReply(m.text) &&
      !/^⚠️?\s*.*执行出错/.test(m.text?.trim() || ''),
    );
  }

  _unseenMessages(messages, cursor, client, desktopSync, includeFullMessages) {
    const start = Math.max(0, Math.min(cursor.messageSeq || 0, messages.length));
    const unseen = messages.slice(start);
    if (includeFullMessages) return unseen;
    return unseen.filter((m, offset) => {
      if (m?.meta?.mirrored === true && m?.meta?.client === client) return false;
      return !desktopSync || !this._isPeerOnlySoloMessage(m, client, messages, start + offset);
    });
  }

  _effectiveDesktopCursor(room, messages, cursor, client) {
    const base = {
      messageSeq: cursor?.messageSeq || 0,
      ledgerUpdatedAt: cursor?.ledgerUpdatedAt || null,
      updatedAt: cursor?.updatedAt || null,
      sharedNativeThread: false,
    };
    if (client !== 'codex') return base;
    const desktopId = room?.sessions?.codex?.desktopId || null;
    const sharesNativeThread = Boolean(
      desktopId
      && roomProviderKey(room, 'codex') === 'codex-cli-default'
      && (room?.sessions?.codex?.relayId === desktopId || room?.sessions?.codex?.workerId === desktopId),
    );
    if (!sharesNativeThread) return base;
    base.sharedNativeThread = true;
    for (let i = messages.length - 1; i >= base.messageSeq; i -= 1) {
      const m = messages[i];
      if (
        m?.sender === 'codex'
        && !m.aborted
        && !m.meta?.mirrored
        && (!m.meta?.providerKey || m.meta.providerKey === 'codex-cli-default')
        && !isPoisonedSessionReply(m.text)
        && !/^⚠️?\s*.*执行出错/.test(m.text?.trim() || '')
      ) {
        base.messageSeq = Math.max(base.messageSeq, i + 1);
        base.updatedAt = base.updatedAt || m.completedAt || m.createdAt || null;
        break;
      }
    }
    return base;
  }

  async getDesktopSyncStatus(roomId) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) return null;

    const [messages, ledger] = await Promise.all([
      this.store.getMessages(roomId), this.store.readLedger(roomId),
    ]);
    const result = {};
    for (const client of ['agy', 'codex']) {
      const rawCursor = ledger?.desktopCursors?.[client] || {};
      const cursor = this._effectiveDesktopCursor(room, messages, rawCursor, client);
      const unseen = this._unseenMessages(messages, cursor, client, true, false);
      const pendingDialogue = unseen.filter((m) => this._isDesktopSyncDialogue(m, client));
      const syncFile = path.resolve(this.store.getRoomDir(roomId), `desktop-sync-${client}.md`);
      let syncFileExists = false;
      try {
        await fs.access(syncFile);
        syncFileExists = true;
      } catch {
        syncFileExists = false;
      }
      result[client] = {
        desktopId: room.sessions?.[client]?.desktopId || null,
        sharedNativeThread: Boolean(cursor.sharedNativeThread),
        pendingCount: pendingDialogue.length,
        totalUnseenCount: unseen.length,
        lastSyncedAt: cursor.updatedAt || null,
        lastSyncedSeq: cursor.messageSeq || 0,
        totalMessages: messages.length,
        syncFile,
        syncFileExists,
      };
    }
    return result;
  }

  async buildDesktopSyncMarkdown(roomId, client = 'agy', { writeFile = true } = {}) {
    await this.init();
    const clientKey = client === 'codex' ? 'codex' : 'agy';
    const ctx = await this.getIncrementalContext(roomId, clientKey, {
      desktopSync: true,
      advanceCursor: false,
      includeDiff: false,
    });

    const formatEntry = (m) => {
      const role = AGENT_DISPLAY_NAMES[m.sender] || m.sender;
      const images = (m.attachments || []).map((a) => a.path || a.name || a.fileName).filter(Boolean);
      const tools = (m.tools || [])
        .slice(-4)
        .map((t) => [t.name, t.status, t.summary].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 90))
        .filter(Boolean);
      const extras = [
        images.length ? `[Attached images: ${images.join(', ')}]` : '',
        tools.length ? `[Tools: ${tools.join(', ')}]` : '',
      ].filter(Boolean).join(' ');
      const body = String(m.text || '').trim();
      return `**${role}** ${[body, extras].filter(Boolean).join(' ')}`.trim();
    };

    const unseenDialogue = (ctx.unseenMessages || []).filter((m) => this._isDesktopSyncDialogue(m, clientKey));
    const recentDialogue = (ctx.recentContext || []).filter((m) => this._isDesktopSyncDialogue(m, clientKey));

    const lines = [
      `# Kilonova · ${ctx.room.name}`,
      `Room: \`${ctx.room.id}\` · Path: \`${ctx.room.projectPath}\` · Snapshot: ${ctx.snapshotAt}`,
      '',
    ];
    if (recentDialogue.length > 0) {
      lines.push('## Recent Context', ...recentDialogue.map(formatEntry), '');
    }
    if (unseenDialogue.length > 0) {
      lines.push(`## Unseen Kilonova Dialogue (${unseenDialogue.length})`, ...unseenDialogue.map(formatEntry), '');
    } else if (recentDialogue.length === 0) {
      lines.push('## Kilonova Dialogue', '（当前暂无可同步的对话记录）', '');
    }
    if ((ctx.decisions || []).length > 0) {
      lines.push('## Decisions', ...ctx.decisions.slice(-6).map((d) => `- **${d.title}** (${d.author}): ${d.summary}`), '');
    }
    if ((ctx.openTasks || []).length > 0) {
      lines.push('## Open Tasks', ...ctx.openTasks.slice(-8).map((t) => `- [${t.status}] ${t.title}${t.owner ? ` (@${t.owner})` : ''}`), '');
    }
    if ((ctx.recentHandoffs || []).length > 0) {
      lines.push('## Recent Handoffs', ...ctx.recentHandoffs.slice(-5).map((h) => `- (${h.from}${h.to ? ` -> ${h.to}` : ''}): ${h.summary}`), '');
    }

    const markdown = lines.join('\n\n').trim() + '\n';
    const dir = this.store.getRoomDir(roomId);
    const syncFile = path.resolve(dir, `desktop-sync-${clientKey}.md`);

    if (writeFile) {
      await fs.mkdir(dir, { recursive: true });
      const temp = `${syncFile}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, markdown, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, syncFile);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
    }

    return {
      client: clientKey,
      roomId: ctx.room.id,
      roomName: ctx.room.name,
      pendingCount: unseenDialogue.length,
      totalUnseenCount: ctx.unseenCount || 0,
      syncFile,
      markdown,
    };
  }

  async getIncrementalContext(roomId, client = 'agy', {
    includeFullMessages = false,
    maxMessages = 10,
    advanceCursor = true,
    includeDiff = true,
    desktopSync = false,
  } = {}) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const clientKey = client === 'codex' ? 'codex' : 'agy';
    const snapshotAt = new Date().toISOString();
    const allMessages = await this.store.getMessages(roomId);
    const leases = await this.listLeases(roomId);
    const recentJobs = await this.listJobs(roomId, { limit: 10 });

    let diff = null;
    if (includeDiff && room.projectPath) {
      try {
        const prevSnap = await this.store.readSyncSnapshot(roomId);
        const report = await inspectWorkspaceDiff(room.projectPath, prevSnap);
        diff = toPublicDiff(report);
      } catch {
        diff = null;
      }
    }

    const ledgerState = await this._updateLedger(roomId, ledger => {
      const cursors = desktopSync ? ledger.desktopCursors : ledger.cursors;
      const rawCursor = { ...(cursors?.[clientKey] || { messageSeq: 0, ledgerUpdatedAt: null, updatedAt: null }) };
      const cursorBefore = desktopSync
        ? this._effectiveDesktopCursor(room, allMessages, rawCursor, clientKey)
        : rawCursor;

      const unseenAll = this._unseenMessages(allMessages, cursorBefore, clientKey, desktopSync, includeFullMessages);
      const unseenCount = unseenAll.length;
      const unseenMessages = includeFullMessages || desktopSync
        ? unseenAll
        : unseenAll.slice(-Math.max(1, maxMessages));

      const prevLedgerTs = cursorBefore.ledgerUpdatedAt || '';
      const hasNewLedger = Boolean(ledger.updatedAt && ledger.updatedAt > prevLedgerTs);
      const hasActiveJobs = recentJobs.some(j => ['running', 'cancelling'].includes(j.status));
      const hasNewJobs = recentJobs.some(
        (j) => (j.completedAt || j.startedAt || '') > prevLedgerTs,
      );
      const hasUpdates = unseenCount > 0 || hasNewLedger || hasActiveJobs || hasNewJobs || leases.length > 0;

      const now = new Date().toISOString();
      let cursorAfter = { ...cursorBefore };
      if (advanceCursor && !desktopSync) {
        cursorAfter = {
          messageSeq: Math.max(cursorBefore.messageSeq, allMessages.length),
          ledgerUpdatedAt: ledger.updatedAt || now,
          updatedAt: now,
        };
        ledger.cursors[clientKey] = cursorAfter;
      }

      return {
        ledger,
        cursorBefore,
        cursorAfter,
        unseenMessages,
        unseenCount,
        hasUpdates,
      };
    }, { readOnly: !advanceCursor || desktopSync });

    const { ledger, cursorBefore, cursorAfter, unseenMessages, unseenCount, hasUpdates } = ledgerState;
    const decisions = ledger.decisions.slice(-15);
    const tasks = ledger.tasks.slice(-20);
    const openTasks = ledger.tasks.filter((t) => t.status !== 'done').slice(-15);
    const recentHandoffs = ledger.handoffs.slice(-10);

    if (desktopSync) {
      return {
        ...ledgerState, room, client: clientKey, snapshotAt, totalMessages: allMessages.length,
        decisions, openTasks, leases, recentHandoffs, recentJobs,
        recentContext: allMessages.slice(0, cursorBefore.messageSeq)
          .filter((m, idx) => m.kind === 'chat'
            && !(m.meta?.mirrored && m.meta.client === clientKey)
            && !this._isPeerOnlySoloMessage(m, clientKey, allMessages, idx)).slice(-8),
      };
    }

    // Format layered markdown digest
    const md = [];
    md.push(`## Kilonova Shared Room: ${room.name} (\`${room.projectPath}\`)`);
    md.push(`Mode: \`${room.roleMode}\` · Permission: \`${room.permissionMode}\` · Client: \`${clientKey}\``);

    if (decisions.length > 0) {
      md.push('\n### Decisions');
      for (const d of decisions.slice(-6)) {
        md.push(`- **${d.title}** (${d.author}): ${d.summary}`);
      }
    }

    if (openTasks.length > 0) {
      md.push('\n### Open Tasks');
      for (const t of openTasks.slice(-8)) {
        md.push(`- [${t.status}] ${t.title}${t.owner ? ` (@${t.owner})` : ''}${t.evidence ? ` — ${t.evidence}` : ''}`);
      }
    }

    if (leases.length > 0) {
      md.push('\n### Active File Leases');
      for (const l of leases) {
        md.push(`- **@${l.agent}**: \`${l.patterns.join('`, `')}\`${l.reason ? ` — ${l.reason}` : ''}`);
      }
    }

    if (recentHandoffs.length > 0) {
      md.push('\n### Recent Handoffs');
      for (const h of recentHandoffs.slice(-5)) {
        const route = h.to ? `${h.from} -> ${h.to}` : h.from;
        const filesNote = h.changedFiles?.length ? ` (${h.changedFiles.slice(0, 5).join(', ')})` : '';
        md.push(`- **${route}**: ${h.summary}${filesNote}`);
      }
    }

    if (recentJobs.length > 0) {
      md.push('\n### Worker Jobs');
      for (const j of recentJobs.slice(0, 5)) {
        md.push(`- \`${j.id}\` [${j.status}] ${j.caller} -> ${j.target} (${j.action})`);
      }
    }

    if (unseenMessages.length > 0) {
      md.push(`\n### Unseen Room Messages (${unseenMessages.length}/${unseenCount})`);
      for (const m of unseenMessages) {
        const snippet = (m.text || '').replace(/\s+/g, ' ').trim().slice(0, 220)
          + (m.attachments?.length ? ` [附带 ${m.attachments.length} 张图片]` : '');
        md.push(`- **${AGENT_DISPLAY_NAMES[m.sender] || m.sender}**: ${snippet}`);
      }
    }

    if (diff?.summary) {
      md.push(`\n### Workspace Diff\n- ${diff.summary}`);
    }

    return {
      room,
      client: clientKey,
      hasUpdates,
      cursorBefore,
      cursorAfter,
      ledger,
      decisions,
      openTasks,
      tasks,
      leases,
      recentHandoffs,
      recentJobs,
      unseenMessages,
      unseenCount,
      totalMessages: allMessages.length,
      diff,
      markdown: md.join('\n'),
    };
  }

  // ---------------------------------------------------------------------------
  // Advisory File Leases
  // ---------------------------------------------------------------------------

  _activeLeases(raw) {
    const now = Date.now();
    return (raw?.leases || []).filter(l => l?.id && Date.parse(l.expiresAt) > now);
  }

  async _updateLeases(roomId, change) {
    let result;
    await this.store.updateRoomJson(roomId, 'leases.json', raw => {
      result = change(this._activeLeases(raw));
      return { version: 1, leases: result.leases };
    });
    this.emit('lease_updated', { roomId, leases: result.leases });
    return result;
  }

  async listLeases(roomId) {
    await this.init();
    const raw = await this.store.readLeases(roomId);
    const leases = this._activeLeases(raw);
    if (leases.length === (raw?.leases?.length || 0)) return leases;
    return (await this._updateLeases(roomId, active => ({ leases: active }))).leases;
  }

  async checkLeaseConflicts(roomId, { agent, paths = [] } = {}) {
    const leases = await this.listLeases(roomId);
    return this._findLeaseConflicts(leases, agent, paths);
  }

  _findLeaseConflicts(leases, agent, patterns) {
    const conflicts = [];
    const cleanPaths = Array.isArray(patterns) ? patterns.filter(Boolean) : [];
    for (const lease of leases) {
      if (agent && lease.agent === agent) continue;
      for (const heldPattern of lease.patterns || []) {
        for (const reqPath of cleanPaths) {
          if (patternsOverlap(heldPattern, reqPath)) {
            conflicts.push({
              lease,
              pattern: heldPattern,
              matchedPath: reqPath,
            });
          }
        }
      }
    }
    return conflicts;
  }

  async claimLease(roomId, {
    agent,
    patterns = [],
    reason = '',
    ttlMs = DEFAULT_LEASE_TTL_MS,
  } = {}) {
    await this.init();
    if (!agent || typeof agent !== 'string') {
      throw new Error('agent is required for lease claim');
    }
    const cleanPatterns = (Array.isArray(patterns) ? patterns : [patterns])
      .map((p) => String(p || '').trim())
      .filter(Boolean);
    if (cleanPatterns.length === 0) {
      throw new Error('At least one file pattern is required');
    }

    const durationMs = Math.max(1000, Math.min(24 * 60 * 60 * 1000, Number(ttlMs) || DEFAULT_LEASE_TTL_MS));

    return this._updateLeases(roomId, active => {
      const conflicts = this._findLeaseConflicts(active, agent, cleanPatterns);

      const now = new Date();
      const lease = {
        id: makeId('lease'),
        roomId,
        agent: agent.trim(),
        patterns: cleanPatterns,
        reason: String(reason || '').trim(),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + durationMs).toISOString(),
      };

      const nextLeases = [...active, lease];
      return { lease, conflicts, leases: nextLeases };
    });
  }

  async releaseLease(roomId, { agent, leaseId } = {}) {
    await this.init();
    return this._updateLeases(roomId, active => {
      const kept = active.filter((l) => {
        if (leaseId) {
          if (l.id !== leaseId) return true;
          if (agent && l.agent !== agent) return true;
          return false;
        }
        if (agent) {
          return l.agent !== agent;
        }
        return true;
      });

      const releasedCount = active.length - kept.length;
      return { releasedCount, leases: kept };
    });
  }

  // ---------------------------------------------------------------------------
  // Async Persistent Worker Job Runner
  // ---------------------------------------------------------------------------

  async _readJobsUnlocked(roomId) {
    const raw = await this.store.readJobs(roomId);
    return Array.isArray(raw?.jobs) ? raw.jobs : [];
  }

  async _saveJob(roomId, job) {
    const incoming = { ...job };
    const saved = await this.store.updateRoomJson(roomId, 'jobs.json', raw => {
      const jobs = raw?.jobs || [];
      const index = jobs.findIndex(j => j.id === incoming.id);
      const prev = jobs[index];
      if (prev && !['running', 'cancelling'].includes(prev.status)) return;
      if (prev?.cancelRequestedAt) {
        incoming.cancelRequestedAt = prev.cancelRequestedAt;
        incoming.status = incoming.completedAt ? 'cancelled' : 'cancelling';
        incoming.error = null;
      }
      if (index < 0) jobs.unshift(incoming);
      else jobs[index] = incoming;
      return { version: 1, jobs: jobs.filter((j, i) => i < MAX_JOBS_STORED || j.id === incoming.id || ['running', 'cancelling'].includes(j.status)) };
    });
    return saved.jobs;
  }

  async listJobs(roomId, { limit = 30 } = {}) {
    await this.init();
    const jobs = await this._readJobsUnlocked(roomId);
    return limit > 0 ? jobs.slice(0, limit) : jobs;
  }

  async getJob(roomId, jobId) {
    await this.init();
    const jobs = await this._readJobsUnlocked(roomId);
    return jobs.find((j) => j.id === jobId) || null;
  }

  async _getOrStartWorkerAdapter(room, target, roleMode, permissionMode) {
    room = await this.store.getRoom(room.id) || room;
    const key = `${room.id}:${target}`;
    const providerKey = roomProviderKey(room, target);
    const provider = await this.providers.resolve(target, room[`${target}ProviderId`]);
    const desiredSessionId = runtimeSessionId(room, target, 'workerId');
    let adapter = this._adapters.get(key);
    if (adapter && (
      (adapter.providerKey !== providerKey || adapter.providerVersion !== provider.updatedAt)
      || (target === 'codex' && providerKey === 'codex-cli-default' && desiredSessionId && adapter.sessionId && adapter.sessionId !== desiredSessionId)
    )) {
      await adapter.dispose();
      this._adapters.delete(key);
      adapter = null;
    }
    if (adapter) {
      if (typeof adapter.updateConfig === 'function') {
        await adapter.updateConfig({
          roleMode,
          permissionMode,
          model: (target === 'agy' ? room.agyModel : room.codexModel) || provider.defaultModel || null,
          reasoningEffort: (target === 'agy' ? room.agyEffort : room.codexEffort) ?? null,
        });
      }
      return adapter;
    }

    const cliInfo = await this.getCliInfo();
    const runtime = await this.providers.runtime(target, room[`${target}ProviderId`]);
    const catalog = provider.mode === 'api' ? await this.testProvider(provider.id, { force: false }) : null;
    const selectedModel = room[`${target}Model`] || provider.defaultModel || null;
    if (selectedModel && catalog?.source === 'remote' && !catalog.models.some(m => m.id === selectedModel)) throw new Error('所选模型不在此 API 来源的模型列表中');
    const options = {
      ...runtime,
      apiProvider: provider.mode === 'api',
      providerModels: catalog?.models || [],
      cwd: room.projectPath,
      binaryPath: cliInfo?.[target]?.path || null,
      sessionId: desiredSessionId,
      roleMode,
      permissionMode,
      model: selectedModel,
      reasoningEffort: target === 'agy' ? room.agyEffort : room.codexEffort,
      roomName: room.name,
    };

    const factory = this.adapterFactories?.[target];
    adapter = factory
      ? await factory(options)
      : await defaultAdapterFactory(target, options);
    adapter.providerKey = providerKey;
    adapter.providerVersion = provider.updatedAt;
    if (target === 'agy' && provider.mode === 'cli' && !options.sessionId) {
      adapter.bootstrapDesktopId = room.sessions?.agy?.desktopId;
    }

    this.protectAdapter(adapter, provider);
    // Prevent Node EventEmitter from crashing on non-fatal adapter notices (e.g. thread resume fallback).
    adapter.on('error', () => {});

    let startRes;
    try {
      startRes = await adapter.start();
    } catch (err) {
      await adapter.dispose?.().catch(() => {});
      throw err;
    }

    if (startRes?.sessionId) {
      await this.store.updateRuntimeSession(room.id, target, 'workerId', startRes.sessionId, {
        providerKey,
        replacedThreadId: adapter.replacedThreadId,
      });
    }

    this._adapters.set(key, adapter);
    return adapter;
  }

  async startJob(roomId, {
    caller = 'human',
    target = 'codex',
    action = 'implement',
    prompt,
    files = [],
    acceptanceCriteria = [],
    permissionMode = null,
    async: runAsync = false,
    timeoutMs = DEFAULT_JOB_MAX_TIMEOUT_MS,
    idleTimeoutMs = undefined,
  } = {}) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    if (target !== 'agy' && target !== 'codex') {
      throw new Error(`Invalid job target: ${target}`);
    }
    const cleanAction = VALID_JOB_ACTIONS.has(action) ? action : 'ask';
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw new Error('Job prompt is required');
    }

    const effectivePerm = permissionMode === 'full-auto' || permissionMode === 'sandbox-approve'
      ? permissionMode
      : room.permissionMode;
    const effectiveRole = getActionRoleMode(cleanAction, room.roleMode, target);
    const cleanFiles = Array.isArray(files) ? files.map((f) => String(f).trim()).filter(Boolean) : [];
    const cleanCriteria = Array.isArray(acceptanceCriteria)
      ? acceptanceCriteria.map((c) => String(c).trim()).filter(Boolean)
      : [];

    const job = {
      id: makeId('job'),
      roomId,
      caller: String(caller || 'human'),
      target,
      action: cleanAction,
      status: 'running',
      prompt: cleanPrompt,
      files: cleanFiles,
      acceptanceCriteria: cleanCriteria,
      permissionMode: effectivePerm,
      output: '',
      thought: '',
      tools: [],
      changedFiles: [],
      sessionId: runtimeSessionId(room, target, 'workerId'),
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
    };

    const initialJobs = await this._saveJob(roomId, job);
    const requestMessage = await this.store.appendMessage(roomId, {
      sender: ['agy', 'codex', 'human'].includes(job.caller) ? job.caller : 'system',
      role: job.caller === 'human' ? 'human' : getEffectiveRole(room.roleMode, job.caller),
      target,
      kind: 'chat',
      text: cleanPrompt,
      meta: {
        jobId: job.id,
        action: cleanAction,
        delegated: true,
        direction: 'request',
        files: cleanFiles,
        acceptanceCriteria: cleanCriteria,
      },
      createdAt: job.startedAt,
      completedAt: job.startedAt,
    });
    this.emit('job_updated', { roomId, job: { ...job }, jobs: initialJobs });

    const runState = {
      roomId,
      target,
      job,
      cancelled: false,
      adapter: null,
      timer: null,
      idleTimer: null,
      flushTimer: null,
      flushInProgress: false,
      lastFlushAt: 0,
      activeMessage: {
        id: `live_${job.id}`,
        roomId,
        turnId: null,
        sender: target,
        role: effectiveRole,
        target: job.caller,
        kind: 'chat',
        text: '',
        thought: '',
        tools: [],
        status: 'streaming',
        meta: {
          jobId: job.id,
          action: cleanAction,
          caller: job.caller,
          delegated: true,
          direction: 'response',
        },
        createdAt: job.startedAt,
        completedAt: null,
      },
      promise: null,
    };

    const jobsFile = path.join(this.store.getRoomDir(roomId), 'jobs.json');
    let jobsSignature;
    let checkingCancel = false;
    const checkCancellation = async () => {
      if (checkingCancel || runState.cancelled) return;
      checkingCancel = true;
      try {
        // Progress logs can be large. Only parse jobs.json after a replacement.
        const stat = await fs.stat(jobsFile);
        const signature = [stat.ino, stat.mtimeMs, stat.size].join(':');
        if (signature === jobsSignature) return;
        const saved = await this.getJob(roomId, job.id);
        if (saved) jobsSignature = signature;
        if (saved?.cancelRequestedAt && this._runningJobs.get(job.id) === runState) {
          await this._interruptWorker(runState);
        }
      } finally { checkingCancel = false; }
    };

    const execute = async () => {
      let turnId = makeId('jturn');
      let onText;
      let onThought;
      let onTool;
      let onSession;
      let onApproval;
      let continuity;
      let releaseCodexWriter = null;

      const flushLiveProgress = async () => {
        if (runState.flushInProgress || this._runningJobs.get(job.id) !== runState) return;
        runState.flushInProgress = true;
        runState.lastFlushAt = Date.now();
        try {
          const jobs = await this._saveJob(roomId, job);
          this.emit('job_updated', { roomId, job: jobs.find(j => j.id === job.id), jobs });
        } catch {
          // The final job save remains authoritative if a throttled progress flush fails.
        } finally {
          runState.flushInProgress = false;
        }
      };

      const scheduleLiveProgressFlush = () => {
        if (runState.flushTimer || this._runningJobs.get(job.id) !== runState) return;
        const elapsed = Date.now() - runState.lastFlushAt;
        runState.flushTimer = setTimeout(() => {
          runState.flushTimer = null;
          flushLiveProgress().catch(() => {});
        }, Math.max(0, 1500 - elapsed));
        runState.flushTimer.unref?.();
      };

      try {
        const { ledger } = await this.getLedger(roomId);
        const leases = await this.listLeases(roomId);
        const { systemContext, text } = buildWorkerPrompts({
          room,
          caller: job.caller,
          target,
          action: cleanAction,
          prompt: cleanPrompt,
          files: cleanFiles,
          acceptanceCriteria: cleanCriteria,
          ledger,
          leases,
        });

        const latestRoom = await this.store.getRoom(roomId) || room;
        if (target === 'codex' && roomProviderKey(latestRoom, 'codex') === 'codex-cli-default') {
          releaseCodexWriter = await this._claimCodexWriter(roomId, 'worker');
        }
        const adapter = await this._getOrStartWorkerAdapter(latestRoom, target, effectiveRole, effectivePerm);
        runState.adapter = adapter;
        await checkCancellation();
        runState.cancelTimer = setInterval(() => checkCancellation().catch(() => {}), 250);
        const currentRoom = await this.store.getRoom(roomId);
        const carryHistory = usesProviderHistory(currentRoom, target);
        const saved = getProviderSession(currentRoom, target, 'workerId');
        const checkpoint = saved?.id === adapter.sessionId ? saved?.checkpoint : null;
        const messages = carryHistory || adapter.bootstrapDesktopId ? await this.store.getMessages(roomId) : [];
        const desktop = await readDesktopContext(adapter.bootstrapDesktopId, messages);
        adapter.bootstrapDesktopId = null;
        const history = carryHistory ? getProviderHistory(messages, checkpoint, requestMessage.id) : [];
        const saveSession = (id) => this.store.updateRuntimeSession(roomId, target, 'workerId', id, { providerKey: adapter.providerKey });

        if (runState.cancelled) {
          throw new Error('Job cancelled before start');
        }

        const effectiveMaxTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
        const effectiveIdleTimeoutMs = idleTimeoutMs !== undefined
          ? (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : 0)
          : (effectiveMaxTimeoutMs > 0 ? Math.min(effectiveMaxTimeoutMs, DEFAULT_JOB_IDLE_TIMEOUT_MS) : 0);

        let timedOut = false;
        let timeoutReason = null;

        const clearAllTimers = () => {
          if (runState.timer) {
            clearTimeout(runState.timer);
            runState.timer = null;
          }
          if (runState.idleTimer) {
            clearTimeout(runState.idleTimer);
            runState.idleTimer = null;
          }
        };

        const triggerTimeout = (reason) => {
          if (timedOut || runState.cancelled) return;
          timedOut = true;
          timeoutReason = reason;
          clearAllTimers();
          adapter.interrupt?.().catch(() => {});
        };

        const resetIdleTimer = () => {
          if (runState.idleTimer) {
            clearTimeout(runState.idleTimer);
            runState.idleTimer = null;
          }
          if (effectiveIdleTimeoutMs > 0 && !timedOut && !runState.cancelled) {
            runState.idleTimer = setTimeout(() => {
              triggerTimeout(`Job timed out after ${effectiveIdleTimeoutMs}ms of inactivity`);
            }, effectiveIdleTimeoutMs);
            runState.idleTimer.unref?.();
          }
        };

        onText = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
          resetIdleTimer();
          if (typeof ev.delta === 'string') job.output += ev.delta;
          runState.activeMessage.turnId = turnId;
          runState.activeMessage.text = job.output;
          scheduleLiveProgressFlush();
        };
        onThought = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
          resetIdleTimer();
          if (typeof ev.delta === 'string') job.thought += ev.delta;
          runState.activeMessage.turnId = turnId;
          runState.activeMessage.thought = job.thought;
          scheduleLiveProgressFlush();
        };
        onTool = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
          resetIdleTimer();
          const toolId = ev.toolId || makeId('tool');
          const entry = {
            toolId,
            name: ev.name || 'tool',
            status: ev.status || 'running',
            summary: ev.summary || ev.name || '',
            detail: ev.detail ?? null,
          };
          const idx = job.tools.findIndex((t) => t.toolId === toolId);
          if (idx >= 0) job.tools[idx] = { ...job.tools[idx], ...entry };
          else job.tools.push(entry);
          runState.activeMessage.turnId = turnId;
          runState.activeMessage.tools = job.tools.map((tool) => ({ ...tool }));
          scheduleLiveProgressFlush();
        };
        onSession = (ev = {}) => {
          if (ev.sessionId) {
            job.sessionId = ev.sessionId;
            saveSession(ev.sessionId).catch(() => {});
          }
        };
        onApproval = (ev = {}) => {
          resetIdleTimer();
          if (this.listenerCount('approval_request') > 0) {
            this.emit('approval_request', { ...ev, roomId, jobId: job.id });
          } else if (ev.approvalId && typeof adapter.respondApproval === 'function') {
            // Headless background job with no interactive approval UI: auto-deny safely instead of hanging.
            adapter.respondApproval(ev.approvalId, 'deny').catch(() => {});
          }
        };

        let activeAdapter = adapter;
        let activeCarryHistory = carryHistory;
        const bindWorkerEvents = (ad) => {
          ad.on('text_delta', onText);
          ad.on('thought_delta', onThought);
          ad.on('tool_event', onTool);
          ad.on('session_info', onSession);
          ad.on('approval_request', onApproval);
        };
        const unbindWorkerEvents = (ad) => {
          if (!ad) return;
          ad.off('text_delta', onText);
          ad.off('thought_delta', onThought);
          ad.off('tool_event', onTool);
          ad.off('session_info', onSession);
          ad.off('approval_request', onApproval);
        };

        bindWorkerEvents(activeAdapter);

        if (effectiveMaxTimeoutMs > 0) {
          runState.timer = setTimeout(() => {
            triggerTimeout(`Job timed out after ${effectiveMaxTimeoutMs}ms max runtime`);
          }, effectiveMaxTimeoutMs);
          runState.timer.unref?.();
        }
        resetIdleTimer();

        const send = (prompt, records = []) => sendRecoverableTurn(activeAdapter, {
          turnId, text: prompt, systemContext,
          attachments: [...new Map(records.flatMap(m => m.attachments || []).map(att => [att.id, att])).values()].slice(-MAX_MESSAGE_ATTACHMENTS),
        }, () => job.output);
        const prior = activeCarryHistory ? buildProviderHistory(history, ledger, room.language) : '';
        let res = {};
        let primaryErr = null;
        try {
          res = await send([desktop, prior, text].filter(Boolean).join('\n\n'), history);
        } catch (sendErr) {
          primaryErr = sendErr;
        }

        const quotaReason = primaryErr?.message || res?.error || res?.poisonedReason || '';
        const freshRoomForFailover = await this.store.getRoom(roomId) || currentRoom || room;
        const curProvKey = roomProviderKey(freshRoomForFailover, target);
        const fbId = freshRoomForFailover[`${target}FallbackProviderId`];
        if (
          !runState.cancelled
          && !timedOut
          && !res?.aborted
          && quotaReason
          && isQuotaOrRateLimitError(quotaReason)
          && fbId
          && fbId !== curProvKey
        ) {
          const fbProvider = await this.providers.resolve(target, fbId).catch(() => null);
          if (fbProvider) {
            unbindWorkerEvents(activeAdapter);
            await activeAdapter?.dispose?.().catch(() => {});
            this._adapters.delete(`${roomId}:${target}`);
            if (target === 'codex' && releaseCodexWriter && fbProvider.mode !== 'cli') {
              await releaseCodexWriter();
              releaseCodexWriter = null;
            } else if (target === 'codex' && !releaseCodexWriter && fbProvider.mode === 'cli') {
              releaseCodexWriter = await this._claimCodexWriter(roomId, 'worker');
            }
            const nextModel = fbProvider.defaultModel || null;
            const switchedRoom = await this.store.updateRoom(roomId, {
              [`${target}ProviderId`]: fbProvider.id,
              [`${target}Model`]: nextModel,
            });
            this.emit('room_updated', { roomId, room: switchedRoom });
            const reasonShort = String(quotaReason).replace(/\s+/g, ' ').trim().slice(0, 140);
            await this.store.appendMessage(roomId, {
              sender: 'system',
              role: 'system',
              target,
              kind: 'system',
              text: `⚡ ${AGENT_DISPLAY_NAMES[target]} 当前来源触发额度或限流（${reasonShort}），已自动切换至备用来源「${fbProvider.name}」并无缝续跑委托任务。`,
              meta: {
                reason: 'quota_auto_failover',
                agent: target,
                jobId: job.id,
                fromProviderId: curProvKey,
                toProviderId: fbProvider.id,
                toProviderName: fbProvider.name,
              },
            });
            activeAdapter = await this._getOrStartWorkerAdapter(switchedRoom || freshRoomForFailover, target, effectiveRole, effectivePerm);
            runState.adapter = activeAdapter;
            bindWorkerEvents(activeAdapter);
            activeCarryHistory = usesProviderHistory(switchedRoom || freshRoomForFailover, target);
            primaryErr = null;
            res = {};
            turnId = makeId('jturn');
            Object.assign(job, { output: '', thought: '', tools: [] });
            Object.assign(runState.activeMessage, { turnId, text: '', thought: '', tools: [] });
            scheduleLiveProgressFlush();
            const allMsgs = await this.store.getMessages(roomId);
            const replay = getProviderHistory(allMsgs, null, requestMessage.id);
            const fbContext = buildProviderHistory(replay, ledger, room.language);
            if (!runState.cancelled && !timedOut) {
              res = await send([fbContext, text].filter(Boolean).join('\n\n'), replay);
            }
          }
        }
        if (primaryErr) throw primaryErr;

        if (res.poisonedReason && !res.aborted && !runState.cancelled && !timedOut && activeAdapter.resetSession) {
          if (activeCarryHistory && !checkpoint) throw new Error(`当前来源无法载入房间上下文：${res.poisonedReason}`);
          const next = await activeAdapter.resetSession();
          job.sessionId = next?.sessionId || activeAdapter.sessionId;
          await this.store.updateRuntimeSession(roomId, target, 'workerId', job.sessionId, { providerKey: activeAdapter.providerKey });
          turnId = makeId('jturn');
          Object.assign(job, { output: '', thought: '', tools: [] });
          Object.assign(runState.activeMessage, { turnId, text: '', thought: '', tools: [] });
          scheduleLiveProgressFlush();
          const allMsgs = messages.length ? messages : await this.store.getMessages(roomId);
          const replay = activeCarryHistory ? getProviderHistory(allMsgs, null, requestMessage.id) : null;
          const context = replay ? buildProviderHistory(replay, ledger, room.language) : buildSessionRecoveryContext({
            messages: await this.store.getMessages(roomId), ledger,
            excludeMessageId: requestMessage.id, language: room.language,
          });
          res = runState.cancelled || timedOut ? { aborted: true } : await send(context + '\n\n' + text, replay || []);
        }
        if (timedOut) throw new Error(timeoutReason);
        if (!runState.cancelled && !res.aborted && (res.error || res.poisonedReason)) {
          throw new Error(res.error || res.poisonedReason);
        }
        clearAllTimers();

        if (typeof res.text === 'string' && res.text.length > job.output.length) {
          job.output = res.text;
        }
        runState.activeMessage.text = job.output;
        runState.activeMessage.thought = job.thought;
        runState.activeMessage.tools = job.tools.map((tool) => ({ ...tool }));
        if (res.sessionId) {
          job.sessionId = res.sessionId;
          await this.store.updateRuntimeSession(roomId, target, 'workerId', res.sessionId, { providerKey: activeAdapter.providerKey });
        }

        // Capture workspace changed files after execution
        try {
          const prevSnap = await this.store.readSyncSnapshot(roomId);
          const diffReport = await inspectWorkspaceDiff(room.projectPath, prevSnap);
          job.changedFiles = diffReport.files.map((f) => f.path);
        } catch {
          job.changedFiles = [];
        }

        if (runState.cancelled || res.aborted) {
          job.status = timedOut ? 'error' : 'cancelled';
          job.error = timedOut ? (timeoutReason || `Job timed out after ${effectiveMaxTimeoutMs}ms`) : null;
        } else {
          job.status = 'done';
          if (activeCarryHistory) continuity = {
            id: res.sessionId || activeAdapter.sessionId, providerKey: activeAdapter.providerKey,
            throughId: messages.at(-1)?.id,
          };
        }
      } catch (err) {
        if (runState.cancelled) {
          job.status = 'cancelled';
          job.error = null;
        } else {
          job.status = 'error';
          job.error = err?.message || 'Worker job failed';
        }
      } finally {
        if (runState.timer) {
          clearTimeout(runState.timer);
          runState.timer = null;
        }
        if (runState.idleTimer) {
          clearTimeout(runState.idleTimer);
          runState.idleTimer = null;
        }
        if (runState.flushTimer) {
          clearTimeout(runState.flushTimer);
          runState.flushTimer = null;
        }
        if (runState.adapter) {
          if (onText) runState.adapter.off('text_delta', onText);
          if (onThought) runState.adapter.off('thought_delta', onThought);
          if (onTool) runState.adapter.off('tool_event', onTool);
          if (onSession) runState.adapter.off('session_info', onSession);
          if (onApproval) runState.adapter.off('approval_request', onApproval);
        }
        job.completedAt = new Date().toISOString();
        clearInterval(runState.cancelTimer);
        this._runningJobs.delete(job.id);
        await releaseCodexWriter?.();
      }

      const updatedJobs = await this._saveJob(roomId, job);
      Object.assign(job, updatedJobs.find(j => j.id === job.id));
      this.emit('job_updated', { roomId, job: { ...job }, jobs: updatedJobs });

      // Persist completion summary into room messages + ledger handoff so all clients stay aligned
      if (job.status === 'done') {
        const snippet = (job.output || '').trim();
        const reply = await this.store.appendMessage(roomId, {
          sender: target,
          role: effectiveRole,
          target: job.caller,
          kind: 'chat',
          text: snippet || `[${cleanAction}] \u4efb\u52a1\u5df2\u5b8c\u6210\u3002`,
          thought: job.thought,
          tools: job.tools,
          meta: { jobId: job.id, action: cleanAction, caller: job.caller, delegated: true, direction: 'response' },
        });
        if (continuity?.id) {
          await this.store.updateRuntimeSession(roomId, target, 'workerId', continuity.id, {
            providerKey: continuity.providerKey, checkpoint: { throughId: continuity.throughId, replyId: reply.id },
          });
        }
        if (
          target === 'codex'
          && (continuity?.providerKey || roomProviderKey(room, 'codex')) === 'codex-cli-default'
          && runState.adapter?.sessionId
          && runState.adapter.sessionId === (await this.store.getRoom(roomId))?.sessions?.codex?.desktopId
        ) {
          const allAfter = await this.store.getMessages(roomId);
          await this._updateLedger(roomId, (ledger) => {
            ledger.desktopCursors ??= {};
            const cur = ledger.desktopCursors.codex || {};
            ledger.desktopCursors.codex = {
              messageSeq: Math.max(cur.messageSeq || 0, allAfter.length),
              ledgerUpdatedAt: ledger.updatedAt || reply.completedAt || new Date().toISOString(),
              updatedAt: reply.completedAt || new Date().toISOString(),
            };
          });
        }
        await this.recordHandoff(roomId, {
          from: target,
          to: job.caller,
          summary: `[${cleanAction}] ${(snippet.replace(/\s+/g, ' ').slice(0, 220)) || 'Completed'}`,
          changedFiles: job.changedFiles,
          appendMessage: false,
        });
      } else {
        const trimmedOutput = (job.output || '').trim();
        const statusNote = job.error
          || (job.status === 'cancelled' ? '任务已中断（以上为中断前已生成的内容）' : '任务异常结束');
        const messageText = trimmedOutput
          ? `${trimmedOutput}\n\n---\n> ⚠️ ${statusNote}`
          : (job.error || (job.status === 'cancelled' ? '[已取消委托任务]' : '[委托任务失败]'));
        await this.store.appendMessage(roomId, {
          sender: target,
          role: effectiveRole,
          target: job.caller,
          kind: trimmedOutput ? 'chat' : (job.status === 'error' ? 'error' : 'chat'),
          aborted: job.status === 'cancelled',
          text: messageText,
          thought: job.thought,
          tools: job.tools,
          meta: {
            jobId: job.id,
            action: cleanAction,
            caller: job.caller,
            delegated: true,
            direction: 'response',
            status: job.status,
            error: job.error || null,
            partial: Boolean(trimmedOutput),
          },
        });
        if (trimmedOutput) {
          await this.recordHandoff(roomId, {
            from: target,
            to: job.caller,
            summary: `[${cleanAction} · ${job.status}] ${trimmedOutput.replace(/\s+/g, ' ').slice(0, 220)}`,
            changedFiles: job.changedFiles,
            appendMessage: false,
          });
        }
      }

      return { ...job };
    };

    runState.promise = execute();
    this._runningJobs.set(job.id, runState);

    if (runAsync) {
      // Prevent unhandled rejection if caller polls instead of awaiting
      runState.promise.catch(() => {});
      return { job: { ...job } };
    }

    const finished = await runState.promise;
    return { job: finished };
  }

  async waitForJob(jobId) {
    const state = this._runningJobs.get(jobId);
    if (!state) return null;
    return state.promise;
  }

  async _interruptWorker(state) {
    if (state.cancelled) return;
    state.cancelled = true;
    clearTimeout(state.timer);
    clearTimeout(state.idleTimer);
    clearTimeout(state.flushTimer);
    try { await state.adapter?.interrupt?.(); }
    catch { /* Wait for sendTurn to settle before confirming cancellation. */ }
  }

  async cancelJob(roomId, jobId) {
    await this.init();
    const state = this._runningJobs.get(jobId);
    if (state?.roomId === roomId) {
      await this._interruptWorker(state);
      return state.promise;
    }

    // Only the execution owner can confirm that the turn has stopped.
    const saved = await this.store.updateRoomJson(roomId, 'jobs.json', raw => {
      const job = raw?.jobs?.find(j => j.id === jobId);
      if (job?.status !== 'running') return;
      job.cancelRequestedAt = new Date().toISOString();
      job.status = 'cancelling';
      return raw;
    });
    const job = saved?.jobs?.find(j => j.id === jobId);
    if (job?.status === 'cancelling') this.emit('job_updated', { roomId, job, jobs: saved.jobs });
    return job || null;
  }

  // ---------------------------------------------------------------------------
  // Autonomous Dual-Star Collaboration & Live Room Control (v1.0)
  // ---------------------------------------------------------------------------

  async listRooms() {
    return this.orchestrator.listRooms(this._runningJobs.values());
  }

  async getLiveRoomState(roomId, { limit = 40 } = {}) {
    await this.init();
    const activeSession = this.orchestrator.getActiveSession(roomId);
    const sessionSnapshot = activeSession ? await activeSession.getLiveSnapshot({ limit, separateActive: true }) : null;
    const room = await this.store.getRoom(roomId);
    if (!room) return null;

    const page = sessionSnapshot ? null : await this.store.getMessagesPage(roomId, { limit });
    const recentMessages = sessionSnapshot?.recentMessages ?? page.messages;
    const status = sessionSnapshot?.status || {
        activeAgent: null,
        turnCount: 0,
        relayActive: false,
        maxRelayTurns: room.maxRelayTurns,
        queueLength: 0,
        queueLengths: { agy: 0, codex: 0 },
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
    };

    const activeMessages = sessionSnapshot?.activeMessages || [];
    for (const agent of ['agy', 'codex']) {
      const worker = this._adapters.get(`${roomId}:${agent}`);
      if (!status[agent + 'Status']?.ready && worker?.providerKey === roomProviderKey(room, agent) && worker.getStatus) {
        status[agent + 'Status'] = worker.getStatus();
      }
    }
    const diskJobs = await this.listJobs(roomId, { limit: 0 });
    for (const state of this._runningJobs.values()) {
      if (state.roomId !== roomId || state.job.status !== 'running') continue;
      activeMessages.push({ ...state.activeMessage, tools: structuredClone(state.activeMessage.tools) });
    }
    const now = Date.now();
    for (const diskJob of diskJobs) {
      const age = now - Date.parse(diskJob.startedAt);
      if (!['running', 'cancelling'].includes(diskJob.status) || !(age >= 0 && age <= 15 * 60 * 1000)) continue;
      if (activeMessages.some(m => m.meta?.jobId === diskJob.id || m.id === 'live_' + diskJob.id)) continue;
      activeMessages.push({
        id: `live_${diskJob.id}`,
        roomId,
        turnId: null,
        sender: diskJob.target,
        role: getActionRoleMode(diskJob.action, room.roleMode, diskJob.target),
        target: diskJob.caller,
        kind: 'chat',
        text: diskJob.output || '',
        thought: diskJob.thought || '',
        tools: (diskJob.tools || []).map((tool) => ({ ...tool })),
        status: 'streaming',
        meta: {
          jobId: diskJob.id,
          action: diskJob.action,
          caller: diskJob.caller,
          delegated: true,
          direction: 'response',
        },
        createdAt: diskJob.startedAt,
        completedAt: null,
      });
    }
    status.activeAgents = ['agy', 'codex'].filter(agent => activeMessages.some(m => m.sender === agent));
    status.activeAgent = activeMessages[0]?.sender || null;
    for (const agent of status.activeAgents) {
      const key = agent + 'Status';
      status[key] = { ...status[key], busy: true, ready: true };
    }
    return {
      room, status, activeMessages,
      hasMoreMessages: sessionSnapshot?.hasMoreMessages ?? page.hasMore,
      historyCursor: sessionSnapshot?.historyCursor ?? page.nextCursor,
      activeMessage: activeMessages[0] || null,
      pendingApprovals: sessionSnapshot?.pendingApprovals || [],
      recentMessages,
    };
  }

  async collaborate(roomId, {
    goal = '',
    target = 'auto',
    mode = 'queue',
    interruptTarget = null,
    maxRelayTurns,
    images = [],
  } = {}) {
    await this.init();
    const cleanGoal = typeof goal === 'string' ? goal.trim() : '';
    if (!cleanGoal && (!Array.isArray(images) || !images.length)) {
      throw new Error('Collaboration goal or images is required');
    }

    const session = await this.orchestrator.getOrCreateSession(roomId);
    if (!session) {
      throw new Error(`Room not found: ${roomId}`);
    }

    if (maxRelayTurns !== undefined) {
      await session.updateRoomConfig({ maxRelayTurns });
    }

    const resolvedTarget = target || 'auto';
    const userMessage = await session.postHumanMessage({
      text: cleanGoal,
      images,
      target: resolvedTarget,
      interruptTarget,
      mode: mode === 'interrupt' ? 'interrupt' : 'queue',
      autonomousMission: resolvedTarget === 'auto',
    });

    const liveState = await this.getLiveRoomState(roomId);
    return {
      started: true,
      room: { ...session.room },
      userMessage,
      liveState,
    };
  }

  async interruptRoom(roomId, opts = {}) {
    const target = typeof opts === 'string' ? opts : opts.target ?? 'all';
    if (!['agy', 'codex', 'all'].includes(target)) throw new Error('Invalid interrupt target: ' + target);
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const activeSession = this.orchestrator.getActiveSession(roomId);
    const jobs = await this.listJobs(roomId, { limit: 0 });
    const ids = new Set(jobs.filter(job => job.status === 'running'
      && (target === 'all' || job.target === target)).map(job => job.id));
    for (const state of this._runningJobs.values()) {
      if (state.roomId === roomId && (target === 'all' || state.target === target)) ids.add(state.job.id);
    }
    await Promise.all([
      activeSession?.interrupt({ target }),
      ...Array.from(ids, id => this.cancelJob(roomId, id)),
    ]);

    const liveState = await this.getLiveRoomState(roomId);
    return {
      interrupted: true,
      liveState,
    };
  }

  async respondRoomApproval(roomId, approvalId, decision) {
    await this.init();
    if (decision !== 'allow' && decision !== 'deny') {
      throw new Error(`Invalid decision: ${decision}`);
    }
    if (!approvalId) {
      throw new Error('approvalId is required');
    }

    const activeSession = this.orchestrator.getActiveSession(roomId);
    if (!activeSession) {
      throw new Error(`No active session or pending approval for room: ${roomId}`);
    }

    const resolved = await activeSession.respondApproval(approvalId, decision);
    if (!resolved) {
      throw new Error(`Pending approval not found: ${approvalId}`);
    }

    const liveState = await this.getLiveRoomState(roomId);
    return {
      approvalId,
      decision,
      resolved,
      liveState,
    };
  }

  protectAdapter(adapter, provider) {
    const secrets = [provider.apiKey, process.env[provider.apiKeyEnv]].filter(Boolean);
    if (!secrets.length) return;
    const emit = adapter.emit.bind(adapter);
    adapter.emit = (name, ...args) => emit(name, ...args.map(v => redactSecrets(v, secrets)));
    for (const method of ['start', 'sendTurn', 'updateConfig', 'resetSession']) {
      if (!adapter[method]) continue;
      const original = adapter[method].bind(adapter);
      adapter[method] = async (...args) => { try { return redactSecrets(await original(...args), secrets); } catch (e) { throw new Error(redactSecrets(e.message, secrets)); } };
    }
  }
  async listProviders(options) { return this.providers.list(options); }
  async saveProvider(input) {
    if (input.id) this._providerCatalogs.delete(input.id);
    const saved = input.id ? await this.providers.update(input.id, input) : await this.providers.create(input);
    if (input.id) for (const room of await this.store.listRooms()) {
      if (room[`${saved.agent}ProviderId`] === saved.id) await this._resetProviderAdapter(room.id, saved.agent);
    }
    return saved;
  }
  async getRoomDiff(roomId) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const activeSession = this.orchestrator.getActiveSession(roomId);
    if (activeSession && typeof activeSession.getDiff === 'function') {
      return activeSession.getDiff();
    }
    const prevSnapshot = await this.store.readSyncSnapshot(roomId);
    const report = await inspectWorkspaceDiff(room.projectPath, prevSnapshot);
    return toPublicDiff(report);
  }

  async deleteProvider(id) {
    const provider = await this.providers.getRaw(id);
    await this.providers.delete(id);
    this._providerCatalogs.delete(id);
    for (const room of await this.store.listRooms()) {
      const clearPatch = {};
      if (room[`${provider.agent}ProviderId`] === id) clearPatch[`${provider.agent}ProviderId`] = null;
      if (room[`${provider.agent}FallbackProviderId`] === id) clearPatch[`${provider.agent}FallbackProviderId`] = null;
      if (Object.keys(clearPatch).length > 0) await this.updateRoom(room.id, clearPatch);
    }
  }
  getPaneProviderCatalog(id) {
    const cached = this._providerCatalogs.get(id);
    if (!cached || Date.now() - cached.at >= 60000) {
      this.testProvider(id, { force: false }).catch(() => {});
    }
    return cached?.result ?? { status: 'unprobed', models: [], error: null };
  }
  async testProvider(id, options = {}) {
    const provider = await this.providers.getRaw(id);
    if (!provider) throw new Error('Provider not found');
    const cached = this._providerCatalogs.get(id);
    if (options.force === false && cached && Date.now() - cached.at < 60000) return cached.promise;
    const promise = probeProviderModels(provider, { ...options, providerStore: this.providers });
    const entry = { at: Date.now(), promise, result: cached?.result };
    this._providerCatalogs.set(id, entry);
    entry.result = await promise;
    return entry.result;
  }
  async _resetProviderAdapter(roomId, agent, { relay = true } = {}) {
    const session = relay && this.orchestrator.getActiveSession(roomId);
    if (session) await session.resetProviderAdapter(agent);
    const key = `${roomId}:${agent}`;
    const worker = this._adapters.get(key);
    if (worker) { await worker.interrupt?.(); await worker.dispose(); this._adapters.delete(key); }
  }
  async updateRoom(roomId, patch = {}) {
    await this.init();
    const before = await this.store.getRoom(roomId);
    for (const agent of ['agy', 'codex']) {
      if (patch[`${agent}ProviderId`] !== undefined) {
        await this.providers.resolve(agent, patch[`${agent}ProviderId`]);
        if (before && roomProviderKey(before, agent) !== roomProviderKey({ ...before, ...patch }, agent)) {
          await this._resetProviderAdapter(roomId, agent, { relay: false });
          patch = { ...patch, [`${agent}Model`]: patch[`${agent}Model`] ?? null };
        }
      }
      if (patch[`${agent}FallbackProviderId`]) {
        await this.providers.resolve(agent, patch[`${agent}FallbackProviderId`]);
      }
    }
    const activeSession = this.orchestrator.getActiveSession(roomId);
    const updated = activeSession
      ? await activeSession.updateRoomConfig(patch)
      : await this.store.updateRoom(roomId, patch);

    if (!updated) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const agyDesktopId = updated.sessions?.agy?.desktopId || null;
    const codexDesktopId = updated.sessions?.codex?.desktopId || null;
    const titleSync = {
      agy: agyDesktopId ? 'unavailable' : 'unbound',
      codex: codexDesktopId ? 'pending' : 'unbound',
    };
    if (updated.name) {
      const agyHostCache = agyDesktopId && !(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN)
        ? await readAgyHostCache(this.dataDir)
        : null;
      const hasAgyLs = Boolean(
        (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN)
        || (agyHostCache?.lsAddress && agyHostCache?.csrfToken),
      );
      if (agyDesktopId && hasAgyLs) {
        try {
          titleSync.agy = await syncAgyConversationTitle(agyDesktopId, updated.name, { dataDir: this.dataDir }) ? 'synced' : 'failed';
        } catch {
          titleSync.agy = 'failed';
        }
      }
      for (const target of ['agy', 'codex']) {
        const adapter = this._adapters.get(`${roomId}:${target}`);
        if (adapter && typeof adapter.updateConfig === 'function') {
          const provider = await this.providers.resolve(target, updated[`${target}ProviderId`]);
          try {
            await adapter.updateConfig({
              model: (target === 'agy' ? updated.agyModel : updated.codexModel) || provider.defaultModel || null,
              reasoningEffort: (target === 'agy' ? updated.agyEffort : updated.codexEffort) ?? null,
            });
          } catch {
            // Config errors do not imply that an independent desktop title sync failed.
          }
        }
      }
      // Use a live connection only when it addresses the bound desktop thread.
      const codexAdapters = [activeSession?.adapters?.codex, this._adapters.get(`${roomId}:codex`)];
      const codexAdapter = codexAdapters.find((adapter) => adapter?.ready && adapter.sessionId === codexDesktopId && adapter.rpc);
      if (codexDesktopId && codexAdapter) {
        try {
          await codexAdapter.rpc.request('thread/name/set', { threadId: codexDesktopId, name: updated.name }, { timeoutMs: 5000 });
          titleSync.codex = 'synced';
        } catch {
          titleSync.codex = 'failed';
        }
      }
    }

    this.emit('room_updated', { roomId, room: updated });
    const liveState = await this.getLiveRoomState(roomId);
    return {
      room: updated,
      liveState,
      titleSync,
    };
  }

  async deleteRoom(roomId) {
    await this.init();
    for (const [jobId, state] of Array.from(this._runningJobs.entries())) {
      if (state.roomId === roomId) {
        await this.cancelJob(roomId, jobId).catch(() => {});
      }
    }
    for (const target of ['agy', 'codex']) {
      const key = `${roomId}:${target}`;
      const adapter = this._adapters.get(key);
      if (adapter) {
        await adapter.dispose?.().catch(() => {});
        this._adapters.delete(key);
      }
    }
    const deleted = await this.orchestrator.deleteRoom(roomId);
    return { ok: deleted, deleted };
  }

  /**
   * Soft-restart Kilonova runtime in-place: dispose cached CLI adapters/sessions,
   * clear CLI caches, and force-reload rooms from disk while preserving session IDs.
   */
  async restartRuntime() {
    await this.init();
    for (const [jobId, state] of Array.from(this._runningJobs.entries())) {
      await this._interruptWorker(state);
      this._runningJobs.delete(jobId);
    }

    for (const adapter of this._adapters.values()) {
      await adapter.dispose?.().catch(() => {});
    }
    this._adapters.clear();

    if (this.orchestrator && typeof this.orchestrator.disposeAll === 'function') {
      await this.orchestrator.disposeAll();
      this.orchestrator._cliInfoCache = null;
    }

    this._cliInfoCache = null;
    if (typeof this.store._loadRooms === 'function') {
      await this.store._loadRooms({ force: true });
    }
    return { restarted: true };
  }

  async dispose() {
    for (const [jobId, state] of Array.from(this._runningJobs.entries())) {
      await this._interruptWorker(state);
      await state.promise?.catch(() => {});
      this._runningJobs.delete(jobId);
    }

    for (const adapter of this._adapters.values()) {
      await adapter.dispose?.().catch(() => {});
    }
    this._adapters.clear();

    if (this._ownsOrchestrator && this.orchestrator) {
      await this.orchestrator.disposeAll();
    }

    this.removeAllListeners();
  }
}

export function createSharedHub(options = {}) {
  return new SharedHub(options);
}

