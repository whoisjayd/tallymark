/**
 * Pure aggregation. Takes events, returns typed answers. No I/O, no database,
 * so it runs anywhere and is trivial to test.
 */

export const HOUR = 3_600_000

export const DAY = 86_400_000

export const MAX_BUCKETS = 2000

export const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places

export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))
