/**
 * Fastify logger settings shared by the HTTP services.
 *
 * Per-request access logs ("incoming request" / "request completed") are off by default: at
 * analytics traffic volumes they are 2+ lines per collect call and fill the disk (PM2 log files
 * grow forever without pm2-logrotate). Turn them on for debugging with MGA_LOG_REQUESTS=1.
 * MGA_LOG_LEVEL: fatal | error | warn | info (default) | debug | trace.
 */
export function fastifyLogOptions(): {
  logger: { level: string };
  disableRequestLogging: boolean;
} {
  const level = (process.env.MGA_LOG_LEVEL || 'info').toLowerCase();
  const valid = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
  return {
    logger: { level: valid.includes(level) ? level : 'info' },
    disableRequestLogging: process.env.MGA_LOG_REQUESTS !== '1',
  };
}

/**
 * Base Fastify options for every HTTP service: logging (above) plus inbound timeouts.
 * Fastify defaults both to 0 (none), letting slow or idle clients hold sockets forever.
 * connectionTimeout (socket inactivity) is what reliably cuts a stalled client: in testing,
 * Node's requestTimeout alone did not close a connection whose headers or body never finished.
 * A client trickling a byte now and then still evades it; the reverse proxy in front
 * (Nginx client_body_timeout / client_header_timeout) covers that case.
 */
export function fastifyServerOptions(): ReturnType<typeof fastifyLogOptions> & {
  connectionTimeout: number;
  requestTimeout: number;
} {
  const raw = Number(process.env.MGA_HTTP_REQUEST_TIMEOUT_MS ?? 30_000);
  const t = Number.isFinite(raw) && raw > 0 ? raw : 30_000;
  return { ...fastifyLogOptions(), connectionTimeout: t, requestTimeout: t };
}

/**
 * Interface a service binds to. Internal services (Query API, Mock MSSQL API) default to
 * 127.0.0.1 so they are not reachable from the LAN; set the env var (e.g. 0.0.0.0) to expose one.
 */
export function listenHost(envName: string, fallback: string): string {
  return (process.env[envName] || '').trim() || fallback;
}

/** Log at most once per `intervalMs` per key (e.g. "queue full" during a sustained outage). */
export function createThrottledLogger(intervalMs = 60_000): (key: string, log: () => void) => void {
  const last = new Map<string, number>();
  return (key, log) => {
    const now = Date.now();
    if ((last.get(key) ?? 0) + intervalMs > now) return;
    last.set(key, now);
    log();
  };
}
