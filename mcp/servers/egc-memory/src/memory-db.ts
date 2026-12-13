import { Database } from 'sqlite';
import { openCompatDatabase, enableWalBestEffort } from './sqlite-compat';
import path from 'node:path';
import fs from 'node:fs';
import { log, ensurePrivateDir, hideEgcRootOnWindows } from './memory-logging';
import { resolveHome } from './home';
import { createSearchIndex, rebuildSearchIndex, createLessonsSearchIndex, rebuildLessonsSearchIndex } from './search.js';
import { createSessionBusTables } from './session-bus';
import { createWorkingMemoryTable, createWorkingMemoryExpiryIndex } from './working-memory';
import { forkKeyOf, projectKeyOf } from './sync/records';
import { SQLiteArbitrationQueue } from './write-queue';

let searchIndexReady = false;
let lessonsSearchIndexReady = false;

export function isSearchIndexReady(): boolean {
  return searchIndexReady;
}

export function isLessonsSearchIndexReady(): boolean {
  return lessonsSearchIndexReady;
}

// FTS5 sync triggers written by an FTS5-capable engine (decisions_fts_after_*,
// lessons_fts_after_*) reference the virtual table on every write, so a
// build without FTS5 has to remove them to keep inserting at all.
export interface FtsIndexSpec {
  version: number;
  triggerPrefix: string;
  table: string;
  create: (db: Database) => Promise<void>;
  rebuild: (db: Database) => Promise<void>;
  fallbackNote: string;
}

// The reads of the start step to their end: a statement stopped at its first
// row keeps a read transaction open until the driver finalizes it on its own
// thread, and a write asked meanwhile is refused at once, busy handler aside,
// when another connection holds the lock. So the start never reads with get.
async function readOne<T>(db: Database, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const rows = await db.all<T[]>(sql, params);
  return rows[0];
}

async function hasMigration(db: Database, version: number): Promise<boolean> {
  return (await readOne(db, 'SELECT version FROM schema_migrations WHERE version = ?', [version])) !== undefined;
}

// Creates or repairs one FTS5 index and reports whether it is usable. The
// statements are idempotent, so they run on every start: a build without
// FTS5 drops the sync triggers (they would break every write) and the next
// FTS5-capable start puts them back and backfills the index.
export async function ensureFtsIndex(db: Database, spec: FtsIndexSpec): Promise<boolean> {
  let recorded = await hasMigration(db, spec.version);
  try {
    const triggers = await countFtsTriggers(db, spec.triggerPrefix);
    // A start without FTS5 dropped the triggers of an index already recorded.
    // The marker goes first, so the index is recorded again only once it is
    // rebuilt, whatever interrupts the repair between the triggers and that.
    if (recorded && triggers < 3) {
      await db.run('DELETE FROM schema_migrations WHERE version = ?', [spec.version]);
      recorded = false;
    }
    await spec.create(db);
    // IF NOT EXISTS leaves an existing index untouched without loading the
    // module, so touch the virtual table to learn whether FTS5 is here.
    await db.all(`SELECT 1 FROM ${spec.table} LIMIT 1`);
    if (!recorded) {
      await spec.rebuild(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)', [spec.version]);
    }
    return true;
  } catch (e) {
    // A store busy under another writer says nothing about FTS5: the error
    // goes up to the wait at the migrations instead of degrading the search
    // of this process for its whole life.
    if (isBusyError(e)) throw e;
    await dropFtsTriggers(db, spec.triggerPrefix);
    log('WARN', spec.fallbackNote, { error: String(e) });
    return false;
  }
}

async function countFtsTriggers(db: Database, prefix: string): Promise<number> {
  const row = await readOne<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE ?", [`${prefix}%`]);
  return Number(row?.n ?? 0);
}

async function dropFtsTriggers(db: Database, prefix: string): Promise<void> {
  for (const suffix of ['insert', 'delete', 'update']) {
    try {
      await db.exec(`DROP TRIGGER IF EXISTS ${prefix}${suffix}`); // NOSONAR: sequential by design, DDL statements on the same sqlite handle, run one at a time to avoid lock contention
    } catch (error) {
      log('WARN', 'Could not drop an FTS5 sync trigger', { trigger: `${prefix}${suffix}`, error: String(error) });
    }
  }
}

// ============================================================================
// SQLite Arbitration & Message Queue (Cross-Runtime Synchronization)
// Orchestrates shared memory writes with exponential backoff to prevent IDE crashes
// ============================================================================
export const writeArbitrator = new SQLiteArbitrationQueue({ log });

// ============================================================================
// Boot & Migrations
// ============================================================================
export function clearStaleMigrationLock(lockFile: string) {
  if (!fs.existsSync(lockFile)) return;
  try {
    const storedPid = Number.parseInt(fs.readFileSync(lockFile, 'utf-8').trim(), 10);
    if (!Number.isNaN(storedPid) && storedPid !== process.pid) {
      // Check if the PID is still alive (POSIX: signal 0 = probe only)
      let alive = false;
      try { process.kill(storedPid, 0); alive = true; } catch (_) { // NOSONAR: probe failure means the PID is dead
        // non-critical: if signal probe fails, treat PID as dead and clear lock
      }
      if (!alive) fs.unlinkSync(lockFile);
    }
  } catch (e) {
    // non-critical: if lock file is unreadable, proceed and attempt to acquire
    console.error('[EGC memory] Could not read migration lock file:', String(e));
  }
}

export async function acquireMigrationLock(lockFile: string): Promise<void> {
  let locked = false;
  let retries = 50;
  while (!locked && retries > 0) {
    try {
      fs.writeFileSync(lockFile, process.pid.toString(), { flag: 'wx' });
      locked = true;
    } catch { // NOSONAR: lock contention is handled by the retry loop below
      retries--;
      await new Promise(r => setTimeout(r, 100)); // NOSONAR: the retries wait one after the other on purpose (S9382)
    }
  }
  if (!locked) throw new Error('Timeout acquiring migration lock');
}

const RECORD_TABLES = ['lessons', 'decisions', 'working_memory'] as const;

// The projects already in the three tables get their key from their path,
// so the records written before the sync carried them name their repository.
async function backfillProjectKeys(db: Database): Promise<void> {
  const perTable = await Promise.all(RECORD_TABLES.map(table =>
    db.all<{ project_path: string }[]>(`SELECT DISTINCT project_path FROM ${table} WHERE project_path IS NOT NULL AND project_key IS NULL`) // NOSONAR: the table is one of three fixed names
  ));
  const updates: Promise<unknown>[] = [];
  RECORD_TABLES.forEach((table, index) => {
    for (const { project_path: projectPath } of perTable[index]) {
      const key = projectKeyOf(projectPath);
      if (key) updates.push(db.run(`UPDATE ${table} SET project_key = ? WHERE project_path = ? AND project_key IS NULL`, [key, projectPath])); // NOSONAR: the table is one of three fixed names
    }
  });
  await Promise.all(updates);
}

// At every start, since a remote or an upstream can be named at any time:
// the records of a project without a key take the key of their path, and the
// records a fork wrote under its own address, before the repository it was
// forked from named it, take the key of the original (the ones that arrive
// under the former key from a machine that has not named it yet follow at
// the next start). The records of a fork of that fork, which keeps naming it
// as its upstream, keep its address.
export async function rekeyProjectRecords(db: Database): Promise<void> {
  const perTable = await Promise.all(RECORD_TABLES.map(table =>
    db.all<{ project_path: string }[]>(`SELECT DISTINCT project_path FROM ${table} WHERE project_path IS NOT NULL`) // NOSONAR: the table is one of three fixed names
  ));
  const keyed = perTable.map(rows => rows.map(row => row.project_path).map(projectPath => ({ projectPath, key: projectKeyOf(projectPath) })).filter((entry): entry is { projectPath: string; key: string } => entry.key !== null));
  // First every row without a key takes the key of its path, then the rows
  // of a fork move: a clone of the fork without the upstream, backfilled in
  // this same pass, moves with them whatever the order of the paths.
  await Promise.all(RECORD_TABLES.flatMap((table, index) => keyed[index].map(({ projectPath, key }) =>
    db.run(`UPDATE ${table} SET project_key = ? WHERE project_path = ? AND project_key IS NULL`, [key, projectPath]) // NOSONAR: the table is one of three fixed names
  )));
  await Promise.all(RECORD_TABLES.flatMap((table, index) => keyed[index].flatMap(({ projectPath, key }) => {
    const former = forkKeyOf(projectPath);
    if (!former) return [];
    // The rows of a fork of this fork on this machine (a checkout that names
    // this fork as its upstream) and of a clone of that one keep their key:
    // forks of forks are followed one level, from a checkout to its own
    // upstream. Every other row moves with the fork: a clone of this fork
    // without the upstream, and the rows from other machines, whose path is
    // not here.
    const local = keyed[index].filter(entry => fs.existsSync(entry.projectPath));
    const childForks = local.filter(entry => entry.key === former && forkKeyOf(entry.projectPath) !== null);
    const childAddresses = new Set(childForks.map(entry => forkKeyOf(entry.projectPath)));
    const kept = local.filter(entry => childForks.includes(entry) || childAddresses.has(entry.key)).map(entry => entry.projectPath);
    const keep = kept.length > 0 ? ` AND (project_path IS NULL OR project_path NOT IN (${kept.map(() => '?').join(', ')}))` : '';
    return [db.run(`UPDATE ${table} SET project_key = ? WHERE project_key = ?${keep}`, [key, former, ...kept])]; // NOSONAR: the table is one of three fixed names and the rest are placeholders
  })));
}

interface ColumnSpec { table: string; column: string; definition: string }

// The columns of migration 15, on the three tables the records come from.
const RECORD_COLUMNS: readonly ColumnSpec[] = [
  { table: 'decisions', column: 'record_id', definition: 'TEXT' },
  { table: 'decisions', column: 'project_key', definition: 'TEXT' },
  { table: 'decisions', column: 'machine_label', definition: 'TEXT' },
  { table: 'lessons', column: 'project_key', definition: 'TEXT' },
  { table: 'lessons', column: 'machine_label', definition: 'TEXT' },
  { table: 'working_memory', column: 'project_key', definition: 'TEXT' },
  { table: 'working_memory', column: 'machine_label', definition: 'TEXT' },
  { table: 'working_memory', column: 'updated_at', definition: 'INTEGER NOT NULL DEFAULT 0' },
];

// A column added once: a start cut short before the marker of its migration
// finds the columns it added already, and a table created with them finds
// nothing to add. What beforeAdd does runs once, right before a column is
// added, and not at all for a column in place.
async function addColumnIfMissing(db: Database, spec: ColumnSpec, beforeAdd?: () => Promise<void>): Promise<void> {
  const columns = await db.all<{ name: string }[]>(`PRAGMA table_info(${spec.table})`); // NOSONAR: the table is one of three fixed names
  if (columns.some(column => column.name === spec.column)) return;
  if (beforeAdd) await beforeAdd();
  await db.exec(`ALTER TABLE ${spec.table} ADD COLUMN ${spec.column} ${spec.definition}`); // NOSONAR: names and definitions from the fixed list above
}

// The columns the records of the team sync read, checked at every start and
// not only under the marker of migration 15: a store that recorded that
// marker while one of them was still missing (a build of the branch that
// added them, before the list grew) never got it, and every push of the sync
// failed on it. Eight reads of a table description at each start pay for it.
// A column found missing takes the marker of migration 15 away first, so the
// rest of that migration (the record ids, their index, the project keys)
// runs again after the columns and the marker is written only once it held;
// a start cut short between the two leaves the marker away for the next.
async function ensureRecordColumns(db: Database): Promise<void> {
  let markerCleared = false;
  const clearMarker = async () => {
    if (markerCleared) return;
    await db.run('DELETE FROM schema_migrations WHERE version = ?', [15]);
    markerCleared = true;
  };
  await RECORD_COLUMNS.reduce((chain, spec) => chain.then(() => addColumnIfMissing(db, spec, clearMarker)), Promise.resolve());
}

// Migration 15: the records the team sync carries (lessons, decisions,
// working memory): a stable id for each decision, the key of the project by
// its remote on the three tables, so the same repository under two folders
// meets, the label of the machine a record was written on, and the time of
// each write of working memory. The columns come from ensureRecordColumns,
// run before this at every start; every step here resumes where a start cut
// short left it, so the marker is written only once all of them hold.
async function migrateRecords(db: Database): Promise<void> {
  await db.exec(`
    UPDATE decisions SET record_id = lower(hex(randomblob(16))) WHERE record_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_decisions_record_id ON decisions(record_id);
  `);
  await backfillProjectKeys(db);
}

async function runMigrations(db: Database, dbDir: string) {
  const lockFile = path.join(dbDir, 'migration.lock');

  clearStaleMigrationLock(lockFile);
  await acquireMigrationLock(lockFile);

  try {
    log('INFO', 'Running SQLite migrations');
    // The transaction begins as a write: a deferred one reads first, and
    // SQLite does not call the busy handler for a reader that asks to write,
    // so a server starting while another connection held the store died at
    // once with SQLITE_BUSY instead of waiting out the busy timeout.
    await db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO schema_migrations (version) VALUES (1);
      CREATE TABLE IF NOT EXISTS operational_state (id TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, context TEXT, decision TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP);
      COMMIT;
    `);

    // Migration 2: FTS5 index over decisions for BM25 keyword search.
    // Triggers keep the index in sync incrementally on every write; the
    // one-time rebuild backfills rows stored before this migration existed.
    searchIndexReady = await ensureFtsIndex(db, {
      version: 2,
      triggerPrefix: 'decisions_fts_after_',
      table: 'decisions_fts',
      create: createSearchIndex,
      rebuild: rebuildSearchIndex,
      fallbackNote: 'FTS5 unavailable, search_history falls back to substring matching',
    });

    // Migration 3: working_memory table for transient, TTL-bounded entries.
    const hasV3 = await hasMigration(db, 3);
    if (!hasV3) {
      await createWorkingMemoryTable(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (3)');
    }

    // Migration 4: lessons table with confidence decay support.
    const hasV4 = await hasMigration(db, 4);
    if (!hasV4) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS lessons (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          context TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.7,
          last_reinforced TEXT,
          last_recalled TEXT,
          created_at TEXT NOT NULL,
          tags TEXT,
          archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_lessons_confidence_created_at
          ON lessons (confidence DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_lessons_archived_confidence
          ON lessons (archived, confidence DESC);
      `);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (4)');
    }

    // Migration 5: FTS5 index over lessons for BM25 keyword search.
    // Mirrors the decisions_fts pattern; triggers keep the index in sync on
    // every write and a one-time rebuild backfills lessons from Migration 4.
    lessonsSearchIndexReady = await ensureFtsIndex(db, {
      version: 5,
      triggerPrefix: 'lessons_fts_after_',
      table: 'lessons_fts',
      create: createLessonsSearchIndex,
      rebuild: rebuildLessonsSearchIndex,
      fallbackNote: 'FTS5 unavailable for lessons, lesson_recall falls back to matching whole words of the query',
    });

    // Migration 6: project_path column in lessons for per-project lesson scoping.
    // The columns of 6, 7 and 9 are added only when missing: a start that
    // added one and was refused at its marker adds nothing twice when it
    // tries the migrations again.
    const hasV6 = await hasMigration(db, 6);
    if (!hasV6) {
      await addColumnIfMissing(db, { table: 'lessons', column: 'project_path', definition: 'TEXT' });
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (6)');
    }

    // Migration 7: project_path column in decisions for per-project scoping.
    const hasV7 = await hasMigration(db, 7);
    if (!hasV7) {
      await addColumnIfMissing(db, { table: 'decisions', column: 'project_path', definition: 'TEXT' });
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (7)');
    }

    // Migration 8: sessions table for time-aware session tracking.
    const hasV8 = await hasMigration(db, 8);
    if (!hasV8) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          project_path TEXT,
          tool TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT
        );
      `);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (8)');
    }

    // Migration 9: author column in lessons and decisions for team memory attribution.
    const hasV9 = await hasMigration(db, 9);
    if (!hasV9) {
      await addColumnIfMissing(db, { table: 'lessons', column: 'author', definition: 'TEXT DEFAULT NULL' });
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (9)');
    }

    // Migration 10: session bus tables for presence and cooperative path locks.
    const hasV10 = await hasMigration(db, 10);
    if (!hasV10) {
      await createSessionBusTables(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (10)');
    }

    // Migration 11: session bus event queue (bus_events, bus_event_cursors).
    // The shared creator only issues CREATE IF NOT EXISTS, so rerunning it is safe.
    const hasV11 = await hasMigration(db, 11);
    if (!hasV11) {
      await createSessionBusTables(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (11)');
    }

    // Migration 12: index on working_memory.expires_at, read by the sweep that
    // every working memory read now runs.
    const hasV12 = await hasMigration(db, 12);
    if (!hasV12) {
      await createWorkingMemoryExpiryIndex(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (12)');
    }

    // Migration 13: the mesh tables of the session bus (mesh_machines, the
    // presence of the other machines; mesh_boxes, the boxes already taken).
    // A database migrated before they existed gets them here.
    const hasV13 = await hasMigration(db, 13);
    if (!hasV13) {
      await createSessionBusTables(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (13)');
    }

    // Migration 14: mesh_locks, the paths the sessions of the other machines
    // hold, as their presence tells them.
    const hasV14 = await hasMigration(db, 14);
    if (!hasV14) {
      await createSessionBusTables(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (14)');
    }

    await ensureRecordColumns(db);

    // Migration 15: the records the team sync carries (migrateRecords above).
    const hasV15 = await hasMigration(db, 15);
    if (!hasV15) {
      await migrateRecords(db);
      await db.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (15)');
    }

    const bootRow = await readOne<{value: string}>(db, 'SELECT value FROM operational_state WHERE id = ?', ['server_boot_count']);
    const bootCount = bootRow ? Number.parseInt(bootRow.value, 10) + 1 : 1;
    await db.run('INSERT OR REPLACE INTO operational_state (id, value) VALUES (?, ?)', ['server_boot_count', String(bootCount)]);
  } finally {
    try { fs.unlinkSync(lockFile); } catch(e) {
      // non-critical: stale lock will be cleaned up on next boot
      console.error('[EGC memory] Could not remove migration lock:', String(e));
    }
  }
}

// Note (BUG-08): The MCP memory server uses `~/.egc/memory/state.db` whereas
// the standard harness state-store logic (resolveStateStoreDbPath) uses
// `~/.egc/egc/state.db`. This is a known architectural divergence where
// CLI/harness telemetry and MCP memory state are stored in separate SQLite DBs.
// A doctor check in scripts/doctor.js warns when these databases diverge.
// Single source of truth for the memory store location: getDb() opens the
// database here and the mesh transport watches the same path for changes.
export function getMemoryDbDir(): string {
  return path.join(resolveHome(), '.egc', 'memory');
}

// SQLite refuses a write at once, busy handler aside, when the connection that
// asks still holds a read transaction: a statement of the start stepped to a
// row and not yet finalized by the driver, which finalizes on its own thread,
// leaves one open for a moment, and another process writing at that moment
// turned the start into a fatal error. The migrations are idempotent, so a
// start that meets a busy store at them tries again while the wait lasts; the
// wait is read from the clock, not counted in attempts, so a lock held past it
// fails the start once instead of stalling it for minutes.
const MIGRATION_BUSY_WAIT_MS = 5000;
const MIGRATION_BUSY_RETRY_MS = 250;

// The clock, the sleep and the migration can be stood in for by a test of
// the wait.
export interface MigrationWaitOptions {
  waitMs?: number;
  retryMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  run?: (db: Database, dbDir: string) => Promise<void>;
}

function isBusyError(error: unknown): boolean {
  const failure = error as { code?: string; message?: string } | null;
  const code = typeof failure?.code === 'string' ? failure.code : '';
  return code.startsWith('SQLITE_BUSY') || /SQLITE_BUSY|database is locked/.test(String(failure?.message ?? error ?? ''));
}

// A run is tried again only while a whole retry step of the wait remains, and
// never once the wait is over, so the start fails within the wait plus the
// busy timeout of a run already in flight, whatever the clock says about a
// busy timeout that returned a hair early or a sleep that woke late.
export async function runMigrationsWaiting(db: Database, dbDir: string, options: MigrationWaitOptions = {}): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const run = options.run ?? runMigrations;
  const retryMs = options.retryMs ?? MIGRATION_BUSY_RETRY_MS;
  const deadline = now() + (options.waitMs ?? MIGRATION_BUSY_WAIT_MS);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await run(db, dbDir); // NOSONAR: the runs wait one after the other on purpose (S9382)
      return;
    } catch (error) {
      if (!isBusyError(error) || deadline - now() <= retryMs) throw error;
      log('WARN', 'The store was busy at the migrations; trying again', { attempt });
      await sleep(retryMs); // NOSONAR: the retries wait one after the other on purpose (S9382)
      if (deadline - now() <= 0) throw error;
    }
  }
}

let dbInstance: Database | null = null;
let dbInitPromise: Promise<Database> | null = null;

export async function getDb(): Promise<Database> {
  if (dbInstance) return dbInstance;
  if (dbInitPromise !== null) return dbInitPromise;

  dbInitPromise = (async () => {
    try {
      const dbDir = getMemoryDbDir();
      ensurePrivateDir(dbDir);
      hideEgcRootOnWindows();

      const dbPath = path.join(dbDir, 'state.db');
      dbInstance = await openCompatDatabase(dbPath, 'egc-memory');

      // The wait goes in before anything that takes the store's lock. The
      // switch to WAL needs the file to itself and the busy handler does not
      // always cover it, so it is retried and, failing that, left to the next
      // opener instead of failing the server's start.
      await dbInstance.exec('PRAGMA busy_timeout = 5000;');
      await enableWalBestEffort(dbInstance);
      await dbInstance.exec('PRAGMA synchronous = NORMAL;');
      await dbInstance.exec('PRAGMA foreign_keys = ON;');

      await runMigrationsWaiting(dbInstance, dbDir);
      await rekeyProjectRecords(dbInstance);
      return dbInstance;
    } catch (error) {
      dbInitPromise = null;
      dbInstance = null;
      throw error;
    }
  })();

  return dbInitPromise;
}

export async function closeDb(): Promise<void> {
  if (dbInstance) {
    await dbInstance.close();
    log('INFO', 'SQLite handle closed');
  }
}

export async function getMaintenanceState(db: Database, key: string): Promise<string | null> {
  const row = await db.get<{value: string}>('SELECT value FROM operational_state WHERE id = ?', [key]);
  return row?.value ?? null;
}

export async function setMaintenanceState(db: Database, key: string, value: string): Promise<void> {
  await db.run('INSERT OR REPLACE INTO operational_state (id, value) VALUES (?, ?)', [key, value]);
}
