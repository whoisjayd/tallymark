import type { ConnInfo } from '../types.js'
import { geoFromHeaders } from './geo.js'
import { clientIp, namedIp } from './ip.js'
import { primaryLanguage } from './sanitize.js'

export interface RequestFacts {
  ip: string | null
  userAgent: string | null
  language: string | null
  country: string | null
  region: string | null
  city: string | null
  timezone: string | null
}

/** A browser or router loading a page the visitor may never open. */
export function isPrefetch(h: Headers): boolean {
  if (h.has('next-router-prefetch')) return true
  return /prefetch|prerender/i.test(h.get('sec-purpose') ?? h.get('purpose') ?? '')
}

/** Headless Chrome can fake its User-Agent while still announcing itself in client hints. */
export const isHeadless = (h: Headers) => /headless/i.test(h.get('sec-ch-ua') ?? '')

/**
 * Read the visitor's IP, User-Agent, language and location from a request. The one
 * place this happens, so the browser endpoint and server-side tracking agree.
 * `info` (the socket address, Cloudflare's `request.cf`) wins over headers.
 */
export function describeRequest(
  req: Request,
  info: ConnInfo,
  trustProxy: boolean,
  ipHeader?: string,
): RequestFacts {
  const h = req.headers
  const fromHeaders = trustProxy
    ? geoFromHeaders(h)
    : { country: null, region: null, city: null, timezone: null }
  return {
    ip: info.ip ?? (ipHeader ? namedIp(h, ipHeader) : trustProxy ? clientIp(h) : null),
    userAgent: h.get('user-agent'),
    language: primaryLanguage(h.get('accept-language')),
    country: info.geo?.country ?? fromHeaders.country,
    region: info.geo?.region ?? fromHeaders.region,
    city: info.geo?.city ?? fromHeaders.city,
    timezone: info.geo?.timezone ?? fromHeaders.timezone,
  }
}
