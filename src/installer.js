import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_KILONOVA_ROOT = path.resolve(__dirname, '..');

const VALID_TARGETS = new Map([
  ['all', 'all'],
  ['antigravity', 'antigravity'],
  ['agy', 'antigravity'],
  ['codex', 'codex'],
]);

const KILONOVA_CODEX_HOOK_RE = /kilonova(?:\.js)?["']?\s+hook\s+codex\b/i;

export function toPosixPath(filePath) {
  return String(filePath).replace(/\\/g, '/');
}

export function resolveKilonovaBin(kilonovaRoot = DEFAULT_KILONOVA_ROOT) {
  const resolved = path.resolve(kilonovaRoot, 'bin', 'kilonova.js');
  return toPosixPath(resolved);
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function renderTemplate(content, binPathPosix) {
  return content.replace(/\{\{KILONOVA_BIN\}\}/g, binPathPosix);
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readTextIfExists(targetPath) {
  try {
    return await fs.readFile(targetPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isKilonovaTomlHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return false;
  // Matches [mcp_servers.kilonova], [mcp_servers."kilonova"], [mcp_servers.kilonova.env], etc.
  return /^\[\s*mcp_servers\.(?:"kilonova"|'kilonova'|kilonova)(?:\.[^\]]+)?\s*\](?:\s*#.*)?$/.test(trimmed);
}

function isAnyTomlHeader(line) {
  const trimmed = line.trim();
  return /^\[{1,2}[^\]]+\]{1,2}(?:\s*#.*)?$/.test(trimmed);
}

function buildCodexMcpTomlBlock(binPathPosix) {
  const escaped = escapeTomlString(binPathPosix);
  return [
    '[mcp_servers.kilonova]',
    'command = "node"',
    `args = ["${escaped}", "mcp"]`,
  ].join('\n');
}

export function mergeCodexToml(existingText, binPathPosix) {
  const block = buildCodexMcpTomlBlock(binPathPosix);
  if (!existingText || !existingText.trim()) {
    return {
      content: `${block}\n`,
      changed: true,
      action: 'create',
      diffPreview: block,
    };
  }

  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText.split(/\r?\n/);
  const outputLines = [];
  let skipping = false;
  let replaced = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isKilonovaTomlHeader(line)) {
      if (!replaced) {
        outputLines.push(...block.split('\n'));
        replaced = true;
      }
      skipping = true;
      continue;
    }
    if (skipping && isAnyTomlHeader(line)) {
      skipping = false;
      if (outputLines.length > 0 && outputLines[outputLines.length - 1].trim() !== '') {
        outputLines.push('');
      }
    }
    if (!skipping) {
      outputLines.push(line);
    }
  }

  if (!replaced) {
    while (outputLines.length > 0 && outputLines[outputLines.length - 1].trim() === '') {
      outputLines.pop();
    }
    if (outputLines.length > 0) {
      outputLines.push('');
    }
    outputLines.push(...block.split('\n'));
  }

  let next = outputLines.join(eol);
  if (!next.endsWith(eol)) next += eol;

  return {
    content: next,
    changed: next !== existingText,
    action: next === existingText ? 'noop' : 'update',
    diffPreview: block,
  };
}

export function removeCodexToml(existingText) {
  if (!existingText) {
    return { content: null, changed: false, action: 'noop' };
  }

  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText.split(/\r?\n/);
  const outputLines = [];
  let skipping = false;
  let removed = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isKilonovaTomlHeader(line)) {
      skipping = true;
      removed = true;
      continue;
    }
    if (skipping && isAnyTomlHeader(line)) {
      skipping = false;
    }
    if (!skipping) {
      outputLines.push(line);
    }
  }

  if (!removed) {
    return { content: existingText, changed: false, action: 'noop' };
  }

  // Collapse excess trailing blank lines cleanly
  while (outputLines.length > 1 && outputLines[outputLines.length - 1].trim() === '' && outputLines[outputLines.length - 2].trim() === '') {
    outputLines.pop();
  }
  let next = outputLines.join(eol).trimEnd();
  if (next.length > 0) next += eol;

  return {
    content: next,
    changed: next !== existingText,
    action: next === existingText ? 'noop' : 'update',
  };
}

function isKilonovaCodexHandler(handler) {
  return Boolean(
    handler &&
    typeof handler === 'object' &&
    typeof handler.command === 'string' &&
    KILONOVA_CODEX_HOOK_RE.test(handler.command),
  );
}

function stripKilonovaFromEventGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const kept = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') {
      kept.push(group);
      continue;
    }
    if (Array.isArray(group.hooks)) {
      const remainingHooks = group.hooks.filter((h) => !isKilonovaCodexHandler(h));
      if (remainingHooks.length > 0) {
        kept.push({ ...group, hooks: remainingHooks });
      }
      continue;
    }
    if (!isKilonovaCodexHandler(group)) {
      kept.push(group);
    }
  }
  return kept;
}

export function mergeCodexHooks(existingObj, binPathPosix) {
  const base = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? structuredClone(existingObj)
    : {};
  const hooks = base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
    ? { ...base.hooks }
    : {};

  const desiredEvents = [
    { event: 'SessionStart', arg: 'session-start' },
    { event: 'UserPromptSubmit', arg: 'user-prompt' },
    { event: 'Stop', arg: 'stop' },
  ];

  for (const { event, arg } of desiredEvents) {
    const cleaned = stripKilonovaFromEventGroups(hooks[event]);
    cleaned.push({
      hooks: [
        {
          type: 'command',
          command: `node "${binPathPosix}" hook codex ${arg}`,
          timeout: 10,
        },
      ],
    });
    hooks[event] = cleaned;
  }

  const merged = { ...base, hooks };
  const nextJson = `${JSON.stringify(merged, null, 2)}\n`;
  const prevJson = existingObj ? `${JSON.stringify(existingObj, null, 2)}\n` : null;

  return {
    object: merged,
    content: nextJson,
    changed: prevJson !== nextJson,
    action: !existingObj ? 'create' : (prevJson === nextJson ? 'noop' : 'update'),
  };
}

export function removeCodexHooks(existingObj) {
  if (!existingObj || typeof existingObj !== 'object' || Array.isArray(existingObj)) {
    return { object: null, content: null, changed: false, action: 'noop' };
  }
  if (!existingObj.hooks || typeof existingObj.hooks !== 'object') {
    return { object: existingObj, content: `${JSON.stringify(existingObj, null, 2)}\n`, changed: false, action: 'noop' };
  }

  const prevJson = `${JSON.stringify(existingObj, null, 2)}\n`;
  const nextObj = structuredClone(existingObj);

  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    if (Array.isArray(nextObj.hooks[event])) {
      const remaining = stripKilonovaFromEventGroups(nextObj.hooks[event]);
      if (remaining.length > 0) {
        nextObj.hooks[event] = remaining;
      } else {
        delete nextObj.hooks[event];
      }
    }
  }

  const nextJson = `${JSON.stringify(nextObj, null, 2)}\n`;
  const changed = prevJson !== nextJson;
  return {
    object: nextObj,
    content: nextJson,
    changed,
    action: changed ? 'update' : 'noop',
  };
}

async function createBackupFile(filePath) {
  const backupPath = `${filePath}.bak`;
  // Never overwrite the user's original pre-Kilonova backup on subsequent updates or uninstalls.
  if (await pathExists(backupPath)) {
    return { backupPath, created: false };
  }
  await fs.copyFile(filePath, backupPath);
  return { backupPath, created: true };
}

async function applyTransactionalWrites(writes, backups) {
  const applied = [];
  try {
    for (const op of writes) {
      if (op.type === 'write') {
        await fs.mkdir(path.dirname(op.path), { recursive: true });
        if (op.backup && op.previousContent !== null) {
          const bk = await createBackupFile(op.path);
          if (bk.created) backups.push(bk.backupPath);
        }
        await fs.writeFile(op.path, op.content, 'utf8');
        applied.push({ path: op.path, previousContent: op.previousContent });
      } else if (op.type === 'removeDir') {
        await fs.rm(op.path, { recursive: true, force: true });
      }
    }
  } catch (err) {
    // Roll back already-written files in reverse order on partial failure
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const item = applied[i];
      try {
        if (item.previousContent === null) {
          await fs.rm(item.path, { force: true });
        } else {
          await fs.writeFile(item.path, item.previousContent, 'utf8');
        }
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  }
}

async function planAntigravityInstall({ kilonovaRoot, antigravityConfigDir, binPathPosix, dryRun, uninstall }) {
  const actions = [];
  const backups = [];
  const pluginDir = path.join(antigravityConfigDir, 'plugins', 'kilonova');
  const sourceDir = path.join(kilonovaRoot, 'plugins', 'antigravity');

  if (uninstall) {
    const exists = await pathExists(pluginDir);
    if (!exists) {
      actions.push({
        target: 'antigravity',
        action: 'noop',
        path: pluginDir,
        detail: 'Antigravity Kilonova plugin is not installed.',
      });
      return { actions, backups };
    }
    if (!dryRun) {
      await fs.rm(pluginDir, { recursive: true, force: true });
    }
    actions.push({
      target: 'antigravity',
      action: 'delete',
      path: pluginDir,
      detail: 'Remove Antigravity Kilonova plugin bundle.',
    });
    return { actions, backups };
  }

  const bundleFiles = [
    { rel: 'plugin.json', template: false },
    { rel: 'mcp_config.json', template: true },
    { rel: 'hooks.json', template: true },
    { rel: path.join('assets', 'logo.svg'), template: false },
    { rel: path.join('skills', 'kilonova', 'SKILL.md'), template: false },
  ];

  for (const entry of bundleFiles) {
    const srcPath = path.join(sourceDir, entry.rel);
    const destPath = path.join(pluginDir, entry.rel);
    const raw = await fs.readFile(srcPath, 'utf8');
    const rendered = entry.template ? renderTemplate(raw, binPathPosix) : raw;
    const existing = await readTextIfExists(destPath);

    let action = 'create';
    if (existing !== null) {
      action = existing === rendered ? 'noop' : 'update';
    }

    if (!dryRun && action !== 'noop') {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.writeFile(destPath, rendered, 'utf8');
    }

    actions.push({
      target: 'antigravity',
      action,
      path: destPath,
      detail: entry.template ? `Rendered with bin=${binPathPosix}` : 'Bundled plugin asset',
      preview: entry.template ? rendered.trim() : undefined,
    });
  }

  return { actions, backups };
}

async function planCodexInstall({ kilonovaRoot, codexHome, binPathPosix, dryRun, uninstall }) {
  const actions = [];
  const backups = [];
  const sourceDir = path.join(kilonovaRoot, 'plugins', 'codex');
  const configTomlPath = path.join(codexHome, 'config.toml');
  const hooksJsonPath = path.join(codexHome, 'hooks.json');
  const skillDir = path.join(codexHome, 'skills', 'kilonova');
  const skillDestPath = path.join(skillDir, 'SKILL.md');

  if (uninstall) {
    // Preflight: read and validate ALL files before mutating anything on disk
    const existingToml = await readTextIfExists(configTomlPath);
    const removedToml = removeCodexToml(existingToml);

    const existingHooksRaw = await readTextIfExists(hooksJsonPath);
    let removedHooks = { changed: false, content: null };
    if (existingHooksRaw !== null) {
      let parsed;
      try {
        parsed = JSON.parse(existingHooksRaw);
      } catch (err) {
        throw new Error(`Cannot parse existing Codex hooks.json at ${hooksJsonPath}: ${err.message}`);
      }
      removedHooks = removeCodexHooks(parsed);
    }

    const skillExists = await pathExists(skillDir);
    const writes = [];

    if (removedToml.changed) {
      writes.push({
        type: 'write',
        path: configTomlPath,
        content: removedToml.content,
        previousContent: existingToml,
        backup: true,
      });
      actions.push({
        target: 'codex',
        action: 'update',
        path: configTomlPath,
        backupPath: `${configTomlPath}.bak`,
        detail: 'Remove [mcp_servers.kilonova] section while preserving other Codex config.',
      });
    } else {
      actions.push({
        target: 'codex',
        action: 'noop',
        path: configTomlPath,
        detail: 'No [mcp_servers.kilonova] section found.',
      });
    }

    if (existingHooksRaw !== null) {
      if (removedHooks.changed) {
        writes.push({
          type: 'write',
          path: hooksJsonPath,
          content: removedHooks.content,
          previousContent: existingHooksRaw,
          backup: true,
        });
        actions.push({
          target: 'codex',
          action: 'update',
          path: hooksJsonPath,
          backupPath: `${hooksJsonPath}.bak`,
          detail: 'Remove Kilonova entries from Codex hooks.json while preserving other hooks.',
        });
      } else {
        actions.push({
          target: 'codex',
          action: 'noop',
          path: hooksJsonPath,
          detail: 'No Kilonova hook entries found.',
        });
      }
    } else {
      actions.push({
        target: 'codex',
        action: 'noop',
        path: hooksJsonPath,
        detail: 'Codex hooks.json does not exist.',
      });
    }

    if (skillExists) {
      writes.push({ type: 'removeDir', path: skillDir });
      actions.push({
        target: 'codex',
        action: 'delete',
        path: skillDir,
        detail: 'Remove Codex Kilonova skill directory.',
      });
    } else {
      actions.push({
        target: 'codex',
        action: 'noop',
        path: skillDir,
        detail: 'Codex Kilonova skill is not installed.',
      });
    }

    if (!dryRun && writes.length > 0) {
      await applyTransactionalWrites(writes, backups);
    }

    return { actions, backups };
  }

  // Install / merge mode — preflight validate ALL inputs before writing any file
  const existingToml = await readTextIfExists(configTomlPath);
  const mergedToml = mergeCodexToml(existingToml, binPathPosix);

  const existingHooksRaw = await readTextIfExists(hooksJsonPath);
  let existingHooksObj = null;
  if (existingHooksRaw !== null && existingHooksRaw.trim()) {
    try {
      existingHooksObj = JSON.parse(existingHooksRaw);
    } catch (err) {
      throw new Error(`Cannot parse existing Codex hooks.json at ${hooksJsonPath}: ${err.message}`);
    }
  }
  const mergedHooks = mergeCodexHooks(existingHooksObj, binPathPosix);

  const skillSrcPath = path.join(sourceDir, 'skills', 'kilonova', 'SKILL.md');
  const skillContent = await fs.readFile(skillSrcPath, 'utf8');
  const existingSkill = await readTextIfExists(skillDestPath);
  const skillAction = existingSkill === null ? 'create' : (existingSkill === skillContent ? 'noop' : 'update');

  const writes = [];
  if (mergedToml.changed) {
    writes.push({
      type: 'write',
      path: configTomlPath,
      content: mergedToml.content,
      previousContent: existingToml,
      backup: true,
    });
  }
  if (mergedHooks.changed) {
    writes.push({
      type: 'write',
      path: hooksJsonPath,
      content: mergedHooks.content,
      previousContent: existingHooksRaw,
      backup: true,
    });
  }
  if (skillAction !== 'noop') {
    writes.push({
      type: 'write',
      path: skillDestPath,
      content: skillContent,
      previousContent: existingSkill,
      backup: false,
    });
  }

  if (!dryRun && writes.length > 0) {
    await applyTransactionalWrites(writes, backups);
  }

  actions.push({
    target: 'codex',
    action: mergedToml.action,
    path: configTomlPath,
    backupPath: existingToml !== null && mergedToml.changed ? `${configTomlPath}.bak` : undefined,
    detail: 'Merge [mcp_servers.kilonova] without touching unrelated MCP servers or settings.',
    preview: mergedToml.diffPreview,
  });

  actions.push({
    target: 'codex',
    action: mergedHooks.action,
    path: hooksJsonPath,
    backupPath: existingHooksRaw !== null && mergedHooks.changed ? `${hooksJsonPath}.bak` : undefined,
    detail: 'Merge SessionStart, UserPromptSubmit & Stop hooks while preserving existing hooks.',
    preview: mergedHooks.content.trim(),
  });

  actions.push({
    target: 'codex',
    action: skillAction,
    path: skillDestPath,
    detail: 'Install Kilonova Codex skill.',
  });

  return { actions, backups };
}

function formatSummary({ target, mode, dryRun, binPath, antigravityPluginDir, codexHome, actions, backups }) {
  const lines = [];
  const banner = dryRun
    ? `Kilonova Installer (${mode} — DRY RUN, no files modified)`
    : `Kilonova Installer (${mode} — APPLIED)`;
  lines.push(banner);
  lines.push(`Target : ${target}`);
  lines.push(`Binary : ${binPath}`);
  if (target === 'all' || target === 'antigravity') {
    lines.push(`Antigravity Plugin Dir : ${antigravityPluginDir}`);
  }
  if (target === 'all' || target === 'codex') {
    lines.push(`Codex Config Dir       : ${codexHome}`);
  }
  lines.push('');

  for (const item of actions) {
    const tag = `[${item.action}]`.padEnd(8);
    lines.push(`  ${tag} (${item.target}) ${item.path}`);
    if (item.detail) {
      lines.push(`           ${item.detail}`);
    }
    if (item.backupPath) {
      lines.push(`           backup: ${item.backupPath}`);
    }
    if (dryRun && item.preview && item.action !== 'noop') {
      lines.push('           --- preview ---');
      for (const previewLine of item.preview.split(/\r?\n/)) {
        lines.push(`           ${previewLine}`);
      }
    }
  }

  if (!dryRun && backups.length > 0) {
    lines.push('');
    lines.push(`Backups created: ${backups.join(', ')}`);
  }

  if (dryRun) {
    lines.push('');
    lines.push(`Re-run with --apply to write these changes${mode === 'uninstall' ? ' (or --uninstall --apply to remove)' : ''}.`);
  }

  return `${lines.join('\n')}\n`;
}

export async function runInstall(options = {}) {
  const rawTarget = String(options.target || 'all').trim().toLowerCase();
  const target = VALID_TARGETS.get(rawTarget);
  if (!target) {
    throw new Error(`Invalid install target "${options.target}". Expected one of: antigravity, codex, all.`);
  }

  const uninstall = Boolean(options.uninstall);
  let dryRun;
  if (typeof options.dryRun === 'boolean') {
    dryRun = options.dryRun;
  } else if (typeof options.apply === 'boolean') {
    dryRun = !options.apply;
  } else {
    dryRun = true;
  }

  const kilonovaRoot = path.resolve(options.kilonovaRoot || DEFAULT_KILONOVA_ROOT);
  const binPath = resolveKilonovaBin(kilonovaRoot);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const antigravityConfigDir = path.resolve(
    options.antigravityConfigDir || path.join(homeDir, '.gemini', 'config'),
  );
  const codexHome = path.resolve(
    options.codexHome || (options.homeDir ? path.join(homeDir, '.codex') : (process.env.CODEX_HOME || path.join(homeDir, '.codex'))),
  );

  const actions = [];
  const backups = [];

  if (target === 'all' || target === 'antigravity') {
    const agyRes = await planAntigravityInstall({
      kilonovaRoot,
      antigravityConfigDir,
      binPathPosix: binPath,
      dryRun,
      uninstall,
    });
    actions.push(...agyRes.actions);
    backups.push(...agyRes.backups);
  }

  if (target === 'all' || target === 'codex') {
    const codexRes = await planCodexInstall({
      kilonovaRoot,
      codexHome,
      binPathPosix: binPath,
      dryRun,
      uninstall,
    });
    actions.push(...codexRes.actions);
    backups.push(...codexRes.backups);
  }

  const mode = uninstall ? 'uninstall' : 'install';
  const summary = formatSummary({
    target,
    mode,
    dryRun,
    binPath,
    antigravityPluginDir: path.join(antigravityConfigDir, 'plugins', 'kilonova'),
    codexHome,
    actions,
    backups,
  });

  if (options.print === true) {
    process.stdout.write(summary);
  }

  return {
    ok: true,
    exitCode: 0,
    target,
    mode,
    dryRun,
    uninstall,
    binPath,
    antigravityPluginDir: path.join(antigravityConfigDir, 'plugins', 'kilonova'),
    codexHome,
    actions,
    backups,
    stdout: summary,
    output: summary,
    summary,
  };
}
