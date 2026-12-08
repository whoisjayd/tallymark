import type { EventStore, ListQuery, TallymarkEvent } from '../types.js'

export type Dialect = 'sqlite' | 'postgres'

/**
 * One SQL store, many databases. Anything that speaks SQLite or PostgreSQL can
 * plug in by providing two functions. Write SQL with `?` placeholders; the
 * store rewrites them to `$1, $2, ...` for Postgres.
 */
export interface SqlDriver {
  /** Defaults to `sqlite`. */
  dialect?: Dialect
  /** Most bound parameters one statement may carry. Default 999. */
  maxParams?: number
  /** Run a write. Return the number of rows changed (0 if unknown). */
  run(sql: string, params: unknown[]): Promise<number>
  all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>
}

const COLUMNS = `
    id TEXT PRIMARY KEY,
    ts @INT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    visitor TEXT NOT NULL,
    hostname TEXT NOT NULL,
    path TEXT NOT NULL,
    referrer TEXT,
    referrer_host TEXT,
    utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT,
    browser TEXT, browser_version TEXT, os TEXT, os_version TEXT, device TEXT, screen TEXT,
    country TEXT, region TEXT, city TEXT, timezone TEXT, language TEXT,
    props TEXT,
    value @REAL,
    duration @INT,
    scroll @INT`

const schema = (d: Dialect) => [
  `CREATE TABLE IF NOT EXISTS tallymark_events (${COLUMNS}
  )`
    .replaceAll('@INT', d === 'postgres' ? 'BIGINT' : 'INTEGER')
    .replace('@REAL', d === 'postgres' ? 'DOUBLE PRECISION' : 'REAL'),
  'CREATE INDEX IF NOT EXISTS tallymark_events_ts ON tallymark_events (ts)',
]

interface Row {
  id: string
  ts: number | string | bigint
  type: TallymarkEvent['type']
  name: string
  visitor: string
  hostname: string
  path: string
  referrer: string | null
  referrer_host: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  utm_term: string | null
  utm_content: string | null
  browser: string | null
  browser_version: string | null
  os: string | null
  os_version: string | null
  screen: TallymarkEvent['screen']
  timezone: string | null
  duration: number | string | null
  scroll: number | string | null
  device: TallymarkEvent['device'] | null
  country: string | null
  region: string | null
  city: string | null
  language: string | null
  props: string | null
  value: number | string | null
}

function fromRow(r: Row): TallymarkEvent {
  let props: TallymarkEvent['props'] = {}
  if (r.props) {
    try {
      props = JSON.parse(r.props)
    } catch {
      /* corrupt props never break a query */
    }
  }
  return {
    id: r.id,
    // Postgres returns BIGINT as a string; normalise.
    ts: Number(r.ts),
    type: r.type,
    name: r.name,
    visitor: r.visitor,
    hostname: r.hostname,
    path: r.path,
    referrer: r.referrer,
    referrerHost: r.referrer_host,
    utm: {
      source: r.utm_source,
      medium: r.utm_medium,
      campaign: r.utm_campaign,
      term: r.utm_term,
      content: r.utm_content,
    },
    browser: r.browser,
    browserVersion: r.browser_version ?? null,
    os: r.os,
    osVersion: r.os_version ?? null,
    device: r.device ?? 'unknown',
    screen: r.screen ?? null,
    timezone: r.timezone ?? null,
    duration: r.duration === null || r.duration === undefined ? null : Number(r.duration),
    scroll: r.scroll === null || r.scroll === undefined ? null : Number(r.scroll),
    country: r.country,
    region: r.region,
    city: r.city,
    language: r.language ?? null,
    props,
    value: r.value === null || r.value === undefined ? null : Number(r.value),
  }
}

// Order matters: it must match the parameter list in insert().
const COLS = [
  'id',
  'ts',
  'type',
  'name',
  'visitor',
  'hostname',
  'path',
  'referrer',
  'referrer_host',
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
  'props',
  'value',
  'duration',
  'scroll',
]

const ROW = `(${COLS.map(() => '?').join(',')})`

export function sqlStore(driver: SqlDriver): EventStore {
  const dialect = driver.dialect ?? 'sqlite'
  const pg = dialect === 'postgres'

  // `?` -> `$n` for Postgres. None of our SQL contains a literal question mark.
  const sql = (text: string) => {
    if (!pg) return text
    let i = 0
    return text.replace(/\?/g, () => `$${++i}`)
  }
  const run = (text: string, params: unknown[] = []) => driver.run(sql(text), params)
  const all = <T>(text: string, params: unknown[] = []) => driver.all<T>(sql(text), params)

  // Memoised in-flight promise collapses a cold-start stampede into one DDL run.
  // A failure clears it so one blip is not a permanent outage.
  let ready: Promise<void> | null = null
  const ensure = () => {
    ready ??= (async () => {
      try {
        for (const stmt of schema(dialect)) await run(stmt)
      } catch (error) {
        // Concurrent isolates can race `CREATE TABLE IF NOT EXISTS` on Postgres and
        // lose with a duplicate-key error. If the table is usable, that is fine.
        try {
          await all('SELECT 1 FROM tallymark_events LIMIT 1')
        } catch {
          throw error
        }
      }
    })().catch((e) => {
      ready = null
      throw e
    })
    return ready
  }

  const toParams = (e: TallymarkEvent): unknown[] => [
    e.id,
    e.ts,
    e.type,
    e.name,
    e.visitor,
    e.hostname,
    e.path,
    e.referrer,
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
    Object.keys(e.props).length ? JSON.stringify(e.props) : null,
    e.value,
    e.duration,
    e.scroll,
  ]
  const perStatement = Math.max(1, Math.floor((driver.maxParams ?? 999) / COLS.length))

  const insertMany = async (events: TallymarkEvent[]) => {
    await ensure()
    const head = pg ? 'INSERT INTO tallymark_events' : 'INSERT OR IGNORE INTO tallymark_events'
    const tail = pg ? ' ON CONFLICT (id) DO NOTHING' : ''
    for (let i = 0; i < events.length; i += perStatement) {
      const chunk = events.slice(i, i + perStatement)
      await run(
        `${head} (${COLS.join(', ')}) VALUES ${chunk.map(() => ROW).join(', ')}${tail}`,
        chunk.flatMap(toParams),
      )
    }
  }

  return {
    insert: (e) => insertMany([e]),
    insertMany,
    async list({ from, to, limit }: ListQuery) {
      await ensure()
      // Newest-first with LIMIT keeps the most recent rows, then we restore order.
      const rows = await all<Row>(
        'SELECT * FROM tallymark_events WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?',
        [from, to, limit ?? 500_000],
      )
      return rows.reverse().map(fromRow)
    },
    async prune(before) {
      await ensure()
      if (!pg) return run('DELETE FROM tallymark_events WHERE ts < ?', [before])
      // Row counts differ across Postgres clients; counting via RETURNING works on all.
      const rows = await all<{ n: number | string }>(
        'WITH d AS (DELETE FROM tallymark_events WHERE ts < ? RETURNING 1) SELECT COUNT(*) AS n FROM d',
        [before],
      )
      return Number(rows[0]?.n ?? 0)
    },
  }
}
