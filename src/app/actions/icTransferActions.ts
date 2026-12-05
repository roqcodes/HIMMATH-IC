'use server';

import { after } from 'next/server';
import { cookies } from 'next/headers';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '@/lib/db';
import { DbActionResult } from './dbActions';
import { getCurrentUserAction } from './auth';
import { canPerformICTransferAdminActions } from '@/lib/rbac';
import type { User } from '@/types';
import {
  ICRegion,
  ICSupplier,
  ICWarehouse,
  ICPurchase,
  ICSale,
  ICWarehouseTransaction,
} from '@/types';
import {
  mapICRegionRow,
  mapICSupplierRow,
  mapICWarehouseRow,
  mapICRateGroupRow,
  mapICPurchaseRow,
  mapICSaleRow,
} from '@/lib/icTransferMappers';
import { resolveNormalizedPurchase, resolveNormalizedSale } from '@/lib/icTransfer/metalSettlement';
import { IC_WAREHOUSE_SELECT } from '@/lib/icTransfer/warehouseQueries';
import { IC_PURCHASE_ROW_SELECT, IC_SALE_ROW_SELECT } from '@/lib/icTransfer/dealRowQueries';
import {
  assertManagerCustomerAllowedAtWarehouse,
  replaceWarehouseManagers,
} from '@/lib/icTransfer/warehouseManagerScope';
import {
  hasLab,
  labFieldsFromRecord,
  validateLabAgainstGross,
} from '@/lib/icTransfer/labTest';
import { needsMetalAedAgent, normalizeMetalPaymentMethod } from '@/lib/domain/books';
import {
  formatMetalLotLabel,
  isFullRemainingSell,
  normalizeMetalLotSale,
  remainingMetalGramsOnLot,
} from '@/lib/icTransfer/metalInventory';
import { sqlExcludeVoidIcSales } from '@/lib/icFunds/icTransferReportFilters';
import { adjustWarehouseMetalStock, logWarehouseStockTransaction } from '@/lib/warehouse/stockDb';
import { assertICTransferSalesEnabledAction, getICTransferSettingsFromDb, assertWarehouseFulfillmentWorkflowAction } from '@/app/actions/icTransferSettingsActions';
import {
  hasICSaleEditableFieldsChanged,
  type ICSaleContentFields,
} from '@/lib/icTransfer/saleChanges';
import { normalizeOrderStatus } from '@/lib/icTransfer/orderStatus';
import { isByHandSale } from '@/lib/icTransfer/byHand';
import { isBranchHandledSale } from '@/lib/icTransfer/fulfillmentHandler';
import { isBranchPortalRole } from '@/lib/rbac';
import { normalizeHiddenPages } from '@/lib/branchPages';
import {
  customerOwnsSale,
  isBranchSubmittedSale,
  isCustomerEnteredOrder,
  saleBelongsToBranchPortal,
  shouldRecordCustomerOrderUnderBranch,
} from '@/lib/icTransfer/branchOrderOwnership';
import {
  customerOrderInitialStatus,
  customerOrderResubmitStatusAfterAdminReject,
  isCustomerOrderDirectToAdmin,
  type BranchPortalConfig,
} from '@/lib/icTransfer/adminOnlyBranch';
import { canEditOrder, canDeleteOrder } from '@/lib/icTransfer/orderWorkflowRules';
import { transactionTypeRequiresBank } from '@/lib/icTransfer/transactionTypes';
import { SELECT_RATE_GROUPS_BY_IDS_WITH_MEMBERS } from '@/lib/icTransfer/rateGroupQueries';
import { normalizePricingConfig, validatePricingConfig } from '@/lib/icTransfer/ratePricing';
import { logger } from '@/lib/logger';
import {
  syncICSaleFundLedger,
  syncICPurchaseFundLedger,
  removeICSaleFundLedger,
  removeICPurchaseFundLedger,
} from '@/lib/icTransfer/fundLedgerSync';
import {
  repairICSaleMarginsForWarehouse,
  syncICSupplierFundAccount,
  syncICWarehouseFundAccount,
} from '@/lib/icFunds/icTransferFundSync';
import { ensureHqIcFundsBranch } from '@/lib/icFunds/ensureHqBranch';
import { parseAedInrOpenings, parseWarehouseOpenings, type AedInrOpenings, type WarehouseOpenings } from '@/lib/icFunds/entityOpenings';
import { syncWarehouseIcStockColumn } from '@/lib/icTransfer/warehouseIcStock';
import { resolveAedAgentIdForCounterpartyWithClient, syncCounterpartyAedAgent } from '@/lib/counterparties/aedAgentSync';
import {
  normalizeCounterpartyKind,
  normalizeCounterpartyRoles,
  rolesForCounterpartyKind,
  type CounterpartyKind,
  type CounterpartyRole,
} from '@/lib/counterparties/roles';
import { loadCounterpartyLink } from '@/lib/counterparties/db';
import {
  addRegionSchema,
  updateRegionSchema,
  addSupplierSchema,
  updateSupplierSchema,
  addWarehouseSchema,
  updateWarehouseSchema,
  addRateGroupSchema,
  updateRateGroupSchema,
  bulkUpdateRateGroupRatesSchema,
  bulkUpdateRateGroupPricingSchema,
  updateRateGroupPricingSchema,
  setRateGroupCustomersSchema,
  setRateGroupBranchesSchema,
  addPurchaseSchema,
  updatePurchaseSchema,
  addSaleSchema,
  updateSaleSchema,
} from '@/lib/validations/icTransfer';
import { entityCodeConflictMessage } from '@/lib/validations/entityCode';
import {
  assertCounterpartyNameAvailable,
  assertIcBranchNameAvailable,
  assertIcRegionNameAvailable,
  assertWarehouseNameAvailable,
} from '@/lib/validations/entityUniqueName.server';
import { z } from 'zod';

/** IC Funds ledger sync can be heavy; run after the HTTP response so saves feel instant. */
function scheduleIcFundLedgerSync(task: () => Promise<void>): void {
  after(() => {
    void task().catch(err => {
      logger.error({ err }, 'Deferred IC Funds ledger sync failed');
    });
  });
}

async function loadRateGroupsWithMembers(groupIds: string[]) {
  if (groupIds.length === 0) return [];
  const res = await query(SELECT_RATE_GROUPS_BY_IDS_WITH_MEMBERS, [groupIds]);
  return res.rows.map(mapICRateGroupRow);
}

type BranchPortalLoad = {
  branchId: string | null;
  branchName: string;
  hiddenPages: string[] | null;
  config: BranchPortalConfig;
};

async function loadBranchPortalContext(
  slug?: string,
  branchId?: string | null,
): Promise<BranchPortalLoad | null> {
  if (slug) {
    const branchRes = await query(
      `SELECT id, name, hidden_pages FROM branches WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    if (branchRes.rows.length > 0) {
      const id = String(branchRes.rows[0].id);
      const hiddenPages = normalizeHiddenPages(
        Array.isArray(branchRes.rows[0].hidden_pages)
          ? branchRes.rows[0].hidden_pages.map(String)
          : [],
      );
      return {
        branchId: id,
        branchName: String(branchRes.rows[0].name || ''),
        hiddenPages,
        config: { branchId: id, hiddenPages },
      };
    }
  }

  if (branchId) {
    const branchRes = await query(
      `SELECT id, name, hidden_pages FROM branches WHERE id = $1 LIMIT 1`,
      [branchId],
    );
    if (branchRes.rows.length > 0) {
      const id = String(branchRes.rows[0].id);
      const hiddenPages = normalizeHiddenPages(
        Array.isArray(branchRes.rows[0].hidden_pages)
          ? branchRes.rows[0].hidden_pages.map(String)
          : [],
      );
      return {
        branchId: id,
        branchName: String(branchRes.rows[0].name || ''),
        hiddenPages,
        config: { branchId: id, hiddenPages },
      };
    }
  }

  return null;
}

// ── Column whitelists to prevent SQL injection in dynamic updates ────
const PURCHASE_COLUMNS: Record<string, string> = {
  counterpartyId: 'counterparty_id',
  managerId: 'manager_id',
  supplierId: 'supplier_id',
  locationId: 'location_id',
  warehouseId: 'warehouse_id',
  settlementMode: 'settlement_mode',
  unitRate: 'unit_rate',
  units: 'units',
  metalWeightG: 'metal_weight_g',
  metalRateInrPerG: 'metal_rate_inr_per_g',
  metalRateAedPerG: 'metal_rate_aed_per_g',
  inrTotal: 'inr_total',
  paymentMethod: 'payment_method',
  notes: 'notes',
  aedTotal: 'aed_total',
  paymentStatus: 'payment_status',
  metalPaymentMethod: 'metal_payment_method',
  aedAgentId: 'aed_agent_id',
  splitInrPaid: 'split_inr_paid',
  splitAedPaid: 'split_aed_paid',
  labWeightG: 'lab_weight_g',
  labChargeInrPerG: 'lab_charge_inr_per_g',
  labTotalInr: 'lab_total_inr',
};

const SALE_COLUMNS: Record<string, string> = {
  customerName: 'customer_name',
  managerId: 'manager_id',
  orderCustomerName: 'order_customer_name',
  orderCustomerId: 'order_customer_id',
  counterpartyId: 'counterparty_id',
  warehouseId: 'warehouse_id',
  settlementMode: 'settlement_mode',
  transactionType: 'transaction_type',
  units: 'units',
  unitRate: 'unit_rate',
  metalWeightG: 'metal_weight_g',
  metalRateInrPerG: 'metal_rate_inr_per_g',
  metalRateAedPerG: 'metal_rate_aed_per_g',
  inrTotal: 'inr_total',
  metalPurchaseId: 'metal_purchase_id',
  metalPaymentMethod: 'metal_payment_method',
  aedAmount: 'aed_amount',
  aedAgentId: 'aed_agent_id',
  splitInrPaid: 'split_inr_paid',
  splitAedPaid: 'split_aed_paid',
  bank: 'bank',
  address: 'address',
  imageUrl: 'image_url',
  serviceCharge: 'service_charge',
  collectedUnits: 'collected_units',
  priority: 'priority',
  fulfillmentHandler: 'fulfillment_handler',
  paymentStatus: 'payment_status',
  orderStatus: 'order_status',
  rejectionRemarks: 'rejection_remarks',
  deliveryAgentId: 'delivery_agent_id',
  deliveryImageUrl: 'delivery_image_url',
  labWeightG: 'lab_weight_g',
  labChargeInrPerG: 'lab_charge_inr_per_g',
  labTotalInr: 'lab_total_inr',
  notes: 'notes',
};

type MetalSaleStockRow = {
  id?: unknown;
  warehouse_id?: string | null;
  settlement_mode?: string | null;
  metal_weight_g?: unknown;
  metal_payment_method?: string | null;
  units?: unknown;
  inr_total?: unknown;
};

function resolveLabDbValues(
  settlementMode: string | undefined,
  inrTotal: number | null | undefined,
  parsed: {
    labWeightG?: number | null;
    labChargeInrPerG?: number | null;
    labTotalInr?: number | null;
  },
): { labWeightG: number | null; labChargeInrPerG: number | null; labTotalInr: number | null } {
  if (settlementMode !== 'metal') {
    return { labWeightG: null, labChargeInrPerG: null, labTotalInr: null };
  }
  const lab = labFieldsFromRecord(parsed);
  if (!hasLab(lab)) {
    return { labWeightG: null, labChargeInrPerG: null, labTotalInr: null };
  }
  validateLabAgainstGross(lab.labTotalInr, Number(inrTotal) || 0);
  return {
    labWeightG: lab.labWeightG,
    labChargeInrPerG: lab.labChargeInrPerG,
    labTotalInr: lab.labTotalInr,
  };
}

async function applyMetalSaleStock(
  client: PoolClient,
  warehouseId: string,
  saleId: string,
  grams: number,
  icUnits: number,
): Promise<void> {
  if (grams > 0) {
    await logWarehouseStockTransaction(client, warehouseId, 'clear', grams, 'metal_sale', saleId);
    await adjustWarehouseMetalStock(client, warehouseId, -grams);
  }
  const units = Number(icUnits) || 0;
  if (units <= 0) return;
  await logWarehouseStockTransaction(client, warehouseId, 'receive', units, 'metal_sale_inr', saleId);
}

async function reverseMetalSaleStock(client: PoolClient, sale: MetalSaleStockRow): Promise<void> {
  if (sale.settlement_mode !== 'metal' || !sale.warehouse_id) return;
  const warehouseId = String(sale.warehouse_id);
  const grams = Number(sale.metal_weight_g) || 0;
  if (grams > 0) await adjustWarehouseMetalStock(client, warehouseId, grams);
  const pay = normalizeMetalPaymentMethod(sale.metal_payment_method as string | null);
  if (pay !== 'CASH' && pay !== 'SPLIT') return;
  const units = Number(sale.units) || 0;
  if (units <= 0) return;
  const saleId = sale.id ? String(sale.id) : '';
  if (saleId) {
    await logWarehouseStockTransaction(client, warehouseId, 'clear', units, 'metal_sale_inr', saleId);
  }
}

async function resolveEnteredByForBranch(branchSlug?: string) {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
  const user = userRes.success ? userRes.data : null;
  return {
    enteredBy: user?.email || 'system',
    enteredByName: user?.name || 'System',
    enteredByUserId: user?.id || 'system_id',
  };
}

async function isCustomerEnteredSale(sale: ICSale): Promise<boolean> {
  if (!sale.orderCustomerId || !sale.enteredByUserId) return false;
  const res = await query(
    `SELECT auth_user_id FROM ic_counterparties WHERE id = $1 LIMIT 1`,
    [sale.orderCustomerId],
  );
  const cognitoUserId = res.rows[0]?.auth_user_id;
  return Boolean(cognitoUserId && String(cognitoUserId) === String(sale.enteredByUserId));
}

/** Resolve the authenticated user for IC Transfer admin actions (superadmin or branch portal). */
async function resolveICTransferAdminUser(branchSlug?: string): Promise<User | null> {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;

  if (slug) {
    const branchUser = (await getCurrentUserAction(slug)).data;
    if (branchUser) return branchUser;
  }

  const superUser = (await getCurrentUserAction()).data;
  if (superUser) return superUser;

  if (!slug) {
    const cookieStore = await cookies();
    for (const cookie of cookieStore.getAll()) {
      if (!cookie.name.startsWith('session_') || cookie.name === 'session_superadmin') continue;
      const cookieSlug = cookie.name.slice('session_'.length);
      const user = (await getCurrentUserAction(cookieSlug)).data;
      if (user) return user;
    }
  }

  return null;
}

/** Assert the current user may perform IC Transfer admin actions. */
async function assertAdminRole(branchSlug?: string): Promise<{ error: string } | { enteredBy: string }> {
  const user = await resolveICTransferAdminUser(branchSlug);
  if (!user || !canPerformICTransferAdminActions(user)) {
    return { error: 'Unauthorized: admin role required' };
  }
  return { enteredBy: user.email || user.name || 'system' };
}

export async function dbAddICRegionAction(name: string, country: string): Promise<DbActionResult<ICRegion>> {
  try {
    const parsed = addRegionSchema.parse({ name, country });
    const regionNameErr = await assertIcRegionNameAvailable(parsed.name);
    if (regionNameErr) return { success: false, error: regionNameErr };
    const id = crypto.randomUUID();
    const res = await query(`INSERT INTO ic_regions (id, name, country) VALUES ($1, $2, $3) RETURNING *`, [id, parsed.name, parsed.country]);
    return { success: true, data: mapICRegionRow(res.rows[0]) };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, name, country }, 'Error in dbAddICRegionAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbUpdateICRegionAction(id: string, name: string, country: string): Promise<DbActionResult<ICRegion>> {
  try {
    const parsed = updateRegionSchema.parse({ id, name, country });
    const regionNameErr = await assertIcRegionNameAvailable(parsed.name, parsed.id);
    if (regionNameErr) return { success: false, error: regionNameErr };
    const res = await query(`UPDATE ic_regions SET name=$1, country=$2 WHERE id=$3 RETURNING *`, [parsed.name, parsed.country, parsed.id]);
    if (res.rowCount === 0) return { success: false, error: 'Region not found' };
    return { success: true, data: mapICRegionRow(res.rows[0]) };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, id, name, country }, 'Error in dbUpdateICRegionAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbDeleteICRegionAction(id: string): Promise<DbActionResult<void>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const res = await query(`DELETE FROM ic_regions WHERE id=$1`, [parsedId]);
    if (res.rowCount === 0) return { success: false, error: 'Region not found' };
    return { success: true };
  } catch (error: unknown) {
    logger.error({ error, id }, 'Error in dbDeleteICRegionAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbAddICSupplierAction(
  name: string,
  code?: string | null,
  phone?: string,
  commission?: number | null,
  regionId?: string,
  email?: string,
  address?: string,
  country?: string,
  subdivision?: string,
  locality?: string,
  branchId?: string | null,
  branchSlug?: string,
  roles?: CounterpartyRole[],
  openings?: Partial<AedInrOpenings> | null,
  kind?: CounterpartyKind,
  homeManagerId?: string | null,
): Promise<DbActionResult<ICSupplier>> {
  try {
    const parsed = addSupplierSchema.parse({
      name,
      code,
      phone,
      commission,
      regionId,
      email,
      address,
      country,
      subdivision,
      locality,
      branchId,
      roles,
      kind,
      homeManagerId,
    });

    if (parsed.branchId) {
      const user = await resolveICTransferAdminUser(branchSlug);
      if (!user || user.role !== 'branch_manager' || user.branchId !== parsed.branchId) {
        return { success: false, error: 'Unauthorized' };
      }
    } else if (branchSlug) {
      const user = await resolveICTransferAdminUser(branchSlug);
      if (user?.role === 'branch_manager') {
        return { success: false, error: 'Branch managers must create branch-scoped suppliers' };
      }
    }

    const id = crypto.randomUUID();
    const partyKind = normalizeCounterpartyKind(parsed.kind);
    const nameErr = await assertCounterpartyNameAvailable(partyKind, parsed.name);
    if (nameErr) return { success: false, error: nameErr };
    const resolvedHomeManagerId =
      partyKind === 'customer' && parsed.homeManagerId?.trim() ? parsed.homeManagerId.trim() : null;
    const rolesNormalized = rolesForCounterpartyKind(partyKind, parsed.roles);
    const opening = parseAedInrOpenings(openings);
    const res = await query(
      `INSERT INTO ic_counterparties (id, name, code, phone, commission, region_id, email, address, country, subdivision, locality, branch_id, status, roles, kind, home_manager_id, opening_aed, opening_inr)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'active', $13, $14, $15, $16, $17) RETURNING *`,
      [
        id,
        parsed.name,
        parsed.code,
        parsed.phone || null,
        parsed.commission || 0,
        parsed.regionId || null,
        parsed.email || null,
        parsed.address || null,
        parsed.country?.trim() || null,
        parsed.subdivision?.trim() || null,
        parsed.locality?.trim() || null,
        parsed.branchId || null,
        rolesNormalized,
        partyKind,
        resolvedHomeManagerId,
        opening.openingAed,
        opening.openingInr,
      ],
    );
    await syncCounterpartyAedAgent({ query }, {
      counterpartyId: id,
      name: parsed.name,
      hasAgentRole: partyKind === 'customer' && rolesNormalized.includes('agent'),
    });
    await syncICSupplierFundAccount(id);
    return { success: true, data: mapICSupplierRow(res.rows[0]) };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, name, email }, 'Error in dbAddICSupplierAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbUpdateICSupplierAction(
  id: string,
  name: string,
  code?: string | null,
  phone?: string,
  commission?: number | null,
  regionId?: string,
  email?: string,
  address?: string,
  country?: string,
  subdivision?: string,
  locality?: string,
  branchSlug?: string,
  roles?: CounterpartyRole[],
  openings?: Partial<AedInrOpenings> | null,
  kind?: CounterpartyKind,
  homeManagerId?: string | null,
): Promise<DbActionResult<ICSupplier>> {
  try {
    const parsed = updateSupplierSchema.parse({
      id,
      name,
      code,
      phone,
      commission,
      regionId,
      email,
      address,
      country,
      subdivision,
      locality,
      roles,
      kind,
      homeManagerId,
    });
    const ownershipCheck = await assertSupplierMutationAllowed(parsed.id, branchSlug);
    if (ownershipCheck) return { success: false, error: ownershipCheck.error };

    const partyKind = normalizeCounterpartyKind(parsed.kind);
    const nameErr = await assertCounterpartyNameAvailable(partyKind, parsed.name, parsed.id);
    if (nameErr) return { success: false, error: nameErr };
    const resolvedHomeManagerId =
      partyKind === 'customer' && parsed.homeManagerId?.trim() ? parsed.homeManagerId.trim() : null;
    const rolesNormalized = rolesForCounterpartyKind(partyKind, parsed.roles);
    const opening = openings ? parseAedInrOpenings(openings) : null;

    const res = await query(
      opening
        ? `UPDATE ic_counterparties SET name=$1, code=$2, phone=$3, commission=$4, region_id=$5, email=$6, address=$7, country=$8, subdivision=$9, locality=$10, status=$11, roles=$12, kind=$14, home_manager_id=$15, opening_aed=$16, opening_inr=$17 WHERE id=$13 RETURNING *`
        : `UPDATE ic_counterparties SET name=$1, code=$2, phone=$3, commission=$4, region_id=$5, email=$6, address=$7, country=$8, subdivision=$9, locality=$10, status=$11, roles=$12, kind=$14, home_manager_id=$15 WHERE id=$13 RETURNING *`,
      opening
        ? [
            parsed.name,
            parsed.code,
            parsed.phone || null,
            parsed.commission || 0,
            parsed.regionId || null,
            parsed.email || null,
            parsed.address || null,
            parsed.country?.trim() || null,
            parsed.subdivision?.trim() || null,
            parsed.locality?.trim() || null,
            'active',
            rolesNormalized,
            parsed.id,
            partyKind,
            resolvedHomeManagerId,
            opening.openingAed,
            opening.openingInr,
          ]
        : [
            parsed.name,
            parsed.code,
            parsed.phone || null,
            parsed.commission || 0,
            parsed.regionId || null,
            parsed.email || null,
            parsed.address || null,
            parsed.country?.trim() || null,
            parsed.subdivision?.trim() || null,
            parsed.locality?.trim() || null,
            'active',
            rolesNormalized,
            parsed.id,
            partyKind,
            resolvedHomeManagerId,
          ],
    );
    if (res.rowCount === 0) return { success: false, error: 'Counterparty not found' };
    await syncCounterpartyAedAgent({ query }, {
      counterpartyId: parsed.id,
      name: parsed.name,
      hasAgentRole: partyKind === 'customer' && rolesNormalized.includes('agent'),
    });
    await syncICSupplierFundAccount(parsed.id);
    return { success: true, data: mapICSupplierRow(res.rows[0]) };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, id, name }, 'Error in dbUpdateICSupplierAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbDeleteICSupplierAction(id: string, branchSlug?: string): Promise<DbActionResult<void>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const ownershipCheck = await assertSupplierMutationAllowed(parsedId, branchSlug);
    if (ownershipCheck) return { success: false, error: ownershipCheck.error };

    const res = await query(`DELETE FROM ic_counterparties WHERE id=$1`, [parsedId]);
    if (res.rowCount === 0) return { success: false, error: 'Counterparty not found' };
    return { success: true };
  } catch (error: unknown) {
    logger.error({ error, id }, 'Error in dbDeleteICSupplierAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

async function loadWarehouseById(id: string): Promise<ICWarehouse | null> {
  const res = await query(`${IC_WAREHOUSE_SELECT} WHERE w.id = $1 LIMIT 1`, [id]);
  return res.rows[0] ? mapICWarehouseRow(res.rows[0]) : null;
}

async function validateWarehouseManagerIds(
  deskKind: 'warehouse' | 'branch',
  managerIds: string[] | undefined,
): Promise<string | null> {
  const ids = [...new Set((managerIds ?? []).map(id => id.trim()).filter(Boolean))];
  if (deskKind === 'branch' && ids.length === 0) {
    return 'Assign at least one manager to this branch.';
  }
  if (ids.length === 0) return null;
  const res = await query(
    `SELECT id::text AS id FROM ic_counterparties
     WHERE id = ANY($1::uuid[]) AND kind = 'manager' AND status = 'active'`,
    [ids],
  );
  if (res.rows.length !== ids.length) return 'One or more selected managers are invalid.';
  return null;
}

export async function dbAddICWarehouseAction(
  name: string,
  code?: string | null,
  phone?: string,
  commission?: number | null,
  regionId?: string,
  email?: string,
  address?: string,
  indiaState?: string,
  indiaCity?: string,
  sendDeliveryProofToCustomer: boolean = true,
  branchId?: string | null,
  openings?: Partial<WarehouseOpenings> | null,
  deskKind?: 'warehouse' | 'branch',
  managerIds?: string[],
): Promise<DbActionResult<ICWarehouse>> {
  try {
    const parsed = addWarehouseSchema.parse({
      name,
      code,
      phone,
      commission,
      regionId,
      email,
      address,
      indiaState,
      indiaCity,
      sendDeliveryProofToCustomer,
      branchId,
      deskKind,
    });
    const resolvedDesk = parsed.deskKind ?? 'warehouse';
    if (resolvedDesk === 'branch') {
      return { success: false, error: 'Add UAE branches from the Branches page, not Warehouses.' };
    }
    const mgrErr = await validateWarehouseManagerIds(resolvedDesk, managerIds);
    if (mgrErr) return { success: false, error: mgrErr };

    const whNameErr = await assertWarehouseNameAvailable(parsed.name);
    if (whNameErr) return { success: false, error: whNameErr };

    const opening = parseWarehouseOpenings(openings);
    const id = crypto.randomUUID();
    await withTransaction(async client => {
      await client.query(
        `INSERT INTO ic_warehouses (
           id, name, code, phone, commission, region_id, email, address, india_state, india_city,
           send_delivery_proof_to_customer, desk_kind, branch_id,
           opening_stock, opening_metal_g, opening_aed, opening_inr, current_stock, current_metal_g
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ($16::numeric / 100000), $14, $15, $16, ($16::numeric / 100000), $14)`,
        [
          id,
          parsed.name,
          parsed.code,
          parsed.phone || null,
          parsed.commission || 0,
          parsed.regionId || null,
          parsed.email || null,
          parsed.address || null,
          parsed.indiaState?.trim() || null,
          parsed.indiaCity?.trim() || null,
          parsed.sendDeliveryProofToCustomer ?? true,
          resolvedDesk,
          parsed.branchId || null,
          opening.openingMetalG,
          opening.openingAed,
          opening.openingInr,
        ],
      );
      if (managerIds?.length) {
        await replaceWarehouseManagers(client, id, managerIds);
      }
    });
    await syncICWarehouseFundAccount(id);
    const loaded = await loadWarehouseById(id);
    if (!loaded) return { success: false, error: 'Warehouse not found after create.' };
    return { success: true, data: loaded };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, name, email }, 'Error in dbAddICWarehouseAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbUpdateICWarehouseAction(
  id: string,
  name: string,
  code?: string | null,
  phone?: string,
  commission?: number | null,
  regionId?: string,
  email?: string,
  address?: string,
  indiaState?: string,
  indiaCity?: string,
  sendDeliveryProofToCustomer: boolean = true,
  openings?: Partial<WarehouseOpenings> | null,
  managerIds?: string[] | null,
): Promise<DbActionResult<ICWarehouse>> {
  try {
    const parsed = updateWarehouseSchema.parse({
      id,
      name,
      code,
      phone,
      commission,
      regionId,
      email,
      address,
      indiaState,
      indiaCity,
      sendDeliveryProofToCustomer,
    });
    const existing = await query<{ desk_kind: string }>(
      `SELECT desk_kind FROM ic_warehouses WHERE id = $1 LIMIT 1`,
      [parsed.id],
    );
    if (existing.rows.length === 0) return { success: false, error: 'Warehouse not found' };
    const deskKind = existing.rows[0].desk_kind === 'branch' ? 'branch' : 'warehouse';
    if (managerIds !== undefined) {
      const mgrErr = await validateWarehouseManagerIds(deskKind, managerIds ?? []);
      if (mgrErr) return { success: false, error: mgrErr };
    }

    const whNameErr = await assertWarehouseNameAvailable(parsed.name, parsed.id);
    if (whNameErr) return { success: false, error: whNameErr };

    const opening = openings ? parseWarehouseOpenings(openings) : null;
    if (opening) {
      const linkedInr = await query<{ id: string; opening_balance: string | number }>(
        `SELECT id, opening_balance FROM inr_fund_accounts
         WHERE source_type='ic_warehouse' AND source_id=$1 LIMIT 1`, [parsed.id],
      );
      if (linkedInr.rows[0] && Number(linkedInr.rows[0].opening_balance) !== opening.openingInr) {
        const hasEntries = await query(
          `SELECT 1 FROM inr_fund_vouchers
           WHERE debit_account_id=$1 OR credit_account_id=$1 LIMIT 1`, [linkedInr.rows[0].id],
        );
        if (hasEntries.rows.length) {
          return { success: false, error: 'Warehouse INR opening balance is locked after ledger entries. Post an INR adjustment instead.' };
        }
      }
    }
    const res = await query(
      opening
        ? `UPDATE ic_warehouses
           SET name=$1, code=$2, phone=$3, commission=$4, region_id=$5, email=$6, address=$7,
               india_state=$8, india_city=$9, send_delivery_proof_to_customer=$10,
               opening_stock=$12, opening_metal_g=$13, opening_aed=$14, opening_inr=$15
           WHERE id=$11 RETURNING *`
        : `UPDATE ic_warehouses
           SET name=$1, code=$2, phone=$3, commission=$4, region_id=$5, email=$6, address=$7,
               india_state=$8, india_city=$9, send_delivery_proof_to_customer=$10
           WHERE id=$11 RETURNING *`,
      opening
        ? [
            parsed.name,
            parsed.code,
            parsed.phone || null,
            parsed.commission || 0,
            parsed.regionId || null,
            parsed.email || null,
            parsed.address || null,
            parsed.indiaState?.trim() || null,
            parsed.indiaCity?.trim() || null,
            parsed.sendDeliveryProofToCustomer ?? true,
            parsed.id,
            opening.openingStock,
            opening.openingMetalG,
            opening.openingAed,
            opening.openingInr,
          ]
        : [
            parsed.name,
            parsed.code,
            parsed.phone || null,
            parsed.commission || 0,
            parsed.regionId || null,
            parsed.email || null,
            parsed.address || null,
            parsed.indiaState?.trim() || null,
            parsed.indiaCity?.trim() || null,
            parsed.sendDeliveryProofToCustomer ?? true,
            parsed.id,
          ],
    );
    if (res.rowCount === 0) return { success: false, error: 'Warehouse not found' };
    if (opening) {
      await withTransaction(async client => {
        await syncWarehouseIcStockColumn(client, parsed.id);
      });
    }
    if (managerIds !== undefined) {
      await withTransaction(async client => {
        await replaceWarehouseManagers(client, parsed.id, managerIds ?? []);
      });
    }
    await syncICWarehouseFundAccount(parsed.id);
    const loaded = await loadWarehouseById(parsed.id);
    if (!loaded) return { success: false, error: 'Warehouse not found' };
    return { success: true, data: loaded };
  } catch (error: unknown) {
    const conflict = entityCodeConflictMessage(error);
    if (conflict) return { success: false, error: conflict };
    logger.error({ error, id, name }, 'Error in dbUpdateICWarehouseAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbDeleteICWarehouseAction(id: string): Promise<DbActionResult<void>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const result = await withTransaction(async client => {
      const warehouseRes = await client.query(
        `SELECT id, opening_aed, opening_inr, opening_stock, opening_metal_g, current_stock, current_metal_g
         FROM ic_warehouses WHERE id = $1 FOR UPDATE`,
        [parsedId],
      );
      if (warehouseRes.rows.length === 0) return { error: 'Warehouse not found' };

      const activity = await client.query(
        `SELECT EXISTS (SELECT 1 FROM ic_purchases WHERE warehouse_id::text = $1::text)
          OR EXISTS (SELECT 1 FROM ic_sales WHERE warehouse_id::text = $1::text)
          OR EXISTS (SELECT 1 FROM ic_warehouse_transactions WHERE warehouse_id::text = $1::text)
          OR EXISTS (
            SELECT 1 FROM ic_fund_accounts a
            LEFT JOIN ic_fund_vouchers v
              ON (v.debit_account_id = a.id OR v.credit_account_id = a.id) AND v.status IN ('active', 'pending')
            WHERE a.source_type = 'ic_warehouse' AND a.source_id = $1::text
              AND (v.id IS NOT NULL OR a.opening_balance <> 0)
          )
          OR EXISTS (
            SELECT 1 FROM inr_fund_accounts a
            LEFT JOIN inr_fund_vouchers v
              ON (v.debit_account_id = a.id OR v.credit_account_id = a.id) AND v.status IN ('active', 'pending')
            WHERE a.source_type = 'ic_warehouse' AND a.source_id = $1::text
              AND (v.id IS NOT NULL OR a.opening_balance <> 0)
          ) AS has_entries`,
        [parsedId],
      );
      const row = warehouseRes.rows[0];
      const hasOpeningOrStock =
        Number(row.opening_aed) !== 0 || Number(row.opening_inr) !== 0 ||
        Number(row.opening_stock) !== 0 || Number(row.opening_metal_g) !== 0 ||
        Number(row.current_stock) !== 0 || Number(row.current_metal_g) !== 0;
      if (activity.rows[0]?.has_entries || hasOpeningOrStock) {
        return { error: 'Cannot delete a warehouse with associated transactions, ledger entries, or stock.' };
      }

      await client.query(
        `DELETE FROM ic_fund_accounts a
         WHERE a.source_type = 'ic_warehouse' AND a.source_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM ic_fund_vouchers v
             WHERE v.debit_account_id = a.id OR v.credit_account_id = a.id
           )`,
        [parsedId],
      );
      await client.query(
        `DELETE FROM inr_fund_accounts a
         WHERE a.source_type = 'ic_warehouse' AND a.source_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM inr_fund_vouchers v
             WHERE v.debit_account_id = a.id OR v.credit_account_id = a.id
           )`,
        [parsedId],
      );
      await client.query(`DELETE FROM ic_warehouses WHERE id = $1`, [parsedId]);
      return { error: null };
    });
    if (result.error) return { success: false, error: result.error };
    return { success: true };
  } catch (error: unknown) {
    logger.error({ error, id }, 'Error in dbDeleteICWarehouseAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbAddICRateGroupAction(
  name: string,
  country: string,
  currency: string,
  saleRate: number,
  conversionRate: number,
  createdByBranchId?: string,
  branchSlug?: string,
): Promise<DbActionResult<import('@/types').ICRateGroup>> {
  try {
    const parsed = addRateGroupSchema.parse({
      name,
      country,
      currency,
      saleRate,
      conversionRate,
      createdByBranchId,
    });

    if (parsed.createdByBranchId) {
      const user = await resolveICTransferAdminUser(branchSlug);
      if (!user || user.role !== 'branch_manager' || user.branchId !== parsed.createdByBranchId) {
        return { success: false, error: 'Unauthorized' };
      }
    }

    const id = crypto.randomUUID();
    const res = await query(
      `INSERT INTO ic_rate_groups (id, name, country, sale_rate)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [id, parsed.name, parsed.country, parsed.saleRate],
    );
    const loaded = await loadRateGroupsWithMembers([String(res.rows[0].id)]);
    return { success: true, data: loaded[0]! };
  } catch (error: unknown) {
    logger.error({ error, name, country }, 'Error in dbAddICRateGroupAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbUpdateICRateGroupAction(
  id: string, name: string, country: string, currency: string, saleRate: number, conversionRate: number
): Promise<DbActionResult<import('@/types').ICRateGroup>> {
  try {
    const parsed = updateRateGroupSchema.parse({ id, name, country, currency, saleRate, conversionRate });

    const res = await query(
      `UPDATE ic_rate_groups
       SET name = $1, country = $2, sale_rate = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING id`,
      [parsed.name, parsed.country, parsed.saleRate, parsed.id],
    );
    if (res.rowCount === 0) return { success: false, error: 'Group not found' };
    const loaded = await loadRateGroupsWithMembers([parsed.id]);
    return { success: true, data: loaded[0]! };
  } catch (error: unknown) {
    logger.error({ error, id, name }, 'Error in dbUpdateICRateGroupAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbBulkUpdateICRateGroupRatesAction(
  groupIds: string[],
  saleRate: number,
  conversionRate: number,
  pricingConfig?: import('@/types').ICRateGroupPricingConfig | null,
): Promise<DbActionResult<import('@/types').ICRateGroup[]>> {
  try {
    const parsed = bulkUpdateRateGroupPricingSchema.parse({
      groupIds,
      saleRate,
      conversionRate,
      pricingConfig: pricingConfig ?? null,
    });

    const flat = { saleRate: parsed.saleRate, conversionRate: parsed.conversionRate };
    if (parsed.pricingConfig) {
      const validationError = validatePricingConfig(parsed.pricingConfig, flat);
      if (validationError) return { success: false, error: validationError };
    }

    const normalizedConfig = parsed.pricingConfig
      ? normalizePricingConfig(parsed.pricingConfig, flat)
      : null;
    const configPayload =
      normalizedConfig &&
      !(normalizedConfig.scope === 'all_types' && normalizedConfig.kind === 'flat')
        ? JSON.stringify(normalizedConfig)
        : null;

    const res = await query(
      `UPDATE ic_rate_groups
       SET sale_rate = $1, pricing_config = $2::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($3::text[])
       RETURNING id`,
      [parsed.saleRate, configPayload, parsed.groupIds],
    );
    if (res.rowCount === 0) return { success: false, error: 'No groups were updated' };
    const ids = res.rows.map(r => String(r.id));
    const loaded = await loadRateGroupsWithMembers(ids);
    return { success: true, data: loaded };
  } catch (error: unknown) {
    logger.error({ error, groupIds }, 'Error in dbBulkUpdateICRateGroupRatesAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbUpdateICRateGroupPricingAction(
  groupId: string,
  saleRate: number,
  conversionRate: number,
  pricingConfig: import('@/types').ICRateGroupPricingConfig | null,
): Promise<DbActionResult<import('@/types').ICRateGroup>> {
  try {
    const parsed = updateRateGroupPricingSchema.parse({
      groupId,
      saleRate,
      conversionRate,
      pricingConfig,
    });

    const flat = { saleRate: parsed.saleRate, conversionRate: parsed.conversionRate };
    if (parsed.pricingConfig) {
      const validationError = validatePricingConfig(parsed.pricingConfig, flat);
      if (validationError) return { success: false, error: validationError };
    }

    const normalizedConfig = parsed.pricingConfig
      ? normalizePricingConfig(parsed.pricingConfig, flat)
      : null;
    const configPayload =
      normalizedConfig &&
      !(normalizedConfig.scope === 'all_types' && normalizedConfig.kind === 'flat')
        ? JSON.stringify(normalizedConfig)
        : null;

    const res = await query(
      `UPDATE ic_rate_groups
       SET sale_rate = $1, pricing_config = $2::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING id`,
      [parsed.saleRate, configPayload, parsed.groupId],
    );
    if (res.rowCount === 0) return { success: false, error: 'Group not found' };
    const loaded = await loadRateGroupsWithMembers([parsed.groupId]);
    return { success: true, data: loaded[0]! };
  } catch (error: unknown) {
    logger.error({ error, groupId }, 'Error in dbUpdateICRateGroupPricingAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbDeleteICRateGroupAction(id: string): Promise<DbActionResult<void>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const res = await query(`DELETE FROM ic_rate_groups WHERE id=$1`, [parsedId]);
    if (res.rowCount === 0) return { success: false, error: 'Group not found' };
    return { success: true };
  } catch (error: unknown) {
    logger.error({ error, id }, 'Error in dbDeleteICRateGroupAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbSetICRateGroupCustomersAction(groupId: string, customerIds: string[]): Promise<DbActionResult<void>> {
  try {
    const parsed = setRateGroupCustomersSchema.parse({ groupId, customerIds });
    await withTransaction(async (client) => {
      if (parsed.customerIds.length > 0) {
        const checkRes = await client.query(
          `SELECT c.counterparty_id, g.name as group_name 
           FROM ic_rate_group_counterparties c 
           JOIN ic_rate_groups g ON c.group_id = g.id
           WHERE c.counterparty_id::text = ANY($1) AND c.group_id != $2`,
          [parsed.customerIds, parsed.groupId]
        );
        if (checkRes.rows.length > 0) {
          const dup = checkRes.rows[0];
          throw new Error(`Customer is already assigned to another rate group: ${dup.group_name}`);
        }
      }

      await client.query('DELETE FROM ic_rate_group_counterparties WHERE group_id = $1', [parsed.groupId]);
      if (parsed.customerIds.length > 0) {
        await client.query(
          `INSERT INTO ic_rate_group_counterparties (group_id, counterparty_id)
           SELECT $1, unnest($2::uuid[])`,
          [parsed.groupId, parsed.customerIds]
        );
      }
    });
    return { success: true };
  } catch (err: unknown) {
    logger.error({ err, groupId, customerIds }, 'Error in dbSetICRateGroupCustomersAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

export async function dbSetICRateGroupBranchesAction(groupId: string, branchIds: string[]): Promise<DbActionResult<void>> {
  try {
    const parsed = setRateGroupBranchesSchema.parse({ groupId, branchIds });
    await withTransaction(async (client) => {
      await client.query('DELETE FROM ic_rate_group_branches WHERE group_id = $1', [parsed.groupId]);
      if (parsed.branchIds.length > 0) {
        await client.query(
          `INSERT INTO ic_rate_group_branches (group_id, branch_id)
           SELECT $1, unnest($2::text[])`,
          [parsed.groupId, parsed.branchIds],
        );
      }
    });
    return { success: true };
  } catch (err: unknown) {
    logger.error({ err, groupId, branchIds }, 'Error in dbSetICRateGroupBranchesAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

export async function dbAddICPurchaseAction(
  purchase: Omit<ICPurchase, 'id' | 'createdAt'>,
  branchSlug?: string,
): Promise<DbActionResult<ICPurchase>> {
  try {
    const parsed = addPurchaseSchema.parse(purchase);
    const normalized = resolveNormalizedPurchase(parsed);
    if (!parsed.warehouseId?.trim()) {
      return { success: false, error: 'Warehouse is required for inventory and ledger stock.' };
    }
    const [warehouseCheck, supplierCheck] = await Promise.all([
      parsed.warehouseId
        ? assertBranchManagerPurchaseWarehouse(parsed.warehouseId, branchSlug)
        : Promise.resolve(null),
      assertBranchManagerPurchaseSupplier(parsed.counterpartyId, branchSlug),
    ]);
    if (warehouseCheck) return { success: false, error: warehouseCheck.error };
    if (supplierCheck) return { success: false, error: supplierCheck.error };
    if (parsed.warehouseId && parsed.counterpartyId) {
      const scopeCheck = await assertManagerCustomerAllowedAtWarehouse({
        warehouseId: parsed.warehouseId,
        managerId: parsed.managerId,
        customerId: parsed.counterpartyId,
      });
      if (scopeCheck) return { success: false, error: scopeCheck.error };
    }
    if (
      normalized.settlementMode === 'metal' &&
      needsMetalAedAgent(normalized.metalPaymentMethod) &&
      !String(normalized.aedAgentId ?? '').trim()
    ) {
      return { success: false, error: 'Select an AED agent for metal purchases paid in AED or split.' };
    }

    await ensureHqIcFundsBranch();
    const row = await withTransaction(async (client) => {
      const party = await loadCounterpartyLink(client, String(parsed.counterpartyId));
      if (!party) throw new Error('Counterparty not found');

      let aedAgentRecordId: string | null = null;
      if (
        normalized.settlementMode === 'metal' &&
        needsMetalAedAgent(normalized.metalPaymentMethod) &&
        normalized.aedAgentId
      ) {
        aedAgentRecordId = await resolveAedAgentIdForCounterpartyWithClient(
          client,
          String(normalized.aedAgentId),
        );
      }

      const labDb = resolveLabDbValues(
        normalized.settlementMode,
        normalized.inrTotal,
        parsed,
      );

      const res = await client.query(
        `INSERT INTO ic_purchases (
           counterparty_id, manager_id, location_id, warehouse_id, unit_rate, units, payment_method, notes, aed_total, payment_status,
           settlement_mode, metal_weight_g, metal_rate_inr_per_g, metal_rate_aed_per_g, inr_total,
           metal_payment_method, aed_agent_id, split_inr_paid, split_aed_paid,
           lab_weight_g, lab_charge_inr_per_g, lab_total_inr
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'paid', $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING *`,
        [
          party.counterpartyId,
          parsed.managerId?.trim() || null,
          parsed.locationId || null,
          parsed.warehouseId || null,
          normalized.unitRate,
          normalized.units,
          normalized.settlementMode === 'metal' ? normalized.metalPaymentMethod : 'AED',
          parsed.notes || null,
          normalized.settlementMode === 'metal'
            ? needsMetalAedAgent(normalized.metalPaymentMethod)
              ? normalized.aedTotal
              : null
            : normalized.aedTotal,
          normalized.settlementMode,
          normalized.metalWeightG,
          normalized.metalRateInrPerG,
          normalized.metalRateAedPerG,
          normalized.inrTotal,
          normalized.settlementMode === 'metal' ? normalized.metalPaymentMethod : null,
          normalized.settlementMode === 'metal' ? aedAgentRecordId : null,
          normalized.settlementMode === 'metal' ? normalized.splitInrPaid ?? null : null,
          normalized.settlementMode === 'metal' ? normalized.splitAedPaid ?? null : null,
          labDb.labWeightG,
          labDb.labChargeInrPerG,
          labDb.labTotalInr,
        ],
      );

      if (parsed.warehouseId) {
        if (normalized.settlementMode === 'metal') {
          const grams = normalized.metalWeightG;
          await logWarehouseStockTransaction(
            client,
            parsed.warehouseId,
            'receive',
            grams,
            'metal_purchase',
            res.rows[0].id,
          );
          await adjustWarehouseMetalStock(client, parsed.warehouseId, grams);
        } else {
          await logWarehouseStockTransaction(
            client,
            parsed.warehouseId,
            'receive',
            normalized.units,
            'purchase',
            res.rows[0].id,
          );
        }
      }

      await syncICPurchaseFundLedger(String(res.rows[0].id), client, {
        skipWarehouseMarginRepair: true,
        isNew: true,
      });

      return res.rows[0];
    });

    return { success: true, data: mapICPurchaseRow(row) };
  } catch (err: unknown) {
    logger.error({ err, purchase }, 'Validation error in dbAddICPurchaseAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

export type AvailableMetalLot = {
  id: string;
  warehouseId: string;
  remainingG: number;
  metalWeightG: number;
  metalRateInrPerG: number;
  metalRateAedPerG: number;
  unitRate: number;
  inrTotal: number;
  aedTotal: number;
  labWeightG: number;
  labChargeInrPerG: number;
  labTotalInr: number;
  createdAt?: string;
  label: string;
};

export async function listAvailableMetalLotsAction(
  warehouseId: string,
  excludeSaleId?: string,
): Promise<AvailableMetalLot[]> {
  if (!warehouseId?.trim()) return [];
  try {
    let pinnedPurchaseId: string | null = null;
    if (excludeSaleId?.trim()) {
      const pinRes = await query(
        `SELECT metal_purchase_id FROM ic_sales WHERE id = $1`,
        [excludeSaleId.trim()],
      );
      const rawPin = pinRes.rows[0]?.metal_purchase_id;
      pinnedPurchaseId = rawPin ? String(rawPin) : null;
    }

    const res = await query(
      `SELECT p.id, p.warehouse_id, p.metal_weight_g, p.metal_rate_inr_per_g, p.metal_rate_aed_per_g,
              p.unit_rate, p.inr_total, p.aed_total, p.lab_weight_g, p.lab_charge_inr_per_g, p.lab_total_inr,
              p.created_at,
              COALESCE(sagg.sold_g, 0) AS sold_g
       FROM ic_purchases p
       LEFT JOIN (
         SELECT s.metal_purchase_id, SUM(s.metal_weight_g) AS sold_g
         FROM ic_sales s
         WHERE s.metal_purchase_id IS NOT NULL
           ${sqlExcludeVoidIcSales('s')}
           AND ($2::uuid IS NULL OR s.id <> $2::uuid)
         GROUP BY s.metal_purchase_id
       ) sagg ON sagg.metal_purchase_id = p.id
       WHERE p.warehouse_id = $1
         AND p.settlement_mode = 'metal'
       ORDER BY p.created_at DESC`,
      [warehouseId, excludeSaleId?.trim() || null],
    );

    const mapRow = (row: Record<string, unknown>): AvailableMetalLot => {
      const metalWeightG = Number(row.metal_weight_g) || 0;
      const remainingG = remainingMetalGramsOnLot(metalWeightG, [
        { metalWeightG: Number(row.sold_g) || 0, orderStatus: 'completed' },
      ]);
      const inrTotal = Number(row.inr_total) || 0;
      const storedInrRate = Number(row.metal_rate_inr_per_g) || 0;
      const metalRateInrPerG =
        storedInrRate > 0
          ? storedInrRate
          : metalWeightG > 0 && inrTotal > 0
            ? inrTotal / metalWeightG
            : 0;
      const mapped = {
        id: String(row.id),
        warehouseId: String(row.warehouse_id),
        remainingG,
        metalWeightG,
        metalRateInrPerG,
        metalRateAedPerG: Number(row.metal_rate_aed_per_g) || 0,
        unitRate: Number(row.unit_rate) || 0,
        inrTotal,
        aedTotal: Number(row.aed_total) || 0,
        labWeightG: Number(row.lab_weight_g) || 0,
        labChargeInrPerG: Number(row.lab_charge_inr_per_g) || 0,
        labTotalInr: Number(row.lab_total_inr) || 0,
        createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : undefined,
      };
      return {
        ...mapped,
        label: formatMetalLotLabel(mapped),
      };
    };

    const lots = res.rows.map(row => mapRow(row as Record<string, unknown>)).filter(
      lot => lot.remainingG > 0.0001 || (pinnedPurchaseId != null && lot.id === pinnedPurchaseId),
    );

    if (pinnedPurchaseId && !lots.some(l => l.id === pinnedPurchaseId)) {
      const pinRes = await query(
        `SELECT p.id, p.warehouse_id, p.metal_weight_g, p.metal_rate_inr_per_g, p.metal_rate_aed_per_g,
                p.unit_rate, p.inr_total, p.aed_total, p.lab_weight_g, p.lab_charge_inr_per_g, p.lab_total_inr,
                p.created_at,
                COALESCE(sagg.sold_g, 0) AS sold_g
         FROM ic_purchases p
         LEFT JOIN (
           SELECT s.metal_purchase_id, SUM(s.metal_weight_g) AS sold_g
           FROM ic_sales s
           WHERE s.metal_purchase_id IS NOT NULL
             ${sqlExcludeVoidIcSales('s')}
             AND ($2::uuid IS NULL OR s.id <> $2::uuid)
           GROUP BY s.metal_purchase_id
         ) sagg ON sagg.metal_purchase_id = p.id
         WHERE p.id = $1 AND p.settlement_mode = 'metal'`,
        [pinnedPurchaseId, excludeSaleId?.trim() || null],
      );
      if (pinRes.rows[0]) {
        lots.unshift(mapRow(pinRes.rows[0] as Record<string, unknown>));
      }
    }

    return lots;
  } catch (err) {
    logger.error({ err, warehouseId }, 'listAvailableMetalLotsAction failed');
    return [];
  }
}

export async function dbAddICSaleAction(
  sale: Omit<ICSale, 'id' | 'enteredBy' | 'enteredByName' | 'enteredByUserId'>,
  branchSlug?: string,
  options?: { forceComplete?: boolean; deferWarehouseMarginRepair?: boolean; importKey?: string },
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = addSaleSchema.parse(sale);
    const importKey = options?.importKey?.trim() || null;
    if (importKey) {
      const existingImport = await query(
        `SELECT id FROM ic_sales WHERE idempotency_key = $1 LIMIT 1`,
        [importKey],
      );
      if (existingImport.rows.length > 0) {
        return { success: false, error: 'This spreadsheet row was already imported.' };
      }
    }
    const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;

    const [salesGuard, transferSettings, userRes] = await Promise.all([
      assertICTransferSalesEnabledAction(),
      getICTransferSettingsFromDb(),
      slug ? getCurrentUserAction(slug) : getCurrentUserAction(),
    ]);
    if (!salesGuard.success) {
      return { success: false, error: salesGuard.error };
    }
    const user = userRes.success ? userRes.data : null;

    if (user?.role !== 'customer' && !parsed.warehouseId?.trim()) {
      return { success: false, error: 'Warehouse is required.' };
    }

    let salePayload = { ...parsed };
    let branchName = '';
    const portalContext = await loadBranchPortalContext(slug, null);
    if (portalContext) {
      branchName = portalContext.branchName;
    }

    if (user && slug && (user.role === 'branch_manager' || user.role === 'staff') && branchName) {
      salePayload = {
        ...salePayload,
        customerName: branchName,
      };
      if (user.role !== 'branch_manager') {
        salePayload = { ...salePayload, fulfillmentHandler: 'hq_admin' };
      }
    }

    if (!transactionTypeRequiresBank(salePayload.transactionType)) {
      salePayload = { ...salePayload, bank: undefined };
    }

    if (parsed.counterpartyId) {
      const cp = await loadCounterpartyLink({ query }, String(parsed.counterpartyId));
      if (!cp) return { success: false, error: 'Counterparty not found' };
      salePayload = {
        ...salePayload,
        counterpartyId: cp.counterpartyId,
        orderCustomerName: salePayload.orderCustomerName || cp.name,
      };
    }

    const { enteredBy, enteredByName, enteredByUserId } = user
      ? {
          enteredBy: user.email || 'system',
          enteredByName: user.name || 'System',
          enteredByUserId: user.id || 'system_id',
        }
      : await resolveEnteredByForBranch(branchSlug);
    const isMetalSale = (salePayload.settlementMode ?? parsed.settlementMode) === 'metal';
    const metalLotSale = isMetalSale
      ? normalizeMetalLotSale({
          metalPurchaseId: String(salePayload.metalPurchaseId || parsed.metalPurchaseId || ''),
          paymentMethod: salePayload.metalPaymentMethod ?? parsed.metalPaymentMethod,
          aedAgentId: salePayload.aedAgentId ?? parsed.aedAgentId,
          splitInrPaid: salePayload.splitInrPaid ?? parsed.splitInrPaid,
          splitAedPaid: salePayload.splitAedPaid ?? parsed.splitAedPaid,
          input: {
            metalWeightG: Number(salePayload.metalWeightG ?? parsed.metalWeightG),
            metalRateInrPerG: Number(salePayload.metalRateInrPerG ?? parsed.metalRateInrPerG),
            metalRateAedPerG: Number(salePayload.metalRateAedPerG ?? parsed.metalRateAedPerG),
            totalInr: Number(salePayload.inrTotal ?? parsed.inrTotal),
            totalAed: Number(salePayload.aedAmount ?? parsed.aedAmount ?? 0),
            labTotalInr: Number(salePayload.labTotalInr ?? parsed.labTotalInr ?? 0),
          },
        })
      : null;
    const instantComplete =
      isMetalSale || !transferSettings.warehouseFulfillmentEnabled || options?.forceComplete === true;
    let initialOrderStatus = instantComplete ? 'completed' : salePayload.warehouseId ? 'accepted' : 'pending';
    let fulfillmentHandler = salePayload.fulfillmentHandler === 'branch' ? 'branch' : 'hq_admin';
    const saleCreatedAt = parsed.createdAt ? new Date(parsed.createdAt) : new Date();
    const statusUpdatedBy = instantComplete ? enteredBy : null;

    if (!salePayload.warehouseId?.trim()) {
      return { success: false, error: 'Warehouse is required.' };
    }

    const saleCustomerId = String(salePayload.counterpartyId || parsed.counterpartyId || '');
    if (salePayload.warehouseId && saleCustomerId) {
      const scopeCheck = await assertManagerCustomerAllowedAtWarehouse({
        warehouseId: salePayload.warehouseId,
        managerId: salePayload.managerId || parsed.managerId,
        customerId: saleCustomerId,
      });
      if (scopeCheck) return { success: false, error: scopeCheck.error };
    }

    if (
      metalLotSale &&
      needsMetalAedAgent(metalLotSale.metalPaymentMethod) &&
      !String(metalLotSale.aedAgentId ?? '').trim()
    ) {
      return {
        success: false,
        error: 'Select an AED agent for metal sales paid in AED or split.',
      };
    }

    const normalizedBase = metalLotSale
      ? metalLotSale
      : resolveNormalizedSale({
          settlementMode: salePayload.settlementMode ?? parsed.settlementMode,
          units: salePayload.units ?? parsed.units,
          unitRate: salePayload.unitRate ?? parsed.unitRate,
          aedAmount: salePayload.aedAmount ?? parsed.aedAmount,
          aedTotal: salePayload.aedAmount ?? parsed.aedAmount,
          metalWeightG: salePayload.metalWeightG ?? parsed.metalWeightG,
          metalRateInrPerG: salePayload.metalRateInrPerG ?? parsed.metalRateInrPerG,
          metalRateAedPerG: salePayload.metalRateAedPerG ?? parsed.metalRateAedPerG,
          inrTotal: salePayload.inrTotal ?? parsed.inrTotal,
          labTotalInr: Number(salePayload.labTotalInr ?? parsed.labTotalInr ?? 0),
          serviceCharge: salePayload.serviceCharge ?? parsed.serviceCharge,
        });
    const normalized =
      options?.forceComplete && normalizedBase.settlementMode === 'cash'
        ? { ...normalizedBase, units: Number((Number(salePayload.units ?? parsed.units) || 0).toFixed(8)) }
        : normalizedBase;

    const collectedUnitsFinal = instantComplete ? normalized.units : null;

    await ensureHqIcFundsBranch();
    const row = await withTransaction(async (client) => {
      let aedAgentRecordId: string | null = metalLotSale?.aedAgentId ?? null;
      if (aedAgentRecordId && metalLotSale && needsMetalAedAgent(metalLotSale.metalPaymentMethod)) {
        aedAgentRecordId = await resolveAedAgentIdForCounterpartyWithClient(
          client,
          String(aedAgentRecordId),
        );
      }

      const saleLabDb = resolveLabDbValues(
        normalized.settlementMode,
        normalized.inrTotal,
        parsed,
      );

      const res = await client.query(
        `INSERT INTO ic_sales (
          customer_name, order_customer_name, counterparty_id, manager_id,
          warehouse_id, transaction_type, units, unit_rate, aed_amount,
          entered_by, entered_by_name, entered_by_user_id, address, image_url, service_charge, order_status, priority, bank, fulfillment_handler,
          collected_units, status_updated_at, status_updated_by,
          settlement_mode, metal_weight_g, metal_rate_inr_per_g, metal_rate_aed_per_g, inr_total,
          metal_purchase_id, metal_payment_method, aed_agent_id, split_inr_paid, split_aed_paid,
          lab_weight_g, lab_charge_inr_per_g, lab_total_inr, notes, created_at, idempotency_key
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38) RETURNING *`,
        [
          salePayload.customerName,
          salePayload.orderCustomerName || null,
          salePayload.counterpartyId || parsed.counterpartyId || null,
          salePayload.managerId || parsed.managerId || null,
          salePayload.warehouseId || null,
          normalized.settlementMode === 'metal' ? null : salePayload.transactionType || null,
          normalized.units,
          normalized.unitRate,
          normalized.aedAmount,
          enteredBy,
          enteredByName,
          enteredByUserId,
          salePayload.address || null,
          salePayload.imageUrl || null,
          salePayload.serviceCharge || 0.0,
          initialOrderStatus,
          salePayload.priority || 'Normal',
          salePayload.bank || null,
          fulfillmentHandler,
          collectedUnitsFinal,
          instantComplete ? saleCreatedAt : null,
          statusUpdatedBy,
          normalized.settlementMode,
          normalized.metalWeightG,
          normalized.metalRateInrPerG,
          normalized.metalRateAedPerG,
          normalized.inrTotal,
          metalLotSale?.metalPurchaseId ?? null,
          metalLotSale?.metalPaymentMethod ?? null,
          aedAgentRecordId,
          metalLotSale?.splitInrPaid ?? null,
          metalLotSale?.splitAedPaid ?? null,
          saleLabDb.labWeightG,
          saleLabDb.labChargeInrPerG,
          saleLabDb.labTotalInr,
          salePayload.notes?.trim() || parsed.notes?.trim() || null,
          saleCreatedAt,
          importKey,
        ],
      );

      if (metalLotSale && salePayload.warehouseId) {
        const lotId = metalLotSale.metalPurchaseId;
        const newSaleId = String(res.rows[0].id);
        const lotRes = await client.query(
          `SELECT p.warehouse_id, p.metal_weight_g,
             COALESCE(p.metal_weight_g, 0) - COALESCE((
               SELECT SUM(s.metal_weight_g)
               FROM ic_sales s
               WHERE s.metal_purchase_id = $1
                 AND s.id <> $2::uuid
                 ${sqlExcludeVoidIcSales('s')}
             ), 0) AS remaining_g
           FROM ic_purchases p WHERE p.id = $1 LIMIT 1 FOR UPDATE OF p`,
          [lotId, newSaleId],
        );
        if (lotRes.rows.length === 0) throw new Error('Metal purchase not found.');
        const lot = lotRes.rows[0];
        if (String(lot.warehouse_id) !== String(salePayload.warehouseId)) {
          throw new Error('Metal purchase is not in the selected warehouse.');
        }
        const remaining = Number(lot.remaining_g) || 0;
        const sellG = metalLotSale.metalWeightG;
        if (sellG - remaining > 0.0001) {
          throw new Error('Not enough metal remaining on this purchase.');
        }
        if (!isFullRemainingSell(sellG, remaining)) {
          throw new Error('This draft sells the full remaining lot only.');
        }
        await applyMetalSaleStock(client, salePayload.warehouseId, newSaleId, sellG, metalLotSale.units);
      } else if (instantComplete && salePayload.warehouseId && normalized.units > 0) {
        await logWarehouseStockTransaction(
          client,
          salePayload.warehouseId,
          'clear',
          normalized.units,
          'sale',
          res.rows[0].id,
        );
      }

      await syncICSaleFundLedger(String(res.rows[0].id), client, {
        deferWarehouseMarginRepair: options?.deferWarehouseMarginRepair === true,
        onlyCurrentSaleMargin: options?.deferWarehouseMarginRepair !== true,
        isNew: true,
      });

      return res.rows[0];
    });

  return { success: true, data: mapICSaleRow(row) };
  } catch (err: unknown) {
    if (options?.importKey && typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      return { success: false, error: 'This spreadsheet row was already imported.' };
    }
    logger.error({ err, sale }, 'Error in dbAddICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Database error' };
  }
}

export async function dbUpdateICPurchaseAction(
  id: string,
  updates: Partial<Omit<ICPurchase, 'id' | 'createdAt'>>,
  branchSlug?: string,
): Promise<DbActionResult<ICPurchase>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const existingRes = await query(`SELECT * FROM ic_purchases WHERE id = $1 LIMIT 1`, [parsedId]);
    if (existingRes.rows.length === 0) return { success: false, error: 'Purchase not found' };
    const existingRow = existingRes.rows[0];

    const parsedUpdates = updatePurchaseSchema.parse(updates);
    delete (parsedUpdates as { paymentStatus?: string }).paymentStatus;

    const modifyCheck = await assertBranchManagerCanModifyPurchase(parsedId, branchSlug);
    if (modifyCheck) return { success: false, error: modifyCheck.error };

    if (parsedUpdates.warehouseId) {
      const warehouseCheck = await assertBranchManagerPurchaseWarehouse(
        parsedUpdates.warehouseId,
        branchSlug,
      );
      if (warehouseCheck) return { success: false, error: warehouseCheck.error };
    }

    if (parsedUpdates.counterpartyId ?? parsedUpdates.supplierId) {
      const cpId = String(parsedUpdates.counterpartyId ?? parsedUpdates.supplierId);
      const supplierCheck = await assertBranchManagerPurchaseSupplier(cpId, branchSlug);
      if (supplierCheck) return { success: false, error: supplierCheck.error };
      const party = await loadCounterpartyLink({ query }, cpId);
      if (!party) return { success: false, error: 'Counterparty not found' };
      parsedUpdates.counterpartyId = party.counterpartyId;
    }

    const mergedForm = {
      settlementMode: parsedUpdates.settlementMode ?? existingRow.settlement_mode,
      units: parsedUpdates.units ?? Number(existingRow.units),
      unitRate: parsedUpdates.unitRate ?? Number(existingRow.unit_rate),
      aedTotal:
        parsedUpdates.aedTotal ??
        (existingRow.aed_total != null ? Number(existingRow.aed_total) : null),
      metalWeightG:
        parsedUpdates.metalWeightG ??
        (existingRow.metal_weight_g != null ? Number(existingRow.metal_weight_g) : undefined),
      metalRateInrPerG:
        parsedUpdates.metalRateInrPerG ??
        (existingRow.metal_rate_inr_per_g != null ? Number(existingRow.metal_rate_inr_per_g) : undefined),
      metalRateAedPerG:
        parsedUpdates.metalRateAedPerG ??
        (existingRow.metal_rate_aed_per_g != null ? Number(existingRow.metal_rate_aed_per_g) : undefined),
      inrTotal:
        parsedUpdates.inrTotal ??
        (existingRow.inr_total != null ? Number(existingRow.inr_total) : undefined),
      metalPaymentMethod:
        parsedUpdates.metalPaymentMethod ?? existingRow.metal_payment_method ?? 'CASH',
      aedAgentId: parsedUpdates.aedAgentId ?? existingRow.aed_agent_id ?? null,
      splitInrPaid:
        parsedUpdates.splitInrPaid ??
        (existingRow.split_inr_paid != null ? Number(existingRow.split_inr_paid) : null),
      splitAedPaid:
        parsedUpdates.splitAedPaid ??
        (existingRow.split_aed_paid != null ? Number(existingRow.split_aed_paid) : null),
      labTotalInr:
        parsedUpdates.labTotalInr ??
        (existingRow.lab_total_inr != null ? Number(existingRow.lab_total_inr) : 0),
      labWeightG:
        parsedUpdates.labWeightG ??
        (existingRow.lab_weight_g != null ? Number(existingRow.lab_weight_g) : undefined),
      labChargeInrPerG:
        parsedUpdates.labChargeInrPerG ??
        (existingRow.lab_charge_inr_per_g != null
          ? Number(existingRow.lab_charge_inr_per_g)
          : undefined),
    };

    const normalized = resolveNormalizedPurchase(mergedForm, existingRow.settlement_mode);
    if (
      normalized.settlementMode === 'metal' &&
      needsMetalAedAgent(normalized.metalPaymentMethod) &&
      !String(normalized.aedAgentId ?? '').trim()
    ) {
      return { success: false, error: 'Select an AED agent for metal purchases paid in AED or split.' };
    }

    const dbUpdates: Record<string, unknown> = {
      ...parsedUpdates,
      settlementMode: normalized.settlementMode,
      units: normalized.units,
      unitRate: normalized.unitRate,
      aedTotal: normalized.aedTotal,
      inrTotal: normalized.inrTotal,
      metalWeightG: normalized.metalWeightG,
      metalRateInrPerG: normalized.metalRateInrPerG,
      metalRateAedPerG: normalized.metalRateAedPerG,
    };
    if (normalized.settlementMode === 'metal') {
      dbUpdates.metalPaymentMethod = normalized.metalPaymentMethod;
      dbUpdates.aedAgentId = needsMetalAedAgent(normalized.metalPaymentMethod)
        ? normalized.aedAgentId
        : null;
      dbUpdates.splitInrPaid = normalized.splitInrPaid ?? null;
      dbUpdates.splitAedPaid = normalized.splitAedPaid ?? null;
    }

    const keys = Object.keys(dbUpdates).filter(k => (dbUpdates as Record<string, unknown>)[k] !== undefined);
    if (keys.length === 0) return { success: false, error: 'No fields to update' };

    const finalWarehouseId =
      (parsedUpdates.warehouseId as string | undefined) ??
      (existingRow.warehouse_id ? String(existingRow.warehouse_id) : undefined);
    const finalCounterpartyId = String(
      parsedUpdates.counterpartyId ?? existingRow.counterparty_id ?? '',
    );
    const finalManagerId =
      parsedUpdates.managerId !== undefined
        ? parsedUpdates.managerId
        : existingRow.manager_id
          ? String(existingRow.manager_id)
          : null;
    if (finalWarehouseId && finalCounterpartyId) {
      const scopeCheck = await assertManagerCustomerAllowedAtWarehouse({
        warehouseId: finalWarehouseId,
        managerId: finalManagerId,
        customerId: finalCounterpartyId,
      });
      if (scopeCheck) return { success: false, error: scopeCheck.error };
    }

    const oldWarehouseId = existingRow.warehouse_id ? String(existingRow.warehouse_id) : null;
    const oldUnits = Number(existingRow.units) || 0;
    const newWarehouseId = (dbUpdates.warehouseId as string | undefined) ?? oldWarehouseId;
    const newUnits = normalized.units;
    const isMetalPurchase = normalized.settlementMode === 'metal';
    const oldGrams = Number(existingRow.metal_weight_g) || 0;
    const newGrams = isMetalPurchase ? Number(normalized.metalWeightG) || 0 : 0;
    const canSkipMarginRepair =
      normalized.settlementMode === 'cash' &&
      existingRow.settlement_mode !== 'metal' &&
      oldWarehouseId === (newWarehouseId ?? null) &&
      oldUnits === normalized.units &&
      Number(existingRow.unit_rate) === normalized.unitRate &&
      Number(existingRow.aed_total) === normalized.aedTotal;

    await ensureHqIcFundsBranch();
    const res = await withTransaction(async (client) => {
      const setClauses: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      for (const key of keys) {
        const dbKey = PURCHASE_COLUMNS[key];
        if (!dbKey) continue;
        setClauses.push(`${dbKey} = $${idx}`);
        let val = (dbUpdates as Record<string, unknown>)[key];
        if (key.endsWith('Id') && val === '') val = null;
        if (key === 'aedAgentId' && val) {
          val = await resolveAedAgentIdForCounterpartyWithClient(client, String(val));
        }
        values.push(val);
        idx++;
      }
      if (setClauses.length === 0) throw new Error('No valid fields to update');
      values.push(parsedId);

      const updateRes = await client.query(
        `UPDATE ic_purchases SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING *`,
        values,
      );
      if (updateRes.rows.length === 0) throw new Error('Purchase not found');

      if (isMetalPurchase) {
        if (oldWarehouseId && oldGrams) {
          await adjustWarehouseMetalStock(client, oldWarehouseId, -oldGrams);
        }
        if (newWarehouseId && newGrams) {
          await adjustWarehouseMetalStock(client, newWarehouseId, newGrams);
        }
      }

      await syncICPurchaseFundLedger(parsedId, client, { skipWarehouseMarginRepair: canSkipMarginRepair });

      return updateRes.rows[0];
    });

    return { success: true, data: mapICPurchaseRow(res) };
  } catch (err: unknown) {
    logger.error({ err, id, updates }, 'Error in dbUpdateICPurchaseAction');
    return { success: false, error: err instanceof Error ? err.message : 'Database error' };
  }
}

export async function dbBulkImportICSalesAction(
  sales: Array<{
    rowNumber: number;
    importKey: string;
    sale: Omit<ICSale, 'id' | 'enteredBy' | 'enteredByName' | 'enteredByUserId'>;
  }>,
  branchSlug?: string,
): Promise<DbActionResult<{
  imported: number;
  importedRows: number[];
  failures: Array<{ rowNumber: number; error: string }>;
}>> {
  if (!Array.isArray(sales) || sales.length === 0) {
    return { success: false, error: 'No valid sales were supplied.' };
  }
  if (sales.length > 500) {
    return { success: false, error: 'Import is limited to 500 sales at a time.' };
  }

  const ordered = sales
    .sort((a, b) =>
      new Date(a.sale.createdAt || 0).getTime() - new Date(b.sale.createdAt || 0).getTime()
      || a.rowNumber - b.rowNumber,
    );
  const failures: Array<{ rowNumber: number; error: string }> = [];
  const importedRows: number[] = [];
  const touchedWarehouses = new Set<string>();
  let imported = 0;

  for (const item of ordered) {
    const result = await dbAddICSaleAction(item.sale, branchSlug, {
      forceComplete: true,
      deferWarehouseMarginRepair: true,
      importKey: item.importKey,
    });
    if (!result.success || !result.data) {
      failures.push({ rowNumber: item.rowNumber, error: result.error || 'Sale could not be imported.' });
      continue;
    }
    imported += 1;
    importedRows.push(item.rowNumber);
    if (result.data.warehouseId) touchedWarehouses.add(result.data.warehouseId);
  }

  for (const warehouseId of touchedWarehouses) {
    try {
      await repairICSaleMarginsForWarehouse(warehouseId);
    } catch (error) {
      failures.push({
        rowNumber: 0,
        error: `Sales were inserted, but warehouse ${warehouseId} margin ledgers could not be rebuilt: ${error instanceof Error ? error.message : 'Unknown error'}`,
      });
    }
  }

  return { success: true, data: { imported, importedRows, failures } };
}

export async function dbUpdateICSaleAction(
  id: string,
  updates: Partial<Omit<ICSale, 'id' | 'createdAt'>>
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const existing = await fetchICSaleById(parsedId);
    if (!existing) return { success: false, error: 'Sale not found' };
    if (isBranchHandledSale(existing) && updates.fulfillmentHandler !== 'hq_admin') {
      return {
        success: false,
        error: 'This order is managed by the branch. Admin has view-only access.',
      };
    }

    const existingRes = await query(`SELECT * FROM ic_sales WHERE id = $1 LIMIT 1`, [parsedId]);
    const existingRow = existingRes.rows[0];

    const parsedUpdates = updateSaleSchema.parse(updates);
    const mergedForm = {
      settlementMode: parsedUpdates.settlementMode ?? existingRow.settlement_mode,
      units: parsedUpdates.units ?? Number(existingRow.units),
      unitRate: parsedUpdates.unitRate ?? Number(existingRow.unit_rate),
      aedAmount:
        parsedUpdates.aedAmount ??
        (existingRow.aed_amount != null ? Number(existingRow.aed_amount) : null),
      metalWeightG:
        parsedUpdates.metalWeightG ??
        (existingRow.metal_weight_g != null ? Number(existingRow.metal_weight_g) : undefined),
      metalRateInrPerG:
        parsedUpdates.metalRateInrPerG ??
        (existingRow.metal_rate_inr_per_g != null ? Number(existingRow.metal_rate_inr_per_g) : undefined),
      metalRateAedPerG:
        parsedUpdates.metalRateAedPerG ??
        (existingRow.metal_rate_aed_per_g != null ? Number(existingRow.metal_rate_aed_per_g) : undefined),
      inrTotal:
        parsedUpdates.inrTotal ??
        (existingRow.inr_total != null ? Number(existingRow.inr_total) : undefined),
      labTotalInr:
        parsedUpdates.labTotalInr ??
        (existingRow.lab_total_inr != null ? Number(existingRow.lab_total_inr) : 0),
      serviceCharge:
        parsedUpdates.serviceCharge ??
        (existingRow.service_charge != null ? Number(existingRow.service_charge) : 0),
    };
    const isMetalSale = (mergedForm.settlementMode ?? existingRow.settlement_mode) === 'metal';
    const metalLotSale = isMetalSale
      ? normalizeMetalLotSale({
          metalPurchaseId: String(
            parsedUpdates.metalPurchaseId ?? existingRow.metal_purchase_id ?? '',
          ),
          paymentMethod: parsedUpdates.metalPaymentMethod ?? existingRow.metal_payment_method,
          aedAgentId: parsedUpdates.aedAgentId ?? existingRow.aed_agent_id,
          splitInrPaid:
            parsedUpdates.splitInrPaid ??
            (existingRow.split_inr_paid != null ? Number(existingRow.split_inr_paid) : null),
          splitAedPaid:
            parsedUpdates.splitAedPaid ??
            (existingRow.split_aed_paid != null ? Number(existingRow.split_aed_paid) : null),
          input: {
            metalWeightG: Number(mergedForm.metalWeightG),
            metalRateInrPerG: Number(mergedForm.metalRateInrPerG),
            metalRateAedPerG: Number(mergedForm.metalRateAedPerG),
            totalInr: Number(mergedForm.inrTotal),
            totalAed: Number(mergedForm.aedAmount),
            labTotalInr: Number(
              parsedUpdates.labTotalInr ??
                (existingRow.lab_total_inr != null ? Number(existingRow.lab_total_inr) : 0),
            ),
          },
        })
      : null;
    const normalized = metalLotSale ?? resolveNormalizedSale(mergedForm, existingRow.settlement_mode);

    if (
      normalized.settlementMode === 'metal' &&
      needsMetalAedAgent(metalLotSale?.metalPaymentMethod ?? existingRow.metal_payment_method) &&
      !String(metalLotSale?.aedAgentId ?? existingRow.aed_agent_id ?? '').trim()
    ) {
      return {
        success: false,
        error: 'Select an AED agent for metal sales paid in AED or split.',
      };
    }

    const dbUpdates: Record<string, unknown> = {
      ...parsedUpdates,
      settlementMode: normalized.settlementMode,
      units: normalized.units,
      unitRate: normalized.unitRate,
      aedAmount: normalized.aedAmount,
      inrTotal: normalized.inrTotal,
      metalWeightG: normalized.metalWeightG,
      metalRateInrPerG: normalized.metalRateInrPerG,
      metalRateAedPerG: normalized.metalRateAedPerG,
    };
    if (metalLotSale) {
      dbUpdates.metalPurchaseId = metalLotSale.metalPurchaseId;
      dbUpdates.metalPaymentMethod = metalLotSale.metalPaymentMethod;
      dbUpdates.aedAgentId = metalLotSale.aedAgentId;
      dbUpdates.splitInrPaid = metalLotSale.splitInrPaid ?? null;
      dbUpdates.splitAedPaid = metalLotSale.splitAedPaid ?? null;
      dbUpdates.collectedUnits = metalLotSale.units;
      const labDb = resolveLabDbValues('metal', normalized.inrTotal, {
        labWeightG: parsedUpdates.labWeightG ?? existingRow.lab_weight_g,
        labChargeInrPerG: parsedUpdates.labChargeInrPerG ?? existingRow.lab_charge_inr_per_g,
        labTotalInr: parsedUpdates.labTotalInr ?? existingRow.lab_total_inr,
      });
      dbUpdates.labWeightG = labDb.labWeightG;
      dbUpdates.labChargeInrPerG = labDb.labChargeInrPerG;
      dbUpdates.labTotalInr = labDb.labTotalInr;
    }

    const keys = Object.keys(dbUpdates).filter(k => (dbUpdates as Record<string, unknown>)[k] !== undefined);
    if (keys.length === 0) return { success: false, error: 'No fields to update' };

    await ensureHqIcFundsBranch();
    const row = await withTransaction(async (client) => {
      const setClauses: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      for (const key of keys) {
        const dbKey = SALE_COLUMNS[key];
        if (!dbKey) continue;
        setClauses.push(`${dbKey} = $${idx}`);
        let val = (dbUpdates as Record<string, unknown>)[key];
        if (key.endsWith('Id') && val === '') val = null;
        if (key === 'aedAgentId' && val) {
          val = await resolveAedAgentIdForCounterpartyWithClient(client, String(val));
        }
        values.push(val);
        idx++;
      }
      if (setClauses.length === 0) throw new Error('No valid fields to update');
      setClauses.push('status_updated_at = CURRENT_TIMESTAMP');
      values.push(parsedId);

      const updateRes = await client.query(
        `UPDATE ic_sales SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING *`,
        values,
      );
      if (updateRes.rows.length === 0) throw new Error('Sale not found');

      if (metalLotSale && existingRow.order_status === 'completed') {
        await reverseMetalSaleStock(client, existingRow);
        const warehouseId = String(
          parsedUpdates.warehouseId ?? existingRow.warehouse_id ?? '',
        );
        if (warehouseId) {
          await applyMetalSaleStock(
            client,
            warehouseId,
            parsedId,
            metalLotSale.metalWeightG,
            metalLotSale.units,
          );
        }
      }

      const saleIsCompleted = String(updateRes.rows[0].order_status || '') === 'completed';
      await syncICSaleFundLedger(parsedId, client, {
        onlyCurrentSaleMargin: saleIsCompleted,
        repairWarehouseMarginsOnVoid:
          existingRow.order_status === 'completed' && !saleIsCompleted,
      });

      return updateRes.rows[0];
    });

    return { success: true, data: mapICSaleRow(row) };
  } catch (err: unknown) {
    logger.error({ err, id, updates }, 'Error in dbUpdateICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Database error' };
  }
}

export async function dbDeleteICPurchaseAction(id: string): Promise<DbActionResult<null>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const preCheck = await query(
      `SELECT p.warehouse_id, p.units, p.settlement_mode, p.metal_weight_g, p.created_at,
              EXISTS (SELECT 1 FROM ic_sales s WHERE s.metal_purchase_id = p.id) AS has_linked_sales
       FROM ic_purchases p WHERE p.id = $1`,
      [parsedId],
    );
    if (preCheck.rows.length === 0) {
      return { success: false, error: 'Purchase not found' };
    }
    const { warehouse_id, settlement_mode, metal_weight_g } = preCheck.rows[0];

    if (preCheck.rows[0].has_linked_sales) {
      return { success: false, error: 'Cannot delete a metal purchase that already has sales.' };
    }

    await ensureHqIcFundsBranch();
    await withTransaction(async (client) => {
      await removeICPurchaseFundLedger(parsedId, client);
      await client.query(
        `DELETE FROM ic_warehouse_transactions
         WHERE reference_id = $1 AND reference_type IN ('purchase', 'metal_purchase')`,
        [parsedId],
      );

      if (warehouse_id && settlement_mode === 'metal') {
        await adjustWarehouseMetalStock(client, warehouse_id, -(Number(metal_weight_g) || 0));
      }

      await client.query('DELETE FROM ic_purchases WHERE id = $1', [parsedId]);

      if (warehouse_id && settlement_mode !== 'metal') {
        const laterSales = await client.query(
          `SELECT EXISTS (
             SELECT 1 FROM ic_sales
             WHERE warehouse_id = $1
               AND order_status = 'completed'
               AND COALESCE(settlement_mode, 'cash') <> 'metal'
               AND created_at >= $2
           ) AS has_later_sales`,
          [warehouse_id, preCheck.rows[0].created_at],
        );
        if (laterSales.rows[0]?.has_later_sales) {
          await repairICSaleMarginsForWarehouse(String(warehouse_id), client);
        }
      }
    });
    return { success: true, data: null };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Error in dbDeleteICPurchaseAction');
    return { success: false, error: err instanceof Error ? err.message : 'Database error' };
  }
}

export async function dbDeleteICSaleAction(id: string): Promise<DbActionResult<null>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const [saleRes, transferSettings] = await Promise.all([
      query(`SELECT * FROM ic_sales WHERE id = $1 LIMIT 1`, [parsedId]),
      getICTransferSettingsFromDb(),
    ]);
    if (saleRes.rows.length === 0) {
      return { success: false, error: 'Sale not found' };
    }
    const saleRow = saleRes.rows[0];
    if (saleRow.fulfillment_handler === 'branch') {
      return { success: false, error: 'Branch-managed orders must be deleted by the branch manager' };
    }
    const isMetalSale = saleRow.settlement_mode === 'metal';
    if (
      !isMetalSale &&
      saleRow.order_status === 'completed' &&
      transferSettings.warehouseFulfillmentEnabled
    ) {
      return { success: false, error: 'Completed orders cannot be deleted' };
    }

    await ensureHqIcFundsBranch();
    await withTransaction(async (client) => {
      await removeICSaleFundLedger(parsedId, client);
      await client.query(
        `DELETE FROM ic_warehouse_transactions
         WHERE reference_id = $1
           AND reference_type IN ('sale', 'metal_sale', 'metal_sale_inr_units')`,
        [parsedId],
      );
      if (isMetalSale) {
        await reverseMetalSaleStock(client, saleRow);
      }
      await client.query('DELETE FROM ic_sales WHERE id = $1', [parsedId]);

      const warehouseId = saleRow.warehouse_id ? String(saleRow.warehouse_id) : null;
      const wasCompleted = saleRow.order_status === 'completed';
      if (warehouseId && wasCompleted) {
        const saleAt = saleRow.created_at;
        const laterSales = await client.query(
          `SELECT EXISTS (
             SELECT 1 FROM ic_sales
             WHERE warehouse_id = $1
               AND order_status = 'completed'
               AND COALESCE(settlement_mode, 'cash') <> 'metal'
               AND created_at >= $2
           ) AS has_later_sales`,
          [warehouseId, saleAt],
        );
        if (laterSales.rows[0]?.has_later_sales) {
          await repairICSaleMarginsForWarehouse(warehouseId, client);
        }
      }
    });
    return { success: true, data: null };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Error in dbDeleteICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Database error' };
  }
}

async function loadICPurchaseRowById(id: string): Promise<ICPurchase | null> {
  const res = await query(`${IC_PURCHASE_ROW_SELECT} WHERE p.id = $1 LIMIT 1`, [id]);
  if (res.rows.length === 0) return null;
  return mapICPurchaseRow(res.rows[0]);
}

async function loadICSaleRowById(id: string): Promise<ICSale | null> {
  const res = await query(`${IC_SALE_ROW_SELECT} WHERE s.id = $1 LIMIT 1`, [id]);
  if (res.rows.length === 0) return null;
  return mapICSaleRow(res.rows[0]);
}

async function fetchICSaleById(id: string): Promise<ICSale | null> {
  return loadICSaleRowById(id);
}

async function assertAdminCanModifySale(id: string): Promise<{ sale: ICSale } | { error: string }> {
  const sale = await fetchICSaleById(id);
  if (!sale) return { error: 'Order not found' };
  if (isBranchHandledSale(sale)) {
    return { error: 'This order is managed by the branch. Admin has view-only access.' };
  }
  return { sale };
}

async function assertBranchManagerHandlesSale(
  saleId: string,
  branchSlug?: string,
): Promise<
  { sale: ICSale; updatedBy: string; branchId: string; branchName: string } | { error: string }
> {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
  const user = userRes.success ? userRes.data : null;

  if (!user || user.role !== 'branch_manager') {
    return { error: 'Only branch managers can perform this action' };
  }

  let branchId: string;
  let branchName: string;

  if (slug) {
    const branchRes = await query(
      `SELECT id, name FROM branches WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    if (user.branchId && branchRes.rows[0].id !== user.branchId) {
      return { error: 'You are not authorized for this branch' };
    }
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else if (user.branchId) {
    const branchRes = await query(`SELECT id, name FROM branches WHERE id = $1 LIMIT 1`, [user.branchId]);
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else {
    return { error: 'Branch not found' };
  }

  const sale = await fetchICSaleById(saleId);
  if (!sale) return { error: 'Order not found' };
  if (!isBranchHandledSale(sale)) {
    return { error: 'This action is only for branch-managed orders' };
  }

  const custRes = await query(`SELECT id FROM ic_counterparties WHERE branch_id = $1`, [branchId]);
  const branchCustomerIds = new Set(custRes.rows.map(r => String((r as { id: string }).id)));

  if (!saleBelongsToBranchPortal(sale, branchName, branchCustomerIds)) {
    return { error: 'You can only manage orders for your branch' };
  }

  return {
    sale,
    updatedBy: user.email || user.name || 'branch',
    branchId,
    branchName,
  };
}

async function assertBranchManagerCanReviewCustomerOrder(
  saleId: string,
  branchSlug?: string,
): Promise<
  { sale: ICSale; updatedBy: string; branchId: string; branchName: string } | { error: string }
> {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
  const user = userRes.success ? userRes.data : null;

  if (!user || user.role !== 'branch_manager') {
    return { error: 'Only branch managers can review customer orders' };
  }

  let branchId: string;
  let branchName: string;

  if (slug) {
    const branchRes = await query(
      `SELECT id, name FROM branches WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    if (user.branchId && branchRes.rows[0].id !== user.branchId) {
      return { error: 'You are not authorized for this branch' };
    }
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else if (user.branchId) {
    const branchRes = await query(`SELECT id, name FROM branches WHERE id = $1 LIMIT 1`, [user.branchId]);
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else {
    return { error: 'Branch not found' };
  }

  const sale = await fetchICSaleById(saleId);
  if (!sale) return { error: 'Order not found' };
  if (!sale.orderCustomerId) {
    return { error: 'Only customer orders require branch review' };
  }
  if (normalizeOrderStatus(sale.orderStatus) !== 'pending_branch_review') {
    return { error: 'Order is not awaiting branch review' };
  }

  const custRes = await query(`SELECT id FROM ic_counterparties WHERE branch_id = $1`, [branchId]);
  const branchCustomerIds = new Set(custRes.rows.map(r => String((r as { id: string }).id)));

  if (!saleBelongsToBranchPortal(sale, branchName, branchCustomerIds)) {
    return { error: 'You can only review orders for your branch customers' };
  }

  return {
    sale,
    updatedBy: user.email || user.name || 'branch',
    branchId,
    branchName,
  };
}

async function blockWarehouseWorkflowWhenDisabled(): Promise<{ success: false; error: string } | null> {
  const guard = await assertWarehouseFulfillmentWorkflowAction();
  if (!guard.success) return { success: false, error: guard.error ?? 'Workflow disabled' };
  return null;
}

/** Branch manager accepts a customer order and routes it to admin or branch fulfillment. */
export async function branchReviewAcceptICSaleAction(
  id: string,
  handler: 'hq_admin' | 'branch',
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const blocked = await blockWarehouseWorkflowWhenDisabled();
    if (blocked) return blocked;
    const parsed = z
      .object({
        id: z.string().min(1),
        handler: z.enum(['hq_admin', 'branch']),
      })
      .parse({ id, handler });
    const auth = await assertBranchManagerCanReviewCustomerOrder(parsed.id, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'pending',
           fulfillment_handler = $1,
           rejection_remarks = NULL,
           warehouse_id = NULL,
           delivery_agent_id = NULL,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $3 AND order_status = 'pending_branch_review'
       RETURNING id`,
      [parsed.handler, auth.updatedBy, parsed.id],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or no longer awaiting review' };
    }
    const updated = await fetchICSaleById(parsed.id);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id, handler }, 'Validation error in branchReviewAcceptICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager rejects a customer order before it enters fulfillment. */
export async function branchReviewRejectICSaleAction(
  id: string,
  remarks: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z
      .object({
        id: z.string().min(1),
        remarks: z.string().min(1),
      })
      .parse({ id, remarks });
    const auth = await assertBranchManagerCanReviewCustomerOrder(parsed.id, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'branch_rejected',
           rejection_remarks = $1,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $3 AND order_status = 'pending_branch_review'
       RETURNING id`,
      [parsed.remarks, auth.updatedBy, parsed.id],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or no longer awaiting review' };
    }
    const updated = await fetchICSaleById(parsed.id);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id, remarks }, 'Validation error in branchReviewRejectICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

async function assertBranchWarehouseForBranch(
  warehouseId: string,
  branchId: string,
): Promise<{ error: string } | null> {
  const whRes = await query(
    `SELECT branch_id FROM ic_warehouses WHERE id = $1 LIMIT 1`,
    [warehouseId],
  );
  if (whRes.rows.length === 0) return { error: 'Warehouse not found' };
  if (String(whRes.rows[0].branch_id) !== String(branchId)) {
    return { error: 'Warehouse must belong to your branch' };
  }
  return null;
}

async function assertSupplierMutationAllowed(
  counterpartyId: string,
  branchSlug?: string,
): Promise<{ error: string } | null> {
  const res = await query(`SELECT branch_id FROM ic_counterparties WHERE id = $1 LIMIT 1`, [counterpartyId]);
  if (res.rows.length === 0) return { error: 'Counterparty not found' };

  const supplierBranchId = res.rows[0].branch_id ? String(res.rows[0].branch_id) : null;
  const user = await resolveICTransferAdminUser(branchSlug);

  if (!user) return { error: 'Unauthorized' };

  if (user.role === 'admin') {
    return null;
  }

  if (user.role === 'branch_manager') {
    if (supplierBranchId && user.branchId === supplierBranchId) {
      return null;
    }
    return { error: 'Unauthorized' };
  }

  const { resolveHqBranchIds, isHqLedgerBranchId, canMutateHqLedgerCounterparties } = await import(
    '@/lib/icFunds/resolveHqBranchIds'
  );
  const hqIds = await resolveHqBranchIds();
  if (isHqLedgerBranchId(supplierBranchId, hqIds) && canMutateHqLedgerCounterparties(user, hqIds)) {
    return null;
  }

  return { error: 'Unauthorized' };
}

async function resolveBranchManagerBranchId(
  branchSlug?: string,
): Promise<{ branchId: string } | { error: string } | null> {
  const user = await resolveICTransferAdminUser(branchSlug);
  if (!user || user.role !== 'branch_manager' || !user.branchId) {
    return null;
  }

  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  if (slug) {
    const branchRes = await query(`SELECT id FROM branches WHERE slug = $1 LIMIT 1`, [slug]);
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    const branchId = String(branchRes.rows[0].id);
    if (String(user.branchId) !== branchId) {
      return { error: 'You are not authorized for this branch' };
    }
    return { branchId };
  }

  return { branchId: String(user.branchId) };
}

async function assertBranchManagerPurchaseSupplier(
  counterpartyId: string | null | undefined,
  branchSlug?: string,
): Promise<{ error: string } | null> {
  if (!counterpartyId) return null;

  const resolved = await resolveBranchManagerBranchId(branchSlug);
  if (!resolved) return null;
  if ('error' in resolved) return { error: resolved.error };

  const res = await query(`SELECT branch_id FROM ic_counterparties WHERE id = $1 LIMIT 1`, [counterpartyId]);
  if (res.rows.length === 0) return { error: 'Counterparty not found' };
  if (!res.rows[0].branch_id || String(res.rows[0].branch_id) !== resolved.branchId) {
    return { error: 'Counterparty must belong to your branch' };
  }

  return null;
}

async function assertBranchManagerPurchaseWarehouse(
  warehouseId: string | null | undefined,
  branchSlug?: string,
): Promise<{ error: string } | null> {
  const resolved = await resolveBranchManagerBranchId(branchSlug);
  if (!resolved) return null;
  if ('error' in resolved) return { error: resolved.error };
  if (!warehouseId) return { error: 'Warehouse is required' };
  return assertBranchWarehouseForBranch(warehouseId, resolved.branchId);
}

async function assertBranchManagerCanModifyPurchase(
  purchaseId: string,
  branchSlug?: string,
): Promise<{ error: string } | null> {
  const resolved = await resolveBranchManagerBranchId(branchSlug);
  if (!resolved) return null;
  if ('error' in resolved) return { error: resolved.error };

  const res = await query(
    `SELECT w.branch_id
     FROM ic_purchases p
     LEFT JOIN ic_warehouses w ON p.warehouse_id = w.id
     WHERE p.id = $1`,
    [purchaseId],
  );
  if (res.rows.length === 0) return { error: 'Purchase not found' };
  if (String(res.rows[0].branch_id) !== resolved.branchId) {
    return { error: 'Unauthorized' };
  }
  return null;
}

async function assertBranchOwnsSale(
  saleId: string,
  branchSlug?: string,
): Promise<{ sale: ICSale; updatedBy: string } | { error: string }> {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
  const user = userRes.success ? userRes.data : null;

  if (!user || !isBranchPortalRole(user.role)) {
    return { error: 'Only branch users can perform this action' };
  }

  let branchName: string;
  if (slug) {
    const branchRes = await query(
      `SELECT id, name FROM branches WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    if (branchRes.rows.length === 0) {
      return { error: 'Branch not found' };
    }
    if (user.branchId && branchRes.rows[0].id !== user.branchId) {
      return { error: 'You are not authorized for this branch' };
    }
    branchName = String(branchRes.rows[0].name || '');
  } else if (user.branchId) {
    const branchRes = await query(`SELECT name FROM branches WHERE id = $1 LIMIT 1`, [user.branchId]);
    if (branchRes.rows.length === 0) {
      return { error: 'Branch not found' };
    }
    branchName = String(branchRes.rows[0].name || '');
  } else {
    return { error: 'Only branch users can perform this action' };
  }

  const sale = await fetchICSaleById(saleId);
  if (!sale) {
    return { error: 'Order not found' };
  }

  if (user.role === 'customer') {
    return { error: 'Customer portal is no longer available' };
  }

  if (isBranchHandledSale(sale) && user.role === 'branch_manager') {
    const branchIdForCust = slug
      ? (await query(`SELECT id FROM branches WHERE slug = $1 LIMIT 1`, [slug])).rows[0]?.id
      : user.branchId;
    if (branchIdForCust) {
      const custRes = await query(`SELECT id FROM ic_counterparties WHERE branch_id = $1`, [branchIdForCust]);
      const branchCustomerIds = new Set(custRes.rows.map(r => String((r as { id: string }).id)));
      if (saleBelongsToBranchPortal(sale, branchName, branchCustomerIds)) {
        return { sale, updatedBy: user.email || user.name || 'branch' };
      }
    }
  }

  if (!isBranchSubmittedSale(sale, branchName)) {
    return { error: 'You can only modify orders submitted by your branch' };
  }

  if (await isCustomerEnteredSale(sale)) {
    return { error: 'This order was submitted by the customer and can only be modified by them' };
  }

  return { sale, updatedBy: user.email || user.name || 'branch' };
}

/** Admin accepts a pending order and assigns a warehouse. */
export async function adminAcceptICSaleAction(
  id: string,
  warehouseId: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z.object({ id: z.string().min(1), warehouseId: z.string().min(1) }).parse({ id, warehouseId });
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsed.id);
    if ('error' in modCheck) return { success: false, error: modCheck.error };
    const whCheck = await assertBranchManagerPurchaseWarehouse(parsed.warehouseId, branchSlug);
    if (whCheck) return { success: false, error: whCheck.error };
    try {
      const res = await query(
        `UPDATE ic_sales
         SET warehouse_id = $1,
             order_status = 'accepted',
             rejection_remarks = NULL,
             delivery_agent_id = NULL,
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $2
         WHERE id = $3 AND order_status = 'pending'
         RETURNING id`,
        [parsed.warehouseId, auth.enteredBy, parsed.id],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or not in pending status' };
      }
      scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsed.id));
      const sale = await fetchICSaleById(parsed.id);
      return sale ? { success: true, data: sale } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id, warehouseId }, 'Error in adminAcceptICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id, warehouseId }, 'Validation error in adminAcceptICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin rejects an order with remarks. */
export async function adminRejectICSaleAction(
  id: string,
  remarks: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z.object({ id: z.string().min(1), remarks: z.string() }).parse({ id, remarks });
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsed.id);
    if ('error' in modCheck) return { success: false, error: modCheck.error };
    if (!parsed.remarks.trim()) {
      return { success: false, error: 'Rejection reason is required' };
    }
    try {
      const res = await query(
        `UPDATE ic_sales
         SET order_status = 'admin_rejected',
             rejection_remarks = $1,
             warehouse_id = NULL,
             delivery_agent_id = NULL,
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $2
         WHERE id = $3
           AND order_status IN ('pending', 'wh_rejected', 'da_rejected')
         RETURNING id`,
        [parsed.remarks.trim(), auth.enteredBy, parsed.id],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order cannot be rejected in its current status' };
      }
      scheduleIcFundLedgerSync(() => removeICSaleFundLedger(parsed.id));
      const sale = await fetchICSaleById(parsed.id);
      return sale ? { success: true, data: sale } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id, remarks }, 'Error in adminRejectICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id, remarks }, 'Validation error in adminRejectICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin reassigns warehouse after WH or delivery agent rejection. */
export async function adminReassignICSaleWarehouseAction(
  id: string,
  warehouseId: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z.object({ id: z.string().min(1), warehouseId: z.string().min(1) }).parse({ id, warehouseId });
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsed.id);
    if ('error' in modCheck) return { success: false, error: modCheck.error };
    const whCheck = await assertBranchManagerPurchaseWarehouse(parsed.warehouseId, branchSlug);
    if (whCheck) return { success: false, error: whCheck.error };
    try {
      const res = await query(
        `UPDATE ic_sales
         SET warehouse_id = $1,
             order_status = 'accepted',
             rejection_remarks = NULL,
             delivery_agent_id = NULL,
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $2
         WHERE id = $3
           AND order_status IN ('wh_rejected', 'da_rejected')
         RETURNING id`,
        [parsed.warehouseId, auth.enteredBy, parsed.id],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order cannot be reassigned in its current status' };
      }
      scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsed.id));
      const sale = await fetchICSaleById(parsed.id);
      return sale ? { success: true, data: sale } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id, warehouseId }, 'Error in adminReassignICSaleWarehouseAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id, warehouseId }, 'Validation error in adminReassignICSaleWarehouseAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch portal user edits a pre-accepted order or resubmits a rejected one. */
export async function branchResubmitICSaleAction(
  id: string,
  updates: ICSaleContentFields,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const parsedUpdates = addSaleSchema.parse(updates);
    const parsedSlug = z.string().optional().parse(branchSlug);

    const auth = await assertBranchOwnsSale(parsedId, parsedSlug);
    if ('error' in auth) {
      return { success: false, error: auth.error };
    }

    const { sale, updatedBy } = auth;
    const status = normalizeOrderStatus(sale.orderStatus);
    const slug = parsedSlug && parsedSlug !== 'superadmin' ? parsedSlug : undefined;
    const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
    const user = userRes.success ? userRes.data : null;

    if (!canEditOrder(sale, user?.role)) {
      return { success: false, error: 'This order can no longer be edited' };
    }

    let targetStatus = status;
    let resetHandler = '';
    const isResubmit = status === 'branch_rejected' || status === 'admin_rejected';

    let branchPortalConfig: BranchPortalConfig | null = null;
    const portalContext = await loadBranchPortalContext(slug, user?.branchId);
    if (portalContext) {
      branchPortalConfig = portalContext.config;
    }

    if (status === 'branch_rejected') {
      targetStatus = customerOrderInitialStatus(branchPortalConfig);
      resetHandler = `, fulfillment_handler = 'hq_admin'`;
    } else if (status === 'admin_rejected') {
      targetStatus = isCustomerEnteredOrder(sale)
        ? customerOrderResubmitStatusAfterAdminReject(branchPortalConfig)
        : 'pending';
      if (targetStatus === 'pending_branch_review') {
        resetHandler = `, fulfillment_handler = 'hq_admin'`;
      }
    }

    if (!hasICSaleEditableFieldsChanged(sale, parsedUpdates as ICSaleContentFields)) {
      return { success: false, error: 'Update at least one field before saving' };
    }

    const resubmitTxnType = parsedUpdates.transactionType || sale.transactionType;
    const resubmitBank = transactionTypeRequiresBank(resubmitTxnType)
      ? (parsedUpdates.bank || null)
      : null;

    const clearOnResubmit = isResubmit
      ? `, rejection_remarks = NULL, warehouse_id = NULL, delivery_agent_id = NULL${resetHandler}`
      : '';

    try {
      const res = await query(
        `UPDATE ic_sales
         SET transaction_type = $1,
             units = $2,
             aed_amount = $3,
             address = $4,
             image_url = $5,
             service_charge = $6,
             bank = $7,
             order_status = $8,
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $9
             ${clearOnResubmit}
         WHERE id = $10 AND order_status = $11
         RETURNING id`,
        [
          parsedUpdates.transactionType || null,
          parsedUpdates.units,
          parsedUpdates.aedAmount ?? null,
          parsedUpdates.address || null,
          parsedUpdates.imageUrl || null,
          parsedUpdates.serviceCharge ?? 0,
          resubmitBank,
          targetStatus,
          updatedBy,
          parsedId,
          status,
        ],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or status has changed' };
      }
      const updated = await fetchICSaleById(parsedId);
      return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id, updates }, 'Error in branchResubmitICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id, updates }, 'Validation error in branchResubmitICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch deletes its own order while it is still pending admin acceptance. */
export async function branchDeleteICSaleAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<null>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const parsedSlug = z.string().optional().parse(branchSlug);
    const auth = await assertBranchOwnsSale(parsedId, parsedSlug);
    if ('error' in auth) {
      return { success: false, error: auth.error };
    }

    const slug = parsedSlug && parsedSlug !== 'superadmin' ? parsedSlug : undefined;
    const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
    const user = userRes.success ? userRes.data : null;

    if (!canDeleteOrder(auth.sale, user?.role)) {
      return { success: false, error: 'This order can no longer be deleted' };
    }

    const allowedStatuses = isBranchHandledSale(auth.sale)
      ? ['pending']
      : ['pending', 'admin_rejected'];

    try {
      await removeICSaleFundLedger(parsedId);
      const res = await query(
        `DELETE FROM ic_sales
         WHERE id = $1
           AND order_status = ANY($2::text[])
         RETURNING id`,
        [parsedId, allowedStatuses],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or no longer pending' };
      }
      return { success: true, data: null };
    } catch (error: unknown) {
      logger.error({ error, id }, 'Error in branchDeleteICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchDeleteICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch requests cancellation of an admin-accepted order (awaits admin review). */
export async function branchRequestCancelICSaleAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const parsedSlug = z.string().optional().parse(branchSlug);
    const auth = await assertBranchOwnsSale(parsedId, parsedSlug);
    if ('error' in auth) {
      return { success: false, error: auth.error };
    }
    if (normalizeOrderStatus(auth.sale.orderStatus) !== 'accepted') {
      return { success: false, error: 'Only accepted orders can be cancelled' };
    }
    if (isCustomerEnteredOrder(auth.sale)) {
      return { success: false, error: 'Customer must request cancellation on their own orders' };
    }
    try {
      const res = await query(
        `UPDATE ic_sales
         SET order_status = 'cancellation_pending',
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $2
         WHERE id = $1 AND order_status = 'accepted'
         RETURNING id`,
        [parsedId, auth.updatedBy],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or no longer eligible for cancellation' };
      }
      const updated = await fetchICSaleById(parsedId);
      return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id }, 'Error in branchRequestCancelICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchRequestCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Customer requests cancellation of an accepted order (branch manager reviews). */
export async function customerRequestCancelICSaleAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const parsedSlug = z.string().optional().parse(branchSlug);
    const auth = await assertBranchOwnsSale(parsedId, parsedSlug);
    if ('error' in auth) {
      return { success: false, error: auth.error };
    }
    if (!isCustomerEnteredOrder(auth.sale)) {
      return { success: false, error: 'Only customer portal orders can use this action' };
    }
    if (normalizeOrderStatus(auth.sale.orderStatus) !== 'accepted') {
      return { success: false, error: 'Only accepted orders can be cancelled' };
    }

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'cancellation_pending',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $1 AND order_status = 'accepted'
       RETURNING id`,
      [parsedId, auth.updatedBy],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or no longer eligible for cancellation' };
    }
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in customerRequestCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

async function assertBranchManagerForCustomerCancellation(
  saleId: string,
  branchSlug?: string,
): Promise<{ sale: ICSale; updatedBy: string } | { error: string }> {
  const slug = branchSlug && branchSlug !== 'superadmin' ? branchSlug : undefined;
  const userRes = slug ? await getCurrentUserAction(slug) : await getCurrentUserAction();
  const user = userRes.success ? userRes.data : null;

  if (!user || user.role !== 'branch_manager') {
    return { error: 'Only branch managers can resolve customer cancellations' };
  }

  let branchId: string;
  let branchName: string;

  if (slug) {
    const branchRes = await query(`SELECT id, name FROM branches WHERE slug = $1 LIMIT 1`, [slug]);
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else if (user.branchId) {
    const branchRes = await query(`SELECT id, name FROM branches WHERE id = $1 LIMIT 1`, [user.branchId]);
    if (branchRes.rows.length === 0) return { error: 'Branch not found' };
    branchId = String(branchRes.rows[0].id);
    branchName = String(branchRes.rows[0].name || '');
  } else {
    return { error: 'Branch not found' };
  }

  const sale = await fetchICSaleById(saleId);
  if (!sale) return { error: 'Order not found' };
  if (!isCustomerEnteredOrder(sale)) {
    return { error: 'Only customer-requested cancellations can be resolved by the branch' };
  }
  if (normalizeOrderStatus(sale.orderStatus) !== 'cancellation_pending') {
    return { error: 'Order is not awaiting cancellation review' };
  }

  const custRes = await query(`SELECT id FROM ic_counterparties WHERE branch_id = $1`, [branchId]);
  const branchCustomerIds = new Set(custRes.rows.map(r => String((r as { id: string }).id)));
  if (!saleBelongsToBranchPortal(sale, branchName, branchCustomerIds)) {
    return { error: 'You can only resolve cancellations for your branch customers' };
  }

  return { sale, updatedBy: user.email || user.name || 'branch' };
}

/** Branch manager approves a customer cancellation request. */
export async function branchApproveCustomerCancelICSaleAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertBranchManagerForCustomerCancellation(parsedId, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'cancelled',
           warehouse_id = NULL,
           delivery_agent_id = NULL,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $1 AND order_status = 'cancellation_pending'
       RETURNING id`,
      [parsedId, auth.updatedBy],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or not awaiting cancellation' };
    }
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchApproveCustomerCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager declines a customer cancellation request. */
export async function branchDeclineCustomerCancelICSaleAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertBranchManagerForCustomerCancellation(parsedId, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'accepted',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $1 AND order_status = 'cancellation_pending'
       RETURNING id`,
      [parsedId, auth.updatedBy],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or not awaiting cancellation' };
    }
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchDeclineCustomerCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin approves a cancellation request — order becomes cancelled. */
export async function adminApproveCancelICSaleAction(id: string, branchSlug?: string): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsedId);
    if ('error' in modCheck) return { success: false, error: modCheck.error };
    if (isCustomerEnteredOrder(modCheck.sale) && !isCustomerOrderDirectToAdmin(modCheck.sale)) {
      return {
        success: false,
        error: 'Customer cancellation requests are resolved by the branch manager',
      };
    }
    try {
      const res = await query(
        `UPDATE ic_sales
         SET order_status = 'cancelled',
             warehouse_id = NULL,
             delivery_agent_id = NULL,
             status_updated_at = CURRENT_TIMESTAMP,
             status_updated_by = $2
         WHERE id = $1 AND order_status = 'cancellation_pending'
         RETURNING id`,
        [parsedId, auth.enteredBy],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or not awaiting cancellation' };
      }
      const updated = await fetchICSaleById(parsedId);
      return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id }, 'Error in adminApproveCancelICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in adminApproveCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin declines a cancellation request — order reverts to accepted. */
export async function adminDeclineCancelICSaleAction(id: string, branchSlug?: string): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsedId);
    if ('error' in modCheck) return { success: false, error: modCheck.error };
    if (isCustomerEnteredOrder(modCheck.sale) && !isCustomerOrderDirectToAdmin(modCheck.sale)) {
      return {
        success: false,
        error: 'Customer cancellation requests are resolved by the branch manager',
      };
    }
    try {
      const res = await query(
        `UPDATE ic_sales
         SET order_status = 'accepted',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
         WHERE id = $1 AND order_status = 'cancellation_pending'
         RETURNING id`,
        [parsedId, auth.enteredBy],
      );
      if (res.rowCount === 0) {
        return { success: false, error: 'Order not found or not awaiting cancellation' };
      }
      const updated = await fetchICSaleById(parsedId);
      return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
    } catch (error: unknown) {
      logger.error({ error, id }, 'Error in adminDeclineCancelICSaleAction execution');
      return { success: false, error: error instanceof Error ? error.message : 'Database error' };
    }
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in adminDeclineCancelICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin verifies delivery proof before the customer sees the order as completed. */
export async function adminVerifyDeliveryAction(id: string, branchSlug?: string): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsedId);
    if ('error' in modCheck) return { success: false, error: modCheck.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'completed',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = $2
         AND order_status = 'delivery_pending_admin'
         AND fulfillment_handler IS DISTINCT FROM 'branch'
       RETURNING id`,
      [auth.enteredBy, parsedId],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or not awaiting delivery verification' };
    }
    scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsedId));
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in adminVerifyDeliveryAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

export async function adminBulkVerifyDeliveryAction(
  ids: string[],
  branchSlug?: string,
): Promise<DbActionResult<{ verifiedCount: number; failedCount: number }>> {
  try {
    const parsedIds = z.array(z.string().min(1)).min(1).max(100).parse(ids);
    const uniqueIds = [...new Set(parsedIds)];
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'completed',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = ANY($2::uuid[])
         AND order_status = 'delivery_pending_admin'
         AND fulfillment_handler IS DISTINCT FROM 'branch'
       RETURNING id`,
      [auth.enteredBy, uniqueIds],
    );
    const verifiedCount = res.rowCount ?? 0;
    const failedCount = uniqueIds.length - verifiedCount;
    for (const row of res.rows) {
      scheduleIcFundLedgerSync(() => syncICSaleFundLedger(String(row.id)));
    }
    return { success: true, data: { verifiedCount, failedCount } };
  } catch (err: unknown) {
    logger.error({ err, ids }, 'Validation error in adminBulkVerifyDeliveryAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

export async function adminCompleteByHandOrderAction(id: string, branchSlug?: string): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsedId);
    if ('error' in modCheck) return { success: false, error: modCheck.error };

    const sale = await fetchICSaleById(parsedId);
    if (!sale) return { success: false, error: 'Order not found' };
    if (!isByHandSale(sale)) return { success: false, error: 'Only By Hand orders can use this action' };
    if (!sale.warehouseId) return { success: false, error: 'Warehouse must be assigned before completing' };
    if (normalizeOrderStatus(sale.orderStatus) !== 'accepted') {
      return { success: false, error: 'Order must be in pending completion status' };
    }

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'completed',
           collected_units = units,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = $2
         AND transaction_type = 'by_hand'
         AND order_status = 'accepted'
       RETURNING id`,
      [auth.enteredBy, parsedId],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order could not be completed' };
    }
    scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsedId));
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in adminCompleteByHandOrderAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Admin reopens a completed By Hand order back to pending completion. */
export async function adminReopenByHandOrderAction(id: string, branchSlug?: string): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    const modCheck = await assertAdminCanModifySale(parsedId);
    if ('error' in modCheck) return { success: false, error: modCheck.error };

    const sale = await fetchICSaleById(parsedId);
    if (!sale) return { success: false, error: 'Order not found' };
    if (!isByHandSale(sale)) return { success: false, error: 'Only By Hand orders can use this action' };
    if (normalizeOrderStatus(sale.orderStatus) !== 'completed') {
      return { success: false, error: 'Only completed By Hand orders can be reopened' };
    }

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'accepted',
           collected_units = 0,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = $2
         AND transaction_type = 'by_hand'
         AND order_status = 'completed'
       RETURNING id`,
      [auth.enteredBy, parsedId],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order could not be reopened' };
    }
    scheduleIcFundLedgerSync(() => removeICSaleFundLedger(parsedId));
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in adminReopenByHandOrderAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/**
 * Admin sets whether a customer order is fulfilled by branch or HQ admin.
 */
export async function adminSetFulfillmentHandlerAction(
  id: string,
  handler: 'hq_admin' | 'branch',
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z
      .object({
        id: z.string().min(1),
        handler: z.enum(['hq_admin', 'branch']),
      })
      .parse({ id, handler });
    const auth = await assertAdminRole(branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const sale = await fetchICSaleById(parsed.id);
    if (!sale) return { success: false, error: 'Order not found' };
    if (!sale.orderCustomerId) {
      return { success: false, error: 'Only customer orders can be assigned branch or admin handling' };
    }
    if (normalizeOrderStatus(sale.orderStatus) === 'pending_branch_review') {
      return {
        success: false,
        error: 'Branch manager must approve this order before assigning handling',
      };
    }
    if (normalizeOrderStatus(sale.orderStatus) !== 'pending') {
      return {
        success: false,
        error: 'Handling can only be changed while the order is pending',
      };
    }

    const res = await query(
      `UPDATE ic_sales
       SET fulfillment_handler = $1,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $3
       RETURNING id`,
      [parsed.handler, auth.enteredBy, parsed.id],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found' };
    }
    const updated = await fetchICSaleById(parsed.id);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id, handler }, 'Validation error in adminSetFulfillmentHandlerAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager accepts a branch-handled order and assigns a branch warehouse. */
export async function branchAcceptICSaleAction(
  id: string,
  warehouseId: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z.object({ id: z.string().min(1), warehouseId: z.string().min(1) }).parse({ id, warehouseId });
    const auth = await assertBranchManagerHandlesSale(parsed.id, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const whCheck = await assertBranchWarehouseForBranch(parsed.warehouseId, auth.branchId);
    if (whCheck) return { success: false, error: whCheck.error };

    const res = await query(
      `UPDATE ic_sales
       SET warehouse_id = $1,
           order_status = 'accepted',
           rejection_remarks = NULL,
           delivery_agent_id = NULL,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $3
         AND fulfillment_handler = 'branch'
         AND order_status = 'pending'
       RETURNING id`,
      [parsed.warehouseId, auth.updatedBy, parsed.id],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order not found or not in pending status' };
    }
    scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsed.id));
    const updated = await fetchICSaleById(parsed.id);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id, warehouseId }, 'Validation error in branchAcceptICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager reassigns warehouse on a branch-handled order after WH/DA rejection. */
export async function branchReassignICSaleWarehouseAction(
  id: string,
  warehouseId: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsed = z.object({ id: z.string().min(1), warehouseId: z.string().min(1) }).parse({ id, warehouseId });
    const auth = await assertBranchManagerHandlesSale(parsed.id, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const whCheck = await assertBranchWarehouseForBranch(parsed.warehouseId, auth.branchId);
    if (whCheck) return { success: false, error: whCheck.error };

    const res = await query(
      `UPDATE ic_sales
       SET warehouse_id = $1,
           order_status = 'accepted',
           rejection_remarks = NULL,
           delivery_agent_id = NULL,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $2
       WHERE id = $3
         AND fulfillment_handler = 'branch'
         AND order_status IN ('wh_rejected', 'da_rejected')
       RETURNING id`,
      [parsed.warehouseId, auth.updatedBy, parsed.id],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order cannot be reassigned in its current status' };
    }
    scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsed.id));
    const updated = await fetchICSaleById(parsed.id);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id, warehouseId }, 'Validation error in branchReassignICSaleWarehouseAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager marks a branch-handled order as completed (direct fulfillment). */
export async function branchCompleteHandledOrderAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertBranchManagerHandlesSale(parsedId, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    if (!auth.sale.warehouseId) {
      return { success: false, error: 'Assign a warehouse before completing' };
    }
    if (normalizeOrderStatus(auth.sale.orderStatus) !== 'accepted') {
      return { success: false, error: 'Order must be accepted before completing' };
    }

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'completed',
           collected_units = units,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = $2
         AND fulfillment_handler = 'branch'
         AND order_status = 'accepted'
       RETURNING id`,
      [auth.updatedBy, parsedId],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order could not be completed' };
    }
    scheduleIcFundLedgerSync(() => syncICSaleFundLedger(parsedId));
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchCompleteHandledOrderAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager reopens a completed branch-handled order back to pending completion. */
export async function branchReopenHandledOrderAction(
  id: string,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const auth = await assertBranchManagerHandlesSale(parsedId, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };
    if (normalizeOrderStatus(auth.sale.orderStatus) !== 'completed') {
      return { success: false, error: 'Only completed orders can be reopened' };
    }

    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'accepted',
           collected_units = 0,
           payment_status = 'pending',
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = $1
       WHERE id = $2
         AND fulfillment_handler = 'branch'
         AND order_status = 'completed'
       RETURNING id`,
      [auth.updatedBy, parsedId],
    );
    if (res.rowCount === 0) {
      return { success: false, error: 'Order could not be reopened' };
    }
    scheduleIcFundLedgerSync(() => removeICSaleFundLedger(parsedId));
    const updated = await fetchICSaleById(parsedId);
    return updated ? { success: true, data: updated } : { success: false, error: 'Order not found' };
  } catch (err: unknown) {
    logger.error({ err, id }, 'Validation error in branchReopenHandledOrderAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/** Branch manager updates a branch-handled order (non-completed). */
export async function branchUpdateHandledICSaleAction(
  id: string,
  updates: Partial<ICSaleContentFields>,
  branchSlug?: string,
): Promise<DbActionResult<ICSale>> {
  try {
    const parsedId = z.string().min(1).parse(id);
    const parsedUpdates = updateSaleSchema.parse(updates);
    const auth = await assertBranchManagerHandlesSale(parsedId, branchSlug);
    if ('error' in auth) return { success: false, error: auth.error };

    const status = normalizeOrderStatus(auth.sale.orderStatus);
    if (status === 'completed' || status === 'cancelled') {
      return { success: false, error: 'Completed or cancelled orders cannot be edited' };
    }

    const keys = Object.keys(parsedUpdates);
    if (keys.length === 0) return { success: false, error: 'No fields to update' };

    const setClauses: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    for (const key of keys) {
      const dbKey = SALE_COLUMNS[key];
      if (!dbKey || key === 'fulfillmentHandler') continue;
      setClauses.push(`${dbKey} = $${idx}`);
      let val = (parsedUpdates as Record<string, unknown>)[key];
      if (key.endsWith('Id') && val === '') val = null;
      values.push(val);
      idx++;
    }
    if (setClauses.length === 0) return { success: false, error: 'No valid fields to update' };
    values.push(parsedId);

    const res = await query(
      `UPDATE ic_sales SET ${setClauses.join(', ')} WHERE id = $${idx} AND fulfillment_handler = 'branch' RETURNING *`,
      values,
    );
    if (res.rows.length === 0) return { success: false, error: 'Order not found' };
    return { success: true, data: mapICSaleRow(res.rows[0]) };
  } catch (err: unknown) {
    logger.error({ err, id, updates }, 'Validation error in branchUpdateHandledICSaleAction');
    return { success: false, error: err instanceof Error ? err.message : 'Invalid data format' };
  }
}

/**
 * Auto-complete By Hand orders still pending at end of UAE business day (10pm GST).
 * Invoked by the cron route — not for direct client use.
 */
export async function autoCompleteByHandOrdersCronAction(): Promise<DbActionResult<{ completedCount: number }>> {
  try {
    const res = await query(
      `UPDATE ic_sales
       SET order_status = 'completed',
           collected_units = units,
           status_updated_at = CURRENT_TIMESTAMP,
           status_updated_by = 'cron:auto-complete-by-hand'
       WHERE transaction_type = 'by_hand'
         AND order_status = 'accepted'
         AND warehouse_id IS NOT NULL
       RETURNING id`,
    );
    for (const row of res.rows) {
      scheduleIcFundLedgerSync(() => syncICSaleFundLedger(String(row.id)));
    }
    return { success: true, data: { completedCount: res.rowCount ?? 0 } };
  } catch (error: unknown) {
    logger.error({ error }, 'Error in autoCompleteByHandOrdersCronAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

export async function dbGetCustomerCurrencyAction(
  opts: string | { customerId?: string | null; customerName?: string | null },
): Promise<DbActionResult<string>> {
  try {
    const customerId = typeof opts === 'string' ? null : (opts.customerId?.trim() || null);
    const customerName = typeof opts === 'string' ? opts.trim() : (opts.customerName?.trim() || null);
    if (!customerId && !customerName) {
      return { success: false, error: 'Customer id or name is required' };
    }
    const res = await query(
      `SELECT COALESCE(
         (
           SELECT g.currency
           FROM ic_rate_group_counterparties c
           JOIN ic_counterparties cust ON c.counterparty_id = cust.id
           JOIN ic_rate_groups g ON c.group_id = g.id
           WHERE ($1::text IS NOT NULL AND cust.id::text = $1)
              OR ($1::text IS NULL AND $2::text IS NOT NULL AND LOWER(cust.name) = LOWER($2))
           LIMIT 1
         ),
         (
           SELECT g.currency
           FROM ic_rate_group_branches b
           JOIN branches br ON b.branch_id = br.id
           JOIN ic_rate_groups g ON b.group_id = g.id
           WHERE $2::text IS NOT NULL AND LOWER(br.name) = LOWER($2)
           LIMIT 1
         ),
         'Currency'
       ) AS currency`,
      [customerId, customerName]
    );
    const currency = res.rows.length > 0 ? res.rows[0].currency : 'Currency';
    return { success: true, data: currency };
  } catch (error: unknown) {
    logger.error({ error, opts }, 'Error in dbGetCustomerCurrencyAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}

/**
 * Resolves a customer's phone number for messaging, matching by customer id
 * first (most reliable) and falling back to a case-insensitive name match.
 */
export async function dbGetCustomerPhoneAction(
  opts: { customerId?: string | null; customerName?: string | null }
): Promise<DbActionResult<string | null>> {
  try {
    const customerId = opts.customerId?.trim() || null;
    const customerName = opts.customerName?.trim() || null;
    if (!customerId && !customerName) {
      return { success: true, data: null };
    }
    const res = await query(
      `SELECT phone
         FROM ic_counterparties
        WHERE ($1::text IS NOT NULL AND id::text = $1)
           OR ($1::text IS NULL AND $2::text IS NOT NULL AND LOWER(name) = LOWER($2))
        ORDER BY (id::text = $1) DESC
        LIMIT 1`,
      [customerId, customerName]
    );
    const phone = res.rows.length > 0 && res.rows[0].phone ? String(res.rows[0].phone) : null;
    return { success: true, data: phone };
  } catch (error: unknown) {
    logger.error({ error, opts }, 'Error in dbGetCustomerPhoneAction');
    return { success: false, error: error instanceof Error ? error.message : 'Database error' };
  }
}
