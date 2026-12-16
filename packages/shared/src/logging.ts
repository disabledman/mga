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
