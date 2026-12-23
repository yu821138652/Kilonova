import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_DATA_DIR, RoomStore } from './store.js';
import { ProviderStore, redactSecrets } from './providers.js';

const SENDER_LABELS = {
  human: 'Human',
  agy: 'Antigravity',
  codex: 'Codex',
  system: 'System',
};

export async function exportRoomMarkdown(roomId, {
  dataDir = DEFAULT_DATA_DIR,
  limit = 0,
  outFile = null,
} = {}) {
  const cleanRoomId = String(roomId || '').trim();
  if (!cleanRoomId) {
    throw new Error('roomId is required for export');
  }

  const resolvedDataDir = path.resolve(dataDir);
  const store = new RoomStore(resolvedDataDir);
  await store.init();

  const room = await store.getRoom(cleanRoomId);
  if (!room) {
    throw new Error(`Room not found: ${cleanRoomId}`);
  }

  const providers = new ProviderStore(resolvedDataDir);
  const rawProviders = await providers._read().catch(() => []);
  const secrets = rawProviders.map((p) => p?.apiKey).filter(Boolean);

  const [ledger, messages] = await Promise.all([
    store.readLedger(room.id),
    store.getMessages(room.id, Number.isInteger(limit) && limit > 0 ? { limit } : {}),
  ]);

  const lines = [
    `# Kilonova Room Export — ${room.name}`,
    '',
    `- **Room ID**: \`${room.id}\``,
    `- **Project Path**: \`${room.projectPath}\``,
    `- **Mode**: \`${room.roleMode}\` | **Permission**: \`${room.permissionMode}\` | **Language**: \`${room.language}\``,
    `- **Exported At**: ${new Date().toISOString()}`,
    '',
  ];

  const decisions = Array.isArray(ledger?.decisions) ? ledger.decisions : [];
  if (decisions.length > 0) {
    lines.push('## Decisions', '');
    for (const d of decisions) {
      lines.push(`- **${d.title || 'Untitled'}** (${d.author || 'system'}, ${d.createdAt || ''}): ${d.summary || ''}`);
    }
    lines.push('');
  }

  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  if (tasks.length > 0) {
    lines.push('## Tasks', '');
    for (const t of tasks) {
      const owner = t.owner ? ` (@${t.owner})` : '';
      const evidence = t.evidence ? ` — ${t.evidence}` : '';
      lines.push(`- [${t.status || 'open'}] ${t.title || 'Untitled'}${owner}${evidence}`);
    }
    lines.push('');
  }

  const handoffs = Array.isArray(ledger?.handoffs) ? ledger.handoffs : [];
  if (handoffs.length > 0) {
    lines.push('## Handoffs', '');
    for (const h of handoffs) {
      const route = h.to ? `${h.from} -> ${h.to}` : (h.from || 'system');
      const files = Array.isArray(h.changedFiles) && h.changedFiles.length > 0
        ? ` | files: \`${h.changedFiles.join('`, `')}\``
        : '';
      lines.push(`- **${route}** (${h.createdAt || ''}): ${h.summary || ''}${files}`);
    }
    lines.push('');
  }

  lines.push(`## Dialogue (${messages.length} message(s))`, '');
  for (const m of messages) {
    const sender = SENDER_LABELS[m.sender] || m.sender || 'Unknown';
    const target = m.target ? ` -> ${m.target}` : '';
    const ts = m.createdAt ? ` · ${m.createdAt}` : '';
    const aborted = m.aborted ? ' [INTERRUPTED]' : '';
    lines.push(`### ${sender}${target}${ts}${aborted}`, '');
    const body = (m.text || '').trim();
    if (body) {
      lines.push(body, '');
    }
    if (Array.isArray(m.attachments) && m.attachments.length > 0) {
      lines.push(`*Attachments: ${m.attachments.map((a) => a.name || a.fileName || a.id).join(', ')}*`, '');
    }
    if (Array.isArray(m.tools) && m.tools.length > 0) {
      lines.push(`*Tools (${m.tools.length}): ${m.tools.map((t) => `${t.name}(${t.status || 'done'})`).join(', ')}*`, '');
    }
  }

  const markdown = redactSecrets(`${lines.join('\n').trimEnd()}\n`, secrets);

  let writtenPath = null;
  if (outFile) {
    writtenPath = path.resolve(outFile);
    await fs.mkdir(path.dirname(writtenPath), { recursive: true });
    await fs.writeFile(writtenPath, markdown, 'utf8');
  }

  return {
    ok: true,
    roomId: room.id,
    roomName: room.name,
    messageCount: messages.length,
    markdown,
    outFile: writtenPath,
  };
}
