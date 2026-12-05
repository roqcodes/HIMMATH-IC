/**
 * Converts a DateFilterBar preset key + optional custom dates into
 * absolute ISO date strings for use in server-side SQL queries.
 * Bounds are Dubai calendar days (inclusive).
 */

import { ALL_TIME_START, todayISO } from '@/lib/dateFilterPresets';
import { resolveDateFilterRange } from '@/lib/dateFilterRange';

export interface DateRange {
  dateFrom: string; // ISO date string e.g. '2026-06-28'
  dateTo: string;   // ISO date string e.g. '2026-06-28'
}

export function resolveDateRange(
  dateFilter: string,
  customStartDate: string,
  customEndDate: string,
): DateRange {
  const today = todayISO();
  const range = resolveDateFilterRange(dateFilter, customStartDate, customEndDate, today);
  return {
    dateFrom: range.startDate || ALL_TIME_START,
    dateTo: range.endDate || today,
  };
}
