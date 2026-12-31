import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';

/**
 * Pure time-weighted return (TWR) math over a portfolio history series.
 *
 * This module has no server imports on purpose: it runs in client
 * components (the Month/YTD stats are computed in a client hook), so it
 * must never import the Supabase server client (which needs next/headers).
 * The server-side fetch of the series lives in historyCalculations.ts.
 */

export interface HistoryDataPoint {
  date: string; // YYYY-MM-DD
  valueUSD: number;
  valueMXN: number;
  investedUSD: number;
  investedMXN: number;
  formattedDate: string;
}

export interface LiveHistoryPoint {
  date: string; // YYYY-MM-DD
  valueUSD: number;
  valueMXN: number;
  investedUSD: number;
  investedMXN: number;
}

/**
 * Updates the trailing point of a history series with today's live values (if
 * the last history date matches `livePoint.date`) or appends a new point when
 * `livePoint.date` is newer than the last history date.
 */
export function appendLivePointToHistory(
  history: HistoryDataPoint[],
  livePoint: LiveHistoryPoint | null,
): HistoryDataPoint[] {
  if (!livePoint || !history || history.length === 0) return history;

  const last = history[history.length - 1];
  if (livePoint.date < last.date) return history;

  if (livePoint.date === last.date) {
    return [
      ...history.slice(0, -1),
      {
        ...last,
        valueUSD: livePoint.valueUSD,
        valueMXN: livePoint.valueMXN,
        investedUSD: livePoint.investedUSD,
        investedMXN: livePoint.investedMXN,
      },
    ];
  }

  const parsed = parseISO(livePoint.date);
  const formattedDate = Number.isFinite(parsed.getTime())
    ? format(parsed, 'd MMM yyyy', { locale: es })
    : livePoint.date;

  return [
    ...history,
    {
      date: livePoint.date,
      valueUSD: livePoint.valueUSD,
      valueMXN: livePoint.valueMXN,
      investedUSD: livePoint.investedUSD,
      investedMXN: livePoint.investedMXN,
      formattedDate,
    },
  ];
}

/**
 * Time-weighted return of the portfolio from a start date to the end of the
 * series, in the given currency.
 *
 * The history series carries both the portfolio value and the net invested
 * amount per day, so each day's return nets out that day's cash flow. Net
 * inflows (deposits/buys) are treated as start-of-day capital so a large
 * deposit on a small balance cannot explode or invert the daily factor; net
 * outflows (withdrawals/sells) use the end-of-day convention so full
 * liquidations remain well-defined.
 *
 * The base point is the last point on or before `startDate` (never a later
 * point: with gaps in the history, the first point on or after the target
 * would silently measure a shorter, arbitrary period). If the series starts
 * after the target date, the first point is the base.
 */
export function calculateTimeWeightedReturn(
  history: HistoryDataPoint[],
  startDate: string,
  currency: 'USD' | 'MXN',
): number {
  if (!history || history.length < 2) return 0;
  const valueKey = currency === 'USD' ? 'valueUSD' : 'valueMXN';
  const investedKey = currency === 'USD' ? 'investedUSD' : 'investedMXN';

  let baseIndex = -1;
  for (let i = 0; i < history.length; i++) {
    if (history[i].date <= startDate) baseIndex = i;
    else break;
  }
  if (baseIndex < 0) baseIndex = 0;
  if (baseIndex >= history.length - 1) return 0;

  let factor = 1;
  for (let i = baseIndex + 1; i < history.length; i++) {
    const prev = history[i - 1];
    const curr = history[i];
    const prevValue = prev[valueKey];
    const currValue = curr[valueKey];
    const cashFlow = curr[investedKey] - prev[investedKey];

    if (cashFlow > 0) {
      const denom = prevValue + cashFlow;
      if (denom > 0 && currValue >= 0) {
        factor *= currValue / denom;
      }
    } else if (prevValue > 0) {
      const numer = currValue - cashFlow;
      if (numer >= 0) {
        factor *= numer / prevValue;
      }
    }
  }
  return factor - 1;
}
