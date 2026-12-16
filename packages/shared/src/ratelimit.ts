/**
 * Fixed-window rate limiter with bounded memory.
 *
 * Every window start (re)inserts its key at the end of the Map and all windows have the same
 * length, so Map iteration order is ascending by resetAt: sweeping expired entries stops at the
 * first live one, and eviction under pressure drops the oldest window first.
 */
export class FixedWindowRateLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();
  private evicted = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 100_000
  ) {}

  /** Count one hit for `key`; false when it is over the limit for the current window. */
  hit(key: string, now = Date.now()): boolean {
    let entry = this.entries.get(key);
    if (!entry || now >= entry.resetAt) {
      if (entry) this.entries.delete(key);
      entry = { count: 0, resetAt: now + this.windowMs };
      this.entries.set(key, entry);
      while (this.entries.size > this.maxKeys) {
        const oldest = this.entries.keys().next().value as string;
        this.entries.delete(oldest);
        this.evicted += 1;
      }
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }

  /** Drop expired windows; returns how many were removed. */
  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.resetAt > now) break;
      this.entries.delete(key);
      removed += 1;
    }
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Entries dropped because maxKeys was exceeded (a sign of a key-spraying flood). */
  get evictedCount(): number {
    return this.evicted;
  }

  /** Sweep periodically; the timer does not keep the process alive. */
  startSweeper(intervalMs = this.windowMs): ReturnType<typeof setInterval> {
    const timer = setInterval(() => this.sweep(), intervalMs);
    timer.unref();
    return timer;
  }
}
