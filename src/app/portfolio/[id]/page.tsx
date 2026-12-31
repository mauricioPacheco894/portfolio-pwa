/**
 * Portfolio Detail Page (Server Component)
 *
 * Fetches all portfolio data from Supabase RPCs and renders the dashboard.
 * Data sources:
 * - get_portfolio_positions: Holdings with unrealized P&L
 * - get_realized_pnl: Realized gains/losses from closed positions
 * - asset_prices: Exchange rates (USD-MXN)
 */


import { notFound } from 'next/navigation';

import PortfolioDashboard from '@/app/components/PortfolioDashboard';
import { createClient } from '@/lib/supabaseServer';
import { AssetPosition, TickerHistory } from '@/types/portfolio';
import { Database } from '@/types/supabase';
import {
  applyFrozenInvestedToHistory,
  calculateFrozenInvested,
  calculatePositionCostAndRealized,
} from '@/utils/frozenInvested';
import { getPortfolioHistory } from '@/utils/historyCalculations';
import { reconcilePositions, SplitEvent } from '@/utils/reconciliation';
import { buildTickerHistoryMap } from '@/utils/tickerHistory';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type Portfolio = Database['public']['Tables']['portfolios']['Row'];

async function getPortfolio(id: string) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('portfolios')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    console.error('[getPortfolio] Query error:', error.message);
    return null;
  }

  return data as Portfolio;
}

async function getPaginatedTransactions(
  portfolioId: string,
  page: number,
  pageSize: number,
  filters?: { ticker?: string; type?: 'BUY' | 'SELL' | 'ALL' }
) {
  const supabase = await createClient();
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  let query = supabase
    .from('transactions')
    .select('*', { count: 'exact' })
    .eq('portfolio_id', portfolioId);

  if (filters?.ticker) {
    query = query.ilike('ticker', `%${filters.ticker}%`);
  }

  if (filters?.type && filters.type !== 'ALL') {
    query = query.eq('type', filters.type);
  }

  const { data, count, error } = await query
    // Orden determinista: sin el desempate por id, Postgres puede ordenar
    // distinto las filas con la misma fecha entre consultas y una fila del
    // borde entre páginas aparece duplicada o se omite (todas las
    // transacciones de un mismo día comparten timestamp).
    .order('date', { ascending: false })
    .order('id', { ascending: false })
    .range(from, to);

  if (error) {
    console.error('Error fetching paginated transactions', error);
    return { data: [], count: 0 };
  }

  return {
    data: (data as Transaction[]) || [],
    count: count || 0,
  };
}

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

const PAGE_SIZE_ALL = 1000;

/**
 * All the portfolio's transactions (paginated in batches of 1000 to avoid
 * PostgREST's default row cap). Used for frozen invested, historical FX cost
 * basis, realized P&L, reconciliation, and per-asset expanded history.
 */
async function getAllTransactions(portfolioId: string) {
  const supabase = await createClient();
  const rows: Transaction[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('portfolio_id', portfolioId)
      .order('date', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + PAGE_SIZE_ALL - 1);

    if (error) {
      console.error('Error fetching all transactions', error);
      return rows;
    }

    const batch = (data as Transaction[]) || [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE_ALL) break;
    from += PAGE_SIZE_ALL;
  }

  return rows;
}

/**
 * All daily USD-MXN closes (paginated in batches of 1000 so recent FX rates
 * are never truncated once history exceeds 1,000 rows).
 */
async function getAllUsdMxnCloses(): Promise<{
  data: { date: string; close_price: number }[];
  error: { message: string } | null;
}> {
  const supabase = await createClient();
  const rows: { date: string; close_price: number }[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('historical_prices')
      .select('date, close_price')
      .eq('ticker', 'USD-MXN')
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE_ALL - 1);

    if (error) {
      console.error('Error fetching USD-MXN historical closes:', error.message);
      return { data: [], error };
    }

    const batch = (data as { date: string; close_price: number }[]) || [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE_ALL) break;
    from += PAGE_SIZE_ALL;
  }

  return { data: rows, error: null };
}

export default async function Page({ params, searchParams }: Props) {
  const { id } = await params;
  const resolvedSearchParams = await searchParams;

  const page = Number(resolvedSearchParams.page) || 1;
  const pageSize = 10;
  const tickerFilter = resolvedSearchParams.ticker as string | undefined;
  // Only the values the filter UI can send are valid; anything else (a
  // hand-edited query string) is treated as no type filter.
  const typeFilter =
    resolvedSearchParams.type === 'BUY' ||
    resolvedSearchParams.type === 'SELL' ||
    resolvedSearchParams.type === 'ALL'
      ? resolvedSearchParams.type
      : undefined;

  const portfolio = await getPortfolio(id);
  if (!portfolio) {
    return notFound();
  }

  // Fetch all data in parallel
  const supabase = await createClient();
  const [paginatedResult, rpcResult, rateResult, pnlResult, historyData, allTransactions, splitsResult, currenciesResult, fxClosesResult] = await Promise.all([
    getPaginatedTransactions(id, page, pageSize, {
      ticker: tickerFilter,
      type: typeFilter,
    }),
    supabase.rpc('get_portfolio_positions', { p_portfolio_id: id }),
    supabase.from('asset_prices').select('price').eq('ticker', 'USD-MXN').maybeSingle(),
    supabase.rpc('get_realized_pnl', { p_portfolio_id: id }),
    getPortfolioHistory(id),
    getAllTransactions(id),
    // Split events for the positions reconciliation. The table only exists
    // once the splits migration is applied; until then the query fails and
    // the reconciliation runs with no splits (same as the RPCs).
    supabase.from('splits').select('ticker, split_date, ratio'),
    // Currency per ticker, to convert each transaction at its own FX rate.
    supabase.from('asset_prices').select('ticker, currency'),
    // Daily USD-MXN closes, to price MXN trades in USD and to fill in
    // USD trades whose stored fx_rate is missing (old rows stored as 1).
    getAllUsdMxnCloses(),
  ]);

  const { data: transactions, count: totalCount } = paginatedResult;
  const positions = rpcResult.data || [];
  const usdMxnRate = rateResult.data?.price || 20.0;
  const pnlValues = pnlResult.data || [];

  // Split events for the reconciliation and split-aware cost basis (empty when
  // the migration has not been applied yet; the query then fails and runs with no splits).
  const splits: SplitEvent[] = splitsResult.error
    ? []
    : ((splitsResult.data ?? []) as SplitEvent[]);
  if (splitsResult.error) {
    console.error(
      '[splits] Could not load split events (migration may not be applied yet):',
      splitsResult.error.message
    );
  }

  // Frozen net-cash-flow invested: the money actually put in, converted
  // once at each transaction's FX rate. Unlike the raw history RPC (which
  // revalues invested at each day's rate) and the intraday ticks (which
  // revalue it at the live rate), this only changes when the user trades.
  // On any fetch failure the dashboard falls back to the previous logic.
  const currencyByTicker = new Map<string, 'USD' | 'MXN'>(
    (currenciesResult.data || []).map(
      (row: { ticker: string; currency: string | null }) =>
        [row.ticker, row.currency === 'MXN' ? 'MXN' : 'USD'] as const,
    ),
  );
  const usdMxnCloses = (fxClosesResult.data || []).map(
    (row: { date: string; close_price: number }) => ({
      date: row.date,
      close: Number(row.close_price),
    }),
  );

  let frozenInvestedMXN: number | null = null;
  let frozenInvestedUSD: number | null = null;
  let effectiveHistoryData = historyData;
  let costAndRealized: ReturnType<typeof calculatePositionCostAndRealized> | null = null;

  if (!currenciesResult.error && !fxClosesResult.error) {
    const frozen = calculateFrozenInvested(
      allTransactions,
      currencyByTicker,
      usdMxnCloses,
      usdMxnRate,
    );
    frozenInvestedMXN = frozen.frozenInvestedMXN;
    frozenInvestedUSD = frozen.frozenInvestedUSD;

    effectiveHistoryData = applyFrozenInvestedToHistory(
      historyData,
      allTransactions,
      currencyByTicker,
      usdMxnCloses,
      usdMxnRate,
    );

    costAndRealized = calculatePositionCostAndRealized(
      allTransactions,
      currencyByTicker,
      usdMxnCloses,
      usdMxnRate,
      splits,
    );
  }

  // Per-asset summarized history (desktop expanded detail): built from
  // the transactions and the per-asset breakdown that the
  // get_realized_pnl RPC already returns (before, only the totals were
  // passed down).
  const targetKeys = Object.keys(portfolio.target_allocation || {});
  const tickerHistory: Record<string, TickerHistory> = buildTickerHistoryMap(
    allTransactions,
    pnlValues,
    targetKeys,
    usdMxnRate
  );

  if (rpcResult.error) {
    console.error('Error fetching RPC positions:', rpcResult.error);
  }

  // Build realized P&L map and calculate total in USD and MXN
  const pnlMap = new Map<string, number>();
  let totalRealizedPnlUSD = 0;
  let totalRealizedPnlMXN = 0;

  pnlValues.forEach((p: Database['public']['Functions']['get_realized_pnl']['Returns'][0]) => {
    pnlMap.set(p.ticker, p.realized_pnl);
    const isMxn = p.currency === 'MXN';
    totalRealizedPnlUSD += isMxn ? p.realized_pnl / usdMxnRate : p.realized_pnl;
    totalRealizedPnlMXN += isMxn
      ? p.realized_pnl
      : p.realized_pnl_mxn != null
        ? Number(p.realized_pnl_mxn)
        : p.realized_pnl * usdMxnRate;
  });

  if (costAndRealized) {
    totalRealizedPnlUSD = costAndRealized.totalRealizedUSD;
    totalRealizedPnlMXN = costAndRealized.totalRealizedMXN;
  }

  // Transform RPC positions to AssetPosition format
  const holdings: AssetPosition[] = positions.map(
    (pos: Database['public']['Functions']['get_portfolio_positions']['Returns'][0]) => {
      const currency = pos.currency as 'USD' | 'MXN';
      const isMxn = currency === 'MXN';
      const exchangeRate = isMxn ? usdMxnRate : 1.0;

      // Derive market price from value/shares
      let marketPrice = 0;
      if (pos.total_shares > 0) {
        marketPrice = pos.current_value / pos.total_shares;
      }

      const realizedPL = pnlMap.get(pos.ticker) || 0;
      const tickerCost = costAndRealized?.costBasisByTicker.get(pos.ticker);

      // Normalize all values to USD base using frozen historical FX cost when available
      const marketValueGlobal = (pos.current_value || 0) / exchangeRate;
      const totalInvestedGlobal =
        tickerCost != null
          ? tickerCost.costUSD
          : pos.total_invested / exchangeRate;
      const realizedPLGlobal = realizedPL / exchangeRate;
      const plDollarsGlobal = marketValueGlobal - totalInvestedGlobal;
      const totalInvestedMxn =
        tickerCost != null ? tickerCost.costMXN : Number(pos.total_invested_mxn);

      return {
        ticker: pos.ticker,
        totalQuantity: Number(pos.total_shares),
        averageCost: Number(pos.average_buy_price),
        totalInvested: Number(pos.total_invested),
        currentValue: Number(pos.current_value),
        marketPrice,
        plDollars: pos.unrealized_pnl ?? 0,
        plPercentage: pos.unrealized_pnl_percent ?? 0,
        realizedPL: isMxn ? realizedPLGlobal : realizedPL,
        currency,
        // Cantidad negativa = se vendió más de lo comprado (sobreventa).
        // La tabla de posiciones lo usa para mostrar la advertencia.
        isNegative: Number(pos.total_shares) < 0,
        lastUpdated: undefined,
        marketValueGlobal,
        totalInvestedGlobal,
        plDollarsGlobal,
        totalInvestedMxn,
      } as AssetPosition;
    }
  );

  const uniqueTickers = Array.from(new Set(holdings.map((h) => h.ticker)));
  const totalPages = Math.ceil(totalCount / pageSize);

  // Independent reconciliation: the net shares from the raw transactions
  // must match the positions the RPC reports. If they differ, the RPC (or
  // the data) is wrong and the dashboard shows a warning instead of
  // silently trusting the RPC numbers.
  const reconciliationMismatches = reconcilePositions(
    allTransactions,
    holdings,
    splits
  );
  if (reconciliationMismatches.length > 0) {
    console.error(
      '[reconciliation] Positions disagree with transactions:',
      reconciliationMismatches
    );
  }

  // Calculate real Monthly and YTD returns from frozen historyData
  return (
    <PortfolioDashboard
      portfolio={portfolio}
      holdings={holdings}
      transactions={transactions}
      uniqueTickers={uniqueTickers}
      usdMxnRate={usdMxnRate}
      totalRealizedPnlUSD={totalRealizedPnlUSD}
      totalRealizedPnlMXN={totalRealizedPnlMXN}
      tickerHistory={tickerHistory}
      pagination={{ page, totalPages }}
      historyData={effectiveHistoryData}
      reconciliationMismatches={reconciliationMismatches}
      frozenInvestedMXN={frozenInvestedMXN}
      frozenInvestedUSD={frozenInvestedUSD}
    />
  );
}
