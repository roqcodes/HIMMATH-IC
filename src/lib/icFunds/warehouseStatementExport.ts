import {
  formatVocDate,
  openTallyLedgerPreview,
  printTallyLedgerPdf,
  type TallyLedgerKpiCard,
  type TallyLedgerLine,
  type TallyLedgerPdfData,
} from '@/lib/icFunds/tallyLedgerPdf';
import type { ICWarehousePLLine, ICWarehousePLWarehouseSummary } from '@/lib/icFunds/warehouseProfit';
import { INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';
import type ExcelJSTypes from 'exceljs';

export type WarehouseStatementExportData = {
  branchName?: string;
  periodLabel: string;
  warehouseName?: string;
  warehouses: ICWarehousePLWarehouseSummary[];
  lines: ICWarehousePLLine[];
  documentNo?: string;
};

type StockTotals = {
  opening: number;
  incoming: number;
  outgoing: number;
  closing: number;
};

const numberFormat = '#,##0.00;[Red](#,##0.00);-';
const quantityFormat = '#,##0.####;[Red](#,##0.####);-';
const navy = 'FF172B4D';
const muted = 'FFF1F5F9';
const border = 'FFD8E0EA';

function icUnitsInr(units: number): number {
  return units * INR_PER_UNIT;
}

function formatOb(amount: number, book: 'AED' | 'INR'): string {
  const n = Number.isFinite(amount) ? Math.abs(amount) : 0;
  const num = n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return book === 'INR' ? `₹${num}` : `AED ${num}`;
}

function fmtQtyGrams(n: number): string {
  return `${n.toLocaleString('en-IN', { maximumFractionDigits: 4 })} g`;
}

function activityLabel(line: ICWarehousePLLine): string {
  if (line.lineKind === 'metal_purchase') return 'Bought metal';
  if (line.lineKind === 'ic_purchase') return 'IC purchase';
  return line.settlementMode === 'metal' ? 'Metal sale' : 'IC sale';
}

function lineReference(line: ICWarehousePLLine): string {
  const raw = String(line.referenceId || line.saleId).replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase();
  const prefix = line.lineKind === 'metal_purchase' ? 'MPR' : line.lineKind === 'ic_purchase' ? 'PUR' : 'SAL';
  return `${prefix}-${raw}`;
}

function sortLines(lines: ICWarehousePLLine[]): ICWarehousePLLine[] {
  return [...lines].sort((a, b) => a.saleDate.localeCompare(b.saleDate) || a.eventAtMs - b.eventAtMs);
}

function isMetalLine(line: ICWarehousePLLine): boolean {
  return line.settlementMode === 'metal';
}

function icLines(data: WarehouseStatementExportData): ICWarehousePLLine[] {
  return sortLines(data.lines.filter(line => !isMetalLine(line)));
}

function metalLines(data: WarehouseStatementExportData): ICWarehousePLLine[] {
  return sortLines(data.lines.filter(line => isMetalLine(line)));
}

function icStockTotals(data: WarehouseStatementExportData): StockTotals {
  const w = data.warehouses[0];
  if (!w) return { opening: 0, incoming: 0, outgoing: 0, closing: 0 };
  return {
    opening: icUnitsInr(w.openingUnits),
    incoming: icUnitsInr(w.unitsIn),
    outgoing: icUnitsInr(w.unitsOut),
    closing: icUnitsInr(w.closingUnits),
  };
}

function metalStockTotals(data: WarehouseStatementExportData): StockTotals {
  const w = data.warehouses[0];
  if (!w) return { opening: 0, incoming: 0, outgoing: 0, closing: 0 };
  return {
    opening: w.openingMetalG,
    incoming: w.metalInG,
    outgoing: w.metalOutG,
    closing: w.closingMetalG,
  };
}

function warehouseDisplayName(data: WarehouseStatementExportData): string {
  return data.warehouseName?.trim() || data.warehouses[0]?.warehouseName || 'Warehouse';
}

function branchLabel(data: WarehouseStatementExportData): string {
  const b = data.branchName || 'HO';
  return b === 'Himmath HQ' ? 'HO' : b;
}

function lineRevenue(line: ICWarehousePLLine, metal: boolean): number {
  if (metal) {
    if (line.lineKind === 'metal_purchase') return 0;
    if (line.metalDisplayRevenueInr != null) return line.metalDisplayRevenueInr;
    return line.bookedCurrency === 'INR' ? line.revenue : 0;
  }
  return line.lineKind === 'ic_purchase' ? 0 : Number(line.revenue) || 0;
}

function lineCost(line: ICWarehousePLLine, metal: boolean): number {
  if (metal) {
    if (line.metalDisplayCostInr != null) return line.metalDisplayCostInr;
    return line.bookedCurrency === 'INR' ? line.cogs : 0;
  }
  return Number(line.cogs) || 0;
}

function lineProfit(line: ICWarehousePLLine, metal: boolean): number {
  if (metal) {
    if (line.lineKind === 'metal_purchase') return 0;
    if (line.metalDisplayProfitInr != null) return line.metalDisplayProfitInr;
    return line.bookedCurrency === 'INR' ? line.grossProfit : 0;
  }
  return line.lineKind === 'ic_purchase' ? 0 : Number(line.grossProfit) || 0;
}

function moneyNote(line: ICWarehousePLLine, metal: boolean): string {
  const sales = lineRevenue(line, metal);
  const cost = lineCost(line, metal);
  const pl = lineProfit(line, metal);
  if (metal) {
    const fx = Number(line.metalDisplayProfitAed) || 0;
    return `Sales INR ${formatOb(sales, 'INR')} · Cost ${formatOb(cost, 'INR')} · P&L ${formatOb(pl, 'INR')} · FX ${formatOb(fx, 'AED')}`;
  }
  return `Sales AED ${formatOb(sales, 'AED').replace('AED ', '')} · COGS AED ${formatOb(cost, 'AED').replace('AED ', '')} · IC P&L AED ${formatOb(pl, 'AED').replace('AED ', '')}`;
}

function buildMovementSheet(
  data: WarehouseStatementExportData,
  mode: 'ic' | 'metal',
): TallyLedgerPdfData {
  const metal = mode === 'metal';
  const stock = metal ? metalStockTotals(data) : icStockTotals(data);
  const name = warehouseDisplayName(data);
  const branch = branchLabel(data);
  const lines = metal ? metalLines(data) : icLines(data);
  let running = stock.opening;

  const ledger: TallyLedgerLine[] = lines.map(line => {
    const purchase = line.lineKind !== 'sale';
    const quantity = metal
      ? Number(line.metalWeightG ?? line.units) || 0
      : icUnitsInr(Number(line.units) || 0);
    const debit = purchase ? quantity : 0;
    const credit = purchase ? 0 : quantity;
    running += debit - credit;
    return {
      branch,
      voucher: lineReference(line),
      date: formatVocDate(line.saleDate),
      narration: `${line.customerName} · ${activityLabel(line)} · ${moneyNote(line, metal)}`,
      debit,
      credit,
      balance: running,
    };
  });

  return {
    title: `Warehouse Statement — ${name}`,
    tableTitle: metal ? '2. METAL STOCK' : '1. IC STOCK (INR)',
    tableTitleAr: metal ? 'مخزون المعدن' : 'مخزون IC بالروبية',
    tableMeta: `Book: ${metal ? 'Metal' : 'IC'} · ${ledger.length} Entries`,
    partyCode: data.warehouses[0]?.warehouseId.slice(0, 10) ?? 'WH',
    partyName: name,
    partyAddress: `Period: ${data.periodLabel}`,
    currencyLabel: metal ? 'G' : 'INR',
    openingBalance: stock.opening,
    closingBalance: running,
    lines: ledger,
  };
}

function buildKpiCards(data: WarehouseStatementExportData): TallyLedgerKpiCard[] {
  const ic = icStockTotals(data);
  const metal = metalStockTotals(data);
  const w = data.warehouses[0];
  return [
    {
      title: 'INR STOCK (IC)',
      titleAr: 'مخزون IC',
      openingText: `OB: ${formatOb(ic.opening, 'INR')}`,
      debit: ic.incoming,
      credit: ic.outgoing,
      closing: ic.closing,
      closingPrefix: '₹',
      debitLabel: 'IN (DR)',
      creditLabel: 'OUT (CR)',
      closingLabel: 'INR CLOSING',
      closingText: formatOb(ic.closing, 'INR'),
    },
    {
      title: 'METAL STOCK',
      titleAr: 'مخزون المعدن',
      openingText: `OB: ${fmtQtyGrams(metal.opening)}`,
      debit: metal.incoming,
      credit: metal.outgoing,
      closing: metal.closing,
      closingPrefix: 'g',
      debitLabel: 'IN (G)',
      creditLabel: 'OUT (G)',
      closingLabel: 'CLOSING',
      closingText: fmtQtyGrams(metal.closing),
    },
    {
      title: 'IC P&L (AED)',
      titleAr: 'ربح IC',
      openingText: `Period: ${data.periodLabel}`,
      debit: w?.revenue ?? 0,
      credit: w?.cogs ?? 0,
      closing: w?.grossProfit ?? 0,
      closingPrefix: 'AED',
      debitLabel: 'SALES (AED)',
      creditLabel: 'COGS (AED)',
      closingLabel: 'IC P&L',
      closingText: formatOb(w?.grossProfit ?? 0, 'AED'),
    },
    {
      title: 'METAL P&L (INR)',
      titleAr: 'ربح المعدن',
      openingText: `FX AED ${formatOb(w?.metalProfitAed ?? 0, 'AED')}`,
      debit: w?.metalProfitInr ?? 0,
      credit: 0,
      closing: w?.metalProfitInr ?? 0,
      closingPrefix: '₹',
      debitLabel: 'P&L (INR)',
      creditLabel: 'LOSS',
      closingLabel: 'METAL P&L',
      closingText: formatOb(w?.metalProfitInr ?? 0, 'INR'),
    },
  ];
}

export function buildWarehouseStatementSheets(data: WarehouseStatementExportData): TallyLedgerPdfData[] {
  return [buildMovementSheet(data, 'ic'), buildMovementSheet(data, 'metal')];
}

function documentTitle(data: WarehouseStatementExportData): string {
  return `Warehouse Statement · INR · ${warehouseDisplayName(data)}`;
}

function docOptions(data: WarehouseStatementExportData) {
  return {
    stack: true as const,
    kpiCards: buildKpiCards(data),
    documentNo: data.documentNo,
  };
}

export function exportWarehouseStatementPdf(data: WarehouseStatementExportData): boolean {
  return printTallyLedgerPdf(buildWarehouseStatementSheets(data), documentTitle(data), docOptions(data));
}

export function openWarehouseStatementPreview(data: WarehouseStatementExportData): void {
  openTallyLedgerPreview(buildWarehouseStatementSheets(data), documentTitle(data), docOptions(data));
}

function styleSectionRow(row: ExcelJSTypes.Row) {
  row.height = 22;
  row.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: navy } };
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.alignment = { vertical: 'middle' };
  });
}

function styleHeaderRow(row: ExcelJSTypes.Row) {
  row.height = 20;
  row.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: muted } };
    cell.font = { bold: true, color: { argb: navy }, size: 10 };
    cell.border = { bottom: { style: 'thin', color: { argb: border } } };
    cell.alignment = { vertical: 'middle' };
  });
}

function styleTitle(sheet: ExcelJSTypes.Worksheet, title: string, subtitle: string, columns: number) {
  sheet.mergeCells(1, 1, 1, columns);
  sheet.getCell(1, 1).value = title;
  sheet.getCell(1, 1).font = { bold: true, size: 18, color: { argb: navy } };
  sheet.getRow(1).height = 30;
  sheet.mergeCells(2, 1, 2, columns);
  sheet.getCell(2, 1).value = subtitle;
  sheet.getCell(2, 1).font = { size: 10, color: { argb: 'FF64748B' } };
  sheet.getRow(2).height = 20;
}

function safeFilenamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function addLedgerSheet(
  workbook: ExcelJSTypes.Workbook,
  sheetName: string,
  title: string,
  data: WarehouseStatementExportData,
  mode: 'ic' | 'metal',
) {
  const metal = mode === 'metal';
  const stock = metal ? metalStockTotals(data) : icStockTotals(data);
  const branch = branchLabel(data);
  const lines = metal ? metalLines(data) : icLines(data);
  let running = stock.opening;

  const sheet = workbook.addWorksheet(sheetName, { views: [{ showGridLines: false }] });
  const cols = 7;
  sheet.columns = [
    { width: 10 }, { width: 14 }, { width: 12 }, { width: 48 }, { width: 16 }, { width: 16 }, { width: 18 },
  ];
  styleTitle(sheet, title, `Period: ${data.periodLabel} · ${lines.length} entries`, cols);

  const header = sheet.addRow(['Branch', 'Voucher', 'Voc Date', 'Narration', 'Debit', 'Credit', 'Balance']);
  styleHeaderRow(header);
  const bf = sheet.addRow(['', '', '', 'Balance B/F', '', '', running]);
  bf.font = { bold: true };
  bf.getCell(7).numFmt = metal ? quantityFormat : numberFormat;

  for (const line of lines) {
    const purchase = line.lineKind !== 'sale';
    const quantity = metal
      ? Number(line.metalWeightG ?? line.units) || 0
      : icUnitsInr(Number(line.units) || 0);
    const debit = purchase ? quantity : 0;
    const credit = purchase ? 0 : quantity;
    running += debit - credit;
    const row = sheet.addRow([
      branch,
      lineReference(line),
      formatVocDate(line.saleDate),
      `${line.customerName} · ${activityLabel(line)} · ${moneyNote(line, metal)}`,
      debit || '',
      credit || '',
      running,
    ]);
    row.getCell(5).numFmt = metal ? quantityFormat : numberFormat;
    row.getCell(6).numFmt = metal ? quantityFormat : numberFormat;
    row.getCell(7).numFmt = metal ? quantityFormat : numberFormat;
  }

  const footer = sheet.addRow(['', '', '', 'Closing', '', '', running]);
  footer.font = { bold: true };
  footer.getCell(7).numFmt = metal ? quantityFormat : numberFormat;
  sheet.views = [{ state: 'frozen', ySplit: 4 }];
}

export async function exportWarehouseStatementXlsx(data: WarehouseStatementExportData): Promise<void> {
  const imported = await import('exceljs');
  const ExcelJS = imported.default;
  const workbook = new ExcelJS.Workbook();
  const name = warehouseDisplayName(data);
  const ic = icStockTotals(data);
  const metal = metalStockTotals(data);
  const w = data.warehouses[0];

  workbook.creator = 'Himmath';
  workbook.subject = documentTitle(data);
  workbook.created = new Date();

  const summary = workbook.addWorksheet('Summary', { views: [{ showGridLines: false }] });
  summary.columns = [{ width: 28 }, { width: 22 }, { width: 14 }];
  styleTitle(summary, documentTitle(data), `Warehouse: ${name}   |   Period: ${data.periodLabel}`, 3);
  summary.addRow([]);
  const kpiHeader = summary.addRow(['Measure', 'Amount', 'Book']);
  styleHeaderRow(kpiHeader);

  const rows: Array<[string, number, string]> = [
    ['INR Opening', ic.opening, 'INR'],
    ['INR In (Dr)', ic.incoming, 'INR'],
    ['INR Out (Cr)', ic.outgoing, 'INR'],
    ['INR Closing', ic.closing, 'INR'],
    ['Metal opening', metal.opening, 'g'],
    ['Metal in', metal.incoming, 'g'],
    ['Metal out', metal.outgoing, 'g'],
    ['Metal closing', metal.closing, 'g'],
    ['IC Sales', w?.revenue ?? 0, 'AED'],
    ['COGS', w?.cogs ?? 0, 'AED'],
    ['IC P&L', w?.grossProfit ?? 0, 'AED'],
    ['Metal P&L', w?.metalProfitInr ?? 0, 'INR'],
    ['AED FX profit', w?.metalProfitAed ?? 0, 'AED'],
  ];
  for (const [label, amount, book] of rows) {
    const row = summary.addRow([label, amount, book]);
    row.getCell(2).numFmt = book === 'g' ? quantityFormat : numberFormat;
  }
  summary.views = [{ state: 'frozen', ySplit: 4 }];

  addLedgerSheet(workbook, 'IC stock (INR)', 'IC stock movement · INR', data, 'ic');
  addLedgerSheet(workbook, 'Metal stock', 'Metal stock movement', data, 'metal');

  const all = workbook.addWorksheet('All transactions', { views: [{ showGridLines: false }] });
  all.columns = [
    { width: 12 }, { width: 12 }, { width: 22 }, { width: 16 }, { width: 16 },
    { width: 14 }, { width: 14 }, { width: 14 },
  ];
  styleTitle(all, 'Combined activity', `Period: ${data.periodLabel}`, 8);
  const txHeader = all.addRow([
    'Date', 'Ref', 'Party', 'Type', 'Amount (INR)', 'Sales', 'Cost', 'P&L',
  ]);
  styleHeaderRow(txHeader);
  for (const line of sortLines(data.lines)) {
    const metalLine = isMetalLine(line);
    const purchase = line.lineKind !== 'sale';
    const movementInr = metalLine
      ? purchase
        ? lineCost(line, true)
        : lineRevenue(line, true) || lineCost(line, true)
      : icUnitsInr(Number(line.units) || 0);
    const row = all.addRow([
      formatVocDate(line.saleDate),
      lineReference(line),
      line.customerName,
      activityLabel(line),
      movementInr,
      lineRevenue(line, metalLine),
      lineCost(line, metalLine),
      lineProfit(line, metalLine),
    ]);
    row.getCell(5).numFmt = numberFormat;
    for (let c = 6; c <= 8; c += 1) row.getCell(c).numFmt = numberFormat;
  }

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([new Uint8Array(buffer)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `warehouse-statement-${safeFilenamePart(name)}-${safeFilenamePart(data.periodLabel) || 'period'}.xlsx`;
  anchor.click();
  URL.revokeObjectURL(url);
}