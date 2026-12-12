/**
 * Spaces requests evenly so that no more than `requestsPerSecond` start in any
 * second on average: each `take()` resolves `1000 / requestsPerSecond` ms after the
 * previous one. Share one pacer between connections that count against the same
 * limit, e.g. every server of one paid liteserver account.
 *
 * Over any window of `w` seconds at most `w * requestsPerSecond + 1` requests
 * start, and network jitter can bunch them on arrival, so set it a little below
 * a provider's limit.
 */
export class RequestPacer {
  /** Gap between two requests. */
  readonly intervalMs: number;
  /** Earliest time the next request may start. */
  private nextAt = 0;

  constructor(requestsPerSecond: number) {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
      throw new RangeError(`requestsPerSecond must be a positive number, got ${requestsPerSecond}`);
    }
    this.intervalMs = 1000 / requestsPerSecond;
  }

  /** Resolves when the caller may send its request; each call takes the next slot. */
  take(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + this.intervalMs;
    const wait = at - now;
    return wait <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, wait));
  }
}
