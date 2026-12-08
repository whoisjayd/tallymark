import { analytics } from '../../lib/analytics.js'

// Daily retention sweep. Netlify runs scheduled functions on published deploys only.
export default async () => {
  console.log(`pruned ${await analytics.prune()} events`)
}
export const config = { schedule: '@daily' }
