/**
 * Sliding-window limiter for outgoing messages.
 *
 * This is a mitigation, not a guarantee: WhatsApp decides what looks like
 * automation, and a low send rate lowers the risk of a ban without removing it.
 */
export interface RateLimitResult {
  ok: boolean;
  /** Milliseconds until a slot frees up (0 when `ok`). */
  retryAfterMs: number;
}

export class SlidingWindowLimiter {
  private readonly hits: number[] = [];

  constructor(
    private readonly max: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records an attempt when allowed. A `max` of 0 or less disables sending. */
  tryAcquire(): RateLimitResult {
    const t = this.now();
    while (this.hits.length > 0 && (this.hits[0] as number) <= t - this.windowMs) this.hits.shift();
    if (this.max <= 0) return { ok: false, retryAfterMs: this.windowMs };
    if (this.hits.length >= this.max) {
      const oldest = this.hits[0] as number;
      return { ok: false, retryAfterMs: Math.max(1, oldest + this.windowMs - t) };
    }
    this.hits.push(t);
    return { ok: true, retryAfterMs: 0 };
  }
}
