'use client';

/**
 * Portfolio Dashboard Component
 *
 * Main client component for displaying portfolio data with currency toggle.
 * Handles USD/MXN conversion for display and consolidates holdings for charts.
 */

import { ChevronDown, ChevronLeft, ChevronUp, Eye, EyeOff } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

import { ErrorBoundary } from '@/components/ErrorBoundary';
import { usePortfolioCalculations } from '@/hooks/usePortfolioCalculations';
import { AssetPosition, TickerHistory } from '@/types/portfolio';
import { Database } from '@/types/supabase';
import { getPortfolioIntraday } from '@/utils/intradayCalculations';
import { PositionMismatch } from '@/utils/reconciliation';
import { HistoryDataPoint } from '@/utils/timeWeightedReturn';

import AddTransactionForm from './AddTransactionForm';
import { Header } from './Header';
import PaginationControls from './PaginationControls';
import PerformanceChart, { type IntradayPoint } from './PerformanceChart';
import PortfolioActions from './PortfolioActions';
import PortfolioChartModal from './PortfolioChartModal';
import PortfolioHeaderStats from './PortfolioHeaderStats';
import PortfolioManagementTable from './PortfolioManagementTable';
import TransactionFilters from './TransactionFilters';
import TransactionsTable from './TransactionsTable';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type Portfolio = Database['public']['Tables']['portfolios']['Row'];

const EMPTY_INTRADAY: IntradayPoint[] = [];

interface PortfolioDashboardProps {
  portfolio: Portfolio;
  holdings: AssetPosition[];
  transactions: Transaction[];
  uniqueTickers: string[];
  usdMxnRate: number;
  totalRealizedPnlUSD: number;
  totalRealizedPnlMXN: number;
  /** Per-asset summarized history (desktop expanded detail). */
  tickerHistory: Record<string, TickerHistory>;
  pagination: { page: number; totalPages: number };
  historyData: HistoryDataPoint[];
  /** Tickers where the positions RPC disagrees with the raw transactions. */
  reconciliationMismatches?: PositionMismatch[];
  /** Frozen net-cash-flow invested (see src/utils/frozenInvested.ts). */
  frozenInvestedMXN?: number | null;
  frozenInvestedUSD?: number | null;
}

export default function PortfolioDashboard({
  portfolio,
  holdings,
  transactions,
  uniqueTickers,
  usdMxnRate,
  totalRealizedPnlUSD,
  totalRealizedPnlMXN,
  tickerHistory,
  pagination,
  historyData,
  reconciliationMismatches = [],
  frozenInvestedMXN = null,
  frozenInvestedUSD = null,
}: PortfolioDashboardProps) {
  const [currency, setCurrency] = useState<'USD' | 'MXN'>('MXN');
  const [showValues, setShowValues] = useState(true);
  const [intradayData, setIntradayData] = useState<IntradayPoint[] | null>(null);
  const [isLoadingIntraday, setIsLoadingIntraday] = useState(true);
  // Monto de aporte para el modo "Aportar Dinero" (vive aquí para que el
  // hook calcule las propuestas de depósito con la meta guardada).
  const [depositAmount, setDepositAmount] = useState<string>('5000');

  const liveValues = useMemo(() => {
    if (!intradayData || intradayData.length === 0) return null;
    const lastTick = intradayData[intradayData.length - 1];
    return {
      valueUSD: lastTick.valueUSD,
      valueMXN: lastTick.valueMXN,
    };
  }, [intradayData]);

  // Use the custom hook to calculate all totals
  const {
    exchangeRate,
    totalValue: dbTotalValue,
    totalInvested: dbTotalInvested,
    realizedPL,
    consolidatedAssetsForChart,
    consolidatedPositions,
    strategySuggestions,
    depositProposals,
    rebalanceProposals,
    otherPnL,
    monthlyReturn,
    ytdReturn,
  } = usePortfolioCalculations(
    holdings,
    portfolio,
    currency,
    usdMxnRate,
    totalRealizedPnlUSD,
    totalRealizedPnlMXN,
    historyData,
    depositAmount,
    frozenInvestedMXN,
    frozenInvestedUSD,
    liveValues,
  );

  // Sync with live intraday data if available (most recent Yahoo Finance 15m tick).
  // Intraday only refreshes the current VALUE. The invested amount is the
  // frozen net cash flow and must not move with the exchange rate, so it
  // is never overwritten here.
  let totalValue = dbTotalValue;
  const totalInvested = dbTotalInvested;

  if (liveValues) {
    totalValue = currency === 'USD' ? liveValues.valueUSD : liveValues.valueMXN;
  }

  const totalProfit = totalValue - totalInvested;
  const percentage = totalInvested > 0 ? (totalProfit / totalInvested) * 100 : 0;
  const unrealizedPL = totalProfit - realizedPL - (otherPnL || 0);

  useEffect(() => {
    let isMounted = true;
    getPortfolioIntraday(portfolio.id)
      .then((data) => {
        if (isMounted) {
          setIntradayData(data);
          setIsLoadingIntraday(false);
        }
      })
      .catch((err) => {
        // Sin intradía seguimos con los totales de la BD; limpiar a arreglo vacío
        // evita dejar intradayData en null permanentemente.
        console.error('[intraday] Error al cargar datos intradía:', err);
        if (isMounted) {
          setIntradayData([]);
          setIsLoadingIntraday(false);
        }
      });
    return () => {
      isMounted = false;
    };
  }, [portfolio.id]);

  useEffect(() => {
    const saved = localStorage.getItem('portfolio_currency');
    if (saved === 'USD' || saved === 'MXN') {
      setCurrency(saved);
    }
    const savedVis = localStorage.getItem('portfolio_visibility');
    if (savedVis === 'hidden') {
      setShowValues(false);
    }
  }, []);

  const toggleVisibility = () => {
    const newVal = !showValues;
    setShowValues(newVal);
    localStorage.setItem('portfolio_visibility', newVal ? 'visible' : 'hidden');
  };

  const updateCurrency = (newCurrency: 'USD' | 'MXN') => {
    setCurrency(newCurrency);
    localStorage.setItem('portfolio_currency', newCurrency);
  };



  return (
    <div className="min-h-screen bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-background dark:to-zinc-900/50">
      <Header />
      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {reconciliationMismatches.length > 0 && (
          <div
            role="alert"
            className="mb-6 rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300"
          >
            <p className="font-semibold">
              Advertencia: las posiciones no coinciden con el historial de transacciones.
            </p>
            <ul className="mt-1 list-disc pl-5">
              {reconciliationMismatches.map((m) => (
                <li key={m.ticker}>
                  {m.ticker}: transacciones{' '}
                  {m.fromTransactions.toLocaleString('es-MX', {
                    maximumFractionDigits: 6,
                  })}{' '}
                  · posiciones{' '}
                  {m.fromRpc.toLocaleString('es-MX', { maximumFractionDigits: 6 })}
                </li>
              ))}
            </ul>
            <p className="mt-1">
              Revisa los datos antes de operar; puede ser un error de captura o del cálculo.
            </p>
          </div>
        )}
        <div className="mb-6">
          <div className="flex flex-col gap-3 sm:gap-6 border-b border-border pb-6 mb-8">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3">
              <div className="flex items-start sm:items-center gap-3 w-full">
                <Link
                  href="/"
                  className="group flex items-center justify-center rounded-full p-2 text-muted-foreground transition-colors hover:bg-muted shrink-0 mt-1 sm:mt-0"
                  aria-label="Volver"
                >
                  <ChevronLeft className="h-6 w-6 transition-transform group-hover:-translate-x-0.5" />
                </Link>
                <div className="flex-1 min-w-0">
                  <PortfolioActions
                    portfolioId={portfolio.id}
                    portfolioName={portfolio.name}
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                <button
                  onClick={toggleVisibility}
                  className="flex items-center justify-center p-2 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                  aria-label={showValues ? 'Ocultar valores' : 'Mostrar valores'}
                  title={showValues ? 'Ocultar valores' : 'Mostrar valores'}
                >
                  {showValues ? <Eye size={18} /> : <EyeOff size={18} />}
                </button>
                <div className="flex items-center bg-muted rounded-lg p-1">
                  <button
                    onClick={() => updateCurrency('USD')}
                    className={`px-3 py-1 rounded-md text-sm font-semibold transition-all ${currency === 'USD'
                      ? 'bg-white dark:bg-primary text-zinc-900 dark:text-white shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                      }`}
                  >
                    USD
                  </button>
                  <button
                    onClick={() => updateCurrency('MXN')}
                    className={`px-3 py-1 rounded-md text-sm font-semibold transition-all ${currency === 'MXN'
                      ? 'bg-white dark:bg-primary text-zinc-900 dark:text-white shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                      }`}
                  >
                    MXN
                  </button>
                </div>
              </div>
            </div>

            <PortfolioHeaderStats
              totalValue={totalValue}
              totalInvested={totalInvested}
              totalProfit={totalProfit}
              realizedPL={realizedPL}
              unrealizedPL={unrealizedPL}
              otherPnL={otherPnL}
              percentage={percentage}
              currency={currency}
              showValues={showValues}
              monthlyReturn={monthlyReturn}
              ytdReturn={ytdReturn}
            />
            </div>
          </div>

        <section className="mb-6">
          <ErrorBoundary
            fallback={
              <div className="w-full bg-card rounded-xl border border-border shadow-sm p-6 mb-6 flex flex-col items-center justify-center text-center gap-3">
                <p className="text-sm text-muted-foreground">
                  No se pudo renderizar la gráfica de rendimiento.
                </p>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="rounded-lg bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 transition-opacity"
                >
                  Recargar página
                </button>
              </div>
            }
          >
            <PerformanceChart
              currentValue={totalValue}
              totalInvested={totalInvested}
              currency={currency}
              showValues={showValues}
              historyData={historyData}
              intradayData={intradayData ?? EMPTY_INTRADAY}
              isLoadingIntraday={isLoadingIntraday}
            />
          </ErrorBoundary>
        </section>

        <section className="mb-6">
          <PortfolioManagementTable
            consolidatedPositions={consolidatedPositions}
            strategySuggestions={strategySuggestions}
            depositProposals={depositProposals}
            rebalanceProposals={rebalanceProposals}
            currentTarget={portfolio.target_allocation || undefined}
            portfolioId={portfolio.id}
            availableTickers={uniqueTickers}
            totalValue={totalValue}
            exchangeRate={exchangeRate}
            currency={currency}
            depositAmount={depositAmount}
            onDepositAmountChange={setDepositAmount}
            tickerHistory={tickerHistory}
            showValues={showValues}
            headerAction={
              <PortfolioChartModal
                holdings={consolidatedAssetsForChart}
                targetAllocation={portfolio.target_allocation || undefined}
                totalValue={totalValue}
              />
            }
          />
        </section>

        <section className="mb-6">
          <DashboardSections
            transactions={transactions}
            portfolioId={portfolio.id}
            pagination={pagination}
            uniqueTickers={uniqueTickers}
            usdMxnRate={usdMxnRate}
            holdings={holdings}
          />
        </section>
      </main>
    </div>
  );
}

/** Historial de transacciones (las posiciones viven ahora en la tabla única
 * "Posiciones y estrategia" de arriba). */
function DashboardSections({
  transactions,
  portfolioId,
  pagination,
  uniqueTickers,
  usdMxnRate,
  holdings,
}: {
  transactions: Transaction[];
  portfolioId: string;
  pagination: { page: number; totalPages: number };
  uniqueTickers: string[];
  usdMxnRate: number;
  holdings: AssetPosition[];
}) {
  const [isTransactionsOpen, setIsTransactionsOpen] = useState(false);

  return (
    <div className="flex flex-col gap-6">
      {/* Transacciones */}
      <div className="rounded-xl border border-border bg-card shadow-sm overflow-hidden">
        <button
          className="w-full flex items-center justify-between px-4 py-4 sm:px-6 bg-card transition-colors hover:bg-muted/50"
          onClick={() => setIsTransactionsOpen(!isTransactionsOpen)}
        >
          <h2 className="text-lg font-semibold text-foreground">Historial de Transacciones</h2>
          <span className="text-muted-foreground bg-muted p-1 rounded-full">
            {isTransactionsOpen ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
          </span>
        </button>
        
        {isTransactionsOpen && (
          <div className="p-4 sm:p-6 border-t border-border">
            <div className="overflow-x-hidden">
              <div className="pb-4 flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between border-b border-border">
                <AddTransactionForm portfolioId={portfolioId} availableTickers={uniqueTickers} usdMxnRate={usdMxnRate} />
                <div className="flex-1 sm:max-w-md">
                  <TransactionFilters />
                </div>
              </div>

              <TransactionsTable
                transactions={transactions}
                portfolioId={portfolioId}
                usdMxnRate={usdMxnRate}
                holdings={holdings}
              />

              <div className="px-6 pb-1">
                <PaginationControls
                  currentPage={pagination.page}
                  totalPages={pagination.totalPages}
                  hasNextPage={pagination.page < pagination.totalPages}
                  hasPrevPage={pagination.page > 1}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
