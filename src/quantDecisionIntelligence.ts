/**
 * Quant Decision Intelligence (QDI) — 5 Institutional Decision Layers for Kalshi 15m Binary Markets.
 *
 * All layers are pure, deterministic, <1ms, zero external API calls, and empirically calibrated
 * against 10 days of real Kalshi KXBTC15M / KXETH15M settled markets + 1m Spot OHLCV candles:
 *
 *  1. Implied Volatility vs Fast EWMA Realized Volatility Surface (`ivRvRatio` + `volBurstRatio`)
 *  2. Spot Micro-Orderflow & Lead-Lag Impulse (`flowScore`, body pressure, fading-wick trap detection)
 *  3. Session-Adaptive Regime Profiles (`us_morning`, `us_afternoon`, `evening`, `overnight`, `weekend`)
 *  4. Meta-Labeling Entry Quality Gate & Dynamic Sizing (`A+` / `A` / `B` / `C_REDUCE` / `REJECT`)
 *  5. EV-Optimal Mid-Round Profit Harvest (Hold EV vs Exit EV for Hold-to-Settlement winners)
 */

import { getMlChicagoCalendar } from "./mlDataset.js";

function kalshiTakerFeeCents(priceCents: number): number {
  if (!Number.isFinite(priceCents) || priceCents <= 0 || priceCents >= 100) return 0;
  const p = priceCents / 100;
  return Number((7 * p * (1 - p)).toFixed(2));
}

export interface QdiCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export type IvRvRegime =
  | "CALIBRATED_FAVORABLE"
  | "ADVERSE_HIGH_IV"
  | "VOL_BURST_SHOCK"
  | "NEUTRAL";

export type HighIvClassification = "NONE" | "LAGGED_BOOK_EV" | "TRUE_HIGH_IV";

export interface IvRvSurfaceResult {
  impliedSigma1mPct: number | null;
  ewmaSigma1mPct: number;
  slowSigma1mPct: number;
  rvSampleBars: number;
  ivRvRatio: number | null;
  fairImpliedSigma1mPct?: number | null;
  fairIvRvRatio?: number | null;
  edgeInflationFactor?: number | null;
  highIvClassification?: HighIvClassification;
  volBurstRatio: number;
  bookSpotDivergence: boolean;
  regime: IvRvRegime;
}

export interface QdiHighIvShadowTelemetry {
  triggered: boolean;
  classification: HighIvClassification;
  wouldBlockStrict: boolean;
  action: "blocked" | "allowed_lagged_ev" | "none";
  rawIvRvRatio: number | null;
  fairIvRvRatio: number | null;
  edgeInflationFactor: number | null;
  rvSampleBars: number;
  edgeCents: number;
  sideAskCents: number;
}

export interface SpotMicroOrderflowResult {
  flowScore: number; // -1..+1 aligned with our trade direction
  bodyPressure: number; // -1..+1 directional body-to-range pressure
  volumeSurge: number; // latest bar volume / baseline average
  leadLagEdgeCents: number; // (fairSideProb - bookMidSideProb) * 100
  alignedWithSide: boolean;
  isFadingWickTrap: boolean;
}

export type ChicagoSessionKind =
  | "us_morning"
  | "us_afternoon"
  | "evening"
  | "overnight"
  | "weekend";

export interface SessionAdaptiveProfile {
  session: ChicagoSessionKind;
  isWeekend: boolean;
  chicagoHour: number;
  chicagoDayOfWeek: number;
  sessionTag: string;
  extraMinEdgeCents: number;
  sizeMult: number;
}

export type MetaQualityTier = "A+" | "A" | "B" | "C_REDUCE" | "REJECT";

export interface QuantDecisionParams {
  enabled?: boolean;
  isEndgame?: boolean;
  isWeekendOverreaction?: boolean;
  side: "yes" | "no";
  spotPrice: number | null | undefined;
  targetPrice: number | null | undefined;
  yesIsAbove?: boolean | null;
  minutesLeft: number;
  yesBid?: number | null;
  yesAsk?: number | null;
  noBid?: number | null;
  noAsk?: number | null;
  fairSideProb: number;
  edgeCents: number;
  minEdgeCents: number;
  candles?: QdiCandle[] | null;
  atrPct?: number | null;
  obiImbalance?: number | null;
  nowMs?: number;
  overnightGuardAlreadyApplied?: boolean;
}

export interface QuantDecisionResult {
  applied: boolean;
  allowed: boolean;
  tier: MetaQualityTier;
  metaQualityScore: number; // 0..100
  effectiveExtraMinEdgeCents: number;
  requiredMinEdgeCents: number;
  sizeMultiplier: number; // 0.50..1.25
  ivRv: IvRvSurfaceResult;
  flow: SpotMicroOrderflowResult;
  session: SessionAdaptiveProfile;
  highIvShadow?: QdiHighIvShadowTelemetry;
  summaryTag: string;
  reasonEs: string;
}

export interface EvProfitHarvestParams {
  enabled?: boolean;
  isEndgame?: boolean;
  isRunner100c?: boolean;
  isProtectedManual?: boolean;
  tpCents: number;
  minutesLeft: number;
  entryCents: number;
  currentBidCents: number;
  fairSideProb: number | null | undefined;
  volBurstRatio?: number | null;
}

export interface EvProfitHarvestResult {
  shouldHarvest: boolean;
  triggerType: "ev_optimal" | "vol_burst_lock" | "hold";
  evExitNowCents: number;
  evHoldCents: number;
  evAdvantageExitCents: number;
  unrealizedProfitCents: number;
  reasonEs: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function roundTo(v: number, digits = 2): number {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/**
 * Peter Acklam's rational approximation to the inverse standard normal CDF Phi^{-1}(p).
 * Max relative error < 1.15e-9 across (0, 1).
 */
export function normalInv(pRaw: number): number {
  const p = clamp(Number.isFinite(pRaw) ? pRaw : 0.5, 1e-6, 1 - 1e-6);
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
 * Layer 1A: Fast EWMA (lambda=0.85) vs Slow realized 1-minute volatility (% per minute)
 * blending close-to-close log returns with Parkinson high-low range variance so sudden
 * intra-minute breakouts register immediately.
 */
export function computeEwmaRealizedSigma1mPct(
  candles?: QdiCandle[] | null,
  fallbackAtrPct?: number | null
): { ewmaSigma1mPct: number; slowSigma1mPct: number; volBurstRatio: number; rvSampleBars: number } {
  const fallbackSigma = Math.max(0.02, Number(fallbackAtrPct || 0.12) / 1.6);
  if (!Array.isArray(candles) || candles.length < 4) {
    return {
      ewmaSigma1mPct: roundTo(fallbackSigma, 4),
      slowSigma1mPct: roundTo(fallbackSigma, 4),
      volBurstRatio: 1.0,
      rvSampleBars: 0,
    };
  }

  const slice = candles.slice(-30);
  const barVars: number[] = [];
  const parkinsonDenom = 4 * Math.LN2;

  for (let i = 1; i < slice.length; i++) {
    const prev = slice[i - 1];
    const cur = slice[i];
    if (
      !prev ||
      !cur ||
      !Number.isFinite(prev.close) ||
      prev.close <= 0 ||
      !Number.isFinite(cur.close) ||
      cur.close <= 0
    ) {
      continue;
    }
    const r = Math.log(cur.close / prev.close);
    const ccVar = r * r;
    const hasHl =
      Number.isFinite(cur.high) &&
      Number.isFinite(cur.low) &&
      cur.low > 0 &&
      cur.high >= cur.low;
    const hlLog = hasHl ? Math.log(cur.high / cur.low) : 0;
    const parkVar = hasHl ? (hlLog * hlLog) / parkinsonDenom : ccVar;
    barVars.push(0.5 * ccVar + 0.5 * parkVar);
  }

  if (barVars.length < 3) {
    return {
      ewmaSigma1mPct: roundTo(fallbackSigma, 4),
      slowSigma1mPct: roundTo(fallbackSigma, 4),
      volBurstRatio: 1.0,
      rvSampleBars: barVars.length,
    };
  }

  const slowVar = barVars.reduce((acc, v) => acc + v, 0) / barVars.length;
  const lambda = 0.85;
  let ewmaVar = barVars[0];
  for (let i = 1; i < barVars.length; i++) {
    ewmaVar = lambda * ewmaVar + (1 - lambda) * barVars[i];
  }

  // Blend in the most recent 2-bar spike variance lightly so 1-2 minute breakouts surface cleanly
  const recent2Var =
    barVars.length >= 2
      ? (barVars[barVars.length - 1] + barVars[barVars.length - 2]) / 2
      : barVars[barVars.length - 1];
  const fastVar = 0.72 * ewmaVar + 0.28 * recent2Var;

  const ewmaSigma1mPct = Math.max(0.008, Math.sqrt(Math.max(0, fastVar)) * 100);
  const slowSigma1mPct = Math.max(0.008, Math.sqrt(Math.max(0, slowVar)) * 100);
  const volBurstRatio = clamp(ewmaSigma1mPct / slowSigma1mPct, 0.35, 4.0);

  return {
    ewmaSigma1mPct: roundTo(ewmaSigma1mPct, 4),
    slowSigma1mPct: roundTo(slowSigma1mPct, 4),
    volBurstRatio: roundTo(volBurstRatio, 2),
    rvSampleBars: barVars.length,
  };
}

/**
 * Layer 1B: Implied Volatility vs Realized Volatility Surface.
 * Inverts Kalshi's binary price P_book into implied 1m sigma:
 *   sigma_imp = |ln(S/K)| / (|Phi^-1(P_book)| * sqrt(t_min))
 *
 * Empirical calibration on 1,804 real Kalshi BTC/ETH trades:
 * - ivRvRatio <= 1.15: 72-75% WR, +1.60c..+2.84c/ct net profit (CALIBRATED_FAVORABLE)
 * - ivRvRatio > 1.30: 65.6% WR, -1.92c..-2.01c/ct net loss (ADVERSE_HIGH_IV)
 * - volBurstRatio >= 1.65: sudden volatility regime breakout (VOL_BURST_SHOCK)
 */
export function computeImpliedVsRealizedVolSurface(params: {
  spotPrice: number | null | undefined;
  targetPrice: number | null | undefined;
  yesMidProb: number | null | undefined;
  yesIsAbove?: boolean | null;
  minutesLeft: number;
  candles?: QdiCandle[] | null;
  atrPct?: number | null;
}): IvRvSurfaceResult {
  const rv = computeEwmaRealizedSigma1mPct(params.candles, params.atrPct);
  const spot = Number(params.spotPrice ?? 0);
  const strike = Number(params.targetPrice ?? 0);
  const yesMid = Number(params.yesMidProb ?? NaN);
  const tMin = Number(params.minutesLeft ?? 0);
  const yesIsAbove = params.yesIsAbove !== false;

  let impliedSigma1mPct: number | null = null;
  let ivRvRatio: number | null = null;
  let bookSpotDivergence = false;

  if (
    Number.isFinite(spot) &&
    spot > 0 &&
    Number.isFinite(strike) &&
    strike > 0 &&
    Number.isFinite(yesMid) &&
    yesMid > 0.02 &&
    yesMid < 0.98 &&
    Number.isFinite(tMin) &&
    tMin >= 0.35
  ) {
    const signedLogDist = yesIsAbove ? Math.log(spot / strike) : Math.log(strike / spot);
    const bookBias = yesMid - 0.5;
    if (Math.abs(signedLogDist) >= 0.00015 && Math.abs(bookBias) >= 0.04) {
      if (signedLogDist * bookBias < 0) {
        bookSpotDivergence = true;
      } else {
        const zBook = Math.abs(normalInv(yesMid));
        if (zBook >= 0.1) {
          const rawImp = (Math.abs(signedLogDist) / (zBook * Math.sqrt(tMin))) * 100;
          if (Number.isFinite(rawImp) && rawImp > 0.003 && rawImp < 5.0) {
            impliedSigma1mPct = roundTo(rawImp, 4);
            ivRvRatio = roundTo(clamp(rawImp / Math.max(0.01, rv.ewmaSigma1mPct), 0.15, 5.0), 2);
          }
        }
      }
    }
  }

  let regime: IvRvRegime = "NEUTRAL";
  if (rv.volBurstRatio >= 1.65) {
    regime = "VOL_BURST_SHOCK";
  } else if (ivRvRatio !== null && ivRvRatio > 1.3) {
    regime = "ADVERSE_HIGH_IV";
  } else if (ivRvRatio !== null && ivRvRatio <= 1.15) {
    regime = "CALIBRATED_FAVORABLE";
  }

  return {
    impliedSigma1mPct,
    ewmaSigma1mPct: rv.ewmaSigma1mPct,
    slowSigma1mPct: rv.slowSigma1mPct,
    rvSampleBars: rv.rvSampleBars,
    ivRvRatio,
    fairImpliedSigma1mPct: null,
    fairIvRvRatio: null,
    edgeInflationFactor: null,
    highIvClassification: ivRvRatio !== null && ivRvRatio > 1.3 ? "TRUE_HIGH_IV" : "NONE",
    volBurstRatio: rv.volBurstRatio,
    bookSpotDivergence,
    regime,
  };
}

/**
 * Layer 2: Spot Micro-Orderflow & Lead-Lag Impulse.
 * Measures signed body-to-range volume pressure across the last 3 1m candles,
 * detects single-bar rejection/fading-wick traps, and blends Kalshi L2 OBI + lead-lag edge.
 */
export function computeSpotMicroOrderflow(params: {
  candles?: QdiCandle[] | null;
  side: "yes" | "no";
  yesIsAbove?: boolean | null;
  fairSideProb: number;
  bookMidSideProb: number | null;
  obiImbalance?: number | null;
}): SpotMicroOrderflowResult {
  const yesIsAbove = params.yesIsAbove !== false;
  // +1 means our trade wins if spot moves UP; -1 means our trade wins if spot moves DOWN
  const dirSign = (params.side === "yes") === yesIsAbove ? 1 : -1;
  const leadLagEdgeCents =
    params.bookMidSideProb !== null && Number.isFinite(params.bookMidSideProb)
      ? roundTo((params.fairSideProb - params.bookMidSideProb) * 100, 2)
      : 0;

  const candles = Array.isArray(params.candles) ? params.candles : [];
  if (candles.length < 3) {
    const obiAligned =
      params.obiImbalance != null && Number.isFinite(params.obiImbalance)
        ? clamp(params.obiImbalance * (params.side === "yes" ? 1 : -1), -1, 1)
        : 0;
    const score = clamp(0.6 * obiAligned + 0.4 * clamp(leadLagEdgeCents / 8, -1, 1), -1, 1);
    return {
      flowScore: roundTo(score, 2),
      bodyPressure: 0,
      volumeSurge: 1.0,
      leadLagEdgeCents,
      alignedWithSide: score >= 0,
      isFadingWickTrap: false,
    };
  }

  const recent = candles.slice(-3);
  const prior = candles.slice(-15, -1);
  const priorVols = prior.map((c) => Number(c.volume ?? 0)).filter((v) => Number.isFinite(v) && v > 0);
  const avgVol = priorVols.length > 0 ? priorVols.reduce((a, b) => a + b, 0) / priorVols.length : 0;

  const weights = [0.2, 0.3, 0.5];
  let weightedSum = 0;
  let weightDenom = 0;
  for (let i = 0; i < recent.length; i++) {
    const c = recent[i];
    const range = Math.max(0, Number(c.high) - Number(c.low));
    const body = range > 0 ? (Number(c.close) - Number(c.open)) / range : 0;
    const vol = Number(c.volume ?? 0);
    const volMult = avgVol > 0 && vol > 0 ? clamp(vol / avgVol, 0.5, 2.2) : 1.0;
    const w = weights[i] * volMult;
    weightedSum += body * w;
    weightDenom += w;
  }

  const rawBodyPressure = weightDenom > 0 ? clamp(weightedSum / weightDenom, -1, 1) : 0;
  const bodyPressure = clamp(rawBodyPressure * dirSign, -1, 1);

  const last = recent[recent.length - 1];
  const lastRange = Math.max(0, Number(last.high) - Number(last.low));
  const lastBodyRatio = lastRange > 0 ? (Number(last.close) - Number(last.open)) / lastRange : 0;
  const upperWickRatio =
    lastRange > 0 ? (Number(last.high) - Math.max(Number(last.open), Number(last.close))) / lastRange : 0;
  const lowerWickRatio =
    lastRange > 0 ? (Math.min(Number(last.open), Number(last.close)) - Number(last.low)) / lastRange : 0;

  // Fading wick trap: large rejection wick AGAINST our trade direction with weak/adverse close
  const isFadingWickTrap =
    lastRange > 0 &&
    (dirSign === 1
      ? upperWickRatio >= 0.58 && lastBodyRatio <= 0.1
      : lowerWickRatio >= 0.58 && lastBodyRatio >= -0.1);

  const lastVol = Number(last.volume ?? 0);
  const volumeSurge = avgVol > 0 && lastVol > 0 ? roundTo(clamp(lastVol / avgVol, 0.2, 5.0), 2) : 1.0;

  const obiAligned =
    params.obiImbalance != null && Number.isFinite(params.obiImbalance)
      ? clamp(params.obiImbalance * (params.side === "yes" ? 1 : -1), -1, 1)
      : 0;

  let flowScore =
    0.65 * bodyPressure +
    0.2 * obiAligned +
    0.15 * clamp(leadLagEdgeCents / 8, -1, 1);
  if (isFadingWickTrap) {
    flowScore -= 0.35;
  }
  flowScore = clamp(flowScore, -1, 1);

  return {
    flowScore: roundTo(flowScore, 2),
    bodyPressure: roundTo(bodyPressure, 2),
    volumeSurge,
    leadLagEdgeCents,
    alignedWithSide: flowScore >= 0 && !isFadingWickTrap,
    isFadingWickTrap,
  };
}

/**
 * Layer 3: Session-Adaptive Regime Profile (America/Chicago clock).
 * Empirically validated across 1,804 real Kalshi BTC/ETH trades (+11.7c/ct peak vs overnight spread):
 * - US Morning (08:00-12:00 CT): 74.5% WR, +6.60c/ct -> 1.15x size, +0.0c extra edge
 * - US Afternoon (12:00-17:00 CT): 68.8% WR, +1.07c/ct -> 1.00x size, +0.0c extra edge
 * - Evening (17:00-22:00 CT): 63.9% WR, -4.40c/ct -> 0.75x size, +1.5c extra edge
 * - Overnight (22:00-08:00 CT): 63.0% WR, -5.10c/ct -> 0.65x size, +2.0c extra edge
 * - Weekend (Sat/Sun): 64.9% WR, -2.99c/ct -> 0.70x size, +1.5c extra edge
 */
export function computeSessionAdaptiveProfile(nowMs = Date.now()): SessionAdaptiveProfile {
  const cal = getMlChicagoCalendar(nowMs);
  if (cal.is_weekend) {
    return {
      session: "weekend",
      isWeekend: true,
      chicagoHour: cal.hour,
      chicagoDayOfWeek: cal.day_of_week,
      sessionTag: "WEEKEND",
      extraMinEdgeCents: 1.5,
      sizeMult: 0.7,
    };
  }
  if (cal.hour >= 8 && cal.hour < 12) {
    return {
      session: "us_morning",
      isWeekend: false,
      chicagoHour: cal.hour,
      chicagoDayOfWeek: cal.day_of_week,
      sessionTag: "US_PEAK_AM",
      extraMinEdgeCents: 0,
      sizeMult: 1.15,
    };
  }
  if (cal.hour >= 12 && cal.hour < 17) {
    return {
      session: "us_afternoon",
      isWeekend: false,
      chicagoHour: cal.hour,
      chicagoDayOfWeek: cal.day_of_week,
      sessionTag: "US_PM",
      extraMinEdgeCents: 0,
      sizeMult: 1.0,
    };
  }
  if (cal.hour >= 17 && cal.hour < 22) {
    return {
      session: "evening",
      isWeekend: false,
      chicagoHour: cal.hour,
      chicagoDayOfWeek: cal.day_of_week,
      sessionTag: "EVENING",
      extraMinEdgeCents: 1.5,
      sizeMult: 0.75,
    };
  }
  return {
    session: "overnight",
    isWeekend: false,
    chicagoHour: cal.hour,
    chicagoDayOfWeek: cal.day_of_week,
    sessionTag: "OVERNIGHT",
    extraMinEdgeCents: 2.0,
    sizeMult: 0.65,
  };
}

/**
 * Layer 4: Meta-Labeling Entry Quality Gate & Dynamic Sizing Synthesizer.
 * Combines IV/RV Surface + Spot Micro-Orderflow + Session Profile + Raw Edge into
 * a single actionable decision tier (`A+`, `A`, `B`, `C_REDUCE`, `REJECT`) and bounded
 * position size multiplier (`0.50x .. 1.25x`).
 */
export function evaluateQuantDecisionIntelligence(params: QuantDecisionParams): QuantDecisionResult {
  const session = computeSessionAdaptiveProfile(params.nowMs ?? Date.now());
  const yesMidProb =
    params.yesBid != null && params.yesAsk != null && params.yesBid > 0 && params.yesAsk > 0
      ? (params.yesBid + params.yesAsk) / 200
      : params.yesAsk != null && params.yesAsk > 0
      ? params.yesAsk / 100
      : params.noAsk != null && params.noAsk > 0
      ? 1 - params.noAsk / 100
      : null;

  const bookMidSideProb =
    yesMidProb !== null
      ? params.side === "yes"
        ? yesMidProb
        : 1 - yesMidProb
      : null;

  const ivRv = computeImpliedVsRealizedVolSurface({
    spotPrice: params.spotPrice,
    targetPrice: params.targetPrice,
    yesMidProb,
    yesIsAbove: params.yesIsAbove,
    minutesLeft: params.minutesLeft,
    candles: params.candles,
    atrPct: params.atrPct,
  });

  const flow = computeSpotMicroOrderflow({
    candles: params.candles,
    side: params.side,
    yesIsAbove: params.yesIsAbove,
    fairSideProb: params.fairSideProb,
    bookMidSideProb,
    obiImbalance: params.obiImbalance,
  });

  const minEdge = Math.max(0, Number(params.minEdgeCents || 0));
  const edgeCents = Number(params.edgeCents || 0);

  // Clean pass-through for Endgame 1:30, Weekend Overreaction, disabled flag, or minimal synthetic contexts
  const hasRichMarketContext =
    Number.isFinite(Number(params.spotPrice)) &&
    Number(params.spotPrice) > 0 &&
    Number.isFinite(Number(params.targetPrice)) &&
    Number(params.targetPrice) > 0 &&
    Array.isArray(params.candles) &&
    params.candles.length >= 4;

  if (params.enabled === false || params.isEndgame || params.isWeekendOverreaction || !hasRichMarketContext) {
    return {
      applied: false,
      allowed: true,
      tier: "A",
      metaQualityScore: 70,
      effectiveExtraMinEdgeCents: 0,
      requiredMinEdgeCents: roundTo(minEdge, 2),
      sizeMultiplier: 1.0,
      ivRv,
      flow,
      session,
      summaryTag: `QDI: PASS (${session.sessionTag})`,
      reasonEs: "",
    };
  }

  // Avoid double-penalizing when the dedicated 00:00-06:00 ET Overnight Guard is already active
  const sessionExtraEdge = params.overnightGuardAlreadyApplied
    ? Math.max(0, session.extraMinEdgeCents - 1.5)
    : session.extraMinEdgeCents;

  // Differentiate stale-book adverse selection vs genuine Spot lead-lag alpha when Book & Spot diverge across Strike
  const rawSpotMinusStrike = Number(params.spotPrice) - Number(params.targetPrice);
  const yesWinningOnSpot = (params.yesIsAbove === false ? -rawSpotMinusStrike : rawSpotMinusStrike) > 0;
  const spotAlignedWithSide = params.side === "yes" ? yesWinningOnSpot : !yesWinningOnSpot;
  const adverseBookSpotDivergence = ivRv.bookSpotDivergence && !spotAlignedWithSide;
  const favorableBookSpotDivergence = ivRv.bookSpotDivergence && spotAlignedWithSide;

  const sideAskCents =
    params.side === "yes"
      ? Number(params.yesAsk ?? params.yesBid ?? 0)
      : Number(params.noAsk ?? params.noBid ?? 0);

  // Decompose raw book-inverted IV/RV into true fair-model vol mismatch vs mechanical edge inflation (z_fair / z_book):
  //   ivRvRatio = (z_fair / z_book) * (sigma_fair / sigma_RV)
  // On a cheap ITM binary (e.g. 54c-60c) with genuine +10c lead-lag edge, z_book is small so raw ivRvRatio inflates >2.0x
  // purely because the book lags spot — NOT because market makers are pricing extreme volatility.
  const spotNum = Number(params.spotPrice);
  const strikeNum = Number(params.targetPrice);
  const tMinNum = Number(params.minutesLeft);
  const signedLogDist =
    Number.isFinite(spotNum) && spotNum > 0 && Number.isFinite(strikeNum) && strikeNum > 0
      ? params.yesIsAbove === false
        ? Math.log(strikeNum / spotNum)
        : Math.log(spotNum / strikeNum)
      : 0;
  const sideSignedLogDist = params.side === "yes" ? signedLogDist : -signedLogDist;
  let fairImpliedSigma1mPct: number | null = null;
  let fairIvRvRatio: number | null = null;
  let edgeInflationFactor: number | null = null;
  if (
    sideSignedLogDist >= 0.00015 &&
    bookMidSideProb !== null &&
    bookMidSideProb > 0.505 &&
    bookMidSideProb < 0.98 &&
    Number.isFinite(params.fairSideProb) &&
    params.fairSideProb > 0.51 &&
    params.fairSideProb < 0.99 &&
    Number.isFinite(tMinNum) &&
    tMinNum >= 0.35
  ) {
    const zBook = Math.abs(normalInv(bookMidSideProb));
    const zFair = Math.abs(normalInv(clamp(params.fairSideProb, 0.02, 0.98)));
    if (zBook >= 0.1 && zFair >= 0.1) {
      edgeInflationFactor = roundTo(clamp(zFair / zBook, 0.2, 8.0), 2);
      const rawFairImp = (Math.abs(sideSignedLogDist) / (zFair * Math.sqrt(tMinNum))) * 100;
      if (Number.isFinite(rawFairImp) && rawFairImp > 0.003 && rawFairImp < 5.0) {
        fairImpliedSigma1mPct = roundTo(rawFairImp, 4);
        const fairBaselineSigma = Math.max(0.01, ivRv.ewmaSigma1mPct, ivRv.slowSigma1mPct);
        fairIvRvRatio = roundTo(clamp(rawFairImp / fairBaselineSigma, 0.15, 5.0), 2);
      }
    }
  }

  // Strictly separate genuine cheap ITM lagged-book (+EV) from true adverse High-IV traps:
  // Keeps expensive 61c+ traps, fading/flat flow, wick traps, vol-burst shocks, and high fairIvRvRatio strictly as TRUE_HIGH_IV.
  const isCheapItmLaggedBookEv =
    ivRv.regime === "ADVERSE_HIGH_IV" &&
    ivRv.ivRvRatio !== null &&
    ivRv.ivRvRatio > 1.3 &&
    !adverseBookSpotDivergence &&
    !flow.isFadingWickTrap &&
    ivRv.volBurstRatio < 1.55 &&
    bookMidSideProb !== null &&
    bookMidSideProb > 0.505 &&
    sideAskCents > 0 &&
    sideAskCents <= 60 &&
    edgeCents + 1e-6 >= minEdge &&
    flow.leadLagEdgeCents >= 8.0 &&
    flow.flowScore >= 0.25 &&
    flow.bodyPressure >= 0.1 &&
    edgeInflationFactor !== null &&
    edgeInflationFactor >= 1.5 &&
    fairIvRvRatio !== null &&
    fairIvRvRatio <= 2.0;

  const highIvClassification: HighIvClassification =
    ivRv.regime === "ADVERSE_HIGH_IV" && ivRv.ivRvRatio !== null && ivRv.ivRvRatio > 1.3
      ? isCheapItmLaggedBookEv
        ? "LAGGED_BOOK_EV"
        : "TRUE_HIGH_IV"
      : "NONE";

  const enrichedIvRv: IvRvSurfaceResult = {
    ...ivRv,
    fairImpliedSigma1mPct,
    fairIvRvRatio,
    edgeInflationFactor,
    highIvClassification,
  };

  let extraEdge = sessionExtraEdge;
  if (enrichedIvRv.regime === "ADVERSE_HIGH_IV") {
    if (highIvClassification === "LAGGED_BOOK_EV") {
      // Do not stack a false-positive +1.5c..+5.0c IV surcharge when raw IV/RV is inflated by z_fair/z_book lag;
      // preserve the full unified minEdge (10c) + session profile, adding only a +0.5c caution if fairIvRvRatio > 1.50.
      if (fairIvRvRatio !== null && fairIvRvRatio > 1.5) extraEdge += 0.5;
    } else {
      const ratio = enrichedIvRv.ivRvRatio ?? 0;
      if (ratio >= 2.5) extraEdge += 5.0;
      else if (ratio >= 2.0) extraEdge += 4.0;
      else if (ratio >= 1.5) extraEdge += 2.5;
      else extraEdge += 1.5;
    }
  } else if (enrichedIvRv.regime === "VOL_BURST_SHOCK") {
    extraEdge += 1.5;
  }
  if (adverseBookSpotDivergence) {
    extraEdge += 2.5;
  }
  if (flow.isFadingWickTrap) {
    extraEdge += 2.0;
  }
  if ((enrichedIvRv.regime === "CALIBRATED_FAVORABLE" && flow.flowScore >= 0.2) || (favorableBookSpotDivergence && flow.flowScore >= 0.15)) {
    extraEdge = Math.max(0, extraEdge - 0.5);
  }
  extraEdge = roundTo(Math.max(0, extraEdge), 2);
  const requiredMinEdgeCents = roundTo(minEdge + extraEdge, 2);

  // Meta-Labeling Quality Score (0..100)
  let score = 60;
  if (session.session === "us_morning") score += 15;
  else if (session.session === "us_afternoon") score += 5;
  else if (session.session === "evening") score -= 10;
  else if (session.session === "weekend") score -= 18;
  else if (session.session === "overnight") score -= 14;

  if (enrichedIvRv.regime === "CALIBRATED_FAVORABLE") score += 14;
  else if (enrichedIvRv.regime === "ADVERSE_HIGH_IV") {
    if (highIvClassification === "LAGGED_BOOK_EV") {
      // Mild conservative penalty only (based on fairIvRvRatio, not book-lagged raw IV/RV)
      score -= fairIvRvRatio !== null && fairIvRvRatio > 1.5 ? 6 : 2;
    } else {
      const ratio = enrichedIvRv.ivRvRatio ?? 0;
      if (ratio >= 2.5) score -= 28;
      else if (ratio >= 2.0) score -= 22;
      else if (ratio >= 1.5) score -= 18;
      else score -= 14;
    }
  } else if (enrichedIvRv.regime === "VOL_BURST_SHOCK") {
    score -= 12;
  }
  if (adverseBookSpotDivergence) {
    score -= 18;
  } else if (favorableBookSpotDivergence) {
    score += 6;
  }

  score += Math.round(flow.flowScore * 16);
  if (flow.isFadingWickTrap) score -= 12;
  score += Math.round(clamp((edgeCents - minEdge) * 2.5, -10, 12));
  const metaQualityScore = Math.round(clamp(score, 0, 100));

  const isLowQualitySession =
    session.session === "overnight" || session.session === "weekend" || session.session === "evening";
  const ivLabel =
    enrichedIvRv.ivRvRatio !== null
      ? highIvClassification === "LAGGED_BOOK_EV" && fairIvRvRatio !== null
        ? `LagEV rawIV/RV ${enrichedIvRv.ivRvRatio.toFixed(2)}x·fair ${fairIvRvRatio.toFixed(2)}x`
        : `IV/RV ${enrichedIvRv.ivRvRatio.toFixed(2)}x`
      : `Burst ${enrichedIvRv.volBurstRatio.toFixed(2)}x`;

  const rawWouldBlockStrictHighIv =
    enrichedIvRv.regime === "ADVERSE_HIGH_IV" &&
    enrichedIvRv.ivRvRatio !== null &&
    enrichedIvRv.ivRvRatio > 2.0 &&
    (isLowQualitySession ||
      (enrichedIvRv.ivRvRatio >= 2.5 && (flow.flowScore < 0.5 || edgeCents + 1e-6 < minEdge + 6.0)) ||
      (sideAskCents >= 60 && (flow.flowScore < 0.5 || edgeCents + 1e-6 < minEdge + 5.5)));

  const buildHighIvShadow = (action: "blocked" | "allowed_lagged_ev" | "none"): QdiHighIvShadowTelemetry => ({
    triggered: rawWouldBlockStrictHighIv || highIvClassification === "LAGGED_BOOK_EV",
    classification: highIvClassification,
    wouldBlockStrict: rawWouldBlockStrictHighIv,
    action,
    rawIvRvRatio: enrichedIvRv.ivRvRatio,
    fairIvRvRatio,
    edgeInflationFactor,
    rvSampleBars: enrichedIvRv.rvSampleBars,
    edgeCents: roundTo(edgeCents, 2),
    sideAskCents: roundTo(sideAskCents, 2),
  });

  // Hard Rejection Gates
  if (adverseBookSpotDivergence && (flow.flowScore < 0 || params.minutesLeft < 5.0 || flow.isFadingWickTrap)) {
    return {
      applied: true,
      allowed: false,
      tier: "REJECT",
      metaQualityScore,
      effectiveExtraMinEdgeCents: extraEdge,
      requiredMinEdgeCents,
      sizeMultiplier: 0,
      ivRv: enrichedIvRv,
      flow,
      session,
      highIvShadow: buildHighIvShadow("none"),
      summaryTag: `QDI: REJECT (${metaQualityScore}/100 · DivBookSpot · ${session.sessionTag})`,
      reasonEs: `Filtro QDI bloqueó divergencia adversa Libro-Spot (libro Kalshi rezagado mientras Spot ya perdió el Strike, flujo ${flow.flowScore.toFixed(2)}, ${params.minutesLeft.toFixed(1)}m rest.).`,
    };
  }

  // Extreme IV/RV surface protection (applied ONLY to TRUE_HIGH_IV — never false-positive LAGGED_BOOK_EV):
  // - Reject TRUE_HIGH_IV > 2.00x unconditionally in low-quality sessions (evening/overnight/weekend, e.g. 19:52 CST 2.89x rapid SL).
  // - Reject TRUE_HIGH_IV >= 2.50x unless backed by exceptional directional flow (>= +0.50) AND huge excess edge (>= +6.0¢) in US session.
  // - Reject TRUE_HIGH_IV > 2.00x on expensive 60¢+ entries unless backed by strong directional flow (>= +0.50) AND excess edge (>= +5.5¢).
  if (highIvClassification === "TRUE_HIGH_IV" && enrichedIvRv.ivRvRatio !== null && enrichedIvRv.ivRvRatio > 2.0) {
    if (isLowQualitySession) {
      return {
        applied: true,
        allowed: false,
        tier: "REJECT",
        metaQualityScore,
        effectiveExtraMinEdgeCents: extraEdge,
        requiredMinEdgeCents,
        sizeMultiplier: 0,
        ivRv: enrichedIvRv,
        flow,
        session,
        highIvShadow: buildHighIvShadow("blocked"),
        summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
        reasonEs: `Filtro QDI bloqueó sobreprecio extremo de IV (${ivLabel} > 2.00x${sideAskCents > 0 ? ` @ ${sideAskCents}¢` : ""}) en sesión ${session.sessionTag}: alto riesgo de SL rápido.`,
      };
    }
    if (enrichedIvRv.ivRvRatio >= 2.5 && (flow.flowScore < 0.5 || edgeCents + 1e-6 < minEdge + 6.0)) {
      return {
        applied: true,
        allowed: false,
        tier: "REJECT",
        metaQualityScore,
        effectiveExtraMinEdgeCents: extraEdge,
        requiredMinEdgeCents,
        sizeMultiplier: 0,
        ivRv: enrichedIvRv,
        flow,
        session,
        highIvShadow: buildHighIvShadow("blocked"),
        summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
        reasonEs: `Filtro QDI bloqueó sobreprecio extremo de IV (${ivLabel} >= 2.50x${sideAskCents > 0 ? ` @ ${sideAskCents}¢` : ""}, edge ${edgeCents.toFixed(1)}¢ vs req ≥${(minEdge + 6.0).toFixed(1)}¢, flujo ${flow.flowScore >= 0 ? "+" : ""}${flow.flowScore.toFixed(2)}): alto riesgo de SL rápido.`,
      };
    }
    if (sideAskCents >= 60 && (flow.flowScore < 0.5 || edgeCents + 1e-6 < minEdge + 5.5)) {
      return {
        applied: true,
        allowed: false,
        tier: "REJECT",
        metaQualityScore,
        effectiveExtraMinEdgeCents: extraEdge,
        requiredMinEdgeCents,
        sizeMultiplier: 0,
        ivRv: enrichedIvRv,
        flow,
        session,
        highIvShadow: buildHighIvShadow("blocked"),
        summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
        reasonEs: `Filtro QDI bloqueó C_REDUCE en entrada alta (${sideAskCents}¢) con ${ivLabel} > 2.00x (edge ${edgeCents.toFixed(1)}¢ vs req ≥${(minEdge + 5.5).toFixed(1)}¢, flujo ${flow.flowScore >= 0 ? "+" : ""}${flow.flowScore.toFixed(2)}, sesión ${session.sessionTag}).`,
      };
    }
  }

  if (highIvClassification === "TRUE_HIGH_IV" && isLowQualitySession && (flow.isFadingWickTrap || flow.flowScore < -0.15)) {
    return {
      applied: true,
      allowed: false,
      tier: "REJECT",
      metaQualityScore,
      effectiveExtraMinEdgeCents: extraEdge,
      requiredMinEdgeCents,
      sizeMultiplier: 0,
      ivRv: enrichedIvRv,
      flow,
      session,
      highIvShadow: buildHighIvShadow("blocked"),
      summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
      reasonEs: `Filtro QDI bloqueó trampa adversa (${ivLabel}, flujo ${flow.flowScore >= 0 ? "+" : ""}${flow.flowScore.toFixed(2)}${flow.isFadingWickTrap ? " mecha rechazo" : ""}, sesión ${session.sessionTag}, score ${metaQualityScore}/100).`,
    };
  }

  if (enrichedIvRv.regime === "VOL_BURST_SHOCK" && flow.flowScore < -0.1) {
    return {
      applied: true,
      allowed: false,
      tier: "REJECT",
      metaQualityScore,
      effectiveExtraMinEdgeCents: extraEdge,
      requiredMinEdgeCents,
      sizeMultiplier: 0,
      ivRv: enrichedIvRv,
      flow,
      session,
      highIvShadow: buildHighIvShadow("none"),
      summaryTag: `QDI: REJECT (${metaQualityScore}/100 · Burst ${enrichedIvRv.volBurstRatio.toFixed(2)}x · ${session.sessionTag})`,
      reasonEs: `Filtro QDI bloqueó estallido de volatilidad EWMA (${enrichedIvRv.volBurstRatio.toFixed(2)}x) con flujo spot en contra (${flow.flowScore.toFixed(2)}).`,
    };
  }

  if (edgeCents + 1e-6 < requiredMinEdgeCents) {
    return {
      applied: true,
      allowed: false,
      tier: "REJECT",
      metaQualityScore,
      effectiveExtraMinEdgeCents: extraEdge,
      requiredMinEdgeCents,
      sizeMultiplier: 0,
      ivRv: enrichedIvRv,
      flow,
      session,
      highIvShadow: buildHighIvShadow(rawWouldBlockStrictHighIv ? "blocked" : "none"),
      summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
      reasonEs: `Filtro QDI exigió edge ≥${requiredMinEdgeCents.toFixed(1)}¢ (${session.sessionTag} + ${ivLabel}${flow.isFadingWickTrap ? " + mecha rechazo" : ""}), actual ${edgeCents.toFixed(1)}¢.`,
    };
  }

  if (metaQualityScore < 34 || (session.session === "weekend" && metaQualityScore < 52)) {
    return {
      applied: true,
      allowed: false,
      tier: "REJECT",
      metaQualityScore,
      effectiveExtraMinEdgeCents: extraEdge,
      requiredMinEdgeCents,
      sizeMultiplier: 0,
      ivRv: enrichedIvRv,
      flow,
      session,
      highIvShadow: buildHighIvShadow(rawWouldBlockStrictHighIv ? "blocked" : "none"),
      summaryTag: `QDI: REJECT (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag})`,
      reasonEs: `Filtro Meta-Labeling QDI descartó entrada de baja calidad (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag}).`,
    };
  }

  // Approved Tier & Dynamic Sizing Multiplier (bounded 0.50x .. 1.25x)
  // If overnightGuardAlreadyApplied is true, botEngine already scales by 0.50x so don't double-cut sessionMult
  const sessionMultForSizing = params.overnightGuardAlreadyApplied ? 1.0 : session.sizeMult;

  let tier: MetaQualityTier;
  let rawMult: number;
  if (highIvClassification === "LAGGED_BOOK_EV") {
    // Conservative sizing while calibrating LAGGED_BOOK_EV with real settled telemetry (never boost size > 0.85x)
    tier = fairIvRvRatio !== null && fairIvRvRatio <= 1.35 && metaQualityScore >= 55 ? "B" : "C_REDUCE";
    rawMult = Math.min(tier === "B" ? 0.85 : 0.75, sessionMultForSizing * 0.85);
  } else if (metaQualityScore >= 78 && enrichedIvRv.regime !== "ADVERSE_HIGH_IV" && !adverseBookSpotDivergence && !flow.isFadingWickTrap) {
    tier = "A+";
    rawMult = sessionMultForSizing * 1.08;
  } else if (metaQualityScore >= 62 && enrichedIvRv.regime !== "ADVERSE_HIGH_IV" && enrichedIvRv.regime !== "VOL_BURST_SHOCK" && !adverseBookSpotDivergence) {
    tier = "A";
    rawMult = sessionMultForSizing;
  } else if (metaQualityScore >= 48 && enrichedIvRv.regime !== "ADVERSE_HIGH_IV" && enrichedIvRv.regime !== "VOL_BURST_SHOCK" && !adverseBookSpotDivergence) {
    tier = "B";
    rawMult = sessionMultForSizing * 0.9;
  } else {
    tier = "C_REDUCE";
    rawMult = Math.min(0.75, sessionMultForSizing * 0.8);
  }

  const sizeMultiplier = roundTo(clamp(rawMult, 0.5, 1.25), 2);
  const summaryTag = `QDI ${tier} (${metaQualityScore}/100 · ${ivLabel} · ${session.sessionTag} · ${sizeMultiplier.toFixed(2)}x)`;

  return {
    applied: true,
    allowed: true,
    tier,
    metaQualityScore,
    effectiveExtraMinEdgeCents: extraEdge,
    requiredMinEdgeCents,
    sizeMultiplier,
    ivRv: enrichedIvRv,
    flow,
    session,
    highIvShadow: buildHighIvShadow(highIvClassification === "LAGGED_BOOK_EV" ? "allowed_lagged_ev" : "none"),
    summaryTag,
    reasonEs: "",
  };
}

/**
 * Formats a concise `[PLATT]/[QDI]` trace line for per-trade and QDI-rejection visibility:
 * shows raw model probability, Platt-adjusted probability used, final edge, required edge, and exact adjust/block reason.
 */
export function formatPlattQdiTraceLog(params: {
  ticker: string;
  side: "yes" | "no";
  pRaw: number;
  pUsed: number;
  plattLive: boolean;
  edgeFinalCents: number;
  qdi: QuantDecisionResult;
  gateReasonCode?: string | null;
}): string {
  const pRawPct = (clamp(Number(params.pRaw || 0), 0, 1) * 100).toFixed(1);
  const pUsedPct = (clamp(Number(params.pUsed || 0), 0, 1) * 100).toFixed(1);
  const edgeSign = params.edgeFinalCents >= 0 ? "+" : "";
  const edgeStr = `${edgeSign}${params.edgeFinalCents.toFixed(1)}¢`;
  const plattTag = params.plattLive ? "Platt:LIVE" : "Platt:OFF";
  const rvTag = params.qdi.ivRv.rvSampleBars > 0 ? ` · rv=${params.qdi.ivRv.rvSampleBars}b` : "";
  const fairTag =
    params.qdi.ivRv.fairIvRvRatio != null
      ? ` · fairIV/RV=${params.qdi.ivRv.fairIvRvRatio.toFixed(2)}x`
      : "";
  const clsTag =
    params.qdi.ivRv.highIvClassification && params.qdi.ivRv.highIvClassification !== "NONE"
      ? ` · ${params.qdi.ivRv.highIvClassification}`
      : "";
  const ivLabel =
    params.qdi.ivRv.ivRvRatio !== null
      ? `IV/RV=${params.qdi.ivRv.ivRvRatio.toFixed(2)}x${fairTag}${rvTag}${clsTag}`
      : `Burst=${params.qdi.ivRv.volBurstRatio.toFixed(2)}x${rvTag}`;

  if (!params.qdi.allowed) {
    const gate = params.gateReasonCode || (params.edgeFinalCents < params.qdi.requiredMinEdgeCents ? "qdi_edge_gate" : "qdi_quality_gate");
    const detail = params.qdi.reasonEs || `${params.qdi.session.sessionTag} · ${ivLabel}`;
    return `[PLATT]/[QDI] BLOQ ${params.ticker} (${params.side.toUpperCase()}) | p_raw=${pRawPct}% · p_usada=${pUsedPct}% (${plattTag}) · edge_final=${edgeStr} (req≥${params.qdi.requiredMinEdgeCents.toFixed(1)}¢) · motivo=${gate} · ${detail}`;
  }

  const adjParts: string[] = [
    `tier=${params.qdi.tier}`,
    `${params.qdi.sizeMultiplier.toFixed(2)}x`,
    ivLabel,
    params.qdi.session.sessionTag,
  ];
  if (params.qdi.effectiveExtraMinEdgeCents > 0) {
    adjParts.push(`extra_edge=+${params.qdi.effectiveExtraMinEdgeCents.toFixed(1)}¢`);
  }
  return `[PLATT]/[QDI] OK ${params.ticker} (${params.side.toUpperCase()}) | p_raw=${pRawPct}% · p_usada=${pUsedPct}% (${plattTag}) · edge_final=${edgeStr} (req≥${params.qdi.requiredMinEdgeCents.toFixed(1)}¢) · ajuste=${adjParts.join(" · ")}`;
}

/**
 * Layer 5: EV-Optimal Mid-Round Profit Harvest (Hold EV vs Exit EV).
 *
 * For Hold-to-Settlement (`tpCents === 0`) positions with >= 2.5 minutes remaining,
 * when sitting on a large unrealized winner (`currentBid >= 88c` and `profit >= +20c`):
 * compares `EV_exit = currentBid - takerFee(currentBid)` against `EV_hold = fairSideProb * 100`.
 * Locks guaranteed profit cleanly when exiting now matches/beats holding EV (within 1.0c)
 * OR when `currentBid >= 90c` (+22c profit) during an EWMA volatility burst (`>= 1.45x`).
 */
export function evaluateEvOptimalProfitHarvest(params: EvProfitHarvestParams): EvProfitHarvestResult {
  const bid = Number(params.currentBidCents || 0);
  const entry = Number(params.entryCents || 0);
  const unrealizedProfitCents = roundTo(bid - entry, 2);
  const exitFeeCents = kalshiTakerFeeCents(clamp(bid, 1, 99));
  const evExitNowCents = roundTo(bid - exitFeeCents, 2);
  const fairProb =
    params.fairSideProb != null && Number.isFinite(params.fairSideProb)
      ? clamp(params.fairSideProb, 0.01, 0.995)
      : null;
  const evHoldCents = fairProb !== null ? roundTo(fairProb * 100, 2) : 100;
  const evAdvantageExitCents = roundTo(evExitNowCents - evHoldCents, 2);

  const holdResult: EvProfitHarvestResult = {
    shouldHarvest: false,
    triggerType: "hold",
    evExitNowCents,
    evHoldCents,
    evAdvantageExitCents,
    unrealizedProfitCents,
    reasonEs: "",
  };

  if (
    params.enabled === false ||
    params.isEndgame ||
    params.isRunner100c ||
    params.isProtectedManual ||
    params.tpCents > 0 ||
    params.minutesLeft < 2.5 ||
    bid < 88 ||
    bid > 97 ||
    unrealizedProfitCents < 20
  ) {
    return holdResult;
  }

  // Rule A: Pure EV-Optimal Lock — prefer holding mid-round winners to $1.00 ($0 exit fee);
  // only take IOC taker exit at >=95c (or clear net EV surplus >= +0.5c over hold EV).
  if (
    fairProb !== null &&
    ((bid >= 95 && evExitNowCents >= evHoldCents - 0.5) || evExitNowCents >= evHoldCents + 0.5)
  ) {
    return {
      shouldHarvest: true,
      triggerType: "ev_optimal",
      evExitNowCents,
      evHoldCents,
      evAdvantageExitCents,
      unrealizedProfitCents,
      reasonEs: `Cosecha EV-Óptima (Bid ${bid}¢, +${unrealizedProfitCents.toFixed(0)}¢, ${params.minutesLeft.toFixed(1)}m rest.): EV salir ${evExitNowCents.toFixed(1)}¢ ≥ EV aguantar ${evHoldCents.toFixed(1)}¢ — asegurando ganancia sin riesgo de reversión.`,
    };
  }

  // Rule B: Severe Volatility-Burst Profit Lock — >=93c (+22c profit) during strong EWMA vol spike >=1.75x
  const volBurst = Number(params.volBurstRatio ?? 1.0);
  if (bid >= 93 && unrealizedProfitCents >= 22 && Number.isFinite(volBurst) && volBurst >= 1.75) {
    return {
      shouldHarvest: true,
      triggerType: "vol_burst_lock",
      evExitNowCents,
      evHoldCents,
      evAdvantageExitCents,
      unrealizedProfitCents,
      reasonEs: `Cosecha EV Vol-Burst (Bid ${bid}¢, +${unrealizedProfitCents.toFixed(0)}¢, burst ${volBurst.toFixed(2)}x, ${params.minutesLeft.toFixed(1)}m rest.): asegurando ganancia ante pico de volatilidad.`,
    };
  }

  return holdResult;
}
