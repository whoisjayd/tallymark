import type { Tallymark } from '../tallymark.js'

/** The parts of Netlify's function context that tallymark reads. */
export interface NetlifyContext {
  ip?: string
  geo?: {
    city?: string
    country?: { code?: string }
    subdivision?: { code?: string }
    timezone?: string
  }
  waitUntil?: (promise: Promise<unknown>) => void
}

/**
 * Netlify Functions. Netlify gives the visitor's IP and location on `context`.
 *
 *   // netlify/functions/analytics.mts
 *   export default netlify(analytics)
 *   export const config = { path: '/api/analytics/*' }
 *
 * Set `basePath: '/api/analytics'` on the instance so routes resolve under that path.
 * Call `analytics.prune()` from a scheduled function to enforce `retentionDays`.
 */
export function netlify(tm: Tallymark) {
  return (request: Request, context: NetlifyContext): Promise<Response> => {
    const code = context.geo?.country?.code?.toUpperCase()
    return tm.handle(request, {
      ip: context.ip,
      geo: {
        country: code && /^[A-Z]{2}$/.test(code) ? code : null,
        region: context.geo?.subdivision?.code ?? null,
        city: context.geo?.city ?? null,
        timezone: context.geo?.timezone ?? null,
      },
      waitUntil: context.waitUntil?.bind(context),
    })
  }
}
