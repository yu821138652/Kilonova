import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DATA_DIR, RoomStore } from './store.js';
import { SharedHub } from './hub.js';
import { pickFolder } from './folder-picker.js';
import { PACKAGE_VERSION } from './version.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const MAX_BODY_BYTES = 24 * 1024 * 1024;
const HUB_POLL_INTERVAL_MS = 1500;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeHostname(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return '';
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isAllowedHost(hostname, configuredHost) {
  if (!hostname) return false;
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  const normConfigured = normalizeHostname(configuredHost);
  if (normConfigured && normConfigured !== '0.0.0.0' && normConfigured !== '::' && hostname === normConfigured) {
    return true;
  }
  return false;
}

function validateLocalHttpRequest(req, { host, actualPort }) {
  const hostHeader = req.headers.host;
  if (hostHeader) {
    const reqHostname = normalizeHostname(hostHeader);
    if (!isAllowedHost(reqHostname, host)) {
      return 'Forbidden: invalid Host header';
    }
  }

  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite === 'cross-site') {
    return 'Forbidden: cross-site request rejected';
  }

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin) {
    if (origin === 'null') {
      return 'Forbidden: null Origin rejected';
    }
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return 'Forbidden: malformed Origin header';
    }
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) || !isAllowedHost(parsedOrigin.hostname.toLowerCase(), host)) {
      return 'Forbidden: cross-origin request rejected';
    }
    if (actualPort && parsedOrigin.port && Number(parsedOrigin.port) !== Number(actualPort)) {
      return 'Forbidden: cross-port Origin rejected';
    }
  }

  return null;
}

async function getFileSig(filePath) {
  try {
    const st = await fs.stat(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'ENOENT';
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { ok: false, error: message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON request body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', reject);
  });
}

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  const serialized = JSON.stringify(data);
  res.write(`event: ${event}\ndata: ${serialized}\n\n`);
}

async function serveStaticFile(res, publicDir, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(cleanPath);
  } catch {
    sendError(res, 400, 'Invalid path encoding');
    return;
  }

  const normalized = path.normalize(decoded).replace(/^([/\\])+/, '');
  const fullPath = path.resolve(publicDir, normalized);
  const resolvedRoot = path.resolve(publicDir);

  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + path.sep)) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      sendError(res, 404, 'Not found');
      return;
    }
    const content = await fs.readFile(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    res.end(content);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      sendError(res, 404, 'Not found');
      return;
    }
    sendError(res, 500, 'Failed to read static asset');
  }
}

export async function createKilonovaServer({
  port = 3721,
  host = '127.0.0.1',
  dataDir = DEFAULT_DATA_DIR,
  publicDir = DEFAULT_PUBLIC_DIR,
  detectClisFn = null,
  adapterFactories = null,
  pickFolderFn = null,
} = {}) {
  const version = PACKAGE_VERSION;
  const store = new RoomStore(dataDir);
  await store.init();

  const hub = new SharedHub({
    store,
    detectClisFn,
    adapterFactories,
  });
  await hub.init();

  const orchestrator = hub.orchestrator;

  // Forward in-process SharedHub mutations directly to connected room SSE sessions
  const broadcastHubEvent = (roomId, event, data) => {
    const session = orchestrator._sessions.get(roomId);
    if (session) {
      session.broadcast(event, data);
    }
  };

  hub.on('ledger_updated', ({ roomId, ledger, summary }) => {
    broadcastHubEvent(roomId, 'ledger_updated', { ledger, summary });
  });
  hub.on('lease_updated', ({ roomId, leases }) => {
    broadcastHubEvent(roomId, 'lease_updated', { leases });
  });
  hub.on('job_updated', ({ roomId, job, jobs }) => {
    broadcastHubEvent(roomId, 'job_updated', { job, jobs });
  });

  // Track SSE clients and per-room lightweight file watchers for cross-process MCP/Hook updates
  const sseClients = new Set();
  const roomPollers = new Map(); // roomId -> { count, timer, sigs: { ledger, leases, jobs } }

  async function ensureRoomPoller(roomId, session) {
    const existing = roomPollers.get(roomId);
    if (existing) {
      existing.count += 1;
      return;
    }

    const roomDir = store.getRoomDir(roomId);
    const existingMessages = await store.getMessages(roomId, { limit: 40 }).catch(() => []);
    const sigs = {
      ledger: await getFileSig(path.join(roomDir, 'ledger.json')),
      leases: await getFileSig(path.join(roomDir, 'leases.json')),
      jobs: await getFileSig(path.join(roomDir, 'jobs.json')),
      messages: await getFileSig(path.join(roomDir, 'messages.jsonl')),
    };

    const record = {
      count: 1,
      timer: null,
      sigs,
      seenMessageIds: new Set(existingMessages.map((m) => m.id).filter(Boolean)),
      busy: false,
    };
    record.timer = setInterval(async () => {
      if (record.busy) return;
      record.busy = true;
      try {
        const nextLedger = await getFileSig(path.join(roomDir, 'ledger.json'));
        if (nextLedger !== record.sigs.ledger) {
          record.sigs.ledger = nextLedger;
          const payload = await hub.getLedger(roomId);
          session.broadcast('ledger_updated', payload);
        }

        const nextLeases = await getFileSig(path.join(roomDir, 'leases.json'));
        if (nextLeases !== record.sigs.leases) {
          record.sigs.leases = nextLeases;
          const leases = await hub.listLeases(roomId);
          session.broadcast('lease_updated', { leases });
        }

        const nextJobs = await getFileSig(path.join(roomDir, 'jobs.json'));
        if (nextJobs !== record.sigs.jobs) {
          record.sigs.jobs = nextJobs;
          const jobs = await hub.listJobs(roomId);
          session.broadcast('job_updated', { job: jobs[0] || null, jobs });
        }

        const nextMessages = await getFileSig(path.join(roomDir, 'messages.jsonl'));
        if (nextMessages !== record.sigs.messages) {
          record.sigs.messages = nextMessages;
          const recent = await store.getMessages(roomId, { limit: 40 });
          let pushed = false;
          for (const msg of recent) {
            if (!msg?.id || record.seenMessageIds.has(msg.id)) continue;
            record.seenMessageIds.add(msg.id);
            pushed = true;
            session.broadcast('message_complete', {
              messageId: msg.id,
              turnId: msg.turnId ?? null,
              sender: msg.sender,
              text: msg.text || '',
              aborted: Boolean(msg.aborted),
              sessionId: null,
              message: msg,
            });
          }
          if (record.seenMessageIds.size > 400) {
            record.seenMessageIds = new Set(recent.map((m) => m.id).filter(Boolean));
          }
          if (pushed) {
            const latestRoom = await store.getRoom(roomId);
            if (latestRoom) session.room = latestRoom;
            session.broadcast('room_updated', { room: { ...session.room }, status: session.getStatus() });
          }
        }
      } catch {
        // Ignore transient read errors during cross-process atomic replace
      } finally {
        record.busy = false;
      }
    }, HUB_POLL_INTERVAL_MS);
    record.timer.unref?.();
    roomPollers.set(roomId, record);
  }

  function releaseRoomPoller(roomId) {
    const existing = roomPollers.get(roomId);
    if (!existing) return;
    existing.count -= 1;
    if (existing.count <= 0) {
      clearInterval(existing.timer);
      roomPollers.delete(roomId);
    }
  }

  let actualPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      const securityError = validateLocalHttpRequest(req, { host, actualPort });
      if (securityError) {
        sendError(res, 403, securityError);
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${actualPort}`}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // Health endpoint
      if (method === 'GET' && pathname === '/api/health') {
        const refresh = url.searchParams.get('refresh') === '1';
        const clis = await orchestrator.getCliInfo({ refresh });
        sendJson(res, 200, {
          ok: true,
          version,
          port: actualPort,
          dataDir: store.dataDir,
          clis,
        });
        return;
      }

      // Native OS folder picker
      if (method === 'POST' && pathname === '/api/system/pick-folder') {
        const body = await readJsonBody(req);
        const picker = typeof pickFolderFn === 'function' ? pickFolderFn : pickFolder;
        const picked = await picker({
          initialDir: typeof body.initialDir === 'string' ? body.initialDir : '',
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Open workspace',
        });
        sendJson(res, 200, {
          ok: true,
          cancelled: Boolean(picked?.cancelled || !picked?.path),
          path: picked?.path || null,
        });
        return;
      }

      // Rooms collection
      const providerMatch = pathname.match(/^\/api\/providers(?:\/([^/]+)(?:\/(test))?)?$/);
      if (providerMatch) {
        const id = providerMatch[1] && decodeURIComponent(providerMatch[1]);
        if (method === 'GET' && !id) sendJson(res, 200, { providers: await hub.listProviders() });
        else if (method === 'POST' && providerMatch[2] === 'test') sendJson(res, 200, await hub.testProvider(id));
        else if ((method === 'POST' && !id) || (method === 'PUT' && id)) sendJson(res, 200, { provider: await hub.saveProvider({ ...await readJsonBody(req), ...(id ? { id } : {}) }), providers: await hub.listProviders() });
        else if (method === 'DELETE' && id) { await hub.deleteProvider(id); sendJson(res, 200, { providers: await hub.listProviders() }); }
        else sendError(res, 405, 'Method not allowed');
        return;
      }
      if (pathname === '/api/rooms') {
        if (method === 'GET') {
          const rooms = await hub.listRooms();
          sendJson(res, 200, { rooms });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.projectPath || typeof body.projectPath !== 'string' || !body.projectPath.trim()) {
            sendError(res, 400, 'projectPath is required');
            return;
          }
          const resolvedProject = path.resolve(body.projectPath.trim());
          try {
            const st = await fs.stat(resolvedProject);
            if (!st.isDirectory()) {
              sendError(res, 400, `projectPath is not a directory: ${resolvedProject}`);
              return;
            }
          } catch {
            sendError(res, 400, `projectPath does not exist: ${resolvedProject}`);
            return;
          }

          await hub.providers.resolve('agy', body.agyProviderId);
          await hub.providers.resolve('codex', body.codexProviderId);
          if (body.agyFallbackProviderId) await hub.providers.resolve('agy', body.agyFallbackProviderId);
          if (body.codexFallbackProviderId) await hub.providers.resolve('codex', body.codexFallbackProviderId);
          const room = await orchestrator.createRoom({
            ...body,
            projectPath: resolvedProject,
          });
          sendJson(res, 201, { room });
          return;
        }
      }

      // Room-specific routes
      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(.*))?$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        const subPath = roomMatch[2] || '';

        // DELETE /api/rooms/:id
        if (method === 'DELETE' && !subPath) {
          const deleted = await hub.deleteRoom(roomId);
          if (!deleted) {
            sendError(res, 404, `Room not found: ${roomId}`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        const session = await orchestrator.getSession(roomId);
        if (!session) {
          sendError(res, 404, `Room not found: ${roomId}`);
          return;
        }

        if (method === 'GET' && subPath.startsWith('attachments/')) {
          try {
            const attachment = await store.readAttachment(roomId, decodeURIComponent(subPath.slice('attachments/'.length)));
            if (!attachment) { sendError(res, 404, 'Attachment not found'); return; }
            res.writeHead(200, { 'Content-Type': attachment.mimeType, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
            res.end(attachment.buffer);
          } catch (err) { sendError(res, 400, err.message); }
          return;
        }

        const requestedLimit = Number(url.searchParams.get('limit'));
        const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 0;
        if (method === 'GET' && subPath === 'messages') {
          const beforeOffset = url.searchParams.has('beforeOffset') ? Number(url.searchParams.get('beforeOffset')) : null;
          if (beforeOffset !== null && !Number.isSafeInteger(beforeOffset)) {
            sendError(res, 400, 'Invalid beforeOffset');
            return;
          }
          const page = await store.getMessagesPage(roomId, { beforeOffset, limit: limit || 50 });
          sendJson(res, 200, { roomId, messages: page.messages, hasMoreMessages: page.hasMore, historyCursor: page.nextCursor });
          return;
        }

        // GET /api/rooms/:id
        if (method === 'GET' && !subPath) {
          const snapshot = await session.getSnapshot({ limit });
          sendJson(res, 200, snapshot);
          return;
        }

        // PATCH /api/rooms/:id
        if (method === 'PATCH' && !subPath) {
          const body = await readJsonBody(req);
          const { room } = await hub.updateRoom(roomId, body);
          sendJson(res, 200, { room });
          return;
        }

        // GET /api/rooms/:id/events (SSE)
        if (method === 'GET' && subPath === 'events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          if (typeof res.flushHeaders === 'function') {
            res.flushHeaders();
          }

          const snapshot = await session.getSnapshot({ limit });
          writeSseEvent(res, 'snapshot', snapshot);

          const onSse = ({ event, data }) => {
            writeSseEvent(res, event, data);
          };
          session.on('sse', onSse);
          await ensureRoomPoller(roomId, session);

          const heartbeat = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(': heartbeat\n\n');
            }
          }, 20000);
          heartbeat.unref?.();

          const clientRecord = {
            res,
            cleaned: false,
            cleanup: () => {
              if (clientRecord.cleaned) return;
              clientRecord.cleaned = true;
              clearInterval(heartbeat);
              session.off('sse', onSse);
              releaseRoomPoller(roomId);
              sseClients.delete(clientRecord);
            },
          };
          sseClients.add(clientRecord);

          req.on('close', () => {
            clientRecord.cleanup();
          });
          return;
        }

        // POST /api/rooms/:id/messages
        if (method === 'POST' && subPath === 'messages') {
          const body = await readJsonBody(req);
          const message = await session.postHumanMessage({
            text: body.text,
            images: Array.isArray(body.images) ? body.images : [],
            target: body.target,
            mode: body.mode,
            interruptTarget: body.interruptTarget,
          });
          sendJson(res, 200, { ok: true, message });
          return;
        }

        // POST /api/rooms/:id/interrupt
        if (method === 'POST' && subPath === 'interrupt') {
          const body = await readJsonBody(req);
          await session.interrupt({ target: body.target });
          sendJson(res, 200, { ok: true });
          return;
        }

        // POST /api/rooms/:id/approvals/:approvalId
        const approvalMatch = subPath.match(/^approvals\/([^/]+)$/);
        if (method === 'POST' && approvalMatch) {
          const approvalId = decodeURIComponent(approvalMatch[1]);
          const body = await readJsonBody(req);
          const resolved = await session.respondApproval(approvalId, body.decision);
          if (!resolved) {
            sendError(res, 404, `Pending approval not found: ${approvalId}`);
            return;
          }
          sendJson(res, 200, { ok: true, approval: resolved });
          return;
        }

        // GET /api/rooms/:id/diff
        if (method === 'GET' && subPath === 'diff') {
          const diff = await session.getDiff();
          sendJson(res, 200, diff);
          return;
        }

        // POST /api/rooms/:id/sync
        if (method === 'POST' && subPath === 'sync') {
          const result = await session.syncWorkspace();
          sendJson(res, 200, result);
          return;
        }

        // --- SharedHub v0.2 endpoints ---

        // GET /api/rooms/:id/ledger
        if (method === 'GET' && subPath === 'ledger') {
          const payload = await hub.getLedger(roomId);
          sendJson(res, 200, payload);
          return;
        }

        // POST /api/rooms/:id/handoffs
        if (method === 'POST' && subPath === 'handoffs') {
          const body = await readJsonBody(req);
          const result = await hub.recordHandoff(roomId, {
            from: body.from || 'human',
            to: body.to ?? null,
            summary: body.summary,
            changedFiles: body.changedFiles,
            testEvidence: body.testEvidence,
            decision: body.decision,
            task: body.task,
          });
          sendJson(res, 201, {
            handoff: result.handoff,
            decision: result.decision,
            task: result.task,
            ledger: result.ledger,
          });
          return;
        }

        // GET /api/rooms/:id/leases
        if (method === 'GET' && subPath === 'leases') {
          const leases = await hub.listLeases(roomId);
          sendJson(res, 200, { leases });
          return;
        }

        // POST /api/rooms/:id/leases
        if (method === 'POST' && subPath === 'leases') {
          const body = await readJsonBody(req);
          const ttlMs = body.ttlMs !== undefined
            ? Number(body.ttlMs)
            : (body.ttlMinutes !== undefined ? Number(body.ttlMinutes) * 60 * 1000 : undefined);
          const result = await hub.claimLease(roomId, {
            agent: body.agent,
            patterns: body.patterns,
            reason: body.reason,
            ttlMs,
          });
          sendJson(res, 201, result);
          return;
        }

        // DELETE /api/rooms/:id/leases/:leaseId
        const leaseMatch = subPath.match(/^leases\/([^/]+)$/);
        if (method === 'DELETE' && leaseMatch) {
          const leaseId = decodeURIComponent(leaseMatch[1]);
          const result = await hub.releaseLease(roomId, { leaseId });
          if (result.releasedCount === 0) {
            sendError(res, 404, `Lease not found: ${leaseId}`);
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        // GET /api/rooms/:id/jobs
        if (method === 'GET' && subPath === 'jobs') {
          const jobs = await hub.listJobs(roomId);
          sendJson(res, 200, { jobs });
          return;
        }

        // POST /api/rooms/:id/jobs/:jobId/cancel
        const jobCancelMatch = subPath.match(/^jobs\/([^/]+)\/cancel$/);
        if (method === 'POST' && jobCancelMatch) {
          const jobId = decodeURIComponent(jobCancelMatch[1]);
          const job = await hub.cancelJob(roomId, jobId);
          if (!job) {
            sendError(res, 404, `Job not found: ${jobId}`);
            return;
          }
          sendJson(res, 200, { job });
          return;
        }
      }

      // Unknown API route
      if (pathname.startsWith('/api/')) {
        sendError(res, 404, `API endpoint not found: ${method} ${pathname}`);
        return;
      }

      // Static frontend assets
      if (method === 'GET' || method === 'HEAD') {
        await serveStaticFile(res, publicDir, pathname);
        return;
      }

      sendError(res, 405, 'Method not allowed');
    } catch (err) {
      const status = err?.statusCode || (
        err?.message?.startsWith('Invalid ') ||
        err?.message?.includes('required') ||
        err?.message?.includes('At least one')
        || err?.message?.includes('image') || err?.message?.includes('images')
          ? 400
          : 500
      );
      if (!res.headersSent) {
        sendError(res, status, err?.message || 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          actualPort = addr.port;
        }
        resolve();
      });
    });
    return { host, port: actualPort, url: `http://${host}:${actualPort}` };
  }

  async function stop() {
    for (const client of Array.from(sseClients)) {
      client.cleanup();
      if (!client.res.writableEnded) {
        client.res.end();
      }
    }
    for (const poller of roomPollers.values()) {
      clearInterval(poller.timer);
    }
    roomPollers.clear();
    await hub.dispose();
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  return {
    server,
    store,
    hub,
    orchestrator,
    start,
    stop,
    getPort: () => actualPort,
    version,
  };
}
