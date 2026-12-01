'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getWarehouseInrLedgerKpisAction,
  reconcileWarehouseInrLedgersAction,
} from '@/app/actions/icFundsActions';
import type { DealBookPair } from '@/lib/icTransfer/dealBookKpis';

export type WarehouseInrLedgerKpi = DealBookPair['inr'] & { accountFound: boolean };

const LINK_RETRY_MS = 3_000;

export function useWarehouseInrLedgerKpis(options: {
  branchId: string;
  warehouseIds: string[];
  startDate?: string | null;
  endDate?: string | null;
  refreshKey?: number;
}) {
  const warehouseIdsKey = [...new Set(options.warehouseIds)].sort().join(',');
  const [data, setData] = useState<Record<string, WarehouseInrLedgerKpi>>({});
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [linkPending, setLinkPending] = useState(false);
  const [reconcileAllowed, setReconcileAllowed] = useState(true);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);

  const fetchLedgers = useCallback(async (warehouseIds: string[]) => {
    return getWarehouseInrLedgerKpisAction({
      branchId: options.branchId,
      warehouseIds,
      startDate: options.startDate ?? undefined,
      endDate: options.endDate ?? undefined,
    });
  }, [options.branchId, options.startDate, options.endDate]);

  useEffect(() => {
    const warehouseIds = warehouseIdsKey ? warehouseIdsKey.split(',') : [];

    if (warehouseIds.length === 0) {
      setData({});
      setStatus('ready');
      setLinkPending(false);
      setReconcileAllowed(true);
      return;
    }

    let cancelled = false;
    let retryTimer: number | undefined;

    const applyPayload = (
      ledgers: Record<string, WarehouseInrLedgerKpi>,
      unlinkedWarehouseIds: string[],
      canReconcile: boolean,
    ) => {
      const allInScope = warehouseIds.every((id) => ledgers[id]);
      setData(ledgers);
      setStatus(allInScope ? 'ready' : 'error');
      setReconcileAllowed(canReconcile);
      return unlinkedWarehouseIds.filter((id) => warehouseIds.includes(id));
    };

    const tryReconcile = async (unlinked: string[], seq: number) => {
      if (unlinked.length === 0) return;
      setLinkPending(true);

      try {
        let pending = [...unlinked];
        let anyLinked = false;
        while (pending.length > 0 && !cancelled && seq === requestSeqRef.current) {
          const batch = pending.slice(0, 50);
          const linkResult = await reconcileWarehouseInrLedgersAction({
            branchId: options.branchId,
            warehouseIds: batch,
          });
          if (cancelled || seq !== requestSeqRef.current) return;
          if (!linkResult.success) break;
          anyLinked = anyLinked || linkResult.data.linked.length > 0;
          if (linkResult.data.linked.length === 0) break;
          pending = pending.filter((id) => !linkResult.data.linked.includes(id));
        }

        const refresh = await fetchLedgers(warehouseIds);
        if (cancelled || seq !== requestSeqRef.current) return;
        if (!refresh.success) return;

        const stillUnlinked = applyPayload(
          refresh.data.ledgers,
          refresh.data.unlinkedWarehouseIds,
          refresh.data.reconcileAllowed,
        );
        if (stillUnlinked.length > 0 && anyLinked) {
          retryTimer = window.setTimeout(() => {
            if (!cancelled && document.visibilityState === 'visible') void refreshWhenVisible();
          }, LINK_RETRY_MS);
        }
      } finally {
        if (!cancelled && seq === requestSeqRef.current) {
          setLinkPending(false);
        }
      }
    };

    const load = async (reconcileIfNeeded: boolean) => {
      if (cancelled || inFlightRef.current) return;
      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      setStatus((prev) => (prev === 'ready' ? 'ready' : 'loading'));

      try {
        const result = await fetchLedgers(warehouseIds);
        if (cancelled || seq !== requestSeqRef.current) return;

        if (!result.success) {
          setData({});
          setStatus('error');
          setLinkPending(false);
          return;
        }

        const stillUnlinked = applyPayload(
          result.data.ledgers,
          result.data.unlinkedWarehouseIds,
          result.data.reconcileAllowed,
        );

        if (reconcileIfNeeded && stillUnlinked.length > 0 && result.data.reconcileAllowed) {
          await tryReconcile(stillUnlinked, seq);
        }
      } catch {
        if (cancelled || seq !== requestSeqRef.current) return;
        setData({});
        setStatus('error');
        setLinkPending(false);
      } finally {
        inFlightRef.current = false;
      }
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void load(false);
    };

    void load(true);
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    const interval = window.setInterval(refreshWhenVisible, 60_000);

    return () => {
      cancelled = true;
      requestSeqRef.current += 1;
      inFlightRef.current = false;
      setLinkPending(false);
      window.clearInterval(interval);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [warehouseIdsKey, options.branchId, options.startDate, options.endDate, options.refreshKey, fetchLedgers]);

  return { data, status, linkPending, reconcileAllowed } as const;
}