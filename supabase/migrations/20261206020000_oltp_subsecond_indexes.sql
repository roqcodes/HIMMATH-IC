-- Subsecond purchase / sale / payment / receipt posting.
-- Covers WAC event scans, system-account lookup, and capital void-by-source.

CREATE INDEX IF NOT EXISTS idx_ic_sales_warehouse_completed_created
  ON public.ic_sales (warehouse_id, created_at, id)
  WHERE order_status = 'completed'
    AND COALESCE(settlement_mode, 'cash') <> 'metal';

CREATE INDEX IF NOT EXISTS idx_ic_sales_warehouse_metal_inr
  ON public.ic_sales (warehouse_id, created_at, id)
  WHERE order_status = 'completed'
    AND COALESCE(settlement_mode, 'cash') = 'metal'
    AND COALESCE(metal_payment_method, '') <> 'AED';

CREATE INDEX IF NOT EXISTS idx_ic_capital_allocations_source_active
  ON public.ic_capital_allocations (source_voucher_id, source_book)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_ic_fund_accounts_system
  ON public.ic_fund_accounts (branch_id, source_id)
  WHERE source_type = 'ic_system';
