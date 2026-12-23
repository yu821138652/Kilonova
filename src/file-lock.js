import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

async function inspect(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    const raw = await handle.readFile('utf8');
    // Older provider locks were empty. Identify those by file identity.
    if (!raw) return { empty: true, ino: stat.ino, updatedAt: stat.mtimeMs };
    const record = JSON.parse(raw);
    return { ...record, updatedAt: Number(record.updatedAt) || Date.parse(record.updatedAt) || stat.mtimeMs };
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  } finally { await handle?.close(); }
}

async function reap(file, staleMs) {
  const old = await inspect(file);
  if (!old) return false;
  // A contender can observe the short gap between open('wx') and the first write.
  const minAge = old.empty ? Math.max(1000, staleMs) : staleMs;
  if (Date.now() - old.updatedAt < minAge || (!old.empty && alive(old.pid))) return false;
  // Serialize competing reclaimers. Recheck ownership after acquiring the guard.
  try {
    return await withFileLock(file + '.reap', async () => {
      const current = await inspect(file);
      if (!current || (old.empty ? !current.empty || current.ino !== old.ino : current.token !== old.token)) return false;
      if (Date.now() - current.updatedAt < minAge || (!current.empty && alive(current.pid))) return false;
      await fs.unlink(file);
      return true;
    }, { timeoutMs: 0, staleMs });
  } catch (err) {
    if (err.code === 'ELOCKED') return false;
    throw err;
  }
}

async function acquire(file, { owner, timeoutMs = 10000, staleMs = 5000, retryMs = 15, heartbeatMs = 0 }) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let handle;
  while (!handle) {
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (await reap(file, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Lock busy: ' + path.basename(file)), { code: 'ELOCKED' });
      }
      await delay(retryMs);
    }
  }
  const record = { pid: process.pid, token: randomUUID(), owner, createdAt: Date.now(), updatedAt: Date.now() };
  const refresh = async () => {
    record.updatedAt = Date.now();
    // Write via the original handle, never by path into a replacement lease.
    const bytes = Buffer.from(JSON.stringify(record));
    await handle.write(bytes, 0, bytes.length, 0);
  };
  try { await refresh(); }
  catch (err) {
    await handle.close();
    await fs.unlink(file).catch(() => {});
    throw err;
  }
  let pending;
  const timer = heartbeatMs > 0 ? setInterval(() => {
    if (!pending) pending = refresh().catch(() => {}).finally(() => { pending = null; });
  }, heartbeatMs) : null;
  timer?.unref();
  let released;
  return () => released ??= (async () => {
    clearInterval(timer);
    await pending;
    await handle.close();
    if ((await inspect(file))?.token === record.token) await fs.unlink(file);
  })();
}

export async function withFileLock(lockPath, fn, options = {}) {
  const release = await acquire(lockPath, options);
  try { return await fn(); }
  finally { await release(); }
}

export function acquireProcessLease(leasePath, { owner, heartbeatMs = 2000, staleMs = 10000 } = {}) {
  return acquire(leasePath, { owner, heartbeatMs, staleMs, timeoutMs: 0 });
}
