import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DATA_DIR, RoomStore } from './store.js';
import { OrchestratorManager } from './orchestrator.js';
import { SharedHub } from './hub.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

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

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const HUB_POLL_INTERVAL_MS = 1500;

async function readPackageVersion() {
  try {
    const raw = await fs.readFile(PACKAGE_JSON_PATH, 'utf8');
    return JSON.parse(raw).version || '0.2.0';
  } catch {
    return '0.2.0';
  }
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
} = {}) {
  const version = await readPackageVersion();
  const store = new RoomStore(dataDir);
  await store.init();

  const hub = new SharedHub({
    store,
    detectClisFn,
    adapterFactories,
  });
  await hub.init();

  const orchestrator = new OrchestratorManager({
    store,
    detectClisFn,
    adapterFactories,
  });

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
    const sigs = {
      ledger: await getFileSig(path.join(roomDir, 'ledger.json')),
      leases: await getFileSig(path.join(roomDir, 'leases.json')),
      jobs: await getFileSig(path.join(roomDir, 'jobs.json')),
    };

    const record = { count: 1, timer: null, sigs, busy: false };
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

      // Rooms collection
      if (pathname === '/api/rooms') {
        if (method === 'GET') {
          const rooms = await orchestrator.listRooms();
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
          const deleted = await orchestrator.deleteRoom(roomId);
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

        // GET /api/rooms/:id
        if (method === 'GET' && !subPath) {
          const snapshot = await session.getSnapshot();
          sendJson(res, 200, snapshot);
          return;
        }

        // PATCH /api/rooms/:id
        if (method === 'PATCH' && !subPath) {
          const body = await readJsonBody(req);
          const room = await session.updateRoomConfig(body);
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

          const snapshot = await session.getSnapshot();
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
            target: body.target,
            mode: body.mode,
          });
          sendJson(res, 200, { ok: true, message });
          return;
        }

        // POST /api/rooms/:id/interrupt
        if (method === 'POST' && subPath === 'interrupt') {
          await session.interrupt();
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
    await orchestrator.disposeAll();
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
