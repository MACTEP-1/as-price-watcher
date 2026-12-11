/**
 * Schedule changes on pinned flights (lib/schedule.ts, migration 014).
 * Run with:  npx tsx lib/__tests__/schedule.test.mts
 *
 * Built from the real 12/11 results (Claude outputs/blank-price-test.mjs):
 *  - SEA→LAS 3/15, AS 96 + AS 2018: neither flight anywhere in 112
 *    itineraries → "no longer listed" (cancelled / renumbered / sold out);
 *  - LAS→PAE 3/17, AS 2024 + AS 1368: both still fly, but AS 2024 now
 *    leaves LAS 4:38 pm and AS 1368 leaves SAN 5:51 pm → connection broke.
 * Plus the user's choices: 2 not-listed checks in a row, 60-minute retimes.
 * Also the provider side: leg times stored, sightings on a miss.
 */
import scheduleModule from '../schedule.ts'
import providerModule from '../flights/serpapi-provider.ts'
import rowModule from '../price-check-row.ts'
import emailModule from '../email.ts'

const { evaluateSchedule, describeSightings, formatClock } = scheduleModule as unknown as typeof import('../schedule.ts')
const { SerpApiFlightProvider } = providerModule as unknown as { SerpApiFlightProvider: typeof import('../flights/serpapi-provider.ts').SerpApiFlightProvider }
const { priceCheckRow } = rowModule as unknown as typeof import('../price-check-row.ts')
const { buildScheduleEmailHtml, scheduleEmailSubject } = emailModule as unknown as typeof import('../email.ts')

process.env.SERPAPI_KEY = 'test-key'
delete process.env.SERPAPI_STRICT_AS

let failures = 0
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`)
}

// ── Fixtures ──────────────────────────────────────────────────────────
const leg = (flight: string, from: string, to: string, dep: string, arr: string) => ({ flight, from, to, dep, arr })
const ok = (day: string, legs: any[], extra: any = {}) => ({ checked_at: `${day}T14:07:00Z`, source: 'check', cash_status: 'ok', legs, ...extra })
const notListed = (day: string, sightings: any[]) => ({ checked_at: `${day}T14:07:00Z`, source: 'check', cash_status: 'not_listed', legs: null, sightings })
const failed = (day: string) => ({ checked_at: `${day}T14:07:00Z`, source: 'check', cash_status: 'error', legs: null })
const legacyBlank = (day: string) => ({ checked_at: `${day}T14:07:00Z`, source: 'check', cash_status: null, legs: null })

const SEA_LAS_LEGS = [leg('AS96', 'SEA', 'SAN', '2027-03-15 13:59', '2027-03-15 16:48'), leg('AS2018', 'SAN', 'LAS', '2027-03-15 17:24', '2027-03-15 18:51')]
const SEA_LAS_GONE = [{ flight: 'AS96', from: null, to: null, dep: null, arr: null }, { flight: 'AS2018', from: null, to: null, dep: null, arr: null }]
const LAS_PAE_BROKEN = [
  { flight: 'AS2024', from: 'LAS', to: 'SAN', dep: '2027-03-17 16:38', arr: '2027-03-17 18:05' },
  { flight: 'AS1368', from: 'SAN', to: 'PAE', dep: '2027-03-17 17:51', arr: '2027-03-17 20:40' },
]
const seaLas = { outboundFlights: ['AS96', 'AS2018'], departDate: '2027-03-15' }
const lasPae = { outboundFlights: ['AS2024', 'AS1368'], departDate: '2027-03-17' }

// ── Not listed ────────────────────────────────────────────────────────
const one = evaluateSchedule({ ...seaLas, history: [ok('2026-12-04', SEA_LAS_LEGS), notListed('2026-12-06', SEA_LAS_GONE)], previousAlerts: [] })
check('one not-listed check: wait (the 11/27 blip rule)', one, null)

const gone = evaluateSchedule({ ...seaLas, history: [ok('2026-12-04', SEA_LAS_LEGS), notListed('2026-12-06', SEA_LAS_GONE), notListed('2026-12-07', SEA_LAS_GONE)], previousAlerts: [] })
check('SEA→LAS, two in a row, both flights nowhere → alert', [gone?.kind, gone?.summary], ['not_listed', 'AS 96 and AS 2018 are no longer listed for Mar 15'])
check('…lines say what that means', gone?.lines, [
  "AS 96 isn't listed on Mar 15 at all — cancelled, renumbered or sold out.",
  "AS 2018 isn't listed on Mar 15 at all — cancelled, renumbered or sold out.",
])
check('…since = the first not-listed check', (gone as any)?.since, '2026-12-06T14:07:00Z')

const broke = evaluateSchedule({ ...lasPae, history: [notListed('2026-12-05', LAS_PAE_BROKEN), notListed('2026-12-06', LAS_PAE_BROKEN)], previousAlerts: [] })
check('LAS→PAE, both flights still fly → "no longer sold as this connection"', broke?.summary, 'AS 2024 and AS 1368 still fly, but are no longer sold as this connection')
check('…with the reason from the times', broke?.lines.at(-1), 'AS 2024 now lands in SAN at 6:05 pm, after AS 1368 leaves at 5:51 pm.')

const oneGone = describeSightings([{ flight: 'AS96', from: null, to: null, dep: null, arr: null }, LAS_PAE_BROKEN[1]], '2027-03-15')
check('one of two flights gone → singular wording', oneGone.summary, 'AS 96 is no longer listed for Mar 15')

const told = [{ triggered_at: '2026-12-07T14:08:00Z', details: gone! }]
check('already told, still missing → quiet',
  evaluateSchedule({ ...seaLas, history: [notListed('2026-12-06', SEA_LAS_GONE), notListed('2026-12-07', SEA_LAS_GONE), notListed('2026-12-08', SEA_LAS_GONE)], previousAlerts: told }), null)
check('back on sale in between, then gone again twice → alert again',
  evaluateSchedule({ ...seaLas, history: [notListed('2026-12-06', SEA_LAS_GONE), notListed('2026-12-07', SEA_LAS_GONE), ok('2026-12-09', SEA_LAS_LEGS), notListed('2026-12-10', SEA_LAS_GONE), notListed('2026-12-11', SEA_LAS_GONE)], previousAlerts: told })?.kind,
  'not_listed')

check('failed searches never count as not listed',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-04', SEA_LAS_LEGS), failed('2026-12-05'), failed('2026-12-06')], previousAlerts: [] }), null)
check('a failure in the middle breaks the streak',
  evaluateSchedule({ ...seaLas, history: [notListed('2026-12-05', SEA_LAS_GONE), failed('2026-12-06'), notListed('2026-12-07', SEA_LAS_GONE)], previousAlerts: [] }), null)
check('older blank rows (no status) are not guessed at',
  evaluateSchedule({ ...seaLas, history: [legacyBlank('2026-12-06'), legacyBlank('2026-12-07')], previousAlerts: [] }), null)
check('Google history rows are ignored',
  evaluateSchedule({ ...seaLas, history: [notListed('2026-12-06', SEA_LAS_GONE), { checked_at: '2026-12-06T20:00:00Z', source: 'google_history', cash_status: 'ok' }, notListed('2026-12-07', SEA_LAS_GONE)], previousAlerts: [] })?.kind, 'not_listed')
check('unpinned watch: never', evaluateSchedule({ outboundFlights: [], departDate: '2027-03-15', history: [notListed('2026-12-06', []), notListed('2026-12-07', [])], previousAlerts: [] }), null)

const retSightings = [{ flight: 'AS2017', from: null, to: null, dep: null, arr: null }]
const ret = evaluateSchedule({ outboundFlights: ['AS96'], returnFlights: ['AS2017'], departDate: '2027-03-15', returnDate: '2027-03-17',
  history: [notListed('2026-12-06', retSightings), notListed('2026-12-07', retSightings)], previousAlerts: [] })
check('pinned return missing → direction return, return date in the wording', [(ret as any)?.direction, ret?.summary], ['return', 'AS 2017 is no longer listed for Mar 17'])

// ── Retimed ───────────────────────────────────────────────────────────
const moved = (dep: string, arr: string) => [leg('AS96', 'SEA', 'SAN', dep, arr), SEA_LAS_LEGS[1]]
check('45-minute move → below the 60-minute threshold',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-02', moved('2027-03-15 14:44', '2027-03-15 17:33'))], previousAlerts: [] }), null)
const late = evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-02', moved('2027-03-15 15:10', '2027-03-15 17:59'))], previousAlerts: [] })
check('71-minute move → retimed alert', [late?.kind, late?.summary], ['retimed', 'AS 96 now leaves SEA at 3:10 pm (was 1:59 pm, +71 min) (+1 more change)'])
check('…both departure and arrival reported', (late as any)?.changes.map((c: any) => [c.field, c.minutes]), [['dep', 71], ['arr', 71]])
check('earlier is reported too (−90 min)',
  (evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-02', moved('2027-03-15 12:29', '2027-03-15 16:48'))], previousAlerts: [] }) as any)?.changes[0].minutes, -90)
check('slow drift adds up: compared with the first times, not yesterday',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-02', moved('2027-03-15 14:29', '2027-03-15 16:48')), ok('2026-12-03', moved('2027-03-15 14:59', '2027-03-15 16:48'))], previousAlerts: [] })?.kind, 'retimed')
const reported = [{ triggered_at: '2026-12-02T14:08:00Z', details: late! }]
check('reported once: the same new times next day → quiet',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-02', moved('2027-03-15 15:10', '2027-03-15 17:59')), ok('2026-12-03', moved('2027-03-15 15:10', '2027-03-15 17:59'))], previousAlerts: reported }), null)
check('after a report, compared with the reported times (another hour → alert)',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-03', moved('2027-03-15 16:15', '2027-03-15 19:04'))], previousAlerts: reported })?.kind, 'retimed')
check('a later not-listed alert doesn\'t make the old retime count again',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', SEA_LAS_LEGS), ok('2026-12-09', moved('2027-03-15 15:10', '2027-03-15 17:59'))],
    previousAlerts: [{ triggered_at: '2026-12-08T14:08:00Z', details: gone! }, ...reported] }), null)
check('rows without times (before this change) → no retime alert',
  evaluateSchedule({ ...seaLas, history: [ok('2026-12-01', [{ flight: 'AS96', from: 'SEA', to: 'SAN' }]), ok('2026-12-02', moved('2027-03-15 15:10', '2027-03-15 17:59'))], previousAlerts: [] }), null)
check('pinned return retimed is caught via return_legs',
  evaluateSchedule({ outboundFlights: ['AS96'], returnFlights: ['AS2017'], departDate: '2027-03-15', returnDate: '2027-03-17',
    history: [ok('2026-12-01', [SEA_LAS_LEGS[0]], { return_legs: [leg('AS2017', 'LAS', 'SEA', '2027-03-17 08:00', '2027-03-17 10:30')] }),
              ok('2026-12-02', [SEA_LAS_LEGS[0]], { return_legs: [leg('AS2017', 'LAS', 'SEA', '2027-03-17 10:00', '2027-03-17 12:30')] })], previousAlerts: [] })?.summary,
  'AS 2017 now leaves LAS at 10:00 am (was 8:00 am, +120 min) (+1 more change)')

check('clock: next-day arrival shows the date', formatClock('2027-03-18 00:40', '2027-03-17'), '12:40 am (Mar 18)')

// ── Provider: times stored, sightings on a miss ──────────────────────
const sl = (flight: string, from: string, to: string, dep: string, arr: string) =>
  ({ airline: 'Alaska', flight_number: flight, departure_airport: { id: from, time: dep }, arrival_airport: { id: to, time: arr } })
;(globalThis as any).fetch = async () => ({ ok: true, status: 200, text: async () => '', json: async () => ({ best_flights: [
  { price: 303, total_duration: 300, flights: [sl('AS 2024', 'LAS', 'SAN', '2027-03-17 16:38', '2027-03-17 18:05'), sl('AS 3362', 'SAN', 'PHX', '2027-03-17 20:56', '2027-03-17 22:30')] },
  { price: 367, total_duration: 300, flights: [sl('AS 2048', 'LAS', 'SAN', '2027-03-17 06:00', '2027-03-17 07:25'), sl('AS 1368', 'SAN', 'PAE', '2027-03-17 17:51', '2027-03-17 20:40')] },
  { price: 169, total_duration: 150, flights: [sl('AS 725', 'LAS', 'PAE', '2027-03-17 09:53', '2027-03-17 12:31')] },
] }) })
const p = new SerpApiFlightProvider()
const base = { origin: 'LAS', destination: 'PAE', departDate: '2027-03-17', returnDate: null, cabinClass: 'economy' as const }
const m = await p.getCheapestFare({ ...base, outboundFlights: ['AS2024', 'AS1368'] }) as any
check('provider: LAS→PAE pin missing → sightings from other itineraries', m?.sightings, LAS_PAE_BROKEN)
const hit = await p.getCheapestFare({ ...base, outboundFlights: ['AS725'] }) as any
check('provider: priced legs carry their times', hit?.legs, [leg('AS725', 'LAS', 'PAE', '2027-03-17 09:53', '2027-03-17 12:31')])
const row = priceCheckRow('i1', m, null)
check('row: a miss is stored as not_listed with its sightings', [row.cash_status, row.cash_price, row.sightings?.length], ['not_listed', null, 2])
check('row: a priced check is ok', priceCheckRow('i1', hit, null).cash_status, 'ok')
check('row: a failed search is error, not not_listed', priceCheckRow('i1', null, null, { cashFailed: true }).cash_status, 'error')
check('row: unpinned, no fare at all → not_listed', priceCheckRow('i1', null, null).cash_status, 'not_listed')

// ── Email ─────────────────────────────────────────────────────────────
const w = { id: 'w1', origin: 'LAS', destination: 'PAE', depart_date: '2027-03-17', return_date: null, cabin_class: 'economy' as const,
  max_stops: null, fare_scope: 'alaska_only', outbound_flights: ['AS2024', 'AS1368'], return_flights: null, exclude_basic: true }
const html = buildScheduleEmailHtml({ watch: w, details: broke! })
check('email subject', scheduleEmailSubject(w, broke!), '⚠️ Your flights changed: LAS → PAE on 2027-03-17')
check('email: headline is the summary', html.includes('AS 2024 and AS 1368 still fly, but are no longer sold as this connection'), true)
check('email: "Change this watch" opens Change… with replaces + no Saver', html.includes('/watches/new?replaces=w1&') && html.includes('nosaver=1'), true)
check('email: intro reads naturally', html.includes("The flights you pinned haven't been listed on Google Flights for two checks in a row"), true)
check('email: text is escaped', buildScheduleEmailHtml({ watch: w, details: { ...broke!, lines: ['<b>x</b>'] } as any }).includes('&lt;b&gt;x&lt;/b&gt;'), true)

console.log(failures === 0 ? '\nall passed' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
