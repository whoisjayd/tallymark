import { describe, expect, test } from 'bun:test'
import type { EventStore, TallymarkOptions } from '../src'
import { createTallymark, memoryStore } from '../src'
import { netlify } from '../src/adapters/netlify'
import { nodeHandler } from '../src/adapters/node'
import { createClient, TallymarkError } from '../src/client'
import { trimEndSlashes } from '../src/slashes'
import { checkStore } from '../src/testing'

const T0 = Date.UTC(2026, 0, 10, 12)
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'

const make = (options: TallymarkOptions = {}) =>
  createTallymark({ secret: 's', apiKey: 'full', readKey: 'read', now: () => T0, ...options })

const bearer = (key: string) => ({ authorization: `Bearer ${key}` })

describe('readKey', () => {
  const call = (tm: ReturnType<typeof make>, path: string, key: string, method = 'GET') =>
    tm.handle(new Request(`http://x${path}`, { method, headers: bearer(key) }))

  test('reads reports but cannot import', async () => {
    const tm = make()
    expect((await call(tm, '/api/summary', 'read')).status).toBe(200)
    expect((await call(tm, '/api/export.ndjson', 'read')).status).toBe(200)
    expect((await call(tm, '/api/import', 'read', 'POST')).status).toBe(401)
    expect((await call(tm, '/api/import', 'full', 'POST')).status).toBe(200)
    expect((await call(tm, '/api/summary', 'nope')).status).toBe(401)
  })

  test('is enough on its own, and an empty key matches nothing', async () => {
    const only = make({ apiKey: undefined })
    expect((await call(only, '/api/summary', 'read')).status).toBe(200)
    expect((await call(only, '/api/summary', '')).status).toBe(401)
    expect((await call(make({ apiKey: '', readKey: '' }), '/api/summary', '')).status).toBe(401)
  })

  test('an inherited property name is not a route', async () => {
    expect((await call(make(), '/api/constructor', 'read')).status).toBe(404)
  })
})

describe('beforeTrack', () => {
  const hit = { url: 'https://example.com/users/42', ip: '1.1.1.1', userAgent: UA }

  test('rewrites a path and props, cleaned like any other input', async () => {
    const tm = make({
      beforeTrack: (e) => ({
        path: e.path.replace(/\d+$/, ':id?token=secret'),
        props: { ok: 'yes', nested: { a: 1 } as never },
      }),
    })
    const r = await tm.track(hit)
    expect(r.ok && [r.event.path, r.event.props]).toEqual(['/users/:id', { ok: 'yes' }])
  })

  test('drops a hit on false, on a bad path and when it throws', async () => {
    const errors: unknown[] = []
    for (const [beforeTrack, reason] of [
      [() => false as const, 'excluded'],
      [() => ({ path: 5 as never }), 'invalid'],
      [
        () => {
          throw new Error('redaction failed')
        },
        'excluded',
      ],
    ] as const) {
      const tm = make({ beforeTrack, onError: (e) => errors.push(e) })
      expect(await tm.track(hit)).toEqual({ ok: false, reason })
      expect(await tm.events('1h')).toEqual([])
    }
    expect(errors).toHaveLength(1)
  })

  test('cannot change a hit except through what it returns', async () => {
    const tm = make({
      beforeTrack: async (e) => {
        ;(e as { visitor: string }).visitor = 'changed'
        e.props.injected = true
        return undefined
      },
    })
    const r = await tm.track({ ...hit, name: 'Buy' })
    expect(r.ok && r.event.visitor).not.toBe('changed')
    expect(r.ok && r.event.props).toEqual({})
  })

  test('leaves beacon data alone', async () => {
    const tm = make({ beforeTrack: () => ({ props: { x: 1 }, value: 9 }) })
    const r = await tm.track({ ...hit, name: 'engagement', duration: 5000 })
    expect(r.ok && [r.event.props, r.event.value]).toEqual([{}, null])
  })
})

describe('client', () => {
  test('events() with no limit returns what the engine returns', async () => {
    const tm = make({ rateLimit: false })
    for (let i = 0; i < 120; i++) await tm.track({ url: `/${i}`, ts: T0 - 1000 })
    const client = createClient({
      url: 'http://x',
      key: 'read',
      fetch: ((url: string, init: RequestInit) =>
        tm.handle(new Request(url, init))) as typeof fetch,
    })
    expect(await client.events('1h')).toHaveLength((await tm.events('1h')).length)
  })

  async function setup() {
    const tm = make({ basePath: '/stats' })
    const base = { userAgent: UA, ts: T0 - 60_000, ip: '1.1.1.1' }
    await tm.track({ ...base, url: '/', country: 'DE', referrer: 'https://google.com/' })
    await tm.track({ ...base, url: '/pricing', country: 'DE', ts: T0 - 30_000 })
    await tm.track({ ...base, url: '/', ip: '2.2.2.2', country: 'FR' })
    await tm.track({ ...base, url: '/', name: 'Signup', value: 5, props: { plan: 'pro' } })
    await tm.track({ ...base, url: '/', name: 'web-vitals', props: { lcp: 900 } })
    const client = createClient({
      url: 'http://x/stats/',
      key: 'read',
      fetch: ((url: string, init: RequestInit) =>
        tm.handle(new Request(url, init))) as typeof fetch,
    })
    return { tm, client }
  }

  test('answers exactly what the engine answers', async () => {
    const { tm, client } = await setup()
    const steps = [{ path: '/' }, { event: 'Signup' }]
    const range = { from: T0 - 3_600_000, to: T0 }
    const pairs: [Promise<unknown>, Promise<unknown>][] = [
      [client.summary('1h'), tm.summary('1h')],
      [
        client.summary(range, { country: ['DE', 'FR'] }),
        tm.summary(range, { country: ['DE', 'FR'] }),
      ],
      [client.overview('1h', {}, { limit: 1 }), tm.overview('1h', {}, { limit: 1 })],
      [client.compare('1h'), tm.compare('1h')],
      [client.timeseries('24h', {}, 'hour'), tm.timeseries('24h', {}, 'hour')],
      [
        client.trends('country', '1h', {}, { limit: 2 }),
        tm.trends('country', '1h', {}, { limit: 2 }),
      ],
      [client.top('path', '1h', { country: 'DE' }), tm.top('path', '1h', { country: 'DE' })],
      [client.compareTop('path', '1h'), tm.compareTop('path', '1h')],
      [client.funnel(steps, '1h'), tm.funnel(steps, '1h')],
      [client.goals(steps, '1h'), tm.goals(steps, '1h')],
      [client.vitals('1h'), tm.vitals('1h')],
      [client.vitalsBy('path', '1h'), tm.vitalsBy('path', '1h')],
      [client.properties('1h'), tm.properties('1h')],
      [client.sessions('1h', {}, 1), tm.sessions('1h', {}, 1)],
      [client.journeys('1h', {}, { depth: 2 }), tm.journeys('1h', {}, { depth: 2 })],
      [client.realtime(1), tm.realtime(1)],
      [client.events('1h', {}, 2), tm.events('1h', {}, 2)],
      [client.export('1h'), tm.export('1h')],
    ]
    for (const [remote, local] of pairs) expect(await remote).toEqual(await local)
  })

  test('says why a request failed', async () => {
    const { tm } = await setup()
    const send = ((url: string, init: RequestInit) =>
      tm.handle(new Request(url, init))) as typeof fetch
    const wrong = createClient({ url: 'http://x/stats', key: 'nope', fetch: send })
    const error = await wrong.summary().catch((e) => e)
    expect(error).toBeInstanceOf(TallymarkError)
    expect([error.status, error.code]).toEqual([401, 'unauthorized'])
    await expect(wrong.funnel([{ path: '/a,b' }, { path: '/' }])).rejects.toThrow('comma')
  })
})

describe('checkStore', () => {
  test('accepts a correct store', () => checkStore(() => memoryStore()))

  test.each<[string, (s: EventStore) => EventStore, string]>([
    ['order', (s) => ({ ...s, list: async (q) => (await s.list(q)).reverse() }), 'oldest first'],
    ['limit', (s) => ({ ...s, list: (q) => s.list({ from: q.from, to: q.to }) }), 'newest rows'],
    ['prune', (s) => ({ ...s, prune: async () => 0 }), 'number removed'],
  ])('names the broken rule: %s', async (_name, sabotage, rule) => {
    await expect(checkStore(() => sabotage(memoryStore()))).rejects.toThrow(rule)
  })
})

describe('netlify adapter', () => {
  test('takes the IP and location from the context', async () => {
    const tm = make({ trustProxy: false })
    const handler = netlify(tm)
    const response = await handler(
      new Request('http://x/collect', {
        method: 'POST',
        headers: { 'user-agent': UA },
        body: JSON.stringify({ url: 'https://example.com/' }),
      }),
      {
        ip: '9.9.9.9',
        geo: {
          country: { code: 'de' },
          subdivision: { code: 'BE' },
          city: 'Berlin',
          timezone: 'Europe/Berlin',
        },
      },
    )
    expect(response.status).toBe(202)
    const [stored] = await tm.events('1h')
    expect(stored).toMatchObject({ country: 'DE', region: 'BE', city: 'Berlin' })
    expect(JSON.stringify(stored)).not.toContain('9.9.9.9')
  })
})

describe('ipHeader', () => {
  test('only the named header decides the visitor', async () => {
    const tm = make({ ipHeader: 'Fly-Client-IP', trustProxy: false })
    const visit = (headers: Record<string, string>) =>
      tm.handle(
        new Request('http://x/collect', {
          method: 'POST',
          headers: { 'user-agent': UA, ...headers },
          body: JSON.stringify({ url: 'https://example.com/' }),
        }),
      )
    await visit({ 'fly-client-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' })
    await visit({ 'fly-client-ip': '1.1.1.1', 'cf-connecting-ip': '3.3.3.3' })
    await visit({ 'fly-client-ip': '4.4.4.4' })
    expect(new Set((await tm.events('1h')).map((e) => e.visitor)).size).toBe(2)
  })

  test('a header name that is not one is a configuration error', () => {
    expect(() => make({ ipHeader: 'not a header' })).toThrow('invalid ipHeader')
  })
})

describe('ipHeader behind the node adapter', () => {
  test('the socket address does not replace the named header', async () => {
    const tm = make({ ipHeader: 'x-client' })
    const handler = nodeHandler(tm)
    for (const ip of ['1.1.1.1', '2.2.2.2']) {
      const body = JSON.stringify({ url: 'https://example.com/' })
      await handler(
        {
          method: 'POST',
          url: '/collect',
          headers: { host: 'x', 'user-agent': UA, 'x-client': ip },
          socket: { remoteAddress: '10.0.0.1' },
          async *[Symbol.asyncIterator]() {
            yield new TextEncoder().encode(body)
          },
        },
        { statusCode: 0, setHeader() {}, end() {} },
      )
    }
    expect(new Set((await tm.events('1h')).map((e) => e.visitor)).size).toBe(2)
  })
})

describe('trimEndSlashes', () => {
  test.each([
    ['', ''],
    ['///', ''],
    ['/a//', '/a'],
    ['a/b', 'a/b'],
  ])('%p -> %p', (input, expected) => {
    expect(trimEndSlashes(input)).toBe(expected)
  })

  test('stays fast on a long run of slashes followed by text', () => {
    const start = performance.now()
    trimEndSlashes(`${'/'.repeat(100_000)}x`)
    expect(performance.now() - start).toBeLessThan(100)
  })
})
