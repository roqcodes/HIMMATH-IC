import 'server-only';

import { query } from '@/lib/db';
import { duplicateNameMessage } from '@/lib/validations/entityUniqueName';

const KIND_LABEL: Record<string, string> = {
  manager: 'manager',
  customer: 'customer',
  agent: 'agent',
};

function normName(name: string): string {
  return String(name || '').trim();
}

export async function counterpartyNameTaken(
  kind: string,
  name: string,
  excludeId?: string | null,
): Promise<boolean> {
  const trimmed = normName(name);
  if (!trimmed) return false;
  const res = await query(
    `SELECT 1 FROM ic_counterparties
     WHERE kind = $1 AND lower(btrim(name)) = lower(btrim($2))
       AND ($3::uuid IS NULL OR id <> $3::uuid)
     LIMIT 1`,
    [kind, trimmed, excludeId ?? null],
  );
  return res.rows.length > 0;
}

export async function assertCounterpartyNameAvailable(
  kind: string,
  name: string,
  excludeId?: string | null,
): Promise<string | null> {
  if (await counterpartyNameTaken(kind, name, excludeId)) {
    const label = KIND_LABEL[kind] ?? 'counterparty';
    return duplicateNameMessage(label);
  }
  return null;
}

export async function warehouseNameTaken(name: string, excludeId?: string | null): Promise<boolean> {
  const trimmed = normName(name);
  if (!trimmed) return false;
  const res = await query(
    `SELECT 1 FROM ic_warehouses
     WHERE lower(btrim(name)) = lower(btrim($1))
       AND ($2::uuid IS NULL OR id <> $2::uuid)
     LIMIT 1`,
    [trimmed, excludeId ?? null],
  );
  return res.rows.length > 0;
}

export async function assertWarehouseNameAvailable(
  name: string,
  excludeId?: string | null,
): Promise<string | null> {
  if (await warehouseNameTaken(name, excludeId)) {
    return duplicateNameMessage('warehouse');
  }
  return null;
}

export async function icBranchNameTaken(name: string, excludeId?: string | null): Promise<boolean> {
  const trimmed = normName(name);
  if (!trimmed) return false;
  const res = await query(
    `SELECT 1 FROM ic_branches
     WHERE lower(btrim(name)) = lower(btrim($1))
       AND ($2::uuid IS NULL OR id <> $2::uuid)
     LIMIT 1`,
    [trimmed, excludeId ?? null],
  );
  return res.rows.length > 0;
}

export async function assertIcBranchNameAvailable(
  name: string,
  excludeId?: string | null,
): Promise<string | null> {
  if (await icBranchNameTaken(name, excludeId)) {
    return duplicateNameMessage('UAE branch');
  }
  return null;
}

export async function icRegionNameTaken(name: string, excludeId?: string | null): Promise<boolean> {
  const trimmed = normName(name);
  if (!trimmed) return false;
  const res = await query(
    `SELECT 1 FROM ic_regions
     WHERE lower(btrim(name)) = lower(btrim($1))
       AND ($2::uuid IS NULL OR id <> $2::uuid)
     LIMIT 1`,
    [trimmed, excludeId ?? null],
  );
  return res.rows.length > 0;
}

export async function assertIcRegionNameAvailable(
  name: string,
  excludeId?: string | null,
): Promise<string | null> {
  if (await icRegionNameTaken(name, excludeId)) {
    return duplicateNameMessage('region');
  }
  return null;
}