import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_DATA_DIR,
  RoomStore,
  isPathWithin,
  normalizeProjectPath,
} from './store.js';
import { AGENT_DISPLAY_NAMES, buildLanguageRule, getEffectiveRole } from './prompts.js';
import { syncAgyConversationTitle } from './cli-detect.js';
import { inspectWorkspaceDiff, toPublicDiff } from './git-sync.js';
import { OrchestratorManager } from './orchestrator.js';

export { isPathWithin, normalizeProjectPath };

const IS_WINDOWS = process.platform === 'win32';
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;
const MAX_LEDGER_ITEMS = 100;
const MAX_JOBS_STORED = 80;

export const VALID_TASK_STATUSES = new Set(['open', 'in_progress', 'done', 'blocked']);
export const VALID_JOB_ACTIONS = new Set(['implement', 'review', 'adversarial_review', 'plan', 'ask']);

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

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
      const ev = t.evidence ? ` 鈥?${t.evidence}` : '';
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

  const taskHeader = [`[Delegated Task 鈥?action: ${action}, requested by: ${callerName}]`];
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
  } = {}) {
    super();
    this.store = store || new RoomStore(dataDir);
    this.dataDir = this.store.dataDir;
    this.detectClisFn = detectClisFn;
    this.adapterFactories = adapterFactories;

    this._ownsOrchestrator = !orchestrator;
    this.orchestrator = orchestrator || new OrchestratorManager({
      store: this.store,
      detectClisFn: this.detectClisFn,
      adapterFactories: this.adapterFactories,
    });

    this._initPromise = null;
    this._cliInfoCache = null;
    this._roomLocks = new Map();
    this._adapters = new Map();
    this._runningJobs = new Map(); // jobId -> { promise, roomId, target, cancelled, timer }
  }

  async init() {
    if (!this._initPromise) {
      this._initPromise = this.store.init();
    }
    await this._initPromise;
  }

  _withRoomLock(roomId, fn) {
    const prev = this._roomLocks.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this._roomLocks.set(roomId, next.catch(() => {}));
    return next;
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
    agyModel,
    codexModel,
    agyEffort,
    codexEffort,
    mirrorDesktopChat,
    language,
    createNew = false,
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

    if (!room) {
      room = await this.store.createRoom({
        projectPath,
        name,
        roleMode,
        permissionMode,
        maxRelayTurns,
        agySessionId,
        codexSessionId,
        agyModel,
        codexModel,
        agyEffort,
        codexEffort,
        mirrorDesktopChat,
        language,
      });
      created = true;
      this.emit('room_updated', { roomId: room.id, room });
    }

    const { ledger } = await this.getLedger(room.id);
    const leases = await this.listLeases(room.id);
    const jobs = await this.listJobs(room.id);

    return { room, created, ledger, leases, jobs };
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

    return this._withRoomLock(roomId, async () => {
      const ledger = normalizeLedger(await this.store.readLedger(roomId));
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
      await this.store.writeLedger(roomId, ledger);

      const digest = formatLedgerSummary(ledger);
      this.emit('ledger_updated', { roomId, ledger, summary: digest });
      return { decision, ledger, summary: digest };
    });
  }

  async upsertTask(roomId, { id, title, status = 'open', owner = null, evidence = '' } = {}) {
    await this.init();
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const resolvedStatus = VALID_TASK_STATUSES.has(status) ? status : 'open';
    if (!id && !cleanTitle) {
      throw new Error('Task id or title is required');
    }

    return this._withRoomLock(roomId, async () => {
      const ledger = normalizeLedger(await this.store.readLedger(roomId));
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
      await this.store.writeLedger(roomId, ledger);

      const digest = formatLedgerSummary(ledger);
      this.emit('ledger_updated', { roomId, ledger, summary: digest });
      return { task, ledger, summary: digest };
    });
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

    const result = await this._withRoomLock(roomId, async () => {
      const ledger = normalizeLedger(await this.store.readLedger(roomId));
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
      await this.store.writeLedger(roomId, ledger);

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
      const parts = [`[Handoff 路 ${routeLabel}] ${cleanSummary}`];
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

  async getIncrementalContext(roomId, client = 'agy', {
    includeFullMessages = false,
    maxMessages = 10,
    advanceCursor = true,
    includeDiff = true,
  } = {}) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const clientKey = client === 'codex' ? 'codex' : 'agy';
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

    const ledgerState = await this._withRoomLock(roomId, async () => {
      const ledger = normalizeLedger(await this.store.readLedger(roomId));
      const cursorBefore = { ...(ledger.cursors[clientKey] || { messageSeq: 0, ledgerUpdatedAt: null, updatedAt: null }) };

      const startIdx = Math.max(0, Math.min(cursorBefore.messageSeq || 0, allMessages.length));
      const rawUnseen = allMessages.slice(startIdx);
      const unseenAll = includeFullMessages
        ? rawUnseen
        : rawUnseen.filter((m) => !(m?.meta?.mirrored === true && m?.meta?.client === clientKey));
      const unseenCount = unseenAll.length;
      const unseenMessages = includeFullMessages
        ? unseenAll
        : unseenAll.slice(-Math.max(1, maxMessages));

      const prevLedgerTs = cursorBefore.ledgerUpdatedAt || '';
      const hasNewLedger = Boolean(ledger.updatedAt && ledger.updatedAt > prevLedgerTs);
      const hasActiveJobs = recentJobs.some((j) => j.status === 'running');
      const hasNewJobs = recentJobs.some(
        (j) => (j.completedAt || j.startedAt || '') > prevLedgerTs,
      );
      const hasUpdates = unseenCount > 0 || hasNewLedger || hasActiveJobs || hasNewJobs || leases.length > 0;

      const now = new Date().toISOString();
      let cursorAfter = { ...cursorBefore };
      if (advanceCursor) {
        cursorAfter = {
          messageSeq: allMessages.length,
          ledgerUpdatedAt: ledger.updatedAt || now,
          updatedAt: now,
        };
        ledger.cursors[clientKey] = cursorAfter;
        await this.store.writeLedger(roomId, ledger);
      }

      return {
        ledger,
        cursorBefore,
        cursorAfter,
        unseenMessages,
        unseenCount,
        hasUpdates,
      };
    });

    const { ledger, cursorBefore, cursorAfter, unseenMessages, unseenCount, hasUpdates } = ledgerState;
    const decisions = ledger.decisions.slice(-15);
    const tasks = ledger.tasks.slice(-20);
    const openTasks = ledger.tasks.filter((t) => t.status !== 'done').slice(-15);
    const recentHandoffs = ledger.handoffs.slice(-10);

    // Format layered markdown digest
    const md = [];
    md.push(`## Kilonova Shared Room: ${room.name} (\`${room.projectPath}\`)`);
    md.push(`Mode: \`${room.roleMode}\` 路 Permission: \`${room.permissionMode}\` 路 Client: \`${clientKey}\``);

    if (decisions.length > 0) {
      md.push('\n### Decisions');
      for (const d of decisions.slice(-6)) {
        md.push(`- **${d.title}** (${d.author}): ${d.summary}`);
      }
    }

    if (openTasks.length > 0) {
      md.push('\n### Open Tasks');
      for (const t of openTasks.slice(-8)) {
        md.push(`- [${t.status}] ${t.title}${t.owner ? ` (@${t.owner})` : ''}${t.evidence ? ` 鈥?${t.evidence}` : ''}`);
      }
    }

    if (leases.length > 0) {
      md.push('\n### Active File Leases');
      for (const l of leases) {
        md.push(`- **@${l.agent}**: \`${l.patterns.join('`, `')}\`${l.reason ? ` 鈥?${l.reason}` : ''}`);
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
        const snippet = (m.text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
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

  async _readActiveLeasesUnlocked(roomId) {
    const raw = await this.store.readLeases(roomId);
    const list = Array.isArray(raw?.leases) ? raw.leases : [];
    const nowMs = Date.now();
    const active = list.filter((l) => {
      if (!l || !l.id) return false;
      const exp = Date.parse(l.expiresAt || '');
      return !Number.isNaN(exp) && exp > nowMs;
    });
    if (active.length !== list.length) {
      await this.store.writeLeases(roomId, { version: 1, leases: active });
    }
    return active;
  }

  async listLeases(roomId) {
    await this.init();
    return this._withRoomLock(roomId, () => this._readActiveLeasesUnlocked(roomId));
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

    return this._withRoomLock(roomId, async () => {
      const active = await this._readActiveLeasesUnlocked(roomId);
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
      await this.store.writeLeases(roomId, { version: 1, leases: nextLeases });
      this.emit('lease_updated', { roomId, leases: nextLeases });
      return { lease, conflicts, leases: nextLeases };
    });
  }

  async releaseLease(roomId, { agent, leaseId } = {}) {
    await this.init();
    return this._withRoomLock(roomId, async () => {
      const active = await this._readActiveLeasesUnlocked(roomId);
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
      if (releasedCount > 0) {
        await this.store.writeLeases(roomId, { version: 1, leases: kept });
        this.emit('lease_updated', { roomId, leases: kept });
      }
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
    return this._withRoomLock(roomId, async () => {
      const jobs = await this._readJobsUnlocked(roomId);
      const idx = jobs.findIndex((j) => j.id === job.id);
      if (idx >= 0) {
        jobs[idx] = { ...job };
      } else {
        jobs.unshift({ ...job });
      }
      const trimmed = jobs.slice(0, MAX_JOBS_STORED);
      await this.store.writeJobs(roomId, { version: 1, jobs: trimmed });
      return trimmed;
    });
  }

  async listJobs(roomId, { limit = 30 } = {}) {
    await this.init();
    const jobs = await this._withRoomLock(roomId, () => this._readJobsUnlocked(roomId));
    return limit > 0 ? jobs.slice(0, limit) : jobs;
  }

  async getJob(roomId, jobId) {
    await this.init();
    const jobs = await this._withRoomLock(roomId, () => this._readJobsUnlocked(roomId));
    return jobs.find((j) => j.id === jobId) || null;
  }

  async _getOrStartWorkerAdapter(room, target, roleMode, permissionMode) {
    const key = `${room.id}:${target}`;
    let adapter = this._adapters.get(key);
    if (adapter) {
      if (typeof adapter.updateConfig === 'function') {
        await adapter.updateConfig({
          roleMode,
          permissionMode,
          model: (target === 'agy' ? room.agyModel : room.codexModel) ?? null,
          reasoningEffort: (target === 'agy' ? room.agyEffort : room.codexEffort) ?? null,
        });
      }
      return adapter;
    }

    const cliInfo = await this.getCliInfo();
    const options = {
      cwd: room.projectPath,
      binaryPath: cliInfo?.[target]?.path || null,
      sessionId: target === 'agy' ? room.agySessionId : room.codexSessionId,
      roleMode,
      permissionMode,
      model: target === 'agy' ? room.agyModel : room.codexModel,
      reasoningEffort: target === 'agy' ? room.agyEffort : room.codexEffort,
      roomName: room.name,
    };

    const factory = this.adapterFactories?.[target];
    adapter = factory
      ? await factory(options)
      : await defaultAdapterFactory(target, options);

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
      const field = target === 'agy' ? 'agySessionId' : 'codexSessionId';
      await this.store.updateRoom(room.id, { [field]: startRes.sessionId });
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
    timeoutMs = 10 * 60 * 1000,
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
      sessionId: target === 'agy' ? room.agySessionId : room.codexSessionId,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
    };

    const initialJobs = await this._saveJob(roomId, job);
    await this.store.appendMessage(roomId, {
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

    const execute = async () => {
      const turnId = makeId('jturn');
      let onText;
      let onThought;
      let onTool;
      let onSession;
      let onApproval;

      const flushLiveProgress = async () => {
        if (runState.flushInProgress || this._runningJobs.get(job.id) !== runState) return;
        runState.flushInProgress = true;
        runState.lastFlushAt = Date.now();
        try {
          const jobs = await this._saveJob(roomId, job);
          this.emit('job_updated', { roomId, job: { ...job }, jobs });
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

        const adapter = await this._getOrStartWorkerAdapter(room, target, effectiveRole, effectivePerm);
        runState.adapter = adapter;

        if (runState.cancelled) {
          throw new Error('Job cancelled before start');
        }

        onText = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
          if (typeof ev.delta === 'string') job.output += ev.delta;
          runState.activeMessage.turnId = turnId;
          runState.activeMessage.text = job.output;
          scheduleLiveProgressFlush();
        };
        onThought = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
          if (typeof ev.delta === 'string') job.thought += ev.delta;
          runState.activeMessage.turnId = turnId;
          runState.activeMessage.thought = job.thought;
          scheduleLiveProgressFlush();
        };
        onTool = (ev = {}) => {
          if (ev.turnId && ev.turnId !== turnId) return;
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
            const field = target === 'agy' ? 'agySessionId' : 'codexSessionId';
            this.store.updateRoom(roomId, { [field]: ev.sessionId }).catch(() => {});
          }
        };
        onApproval = (ev = {}) => {
          if (this.listenerCount('approval_request') > 0) {
            this.emit('approval_request', { ...ev, roomId, jobId: job.id });
          } else if (ev.approvalId && typeof adapter.respondApproval === 'function') {
            // Headless background job with no interactive approval UI: auto-deny safely instead of hanging.
            adapter.respondApproval(ev.approvalId, 'deny').catch(() => {});
          }
        };

        adapter.on('text_delta', onText);
        adapter.on('thought_delta', onThought);
        adapter.on('tool_event', onTool);
        adapter.on('session_info', onSession);
        adapter.on('approval_request', onApproval);

        let timedOut = false;
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          runState.timer = setTimeout(() => {
            timedOut = true;
            adapter.interrupt?.().catch(() => {});
          }, timeoutMs);
          runState.timer.unref?.();
        }

        const res = await adapter.sendTurn({ turnId, text, systemContext }) || {};
        if (runState.timer) {
          clearTimeout(runState.timer);
          runState.timer = null;
        }

        if (typeof res.text === 'string' && res.text.length > job.output.length) {
          job.output = res.text;
        }
        runState.activeMessage.text = job.output;
        runState.activeMessage.thought = job.thought;
        runState.activeMessage.tools = job.tools.map((tool) => ({ ...tool }));
        if (res.sessionId) {
          job.sessionId = res.sessionId;
          const field = target === 'agy' ? 'agySessionId' : 'codexSessionId';
          await this.store.updateRoom(roomId, { [field]: res.sessionId });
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
          job.error = timedOut ? `Job timed out after ${timeoutMs}ms` : null;
        } else {
          job.status = 'done';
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
        this._runningJobs.delete(job.id);
      }

      const updatedJobs = await this._saveJob(roomId, job);
      this.emit('job_updated', { roomId, job: { ...job }, jobs: updatedJobs });

      // Persist completion summary into room messages + ledger handoff so all clients stay aligned
      if (job.status === 'done') {
        const snippet = (job.output || '').trim();
        await this.store.appendMessage(roomId, {
          sender: target,
          role: effectiveRole,
          target: job.caller,
          kind: 'chat',
          text: snippet || `[${cleanAction}] \u4efb\u52a1\u5df2\u5b8c\u6210\u3002`,
          thought: job.thought,
          tools: job.tools,
          meta: { jobId: job.id, action: cleanAction, caller: job.caller, delegated: true, direction: 'response' },
        });
        await this.recordHandoff(roomId, {
          from: target,
          to: job.caller,
          summary: `[${cleanAction}] ${(snippet.replace(/\s+/g, ' ').slice(0, 220)) || 'Completed'}`,
          changedFiles: job.changedFiles,
          appendMessage: false,
        });
      } else {
        await this.store.appendMessage(roomId, {
          sender: target,
          role: effectiveRole,
          target: job.caller,
          kind: job.status === 'error' ? 'error' : 'chat',
          aborted: job.status === 'cancelled',
          text: job.error || (job.output && job.output.trim()) || (job.status === 'cancelled' ? '[宸插彇娑堝鎵樹换鍔' : '[濮旀墭浠诲姟澶辫触]'),
          thought: job.thought,
          tools: job.tools,
          meta: {
            jobId: job.id,
            action: cleanAction,
            caller: job.caller,
            delegated: true,
            direction: 'response',
            status: job.status,
          },
        });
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

  async cancelJob(roomId, jobId) {
    await this.init();
    const runState = this._runningJobs.get(jobId);
    if (runState && runState.roomId === roomId) {
      runState.cancelled = true;
      if (runState.timer) {
        clearTimeout(runState.timer);
        runState.timer = null;
      }
      if (runState.flushTimer) {
        clearTimeout(runState.flushTimer);
        runState.flushTimer = null;
      }
      if (runState.adapter && typeof runState.adapter.interrupt === 'function') {
        await runState.adapter.interrupt().catch(() => {});
      }
      const settled = await runState.promise.catch(() => null);
      if (settled) return settled;
    }

    // Cross-process fallback: mark running job cancelled on disk
    const existing = await this.getJob(roomId, jobId);
    if (!existing) return null;
    if (existing.status === 'running') {
      const updated = {
        ...existing,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
      };
      const jobs = await this._saveJob(roomId, updated);
      this.emit('job_updated', { roomId, job: updated, jobs });
      return updated;
    }
    return existing;
  }

  // ---------------------------------------------------------------------------
  // Autonomous Dual-Star Collaboration & Live Room Control (v1.0)
  // ---------------------------------------------------------------------------

  async getLiveRoomState(roomId, { limit = 40 } = {}) {
    await this.init();
    const activeSession = this.orchestrator.getActiveSession(roomId);
    const sessionSnapshot = activeSession ? await activeSession.getLiveSnapshot({ limit }) : null;
    if (
      sessionSnapshot &&
      (sessionSnapshot.status?.activeAgent || sessionSnapshot.status?.relayActive || sessionSnapshot.activeMessage)
    ) {
      return sessionSnapshot;
    }

    const room = sessionSnapshot?.room || await this.store.getRoom(roomId);
    if (!room) return null;

    const recentMessages = sessionSnapshot?.recentMessages || await this.store.getMessages(roomId, { limit });
    const status = sessionSnapshot?.status || {
        activeAgent: null,
        turnCount: 0,
        relayActive: false,
        maxRelayTurns: room.maxRelayTurns,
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
    };

    const inProcessJob = Array.from(this._runningJobs.values())
      .filter((state) => state.roomId === roomId && state.job?.status === 'running')
      .sort((a, b) => Date.parse(b.job.startedAt) - Date.parse(a.job.startedAt))[0];
    if (inProcessJob) {
      const statusKey = inProcessJob.target === 'agy' ? 'agyStatus' : 'codexStatus';
      status.activeAgent = inProcessJob.target;
      status[statusKey] = { ...status[statusKey], busy: true, ready: true };
      return {
        room,
        status,
        activeMessage: {
          ...inProcessJob.activeMessage,
          tools: (inProcessJob.activeMessage?.tools || []).map((tool) => ({ ...tool })),
        },
        pendingApprovals: sessionSnapshot?.pendingApprovals || [],
        recentMessages,
      };
    }

    const now = Date.now();
    const diskJob = (await this.listJobs(roomId, { limit: 5 })).find((job) => {
      if (job.status !== 'running') return false;
      const startedAt = Date.parse(job.startedAt);
      const age = now - startedAt;
      return Number.isFinite(startedAt) && age >= 0 && age <= 15 * 60 * 1000;
    });
    if (diskJob) {
      const statusKey = diskJob.target === 'agy' ? 'agyStatus' : 'codexStatus';
      status.activeAgent = diskJob.target;
      status[statusKey] = { ...status[statusKey], busy: true, ready: true };
      return {
        room,
        status,
        activeMessage: {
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
        },
        pendingApprovals: sessionSnapshot?.pendingApprovals || [],
        recentMessages,
      };
    }

    return sessionSnapshot || {
      room,
      status,
      activeMessage: null,
      pendingApprovals: [],
      recentMessages,
    };
  }

  async collaborate(roomId, {
    goal,
    target = 'auto',
    mode = 'queue',
    maxRelayTurns,
  } = {}) {
    await this.init();
    const cleanGoal = typeof goal === 'string' ? goal.trim() : '';
    if (!cleanGoal) {
      throw new Error('Collaboration goal is required');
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
      target: resolvedTarget,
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

  async interruptRoom(roomId) {
    await this.init();
    const room = await this.store.getRoom(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const activeSession = this.orchestrator.getActiveSession(roomId);
    if (activeSession) {
      await activeSession.interrupt();
    }

    // Also cancel any running background worker jobs in this room
    const jobs = await this.listJobs(roomId);
    for (const job of jobs) {
      if (job.status === 'running') {
        await this.cancelJob(roomId, job.id).catch(() => {});
      }
    }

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

  async updateRoom(roomId, patch = {}) {
    await this.init();
    const activeSession = this.orchestrator.getActiveSession(roomId);
    const updated = activeSession
      ? await activeSession.updateRoomConfig(patch)
      : await this.store.updateRoom(roomId, patch);

    if (!updated) {
      throw new Error(`Room not found: ${roomId}`);
    }

    if (updated.name) {
      // Keep native Antigravity & Codex thread names aligned with the Kilonova room name
      if (updated.agySessionId) {
        syncAgyConversationTitle(updated.agySessionId, updated.name).catch(() => {});
      }
      for (const target of ['agy', 'codex']) {
        const adapter = this._adapters.get(`${roomId}:${target}`);
        if (adapter && typeof adapter.updateConfig === 'function') {
          await adapter.updateConfig({
            model: (target === 'agy' ? updated.agyModel : updated.codexModel) ?? null,
            reasoningEffort: (target === 'agy' ? updated.agyEffort : updated.codexEffort) ?? null,
            roomName: updated.name,
          }).catch(() => {});
        }
      }
    }

    this.emit('room_updated', { roomId, room: updated });
    const liveState = await this.getLiveRoomState(roomId);
    return {
      room: updated,
      liveState,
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
      state.cancelled = true;
      if (state.timer) clearTimeout(state.timer);
      if (state.flushTimer) clearTimeout(state.flushTimer);
      if (state.adapter?.interrupt) {
        await state.adapter.interrupt().catch(() => {});
      }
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
      state.cancelled = true;
      if (state.timer) clearTimeout(state.timer);
      if (state.flushTimer) clearTimeout(state.flushTimer);
      if (state.adapter?.interrupt) {
        await state.adapter.interrupt().catch(() => {});
      }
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

