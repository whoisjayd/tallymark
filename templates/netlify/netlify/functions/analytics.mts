import { netlify } from 'tallymark/netlify'
import { analytics } from '../../lib/analytics.js'

export default netlify(analytics)
export const config = { path: '/api/analytics/*' }
