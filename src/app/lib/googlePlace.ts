export interface GooglePlaceInfo {
  name: string
  location: string
  address: string
  placeId: string
  /** Place-local script, e.g. "成田市, 千葉". */
  locationLocal?: string
  /** English label, e.g. "Narita, Chiba". */
  locationEn?: string
}

export interface GoogleShareParse {
  name?: string
  address?: string
  url: string
}

export interface ParsedGoogleMapsUrl {
  name: string
  address: string
  /** City taken from Google place titles like "Jang Su Jang- Duluth". */
  cityHint: string
  /**
   * More specific query Google embedded in the Maps URL (`!15s…`),
   * e.g. "Starbucks atl conc t gate 8" — better for listing lookup than the bare place title.
   */
  searchQuery: string
  lat: number | null
  lng: number | null
  placeId: string
  url: string
}

const GOOGLE_MAP_HOST_RE =
  /(?:^|\.)(?:google\.[a-z.]+|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl)$/i

// Allow spaces: mobile pastes often decode %20 inside q= (e.g. "St, New York").
// Short links often keep query flags (?g_st=ic) — consume them so leftovers aren't treated as a venue name.
const GOOGLE_URL_IN_TEXT_RE =
  /https?:\/\/(?:(?:maps\.app\.)?goo\.gl\/[A-Za-z0-9_-]+(?:\?[^\s<>"']*)?|(?:maps\.google\.[a-z.]+|(?:www\.)?google\.[a-z.]+\/maps)[^\n<>"']*)/i

/** Mobile share pastes sometimes decode %20 to spaces, which breaks URL()/regex. */
export function coerceGoogleMapsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/[),.;\]}]+$/g, '')
  if (!trimmed) return trimmed

  // Prefer space→%20 so fetch/searchParams stay stable across runtimes.
  if (/\s/.test(trimmed) && /^https?:\/\//i.test(trimmed)) {
    const encoded = trimmed.replace(/ /g, '%20')
    try {
      // eslint-disable-next-line no-new
      new URL(encoded)
      return encoded
    } catch {
      // fall through
    }
  }

  try {
    // Already a valid URL.
    // eslint-disable-next-line no-new
    new URL(trimmed)
    return trimmed
  } catch {
    // fall through
  }
  const encoded = trimmed.replace(/ /g, '%20')
  try {
    // eslint-disable-next-line no-new
    new URL(encoded)
    return encoded
  } catch {
    return trimmed
  }
}

export function looksLikeGoogleMapsUrl(text: string): boolean {
  const trimmed = coerceGoogleMapsUrl(text.trim())
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const url = new URL(trimmed)
    const host = url.hostname
    if (/^(?:maps\.app\.)?goo\.gl$/i.test(host)) return true
    if (/^maps\.google\./i.test(host)) return true
    if (/^(?:www\.)?google\./i.test(host) && url.pathname.includes('/maps')) return true
    return GOOGLE_MAP_HOST_RE.test(host) && (url.pathname.includes('/maps') || /goo\.gl/i.test(host))
  } catch {
    return false
  }
}

export function findGoogleMapsUrlInText(text: string): string | null {
  const match = text.match(GOOGLE_URL_IN_TEXT_RE)
  if (!match) return null
  return coerceGoogleMapsUrl(match[0])
}

export function containsGoogleMapsLink(text: string): boolean {
  return !!findGoogleMapsUrlInText(text)
}

function decodePlaceName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '))
      .replace(/[_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  } catch {
    return raw.replace(/\+/g, ' ').replace(/\s+/g, ' ').trim()
  }
}

/**
 * Google place path titles often append the city: "Jang Su Jang- Duluth".
 * Keep the venue name clean and surface the city as a hint for geocoding.
 */
export function splitVenueAndCitySuffix(text: string): { name: string; city: string } | null {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length < 5) return null

  const match = cleaned.match(/^(.+?)\s*[-–—]\s+([A-Za-z][A-Za-z .']{1,40})$/)
  if (!match) return null

  const name = match[1].replace(/[-–—\s]+$/g, '').trim()
  const city = match[2].replace(/\.$/, '').trim()
  if (!name || !city) return null
  if (/\d/.test(city)) return null
  if (city.split(/\s+/).length > 3) return null
  if (/^[A-Z]{2}$/.test(city)) return null
  // "Radical Storage - Luggage Storage Penn Station" is a venue subtitle, not a city.
  if (/\b(storage|luggage|station|hotel|motel|cafe|café|restaurant|kitchen|shop|store|market|museum|gallery|theater|theatre|cinema|clinic|hospital|pharmacy|bank|gym|fitness|salon|bar|pub|lounge|airport|terminal)\b/i.test(city)) {
    return null
  }
  // Avoid chopping brand-style titles ("In-N-Out") — require a space after the dash.
  if (name.length < 2) return null
  return { name, city }
}

/**
 * True for city/state(/zip) locality labels like "Tarrytown, NY 10591" or "Madison, WI".
 * Mobile Maps shortlinks often use these as q= for a city pin — not a venue name.
 */
export function looksLikeCityStateLocality(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length < 4) return false
  if (/^https?:\/\//i.test(cleaned)) return false
  if (/^\d/.test(cleaned)) return false
  // Reject street-style lines ("123 Main St, City, ST").
  if (/\b(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Way|Ct|Court|Ln|Lane|Pl|Place|Ter|Terrace|Pkwy|Parkway|Hwy|Highway)\b/i.test(cleaned)) {
    return false
  }
  // "Tarrytown, NY 10591" / "Tarrytown, NY" / "St. Louis, MO 63101"
  return /^[A-Za-z][A-Za-z .'-]{0,48},\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/.test(cleaned)
}

/** True when a "venue" string is really just a street/locality line (weak / placeholder name). */
export function isStreetOnlyVenueName(name: string, address?: string): boolean {
  const cleaned = name.replace(/\s+/g, ' ').trim()
  if (!cleaned) return true
  if (/^\?[\w&=%-]+$/.test(cleaned)) return true // leftover shortlink query, e.g. ?g_st=ic
  if (looksLikeCityStateLocality(cleaned)) return true
  if (looksLikeStreetAddress(cleaned)) return true
  if (/^\d{1,6}\s+\S+/.test(cleaned) && /\b(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Way|Ct|Court|Ln|Lane|Pl|Place)\b/i.test(cleaned)) {
    return true
  }
  if (address) {
    const street = streetLineFromAddress(address)
    if (street && cleaned.toLowerCase() === street.toLowerCase()) return true
  }
  return false
}

/**
 * Decode Google's `!15s…` place-search blob into a human query string.
 * These often include disambiguators the place title omits (airport concourse, etc.).
 */
export function extractGoogleMapsSearchQuery(urlText: string): string | null {
  const match = urlText.match(/!15s([A-Za-z0-9_-]+)/)
  if (!match?.[1]) return null

  let b64 = match[1].replace(/-/g, '+').replace(/_/g, '/')
  while (b64.length % 4) b64 += '='

  try {
    const raw = typeof atob === 'function'
      ? atob(b64)
      : Buffer.from(b64, 'base64').toString('binary')
    const runs = raw.match(/[\x20-\x7e]{4,}/g) || []
    const skip = /^(coffee_shop|restaurant|store|establishment|food|point_of_interest)$/i
    for (const run of runs) {
      const cleaned = run.replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').trim()
      if (!cleaned || skip.test(cleaned)) continue
      if (!/[a-zA-Z]/.test(cleaned)) continue
      if (cleaned.length < 4) continue
      return cleaned
    }
  } catch {
    return null
  }
  return null
}

/** Pull a US-style street address out of a Google Maps search (tbm=map) HTML body. */
export function extractAddressFromGoogleSearchHtml(html: string): string | null {
  if (!html) return null
  const matches = html.match(/\d{1,6}\s+[A-Za-z0-9 .#'/-]+,\s*[A-Za-z .'-]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?/g)
  if (!matches?.length) return null

  // Prefer the most common full address in the payload (Google repeats the listing).
  const counts = new Map<string, number>()
  for (const raw of matches) {
    const addr = raw.replace(/\s+/g, ' ').trim()
    if (looksLikeStreetAddress(addr) || /,\s*[A-Za-z .'-]+,\s*[A-Z]{2}\s+\d{5}/.test(addr)) {
      counts.set(addr, (counts.get(addr) || 0) + 1)
    }
  }
  let best: string | null = null
  let bestCount = 0
  for (const [addr, count] of counts) {
    if (count > bestCount) {
      best = addr
      bestCount = count
    }
  }
  return best
}

const STREET_ADDRESS_TAIL_RE =
  /(\d{1,6}\s+[^,]+(?:\s*,\s*[^,]+){0,3},\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?)\s*$/

/** True for street-style addresses like "26 E 60th St, New York, NY 10022". */
export function looksLikeStreetAddress(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length < 8) return false
  if (/^https?:\/\//i.test(cleaned)) return false

  // "Café Name, 26 E 60th St, New York, NY 10022" is name+address, not a pure street line.
  if (splitNameAndAddress(cleaned)) return false

  const hasStreetNumber = /^\d{1,6}\s+\S+/.test(cleaned)
  const hasCityStateZip = /,\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*$/.test(cleaned)
  const hasStreetType = /\b(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Way|Ct|Court|Ln|Lane|Pl|Place|Ter|Terrace|Pkwy|Parkway|Hwy|Highway)\b/i.test(cleaned)
  const hasCommaParts = cleaned.split(',').filter(Boolean).length >= 2

  if (hasStreetNumber && (hasCityStateZip || hasStreetType)) return true
  if (hasStreetNumber && hasCommaParts) return true
  if (hasCityStateZip && hasStreetType) return true
  return false
}

const CITY_STATE_ZIP_TAIL_RE =
  /,\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*$/

/**
 * Split "Café Bilboquet, 26 E 60th St, New York, NY 10022" into venue + street address.
 * Also handles airport/terminal pins without a street number:
 * "The Dearborn, ORD Terminal 5, Chicago, IL 60666".
 * Common in Google Maps share cards / place path titles / q= shortlinks.
 */
export function splitNameAndAddress(text: string): { name: string; address: string } | null {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length < 12) return null
  if (/^https?:\/\//i.test(cleaned)) return null

  // "Name, 123 Street …, City, ST ZIP"
  const withComma = cleaned.match(
    /^(.+?),\s*(\d{1,6}\s+.+?,\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?)\s*$/,
  )
  if (withComma) {
    const name = withComma[1].trim()
    const address = withComma[2].trim()
    if (name && !/^\d/.test(name) && /^\d{1,6}\s+\S+/.test(address)) {
      return { name, address }
    }
  }

  // "Name 123 Street …, City, ST ZIP" (no comma after venue)
  const spaced = cleaned.match(STREET_ADDRESS_TAIL_RE)
  if (spaced && spaced.index != null && spaced.index > 0) {
    const name = cleaned.slice(0, spaced.index).replace(/[,\s]+$/, '').trim()
    const address = spaced[1].trim()
    if (name && !/^\d/.test(name) && address) {
      return { name, address }
    }
  }

  // "Name, ORD Terminal 5, Chicago, IL 60666" / "Name, Chicago, IL 60666"
  // (no street number — common for airport, mall, and campus pins)
  if (CITY_STATE_ZIP_TAIL_RE.test(cleaned)) {
    const parts = cleaned.split(',').map(p => p.trim()).filter(Boolean)
    // Need venue + city + state(+zip). Reject bare "City, ST ZIP".
    if (parts.length >= 3) {
      const firstComma = cleaned.indexOf(',')
      const name = cleaned.slice(0, firstComma).trim()
      const address = cleaned.slice(firstComma + 1).trim()
      if (name && address && !/^\d/.test(name) && CITY_STATE_ZIP_TAIL_RE.test(`, ${address}`)) {
        return { name, address }
      }
    }
  }

  return null
}

function streetLineFromAddress(address: string): string {
  const area = toGoogleLocationArea(address)
  if (area) {
    const idx = address.toLowerCase().lastIndexOf(area.toLowerCase())
    if (idx > 0) {
      return address.slice(0, idx).replace(/,\s*$/, '').trim()
    }
  }
  return address
    .replace(/,\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*$/, '')
    .trim()
}

function applyNameOrAddress(
  decoded: string,
  current: { name: string; address: string; cityHint: string },
) {
  const split = splitNameAndAddress(decoded)
  if (split) {
    if (!current.name) current.name = split.name
    if (!current.address) current.address = split.address
    return
  }
  if (looksLikeStreetAddress(decoded) || looksLikeCityStateLocality(decoded)) {
    if (!current.address) current.address = decoded
    return
  }
  const citySuffix = splitVenueAndCitySuffix(decoded)
  if (citySuffix) {
    if (!current.name) current.name = citySuffix.name
    if (!current.cityHint) current.cityHint = citySuffix.city
    return
  }
  if (!current.name) current.name = decoded
}

/** Extract place name / address / coords / ids from a (possibly resolved) Google Maps URL. */
export function parseGoogleMapsUrl(urlText: string): ParsedGoogleMapsUrl {
  const url = coerceGoogleMapsUrl(urlText.trim())
  const current = { name: '', address: '', cityHint: '' }
  let lat: number | null = null
  let lng: number | null = null
  let placeId = ''

  const placePath = url.match(/\/maps\/place\/([^/@]+)/i)
  if (placePath?.[1] && !/^(?:data|search|dir)$/i.test(placePath[1])) {
    applyNameOrAddress(decodePlaceName(placePath[1]), current)
  }

  const atCoords = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
  if (atCoords) {
    lat = parseFloat(atCoords[1])
    lng = parseFloat(atCoords[2])
  }

  const bangCoords = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)
  if (bangCoords) {
    lat = parseFloat(bangCoords[1])
    lng = parseFloat(bangCoords[2])
  }

  try {
    const parsed = new URL(url)
    const q = parsed.searchParams.get('q') || parsed.searchParams.get('query')
    if (q) {
      const qCoords = q.match(/^(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)$/)
      if (qCoords) {
        lat = parseFloat(qCoords[1])
        lng = parseFloat(qCoords[2])
      } else if (!/^https?:\/\//i.test(q)) {
        applyNameOrAddress(decodePlaceName(q), current)
      }
    }
    const cid = parsed.searchParams.get('cid')
    if (cid) placeId = `cid:${cid}`
    const formalPlaceId = parsed.searchParams.get('place_id') || parsed.searchParams.get('query_place_id')
    if (formalPlaceId) placeId = formalPlaceId
    const ftidParam = parsed.searchParams.get('ftid')
    if (ftidParam && /^0x[0-9a-fA-F]+:0x[0-9a-fA-F]+$/i.test(ftidParam) && !placeId) {
      placeId = ftidParam
    }
  } catch {
    // ignore
  }

  const ftid = url.match(/!1s(0x[0-9a-fA-F]+:0x[0-9a-fA-F]+)/)
  if (ftid?.[1] && !placeId) placeId = ftid[1]

  let { name, address, cityHint } = current
  const searchQuery = extractGoogleMapsSearchQuery(url) || ''

  if (!placeId && lat != null && lng != null) {
    placeId = `geo:${lat.toFixed(5)},${lng.toFixed(5)}`
  }
  if (!placeId && (name || address)) {
    placeId = `name:${(name || address).toLowerCase()}`
  }

  // Locality-only q= pins ("Tarrytown, NY 10591"): keep as address, never as venue.
  if (name && looksLikeCityStateLocality(name)) {
    if (!address) address = name
    name = ''
  }

  // Address-only street pins (common mobile Maps share): keep street as weak venue name.
  // City/state(/zip) locality pins stay nameless so Location gets the city instead.
  if (!name && address && !looksLikeCityStateLocality(address)) {
    name = streetLineFromAddress(address)
  }

  return { name, address, cityHint, searchQuery, lat, lng, placeId, url }
}

/**
 * Normalize place fields so "Café Bilboquet, 26 E 60th St, New York, NY 10022"
 * becomes name=Café Bilboquet, location=New York, NY.
 */
export function normalizeGooglePlaceFields(input: {
  name?: string
  address?: string
  location?: string
  placeId?: string
  locationLocal?: string
  locationEn?: string
}): GooglePlaceInfo {
  let name = (input.name || '').trim()
  let address = (input.address || '').trim()
  let location = (input.location || '').trim()

  const fromName = splitNameAndAddress(name)
  if (fromName) {
    name = fromName.name
    if (!address) address = fromName.address
  }

  // City pin pasted as the "name" (e.g. shortlink q=Tarrytown,+NY+10591).
  if (looksLikeCityStateLocality(name)) {
    if (!address) address = name
    if (!location) location = toGoogleLocationArea(name)
    name = ''
  }

  if (!address) {
    const fromLocation = splitNameAndAddress(location)
    if (fromLocation) {
      if (!name) name = fromLocation.name
      address = fromLocation.address
    }
  }

  if (looksLikeCityStateLocality(address) && !location) {
    location = toGoogleLocationArea(address)
  }

  if (!location && address) {
    location = toGoogleLocationArea(address)
  }

  // Don't keep a locality label in Venue when Location already has the city.
  if (name && looksLikeCityStateLocality(name)) {
    name = ''
  }

  const locationLocal = (input.locationLocal || '').trim()
  const locationEn = (input.locationEn || '').trim()

  return {
    name,
    location,
    address,
    placeId: input.placeId || '',
    ...(locationLocal ? { locationLocal } : {}),
    ...(locationEn ? { locationEn } : {}),
  }
}

/** US-style short area: "Madison, WI" from a full address line. */
export function toGoogleLocationArea(address: string): string {
  const cleaned = address.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''

  // "123 Main St, Madison, WI 53703" or "Madison, WI 53703"
  const withZip = cleaned.match(/([A-Za-z .'-]+),\s*([A-Z]{2})\s+\d{5}(?:-\d{4})?\s*$/)
  if (withZip) return `${withZip[1].trim()}, ${withZip[2]}`

  // "Madison, WI"
  const cityState = cleaned.match(/([A-Za-z .'-]+),\s*([A-Z]{2})\s*$/)
  if (cityState) return `${cityState[1].trim()}, ${cityState[2]}`

  // "Madison, Wisconsin, USA"
  const cityStateName = cleaned.match(/([A-Za-z .'-]+),\s*([A-Za-z .]+?)(?:,|\s*$)/)
  if (cityStateName && /usa|united states/i.test(cleaned)) {
    return `${cityStateName[1].trim()}, ${cityStateName[2].trim()}`
  }

  const parts = cleaned.split(',').map(p => p.trim()).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}, ${parts[parts.length - 1].replace(/\s+\d{5}(?:-\d{4})?$/, '')}`.replace(/,\s*$/, '')
  }

  return cleaned
}

/**
 * Parse Google Maps share text, e.g.
 * Chipotle Mexican Grill
 * 351 State St, Madison, WI
 * https://maps.app.goo.gl/xxxxx
 */
export function parseGoogleShareText(text: string): GoogleShareParse | null {
  const url = findGoogleMapsUrlInText(text)
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !GOOGLE_URL_IN_TEXT_RE.test(line))

  const collapsed = text.replace(/\s+/g, ' ').trim()
  const withoutUrl = collapsed.replace(GOOGLE_URL_IN_TEXT_RE, '').trim()

  if (!url && !withoutUrl) return null

  if (lines.length >= 2) {
    const addressIdx = lines.findIndex(line =>
      looksLikeStreetAddress(line)
      || splitNameAndAddress(line)
      || /\d/.test(line)
      || /,\s*[A-Z]{2}\b/.test(line)
      || /\b(?:St|Ave|Blvd|Rd|Dr|Way|Ct)\b/i.test(line),
    )
    if (addressIdx >= 0) {
      let address = lines[addressIdx]
      let name = lines.find((_, i) => i !== addressIdx) || lines[0]
      const embedded = splitNameAndAddress(address)
      if (embedded) {
        name = embedded.name
        address = embedded.address
      } else if (looksLikeStreetAddress(name) && !looksLikeStreetAddress(address)) {
        const swap = name
        name = address
        address = swap
      }
      if (url && isStreetOnlyVenueName(name, address)) {
        return { address, url }
      }
      return url ? { name, address, url } : { name, address, url: '' }
    }
    return url
      ? { name: lines[0], address: lines[1], url }
      : { name: lines[0], address: lines[1], url: '' }
  }

  if (lines.length === 1) {
    const only = lines[0]
    if (!looksLikeGoogleMapsUrl(only)) {
      const split = splitNameAndAddress(only)
      if (split) return url ? { ...split, url } : { ...split, url: '' }
      if (looksLikeStreetAddress(only) || looksLikeCityStateLocality(only)) {
        // With a Maps URL, leave name empty so lookup can fill the real venue
        // (otherwise we stick the street/locality line in Venue, e.g. "370 8th Ave"
        // or "Tarrytown, NY 10591").
        return url
          ? { address: only, url }
          : looksLikeCityStateLocality(only)
            ? { address: only, url: '' }
            : { address: only, name: streetLineFromAddress(only), url: '' }
      }
      if (url) return { name: only, url }
    }
  }

  if (!url) {
    const split = splitNameAndAddress(withoutUrl)
    if (split) return { ...split, url: '' }
    return null
  }

  // Strip leftover query crumbs if the URL regex missed them.
  const cleanedWithoutUrl = withoutUrl.replace(/^\?[\w&=%-]+$/, '').trim()
  if (!cleanedWithoutUrl) return { url }

  const split = splitNameAndAddress(cleanedWithoutUrl)
  if (split) return { ...split, url }

  const addrMatch = cleanedWithoutUrl.match(/(\d{1,5}\s+.+,\s*[A-Za-z .'-]+,\s*[A-Z]{2}(?:\s+\d{5})?)$/)
  if (addrMatch) {
    const address = addrMatch[1].trim()
    const name = cleanedWithoutUrl.slice(0, addrMatch.index).trim()
    if (name && !isStreetOnlyVenueName(name, address)) return { name, address, url }
    return { address, url }
  }

  if (cleanedWithoutUrl && !isStreetOnlyVenueName(cleanedWithoutUrl)) {
    return { name: cleanedWithoutUrl, url }
  }
  return { url }
}
