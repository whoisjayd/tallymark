/**
 * How long do reports take? `bun run bench [events...]`, e.g. `bun run bench 10000 100000`.
 * Seeds an in-memory SQLite database with traffic spread over 30 days, then times each report.
 */
import { Database } from 'bun:sqlite'
import { createTallymark } from '../src/index.js'
import { bunSqliteStore } from '../src/stores/index.js'
import type { TallymarkEvent } from '../src/types.js'

const NOW = Date.UTC(2026, 0, 31)
const SPAN = 30 * 86_400_000
const sizes = process.argv.slice(2).map(Number)

const pick = <T>(list: T[], n: number) => list[n % list.length]!

function event(n: number, total: number): TallymarkEvent {
  const ts = NOW - SPAN + Math.floor((n / total) * SPAN)
  return {
    id: `e${n}`,
    type: n % 10 === 9 ? 'event' : 'pageview',
    name: n % 10 === 9 ? 'Signup' : 'pageview',
    ts,
    // About four hits per visitor per day.
    visitor: `${Math.floor(ts / 86_400_000)}-${Math.floor(n / 4)}`,
    hostname: 'example.com',
    path: `/page-${(n * 7) % 200}`,
    referrer: null,
    referrerHost: pick([null, null, 'google.com', 'news.ycombinator.com', 't.co'], n),
    utm: { source: null, medium: null, campaign: null, term: null, content: null },
    browser: pick(['Chrome', 'Safari', 'Firefox'], n),
    browserVersion: '130',
    os: pick(['Windows', 'macOS', 'iOS', 'Android'], n),
    osVersion: null,
    device: pick(['desktop', 'mobile', 'tablet'], n),
    screen: pick(['mobile', 'laptop', 'desktop'], n),
    country: pick(['US', 'DE', 'IN', 'BR', 'FR', 'GB'], n),
    region: null,
    city: null,
    timezone: null,
    language: 'en-US',
    props: n % 10 === 9 ? { plan: pick(['free', 'pro'], n) } : {},
    value: null,
    duration: null,
    scroll: null,
  }
}

const time = async (run: () => Promise<unknown>) => {
  const start = performance.now()
  await run()
  return `${Math.round(performance.now() - start)} ms`
}

for (const total of sizes.length ? sizes : [10_000, 100_000, 500_000]) {
  const store = bunSqliteStore(new Database(':memory:'))
  for (let n = 0; n < total; n += 5000) {
    await store.insertMany!(
      Array.from({ length: Math.min(5000, total - n) }, (_, i) => event(n + i, total)),
    )
  }
  const tm = createTallymark({ store, now: () => NOW })
  const range = '30d'
  console.log(`\n${total.toLocaleString('en-US')} events, 30 day range`)
  console.table({
    'read from the store': await time(() => store.list({ from: 0, to: NOW, limit: total })),
    summary: await time(() => tm.summary(range)),
    'summary, filtered': await time(() => tm.summary(range, { country: 'DE' })),
    'top pages': await time(() => tm.top('path', range)),
    'top channels': await time(() => tm.top('channel', range)),
    overview: await time(() => tm.overview(range)),
    'summary, last 24h': await time(() => tm.summary('24h')),
  })
}
