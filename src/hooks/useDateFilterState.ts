'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  resolveInitialDateFilterState,
  writeDateFilterSession,
  type DateFilterSessionState,
} from '@/lib/dateFilterSession';
import { useBusinessToday } from '@/hooks/useBusinessToday';

type Options = {
  /** Anchor "today" as YYYY-MM-DD (defaults to live Dubai today). */
  today?: string;
  /** Used only when no session value exists yet. */
  defaultFilter?: string;
};

export function useDateFilterState(options: Options = {}) {
  const dubaiToday = useBusinessToday();
  const today = options.today ?? dubaiToday;
  const defaultFilter = options.defaultFilter ?? 'today';

  const [state, setState] = useState<DateFilterSessionState>(() =>
    resolveInitialDateFilterState(today, defaultFilter),
  );

  useEffect(() => {
    writeDateFilterSession(state);
  }, [state]);

  const setDateFilter = useCallback((dateFilter: string) => {
    setState(current => ({ ...current, dateFilter }));
  }, []);

  const setCustomStartDate = useCallback((customStartDate: string) => {
    setState(current => ({ ...current, customStartDate }));
  }, []);

  const setCustomEndDate = useCallback((customEndDate: string) => {
    setState(current => ({ ...current, customEndDate }));
  }, []);

  return {
    dateFilter: state.dateFilter,
    setDateFilter,
    customStartDate: state.customStartDate,
    setCustomStartDate,
    customEndDate: state.customEndDate,
    setCustomEndDate,
  };
}
