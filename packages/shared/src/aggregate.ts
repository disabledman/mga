import { withTransaction, type MgaDatabase } from './db.js';
import { localDate, normalizeTimeZone } from './time.js';
import {
  DAILY_LOGIN_INSERT_SQL,
  identifiedUser,
  PAGE_DAILY_UPSERT_SQL,
  PAGE_DEVICE_UPSERT_SQL,
  pageDailyContribution,
  pageDeviceContribution,
  prepareSessionUpsert,
  sessionUpsertParams,
} from './sessions.js';

/** Visitors without consent share 'anonymous'; they are not individual visitors. */
export function isCountableVisitor(visitorId: string | null | undefined): boolean {
  return Boolean(visitorId) && visitorId !== 'anonymous';
}

/** DailyClicks.TrackId is NVARCHAR(128). */
export const TRACK_ID_MAX = 128;

/**
 * Track id used for daily_clicks: explicit track_id, else properties.track_id, else link:<url>,
 * clipped to TRACK_ID_MAX (a long link URL must not make the storage insert fail).
 */
export function resolveAggregateTrackId(
  trackId: string | null | undefined,
  propertiesJson: string | null | undefined
): string | undefined {
  let id: string | undefined;
  if (trackId) id = trackId;
  else if (propertiesJson) {
    try {
      const props = JSON.parse(propertiesJson) as { track_id?: unknown; link_url?: unknown };
      if (typeof props.track_id === 'string') id = props.track_id;
      else if (typeof props.link_url === 'string') id = `link:${props.link_url}`;
    } catch {
      /* malformed properties */
    }
  }
  return id ? id.slice(0, TRACK_ID_MAX) : undefined;
}

/** UTC hour bucket, e.g. 2026-12-16T03:00:00 (dashboard converts to local time). */
export function utcStatHour(isoUtc: string): string {
  return isoUtc.slice(0, 13) + ':00:00';
}

export function countsAsClick(eventName: string): boolean {
  return eventName === 'click' || eventName === 'outbound_click' || eventName.startsWith('custom:');
}

/**
 * Legacy SDK versions sent a page_view for outbound link clicks (page_path = external URL).
 * Those are not real page views and are excluded from daily_page_views.
 */
export function isLegacyLinkPageView(eventName: string, propertiesJson: string | null | undefined): boolean {
  if (eventName !== 'page_view' || !propertiesJson) return false;
  try {
    return (JSON.parse(propertiesJson) as { link_click?: unknown }).link_click === true;
  } catch {
    return false;
  }
}

/**
 * Rebuild daily_page_views, daily_clicks, daily_visitors (site-local dates), visitors and
 * hourly_site_stats (UTC hours) from event_raw.
 * Run after changing a site's timezone or upgrading from UTC-bucketed daily stats.
 */
export function rebuildDailyAggregates(db: MgaDatabase): {
  events: number;
  page_view_rows: number;
  click_rows: number;
  hourly_rows: number;
  visitor_rows: number;
  daily_visitor_rows: number;
  session_rows: number;
  page_device_rows: number;
  daily_login_rows: number;
  skipped_link_page_views: number;
} {
  const sites = db.prepare(`SELECT site_id, timezone FROM analytics_sites`).all() as {
    site_id: string;
    timezone: string;
  }[];
  const tzBySite = new Map(sites.map((s) => [s.site_id, normalizeTimeZone(s.timezone)]));

  const pv = new Map<string, ReturnType<typeof pageDailyContribution> & object>();
  const clicks = new Map<string, number>();
  const hourly = new Map<string, { pv: number; cl: number; cu: number }>();
  let events = 0;
  let skipped = 0;

  const rows = db
    .prepare(
      `SELECT tenant_id, site_id, event_name, event_time_utc, page_path, track_id, properties_json,
              visitor_id, session_id, page_url, referrer, device_type, browser, os, country_code
       FROM event_raw`
    )
    .all() as {
    tenant_id: string;
    site_id: string;
    event_name: string;
    event_time_utc: string;
    page_path: string | null;
    track_id: string | null;
    properties_json: string | null;
    visitor_id: string;
    session_id: string;
    page_url: string | null;
    referrer: string | null;
    device_type: string | null;
    browser: string | null;
    os: string | null;
    country_code: string | null;
  }[];
  const dailyVisitors = new Set<string>();
  const pageDevices = new Map<string, { views: number; engagement_ms: number }>();
  const dailyLogins = new Set<string>();

  for (const r of rows) {
    events += 1;
    const date = localDate(r.event_time_utc, tzBySite.get(r.site_id) ?? normalizeTimeZone(undefined));
    if (isCountableVisitor(r.visitor_id)) {
      dailyVisitors.add(JSON.stringify([r.tenant_id, r.site_id, date, r.visitor_id]));
    }
    const legacyLinkPv = isLegacyLinkPageView(r.event_name, r.properties_json);
    if (legacyLinkPv) skipped += 1;
    const pageC = pageDailyContribution(r);
    if (pageC) {
      const key = JSON.stringify([date, r.tenant_id, r.site_id, r.page_path]);
      const acc = pv.get(key);
      if (!acc) pv.set(key, { ...pageC });
      else for (const k of Object.keys(pageC) as (keyof typeof pageC)[]) acc[k] += pageC[k];
    }

    const devC = pageDeviceContribution(r);
    if (devC) {
      const key = JSON.stringify([date, r.tenant_id, r.site_id, r.page_path, devC.device_type, devC.os]);
      const acc = pageDevices.get(key) ?? { views: 0, engagement_ms: 0 };
      acc.views += devC.views;
      acc.engagement_ms += devC.engagement_ms;
      pageDevices.set(key, acc);
    }
    const user = identifiedUser(r.properties_json);
    if (user) dailyLogins.add(JSON.stringify([r.tenant_id, r.site_id, date, user]));

    const hourKey = JSON.stringify([utcStatHour(r.event_time_utc), r.tenant_id, r.site_id]);
    const h = hourly.get(hourKey) ?? { pv: 0, cl: 0, cu: 0 };
    if (r.event_name === 'page_view') {
      if (!legacyLinkPv) h.pv += 1;
    } else if (r.event_name === 'click' || r.event_name === 'outbound_click') h.cl += 1;
    else if (r.event_name.startsWith('custom:')) h.cu += 1;
    hourly.set(hourKey, h);

    const trackId = resolveAggregateTrackId(r.track_id, r.properties_json);
    if (countsAsClick(r.event_name) && trackId) {
      const key = JSON.stringify([date, r.tenant_id, r.site_id, trackId]);
      clicks.set(key, (clicks.get(key) ?? 0) + 1);
    }
  }

  const insertPv = db.prepare(PAGE_DAILY_UPSERT_SQL);
  const insertClick = db.prepare(
    `INSERT INTO daily_clicks (stat_date, tenant_id, site_id, track_id, click_count) VALUES (?, ?, ?, ?, ?)`
  );

  const insertHourly = db.prepare(
    `INSERT INTO hourly_site_stats (stat_hour, tenant_id, site_id, page_views, clicks, custom_events)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  const insertDailyVisitor = db.prepare(
    `INSERT INTO daily_visitors (tenant_id, site_id, stat_date, visitor_id) VALUES (?, ?, ?, ?)`
  );
  let visitorRows = 0;
  const upsertSession = prepareSessionUpsert(db);

  withTransaction(db, () => {
    db.exec(`DELETE FROM daily_page_views`);
    db.exec(`DELETE FROM daily_clicks`);
    db.exec(`DELETE FROM hourly_site_stats`);
    db.exec(`DELETE FROM daily_visitors`);
    db.exec(`DELETE FROM visitors`);
    db.exec(`DELETE FROM sessions`);
    db.exec(`DELETE FROM daily_page_devices`);
    db.exec(`DELETE FROM daily_logins`);
    const insertPageDevice = db.prepare(PAGE_DEVICE_UPSERT_SQL);
    for (const [key, c] of pageDevices) {
      const [d, t, s, p, device_type, os] = JSON.parse(key) as string[];
      insertPageDevice.run({ stat_date: d, tenant_id: t, site_id: s, page_path: p, device_type, os, ...c });
    }
    const insertLogin = db.prepare(DAILY_LOGIN_INSERT_SQL);
    for (const key of dailyLogins) {
      const [t, s, d, u] = JSON.parse(key) as string[];
      insertLogin.run({ tenant_id: t, site_id: s, stat_date: d, user_hash: u });
    }
    for (const r of rows) {
      upsertSession.run(
        sessionUpsertParams(r, tzBySite.get(r.site_id) ?? normalizeTimeZone(undefined))
      );
    }
    visitorRows = Number(
      db
        .prepare(
          `INSERT INTO visitors (tenant_id, site_id, visitor_id, first_seen_utc, last_seen_utc)
           SELECT tenant_id, site_id, visitor_id, MIN(event_time_utc), MAX(event_time_utc)
           FROM event_raw
           WHERE visitor_id != 'anonymous' AND visitor_id != ''
           GROUP BY tenant_id, site_id, visitor_id`
        )
        .run().changes
    );
    for (const key of dailyVisitors) {
      const [t, s, d, v] = JSON.parse(key) as string[];
      insertDailyVisitor.run(t, s, d, v);
    }
    for (const [key, h] of hourly) {
      const [hr, t, s] = JSON.parse(key) as string[];
      insertHourly.run(hr, t, s, h.pv, h.cl, h.cu);
    }
    for (const [key, c] of pv) {
      const [d, t, s, p] = JSON.parse(key) as string[];
      insertPv.run({ stat_date: d, tenant_id: t, site_id: s, page_path: p, ...c });
    }
    for (const [key, n] of clicks) {
      const [d, t, s, id] = JSON.parse(key) as string[];
      insertClick.run(d, t, s, id, n);
    }
  });

  return {
    events,
    page_view_rows: pv.size,
    click_rows: clicks.size,
    hourly_rows: hourly.size,
    visitor_rows: visitorRows,
    daily_visitor_rows: dailyVisitors.size,
    session_rows: Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get() as { c: number }).c
    ),
    page_device_rows: pageDevices.size,
    daily_login_rows: dailyLogins.size,
    skipped_link_page_views: skipped,
  };
}
