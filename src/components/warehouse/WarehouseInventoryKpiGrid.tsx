'use client';

import React from 'react';
import { icfCard } from '@/components/ic-funds/ui';
import { FmtLedgerAed, FmtLedgerInr } from '@/lib/icFunds/format';
import { signedLedgerAmountNode } from '@/lib/icFunds/formatDisplay';
import type { WarehouseInventoryTotals } from '@/lib/icTransfer/warehouseMatrixMetrics';
import type { DealBookPair } from '@/lib/icTransfer/dealBookKpis';
import { formatMetalGrams } from '@/lib/icTransfer/warehouseMatrixMetrics';
import { INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';

type Props = {
  metrics: WarehouseInventoryTotals;
  books: DealBookPair;
  rangeLabel: string;
  inrLedgerStatus?: 'loading' | 'ready' | 'error';
  inrLedgerLinked?: boolean;
  inrLedgerLinkPending?: boolean;
  inrLedgerReconcileAllowed?: boolean;
};

/** Weighted avg AED **rate** per IC unit (~36), not a dirham amount. */
function formatIcAvgAedRate(rate: number): string {
  if (!Number.isFinite(rate) || Math.abs(rate) < 0.00005) return '';
  return rate.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function WarehouseKpiCell({
  label,
  value,
  tone = 'default',
  align = 'left',
  count,
  sub,
  className = '',
}: {
  label: string;
  value: React.ReactNode;
  tone?: 'default' | 'emerald' | 'amber' | 'red' | 'blue' | 'slate';
  align?: 'left' | 'right' | 'center';
  count?: number;
  sub?: React.ReactNode;
  className?: string;
}) {
  const tones = {
    default: 'text-slate-900 dark:text-slate-100',
    emerald: 'text-emerald-600 dark:text-emerald-400',
    amber: 'text-amber-600 dark:text-amber-400',
    red: 'text-red-600 dark:text-red-400',
    blue: 'text-blue-600 dark:text-blue-400',
    slate: 'text-slate-500 dark:text-slate-400',
  };

  const alignClass = {
    left: 'text-left',
    right: 'text-right',
    center: 'text-center',
  };

  return (
    <div className={`px-3 py-2.5 ${alignClass[align]} ${className}`.trim()}>
      <div className="flex items-center justify-between gap-x-2">
        <p className="min-w-0 flex-1 truncate text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
          {label}
        </p>
        {count !== undefined && (
          <span
            className="shrink-0 rounded-md border border-slate-200/90 bg-slate-100/80 px-1.5 py-px text-xs font-semibold tabular-nums text-slate-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300"
            title={`${count.toLocaleString()} in range`}
          >
            {count.toLocaleString()}
          </span>
        )}
      </div>
      <div className={`mt-1 truncate text-sm font-bold tabular-nums leading-tight sm:text-base ${tones[tone]}`}>
        {value}
      </div>
      {sub ? (
        <div className="mt-0.5 text-[11px] font-semibold tabular-nums text-slate-500 dark:text-slate-400">{sub}</div>
      ) : null}
    </div>
  );
}

export default function WarehouseInventoryKpiGrid({
  metrics,
  books,
  rangeLabel,
  inrLedgerStatus = 'ready',
  inrLedgerLinked = true,
  inrLedgerLinkPending = false,
  inrLedgerReconcileAllowed = true,
}: Props) {
  const inrValue = (amount: number) =>
    inrLedgerStatus === 'ready' ? <FmtLedgerInr amount={amount} /> : inrLedgerStatus === 'loading' ? 'Loading…' : '—';

  return (
    <div className="mb-8 flex flex-col gap-4">
      {/* Container 1: Inventory & Transactions */}
      <section className={`${icfCard} overflow-hidden`} aria-label="Inventory & Transactions">
        <div className="grid grid-cols-1 gap-4 border-b border-slate-100 p-3 dark:border-slate-800 lg:grid-cols-2 lg:gap-6">
          <div
            className="grid grid-cols-2 divide-x divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-100 dark:divide-slate-800 dark:border-slate-800 sm:grid-cols-3"
            aria-label="IC inventory"
          >
            <WarehouseKpiCell
              label="IC Purchases"
              value={<FmtLedgerInr amount={metrics.cashPurchaseInr} />}
              tone="red"
              count={metrics.cashPurchases}
              sub={<FmtLedgerAed amount={metrics.cashPurchaseAed} />}
            />
            <WarehouseKpiCell
              label="IC Sales"
              value={<FmtLedgerInr amount={metrics.cashSaleInr} />}
              tone="emerald"
              count={metrics.cashSales}
              sub={<FmtLedgerAed amount={metrics.cashSaleAed} />}
            />
            <WarehouseKpiCell
              label="IC Stock"
              value={<FmtLedgerInr amount={metrics.currentStock * INR_PER_UNIT} />}
              className="col-span-2 sm:col-span-1"
            />
          </div>

          <div
            className="grid grid-cols-2 divide-x divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-100 dark:divide-slate-800 dark:border-slate-800 sm:grid-cols-3"
            aria-label="Metal inventory"
          >
            <WarehouseKpiCell
              label="Metal Purchases"
              value={<FmtLedgerInr amount={metrics.metalPurchaseInr} />}
              tone="red"
              count={metrics.metalPurchases}
            />
            <WarehouseKpiCell
              label="Metal Sales"
              value={<FmtLedgerInr amount={metrics.metalSaleInr} />}
              tone="emerald"
              count={metrics.metalSales}
            />
            <WarehouseKpiCell
              label="Metal Stock"
              value={
                <span className="flex flex-col gap-0.5">
                  <span>{formatMetalGrams(metrics.currentMetalG)}</span>
                  {Math.abs(metrics.metalStockInr) >= 0.005 ? (
                    <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      <FmtLedgerInr amount={metrics.metalStockInr} />
                    </span>
                  ) : null}
                </span>
              }
              tone="amber"
              className="col-span-2 sm:col-span-1"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 bg-slate-50/50 p-3 dark:bg-slate-900/20 lg:grid-cols-2 lg:gap-6">
          <div
            className="grid min-w-0 grid-cols-[2fr_1fr] divide-x divide-slate-200 overflow-hidden rounded-lg border border-slate-100 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/40"
            aria-label="IC P&L"
          >
            <div className="min-w-0 px-3 py-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">IC P&amp;L</span>
                <span className="truncate text-[11px] text-slate-400">{rangeLabel}</span>
              </div>
              <p
                className={`text-base font-bold tabular-nums sm:text-lg ${metrics.cashGrossProfitAed >= 0 ? 'text-emerald-600' : 'text-red-600'}`}
              >
                <FmtLedgerAed amount={metrics.cashGrossProfitAed} />
              </p>
            </div>
            <div className="min-w-0 px-3 py-2">
              <p
                className="truncate text-[10px] font-bold uppercase tracking-wider text-slate-400"
                title="Weighted average AED rate per IC unit (cash IC purchases + metal INR sales that add stock)."
              >
                Avg rate
              </p>
              <p className="mt-1 truncate text-base font-bold tabular-nums text-slate-700 dark:text-slate-200 sm:text-lg">
                {Math.abs(metrics.icStockAvgAedRate) >= 0.00005
                  ? formatIcAvgAedRate(metrics.icStockAvgAedRate)
                  : '—'}
              </p>
            </div>
          </div>
          <div
            className="grid min-w-0 grid-cols-2 overflow-hidden rounded-lg border border-slate-100 bg-white dark:border-slate-800 dark:bg-slate-950/40"
            aria-label="Metal P&L"
          >
            <div className="min-w-0 px-3 py-2">
              <p className="truncate text-[10px] font-bold uppercase tracking-wider text-slate-400">Metal P&amp;L (INR)</p>
              <p className={`mt-1 truncate text-base font-bold tabular-nums sm:text-lg ${metrics.metalProfitInr >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                <FmtLedgerInr amount={metrics.metalProfitInr} />
              </p>
            </div>
            <div className="min-w-0 border-l border-slate-200 px-3 py-2 text-left dark:border-slate-800">
              <p className="truncate text-[10px] font-bold uppercase tracking-wider text-slate-400">AED FX profit</p>
              <p className={`mt-1 truncate text-base font-bold tabular-nums sm:text-lg ${metrics.metalProfitAed >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                <FmtLedgerAed amount={metrics.metalProfitAed} />
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Container 2: Accounts Summary (AED & INR) */}
      <section className={`${icfCard} overflow-hidden`} aria-label="Accounts Summary">
        <div className="bg-slate-50/30 px-3 py-1.5 border-b border-slate-100 dark:bg-slate-900/10 dark:border-slate-800">
           <h4 className="text-[10px] font-bold uppercase tracking-[0.1em] text-slate-500">Accounts Summary</h4>
        </div>
        
        {/* AED Row */}
        <div className="grid grid-cols-2 divide-x divide-slate-100 border-b border-slate-100 dark:divide-slate-800 dark:border-slate-800 sm:grid-cols-4">
          <WarehouseKpiCell
            label="AED Opening"
            value={signedLedgerAmountNode('AED', books.aed.opening)}
            tone="slate"
          />
          <WarehouseKpiCell 
            label="AED Purchases (Dr)" 
            value={<FmtLedgerAed amount={books.aed.periodDebit} />} 
            tone="red"
          />
          <WarehouseKpiCell 
            label="AED Sales (Cr)" 
            value={<FmtLedgerAed amount={books.aed.periodCredit} />} 
            tone="emerald"
          />
          <WarehouseKpiCell
            label="AED Closing"
            value={signedLedgerAmountNode('AED', books.aed.closing)}
            tone={
              Math.abs(books.aed.closing) < 0.005
                ? 'slate'
                : books.aed.closing > 0
                  ? 'emerald'
                  : 'red'
            }
            sub="incl. AED P&L"
          />
        </div>

        {/* INR Row */}
        {inrLedgerStatus === 'error' ? (
          <p role="status" className="border-b border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
            Could not load INR ledger for this selection. Refresh the page or contact support if this persists.
          </p>
        ) : inrLedgerStatus === 'ready' && !inrLedgerLinked ? (
          <p role="status" className="border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
            {inrLedgerLinkPending
              ? 'Linking warehouse INR ledger account…'
              : !inrLedgerReconcileAllowed
                ? 'Ledger-linked INR totals are not available on read-only access. Ask an administrator to open this warehouse or link the INR account.'
                : 'INR ledger account is not linked yet. Save the warehouse profile to link it, or contact support if balances stay at opening only.'}
          </p>
        ) : null}
        <div className="grid grid-cols-2 divide-x divide-slate-100 dark:divide-slate-800 sm:grid-cols-4">
          <WarehouseKpiCell 
            label="INR Opening" 
            value={inrValue(books.inr.opening)}
            tone="slate"
          />
          <WarehouseKpiCell 
            label="INR In (Dr)"
            value={inrValue(books.inr.periodDebit)}
            tone="red"
          />
          <WarehouseKpiCell 
            label="INR Out (Cr)"
            value={inrValue(books.inr.periodCredit)}
            tone="emerald"
          />
          <WarehouseKpiCell 
            label="INR Closing" 
            value={inrValue(books.inr.closing)}
            tone={books.inr.closing >= 0 ? 'emerald' : 'red'}
            sub="incl. metal P&L"
          />
        </div>
      </section>
    </div>
  );
}
