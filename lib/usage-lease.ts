import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function readMap<T>(file: string): Record<string, T> {
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  throw new Error('invalid usage cache');
}

function live(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// Serialize stealers of this inode, not of a replacement at the same path.
function reclaim(lock: string, cap: number) {
  const old = statSync(lock);
  const age = Date.now() - old.mtimeMs;
  if (age < 60_000) return false;
  const claim = `${lock}.claim.${old.ino}`;
  // A stealer killed mid-claim leaves its claim behind: drop one older than a minute.
  try { if (Date.now() - statSync(claim).mtimeMs > 60_000) rmSync(claim, { recursive: true }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  mkdirSync(claim);
  try {
    const current = statSync(lock);
    if (current.ino !== old.ino || current.mtimeMs !== old.mtimeMs) return false;
    try {
      const owner = readFileSync(join(lock, 'owner'), 'utf8');
      const pid = Number(/^([1-9]\d*):[^:]+$/.exec(owner)?.[1]);
      // Past the cap plus a minute with no heartbeat, a live pid is a reused one.
      if (pid <= 0x7fffffff && live(pid) && age <= cap + 60_000) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const retired = `${lock}.${randomUUID()}`;
    renameSync(lock, retired);
    rmSync(retired, { recursive: true });
    return true;
  } finally { rmSync(claim, { recursive: true }); }
}

export function acquire(file: string, pulse = 15_000, cap = 600_000) {
  const dir = dirname(file);
  const lock = join(dir, 'usage-cache.lock');
  const owner = join(lock, 'owner');
  const id = `${process.pid}:${randomUUID()}`;
  try {
    mkdirSync(dir, { recursive: true });
    try { mkdirSync(lock); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || !reclaim(lock, cap)) return;
      mkdirSync(lock);
    }
    writeFileSync(owner, id, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (['EEXIST', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? '')) return;
    throw err;
  }
  const end = performance.now() + cap;
  function owned() {
    try { return readFileSync(owner, 'utf8') === id; } catch { return false; }
  }
  const timer = setInterval(() => {
    if (!owned()) return clearInterval(timer);
    try {
      // Relinquish the owner marker on expiry; a stale lease is reclaimable even if pi is alive.
      if (performance.now() >= end) {
        clearInterval(timer);
        const mtime = statSync(lock).mtime;
        rmSync(owner);
        utimesSync(lock, mtime, mtime);
      } else {
        const now = new Date();
        utimesSync(lock, now, now);
      }
    } catch { clearInterval(timer); }
  }, pulse).unref();
  const after: (() => Promise<unknown>)[] = [];
  return {
    afterRelease(task: () => Promise<unknown>) { after.push(task); },
    // Keep the small read/merge/rename synchronous: parallel promises never interleave writes.
    merge(entries: Record<string, unknown>, target = file) {
      if (!owned()) throw new Error('lost usage lease');
      const next = { ...readMap(target), ...entries };
      const tmp = `${target}.tmp.${randomUUID()}`;
      try {
        writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        if (!owned() || performance.now() >= end) throw new Error('lost usage lease');
        renameSync(tmp, target);
      } finally { rmSync(tmp, { force: true }); }
    },
    release() {
      clearInterval(timer);
      if (!owned()) return;
      const retired = `${lock}.${randomUUID()}`;
      renameSync(lock, retired);
      rmSync(retired, { recursive: true });
      for (const task of after) void task().catch(() => {});
    },
  };
}
export type Lease = NonNullable<ReturnType<typeof acquire>>;

export async function waitForLease(file: string, limit = 15_000) {
  const end = performance.now() + limit;
  do {
    const lease = acquire(file);
    if (lease) return lease;
    await delay(50 + Math.random() * 100);
  } while (performance.now() < end);
}
