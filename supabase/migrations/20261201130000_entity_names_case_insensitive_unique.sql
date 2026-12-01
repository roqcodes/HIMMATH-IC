-- Case-insensitive unique display names (trimmed). Resolve duplicates before applying if migration fails.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ic_counterparties_kind_name_ci
  ON public.ic_counterparties (kind, lower(btrim(name)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_ic_warehouses_name_ci
  ON public.ic_warehouses (lower(btrim(name)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_ic_branches_name_ci
  ON public.ic_branches (lower(btrim(name)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_ic_regions_name_ci
  ON public.ic_regions (lower(btrim(name)));