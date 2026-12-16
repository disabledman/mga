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
    page_views, interactions, engagement_ms, landing_path, source, medium, campaign, channel
  ) VALUES (
    @tenant_id, @site_id, @session_id, @visitor_id, @stat_date, @t, @t,
    @pv, @interactions, @engagement_ms, @landing_path, @source, @medium, @campaign, @channel
  )
  ON CONFLICT(tenant_id, site_id, session_id) DO UPDATE SET
    stat_date     = CASE WHEN excluded.start_utc < start_utc THEN excluded.stat_date ELSE stat_date END,
    landing_path  = CASE WHEN excluded.start_utc < start_utc THEN excluded.landing_path ELSE landing_path END,
    source        = CASE WHEN excluded.start_utc < start_utc THEN excluded.source ELSE source END,
    medium        = CASE WHEN excluded.start_utc < start_utc THEN excluded.medium ELSE medium END,
    campaign      = CASE WHEN excluded.start_utc < start_utc THEN excluded.campaign ELSE campaign END,
    channel       = CASE WHEN excluded.start_utc < start_utc THEN excluded.channel ELSE channel END,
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
}

function engagementMs(eventName: string, propertiesJson: string | null | undefined): number {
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
    landing_path: (ev.page_path ?? '').slice(0, 2048),
    source: traffic.source,
    medium: traffic.medium,
    campaign: traffic.campaign,
    channel: traffic.channel,
  };
}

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
