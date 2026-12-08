#!/usr/bin/env bun
/**
 * Self-host in one command:
 *
 *   TALLYMARK_SECRET=... TALLYMARK_API_KEY=... bunx tallymark
 *
 * Storage (first match wins):
 *   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN   Upstash Redis
 *   TALLYMARK_DB=postgres://user:pass@host/db           PostgreSQL (Bun's built-in client)
 *   TALLYMARK_DB=./tallymark.db                        SQLite file (default)
 *   TALLYMARK_DB=:memory:                               in-memory, lost on restart
 *
 * Other env:
 *   PORT (3000) · TALLYMARK_SECRET · TALLYMARK_API_KEY
 *   TALLYMARK_READ_KEY   reads reports but cannot import
 *   TALLYMARK_ORIGINS, TALLYMARK_HOSTS, TALLYMARK_EXCLUDE_IPS, TALLYMARK_EXCLUDE_PATHS,
 *   TALLYMARK_EXCLUDE_COUNTRIES, TALLYMARK_BLOCKED_REFERRERS,
 *   TALLYMARK_BLOCKED_USER_AGENTS (comma lists; IPs may be CIDR ranges)
 *   TALLYMARK_BATCH_MS   group inserts arriving within this many ms (0 = off)
 *   TALLYMARK_STRICT_ORIGIN=true · TALLYMARK_RETENTION_DAYS · TALLYMARK_TRUST_PROXY=true
 *   TALLYMARK_IP_HEADER   the one header your platform puts the visitor's IP in
 *   TALLYMARK_WEBHOOK_URL + TALLYMARK_WEBHOOK_SECRET   forward every event to a third party
 */
import { Database } from 'bun:sqlite'
import { SQL } from 'bun'
import { batchStore } from './stores/compose.js'
import { memoryStore } from './stores/memory.js'
import { upstashRestStore } from './stores/redis.js'
import { bunSqliteStore, postgresJsStore } from './stores/sql-drivers.js'
import { createTallymark, type Tallymark } from './tallymark.js'
import type { EventStore, TallymarkOptions } from './types.js'
import { webhookSink } from './webhook.js'

const env = process.env
const fail = (msg: string): never => {
  console.error(`tallymark: ${msg}`)
  process.exit(1)
}
const list = (v?: string) =>
  v
    ? v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined
const int = (name: string, fallback: number): number => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0
    ? n
    : fail(`${name} must be a non-negative integer, got "${raw}"`)
}
const bool = (name: string): boolean => {
  const raw = env[name]
  if (raw === undefined || raw === '' || raw === 'false') return false
  return raw === 'true' ? true : fail(`${name} must be true or false, got "${raw}"`)
}

if (!env.TALLYMARK_SECRET) {
  console.warn(
    '! TALLYMARK_SECRET is not set: visitor ids will reset on every restart. Try: openssl rand -hex 32',
  )
}
if (!env.TALLYMARK_API_KEY && !env.TALLYMARK_READ_KEY) {
  console.warn('! TALLYMARK_API_KEY is not set: the read API is disabled.')
}

// ── storage ──────────────────────────────────────────────────────────────
let store: EventStore
let closeStore: () => unknown = () => {}
let where: string

// An empty value must not open SQLite's temporary database, which forgets everything.
const db = env.TALLYMARK_DB || './tallymark.db'
if (!env.UPSTASH_REDIS_REST_URL !== !env.UPSTASH_REDIS_REST_TOKEN) {
  fail('set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or neither')
}
if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
  store = upstashRestStore({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN })
  where = 'upstash'
} else if (/^postgres(ql)?:\/\//i.test(db)) {
  const pg = new SQL(db)
  store = postgresJsStore(pg)
  closeStore = () => pg.close()
  where = 'postgres'
} else if (db === ':memory:') {
  store = memoryStore()
  where = 'memory (data is lost on restart)'
} else {
  const sqlite = new Database(db, { create: true })
  // WAL: readers don't block the writer. busy_timeout: wait instead of erroring under contention.
  sqlite.run('PRAGMA journal_mode = WAL')
  sqlite.run('PRAGMA busy_timeout = 5000')
  store = bunSqliteStore(sqlite)
  closeStore = () => sqlite.close()
  where = `sqlite ${db}`
}

// ── engine ───────────────────────────────────────────────────────────────
const trustProxy = bool('TALLYMARK_TRUST_PROXY')
const strictOrigin = bool('TALLYMARK_STRICT_ORIGIN')
const batchMs = int('TALLYMARK_BATCH_MS', 0)
if (batchMs > 0) store = batchStore(store, { maxWaitMs: batchMs })

const config: TallymarkOptions = {
  store,
  secret: env.TALLYMARK_SECRET,
  apiKey: env.TALLYMARK_API_KEY,
  readKey: env.TALLYMARK_READ_KEY,
  allowedOrigins: list(env.TALLYMARK_ORIGINS) ?? '*',
  allowedHosts: list(env.TALLYMARK_HOSTS),
  excludeIps: list(env.TALLYMARK_EXCLUDE_IPS),
  excludePaths: list(env.TALLYMARK_EXCLUDE_PATHS),
  excludeCountries: list(env.TALLYMARK_EXCLUDE_COUNTRIES),
  onTruncated: ({ limit }) =>
    console.warn(`tallymark: a report left out events beyond the newest ${limit}`),
  blockedReferrers: list(env.TALLYMARK_BLOCKED_REFERRERS),
  blockedUserAgents: list(env.TALLYMARK_BLOCKED_USER_AGENTS),
  strictOrigin,
  retentionDays: int('TALLYMARK_RETENTION_DAYS', 0),
  // Behind nginx / Caddy / Cloudflare? Set TALLYMARK_TRUST_PROXY=true.
  trustProxy,
  ipHeader: env.TALLYMARK_IP_HEADER || undefined,
  forward: env.TALLYMARK_WEBHOOK_URL
    ? webhookSink({ url: env.TALLYMARK_WEBHOOK_URL, secret: env.TALLYMARK_WEBHOOK_SECRET })
    : undefined,
  onError: (error, { where }) =>
    console.error(`tallymark: ${where} failed:`, (error as Error)?.message ?? error),
}
// A header name that is not one would make every request fail.
if (env.TALLYMARK_IP_HEADER && !/^[A-Za-z0-9-]+$/.test(env.TALLYMARK_IP_HEADER)) {
  fail('TALLYMARK_IP_HEADER must be a header name')
}

let analytics: Tallymark
try {
  analytics = createTallymark(config)
} catch (error) {
  analytics = fail((error as Error).message)
}

if (strictOrigin && !env.TALLYMARK_HOSTS) {
  fail('TALLYMARK_STRICT_ORIGIN=true requires TALLYMARK_HOSTS')
}

// Direct exposure: the socket address is the truth. Behind a proxy it is the proxy's
// address, so defer to the forwarded headers instead.
const server = Bun.serve({
  port: int('PORT', 3000),
  fetch: (req, srv) =>
    analytics.handle(req, {
      ip: trustProxy || env.TALLYMARK_IP_HEADER ? undefined : srv.requestIP(req)?.address,
    }),
})
console.log(`tallymark listening on ${server.url} · storage: ${where}`)

// Retention: once at boot, then daily.
if (analytics.options.retentionDays) {
  const sweep = () => analytics.prune().catch(() => undefined)
  void sweep()
  setInterval(sweep, 86_400_000).unref()
}

// Graceful shutdown: finish in-flight requests, then release the database.
let stopping = false
const shutdown = async () => {
  if (stopping) return
  stopping = true
  await server.stop()
  await closeStore()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
