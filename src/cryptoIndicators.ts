/**
 * Pure, deterministic technical indicators and timeframe resampling for Coinbase CFM Futures.
 *
 * Mathematical guarantees:
 * - Zero external dependencies, zero I/O, zero mutation of caller arrays.
 * - Strictly causal: indicator at index `i` depends ONLY on bars `0..i` (zero look-ahead).
 * - Wilder smoothing for ATR(14), RSI(14), and ADX(14).
 * - Population standard deviation (`÷ N`) for Bollinger Bands.
 * - Exact `00:00:00 UTC` session anchor for intraday VWAP.
 * - Strict UTC 4-hour bucket alignment (`00, 04, 08, 12, 16, 20 UTC`) discarding incomplete bars.
 */

export interface CryptoCandle {
  /** Candle OPEN timestamp in integer UTC seconds. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CandleValidationReport {
  candles: CryptoCandle[];
  duplicatesRemoved: number;
  anomaliesDropped: number;
  missingBarsCount: number;
  maxGapSec: number;
}

export function validateAndCleanCandles(
  rawCandles: ReadonlyArray<CryptoCandle>,
  expectedIntervalSec = 900
): CandleValidationReport {
  let anomaliesDropped = 0;
  const byTs = new Map<number, CryptoCandle>();
  let duplicatesRemoved = 0;

  for (let i = 0; i < rawCandles.length; i++) {
    const c = rawCandles[i];
    if (
      !c ||
      !Number.isFinite(c.ts) ||
      c.ts <= 0 ||
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      !Number.isFinite(c.volume) ||
      c.open <= 0 ||
      c.high <= 0 ||
      c.low <= 0 ||
      c.close <= 0 ||
      c.volume < 0 ||
      c.high < c.low ||
      c.high < Math.max(c.open, c.close) - 1e-9 ||
      c.low > Math.min(c.open, c.close) + 1e-9
    ) {
      anomaliesDropped++;
      continue;
    }
    const ts = Math.trunc(c.ts);
    if (byTs.has(ts)) duplicatesRemoved++;
    byTs.set(ts, {
      ts,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume),
    });
  }

  const candles = Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);
  let missingBarsCount = 0;
  let maxGapSec = 0;
  for (let i = 1; i < candles.length; i++) {
    const gap = candles[i].ts - candles[i - 1].ts;
    if (gap > maxGapSec) maxGapSec = gap;
    if (expectedIntervalSec > 0 && gap > expectedIntervalSec) {
      missingBarsCount += Math.max(0, Math.round(gap / expectedIntervalSec) - 1);
    }
  }

  return {
    candles,
    duplicatesRemoved,
    anomaliesDropped,
    missingBarsCount,
    maxGapSec,
  };
}

/**
 * Resamples `1h` candles (`ts` = open timestamp in UTC seconds) into UTC-aligned `4h` candles
 * (`00:00`, `04:00`, `08:00`, `12:00`, `16:00`, `20:00` UTC).
 * - Discards any bucket whose close time (`bucketStart + 14400`) exceeds `nowSec` (incomplete bar).
 * - Requires all 4 constituent `1h` bars by default (`requireCompleteFourHours = true`).
 */
export function resample1hTo4hUtc(
  candles1h: ReadonlyArray<CryptoCandle>,
  nowSec?: number,
  requireCompleteFourHours = true
): CryptoCandle[] {
  if (candles1h.length === 0) return [];
  const sorted = [...candles1h].sort((a, b) => a.ts - b.ts);
  const buckets = new Map<number, CryptoCandle[]>();

  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    if (!Number.isFinite(c.ts) || c.ts <= 0) continue;
    // Skip 1h bar if it hasn't closed yet relative to `nowSec`
    if (nowSec !== undefined && Number.isFinite(nowSec) && c.ts + 3600 > nowSec) {
      continue;
    }
    const bucketStart = Math.floor(c.ts / 14_400) * 14_400;
    if (nowSec !== undefined && Number.isFinite(nowSec) && bucketStart + 14_400 > nowSec) {
      continue;
    }
    let arr = buckets.get(bucketStart);
    if (!arr) {
      arr = [];
      buckets.set(bucketStart, arr);
    }
    // Deduplicate identical 1h timestamps within bucket
    if (arr.length === 0 || arr[arr.length - 1].ts !== c.ts) {
      arr.push(c);
    } else {
      arr[arr.length - 1] = c;
    }
  }

  const out: CryptoCandle[] = [];
  const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
  for (let k = 0; k < keys.length; k++) {
    const bucketTs = keys[k];
    const bars = buckets.get(bucketTs)!;
    if (requireCompleteFourHours && bars.length < 4) continue;
    let high = -Infinity;
    let low = Infinity;
    let vol = 0;
    for (let j = 0; j < bars.length; j++) {
      if (bars[j].high > high) high = bars[j].high;
      if (bars[j].low < low) low = bars[j].low;
      vol += bars[j].volume;
    }
    out.push({
      ts: bucketTs,
      open: bars[0].open,
      high,
      low,
      close: bars[bars.length - 1].close,
      volume: vol,
    });
  }
  return out;
}

export function computeSmaSeries(values: ReadonlyArray<number>, period: number): number[] {
  const n = values.length;
  const p = Math.max(1, Math.trunc(period));
  const out = new Array<number>(n).fill(NaN);
  if (n < p) return out;

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= p) sum -= values[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

/**
 * Standard Exponential Moving Average seeded with `SMA(values[0..period-1])` at index `period - 1`.
 */
export function computeEmaSeries(values: ReadonlyArray<number>, period: number): number[] {
  const n = values.length;
  const p = Math.max(1, Math.trunc(period));
  const out = new Array<number>(n).fill(NaN);
  if (n < p) return out;

  let sum = 0;
  for (let i = 0; i < p; i++) sum += values[i];
  let ema = sum / p;
  out[p - 1] = ema;

  const k = 2 / (p + 1);
  for (let i = p; i < n; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export interface WilderAtrOutput {
  atr: number[];
  atrPct: number[];
}

/**
 * Wilder (1978) Average True Range (`ATR(period)` and `ATR% = ATR / close * 100`).
 * - `TR[0] = high[0] - low[0]`
 * - `TR[i] = max(high[i] - low[i], |high[i] - close[i-1]|, |low[i] - close[i-1]|)`
 * - `ATR[period - 1] = mean(TR[0..period-1])`
 * - `ATR[i] = (ATR[i-1] * (period - 1) + TR[i]) / period`
 */
export function computeWilderAtrSeries(candles: ReadonlyArray<CryptoCandle>, period = 14): WilderAtrOutput {
  const n = candles.length;
  const p = Math.max(1, Math.trunc(period));
  const atr = new Array<number>(n).fill(NaN);
  const atrPct = new Array<number>(n).fill(NaN);
  if (n < p) return { atr, atrPct };

  const tr = new Float64Array(n);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low - candles[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);
  }

  let sumTr = 0;
  for (let i = 0; i < p; i++) sumTr += tr[i];
  let curAtr = sumTr / p;
  atr[p - 1] = curAtr;
  atrPct[p - 1] = candles[p - 1].close > 0 ? (curAtr / candles[p - 1].close) * 100 : 0;

  for (let i = p; i < n; i++) {
    curAtr = (curAtr * (p - 1) + tr[i]) / p;
    atr[i] = curAtr;
    atrPct[i] = candles[i].close > 0 ? (curAtr / candles[i].close) * 100 : 0;
  }

  return { atr, atrPct };
}

/**
 * Wilder (1978) Relative Strength Index (`RSI(period)`).
 * First value emitted at index `period` using `mean(gains[1..period])` and `mean(losses[1..period])`.
 */
export function computeWilderRsiSeries(closes: ReadonlyArray<number>, period = 14): number[] {
  const n = closes.length;
  const p = Math.max(1, Math.trunc(period));
  const out = new Array<number>(n).fill(NaN);
  if (n <= p) return out;

  let sumGain = 0;
  let sumLoss = 0;
  for (let i = 1; i <= p; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) sumGain += diff;
    else sumLoss += -diff;
  }

  let avgGain = sumGain / p;
  let avgLoss = sumLoss / p;
  const toRsi = (g: number, l: number): number => {
    if (l === 0 && g === 0) return 50;
    if (l === 0) return 100;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  };

  out[p] = toRsi(avgGain, avgLoss);

  for (let i = p + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (p - 1) + gain) / p;
    avgLoss = (avgLoss * (p - 1) + loss) / p;
    out[i] = toRsi(avgGain, avgLoss);
  }
  return out;
}

export interface WilderAdxOutput {
  plusDi: number[];
  minusDi: number[];
  dx: number[];
  adx: number[];
}

/**
 * Wilder (1978) Directional Movement Index (`+DI`, `-DI`, `DX`, `ADX(period)`).
 * - `+DI` / `-DI` / `DX` start at index `period`.
 * - `ADX` starts at index `2 * period - 1` (`mean(DX[period .. 2*period - 1])`), smoothed via Wilder thereafter.
 */
export function computeWilderAdxSeries(candles: ReadonlyArray<CryptoCandle>, period = 14): WilderAdxOutput {
  const n = candles.length;
  const p = Math.max(1, Math.trunc(period));
  const plusDi = new Array<number>(n).fill(NaN);
  const minusDi = new Array<number>(n).fill(NaN);
  const dx = new Array<number>(n).fill(NaN);
  const adx = new Array<number>(n).fill(NaN);
  if (n <= p) return { plusDi, minusDi, dx, adx };

  const tr = new Float64Array(n);
  const pDm = new Float64Array(n);
  const mDm = new Float64Array(n);

  for (let i = 1; i < n; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low - candles[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);

    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    pDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    mDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smTr = 0;
  let smPlusDm = 0;
  let smMinusDm = 0;
  for (let i = 1; i <= p; i++) {
    smTr += tr[i];
    smPlusDm += pDm[i];
    smMinusDm += mDm[i];
  }

  const setDiDx = (idx: number) => {
    const pDi = smTr > 0 ? (100 * smPlusDm) / smTr : 0;
    const mDi = smTr > 0 ? (100 * smMinusDm) / smTr : 0;
    const denom = pDi + mDi;
    plusDi[idx] = pDi;
    minusDi[idx] = mDi;
    dx[idx] = denom > 0 ? (100 * Math.abs(pDi - mDi)) / denom : 0;
  };

  setDiDx(p);

  for (let i = p + 1; i < n; i++) {
    smTr = smTr - smTr / p + tr[i];
    smPlusDm = smPlusDm - smPlusDm / p + pDm[i];
    smMinusDm = smMinusDm - smMinusDm / p + mDm[i];
    setDiDx(i);
  }

  const firstAdxIdx = 2 * p - 1;
  if (n > firstAdxIdx) {
    let sumDx = 0;
    for (let i = p; i <= firstAdxIdx; i++) sumDx += dx[i];
    let curAdx = sumDx / p;
    adx[firstAdxIdx] = curAdx;
    for (let i = firstAdxIdx + 1; i < n; i++) {
      curAdx = (curAdx * (p - 1) + dx[i]) / p;
      adx[i] = curAdx;
    }
  }

  return { plusDi, minusDi, dx, adx };
}

export interface BollingerBandsSeriesOutput {
  middle: number[];
  stdPop: number[];
  upper: number[];
  lower: number[];
  bandwidthPct: number[];
}

/**
 * Bollinger Bands using strict POPULATION standard deviation (`÷ period`).
 */
export function computeBollingerBandsSeries(
  closes: ReadonlyArray<number>,
  period = 20,
  stdMult = 2.0
): BollingerBandsSeriesOutput {
  const n = closes.length;
  const p = Math.max(1, Math.trunc(period));
  const middle = new Array<number>(n).fill(NaN);
  const stdPop = new Array<number>(n).fill(NaN);
  const upper = new Array<number>(n).fill(NaN);
  const lower = new Array<number>(n).fill(NaN);
  const bandwidthPct = new Array<number>(n).fill(NaN);
  if (n < p) return { middle, stdPop, upper, lower, bandwidthPct };

  for (let i = p - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - p + 1; j <= i; j++) sum += closes[j];
    const mean = sum / p;

    let sumSq = 0;
    for (let j = i - p + 1; j <= i; j++) {
      const diff = closes[j] - mean;
      sumSq += diff * diff;
    }
    const sd = Math.sqrt(sumSq / p);
    const up = mean + stdMult * sd;
    const lo = mean - stdMult * sd;
    middle[i] = mean;
    stdPop[i] = sd;
    upper[i] = up;
    lower[i] = lo;
    bandwidthPct[i] = mean > 0 ? ((up - lo) / mean) * 100 : 0;
  }

  return { middle, stdPop, upper, lower, bandwidthPct };
}

/**
 * Causal rolling percentile rank (`0..100`) of `values[i]` within the trailing `lookback` finite values ending at `i`.
 */
export function computeRollingPercentileRankSeries(values: ReadonlyArray<number>, lookback = 100): number[] {
  const n = values.length;
  const lb = Math.max(2, Math.trunc(lookback));
  const out = new Array<number>(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    const cur = values[i];
    if (!Number.isFinite(cur)) continue;
    const start = Math.max(0, i - lb + 1);
    let count = 0;
    let leCount = 0;
    for (let j = start; j <= i; j++) {
      const v = values[j];
      if (!Number.isFinite(v)) continue;
      count++;
      if (v <= cur) leCount++;
    }
    if (count >= 5) {
      out[i] = (leCount / count) * 100;
    }
  }
  return out;
}

export interface DonchianChannelsOutput {
  /** Highest high of the `period` bars strictly BEFORE index `i` (`[i - period .. i - 1]`). */
  priorUpper: number[];
  /** Lowest low of the `period` bars strictly BEFORE index `i` (`[i - period .. i - 1]`). */
  priorLower: number[];
}

export function computePriorDonchianChannels(
  candles: ReadonlyArray<CryptoCandle>,
  period = 20
): DonchianChannelsOutput {
  const n = candles.length;
  const p = Math.max(1, Math.trunc(period));
  const priorUpper = new Array<number>(n).fill(NaN);
  const priorLower = new Array<number>(n).fill(NaN);
  if (n <= p) return { priorUpper, priorLower };

  for (let i = p; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - p; j < i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    priorUpper[i] = hi;
    priorLower[i] = lo;
  }
  return { priorUpper, priorLower };
}

/**
 * Session-anchored intraday VWAP resetting strictly at `00:00:00 UTC` (`Math.floor(ts / 86400)`).
 * Uses standard typical price `(high + low + close) / 3`.
 */
export function computeUtcSessionVwapSeries(candles: ReadonlyArray<CryptoCandle>): number[] {
  const n = candles.length;
  const out = new Array<number>(n).fill(NaN);
  let curUtcDay = -1;
  let cumPv = 0;
  let cumVol = 0;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const dayKey = Math.floor(c.ts / 86_400);
    if (dayKey !== curUtcDay) {
      curUtcDay = dayKey;
      cumPv = 0;
      cumVol = 0;
    }
    const tp = (c.high + c.low + c.close) / 3;
    const vol = Math.max(0, Number(c.volume || 0));
    cumPv += tp * vol;
    cumVol += vol;
    out[i] = cumVol > 0 ? cumPv / cumVol : tp;
  }

  return out;
}

export interface EwmaVolBurstSeriesOutput {
  fastVolPct: number[];
  slowVolPct: number[];
  volBurstRatio: number[];
}

/**
 * Fast vs Slow EWMA realized log-return volatility (`volBurstRatio = fastVol / slowVol`).
 */
export function computeEwmaVolBurstSeries(
  closes: ReadonlyArray<number>,
  fastLambda = 0.72,
  slowLambda = 0.94
): EwmaVolBurstSeriesOutput {
  const n = closes.length;
  const fastVolPct = new Array<number>(n).fill(NaN);
  const slowVolPct = new Array<number>(n).fill(NaN);
  const volBurstRatio = new Array<number>(n).fill(1.0);
  if (n < 2) return { fastVolPct, slowVolPct, volBurstRatio };

  let varFast = 0;
  let varSlow = 0;
  let seeded = false;

  for (let i = 1; i < n; i++) {
    if (closes[i] <= 0 || closes[i - 1] <= 0) continue;
    const r = Math.log(closes[i] / closes[i - 1]);
    const r2 = r * r;
    if (!seeded) {
      varFast = r2;
      varSlow = Math.max(r2, 1e-10);
      seeded = true;
    } else {
      varFast = fastLambda * varFast + (1 - fastLambda) * r2;
      varSlow = slowLambda * varSlow + (1 - slowLambda) * r2;
    }
    const fPct = Math.sqrt(Math.max(0, varFast)) * 100;
    const sPct = Math.sqrt(Math.max(1e-12, varSlow)) * 100;
    fastVolPct[i] = fPct;
    slowVolPct[i] = sPct;
    volBurstRatio[i] = sPct > 1e-6 ? fPct / sPct : 1.0;
  }

  return { fastVolPct, slowVolPct, volBurstRatio };
}
