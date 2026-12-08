import type { TallymarkEvent } from '../types.js'
import { isHit } from './dimensions.js'

/**
 * Only a session's entry pageview carries a referrer or campaign. Let every later hit
 * (pages, custom events, engagement beacons) inherit it, so a visitor who arrived from
 * Google counts as Google for the whole visit, and "revenue by source" works.
 * A hit that brings its own source (a new campaign landing) replaces the inherited one,
 * and a new session starts after `gapMs` of inactivity.
 */
export function inheritAttribution(
  events: TallymarkEvent[],
  gapMs = 30 * 60_000,
): TallymarkEvent[] {
  const byVisitor = new Map<string, TallymarkEvent[]>()
  for (const e of events) {
    const list = byVisitor.get(e.visitor)
    if (list) list.push(e)
    else byVisitor.set(e.visitor, [e])
  }
  const resolved = new Map<TallymarkEvent, TallymarkEvent>()
  for (const list of byVisitor.values()) {
    list.sort((a, b) => a.ts - b.ts)
    let source: Pick<TallymarkEvent, 'referrer' | 'referrerHost' | 'utm'> | null = null
    let last = -Infinity
    for (const e of list) {
      // A beacon describes a page already seen: it takes the visit's source and never sets
      // one. Engagement arrives when the reader leaves, however long that took.
      if (!isHit(e)) {
        if (source) resolved.set(e, { ...e, ...source })
        if (e.type === 'engagement') last = e.ts
        continue
      }
      if (e.ts - last > gapMs) source = null
      last = e.ts
      const own =
        e.referrerHost ||
        e.utm.source ||
        e.utm.medium ||
        e.utm.campaign ||
        e.utm.term ||
        e.utm.content
      if (own) source = { referrer: e.referrer, referrerHost: e.referrerHost, utm: e.utm }
      else if (source) resolved.set(e, { ...e, ...source })
    }
  }
  return events.map((e) => resolved.get(e) ?? e)
}
