import 'server-only';

import { query, runQueryBatch, withTransaction } from '@/lib/db';
import { HQ_IC_FUNDS_BRANCH_ID, isHqIcFundsBranchId } from '@/lib/icFunds/hqBranch';
import { syncICWarehouseFundAccount } from '@/lib/icFunds/icTransferFundSync';
import { ensureInrWarehouseAccount, syncWarehouseCurrentStockFromInrAccounts } from '@/lib/ledgers/inr/inrFundSync';
import { logger } from '@/lib/logger';

export type WarehouseInrLedgerKpiRow = {
  opening: number;
  periodDebit: number;
  periodCredit: number;
  closing: number;
  accountFound: boolean;
};

export type WarehouseInrLedgerKpisPayload = {
  ledgers: Record<string, WarehouseInrLedgerKpiRow>;
  unlinkedWarehouseIds: string[];
};

const LEDGER_LINK_CONCURRENCY = 5;

export function mapWarehouseInrLedgerKpiRows(
  rows: Array<Record<string, unknown>>,
): Record<string, WarehouseInrLedgerKpiRow> {
  const result: Record<string, WarehouseInrLedgerKpiRow> = {};
  for (const row of rows) {
    const id = String(row.warehouse_id);
    const accountFound = Boolean(row.account_id);
    const opening = accountFound
      ? (Number(row.opening_balance) || 0) + (Number(row.opening_net) || 0)
      : Number(row.opening_inr) || 0;
    const periodDebit = Number(row.period_debit) || 0;
    const periodCredit = Number(row.period_credit) || 0;
    const closing = accountFound
      ? (Number(row.opening_balance) || 0) + (Number(row.closing_net) || 0)
      : Number(row.opening_inr) || 0;
    result[id] = {
      opening: Number(opening.toFixed(2)),
      periodDebit: Number(periodDebit.toFixed(2)),
      periodCredit: Number(periodCredit.toFixed(2)),
      closing: Number(closing.toFixed(2)),
      accountFound,
    };
  }
  return result;
}

function fallbackWarehouseInrLedgerRow(openingInr: number): WarehouseInrLedgerKpiRow {
  const opening = Number(openingInr) || 0;
  return {
    opening: Number(opening.toFixed(2)),
    periodDebit: 0,
    periodCredit: 0,
    closing: Number(opening.toFixed(2)),
    accountFound: false,
  };
}

async function padWarehouseInrLedgerKpiResults(
  warehouseIds: string[],
  branchId: string,
  result: Record<string, WarehouseInrLedgerKpiRow>,
): Promise<Record<string, WarehouseInrLedgerKpiRow>> {
  const missing = warehouseIds.filter((id) => !result[id]);
  if (missing.length === 0) return result;
  const isHqLedger = isHqIcFundsBranchId(branchId);
  const scopeSql = isHqLedger ? '' : 'AND (w.branch_id = $2 OR w.branch_id IS NULL)';
  const res = await query<{ warehouse_id: string; opening_inr: string | number }>(
    `SELECT w.id::text AS warehouse_id, w.opening_inr
     FROM ic_warehouses w
     WHERE w.id = ANY($1::uuid[]) ${scopeSql}`,
    isHqLedger ? [missing] : [missing, branchId],
  );
  if (res.rows.length === 0) return result;
  const next = { ...result };
  for (const row of res.rows) {
    const id = String(row.warehouse_id);
    next[id] = fallbackWarehouseInrLedgerRow(Number(row.opening_inr) || 0);
  }
  return next;
}

async function queryWarehouseInrLedgerKpiRows(
  warehouseIds: string[],
  branchId: string,
  startDate: string | null | undefined,
  endDate: string | null | undefined,
) {
  const isHqLedger = isHqIcFundsBranchId(branchId);
  const warehouseScopeSql = 'AND ($5::boolean OR w.branch_id = $6 OR w.branch_id IS NULL)';
  return query(
    `SELECT w.id::text AS warehouse_id, w.opening_inr,
            a.id AS account_id, a.opening_balance,
            COALESCE(SUM(CASE
              WHEN $3::date IS NOT NULL AND v.voucher_date < $3::date THEN
                (CASE WHEN v.debit_account_id = a.id THEN v.amount ELSE 0 END)
                - (CASE WHEN v.credit_account_id = a.id THEN v.amount ELSE 0 END)
              ELSE 0 END), 0) AS opening_net,
            COALESCE(SUM(CASE
              WHEN ($3::date IS NULL OR v.voucher_date >= $3::date)
               AND ($4::date IS NULL OR v.voucher_date <= $4::date)
               AND v.debit_account_id = a.id THEN v.amount
              ELSE 0 END), 0) AS period_debit,
            COALESCE(SUM(CASE
              WHEN ($3::date IS NULL OR v.voucher_date >= $3::date)
               AND ($4::date IS NULL OR v.voucher_date <= $4::date)
               AND v.credit_account_id = a.id THEN v.amount
              ELSE 0 END), 0) AS period_credit,
            COALESCE(SUM(CASE
              WHEN ($4::date IS NULL OR v.voucher_date <= $4::date) THEN
                (CASE WHEN v.debit_account_id = a.id THEN v.amount ELSE 0 END)
                - (CASE WHEN v.credit_account_id = a.id THEN v.amount ELSE 0 END)
              ELSE 0 END), 0) AS closing_net
     FROM ic_warehouses w
     LEFT JOIN LATERAL (
       SELECT id, opening_balance
       FROM inr_fund_accounts
       WHERE branch_id = $2
         AND source_type = 'ic_warehouse'
         AND source_id = w.id::text
       ORDER BY (status = 'active') DESC, created_at ASC
       LIMIT 1
     ) a ON TRUE
     LEFT JOIN inr_fund_vouchers v
       ON v.branch_id = $2 AND v.status = 'active'
      AND a.id IS NOT NULL
      AND (v.debit_account_id = a.id OR v.credit_account_id = a.id)
     WHERE w.id = ANY($1::uuid[]) ${warehouseScopeSql}
     GROUP BY w.id, w.opening_inr, a.id, a.opening_balance`,
    [
      warehouseIds,
      HQ_IC_FUNDS_BRANCH_ID,
      startDate ?? null,
      endDate ?? null,
      isHqLedger,
      branchId,
    ],
  );
}

function listUnlinkedWarehouseIds(
  warehouseIds: string[],
  ledgers: Record<string, WarehouseInrLedgerKpiRow>,
): string[] {
  return warehouseIds.filter((id) => ledgers[id] && !ledgers[id].accountFound);
}

/** Idempotent: ensure HQ INR ledger accounts exist for the given warehouses. */
export async function linkWarehouseInrLedgerAccounts(warehouseIds: string[]): Promise<{
  linked: string[];
  failed: string[];
}> {
  const unique = [...new Set(warehouseIds)];
  if (unique.length === 0) return { linked: [], failed: [] };

  const tasks = unique.map((warehouseId) => async () => {
    try {
      const accountId = await syncICWarehouseFundAccount(warehouseId);
      return accountId ? warehouseId : null;
    } catch (err) {
      logger.warn({ err, warehouseId }, 'Warehouse INR ledger link failed');
      return null;
    }
  });

  const syncResults = await runQueryBatch(tasks, LEDGER_LINK_CONCURRENCY);
  const linked = syncResults.filter((id): id is string => typeof id === 'string');
  const failedAfterSync = unique.filter((id) => !linked.includes(id));

  if (failedAfterSync.length > 0) {
    const retryTasks = failedAfterSync.map((warehouseId) => async () => {
      try {
        const accountId = await withTransaction(async (client) => {
          const id = await ensureInrWarehouseAccount(client, warehouseId, HQ_IC_FUNDS_BRANCH_ID);
          if (id) await syncWarehouseCurrentStockFromInrAccounts(client, [id]);
          return id;
        });
        return accountId ? warehouseId : null;
      } catch (err) {
        logger.warn({ err, warehouseId }, 'Warehouse INR ledger ensure retry failed');
        return null;
      }
    });
    const retryLinked = await runQueryBatch(retryTasks, LEDGER_LINK_CONCURRENCY);
    linked.push(...retryLinked.filter((id): id is string => typeof id === 'string'));
  }

  const failed = unique.filter((id) => !linked.includes(id));
  return { linked, failed };
}

export async function loadWarehouseInrLedgerKpis(
  warehouseIds: string[],
  branchId: string,
  startDate: string | null | undefined,
  endDate: string | null | undefined,
): Promise<WarehouseInrLedgerKpisPayload> {
  const unique = [...new Set(warehouseIds)];
  const rows = (await queryWarehouseInrLedgerKpiRows(unique, branchId, startDate, endDate)).rows;
  let ledgers = mapWarehouseInrLedgerKpiRows(rows);
  ledgers = await padWarehouseInrLedgerKpiResults(unique, branchId, ledgers);
  return {
    ledgers,
    unlinkedWarehouseIds: listUnlinkedWarehouseIds(unique, ledgers),
  };
}
