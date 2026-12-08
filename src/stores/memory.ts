import type { EventStore, ListQuery, TallymarkEvent } from '../types.js'

/**
 * Zero-dependency store. Events live in process memory and vanish on restart,
 * which is exactly what you want for tests, demos, and "just give me numbers".
 * Bounded, so it can never grow without limit. Keyed by id, like every other store.
 */
export function memoryStore(options: { maxEvents?: number } = {}): EventStore {
  const max = Math.max(1, options.maxEvents ?? 100_000)
  // A Map keeps insertion order, so the first key is always the oldest insert.
  const events = new Map<string, TallymarkEvent>()

  return {
    async insert(event) {
      if (events.has(event.id)) return
      events.set(event.id, event)
      if (events.size > max) events.delete(events.keys().next().value as string)
    },
    async list({ from, to, limit }: ListQuery) {
      const out = [...events.values()]
        .filter((e) => e.ts >= from && e.ts < to)
        .sort((a, b) => a.ts - b.ts)
      return limit ? out.slice(-limit) : out
    },
    async prune(before) {
      let n = 0
      for (const [id, e] of events) {
        if (e.ts < before) {
          events.delete(id)
          n++
        }
      }
      return n
    },
  }
}
