import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from '../home';

// One team sync at a time on this machine. The syncs of this process queue
// behind each other, and the processes (the server of another session, the
// hook at the end of a response, `egc team sync`) take turns through a lock
// file beside the checkout, so two of them never run git in the same
// checkout at once: the second would fail on the index lock of the first and
// report a push that did not happen. A lock left by a process that is gone
// is taken over; one held by a live process is waited for, up to the wait
// below, well over what a sync takes.
export const SYNC_LOCK_WAIT_MS = 90_000;
export const SYNC_LOCK_POLL_MS = 100;

export interface SyncLockOptions {
  lockFile?: string;
  waitMs?: number;
}

export function syncLockPath(): string {
  return path.join(resolveHome(), '.egc', 'team-sync.lock');
}

// Whether the process named in the lock is still there. A lock that names
// this process is a leftover of a run that ended without releasing it: the
// syncs of this process queue, so a live one never meets its own lock.
function holderAlive(lockFile: string): boolean {
  let pid = Number.NaN;
  try {
    pid = Number.parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process of another account answers EPERM to the probe: it is there.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function acquire(lockFile: string, waitMs: number): Promise<void> {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (!holderAlive(lockFile)) {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // taken over by another waiter first
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Another team sync has held ${lockFile} for ${Math.round(waitMs / 1000)} s; nothing was synced this time.`);
    }
    await sleep(SYNC_LOCK_POLL_MS);
  }
}

let turns: Promise<unknown> = Promise.resolve();

export function withTeamSyncLock<T>(fn: () => Promise<T>, options: SyncLockOptions = {}): Promise<T> {
  const lockFile = options.lockFile ?? syncLockPath();
  const waitMs = options.waitMs ?? SYNC_LOCK_WAIT_MS;
  const turn = turns.then(async () => {
    await acquire(lockFile, waitMs);
    try {
      return await fn();
    } finally {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // already gone
      }
    }
  });
  turns = turn.catch(() => undefined);
  return turn;
}
