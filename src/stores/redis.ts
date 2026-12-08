import type { EventStore, ListQuery, TallymarkEvent } from '../types.js'

/**
 * Redis-style stores keep events in one sorted set, scored by timestamp. That is
 * exactly the access pattern analytics needs: "everything between A and B".
 */
export interface RedisLike {
  /** Add one member with a score. */
  zadd(key: string, score: number, member: string): Promise<unknown>
  /** Optional: add several members in one round trip. */
  zaddMany?(key: string, entries: { score: number; member: string }[]): Promise<unknown>
  /** Members with `min <= score < max` (exclusive max), newest first, at most `count`. */
  zrangeByScoreRev(key: string, min: number, max: number, count: number): Promise<unknown[]>
  /** Remove members with `score < before`. Returns the number removed. */
  zremBelow(key: string, before: number): Promise<number>
}

export function redisStore(redis: RedisLike, options: { key?: string } = {}): EventStore {
  const key = options.key ?? 'tallymark:events'
  return {
    async insert(e) {
      await redis.zadd(key, e.ts, JSON.stringify(e))
    },
    async insertMany(events) {
      if (events.length === 0) return
      if (redis.zaddMany) {
        const entries = events.map((e) => ({ score: e.ts, member: JSON.stringify(e) }))
        // Hosted Redis caps the size of one request.
        for (let i = 0; i < entries.length; i += 100) {
          await redis.zaddMany(key, entries.slice(i, i + 100))
        }
      } else {
        for (const e of events) await redis.zadd(key, e.ts, JSON.stringify(e))
      }
    },
    async list({ from, to, limit }: ListQuery) {
      const raw = await redis.zrangeByScoreRev(key, from, to, limit ?? 500_000)
      const out: TallymarkEvent[] = []
      // Members are unique by exact text, and another store may order the same
      // event's keys differently, so a restore can add a second copy.
      const seen = new Set<string>()
      for (const m of raw) {
        // Some clients (Upstash) auto-parse JSON members; others return strings.
        const e = typeof m === 'string' ? safeParse(m) : (m as TallymarkEvent)
        if (e && typeof e === 'object' && typeof e.ts === 'number' && !seen.has(e.id)) {
          seen.add(e.id)
          out.push(e)
        }
      }
      return out.reverse()
    },
    prune: (before) => redis.zremBelow(key, before),
  }
}

function safeParse(s: string): TallymarkEvent | null {
  try {
    return JSON.parse(s) as TallymarkEvent
  } catch {
    return null
  }
}

/**
 * The slice of `@upstash/redis` we use: `upstashStore(Redis.fromEnv())`.
 *
 * Arguments are loose on purpose. The SDK declares many overloads that a narrower
 * structural type cannot match, which would force every user to write a cast.
 */
export interface UpstashLike {
  zadd(key: string, ...args: any[]): Promise<unknown>
  zrange(key: string, ...args: any[]): Promise<unknown>
  zremrangebyscore(key: string, ...args: any[]): Promise<unknown>
}

export function upstashStore(client: UpstashLike, options?: { key?: string }): EventStore {
  return redisStore(
    {
      zadd: (key, score, member) => client.zadd(key, { score, member }),
      zaddMany: (key, entries) => client.zadd(key, ...entries),
      // With `rev`, Upstash takes (max, min). "(" makes the upper bound exclusive.
      zrangeByScoreRev: async (key, min, max, count) =>
        ((await client.zrange(key, `(${max}`, min, {
          byScore: true,
          rev: true,
          offset: 0,
          count,
        })) as unknown[]) ?? [],
      zremBelow: async (key, before) =>
        Number(await client.zremrangebyscore(key, '-inf', `(${before}`)),
    },
    options,
  )
}

/**
 * Upstash over plain `fetch`: no SDK, works on any edge runtime.
 *   upstashRestStore({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN })
 */
export function upstashRestStore(config: {
  url: string
  token: string
  key?: string
  fetch?: typeof fetch
}): EventStore {
  const f = config.fetch ?? fetch
  const cmd = async (...args: (string | number)[]): Promise<unknown> => {
    const res = await f(config.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
    })
    const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string }
    if (!res.ok || body.error) throw new Error(`upstash: ${body.error ?? res.status}`)
    return body.result
  }
  return redisStore(
    {
      zadd: (key, score, member) => cmd('ZADD', key, score, member),
      zaddMany: (key, entries) => cmd('ZADD', key, ...entries.flatMap((e) => [e.score, e.member])),
      zrangeByScoreRev: async (key, min, max, count) =>
        ((await cmd(
          'ZRANGE',
          key,
          `(${max}`,
          min,
          'BYSCORE',
          'REV',
          'LIMIT',
          0,
          count,
        )) as unknown[]) ?? [],
      zremBelow: async (key, before) =>
        Number(await cmd('ZREMRANGEBYSCORE', key, '-inf', `(${before}`)),
    },
    { key: config.key },
  )
}
