/**
 * Frozen net-cash-flow invested amounts.
 *
 * "Invested" is the net money the user put in (buys minus sells, at the
 * price actually paid), converted once at the FX rate of each transaction
 * and never revalued afterwards. Only the current value moves with the
 * exchange rate; the invested amount only changes when the user trades.
 *
 * - MXN: GBM trades are already in pesos (fx 1). USD trades use the
 *   fx_rate stored on the transaction; old USD rows stored with fx_rate 1
 *   (see TransactionsTable currency inference) fall back to the USD-MXN
 *   daily close on the transaction date.
 * - USD: USD trades contribute their dollar amount as-is. MXN trades are
 *   divided by the USD-MXN daily close on the transaction date, so the
 *   figure is frozen as of each trade. A trade made today uses the latest
 *   close available, which settles to that day's close once the nightly
 *   price sync stores it; the wobble is bounded to one day's FX move on
 *   recent trades, in the USD view only.
 *
 * Fees are intentionally excluded, matching the previous history-based
 * invested figure (get_portfolio_history net cash flow), so this change
 * only freezes the FX treatment and does not redefine the amount.
 */

import { type SplitEvent, splitFactorFor } from './reconciliation';
import type { HistoryDataPoint } from './timeWeightedReturn';

export interface FrozenInvestedTransaction {
  ticker: string;
  type: 'BUY' | 'SELL';
  quantity: number;
  price_per_unit: number;
  fx_rate: number | null;
  date: string;
}

export interface FrozenInvested {
  frozenInvestedMXN: number;
  frozenInvestedUSD: number;
}

export interface UsdMxnClose {
  date: string;
  close: number;
}

export interface PositionCostAndRealized {
  costBasisByTicker: Map<string, { costMXN: number; costUSD: number }>;
  realizedByTicker: Map<string, { realizedMXN: number; realizedUSD: number }>;
  totalRealizedMXN: number;
  totalRealizedUSD: number;
}

/**
 * Latest USD-MXN daily close on or before `date` (YYYY-MM-DD).
 *
 * When `date` precedes every stored close, falls back to the earliest
 * positive historical close so older transactions stay frozen rather than
 * drifting with today's live rate.
 */
function rateOnDate(
  closes: UsdMxnClose[],
  date: string,
  fallbackRate: number,
): number {
  const safeFallback =
    Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : 20;
  if (closes.length === 0) return safeFallback;

  const targetDate = date.slice(0, 10);
  let rate: number | null = null;
  let earliestPositive: number | null = null;

  for (const c of closes) {
    if (!Number.isFinite(c.close) || c.close <= 0) continue;
    if (earliestPositive === null) {
      earliestPositive = c.close;
    }
    if (c.date <= targetDate) {
      rate = c.close;
    } else {
      break;
    }
  }

  return rate ?? earliestPositive ?? safeFallback;
}

function sortClosesAsc(closes: UsdMxnClose[]): UsdMxnClose[] {
  return [...closes].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );
}

interface TxCashFlow {
  txDate: string;
  sign: 1 | -1;
  amountMXN: number;
  amountUSD: number;
  currency: 'USD' | 'MXN';
}

function txCashFlows(
  tx: FrozenInvestedTransaction,
  currencyByTicker: Map<string, 'USD' | 'MXN'>,
  sortedCloses: UsdMxnClose[],
  safeFallback: number,
): TxCashFlow | null {
  const amount = tx.quantity * tx.price_per_unit;
  if (!Number.isFinite(amount)) return null;

  const txDate = tx.date.slice(0, 10);
  const upperTicker = tx.ticker.toUpperCase();
  const currency =
    currencyByTicker.get(tx.ticker) ??
    (upperTicker.endsWith(':BMV') || upperTicker.endsWith('.MX')
      ? 'MXN'
      : 'USD');
  const rate = rateOnDate(sortedCloses, txDate, safeFallback);

  // MXN: USD trades convert at their stored rate (or the daily close
  // when the stored rate is missing); MXN trades are already pesos.
  const fxForMxn =
    currency === 'USD'
      ? tx.fx_rate != null && tx.fx_rate >= 2
        ? tx.fx_rate
        : rate
      : 1;
  const amountMXN = amount * fxForMxn;

  // USD: USD trades contribute dollars as-is; MXN trades divide by the
  // daily close on the transaction date.
  const amountUSD = currency === 'MXN' ? amount / rate : amount;
  const sign: 1 | -1 = tx.type === 'BUY' ? 1 : -1;

  return { txDate, sign, amountMXN, amountUSD, currency };
}

export function calculateFrozenInvested(
  transactions: FrozenInvestedTransaction[],
  currencyByTicker: Map<string, 'USD' | 'MXN'>,
  usdMxnCloses: UsdMxnClose[],
  fallbackRate: number,
): FrozenInvested {
  const safeFallback =
    Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : 20;
  const sortedCloses = sortClosesAsc(usdMxnCloses);

  let frozenInvestedMXN = 0;
  let frozenInvestedUSD = 0;

  for (const tx of transactions) {
    const flow = txCashFlows(tx, currencyByTicker, sortedCloses, safeFallback);
    if (!flow) continue;
    frozenInvestedMXN += flow.sign * flow.amountMXN;
    frozenInvestedUSD += flow.sign * flow.amountUSD;
  }

  return { frozenInvestedMXN, frozenInvestedUSD };
}

/**
 * Rewrites `investedMXN` and `investedUSD` on a daily history series using
 * frozen historical FX cash flows per transaction date.
 *
 * On days with no trades, `curr.invested - prev.invested === 0` in both
 * currencies, preventing daily FX moves from being treated as phantom
 * deposits/withdrawals by time-weighted return calculations.
 */
export function applyFrozenInvestedToHistory(
  history: HistoryDataPoint[],
  transactions: FrozenInvestedTransaction[],
  currencyByTicker: Map<string, 'USD' | 'MXN'>,
  usdMxnCloses: UsdMxnClose[],
  fallbackRate: number,
): HistoryDataPoint[] {
  if (!history || history.length === 0) return [];

  const safeFallback =
    Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : 20;
  const sortedCloses = sortClosesAsc(usdMxnCloses);

  const flows: TxCashFlow[] = [];
  for (const tx of transactions) {
    const flow = txCashFlows(tx, currencyByTicker, sortedCloses, safeFallback);
    if (flow) flows.push(flow);
  }
  flows.sort((a, b) =>
    a.txDate < b.txDate ? -1 : a.txDate > b.txDate ? 1 : 0,
  );

  let txIdx = 0;
  let cumMXN = 0;
  let cumUSD = 0;

  return history.map((point) => {
    while (txIdx < flows.length && flows[txIdx].txDate <= point.date) {
      cumMXN += flows[txIdx].sign * flows[txIdx].amountMXN;
      cumUSD += flows[txIdx].sign * flows[txIdx].amountUSD;
      txIdx += 1;
    }
    return {
      ...point,
      investedMXN: cumMXN,
      investedUSD: cumUSD,
    };
  });
}

/**
 * Computes per-ticker cost basis and realized P&L in both MXN and USD using
 * the same gross cash flow and historical FX rules as `calculateFrozenInvested`
 * and split-adjusted share quantities matching `public.split_factor`.
 *
 * Guarantees the accounting identity in both currencies:
 * totalValue - frozenInvested === unrealizedPL + realizedPL.
 */
export function calculatePositionCostAndRealized(
  transactions: (FrozenInvestedTransaction & {
    id?: string;
    created_at?: string | null;
  })[],
  currencyByTicker: Map<string, 'USD' | 'MXN'>,
  usdMxnCloses: UsdMxnClose[],
  fallbackRate: number,
  splits: SplitEvent[] = [],
): PositionCostAndRealized {
  const safeFallback =
    Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : 20;
  const sortedCloses = sortClosesAsc(usdMxnCloses);

  const sortedTxs = [...transactions].sort((a, b) => {
    const dateA = a.date;
    const dateB = b.date;
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const createdA = a.created_at ?? '';
    const createdB = b.created_at ?? '';
    if (createdA !== createdB) return createdA < createdB ? -1 : 1;
    const idA = a.id ?? '';
    const idB = b.id ?? '';
    if (idA !== idB) return idA < idB ? -1 : 1;
    return 0;
  });

  const stateByTicker = new Map<
    string,
    {
      shares: number;
      costMXN: number;
      costUSD: number;
      realizedMXN: number;
      realizedUSD: number;
    }
  >();

  let totalRealizedMXN = 0;
  let totalRealizedUSD = 0;

  for (const tx of sortedTxs) {
    const flow = txCashFlows(tx, currencyByTicker, sortedCloses, safeFallback);
    if (!flow) continue;

    const factor = splitFactorFor(splits, tx.ticker, flow.txDate);
    const qty = tx.quantity * factor;
    if (!Number.isFinite(qty)) continue;

    let state = stateByTicker.get(tx.ticker);
    if (!state) {
      state = {
        shares: 0,
        costMXN: 0,
        costUSD: 0,
        realizedMXN: 0,
        realizedUSD: 0,
      };
      stateByTicker.set(tx.ticker, state);
    }

    if (tx.type === 'BUY') {
      state.shares += qty;
      state.costMXN += flow.amountMXN;
      state.costUSD += flow.amountUSD;
    } else if (tx.type === 'SELL') {
      const ratio = state.shares > 0 ? qty / state.shares : 0;
      const soldCostMXN = state.costMXN * ratio;
      const soldCostUSD = state.costUSD * ratio;

      const realizedMXN = flow.amountMXN - soldCostMXN;
      const realizedUSD = flow.amountUSD - soldCostUSD;

      state.realizedMXN += realizedMXN;
      state.realizedUSD += realizedUSD;
      totalRealizedMXN += realizedMXN;
      totalRealizedUSD += realizedUSD;

      state.costMXN -= soldCostMXN;
      state.costUSD -= soldCostUSD;
      state.shares -= qty;

      if (state.shares <= 1e-6) {
        state.costMXN = 0;
        state.costUSD = 0;
      }
    }
  }

  const costBasisByTicker = new Map<
    string,
    { costMXN: number; costUSD: number }
  >();
  const realizedByTicker = new Map<
    string,
    { realizedMXN: number; realizedUSD: number }
  >();

  for (const [ticker, state] of stateByTicker) {
    costBasisByTicker.set(ticker, {
      costMXN: state.costMXN,
      costUSD: state.costUSD,
    });
    realizedByTicker.set(ticker, {
      realizedMXN: state.realizedMXN,
      realizedUSD: state.realizedUSD,
    });
  }

  return {
    costBasisByTicker,
    realizedByTicker,
    totalRealizedMXN,
    totalRealizedUSD,
  };
}
