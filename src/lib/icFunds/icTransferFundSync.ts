import 'server-only';

import type { QueryResult } from 'pg';
import { query, withTransaction, sortedIds } from '@/lib/db';
import { validateVoucherAccounts } from '@/lib/icFunds/voucherRules';
import { validateVoucherCurrencyPolicy, roundLedgerAmount, IC_FUNDS_BASE_CURRENCY } from '@/lib/icFunds/currencyPolicy';
import { metalInrSaleIcUnitsFromFields } from '@/lib/icTransfer/metalSplit';
import { ensureHqIcFundsBranch } from '@/lib/icFunds/ensureHqBranch';
import { HQ_IC_FUNDS_BRANCH_ID } from '@/lib/icFunds/hqBranch';
import { computeIcCashAedTotal, INR_PER_UNIT } from '@/lib/icTransfer/rateCalculations';
import {
  purchaseAedTotal,
  remainingStockPoolAfterEvents,
  resolveSaleMarginFromPool,
  resolveWarehouseOpeningBalance,
  warehouseOpeningBalanceEvent,
  type WarehouseInventoryEvent,
} from '@/lib/icFunds/warehouseProfit';
import { IC_SALE_VOID_ORDER_STATUSES } from '@/lib/icFunds/icTransferReportFilters';
import { logger } from '@/lib/logger';
import { loadBranchTimeZoneInTx } from '@/lib/branchTimeZoneDb';
import { ledgerVoucherDateFromInstant } from '@/lib/toIsoDateString';
import { formatDealVoucherNotes } from '@/lib/icFunds/voucherNarration';
import {
  voidInrVoucherByReference,
  ensureInrWarehouseAccount,
  ensureInrSystemAccount,
  postInrJournalInTx,
  ensureInrLinkedAccount,
  applyInrAccountOpening,
  syncWarehouseCurrentStockFromInrAccounts,
} from '@/lib/ledgers/inr/inrFundSync';

export type DbClient = {
  query: (text: string, params?: unknown[]) => Promise<QueryResult>;
};

const db: DbClient = { query };

export type ICFundAccountSourceType =
  | 'ic_supplier'
  | 'ic_warehouse'
  | 'ic_customer'
  | 'ic_counterparty'
  | 'ic_branch';

const SALE_GHOST_STATUSES = new Set([
  'accepted',
  'wh_processing',
  'delivery_pending_admin',
]);
const SALE_VOID_STATUSES = new Set<string>(IC_SALE_VOID_ORDER_STATUSES);
const STARTER_TILLS = ['Collection', 'Fund', 'Cashier'] as const;
const SYNC_ACTOR = 'IC Transfer sync';
const INR_PER_IC_UNIT = INR_PER_UNIT;
const aedSystemAccountCache = new Map<string, string>();

let allocationMod: typeof import('@/lib/capital/allocation') | null = null;
async function capitalAllocation() {
  if (!allocationMod) allocationMod = await import('@/lib/capital/allocation');
  return allocationMod;
}

async function postWarehouseInrMovement(
  client: DbClient,
  warehouseIdRaw: unknown,
  unitsRaw: unknown,
  direction: 'in' | 'out',
  voucherDate: string,
  referenceType: string,
  referenceId: string,
  notes: string,
  skipVoid = false,
): Promise<void> {
  const warehouseId = String(warehouseIdRaw || '').trim();
  const amount = roundLedgerAmount((Number(unitsRaw) || 0) * INR_PER_IC_UNIT);
  if (!skipVoid) {
    await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, referenceType, referenceId);
  }
  if (!warehouseId || amount <= 0) return;
  const warehouseAccount = await ensureInrWarehouseAccount(client, warehouseId, HQ_IC_FUNDS_BRANCH_ID);
  const clearingAccount = await ensureInrSystemAccount(
    client, HQ_IC_FUNDS_BRANCH_ID, 'Warehouse INR movement clearing', 'personal', 'warehouse_inr_movement_clearing',
  );
  if (!warehouseAccount) throw new Error(`Could not resolve INR account for warehouse ${warehouseId}`);
  await postInrJournalInTx(client, {
    branchId: HQ_IC_FUNDS_BRANCH_ID, voucherDate,
    debitAccountId: direction === 'in' ? warehouseAccount : clearingAccount,
    creditAccountId: direction === 'in' ? clearingAccount : warehouseAccount,
    amount, notes, referenceType, referenceId,
  });
}

async function lockFundAccounts(
  client: DbClient,
  accountIds: string[],
  branchId: string,
) {
  const ids = sortedIds(accountIds);
  if (ids.length === 0) return [];
  const accounts = await client.query(
    `SELECT id, account_type, status FROM ic_fund_accounts
     WHERE id = ANY($1::varchar[]) AND branch_id = $2
     ORDER BY id
     FOR UPDATE`,
    [ids, branchId],
  );
  return accounts.rows;
}

function accountDisplayName(sourceType: ICFundAccountSourceType, name: string): string {
  if (sourceType === 'ic_warehouse') return `Warehouse: ${name}`;
  return name.trim();
}

async function ensureStarterTills(client: DbClient, branchId: string): Promise<void> {
  const ids = STARTER_TILLS.map(() => `ICFA-${crypto.randomUUID().slice(0, 10).toUpperCase()}`);
  await client.query(
    `INSERT INTO ic_fund_accounts (id, branch_id, name, account_type, opening_balance, notes)
     SELECT v.id, $1, v.name, 'bank', 0, 'Auto-seeded for IC Transfer'
     FROM unnest($2::text[], $3::text[]) AS v(id, name)
     WHERE NOT EXISTS (
       SELECT 1 FROM ic_fund_accounts a
       WHERE a.branch_id = $1 AND LOWER(TRIM(a.name)) = LOWER(TRIM(v.name))
     )`,
    [branchId, ids, [...STARTER_TILLS]],
  );
}

/** Unique violations abort the whole Postgres transaction unless rolled to a savepoint. */
async function insertIgnoringUnique(
  client: DbClient,
  savepoint: string,
  sql: string,
  params: unknown[],
): Promise<boolean> {
  let usedSavepoint = false;
  try {
    await client.query(`SAVEPOINT ${savepoint}`);
    usedSavepoint = true;
  } catch {
    usedSavepoint = false;
  }
  try {
    await client.query(sql, params);
    if (usedSavepoint) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return true;
  } catch (err) {
    if (usedSavepoint) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    }
    if ((err as { code?: string }).code === '23505') return false;
    throw err;
  }
}

export async function applyAedAccountOpening(
  client: DbClient,
  accountId: string,
  openingBalance: number,
): Promise<void> {
  const next = roundLedgerAmount(Number(openingBalance) || 0);
  const current = await client.query(
    `SELECT opening_balance FROM ic_fund_accounts WHERE id = $1 LIMIT 1`,
    [accountId],
  );
  if (current.rows.length === 0) return;
  const prev = Number(current.rows[0].opening_balance) || 0;
  if (prev !== next) {
    const used = await client.query(
      `SELECT 1 FROM ic_fund_vouchers
       WHERE debit_account_id = $1 OR credit_account_id = $1
       LIMIT 1`,
      [accountId],
    );
    if (used.rows.length > 0) {
      throw new Error('Opening balance is locked after entries exist. Post a journal adjustment instead.');
    }
    await client.query(`UPDATE ic_fund_accounts SET opening_balance = $2 WHERE id = $1`, [accountId, next]);
  }

  // Opening balances are included in ledger balances without vouchers, so balance
  // their net debit/credit position through a dedicated opening-equity account.
  const branchRes = await client.query(
    `SELECT branch_id FROM ic_fund_accounts WHERE id = $1 LIMIT 1`,
    [accountId],
  );
  const branchId = branchRes.rows[0]?.branch_id ? String(branchRes.rows[0].branch_id) : null;
  if (!branchId) return;

  const equityId = `ICFA-OBE-${branchId}`;
  const netRes = await client.query(
    `SELECT COALESCE(SUM(opening_balance), 0)::text AS net_opening
     FROM ic_fund_accounts
     WHERE branch_id = $1 AND id <> $2`,
    [branchId, equityId],
  );
  const equityOpening = roundLedgerAmount(-(Number(netRes.rows[0]?.net_opening) || 0));
  await client.query(
    `INSERT INTO ic_fund_accounts (
       id, branch_id, name, account_type, opening_balance, notes, source_type, source_id
     ) VALUES ($1, $2, 'Opening Balance Equity', 'profit', $3,
       'System offset for account opening balances', 'system', 'opening_balance_equity')
     ON CONFLICT (id) DO UPDATE SET opening_balance = EXCLUDED.opening_balance`,
    [equityId, branchId, equityOpening],
  );
}

export async function ensureLinkedAccount(
  client: DbClient,
  params: {
    branchId: string;
    sourceType: ICFundAccountSourceType;
    sourceId: string;
    name: string;
    phone?: string | null;
  },
): Promise<string | null> {
  if (!params.name.trim()) return null;
  const sourceId = params.sourceId.slice(0, 50);
  const displayName = accountDisplayName(params.sourceType, params.name);

  const existing = await client.query(
    `SELECT id, source_type, source_id, phone, account_type FROM ic_fund_accounts
     WHERE branch_id = $1 AND (
       (source_type = $2 AND source_id = $3)
       OR (account_type = 'personal' AND LOWER(TRIM(name)) = LOWER(TRIM($4)))
     )
     ORDER BY CASE WHEN source_type = $2 AND source_id = $3 THEN 0 ELSE 1 END
     LIMIT 1`,
    [params.branchId, params.sourceType, sourceId, displayName],
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const accountId = String(row.id);
    const linkedType = params.sourceType === 'ic_branch' ? 'bank' : null;
    const phone = params.phone || null;
    const alreadyLinked =
      String(row.source_type || '') === params.sourceType &&
      String(row.source_id || '') === sourceId &&
      (!phone || String(row.phone || '') === phone) &&
      (!linkedType || String(row.account_type) === linkedType);
    if (!alreadyLinked) {
      await client.query(
        `UPDATE ic_fund_accounts
         SET source_type = COALESCE(source_type, $1),
             source_id = COALESCE(source_id, $2),
             phone = COALESCE($3, phone),
             account_type = CASE WHEN $5::text IS NOT NULL THEN $5 ELSE account_type END
         WHERE id = $4`,
        [params.sourceType, sourceId, phone, accountId, linkedType],
      );
    }
    return accountId;
  }

  const linkedAccountType = params.sourceType === 'ic_branch' ? 'bank' : 'personal';
  const id = `ICFA-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;
  const insertSql = `INSERT INTO ic_fund_accounts (
         id, branch_id, name, account_type, opening_balance, notes,
         source_type, source_id, phone
       ) VALUES ($1, $2, $3, $7, 0, $4, $5, $6, $8)`;
  const insertParams = [
    id,
    params.branchId,
    displayName,
    `Auto-synced from IC Transfer (${params.sourceType.replace('ic_', '')})`,
    params.sourceType,
    sourceId,
    linkedAccountType,
    params.phone || null,
  ];

  const inserted = await insertIgnoringUnique(client, 'sp_link_acct', insertSql, insertParams);
  if (inserted) return id;

  const byName = await client.query(
    `SELECT id FROM ic_fund_accounts
     WHERE branch_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))
     LIMIT 1`,
    [params.branchId, displayName],
  );
  if (byName.rows.length > 0) return String(byName.rows[0].id);

  const altName = `${displayName} [${sourceId.slice(0, 8)}]`;
  const altInserted = await insertIgnoringUnique(client, 'sp_link_acct_alt', insertSql, [
    id,
    params.branchId,
    altName,
    insertParams[3],
    insertParams[4],
    insertParams[5],
    insertParams[6],
    insertParams[7],
  ]);
  if (altInserted) return id;

  const fallback = await client.query(
    `SELECT id FROM ic_fund_accounts
     WHERE branch_id = $1 AND source_type = $2 AND source_id = $3
     LIMIT 1`,
    [params.branchId, params.sourceType, sourceId],
  );
  return fallback.rows.length > 0 ? String(fallback.rows[0].id) : null;
}

export async function ensureSystemAccount(
  client: DbClient,
  branchId: string,
  name: string,
  accountType: 'income' | 'd_expense' | 'profit' | 'personal',
  sourceId: string,
): Promise<string> {
  const cacheKey = `${branchId}:${sourceId}`;
  const cached = aedSystemAccountCache.get(cacheKey);
  if (cached) return cached;

  const existing = await client.query(
    `SELECT id, name, account_type, source_type, source_id FROM ic_fund_accounts
     WHERE branch_id = $1 AND source_type = 'ic_system' AND source_id = $2
     LIMIT 1`,
    [branchId, sourceId],
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const id = String(row.id);
    const needsUpdate =
      String(row.name) !== name ||
      String(row.account_type) !== accountType ||
      String(row.source_type) !== 'ic_system' ||
      String(row.source_id) !== sourceId;
    if (needsUpdate) {
      await client.query(
        `UPDATE ic_fund_accounts
         SET name = $1, account_type = $2, source_type = 'ic_system', source_id = $3
         WHERE id = $4`,
        [name, accountType, sourceId, id],
      );
    }
    aedSystemAccountCache.set(cacheKey, id);
    return id;
  }

  const byName = await client.query(
    `SELECT id, account_type, source_type, source_id FROM ic_fund_accounts
     WHERE branch_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))
     LIMIT 1`,
    [branchId, name],
  );
  if (byName.rows.length > 0) {
    const row = byName.rows[0];
    const foundId = String(row.id);
    await client.query(
      `UPDATE ic_fund_accounts
       SET source_type = 'ic_system',
           source_id = $1,
           account_type = $2,
           name = $3
       WHERE id = $4`,
      [sourceId, accountType, name, foundId],
    );
    aedSystemAccountCache.set(cacheKey, foundId);
    return foundId;
  }

  const id = `ICFA-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;
  const inserted = await insertIgnoringUnique(
    client,
    'sp_sys_acct',
    `INSERT INTO ic_fund_accounts (
       id, branch_id, name, account_type, opening_balance, notes, source_type, source_id
     ) VALUES ($1, $2, $3, $4, 0, 'Auto-seeded for IC Transfer', 'ic_system', $5)`,
    [id, branchId, name, accountType, sourceId],
  );
  if (inserted) {
    aedSystemAccountCache.set(cacheKey, id);
    return id;
  }

  const retry = await client.query(
    `SELECT id FROM ic_fund_accounts
     WHERE branch_id = $1 AND (
       (source_type = 'ic_system' AND source_id = $2)
       OR LOWER(TRIM(name)) = LOWER(TRIM($3))
     )
     LIMIT 1`,
    [branchId, sourceId, name],
  );
  if (retry.rows.length === 0) {
    throw new Error(`Could not ensure IC Funds system account ${name}`);
  }
  const found = String(retry.rows[0].id);
  aedSystemAccountCache.set(cacheKey, found);
  return found;
}

async function resolveBankTillAccount(
  client: DbClient,
  branchId: string,
  bankHint?: string | null,
): Promise<string | null> {
  await ensureStarterTills(client, branchId);
  const hint = bankHint?.trim();
  if (hint) {
    const match = await client.query(
      `SELECT id FROM ic_fund_accounts
       WHERE branch_id = $1 AND account_type = 'bank' AND status = 'active'
         AND LOWER(TRIM(name)) = LOWER(TRIM($2))
       LIMIT 1`,
      [branchId, hint],
    );
    if (match.rows.length > 0) return String(match.rows[0].id);
  }
  for (const fallback of STARTER_TILLS) {
    const res = await client.query(
      `SELECT id FROM ic_fund_accounts
       WHERE branch_id = $1 AND account_type = 'bank' AND status = 'active'
         AND LOWER(TRIM(name)) = LOWER(TRIM($2))
       LIMIT 1`,
      [branchId, fallback],
    );
    if (res.rows.length > 0) return String(res.rows[0].id);
  }
  const any = await client.query(
    `SELECT id FROM ic_fund_accounts
     WHERE branch_id = $1 AND account_type = 'bank' AND status = 'active'
     ORDER BY LOWER(name) LIMIT 1`,
    [branchId],
  );
  return any.rows.length > 0 ? String(any.rows[0].id) : null;
}

/** INR metal → IC units is warehouse stock only. No AED cash moved, so no AED journal. */
async function voidMetalCashIcStockVoucher(
  client: DbClient,
  saleId: string,
  branchId: string,
): Promise<void> {
  await voidVoucherByReference(client, branchId, 'metal_sale_ic_stock', saleId);
}

/**
 * Metal·INR completed sales add IC units to the WAC pool (same as dealProfit / warehouse KPI).
 * Agent-AED metal is excluded.
 */
function metalInrSaleIcUnitsFromRow(row: {
  settlement_mode?: unknown;
  metal_payment_method?: unknown;
  units?: unknown;
  inr_total?: unknown;
  lab_total_inr?: unknown;
  split_inr_paid?: unknown;
}): number {
  return metalInrSaleIcUnitsFromFields({
    settlementMode: String(row.settlement_mode || ''),
    metalPaymentMethod: row.metal_payment_method != null ? String(row.metal_payment_method) : null,
    units: row.units != null ? Number(row.units) : null,
    inrTotal: row.inr_total != null ? Number(row.inr_total) : null,
    labTotalInr: row.lab_total_inr != null ? Number(row.lab_total_inr) : null,
    splitInrPaid: row.split_inr_paid != null ? Number(row.split_inr_paid) : null,
  });
}

function metalInrIcPoolCostAedFromRow(
  row: { unit_rate?: unknown; aed_amount?: unknown },
  units: number,
): number {
  const u = Number(units);
  const rate = Number(row.unit_rate) || 0;
  if (u > 0 && rate > 0) return computeIcCashAedTotal(u, rate);
  const aed = Number(row.aed_amount) || 0;
  if (aed > 0) return roundLedgerAmount(aed);
  return 0;
}

async function voidSaleMarginVouchers(
  client: DbClient,
  branchId: string,
  saleId: string,
): Promise<void> {
  await voidVouchersByReferenceTypes(client, branchId, saleId, ['ic_sale_cogs', 'ic_sale_profit']);
}

async function loadWarehouseInventoryEvents(
  client: DbClient,
  warehouseId: string,
  excludeSaleId: string,
  asOf: unknown,
): Promise<WarehouseInventoryEvent[]> {
  const res = await client.query(
    `SELECT kind, sort_key, at, units, unit_rate, aed_total, aed_amount, service_charge,
            collected_units, settlement_mode, metal_payment_method, inr_total, lab_total_inr,
            split_inr_paid, opening_stock, opening_aed, opening_inr
     FROM (
       SELECT 'opening'::text AS kind, NULL::text AS sort_key, NULL::timestamptz AS at,
              NULL::numeric AS units, NULL::numeric AS unit_rate, NULL::numeric AS aed_total,
              NULL::numeric AS aed_amount, NULL::numeric AS service_charge, NULL::numeric AS collected_units,
              NULL::text AS settlement_mode, NULL::text AS metal_payment_method,
              NULL::numeric AS inr_total, NULL::numeric AS lab_total_inr, NULL::numeric AS split_inr_paid,
              opening_stock, opening_aed, opening_inr
       FROM ic_warehouses WHERE id = $1
       UNION ALL
       SELECT 'purchase', id::text, created_at, units, unit_rate, aed_total,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL
       FROM ic_purchases
       WHERE warehouse_id = $1 AND created_at <= $3::timestamptz
         AND COALESCE(settlement_mode, 'cash') <> 'metal'
       UNION ALL
       SELECT 'sale', id::text, created_at, units, unit_rate, NULL,
              aed_amount, service_charge, collected_units, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL
       FROM ic_sales
       WHERE warehouse_id = $1
         AND order_status = 'completed'
         AND COALESCE(settlement_mode, 'cash') <> 'metal'
         AND id <> $2::uuid
         AND created_at <= $3::timestamptz
       UNION ALL
       SELECT 'metal_inr', id::text, created_at, units, unit_rate, NULL,
              aed_amount, NULL, NULL, settlement_mode, metal_payment_method, inr_total, lab_total_inr, split_inr_paid,
              NULL, NULL, NULL
       FROM ic_sales
       WHERE warehouse_id = $1
         AND order_status = 'completed'
         AND COALESCE(settlement_mode, 'cash') = 'metal'
         AND COALESCE(metal_payment_method, '') <> 'AED'
         AND id <> $2::uuid
         AND created_at <= $3::timestamptz
     ) e`,
    [warehouseId, excludeSaleId, asOf],
  );

  const events: WarehouseInventoryEvent[] = [];
  for (const row of res.rows) {
    const kind = String(row.kind);
    if (kind === 'opening') {
      const openingEvent = warehouseOpeningBalanceEvent(
        resolveWarehouseOpeningBalance({
          openingStock: Number(row.opening_stock) || 0,
          openingAed: Number(row.opening_aed) || 0,
          openingInr: Number(row.opening_inr) || 0,
        }) ?? undefined,
      );
      if (openingEvent) events.push(openingEvent);
      continue;
    }
    if (kind === 'purchase') {
      const units = Number(row.units) || 0;
      events.push({
        kind: 'purchase',
        at: new Date(String(row.at)).getTime(),
        sortKey: String(row.sort_key),
        units,
        cost: purchaseAedTotal(units, Number(row.unit_rate) || 0, row.aed_total),
      });
      continue;
    }
    if (kind === 'metal_inr') {
      const units = metalInrSaleIcUnitsFromRow(row);
      if (units <= 0) continue;
      events.push({
        kind: 'purchase',
        at: new Date(String(row.at)).getTime(),
        sortKey: `metal-inr-${String(row.sort_key)}`,
        units,
        cost: metalInrIcPoolCostAedFromRow(row, units),
      });
      continue;
    }
    events.push({
      kind: 'sale',
      at: new Date(String(row.at)).getTime(),
      sortKey: String(row.sort_key),
      saleId: String(row.sort_key),
      units: Number(row.units) || 0,
      collectedUnits: row.collected_units != null ? Number(row.collected_units) : null,
      unitRate: Number(row.unit_rate) || 0,
      aedAmount: Number(row.aed_amount) || 0,
      serviceCharge: Number(row.service_charge) || 0,
    });
  }

  return events;
}

async function loadGlobalInventoryEvents(
  client: DbClient,
  excludeSaleId: string,
  asOf: unknown,
): Promise<WarehouseInventoryEvent[]> {
  const res = await client.query(
    `SELECT kind, sort_key, at, units, unit_rate, aed_total, aed_amount, service_charge,
            collected_units, settlement_mode, metal_payment_method, inr_total, lab_total_inr, split_inr_paid
     FROM (
       SELECT 'purchase'::text AS kind, id::text AS sort_key, created_at AS at,
              units, unit_rate, aed_total, NULL::numeric AS aed_amount, NULL::numeric AS service_charge,
              NULL::numeric AS collected_units, NULL::text AS settlement_mode, NULL::text AS metal_payment_method,
              NULL::numeric AS inr_total, NULL::numeric AS lab_total_inr, NULL::numeric AS split_inr_paid
       FROM ic_purchases
       WHERE created_at <= $1::timestamptz
         AND COALESCE(settlement_mode, 'cash') <> 'metal'
       UNION ALL
       SELECT 'sale', id::text, created_at, units, unit_rate, NULL,
              aed_amount, service_charge, collected_units, NULL, NULL, NULL, NULL, NULL
       FROM ic_sales
       WHERE order_status = 'completed'
         AND COALESCE(settlement_mode, 'cash') <> 'metal'
         AND id <> $2::uuid
         AND created_at <= $1::timestamptz
       UNION ALL
       SELECT 'metal_inr', id::text, created_at, units, unit_rate, NULL,
              aed_amount, NULL, NULL, settlement_mode, metal_payment_method, inr_total, lab_total_inr, split_inr_paid
       FROM ic_sales
       WHERE order_status = 'completed'
         AND COALESCE(settlement_mode, 'cash') = 'metal'
         AND COALESCE(metal_payment_method, '') <> 'AED'
         AND id <> $2::uuid
         AND created_at <= $1::timestamptz
     ) e`,
    [asOf, excludeSaleId],
  );

  const events: WarehouseInventoryEvent[] = [];
  for (const row of res.rows) {
    const kind = String(row.kind);
    if (kind === 'purchase') {
      const units = Number(row.units) || 0;
      events.push({
        kind: 'purchase',
        at: new Date(String(row.at)).getTime(),
        sortKey: String(row.sort_key),
        units,
        cost: purchaseAedTotal(units, Number(row.unit_rate) || 0, row.aed_total),
      });
      continue;
    }
    if (kind === 'metal_inr') {
      const units = metalInrSaleIcUnitsFromRow(row);
      if (units <= 0) continue;
      events.push({
        kind: 'purchase',
        at: new Date(String(row.at)).getTime(),
        sortKey: `metal-inr-${String(row.sort_key)}`,
        units,
        cost: metalInrIcPoolCostAedFromRow(row, units),
      });
      continue;
    }
    events.push({
      kind: 'sale',
      at: new Date(String(row.at)).getTime(),
      sortKey: String(row.sort_key),
      saleId: String(row.sort_key),
      units: Number(row.units) || 0,
      collectedUnits: row.collected_units != null ? Number(row.collected_units) : null,
      unitRate: Number(row.unit_rate) || 0,
      aedAmount: Number(row.aed_amount) || 0,
      serviceCharge: Number(row.service_charge) || 0,
    });
  }

  return events;
}

function remainingStockPoolBeforeSale(events: WarehouseInventoryEvent[]) {
  return remainingStockPoolAfterEvents(events);
}

async function postSaleMarginVouchers(
  client: DbClient,
  sale: Record<string, unknown>,
  branchId: string,
  branchTz: string,
  skipExistingVoid = false,
): Promise<void> {
  if (String(sale.settlement_mode || '') === 'metal') {
    return;
  }
  const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
  const asOf = sale.created_at;
  const priorEvents = warehouseId
    ? await loadWarehouseInventoryEvents(client, warehouseId, String(sale.id), asOf)
    : await loadGlobalInventoryEvents(client, String(sale.id), asOf);
  const poolBeforeSale = remainingStockPoolBeforeSale(priorEvents);
  const margin = resolveSaleMarginFromPool(
    {
      units: Number(sale.units) || 0,
      collectedUnits: sale.collected_units != null ? Number(sale.collected_units) : null,
      orderStatus: 'completed',
      unitRate: Number(sale.unit_rate) || 0,
      aedAmount: Number(sale.aed_amount) || 0,
      serviceCharge: Number(sale.service_charge) || 0,
    },
    poolBeforeSale,
  );

  const cogsAccountId = await ensureSystemAccount(
    client,
    branchId,
    'Cost of IC Sold',
    'd_expense',
    'ic_purchase_cost',
  );
  const inventoryAccountId = await ensureSystemAccount(
    client,
    branchId,
    'IC Stock',
    'personal',
    'ic_inventory',
  );
  const incomeAccountId = await ensureSystemAccount(
    client,
    branchId,
    'IC Sales',
    'income',
    'ic_transfer_sales',
  );
  const profitAccountId = await ensureSystemAccount(
    client,
    branchId,
    'IC Profit',
    'profit',
    'ic_sales_profit',
  );

  const voucherDate = ledgerVoucherDateFromInstant(sale.created_at, branchTz);
  const saleRef = String(sale.id);
  const avgLabel = margin.avgPurchaseRate.toFixed(4);

  if (!skipExistingVoid) {
    await voidVouchersByReferenceTypes(client, branchId, saleRef, ['ic_sale_cogs', 'ic_sale_profit']);
  }

  if (margin.cogs > 0) {
    await postVoucherInTx(client, {
      branchId,
      voucherType: 'journal',
      voucherDate,
      debitAccountId: cogsAccountId,
      creditAccountId: inventoryAccountId,
      amount: margin.cogs,
      notes: `Cost of IC sold ${saleRef.slice(0, 8)} · ${margin.deliveredUnits} u @ ${avgLabel}`,
      referenceType: 'ic_sale_cogs',
      referenceId: saleRef,
      voucherStatus: 'active',
    });
  }

  const profitNotesSuffix = `${margin.deliveredUnits} u @ ${margin.saleRate.toFixed(4)} (avg cost ${avgLabel})`;

  if (margin.grossProfit > 0) {
    const profitVoucherId = await postVoucherInTx(client, {
      branchId,
      voucherType: 'journal',
      voucherDate,
      debitAccountId: incomeAccountId,
      creditAccountId: profitAccountId,
      amount: margin.grossProfit,
      notes: `IC Sale profit ${saleRef.slice(0, 8)} · ${profitNotesSuffix}`,
      referenceType: 'ic_sale_profit',
      referenceId: saleRef,
      voucherStatus: 'active',
    });
    if (profitVoucherId) {
      const { tryAllocateCapitalFromAedVoucher } = await import('@/lib/capital/voucherHook');
      await tryAllocateCapitalFromAedVoucher(client, branchId, profitVoucherId);
    }
  } else if (margin.grossProfit < 0) {
    const profitVoucherId = await postVoucherInTx(client, {
      branchId,
      voucherType: 'journal',
      voucherDate,
      debitAccountId: profitAccountId,
      creditAccountId: cogsAccountId,
      amount: Math.abs(margin.grossProfit),
      notes: `IC Sale loss ${saleRef.slice(0, 8)} · ${profitNotesSuffix}`,
      referenceType: 'ic_sale_profit',
      referenceId: saleRef,
      voucherStatus: 'active',
    });
    if (profitVoucherId) {
      const { tryAllocateCapitalFromAedVoucher } = await import('@/lib/capital/voucherHook');
      await tryAllocateCapitalFromAedVoucher(client, branchId, profitVoucherId);
    }
  }
}

/** Void and repost cash IC COGS/profit in date order so leftover metal-in-WAC journals are corrected. */
async function repairCompletedCashSaleMarginsForWarehouse(
  client: DbClient,
  warehouseId: string,
  branchId: string,
  branchTz: string,
): Promise<void> {
  const res = await client.query(
    `SELECT *
     FROM ic_sales
     WHERE warehouse_id = $1
       AND order_status = 'completed'
       AND COALESCE(settlement_mode, 'cash') <> 'metal'
     ORDER BY created_at ASC, id ASC`,
    [warehouseId],
  );
  for (const row of res.rows) {
    await postCashIcSalePartyVoucher(client, row, branchId, branchTz);
    await postSaleMarginVouchers(client, row, branchId, branchTz);
  }
}

/** Rebuild linked metal sale journals when the lot's cost or payment legs change. */
async function repairCompletedMetalSalesForPurchase(
  client: DbClient,
  purchaseId: string,
  branchId: string,
  branchTz: string,
): Promise<void> {
  const res = await client.query(
    `SELECT *
     FROM ic_sales
     WHERE metal_purchase_id = $1
       AND settlement_mode = 'metal'
       AND order_status = 'completed'
     ORDER BY created_at ASC, id ASC`,
    [purchaseId],
  );
  if (res.rows.length === 0) return;

  const { syncMetalSaleLedgers } = await import('@/lib/metal/posting');
  for (const sale of res.rows) {
    const saleId = String(sale.id);
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ic_sale_sync:${saleId}`]);
    await syncMetalSaleLedgers(client, sale, branchId, branchTz);
    await voidMetalCashIcStockVoucher(client, saleId, branchId);
  }
}

function isMetalSettlement(mode: unknown): boolean {
  return String(mode || '') === 'metal';
}

async function postCashIcSalePartyVoucher(
  client: DbClient,
  sale: Record<string, unknown>,
  branchId: string,
  branchTz: string,
): Promise<void> {
  const saleId = String(sale.id);
  const orderStatus = String(sale.order_status || '');
  const amount = (Number(sale.aed_amount) || 0) + (Number(sale.service_charge) || 0);
  if (amount <= 0) {
    await voidVoucherByReference(client, branchId, 'ic_sale', saleId);
    return;
  }
  if (!SALE_GHOST_STATUSES.has(orderStatus) && orderStatus !== 'completed') {
    await voidVoucherByReference(client, branchId, 'ic_sale', saleId);
    return;
  }

  const customerName = String(sale.order_customer_name || sale.customer_name || 'IC Customer').trim();
  const counterpartyId = sale.counterparty_id ? String(sale.counterparty_id) : null;
  const customerAccountId = counterpartyId
    ? await ensureLinkedAccount(client, {
        branchId,
        sourceType: 'ic_counterparty',
        sourceId: counterpartyId,
        name: customerName,
      })
    : await ensureLinkedAccount(client, {
        branchId,
        sourceType: 'ic_counterparty',
        sourceId: `name:${customerName.toLowerCase()}`,
        name: customerName,
      });
  const incomeAccountId = await ensureSystemAccount(
    client,
    branchId,
    'IC Sales',
    'income',
    'ic_transfer_sales',
  );
  if (!customerAccountId || !incomeAccountId) {
    throw new Error('Could not resolve IC Funds accounts for sale');
  }

  const voucherStatus = orderStatus === 'completed' ? 'active' : 'pending';
  await postVoucherInTx(client, {
    branchId,
    voucherType: 'journal',
    voucherDate: ledgerVoucherDateFromInstant(sale.created_at, branchTz),
    debitAccountId: customerAccountId,
    creditAccountId: incomeAccountId,
    amount,
    notes: formatDealVoucherNotes(
      saleId,
      sale.notes != null ? String(sale.notes) : null,
      voucherStatus === 'active' ? 'Sale' : 'Sale pending',
    ),
    referenceType: 'ic_sale',
    voucherStatus,
    referenceId: saleId,
  });
}

async function ensureInventoryAccount(
  client: DbClient,
  branchId: string,
  metal: boolean,
): Promise<string> {
  if (metal) {
    return ensureSystemAccount(client, branchId, 'Metal Stock', 'personal', 'metal_inventory');
  }
  return ensureSystemAccount(client, branchId, 'IC Stock', 'personal', 'ic_inventory');
}

export async function voidVouchersByReferenceTypes(
  client: DbClient,
  branchId: string,
  referenceId: string,
  referenceTypes: readonly string[],
): Promise<void> {
  if (referenceTypes.length === 0) return;
  const { voidCapitalAllocationsForVouchers } = await capitalAllocation();
  const updated = await client.query(
    `UPDATE ic_fund_vouchers
     SET status = 'void',
         voided_at = CURRENT_TIMESTAMP,
         voided_by_name = $4
     WHERE branch_id = $1 AND reference_id = $2 AND reference_type = ANY($3::text[])
       AND status IN ('active', 'pending')
     RETURNING id`,
    [branchId, referenceId, referenceTypes, SYNC_ACTOR],
  );
  if (updated.rows.length === 0) return;
  await voidCapitalAllocationsForVouchers(
    client,
    updated.rows.map(row => String(row.id)),
    'AED',
  );
}

export async function voidVoucherByReference(
  client: DbClient,
  branchId: string,
  referenceType: string,
  referenceId: string,
): Promise<void> {
  await voidVouchersByReferenceTypes(client, branchId, referenceId, [referenceType]);
}

/** Permanently remove journals for a deleted source after their allocations have been voided. */
export async function deleteVouchersByReference(
  client: DbClient,
  branchId: string,
  referenceTypes: string[],
  referenceId: string,
  includeDerivedReferences = false,
): Promise<void> {
  for (const table of ['ic_fund_vouchers', 'inr_fund_vouchers'] as const) {
    const matching = await client.query(
      `SELECT id FROM ${table}
       WHERE branch_id = $1 AND reference_type = ANY($2::text[])
         AND (reference_id = $3 OR ($4::boolean AND reference_id LIKE $5))`,
      [branchId, referenceTypes, referenceId, includeDerivedReferences, `${referenceId}#%`],
    );
    const ids = matching.rows.map(row => String(row.id));
    if (ids.length === 0) continue;
    await client.query(
      `UPDATE ic_capital_allocations
       SET status = 'void'
       WHERE source_voucher_id = ANY($1::text[]) AND source_book = $2 AND status = 'active'`,
      [ids, table === 'ic_fund_vouchers' ? 'AED' : 'INR'],
    );
    await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [ids]);
  }
}

export async function postVoucherInTx(
  client: DbClient,
  params: {
    branchId: string;
    voucherType: 'payment' | 'receipt' | 'journal' | 'contra';
    voucherDate: string;
    debitAccountId: string;
    creditAccountId: string;
    amount: number;
    notes: string;
    referenceType: string;
    referenceId: string;
    voucherStatus?: 'active' | 'pending';
  },
): Promise<string | null> {
  const amount = roundLedgerAmount(Number(params.amount));
  if (amount <= 0) return null;
  const voucherStatus = params.voucherStatus ?? 'active';

  const existing = await client.query(
    `SELECT id, amount, debit_account_id, credit_account_id, status
     FROM ic_fund_vouchers
     WHERE branch_id = $1 AND reference_type = $2 AND reference_id = $3 AND status IN ('active', 'pending')
     ORDER BY CASE WHEN status = 'active' THEN 1 ELSE 0 END DESC
     LIMIT 1`,
    [params.branchId, params.referenceType, params.referenceId],
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const sameAccounts =
      roundLedgerAmount(Number(row.amount)) === amount &&
      String(row.debit_account_id) === params.debitAccountId &&
      String(row.credit_account_id) === params.creditAccountId;
    if (sameAccounts && String(row.status) === voucherStatus) {
      return String(row.id);
    }
    if (sameAccounts && String(row.status) === 'pending' && voucherStatus === 'active') {
      await client.query(`UPDATE ic_fund_vouchers SET status = 'active' WHERE id = $1`, [row.id]);
      return String(row.id);
    }
    await voidVoucherByReference(client, params.branchId, params.referenceType, params.referenceId);
  }

  const accounts = await lockFundAccounts(
    client,
    [params.debitAccountId, params.creditAccountId],
    params.branchId,
  );
  if (accounts.length !== 2) {
    throw new Error('IC Funds accounts not found for voucher posting');
  }
  const debit = accounts.find(r => String(r.id) === params.debitAccountId);
  const credit = accounts.find(r => String(r.id) === params.creditAccountId);
  if (!debit || !credit) throw new Error('IC Funds accounts not found for voucher posting');
  if (debit.status !== 'active' || credit.status !== 'active') {
    throw new Error('Inactive IC Funds accounts cannot be used');
  }

  const ruleError = validateVoucherAccounts({
    voucherType: params.voucherType,
    debitType: debit.account_type,
    creditType: credit.account_type,
    debitId: params.debitAccountId,
    creditId: params.creditAccountId,
  });
  if (ruleError) throw new Error(ruleError);

  const currencyError = validateVoucherCurrencyPolicy(debit, credit);
  if (currencyError) throw new Error(currencyError);

  const id = `ICFV-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;

  // Single CTE: atomically increment the voucher counter and insert the voucher row
  // in one round-trip instead of two separate queries.
  try {
    await client.query(
      `WITH ctr AS (
         INSERT INTO ic_fund_voucher_counters (branch_id, last_no)
         VALUES ($1, 1)
         ON CONFLICT (branch_id) DO UPDATE SET last_no = ic_fund_voucher_counters.last_no + 1
         RETURNING last_no
       )
       INSERT INTO ic_fund_vouchers (
         id, branch_id, voucher_no, voucher_type, voucher_date,
         debit_account_id, credit_account_id, amount, notes,
         created_by_name, reference_type, reference_id, status
       )
       SELECT $2, $1, ctr.last_no, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
       FROM ctr`,
      [
        params.branchId,       // $1
        id,                    // $2
        params.voucherType,    // $3
        params.voucherDate,    // $4
        params.debitAccountId, // $5
        params.creditAccountId,// $6
        amount,                // $7
        params.notes,          // $8
        SYNC_ACTOR,            // $9
        params.referenceType,  // $10
        params.referenceId,    // $11
        voucherStatus,         // $12
      ],
    );
    return id;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== '23505') throw err;
    const again = await client.query(
      `SELECT id, amount, debit_account_id, credit_account_id, status
       FROM ic_fund_vouchers
       WHERE branch_id = $1 AND reference_type = $2 AND reference_id = $3 AND status IN ('active', 'pending')
       ORDER BY CASE WHEN status = 'active' THEN 1 ELSE 0 END DESC
       LIMIT 1`,
      [params.branchId, params.referenceType, params.referenceId],
    );
    if (again.rows.length > 0) return String(again.rows[0].id);
    throw err;
  }}

/** IC Transfer journals always post to the HQ cash book (receipts, payments, counterparties). */
function resolveIcFundsLedgerBranchId(_explicitBranchId?: string | null): string {
  return HQ_IC_FUNDS_BRANCH_ID;
}

async function resolvePurchaseBranchId(client: DbClient, purchaseId: string): Promise<string> {
  const res = await client.query(
    `SELECT COALESCE(w.branch_id, cp.branch_id) AS branch_id
     FROM ic_purchases p
     LEFT JOIN ic_warehouses w ON w.id = p.warehouse_id
     LEFT JOIN ic_counterparties cp ON cp.id = p.counterparty_id
     WHERE p.id = $1`,
    [purchaseId],
  );
  const branchId = res.rows[0]?.branch_id;
  return resolveIcFundsLedgerBranchId(branchId ? String(branchId) : null);
}

async function resolveSaleBranchId(_client: DbClient, _sale: Record<string, unknown>): Promise<string> {
  return HQ_IC_FUNDS_BRANCH_ID;
}

export async function syncICCounterpartyFundAccount(counterpartyId: string): Promise<void> {
  try {
    const res = await query(
      `SELECT id, name, phone, email, branch_id, opening_aed, opening_inr, kind
       FROM ic_counterparties WHERE id = $1 LIMIT 1`,
      [counterpartyId],
    );
    if (res.rows.length === 0) return;
    if (String(res.rows[0].kind) !== 'customer') return;
    const row = res.rows[0];
    const aedAccountId = await ensureLinkedAccount(db, {
      branchId: HQ_IC_FUNDS_BRANCH_ID,
      sourceType: 'ic_counterparty',
      sourceId: counterpartyId,
      name: String(row.name),
      phone: row.phone ? String(row.phone) : null,
    });
    if (aedAccountId) {
      await applyAedAccountOpening(db, aedAccountId, Number(row.opening_aed) || 0);
    }
    const inrAccountId = await ensureInrLinkedAccount(
      db,
      HQ_IC_FUNDS_BRANCH_ID,
      'ic_counterparty',
      counterpartyId,
      String(row.name),
    );
    if (inrAccountId) {
      await applyInrAccountOpening(db, inrAccountId, Number(row.opening_inr) || 0);
    }
  } catch (err) {
    logger.error({ err, counterpartyId }, 'Failed to sync IC counterparty fund account');
    throw err;
  }
}

export async function syncICSupplierFundAccount(counterpartyId: string): Promise<void> {
  return syncICCounterpartyFundAccount(counterpartyId);
}

export async function syncICWarehouseFundAccount(warehouseId: string): Promise<string | null> {
  try {
    const res = await query(
      `SELECT id, name, phone, branch_id, opening_aed, opening_inr FROM ic_warehouses WHERE id = $1 LIMIT 1`,
      [warehouseId],
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    const displayName = String(row.name ?? '').trim() || `Warehouse ${warehouseId.slice(0, 8)}`;
    const aedAccountId = await ensureLinkedAccount(db, {
      branchId: HQ_IC_FUNDS_BRANCH_ID,
      sourceType: 'ic_warehouse',
      sourceId: warehouseId,
      name: displayName,
      phone: row.phone ? String(row.phone) : null,
    });
    if (aedAccountId) {
      await applyAedAccountOpening(db, aedAccountId, Number(row.opening_aed) || 0);
    }
    const inrAccountId = await withTransaction(async (client) => {
      const accountId = await ensureInrWarehouseAccount(client, warehouseId, HQ_IC_FUNDS_BRANCH_ID);
      if (accountId) {
        await syncWarehouseCurrentStockFromInrAccounts(client, [accountId]);
      }
      return accountId;
    });
    if (!inrAccountId) {
      logger.error({ warehouseId }, 'INR ledger account missing after warehouse fund sync');
      return null;
    }
    return inrAccountId;
  } catch (err) {
    logger.error({ err, warehouseId }, 'Failed to sync IC warehouse fund account');
    throw err;
  }
}

export async function syncICPurchaseToICFunds(
  purchaseId: string,
  transactionClient?: DbClient,
  options?: { skipWarehouseMarginRepair?: boolean; isNew?: boolean },
): Promise<void> {
  try {
    if (!transactionClient) await ensureHqIcFundsBranch();
    const sync = async (client: DbClient) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ic_purchase_sync:${purchaseId}`]);
      const purchaseRes = await client.query(`SELECT * FROM ic_purchases WHERE id = $1 LIMIT 1`, [purchaseId]);
      if (purchaseRes.rows.length === 0) return;
      const purchase = purchaseRes.rows[0];
      const branchId = await resolvePurchaseBranchId(client, purchaseId);
      const branchTz = await loadBranchTimeZoneInTx(client, branchId);
      const metal = isMetalSettlement(purchase.settlement_mode);
      const isNew = options?.isNew === true;
      if (!isNew) {
        await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_purchase_inr', purchaseId);
      }

      if (metal) {
        const { syncMetalPurchaseLedgers } = await import('@/lib/metal/posting');
        await syncMetalPurchaseLedgers(client, purchase, branchId, branchTz, { skipExistingVoid: isNew });
        if (!options?.skipWarehouseMarginRepair) {
          await repairCompletedMetalSalesForPurchase(client, purchaseId, branchId, branchTz);
        }
        const warehouseId = purchase.warehouse_id ? String(purchase.warehouse_id) : null;
        if (warehouseId && !options?.skipWarehouseMarginRepair) {
          await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
        }
        return;
      }

      if (!isNew) {
        const { voidMetalPurchaseLedgers } = await import('@/lib/metal/posting');
        await voidMetalPurchaseLedgers(client, branchId, purchaseId);
      }

      const units = Number(purchase.units) || 0;
      const warehouseId = purchase.warehouse_id ? String(purchase.warehouse_id) : null;
      if (warehouseId) {
        await postWarehouseInrMovement(
          client, warehouseId, units, 'in', ledgerVoucherDateFromInstant(purchase.created_at, branchTz),
          'ic_purchase_inr',
          purchaseId,
          formatDealVoucherNotes(purchaseId, purchase.notes != null ? String(purchase.notes) : null, 'WH in'),
          isNew,
        );
      }
      const amount = roundLedgerAmount(
        purchaseAedTotal(units, Number(purchase.unit_rate) || 0, purchase.aed_total),
      );
      if (amount <= 0) {
        if (!isNew) await voidVoucherByReference(client, branchId, 'ic_purchase', purchaseId);
        return;
      }

      let supplierAccountId: string | null = null;
      const counterpartyId = purchase.counterparty_id ? String(purchase.counterparty_id) : null;

      if (counterpartyId) {
        const cpRes = await client.query(
          `SELECT id, name, phone FROM ic_counterparties WHERE id = $1 LIMIT 1`,
          [counterpartyId],
        );
        if (cpRes.rows.length > 0) {
          const cp = cpRes.rows[0];
          supplierAccountId = await ensureLinkedAccount(client, {
            branchId,
            sourceType: 'ic_counterparty',
            sourceId: String(cp.id),
            name: String(cp.name),
            phone: cp.phone ? String(cp.phone) : null,
          });
        }
      }

      if (!supplierAccountId) {
        supplierAccountId = await ensureLinkedAccount(client, {
          branchId,
          sourceType: 'ic_counterparty',
          sourceId: `purchase:${purchaseId}`,
          name: 'IC Purchase',
        });
      }

      const inventoryAccountId = await ensureInventoryAccount(client, branchId, false);

      if (!supplierAccountId || !inventoryAccountId) {
        throw new Error('Could not resolve IC Funds accounts for purchase');
      }

      await postVoucherInTx(client, {
        branchId,
        voucherType: 'journal',
        voucherDate: ledgerVoucherDateFromInstant(purchase.created_at, branchTz),
        debitAccountId: inventoryAccountId,
        creditAccountId: supplierAccountId,
        amount,
        notes: formatDealVoucherNotes(
          purchaseId,
          purchase.notes != null ? String(purchase.notes) : null,
          'Purchase',
        ),
        referenceType: 'ic_purchase',
        referenceId: purchaseId,
      });

      if (warehouseId && !options?.skipWarehouseMarginRepair) {
        await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
      }
    };
    if (transactionClient) await sync(transactionClient);
    else await withTransaction(sync);
  } catch (err) {
    logger.error({ err, purchaseId }, 'Failed to sync IC purchase to IC Funds');
    throw err;
  }
}

/** Void HQ AED/INR journals for a purchase (safe after the purchase row is deleted). */
export async function removeICPurchaseFromICFunds(purchaseId: string, transactionClient?: DbClient): Promise<void> {
  try {
    const remove = async (client: DbClient) => {
      const branchId = HQ_IC_FUNDS_BRANCH_ID;
      const { voidMetalPurchaseLedgers } = await import('@/lib/metal/posting');
      await voidMetalPurchaseLedgers(client, branchId, purchaseId);
      await voidVoucherByReference(client, branchId, 'ic_purchase', purchaseId);
      await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_purchase_inr', purchaseId);
      await deleteVouchersByReference(client, branchId, [
        'ic_purchase', 'metal_purchase_aed', 'ic_purchase_inr', 'metal_purchase', 'lab_test_purchase',
      ], purchaseId);
    };
    if (transactionClient) await remove(transactionClient);
    else await withTransaction(remove);
  } catch (err) {
    logger.error({ err, purchaseId }, 'Failed to remove IC purchase from IC Funds');
    throw err;
  }
}

export async function syncICSaleToICFunds(
  saleId: string,
  transactionClient?: DbClient,
  options?: {
    deferWarehouseMarginRepair?: boolean;
    onlyCurrentSaleMargin?: boolean;
    repairWarehouseMarginsOnVoid?: boolean;
    isNew?: boolean;
  },
): Promise<void> {
  try {
    if (!transactionClient) await ensureHqIcFundsBranch();
    const sync = async (client: DbClient) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ic_sale_sync:${saleId}`]);
      const saleRes = await client.query(`SELECT * FROM ic_sales WHERE id = $1 LIMIT 1`, [saleId]);
      if (saleRes.rows.length === 0) return;
      const sale = saleRes.rows[0];
      const branchId = await resolveSaleBranchId(client, sale);
      const branchTz = await loadBranchTimeZoneInTx(client, branchId);
      const orderStatus = String(sale.order_status || '');
      const metal = isMetalSettlement(sale.settlement_mode);
      const isNew = options?.isNew === true;

      if (SALE_VOID_STATUSES.has(orderStatus)) {
        await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_sale_inr', saleId);
        await voidSaleMarginVouchers(client, branchId, saleId);
        const { voidMetalSaleLedgers } = await import('@/lib/metal/posting');
        await voidMetalSaleLedgers(client, branchId, saleId);
        if (metal) {
          const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
          if (warehouseId && !options?.deferWarehouseMarginRepair) {
            await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
          }
        } else {
          await voidVoucherByReference(client, branchId, 'ic_sale', saleId);
          await voidSaleMarginVouchers(client, branchId, saleId);
          const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
          if (warehouseId && options?.repairWarehouseMarginsOnVoid) {
            await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
          }
        }
        return;
      }

      if (!isNew) {
        await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_sale_inr', saleId);
      }

      if (metal) {
        if (!isNew) await voidSaleMarginVouchers(client, branchId, saleId);
        const { syncMetalSaleLedgers } = await import('@/lib/metal/posting');
        await syncMetalSaleLedgers(client, sale, branchId, branchTz, { skipExistingVoid: isNew });
        if (!isNew) await voidMetalCashIcStockVoucher(client, saleId, branchId);
        const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
        if (warehouseId && !options?.deferWarehouseMarginRepair && !options?.onlyCurrentSaleMargin) {
          await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
        }
        return;
      }

      if (!isNew) {
        const { voidMetalSaleLedgers } = await import('@/lib/metal/posting');
        await voidMetalSaleLedgers(client, branchId, saleId);
      }

      const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
      if (warehouseId && (orderStatus === 'completed' || orderStatus === 'delivery_pending_admin')) {
        await postWarehouseInrMovement(
          client, warehouseId, sale.units, 'out',
          ledgerVoucherDateFromInstant(sale.created_at, branchTz),
          'ic_sale_inr',
          saleId,
          formatDealVoucherNotes(saleId, sale.notes != null ? String(sale.notes) : null, 'WH out'),
          isNew,
        );
      } else if (!isNew) {
        await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_sale_inr', saleId);
      }

      const amount = (Number(sale.aed_amount) || 0) + (Number(sale.service_charge) || 0);
      if (amount <= 0 || (!SALE_GHOST_STATUSES.has(orderStatus) && orderStatus !== 'completed')) {
        if (!isNew) {
          await voidVoucherByReference(client, branchId, 'ic_sale', saleId);
          await voidSaleMarginVouchers(client, branchId, saleId);
        }
        const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
        if (warehouseId && options?.repairWarehouseMarginsOnVoid) {
          await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
        }
        return;
      }

      await postCashIcSalePartyVoucher(client, sale, branchId, branchTz);

      if (orderStatus === 'completed') {
        const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
        if (warehouseId) {
          if (!options?.deferWarehouseMarginRepair) {
            if (options?.onlyCurrentSaleMargin) {
              await postSaleMarginVouchers(client, sale, branchId, branchTz, isNew);
            } else {
              await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
            }
          }
        } else {
          await postSaleMarginVouchers(client, sale, branchId, branchTz, isNew);
        }
      } else {
        await voidSaleMarginVouchers(client, branchId, saleId);
        if (options?.repairWarehouseMarginsOnVoid) {
          const warehouseId = sale.warehouse_id ? String(sale.warehouse_id) : null;
          if (warehouseId) {
            await repairCompletedCashSaleMarginsForWarehouse(client, warehouseId, branchId, branchTz);
          }
        }
      }
    };
    if (transactionClient) await sync(transactionClient);
    else await withTransaction(sync);
  } catch (err) {
    logger.error({ err, saleId }, 'Failed to sync IC sale to IC Funds');
    throw err;
  }
}

/** Rebuild cash IC COGS/profit vouchers after a batch of completed sales has been inserted. */
export async function repairICSaleMarginsForWarehouse(
  warehouseId: string,
  transactionClient?: DbClient,
): Promise<void> {
  const repair = async (client: DbClient) => {
    const branchTz = await loadBranchTimeZoneInTx(client, HQ_IC_FUNDS_BRANCH_ID);
    await repairCompletedCashSaleMarginsForWarehouse(
      client,
      warehouseId,
      HQ_IC_FUNDS_BRANCH_ID,
      branchTz,
    );
  };
  if (transactionClient) {
    await repair(transactionClient);
  } else {
    await ensureHqIcFundsBranch();
    await withTransaction(repair);
  }
}

/** Void HQ AED/INR journals for a sale (safe after the sale row is deleted). */
export async function removeICSaleFromICFunds(saleId: string, transactionClient?: DbClient): Promise<void> {
  try {
    const remove = async (client: DbClient) => {
      const branchId = HQ_IC_FUNDS_BRANCH_ID;
      const { voidMetalSaleLedgers } = await import('@/lib/metal/posting');
      await voidMetalSaleLedgers(client, branchId, saleId);
      await voidVoucherByReference(client, branchId, 'ic_sale', saleId);
      await voidInrVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_sale_inr', saleId);
      await voidSaleMarginVouchers(client, branchId, saleId);
      await deleteVouchersByReference(client, branchId, [
        'ic_sale', 'metal_sale_aed', 'metal_sale_ic_stock', 'metal_fx_profit',
        'ic_sale_cogs', 'ic_sale_profit', 'ic_sale_inr', 'metal_sale_profit',
        'metal_sale_receipt', 'metal_sale_cogs', 'lab_test_sale',
      ], saleId, true);
    };
    if (transactionClient) await remove(transactionClient);
    else await withTransaction(remove);
  } catch (err) {
    logger.error({ err, saleId }, 'Failed to remove IC sale from IC Funds');
    throw err;
  }
}

/** Agent remittance batch leg: bank → contra; AED personal → payment (Dr personal, Cr agent). */
export async function postFxSettlementBatchPaymentInTx(
  client: DbClient,
  params: {
    batchId: string;
    collectionAccountId: string;
    toAccountId: string;
    amount: number;
    voucherDate: string;
    agentName: string;
    notes?: string | null;
  },
): Promise<string | null> {
  const amount = roundLedgerAmount(Number(params.amount));
  if (amount <= 0) return null;

  const toRes = await client.query(
    `SELECT account_type
     FROM ic_fund_accounts
     WHERE id = $1 AND branch_id = $2
     LIMIT 1`,
    [params.toAccountId, HQ_IC_FUNDS_BRANCH_ID],
  );
  if (toRes.rows.length === 0) {
    throw new Error('Receive-into account not found');
  }
  const toType = String(toRes.rows[0].account_type);

  const notes =
    params.notes?.trim() ||
    `FX remittance from ${params.agentName} · batch ${params.batchId.slice(0, 8)}`;
  const voucherType = toType === 'personal' ? 'payment' : 'contra';

  return postVoucherInTx(client, {
    branchId: HQ_IC_FUNDS_BRANCH_ID,
    voucherType,
    voucherDate: params.voucherDate,
    debitAccountId: params.toAccountId,
    creditAccountId: params.collectionAccountId,
    amount,
    notes,
    referenceType: 'ic_sale_fx_batch_payment',
    referenceId: params.batchId,
  });
}

export async function syncSaleFxSettlementLedgerInTx(
  _client: DbClient,
  _settlementId: string,
): Promise<{ receiptAmount: number; profitAmount: number }> {
  return { receiptAmount: 0, profitAmount: 0 };
}

export async function syncSaleFxSettlementLedger(_settlementId: string): Promise<void> {
  return;
}

/** Branch AED deposit: Dr branch till (HQ cash book), Cr customer wallet (credit — we owe them). */
export async function syncICBranchDepositToICFunds(depositId: string): Promise<void> {
  try {
    await ensureHqIcFundsBranch();
    await withTransaction(async client => {
      const res = await client.query(
        `SELECT d.*,
                ib.name AS ic_branch_name,
                ib.timezone AS ic_branch_timezone,
                c.name AS customer_name
         FROM ic_branch_deposits d
         JOIN ic_branches ib ON ib.id = d.ic_branch_id
         JOIN ic_counterparties c ON c.id = d.customer_id
         WHERE d.id = $1 LIMIT 1`,
        [depositId],
      );
      if (res.rows.length === 0) return;
      const row = res.rows[0];
      const icBranchId = String(row.ic_branch_id);
      const deskName = (row.ic_branch_name ? String(row.ic_branch_name) : '').trim() || icBranchId;
      const branchTz = String(row.ic_branch_timezone || 'Asia/Dubai').trim();
      const ledgerBranchId = HQ_IC_FUNDS_BRANCH_ID;
      await loadBranchTimeZoneInTx(client, ledgerBranchId);
      const amount = roundLedgerAmount(Number(row.amount_aed) || 0);
      await voidVoucherByReference(client, ledgerBranchId, 'ic_branch_deposit', depositId);
      if (amount <= 0) return;

      const tillAccountId = await ensureLinkedAccount(client, {
        branchId: ledgerBranchId,
        sourceType: 'ic_branch',
        sourceId: icBranchId,
        name: deskName,
      });
      const customerAccountId = await ensureLinkedAccount(client, {
        branchId: ledgerBranchId,
        sourceType: 'ic_counterparty',
        sourceId: String(row.customer_id),
        name: String(row.customer_name || 'Customer'),
      });
      if (!tillAccountId || !customerAccountId) {
        throw new Error('Could not resolve IC Funds accounts for branch deposit');
      }

      const voucherInstant = row.created_at ?? row.deposit_date;
      await postVoucherInTx(client, {
        branchId: ledgerBranchId,
        voucherType: 'journal',
        voucherDate: ledgerVoucherDateFromInstant(voucherInstant, branchTz),
        debitAccountId: tillAccountId,
        creditAccountId: customerAccountId,
        amount,
        notes: formatDealVoucherNotes(
          depositId,
          row.notes != null ? String(row.notes) : null,
          String(row.settlement_mode) === 'metal' ? 'Metal deposit' : 'Deposit',
        ),
        referenceType: 'ic_branch_deposit',
        referenceId: depositId,
      });
    });
  } catch (err) {
    logger.error({ err, depositId }, 'Failed to sync branch deposit to IC Funds');
    throw err;
  }
}

/** Void HQ journal tied to a deleted branch deposit (customer wallet credit reversed). */
export async function removeICBranchDepositFromICFunds(depositId: string): Promise<void> {
  try {
    await withTransaction(async client => {
      await voidVoucherByReference(client, HQ_IC_FUNDS_BRANCH_ID, 'ic_branch_deposit', depositId);
    });
  } catch (err) {
    logger.error({ err, depositId }, 'Failed to remove branch deposit from IC Funds');
    throw err;
  }
}
