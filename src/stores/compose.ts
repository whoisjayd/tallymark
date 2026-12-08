import type { EventStore, ListQuery, TallymarkEvent } from '../types.js'

/**
 * Live backup / migration helper: every event is written to the primary store,
 * then copied to each mirror. Reads come from the primary.
 *
 *   mirrorStore(d1Store(env.DB), upstashRestStore({ ... }))   // D1 primary, Redis backup
 *
 * The primary decides success: if it fails, the insert fails. A mirror failure
 * never fails the hit; it is reported through `onError` so you can alert on it.
 * Restore from a mirror with `engine.export()` / `engine.import()`.
 */
export function mirrorStore(
  primary: EventStore,
  mirrors: EventStore | EventStore[],
  options: { onError?: (error: unknown, mirrorIndex: number) => void } = {},
): EventStore {
  const copies = Array.isArray(mirrors) ? mirrors : [mirrors]
  // `Promise.resolve().then` also catches a mirror that throws before it returns a promise.
  const eachMirror = async (job: (m: EventStore) => unknown) => {
    const results = await Promise.allSettled(
      copies.map((m) => Promise.resolve().then(() => job(m))),
    )
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        try {
          options.onError?.(r.reason, i)
        } catch {
          /* a broken logger must not break the hit */
        }
      }
    })
  }
  const writeAll = async (store: EventStore, events: TallymarkEvent[]) => {
    if (store.insertMany) await store.insertMany(events)
    else for (const e of events) await store.insert(e)
  }
  return {
    async insert(event: TallymarkEvent) {
      await primary.insert(event)
      await eachMirror((m) => m.insert(event))
    },
    async insertMany(events) {
      await writeAll(primary, events)
      await eachMirror((m) => writeAll(m, events))
    },
    list: (q: ListQuery) => primary.list(q),
    async prune(before) {
      const n = (await primary.prune?.(before)) ?? 0
      await eachMirror((m) => m.prune?.(before))
      return n
    },
  }
}

/**
 * Group commit for busy sites: hits that arrive within `maxWaitMs` of each other
 * share one bulk write. `insert()` still resolves only once its event is stored,
 * so nothing sits unsaved after a hit is accepted and there is no shutdown flush.
 *
 *   createTallymark({ store: batchStore(pgStore(pool)) })
 *
 * For long-running servers (Bun, Node, Docker). Not for Cloudflare Workers, which
 * do not let one request finish another request's work. Hits that are awaited one
 * after another cannot share a batch and each wait the full `maxWaitMs`.
 */
export function batchStore(
  store: EventStore,
  options: { maxSize?: number; maxWaitMs?: number } = {},
): EventStore {
  const maxSize = Math.max(1, options.maxSize ?? 100)
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? 50)
  type Waiting = { event: TallymarkEvent; done: () => void; failed: (error: unknown) => void }
  let queue: Waiting[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  const flush = async () => {
    clearTimeout(timer)
    timer = undefined
    const batch = queue
    queue = []
    if (batch.length === 0) return
    if (store.insertMany) {
      try {
        await store.insertMany(batch.map((w) => w.event))
        for (const w of batch) w.done()
        return
      } catch {
        // One bad row fails a whole statement. Retry one by one so only that hit
        // fails; stores ignore ids they already have.
      }
    }
    // Together, not in turn: with the database down, one timeout each would stack up.
    // `then` first: a store that throws before returning a promise must not leave hits hanging.
    await Promise.all(
      batch.map((w) =>
        Promise.resolve()
          .then(() => store.insert(w.event))
          .then(w.done, w.failed),
      ),
    )
  }

  return {
    insert: (event) =>
      new Promise<void>((done, failed) => {
        queue.push({ event, done, failed })
        if (queue.length >= maxSize) void flush()
        else timer ??= setTimeout(flush, maxWaitMs)
      }),
    insertMany: store.insertMany && ((events) => store.insertMany!(events)),
    list: (q) => store.list(q),
    prune: store.prune && ((before) => store.prune!(before)),
  }
}
