import { continentOf } from '../ingest/geo.js'
import type { Dimension, StaticDimension, TallymarkEvent, TopDimension } from '../types.js'

export const DIMENSIONS: readonly StaticDimension[] = [
  'path',
  'referrer',
  'source',
  'channel',
  'country',
  'continent',
  'region',
  'city',
  'timezone',
  'language',
  'browser',
  'browser_version',
  'os',
  'os_version',
  'device',
  'screen',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'event',
  'hostname',
  'weekday',
  'hour',
]

/** Everything `top()` accepts: the dimensions, plus entry/exit pages derived from sessions. */
export const TOP_DIMENSIONS: readonly TopDimension[] = [...DIMENSIONS, 'entry_page', 'exit_page']

const PROP = /^prop:[A-Za-z0-9_.-]{1,40}$/

/** A built-in dimension or a `prop:<name>` custom property. */
export const isDimension = (d: string): d is Dimension =>
  (DIMENSIONS as readonly string[]).includes(d) || PROP.test(d)

const SEARCH = [
  'google',
  'bing',
  'duckduckgo',
  'yahoo',
  'baidu',
  'yandex',
  'ecosia',
  'brave',
  'startpage',
  'qwant',
  'kagi',
  'naver',
  'seznam',
]

const SOCIAL = [
  'facebook',
  'instagram',
  'twitter',
  'x.com',
  't.co',
  'linkedin',
  'lnkd.in',
  'reddit',
  'youtube',
  'pinterest',
  'tiktok',
  'threads',
  'mastodon',
  'bsky',
  'whatsapp',
  'telegram',
  'discord',
  'news.ycombinator.com',
]

/**
 * `google` matches google.com and www.google.co.uk, where the only labels after
 * the brand are a TLD. `google.evil.com` does not: `evil` is someone else's site.
 * `x.com` matches that host and its subdomains.
 */
const matchHost = (host: string, names: string[]) => {
  const h = host.toLowerCase()
  return names.some((n) => {
    if (n.includes('.')) return h === n || h.endsWith(`.${n}`)
    const labels = h.split('.')
    for (let i = labels.length - 1; i >= 0; i--) {
      if (labels[i] !== n) continue
      const rest = labels.slice(i + 1)
      const head = rest[0]
      if (rest.length === 1 || (rest.length === 2 && head !== undefined && head.length <= 3))
        return true
    }
    return false
  })
}

// A report asks about the same few referrers hundreds of thousands of times.
const known = new Map<string[], Map<string, boolean>>()
const hostIs = (host: string, names: string[]) => {
  let seen = known.get(names)
  // Referrers come from visitors, so the memory they can take is bounded.
  if (!seen || seen.size >= 1000) {
    seen = new Map()
    known.set(names, seen)
  }
  let result = seen.get(host)
  if (result === undefined) {
    result = matchHost(host, names)
    seen.set(host, result)
  }
  return result
}

const WEBMAIL = /^(mail|webmail|email|outlook|inbox)\./i

const NOT_SEARCH = /^(news|mail|webmail|email|outlook|inbox|finance|maps|translate)\./i

const AI = [
  'chatgpt.com',
  'chat.openai.com',
  'claude.ai',
  'perplexity.ai',
  'gemini.google.com',
  'copilot.microsoft.com',
  'chat.deepseek.com',
  'chat.mistral.ai',
]

/** Pageviews and custom events are what a visitor did. Beacons only describe them. */
export const isHit = (e: TallymarkEvent) => e.type === 'pageview' || e.type === 'event'

/** Where a visit came from, in the usual marketing buckets. */
export function channelOf(e: TallymarkEvent): string {
  const medium = e.utm.medium?.toLowerCase() ?? ''
  const host = e.referrerHost
  if (/^(cpc|ppc|paid|paidsearch|paid-social|display|cpm|banner|retargeting)/.test(medium))
    return 'Paid'
  if (/^(e-?mail|newsletter)/.test(medium) || /^(e-?mail|newsletter)$/i.test(e.utm.source ?? ''))
    return 'Email'
  // Webmail and news readers sit on search engines' domains but are not search.
  if (host && WEBMAIL.test(host)) return 'Email'
  // Some assistants send no referrer and tag the link with their own host instead.
  const from = host ?? e.utm.source
  if (from && hostIs(from, AI)) return 'AI'
  if (medium === 'social' || (host && hostIs(host, SOCIAL))) return 'Social'
  if (host && !NOT_SEARCH.test(host) && hostIs(host, SEARCH)) return 'Organic Search'
  if (host) return 'Referral'
  if (e.utm.source || e.utm.campaign || e.utm.medium) return 'Campaign'
  return 'Direct'
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function dimensionValue(e: TallymarkEvent, d: Dimension): string | null {
  switch (d) {
    case 'path':
      return e.path
    case 'referrer':
      return e.referrerHost
    case 'source':
      return e.utm.source ?? e.referrerHost ?? 'Direct'
    case 'channel':
      return channelOf(e)
    case 'country':
      return e.country
    case 'continent':
      return continentOf(e.country)
    case 'region':
      return e.region
    case 'city':
      return e.city
    case 'timezone':
      return e.timezone
    case 'language':
      return e.language
    case 'browser':
      return e.browser
    case 'browser_version':
      return e.browser && e.browserVersion ? `${e.browser} ${e.browserVersion}` : null
    case 'os':
      return e.os
    case 'os_version':
      return e.os && e.osVersion ? `${e.os} ${e.osVersion}` : null
    case 'device':
      return e.device === 'unknown' ? null : e.device
    case 'screen':
      return e.screen
    case 'utm_source':
      return e.utm.source
    case 'utm_medium':
      return e.utm.medium
    case 'utm_campaign':
      return e.utm.campaign
    case 'utm_term':
      return e.utm.term
    case 'utm_content':
      return e.utm.content
    case 'event':
      return e.type === 'event' ? e.name : null
    case 'hostname':
      return e.hostname || null
    case 'weekday':
      return WEEKDAYS[new Date(e.ts).getUTCDay()] ?? null
    case 'hour':
      return String(new Date(e.ts).getUTCHours()).padStart(2, '0')
    default: {
      // prop:<name>
      const name = d.slice(5)
      // `prop:constructor` must not read from the object prototype.
      const v = Object.hasOwn(e.props, name) ? e.props[name] : undefined
      return v === undefined ? null : String(v)
    }
  }
}
