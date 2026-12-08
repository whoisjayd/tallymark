import { matchesPattern, pathPattern } from '../ingest/url.js'
import type { Dimension, Filters, TallymarkEvent } from '../types.js'
import { dimensionValue, isHit } from './dimensions.js'

/** The filters that say something, each as a list of values. */
export function activeFilters(filters: Filters): [Dimension, string[]][] {
  return (Object.entries(filters) as [Dimension, string | string[] | undefined][])
    .map(([d, v]): [Dimension, string[]] => [d, [v ?? []].flat().filter((x) => x !== '')])
    .filter(([, values]) => values.length > 0)
}

export function applyFilters(events: TallymarkEvent[], filters: Filters): TallymarkEvent[] {
  const wanted = activeFilters(filters).map(([d, values]) => {
    const clean = (v: string) => (d === 'path' ? pathPattern(v) : v)
    return {
      d,
      any: values.filter((v) => !v.startsWith('!')).map(clean),
      none: values.filter((v) => v.startsWith('!')).map((v) => clean(v.slice(1))),
    }
  })
  if (wanted.length === 0) return events

  const matches = (e: TallymarkEvent) =>
    wanted.every(({ d, any, none }) => {
      const value = dimensionValue(e, d)
      const hit = (p: string) => value !== null && matchesPattern(value, p)
      // Excluding also keeps events with no value at all.
      return (any.length === 0 || any.some(hit)) && !none.some(hit)
    })

  // A beacon belongs to a page already seen, and is kept or dropped with that page: it
  // arrives later, possibly in another hour or after the window was resized.
  const pages = new Map<string, TallymarkEvent>()
  return events.filter((e) => {
    const key = `${e.visitor} ${e.path}`
    if (e.type === 'pageview') pages.set(key, e)
    return matches((isHit(e) ? undefined : pages.get(key)) ?? e)
  })
}

/** Dimensions a later hit takes from the start of its visit. */
export const SOURCE_DIMENSIONS: readonly string[] = [
  'referrer',
  'source',
  'channel',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
]

/** True for `!x` and `x*`, which narrow a list without collapsing it to one row. */
export const isPatternFilter = (filter: string) => filter.startsWith('!') || filter.endsWith('*')
