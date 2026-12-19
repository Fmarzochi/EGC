// What the mesh carries between the machines of a team about their
// sessions and their locks, and how each arrival is cleaned before it is
// kept: a field is a string of a bounded length or nothing, a number is
// within its range, and the rest of the record is dropped. Nothing here
// touches the bus itself, so the bus and the bridge both read from here.

export const MAX_LOCK_TTL_SECONDS = 3600;

// A session as the mesh carries it, with the identity of its project so
// another machine can match it against its own checkouts.
export interface RemoteSession {
  id: string;
  project_path: string | null;
  project_key: string | null;
  territory: string | null;
  started_at: string;
  heartbeat_at: string;
}

export function cleanRemoteSession(value: unknown): RemoteSession | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const text = (field: unknown, max: number): string | null => (typeof field === 'string' && field ? field.slice(0, max) : null);
  const id = text(record.id, 200);
  if (!id) return null;
  return {
    id,
    project_path: text(record.project_path, 1000),
    project_key: text(record.project_key, 300),
    territory: text(record.territory, 500),
    started_at: text(record.started_at, 40) ?? '',
    heartbeat_at: text(record.heartbeat_at, 40) ?? '',
  };
}

export interface SharedLock {
  project_key: string;
  relative_path: string;
  session_id: string;
  acquired_at: string;
  ttl_seconds: number;
}

export function cleanSharedLock(value: unknown): SharedLock | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const text = (field: unknown, max: number): string | null => (typeof field === 'string' && field ? field.slice(0, max) : null);
  const projectKey = text(record.project_key, 300);
  const relative = text(record.relative_path, 1000);
  const sessionId = text(record.session_id, 200);
  const acquiredAt = text(record.acquired_at, 40);
  const ttl = Number(record.ttl_seconds);
  if (!projectKey || !relative || !sessionId || !acquiredAt || !Number.isFinite(ttl)) return null;
  return { project_key: projectKey, relative_path: relative, session_id: sessionId, acquired_at: acquiredAt, ttl_seconds: Math.min(Math.max(Math.trunc(ttl), 1), MAX_LOCK_TTL_SECONDS) };
}

// Whether two relative paths are one, or one lies under the other.
export function overlapsRelative(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// The case of a path folded for a comparison: composed, as a disk may hand
// a name decomposed, then upper and lower, so a letter with more than one
// lower form (the Greek sigma, final or not) meets its other forms, and
// composed again, since a case change can decompose a letter. A letter that
// expands when cased (the German sharp s and ss) meets its expansion too:
// more than a disk equates, which refuses a claim it need not, the safe
// side across machines, and the refusal names the path that was held.
export function foldPathCase(value: string): string {
  return value.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}
