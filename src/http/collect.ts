import { describeRequest, isHeadless, isPrefetch } from '../ingest/request.js'
import { trimEndSlashes } from '../slashes.js'
import type { Tallymark } from '../tallymark.js'
import type { ConnInfo, IgnoreReason } from '../types.js'
import { RateLimiter } from './rate-limit.js'
import { json, readBounded } from './respond.js'

const MAX_BODY = 8 * 1024

/** `POST /collect`: the public write path, with its CORS, origin and rate rules. */
export function createCollector(
  engine: Tallymark,
  now: () => number,
  onError: (error: unknown) => void,
) {
  const o = engine.options
  const respectDnt = o.respectDnt ?? true
  // A browser sends a lower-case origin with no trailing slash; accept the list however typed.
  const asOrigin = (v: string) => trimEndSlashes(v.toLowerCase())
  const origins =
    !o.allowedOrigins || o.allowedOrigins === '*' || o.allowedOrigins.includes('*')
      ? '*'
      : o.allowedOrigins.map(asOrigin)
  const limiter =
    o.rateLimit === false
      ? null
      : new RateLimiter(o.rateLimit?.max ?? 120, o.rateLimit?.windowMs ?? 60_000)

  const corsFor = (req: Request): Record<string, string> => {
    const origin = req.headers.get('origin')
    if (origins === '*') return { 'access-control-allow-origin': '*' }
    if (origin && origins.includes(origin)) {
      return { 'access-control-allow-origin': origin, vary: 'Origin' }
    }
    return {}
  }

  const dropped = (reason: IgnoreReason) => {
    try {
      o.onIgnored?.(reason)
    } catch (error) {
      onError(error)
    }
  }

  async function collect(req: Request, info: ConnInfo): Promise<Response> {
    const cors = corsFor(req)
    const origin = req.headers.get('origin')
    if (origins !== '*' && origin && !origins.includes(origin)) {
      dropped('origin')
      return json({ ok: false, error: 'origin' }, 403)
    }
    if (o.strictOrigin && o.allowedHosts) {
      const src = req.headers.get('origin') ?? req.headers.get('referer')
      let host = ''
      try {
        host = src ? new URL(src).hostname.replace(/^www\./, '').toLowerCase() : ''
      } catch {
        /* unparseable = rejected below */
      }
      const allowed = o.allowedHosts.map((h) => h.toLowerCase().replace(/^www\./, ''))
      if (!allowed.includes(host)) {
        dropped('origin')
        return json({ ok: false, error: 'origin' }, 403)
      }
    }
    // Ignored hits return 202, not an error: don't teach bots what tripped them,
    // and don't spam the visitor's console.
    const ignored = (reason: IgnoreReason) => {
      dropped(reason)
      return json({ ok: true, ignored: reason }, 202, cors)
    }

    if (respectDnt && (req.headers.get('dnt') === '1' || req.headers.get('sec-gpc') === '1')) {
      return ignored('dnt')
    }

    // Browsers speculatively load pages the user may never see.
    if (isPrefetch(req.headers)) return ignored('prefetch')

    const refused = (status: number, error: string, reason: IgnoreReason) => {
      dropped(reason)
      return json({ ok: false, error }, status, cors)
    }

    const trust = o.trustProxy ?? true
    const facts = describeRequest(req, info, trust, o.ipHeader)
    // A browser always sends a user agent. Without one it is a script.
    if (!facts.userAgent || isHeadless(req.headers)) return ignored('bot')
    const ip = facts.ip
    // No IP means no honest bucket key. A shared bucket would let one client
    // throttle everyone, so limit only when we can tell clients apart.
    if (limiter && ip && limiter.hit(ip, now())) {
      dropped('rate_limited')
      return json({ ok: false, error: 'rate_limited' }, 429, { ...cors, 'retry-after': '60' })
    }

    const declared = Number(req.headers.get('content-length') ?? 0)
    if (declared > MAX_BODY) return refused(413, 'too_large', 'too_large')
    const text = await readBounded(req, MAX_BODY)
    if (text === null) return refused(413, 'too_large', 'too_large')

    let body: Record<string, unknown>
    try {
      body = JSON.parse(text)
      if (!body || typeof body !== 'object') throw new Error()
    } catch {
      return refused(400, 'bad_json', 'invalid')
    }

    const result = await engine.track(
      {
        name: typeof body.name === 'string' ? body.name : undefined,
        url: typeof body.url === 'string' ? body.url : '',
        referrer: typeof body.referrer === 'string' ? body.referrer : null,
        props: body.props as never,
        value: typeof body.value === 'number' ? body.value : undefined,
        // Short keys from the tracker: w = viewport width, d = engaged ms, s = scroll depth.
        screenWidth: typeof body.w === 'number' ? body.w : undefined,
        duration: typeof body.d === 'number' ? body.d : undefined,
        scroll: typeof body.s === 'number' ? body.s : undefined,
        ...facts,
      },
      info,
    )
    if (!result.ok) {
      if (result.reason === 'invalid') return refused(422, 'invalid', 'invalid')
      if (result.reason === 'storage') {
        dropped('storage')
        return json({ ok: false, error: 'storage' }, 503, { ...cors, 'retry-after': '30' })
      }
      return ignored(result.reason)
    }
    return json({ ok: true }, 202, cors)
  }

  return { collect, corsFor }
}
