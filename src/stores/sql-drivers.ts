import type { EventStore } from '../types.js'
import { type SqlDriver, sqlStore } from './sql.js'

// Structural types: no runtime dependency on any database package.

/** Cloudflare D1. `d1Store(env.DB)` */
export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<{ meta?: { changes?: number } }>
      all(): Promise<{ results?: unknown[] }>
    }
  }
}

export function d1Store(db: D1Like): EventStore {
  const driver: SqlDriver = {
    // D1 rejects a statement with more than 100 bound parameters.
    maxParams: 100,
    async run(sql, params) {
      const r = await db
        .prepare(sql)
        .bind(...params)
        .run()
      return r.meta?.changes ?? 0
    },
    async all<T>(sql: string, params: unknown[]) {
      const r = await db
        .prepare(sql)
        .bind(...params)
        .all()
      return (r.results ?? []) as T[]
    },
  }
  return sqlStore(driver)
}

/** `bun:sqlite`. `bunSqliteStore(new Database('stats.db'))` */
export interface BunSqliteLike {
  prepare(sql: string): {
    run(...params: any[]): { changes: number }
    all(...params: any[]): unknown[]
  }
}

export function bunSqliteStore(db: BunSqliteLike): EventStore {
  return sqlStore({
    async run(sql, params) {
      return db.prepare(sql).run(...(params as any[])).changes
    },
    async all<T>(sql: string, params: unknown[]) {
      return db.prepare(sql).all(...(params as any[])) as T[]
    },
  })
}

/** libSQL / Turso. `libsqlStore(createClient({ url, authToken }))` */
export interface LibsqlLike {
  execute(stmt: { sql: string; args: any[] }): Promise<{ rows: unknown[]; rowsAffected: number }>
}

export function libsqlStore(client: LibsqlLike): EventStore {
  return sqlStore({
    async run(sql, params) {
      return (await client.execute({ sql, args: params as any[] })).rowsAffected
    },
    async all<T>(sql: string, params: unknown[]) {
      return (await client.execute({ sql, args: params as any[] })).rows as T[]
    },
  })
}

/**
 * PostgreSQL via anything exposing `query(text, params)`:
 * `pg` (Pool / Client), Neon (`neon(url)`), `@vercel/postgres`, Supabase (via pg),
 * PGlite, and friends.
 *
 *   pgStore(new Pool({ connectionString }))
 *   pgStore(neon(process.env.DATABASE_URL!))   // serverless HTTP driver
 */
export interface PgLike {
  query(text: string, params?: any[]): Promise<any>
}

/** `pg` returns `{ rows, rowCount }`; Neon's HTTP driver returns the rows array. */
const pgRows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []))

export function pgStore(client: PgLike): EventStore {
  return sqlStore({
    dialect: 'postgres',
    async run(sql, params) {
      const r = await client.query(sql, params)
      return Number(r?.rowCount ?? r?.affectedRows ?? 0)
    },
    async all<T>(sql: string, params: unknown[]) {
      return pgRows(await client.query(sql, params as any[])) as T[]
    },
  })
}

/** postgres.js (`postgres(url)`). */
export interface PostgresJsLike {
  unsafe(text: string, params?: any[]): PromiseLike<any>
}

export function postgresJsStore(sql: PostgresJsLike): EventStore {
  return sqlStore({
    dialect: 'postgres',
    async run(text, params) {
      const r = await sql.unsafe(text, params as any[])
      return Number(r?.count ?? 0)
    },
    async all<T>(text: string, params: unknown[]) {
      return Array.from(await sql.unsafe(text, params as any[])) as T[]
    },
  })
}
