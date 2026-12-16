/**
 * Session traffic source (GA-style), derived on the server from the session's first event:
 * its page_url (UTM / click ids) and referrer. No SDK involvement needed.
 *
 * Precedence: utm_* -> ad click ids (gclid, msclkid) -> referrer (search / social / other site)
 * -> (direct). A referrer on the same site (www. ignored) counts as direct (self-referral).
 */

export interface TrafficSource {
  source: string;
  medium: string;
  campaign: string;
  channel: string;
}

const FIELD_MAX = 128;
const NOT_SET = '(not set)';

const SEARCH_ENGINES: [RegExp, string][] = [
  [/(^|\.)google\.[a-z.]+$/, 'google'],
  [/(^|\.)bing\.com$/, 'bing'],
  [/(^|\.)yahoo\.[a-z.]+$/, 'yahoo'],
  [/(^|\.)duckduckgo\.com$/, 'duckduckgo'],
  [/(^|\.)baidu\.com$/, 'baidu'],
  [/(^|\.)yandex\.[a-z.]+$/, 'yandex'],
  [/(^|\.)naver\.com$/, 'naver'],
  [/(^|\.)ecosia\.org$/, 'ecosia'],
  [/(^|\.)search\.brave\.com$/, 'brave'],
];

const SOCIAL_SITES: [RegExp, string][] = [
  [/(^|\.)facebook\.com$|(^|\.)fb\.me$/, 'facebook'],
  [/(^|\.)instagram\.com$/, 'instagram'],
  [/(^|\.)t\.co$|(^|\.)twitter\.com$|(^|\.)x\.com$/, 'twitter'],
  [/(^|\.)linkedin\.com$|(^|\.)lnkd\.in$/, 'linkedin'],
  [/(^|\.)line\.me$/, 'line'],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, 'youtube'],
  [/(^|\.)reddit\.com$/, 'reddit'],
  [/(^|\.)pinterest\.[a-z.]+$/, 'pinterest'],
  [/(^|\.)threads\.net$/, 'threads'],
  [/(^|\.)tiktok\.com$/, 'tiktok'],
  [/(^|\.)dcard\.tw$/, 'dcard'],
  [/(^|\.)ptt\.cc$/, 'ptt'],
];

const SEARCH_SOURCES = new Set(SEARCH_ENGINES.map(([, n]) => n));
const SOCIAL_SOURCES = new Set(SOCIAL_SITES.map(([, n]) => n));

function clip(v: string): string {
  return v.length > FIELD_MAX ? v.slice(0, FIELD_MAX) : v;
}

function parseUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

/** GA default channel grouping (simplified). */
export function channelFor(source: string, medium: string): string {
  const s = source.toLowerCase();
  const m = medium.toLowerCase();
  if (s === '(direct)' && (m === '(none)' || m === NOT_SET)) return 'Direct';
  const paid = /^(.*cp.*|ppc|retargeting|paid.*)$/.test(m);
  if (SEARCH_SOURCES.has(s) && paid) return 'Paid Search';
  if (SOCIAL_SOURCES.has(s) && paid) return 'Paid Social';
  if (m === 'organic' || (SEARCH_SOURCES.has(s) && m === 'referral')) return 'Organic Search';
  if (['social', 'social-network', 'social-media', 'sm', 'social network', 'social media'].includes(m)) {
    return 'Organic Social';
  }
  if (SOCIAL_SOURCES.has(s) && m === 'referral') return 'Organic Social';
  if (['email', 'e-mail', 'e_mail', 'e mail', 'newsletter'].includes(m) || s === 'email') return 'Email';
  if (['display', 'banner', 'cpm', 'interstitial', 'expandable'].includes(m)) return 'Display';
  if (m === 'affiliate') return 'Affiliates';
  if (paid) return 'Paid Other';
  if (m === 'referral') return 'Referral';
  return 'Unassigned';
}

function result(source: string, medium: string, campaign: string): TrafficSource {
  const src = clip(source);
  const med = clip(medium);
  return { source: src, medium: med, campaign: clip(campaign), channel: channelFor(src, med) };
}

export function classifyTraffic(
  pageUrl: string | null | undefined,
  referrer: string | null | undefined
): TrafficSource {
  const page = parseUrl(pageUrl);
  const params = page?.searchParams;

  // 1. Explicit campaign tagging wins.
  const utmSource = params?.get('utm_source')?.trim();
  if (utmSource) {
    return result(
      utmSource.toLowerCase(),
      params?.get('utm_medium')?.trim().toLowerCase() || NOT_SET,
      params?.get('utm_campaign')?.trim() || NOT_SET
    );
  }

  // 2. Ad click ids (auto-tagging).
  if (params?.has('gclid') || params?.has('gbraid') || params?.has('wbraid')) {
    return result('google', 'cpc', params?.get('utm_campaign')?.trim() || NOT_SET);
  }
  if (params?.has('msclkid')) return result('bing', 'cpc', NOT_SET);

  // 3. Referrer from another site.
  const ref = parseUrl(referrer);
  if (ref && /^https?:$/.test(ref.protocol)) {
    const refHost = bareHost(ref.hostname);
    const pageHost = page ? bareHost(page.hostname) : '';
    if (refHost && refHost !== pageHost) {
      for (const [re, name] of SEARCH_ENGINES) if (re.test(refHost)) return result(name, 'organic', NOT_SET);
      for (const [re, name] of SOCIAL_SITES) if (re.test(refHost)) return result(name, 'social', NOT_SET);
      return result(refHost, 'referral', NOT_SET);
    }
  }

  // 4. Nothing to go on.
  return result('(direct)', '(none)', NOT_SET);
}
