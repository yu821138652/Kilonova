import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_DATA_DIR } from '../store.js';
import { createSharedHub } from '../hub.js';

export const DEFAULT_MAX_CHARS = 2400;

const CLIENT_ALIASES = new Map([
  ['agy', 'agy'],
  ['antigravity', 'agy'],
  ['codex', 'codex'],
]);

const EVENT_ALIASES = new Map([
  ['session-start', 'session-start'],
  ['sessionstart', 'session-start'],
  ['session_start', 'session-start'],
  ['pre-invocation', 'pre-invocation'],
  ['preinvocation', 'pre-invocation'],
  ['pre_invocation', 'pre-invocation'],
  ['user-prompt', 'user-prompt'],
  ['userprompt', 'user-prompt'],
  ['user-prompt-submit', 'user-prompt'],
  ['userpromptsubmit', 'user-prompt'],
  ['user_prompt_submit', 'user-prompt'],
  ['stop', 'stop'],
]);

const TRUNCATION_POINTER =
  '\n\n… (truncated; call `kilonova_room_sync(includeFullMessages=true)` for full history)';

export function normalizeHookClient(client) {
  const key = String(client || '').trim().toLowerCase();
  return CLIENT_ALIASES.get(key) || null;
}

export function normalizeHookEvent(event) {
  const key = String(event || '').trim().toLowerCase();
  return EVENT_ALIASES.get(key) || null;
}

export function parseStdinJson(stdinText) {
  if (typeof stdinText !== 'string') return null;
  const trimmed = stdinText.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function collectCandidateCwds(explicitCwd, stdinObj) {
  const candidates = [];
  const pushUnique = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    if (!candidates.includes(trimmed)) candidates.push(trimmed);
  };

  pushUnique(explicitCwd);
  if (stdinObj && typeof stdinObj === 'object') {
    pushUnique(stdinObj.cwd);
    if (Array.isArray(stdinObj.workspacePaths)) {
      for (const wp of stdinObj.workspacePaths) {
        pushUnique(wp);
      }
    }
    pushUnique(stdinObj.workspace_path);
    pushUnique(stdinObj.working_directory);
    pushUnique(stdinObj.projectPath);
  }
  if (candidates.length === 0) {
    pushUnique(process.cwd());
  }
  return candidates;
}

function isIsoAfter(ts, baseline) {
  if (!ts) return false;
  if (!baseline) return true;
  return String(ts) > String(baseline);
}

/**
 * Determines whether the hook should inject context or stay silent to avoid duplicate injections.
 */
export function hasIncrementalDelta(ctx, event) {
  if (!ctx || !ctx.room) return false;
  const cursorBefore = ctx.cursorBefore || {};
  const isFirstRead = !cursorBefore.updatedAt && !cursorBefore.ledgerUpdatedAt && !(cursorBefore.messageSeq > 0);

  if (isFirstRead) {
    if (event === 'session-start') return true;
    return Boolean(
      (ctx.decisions && ctx.decisions.length > 0) ||
      (ctx.openTasks && ctx.openTasks.length > 0) ||
      (ctx.leases && ctx.leases.length > 0) ||
      (ctx.recentHandoffs && ctx.recentHandoffs.length > 0) ||
      (ctx.recentJobs && ctx.recentJobs.length > 0) ||
      (ctx.unseenCount && ctx.unseenCount > 0),
    );
  }

  const baselineLedgerTs = cursorBefore.ledgerUpdatedAt || cursorBefore.updatedAt || '';
  const baselineActivityTs = cursorBefore.updatedAt || cursorBefore.ledgerUpdatedAt || '';

  const hasUnseenMessages = (ctx.unseenCount || 0) > 0;
  const hasNewLedger = Boolean(
    ctx.ledger?.updatedAt && isIsoAfter(ctx.ledger.updatedAt, baselineLedgerTs),
  );
  const hasNewLeases = (ctx.leases || []).some((l) => isIsoAfter(l.createdAt, baselineActivityTs));
  const hasNewJobs = (ctx.recentJobs || []).some((j) =>
    isIsoAfter(j.completedAt || j.startedAt, baselineActivityTs),
  );

  return hasUnseenMessages || hasNewLedger || hasNewLeases || hasNewJobs;
}

function compactLine(text, maxLen = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function capMarkdown(markdown, maxChars = DEFAULT_MAX_CHARS) {
  const text = String(markdown || '').trim();
  const limit = Math.max(120, Number(maxChars) || DEFAULT_MAX_CHARS);
  if (text.length <= limit) return text;

  const budget = Math.max(0, limit - TRUNCATION_POINTER.length);
  let slice = text.slice(0, budget);
  const lastNewline = slice.lastIndexOf('\n');
  if (lastNewline > Math.floor(budget * 0.6)) {
    slice = slice.slice(0, lastNewline);
  }
  return `${slice.trimEnd()}${TRUNCATION_POINTER}`.slice(0, limit);
}

export function formatLayeredContext(ctx, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const {
    room,
    client,
    decisions = [],
    openTasks = [],
    leases = [],
    recentHandoffs = [],
    recentJobs = [],
    unseenMessages = [],
    unseenCount = 0,
  } = ctx;

  const peer = client === 'codex' ? 'Antigravity' : 'Codex';
  const lines = [
    `[Kilonova Shared Room: ${room.name}]`,
    `Room: \`${room.id}\` · Path: \`${room.projectPath}\` · Peer: ${peer} · Mode: \`${room.roleMode}\``,
  ];

  if (decisions.length > 0) {
    lines.push('', '### Decisions');
    for (const d of decisions.slice(-5)) {
      lines.push(`- **${compactLine(d.title, 70)}** (${d.author || 'system'}): ${compactLine(d.summary, 140)}`);
    }
  }

  if (openTasks.length > 0) {
    lines.push('', '### Open Tasks');
    for (const t of openTasks.slice(-6)) {
      const owner = t.owner ? ` @${t.owner}` : '';
      const ev = t.evidence ? ` — ${compactLine(t.evidence, 90)}` : '';
      lines.push(`- [${t.status}] ${compactLine(t.title, 90)}${owner}${ev}`);
    }
  }

  if (leases.length > 0) {
    lines.push('', '### Active File Leases');
    for (const l of leases.slice(0, 6)) {
      const pats = Array.isArray(l.patterns) ? l.patterns.slice(0, 5).join(', ') : '';
      const reason = l.reason ? ` — ${compactLine(l.reason, 80)}` : '';
      lines.push(`- @${l.agent}: \`${pats}\`${reason}`);
    }
  }

  if (recentHandoffs.length > 0) {
    lines.push('', '### Recent Handoffs');
    for (const h of recentHandoffs.slice(-4)) {
      const route = h.to ? `${h.from} -> ${h.to}` : h.from;
      const files = Array.isArray(h.changedFiles) && h.changedFiles.length > 0
        ? ` [${h.changedFiles.slice(0, 4).join(', ')}]`
        : '';
      lines.push(`- (${route}): ${compactLine(h.summary, 160)}${files}`);
    }
  }

  if (recentJobs.length > 0) {
    lines.push('', '### Recent Worker Jobs');
    for (const j of recentJobs.slice(0, 4)) {
      const summary = j.error
        ? ` — error: ${compactLine(j.error, 80)}`
        : (j.output ? ` — ${compactLine(j.output, 100)}` : '');
      lines.push(`- \`${j.id}\` [${j.status}] ${j.caller} -> ${j.target} (${j.action})${summary}`);
    }
  }

  if (unseenMessages.length > 0) {
    lines.push('', `### Unseen Messages (${unseenMessages.length}/${unseenCount})`);
    for (const m of unseenMessages.slice(-6)) {
      lines.push(`- **${m.sender || 'system'}**: ${compactLine(m.text, 160)}`);
    }
  }

  lines.push('', 'Tip: Call `kilonova_room_sync(includeFullMessages=true)` for full history.');

  return capMarkdown(lines.join('\n'), maxChars);
}

function buildUserMarkdownBanner(ctx) {
  const counts = [];
  if (ctx.decisions?.length) counts.push(`${ctx.decisions.length} decision${ctx.decisions.length === 1 ? '' : 's'}`);
  if (ctx.openTasks?.length) counts.push(`${ctx.openTasks.length} open task${ctx.openTasks.length === 1 ? '' : 's'}`);
  if (ctx.leases?.length) counts.push(`${ctx.leases.length} lease${ctx.leases.length === 1 ? '' : 's'}`);
  if (ctx.recentHandoffs?.length) counts.push(`${ctx.recentHandoffs.length} handoff${ctx.recentHandoffs.length === 1 ? '' : 's'}`);
  if (ctx.unseenCount) counts.push(`${ctx.unseenCount} new msg${ctx.unseenCount === 1 ? '' : 's'}`);

  const detail = counts.length > 0 ? counts.join(', ') : 'room bound';
  return `**Kilonova** · synced \`${ctx.room.name}\` (${detail})`;
}

export function buildHookPayload({ client, event, markdown, userMarkdown }) {
  if (client === 'agy') {
    const step = {
      systemMessage: {
        systemMessage: markdown,
        metadata: {
          user_markdown: userMarkdown,
        },
      },
    };
    if (event === 'pre-invocation') {
      return {
        injectSteps: [step],
        terminationBehavior: '',
      };
    }
    return {
      injectSteps: [step],
    };
  }

  if (client === 'codex') {
    const hookEventName = event === 'user-prompt' ? 'UserPromptSubmit' : 'SessionStart';
    return {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: markdown,
      },
    };
  }

  return null;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function getSessionId(client, stdinObj) {
  if (!stdinObj || typeof stdinObj !== 'object') return null;
  const value = client === 'agy'
    ? stdinObj.conversationId
    : (stdinObj.session_id ?? stdinObj.sessionId);
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || null;
}

function extractUserInput(value) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const tagged = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (tagged ? tagged[1] : raw).trim();
}

function textFromTranscriptRecord(record) {
  if (!record || typeof record !== 'object') return '';
  const value = record.content ?? record.text ?? record.message ?? record.output;
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') return part.text ?? part.content ?? '';
      return '';
    }).join('').trim();
  }
  if (value && typeof value === 'object') {
    return String(value.text ?? value.content ?? value.value ?? '').trim();
  }
  return '';
}

async function readJsonl(filePath) {
  if (!filePath || typeof filePath !== 'string') return [];
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function stableMirrorKey(client, sender, sessionId, roomId, text, stepIndex) {
  const suffix = stepIndex !== undefined && stepIndex !== null
    ? String(stepIndex)
    : crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
  return `${client}:${sender}:${sessionId || roomId}:${suffix}`;
}

function hasUnrepliedMirroredHumanPrompt(recent, client, sessionId, cleanText) {
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const m = recent[i];
    if (!m?.meta?.mirrored || m.meta.client !== client) continue;
    if (sessionId && m.meta.sessionId && m.meta.sessionId !== sessionId) continue;
    if (m.sender === client) {
      // A newer mirrored assistant reply already closed the previous turn.
      return false;
    }
    if (m.sender === 'human' && String(m.text || '').trim() === cleanText) {
      return true;
    }
  }
  return false;
}

async function mirrorMessage(hub, room, {
  client,
  sender,
  role,
  target,
  text,
  sessionId,
  stepIndex,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return false;
  const mirrorKey = stableMirrorKey(client, sender, sessionId, room.id, cleanText, stepIndex);
  const allMessages = await hub.store.getMessages(room.id);
  const recent = allMessages.slice(-25);
  const duplicate = recent.some((message) => message?.meta?.mirrorKey === mirrorKey)
    || (sender === 'human' && hasUnrepliedMirroredHumanPrompt(recent, client, sessionId, cleanText))
    || recent.slice(-3).some((message) => message?.sender === sender && String(message?.text || '').trim() === cleanText);
  if (duplicate) return false;
  await hub.store.appendMessage(room.id, {
    sender,
    role,
    target,
    kind: 'chat',
    text: cleanText,
    meta: {
      mirrored: true,
      source: 'desktop_mirror',
      client,
      sessionId: sessionId || null,
      ...(stepIndex !== undefined && stepIndex !== null ? { stepIndex } : {}),
      mirrorKey,
    },
  });
  return true;
}

async function advanceMirrorCursorSafely(hub, roomId, client, prevCount) {
  if (!hub?.store || typeof hub.store.readLedger !== 'function' || typeof hub.store.writeLedger !== 'function') {
    return;
  }
  const clientKey = client === 'codex' ? 'codex' : 'agy';
  const nextCount = (await hub.store.getMessages(roomId)).length;
  if (nextCount <= prevCount) return;

  const update = async () => {
    const ledger = await hub.store.readLedger(roomId);
    if (!ledger || typeof ledger !== 'object') return;
    if (!ledger.cursors || typeof ledger.cursors !== 'object') {
      ledger.cursors = {};
    }
    const cur = ledger.cursors[clientKey] || { messageSeq: 0, ledgerUpdatedAt: null, updatedAt: null };
    // Only bump messageSeq when the client was already caught up to prevCount,
    // so unread peer messages and ledgerUpdatedAt are never swallowed.
    if ((cur.messageSeq || 0) >= prevCount) {
      ledger.cursors[clientKey] = {
        ...cur,
        messageSeq: nextCount,
      };
      await hub.store.writeLedger(roomId, ledger);
    }
  };

  if (typeof hub._withRoomLock === 'function') {
    await hub._withRoomLock(roomId, update).catch(() => {});
  } else {
    await update().catch(() => {});
  }
}

async function mirrorDesktopEvent(hub, room, client, event, stdinObj) {
  const sessionId = getSessionId(client, stdinObj);
  const prevCount = (await hub.store.getMessages(room.id)).length;
  let wrote = false;

  if (client === 'agy' && event === 'pre-invocation'
    && (!stdinObj || stdinObj.invocationNum === undefined || Number(stdinObj.invocationNum) === 0)) {
    wrote = await mirrorMessage(hub, room, {
      client,
      sender: 'human',
      role: 'human',
      target: 'agy',
      text: extractUserInput(stdinObj?.lastUserInput),
      sessionId,
    }) || wrote;
  }

  if (client === 'codex' && event === 'user-prompt') {
    wrote = await mirrorMessage(hub, room, {
      client,
      sender: 'human',
      role: 'human',
      target: 'codex',
      text: stdinObj?.prompt ?? stdinObj?.lastUserInput,
      sessionId,
    }) || wrote;
  }

  if (event === 'stop' && client === 'agy') {
    const records = await readJsonl(stdinObj?.transcriptPath);
    let userIndex = -1;
    let userStepIndex = null;
    let userText = '';
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i]?.type === 'USER_INPUT') {
        userIndex = i;
        userStepIndex = records[i]?.step_index ?? i;
        userText = extractUserInput(textFromTranscriptRecord(records[i]));
        break;
      }
    }
    if (userIndex >= 0) {
      wrote = await mirrorMessage(hub, room, {
        client,
        sender: 'human',
        role: 'human',
        target: 'agy',
        text: userText,
        sessionId,
        stepIndex: userStepIndex,
      }) || wrote;
      for (let i = records.length - 1; i > userIndex; i -= 1) {
        if (records[i]?.type === 'PLANNER_RESPONSE') {
          const reply = textFromTranscriptRecord(records[i]);
          if (reply) {
            wrote = await mirrorMessage(hub, room, {
              client,
              sender: 'agy',
              role: 'planner',
              target: 'human',
              text: reply,
              sessionId,
              stepIndex: records[i]?.step_index ?? i,
            }) || wrote;
            break;
          }
        }
      }
    }
  }

  if (event === 'stop' && client === 'codex') {
    let reply = stdinObj?.last_assistant_message ?? stdinObj?.lastAssistantMessage;
    if (!reply && (stdinObj?.transcript_path || stdinObj?.transcriptPath)) {
      const records = await readJsonl(stdinObj.transcript_path || stdinObj.transcriptPath);
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const record = records[i];
        const role = record?.role || record?.message?.role || record?.type;
        if (role === 'assistant' || role === 'ASSISTANT' || role === 'assistant_message') {
          reply = textFromTranscriptRecord(record);
          if (reply) break;
        }
      }
    }
    wrote = await mirrorMessage(hub, room, {
      client,
      sender: 'codex',
      role: 'implementer',
      target: 'human',
      text: reply,
      sessionId,
    }) || wrote;
  }

  if (wrote) {
    await advanceMirrorCursorSafely(hub, room.id, client, prevCount);
  }
  return wrote;
}

export async function runHook({
  client,
  event,
  cwd,
  dataDir = DEFAULT_DATA_DIR,
  stdinText = '',
  maxChars = DEFAULT_MAX_CHARS,
  hub: injectedHub = null,
  env = process.env,
} = {}) {
  const normClient = normalizeHookClient(client);
  const normEvent = normalizeHookEvent(event);

  if (!normClient || !normEvent) {
    return {
      exitCode: 0,
      stdout: '',
      matched: false,
      injected: false,
      skipped: true,
      reason: 'invalid-client-or-event',
    };
  }

  const stdinObj = parseStdinJson(stdinText);

  // Debounce Antigravity mid-turn PreInvocation calls (invocationNum > 0)
  if (
    normClient === 'agy' &&
    normEvent === 'pre-invocation' &&
    stdinObj &&
    typeof stdinObj.invocationNum === 'number' &&
    stdinObj.invocationNum > 0
  ) {
    return {
      exitCode: 0,
      stdout: '',
      matched: false,
      injected: false,
      skipped: true,
      reason: 'mid-turn-invocation',
    };
  }

  // Zero-touch fast path: if no rooms.json exists yet, remain completely silent without creating dirs
  if (!injectedHub) {
    const roomsFile = path.join(path.resolve(dataDir), 'rooms.json');
    if (!(await fileExists(roomsFile))) {
      return {
        exitCode: 0,
        stdout: '',
        matched: false,
        injected: false,
        reason: 'no-rooms-file',
      };
    }
  }

  const hub = injectedHub || createSharedHub({ dataDir });
  const candidates = collectCandidateCwds(cwd, stdinObj);

  let matchedRoom = null;
  const sessionId = getSessionId(normClient, stdinObj);
  if (sessionId && hub.store && typeof hub.store.listRooms === 'function') {
    const rooms = await hub.store.listRooms();
    const sessionField = normClient === 'agy' ? 'agySessionId' : 'codexSessionId';
    matchedRoom = rooms.find((room) => String(room?.[sessionField] || '') === sessionId) || null;
  }
  for (const candidate of candidates) {
    if (matchedRoom) break;
    matchedRoom = await hub.findRoomByCwd(candidate);
    if (matchedRoom) break;
  }

  // Strict multi-project isolation: unbound workspace -> immediate empty stdout, exit 0
  if (!matchedRoom) {
    return {
      exitCode: 0,
      stdout: '',
      matched: false,
      injected: false,
      reason: 'unbound-directory',
    };
  }

  if (matchedRoom.mirrorDesktopChat !== false && env?.KILONOVA_INTERNAL_CHILD !== '1') {
    await mirrorDesktopEvent(hub, matchedRoom, normClient, normEvent, stdinObj);
  }

  if (normEvent === 'stop') {
    return {
      exitCode: 0,
      stdout: '',
      matched: true,
      injected: false,
      roomId: matchedRoom.id,
      client: normClient,
      event: normEvent,
      reason: 'stop-mirror-only',
    };
  }

  // Peek first without advancing cursor so we only write/advance if there is something to inject
  const peekCtx = await hub.getIncrementalContext(matchedRoom.id, normClient, {
    includeFullMessages: false,
    maxMessages: 8,
    advanceCursor: false,
    includeDiff: false,
  });

  if (!hasIncrementalDelta(peekCtx, normEvent)) {
    return {
      exitCode: 0,
      stdout: '',
      matched: true,
      injected: false,
      roomId: matchedRoom.id,
      reason: 'no-unseen-updates',
    };
  }

  // Advance cursor now that we are injecting updates
  const ctx = await hub.getIncrementalContext(matchedRoom.id, normClient, {
    includeFullMessages: false,
    maxMessages: 8,
    advanceCursor: true,
    includeDiff: false,
  });

  const markdown = formatLayeredContext(ctx, { maxChars });
  const userMarkdown = buildUserMarkdownBanner(ctx);
  const payload = buildHookPayload({
    client: normClient,
    event: normEvent,
    markdown,
    userMarkdown,
  });

  return {
    exitCode: 0,
    stdout: payload ? JSON.stringify(payload) : '',
    matched: true,
    injected: Boolean(payload),
    roomId: matchedRoom.id,
    client: normClient,
    event: normEvent,
    payload,
    markdown,
  };
}
