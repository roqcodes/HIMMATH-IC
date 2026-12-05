import { printHtmlDocument } from '@/lib/icFunds/booksExport';
import {
  buildWarehouseFundSheet,
  formatSheetAmount,
  formatSheetDate,
  formatSheetRate,
  FUND_SHEET,
  hideDate,
  isoToSheetDate,
  safeFilenamePart,
  type FundSheetModel,
  type FundSheetRow,
  type FundSheetSide,
  type WarehouseStatementData,
} from '@/lib/icFunds/warehouseStatementFundSheet';
import type ExcelJSTypes from 'exceljs';

export type { WarehouseStatementData };

const moneyFmt = '#,##0.00;[Red]-#,##0.00;';
const rateFmt = '0.00##';
const dateFmt = 'dd-mm-yyyy';
const buyRed = 'FFC00000';
const soldAmber = 'FFFFC000';
const headBlack = 'FF111827';
const navy = 'FF172B4D';
const buyTint = 'FFFFF5F5';
const soldTint = 'FFFFFBEB';
const posTint = 'FFF8FAFC';
const white = 'FFFFFFFF';
const thin = 'FFE5E7EB';
const LAST_COL = 15;

function documentTitle(model: FundSheetModel): string {
  return `Warehouse Statement · ${model.warehouseName}`;
}

function formula(f: string, result: number | string): ExcelJSTypes.CellValue {
  return { formula: f, result } as ExcelJSTypes.CellValue;
}

function applyBorder(cell: ExcelJSTypes.Cell) {
  cell.border = {
    top: { style: 'thin', color: { argb: thin } },
    left: { style: 'thin', color: { argb: thin } },
    bottom: { style: 'thin', color: { argb: thin } },
    right: { style: 'thin', color: { argb: thin } },
  };
}

function fill(cell: ExcelJSTypes.Cell, argb: string) {
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

function moneyCell(cell: ExcelJSTypes.Cell, value: number | ExcelJSTypes.CellValue, fmt = moneyFmt) {
  cell.value = value;
  cell.numFmt = fmt;
  cell.alignment = { horizontal: 'right', vertical: 'middle' };
}

function present(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && Math.abs(value) > 0.00005;
}

function sideCells(s: FundSheetSide | null, prevDate: string | undefined) {
  if (!s) {
    return { date: '', particular: '', person: '', inr: null as number | null, rate: null as number | null, aed: null as number | null };
  }
  return {
    date: hideDate(prevDate, s.date),
    particular: s.particular,
    person: s.person,
    inr: present(s.inr) ? s.inr : null,
    rate: s.rate > 0 ? s.rate : null,
    aed: present(s.aed) ? s.aed : null,
  };
}

function paintRange(sheet: ExcelJSTypes.Worksheet, row: number, from: number, to: number, bg: string, color: string) {
  for (let c = from; c <= to; c += 1) {
    const cell = sheet.getCell(row, c);
    fill(cell, bg);
    cell.font = { bold: true, size: 10, color: { argb: color } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  }
}

function writeHeaderBand(sheet: ExcelJSTypes.Worksheet, model: FundSheetModel) {
  sheet.mergeCells(1, 1, 1, LAST_COL);
  const title = sheet.getCell(1, 1);
  title.value = documentTitle(model);
  title.font = { bold: true, size: 15, color: { argb: navy } };
  title.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(1).height = 24;

  sheet.mergeCells(2, 1, 2, LAST_COL);
  const meta = sheet.getCell(2, 1);
  meta.value = [model.periodLabel, model.branchName, model.documentNo].filter(Boolean).join('  ·  ');
  meta.font = { size: 9, color: { argb: 'FF64748B' } };
  sheet.getRow(2).height = 16;

  sheet.mergeCells('A3:F3');
  sheet.mergeCells('G3:L3');
  sheet.mergeCells('M3:O3');
  sheet.getCell('A3').value = 'BUY';
  sheet.getCell('G3').value = 'SOLD';
  sheet.getCell('M3').value = 'POSITION';
  paintRange(sheet, 3, 1, 6, buyRed, white);
  paintRange(sheet, 3, 7, 12, soldAmber, headBlack);
  paintRange(sheet, 3, 13, 15, headBlack, white);
  sheet.getRow(3).height = 19;

  const headers = [
    'Date', 'Particular', 'Person', 'Buy INR', 'Rate', 'AED Paid',
    'Date', 'Particular', 'Person', 'Sold INR', 'Rate', 'AED Received',
    'Remaining AED', 'Remaining INR', 'Profit',
  ];
  const header = sheet.getRow(FUND_SHEET.headerRow);
  header.height = 18;
  headers.forEach((label, i) => {
    const col = i + 1;
    const cell = header.getCell(col);
    cell.value = label;
    fill(cell, col <= 6 ? buyRed : col <= 12 ? soldAmber : headBlack);
    cell.font = { bold: true, size: 9, color: { argb: col >= 7 && col <= 12 ? headBlack : white } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    applyBorder(cell);
  });
}

function writeDataRow(
  sheet: ExcelJSTypes.Worksheet,
  row: FundSheetRow,
  prevBuyDate: string | undefined,
  prevSaleDate: string | undefined,
) {
  const excelRow = sheet.getRow(row.excelRow);
  const buy = sideCells(row.buy, prevBuyDate);
  const sale = sideCells(row.sale, prevSaleDate);
  const buyDate = isoToSheetDate(buy.date);
  const saleDate = isoToSheetDate(sale.date);

  excelRow.getCell(1).value = buyDate ?? '';
  if (buyDate) excelRow.getCell(1).numFmt = dateFmt;
  excelRow.getCell(2).value = buy.particular;
  excelRow.getCell(3).value = buy.person;
  if (buy.inr != null) moneyCell(excelRow.getCell(4), buy.inr);
  if (buy.rate != null) moneyCell(excelRow.getCell(5), buy.rate, rateFmt);
  if (buy.aed != null) moneyCell(excelRow.getCell(6), buy.aed);

  excelRow.getCell(7).value = saleDate ?? '';
  if (saleDate) excelRow.getCell(7).numFmt = dateFmt;
  excelRow.getCell(8).value = sale.particular;
  excelRow.getCell(9).value = sale.person;
  if (sale.inr != null) moneyCell(excelRow.getCell(10), sale.inr);
  if (sale.rate != null) moneyCell(excelRow.getCell(11), sale.rate, rateFmt);
  if (sale.aed != null) moneyCell(excelRow.getCell(12), sale.aed);

  moneyCell(excelRow.getCell(13), formula(row.remainingAedFormula, row.remainingAed));
  moneyCell(excelRow.getCell(14), formula(row.remainingInrFormula, row.remainingInr));
  if (present(row.profitAed)) moneyCell(excelRow.getCell(15), row.profitAed);

  excelRow.height = 18;
  for (let c = 1; c <= LAST_COL; c += 1) {
    const cell = excelRow.getCell(c);
    cell.font = { size: 10 };
    cell.alignment = { vertical: 'middle', horizontal: cell.alignment?.horizontal };
    applyBorder(cell);
    if (c <= 6) fill(cell, buyTint);
    else if (c <= 12) fill(cell, soldTint);
    else fill(cell, posTint);
  }
  if (row.kind === 'opening') {
    for (const c of [2, 4, 5, 6, 13, 14]) excelRow.getCell(c).font = { bold: true, size: 10, color: { argb: navy } };
  }
  if (row.kind === 'adjustment') {
    for (const c of [2, 8]) excelRow.getCell(c).font = { italic: true, size: 10, color: { argb: 'FF64748B' } };
  }
}

function writeFooter(sheet: ExcelJSTypes.Worksheet, model: FundSheetModel) {
  const totalRowIdx = model.lastDataRow + 1;
  const totalRow = sheet.getRow(totalRowIdx);
  const f = model.summaryFormulas;
  const t = model.totals;
  totalRow.getCell(2).value = 'Total';
  totalRow.getCell(8).value = 'Total';
  moneyCell(totalRow.getCell(4), formula(f.buyInr, t.buyInr));
  moneyCell(
    totalRow.getCell(5),
    formula(`IF(N(D${totalRowIdx})=0,"",N(F${totalRowIdx})*1000/N(D${totalRowIdx}))`, t.buyRate || ''),
    rateFmt,
  );
  moneyCell(totalRow.getCell(6), formula(f.buyAed, t.buyAed));
  moneyCell(totalRow.getCell(10), formula(f.soldInr, t.soldInr));
  moneyCell(
    totalRow.getCell(11),
    formula(`IF(N(J${totalRowIdx})=0,"",N(L${totalRowIdx})*1000/N(J${totalRowIdx}))`, t.soldRate || ''),
    rateFmt,
  );
  moneyCell(totalRow.getCell(12), formula(f.soldAed, t.soldAed));
  moneyCell(totalRow.getCell(13), formula(f.remainingAed, t.remainingAed));
  moneyCell(totalRow.getCell(14), formula(f.remainingInr, t.remainingInr));
  moneyCell(totalRow.getCell(15), formula(f.profitAed, t.profitAed));
  totalRow.height = 20;
  for (let c = 1; c <= LAST_COL; c += 1) {
    const cell = totalRow.getCell(c);
    cell.font = { bold: true, size: 10 };
    applyBorder(cell);
    fill(cell, 'FFE2E8F0');
  }

  // KPI tiles: 5 slots of 3 columns each.
  let r = totalRowIdx + 2;
  for (const group of model.tiles) {
    sheet.mergeCells(r, 1, r, LAST_COL);
    const head = sheet.getCell(r, 1);
    head.value = group.title.toUpperCase();
    head.font = { bold: true, size: 9, color: { argb: white } };
    head.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    for (let c = 1; c <= LAST_COL; c += 1) fill(sheet.getCell(r, c), navy);
    sheet.getRow(r).height = 16;

    const labelRow = r + 1;
    const valueRow = r + 2;
    group.items.forEach((item, i) => {
      const c1 = i * 3 + 1;
      const c3 = c1 + 2;
      sheet.mergeCells(labelRow, c1, labelRow, c3);
      sheet.mergeCells(valueRow, c1, valueRow, c3);
      const labelCell = sheet.getCell(labelRow, c1);
      labelCell.value = item.label;
      labelCell.font = { bold: true, size: 8, color: { argb: 'FF64748B' } };
      labelCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      const valueCell = sheet.getCell(valueRow, c1);
      valueCell.value = item.value;
      valueCell.font = { bold: true, size: 12, color: { argb: headBlack } };
      valueCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    });
    for (let c = 1; c <= LAST_COL; c += 1) {
      applyBorder(sheet.getCell(labelRow, c));
      applyBorder(sheet.getCell(valueRow, c));
    }
    sheet.getRow(labelRow).height = 15;
    sheet.getRow(valueRow).height = 22;
    r += 4;
  }
}

async function buildWorkbook(data: WarehouseStatementData): Promise<ExcelJSTypes.Workbook> {
  const imported = await import('exceljs');
  const ExcelJS = imported.default;
  const model = buildWarehouseFundSheet(data);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Himmath';
  workbook.subject = documentTitle(model);
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Warehouse statement', {
    views: [{ showGridLines: false, state: 'frozen', ySplit: FUND_SHEET.headerRow }],
    pageSetup: {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.35, right: 0.35, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
      printTitlesRow: '1:4',
    },
  });

  sheet.columns = [
    { width: 12 }, { width: 24 }, { width: 14 }, { width: 18 }, { width: 10 }, { width: 16 },
    { width: 12 }, { width: 24 }, { width: 14 }, { width: 18 }, { width: 10 }, { width: 16 },
    { width: 17 }, { width: 18 }, { width: 12 },
  ];

  writeHeaderBand(sheet, model);
  let prevBuyDate: string | undefined;
  let prevSaleDate: string | undefined;
  for (const row of model.rows) {
    writeDataRow(sheet, row, prevBuyDate, prevSaleDate);
    if (row.buy?.date) prevBuyDate = row.buy.date;
    if (row.sale?.date) prevSaleDate = row.sale.date;
  }
  writeFooter(sheet, model);
  return workbook;
}

export async function buildWarehouseStatementWorkbook(
  data: WarehouseStatementData,
): Promise<ExcelJSTypes.Workbook> {
  return buildWorkbook(data);
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tdNum(value: number | null | undefined, className = 'num'): string {
  return `<td class="${className}">${escapeHtml(formatSheetAmount(value ?? 0))}</td>`;
}

function tdRate(value: number | null | undefined): string {
  return `<td class="num">${escapeHtml(formatSheetRate(value ?? 0))}</td>`;
}

function tdText(value: string, className = ''): string {
  return `<td class="${className}">${escapeHtml(value)}</td>`;
}

function buildWarehouseStatementHtml(data: WarehouseStatementData, preview: boolean): string {
  const model = buildWarehouseFundSheet(data);
  const title = documentTitle(model);
  const fileTitle = model.documentNo || title;
  let prevBuyDate: string | undefined;
  let prevSaleDate: string | undefined;
  const body = model.rows
    .map(row => {
      const buy = sideCells(row.buy, prevBuyDate);
      const sale = sideCells(row.sale, prevSaleDate);
      if (row.buy?.date) prevBuyDate = row.buy.date;
      if (row.sale?.date) prevSaleDate = row.sale.date;
      const cls = row.kind === 'opening' ? ' class="open"' : row.kind === 'adjustment' ? ' class="adj"' : '';
      return `<tr${cls}>
        ${tdText(formatSheetDate(buy.date), 'date')}
        ${tdText(buy.particular, 'part')}
        ${tdText(buy.person)}
        ${tdNum(buy.inr)}
        ${tdRate(buy.rate)}
        ${tdNum(buy.aed)}
        ${tdText(formatSheetDate(sale.date), 'date')}
        ${tdText(sale.particular, 'part')}
        ${tdText(sale.person)}
        ${tdNum(sale.inr)}
        ${tdRate(sale.rate)}
        ${tdNum(sale.aed)}
        ${tdNum(row.remainingAed, 'num pos')}
        ${tdNum(row.remainingInr, 'num pos')}
        ${tdNum(row.profitAed, 'num pos')}
      </tr>`;
    })
    .join('');

  const t = model.totals;
  const tiles = model.tiles
    .map(
      group => `<div class="grp">
        <h3>${escapeHtml(group.title)}</h3>
        <div class="tiles">
          ${group.items
            .map(item => `<div><span>${escapeHtml(item.label)}</span><b>${escapeHtml(item.value)}</b></div>`)
            .join('')}
        </div>
      </div>`,
    )
    .join('');

  const previewBar = preview
    ? `<div class="preview-bar">
        <h4>${escapeHtml(fileTitle)}</h4>
        <div>
          <button type="button" class="preview-btn" onclick="window.print()">Print / Save PDF</button>
          <button type="button" class="close-btn" onclick="window.close()">Close</button>
        </div>
      </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(fileTitle)}</title>
  <style>
    @page { size: A4 landscape; margin: 8mm; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      background: ${preview ? '#e5e7eb' : '#fff'};
      color: #111;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 10px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .preview-bar {
      position: sticky; top: 0; z-index: 20;
      display: flex; justify-content: space-between; align-items: center;
      background: #111827; color: #fff; padding: 8px 16px;
    }
    .preview-bar h4 { margin: 0; font-size: 13px; font-weight: 600; }
    .preview-btn, .close-btn {
      border-radius: 4px; font-size: 12px; font-weight: 600; cursor: pointer; padding: 5px 12px;
    }
    .preview-btn { background: #2563eb; color: #fff; border: 0; }
    .close-btn { background: transparent; color: #cbd5e1; border: 1px solid #475569; }
    .sheet { width: 277mm; margin: ${preview ? '16px auto' : '0'}; background: #fff; padding: 8px 10px 14px; }
    h1 { margin: 0; font-size: 17px; color: #172b4d; }
    .meta { color: #64748b; margin: 2px 0 8px; font-size: 10px; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #e5e7eb; padding: 3px 5px; vertical-align: middle; }
    th { font-size: 8px; text-transform: uppercase; letter-spacing: 0.03em; }
    .banner td { text-align: center; font-weight: 700; font-size: 11px; color: #fff; padding: 5px; }
    .buy-h { background: #c00000; }
    .sold-h { background: #ffc000; color: #111 !important; }
    .pos-h { background: #111827; }
    .col-h .buy { background: #c00000; color: #fff; }
    .col-h .sold { background: #ffc000; color: #111; }
    .col-h .pos { background: #111827; color: #fff; }
    td.date { white-space: nowrap; width: 62px; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    td.pos { background: #f8fafc; }
    tr.open td { font-weight: 700; color: #172b4d; }
    tr.adj td { font-style: italic; color: #64748b; }
    tbody td:nth-child(-n+6) { background: #fff5f5; }
    tbody td:nth-child(n+7):nth-child(-n+12) { background: #fffbeb; }
    tbody td:nth-child(n+13) { background: #f8fafc; }
    tfoot td { font-weight: 700; background: #e2e8f0; }
    .grp { margin-top: 8px; border: 1px solid #e5e7eb; break-inside: avoid; }
    .grp h3 { margin: 0; padding: 3px 8px; font-size: 8px; letter-spacing: 0.06em; text-transform: uppercase; background: #172b4d; color: #fff; }
    .tiles { display: grid; grid-template-columns: repeat(5, 1fr); }
    .tiles div { padding: 4px 8px; border-right: 1px solid #e5e7eb; }
    .tiles div:last-child { border-right: 0; }
    .tiles span { display: block; color: #64748b; font-size: 8px; text-transform: uppercase; }
    .tiles b { font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    @media print {
      body { background: #fff; }
      .preview-bar { display: none; }
      .sheet { margin: 0; width: auto; padding: 0; }
      thead { display: table-header-group; }
      tfoot { display: table-footer-group; }
      tr { page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  ${previewBar}
  <article class="sheet">
    <h1>${escapeHtml(title)}</h1>
    <p class="meta">${escapeHtml([model.periodLabel, model.branchName, model.documentNo].filter(Boolean).join('  ·  '))}</p>
    <table>
      <thead>
        <tr class="banner">
          <td class="buy-h" colspan="6">BUY</td>
          <td class="sold-h" colspan="6">SOLD</td>
          <td class="pos-h" colspan="3">POSITION</td>
        </tr>
        <tr class="col-h">
          <th class="buy">Date</th><th class="buy">Particular</th><th class="buy">Person</th>
          <th class="buy">Buy INR</th><th class="buy">Rate</th><th class="buy">AED Paid</th>
          <th class="sold">Date</th><th class="sold">Particular</th><th class="sold">Person</th>
          <th class="sold">Sold INR</th><th class="sold">Rate</th><th class="sold">AED Received</th>
          <th class="pos">Remaining AED</th><th class="pos">Remaining INR</th><th class="pos">Profit</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
      <tfoot>
        <tr>
          <td></td><td>Total</td><td></td>
          ${tdNum(t.buyInr)}${tdRate(t.buyRate)}${tdNum(t.buyAed)}
          <td></td><td>Total</td><td></td>
          ${tdNum(t.soldInr)}${tdRate(t.soldRate)}${tdNum(t.soldAed)}
          ${tdNum(t.remainingAed)}${tdNum(t.remainingInr)}${tdNum(t.profitAed)}
        </tr>
      </tfoot>
    </table>
    ${tiles}
  </article>
</body>
</html>`;
}

export function exportWarehouseStatementPdf(data: WarehouseStatementData): boolean {
  const html = buildWarehouseStatementHtml(data, false);
  const model = buildWarehouseFundSheet(data);
  return printHtmlDocument(html, model.documentNo || documentTitle(model));
}

export function openWarehouseStatementPreview(data: WarehouseStatementData): void {
  const html = buildWarehouseStatementHtml(data, true);
  const model = buildWarehouseFundSheet(data);
  const win = window.open('', '_blank', 'noopener,noreferrer');
  if (!win) return;
  win.document.write(html);
  win.document.close();
  win.document.title = model.documentNo || documentTitle(model);
  win.focus();
}

export async function exportWarehouseStatementXlsx(data: WarehouseStatementData): Promise<void> {
  const model = buildWarehouseFundSheet(data);
  const workbook = await buildWorkbook(data);
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([new Uint8Array(buffer)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `warehouse-statement-${safeFilenamePart(model.warehouseName)}-${safeFilenamePart(model.periodLabel) || 'period'}.xlsx`;
  anchor.click();
  URL.revokeObjectURL(url);
}
