'use client';

import React, { useMemo, useState, useEffect } from 'react';
import AsicKpiStrip from '@/components/asic/AsicKpiStrip';
import AsicPageHeader from '@/components/asic/AsicPageHeader';
import { ChartCard, PageShell } from '../ui';
import { useApp } from '@/context/AppContext';
import { getCustomersBySlug } from '@/app/actions/customerActions';
import { resolveDateFilterRange, isDateInRange, getDateFilterLabel } from '@/lib/dateFilterRange';
import { DEFAULT_BRANCH_TIMEZONE, toBusinessDate } from '@/lib/businessTime';
import ICTransferDealBookKpiStrips from '@/components/ic-transfer/shared/ICTransferDealBookKpiStrips';
import { HQ_IC_FUNDS_BRANCH_ID } from '@/lib/icFunds/hqBranch';
import { useWarehouseInrLedgerKpis } from '@/lib/icTransfer/useWarehouseInrLedgerKpis';
import {
  computeCombinedTradeBookKpis,
  countPurchasesInRange,
  countSalesInRange,
  dealPurchaseAed,
  dealSaleAed,
} from '@/lib/icTransfer/dealBookKpis';
import {
  applyMetalProfitToInrLedger,
  computeWarehouseTradingCapital,
} from '@/lib/icTransfer/warehouseTradingCapital';
import ICTransferDateFilterBar from '@/components/ic-transfer/shared/ICTransferDateFilterBar';
import { useICTransferRegionFilter } from '@/components/ic-transfer/shared/ICTransferFilterProvider';
import { matchesSaleRegionFilter, matchesSelectedRegions } from '@/lib/icTransfer/regionFilter';
import { scopeSalesForBranchAdmin, saleMatchesDateFilter } from '@/lib/icTransfer/branchOrderOwnership';
import { effectivePurchaseCounterpartyId } from '@/lib/counterparties/effectiveId';
import {
  computeWarehouseMetalGramsOnHand,
  sumMetalSaleWeightG,
  sumMetalWeightG,
} from '@/lib/icTransfer/warehouseMatrixMetrics';
import { computeDealProfit } from '@/lib/icTransfer/dealProfit';
import { buildICTransferMetalOnHandPlMetrics } from '@/lib/icTransfer/inventoryKpiMetrics';
import { fmtLedgerAedPlain } from '@/components/currency/CurrencyAmount';
import CurrencyAmount from '@/components/currency/CurrencyAmount';
import { useDateFilterState } from '@/hooks/useDateFilterState';

function TrendChart({ data }: { data: { label: string; purchases: number; sales: number }[] }) {
  const maxVal = Math.max(...data.flatMap(d => [d.purchases, d.sales]), 1);

  return (
    <ChartCard 
      title="Volume Trends"
      legend={
        <div className="flex gap-4 text-xs font-semibold">
           <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-accent"></span>Purchases</span>
           <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-emerald-400"></span>Sales</span>
        </div>
      }
    >
      <div className="flex h-40 items-end gap-1.5 px-1 pb-5 border-b border-slate-100 sm:h-44">
        {data.length === 0 ? (
          <div className="w-full flex items-center justify-center text-sm text-slate-400 h-full pb-6">No data available in this period</div>
        ) : data.map((d, i) => (
          <div key={i} className="flex-1 flex flex-col justify-end items-center h-full relative group">
             <div className="w-full flex justify-center items-end gap-[1px] sm:gap-1 h-full min-h-[1px]">
               <div 
                 className="w-1/2 max-w-[24px] bg-accent rounded-t-[3px] transition-all duration-300 group-hover:opacity-80 relative" 
                 style={{ height: `${Math.max((d.purchases / maxVal) * 100, 1)}%` }} 
                 title={`Purchases: ${fmtLedgerAedPlain(d.purchases)}`}
               />
               <div 
                 className="w-1/2 max-w-[24px] bg-emerald-400 rounded-t-[3px] transition-all duration-300 group-hover:opacity-80 relative" 
                 style={{ height: `${Math.max((d.sales / maxVal) * 100, 1)}%` }} 
                 title={`Sales: ${fmtLedgerAedPlain(d.sales)}`}
               />
             </div>
             <span className="text-[10px] font-medium text-slate-400 absolute -bottom-5 whitespace-nowrap overflow-hidden text-ellipsis max-w-[120%] text-center">
               {d.label}
             </span>
          </div>
        ))}
      </div>
    </ChartCard>
  );
}

function RankingList({
  title,
  data,
  colorClass = 'bg-accent',
}: {
  title: string;
  data: { name: string; volume: number; percentage: number }[];
  colorClass?: string;
}) {
  return (
    <ChartCard title={title}>
      <div className="flex flex-col gap-3">
        {data.length === 0 ? (
          <p className="py-4 text-center text-sm text-slate-400">No data available</p>
        ) : (
          data.slice(0, 6).map((d, i) => (
            <div key={i} className="flex flex-col gap-1">
              <div className="flex items-end justify-between gap-2 text-xs font-medium text-slate-700">
                <span className="truncate">{d.name}</span>
                <span className="shrink-0 font-mono tabular-nums text-slate-900">
                  <CurrencyAmount currency="AED" amount={d.volume} />
                </span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${colorClass}`}
                  style={{ width: `${Math.max(d.percentage, 2)}%` }}
                />
              </div>
            </div>
          ))
        )}
      </div>
    </ChartCard>
  );
}

export default function ICTransferDashboard() {
  const { icPurchases, icSales, icSuppliers, icRegions, icWarehouses, branches, allBranches, currentSlug } = useApp();
  const { selectedRegionIds } = useICTransferRegionFilter();
  const branchSlug = currentSlug !== 'superadmin' ? currentSlug : undefined;
  const branchName = branches.find(b => b.slug === currentSlug)?.name
    || allBranches.find(b => b.slug === currentSlug)?.name
    || currentSlug
    || '';

  const {
    dateFilter,
    setDateFilter,
    customStartDate,
    setCustomStartDate,
    customEndDate,
    setCustomEndDate,
  } = useDateFilterState();
  const [branchCustomers, setBranchCustomers] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    if (!branchSlug) return;
    getCustomersBySlug(branchSlug).then(res => {
      if (res.success && res.customers) {
        setBranchCustomers(res.customers.map((c: { id: string; name: string }) => ({ id: c.id, name: c.name })));
      }
    });
  }, [branchSlug]);

  const branchCustomerIds = useMemo(
    () => new Set(branchCustomers.map(c => c.id)),
    [branchCustomers],
  );

  const branchCustomerNames = useMemo(
    () => new Set(branchCustomers.map(c => c.name.trim().toLowerCase())),
    [branchCustomers],
  );

  const scopedSales = useMemo(() => {
    if (!branchSlug) return icSales;
    return scopeSalesForBranchAdmin(
      icSales,
      branchName,
      branchCustomerIds,
      branchCustomerNames,
      allBranches,
    );
  }, [icSales, branchSlug, branchName, branchCustomerIds, branchCustomerNames, allBranches]);

  const range = useMemo(() => resolveDateFilterRange(dateFilter, customStartDate, customEndDate), [dateFilter, customStartDate, customEndDate]);

  const rangeLabel = useMemo(
    () => getDateFilterLabel(dateFilter, customStartDate, customEndDate),
    [dateFilter, customStartDate, customEndDate],
  );

  const scopedPurchasesForKpi = useMemo(() => {
    const activeBranch = branches.find(b => b.slug === currentSlug)
      || allBranches.find(b => b.slug === currentSlug);
    const activeBranchId = activeBranch?.id;
    const allowedWarehouseIds = new Set(
      icWarehouses
        .filter(w => !branchSlug ? !w.branchId : w.branchId === activeBranchId)
        .map(w => w.id),
    );
    return icPurchases.filter(
      p =>
        matchesSelectedRegions(p.locationId, selectedRegionIds) &&
        (!p.warehouseId || allowedWarehouseIds.has(p.warehouseId)),
    );
  }, [icPurchases, icWarehouses, selectedRegionIds, branchSlug, branches, allBranches, currentSlug]);

  const scopedSalesForKpi = useMemo(() => {
    const activeBranch = branches.find(b => b.slug === currentSlug)
      || allBranches.find(b => b.slug === currentSlug);
    const activeBranchId = activeBranch?.id;
    const allowedWarehouseIds = new Set(
      icWarehouses
        .filter(w => !branchSlug ? !w.branchId : w.branchId === activeBranchId)
        .map(w => w.id),
    );
    return scopedSales.filter(
      s =>
        matchesSaleRegionFilter(s, icWarehouses, selectedRegionIds) &&
        (!s.warehouseId || allowedWarehouseIds.has(s.warehouseId)),
    );
  }, [scopedSales, icWarehouses, selectedRegionIds, branchSlug, branches, allBranches, currentSlug]);

  const warehousesForKpi = useMemo(() => {
    const activeBranch = branches.find(b => b.slug === currentSlug)
      || allBranches.find(b => b.slug === currentSlug);
    const activeBranchId = activeBranch?.id;
    return icWarehouses.filter(
      w => (!branchSlug ? !w.branchId : w.branchId === activeBranchId)
        && matchesSelectedRegions(w.regionId, selectedRegionIds),
    );
  }, [icWarehouses, selectedRegionIds, branchSlug, branches, allBranches, currentSlug]);
  const {
    data: warehouseInrLedgers,
    status: inrLedgerStatus,
    linkPending: inrLedgerLinkPending,
    reconcileAllowed: inrLedgerReconcileAllowed,
  } = useWarehouseInrLedgerKpis({
    branchId: branchSlug
      ? (branches.find(b => b.slug === currentSlug)?.id || allBranches.find(b => b.slug === currentSlug)?.id || HQ_IC_FUNDS_BRANCH_ID)
      : HQ_IC_FUNDS_BRANCH_ID,
    warehouseIds: warehousesForKpi.map((warehouse) => warehouse.id),
    startDate: range.startDate,
    endDate: range.endDate,
  });
  const dealBookKpis = useMemo(
    () => computeCombinedTradeBookKpis(
      scopedPurchasesForKpi,
      scopedSalesForKpi,
      range,
      {
        aed: warehousesForKpi.reduce((sum, w) => sum + (Number(w.openingAed) || 0), 0),
        inr: warehousesForKpi.reduce((sum, w) => sum + (Number(w.openingInr) || 0), 0),
      },
      warehousesForKpi,
    ),
    [scopedPurchasesForKpi, scopedSalesForKpi, range, warehousesForKpi],
  );
  const tradeBookKpis = useMemo(() => {
    const inr = Object.values(warehouseInrLedgers).reduce(
      (sum, ledger) => ({
        opening: sum.opening + ledger.opening,
        periodDebit: sum.periodDebit + ledger.periodDebit,
        periodCredit: sum.periodCredit + ledger.periodCredit,
        closing: sum.closing + ledger.closing,
        accountFound: sum.accountFound && ledger.accountFound,
      }),
      { opening: 0, periodDebit: 0, periodCredit: 0, closing: 0, accountFound: true },
    );
    const capital = computeWarehouseTradingCapital({
      purchases: scopedPurchasesForKpi,
      sales: scopedSalesForKpi,
      range,
      warehouses: warehousesForKpi,
    });
    return {
      ...dealBookKpis,
      inr: applyMetalProfitToInrLedger(inr, capital.metalInrBefore, capital.metalInrThrough),
    };
  }, [dealBookKpis, warehouseInrLedgers, scopedPurchasesForKpi, scopedSalesForKpi, range, warehousesForKpi]);

  const tradeCountHint = useMemo(() => {
    const p = countPurchasesInRange(scopedPurchasesForKpi, range);
    const s = countSalesInRange(scopedSalesForKpi, range);
    return `${p.cash + p.metal} purchases · ${s.cash + s.metal} sales`;
  }, [scopedPurchasesForKpi, scopedSalesForKpi, range]);

  const { filteredPurchases, filteredSales } = useMemo(() => {
    const isFiltered = (dateStr: string) =>
      !range.startDate && !range.endDate
        ? true
        : isDateInRange(toBusinessDate(dateStr, DEFAULT_BRANCH_TIMEZONE), range);
    
    const activeBranch = branches.find(b => b.slug === currentSlug)
      || allBranches.find(b => b.slug === currentSlug);
    const activeBranchId = activeBranch?.id;

    const allowedWarehouseIds = new Set(
      icWarehouses
        .filter(w => !branchSlug ? !w.branchId : w.branchId === activeBranchId)
        .map(w => w.id)
    );

    return {
      filteredPurchases: icPurchases.filter(
        p =>
          isFiltered(p.createdAt || '') &&
          matchesSelectedRegions(p.locationId, selectedRegionIds) &&
          (!p.warehouseId || allowedWarehouseIds.has(p.warehouseId)),
      ),
      filteredSales: scopedSales.filter(
        s =>
          saleMatchesDateFilter(s, range) &&
          matchesSaleRegionFilter(s, icWarehouses, selectedRegionIds) &&
          (!s.warehouseId || allowedWarehouseIds.has(s.warehouseId)),
      ),
    };
  }, [icPurchases, scopedSales, icWarehouses, range, selectedRegionIds, branchSlug, branches, allBranches, currentSlug]);

  const { kpis, trendData, supplierData, regionData } = useMemo(() => {
    let totalPurchaseVol = 0;
    let totalSalesVol = 0;
    let pendingPayables = 0;
    let pendingReceivables = 0;
    let totalCommission = 0;

    const trendMap: Record<string, { purchases: number, sales: number }> = {};
    const supplierMap: Record<string, number> = {};
    const regionMap: Record<string, number> = {};

    // Grouping by day if the range is short (<= 31 days), otherwise by month
    let groupByMonth = false;
    if (range.startDate && range.endDate) {
      const diffTime = Math.abs(new Date(range.endDate).getTime() - new Date(range.startDate).getTime());
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      if (diffDays > 35) groupByMonth = true;
    } else if (dateFilter === 'all-time' || dateFilter === 'last-3-months' || dateFilter === 'this-year') {
      groupByMonth = true;
    }

    const getGroupKey = (dateStr: string) => {
      const [year, month, day] = toBusinessDate(dateStr, DEFAULT_BRANCH_TIMEZONE).split('-').map(Number);
      const d = new Date(Date.UTC(year, month - 1, day, 12));
      if (groupByMonth) {
        return d.toLocaleDateString('en-US', {
          month: 'short',
          year: '2-digit',
          timeZone: DEFAULT_BRANCH_TIMEZONE,
        });
      }
      return d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: DEFAULT_BRANCH_TIMEZONE,
      });
    };

    filteredPurchases.forEach(p => {
      const aed = dealPurchaseAed(p);
      totalPurchaseVol += aed;
      if (p.paymentStatus === 'pending') pendingPayables += aed;
      
      const supplier = icSuppliers.find(s => s.id === effectivePurchaseCounterpartyId(p));
      if (supplier?.commission) {
         totalCommission += (p.units * supplier.commission);
      }

      const key = getGroupKey(p.createdAt || '');
      if (!trendMap[key]) trendMap[key] = { purchases: 0, sales: 0 };
      trendMap[key].purchases += aed;

      const supName = supplier?.name || 'Unknown Supplier';
      supplierMap[supName] = (supplierMap[supName] || 0) + aed;

      const locName = icRegions.find(r => r.id === p.locationId)?.name || 'Unknown Location';
      regionMap[locName] = (regionMap[locName] || 0) + aed;
    });

    filteredSales.forEach(s => {
      const aed = dealSaleAed(s);
      totalSalesVol += aed;
      if (s.paymentStatus === 'pending') pendingReceivables += aed;

      const key = getGroupKey(s.createdAt || '');
      if (!trendMap[key]) trendMap[key] = { purchases: 0, sales: 0 };
      trendMap[key].sales += aed;

      const warehouse = icWarehouses.find(w => w.id === s.warehouseId);
      const locName = warehouse ? icRegions.find(r => r.id === warehouse.regionId)?.name || 'Unknown Location' : 'Unknown Location';
      regionMap[locName] = (regionMap[locName] || 0) + aed;
    });

    // Format Trend Data
    const sortedKeys = Object.keys(trendMap).sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
    const trendDataArray = sortedKeys.map(k => ({
      label: k,
      purchases: trendMap[k].purchases,
      sales: trendMap[k].sales
    }));

    // Format Supplier Data
    const maxSupplierVol = Math.max(...Object.values(supplierMap), 1);
    const supplierDataArray = Object.entries(supplierMap)
      .map(([name, volume]) => ({ name, volume, percentage: (volume / maxSupplierVol) * 100 }))
      .sort((a, b) => b.volume - a.volume);

    // Format Region Data
    const maxRegionVol = Math.max(...Object.values(regionMap), 1);
    const regionDataArray = Object.entries(regionMap)
      .map(([name, volume]) => ({ name, volume, percentage: (volume / maxRegionVol) * 100 }))
      .sort((a, b) => b.volume - a.volume);

    const activeBranch = branches.find(b => b.slug === currentSlug)
      || allBranches.find(b => b.slug === currentSlug);
    const activeBranchId = activeBranch?.id;

    const allowedWarehouseIds = new Set(
      icWarehouses
        .filter(w => !branchSlug ? !w.branchId : w.branchId === activeBranchId)
        .map(w => w.id),
    );
    const metalOnHand = icWarehouses
      .filter(w => allowedWarehouseIds.has(w.id))
      .reduce(
        (sum, w) => sum + computeWarehouseMetalGramsOnHand(icPurchases, scopedSales, w.id, w.openingMetalG),
        0,
      );
    const metalPurchasedG = sumMetalWeightG(filteredPurchases);
    const metalSoldG = sumMetalSaleWeightG(filteredSales);
    const cashPurchases = filteredPurchases.filter(p => p.settlementMode !== 'metal').length;
    const metalPurchases = filteredPurchases.filter(p => p.settlementMode === 'metal').length;
    const cashSales = filteredSales.filter(s => s.settlementMode !== 'metal').length;
    const metalSales = filteredSales.filter(s => s.settlementMode === 'metal').length;
    const dealPl = computeDealProfit({
      purchases: icPurchases.filter(p => !p.warehouseId || allowedWarehouseIds.has(p.warehouseId)),
      sales: scopedSales.filter(s => !s.warehouseId || allowedWarehouseIds.has(s.warehouseId)),
      range,
      warehouses: icWarehouses.filter(w => allowedWarehouseIds.has(w.id)),
    });

    return {
      kpis: {
        totalPurchaseVol,
        totalSalesVol,
        pendingPayables,
        pendingReceivables,
        totalCommission,
        metalOnHand,
        metalPurchasedG,
        metalSoldG,
        cashPurchases,
        metalPurchases,
        cashSales,
        metalSales,
        cashGrossProfitAed: dealPl.cashGrossProfitAed,
        metalProfitAed: dealPl.metalProfitAed,
        metalProfitInr: dealPl.metalProfitInr,
        txnCount: filteredPurchases.length + filteredSales.length,
      },
      trendData: trendDataArray,
      supplierData: supplierDataArray,
      regionData: regionDataArray
    };
  }, [filteredPurchases, filteredSales, icPurchases, scopedSales, icSuppliers, icRegions, icWarehouses, branchSlug, branches, allBranches, currentSlug, range, dateFilter]);

  return (
    <PageShell>
      <AsicPageHeader title="Dashboard" />

      <ICTransferDateFilterBar
        dateFilter={dateFilter}
        setDateFilter={setDateFilter}
        customStartDate={customStartDate}
        setCustomStartDate={setCustomStartDate}
        customEndDate={customEndDate}
        setCustomEndDate={setCustomEndDate}
      />

      <AsicKpiStrip
        columns={4}
        metrics={[
          ...buildICTransferMetalOnHandPlMetrics({
            currentMetalG: kpis.metalOnHand,
            cashGrossProfitAed: kpis.cashGrossProfitAed,
            metalProfitAed: kpis.metalProfitAed,
            metalProfitInr: kpis.metalProfitInr,
            rangeLabel,
          }),
          {
            label: 'Deals in range',
            value: kpis.txnCount.toLocaleString(),
            hint: `${kpis.cashPurchases + kpis.metalPurchases} purchases · ${kpis.cashSales + kpis.metalSales} sales`,
          },
        ]}
      />

      <ICTransferDealBookKpiStrips
        books={tradeBookKpis}
        rangeLabel={rangeLabel}
        flow="combined"
        countHint={tradeCountHint}
        inrLedgerStatus={inrLedgerStatus}
        inrLedgerLinked={'accountFound' in tradeBookKpis.inr ? tradeBookKpis.inr.accountFound !== false : true}
        inrLedgerLinkPending={inrLedgerLinkPending}
        inrLedgerReconcileAllowed={inrLedgerReconcileAllowed}
      />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <TrendChart data={trendData} />
        </div>
        <div className="lg:col-span-4 flex flex-col gap-3">
          <RankingList title="Top Suppliers (By Volume)" data={supplierData} colorClass="bg-accent" />
          <RankingList title="Warehouse Activity (By Volume)" data={regionData} colorClass="bg-emerald-400" />
        </div>
      </div>
    </PageShell>
  );
}
