/**
 * Warehouse statement source data.
 *
 * Every number here comes from the SAME engines the warehouse details page uses
 * (KPI grid, accounts summary, deals tables) so the exported statement matches the
 * app cell for cell. Do not re-derive figures from the server warehouse P&L report.
 */
import { effectivePurchaseCounterpartyId } from '@/lib/counterparties/effectiveId';
import { DEFAULT_BRANCH_TIMEZONE, toBusinessDate } from '@/lib/businessTime';
import type { DateFilterRange } from '@/lib/dateFilterRange';
import { roundMoney } from '@/lib/icFunds/currencyPolicy';
import type { LedgerFlowSnapshot } from '@/lib/icFunds/ledgerKpiMetrics';
import { getAdminSaleCustomerName } from '@/lib/icTransfer/branchOrderOwnership';
import { computeCombinedTradeBookKpis } from '@/lib/icTransfer/dealBookKpis';
import { indexSaleLineProfits } from '@/lib/icTransfer/dealProfit';
import {
  purchaseDealAed,
  purchaseDealInr,
  purchaseDealSheetRate,
  saleDealInr,
  saleDealSheetRate,
  saleTableDisplayAed,
} from '@/lib/icTransfer/dealTableDisplay';
import { INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';
import { computeSingleWarehouseMetrics } from '@/lib/icTransfer/warehouseMatrixMetrics';
import { filterWarehousePurchases, filterWarehouseSales } from '@/lib/icTransfer/warehouseActivity';
import {
  applyMetalProfitToInrLedger,
  computeWarehouseTradingCapital,
} from '@/lib/icTransfer/warehouseTradingCapital';
import type { ICPurchase, ICSale, ICWarehouse } from '@/types';

export type StatementEntry = {
  id: string;
  /** Business-timezone date, YYYY-MM-DD (empty for none). */
  date: string;
  particular: string;
  person: string;
  inr: number;
  rate: number;
  aed: number;
  /** Sales only: per-sale profit exactly as shown in the details table. */
  profit: number;
};

export type WarehouseStatementSummary = {
  icPurchaseInr: number;
  icPurchaseCount: number;
  icSaleInr: number;
  icSaleCount: number;
  icStockInr: number;
  icPlAed: number;
  avgRate: number;
  metalPurchaseInr: number;
  metalPurchaseCount: number;
  metalSaleInr: number;
  metalSaleCount: number;
  metalStockG: number;
  metalPlInr: number;
  metalFxAed: number;
  aed: LedgerFlowSnapshot;
  inr: LedgerFlowSnapshot;
};

export type WarehouseStatementData = {
  warehouseName: string;
  branchName: string;
  periodLabel: string;
  documentNo?: string;
  opening: StatementEntry;
  purchases: StatementEntry[];
  sales: StatementEntry[];
  summary: WarehouseStatementSummary;
};

export type WarehouseStatementSourceInput = {
  warehouse: ICWarehouse;
  warehouses: ICWarehouse[];
  purchases: ICPurchase[];
  sales: ICSale[];
  branches: { name: string }[];
  /** Same lookup the details page uses (`icSuppliers`). */
  partyName: (id: string) => string;
  range: DateFilterRange;
  /** INR ledger flow from `getWarehouseInrLedgerKpisAction` (before metal-profit overlay). */
  inrLedger: LedgerFlowSnapshot;
  branchName?: string;
  periodLabel: string;
  documentNo?: string;
};

function n(value: unknown): number {
  const x = Number(value);
  return Number.isFinite(x) ? x : 0;
}

function businessDate(createdAt?: string | null): string {
  if (!createdAt) return '';
  return toBusinessDate(createdAt, DEFAULT_BRANCH_TIMEZONE) ?? '';
}

function createdMs(createdAt?: string | null): number {
  const ms = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

function sheetRate(inr: number, aed: number): number {
  if (Math.abs(inr) < 0.005 || Math.abs(aed) < 0.005) return 0;
  return Number(((aed * 1000) / inr).toFixed(4));
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  return trimmed === '—' ? '' : trimmed;
}

export function buildWarehouseStatementData(input: WarehouseStatementSourceInput): WarehouseStatementData {
  const { warehouse, range } = input;
  const whPurchases = input.purchases.filter(p => p.warehouseId === warehouse.id);
  const whSales = input.sales.filter(s => s.warehouseId === warehouse.id);

  // --- Details page KPI engines (identical call shapes) ---
  const metrics = computeSingleWarehouseMetrics(warehouse, [], input.purchases, input.sales, range);
  const dealBook = computeCombinedTradeBookKpis(
    whPurchases,
    whSales,
    range,
    { aed: warehouse.openingAed, inr: warehouse.openingInr },
    [warehouse],
  );
  const capital = computeWarehouseTradingCapital({
    purchases: whPurchases,
    sales: whSales,
    range,
    warehouses: [warehouse],
  });
  const inrBook = applyMetalProfitToInrLedger(
    input.inrLedger,
    capital.metalInrBefore,
    capital.metalInrThrough,
  );
  const saleProfits = indexSaleLineProfits({
    purchases: input.purchases,
    sales: input.sales,
    range,
    warehouseId: warehouse.id,
    warehouses: input.warehouses,
  });

  // --- Deal rows (cash IC deals only, same display helpers as the details tables) ---
  const purchases: StatementEntry[] = filterWarehousePurchases(input.purchases, warehouse.id, range)
    .filter(p => p.settlementMode !== 'metal')
    .sort((a, b) => createdMs(a.createdAt) - createdMs(b.createdAt) || a.id.localeCompare(b.id))
    .map(p => ({
      id: p.id,
      date: businessDate(p.createdAt),
      particular: cleanName(input.partyName(effectivePurchaseCounterpartyId(p) || p.supplierId || '')),
      person: p.managerId ? cleanName(input.partyName(p.managerId)) : '',
      inr: purchaseDealInr(p),
      rate: purchaseDealSheetRate(p),
      aed: purchaseDealAed(p),
      profit: 0,
    }));

  const sales: StatementEntry[] = filterWarehouseSales(input.sales, warehouse.id, range)
    .filter(s => s.settlementMode !== 'metal')
    .sort((a, b) => createdMs(a.createdAt) - createdMs(b.createdAt) || a.id.localeCompare(b.id))
    .map(s => {
      const line = saleProfits.get(s.id);
      return {
        id: s.id,
        date: businessDate(s.createdAt),
        particular: cleanName(getAdminSaleCustomerName(s, '', input.branches)),
        person: s.managerId ? cleanName(input.partyName(s.managerId)) : '',
        inr: saleDealInr(s),
        rate: saleDealSheetRate(s),
        aed: saleTableDisplayAed(s),
        profit: line && line.currency === 'AED' ? roundMoney(n(line.amount)) : 0,
      };
    });

  const openingInr = roundMoney(inrBook.opening);
  const openingAed = roundMoney(dealBook.aed.opening);

  return {
    warehouseName: warehouse.name,
    branchName: input.branchName ?? '',
    periodLabel: input.periodLabel,
    documentNo: input.documentNo,
    opening: {
      id: 'opening',
      date: range.startDate ?? '',
      particular: 'Opening',
      person: warehouse.name,
      inr: openingInr,
      rate: sheetRate(openingInr, openingAed),
      aed: openingAed,
      profit: 0,
    },
    purchases,
    sales,
    summary: {
      icPurchaseInr: roundMoney(metrics.cashPurchaseInr),
      icPurchaseCount: metrics.cashPurchases,
      icSaleInr: roundMoney(metrics.cashSaleInr),
      icSaleCount: metrics.cashSales,
      icStockInr: roundMoney(n(metrics.currentStock) * INR_PER_UNIT),
      icPlAed: roundMoney(metrics.cashGrossProfitAed),
      avgRate: n(metrics.icStockAvgAedRate),
      metalPurchaseInr: roundMoney(metrics.metalPurchaseInr),
      metalPurchaseCount: metrics.metalPurchases,
      metalSaleInr: roundMoney(metrics.metalSaleInr),
      metalSaleCount: metrics.metalSales,
      metalStockG: n(metrics.currentMetalG),
      metalPlInr: roundMoney(metrics.metalProfitInr),
      metalFxAed: roundMoney(metrics.metalProfitAed),
      aed: dealBook.aed,
      inr: inrBook,
    },
  };
}
