import { vercel } from 'tallymark/vercel'
import { analytics } from '../lib/analytics.js'

export const { GET, POST, OPTIONS } = vercel(analytics)
