import { roundMoney } from '@/lib/icFunds/currencyPolicy';
import { addCalendarDays } from '@/lib/businessTime';
import type { DateFilterRange } from '@/lib/dateFilterRange';
import type { LedgerFlowSnapshot } from '@/lib/icFunds/ledgerKpiMetrics';
import {
  computeDealProfit,
  emptyDealProfit,
  type DealProfitSlice,
} from '@/lib/icTransfer/dealProfit';
import type { ICPurchase, ICSale, ICWarehouse } from '@/types';

type WarehouseOpening = Pick<ICWarehouse, 'id' | 'openingStock' | 'openingAed' | 'openingInr'>;

export function aedProfitOf(slice: Pick<DealProfitSlice, 'cashGrossProfitAed' | 'metalProfitAed'>): number {
  return roundMoney((Number(slice.cashGrossProfitAed) || 0) + (Number(slice.metalProfitAed) || 0));
}

export function rangeBeforeStart(range: DateFilterRange): DateFilterRange | null {
  if (!range.startDate) return null;
  return { startDate: null, endDate: addCalendarDays(range.startDate, -1) };
}

export function rangeThroughEnd(range: DateFilterRange): DateFilterRange {
  return { startDate: null, endDate: range.endDate };
}

/**
 * Trading capital: opening stock/cash plus realized P&L (available to buy again).
 * Physical stock stays on the inventory strip; this is the accounts closing.
 */
export function computeWarehouseTradingCapital(opts: {
  purchases: ICPurchase[];
  sales: ICSale[];
  range: DateFilterRange;
  warehouses?: WarehouseOpening[];
  openingAed?: number;
}): {
  aedOpening: number;
  aedClosing: number;
  metalInrBefore: number;
  metalInrThrough: number;
} {
  const warehouses = opts.warehouses;
  const baseAed = Number(opts.openingAed) || 0;
  const before = rangeBeforeStart(opts.range);
  const plBefore = before
    ? computeDealProfit({
        purchases: opts.purchases,
        sales: opts.sales,
        range: before,
        warehouses,
      })
    : emptyDealProfit();
  const plThrough = computeDealProfit({
    purchases: opts.purchases,
    sales: opts.sales,
    range: rangeThroughEnd(opts.range),
    warehouses,
  });
  return {
    aedOpening: roundMoney(baseAed + aedProfitOf(plBefore)),
    aedClosing: roundMoney(baseAed + aedProfitOf(plThrough)),
    metalInrBefore: roundMoney(plBefore.metalProfitInr),
    metalInrThrough: roundMoney(plThrough.metalProfitInr),
  };
}

/** INR fund ledger is IC stock at ₹1L; metal P&L is extra available INR. */
export function applyMetalProfitToInrLedger(
  ledger: LedgerFlowSnapshot,
  metalInrBefore: number,
  metalInrThrough: number,
): LedgerFlowSnapshot {
  return {
    ...ledger,
    opening: roundMoney((Number(ledger.opening) || 0) + (Number(metalInrBefore) || 0)),
    closing: roundMoney((Number(ledger.closing) || 0) + (Number(metalInrThrough) || 0)),
  };
}
