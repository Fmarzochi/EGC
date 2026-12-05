import { createRequire } from 'node:module';
import path from 'node:path';
import { resolveHome } from '../home';

// One team sync at a time on this machine. The syncs of this process and of
// the others (the server of another session, the hook at the end of a
// response, `egc team sync`) take turns through a lock file beside the
// checkout, so two of them never run git in the same checkout at once: the
// second would fail on the index lock of the first and report a push that
// did not happen. The lock is the one of the state store
// (scripts/lib/state-store/sqlite-compat-lock.js): taken with an exclusive
// create, released by its owner alone, a file still empty treated as held,
// a holder that is gone reclaimed (a sync is safe to run again), a live
// holder waited for up to the wait below, well over what a sync takes.
export const SYNC_LOCK_WAIT_MS = 90_000;
export const SYNC_LOCK_POLL_MS = 100;

export interface SyncLockOptions {
  lockFile?: string;
  waitMs?: number;
}

type LockModule = {
  acquireFileLock(lockPath: string, options?: { timeoutMs?: number; retryIntervalMs?: number; reclaimDead?: boolean }): Promise<string>;
  releaseFileLock(lockPath: string, token: string): void;
};

// The package ships scripts/ next to mcp/servers/*/build, so the relative
// path holds in a checkout and in a global npm install alike.
const load = createRequire(__filename);
const locks = load('../../../../../scripts/lib/state-store/sqlite-compat-lock.js') as LockModule;

export function syncLockPath(): string {
  return path.join(resolveHome(), '.egc', 'team-sync.lock');
}

export async function withTeamSyncLock<T>(fn: () => Promise<T>, options: SyncLockOptions = {}): Promise<T> {
  const lockFile = options.lockFile ?? syncLockPath();
  const waitMs = options.waitMs ?? SYNC_LOCK_WAIT_MS;
  let token: string;
  try {
    token = await locks.acquireFileLock(lockFile, { timeoutMs: waitMs, retryIntervalMs: SYNC_LOCK_POLL_MS, reclaimDead: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!/Lock timeout/.test(reason)) throw error;
    throw new Error(`Another team sync has held ${lockFile} for ${Math.round(waitMs / 1000)} s; nothing was synced this time.`, { cause: error });
  }
  try {
    return await fn();
  } finally {
    locks.releaseFileLock(lockFile, token);
  }
}
