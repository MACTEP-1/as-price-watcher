/**
 * Schedule changes on PINNED flights (migration 014, user's request 12/11).
 *
 * Why: Alaska changed its March 2027 schedule around 12/05. Both pinned
 * watches went blank — SEA→LAS because AS 96 and AS 2018 vanished, LAS→PAE
 * because AS 2024 was moved to 4:38 pm, after AS 1368 leaves San Diego at
 * 5:51 pm — and nothing said so for a week.
 *
 * There is no "cancelled" flag in Google Flights results. But a pinned
 * watch's daily search already returns every itinerary that day (~100,
 * show_hidden) with flight numbers and local times, so the changes that
 * matter can be read from it at no extra cost:
 *
 *   not listed  — the pinned itinerary was absent for MISSING_RUNS checks in
 *                 a row (the user chose 2: one blank day, 11/27, was a blip).
 *                 Sightings (where each pinned flight DID appear) say which:
 *                 a flight nowhere at all = cancelled, renumbered or sold
 *                 out; all flights present = the connection no longer works,
 *                 with the reason when the times show it.
 *   retimed     — still listed, but a pinned flight's departure or arrival
 *                 moved by RETIME_MINUTES or more (the user chose 60) since
 *                 the times last reported — the first check that had times,
 *                 or the last schedule alert's.
 *
 * A failed SEARCH ('error') is neither: the cron reports that as an
 * operator failure, never to the user as a schedule change.
 *
 * Pure: the cron passes in the history and the watch's last schedule alert,
 * and gets back what to send (or null). Each change is reported once.
 */
import type { FlightLeg, FlightSighting, ScheduleChangeDetails } from '@/types'
import { formatFlightNumber } from './format'

export const RETIME_MINUTES = 60
export const MISSING_RUNS = 2

export interface ScheduleCheck {
  checked_at: string
  source?: string | null
  cash_status?: string | null
  legs?: FlightLeg[] | null
  return_legs?: FlightLeg[] | null
  sightings?: FlightSighting[] | null
}

export interface LastScheduleAlert {
  triggered_at: string
  details: ScheduleChangeDetails
}

/** "2027-03-15 13:59" → minutes on a common clock (local times compare within a day of travel). */
function minutesOf(t: string | null | undefined): number | null {
  if (!t) return null
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/)
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2027-03-15 13:59" → "1:59 pm", plus " (Mar 16)" when it isn't on `day`. */
export function formatClock(t: string | null | undefined, day?: string): string {
  if (!t) return '?'
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/)
  if (!m) return t
  const h = +m[4]
  const clock = `${h % 12 === 0 ? 12 : h % 12}:${m[5]} ${h < 12 ? 'am' : 'pm'}`
  const date = `${m[1]}-${m[2]}-${m[3]}`
  return day && date !== day ? `${clock} (${MONTHS[+m[2] - 1]} ${+m[3]})` : clock
}

/** "2027-03-15" → "Mar 15". */
function formatDay(d: string): string {
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}` : d
}

const fl = (f: string) => formatFlightNumber(f) ?? f

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * What a "not listed" day means, in words: from the sightings of one
 * direction's pinned flights, in pin order.
 */
export function describeSightings(
  sightings: FlightSighting[],
  day: string
): { summary: string; lines: string[] } {
  const gone = sightings.filter((s) => !s.from)
  const lines: string[] = []
  for (const s of sightings) {
    lines.push(
      s.from
        ? `${fl(s.flight)} still flies ${s.from}→${s.to}, ${formatClock(s.dep, day)} → ${formatClock(s.arr, day)}.`
        : `${fl(s.flight)} isn't listed on ${formatDay(day)} at all — cancelled, renumbered or sold out.`
    )
  }
  if (gone.length) {
    const names = joinList(gone.map((s) => fl(s.flight)))
    return { summary: `${names} ${gone.length === 1 ? 'is' : 'are'} no longer listed for ${formatDay(day)}`, lines }
  }
  // Every flight still flies: the connection itself broke. Say why when
  // the times show it (a leg now lands after the next one leaves).
  for (let i = 0; i + 1 < sightings.length; i++) {
    const a = sightings[i]
    const b = sightings[i + 1]
    const arr = minutesOf(a.arr)
    const dep = minutesOf(b.dep)
    if (a.to && a.to === b.from && arr !== null && dep !== null && arr > dep - 30) {
      lines.push(
        arr > dep
          ? `${fl(a.flight)} now lands in ${a.to} at ${formatClock(a.arr, day)}, after ${fl(b.flight)} leaves at ${formatClock(b.dep, day)}.`
          : `Only ${dep - arr} minutes between ${fl(a.flight)} landing and ${fl(b.flight)} leaving ${a.to}.`
      )
    }
  }
  return {
    summary: `${joinList(sightings.map((s) => fl(s.flight)))} still fly, but are no longer sold as this connection`,
    lines,
  }
}

export function evaluateSchedule(input: {
  outboundFlights: string[]
  returnFlights?: string[] | null
  departDate: string
  returnDate?: string | null
  /** Oldest → newest, as the cron reads it. */
  history: ScheduleCheck[]
  /** This watch's earlier schedule alerts, NEWEST first (a few are enough). */
  previousAlerts: LastScheduleAlert[]
}): ScheduleChangeDetails | null {
  if (!input.outboundFlights.length) return null
  const own = input.history.filter((c) => c.source !== 'google_history')
  const latest = own[own.length - 1]
  if (!latest) return null
  const last = input.previousAlerts[0] ?? null
  const lastRetimed = input.previousAlerts.find((a) => a.details.kind === 'retimed') ?? null

  // ── Not listed, MISSING_RUNS checks in a row ───────────────────────
  const streak: ScheduleCheck[] = []
  for (let i = own.length - 1; i >= 0 && own[i].cash_status === 'not_listed'; i--) streak.unshift(own[i])
  if (streak.length >= MISSING_RUNS) {
    // Told already, and it hasn't been back on sale since: stay quiet.
    if (last?.details.kind === 'not_listed') {
      const backSince = own.some((c) => c.cash_status === 'ok' && c.checked_at > last.triggered_at)
      if (!backSince) return null
    }
    const sightings = latest.sightings ?? []
    const out = input.outboundFlights.map((f) => f.toUpperCase())
    const isReturn = sightings.length > 0 && sightings.every((s) => !out.includes(s.flight.toUpperCase()))
    const day = isReturn && input.returnDate ? input.returnDate : input.departDate
    const { summary, lines } = sightings.length
      ? describeSightings(sightings, day)
      : { summary: `Your flights haven't been listed for ${formatDay(day)} since ${formatDay(streak[0].checked_at)}`, lines: [] }
    return {
      kind: 'not_listed',
      direction: isReturn ? 'return' : 'outbound',
      summary,
      lines,
      sightings,
      since: streak[0].checked_at,
    }
  }

  // ── Retimed ─────────────────────────────────────────────────────────
  if (latest.cash_status !== 'ok') return null
  const timed = (c: ScheduleCheck) =>
    [...(c.legs ?? []), ...(c.return_legs ?? [])].filter((l) => l.flight && (l.dep || l.arr))
  const now = timed(latest)
  if (!now.length) return null
  // Compared with the times last REPORTED (a retimed alert), else the first
  // check that had times — never with yesterday, or a slow drift of 20 min
  // a day would never add up to an alert.
  const firstTimed = own.find((c) => c.cash_status === 'ok' && timed(c).length)
  const reference =
    lastRetimed?.details.kind === 'retimed' ? lastRetimed.details.times : firstTimed ? timed(firstTimed) : null
  if (!reference) return null

  const changes: Extract<ScheduleChangeDetails, { kind: 'retimed' }>['changes'] = []
  for (const leg of now) {
    const was = reference.find((r) => r.flight === leg.flight && r.from === leg.from)
    if (!was) continue
    for (const field of ['dep', 'arr'] as const) {
      const a = minutesOf(was[field])
      const b = minutesOf(leg[field])
      if (a === null || b === null) continue
      if (Math.abs(b - a) >= RETIME_MINUTES) {
        changes.push({ flight: leg.flight!, field, from: was[field]!, to: leg[field]!, minutes: b - a })
      }
    }
  }
  if (!changes.length) return null

  const describe = (c: (typeof changes)[number]) => {
    const leg = now.find((l) => l.flight === c.flight)!
    const verb = c.field === 'dep' ? `leaves ${leg.from}` : `lands in ${leg.to}`
    const day = c.to.slice(0, 10)
    return `${fl(c.flight)} now ${verb} at ${formatClock(c.to, day)} (was ${formatClock(c.from, day)}, ${c.minutes > 0 ? '+' : '−'}${Math.abs(c.minutes)} min).`
  }
  const lines = changes.map(describe)
  return {
    kind: 'retimed',
    summary: lines[0].replace(/\.$/, '') + (changes.length > 1 ? ` (+${changes.length - 1} more change${changes.length > 2 ? 's' : ''})` : ''),
    lines,
    changes,
    times: now,
  }
}
