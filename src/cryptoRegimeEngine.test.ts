import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeBollingerBandsSeries,
  computeEmaSeries,
  computePriorDonchianChannels,
  computeUtcSessionVwapSeries,
  computeWilderAdxSeries,
  computeWilderAtrSeries,
  computeWilderRsiSeries,
  resample1hTo4hUtc,
  validateAndCleanCandles,
  type CryptoCandle,
} from "./cryptoIndicators.js";
import {
  applyRegimeHysteresisStep,
  DEFAULT_CRYPTO_REGIME_CONFIG,
  evaluateCryptoRegime,
  evaluateCryptoRegimeSeries,
} from "./cryptoRegimeEngine.js";

function assertClose(actual: number, expected: number, tol = 1e-6, msg?: string): void {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${msg || "Mismatch"}: actual=${actual}, expected=${expected} (tol=${tol})`
  );
}

/** Builds deterministic multi-timeframe 15m & 1h synthetic candles over `totalHours`. */
function buildSyntheticMtfCandles(params: {
  totalHours: number;
  startPrice: number;
  hourlyDriftPct: number;
  barNoisePct: number;
  shockAtHour?: number;
}): { candles15m: CryptoCandle[]; candles1h: CryptoCandle[] } {
  const baseUtcSec = Date.UTC(2026, 5, 1, 0, 0, 0) / 1000; // 2026-06-01T00:00:00Z (exact 4h boundary)
  const candles15m: CryptoCandle[] = [];
  let px = params.startPrice;

  const total15m = params.totalHours * 4;
  for (let i = 0; i < total15m; i++) {
    const ts = baseUtcSec + i * 900;
    const hr = Math.floor(i / 4);
    const stepDrift = params.hourlyDriftPct / 4 / 100;
    const wave = Math.sin(i * 0.65) * (params.barNoisePct / 100);
    const isShock = params.shockAtHour !== undefined && hr >= params.shockAtHour;
    const shockJump = isShock ? (i % 2 === 0 ? 0.048 : -0.045) : 0;

    const open = px;
    const close = Math.max(1, open * (1 + stepDrift + wave * 0.35 + shockJump));
    const rangePad = open * (isShock ? 0.032 : Math.max(0.0012, params.barNoisePct / 100));
    const high = Math.max(open, close) + rangePad;
    const low = Math.max(0.5, Math.min(open, close) - rangePad);
    candles15m.push({
      ts,
      open,
      high,
      low,
      close,
      volume: 100 + (i % 7) * 15,
    });
    px = close;
  }

  // Aggregate exact 1h bars from 4 constituent 15m bars
  const candles1h: CryptoCandle[] = [];
  for (let h = 0; h < params.totalHours; h++) {
    const slice = candles15m.slice(h * 4, h * 4 + 4);
    candles1h.push({
      ts: slice[0].ts,
      open: slice[0].open,
      high: Math.max(...slice.map((c) => c.high)),
      low: Math.min(...slice.map((c) => c.low)),
      close: slice[3].close,
      volume: slice.reduce((acc, c) => acc + c.volume, 0),
    });
  }

  return { candles15m, candles1h };
}

describe("F1 — Crypto Indicators Reference Vectors & Multi-Timeframe Regime Engine", () => {
  it("matches hand-calculated reference vectors for EMA, Wilder ATR/RSI/ADX, Population Bollinger, and UTC VWAP", () => {
    // 1. EMA(3) reference vector (`k = 2 / (3 + 1) = 0.5`)
    // Values: [10, 12, 14, 16, 20]
    // i=2: SMA(10,12,14) = 12.0
    // i=3: 16 * 0.5 + 12 * 0.5 = 14.0
    // i=4: 20 * 0.5 + 14 * 0.5 = 17.0
    const ema3 = computeEmaSeries([10, 12, 14, 16, 20], 3);
    assert.equal(Number.isNaN(ema3[0]), true);
    assert.equal(Number.isNaN(ema3[1]), true);
    assertClose(ema3[2], 12.0);
    assertClose(ema3[3], 14.0);
    assertClose(ema3[4], 17.0);

    // 2. Wilder ATR(3) hand-calculated reference vector:
    // Bar 0: H=12, L=10, C=11 -> TR[0] = 2
    // Bar 1: H=15, L=12, C=14 -> max(3, |15-11|=4, |12-11|=1) = 4
    // Bar 2: H=16, L=13, C=15 -> max(3, |16-14|=2, |13-14|=1) = 3 -> ATR[2] = (2+4+3)/3 = 3.0
    // Bar 3: H=21, L=15, C=20 -> max(6, |21-15|=6, |15-15|=0) = 6 -> ATR[3] = (3.0*2 + 6)/3 = 4.0
    const atrBars: CryptoCandle[] = [
      { ts: 900, open: 10.5, high: 12, low: 10, close: 11, volume: 10 },
      { ts: 1800, open: 12, high: 15, low: 12, close: 14, volume: 10 },
      { ts: 2700, open: 14, high: 16, low: 13, close: 15, volume: 10 },
      { ts: 3600, open: 15, high: 21, low: 15, close: 20, volume: 10 },
    ];
    const atrOut = computeWilderAtrSeries(atrBars, 3);
    assert.equal(Number.isNaN(atrOut.atr[1]), true);
    assertClose(atrOut.atr[2], 3.0);
    assertClose(atrOut.atrPct[2], (3.0 / 15) * 100);
    assertClose(atrOut.atr[3], 4.0);
    assertClose(atrOut.atrPct[3], 20.0);

    // 3. Wilder RSI(3) hand-calculated reference vector:
    // Closes: [100, 103, 106, 103, 109]
    // Deltas: +3, +3, -3, +6
    // i=3: avgGain = (3+3+0)/3 = 2.0, avgLoss = (0+0+3)/3 = 1.0 -> RS = 2.0 -> RSI = 100 - 100/3 = 66.666667
    // i=4: avgGain = (2.0*2 + 6)/3 = 10/3, avgLoss = (1.0*2 + 0)/3 = 2/3 -> RS = 5.0 -> RSI = 100 - 100/6 = 83.333333
    const rsi3 = computeWilderRsiSeries([100, 103, 106, 103, 109], 3);
    assert.equal(Number.isNaN(rsi3[2]), true);
    assertClose(rsi3[3], 66.6666667, 1e-5);
    assertClose(rsi3[4], 83.3333333, 1e-5);

    // 4. Wilder ADX(3) hand-calculated monotonic uptrend reference vector:
    // Each bar steps +2 cleanly -> +DM = 2, -DM = 0 -> +DI > 0, -DI = 0 -> DX = 100 -> ADX = 100
    const adxUpBars: CryptoCandle[] = [];
    for (let i = 0; i < 8; i++) {
      const base = 100 + i * 2;
      adxUpBars.push({ ts: 1000 + i * 900, open: base, high: base + 2, low: base, close: base + 1.5, volume: 50 });
    }
    const adxOut = computeWilderAdxSeries(adxUpBars, 3);
    assert.equal(Number.isNaN(adxOut.adx[4]), true, "ADX(3) must be NaN before index 2*p - 1 = 5");
    assertClose(adxOut.minusDi[3], 0);
    assertClose(adxOut.dx[3], 100);
    assertClose(adxOut.adx[5], 100);
    assertClose(adxOut.adx[7], 100);

    // 5. Population Bollinger Bands (`÷ N`, NOT sample `÷ (N-1)`):
    // Closes: [10, 12, 14, 16] with period=4, mult=2.0:
    // mean = 13, sumSq = (-3)^2 + (-1)^2 + 1^2 + 3^2 = 20
    // population variance = 20 / 4 = 5 -> stdPop = sqrt(5) = 2.2360679775 (sample std would be sqrt(20/3) = 2.581988)
    const bb = computeBollingerBandsSeries([10, 12, 14, 16], 4, 2.0);
    assertClose(bb.middle[3], 13.0);
    assertClose(bb.stdPop[3], Math.sqrt(5));
    assertClose(bb.upper[3], 13.0 + 2 * Math.sqrt(5));
    assertClose(bb.lower[3], 13.0 - 2 * Math.sqrt(5));

    // 6. UTC 00:00:00 Session-Anchored VWAP:
    // Day 1: 23:45 UTC (TP = (102+98+100)/3 = 100, V=10), 23:55 UTC (TP = (112+108+110)/3 = 110, V=30) -> VWAP = (1000+3300)/40 = 107.5
    // Day 2 (00:00 UTC reset!): TP = (122+118+120)/3 = 120, V=5 -> VWAP resets strictly to 120.0!
    const day1Start = Date.UTC(2026, 11, 1, 0, 0, 0) / 1000;
    const vwapBars: CryptoCandle[] = [
      { ts: day1Start + 85_500, open: 100, high: 102, low: 98, close: 100, volume: 10 },
      { ts: day1Start + 86_100, open: 105, high: 112, low: 108, close: 110, volume: 30 },
      { ts: day1Start + 86_400, open: 120, high: 122, low: 118, close: 120, volume: 5 },
    ];
    const vwap = computeUtcSessionVwapSeries(vwapBars);
    assertClose(vwap[0], 100.0);
    assertClose(vwap[1], 107.5);
    assertClose(vwap[2], 120.0, 1e-6, "VWAP must reset cleanly at 00:00:00 UTC");

    // 7. Prior Donchian Channels exclude current bar `i`
    const donch = computePriorDonchianChannels(atrBars, 2);
    assertClose(donch.priorUpper[2], 15); // max(high[0]=12, high[1]=15), excluding high[2]=16
    assertClose(donch.priorLower[2], 10); // min(low[0]=10, low[1]=12), excluding low[2]=13
  });

  it("resamples 1h candles to UTC-aligned 4h blocks, discards incomplete buckets, and cleans anomalies/gaps", () => {
    const t0 = Date.UTC(2026, 11, 1, 0, 0, 0) / 1000; // 00:00 UTC
    const c1h: CryptoCandle[] = [];
    // Two complete 4h blocks (00:00..04:00 and 04:00..08:00) + 2 hours of incomplete 08:00..12:00 block
    for (let h = 0; h < 10; h++) {
      c1h.push({
        ts: t0 + h * 3600,
        open: 100 + h * 10,
        high: 108 + h * 10,
        low: 95 + h * 10,
        close: 105 + h * 10,
        volume: 25,
      });
    }
    const c4h = resample1hTo4hUtc(c1h, t0 + 10 * 3600, true);
    assert.equal(c4h.length, 2, "Incomplete 3rd 4h bucket (only 2h) must be discarded");
    assert.equal(c4h[0].ts, t0);
    assert.equal(c4h[0].open, 100);
    assert.equal(c4h[0].high, 138); // h=3: 108 + 30
    assert.equal(c4h[0].low, 95); // h=0
    assert.equal(c4h[0].close, 135); // h=3: 105 + 30
    assert.equal(c4h[0].volume, 100);

    // Also discard a 4-bar bucket if `nowSec` is still inside that 4h window (e.g. 07:30 UTC)
    const c4hMidWindow = resample1hTo4hUtc(c1h, t0 + 7 * 3600 + 1800, true);
    assert.equal(c4hMidWindow.length, 1, "Unclosed 04:00-08:00 UTC bucket must not leak at 07:30 UTC");

    // Anomaly & duplicate cleaner
    const dirty: CryptoCandle[] = [
      c1h[1],
      c1h[0],
      { ...c1h[0], close: 106 }, // duplicate ts
      { ts: t0 + 3 * 3600, open: 100, high: 90, low: 95, close: 98, volume: 10 }, // invalid high < low
    ];
    const cleaned = validateAndCleanCandles(dirty, 3600);
    assert.equal(cleaned.candles.length, 2);
    assert.equal(cleaned.duplicatesRemoved, 1);
    assert.equal(cleaned.anomaliesDropped, 1);
  });

  it("classifies all 5 regimes, enforces VOL_SHOCK precedence, warm-up guard, and N-bar hysteresis", () => {
    // 1. Warm-up guard -> NEUTRAL
    const shortData = buildSyntheticMtfCandles({ totalHours: 30, startPrice: 40_000, hourlyDriftPct: 0.3, barNoisePct: 0.2 });
    const warmupDec = evaluateCryptoRegime(shortData);
    assert.equal(warmupDec.regime, "NEUTRAL");
    assert.match(warmupDec.reason, /insufficient_warmup/);
    assert.equal(warmupDec.s1Allowed, false);
    assert.equal(warmupDec.s2Allowed, false);

    // 2. Sustained Uptrend -> TREND_UP (only S1 LONG allowed)
    const upData = buildSyntheticMtfCandles({ totalHours: 260, startPrice: 40_000, hourlyDriftPct: 0.28, barNoisePct: 0.15 });
    const upSeries = evaluateCryptoRegimeSeries(upData.candles15m, upData.candles1h);
    const lastUp = upSeries[upSeries.length - 1];
    assert.equal(lastUp.regime, "TREND_UP");
    assert.equal(lastUp.s1Allowed, true);
    assert.equal(lastUp.s1Direction, "LONG");
    assert.equal(lastUp.s2Allowed, false);

    // 3. Sustained Downtrend -> TREND_DOWN (only S1 SHORT allowed)
    const downData = buildSyntheticMtfCandles({ totalHours: 260, startPrice: 50_000, hourlyDriftPct: -0.28, barNoisePct: 0.15 });
    const downSeries = evaluateCryptoRegimeSeries(downData.candles15m, downData.candles1h);
    const lastDown = downSeries[downSeries.length - 1];
    assert.equal(lastDown.regime, "TREND_DOWN");
    assert.equal(lastDown.s1Allowed, true);
    assert.equal(lastDown.s1Direction, "SHORT");
    assert.equal(lastDown.s2Allowed, false);

    // 4. Flat Low-Vol Sideways Range -> RANGE_CALM (only S2 allowed)
    const rangeData = buildSyntheticMtfCandles({ totalHours: 260, startPrice: 42_000, hourlyDriftPct: 0.0, barNoisePct: 0.14 });
    // Taper noise slightly on final 20 bars so BB width percentile settles calmly <= 68
    for (let i = rangeData.candles15m.length - 25; i < rangeData.candles15m.length; i++) {
      const c = rangeData.candles15m[i];
      const mid = 42_000 + Math.sin(i * 0.7) * 28;
      c.open = mid - 5;
      c.close = mid + 5;
      c.high = mid + 18;
      c.low = mid - 18;
    }
    const rangeSeries = evaluateCryptoRegimeSeries(rangeData.candles15m, rangeData.candles1h);
    const lastRange = rangeSeries[rangeSeries.length - 1];
    assert.equal(lastRange.regime, "RANGE_CALM");
    assert.equal(lastRange.s1Allowed, false);
    assert.equal(lastRange.s2Allowed, true);

    // 5. VOL_SHOCK precedence over strong trend + stop tightening
    const shockData = buildSyntheticMtfCandles({
      totalHours: 260,
      startPrice: 40_000,
      hourlyDriftPct: 0.28,
      barNoisePct: 0.15,
      shockAtHour: 258,
    });
    const shockSeries = evaluateCryptoRegimeSeries(shockData.candles15m, shockData.candles1h);
    const lastShock = shockSeries[shockSeries.length - 1];
    assert.equal(lastShock.regime, "VOL_SHOCK", "VOL_SHOCK must override TREND_UP");
    assert.equal(lastShock.s1Allowed, false);
    assert.equal(lastShock.s2Allowed, false);
    assertClose(lastShock.stopAtrTightenMult, DEFAULT_CRYPTO_REGIME_CONFIG.volShockStopTightenMult);

    // 6. Hysteresis state machine: 1-bar flip to TREND_UP stays NEUTRAL; 2nd consecutive bar confirms TREND_UP;
    //    VOL_SHOCK enters immediately on bar 1 and requires 2 calm bars to exit!
    const cfg2 = { ...DEFAULT_CRYPTO_REGIME_CONFIG, confirmBars: 2 };
    const step1 = applyRegimeHysteresisStep("TREND_UP", null, cfg2);
    assert.equal(step1.regime, "NEUTRAL");
    assert.equal(step1.heldByHysteresis, true);

    const step2 = applyRegimeHysteresisStep("TREND_UP", step1.nextState, cfg2);
    assert.equal(step2.regime, "TREND_UP");
    assert.equal(step2.heldByHysteresis, false);

    const stepShock = applyRegimeHysteresisStep("VOL_SHOCK", step2.nextState, cfg2);
    assert.equal(stepShock.regime, "VOL_SHOCK", "VOL_SHOCK must activate immediately on bar 1");

    const stepRecover1 = applyRegimeHysteresisStep("RANGE_CALM", stepShock.nextState, cfg2);
    assert.equal(stepRecover1.regime, "VOL_SHOCK", "Exiting VOL_SHOCK must wait for confirmBars");
    const stepRecover2 = applyRegimeHysteresisStep("RANGE_CALM", stepRecover1.nextState, cfg2);
    assert.equal(stepRecover2.regime, "RANGE_CALM");
  });

  it("passes strict perturbation anti-lookahead test across 15m, 1h, and 4h boundaries", () => {
    const base = buildSyntheticMtfCandles({ totalHours: 250, startPrice: 44_000, hourlyDriftPct: 0.22, barNoisePct: 0.18 });
    const fullDecisions = evaluateCryptoRegimeSeries(base.candles15m, base.candles1h);

    // Perturb ALL future bars strictly after 15m index `cutoffIdx` (including inside the same 1h/4h block!)
    const cutoffIdx = 850; // mid-hour (850 % 4 === 2, inside an unclosed 1h & 4h bucket!)
    const perturbed15m = base.candles15m.map((c, idx) =>
      idx <= cutoffIdx
        ? { ...c }
        : {
            ...c,
            open: c.open * 2.5,
            high: c.high * 3.1,
            low: c.low * 0.4,
            close: c.close * 0.45,
            volume: c.volume * 50,
          }
    );
    const perturbed1h: CryptoCandle[] = [];
    for (let h = 0; h < 250; h++) {
      const slice = perturbed15m.slice(h * 4, h * 4 + 4);
      perturbed1h.push({
        ts: slice[0].ts,
        open: slice[0].open,
        high: Math.max(...slice.map((c) => c.high)),
        low: Math.min(...slice.map((c) => c.low)),
        close: slice[3].close,
        volume: slice.reduce((acc, c) => acc + c.volume, 0),
      });
    }

    const perturbedDecisions = evaluateCryptoRegimeSeries(perturbed15m, perturbed1h);

    for (let i = 0; i <= cutoffIdx; i++) {
      assert.equal(
        perturbedDecisions[i].regime,
        fullDecisions[i].regime,
        `Future perturbation leaked into regime at past index ${i}`
      );
      assert.equal(perturbedDecisions[i].reason, fullDecisions[i].reason);
      assert.deepEqual(perturbedDecisions[i].metrics, fullDecisions[i].metrics);
    }

    // Also verify single-point `evaluateCryptoRegime` matches `evaluateCryptoRegimeSeries` at cutoffIdx
    const prevStateAtCutoff = cutoffIdx > 0 ? fullDecisions[cutoffIdx - 1].hysteresisState : null;
    const pointDec = evaluateCryptoRegime({
      candles15m: perturbed15m,
      candles1h: perturbed1h,
      evalCloseTs: perturbed15m[cutoffIdx].ts + 900,
      prevState: prevStateAtCutoff,
    });
    assert.equal(pointDec.regime, fullDecisions[cutoffIdx].regime);
    assert.deepEqual(pointDec.metrics, fullDecisions[cutoffIdx].metrics);
  });
});
