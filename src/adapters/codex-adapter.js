import {
  AGENT_IDS,
  APPROVAL_DECISIONS,
  BaseAgentAdapter,
  JsonRpcLineClient,
  PERMISSION_MODES,
  ROLE_MODES,
  composeTurnPrompt,
  terminateChildProcess,
} from './base.js';
import { resolveBinaryPath, spawnCliProcess } from '../cli-detect.js';
import { PACKAGE_VERSION } from '../version.js';
import { setTimeout as delay } from 'node:timers/promises';

function resumeFailure(err) {
  const message = err.message || '';
  if (['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'EIO', 'EINTR'].includes(err.code)
    || /(?:\bbusy\b|lock(?:ed|ing)?\b|timed? ?out|temporar(?:y|ily)|sharing violation|os error (?:32|33)\b|\bI\/O error\b)/i.test(message)) return 'retry';
  if (/access denied|permission denied|unauthorized|forbidden|invalid (?:request|params)|authentication/i.test(message)) return 'fail';
  if (/^no rollout found for thread id\b|^invalid session id\b|^invalid thread(?: id)?(?:$|:)|^(?:missing|corrupt(?:ed)?) (?:thread|rollout)\b|^(?:thread|rollout)(?: (?:id )?[\w-]+)?(?: is| was)? (?:not found|missing|corrupt(?:ed)?|does not exist)\b|^not found$/i.test(message.trim())) return 'replace';
  return 'fail';
}

const CLIENT_INFO = {
  name: 'kilonova',
  title: 'Kilonova',
  version: PACKAGE_VERSION,
};

function mapCodexToolItem(item, completed = false) {
  if (!item || typeof item !== 'object') return null;

  if (item.type === 'commandExecution') {
    let status = completed ? 'done' : 'running';
    if (item.status === 'failed' || item.status === 'declined' || (completed && typeof item.exitCode === 'number' && item.exitCode !== 0)) {
      status = 'error';
    } else if (item.status === 'inProgress' || (!completed && !item.status)) {
      status = 'running';
    }
    return {
      toolId: item.id,
      name: 'shell',
      status,
      summary: item.command || 'shell command',
      detail: {
        command: item.command || null,
        cwd: item.cwd || null,
        exitCode: item.exitCode ?? null,
        durationMs: item.durationMs ?? null,
        output: item.aggregatedOutput ? String(item.aggregatedOutput).slice(0, 4000) : null,
      },
    };
  }

  if (item.type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes.map((c) => c?.path).filter(Boolean);
    const status = item.status === 'failed' || item.status === 'declined'
      ? 'error'
      : (completed || item.status === 'completed' ? 'done' : 'running');
    return {
      toolId: item.id,
      name: 'file_change',
      status,
      summary: paths.length > 0 ? paths.join(', ') : 'file changes',
      detail: {
        status: item.status || null,
        paths,
        changes: changes.slice(0, 20),
      },
    };
  }

  if (item.type === 'mcpToolCall') {
    const status = item.status === 'failed' || item.error
      ? 'error'
      : (completed || item.status === 'completed' ? 'done' : 'running');
    return {
      toolId: item.id,
      name: item.server ? `${item.server}.${item.tool}` : (item.tool || 'mcp_tool'),
      status,
      summary: item.tool || 'MCP tool call',
      detail: {
        server: item.server || null,
        tool: item.tool || null,
        arguments: item.arguments ?? null,
        error: item.error ?? null,
        durationMs: item.durationMs ?? null,
      },
    };
  }

  if (item.type === 'dynamicToolCall') {
    const status = item.status === 'failed' || item.success === false
      ? 'error'
      : (completed || item.status === 'completed' ? 'done' : 'running');
    return {
      toolId: item.id,
      name: item.tool || 'tool',
      status,
      summary: item.tool || 'tool call',
      detail: {
        arguments: item.arguments ?? null,
        success: item.success ?? null,
        durationMs: item.durationMs ?? null,
      },
    };
  }

  if (item.type === 'webSearch') {
    return {
      toolId: item.id,
      name: 'web_search',
      status: completed ? 'done' : 'running',
      summary: item.query || 'web search',
      detail: item.action ?? null,
    };
  }

  return null;
}

export class CodexAdapter extends BaseAgentAdapter {
  constructor(options = {}) {
    super({
      ...options,
      agent: AGENT_IDS.CODEX,
      roleMode: options.roleMode ?? ROLE_MODES.IMPLEMENTER,
      permissionMode: options.permissionMode ?? PERMISSION_MODES.SANDBOX_APPROVE,
    });

    this.extraArgs = options.extraArgs || [];
    this.ephemeral = options.ephemeral === true;
    this.process = null;
    this.rpc = null;
    this.serverInfo = null;
    this.roomName = typeof options.roomName === 'string' && options.roomName.trim()
      ? options.roomName.trim()
      : null;
    this._activeTurn = null;
    this._pendingApprovals = new Map();
    this._stderrBuffer = '';
  }

  _getApprovalPolicy() {
    return this.permissionMode === PERMISSION_MODES.FULL_AUTO ? 'never' : 'on-request';
  }

  _getThreadSandboxMode() {
    if (this.roleMode === ROLE_MODES.PLANNER) {
      return 'read-only';
    }
    return this.permissionMode === PERMISSION_MODES.FULL_AUTO
      ? 'danger-full-access'
      : 'workspace-write';
  }

  _getTurnSandboxPolicy() {
    if (this.roleMode === ROLE_MODES.PLANNER) {
      return { type: 'readOnly', networkAccess: false };
    }
    if (this.permissionMode === PERMISSION_MODES.FULL_AUTO) {
      return { type: 'dangerFullAccess' };
    }
    return {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }

  async start() {
    if (this.ready && this.process && this.rpc) {
      return { sessionId: this.sessionId };
    }

    this._disposed = false;
    this.extraArgs = this.extraArgs || [];
    this.binaryPath = await resolveBinaryPath('codex', this.binaryPath, { env: this.env || process.env });

    const proc = spawnCliProcess(this.binaryPath, ['app-server', '--stdio', ...this.extraArgs], {
      cwd: this.cwd,
      env: { ...(this.env || process.env), KILONOVA_INTERNAL_CHILD: '1' },
      spawnFn: this.spawnFn,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.process = proc;
    this._stderrBuffer = '';

    proc.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this._stderrBuffer = (this._stderrBuffer + text).slice(-4000);
    });

    const rpc = new JsonRpcLineClient({
      input: proc.stdout,
      output: proc.stdin,
      includeJsonRpcField: true,
    });
    this.rpc = rpc;

    rpc.on('notification', ({ method, params }) => this._handleNotification(method, params));
    rpc.on('request', ({ id, method, params }) => this._handleServerRequest(id, method, params));
    rpc.on('transport_error', (err) => {
      if (!this._disposed) {
        this._emitError({
          turnId: this._activeTurn?.turnId || null,
          message: `Codex transport error: ${err.message}`,
          fatal: false,
        });
      }
    });

    proc.on('error', (err) => {
      if (this._disposed) return;
      this._failActiveTurn(new Error(`Codex process error: ${err.message}`), true);
    });

    proc.on('exit', (code, signal) => {
      const wasReady = this.ready;
      this.ready = false;
      this.busy = false;
      this.process = null;
      this._clearPendingApprovals();
      rpc.close(new Error(`Codex app-server exited (code=${code}, signal=${signal})`));

      if (!this._disposed && (this._activeTurn || wasReady)) {
        const tail = this._stderrBuffer.trim().split(/\r?\n/).slice(-3).join(' | ');
        const msg = `Codex app-server exited unexpectedly (code=${code}, signal=${signal})${tail ? `: ${tail}` : ''}`;
        this._failActiveTurn(new Error(msg), true);
      }
    });

    try {
      this.serverInfo = await rpc.request(
        'initialize',
        {
          clientInfo: CLIENT_INFO,
          capabilities: {
            experimentalApi: false,
            requestAttestation: false,
          },
        },
        { timeoutMs: 20000 },
      );

      rpc.notify('initialized');

      const threadParams = this._threadParams();

      const threadRes = this.sessionId
        ? await this._resumeThread(rpc, threadParams)
        : await rpc.request('thread/start', threadParams, { timeoutMs: 30000 });

      return await this._activateSession(threadRes);
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  async _resumeThread(rpc, params) {
    const threadId = this.sessionId;
    const backoff = [250, 600];
    for (let attempt = 0; ; attempt++) {
      try {
        return await rpc.request('thread/resume', { threadId, ...params, excludeTurns: true }, { timeoutMs: 30000 });
      } catch (err) {
        const action = resumeFailure(err);
        if (this._disposed || action === 'fail') throw err;
        if (action === 'replace') {
          if (this.listenerCount('error')) this._emitError({ message: err.message, fatal: false });
          const result = await rpc.request('thread/start', params, { timeoutMs: 30000 });
          if (!result?.thread?.id && !result?.thread?.sessionId) throw new Error('Missing replacement thread ID');
          this.replacedThreadId = threadId;
          return result;
        }
        if (attempt >= backoff.length) throw err;
        await delay(backoff[attempt]);
        if (this._disposed) throw err;
      }
    }
  }

  _threadParams() {
    return {
      ...(this.ephemeral ? { ephemeral: true } : {}),
      cwd: this.cwd,
      approvalPolicy: this._getApprovalPolicy(),
      sandbox: this._getThreadSandboxMode(),
      ...(this.model ? { model: this.model } : {}),
    };
  }

  async resetSession() {
    if (this.busy || this._activeTurn) throw new Error('Cannot reset an active turn');
    if (!this.ready || !this.rpc) {
      this.sessionId = null;
      return this.start();
    }
    const threadRes = await this.rpc.request('thread/start', this._threadParams(), { timeoutMs: 30000 });
    if (!(threadRes?.thread?.id || threadRes?.thread?.sessionId)) throw new Error('Missing new session ID');
    return this._activateSession(threadRes);
  }

  async _activateSession(threadRes) {
    const resolvedSessionId = threadRes?.thread?.id || threadRes?.thread?.sessionId || this.sessionId;
    this.sessionId = resolvedSessionId || null;

    if (this.sessionId && this.roomName) {
      try {
        await this.rpc.request(
          'thread/name/set',
          { threadId: this.sessionId, name: this.roomName },
          { timeoutMs: 5000 },
        );
      } catch {
        // Best-effort naming; ignore if unsupported by the local Codex version.
      }
    }

    this.ready = true;
    if (this.sessionId) {
      this._emitSessionInfo(this.sessionId);
    }
    return { sessionId: this.sessionId };
  }

  async sendTurn({ turnId, text, systemContext, attachments = [] } = {}) {
    if (!this.ready || !this.rpc) {
      await this.start();
    }
    if (this.busy || this._activeTurn) {
      throw new Error('CodexAdapter already has an active turn in progress');
    }

    const effectiveTurnId = turnId || `codex_turn_${Date.now()}`;
    const fullText = composeTurnPrompt(text, systemContext);
    this.busy = true;

    return new Promise((resolve, reject) => {
      const turnState = {
        turnId: effectiveTurnId,
        codexTurnId: null,
        text: '',
        lastAgentMessageItemId: null,
        fallbackParts: [],
        aborted: false,
        settled: false,
        resolve: (result) => {
          if (turnState.settled) return;
          turnState.settled = true;
          this.busy = false;
          if (this._activeTurn === turnState) {
            this._activeTurn = null;
          }
          resolve(result);
        },
        reject: (err) => {
          if (turnState.settled) return;
          turnState.settled = true;
          this.busy = false;
          if (this._activeTurn === turnState) {
            this._activeTurn = null;
          }
          reject(err);
        },
      };
      this._activeTurn = turnState;

      const params = {
        threadId: this.sessionId,
        input: [{ type: 'text', text: fullText, text_elements: [] }, ...attachments.flatMap((att) =>
          att.path ? [{ type: 'localImage', path: att.path }]
            : att.dataUrl || att.data ? [{ type: 'image', url: att.dataUrl || `data:${att.mimeType};base64,${att.data}` }] : [])],
        cwd: this.cwd,
        approvalPolicy: this._getApprovalPolicy(),
        sandboxPolicy: this._getTurnSandboxPolicy(),
        ...(this.model ? { model: this.model } : {}),
        ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
      };

      this.rpc
        .request('turn/start', params, { timeoutMs: 30000 })
        .then((res) => {
          if (!turnState.settled && res?.turn?.id) {
            turnState.codexTurnId = res.turn.id;
          }
        })
        .catch((err) => {
          this._emitError({
            turnId: effectiveTurnId,
            message: err.message || 'Codex turn/start failed',
            fatal: false,
          });
          turnState.reject(err);
        });
    });
  }

  async interrupt() {
    const active = this._activeTurn;
    if (active) {
      active.aborted = true;
    }

    // Decline/cancel pending approvals so the turn isn't blocked on user confirmation.
    for (const approvalId of Array.from(this._pendingApprovals.keys())) {
      await this.respondApproval(approvalId, APPROVAL_DECISIONS.DENY, { cancel: true }).catch(() => {});
    }

    if (this.rpc && this.sessionId && active?.codexTurnId) {
      try {
        await this.rpc.request(
          'turn/interrupt',
          { threadId: this.sessionId, turnId: active.codexTurnId },
          { timeoutMs: 10000 },
        );
      } catch {
        // Turn may already have completed before interrupt arrived.
      }
    }
  }

  async respondApproval(approvalId, decision, { cancel = false } = {}) {
    const pending = this._pendingApprovals.get(approvalId);
    if (!pending) return false;
    this._pendingApprovals.delete(approvalId);

    if (!this.rpc) return false;

    const allow = decision === APPROVAL_DECISIONS.ALLOW;
    const response = this._buildApprovalResponse(pending.method, pending.params, allow, cancel);
    try {
      this.rpc.respondResult(pending.rpcId, response);
      return true;
    } catch {
      return false;
    }
  }

  async updateConfig({ roleMode, permissionMode, model, reasoningEffort, roomName } = {}) {
    const prevRoomName = this.roomName;
    if (typeof roomName === 'string' && roomName.trim()) {
      this.roomName = roomName.trim();
    }
    // Codex app-server supports per-turn approvalPolicy, sandboxPolicy, and model overrides
    // directly in turn/start, so no process restart is required!
    await super.updateConfig({ roleMode, permissionMode, model, reasoningEffort });

    if (this.ready && this.rpc && this.sessionId && this.roomName && this.roomName !== prevRoomName) {
      try {
        await this.rpc.request(
          'thread/name/set',
          { threadId: this.sessionId, name: this.roomName },
          { timeoutMs: 5000 },
        );
      } catch {
        // Best-effort naming; ignore if unsupported by the local Codex version.
      }
    }
  }

  async dispose() {
    this._disposed = true;
    this._clearPendingApprovals();

    if (this._activeTurn && !this._activeTurn.settled) {
      const active = this._activeTurn;
      const result = {
        text: active.text || active.fallbackParts.join('\n'),
        sessionId: this.sessionId,
        aborted: true,
      };
      this._emitTurnComplete({ turnId: active.turnId, ...result });
      active.resolve(result);
    }

    const rpc = this.rpc;
    const proc = this.process;
    this.rpc = null;
    this.process = null;
    this.ready = false;
    this.busy = false;

    if (rpc) {
      rpc.close(new Error('CodexAdapter disposed'));
    }
    if (proc) {
      await terminateChildProcess(proc);
    }
  }

  _clearPendingApprovals() {
    this._pendingApprovals.clear();
  }

  _failActiveTurn(err, fatal = false) {
    const active = this._activeTurn;
    this._emitError({
      turnId: active?.turnId || null,
      message: err.message || 'Codex adapter error',
      fatal,
    });
    if (active && !active.settled) {
      if (active.aborted) {
        const result = {
          text: active.text || active.fallbackParts.join('\n'),
          sessionId: this.sessionId,
          aborted: true,
        };
        this._emitTurnComplete({ turnId: active.turnId, ...result });
        active.resolve(result);
      } else {
        active.reject(err);
      }
    }
  }

  _buildApprovalResponse(method, params, allow, cancel = false) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      return { decision: allow ? 'accept' : (cancel ? 'cancel' : 'decline') };
    }
    if (method === 'item/permissions/requestApproval') {
      return {
        permissions: allow ? (params?.permissions || {}) : {},
        scope: 'turn',
      };
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      if (allow) return { decision: 'approved' };
      return { decision: cancel ? 'abort' : { denied: { rejection: 'Denied by user in Kilonova' } } };
    }
    return { decision: allow ? 'accept' : 'decline' };
  }

  _handleNotification(method, params = {}) {
    if (method === 'thread/started' && params?.thread?.id) {
      if (!this.sessionId) {
        this._emitSessionInfo(params.thread.id);
      }
      return;
    }

    if (method === 'serverRequest/resolved') {
      const resolvedId = params?.requestId;
      for (const [approvalId, entry] of this._pendingApprovals) {
        if (entry.rpcId === resolvedId) {
          this._pendingApprovals.delete(approvalId);
        }
      }
      return;
    }

    const active = this._activeTurn;
    if (!active) return;

    if (params?.threadId && this.sessionId && params.threadId !== this.sessionId) {
      return;
    }

    if (method === 'turn/started') {
      if (!active.codexTurnId && params?.turn?.id) {
        active.codexTurnId = params.turn.id;
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params?.delta === 'string' ? params.delta : '';
      if (delta) {
        const itemId = params?.itemId || null;
        if (
          itemId &&
          active.lastAgentMessageItemId &&
          itemId !== active.lastAgentMessageItemId &&
          active.text.length > 0 &&
          !active.text.endsWith('\n') &&
          !delta.startsWith('\n')
        ) {
          active.text += '\n\n';
          this._emitTextDelta(active.turnId, '\n\n');
        }
        if (itemId) {
          active.lastAgentMessageItemId = itemId;
        }
        active.text += delta;
        this._emitTextDelta(active.turnId, delta);
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params?.delta === 'string' ? params.delta : '';
      if (delta) {
        this._emitThoughtDelta(active.turnId, delta);
      }
      return;
    }

    if (method === 'item/started') {
      const toolEvent = mapCodexToolItem(params?.item, false);
      if (toolEvent) {
        this._emitToolEvent(active.turnId, toolEvent);
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params?.item;
      if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) {
        active.fallbackParts.push(item.text);
      } else {
        const toolEvent = mapCodexToolItem(item, true);
        if (toolEvent) {
          this._emitToolEvent(active.turnId, toolEvent);
        }
      }
      return;
    }

    if (method === 'error') {
      const msg = params?.error?.message || 'Codex turn error';
      this._emitError({
        turnId: active.turnId,
        message: msg,
        fatal: !params?.willRetry,
      });
      return;
    }

    if (method === 'turn/completed') {
      const turn = params?.turn || {};
      if (active.codexTurnId && turn.id && turn.id !== active.codexTurnId) {
        return;
      }

      const aborted = active.aborted || turn.status === 'interrupted';
      if (turn.status === 'failed' && turn.error?.message) {
        this._emitError({
          turnId: active.turnId,
          message: turn.error.message,
          fatal: false,
        });
      }

      let finalText = active.text;
      if (!finalText && active.fallbackParts.length > 0) {
        finalText = active.fallbackParts.join('\n\n');
      }
      if (!finalText && Array.isArray(turn.items)) {
        const itemTexts = turn.items
          .filter((i) => i?.type === 'agentMessage' && typeof i.text === 'string' && i.text)
          .map((i) => i.text);
        if (itemTexts.length > 0) {
          finalText = itemTexts.join('\n\n');
        }
      }

      const result = {
        text: finalText,
        error: turn.status === 'failed' ? turn.error?.message || 'Codex turn failed' : null,
        sessionId: this.sessionId,
        aborted,
      };
      this._emitTurnComplete({ turnId: active.turnId, ...result });
      active.resolve(result);
    }
  }

  _handleServerRequest(id, method, params = {}) {
    const isApprovalMethod =
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval';

    if (!isApprovalMethod) {
      try {
        this.rpc?.respondError(id, -32601, `Unsupported client request method: ${method}`);
      } catch {
        // Ignore write errors on closed transport.
      }
      return;
    }

    // In full-auto mode, auto-approve immediately without pausing for human input.
    if (this.permissionMode === PERMISSION_MODES.FULL_AUTO) {
      const response = this._buildApprovalResponse(method, params, true, false);
      try {
        this.rpc?.respondResult(id, response);
      } catch {
        // Ignore.
      }
      return;
    }

    const approvalId = params?.approvalId || `codex_appr_${id}`;
    const turnId = this._activeTurn?.turnId || null;

    let kind = 'other';
    let title = 'Codex requests permission';
    let command = null;
    let paths = [];

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      kind = 'command';
      command = Array.isArray(params?.command)
        ? params.command.join(' ')
        : (params?.command || null);
      title = params?.reason || (command ? `Run command: ${command}` : 'Run shell command');
      if (params?.cwd) paths = [params.cwd];
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      kind = 'file';
      title = params?.reason || 'Apply file changes';
      if (params?.grantRoot) paths.push(params.grantRoot);
      if (params?.fileChanges && typeof params.fileChanges === 'object') {
        paths.push(...Object.keys(params.fileChanges));
      }
    } else if (method === 'item/permissions/requestApproval') {
      kind = 'other';
      title = params?.reason || 'Additional permissions requested';
      if (params?.cwd) paths = [params.cwd];
    }

    this._pendingApprovals.set(approvalId, {
      rpcId: id,
      method,
      params,
      turnId,
    });

    this._emitApprovalRequest({
      approvalId,
      turnId,
      kind,
      title,
      command,
      paths,
      detail: {
        method,
        reason: params?.reason || null,
        itemId: params?.itemId || null,
        commandActions: params?.commandActions || null,
        permissions: params?.permissions || null,
      },
    });
  }
}
