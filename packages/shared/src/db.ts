import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TIMEZONE, normalizeTimeZone } from './time.js';
import { DEMO_READ_KEY, hashApiKey } from './apikeys.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Walk up from module location (works from packages/shared/dist or node_modules/@mga/shared/dist). */
export function findMgaProjectRoot(startDir = __dirname): string {
  let dir = resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === 'mga') return dir;
      } catch {
        /* try parent */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir, '../../..');
}

export const PROJECT_ROOT = findMgaProjectRoot();
export const DEFAULT_DB_PATH = resolve(PROJECT_ROOT, 'data/mga.db');

/** Resolve MGA_DB_PATH relative to project root so all services share one DB. */
export function resolveDbPath(): string {
  const raw = process.env.MGA_DB_PATH;
  if (!raw) return DEFAULT_DB_PATH;
  if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) {
    return resolve(raw);
  }
  return resolve(PROJECT_ROOT, raw);
}

export type MgaDatabase = DatabaseSync;

/**
 * busy_timeout for plain statements. node:sqlite is synchronous, so SQLite's busy handler
 * blocks the whole event loop while it waits: keep it short. Transactions on hot paths use
 * withTransactionAsync, which waits for the write lock without blocking.
 */
const DEFAULT_BUSY_MS = 2_000;
const busyMsByDb = new WeakMap<MgaDatabase, number>();

function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; errcode?: number; message?: string };
  return (
    e.errcode === 5 ||
    e.code === 'SQLITE_BUSY' ||
    (e.code === 'ERR_SQLITE_ERROR' && /locked|busy/i.test(String(e.message ?? '')))
  );
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Blocking sleep without burning CPU (scripts only; services use withTransactionAsync). */
function blockingSleep(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function openDb(dbPath = resolveDbPath()): MgaDatabase {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // busy_timeout first: when several services start together on a fresh database, switching to
  // WAL needs an exclusive lock and must wait for the others instead of failing at once.
  const raw = Number(process.env.MGA_DB_BUSY_MS ?? DEFAULT_BUSY_MS);
  const busyMs = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_BUSY_MS;
  db.exec(`PRAGMA busy_timeout = ${busyMs}`);
  busyMsByDb.set(db, busyMs);
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      break;
    } catch (err) {
      if (!isSqliteBusy(err) || attempt >= 20) throw err;
      blockingSleep(50 + Math.floor(Math.random() * 50)); // startup only
    }
  }
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  // Cap the WAL file: after each checkpoint resets it, SQLite truncates it to this size, so a
  // burst (or a long reader delaying checkpoints) cannot leave a huge WAL behind for good.
  const walLimitMb = Number(process.env.MGA_DB_WAL_LIMIT_MB ?? 64);
  if (Number.isFinite(walLimitMb) && walLimitMb > 0) {
    db.exec(`PRAGMA journal_size_limit = ${Math.floor(walLimitMb * 1024 * 1024)}`);
  }
  return db;
}

/** Run `fn` with busy_timeout = 0 (fail fast instead of blocking the event loop). */
export function withoutBusyWait<T>(db: MgaDatabase, fn: () => T): T {
  db.exec('PRAGMA busy_timeout = 0');
  try {
    return fn();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${busyMsByDb.get(db) ?? DEFAULT_BUSY_MS}`);
  }
}

function runInTransaction<T>(db: MgaDatabase, fn: () => T): T {
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* connection may already be rolled back */
    }
    throw err;
  }
}

/**
 * Run `fn` in a write transaction without blocking the event loop while another process holds
 * the write lock: BEGIN IMMEDIATE is tried with busy_timeout = 0 and retried after an async
 * backoff (up to MGA_DB_TX_WAIT_MS, default 10s).
 *
 * `fn` itself stays synchronous on purpose: nothing else on this connection can run between
 * BEGIN and COMMIT, so concurrent requests never interleave statements into one transaction.
 */
export async function withTransactionAsync<T>(db: MgaDatabase, fn: () => T): Promise<T> {
  const budgetMs = Number(process.env.MGA_DB_TX_WAIT_MS ?? 10_000);
  const busyMs = busyMsByDb.get(db) ?? DEFAULT_BUSY_MS;
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    let began = false;
    db.exec('PRAGMA busy_timeout = 0');
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
    } catch (err) {
      if (!isSqliteBusy(err)) throw err;
      if (Date.now() - started >= budgetMs) throw err;
    } finally {
      db.exec(`PRAGMA busy_timeout = ${busyMs}`);
    }
    if (began) return runInTransaction(db, fn);
    await sleep(Math.min(5 * 2 ** attempt, 250) + Math.floor(Math.random() * 10));
  }
}

/**
 * Blocking variant for one-off scripts (rebuild, anonymize). Services must use
 * withTransactionAsync so a busy database never stalls request handling.
 */
export function withTransaction(db: MgaDatabase, fn: () => void): void {
  const maxRetries = Number(process.env.MGA_DB_TX_RETRIES ?? 8);
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (!isSqliteBusy(err) || attempt >= maxRetries) throw err;
      blockingSleep(25 * Math.pow(2, attempt) + Math.floor(Math.random() * 25));
      continue;
    }
    runInTransaction(db, fn);
    return;
  }
}

function migrateEventRawColumns(db: MgaDatabase): void {
  const columns = db.prepare(`PRAGMA table_info(event_raw)`).all() as { name: string }[];
  const names = new Set(columns.map((c) => c.name));
  if (!names.has('client_ip')) {
    db.exec(`ALTER TABLE event_raw ADD COLUMN client_ip TEXT`);
  }
}

function migrateSiteColumns(db: MgaDatabase): void {
  const columns = db.prepare(`PRAGMA table_info(analytics_sites)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === 'timezone')) {
    db.exec(`ALTER TABLE analytics_sites ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'`);
    // Existing sites get the deployment default (MGA_DEFAULT_TIMEZONE, else Asia/Taipei).
    db.prepare(`UPDATE analytics_sites SET timezone = ?`).run(DEFAULT_TIMEZONE);
  }
}

/** Add columns introduced after a table was first created (older databases). */
function addMissingColumns(db: MgaDatabase, table: string, columns: Record<string, string>): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
  );
  for (const [name, def] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  }
}

/**
 * Create / migrate the schema and seed demo rows. Runs in one write transaction, so services
 * starting at the same time on a fresh database initialize one after another instead of racing
 * (duplicate seeds, "duplicate column" from concurrent ALTER TABLE, "database is locked").
 */
export function initSchema(db: MgaDatabase): void {
  withTransaction(db, () => initSchemaUnlocked(db));
}

function initSchemaUnlocked(db: MgaDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_queue_status ON event_queue(status, id);

    CREATE TABLE IF NOT EXISTS event_dlq (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL,
      error TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS analytics_sites (
      site_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      write_key TEXT NOT NULL UNIQUE,
      allowed_hosts TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      timezone TEXT NOT NULL DEFAULT 'UTC'
    );

    CREATE TABLE IF NOT EXISTS analytics_api_keys (
      key_hash TEXT PRIMARY KEY,
      key_prefix TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS event_raw (
      event_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      event_name TEXT NOT NULL,
      event_time_utc TEXT NOT NULL,
      session_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      page_url TEXT,
      page_path TEXT,
      referrer TEXT,
      user_agent TEXT,
      device_type TEXT,
      browser TEXT,
      os TEXT,
      country_code TEXT,
      client_ip TEXT,
      track_id TEXT,
      properties_json TEXT,
      consent_granted INTEGER NOT NULL DEFAULT 0,
      ingested_at_utc TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_event_raw_site_time
      ON event_raw(tenant_id, site_id, event_time_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_event_raw_visitor
      ON event_raw(tenant_id, site_id, visitor_id);

    CREATE TABLE IF NOT EXISTS daily_page_views (
      stat_date TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      page_path TEXT NOT NULL,
      view_count INTEGER NOT NULL DEFAULT 0,
      engagement_ms INTEGER NOT NULL DEFAULT 0,
      scroll_25 INTEGER NOT NULL DEFAULT 0,
      scroll_50 INTEGER NOT NULL DEFAULT 0,
      scroll_75 INTEGER NOT NULL DEFAULT 0,
      scroll_90 INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (stat_date, tenant_id, site_id, page_path)
    );

    CREATE TABLE IF NOT EXISTS daily_clicks (
      stat_date TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      track_id TEXT NOT NULL,
      click_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (stat_date, tenant_id, site_id, track_id)
    );

    -- Visitor rollups maintained on ingest, so visitor reports never scan event history.
    -- visitors: first/last activity per visitor (new vs returning, retention purge).
    CREATE TABLE IF NOT EXISTS visitors (
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      first_seen_utc TEXT NOT NULL,
      last_seen_utc TEXT NOT NULL,
      PRIMARY KEY (tenant_id, site_id, visitor_id)
    );
    -- daily_visitors: one row per visitor per active local day (site time zone).
    CREATE TABLE IF NOT EXISTS daily_visitors (
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      stat_date TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      PRIMARY KEY (tenant_id, site_id, stat_date, visitor_id)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_visitors_visitor
      ON daily_visitors(tenant_id, site_id, visitor_id, stat_date);

    -- daily_page_devices: per-page views and engagement time by device_type/os per local day
    -- (the device category is derived at query time, see deviceCategorySql).
    CREATE TABLE IF NOT EXISTS daily_page_devices (
      stat_date TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      page_path TEXT NOT NULL,
      device_type TEXT NOT NULL,
      os TEXT NOT NULL,
      view_count INTEGER NOT NULL DEFAULT 0,
      engagement_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (stat_date, tenant_id, site_id, page_path, device_type, os)
    );

    -- daily_logins: one row per identified (logged-in) user per active local day; user_hash is the
    -- id the site passed to analytics('identify', ...).
    CREATE TABLE IF NOT EXISTS daily_logins (
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      stat_date TEXT NOT NULL,
      user_hash TEXT NOT NULL,
      PRIMARY KEY (tenant_id, site_id, stat_date, user_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_logins_user ON daily_logins(tenant_id, user_hash);

    -- sessions: one row per session (see sessions.ts). stat_date = local date of session start.
    CREATE TABLE IF NOT EXISTS sessions (
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      stat_date TEXT NOT NULL,
      start_utc TEXT NOT NULL,
      end_utc TEXT NOT NULL,
      page_views INTEGER NOT NULL DEFAULT 0,
      interactions INTEGER NOT NULL DEFAULT 0,
      engagement_ms INTEGER NOT NULL DEFAULT 0,
      landing_path TEXT NOT NULL DEFAULT '',
      exit_path TEXT NOT NULL DEFAULT '',
      last_pv_utc TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT '',
      browser TEXT NOT NULL DEFAULT '',
      os TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      medium TEXT NOT NULL,
      campaign TEXT NOT NULL,
      channel TEXT NOT NULL,
      PRIMARY KEY (tenant_id, site_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_date
      ON sessions(tenant_id, site_id, stat_date);

    CREATE TABLE IF NOT EXISTS hourly_site_stats (
      stat_hour TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      page_views INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      custom_events INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (stat_hour, tenant_id, site_id)
    );
  `);

  migrateEventRawColumns(db);
  migrateSiteColumns(db);
  addMissingColumns(db, 'daily_page_views', {
    engagement_ms: 'INTEGER NOT NULL DEFAULT 0',
    scroll_25: 'INTEGER NOT NULL DEFAULT 0',
    scroll_50: 'INTEGER NOT NULL DEFAULT 0',
    scroll_75: 'INTEGER NOT NULL DEFAULT 0',
    scroll_90: 'INTEGER NOT NULL DEFAULT 0',
  });
  addMissingColumns(db, 'sessions', {
    exit_path: "TEXT NOT NULL DEFAULT ''",
    last_pv_utc: "TEXT NOT NULL DEFAULT ''",
    device_type: "TEXT NOT NULL DEFAULT ''",
    browser: "TEXT NOT NULL DEFAULT ''",
    os: "TEXT NOT NULL DEFAULT ''",
    country: "TEXT NOT NULL DEFAULT ''",
  });

  const count = db.prepare('SELECT COUNT(*) AS c FROM analytics_sites').get() as { c: number };
  if (count.c === 0) {
    db.prepare(`
      INSERT OR IGNORE INTO analytics_sites (site_id, tenant_id, name, write_key, allowed_hosts, is_active, timezone)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `).run(
      's_demo',
      't_demo',
      'Demo Site',
      'wk_demo_change_in_production',
      JSON.stringify(['localhost', '127.0.0.1', '*.localhost', '192.168.*', '10.*']),
      DEFAULT_TIMEZONE
    );
  }

  // The public demo read key is only seeded under `npm run dev` (MGA_DEV_MODE=1).
  const keyCount = db.prepare('SELECT COUNT(*) AS c FROM analytics_api_keys').get() as { c: number };
  if (keyCount.c === 0 && process.env.MGA_DEV_MODE === '1') {
    db.prepare(`
      INSERT OR IGNORE INTO analytics_api_keys (key_hash, key_prefix, tenant_id, name, is_active)
      VALUES (?, ?, ?, ?, 1)
    `).run(hashApiKey(DEMO_READ_KEY), DEMO_READ_KEY.slice(0, 8), 't_demo', 'Demo read key');
  }
}

export function reclaimStuckProcessing(db: MgaDatabase): number {
  const result = db
    .prepare(`UPDATE event_queue SET status = 'pending' WHERE status = 'processing'`)
    .run();
  return Number(result.changes);
}

export function getProcessingDepth(db: MgaDatabase): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM event_queue WHERE status = 'processing'`).get() as {
    c: number;
  };
  return row.c;
}

export async function enqueueEvents(db: MgaDatabase, events: unknown[]): Promise<number> {
  const insert = db.prepare(`INSERT INTO event_queue (payload, status) VALUES (?, 'pending')`);
  await withTransactionAsync(db, () => {
    for (const item of events) {
      insert.run(JSON.stringify(item));
    }
  });
  return events.length;
}

/**
 * Atomically claim up to `limit` pending rows (single UPDATE ... RETURNING), so two writers
 * can never claim the same row.
 */
export async function claimQueueBatch(
  db: MgaDatabase,
  limit: number
): Promise<{ id: number; payload: string; attempts: number }[]> {
  const claim = db.prepare(`
    UPDATE event_queue SET status = 'processing'
    WHERE id IN (SELECT id FROM event_queue WHERE status = 'pending' ORDER BY id ASC LIMIT ?)
    RETURNING id, payload, attempts
  `);
  const rows = await withTransactionAsync(
    db,
    () => claim.all(limit) as { id: number; payload: string; attempts: number }[]
  );
  return rows.sort((a, b) => a.id - b.id);
}

export async function ackQueueIds(db: MgaDatabase, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const del = db.prepare(`DELETE FROM event_queue WHERE id = ?`);
  await withTransactionAsync(db, () => {
    for (const id of ids) del.run(id);
  });
}

/** Retryable failure: attempts + 1; rows reaching maxAttempts move to the DLQ. */
export async function failQueueIds(
  db: MgaDatabase,
  ids: number[],
  error: string,
  maxAttempts: number
): Promise<{ retried: number; deadLettered: number }> {
  const bump = db.prepare(`
    UPDATE event_queue
    SET status = 'pending', attempts = attempts + 1, last_error = ?
    WHERE id = ?
  `);
  const toDlq = db.prepare(`
    INSERT INTO event_dlq (payload, error)
    SELECT payload, ? FROM event_queue WHERE id = ?
  `);
  const del = db.prepare(`DELETE FROM event_queue WHERE id = ?`);
  const getRow = db.prepare('SELECT attempts FROM event_queue WHERE id = ?');

  let retried = 0;
  let deadLettered = 0;
  await withTransactionAsync(db, () => {
    for (const id of ids) {
      const row = getRow.get(id) as { attempts: number } | undefined;
      if (!row) continue;
      if (row.attempts + 1 >= maxAttempts) {
        toDlq.run(`after ${row.attempts + 1} attempts: ${error}`, id);
        del.run(id);
        deadLettered += 1;
      } else {
        bump.run(error, id);
        retried += 1;
      }
    }
  });
  return { retried, deadLettered };
}

/** Permanent failure: move rows straight to the DLQ, each with its own error. */
export async function deadLetterQueueRows(
  db: MgaDatabase,
  items: { id: number; error: string }[]
): Promise<number> {
  if (items.length === 0) return 0;
  const toDlq = db.prepare(`
    INSERT INTO event_dlq (payload, error)
    SELECT payload, ? FROM event_queue WHERE id = ?
  `);
  const del = db.prepare(`DELETE FROM event_queue WHERE id = ?`);
  let moved = 0;
  await withTransactionAsync(db, () => {
    for (const { id, error } of items) {
      moved += Number(toDlq.run(error.slice(0, 2000), id).changes);
      del.run(id);
    }
  });
  return moved;
}

/**
 * Put rows back to pending without counting an attempt (e.g. the storage API rejected our
 * credentials: a config problem, not a data problem, so the data must not drain into the DLQ).
 */
export async function releaseQueueIds(db: MgaDatabase, ids: number[], error: string): Promise<void> {
  if (ids.length === 0) return;
  const release = db.prepare(
    `UPDATE event_queue SET status = 'pending', last_error = ? WHERE id = ?`
  );
  await withTransactionAsync(db, () => {
    for (const id of ids) release.run(error, id);
  });
}

/** IANA time zone of a site (falls back to the deployment default). */
export function getSiteTimeZone(db: MgaDatabase, siteId: string): string {
  const row = db.prepare(`SELECT timezone FROM analytics_sites WHERE site_id = ?`).get(siteId) as
    | { timezone: string }
    | undefined;
  return normalizeTimeZone(row?.timezone);
}

/**
 * Cheap upper bound of queued rows (pending + processing): MAX(id) - MIN(id) + 1 reads the two
 * ends of the rowid B-tree (O(log n)), unlike COUNT(*) which scans the whole queue.
 */
export function estimateQueueDepth(db: MgaDatabase): number {
  const row = db.prepare(`SELECT MIN(id) AS mn, MAX(id) AS mx FROM event_queue`).get() as {
    mn: number | null;
    mx: number | null;
  };
  return row.mx === null || row.mn === null ? 0 : row.mx - row.mn + 1;
}

export function getQueueDepth(db: MgaDatabase): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM event_queue WHERE status = 'pending'`).get() as {
    c: number;
  };
  return row.c;
}
