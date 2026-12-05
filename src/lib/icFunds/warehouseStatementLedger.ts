import type { ICWarehousePLLine, ICWarehousePLWarehouseSummary } from '@/lib/icFunds/warehouseProfit';
import { computeIcCashRateFromTotals, INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';

/** Cash IC sheet RATE ~36; AED÷units without ÷100 lands ~3,600. */
const IC_SHEET_RATE_MAX = 200;

export type WarehouseStatementLedgerRow = {
  id: string;
  date: string;
  ref: string;
  party: string;
  manager: string;
  flowType: string;
  narration: string;
  debit: number;
  credit: number;
  profit: number;
  balance: number;
};

function lineRef(line: ICWarehousePLLine): string {
  const id = (line.referenceId || line.saleId).replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase();
  const prefix = line.lineKind === 'metal_purchase' ? 'MPR' : line.lineKind === 'ic_purchase' ? 'PUR' : 'SAL';
  return `${prefix}-${id}`;
}

function managerLabel(line: ICWarehousePLLine): string {
  const name = line.managerName?.trim();
  return name || '—';
}

function activityLabel(line: ICWarehousePLLine): string {
  if (line.lineKind === 'metal_purchase') return 'Bought metal';
  if (line.lineKind === 'ic_purchase') return 'IC purchase';
  return line.settlementMode === 'metal' ? 'Metal sale' : 'IC sale';
}

function formatAedRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '';
  return rate.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function aedRateForLine(line: ICWarehousePLLine): number {
  const stored = Number(line.saleRate) || 0;
  if (stored > 0 && stored <= IC_SHEET_RATE_MAX) return stored;
  if (line.metalRateAedPerG != null && line.metalRateAedPerG > 0) return line.metalRateAedPerG;
  const units = Number(line.units) || 0;
  if (line.settlementMode === 'metal') {
    const grams = Number(line.metalWeightG) || units;
    if (grams > 0 && line.bookedCurrency === 'AED' && line.cogs > 0) return line.cogs / grams;
    if (grams > 0 && line.lineKind === 'sale' && line.revenue > 0 && line.bookedCurrency === 'AED') {
      return line.revenue / grams;
    }
    return 0;
  }
  if (units <= 0) return 0;
  if (line.lineKind === 'ic_purchase' && line.cogs > 0) {
    return computeIcCashRateFromTotals(units, line.cogs);
  }
  if (line.lineKind === 'sale' && line.revenue > 0) {
    return computeIcCashRateFromTotals(units, line.revenue);
  }
  return stored;
}

function lineNarration(line: ICWarehousePLLine): string {
  const notes = line.notes?.trim();
  if (notes) return notes;

  const rate = aedRateForLine(line);
  const rateText = rate > 0 ? ` @ AED ${formatAedRate(rate)}${line.settlementMode === 'metal' ? '/g' : ''}` : '';

  if (line.settlementMode !== 'metal' && line.units > 0) {
    return `${line.units.toLocaleString('en-IN', { maximumFractionDigits: 4 })} units${rateText}`;
  }
  if (line.metalWeightG != null && line.metalWeightG > 0) {
    return `${line.metalWeightG.toLocaleString('en-IN', { maximumFractionDigits: 4 })} g${rateText}`;
  }
  return activityLabel(line) + (rateText ? rateText : '');
}

function isMetal(line: ICWarehousePLLine): boolean {
  return line.settlementMode === 'metal';
}

function metalRevenue(line: ICWarehousePLLine): number {
  if (line.lineKind === 'metal_purchase') return 0;
  if (line.metalDisplayRevenueInr != null) return line.metalDisplayRevenueInr;
  return line.bookedCurrency === 'INR' ? line.revenue : 0;
}

function metalCost(line: ICWarehousePLLine): number {
  if (line.metalDisplayCostInr != null) return line.metalDisplayCostInr;
  return line.bookedCurrency === 'INR' ? line.cogs : 0;
}

function metalProfitInr(line: ICWarehousePLLine): number {
  if (line.lineKind === 'metal_purchase') return 0;
  if (line.metalDisplayProfitInr != null) return line.metalDisplayProfitInr;
  return line.bookedCurrency === 'INR' ? line.grossProfit : 0;
}

function sortLines(lines: ICWarehousePLLine[]): ICWarehousePLLine[] {
  return [...lines].sort((a, b) => a.saleDate.localeCompare(b.saleDate) || a.eventAtMs - b.eventAtMs);
}

function aedPurchaseDebit(line: ICWarehousePLLine): number {
  if (line.lineKind === 'sale') return 0;
  if (isMetal(line)) return line.bookedCurrency === 'AED' ? Number(line.cogs) || 0 : 0;
  return Number(line.cogs) || 0;
}

function aedSaleAmounts(line: ICWarehousePLLine): { debit: number; credit: number; profit: number } {
  if (line.lineKind !== 'sale') return { debit: 0, credit: 0, profit: 0 };

  if (!isMetal(line)) {
    const revenue = Number(line.revenue) || 0;
    const cogs = Number(line.cogs) || 0;
    const profit = Number(line.grossProfit) || 0;
    return { debit: cogs, credit: revenue, profit };
  }

  if (line.bookedCurrency === 'AED') {
    const revenue = Number(line.revenue) || 0;
    const cogs = Number(line.cogs) || 0;
    const profit = Number(line.grossProfit) || 0;
    return { debit: cogs, credit: revenue, profit };
  }

  const credit = Number(line.bookedSaleAed) || 0;
  const debit = Number(line.bookedPurchaseAed) || 0;
  const profit = Number(line.metalDisplayProfitAed) || 0;
  return { debit, credit, profit };
}

/**
 * INR trading capital: IC notional (₹1L/unit) plus retained/period metal P&L.
 * Purchases move cash into stock (net 0 except IC unit notional); sales add realized P&L.
 */
export function buildWarehouseInrLedger(
  lines: ICWarehousePLLine[],
  summary: ICWarehousePLWarehouseSummary | undefined,
): { opening: number; closing: number; rows: WarehouseStatementLedgerRow[] } {
  const opening = (summary?.openingUnits ?? 0) * INR_PER_UNIT + (Number(summary?.openingInr) || 0);
  let balance = opening;
  const rows: WarehouseStatementLedgerRow[] = [];

  for (const line of sortLines(lines)) {
    const purchase = line.lineKind !== 'sale';
    const metal = isMetal(line);
    let debit = 0;
    let credit = 0;
    let profit = 0;

    if (metal) {
      if (purchase) {
        debit = metalCost(line);
        profit = 0;
      } else {
        credit = metalRevenue(line) || metalCost(line);
        profit = metalProfitInr(line);
      }
    } else {
      const inr = line.units * INR_PER_UNIT;
      if (purchase) debit = inr;
      else credit = inr;
    }

    if (metal) {
      if (!purchase) balance += profit;
    } else {
      balance += debit - credit;
    }

    rows.push({
      id: `${line.lineKind}-${line.saleId}`,
      date: line.saleDate,
      ref: lineRef(line),
      party: line.customerName,
      manager: managerLabel(line),
      flowType: activityLabel(line),
      narration: lineNarration(line),
      debit,
      credit,
      profit,
      balance,
    });
  }

  return { opening, closing: balance, rows };
}

/** AED agent payable (Dr): opening + purchases − sale collections + realized AED P&L. */
export function buildWarehouseAedLedger(
  lines: ICWarehousePLLine[],
  summary: ICWarehousePLWarehouseSummary | undefined,
): { opening: number; closing: number; rows: WarehouseStatementLedgerRow[] } {
  const opening = Number(summary?.openingAed) || 0;
  let balance = opening;
  const rows: WarehouseStatementLedgerRow[] = [];

  for (const line of sortLines(lines)) {
    const purchase = line.lineKind !== 'sale';

    if (purchase) {
      const debit = aedPurchaseDebit(line);
      if (debit <= 0) continue;
      balance += debit;
      rows.push({
        id: `${line.lineKind}-${line.saleId}`,
        date: line.saleDate,
        ref: lineRef(line),
        party: line.customerName,
        manager: managerLabel(line),
        flowType: activityLabel(line),
        narration: lineNarration(line),
        debit,
        credit: 0,
        profit: 0,
        balance,
      });
      continue;
    }

    const { debit, credit, profit } = aedSaleAmounts(line);
    if (debit <= 0 && credit <= 0 && profit === 0) continue;
    balance += profit - credit;
    rows.push({
      id: `${line.lineKind}-${line.saleId}`,
      date: line.saleDate,
      ref: lineRef(line),
      party: line.customerName,
      manager: managerLabel(line),
      flowType: activityLabel(line),
      narration: lineNarration(line),
      debit,
      credit,
      profit,
      balance,
    });
  }

  return { opening, closing: balance, rows };
}