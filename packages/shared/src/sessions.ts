import type { MgaDatabase } from './db.js';
import { classifyTraffic } from './attribution.js';
import { countsAsClick, isLegacyLinkPageView } from './aggregate.js';
import { localDate } from './time.js';

/**
 * Session rollup, maintained per event on ingest (and by the rebuild from event_raw).
 *
 * Events can arrive late and out of order, so every field is merged order-independently:
 * start/end via MIN/MAX, counters by addition, and the session-scoped fields that belong to the
 * session's first event (landing page, traffic source, local stat_date) are replaced only when
 * an earlier event shows up. SQLite evaluates all SET expressions against the old row, so the
 * CASE checks see the previous start_utc.
 */
export const SESSION_UPSERT_SQL = `
  INSERT INTO sessions (
    tenant_id, site_id, session_id, visitor_id, stat_date, start_utc, end_utc,
    page_views, interactions, engagement_ms, landing_path, exit_path, last_pv_utc,
    device_type, browser, os, country,
    source, medium, campaign, channel
  ) VALUES (
    @tenant_id, @site_id, @session_id, @visitor_id, @stat_date, @t, @t,
    @pv, @interactions, @engagement_ms, @landing_path, @exit_path, @last_pv_utc,
    @device_type, @browser, @os, @country,
    @source, @medium, @campaign, @channel
  )
  ON CONFLICT(tenant_id, site_id, session_id) DO UPDATE SET
    stat_date     = CASE WHEN excluded.start_utc < start_utc THEN excluded.stat_date ELSE stat_date END,
    landing_path  = CASE WHEN excluded.start_utc < start_utc THEN excluded.landing_path ELSE landing_path END,
    source        = CASE WHEN excluded.start_utc < start_utc THEN excluded.source ELSE source END,
    medium        = CASE WHEN excluded.start_utc < start_utc THEN excluded.medium ELSE medium END,
    campaign      = CASE WHEN excluded.start_utc < start_utc THEN excluded.campaign ELSE campaign END,
    channel       = CASE WHEN excluded.start_utc < start_utc THEN excluded.channel ELSE channel END,
    device_type   = CASE WHEN excluded.start_utc < start_utc THEN excluded.device_type ELSE device_type END,
    browser       = CASE WHEN excluded.start_utc < start_utc THEN excluded.browser ELSE browser END,
    os            = CASE WHEN excluded.start_utc < start_utc THEN excluded.os ELSE os END,
    country       = CASE WHEN excluded.start_utc < start_utc THEN excluded.country ELSE country END,
    -- Exit page = page of the session's latest page_view (last_pv_utc is '' for other events).
    exit_path     = CASE WHEN excluded.last_pv_utc > last_pv_utc THEN excluded.exit_path ELSE exit_path END,
    last_pv_utc   = MAX(last_pv_utc, excluded.last_pv_utc),
    visitor_id    = CASE WHEN visitor_id = 'anonymous' THEN excluded.visitor_id ELSE visitor_id END,
    start_utc     = MIN(start_utc, excluded.start_utc),
    end_utc       = MAX(end_utc, excluded.end_utc),
    page_views    = page_views + excluded.page_views,
    interactions  = interactions + excluded.interactions,
    engagement_ms = engagement_ms + excluded.engagement_ms
`;

/** Max engagement credited per user_engagement event (guards against bogus client values). */
const ENGAGEMENT_EVENT_MAX_MS = 30 * 60 * 1000;

export interface SessionEventInput {
  tenant_id: string;
  site_id: string;
  session_id: string;
  visitor_id: string;
  event_name: string;
  event_time_utc: string;
  page_path?: string | null;
  page_url?: string | null;
  referrer?: string | null;
  properties_json?: string | null;
  device_type?: string | null;
  browser?: string | null;
  os?: string | null;
  country_code?: string | null;
}

export function engagementMs(eventName: string, propertiesJson: string | null | undefined): number {
  if (eventName !== 'user_engagement' || !propertiesJson) return 0;
  try {
    const v = Number((JSON.parse(propertiesJson) as { engagement_time_msec?: unknown }).engagement_time_msec);
    return Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), ENGAGEMENT_EVENT_MAX_MS) : 0;
  } catch {
    return 0;
  }
}

/** Parameters for SESSION_UPSERT_SQL contributed by one event. */
export function sessionUpsertParams(ev: SessionEventInput, timeZone: string): Record<string, string | number> {
  const traffic = classifyTraffic(ev.page_url, ev.referrer);
  const isPv = ev.event_name === 'page_view' && !isLegacyLinkPageView(ev.event_name, ev.properties_json);
  const path = (ev.page_path ?? '').slice(0, 2048);
  return {
    tenant_id: ev.tenant_id,
    site_id: ev.site_id,
    session_id: ev.session_id,
    visitor_id: ev.visitor_id,
    stat_date: localDate(ev.event_time_utc, timeZone),
    t: ev.event_time_utc,
    pv: isPv ? 1 : 0,
    interactions: countsAsClick(ev.event_name) ? 1 : 0,
    engagement_ms: engagementMs(ev.event_name, ev.properties_json),
    landing_path: path,
    exit_path: isPv ? path : '',
    last_pv_utc: isPv ? ev.event_time_utc : '',
    device_type: ev.device_type || '',
    browser: ev.browser || '',
    os: ev.os || '',
    country: (ev.country_code || '').toUpperCase(),
    source: traffic.source,
    medium: traffic.medium,
    campaign: traffic.campaign,
    channel: traffic.channel,
  };
}

/**
 * Per-page daily counters contributed by one event (daily_page_views): a view, engagement time
 * (user_engagement, credited to its page), or a scroll threshold reached (scroll event).
 * Returns null when the event adds nothing.
 */
export function pageDailyContribution(ev: SessionEventInput): {
  views: number;
  engagement_ms: number;
  scroll_25: number;
  scroll_50: number;
  scroll_75: number;
  scroll_90: number;
} | null {
  if (!ev.page_path) return null;
  const c = { views: 0, engagement_ms: 0, scroll_25: 0, scroll_50: 0, scroll_75: 0, scroll_90: 0 };
  if (ev.event_name === 'page_view') {
    if (isLegacyLinkPageView(ev.event_name, ev.properties_json)) return null;
    c.views = 1;
  } else if (ev.event_name === 'user_engagement') {
    c.engagement_ms = engagementMs(ev.event_name, ev.properties_json);
  } else if (ev.event_name === 'scroll' && ev.properties_json) {
    try {
      const pct = Number((JSON.parse(ev.properties_json) as { percent_scrolled?: unknown }).percent_scrolled);
      if (pct === 25 || pct === 50 || pct === 75 || pct === 90) c[`scroll_${pct}` as const] = 1;
    } catch {
      /* malformed */
    }
  }
  return Object.values(c).some((v) => v > 0) ? c : null;
}

export const PAGE_DAILY_UPSERT_SQL = `
  INSERT INTO daily_page_views (
    stat_date, tenant_id, site_id, page_path,
    view_count, engagement_ms, scroll_25, scroll_50, scroll_75, scroll_90
  ) VALUES (
    @stat_date, @tenant_id, @site_id, @page_path,
    @views, @engagement_ms, @scroll_25, @scroll_50, @scroll_75, @scroll_90
  )
  ON CONFLICT(stat_date, tenant_id, site_id, page_path) DO UPDATE SET
    view_count    = view_count + excluded.view_count,
    engagement_ms = engagement_ms + excluded.engagement_ms,
    scroll_25     = scroll_25 + excluded.scroll_25,
    scroll_50     = scroll_50 + excluded.scroll_50,
    scroll_75     = scroll_75 + excluded.scroll_75,
    scroll_90     = scroll_90 + excluded.scroll_90
`;

/** daily_page_devices: the views/engagement part of pageDailyContribution, keyed by device. */
export const PAGE_DEVICE_UPSERT_SQL = `
  INSERT INTO daily_page_devices (
    stat_date, tenant_id, site_id, page_path, device_type, os, view_count, engagement_ms
  ) VALUES (
    @stat_date, @tenant_id, @site_id, @page_path, @device_type, @os, @views, @engagement_ms
  )
  ON CONFLICT(stat_date, tenant_id, site_id, page_path, device_type, os) DO UPDATE SET
    view_count    = view_count + excluded.view_count,
    engagement_ms = engagement_ms + excluded.engagement_ms
`;

/** Views + engagement of one event for daily_page_devices, or null when it adds neither. */
export function pageDeviceContribution(
  ev: SessionEventInput
): { device_type: string; os: string; views: number; engagement_ms: number } | null {
  const c = pageDailyContribution(ev);
  if (!c || (c.views === 0 && c.engagement_ms === 0)) return null;
  return { device_type: ev.device_type || '', os: ev.os || '', views: c.views, engagement_ms: c.engagement_ms };
}

/**
 * The logged-in user's id on an event: properties.identified_user_hash, set by the SDK after
 * analytics('identify', id) (requires allowIdentify and consent). Null when absent.
 */
export function identifiedUser(propertiesJson: string | null | undefined): string | null {
  if (!propertiesJson) return null;
  try {
    const v = (JSON.parse(propertiesJson) as { identified_user_hash?: unknown }).identified_user_hash;
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const id = String(v).trim().slice(0, 64);
    return id || null;
  } catch {
    return null;
  }
}

export const DAILY_LOGIN_INSERT_SQL = `
  INSERT OR IGNORE INTO daily_logins (tenant_id, site_id, stat_date, user_hash)
  VALUES (@tenant_id, @site_id, @stat_date, @user_hash)
`;

export function prepareSessionUpsert(db: MgaDatabase) {
  return db.prepare(SESSION_UPSERT_SQL);
}

/**
 * GA4-style engaged session: >= 10 s of foreground time, or >= 2 page views, or an interaction.
 * Sessions from SDKs without engagement events fall back to wall-clock duration >= 10 s.
 * Bounce rate = 1 - engagement rate.
 */
export const ENGAGED_SQL = `(
  engagement_ms >= 10000 OR page_views >= 2 OR interactions >= 1
  OR (engagement_ms = 0 AND (julianday(end_utc) - julianday(start_utc)) * 86400 >= 10)
)`;
