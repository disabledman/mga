import { isIPv4, isIPv6 } from 'node:net';
import type { AnalyticsEvent, MssqlEventDto } from './types.js';

type HeaderValue = string | string[] | undefined;
type RequestHeaders = Record<string, HeaderValue>;

const INVALID_COUNTRY_CODES = new Set(['XX', 'T1']);

function headerValue(headers: RequestHeaders, name: string): string | undefined {
  const raw = headers[name];
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return undefined;
}

export function resolveCountryCode(headers: RequestHeaders): string | undefined {
  const candidates = [
    headerValue(headers, 'cf-ipcountry'),
    headerValue(headers, 'x-country-code'),
    headerValue(headers, 'x-geo-country'),
  ];
  for (const value of candidates) {
    if (!value) continue;
    const code = value.toUpperCase();
    if (code.length === 2 && !INVALID_COUNTRY_CODES.has(code)) return code;
  }
  return undefined;
}

/** Expand an IPv6 address (no zone id) to 8 numeric groups, or null if malformed. */
function expandIpv6(ip: string): number[] | null {
  let tail: number[] = [];
  let addr = ip;
  // Embedded IPv4 in the last 32 bits, e.g. ::ffff:192.0.2.1 or 64:ff9b::192.0.2.1
  const v4 = addr.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    if (!isIPv4(v4[2])) return null;
    const o = v4[2].split('.').map(Number);
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    addr = v4[1].endsWith('::') ? v4[1] : v4[1].slice(0, -1);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - tail.length - head.length - rest.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill(0), ...rest, ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

/**
 * GA-style IP anonymization: IPv4 keeps the first 3 octets (/24), IPv6 keeps the first
 * 48 bits (/48). IPv4-mapped IPv6 is treated as IPv4. Invalid input returns undefined.
 */
export function anonymizeIp(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const addr = ip.trim().replace(/%.*$/, ''); // drop IPv6 zone id
  if (isIPv4(addr)) {
    const parts = addr.split('.');
    parts[3] = '0';
    return parts.join('.');
  }
  if (!isIPv6(addr)) return undefined;
  const groups = expandIpv6(addr);
  if (!groups) return undefined;
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isV4Mapped) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.0`;
  }
  return groups.slice(0, 3).map((g) => g.toString(16)).join(':') + '::';
}

/**
 * In-memory rate-limit key for a client IP: IPv4 as-is, IPv6 by /64 (one subscriber usually
 * owns a whole /64 and could otherwise rotate addresses to dodge the limit).
 */
export function rateLimitIpKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const addr = ip.trim().replace(/%.*$/, '');
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (isIPv4(addr)) return addr;
  if (isIPv6(addr)) {
    const groups = expandIpv6(addr);
    if (groups) return groups.slice(0, 4).map((g) => g.toString(16)).join(':') + '::/64';
  }
  return 'unknown';
}

export type IpStorageMode = 'anonymized' | 'none' | 'full';

/** MGA_IP_MODE: anonymized (default), none (do not store), full (store raw IP; opt-in). */
export function resolveIpStorageMode(raw = process.env.MGA_IP_MODE): IpStorageMode {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'none' || v === 'full' ? v : 'anonymized';
}

/** The client_ip value to persist for `rawIp` under `mode`. */
export function ipForStorage(rawIp: string | undefined, mode: IpStorageMode): string | undefined {
  if (mode === 'none') return undefined;
  if (mode === 'full') return rawIp && (isIPv4(rawIp) || isIPv6(rawIp.replace(/%.*$/, ''))) ? rawIp : undefined;
  return anonymizeIp(rawIp);
}

export function parseAllowedHosts(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.map((h) => String(h).trim()).filter(Boolean);
  } catch {
    /* fall through */
  }
  return raw.split(',').map((h) => h.trim()).filter(Boolean);
}

export function hostMatchesAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase().trim();
  return allowed.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      return h === p.slice(2) || h.endsWith(suffix);
    }
    if (p.endsWith('.*')) {
      return h.startsWith(p.slice(0, -2));
    }
    if (p.includes('*')) {
      const parts = p.split('.');
      const hostParts = h.split('.');
      if (parts.length !== hostParts.length) return false;
      return parts.every((seg, i) => seg === '*' || seg === hostParts[i]);
    }
    return h === p;
  });
}

export function toMssqlDto(event: AnalyticsEvent): MssqlEventDto {
  const props = { ...event.properties };
  if (event.track_id) props.track_id = event.track_id;

  return {
    event_id: event.event_id,
    tenant_id: event.tenant_id,
    site_id: event.site_id,
    event_name: event.event_name,
    event_time_utc: event.timestamp,
    session_id: event.session_id,
    visitor_id: event.visitor_id,
    page_url: event.page_url,
    page_path: event.page_path,
    referrer: event.referrer,
    user_agent: event.user_agent,
    device_type: event.device_type,
    browser: event.browser,
    os: event.os,
    country_code: event.country,
    client_ip: event.client_ip,
    track_id: event.track_id,
    properties_json: Object.keys(props).length ? JSON.stringify(props) : undefined,
    consent_granted: event.consent_granted,
  };
}

export function extractTrackId(properties?: Record<string, unknown>): string | undefined {
  if (!properties) return undefined;
  const id = properties.track_id;
  return typeof id === 'string' ? id : undefined;
}
