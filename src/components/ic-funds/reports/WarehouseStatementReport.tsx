'use client';

import React, { useMemo } from 'react';
import { WarehouseKpiCell } from '@/components/warehouse/WarehouseInventoryKpiGrid';
import { FmtLedgerAmount, FmtLedgerInr } from '@/lib/icFunds/format';
import { icfCard } from '@/components/ic-funds/ui';
import {
  buildWarehouseAedLedger,
  buildWarehouseInrLedger,
} from '@/lib/icFunds/warehouseStatementLedger';
import type { ICWarehousePLLine, ICWarehousePLReport } from '@/lib/icFunds/warehouseProfit';
import { INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';
import { formatMetalGrams } from '@/lib/icTransfer/warehouseMatrixMetrics';
import WarehouseStatementLedgerTable from '@/components/ic-funds/reports/WarehouseStatementLedgerTable';

function metalCost(line: ICWarehousePLLine): number {
  if (line.metalDisplayCostInr != null) return line.metalDisplayCostInr;
  return line.bookedCurrency === 'INR' ? line.cogs : 0;
}

function metalRevenue(line: ICWarehousePLLine): number {
  if (line.lineKind === 'metal_purchase') return 0;
  if (line.metalDisplayRevenueInr != null) return line.metalDisplayRevenueInr;
  return line.bookedCurrency === 'INR' ? line.revenue : 0;
}

function lineIsMetal(line: ICWarehousePLLine): boolean {
  return line.settlementMode === 'metal';
}

export default function WarehouseStatementReport({
  report,
  warehouses,
  lines,
  ledgerBook,
}: {
  report: ICWarehousePLReport;
  warehouses: ICWarehousePLReport['warehouses'];
  lines: ICWarehousePLLine[];
  ledgerBook: 'aed' | 'inr';
}) {
  const summary = warehouses[0];

  const { cashLines, metalLines } = useMemo(() => {
    const cash = lines.filter(line => !lineIsMetal(line));
    const metal = lines.filter(line => lineIsMetal(line));
    return { cashLines: cash, metalLines: metal };
  }, [lines]);

  const periodIcPurchaseInr = cashLines
    .filter(line => line.lineKind !== 'sale')
    .reduce((sum, line) => sum + line.units * INR_PER_UNIT, 0);
  const periodIcSaleInr = cashLines
    .filter(line => line.lineKind === 'sale')
    .reduce((sum, line) => sum + line.units * INR_PER_UNIT, 0);
  const periodMetalPurchaseInr = metalLines
    .filter(line => line.lineKind !== 'sale')
    .reduce((sum, line) => sum + metalCost(line), 0);
  const periodMetalSaleInr = metalLines
    .filter(line => line.lineKind === 'sale')
    .reduce((sum, line) => sum + metalRevenue(line), 0);

  const icOpeningInr = (summary?.openingUnits ?? 0) * INR_PER_UNIT;
  const icInInr = (summary?.unitsIn ?? 0) * INR_PER_UNIT;
  const icOutInr = (summary?.unitsOut ?? 0) * INR_PER_UNIT;
  const icClosingInr = (summary?.closingUnits ?? 0) * INR_PER_UNIT;

  const inrLedger = useMemo(() => buildWarehouseInrLedger(lines, summary), [lines, summary]);
  const aedLedger = useMemo(() => buildWarehouseAedLedger(lines, summary), [lines, summary]);
  const active = ledgerBook === 'inr' ? inrLedger : aedLedger;

  return (
    <div className="flex flex-col gap-3 pb-4 pt-1">
      <section className={`${icfCard} overflow-hidden`} aria-label="Stock movement">
        <div className="grid grid-cols-2 divide-x divide-slate-100 border-b border-slate-100 dark:divide-slate-800 dark:border-slate-800 sm:grid-cols-4">
          <WarehouseKpiCell label="INR Opening" value={<FmtLedgerInr amount={icOpeningInr} />} tone="slate" />
          <WarehouseKpiCell label="INR In (Dr)" value={<FmtLedgerInr amount={icInInr} />} tone="red" />
          <WarehouseKpiCell label="INR Out (Cr)" value={<FmtLedgerInr amount={icOutInr} />} tone="emerald" />
          <WarehouseKpiCell label="INR Closing" value={<FmtLedgerInr amount={icClosingInr} />} tone="slate" />
        </div>
        <div className="grid grid-cols-2 divide-x divide-slate-100 border-b border-slate-100 dark:divide-slate-800 dark:border-slate-800 sm:grid-cols-4">
          <WarehouseKpiCell label="Metal opening" value={formatMetalGrams(summary?.openingMetalG ?? 0)} tone="slate" />
          <WarehouseKpiCell label="Metal in" value={formatMetalGrams(summary?.metalInG ?? 0)} tone="amber" />
          <WarehouseKpiCell label="Metal out" value={formatMetalGrams(summary?.metalOutG ?? 0)} tone="amber" />
          <WarehouseKpiCell label="Metal closing" value={formatMetalGrams(summary?.closingMetalG ?? 0)} tone="slate" />
        </div>
      </section>

      <section className={`${icfCard} overflow-hidden`} aria-label="Period activity and result">
        <div className="grid grid-cols-2 divide-x divide-y divide-slate-100 dark:divide-slate-800 sm:grid-cols-3 lg:grid-cols-6">
          <WarehouseKpiCell
            label="IC Purchases"
            value={<FmtLedgerInr amount={periodIcPurchaseInr} />}
            tone="red"
            count={cashLines.filter(l => l.lineKind !== 'sale').length || undefined}
          />
          <WarehouseKpiCell
            label="IC Sales"
            value={<FmtLedgerInr amount={periodIcSaleInr} />}
            tone="emerald"
            count={cashLines.filter(l => l.lineKind === 'sale').length || undefined}
            sub={<FmtLedgerAmount amount={report.totals.revenue} book="AED" />}
          />
          <WarehouseKpiCell label="IC Stock" value={<FmtLedgerInr amount={icClosingInr} />} />
          <WarehouseKpiCell
            label="Metal Purchases"
            value={<FmtLedgerInr amount={periodMetalPurchaseInr} />}
            tone="red"
            count={metalLines.filter(l => l.lineKind !== 'sale').length || undefined}
          />
          <WarehouseKpiCell
            label="Metal Sales"
            value={<FmtLedgerInr amount={periodMetalSaleInr} />}
            tone="emerald"
            count={metalLines.filter(l => l.lineKind === 'sale').length || undefined}
          />
          <WarehouseKpiCell label="Metal Stock" value={formatMetalGrams(summary?.closingMetalG ?? 0)} tone="amber" />
        </div>
        <div className="grid grid-cols-2 divide-x divide-slate-100 bg-slate-50/50 dark:divide-slate-800 dark:bg-slate-900/20 sm:grid-cols-3">
          <WarehouseKpiCell
            label="IC P&L"
            value={<FmtLedgerAmount amount={report.totals.grossProfit} book="AED" />}
            tone={report.totals.grossProfit >= 0 ? 'emerald' : 'red'}
          />
          <WarehouseKpiCell
            label="Metal P&L (INR)"
            value={<FmtLedgerInr amount={summary?.metalProfitInr ?? 0} />}
            tone={(summary?.metalProfitInr ?? 0) >= 0 ? 'emerald' : 'red'}
          />
          <WarehouseKpiCell
            label="AED FX profit"
            value={<FmtLedgerAmount amount={summary?.metalProfitAed ?? 0} book="AED" />}
            tone={(summary?.metalProfitAed ?? 0) >= 0 ? 'emerald' : 'red'}
          />
        </div>
      </section>

      <WarehouseStatementLedgerTable
        currency={ledgerBook === 'inr' ? 'INR' : 'AED'}
        opening={active.opening}
        closing={active.closing}
        rows={active.rows}
      />
    </div>
  );
}