import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { checkCommitMessage } from '../scripts/commit-msg'
import type { EventStore, TallymarkEvent, TallymarkOptions } from '../src'
import { batchStore, createTallymark, memoryStore, webhookSink } from '../src'
import { type NodeRequestLike, nodeHandler } from '../src/adapters/node'
import { bunSqliteStore, d1Store, pgStore, redisStore } from '../src/stores'

const UA = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'
const T0 = Date.UTC(2026, 0, 10, 12)

function engine(options: TallymarkOptions = {}) {
  let clock = T0
  const tm = createTallymark({ secret: 's', apiKey: 'k', now: () => clock, ...options })
  const hit = (path: string, extra: { name?: string; ip?: string; referrer?: string } = {}) => {
    clock += 1000
    return tm.track({ url: `https://a.com${path}`, ip: '1.1.1.1', userAgent: UA, ...extra })
  }
  const get = (path: string) =>
    tm.handle(new Request(`https://x${path}`, { headers: { authorization: 'Bearer k' } }))
  const collect = (body: unknown, headers: Record<string, string> = {}) =>
    tm.handle(
      new Request('https://x/collect', {
        method: 'POST',
        headers: { 'user-agent': UA, ...headers },
        body: JSON.stringify(body),
      }),
    )
  return { tm, hit, get, collect }
}

/** Counts writes so a test can tell a batch from one insert per hit. */
function spyStore(inner: EventStore = memoryStore()) {
  const batches: number[] = []
  const store: EventStore = {
    ...inner,
    insert: async (e) => {
      batches.push(1)
      await inner.insert(e)
    },
    insertMany: async (events) => {
      batches.push(events.length)
      for (const e of events) await inner.insert(e)
    },
  }
  return { store, batches }
}

describe('batching', () => {
  test('hits that arrive together share one write, split at maxSize', async () => {
    const { store, batches } = spyStore()
    const { tm, hit } = engine({ store: batchStore(store, { maxSize: 4, maxWaitMs: 100 }) })
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => hit(`/p${i}`)))
    expect(results.every((r) => r.ok)).toBe(true)
    expect(batches).toEqual([4, 4, 2])
    expect((await tm.summary('24h')).pageviews).toBe(10)
  })

  test('a hit is not reported as stored until it is', async () => {
    const failing: EventStore = {
      insert: async () => {
        throw new Error('down')
      },
      list: async () => [],
    }
    const { hit } = engine({ store: batchStore(failing, { maxWaitMs: 1 }) })
    expect(await hit('/')).toEqual({ ok: false, reason: 'storage' })
  })

  test('a store that throws synchronously fails the hit instead of hanging it', async () => {
    const broken: EventStore = {
      insert: () => {
        throw new Error('sync')
      },
      list: async () => [],
    }
    const { hit } = engine({ store: batchStore(broken, { maxWaitMs: 1 }) })
    expect(await hit('/')).toEqual({ ok: false, reason: 'storage' })
  })

  test('one bad row does not take the rest of its batch down', async () => {
    const inner = memoryStore()
    const bad = (e: TallymarkEvent) => e.path === '/bad'
    const store: EventStore = {
      ...inner,
      insert: async (e) => {
        if (bad(e)) throw new Error('rejected')
        await inner.insert(e)
      },
      insertMany: async (events) => {
        if (events.some(bad)) throw new Error('rejected')
        for (const e of events) await inner.insert(e)
      },
    }
    const { hit } = engine({ store: batchStore(store, { maxWaitMs: 1 }) })
    const results = await Promise.all([hit('/a'), hit('/bad'), hit('/c')])
    expect(results.map((r) => r.ok)).toEqual([true, false, true])
  })

  test('import writes in bulk', async () => {
    const source = engine()
    for (let i = 0; i < 3; i++) await source.hit(`/p${i}`)
    const { store, batches } = spyStore()
    const target = engine({ store })
    expect(await target.tm.import(await source.tm.export())).toEqual({ imported: 3, skipped: 0 })
    expect(batches).toEqual([3])
  })

  const d1 = () => {
    const db = new Database(':memory:')
    return d1Store({
      prepare: (sql) => ({
        bind: (...values) => {
          // The limit D1 enforces.
          if (values.length > 100) throw new Error('too many SQL variables')
          return {
            run: async () => ({
              meta: { changes: db.prepare(sql).run(...(values as [])).changes },
            }),
            all: async () => ({ results: db.prepare(sql).all(...(values as [])) }),
          }
        },
      }),
    })
  }
  const stores: [string, () => EventStore][] = [
    ['sqlite', () => bunSqliteStore(new Database(':memory:'))],
    ['d1', d1],
    ['postgres', () => pgStore(new PGlite())],
  ]
  for (const [name, make] of stores) {
    test(`${name}: a large bulk insert keeps every row once`, async () => {
      const source = engine()
      for (let i = 0; i < 80; i++) await source.hit(`/p${i}`)
      const events = await source.tm.events('24h')
      const store = make()
      await store.insertMany!([...events, events[0]!])
      expect(await store.list({ from: 0, to: T0 * 2 })).toEqual(events)
    })
  }

  test('a NUL byte is stripped instead of failing the write on PostgreSQL', async () => {
    const { tm } = engine({ store: pgStore(new PGlite()) })
    const r = await tm.track({
      name: 'sig\u0000nup',
      url: 'https://a.com/?utm_source=a%00b',
      props: { 'k\u0000': 'v\u0000' },
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect([r.event.name, r.event.utm.source]).toEqual(['signup', 'ab'])
  })
})

describe('bots', () => {
  test.each([
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
    'Mozilla/5.0 (compatible; Mediapartners-Google/2.1)',
    'Mozilla/5.0 AppleWebKit/537.36 (compatible; ChatGPT-User/1.0)',
    'PostmanRuntime/7.40.0',
    'Python/3.12 aiohttp/3.9.5',
    'WhatsApp/2.23.20.0 A',
  ])('%s is not a visitor', async (userAgent) => {
    const { tm } = engine()
    expect(await tm.track({ url: '/', userAgent })).toEqual({ ok: false, reason: 'bot' })
  })

  test('blockedUserAgents, headless client hints and onIgnored', async () => {
    const dropped: string[] = []
    const { collect } = engine({
      blockedUserAgents: ['MyCheck'],
      onIgnored: (reason) => dropped.push(reason),
    })
    await collect({ url: 'https://a.com/' }, { 'user-agent': `${UA} mycheck/1` })
    await collect({ url: 'https://a.com/' }, { 'sec-ch-ua': '"HeadlessChrome";v="130"' })
    await collect({ url: 'https://a.com/' }, { dnt: '1' })
    await collect({ url: 'https://a.com/' })
    expect(dropped).toEqual(['bot', 'bot', 'dnt'])
  })

  test('a throwing onIgnored does not break the response', async () => {
    const { collect } = engine({
      onIgnored: () => {
        throw new Error('logger')
      },
    })
    expect((await collect({ url: 'https://a.com/' }, { dnt: '1' })).status).toBe(202)
  })
})

describe('web vitals', () => {
  test('p75 and rating, without inflating any traffic number', async () => {
    const { tm, hit, get, collect } = engine()
    await hit('/')
    const before = await tm.summary('24h')
    for (const lcp of [1000, 2000, 3000, 9000]) {
      await collect({ name: 'web-vitals', url: 'https://a.com/', props: { lcp, cls: 0.05, x: 1 } })
    }
    const after = await tm.summary('24h')
    expect({ ...after, range: null }).toEqual({ ...before, range: null })
    expect((await tm.realtime()).visitors).toBe(1)
    expect((await tm.timeseries('24h')).reduce((n, p) => n + p.events, 0)).toBe(0)
    expect(await tm.top('event', '24h')).toEqual([])
    const body = (await (await get('/api/vitals?range=24h')).json()) as { data: unknown }
    expect(body.data).toEqual({
      lcp: { p75: 3000, rating: 'needs-improvement', samples: 4 },
      cls: { p75: 0.05, rating: 'good', samples: 4 },
      inp: null,
      fcp: null,
      ttfb: null,
    })
  })

  test('a report with no usable metric is invalid, and backups keep vitals', async () => {
    const { tm, collect } = engine()
    const bad = await collect({ name: 'web-vitals', url: 'https://a.com/', props: { lcp: -1 } })
    expect(bad.status).toBe(422)
    await collect({ name: 'web-vitals', url: 'https://a.com/', props: { ttfb: 120 } })
    expect(await engine().tm.import(await tm.export())).toEqual({ imported: 1, skipped: 0 })
  })
})

describe('goals and channels', () => {
  test('conversions, rate and revenue per goal', async () => {
    const { tm, hit, get } = engine()
    await hit('/', { ip: '1.1.1.1' })
    await hit('/', { ip: '2.2.2.2' })
    await tm.track({
      url: 'https://a.com/',
      name: 'Buy',
      value: 5,
      ip: '1.1.1.1',
      userAgent: UA,
      ts: T0,
    })
    const body = (await (await get('/api/goals?goals=event:Buy,/nope')).json()) as { data: unknown }
    expect(body.data).toEqual([
      { label: 'event:Buy', visitors: 1, conversions: 1, rate: 0.5, revenue: 5 },
      { label: '/nope', visitors: 0, conversions: 0, rate: 0, revenue: 0 },
    ])
    expect((await get('/api/goals')).status).toBe(400)
  })

  test('AI assistants are their own channel, by referrer or by tag', async () => {
    const { tm, hit } = engine()
    await hit('/', { ip: '1', referrer: 'https://gemini.google.com/app' })
    await hit('/?utm_source=chatgpt.com', { ip: '2' })
    await hit('/', { ip: '3', referrer: 'https://www.google.com/' })
    expect((await tm.top('channel', '24h')).map((r) => [r.key, r.count])).toEqual([
      ['AI', 2],
      ['Organic Search', 1],
    ])
  })
})

describe('regressions', () => {
  test('export and events return what was stored, while filters still see the source', async () => {
    const { tm, hit } = engine()
    await hit('/', { referrer: 'https://google.com/' })
    await hit('/next')
    const stored = await tm.store.list({ from: 0, to: T0 * 2 })
    expect(await tm.events('24h')).toEqual(stored)
    expect(
      (await tm.export('24h'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l)),
    ).toEqual(stored)
    expect(await tm.events('24h', { channel: 'Organic Search' })).toEqual(stored)
  })

  test('an inherited object property is not a custom property', async () => {
    const { tm, hit } = engine()
    await hit('/', { name: 'x' })
    expect(await tm.top('prop:constructor', '24h')).toEqual([])
  })

  test('realtime honours filters', async () => {
    const { hit, get } = engine()
    await hit('/a', { ip: '1' })
    await hit('/b', { ip: '2' })
    const body = (await (await get('/api/realtime?path=/a')).json()) as {
      data: { visitors: number }
    }
    expect(body.data.visitors).toBe(1)
  })

  const nodeCall = async (req: Partial<NodeRequestLike>, chunks: () => AsyncGenerator<string>) => {
    const res = { statusCode: 0, setHeader() {}, end() {} }
    await nodeHandler(engine().tm)(
      { headers: {}, url: '/health', [Symbol.asyncIterator]: chunks, ...req } as NodeRequestLike,
      res,
    )
    return res.statusCode
  }

  test('node: a malformed Host header is served, not thrown', async () => {
    const none = async function* () {}
    expect(await nodeCall({ method: 'GET', headers: { host: 'a b' } }, none)).toBe(200)
  })

  test('node: an aborted upload answers 400 instead of rejecting', async () => {
    const aborted = async function* (): AsyncGenerator<string> {
      yield '{'
      throw new Error('aborted')
    }
    expect(await nodeCall({ method: 'POST', url: '/collect' }, aborted)).toBe(400)
  })
})

describe('request handling', () => {
  const request = (headers: Record<string, string>) =>
    new Request('https://a.com/', { headers: { 'user-agent': UA, ...headers } })

  test.each([
    { 'sec-purpose': 'prefetch;prerender' },
    { purpose: 'prefetch' },
    { 'next-router-prefetch': '1' },
  ] as Record<string, string>[])('trackRequest skips a prefetch: %o', async (headers) => {
    expect(await engine().tm.trackRequest(request(headers))).toEqual({
      ok: false,
      reason: 'prefetch',
    })
  })

  test('HEAD works for the script', async () => {
    const r = await engine().tm.handle(new Request('https://x/script.js', { method: 'HEAD' }))
    expect([r.status, await r.text()]).toEqual([200, ''])
  })

  test.each(['stats', '/stats', '/stats/'])('basePath %s mounts at /stats', async (basePath) => {
    const { tm } = engine({ basePath })
    expect((await tm.handle(new Request('https://x/stats/health'))).status).toBe(200)
  })

  test('allowedOrigins ignores case and a trailing slash', async () => {
    const { collect } = engine({ allowedOrigins: ['https://A.com/'] })
    const r = await collect({ url: 'https://a.com/' }, { origin: 'https://a.com' })
    expect(r.headers.get('access-control-allow-origin')).toBe('https://a.com')
    expect(r.status).toBe(202)
  })

  test('excludeIps matches an IPv4-mapped address', async () => {
    const { tm } = engine({ excludeIps: ['1.2.3.4'] })
    expect(await tm.track({ url: '/', ip: '::ffff:1.2.3.4' })).toEqual({
      ok: false,
      reason: 'excluded',
    })
  })

  test('excludePaths drops exact paths and prefixes', async () => {
    const { tm } = engine({ excludePaths: ['/admin*', '/preview'] })
    const results = []
    for (const url of ['/admin/users', '/preview', '/preview/2', '/']) {
      results.push((await tm.track({ url })).ok)
    }
    expect(results).toEqual([false, false, true, true])
  })

  test('onIgnored also hears about refused hits', async () => {
    const dropped: string[] = []
    const { tm, collect } = engine({ onIgnored: (r) => dropped.push(r) })
    await tm.handle(
      new Request('https://x/collect', {
        method: 'POST',
        headers: { 'user-agent': UA },
        body: 'x',
      }),
    )
    await collect({ url: 'nope' })
    await collect({ url: '/', props: { big: 'x'.repeat(9000) } })
    expect(dropped).toEqual(['invalid', 'invalid', 'too_large'])
  })
})

describe('reports', () => {
  test('filters can exclude and match a prefix, and still narrow their own top list', async () => {
    const { tm, hit, get } = engine()
    await hit('/docs/a')
    await hit('/docs/b')
    await hit('/pricing')
    expect((await tm.summary('24h', { path: '/docs/*' })).pageviews).toBe(2)
    expect((await tm.summary('24h', { path: '!/docs/*' })).pageviews).toBe(1)
    expect((await tm.summary('24h', { country: '!US' })).pageviews).toBe(3)
    const keys = async (query: string) => {
      const body = (await (await get(`/api/top?by=path&${query}`)).json()) as {
        data: { key: string }[]
      }
      return body.data.map((r) => r.key)
    }
    expect(await keys('path=/docs/*')).toEqual(['/docs/a', '/docs/b'])
    expect(await keys('path=/pricing')).toHaveLength(3)
  })

  test('overview agrees with the separate reports from one read', async () => {
    let reads = 0
    const inner = memoryStore()
    const { tm, hit, get } = engine({
      store: {
        ...inner,
        list: (q) => {
          reads++
          return inner.list(q)
        },
      },
    })
    await hit('/', { referrer: 'https://google.com/' })
    await hit('/b', { name: 'Signup' })
    const o = await tm.overview('24h')
    expect(reads).toBe(1)
    expect(o.summary).toEqual(await tm.summary('24h'))
    expect(o.timeseries).toEqual(await tm.timeseries('24h'))
    expect(o.pages).toEqual(await tm.top('path', '24h'))
    expect(o.channels).toEqual(await tm.top('channel', '24h'))
    expect(o.events).toEqual(await tm.top('event', '24h'))
    expect((await get('/api/overview?range=24h&limit=1&interval=day')).status).toBe(200)
  })

  test('a report that cannot read every event says so', async () => {
    const source = engine()
    await source.hit('/')
    const [event] = await source.tm.events('24h')
    const full = (n: number): EventStore => ({
      insert: async () => {},
      list: async () => new Array(n).fill(event),
    })
    expect((await engine({ store: full(500_001) }).tm.summary('24h')).truncated).toBe(true)
    expect((await engine({ store: full(1) }).tm.summary('24h')).truncated).toBeUndefined()
  }, 30_000)

  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile/15E148 Instagram 300.0', 'Instagram'],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile [FB_IAB/FB4A;FBAV/450.0;]', 'Facebook'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Vivaldi/7.0', 'Vivaldi'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 YaBrowser/24.1 Safari/537.36', 'Yandex'],
  ])('%s is %s', async (userAgent, browser) => {
    const r = await engine().tm.track({ url: '/', userAgent })
    expect(r.ok && r.event.browser).toBe(browser)
  })
})

describe('audit regressions', () => {
  const MIN = 60_000
  const google = 'https://www.google.com/'
  const channels = async (tm: ReturnType<typeof engine>['tm']) =>
    (await tm.top('channel', '24h')).map((r) => [r.key, r.count])
  const at = (minutes: number, url: string, extra: object = {}) => ({
    url: `https://a.com${url}`,
    ip: '1.1.1.1',
    userAgent: UA,
    ts: T0 - 60 * MIN + minutes * MIN,
    ...extra,
  })

  test('a beacon does not replace the source of the visit', async () => {
    const { tm } = engine()
    await tm.track(at(0, '/?utm_source=x', { referrer: google }))
    await tm.track(at(1, '/?utm_source=x', { name: 'engagement', duration: 1000 }))
    await tm.track(at(2, '/next'))
    expect(await channels(tm)).toEqual([['Organic Search', 2]])
  })

  test('a long read keeps its source', async () => {
    const { tm } = engine()
    await tm.track(at(0, '/', { referrer: google }))
    await tm.track(at(40, '/', { name: 'engagement', duration: 40 * MIN }))
    await tm.track(at(41, '/next'))
    expect(await channels(tm)).toEqual([['Organic Search', 2]])
  })

  test('a vitals report does not bridge two visits', async () => {
    const { tm } = engine()
    await tm.track(at(0, '/', { referrer: google }))
    await tm.track(at(25, '/', { name: 'web-vitals', props: { lcp: 1 } }))
    await tm.track(at(50, '/again'))
    expect(await channels(tm)).toEqual([
      ['Direct', 1],
      ['Organic Search', 1],
    ])
  })

  test('realtime filtered by source sees visits that began before the window', async () => {
    const { tm } = engine()
    await tm.track(at(50, '/', { referrer: google }))
    await tm.track(at(59, '/next'))
    expect((await tm.realtime(5, { channel: 'Organic Search' })).visitors).toBe(1)
  })

  test('path patterns are written the way paths are stored', async () => {
    const { tm, hit } = engine({ excludePaths: ['/preview/'] })
    await hit('/café')
    expect((await hit('/preview')).ok).toBe(false)
    expect((await tm.summary('24h', { path: '/café/' })).pageviews).toBe(1)
    expect((await tm.summary('24h', { path: '!/café' })).pageviews).toBe(0)
    expect((await tm.goals([{ path: '/caf*' }], '24h'))[0]!.conversions).toBe(1)
    expect((await tm.funnel([{ path: '/café' }], '24h'))[0]!.visitors).toBe(1)
  })

  test('timestamps are whole and representable, even on PostgreSQL', async () => {
    const { tm, get } = engine({ store: pgStore(new PGlite()) })
    const r = await tm.track({ url: '/', ts: T0 + 0.5 })
    expect(r.ok && r.event.ts).toBe(T0)
    expect(await tm.track({ url: '/', ts: 9e15 })).toEqual({ ok: false, reason: 'invalid' })
    expect((await get('/api/summary?from=0&to=99999999999999999999')).status).toBe(400)
    await tm.realtime(0.0001234)
    const [event] = await tm.events({ from: 0, to: T0 + MIN })
    const lines = [
      { ...event, id: 'float', ts: T0 + 1.5 },
      { ...event, id: 'huge', ts: 1e18 },
      { ...event, id: 'nested', props: { a: {} } },
      { ...event, id: 'nul', path: '/\u0000' },
    ]
    const result = await tm.import(lines.map((l) => JSON.stringify(l)).join('\n'))
    expect(result).toEqual({ imported: 1, skipped: 3 })
  })

  test('importing into a store that is down is an error, not a skipped file', async () => {
    const source = engine()
    await source.hit('/')
    const down: EventStore = {
      insert: async () => {
        throw new Error('down')
      },
      list: async () => [],
    }
    await expect(engine({ store: down }).tm.import(await source.tm.export())).rejects.toThrow(
      'down',
    )
  })

  test('a list containing * allows every origin', async () => {
    const { collect } = engine({ allowedOrigins: ['*'] })
    const r = await collect({ url: 'https://a.com/' }, { origin: 'https://b.com' })
    expect(r.status).toBe(202)
  })

  test('redis shows one event even if it was restored with another key order', async () => {
    const members: string[] = []
    const store = redisStore({
      zadd: async (_k, _s, m) => members.push(m),
      zrangeByScoreRev: async () => members,
      zremBelow: async () => 0,
    })
    const { tm, hit } = engine({ store })
    await hit('/')
    const reordered = Object.fromEntries(Object.entries(JSON.parse(members[0]!)).reverse())
    members.push(JSON.stringify(reordered))
    expect((await tm.summary('24h')).pageviews).toBe(1)
  })

  test('a failing batch is retried together, not one timeout at a time', async () => {
    let running = 0
    let most = 0
    const slow: EventStore = {
      insert: async () => {
        most = Math.max(most, ++running)
        await Bun.sleep(5)
        running--
        throw new Error('down')
      },
      list: async () => [],
    }
    const { hit } = engine({ store: batchStore(slow, { maxWaitMs: 100 }) })
    await Promise.all([hit('/a'), hit('/b'), hit('/c')])
    expect(most).toBe(3)
  })

  test('node: HTTP/2 pseudo-headers are skipped and only imports may be large', async () => {
    const call = async (url: string, headers: Record<string, string>, size: number) => {
      const res = { statusCode: 0, setHeader() {}, end() {} }
      await nodeHandler(engine().tm)(
        {
          method: size ? 'POST' : 'GET',
          url,
          headers,
          async *[Symbol.asyncIterator]() {
            if (size) yield new Uint8Array(size)
          },
        },
        res,
      )
      return res.statusCode
    }
    expect(await call('/health', { ':method': 'GET', ':path': '/health' }, 0)).toBe(200)
    expect(await call('/collect', {}, 70_000)).toBe(413)
    expect(await call('/api/import', {}, 70_000)).toBe(401)
  })

  test.each([408, 429])('a webhook answering %i is retried', async (status) => {
    let calls = 0
    const send = webhookSink({
      url: 'https://hooks.example',
      fetch: (async () => new Response('x', { status: ++calls === 1 ? status : 200 })) as never,
    })
    const r = await engine().tm.track({ url: '/' })
    if (r.ok) await send(r.event)
    expect(calls).toBe(2)
  })

  test('other bots and a trailing-dot hostname', async () => {
    const { tm } = engine()
    expect((await tm.track({ url: '/', userAgent: 'Java-http-client/17.0.1' })).ok).toBe(false)
    const r = await tm.track({ url: 'https://www.a.com./' })
    expect(r.ok && r.event.hostname).toBe('a.com')
  })

  test('git commit -v is accepted', () => {
    const message =
      'fix: a thing\n# ------------------------ >8 ------------------------\ndiff --git a b\n+x'
    expect(checkCommitMessage(message)).toBeUndefined()
  })
})

test('redis bulk writes are split into requests of 100', async () => {
  const sizes: number[] = []
  const store = redisStore({
    zadd: async () => 1,
    zaddMany: async (_key, entries) => sizes.push(entries.length),
    zrangeByScoreRev: async () => [],
    zremBelow: async () => 0,
  })
  const r = await engine().tm.track({ url: '/' })
  if (r.ok) await store.insertMany!(Array.from({ length: 250 }, () => r.event))
  expect(sizes).toEqual([100, 100, 50])
})

describe('known issues, closed', () => {
  const MIN = 60_000

  test('a visit that began before the range keeps its source', async () => {
    const { tm } = engine()
    const at = (minutesAgo: number, url: string, referrer?: string) =>
      tm.track({ url, referrer, ip: '1', userAgent: UA, ts: T0 - minutesAgo * MIN })
    await at(75, '/', 'https://www.google.com/')
    await at(55, '/two')
    await at(40, '/three')
    const hour = { from: T0 - 60 * MIN, to: T0 }
    expect((await tm.top('channel', hour)).map((r) => [r.key, r.count])).toEqual([
      ['Organic Search', 2],
    ])
    expect((await tm.summary(hour, { channel: 'Organic Search' })).pageviews).toBe(2)
    expect((await tm.sessions(hour))[0]!.channel).toBe('Organic Search')
    expect((await tm.overview(hour)).channels[0]!.key).toBe('Organic Search')
  })

  test('maxReportEvents is honoured and every report that drops rows says so', async () => {
    const seen: number[] = []
    const { tm, hit } = engine({ maxReportEvents: 2, onTruncated: (i) => seen.push(i.limit) })
    for (const p of ['/a', '/b', '/c']) await hit(p)
    expect((await tm.top('path', '1h')).map((r) => r.key)).toEqual(['/b', '/c'])
    expect(seen).toEqual([2])
  })

  test.each([
    'Mozilla/5.0 (Linux; Android 14; Abbott Libre) Chrome/130.0',
    'Mozilla/5.0 (Linux; Android 13; CUBOT P80) Chrome/130.0',
  ])('%s is a person', async (userAgent) => {
    expect((await engine().tm.track({ url: '/', userAgent })).ok).toBe(true)
  })

  test.each([
    'Googlebot/2.1 (+http://www.google.com/bot.html)',
    'Twitterbot/1.0',
    'Slackbot-LinkExpanding 1.0',
    'meta-externalagent/1.1',
    'Mozilla/5.0 (compatible; botify)',
  ])('%s is a bot', async (userAgent) => {
    expect((await engine().tm.track({ url: '/', userAgent })).ok).toBe(false)
  })

  test('time on page survives an hour or screen filter', async () => {
    const { tm } = engine()
    const base = { url: '/read', ip: '1', userAgent: UA }
    const start = Date.UTC(2026, 0, 10, 10, 59)
    await tm.track({ ...base, ts: start, screenWidth: 400 })
    await tm.track({
      ...base,
      ts: start + 2 * MIN,
      screenWidth: 1600,
      name: 'engagement',
      duration: 90_000,
    })
    for (const filters of [{ hour: '10' }, { screen: 'mobile' }]) {
      expect((await tm.summary('24h', filters)).avgTimeOnPageSeconds).toBe(90)
    }
  })

  test('the React component passes hash and vitals to the script tag', async () => {
    const code = `
      Bun.plugin({ name: 'react', setup(b) {
        b.module('react', () => ({ exports: { useEffect: (f) => f() }, loader: 'object' }))
      } })
      const tag = { dataset: {} }
      globalThis.document = { querySelector: () => null, createElement: () => tag, head: { append() {} } }
      const { Analytics } = await import('./src/adapters/react.tsx')
      Analytics({ api: '/a', hash: true, vitals: true })
      console.log(JSON.stringify(tag.dataset))
    `
    const proc = Bun.spawn(['bun', '-e', code], { cwd: `${import.meta.dir}/..`, stdout: 'pipe' })
    expect(JSON.parse(await new Response(proc.stdout).text())).toMatchObject({
      hash: 'true',
      vitals: 'true',
      api: '/a',
    })
  })
})

describe('new reports and rules', () => {
  const MIN = 60_000
  const json = async (r: Response) => ((await r.json()) as { data: any }).data

  test('a list filter matches any value, with exclusions', async () => {
    const { tm, hit, get } = engine()
    for (const p of ['/a', '/b', '/c']) await hit(p)
    expect((await tm.summary('24h', { path: ['/a', '/b'] })).pageviews).toBe(2)
    expect((await tm.summary('24h', { path: ['!/a', '!/b'] })).pageviews).toBe(1)
    expect((await tm.summary('24h', { path: [] })).pageviews).toBe(3)
    expect((await json(await get('/api/summary?path=/a&path=/c'))).pageviews).toBe(2)
    expect(await json(await get('/api/top?by=path&path=/a&path=/c'))).toHaveLength(2)
  })

  test('top rows compared with the period before', async () => {
    const { tm, get } = engine()
    const at = (url: string, minutesAgo: number) => tm.track({ url, ts: T0 - minutesAgo * MIN })
    await at('/a', 90)
    for (const m of [30, 20]) await at('/a', m)
    await at('/new', 10)
    const range = { from: T0 - 60 * MIN, to: T0 }
    const rows = await tm.compareTop('path', range)
    expect(rows.map((r) => [r.key, r.count, r.previous, r.change])).toEqual([
      ['/a', 2, 1, 1],
      ['/new', 1, 0, null],
    ])
    const http = await json(
      await get(`/api/top?by=path&compare=true&from=${range.from}&to=${range.to}`),
    )
    expect(http).toEqual(rows)
  })

  test('a time series per key, vitals per key and property discovery', async () => {
    const { tm, hit, get } = engine()
    await hit('/', { referrer: 'https://google.com/' })
    await hit('/', { ip: '2' })
    await tm.track({ url: '/slow', name: 'web-vitals', props: { lcp: 9000 } })
    await tm.track({ url: '/fast', name: 'web-vitals', props: { lcp: 100 } })
    await tm.track({ url: '/', name: 'Buy', props: { plan: 'pro' } })
    await tm.track({ url: '/', name: 'Buy', props: { plan: 'pro', seats: 2 } })

    const trends = await json(await get('/api/timeseries?by=channel&range=24h'))
    expect(trends.map((t: any) => t.key).sort()).toEqual(['Direct', 'Organic Search'])
    expect(trends[0].points.reduce((n: number, p: any) => n + p.pageviews, 0)).toBe(1)

    const slow = await json(await get('/api/vitals?by=path'))
    expect(slow.map((r: any) => [r.key, r.vitals.lcp.rating])).toEqual([
      ['/fast', 'good'],
      ['/slow', 'poor'],
    ])

    expect(await json(await get('/api/properties'))).toEqual([
      { name: 'plan', events: 2, values: [{ key: 'pro', count: 2 }] },
      { name: 'seats', events: 1, values: [{ key: '2', count: 1 }] },
    ])
    expect((await get('/api/vitals?by=nope')).status).toBe(400)
    expect((await get('/api/timeseries?by=nope')).status).toBe(400)
  })

  test.each([
    ['10.0.0.0/8', '10.200.1.1', true],
    ['10.0.0.0/8', '11.0.0.1', false],
    ['192.168.1.7', '::ffff:192.168.1.7', true],
    ['2001:db8::/32', '2001:db8:ffff::1', true],
    ['2001:db8::/32', '2001:db9::1', false],
    ['2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', true],
    ['0.0.0.0/0', '8.8.8.8', true],
    ['0.0.0.0/0', '::1', false],
    ['10.0.0.0/8', 'not-an-ip', false],
  ])('excludeIps %s against %s', async (rule, ip, excluded) => {
    const r = await engine({ excludeIps: [rule] }).tm.track({ url: '/', ip })
    expect(r.ok).toBe(!excluded)
  })

  test('a malformed range is a configuration error', () => {
    for (const rule of ['10.0.0.0/33', 'nope/8', '10.0.0.0/', '1.2.3.4/x']) {
      expect(() => createTallymark({ excludeIps: [rule] })).toThrow('invalid IP range')
    }
  })

  test('excludeCountries drops a located hit', async () => {
    const { tm } = engine({ excludeCountries: ['de'] })
    expect((await tm.track({ url: '/', country: 'DE' })).ok).toBe(false)
    expect((await tm.track({ url: '/', country: 'FR' })).ok).toBe(true)
    expect((await tm.track({ url: '/' })).ok).toBe(true)
  })
})

describe('second review', () => {
  const MIN = 60_000

  test('a grouped time series keeps exclusions and patterns on its own dimension', async () => {
    const { hit, get } = engine()
    await hit('/a')
    const keys = async (query: string) => {
      const r = await get(`/api/timeseries?by=path&range=1h&${query}`)
      return ((await r.json()) as { data: { key: string }[] }).data.map((t) => t.key)
    }
    expect(await keys('path=!/a')).toEqual([])
    expect(await keys('path=/a')).toEqual(['/a'])
  })

  test.each([Infinity, Number.NaN])('maxReportEvents %p works on SQL', async (max) => {
    const store = bunSqliteStore(new Database(':memory:'))
    const { tm, hit } = engine({ store, maxReportEvents: max })
    await hit('/')
    expect((await tm.summary('1h')).pageviews).toBe(1)
  })

  test('dropping only rows from before the range is not truncation', async () => {
    const { tm } = engine({ maxReportEvents: 3 })
    for (const ago of [100, 90, 50, 40, 30]) {
      await tm.track({ url: '/', ts: T0 - ago * MIN })
    }
    const r = await tm.summary({ from: T0 - 60 * MIN, to: T0 }, { channel: 'Direct' })
    expect([r.pageviews, r.truncated]).toEqual([3, undefined])
  })

  test('IP rules are read strictly', async () => {
    expect(() => createTallymark({ excludeIps: ['10.0.0.0/8/9'] })).toThrow('invalid IP range')
    expect(() => createTallymark({ excludeIps: ['::ffff:10.0.0.0/8'] })).toThrow('invalid IP range')
    for (const rule of ['::ffff:10.0.0.0/104', ' 10.1.1.1 ']) {
      const r = await engine({ excludeIps: [rule] }).tm.track({ url: '/', ip: '10.1.1.1' })
      expect(r.ok).toBe(false)
    }
  })
})
