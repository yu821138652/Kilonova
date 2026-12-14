import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.kilonova');
export const VALID_ROLE_MODES = new Set(['split', 'dual-write']);
export const VALID_PERMISSION_MODES = new Set(['sandbox-approve', 'full-auto']);
export const VALID_EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
export const VALID_LANGUAGES = new Set(['zh', 'en']);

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

export class RoomStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = path.resolve(dataDir);
    this.roomsFile = path.join(this.dataDir, 'rooms.json');
    this.roomsDir = path.join(this.dataDir, 'rooms');
    this._rooms = null;
    this._roomsStatSig = null;
    this._writeQueue = Promise.resolve();
    this._roomQueues = new Map();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.roomsDir, { recursive: true });
    await this._loadRooms({ force: true });
  }

  async _getRoomsFileSig() {
    try {
      const st = await fs.stat(this.roomsFile);
      return `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'ENOENT';
      return null;
    }
  }

  async _loadRooms({ force = false } = {}) {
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
          this._rooms.set(room.id, room);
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
    const next = this._writeQueue.then(fn, fn);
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
    await fs.writeFile(tmpFile, content, 'utf8');
    try {
      await fs.rename(tmpFile, targetFile);
    } catch {
      await fs.writeFile(targetFile, content, 'utf8');
      await fs.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  async _persistRooms() {
    const rooms = Array.from(this._rooms.values());
    const payload = JSON.stringify({ version: 1, rooms }, null, 2);
    await this._atomicWriteFile(this.roomsFile, payload);
    this._roomsStatSig = await this._getRoomsFileSig();
  }

  getRoomDir(roomId) {
    return path.join(this.roomsDir, roomId);
  }

  async listRooms() {
    const map = await this._loadRooms();
    return Array.from(map.values())
      .map((room) => ({ ...room }))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  async getRoom(roomId) {
    const map = await this._loadRooms();
    const room = map.get(roomId);
    return room ? { ...room } : null;
  }

  /**
   * Find the room bound to projectPath (exact match preferred, then deepest parent room).
   * Returns null if projectPath is not inside any bound room.
   */
  async findRoomByPath(projectPath) {
    const normTarget = normalizeProjectPath(projectPath);
    if (!normTarget) return null;
    const rooms = await this.listRooms();

    let bestMatch = null;
    let bestLength = -1;

    for (const room of rooms) {
      if (!room.projectPath) continue;
      if (isPathWithin(normTarget, room.projectPath)) {
        const normRoot = normalizeProjectPath(room.projectPath);
        if (normRoot.length > bestLength) {
          bestMatch = room;
          bestLength = normRoot.length;
        }
      }
    }

    return bestMatch ? { ...bestMatch } : null;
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
    const room = {
      id,
      name,
      projectPath,
      roleMode,
      permissionMode,
      maxRelayTurns,
      agySessionId: normalizeSessionId(input.agySessionId) ?? null,
      codexSessionId: normalizeSessionId(input.codexSessionId) ?? null,
      agyModel: normalizeModel(input.agyModel) ?? null,
      codexModel: normalizeModel(input.codexModel) ?? null,
      agyEffort: normalizeEffort(input.agyEffort) ?? null,
      codexEffort: normalizeEffort(input.codexEffort) ?? null,
      mirrorDesktopChat: input.mirrorDesktopChat === undefined ? true : Boolean(input.mirrorDesktopChat),
      language: normalizeLanguage(input.language, 'zh') ?? 'zh',
      createdAt: now,
      updatedAt: now,
      lastSyncAt: null,
    };

    await this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      map.set(id, room);
      await fs.mkdir(this.getRoomDir(id), { recursive: true });
      await this._persistRooms();
    });

    return { ...room };
  }

  async updateRoom(roomId, patch = {}) {
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (!existing) return null;

      const updated = { ...existing };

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
      if (patch.agySessionId !== undefined) {
        updated.agySessionId = normalizeSessionId(patch.agySessionId);
      }
      if (patch.codexSessionId !== undefined) {
        updated.codexSessionId = normalizeSessionId(patch.codexSessionId);
      }
      if (patch.agyModel !== undefined) {
        updated.agyModel = normalizeModel(patch.agyModel);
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

      updated.updatedAt = new Date().toISOString();
      map.set(roomId, updated);
      await this._persistRooms();
      return { ...updated };
    });
  }

  async deleteRoom(roomId) {
    return this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      if (!map.has(roomId)) return false;
      map.delete(roomId);
      await this._persistRooms();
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
      await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
    });

    await this._enqueueGlobal(async () => {
      const map = await this._loadRooms({ force: true });
      const existing = map.get(roomId);
      if (existing) {
        existing.updatedAt = record.completedAt || record.createdAt;
        await this._persistRooms();
      }
    });

    return record;
  }

  async getMessages(roomId, { limit } = {}) {
    const file = path.join(this.getRoomDir(roomId), 'messages.jsonl');
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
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

    if (Number.isInteger(limit) && limit > 0 && messages.length > limit) {
      return messages.slice(-limit);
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

  async writeRoomJson(roomId, filename, data) {
    return this._enqueueRoom(roomId, async () => {
      const file = path.join(this.getRoomDir(roomId), filename);
      await this._atomicWriteFile(file, JSON.stringify(data, null, 2));
    });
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
