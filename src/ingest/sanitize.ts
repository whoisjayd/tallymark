import type { Props, ScreenClass } from '../types.js'

/** PostgreSQL rejects NUL in text, and one such value must not fail a write. */
export const stripNul = (v: string) => v.replaceAll('\u0000', '')

const MAX_PROPS = 20

const MAX_PROP_KEY = 40

const MAX_PROP_VALUE = 200

/** Keep props flat, small, and primitive. Anything else is dropped, not thrown. */
export function sanitizeProps(input: unknown): Props {
  const out: Props = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  let n = 0
  for (const [k, v] of Object.entries(input)) {
    if (n >= MAX_PROPS) break
    if (k.length === 0 || k.length > MAX_PROP_KEY) continue
    const key = stripNul(k)
    if (typeof v === 'string') out[key] = stripNul(v).slice(0, MAX_PROP_VALUE)
    else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v
    else if (typeof v === 'boolean') out[key] = v
    else continue
    n++
  }
  return out
}

/** `en-US,en;q=0.9` -> `en-US`. Only the primary tag; never the whole header. */
export function primaryLanguage(header: string | null | undefined): string | null {
  const tag = header?.split(',')[0]?.split(';')[0]?.trim()
  return tag && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(tag) ? tag : null
}

/** Metric and the largest believable value: milliseconds, except the unitless CLS. */
const VITAL_MAX = { lcp: 600_000, cls: 100, inp: 600_000, fcp: 600_000, ttfb: 600_000 }

/** Keep only known metrics with plausible numbers. Anything else is dropped. */
export function sanitizeVitals(input: unknown): Props {
  const out: Props = {}
  if (!input || typeof input !== 'object') return out
  for (const [name, max] of Object.entries(VITAL_MAX)) {
    const v = (input as Record<string, unknown>)[name]
    if (typeof v === 'number' && v >= 0 && v <= max) out[name] = Math.round(v * 10_000) / 10_000
  }
  return out
}

/** Plausible-style viewport classes. Bucketed server-side so raw widths are never stored. */
export function screenClass(width: unknown): ScreenClass | null {
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return null
  return width < 768 ? 'mobile' : width < 1024 ? 'tablet' : width < 1440 ? 'laptop' : 'desktop'
}

/** The widest timestamp a `Date` can hold. Anything beyond it cannot be formatted or stored. */
export const isTimestamp = (ts: number) => Number.isFinite(ts) && Math.abs(ts) <= 8.64e15
