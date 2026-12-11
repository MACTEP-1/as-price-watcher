import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Price/date formatting helpers now live in lib/format.ts (no web-only
// deps, so mobile can import them too) — re-exported here so existing
// '@/lib/utils' imports on the web side don't need to change.
export {
  formatCash,
  formatMiles,
  formatDate,
  formatShortDate,
  pctChange,
  formatPctChange,
  changeColor,
  alertIcon,
  alertLabel,
  alertMeta,
  formatItineraryLine,
  formatCompetitorLine,
  formatReturnNote,
  formatMissingFare,
  formatCheckCount,
  FARE_SCOPE_OPTIONS,
  fareScopeHint,
  parseFlightList,
  formatFlightList,
  formatWatchLimits,
  pinnedFareScope,
  pinPrefillParams,
  watchFormParams,
  formatStopLimit,
  milesScope,
} from './format'
