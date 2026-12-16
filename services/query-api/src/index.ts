import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
  addDays,
  getDlqCount,
  getProcessingDepth,
  getQueueDepth,
  getSiteTimeZone,
  initSchema,
  isDemoReadKeyActive,
  isDevMode,
  listDlq,
  localDate,
  localDateRangeUtc,
  openDb,
  purgeExpiredEvents,
  replayDlq,
  requireSecrets,
  resolveTenantByApiKey,
  safeEqual,
} from '@mga/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';

const PORT = Number(process.env.MGA_QUERY_PORT ?? 7100);
// MGA_MSSQL_API_URL may be the full batch endpoint (as the Writer uses it); privacy calls need its origin.
const MSSQL_API_ORIGIN = new URL(process.env.MGA_MSSQL_API_URL ?? 'http://localhost:7090').origin;
const { MGA_MSSQL_API_TOKEN: MSSQL_API_TOKEN, MGA_ADMIN_TOKEN: ADMIN_TOKEN } = requireSecrets(
  'query-api',
  {
    MGA_MSSQL_API_TOKEN: { minLength: 16 },
    MGA_ADMIN_TOKEN: { minLength: 24 },
  }
);

const db = openDb();
initSchema(db);

if (!isDevMode() && isDemoReadKeyActive(db)) {
  console.error(
    '[query-api] Refusing to start: the public demo report key (rk_demo_change_in_production) is active.\n' +
      '  Create a real key:  npm run apikey:create -- <tenant_id> "<name>"\n' +
      "  Then disable demo:  UPDATE analytics_api_keys SET is_active = 0 WHERE key_prefix = 'rk_demo_';\n" +
      '  (Local development: use `npm run dev`.)'
  );
  process.exit(1);
}

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

declare module 'fastify' {
  interface FastifyRequest {
    /** Tenant resolved from the report API key (never from client headers). */
    tenantId: string;
  }
}
app.decorateRequest('tenantId', '');

function bearerToken(request: FastifyRequest): string | undefined {
  const auth = request.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const key = request.headers['x-api-key'];
  return typeof key === 'string' ? key.trim() : undefined;
}

const siteOfTenantStmt = db.prepare(
  `SELECT 1 AS ok FROM analytics_sites WHERE site_id = ? AND tenant_id = ?`
);

/**
 * /v1/reports/* and /v1/privacy/* require a report API key (Authorization: Bearer rk_... or
 * x-api-key). The key decides the tenant; x-tenant-id is ignored. Report routes must also name
 * a site_id that belongs to that tenant.
 */
app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
  const path = request.url.split('?')[0];
  const isReport = path.startsWith('/v1/reports/');
  if (!isReport && !path.startsWith('/v1/privacy/')) return;

  const tenantId = resolveTenantByApiKey(db, bearerToken(request));
  if (!tenantId) {
    return reply.code(401).send({ error: 'unauthorized', hint: 'Authorization: Bearer <report API key>' });
  }
  request.tenantId = tenantId;

  if (isReport) {
    const { site_id } = (request.query ?? {}) as { site_id?: string };
    if (!site_id) return reply.code(400).send({ error: 'site_id_required' });
    // Same 404 for "no such site" and "another tenant's site" so site ids can't be probed.
    if (!siteOfTenantStmt.get(site_id, tenantId)) {
      return reply.code(404).send({ error: 'site_not_found' });
    }
  }
});

function requireTenant(request: FastifyRequest): string {
  return request.tenantId;
}

/** visitor_id format accepted by the collector (8–64 chars); rejects path tricks early. */
function parseVisitorId(raw: string): string | null {
  return /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}

function requireAdmin(request: { headers: Record<string, unknown> }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
  const token = request.headers['x-admin-token'] as string | undefined;
  if (!safeEqual(token, ADMIN_TOKEN)) {
    reply.code(401).send({ error: 'admin_unauthorized' });
    return false;
  }
  return true;
}

const VISITOR_FILTER = `visitor_id != 'anonymous' AND visitor_id != ''`;
const E_VISITOR_FILTER = `e.visitor_id != 'anonymous' AND e.visitor_id != ''`;

/** "Today" in the site's time zone (daily tables are bucketed by local date). */
function siteToday(timeZone: string): string {
  return localDate(new Date(), timeZone);
}

function parseReportDate(raw: string | undefined, timeZone: string): string {
  if (!raw) return siteToday(timeZone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw + 'T00:00:00Z'))) {
    throw new Error('invalid_date');
  }
  return raw;
}

/** First local date of an N-day window ending today (inclusive), e.g. days=7 → today-6. */
function windowStart(timeZone: string, rawDays: string | undefined): string {
  const days = Math.min(Math.max(Math.trunc(Number(rawDays ?? 7)) || 7, 1), 400);
  return addDays(siteToday(timeZone), -(days - 1));
}

app.get('/health', async () => ({
  ok: true,
  queue_depth: getQueueDepth(db),
  processing_depth: getProcessingDepth(db),
  dlq_count: getDlqCount(db),
}));

app.get('/v1/reports/overview', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id } = request.query as { site_id: string /* validated by preHandler */ };
  const timeZone = getSiteTimeZone(db, site_id);
  const today = siteToday(timeZone);

  const pvRow = db
    .prepare(
      `SELECT COALESCE(SUM(view_count), 0) AS total FROM daily_page_views
       WHERE tenant_id = ? AND site_id = ? AND stat_date = ?`
    )
    .get(tenantId, site_id, today) as { total: number };

  const clickRow = db
    .prepare(
      `SELECT COALESCE(SUM(click_count), 0) AS total FROM daily_clicks
       WHERE tenant_id = ? AND site_id = ? AND stat_date = ?`
    )
    .get(tenantId, site_id, today) as { total: number };

  const recent = db
    .prepare(
      `SELECT event_name, page_path, track_id, event_time_utc, country_code, client_ip
       FROM event_raw
       WHERE tenant_id = ? AND site_id = ?
       ORDER BY event_time_utc DESC
       LIMIT 20`
    )
    .all(tenantId, site_id);

  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    date: today,
    page_views_today: pvRow.total,
    clicks_today: clickRow.total,
    queue_depth: getQueueDepth(db),
    dlq_count: getDlqCount(db),
    recent_events: recent,
  };
});

app.get('/v1/reports/pages', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, days);

  const rows = db
    .prepare(
      `SELECT page_path, SUM(view_count) AS views
       FROM daily_page_views
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY page_path
       ORDER BY views DESC
       LIMIT 50`
    )
    .all(tenantId, site_id, since);

  return { tenant_id: tenantId, site_id, timezone: timeZone, since, pages: rows };
});

app.get('/v1/reports/clicks', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, days);

  const rows = db
    .prepare(
      `SELECT track_id, SUM(click_count) AS clicks
       FROM daily_clicks
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY track_id
       ORDER BY clicks DESC
       LIMIT 50`
    )
    .all(tenantId, site_id, since);

  return { tenant_id: tenantId, site_id, timezone: timeZone, since, clicks: rows };
});

app.get('/v1/reports/hourly', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id } = request.query as { site_id: string /* validated by preHandler */ };

  const rows = db
    .prepare(
      `SELECT stat_hour, page_views, clicks, custom_events
       FROM hourly_site_stats
       WHERE tenant_id = ? AND site_id = ?
       ORDER BY stat_hour DESC
       LIMIT 24`
    )
    .all(tenantId, site_id);

  return { tenant_id: tenantId, site_id, hourly: rows.reverse() };
});

app.get('/v1/reports/visitors', async (request, reply) => {
  const tenantId = requireTenant(request);
  const { site_id, date: dateParam } = request.query as {
    site_id: string /* validated by preHandler */;
    date?: string;
  };

  const timeZone = getSiteTimeZone(db, site_id);
  let reportDate: string;
  try {
    reportDate = parseReportDate(dateParam, timeZone);
  } catch {
    return reply.code(400).send({ error: 'invalid_date' });
  }

  // All windows are local calendar days converted to half-open UTC ranges [start, end),
  // so event_time_utc comparisons can use idx_event_raw_site_time.
  const cohortDate = addDays(reportDate, -7);
  const day = localDateRangeUtc(reportDate, reportDate, timeZone);
  const cohortDay = localDateRangeUtc(cohortDate, cohortDate, timeZone);
  const returnWindow = localDateRangeUtc(addDays(reportDate, -6), reportDate, timeZone);

  const uniqueRow = db
    .prepare(
      `SELECT COUNT(DISTINCT visitor_id) AS c FROM event_raw
       WHERE tenant_id = ? AND site_id = ? AND ${VISITOR_FILTER}
         AND event_time_utc >= ? AND event_time_utc < ?`
    )
    .get(tenantId, site_id, day.start, day.end) as { c: number };

  // New = active today and never seen before today's local midnight.
  const newRow = db
    .prepare(
      `SELECT COUNT(*) AS c FROM (
         SELECT visitor_id, MIN(event_time_utc) AS first_seen
         FROM event_raw
         WHERE tenant_id = ? AND site_id = ? AND ${VISITOR_FILTER}
           AND event_time_utc < ?
         GROUP BY visitor_id
       ) WHERE first_seen >= ?`
    )
    .get(tenantId, site_id, day.end, day.start) as { c: number };

  // Returning = active today and already seen before today's local midnight.
  const returningRow = db
    .prepare(
      `SELECT COUNT(DISTINCT e.visitor_id) AS c
       FROM event_raw e
       WHERE e.tenant_id = ? AND e.site_id = ? AND ${E_VISITOR_FILTER}
         AND e.event_time_utc >= ? AND e.event_time_utc < ?
         AND EXISTS (
           SELECT 1 FROM event_raw p
           WHERE p.tenant_id = e.tenant_id AND p.site_id = e.site_id
             AND p.visitor_id = e.visitor_id AND p.event_time_utc < ?
         )`
    )
    .get(tenantId, site_id, day.start, day.end, day.start) as { c: number };

  const cohortRow = db
    .prepare(
      `SELECT COUNT(DISTINCT visitor_id) AS c FROM event_raw
       WHERE tenant_id = ? AND site_id = ? AND ${VISITOR_FILTER}
         AND event_time_utc >= ? AND event_time_utc < ?`
    )
    .get(tenantId, site_id, cohortDay.start, cohortDay.end) as { c: number };

  const retainedRow = db
    .prepare(
      `SELECT COUNT(DISTINCT c.visitor_id) AS c
       FROM (
         SELECT DISTINCT visitor_id
         FROM event_raw
         WHERE tenant_id = ? AND site_id = ? AND ${VISITOR_FILTER}
           AND event_time_utc >= ? AND event_time_utc < ?
       ) c
       INNER JOIN event_raw e ON e.visitor_id = c.visitor_id
         AND e.tenant_id = ? AND e.site_id = ? AND ${E_VISITOR_FILTER}
         AND e.event_time_utc >= ? AND e.event_time_utc < ?`
    )
    .get(
      tenantId,
      site_id,
      cohortDay.start,
      cohortDay.end,
      tenantId,
      site_id,
      returnWindow.start,
      returnWindow.end
    ) as { c: number };

  const cohortSize = cohortRow.c;
  const retentionReturned = retainedRow.c;
  const retentionRatePct =
    cohortSize > 0 ? Math.round((retentionReturned / cohortSize) * 1000) / 10 : 0;

  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    date: reportDate,
    unique_visitors: uniqueRow.c,
    new_visitors: newRow.c,
    returning_visitors: returningRow.c,
    retention_cohort_date: cohortDate,
    retention_cohort_size: cohortSize,
    retention_returned: retentionReturned,
    retention_rate_pct: retentionRatePct,
  };
});

app.get('/v1/privacy/visitors/:visitorId/export', async (request, reply) => {
  const tenantId = requireTenant(request);
  const visitorId = parseVisitorId((request.params as { visitorId: string }).visitorId);
  if (!visitorId) return reply.code(400).send({ error: 'invalid_visitor_id' });

  const url =
    `${MSSQL_API_ORIGIN}/internal/analytics/visitors/${encodeURIComponent(visitorId)}/export` +
    `?tenant_id=${encodeURIComponent(tenantId)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${MSSQL_API_TOKEN}` } });
  if (!res.ok) {
    return reply.code(res.status).send({ error: 'export_failed' });
  }
  const data = (await res.json()) as { events: { tenant_id: string }[] };
  // Defense in depth: the storage API already filters by tenant.
  const filtered = data.events.filter((e) => e.tenant_id === tenantId);
  return { visitor_id: visitorId, tenant_id: tenantId, events: filtered };
});

app.delete('/v1/privacy/visitors/:visitorId', async (request, reply) => {
  const tenantId = requireTenant(request);
  const visitorId = parseVisitorId((request.params as { visitorId: string }).visitorId);
  if (!visitorId) return reply.code(400).send({ error: 'invalid_visitor_id' });

  const url =
    `${MSSQL_API_ORIGIN}/internal/analytics/visitors/${encodeURIComponent(visitorId)}` +
    `?tenant_id=${encodeURIComponent(tenantId)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${MSSQL_API_TOKEN}` },
  });
  if (!res.ok) {
    return reply.code(res.status).send({ error: 'delete_failed' });
  }
  const body = (await res.json()) as { anonymized: number };
  return { visitor_id: visitorId, tenant_id: tenantId, anonymized: body.anonymized };
});

app.post('/v1/admin/purge', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const result = purgeExpiredEvents(db);
  return { ok: true, ...result };
});

app.get('/v1/admin/dlq', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const { limit = '50' } = request.query as { limit?: string };
  return { items: listDlq(db, Number(limit)) };
});

app.post('/v1/admin/dlq/replay', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = (request.body as { ids?: number[] }) ?? {};
  const count = await replayDlq(db, body.ids);
  return { replayed: count };
});

try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`Query API on http://localhost:${PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
