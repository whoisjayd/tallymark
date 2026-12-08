import { createHandler } from './http/index.js'
import { randomId, randomSecret, visitorId } from './ingest/identity.js'
import { ipMatcher } from './ingest/ip.js'
import { describeRequest, isHeadless, isPrefetch } from './ingest/request.js'
import {
  isTimestamp,
  sanitizeProps,
  sanitizeVitals,
  screenClass,
  stripNul,
} from './ingest/sanitize.js'
import {
  isSpamReferrer,
  matchesPattern,
  parseReferrer,
  parseUrl,
  pathPattern,
} from './ingest/url.js'
import { NO_USER_AGENT, parseUserAgent } from './ingest/user-agent.js'
import * as q from './query/index.js'
import { memoryStore } from './stores/memory.js'
import type {
  Comparison,
  ConnInfo,
  Dimension,
  EventPatch,
  EventStore,
  Filters,
  FunnelRow,
  FunnelStep,
  GoalRow,
  Interval,
  Journey,
  Overview,
  PropertyRow,
  Props,
  Range,
  RangeInput,
  Realtime,
  SessionTrace,
  Summary,
  TallymarkEvent,
  TallymarkOptions,
  TimePoint,
  TopChange,
  TopDimension,
  TopRow,
  TrackInput,
  TrackResult,
  Trend,
  Vitals,
  VitalsRow,
} from './types.js'

const DAY_MS = 86_400_000

const RANGE_MS: Record<string, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
  '365d': 365 * 86_400_000,
}

export interface Tallymark {
  /** Record one hit. Returns a typed result; never throws. */
  track(input: TrackInput, info?: ConnInfo): Promise<TrackResult>
  /**
   * Record a hit from a `Request` you are already handling (a route, a server action, a webhook).
   * The visitor's IP, browser, language, location and referrer are read from the request for you.
   * Omit `name` for a pageview; pass `name` (and `props`, `value`) for a custom event.
   */
  trackRequest(
    request: Request,
    event?: { name?: string; url?: string; props?: Props; value?: number },
    info?: ConnInfo,
  ): Promise<TrackResult>
  summary(range?: RangeInput, filters?: Filters): Promise<Summary>
  /** Totals, the time series and the usual top lists from a single read of the store. */
  overview(
    range?: RangeInput,
    filters?: Filters,
    options?: { limit?: number; interval?: Interval },
  ): Promise<Overview>
  /** Current period vs. the equally long period right before it. */
  compare(range?: RangeInput, filters?: Filters): Promise<Comparison>
  timeseries(range?: RangeInput, filters?: Filters, interval?: Interval): Promise<TimePoint[]>
  top(by: TopDimension, range?: RangeInput, filters?: Filters, limit?: number): Promise<TopRow[]>
  /** Ordered conversion funnel over pages and/or custom events. */
  funnel(steps: FunnelStep[], range?: RangeInput, filters?: Filters): Promise<FunnelRow[]>
  /** `top()` with each row's count in the equally long period before. */
  compareTop(
    by: TopDimension,
    range?: RangeInput,
    filters?: Filters,
    limit?: number,
  ): Promise<TopChange[]>
  /** A time series for each of the biggest keys of a dimension. */
  trends(
    by: Dimension,
    range?: RangeInput,
    filters?: Filters,
    options?: { limit?: number; interval?: Interval },
  ): Promise<Trend[]>
  /** Web Vitals per page, device, country or any other dimension. */
  vitalsBy(
    by: Dimension,
    range?: RangeInput,
    filters?: Filters,
    limit?: number,
  ): Promise<VitalsRow[]>
  /** Custom property names and their most common values. */
  properties(range?: RangeInput, filters?: Filters, limit?: number): Promise<PropertyRow[]>
  /** Conversion count and rate for each goal (a page or a custom event). */
  goals(goals: FunnelStep[], range?: RangeInput, filters?: Filters): Promise<GoalRow[]>
  /** 75th percentile Core Web Vitals, reported by the tracker with `data-vitals="true"`. */
  vitals(range?: RangeInput, filters?: Filters): Promise<Vitals>
  /** Recent sessions, each with the ordered pages and events the visitor went through. */
  sessions(range?: RangeInput, filters?: Filters, limit?: number): Promise<SessionTrace[]>
  /** The most common routes through the site (first `depth` pages of each session). */
  journeys(
    range?: RangeInput,
    filters?: Filters,
    options?: { depth?: number; limit?: number },
  ): Promise<Journey[]>
  realtime(windowMinutes?: number, filters?: Filters): Promise<Realtime>
  /** Events as stored, newest last. */
  events(range?: RangeInput, filters?: Filters, limit?: number): Promise<TallymarkEvent[]>
  /** Backup: newline-delimited JSON, one event per line. */
  export(range?: RangeInput, filters?: Filters): Promise<string>
  /** Restore from `export()` output. Invalid lines are skipped; duplicates are ignored by id. */
  import(ndjson: string): Promise<{ imported: number; skipped: number }>
  /** Delete events past `retentionDays`. Wire to a cron. Returns rows removed. */
  prune(): Promise<number>
  /** Fetch-standard handler: `(Request) => Response`. Mount it anywhere. */
  handle(request: Request, info?: ConnInfo): Promise<Response>
  readonly store: EventStore
  readonly options: Readonly<TallymarkOptions>
}

/** Structural check for imported data: never trust a backup file blindly. */
export function isTallymarkEvent(v: unknown): v is TallymarkEvent {
  if (!v || typeof v !== 'object') return false
  const e = v as Record<string, unknown>
  const str = (x: unknown): x is string => typeof x === 'string'
  const nstr = (x: unknown) => x === null || typeof x === 'string'
  const u = e.utm as Record<string, unknown> | undefined
  return (
    str(e.id) &&
    e.id.length > 0 &&
    e.id.length <= 64 &&
    ['pageview', 'event', 'engagement', 'vital'].includes(e.type as string) &&
    str(e.name) &&
    typeof e.ts === 'number' &&
    isTimestamp(e.ts) &&
    str(e.visitor) &&
    str(e.hostname) &&
    str(e.path) &&
    nstr(e.referrer) &&
    nstr(e.referrerHost) &&
    !!u &&
    typeof u === 'object' &&
    ['source', 'medium', 'campaign', 'term', 'content'].every((k) => nstr(u[k])) &&
    nstr(e.browser) &&
    nstr(e.os) &&
    nstr(e.country) &&
    nstr(e.region) &&
    nstr(e.city) &&
    nstr(e.language) &&
    nstr(e.browserVersion) &&
    nstr(e.osVersion) &&
    nstr(e.timezone) &&
    (e.screen === null || ['mobile', 'tablet', 'laptop', 'desktop'].includes(e.screen as string)) &&
    (e.duration === null || (typeof e.duration === 'number' && Number.isFinite(e.duration))) &&
    (e.scroll === null || (typeof e.scroll === 'number' && Number.isFinite(e.scroll))) &&
    ['desktop', 'mobile', 'tablet', 'unknown'].includes(e.device as string) &&
    !!e.props &&
    typeof e.props === 'object' &&
    !Array.isArray(e.props) &&
    Object.values(e.props).every((v) => ['string', 'number', 'boolean'].includes(typeof v)) &&
    (e.value === null || (typeof e.value === 'number' && Number.isFinite(e.value)))
  )
}

export function createTallymark(options: TallymarkOptions = {}): Tallymark {
  const now = options.now ?? Date.now
  const store = options.store ?? memoryStore()
  const secret = options.secret ?? randomSecret()
  const sessionMinutes = options.sessionMinutes ?? 30
  const respectDnt = options.respectDnt ?? true
  const allowedHosts = options.allowedHosts?.map((h) => h.toLowerCase().replace(/^www\./, ''))
  // `Headers.get` throws on an invalid name, which would turn every hit into a 500.
  if (options.ipHeader !== undefined && !/^[A-Za-z0-9-]+$/.test(options.ipHeader)) {
    throw new Error(`invalid ipHeader: ${options.ipHeader}`)
  }
  const excludedIp = ipMatcher(options.excludeIps ?? [])
  const excludeCountries = new Set((options.excludeCountries ?? []).map((c) => c.toUpperCase()))
  // Stores bind this as an integer, so `Infinity` and `NaN` must not reach them.
  const wanted = options.maxReportEvents ?? 500_000
  const maxRows = Number.isNaN(wanted)
    ? 500_000
    : Math.max(1, Math.min(Number.MAX_SAFE_INTEGER - 1, Math.floor(wanted)))
  const excludePaths = (options.excludePaths ?? []).map(pathPattern)
  const blockedAgents = (options.blockedUserAgents ?? [])
    .map((s) => s.toLowerCase())
    .filter(Boolean)
  const report = (error: unknown, where: 'track' | 'handle' | 'prune') => {
    try {
      options.onError?.(error, { where })
    } catch {
      /* a broken logger must never break analytics */
    }
  }

  const resolve = (r: RangeInput = '7d'): Range => {
    if (typeof r !== 'string') return r
    const to = now() + 1
    return { from: to - (RANGE_MS[r] ?? RANGE_MS['7d']!), to }
  }

  // `stored` returns events exactly as saved: a backup must not carry inherited attribution.
  const load = async (
    r: RangeInput | undefined,
    filters: Filters = {},
    limit?: number,
    stored = false,
    sources = false,
  ) => {
    const range = resolve(r)
    const cap =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.floor(limit)
        : undefined
    // A filter has to see the whole range. Limiting first keeps the newest rows,
    // then drops the ones that do not match, and the caller gets nothing.
    const active = q.activeFilters(filters)
    const filtering = active.length > 0
    // A visit can start before the range, and its later hits take its source from that
    // start. Visitor ids change at midnight UTC, so that day is as far back as one reaches.
    const needsSource = sources || active.some(([d]) => q.SOURCE_DIMENSIONS.includes(d))
    const from = needsSource ? Math.floor(range.from / DAY_MS) * DAY_MS : range.from
    // One row over the ceiling tells us the report is missing the oldest events.
    const unbounded = filtering || cap === undefined
    // Stores compare integers; a fractional or enormous bound would be rejected by SQL.
    const bound = (n: number) =>
      Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n)))
    let raw = await store.list({
      from: bound(from),
      to: bound(Math.ceil(range.to)),
      limit: unbounded ? maxRows + 1 : cap,
    })
    let truncated = false
    if (unbounded && raw.length > maxRows) {
      // Losing only rows from before the range does not change what was asked for, so look
      // at the newest row being dropped.
      truncated = raw[raw.length - maxRows - 1]!.ts >= range.from
      raw = raw.slice(-maxRows)
      if (truncated) {
        try {
          options.onTruncated?.({ from: range.from, to: range.to, limit: maxRows })
        } catch (error) {
          report(error, 'handle')
        }
      }
    }
    const attributed = q.inheritAttribution(raw, sessionMinutes * 60_000)
    let events = q.applyFilters(attributed, filters)
    if (from < range.from) events = events.filter((e) => e.ts >= range.from)
    if (stored) {
      const keep = new Set(events)
      events = raw.filter((_, i) => keep.has(attributed[i]!))
    }
    return { range, events: cap !== undefined ? events.slice(-cap) : events, truncated }
  }

  const summarise = (l: Awaited<ReturnType<typeof load>>): Summary => ({
    ...q.summary(l.events, l.range, sessionMinutes),
    ...(l.truncated && { truncated: true }),
  })

  const engine: Tallymark = {
    store,
    options,

    async track(input, info) {
      const parsed = parseUrl(input.url)
      if (!parsed) return { ok: false, reason: 'invalid' }
      const hostname = parsed.hostname
      if (allowedHosts && !allowedHosts.includes(hostname)) return { ok: false, reason: 'host' }

      if (
        (input.ip && excludedIp(input.ip)) ||
        (input.country && excludeCountries.has(input.country.toUpperCase())) ||
        excludePaths.some((p) => matchesPattern(parsed.path, p))
      ) {
        return { ok: false, reason: 'excluded' }
      }

      // No user agent at all means a server-side call (a webhook, a job), not a bot.
      // Requests from a browser without one are rejected before they reach track().
      const ua = input.userAgent == null ? NO_USER_AGENT : parseUserAgent(input.userAgent)
      const agent = input.userAgent?.toLowerCase()
      if (ua.bot || (agent && blockedAgents.some((s) => agent.includes(s))))
        return { ok: false, reason: 'bot' }

      if (input.name != null && typeof input.name !== 'string')
        return { ok: false, reason: 'invalid' }
      const name = stripNul(input.name ?? 'pageview')
        .trim()
        .slice(0, 80)
      if (name === '') return { ok: false, reason: 'invalid' }
      const type =
        name === 'pageview'
          ? 'pageview'
          : name === 'engagement'
            ? 'engagement'
            : name === 'web-vitals'
              ? 'vital'
              : 'event'
      const vitals = type === 'vital' ? sanitizeVitals(input.props) : null
      if (vitals && Object.keys(vitals).length === 0) return { ok: false, reason: 'invalid' }
      // An engagement beacon reports time on a page; without a duration it means nothing.
      if (
        type === 'engagement' &&
        !(typeof input.duration === 'number' && Number.isFinite(input.duration))
      ) {
        return { ok: false, reason: 'invalid' }
      }

      const ref = parseReferrer(input.referrer, hostname)
      if (isSpamReferrer(ref.host, options.blockedReferrers)) return { ok: false, reason: 'spam' }

      const ts = Math.floor(input.ts ?? now())
      if (!isTimestamp(ts)) return { ok: false, reason: 'invalid' }
      const value =
        typeof input.value === 'number' && Number.isFinite(input.value) ? input.value : null

      const event: TallymarkEvent = {
        id: randomId(),
        type,
        name,
        ts,
        visitor: await visitorId(secret, ts, hostname, input.ip ?? null, input.userAgent ?? null),
        hostname,
        path: parsed.path,
        referrer: ref.referrer,
        referrerHost: ref.host,
        utm: parsed.utm,
        browser: ua.browser,
        browserVersion: ua.browserVersion,
        os: ua.os,
        osVersion: ua.osVersion,
        device: ua.device,
        country: input.country ?? null,
        region: input.region ?? null,
        city: input.city ?? null,
        timezone: input.timezone ?? null,
        language: input.language ?? null,
        screen: screenClass(input.screenWidth),
        props: vitals ?? (type === 'engagement' ? {} : sanitizeProps(input.props)),
        value: type === 'pageview' || type === 'event' ? value : null,
        // Capped at 4 hours: a tab left open overnight is not four hundred minutes of reading.
        duration:
          type === 'engagement'
            ? Math.min(14_400_000, Math.max(0, Math.round(input.duration!)))
            : null,
        scroll:
          type === 'engagement' && typeof input.scroll === 'number' && Number.isFinite(input.scroll)
            ? Math.min(100, Math.max(0, Math.round(input.scroll)))
            : null,
      }
      if (options.beforeTrack) {
        let patch: EventPatch | false | undefined
        try {
          // A copy: the hook changes a hit only through what it returns.
          patch = await options.beforeTrack({
            ...event,
            utm: { ...event.utm },
            props: { ...event.props },
          })
        } catch (error) {
          report(error, 'track')
          return { ok: false, reason: 'excluded' }
        }
        if (patch === false) return { ok: false, reason: 'excluded' }
        if (patch?.path !== undefined) {
          const next = typeof patch.path === 'string' ? parseUrl(patch.path) : null
          if (!next) return { ok: false, reason: 'invalid' }
          event.path = next.path
        }
        if (type === 'pageview' || type === 'event') {
          if (patch?.props !== undefined) event.props = sanitizeProps(patch.props)
          if (patch?.value !== undefined) {
            event.value = Number.isFinite(patch.value) ? patch.value : null
          }
        }
      }

      // A failing database must not crash the caller; report it as a typed result.
      try {
        await store.insert(event)
      } catch (error) {
        report(error, 'track')
        return { ok: false, reason: 'storage' }
      }
      if (options.forward) {
        const forward = options.forward
        const job = Promise.resolve()
          .then(() => forward(event))
          .catch((error) => report(error, 'track'))
        if (info?.waitUntil) info.waitUntil(job)
        else await job
      }
      return { ok: true, event }
    },

    async trackRequest(request, event = {}, info = {}) {
      if (
        respectDnt &&
        (request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1')
      ) {
        return { ok: false, reason: 'dnt' }
      }
      if (isPrefetch(request.headers)) return { ok: false, reason: 'prefetch' }
      if (!request.headers.get('user-agent') || isHeadless(request.headers))
        return { ok: false, reason: 'bot' }
      const { name, url, props, value } = event
      return engine.track(
        {
          name,
          props,
          value,
          url: url ?? request.url,
          referrer: request.headers.get('referer'),
          ...describeRequest(request, info, options.trustProxy ?? true, options.ipHeader),
        },
        info,
      )
    },

    async summary(range, filters) {
      return summarise(await load(range, filters))
    },

    async overview(range, filters, { limit, interval } = {}) {
      const loaded = await load(range, filters, undefined, false, true)
      const { events } = loaded
      const top = (by: TopDimension) => q.top(events, by, limit, sessionMinutes)
      return {
        summary: summarise(loaded),
        timeseries: q.timeseries(events, loaded.range, interval),
        pages: top('path'),
        sources: top('source'),
        channels: top('channel'),
        countries: top('country'),
        devices: top('device'),
        browsers: top('browser'),
        events: top('event'),
      }
    },

    async compare(range, filters) {
      const current = resolve(range)
      const previous: Range = { from: current.from - (current.to - current.from), to: current.from }
      const [a, b] = await Promise.all([load(current, filters), load(previous, filters)])
      return q.compare(summarise(a), summarise(b))
    },

    async timeseries(range, filters, interval) {
      const { range: r, events } = await load(range, filters)
      return q.timeseries(events, r, interval)
    },

    async top(by, range, filters, limit) {
      const sources = q.SOURCE_DIMENSIONS.includes(by)
      const { events } = await load(range, filters, undefined, false, sources)
      return q.top(events, by, limit, sessionMinutes)
    },

    async compareTop(by, range, filters, limit) {
      const sources = q.SOURCE_DIMENSIONS.includes(by)
      const current = resolve(range)
      const previous: Range = { from: current.from - (current.to - current.from), to: current.from }
      const [a, b] = await Promise.all([
        load(current, filters, undefined, false, sources),
        load(previous, filters, undefined, false, sources),
      ])
      return q.topChanges(a.events, b.events, by, limit, sessionMinutes)
    },

    async trends(by, range, filters, { limit, interval } = {}) {
      const sources = q.SOURCE_DIMENSIONS.includes(by)
      const { range: r, events } = await load(range, filters, undefined, false, sources)
      return q.trends(events, r, by, limit, interval)
    },

    async vitalsBy(by, range, filters, limit) {
      const sources = q.SOURCE_DIMENSIONS.includes(by)
      const { events } = await load(range, filters, undefined, false, sources)
      return q.vitalsBy(events, by, limit)
    },

    async properties(range, filters, limit) {
      const { events } = await load(range, filters)
      return q.properties(events, limit)
    },

    async funnel(steps, range, filters) {
      const { events } = await load(range, filters)
      return q.funnel(events, steps)
    },

    async goals(goals, range, filters) {
      const { events } = await load(range, filters)
      return q.goals(events, goals)
    },

    async vitals(range, filters) {
      const { events } = await load(range, filters)
      return q.vitals(events)
    },

    async sessions(range, filters, limit) {
      const { events } = await load(range, filters, undefined, false, true)
      return q.sessionTraces(events, sessionMinutes, limit)
    },

    async journeys(range, filters, options = {}) {
      const { events } = await load(range, filters)
      return q.journeys(events, sessionMinutes, options.depth, options.limit)
    },

    async realtime(windowMinutes = 5, filters) {
      const t = now()
      const { events } = await load({ from: t - windowMinutes * 60_000, to: t + 1 }, filters)
      return q.realtime(events, t, windowMinutes)
    },

    async events(range, filters, limit = 1000) {
      const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1000
      return (await load(range, filters, max, true)).events
    },

    async export(range, filters) {
      const { events } = await load(range, filters, 1_000_000, true)
      return events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '')
    },

    async import(ndjson) {
      let imported = 0
      let skipped = 0
      let batch: TallymarkEvent[] = []
      const flush = async () => {
        const rows = batch
        batch = []
        if (rows.length === 0) return
        if (store.insertMany) {
          try {
            await store.insertMany(rows)
            imported += rows.length
            return
          } catch {
            // Fall through: find the rows the store will not take.
          }
        }
        let failures = 0
        let last: unknown
        for (const e of rows) {
          try {
            await store.insert(e)
            imported++
          } catch (error) {
            failures++
            last = error
          }
        }
        // Everything failing means the store is down, which must not read as "skipped".
        if (failures === rows.length) throw last
        skipped += failures
      }
      for (const line of ndjson.split('\n')) {
        if (line.trim() === '') continue
        let e: unknown
        try {
          e = JSON.parse(line)
        } catch {
          skipped++
          continue
        }
        if (!isTallymarkEvent(e)) {
          skipped++
          continue
        }
        // Whole numbers, as `track()` writes them: SQL stores reject fractions.
        const whole = (n: number | null) => (n === null ? null : Math.floor(n))
        batch.push({
          ...e,
          ts: Math.floor(e.ts),
          duration: whole(e.duration),
          scroll: whole(e.scroll),
        })
        if (batch.length >= 500) await flush()
      }
      await flush()
      return { imported, skipped }
    },

    async prune() {
      const days = options.retentionDays ?? 0
      if (days <= 0 || !store.prune) return 0
      try {
        return await store.prune(now() - days * 86_400_000)
      } catch (error) {
        report(error, 'prune')
        throw error
      }
    },

    handle: undefined as unknown as Tallymark['handle'],
  }

  ;(engine as { handle: Tallymark['handle'] }).handle = createHandler(engine, now, (e) =>
    report(e, 'handle'),
  )

  return engine
}
