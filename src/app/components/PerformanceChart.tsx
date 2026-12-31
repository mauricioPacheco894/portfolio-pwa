'use client';

import { format, parseISO, startOfYear, subDays, subMonths, subYears } from 'date-fns';
import { es } from 'date-fns/locale';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  AreaChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  appendLivePointToHistory,
  calculateTimeWeightedReturn,
  type HistoryDataPoint,
} from '@/utils/timeWeightedReturn';

type TimeRange = '1D' | '1W' | '1M' | 'YTD' | '1Y' | 'ALL';

const VALID_RANGES: readonly TimeRange[] = ['1D', '1W', '1M', 'YTD', '1Y', 'ALL'];

export interface IntradayPoint {
  date: string;
  timestamp: number;
  valueUSD: number;
  valueMXN: number;
  investedUSD: number;
  investedMXN: number;
}

interface ChartDataPoint {
  date: Date;
  dateStr: string;
  timestamp: number;
  value: number;
  invested: number;
  formattedDate: string;
  dailyChange: number;
  dailyChangePercent: number;
}

interface PerformanceChartProps {
  currentValue: number;
  totalInvested: number;
  currency: 'USD' | 'MXN';
  showValues: boolean;
  historyData: HistoryDataPoint[];
  intradayData?: IntradayPoint[];
  isLoadingIntraday?: boolean;
}

const EMPTY_HISTORY: HistoryDataPoint[] = [];
const EMPTY_INTRADAY: IntradayPoint[] = [];

function isValidDate(d: Date): boolean {
  return Number.isFinite(d.getTime());
}

function safeFormat(d: Date, pattern: string): string {
  if (!isValidDate(d)) return '';
  try {
    return format(d, pattern, { locale: es });
  } catch {
    return '';
  }
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ payload?: ChartDataPoint }>;
  onHoverChange: (point: ChartDataPoint | null) => void;
}

// Custom Tooltip component to handle both the floating date badge and syncing state
// without triggering render loops from volatile Recharts payload references.
const CustomTooltip = ({ active, payload, onHoverChange }: CustomTooltipProps) => {
  const point =
    active && payload && payload.length > 0 ? (payload[0]?.payload ?? null) : null;
  const pointTs = point?.timestamp ?? null;
  const pointVal = point?.value ?? null;
  const pointRef = useRef<ChartDataPoint | null>(point);

  useEffect(() => {
    pointRef.current = point;
  });

  useEffect(() => {
    if (active && pointTs !== null && pointVal !== null && pointRef.current) {
      onHoverChange(pointRef.current);
    } else {
      onHoverChange(null);
    }
  }, [active, pointTs, pointVal, onHoverChange]);

  if (point) {
    return (
      <div className="bg-zinc-900 dark:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs px-2.5 py-1.5 rounded shadow-lg transform -translate-y-4 z-50">
        {point.formattedDate}
      </div>
    );
  }
  return null;
};

export default function PerformanceChart({
  currentValue,
  totalInvested,
  currency,
  showValues,
  historyData = EMPTY_HISTORY,
  intradayData = EMPTY_INTRADAY,
  isLoadingIntraday = false,
}: PerformanceChartProps) {
  const [activeRange, setActiveRange] = useState<TimeRange>('YTD');
  const [hoverData, setHoverData] = useState<ChartDataPoint | null>(null);
  const [isMouseInChart, setIsMouseInChart] = useState(false);
  const [mountedNowMs, setMountedNowMs] = useState<number | null>(null);

  useEffect(() => {
    setMountedNowMs(Date.now());
    const saved = localStorage.getItem('portfolioActiveRange');
    if (saved && (VALID_RANGES as readonly string[]).includes(saved)) {
      setActiveRange(saved as TimeRange);
    }
  }, []);

  const handleRangeChange = (range: TimeRange) => {
    setActiveRange(range);
    setHoverData(null);
    localStorage.setItem('portfolioActiveRange', range);
  };

  const handleHoverChange = useCallback((point: ChartDataPoint | null) => {
    setHoverData((prev) => {
      if (!point) return prev === null ? prev : null;
      if (
        prev &&
        prev.timestamp === point.timestamp &&
        prev.value === point.value
      ) {
        return prev;
      }
      return point;
    });
  }, []);

  // Hold-to-compare: pixel-based drag using an HTML overlay
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const [isMouseDown, setIsMouseDown] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
  const [dragEndIdx, setDragEndIdx] = useState<number | null>(null);
  const [dragContainerWidth, setDragContainerWidth] = useState<number>(0);

  // Map the real history data (for ALL, 1Y, YTD, 1M, 1W) or intraday data (for 1D)
  const fullData = useMemo<ChartDataPoint[]>(() => {
    if (activeRange === '1D' && intradayData.length > 0) {
      const validTicks = intradayData.filter((d) => {
        const dt = new Date(d.timestamp);
        return isValidDate(dt);
      });

      return validTicks.map((d, i) => {
        const dt = new Date(d.timestamp);
        const value = currency === 'USD' ? d.valueUSD : d.valueMXN;
        const invested = currency === 'USD' ? d.investedUSD : d.investedMXN;

        let dailyChange = 0;
        let dailyChangePercent = 0;

        if (i > 0) {
          const prevValue =
            currency === 'USD'
              ? validTicks[i - 1].valueUSD
              : validTicks[i - 1].valueMXN;
          dailyChange = value - prevValue;
          if (prevValue > 0) {
            dailyChangePercent = (dailyChange / prevValue) * 100;
          }
        }

        return {
          date: dt,
          dateStr: safeFormat(dt, 'yyyy-MM-dd'),
          timestamp: dt.getTime(),
          value,
          invested,
          formattedDate: safeFormat(dt, 'h:mm a'),
          dailyChange,
          dailyChangePercent,
        };
      });
    }

    if (historyData.length === 0) return [];

    const mappedData: ChartDataPoint[] = [];
    for (let i = 0; i < historyData.length; i++) {
      const d = historyData[i];
      const dt = parseISO(d.date);
      if (!isValidDate(dt)) continue;

      const value = currency === 'USD' ? d.valueUSD : d.valueMXN;
      const invested = currency === 'USD' ? d.investedUSD : d.investedMXN;

      let dailyChange = 0;
      let dailyChangePercent = 0;

      if (mappedData.length > 0) {
        const prev = mappedData[mappedData.length - 1];
        const currentProfit = value - invested;
        const prevProfit = prev.value - prev.invested;
        dailyChange = currentProfit - prevProfit;
        if (prev.value > 0) {
          dailyChangePercent = (dailyChange / prev.value) * 100;
        }
      }

      mappedData.push({
        date: dt,
        dateStr: d.date,
        timestamp: dt.getTime(),
        value,
        invested,
        formattedDate: d.formattedDate,
        dailyChange,
        dailyChangePercent,
      });
    }

    if (mountedNowMs !== null && mappedData.length > 0 && activeRange !== '1D') {
      const now = new Date(mountedNowMs);
      const todayStr = safeFormat(now, 'yyyy-MM-dd');
      const lastPt = mappedData[mappedData.length - 1];

      if (lastPt.dateStr === todayStr) {
        const prevPt =
          mappedData.length >= 2 ? mappedData[mappedData.length - 2] : null;
        const dailyChange = prevPt
          ? currentValue - totalInvested - (prevPt.value - prevPt.invested)
          : 0;
        const dailyChangePercent =
          prevPt && prevPt.value > 0 ? (dailyChange / prevPt.value) * 100 : 0;

        mappedData[mappedData.length - 1] = {
          ...lastPt,
          value: currentValue,
          invested: totalInvested,
          dailyChange,
          dailyChangePercent,
        };
      } else {
        const currentProfit = currentValue - totalInvested;
        const prevProfit = lastPt.value - lastPt.invested;
        const dailyChange = currentProfit - prevProfit;
        const dailyChangePercent =
          lastPt.value > 0 ? (dailyChange / lastPt.value) * 100 : 0;

        mappedData.push({
          date: now,
          dateStr: todayStr,
          timestamp: now.getTime(),
          value: currentValue,
          invested: totalInvested,
          formattedDate: safeFormat(now, 'd MMM yyyy'),
          dailyChange,
          dailyChangePercent,
        });
      }
    }

    return mappedData;
  }, [
    historyData,
    currency,
    currentValue,
    totalInvested,
    activeRange,
    intradayData,
    mountedNowMs,
  ]);

  const referenceToday = useMemo(() => {
    if (mountedNowMs !== null) return new Date(mountedNowMs);
    if (historyData.length > 0) {
      const parsed = parseISO(historyData[historyData.length - 1].date);
      if (isValidDate(parsed)) return parsed;
    }
    return new Date(0);
  }, [mountedNowMs, historyData]);

  // Filter data based on selected range, including the base point on or before
  // startDateStr so the plotted start matches calculateTimeWeightedReturn.
  const chartData = useMemo(() => {
    if (fullData.length === 0) return [];

    let startDate: Date;

    switch (activeRange) {
      case '1D':
        if (intradayData.length > 0) {
          return fullData;
        }
        return fullData.slice(-2);
      case '1W':
        startDate = subDays(referenceToday, 7);
        break;
      case '1M':
        startDate = subMonths(referenceToday, 1);
        break;
      case 'YTD':
        startDate = startOfYear(referenceToday);
        break;
      case '1Y':
        startDate = subYears(referenceToday, 1);
        break;
      case 'ALL':
        return fullData;
    }

    const startDateStr = safeFormat(startDate, 'yyyy-MM-dd');
    let baseIdx = -1;
    for (let i = 0; i < fullData.length; i++) {
      if (fullData[i].dateStr <= startDateStr) baseIdx = i;
      else break;
    }
    if (baseIdx < 0) baseIdx = 0;
    const sliced = fullData.slice(baseIdx);
    return sliced.length > 0 ? sliced : fullData.slice(-1);
  }, [fullData, activeRange, intradayData.length, referenceToday]);

  // Map pixel X to the nearest data index
  const getDataIndexFromPixelX = useCallback(
    (pixelX: number): number => {
      const container = chartContainerRef.current;
      if (!container || chartData.length <= 1) return 0;
      const containerWidth = container.offsetWidth;
      if (containerWidth <= 0) return 0;
      const clampedX = Math.max(0, Math.min(pixelX, containerWidth));
      const ratio = clampedX / containerWidth;
      const index = Math.round(ratio * (chartData.length - 1));
      return Math.max(0, Math.min(index, chartData.length - 1));
    },
    [chartData],
  );

  // Mouse handlers — drag only activates after moving 15px+ while holding
  const dragStartPixelRef = useRef<number | null>(null);
  const pendingDragIdxRef = useRef<number | null>(null);
  const DRAG_THRESHOLD = 15; // pixels before entering drag mode

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const container = chartContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const idx = getDataIndexFromPixelX(x);

      // Don't enter drag mode yet — just record start position
      dragStartPixelRef.current = x;
      pendingDragIdxRef.current = idx;
      setDragContainerWidth(container.offsetWidth);
      setIsMouseDown(true);
    },
    [getDataIndexFromPixelX],
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const container = chartContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));

      // If mouse is down but we haven't entered drag mode yet, check threshold
      if (dragStartPixelRef.current !== null && !isDragging) {
        const distance = Math.abs(x - dragStartPixelRef.current);
        if (distance >= DRAG_THRESHOLD) {
          // Now enter drag mode
          setIsDragging(true);
          setDragContainerWidth(rect.width);
          setDragStartIdx(pendingDragIdxRef.current);
          setDragEndIdx(getDataIndexFromPixelX(x));
          setHoverData(null);
        }
        return;
      }

      // Already dragging — update end position
      if (isDragging) {
        setDragEndIdx(getDataIndexFromPixelX(x));
      }
    },
    [isDragging, getDataIndexFromPixelX],
  );

  // On release, clear everything — go back to normal
  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
    setIsMouseDown(false);
    setDragStartIdx(null);
    setDragEndIdx(null);
    dragStartPixelRef.current = null;
    pendingDragIdxRef.current = null;
  }, []);

  const handleMouseLeave = useCallback(() => {
    if (isDragging) {
      setIsDragging(false);
      setDragStartIdx(null);
      setDragEndIdx(null);
    }
    setIsMouseDown(false);
    dragStartPixelRef.current = null;
    pendingDragIdxRef.current = null;
    setHoverData(null);
    setIsMouseInChart(false);
  }, [isDragging]);

  // Catch mouseup outside the chart
  useEffect(() => {
    if (!isDragging) return;
    const onMouseUp = () => handleMouseUp();
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, [isDragging, handleMouseUp]);

  // Robust detection of mouse leaving chart area (catches fast exits).
  // Attached unconditionally so it still works when data finishes loading.
  useEffect(() => {
    const onDocMouseMove = (e: MouseEvent) => {
      const container = chartContainerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;

      if (inside) {
        setIsMouseInChart((prev) => (prev ? prev : true));
      } else {
        setIsMouseInChart((prev) => (prev ? false : prev));
        setHoverData((prev) => (prev === null ? prev : null));
      }
    };

    document.addEventListener('mousemove', onDocMouseMove);
    return () => document.removeEventListener('mousemove', onDocMouseMove);
  }, []);

  if (historyData.length === 0 && intradayData.length === 0 && !isLoadingIntraday) {
    return null;
  }

  // Determine comparison points
  const firstPoint = chartData[0] ?? null;
  const lastChartPoint = chartData[chartData.length - 1] ?? null;
  const displayPoint = hoverData || lastChartPoint;

  let compareStart = firstPoint;
  let compareEnd = displayPoint;
  let isHoldCompare = false;
  let dragLo = 0;
  let dragHi = 0;

  if (isDragging && dragStartIdx !== null && dragEndIdx !== null) {
    const lo = Math.min(dragStartIdx, dragEndIdx);
    const hi = Math.max(dragStartIdx, dragEndIdx);
    if (lo !== hi && chartData[lo] && chartData[hi]) {
      compareStart = chartData[lo];
      compareEnd = chartData[hi];
      dragLo = lo;
      dragHi = hi;
      isHoldCompare = true;
    }
  }

  let prevCloseValue: number | null = null;
  if (historyData.length > 0) {
    const lastDay = historyData[historyData.length - 1];
    prevCloseValue = currency === 'USD' ? lastDay.valueUSD : lastDay.valueMXN;
  }

  let valueChange = 0;
  let percentChange = 0;

  if (compareStart && compareEnd) {
    if (activeRange === '1D' && !isHoldCompare && prevCloseValue !== null) {
      valueChange = compareEnd.value - prevCloseValue;
      percentChange =
        prevCloseValue > 0 ? (valueChange / prevCloseValue) * 100 : 0;
    } else if (isHoldCompare) {
      if (activeRange === '1D' && intradayData.length > 0) {
        valueChange = compareEnd.value - compareStart.value;
        percentChange =
          compareStart.value > 0 ? (valueChange / compareStart.value) * 100 : 0;
      } else {
        const currentProfit = compareEnd.value - compareEnd.invested;
        const initialProfit = compareStart.value - compareStart.invested;
        valueChange = currentProfit - initialProfit;

        const dragSlice: HistoryDataPoint[] = chartData
          .slice(dragLo, dragHi + 1)
          .map((p) => ({
            date: p.dateStr,
            valueUSD: currency === 'USD' ? p.value : 0,
            valueMXN: currency === 'MXN' ? p.value : 0,
            investedUSD: currency === 'USD' ? p.invested : 0,
            investedMXN: currency === 'MXN' ? p.invested : 0,
            formattedDate: p.formattedDate,
          }));
        percentChange =
          dragSlice.length >= 2
            ? calculateTimeWeightedReturn(dragSlice, dragSlice[0].date, currency) * 100
            : 0;
      }
    } else {
      const currentProfit = compareEnd.value - compareEnd.invested;
      const initialProfit = compareStart.value - compareStart.invested;
      valueChange = currentProfit - initialProfit;

      let rangeStartStr: string;
      switch (activeRange) {
        case '1W':
          rangeStartStr = safeFormat(subDays(referenceToday, 7), 'yyyy-MM-dd');
          break;
        case '1M':
          rangeStartStr = safeFormat(subMonths(referenceToday, 1), 'yyyy-MM-dd');
          break;
        case 'YTD':
          rangeStartStr = safeFormat(startOfYear(referenceToday), 'yyyy-MM-dd');
          break;
        case '1Y':
          rangeStartStr = safeFormat(subYears(referenceToday, 1), 'yyyy-MM-dd');
          break;
        case 'ALL':
          rangeStartStr =
            historyData.length > 0
              ? historyData[0].date
              : safeFormat(referenceToday, 'yyyy-MM-dd');
          break;
        default:
          rangeStartStr = safeFormat(referenceToday, 'yyyy-MM-dd');
      }

      let liveHistory: HistoryDataPoint[] = historyData;
      if (mountedNowMs !== null && historyData.length > 0 && activeRange !== '1D') {
        const todayStr = safeFormat(new Date(mountedNowMs), 'yyyy-MM-dd');
        const lastPt = historyData[historyData.length - 1];
        liveHistory = appendLivePointToHistory(historyData, {
          date: todayStr,
          valueUSD: currency === 'USD' ? currentValue : lastPt.valueUSD,
          valueMXN: currency === 'MXN' ? currentValue : lastPt.valueMXN,
          investedUSD: currency === 'USD' ? totalInvested : lastPt.investedUSD,
          investedMXN: currency === 'MXN' ? totalInvested : lastPt.investedMXN,
        });
      }

      let series: HistoryDataPoint[] = liveHistory;
      if (hoverData) {
        let hoverIdx = -1;
        for (let i = 0; i < liveHistory.length; i++) {
          if (liveHistory[i].date <= hoverData.dateStr) hoverIdx = i;
          else break;
        }
        if (hoverIdx >= 0) series = liveHistory.slice(0, hoverIdx + 1);
      }

      percentChange =
        calculateTimeWeightedReturn(series, rangeStartStr, currency) * 100;
    }
  }

  const isPositive = percentChange >= 0;

  const lineColor = isPositive ? '#10b981' : '#ef4444';
  const gradientId = `colorValue-${activeRange}`;

  const formatCurrency = (val: number) => {
    if (!showValues) return '****';
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency,
    }).format(val);
  };

  const xAxisFormatter = (val: number) => {
    const date = new Date(val);
    if (!isValidDate(date)) return '';
    if (activeRange === '1D') {
      return safeFormat(date, 'h:mm a');
    } else if (activeRange === '1W') {
      return safeFormat(date, 'd MMM');
    } else if (activeRange === '1M' || activeRange === 'YTD' || activeRange === '1Y') {
      return safeFormat(date, 'MMM yyyy');
    } else {
      return safeFormat(date, 'yyyy');
    }
  };

  // Calculate pixel positions for the highlight overlay
  let highlightLeft: number | null = null;
  let highlightWidth: number | null = null;

  if (
    isDragging &&
    dragStartIdx !== null &&
    dragEndIdx !== null &&
    chartData.length > 1 &&
    dragContainerWidth > 0
  ) {
    const lo = Math.min(dragStartIdx, dragEndIdx);
    const hi = Math.max(dragStartIdx, dragEndIdx);
    const startPx = (lo / (chartData.length - 1)) * dragContainerWidth;
    const endPx = (hi / (chartData.length - 1)) * dragContainerWidth;
    highlightLeft = startPx;
    highlightWidth = endPx - startPx;
  }

  const headerValue = isHoldCompare
    ? (compareEnd?.value ?? currentValue)
    : (displayPoint?.value ?? currentValue);

  return (
    <div className="w-full bg-card rounded-xl border border-border shadow-sm p-4 sm:p-6 mb-6">
      {/* Header with big number and percentage */}
      <div className="flex flex-col mb-6">
        <h3 className="text-3xl font-bold text-foreground tracking-tight">
          {formatCurrency(headerValue)}
        </h3>
        <div
          className={`flex items-center gap-2 mt-1 ${isPositive ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
        >
          <span className="font-medium text-lg">
            {valueChange > 0 ? '+' : ''}
            {formatCurrency(valueChange)}
          </span>
          <span className="font-semibold text-lg">
            ({percentChange > 0 ? '+' : ''}
            {showValues ? percentChange.toFixed(2) : '***'}%)
          </span>
          <span className="text-muted-foreground text-sm font-normal ml-2">
            {isHoldCompare && compareStart && compareEnd
              ? `${safeFormat(compareStart.date, 'd MMM yyyy')} – ${safeFormat(compareEnd.date, 'd MMM yyyy')}`
              : activeRange}
          </span>
        </div>
        <div className="text-sm text-muted-foreground mt-1 h-5">
          {!isHoldCompare && displayPoint?.formattedDate}
        </div>
      </div>

      {/* Chart with hold-to-compare overlay */}
      <div
        ref={chartContainerRef}
        className="h-[250px] sm:h-[300px] w-full mt-4 relative select-none [&_.recharts-wrapper]:outline-none [&_.recharts-wrapper]:border-none [&_.recharts-wrapper]:shadow-none [&_.recharts-surface]:outline-none [&_svg]:outline-none [&_*:focus]:outline-none [&_*:focus-visible]:outline-none"
        onMouseDown={(e) => {
          if (activeRange === '1D' && isLoadingIntraday) return;
          e.preventDefault(); // Prevent browser text/element selection
          handleMouseDown(e);
        }}
        onMouseLeave={handleMouseLeave}
      >
        {activeRange === '1D' && isLoadingIntraday ? (
          <div className="w-full h-full flex items-center justify-center">
            <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin"></div>
          </div>
        ) : chartData.length === 0 ? (
          <div className="w-full h-full flex items-center justify-center text-sm text-muted-foreground">
            Sin datos disponibles para este rango
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart
              data={chartData}
              margin={{ top: 5, right: 0, left: 0, bottom: 5 }}
              style={{ outline: 'none', border: 'none' }}
              onMouseLeave={() => setHoverData(null)}
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={lineColor} stopOpacity={0.4} />
                  <stop offset="95%" stopColor={lineColor} stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis
                dataKey="timestamp"
                hide={false}
                tickFormatter={xAxisFormatter}
                axisLine={false}
                tickLine={false}
                tick={{ fill: '#71717a', fontSize: 12 }}
                minTickGap={50}
                dy={10}
                style={{ pointerEvents: 'none' }}
                type="number"
                domain={['dataMin', 'dataMax']}
              />
              <YAxis domain={['auto', 'auto']} hide={true} />
              {activeRange === '1D' && prevCloseValue !== null && (
                <ReferenceLine
                  y={prevCloseValue}
                  stroke="#a1a1aa"
                  strokeDasharray="4 4"
                  label={{
                    position: 'insideTopRight',
                    value: `Cierre ant. ${formatCurrency(prevCloseValue)}`,
                    fill: '#a1a1aa',
                    fontSize: 12,
                    dy: -10,
                  }}
                />
              )}
              {/* Only show tooltip when mouse is in chart and NOT dragging */}
              {!isDragging && isMouseInChart && (
                <Tooltip
                  content={<CustomTooltip onHoverChange={handleHoverChange} />}
                  cursor={{
                    stroke: '#71717a',
                    strokeWidth: 1,
                    strokeDasharray: '4 4',
                  }}
                  isAnimationActive={false}
                  position={{ y: 220 }}
                  wrapperStyle={{ pointerEvents: 'none', zIndex: 100 }}
                />
              )}
              <Area
                type="linear"
                dataKey="value"
                stroke={lineColor}
                fillOpacity={1}
                fill={`url(#${gradientId})`}
                strokeWidth={2}
                activeDot={
                  isDragging || !isMouseInChart
                    ? false
                    : { r: 5, fill: lineColor, stroke: 'white', strokeWidth: 2 }
                }
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        )}

        {/* Overlay — captures mousemove while mouse is pressed (for threshold detection and active dragging) */}
        {(isDragging || isMouseDown) && (
          <div
            className="absolute inset-0"
            style={{
              zIndex: 30,
              cursor: isDragging ? 'col-resize' : 'default',
            }}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
          />
        )}

        {/* Highlight band while holding */}
        {highlightLeft !== null &&
          highlightWidth !== null &&
          highlightWidth > 2 && (
            <div
              className="absolute top-0 bottom-0 pointer-events-none rounded-sm"
              style={{
                zIndex: 15,
                left: `${highlightLeft}px`,
                width: `${highlightWidth}px`,
                background: isPositive
                  ? 'rgba(16, 185, 129, 0.1)'
                  : 'rgba(239, 68, 68, 0.1)',
                borderLeft: `1.5px solid ${isPositive ? 'rgba(16, 185, 129, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
                borderRight: `1.5px solid ${isPositive ? 'rgba(16, 185, 129, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
              }}
            />
          )}
      </div>

      {/* Time Range Selector */}
      <div className="flex items-center gap-2 mt-6 border-t border-border pt-4 overflow-x-auto pb-1 no-scrollbar">
        {VALID_RANGES.map((range) => (
          <button
            key={range}
            onClick={() => handleRangeChange(range)}
            className={`px-3 py-1 rounded-full text-sm font-medium transition-colors whitespace-nowrap ${
              activeRange === range
                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100'
                : 'text-muted-foreground hover:bg-zinc-100 dark:hover:bg-zinc-800/50 hover:text-foreground'
            }`}
          >
            {range}
          </button>
        ))}
      </div>
    </div>
  );
}
