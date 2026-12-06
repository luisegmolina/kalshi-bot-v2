import {
  computeBollingerBandsSeries,
  computeEmaSeries,
  computeUtcSessionVwapSeries,
  computeWilderAtrSeries,
  computeWilderRsiSeries,
  type CryptoCandle,
} from "./cryptoIndicators.js";
import {
  evaluateCryptoLiquiditySession,
  type CryptoRegimeDecision,
  type CryptoSessionFilterConfig,
} from "./cryptoRegimeEngine.js";
import {
  computeCoinbaseOrderFeeUsd,
  computeEffectiveMarginRate,
  DEFAULT_COINBASE_FEE_MODEL,
  floorContractsToIncrement,
  roundContractsToIncrement,
  roundPriceDownToTick,
  roundPriceUpToTick,
  type CfmProductSpec,
  type CoinbaseFeeModel,
  type CryptoAssetSymbol,
  type PositionDirection,
} from "./coinbaseBreakoutStrategy.js";

// ============================================================================
// SYSTEM 2 (S2): CALM-RANGE MAKER MEAN-REVERSION (`post_only`)
// ============================================================================

export interface CoinbaseRangeMakerConfig {
  /** Bollinger period on 15m closes using population std (default: 20). */
  bbPeriod: number;
  /** Bollinger std multiplier for Layer 1 maker entry (default: 2.0). */
  layer1StdMult: number;
  /** Bollinger std multiplier for Layer 2 maker entry (default: 2.6). */
  layer2StdMult: number;
  /** Bollinger std multiplier candidate for Hard SL when `hardStopMode === "closer_of_sigma_atr"` (default: 3.2). */
  hardStopStdMult: number;
  /** Wilder ATR multiplier for Hard SL (default: 2.0 — widened to survive 15m post_only liquidity sweeps). */
  hardStopAtrMult: number;
  /** Hard SL distance mode: `"atr_primary"` (default, uses `hardStopAtrMult * ATR` floored by `minHardStopPct`) or `"closer_of_sigma_atr"`. */
  hardStopMode: "atr_primary" | "closer_of_sigma_atr";
  /** Minimum Hard SL distance as fraction of entry price — Hard SL is NEVER closer than this floor (default: 0.0055 = 0.55%). */
  minHardStopPct: number;
  /** Wilder RSI period on 15m closes (default: 14). */
  rsiPeriod: number;
  /** Wilder ATR period on 15m candles (default: 14). */
  atrPeriod: number;
  /** EMA period used alongside 00:00 UTC VWAP for mean-reversion TP target (default: 20). */
  emaPeriod: number;
  /** Maximum RSI(14) to arm LONG maker quotes at lower Bollinger bands (default: 33). */
  rsiLongTriggerMax: number;
  /** Minimum RSI(14) to arm SHORT maker quotes at upper Bollinger bands when `allowShort` is true (default: 67). */
  rsiShortTriggerMin: number;
  /** Maximum signal candle range in ATR multiples (`(high - low) / atr15m`) to avoid quoting into momentum crash candles (default: 2.2). */
  maxSignalBarAtrMult: number;
  /** Allow SHORT range entries (default: false — LONG-only by default unless enabled). */
  allowShort: boolean;
  /** Maximum number of staggered `post_only` entry layers (default: 2). */
  maxLayers: 1 | 2;
  /** Maximum combined risk across ALL S2 layers as fraction of S2 capital (default: 0.0055 = 0.55%, ~$11.55 on $2,100). */
  maxTotalRiskPct: number;
  /** Fraction of `maxTotalRiskPct` budgeted to Layer 1 when 2 layers are armed (default: 0.50). */
  layer1RiskShare: number;
  /** Maximum effective leverage across all S2 layers on S2 capital (default: 1.5). */
  maxEffectiveLeverage: number;
  /** Respect CFM overnight margin requirement in layer sizing (default: true). */
  respectOvernightMargin: boolean;
  /** Maximum `1-tick` repricing attempts when a `post_only` limit order would cross the book (default: 3). */
  maxPostOnlyRetries: number;
  /** Maximum live orderbook spread in bps to quote in range (default: 10.0). */
  maxSpreadBps: number;
  /** Minimum net effective Reward:Risk ratio required per layer after maker/taker fees (default: 0.45). */
  minEffectiveRr: number;
  /** Assumed taker stop slippage in bps (default: 3.0). */
  assumedStopSlippageBps: number;
  /** Time-Stop in `15m` bars (`default: 16` bars = `4 hours`). */
  timeStopBars15m: number;
  /** Operational liquidity session filter configuration (blocks weekends & dead Asian hours). */
  sessionFilter?: Partial<CryptoSessionFilterConfig>;
  /**
   * Policy when an open S2 position experiences a transition out of `RANGE_CALM` into `VOL_SHOCK` or an opposing trend:
   * - `"flatten_or_be"` (default): immediately exits at market if below net Break-Even or in `VOL_SHOCK`; otherwise locks Hard SL at net Break-Even.
   * - `"flatten_all"`: immediately exits at market on any adverse regime or `VOL_SHOCK`.
   */
  adverseRegimePolicy: "flatten_or_be" | "flatten_all";
}

export const DEFAULT_COINBASE_RANGE_MAKER_CONFIG: Readonly<CoinbaseRangeMakerConfig> = {
  bbPeriod: 20,
  layer1StdMult: 2.0,
  layer2StdMult: 2.6,
  hardStopStdMult: 3.2,
  hardStopAtrMult: 2.0,
  hardStopMode: "atr_primary",
  minHardStopPct: 0.0055,
  rsiPeriod: 14,
  atrPeriod: 14,
  emaPeriod: 20,
  rsiLongTriggerMax: 42,
  rsiShortTriggerMin: 58,
  maxSignalBarAtrMult: 2.2,
  allowShort: false,
  maxLayers: 1,
  maxTotalRiskPct: 0.005,
  layer1RiskShare: 0.5,
  maxEffectiveLeverage: 1.5,
  respectOvernightMargin: true,
  maxPostOnlyRetries: 3,
  maxSpreadBps: 10.0,
  minEffectiveRr: 0.45,
  assumedStopSlippageBps: 3.0,
  timeStopBars15m: 16,
  adverseRegimePolicy: "flatten_or_be",
};

export interface PostOnlyRepriceResult {
  accepted: boolean;
  limitPrice: number;
  retriesUsed: number;
  reason: string;
}

/**
 * Ensures a `post_only` limit price does NOT cross the opposite side of the book (`BUY < bestAsk`, `SELL > bestBid`).
 * If the initial rounded price crosses, steps `1 * priceIncrement` passively up to `maxRetries` times; if it still crosses, rejects (`accepted: false`).
 */
export function resolvePostOnlyLimitPrice(params: {
  desiredPrice: number;
  orderSide: "BUY" | "SELL";
  bestBid: number;
  bestAsk: number;
  priceIncrement: number;
  maxRetries?: number;
}): PostOnlyRepriceResult {
  const { desiredPrice, orderSide, bestBid, bestAsk, priceIncrement } = params;
  const maxRetries = Math.max(0, Math.trunc(params.maxRetries ?? 3));
  const tick = priceIncrement > 0 ? priceIncrement : 0.01;

  if (
    !Number.isFinite(desiredPrice) ||
    desiredPrice <= 0 ||
    !Number.isFinite(bestBid) ||
    !Number.isFinite(bestAsk) ||
    bestBid <= 0 ||
    bestAsk <= 0 ||
    bestBid >= bestAsk
  ) {
    return { accepted: false, limitPrice: 0, retriesUsed: 0, reason: "invalid_or_crossed_book" };
  }

  let candidate =
    orderSide === "BUY"
      ? roundPriceDownToTick(desiredPrice, tick)
      : roundPriceUpToTick(desiredPrice, tick);

  let retries = 0;
  while (retries <= maxRetries) {
    const crosses = orderSide === "BUY" ? candidate >= bestAsk : candidate <= bestBid;
    if (!crosses && candidate > 0) {
      return {
        accepted: true,
        limitPrice: candidate,
        retriesUsed: retries,
        reason: retries === 0 ? "passive_ok" : `repriced_${retries}_ticks`,
      };
    }
    if (retries === maxRetries) break;
    candidate =
      orderSide === "BUY"
        ? roundPriceDownToTick(candidate - tick, tick)
        : roundPriceUpToTick(candidate + tick, tick);
    retries++;
  }

  return {
    accepted: false,
    limitPrice: 0,
    retriesUsed: retries,
    reason: "post_only_max_retries_exceeded",
  };
}

/**
 * Stateful repricer invoked when the exchange rejects a `post_only` submission for crossing the book.
 * Shifts `1` tick passively per rejection up to `maxRetries`, omitting once exhausted.
 */
export function repriceRejectedPostOnlyOrder(params: {
  rejectedPrice: number;
  orderSide: "BUY" | "SELL";
  bestBid: number;
  bestAsk: number;
  priceIncrement: number;
  priorRejectCount: number;
  maxRetries?: number;
}): PostOnlyRepriceResult {
  const maxRetries = Math.max(0, Math.trunc(params.maxRetries ?? 3));
  if (params.priorRejectCount >= maxRetries) {
    return {
      accepted: false,
      limitPrice: 0,
      retriesUsed: params.priorRejectCount,
      reason: "post_only_reject_limit_reached",
    };
  }

  const tick = params.priceIncrement > 0 ? params.priceIncrement : 0.01;
  const steppedOnce =
    params.orderSide === "BUY"
      ? roundPriceDownToTick(params.rejectedPrice - tick, tick)
      : roundPriceUpToTick(params.rejectedPrice + tick, tick);

  const remaining = maxRetries - params.priorRejectCount - 1;
  const res = resolvePostOnlyLimitPrice({
    desiredPrice: steppedOnce,
    orderSide: params.orderSide,
    bestBid: params.bestBid,
    bestAsk: params.bestAsk,
    priceIncrement: tick,
    maxRetries: remaining,
  });

  if (!res.accepted) {
    return {
      accepted: false,
      limitPrice: 0,
      retriesUsed: params.priorRejectCount + 1 + res.retriesUsed,
      reason: "post_only_reject_limit_reached",
    };
  }

  return {
    accepted: true,
    limitPrice: res.limitPrice,
    retriesUsed: params.priorRejectCount + 1 + res.retriesUsed,
    reason: `repriced_after_reject_${params.priorRejectCount + 1 + res.retriesUsed}`,
  };
}

/**
 * Computes S2 Hard SL:
 * - Default (`hardStopMode === "atr_primary"`): ATR-based stop (`hardStopAtrMult * ATR`, default `2.0x ATR`) floored by `minHardStopPct` to prevent same-bar 15m liquidity-sweep stop-outs on `post_only` fills.
 * - Optional (`hardStopMode === "closer_of_sigma_atr"`): closer of `hardStopStdMult` sigma vs `hardStopAtrMult * ATR`, floored by `minHardStopPct`.
 */
export function computeS2HardStopPrice(params: {
  entryPrice: number;
  side: PositionDirection;
  bbMiddle: number;
  bbStdPop: number;
  atr15m: number;
  product: CfmProductSpec;
  config?: Partial<CoinbaseRangeMakerConfig>;
}): { hardStopPrice: number; stopDistPrice: number; governingRule: "atr_stop" | "3.2_sigma" | "1.8_atr" | "min_floor" } {
  const cfg: CoinbaseRangeMakerConfig = { ...DEFAULT_COINBASE_RANGE_MAKER_CONFIG, ...(params.config || {}) };
  const { entryPrice, side, bbMiddle, bbStdPop, atr15m, product } = params;
  const tick = product.priceIncrement;

  const distAtr = cfg.hardStopAtrMult * atr15m;
  const minFloorDist = cfg.minHardStopPct * entryPrice;

  let chosenDist: number;
  let rule: "atr_stop" | "3.2_sigma" | "1.8_atr" | "min_floor";

  if (cfg.hardStopMode === "closer_of_sigma_atr") {
    const bandSigma =
      side === "LONG"
        ? bbMiddle - cfg.hardStopStdMult * bbStdPop
        : bbMiddle + cfg.hardStopStdMult * bbStdPop;
    const distSigma = side === "LONG" ? entryPrice - bandSigma : bandSigma - entryPrice;
    if (distSigma > 0 && distSigma <= distAtr) {
      chosenDist = distSigma;
      rule = "3.2_sigma";
    } else {
      chosenDist = distAtr;
      rule = "1.8_atr";
    }
  } else {
    chosenDist = distAtr;
    rule = "atr_stop";
  }

  if (chosenDist < minFloorDist) {
    chosenDist = minFloorDist;
    rule = "min_floor";
  }

  const hardStopPrice =
    side === "LONG"
      ? Math.min(roundPriceDownToTick(entryPrice - tick, tick), roundPriceDownToTick(entryPrice - chosenDist, tick))
      : Math.max(roundPriceUpToTick(entryPrice + tick, tick), roundPriceUpToTick(entryPrice + chosenDist, tick));

  return {
    hardStopPrice,
    stopDistPrice: Math.abs(entryPrice - hardStopPrice),
    governingRule: rule,
  };
}

export interface S2LayerOrderPlan {
  layerIndex: 1 | 2;
  side: PositionDirection;
  orderSide: "BUY" | "SELL";
  postOnly: true;
  limitPrice: number;
  repriceRetriesUsed: number;
  contracts: number;
  notionalUsd: number;
  tpLimitPrice: number;
  tpTargetSource: "VWAP" | "EMA20";
  hardStopPrice: number;
  hardStopRule: "atr_stop" | "3.2_sigma" | "1.8_atr" | "min_floor";
  timeStopBars15m: number;
  actualRiskUsd: number;
  netExpectedRewardUsd: number;
  /** Net reward-to-risk ratio for this layer (`netExpectedRewardUsd / actualRiskUsd`). */
  effectiveRr: number;
}

export interface RangeMakerQuoteDecision {
  armed: boolean;
  cancelPendingEntries: boolean;
  side: PositionDirection | null;
  reason: string;
  signalBarTs: number;
  totalPlannedRiskUsd: number;
  totalRiskBudgetUsd: number;
  layers: S2LayerOrderPlan[];
  diagnostics: {
    vwapUtc: number;
    ema20: number;
    bbMiddle: number;
    bbStdPop: number;
    bbLower2_0: number;
    bbLower2_6: number;
    bbUpper2_0: number;
    bbUpper2_6: number;
    rsi14: number;
    atr15m: number;
    spreadBps: number;
  } | null;
}

export interface S2PrecomputedSeries {
  vwapUtc: number[];
  ema20: number[];
  bbMiddle: number[];
  bbStdPop: number[];
  rsi14: number[];
  atr15m: number[];
}

export function buildS2PrecomputedSeries(
  candles15m: ReadonlyArray<CryptoCandle>,
  rawCfg?: Partial<CoinbaseRangeMakerConfig>
): S2PrecomputedSeries {
  const cfg: CoinbaseRangeMakerConfig = { ...DEFAULT_COINBASE_RANGE_MAKER_CONFIG, ...(rawCfg || {}) };
  const closes = candles15m.map((c) => c.close);
  const vwapUtc = computeUtcSessionVwapSeries(candles15m);
  const ema20 = computeEmaSeries(closes, cfg.emaPeriod);
  const bb = computeBollingerBandsSeries(closes, cfg.bbPeriod, cfg.layer1StdMult);
  const rsi14 = computeWilderRsiSeries(closes, cfg.rsiPeriod);
  const atrObj = computeWilderAtrSeries(candles15m, cfg.atrPeriod);
  return {
    vwapUtc,
    ema20,
    bbMiddle: bb.middle,
    bbStdPop: bb.stdPop,
    rsi14,
    atr15m: atrObj.atr,
  };
}

export interface EvaluateRangeMakerInput {
  candles15m: ReadonlyArray<CryptoCandle>;
  /** Index `i` of closed 15m bar (defaults to `candles15m.length - 1`). Strictly causal (`0..evalIndex`). */
  evalIndex?: number;
  regimeDecision: CryptoRegimeDecision;
  bestBid: number;
  bestAsk: number;
  s2CapitalUsd: number;
  /** Risk USD already committed in active S2 layer(s) on this symbol, if Layer 1 is already filled (default: 0). */
  existingOpenRiskUsd?: number;
  /** Notional USD already open in S2 on this symbol (default: 0). */
  existingOpenNotionalUsd?: number;
  /** Number of layers already filled on this symbol (`0`, `1`, or `2`). */
  alreadyFilledLayers?: number;
  product: CfmProductSpec;
  feeModel?: CoinbaseFeeModel;
  config?: Partial<CoinbaseRangeMakerConfig>;
  /** Optional O(N) causal indicator arrays precomputed over `candles15m` to avoid O(N^2) allocations in 180d backtests. */
  precomputed?: S2PrecomputedSeries;
}

export function evaluateRangeMakerQuotes(input: EvaluateRangeMakerInput): RangeMakerQuoteDecision {
  const cfg: CoinbaseRangeMakerConfig = { ...DEFAULT_COINBASE_RANGE_MAKER_CONFIG, ...(input.config || {}) };
  const feeModel = input.feeModel || DEFAULT_COINBASE_FEE_MODEL;
  const idx = input.evalIndex !== undefined ? input.evalIndex : input.candles15m.length - 1;
  const totalRiskBudgetUsd = Math.max(0, input.s2CapitalUsd * cfg.maxTotalRiskPct);

  const disarm = (
    reason: string,
    cancelPendingEntries: boolean,
    barTs = 0,
    diagnostics: RangeMakerQuoteDecision["diagnostics"] = null
  ): RangeMakerQuoteDecision => ({
    armed: false,
    cancelPendingEntries,
    side: null,
    reason,
    signalBarTs: barTs,
    totalPlannedRiskUsd: 0,
    totalRiskBudgetUsd,
    layers: [],
    diagnostics,
  });

  if (!input.candles15m || idx < 0 || idx >= input.candles15m.length) {
    return disarm("empty_candles", true);
  }

  const bar = input.candles15m[idx];
  const causalLen = idx + 1;

  // 1. Operational Liquidity Session Filter — cancels pending resting maker orders into weekends / Asian dead zone!
  const sessionDec = evaluateCryptoLiquiditySession(bar.ts + 900, cfg.sessionFilter);
  if (!sessionDec.allowed) {
    return disarm(`session_blocked:${sessionDec.reason}`, true, bar.ts);
  }

  // 2. Strict `RANGE_CALM` gate — immediately cancels pending maker orders when leaving `RANGE_CALM`!
  if (!input.regimeDecision.s2Allowed || input.regimeDecision.regime !== "RANGE_CALM") {
    return disarm(`regime_not_range_calm:${input.regimeDecision.regime}`, true, bar.ts);
  }

  const minBars = Math.max(cfg.bbPeriod + 2, cfg.rsiPeriod + 2, cfg.atrPeriod + 2, cfg.emaPeriod + 2);
  if (causalLen < minBars) {
    return disarm(`insufficient_warmup(${causalLen}/${minBars})`, false, bar.ts);
  }

  if (
    !Number.isFinite(input.bestBid) ||
    !Number.isFinite(input.bestAsk) ||
    input.bestBid <= 0 ||
    input.bestAsk <= input.bestBid
  ) {
    return disarm("invalid_orderbook", true, bar.ts);
  }

  const mid = (input.bestBid + input.bestAsk) / 2;
  const spreadBps = ((input.bestAsk - input.bestBid) / mid) * 10_000;
  if (spreadBps > cfg.maxSpreadBps) {
    return disarm(`spread_exceeded(${spreadBps.toFixed(1)}bps>${cfg.maxSpreadBps}bps)`, true, bar.ts);
  }

  const series = input.precomputed || buildS2PrecomputedSeries(input.candles15m.slice(0, idx + 1), cfg);
  const vwapUtc = series.vwapUtc[idx];
  const ema20 = series.ema20[idx];
  const bbMiddle = series.bbMiddle[idx];
  const bbStdPop = series.bbStdPop[idx];
  const rsi14 = series.rsi14[idx];
  const atr15m = series.atr15m[idx];

  if (
    !Number.isFinite(vwapUtc) ||
    !Number.isFinite(ema20) ||
    !Number.isFinite(bbMiddle) ||
    !Number.isFinite(bbStdPop) ||
    bbStdPop <= 0 ||
    !Number.isFinite(rsi14) ||
    !Number.isFinite(atr15m) ||
    atr15m <= 0
  ) {
    return disarm("indicator_nan", false, bar.ts);
  }

  const bbLower2_0 = bbMiddle - cfg.layer1StdMult * bbStdPop;
  const bbLower2_6 = bbMiddle - cfg.layer2StdMult * bbStdPop;
  const bbUpper2_0 = bbMiddle + cfg.layer1StdMult * bbStdPop;
  const bbUpper2_6 = bbMiddle + cfg.layer2StdMult * bbStdPop;

  const diagnostics: RangeMakerQuoteDecision["diagnostics"] = {
    vwapUtc,
    ema20,
    bbMiddle,
    bbStdPop,
    bbLower2_0,
    bbLower2_6,
    bbUpper2_0,
    bbUpper2_6,
    rsi14,
    atr15m,
    spreadBps,
  };

  // Determine active mean-reversion side: rest passive maker limit at 2.0σ BEFORE price closes outside the band!
  const lowerArmZone = bbMiddle - 0.5 * bbStdPop;
  const upperArmZone = bbMiddle + 0.5 * bbStdPop;
  let side: PositionDirection | null = null;
  if (bar.close <= lowerArmZone && rsi14 <= cfg.rsiLongTriggerMax) {
    side = "LONG";
  } else if (bar.close >= upperArmZone && rsi14 >= cfg.rsiShortTriggerMin) {
    if (!cfg.allowShort) {
      return disarm("short_disabled_in_s2", false, bar.ts, diagnostics);
    }
    side = "SHORT";
  }

  if (!side) {
    return disarm("no_band_rsi_extremity", false, bar.ts, diagnostics);
  }

  // Anti-falling-knife guard: block mean-reversion entries on expanding momentum crash candles or adverse HTF drift
  const barRange = bar.high - bar.low;
  if (barRange > cfg.maxSignalBarAtrMult * atr15m) {
    return disarm("impulse_crash_candle_knife_guard", true, bar.ts, diagnostics);
  }
  const m = input.regimeDecision.metrics;
  if (m) {
    if (
      side === "LONG" &&
      ((m.macroSlope1hPct !== undefined && Number.isFinite(m.macroSlope1hPct) && m.macroSlope1hPct < -0.08) ||
        m.slope4hPct < -0.12)
    ) {
      return disarm("macro_downtrend_knife_guard", true, bar.ts, diagnostics);
    }
    if (
      side === "SHORT" &&
      ((m.macroSlope1hPct !== undefined && Number.isFinite(m.macroSlope1hPct) && m.macroSlope1hPct > 0.08) ||
        m.slope4hPct > 0.12)
    ) {
      return disarm("macro_uptrend_knife_guard", true, bar.ts, diagnostics);
    }
  }

  const alreadyFilled = Math.max(0, Math.trunc(input.alreadyFilledLayers ?? 0));
  if (alreadyFilled >= cfg.maxLayers) {
    return disarm("max_layers_already_filled", false, bar.ts, diagnostics);
  }

  const existingRisk = Math.max(0, Number(input.existingOpenRiskUsd) || 0);
  let remainingRiskBudgetUsd = Math.max(0, totalRiskBudgetUsd - existingRisk);
  if (remainingRiskBudgetUsd <= 0) {
    return disarm("s2_risk_budget_exhausted", false, bar.ts, diagnostics);
  }

  const effectiveMarginRate = computeEffectiveMarginRate(
    side,
    input.product,
    cfg.maxEffectiveLeverage,
    cfg.respectOvernightMargin
  );
  const maxTotalNotional = Math.min(
    input.s2CapitalUsd * cfg.maxEffectiveLeverage,
    (input.s2CapitalUsd * 0.95) / effectiveMarginRate
  );
  let remainingNotionalCap = Math.max(0, maxTotalNotional - Math.max(0, Number(input.existingOpenNotionalUsd) || 0));

  const candidateLayers: Array<{ layerIndex: 1 | 2; rawTargetPrice: number; riskShare: number }> = [];
  const tick = input.product.priceIncrement;
  // Passive maker anchoring: if market already pushed past 2.0σ, join bestBid (LONG) / bestAsk (SHORT) for strictly better price!
  const passiveL1Raw =
    side === "LONG" ? Math.min(bbLower2_0, input.bestBid) : Math.max(bbUpper2_0, input.bestAsk);
  const passiveL2Raw =
    side === "LONG"
      ? Math.min(bbLower2_6, passiveL1Raw - 2 * tick)
      : Math.max(bbUpper2_6, passiveL1Raw + 2 * tick);

  if (alreadyFilled === 0) {
    candidateLayers.push({
      layerIndex: 1,
      rawTargetPrice: passiveL1Raw,
      riskShare: cfg.maxLayers === 2 ? cfg.layer1RiskShare : 1.0,
    });
    if (cfg.maxLayers === 2) {
      candidateLayers.push({
        layerIndex: 2,
        rawTargetPrice: passiveL2Raw,
        riskShare: 1.0, // Uses whatever remains of `remainingRiskBudgetUsd`
      });
    }
  } else if (alreadyFilled === 1 && cfg.maxLayers === 2) {
    candidateLayers.push({
      layerIndex: 2,
      rawTargetPrice: passiveL2Raw,
      riskShare: 1.0,
    });
  }

  const orderSide: "BUY" | "SELL" = side === "LONG" ? "BUY" : "SELL";
  const tpOrderSide: "BUY" | "SELL" = side === "LONG" ? "SELL" : "BUY";
  const plannedLayers: S2LayerOrderPlan[] = [];

  for (const spec of candidateLayers) {
    const layerBudgetUsd = remainingRiskBudgetUsd * Math.min(1, Math.max(0.1, spec.riskShare));
    if (layerBudgetUsd <= 0) continue;

    // 1. Reprice `post_only` entry so it never crosses bestAsk / bestBid
    const entryQuote = resolvePostOnlyLimitPrice({
      desiredPrice: spec.rawTargetPrice,
      orderSide,
      bestBid: input.bestBid,
      bestAsk: input.bestAsk,
      priceIncrement: tick,
      maxRetries: cfg.maxPostOnlyRetries,
    });
    if (!entryQuote.accepted) continue;

    const entryPrice = entryQuote.limitPrice;

    // 2. Choose `post_only` TP toward 00:00 UTC VWAP (falling back to EMA20 if VWAP just reset near entry)
    const vwapDist = side === "LONG" ? vwapUtc - entryPrice : entryPrice - vwapUtc;
    const emaDist = side === "LONG" ? ema20 - entryPrice : entryPrice - ema20;
    let rawTpPrice = vwapUtc;
    let tpSource: "VWAP" | "EMA20" = "VWAP";
    if (vwapDist < tick * 2 && emaDist > vwapDist) {
      rawTpPrice = ema20;
      tpSource = "EMA20";
    }

    const tpQuote = resolvePostOnlyLimitPrice({
      desiredPrice: rawTpPrice,
      orderSide: tpOrderSide,
      bestBid: input.bestBid,
      bestAsk: input.bestAsk,
      priceIncrement: tick,
      maxRetries: cfg.maxPostOnlyRetries,
    });
    const tpLimitPrice = tpQuote.accepted
      ? tpQuote.limitPrice
      : side === "LONG"
        ? roundPriceUpToTick(Math.max(input.bestAsk, rawTpPrice), tick)
        : roundPriceDownToTick(Math.min(input.bestBid, rawTpPrice), tick);

    const grossRewardPerUnit = side === "LONG" ? tpLimitPrice - entryPrice : entryPrice - tpLimitPrice;
    if (grossRewardPerUnit <= 0) continue;

    // 3. Hard SL (`min(dist(3.2σ), dist(1.8x ATR))`, floored by `minHardStopPct`)
    const stopSpec = computeS2HardStopPrice({
      entryPrice,
      side,
      bbMiddle,
      bbStdPop,
      atr15m,
      product: input.product,
      config: cfg,
    });

    const notional1 = entryPrice * input.product.contractSize;
    const stopNotional1 = stopSpec.hardStopPrice * input.product.contractSize;
    const tpNotional1 = tpLimitPrice * input.product.contractSize;

    const makerEntryFee1 = computeCoinbaseOrderFeeUsd(notional1, 1, "maker", feeModel);
    const makerTpFee1 = computeCoinbaseOrderFeeUsd(tpNotional1, 1, "maker", feeModel);
    const takerStopFee1 = computeCoinbaseOrderFeeUsd(stopNotional1, 1, "taker", feeModel);
    const stopSlippage1 = stopNotional1 * (Math.max(0, cfg.assumedStopSlippageBps) / 10_000);

    const unitRiskUsd =
      stopSpec.stopDistPrice * input.product.contractSize + makerEntryFee1 + takerStopFee1 + stopSlippage1;
    const unitRewardUsd =
      grossRewardPerUnit * input.product.contractSize - makerEntryFee1 - makerTpFee1;

    if (unitRiskUsd <= 0 || unitRewardUsd <= 0) continue;
    const effectiveRr = unitRewardUsd / unitRiskUsd;
    if (effectiveRr < cfg.minEffectiveRr) continue;

    // Size strictly using `floor` so combined S2 risk NEVER exceeds `1.0%` of S2 capital!
    const maxByRisk = floorContractsToIncrement(
      (layerBudgetUsd / unitRiskUsd) * input.product.baseIncrement,
      input.product.baseIncrement
    );
    const maxByNotional = floorContractsToIncrement(
      remainingNotionalCap / notional1,
      input.product.baseIncrement
    );
    const contracts = Math.min(maxByRisk, maxByNotional);
    if (contracts < input.product.baseMinSize) {
      // Allow 1 minimum contract ONLY if it still fits inside total `remainingRiskBudgetUsd` and `remainingNotionalCap`!
      const minRisk = unitRiskUsd * input.product.baseMinSize;
      const minNotional = notional1 * input.product.baseMinSize;
      if (minRisk <= remainingRiskBudgetUsd + 1e-9 && minNotional <= remainingNotionalCap + 1e-9) {
        const minContracts = input.product.baseMinSize;
        plannedLayers.push({
          layerIndex: spec.layerIndex,
          side,
          orderSide,
          postOnly: true,
          limitPrice: entryPrice,
          repriceRetriesUsed: entryQuote.retriesUsed,
          contracts: minContracts,
          notionalUsd: minNotional,
          tpLimitPrice,
          tpTargetSource: tpSource,
          hardStopPrice: stopSpec.hardStopPrice,
          hardStopRule: stopSpec.governingRule,
          timeStopBars15m: cfg.timeStopBars15m,
          actualRiskUsd: minRisk,
          netExpectedRewardUsd: unitRewardUsd * minContracts,
          effectiveRr,
        });
        remainingRiskBudgetUsd = Math.max(0, remainingRiskBudgetUsd - minRisk);
        remainingNotionalCap = Math.max(0, remainingNotionalCap - minNotional);
      }
      continue;
    }

    const layerRiskUsd = contracts * unitRiskUsd;
    const layerNotionalUsd = contracts * notional1;
    plannedLayers.push({
      layerIndex: spec.layerIndex,
      side,
      orderSide,
      postOnly: true,
      limitPrice: entryPrice,
      repriceRetriesUsed: entryQuote.retriesUsed,
      contracts,
      notionalUsd: layerNotionalUsd,
      tpLimitPrice,
      tpTargetSource: tpSource,
      hardStopPrice: stopSpec.hardStopPrice,
      hardStopRule: stopSpec.governingRule,
      timeStopBars15m: cfg.timeStopBars15m,
      actualRiskUsd: layerRiskUsd,
      netExpectedRewardUsd: contracts * unitRewardUsd,
      effectiveRr,
    });

    remainingRiskBudgetUsd = Math.max(0, remainingRiskBudgetUsd - layerRiskUsd);
    remainingNotionalCap = Math.max(0, remainingNotionalCap - layerNotionalUsd);
  }

  if (plannedLayers.length === 0) {
    return disarm("no_viable_post_only_layers_after_rr_or_risk_cap", false, bar.ts, diagnostics);
  }

  const totalPlannedRiskUsd =
    existingRisk + plannedLayers.reduce((acc, l) => acc + l.actualRiskUsd, 0);

  return {
    armed: true,
    cancelPendingEntries: false,
    side,
    reason: `s2_range_maker_${side.toLowerCase()}(layers=${plannedLayers.length},rsi=${rsi14.toFixed(1)})`,
    signalBarTs: bar.ts,
    totalPlannedRiskUsd,
    totalRiskBudgetUsd,
    layers: plannedLayers,
    diagnostics,
  };
}

// ============================================================================
// S2 OPEN POSITION MANAGEMENT & REGIME TRANSITION HANDLER
// ============================================================================

export interface S2OpenPositionState {
  asset: CryptoAssetSymbol;
  productId: string;
  side: PositionDirection;
  avgEntryPrice: number;
  entryTs: number;
  contracts: number;
  filledLayers: number;
  tpLimitPrice: number;
  activeHardStopPrice: number;
  barsHeld15m: number;
  entryFeesPaidUsd: number;
  accruedFundingCostUsd: number;
}

export type S2ExitReason =
  | "HARD_SL"
  | "MAKER_TP"
  | "TIME_STOP"
  | "REGIME_DEFENSIVE_EXIT";

export interface S2PositionStepResult {
  action: "HOLD" | "UPDATE_STOP" | "FULL_EXIT";
  exitReason: S2ExitReason | null;
  exitOrderType: "MAKER_LIMIT" | "TAKER_MARKET" | null;
  exitPrice: number | null;
  /** Always true whenever current regime is not `RANGE_CALM` so resting Layer 2 quotes are cancelled immediately. */
  cancelPendingEntries: boolean;
  updatedPosition: S2OpenPositionState;
}

/**
 * Steps an open S2 position across one `15m` bar with strict worst-case intrabar ordering:
 *   1. Cancels pending entry layers immediately if regime left `RANGE_CALM`.
 *   2. Checks `Hard SL` breach FIRST (worst-case intrabar priority over TP!).
 *   3. Applies explicit S2->Trend/Shock transition policy (`VOL_SHOCK` or opposing `TREND_*` flattens if below net BE, or locks net BE).
 *   4. Checks `post_only` Maker TP fill ONLY if price strictly crosses `tpLimitPrice` (`high > tp` for `LONG`, `low < tp` for `SHORT`).
 *   5. Enforces `Time-Stop` after `timeStopBars15m` (`default: 16` bars = `4h`).
 */
export function evaluateRangeMakerOpenPositionStep(params: {
  position: S2OpenPositionState;
  bar: CryptoCandle;
  regimeDecision: Pick<CryptoRegimeDecision, "regime">;
  product: CfmProductSpec;
  feeModel?: CoinbaseFeeModel;
  config?: Partial<CoinbaseRangeMakerConfig>;
}): S2PositionStepResult {
  const cfg: CoinbaseRangeMakerConfig = { ...DEFAULT_COINBASE_RANGE_MAKER_CONFIG, ...(params.config || {}) };
  const feeModel = params.feeModel || DEFAULT_COINBASE_FEE_MODEL;
  const { bar, product } = params;
  const pos: S2OpenPositionState = {
    ...params.position,
    barsHeld15m: params.position.barsHeld15m + 1,
  };
  const regime = params.regimeDecision.regime;
  const cancelPendingEntries = regime !== "RANGE_CALM";

  // 1. WORST-CASE FIRST: Hard SL breach on this bar
  const slHit =
    pos.side === "LONG" ? bar.low <= pos.activeHardStopPrice : bar.high >= pos.activeHardStopPrice;
  if (slHit) {
    const fillPrice =
      pos.side === "LONG"
        ? Math.min(bar.open, pos.activeHardStopPrice)
        : Math.max(bar.open, pos.activeHardStopPrice);
    return {
      action: "FULL_EXIT",
      exitReason: "HARD_SL",
      exitOrderType: "TAKER_MARKET",
      exitPrice: fillPrice,
      cancelPendingEntries: true,
      updatedPosition: { ...pos, contracts: 0 },
    };
  }

  // 2. Strict Maker TP fill ONLY when bar price strictly crosses limit (`high > tp` for LONG, `low < tp` for SHORT)
  const tpCrossed =
    pos.side === "LONG" ? bar.high > pos.tpLimitPrice : bar.low < pos.tpLimitPrice;
  if (tpCrossed) {
    return {
      action: "FULL_EXIT",
      exitReason: "MAKER_TP",
      exitOrderType: "MAKER_LIMIT",
      exitPrice: pos.tpLimitPrice,
      cancelPendingEntries: true,
      updatedPosition: { ...pos, contracts: 0 },
    };
  }

  // 3. Regime transition policy when leaving `RANGE_CALM` into `VOL_SHOCK` or opposing `TREND_*`
  const isOpposingTrend =
    (pos.side === "LONG" && regime === "TREND_DOWN") ||
    (pos.side === "SHORT" && regime === "TREND_UP");
  const isVolShock = regime === "VOL_SHOCK";

  if (isVolShock || isOpposingTrend) {
    const units = pos.contracts * product.contractSize;
    const estTakerExitFee = computeCoinbaseOrderFeeUsd(units * bar.close, pos.contracts, "taker", feeModel);
    const totalCostUsd = Math.max(0, pos.entryFeesPaidUsd) + estTakerExitFee + Math.max(0, pos.accruedFundingCostUsd);
    const beOffset = units > 0 ? totalCostUsd / units : 0;
    const netBePrice =
      pos.side === "LONG"
        ? roundPriceUpToTick(pos.avgEntryPrice + beOffset, product.priceIncrement)
        : roundPriceDownToTick(pos.avgEntryPrice - beOffset, product.priceIncrement);

    const hasCushionAboveBe =
      pos.side === "LONG"
        ? bar.close > netBePrice + product.priceIncrement
        : bar.close < netBePrice - product.priceIncrement;

    if (cfg.adverseRegimePolicy === "flatten_all" || isVolShock || !hasCushionAboveBe) {
      return {
        action: "FULL_EXIT",
        exitReason: "REGIME_DEFENSIVE_EXIT",
        exitOrderType: "TAKER_MARKET",
        exitPrice: bar.close,
        cancelPendingEntries: true,
        updatedPosition: { ...pos, contracts: 0 },
      };
    }

    // Winning opposing transition with cushion: ratchet Hard SL to net Break-Even so it cannot turn into a loss
    const updatedStop =
      pos.side === "LONG"
        ? Math.max(pos.activeHardStopPrice, netBePrice)
        : Math.min(pos.activeHardStopPrice, netBePrice);
    const moved = Math.abs(updatedStop - pos.activeHardStopPrice) >= product.priceIncrement * 0.5;
    pos.activeHardStopPrice = updatedStop;
    if (moved) {
      return {
        action: "UPDATE_STOP",
        exitReason: null,
        exitOrderType: null,
        exitPrice: null,
        cancelPendingEntries: true,
        updatedPosition: pos,
      };
    }
  }

  // 4. Time-Stop after N `15m` bars (`default: 16` bars = `4 hours`)
  if (pos.barsHeld15m >= cfg.timeStopBars15m) {
    return {
      action: "FULL_EXIT",
      exitReason: "TIME_STOP",
      exitOrderType: "TAKER_MARKET",
      exitPrice: bar.close,
      cancelPendingEntries: true,
      updatedPosition: { ...pos, contracts: 0 },
    };
  }

  return {
    action: "HOLD",
    exitReason: null,
    exitOrderType: null,
    exitPrice: null,
    cancelPendingEntries,
    updatedPosition: pos,
  };
}

// Re-export roundContractsToIncrement convenience if used by callers
export { roundContractsToIncrement };
