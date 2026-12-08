const enc = new TextEncoder()

async function sha256Hex(input: string, bytes = 16): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(input))
  return Array.from(new Uint8Array(buf).slice(0, bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

/** UTC day number, so the salt flips at 00:00 UTC for everyone. */
const dayOf = (ts: number) => Math.floor(ts / 86_400_000)

/**
 * Anonymous, cookieless visitor id:
 *
 *   sha256(secret : utcDay : hostname : ip : userAgent)
 *
 * The raw IP and User-Agent only exist inside this call. Because the day is part
 * of the input, the same person gets a different id tomorrow and cannot be
 * followed across days. Different sites get different ids for the same person.
 */
export function visitorId(
  secret: string,
  ts: number,
  hostname: string,
  ip: string | null,
  userAgent: string | null,
): Promise<string> {
  return sha256Hex(`${secret}:${dayOf(ts)}:${hostname}:${ip ?? ''}:${userAgent ?? ''}`)
}

export function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(10))
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

export function randomSecret(): string {
  return randomId() + randomId()
}
