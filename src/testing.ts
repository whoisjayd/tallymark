import type { EventStore, TallymarkEvent } from './types.js'

const T0 = Date.UTC(2026, 0, 10, 12)
const ALL = { from: 0, to: Number.MAX_SAFE_INTEGER }

const event = (n: number, over: Partial<TallymarkEvent> = {}): TallymarkEvent => ({
  id: `contract-${n}`,
  type: 'pageview',
  name: 'pageview',
  ts: T0 + n * 1000,
  visitor: `v${n % 3}`,
  hostname: 'example.com',
  path: `/p${n}`,
  referrer: null,
  referrerHost: null,
  utm: { source: null, medium: null, campaign: null, term: null, content: null },
  browser: 'Chrome',
  browserVersion: '130',
  os: 'Windows',
  osVersion: null,
  device: 'desktop',
  screen: null,
  country: 'US',
  region: null,
  city: null,
  timezone: null,
  language: null,
  props: {},
  value: null,
  duration: null,
  scroll: null,
  ...over,
})

/** Key order must not matter: a database may return columns or JSON keys in any order. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  )

function same(actual: unknown, expected: unknown, rule: string): void {
  if (canonical(actual) === canonical(expected)) return
  throw new Error(
    `store contract: ${rule}\n  expected ${canonical(expected)}\n  received ${canonical(actual)}`,
  )
}

const ids = (events: TallymarkEvent[]) => events.map((e) => Number(e.id.split('-')[1]))

/**
 * Check that your own `EventStore` behaves like the built-in ones. Works with any test
 * runner: it resolves when the store passes and throws, naming the broken rule, when not.
 * `make` must return an **empty** store each time it is called.
 *
 *   test('my store', () => checkStore(() => myStore(freshDatabase())))
 */
export async function checkStore(make: () => EventStore | Promise<EventStore>): Promise<void> {
  let store = await make()
  same(await store.list(ALL), [], 'a new store is empty')
  for (const n of [3, 1, 2, 0, 4]) await store.insert(event(n))
  same(ids(await store.list(ALL)), [0, 1, 2, 3, 4], 'list returns the oldest first')
  same(
    ids(await store.list({ from: T0 + 1000, to: T0 + 4000 })),
    [1, 2, 3],
    'list includes `from` and excludes `to`',
  )
  same(ids(await store.list({ ...ALL, limit: 2 })), [3, 4], '`limit` keeps the newest rows')
  await store.insert(event(4))
  same(ids(await store.list(ALL)), [0, 1, 2, 3, 4], 'inserting an id again adds nothing')

  if (store.insertMany) {
    await store.insertMany([event(4), event(5), event(6)])
    same(ids(await store.list(ALL)), [0, 1, 2, 3, 4, 5, 6], '`insertMany` skips known ids')
  }

  if (store.prune) {
    const before = (await store.list(ALL)).length
    same(await store.prune(T0 + 2000), 2, '`prune` returns the number removed')
    same((await store.list(ALL)).length, before - 2, '`prune` removes only older rows')
  }

  store = await make()
  const full = event(1, {
    type: 'event',
    name: 'Purchase',
    referrer: 'hn.com/x',
    referrerHost: 'hn.com',
    utm: { source: 'hn', medium: 'post', campaign: 'launch', term: 't', content: 'c' },
    osVersion: '17',
    screen: 'laptop',
    region: 'CA',
    city: "São Paulo '; --",
    timezone: 'Europe/Berlin',
    language: 'de-DE',
    props: { plan: 'pro', n: 3, ok: true },
    value: 49.5,
  })
  const beacon = event(2, {
    type: 'engagement',
    name: 'engagement',
    duration: 31_500,
    scroll: 0,
    value: 0,
  })
  await store.insert(beacon)
  await store.insert(full)
  same(await store.list(ALL), [full, beacon], 'every field survives a round trip')
}
