import { roundMoney } from '@/lib/icFunds/currencyPolicy';
import type { StatementEntry, WarehouseStatementData } from '@/lib/icFunds/warehouseStatementSource';

const EPS = 0.00005;

export const FUND_SHEET = {
  titleRow: 1,
  metaRow: 2,
  bannerRow: 3,
  headerRow: 4,
  firstDataRow: 5,
} as const;

export type { WarehouseStatementData };

export type FundSheetSide = {
  date: string;
  particular: string;
  person: string;
  inr: number;
  rate: number;
  aed: number;
};

export type FundSheetRow = {
  excelRow: number;
  buy: FundSheetSide | null;
  sale: FundSheetSide | null;
  profitAed: number;
  remainingAed: number;
  remainingInr: number;
  remainingAedFormula: string;
  remainingInrFormula: string;
  kind: 'opening' | 'deal' | 'adjustment';
};

export type FundSheetTotals = {
  buyInr: number;
  buyAed: number;
  buyRate: number;
  soldInr: number;
  soldAed: number;
  soldRate: number;
  remainingAed: number;
  remainingInr: number;
  profitAed: number;
};

export type FundSheetTile = { label: string; value: string };

export type FundSheetModel = {
  warehouseName: string;
  branchName: string;
  periodLabel: string;
  documentNo?: string;
  rows: FundSheetRow[];
  lastDataRow: number;
  totals: FundSheetTotals;
  summaryFormulas: {
    buyInr: string;
    buyAed: string;
    soldInr: string;
    soldAed: string;
    remainingAed: string;
    remainingInr: string;
    profitAed: string;
  };
  /** Rows of label/value tiles shown under the register (matches details page KPIs). */
  tiles: { title: string; items: FundSheetTile[] }[];
};

/** Buy A–F, Sold G–L, Position M–O */
const COL = {
  buyInr: 4,
  buyAed: 6,
  soldInr: 10,
  soldAed: 12,
  remAed: 13,
  remInr: 14,
  profit: 15,
} as const;

function n(value: number | null | undefined): number {
  const x = Number(value);
  return Number.isFinite(x) ? x : 0;
}

function sheetRate(inr: number, aed: number): number {
  if (Math.abs(inr) < 0.005 || Math.abs(aed) < 0.005) return 0;
  return Number(((aed * 1000) / inr).toFixed(4));
}

function colLetter(col: number): string {
  let nCol = col;
  let out = '';
  while (nCol > 0) {
    const rem = (nCol - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    nCol = Math.floor((nCol - 1) / 26);
  }
  return out;
}

function cell(col: number, row: number): string {
  return `${colLetter(col)}${row}`;
}

function side(entry: StatementEntry): FundSheetSide {
  return {
    date: entry.date,
    particular: entry.particular,
    person: entry.person,
    inr: entry.inr,
    rate: entry.rate,
    aed: entry.aed,
  };
}

function remainingFormulas(excelRow: number, isFirst: boolean) {
  const d = cell(COL.buyInr, excelRow);
  const f = cell(COL.buyAed, excelRow);
  const j = cell(COL.soldInr, excelRow);
  const l = cell(COL.soldAed, excelRow);
  const o = cell(COL.profit, excelRow);
  if (isFirst) {
    return {
      remainingInrFormula: `N(${d})-N(${j})`,
      remainingAedFormula: `N(${f})-N(${l})+N(${o})`,
    };
  }
  const mPrev = cell(COL.remAed, excelRow - 1);
  const nPrev = cell(COL.remInr, excelRow - 1);
  return {
    remainingInrFormula: `${nPrev}+N(${d})-N(${j})`,
    remainingAedFormula: `${mPrev}+N(${f})-N(${l})+N(${o})`,
  };
}

export function formatSheetAmount(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < EPS) return '';
  return amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Always prints a number (tiles must show 0.00 rather than blank). */
export function formatSheetAmountZero(amount: number): string {
  return formatSheetAmount(amount) || '0.00';
}

export function formatSheetRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '';
  return rate.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

export function formatSheetGrams(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < EPS) return '0.00 g';
  return `${amount.toLocaleString('en-IN', { maximumFractionDigits: 4 })} g`;
}

export function formatSheetDate(iso: string): string {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  if (!y || !m || !d) return iso;
  return `${d}-${m}-${y}`;
}

/** Midnight UTC serial: Excel/Sheets show the exact calendar day regardless of machine timezone. */
export function isoToSheetDate(iso: string): Date | null {
  if (!iso) return null;
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(Date.UTC(y, m - 1, d));
}

export function hideDate(prev: string | undefined, current: string): string {
  if (!current) return '';
  if (prev && prev === current) return '';
  return current;
}

export function safeFilenamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function branchLabel(name: string): string {
  const b = name || 'HO';
  return b === 'Himmath HQ' ? 'HO' : b;
}

export function buildWarehouseFundSheet(data: WarehouseStatementData): FundSheetModel {
  const { summary } = data;
  const buys: FundSheetSide[] = [side(data.opening), ...data.purchases.map(side)];
  const saleEntries = data.sales;
  const sales: FundSheetSide[] = saleEntries.map(side);
  const profits: number[] = saleEntries.map(s => s.profit);
  const kinds: FundSheetRow['kind'][] = buys.map((_, i) => (i === 0 ? 'opening' : 'deal'));

  const buyRows = buys.length;
  const saleRows = sales.length;
  const dealRows = Math.max(buyRows, saleRows, 1);

  const first = FUND_SHEET.firstDataRow;
  const rows: FundSheetRow[] = [];
  let remAed = 0;
  let remInr = 0;
  let totalBuyInr = 0;
  let totalBuyAed = 0;
  let totalSoldInr = 0;
  let totalSoldAed = 0;
  let totalProfit = 0;

  const pushRow = (
    buy: FundSheetSide | null,
    sale: FundSheetSide | null,
    profit: number,
    kind: FundSheetRow['kind'],
  ) => {
    const excelRow = first + rows.length;
    const bInr = buy ? n(buy.inr) : 0;
    const bAed = buy ? n(buy.aed) : 0;
    const sInr = sale ? n(sale.inr) : 0;
    const sAed = sale ? n(sale.aed) : 0;
    remAed = roundMoney(remAed + bAed - sAed + profit);
    remInr = roundMoney(remInr + bInr - sInr);
    totalBuyInr += bInr;
    totalBuyAed += bAed;
    totalSoldInr += sInr;
    totalSoldAed += sAed;
    totalProfit += profit;
    rows.push({
      excelRow,
      buy,
      sale,
      profitAed: profit,
      remainingAed: remAed,
      remainingInr: remInr,
      ...remainingFormulas(excelRow, rows.length === 0),
      kind,
    });
  };

  for (let i = 0; i < dealRows; i += 1) {
    pushRow(buys[i] ?? null, sales[i] ?? null, profits[i] ?? 0, kinds[i] ?? 'deal');
  }

  // Reconcile to the details page closing balances (metal flows, rounding, non-deal ledger entries).
  const adjAed = roundMoney(n(summary.aed.closing) - remAed);
  const adjInr = roundMoney(n(summary.inr.closing) - remInr);
  if (Math.abs(adjAed) >= 0.005 || Math.abs(adjInr) >= 0.005) {
    const label = 'Metal / other movements';
    const buyAdj = { inr: Math.max(adjInr, 0), aed: Math.max(adjAed, 0) };
    const saleAdj = { inr: Math.max(-adjInr, 0), aed: Math.max(-adjAed, 0) };
    const blank = { date: '', particular: label, person: '', rate: 0 };
    pushRow(
      buyAdj.inr > 0 || buyAdj.aed > 0 ? { ...blank, ...buyAdj } : null,
      saleAdj.inr > 0 || saleAdj.aed > 0 ? { ...blank, ...saleAdj } : null,
      0,
      'adjustment',
    );
  }

  const lastDataRow = first + rows.length - 1;
  const range = (col: number) => `${cell(col, first)}:${cell(col, lastDataRow)}`;

  const tiles: FundSheetModel['tiles'] = [
    {
      title: 'IC activity',
      items: [
        { label: `IC Purchases (${summary.icPurchaseCount})`, value: formatSheetAmountZero(summary.icPurchaseInr) },
        { label: `IC Sales (${summary.icSaleCount})`, value: formatSheetAmountZero(summary.icSaleInr) },
        { label: 'IC Stock', value: formatSheetAmountZero(summary.icStockInr) },
        { label: 'Avg rate', value: formatSheetRate(summary.avgRate) || '0.00' },
        { label: 'IC P&L (AED)', value: formatSheetAmountZero(summary.icPlAed) },
      ],
    },
    {
      title: 'AED book',
      items: [
        { label: 'AED Opening', value: formatSheetAmountZero(summary.aed.opening) },
        { label: 'Purchases (Dr)', value: formatSheetAmountZero(summary.aed.periodDebit) },
        { label: 'Sales (Cr)', value: formatSheetAmountZero(summary.aed.periodCredit) },
        { label: 'AED Closing', value: formatSheetAmountZero(summary.aed.closing) },
      ],
    },
    {
      title: 'INR book',
      items: [
        { label: 'INR Opening', value: formatSheetAmountZero(summary.inr.opening) },
        { label: 'In (Dr)', value: formatSheetAmountZero(summary.inr.periodDebit) },
        { label: 'Out (Cr)', value: formatSheetAmountZero(summary.inr.periodCredit) },
        { label: 'INR Closing', value: formatSheetAmountZero(summary.inr.closing) },
      ],
    },
    {
      title: 'Metal',
      items: [
        { label: `Metal Purchases (${summary.metalPurchaseCount})`, value: formatSheetAmountZero(summary.metalPurchaseInr) },
        { label: `Metal Sales (${summary.metalSaleCount})`, value: formatSheetAmountZero(summary.metalSaleInr) },
        { label: 'Metal Stock', value: formatSheetGrams(summary.metalStockG) },
        { label: 'Metal P&L (INR)', value: formatSheetAmountZero(summary.metalPlInr) },
        { label: 'Metal FX (AED)', value: formatSheetAmountZero(summary.metalFxAed) },
      ],
    },
  ];

  return {
    warehouseName: data.warehouseName || 'Warehouse',
    branchName: branchLabel(data.branchName),
    periodLabel: data.periodLabel,
    documentNo: data.documentNo,
    rows,
    lastDataRow,
    totals: {
      buyInr: roundMoney(totalBuyInr),
      buyAed: roundMoney(totalBuyAed),
      buyRate: sheetRate(totalBuyInr, totalBuyAed),
      soldInr: roundMoney(totalSoldInr),
      soldAed: roundMoney(totalSoldAed),
      soldRate: sheetRate(totalSoldInr, totalSoldAed),
      remainingAed: remAed,
      remainingInr: remInr,
      profitAed: roundMoney(totalProfit),
    },
    summaryFormulas: {
      buyInr: `SUM(${range(COL.buyInr)})`,
      buyAed: `SUM(${range(COL.buyAed)})`,
      soldInr: `SUM(${range(COL.soldInr)})`,
      soldAed: `SUM(${range(COL.soldAed)})`,
      remainingAed: cell(COL.remAed, lastDataRow),
      remainingInr: cell(COL.remInr, lastDataRow),
      profitAed: `SUM(${range(COL.profit)})`,
    },
    tiles,
  };
}
