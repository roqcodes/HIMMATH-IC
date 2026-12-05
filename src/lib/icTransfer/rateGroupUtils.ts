import { DEFAULT_BRANCH_TIMEZONE, formatBranchDateTime, toBusinessDate, todayInTimeZone } from '@/lib/businessTime';
import type { ICRateGroup } from '@/types';

export function isRateGroupUpdatedToday(updatedAt?: string | null): boolean {
  if (!updatedAt) return false;
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return false;
  return toBusinessDate(date, DEFAULT_BRANCH_TIMEZONE) === todayInTimeZone(DEFAULT_BRANCH_TIMEZONE);
}

export function sortRateGroupsForTable(groups: ICRateGroup[]): ICRateGroup[] {
  return [...groups].sort((a, b) => {
    const aStale = !isRateGroupUpdatedToday(a.updatedAt);
    const bStale = !isRateGroupUpdatedToday(b.updatedAt);
    if (aStale !== bStale) return aStale ? -1 : 1;

    if (aStale && bStale) {
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      if (aTime !== bTime) return aTime - bTime;
    }

    return a.name.localeCompare(b.name);
  });
}

export function formatRateGroupUpdatedAt(updatedAt?: string | null): string {
  if (!updatedAt) return 'Never';
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return '—';
  return formatBranchDateTime(date);
}
