import type { TallymarkEvent } from '../types.js'

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v)
  // Neutralise spreadsheet formula injection in text. A real number such as a -5 refund stays a number.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(events: TallymarkEvent[]): string {
  const head = [
    'time',
    'type',
    'name',
    'path',
    'hostname',
    'referrer',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'browser',
    'browser_version',
    'os',
    'os_version',
    'device',
    'screen',
    'country',
    'region',
    'city',
    'timezone',
    'language',
    'value',
    'duration_ms',
    'scroll',
    'props',
    'visitor',
  ]
  const lines = events.map((e) =>
    [
      new Date(e.ts).toISOString(),
      e.type,
      e.name,
      e.path,
      e.hostname,
      e.referrerHost,
      e.utm.source,
      e.utm.medium,
      e.utm.campaign,
      e.utm.term,
      e.utm.content,
      e.browser,
      e.browserVersion,
      e.os,
      e.osVersion,
      e.device,
      e.screen,
      e.country,
      e.region,
      e.city,
      e.timezone,
      e.language,
      e.value,
      e.duration,
      e.scroll,
      Object.keys(e.props).length ? JSON.stringify(e.props) : '',
      e.visitor,
    ]
      .map(csvCell)
      .join(','),
  )
  return `${[head.join(','), ...lines].join('\n')}\n`
}
