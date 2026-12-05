'use client';

import { useEffect, useState } from 'react';
import { DEFAULT_BRANCH_TIMEZONE, todayInTimeZone } from '@/lib/businessTime';

/** Live Dubai calendar date; refreshes every minute and on tab focus. */
export function useBusinessToday(timeZone: string = DEFAULT_BRANCH_TIMEZONE): string {
  const [today, setToday] = useState(() => todayInTimeZone(timeZone));

  useEffect(() => {
    const refreshToday = () => setToday(todayInTimeZone(timeZone));
    refreshToday();
    const interval = window.setInterval(refreshToday, 60_000);
    window.addEventListener('focus', refreshToday);
    document.addEventListener('visibilitychange', refreshToday);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshToday);
      document.removeEventListener('visibilitychange', refreshToday);
    };
  }, [timeZone]);

  return today;
}
