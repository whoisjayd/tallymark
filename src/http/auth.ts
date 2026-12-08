export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a)
  const eb = new TextEncoder().encode(b)
  let diff = ea.length ^ eb.length
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0)
  return diff === 0
}

/** True when the request carries one of `keys`. Unset keys never match. */
export function hasKey(req: Request, ...keys: (string | undefined)[]): boolean {
  const header = req.headers.get('authorization') ?? ''
  // RFC 7235: the auth scheme is case-insensitive.
  const token = /^bearer /i.test(header) ? header.slice(7) : ''
  return keys.some((key) => !!key && timingSafeEqual(token, key))
}
