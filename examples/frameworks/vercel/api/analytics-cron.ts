// Retention sweep for the function in ./analytics.ts. Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET`; set CRON_SECRET in the project settings.
import { vercelCron } from 'tallymark/vercel'
// The same instance that records the hits. A second one would prune an empty store.
import { analytics } from './analytics.js'

export const GET = vercelCron(analytics, { secret: process.env.CRON_SECRET })
