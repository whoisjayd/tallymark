/** The address in one named header, for a platform that sets it itself. */
export function namedIp(h: Headers, name: string): string | null {
  const ip = h.get(name)?.split(',')[0]?.trim()
  return ip && ip.length <= 128 ? ip : null
}

export function clientIp(h: Headers): string | null {
  const direct = h.get('cf-connecting-ip') ?? h.get('x-real-ip')
  const raw = direct ?? h.get('x-forwarded-for')?.split(',')[0]
  if (!raw) return null
  const ip = raw.trim()
  // A forwarded header is attacker-controlled when the proxy did not overwrite it.
  // Anything longer than an IP is not one, and must not become a rate-limit key.
  return ip.length > 0 && ip.length <= 128 ? ip : null
}

/** `::ffff:1.2.3.4` is how a dual-stack socket reports the IPv4 address `1.2.3.4`. */
export const plainIp = (ip: string) => ip.replace(/^::ffff:(?=\d+\.)/i, '')

/** An address as a number and its width, or null if it is not an IP. */
function ipNumber(ip: string): [value: bigint, bits: number] | null {
  const v4 = (s: string) => {
    const parts = s.split('.')
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255))
      return null
    return parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n)
  }
  if (!ip.includes(':')) {
    const n = v4(ip)
    return n === null ? null : [n, 32]
  }
  let text = ip.split('%')[0]!
  const tail = text.slice(text.lastIndexOf(':') + 1)
  if (tail.includes('.')) {
    const n = v4(tail)
    if (n === null) return null
    text = `${text.slice(0, -tail.length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`
  }
  const halves = text.split('::')
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves[1] ? halves[1].split(':') : []
  const zeros = 8 - head.length - rest.length
  if (halves.length > 2 || (halves.length === 2 ? zeros < 1 : zeros !== 0)) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? zeros : 0).fill('0'), ...rest]
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null
  return [groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n), 128]
}

/** Test addresses against exact IPs and CIDR ranges. Throws on a malformed range. */
export function ipMatcher(rules: string[]): (ip: string) => boolean {
  const exact = new Set<string>()
  const ranges: [value: bigint, bits: number, shift: bigint][] = []
  for (const rule of rules) {
    const [typed = '', prefix, extra] = rule.trim().split('/')
    const address = plainIp(typed)
    // A prefix on an IPv4-mapped address counts the 96 bits in front of the IPv4 part.
    const mapped = address === typed ? 0 : 96
    const parsed = ipNumber(address)
    if (prefix === undefined) {
      exact.add(address.toLowerCase())
      if (parsed) ranges.push([parsed[0], parsed[1], 0n])
      continue
    }
    const length = /^\d{1,3}$/.test(prefix) ? Number(prefix) - mapped : -1
    if (!parsed || extra !== undefined || length < 0 || length > parsed[1]) {
      throw new Error(`invalid IP range: ${rule}`)
    }
    const shift = BigInt(parsed[1] - length)
    ranges.push([parsed[0] >> shift, parsed[1], shift])
  }
  return (input) => {
    const ip = plainIp(input)
    if (exact.has(ip.toLowerCase())) return true
    const parsed = ipNumber(ip)
    return (
      !!parsed &&
      ranges.some(([value, bits, shift]) => bits === parsed[1] && parsed[0] >> shift === value)
    )
  }
}
