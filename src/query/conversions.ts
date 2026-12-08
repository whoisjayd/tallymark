import { matchesPattern, pathPattern } from '../ingest/url.js'
import type { FunnelRow, FunnelStep, GoalRow, TallymarkEvent } from '../types.js'
import { isHit } from './dimensions.js'
import { round } from './util.js'

const stepLabel = (s: FunnelStep) => ('path' in s ? s.path : `event:${s.event}`)

function stepMatches(e: TallymarkEvent, s: FunnelStep): boolean {
  if ('event' in s) return e.type === 'event' && e.name === s.event
  if (e.type !== 'pageview') return false
  // A trailing `*` is a prefix match: `/docs/*`.
  return matchesPattern(e.path, pathPattern(s.path))
}

/**
 * Ordered funnel. A visitor counts for step N only if they hit steps 1..N in
 * order. Visitor ids rotate daily by design, so a funnel measures within-day journeys.
 */
export function funnel(events: TallymarkEvent[], steps: FunnelStep[]): FunnelRow[] {
  if (steps.length === 0) return []
  const byVisitor = new Map<string, TallymarkEvent[]>()
  for (const e of events) {
    const l = byVisitor.get(e.visitor)
    if (l) l.push(e)
    else byVisitor.set(e.visitor, [e])
  }
  const reached = new Array<number>(steps.length).fill(0)
  for (const list of byVisitor.values()) {
    list.sort((a, b) => a.ts - b.ts)
    let i = 0
    for (const e of list) {
      if (i < steps.length && stepMatches(e, steps[i]!)) i++
    }
    for (let k = 0; k < i; k++) reached[k]!++
  }
  return steps.map((s, k) => ({
    step: k + 1,
    label: stepLabel(s),
    visitors: reached[k]!,
    rate: reached[0] ? round(reached[k]! / reached[0]!, 4) : 0,
    dropoff: k === 0 || !reached[k - 1] ? 0 : round(1 - reached[k]! / reached[k - 1]!, 4),
  }))
}

/** Unordered conversions: how many visitors reached each goal, out of everyone. */
export function goals(events: TallymarkEvent[], list: FunnelStep[]): GoalRow[] {
  const total = new Set(events.filter(isHit).map((e) => e.visitor)).size
  return list.map((goal) => {
    const visitors = new Set<string>()
    let conversions = 0
    let revenue = 0
    for (const e of events) {
      if (!stepMatches(e, goal)) continue
      visitors.add(e.visitor)
      conversions++
      if (e.type === 'event') revenue += e.value ?? 0
    }
    return {
      label: stepLabel(goal),
      visitors: visitors.size,
      conversions,
      rate: total ? round(visitors.size / total, 4) : 0,
      revenue: round(revenue, 2),
    }
  })
}
