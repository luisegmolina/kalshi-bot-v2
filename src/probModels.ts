export type ProbModelKey =
  | "ensemble"
  | "parkinson_drift"
  | "student_t_jumps"
  | "mean_reversion_ou"
  | "gbm_classic";

export const VALID_PROB_MODELS = new Set<ProbModelKey>([
  "ensemble",
  "parkinson_drift",
  "student_t_jumps",
  "mean_reversion_ou",
  "gbm_classic",
]);

export interface ProbCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ProbModelInputs {
  price: number;
  targetPrice: number | null;
  candles: ProbCandle[];
  minutesLeft: number;
  yesIsAbove: boolean;
  ema5: number;
  ema15: number;
  vwap: number;
  rsi: number;
  atrPct: number;
  bbPos: number;
  chg3mPct: number;
  chg15mPct: number;
  yesAsk?: number | null;
  yesBid?: number | null;
  noAsk?: number | null;
  noBid?: number | null;
  activeModel?: string;
  /** True when spot comes from front-month futures / proxy feed (e.g. Yahoo GC=F, NG=F, SI=F, NQ=F) that carries contango/backwardation basis vs Kalshi spot strike */
  basisProneFeed?: boolean;
  /** Live L2 orderbook imbalance [-1, +1] (+1 = strong YES bid pressure, -1 = strong NO bid pressure) */
  obiImbalance?: number;
}

export interface ProbModelResult {
  active_model: ProbModelKey;
  fair_prob_yes: number;
  gbm_classic: number;
  parkinson_drift: number;
  student_t_jumps: number;
  mean_reversion_ou: number;
  ensemble: number;
  sigma_1m_close: number;
  sigma_1m_parkinson: number;
  implied_mid_yes: number | null;
  model_confidence: number;
  regime_hint: string;
  ml_local?: number | null;
  ml_blend_active?: boolean;
  ml_blend_weight?: number;
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(0.01, Math.min(0.99, p));
}

function round4(v: number): number {
  return Number(clampProb(v).toFixed(4));
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(x: number): number {
  if (Number.isNaN(x)) return 0.5;
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

/**
 * Lanczos log-gamma for exact Student-t PDF integration.
 */
function logGamma(z: number): number {
  const p = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < p.length; i++) {
    x += p[i] / (zm + i + 1);
  }
  const t = zm + p.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/**
 * Student-t CDF evaluated via Simpson numerical quadrature from 0 to |t|
 * for smooth, accurate fat-tail quantiles across small degrees of freedom.
 */
export function studentTCdf(tVal: number, df = 4.5): number {
  if (Number.isNaN(tVal)) return 0.5;
  if (!Number.isFinite(tVal)) return tVal > 0 ? 1 : 0;
  if (!Number.isFinite(df)) return 0.5;
  if (tVal === 0) return 0.5;
  const nu = Math.max(2.2, df);
  const absT = Math.min(35, Math.abs(tVal));
  const logCoeff = logGamma((nu + 1) / 2) - logGamma(nu / 2) - 0.5 * Math.log(nu * Math.PI);
  const coeff = Math.exp(logCoeff);
  const pdf = (u: number) => coeff * Math.pow(1 + (u * u) / nu, -(nu + 1) / 2);

  const steps = 64;
  const h = absT / steps;
  let sum = pdf(0) + pdf(absT);
  for (let i = 1; i < steps; i++) {
    sum += (i % 2 === 0 ? 2 : 4) * pdf(i * h);
  }
  const halfIntegral = (h / 3) * sum;
  const cdf = tVal > 0 ? 0.5 + halfIntegral : 0.5 - halfIntegral;
  return Math.max(0.0001, Math.min(0.9999, cdf));
}

function winsorizePositive(vals: number[], mult = 3.5, minFloor = 1e-9): number[] {
  if (vals.length < 6) return vals;
  const sorted = [...vals].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] || 0;
  const cap = Math.max(med * mult, minFloor);
  return vals.map((v) => Math.min(v, cap));
}

export function closeToCloseSigma1m(closes: number[], lookback = 20): number {
  const recent = closes.length >= lookback + 1 ? closes.slice(-(lookback + 1)) : closes;
  const rets: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    if (recent[i - 1] > 0 && recent[i] > 0) {
      const r = Math.log(recent[i] / recent[i - 1]);
      if (Number.isFinite(r)) rets.push(r);
    }
  }
  if (rets.length < 5) return 0.0008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const absDev = winsorizePositive(rets.map((r) => Math.abs(r - mean)), 3.5, 0.0005);
  const variance = absDev.reduce((a, d) => a + d * d, 0) / Math.max(absDev.length - 1, 1);
  return Math.max(Math.sqrt(variance), 0.00025);
}

/**
 * Parkinson + Garman-Klass blended intra-bar volatility estimator per 1m bar.
 * Captures high/low excursion faster than close-to-close alone, with Winsorized outlier cap.
 */
export function parkinsonSigma1m(candles: ProbCandle[], lookback = 18): number {
  const recent = candles.length >= lookback ? candles.slice(-lookback) : candles;
  if (recent.length < 3) return 0.0008;

  const ln2x4 = 4 * Math.LN2;
  const gkConst = 2 * Math.LN2 - 1;
  const validBars: Array<{ w: number; parkVar: number; gkVar: number }> = [];

  for (let i = 0; i < recent.length; i++) {
    const c = recent[i];
    if (c.high > 0 && c.low > 0 && c.high >= c.low && c.open > 0 && c.close > 0) {
      const w = 0.65 + 0.7 * (i / Math.max(1, recent.length - 1));
      const hl = Math.log(c.high / c.low);
      const co = Math.log(c.close / c.open);
      const parkVar = (hl * hl) / ln2x4;
      const gkVar = Math.max(0, 0.5 * hl * hl - gkConst * co * co);
      if (Number.isFinite(parkVar) && Number.isFinite(gkVar)) {
        validBars.push({ w, parkVar, gkVar });
      }
    }
  }
  if (!validBars.length) return 0.0008;

  const winsPark = winsorizePositive(validBars.map((b) => b.parkVar), 6.0, 1e-8);
  const winsGk = winsorizePositive(validBars.map((b) => b.gkVar), 6.0, 1e-8);
  let parkSum = 0;
  let gkSum = 0;
  let weightSum = 0;
  for (let i = 0; i < validBars.length; i++) {
    const w = validBars[i].w;
    parkSum += w * winsPark[i];
    gkSum += w * winsGk[i];
    weightSum += w;
  }
  if (weightSum <= 0) return 0.0008;
  const varBlend = 0.55 * (parkSum / weightSum) + 0.45 * (gkSum / weightSum);
  return Math.max(Math.sqrt(Math.max(varBlend, 0)), 0.00025);
}

/**
 * Model 1: Classic zero-drift Log-Normal binary fair value.
 */
export function calcProbGbmClassic(
  price: number,
  targetPrice: number | null,
  closes: number[],
  minutesLeft: number,
  yesIsAbove = true
): number {
  if (!targetPrice || targetPrice <= 0 || price <= 0) return 0.5;
  const sigma1m = closeToCloseSigma1m(closes, 20);
  const tMin = Math.max(minutesLeft, 0.15);
  const sigmaT = sigma1m * Math.sqrt(tMin);
  if (sigmaT <= 0) return (yesIsAbove ? price >= targetPrice : price < targetPrice) ? 0.99 : 0.01;
  const z = Math.log(price / targetPrice) / sigmaT;
  const probAbove = normalCdf(z);
  return clampProb(yesIsAbove ? probAbove : 1 - probAbove);
}

/**
 * Model 2: Drift-Adjusted Log-Normal + Parkinson Range Volatility.
 * Uses fast high-low volatility plus momentum-decay drift capped by volatility.
 */
export function calcProbParkinsonDrift(inputs: ProbModelInputs): number {
  const { price, targetPrice, candles, minutesLeft, yesIsAbove, ema5, ema15, chg3mPct, chg15mPct } = inputs;
  if (!targetPrice || targetPrice <= 0 || price <= 0) return 0.5;

  const closes = candles.map((c) => c.close);
  const sigClose = closeToCloseSigma1m(closes, 20);
  const sigPark = parkinsonSigma1m(candles, 18);
  const sigma1mRaw = 0.55 * sigPark + 0.45 * sigClose;

  const tMin = Math.max(minutesLeft, 0.15);
  // Modest vol-of-vol cushion outside the final 2m prevents sharp 1m runs from saturating CDF tails
  const sigma1m = tMin > 2.0 ? sigma1mRaw * 1.08 : sigma1mRaw;
  const sigmaT = sigma1m * Math.sqrt(tMin);

  // Short-horizon momentum drift per minute (empirically 15m crypto exhibits positive 1m-5m autocorrelation)
  const emaSlope = ema15 > 0 ? Math.log(ema5 / ema15) / 10 : 0;
  const mom3m = Math.log(1 + Math.max(-0.08, Math.min(0.08, (chg3mPct || 0) / 100))) / 3;
  const mom15m = Math.log(1 + Math.max(-0.15, Math.min(0.15, (chg15mPct || 0) / 100))) / 15;
  const rawDriftPerMin = 0.35 * emaSlope + 0.42 * mom3m + 0.23 * mom15m;
  const maxDriftPerMin = 0.26 * sigma1m;
  const boundedDrift = Math.max(-maxDriftPerMin, Math.min(maxDriftPerMin, rawDriftPerMin));

  // Attenuate drift over time using half-life ~ 4.0 minutes
  const effectiveTimeDrift = boundedDrift * (4.0 * (1 - Math.exp(-tMin / 4.0)));
  const expectedLogRatio = Math.log(price / targetPrice) + effectiveTimeDrift - 0.5 * sigma1m * sigma1m * tMin;
  const z = expectedLogRatio / Math.max(sigmaT, 1e-6);
  const probAbove = normalCdf(z);
  return clampProb(yesIsAbove ? probAbove : 1 - probAbove);
}

/**
 * Model 3: Fat-Tailed Student-t Jump-Diffusion Mixture.
 * Models sudden crypto wicks/micro-jumps so near-expiry extremes remain well calibrated.
 */
export function calcProbStudentTJumps(inputs: ProbModelInputs): number {
  const { price, targetPrice, candles, minutesLeft, yesIsAbove, atrPct, bbPos } = inputs;
  if (!targetPrice || targetPrice <= 0 || price <= 0) return 0.5;

  const closes = candles.map((c) => c.close);
  const sigClose = closeToCloseSigma1m(closes, 24);
  const sigPark = parkinsonSigma1m(candles, 18);
  const atrEst1m = Math.max(0.0002, ((atrPct || 0) / 100) * 0.68);
  const sigmaBase = 0.45 * sigPark + 0.35 * sigClose + 0.2 * atrEst1m;

  const tMin = Math.max(minutesLeft, 0.15);
  const sigmaT = sigmaBase * Math.sqrt(tMin);

  // Degrees of freedom drop when market is stressed (wide BB or elevated ATR) -> heavier tails
  const stress = Math.min(1, Math.max(0, (Math.abs((bbPos ?? 50) - 50) / 50) * 0.5 + (atrPct > 0.18 ? 0.5 : 0)));
  const df = 5.5 - 1.5 * stress; // 4.0 to 5.5
  const scaleFactor = Math.sqrt((df - 2) / df);

  const logDist = Math.log(price / targetPrice);
  const tCore = (logDist / Math.max(sigmaT, 1e-6)) / scaleFactor;
  const pCoreAbove = studentTCdf(tCore, df);

  // Jump regime (9% jump intensity scaled up to 16% on high ATR, 2.2x jump std dev)
  const jumpWeight = 0.08 + 0.08 * stress;
  const tJump = logDist / Math.max(sigmaT * 2.2, 1e-6);
  const pJumpAbove = normalCdf(tJump);

  const probAbove = (1 - jumpWeight) * pCoreAbove + jumpWeight * pJumpAbove;
  return clampProb(yesIsAbove ? probAbove : 1 - probAbove);
}

/**
 * Model 4: Ornstein-Uhlenbeck Mean-Reversion around Equilibrium Anchor (VWAP/EMA15).
 * Best for sideways chop and overextended RSI / Bollinger extremes inside 15m blocks.
 */
export function calcProbOrnsteinUhlenbeck(inputs: ProbModelInputs): number {
  const { price, targetPrice, candles, minutesLeft, yesIsAbove, ema5, ema15, vwap, rsi, bbPos } = inputs;
  if (!targetPrice || targetPrice <= 0 || price <= 0) return 0.5;

  const closes = candles.map((c) => c.close);
  const sigma1m = 0.5 * closeToCloseSigma1m(closes, 20) + 0.5 * parkinsonSigma1m(candles, 15);
  const tMin = Math.max(minutesLeft, 0.15);

  const anchor = vwap > 0 && ema15 > 0 ? 0.55 * vwap + 0.45 * ema15 : vwap > 0 ? vwap : ema15 > 0 ? ema15 : price;
  const trendRatio = ema15 > 0 ? Math.abs(ema5 - ema15) / ema15 : 0;
  const isOverextended = rsi >= 68 || rsi <= 32 || bbPos >= 82 || bbPos <= 18;

  // Mean reversion speed kappa (1/min): stronger in chop/overextension, weaker during clean breakouts
  let kappa = trendRatio >= 0.0012 ? 0.04 : 0.14;
  if (isOverextended) kappa += 0.06;

  const expFactor = Math.exp(-kappa * tMin);
  const logAnchor = Math.log(anchor);
  const logPrice = Math.log(price);
  const expectedLogSpot = logAnchor + (logPrice - logAnchor) * expFactor;

  // Conditional OU variance over remaining horizon tMin
  const ouVar = ((sigma1m * sigma1m) / (2 * kappa)) * (1 - Math.exp(-2 * kappa * tMin));
  const ouStd = Math.max(Math.sqrt(Math.max(ouVar, 0)), sigma1m * Math.sqrt(tMin) * 0.55);

  const z = (expectedLogSpot - Math.log(targetPrice)) / Math.max(ouStd, 1e-6);
  const probAbove = normalCdf(z);
  return clampProb(yesIsAbove ? probAbove : 1 - probAbove);
}

/**
 * Computes all 5 15-minute probability models + Adaptive Regime Ensemble + model agreement confidence.
 */
export function computeAllProbModels(inputs: ProbModelInputs): ProbModelResult {
  const closes = inputs.candles.map((c) => c.close);
  const sigClose = closeToCloseSigma1m(closes, 20);
  const sigPark = parkinsonSigma1m(inputs.candles, 18);
  const hasValidInputs = [
    inputs.price,
    inputs.targetPrice,
    inputs.minutesLeft,
    inputs.ema5,
    inputs.ema15,
    inputs.vwap,
    inputs.rsi,
    inputs.atrPct,
    inputs.bbPos,
    inputs.chg3mPct,
    inputs.chg15mPct,
  ].every(Number.isFinite);

  const validSpread =
    inputs.yesAsk != null &&
    inputs.yesBid != null &&
    inputs.yesAsk >= inputs.yesBid &&
    inputs.yesAsk - inputs.yesBid <= 12;
  const impliedMidYes =
    validSpread && inputs.yesAsk != null && inputs.yesBid != null
      ? clampProb(((inputs.yesAsk + inputs.yesBid) / 2) / 100)
      : inputs.yesAsk != null && inputs.noAsk != null && inputs.yesAsk > 0 && inputs.noAsk > 0
        ? clampProb(inputs.yesAsk / (inputs.yesAsk + inputs.noAsk))
        : null;

  const requested = String(inputs.activeModel || "ensemble").toLowerCase() as ProbModelKey;
  const activeModel: ProbModelKey = VALID_PROB_MODELS.has(requested) ? requested : "ensemble";

  if (
    !hasValidInputs ||
    !inputs.targetPrice ||
    inputs.targetPrice <= 0 ||
    inputs.price <= 0 ||
    inputs.yesIsAbove == null
  ) {
    return {
      active_model: activeModel,
      fair_prob_yes: 0.5,
      gbm_classic: 0.5,
      parkinson_drift: 0.5,
      student_t_jumps: 0.5,
      mean_reversion_ou: 0.5,
      ensemble: 0.5,
      sigma_1m_close: Number(sigClose.toFixed(6)),
      sigma_1m_parkinson: Number(sigPark.toFixed(6)),
      implied_mid_yes: impliedMidYes !== null ? round4(impliedMidYes) : null,
      model_confidence: 0,
      regime_hint: !inputs.targetPrice || inputs.targetPrice <= 0 ? "NO_TARGET" : "INVALID_INPUT",
    };
  }

  const gbm = calcProbGbmClassic(inputs.price, inputs.targetPrice, closes, inputs.minutesLeft, inputs.yesIsAbove);
  const parkDrift = calcProbParkinsonDrift(inputs);
  const stuT = calcProbStudentTJumps(inputs);
  const ouRev = calcProbOrnsteinUhlenbeck(inputs);

  // Regime-adaptive weighting for the 15-minute Ensemble (Quant Pro v3):
  // Empirically, 15m crypto exhibits positive short-horizon momentum persistence; heavy OU mean-reversion (50%)
  // systematically underprices breakouts and suppresses profitable edge. Student-t + Parkinson-Drift now lead,
  // while OU acts as a light 10%–18% stabilizer.
  const emaGapPct = inputs.ema15 > 0 ? Math.abs((inputs.ema5 - inputs.ema15) / inputs.ema15) * 100 : 0;
  const isTrend =
    emaGapPct >= 0.06 || Math.abs(inputs.chg15mPct || 0) >= 0.28 || Math.abs(inputs.chg3mPct || 0) >= 0.14;
  const isEndgame = inputs.minutesLeft <= 2.5;

  let wGbm = 0.16;
  let wPark = 0.24;
  let wStu = 0.42;
  let wOu = 0.18;
  let regimeHint = "BALANCED_CHOP";

  if (isEndgame) {
    // Late block: fat tails & range volatility dominate, with minimal OU drag
    wGbm = 0.16;
    wPark = 0.20;
    wStu = 0.54;
    wOu = 0.10;
    regimeHint = "ENDGAME_TAIL";
  } else if (isTrend) {
    wGbm = 0.14;
    wPark = 0.30;
    wStu = 0.44;
    wOu = 0.12;
    regimeHint = "TREND_MOMENTUM";
  } else {
    wGbm = 0.16;
    wPark = 0.24;
    wStu = 0.42;
    wOu = 0.18;
    regimeHint = "BALANCED_CHOP";
  }

  let ensembleRaw = wGbm * gbm + wPark * parkDrift + wStu * stuT + wOu * ouRev;

  // Bounded L2 Order Book Imbalance (OBI) micro-drift boost (max ±2.5% prob shift when |OBI| >= 0.18)
  if (
    !inputs.basisProneFeed &&
    inputs.minutesLeft > 1.5 &&
    typeof inputs.obiImbalance === "number" &&
    Number.isFinite(inputs.obiImbalance) &&
    Math.abs(inputs.obiImbalance) >= 0.18
  ) {
    const obiTilt = Math.max(-0.025, Math.min(0.025, inputs.obiImbalance * 0.035));
    ensembleRaw = clampProb(ensembleRaw + obiTilt);
  }

  const shrinkTowardBook = (rawProb: number, baseWeight: number, linearSpace = false): number => {
    const pClamped = clampProb(rawProb);
    if (linearSpace) {
      return clampProb((1 - baseWeight) * pClamped + baseWeight * impliedMidYes!);
    }
    const logitModel = Math.log(pClamped / (1 - pClamped));
    const logitBook = Math.log(impliedMidYes! / (1 - impliedMidYes!));
    const postLogit = (1 - baseWeight) * logitModel + baseWeight * logitBook;
    return clampProb(1 / (1 + Math.exp(-postLogit)));
  };

  let gbmAdj = gbm;
  let parkAdj = parkDrift;
  let stuAdj = stuT;
  let ouAdj = ouRev;

  // Bayesian / linear shrinkage toward Kalshi liquid orderbook mid:
  // 1) Standard crypto feeds: light linear anchor (15% on <=2c spreads) preserves real +5c..+10c edges
  //    while ramping up smoothly if raw CDF divergence exceeds 20c against a tight book.
  // 2) Basis-prone feeds (Commodities GC=F/NG=F/SI=F/HG=F/CL=F, Indices, Rates): front-month futures carry a persistent
  //    contango/backwardation gap vs Kalshi's spot settlement index (+0.3%..+1.5%) that saturates raw CDFs at 0.99 (logit +4.6).
  //    Anchor ALL 5 models in linear probability space to Kalshi's live book mid so static contango never fabricates +15c edge.
  if (
    impliedMidYes !== null &&
    inputs.yesAsk != null &&
    inputs.yesBid != null &&
    inputs.yesBid >= 2 &&
    inputs.yesAsk <= 98
  ) {
    const spread = Math.max(0, inputs.yesAsk - inputs.yesBid);
    if (inputs.basisProneFeed && spread <= 10) {
      const rawGap = Math.abs(ensembleRaw - impliedMidYes);
      let basisBookWeight = spread <= 3 ? 0.56 : spread <= 6 ? 0.48 : 0.40;
      if (rawGap > 0.16) {
        basisBookWeight = Math.min(0.78, basisBookWeight + (rawGap - 0.16) * 0.85);
      }
      ensembleRaw = shrinkTowardBook(ensembleRaw, basisBookWeight, true);
      gbmAdj = shrinkTowardBook(gbm, basisBookWeight, true);
      parkAdj = shrinkTowardBook(parkDrift, Math.max(0.42, basisBookWeight - 0.06), true);
      stuAdj = shrinkTowardBook(stuT, basisBookWeight, true);
      ouAdj = shrinkTowardBook(ouRev, basisBookWeight, true);
    } else if (spread <= 8) {
      const rawGap = Math.abs(ensembleRaw - impliedMidYes);
      let bookWeight =
        spread <= 1 && inputs.minutesLeft > 3.0 ? 0.11 : spread <= 2 ? 0.09 : spread <= 4 ? 0.07 : 0.05;
      if (rawGap > 0.20 && spread <= 5) {
        bookWeight = Math.min(0.55, bookWeight + (rawGap - 0.20) * 2.1);
      }
      ensembleRaw = shrinkTowardBook(ensembleRaw, bookWeight, true);
      if (rawGap > 0.26 && spread <= 5) {
        stuAdj = shrinkTowardBook(stuT, bookWeight * 0.55);
        parkAdj = shrinkTowardBook(parkDrift, bookWeight * 0.55);
      }
    }
  }

  // Outside the final 2.0 minutes, gently temper extreme unconfirmed Ensemble tail saturation (>86% / <14%)
  // without crushing genuine 78%–86% directional breakouts into artificial negative edge.
  if (inputs.minutesLeft > 2.0) {
    if (ensembleRaw > 0.86 && (impliedMidYes === null || impliedMidYes < 0.80)) {
      ensembleRaw = 0.86 + (ensembleRaw - 0.86) * 0.65;
    } else if (ensembleRaw < 0.14 && (impliedMidYes === null || impliedMidYes > 0.20)) {
      ensembleRaw = 0.14 - (0.14 - ensembleRaw) * 0.65;
    }
  }
  const ensemble = clampProb(ensembleRaw);

  const modelsMap: Record<ProbModelKey, number> = {
    gbm_classic: gbmAdj,
    parkinson_drift: parkAdj,
    student_t_jumps: stuAdj,
    mean_reversion_ou: ouAdj,
    ensemble,
  };

  // Agreement / separation confidence score (0 - 100)
  const vals = [gbmAdj, parkAdj, stuAdj, ouAdj];
  const meanP = vals.reduce((a, b) => a + b, 0) / vals.length;
  const stdP = Math.sqrt(vals.reduce((a, v) => a + (v - meanP) ** 2, 0) / vals.length);
  const edgeConviction = Math.abs(ensemble - 0.5) * 2; // 0..1
  const agreementScore = Math.max(0, 1 - stdP * 6); // 0..1
  const modelConfidence = Math.round(Math.max(10, Math.min(99, (0.55 * agreementScore + 0.45 * edgeConviction) * 100)));

  return {
    active_model: activeModel,
    fair_prob_yes: round4(modelsMap[activeModel]),
    gbm_classic: round4(gbmAdj),
    parkinson_drift: round4(parkAdj),
    student_t_jumps: round4(stuAdj),
    mean_reversion_ou: round4(ouAdj),
    ensemble: round4(ensemble),
    sigma_1m_close: Number(sigClose.toFixed(6)),
    sigma_1m_parkinson: Number(sigPark.toFixed(6)),
    implied_mid_yes: impliedMidYes !== null ? round4(impliedMidYes) : null,
    model_confidence: modelConfidence,
    regime_hint: regimeHint,
  };
}
