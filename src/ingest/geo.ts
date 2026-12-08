import { stripNul } from './sanitize.js'

export interface Geo {
  country: string | null
  region: string | null
  city: string | null
  timezone: string | null
}

const val = (v: string | null | undefined, max = 80): string | null => {
  if (!v) return null
  let s = v
  try {
    s = decodeURIComponent(v)
  } catch {
    /* keep raw */
  }
  s = stripNul(s).trim().slice(0, max)
  return s === '' ? null : s
}

/**
 * Location and client IP from headers the hosting platform already sets. Free,
 * instant, and no third-party lookup: Cloudflare, Vercel, and generic proxies.
 *
 * Only trust these when the request really passed through that platform.
 */
/** An IANA timezone such as `Europe/Berlin`, or null. Anything else is dropped. */
export function timezone(v: string | null | undefined): string | null {
  return v && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(v) && v.length <= 40 ? v : null
}

export function geoFromHeaders(h: Headers): Geo {
  // Cloudflare. `XX` = unknown, `T1` = Tor.
  const code = (v: string | null) => {
    const c = val(v, 8)?.toUpperCase() ?? null
    return c && /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null
  }
  const country =
    code(h.get('cf-ipcountry')) ??
    code(h.get('x-vercel-ip-country')) ??
    code(h.get('x-country-code'))
  return {
    country,
    region: val(h.get('cf-region') ?? h.get('x-vercel-ip-country-region')),
    city: val(h.get('cf-ipcity') ?? h.get('x-vercel-ip-city')),
    timezone: timezone(h.get('cf-timezone') ?? h.get('x-vercel-ip-timezone')),
  }
}

const CONTINENTS: Record<string, string> = {
  Africa:
    'DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU YT MA MZ NA NE NG RE RW SH ST SN SC SL SO ZA SS SD TZ TG TN UG EH ZM ZW',
  Antarctica: 'AQ BV GS HM TF',
  Asia: 'AF AM AZ BH BD BT BN KH CN CY GE HK IN ID IR IQ IL JP JO KZ KW KG LA LB MO MY MV MN MM NP KP OM PK PS PH QA SA SG KR LK SY TW TJ TH TL TR TM AE UZ VN YE',
  Europe:
    'AX AL AD AT BY BE BA BG HR CZ DK EE FO FI FR DE GI GR GG VA HU IS IE IM IT JE XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SJ SE CH UA GB',
  'North America':
    'AI AG AW BS BB BZ BM BQ VG CA KY CR CU CW DM DO SV GL GD GP GT HT HN JM MQ MX MS NI PA PR BL KN LC MF PM VC SX TT TC US VI UM',
  Oceania: 'AS AU CK FJ PF GU KI MH FM NR NC NZ NU NF MP PW PG PN WS SB TK TO TV VU WF',
  'South America': 'AR BO BR CL CO EC FK GF GY PY PE SR UY VE',
}

const CONTINENT_OF = new Map<string, string>(
  Object.entries(CONTINENTS).flatMap(([name, codes]) =>
    codes.split(' ').map((c): [string, string] => [c, name]),
  ),
)

/** Continent name for an ISO 3166-1 alpha-2 country code, or null. */
export function continentOf(country: string | null): string | null {
  return country ? (CONTINENT_OF.get(country) ?? null) : null
}
