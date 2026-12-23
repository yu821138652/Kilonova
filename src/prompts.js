import { isPoisonedSessionReply } from './adapters/base.js';

export const AGENT_DISPLAY_NAMES = {
  agy: 'Antigravity',
  codex: 'Codex',
  human: 'Human',
  system: 'System',
};

/**
 * Strip fenced code blocks and inline code spans so mentions inside code
 * examples or quotes never trigger accidental relay handoffs.
 */
export function stripCodeForMentions(text) {
  if (!text || typeof text !== 'string') return '';
  // Remove fenced code blocks (```...``` or ~~~...~~~)
  let cleaned = text.replace(/```[\s\S]*?```/g, ' ');
  cleaned = cleaned.replace(/~~~[\s\S]*?~~~/g, ' ');
  // Remove inline code spans (`...`)
  cleaned = cleaned.replace(/`[^`\n]*`/g, ' ');
  return cleaned;
}

/**
 * Parse explicit @agy / @antigravity / @codex / @all mentions outside code blocks.
 * Returns deduplicated ordered array of canonical targets ('agy' | 'codex' | 'all').
 */
export function parseMentionTargets(text) {
  const cleaned = stripCodeForMentions(text);
  const regex = /(^|[\s([{"'（【，。、:：;；!！?？-])@(antigravity|agy|codex|all)(?=$|[\s)\]}"'）】.,，。、:：;；!！?？-])/gi;
  const found = [];
  const seen = new Set();
  let match;
  while ((match = regex.exec(cleaned)) !== null) {
    const raw = match[2].toLowerCase();
    const canonical = raw === 'antigravity' ? 'agy' : raw;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  return found;
}

/**
 * Given an agent's completed reply, determine if it explicitly hands off
 * to its peer agent outside code blocks.
 */
export function extractRelayPeer(text, selfAgent) {
  const peer = selfAgent === 'agy' ? 'codex' : 'agy';
  const mentions = parseMentionTargets(text);
  if (mentions.includes(peer)) {
    return peer;
  }
  return null;
}

/**
 * Compute effective adapter roleMode ('planner' | 'implementer') for an agent
 * given the room's roleMode ('split' | 'dual-write').
 */
export function getEffectiveRole(roomRoleMode, agent) {
  if (roomRoleMode === 'dual-write') {
    return 'implementer';
  }
  return agent === 'agy' ? 'planner' : 'implementer';
}

export function buildLanguageRule(language = 'zh') {
  if (language === 'en') {
    return 'Language Rule (strict): Communicate, plan, review, hand off to peers, and report to the Human exclusively in clear, concise English.';
  }
  return 'Language Rule (strict): Communicate, plan, review, hand off to peers, and report to the Human in clear, concise Chinese (中文). Keep code, file paths, and symbol names in their original form.';
}

/**
 * Build system context injected into the agent turn so both models know
 * their role, collaboration rules, handoff syntax, and any synced workspace edits.
 */
export function buildSystemContext({
  room,
  agent,
  effectiveRole,
  humanTarget,
  noDiscussion = false,
  syncSummary = null,
  relayTurn = 0,
  autonomousMission = false,
}) {
  const selfName = AGENT_DISPLAY_NAMES[agent] || agent;
  const peerAgent = agent === 'agy' ? 'codex' : 'agy';
  const peerName = AGENT_DISPLAY_NAMES[peerAgent];
  const peerTag = peerAgent === 'codex' ? '@codex' : '@agy';

  const lines = [
    `You are **${selfName}** collaborating inside a **Kilonova** local multi-agent room ("${room.name}") for project: ${room.projectPath}.`,
    `Participants: Human, Antigravity (@agy), and Codex (@codex).`,
    buildLanguageRule(room.language || 'zh'),
  ];

  if (autonomousMission && !noDiscussion) {
    lines.push(
      `Collaboration Style: **Autonomous Dual-Star Swarm Mode** — The Human gave a project goal and expects Antigravity and Codex to drive the plan -> implement -> verify -> review loop end-to-end with minimal friction.`,
    );
  }

  if (humanTarget === 'all' && relayTurn === 0) {
    lines.push(
      'Both agents received this same message. Work independently on analysis and verification in this first round.',
      'Do not edit files in this round. Neither participant has an exclusive write lock.',
      noDiscussion ? 'Report independently to the Human.' : 'Submit findings for automatic comparison. Do not issue handoffs or a final joint report yet.',
    );
  } else if (humanTarget === 'all' && relayTurn === 1) {
    lines.push('Compare both independent results in read-only mode, verify evidence, resolve discrepancies and flag remaining disagreements. Antigravity receives this comparison automatically.');
  } else if (room.roleMode === 'split') {
    if (effectiveRole === 'planner') {
      lines.push(
        `Current Room Mode: Role Separation (split). Your role is **Planner / Architect / Reviewer** (read-only analysis & review).`,
        `- Inspect the codebase directly and produce a crisp, bounded Implementation Spec (explicit allowed files, exact interfaces/behavior, edge cases, acceptance criteria, and exact verification command).`,
        noDiscussion ? 'Do not edit project files.' : `- Do NOT directly edit project files in split mode; delegate edits cleanly to ${peerTag}.`,
      );
      if (autonomousMission && !noDiscussion) {
        lines.push(
          `- **Autonomous Planning Rule**: When receiving a Human goal, inspect the repo and hand off your bounded Spec directly to ${peerTag} in the SAME turn — do NOT pause to ask the Human for trivial confirmation. Only stop to ask the Human (omitting ${peerTag}) if requirements are genuinely ambiguous, destructive, or require external credentials/decisions.`,
          `- **Autonomous Review Rule**: When ${peerName} hands work back to you after implementing/testing, inspect the actual diff and test results. If anything fails acceptance criteria or has bugs, bounce concise, concrete fixes back to ${peerTag}. Once everything passes cleanly, conclude WITHOUT writing ${peerTag} and deliver a clear final summary to the Human in the configured room language.`,
        );
      } else {
        lines.push(
          `- Review ${peerName}'s finished code/diff and communicate clearly and concisely in the configured room language.`,
        );
      }
    } else {
      lines.push(
        `Current Room Mode: Role Separation (split). Your role is **Implementer / Verifier** (workspace-write).`,
        `- Follow the agreed bounded spec faithfully, make surgical edits, run tests/checks, and report exact changed files + concrete verification output.`,
        noDiscussion ? 'Report your own results directly.' : `- When implementation and verification are complete and ready for review, tag ${peerTag} with a concise summary + test evidence; only pause for the Human (without tagging ${peerTag}) if genuinely blocked or needing human confirmation.`,
      );
    }
  } else {
    lines.push(
      'Current Room Mode: Turn-Based Dual-Write (dual-write). Work only within your assigned scope. Serialize edits unless both sides hold disjoint file leases.',
    );
    if (agent === 'agy' && !noDiscussion) {
      lines.push(
        `Swarm: for independent edits, use roomId="${room.id}" and kilonova_lease_files(action="claim", agent="agy", patterns=[...]) for your files. Claim the other scope for agent="codex" too. Check both responses for conflicts.`,
        'Only with disjoint leases use kilonova_delegate(caller="agy", target="codex", action="implement", prompt="...", async=true, files=[...], acceptanceCriteria=[...]). Work on your slice while Codex runs.',
        'Wait for completion using kilonova_job_status, compare results, review the combined diff and verify before reporting. Release your claims by leaseId. If scopes overlap or tools are unavailable, take turns.',
      );
    }
    if (!noDiscussion && autonomousMission && agent === 'agy' && relayTurn === 0) {
      lines.push(
        `- Lead the autonomous mission. Choose parallel delegation or a bounded handoff to ${peerTag}, never both for the same work.`,
      );
    }
  }

  if (noDiscussion) {
    lines.push('No discussion: do not exchange messages, delegate work or tag a peer. Report independently.');
  } else if (humanTarget !== 'all' || relayTurn > 1) {
    if (humanTarget === 'all' && agent === 'agy') {
      lines.push('Review the comparison. Relay concrete disagreements for resolution. Finish any requested implementation and verification before giving the Human a single final report without tagging Codex.');
    }
    lines.push(
      `Handoff Protocol (strict):`,
      `- To pass the baton to ${peerName} for the next automatic turn, explicitly include ${peerTag} in your reply outside code blocks (max relay turns: ${room.maxRelayTurns}, current relay count: ${relayTurn}).`,
      `- If the work is complete or waiting on the Human, do NOT write ${peerTag} anywhere outside code blocks so the relay stops cleanly.`,
    );
  }

  if (syncSummary) {
    lines.push(
      ``,
      `[Workspace Sync — External Solo Changes Detected]:`,
      syncSummary,
    );
  }

  return lines.join('\n');
}

export function buildSessionRecoveryContext({
  messages = [], ledger = null, excludeMessageId = null, language = 'zh',
  maxMessages = 12, maxTotalChars = 8000,
} = {}) {
  const lines = ['[Session Recovery Context]', language === 'en'
    ? 'Switched to a fresh session after a media, history or context limit error. Continue using the room records below. Extract plain text from .docx/.pdf via scripts or page_text instead of rendering images.'
    : '原生会话因媒体、历史损坏或上下文超限已自动切换为新会话。请根据近期房间记录和账本继续推进。读取 .docx/.pdf 时优先用脚本或 page_text 提取纯文本，避免再次触发媒体错误。'];
  for (const [label, entries] of [
    ['Decision', ledger?.decisions],
    ['Open task', ledger?.tasks?.filter(t => t.status !== 'done')],
    ['Handoff', ledger?.handoffs],
  ]) {
    for (const entry of (entries || []).slice(-3)) {
      const value = [entry.title, entry.summary].filter(Boolean).join(' — ');
      if (value) lines.push(label + ': ' + value.slice(0, 240));
    }
  }
  const recent = messages.filter(m => ['chat', 'sync'].includes(m.kind)
    && m.id !== excludeMessageId && !m.aborted && (m.text?.trim() || m.attachments?.length)
    && !isPoisonedSessionReply(m.text) && !/^⚠️?\s*.*执行出错/.test(m.text?.trim()));
  const history = recent.slice(Math.max(0, recent.length - maxMessages)).map(m => {
    const images = m.attachments?.length
      ? ' [Attached images: ' + m.attachments.map(a => a.name || a.fileName).join(', ') + ']' : '';
    return '[' + m.sender + '] ' + (m.text || '').trim().slice(0, 1000) + images;
  });
  const limit = Math.max(0, maxTotalChars);
  const header = lines.join('\n');
  while (history.length > 1 && header.length + 1 + history.join('\n').length > limit) history.shift();
  return [header, ...history].join('\n').slice(0, limit);
}

/**
 * Format recent unseen room messages + current trigger into a clean turn prompt.
 */
export function buildTurnPrompt({
  agent,
  triggerSender,
  humanTarget,
  noDiscussion = false,
  triggerText,
  triggerAttachments = [],
  recoveryContext = null,
  unseenMessages = [],
  syncSummary = null,
  relayTurn = 0,
  maxRelayTurns = 6,
  autonomousMission = false,
  language = 'zh',
}) {
  const parts = recoveryContext ? [recoveryContext] : [];
  const imageList = (attachments = []) => attachments.length
    ? `\n[Attached images: ${attachments.map((att) => `${att.name} (${att.path})`).join(', ')}]` : '';
  const imageInstruction = language === 'en' ? 'Please inspect the attached image(s) and help.' : '请查看附带的图片并协助处理。';
  const currentText = (triggerText || (triggerAttachments.length ? imageInstruction : '')) + imageList(triggerAttachments);

  if (syncSummary) {
    parts.push(`[Workspace Sync Notice]\n${syncSummary}`);
  }

  if (unseenMessages.length > 0) {
    const historyLines = unseenMessages.map((msg) => {
      const label = AGENT_DISPLAY_NAMES[msg.sender] || msg.sender;
      const body = (msg.text || '').trim();
      return `[${label}]: ${body}${imageList(msg.attachments)}`;
    });
    parts.push(`Recent room conversation since your last turn:\n${historyLines.join('\n\n')}`);
  }

  const senderLabel = AGENT_DISPLAY_NAMES[triggerSender] || triggerSender;
  if (triggerSender === 'human') {
    const header = humanTarget === 'all'
      ? '[Human -> @all (Antigravity & Codex 并行)]:'
      : humanTarget === 'auto' ? '[Human -> @auto (Human Mission Goal, Antigravity leads)]:'
      : autonomousMission
      ? `[Human Mission Goal — Autonomous Dual-Star Collaboration -> @${agent}]:`
      : `[Human -> @${agent}]:`;
    if (noDiscussion) parts.push('[No discussion — independent reports only]');
    parts.push(`${header}\n${currentText}`);
  } else {
    const relayHeader = relayTurn > 0
      ? `[Relay ${relayTurn}/${maxRelayTurns} from ${senderLabel}]:`
      : `[Message from ${senderLabel}]:`;
    parts.push(`${relayHeader}\n${currentText}`);
  }

  return parts.join('\n\n---\n\n');
}
