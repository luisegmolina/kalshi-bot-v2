import { isBasisProneCategory } from "./marketAnalyzer.js";
import type { LiveTick1s } from "./brtiStream.js";

export interface ChartCandleLike {
  ts?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ChartBasisCalibrationResult {
  unitScale: number;
  basisOffset: number;
  calibrated: boolean;
  calibratedSpot: number | null;
  method: "none" | "open_and_book" | "open_anchor" | "book_implied" | "cached_round";
  impliedBookSpot: number | null;
  openAnchorSpot: number | null;
}

interface CachedBasisEntry {
  basisOffset: number;
  unitScale: number;
  updatedMs: number;
  targetPrice: number;
}

const BASIS_CACHE_MAX_ENTRIES = 120;
const BASIS_CACHE_TTL_MS = 20 * 60_000;
const chartBasisCache = new Map<string, CachedBasisEntry>();

export function clearChartBasisCache(): void {
  chartBasisCache.clear();
}

function getBasisCacheKey(series: string, ticker: string | null): string {
  const s = String(series || "").trim().toUpperCase();
  const tk = String(ticker || "").trim().toUpperCase();
  return tk && !tk.endsWith("-PREVIEW") ? `${s}::${tk}` : s;
}

function readCachedBasis(series: string, ticker: string | null, targetPrice: number | null, nowMs: number): CachedBasisEntry | null {
  const exactKey = getBasisCacheKey(series, ticker);
  const sKey = String(series || "").trim().toUpperCase();
  const entry = chartBasisCache.get(exactKey) || chartBasisCache.get(sKey) || null;
  if (!entry) return null;
  if (nowMs - entry.updatedMs > BASIS_CACHE_TTL_MS) {
    chartBasisCache.delete(exactKey);
    return null;
  }
  if (
    targetPrice != null &&
    targetPrice > 0 &&
    entry.targetPrice > 0 &&
    Math.abs(targetPrice - entry.targetPrice) / entry.targetPrice > 0.06
  ) {
    return null;
  }
  return entry;
}

function writeCachedBasis(
  series: string,
  ticker: string | null,
  basisOffset: number,
  unitScale: number,
  targetPrice: number,
  nowMs: number
): void {
  const exactKey = getBasisCacheKey(series, ticker);
  const sKey = String(series || "").trim().toUpperCase();
  const payload: CachedBasisEntry = { basisOffset, unitScale, updatedMs: nowMs, targetPrice };
  if (chartBasisCache.size >= BASIS_CACHE_MAX_ENTRIES && !chartBasisCache.has(exactKey)) {
    const oldest = chartBasisCache.keys().next().value;
    if (oldest !== undefined) chartBasisCache.delete(oldest);
  }
  chartBasisCache.set(exactKey, payload);
  chartBasisCache.set(sKey, payload);
}

/**
 * Peter Acklam's rational approximation for the inverse standard normal CDF (error < 1.15e-9).
 */
export function inverseNormalCdf(pRaw: number): number {
  const p = Math.max(1e-6, Math.min(1 - 1e-6, pRaw));
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.383577518672690e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239e0;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838e0;
  const c4 = -2.549732539343734e0;
  const c5 = 4.374664141464968e0;
  const c6 = 2.938163982698783e0;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996e0;
  const d4 = 3.754408661907416e0;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
    ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
  );
}

/**
 * Guards Yahoo Treasury yield quotes (^TNX, ^TYX, ^FVX) which sometimes quote 10x yield
 * (e.g. 42.50 instead of 4.25%) relative to Kalshi's % strike.
 */
export function normalizeFeedUnitScale(
  rawSpot: number | null,
  targetPrice: number | null,
  category: string
): { unitScale: number; scaledSpot: number | null } {
  if (rawSpot == null || !Number.isFinite(rawSpot) || rawSpot <= 0) {
    return { unitScale: 1, scaledSpot: null };
  }
  if (
    String(category || "").toLowerCase() === "rates" &&
    targetPrice != null &&
    Number.isFinite(targetPrice) &&
    targetPrice > 0
  ) {
    const ratio = rawSpot / targetPrice;
    if (ratio > 5 && ratio < 15) {
      return { unitScale: 0.1, scaledSpot: rawSpot * 0.1 };
    }
    if (ratio > 0.06 && ratio < 0.2) {
      return { unitScale: 10, scaledSpot: rawSpot * 10 };
    }
  }
  return { unitScale: 1, scaledSpot: rawSpot };
}

/**
 * Estimates structural futures-vs-spot contango/basis offset for basis-prone Kalshi 15m feeds
 * (commodities GC=F/SI=F/CL=F/NG=F/HG=F, indices, forex, rates) so charts and real-time HUDs
 * align cleanly with Kalshi's spot settlement index instead of floating $20+ off-target.
 *
 * Crypto feeds (direct multi-exchange USD spot / BRTI) are NEVER offset.
 */
export function estimateChartBasisCalibration(params: {
  series: string;
  ticker: string | null;
  category: string;
  rawSpot: number | null;
  targetPrice: number | null;
  yesIsAbove?: boolean | null;
  minutesLeft: number;
  atrPct: number;
  roundStartSec?: number | null;
  candles?: ReadonlyArray<ChartCandleLike> | null;
  yesBid?: number | null;
  yesAsk?: number | null;
  noBid?: number | null;
  noAsk?: number | null;
  nowMs?: number;
  useCache?: boolean;
}): ChartBasisCalibrationResult {
  const nowMs = params.nowMs ?? Date.now();
  const useCache = params.useCache !== false;
  const rawSpot =
    params.rawSpot != null && Number.isFinite(params.rawSpot) && params.rawSpot > 0
      ? Number(params.rawSpot)
      : null;
  const targetPrice =
    params.targetPrice != null && Number.isFinite(params.targetPrice) && params.targetPrice > 0
      ? Number(params.targetPrice)
      : null;

  // Direct USD crypto spot / BRTI feeds are never basis-shifted
  if (!isBasisProneCategory(params.category)) {
    return {
      unitScale: 1,
      basisOffset: 0,
      calibrated: false,
      calibratedSpot: rawSpot,
      method: "none",
      impliedBookSpot: null,
      openAnchorSpot: null,
    };
  }

  const { unitScale, scaledSpot } = normalizeFeedUnitScale(rawSpot, targetPrice, params.category);
  if (scaledSpot === null) {
    return {
      unitScale,
      basisOffset: 0,
      calibrated: false,
      calibratedSpot: null,
      method: "none",
      impliedBookSpot: null,
      openAnchorSpot: null,
    };
  }

  const cached = useCache ? readCachedBasis(params.series, params.ticker, targetPrice, nowMs) : null;
  if (targetPrice === null) {
    if (cached && Math.abs(cached.basisOffset) > 0 && scaledSpot - cached.basisOffset > 0) {
      return {
        unitScale: cached.unitScale,
        basisOffset: cached.basisOffset,
        calibrated: true,
        calibratedSpot: rawSpot! * cached.unitScale - cached.basisOffset,
        method: "cached_round",
        impliedBookSpot: null,
        openAnchorSpot: null,
      };
    }
    return {
      unitScale,
      basisOffset: 0,
      calibrated: unitScale !== 1,
      calibratedSpot: scaledSpot,
      method: "none",
      impliedBookSpot: null,
      openAnchorSpot: null,
    };
  }

  const atrPct =
    Number.isFinite(params.atrPct) && params.atrPct > 0
      ? Math.max(0.015, Math.min(2.5, Number(params.atrPct)))
      : 0.08;
  const atrUsd = Math.max(targetPrice * 0.0002, (atrPct / 100) * targetPrice);
  // Only activate when structural basis clearly exceeds normal 1-minute noise / spread
  const structuralThreshold = Math.max(atrUsd * 1.4, targetPrice * 0.001);
  const maxBasisAbs = targetPrice * 0.08;

  // Anchor A: Round-open feed price vs Kalshi floor_strike (Kalshi sets floor_strike = settlement spot at round open)
  let openAnchorSpot: number | null = null;
  let openBasis: number | null = null;
  if (
    params.roundStartSec != null &&
    Number.isFinite(params.roundStartSec) &&
    Array.isArray(params.candles) &&
    params.candles.length > 0
  ) {
    const rStart = Math.floor(params.roundStartSec);
    let bestCandle: ChartCandleLike | null = null;
    let bestDiff = Infinity;
    for (const c of params.candles) {
      const cTs = Number(c?.ts);
      if (!c || !Number.isFinite(cTs) || cTs <= 0 || !(c.open > 0)) continue;
      if (cTs <= rStart && rStart < cTs + 60) {
        bestCandle = c;
        bestDiff = 0;
        break;
      }
      const d = Math.abs(cTs - rStart);
      if (d < bestDiff && d <= 120) {
        bestDiff = d;
        bestCandle = c;
      }
    }
    if (bestCandle) {
      openAnchorSpot = bestCandle.open * unitScale;
      const diff = openAnchorSpot - targetPrice;
      if (Number.isFinite(diff) && Math.abs(diff) <= maxBasisAbs) {
        openBasis = diff;
      }
    }
  }

  // Anchor B: Kalshi liquid two-sided orderbook inverse-CDF implied spot
  const validC = (v: any): number | null => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  };
  const yBid = validC(params.yesBid);
  const yAsk = validC(params.yesAsk);
  const nBid = validC(params.noBid);
  const nAsk = validC(params.noAsk);
  const effYesBid = yBid ?? (nAsk != null && nAsk >= 1 && nAsk <= 99 ? 100 - nAsk : null);
  const effYesAsk = yAsk ?? (nBid != null && nBid >= 1 && nBid <= 99 ? 100 - nBid : null);

  let impliedBookSpot: number | null = null;
  let bookBasis: number | null = null;
  if (
    effYesBid !== null &&
    effYesAsk !== null &&
    effYesAsk >= effYesBid &&
    effYesBid >= 3 &&
    effYesAsk <= 97 &&
    effYesAsk - effYesBid <= 14
  ) {
    const yesMidProb = (effYesBid + effYesAsk) / 200;
    const yesIsAbove = params.yesIsAbove !== false;
    const probAbove = yesIsAbove ? yesMidProb : 1 - yesMidProb;
    if (probAbove >= 0.04 && probAbove <= 0.96) {
      const minLeft = Math.max(0.25, Math.min(15, Number(params.minutesLeft || 5)));
      const sigma1m = Math.max(0.00018, (atrPct / 100) * 0.68);
      const sigmaT = Math.max(1e-5, sigma1m * Math.sqrt(minLeft));
      const zBook = inverseNormalCdf(probAbove);
      const imp = targetPrice * Math.exp(zBook * sigmaT + 0.5 * sigma1m * sigma1m * minLeft);
      if (Number.isFinite(imp) && imp > 0) {
        impliedBookSpot = imp;
        const diff = scaledSpot - imp;
        if (Math.abs(diff) <= maxBasisAbs) {
          bookBasis = diff;
        }
      }
    }
  }

  let chosenOffset = 0;
  let method: ChartBasisCalibrationResult["method"] = "none";

  if (openBasis !== null && bookBasis !== null) {
    const sameSign = openBasis * bookBasis > 0;
    const hasOpenStructuralBasis = Math.abs(openBasis) >= structuralThreshold;
    // Check if spot and Kalshi orderbook agree on winning direction (genuine in-round move vs basis contradiction)
    const spotAboveTarget = scaledSpot - targetPrice;
    const bookAboveTarget = impliedBookSpot! - targetPrice;
    const bookContradictsSpot = spotAboveTarget * bookAboveTarget < 0;

    if (hasOpenStructuralBasis) {
      if (sameSign) {
        // Round-open anchor proves real contango/basis at t=0; book anchor confirms live alignment
        chosenOffset = 0.68 * openBasis + 0.32 * bookBasis;
        method = "open_and_book";
      } else {
        chosenOffset = openBasis;
        method = "open_anchor";
      }
    } else if (bookContradictsSpot && Math.abs(bookBasis) >= structuralThreshold * 1.5) {
      // Round-open candle was unavailable/shifted, and live book directly contradicts spot side by >1.5x threshold
      chosenOffset = bookBasis;
      method = "book_implied";
    }
    // Otherwise: round-open matched Kalshi floor_strike (zero structural contango) and spot/book agree on direction -> DO NOT shift!
  } else if (openBasis !== null) {
    if (Math.abs(openBasis) >= structuralThreshold) {
      chosenOffset = openBasis;
      method = "open_anchor";
    }
  } else if (bookBasis !== null) {
    if (cached && Math.abs(cached.basisOffset) >= structuralThreshold * 0.5) {
      const drift = Math.abs(bookBasis - cached.basisOffset);
      if (drift <= Math.max(atrUsd * 3.5, targetPrice * 0.0035)) {
        // Smooth EMA refinement prevents 1c book ticks from shifting the price curve
        chosenOffset = cached.basisOffset * 0.85 + bookBasis * 0.15;
        method = "cached_round";
      } else if (Math.abs(bookBasis) >= structuralThreshold) {
        chosenOffset = cached.basisOffset * 0.65 + bookBasis * 0.35;
        method = "book_implied";
      } else {
        chosenOffset = cached.basisOffset;
        method = "cached_round";
      }
    } else if (Math.abs(bookBasis) >= structuralThreshold) {
      chosenOffset = bookBasis;
      method = "book_implied";
    }
  } else if (cached && Math.abs(cached.basisOffset) >= structuralThreshold * 0.5) {
    chosenOffset = cached.basisOffset;
    method = "cached_round";
  }

  // Clamp and verify positive resulting spot
  if (Math.abs(chosenOffset) > maxBasisAbs) {
    chosenOffset = Math.sign(chosenOffset) * maxBasisAbs;
  }
  const calibratedSpot = scaledSpot - chosenOffset;
  if (!(calibratedSpot > 0)) {
    return {
      unitScale,
      basisOffset: 0,
      calibrated: unitScale !== 1,
      calibratedSpot: scaledSpot,
      method: "none",
      impliedBookSpot,
      openAnchorSpot,
    };
  }

  const calibrated = Math.abs(chosenOffset) >= structuralThreshold * 0.5 || unitScale !== 1;
  if (!calibrated) {
    chosenOffset = 0;
    method = "none";
  } else if (useCache && Math.abs(chosenOffset) > 0) {
    writeCachedBasis(params.series, params.ticker, chosenOffset, unitScale, targetPrice, nowMs);
  }

  return {
    unitScale,
    basisOffset: Number(chosenOffset.toFixed(6)),
    calibrated,
    calibratedSpot: Number((scaledSpot - chosenOffset).toFixed(6)),
    method,
    impliedBookSpot: impliedBookSpot != null ? Number(impliedBookSpot.toFixed(6)) : null,
    openAnchorSpot: openAnchorSpot != null ? Number(openAnchorSpot.toFixed(6)) : null,
  };
}

/**
 * Applies uniform unit scaling and basis offset across 1m candles and 1s ticks so the entire
 * chart, overlays (EMA/VWAP/RSI), and Kalshi Target line live in the exact same price coordinate space.
 */
export function applyChartBasisToSeries<T extends ChartCandleLike>(
  candles: ReadonlyArray<T>,
  ticks1s: ReadonlyArray<LiveTick1s>,
  unitScale: number,
  basisOffset: number
): { candles: T[]; ticks1s: LiveTick1s[] } {
  const shiftPx = (v: number): number => Math.max(1e-6, v * unitScale - basisOffset);
  const needShift = unitScale !== 1 || Math.abs(basisOffset) > 1e-12;

  const outCandles: T[] = candles.map((c) => {
    if (!needShift) return { ...c };
    const open = shiftPx(c.open);
    const close = shiftPx(c.close);
    const high = Math.max(shiftPx(c.high), open, close);
    const low = Math.min(shiftPx(c.low), open, close);
    return { ...c, open, high, low, close };
  });

  const outTicks: LiveTick1s[] = ticks1s.map((pt) =>
    needShift ? { time: pt.time, value: shiftPx(pt.value) } : { time: pt.time, value: pt.value }
  );

  return { candles: outCandles, ticks1s: outTicks };
}

/**
 * Safely bridges Yahoo Finance / REST 1m candle lag without corrupting old candles.
 * When the last 1m candle is older than `nowBucket`, synthesizes intermediate 1m bars from
 * genuine 1s ticks (if present inside each minute) or smooth linear interpolation up to `currentSpot`
 * so EMA5, EMA15, VWAP, and RSI never freeze flat for 5–10 minutes on commodities/forex/indices.
 */
export function bridgeTrailingCandleGap<T extends ChartCandleLike>(
  candles: T[],
  currentSpot: number | null,
  nowMs: number,
  ticks1s: ReadonlyArray<LiveTick1s> = [],
  maxBridgeMinutes = 20
): T[] {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  const out = candles.map((c) => ({ ...c }));
  if (currentSpot == null || !Number.isFinite(currentSpot) || currentSpot <= 0) return out;

  const nowBucket = Math.floor(nowMs / 1000 / 60) * 60;
  const last = out[out.length - 1];
  const lastTs = Number(last.ts || 0);
  if (!(lastTs > 0)) {
    last.close = currentSpot;
    last.high = Math.max(last.high, currentSpot);
    last.low = Math.min(last.low, currentSpot);
    return out;
  }

  if (nowBucket <= lastTs) {
    last.close = currentSpot;
    last.high = Math.max(last.high, currentSpot);
    last.low = Math.min(last.low, currentSpot);
    return out;
  }

  const gapMins = Math.floor((nowBucket - lastTs) / 60);
  if (gapMins > maxBridgeMinutes) {
    // Market is likely closed/off-session (>20m stale): do not fabricate hours of bars,
    // just append the live spot bar cleanly at nowBucket without corrupting the old bar.
    out.push({
      ...last,
      ts: nowBucket,
      open: currentSpot,
      high: currentSpot,
      low: currentSpot,
      close: currentSpot,
      volume: 0,
    });
    return out;
  }

  // Group any recorded 1s ticks by 1m bucket so missing minutes use real ticks whenever available
  const ticksByBucket = new Map<number, number[]>();
  for (const tk of ticks1s) {
    if (!tk || !Number.isFinite(tk.time) || !Number.isFinite(tk.value) || tk.value <= 0) continue;
    const b = Math.floor(tk.time / 60) * 60;
    if (b > lastTs && b <= nowBucket) {
      let list = ticksByBucket.get(b);
      if (!list) {
        list = [];
        ticksByBucket.set(b, list);
      }
      list.push(tk.value);
    }
  }

  const startPx = last.close;
  let prevClose = startPx;
  for (let step = 1; step <= gapMins; step++) {
    const bkt = lastTs + step * 60;
    const bTicks = ticksByBucket.get(bkt);
    if (bTicks && bTicks.length > 0) {
      const open = prevClose;
      const close = step === gapMins ? currentSpot : bTicks[bTicks.length - 1];
      let high = Math.max(open, close);
      let low = Math.min(open, close);
      for (const v of bTicks) {
        if (v > high) high = v;
        if (v < low) low = v;
      }
      out.push({ ...last, ts: bkt, open, high, low, close, volume: 0 });
      prevClose = close;
    } else {
      const frac = step / gapMins;
      const close = step === gapMins ? currentSpot : startPx + (currentSpot - startPx) * frac;
      const open = prevClose;
      const high = Math.max(open, close);
      const low = Math.min(open, close);
      out.push({ ...last, ts: bkt, open, high, low, close, volume: 0 });
      prevClose = close;
    }
  }

  return out;
}
