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

export interface CryptoSessionFilterConfig {
  /** Enable operational liquidity-window filter for new entries (default: true). */
  enabled: boolean;
  /** Block new entries on Saturday and Sunday UTC when institutional futures desks are offline (default: true). */
  blockWeekendsUtc: boolean;
  /** Active weekday UTC start hour inclusive (default: 7 = 07:00 UTC, London Open). */
  activeUtcStartHour: number;
  /** Active weekday UTC end hour exclusive (default: 22 = 22:00 UTC, US Futures 5pm ET Close; blocks 22:00–07:00 UTC dead Asian hours). */
  activeUtcEndHour: number;
}

export const DEFAULT_CRYPTO_SESSION_FILTER_CONFIG: Readonly<CryptoSessionFilterConfig> = {
  enabled: true,
  blockWeekendsUtc: true,
  activeUtcStartHour: 7,
  activeUtcEndHour: 22,
};

export interface CryptoSessionFilterDecision {
  allowed: boolean;
  reason: string;
  utcDayOfWeek: number;
  utcHour: number;
}

/**
 * Pure, zero-lookahead operational liquidity filter (`tsSec` = bar open or execution UTC timestamp in seconds).
 * Blocks new entries during weekend thin books and dead Asian/post-US-close hours while allowing 24/7 exit/SL management.
 */
export function evaluateCryptoLiquiditySession(
  tsSec: number,
  rawCfg?: Partial<CryptoSessionFilterConfig>
): CryptoSessionFilterDecision {
  const cfg: CryptoSessionFilterConfig = {
    ...DEFAULT_CRYPTO_SESSION_FILTER_CONFIG,
    ...(rawCfg || {}),
  };
  const d = new Date(tsSec * 1000);
  const utcDayOfWeek = d.getUTCDay(); // 0 = Sunday, 6 = Saturday
  const utcHour = d.getUTCHours();

  if (!cfg.enabled) {
    return { allowed: true, reason: "session_filter_disabled", utcDayOfWeek, utcHour };
  }

  if (cfg.blockWeekendsUtc && (utcDayOfWeek === 0 || utcDayOfWeek === 6)) {
    return {
      allowed: false,
      reason: `weekend_low_liquidity(dow=${utcDayOfWeek},hr=${utcHour}Z)`,
      utcDayOfWeek,
      utcHour,
    };
  }

  const inActiveWindow =
    cfg.activeUtcStartHour <= cfg.activeUtcEndHour
      ? utcHour >= cfg.activeUtcStartHour && utcHour < cfg.activeUtcEndHour
      : utcHour >= cfg.activeUtcStartHour || utcHour < cfg.activeUtcEndHour;

  if (!inActiveWindow) {
    return {
      allowed: false,
      reason: `off_hours_asian_dead_zone(hr=${utcHour}Z_outside_${cfg.activeUtcStartHour}-${cfg.activeUtcEndHour}Z)`,
      utcDayOfWeek,
      utcHour,
    };
  }

  return { allowed: true, reason: "liquid_session_ok", utcDayOfWeek, utcHour };
}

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
  /** Long-term Macro EMA period on 1h (~8.3 days, default: 200). */
  emaMacro1hPeriod: number;
  /** True Monthly Macro EMA period on closed 4h bars (120 * 4h = 20 days, default: 120). */
  emaMacro4hPeriod: number;
  /** Lookback in 4h bars for Monthly Macro EMA slope (default: 6 = 24 hours). */
  macroSlope4hLookbackBars: number;
  /** Lookback in 1h bars for Macro EMA200 slope (default: 12 = 12 hours). */
  macroSlope1hLookbackBars: number;
  /** Wilder ATR & ADX period (default: 14). */
  wilderPeriod: number;
  /** Bollinger Bands period on 15m (default: 20). */
  bbPeriod: number;
  /** Rolling lookback for Bollinger bandwidth percentile on 15m (default: 80). */
  bbPercentileLookback: number;
  /** 4h EMA fast slope lookback in 4h bars (default: 3 = 12 hours). */
  slope4hLookbackBars: number;
  /** Minimum |4h EMA20 slope %| required to confirm directional 4h trend (default: 0.15%). */
  trendMin4hSlopePct: number;
  /** Minimum 1h ADX(14) required for TREND_UP / TREND_DOWN (default: 22). */
  trendMinAdx1h: number;
  /** Maximum 1h ADX(14) allowed for RANGE_CALM (default: 18). */
  rangeMaxAdx1h: number;
  /** Maximum 15m ADX(14) allowed for RANGE_CALM (default: 21). */
  rangeMaxAdx15m: number;
  /** Maximum 4h ADX(14) allowed for RANGE_CALM when warmed up (default: 22). */
  rangeMaxAdx4h: number;
  /** Maximum |4h EMA20 slope %| allowed for RANGE_CALM (default: 0.22%). */
  rangeMaxAbsSlope4hPct: number;
  /** Maximum |4h EMA50 slow slope %| allowed for RANGE_CALM (default: 0.18%). */
  rangeMaxAbsSlopeSlow4hPct: number;
  /** Maximum |1h EMA200 macro slope %| allowed for RANGE_CALM (default: 0.18%). */
  rangeMaxAbsMacroSlope1hPct: number;
  /** Maximum |close1h - emaMacro1h| % distance allowed for RANGE_CALM anti-knife guard (default: 3.0%). */
  rangeMaxAbsMacroDist1hPct: number;
  /** Maximum normalized 1h ATR% allowed for RANGE_CALM (default: 1.20%). */
  rangeMaxAtrPct1h: number;
  /** Maximum 15m Bollinger bandwidth percentile allowed for RANGE_CALM (default: 64). */
  rangeMaxBbWidthPctile: number;
  /** Maximum 15m EWMA volBurstRatio allowed for RANGE_CALM (default: 1.20). */
  rangeMaxVolBurst: number;
  /** Fast/Slow EWMA volatility burst ratio triggering VOL_SHOCK (default: 1.80). */
  volShockBurstRatio: number;
  /** 1h Wilder ATR% ceiling triggering VOL_SHOCK (default: 3.0%). */
  volShockAtrPct1h: number;
  /** Extreme 15m BB width percentile (combined with volBurst >= 1.40) triggering VOL_SHOCK (default: 95). */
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
  emaMacro1hPeriod: 200,
  emaMacro4hPeriod: 120,
  macroSlope4hLookbackBars: 6,
  macroSlope1hLookbackBars: 12,
  wilderPeriod: 14,
  bbPeriod: 20,
  bbPercentileLookback: 80,
  slope4hLookbackBars: 3,
  trendMin4hSlopePct: 0.16,
  trendMinAdx1h: 23,
  rangeMaxAdx1h: 19,
  rangeMaxAdx15m: 28,
  rangeMaxAdx4h: 100,
  rangeMaxAbsSlope4hPct: 0.25,
  rangeMaxAbsSlopeSlow4hPct: 0.2,
  rangeMaxAbsMacroSlope1hPct: 0.22,
  rangeMaxAbsMacroDist1hPct: 3.0,
  rangeMaxAtrPct1h: 1.25,
  rangeMaxBbWidthPctile: 66,
  rangeMaxVolBurst: 1.2,
  volShockBurstRatio: 1.8,
  volShockAtrPct1h: 3.0,
  volShockBbPctile: 95,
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
  emaMacro1h?: number;
  macroSlope1hPct?: number;
  macroDist1hPct?: number;
  emaFast4h: number;
  emaSlow4h: number;
  emaMacro4h?: number;
  macroSlope4hPct?: number;
  macroDist4hPct?: number;
  slope4hPct: number;
  slopeSlow4hPct?: number;
  atr15m: number;
  atrPct15m: number;
  atrPct1h: number;
  adx15m?: number;
  adx1h: number;
  adx4h?: number;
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
  // 1. Highest Precedence: VOL_SHOCK (disables S1 & S2 immediately, tightens open stops)
  const isBurstShock = m.volBurstRatio15m >= cfg.volShockBurstRatio;
  const isAtrShock = m.atrPct1h >= cfg.volShockAtrPct1h;
  const isBbBlowout = m.bbWidthPercentile15m >= cfg.volShockBbPctile && m.volBurstRatio15m >= 1.4;
  if (isBurstShock || isAtrShock || isBbBlowout) {
    return {
      rawRegime: "VOL_SHOCK",
      reason: `vol_shock(burst=${m.volBurstRatio15m.toFixed(2)},atr1h=${m.atrPct1h.toFixed(2)}%,bbPct=${m.bbWidthPercentile15m.toFixed(0)})`,
    };
  }

  // 2. Directional Macro Trend: TREND_UP / TREND_DOWN (HTF 4h + 1h EMA200 aligned, disables S2 completely)
  const adxStrong = m.adx1h >= cfg.trendMinAdx1h;
  const slow4hUpOk = m.slopeSlow4hPct === undefined || !Number.isFinite(m.slopeSlow4hPct) || m.slopeSlow4hPct >= -0.02;
  const slow4hDownOk = m.slopeSlow4hPct === undefined || !Number.isFinite(m.slopeSlow4hPct) || m.slopeSlow4hPct <= 0.02;

  const macroUpOk =
    (m.emaMacro1h === undefined || !Number.isFinite(m.emaMacro1h) || close1h > m.emaMacro1h) &&
    (m.emaMacro4h === undefined ||
      !Number.isFinite(m.emaMacro4h) ||
      (close1h > m.emaMacro4h &&
        m.emaSlow4h >= m.emaMacro4h * 0.995 &&
        (m.macroSlope4hPct === undefined || !Number.isFinite(m.macroSlope4hPct) || m.macroSlope4hPct >= -0.05)));

  const macroDownOk =
    (m.emaMacro1h === undefined || !Number.isFinite(m.emaMacro1h) || close1h < m.emaMacro1h) &&
    (m.emaMacro4h === undefined ||
      !Number.isFinite(m.emaMacro4h) ||
      (close1h < m.emaMacro4h &&
        m.emaSlow4h <= m.emaMacro4h * 1.005 &&
        (m.macroSlope4hPct === undefined || !Number.isFinite(m.macroSlope4hPct) || m.macroSlope4hPct <= 0.05)));

  const alignedUp4h = m.emaFast4h > m.emaSlow4h && m.slope4hPct >= cfg.trendMin4hSlopePct && slow4hUpOk;
  const alignedDown4h = m.emaFast4h < m.emaSlow4h && m.slope4hPct <= -cfg.trendMin4hSlopePct && slow4hDownOk;

  if (adxStrong && alignedUp4h && macroUpOk && close1h > m.emaSlow1h && m.emaFast1h >= m.emaSlow1h && m.plusDi1h > m.minusDi1h) {
    return {
      rawRegime: "TREND_UP",
      reason: `trend_up(adx1h=${m.adx1h.toFixed(1)},slope4h=+${m.slope4hPct.toFixed(2)}%,macroDist=${(m.macroDist1hPct ?? 0).toFixed(2)}%)`,
    };
  }

  if (adxStrong && alignedDown4h && macroDownOk && close1h < m.emaSlow1h && m.emaFast1h <= m.emaSlow1h && m.minusDi1h > m.plusDi1h) {
    return {
      rawRegime: "TREND_DOWN",
      reason: `trend_down(adx1h=${m.adx1h.toFixed(1)},slope4h=${m.slope4hPct.toFixed(2)}%,macroDist=${(m.macroDist1hPct ?? 0).toFixed(2)}%)`,
    };
  }

  // 3. Mean-Reverting Calm Range: RANGE_CALM (strictly lateral, low ADX across TFs, flat macro EMA200, low ATR%)
  const lowAdx1h = m.adx1h <= cfg.rangeMaxAdx1h;
  const lowAdx15m = m.adx15m === undefined || !Number.isFinite(m.adx15m) || m.adx15m <= cfg.rangeMaxAdx15m;
  const lowAdx4h = m.adx4h === undefined || !Number.isFinite(m.adx4h) || m.adx4h <= cfg.rangeMaxAdx4h;
  const flat4h = Math.abs(m.slope4hPct) <= cfg.rangeMaxAbsSlope4hPct;
  const flatSlow4h =
    m.slopeSlow4hPct === undefined || !Number.isFinite(m.slopeSlow4hPct)
      ? true
      : Math.abs(m.slopeSlow4hPct) <= cfg.rangeMaxAbsSlopeSlow4hPct;
  const flatMacro1h =
    m.macroSlope1hPct === undefined || !Number.isFinite(m.macroSlope1hPct)
      ? true
      : Math.abs(m.macroSlope1hPct) <= cfg.rangeMaxAbsMacroSlope1hPct;
  const nearMacroMean =
    (m.macroDist1hPct === undefined || !Number.isFinite(m.macroDist1hPct) || Math.abs(m.macroDist1hPct) <= cfg.rangeMaxAbsMacroDist1hPct) &&
    (m.macroDist4hPct === undefined || !Number.isFinite(m.macroDist4hPct) || Math.abs(m.macroDist4hPct) <= 3.5) &&
    (m.macroSlope4hPct === undefined || !Number.isFinite(m.macroSlope4hPct) || Math.abs(m.macroSlope4hPct) <= 0.4);
  const lowAtr1h = m.atrPct1h <= cfg.rangeMaxAtrPct1h;
  const calmBb = m.bbWidthPercentile15m <= cfg.rangeMaxBbWidthPctile;
  const calmBurst = m.volBurstRatio15m <= cfg.rangeMaxVolBurst;

  if (
    lowAdx1h &&
    lowAdx15m &&
    lowAdx4h &&
    flat4h &&
    flatSlow4h &&
    flatMacro1h &&
    nearMacroMean &&
    lowAtr1h &&
    calmBb &&
    calmBurst
  ) {
    return {
      rawRegime: "RANGE_CALM",
      reason: `range_calm(adx1h=${m.adx1h.toFixed(1)},adx15m=${(m.adx15m ?? 0).toFixed(1)},slope4h=${m.slope4hPct.toFixed(2)}%,atr1h=${m.atrPct1h.toFixed(2)}%)`,
    };
  }

  // 4. Default: NEUTRAL transition / bear-flag / choppy zone (blocks BOTH S1 & S2)
  return {
    rawRegime: "NEUTRAL",
    reason: `neutral_transition(adx1h=${m.adx1h.toFixed(1)},slope4h=${m.slope4hPct.toFixed(2)}%,macroSlope=${(m.macroSlope1hPct ?? 0).toFixed(2)}%,atr1h=${m.atrPct1h.toFixed(2)}%)`,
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
  const min15mNeeded = Math.max(cfg.minWarmupBars15m, cfg.bbPeriod + 10, cfg.wilderPeriod * 2 + 1);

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
  const emaMacro1hArr = computeEmaSeries(closes1h, cfg.emaMacro1hPeriod);
  const emaFast4hArr = computeEmaSeries(closes4h, cfg.emaFastPeriod);
  const emaSlow4hArr = computeEmaSeries(closes4h, cfg.emaSlowPeriod);
  const emaMacro4hArr = computeEmaSeries(closes4h, cfg.emaMacro4hPeriod);

  const atr15mObj = computeWilderAtrSeries(closed15m, cfg.wilderPeriod);
  const atr1hObj = computeWilderAtrSeries(closed1h, cfg.wilderPeriod);
  const adx15mObj = computeWilderAdxSeries(closed15m, cfg.wilderPeriod);
  const adx1hObj = computeWilderAdxSeries(closed1h, cfg.wilderPeriod);
  const adx4hObj = computeWilderAdxSeries(closed4h, cfg.wilderPeriod);

  const bb15m = computeBollingerBandsSeries(closes15m, cfg.bbPeriod, 2.0);
  const bbPctile15m = computeRollingPercentileRankSeries(bb15m.bandwidthPct, cfg.bbPercentileLookback);
  const ewmaBurst15m = computeEwmaVolBurstSeries(closes15m);

  const i15 = closed15m.length - 1;
  const i1h = closed1h.length - 1;
  const i4h = closed4h.length - 1;
  const prev4hIdx = Math.max(0, i4h - cfg.slope4hLookbackBars);
  const prevMacro4hIdx = Math.max(0, i4h - cfg.macroSlope4hLookbackBars);
  const prevMacro1hIdx = Math.max(0, i1h - cfg.macroSlope1hLookbackBars);

  const emaFast4h = emaFast4hArr[i4h];
  const emaFast4hPrev = emaFast4hArr[prev4hIdx];
  const slope4hPct =
    Number.isFinite(emaFast4h) && Number.isFinite(emaFast4hPrev) && emaFast4hPrev > 0
      ? ((emaFast4h - emaFast4hPrev) / emaFast4hPrev) * 100
      : 0;

  const emaSlow4h = emaSlow4hArr[i4h];
  const emaSlow4hPrev = emaSlow4hArr[prev4hIdx];
  const slopeSlow4hPct =
    Number.isFinite(emaSlow4h) && Number.isFinite(emaSlow4hPrev) && emaSlow4hPrev > 0
      ? ((emaSlow4h - emaSlow4hPrev) / emaSlow4hPrev) * 100
      : 0;

  const rawMacro1h = emaMacro1hArr[i1h];
  const rawMacro1hPrev = emaMacro1hArr[prevMacro1hIdx];
  const emaMacro1h = Number.isFinite(rawMacro1h) ? rawMacro1h : undefined;
  const macroSlope1hPct =
    Number.isFinite(rawMacro1h) && Number.isFinite(rawMacro1hPrev) && rawMacro1hPrev > 0
      ? ((rawMacro1h - rawMacro1hPrev) / rawMacro1hPrev) * 100
      : undefined;
  const macroDist1hPct =
    emaMacro1h !== undefined && emaMacro1h > 0
      ? ((closes1h[i1h] - emaMacro1h) / emaMacro1h) * 100
      : undefined;

  const rawMacro4h = emaMacro4hArr[i4h];
  const rawMacro4hPrev = emaMacro4hArr[prevMacro4hIdx];
  const emaMacro4h = Number.isFinite(rawMacro4h) ? rawMacro4h : undefined;
  const macroSlope4hPct =
    Number.isFinite(rawMacro4h) && Number.isFinite(rawMacro4hPrev) && rawMacro4hPrev > 0
      ? ((rawMacro4h - rawMacro4hPrev) / rawMacro4hPrev) * 100
      : undefined;
  const macroDist4hPct =
    emaMacro4h !== undefined && emaMacro4h > 0
      ? ((closes4h[i4h] - emaMacro4h) / emaMacro4h) * 100
      : undefined;

  const rawAdx4h = adx4hObj.adx[i4h];

  const metrics: CryptoRegimeMetrics = {
    emaFast1h: emaFast1hArr[i1h],
    emaSlow1h: emaSlow1hArr[i1h],
    emaMacro1h,
    macroSlope1hPct,
    macroDist1hPct,
    emaFast4h,
    emaSlow4h,
    emaMacro4h,
    macroSlope4hPct,
    macroDist4hPct,
    slope4hPct,
    slopeSlow4hPct,
    atr15m: atr15mObj.atr[i15],
    atrPct15m: atr15mObj.atrPct[i15],
    atrPct1h: atr1hObj.atrPct[i1h],
    adx15m: adx15mObj.adx[i15],
    adx1h: adx1hObj.adx[i1h],
    adx4h: Number.isFinite(rawAdx4h) ? rawAdx4h : undefined,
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
  const emaMacro1hArr = computeEmaSeries(closes1h, cfg.emaMacro1hPeriod);
  const emaFast4hArr = computeEmaSeries(closes4h, cfg.emaFastPeriod);
  const emaSlow4hArr = computeEmaSeries(closes4h, cfg.emaSlowPeriod);
  const emaMacro4hArr = computeEmaSeries(closes4h, cfg.emaMacro4hPeriod);

  const atr15mObj = computeWilderAtrSeries(candles15m, cfg.wilderPeriod);
  const atr1hObj = computeWilderAtrSeries(candles1h, cfg.wilderPeriod);
  const adx15mObj = computeWilderAdxSeries(candles15m, cfg.wilderPeriod);
  const adx1hObj = computeWilderAdxSeries(candles1h, cfg.wilderPeriod);
  const adx4hObj = computeWilderAdxSeries(c4h, cfg.wilderPeriod);

  const bb15m = computeBollingerBandsSeries(closes15m, cfg.bbPeriod, 2.0);
  const bbPctile15m = computeRollingPercentileRankSeries(bb15m.bandwidthPct, cfg.bbPercentileLookback);
  const ewmaBurst15m = computeEwmaVolBurstSeries(closes15m);

  const min4hNeeded = Math.max(cfg.minWarmupBars4h, cfg.emaSlowPeriod + cfg.slope4hLookbackBars);
  const min1hNeeded = Math.max(cfg.minWarmupBars1h, cfg.emaSlowPeriod, cfg.wilderPeriod * 2 + 1);
  const min15mNeeded = Math.max(cfg.minWarmupBars15m, cfg.bbPeriod + 10, cfg.wilderPeriod * 2 + 1);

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
    const prevMacro4hIdx = Math.max(0, ptr4h - cfg.macroSlope4hLookbackBars);
    const prevMacro1hIdx = Math.max(0, ptr1h - cfg.macroSlope1hLookbackBars);

    const emaFast4h = emaFast4hArr[ptr4h];
    const emaFast4hPrev = emaFast4hArr[prev4hIdx];
    const slope4hPct =
      Number.isFinite(emaFast4h) && Number.isFinite(emaFast4hPrev) && emaFast4hPrev > 0
        ? ((emaFast4h - emaFast4hPrev) / emaFast4hPrev) * 100
        : 0;

    const emaSlow4h = emaSlow4hArr[ptr4h];
    const emaSlow4hPrev = emaSlow4hArr[prev4hIdx];
    const slopeSlow4hPct =
      Number.isFinite(emaSlow4h) && Number.isFinite(emaSlow4hPrev) && emaSlow4hPrev > 0
        ? ((emaSlow4h - emaSlow4hPrev) / emaSlow4hPrev) * 100
        : 0;

    const rawMacro1h = emaMacro1hArr[ptr1h];
    const rawMacro1hPrev = emaMacro1hArr[prevMacro1hIdx];
    const emaMacro1h = Number.isFinite(rawMacro1h) ? rawMacro1h : undefined;
    const macroSlope1hPct =
      Number.isFinite(rawMacro1h) && Number.isFinite(rawMacro1hPrev) && rawMacro1hPrev > 0
        ? ((rawMacro1h - rawMacro1hPrev) / rawMacro1hPrev) * 100
        : undefined;
    const macroDist1hPct =
      emaMacro1h !== undefined && emaMacro1h > 0
        ? ((closes1h[ptr1h] - emaMacro1h) / emaMacro1h) * 100
        : undefined;

    const rawMacro4h = emaMacro4hArr[ptr4h];
    const rawMacro4hPrev = emaMacro4hArr[prevMacro4hIdx];
    const emaMacro4h = Number.isFinite(rawMacro4h) ? rawMacro4h : undefined;
    const macroSlope4hPct =
      Number.isFinite(rawMacro4h) && Number.isFinite(rawMacro4hPrev) && rawMacro4hPrev > 0
        ? ((rawMacro4h - rawMacro4hPrev) / rawMacro4hPrev) * 100
        : undefined;
    const macroDist4hPct =
      emaMacro4h !== undefined && emaMacro4h > 0
        ? ((closes4h[ptr4h] - emaMacro4h) / emaMacro4h) * 100
        : undefined;

    const rawAdx4h = adx4hObj.adx[ptr4h];

    const metrics: CryptoRegimeMetrics = {
      emaFast1h: emaFast1hArr[ptr1h],
      emaSlow1h: emaSlow1hArr[ptr1h],
      emaMacro1h,
      macroSlope1hPct,
      macroDist1hPct,
      emaFast4h,
      emaSlow4h,
      emaMacro4h,
      macroSlope4hPct,
      macroDist4hPct,
      slope4hPct,
      slopeSlow4hPct,
      atr15m: atr15mObj.atr[i15],
      atrPct15m: atr15mObj.atrPct[i15],
      atrPct1h: atr1hObj.atrPct[ptr1h],
      adx15m: adx15mObj.adx[i15],
      adx1h: adx1hObj.adx[ptr1h],
      adx4h: Number.isFinite(rawAdx4h) ? rawAdx4h : undefined,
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
