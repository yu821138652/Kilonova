import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { PACKAGE_VERSION } from './version.js';

const IS_WINDOWS = process.platform === 'win32';
const VERSION_TIMEOUT_MS = 5000;

async function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    if (!IS_WINDOWS) {
      await fs.access(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function listSubdirBinaries(rootDir, binaryNames) {
  const results = [];
  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    const dirs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullDir = path.join(rootDir, entry.name);
      try {
        const st = await fs.stat(fullDir);
        dirs.push({ dir: fullDir, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore inaccessible subdir.
      }
    }
    // Prefer the most recently modified release directory first.
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { dir } of dirs) {
      for (const name of binaryNames) {
        results.push(path.join(dir, name));
      }
    }
  } catch {
    // Directory does not exist or cannot be read.
  }
  return results;
}

function getPathCandidates(names, env = process.env) {
  const rawPath = env.PATH || env.Path || '';
  if (!rawPath) return [];
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  const exts = IS_WINDOWS ? ['.exe', '.cmd', '.bat', ''] : [''];
  const candidates = [];
  const seen = new Set();

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const fileName = ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name;
        const full = path.join(dir, fileName);
        const key = IS_WINDOWS ? full.toLowerCase() : full;
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push(full);
        }
      }
    }
  }
  return candidates;
}

async function getKnownInstallCandidates(agent, env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
  const appData = env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');

  if (agent === 'agy') {
    const candidates = [];
    if (IS_WINDOWS) {
      if (localAppData) {
        candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
        candidates.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
      }
      if (appData) {
        candidates.push(path.join(appData, 'npm', 'agy.cmd'));
        candidates.push(path.join(appData, 'npm', 'agy.exe'));
      }
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'agy.exe'));
      }
    } else {
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'agy'));
        candidates.push(path.join(home, '.agy', 'bin', 'agy'));
      }
      candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy');
    }
    return candidates;
  }

  if (agent === 'codex') {
    const candidates = [];
    if (IS_WINDOWS) {
      if (localAppData) {
        const codexBinRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
        const subBinaries = await listSubdirBinaries(codexBinRoot, ['codex.exe', 'codex.cmd']);
        candidates.push(...subBinaries);
        candidates.push(path.join(codexBinRoot, 'codex.exe'));
        candidates.push(path.join(localAppData, 'Programs', 'Codex', 'codex.exe'));
      }
      if (appData) {
        candidates.push(path.join(appData, 'npm', 'codex.cmd'));
        candidates.push(path.join(appData, 'npm', 'codex.exe'));
        candidates.push(path.join(appData, 'npm', 'codex'));
      }
      if (home) {
        candidates.push(path.join(home, '.cargo', 'bin', 'codex.exe'));
        candidates.push(path.join(home, '.local', 'bin', 'codex.exe'));
      }
    } else {
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'codex'));
        candidates.push(path.join(home, '.cargo', 'bin', 'codex'));
      }
      candidates.push(
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        '/Applications/Codex.app/Contents/Resources/codex',
      );
    }
    return candidates;
  }

  return [];
}

/**
 * Spawn a CLI binary safely across Windows (.exe, .cmd, .bat) and POSIX.
 */
export function spawnCliProcess(binaryPath, args = [], options = {}) {
  const spawnFn = options.spawnFn || spawn;
  const spawnOpts = {
    cwd: options.cwd,
    env: options.env || process.env,
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  };

  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(binaryPath)) {
    return spawnFn('cmd.exe', ['/d', '/s', '/c', binaryPath, ...args], spawnOpts);
  }
  return spawnFn(binaryPath, args, spawnOpts);
}

/**
 * Probe `<binary> --version` and return the first non-empty output line.
 */
export async function probeCliVersion(binaryPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    try {
      child = spawnCliProcess(binaryPath, ['--version'], {
        env: options.env,
        spawnFn: options.spawnFn,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error on timeout.
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const combined = (stdout.trim() || stderr.trim());
      if (!combined) {
        finish(null);
        return;
      }
      const firstLine = combined
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      finish(firstLine || null);
    });
  });
}

/**
 * Detect a single CLI ('agy' | 'codex') via env override, PATH, and known install locations.
 */
export async function detectCli(agent, options = {}) {
  const env = options.env || process.env;
  const checkFile = options.isExecutableFile || isExecutableFile;
  const probeVersion = options.probeVersion === false ? null : (options.probeVersionFn || probeCliVersion);

  const envVarName = agent === 'agy' ? 'KILONOVA_AGY_BIN' : agent === 'codex' ? 'KILONOVA_CODEX_BIN' : null;
  const candidates = [];

  if (envVarName && env[envVarName]) {
    const rawOverride = env[envVarName].trim().replace(/^"|"$/g, '');
    if (rawOverride) {
      candidates.push({ path: rawOverride, source: 'env' });
    }
  }

  for (const p of getPathCandidates([agent], env)) {
    candidates.push({ path: p, source: 'path' });
  }

  const known = await getKnownInstallCandidates(agent, env);
  for (const p of known) {
    candidates.push({ path: p, source: 'known' });
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const key = IS_WINDOWS ? candidate.path.toLowerCase() : candidate.path;
    if (seen.has(key)) continue;
    seen.add(key);

    if (await checkFile(candidate.path)) {
      const version = probeVersion ? await probeVersion(candidate.path, options) : null;
      return {
        found: true,
        path: candidate.path,
        version,
        source: candidate.source,
      };
    }
  }

  return {
    found: false,
    path: null,
    version: null,
    source: null,
  };
}

/**
 * Resolve binary path for an agent, throwing an informative error if not found.
 */
export async function resolveBinaryPath(agent, explicitPath = null, options = {}) {
  if (explicitPath && typeof explicitPath === 'string' && explicitPath.trim()) {
    return explicitPath.trim();
  }
  const detected = await detectCli(agent, { ...options, probeVersion: false });
  if (detected.found && detected.path) {
    return detected.path;
  }
  const envVar = agent === 'agy' ? 'KILONOVA_AGY_BIN' : 'KILONOVA_CODEX_BIN';
  throw new Error(
    `Could not find "${agent}" CLI on PATH or standard install directories. Set ${envVar} to the full binary path.`,
  );
}

export const EMPTY_MODEL_CATALOG = Object.freeze({
  agy: Object.freeze({ status: 'unprobed', models: [], error: null }),
  codex: Object.freeze({ status: 'unprobed', models: [], error: null }),
});

function isCodingCodexModel(m) {
  if (!m || m.hidden) return false;
  const id = String(m.id || m.model || '').trim();
  if (!id) return false;
  if (/audio|realtime|reserve|auto review|openai-compact/i.test(id)) return false;
  return true;
}

/**
 * Probe live Codex models & supported reasoning efforts via `codex app-server --stdio` (`model/list`).
 * Never fabricates model IDs; returns exact canonical IDs reported by the installed Codex CLI.
 */
export async function probeCodexModels(binaryPath, options = {}) {
  if (!binaryPath) {
    return { status: 'unavailable', models: [], error: '未检测到 codex CLI' };
  }
  const timeoutMs = options.timeoutMs ?? 10000;
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    let child = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        try { child.stdin?.end(); } catch {}
        try { child.kill(); } catch {}
      }
      resolve(val);
    };

    const timer = setTimeout(
      () => finish({ status: 'unavailable', models: [], error: '查询 codex 模型列表超时' }),
      timeoutMs,
    );
    timer.unref?.();

    try {
      child = spawnCliProcess(binaryPath, ['app-server', '--stdio', ...(options.extraArgs || [])], {
        env: options.env,
        spawnFn: options.spawnFn,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      finish({ status: 'unavailable', models: [], error: err?.message || '启动 codex 失败' });
      return;
    }

    child.on('error', (err) => finish({ status: 'unavailable', models: [], error: err?.message || 'codex 进程错误' }));
    child.on('exit', () => finish({ status: 'unavailable', models: [], error: 'codex 进程提前退出' }));

    const stdoutDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => {
      buf += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && !msg.error) {
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} })}\n`);
          } catch {
            finish({ status: 'unavailable', models: [], error: '写入 codex model/list 请求失败' });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            const errMsg = msg.error.message || 'codex model/list 返回错误';
            const isAuth = /auth|sign\s*in|login|unauthenticated/i.test(errMsg);
            finish({ status: isAuth ? 'auth_required' : 'unavailable', models: [], error: errMsg });
            return;
          }
          const raw = Array.isArray(msg.result?.data) ? msg.result.data : [];
          const seen = new Set();
          const models = [];
          for (const item of raw) {
            if (!isCodingCodexModel(item)) continue;
            const id = String(item.id || item.model).trim();
            if (seen.has(id.toLowerCase())) continue;
            seen.add(id.toLowerCase());
            const efforts = Array.isArray(item.supportedReasoningEfforts)
              ? item.supportedReasoningEfforts.map((e) => e?.reasoningEffort).filter((e) => e && e !== 'none')
              : [];
            models.push({
              id,
              label: item.displayName || id,
              isDefault: Boolean(item.isDefault),
              defaultEffort: item.defaultReasoningEffort || null,
              efforts,
            });
          }
          finish(
            models.length > 0
              ? { status: 'ok', models, error: null }
              : { status: 'unavailable', models: [], error: 'codex 未返回可用编码模型' },
          );
        }
      }
    });

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'kilonova-probe', version: PACKAGE_VERSION },
            capabilities: { experimentalApi: false },
          },
        })}\n`,
      );
    } catch {
      finish({ status: 'unavailable', models: [], error: '初始化 codex 失败' });
    }
  });
}

const EFFORT_SUFFIX_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX_RE = /^(.+?)-(minimal|low|medium|high|xhigh|max)$/i;

function normalizeHostPathKey(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let resolved = path.resolve(inputPath.trim());
  const parsedRoot = path.parse(resolved).root;
  while (resolved.length > parsedRoot.length && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

function getAgyHostCachePath(dataDir) {
  const base = dataDir ? path.resolve(dataDir) : path.join(os.homedir(), '.kilonova');
  return path.join(base, 'agy-host.json');
}

export async function readAgyHostCache(dataDir) {
  try {
    const raw = await fs.readFile(getAgyHostCachePath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeAgyHostCache(dataDir, { env = process.env, projectPath = '' } = {}) {
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const csrf = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  const projectId = typeof env?.ANTIGRAVITY_PROJECT_ID === 'string' ? env.ANTIGRAVITY_PROJECT_ID.trim() : '';
  if (!addr && !csrf && !projectId) return false;

  const filePath = getAgyHostCachePath(dataDir);
  const prev = await readAgyHostCache(dataDir);
  const next = {
    version: 1,
    lsAddress: addr || prev.lsAddress || null,
    csrfToken: csrf || prev.csrfToken || null,
    projects: { ...(prev.projects && typeof prev.projects === 'object' ? prev.projects : {}) },
    updatedAt: new Date().toISOString(),
  };
  const key = normalizeHostPathKey(projectPath);
  if (key && projectId) {
    next.projects[key] = projectId;
  }
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temp, filePath);
      if (!IS_WINDOWS) {
        await fs.chmod(filePath, 0o600).catch(() => {});
      }
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function resolveAgyConnection({ env = process.env, dataDir = null } = {}) {
  let addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  let csrf = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  let cache = null;
  if ((!addr || !csrf) && dataDir) {
    cache = await readAgyHostCache(dataDir);
    if (!addr && cache.lsAddress) addr = String(cache.lsAddress).trim();
    if (!csrf && cache.csrfToken) csrf = String(cache.csrfToken).trim();
  }
  return { addr, csrf, cache };
}

/**
 * Best-effort sync of a Kilonova room title to an Antigravity Desktop conversation
 * via the local ConversationService API when ANTIGRAVITY_LS_ADDRESS & CSRF token are available.
 */
export async function syncAgyConversationTitle(conversationId, title, { env = process.env, dataDir = null, timeoutMs = 3500 } = {}) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const { addr, csrf } = await resolveAgyConnection({ env, dataDir });
  if (!cid || !cleanTitle || !addr || !csrf) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({
        conversationId: cid,
        annotations: { title: cleanTitle },
      }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function getAgyConversationInfo(conversationId, { env = process.env, dataDir = null, timeoutMs = 3500 } = {}) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const { addr, csrf } = await resolveAgyConnection({ env, dataDir });
  if (!cid || !addr || !csrf) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId: cid }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a real, empty, idle Antigravity Desktop conversation via ConversationService/CreateConversation
 * so that rooms created from Kilonova immediately appear in the Antigravity sidebar.
 */
export async function createAgyDesktopConversation({
  title,
  projectId = null,
  projectPath = '',
  prompt = null,
  env = process.env,
  dataDir = null,
  timeoutMs = 5000,
} = {}) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const { addr, csrf, cache } = await resolveAgyConnection({ env, dataDir });
  if (!cleanTitle || !addr || !csrf) {
    return { created: false, conversationId: null, projectId: null, reason: 'unavailable' };
  }

  let resolvedProjectId = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null;
  if (!resolvedProjectId && projectPath && dataDir) {
    const loadedCache = cache || await readAgyHostCache(dataDir);
    const key = normalizeHostPathKey(projectPath);
    if (key && loadedCache?.projects?.[key]) {
      resolvedProjectId = String(loadedCache.projects[key]).trim() || null;
    }
  }

  const body = { title: cleanTitle };
  if (resolvedProjectId) body.projectId = resolvedProjectId;
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (cleanPrompt) {
    body.prompt = [{ text: cleanPrompt }];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { created: false, conversationId: null, projectId: resolvedProjectId, reason: `http-${res.status}` };
    }
    const payload = await res.json().catch(() => null);
    const conv = payload?.conversation || payload || null;
    const cid = typeof conv?.id === 'string' && conv.id.trim() ? conv.id.trim() : null;
    if (!cid) {
      return { created: false, conversationId: null, projectId: resolvedProjectId, reason: 'missing-id' };
    }
    return {
      created: true,
      conversationId: cid,
      projectId: conv?.metadata?.projectId || resolvedProjectId || null,
      reason: 'ok',
    };
  } catch {
    return { created: false, conversationId: null, projectId: resolvedProjectId, reason: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

export function parseAgyModelsOutput(stdout) {
  const grouped = new Map();
  const orderedIds = [];

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^fetching\b|^available\b|^error:|^model\b|^---/i.test(trimmed)) continue;

    let id = '';
    let displayName = '';
    if (trimmed.includes('\t')) {
      const parts = trimmed.split('\t').map((p) => p.trim()).filter(Boolean);
      id = parts[0] || '';
      displayName = parts[1] || '';
    } else {
      const clean = trimmed.replace(/^[-*•]\s*/, '');
      const m = clean.match(/^([a-zA-Z0-9._:/-]+)(?:\s+(.+))?$/);
      if (!m) continue;
      id = m[1];
      displayName = (m[2] || '').trim();
    }

    if (!id || id.length < 3 || !/[-0-9]/.test(id)) continue;
    const isDefault = /default/i.test(displayName);
    const cleanLabel = displayName.replace(/\(default\)/gi, '').trim();

    const suffixMatch = id.match(EFFORT_SUFFIX_RE);
    if (suffixMatch) {
      const baseId = suffixMatch[1];
      const effort = suffixMatch[2].toLowerCase();
      const baseLabel = cleanLabel
        ? cleanLabel.replace(/\s*\((?:minimal|low|medium|high|xhigh|extra|max)\)\s*$/i, '').trim()
        : baseId;
      let entry = grouped.get(baseId.toLowerCase());
      if (!entry) {
        entry = {
          id: baseId,
          label: baseLabel || baseId,
          isDefault: false,
          efforts: [],
          variants: {},
        };
        grouped.set(baseId.toLowerCase(), entry);
        orderedIds.push(baseId.toLowerCase());
      }
      if (!entry.efforts.includes(effort)) {
        entry.efforts.push(effort);
      }
      entry.variants[effort] = id;
      if (isDefault) entry.isDefault = true;
    } else {
      const key = id.toLowerCase();
      if (!grouped.has(key)) {
        grouped.set(key, {
          id,
          label: cleanLabel || id,
          isDefault,
          efforts: [],
          variants: {},
        });
        orderedIds.push(key);
      }
    }
  }

  return orderedIds.map((key, idx) => {
    const entry = grouped.get(key);
    entry.efforts.sort((a, b) => EFFORT_SUFFIX_ORDER.indexOf(a) - EFFORT_SUFFIX_ORDER.indexOf(b));
    if (idx === 0 && !orderedIds.some((k) => grouped.get(k).isDefault)) {
      entry.isDefault = true;
    }
    return entry;
  });
}

/**
 * Probe live Antigravity CLI models via `agy models`.
 * Never fabricates model IDs; reports auth_required honestly when CLI is not signed in.
 */
export async function probeAgyModels(binaryPath, options = {}) {
  if (!binaryPath) {
    return { status: 'unavailable', models: [], error: '未检测到 agy CLI' };
  }
  const timeoutMs = options.timeoutMs ?? 20000;
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        try { child.kill(); } catch {}
      }
      resolve(val);
    };

    const timer = setTimeout(
      () => finish({ status: 'unavailable', models: [], error: '查询 agy models 超时' }),
      timeoutMs,
    );
    timer.unref?.();

    try {
      child = spawnCliProcess(binaryPath, ['models', ...(options.extraArgs || [])], {
        env: options.env,
        spawnFn: options.spawnFn,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ status: 'unavailable', models: [], error: err?.message || '启动 agy 失败' });
      return;
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => { stdout += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk); });
    child.on('error', (err) => finish({ status: 'unavailable', models: [], error: err?.message || 'agy 进程错误' }));
    child.on('close', (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      const combined = `${stdout}\n${stderr}`;
      if (/sign\s*in|auth(entication)?\s*required|not\s+logged\s+in/i.test(combined)) {
        finish({
          status: 'auth_required',
          models: [],
          error: 'agy CLI 未登录，在终端运行 agy 登录后点刷新即可拉取真实模型',
        });
        return;
      }
      if (code !== 0) {
        finish({
          status: 'unavailable',
          models: [],
          error: (stderr || stdout || 'agy models 执行失败').trim().split(/\r?\n/).pop(),
        });
        return;
      }
      const models = parseAgyModelsOutput(stdout);
      finish(
        models.length > 0
          ? { status: 'ok', models, error: null }
          : { status: 'unavailable', models: [], error: '未从 agy models 解析到可用模型' },
      );
    });
  });
}

/**
 * Detect real available models from both Antigravity (`agy`) and Codex (`codex`) CLIs.
 * Never fabricates unverified model IDs.
 */
export async function detectModels(options = {}) {
  if (options.provider) {
    const p = options.provider;
    const runtime = options.providerStore ? await options.providerStore.runtime(p.agent, p.id) : {};
    return { [p.agent]: await probeProviderModels(p, { ...options, ...runtime }) };
  }
  const clis = options.clis || await detectClis({ ...options, probeVersion: false });
  const [agy, codex] = await Promise.all([
    clis?.agy?.found && clis.agy.path
      ? probeAgyModels(clis.agy.path, options).catch((e) => ({ status: 'unavailable', models: [], error: e?.message || 'probe failed' }))
      : { status: 'unavailable', models: [], error: '未检测到 agy CLI' },
    clis?.codex?.found && clis.codex.path
      ? probeCodexModels(clis.codex.path, options).catch((e) => ({ status: 'unavailable', models: [], error: e?.message || 'probe failed' }))
      : { status: 'unavailable', models: [], error: '未检测到 codex CLI' },
  ]);
  return { agy, codex };
}

/**
 * Detect both Antigravity (`agy`) and Codex (`codex`) CLIs in parallel.
 */
export async function detectClis(options = {}) {
  const [agy, codex] = await Promise.all([
    detectCli('agy', options),
    detectCli('codex', options),
  ]);
  return {
    agy: { found: agy.found, path: agy.path, version: agy.version },
    codex: { found: codex.found, path: codex.path, version: codex.version },
  };
}

export async function probeProviderModels(provider, options = {}) {
  if (provider.mode === 'cli') {
    const binary = options.binaryPath || await resolveBinaryPath(provider.agent, null, options);
    return provider.agent === 'agy' ? probeAgyModels(binary, options) : probeCodexModels(binary, options);
  }
  const key = provider.apiKey || (options.env || process.env)[provider.apiKeyEnv] || '';
  const base = provider.baseUrl.replace(/\/$/, '');
  const urls = [base + '/models'];
  if (provider.agent === 'agy' && !/\/v1(beta)?$/.test(base)) urls.push(base + '/v1beta/models');
  let error = '模型列表接口不可用';
  for (const url of urls) {
    try {
      const response = await (options.fetchFn || fetch)(url, { headers: key ? { Authorization: `Bearer ${key}`, ...(provider.agent === 'agy' ? { 'x-goog-api-key': key } : {}) } : {}, signal: AbortSignal.timeout(options.timeoutMs || 5000), redirect: 'error' });
      if (!response.ok) { error = `模型接口 HTTP ${response.status}`; continue; }
      const body = await response.json();
      const rows = body.data || body.models;
      if (!Array.isArray(rows)) continue;
      const models = rows.map(m => {
        const id = String(m.id || m.name || '').replace(/^models\//, '');
        const levels = m.efforts || m.supportedReasoningEfforts || m.supportedThinkingLevels;
        const efforts = Array.isArray(levels) ? levels.map(level =>
          typeof level === 'string' ? level.toLowerCase() : level?.reasoningEffort?.toLowerCase(),
        ).filter(Boolean) : [];
        return { id, label: m.displayName || id, efforts, isDefault: id === provider.defaultModel };
      }).filter(m => m.id);
      return { status: 'ok', connected: true, source: 'remote', models, modelCount: models.length, error: null };
    } catch { error = '模型接口连接失败或响应无效'; }
  }
  const models = [...new Set([provider.defaultModel, ...(provider.customModels || [])].filter(Boolean))]
    .map(id => ({ id, label: id, efforts: [], isDefault: id === provider.defaultModel }));
  return { status: models.length ? 'configured' : 'unavailable', connected: false, source: 'configured', models, modelCount: models.length, error };
}
