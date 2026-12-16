import { randomUUID } from 'node:crypto';
import {
  ackQueueIds,
  analyticsEventSchema,
  claimQueueBatch,
  deadLetterQueueRows,
  failQueueIds,
  initSchema,
  openDb,
  purgeExpiredEvents,
  reclaimStuckProcessing,
  releaseQueueIds,
  requireSecrets,
  toMssqlDto,
  type AnalyticsEvent,
  type MssqlBatchRequest,
} from '@mga/shared';

const POLL_MS = Number(process.env.MGA_WRITER_POLL_MS ?? 2000);
const BATCH_SIZE = Number(process.env.MGA_WRITER_BATCH_SIZE ?? 200);
const MAX_ATTEMPTS = Number(process.env.MGA_WRITER_MAX_ATTEMPTS ?? 5);
const MSSQL_API_URL =
  process.env.MGA_MSSQL_API_URL ?? 'http://127.0.0.1:7090/internal/analytics/events/batch';
const { MGA_MSSQL_API_TOKEN: MSSQL_API_TOKEN } = requireSecrets('writer', {
  MGA_MSSQL_API_TOKEN: { minLength: 16 },
});

const db = openDb();
initSchema(db);

const reclaimed = reclaimStuckProcessing(db);
if (reclaimed > 0) {
  console.log(`[writer] reclaimed ${reclaimed} stuck processing queue row(s)`);
}

let backoffUntil = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How the storage API answered:
 * - ok: stored (409 = already stored, idempotent).
 * - invalid: 400, the batch contains bad data; bisect to find the bad events.
 * - retryable: network error, 429, 5xx; retry later with backoff (counts an attempt).
 * - config: 401/403/404 etc.; our credentials/URL are wrong, the data is fine: release
 *   without counting an attempt so nothing drains into the DLQ while ops fix the config.
 */
type PostOutcome =
  | { kind: 'ok' }
  | { kind: 'invalid'; error: string }
  | { kind: 'retryable'; error: string; status?: number }
  | { kind: 'config'; error: string; status: number };

async function postBatch(batch: MssqlBatchRequest): Promise<PostOutcome> {
  try {
    const res = await fetch(MSSQL_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${MSSQL_API_TOKEN}`,
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 200 || res.status === 204 || res.status === 409) return { kind: 'ok' };
    const text = (await res.text().catch(() => '')).slice(0, 1000);
    // 413: batch too large for the storage API; bisecting shrinks it like a 400 does.
    if (res.status === 400 || res.status === 413 || res.status === 422) {
      return { kind: 'invalid', error: `HTTP ${res.status} ${text}` };
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      return { kind: 'retryable', error: `HTTP ${res.status} ${text}`, status: res.status };
    }
    return { kind: 'config', error: `HTTP ${res.status} ${text}`, status: res.status };
  } catch (err) {
    return { kind: 'retryable', error: String(err) };
  }
}

function applyBackoff(ms: number): void {
  backoffUntil = Date.now() + ms + Math.floor(Math.random() * 1000);
}

interface Item {
  id: number;
  event: AnalyticsEvent;
}

interface DeliveryResult {
  delivered: number[];
  invalid: { id: number; error: string }[];
  /** First non-data failure; items not attempted because of it are in `pending`. */
  stop?: Extract<PostOutcome, { kind: 'retryable' | 'config' }>;
  pending: number[];
}

/**
 * Deliver items; on 400 split the batch in halves until the bad events are isolated, so one
 * malformed event never blocks (or dead-letters) the good ones around it.
 */
async function deliver(items: Item[]): Promise<DeliveryResult> {
  const result: DeliveryResult = { delivered: [], invalid: [], pending: [] };
  const stack: Item[][] = [items];
  while (stack.length) {
    const chunk = stack.pop() as Item[];
    if (result.stop) {
      result.pending.push(...chunk.map((i) => i.id));
      continue;
    }
    const outcome = await postBatch({
      batch_id: randomUUID(),
      source: 'mga-writer',
      events: chunk.map((i) => toMssqlDto(i.event)),
    });
    if (outcome.kind === 'ok') {
      result.delivered.push(...chunk.map((i) => i.id));
    } else if (outcome.kind === 'invalid') {
      if (chunk.length === 1) {
        result.invalid.push({ id: chunk[0].id, error: `rejected by storage API: ${outcome.error}` });
      } else {
        const mid = Math.ceil(chunk.length / 2);
        stack.push(chunk.slice(mid), chunk.slice(0, mid)); // first half is processed first
      }
    } else {
      result.stop = outcome;
      result.pending.push(...chunk.map((i) => i.id));
    }
  }
  return result;
}

function schemaError(raw: unknown): string {
  const parsed = analyticsEventSchema.safeParse(raw);
  if (parsed.success) return '';
  return parsed.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

async function processOnce(): Promise<void> {
  if (Date.now() < backoffUntil) return;

  const rows = await claimQueueBatch(db, BATCH_SIZE);
  if (rows.length === 0) return;

  // 1. Parse: rows that can never succeed go to the DLQ with the reason (never silently acked).
  const items: Item[] = [];
  const unparseable: { id: number; error: string }[] = [];
  for (const row of rows) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(row.payload) as Record<string, unknown>;
    } catch (err) {
      unparseable.push({ id: row.id, error: `invalid JSON in queue payload: ${String(err)}` });
      continue;
    }
    const { _ingest, ...rest } = raw;
    void _ingest;
    const parsed = analyticsEventSchema.safeParse(rest);
    if (parsed.success) items.push({ id: row.id, event: parsed.data });
    else unparseable.push({ id: row.id, error: `schema validation failed: ${schemaError(rest)}` });
  }
  if (unparseable.length) {
    await deadLetterQueueRows(db, unparseable);
    console.error(`[writer] DLQ: ${unparseable.length} row(s) failed parsing, e.g. ${unparseable[0].error}`);
  }
  if (items.length === 0) return;

  // 2. Deliver (bisecting on 400).
  const result = await deliver(items);
  await ackQueueIds(db, result.delivered);
  if (result.delivered.length) {
    console.log(`[writer] flushed ${result.delivered.length} events`);
  }
  if (result.invalid.length) {
    await deadLetterQueueRows(db, result.invalid);
    console.error(
      `[writer] DLQ: ${result.invalid.length} event(s) rejected by storage API, e.g. ${result.invalid[0].error}`
    );
  }

  // 3. Whatever was not attempted because of a transient/config failure goes back to the queue.
  if (result.stop?.kind === 'retryable') {
    const { retried, deadLettered } = await failQueueIds(db, result.pending, result.stop.error, MAX_ATTEMPTS);
    applyBackoff(result.stop.status === 429 ? 5000 : 2000);
    console.warn(
      `[writer] retryable failure: ${result.stop.error}; ${retried} row(s) will retry` +
        (deadLettered ? `, ${deadLettered} reached max attempts -> DLQ` : '') +
        `; backoff until ${new Date(backoffUntil).toISOString()}`
    );
  } else if (result.stop?.kind === 'config') {
    await releaseQueueIds(db, result.pending, result.stop.error);
    applyBackoff(30_000);
    console.error(
      `[writer] storage API refused the request (${result.stop.error}). Check MGA_MSSQL_API_URL / ` +
        `MGA_MSSQL_API_TOKEN. ${result.pending.length} row(s) kept in the queue; retry in ~30s.`
    );
  }
}

console.log(`Writer polling every ${POLL_MS}ms -> ${MSSQL_API_URL}`);

// Daily retention cleanup (event_raw / visitor rollups / old DLQ rows, WAL truncate). The Writer
// always runs and owns the queue, so it hosts the schedule; 0 disables it (then run
// `npm run maintenance:purge` from cron instead).
const MAINTENANCE_HOURS = Number(process.env.MGA_MAINTENANCE_INTERVAL_HOURS ?? 24);
async function maintenance(): Promise<void> {
  try {
    const started = Date.now();
    const result = await purgeExpiredEvents(db);
    console.log(`[writer] maintenance done in ${Date.now() - started}ms`, result);
  } catch (err) {
    console.error('[writer] maintenance failed (will retry next interval):', err);
  }
}
if (Number.isFinite(MAINTENANCE_HOURS) && MAINTENANCE_HOURS > 0) {
  setTimeout(() => void maintenance(), 60_000); // first run shortly after start
  setInterval(() => void maintenance(), MAINTENANCE_HOURS * 3_600_000);
  console.log(`[writer] maintenance every ${MAINTENANCE_HOURS}h`);
}

async function loop(): Promise<void> {
  for (;;) {
    try {
      await processOnce();
    } catch (err) {
      console.error('[writer] process error (will retry):', err);
      applyBackoff(2000);
    }
    await sleep(POLL_MS);
  }
}

void loop();
