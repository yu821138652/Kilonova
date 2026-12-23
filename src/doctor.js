import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectClis } from './cli-detect.js';
import { DEFAULT_DATA_DIR, RoomStore } from './store.js';
import { PACKAGE_VERSION } from './version.js';

async function fileExists(targetPath) {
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
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function parseNodeMajor(versionString = process.versions.node) {
  const major = Number(String(versionString || '').split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

async function listStaleLocks(dataDir) {
  const stale = [];
  const candidates = [
    path.join(dataDir, 'providers.json.lock'),
    path.join(dataDir, 'rooms.json.lock'),
  ];

  async function scanDir(dir, depth = 0) {
    if (depth > 2) return;
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(full, depth + 1);
      } else if (entry.name.endsWith('.lock')) {
        candidates.push(full);
      }
    }
  }

  await scanDir(dataDir, 0);
  const seen = new Set();
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const st = await fs.stat(file);
      if (Date.now() - st.mtimeMs > 60 * 1000) {
        stale.push(file);
      }
    } catch {
      // Lock does not exist or disappeared
    }
  }
  return stale;
}

export async function runDoctor({
  dataDir = DEFAULT_DATA_DIR,
  homeDir = null,
  antigravityConfigDir = null,
  codexHome = null,
  detectClisFn = detectClis,
  nodeVersion = process.versions.node,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const resolvedAgyConfigDir = path.resolve(antigravityConfigDir || path.join(resolvedHome, '.gemini', 'config'));
  const resolvedCodexHome = path.resolve(
    codexHome || (homeDir ? path.join(resolvedHome, '.codex') : (process.env.CODEX_HOME || path.join(resolvedHome, '.codex'))),
  );

  const checks = [];

  // 1. Node.js runtime
  const nodeMajor = parseNodeMajor(nodeVersion);
  checks.push({
    id: 'node',
    label: 'Node.js Runtime',
    status: nodeMajor >= 22 ? 'ok' : 'fail',
    detail: `v${nodeVersion} (requires >= 22.0.0)`,
    fix: nodeMajor >= 22 ? null : 'Upgrade Node.js to v22+ (recommended: v24 LTS).',
  });

  // 2. Native CLIs
  const clis = await detectClisFn();
  checks.push({
    id: 'agy-cli',
    label: 'Antigravity CLI (agy)',
    status: clis?.agy?.found ? 'ok' : 'warn',
    detail: clis?.agy?.found
      ? `${clis.agy.path}${clis.agy.version ? ` (${clis.agy.version})` : ''}`
      : 'Not found in PATH or standard install locations',
    fix: clis?.agy?.found ? null : 'Install Antigravity CLI or set KILONOVA_AGY_BIN.',
  });
  checks.push({
    id: 'codex-cli',
    label: 'Codex CLI (codex)',
    status: clis?.codex?.found ? 'ok' : 'warn',
    detail: clis?.codex?.found
      ? `${clis.codex.path}${clis.codex.version ? ` (${clis.codex.version})` : ''}`
      : 'Not found in PATH or standard install locations',
    fix: clis?.codex?.found ? null : 'Install Codex CLI or set KILONOVA_CODEX_BIN.',
  });

  // 3. Antigravity plugin installation
  const agyPluginDir = path.join(resolvedAgyConfigDir, 'plugins', 'kilonova');
  const agyFiles = ['plugin.json', 'mcp_config.json', 'hooks.json', path.join('skills', 'kilonova', 'SKILL.md')];
  const missingAgyFiles = [];
  for (const rel of agyFiles) {
    if (!(await fileExists(path.join(agyPluginDir, rel)))) {
      missingAgyFiles.push(rel);
    }
  }
  checks.push({
    id: 'antigravity-plugin',
    label: 'Antigravity Plugin',
    status: missingAgyFiles.length === 0 ? 'ok' : 'warn',
    detail: missingAgyFiles.length === 0
      ? `Installed at ${agyPluginDir}`
      : `Incomplete or not installed (${missingAgyFiles.join(', ')} missing)`,
    fix: missingAgyFiles.length === 0 ? null : 'Run: kilonova install antigravity --apply',
  });

  // 4. Codex config & hooks
  const codexToml = await readTextIfExists(path.join(resolvedCodexHome, 'config.toml'));
  const codexHooksRaw = await readTextIfExists(path.join(resolvedCodexHome, 'hooks.json'));
  const hasCodexMcp = Boolean(codexToml && /\[mcp_servers\.kilonova\]/.test(codexToml));
  let codexHooksStatus = 'missing';
  if (codexHooksRaw !== null && codexHooksRaw.trim()) {
    try {
      const parsed = JSON.parse(codexHooksRaw);
      const serialized = JSON.stringify(parsed);
      codexHooksStatus = serialized.includes('hook codex') ? 'ok' : 'missing-kilonova';
    } catch {
      codexHooksStatus = 'invalid-json';
    }
  }
  const codexSkillExists = await fileExists(path.join(resolvedCodexHome, 'skills', 'kilonova', 'SKILL.md'));
  const codexOk = hasCodexMcp && codexHooksStatus === 'ok' && codexSkillExists;
  checks.push({
    id: 'codex-plugin',
    label: 'Codex Companion Config',
    status: codexHooksStatus === 'invalid-json' ? 'fail' : (codexOk ? 'ok' : 'warn'),
    detail: codexOk
      ? `Configured in ${resolvedCodexHome}`
      : `mcp=${hasCodexMcp ? 'ok' : 'missing'}, hooks=${codexHooksStatus}, skill=${codexSkillExists ? 'ok' : 'missing'}`,
    fix: codexHooksStatus === 'invalid-json'
      ? `Fix invalid JSON syntax in ${path.join(resolvedCodexHome, 'hooks.json')}, then run: kilonova install codex --apply`
      : (codexOk ? null : 'Run: kilonova install codex --apply'),
  });

  // 5. Data directory & locks
  let dataDirStatus = 'ok';
  let dataDirDetail = `${resolvedDataDir} (not created yet)`;
  let dataDirFix = null;
  if (await fileExists(resolvedDataDir)) {
    const store = new RoomStore(resolvedDataDir);
    try {
      await store.init();
      const rooms = await store.listRooms();
      const staleLocks = await listStaleLocks(resolvedDataDir);
      if (staleLocks.length > 0) {
        dataDirStatus = 'warn';
        dataDirDetail = `${resolvedDataDir} (${rooms.length} room(s), ${staleLocks.length} stale lock file(s))`;
        dataDirFix = `Stale lock(s) detected: ${staleLocks.join(', ')}`;
      } else {
        dataDirDetail = `${resolvedDataDir} (${rooms.length} room(s), healthy)`;
      }
    } catch (err) {
      dataDirStatus = 'fail';
      dataDirDetail = `Failed to read ${resolvedDataDir}: ${err?.message || err}`;
      dataDirFix = `Inspect ${path.join(resolvedDataDir, 'rooms.json')} for JSON syntax errors or permissions.`;
    }
  }
  checks.push({
    id: 'data-dir',
    label: 'Kilonova Data Dir',
    status: dataDirStatus,
    detail: dataDirDetail,
    fix: dataDirFix,
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');

  const lines = [
    `Kilonova Doctor v${PACKAGE_VERSION}`,
    '',
    ...checks.map((c) => {
      const icon = c.status === 'ok' ? '[OK]  ' : (c.status === 'warn' ? '[WARN]' : '[FAIL]');
      const base = `${icon} ${c.label}: ${c.detail}`;
      return c.fix ? `${base}\n       Fix: ${c.fix}` : base;
    }),
    '',
    hasFail
      ? 'Result: issues found that must be fixed before running Kilonova.'
      : (hasWarn ? 'Result: runnable with warnings (see suggested fixes above).' : 'Result: all checks passed.'),
  ];

  return {
    ok: !hasFail,
    exitCode: hasFail ? 1 : 0,
    version: PACKAGE_VERSION,
    checks,
    summary: `${lines.join('\n')}\n`,
  };
}
