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
 * AED opening includes retained realized P&L before the period.
 * Closing (in dealBookKpis) adds period IC P&L + metal FX P&L on top of payable flow.
 */
export function computeWarehouseTradingCapital(opts: {
  purchases: ICPurchase[];
  sales: ICSale[];
  range: DateFilterRange;
  warehouses?: WarehouseOpening[];
  openingAed?: number;
}): {
  aedOpening: number;
  aedProfitBefore: number;
  aedProfitThrough: number;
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
  const aedProfitBefore = aedProfitOf(plBefore);
  const aedProfitThrough = aedProfitOf(plThrough);
  return {
    aedOpening: roundMoney(baseAed + aedProfitBefore),
    aedProfitBefore,
    aedProfitThrough,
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
