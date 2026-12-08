import type { Tallymark } from '../tallymark.js'
import type { ConnInfo } from '../types.js'

/**
 * Node.js `http` / Express / Fastify / Connect. Structural types only, so this
 * file imports nothing from Node and stays runtime-neutral.
 *
 *   import express from 'express'
 *   app.use('/analytics', nodeHandler(analytics))           // express
 *   http.createServer(nodeHandler(analytics)).listen(3000)  // plain node
 *
 * Mount under a prefix and set `basePath` to match, e.g. `basePath: '/analytics'`.
 */
export interface NodeRequestLike extends AsyncIterable<Uint8Array | string> {
  method?: string
  url?: string
  originalUrl?: string
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string; encrypted?: boolean }
}

export interface NodeResponseLike {
  statusCode: number
  setHeader(name: string, value: string | string[]): unknown
  end(chunk?: Uint8Array | string): unknown
}

/**
 * A Fetch `Request` built from a Node request. Pass a body only when you need one:
 * without it the body stream is never touched, so this is safe after `express.json()`.
 * Use it with `tm.trackRequest(nodeRequest(req), ...)` to record server-side events.
 */
export function nodeRequest(req: NodeRequestLike, body?: Uint8Array): Request {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    // HTTP/2 pseudo-headers such as `:method` are not valid `Headers` names.
    if (v === undefined || k.startsWith(':')) continue
    if (Array.isArray(v)) for (const x of v) headers.append(k, x)
    else headers.set(k, v)
  }
  const host = headers.get('host') ?? 'localhost'
  const proto =
    req.socket?.encrypted || headers.get('x-forwarded-proto') === 'https' ? 'https' : 'http'
  // Express strips the mount prefix from `url`; `originalUrl` keeps it.
  const path = req.originalUrl ?? req.url ?? '/'
  let url: URL
  try {
    url = new URL(path, `${proto}://${host}`)
  } catch {
    // The Host header is client input. A malformed one must not throw.
    url = new URL(path, `${proto}://localhost`)
  }
  return new Request(url, {
    method: (req.method ?? 'GET').toUpperCase(),
    headers,
    body: body as unknown as BodyInit | undefined,
  })
}

/** The socket address is the truth unless a proxy you control sits in front. */
export function nodeConn(req: NodeRequestLike, options: { trustProxy?: boolean } = {}): ConnInfo {
  return { ip: options.trustProxy ? undefined : req.socket?.remoteAddress }
}

// Only an import may be large. Stop reading once the ceiling is passed.
const MAX_IMPORT_BODY = 32 * 1024 * 1024
const MAX_OTHER_BODY = 64 * 1024

export function nodeHandler(engine: Tallymark, options: { trustProxy?: boolean } = {}) {
  const serve = async (req: NodeRequestLike, res: NodeResponseLike): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    let body: Uint8Array | undefined
    if (method !== 'GET' && method !== 'HEAD') {
      const parts: Uint8Array[] = []
      let size = 0
      const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? ''
      const max = /\/api\/import\/?$/.test(path) ? MAX_IMPORT_BODY : MAX_OTHER_BODY
      for await (const chunk of req) {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
        size += bytes.byteLength
        if (size > max) {
          res.statusCode = 413
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ ok: false, error: 'too_large' }))
          return
        }
        parts.push(bytes)
      }
      body = new Uint8Array(size)
      let off = 0
      for (const p of parts) {
        body.set(p, off)
        off += p.byteLength
      }
    }

    // A socket address would win over `ipHeader`, so do not supply one when that is set.
    const trustProxy = options.trustProxy || !!engine.options.ipHeader
    const response = await engine.handle(nodeRequest(req, body), nodeConn(req, { trustProxy }))

    res.statusCode = response.status
    response.headers.forEach((value, key) => {
      res.setHeader(key, value)
    })
    res.end(new Uint8Array(await response.arrayBuffer()))
  }

  // Node does not catch a rejected request listener, so an aborted upload or an
  // unsupported method would take the whole process down.
  return async (req: NodeRequestLike, res: NodeResponseLike): Promise<void> => {
    try {
      await serve(req, res)
    } catch {
      res.statusCode = 400
      res.end()
    }
  }
}
