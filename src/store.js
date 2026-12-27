import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock } from './file-lock.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.kilonova');
export const VALID_ROLE_MODES = new Set(['split', 'dual-write']);
export const VALID_PERMISSION_MODES = new Set(['sandbox-approve', 'full-auto']);
export const VALID_EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
export const VALID_LANGUAGES = new Set(['zh', 'en']);
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS = 6;
const IMAGE_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

const IS_WINDOWS = process.platform === 'win32';

export function clampMaxRelayTurns(value, fallback = 6) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(30, Math.round(num)));
}

export function normalizeSessionId(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeRoomSessions(input = {}) {
  const sessions = {};
  for (const client of ['agy', 'codex']) {
    const source = input.sessions?.[client] || {};
    const desktopId = source.desktopId !== undefined
      ? source.desktopId
      : (input[`${client}DesktopSessionId`] !== undefined
        ? input[`${client}DesktopSessionId`] : input[`${client}SessionId`]);
    sessions[client] = {
      desktopId: normalizeSessionId(desktopId) ?? null,
      workerId: normalizeSessionId(source.workerId) ?? null,
      relayId: normalizeSessionId(source.relayId) ?? null,
    };
  }
  return sessions;
}

function withRoomSessions(room) {
  const sessions = normalizeRoomSessions(room);
  const result = {
    agyProviderId: null,
    codexProviderId: null,
    agyFallbackProviderId: null,
    codexFallbackProviderId: null,
    ...room,
    sessions,
  };
  for (const client of ['agy', 'codex']) {
    const { desktopId, relayId, workerId } = sessions[client];
    result[`${client}SessionId`] = desktopId ?? relayId ?? workerId ?? null;
  }
  return result;
}

export function roomProviderKey(room, agent) {
  return room[`${agent}ProviderId`] || `${agent}-cli-default`;
}

export function getProviderSession(room, agent, slot) {
  return room.providerSessions?.[agent]?.[roomProviderKey(room, agent)]?.[slot] || null;
}

export function runtimeSessionId(room, agent, slot) {
  const saved = getProviderSession(room, agent, slot)?.id;
  const key = roomProviderKey(room, agent);
  if (key !== agent + '-cli-default') return saved || null;
  const slots = room.sessions?.[agent] || {};
  if (agent === 'codex') {
    const desktop = slots.desktopId;
    const replacement = room.codexCliReplacement;
    if (desktop && replacement?.desktopId === desktop) return replacement.id;
    return desktop || slots.relayId || getProviderSession(room, agent, 'relayId')?.id
      || slots.workerId || saved || room.codexSessionId || null;
  }
  return saved || slots[slot] || slots.workerId || slots.relayId || null;
}

export function usesProviderHistory(room, agent) {
  return Boolean(room.providerHistory?.[agent]) || roomProviderKey(room, agent) !== `${agent}-cli-default`;
}

function normalizeSessionClient(client) {
  const value = String(client || '').trim().toLowerCase();
  if (value !== 'agy' && value !== 'codex') throw new Error(`Invalid session client: ${client}`);
  return value;
}

export function normalizeEffort(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '' || normalized === 'default') return null;
  if (VALID_EFFORT_LEVELS.has(normalized)) return normalized;
  throw new Error(`Invalid effort level: ${value}`);
}

export function normalizeLanguage(value, fallback = 'zh') {
  if (value === undefined) return undefined;
  if (value === null) return fallback;
  const s = String(value).trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'zh' || s === 'zh-cn' || s === 'zh-tw' || s === 'chinese' || s === '中文') return 'zh';
  if (s === 'en' || s === 'en-us' || s === 'en-gb' || s === 'english' || s === '英文') return 'en';
  throw new Error(`Invalid language: ${value}`);
}

function normalizeModel(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = String(value).trim();
  return normalized && normalized.toLowerCase() !== 'default' ? normalized : null;
}

/**
 * Normalize a project path for reliable comparison across OSes
 * (strips trailing separators except filesystem roots; lowercases on Windows).
 */
export function normalizeProjectPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let resolved = path.resolve(inputPath.trim());
  const parsedRoot = path.parse(resolved).root;
  while (resolved.length > parsedRoot.length && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

/**
 * Returns true if targetPath is equal to rootPath or a subdirectory inside rootPath.
 */
export function isPathWithin(targetPath, rootPath) {
  const normTarget = normalizeProjectPath(targetPath);
  const normRoot = normalizeProjectPath(rootPath);
  if (!normTarget || !normRoot) return false;
  if (normTarget === normRoot) return true;
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normTarget.startsWith(rootWithSep);
}

export function assertSafeRoomId(roomId) {
  if (typeof roomId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(roomId)) {
    throw new Error('Invalid roomId');
  }
}

// Scan for LF in bytes so a UTF-8 character spanning two reads stays intact.
async function readMessageTail(file, limit, beforeOffset = null) {
  const handle = await fs.open(file, 'r');
  try {
    const records = [];
    let fragments = [];
    let nextCursor = 0;
    const size = (await handle.stat()).size;
    let end = beforeOffset == null ? size : Math.max(0, Math.min(size, Math.trunc(beforeOffset)));
    // A cursor inside a line must skip its partial suffix, even if it parses as JSON.
    let skipPartial = end < size;
    function finish(bytes, start) {
      if (skipPartial) {
        skipPartial = false;
        return;
      }
      const line = (fragments.length ? Buffer.concat([bytes, ...fragments.reverse()]) : bytes).toString('utf8').trim();
      fragments = [];
      if (line) {
        try { records.push(JSON.parse(line)); nextCursor = start; } catch { /* same as full history */ }
      }
    }
    while (end > 0 && records.length < limit) {
      const start = Math.max(0, end - 65536);
      const chunk = Buffer.allocUnsafe(end - start);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
      let right = bytesRead;
      for (let i = right - 1; i >= 0 && records.length < limit; i--) {
        if (chunk[i] === 10) {
          finish(chunk.subarray(i + 1, right), start + i + 1);
          right = i;
        }
      }
      if (right && !skipPartial) fragments.push(chunk.subarray(0, right));
      end = start;
    }
    if (records.length < limit && fragments.length) finish(Buffer.alloc(0), 0);
    return { messages: records.reverse(), hasMore: nextCursor > 0, nextCursor };
  } finally { await handle.close(); }
}

export class RoomStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = path.resolve(dataDir);
    this.roomsFile = path.join(this.dataDir, 'rooms.json');
    this.roomsDir = path.join(this.dataDir, 'rooms');
    this._rooms = null;
    this._roomsStatSig = null;
    this._writeQueue = Promise.resolve();
    this._heldJson = new AsyncLocalStorage();
    this._roomQueues = new Map();
    this._codexWriters = new Map();
  }

  // Worker and relay have different event listeners. Retire the idle owner before
  // attaching another app-server, including during the asynchronous startup gap.
  async claimCodexWriter(roomId, owner, retire) {
    const previous = this._codexWriters.get(roomId);
    if (previous?.active) throw new Error('Codex 正在此房间执行任务，请在当前回合完成后重试。');
    const writer = { owner, retire, active: true };
    this._codexWriters.set(roomId, writer);
    try {
      if (previous && previous.owner !== owner) await previous.retire();
    } catch (err) {
      this._codexWriters.set(roomId, previous);
      throw err;
    }
    return () => { writer.active = false; };
  }

  forgetCodexWriter(roomId, owner) {
    if (this._codexWriters.get(roomId)?.owner === owner) this._codexWriters.delete(roomId);
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.roomsDir, { recursive: true });
    await this._loadRooms({ force: true });
  }

  async _getRoomsFileSig() {
    try {
      const st = await fs.stat(this.roomsFile);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'ENOENT';
      return null;
    }
  }

  async _loadRooms({ force = false } = {}) {
    if (!force) await this._writeQueue;
    const sig = await this._getRoomsFileSig();
    if (!force && this._rooms !== null && sig !== null && sig === this._roomsStatSig) {
      return this._rooms;
    }
    try {
      const raw = await fs.readFile(this.roomsFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.rooms) ? parsed.rooms : [];
      this._rooms = new Map();
      for (const room of list) {
        if (room && typeof room.id === 'string') {
          this._rooms.set(room.id, withRoomSessions(room));
        }
      }
      this._roomsStatSig = sig;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        throw err;
      }
      this._rooms = new Map();
      this._roomsStatSig = 'ENOENT';
    }
    return this._rooms;
  }

  _enqueueGlobal(fn) {
    const next = this._writeQueue.then(() => withFileLock(this.roomsFile + '.lock', fn));
    this._writeQueue = next.catch(() => {});
    return next;
  }

  _enqueueRoom(roomId, fn) {
    const prev = this._roomQueues.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this._roomQueues.set(roomId, next.catch(() => {}));
    return next;
  }

  async _atomicWriteFile(targetFile, content) {
    const dir = path.dirname(targetFile);
    await fs.mkdir(dir, { recursive: true });
    const tmpFile = `${targetFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmpFile, content, 'utf8');
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(tmpFile, targetFile); break; }
        catch (err) {
          if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
          await delay(10 * 2 ** attempt);
        }
      }
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  async _persistRooms(map) {
    const rooms = Array.from(map.values());
    const payload = JSON.stringify({ version: 1, rooms }, null, 2);
    try {
      await this._atomicWriteFile(this.roomsFile, payload);
      const sig = await this._getRoomsFileSig();
      this._rooms = map;
      this._roomsStatSig = sig;
    } catch (err) {
      this._rooms = null;
      throw err;
    }
  }

  getRoomDir(roomId) {
    assertSafeRoomId(roomId);
    const dir = path.resolve(this.roomsDir, roomId);
    if (path.dirname(dir) !== this.roomsDir) throw new Error('Invalid roomId');
    return dir;
  }

  getAttachmentsDir(roomId) {
    return path.join(this.getRoomDir(roomId), 'attachments');
  }

  async saveAttachment(roomId, input = {}) {
    if (!input || typeof input !== 'object') throw new Error('Invalid image attachment');
    let { data, mimeType } = input;
    if (input.dataUrl !== undefined) {
      const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]*)$/.exec(input.dataUrl);
      if (!match) throw new Error('Invalid image data URL');
      [, mimeType, data] = match;
    }
    mimeType = String(mimeType || '').toLowerCase();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    const ext = IMAGE_EXTENSIONS[mimeType];
    if (!ext) throw new Error('Unsupported image MIME type');
    if (typeof data !== 'string' || !data || data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
      || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new Error('Invalid image base64 data or image exceeds 8 MB');
    }
    const buffer = Buffer.from(data, 'base64');
    if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES || buffer.toString('base64') !== data) {
      throw new Error('Invalid image base64 data or image exceeds 8 MB');
    }
    const id = `att_${crypto.randomBytes(6).toString('hex')}`;
    const fileName = `${id}.${ext}`;
    const fullPath = path.resolve(this.getAttachmentsDir(roomId), fileName);
    await fs.mkdir(this.getAttachmentsDir(roomId), { recursive: true });
    await fs.writeFile(fullPath, buffer);
    const name = String(input.name || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160);
    return { id, kind: 'image', mimeType, name: name || `image.${ext}`, fileName, path: fullPath, size: buffer.length, createdAt: new Date().toISOString() };
  }

  async readAttachment(roomId, idOrFileName) {
    if (typeof idOrFileName !== 'string' || !/^att_[a-f0-9]+(?:\.(?:png|jpe?g|webp|gif))?$/.test(idOrFileName)) {
      throw new Error('Invalid attachment id');
    }
    const dir = path.resolve(this.getAttachmentsDir(roomId));
    let fileName = idOrFileName;
    try {
      if (!fileName.includes('.')) {
        fileName = (await fs.readdir(dir)).find((name) => name.startsWith(`${idOrFileName}.`) && /^att_[a-f0-9]+\.(png|jpe?g|webp|gif)$/.test(name));
        if (!fileName) return null;
      }
      const fullPath = path.resolve(dir, fileName);
      if (path.dirname(fullPath) !== dir || path.dirname(await fs.realpath(fullPath)) !== await fs.realpath(dir)) throw new Error('Invalid attachment id');
      const buffer = await fs.readFile(fullPath);
      const ext = path.extname(fileName).slice(1);
      const mimeType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
      return { id: fileName.split('.')[0], fileName, mimeType, path: fullPath, size: buffer.length, buffer };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async listRooms() {
    const map = await this._loadRooms();
    return Array.from(map.values())
      .map(withRoomSessions)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  async getRoom(roomId) {
    const map = await this._loadRooms();
    const room = map.get(roomId);
    return room ? withRoomSessions(room) : null;
  }

  /**
   * Find the room bound to projectPath (exact match preferred, then deepest parent room).
   * Returns null if projectPath is not inside any bound room.
   */
  async findRoomByPath(projectPath) {
    return (await this.findRoomsByPath(projectPath))[0] || null;
  }

  async findRoomsByPath(projectPath) {
    const normTarget = normalizeProjectPath(projectPath);
    if (!normTarget) return [];
    const rooms = await this.listRooms();

    let bestMatches = [];
    let bestLength = -1;

    for (const room of rooms) {
      if (!room.projectPath) continue;
      if (isPathWithin(normTarget, room.projectPath)) {
        const normRoot = normalizeProjectPath(room.projectPath);
        if (normRoot.length > bestLength) {
          bestMatches = [room];
          bestLength = normRoot.length;
        } else if (normRoot.length === bestLength) {
          bestMatches.push(room);
        }
      }
    }

    return bestMatches;
  }

  async findRoomByDesktopSession(client, sessionId) {
    client = normalizeSessionClient(client);
    const sid = normalizeSessionId(sessionId);
    if (!sid) return null;
    const rooms = await this.listRooms();
    return rooms.find((room) => room.sessions[client].desktopId === sid) || null;
  }

  // Validate every binding before transferring any, so a rejected operation changes nothing.
  _checkDesktopBindings(map, room, { force = false } = {}) {
    const conflicts = [];
    for (const client of ['agy', 'codex']) {
      const sid = room.sessions[client].desktopId;
      if (!sid) continue;
      for (const other of map.values()) {
        if (other.id === room.id || other.sessions[client].desktopId !== sid) continue;
        if (!force) {
          throw new Error(`${client} desktop session "${sid}" is already bound to room "${other.name}" (${other.id}).`);
        }
        conflicts.push({ client, other });
      }
    }
    for (const { client, other } of conflicts) {
      const cleared = withRoomSessions(map.get(other.id));
      cleared.sessions[client].desktopId = null;
      cleared.updatedAt = new Date().toISOString();
      map.set(other.id, withRoomSessions(cleared));
    }
  }

  async bindDesktopSession(roomId, client, desktopId, { force = false } = {}) {
    client = normalizeSessionClient(client);
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (!existing) throw new Error(`Room not found: ${roomId}`);
      const updated = withRoomSessions(existing);
      updated.sessions[client].desktopId = normalizeSessionId(desktopId) ?? null;
      this._checkDesktopBindings(map, updated, { force });
      updated.updatedAt = new Date().toISOString();
      map.set(roomId, withRoomSessions(updated));
      await this._persistRooms(map);
      return withRoomSessions(updated);
    });
  }

  async updateRuntimeSession(roomId, client, slot, sessionId, { providerKey, checkpoint, replacedThreadId } = {}) {
    client = normalizeSessionClient(client);
    if (slot !== 'workerId' && slot !== 'relayId') throw new Error(`Invalid runtime session slot: ${slot}`);
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (!existing) return null;
      const updated = withRoomSessions(existing);
      const sid = normalizeSessionId(sessionId) ?? null;
      const key = roomProviderKey(updated, client);
      if (providerKey && providerKey !== key) return null;
      if (client === 'codex' && key === 'codex-cli-default' && sid && replacedThreadId
        && updated.sessions.codex.desktopId && runtimeSessionId(updated, client, slot) === replacedThreadId) {
        updated.codexCliReplacement = { desktopId: updated.sessions.codex.desktopId, id: sid };
      }
      if (sid) {
        const saved = getProviderSession(updated, client, slot);
        updated.providerSessions = {
          ...updated.providerSessions,
          [client]: {
            ...updated.providerSessions?.[client],
            [key]: {
              ...updated.providerSessions?.[client]?.[key],
              [slot]: { id: sid, checkpoint: checkpoint ?? (saved?.id === sid ? saved.checkpoint : null) },
            },
          },
        };
      }
      updated.sessions[client][slot] = sid;
      if (client === 'codex' && (!updated.codexProviderId || updated.codexProviderId === 'codex-cli-default') && !updated.sessions.codex.desktopId && sid
        && !Array.from(map.values()).some((room) => room.id !== roomId && room.sessions.codex.desktopId === sid)) {
        updated.sessions.codex.desktopId = sid;
      }
      updated.updatedAt = new Date().toISOString();
      map.set(roomId, withRoomSessions(updated));
      await this._persistRooms(map);
      return withRoomSessions(updated);
    });
  }

  async createRoom(input = {}) {
    if (!input.projectPath || typeof input.projectPath !== 'string' || !input.projectPath.trim()) {
      throw new Error('projectPath is required');
    }
    const projectPath = path.resolve(input.projectPath.trim());
    const name = (typeof input.name === 'string' && input.name.trim())
      ? input.name.trim()
      : (path.basename(projectPath) || projectPath);

    const roleMode = VALID_ROLE_MODES.has(input.roleMode) ? input.roleMode : 'split';
    const permissionMode = VALID_PERMISSION_MODES.has(input.permissionMode)
      ? input.permissionMode
      : 'sandbox-approve';
    const maxRelayTurns = clampMaxRelayTurns(input.maxRelayTurns, 6);

    const now = new Date().toISOString();
    const id = `rm_${crypto.randomBytes(6).toString('hex')}`;
    const room = withRoomSessions({
      id,
      name,
      projectPath,
      roleMode,
      permissionMode,
      maxRelayTurns,
      sessions: normalizeRoomSessions(input),
      agyProviderId: input.agyProviderId || null,
      codexProviderId: input.codexProviderId || null,
      agyFallbackProviderId: input.agyFallbackProviderId || null,
      codexFallbackProviderId: input.codexFallbackProviderId || null,
      agyModel: normalizeModel(input.agyModel) ?? null,
      codexModel: normalizeModel(input.codexModel) ?? null,
      agyEffort: normalizeEffort(input.agyEffort) ?? null,
      codexEffort: normalizeEffort(input.codexEffort) ?? null,
      mirrorDesktopChat: input.mirrorDesktopChat === undefined ? true : Boolean(input.mirrorDesktopChat),
      language: normalizeLanguage(input.language, 'zh') ?? 'zh',
      createdAt: now,
      updatedAt: now,
      lastSyncAt: null,
    });

    await this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      this._checkDesktopBindings(map, room, { force: input.force });
      map.set(id, room);
      await fs.mkdir(this.getRoomDir(id), { recursive: true });
      await this._persistRooms(map);
    });

    return withRoomSessions(room);
  }

  async updateRoom(roomId, patch = {}) {
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (!existing) return null;

      let updated = withRoomSessions(existing);

      if (typeof patch.name === 'string' && patch.name.trim()) {
        updated.name = patch.name.trim();
      }
      if (patch.roleMode !== undefined) {
        if (!VALID_ROLE_MODES.has(patch.roleMode)) {
          throw new Error(`Invalid roleMode: ${patch.roleMode}`);
        }
        updated.roleMode = patch.roleMode;
      }
      if (patch.permissionMode !== undefined) {
        if (!VALID_PERMISSION_MODES.has(patch.permissionMode)) {
          throw new Error(`Invalid permissionMode: ${patch.permissionMode}`);
        }
        updated.permissionMode = patch.permissionMode;
      }
      if (patch.maxRelayTurns !== undefined) {
        updated.maxRelayTurns = clampMaxRelayTurns(patch.maxRelayTurns, updated.maxRelayTurns);
      }
      for (const client of ['agy', 'codex']) {
        const fields = { ...updated.sessions[client], ...patch.sessions?.[client] };
        const desktopId = patch[`${client}DesktopSessionId`] !== undefined
          ? patch[`${client}DesktopSessionId`] : patch[`${client}SessionId`];
        if (desktopId !== undefined && patch.sessions?.[client]?.desktopId === undefined) fields.desktopId = desktopId;
        updated.sessions[client] = fields;
      }
      updated = withRoomSessions(updated);
      for (const agent of ['agy', 'codex']) {
        const field = `${agent}ProviderId`;
        if (patch[field] === undefined) continue;
        const previous = roomProviderKey(updated, agent);
        updated[field] = patch[field] || null;
        if (roomProviderKey(updated, agent) !== previous) {
          for (const slot of ['workerId', 'relayId']) {
            const id = updated.sessions[agent][slot];
            if (!id || getProviderSession(existing, agent, slot)) continue;
            updated.providerSessions = {
              ...updated.providerSessions,
              [agent]: {
                ...updated.providerSessions?.[agent],
                [previous]: { ...updated.providerSessions?.[agent]?.[previous], [slot]: { id, checkpoint: null } },
              },
            };
          }
          updated.providerHistory = { ...updated.providerHistory, [agent]: true };
          updated.sessions[agent].workerId = null;
          updated.sessions[agent].relayId = null;
          if (patch[`${agent}Model`] === undefined) updated[`${agent}Model`] = null;
        }
      }
      if (patch.agyModel !== undefined) {
        updated.agyModel = normalizeModel(patch.agyModel);
      }
      for (const agent of ['agy', 'codex']) {
        const fbField = `${agent}FallbackProviderId`;
        if (patch[fbField] !== undefined) {
          updated[fbField] = patch[fbField] ? String(patch[fbField]).trim() : null;
        }
      }
      if (patch.codexModel !== undefined) {
        updated.codexModel = normalizeModel(patch.codexModel);
      }
      if (patch.agyEffort !== undefined) {
        updated.agyEffort = normalizeEffort(patch.agyEffort);
      }
      if (patch.codexEffort !== undefined) {
        updated.codexEffort = normalizeEffort(patch.codexEffort);
      }
      if (patch.mirrorDesktopChat !== undefined) {
        updated.mirrorDesktopChat = Boolean(patch.mirrorDesktopChat);
      }
      if (patch.language !== undefined) {
        updated.language = normalizeLanguage(patch.language, updated.language || 'zh');
      }
      if (patch.lastSyncAt !== undefined) {
        updated.lastSyncAt = patch.lastSyncAt ? String(patch.lastSyncAt) : null;
      }

      this._checkDesktopBindings(map, updated);
      updated.updatedAt = new Date().toISOString();
      map.set(roomId, updated);
      await this._persistRooms(map);
      return withRoomSessions(updated);
    });
  }

  async deleteRoom(roomId) {
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      if (!map.has(roomId)) return false;
      map.delete(roomId);
      await this._persistRooms(map);
      await fs.rm(this.getRoomDir(roomId), { recursive: true, force: true }).catch(() => {});
      this._roomQueues.delete(roomId);
      return true;
    });
  }

  async appendMessage(roomId, message) {
    const record = {
      id: message.id || `msg_${crypto.randomBytes(6).toString('hex')}`,
      roomId,
      turnId: message.turnId ?? null,
      sender: message.sender || 'system',
      role: message.role || 'system',
      target: message.target ?? null,
      kind: message.kind || 'chat',
      text: typeof message.text === 'string' ? message.text : '',
      thought: typeof message.thought === 'string' ? message.thought : '',
      tools: Array.isArray(message.tools) ? message.tools : [],
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      aborted: Boolean(message.aborted),
      relayTurn: message.relayTurn ?? null,
      meta: message.meta ?? null,
      createdAt: message.createdAt || new Date().toISOString(),
      completedAt: message.completedAt ?? new Date().toISOString(),
    };

    await this._enqueueRoom(roomId, async () => {
      const dir = this.getRoomDir(roomId);
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, 'messages.jsonl');
      await withFileLock(file + '.lock', () => fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8'));
    });

    await this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (existing) {
        existing.latestMessageId = record.id;
        existing.updatedAt = record.completedAt || record.createdAt;
        await this._persistRooms(map);
      }
    });

    return record;
  }

  async getMessagesPage(roomId, { limit = 40, beforeOffset = null } = {}) {
    return this.getMessages(roomId, { limit, beforeOffset, includePage: true });
  }

  async getMessages(roomId, { limit, beforeOffset = null, includePage = false } = {}) {
    const file = path.join(this.getRoomDir(roomId), 'messages.jsonl');
    let raw;
    try {
      if (includePage || (Number.isInteger(limit) && limit > 0)) {
        const page = await readMessageTail(file, limit, beforeOffset);
        return includePage ? page : page.messages;
      }
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return includePage ? { messages: [], hasMore: false, nextCursor: 0 } : [];
      throw err;
    }

    const messages = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        messages.push(JSON.parse(trimmed));
      } catch {
        // Ignore corrupted trailing line
      }
    }

    return messages;
  }

  async readSummary(roomId) {
    const file = path.join(this.getRoomDir(roomId), 'summary.md');
    try {
      return await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw err;
    }
  }

  async writeSummary(roomId, content) {
    return this._enqueueRoom(roomId, async () => {
      const file = path.join(this.getRoomDir(roomId), 'summary.md');
      await this._atomicWriteFile(file, String(content ?? ''));
    });
  }

  async readRoomJson(roomId, filename, fallback = null) {
    const file = path.join(this.getRoomDir(roomId), filename);
    try {
      const raw = await fs.readFile(file, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err && err.code === 'ENOENT') return fallback;
      return fallback;
    }
  }

  // The hook mirror uses a readLedger/writeLedger pair inside a shared lock.
  async withRoomJsonLock(roomId, filename, fn) {
    if (path.basename(filename) !== filename || !filename.endsWith('.json')) throw new Error('Invalid JSON filename');
    const file = path.join(this.getRoomDir(roomId), filename);
    const held = this._heldJson.getStore();
    if (held?.file === file && held.active) return fn(file);
    return withFileLock(file + '.lock', async () => {
      const scope = { file, active: true };
      try { return await this._heldJson.run(scope, () => fn(file)); }
      finally { scope.active = false; }
    });
  }

  async updateRoomJson(roomId, filename, updater, fallback = null) {
    return this.withRoomJsonLock(roomId, filename, async file => {
      let value;
      try { value = JSON.parse(await fs.readFile(file, 'utf8')); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        value = fallback;
      }
      const next = await updater(value);
      if (next === undefined) return value;
      await this._atomicWriteFile(file, JSON.stringify(next, null, 2));
      return next;
    });
  }

  async writeRoomJson(roomId, filename, data) {
    await this.updateRoomJson(roomId, filename, () => data);
  }

  async readSyncSnapshot(roomId) {
    return this.readRoomJson(roomId, 'sync-snapshot.json', null);
  }

  async writeSyncSnapshot(roomId, snapshot) {
    return this.writeRoomJson(roomId, 'sync-snapshot.json', snapshot);
  }

  async readLedger(roomId) {
    return this.readRoomJson(roomId, 'ledger.json', null);
  }

  async writeLedger(roomId, ledger) {
    return this.writeRoomJson(roomId, 'ledger.json', ledger);
  }

  async readLeases(roomId) {
    return this.readRoomJson(roomId, 'leases.json', null);
  }

  async writeLeases(roomId, data) {
    return this.writeRoomJson(roomId, 'leases.json', data);
  }

  async readJobs(roomId) {
    return this.readRoomJson(roomId, 'jobs.json', null);
  }

  async writeJobs(roomId, data) {
    return this.writeRoomJson(roomId, 'jobs.json', data);
  }
}
