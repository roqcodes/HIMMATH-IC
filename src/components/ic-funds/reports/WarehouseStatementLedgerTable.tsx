'use client';

import { fmtICDate } from '@/lib/icFunds/format';
import { formatTallyAmount, formatTallyBalance, formatVocDate } from '@/lib/icFunds/tallyLedgerPdf';
import type { WarehouseStatementLedgerRow } from '@/lib/icFunds/warehouseStatementLedger';

function cell(extra = '') {
  return `border border-slate-300 px-2 py-1.5 align-top text-[13px] dark:border-[var(--theme-border)] ${extra}`;
}

export default function WarehouseStatementLedgerTable({
  currency,
  opening,
  closing,
  rows,
}: {
  currency: 'AED' | 'INR';
  opening: number;
  closing: number;
  rows: WarehouseStatementLedgerRow[];
}) {
  const totalDr = rows.reduce((s, r) => s + r.debit, 0);
  const totalCr = rows.reduce((s, r) => s + r.credit, 0);
  const totalPl = rows.reduce((s, r) => s + r.profit, 0);

  return (
    <div className="overflow-x-auto px-3 py-3" id="icf-warehouse-statement-ledger">
      <table className="w-full min-w-[1000px] border-collapse text-left">
        <colgroup>
          <col className="w-[9%]" />
          <col className="w-[9%]" />
          <col className="w-[12%]" />
          <col className="w-[11%]" />
          <col className="w-[20%]" />
          <col className="w-[8%]" />
          <col className="w-[9%]" />
          <col className="w-[9%]" />
          <col className="w-[8%]" />
          <col className="w-[8%]" />
        </colgroup>
        <thead>
          <tr className="bg-slate-50 dark:bg-[var(--theme-surface-muted)]">
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Ref
            </th>
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Date
            </th>
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Party
            </th>
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Manager
            </th>
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Narration
            </th>
            <th rowSpan={2} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              Type
            </th>
            <th colSpan={4} className={cell('text-center text-[11px] font-semibold uppercase tracking-wide')}>
              AMOUNT IN ({currency})
            </th>
          </tr>
          <tr className="bg-slate-50 dark:bg-[var(--theme-surface-muted)]">
            <th className={cell('text-center text-[11px] font-semibold')}>Debit</th>
            <th className={cell('text-center text-[11px] font-semibold')}>Credit</th>
            <th className={cell('text-center text-[11px] font-semibold')}>P&L</th>
            <th className={cell('text-center text-[11px] font-semibold')}>Balance</th>
          </tr>
          <tr>
            <td colSpan={9} className={cell('text-right font-semibold')}>
              Balance B/F
            </td>
            <td className={cell('text-right font-semibold tabular-nums')}>{formatTallyBalance(opening)}</td>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={10} className={cell('py-8 text-center text-slate-500')}>
                No movement in this period.
              </td>
            </tr>
          ) : (
            rows.map(row => (
              <tr key={row.id} className="hover:bg-slate-50/80">
                <td className={cell('font-mono text-[12px]')}>{row.ref}</td>
                <td className={cell('text-center tabular-nums')}>{formatVocDate(row.date) || fmtICDate(row.date)}</td>
                <td className={cell('font-medium text-slate-900')} title={row.party}>
                  {row.party}
                </td>
                <td className={cell('text-slate-700')} title={row.manager}>
                  {row.manager}
                </td>
                <td className={cell('text-slate-600')} title={row.narration}>
                  {row.narration}
                </td>
                <td className={cell('text-[12px]')}>{row.flowType}</td>
                <td className={cell('text-right tabular-nums')}>{formatTallyAmount(row.debit)}</td>
                <td className={cell('text-right tabular-nums')}>{formatTallyAmount(row.credit)}</td>
                <td className={cell('text-right tabular-nums')}>{formatTallyAmount(row.profit)}</td>
                <td className={cell('text-right font-semibold tabular-nums')}>{formatTallyBalance(row.balance)}</td>
              </tr>
            ))
          )}
        </tbody>
        <tfoot>
          <tr className="bg-slate-50 font-semibold dark:bg-[var(--theme-surface-muted)]">
            <td colSpan={6} className={cell('text-right')}>
              Total :
            </td>
            <td className={cell('text-right tabular-nums')}>{formatTallyAmount(totalDr) || '0.00'}</td>
            <td className={cell('text-right tabular-nums')}>{formatTallyAmount(totalCr) || '0.00'}</td>
            <td className={cell('text-right tabular-nums')}>{formatTallyAmount(totalPl) || '0.00'}</td>
            <td className={cell('text-right tabular-nums')}>{formatTallyBalance(closing)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}