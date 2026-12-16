import type { MgaDatabase } from './db.js';

const DEFAULT_RETENTION_DAYS = Number(process.env.MGA_RETENTION_DAYS ?? 395);

export function purgeExpiredEvents(db: MgaDatabase, retentionDays = DEFAULT_RETENTION_DAYS): {
  deleted_raw: number;
  deleted_queue: number;
  deleted_daily_visitors: number;
  deleted_visitors: number;
} {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffIso = cutoff.toISOString();

  const raw = db.prepare(`DELETE FROM event_raw WHERE event_time_utc < ?`).run(cutoffIso);
  // Visitor rollups hold visitor ids too: same retention as raw events.
  const dailyVisitors = db
    .prepare(`DELETE FROM daily_visitors WHERE stat_date < ?`)
    .run(cutoffIso.slice(0, 10));
  const visitors = db.prepare(`DELETE FROM visitors WHERE last_seen_utc < ?`).run(cutoffIso);

  const staleQueue = db
    .prepare(`DELETE FROM event_queue WHERE created_at < datetime(?, '-7 days')`)
    .run(cutoffIso.slice(0, 10));

  return {
    deleted_raw: Number(raw.changes),
    deleted_queue: Number(staleQueue.changes),
    deleted_daily_visitors: Number(dailyVisitors.changes),
    deleted_visitors: Number(visitors.changes),
  };
}
