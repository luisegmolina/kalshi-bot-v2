import {
  computeBollingerBandsSeries,
  computeEmaSeries,
  computeEwmaVolBurstSeries,
  computeRollingPercentileRankSeries,
  computeWilderAdxSeries,
  computeWilderAtrSeries,
  resample1hTo4hUtc,
  type CryptoCandle,
} from "./cryptoIndicators.js";

export type CryptoRegime =
  | "TREND_UP"
  | "TREND_DOWN"
  | "RANGE_CALM"
  | "VOL_SHOCK"
  | "NEUTRAL";

export interface CryptoRegimeConfig {
  /** Minimum closed 15m bars required before classifying any non-NEUTRAL regime (default: 60). */
  minWarmupBars15m: number;
  /** Minimum closed 1h bars required (default: 40). */
  minWarmupBars1h: number;
  /** Minimum closed 4h bars required (default: 30). */
  minWarmupBars4h: number;
  /** Fast EMA period on 1h & 4h (default: 20). */
  emaFastPeriod: number;
  /** Slow EMA period on 1h & 4h (default: 50). */
  emaSlowPeriod: number;
  /** Wilder ATR & ADX period (default: 14). */
  wilderPeriod: number;
  /** Bollinger Bands period on 15m (default: 20). */
  bbPeriod: number;
  /** Rolling lookback for Bollinger bandwidth percentile on 15m (default: 80). */
  bbPercentileLookback: number;
  /** 4h EMA fast slope lookback in 4h bars (default: 3 = 12 hours). */
  slope4hLookbackBars: number;
  /** Minimum |4h EMA20 slope %| required to confirm directional 4h trend (default: 0.12%). */
  trendMin4hSlopePct: number;
  /** Minimum 1h ADX(14) required for TREND_UP / TREND_DOWN (default: 22). */
  trendMinAdx1h: number;
  /** Maximum 1h ADX(14) allowed for RANGE_CALM (default: 19). */
  rangeMaxAdx1h: number;
  /** Maximum |4h EMA20 slope %| allowed for RANGE_CALM (default: 0.35%). */
  rangeMaxAbsSlope4hPct: number;
  /** Maximum 15m Bollinger bandwidth percentile allowed for RANGE_CALM (default: 68). */
  rangeMaxBbWidthPctile: number;
  /** Maximum 15m EWMA volBurstRatio allowed for RANGE_CALM (default: 1.25). */
  rangeMaxVolBurst: number;
  /** Fast/Slow EWMA volatility burst ratio triggering VOL_SHOCK (default: 1.85). */
  volShockBurstRatio: number;
  /** 1h Wilder ATR% ceiling triggering VOL_SHOCK (default: 3.2%). */
  volShockAtrPct1h: number;
  /** Extreme 15m BB width percentile (combined with volBurst >= 1.45) triggering VOL_SHOCK (default: 96). */
  volShockBbPctile: number;
  /** Number of consecutive bars required to confirm regime transitions (hysteresis, default: 2). */
  confirmBars: number;
  /** Risk-first: enter VOL_SHOCK immediately on bar 1 without waiting confirmBars (default: true). */
  volShockImmediateEntry: boolean;
  /** Stop distance tightening multiplier during VOL_SHOCK (default: 0.70). */
  volShockStopTightenMult: number;
}

export const DEFAULT_CRYPTO_REGIME_CONFIG: Readonly<CryptoRegimeConfig> = {
  minWarmupBars15m: 60,
  minWarmupBars1h: 40,
  minWarmupBars4h: 30,
  emaFastPeriod: 20,
  emaSlowPeriod: 50,
  wilderPeriod: 14,
  bbPeriod: 20,
  bbPercentileLookback: 80,
  slope4hLookbackBars: 3,
  trendMin4hSlopePct: 0.12,
  trendMinAdx1h: 22,
  rangeMaxAdx1h: 19,
  rangeMaxAbsSlope4hPct: 0.35,
  rangeMaxBbWidthPctile: 68,
  rangeMaxVolBurst: 1.25,
  volShockBurstRatio: 1.85,
  volShockAtrPct1h: 3.2,
  volShockBbPctile: 96,
  confirmBars: 2,
  volShockImmediateEntry: true,
  volShockStopTightenMult: 0.7,
};

export interface CryptoRegimeHysteresisState {
  confirmedRegime: CryptoRegime;
  candidateRegime: CryptoRegime | null;
  candidateCount: number;
}

export interface CryptoRegimeMetrics {
  emaFast1h: number;
  emaSlow1h: number;
  emaFast4h: number;
  emaSlow4h: number;
  slope4hPct: number;
  atr15m: number;
  atrPct15m: number;
  atrPct1h: number;
  adx1h: number;
  plusDi1h: number;
  minusDi1h: number;
  bbBandwidthPct15m: number;
  bbWidthPercentile15m: number;
  volBurstRatio15m: number;
}

export interface CryptoRegimeDecision {
  regime: CryptoRegime;
  rawRegime: CryptoRegime;
  reason: string;
  s1Allowed: boolean;
  s1Direction: "LONG" | "SHORT" | null;
  s2Allowed: boolean;
  stopAtrTightenMult: number;
  hysteresisState: CryptoRegimeHysteresisState;
  metrics: CryptoRegimeMetrics | null;
}

export interface EvaluateCryptoRegimeInput {
  candles15m: ReadonlyArray<CryptoCandle>;
  candles1h: ReadonlyArray<CryptoCandle>;
  /** Optional pre-resampled closed 4h candles; if omitted, resampled from closed `candles1h`. */
  candles4h?: ReadonlyArray<CryptoCandle>;
  /** Evaluation close timestamp in UTC seconds (defaults to `last15m.ts + 900`). Filters out any unclosed 1h/4h bars! */
  evalCloseTs?: number;
  prevState?: CryptoRegimeHysteresisState | null;
  config?: Partial<CryptoRegimeConfig>;
}

export function applyRegimeHysteresisStep(
  rawRegime: CryptoRegime,
  prevState: CryptoRegimeHysteresisState | null | undefined,
  cfg: CryptoRegimeConfig
): { regime: CryptoRegime; nextState: CryptoRegimeHysteresisState; heldByHysteresis: boolean } {
  const reqBars = Math.max(1, Math.trunc(cfg.confirmBars));
  if (!prevState) {
    // Without prior state, VOL_SHOCK or NEUTRAL applies immediately; active trading regimes require confirmBars if >1
    if (rawRegime === "VOL_SHOCK" || rawRegime === "NEUTRAL" || reqBars <= 1) {
      return {
        regime: rawRegime,
        nextState: { confirmedRegime: rawRegime, candidateRegime: null, candidateCount: 0 },
        heldByHysteresis: false,
      };
    }
    return {
      regime: "NEUTRAL",
      nextState: { confirmedRegime: "NEUTRAL", candidateRegime: rawRegime, candidateCount: 1 },
      heldByHysteresis: true,
    };
  }

  // Risk-first: VOL_SHOCK pre-empts immediately on bar 1 when configured
  if (rawRegime === "VOL_SHOCK" && cfg.volShockImmediateEntry) {
    return {
      regime: "VOL_SHOCK",
      nextState: { confirmedRegime: "VOL_SHOCK", candidateRegime: null, candidateCount: 0 },
      heldByHysteresis: false,
    };
  }

  if (rawRegime === prevState.confirmedRegime) {
    return {
      regime: prevState.confirmedRegime,
      nextState: { confirmedRegime: prevState.confirmedRegime, candidateRegime: null, candidateCount: 0 },
      heldByHysteresis: false,
    };
  }

  const nextCount = prevState.candidateRegime === rawRegime ? prevState.candidateCount + 1 : 1;
  if (nextCount >= reqBars) {
    return {
      regime: rawRegime,
      nextState: { confirmedRegime: rawRegime, candidateRegime: null, candidateCount: 0 },
      heldByHysteresis: false,
    };
  }

  // Risk-first during unconfirmed transition:
  // - If currently in VOL_SHOCK, stay in VOL_SHOCK until `confirmBars` calm/trend bars confirm recovery.
  // - If currently in an active entry regime (`TREND_*` or `RANGE_CALM`) and raw conditions deteriorated,
  //   step down to `NEUTRAL` during confirmation so neither S1 nor S2 opens trades on an unconfirmed flip!
  const interimRegime: CryptoRegime =
    prevState.confirmedRegime === "VOL_SHOCK" ? "VOL_SHOCK" : "NEUTRAL";

  return {
    regime: interimRegime,
    nextState: {
      confirmedRegime: interimRegime === "VOL_SHOCK" ? "VOL_SHOCK" : "NEUTRAL",
      candidateRegime: rawRegime,
      candidateCount: nextCount,
    },
    heldByHysteresis: true,
  };
}

function buildDecisionFromRegime(
  regime: CryptoRegime,
  rawRegime: CryptoRegime,
  reason: string,
  hysteresisState: CryptoRegimeHysteresisState,
  metrics: CryptoRegimeMetrics | null,
  cfg: CryptoRegimeConfig
): CryptoRegimeDecision {
  return {
    regime,
    rawRegime,
    reason,
    s1Allowed: regime === "TREND_UP" || regime === "TREND_DOWN",
    s1Direction: regime === "TREND_UP" ? "LONG" : regime === "TREND_DOWN" ? "SHORT" : null,
    s2Allowed: regime === "RANGE_CALM",
    stopAtrTightenMult: regime === "VOL_SHOCK" ? cfg.volShockStopTightenMult : 1.0,
    hysteresisState,
    metrics,
  };
}

function classifyRawRegimeFromMetrics(m: CryptoRegimeMetrics, close1h: number, cfg: CryptoRegimeConfig): {
  rawRegime: CryptoRegime;
  reason: string;
} {
  // 1. Highest Precedence: VOL_SHOCK
  const isBurstShock = m.volBurstRatio15m >= cfg.volShockBurstRatio;
  const isAtrShock = m.atrPct1h >= cfg.volShockAtrPct1h;
  const isBbBlowout = m.bbWidthPercentile15m >= cfg.volShockBbPctile && m.volBurstRatio15m >= 1.45;
  if (isBurstShock || isAtrShock || isBbBlowout) {
    return {
      rawRegime: "VOL_SHOCK",
      reason: `vol_shock(burst=${m.volBurstRatio15m.toFixed(2)},atr1h=${m.atrPct1h.toFixed(2)}%,bbPct=${m.bbWidthPercentile15m.toFixed(0)})`,
    };
  }

  // 2. Directional Trend: TREND_UP / TREND_DOWN
  const adxStrong = m.adx1h >= cfg.trendMinAdx1h;
  const alignedUp4h = m.emaFast4h > m.emaSlow4h && m.slope4hPct >= cfg.trendMin4hSlopePct;
  const alignedDown4h = m.emaFast4h < m.emaSlow4h && m.slope4hPct <= -cfg.trendMin4hSlopePct;

  if (adxStrong && alignedUp4h && close1h > m.emaSlow1h && m.plusDi1h > m.minusDi1h) {
    return {
      rawRegime: "TREND_UP",
      reason: `trend_up(adx1h=${m.adx1h.toFixed(1)},slope4h=+${m.slope4hPct.toFixed(2)}%)`,
    };
  }

  if (adxStrong && alignedDown4h && close1h < m.emaSlow1h && m.minusDi1h > m.plusDi1h) {
    return {
      rawRegime: "TREND_DOWN",
      reason: `trend_down(adx1h=${m.adx1h.toFixed(1)},slope4h=${m.slope4hPct.toFixed(2)}%)`,
    };
  }

  // 3. Mean-Reverting Calm Range: RANGE_CALM
  const lowAdx = m.adx1h <= cfg.rangeMaxAdx1h;
  const flat4h = Math.abs(m.slope4hPct) <= cfg.rangeMaxAbsSlope4hPct;
  const calmBb = m.bbWidthPercentile15m <= cfg.rangeMaxBbWidthPctile;
  const calmBurst = m.volBurstRatio15m <= cfg.rangeMaxVolBurst;

  if (lowAdx && flat4h && calmBb && calmBurst) {
    return {
      rawRegime: "RANGE_CALM",
      reason: `range_calm(adx1h=${m.adx1h.toFixed(1)},bbPct=${m.bbWidthPercentile15m.toFixed(0)},slope4h=${m.slope4hPct.toFixed(2)}%)`,
    };
  }

  // 4. Default: NEUTRAL transition zone (blocks both S1 & S2)
  return {
    rawRegime: "NEUTRAL",
    reason: `neutral_transition(adx1h=${m.adx1h.toFixed(1)},slope4h=${m.slope4hPct.toFixed(2)}%,bbPct=${m.bbWidthPercentile15m.toFixed(0)})`,
  };
}

/**
 * Pure single-point regime evaluator strictly causal up to `evalCloseTs`.
 */
export function evaluateCryptoRegime(input: EvaluateCryptoRegimeInput): CryptoRegimeDecision {
  const cfg: CryptoRegimeConfig = { ...DEFAULT_CRYPTO_REGIME_CONFIG, ...(input.config || {}) };
  const defaultState: CryptoRegimeHysteresisState = input.prevState || {
    confirmedRegime: "NEUTRAL",
    candidateRegime: null,
    candidateCount: 0,
  };

  if (!input.candles15m || input.candles15m.length === 0) {
    return buildDecisionFromRegime("NEUTRAL", "NEUTRAL", "insufficient_warmup:empty_15m", defaultState, null, cfg);
  }

  const evalCloseTs =
    input.evalCloseTs !== undefined && Number.isFinite(input.evalCloseTs)
      ? input.evalCloseTs
      : input.candles15m[input.candles15m.length - 1].ts + 900;

  // Enforce strict closed-bar causality across all 3 timeframes
  const closed15m = input.candles15m.filter((c) => c.ts + 900 <= evalCloseTs);
  const closed1h = input.candles1h.filter((c) => c.ts + 3600 <= evalCloseTs);
  const closed4h = input.candles4h
    ? input.candles4h.filter((c) => c.ts + 14_400 <= evalCloseTs)
    : resample1hTo4hUtc(closed1h, evalCloseTs, true);

  const min4hNeeded = Math.max(cfg.minWarmupBars4h, cfg.emaSlowPeriod + cfg.slope4hLookbackBars);
  const min1hNeeded = Math.max(cfg.minWarmupBars1h, cfg.emaSlowPeriod, cfg.wilderPeriod * 2 + 1);
  const min15mNeeded = Math.max(cfg.minWarmupBars15m, cfg.bbPeriod + 10, cfg.wilderPeriod + 5);

  if (closed15m.length < min15mNeeded || closed1h.length < min1hNeeded || closed4h.length < min4hNeeded) {
    return buildDecisionFromRegime(
      "NEUTRAL",
      "NEUTRAL",
      `insufficient_warmup(15m=${closed15m.length}/${min15mNeeded},1h=${closed1h.length}/${min1hNeeded},4h=${closed4h.length}/${min4hNeeded})`,
      { confirmedRegime: "NEUTRAL", candidateRegime: null, candidateCount: 0 },
      null,
      cfg
    );
  }

  const closes15m = closed15m.map((c) => c.close);
  const closes1h = closed1h.map((c) => c.close);
  const closes4h = closed4h.map((c) => c.close);

  const emaFast1hArr = computeEmaSeries(closes1h, cfg.emaFastPeriod);
  const emaSlow1hArr = computeEmaSeries(closes1h, cfg.emaSlowPeriod);
  const emaFast4hArr = computeEmaSeries(closes4h, cfg.emaFastPeriod);
  const emaSlow4hArr = computeEmaSeries(closes4h, cfg.emaSlowPeriod);

  const atr15mObj = computeWilderAtrSeries(closed15m, cfg.wilderPeriod);
  const atr1hObj = computeWilderAtrSeries(closed1h, cfg.wilderPeriod);
  const adx1hObj = computeWilderAdxSeries(closed1h, cfg.wilderPeriod);

  const bb15m = computeBollingerBandsSeries(closes15m, cfg.bbPeriod, 2.0);
  const bbPctile15m = computeRollingPercentileRankSeries(bb15m.bandwidthPct, cfg.bbPercentileLookback);
  const ewmaBurst15m = computeEwmaVolBurstSeries(closes15m);

  const i15 = closed15m.length - 1;
  const i1h = closed1h.length - 1;
  const i4h = closed4h.length - 1;
  const prev4hIdx = Math.max(0, i4h - cfg.slope4hLookbackBars);

  const emaFast4h = emaFast4hArr[i4h];
  const emaFast4hPrev = emaFast4hArr[prev4hIdx];
  const slope4hPct =
    Number.isFinite(emaFast4h) && Number.isFinite(emaFast4hPrev) && emaFast4hPrev > 0
      ? ((emaFast4h - emaFast4hPrev) / emaFast4hPrev) * 100
      : 0;

  const metrics: CryptoRegimeMetrics = {
    emaFast1h: emaFast1hArr[i1h],
    emaSlow1h: emaSlow1hArr[i1h],
    emaFast4h,
    emaSlow4h: emaSlow4hArr[i4h],
    slope4hPct,
    atr15m: atr15mObj.atr[i15],
    atrPct15m: atr15mObj.atrPct[i15],
    atrPct1h: atr1hObj.atrPct[i1h],
    adx1h: adx1hObj.adx[i1h],
    plusDi1h: adx1hObj.plusDi[i1h],
    minusDi1h: adx1hObj.minusDi[i1h],
    bbBandwidthPct15m: bb15m.bandwidthPct[i15],
    bbWidthPercentile15m: Number.isFinite(bbPctile15m[i15]) ? bbPctile15m[i15] : 50,
    volBurstRatio15m: ewmaBurst15m.volBurstRatio[i15],
  };

  if (
    !Number.isFinite(metrics.emaFast4h) ||
    !Number.isFinite(metrics.emaSlow4h) ||
    !Number.isFinite(metrics.adx1h) ||
    !Number.isFinite(metrics.atr15m)
  ) {
    return buildDecisionFromRegime(
      "NEUTRAL",
      "NEUTRAL",
      "insufficient_warmup:indicator_nan",
      { confirmedRegime: "NEUTRAL", candidateRegime: null, candidateCount: 0 },
      null,
      cfg
    );
  }

  const { rawRegime, reason: rawReason } = classifyRawRegimeFromMetrics(metrics, closes1h[i1h], cfg);
  const hyst = applyRegimeHysteresisStep(rawRegime, input.prevState, cfg);
  const finalReason = hyst.heldByHysteresis
    ? `${rawReason} [hysteresis_pending:${hyst.nextState.candidateRegime ?? "none"}_${hyst.nextState.candidateCount}/${cfg.confirmBars}]`
    : rawReason;

  return buildDecisionFromRegime(hyst.regime, rawRegime, finalReason, hyst.nextState, metrics, cfg);
}

/**
 * High-speed O(N) bar-by-bar series evaluator across an entire `15m` dataset (used by the 90–180d Backtester).
 * Precomputes causal indicator arrays once on `15m`, `1h`, and `4h`, and steps forward strictly matching
 * `c1h.ts + 3600 <= c15m.ts + 900` and `c4h.ts + 14400 <= c15m.ts + 900` (zero look-ahead!).
 */
export function evaluateCryptoRegimeSeries(
  candles15m: ReadonlyArray<CryptoCandle>,
  candles1h: ReadonlyArray<CryptoCandle>,
  config?: Partial<CryptoRegimeConfig>,
  precomputed4h?: ReadonlyArray<CryptoCandle>
): CryptoRegimeDecision[] {
  const cfg: CryptoRegimeConfig = { ...DEFAULT_CRYPTO_REGIME_CONFIG, ...(config || {}) };
  const n15 = candles15m.length;
  if (n15 === 0) return [];

  const lastEvalCloseTs = candles15m[n15 - 1].ts + 900;
  const c4h = precomputed4h ? [...precomputed4h] : resample1hTo4hUtc(candles1h, lastEvalCloseTs, true);

  const closes15m = candles15m.map((c) => c.close);
  const closes1h = candles1h.map((c) => c.close);
  const closes4h = c4h.map((c) => c.close);

  const emaFast1hArr = computeEmaSeries(closes1h, cfg.emaFastPeriod);
  const emaSlow1hArr = computeEmaSeries(closes1h, cfg.emaSlowPeriod);
  const emaFast4hArr = computeEmaSeries(closes4h, cfg.emaFastPeriod);
  const emaSlow4hArr = computeEmaSeries(closes4h, cfg.emaSlowPeriod);

  const atr15mObj = computeWilderAtrSeries(candles15m, cfg.wilderPeriod);
  const atr1hObj = computeWilderAtrSeries(candles1h, cfg.wilderPeriod);
  const adx1hObj = computeWilderAdxSeries(candles1h, cfg.wilderPeriod);

  const bb15m = computeBollingerBandsSeries(closes15m, cfg.bbPeriod, 2.0);
  const bbPctile15m = computeRollingPercentileRankSeries(bb15m.bandwidthPct, cfg.bbPercentileLookback);
  const ewmaBurst15m = computeEwmaVolBurstSeries(closes15m);

  const min4hNeeded = Math.max(cfg.minWarmupBars4h, cfg.emaSlowPeriod + cfg.slope4hLookbackBars);
  const min1hNeeded = Math.max(cfg.minWarmupBars1h, cfg.emaSlowPeriod, cfg.wilderPeriod * 2 + 1);
  const min15mNeeded = Math.max(cfg.minWarmupBars15m, cfg.bbPeriod + 10, cfg.wilderPeriod + 5);

  const out = new Array<CryptoRegimeDecision>(n15);
  let ptr1h = -1;
  let ptr4h = -1;
  let state: CryptoRegimeHysteresisState | null = null;

  for (let i15 = 0; i15 < n15; i15++) {
    const closeTs = candles15m[i15].ts + 900;
    while (ptr1h + 1 < candles1h.length && candles1h[ptr1h + 1].ts + 3600 <= closeTs) {
      ptr1h++;
    }
    while (ptr4h + 1 < c4h.length && c4h[ptr4h + 1].ts + 14_400 <= closeTs) {
      ptr4h++;
    }

    const count15 = i15 + 1;
    const count1h = ptr1h + 1;
    const count4h = ptr4h + 1;

    if (count15 < min15mNeeded || count1h < min1hNeeded || count4h < min4hNeeded) {
      const warmupState: CryptoRegimeHysteresisState = {
        confirmedRegime: "NEUTRAL",
        candidateRegime: null,
        candidateCount: 0,
      };
      state = warmupState;
      out[i15] = buildDecisionFromRegime(
        "NEUTRAL",
        "NEUTRAL",
        `insufficient_warmup(15m=${count15}/${min15mNeeded},1h=${count1h}/${min1hNeeded},4h=${count4h}/${min4hNeeded})`,
        warmupState,
        null,
        cfg
      );
      continue;
    }

    const prev4hIdx = Math.max(0, ptr4h - cfg.slope4hLookbackBars);
    const emaFast4h = emaFast4hArr[ptr4h];
    const emaFast4hPrev = emaFast4hArr[prev4hIdx];
    const slope4hPct =
      Number.isFinite(emaFast4h) && Number.isFinite(emaFast4hPrev) && emaFast4hPrev > 0
        ? ((emaFast4h - emaFast4hPrev) / emaFast4hPrev) * 100
        : 0;

    const metrics: CryptoRegimeMetrics = {
      emaFast1h: emaFast1hArr[ptr1h],
      emaSlow1h: emaSlow1hArr[ptr1h],
      emaFast4h,
      emaSlow4h: emaSlow4hArr[ptr4h],
      slope4hPct,
      atr15m: atr15mObj.atr[i15],
      atrPct15m: atr15mObj.atrPct[i15],
      atrPct1h: atr1hObj.atrPct[ptr1h],
      adx1h: adx1hObj.adx[ptr1h],
      plusDi1h: adx1hObj.plusDi[ptr1h],
      minusDi1h: adx1hObj.minusDi[ptr1h],
      bbBandwidthPct15m: bb15m.bandwidthPct[i15],
      bbWidthPercentile15m: Number.isFinite(bbPctile15m[i15]) ? bbPctile15m[i15] : 50,
      volBurstRatio15m: ewmaBurst15m.volBurstRatio[i15],
    };

    if (
      !Number.isFinite(metrics.emaFast4h) ||
      !Number.isFinite(metrics.emaSlow4h) ||
      !Number.isFinite(metrics.adx1h) ||
      !Number.isFinite(metrics.atr15m)
    ) {
      const nanState: CryptoRegimeHysteresisState = {
        confirmedRegime: "NEUTRAL",
        candidateRegime: null,
        candidateCount: 0,
      };
      state = nanState;
      out[i15] = buildDecisionFromRegime("NEUTRAL", "NEUTRAL", "insufficient_warmup:indicator_nan", nanState, null, cfg);
      continue;
    }

    const { rawRegime, reason: rawReason } = classifyRawRegimeFromMetrics(metrics, closes1h[ptr1h], cfg);
    const hyst = applyRegimeHysteresisStep(rawRegime, state, cfg);
    state = hyst.nextState;
    const finalReason = hyst.heldByHysteresis
      ? `${rawReason} [hysteresis_pending:${hyst.nextState.candidateRegime ?? "none"}_${hyst.nextState.candidateCount}/${cfg.confirmBars}]`
      : rawReason;
    out[i15] = buildDecisionFromRegime(hyst.regime, rawRegime, finalReason, hyst.nextState, metrics, cfg);
  }

  return out;
}
