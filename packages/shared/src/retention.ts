import { withoutBusyWait, withTransactionAsync, type MgaDatabase } from './db.js';

const DEFAULT_RETENTION_DAYS = Number(process.env.MGA_RETENTION_DAYS ?? 395);
const DEFAULT_DLQ_RETENTION_DAYS = Number(process.env.MGA_DLQ_RETENTION_DAYS ?? 30);
const CHUNK_ROWS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Delete matching rows in chunks, each in its own short transaction, yielding between chunks so
 * ingestion (other processes) and requests (this process) keep flowing during a large purge.
 */
async function deleteInChunks(
  db: MgaDatabase,
  table: string,
  where: string,
  params: (string | number)[]
): Promise<number> {
  const stmt = db.prepare(
    `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${CHUNK_ROWS})`
  );
  let total = 0;
  for (;;) {
    const n = await withTransactionAsync(db, () => Number(stmt.run(...params).changes));
    total += n;
    if (n < CHUNK_ROWS) return total;
    await sleep(10);
  }
}

export interface PurgeResult {
  deleted_raw: number;
  deleted_queue: number;
  deleted_daily_visitors: number;
  deleted_visitors: number;
  deleted_sessions: number;
  deleted_daily_logins: number;
  deleted_dlq: number;
  wal_checkpoint: 'truncated' | 'busy';
}

/**
 * Retention cleanup (run daily by the Writer, or `npm run maintenance:purge`):
 * - event_raw, daily_visitors, visitors, sessions, daily_logins older than MGA_RETENTION_DAYS
 *   (default 395)
 * - DLQ rows older than MGA_DLQ_RETENTION_DAYS (default 30; 0 keeps them forever)
 * - queue rows older than retention (never delivered in over a year)
 * then truncates the WAL if no reader is holding it. Freed pages are reused by SQLite, so the
 * database file stops growing at steady state (it does not shrink without VACUUM).
 */
export async function purgeExpiredEvents(
  db: MgaDatabase,
  retentionDays = DEFAULT_RETENTION_DAYS,
  dlqRetentionDays = DEFAULT_DLQ_RETENTION_DAYS
): Promise<PurgeResult> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const cutoffIso = cutoff.toISOString();
  const cutoffSql = cutoffIso.slice(0, 19).replace('T', ' '); // datetime('now') format

  const deleted_raw = await deleteInChunks(db, 'event_raw', 'event_time_utc < ?', [cutoffIso]);
  // Visitor rollups hold visitor ids too: same retention as raw events.
  const deleted_daily_visitors = await deleteInChunks(db, 'daily_visitors', 'stat_date < ?', [
    cutoffIso.slice(0, 10),
  ]);
  const deleted_visitors = await deleteInChunks(db, 'visitors', 'last_seen_utc < ?', [cutoffIso]);
  const deleted_sessions = await deleteInChunks(db, 'sessions', 'start_utc < ?', [cutoffIso]);
  // Logged-in user ids are personal data too.
  const deleted_daily_logins = await deleteInChunks(db, 'daily_logins', 'stat_date < ?', [
    cutoffIso.slice(0, 10),
  ]);
  const deleted_queue = await deleteInChunks(db, 'event_queue', 'created_at < ?', [cutoffSql]);

  let deleted_dlq = 0;
  if (dlqRetentionDays > 0) {
    const dlqCutoff = new Date(Date.now() - dlqRetentionDays * 86_400_000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    deleted_dlq = await deleteInChunks(db, 'event_dlq', 'created_at < ?', [dlqCutoff]);
  }

  // Non-blocking: if a reader holds the WAL, skip; journal_size_limit still caps its size.
  let wal_checkpoint: PurgeResult['wal_checkpoint'] = 'busy';
  try {
    const row = withoutBusyWait(db, () => db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()) as
      | { busy: number }
      | undefined;
    if (row && row.busy === 0) wal_checkpoint = 'truncated';
  } catch {
    /* busy: try again next run */
  }

  return {
    deleted_raw,
    deleted_queue,
    deleted_daily_visitors,
    deleted_visitors,
    deleted_sessions,
    deleted_daily_logins,
    deleted_dlq,
    wal_checkpoint,
  };
}
