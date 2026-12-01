'use client';

import React from 'react';
import AsicKpiStrip from '@/components/asic/AsicKpiStrip';
import { buildDealFlowBookMetrics } from '@/lib/icFunds/ledgerKpiMetrics';
import type { DealBookPair } from '@/lib/icTransfer/dealBookKpis';

type Props = {
  books: DealBookPair;
  rangeLabel: string;
  flow: 'purchase' | 'sale' | 'combined';
  countHint?: string;
  inrLedgerStatus?: 'loading' | 'ready' | 'error';
  inrLedgerLinked?: boolean;
  inrLedgerLinkPending?: boolean;
  inrLedgerReconcileAllowed?: boolean;
};

export function ICTransferDealBookKpiStrips({
  books,
  rangeLabel,
  flow,
  countHint,
  inrLedgerStatus = 'ready',
  inrLedgerLinked = true,
  inrLedgerLinkPending = false,
  inrLedgerReconcileAllowed = true,
}: Props) {
  return (
    <>
      <AsicKpiStrip
        columns={4}
        metrics={buildDealFlowBookMetrics({
          book: books.aed,
          rangeLabel,
          currency: 'AED',
          flow,
          countHint,
        })}
      />
      {inrLedgerStatus === 'loading' ? (
        <p role="status" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-300">
          Loading warehouse INR ledger…
        </p>
      ) : inrLedgerStatus === 'error' ? (
        <p role="status" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
          Could not load INR ledger for this selection. Refresh the page or contact support if this persists.
        </p>
      ) : (
        <>
          {!inrLedgerLinked ? (
            <p role="status" className="mb-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              {inrLedgerLinkPending
                ? 'Linking warehouse INR ledger accounts…'
                : !inrLedgerReconcileAllowed
                  ? 'INR ledger totals need write access to link warehouse accounts. Values shown use warehouse opening balances where the ledger is not linked.'
                  : 'One or more warehouses are not linked to the INR ledger. Save each warehouse or contact support if period activity is missing.'}
            </p>
          ) : null}
          <AsicKpiStrip
            columns={4}
            metrics={buildDealFlowBookMetrics({
              book: books.inr,
              rangeLabel,
              currency: 'INR',
              flow,
              countHint,
            })}
          />
        </>
      )}
    </>
  );
}

export default ICTransferDealBookKpiStrips;
