import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildWarehouseFundSheet,
  isoToSheetDate,
  type WarehouseStatementData,
} from '@/lib/icFunds/warehouseStatementFundSheet';

const entry = (over: Partial<WarehouseStatementData['opening']>) => ({
  id: 'x',
  date: '2026-12-01',
  particular: 'Party',
  person: 'Mgr',
  inr: 0,
  rate: 0,
  aed: 0,
  profit: 0,
  ...over,
});

function data(overrides: Partial<WarehouseStatementData> = {}): WarehouseStatementData {
  return {
    warehouseName: 'Warehouse A',
    branchName: 'Himmath HQ',
    periodLabel: 'Dec 2026',
    opening: entry({ date: '2026-12-01', particular: 'Opening', inr: 1000, rate: 36, aed: 36 }),
    purchases: [entry({ date: '2026-12-02', inr: 500, rate: 36, aed: 18 })],
    sales: [entry({ date: '2026-12-03', inr: 300, rate: 37, aed: 11.1, profit: 0.3 })],
    summary: {
      icPurchaseInr: 500,
      icPurchaseCount: 1,
      icSaleInr: 300,
      icSaleCount: 1,
      icStockInr: 1200,
      icPlAed: 0.3,
      avgRate: 36,
      metalPurchaseInr: 0,
      metalPurchaseCount: 0,
      metalSaleInr: 0,
      metalSaleCount: 0,
      metalStockG: 0,
      metalPlInr: 0,
      metalFxAed: 0,
      // 36 + 18 - 11.1 + 0.3
      aed: { opening: 36, periodDebit: 18, periodCredit: 11.1, closing: 43.2 },
      inr: { opening: 1000, periodDebit: 500, periodCredit: 300, closing: 1200 },
    },
    ...overrides,
  };
}

describe('buildWarehouseFundSheet', () => {
  it('runs remaining AED/INR and matches the details closing without an adjustment row', () => {
    const model = buildWarehouseFundSheet(data());
    assert.equal(model.rows.length, 2);
    // Row 1 pairs the opening (buy side) with the first sale: 36 - 11.1 + 0.3
    assert.equal(model.rows[0].remainingAed, 25.2);
    assert.equal(model.rows[0].remainingInr, 700);
    assert.equal(model.rows[1].remainingAed, 43.2);
    assert.equal(model.rows[1].remainingInr, 1200);
    assert.equal(model.rows.some(r => r.kind === 'adjustment'), false);
    assert.equal(model.totals.remainingAed, 43.2);
    assert.equal(model.totals.profitAed, 0.3);
    assert.equal(model.summaryFormulas.buyInr, 'SUM(D5:D6)');
  });

  it('adds a reconciliation row when the register does not reach the details closing', () => {
    const base = data();
    const model = buildWarehouseFundSheet({
      ...base,
      summary: {
        ...base.summary,
        aed: { ...base.summary.aed, closing: 50 },
        inr: { ...base.summary.inr, closing: 1100 },
      },
    });
    const adj = model.rows[model.rows.length - 1];
    assert.equal(adj.kind, 'adjustment');
    assert.equal(adj.buy?.aed, 6.8);
    assert.equal(adj.sale?.inr, 100);
    assert.equal(model.totals.remainingAed, 50);
    assert.equal(model.totals.remainingInr, 1100);
  });

  it('writes dates as UTC midnight so the calendar day never shifts', () => {
    assert.equal(isoToSheetDate('2026-12-06')?.toISOString(), '2026-12-06T00:00:00.000Z');
  });

  it('exposes the details-page KPI tiles', () => {
    const model = buildWarehouseFundSheet(data());
    const labels = model.tiles.flatMap(g => g.items.map(i => i.label));
    for (const l of ['AED Opening', 'AED Closing', 'INR Opening', 'INR Closing', 'IC Stock', 'Avg rate']) {
      assert.ok(labels.includes(l), l);
    }
  });
});
