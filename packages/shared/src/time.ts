/**
 * Site-local calendar helpers. Daily reports are bucketed by the site's IANA time zone
 * (like GA property time zone), while raw events and hourly buckets stay in UTC.
 */

export const DEFAULT_TIMEZONE = process.env.MGA_DEFAULT_TIMEZONE || 'Asia/Taipei';

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Fall back to DEFAULT_TIMEZONE (then UTC) when the stored value is missing or invalid. */
export function normalizeTimeZone(timeZone: string | null | undefined): string {
  if (timeZone && isValidTimeZone(timeZone)) return timeZone;
  return isValidTimeZone(DEFAULT_TIMEZONE) ? DEFAULT_TIMEZONE : 'UTC';
}

function zonedParts(instant: Date, timeZone: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(instant)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

/** Offset of `timeZone` from UTC at `instant`, in ms (e.g. Asia/Taipei → +8h). */
function offsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** Local calendar date (YYYY-MM-DD) of an instant in `timeZone`. */
export function localDate(instant: Date | string, timeZone: string): string {
  const d = typeof instant === 'string' ? new Date(instant) : instant;
  const p = zonedParts(d, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00.000Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** UTC instant of local midnight starting `isoDate` in `timeZone` (DST-safe). */
export function localMidnightUtc(isoDate: string, timeZone: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(new Date(guess), timeZone);
  const corrected = guess - offsetMs(new Date(t), timeZone);
  if (corrected !== t) t = corrected;
  return new Date(t);
}

/**
 * Half-open UTC range [start, end) covering local dates `fromDate`..`toDate` inclusive,
 * as ISO strings comparable with event_time_utc.
 */
export function localDateRangeUtc(
  fromDate: string,
  toDate: string,
  timeZone: string
): { start: string; end: string } {
  return {
    start: localMidnightUtc(fromDate, timeZone).toISOString(),
    end: localMidnightUtc(addDays(toDate, 1), timeZone).toISOString(),
  };
}
