import { vercelCron } from 'tallymark/vercel'
import { analytics } from '../lib/analytics.js'

export const GET = vercelCron(analytics, { secret: process.env.CRON_SECRET })
