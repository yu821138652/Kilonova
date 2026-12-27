import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { EMPTY_MODEL_CATALOG, detectClis, detectModels } from '../cli-detect.js';
import { pickFolder } from '../folder-picker.js';
import { PACKAGE_VERSION } from '../version.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_RESOURCE_URI = 'ui://kilonova/room-pane';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const SERVER_INFO = Object.freeze({
  name: 'kilonova',
  version: PACKAGE_VERSION,
});

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MCP_APP_HTML_PATH = path.resolve(__dirname, '..', '..', 'public', 'mcp-app.html');
const CLI_CACHE_TTL_MS = 60 * 1000;
const MODEL_CATALOG_TTL_MS = 10 * 60 * 1000;

const ENTRYPOINT_TOOL_META = Object.freeze({
  ui: { resourceUri: APP_RESOURCE_URI },
  'ui/resourceUri': APP_RESOURCE_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Kilonova', hideFloatingComposer: true },
      { type: 'global', title: 'Kilonova' },
    ],
  },
});

export const MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'kilonova_room_bind',
    title: 'Bind Kilonova Room',
    description:
      'Bind or create a Kilonova shared collaboration room for a project directory (pass createNew=true to create a distinct room for the same project). Call kilonova_room_sync afterward to open or refresh the Kilonova side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Absolute path to the project directory.' },
        name: { type: 'string', description: 'Optional human-friendly room name.' },
        caller: { type: 'string', enum: ['agy', 'codex'], description: 'Calling agent identity (agy or codex).' },
        roleMode: { type: 'string', enum: ['split', 'dual-write'] },
        permissionMode: { type: 'string', enum: ['sandbox-approve', 'full-auto'] },
        maxRelayTurns: { type: 'number', description: 'Maximum autonomous relay turns (1-20).' },
        agySessionId: { type: 'string', description: 'Antigravity desktop conversationId to bind to this room.' },
        codexSessionId: { type: 'string', description: 'Codex desktop session/thread ID to bind to this room.' },
        agyDesktopSessionId: { type: 'string', description: 'Explicit alias for Antigravity desktop conversationId.' },
        codexDesktopSessionId: { type: 'string', description: 'Explicit alias for Codex desktop session/thread ID.' },
        force: { type: 'boolean', description: 'When true, transfer desktop session binding from another room if already bound.' },
        provider: { type: 'object', additionalProperties: true },
        providerId: { type: 'string' },
        agyProviderId: { type: ['string', 'null'] },
        codexProviderId: { type: ['string', 'null'] },
        agyFallbackProviderId: { type: ['string', 'null'] },
        codexFallbackProviderId: { type: ['string', 'null'] },
        agyModel: { type: 'string' },
        codexModel: { type: 'string' },
        agyEffort: { type: 'string' },
        codexEffort: { type: 'string' },
        mirrorDesktopChat: { type: 'boolean', description: 'Mirror direct Antigravity/Codex desktop chats into this room.' },
        language: { type: 'string', enum: ['zh', 'en'], description: 'Preferred dialogue language for Antigravity and Codex (zh or en).' },
        createNew: { type: 'boolean', description: 'Always create a new room even if projectPath already has a bound room.' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'kilonova_room_sync',
    title: 'Kilonova',
    description:
      'Open or refresh the Kilonova side pane and read layered incremental collaboration updates (live streaming state, recent dialogue, pending approvals, decisions, open tasks, active file leases, recent handoffs, unseen messages, and workspace git diff summary).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory path (or subdirectory inside a bound room).' },
        roomId: { type: 'string', description: 'Explicit Kilonova room ID.' },
        caller: { type: 'string', enum: ['agy', 'codex'], description: 'Calling agent whose read cursor is checked/advanced.' },
        includeFullMessages: { type: 'boolean', description: 'Include full message texts instead of shortened previews.' },
        paneOnly: { type: 'boolean', description: 'Read the live pane without workspace diff, unseen dialogue or cursor changes.' },
        advanceCursor: { type: 'boolean', description: 'Advance caller read cursor after syncing (defaults to true only when caller is explicitly provided).' },
      },
    },
    _meta: ENTRYPOINT_TOOL_META,
  },
  {
    name: 'kilonova_collaborate',
    title: 'Start Autonomous Dual-Star Collaboration',
    description:
      'Launch an autonomous Swarm-style multi-round collaboration between Antigravity and Codex on a project goal (or steer/interrupt an active session). Call kilonova_room_sync afterward to open and watch the live Kilonova side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory path (auto-binds a room if not yet bound).' },
        roomId: { type: 'string', description: 'Explicit Kilonova room ID.' },
        goal: { type: 'string', description: 'Project goal, task specification, or steering instruction.' },
        images: { type: 'array', maxItems: 6, items: { type: 'object', properties: {
          name: { type: 'string' }, mimeType: { type: 'string' }, dataUrl: { type: 'string' }, data: { type: 'string' },
        } } },
        target: {
          type: 'string',
          enum: ['auto', 'agy', 'codex', 'all'],
          description: 'Routing target: auto (Antigravity plans then relays to Codex), agy, codex, or all.',
        },
        mode: {
          type: 'string',
          enum: ['queue', 'interrupt'],
          description: 'queue (run after active turn or concurrently on peer channel) or interrupt (immediately abort targeted active turn and steer).',
        },
        interruptTarget: {
          type: 'string',
          enum: ['all', 'agy', 'codex'],
          description: 'Optional specific agent to interrupt when mode="interrupt" (defaults to target if busy, else all).',
        },
        maxRelayTurns: { type: 'number', description: 'Optional max autonomous relay rounds for this room.' },
      },
      required: [],
    },
  },
  {
    name: 'kilonova_room_control',
    title: 'Control Kilonova Room',
    description:
      'Create a new room (supports multiple rooms per project), update settings (roleMode/permissionMode/maxRelayTurns/name), interrupt active turns, resolve inline permission approvals, or delete a Kilonova collaboration room.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'interrupt', 'approve', 'delete', 'restart', 'pick_folder', 'bind_session', 'create_desktop_conversation', 'export_desktop_sync', 'get_attachment', 'load_messages', 'save_provider', 'delete_provider', 'test_provider', 'get_diff'],
          description: 'Room control action to perform (includes get_diff for line-by-line diff review, provider management, desktop session binding, and lifecycle controls).',
        },
        roomId: { type: 'string' },
        projectPath: { type: 'string' },
        name: { type: 'string' },
        client: { type: 'string', enum: ['agy', 'codex'], description: 'Desktop client identity (for action="bind_session" or "export_desktop_sync").' },
        sessionId: { type: 'string', description: 'Desktop conversation/thread ID to bind, or empty string to unbind (for action="bind_session").' },
        force: { type: 'boolean', description: 'Transfer desktop session binding from another room if already bound.' },
        seedPrompt: { type: 'boolean', description: 'When true with create_desktop_conversation, seed the new Antigravity Desktop conversation with the synced Kilonova context.' },
        agySessionId: { type: 'string', description: 'Antigravity desktop conversationId to bind on room creation.' },
        codexSessionId: { type: 'string', description: 'Codex desktop session/thread ID to bind on room creation.' },
        agyDesktopSessionId: { type: 'string' },
        codexDesktopSessionId: { type: 'string' },
        roleMode: { type: 'string', enum: ['split', 'dual-write'] },
        permissionMode: { type: 'string', enum: ['sandbox-approve', 'full-auto'] },
        maxRelayTurns: { type: 'number' },
        provider: { type: 'object', additionalProperties: true },
        providerId: { type: 'string' },
        agyProviderId: { type: ['string', 'null'] },
        codexProviderId: { type: ['string', 'null'] },
        agyFallbackProviderId: { type: ['string', 'null'] },
        codexFallbackProviderId: { type: ['string', 'null'] },
        agyModel: { type: 'string' },
        codexModel: { type: 'string' },
        agyEffort: { type: 'string' },
        codexEffort: { type: 'string' },
        mirrorDesktopChat: { type: 'boolean', description: 'Mirror direct Antigravity/Codex desktop chats into this room.' },
        language: { type: 'string', enum: ['zh', 'en'], description: 'Preferred dialogue language (zh or en).' },
        attachmentId: { type: 'string' },
        beforeOffset: { type: 'integer', minimum: 0, description: 'Exclusive byte cursor returned by the previous message page.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 40 },
        target: { type: 'string', enum: ['all', 'agy', 'codex'], description: 'Target agent to interrupt (for action="interrupt", defaults to "all").' },
        approvalId: { type: 'string', description: 'Pending approval ID (for action="approve").' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'Approval decision (for action="approve").' },
      },
      required: ['action'],
    },
  },
  {
    name: 'kilonova_record_handoff',
    title: 'Record Handoff & Ledger Update',
    description:
      'Persist a structured handoff, architectural decision, or task status update with changed files and test evidence into the shared Kilonova room ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        roomId: { type: 'string' },
        from: { type: 'string', enum: ['agy', 'codex'] },
        to: { type: 'string', enum: ['agy', 'codex'] },
        summary: { type: 'string', description: 'Concise handoff summary.' },
        decision: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['title', 'summary'],
        },
        task: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string', enum: ['open', 'in_progress', 'done', 'blocked'] },
            owner: { type: 'string' },
            evidence: { type: 'string' },
          },
          required: ['title', 'status'],
        },
        changedFiles: { type: 'array', items: { type: 'string' } },
        testEvidence: { type: 'string' },
      },
      required: ['from', 'summary'],
    },
  },
  {
    name: 'kilonova_lease_files',
    title: 'Manage Advisory File Leases',
    description:
      'Claim, release, or list advisory file leases in a Kilonova room to prevent overlapping edits between Antigravity and Codex.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        roomId: { type: 'string' },
        action: { type: 'string', enum: ['claim', 'release', 'list'] },
        agent: { type: 'string', enum: ['agy', 'codex'] },
        patterns: { type: 'array', items: { type: 'string' }, description: 'File paths or glob patterns to reserve.' },
        reason: { type: 'string' },
        leaseId: { type: 'string' },
        ttlMinutes: { type: 'number', description: 'Lease TTL in minutes (default 15).' },
      },
      required: ['action', 'agent'],
    },
  },
  {
    name: 'kilonova_delegate',
    title: 'Delegate Task to Peer Agent',
    description:
      'Run or enqueue a semantic worker job on the peer agent (Codex or Antigravity): implement, review, adversarial_review, plan, or ask. Prefer async=true and immediately call kilonova_room_sync so the Kilonova side pane opens and streams live progress.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        roomId: { type: 'string' },
        caller: { type: 'string', enum: ['agy', 'codex'] },
        target: { type: 'string', enum: ['codex', 'agy'] },
        action: { type: 'string', enum: ['implement', 'review', 'adversarial_review', 'plan', 'ask'] },
        prompt: { type: 'string', description: 'Task specification or review prompt.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Bounded list of allowed/focus files.' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'Explicit verification criteria.' },
        async: { type: 'boolean', description: 'Run asynchronously in background and return jobId immediately.' },
        permissionMode: { type: 'string', enum: ['sandbox-approve', 'full-auto'] },
      },
      required: ['caller', 'target', 'action', 'prompt'],
    },
  },
  {
    name: 'kilonova_job_status',
    title: 'Inspect Worker Job Status',
    description:
      'List recent worker jobs or retrieve full status, output, tools, and changed files for a specific Kilonova worker job.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        roomId: { type: 'string' },
        jobId: { type: 'string' },
      },
    },
  },
  {
    name: 'kilonova_job_cancel',
    title: 'Cancel Running Worker Job',
    description: 'Cancel an active background Kilonova worker job cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        roomId: { type: 'string' },
        jobId: { type: 'string' },
      },
      required: ['jobId'],
    },
  },
]);

const FALLBACK_MCP_APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kilonova Collaboration Pane</title>
<style>
  body { margin: 0; padding: 16px; font-family: var(--font-sans, system-ui, sans-serif); background: var(--color-background-primary, #070a12); color: var(--color-text-primary, #e6edf7); }
  pre { white-space: pre-wrap; word-break: break-word; background: rgba(255,255,255,0.05); padding: 12px; border-radius: 8px; }
</style>
</head>
<body>
  <h3>Kilonova Collaboration Pane</h3>
  <pre id="out">Waiting for Kilonova tool result...</pre>
  <script>
    window.addEventListener('message', (ev) => {
      const msg = ev.data;
      if (msg && msg.method === 'ui/notifications/tool-result') {
        document.getElementById('out').textContent = JSON.stringify(msg.params?.structuredContent ?? msg.params, null, 2);
      }
    });
  </script>
</body>
</html>`;

function truncateText(text, maxLen) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}… [truncated ${text.length - maxLen} chars]`;
}

function summarizeToolDetail(detail) {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === 'string') return truncateText(detail, 1200);
  if (typeof detail !== 'object') return detail;
  const out = {};
  if (detail.command) out.command = truncateText(String(detail.command), 500);
  if (detail.cwd) out.cwd = String(detail.cwd);
  if (detail.exitCode !== undefined && detail.exitCode !== null) out.exitCode = detail.exitCode;
  if (detail.durationMs !== undefined && detail.durationMs !== null) out.durationMs = detail.durationMs;
  if (Array.isArray(detail.paths) && detail.paths.length > 0) out.paths = detail.paths.slice(0, 20);
  if (detail.output) out.output = truncateText(String(detail.output), 1500);
  if (detail.error) out.error = truncateText(typeof detail.error === 'string' ? detail.error : JSON.stringify(detail.error), 600);
  if (detail.kind) out.kind = detail.kind;
  if (detail.status) out.status = detail.status;
  if (Object.keys(out).length === 0) {
    try {
      return truncateText(JSON.stringify(detail), 800);
    } catch {
      return null;
    }
  }
  return out;
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.slice(-25).map((t) => ({
    toolId: t?.toolId || null,
    name: t?.name || 'tool',
    status: t?.status || 'done',
    summary: truncateText(typeof t?.summary === 'string' ? t.summary : String(t?.summary ?? ''), 300),
    detail: summarizeToolDetail(t?.detail),
  }));
}

function normalizeRichMessage(m, { textCap = null, thoughtCap = null } = {}) {
  if (!m || typeof m !== 'object') return null;
  const rawText = String(m.text || '');
  const rawThought = m.thought ? String(m.thought) : '';
  return {
    id: m.id,
    roomId: m.roomId || null,
    turnId: m.turnId ?? null,
    sender: m.sender || 'system',
    role: m.role || null,
    target: m.target ?? null,
    kind: m.kind || 'chat',
    text: Number.isFinite(textCap) && textCap > 0 ? truncateText(rawText, textCap) : rawText,
    thought: rawThought
      ? (Number.isFinite(thoughtCap) && thoughtCap > 0 ? truncateText(rawThought, thoughtCap) : rawThought)
      : '',
    tools: normalizeTools(m.tools),
    attachments: (m.attachments || []).map(({ id, kind, name, mimeType, fileName, size, createdAt }) => ({ id, kind, name, mimeType, fileName, size, createdAt })),
    aborted: Boolean(m.aborted),
    relayTurn: m.relayTurn ?? null,
    status: m.status || null,
    meta: m.meta ?? null,
    createdAt: m.createdAt || null,
    completedAt: m.completedAt ?? null,
  };
}

function normalizeLedger(ledger) {
  const src = ledger && typeof ledger === 'object' ? ledger : {};
  return {
    decisions: Array.isArray(src.decisions) ? src.decisions.slice(-30) : [],
    tasks: Array.isArray(src.tasks) ? src.tasks.slice(-40) : [],
    handoffs: Array.isArray(src.handoffs) ? src.handoffs.slice(-30) : [],
    cursors: src.cursors && typeof src.cursors === 'object' ? src.cursors : {},
  };
}

function normalizeRoomSessionsSummary(room) {
  const s = room?.sessions;
  return {
    agy: {
      desktopId: s?.agy?.desktopId ?? (s ? null : (room?.agySessionId ?? null)),
      workerId: s?.agy?.workerId ?? null,
      relayId: s?.agy?.relayId ?? null,
    },
    codex: {
      desktopId: s?.codex?.desktopId ?? (s ? null : (room?.codexSessionId ?? null)),
      workerId: s?.codex?.workerId ?? null,
      relayId: s?.codex?.relayId ?? null,
    },
  };
}

function normalizeRoomSummary(room) {
  if (!room || typeof room !== 'object') return null;
  const sessions = normalizeRoomSessionsSummary(room);
  return {
    id: room.id,
    name: room.name,
    projectPath: room.projectPath,
    roleMode: room.roleMode || 'split',
    permissionMode: room.permissionMode || 'sandbox-approve',
    maxRelayTurns: Number(room.maxRelayTurns) || 6,
    agySessionId: room.agySessionId ?? null,
    codexSessionId: room.codexSessionId ?? null,
    sessions,
    agyProviderId: room.agyProviderId ?? null,
    codexProviderId: room.codexProviderId ?? null,
    agyFallbackProviderId: room.agyFallbackProviderId ?? null,
    codexFallbackProviderId: room.codexFallbackProviderId ?? null,
    agyModel: room.agyModel ?? null,
    codexModel: room.codexModel ?? null,
    agyEffort: room.agyEffort ?? null,
    codexEffort: room.codexEffort ?? null,
    mirrorDesktopChat: room.mirrorDesktopChat !== false,
    language: room.language || 'zh',
    updatedAt: room.updatedAt ?? null,
  };
}

function normalizeJobForList(job, maxOutputLen = 4000) {
  if (!job || typeof job !== 'object') return null;
  return {
    id: job.id,
    roomId: job.roomId,
    caller: job.caller,
    target: job.target,
    action: job.action,
    status: job.status,
    prompt: truncateText(job.prompt || '', 1200),
    output: truncateText(job.output || '', maxOutputLen),
    tools: normalizeTools(job.tools),
    changedFiles: Array.isArray(job.changedFiles) ? job.changedFiles.slice(0, 100) : [],
    sessionId: job.sessionId ?? null,
    error: job.error ?? null,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
  };
}

function normalizeConflicts(conflicts) {
  if (!Array.isArray(conflicts)) return [];
  return conflicts.map((c) => ({
    pattern: c?.pattern || c?.lease?.patterns?.[0] || '',
    matchedPath: c?.matchedPath || c?.pattern || '',
    heldBy: c?.heldBy || c?.lease?.agent || 'unknown',
    leaseId: c?.leaseId || c?.lease?.id || null,
    reason: c?.reason || c?.lease?.reason || '',
    expiresAt: c?.expiresAt || c?.lease?.expiresAt || null,
  }));
}

function normalizeMessages(messages, includeFull = true, maxCount = 40) {
  if (!Array.isArray(messages)) return [];
  // Frontend handles long messages via collapsible folding; preserve full text & thought without artificial caps.
  return messages
    .slice(-maxCount)
    .map((m) => normalizeRichMessage(m, { textCap: null, thoughtCap: null }))
    .filter(Boolean);
}

function normalizeLiveStatus(status, room) {
  if (status && typeof status === 'object') {
    const activeAgents = Array.isArray(status.activeAgents)
      ? status.activeAgents.filter((a) => a === 'agy' || a === 'codex')
      : (status.activeAgent ? [status.activeAgent] : []);
    const qLengths = status.queueLengths && typeof status.queueLengths === 'object'
      ? {
          agy: Number(status.queueLengths.agy) || 0,
          codex: Number(status.queueLengths.codex) || 0,
        }
      : { agy: 0, codex: 0 };
    return {
      activeAgent: status.activeAgent ?? activeAgents[0] ?? null,
      activeAgents,
      relayActive: Boolean(status.relayActive),
      turnCount: Number(status.turnCount) || 0,
      maxRelayTurns: Number(status.maxRelayTurns ?? room?.maxRelayTurns) || 6,
      queueLength: Number(status.queueLength) || (qLengths.agy + qLengths.codex),
      queueLengths: qLengths,
      agyStatus: status.agyStatus ?? null,
      codexStatus: status.codexStatus ?? null,
    };
  }
  return {
    activeAgent: null,
    activeAgents: [],
    relayActive: false,
    turnCount: 0,
    maxRelayTurns: Number(room?.maxRelayTurns) || 6,
    queueLength: 0,
    queueLengths: { agy: 0, codex: 0 },
    agyStatus: null,
    codexStatus: null,
  };
}

function normalizePendingApprovals(approvals) {
  if (!Array.isArray(approvals)) return [];
  return approvals.slice(0, 20).map((a) => ({
    approvalId: a.approvalId,
    turnId: a.turnId ?? null,
    agent: a.agent || 'codex',
    kind: a.kind || 'other',
    title: truncateText(a.title || 'Permission required', 300),
    command: a.command ? truncateText(String(a.command), 500) : null,
    paths: Array.isArray(a.paths) ? a.paths.slice(0, 20) : [],
    detail: summarizeToolDetail(a.detail),
    createdAt: a.createdAt || null,
  }));
}

function formatDiffSummary(diff) {
  if (!diff) return null;
  if (typeof diff === 'string') return truncateText(diff, 4000);
  if (typeof diff.summary === 'string' && diff.summary.trim()) {
    return truncateText(diff.summary.trim(), 4000);
  }
  if (Array.isArray(diff.files) && diff.files.length > 0) {
    const lines = diff.files.slice(0, 20).map((f) => `${f.status || 'M'} ${f.path}`);
    return `${diff.files.length} changed file(s): ${lines.join(', ')}`;
  }
  return null;
}

function buildPaneStructuredContent({
  tool,
  room = null,
  rooms = [],
  ledger = null,
  leases = [],
  conflicts = [],
  jobs = [],
  job = null,
  unseenMessages = [],
  recentMessages = [],
  history = null,
  liveStatus = null,
  activeMessage = null,
  activeMessages = null,
  pendingApprovals = [],
  clis = null,
  modelCatalog = null,
  desktopSync = null,
  diffSummary = null,
  notice = null,
  includeFullMessages = false,
}) {
  const normalizedActiveMessages = Array.isArray(activeMessages)
    ? activeMessages.map((m) => normalizeRichMessage(m, { textCap: null, thoughtCap: null })).filter(Boolean)
    : (activeMessage ? [normalizeRichMessage(activeMessage, { textCap: null, thoughtCap: null })].filter(Boolean) : []);
  const primaryActive = activeMessage
    ? normalizeRichMessage(activeMessage, { textCap: null, thoughtCap: null })
    : (normalizedActiveMessages[0] || null);
  return {
    tool,
    room: normalizeRoomSummary(room),
    rooms: Array.isArray(rooms)
      ? rooms.slice(0, 30).map((r) => ({
          id: r.id,
          name: r.name,
          busy: Boolean(r.busy),
          activeAgents: r.activeAgents || [],
          pendingApprovalsCount: r.pendingApprovalsCount || 0,
          latestMessageId: r.latestMessageId ?? null,
          projectPath: r.projectPath,
          roleMode: r.roleMode || 'split',
          permissionMode: r.permissionMode || 'sandbox-approve',
          maxRelayTurns: Number(r.maxRelayTurns) || 6,
          agySessionId: r.agySessionId ?? null,
          codexSessionId: r.codexSessionId ?? null,
          sessions: normalizeRoomSessionsSummary(r),
          agyProviderId: r.agyProviderId ?? null,
          codexProviderId: r.codexProviderId ?? null,
          agyFallbackProviderId: r.agyFallbackProviderId ?? null,
          codexFallbackProviderId: r.codexFallbackProviderId ?? null,
          agyModel: r.agyModel ?? null,
          codexModel: r.codexModel ?? null,
          agyEffort: r.agyEffort ?? null,
          codexEffort: r.codexEffort ?? null,
          mirrorDesktopChat: r.mirrorDesktopChat !== false,
          language: r.language || 'zh',
          updatedAt: r.updatedAt ?? null,
        }))
      : [],
    liveStatus: normalizeLiveStatus(liveStatus, room),
    activeMessage: primaryActive,
    activeMessages: normalizedActiveMessages,
    pendingApprovals: normalizePendingApprovals(pendingApprovals),
    clis: clis || {
      agy: { found: false, version: null },
      codex: { found: false, version: null },
    },
    modelCatalog: modelCatalog || EMPTY_MODEL_CATALOG,
    desktopSync: desktopSync || null,
    ledger: normalizeLedger(ledger),
    leases: Array.isArray(leases) ? leases.slice(0, 50) : [],
    conflicts: normalizeConflicts(conflicts),
    jobs: Array.isArray(jobs) ? jobs.slice(0, 20).map((j) => normalizeJobForList(j, 4000)) : [],
    job: job ? normalizeJobForList(job, 40000) : null,
    unseenMessages: normalizeMessages(unseenMessages, includeFullMessages, 25),
    hasMoreMessages: history?.hasMoreMessages ?? false,
    historyCursor: history?.historyCursor ?? 0,
    recentMessages: normalizeMessages(recentMessages, includeFullMessages, 40),
    diffSummary: diffSummary || null,
    notice: notice || null,
  };
}

function renderRoomOverviewMarkdown(structured, headerLine) {
  const lines = [headerLine];
  if (structured.notice) {
    lines.push('', structured.notice);
  }
  if (structured.room) {
    lines.push(
      '',
      `- **Room**: ${structured.room.name} (\`${structured.room.id}\`)`,
      `- **Project**: \`${structured.room.projectPath}\``,
      `- **Mode**: \`${structured.room.roleMode}\` | **Permission**: \`${structured.room.permissionMode}\` | **Max Relay Turns**: ${structured.room.maxRelayTurns}`,
    );
  }
  if (structured.liveStatus?.activeAgent) {
    lines.push(
      `- **Live Status**: \`${structured.liveStatus.activeAgent}\` active${structured.liveStatus.relayActive ? ' (auto-relay running)' : ''}`,
    );
  }
  if (structured.pendingApprovals.length > 0) {
    lines.push('', `### Pending Approvals (${structured.pendingApprovals.length})`);
    for (const a of structured.pendingApprovals) {
      lines.push(`- \`${a.approvalId}\` [${a.agent}] ${a.title}${a.command ? ` — \`${a.command}\`` : ''}`);
    }
  }

  const decisions = structured.ledger.decisions;
  const openTasks = structured.ledger.tasks.filter((t) => t.status !== 'done');
  const handoffs = structured.ledger.handoffs;

  if (decisions.length > 0) {
    lines.push('', `### Decisions (${decisions.length})`);
    for (const d of decisions.slice(-5)) {
      lines.push(`- **${d.title}**: ${truncateText(d.summary || '', 240)}`);
    }
  }
  if (openTasks.length > 0) {
    lines.push('', `### Open Tasks (${openTasks.length})`);
    for (const t of openTasks.slice(-8)) {
      lines.push(`- [${t.status}] **${t.title}**${t.owner ? ` (${t.owner})` : ''}`);
    }
  }
  if (structured.leases.length > 0) {
    lines.push('', `### Active File Leases (${structured.leases.length})`);
    for (const l of structured.leases) {
      lines.push(`- **${l.agent}**: ${(l.patterns || []).join(', ')}${l.reason ? ` — ${l.reason}` : ''}`);
    }
  }
  if (structured.conflicts.length > 0) {
    lines.push('', `### Lease Conflicts (${structured.conflicts.length})`);
    for (const c of structured.conflicts) {
      lines.push(`- Conflict on \`${c.matchedPath || c.pattern}\` held by **${c.heldBy}**${c.reason ? ` (${c.reason})` : ''}`);
    }
  }
  if (handoffs.length > 0) {
    lines.push('', `### Recent Handoffs (${handoffs.length})`);
    for (const h of handoffs.slice(-5)) {
      lines.push(`- **${h.from}${h.to ? ` -> ${h.to}` : ''}**: ${truncateText(h.summary || '', 300)}`);
    }
  }
  if (structured.jobs.length > 0) {
    lines.push('', `### Recent Worker Jobs (${structured.jobs.length})`);
    for (const j of structured.jobs.slice(0, 5)) {
      lines.push(`- \`${j.id}\` [${j.status}] ${j.caller} -> ${j.target} (${j.action})`);
    }
  }
  if (structured.diffSummary) {
    lines.push('', `### Workspace Diff`, structured.diffSummary);
  }
  return lines.join('\n');
}

async function listAllRooms(hub) {
  if (typeof hub.listRooms === 'function') {
    return await hub.listRooms();
  }
  if (hub.store && typeof hub.store.listRooms === 'function') {
    return await hub.store.listRooms();
  }
  return [];
}

async function getRoomById(hub, roomId) {
  if (!roomId) return null;
  if (typeof hub.getRoom === 'function') {
    return await hub.getRoom(roomId);
  }
  if (hub.store && typeof hub.store.getRoom === 'function') {
    return await hub.store.getRoom(roomId);
  }
  const rooms = await listAllRooms(hub);
  return rooms.find((r) => r.id === roomId) || null;
}

async function resolveRoom(hub, { roomId, projectPath, allowMostRecent = false, allowAmbiguous = false } = {}) {
  if (roomId) {
    const room = await getRoomById(hub, roomId);
    if (!room) {
      throw new Error(`Kilonova room not found: ${roomId}`);
    }
    return room;
  }

  if (projectPath && typeof projectPath === 'string' && projectPath.trim()) {
    const trimmedPath = projectPath.trim();
    const multiFinder = hub.findRoomsByPath || hub.store?.findRoomsByPath;
    if (typeof multiFinder === 'function') {
      const targetObj = hub.findRoomsByPath ? hub : hub.store;
      const matches = await multiFinder.call(targetObj, trimmedPath);
      if (Array.isArray(matches) && matches.length > 0) {
        if (matches.length > 1 && !allowAmbiguous) {
          const list = matches.map((r) => `${r.id} (${r.name})`).join(', ');
          throw new Error(
            `Multiple Kilonova rooms match "${trimmedPath}": ${list}. Pass an explicit roomId to avoid cross-talk.`,
          );
        }
        return matches[0];
      }
    } else {
      const finder = hub.findRoomByPath || hub.findRoomByCwd;
      if (typeof finder === 'function') {
        const found = await finder.call(hub, trimmedPath);
        if (found) return found;
      }
    }
    throw new Error(
      `No Kilonova room is bound to "${projectPath}". Call kilonova_room_bind with projectPath first.`,
    );
  }

  if (allowMostRecent) {
    const rooms = await listAllRooms(hub);
    if (rooms.length === 0) return null;
    const sorted = rooms.slice().sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
      return tb - ta;
    });
    return sorted[0];
  }

  throw new Error('Either roomId or projectPath is required.');
}

async function readRecentMessages(hub, roomId, limit = 40) {
  try {
    if (hub.store && typeof hub.store.getMessages === 'function') {
      return await hub.store.getMessages(roomId, { limit });
    }
    if (typeof hub.getMessages === 'function') {
      return await hub.getMessages(roomId, { limit });
    }
    if (hub.store && typeof hub.store.readMessages === 'function') {
      return await hub.store.readMessages(roomId, limit);
    }
  } catch {
    // Ignore storage read errors when building supplementary recentMessages.
  }
  return [];
}

async function fetchRoomState(hub, roomId, getCachedClis) {
  const liveStatePromise =
    typeof hub.getLiveRoomState === 'function'
      ? hub.getLiveRoomState(roomId).catch(() => null)
      : Promise.resolve(null);

  const [ledgerRes, leases, jobs, rooms, liveState, clis, desktopSync] = await Promise.all([
    hub.getLedger(roomId),
    hub.listLeases(roomId),
    hub.listJobs(roomId, { limit: 20 }),
    listAllRooms(hub),
    liveStatePromise,
    getCachedClis(),
    typeof hub.getDesktopSyncStatus === 'function'
      ? hub.getDesktopSyncStatus(roomId).catch(() => null)
      : Promise.resolve(null),
  ]);

  const ledger = ledgerRes?.ledger || ledgerRes || null;
  const page = !liveState?.recentMessages && hub.store?.getMessagesPage
    ? await hub.store.getMessagesPage(roomId, { limit: 40 }) : null;
  const recentMessages = liveState?.recentMessages ?? page?.messages ?? await readRecentMessages(hub, roomId, 40);

  const activeMessages = Array.isArray(liveState?.activeMessages)
    ? liveState.activeMessages
    : (liveState?.activeMessage ? [liveState.activeMessage] : []);

  return {
    ledger,
    leases,
    jobs,
    rooms,
    recentMessages,
    hasMoreMessages: liveState?.hasMoreMessages ?? page?.hasMore ?? false,
    historyCursor: liveState?.historyCursor ?? page?.nextCursor ?? 0,
    liveStatus: liveState?.status || null,
    activeMessage: liveState?.activeMessage || activeMessages[0] || null,
    activeMessages,
    pendingApprovals: Array.isArray(liveState?.pendingApprovals) ? liveState.pendingApprovals : [],
    clis,
    desktopSync,
  };
}

/**
 * Create a zero-dependency MCP stdio JSON-RPC 2.0 server backed by SharedHub.
 */
export function createMcpServer({
  dataDir = undefined,
  hub = null,
  mcpAppHtmlPath = null,
  detectClisFn = null,
  pickFolderFn = null,
  input = null,
  output = null,
  env = process.env,
} = {}) {
  let hubInstance = hub;
  let hubInitPromise = null;
  let started = false;
  let closed = false;
  let framingMode = 'ndjson'; // 'ndjson' | 'content-length'

  let rawBuffer = Buffer.alloc(0);
  const textDecoder = new StringDecoder('utf8');
  let lineRemainder = '';
  let inFlight = 0;
  let drainWaiters = [];

  let cliCache = null;
  let cliCacheAt = 0;
  let cliProbePromise = null;

  let modelCatalogCache = EMPTY_MODEL_CATALOG;
  let modelCatalogAt = 0;
  let modelCatalogProbe = null;

  function triggerModelCatalogRefresh({ force = false } = {}) {
    if (typeof detectClisFn === 'function') return null;
    const now = Date.now();
    const allOk = modelCatalogCache?.agy?.status === 'ok' && modelCatalogCache?.codex?.status === 'ok';
    const ttl = allOk ? MODEL_CATALOG_TTL_MS : 30 * 1000;
    if (!force && modelCatalogAt > 0 && now - modelCatalogAt < ttl) return null;
    if (modelCatalogProbe) return modelCatalogProbe;
    modelCatalogProbe = detectModels({ env })
      .then((catalog) => {
        if (catalog && catalog.agy && catalog.codex) {
          modelCatalogCache = catalog;
          modelCatalogAt = Date.now();
        }
        return modelCatalogCache;
      })
      .catch(() => modelCatalogCache)
      .finally(() => {
        modelCatalogProbe = null;
      });
    return modelCatalogProbe;
  }

  function getCachedModelCatalog({ force = false } = {}) {
    triggerModelCatalogRefresh({ force });
    return modelCatalogCache;
  }

  async function refreshModelCatalogNow() {
    if (typeof detectClisFn === 'function') return modelCatalogCache;
    modelCatalogCache = EMPTY_MODEL_CATALOG;
    modelCatalogAt = 0;
    modelCatalogProbe = null;
    const p = triggerModelCatalogRefresh({ force: true });
    if (p) await p;
    return modelCatalogCache;
  }

  function validateModelAgainstCatalog(agent, modelId, effort, catalog = modelCatalogCache) {
    const entry = catalog?.[agent];
    if (!entry || !['ok', 'configured'].includes(entry.status) || !Array.isArray(entry.models) || entry.models.length === 0) {
      return { modelId, effort };
    }
    let resolvedModel = modelId;
    let matchedObj = null;
    if (typeof modelId === 'string' && modelId.trim() && modelId.trim().toLowerCase() !== 'default') {
      const clean = modelId.trim();
      matchedObj = entry.models.find((m) => String(m.id || '').toLowerCase() === clean.toLowerCase());
      if (!matchedObj) {
        const validIds = entry.models.slice(0, 10).map((m) => m.id).join(', ');
        throw new Error(
          `${agent === 'agy' ? 'Antigravity' : 'Codex'} 不存在模型 "${clean}"，请从本机真实可用模型中选择：${validIds}`,
        );
      }
      resolvedModel = matchedObj.id;
    }
    if (typeof effort === 'string' && effort.trim() && effort.trim().toLowerCase() !== 'default') {
      const eff = effort.trim().toLowerCase();
      const targetModelObj = matchedObj || entry.models.find((m) => m.isDefault) || entry.models[0];
      if (targetModelObj && Array.isArray(targetModelObj.efforts) && targetModelObj.efforts.length > 0) {
        if (!targetModelObj.efforts.includes(eff)) {
          throw new Error(
            `模型 "${targetModelObj.id}" 不支持思考程度 "${eff}"，支持范围：${targetModelObj.efforts.join(', ')}`,
          );
        }
      }
    }
    return { modelId: resolvedModel, effort };
  }

  async function getCachedClis({ force = false } = {}) {
    const now = Date.now();
    if (!force && cliCache && now - cliCacheAt < CLI_CACHE_TTL_MS) {
      return cliCache;
    }
    if (force) {
      cliCache = null;
      cliCacheAt = 0;
      cliProbePromise = null;
    }
    if (!cliProbePromise) {
      const probe = typeof detectClisFn === 'function' ? detectClisFn : detectClis;
      cliProbePromise = Promise.resolve()
        .then(() => probe())
        .then((res) => {
          cliCache = {
            agy: {
              found: Boolean(res?.agy?.found),
              version: res?.agy?.version ?? null,
            },
            codex: {
              found: Boolean(res?.codex?.found),
              version: res?.codex?.version ?? null,
            },
          };
          cliCacheAt = Date.now();
          return cliCache;
        })
        .catch(() => ({
          agy: { found: false, version: null },
          codex: { found: false, version: null },
        }))
        .finally(() => {
          cliProbePromise = null;
        });
    }
    return await cliProbePromise;
  }

  function notifyIdle() {
    if (inFlight !== 0 || drainWaiters.length === 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function waitForIdle() {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => drainWaiters.push(resolve));
  }

  async function ensureHub() {
    if (hubInstance) {
      if (typeof hubInstance.init === 'function' && !hubInitPromise) {
        hubInitPromise = Promise.resolve(hubInstance.init());
      }
      if (hubInitPromise) await hubInitPromise;
      return hubInstance;
    }
    if (!hubInitPromise) {
      hubInitPromise = (async () => {
        const mod = await import('../hub.js');
        const created = mod.createSharedHub({ dataDir });
        if (typeof created.init === 'function') {
          await created.init();
        }
        hubInstance = created;
        return created;
      })();
    }
    return await hubInitPromise;
  }

  async function inlineKilonovaFilmAssets(html, htmlPath) {
    const assetDir = path.dirname(htmlPath);
    const readAsset = async (name) => {
      try {
        return await fs.readFile(path.join(assetDir, name), 'utf8');
      } catch {
        return '';
      }
    };
    const css = await readAsset('film.css');
    const engine = await readAsset('film-engine.js');
    const ui = await readAsset('film-ui.js');
    let result = html.replace(/<link\b[^>]*data-kilonova-film=["']css["'][^>]*>/gi, css ? `<style data-kilonova-film-inline="css">${css}</style>` : '');
    result = result.replace(/<script\b[^>]*data-kilonova-film=["']js["'][^>]*>\s*<\/script>/gi, (tag) => {
      const source = /film-engine\.js/i.test(tag) ? engine : ui;
      return source ? `<script data-kilonova-film-inline="js">${source}</script>` : '';
    });
    return result;
  }

  async function readMcpAppHtml() {
    const candidatePath =
      mcpAppHtmlPath ||
      env?.KILONOVA_MCP_APP_HTML ||
      DEFAULT_MCP_APP_HTML_PATH;
    try {
      const html = await fs.readFile(candidatePath, 'utf8');
      if (html && html.trim()) {
        return inlineKilonovaFilmAssets(html, candidatePath);
      }
    } catch {
      // Fall back to minimal embedded HTML if public/mcp-app.html is absent.
    }
    return FALLBACK_MCP_APP_HTML;
  }

  async function executeTool(name, args = {}) {
    const result = await executeToolInner(name, args);
    const activeHub = await ensureHub();
    if (result.structuredContent?.action === 'load_messages') return result;
    if (result.structuredContent && typeof activeHub.listProviders === 'function') {
      result.structuredContent.providers = await activeHub.listProviders();
      let room = result.structuredContent.room;
      if (!room && args.roomId && ['save_provider', 'delete_provider'].includes(args.action)) {
        room = await activeHub.store.getRoom(args.roomId);
        result.structuredContent.room = normalizeRoomSummary(room);
      }
      if (room) {
        const catalog = { ...(result.structuredContent.modelCatalog || modelCatalogCache) };
        for (const agent of ['agy', 'codex']) if (room[`${agent}ProviderId`] && !room[`${agent}ProviderId`].endsWith('-cli-default')) {
          const id = room[`${agent}ProviderId`];
          catalog[agent] = result.structuredContent.paneOnly
            ? activeHub.getPaneProviderCatalog(id)
            : await activeHub.testProvider(id, { force: false });
        }
        result.structuredContent.modelCatalog = catalog;
        if (!result.structuredContent.paneOnly && !result.structuredContent.desktopSync && room.id && typeof activeHub.getDesktopSyncStatus === 'function') {
          result.structuredContent.desktopSync = await activeHub.getDesktopSyncStatus(room.id).catch(() => null);
        }
      }
    }
    return result;
  }
  async function executeToolInner(name, args = {}) {
    const activeHub = await ensureHub();
    const safeArgs = args && typeof args === 'object' ? args : {};

    if (name === 'kilonova_room_bind') {
      const projectPath = typeof safeArgs.projectPath === 'string' ? safeArgs.projectPath.trim() : '';
      if (!projectPath) {
        throw new Error('kilonova_room_bind requires a non-empty projectPath.');
      }
      const caller = safeArgs.caller === 'codex' ? 'codex' : 'agy';
      const bound = await activeHub.bindRoom({
        projectPath,
        name: safeArgs.name,
        roleMode: safeArgs.roleMode,
        permissionMode: safeArgs.permissionMode,
        maxRelayTurns: safeArgs.maxRelayTurns,
        agySessionId: safeArgs.agySessionId,
        codexSessionId: safeArgs.codexSessionId,
        agyDesktopSessionId: safeArgs.agyDesktopSessionId ?? safeArgs.agySessionId,
        codexDesktopSessionId: safeArgs.codexDesktopSessionId ?? safeArgs.codexSessionId,
        force: Boolean(safeArgs.force),
        agyProviderId: safeArgs.agyProviderId,
        codexProviderId: safeArgs.codexProviderId,
        agyFallbackProviderId: safeArgs.agyFallbackProviderId,
        codexFallbackProviderId: safeArgs.codexFallbackProviderId,
        agyModel: safeArgs.agyModel,
        codexModel: safeArgs.codexModel,
        agyEffort: safeArgs.agyEffort,
        codexEffort: safeArgs.codexEffort,
        mirrorDesktopChat: safeArgs.mirrorDesktopChat,
        language: safeArgs.language,
        createNew: Boolean(safeArgs.createNew),
      });
      const room = bound.room;
      const [ctx, state] = await Promise.all([
        activeHub.getIncrementalContext(room.id, caller, {
          advanceCursor: false,
          includeDiff: true,
        }),
        fetchRoomState(activeHub, room.id, getCachedClis),
      ]);

      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        unseenMessages: ctx?.unseenMessages || [],
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        modelCatalog: getCachedModelCatalog(),
        diffSummary: formatDiffSummary(ctx?.diff),
        notice: bound.created
          ? `Created and bound Kilonova room "${room.name}".`
          : `Connected to existing Kilonova room "${room.name}".`,
      });

      return {
        content: [{ type: 'text', text: renderRoomOverviewMarkdown(structured, `## Kilonova Room Bound`) }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_room_sync') {
      const paneOnly = safeArgs.paneOnly === true;
      const caller = safeArgs.caller === 'codex' ? 'codex' : 'agy';
      const includeFullMessages = Boolean(safeArgs.includeFullMessages);
      const advanceCursor =
        safeArgs.advanceCursor !== undefined
          ? Boolean(safeArgs.advanceCursor)
          : Boolean(safeArgs.caller);

      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
        allowMostRecent: true,
        allowAmbiguous: true,
      });

      if (!room) {
        const clis = await getCachedClis();
        const structured = buildPaneStructuredContent({
          tool: name,
          room: null,
          rooms: [],
          clis,
          notice: 'No Kilonova room bound yet. Click "+ 新建" or call kilonova_room_bind with a projectPath to start.',
        });
        return {
          content: [{ type: 'text', text: structured.notice }],
          structuredContent: structured,
        };
      }

      const [ctx, state] = await Promise.all([
        paneOnly ? null : activeHub.getIncrementalContext(room.id, caller, {
          includeFullMessages,
          advanceCursor,
          includeDiff: true,
        }),
        fetchRoomState(activeHub, room.id, paneOnly ? () => {
          // CLI version checks can take seconds. Publish the result on the next poll.
          void getCachedClis();
          return cliCache;
        } : getCachedClis),
      ]);

      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        desktopSync: state.desktopSync,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        unseenMessages: ctx?.unseenMessages || [],
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        modelCatalog: getCachedModelCatalog(),
        diffSummary: formatDiffSummary(ctx?.diff),
        notice: ctx?.hasUpdates
          ? `Synced ${ctx.unseenCount || 0} unseen message(s) for ${caller}.`
          : `Room "${room.name}" is up to date (${state.recentMessages.length} recent message(s)).`,
        includeFullMessages,
      });

      if (paneOnly) {
        structured.paneOnly = true;
        structured.notice = null;
        return { content: [{ type: 'text', text: room.name || room.id }], structuredContent: structured };
      }

      const text =
        typeof ctx?.markdown === 'string' && ctx.markdown.trim()
          ? ctx.markdown.trim()
          : renderRoomOverviewMarkdown(structured, `## Kilonova Room Sync (${room.name})`);

      return {
        content: [{ type: 'text', text }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_collaborate') {
      const goal = typeof safeArgs.goal === 'string' ? safeArgs.goal.trim() : '';
      const images = Array.isArray(safeArgs.images) ? safeArgs.images : [];
      if (!goal && !images.length) {
        throw new Error('kilonova_collaborate requires a goal or images.');
      }
      const target = ['auto', 'agy', 'codex', 'all'].includes(safeArgs.target) ? safeArgs.target : 'auto';
      const mode = safeArgs.mode === 'interrupt' ? 'interrupt' : 'queue';

      let room = null;
      if (safeArgs.roomId) {
        room = await resolveRoom(activeHub, { roomId: safeArgs.roomId });
      } else if (safeArgs.projectPath && typeof safeArgs.projectPath === 'string' && safeArgs.projectPath.trim()) {
        const trimmedPath = safeArgs.projectPath.trim();
        const multiFinder = activeHub.findRoomsByPath || activeHub.store?.findRoomsByPath;
        if (typeof multiFinder === 'function') {
          const targetObj = activeHub.findRoomsByPath ? activeHub : activeHub.store;
          const matches = await multiFinder.call(targetObj, trimmedPath);
          if (Array.isArray(matches) && matches.length > 1) {
            const list = matches.map((r) => `${r.id} (${r.name})`).join(', ');
            throw new Error(
              `Multiple Kilonova rooms match "${trimmedPath}": ${list}. Pass an explicit roomId to start collaboration.`,
            );
          }
          room = Array.isArray(matches) ? (matches[0] || null) : null;
        } else {
          const finder = activeHub.findRoomByPath || activeHub.findRoomByCwd;
          room = typeof finder === 'function' ? await finder.call(activeHub, trimmedPath) : null;
        }
        if (!room) {
          const bound = await activeHub.bindRoom({
            projectPath: trimmedPath,
            maxRelayTurns: safeArgs.maxRelayTurns,
          });
          room = bound.room;
        }
      } else {
        throw new Error('kilonova_collaborate requires roomId or projectPath.');
      }

      if (!room) {
        throw new Error(
          'No Kilonova room found. Provide projectPath or roomId (or create a room first) to start collaboration.',
        );
      }

      if (typeof activeHub.collaborate !== 'function') {
        throw new Error('SharedHub.collaborate is not available in this Kilonova runtime.');
      }

      const interruptTarget = ['all', 'agy', 'codex'].includes(safeArgs.interruptTarget)
        ? safeArgs.interruptTarget
        : undefined;
      const collabRes = await activeHub.collaborate(room.id, {
        goal,
        images,
        target,
        mode,
        interruptTarget,
        maxRelayTurns: safeArgs.maxRelayTurns,
      });

      const updatedRoom = collabRes?.room || room;
      const state = await fetchRoomState(activeHub, updatedRoom.id, getCachedClis);
      const liveState = collabRes?.liveState || null;

      const structured = buildPaneStructuredContent({
        tool: name,
        room: updatedRoom,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        recentMessages: state.recentMessages,
        liveStatus: liveState?.status || state.liveStatus,
        activeMessage: liveState?.activeMessage ?? state.activeMessage,
        activeMessages: Array.isArray(liveState?.activeMessages) ? liveState.activeMessages : state.activeMessages,
        pendingApprovals: Array.isArray(liveState?.pendingApprovals) ? liveState.pendingApprovals : state.pendingApprovals,
        clis: state.clis,
        notice:
          mode === 'interrupt'
            ? `Interrupted active turn and dispatched steering instruction to ${target} in "${updatedRoom.name}".`
            : `Autonomous dual-star collaboration started in "${updatedRoom.name}" (target: ${target}). Watch live progress in the Kilonova pane.`,
        includeFullMessages: true,
      });

      structured.userMessage = normalizeRichMessage(collabRes?.userMessage);
      const md = [
        `## Kilonova Dual-Star Collaboration Started`,
        `- **Room**: ${updatedRoom.name} (\`${updatedRoom.id}\`)`,
        `- **Target**: \`${target}\` | **Mode**: \`${mode}\` | **Max Relay Turns**: ${updatedRoom.maxRelayTurns || 6}`,
        `- **Goal**: ${goal ? truncateText(goal, 600) : `[附带 ${images.length} 张图片]`}`,
        ``,
        `Antigravity and Codex are now collaborating autonomously. Open or refresh the **Kilonova Room** pane to watch live streaming, relay handoffs, tool calls, and inline approvals.`,
      ].join('\n');

      return {
        content: [{ type: 'text', text: md }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_room_control') {
      const action = safeArgs.action;
      if (['save_provider', 'delete_provider', 'test_provider'].includes(action)) {
        let provider = null, providerModels = null;
        if (action === 'save_provider') provider = await activeHub.saveProvider(safeArgs.provider || {});
        if (action === 'delete_provider') await activeHub.deleteProvider(safeArgs.providerId);
        if (action === 'test_provider') providerModels = await activeHub.testProvider(safeArgs.providerId);
        return { content: [{ type: 'text', text: action === 'test_provider' ? `连接状态：${providerModels.status}；模型数：${providerModels.models.length}` : 'API 来源预设已更新' }], structuredContent: { tool: name, action, provider, providerModels, providers: await activeHub.listProviders() } };
      }
      if (action === 'load_messages') {
        if (!safeArgs.roomId) throw new Error('load_messages requires roomId');
        const room = await resolveRoom(activeHub, { roomId: safeArgs.roomId });
        const { beforeOffset = null, limit = 40 } = safeArgs;
        if (beforeOffset !== null && !Number.isSafeInteger(beforeOffset)) throw new Error('Invalid beforeOffset');
        if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid limit');
        const page = await activeHub.store.getMessagesPage(room.id, { beforeOffset, limit: Math.min(limit, 100) });
        return {
          content: [{ type: 'text', text: String(page.messages.length) + ' messages' }],
          structuredContent: {
            tool: name, action, roomId: room.id, messages: normalizeMessages(page.messages, true, 100),
            hasMoreMessages: page.hasMore, historyCursor: page.nextCursor,
          },
        };
      }
      if (action === 'get_attachment') {
        const room = await resolveRoom(activeHub, { roomId: safeArgs.roomId, projectPath: safeArgs.projectPath });
        const att = await activeHub.store.readAttachment(room.id, safeArgs.attachmentId);
        if (!att) throw new Error('Attachment not found');
        return { content: [{ type: 'text', text: `Image ${att.fileName}` }], structuredContent: {
          tool: name, action, attachmentId: att.id, fileName: att.fileName, mimeType: att.mimeType, size: att.size,
          dataUrl: `data:${att.mimeType};base64,${att.buffer.toString('base64')}`,
        } };
      }
      if (action === 'export_desktop_sync') {
        const client = safeArgs.client === 'codex' ? 'codex' : 'agy';
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: true,
          allowAmbiguous: true,
        });
        if (!room) {
          throw new Error('No Kilonova room found to export desktop sync.');
        }
        if (typeof activeHub.buildDesktopSyncMarkdown !== 'function') {
          throw new Error('Desktop sync export is not supported by the active hub.');
        }
        const exported = await activeHub.buildDesktopSyncMarkdown(room.id, client, { writeFile: true });
        return {
          content: [{
            type: 'text',
            text: `已导出「${room.name}」的 ${client === 'agy' ? 'Antigravity' : 'Codex'} 桌面同步摘要（待同步 ${exported.pendingCount} 条对话），文件：\`${exported.syncFile}\``,
          }],
          structuredContent: {
            tool: name,
            action,
            ...exported,
          },
        };
      }
      if (action === 'get_diff') {
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: true,
          allowAmbiguous: true,
        });
        if (!room) throw new Error('No Kilonova room found to inspect diff.');
        const diff = await activeHub.getRoomDiff(room.id);
        return {
          content: [{ type: 'text', text: diff?.summary || '当前工作区干净，暂无未提交改动。' }],
          structuredContent: { tool: name, action, roomId: room.id, diff },
        };
      }
      if (!['create', 'update', 'interrupt', 'approve', 'delete', 'restart', 'pick_folder', 'bind_session', 'create_desktop_conversation', 'export_desktop_sync', 'get_attachment', 'load_messages', 'save_provider', 'delete_provider', 'test_provider', 'get_diff'].includes(action)) {
        throw new Error('kilonova_room_control requires action: "create" | "update" | "interrupt" | "approve" | "delete" | "restart" | "pick_folder" | "bind_session" | "create_desktop_conversation" | "export_desktop_sync" | "get_attachment" | "load_messages" | "save_provider" | "delete_provider" | "test_provider" | "get_diff".');
      }

      if (action === 'create_desktop_conversation') {
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: false,
          allowAmbiguous: false,
        });
        if (typeof activeHub.ensureAgyDesktopConversation !== 'function') {
          throw new Error('Desktop conversation creation is not supported by the active hub.');
        }
        const res = await activeHub.ensureAgyDesktopConversation(room.id, {
          forceCreate: Boolean(safeArgs.force),
          seedPrompt: Boolean(safeArgs.seedPrompt),
        });
        const updatedRoom = res?.room || room;
        const state = await fetchRoomState(activeHub, updatedRoom.id, getCachedClis);
        const notice = res.created
          ? `Created Antigravity Desktop conversation "${updatedRoom.name}" (${res.conversationId}) and bound it to this room.`
          : (res.reason === 'already-bound'
            ? `Room "${updatedRoom.name}" is already bound to Antigravity Desktop conversation (${res.conversationId}).`
            : `Could not create Antigravity Desktop conversation (${res.reason}).`);
        const structured = buildPaneStructuredContent({
          tool: name,
          room: updatedRoom,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: state.liveStatus,
          activeMessage: state.activeMessage,
          activeMessages: state.activeMessages,
          pendingApprovals: state.pendingApprovals,
          clis: state.clis,
          modelCatalog: getCachedModelCatalog(),
          notice,
          includeFullMessages: true,
        });
        structured.desktopConversation = {
          created: Boolean(res.created),
          conversationId: res.conversationId || null,
          reason: res.reason || null,
        };
        return {
          content: [{ type: 'text', text: notice }],
          structuredContent: structured,
        };
      }

      if (action === 'bind_session') {
        const client = safeArgs.client === 'codex' ? 'codex' : (safeArgs.client === 'agy' ? 'agy' : null);
        if (!client) {
          throw new Error('kilonova_room_control(action="bind_session") requires client ("agy" or "codex").');
        }
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: false,
          allowAmbiguous: false,
        });
        const rawSid = safeArgs.sessionId !== undefined
          ? safeArgs.sessionId
          : (client === 'agy'
            ? (safeArgs.agyDesktopSessionId ?? safeArgs.agySessionId)
            : (safeArgs.codexDesktopSessionId ?? safeArgs.codexSessionId));
        const normalizedSid = rawSid === null || rawSid === undefined || String(rawSid).trim() === ''
          ? null
          : String(rawSid).trim();
        const binder = activeHub.bindDesktopSession || activeHub.store?.bindDesktopSession;
        if (typeof binder !== 'function') {
          throw new Error('Desktop session binding is not supported by the active hub.');
        }
        const targetObj = activeHub.bindDesktopSession ? activeHub : activeHub.store;
        const updatedRoom = await binder.call(targetObj, room.id, client, normalizedSid, {
          force: Boolean(safeArgs.force),
        });
        const state = await fetchRoomState(activeHub, updatedRoom.id, getCachedClis);
        const notice = normalizedSid
          ? `Bound ${client} desktop session "${normalizedSid}" to room "${updatedRoom.name}".`
          : `Unbound ${client} desktop session from room "${updatedRoom.name}".`;
        const structured = buildPaneStructuredContent({
          tool: name,
          room: updatedRoom,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: state.liveStatus,
          activeMessage: state.activeMessage,
          activeMessages: state.activeMessages,
          pendingApprovals: state.pendingApprovals,
          clis: state.clis,
          modelCatalog: getCachedModelCatalog(),
          notice,
          includeFullMessages: true,
        });
        return {
          content: [{ type: 'text', text: notice }],
          structuredContent: structured,
        };
      }

      if (action === 'pick_folder') {
        const picker = typeof pickFolderFn === 'function' ? pickFolderFn : pickFolder;
        const picked = await picker({
          initialDir: typeof safeArgs.projectPath === 'string' ? safeArgs.projectPath : '',
          title: typeof safeArgs.name === 'string' && safeArgs.name.trim() ? safeArgs.name.trim() : '选择项目文件夹',
        });
        const cancelled = Boolean(picked?.cancelled || !picked?.path);
        const pickedPath = cancelled ? null : String(picked.path);
        return {
          content: [
            {
              type: 'text',
              text: cancelled ? '已取消选择文件夹。' : `已选择文件夹：${pickedPath}`,
            },
          ],
          structuredContent: {
            tool: name,
            action: 'pick_folder',
            cancelled,
            pickedPath,
          },
        };
      }

      if (action === 'restart') {
        if (typeof activeHub.restartRuntime === 'function') {
          await activeHub.restartRuntime();
        }
        const [clis, freshCatalog] = await Promise.all([
          getCachedClis({ force: true }),
          refreshModelCatalogNow(),
        ]);

        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: true,
        });

        const agyCount = freshCatalog?.agy?.models?.length || 0;
        const codexCount = freshCatalog?.codex?.models?.length || 0;
        const agyStatusTxt = freshCatalog?.agy?.status === 'ok'
          ? `AGY ${agyCount} 模型`
          : (freshCatalog?.agy?.status === 'auth_required' ? 'AGY 未登录' : 'AGY 未就绪');
        const codexStatusTxt = freshCatalog?.codex?.status === 'ok'
          ? `Codex ${codexCount} 模型`
          : 'Codex 未就绪';
        const restartNotice = `Kilonova 已重启重载：${agyStatusTxt} · ${codexStatusTxt}`;

        if (!room) {
          const structured = buildPaneStructuredContent({
            tool: name,
            room: null,
            rooms: [],
            clis,
            modelCatalog: freshCatalog,
            notice: restartNotice,
          });
          return {
            content: [{ type: 'text', text: restartNotice }],
            structuredContent: structured,
          };
        }

        const state = await fetchRoomState(activeHub, room.id, () => Promise.resolve(clis));
        const structured = buildPaneStructuredContent({
          tool: name,
          room,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: state.liveStatus,
          activeMessage: state.activeMessage,
          activeMessages: state.activeMessages,
          pendingApprovals: state.pendingApprovals,
          clis,
          modelCatalog: freshCatalog,
          notice: restartNotice,
          includeFullMessages: true,
        });
        return {
          content: [{ type: 'text', text: restartNotice }],
          structuredContent: structured,
        };
      }

      if (action === 'create') {
        const projectPath = typeof safeArgs.projectPath === 'string' ? safeArgs.projectPath.trim() : '';
        if (!projectPath) {
          throw new Error('kilonova_room_control(action="create") requires a non-empty projectPath.');
        }
        const bound = await activeHub.bindRoom({
          projectPath,
          name: safeArgs.name,
          roleMode: safeArgs.roleMode,
          permissionMode: safeArgs.permissionMode,
          maxRelayTurns: safeArgs.maxRelayTurns,
          agySessionId: safeArgs.agySessionId,
          codexSessionId: safeArgs.codexSessionId,
          agyDesktopSessionId: safeArgs.agyDesktopSessionId ?? safeArgs.agySessionId,
          codexDesktopSessionId: safeArgs.codexDesktopSessionId ?? safeArgs.codexSessionId,
          force: Boolean(safeArgs.force),
          agyProviderId: safeArgs.agyProviderId,
          codexProviderId: safeArgs.codexProviderId,
          agyFallbackProviderId: safeArgs.agyFallbackProviderId,
          codexFallbackProviderId: safeArgs.codexFallbackProviderId,
          agyModel: safeArgs.agyModel,
          codexModel: safeArgs.codexModel,
          agyEffort: safeArgs.agyEffort,
          codexEffort: safeArgs.codexEffort,
          mirrorDesktopChat: safeArgs.mirrorDesktopChat,
          language: safeArgs.language,
          createNew: true,
          autoCreateAgyDesktop: !safeArgs.agySessionId && !safeArgs.agyDesktopSessionId,
        });
        const room = bound.room;
        const state = await fetchRoomState(activeHub, room.id, getCachedClis);
        const agyNote = bound.agyDesktopCreation?.created
          ? ' (已同步创建同名 Antigravity 桌面对话)'
          : '';
        const structured = buildPaneStructuredContent({
          tool: name,
          room,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: state.liveStatus,
          activeMessage: state.activeMessage,
          activeMessages: state.activeMessages,
          pendingApprovals: state.pendingApprovals,
          clis: state.clis,
          modelCatalog: getCachedModelCatalog(),
          notice: bound.created
            ? `Created room "${room.name}"${agyNote}.`
            : `Room "${room.name}" already bound for this project.`,
          includeFullMessages: true,
        });
        return {
          content: [{ type: 'text', text: renderRoomOverviewMarkdown(structured, `## Room Created`) }],
          structuredContent: structured,
        };
      }

      if (action === 'update') {
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: false,
          allowAmbiguous: false,
        });
        if (!room) {
          throw new Error('No Kilonova room found to update.');
        }
        const patch = {};
        const roomCatalog = { ...modelCatalogCache };
        for (const agent of ['agy', 'codex']) {
          const field = `${agent}ProviderId`;
          if (safeArgs[field] !== undefined) patch[field] = safeArgs[field];
          const fbField = `${agent}FallbackProviderId`;
          if (safeArgs[fbField] !== undefined) patch[fbField] = safeArgs[fbField];
          const id = safeArgs[field] !== undefined ? safeArgs[field] : room[field];
          if (id && !id.endsWith('-cli-default')) roomCatalog[agent] = await activeHub.testProvider(id, { force: false });
        }
        if (safeArgs.name !== undefined) patch.name = safeArgs.name;
        if (safeArgs.roleMode !== undefined) patch.roleMode = safeArgs.roleMode;
        if (safeArgs.permissionMode !== undefined) patch.permissionMode = safeArgs.permissionMode;
        if (safeArgs.maxRelayTurns !== undefined) patch.maxRelayTurns = safeArgs.maxRelayTurns;
        if (safeArgs.agyModel !== undefined || safeArgs.agyEffort !== undefined) {
          const v = validateModelAgainstCatalog(
            'agy',
            safeArgs.agyModel !== undefined ? safeArgs.agyModel : room.agyModel,
            safeArgs.agyEffort !== undefined ? safeArgs.agyEffort : undefined,
            roomCatalog,
          );
          if (safeArgs.agyModel !== undefined) patch.agyModel = v.modelId;
          if (safeArgs.agyEffort !== undefined) patch.agyEffort = v.effort;
        }
        if (safeArgs.codexModel !== undefined || safeArgs.codexEffort !== undefined) {
          const v = validateModelAgainstCatalog(
            'codex',
            safeArgs.codexModel !== undefined ? safeArgs.codexModel : room.codexModel,
            safeArgs.codexEffort !== undefined ? safeArgs.codexEffort : undefined,
            roomCatalog,
          );
          if (safeArgs.codexModel !== undefined) patch.codexModel = v.modelId;
          if (safeArgs.codexEffort !== undefined) patch.codexEffort = v.effort;
        }
        if (safeArgs.language !== undefined) patch.language = safeArgs.language;
        if (safeArgs.mirrorDesktopChat !== undefined) patch.mirrorDesktopChat = Boolean(safeArgs.mirrorDesktopChat);

        const updateRes =
          typeof activeHub.updateRoom === 'function'
            ? await activeHub.updateRoom(room.id, patch)
            : { room: await activeHub.store.updateRoom(room.id, patch), liveState: null };

        const updatedRoom = updateRes?.room || room;
        const titleSync = updateRes?.titleSync || null;
        const state = await fetchRoomState(activeHub, updatedRoom.id, getCachedClis);
        const liveState = updateRes?.liveState || null;
        const syncSummary = titleSync
          ? ` · titleSync(agy:${titleSync.agy}, codex:${titleSync.codex})`
          : '';
        const structured = buildPaneStructuredContent({
          tool: name,
          room: updatedRoom,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: liveState?.status || state.liveStatus,
          activeMessage: liveState?.activeMessage ?? state.activeMessage,
          activeMessages: Array.isArray(liveState?.activeMessages) ? liveState.activeMessages : state.activeMessages,
          pendingApprovals: Array.isArray(liveState?.pendingApprovals) ? liveState.pendingApprovals : state.pendingApprovals,
          clis: state.clis,
          modelCatalog: getCachedModelCatalog(),
          notice: `Updated room "${updatedRoom.name}" (${updatedRoom.roleMode} · ${updatedRoom.permissionMode} · max ${updatedRoom.maxRelayTurns} turns${syncSummary}).`,
          includeFullMessages: true,
        });
        if (titleSync) structured.titleSync = titleSync;
        return {
          content: [{ type: 'text', text: renderRoomOverviewMarkdown(structured, `## Room Updated`) }],
          structuredContent: structured,
        };
      }

      if (action === 'interrupt') {
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: false,
          allowAmbiguous: false,
        });
        if (!room) {
          throw new Error('No Kilonova room found to interrupt.');
        }
        const interruptTarget = ['agy', 'codex', 'all'].includes(safeArgs.target) ? safeArgs.target : 'all';
        const intRes =
          typeof activeHub.interruptRoom === 'function'
            ? await activeHub.interruptRoom(room.id, { target: interruptTarget })
            : { interrupted: true, liveState: null };

        const state = await fetchRoomState(activeHub, room.id, getCachedClis);
        const liveState = intRes?.liveState || null;
        const targetLabel = interruptTarget === 'agy' ? 'Antigravity' : interruptTarget === 'codex' ? 'Codex' : 'active collaboration';
        const structured = buildPaneStructuredContent({
          tool: name,
          room,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: liveState?.status || state.liveStatus,
          activeMessage: liveState?.activeMessage ?? state.activeMessage,
          activeMessages: Array.isArray(liveState?.activeMessages) ? liveState.activeMessages : state.activeMessages,
          pendingApprovals: Array.isArray(liveState?.pendingApprovals) ? liveState.pendingApprovals : state.pendingApprovals,
          clis: state.clis,
          notice: `Interrupted ${targetLabel} in "${room.name}".`,
          includeFullMessages: true,
        });
        return {
          content: [{ type: 'text', text: structured.notice }],
          structuredContent: structured,
        };
      }

      if (action === 'approve') {
        const approvalId = typeof safeArgs.approvalId === 'string' ? safeArgs.approvalId.trim() : '';
        const decision = safeArgs.decision;
        if (!approvalId) {
          throw new Error('kilonova_room_control(action="approve") requires approvalId.');
        }
        if (decision !== 'allow' && decision !== 'deny') {
          throw new Error('kilonova_room_control(action="approve") requires decision: "allow" | "deny".');
        }
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
          allowMostRecent: false,
          allowAmbiguous: false,
        });
        if (!room) {
          throw new Error('No Kilonova room found for approval resolution.');
        }
        const appRes = await activeHub.respondRoomApproval(room.id, approvalId, decision);
        const state = await fetchRoomState(activeHub, room.id, getCachedClis);
        const liveState = appRes?.liveState || null;
        const structured = buildPaneStructuredContent({
          tool: name,
          room,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: liveState?.status || state.liveStatus,
          activeMessage: liveState?.activeMessage ?? state.activeMessage,
          activeMessages: Array.isArray(liveState?.activeMessages) ? liveState.activeMessages : state.activeMessages,
          pendingApprovals: Array.isArray(liveState?.pendingApprovals) ? liveState.pendingApprovals : state.pendingApprovals,
          clis: state.clis,
          notice: `Approval "${approvalId}" resolved as "${decision}".`,
          includeFullMessages: true,
        });
        return {
          content: [{ type: 'text', text: structured.notice }],
          structuredContent: structured,
        };
      }

      if (action === 'delete') {
        const room = await resolveRoom(activeHub, {
          roomId: safeArgs.roomId,
          projectPath: safeArgs.projectPath,
        });
        if (typeof activeHub.deleteRoom === 'function') {
          await activeHub.deleteRoom(room.id);
        } else {
          await activeHub.store.deleteRoom(room.id);
        }

        const nextRoom = await resolveRoom(activeHub, { allowMostRecent: true });
        if (!nextRoom) {
          const clis = await getCachedClis();
          const structured = buildPaneStructuredContent({
            tool: name,
            room: null,
            rooms: [],
            clis,
            notice: `Deleted room "${room.name}". No remaining rooms.`,
          });
          return {
            content: [{ type: 'text', text: structured.notice }],
            structuredContent: { ...structured, action, deletedRoomId: room.id },
          };
        }

        const state = await fetchRoomState(activeHub, nextRoom.id, getCachedClis);
        const structured = buildPaneStructuredContent({
          tool: name,
          room: nextRoom,
          rooms: state.rooms, history: state,
          ledger: state.ledger,
          leases: state.leases,
          jobs: state.jobs,
          recentMessages: state.recentMessages,
          liveStatus: state.liveStatus,
          activeMessage: state.activeMessage,
          activeMessages: state.activeMessages,
          pendingApprovals: state.pendingApprovals,
          clis: state.clis,
          notice: `Deleted room "${room.name}". Switched to "${nextRoom.name}".`,
          includeFullMessages: true,
        });
        structured.action = action;
        structured.deletedRoomId = room.id;
        return {
          content: [{ type: 'text', text: structured.notice }],
          structuredContent: structured,
        };
      }
    }

    if (name === 'kilonova_record_handoff') {
      const from = safeArgs.from;
      const summary = typeof safeArgs.summary === 'string' ? safeArgs.summary.trim() : '';
      if (from !== 'agy' && from !== 'codex') {
        throw new Error('kilonova_record_handoff requires from ("agy" or "codex").');
      }
      if (!summary) {
        throw new Error('kilonova_record_handoff requires a non-empty summary.');
      }

      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
      });

      const res = await activeHub.recordHandoff(room.id, {
        from,
        to: safeArgs.to,
        summary,
        changedFiles: Array.isArray(safeArgs.changedFiles) ? safeArgs.changedFiles : [],
        testEvidence: safeArgs.testEvidence,
        decision: safeArgs.decision,
        task: safeArgs.task,
      });

      const state = await fetchRoomState(activeHub, room.id, getCachedClis);
      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: res?.ledger || state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        notice: `Recorded handoff ${res?.handoff?.id || ''} from ${from}${safeArgs.to ? ` to ${safeArgs.to}` : ''}.`.trim(),
      });

      return {
        content: [{ type: 'text', text: renderRoomOverviewMarkdown(structured, `## Handoff Recorded`) }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_lease_files') {
      const action = safeArgs.action;
      const agent = safeArgs.agent;
      if (action !== 'claim' && action !== 'release' && action !== 'list') {
        throw new Error('kilonova_lease_files requires action: "claim" | "release" | "list".');
      }
      if (agent !== 'agy' && agent !== 'codex') {
        throw new Error('kilonova_lease_files requires agent: "agy" | "codex".');
      }

      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
      });

      let conflicts = [];
      let notice = '';

      if (action === 'claim') {
        const patterns = Array.isArray(safeArgs.patterns)
          ? safeArgs.patterns.map((p) => String(p).trim()).filter(Boolean)
          : [];
        if (patterns.length === 0) {
          throw new Error('kilonova_lease_files action "claim" requires non-empty patterns.');
        }
        const ttlMs =
          typeof safeArgs.ttlMinutes === 'number' && safeArgs.ttlMinutes > 0
            ? Math.round(safeArgs.ttlMinutes * 60 * 1000)
            : undefined;
        const claimRes = await activeHub.claimLease(room.id, {
          agent,
          patterns,
          reason: safeArgs.reason || '',
          ttlMs,
        });
        conflicts = claimRes?.conflicts || [];
        notice =
          conflicts.length > 0
            ? `Claimed lease ${claimRes?.lease?.id || ''} for ${agent} with ${conflicts.length} conflict(s)!`
            : `Claimed lease ${claimRes?.lease?.id || ''} for ${agent} on ${patterns.join(', ')}.`;
      } else if (action === 'release') {
        const relRes = await activeHub.releaseLease(room.id, {
          agent,
          leaseId: safeArgs.leaseId,
        });
        notice = `Released ${relRes?.releasedCount ?? 0} lease(s) for ${agent}.`;
      } else {
        notice = `Listed active file leases for room "${room.name}".`;
      }

      const state = await fetchRoomState(activeHub, room.id, getCachedClis);
      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        conflicts,
        jobs: state.jobs,
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        notice,
      });

      return {
        content: [{ type: 'text', text: renderRoomOverviewMarkdown(structured, `## File Leases (${action})`) }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_delegate') {
      const caller = safeArgs.caller;
      const target = safeArgs.target;
      const action = safeArgs.action;
      const prompt = typeof safeArgs.prompt === 'string' ? safeArgs.prompt.trim() : '';

      if (caller !== 'agy' && caller !== 'codex') {
        throw new Error('kilonova_delegate requires caller ("agy" or "codex").');
      }
      if (target !== 'agy' && target !== 'codex') {
        throw new Error('kilonova_delegate requires target ("agy" or "codex").');
      }
      if (!['implement', 'review', 'adversarial_review', 'plan', 'ask'].includes(action)) {
        throw new Error('kilonova_delegate requires valid action (implement|review|adversarial_review|plan|ask).');
      }
      if (!prompt) {
        throw new Error('kilonova_delegate requires a non-empty prompt.');
      }

      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
      });

      const isAsync = Boolean(safeArgs.async);
      const startedRes = await activeHub.startJob(room.id, {
        caller,
        target,
        action,
        prompt,
        files: Array.isArray(safeArgs.files) ? safeArgs.files : [],
        acceptanceCriteria: Array.isArray(safeArgs.acceptanceCriteria) ? safeArgs.acceptanceCriteria : [],
        permissionMode: safeArgs.permissionMode,
        async: isAsync,
      });

      const job = startedRes?.job || startedRes;
      const state = await fetchRoomState(activeHub, room.id, getCachedClis);
      const notice =
        job?.status === 'running'
          ? `Started async job \`${job.id}\` (${caller} -> ${target} / ${action}). Poll with kilonova_job_status.`
          : `Completed job \`${job?.id || ''}\` (${caller} -> ${target} / ${action}) with status "${job?.status}".`;

      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        job,
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        notice,
      });

      const mdLines = [
        `## Kilonova Delegate (${action}: ${caller} -> ${target})`,
        `- **Job ID**: \`${job?.id || 'unknown'}\``,
        `- **Status**: \`${job?.status || 'unknown'}\``,
      ];
      if (job?.sessionId) {
        mdLines.push(`- **Native Session**: \`${job.sessionId}\``);
      }
      if (Array.isArray(job?.changedFiles) && job.changedFiles.length > 0) {
        mdLines.push(`- **Changed Files**: ${job.changedFiles.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (job?.error) {
        mdLines.push('', `### Error`, job.error);
      }
      if (job?.output) {
        mdLines.push('', `### Output`, truncateText(job.output, 12000));
      }

      return {
        content: [{ type: 'text', text: mdLines.join('\n') }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_job_status') {
      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
        allowMostRecent: true,
        allowAmbiguous: true,
      });

      if (!room) {
        const clis = await getCachedClis();
        const structured = buildPaneStructuredContent({
          tool: name,
          clis,
          notice: 'No Kilonova room bound yet.',
        });
        return {
          content: [{ type: 'text', text: structured.notice }],
          structuredContent: structured,
        };
      }

      const state = await fetchRoomState(activeHub, room.id, getCachedClis);
      let focusedJob = null;
      if (safeArgs.jobId) {
        focusedJob = await activeHub.getJob(room.id, safeArgs.jobId);
        if (!focusedJob) {
          throw new Error(`Job not found: ${safeArgs.jobId}`);
        }
      } else {
        focusedJob = state.jobs[0] || null;
      }

      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        job: focusedJob,
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        notice: focusedJob
          ? `Job \`${focusedJob.id}\` status: ${focusedJob.status}.`
          : `No worker jobs recorded in room "${room.name}" yet.`,
      });

      const mdLines = [renderRoomOverviewMarkdown(structured, `## Kilonova Job Status`)];
      if (focusedJob?.output) {
        mdLines.push('', `### Latest Job Output (\`${focusedJob.id}\`)`, truncateText(focusedJob.output, 8000));
      }

      return {
        content: [{ type: 'text', text: mdLines.join('\n') }],
        structuredContent: structured,
      };
    }

    if (name === 'kilonova_job_cancel') {
      const jobId = typeof safeArgs.jobId === 'string' ? safeArgs.jobId.trim() : '';
      if (!jobId) {
        throw new Error('kilonova_job_cancel requires jobId.');
      }

      const room = await resolveRoom(activeHub, {
        roomId: safeArgs.roomId,
        projectPath: safeArgs.projectPath,
        allowMostRecent: true,
        allowAmbiguous: true,
      });
      if (!room) {
        throw new Error('No Kilonova room found for job cancellation.');
      }

      const cancelled = await activeHub.cancelJob(room.id, jobId);
      if (!cancelled) {
        throw new Error(`Job not found: ${jobId}`);
      }

      const state = await fetchRoomState(activeHub, room.id, getCachedClis);
      const structured = buildPaneStructuredContent({
        tool: name,
        room,
        rooms: state.rooms, history: state,
        ledger: state.ledger,
        leases: state.leases,
        jobs: state.jobs,
        job: cancelled,
        recentMessages: state.recentMessages,
        liveStatus: state.liveStatus,
        activeMessage: state.activeMessage,
        activeMessages: state.activeMessages,
        pendingApprovals: state.pendingApprovals,
        clis: state.clis,
        notice: `Job \`${cancelled.id}\` status is now "${cancelled.status}".`,
      });

      return {
        content: [{ type: 'text', text: structured.notice }],
        structuredContent: structured,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 request or notification.
   * Returns a JSON-RPC response object for requests, or null for notifications.
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    // Notifications (no id) require no response.
    if (!hasId) {
      return null;
    }

    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message, data) => ({
      jsonrpc: '2.0',
      id: msg.id,
      error: data === undefined ? { code, message } : { code, message, data },
    });

    try {
      if (method === 'initialize') {
        const requestedVersion =
          typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion.trim()
            ? msg.params.protocolVersion.trim()
            : DEFAULT_PROTOCOL_VERSION;
        return ok({
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: SERVER_INFO,
        });
      }

      if (method === 'ping') {
        return ok({});
      }

      if (method === 'tools/list') {
        return ok({ tools: MCP_TOOL_DEFINITIONS });
      }

      if (method === 'resources/list') {
        return ok({
          resources: [
            {
              uri: APP_RESOURCE_URI,
              name: 'Kilonova Collaboration Pane',
              description:
                'Antigravity Mission Control pane for live autonomous Antigravity ⇄ Codex collaboration, relay handoffs, inline approvals, file leases, and shared room ledger.',
              mimeType: APP_MIME_TYPE,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
      }

      if (method === 'resources/read') {
        const uri = msg.params?.uri;
        if (uri !== APP_RESOURCE_URI) {
          return fail(-32002, `Resource not found: ${uri}`);
        }
        const html = await readMcpAppHtml();
        return ok({
          contents: [
            {
              uri: APP_RESOURCE_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
      }

      if (method === 'tools/call') {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        if (!toolName || typeof toolName !== 'string') {
          return fail(-32602, 'Invalid params: tool name is required');
        }
        try {
          const result = await executeTool(toolName, toolArgs);
          return ok(result);
        } catch (toolErr) {
          return ok({
            isError: true,
            content: [{ type: 'text', text: toolErr?.message || String(toolErr) }],
          });
        }
      }

      return fail(-32601, `Method not found: ${method}`);
    } catch (err) {
      return fail(-32603, err?.message || 'Internal error');
    }
  }

  function writeResponse(payload) {
    if (!output || closed || output.writableEnded || output.destroyed) return;
    const json = JSON.stringify(payload);
    if (framingMode === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  function dispatchJsonText(rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    inFlight += 1;
    handleMessage(parsed)
      .then((response) => {
        if (response) {
          writeResponse(response);
        }
      })
      .catch((err) => {
        if (parsed && parsed.id !== undefined && parsed.id !== null) {
          writeResponse({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || 'Internal error' },
          });
        }
      })
      .finally(() => {
        inFlight -= 1;
        notifyIdle();
      });
  }

  function processIncomingChunk(chunk) {
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');

    // Auto-detect Content-Length framing if a client sends LSP-style headers;
    // otherwise process standard MCP NDJSON lines cleanly.
    if (framingMode === 'ndjson' && !lineRemainder) {
      if (rawBuffer.length) {
        buf = Buffer.concat([rawBuffer, buf]);
        rawBuffer = Buffer.alloc(0);
      }
      const header = 'content-length:';
      const prefix = buf.toString('utf8', 0, header.length).toLowerCase();
      if (prefix === header) framingMode = 'content-length';
      else if (header.startsWith(prefix)) {
        rawBuffer = buf;
        return;
      }
    }
    if (framingMode === 'content-length') {
      rawBuffer = Buffer.concat([rawBuffer, buf]);
      while (true) {
        const headerEnd = rawBuffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const headerText = rawBuffer.subarray(0, headerEnd).toString('ascii');
        const match = headerText.match(/content-length:\s*(\d+)/i);
        if (!match) {
          rawBuffer = rawBuffer.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (rawBuffer.length < bodyStart + len) break;
        const body = rawBuffer.subarray(bodyStart, bodyStart + len).toString('utf8');
        rawBuffer = rawBuffer.subarray(bodyStart + len);
        dispatchJsonText(body);
      }
      return;
    }

    lineRemainder += textDecoder.write(buf);
    let idx;
    while ((idx = lineRemainder.indexOf('\n')) !== -1) {
      const line = lineRemainder.slice(0, idx).replace(/\r$/, '');
      lineRemainder = lineRemainder.slice(idx + 1);
      if (line.trim()) {
        dispatchJsonText(line);
      }
    }
  }

  function handleStreamEnd() {
    const tail = (lineRemainder + textDecoder.end()).trim();
    lineRemainder = '';
    if (tail) {
      dispatchJsonText(tail);
    }
  }

  function start() {
    if (started || closed) return;
    started = true;
    triggerModelCatalogRefresh();
    if (input) {
      input.on('data', processIncomingChunk);
      input.on('end', handleStreamEnd);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (input) {
      input.off('data', processIncomingChunk);
      input.off('end', handleStreamEnd);
    }
    if (hubInstance && typeof hubInstance.dispose === 'function') {
      await hubInstance.dispose().catch(() => {});
    }
  }

  return {
    start,
    close,
    handleMessage,
    executeTool,
    ensureHub,
    waitForIdle,
  };
}

/**
 * Start the Kilonova MCP server attached to process.stdin / process.stdout.
 * Never logs to stdout (stdout is exclusively owned by MCP JSON-RPC frames).
 */
export async function startMcpServer({ dataDir = undefined, mcpAppHtmlPath = null } = {}) {
  const server = createMcpServer({
    dataDir,
    mcpAppHtmlPath,
    input: process.stdin,
    output: process.stdout,
  });

  await server.ensureHub();
  server.start();

  const onSignal = async () => {
    await server.close();
    process.exit(0);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  await new Promise((resolve) => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });

  // Drain any in-flight JSON-RPC requests dispatched right before stdin EOF.
  await server.waitForIdle();
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  await server.close();
  return server;
}
