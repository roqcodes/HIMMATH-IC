'use client';

import { useMemo } from 'react';
import { resolveDateFilterRange } from '@/lib/dateFilterRange';
import { DEFAULT_BRANCH_TIMEZONE } from '@/lib/businessTime';
import { useBusinessToday } from '@/hooks/useBusinessToday';
import { useDateFilterState } from '@/hooks/useDateFilterState';

/** Date filters for IC Funds — company calendar is always Asia/Dubai. */
export function useICFundsDateFilter(_branchTimezone?: string | null, defaultFilter = 'today') {
  const today = useBusinessToday(DEFAULT_BRANCH_TIMEZONE);

  const {
    dateFilter,
    setDateFilter,
    customStartDate,
    setCustomStartDate,
    customEndDate,
    setCustomEndDate,
  } = useDateFilterState({ today, defaultFilter });

  const range = useMemo(
    () => resolveDateFilterRange(dateFilter, customStartDate, customEndDate, today),
    [dateFilter, customStartDate, customEndDate, today],
  );

  return {
    dateFilter,
    setDateFilter,
    customStartDate,
    setCustomStartDate,
    customEndDate,
    setCustomEndDate,
    startDate: range.startDate ?? undefined,
    endDate: range.endDate ?? undefined,
    todayAnchor: today,
    defaultVoucherDate: today,
  };
}
