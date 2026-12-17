import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import {
  countsAsClick,
  getSiteTimeZone,
  initSchema,
  isCountableVisitor,
  DAILY_LOGIN_INSERT_SQL,
  identifiedUser,
  PAGE_DAILY_UPSERT_SQL,
  PAGE_DEVICE_UPSERT_SQL,
  pageDailyContribution,
  pageDeviceContribution,
  prepareSessionUpsert,
  sessionUpsertParams,
  isLegacyLinkPageView,
  localDate,
  mssqlBatchRequestSchema,
  openDb,
  requireSecrets,
  resolveAggregateTrackId,
  safeEqual,
  utcStatHour,
  withTransactionAsync,
  type MssqlEventDto,
  fastifyServerOptions,
  listenHost,
} from '@mga/shared';

const PORT = Number(process.env.MGA_MSSQL_API_PORT ?? 7090);
const { MGA_MSSQL_API_TOKEN: API_TOKEN } = requireSecrets('mock-mssql-api', {
  MGA_MSSQL_API_TOKEN: { minLength: 16 },
});

const db = openDb();
initSchema(db);

const insertEvent = db.prepare(`
  INSERT OR IGNORE INTO event_raw (
    event_id, tenant_id, site_id, event_name, event_time_utc,
    session_id, visitor_id, page_url, page_path, referrer,
    user_agent, device_type, browser, os, country_code, client_ip,
    track_id, properties_json, consent_granted
  ) VALUES (
    @event_id, @tenant_id, @site_id, @event_name, @event_time_utc,
    @session_id, @visitor_id, @page_url, @page_path, @referrer,
    @user_agent, @device_type, @browser, @os, @country_code, @client_ip,
    @track_id, @properties_json, @consent_granted
  )
`);

// Views, per-page engagement time and scroll thresholds (see pageDailyContribution).
const upsertPageDaily = db.prepare(PAGE_DAILY_UPSERT_SQL);
// Same per page, split by device_type/os (daily page engagement by device).
const upsertPageDevice = db.prepare(PAGE_DEVICE_UPSERT_SQL);
// Distinct logged-in users per local day (analytics('identify', ...)).
const insertDailyLogin = db.prepare(DAILY_LOGIN_INSERT_SQL);

const upsertClick = db.prepare(`
  INSERT INTO daily_clicks (stat_date, tenant_id, site_id, track_id, click_count)
  VALUES (@stat_date, @tenant_id, @site_id, @track_id, 1)
  ON CONFLICT(stat_date, tenant_id, site_id, track_id)
  DO UPDATE SET click_count = click_count + 1
`);

const upsertHourly = db.prepare(`
  INSERT INTO hourly_site_stats (stat_hour, tenant_id, site_id, page_views, clicks, custom_events)
  VALUES (@stat_hour, @tenant_id, @site_id, @pv, @cl, @cu)
  ON CONFLICT(stat_hour, tenant_id, site_id)
  DO UPDATE SET
    page_views = page_views + @pv,
    clicks = clicks + @cl,
    custom_events = custom_events + @cu
`);

// Site time zones rarely change; cache briefly so ingest doesn't hit analytics_sites per event.
const TZ_CACHE_MS = 60_000;
const tzCache = new Map<string, { tz: string; expiresAt: number }>();

function siteTimeZone(siteId: string): string {
  const now = Date.now();
  const hit = tzCache.get(siteId);
  if (hit && hit.expiresAt > now) return hit.tz;
  const tz = getSiteTimeZone(db, siteId);
  tzCache.set(siteId, { tz, expiresAt: now + TZ_CACHE_MS });
  return tz;
}

/** Daily buckets use the site's local calendar date (GA-style property time zone). */
// Visitor rollups: first/last seen (late events may be earlier than what we have) and the set
// of visitors active per local day.
const upsertVisitor = db.prepare(`
  INSERT INTO visitors (tenant_id, site_id, visitor_id, first_seen_utc, last_seen_utc)
  VALUES (@tenant_id, @site_id, @visitor_id, @t, @t)
  ON CONFLICT(tenant_id, site_id, visitor_id) DO UPDATE SET
    first_seen_utc = MIN(first_seen_utc, excluded.first_seen_utc),
    last_seen_utc = MAX(last_seen_utc, excluded.last_seen_utc)
`);

const insertDailyVisitor = db.prepare(`
  INSERT OR IGNORE INTO daily_visitors (tenant_id, site_id, stat_date, visitor_id)
  VALUES (@tenant_id, @site_id, @stat_date, @visitor_id)
`);

const upsertSession = prepareSessionUpsert(db);

function statDate(iso: string, siteId: string): string {
  return localDate(iso, siteTimeZone(siteId));
}

function aggregateEvent(ev: MssqlEventDto): void {
  const date = statDate(ev.event_time_utc, ev.site_id);
  // Hourly buckets stay in UTC; the dashboard converts them to local time for display.
  const hour = utcStatHour(ev.event_time_utc);

  // Older cached SDKs may still send outbound-link page_views; keep them in event_raw only.
  const legacyLinkPv = isLegacyLinkPageView(ev.event_name, ev.properties_json);

  let pv = 0;
  let cl = 0;
  let cu = 0;
  if (ev.event_name === 'page_view') pv = legacyLinkPv ? 0 : 1;
  else if (ev.event_name === 'click' || ev.event_name === 'outbound_click') cl = 1;
  else if (ev.event_name.startsWith('custom:')) cu = 1;

  upsertSession.run(sessionUpsertParams(ev, siteTimeZone(ev.site_id)));

  if (isCountableVisitor(ev.visitor_id)) {
    const who = { tenant_id: ev.tenant_id, site_id: ev.site_id, visitor_id: ev.visitor_id };
    upsertVisitor.run({ ...who, t: ev.event_time_utc });
    insertDailyVisitor.run({ ...who, stat_date: date });
  }

  upsertHourly.run({
    stat_hour: hour,
    tenant_id: ev.tenant_id,
    site_id: ev.site_id,
    pv,
    cl,
    cu,
  });

  const pageContribution = pageDailyContribution(ev);
  if (pageContribution) {
    upsertPageDaily.run({
      stat_date: date,
      tenant_id: ev.tenant_id,
      site_id: ev.site_id,
      page_path: ev.page_path as string,
      ...pageContribution,
    });
  }

  const deviceContribution = pageDeviceContribution(ev);
  if (deviceContribution) {
    upsertPageDevice.run({
      stat_date: date,
      tenant_id: ev.tenant_id,
      site_id: ev.site_id,
      page_path: ev.page_path as string,
      ...deviceContribution,
    });
  }

  const user = identifiedUser(ev.properties_json);
  if (user) {
    insertDailyLogin.run({ tenant_id: ev.tenant_id, site_id: ev.site_id, stat_date: date, user_hash: user });
  }

  const trackId = resolveAggregateTrackId(ev.track_id, ev.properties_json);
  if (countsAsClick(ev.event_name) && trackId) {
    upsertClick.run({
      stat_date: date,
      tenant_id: ev.tenant_id,
      site_id: ev.site_id,
      track_id: trackId,
    });
  }
}

function mapRow(ev: MssqlEventDto) {
  return {
    event_id: ev.event_id,
    tenant_id: ev.tenant_id,
    site_id: ev.site_id,
    event_name: ev.event_name,
    event_time_utc: ev.event_time_utc,
    session_id: ev.session_id,
    visitor_id: ev.visitor_id,
    page_url: ev.page_url ?? null,
    page_path: ev.page_path ?? null,
    referrer: ev.referrer ?? null,
    user_agent: ev.user_agent ?? null,
    device_type: ev.device_type ?? null,
    browser: ev.browser ?? null,
    os: ev.os ?? null,
    country_code: ev.country_code ?? null,
    client_ip: ev.client_ip ?? null,
    track_id: ev.track_id ?? null,
    properties_json: ev.properties_json ?? null,
    consent_granted: ev.consent_granted ? 1 : 0,
  };
}

// Writer batches can be up to 500 events: allow larger bodies than Fastify's 1 MB default.
const app = Fastify({ ...fastifyServerOptions(), bodyLimit: 16 * 1024 * 1024 });

app.addHook('onRequest', async (request, reply) => {
  if (request.url === '/health') return;
  const auth = request.headers.authorization;
  if (!safeEqual(auth, `Bearer ${API_TOKEN}`)) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

app.get('/health', async () => ({ ok: true, service: 'mock-mssql-api' }));

app.post('/internal/analytics/events/batch', async (request, reply) => {
  const parsed = mssqlBatchRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: 'invalid_batch', details: parsed.error.flatten() });
  }

  let accepted = 0;
  let duplicates = 0;

  await withTransactionAsync(db, () => {
    for (const ev of parsed.data.events) {
      const info = insertEvent.run(mapRow(ev));
      if (info.changes > 0) {
        accepted += 1;
        aggregateEvent(ev);
      } else {
        duplicates += 1;
      }
    }
  });
  return { accepted, duplicates, batch_id: parsed.data.batch_id };
});

app.post('/internal/analytics/events/dedupe-check', async (request) => {
  const body = request.body as { event_ids?: string[] };
  const ids = body.event_ids ?? [];
  if (ids.length === 0) return { existing: [] };
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT event_id FROM event_raw WHERE event_id IN (${placeholders})`)
    .all(...ids) as { event_id: string }[];
  return { existing: rows.map((r) => r.event_id) };
});

/** Privacy endpoints are always scoped to one tenant: ?tenant_id= is required. */
function privacyScope(request: { params: unknown; query: unknown }):
  | { visitorId: string; tenantId: string }
  | null {
  const { visitorId } = request.params as { visitorId: string };
  const { tenant_id: tenantId } = (request.query ?? {}) as { tenant_id?: string };
  if (!tenantId || !visitorId) return null;
  return { visitorId, tenantId };
}

app.get('/internal/analytics/visitors/:visitorId/export', async (request, reply) => {
  const scope = privacyScope(request);
  if (!scope) return reply.code(400).send({ error: 'tenant_id_required' });
  const rows = db
    .prepare(
      `SELECT event_id, tenant_id, site_id, event_name, event_time_utc, session_id, visitor_id,
              page_path, track_id, properties_json, consent_granted, ingested_at_utc
       FROM event_raw WHERE tenant_id = ? AND visitor_id = ? ORDER BY event_time_utc ASC`
    )
    .all(scope.tenantId, scope.visitorId);
  return { visitor_id: scope.visitorId, tenant_id: scope.tenantId, events: rows };
});

app.delete('/internal/analytics/visitors/:visitorId', async (request, reply) => {
  const scope = privacyScope(request);
  if (!scope) return reply.code(400).send({ error: 'tenant_id_required' });
  // Random replacement id: no prefix of the original id is kept, and two deleted visitors
  // never merge into one. Identifying columns are cleared; aggregate counts are unaffected.
  const anon = 'deleted-' + randomUUID().replace(/-/g, '');
  const args = [anon, scope.tenantId, scope.visitorId];
  let changes = 0;
  await withTransactionAsync(db, () => {
    // Login rollup is keyed by the site's user id, which only this visitor's events carry: read
    // those ids before properties_json is cleared, and give each its own random replacement.
    const users = db
      .prepare(
        `SELECT DISTINCT json_extract(properties_json, '$.identified_user_hash') AS u
         FROM event_raw WHERE tenant_id = ? AND visitor_id = ? AND properties_json IS NOT NULL`
      )
      .all(scope.tenantId, scope.visitorId) as { u: unknown }[];
    const renameLogin = db.prepare(`UPDATE daily_logins SET user_hash = ? WHERE tenant_id = ? AND user_hash = ?`);
    for (const { u } of users) {
      if (u === null || u === undefined || u === '') continue;
      renameLogin.run('deleted-' + randomUUID().replace(/-/g, ''), scope.tenantId, String(u).trim().slice(0, 64));
    }
    changes = Number(
      db
        .prepare(
          `UPDATE event_raw
           SET visitor_id = ?, properties_json = NULL, client_ip = NULL,
               page_url = NULL, referrer = NULL, user_agent = NULL
           WHERE tenant_id = ? AND visitor_id = ?`
        )
        .run(...args).changes
    );
    // Rollups follow the new id, so visitor counts stay consistent with event_raw.
    db.prepare(`UPDATE visitors SET visitor_id = ? WHERE tenant_id = ? AND visitor_id = ?`).run(...args);
    db.prepare(`UPDATE daily_visitors SET visitor_id = ? WHERE tenant_id = ? AND visitor_id = ?`).run(...args);
    db.prepare(`UPDATE sessions SET visitor_id = ? WHERE tenant_id = ? AND visitor_id = ?`).run(...args);
  });
  return { anonymized: changes };
});

app.post('/internal/analytics/aggregate/run', async () => {
  return { ok: true, message: 'aggregates updated inline on ingest' };
});

try {
  // Internal service: loopback only by default (MGA_*_HOST to expose).
  await app.listen({ port: PORT, host: listenHost('MGA_MSSQL_API_HOST', '127.0.0.1') });
  console.log(`Mock MSSQL API on http://localhost:${PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
