import { cloudflare } from 'tallymark/cloudflare'
import { d1Store } from 'tallymark/stores'

interface Env {
  DB: Parameters<typeof d1Store>[0]
  SECRET: string
  API_KEY: string
}

export default cloudflare<Env>((env) => ({
  store: d1Store(env.DB),
  secret: env.SECRET,
  apiKey: env.API_KEY,
  retentionDays: 395,
  // Add your site to accept hits only from it:
  // allowedHosts: ['example.com'],
  // strictOrigin: true,
  onError: (error, { where }) => console.error(where, error),
}))
