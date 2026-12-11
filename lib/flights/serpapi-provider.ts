/**
 * SerpApi Google Flights provider
 *
 * Sign up: https://serpapi.com
 *   Free tier:   250 searches/month
 *   Starter:     $25/mo for 1,000 searches
 *
 * Env vars:
 *   SERPAPI_KEY            (required)
 *   SERPAPI_STRICT_AS      (optional) "true" = return null when no Alaska
 *                          flight exists on the route, instead of falling
 *                          back to the cheapest flight on any carrier.
 *
 * Quota math (one daily cron run): a legacy 'alaska_leg' itinerary costs
 * 1 search per day; an 'alaska_only' one (every watch created from
 * 2026-10-22) costs 2 — the Alaska-only search plus an unfiltered one for
 * the "cheaper elsewhere" line. Free tier 250/month ≈ 4 alaska_only
 * itineraries at once. Creating a watch spends the same once more.
 */

import type { FlightPriceProvider, FlightSearchParams, CashFareResult, PinnedMiss } from './types'
import type { FlightLeg, FlightSighting } from '@/types'
import { pinnedFareScope } from '../format'

const SERPAPI_URL = 'https://serpapi.com/search'

// SerpApi travel_class: 1=economy 2=premium economy 3=business 4=first
const CABIN_MAP: Record<string, string> = {
  economy: '1',
  premium_economy: '2',
  business: '3',
  first: '4',
}

/** A SerpApi itinerary carries one or more legs in `flights[]`. */
interface SerpFlightLeg {
  airline?: string
  flight_number?: string
  departure_airport?: { id?: string; time?: string }
  arrival_airport?: { id?: string; time?: string }
}

interface SerpItinerary {
  price?: number
  total_duration?: number
  flights?: SerpFlightLeg[]
  layovers?: unknown[]
  /** Round trips: pass back to list this outbound's return options. */
  departure_token?: string
}

/**
 * Does this itinerary fly exactly these flights, in this order? Compared
 * without spaces and case-insensitively: SerpApi writes "AS 326", pins
 * are stored "AS326".
 */
function sameFlights(itin: SerpItinerary, pin: string[]): boolean {
  const flights = (itin.flights ?? []).map((l) => (l.flight_number ?? '').replace(/\s+/g, '').toUpperCase())
  return flights.length === pin.length && flights.every((f, i) => f === pin[i].toUpperCase())
}

/** `flight_number` comes back as "AS 1234". Marketing carrier = the prefix. */
function carrierOf(leg: SerpFlightLeg | undefined): string | null {
  const raw = leg?.flight_number?.trim()
  if (!raw) return null
  const match = raw.match(/^([A-Z0-9]{2})\s*\d+/i)
  return match ? match[1].toUpperCase() : null
}

/**
 * How Google names the marketing carrier, e.g. "United". Falls back to the
 * two-letter code when the name is missing, so the UI always has something
 * to print next to a competitor price.
 */
function airlineNameOf(itin: SerpItinerary): string | null {
  const leg = itin.flights?.[0]
  return leg?.airline ?? carrierOf(leg) ?? null
}

interface SearchResult {
  itineraries: SerpItinerary[]
  priceHistory: { at: string; price: number }[]
}

function isAlaska(itin: SerpItinerary): boolean {
  return (itin.flights ?? []).some(
    (leg) => carrierOf(leg) === 'AS' || leg.airline === 'Alaska Airlines'
  )
}

/**
 * Zero-padded sort key so "AS281" sorts before "AS1000" (a plain string
 * compare would put "AS1000" first).
 */
function flightKey(itin: SerpItinerary): string {
  const raw = itin.flights?.[0]?.flight_number?.replace(/\s+/g, '') ?? ''
  const match = raw.match(/^([A-Z0-9]{2})(\d+)$/i)
  return match ? `${match[1].toUpperCase()}${match[2].padStart(5, '0')}` : raw
}

/**
 * Deterministic ordering. Google Flights routinely returns several Alaska
 * nonstops in the same fare bucket, and SerpApi's result order is not stable
 * between calls — so picking "the first cheapest" made the stored
 * flight_number flip between equal-priced flights while the price never
 * moved. Tie-break explicitly: cheapest → fewest stops → shortest → lowest
 * flight number.
 */
function compareItineraries(a: SerpItinerary, b: SerpItinerary): number {
  if (a.price !== b.price) return a.price! - b.price!

  const aLegs = a.flights?.length ?? Number.MAX_SAFE_INTEGER
  const bLegs = b.flights?.length ?? Number.MAX_SAFE_INTEGER
  if (aLegs !== bLegs) return aLegs - bLegs

  const aDur = a.total_duration ?? Number.MAX_SAFE_INTEGER
  const bDur = b.total_duration ?? Number.MAX_SAFE_INTEGER
  if (aDur !== bDur) return aDur - bDur

  return flightKey(a).localeCompare(flightKey(b))
}

export class SerpApiFlightProvider implements FlightPriceProvider {
  async getCheapestFare(params: FlightSearchParams): Promise<CashFareResult | PinnedMiss | null> {
    if (params.outboundFlights?.length) return this.getPinnedFare(params)

    if (params.fareScope !== 'alaska_only') {
      const { itineraries: all } = await this.search(params)
      return all.length ? pickAlaskaLeg(all) : null
    }

    // ── All-Alaska (migration 010, user's choice 2026-10-22) ───────────
    // Why: the legacy pick below takes the cheapest itinerary with ANY
    // Alaska leg — on a round trip only the OUTBOUND is visible, so SEA→TPA
    // tracked "$688 Alaska" that was really AS 326 out + Delta DL 1090
    // back (confirmed on Google Flights 10/22), while an Alaska round trip
    // cost $854–932. So: one search restricted to Alaska for the tracked
    // price, plus one unfiltered search for the cheaper-elsewhere line.
    // In parallel, each under its own 8s timeout.
    const [alaskaOnly, unfiltered] = await Promise.allSettled([
      this.search(params, 'AS'),
      this.search(params),
    ])

    // A failed Alaska-only search is an error, not a reason to substitute a
    // different kind of price: one missing day beats a series that quietly
    // mixes "Alaska round trip" with "Alaska there, anyone back".
    if (alaskaOnly.status === 'rejected') throw alaskaOnly.reason
    const others = unfiltered.status === 'fulfilled' ? unfiltered.value.itineraries : []

    if (alaskaOnly.value.itineraries.length === 0) {
      // No all-Alaska trip exists for this search (e.g. ZRH→SEA). Fall back
      // to the legacy pick — the row's fare_scope then says what it is, and
      // the card says the return may be another airline.
      if (unfiltered.status === 'rejected') throw unfiltered.reason
      return others.length ? pickAlaskaLeg(others) : null
    }

    const best = [...alaskaOnly.value.itineraries].sort(compareItineraries)[0]

    // Rival: cheapest itinerary flying NO Alaska leg outbound. Excludes the
    // mixed AS-out/DL-back trips — "Alaska Airlines has it for $688" would
    // be nonsense next to an Alaska price. Null if the unfiltered search
    // failed: the tracked price is still good, the context just goes
    // missing for a day.
    const rival = others
      .filter((it) => !isAlaska(it) && it.price! < best.price!)
      .sort(compareItineraries)[0]

    return {
      ...toResult(best, rival ?? null, 'alaska_only'),
      // Same filtered search, so Google's history describes the same thing
      // we track — the head start for a new watch (lib/price-check-row.ts
      // googleHistoryRows). Verified 10/22: its last point ($854) equalled
      // the cheapest all-Alaska trip returned.
      priceHistory: alaskaOnly.value.priceHistory,
    }
  }

  /**
   * Pinned flights (migration 012, user's request 10/23): price EXACTLY
   * the flights asked for, never a substitute.
   *
   * One unfiltered search (no stop limit — the flights decide), then the
   * itinerary whose outbound flight numbers match the pin in order. Its
   * `price` is already a round-trip total, paired with Google's cheapest
   * return — right when only the outbound is pinned. When the return is
   * pinned too, a second call with that itinerary's departure_token lists
   * the returns, each priced as the full round trip, and the match is the
   * price. 1 search, or 2 with a pinned return.
   *
   * Pinned flight not on sale that day (sold out, cancelled, schedule
   * change) → null: the check stores no price rather than another
   * flight's. The rival is the cheapest itinerary with no Alaska leg, as
   * for all-Alaska watches. No priceHistory: Google's history for an
   * unfiltered search is any airline's cheapest fare, not this flight.
   */
  private async getPinnedFare(params: FlightSearchParams): Promise<CashFareResult | PinnedMiss | null> {
    const outPin = params.outboundFlights!
    const retPin = params.returnDate && params.returnFlights?.length ? params.returnFlights : null
    const { itineraries: all } = await this.search({ ...params, maxStops: null })

    // Not listed is not a failure (a failed search throws): say where each
    // pinned flight DID appear that day, so lib/schedule.ts can tell a
    // cancelled flight from a broken connection (both seen 12/05, when
    // Alaska's March schedule changed under SEA→LAS and LAS→PAE).
    const outbound = all.find((it) => sameFlights(it, outPin))
    if (!outbound) return { notListed: true, direction: 'outbound', sightings: sightingsOf(all, outPin) }

    let priced: SerpItinerary = outbound
    let returnLegs: FlightLeg[] | undefined
    if (retPin) {
      if (!outbound.departure_token) return { notListed: true, direction: 'return', sightings: retPin.map(missing) }
      const { itineraries: returns } = await this.search(
        { ...params, maxStops: null },
        undefined,
        outbound.departure_token
      )
      const ret = returns.find((it) => sameFlights(it, retPin))
      if (!ret) return { notListed: true, direction: 'return', sightings: sightingsOf(returns, retPin) }
      // The return listing's price is the whole round trip for this pair;
      // the legs/duration we keep describing the OUTBOUND, as everywhere.
      priced = { ...outbound, price: ret.price }
      returnLegs = (ret.flights ?? []).map(legOf)
    }

    // 'alaska_only' only when every pinned flight is Alaska and nothing is
    // left unpinned — see pinnedFareScope (shared with the API).
    const scope = pinnedFareScope(outPin, retPin, !!params.returnDate)

    // Like for like: a rival may have no more stops than the pinned
    // outbound. The search above runs without a stop limit (the pin decides
    // what's priced), so without this a pinned nonstop drew "cheaper
    // elsewhere" from a one-stop fare — SFO→PVR AS 679 vs American's $408
    // connection, 10/23 — while the same trip watched as "nonstop only"
    // (stop limit in the search itself) showed no rival.
    const pinnedStops = outPin.length - 1
    const rival = all
      .filter(
        (it) =>
          !isAlaska(it) &&
          it.price! < priced.price! &&
          (it.flights?.length ?? Number.MAX_SAFE_INTEGER) - 1 <= pinnedStops
      )
      .sort(compareItineraries)[0]

    const result = toResult(priced, rival ?? null, scope)
    return returnLegs ? { ...result, returnLegs } : result
  }

  /**
   * One SerpApi Google Flights request. Returns every priced itinerary
   * (best_flights + other_flights), [] when Google has no results, and
   * throws on anything else (quota, HTTP, timeout).
   */
  private async search(
    params: FlightSearchParams,
    includeAirlines?: string,
    departureToken?: string
  ): Promise<SearchResult> {
    const apiKey = process.env.SERPAPI_KEY
    if (!apiKey) throw new Error('SERPAPI_KEY env var is not set')

    const query = new URLSearchParams({
      engine: 'google_flights',
      api_key: apiKey,
      departure_id: params.origin,
      arrival_id: params.destination,
      outbound_date: params.departDate,
      currency: 'USD',
      hl: 'en',
      gl: 'us',
      adults: String(params.adults ?? 1),
      travel_class: CABIN_MAP[params.cabinClass] ?? '1',
      // 1 = round trip, 2 = one way
      type: params.returnDate ? '1' : '2',
    })

    if (params.returnDate) query.set('return_date', params.returnDate)

    // SerpApi's `stops`: 0 = any (its default), 1 = nonstop only, 2 = 1 stop
    // or fewer, 3 = 2 stops or fewer — i.e. our max_stops + 1. Filtering
    // happens inside the same single search, so a stop limit costs no extra
    // quota. If no Alaska itinerary fits the limit, the fallback below picks
    // the cheapest fitting itinerary on any airline (user's choice, 09/24);
    // the card then says "no Alaska leg" (lib/format.ts).
    if (params.maxStops != null) query.set('stops', String(params.maxStops + 1))

    // 'AS' for the all-Alaska search (migration 010). Google then returns
    // only itineraries whose every flight is Alaska — the round trip
    // alaskaair.com itself would sell.
    if (includeAirlines) query.set('include_airlines', includeAirlines)

    // Round trips: list the RETURN options for one chosen outbound — each
    // priced as the full round trip (pinned return flights, migration 012).
    if (departureToken) query.set('departure_token', departureToken)

    // Pinned flights need EVERY itinerary, not the first screen. By default
    // Google (so SerpApi) returns only what it shows before "View more
    // flights"; a specific connection is often behind that button. Measured
    // 11/25, SEA→LAS 3/15 one-way: default 21 itineraries, none via SAN, so
    // the pin AS 96 + AS 2018 was "not found" — show_hidden: 104 itineraries,
    // the pin at $224, exactly what Google Flights showed in the browser.
    // Cost: still one search credit; latency 1.5–4.8s in that test, inside
    // the 8s abort below. deep_search gave the same 104 itineraries, so it
    // isn't used. Unpinned searches keep the default: they want the
    // cheapest fare, which Google puts on the first screen anyway.
    if (params.outboundFlights?.length) query.set('show_hidden', 'true')

    // Skip Saver / basic economy (migration 013) — on EVERY search for the
    // itinerary (all-Alaska, unfiltered rival, pinned, pinned return), so
    // the tracked price, the rival and Google's price history all describe
    // the same kind of fare. Measured 11/25 SEA→LAS: AS 96 + AS 2018 $224
    // → $274, cheapest all-Alaska $214 → $264, and the price history's last
    // point followed the filter ($264). SerpApi: US domestic economy only.
    if (params.excludeBasic) query.set('exclude_basic', 'true')

    // Keep the request inside the cron's 30s budget.
    //
    // This was 20s, which did NOT achieve that: cron-job.org's timeout is a
    // hard 30s (their maximum — not raisable on this account), and the cron
    // route spends that budget on a cold start, several Supabase round trips
    // and, on an alert day, a Resend send. A single 20s fetch left no room,
    // and with the itinerary loop then running sequentially, two routes could
    // reach 40s on their own. That combination produced a real "Failed
    // (timeout)" on 2026-09-08 whose timing breakdown showed ~0s for DNS/
    // connect/TLS and the full 30s waiting on the response body.
    //
    // Measured latency against the live API is ~2s per search, so 8s is still
    // 4x headroom. Exceeding it now costs one null data point for one route on
    // one cycle — the run continues — instead of taking the whole check down.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)

    let data: any
    try {
      const res = await fetch(`${SERPAPI_URL}?${query}`, {
        signal: controller.signal,
      })

      // SerpApi signals quota exhaustion with 401/429 — worth surfacing loudly.
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`SerpApi HTTP ${res.status}: ${text.slice(0, 300)}`)
      }

      data = await res.json()
    } finally {
      clearTimeout(timer)
    }

    // SerpApi also returns 200 with an `error` string for "no results" cases.
    if (typeof data?.error === 'string') {
      if (/hasn't returned any results|no results/i.test(data.error)) return { itineraries: [], priceHistory: [] }
      throw new Error(`SerpApi error: ${data.error}`)
    }

    const all: SerpItinerary[] = [
      ...(data.best_flights ?? []),
      ...(data.other_flights ?? []),
    ].filter((it: SerpItinerary) => typeof it.price === 'number')

    // [[unix seconds, price], ...] — Google's lowest price for THIS search,
    // one point a day. Malformed points are dropped, not guessed at.
    const rawHistory: unknown = data.price_insights?.price_history
    const priceHistory = Array.isArray(rawHistory)
      ? rawHistory
          .filter(
            (pt): pt is [number, number] =>
              Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pt[1] > 0
          )
          .map(([ts, price]) => ({ at: new Date(ts * 1000).toISOString(), price }))
      : []

    return { itineraries: all, priceHistory }
  }
}

/**
 * The legacy pick ('alaska_leg' itineraries, and the fallback when no
 * all-Alaska trip exists): cheapest itinerary with ANY Alaska leg, else
 * cheapest on any airline.
 */
function pickAlaskaLeg(all: SerpItinerary[]): CashFareResult | null {
  const alaska = all.filter(isAlaska)

  if (alaska.length === 0 && process.env.SERPAPI_STRICT_AS === 'true') {
    return null
  }

  const candidates = alaska.length > 0 ? alaska : all

  // Sort a COPY — Array.sort mutates in place, and `candidates` is a live
  // reference to `alaska` or `all`. See compareItineraries above for why
  // this is a full sort rather than a cheaper "min by price" reduce:
  // ties have to break the same way on every call, or the stored
  // flight_number churns between equal-priced flights.
  const best = [...candidates].sort(compareItineraries)[0]

  // ── Cheapest on ANY airline, for context ───────────────────────────
  //
  // Free: `all` is already in hand — every carrier came back in the same
  // response and our own filter above is what narrows it to Alaska. On
  // SEA→TPA Nov 10–15 that discarded a $427 United fare while tracking
  // Alaska at $686, with nothing in the UI hinting it existed.
  //
  // Reported only when it genuinely beats the tracked fare AND isn't the
  // same itinerary: when the route has no Alaska service at all,
  // `candidates` IS `all`, so `best` is already the cheapest of any
  // airline and there is no "competitor" to name (`airline` on the row
  // describes it instead). Same deterministic ordering, so the airline
  // named doesn't churn between equal-priced rivals.
  const cheapestOverall = [...all].sort(compareItineraries)[0]
  const hasCheaperRival =
    cheapestOverall !== best && cheapestOverall.price! < best.price!

  return toResult(
    best,
    hasCheaperRival ? cheapestOverall : null,
    alaska.length > 0 ? 'alaska_leg' : 'any_airline'
  )
}

/** Shape the tracked itinerary (+ optional cheaper rival) into a result. */
function toResult(
  best: SerpItinerary,
  rival: SerpItinerary | null,
  fareScope: CashFareResult['fareScope']
): CashFareResult {
  const legs = best.flights ?? []
  const firstLeg = legs[0]

  // Even for a round trip, `flights[]` holds ONLY the outbound legs — the
  // return leg requires a second call with `departure_token`, which we skip
  // to stay inside quota. `price`, however, is already the full round-trip
  // fare. So stops/duration describe the outbound journey, and the price
  // covers both directions.
  const stops = Math.max(0, legs.length - 1)

  return {
    cashPrice: best.price!,
    currency: 'USD',
    flightNumber: firstLeg?.flight_number?.replace(/\s+/g, '') ?? null,
    durationMinutes: best.total_duration ?? null,
    stops,
    competitorCashPrice: rival ? rival.price! : null,
    competitorAirline: rival ? airlineNameOf(rival) : null,
    fareScope,
    // All legs, not just the first: on ZRH->SEA the tracked "Alaska
    // itinerary" started with Icelandair/LOT and only a later leg was AS,
    // so the first flight number alone misdescribed it (migration 005).
    legs: legs.map(legOf),
  }
}

/**
 * One stored leg. Times ("2027-03-15 13:59", local, as Google lists them)
 * are kept only when present, so rows and test fixtures without them keep
 * their old shape; lib/schedule.ts compares them day to day.
 */
function legOf(leg: SerpFlightLeg): FlightLeg {
  const out: FlightLeg = {
    flight: leg.flight_number?.replace(/\s+/g, '') ?? null,
    from: leg.departure_airport?.id ?? null,
    to: leg.arrival_airport?.id ?? null,
  }
  if (leg.departure_airport?.time) out.dep = leg.departure_airport.time
  if (leg.arrival_airport?.time) out.arr = leg.arrival_airport.time
  return out
}

function missing(flight: string): FlightSighting {
  return { flight: flight.toUpperCase(), from: null, to: null, dep: null, arr: null }
}

/** For each pinned flight, the first leg anywhere in these results that flies it. */
function sightingsOf(itineraries: SerpItinerary[], pin: string[]): FlightSighting[] {
  return pin.map((flight) => {
    const f = flight.toUpperCase()
    for (const it of itineraries) {
      for (const leg of it.flights ?? []) {
        if ((leg.flight_number ?? '').replace(/\s+/g, '').toUpperCase() === f) {
          return {
            flight: f,
            from: leg.departure_airport?.id ?? null,
            to: leg.arrival_airport?.id ?? null,
            dep: leg.departure_airport?.time ?? null,
            arr: leg.arrival_airport?.time ?? null,
          }
        }
      }
    }
    return missing(f)
  })
}
