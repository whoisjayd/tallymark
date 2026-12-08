import type {
  Comparison,
  Delta,
  Dimension,
  Interval,
  PropertyRow,
  Range,
  Realtime,
  Summary,
  TallymarkEvent,
  TimePoint,
  TopChange,
  TopDimension,
  TopRow,
  Trend,
} from '../types.js'
import { dimensionValue, isHit } from './dimensions.js'
import { pageSeconds, sessionize } from './sessions.js'
import { clamp, DAY, HOUR, MAX_BUCKETS, round } from './util.js'

/** Every row of `top()`, not just the first hundred. */
const allRows = (events: TallymarkEvent[], by: TopDimension, sessionMinutes: number) =>
  top(events, by, Number.MAX_SAFE_INTEGER, sessionMinutes, Number.MAX_SAFE_INTEGER)

export function topChanges(
  current: TallymarkEvent[],
  previous: TallymarkEvent[],
  by: TopDimension,
  limit = 10,
  sessionMinutes = 30,
): TopChange[] {
  const before = new Map(allRows(previous, by, sessionMinutes).map((r) => [r.key, r.count]))
  return top(current, by, limit, sessionMinutes).map((row) => {
    const was = before.get(row.key) ?? 0
    return { ...row, previous: was, change: delta(row.count, was).change }
  })
}

/** A time series for each of the biggest keys of a dimension. */
export function trends(
  events: TallymarkEvent[],
  range: Range,
  by: Dimension,
  limit = 5,
  interval?: Interval,
): Trend[] {
  const keys = top(events, by, clamp(limit, 1, 20)).map((r) => r.key)
  const groups = new Map<string, TallymarkEvent[]>(keys.map((k) => [k, []]))
  for (const e of events) {
    const key = dimensionValue(e, by)
    if (key !== null) groups.get(key)?.push(e)
  }
  return keys.map((key) => ({ key, points: timeseries(groups.get(key)!, range, interval) }))
}

/** Which custom properties exist, so a caller knows what `prop:<name>` can ask. */
export function properties(events: TallymarkEvent[], limit = 10): PropertyRow[] {
  const names = new Map<string, Map<string, number>>()
  for (const e of events) {
    if (e.type !== 'event') continue
    for (const [name, value] of Object.entries(e.props)) {
      const values = names.get(name) ?? new Map<string, number>()
      names.set(name, values)
      values.set(String(value), (values.get(String(value)) ?? 0) + 1)
    }
  }
  return [...names.entries()]
    .map(
      ([name, values]): PropertyRow => ({
        name,
        events: [...values.values()].reduce((a, b) => a + b, 0),
        values: [...values.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, clamp(limit, 1, 100))
          .map(([key, count]) => ({ key, count })),
      }),
    )
    .sort((a, b) => b.events - a.events || a.name.localeCompare(b.name))
    .slice(0, 100)
}

export function summary(events: TallymarkEvent[], range: Range, sessionMinutes = 30): Summary {
  const sessions = sessionize(events, sessionMinutes * 60_000)

  let pageviews = 0
  let customEvents = 0
  let revenue = 0
  for (const e of events) {
    if (e.type === 'pageview') pageviews++
    else if (e.type === 'event') {
      customEvents++
      revenue += e.value ?? 0
    }
  }

  let bounces = 0
  let lengthSum = 0
  let lengthN = 0
  let pageSum = 0
  let pageN = 0
  for (const s of sessions) {
    if (s.hits.length === 1 && s.hits[0]!.type === 'pageview') bounces++
    const length = (s.end - s.hits[0]!.ts) / 1000
    if (length > 0) {
      lengthSum += length
      lengthN++
    }
    s.hits.forEach((h, i) => {
      if (h.type !== 'pageview') return
      const sec = pageSeconds(s, i)
      if (sec !== null) {
        pageSum += sec
        pageN++
      }
    })
  }

  return {
    range,
    pageviews,
    // A beacon is not a visit. Counting it would report a visitor with no pageview and no session.
    visitors: new Set(events.filter(isHit).map((e) => e.visitor)).size,
    sessions: sessions.length,
    events: customEvents,
    revenue: round(revenue, 2),
    bounceRate: sessions.length ? round(bounces / sessions.length, 4) : 0,
    avgSessionSeconds: lengthN ? Math.round(lengthSum / lengthN) : 0,
    avgTimeOnPageSeconds: pageN ? Math.round(pageSum / pageN) : 0,
    viewsPerSession: sessions.length ? round(pageviews / sessions.length, 2) : 0,
  }
}

const STEP: Record<Interval, number> = { hour: HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY }

const COARSER: Record<Interval, Interval> = {
  hour: 'day',
  day: 'week',
  week: 'month',
  month: 'month',
}

/** UTC bucket start. Weeks begin on Monday. */
function bucketStart(t: number, interval: Interval): number {
  if (interval === 'hour') return Math.floor(t / HOUR) * HOUR
  const day = Math.floor(t / DAY)
  if (interval === 'day') return day * DAY
  if (interval === 'week') return (day - ((day + 3) % 7)) * DAY // 1970-01-01 was a Thursday
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

function nextBucket(t: number, interval: Interval): number {
  if (interval === 'month') {
    const d = new Date(t)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  }
  return t + STEP[interval]
}

export const autoInterval = (r: Range): Interval => {
  const span = r.to - r.from
  return span <= 2 * DAY ? 'hour' : span <= 120 * DAY ? 'day' : 'week'
}

export function timeseries(
  events: TallymarkEvent[],
  range: Range,
  interval: Interval = autoInterval(range),
): TimePoint[] {
  // Never allocate an unbounded number of buckets: coarsen, then clamp the start.
  while (interval !== 'month' && (range.to - range.from) / STEP[interval] > MAX_BUCKETS)
    interval = COARSER[interval]
  const from = Math.max(range.from, range.to - MAX_BUCKETS * STEP[interval])

  const buckets = new Map<number, { pv: number; ev: number; v: Set<string> }>()
  for (let t = bucketStart(from, interval); t < range.to; t = nextBucket(t, interval)) {
    buckets.set(t, { pv: 0, ev: 0, v: new Set() })
  }
  for (const e of events) {
    if (!isHit(e)) continue
    const b = buckets.get(bucketStart(e.ts, interval))
    if (!b) continue
    if (e.type === 'pageview') b.pv++
    else b.ev++
    b.v.add(e.visitor)
  }
  return [...buckets.entries()].map(([t, b]) => ({
    t,
    pageviews: b.pv,
    events: b.ev,
    visitors: b.v.size,
  }))
}

export function top(
  events: TallymarkEvent[],
  by: TopDimension,
  limit = 10,
  sessionMinutes = 30,
  ceiling = 100,
): TopRow[] {
  const max = clamp(limit, 1, ceiling)
  if (by === 'entry_page' || by === 'exit_page') return topPages(events, by, max, sessionMinutes)

  // Custom events, and any `prop:<name>` (properties live on events), are counted as events
  // and their values summed. Everything else counts pageviews.
  const isEvent = by === 'event' || by.startsWith('prop:')
  const rows = new Map<
    string,
    {
      count: number
      value: number
      v: Set<string>
      secSum: number
      secN: number
      scrollSum: number
      scrollN: number
    }
  >()
  const row = (key: string) => {
    let r = rows.get(key)
    if (!r) {
      r = { count: 0, value: 0, v: new Set(), secSum: 0, secN: 0, scrollSum: 0, scrollN: 0 }
      rows.set(key, r)
    }
    return r
  }

  for (const e of events) {
    if (e.type !== (isEvent ? 'event' : 'pageview')) continue
    const key = dimensionValue(e, by)
    if (!key) continue
    const r = row(key)
    r.count++
    r.value += e.value ?? 0
    r.v.add(e.visitor)
  }

  // Time on page and scroll depth per path.
  if (by === 'path') {
    for (const s of sessionize(events, sessionMinutes * 60_000)) {
      s.hits.forEach((h, i) => {
        if (h.type !== 'pageview') return
        const r = rows.get(h.path)
        if (!r) return
        const sec = pageSeconds(s, i)
        if (sec !== null) {
          r.secSum += sec
          r.secN++
        }
        const scroll = s.engaged.get(h)?.scroll
        if (scroll !== null && scroll !== undefined) {
          r.scrollSum += scroll
          r.scrollN++
        }
      })
    }
  }

  return [...rows.entries()]
    .map(([key, r]): TopRow => {
      const out: TopRow = { key, visitors: r.v.size, count: r.count }
      if (isEvent) out.value = round(r.value, 2)
      if (by === 'path') {
        if (r.secN) out.seconds = Math.round(r.secSum / r.secN)
        if (r.scrollN) out.scroll = Math.round(r.scrollSum / r.scrollN)
      }
      return out
    })
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, max)
}

/** Entry / exit pages: the first / last pageview of each session. */
function topPages(
  events: TallymarkEvent[],
  by: 'entry_page' | 'exit_page',
  limit: number,
  sessionMinutes: number,
): TopRow[] {
  const rows = new Map<string, { count: number; v: Set<string> }>()
  for (const s of sessionize(events, sessionMinutes * 60_000)) {
    const views = s.hits.filter((e) => e.type === 'pageview')
    const page = by === 'entry_page' ? views[0] : views[views.length - 1]
    if (!page) continue
    let r = rows.get(page.path)
    if (!r) {
      r = { count: 0, v: new Set() }
      rows.set(page.path, r)
    }
    r.count++
    r.v.add(page.visitor)
  }
  return [...rows.entries()]
    .map(([key, r]): TopRow => ({ key, visitors: r.v.size, count: r.count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, limit)
}

const delta = (current: number, previous: number): Delta => ({
  current,
  previous,
  change: previous === 0 ? null : round((current - previous) / previous, 4),
})

export function compare(current: Summary, previous: Summary): Comparison {
  return {
    current,
    previous,
    delta: {
      pageviews: delta(current.pageviews, previous.pageviews),
      visitors: delta(current.visitors, previous.visitors),
      sessions: delta(current.sessions, previous.sessions),
      events: delta(current.events, previous.events),
      revenue: delta(current.revenue, previous.revenue),
      bounceRate: delta(current.bounceRate, previous.bounceRate),
      avgSessionSeconds: delta(current.avgSessionSeconds, previous.avgSessionSeconds),
    },
  }
}

export function realtime(events: TallymarkEvent[], now: number, windowMinutes = 5): Realtime {
  const live = events.filter((e) => e.ts >= now - windowMinutes * 60_000 && isHit(e))
  return {
    windowMinutes,
    visitors: new Set(live.map((e) => e.visitor)).size,
    pageviews: live.filter((e) => e.type === 'pageview').length,
    topPaths: top(live, 'path', 5),
  }
}
