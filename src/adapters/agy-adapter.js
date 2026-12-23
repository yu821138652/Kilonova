import fs from 'node:fs/promises';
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
import { resolveBinaryPath, spawnCliProcess, syncAgyConversationTitle } from '../cli-detect.js';
import { PACKAGE_VERSION } from '../version.js';

const ACP_PROTOCOL_VERSION = 1;
const CLIENT_INFO = {
  name: 'kilonova',
  version: PACKAGE_VERSION,
};

function isAuthError(err) {
  if (!err) return false;
  if (err.code === -32000) return true;
  return /auth(entication)?\s*required|sign\s*in|unauthenticated/i.test(String(err.message || ''));
}

function mapAcpToolStatus(rawStatus) {
  const s = String(rawStatus || '').toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'succeeded' || s === 'success') return 'done';
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'rejected') return 'error';
  return 'running';
}

function inferAcpApprovalKind(toolCall = {}) {
  const kind = String(toolCall?.kind || '').toLowerCase();
  const title = String(toolCall?.title || toolCall?.name || '').toLowerCase();
  if (
    kind.includes('exec') ||
    kind.includes('shell') ||
    kind.includes('command') ||
    kind.includes('terminal') ||
    toolCall?.rawInput?.command ||
    toolCall?.rawInput?.CommandLine ||
    title.includes('command') ||
    title.includes('shell') ||
    title.includes('terminal')
  ) {
    return 'command';
  }
  if (
    kind.includes('edit') ||
    kind.includes('write') ||
    kind.includes('delete') ||
    kind.includes('file') ||
    (Array.isArray(toolCall?.locations) && toolCall.locations.length > 0) ||
    title.includes('edit') ||
    title.includes('write') ||
    title.includes('file')
  ) {
    return 'file';
  }
  return 'other';
}

function extractAcpPaths(toolCall = {}) {
  const paths = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc === 'string') paths.push(loc);
      else if (loc?.path) paths.push(loc.path);
    }
  }
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === 'object') {
    for (const key of ['path', 'file', 'filePath', 'targetFile', 'TargetFile', 'Path']) {
      if (typeof raw[key] === 'string' && raw[key]) {
        paths.push(raw[key]);
      }
    }
  }
  return Array.from(new Set(paths));
}

function extractAcpCommand(toolCall = {}) {
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === 'object') {
    for (const key of ['command', 'cmd', 'CommandLine', 'commandLine']) {
      if (typeof raw[key] === 'string' && raw[key]) {
        return raw[key];
      }
    }
  }
  return null;
}

function extractChunkText(update) {
  if (!update || typeof update !== 'object') return '';
  if (typeof update.content?.text === 'string') return update.content.text;
  if (Array.isArray(update.content)) {
    return update.content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  if (typeof update.delta === 'string') return update.delta;
  if (typeof update.text === 'string') return update.text;
  return '';
}

function pickPermissionOptionId(options, allow) {
  const list = Array.isArray(options) ? options : [];
  if (list.length === 0) return null;

  if (allow) {
    const preferred =
      list.find((o) => o?.kind === 'allow_once') ||
      list.find((o) => o?.kind === 'allow_always') ||
      list.find((o) => /allow|approve|accept/i.test(`${o?.kind || ''} ${o?.optionId || ''} ${o?.name || ''}`)) ||
      list[0];
    return preferred?.optionId || preferred?.id || null;
  }

  const rejected =
    list.find((o) => o?.kind === 'reject_once') ||
    list.find((o) => o?.kind === 'reject_always') ||
    list.find((o) => /reject|deny|decline/i.test(`${o?.kind || ''} ${o?.optionId || ''} ${o?.name || ''}`));
  return rejected?.optionId || rejected?.id || null;
}

export class AgyAdapter extends BaseAgentAdapter {
  constructor(options = {}) {
    super({
      ...options,
      agent: AGENT_IDS.AGY,
      roleMode: options.roleMode ?? ROLE_MODES.PLANNER,
      permissionMode: options.permissionMode ?? PERMISSION_MODES.SANDBOX_APPROVE,
    });

    this.extraArgs = options.extraArgs || [];
    this.apiProvider = options.apiProvider === true;
    this.providerModels = options.providerModels || [];
    this.process = null;
    this.rpc = null;
    this.serverInfo = null;
    this.agentCapabilities = null;
    this.authMethods = [];
    this.roomName = typeof options.roomName === 'string' && options.roomName.trim()
      ? options.roomName.trim()
      : null;
    this._availableModes = [];
    this._currentAcpModeId = null;
    this._availableModels = [];
    this._currentModelId = null;
    this._configOptions = [];
    this._effortError = null;
    this._defaultEffort = null;
    this._appliedEffort = null;
    this._activeTurn = null;
    this._pendingApprovals = new Map();
    this._stderrBuffer = '';
    this._spawnedPermissionMode = null;
  }

  _buildCliArgs() {
    // Persistent bidirectional ACP stdio server; native plugins, MCP servers,
    // skills, and rules remain enabled by default (--include-default-customizations=true).
    const args = ['acp', '--stdio', ...this.extraArgs];
    if (this.permissionMode === PERMISSION_MODES.FULL_AUTO) {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--sandbox');
    }
    return args;
  }

  async start() {
    if (this.ready && this.process && this.rpc) {
      return { sessionId: this.sessionId };
    }

    this._disposed = false;
    this.binaryPath = await resolveBinaryPath('agy', this.binaryPath, { env: this.apiProvider ? process.env : (this.env || process.env) });

    const args = this._buildCliArgs();
    this._spawnedPermissionMode = this.permissionMode;

    const proc = spawnCliProcess(this.binaryPath, args, {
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
          message: `Antigravity ACP transport error: ${err.message}`,
          fatal: false,
        });
      }
    });

    proc.on('error', (err) => {
      if (this._disposed) return;
      this._emitError({
        turnId: this._activeTurn?.turnId || null,
        message: `Antigravity process error: ${err.message}`,
        fatal: true,
      });
    });

    proc.on('exit', (code, signal) => {
      const wasReady = this.ready;
      this.ready = false;
      this.busy = false;
      this.process = null;
      this._pendingApprovals.clear();
      rpc.close(new Error(`Antigravity ACP server exited (code=${code}, signal=${signal})`));

      if (!this._disposed && (this._activeTurn || wasReady)) {
        const tail = this._stderrBuffer.trim().split(/\r?\n/).slice(-3).join(' | ');
        const msg = `Antigravity ACP server exited unexpectedly (code=${code}, signal=${signal})${tail ? `: ${tail}` : ''}`;
        this._emitError({
          turnId: this._activeTurn?.turnId || null,
          message: msg,
          fatal: true,
        });
      }
    });

    try {
      const initRes = await rpc.request(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: CLIENT_INFO,
        },
        { timeoutMs: 20000 },
      );

      this.serverInfo = initRes?.agentInfo || null;
      this.agentCapabilities = initRes?.agentCapabilities || {};
      this.authMethods = Array.isArray(initRes?.authMethods) ? initRes.authMethods : [];

      const sessionCaps =
        this.agentCapabilities.sessionCapabilities ||
        this.agentCapabilities.session_capabilities ||
        {};

      let sessRes = null;
      if (this.sessionId) {
        const resumeMethod = sessionCaps.resume ? 'session/resume' : 'session/load';
        try {
          sessRes = await rpc.request(
            resumeMethod,
            {
              sessionId: this.sessionId,
              cwd: this.cwd,
              mcpServers: [],
            },
            { timeoutMs: 30000 },
          );
        } catch (resumeErr) {
          if (isAuthError(resumeErr)) {
            const authErr = new Error(
              'Antigravity CLI authentication required — run "agy" in your terminal to sign in.',
            );
            authErr.code = resumeErr.code ?? -32000;
            this._emitError({ turnId: null, message: authErr.message, fatal: true });
            throw authErr;
          }
          this._emitError({
            turnId: null,
            message: `Antigravity session resume failed (${resumeErr.message}); creating a fresh session.`,
            fatal: false,
          });
          sessRes = await this._createNewSession(rpc);
        }
      } else {
        sessRes = await this._createNewSession(rpc);
      }

      return await this._activateSession(sessRes);
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  async resetSession() {
    if (this.busy || this._activeTurn) throw new Error('Cannot reset an active turn');
    if (!this.ready || !this.rpc) {
      this.sessionId = null;
      return this.start();
    }
    const sessRes = await this._createNewSession(this.rpc);
    if (!sessRes?.sessionId) throw new Error('Missing new session ID');
    return this._activateSession(sessRes);
  }

  async _activateSession(sessRes) {
    const resolvedSessionId = sessRes?.sessionId || this.sessionId || null;
    this.sessionId = resolvedSessionId;
    this._availableModes = Array.isArray(sessRes?.modes?.availableModes)
      ? sessRes.modes.availableModes
      : [];
    this._currentAcpModeId = sessRes?.modes?.currentModeId || null;
    this._availableModels = Array.isArray(sessRes?.models?.availableModels)
      ? sessRes.models.availableModels
      : [];
    this._currentModelId = sessRes?.models?.currentModelId || null;
    this._configOptions = Array.isArray(sessRes?.configOptions)
      ? sessRes.configOptions
      : [];
    this._defaultEffort = this._effortOption()?.currentValue ?? null;
    this._appliedEffort = null;
    this._effortError = null;

    await this._applyRoleMode();
    await this._applyModel();
    await this._applyReasoningEffort();
    await this._syncSessionTitle();

    this.ready = true;
    if (this.sessionId) {
      this._emitSessionInfo(this.sessionId);
    }
    return { sessionId: this.sessionId };
  }

  async _createNewSession(rpc) {
    try {
      return await rpc.request(
        'session/new',
        {
          cwd: this.cwd,
          mcpServers: [],
        },
        { timeoutMs: 30000 },
      );
    } catch (err) {
      if (isAuthError(err)) {
        const authErr = new Error(
          'Antigravity CLI authentication required — run "agy" in your terminal to sign in.',
        );
        authErr.code = err.code ?? -32000;
        this._emitError({ turnId: null, message: authErr.message, fatal: true });
        throw authErr;
      }
      throw err;
    }
  }

  _resolveTargetAcpModeId() {
    if (!Array.isArray(this._availableModes) || this._availableModes.length === 0) {
      return this.roleMode === ROLE_MODES.PLANNER ? 'plan' : 'accept-edits';
    }

    if (this.roleMode === ROLE_MODES.PLANNER) {
      const match =
        this._availableModes.find((m) => String(m?.id || '').toLowerCase() === 'plan') ||
        this._availableModes.find((m) => /plan|read/i.test(`${m?.id || ''} ${m?.name || ''}`));
      return match?.id || null;
    }

    const match =
      this._availableModes.find((m) => String(m?.id || '').toLowerCase() === 'accept-edits') ||
      this._availableModes.find((m) => String(m?.id || '').toLowerCase() === 'auto') ||
      this._availableModes.find((m) => String(m?.id || '').toLowerCase() === 'default') ||
      this._availableModes.find((m) => /edit|code|auto|default/i.test(`${m?.id || ''} ${m?.name || ''}`));
    return match?.id || null;
  }

  async _applyRoleMode() {
    if (!this.rpc || !this.sessionId) return;
    const targetModeId = this._resolveTargetAcpModeId();
    if (!targetModeId || targetModeId === this._currentAcpModeId) return;

    try {
      await this.rpc.request(
        'session/set_mode',
        { sessionId: this.sessionId, modeId: targetModeId },
        { timeoutMs: 10000 },
      );
      this._currentAcpModeId = targetModeId;
    } catch {
      // Some ACP servers or auth tiers do not expose custom mode switching;
      // Kilonova's room systemContext still enforces role discipline cleanly.
    }
  }

  async _syncSessionTitle() {
    if (this.apiProvider || !this.sessionId || !this.roomName) return;
    await syncAgyConversationTitle(this.sessionId, this.roomName, { env: this.env || process.env }).catch(() => {});
  }

  async _applyModel() {
    if (!this.rpc || !this.sessionId || !this.model) return;
    const targetRaw = this.model.trim();
    const modelConfigOpt = this._configOptions.find(
      (c) => String(c?.category || c?.id || '').toLowerCase() === 'model',
    );
    const configChoices = !this.apiProvider && Array.isArray(modelConfigOpt?.options) ? modelConfigOpt.options : [];
    const matchedConfigChoice = configChoices.find(
      (o) => String(o?.value || '').toLowerCase() === targetRaw.toLowerCase(),
    );

    if (modelConfigOpt?.id && matchedConfigChoice) {
      const canonicalVal = matchedConfigChoice.value;
      try {
        await this.rpc.request(
          'session/set_config_option',
          { sessionId: this.sessionId, configId: modelConfigOpt.id, value: canonicalVal },
          { timeoutMs: 10000 },
        );
        this._currentModelId = canonicalVal;
        this.model = canonicalVal;
        return;
      } catch (err) {
        const wrapped = new Error(
          `Failed to switch Antigravity to model "${canonicalVal}": ${err?.message || 'rejected by ACP server'}`,
        );
        this._emitError({ turnId: null, message: wrapped.message, fatal: false });
        throw wrapped;
      }
    }

    let targetModelId = targetRaw;
    const availableModels = this.apiProvider ? this.providerModels : this._availableModels;
    if (availableModels.length > 0) {
      const exact = availableModels.find((m) => {
        const id = String(m?.modelId || m?.id || '').trim();
        return id.toLowerCase() === targetModelId.toLowerCase();
      });
      if (!exact) {
        const validList = configChoices.length > 0
          ? configChoices.map((o) => o.value).filter(Boolean).join(', ')
          : availableModels.map((m) => m?.modelId || m?.id).filter(Boolean).join(', ');
        const err = new Error(
          `Antigravity model "${this.model}" is not available on this CLI. Available models: ${validList}`,
        );
        this._emitError({ turnId: null, message: err.message, fatal: false });
        throw err;
      }
      targetModelId = exact.modelId || exact.id;
    }

    if (this._currentModelId && this._currentModelId === targetModelId) return;

    try {
      await this.rpc.request(
        'session/set_model',
        { sessionId: this.sessionId, modelId: targetModelId },
        { timeoutMs: 10000 },
      );
      this._currentModelId = targetModelId;
      this.model = targetModelId;
    } catch (err) {
      // Never silently run on a different model when the user explicitly selected one!
      const wrapped = new Error(
        `Failed to switch Antigravity to model "${targetModelId}": ${err?.message || 'rejected by ACP server'}`,
      );
      this._emitError({ turnId: null, message: wrapped.message, fatal: false });
      throw wrapped;
    }
  }

  _effortOption() {
    return this._configOptions.find((c) => {
      const key = `${c?.category || ''} ${c?.id || ''} ${c?.name || ''}`.toLowerCase();
      return /thought_level|effort|thinking|thought/.test(key);
    });
  }

  async _applyReasoningEffort() {
    if (!this.rpc || !this.sessionId) return;
    const effortOpt = this._effortOption();
    const configId = effortOpt?.id || 'thought_level';
    const choices = (effortOpt?.options || []).flatMap(item => item.options || [item]);
    const effort = this.reasoningEffort;
    const value = effort
      ? choices.find(item => String(item.value).toLowerCase() === effort)?.value ?? effort
      : this._defaultEffort;
    this._effortError = null;
    if (!effort && !this._appliedEffort) return;
    try {
      if (value == null) throw new Error('ACP did not report the default effort');
      const result = await this.rpc.request(
        'session/set_config_option',
        { sessionId: this.sessionId, configId, value },
        { timeoutMs: 10000 },
      );
      const reported = result?.configOptions?.find(c => c.id === configId)?.currentValue;
      if (reported != null && reported !== value) throw new Error(`ACP returned "${reported}"`);
      if (Array.isArray(result?.configOptions)) this._configOptions = result.configOptions;
      this._appliedEffort = effort;
    } catch (err) {
      const key = this.apiProvider && this.env?.GEMINI_API_KEY;
      const reason = err?.message || 'unsupported';
      this._effortError = `Antigravity 未能应用思考档位 "${effort || 'default'}"：${key ? reason.split(key).join('[REDACTED]') : reason}`;
      this._emitError({
        turnId: null,
        message: this._effortError,
        fatal: false,
      });
    }
  }

  getStatus() {
    return {
      ...super.getStatus(),
      reasoningEffortAccepted: this._appliedEffort,
      reasoningEffortDefault: this._defaultEffort,
      reasoningEffortError: this._effortError,
      reasoningEffortOptions: (this._effortOption()?.options || []).flatMap(item => item.options || [item])
        .map(item => item.value).filter(value => typeof value === 'string').map(value => value.toLowerCase()),
    };
  }

  async sendTurn({ turnId, text, systemContext, attachments = [] } = {}) {
    if (!this.ready || !this.rpc) {
      await this.start();
    }
    if (this.busy || this._activeTurn) {
      throw new Error('AgyAdapter already has an active turn in progress');
    }
    if (this.apiProvider && this._effortError) throw new Error(this._effortError);

    const effectiveTurnId = turnId || `agy_turn_${Date.now()}`;
    const fullText = composeTurnPrompt(text, systemContext);
    this.busy = true;

    const turnState = {
      turnId: effectiveTurnId,
      text: '',
      aborted: false,
      toolCalls: new Map(),
    };
    this._activeTurn = turnState;

    try {
      const prompt = [{ type: 'text', text: fullText }];
      if (this.agentCapabilities?.promptCapabilities?.image !== false) {
        for (const att of attachments) {
          try {
            const match = att.dataUrl?.match(/^data:([^;]+);base64,(.+)$/);
            const data = att.data || match?.[2] || (await fs.readFile(att.path)).toString('base64');
            prompt.push({ type: 'image', data, mimeType: att.mimeType || match?.[1] });
          } catch (err) {
            this._emitError({ turnId: effectiveTurnId, message: `Unable to read image ${att.name || ''}: ${err.message}`, fatal: false });
          }
        }
      }
      const res = await this.rpc.request(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt,
        },
        { timeoutMs: 0 },
      );

      const aborted = Boolean(turnState.aborted || res?.stopReason === 'cancelled');
      const result = {
        text: turnState.text,
        sessionId: this.sessionId,
        aborted,
      };
      this._emitTurnComplete({ turnId: effectiveTurnId, ...result });
      return result;
    } catch (err) {
      if (turnState.aborted || this._disposed) {
        const result = {
          text: turnState.text,
          sessionId: this.sessionId,
          aborted: true,
        };
        this._emitTurnComplete({ turnId: effectiveTurnId, ...result });
        return result;
      }

      this._emitError({
        turnId: effectiveTurnId,
        message: err.message || 'Antigravity prompt turn failed',
        fatal: false,
      });
      throw err;
    } finally {
      this.busy = false;
      if (this._activeTurn === turnState) {
        this._activeTurn = null;
      }
    }
  }

  async interrupt() {
    const active = this._activeTurn;
    if (active) {
      active.aborted = true;
    }

    // Cancel pending permission requests so ACP does not stay blocked.
    for (const approvalId of Array.from(this._pendingApprovals.keys())) {
      await this.respondApproval(approvalId, APPROVAL_DECISIONS.DENY, { cancel: true }).catch(() => {});
    }

    if (this.rpc && this.sessionId) {
      try {
        this.rpc.notify('session/cancel', { sessionId: this.sessionId });
      } catch {
        // Ignore if transport already closed.
      }
    }
  }

  async respondApproval(approvalId, decision, { cancel = false } = {}) {
    const pending = this._pendingApprovals.get(approvalId);
    if (!pending) return false;
    this._pendingApprovals.delete(approvalId);

    if (!this.rpc) return false;

    const allow = decision === APPROVAL_DECISIONS.ALLOW;
    let outcome;
    if (cancel) {
      outcome = { outcome: 'cancelled' };
    } else {
      const optionId = pickPermissionOptionId(pending.options, allow);
      outcome = optionId
        ? { outcome: 'selected', optionId }
        : { outcome: 'cancelled' };
    }

    try {
      this.rpc.respondResult(pending.rpcId, { outcome });
      return true;
    } catch {
      return false;
    }
  }

  async updateConfig({ roleMode, permissionMode, model, reasoningEffort, roomName } = {}) {
    const prevRole = this.roleMode;
    const prevPerm = this.permissionMode;
    const prevModel = this.model;
    const prevEffort = this.reasoningEffort;
    const prevRoomName = this.roomName;

    if (typeof roomName === 'string' && roomName.trim()) {
      this.roomName = roomName.trim();
    }

    await super.updateConfig({ roleMode, permissionMode, model, reasoningEffort });

    if (!this.ready || !this.rpc) return;

    // --sandbox vs --dangerously-skip-permissions are startup flags on `agy acp`,
    // so changing permissionMode restarts the child process while preserving sessionId.
    if (this.permissionMode !== prevPerm && this.permissionMode !== this._spawnedPermissionMode) {
      const preservedSessionId = this.sessionId;
      await this.dispose();
      this._disposed = false;
      this.sessionId = preservedSessionId;
      await this.start();
      return;
    }

    if (this.roleMode !== prevRole) {
      await this._applyRoleMode();
    }
    if (this.model !== prevModel) {
      await this._applyModel();
    }
    if (this.reasoningEffort !== prevEffort || this.model !== prevModel) {
      await this._applyReasoningEffort();
    }
    if (this.roomName && this.roomName !== prevRoomName) {
      await this._syncSessionTitle();
    }
  }

  async dispose() {
    this._disposed = true;
    this._pendingApprovals.clear();

    const rpc = this.rpc;
    const proc = this.process;
    this.rpc = null;
    this.process = null;
    this.ready = false;
    this.busy = false;

    if (rpc) {
      rpc.close(new Error('AgyAdapter disposed'));
    }
    if (proc) {
      await terminateChildProcess(proc);
    }
  }

  _handleNotification(method, params = {}) {
    if (method !== 'session/update') return;

    if (params?.sessionId && this.sessionId && params.sessionId !== this.sessionId) {
      return;
    }

    const update = params?.update || params;
    if (!update || typeof update !== 'object') return;

    const updateType = update.sessionUpdate || update.type;

    if (updateType === 'current_mode_update' && update.currentModeId) {
      this._currentAcpModeId = update.currentModeId;
      return;
    }

    const active = this._activeTurn;
    if (!active) return;

    if (updateType === 'agent_message_chunk') {
      const delta = extractChunkText(update);
      if (delta) {
        active.text += delta;
        this._emitTextDelta(active.turnId, delta);
      }
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      const delta = extractChunkText(update);
      if (delta) {
        this._emitThoughtDelta(active.turnId, delta);
      }
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const toolId = update.toolCallId || update.id || `agy_tool_${Date.now()}`;
      const existing = active.toolCalls.get(toolId) || {
        toolId,
        name: 'tool',
        status: 'running',
        summary: '',
        detail: {},
      };

      const name = update.title || update.name || update.kind || existing.name;
      const status = update.status ? mapAcpToolStatus(update.status) : existing.status;
      const command = extractAcpCommand(update) || existing.detail?.command || null;
      const paths = extractAcpPaths(update);
      const mergedPaths = paths.length > 0 ? paths : (existing.detail?.paths || []);
      const summary =
        update.title ||
        command ||
        (mergedPaths.length > 0 ? mergedPaths.join(', ') : '') ||
        existing.summary ||
        name;

      const merged = {
        toolId,
        name,
        status,
        summary,
        detail: {
          ...existing.detail,
          kind: update.kind || existing.detail?.kind || null,
          command,
          paths: mergedPaths,
          rawInput: update.rawInput ?? existing.detail?.rawInput ?? null,
          rawOutput: update.rawOutput ?? existing.detail?.rawOutput ?? null,
        },
      };
      active.toolCalls.set(toolId, merged);
      this._emitToolEvent(active.turnId, merged);
      return;
    }

    if (updateType === 'plan' && Array.isArray(update.entries)) {
      const summary = update.entries
        .map((e) => e?.content || e?.title || '')
        .filter(Boolean)
        .slice(0, 4)
        .join(' • ');
      this._emitToolEvent(active.turnId, {
        toolId: `plan_${active.turnId}`,
        name: 'plan',
        status: 'running',
        summary: summary || 'Updating plan',
        detail: { entries: update.entries },
      });
    }
  }

  _handleServerRequest(id, method, params = {}) {
    if (method !== 'session/request_permission') {
      try {
        this.rpc?.respondError(id, -32601, `Unsupported ACP client method: ${method}`);
      } catch {
        // Ignore write error on closed pipe.
      }
      return;
    }

    const options = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall || {};

    // In full-auto mode, immediately approve without prompting the human.
    if (this.permissionMode === PERMISSION_MODES.FULL_AUTO) {
      const optionId = pickPermissionOptionId(options, true);
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      try {
        this.rpc?.respondResult(id, { outcome });
      } catch {
        // Ignore.
      }
      return;
    }

    const approvalId = `acp_appr_${id}`;
    const turnId = this._activeTurn?.turnId || null;
    const trackedTool = toolCall.toolCallId ? this._activeTurn?.toolCalls?.get(toolCall.toolCallId) : null;
    const mergedTool = {
      ...trackedTool?.detail,
      ...toolCall,
    };

    const kind = inferAcpApprovalKind(mergedTool);
    const command = extractAcpCommand(mergedTool) || trackedTool?.detail?.command || null;
    const paths = extractAcpPaths(mergedTool);
    const title =
      toolCall.title ||
      trackedTool?.summary ||
      (command ? `Run command: ${command}` : 'Antigravity requests permission');

    this._pendingApprovals.set(approvalId, {
      rpcId: id,
      options,
      toolCall,
      turnId,
    });

    this._emitApprovalRequest({
      approvalId,
      turnId,
      kind,
      title,
      command,
      paths: paths.length > 0 ? paths : (trackedTool?.detail?.paths || []),
      detail: {
        toolCallId: toolCall.toolCallId || null,
        kind: toolCall.kind || null,
        options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        rawInput: toolCall.rawInput ?? null,
      },
    });
  }
}
