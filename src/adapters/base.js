import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';

export function isPoisonedSessionError(message) {
  if (typeof message !== 'string') return false;
  return /file or media data is empty, corrupted, or malformed/i.test(message)
    || (/INVALID_ARGUMENT/i.test(message) && /unable to process input|media|file|image/i.test(message))
    || /corrupt(?:ed)? (?:image|media|file|session|conversation|thread|history)|invalid conversation history/i.test(message)
    || /context[_\s-]*(?:length|window)[_\s-]*exceeded|maximum context length|prompt is too long|exceeds the maximum number of tokens/i.test(message);
}

export function isPoisonedSessionReply(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  return Boolean(value) && value.length <= 500 && value.split(/\r\n?|\n/).length <= 4
    && /^(?:⚠️?|❌|Error:|API\s*Error:|INVALID_ARGUMENT\b|400\b)/i.test(value)
    && isPoisonedSessionError(value);
}

// Only native turn failures are eligible. Reset and persistence errors must propagate.
export async function sendRecoverableTurn(adapter, params, streamedText) {
  let result;
  try {
    result = await adapter.sendTurn(params) || {};
  } catch (err) {
    if (!isPoisonedSessionError(err.message)) throw err;
    return { error: err.message, poisonedReason: err.message };
  }
  const reply = result.text || streamedText();
  const error = result.error?.message || result.error;
  const poisonedReason = isPoisonedSessionError(error) ? error
    : isPoisonedSessionReply(reply) ? reply.trim() : null;
  return { ...result, error, poisonedReason };
}

export const AGENT_IDS = Object.freeze({
  AGY: 'agy',
  CODEX: 'codex',
});

export const ROLE_MODES = Object.freeze({
  PLANNER: 'planner',
  IMPLEMENTER: 'implementer',
});

export const PERMISSION_MODES = Object.freeze({
  SANDBOX_APPROVE: 'sandbox-approve',
  FULL_AUTO: 'full-auto',
});

export const APPROVAL_DECISIONS = Object.freeze({
  ALLOW: 'allow',
  DENY: 'deny',
});

export function normalizeRoleMode(value, fallback = ROLE_MODES.IMPLEMENTER) {
  if (value === ROLE_MODES.PLANNER || value === ROLE_MODES.IMPLEMENTER) {
    return value;
  }
  return fallback;
}

export function normalizePermissionMode(value, fallback = PERMISSION_MODES.SANDBOX_APPROVE) {
  if (value === PERMISSION_MODES.SANDBOX_APPROVE || value === PERMISSION_MODES.FULL_AUTO) {
    return value;
  }
  return fallback;
}

export function composeTurnPrompt(text, systemContext) {
  const body = typeof text === 'string' ? text : '';
  const ctx = typeof systemContext === 'string' ? systemContext.trim() : '';
  if (!ctx) return body;
  return `[Kilonova Room Context]\n${ctx}\n\n${body}`;
}

/**
 * Reusable newline-delimited JSON-RPC 2.0 client over stdio pipes.
 * Tolerates servers that omit `"jsonrpc": "2.0"` on incoming frames (e.g. Codex app-server).
 */
export class JsonRpcLineClient extends EventEmitter {
  constructor({ input = null, output = null, includeJsonRpcField = true } = {}) {
    super();
    this.input = input;   // Readable stream (child.stdout)
    this.output = output; // Writable stream (child.stdin)
    this.includeJsonRpcField = includeJsonRpcField;

    this._nextId = 1;
    this._pending = new Map();
    this._buffer = '';
    this._decoder = new StringDecoder('utf8');
    this._closed = false;

    this._onData = (chunk) => {
      const text = Buffer.isBuffer(chunk) ? this._decoder.write(chunk) : String(chunk);
      this._buffer += text;
      let idx;
      while ((idx = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, idx).replace(/\r$/, '');
        this._buffer = this._buffer.slice(idx + 1);
        if (line.trim()) {
          this.feedLine(line);
        }
      }
    };

    this._onEnd = () => {
      const tail = (this._buffer + this._decoder.end()).trim();
      this._buffer = '';
      if (tail) {
        this.feedLine(tail);
      }
      this.close(new Error('JSON-RPC stream closed'));
    };

    this._onError = (err) => {
      this.emit('transport_error', err);
    };

    if (this.input) {
      this.input.on('data', this._onData);
      this.input.on('end', this._onEnd);
      this.input.on('error', this._onError);
    }
    if (this.output) {
      this.output.on('error', this._onError);
    }
  }

  /**
   * Parse and dispatch a single NDJSON line. Exposed publicly for deterministic unit testing.
   */
  feedLine(line) {
    const trimmed = typeof line === 'string' ? line.trim() : '';
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.emit('non_json', trimmed);
      return;
    }

    if (!msg || typeof msg !== 'object') return;

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    // 1. Server-initiated JSON-RPC request (has both method and id)
    if (hasMethod && hasId) {
      this.emit('request', { id: msg.id, method: msg.method, params: msg.params, raw: msg });
      return;
    }

    // 2. Server-initiated notification (has method, no id)
    if (hasMethod) {
      this.emit('notification', { method: msg.method, params: msg.params, raw: msg });
      return;
    }

    // 3. Response to one of our outgoing requests
    if (hasId && this._pending.has(msg.id)) {
      const entry = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);

      if (msg.error) {
        const err = new Error(msg.error.message || `JSON-RPC error (${entry.method})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        err.rpcMethod = entry.method;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    this.emit('unhandled', msg);
  }

  _writeFrame(obj) {
    if (this._closed || !this.output || this.output.writableEnded || this.output.destroyed) {
      throw new Error('JSON-RPC transport is closed');
    }
    const frame = this.includeJsonRpcField ? { jsonrpc: '2.0', ...obj } : obj;
    this.output.write(`${JSON.stringify(frame)}\n`);
  }

  request(method, params, { timeoutMs = 60000 } = {}) {
    const id = this._nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };

    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this._pending.has(id)) {
            this._pending.delete(id);
            const err = new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.rpcMethod = method;
            reject(err);
          }
        }, timeoutMs);
      }

      this._pending.set(id, { method, resolve, reject, timer });

      try {
        this._writeFrame(payload);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    const payload = params === undefined ? { method } : { method, params };
    this._writeFrame(payload);
  }

  respondResult(id, result) {
    this._writeFrame({ id, result });
  }

  respondError(id, code, message, data) {
    const error = data === undefined ? { code, message } : { code, message, data };
    this._writeFrame({ id, error });
  }

  close(reason = new Error('JSON-RPC client disposed')) {
    if (this._closed) return;
    this._closed = true;

    if (this.input) {
      this.input.off('data', this._onData);
      this.input.off('end', this._onEnd);
      this.input.off('error', this._onError);
    }
    if (this.output) {
      this.output.off('error', this._onError);
    }

    for (const [, entry] of this._pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this._pending.clear();
  }
}

/**
 * Terminate a child process cleanly, waiting for exit and force-killing on Windows if needed.
 */
export async function terminateChildProcess(child, timeoutMs = 3000) {
  if (!child) return;

  const cleanupHandles = () => {
    try { child.stdin?.destroy(); } catch {}
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
    try { child.unref?.(); } catch {}
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    cleanupHandles();
    return;
  }

  try {
    child.stdin?.end();
  } catch {
    // Ignore stdin close error.
  }

  const isRealChildProcess = typeof child.unref === 'function' && Number.isInteger(child.pid) && child.pid > 0;

  // On Windows, child CLIs (e.g. `agy acp`, `codex app-server`) may spawn worker or
  // MCP child processes that inherit stdio pipes. Use `taskkill /t /f` to terminate
  // the entire process tree cleanly so no orphaned workers or open pipes remain.
  if (process.platform === 'win32' && isRealChildProcess) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandles();
        resolve();
      };

      const timer = setTimeout(done, timeoutMs);
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('close', done);
        killer.once('error', () => {
          try { child.kill(); } catch {}
          done();
        });
      } catch {
        try { child.kill(); } catch {}
        done();
      }
    });
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupHandles();
      resolve();
    };

    child.once('exit', done);
    child.once('close', done);

    try {
      child.kill();
    } catch {
      done();
      return;
    }

    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        done();
        return;
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      done();
    }, timeoutMs);
  });
}

/**
 * Base class defining the shared Kilonova agent adapter contract.
 *
 * Emitted events:
 * - 'session_info':     { agent: 'agy'|'codex', sessionId }
 * - 'text_delta':       { turnId, delta }
 * - 'thought_delta':    { turnId, delta }
 * - 'tool_event':       { turnId, toolId, name, status: 'running'|'done'|'error', summary, detail }
 * - 'approval_request': { approvalId, turnId, agent, kind: 'command'|'file'|'other', title, command, paths, detail }
 * - 'turn_complete':    { turnId, text, aborted, sessionId }
 * - 'error':            { turnId, message, fatal }
 */
export class BaseAgentAdapter extends EventEmitter {
  constructor({
    agent,
    cwd,
    binaryPath = null,
    sessionId = null,
    roleMode = ROLE_MODES.IMPLEMENTER,
    permissionMode = PERMISSION_MODES.SANDBOX_APPROVE,
    model = null,
    reasoningEffort = null,
    spawnFn = null,
    env = null,
  } = {}) {
    super();
    this.agent = agent;
    this.cwd = cwd || process.cwd();
    this.binaryPath = binaryPath || null;
    this.sessionId = sessionId || null;
    this.roleMode = normalizeRoleMode(roleMode);
    this.permissionMode = normalizePermissionMode(permissionMode);
    this.model = model || null;
    this.reasoningEffort = reasoningEffort || null;
    this.spawnFn = spawnFn || null;
    this.env = env || null;

    this.ready = false;
    this.busy = false;
    this._disposed = false;
  }

  async start() {
    throw new Error(`${this.constructor.name}.start() must be implemented`);
  }

  async sendTurn(_params) {
    throw new Error(`${this.constructor.name}.sendTurn() must be implemented`);
  }

  async interrupt() {
    throw new Error(`${this.constructor.name}.interrupt() must be implemented`);
  }

  async respondApproval(_approvalId, _decision) {
    throw new Error(`${this.constructor.name}.respondApproval() must be implemented`);
  }

  async updateConfig({ roleMode, permissionMode, model, reasoningEffort } = {}) {
    if (roleMode !== undefined) {
      this.roleMode = normalizeRoleMode(roleMode, this.roleMode);
    }
    if (permissionMode !== undefined) {
      this.permissionMode = normalizePermissionMode(permissionMode, this.permissionMode);
    }
    if (model !== undefined) {
      this.model =
        typeof model === 'string' && model.trim() && model.trim().toLowerCase() !== 'default'
          ? model.trim()
          : null;
    }
    if (reasoningEffort !== undefined) {
      this.reasoningEffort =
        typeof reasoningEffort === 'string' && reasoningEffort.trim() && reasoningEffort.trim().toLowerCase() !== 'default'
          ? reasoningEffort.trim().toLowerCase()
          : null;
    }
  }

  async dispose() {
    this._disposed = true;
    this.ready = false;
    this.busy = false;
  }

  getStatus() {
    return {
      agent: this.agent,
      ready: this.ready,
      busy: this.busy,
      sessionId: this.sessionId,
      roleMode: this.roleMode,
      permissionMode: this.permissionMode,
      model: this.model,
      reasoningEffort: this.reasoningEffort,
      binaryPath: this.binaryPath,
    };
  }

  _emitSessionInfo(sessionId) {
    if (sessionId) {
      this.sessionId = sessionId;
    }
    this.emit('session_info', {
      agent: this.agent,
      sessionId: this.sessionId,
    });
  }

  _emitTextDelta(turnId, delta) {
    if (typeof delta !== 'string' || !delta) return;
    this.emit('text_delta', { turnId, delta });
  }

  _emitThoughtDelta(turnId, delta) {
    if (typeof delta !== 'string' || !delta) return;
    this.emit('thought_delta', { turnId, delta });
  }

  _emitToolEvent(turnId, { toolId, name, status = 'running', summary = '', detail = null }) {
    this.emit('tool_event', {
      turnId,
      toolId: toolId || `${this.agent}_tool_${Date.now()}`,
      name: name || 'tool',
      status: status === 'done' || status === 'error' ? status : 'running',
      summary: typeof summary === 'string' ? summary : String(summary ?? ''),
      detail: detail ?? null,
    });
  }

  _emitApprovalRequest({
    approvalId,
    turnId = null,
    kind = 'other',
    title = 'Permission required',
    command = null,
    paths = [],
    detail = null,
  }) {
    const normalizedKind = kind === 'command' || kind === 'file' ? kind : 'other';
    this.emit('approval_request', {
      approvalId,
      turnId,
      agent: this.agent,
      kind: normalizedKind,
      title,
      command: command || null,
      paths: Array.isArray(paths) ? paths.filter(Boolean) : [],
      detail: detail ?? null,
    });
  }

  _emitTurnComplete({ turnId, text, aborted = false, sessionId = this.sessionId }) {
    this.emit('turn_complete', {
      turnId,
      text: typeof text === 'string' ? text : '',
      aborted: Boolean(aborted),
      sessionId: sessionId || this.sessionId || null,
    });
  }

  _emitError({ turnId = null, message, fatal = false }) {
    this.emit('error', {
      turnId,
      message: message || 'Unknown adapter error',
      fatal: Boolean(fatal),
    });
  }
}
