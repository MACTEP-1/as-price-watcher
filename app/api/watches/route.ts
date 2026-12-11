import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseRouteClient, createSupabaseServiceClient } from '@/lib/supabase/server'
import { getWatchesWithPrices } from '@/lib/watches'
import { getCheapestFare, isPinnedMiss } from '@/lib/flights'
import { getCheapestMilesPrice } from '@/lib/miles'
import { priceCheckRow, googleHistoryRows } from '@/lib/price-check-row'
import { normaliseFlightList, pinnedFareScope } from '@/lib/format'
import { canExcludeBasic } from '@/lib/airports'
import type { CabinClass } from '@/types'

export async function GET() {
  const supabase = await createSupabaseRouteClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    // Same enrichment the dashboard uses, so a native client gets an
    // identical shape without reimplementing the join.
    const watches = await getWatchesWithPrices(supabase, user.id)
    return NextResponse.json(watches)
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const supabase = await createSupabaseRouteClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { origin, destination, departDate, returnDate, cabinClass, maxStops, fareScope, outboundFlights, returnFlights, excludeBasic, replacesWatchId } = body

  if (!origin || !destination || !departDate) {
    return NextResponse.json({ error: 'origin, destination, and departDate are required' }, { status: 400 })
  }
  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) {
    return NextResponse.json({ error: 'origin and destination must be 3-letter IATA codes' }, { status: 400 })
  }
  if (new Date(departDate) < new Date()) {
    return NextResponse.json({ error: 'departDate must be in the future' }, { status: 400 })
  }

  /**
   * Trip type is encoded by return_date: null = one-way, set = round trip.
   * There is deliberately no trip_type column — two sources of truth for one
   * fact drift apart.
   *
   * A same-day return is legitimate (a business day-trip) but only when
   * chosen: the form makes that explicit and warns. A return BEFORE the
   * departure is nonsense.
   */
  const normalisedReturn = returnDate ? returnDate : null
  if (normalisedReturn && normalisedReturn < departDate) {
    return NextResponse.json(
      { error: 'returnDate cannot be before departDate' },
      { status: 400 }
    )
  }

  /**
   * Stop limit (migration 006): absent/null = any, else 0 (nonstop only),
   * 1 or 2. Part of the itinerary's identity, so it's validated here and
   * again by the itineraries_max_stops_check constraint.
   */
  const normalisedMaxStops: number | null =
    maxStops === undefined || maxStops === null ? null : maxStops
  if (normalisedMaxStops !== null && ![0, 1, 2].includes(normalisedMaxStops)) {
    return NextResponse.json(
      { error: 'maxStops must be 0 (nonstop), 1, 2, or omitted for any' },
      { status: 400 }
    )
  }

  /**
   * What to track (migration 010): 'alaska_only' (all-Alaska trip, the
   * default since 2026-10-22) or 'alaska_leg' (any trip with an Alaska
   * flight — on a round trip the return can be another airline). Part of
   * the itinerary's identity, like the stop limit.
   */
  const normalisedFareScope: 'alaska_only' | 'alaska_leg' =
    fareScope === undefined || fareScope === null ? 'alaska_only' : fareScope
  if (!['alaska_only', 'alaska_leg'].includes(normalisedFareScope)) {
    return NextResponse.json(
      { error: "fareScope must be 'alaska_only', 'alaska_leg', or omitted" },
      { status: 400 }
    )
  }

  /**
   * Pinned flights (migration 012): optional exact flight numbers. They
   * decide what's priced, so when present the stop limit is dropped and
   * the fare scope follows from the flights themselves (pinnedFareScope) —
   * otherwise the same pin chosen with different form settings would make
   * duplicate itineraries that price the identical thing.
   */
  const pinOut = normaliseFlightList(outboundFlights)
  const pinRet = normaliseFlightList(returnFlights)
  if (pinOut === 'invalid' || pinRet === 'invalid') {
    return NextResponse.json(
      { error: 'Flights must look like "AS326" — up to 4 per direction' },
      { status: 400 }
    )
  }
  if (pinRet && (!pinOut || !normalisedReturn)) {
    return NextResponse.json(
      { error: 'A return flight needs a round trip and an outbound flight' },
      { status: 400 }
    )
  }
  /**
   * Skip Saver / basic economy (migration 013): optional, true or absent.
   * SerpApi supports it only for US domestic economy, so anything else is
   * refused rather than silently ignored — a watch must never claim
   * "no Saver" for a price that may well be a Saver fare.
   */
  if (excludeBasic !== undefined && excludeBasic !== null && typeof excludeBasic !== 'boolean') {
    return NextResponse.json({ error: 'excludeBasic must be true, false or omitted' }, { status: 400 })
  }
  const wantsNoSaver = excludeBasic === true
  if (wantsNoSaver && !canExcludeBasic(origin, destination, cabinClass ?? 'economy')) {
    return NextResponse.json(
      { error: 'Skipping Saver fares works only for economy on US domestic routes' },
      { status: 400 }
    )
  }

  /**
   * "Change…" (watch page): the form sends the id of the watch being
   * edited. The edited settings are a different itinerary with its own
   * history (see watchFormParams), so a change = create this watch, then
   * archive that one (status 'removed', so it shows in Archive with its
   * history). Checked BEFORE anything is created: it must be the caller's
   * own active watch — RLS limits the select to their rows anyway.
   */
  let replacing: { id: string; itinerary_id: string } | null = null
  if (replacesWatchId !== undefined && replacesWatchId !== null) {
    if (typeof replacesWatchId !== 'string' || !/^[0-9a-f-]{36}$/i.test(replacesWatchId)) {
      return NextResponse.json({ error: 'replacesWatchId must be a watch id' }, { status: 400 })
    }
    const { data: old } = await supabase
      .from('watches')
      .select('id, itinerary_id, status')
      .eq('id', replacesWatchId)
      .eq('user_id', user.id)
      .maybeSingle()
    if (!old || old.status !== 'active') {
      return NextResponse.json({ error: 'The watch being changed no longer exists or is already archived' }, { status: 404 })
    }
    replacing = { id: old.id, itinerary_id: old.itinerary_id }
  }

  const effectiveMaxStops = pinOut ? null : normalisedMaxStops
  const effectiveFareScope = pinOut
    ? pinnedFareScope(pinOut, pinRet, !!normalisedReturn)
    : normalisedFareScope

  /**
   * Find-or-create the itinerary. This is a SECURITY DEFINER function rather
   * than a direct insert: granting users INSERT on `itineraries` would let
   * anyone write arbitrary rows into a table shared by every user. The
   * function also resolves the race where two users create the same
   * itinerary simultaneously.
   */
  const { data: itineraryId, error: itineraryError } = await supabase.rpc(
    'find_or_create_itinerary',
    {
      p_origin: origin,
      p_destination: destination,
      p_depart_date: departDate,
      p_return_date: normalisedReturn,
      p_cabin_class: cabinClass ?? 'economy',
      p_max_stops: effectiveMaxStops,
      // All-Alaska unless the form asked otherwise (see above). A different
      // scope is a separate itinerary, never a merge.
      p_fare_scope: effectiveFareScope,
      p_outbound_flights: pinOut,
      p_return_flights: pinRet,
      // Sent only when true, so a plain watch keeps working even before
      // migration 013 is applied (the 9-argument function).
      ...(wantsNoSaver ? { p_exclude_basic: true } : {}),
    }
  )

  if (itineraryError || !itineraryId) {
    return NextResponse.json(
      { error: itineraryError?.message ?? 'Could not resolve itinerary' },
      { status: 500 }
    )
  }

  // A "change" that changes nothing would create a duplicate and archive the
  // original — say so instead.
  if (replacing && replacing.itinerary_id === itineraryId) {
    return NextResponse.json(
      { error: 'Nothing changed — this is the same watch. Adjust something, or go back.' },
      { status: 400 }
    )
  }

  // One active watch per user per itinerary.
  const { data: existing } = await supabase
    .from('watches')
    .select('id')
    .eq('user_id', user.id)
    .eq('itinerary_id', itineraryId)
    .eq('status', 'active')
    .maybeSingle()

  if (existing) {
    return NextResponse.json(
      { error: 'You already have an active watch for this route and date', id: existing.id },
      { status: 409 }
    )
  }

  const { data, error } = await supabase
    .from('watches')
    .insert({
      user_id: user.id,
      itinerary_id: itineraryId,
      status: 'active',
    })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // The edited watch exists — now archive the one it replaces. Same update
  // as "Remove watch" (app/api/watches/[id]/route.ts). If this fails the
  // user simply has both for a moment; the new one is what they asked for,
  // so report it rather than fail the whole request.
  let replaced = false
  if (replacing) {
    const { error: archiveError } = await supabase
      .from('watches')
      .update({ status: 'removed' })
      .eq('id', replacing.id)
      .eq('user_id', user.id)
    if (archiveError) console.error('[watches] archiving the replaced watch failed:', archiveError)
    else replaced = true
  }

  // ── First price check, right now ────────────────────────────────────
  // A brand-new watch otherwise shows nothing until tomorrow's cron run —
  // an unfriendly first impression. Only worth doing (and only worth the
  // SerpApi quota) when this itinerary has no history yet; if it's shared
  // with an existing watcher, their price data already answers the same
  // question for free. `itineraryId` here is never arbitrary user input —
  // it's the id this exact request just had RLS confirm belongs to the
  // watch it created a moment ago, via the normal user-scoped client. The
  // service-role client below is used ONLY for the one insert that requires
  // it (price_checks has no insert policy for regular users — see
  // supabase/schema.sql), never for anything shaped by what the caller sent.
  //
  // Best-effort: if this fails for any reason, the watch is already created
  // and saved — surfacing that failure to the client would be worse than
  // just falling back to "wait for the next cron run," so this only logs.
  try {
    const { count } = await supabase
      .from('price_checks')
      .select('id', { count: 'exact', head: true })
      .eq('itinerary_id', itineraryId)

    if (!count) {
      const [cashResult, milesResult] = await Promise.allSettled([
        getCheapestFare({
          origin,
          destination,
          departDate,
          returnDate: normalisedReturn,
          cabinClass: (cabinClass ?? 'economy') as CabinClass,
          maxStops: effectiveMaxStops,
          fareScope: effectiveFareScope,
          outboundFlights: pinOut,
          returnFlights: pinRet,
          excludeBasic: wantsNoSaver,
        }),
        getCheapestMilesPrice({
          origin,
          destination,
          departDate,
          cabinClass: (cabinClass ?? 'economy') as CabinClass,
        }),
      ])

      const cash = cashResult.status === 'fulfilled' ? cashResult.value : null
      const miles = milesResult.status === 'fulfilled' ? milesResult.value : null

      const serviceClient = createSupabaseServiceClient()
      // Same row builder as the cron (lib/price-check-row.ts). This insert
      // used to be hand-written separately and missed the competitor
      // columns added in 56818d0 — every new watch's first check lacked them.
      const { error: checkInsertError } = await serviceClient
        .from('price_checks')
        .insert(priceCheckRow(itineraryId, cash, miles, { cashFailed: cashResult.status === 'rejected' }))

      if (checkInsertError) {
        console.error('[watches] immediate price check insert failed:', checkInsertError)
      }

      // Head start from Google's price history — all-Alaska results only
      // (see googleHistoryRows). Costs no extra search: it came back with
      // the check above. A failure here only loses the head start.
      const seed = googleHistoryRows(itineraryId, isPinnedMiss(cash) ? undefined : cash?.priceHistory)
      if (!checkInsertError && seed.length > 0) {
        const { error: seedError } = await serviceClient.from('price_checks').insert(seed)
        if (seedError) console.error('[watches] price history seed insert failed:', seedError)
      }
    }
  } catch (err) {
    console.error('[watches] immediate price check failed:', err)
  }

  return NextResponse.json(replacing ? { ...data, replaced } : data, { status: 201 })
}
