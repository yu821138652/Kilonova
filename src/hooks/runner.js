import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_DATA_DIR, isPathWithin, normalizeProjectPath } from '../store.js';
import { createSharedHub } from '../hub.js';
import os from 'node:os';
import { getAgyConversationInfo, writeAgyHostCache } from '../cli-detect.js';
import { isPoisonedSessionReply } from '../adapters/base.js';

export const AGY_HOOK_MAX_CHARS = 12000;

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

function isDialogue(m) {
  return ['human', 'agy', 'codex'].includes(m.sender) && (!m.kind || ['chat', 'sync'].includes(m.kind))
    && (m.text?.trim() || m.attachments?.length || m.tools?.length)
    && !isPoisonedSessionReply(m.text) && !/^⚠️?\s*.*执行出错/.test(m.text?.trim());
}

function dialogueLine(m, full = false) {
  const role = { human: 'Human', agy: 'Antigravity', codex: 'Codex' }[m.sender] || m.sender;
  const images = (m.attachments || []).map(a => full ? a.path || a.name : a.name || a.fileName);
  const tools = (m.tools || []).slice(-4).map(t => compactLine([t.name, t.status, t.summary].filter(Boolean).join(' '), 90));
  const details = [
    images.length && '[Attached images: ' + images.join(', ') + ']',
    tools.length && '[Tools: ' + tools.join(', ') + ']',
  ].filter(Boolean).join(' ');
  const text = full ? m.text || '' : compactLine(m.text, 1000);
  return '**' + role + '** ' + [text, details].filter(Boolean).join(' ');
}

async function saveDesktopSync(hub, ctx) {
  const dir = hub.store.getRoomDir(ctx.room.id);
  const file = path.resolve(dir, 'desktop-sync-' + ctx.client + '.md');
  const lines = ['# Kilonova · ' + ctx.room.name, ctx.snapshotAt, ''];
  if (ctx.recentContext.length) {
    lines.push('## Recent context', ...ctx.recentContext.map(m => dialogueLine(m, true)));
  }
  lines.push('## Unseen Kilonova Dialogue', ...ctx.unseenMessages.map(m => dialogueLine(m, true)));
  await fs.mkdir(dir, { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, lines.join('\n\n'), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
  return file;
}

export function formatLayeredContext(ctx, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const { room, client, decisions = [], openTasks = [], leases = [], recentHandoffs = [], recentJobs = [] } = ctx;
  const lastSync = ctx.cursorBefore?.updatedAt;
  const ledgerChanged = !lastSync || isIsoAfter(ctx.ledger?.updatedAt, ctx.cursorBefore?.ledgerUpdatedAt);
  const limit = Math.max(120, Number(maxChars) || DEFAULT_MAX_CHARS);
  const header = '[Kilonova Shared Room: ' + compactLine(room.name, 80) + '] ' + room.id;
  const pointer = ctx.syncFile ? '完整记录请优先用 read_file 读取 `' + ctx.syncFile + '`。' : '';
  const footer = client === 'agy' ? pointer : [pointer, TRUNCATION_POINTER.trim()].filter(Boolean).join('\n');
  const dialogue = (ctx.unseenMessages || []).filter(isDialogue);
  const lines = [];
  if (dialogue.length) {
    lines.push('### Unseen Kilonova Dialogue (' + dialogue.length + ')');
    // Allocate space newest-first, then display those messages chronologically.
    const budget = limit - header.length - footer.length - lines[0].length - 6;
    let remaining = Math.max(0, budget);
    const selected = [];
    for (const message of dialogue.slice(-16).reverse()) {
      if (remaining < 30) break;
      const line = compactLine(dialogueLine(message), Math.min(1100, remaining - 1));
      selected.unshift(line);
      remaining -= line.length + 1;
    }
    lines.push(...selected);
  }
  if (ledgerChanged && decisions.length > 0) {
    lines.push('', '### Decisions');
    for (const d of decisions.slice(-5)) {
      lines.push(`- **${compactLine(d.title, 70)}** (${d.author || 'system'}): ${compactLine(d.summary, 140)}`);
    }
  }

  if (ledgerChanged && openTasks.length > 0) {
    lines.push('', '### Open Tasks');
    for (const t of openTasks.slice(-6)) {
      const owner = t.owner ? ` @${t.owner}` : '';
      const ev = t.evidence ? ` — ${compactLine(t.evidence, 90)}` : '';
      lines.push(`- [${t.status}] ${compactLine(t.title, 90)}${owner}${ev}`);
    }
  }

  if (leases.some(l => isIsoAfter(l.createdAt, lastSync))) {
    lines.push('', '### Active File Leases');
    for (const l of leases.slice(0, 6)) {
      const pats = Array.isArray(l.patterns) ? l.patterns.slice(0, 5).join(', ') : '';
      const reason = l.reason ? ` — ${compactLine(l.reason, 80)}` : '';
      lines.push(`- @${l.agent}: \`${pats}\`${reason}`);
    }
  }

  if (ledgerChanged && recentHandoffs.length > 0) {
    lines.push('', '### Recent Handoffs');
    for (const h of recentHandoffs.slice(-4)) {
      const route = h.to ? `${h.from} -> ${h.to}` : h.from;
      const files = Array.isArray(h.changedFiles) && h.changedFiles.length > 0
        ? ` [${h.changedFiles.slice(0, 4).join(', ')}]`
        : '';
      lines.push(`- (${route}): ${compactLine(h.summary, 160)}${files}`);
    }
  }

  if (recentJobs.some(j => isIsoAfter(j.completedAt || j.startedAt, lastSync))) {
    lines.push('', '### Recent Worker Jobs');
    for (const j of recentJobs.slice(0, 4)) {
      const summary = j.error
        ? ` — error: ${compactLine(j.error, 80)}`
        : (j.output ? ` — ${compactLine(j.output, 100)}` : '');
      lines.push(`- \`${j.id}\` [${j.status}] ${j.caller} -> ${j.target} (${j.action})${summary}`);
    }
  }

  const content = [header, ...lines].join('\n');
  if (!footer) return capMarkdown(content, limit);
  if (footer.length + 30 >= limit) return capMarkdown(content + '\n' + footer, limit);
  return content.slice(0, limit - footer.length - 2).trimEnd() + '\n\n' + footer;
}

function buildUserMarkdownBanner(ctx) {
  const dialogue = (ctx.unseenMessages || []).filter(isDialogue);
  const escape = value => String(value || '').replace(/([\\`*_<>\[\]])/g, '\\$1');
  const roomLabel = escape(compactLine(ctx.room.name, 60));
  let headline;
  if (dialogue.length > 0) {
    headline = '**Kilonova · ' + roomLabel + '** · 同步 ' + dialogue.length + ' 条对话';
  } else {
    const counts = [];
    if (ctx.decisions?.length) counts.push(ctx.decisions.length + ' 项决策');
    if (ctx.openTasks?.length) counts.push(ctx.openTasks.length + ' 项任务');
    if (ctx.recentHandoffs?.length) counts.push(ctx.recentHandoffs.length + ' 条交接');
    headline = '**Kilonova · ' + roomLabel + '** · ' + (counts.length ? '同步 ' + counts.join('、') : '已同步房间上下文');
  }
  const lines = [headline];
  for (const m of dialogue.slice(-4)) {
    lines.push('- **' + ({ human: '你', agy: 'Antigravity', codex: 'Codex' }[m.sender] || m.sender) + '** ' +
      escape(compactLine(m.text || (m.attachments?.length ? '附带图片' : '工具记录'), 105)));
  }
  if (ctx.syncFile) {
    lines.push('', '完整记录 `' + ctx.syncFile + '`');
  }
  return lines.join('\n');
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

const EPHEMERAL_SIDE_COMMAND_RE = /^(?:@\[[^\]]+\]\s*)*\/(?:btw|side)(?:\s|$|:|：)/i;
const SUPPRESS_STOP_TTL_MS = 15 * 60 * 1000;

function extractUserInput(value) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const tagged = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (tagged ? tagged[1] : raw).trim();
}

export function isEphemeralSidePrompt(value) {
  const clean = extractUserInput(value);
  return EPHEMERAL_SIDE_COMMAND_RE.test(clean);
}

export function isEphemeralSideEvent(stdinObj) {
  if (!stdinObj || typeof stdinObj !== 'object') return false;
  if (
    stdinObj.isSide === true ||
    stdinObj.isSideQuestion === true ||
    stdinObj.isBtw === true ||
    stdinObj.ephemeral === true
  ) {
    return true;
  }
  const tagFields = [
    stdinObj.mode,
    stdinObj.turnKind,
    stdinObj.turn_kind,
    stdinObj.chatMode,
    stdinObj.chat_mode,
    stdinObj.source,
    stdinObj.command,
    stdinObj.slashCommand,
    stdinObj.slash_command,
  ];
  for (const field of tagFields) {
    if (typeof field !== 'string') continue;
    const norm = field.trim().toLowerCase().replace(/^\//, '');
    if (norm === 'btw' || norm === 'side' || norm === 'side_question' || norm === 'side-question') {
      return true;
    }
  }
  return false;
}

function getMirrorStatePath(hub, roomId) {
  if (!hub?.store || typeof hub.store.getRoomDir !== 'function') return null;
  return path.join(hub.store.getRoomDir(roomId), 'mirror-state.json');
}

async function readMirrorState(hub, roomId) {
  const filePath = getMirrorStatePath(hub, roomId);
  if (!filePath) return {};
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function setSuppressNextStop(hub, roomId, client, sessionId, suppress) {
  const filePath = getMirrorStatePath(hub, roomId);
  if (!filePath) return;
  const clientKey = client === 'codex' ? 'codex' : 'agy';
  const state = await readMirrorState(hub, roomId);
  if (suppress) {
    state[clientKey] = {
      suppressNextStop: {
        sessionId: sessionId || null,
        at: Date.now(),
      },
    };
  } else if (state[clientKey]?.suppressNextStop) {
    delete state[clientKey].suppressNextStop;
  } else {
    return;
  }
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Non-fatal: mirror suppression state is best-effort
  }
}

async function consumeSuppressNextStop(hub, roomId, client, sessionId) {
  const filePath = getMirrorStatePath(hub, roomId);
  if (!filePath) return false;
  const clientKey = client === 'codex' ? 'codex' : 'agy';
  const state = await readMirrorState(hub, roomId);
  const entry = state[clientKey]?.suppressNextStop;
  if (!entry) return false;

  const fresh = typeof entry.at === 'number' && Date.now() - entry.at <= SUPPRESS_STOP_TTL_MS;
  const sessionMatches = !entry.sessionId || !sessionId || entry.sessionId === sessionId;
  if (!fresh || sessionMatches) {
    delete state[clientKey].suppressNextStop;
    try {
      await fs.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }
  return Boolean(fresh && sessionMatches);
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
    let changed = false;
    for (const key of ['cursors', 'desktopCursors']) {
      if (!ledger[key] || typeof ledger[key] !== 'object') {
        if (key === 'cursors') ledger[key] = {};
        else continue;
      }
      const cur = ledger[key][clientKey];
      if (!cur) {
        if (key === 'cursors' && prevCount === 0) {
          ledger[key][clientKey] = { messageSeq: nextCount, ledgerUpdatedAt: null, updatedAt: null };
          changed = true;
        }
        continue;
      }
      // Only bump messageSeq when the client was already caught up to prevCount,
      // so unread peer messages and ledgerUpdatedAt are never swallowed.
      if ((cur.messageSeq || 0) >= prevCount) {
        ledger[key][clientKey] = {
          ...cur,
          messageSeq: nextCount,
        };
        changed = true;
      }
    }
    if (changed) {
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

  if (isEphemeralSideEvent(stdinObj)) {
    if (event === 'pre-invocation' || event === 'user-prompt') {
      await setSuppressNextStop(hub, room.id, client, sessionId, true);
    } else if (event === 'stop') {
      await consumeSuppressNextStop(hub, room.id, client, sessionId);
    }
    return false;
  }

  if (client === 'agy' && event === 'pre-invocation'
    && (!stdinObj || stdinObj.invocationNum === undefined || Number(stdinObj.invocationNum) === 0)) {
    const userText = extractUserInput(stdinObj?.lastUserInput);
    if (isEphemeralSidePrompt(userText)) {
      await setSuppressNextStop(hub, room.id, client, sessionId, true);
      return false;
    }
    await setSuppressNextStop(hub, room.id, client, sessionId, false);
    wrote = await mirrorMessage(hub, room, {
      client,
      sender: 'human',
      role: 'human',
      target: 'agy',
      text: userText,
      sessionId,
    }) || wrote;
  }

  if (client === 'codex' && event === 'user-prompt') {
    const userText = extractUserInput(stdinObj?.prompt ?? stdinObj?.lastUserInput);
    if (isEphemeralSidePrompt(userText)) {
      await setSuppressNextStop(hub, room.id, client, sessionId, true);
      return false;
    }
    await setSuppressNextStop(hub, room.id, client, sessionId, false);
    wrote = await mirrorMessage(hub, room, {
      client,
      sender: 'human',
      role: 'human',
      target: 'codex',
      text: userText,
      sessionId,
    }) || wrote;
  }

  if (event === 'stop' && client === 'agy') {
    const suppressed = await consumeSuppressNextStop(hub, room.id, client, sessionId);
    if (suppressed || isEphemeralSidePrompt(stdinObj?.lastUserInput)) {
      return false;
    }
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
    if (userIndex >= 0 && isEphemeralSidePrompt(userText)) {
      return false;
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
    const suppressed = await consumeSuppressNextStop(hub, room.id, client, sessionId);
    if (suppressed || isEphemeralSidePrompt(stdinObj?.prompt ?? stdinObj?.lastUserInput)) {
      return false;
    }
    const transcriptPath = stdinObj?.transcript_path || stdinObj?.transcriptPath;
    let transcriptRecords = null;
    if (transcriptPath) {
      transcriptRecords = await readJsonl(transcriptPath);
      for (let i = transcriptRecords.length - 1; i >= 0; i -= 1) {
        const record = transcriptRecords[i];
        const role = record?.role || record?.message?.role || record?.type;
        if (role === 'user' || role === 'USER' || role === 'user_message' || role === 'USER_INPUT') {
          if (isEphemeralSidePrompt(textFromTranscriptRecord(record))) {
            return false;
          }
          break;
        }
      }
    }
    let reply = stdinObj?.last_assistant_message ?? stdinObj?.lastAssistantMessage;
    if (!reply && transcriptRecords) {
      for (let i = transcriptRecords.length - 1; i >= 0; i -= 1) {
        const record = transcriptRecords[i];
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

function getRoomDesktopSessionId(room, client) {
  if (!room || typeof room !== 'object') return null;
  if (room.sessions && typeof room.sessions === 'object' && room.sessions[client]) {
    const id = room.sessions[client].desktopId;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  }
  const legacyField = client === 'agy' ? 'agySessionId' : 'codexSessionId';
  const legacy = room[legacyField];
  return typeof legacy === 'string' && legacy.trim() ? legacy.trim() : null;
}

async function findRoomsMatchingCwd(hub, candidate) {
  if (typeof hub.findRoomsByPath === 'function') {
    const res = await hub.findRoomsByPath(candidate);
    return Array.isArray(res) ? res : [];
  }
  if (hub.store && typeof hub.store.findRoomsByPath === 'function') {
    const res = await hub.store.findRoomsByPath(candidate);
    return Array.isArray(res) ? res : [];
  }
  if (hub.store && typeof hub.store.listRooms === 'function') {
    const rooms = await hub.store.listRooms();
    let bestLen = -1;
    let matches = [];
    for (const room of rooms) {
      if (!room?.projectPath || !isPathWithin(candidate, room.projectPath)) continue;
      const len = normalizeProjectPath(room.projectPath).length;
      if (len > bestLen) {
        bestLen = len;
        matches = [room];
      } else if (len === bestLen) {
        matches.push(room);
      }
    }
    return matches;
  }
  const single = typeof hub.findRoomByCwd === 'function' ? await hub.findRoomByCwd(candidate) : null;
  return single ? [single] : [];
}

async function desktopParent(id, env, dataDir) {
  const file = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  if (await fileExists(file)) {
    let db;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(file, { readOnly: true });
      const row = db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?').get(id);
      if (row?.parent_id) return row.parent_id;
    } catch {
      // Node versions without SQLite and older Desktop schemas use the host API.
    } finally {
      db?.close();
    }
  }
  const info = await getAgyConversationInfo(id, { env, dataDir, timeoutMs: 650 });
  return info?.metadata?.parentConversationId || info?.conversation?.metadata?.parentConversationId || null;
}

async function resolveHookRoom(hub, normClient, sessionId, candidates, resolveParent) {
  // 1. Exact desktop session binding always wins
  if (sessionId) {
    let matched = null;
    if (typeof hub.findRoomByDesktopSession === 'function') {
      matched = await hub.findRoomByDesktopSession(normClient, sessionId);
    } else if (hub.store && typeof hub.store.findRoomByDesktopSession === 'function') {
      matched = await hub.store.findRoomByDesktopSession(normClient, sessionId);
    } else if (hub.store && typeof hub.store.listRooms === 'function') {
      const rooms = await hub.store.listRooms();
      matched = rooms.find((room) => getRoomDesktopSessionId(room, normClient) === sessionId) || null;
    }
    if (matched) {
      return { room: matched, reason: 'matched-desktop-session' };
    }
  }

  if (normClient === 'agy' && sessionId && hub.findRoomByDesktopSession && hub.bindDesktopSession) {
    const visited = new Set([sessionId]);
    let id = sessionId;
    while (visited.size <= 24) {
      id = await resolveParent(id);
      if (!id || visited.has(id)) break;
      visited.add(id);
      const ancestor = await hub.findRoomByDesktopSession('agy', id);
      if (!ancestor) continue;
      const room = await hub.bindDesktopSession(ancestor.id, 'agy', sessionId);
      return { room, reason: 'matched-forked-desktop-session' };
    }
  }

  // 2. Fallback to cwd with strict anti-cross-talk guards when a desktop sessionId is present
  for (const candidate of candidates) {
    const matchingRooms = await findRoomsMatchingCwd(hub, candidate);
    if (matchingRooms.length === 0) continue;

    if (!sessionId) {
      return { room: matchingRooms[0], reason: 'matched-cwd-no-session' };
    }

    if (matchingRooms.length > 1) {
      return {
        room: null,
        reason: 'ambiguous-multi-room-for-unbound-session',
      };
    }

    const onlyRoom = matchingRooms[0];
    const boundDesktopId = getRoomDesktopSessionId(onlyRoom, normClient);
    if (boundDesktopId && boundDesktopId !== sessionId) {
      return {
        room: null,
        reason: 'session-bound-to-different-conversation',
      };
    }

    // Single room in directory with no desktop session bound yet for this client -> auto-claim cleanly
    if (!boundDesktopId) {
      if (typeof hub.bindDesktopSession === 'function') {
        const claimed = await hub.bindDesktopSession(onlyRoom.id, normClient, sessionId).catch(() => null);
        return { room: claimed || onlyRoom, reason: 'claimed-unbound-single-room' };
      }
      if (hub.store && typeof hub.store.bindDesktopSession === 'function') {
        const claimed = await hub.store.bindDesktopSession(onlyRoom.id, normClient, sessionId).catch(() => null);
        return { room: claimed || onlyRoom, reason: 'claimed-unbound-single-room' };
      }
    }

    return { room: onlyRoom, reason: 'matched-single-room' };
  }

  return { room: null, reason: 'unbound-directory' };
}

export async function runHook({
  client,
  event,
  cwd,
  dataDir = DEFAULT_DATA_DIR,
  stdinText = '',
  maxChars,
  resolveParent = desktopParent,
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

  // Never mirror or re-inject context into Kilonova's own spawned worker/relay child processes.
  if (env?.KILONOVA_INTERNAL_CHILD === '1') {
    return {
      exitCode: 0,
      stdout: '',
      matched: false,
      injected: false,
      skipped: true,
      reason: 'internal-kilonova-child',
    };
  }

  const hostDir = injectedHub?.dataDir || dataDir;
  const hasHost = normClient === 'agy' && env?.ANTIGRAVITY_LS_ADDRESS && env?.ANTIGRAVITY_CSRF_TOKEN;
  if (hasHost && (injectedHub || await fileExists(path.resolve(hostDir)))) {
    await writeAgyHostCache(hostDir, { env }).catch(() => {});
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
  const sessionId = getSessionId(normClient, stdinObj);

  const resolved = await resolveHookRoom(hub, normClient, sessionId, candidates,
    id => resolveParent(id, env, hostDir));
  const matchedRoom = resolved.room;

  // Strict multi-project & multi-room isolation: unbound or ambiguous -> immediate empty stdout, exit 0
  if (!matchedRoom) {
    return {
      exitCode: 0,
      stdout: '',
      matched: false,
      injected: false,
      reason: resolved.reason || 'unbound-directory',
    };
  }

  // Opportunistically cache live Antigravity LS credentials & projectPath -> projectId for bound rooms
  if (hasHost && env.ANTIGRAVITY_PROJECT_ID) {
    await writeAgyHostCache(hub.dataDir || dataDir, {
      env,
      projectPath: matchedRoom.projectPath,
    }).catch(() => {});
  }

  if (matchedRoom.mirrorDesktopChat !== false) {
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

  const ctx = await hub.getIncrementalContext(matchedRoom.id, normClient, {
    desktopSync: true, advanceCursor: false, includeDiff: false,
  });
  const forked = resolved.reason === 'matched-forked-desktop-session';
  if (!forked && !hasIncrementalDelta(ctx, normEvent)) {
    return {
      exitCode: 0, stdout: '', matched: true, injected: false,
      roomId: matchedRoom.id, reason: 'no-unseen-updates',
    };
  }

  ctx.syncFile = await saveDesktopSync(hub, ctx);
  const markdown = formatLayeredContext(ctx, {
    maxChars: maxChars ?? (normClient === 'agy' ? AGY_HOOK_MAX_CHARS : DEFAULT_MAX_CHARS),
  });
  const userMarkdown = buildUserMarkdownBanner(ctx);
  const payload = buildHookPayload({
    client: normClient,
    event: normEvent,
    markdown,
    userMarkdown,
  });

  const stdout = payload ? JSON.stringify(payload) : '';
  if (stdout) await hub.acknowledgeDesktopSync(ctx);
  return {
    exitCode: 0,
    stdout,
    reason: resolved.reason,
    syncFile: ctx.syncFile,
    matched: true,
    injected: Boolean(payload),
    roomId: matchedRoom.id,
    client: normClient,
    event: normEvent,
    payload,
    markdown,
  };
}
