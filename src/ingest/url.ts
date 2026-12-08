import type { Utm } from '../types.js'
import { stripNul } from './sanitize.js'

export interface ParsedUrl {
  hostname: string
  path: string
  utm: Utm
}

// `a.com.` is the same site as `a.com`.
const stripWww = (h: string) =>
  h
    .replace(/^www\./, '')
    .replace(/\.$/, '')
    .toLowerCase()

const clean = (v: string | null, max = 120): string | null => {
  if (!v) return null
  const t = stripNul(v).trim().slice(0, max)
  return t === '' ? null : t
}

/**
 * Accepts an absolute URL or a bare path. Keeps only hostname, path and campaign
 * parameters. Every other query parameter is dropped: they often carry tokens or
 * personal data.
 */
export function parseUrl(input: string): ParsedUrl | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) return null
  // Only absolute http(s) URLs or rooted paths. A bare word is not a page.
  if (!/^https?:\/\//i.test(input) && !input.startsWith('/')) return null
  let url: URL
  try {
    url = new URL(input, 'http://localhost')
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  const q = url.searchParams
  let path = url.pathname.replace(/\/{2,}/g, '/')
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)

  return {
    hostname: /^https?:\/\//i.test(input) ? stripWww(url.hostname) : '',
    path: path.slice(0, 300) || '/',
    utm: {
      source: clean(q.get('utm_source')) ?? clean(q.get('ref')) ?? clean(q.get('source')),
      medium: clean(q.get('utm_medium')),
      campaign: clean(q.get('utm_campaign')),
      term: clean(q.get('utm_term')),
      content: clean(q.get('utm_content')),
    },
  }
}

/** Returns `{ url, host }` for an external referrer, or nulls for internal/invalid. */
export function parseReferrer(
  referrer: string | null | undefined,
  hostname: string,
): { referrer: string | null; host: string | null } {
  if (!referrer) return { referrer: null, host: null }
  try {
    const r = new URL(referrer)
    if (r.protocol !== 'http:' && r.protocol !== 'https:') return { referrer: null, host: null }
    const host = stripWww(r.hostname)
    if (host === hostname) return { referrer: null, host: null }
    return { referrer: `${host}${r.pathname === '/' ? '' : r.pathname}`.slice(0, 200), host }
  } catch {
    return { referrer: null, host: null }
  }
}

/**
 * Well-known referrer spam: bots that fake a Referer so their domain shows up in
 * your reports. Suffix-matched, so `x.semalt.com` is caught too. Extend with the
 * `blockedReferrers` option.
 */
const SPAM = [
  'semalt.com',
  'buttons-for-website.com',
  'darodar.com',
  'floating-share-buttons.com',
  'free-share-buttons.com',
  'simple-share-buttons.com',
  'best-seo-offer.com',
  'best-seo-solution.com',
  'ranksonic.com',
  'savetubevideo.com',
  'kambasoft.com',
  'hulfingtonpost.com',
  'trafficmonetize.org',
  'trafficmonetizer.org',
  'webmonetizer.net',
  'event-tracking.com',
  'get-free-traffic-now.com',
  'sexyali.com',
  'o00o.ooo',
]

export function isSpamReferrer(host: string | null, extra: string[] = []): boolean {
  if (!host) return false
  const h = host.toLowerCase()
  return [...SPAM, ...extra].some((s) => {
    const d = s.toLowerCase().replace(/^www\./, '')
    return h === d || h.endsWith(`.${d}`)
  })
}

/** Exact match, or a prefix match when the pattern ends in `*`. */
export const matchesPattern = (value: string, pattern: string) =>
  pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : value === pattern

/**
 * Write a path pattern the way stored paths are written (percent-encoded, single
 * slashes, no trailing slash), so `/café/` matches the stored `/caf%C3%A9`.
 */
export function pathPattern(pattern: string): string {
  const star = pattern.endsWith('*')
  const body = star ? pattern.slice(0, -1) : pattern
  if (!body.startsWith('/')) return pattern
  const safe = body.replaceAll('?', '%3F').replaceAll('#', '%23')
  let path = new URL(`http://localhost${safe}`).pathname.replace(/\/{2,}/g, '/')
  if (!star && path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return star ? `${path}*` : path
}
