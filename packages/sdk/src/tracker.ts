export interface MgaInitOptions {
  siteId: string;
  writeKey: string;
  apiHost?: string;
  tenantId?: string;
  consentRequired?: boolean;
  /** Attach the id from analytics('identify', id) to events (identified_user_hash). Default false. */
  allowIdentify?: boolean;
  sampleRate?: number;
  autoTrack?: {
    pageView?: boolean;
    clicks?: boolean;
    outboundLinks?: boolean;
    /** Send user_engagement (foreground time) when the page is hidden/closed. Default true. */
    engagement?: boolean;
    /** Send scroll events at 25/50/75/90% of page depth, once each per page view. Default true. */
    scroll?: boolean;
  };
  clickSelector?: string;
  maskQueryParams?: string[];
  /** Paths never tracked: exact path, or a prefix ending in '*' ('/account/*'). */
  blockPaths?: string[];
  /**
   * When set, only these paths are tracked (same pattern rules as blockPaths); blockPaths still
   * applies on top. Matching ignores case and a trailing slash.
   */
  allowPaths?: string[];
}

type ConsentState = 'pending' | 'granted' | 'denied';
type Command = [string, ...unknown[]];

interface QueuedEvent {
  event_id: string;
  tenant_id: string;
  site_id: string;
  event_name: string;
  timestamp: string;
  client_ts: string;
  session_id: string;
  visitor_id: string;
  page_url?: string;
  page_path?: string;
  referrer?: string;
  user_agent?: string;
  device_type?: string;
  browser?: string;
  os?: string;
  country?: string;
  track_id?: string;
  consent_granted?: boolean;
  properties?: Record<string, unknown>;
}

const COOKIE_VISITOR = '_mga_vid';
const COOKIE_SESSION = '_mga_sid';
/** GA-style inactivity timeout: the session cookie expires after 30 min without events. */
const SESSION_TIMEOUT_SEC = 30 * 60;
/** Events per request: keeps each body far below the 64 KB keepalive/sendBeacon budget. */
const QUEUE_MAX = 20;
/** Events kept for retry while the collector is unreachable (oldest dropped beyond this). */
const RETRY_QUEUE_MAX = 100;
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** Events that could not be handed to the browser at unload; resent on the next page load. */
const STORAGE_UNSENT = '_mga_unsent';
const UNSENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FLUSH_MS = 5000;

let config: MgaInitOptions | null = null;
let consent: ConsentState = 'pending';
let queue: QueuedEvent[] = [];
let pendingBuffer: QueuedEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let lastClickKey = '';
let lastClickAt = 0;
let initialized = false;
let optedOut = false;
let droppedOverflow = 0;
let retryAttempt = 0;
let retryAt = 0;
let superProps: Record<string, unknown> = {};
/**
 * Member id from analytics('identify', id), kept in page memory only (never written to the device).
 * May be set before consent: it is attached to events only once consent is granted.
 */
let identifiedUserId: string | null = null;
/** Member id that was current when a held (pre-consent) event was created. */
const heldIdentity = new WeakMap<QueuedEvent, string>();

/** identify(null | undefined | '') clears; strings and numbers set (trimmed, max 64); else ignored. */
function setIdentity(value: unknown): void {
  if (value === null || value === undefined) {
    identifiedUserId = null;
    return;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const id = String(value).trim().slice(0, 64);
  identifiedUserId = id || null;
}
let lastPageViewPath = '';
let lastPageViewAt = 0;
let spaNavTimer: ReturnType<typeof setTimeout> | null = null;
let pendingNavKind: 'push' | 'replace' | null = null;

function uuid(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : null;
}

function writeCookie(name: string, value: string, maxAgeSec: number): void {
  const maxAge = Math.floor(maxAgeSec);
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAge}; SameSite=Lax`;
}

function hashId(): string {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Visitor id for this page when the cookie cannot be stored (file://, cookies blocked). */
let memoryVisitorId: string | null = null;

function getVisitorId(): string {
  let vid = readCookie(COOKIE_VISITOR) ?? memoryVisitorId;
  if (!vid) {
    vid = hashId();
    writeCookie(COOKIE_VISITOR, vid, 365 * 86400);
  }
  // Without this, a browser that drops the cookie would get a new visitor on every event.
  memoryVisitorId = vid;
  return vid;
}

/** Session id kept in memory only, used until consent is granted. */
let memorySessionId: string | null = null;

/**
 * With consent, the cookie itself carries the inactivity timeout (max-age = 30 min, renewed on
 * every event), so the session survives full page loads and is shared across tabs; once the
 * cookie expires the next event starts a new session.
 *
 * Without consent nothing is read from or written to the device (ePrivacy covers both): the
 * session id lives in memory for this page only.
 */
function getSessionId(): string {
  if (consent !== 'granted') {
    if (!memorySessionId) memorySessionId = hashId();
    return memorySessionId;
  }
  const sid = readCookie(COOKIE_SESSION) ?? memorySessionId ?? hashId();
  memorySessionId = sid;
  writeCookie(COOKIE_SESSION, sid, SESSION_TIMEOUT_SEC);
  return sid;
}

/** Remove MGA cookies (consent denied / opt-out). */
function clearCookies(): void {
  memoryVisitorId = null;
  for (const name of [COOKIE_VISITOR, COOKIE_SESSION]) {
    document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
  }
}

function maskUrl(url: string): string {
  if (!config?.maskQueryParams?.length) return url;
  try {
    const u = new URL(url);
    for (const p of config.maskQueryParams) {
      if (u.searchParams.has(p)) u.searchParams.set(p, '[masked]');
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Lower-case, without a trailing slash ('/' stays '/'). */
function normalizePath(path: string): string {
  const p = path.toLowerCase();
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

function matchesPath(path: string, patterns: string[]): boolean {
  const target = normalizePath(path);
  return patterns.some((pattern) => {
    if (pattern.endsWith('*')) return target.startsWith(pattern.slice(0, -1).toLowerCase());
    return target === normalizePath(pattern);
  });
}

/**
 * Whether events of a page are recorded. `path` is the page the event belongs to, which after an
 * SPA navigation is not the current location (engagement of the page just left).
 */
function isTrackedPath(path: string): boolean {
  if (!config) return false;
  if (config.allowPaths?.length && !matchesPath(path, config.allowPaths)) return false;
  return !(config.blockPaths?.length && matchesPath(path, config.blockPaths));
}

function canSend(): boolean {
  if (!config) return false;
  if (config.consentRequired) return consent === 'granted';
  return consent !== 'denied';
}

/**
 * Rough client-side hints only: the collector re-parses the User-Agent header it receives and
 * overrides browser / os / device_type. The one thing only the client can see is iPadOS 13+,
 * which sends a desktop Mac UA: a "Mac" with a touch screen is reported as a tablet.
 */
function parseUa(): { device_type: string; browser: string; os: string } {
  const ua = navigator.userAgent;
  const isIpadOs =
    /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
  let device_type = 'desktop';
  if (isIpadOs || /Tablet|iPad/i.test(ua)) device_type = 'tablet';
  else if (/Mobi|Android|iPhone/i.test(ua)) device_type = 'mobile';

  let browser = 'unknown';
  if (/Edg\//i.test(ua)) browser = 'edge';
  else if (/Chrome\//i.test(ua)) browser = 'chrome';
  else if (/Firefox\//i.test(ua)) browser = 'firefox';
  else if (/Safari\//i.test(ua)) browser = 'safari';

  let os = 'unknown';
  if (/iPhone|iPad|iPod/i.test(ua) || isIpadOs) os = 'ios'; // before Mac: iOS UAs say "like Mac OS X"
  else if (/Windows/i.test(ua)) os = 'windows';
  else if (/Android/i.test(ua)) os = 'android';
  else if (/Mac OS/i.test(ua)) os = 'macos';
  else if (/Linux/i.test(ua)) os = 'linux';

  return { device_type, browser, os };
}

/** 32-bit FNV-1a: small, fast, well distributed for ids. */
function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Sampling is decided once per visitor (per session before consent), not per event:
 * the same key always gets the same answer, so a sampled visitor's sessions and funnels
 * stay complete and unsampled visitors send nothing.
 */
function inSample(key: string): boolean {
  const rate = config?.sampleRate ?? 1;
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return fnv1a(`${config?.siteId}:${key}`) / 4294967296 < rate;
}

/** Schema limits enforced by the collector; one oversize field would reject the whole batch. */
function clip(value: string | undefined, max: number): string | undefined {
  return value !== undefined && value.length > max ? value.slice(0, max) : value;
}

function fitToSchema(ev: QueuedEvent): QueuedEvent {
  ev.event_name = clip(ev.event_name, 64) as string;
  ev.page_url = clip(ev.page_url, 2048);
  ev.page_path = clip(ev.page_path, 2048);
  ev.referrer = clip(ev.referrer, 2048);
  ev.track_id = clip(ev.track_id, 128);
  if (ev.properties && typeof ev.properties.track_id === 'string') {
    ev.properties.track_id = clip(ev.properties.track_id, 128);
  }
  return ev;
}

/** Page an event belongs to; defaults to the current location. */
interface PageRef {
  path: string;
  url: string;
}

function buildEvent(
  eventName: string,
  props?: Record<string, unknown>,
  page?: PageRef
): QueuedEvent | null {
  if (!config || optedOut || !isTrackedPath(page?.path ?? location.pathname)) return null;

  const sessionId = getSessionId();
  const visitorId = consent === 'granted' ? getVisitorId() : 'anonymous';
  if (!inSample(visitorId === 'anonymous' ? sessionId : visitorId)) return null;

  const ua = parseUa();
  const now = new Date().toISOString();
  const mergedProps = { ...superProps, ...props };
  // Before consent the member id is not put on the event; flushPending adds it on grant.
  const identity = identifiedUserId && config.allowIdentify ? identifiedUserId : null;
  if (identity && consent === 'granted') {
    mergedProps.identified_user_hash = identity;
  }
  const rate = config.sampleRate ?? 1;
  // Lets reports scale sampled counts back up (count / sample_rate).
  if (rate < 1) mergedProps.sample_rate = rate;

  const ev: QueuedEvent = {
    event_id: uuid(),
    tenant_id: config.tenantId ?? 't_default',
    site_id: config.siteId,
    event_name: eventName,
    timestamp: now,
    client_ts: now,
    session_id: sessionId,
    visitor_id: visitorId,
    page_url: page?.url ?? maskUrl(location.href),
    page_path: page?.path ?? location.pathname,
    referrer: document.referrer || undefined,
    user_agent: navigator.userAgent.slice(0, 512),
    ...ua,
    consent_granted: consent === 'granted',
    properties: Object.keys(mergedProps).length ? mergedProps : undefined,
  };
  if (identity && consent !== 'granted') heldIdentity.set(ev, identity);
  return ev;
}

function shouldFlushImmediately(eventName: string): boolean {
  return eventName === 'click' || eventName === 'outbound_click' || eventName.startsWith('custom:');
}

function scheduleFlush(immediate = false): void {
  if (immediate) {
    void flush();
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(() => void flush(), FLUSH_MS);
  }
}

function enqueue(ev: QueuedEvent, holdUntilConsent = false): void {
  fitToSchema(ev);
  if (holdUntilConsent || (config?.consentRequired && consent === 'pending')) {
    pendingBuffer.push(ev);
    if (pendingBuffer.length > QUEUE_MAX * 2) {
      pendingBuffer.shift();
      droppedOverflow += 1;
    }
    return;
  }

  if (!canSend()) return;

  queue.push(ev);
  trimQueue();
  if (queue.length >= QUEUE_MAX) {
    void flush();
    return;
  }
  scheduleFlush(shouldFlushImmediately(ev.event_name));
}

function flushPending(): void {
  if (consent !== 'granted') return;
  const visitorId = getVisitorId();
  // Continue an existing session cookie if there is one; held events join that session.
  const sessionId = getSessionId();
  // Held events were sampled by session; re-decide by visitor now that we have one.
  const sampled = inSample(visitorId);
  for (const ev of pendingBuffer) {
    if (!sampled) continue;
    ev.consent_granted = true;
    ev.visitor_id = visitorId;
    ev.session_id = sessionId;
    // Member id that was current when this event happened (identify called before consent).
    const identity = heldIdentity.get(ev);
    if (identity) ev.properties = { ...ev.properties, identified_user_hash: identity };
    queue.push(ev);
  }
  pendingBuffer = [];
  restoreUnsent();
  void flush();
}

/** Bound memory while the collector is unreachable: drop the oldest events. */
function trimQueue(): void {
  if (queue.length > RETRY_QUEUE_MAX) {
    droppedOverflow += queue.length - RETRY_QUEUE_MAX;
    queue.splice(0, queue.length - RETRY_QUEUE_MAX);
  }
}

function collectUrl(path: '/v1/collect' | '/v1/collect/beacon'): string {
  return `${config?.apiHost ?? ''}${path}`;
}

/**
 * sent_at is the client clock at the moment of sending; the collector compares it with its own
 * receive time to correct every event timestamp for the device's clock skew.
 */
function payloadBody(events: QueuedEvent[]): string {
  return JSON.stringify({
    site_id: config!.siteId,
    write_key: config!.writeKey,
    sent_at: new Date().toISOString(),
    events,
  });
}

type SendOutcome = 'ok' | 'retry' | 'drop';

/**
 * text/plain keeps this a CORS "simple" request: no preflight round trip, which also matters
 * for keepalive requests during unload. The collector parses the JSON body either way.
 */
async function post(body: string): Promise<SendOutcome> {
  try {
    const res = await fetch(collectUrl('/v1/collect'), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body,
      keepalive: body.length < 60_000,
      mode: 'cors',
      credentials: 'omit',
    });
    if (res.ok) return 'ok';
    if (res.status === 408 || res.status === 429 || res.status >= 500) return 'retry';
    // 400/401/403/413: resending the same events cannot succeed.
    console.warn('[mga] collect rejected:', res.status, await res.text().catch(() => ''));
    return 'drop';
  } catch {
    // Network error / collector down. The request may still have arrived; resending is safe
    // because the server de-duplicates by event_id.
    return 'retry';
  }
}

function scheduleRetry(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => void flush(), Math.max(0, retryAt - Date.now()));
}

function persistUnsent(events: QueuedEvent[]): void {
  if (!events.length) return;
  try {
    const existing = JSON.parse(localStorage.getItem(STORAGE_UNSENT) || '[]') as QueuedEvent[];
    const merged = existing.concat(events).slice(-RETRY_QUEUE_MAX);
    localStorage.setItem(STORAGE_UNSENT, JSON.stringify(merged));
  } catch {
    /* storage unavailable (private mode, quota): events are lost */
  }
}

function clearUnsent(): void {
  try {
    localStorage.removeItem(STORAGE_UNSENT);
  } catch {
    /* ignore */
  }
}

/** Re-queue events saved at a previous unload (same site, not older than 24h). */
function restoreUnsent(): void {
  if (!config || !canSend()) return;
  let saved: QueuedEvent[] = [];
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_UNSENT) || '[]') as QueuedEvent[];
    localStorage.removeItem(STORAGE_UNSENT);
  } catch {
    return;
  }
  const cutoff = Date.now() - UNSENT_MAX_AGE_MS;
  const valid = saved.filter(
    (e) => e && e.site_id === config!.siteId && Date.parse(e.timestamp) > cutoff
  );
  if (!valid.length) return;
  queue.unshift(...valid);
  trimQueue();
  scheduleFlush(true);
}

/**
 * Page is going away (pagehide / hidden): hand everything to the browser synchronously.
 * sendBeacon survives unload; if it refuses (size/quota), try a keepalive fetch and also
 * persist the events so the next page load resends them (duplicates are de-duplicated).
 */
/*
 * Engagement time (GA4-style): time the page spends in the foreground. Accumulated while
 * visible and sent as a user_engagement event whenever the page is hidden or closed, so the
 * server can tell a 2-minute read from a bounce even on single-page visits.
 */
let visibleSince = 0;
let engagedMs = 0;

function startEngagement(): void {
  if (document.visibilityState === 'visible' && !visibleSince) visibleSince = Date.now();
}

function takeEngagement(): number {
  if (visibleSince) {
    engagedMs += Math.max(0, Date.now() - visibleSince);
    visibleSince = 0;
  }
  const ms = engagedMs;
  engagedMs = 0;
  return ms;
}

function sendEngagement(): void {
  if (!config || config.autoTrack?.engagement === false) return;
  const ms = takeEngagement();
  if (ms < 1000) return; // ignore flickers (prerender, instant tab switches)
  // Credited to the page being viewed (after an SPA navigation, location already shows the next one).
  const ev = buildEvent('user_engagement', { engagement_time_msec: ms }, currentPage ?? undefined);
  if (ev) enqueue(ev, Boolean(config.consentRequired && consent === 'pending'));
}

function onPageHidden(): void {
  sendEngagement();
  flushOnUnload();
}

function flushOnUnload(): void {
  if (!config || !canSend()) return;
  while (queue.length) {
    const events = queue.splice(0, QUEUE_MAX);
    const body = payloadBody(events);
    const beaconed =
      typeof navigator.sendBeacon === 'function' &&
      navigator.sendBeacon(
        collectUrl('/v1/collect/beacon'),
        new Blob([body], { type: 'text/plain;charset=UTF-8' })
      );
    if (!beaconed) {
      persistUnsent(events);
      void post(body);
    }
  }
}

async function flush(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!config || queue.length === 0 || !canSend()) return;
  if (Date.now() < retryAt) {
    scheduleRetry(); // collector was failing: wait for the backoff instead of hammering it
    return;
  }

  while (queue.length) {
    const events = queue.splice(0, QUEUE_MAX);
    const outcome = await post(payloadBody(events));
    if (outcome === 'ok') {
      retryAttempt = 0;
      retryAt = 0;
      continue;
    }
    if (outcome === 'drop') continue;

    // Retryable: put the events back in front and back off exponentially (5s .. 60s).
    queue.unshift(...events);
    trimQueue();
    retryAttempt += 1;
    retryAt = Date.now() + Math.min(RETRY_BASE_MS * 2 ** (retryAttempt - 1), RETRY_MAX_MS);
    scheduleRetry();
    return;
  }
}

/*
 * Page-level engagement: the page view currently on screen, and which scroll thresholds it has
 * reached. A new page view first closes the previous one (its engagement time is sent and
 * credited to it), then starts fresh counters.
 */
let currentPage: PageRef | null = null;
let scrollMarks = new Set<number>();
const SCROLL_THRESHOLDS = [25, 50, 75, 90];
let scrollCheckPending = false;

function beginPageView(): void {
  if (currentPage && currentPage.path !== location.pathname) {
    sendEngagement();
    startEngagement();
  }
  currentPage = { path: location.pathname, url: maskUrl(location.href) };
  scrollMarks = new Set();
}

function checkScroll(): void {
  scrollCheckPending = false;
  if (!config || config.autoTrack?.scroll === false || !currentPage) return;
  const doc = document.documentElement;
  const height = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const viewport = window.innerHeight || doc.clientHeight;
  if (!height || height <= viewport) return; // nothing to scroll (same as GA4: no event)
  const pct = ((window.scrollY || doc.scrollTop) + viewport) / height * 100;
  const hold = Boolean(config.consentRequired && consent === 'pending');
  for (const t of SCROLL_THRESHOLDS) {
    if (pct >= t && !scrollMarks.has(t)) {
      scrollMarks.add(t);
      const ev = buildEvent('scroll', { percent_scrolled: t }, currentPage);
      if (ev) enqueue(ev, hold);
    }
  }
}

function onScroll(): void {
  if (scrollCheckPending) return; // at most one check per 250 ms
  scrollCheckPending = true;
  setTimeout(checkScroll, 250);
}

function trackPage(extra?: Record<string, unknown>): void {
  const path = location.pathname + location.search;
  const now = Date.now();
  if (path === lastPageViewPath && now - lastPageViewAt < 1500) return;
  lastPageViewPath = path;
  lastPageViewAt = now;
  beginPageView();

  const hold = Boolean(config?.consentRequired && consent === 'pending');
  const ev = buildEvent('page_view', extra);
  if (ev) enqueue(ev, hold);
}

function resolveLinkPagePath(link: HTMLAnchorElement): string {
  try {
    const dest = new URL(link.href, location.href);
    if (dest.origin === location.origin) {
      return dest.pathname + dest.search;
    }
    return dest.href;
  } catch {
    return location.pathname + location.search;
  }
}

function trackClick(el: Element): void {
  if (el.closest('.no-track')) return;
  const target = el as HTMLElement;
  if (target.closest('input[type="password"], [autocomplete="current-password"]')) return;

  const link = el.closest('a') as HTMLAnchorElement | null;
  const trackId = el.getAttribute('data-track') ?? undefined;
  const effectiveTrackId =
    trackId ?? (link?.href ? `link:${resolveLinkPagePath(link)}` : undefined);
  const key = trackId ?? (link?.href ? link.href : el.tagName + (el.id || ''));
  const now = Date.now();
  if (key === lastClickKey && now - lastClickAt < 1000) return;
  lastClickKey = key;
  lastClickAt = now;

  const props: Record<string, unknown> = {
    element_tag: el.tagName.toLowerCase(),
    element_id: el.id || undefined,
  };
  if (effectiveTrackId) props.track_id = effectiveTrackId;

  if (link?.href) props.link_url = link.href;

  const hold = Boolean(config?.consentRequired && consent === 'pending');

  // Link clicks never emit page_view here: same-origin destinations count their own PV on load,
  // and outbound destinations are recorded as outbound_click (not as a PV of an external URL).
  if (config?.autoTrack?.outboundLinks && link?.href) {
    try {
      const dest = new URL(link.href, location.href);
      if (dest.origin !== location.origin) {
        const outProps: Record<string, unknown> = { link_url: link.href };
        if (effectiveTrackId) outProps.track_id = effectiveTrackId;
        const out = buildEvent('outbound_click', outProps);
        if (out) {
          if (effectiveTrackId) out.track_id = effectiveTrackId;
          enqueue(out, hold);
        }
        return;
      }
    } catch {
      /* ignore */
    }
  }

  const ev = buildEvent('click', props);
  if (!ev) return;
  if (effectiveTrackId) ev.track_id = effectiveTrackId;
  enqueue(ev, hold);
}

function onDocumentClick(e: MouseEvent): void {
  if (!config?.autoTrack?.clicks) return;
  const selector = config.clickSelector ?? '[data-track], a, button, [role="button"]';
  const target = e.target as Element | null;
  if (!target) return;
  const trackEl = target.closest('[data-track]');
  const el = trackEl ?? target.closest(selector);
  if (el) trackClick(el);
}

/**
 * Decide whether a history change is a new page:
 * - pushState / popstate: the path or query changed (GA4 "page changes based on browser history").
 * - replaceState only: the pathname changed. Routers call replaceState for state, scroll
 *   restoration and filter/query updates; those are not new page views.
 * Hash-only changes never count.
 */
function isNewSpaPage(kind: 'push' | 'replace'): boolean {
  if (!lastPageViewPath) return true;
  const current = location.pathname + location.search;
  if (current === lastPageViewPath) return false;
  if (kind === 'push') return true;
  const lastPathname = lastPageViewPath.split('?')[0];
  return location.pathname !== lastPathname;
}

function hookSpa(): void {
  const origPush = history.pushState.bind(history);
  const origReplace = history.replaceState.bind(history);

  const onNav = (kind: 'push' | 'replace'): void => {
    // Debounce redirects (push then replace): the strongest kind seen in the burst wins.
    pendingNavKind = pendingNavKind === 'push' || kind === 'push' ? 'push' : 'replace';
    if (spaNavTimer) clearTimeout(spaNavTimer);
    spaNavTimer = setTimeout(() => {
      const navKind = pendingNavKind ?? 'replace';
      spaNavTimer = null;
      pendingNavKind = null;
      if (isNewSpaPage(navKind)) trackPage({ spa: true });
    }, 300);
  };

  history.pushState = (...args) => {
    origPush(...args);
    onNav('push');
  };
  history.replaceState = (...args) => {
    origReplace(...args);
    onNav('replace');
  };
  window.addEventListener('popstate', () => onNav('push'));
}

function processCommand(args: Command): void {
  const [cmd, a, b] = args;
  switch (cmd) {
    case 'init': {
      config = a as MgaInitOptions;
      consent = config.consentRequired ? 'pending' : 'granted';
      if (!initialized) {
        initialized = true;
        if (config.autoTrack?.clicks !== false) {
          document.addEventListener('click', onDocumentClick, true);
        }
        hookSpa();
        startEngagement();
        restoreUnsent();
        if (config.autoTrack?.pageView !== false) {
          trackPage();
        }
      }
      break;
    }
    case 'consent': {
      const state = a as string;
      if (state === 'grant' || state === 'granted') {
        consent = 'granted';
        flushPending();
      } else if (state === 'deny' || state === 'denied') {
        consent = 'denied';
        identifiedUserId = null;
        queue = [];
        pendingBuffer = [];
        clearUnsent();
        clearCookies();
      } else consent = state as ConsentState;
      break;
    }
    case 'track': {
      const name = a as string;
      const props = (b as Record<string, unknown>) ?? {};
      const hold = Boolean(config?.consentRequired && consent === 'pending');
      const ev = buildEvent(name.startsWith('custom:') ? name : `custom:${name}`, props);
      if (ev) {
        if (typeof props.track_id === 'string') ev.track_id = props.track_id;
        enqueue(ev, hold);
      }
      break;
    }
    case 'page': {
      trackPage(a as Record<string, unknown> | undefined);
      break;
    }
    case 'set': {
      Object.assign(superProps, (a as Record<string, unknown>) ?? {});
      break;
    }
    case 'identify': {
      // Accepted at any time (even before init or consent); used only with allowIdentify and
      // consent granted. null / '' = logged out.
      setIdentity(a);
      break;
    }
    case 'opt_out': {
      optedOut = true;
      identifiedUserId = null;
      queue = [];
      pendingBuffer = [];
      clearUnsent();
      clearCookies();
      break;
    }
    case 'flush': {
      void flush();
      break;
    }
    default:
      break;
  }
}

function drainPreloadQueue(existing: unknown): void {
  if (!existing) return;

  const batches: unknown[][] = [];
  if (Array.isArray(existing)) {
    batches.push(existing);
  } else if (
    (typeof existing === 'object' || typeof existing === 'function') &&
    Array.isArray((existing as { q?: unknown }).q)
  ) {
    batches.push((existing as { q: unknown[] }).q);
  }

  for (const batch of batches) {
    for (const item of batch) {
      if (Array.isArray(item) && typeof item[0] === 'string') {
        processCommand(item as Command);
      }
    }
  }
}

function bootstrap(): void {
  const w = window as Window & {
    analytics?: { push: (args: Command) => void; q?: Command[] };
    MgaAnalytics?: { push: (args: Command) => void };
  };

  drainPreloadQueue(w.analytics);

  const api = (command: string, ...rest: unknown[]) => {
    processCommand([command, ...rest]);
  };
  const fn = api as typeof api & { push: (args: Command) => void; q: Command[] };
  fn.push = (args: Command) => processCommand(args);
  fn.q = [];

  w.analytics = fn;
  w.MgaAnalytics = fn;

  window.addEventListener('pagehide', onPageHidden);
  window.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('visibilitychange', () => {
    // Mobile browsers may discard a hidden page without firing pagehide.
    if (document.visibilityState === 'hidden') onPageHidden();
    else startEngagement();
  });
}

bootstrap();

export { processCommand as mgaProcessCommand };
