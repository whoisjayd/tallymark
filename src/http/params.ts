import { isTimestamp } from '../ingest/sanitize.js'
import { isDimension } from '../query/dimensions.js'
import { isPatternFilter } from '../query/filters.js'
import type { Dimension, Filters, FunnelStep, Interval, RangeInput } from '../types.js'

const RANGES = new Set(['1h', '24h', '7d', '30d', '90d', '365d'])

/** `from`/`to`, or a preset `range`. Null when either is unreadable. */
export function parseRange(p: URLSearchParams, now: number): RangeInput | null {
  const from = p.get('from')
  const to = p.get('to')
  if (from || to) {
    const f = toMs(from)
    const t = to ? toMs(to) : now + 1
    // A bound that is given but unparseable is an error, not a default.
    return f === null || t === null || f >= t ? null : { from: f, to: t }
  }
  const r = p.get('range') ?? '7d'
  return RANGES.has(r) ? (r as RangeInput) : null
}

/**
 * Any dimension, including `prop:<name>`, can be used as a filter.
 * A repeated parameter (`country=US&country=DE`) matches any of its values.
 */
export function parseFilters(p: URLSearchParams): Filters {
  const filters: Filters = {}
  for (const k of new Set(p.keys())) {
    const values = p.getAll(k).filter(Boolean)
    if (values.length && isDimension(k)) filters[k] = values.length > 1 ? values : values[0]!
  }
  return filters
}

/**
 * An exact filter on the grouped dimension would leave one row, so it is ignored.
 * A pattern such as `path=/docs/*`, an exclusion or a list still narrows the result.
 */
export function ignoreOwnFilter(filters: Filters, by: Dimension): void {
  const own = filters[by]
  if (typeof own === 'string' && !isPatternFilter(own)) delete filters[by]
}

/** A numeric parameter, or `fallback` when it is absent or not a number. */
export function parseNumber(p: URLSearchParams, name: string, fallback: number): number {
  const n = Number(p.get(name) ?? fallback)
  return Number.isFinite(n) ? n : fallback
}

export function parseInterval(v: string | null): Interval | undefined {
  return v === 'hour' || v === 'day' || v === 'week' || v === 'month' ? v : undefined
}

function toMs(v: string | null): number | null {
  if (!v) return null
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v)
  return isTimestamp(n) ? n : null
}

/** `steps=/pricing,/docs/*,event:Signup` -> steps. `min` to 10 of them. */
export function parseSteps(v: string | null, min = 2): FunnelStep[] | null {
  if (!v) return null
  const steps = v.split(',').map((s): FunnelStep | null => {
    const t = s.trim()
    if (t.startsWith('event:') && t.length > 6) return { event: t.slice(6) }
    if (t.startsWith('/')) return { path: t }
    return null
  })
  if (steps.length < min || steps.length > 10 || steps.some((s) => s === null)) return null
  return steps as FunnelStep[]
}
