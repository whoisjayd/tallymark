import { createTallymark } from 'tallymark'
import { upstashRestStore } from 'tallymark/stores'

export const analytics = createTallymark({
  store: upstashRestStore({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  }),
  secret: process.env.TALLYMARK_SECRET,
  apiKey: process.env.TALLYMARK_API_KEY,
  readKey: process.env.TALLYMARK_READ_KEY,
  basePath: '/api/analytics',
  retentionDays: 395,
  // Add your site to accept hits only from it:
  // allowedHosts: ['example.com'],
  // strictOrigin: true,
})
