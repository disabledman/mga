import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clockSkewMs,
  collectPayloadSchema,
  correctEventTime,
  createTrustProxy,
  createThrottledLogger,
  enqueueEvents,
  estimateQueueDepth,
  fastifyServerOptions,
  listenHost,
  FixedWindowRateLimiter,
  getProcessingDepth,
  getQueueDepth,
  hostMatchesAllowed,
  initSchema,
  ipForStorage,
  isBotUserAgent,
  openDb,
  parseAllowedHosts,
  rateLimitIpKey,
  resolveCountryCode,
  normalizeTimeZone,
  parseUserAgent,
  resolveDbPath,
  resolveIpStorageMode,
  type SiteConfig,
} from '@mga/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SDK_DIR = join(__dirname, '../../../packages/sdk/dist');
const SDK_PATH = join(SDK_DIR, 'tracker.js');
const SDK_MAP_PATH = join(SDK_DIR, 'tracker.js.map');
const DEMO_PATH = join(__dirname, '../../../examples/demo.html');

const PORT = Number(process.env.MGA_COLLECTOR_PORT ?? 7080);
const DB_PATH = resolveDbPath();
const db = openDb();
initSchema(db);

const siteStmt = db.prepare(`
  SELECT site_id, tenant_id, name, write_key, allowed_hosts, is_active, timezone
  FROM analytics_sites WHERE site_id = ? AND is_active = 1
`);

function loadSite(siteId: string): SiteConfig | null {
  const row = siteStmt.get(siteId) as
    | {
        site_id: string;
        tenant_id: string;
        name: string;
        write_key: string;
        allowed_hosts: string;
        is_active: number;
        timezone: string;
      }
    | undefined;
  if (!row) return null;
  return {
    site_id: row.site_id,
    tenant_id: row.tenant_id,
    name: row.name,
    write_key: row.write_key,
    allowed_hosts: parseAllowedHosts(row.allowed_hosts),
    is_active: Boolean(row.is_active),
    timezone: normalizeTimeZone(row.timezone),
  };
}

const IP_MODE = resolveIpStorageMode();
const demoSite = loadSite('s_demo');
console.log(`Collector DB: ${DB_PATH}`);
console.log(`Collector client_ip storage: ${IP_MODE}`);
console.log(`Collector s_demo allowed_hosts: ${JSON.stringify(demoSite?.allowed_hosts ?? [])}`);

// Reverse proxies whose X-Forwarded-For / geo headers are believed (default: loopback, i.e. Nginx
// on the same host). Invalid MGA_TRUST_PROXY fails startup.
let trustProxy: ReturnType<typeof createTrustProxy>;
try {
  trustProxy = createTrustProxy(process.env.MGA_TRUST_PROXY);
} catch (err) {
  console.error(`[collector] Refusing to start: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`Collector trusted proxies: ${trustProxy.description}`);

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_KEYS = envInt('MGA_RATE_LIMIT_MAX_KEYS', 100_000);
const ipLimiter = new FixedWindowRateLimiter(envInt('MGA_RATE_LIMIT_IP', 120), RATE_WINDOW_MS, RATE_MAX_KEYS);
const visitorLimiter = new FixedWindowRateLimiter(
  envInt('MGA_RATE_LIMIT_VISITOR', 60),
  RATE_WINDOW_MS,
  RATE_MAX_KEYS
);
ipLimiter.startSweeper();
visitorLimiter.startSweeper();

// Backpressure: when the Writer cannot drain the queue (down, storage API refusing), stop
// accepting before the disk fills. The SDK retries 5xx with backoff and keeps events in memory.
const QUEUE_MAX_DEPTH = envInt('MGA_QUEUE_MAX_DEPTH', 500_000);
let queueDepthEstimate = estimateQueueDepth(db);
setInterval(() => {
  try {
    queueDepthEstimate = estimateQueueDepth(db);
  } catch {
    /* keep last value */
  }
}, 1000).unref();
const logThrottled = createThrottledLogger(60_000);

// request.ip honors X-Forwarded-For only for hops coming from a trusted proxy.
// bodyLimit: 50 events at schema maximums stay well below 256 KB; larger bodies are rejected
// before JSON parsing costs CPU.
const app = Fastify({
  ...fastifyServerOptions(),
  bodyLimit: 256 * 1024,
  trustProxy: (address: string) => trustProxy.trust(address),
});

await app.register(cors, {
  origin: true,
  methods: ['POST', 'OPTIONS', 'GET'],
});

app.get('/health', async () => {
  const site = loadSite('s_demo');
  const allowed = site?.allowed_hosts ?? [];
  return {
    ok: true,
    db_path: DB_PATH,
    queue_depth: getQueueDepth(db),
    queue_depth_estimate: queueDepthEstimate,
    queue_max_depth: QUEUE_MAX_DEPTH,
    processing_depth: getProcessingDepth(db),
    rate_limit_keys: { ip: ipLimiter.size, visitor: visitorLimiter.size },
    demo_allowed_hosts: allowed,
    demo_host_checks: {
      '192.168.10.7': hostMatchesAllowed('192.168.10.7', allowed),
      '127.0.0.1': hostMatchesAllowed('127.0.0.1', allowed),
    },
  };
});

app.get('/sdk/tracker.js', async (_request, reply) => {
  try {
    const js = await readFile(SDK_PATH, 'utf8');
    return reply.type('application/javascript').send(js);
  } catch {
    return reply.code(404).send({ error: 'sdk_not_built', hint: 'npm run build -w @mga/sdk' });
  }
});

app.get('/sdk/tracker.js.map', async (_request, reply) => {
  try {
    const map = await readFile(SDK_MAP_PATH, 'utf8');
    return reply.type('application/json').send(map);
  } catch {
    return reply.code(404).send();
  }
});

app.get('/demo.html', async (_request, reply) => {
  try {
    const html = await readFile(DEMO_PATH, 'utf8');
    return reply.type('text/html; charset=utf-8').send(html);
  } catch {
    return reply.code(404).send({ error: 'demo_not_found' });
  }
});

async function handleCollect(request: FastifyRequest, reply: FastifyReply) {
  // The SDK sends text/plain (a CORS "simple" request: no preflight, and allowed for
  // navigator.sendBeacon); application/json is still accepted.
  let body: unknown = request.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return reply.code(400).send({ error: 'invalid_json' });
    }
  }
  const parsed = collectPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return reply.code(400).send({ error: 'invalid_payload', details: parsed.error.flatten() });
  }

  const receivedAtMs = Date.now();
  const { site_id, write_key, events, sent_at } = parsed.data;

  // Cheap rejections first, and without logging, so a flood cannot fill the disk with logs.
  // Client IP as resolved by Fastify: X-Forwarded-For counts only via trusted proxies.
  const rawIp = request.ip;
  if (!ipLimiter.hit(`${site_id}:ip:${rateLimitIpKey(rawIp)}`)) {
    return reply.code(429).send({ error: 'rate_limited', scope: 'ip' });
  }
  if (queueDepthEstimate >= QUEUE_MAX_DEPTH) {
    logThrottled('queue_full', () =>
      request.log.error(
        { queue_depth_estimate: queueDepthEstimate, queue_max_depth: QUEUE_MAX_DEPTH },
        'queue full: rejecting collect with 503 (is the Writer running and the storage API reachable?)'
      )
    );
    return reply.header('Retry-After', '60').code(503).send({ error: 'queue_full' });
  }

  const site = loadSite(site_id);
  if (!site || site.write_key !== write_key) {
    return reply.code(401).send({ error: 'unauthorized' });
  }

  const originHeader = request.headers.origin as string | undefined;
  const origin =
    originHeader && originHeader !== 'null'
      ? originHeader
      : (request.headers.referer as string) || '';
  let host = '';
  try {
    host = origin ? new URL(origin).hostname : '';
  } catch {
    host = '';
  }
  if (host && !hostMatchesAllowed(host, site.allowed_hosts)) {
    logThrottled(`origin:${site_id}:${host}`, () =>
      request.log.warn(
        { host, allowed_hosts: site.allowed_hosts, db_path: DB_PATH },
        'origin_not_allowed (logged once per minute per site/host)'
      )
    );
    return reply.code(403).send({ error: 'origin_not_allowed', host, allowed_hosts: site.allowed_hosts });
  }

  // Bot filtering uses the UA the server actually received, not the one in the JSON payload.
  const headerUa = request.headers['user-agent'];
  if (isBotUserAgent(headerUa)) {
    request.log.debug({ user_agent: headerUa }, 'collect dropped: bot user agent');
    return reply.code(204).send();
  }
  const userAgent = (headerUa as string).slice(0, 512);

  // Geo headers are set by the CDN/proxy; from a direct client they are spoofable.
  const viaTrustedProxy = trustProxy.trust(request.socket.remoteAddress);
  const countryCode = viaTrustedProxy ? resolveCountryCode(request.headers) : undefined;
  // The raw IP is only used in memory (above); what gets queued/stored follows MGA_IP_MODE.
  const storedIp = ipForStorage(rawIp, IP_MODE);

  // Event time: client timestamp corrected by this request's clock skew (see eventtime.ts).
  const skewMs = clockSkewMs(sent_at, receivedAtMs);
  let tooOld = 0;
  const accepted: (typeof events[number] & { timestamp: string })[] = [];
  for (const e of events) {
    if (isBotUserAgent(e.user_agent ?? userAgent)) continue;
    const timestamp = correctEventTime(e.timestamp, skewMs, receivedAtMs);
    if (!timestamp) {
      tooOld += 1;
      continue;
    }
    // 'anonymous' is shared by every visitor without consent; the IP limit still applies.
    if (e.visitor_id !== 'anonymous' && !visitorLimiter.hit(`${site_id}:vid:${e.visitor_id}`)) continue;
    accepted.push({ ...e, timestamp });
  }
  if (tooOld) request.log.debug({ site_id, too_old: tooOld, skew_ms: skewMs }, 'collect dropped stale events');

  if (accepted.length === 0) {
    return reply.code(204).send();
  }

  const receivedAtIso = new Date(receivedAtMs).toISOString();
  const enriched = accepted.map((e) => ({
    ...e,
    tenant_id: site.tenant_id,
    site_id: site.site_id,
    // Server-observed values override anything the client put in the payload.
    user_agent: userAgent,
    // Device / browser / OS parsed from the received UA header (client value only as iPadOS hint).
    ...parseUserAgent(userAgent, e.device_type),
    country: countryCode,
    client_ip: storedIp,
    _ingest: { received_at: receivedAtIso, clock_skew_ms: skewMs },
  }));

  await enqueueEvents(db, enriched);
  // Per-request success logs only at debug level (MGA_LOG_LEVEL=debug); no COUNT(*) per request.
  queueDepthEstimate += accepted.length;
  request.log.debug(
    { site_id, count: accepted.length, queue_depth_estimate: queueDepthEstimate },
    'collect accepted'
  );
  return reply.code(204).send();
}

app.post('/v1/collect', handleCollect);
// Same handler (not app.inject): an injected request would come from 127.0.0.1, a trusted proxy,
// so a client's forged X-Forwarded-For would be believed and the real peer address lost.
app.post('/v1/collect/beacon', handleCollect);

try {
  // Public entry point: all interfaces by default (LAN testing, or Nginx on another host);
  // set MGA_COLLECTOR_HOST=127.0.0.1 when Nginx runs on the same machine.
  await app.listen({ port: PORT, host: listenHost('MGA_COLLECTOR_HOST', '0.0.0.0') });
  console.log(`Collector listening on http://localhost:${PORT}`);
  console.log(`Demo page: http://localhost:${PORT}/demo.html`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
