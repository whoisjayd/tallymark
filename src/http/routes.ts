import { toCsv } from '../query/csv.js'
import { isDimension, TOP_DIMENSIONS } from '../query/dimensions.js'
import type { Tallymark } from '../tallymark.js'
import type { Dimension, Filters, RangeInput, TopDimension } from '../types.js'
import { ignoreOwnFilter, parseInterval, parseNumber, parseSteps } from './params.js'
import { download, json } from './respond.js'

export interface RouteContext {
  engine: Tallymark
  p: URLSearchParams
  range: RangeInput
  filters: Filters
}

const ok = (data: unknown) => json({ ok: true, data })
const bad = (error: string, extra: Record<string, unknown> = {}) =>
  json({ ok: false, error, ...extra }, 400)

/**
 * Every read report, by path. A new report is one entry here, one method in
 * `tallymark.ts` and one in `client.ts`.
 */
export const ROUTES: Record<string, (c: RouteContext) => Promise<Response>> = {
  '/api/summary': async ({ engine, range, filters }) => ok(await engine.summary(range, filters)),

  '/api/overview': async ({ engine, p, range, filters }) =>
    ok(
      await engine.overview(range, filters, {
        limit: parseNumber(p, 'limit', 10),
        interval: parseInterval(p.get('interval')),
      }),
    ),

  '/api/timeseries': async ({ engine, p, range, filters }) => {
    const interval = parseInterval(p.get('interval'))
    const by = p.get('by')
    if (by === null) return ok(await engine.timeseries(range, filters, interval))
    if (!isDimension(by)) return bad('bad_dimension')
    ignoreOwnFilter(filters, by)
    const limit = parseNumber(p, 'limit', 5)
    return ok(await engine.trends(by, range, filters, { limit, interval }))
  },

  '/api/top': async ({ engine, p, range, filters }) => {
    const by = p.get('by') as TopDimension | null
    if (!by || !(TOP_DIMENSIONS.includes(by) || isDimension(by))) {
      return bad('bad_dimension', { allowed: TOP_DIMENSIONS })
    }
    if (by !== 'entry_page' && by !== 'exit_page') ignoreOwnFilter(filters, by as Dimension)
    const report = p.get('compare') === 'true' ? engine.compareTop : engine.top
    return ok(await report(by, range, filters, parseNumber(p, 'limit', 10)))
  },

  '/api/compare': async ({ engine, range, filters }) => ok(await engine.compare(range, filters)),

  '/api/funnel': async ({ engine, p, range, filters }) => {
    const steps = parseSteps(p.get('steps'))
    if (!steps) return bad('bad_steps', { hint: 'steps=/pricing,event:Signup (2-10 steps)' })
    return ok(await engine.funnel(steps, range, filters))
  },

  '/api/goals': async ({ engine, p, range, filters }) => {
    const goals = parseSteps(p.get('goals'), 1)
    if (!goals) return bad('bad_goals', { hint: 'goals=/thanks,event:Signup (1-10 goals)' })
    return ok(await engine.goals(goals, range, filters))
  },

  '/api/vitals': async ({ engine, p, range, filters }) => {
    const by = p.get('by')
    if (by === null) return ok(await engine.vitals(range, filters))
    if (!isDimension(by)) return bad('bad_dimension')
    return ok(await engine.vitalsBy(by, range, filters, parseNumber(p, 'limit', 10)))
  },

  '/api/properties': async ({ engine, p, range, filters }) =>
    ok(await engine.properties(range, filters, parseNumber(p, 'limit', 10))),

  '/api/sessions': async ({ engine, p, range, filters }) =>
    ok(await engine.sessions(range, filters, parseNumber(p, 'limit', 50))),

  '/api/journeys': async ({ engine, p, range, filters }) =>
    ok(
      await engine.journeys(range, filters, {
        depth: parseNumber(p, 'depth', 3),
        limit: parseNumber(p, 'limit', 10),
      }),
    ),

  '/api/realtime': async ({ engine, p, filters }) => {
    const minutes = Math.min(1440, Math.max(1, Math.floor(parseNumber(p, 'window', 5))))
    return ok(await engine.realtime(minutes, filters))
  },

  '/api/events': async ({ engine, p, range, filters }) => {
    // `-1` is truthy, so `n || fallback` would pass it through. Postgres then
    // rejects LIMIT -1 and the handler answers 500.
    const limit = Math.min(5000, Math.max(1, Math.floor(parseNumber(p, 'limit', 100))))
    return ok(await engine.events(range, filters, limit))
  },

  '/api/export.csv': async ({ engine, range, filters }) =>
    download(toCsv(await engine.events(range, filters, 100_000)), 'text/csv', 'tallymark.csv'),

  '/api/export.ndjson': async ({ engine, range, filters }) =>
    download(await engine.export(range, filters), 'application/x-ndjson', 'tallymark.ndjson'),
}
