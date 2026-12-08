import type { Device } from '../types.js'

/**
 * Turning a raw request into clean event fields: User-Agent, URL, referrer,
 * language, location, spam, and the anonymous daily visitor id.
 */

export interface UaInfo {
  browser: string | null
  browserVersion: string | null
  os: string | null
  osVersion: string | null
  device: Device
  bot: boolean
}

// `bot` must end a word, so a device called Abbott counts. `(?<!cu)` keeps Cubot phones.
const BOT =
  /(?<!cu)bot(?![a-z])|botify|externalagent|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|curl\/|wget|python-|httpclient|okhttp|monitor|uptime|pingdom|axios|node-fetch|undici|go-http|java\/|libwww|scrapy|phantomjs|selenium|puppeteer|playwright|google-inspectiontool|mediapartners-google|apis-google|feedfetcher|chatgpt-user|claude-user|perplexity-user|mistralai-user|meta-externalfetcher|aiohttp|postmanruntime|insomnia\/|gtmetrix|ptst\/|nutch|http-client|^python\/|^whatsapp\//i

const BROWSERS: Array<[name: string, pattern: RegExp]> = [
  ['Edge', /Edg(?:e|A|iOS)?\/(\d+)/],
  ['Opera', /OPR\/(\d+)/],
  ['Samsung Internet', /SamsungBrowser\/(\d+)/],
  ['Vivaldi', /Vivaldi\/(\d+)/],
  ['Yandex', /YaBrowser\/(\d+)/],
  ['UC Browser', /UCBrowser\/(\d+)/],
  ['Huawei Browser', /HuaweiBrowser\/(\d+)/],
  ['Mi Browser', /MiuiBrowser\/(\d+)/],
  // In-app browsers also claim to be Chrome or Safari, so they are matched first.
  ['Instagram', /Instagram (\d+)/],
  ['Facebook', /FBAV\/(\d+)/],
  ['Google App', /GSA\/(\d+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
  ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
  ['Safari', /Version\/(\d+).*Safari/],
]

/** What a server-side call with no user agent looks like: not a bot, nothing known. */
export const NO_USER_AGENT: UaInfo = {
  browser: null,
  browserVersion: null,
  os: null,
  osVersion: null,
  device: 'unknown',
  bot: false,
}

/** Tiny, dependency-free UA parser. Browser family + major version, OS, and device class. */
export function parseUserAgent(ua: string | null | undefined): UaInfo {
  const none: UaInfo = {
    browser: null,
    browserVersion: null,
    os: null,
    osVersion: null,
    device: 'unknown',
    bot: true,
  }
  if (!ua || ua.length < 8 || BOT.test(ua)) return none

  let browser: string | null = null
  let browserVersion: string | null = null
  for (const [name, pattern] of BROWSERS) {
    const m = ua.match(pattern)
    if (m) {
      browser = name
      browserVersion = m[1] ?? null
      break
    }
  }

  // Windows and macOS versions are not recoverable (frozen or shared by several
  // releases), so a version is reported only where the user agent is honest.
  let os: string | null = null
  let osVersion: string | null = null
  if (/Windows/i.test(ua)) os = 'Windows'
  else if (/iPhone|iPad|iPod/i.test(ua)) {
    os = 'iOS'
    osVersion = ua.match(/OS (\d+)[_\d]*/)?.[1] ?? null
  } else if (/Android/i.test(ua)) {
    os = 'Android'
    osVersion = ua.match(/Android (\d+)/)?.[1] ?? null
  } else if (/CrOS/i.test(ua)) os = 'ChromeOS'
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
  else if (/Linux|X11/i.test(ua)) os = 'Linux'

  let device: Device = 'desktop'
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) device = 'tablet'
  else if (/Mobi|iPhone|iPod|Android/i.test(ua)) device = 'mobile'

  return { browser, browserVersion, os, osVersion, device, bot: false }
}
