/** Client-safe helpers (no DB). Server checks live in entityUniqueName.server.ts */

export function duplicateNameMessage(entity: string): string {
  return `A ${entity} with this name already exists. Names must be unique (upper/lower case does not matter).`;
}

export function entityPersistConflictMessage(error: unknown): string | null {
  if (!error || typeof error !== 'object' || (error as { code?: string }).code !== '23505') {
    return null;
  }
  const constraint = String((error as { constraint?: string }).constraint ?? '').toLowerCase();
  if (constraint.includes('name_ci')) {
    if (constraint.includes('warehouse')) return duplicateNameMessage('warehouse');
    if (constraint.includes('branch') && !constraint.includes('counterpart')) {
      return duplicateNameMessage('UAE branch');
    }
    if (constraint.includes('region')) return duplicateNameMessage('region');
    if (constraint.includes('counterpart')) {
      return duplicateNameMessage('counterparty');
    }
    return duplicateNameMessage('record');
  }
  if (constraint.includes('scope_code') || constraint.includes('_code')) {
    return 'This code is already in use.';
  }
  return 'This record already exists.';
}