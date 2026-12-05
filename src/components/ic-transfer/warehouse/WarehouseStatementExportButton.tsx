'use client';

import React, { useCallback, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { asicBtnOutline } from '@/components/asic/ui';
import {
  exportWarehouseStatementPdf,
  exportWarehouseStatementXlsx,
} from '@/lib/icFunds/warehouseStatementExport';
import type { WarehouseStatementData } from '@/lib/icFunds/warehouseStatementFundSheet';

type Props = {
  prepareData: () => Promise<WarehouseStatementData | null>;
  disabled?: boolean;
};

const menuItem =
  'block w-full whitespace-nowrap px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800';

export default function WarehouseStatementExportButton({ prepareData, disabled = false }: Props) {
  const [busy, setBusy] = useState<'pdf' | 'xlsx' | null>(null);

  const run = useCallback(
    async (kind: 'pdf' | 'xlsx') => {
      if (disabled || busy) return;
      setBusy(kind);
      try {
        const data = await prepareData();
        if (!data) return;
        if (kind === 'pdf') exportWarehouseStatementPdf(data);
        else await exportWarehouseStatementXlsx(data);
      } finally {
        setBusy(null);
      }
    },
    [busy, disabled, prepareData],
  );

  const blocked = disabled || busy !== null;

  return (
    <div className="group relative">
      <button
        type="button"
        className={`${asicBtnOutline} gap-1.5 pr-2${blocked ? ' cursor-not-allowed opacity-50' : ''}`}
        disabled={blocked}
        aria-haspopup="menu"
        aria-label="Export warehouse statement"
      >
        {busy ? (busy === 'pdf' ? 'Exporting PDF…' : 'Exporting Excel…') : 'Export'}
        <ChevronDown className="h-3.5 w-3.5 opacity-60" aria-hidden />
      </button>

      {!blocked ? (
        <div
          role="menu"
          className="pointer-events-none absolute right-0 top-full z-50 min-w-[7.5rem] pt-1 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
        >
          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900">
            <button type="button" className={menuItem} role="menuitem" onClick={() => void run('pdf')}>
              PDF
            </button>
            <button type="button" className={menuItem} role="menuitem" onClick={() => void run('xlsx')}>
              XLSX
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}