import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
  addDays,
  DEVICE_CATEGORIES,
  deviceCategorySql,
  isDeviceCategory,
  ENGAGED_SQL,
  getDlqCount,
  getProcessingDepth,
  getQueueDepth,
  getSiteTimeZone,
  initSchema,
  isDemoReadKeyActive,
  isDevMode,
  listDlq,
  localDate,
  localMidnightUtc,
  normalizeTimeZone,
  openDb,
  purgeExpiredEvents,
  replayDlq,
  requireSecrets,
  resolveTenantByApiKey,
  safeEqual,
  fastifyServerOptions,
  listenHost,
} from '@mga/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';

const PORT = Number(process.env.MGA_QUERY_PORT ?? 7100);
// MGA_MSSQL_API_URL may be the full batch endpoint (as the Writer uses it); privacy calls need its origin.
const MSSQL_API_ORIGIN = new URL(process.env.MGA_MSSQL_API_URL ?? 'http://127.0.0.1:7090').origin;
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

const app = Fastify(fastifyServerOptions());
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
  if (!isReport && path !== '/v1/sites' && !path.startsWith('/v1/privacy/')) return;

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

const STORAGE_TIMEOUT_MS = Number(process.env.MGA_STORAGE_TIMEOUT_MS ?? 15_000);

/**
 * Call the storage (MSSQL) API with a timeout. Returns the Response, or a ready error reply:
 * 504 when it did not answer in time, 502 when it could not be reached.
 */
async function storageFetch(
  url: string,
  init: RequestInit,
  reply: FastifyReply
): Promise<Response | null> {
  try {
    return await fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${MSSQL_API_TOKEN}` },
      signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = (err as Error)?.name === 'TimeoutError';
    reply.code(timedOut ? 504 : 502).send({ error: timedOut ? 'storage_timeout' : 'storage_unreachable' });
    return null;
  }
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

// Visitor report statements (rollup tables only contain countable visitors).
const countDailyVisitors = db.prepare(
  `SELECT COUNT(*) AS c FROM daily_visitors WHERE tenant_id = ? AND site_id = ? AND stat_date = ?`
);
const countNewVisitors = db.prepare(
  `SELECT COUNT(*) AS c
   FROM daily_visitors d
   JOIN visitors v
     ON v.tenant_id = d.tenant_id AND v.site_id = d.site_id AND v.visitor_id = d.visitor_id
     AND v.first_seen_utc >= ?
   WHERE d.tenant_id = ? AND d.site_id = ? AND d.stat_date = ?`
);
const countRetained = db.prepare(
  `SELECT COUNT(*) AS c
   FROM daily_visitors c
   WHERE c.tenant_id = ? AND c.site_id = ? AND c.stat_date = ?
     AND EXISTS (
       SELECT 1 FROM daily_visitors r
       WHERE r.tenant_id = c.tenant_id AND r.site_id = c.site_id AND r.visitor_id = c.visitor_id
         AND r.stat_date BETWEEN ? AND ?
     )`
);

// Rollups are filled on ingest; databases with events from before they existed need a rebuild.
{
  const hasEvents = db
    .prepare(`SELECT 1 AS x FROM event_raw WHERE visitor_id != 'anonymous' AND visitor_id != '' LIMIT 1`)
    .get();
  const hasRollup = db.prepare(`SELECT 1 AS x FROM visitors LIMIT 1`).get();
  if (hasEvents && !hasRollup) {
    console.warn(
      '[query-api] Visitor rollups are empty but event_raw has visitors: visitor reports will read 0. ' +
        'Stop services and run `npm run db:rebuild-aggregates` once.'
    );
  }
}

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

const sitesOfTenantStmt = db.prepare(
  `SELECT site_id, name, timezone, is_active FROM analytics_sites WHERE tenant_id = ? ORDER BY is_active DESC, name, site_id`
);

/** Sites of the API key's tenant (for the dashboard's site picker); never other tenants' sites. */
app.get('/v1/sites', async (request) => {
  const tenantId = requireTenant(request);
  const rows = sitesOfTenantStmt.all(tenantId) as Array<{
    site_id: string;
    name: string;
    timezone: string | null;
    is_active: number;
  }>;
  return {
    tenant_id: tenantId,
    sites: rows.map((r) => ({
      site_id: r.site_id,
      name: r.name,
      timezone: normalizeTimeZone(r.timezone),
      is_active: r.is_active === 1,
    })),
  };
});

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
      `SELECT page_path, SUM(view_count) AS views, SUM(engagement_ms) AS engagement_ms,
              SUM(scroll_25) AS scroll_25, SUM(scroll_50) AS scroll_50,
              SUM(scroll_75) AS scroll_75, SUM(scroll_90) AS scroll_90
       FROM daily_page_views
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY page_path
       HAVING SUM(view_count) > 0
       ORDER BY views DESC
       LIMIT 50`
    )
    .all(tenantId, site_id, since) as {
    page_path: string;
    views: number;
    engagement_ms: number;
    scroll_25: number;
    scroll_50: number;
    scroll_75: number;
    scroll_90: number;
  }[];

  // Entrances / exits: sessions (started in the window) whose first / last page view was here.
  const paths = rows.map((r) => r.page_path);
  const countBy = (col: 'landing_path' | 'exit_path') => {
    if (paths.length === 0) return new Map<string, number>();
    const list = db
      .prepare(
        `SELECT ${col} AS p, COUNT(*) AS c FROM sessions
         WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
           AND ${col} IN (${paths.map(() => '?').join(',')})
         GROUP BY ${col}`
      )
      .all(tenantId, site_id, since, ...paths) as { p: string; c: number }[];
    return new Map(list.map((x) => [x.p, x.c]));
  };
  const entrances = countBy('landing_path');
  const exits = countBy('exit_path');

  const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
  const pages = rows.map((r) => {
    const ex = exits.get(r.page_path) ?? 0;
    return {
      page_path: r.page_path,
      views: r.views,
      entrances: entrances.get(r.page_path) ?? 0,
      exits: ex,
      // GA: exits / views of the page. Can exceed 100% only for views from outside the window.
      exit_rate_pct: Math.min(pct(ex, r.views), 100),
      // GA4 "average engagement time per view".
      avg_engagement_time_sec: r.views ? Math.round((r.engagement_ms / 1000 / r.views) * 10) / 10 : 0,
      scroll_25_pct: Math.min(pct(r.scroll_25, r.views), 100),
      scroll_50_pct: Math.min(pct(r.scroll_50, r.views), 100),
      scroll_75_pct: Math.min(pct(r.scroll_75, r.views), 100),
      scroll_90_pct: Math.min(pct(r.scroll_90, r.views), 100),
    };
  });

  return { tenant_id: tenantId, site_id, timezone: timeZone, since, pages };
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

// ---- Sessions & acquisition (from the sessions rollup) ----

const SESSION_METRICS_SQL = `
  COUNT(*) AS sessions,
  COUNT(DISTINCT CASE WHEN visitor_id != 'anonymous' THEN visitor_id END) AS users,
  SUM(CASE WHEN ${ENGAGED_SQL} THEN 1 ELSE 0 END) AS engaged_sessions,
  SUM(page_views) AS page_views,
  SUM(engagement_ms) AS engagement_ms,
  SUM((julianday(end_utc) - julianday(start_utc)) * 86400) AS duration_sec`;

interface SessionAgg {
  sessions: number;
  users: number | null;
  engaged_sessions: number | null;
  page_views: number | null;
  engagement_ms: number | null;
  duration_sec: number | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** GA4-style session metrics; bounce rate = 100 - engagement rate. */
function sessionMetrics(r: SessionAgg) {
  const n = r.sessions || 0;
  const engaged = r.engaged_sessions ?? 0;
  const engagementRate = n ? (engaged / n) * 100 : 0;
  return {
    sessions: n,
    // Distinct visitors with consent (anonymous sessions have no stable visitor id).
    users: r.users ?? 0,
    engaged_sessions: engaged,
    engagement_rate_pct: round1(engagementRate),
    bounce_rate_pct: n ? round1(100 - engagementRate) : 0,
    pages_per_session: n ? Math.round(((r.page_views ?? 0) / n) * 100) / 100 : 0,
    avg_session_duration_sec: n ? round1((r.duration_sec ?? 0) / n) : 0,
    avg_engagement_time_sec: n ? round1((r.engagement_ms ?? 0) / 1000 / n) : 0,
  };
}

app.get('/v1/reports/sessions', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, days);

  const total = db
    .prepare(
      `SELECT ${SESSION_METRICS_SQL} FROM sessions
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?`
    )
    .get(tenantId, site_id, since) as unknown as SessionAgg;
  const daily = db
    .prepare(
      `SELECT stat_date, ${SESSION_METRICS_SQL} FROM sessions
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY stat_date ORDER BY stat_date`
    )
    .all(tenantId, site_id, since) as unknown as (SessionAgg & { stat_date: string })[];

  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    since,
    totals: sessionMetrics(total),
    daily: daily.map((d) => ({ date: d.stat_date, ...sessionMetrics(d) })),
  };
});

/** Allowed acquisition dimensions -> sessions columns (whitelist: never interpolate user input). */
const ACQUISITION_DIMENSIONS: Record<string, string[]> = {
  channel: ['channel'],
  source_medium: ['source', 'medium'],
  source: ['source'],
  medium: ['medium'],
  campaign: ['campaign', 'source', 'medium'],
  landing_page: ['landing_path'],
};

app.get('/v1/reports/acquisition', async (request, reply) => {
  const tenantId = requireTenant(request);
  const { site_id, days, dimension = 'channel' } = request.query as {
    site_id: string /* validated by preHandler */;
    days?: string;
    dimension?: string;
  };
  const cols = ACQUISITION_DIMENSIONS[dimension];
  if (!cols) {
    return reply
      .code(400)
      .send({ error: 'invalid_dimension', allowed: Object.keys(ACQUISITION_DIMENSIONS) });
  }
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, days);
  const colList = cols.join(', ');
  const rows = db
    .prepare(
      `SELECT ${colList}, ${SESSION_METRICS_SQL} FROM sessions
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY ${colList}
       ORDER BY sessions DESC
       LIMIT 50`
    )
    .all(tenantId, site_id, since) as unknown as (SessionAgg & Record<string, string>)[];

  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    since,
    dimension,
    rows: rows.map((r) => ({
      ...Object.fromEntries(cols.map((c) => [c, r[c]])),
      ...sessionMetrics(r),
    })),
  };
});

/**
 * Technology & geography (GA "Tech" / "Demographics" style), per session: device category,
 * browser, OS (parsed server-side from the User-Agent) and country (from CDN geo headers;
 * '(not set)' when no trusted proxy provides one). All four breakdowns in one call.
 */
const AUDIENCE_DIMENSIONS = ['device_type', 'browser', 'os', 'country'] as const;

app.get('/v1/reports/audience', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, days);

  const breakdowns: Record<string, unknown[]> = {};
  for (const col of AUDIENCE_DIMENSIONS) {
    const rows = db
      .prepare(
        `SELECT CASE WHEN ${col} = '' THEN '(not set)' ELSE ${col} END AS value, ${SESSION_METRICS_SQL}
         FROM sessions
         WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
         GROUP BY value
         ORDER BY sessions DESC
         LIMIT 20`
      )
      .all(tenantId, site_id, since) as unknown as (SessionAgg & { value: string })[];
    breakdowns[col] = rows.map((r) => ({ value: r.value, ...sessionMetrics(r) }));
  }
  return { tenant_id: tenantId, site_id, timezone: timeZone, since, ...breakdowns };
});

/** Every local date from `since` through today, so charts show days without data as 0. */
function datesFrom(since: string, timeZone: string): string[] {
  const today = siteToday(timeZone);
  const out: string[] = [];
  for (let d = since; d <= today && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

const DEVICE_SQL = deviceCategorySql('device_type', 'os');

/**
 * Daily page views by device category (PC, Mac, iPhone, iPad, Android phone/tablet, other),
 * for the share-per-day chart. days: 1–90, default 30.
 */
app.get('/v1/reports/devices/daily', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, String(Math.min(Number(days ?? 30) || 30, 90)));
  const rows = db
    .prepare(
      `SELECT stat_date, ${DEVICE_SQL} AS device, SUM(view_count) AS views
       FROM daily_page_devices
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY stat_date, device`
    )
    .all(tenantId, site_id, since) as { stat_date: string; device: string; views: number }[];
  const byDate = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const m = byDate.get(r.stat_date) ?? {};
    m[r.device] = Number(r.views);
    byDate.set(r.stat_date, m);
  }
  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    since,
    devices: DEVICE_CATEGORIES,
    daily: datesFrom(since, timeZone).map((date) => {
      const m = byDate.get(date) ?? {};
      const views = Object.fromEntries(DEVICE_CATEGORIES.map((d) => [d, m[d] ?? 0]));
      return { date, total: Object.values(views).reduce((a, b) => a + b, 0), views };
    }),
  };
});

/**
 * Top 20 pages of one local day by total engagement (foreground) time, optionally for one
 * device category. Also returns per-device totals for that day (for the filter buttons).
 */
app.get('/v1/reports/pages/devices', async (request, reply) => {
  const tenantId = requireTenant(request);
  const { site_id, date: dateParam, device } = request.query as {
    site_id: string /* validated by preHandler */;
    date?: string;
    device?: string;
  };
  const timeZone = getSiteTimeZone(db, site_id);
  let date: string;
  try {
    date = parseReportDate(dateParam, timeZone);
  } catch {
    return reply.code(400).send({ error: 'invalid_date' });
  }
  const filter = device && device !== 'all' ? device : null;
  if (filter && !isDeviceCategory(filter)) {
    return reply.code(400).send({ error: 'invalid_device', allowed: ['all', ...DEVICE_CATEGORIES] });
  }
  const pages = db
    .prepare(
      `SELECT page_path, SUM(view_count) AS views, SUM(engagement_ms) AS engagement_ms
       FROM daily_page_devices
       WHERE tenant_id = ? AND site_id = ? AND stat_date = ?
         ${filter ? `AND ${DEVICE_SQL} = ?` : ''}
       GROUP BY page_path
       HAVING SUM(engagement_ms) > 0
       ORDER BY engagement_ms DESC, views DESC, page_path
       LIMIT 20`
    )
    .all(...[tenantId, site_id, date, ...(filter ? [filter] : [])]) as {
    page_path: string;
    views: number;
    engagement_ms: number;
  }[];
  const totals = db
    .prepare(
      `SELECT ${DEVICE_SQL} AS device, SUM(view_count) AS views, SUM(engagement_ms) AS engagement_ms
       FROM daily_page_devices
       WHERE tenant_id = ? AND site_id = ? AND stat_date = ?
       GROUP BY device`
    )
    .all(tenantId, site_id, date) as { device: string; views: number; engagement_ms: number }[];
  const byDevice = new Map(totals.map((t) => [t.device, t]));
  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    date,
    device: filter ?? 'all',
    pages: pages.map((p) => ({
      page_path: p.page_path,
      engagement_ms: Number(p.engagement_ms),
      views: Number(p.views),
      // Average per view; 0 views means engagement from a page view on an earlier day.
      avg_engagement_ms: p.views > 0 ? Math.round(Number(p.engagement_ms) / Number(p.views)) : null,
    })),
    device_totals: DEVICE_CATEGORIES.map((d) => ({
      device: d,
      views: Number(byDevice.get(d)?.views ?? 0),
      engagement_ms: Number(byDevice.get(d)?.engagement_ms ?? 0),
    })),
  };
});

/**
 * Distinct logged-in users per local day: users the site identified with
 * analytics('identify', id). days: 1–90, default 30.
 */
app.get('/v1/reports/logins/daily', async (request) => {
  const tenantId = requireTenant(request);
  const { site_id, days } = request.query as { site_id: string /* validated by preHandler */; days?: string };
  const timeZone = getSiteTimeZone(db, site_id);
  const since = windowStart(timeZone, String(Math.min(Number(days ?? 30) || 30, 90)));
  const rows = db
    .prepare(
      `SELECT stat_date, COUNT(*) AS users FROM daily_logins
       WHERE tenant_id = ? AND site_id = ? AND stat_date >= ?
       GROUP BY stat_date`
    )
    .all(tenantId, site_id, since) as { stat_date: string; users: number }[];
  const byDate = new Map(rows.map((r) => [r.stat_date, Number(r.users)]));
  return {
    tenant_id: tenantId,
    site_id,
    timezone: timeZone,
    since,
    daily: datesFrom(since, timeZone).map((date) => ({ date, users: byDate.get(date) ?? 0 })),
  };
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

  // Served from the visitor rollups maintained on ingest (daily_visitors, visitors): cost is
  // proportional to the visitors active on the days involved, never to the event history.
  const cohortDate = addDays(reportDate, -7);
  const dayStartUtc = localMidnightUtc(reportDate, timeZone).toISOString();

  const uniqueRow = countDailyVisitors.get(tenantId, site_id, reportDate) as { c: number };

  // New = active on the report day and first seen at/after that day's local midnight.
  const newRow = countNewVisitors.get(dayStartUtc, tenantId, site_id, reportDate) as { c: number };
  const returning = uniqueRow.c - newRow.c;

  const cohortRow = countDailyVisitors.get(tenantId, site_id, cohortDate) as { c: number };

  // Retained = active on the cohort day (D-7) and again on any day D-6 .. D.
  const retainedRow = countRetained.get(
    tenantId,
    site_id,
    cohortDate,
    addDays(reportDate, -6),
    reportDate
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
    returning_visitors: returning,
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
  const res = await storageFetch(url, {}, reply);
  if (!res) return reply;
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
  const res = await storageFetch(url, { method: 'DELETE' }, reply);
  if (!res) return reply;
  if (!res.ok) {
    return reply.code(res.status).send({ error: 'delete_failed' });
  }
  const body = (await res.json()) as { anonymized: number };
  return { visitor_id: visitorId, tenant_id: tenantId, anonymized: body.anonymized };
});

app.post('/v1/admin/purge', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const result = await purgeExpiredEvents(db);
  return { ok: true, ...result };
});

app.get('/v1/admin/dlq', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const { limit } = request.query as { limit?: string };
  // Bounded: each DLQ row carries a full event payload.
  const n = Math.min(Math.max(Math.trunc(Number(limit ?? 50)) || 50, 1), 500);
  return { items: listDlq(db, n) };
});

app.post('/v1/admin/dlq/replay', async (request, reply) => {
  if (!requireAdmin(request, reply)) return;
  const body = (request.body as { ids?: number[] }) ?? {};
  const count = await replayDlq(db, body.ids);
  return { replayed: count };
});

try {
  // Internal service: loopback only by default (MGA_*_HOST to expose).
  await app.listen({ port: PORT, host: listenHost('MGA_QUERY_HOST', '127.0.0.1') });
  console.log(`Query API on http://localhost:${PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
