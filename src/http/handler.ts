import { trimEndSlashes } from '../slashes.js'
import type { Tallymark } from '../tallymark.js'
import { TRACKER } from '../tracker/script.js'
import type { ConnInfo } from '../types.js'
import { hasKey } from './auth.js'
import { createCollector } from './collect.js'
import { parseFilters, parseRange } from './params.js'
import { json, readBounded, unauthorized } from './respond.js'
import { ROUTES } from './routes.js'

const MAX_IMPORT = 32 * 1024 * 1024

/**
 * Routes (relative to `basePath`):
 *
 *   POST /collect          public    record a pageview / event
 *   GET  /script.js        public    the browser tracker
 *   GET  /health           public    liveness
 *   GET  /api/*            apiKey or readKey   the reports listed in `routes.ts`
 *   POST /api/import       apiKey only         restore a backup (NDJSON body)
 */
export function createHandler(
  engine: Tallymark,
  now: () => number,
  onError: (error: unknown) => void,
) {
  const o = engine.options
  // `stats`, `/stats` and `/stats/` all mean the same mount point.
  const mount = trimEndSlashes(o.basePath ?? '').replace(/^\/+/, '')
  const base = mount && `/${mount}`
  const { collect, corsFor } = createCollector(engine, now, onError)

  async function read(req: Request, route: string, p: URLSearchParams): Promise<Response> {
    if (!hasKey(req, o.apiKey, o.readKey)) return unauthorized()
    const range = parseRange(p, now())
    if (!range) return json({ ok: false, error: 'bad_range' }, 400)
    const report = Object.hasOwn(ROUTES, route) ? ROUTES[route] : undefined
    if (!report) return json({ ok: false, error: 'not_found' }, 404)
    return report({ engine, p, range, filters: parseFilters(p) })
  }

  async function restore(req: Request): Promise<Response> {
    if (req.method !== 'POST') return json({ ok: false }, 405, { allow: 'POST' })
    // Writing history needs the full key: a dashboard's read key must not do it.
    if (!hasKey(req, o.apiKey)) return unauthorized()
    const text = await readBounded(req, MAX_IMPORT)
    if (text === null) return json({ ok: false, error: 'too_large' }, 413)
    return json({ ok: true, data: await engine.import(text) })
  }

  return async function handle(req: Request, info: ConnInfo = {}): Promise<Response> {
    try {
      const url = new URL(req.url)
      let route = url.pathname
      if (base && route.startsWith(base)) route = route.slice(base.length) || '/'
      route = route.replace(/\/$/, '') || '/'

      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            ...corsFor(req),
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': 'content-type, authorization',
            'access-control-max-age': '86400',
          },
        })
      }

      if (route === '/collect') {
        return req.method === 'POST'
          ? await collect(req, info)
          : json({ ok: false }, 405, { allow: 'POST, OPTIONS' })
      }
      if (route === '/script.js' && (req.method === 'GET' || req.method === 'HEAD')) {
        return new Response(req.method === 'HEAD' ? null : TRACKER, {
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'public, max-age=86400',
            'access-control-allow-origin': '*',
          },
        })
      }
      if (route === '/health') return json({ ok: true })
      if (route === '/api/import') return await restore(req)
      if (route.startsWith('/api/') && req.method === 'GET')
        return await read(req, route, url.searchParams)

      return json({ ok: false, error: 'not_found' }, 404)
    } catch (error) {
      onError(error)
      // Analytics must never take a host app down, and must never leak internals.
      return json({ ok: false, error: 'internal' }, 500)
    }
  }
}
