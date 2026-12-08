/**
 * Sliding-window limiter held in memory. Best-effort by design: on serverless
 * each isolate has its own window, which is still enough to blunt a naive flood.
 * Put Cloudflare / Vercel rate limiting in front for hard guarantees.
 */
export class RateLimiter {
  private buckets = new Map<string, number[]>()

  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  /** Returns `true` if the hit is over the limit. */
  hit(key: string, now: number): boolean {
    const hits = (this.buckets.get(key) ?? []).filter((t) => now - t < this.windowMs)
    if (hits.length >= this.max) {
      this.buckets.set(key, hits)
      return true
    }
    hits.push(now)
    this.buckets.set(key, hits)
    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets) {
        if (!v.some((t) => now - t < this.windowMs)) this.buckets.delete(k)
      }
      // Distinct keys, including spoofed forwarded IPs, must not grow without bound.
      while (this.buckets.size > 5000) {
        const oldest = this.buckets.keys().next().value
        if (oldest === undefined) break
        this.buckets.delete(oldest)
      }
    }
    return false
  }
}
