import type { Dimension, TallymarkEvent, VitalName, Vitals, VitalsRow } from '../types.js'
import { dimensionValue } from './dimensions.js'
import { clamp } from './util.js'

/** Web Vitals per value of a dimension, the most measured first. */
export function vitalsBy(events: TallymarkEvent[], by: Dimension, limit = 10): VitalsRow[] {
  const groups = new Map<string, TallymarkEvent[]>()
  for (const e of events) {
    if (e.type !== 'vital') continue
    const key = dimensionValue(e, by)
    if (!key) continue
    const group = groups.get(key)
    if (group) group.push(e)
    else groups.set(key, [e])
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, clamp(limit, 1, 100))
    .map(([key, group]) => ({ key, samples: group.length, vitals: vitals(group) }))
}

/** Google's published "good" and "poor" boundaries. */
const VITAL_LIMITS: Record<VitalName, [good: number, poor: number]> = {
  lcp: [2500, 4000],
  cls: [0.1, 0.25],
  inp: [200, 500],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
}

export function vitals(events: TallymarkEvent[]): Vitals {
  const samples: Record<VitalName, number[]> = { lcp: [], cls: [], inp: [], fcp: [], ttfb: [] }
  const names = Object.keys(samples) as VitalName[]
  for (const e of events) {
    if (e.type !== 'vital') continue
    for (const name of names) {
      const v = e.props[name]
      if (typeof v === 'number') samples[name].push(v)
    }
  }
  const out = {} as Vitals
  for (const name of names) {
    const sorted = samples[name].sort((a, b) => a - b)
    const p75 = sorted[Math.ceil(sorted.length * 0.75) - 1]
    const [good, poor] = VITAL_LIMITS[name]
    out[name] =
      p75 === undefined
        ? null
        : {
            p75,
            rating: p75 <= good ? 'good' : p75 <= poor ? 'needs-improvement' : 'poor',
            samples: sorted.length,
          }
  }
  return out
}
