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

  if (autonomousMission) {
    lines.push(
      `Collaboration Style: **Autonomous Dual-Star Swarm Mode** — The Human gave a project goal and expects Antigravity and Codex to drive the plan -> implement -> verify -> review loop end-to-end with minimal friction.`,
    );
  }

  if (room.roleMode === 'split') {
    if (effectiveRole === 'planner') {
      lines.push(
        `Current Room Mode: Role Separation (split). Your role is **Planner / Architect / Reviewer** (read-only analysis & review).`,
        `- Inspect the codebase directly and produce a crisp, bounded Implementation Spec (explicit allowed files, exact interfaces/behavior, edge cases, acceptance criteria, and exact verification command).`,
        `- Do NOT directly edit project files in split mode; delegate edits cleanly to ${peerTag}.`,
      );
      if (autonomousMission) {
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
        `- When implementation and verification are complete and ready for review, tag ${peerTag} with a concise summary + test evidence; only pause for the Human (without tagging ${peerTag}) if genuinely blocked or needing human confirmation.`,
      );
    }
  } else {
    lines.push(
      `Current Room Mode: Turn-Based Dual-Write (dual-write). Your role for this turn is **Implementer** with an exclusive turn-based write lock.`,
      `- Only you may edit files during this turn while ${peerName} waits. Keep edits clean and self-contained before handing off to ${peerTag} or concluding.`,
    );
    if (autonomousMission && agent === 'agy' && relayTurn === 0) {
      lines.push(
        `- Lead the autonomous mission: inspect the codebase, split clear ownership (either implement your slice cleanly or design the bounded spec), and pass ${peerTag} right away unless human clarification is genuinely required.`,
      );
    }
  }

  lines.push(
    `Handoff Protocol (strict):`,
    `- To pass the baton to ${peerName} for the next automatic turn, explicitly include ${peerTag} in your reply outside code blocks (max relay turns: ${room.maxRelayTurns}, current relay count: ${relayTurn}).`,
    `- If the work is complete or waiting on the Human, do NOT write ${peerTag} anywhere outside code blocks so the relay stops cleanly.`,
  );

  if (syncSummary) {
    lines.push(
      ``,
      `[Workspace Sync — External Solo Changes Detected]:`,
      syncSummary,
    );
  }

  return lines.join('\n');
}

/**
 * Format recent unseen room messages + current trigger into a clean turn prompt.
 */
export function buildTurnPrompt({
  agent,
  triggerSender,
  triggerText,
  unseenMessages = [],
  syncSummary = null,
  relayTurn = 0,
  maxRelayTurns = 6,
  autonomousMission = false,
}) {
  const parts = [];

  if (syncSummary) {
    parts.push(`[Workspace Sync Notice]\n${syncSummary}`);
  }

  if (unseenMessages.length > 0) {
    const historyLines = unseenMessages.map((msg) => {
      const label = AGENT_DISPLAY_NAMES[msg.sender] || msg.sender;
      const body = (msg.text || '').trim();
      return `[${label}]: ${body}`;
    });
    parts.push(`Recent room conversation since your last turn:\n${historyLines.join('\n\n')}`);
  }

  const senderLabel = AGENT_DISPLAY_NAMES[triggerSender] || triggerSender;
  if (triggerSender === 'human') {
    const header = autonomousMission
      ? `[Human Mission Goal — Autonomous Dual-Star Collaboration -> @${agent}]:`
      : `[Human -> @${agent}]:`;
    parts.push(`${header}\n${triggerText}`);
  } else {
    const relayHeader = relayTurn > 0
      ? `[Relay ${relayTurn}/${maxRelayTurns} from ${senderLabel}]:`
      : `[Message from ${senderLabel}]:`;
    parts.push(`${relayHeader}\n${triggerText}`);
  }

  return parts.join('\n\n---\n\n');
}
