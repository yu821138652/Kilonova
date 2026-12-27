// Kilonova — Real-time Dual-Agent Collaboration Room Client (Zero-Dependency ES Module)

import { renderMarkdown, escapeHtml } from './markdown.js';
import {
  parseUnifiedDiff,
  formatLineRef,
  extractSnippetFromParsed,
  formatDiffReviewPrompt,
} from './diff-review.js';

const STORAGE_LAST_ROOM = 'kilonova:lastRoomId';
const STORAGE_PROJECTS = 'kilonova.collapsedProjects';

function readCollapsedProjects() {
  try {
    const keys = JSON.parse(localStorage.getItem(STORAGE_PROJECTS) || '[]');
    return new Set(Array.isArray(keys) ? keys.filter(key => typeof key === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedProjects() {
  try {
    localStorage.setItem(STORAGE_PROJECTS, JSON.stringify([...state.collapsedProjects]));
  } catch {
    // Keep the in-memory selection when browser storage is unavailable.
  }
}

// ============================================================================
// Application State
// ============================================================================

const state = {
  health: null,
  rooms: [],
  activeRoomId: null,
  activeRoom: null,
  status: {
    activeAgent: null,
    activeAgents: [],
    turnCount: 0,
    relayActive: false,
    queueLength: 0,
    agyStatus: null,
    codexStatus: null,
  },
  // Ordered timeline entries for the active room
  timeline: [],
  timelineIndex: new Map(), // key -> entry
  pendingApprovals: new Map(), // approvalId -> approval object
  diff: null,
  diffParsedByPath: new Map(),
  diffComments: [],
  diffEditor: null,
  providers: [],
  ledger: null,
  jobs: [],
  leases: [],
  drawerTab: 'diff', // 'diff' | 'ledger' | 'jobs'
  drawerOpen: window.innerWidth > 1080,
  target: 'auto', // 'auto' | 'agy' | 'codex' | 'all'
  sse: null,
  sseReconnectTimer: null,
  sseReconnectAttempt: 0,
  autoScrollSticky: true,
  roomEpoch: 0,
  renderedRoomId: null,
  collapsedProjects: readCollapsedProjects(),
  roomViews: new Map(),
  seenLatestMessageId: new Map(),
  roomHistoryCache: new Map(),
  historyRequest: null,
  historyCursor: 0,
  hasMoreMessages: false,
  pendingRenderIds: new Set(),
  rafScheduled: false,
  syncing: false,
  pendingImages: [],
  imageReadQueue: Promise.resolve(),
  submitting: false,
};

// ============================================================================
// DOM References
// ============================================================================

const dom = {
  appVersion: document.getElementById('app-version'),
  healthAgy: document.getElementById('health-agy'),
  healthCodex: document.getElementById('health-codex'),
  btnOpenCreateModal: document.getElementById('btn-open-create-modal'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnTopSettings: document.getElementById('btn-top-settings'),
  btnHeroCreate: document.getElementById('btn-hero-create'),
  roomCountBadge: document.getElementById('room-count-badge'),
  roomsList: document.getElementById('rooms-list'),
  continuityBody: document.getElementById('continuity-body'),

  emptyState: document.getElementById('empty-state'),
  roomView: document.getElementById('room-view'),
  sseIndicator: document.getElementById('sse-indicator'),
  activeRoomName: document.getElementById('active-room-name'),
  activeRoomPath: document.getElementById('active-room-path'),
  activeRoomPathText: document.getElementById('active-room-path-text'),

  roleModeSwitch: document.getElementById('role-mode-switch'),
  permModeSwitch: document.getElementById('perm-mode-switch'),
  btnRelayDec: document.getElementById('btn-relay-dec'),
  btnRelayInc: document.getElementById('btn-relay-inc'),
  relayCapValue: document.getElementById('relay-cap-value'),
  turnCounterPill: document.getElementById('turn-counter-pill'),
  btnInterrupt: document.getElementById('btn-interrupt'),
  btnToggleDrawer: document.getElementById('btn-toggle-drawer'),
  diffCountBadge: document.getElementById('diff-count-badge'),

  chatStream: document.getElementById('chat-stream'),
  btnScrollBottom: document.getElementById('btn-scroll-bottom'),

  targetSelector: document.getElementById('target-selector'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  queueBadge: document.getElementById('queue-badge'),
  composerInput: document.getElementById('composer-input'),
  btnSendIdle: document.getElementById('btn-send-idle'),
  busyActions: document.getElementById('busy-actions'),
  btnSendInterrupt: document.getElementById('btn-send-interrupt'),
  btnSendQueue: document.getElementById('btn-send-queue'),

  diffDrawer: document.getElementById('diff-drawer'),
  diffBranchBadge: document.getElementById('diff-branch-badge'),
  btnRefreshDiff: document.getElementById('btn-refresh-diff'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
  drawerTabs: document.getElementById('drawer-tabs'),
  tabCountDiff: document.getElementById('tab-count-diff'),
  tabCountLedger: document.getElementById('tab-count-ledger'),
  tabCountJobs: document.getElementById('tab-count-jobs'),
  drawerPanelDiff: document.getElementById('drawer-panel-diff'),
  drawerPanelLedger: document.getElementById('drawer-panel-ledger'),
  drawerPanelJobs: document.getElementById('drawer-panel-jobs'),
  btnSyncSolo: document.getElementById('btn-sync-solo'),
  diffSummary: document.getElementById('diff-summary'),
  diffFiles: document.getElementById('diff-files'),
  webDiffRangeHint: document.getElementById('web-diff-range-hint'),
  webDiffBatchBar: document.getElementById('web-diff-batch-bar'),
  webDiffBatchTitle: document.getElementById('web-diff-batch-title'),
  webDiffBatchChips: document.getElementById('web-diff-batch-chips'),
  webDiffNote: document.getElementById('web-diff-note'),
  webDiffTarget: document.getElementById('web-diff-target'),
  btnWebDiffSend: document.getElementById('btn-web-diff-send'),
  btnWebDiffSteer: document.getElementById('btn-web-diff-steer'),
  btnWebDiffClear: document.getElementById('btn-web-diff-clear'),
  settingsModal: document.getElementById('settings-modal'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingsPanelProviders: document.getElementById('settings-panel-providers'),
  handoffCompose: document.getElementById('handoff-compose'),
  handoffMiniForm: document.getElementById('handoff-mini-form'),
  btnHandoffSubmit: document.getElementById('btn-handoff-submit'),
  ledgerContent: document.getElementById('ledger-content'),
  jobsSubCount: document.getElementById('jobs-sub-count'),
  jobsList: document.getElementById('jobs-list'),
  leasesSubCount: document.getElementById('leases-sub-count'),
  leasesList: document.getElementById('leases-list'),

  modal: document.getElementById('create-room-modal'),
  btnCloseModal: document.getElementById('btn-close-modal'),
  btnCancelModal: document.getElementById('btn-cancel-modal'),
  createRoomForm: document.getElementById('create-room-form'),
  createRoomError: document.getElementById('create-room-error'),
  btnSubmitRoom: document.getElementById('btn-submit-room'),
  inputProjectPath: document.getElementById('input-project-path'),
  btnBrowseProjectPath: document.getElementById('btn-browse-project-path'),

  toastContainer: document.getElementById('toast-container'),
};

// ============================================================================
// Utilities & API Client
// ============================================================================

async function apiFetch(path, options = {}) {
  const init = {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  };
  if (init.body && typeof init.body !== 'string') {
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = data?.error || data?.message || `请求失败 (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

function showToast(message, type = 'info', duration = 3000) {
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = message;
  dom.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

async function copyText(text, label = '内容') {
  if (!text) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(`已复制${label}`, 'success', 2000);
    return true;
  } catch {
    showToast('复制失败，请手动复制', 'error');
    return false;
  }
}

function projectKey(path) {
  const raw = (path || '').trim();
  if (!raw) return '__unbound__';
  const clean = raw.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const key = /^[a-z]:$/i.test(clean) ? clean + '/' : clean;
  return raw.includes('\\') || /^(?:[a-z]:\/|\/\/)/i.test(key) ? key.toLowerCase() : key;
}

function groupRooms(rooms) {
  // Map insertion order preserves both project recency and room order.
  const groups = new Map();
  const counts = new Map();
  for (const room of rooms) {
    const path = (room.projectPath || '').trim();
    const key = projectKey(path);
    if (!groups.has(key)) {
      const parts = path.split(/[\\/]+/).filter(Boolean);
      const name = !path ? '未绑定路径' : key === '/' || /^[a-z]:\/$/.test(key) ? key : parts.at(-1);
      groups.set(key, { key, path, name, parts, rooms: [] });
      const label = name.toLowerCase();
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    groups.get(key).rooms.push(room);
  }
  const labels = new Map();
  for (const group of groups.values()) {
    if (counts.get(group.name.toLowerCase()) > 1 && group.parts.length > 1) {
      group.name = group.parts.slice(-2).join('/');
    }
    const label = group.name.toLowerCase();
    const previous = labels.get(label);
    if (previous) {
      previous.name = previous.path || previous.name;
      group.name = group.path || group.name;
    }
    labels.set(label, group);
  }
  return [...groups.values()];
}

function projectSummary(rooms, signals) {
  let approvals = 0;
  let running = false;
  let unread = false;
  for (const room of rooms) {
    const status = signals.get(room.id);
    approvals += status.approvals;
    running ||= status.running;
    unread ||= status.unread;
  }
  return { approvals, running, unread };
}

function formatTime(isoOrTs) {
  if (!isoOrTs) return '';
  const d = new Date(isoOrTs);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function agentDisplayName(agent) {
  if (agent === 'agy' || agent === 'antigravity') return 'Antigravity';
  if (agent === 'codex') return 'Codex';
  if (agent === 'human' || agent === 'user') return '你';
  return '系统';
}

function roleDisplayLabel(role) {
  if (role === 'planner') return '规划/审阅';
  if (role === 'implementer') return '实现/测试';
  if (role === 'human') return '指挥官';
  return '';
}

function targetDisplayLabel(target) {
  if (target === 'auto') return '→ ✦ 自动协同';
  if (target === 'agy') return '→ @Antigravity';
  if (target === 'codex') return '→ @Codex';
  if (target === 'all') return '→ @双方';
  return '';
}

function getActiveAgentsList() {
  if (Array.isArray(state.status?.activeAgents) && state.status.activeAgents.length > 0) {
    return state.status.activeAgents;
  }
  return state.status?.activeAgent ? [state.status.activeAgent] : [];
}

function isAgentBusy() {
  return Boolean(getActiveAgentsList().length > 0 || state.status?.relayActive);
}

// ============================================================================
// Health & Rooms Sidebar Rendering
// ============================================================================

async function loadHealth() {
  try {
    const data = await apiFetch('/api/health');
    state.health = data;
    if (data.version) {
      dom.appVersion.textContent = `v${data.version}`;
    }
    renderCliPill(dom.healthAgy, 'agy', data.clis?.agy);
    renderCliPill(dom.healthCodex, 'codex', data.clis?.codex);
  } catch (err) {
    renderCliPill(dom.healthAgy, 'agy', null);
    renderCliPill(dom.healthCodex, 'codex', null);
    showToast(`无法连接 Kilonova 服务：${err.message}`, 'error', 4500);
  }
}

function renderCliPill(el, name, info) {
  el.classList.remove('ok', 'missing');
  const stateEl = el.querySelector('.cli-state');
  if (info?.found) {
    el.classList.add('ok');
    stateEl.textContent = '✓ 就绪';
    const ver = info.version ? ` (${info.version})` : '';
    el.title = `${name} 已检测到${ver}\n路径: ${info.path || 'PATH'}`;
  } else {
    el.classList.add('missing');
    stateEl.textContent = '未检测到';
    el.title = `未找到 ${name} 可执行文件，可通过环境变量指定路径`;
  }
}

function rememberPage(roomId, history) {
  state.roomHistoryCache.delete(roomId);
  state.roomHistoryCache.set(roomId, history);
  if (state.roomHistoryCache.size > 8) {
    state.roomHistoryCache.delete(state.roomHistoryCache.keys().next().value);
  }
}

function mergeHistory(earlier, newer) {
  const byId = new Map();
  for (const message of [...earlier, ...newer]) byId.set(message.id, message);
  return [...byId.values()];
}

function readView(el) {
  const top = el.getBoundingClientRect().top;
  const anchor = Array.from(el.querySelectorAll('[data-message-id]')).find(node => node.getBoundingClientRect().bottom > top);
  return {
    scrollTop: el.scrollTop,
    atBottom: el.scrollHeight - el.clientHeight - el.scrollTop < 80,
    anchorMessageId: anchor?.dataset.messageId,
    anchorOffset: anchor ? anchor.getBoundingClientRect().top - top : 0,
  };
}

function restoreView(el, view) {
  if (!view || view.atBottom) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  const anchor = view.anchorMessageId && el.querySelector('[data-message-id="' + CSS.escape(view.anchorMessageId) + '"]');
  el.scrollTop = anchor
    ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - view.anchorOffset
    : view.scrollTop;
}

function updateSeen(rooms, currentId) {
  for (const room of rooms) {
    if (!state.seenLatestMessageId.has(room.id) || room.id === currentId) {
      state.seenLatestMessageId.set(room.id, room.latestMessageId ?? null);
    }
  }
}

function isUnread(room, currentId) {
  return room.id !== currentId && room.latestMessageId && state.seenLatestMessageId.has(room.id)
    && state.seenLatestMessageId.get(room.id) !== room.latestMessageId;
}

// Refresh list indicators without hydrating another snapshot or restarting SSE.
let refreshingIndicators = false;
async function refreshRoomIndicators() {
  if (document.hidden || refreshingIndicators) return;
  refreshingIndicators = true;
  const epoch = state.roomEpoch;
  try {
    const { rooms } = await apiFetch('/api/rooms');
    if (epoch !== state.roomEpoch) return;
    updateSeen(rooms, state.activeRoomId);
    const signature = list => JSON.stringify(list.map(r =>
      [r.id, r.name, r.projectPath, r.busy, r.pendingApprovalsCount, r.activeAgents, r.latestMessageId]));
    if (signature(state.rooms) !== signature(rooms)) {
      state.rooms = rooms;
      renderRoomsList();
    }
  } catch {
    // Retry on the next list refresh without interrupting the active SSE stream.
  } finally {
    refreshingIndicators = false;
  }
}

async function loadRooms() {
  try {
    const data = await apiFetch('/api/rooms');
    state.rooms = Array.isArray(data.rooms) ? data.rooms : [];
    updateSeen(state.rooms, state.activeRoomId);
    renderRoomsList();

    // Auto-select room from URL query (?room=...), URL hash, localStorage, or first room
    if (!state.activeRoomId && state.rooms.length > 0) {
      const queryRoom = new URLSearchParams(window.location.search).get('room');
      const hashMatch = window.location.hash.match(/room=([^&]+)/);
      const hashId = hashMatch ? decodeURIComponent(hashMatch[1]) : null;
      let savedId;
      try { savedId = localStorage.getItem(STORAGE_LAST_ROOM); } catch { /* Storage disabled. */ }
      const preferred = [queryRoom, hashId, savedId, state.rooms[0].id].find(
        (id) => id && state.rooms.some((r) => r.id === id)
      );
      if (preferred) {
        await selectRoom(preferred);
      }
    } else if (state.activeRoomId) {
      const updated = state.rooms.find((r) => r.id === state.activeRoomId);
      if (updated) {
        state.activeRoom = updated;
        renderTopBar();
        renderContinuityCard();
      } else {
        clearActiveRoom();
      }
    }
  } catch (err) {
    showToast(`加载房间列表失败：${err.message}`, 'error');
  }
}

function projectMarkup(group, signals, currentId, renderRoom) {
  const { key, name, path, rooms } = group;
  const closed = state.collapsedProjects.has(key);
  const active = closed && rooms.some(room => room.id === currentId);
  const { approvals, running, unread } = closed ? projectSummary(rooms, signals) : {};
  return `
    <section class="project-group" data-project-key="${escapeHtml(key)}">
      <div class="project-header${active ? ' contains-active' : ''}">
        <button type="button" class="project-toggle" aria-expanded="${!closed}" title="${escapeHtml(path || name)}">
          <svg class="ui-icon project-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
          <svg class="ui-icon project-folder" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z M3 10h18"/></svg>
          <span class="project-name">${escapeHtml(name)}</span>
          <span class="project-count">${rooms.length}</span>
          ${approvals ? `<span class="project-approval" title="待审批 ${approvals}" aria-label="待审批 ${approvals}">${approvals}</span>` : ''}
          ${running ? '<span class="project-running" role="img" title="运行中" aria-label="运行中"></span>' : ''}
          ${unread ? '<span class="project-unread" role="img" title="未读消息" aria-label="未读消息"></span>' : ''}
        </button>
        <button type="button" class="project-add" data-project-path="${escapeHtml(path)}" title="新建房间" aria-label="在 ${escapeHtml(name)} 新建房间">
          <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </button>
      </div>
      ${closed ? '' : `<div class="project-rooms">${rooms.map(renderRoom).join('')}</div>`}
    </section>`;
}

function renderRoomsList() {
  dom.roomCountBadge.textContent = String(state.rooms.length);
  if (state.rooms.length === 0) {
    dom.roomsList.innerHTML =
      '<div class="rooms-empty">暂无协作房间<br/>点击上方按钮新建项目房间</div>';
    return;
  }

  const signals = new Map(state.rooms.map(room => {
    const current = room.id === state.activeRoomId && room.id === state.renderedRoomId;
    const running = (current && state.status?.activeAgent) || room.activeAgents?.[0] || room.activeAgent || room.busy;
    const approvals = current ? state.pendingApprovals.size : room.pendingApprovalsCount;
    return [room.id, { approvals: Number(approvals) || 0, running, unread: isUnread(room, state.activeRoomId) }];
  }));
  const renderRoom = room => {
    const isActive = room.id === state.activeRoomId;
    const { running, approvals: count, unread } = signals.get(room.id);
    const dotClass = running ? 'room-status-dot busy-' + (running === 'codex' ? 'codex' : 'agy') : 'room-status-dot';

    const tags = [];
    if (room.roleMode === 'dual-write') {
      tags.push('<span class="mini-tag tag-dual">双写</span>');
    } else {
      tags.push('<span class="mini-tag">规划+编码</span>');
    }
    if (room.permissionMode === 'full-auto') {
      tags.push('<span class="mini-tag tag-danger"><svg class="ui-icon" aria-hidden="true"><use href="#ui-bolt"/></svg> 全放开</span>');
    }

    return `
      <div class="room-item${isActive ? ' active' : ''}" data-room-id="${escapeHtml(room.id)}" title="${escapeHtml(room.projectPath || '未绑定路径')}">
        <span class="${dotClass}"></span>
        <div class="room-item-body">
          <div class="room-item-title">${escapeHtml(room.name)}</div>
          <div class="room-item-tags">${tags.join('')}</div>
        </div>
        ${count ? `<span class="room-approval" title="待审批 ${Number(count)}" aria-label="待审批 ${Number(count)}">${Number(count)}</span>` : ''}
        ${unread ? '<span class="room-unread" title="未读消息" aria-label="未读消息"></span>' : ''}
        <button type="button" class="room-delete-btn" data-action="delete-room" data-room-id="${escapeHtml(room.id)}" title="删除房间">✕</button>
      </div>
    `;
  };
  dom.roomsList.innerHTML = groupRooms(state.rooms)
    .map(group => projectMarkup(group, signals, state.activeRoomId, renderRoom))
    .join('');
}

function renderContinuityCard() {
  const room = state.activeRoom;
  if (!room) {
    dom.continuityBody.innerHTML =
      '<div class="continuity-empty">选择一个房间以查看原生恢复命令</div>';
    return;
  }

  const agyId = room.agySessionId || state.status?.agyStatus?.sessionId || '';
  const codexId = room.codexSessionId || state.status?.codexStatus?.sessionId || '';

  const agyCmd = agyId ? `agy --conversation ${agyId}` : '';
  const codexCmd = codexId ? `codex resume ${codexId}` : '';

  dom.continuityBody.innerHTML = `
    <div class="continuity-cmd-row">
      <div class="continuity-cmd-label">
        <span class="continuity-agent-agy">✦ Antigravity 原生会话</span>
      </div>
      <div class="continuity-cmd-box">
        <code class="continuity-cmd-code${agyCmd ? '' : ' placeholder'}" title="${escapeHtml(agyCmd || '首次对话后自动生成')}">${escapeHtml(agyCmd || '首次发言后自动绑定')}</code>
        <button type="button" class="btn-copy-mini" data-copy-cmd="${escapeHtml(agyCmd)}" ${agyCmd ? '' : 'disabled'}>复制</button>
      </div>
    </div>
    <div class="continuity-cmd-row">
      <div class="continuity-cmd-label">
        <span class="continuity-agent-codex">✦ Codex 原生会话</span>
      </div>
      <div class="continuity-cmd-box">
        <code class="continuity-cmd-code${codexCmd ? '' : ' placeholder'}" title="${escapeHtml(codexCmd || '首次对话后自动生成')}">${escapeHtml(codexCmd || '首次发言后自动绑定')}</code>
        <button type="button" class="btn-copy-mini" data-copy-cmd="${escapeHtml(codexCmd)}" ${codexCmd ? '' : 'disabled'}>复制</button>
      </div>
    </div>
  `;
}

// ============================================================================
// Room Selection & Top Bar / Composer State
// ============================================================================

function clearActiveRoom() {
  state.roomEpoch++;
  state.renderedRoomId = null;
  state.historyRequest = null;
  disconnectSse();
  state.activeRoomId = null;
  state.activeRoom = null;
  state.timeline = [];
  state.timelineIndex.clear();
  state.pendingApprovals.clear();
  state.diff = null;
  state.ledger = null;
  state.jobs = [];
  state.leases = [];
  dom.emptyState.classList.remove('hidden');
  dom.roomView.classList.add('hidden');
  renderRoomsList();
  renderContinuityCard();
  renderDiffDrawer();
  renderLedgerPanel();
  renderJobsLeasesPanel();
}

async function selectRoom(roomId) {
  if (!roomId) return;
  if (state.renderedRoomId && state.rooms.some(room => room.id === state.renderedRoomId)) {
    state.roomViews.set(state.renderedRoomId, readView(dom.chatStream));
  }
  const epoch = ++state.roomEpoch;
  state.renderedRoomId = null;
  state.historyRequest = null;
  state.hasMoreMessages = false;
  state.pendingApprovals.clear();
  dom.chatStream.textContent = '正在加载房间消息…';
  state.pendingImages = [];
  renderPendingImages();
  disconnectSse();

  const cached = state.rooms.find(r => r.id === roomId);
  if (cached && roomId !== state.activeRoomId && state.collapsedProjects.delete(projectKey(cached.projectPath))) {
    saveCollapsedProjects();
  }
  state.activeRoomId = roomId;
  state.diffComments = [];
  state.diffEditor = null;
  updateSeen(state.rooms, roomId);
  try { localStorage.setItem(STORAGE_LAST_ROOM, roomId); } catch { /* URL still tracks the room. */ }
  window.history.replaceState(null, '', `#room=${encodeURIComponent(roomId)}`);

  dom.emptyState.classList.add('hidden');
  dom.roomView.classList.remove('hidden');

  if (cached) {
    state.activeRoom = cached;
    renderTopBar();
    renderContinuityCard();
  }
  renderRoomsList();

  try {
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}?limit=50`);
    if (epoch !== state.roomEpoch || data.room?.id !== roomId) return;
    hydrateSnapshot(data);
    connectSse(roomId);
    loadDrawerData(roomId);
  } catch (err) {
    if (epoch !== state.roomEpoch) return;
    dom.chatStream.innerHTML = '<button type="button" data-retry-room class="history-more">加载失败，点击重试</button>';
    showToast(`加载房间详情失败：${err.message}`, 'error');
  }
}

function hydrateSnapshot(data) {
  const id = state.activeRoomId;
  const view = state.renderedRoomId === id ? readView(dom.chatStream) : state.roomViews.get(id);
  state.renderedRoomId = id;
  if (data.room) {
    upsertRoomInList(data.room);
    state.activeRoom = data.room;
  }
  if (data.status) {
    state.status = { ...state.status, ...data.status };
  }

  state.timeline = [];
  state.timelineIndex.clear();
  state.pendingApprovals.clear();

  const history = state.roomHistoryCache.get(id);
  // Keep the reading anchor even when the latest page no longer overlaps the cached range.
  if (history && data.messages?.length && data.historyCursor &&
      !data.messages.some(m => m.id === history.olderMessages.at(-1)?.id)) {
    history.gaps.set(data.messages[0].id, data.historyCursor);
  }
  const msgs = mergeHistory(history?.olderMessages || [], data.messages || []);
  state.historyCursor = history ? history.cursor : data.historyCursor;
  state.hasMoreMessages = history ? history.hasMore : !!data.hasMoreMessages;
  if (history) rememberPage(id, { ...history, olderMessages: msgs });
  for (const rawMsg of msgs) {
    const isLiveTurn =
      (rawMsg.sender === 'agy' || rawMsg.sender === 'codex') &&
      rawMsg.completedAt === null &&
      getActiveAgentsList().includes(rawMsg.sender);
    addOrUpdateMessageFromPayload(rawMsg, { streaming: isLiveTurn, render: false });
  }

  for (const message of data.activeMessages || []) {
    if (!state.timelineIndex.has('msg:' + message.id)) {
      addOrUpdateMessageFromPayload(message, { streaming: true, render: false });
    }
  }

  const approvals = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
  for (const ap of approvals) {
    upsertApproval(ap, { render: false });
  }

  renderTopBar();
  renderRoomsList();
  renderContinuityCard();
  renderComposerControls();
  renderFullTimeline();
  restoreView(dom.chatStream, view);
  state.autoScrollSticky = isNearBottom();
  dom.btnScrollBottom.classList.toggle('hidden', state.autoScrollSticky);
}

function upsertRoomInList(room) {
  if (!room?.id) return;
  const idx = state.rooms.findIndex((r) => r.id === room.id);
  if (idx >= 0) {
    state.rooms[idx] = { ...state.rooms[idx], ...room };
  } else {
    state.rooms.unshift(room);
  }
}

function renderTopBar() {
  const room = state.activeRoom;
  if (!room) return;

  dom.activeRoomName.textContent = room.name || '未命名房间';
  dom.activeRoomPathText.textContent = room.projectPath || '';
  dom.activeRoomPath.title = `点击复制路径: ${room.projectPath || ''}`;

  // Role mode switch
  dom.roleModeSwitch.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.roleMode === (room.roleMode || 'split'));
  });

  // Permission mode switch
  const perm = room.permissionMode || 'sandbox-approve';
  dom.permModeSwitch.querySelectorAll('.perm-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.permMode === perm);
  });

  // Relay cap & live turn counter
  const maxRelay = Number(room.maxRelayTurns) || 6;
  const currentTurn = Number(state.status?.turnCount) || 0;
  dom.relayCapValue.textContent = String(maxRelay);
  dom.turnCounterPill.textContent = `${currentTurn}/${maxRelay}`;
  dom.turnCounterPill.classList.toggle('active', isAgentBusy() || currentTurn > 0);

  // Interrupt button
  const busy = isAgentBusy();
  dom.btnInterrupt.disabled = !busy;
  dom.btnInterrupt.classList.toggle('live', busy);

  // Drawer toggle button state
  dom.btnToggleDrawer.classList.toggle('active', state.drawerOpen);
  dom.diffDrawer.classList.toggle('collapsed', !state.drawerOpen);
}

function renderComposerControls() {
  const busy = isAgentBusy();
  const activeAgents = getActiveAgentsList();
  const activeAgent = activeAgents[0] || state.status?.activeAgent;
  const queueLen = Number(state.status?.queueLength) || 0;

  dom.btnSendIdle.classList.toggle('hidden', busy);
  dom.busyActions.classList.toggle('hidden', !busy);

  dom.statusDot.className = 'status-dot';
  if (activeAgents.includes('agy') && activeAgents.includes('codex')) {
    dom.statusDot.classList.add('busy-agy');
    dom.statusText.textContent = 'Antigravity 与 Codex 正在并发执行…';
  } else if (activeAgent === 'agy') {
    dom.statusDot.classList.add('busy-agy');
    dom.statusText.textContent = 'Antigravity 正在思考与输出…';
  } else if (activeAgent === 'codex') {
    dom.statusDot.classList.add('busy-codex');
    dom.statusText.textContent = 'Codex 正在执行与编码…';
  } else if (state.status?.relayActive) {
    dom.statusDot.classList.add('busy-agy');
    dom.statusText.textContent = '双 Agent 正在接力协作…';
  } else {
    dom.statusDot.classList.add('idle');
    dom.statusText.textContent = '就绪 · Enter 发送，Shift+Enter 换行';
  }

  if (queueLen > 0) {
    dom.queueBadge.textContent = `排队中: ${queueLen}`;
    dom.queueBadge.classList.remove('hidden');
  } else {
    dom.queueBadge.classList.add('hidden');
  }
}

// ============================================================================
// SSE Streaming Connection & Event Handlers
// ============================================================================

function disconnectSse() {
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  dom.sseIndicator.className = 'sse-indicator';
}

function connectSse(roomId) {
  disconnectSse();
  if (!roomId) return;

  const url = `/api/rooms/${encodeURIComponent(roomId)}/events?limit=50`;
  const es = new EventSource(url);
  state.sse = es;
  dom.sseIndicator.className = 'sse-indicator reconnecting';

  es.onopen = () => {
    if (state.sse !== es) return;
    state.sseReconnectAttempt = 0;
    dom.sseIndicator.className = 'sse-indicator connected';
    dom.sseIndicator.title = 'SSE 实时流已连接';
  };

  es.onerror = () => {
    if (state.sse !== es) return;
    dom.sseIndicator.className = 'sse-indicator reconnecting';
    dom.sseIndicator.title = '实时连接中断，正在自动重连…';
    if (state.sse === es) {
      es.close();
      state.sse = null;
      const delay = Math.min(8000, 1000 * Math.pow(1.8, state.sseReconnectAttempt));
      state.sseReconnectAttempt += 1;
      state.sseReconnectTimer = setTimeout(() => {
        if (state.activeRoomId === roomId) {
          connectSse(roomId);
        }
      }, delay);
    }
  };

  const bind = (eventName, handler) => {
    es.addEventListener(eventName, (ev) => {
      let payload = null;
      try {
        payload = ev.data ? JSON.parse(ev.data) : {};
      } catch {
        return;
      }
      if (state.activeRoomId !== roomId || state.sse !== es) return;
      handler(payload);
    });
  };

  bind('snapshot', (payload) => {
    hydrateSnapshot(payload);
  });

  bind('message_start', (payload) => {
    const msg = payload.message || {
      id: payload.messageId || payload.turnId || `msg_${Date.now()}`,
      turnId: payload.turnId,
      sender: payload.sender,
      role: payload.role,
      kind: 'chat',
      text: '',
      thought: '',
      tools: [],
      createdAt: new Date().toISOString(),
    };
    const entry = addOrUpdateMessageFromPayload(msg, { streaming: true, render: true });
    if (entry && (msg.sender === 'agy' || msg.sender === 'codex')) {
      const nextAgents = Array.from(new Set([...getActiveAgentsList(), msg.sender]));
      state.status.activeAgents = nextAgents;
      state.status.activeAgent = nextAgents[0] || msg.sender;
      renderTopBar();
      renderRoomsList();
      renderComposerControls();
    }
  });

  bind('message_delta', (payload) => {
    const id = payload.messageId || payload.turnId;
    if (!id) return;
    let entry = state.timelineIndex.get(`msg:${id}`);
    if (!entry) {
      entry = addOrUpdateMessageFromPayload(
        {
          id,
          turnId: payload.turnId,
          sender: payload.sender || 'agy',
          kind: 'chat',
          text: '',
          thought: '',
          tools: [],
          createdAt: new Date().toISOString(),
        },
        { streaming: true, render: true }
      );
    }
    entry.streaming = true;
    entry.data.text = (entry.data.text || '') + (payload.delta || '');
    scheduleMessageBodyRender(entry.key);
  });

  bind('thought_delta', (payload) => {
    const id = payload.messageId || payload.turnId;
    if (!id) return;
    let entry = state.timelineIndex.get(`msg:${id}`);
    if (!entry) {
      entry = addOrUpdateMessageFromPayload(
        {
          id,
          turnId: payload.turnId,
          sender: payload.sender || 'agy',
          kind: 'chat',
          text: '',
          thought: '',
          tools: [],
          createdAt: new Date().toISOString(),
        },
        { streaming: true, render: true }
      );
    }
    entry.data.thought = (entry.data.thought || '') + (payload.delta || '');
    updateThoughtCapsuleInDom(entry);
    maybeAutoScroll();
  });

  bind('tool_event', (payload) => {
    const id = payload.messageId || payload.turnId;
    if (!id) return;
    let entry = state.timelineIndex.get(`msg:${id}`);
    if (!entry) {
      entry = addOrUpdateMessageFromPayload(
        {
          id,
          turnId: payload.turnId,
          sender: payload.sender || 'codex',
          kind: 'chat',
          text: '',
          thought: '',
          tools: [],
          createdAt: new Date().toISOString(),
        },
        { streaming: true, render: true }
      );
    }
    if (!Array.isArray(entry.data.tools)) entry.data.tools = [];
    const toolId = payload.toolId || `${payload.name || 'tool'}_${entry.data.tools.length}`;
    const existing = entry.data.tools.find((t) => t.toolId === toolId);
    const nextTool = {
      toolId,
      name: payload.name || existing?.name || 'tool',
      status: payload.status || existing?.status || 'running',
      summary: payload.summary || existing?.summary || payload.name || '执行工具',
      detail: payload.detail !== undefined ? payload.detail : existing?.detail || '',
    };
    if (existing) {
      Object.assign(existing, nextTool);
    } else {
      entry.data.tools.push(nextTool);
    }
    updateToolCapsuleInDom(entry, nextTool);
    maybeAutoScroll();
  });

  bind('message_complete', (payload) => {
    const id = payload.messageId || payload.message?.id || payload.turnId;
    const merged = {
      ...(payload.message || {}),
      id,
      turnId: payload.turnId ?? payload.message?.turnId,
      sender: payload.sender ?? payload.message?.sender,
      text: payload.text !== undefined ? payload.text : payload.message?.text,
      aborted: payload.aborted ?? payload.message?.aborted ?? false,
    };

    const existing = state.timelineIndex.get(`msg:${id}`);
    if (existing) {
      existing.streaming = false;
      existing.data = {
        ...existing.data,
        ...merged,
        // Preserve streamed thought/tools if server complete payload omits them
        thought: merged.thought ?? existing.data.thought,
        tools: Array.isArray(merged.tools) && merged.tools.length ? merged.tools : existing.data.tools,
      };
      updateMessageCardComplete(existing);
    } else if (id) {
      addOrUpdateMessageFromPayload(merged, { streaming: false, render: true });
    }

    // Update native session ID if returned
    if (payload.sessionId && state.activeRoom) {
      if (merged.sender === 'agy') state.activeRoom.agySessionId = payload.sessionId;
      if (merged.sender === 'codex') state.activeRoom.codexSessionId = payload.sessionId;
      renderContinuityCard();
    }

    const remainingAgents = getActiveAgentsList().filter((a) => a !== merged.sender);
    state.status.activeAgents = remainingAgents;
    state.status.activeAgent = remainingAgents[0] || null;
    renderTopBar();
    renderRoomsList();
    renderComposerControls();
    maybeAutoScroll();
  });

  bind('relay_handoff', (payload) => {
    upsertRelayHandoff(payload, { render: true });
    if (typeof payload.turn === 'number') {
      state.status.turnCount = payload.turn;
      state.status.relayActive = true;
      renderTopBar();
      renderComposerControls();
    }
  });

  bind('approval_request', (payload) => {
    upsertApproval(payload, { render: true });
    showToast(`${agentDisplayName(payload.agent)} 请求操作审批`, 'warn', 4000);
  });

  bind('approval_resolved', (payload) => {
    resolveApproval(payload);
  });

  bind('room_updated', (payload) => {
    if (payload.room) {
      upsertRoomInList(payload.room);
      if (state.activeRoomId === payload.room.id) {
        state.activeRoom = payload.room;
      }
    }
    if (payload.status) {
      state.status = { ...state.status, ...payload.status };
    }
    renderTopBar();
    renderRoomsList();
    renderContinuityCard();
    renderComposerControls();
  });

  bind('diff_updated', (payload) => {
    state.diff = payload;
    renderDiffDrawer();
  });

  bind('ledger_updated', (payload) => {
    if (payload?.ledger) {
      state.ledger = payload.ledger;
      renderLedgerPanel();
    }
  });

  bind('lease_updated', (payload) => {
    if (Array.isArray(payload?.leases)) {
      state.leases = payload.leases;
      renderJobsLeasesPanel();
    }
  });

  bind('job_updated', (payload) => {
    if (Array.isArray(payload?.jobs)) {
      state.jobs = payload.jobs;
    } else if (payload?.job?.id) {
      const idx = state.jobs.findIndex((j) => j.id === payload.job.id);
      if (idx >= 0) state.jobs[idx] = { ...state.jobs[idx], ...payload.job };
      else state.jobs.unshift(payload.job);
    }
    renderJobsLeasesPanel();
  });

  bind('error_notice', (payload) => {
    const errId = `err_${payload.turnId || ''}_${Date.now()}`;
    const entry = {
      key: `err:${errId}`,
      type: 'error',
      id: errId,
      data: payload,
    };
    state.timeline.push(entry);
    state.timelineIndex.set(entry.key, entry);
    appendTimelineEntryToDom(entry);
    maybeAutoScroll();
    showToast(payload.message || '执行过程中发生错误', 'error', 5000);
  });
}

// ============================================================================
// Timeline Data Helpers & Incremental DOM Rendering
// ============================================================================

function addOrUpdateMessageFromPayload(rawMsg, { streaming = false, render = true } = {}) {
  if (!rawMsg) return null;

  // Persisted relay handoff messages inside snapshot
  if (rawMsg.kind === 'relay_handoff') {
    const meta = rawMsg.meta || rawMsg;
    return upsertRelayHandoff(
      {
        id: rawMsg.id,
        from: meta.from || rawMsg.sender || 'agy',
        to: meta.to || rawMsg.target || 'codex',
        turn: meta.turn ?? rawMsg.relayTurn ?? 1,
        maxTurns: meta.maxTurns ?? state.activeRoom?.maxRelayTurns ?? 6,
        createdAt: rawMsg.createdAt,
      },
      { render }
    );
  }

  const id = rawMsg.id || rawMsg.messageId || rawMsg.turnId || `m_${Date.now()}`;
  const key = `msg:${id}`;
  let entry = state.timelineIndex.get(key);

  if (entry) {
    entry.data = { ...entry.data, ...rawMsg, id };
    if (!streaming) entry.streaming = false;
    if (render) {
      updateMessageCardComplete(entry);
    }
    return entry;
  }

  entry = {
    key,
    type: 'message',
    id,
    streaming: Boolean(streaming),
    data: {
      id,
      turnId: rawMsg.turnId || null,
      sender: rawMsg.sender || 'system',
      role: rawMsg.role || (rawMsg.sender === 'human' ? 'human' : ''),
      target: rawMsg.target || null,
      kind: rawMsg.kind || 'chat',
      text: rawMsg.text || '',
      thought: rawMsg.thought || '',
      tools: Array.isArray(rawMsg.tools) ? rawMsg.tools.map((t) => ({ ...t })) : [],
      attachments: Array.isArray(rawMsg.attachments) ? rawMsg.attachments : [],
      aborted: Boolean(rawMsg.aborted),
      createdAt: rawMsg.createdAt || new Date().toISOString(),
    },
  };

  state.timeline.push(entry);
  state.timelineIndex.set(key, entry);

  if (render) {
    removeWelcomeBannerIfPresent();
    appendTimelineEntryToDom(entry);
    maybeAutoScroll();
  }
  return entry;
}

function upsertRelayHandoff(payload, { render = true } = {}) {
  const id = payload.id || `relay_${payload.from}_${payload.to}_${payload.turn}_${Date.now()}`;
  const key = `relay:${id}`;
  if (state.timelineIndex.has(key)) return state.timelineIndex.get(key);

  const entry = {
    key,
    type: 'relay',
    id,
    data: {
      id,
      from: payload.from || 'agy',
      to: payload.to || 'codex',
      turn: payload.turn ?? 1,
      maxTurns: payload.maxTurns ?? state.activeRoom?.maxRelayTurns ?? 6,
      createdAt: payload.createdAt || new Date().toISOString(),
    },
  };
  state.timeline.push(entry);
  state.timelineIndex.set(key, entry);

  if (render) {
    removeWelcomeBannerIfPresent();
    appendTimelineEntryToDom(entry);
    maybeAutoScroll();
  }
  return entry;
}

function upsertApproval(payload, { render = true } = {}) {
  const approvalId = payload.approvalId || payload.id;
  if (!approvalId) return;
  const key = `approval:${approvalId}`;

  const normalized = {
    approvalId,
    turnId: payload.turnId || null,
    agent: payload.agent || 'codex',
    kind: payload.kind || 'command',
    title: payload.title || '请求执行高权限操作',
    command: payload.command || '',
    paths: Array.isArray(payload.paths) ? payload.paths : [],
    detail: payload.detail || '',
    decision: payload.decision || null,
    createdAt: payload.createdAt || new Date().toISOString(),
  };

  state.pendingApprovals.set(approvalId, normalized);
  let entry = state.timelineIndex.get(key);
  if (entry) {
    entry.data = { ...entry.data, ...normalized };
    if (render) {
      const el = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(key)}"]`);
      if (el) el.replaceWith(createTimelineNode(entry));
    }
    return;
  }

  entry = { key, type: 'approval', id: approvalId, data: normalized };
  state.timeline.push(entry);
  state.timelineIndex.set(key, entry);

  if (render) {
    removeWelcomeBannerIfPresent();
    appendTimelineEntryToDom(entry);
    maybeAutoScroll();
  }
}

function resolveApproval(payload) {
  const approvalId = payload.approvalId || payload.id;
  if (!approvalId) return;
  const key = `approval:${approvalId}`;
  const entry = state.timelineIndex.get(key);
  state.pendingApprovals.delete(approvalId);
  if (entry) {
    entry.data.decision = payload.decision || 'allow';
    entry.data.resolvedAt = payload.resolvedAt || new Date().toISOString();
    const el = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(key)}"]`);
    if (el) el.replaceWith(createTimelineNode(entry));
  }
}

function removeWelcomeBannerIfPresent() {
  const banner = dom.chatStream.querySelector('.chat-welcome-banner');
  if (banner) banner.remove();
}

async function loadEarlierMessages(trigger) {
  if (state.historyRequest) return;
  const { activeRoomId: roomId, roomEpoch } = state;
  const gaps = state.roomHistoryCache.get(roomId)?.gaps || new Map();
  const gap = trigger.dataset.gap;
  const historyCursor = gap ? gaps.get(gap) : state.historyCursor;
  if (!historyCursor) return;
  const el = dom.chatStream;
  state.historyRequest = { roomEpoch };
  trigger.disabled = true;
  try {
    const page = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/messages?beforeOffset=${historyCursor}&limit=50`);
    if (roomEpoch !== state.roomEpoch || page.roomId !== roomId) return;
    const height = el.scrollHeight;
    const view = readView(el);
    const after = state.timeline;
    const index = gap ? after.findIndex(entry => entry.id === gap) : 0;
    if (index < 0) return;
    const overlap = gap ? page.messages.findIndex(m => m.id === after[index - 1]?.id) : -1;
    state.timeline = [];
    for (const message of page.messages.slice(overlap + 1)) {
      const prefix = message.kind === 'relay_handoff' ? 'relay:' : 'msg:';
      if (!state.timelineIndex.has(prefix + message.id)) addOrUpdateMessageFromPayload(message, { render: false });
    }
    const before = state.timeline;
    state.timeline = after;
    state.timeline.splice(index, 0, ...before);
    if (gap) {
      gaps.delete(gap);
      if (overlap < 0 && page.hasMoreMessages && before.length) gaps.set(before[0].id, page.historyCursor);
    } else {
      state.hasMoreMessages = page.hasMoreMessages;
      state.historyCursor = page.historyCursor;
    }
    const olderMessages = state.timeline.filter(e => !e.streaming && (e.type === 'message' || e.type === 'relay'))
      .map(e => e.type === 'relay' ? { ...e.data, kind: 'relay_handoff' } : e.data);
    rememberPage(roomId, { olderMessages, cursor: state.historyCursor, hasMore: state.hasMoreMessages, gaps });
    const button = gap ? el.querySelector(`[data-gap="${CSS.escape(gap)}"]`) : el.querySelector('[data-load-earlier]:not([data-gap])');
    button.after(...before.map(createHistoryNode));
    if (gap && gaps.has(before[0]?.id)) button.dataset.gap = before[0].id;
    else if (gap || !state.hasMoreMessages) button.remove();
    el.scrollTop = view.scrollTop + el.scrollHeight - height;
    if (view.anchorMessageId) restoreView(el, { ...view, atBottom: false });
    state.autoScrollSticky = isNearBottom();
    dom.btnScrollBottom.classList.toggle('hidden', state.autoScrollSticky);
  } catch (error) {
    if (roomEpoch === state.roomEpoch) showToast('加载历史失败，' + error.message, 'error');
  } finally {
    if (roomEpoch === state.roomEpoch) {
      state.historyRequest = null;
      for (const button of el.querySelectorAll('[data-load-earlier]')) button.disabled = false;
    }
  }
}

function renderFullTimeline() {
  dom.chatStream.innerHTML = '';
  if (state.hasMoreMessages) {
    dom.chatStream.innerHTML = `<button type="button" class="history-more" data-load-earlier ${state.historyRequest ? 'disabled' : ''}>↑ 加载更早消息</button>`;
  }
  if (state.timeline.length === 0) {
    const room = state.activeRoom;
    const modeLabel =
      room?.roleMode === 'dual-write'
        ? '回合制双写模式（当前发言方独占写入权）'
        : '黄金分工模式（Antigravity 规划审阅 · Codex 实现测试）';
    dom.chatStream.innerHTML = `
      <div class="chat-welcome-banner">
        <h4>✦ 协作室已就绪 — ${escapeHtml(room?.name || '')}</h4>
        <p>当前为 <strong>${escapeHtml(modeLabel)}</strong>。<br/>
        在下方选择 <code>✦ 自动协同</code>、<code>@Antigravity</code>、<code>@Codex</code> 或 <code>@双方</code> 发送首个任务，双方将在对话流中通过显式 <code>@</code> 自动接力协作。</p>
      </div>
    `;
    return;
  }

  const frag = document.createDocumentFragment();
  const gaps = state.roomHistoryCache.get(state.activeRoomId)?.gaps;
  for (const entry of state.timeline) {
    if (gaps?.has(entry.id)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'history-more';
      button.dataset.loadEarlier = '';
      button.dataset.gap = entry.id;
      button.disabled = !!state.historyRequest;
      button.textContent = '↑ 加载中间消息';
      frag.appendChild(button);
    }
    frag.appendChild(createHistoryNode(entry));
  }
  dom.chatStream.appendChild(frag);
  syncLatestHumanActions();
}

function appendTimelineEntryToDom(entry) {
  dom.chatStream.appendChild(createTimelineNode(entry));
  syncLatestHumanActions();
}

function syncLatestHumanActions() {
  dom.chatStream.querySelectorAll('.msg-human-actions').forEach((el) => el.remove());
  let latestEntry = null;
  for (let i = state.timeline.length - 1; i >= 0; i -= 1) {
    const entry = state.timeline[i];
    const m = entry?.data;
    if (
      entry?.type === 'message'
      && m?.sender === 'human'
      && (!m.kind || m.kind === 'chat')
      && !m.meta?.mirrored
      && ((m.text || '').trim() || (m.attachments || []).length > 0)
    ) {
      latestEntry = entry;
      break;
    }
  }
  if (!latestEntry) return;
  const card = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(latestEntry.key)}"]`);
  const header = card?.querySelector('.msg-header');
  const timeEl = header?.querySelector('.msg-time');
  if (!header || !timeEl) return;

  const actions = document.createElement('span');
  actions.className = 'msg-human-actions';

  const resendBtn = document.createElement('button');
  resendBtn.type = 'button';
  resendBtn.className = 'msg-action-btn';
  resendBtn.dataset.resendMsg = latestEntry.id;
  resendBtn.title = '按原内容与目标一键重发';
  resendBtn.textContent = '重发';

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'msg-action-btn';
  editBtn.dataset.editMsg = latestEntry.id;
  editBtn.title = '回填到输入框修改后重新发送';
  editBtn.textContent = '修改';

  actions.append(resendBtn, editBtn);
  header.insertBefore(actions, timeEl);
}

function createHistoryNode(entry) {
  const node = createTimelineNode(entry);
  node.classList.add('history-entry');
  return node;
}

function createTimelineNode(entry) {
  if (entry.type === 'relay') return buildRelayNode(entry);
  if (entry.type === 'approval') return buildApprovalNode(entry);
  if (entry.type === 'error') return buildErrorNode(entry);
  return buildMessageNode(entry);
}

function buildMessageNode(entry) {
  const m = entry.data;
  const sender = m.sender || 'system';
  const card = document.createElement('article');
  card.className = `msg-card sender-${sender} kind-${m.kind || 'chat'}`;
  card.dataset.entryKey = entry.key;
  card.dataset.messageId = entry.id;

  const avatarChar =
    sender === 'agy' ? 'A' : sender === 'codex' ? 'C' : sender === 'human' ? '你' : '✦';
  const roleLabel = roleDisplayLabel(m.role);
  const roleClass =
    m.role === 'planner'
      ? 'role-planner'
      : m.role === 'implementer'
        ? 'role-implementer'
        : 'role-target';
  const targetBadge =
    sender === 'human' && m.target
      ? `<span class="role-tag role-target">${escapeHtml(targetDisplayLabel(m.target))}</span>`
      : '';
  const syncBadge =
    m.kind === 'sync' ? '<span class="role-tag role-planner">工作区同步</span>' : '';

  card.innerHTML = `
    <div class="msg-header">
      <span class="sender-badge">
        <span class="sender-avatar">${sender === 'human' ? '<svg class="ui-icon" aria-hidden="true"><use href="#ui-person"/></svg>' : avatarChar}</span>
        <span>${escapeHtml(agentDisplayName(sender))}</span>
      </span>
      ${roleLabel ? `<span class="role-tag ${roleClass}">${escapeHtml(roleLabel)}</span>` : ''}
      ${targetBadge}
      ${syncBadge}
      <span class="streaming-tag${entry.streaming ? '' : ' hidden'}">
        <span class="mini-spinner"></span>生成中
      </span>
      <span class="aborted-tag${m.aborted ? '' : ' hidden'}">已中断</span>
      <time class="msg-time">${escapeHtml(formatTime(m.createdAt))}</time>
    </div>
    <div class="capsules-stack"></div>
    <div class="msg-content"></div>
  `;

  const stack = card.querySelector('.capsules-stack');
  if (m.thought) {
    stack.appendChild(createThoughtCapsuleElement(m.thought, entry.streaming && !m.text));
  }
  if (Array.isArray(m.tools)) {
    for (const tool of m.tools) {
      stack.appendChild(createToolCapsuleElement(tool));
    }
  }
  if (stack.childElementCount === 0) {
    stack.classList.add('hidden');
  }

  const contentEl = card.querySelector('.msg-content');
  renderMessageBodyHtml(contentEl, m.text, entry.streaming);
  renderMessageAttachments(card, m);

  return card;
}

function renderMessageBodyHtml(contentEl, text, streaming) {
  if (!text) {
    contentEl.innerHTML = streaming
      ? '<span class="streaming-cursor" aria-label="输入中"></span>'
      : '';
    return;
  }
  const html = renderMarkdown(text);
  contentEl.innerHTML = streaming ? `${html}<span class="streaming-cursor"></span>` : html;
}

function createThoughtCapsuleElement(thoughtText, isRunning) {
  const details = document.createElement('details');
  details.className = 'capsule capsule-thought';
  const charCount = thoughtText.length;
  details.innerHTML = `
    <summary>
      <span class="capsule-chevron">▶</span>
      ${isRunning ? '<span class="mini-spinner"></span>' : '<span><svg class="ui-icon" aria-hidden="true"><use href="#ui-thought"/></svg></span>'}
      <span class="capsule-title">思考过程 (${charCount} 字符)</span>
      <span class="capsule-status ${isRunning ? 'running' : 'done'}">${isRunning ? '思考中' : '已折叠'}</span>
    </summary>
    <div class="capsule-body">${escapeHtml(thoughtText)}</div>
  `;
  return details;
}

function createToolCapsuleElement(tool) {
  const details = document.createElement('details');
  details.className = 'capsule capsule-tool';
  details.dataset.toolId = tool.toolId;

  const isRunning = tool.status === 'running';
  const isError = tool.status === 'error';
  const statusText = isRunning ? '执行中' : isError ? '失败' : '完成';
  const statusIcon = isRunning
    ? '<span class="mini-spinner"></span>'
    : isError
      ? '<span>✕</span>'
      : '<span><svg class="ui-icon" aria-hidden="true"><use href="#ui-tool"/></svg></span>';

  const summaryLine = tool.summary || tool.name || '工具调用';
  const detailText =
    typeof tool.detail === 'string'
      ? tool.detail
      : tool.detail
        ? JSON.stringify(tool.detail, null, 2)
        : '无附加输出';

  details.innerHTML = `
    <summary>
      <span class="capsule-chevron">▶</span>
      ${statusIcon}
      <span class="capsule-title">${escapeHtml(summaryLine)}</span>
      <span class="capsule-status ${escapeHtml(tool.status || 'done')}">${statusText}</span>
    </summary>
    <div class="capsule-body">${escapeHtml(detailText)}</div>
  `;
  return details;
}

function updateThoughtCapsuleInDom(entry) {
  const card = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(entry.key)}"]`);
  if (!card) return;
  const stack = card.querySelector('.capsules-stack');
  stack.classList.remove('hidden');

  let capsule = stack.querySelector('.capsule-thought');
  const thought = entry.data.thought || '';
  if (!capsule) {
    capsule = createThoughtCapsuleElement(thought, entry.streaming);
    stack.prepend(capsule);
    return;
  }
  const titleEl = capsule.querySelector('.capsule-title');
  const bodyEl = capsule.querySelector('.capsule-body');
  if (titleEl) titleEl.textContent = `思考过程 (${thought.length} 字符)`;
  if (bodyEl) bodyEl.textContent = thought;
}

function updateToolCapsuleInDom(entry, tool) {
  const card = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(entry.key)}"]`);
  if (!card) return;
  const stack = card.querySelector('.capsules-stack');
  stack.classList.remove('hidden');

  const existing = stack.querySelector(
    `.capsule-tool[data-tool-id="${CSS.escape(tool.toolId)}"]`
  );
  const wasOpen = existing ? existing.open : false;
  const nextEl = createToolCapsuleElement(tool);
  nextEl.open = wasOpen;

  if (existing) {
    existing.replaceWith(nextEl);
  } else {
    stack.appendChild(nextEl);
  }
}

function scheduleMessageBodyRender(entryKey) {
  state.pendingRenderIds.add(entryKey);
  if (state.rafScheduled) return;
  state.rafScheduled = true;

  requestAnimationFrame(() => {
    state.rafScheduled = false;
    for (const key of state.pendingRenderIds) {
      const entry = state.timelineIndex.get(key);
      if (!entry) continue;
      const card = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(key)}"]`);
      if (!card) continue;
      const contentEl = card.querySelector('.msg-content');
      if (contentEl) {
        renderMessageBodyHtml(contentEl, entry.data.text, entry.streaming);
      }
    }
    state.pendingRenderIds.clear();
    maybeAutoScroll();
  });
}

function updateMessageCardComplete(entry) {
  const card = dom.chatStream.querySelector(`[data-entry-key="${CSS.escape(entry.key)}"]`);
  if (!card) {
    appendTimelineEntryToDom(entry);
    return;
  }

  const streamingTag = card.querySelector('.streaming-tag');
  renderMessageAttachments(card, entry.data);
  if (streamingTag) streamingTag.classList.toggle('hidden', !entry.streaming);

  const abortedTag = card.querySelector('.aborted-tag');
  if (abortedTag) abortedTag.classList.toggle('hidden', !entry.data.aborted);

  const thoughtCap = card.querySelector('.capsule-thought');
  if (thoughtCap && !entry.streaming) {
    const statusEl = thoughtCap.querySelector('.capsule-status');
    if (statusEl) {
      statusEl.className = 'capsule-status done';
      statusEl.textContent = '已折叠';
    }
    const spinner = thoughtCap.querySelector('.mini-spinner');
    if (spinner) spinner.outerHTML = '<span><svg class="ui-icon" aria-hidden="true"><use href="#ui-thought"/></svg></span>';
  }

  const contentEl = card.querySelector('.msg-content');
  if (contentEl) {
    renderMessageBodyHtml(contentEl, entry.data.text, entry.streaming);
  }
}

function buildRelayNode(entry) {
  const r = entry.data;
  const from = r.from === 'codex' ? 'codex' : 'agy';
  const to = r.to === 'agy' ? 'agy' : 'codex';
  const dirClass = from === 'agy' ? 'dir-agy-to-codex' : 'dir-codex-to-agy';

  const div = document.createElement('div');
  div.className = `relay-handoff ${dirClass}`;
  div.dataset.messageId = entry.id;
  div.dataset.entryKey = entry.key;
  div.innerHTML = `
    <span class="relay-rail" aria-hidden="true"></span>
    <div class="relay-pill">
      <span class="relay-from-${from}">${escapeHtml(agentDisplayName(from))}</span>
      <span class="relay-beam-glyph" aria-hidden="true">✦</span>
      <span class="relay-to-${to}">${escapeHtml(agentDisplayName(to))}</span>
      <span class="relay-turn-meta">第 ${escapeHtml(String(r.turn))}/${escapeHtml(String(r.maxTurns))} 轮接力</span>
    </div>
    <span class="relay-rail" aria-hidden="true"></span>
  `;
  return div;
}

function buildApprovalNode(entry) {
  const ap = entry.data;
  const resolved = Boolean(ap.decision);
  const card = document.createElement('div');
  card.className = `approval-card${resolved ? ` resolved resolved-${ap.decision}` : ''}`;
  card.dataset.entryKey = entry.key;

  const pathsHtml =
    Array.isArray(ap.paths) && ap.paths.length > 0
      ? `<div class="approval-paths">${ap.paths
          .map((p) => `<span class="approval-path-chip">${escapeHtml(p)}</span>`)
          .join('')}</div>`
      : '';

  const actionsHtml = resolved
    ? `<span class="approval-resolved-pill ${escapeHtml(ap.decision)}">${
        ap.decision === 'allow' ? '✓ 已允许本次操作' : '✕ 已拒绝操作'
      }</span>`
    : `
      <button type="button" class="btn-approve-allow" data-action="approve" data-approval-id="${escapeHtml(ap.approvalId)}" data-decision="allow">✓ 允许本次</button>
      <button type="button" class="btn-approve-deny" data-action="approve" data-approval-id="${escapeHtml(ap.approvalId)}" data-decision="deny">✕ 拒绝</button>
    `;

  card.innerHTML = `
    <div class="approval-header">
      <span class="approval-badge"><svg class="ui-icon" aria-hidden="true"><use href="#ui-shield"/></svg> 操作审批请求</span>
      <span class="approval-agent ${escapeHtml(ap.agent)}">${escapeHtml(agentDisplayName(ap.agent))}</span>
      <span class="approval-kind">${escapeHtml(ap.kind || 'action')}</span>
      <time class="msg-time">${escapeHtml(formatTime(ap.createdAt))}</time>
    </div>
    <div class="approval-title">${escapeHtml(ap.title || '请求执行受限操作')}</div>
    ${ap.command ? `<pre class="approval-code">${escapeHtml(ap.command)}</pre>` : ''}
    ${pathsHtml}
    ${ap.detail ? `<div class="approval-detail">${escapeHtml(ap.detail)}</div>` : ''}
    <div class="approval-actions">${actionsHtml}</div>
  `;
  return card;
}

function buildErrorNode(entry) {
  const e = entry.data;
  const card = document.createElement('div');
  card.className = 'msg-card kind-error';
  card.dataset.entryKey = entry.key;
  card.innerHTML = `
    <div class="msg-header">
      <span class="sender-badge" style="color:#fda4af"><svg class="ui-icon" aria-hidden="true"><use href="#ui-shield"/></svg> 错误提示${e.agent ? ` · ${escapeHtml(agentDisplayName(e.agent))}` : ''}</span>
      <time class="msg-time">${escapeHtml(formatTime(e.createdAt))}</time>
    </div>
    <div class="msg-content">${escapeHtml(e.message || '未知错误')}</div>
  `;
  return card;
}

// ============================================================================
// Smart Auto-Scroll
// ============================================================================

function isNearBottom() {
  const el = dom.chatStream;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

function maybeAutoScroll() {
  if (state.autoScrollSticky) {
    dom.chatStream.scrollTop = dom.chatStream.scrollHeight;
  } else {
    dom.btnScrollBottom.classList.remove('hidden');
  }
}

function scrollToBottom(instant = false) {
  state.autoScrollSticky = true;
  dom.btnScrollBottom.classList.add('hidden');
  if (instant) {
    dom.chatStream.scrollTop = dom.chatStream.scrollHeight;
  } else {
    dom.chatStream.scrollTo({ top: dom.chatStream.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
}

// ============================================================================
// Diff Drawer & Solo Sync
// ============================================================================

async function loadDiff(roomId = state.activeRoomId) {
  if (!roomId) return;
  try {
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/diff`);
    if (state.activeRoomId !== roomId) return;
    state.diff = data;
    renderDiffDrawer();
  } catch (err) {
    dom.diffSummary.textContent = `加载改动失败：${err.message}`;
  }
}

function renderDiffDrawer() {
  const diff = state.diff;
  if (!state.activeRoom || !diff) {
    dom.diffBranchBadge.textContent = '—';
    dom.diffBranchBadge.className = 'branch-badge non-git';
    dom.diffSummary.textContent = state.activeRoom ? '正在检测工作区改动…' : '未选择房间';
    dom.diffCountBadge.textContent = '0';
    dom.diffCountBadge.classList.remove('has-changes');
    dom.tabCountDiff.textContent = '0';
    dom.webDiffBatchBar?.classList.add('hidden');
    dom.webDiffRangeHint?.classList.add('hidden');
    dom.diffFiles.innerHTML = '<div class="diff-empty-state">暂无工作区文件改动</div>';
    return;
  }

  if (diff.isGit) {
    dom.diffBranchBadge.textContent = `⎇ ${diff.branch || 'HEAD'}`;
    dom.diffBranchBadge.className = 'branch-badge';
  } else {
    dom.diffBranchBadge.textContent = '非 Git 目录';
    dom.diffBranchBadge.className = 'branch-badge non-git';
  }

  const files = Array.isArray(diff.files) ? diff.files : [];
  const notes = state.diffComments;
  state.diffParsedByPath.clear();
  for (const f of files) {
    state.diffParsedByPath.set(f.path, parseUnifiedDiff(f.diff || ''));
  }

  dom.diffCountBadge.textContent = notes.length > 0 ? `${files.length}·${notes.length}` : String(files.length);
  dom.diffCountBadge.classList.toggle('has-changes', files.length > 0 || notes.length > 0);
  dom.tabCountDiff.textContent = String(files.length);
  dom.diffSummary.textContent =
    diff.summary || (files.length > 0 ? `共 ${files.length} 个文件存在改动（点击代码行可逐行批注）` : '工作区干净，暂无未提交改动');

  dom.webDiffRangeHint?.classList.toggle('hidden', !state.diffEditor?.pickingEnd);
  if (dom.webDiffBatchBar) {
    dom.webDiffBatchBar.classList.toggle('hidden', notes.length === 0);
    dom.webDiffBatchTitle.textContent = `待发送行级批注 (${notes.length})`;
    dom.webDiffBatchChips.innerHTML = notes.map((c) => `
      <span class="web-diff-chip">
        <span>${escapeHtml(c.path)} ${escapeHtml(formatLineRef(c))}</span>
        <button type="button" data-web-del-note="${escapeHtml(c.id)}" title="移除此批注">×</button>
      </span>
    `).join('');
    dom.btnWebDiffSteer?.classList.toggle('hidden', !isAgentBusy());
  }

  if (files.length === 0) {
    dom.diffFiles.innerHTML = '<div class="diff-empty-state">工作区干净，暂无改动文件</div>';
    return;
  }

  const ed = state.diffEditor;
  dom.diffFiles.innerHTML = files
    .map((f, fIdx) => {
      const statusChar = String(f.status || 'M').trim().charAt(0).toUpperCase() || 'M';
      const statusClass = ['M', 'A', 'D', 'R'].includes(statusChar) ? `status-${statusChar}` : 'status-U';
      const addStr = Number(f.additions) > 0 ? `<span class="stat-add">+${f.additions}</span>` : '';
      const delStr = Number(f.deletions) > 0 ? `<span class="stat-del">-${f.deletions}</span>` : '';
      const parsed = state.diffParsedByPath.get(f.path) || parseUnifiedDiff(f.diff || '');
      const fileNotes = notes.filter((n) => n.path === f.path);

      let bodyHtml = '';
      if (!parsed.hunks.length) {
        bodyHtml = `<div class="web-diff-notice">${escapeHtml(parsed.noticeText || f.diff || '(无可展示文本差异)')}</div>`;
      } else {
        const parts = [];
        for (const h of parsed.hunks) {
          parts.push(`<div class="web-diff-hunk">${escapeHtml(h.header)}</div>`);
          for (const ln of h.lines) {
            if (ln.type === 'noeol') continue;
            const side = ln.type === 'del' ? 'old' : 'new';
            const lineNum = side === 'old' ? ln.oldLine : ln.newLine;
            const inRange = ed && ed.path === f.path
              && ln.index >= Math.min(ed.startIndex, ed.endIndex)
              && ln.index <= Math.max(ed.startIndex, ed.endIndex);
            const prefix = ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' ';
            parts.push(`
              <div class="web-diff-row ${escapeHtml(ln.type)}${inRange ? ' selected-range' : ''}" data-wdiff-path="${escapeHtml(f.path)}" data-wdiff-idx="${ln.index}" data-wdiff-side="${side}" data-wdiff-line="${lineNum}">
                <span class="web-diff-ln">${ln.oldLine ?? ''}</span>
                <span class="web-diff-ln">${ln.newLine ?? ''}</span>
                <button type="button" class="web-diff-plus" title="在此行添加批注">+</button>
                <span class="web-diff-code">${escapeHtml(prefix + ln.content)}</span>
              </div>
            `);
            for (const saved of fileNotes.filter((n) => n.endIndex === ln.index)) {
              parts.push(`
                <div class="web-diff-saved">
                  <div class="web-diff-head-row">
                    <strong style="color:var(--agy-gold);font-family:var(--font-mono);font-size:11px">${escapeHtml(formatLineRef(saved))}</strong>
                    <span style="display:flex;gap:5px">
                      <button type="button" class="hub-mini-btn" data-web-edit-note="${escapeHtml(saved.id)}">编辑</button>
                      <button type="button" class="hub-mini-btn danger" data-web-del-note="${escapeHtml(saved.id)}">删除</button>
                    </span>
                  </div>
                  <div style="white-space:pre-wrap">${escapeHtml(saved.body)}</div>
                </div>
              `);
            }
            if (ed && ed.path === f.path && Math.max(ed.startIndex, ed.endIndex) === ln.index) {
              parts.push(`
                <div class="web-diff-editor">
                  <div class="web-diff-head-row">
                    <strong style="color:var(--agy-cyan);font-family:var(--font-mono);font-size:11px">${escapeHtml(formatLineRef(ed))}</strong>
                    <button type="button" class="hub-mini-btn" data-web-pick-end="1">${ed.pickingEnd ? '请点目标结束行…' : '↔ 选终点行'}</button>
                  </div>
                  <textarea id="web-diff-inline-ta" rows="2" placeholder="输入对这几行代码的修改意见（Ctrl+Enter 保存）…">${escapeHtml(ed.body || '')}</textarea>
                  <div style="display:flex;justify-content:flex-end;gap:6px">
                    <button type="button" class="hub-mini-btn" data-web-cancel-ed="1">取消</button>
                    <button type="button" class="btn-primary btn-sm-web" data-web-save-ed="1">加入批注</button>
                  </div>
                </div>
              `);
            }
          }
        }
        bodyHtml = parts.join('');
      }

      const openAttr = (fIdx < 2 || fileNotes.length > 0 || ed?.path === f.path) ? ' open' : '';
      return `
        <details class="diff-file-card"${openAttr}>
          <summary title="${escapeHtml(f.path)}">
            <span class="file-status-badge ${statusClass}">${escapeHtml(statusChar)}</span>
            <span class="diff-file-path">${escapeHtml(f.path)}</span>
            <span class="diff-file-stats">${addStr}${delStr}${fileNotes.length ? `<span class="mini-tag" style="margin-left:4px">${fileNotes.length}批注</span>` : ''}</span>
          </summary>
          <div class="diff-viewer">${bodyHtml}</div>
        </details>
      `;
    })
    .join('');
}

function saveWebDiffEditor() {
  const ed = state.diffEditor;
  if (!ed) return false;
  const ta = document.getElementById('web-diff-inline-ta');
  const body = (ta ? ta.value : ed.body || '').trim();
  if (!body) {
    showToast('请先填写批注内容', 'warn', 2200);
    ta?.focus();
    return false;
  }
  const parsed = state.diffParsedByPath.get(ed.path);
  const snippet = parsed ? extractSnippetFromParsed(parsed, { startIndex: ed.startIndex, endIndex: ed.endIndex }) : '';
  const item = {
    id: ed.id || ('wdn_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
    path: ed.path,
    side: ed.side,
    startLine: Math.min(ed.startLine, ed.endLine),
    endLine: Math.max(ed.startLine, ed.endLine),
    startIndex: Math.min(ed.startIndex, ed.endIndex),
    endIndex: Math.max(ed.startIndex, ed.endIndex),
    snippet,
    body,
  };
  const idx = state.diffComments.findIndex((c) => c.id === item.id);
  if (idx >= 0) state.diffComments[idx] = item;
  else state.diffComments.push(item);
  state.diffEditor = null;
  renderDiffDrawer();
  return true;
}

async function dispatchWebDiffReview(mode = 'queue') {
  if (state.diffEditor) {
    const ta = document.getElementById('web-diff-inline-ta');
    if (ta && ta.value.trim()) {
      if (!saveWebDiffEditor()) return;
    }
  }
  if (!state.diffComments.length || !state.activeRoomId) {
    showToast('请先点击代码行添加至少 1 条批注', 'warn', 2500);
    return;
  }
  const target = dom.webDiffTarget?.value || 'codex';
  const summaryNote = dom.webDiffNote?.value || '';
  const text = formatDiffReviewPrompt({
    comments: state.diffComments,
    summaryNote,
    language: state.activeRoom?.language || 'zh',
  });
  const ok = await sendMessage(mode, { text, target, images: [] });
  if (ok) {
    state.diffComments = [];
    state.diffEditor = null;
    if (dom.webDiffNote) dom.webDiffNote.value = '';
    if (window.innerWidth <= 1080) {
      state.drawerOpen = false;
      renderTopBar();
    }
    renderDiffDrawer();
    showToast(mode === 'interrupt' ? '已打断当前执行并发送行级批注' : '已将 Diff 行级批注一键打回修改', 'success', 2600);
  }
}

async function loadDrawerData(roomId = state.activeRoomId) {
  if (!roomId) return;
  await Promise.all([loadDiff(roomId), loadLedger(roomId), loadJobs(roomId), loadLeases(roomId)]);
}

function switchDrawerTab(tab) {
  if (!['diff', 'ledger', 'jobs'].includes(tab)) return;
  state.drawerTab = tab;
  dom.drawerTabs.querySelectorAll('[data-drawer-tab]').forEach((btn) => {
    const active = btn.dataset.drawerTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  dom.drawerPanelDiff.classList.toggle('hidden', tab !== 'diff');
  dom.drawerPanelLedger.classList.toggle('hidden', tab !== 'ledger');
  dom.drawerPanelJobs.classList.toggle('hidden', tab !== 'jobs');
}

async function loadLedger(roomId = state.activeRoomId) {
  if (!roomId) return;
  try {
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/ledger`);
    if (state.activeRoomId !== roomId) return;
    state.ledger = data.ledger || null;
    renderLedgerPanel();
  } catch {
    // Non-fatal if endpoint unavailable
  }
}

async function loadJobs(roomId = state.activeRoomId) {
  if (!roomId) return;
  try {
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/jobs`);
    if (state.activeRoomId !== roomId) return;
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderJobsLeasesPanel();
  } catch {
    // Non-fatal
  }
}

async function loadLeases(roomId = state.activeRoomId) {
  if (!roomId) return;
  try {
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/leases`);
    if (state.activeRoomId !== roomId) return;
    state.leases = Array.isArray(data.leases) ? data.leases : [];
    renderJobsLeasesPanel();
  } catch {
    // Non-fatal
  }
}

function formatLeaseRemaining(expiresAt) {
  if (!expiresAt) return '';
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(diffMs)) return '';
  if (diffMs <= 0) return '即将过期';
  return `剩余 ${Math.ceil(diffMs / 60000)}m`;
}

function renderLedgerPanel() {
  const ledger = state.ledger;
  if (!state.activeRoom || !ledger) {
    dom.tabCountLedger.textContent = '0';
    dom.ledgerContent.innerHTML =
      '<div class="diff-empty-state">选择房间后将展示共享决策、任务与交接记录</div>';
    return;
  }

  const decisions = Array.isArray(ledger.decisions) ? ledger.decisions : [];
  const tasks = Array.isArray(ledger.tasks) ? ledger.tasks : [];
  const handoffs = Array.isArray(ledger.handoffs) ? ledger.handoffs : [];
  const total = decisions.length + tasks.length + handoffs.length;
  dom.tabCountLedger.textContent = String(total);

  if (total === 0) {
    dom.ledgerContent.innerHTML =
      '<div class="diff-empty-state">尚无共享决策、任务或交接记录<br/>点击上方「+ 记录交接 / 决策」或通过 MCP 工具写入</div>';
    return;
  }

  const sections = [];

  if (decisions.length > 0) {
    sections.push(`
      <div class="drawer-sub-section">
        <div class="drawer-sub-header">
          <span>✦ 架构与契约决策</span>
          <span class="drawer-sub-count">${decisions.length}</span>
        </div>
        <div class="drawer-cards-list">
          ${decisions
            .slice(-8)
            .reverse()
            .map(
              (d) => `
              <div class="hub-card">
                <div class="hub-card-top">
                  <span class="hub-badge agent-${escapeHtml(d.author || 'system')}">${escapeHtml(agentDisplayName(d.author))}</span>
                  <span class="hub-time">${escapeHtml(formatTime(d.createdAt))}</span>
                </div>
                <div class="hub-title">${escapeHtml(d.title || '决策')}</div>
                ${d.summary ? `<div class="hub-text">${escapeHtml(d.summary)}</div>` : ''}
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    `);
  }

  if (tasks.length > 0) {
    sections.push(`
      <div class="drawer-sub-section">
        <div class="drawer-sub-header">
          <span>☑ 协同任务清单</span>
          <span class="drawer-sub-count">${tasks.length}</span>
        </div>
        <div class="drawer-cards-list">
          ${tasks
            .map(
              (t) => `
              <div class="hub-card">
                <div class="hub-card-top">
                  <span class="hub-badge task-${escapeHtml(t.status || 'open')}">${escapeHtml(t.status || 'open')}</span>
                  ${t.owner ? `<span class="hub-badge agent-${escapeHtml(t.owner)}">${escapeHtml(agentDisplayName(t.owner))}</span>` : ''}
                  <span class="hub-time">${escapeHtml(formatTime(t.updatedAt || t.createdAt))}</span>
                </div>
                <div class="hub-title">${escapeHtml(t.title || t.id)}</div>
                ${t.evidence ? `<div class="hub-text">证据: ${escapeHtml(t.evidence)}</div>` : ''}
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    `);
  }

  if (handoffs.length > 0) {
    sections.push(`
      <div class="drawer-sub-section">
        <div class="drawer-sub-header">
          <span>⇄ 交接历史</span>
          <span class="drawer-sub-count">${handoffs.length}</span>
        </div>
        <div class="drawer-cards-list">
          ${handoffs
            .slice(-8)
            .reverse()
            .map((h) => {
              const files = Array.isArray(h.changedFiles) ? h.changedFiles : [];
              return `
                <div class="hub-card">
                  <div class="hub-card-top">
                    <span class="hub-badge agent-${escapeHtml(h.from || 'agy')}">${escapeHtml(agentDisplayName(h.from))}</span>
                    <span style="color:var(--agy-gold);font-size:11px">→</span>
                    <span class="hub-badge agent-${escapeHtml(h.to || 'codex')}">${escapeHtml(agentDisplayName(h.to))}</span>
                    <span class="hub-time">${escapeHtml(formatTime(h.createdAt))}</span>
                  </div>
                  <div class="hub-text">${escapeHtml(h.summary || '')}</div>
                  ${files.length ? `<div class="hub-chips">${files.map((f) => `<span class="hub-chip">${escapeHtml(f)}</span>`).join('')}</div>` : ''}
                  ${h.testEvidence ? `<div class="hub-text" style="color:var(--emerald)">✓ ${escapeHtml(h.testEvidence)}</div>` : ''}
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `);
  }

  dom.ledgerContent.innerHTML = sections.join('');
}

function renderJobsLeasesPanel() {
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const leases = Array.isArray(state.leases) ? state.leases : [];

  dom.tabCountJobs.textContent = String(jobs.length + leases.length);
  dom.jobsSubCount.textContent = String(jobs.length);
  dom.leasesSubCount.textContent = String(leases.length);

  if (jobs.length === 0) {
    dom.jobsList.innerHTML = '<div class="diff-empty-state">暂无后台委托任务</div>';
  } else {
    dom.jobsList.innerHTML = jobs
      .map((job) => {
        const isRunning = job.status === 'running';
        const files = Array.isArray(job.changedFiles) ? job.changedFiles : [];
        const outputText = job.error ? `错误: ${job.error}\n${job.output || ''}` : job.output || '';
        return `
          <div class="hub-card">
            <div class="hub-card-top">
              <span class="hub-badge agent-${escapeHtml(job.target || 'codex')}">${escapeHtml(agentDisplayName(job.target))}</span>
              <span class="hub-badge act-${escapeHtml(job.action || 'ask')}">${escapeHtml(job.action || 'ask')}</span>
              <span class="hub-badge st-${escapeHtml(job.status || 'running')}">
                ${isRunning ? '<span class="mini-spinner"></span>' : ''}${escapeHtml(job.status || 'running')}
              </span>
              <span class="hub-time">${escapeHtml(formatTime(job.startedAt || job.completedAt))}</span>
              ${
                isRunning
                  ? `<button type="button" class="hub-mini-btn danger" data-action="cancel-job" data-job-id="${escapeHtml(job.id)}">取消</button>`
                  : ''
              }
            </div>
            <div class="hub-title">${escapeHtml(job.prompt || job.id)}</div>
            ${files.length ? `<div class="hub-chips">${files.map((f) => `<span class="hub-chip">${escapeHtml(f)}</span>`).join('')}</div>` : ''}
            ${
              outputText
                ? `<details class="hub-output">
                    <summary>展开输出 (${outputText.length} 字符)</summary>
                    <pre>${escapeHtml(outputText)}</pre>
                  </details>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  if (leases.length === 0) {
    dom.leasesList.innerHTML = '<div class="diff-empty-state">当前无活跃文件租约</div>';
  } else {
    dom.leasesList.innerHTML = leases
      .map((lease) => {
        const patterns = Array.isArray(lease.patterns) ? lease.patterns : [];
        return `
          <div class="hub-card">
            <div class="hub-card-top">
              <span class="hub-badge agent-${escapeHtml(lease.agent || 'agy')}">${escapeHtml(agentDisplayName(lease.agent))}</span>
              <span class="hub-time">${escapeHtml(formatLeaseRemaining(lease.expiresAt))}</span>
              <button type="button" class="hub-mini-btn" data-action="release-lease" data-lease-id="${escapeHtml(lease.id)}">释放</button>
            </div>
            <div class="hub-chips">
              ${patterns.map((p) => `<span class="hub-chip">${escapeHtml(p)}</span>`).join('')}
            </div>
            ${lease.reason ? `<div class="hub-text">${escapeHtml(lease.reason)}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }
}

async function handleHandoffSubmit(ev) {
  ev.preventDefault();
  if (!state.activeRoomId) return;
  const fd = new FormData(dom.handoffMiniForm);
  const from = String(fd.get('from') || 'agy');
  const to = String(fd.get('to') || (from === 'agy' ? 'codex' : 'agy'));
  const summary = String(fd.get('summary') || '').trim();
  const decisionTitle = String(fd.get('decisionTitle') || '').trim();
  const testEvidence = String(fd.get('testEvidence') || '').trim();

  if (!summary) {
    showToast('请填写交接摘要', 'warn');
    return;
  }

  dom.btnHandoffSubmit.disabled = true;
  try {
    const body = { from, to, summary };
    if (testEvidence) body.testEvidence = testEvidence;
    if (decisionTitle) body.decision = { title: decisionTitle, summary };

    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(state.activeRoomId)}/handoffs`,
      { method: 'POST', body }
    );
    if (res?.ledger) {
      state.ledger = res.ledger;
      renderLedgerPanel();
    } else {
      await loadLedger(state.activeRoomId);
    }
    dom.handoffMiniForm.reset();
    dom.handoffCompose.open = false;
    showToast('已记录共享交接', 'success', 2200);
  } catch (err) {
    showToast(`记录交接失败：${err.message}`, 'error');
  } finally {
    dom.btnHandoffSubmit.disabled = false;
  }
}

async function handleCancelJob(jobId, btnEl) {
  if (!state.activeRoomId || !jobId) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(state.activeRoomId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' }
    );
    if (res?.job) {
      const idx = state.jobs.findIndex((j) => j.id === res.job.id);
      if (idx >= 0) state.jobs[idx] = res.job;
      renderJobsLeasesPanel();
    } else {
      await loadJobs(state.activeRoomId);
    }
    showToast('已取消后台任务', 'warn', 2200);
  } catch (err) {
    if (btnEl) btnEl.disabled = false;
    showToast(`取消任务失败：${err.message}`, 'error');
  }
}

async function handleReleaseLease(leaseId, btnEl) {
  if (!state.activeRoomId || !leaseId) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(state.activeRoomId)}/leases/${encodeURIComponent(leaseId)}`,
      { method: 'DELETE' }
    );
    if (Array.isArray(res?.leases)) {
      state.leases = res.leases;
      renderJobsLeasesPanel();
    } else {
      await loadLeases(state.activeRoomId);
    }
    showToast('已释放文件租约', 'info', 2000);
  } catch (err) {
    if (btnEl) btnEl.disabled = false;
    showToast(`释放租约失败：${err.message}`, 'error');
  }
}

async function handleSyncSolo() {
  if (!state.activeRoomId || state.syncing) return;
  state.syncing = true;
  dom.btnSyncSolo.disabled = true;
  try {
    const res = await apiFetch(`/api/rooms/${encodeURIComponent(state.activeRoomId)}/sync`, {
      method: 'POST',
    });
    if (res.changed) {
      showToast('已将外部单聊变更同步至协作室', 'success');
    } else {
      showToast(res.summary || '工作区无新增外部变更', 'info');
    }
    await loadDiff(state.activeRoomId);
  } catch (err) {
    showToast(`同步失败：${err.message}`, 'error');
  } finally {
    state.syncing = false;
    dom.btnSyncSolo.disabled = false;
  }
}

// ============================================================================
// User Actions: Room CRUD, Mode Switches, Send, Interrupt, Approval
// ============================================================================

async function patchActiveRoom(patch, successToast) {
  if (!state.activeRoomId) return;
  try {
    const res = await apiFetch(`/api/rooms/${encodeURIComponent(state.activeRoomId)}`, {
      method: 'PATCH',
      body: patch,
    });
    if (res.room) {
      upsertRoomInList(res.room);
      state.activeRoom = res.room;
      renderTopBar();
      renderRoomsList();
      renderContinuityCard();
    }
    if (successToast) showToast(successToast, 'success', 2200);
  } catch (err) {
    showToast(`更新配置失败：${err.message}`, 'error');
  }
}

function setComposerTarget(nextTarget) {
  const valid = ['auto', 'agy', 'codex', 'all'].includes(nextTarget) ? nextTarget : state.target;
  state.target = valid;
  dom.targetSelector.querySelectorAll('.target-pill').forEach((p) => {
    p.classList.toggle('active', p.dataset.target === state.target);
  });
}

async function resolveWebMessageImages(message) {
  const list = Array.isArray(message?.attachments) ? message.attachments : [];
  if (!list.length) return [];
  const roomId = message.roomId || state.activeRoomId;
  const resolved = [];
  for (const att of list.slice(0, 6)) {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(att.fileName || att.id)}`);
    if (!res.ok) throw new Error(`图片 ${att.name || att.id} 加载失败`);
    const blob = await res.blob();
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`图片 ${att.name || att.id} 读取失败`));
      reader.readAsDataURL(blob);
    });
    resolved.push({
      name: att.name || att.fileName || 'image.png',
      mimeType: att.mimeType || blob.type || 'image/png',
      dataUrl,
    });
  }
  return resolved;
}

async function sendMessage(mode = 'queue') {
  const override = arguments.length > 1 ? arguments[1] : null;
  const fromComposer = !override;
  if (fromComposer) await state.imageReadQueue;
  if (!state.activeRoomId || state.submitting) return false;
  const roomId = state.activeRoomId;
  const text = fromComposer ? dom.composerInput.value.trim() : String(override.text || '').trim();
  const images = fromComposer ? state.pendingImages : (Array.isArray(override.images) ? override.images : []);
  const target = fromComposer ? state.target : (override.target || state.target);
  if (!text && !images.length) return false;
  state.submitting = true;
  if (fromComposer) {
    state.pendingImages = [];
    renderPendingImages();
    dom.composerInput.value = '';
    autoGrowTextarea();
  }

  try {
    const res = await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      body: {
        text,
        images,
        target,
        mode,
      },
    });
    if (state.activeRoomId !== roomId) return true;
    if (res?.message) {
      addOrUpdateMessageFromPayload(res.message, { streaming: false, render: true });
    }
    scrollToBottom();
    return true;
  } catch (err) {
    if (fromComposer && state.activeRoomId === roomId) {
      dom.composerInput.value = [text, dom.composerInput.value].filter(Boolean).join('\n');
      state.pendingImages = [...images, ...state.pendingImages];
      renderPendingImages();
      autoGrowTextarea();
    }
    showToast(`发送失败：${err.message}`, 'error');
    return false;
  } finally {
    state.submitting = false;
  }
}

async function resendWebHumanMessage(messageId, btn) {
  const entry = state.timeline.find((e) => e.type === 'message' && e.id === messageId);
  const m = entry?.data;
  if (!m || state.submitting) return;
  const roomId = state.activeRoomId;
  if (btn) btn.disabled = true;
  try {
    const images = await resolveWebMessageImages(m);
    if (state.activeRoomId !== roomId) return;
    const rawTarget = m.meta?.targetMode || m.target;
    const target = ['auto', 'agy', 'codex', 'all'].includes(rawTarget) ? rawTarget : state.target;
    const ok = await sendMessage('queue', { text: (m.text || '').trim(), images, target });
    if (ok) showToast('已重新发送该指令', 'success', 2000);
  } catch (err) {
    showToast(`重发失败：${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function editWebHumanMessage(messageId, btn) {
  const entry = state.timeline.find((e) => e.type === 'message' && e.id === messageId);
  const m = entry?.data;
  if (!m) return;
  const roomId = state.activeRoomId;
  if (btn) btn.disabled = true;
  try {
    const images = await resolveWebMessageImages(m);
    if (state.activeRoomId !== roomId) return;
    setComposerTarget(m.meta?.targetMode || m.target);
    dom.composerInput.value = m.text || '';
    state.pendingImages = images;
    renderPendingImages();
    autoGrowTextarea();
    dom.composerInput.focus();
    const end = dom.composerInput.value.length;
    dom.composerInput.setSelectionRange(end, end);
    showToast('已载入到输入框，修改后可直接发送', 'success', 2200);
  } catch (err) {
    showToast(`载入修改失败：${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleInterrupt() {
  if (!state.activeRoomId) return;
  try {
    await apiFetch(`/api/rooms/${encodeURIComponent(state.activeRoomId)}/interrupt`, {
      method: 'POST',
    });
    showToast('已发送中断信号', 'warn', 2000);
  } catch (err) {
    showToast(`中断失败：${err.message}`, 'error');
  }
}

async function handleApprovalDecision(approvalId, decision, btnEl) {
  if (!state.activeRoomId || !approvalId) return;
  const actionsWrap = btnEl?.closest('.approval-actions');
  if (actionsWrap) {
    actionsWrap.querySelectorAll('button').forEach((b) => {
      b.disabled = true;
    });
  }
  try {
    await apiFetch(
      `/api/rooms/${encodeURIComponent(state.activeRoomId)}/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        body: { decision },
      }
    );
    resolveApproval({ approvalId, decision });
    showToast(decision === 'allow' ? '已允许本次操作' : '已拒绝该操作', 'info', 2200);
  } catch (err) {
    if (actionsWrap) {
      actionsWrap.querySelectorAll('button').forEach((b) => {
        b.disabled = false;
      });
    }
    showToast(`审批提交失败：${err.message}`, 'error');
  }
}

async function handleDeleteRoom(roomId) {
  const room = state.rooms.find((r) => r.id === roomId);
  const ok = window.confirm(
    `确认删除协作房间「${room?.name || roomId}」？\n（仅移除 Kilonova 房间记录，不会修改项目文件或原生 CLI 会话）`
  );
  if (!ok) return;

  try {
    await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
    state.rooms = state.rooms.filter((r) => r.id !== roomId);
    state.roomViews.delete(roomId);
    state.roomHistoryCache.delete(roomId);
    state.seenLatestMessageId.delete(roomId);
    if (state.activeRoomId === roomId) {
      if (state.rooms.length > 0) {
        await selectRoom(state.rooms[0].id);
      } else {
        clearActiveRoom();
      }
    } else {
      renderRoomsList();
    }
    showToast('房间已删除', 'info', 2000);
  } catch (err) {
    showToast(`删除失败：${err.message}`, 'error');
  }
}

// ============================================================================
// Create Room Modal
// ============================================================================

function openCreateModal() {
  dom.createRoomForm.reset();
  dom.createRoomError.classList.add('hidden');
  dom.createRoomError.textContent = '';
  dom.modal.classList.remove('hidden');
  setTimeout(() => {
    document.getElementById('input-room-name')?.focus();
  }, 30);
}

function closeCreateModal() {
  dom.modal.classList.add('hidden');
}

async function handleCreateRoomSubmit(ev) {
  ev.preventDefault();
  const fd = new FormData(dom.createRoomForm);
  const name = String(fd.get('name') || '').trim();
  const projectPath = String(fd.get('projectPath') || '').trim();
  const roleMode = String(fd.get('roleMode') || 'split');
  const permissionMode = String(fd.get('permissionMode') || 'sandbox-approve');
  const maxRelayTurns = Math.max(1, Math.min(30, Number(fd.get('maxRelayTurns')) || 6));
  const agySessionId = String(fd.get('agySessionId') || '').trim();
  const codexSessionId = String(fd.get('codexSessionId') || '').trim();

  if (!name || !projectPath) {
    dom.createRoomError.textContent = '请填写房间名称和项目文件夹绝对路径。';
    dom.createRoomError.classList.remove('hidden');
    return;
  }

  dom.btnSubmitRoom.disabled = true;
  dom.createRoomError.classList.add('hidden');

  try {
    const body = { name, projectPath, roleMode, permissionMode, maxRelayTurns };
    if (agySessionId) body.agySessionId = agySessionId;
    if (codexSessionId) body.codexSessionId = codexSessionId;

    const res = await apiFetch('/api/rooms', { method: 'POST', body });
    if (res.room) {
      upsertRoomInList(res.room);
      closeCreateModal();
      await selectRoom(res.room.id);
      showToast(`房间「${res.room.name}」已创建`, 'success');
    }
  } catch (err) {
    dom.createRoomError.textContent = err.message || '创建房间失败';
    dom.createRoomError.classList.remove('hidden');
  } finally {
    dom.btnSubmitRoom.disabled = false;
  }
}

function autoGrowTextarea() {
  const ta = dom.composerInput;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(180, Math.max(44, ta.scrollHeight))}px`;
}

// ============================================================================
// Event Wiring
// ============================================================================

function bindEvents() {
  bindImageComposer();
  // Modal controls
  dom.btnOpenCreateModal.addEventListener('click', openCreateModal);
  dom.btnHeroCreate.addEventListener('click', openCreateModal);
  dom.btnCloseModal.addEventListener('click', closeCreateModal);
  dom.btnCancelModal.addEventListener('click', closeCreateModal);
  dom.modal.addEventListener('click', (ev) => {
    if (ev.target === dom.modal) closeCreateModal();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!dom.modal.classList.contains('hidden')) closeCreateModal();
      if (dom.settingsModal && !dom.settingsModal.classList.contains('hidden')) closeSettingsModal();
    }
  });
  dom.createRoomForm.addEventListener('submit', handleCreateRoomSubmit);
  if (dom.btnBrowseProjectPath) {
    dom.btnBrowseProjectPath.addEventListener('click', async () => {
      if (dom.btnBrowseProjectPath.disabled) return;
      const orig = dom.btnBrowseProjectPath.textContent;
      dom.btnBrowseProjectPath.disabled = true;
      dom.btnBrowseProjectPath.textContent = '选择中…';
      try {
        const res = await apiFetch('/api/system/pick-folder', {
          method: 'POST',
          body: {
            initialDir: dom.inputProjectPath?.value?.trim() || state.activeRoom?.projectPath || '',
            title: 'Open workspace',
          },
        });
        if (!res.cancelled && res.path && dom.inputProjectPath) {
          dom.inputProjectPath.value = res.path;
          dom.inputProjectPath.focus();
        }
      } catch (err) {
        showToast(err.message || '打开文件夹选择器失败', 'error');
      } finally {
        dom.btnBrowseProjectPath.disabled = false;
        dom.btnBrowseProjectPath.textContent = orig;
      }
    });
  }

  // Rooms list clicks (select or delete)
  dom.roomsList.addEventListener('click', (ev) => {
    const add = ev.target.closest('.project-add');
    if (add) {
      ev.stopPropagation();
      openCreateModal();
      dom.inputProjectPath.value = add.dataset.projectPath;
      return;
    }
    const toggle = ev.target.closest('.project-toggle');
    if (toggle) {
      const group = toggle.closest('.project-group');
      const key = group.dataset.projectKey;
      if (!state.collapsedProjects.delete(key)) state.collapsedProjects.add(key);
      saveCollapsedProjects();
      const index = Array.from(dom.roomsList.children).indexOf(group);
      renderRoomsList();
      dom.roomsList.children[index].querySelector('.project-toggle').focus({ preventScroll: true });
      return;
    }
    const delBtn = ev.target.closest('[data-action="delete-room"]');
    if (delBtn) {
      ev.stopPropagation();
      handleDeleteRoom(delBtn.dataset.roomId);
      return;
    }
    const item = ev.target.closest('.room-item');
    if (item && item.dataset.roomId && item.dataset.roomId !== state.activeRoomId) {
      selectRoom(item.dataset.roomId);
    }
  });

  // Continuity copy buttons
  dom.continuityBody.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-copy-cmd]');
    if (!btn || btn.disabled) return;
    const cmd = btn.dataset.copyCmd;
    copyText(cmd, '恢复命令').then((ok) => {
      if (ok) {
        const orig = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => {
          btn.textContent = orig;
        }, 1400);
      }
    });
  });

  // Top bar path pill copy
  dom.activeRoomPath.addEventListener('click', () => {
    if (state.activeRoom?.projectPath) {
      copyText(state.activeRoom.projectPath, '项目路径');
    }
  });

  // Role mode switch
  dom.roleModeSwitch.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-role-mode]');
    if (!btn || !state.activeRoom) return;
    const nextMode = btn.dataset.roleMode;
    if (nextMode === state.activeRoom.roleMode) return;
    patchActiveRoom(
      { roleMode: nextMode },
      nextMode === 'split' ? '已切换为：规划审阅 + 写代码' : '已切换为：回合制双写模式'
    );
  });

  // Permission mode switch
  dom.permModeSwitch.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-perm-mode]');
    if (!btn || !state.activeRoom) return;
    const nextPerm = btn.dataset.permMode;
    if (nextPerm === state.activeRoom.permissionMode) return;
    patchActiveRoom(
      { permissionMode: nextPerm },
      nextPerm === 'full-auto'
        ? '已开启当前房间权限全放开（仅影响本房间）'
        : '已切回沙箱审批模式'
    );
  });

  // Relay cap stepper
  dom.btnRelayDec.addEventListener('click', () => {
    if (!state.activeRoom) return;
    const next = Math.max(1, (Number(state.activeRoom.maxRelayTurns) || 6) - 1);
    if (next !== state.activeRoom.maxRelayTurns) {
      patchActiveRoom({ maxRelayTurns: next });
    }
  });
  dom.btnRelayInc.addEventListener('click', () => {
    if (!state.activeRoom) return;
    const next = Math.min(30, (Number(state.activeRoom.maxRelayTurns) || 6) + 1);
    if (next !== state.activeRoom.maxRelayTurns) {
      patchActiveRoom({ maxRelayTurns: next });
    }
  });

  // Interrupt
  dom.btnInterrupt.addEventListener('click', handleInterrupt);

  // Drawer toggle & controls
  dom.btnToggleDrawer.addEventListener('click', () => {
    state.drawerOpen = !state.drawerOpen;
    renderTopBar();
    if (state.drawerOpen && state.activeRoomId) {
      loadDrawerData(state.activeRoomId);
    }
  });
  dom.btnCloseDrawer.addEventListener('click', () => {
    state.drawerOpen = false;
    renderTopBar();
  });
  dom.btnRefreshDiff.addEventListener('click', () => loadDrawerData(state.activeRoomId));
  dom.btnSyncSolo.addEventListener('click', handleSyncSolo);

  // Drawer 3-Tab switching, handoff form, job cancel & lease release
  dom.drawerTabs.addEventListener('click', (ev) => {
    const tabBtn = ev.target.closest('[data-drawer-tab]');
    if (!tabBtn) return;
    switchDrawerTab(tabBtn.dataset.drawerTab);
    if (state.activeRoomId) {
      if (tabBtn.dataset.drawerTab === 'ledger') loadLedger(state.activeRoomId);
      if (tabBtn.dataset.drawerTab === 'jobs') {
        loadJobs(state.activeRoomId);
        loadLeases(state.activeRoomId);
      }
    }
  });
  dom.handoffMiniForm.addEventListener('submit', handleHandoffSubmit);
  dom.drawerPanelJobs.addEventListener('click', (ev) => {
    const cancelBtn = ev.target.closest('[data-action="cancel-job"]');
    if (cancelBtn) {
      handleCancelJob(cancelBtn.dataset.jobId, cancelBtn);
      return;
    }
    const releaseBtn = ev.target.closest('[data-action="release-lease"]');
    if (releaseBtn) {
      handleReleaseLease(releaseBtn.dataset.leaseId, releaseBtn);
    }
  });

  // Chat stream delegation (copy code block, approval buttons)
  dom.chatStream.addEventListener('click', (ev) => {
    const earlier = ev.target.closest('[data-load-earlier]');
    if (earlier) { loadEarlierMessages(earlier); return; }
    if (ev.target.closest('[data-retry-room]')) { selectRoom(state.activeRoomId); return; }
    const copyBtn = ev.target.closest('[data-action="copy-code"]');
    if (copyBtn) {
      const codeEl = copyBtn.closest('.md-code-block')?.querySelector('code');
      if (codeEl) {
        copyText(codeEl.textContent || '', '代码块').then((ok) => {
          if (ok) {
            copyBtn.textContent = '已复制 ✓';
            setTimeout(() => {
              copyBtn.textContent = '复制';
            }, 1400);
          }
        });
      }
      return;
    }

    const approveBtn = ev.target.closest('[data-action="approve"]');
    if (approveBtn) {
      handleApprovalDecision(approveBtn.dataset.approvalId, approveBtn.dataset.decision, approveBtn);
    }
  });

  // Smart auto-scroll listener
  dom.chatStream.addEventListener('scroll', () => {
    state.autoScrollSticky = isNearBottom();
    if (state.autoScrollSticky) {
      dom.btnScrollBottom.classList.add('hidden');
    }
  });
  dom.chatStream.addEventListener('click', (ev) => {
    const resendBtn = ev.target.closest('[data-resend-msg]');
    if (resendBtn) {
      resendWebHumanMessage(resendBtn.dataset.resendMsg, resendBtn);
      return;
    }
    const editBtn = ev.target.closest('[data-edit-msg]');
    if (editBtn) {
      editWebHumanMessage(editBtn.dataset.editMsg, editBtn);
    }
  });
  dom.btnScrollBottom.addEventListener('click', () => scrollToBottom(false));

  // Composer target selector
  dom.targetSelector.addEventListener('click', (ev) => {
    const pill = ev.target.closest('[data-target]');
    if (!pill) return;
    setComposerTarget(pill.dataset.target);
  });

  // Composer textarea auto-grow & Enter to send
  dom.composerInput.addEventListener('input', autoGrowTextarea);
  dom.composerInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendMessage(isAgentBusy() ? 'queue' : 'queue');
    }
  });

  // Send buttons
  dom.btnSendIdle.addEventListener('click', () => sendMessage('queue'));
  dom.btnSendInterrupt.addEventListener('click', () => sendMessage('interrupt'));
  dom.btnSendQueue.addEventListener('click', () => sendMessage('queue'));

  // Settings modal (Providers & Quota Auto-Failover)
  dom.btnOpenSettings?.addEventListener('click', openSettingsModal);
  dom.btnTopSettings?.addEventListener('click', openSettingsModal);
  dom.btnCloseSettings?.addEventListener('click', closeSettingsModal);
  dom.settingsModal?.addEventListener('click', (ev) => {
    if (ev.target === dom.settingsModal) closeSettingsModal();
  });

  // Inline diff review delegation
  dom.webDiffRangeHint?.addEventListener('click', () => {
    if (state.diffEditor) {
      state.diffEditor.pickingEnd = false;
      renderDiffDrawer();
    }
  });
  dom.btnWebDiffClear?.addEventListener('click', () => {
    state.diffComments = [];
    state.diffEditor = null;
    renderDiffDrawer();
  });
  dom.btnWebDiffSend?.addEventListener('click', () => dispatchWebDiffReview('queue'));
  dom.btnWebDiffSteer?.addEventListener('click', () => dispatchWebDiffReview('interrupt'));
  dom.drawerPanelDiff?.addEventListener('click', (ev) => {
    const delBtn = ev.target.closest('[data-web-del-note]');
    if (delBtn) {
      state.diffComments = state.diffComments.filter((c) => c.id !== delBtn.dataset.webDelNote);
      renderDiffDrawer();
      return;
    }
    const editBtn = ev.target.closest('[data-web-edit-note]');
    if (editBtn) {
      const found = state.diffComments.find((c) => c.id === editBtn.dataset.webEditNote);
      if (found) {
        state.diffEditor = { ...found, pickingEnd: false };
        renderDiffDrawer();
        document.getElementById('web-diff-inline-ta')?.focus();
      }
      return;
    }
    if (ev.target.closest('[data-web-cancel-ed]')) {
      state.diffEditor = null;
      renderDiffDrawer();
      return;
    }
    if (ev.target.closest('[data-web-save-ed]')) {
      saveWebDiffEditor();
      return;
    }
    if (ev.target.closest('[data-web-pick-end]')) {
      const ta = document.getElementById('web-diff-inline-ta');
      if (state.diffEditor) {
        if (ta) state.diffEditor.body = ta.value;
        state.diffEditor.pickingEnd = !state.diffEditor.pickingEnd;
        renderDiffDrawer();
      }
      return;
    }
    const row = ev.target.closest('.web-diff-row');
    if (row) {
      const filePath = row.dataset.wdiffPath;
      const idx = Number(row.dataset.wdiffIdx);
      const side = row.dataset.wdiffSide;
      const line = Number(row.dataset.wdiffLine);
      const ta = document.getElementById('web-diff-inline-ta');
      const curEd = state.diffEditor;
      if (curEd && curEd.path === filePath && (ev.shiftKey || curEd.pickingEnd)) {
        if (ta) curEd.body = ta.value;
        curEd.endIndex = idx;
        curEd.endLine = line;
        if (curEd.startIndex > curEd.endIndex) {
          const parsed = state.diffParsedByPath.get(filePath);
          const allLines = parsed?.hunks.flatMap((h) => h.lines) || [];
          const a = allLines.find((l) => l.index === Math.min(curEd.startIndex, idx));
          const b = allLines.find((l) => l.index === Math.max(curEd.startIndex, idx));
          curEd.side = (a?.type === 'del' && b?.type === 'del') ? 'old' : 'new';
          curEd.startLine = (curEd.side === 'old' ? a?.oldLine : (a?.newLine ?? a?.oldLine)) || line;
          curEd.endLine = (curEd.side === 'old' ? b?.oldLine : (b?.newLine ?? b?.oldLine)) || line;
        }
        curEd.pickingEnd = false;
      } else {
        state.diffEditor = {
          path: filePath, side, startLine: line, endLine: line, startIndex: idx, endIndex: idx, body: '', pickingEnd: false,
        };
      }
      renderDiffDrawer();
      document.getElementById('web-diff-inline-ta')?.focus();
    }
  });
  dom.drawerPanelDiff?.addEventListener('keydown', (ev) => {
    if (ev.target?.id === 'web-diff-inline-ta' && ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      saveWebDiffEditor();
    }
  });

  bindSettingsModalActions();
}

// ============================================================================
// Settings Modal (API Providers & Quota Auto-Failover)
// ============================================================================

function openSettingsModal() {
  dom.settingsModal?.classList.remove('hidden');
  loadProvidersPanel();
}

function closeSettingsModal() {
  dom.settingsModal?.classList.add('hidden');
}

async function loadProvidersPanel() {
  const statusEl = document.getElementById('web-provider-status');
  try {
    const res = await apiFetch('/api/providers');
    state.providers = Array.isArray(res.providers) ? res.providers : [];
    const fillSelect = (elId, agent, currentVal, isFallback) => {
      const sel = document.getElementById(elId);
      if (!sel) return;
      const list = state.providers.filter((p) => p.agent === agent);
      const opts = isFallback
        ? [{ id: '', name: '不自动切换（关闭）' }, ...list]
        : list;
      sel.innerHTML = opts.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
      sel.value = currentVal || (isFallback ? '' : `${agent}-cli-default`);
      sel.disabled = !state.activeRoom;
    };
    fillSelect('web-room-agy-provider', 'agy', state.activeRoom?.agyProviderId || 'agy-cli-default', false);
    fillSelect('web-room-agy-fallback', 'agy', state.activeRoom?.agyFallbackProviderId || '', true);
    fillSelect('web-room-codex-provider', 'codex', state.activeRoom?.codexProviderId || 'codex-cli-default', false);
    fillSelect('web-room-codex-fallback', 'codex', state.activeRoom?.codexFallbackProviderId || '', true);

    const custom = state.providers.filter((p) => !p.builtin);
    document.getElementById('web-providers-list').innerHTML = custom.length
      ? custom.map((p) => `
          <div class="remote-device-row">
            <div>
              <strong>${escapeHtml(p.name)}</strong>
              <span class="mini-tag" style="margin-left:6px">${escapeHtml(p.agent.toUpperCase())}</span>
              <div class="remote-hint">${escapeHtml(p.baseUrl || 'CLI')} ${p.apiKeyMasked ? `· ${escapeHtml(p.apiKeyMasked)}` : ''}</div>
            </div>
            <button type="button" class="hub-mini-btn" data-web-test-provider="${escapeHtml(p.id)}">测试连通</button>
          </div>
        `).join('')
      : '<div class="remote-hint">当前仅使用 CLI 默认来源。你可以在 Antigravity Kilonova 侧边栏设置中新增自定义中转 API 预设。</div>';
    if (statusEl) statusEl.textContent = state.activeRoom ? '' : '请先选择一个协作房间以配置来源与自动切源。';
  } catch (err) {
    if (statusEl) statusEl.textContent = `加载来源失败：${err.message}`;
  }
}

function bindSettingsModalActions() {
  const provStatusEl = document.getElementById('web-provider-status');

  for (const [elId, field] of [
    ['web-room-agy-provider', 'agyProviderId'],
    ['web-room-agy-fallback', 'agyFallbackProviderId'],
    ['web-room-codex-provider', 'codexProviderId'],
    ['web-room-codex-fallback', 'codexFallbackProviderId'],
  ]) {
    document.getElementById(elId)?.addEventListener('change', async (ev) => {
      if (!state.activeRoomId) return;
      const val = ev.target.value || null;
      await patchActiveRoom({ [field]: val }, '已更新房间来源与自动切源策略');
      if (provStatusEl) provStatusEl.textContent = '已保存并实时生效';
    });
  }

  document.getElementById('web-providers-list')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-web-test-provider]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/providers/${encodeURIComponent(btn.dataset.webTestProvider)}/test`, {
        method: 'POST',
      });
      if (provStatusEl) provStatusEl.textContent = `连通状态：${res.status} · 检测到 ${res.models?.length || 0} 个模型${res.error ? `（${res.error}）` : ''}`;
    } catch (err) {
      if (provStatusEl) provStatusEl.textContent = `测试失败：${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });
}

// ============================================================================
// Bootstrap
// ============================================================================


const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/bmp', 'image/webp', 'image/gif'];
function openImage(src) {
  const box = document.getElementById('image-lightbox');
  box.querySelector('img').src = src; box.hidden = false; box.querySelector('button').focus();
}
function renderPendingImages() {
  const bar = document.getElementById('pending-images');
  bar.replaceChildren();
  state.pendingImages.forEach((img, index) => {
    const item = document.createElement('span'); item.className = 'pending-image'; item.title = img.name;
    const preview = document.createElement('button'); preview.type = 'button'; preview.setAttribute('aria-label', '预览 ' + img.name);
    const picture = document.createElement('img'); picture.src = img.dataUrl; picture.alt = img.name;
    preview.append(picture); preview.onclick = () => openImage(img.dataUrl);
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'remove-image'; remove.textContent = '×'; remove.setAttribute('aria-label', '删除 ' + img.name);
    remove.onclick = () => { state.pendingImages.splice(index, 1); renderPendingImages(); };
    item.append(preview, remove); bar.append(item);
  });
}
function resolveImageMime(file) {
  let type = (file.type || '').trim().toLowerCase();
  if (!type || type === 'application/octet-stream') {
    const ext = file.name?.match(/\.(png|jpe?g|webp|gif|bmp)$/i)?.[1];
    type = ext ? 'image/' + ext.toLowerCase() : '';
  }
  if (type === 'image/jpg') return 'image/jpeg';
  if (type === 'image/x-png') return 'image/png';
  return type.startsWith('image/') ? type : '';
}

function transferImages(transfer) {
  const files = Array.from(transfer?.files || []).filter(resolveImageMime);
  const items = [];
  for (const item of transfer?.items || []) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    if (resolveImageMime(file)) items.push(file);
    else if (resolveImageMime(item)) items.push(new File([file], file.name, { type: item.type }));
  }
  // Both lists normally describe the same files.
  return items.length > files.length ? items : files;
}

function clipboardImages(clipboard) {
  const files = transferImages(clipboard);
  if (files.length) return files;
  const html = clipboard.getData('text/html');
  if (!html) return files;
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const img of template.content.querySelectorAll('img[src]')) {
    const match = img.getAttribute('src').match(/^data:image\/(png|jpe?g|webp|gif);base64,([a-z0-9+/]+={0,2})$/i);
    if (!match) continue;
    const [, ext, data] = match;
    const size = Math.floor(data.replace(/=+$/, '').length * 3 / 4);
    files.push({ name: 'clipboard.' + ext, type: 'image/' + ext, size, data });
    if (files.length > 6) break;
  }
  return files;
}

async function readImage(file, type) {
  const raw = file.data || await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
  const dataUrl = 'data:' + type + ';base64,' + raw;
  if (type !== 'image/bmp') return { name: file.name || 'screenshot.png', mimeType: type, dataUrl };
  let png;
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = dataUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    png = canvas.toDataURL('image/png');
    if (!png.startsWith('data:image/png;base64,')) throw new Error();
  } catch {
    throw new Error('BMP 转换失败，请先转为 PNG 再添加');
  }
  const size = Math.floor(png.split(',')[1].replace(/=+$/, '').length * 3 / 4);
  if (size > 8 * 1024 * 1024) throw new Error('转换后的 PNG 超过 8 MB');
  return { name: (file.name || 'screenshot').replace(/\.bmp$/i, '') + '.png', mimeType: 'image/png', dataUrl: png };
}

function queueImageFiles(files) {
  if (state.submitting) { showToast('正在发送，请稍后添加图片', 'warn'); return state.imageReadQueue; }
  const roomId = state.activeRoomId;
  state.imageReadQueue = state.imageReadQueue.then(async () => {
    for (const file of files) {
      if (roomId !== state.activeRoomId) return;
      const type = resolveImageMime(file);
      if (!IMAGE_TYPES.includes(type)) { showToast('仅支持 PNG、JPEG、WebP、GIF、BMP 图片', 'error'); continue; }
      if (!file.size || file.size > 8 * 1024 * 1024) { showToast('每张图片须为 1 字节至 8 MB', 'error'); continue; }
      if (state.pendingImages.length >= 6) { showToast('每条消息最多 6 张图片', 'error'); break; }
      try {
        const image = await readImage(file, type);
        if (roomId !== state.activeRoomId) return;
        state.pendingImages.push(image);
        renderPendingImages();
      } catch (err) { showToast(err.message, 'error'); }
    }
  });
  return state.imageReadQueue;
}
function bindImageComposer() {
  const input = dom.composerInput;
  const picker = document.getElementById('image-picker');
  const container = input.closest('.composer');
  document.getElementById('btn-add-image').onclick = () => picker.click();
  picker.onchange = () => { queueImageFiles(Array.from(picker.files)); picker.value = ''; };
  picker.accept = IMAGE_TYPES.join(',');
  document.addEventListener('paste', (ev) => {
    if (!ev.clipboardData || (ev.target !== input && ev.target?.closest?.('input, textarea, select'))) return;
    const files = clipboardImages(ev.clipboardData);
    if (!files.length) return;
    if (!ev.clipboardData.getData('text/plain')) ev.preventDefault();
    queueImageFiles(files);
  });

  const area = dom.roomView;
  let dragDepth = 0;
  const highlight = (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    container.classList.add('drag-over');
  };
  window.addEventListener('dragover', (ev) => ev.preventDefault());
  window.addEventListener('drop', (ev) => ev.preventDefault());
  area.addEventListener('dragenter', (ev) => { dragDepth++; highlight(ev); });
  area.addEventListener('dragover', highlight);
  area.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) container.classList.remove('drag-over');
  });
  area.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    container.classList.remove('drag-over');
    const files = transferImages(ev.dataTransfer);
    if (files.length) queueImageFiles(files);
    else showToast('当前宿主环境限制了直接拖入该文件，请点击「图片」按钮选择或使用 Ctrl+V 粘贴截图', 'warn');
  });
  const box = document.getElementById('image-lightbox');
  const close = () => { box.hidden = true; box.querySelector('img').removeAttribute('src'); };
  box.onclick = (ev) => { if (ev.target === box || ev.target.closest('button')) close(); };
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); });
}

function renderMessageAttachments(card, message) {
  card.querySelector('.msg-attachments')?.remove();
  if (!message.attachments?.length) return;
  const grid = document.createElement('div'); grid.className = 'msg-attachments';
  for (const att of message.attachments) {
    const url = '/api/rooms/' + encodeURIComponent(message.roomId || state.activeRoomId) + '/attachments/' + encodeURIComponent(att.fileName);
    const btn = document.createElement('button'); btn.type = 'button'; btn.title = att.name;
    const img = document.createElement('img'); img.src = url; img.alt = att.name || '图片'; img.loading = 'lazy'; btn.append(img); btn.onclick = () => openImage(url); grid.append(btn);
  }
  card.append(grid);
}

async function init() {
  bindEvents();
  dom.diffDrawer.classList.toggle('collapsed', !state.drawerOpen);
  dom.btnToggleDrawer.classList.toggle('active', state.drawerOpen);

  await Promise.all([loadHealth(), loadRooms()]);
  setInterval(refreshRoomIndicators, 4000);
  document.addEventListener('visibilitychange', refreshRoomIndicators);
}

init();
