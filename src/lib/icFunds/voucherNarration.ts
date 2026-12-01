/** First 8 chars of a deal / voucher reference id (strips INR journal suffix after `#`). */
export function shortRefId(id: string): string {
  const raw = String(id || '').trim();
  if (!raw) return '';
  const base = raw.includes('#') ? raw.split('#')[0]! : raw;
  return base.slice(0, 8);
}

/**
 * Voucher `notes` for statements:
 * - With user narration: `{shortId} | {narration}` (no system prefix).
 * - Without: `{fallbackLabel} {shortId}` when label given, else `{shortId}` only.
 */
export function formatDealVoucherNotes(
  refId: string,
  userNarration?: string | null,
  fallbackLabel?: string | null,
): string {
  const id = shortRefId(refId);
  const user = String(userNarration || '').trim();
  if (user) return `${id} | ${user}`;
  const label = String(fallbackLabel || '').trim();
  if (label && id) return `${label} ${id}`;
  return id;
}

/** @deprecated Use formatDealVoucherNotes — kept for call sites passing system + user without ref id. */
export function mergeVoucherNarration(
  systemNotes: string,
  userNarration?: string | null,
  refId?: string | null,
): string {
  const user = String(userNarration || '').trim();
  if (user && refId) return formatDealVoucherNotes(refId, user);
  const system = String(systemNotes || '').trim();
  if (!user) return system;
  const id = shortRefId(system);
  return id ? `${id} | ${user}` : user;
}

/** Primary party-facing metal journal types that should carry deal narration. */
export function metalLineShowsUserNarration(referenceType: string): boolean {
  return (
    referenceType === 'metal_purchase' ||
    referenceType === 'metal_purchase_aed' ||
    referenceType === 'metal_sale_receipt' ||
    referenceType === 'metal_sale_aed'
  );
}

const METAL_FALLBACK_LABEL: Record<string, string> = {
  metal_purchase: 'Metal purchase',
  metal_purchase_aed: 'Metal purchase',
  metal_sale_receipt: 'Metal sale',
  metal_sale_aed: 'Metal sale',
};

/** Strip legacy system prefixes on statements (rows posted before narration refactor). */
export function displayStatementNarration(notes: string | null | undefined, referenceId?: string | null): string {
  const raw = String(notes ?? '').trim();
  if (!raw) return '';

  if (raw.includes(' | ')) return raw;

  const merged = /^(.+?)\s+([0-9a-f]{8})\s*·\s*(.+)$/i.exec(raw);
  if (merged?.[2] && merged[3]) return `${merged[2]} | ${merged[3].trim()}`;

  const patterns: Array<[RegExp, string]> = [
    [/^Sold IC\s+([0-9a-f]{8})$/i, 'Sale $1'],
    [/^IC purchase\s+([0-9a-f]{8})$/i, 'Purchase $1'],
    [/^Warehouse IC purchase\s+([0-9a-f]{8})$/i, 'WH in $1'],
    [/^Warehouse IC sale\s+([0-9a-f]{8})$/i, 'WH out $1'],
    [/^IC sale pending\s+([0-9a-f]{8})$/i, 'Sale pending $1'],
  ];
  for (const [re, fmt] of patterns) {
    const m = re.exec(raw);
    if (m?.[1]) return fmt.replace('$1', m[1]);
  }

  const ref = shortRefId(String(referenceId || ''));
  if (ref && raw.toLowerCase().includes(ref.toLowerCase())) {
    return raw.replace(new RegExp(ref, 'i'), ref).replace(/\s*·\s*/g, ' | ');
  }

  return raw;
}

export function metalPartyVoucherNotes(
  dealId: string,
  referenceType: string,
  userNarration?: string | null,
): string {
  if (metalLineShowsUserNarration(referenceType)) {
    return formatDealVoucherNotes(dealId, userNarration, METAL_FALLBACK_LABEL[referenceType]);
  }
  const label = METAL_FALLBACK_LABEL[referenceType] ?? 'Metal';
  return formatDealVoucherNotes(dealId, null, label);
}