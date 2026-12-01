import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWarehouseAedLedger,
  buildWarehouseInrLedger,
} from './warehouseStatementLedger';
import type { ICWarehousePLLine, ICWarehousePLWarehouseSummary } from './warehouseProfit';

const summary: ICWarehousePLWarehouseSummary = {
  warehouseId: 'w1',
  warehouseName: 'W1',
  openingAed: 1000,
  openingInr: 0,
  openingUnits: 2,
  unitsIn: 0,
  unitsOut: 1,
  closingUnits: 1,
  openingMetalG: 0,
  metalInG: 0,
  metalOutG: 0,
  closingMetalG: 0,
  purchaseUnits: 1,
  purchaseCost: 100,
  weightedAvgRate: 100,
  saleUnits: 1,
  revenue: 120,
  cogs: 100,
  grossProfit: 20,
  metalProfitAed: 0,
  metalProfitInr: 50_000,
  metalSoldG: 0,
};

const sale: ICWarehousePLLine = {
  lineKind: 'sale',
  saleId: 's1',
  eventAtMs: 1,
  saleDate: '2026-11-03',
  warehouseId: 'w1',
  warehouseName: 'W1',
  customerName: 'Buyer',
  units: 1,
  saleRate: 120,
  revenue: 120,
  avgPurchaseRate: 100,
  cogs: 100,
  grossProfit: 20,
  marginPct: 16.67,
  settlementMode: 'cash',
};

describe('warehouse statement trading capital', () => {
  it('AED closing is opening plus realized P&L, not minus full sales', () => {
    const ledger = buildWarehouseAedLedger([sale], summary);
    assert.equal(ledger.opening, 1000);
    assert.equal(ledger.closing, 1020);
    assert.equal(ledger.rows[0]?.profit, 20);
    assert.equal(ledger.rows[0]?.balance, 1020);
  });

  it('INR metal sale keeps P&L in closing', () => {
    const metalSale: ICWarehousePLLine = {
      ...sale,
      saleId: 'm1',
      settlementMode: 'metal',
      metalWeightG: 10,
      metalDisplayRevenueInr: 200_000,
      metalDisplayCostInr: 150_000,
      metalDisplayProfitInr: 50_000,
      revenue: 200_000,
      cogs: 150_000,
      grossProfit: 50_000,
      bookedCurrency: 'INR',
    };
    const ledger = buildWarehouseInrLedger([metalSale], {
      ...summary,
      openingUnits: 0,
      closingUnits: 0,
    });
    assert.equal(ledger.opening, 0);
    assert.equal(ledger.closing, 50_000);
  });
});
