'use server';

import { getCurrentUserAction } from '@/app/actions/auth';
import type { DbActionResult, InitialDataPayload, TransactionalDataPayload } from '@/lib/dbActionTypes';
import { query } from '@/lib/db';
import { ensureDbSchema } from '@/lib/dbSchema';
import { resolveBranchTimeZone } from '@/lib/businessTime';
import { normalizeHiddenPages } from '@/lib/branchPages';
import { isBranchScopedUser } from '@/lib/rbac';
import { PRODUCT_NAME } from '@/lib/brand';
import { mapICCounterpartyRow, COUNTERPARTY_SELECT } from '@/lib/counterparties/mapper';
import {
  mapICPurchaseRow,
  mapICRateGroupRow,
  mapICRegionRow,
  mapICSaleRow,
  mapICWarehouseRow,
  mapICWarehouseTransactionRow,
} from '@/lib/icTransferMappers';
import { mapICTransferSettingsRow } from '@/lib/icTransfer/settings';
import { logger } from '@/lib/logger';
import type { Branch, User } from '@/types';
import { ensureHqIcFundsBranch } from '@/lib/icFunds/ensureHqBranch';
import { IC_WAREHOUSE_SELECT } from '@/lib/icTransfer/warehouseQueries';
import { IC_BRANCH_SELECT } from '@/lib/icTransfer/icBranchQueries';
import { mapICBranchRow } from '@/lib/icTransferMappers';
import { IC_PURCHASE_ROW_SELECT, IC_SALE_ROW_SELECT } from '@/lib/icTransfer/dealRowQueries';

const BRANCHES_SELECT = `
  SELECT id, slug, name, logo_url, address, city, country, trn, phone, email, website, location,
         manager_name, cash_balance, gold_balance, current_balance, opening_balance, opening_gold_balance,
         closing_balance, daily_pl, status, timezone, hidden_pages, last_activity, created_at
  FROM branches
  WHERE deleted_at IS NULL`;

import { IC_RATE_GROUPS_WITH_MEMBERS_SELECT } from '@/lib/icTransfer/rateGroupQueries';

const IC_PURCHASE_SELECT = IC_PURCHASE_ROW_SELECT;
const IC_SALES_SELECT = IC_SALE_ROW_SELECT;

type FetchContext = {
  currentUser: User | null;
  branchId: string | null;
};

async function resolveFetchContext(
  branchSlug?: string,
  knownUser?: User | null,
): Promise<FetchContext> {
  let currentUser = knownUser ?? null;
  if (knownUser === undefined) {
    const userRes = await getCurrentUserAction(branchSlug);
    currentUser = userRes.success ? userRes.data ?? null : null;
  }

  const isBranchScoped =
    !!currentUser && isBranchScopedUser(currentUser) && !!currentUser.branchId;
  const branchId = isBranchScoped ? currentUser!.branchId! : null;

  return { currentUser, branchId };
}

function mapBranchRow(r: Record<string, unknown>): Branch {
  return {
    id: String(r.id),
    slug: r.slug ? String(r.slug) : String(r.name).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name: String(r.name),
    logo_url: r.logo_url ? String(r.logo_url) : undefined,
    address: r.address ? String(r.address) : undefined,
    city: r.city ? String(r.city) : undefined,
    country: r.country ? String(r.country) : undefined,
    trn: r.trn ? String(r.trn) : undefined,
    phone: r.phone ? String(r.phone) : undefined,
    email: r.email ? String(r.email) : undefined,
    website: r.website ? String(r.website) : undefined,
    location: r.location ? String(r.location) : '',
    managerName: r.manager_name ? String(r.manager_name) : '',
    cashBalance: parseFloat(String(r.cash_balance || '0')),
    goldBalance: parseFloat(String(r.gold_balance || '0')),
    currentBalance: parseFloat(String(r.current_balance || '0')),
    openingBalance: parseFloat(String(r.opening_balance || '0')),
    openingGoldBalance: parseFloat(String(r.opening_gold_balance || '0')),
    closingBalance: parseFloat(String(r.closing_balance || '0')),
    dailyPL: parseFloat(String(r.daily_pl || '0')),
    status: r.status === 'inactive' ? 'inactive' : 'active',
    timezone: resolveBranchTimeZone(r.timezone ? String(r.timezone) : null),
    hiddenPages: normalizeHiddenPages(Array.isArray(r.hidden_pages) ? r.hidden_pages.map(String) : []),
    lastActivity: r.last_activity ? new Date(String(r.last_activity)).toISOString() : new Date().toISOString(),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : new Date().toISOString(),
  };
}

const WAREHOUSE_DESK_FILTER = `COALESCE(w.desk_kind, 'warehouse') <> 'branch'`;

function jsonRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

/** One round-trip for every page bootstrap (reference data + latest deals). */
async function loadAsicBootstrap(branchId: string | null, mode: 'full' | 'tx') {
  const supplierClause = branchId
    ? 'WHERE ($1::text IS NULL OR branch_id = $1 OR branch_id IS NULL)'
    : '';
  const warehouseClause = branchId
    ? `WHERE ${WAREHOUSE_DESK_FILTER} AND ($1::text IS NULL OR w.branch_id = $1)`
    : `WHERE ${WAREHOUSE_DESK_FILTER}`;
  const purchaseWhere = branchId
    ? `LEFT JOIN ic_warehouses w ON w.id = p.warehouse_id
       WHERE ($1::text IS NULL OR w.branch_id = $1 OR w.branch_id IS NULL)`
    : '';

  const txSql = `
    SELECT
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${BRANCHES_SELECT} ${branchId ? 'AND ($1::text IS NULL OR id = $1)' : ''}
         ORDER BY name ASC
      ) t) AS branches,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${IC_PURCHASE_SELECT} ${purchaseWhere}
         ORDER BY p.created_at DESC LIMIT 200
      ) t) AS purchases,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${IC_SALES_SELECT} ORDER BY s.created_at DESC LIMIT 200
      ) t) AS sales,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         SELECT * FROM ic_warehouse_transactions ORDER BY created_at DESC LIMIT 400
      ) t) AS warehouse_tx
      ${
        mode === 'full'
          ? `,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         SELECT id, name, country, created_at FROM ic_regions
      ) t) AS regions,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         SELECT ${COUNTERPARTY_SELECT} FROM ic_counterparties ${supplierClause}
      ) t) AS suppliers,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${IC_WAREHOUSE_SELECT} ${warehouseClause}
      ) t) AS warehouses,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${IC_BRANCH_SELECT} ORDER BY b.name ASC
      ) t) AS ic_branches,
      (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
         ${IC_RATE_GROUPS_WITH_MEMBERS_SELECT}
      ) t) AS rate_groups,
      (SELECT row_to_json(t) FROM (
         SELECT sales_enabled, auto_rate_reset_enabled, warehouse_fulfillment_enabled, updated_at, updated_by
         FROM ic_transfer_settings WHERE id = 'global' LIMIT 1
      ) t) AS transfer_settings`
          : ''
      }`;

  const res = await query(txSql, branchId ? [branchId] : []);
  return res.rows[0] as Record<string, unknown>;
}

async function postProcessSalesAndRates(
  ctx: FetchContext,
  icSalesRes: { rows: Record<string, unknown>[] },
  icRateGroupsRes: { rows: Record<string, unknown>[] },
) {
  let icSales = icSalesRes.rows.map(r => mapICSaleRow(r));
  let icRateGroups = icRateGroupsRes.rows.map(r => mapICRateGroupRow(r));

  icSales = icSales.map(sale => {
    const { subCustomerId: _id, subCustomerName: _name, ...rest } = sale;
    return rest;
  });

  return { icSales, icRateGroups };
}

export async function fetchAsicTransactionalDataAction(
  branchSlug?: string,
  knownUser?: User | null,
): Promise<DbActionResult<TransactionalDataPayload>> {
  try {
    const ctx = await resolveFetchContext(branchSlug, knownUser);
    const bundle = await loadAsicBootstrap(ctx.branchId, 'tx');

    const branches = jsonRows(bundle.branches).map(r => mapBranchRow(r));
    const { icSales } = await postProcessSalesAndRates(ctx, { rows: jsonRows(bundle.sales) }, { rows: [] });

    const finalBranches = ctx.branchId ? branches.filter(b => b.id === ctx.branchId) : branches;

    return {
      success: true,
      data: {
        globalBranches: branches,
        branches: finalBranches,
        icPurchases: jsonRows(bundle.purchases).map(r => mapICPurchaseRow(r)),
        icSales,
        icWarehouseTransactions: jsonRows(bundle.warehouse_tx).map(r => mapICWarehouseTransactionRow(r)),
      },
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to refresh transactional data.';
    logger.error({ error, branchSlug }, 'fetchAsicTransactionalDataAction failed');
    return { success: false, error: message };
  }
}

export async function fetchAsicInitialDataAction(
  branchSlug?: string,
  knownUser?: User | null,
): Promise<DbActionResult<InitialDataPayload>> {
  try {
    await ensureDbSchema();
    const ctx = await resolveFetchContext(branchSlug, knownUser);

    if (ctx.currentUser?.role === 'admin') {
      try {
        await ensureHqIcFundsBranch();
      } catch (error) {
        logger.warn({ error }, 'ensureHqIcFundsBranch failed during bootstrap');
      }
    }

    const bundle = await loadAsicBootstrap(ctx.branchId, 'full');

    const branches = jsonRows(bundle.branches).map(r => mapBranchRow(r));
    const { icSales, icRateGroups } = await postProcessSalesAndRates(
      ctx,
      { rows: jsonRows(bundle.sales) },
      { rows: jsonRows(bundle.rate_groups) },
    );
    const finalBranches = ctx.branchId ? branches.filter(b => b.id === ctx.branchId) : branches;
    const settingsRow = bundle.transfer_settings
      ? (bundle.transfer_settings as Record<string, unknown>)
      : undefined;

    return {
      success: true,
      data: {
        globalBranches: branches,
        branches: finalBranches,
        icRegions: jsonRows(bundle.regions).map(r => mapICRegionRow(r)),
        icSuppliers: jsonRows(bundle.suppliers).map(r => mapICCounterpartyRow(r)),
        icWarehouses: jsonRows(bundle.warehouses).map(r => mapICWarehouseRow(r)),
        icBranches: jsonRows(bundle.ic_branches).map(r => mapICBranchRow(r)),
        icRateGroups,
        icTransferSettings: mapICTransferSettingsRow(settingsRow),
        icPurchases: jsonRows(bundle.purchases).map(r => mapICPurchaseRow(r)),
        icSales,
        icWarehouseTransactions: jsonRows(bundle.warehouse_tx).map(r => mapICWarehouseTransactionRow(r)),
      },
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : `Failed to fetch ${PRODUCT_NAME} data.`;
    logger.error({ error, branchSlug }, 'fetchAsicInitialDataAction failed');
    return { success: false, error: message };
  }
}
