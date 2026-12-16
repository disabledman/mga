/**
 * Event time = client timestamp corrected for the device's clock skew.
 *
 * The SDK stamps each request with `sent_at` (its clock when sending). The collector compares
 * that with its own receive time: skew = received_at - sent_at, which is applied to every event
 * in the request. This keeps the true relative timing of events (even ones queued for a while)
 * while removing a wrong device clock. Without sent_at (older SDKs) the skew is taken as 0.
 */

/** Events older than this at receive time are dropped (same window as GA4). */
export const MAX_EVENT_AGE_MS = 72 * 60 * 60 * 1000;

export function clockSkewMs(sentAt: string | undefined, receivedAtMs: number): number {
  if (!sentAt) return 0;
  const sent = Date.parse(sentAt);
  return Number.isFinite(sent) ? receivedAtMs - sent : 0;
}

/**
 * Corrected ISO timestamp, never later than the receive time; null when the event is older than
 * MAX_EVENT_AGE_MS (stale replays, badly wrong clocks without sent_at).
 */
export function correctEventTime(
  clientTimestamp: string,
  skewMs: number,
  receivedAtMs: number
): string | null {
  const client = Date.parse(clientTimestamp);
  if (!Number.isFinite(client)) return new Date(receivedAtMs).toISOString();
  const corrected = Math.min(client + skewMs, receivedAtMs);
  if (corrected < receivedAtMs - MAX_EVENT_AGE_MS) return null;
  return new Date(corrected).toISOString();
}
