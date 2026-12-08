import type { Journey, SessionStep, SessionTrace, TallymarkEvent } from '../types.js'
import { channelOf, dimensionValue } from './dimensions.js'
import { clamp, round } from './util.js'

interface Session {
  /** Pageviews and custom events, in order. Engagement beacons are folded into `engaged`. */
  hits: TallymarkEvent[]
  engaged: Map<TallymarkEvent, { ms: number; scroll: number | null }>
  /** Last known activity, including time spent reading the last page. */
  end: number
}

/** Latest pageview of the same path. A later beacon replaces an earlier one. */
function attachEngagement(cur: Session, e: TallymarkEvent): boolean {
  for (let i = cur.hits.length - 1; i >= 0; i--) {
    const h = cur.hits[i]!
    if (h.type === 'pageview' && h.path === e.path) {
      const prev = cur.engaged.get(h)
      cur.engaged.set(h, {
        ms: Math.max(prev?.ms ?? 0, e.duration ?? 0),
        scroll: e.scroll ?? prev?.scroll ?? null,
      })
      return true
    }
  }
  return false
}

/** Group a visitor's hits into sessions split by an inactivity gap. */
export function sessionize(events: TallymarkEvent[], gapMs: number): Session[] {
  const byVisitor = new Map<string, TallymarkEvent[]>()
  for (const e of events) {
    const list = byVisitor.get(e.visitor)
    if (list) list.push(e)
    else byVisitor.set(e.visitor, [e])
  }
  const sessions: Session[] = []
  for (const list of byVisitor.values()) {
    list.sort((a, b) => a.ts - b.ts)
    let cur: Session | null = null
    for (const e of list) {
      if (e.type === 'vital') continue
      if (e.type === 'engagement') {
        // The beacon is the delayed end of a page, sent when the reader leaves.
        // It must not open a session of its own: a 45 minute article would
        // otherwise look like 30 minutes of silence and lose its reading time.
        if (cur && attachEngagement(cur, e)) cur.end = Math.max(cur.end, e.ts)
        continue
      }
      if (!cur || e.ts - cur.end > gapMs) {
        if (cur) sessions.push(cur)
        cur = { hits: [], engaged: new Map(), end: e.ts }
      }
      cur.end = Math.max(cur.end, e.ts)
      cur.hits.push(e)
    }
    if (cur) sessions.push(cur)
  }
  // An engagement beacon whose pageview is outside the range leaves an empty session.
  return sessions.filter((s) => s.hits.length > 0)
}

/** Seconds on a pageview: engaged time when the tracker reported it, else the time to the next hit. */
export function pageSeconds(s: Session, i: number): number | null {
  const h = s.hits[i]!
  const eng = s.engaged.get(h)
  if (eng) return eng.ms / 1000
  const next = s.hits[i + 1]
  return next ? (next.ts - h.ts) / 1000 : null
}

/** Recent sessions, newest first, each with the ordered steps the visitor took. */
export function sessionTraces(
  events: TallymarkEvent[],
  sessionMinutes = 30,
  limit = 50,
): SessionTrace[] {
  const recent = sessionize(events, sessionMinutes * 60_000)
    .sort((a, b) => b.hits[0]!.ts - a.hits[0]!.ts)
    .slice(0, clamp(limit, 1, 500))

  return recent.map((s) => {
    const first = s.hits[0]!
    const views = s.hits.filter((h) => h.type === 'pageview')
    const steps: SessionStep[] = s.hits.map((h, i) => {
      if (h.type === 'event') {
        return {
          t: h.ts,
          type: 'event',
          path: h.path,
          name: h.name,
          ...(h.value !== null && { value: h.value }),
        }
      }
      const seconds = pageSeconds(s, i)
      const scroll = s.engaged.get(h)?.scroll
      return {
        t: h.ts,
        type: 'pageview',
        path: h.path,
        ...(seconds !== null && { seconds: round(seconds, 1) }),
        ...(scroll !== null && scroll !== undefined && { scroll }),
      }
    })
    return {
      id: `${first.visitor.slice(0, 8)}-${first.ts.toString(36)}`,
      start: first.ts,
      end: s.end,
      seconds: Math.round((s.end - first.ts) / 1000),
      pages: views.length,
      entry: views[0]?.path ?? null,
      exit: views[views.length - 1]?.path ?? null,
      source: dimensionValue(first, 'source') ?? 'Direct',
      channel: channelOf(first),
      country: first.country,
      device: first.device,
      browser: first.browser,
      os: first.os,
      language: first.language,
      screen: first.screen,
      revenue: round(
        s.hits.reduce((n, h) => n + (h.type === 'event' ? (h.value ?? 0) : 0), 0),
        2,
      ),
      steps,
    }
  })
}

/** The most common routes through the site: each session's first `depth` pages, in order. */
export function journeys(
  events: TallymarkEvent[],
  sessionMinutes = 30,
  depth = 3,
  limit = 10,
): Journey[] {
  const counts = new Map<string, { steps: string[]; n: number }>()
  let total = 0
  for (const s of sessionize(events, sessionMinutes * 60_000)) {
    const path: string[] = []
    for (const h of s.hits) {
      if (h.type === 'pageview' && path[path.length - 1] !== h.path) path.push(h.path) // a reload is not a step
    }
    if (path.length === 0) continue
    total++
    const steps = path.slice(0, clamp(depth, 1, 10))
    const key = steps.join('\n')
    const c = counts.get(key)
    if (c) c.n++
    else counts.set(key, { steps, n: 1 })
  }
  return [...counts.values()]
    .sort((a, b) => b.n - a.n || a.steps.join().localeCompare(b.steps.join()))
    .slice(0, clamp(limit, 1, 100))
    .map((c) => ({ steps: c.steps, sessions: c.n, share: round(c.n / total, 4) }))
}
