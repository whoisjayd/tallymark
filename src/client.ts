import { trimEndSlashes } from './slashes.js'
import type { Tallymark } from './tallymark.js'
import type { Filters, FunnelStep, Interval, RangeInput } from './types.js'

/** The reports a client can ask for, with the same signatures as the engine. */
export type TallymarkClient = Pick<
  Tallymark,
  | 'summary'
  | 'overview'
  | 'compare'
  | 'timeseries'
  | 'trends'
  | 'top'
  | 'compareTop'
  | 'funnel'
  | 'goals'
  | 'vitals'
  | 'vitalsBy'
  | 'properties'
  | 'sessions'
  | 'journeys'
  | 'realtime'
  | 'events'
  | 'export'
>

export interface ClientOptions {
  /** Where tallymark is mounted, e.g. `https://stats.example.com` or `/api/analytics`. */
  url: string
  /**
   * `readKey` (preferred) or `apiKey`. Never ship either in code a visitor can read:
   * in a browser, leave it out and let your own server add the header.
   */
  key?: string
  fetch?: typeof fetch
}

/** The server refused a request. `code` is its `error` field, e.g. `unauthorized`. */
export class TallymarkError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`tallymark: ${status} ${code}`)
    this.name = 'TallymarkError'
  }
}

type Params = Record<string, string | number | undefined>

const stepText = (step: FunnelStep) => {
  const text = 'path' in step ? step.path : `event:${step.event}`
  // The HTTP API separates steps with commas, so one cannot be part of a step.
  if (text.includes(',')) throw new Error(`a step cannot contain a comma: ${text}`)
  return text
}

/**
 * Typed access to a running tallymark over HTTP. Works in browsers, servers and workers.
 *
 *   const stats = createClient({ url: 'https://stats.example.com', key })
 *   const { pageviews } = await stats.summary('7d', { country: 'DE' })
 */
export function createClient(options: ClientOptions): TallymarkClient {
  const base = trimEndSlashes(options.url)

  async function request(
    route: string,
    range: RangeInput | undefined,
    filters: Filters = {},
    params: Params = {},
  ): Promise<Response> {
    const query = new URLSearchParams()
    if (typeof range === 'string') query.set('range', range)
    else if (range) {
      query.set('from', String(Math.floor(range.from)))
      query.set('to', String(Math.ceil(range.to)))
    }
    // Filters first, then parameters: `by` and friends are never dimension names.
    for (const [name, value] of Object.entries(filters)) {
      for (const v of [value ?? []].flat()) query.append(name, v)
    }
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) query.set(name, String(value))
    }
    // Called without a receiver: browsers reject `fetch` invoked as a method.
    const send = options.fetch ?? fetch
    const response = await send(`${base}/api/${route}?${query}`, {
      headers: options.key ? { authorization: `Bearer ${options.key}` } : {},
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null
      throw new TallymarkError(response.status, body?.error ?? 'request_failed')
    }
    return response
  }

  async function data<T>(
    route: string,
    range: RangeInput | undefined,
    filters?: Filters,
    params?: Params,
  ): Promise<T> {
    const response = await request(route, range, filters, params)
    return ((await response.json()) as { data: T }).data
  }

  const grouped = (o: { limit?: number; interval?: Interval } = {}) => ({
    limit: o.limit,
    interval: o.interval,
  })

  return {
    summary: (range, filters) => data('summary', range, filters),
    overview: (range, filters, o) => data('overview', range, filters, grouped(o)),
    compare: (range, filters) => data('compare', range, filters),
    timeseries: (range, filters, interval) => data('timeseries', range, filters, { interval }),
    trends: (by, range, filters, o) => data('timeseries', range, filters, { by, ...grouped(o) }),
    top: (by, range, filters, limit) => data('top', range, filters, { by, limit }),
    compareTop: (by, range, filters, limit) =>
      data('top', range, filters, { by, limit, compare: 'true' }),
    funnel: async (steps, range, filters) =>
      data('funnel', range, filters, { steps: steps.map(stepText).join(',') }),
    goals: async (goals, range, filters) =>
      data('goals', range, filters, { goals: goals.map(stepText).join(',') }),
    vitals: (range, filters) => data('vitals', range, filters),
    vitalsBy: (by, range, filters, limit) => data('vitals', range, filters, { by, limit }),
    properties: (range, filters, limit) => data('properties', range, filters, { limit }),
    sessions: (range, filters, limit) => data('sessions', range, filters, { limit }),
    journeys: (range, filters, o) =>
      data('journeys', range, filters, { depth: o?.depth, limit: o?.limit }),
    realtime: (window, filters) => data('realtime', undefined, filters, { window }),
    // The engine's default, not the HTTP one. The server returns at most 5,000.
    events: (range, filters, limit = 1000) => data('events', range, filters, { limit }),
    export: async (range, filters) => (await request('export.ndjson', range, filters)).text(),
  }
}
