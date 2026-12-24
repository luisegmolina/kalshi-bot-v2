import {
  computeBollingerBandsSeries,
  computeEmaSeries,
  computePriorDonchianChannels,
  computeRollingPercentileRankSeries,
  computeSmaSeries,
  computeWilderAtrSeries,
  type CryptoCandle,
} from "./cryptoIndicators.js";
import {
  evaluateCryptoLiquiditySession,
  type CryptoRegimeDecision,
  type CryptoSessionFilterConfig,
} from "./cryptoRegimeEngine.js";

export type CryptoAssetSymbol = "BTC" | "ETH" | "SOL";
export type PositionDirection = "LONG" | "SHORT";

/**
 * Verified US CFTC-regulated Coinbase Derivatives Exchange (CDE / CFM) Nano Perpetual-Style contract specs.
 * Note: On CDE futures, `priceIncrement` is the authoritative resting order tick size (`$5` BTC, `$0.50` ETH, `$0.01` SOL).
 */
export interface CfmProductSpec {
  asset: CryptoAssetSymbol;
  productId: string;
  spotProxyProductId: string;
  displayName: string;
  /** Underlying units per 1 integer contract (0.01 BTC, 0.10 ETH, 5 SOL). */
  contractSize: number;
  /** Minimum contract step (1 contract). */
  baseIncrement: number;
  /** Minimum order size in contracts (1 contract). */
  baseMinSize: number;
  /** Authoritative order price tick increment in USD. */
  priceIncrement: number;
  /** Intraday initial margin fraction (e.g. 0.10 = 10%). */
  intradayMarginRate: number;
  /** Overnight margin fraction for LONG positions (4:00 PM ET window). */
  overnightMarginRateLong: number;
  /** Overnight margin fraction for SHORT positions (4:00 PM ET window). */
  overnightMarginRateShort: number;
  /** Exchange-enforced max leverage ceiling. */
  maxExchangeLeverage: number;
}

export const DEFAULT_CFM_PRODUCT_SPECS: Readonly<Record<CryptoAssetSymbol, CfmProductSpec>> = {
  BTC: {
    asset: "BTC",
    productId: "BIP-20DEC30-CDE",
    spotProxyProductId: "BTC-USD",
    displayName: "BTC Nano Perp",
    contractSize: 0.01,
    baseIncrement: 1,
    baseMinSize: 1,
    priceIncrement: 5.0,
    intradayMarginRate: 0.1,
    overnightMarginRateLong: 0.21025,
    overnightMarginRateShort: 0.256625,
    maxExchangeLeverage: 10,
  },
  ETH: {
    asset: "ETH",
    productId: "ETP-20DEC30-CDE",
    spotProxyProductId: "ETH-USD",
    displayName: "ETH Nano Perp",
    contractSize: 0.1,
    baseIncrement: 1,
    baseMinSize: 1,
    priceIncrement: 0.5,
    intradayMarginRate: 0.1,
    overnightMarginRateLong: 0.24125,
    overnightMarginRateShort: 0.303625,
    maxExchangeLeverage: 10,
  },
  SOL: {
    asset: "SOL",
    productId: "SLP-20DEC30-CDE",
    spotProxyProductId: "SOL-USD",
    displayName: "SOL Nano Perp",
    contractSize: 5.0,
    baseIncrement: 1,
    baseMinSize: 1,
    priceIncrement: 0.01,
    intradayMarginRate: 0.2,
    overnightMarginRateLong: 0.366,
    overnightMarginRateShort: 0.55975,
    maxExchangeLeverage: 5,
  },
};

/**
 * Coinbase CFM US Perpetual-Style Fee Model.
 * Verified against Coinbase US Derivatives schedule: promotional bps subject to `$0.15` minimum per contract
 * (inclusive of exchange, Nodal Clear, and NFA regulatory fees).
 */
export interface CoinbaseFeeModel {
  makerBps: number;
  takerBps: number;
  minFeePerContractUsd: number;
  spotMakerBps: number;
  spotTakerBps: number;
}

export const DEFAULT_COINBASE_FEE_MODEL: Readonly<CoinbaseFeeModel> = {
  makerBps: 2.0,
  takerBps: 5.0,
  minFeePerContractUsd: 0.15,
  spotMakerBps: 40.0,
  spotTakerBps: 60.0,
};

export function computeCoinbaseOrderFeeUsd(
  notionalUsd: number,
  contracts: number,
  liquidity: "maker" | "taker",
  feeModel: CoinbaseFeeModel = DEFAULT_COINBASE_FEE_MODEL,
  isSpot = false
): number {
  const absNotional = Math.abs(Number(notionalUsd) || 0);
  const absContracts = Math.abs(Number(contracts) || 0);
  if (absNotional <= 0 || absContracts <= 0) return 0;

  if (isSpot) {
    const bps = liquidity === "maker" ? feeModel.spotMakerBps : feeModel.spotTakerBps;
    return absNotional * (Math.max(0, bps) / 10_000);
  }

  const bps = liquidity === "maker" ? feeModel.makerBps : feeModel.takerBps;
  const pctFee = absNotional * (Math.max(0, bps) / 10_000);
  const floorFee = absContracts * Math.max(0, feeModel.minFeePerContractUsd);
  return Math.max(pctFee, floorFee);
}

function decimalsForIncrement(inc: number): number {
  if (!Number.isFinite(inc) || inc <= 0) return 2;
  const s = inc.toString();
  if (s.includes("e-")) {
    const exp = Number(s.split("e-")[1]);
    return Number.isFinite(exp) ? Math.min(10, Math.max(0, exp)) : 8;
  }
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : Math.min(10, s.length - dot - 1);
}

function normalizePrecision(val: number, inc: number): number {
  const dec = decimalsForIncrement(inc);
  return Number(val.toFixed(dec));
}

export function roundPriceDownToTick(price: number, priceIncrement: number): number {
  const inc = priceIncrement > 0 ? priceIncrement : 0.01;
  const ticks = Math.floor((price + 1e-9 * inc) / inc);
  return normalizePrecision(ticks * inc, inc);
}

export function roundPriceUpToTick(price: number, priceIncrement: number): number {
  const inc = priceIncrement > 0 ? priceIncrement : 0.01;
  const ticks = Math.ceil((price - 1e-9 * inc) / inc);
  return normalizePrecision(ticks * inc, inc);
}

export function roundPriceNearestTick(price: number, priceIncrement: number): number {
  const inc = priceIncrement > 0 ? priceIncrement : 0.01;
  const ticks = Math.round(price / inc);
  return normalizePrecision(ticks * inc, inc);
}

export function floorContractsToIncrement(qty: number, baseIncrement: number): number {
  const inc = baseIncrement > 0 ? baseIncrement : 1;
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const steps = Math.floor((qty + 1e-9 * inc) / inc);
  return normalizePrecision(steps * inc, inc);
}

export function roundContractsToIncrement(qty: number, baseIncrement: number): number {
  const inc = baseIncrement > 0 ? baseIncrement : 1;
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const steps = Math.round(qty / inc);
  return normalizePrecision(steps * inc, inc);
}

export function computeEffectiveMarginRate(
  side: PositionDirection,
  product: CfmProductSpec,
  maxEffectiveLeverage: number,
  respectOvernightMargin = true
): number {
  const userLeverageRate = 1 / Math.max(0.1, maxEffectiveLeverage);
  const exchangeOvernightRate =
    side === "LONG" ? product.overnightMarginRateLong : product.overnightMarginRateShort;
  const exchangeRate = respectOvernightMargin
    ? Math.max(product.intradayMarginRate, exchangeOvernightRate)
    : product.intradayMarginRate;
  return Math.max(userLeverageRate, exchangeRate);
}

export function computeRequiredMarginUsd(
  notionalUsd: number,
  side: PositionDirection,
  product: CfmProductSpec,
  maxEffectiveLeverage: number,
  respectOvernightMargin = true
): number {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return 0;
  return notionalUsd * computeEffectiveMarginRate(side, product, maxEffectiveLeverage, respectOvernightMargin);
}

// ============================================================================
// SYSTEM 1 (S1): VOLATILITY COMPRESSION + DONCHIAN TREND BREAKOUT
// ============================================================================

export interface CoinbaseBreakoutConfig {
  /** Prior Donchian channel lookback N bars (default: 20). */
  donchianPeriod: number;
  /** Bollinger period used for squeeze measurement (default: 20). */
  bbPeriod: number;
  /** Rolling percentile lookback for Bollinger bandwidth (default: 80). */
  bbPercentileLookback: number;
  /** Trailing bars prior to breakout checked for volatility compression (default: 8). */
  compressionLookbackBars: number;
  /** Maximum prior Bollinger bandwidth percentile required to qualify as compressed (default: 55). */
  maxPriorBbWidthPercentile: number;
  /** Causal 15m Macro EMA period for trend confirmation when history >= period (default: 200). */
  emaMacro15mPeriod: number;
  /** Minimum Donchian breakout clearance in ATR multiples to reject 1-tick fakeout pokes (default: 0.05). */
  breakoutMinBufferAtr: number;
  /** Minimum directional candle body fraction `|close - open| / (high - low)` (default: 0.40). */
  minBodyToRangeRatio: number;
  /** Maximum breakout candle total range in ATR multiples `(high - low) / atr15m` to avoid buying exhaustion spikes (default: 1.9). */
  maxBreakoutBarAtrMult: number;
  /** Maximum extension from 15m EMA20 in ATR multiples to avoid chasing exhausted spikes (default: 2.8). */
  maxExtensionFromEmaAtr: number;
  /** Volume SMA period for relative volume check (default: 20). */
  volumeSmaPeriod: number;
  /** Minimum relative volume `vol[i] / SMA(vol)` required on breakout bar (default: 1.55, >1.5x). */
  minRelativeVolume: number;
  /** Maximum adverse rejection wick as fraction of bar range `high - low` (default: 0.38). */
  maxAdverseWickRatio: number;
  /** Maximum live orderbook spread in basis points (default: 8.0). */
  maxSpreadBps: number;
  /** Fixed capital risk fraction per trade on S1 allocation (default: 0.01 = 1.0%). */
  riskPerTradePct: number;
  /** Maximum tolerated ratio `actualRiskUsd / targetRiskUsd` after contract rounding (default: 1.25). */
  maxRoundingRiskOvershoot: number;
  /** Maximum effective notional leverage vs S1 capital (default: 2.0). */
  maxEffectiveLeverage: number;
  /** Enforce CFM overnight margin floor in pre-trade sizing (default: true). */
  respectOvernightMargin: boolean;
  /** Wilder ATR period (default: 14). */
  atrPeriod: number;
  /** Mandatory initial Hard Stop distance in ATR multiples (default: 1.8). */
  initialStopAtrMult: number;
  /** Structural minimum stop distance as fraction of entry price (default: 0.0045 = 0.45%). */
  minStructuralStopPct: number;
  /** Assumed market/stop slippage per leg in bps for risk & simulation sizing (default: 3.0). */
  assumedSlippageBps: number;
  /** Additional slippage buffer included in Net Break-Even offset in bps (default: 5.0). */
  beSlippageBufferBps: number;
  /** Enable partial profit harvest at `+partialTpTriggerR` (default: false — ride full size to >=2R target). */
  enablePartialTp: boolean;
  /** R-multiple triggering partial profit take when enabled (default: 1.5). */
  partialTpTriggerR: number;
  /** Fraction of position closed on partial TP (default: 0.40, i.e., 35–40%). */
  partialTpFraction: number;
  /** R-multiple triggering Net Break-Even stop ratchet (default: 1.35). */
  netBreakEvenTriggerR: number;
  /** R-multiple triggering ATR trailing stop ratchet (default: 1.65). */
  trailActivationR: number;
  /** ATR trailing stop multiplier for runner after `+trailActivationR` (default: 2.0). */
  trailAtrMult: number;
  /** Primary Maker Limit Take Profit target in R-multiples (`0` disables, default: 2.1 = 1:2.1 R:R). */
  maxProfitCapR: number;
  /** Anti-whipsaw cooldown bars after a Stop Loss exit on the same symbol (default: 8 bars = 2h). */
  cooldownBarsAfterSl: number;
  /** Prioritize Maker post_only limit entry in S1 to minimize taker fees (default: true). */
  preferMakerPostOnly: boolean;
  /** Cancel resting S1 post_only entry order after N seconds without chasing Market/Taker (default: 180s). */
  makerTimeoutSec: number;
  /** Operational liquidity session filter configuration (blocks weekends & dead Asian hours). */
  sessionFilter?: Partial<CryptoSessionFilterConfig>;
  /** Signal bar duration in seconds (default: 900 = 15m). */
  barIntervalSec: number;
}

export const DEFAULT_COINBASE_BREAKOUT_CONFIG: Readonly<CoinbaseBreakoutConfig> = {
  donchianPeriod: 20,
  bbPeriod: 20,
  bbPercentileLookback: 80,
  compressionLookbackBars: 8,
  maxPriorBbWidthPercentile: 58,
  emaMacro15mPeriod: 200,
  breakoutMinBufferAtr: 0.05,
  minBodyToRangeRatio: 0.42,
  maxBreakoutBarAtrMult: 1.9,
  maxExtensionFromEmaAtr: 2.8,
  volumeSmaPeriod: 20,
  minRelativeVolume: 1.55,
  maxAdverseWickRatio: 0.35,
  maxSpreadBps: 8.0,
  riskPerTradePct: 0.01,
  maxRoundingRiskOvershoot: 1.25,
  maxEffectiveLeverage: 2.0,
  respectOvernightMargin: true,
  atrPeriod: 14,
  initialStopAtrMult: 1.8,
  minStructuralStopPct: 0.0045,
  assumedSlippageBps: 3.0,
  beSlippageBufferBps: 8.0,
  enablePartialTp: false,
  partialTpTriggerR: 1.5,
  partialTpFraction: 0.4,
  netBreakEvenTriggerR: 1.25,
  trailActivationR: 1.55,
  trailAtrMult: 2.2,
  maxProfitCapR: 2.6,
  cooldownBarsAfterSl: 8,
  preferMakerPostOnly: true,
  makerTimeoutSec: 180,
  barIntervalSec: 900,
};

export interface S1PositionSizingResult {
  ok: boolean;
  reason: string;
  contracts: number;
  notionalUsd: number;
  effectiveLeverage: number;
  requiredMarginUsd: number;
  entryPrice: number;
  initialStopPrice: number;
  stopDistPrice: number;
  initialRPrice: number;
  targetRiskUsd: number;
  actualRiskUsd: number;
  riskOvershootRatio: number;
  estimatedEntryFeeUsd: number;
  estimatedStopFeeUsd: number;
  partialTpPrice: number | null;
  maxProfitTpPrice: number | null;
}

export function sizeBreakoutPosition(params: {
  side: PositionDirection;
  entryPrice: number;
  atrPrice: number;
  s1CapitalUsd: number;
  product: CfmProductSpec;
  feeModel?: CoinbaseFeeModel;
  config?: Partial<CoinbaseBreakoutConfig>;
}): S1PositionSizingResult {
  const cfg: CoinbaseBreakoutConfig = { ...DEFAULT_COINBASE_BREAKOUT_CONFIG, ...(params.config || {}) };
  const feeModel = params.feeModel || DEFAULT_COINBASE_FEE_MODEL;
  const { side, entryPrice, atrPrice, s1CapitalUsd, product } = params;

  const fail = (reason: string, targetRiskUsd = 0, actualRiskUsd = 0): S1PositionSizingResult => ({
    ok: false,
    reason,
    contracts: 0,
    notionalUsd: 0,
    effectiveLeverage: 0,
    requiredMarginUsd: 0,
    entryPrice,
    initialStopPrice: 0,
    stopDistPrice: 0,
    initialRPrice: 0,
    targetRiskUsd,
    actualRiskUsd,
    riskOvershootRatio: targetRiskUsd > 0 ? actualRiskUsd / targetRiskUsd : 0,
    estimatedEntryFeeUsd: 0,
    estimatedStopFeeUsd: 0,
    partialTpPrice: null,
    maxProfitTpPrice: null,
  });

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(atrPrice) || atrPrice <= 0) {
    return fail("invalid_price_or_atr");
  }
  if (!Number.isFinite(s1CapitalUsd) || s1CapitalUsd <= 0) {
    return fail("invalid_s1_capital");
  }

  const targetRiskUsd = s1CapitalUsd * cfg.riskPerTradePct;
  const rawStopDist = Math.max(cfg.initialStopAtrMult * atrPrice, cfg.minStructuralStopPct * entryPrice);
  const tick = product.priceIncrement;

  const initialStopPrice =
    side === "LONG"
      ? Math.min(roundPriceDownToTick(entryPrice - tick, tick), roundPriceDownToTick(entryPrice - rawStopDist, tick))
      : Math.max(roundPriceUpToTick(entryPrice + tick, tick), roundPriceUpToTick(entryPrice + rawStopDist, tick));

  if (initialStopPrice <= 0) {
    return fail("invalid_stop_price", targetRiskUsd);
  }

  const stopDistPrice = Math.abs(entryPrice - initialStopPrice);
  const notionalPerContract = entryPrice * product.contractSize;
  const stopNotionalPerContract = initialStopPrice * product.contractSize;

  const calcTotalRiskForContracts = (contracts: number) => {
    const entryNotional = contracts * notionalPerContract;
    const stopNotional = contracts * stopNotionalPerContract;
    const entryFee = computeCoinbaseOrderFeeUsd(entryNotional, contracts, "taker", feeModel);
    const stopFee = computeCoinbaseOrderFeeUsd(stopNotional, contracts, "taker", feeModel);
    const slipUsd = (entryNotional + stopNotional) * (Math.max(0, cfg.assumedSlippageBps) / 10_000);
    const priceLossUsd = contracts * product.contractSize * stopDistPrice;
    return {
      totalRiskUsd: priceLossUsd + entryFee + stopFee + slipUsd,
      entryFee,
      stopFee,
    };
  };

  const oneContractRisk = calcTotalRiskForContracts(product.baseMinSize);
  const unitRiskPerStep = calcTotalRiskForContracts(product.baseIncrement).totalRiskUsd;
  if (unitRiskPerStep <= 0) {
    return fail("zero_unit_risk", targetRiskUsd);
  }

  // Maximum notional allowed by effective leverage cap AND overnight margin safety buffer (95% utilization ceiling)
  const effectiveMarginRate = computeEffectiveMarginRate(
    side,
    product,
    cfg.maxEffectiveLeverage,
    cfg.respectOvernightMargin
  );
  const maxNotionalByLeverage = s1CapitalUsd * cfg.maxEffectiveLeverage;
  const maxNotionalByMargin = (s1CapitalUsd * 0.95) / effectiveMarginRate;
  const maxAllowedNotional = Math.min(maxNotionalByLeverage, maxNotionalByMargin);
  const maxContractsByCap = floorContractsToIncrement(
    maxAllowedNotional / notionalPerContract,
    product.baseIncrement
  );

  if (maxContractsByCap < product.baseMinSize) {
    return fail("insufficient_capital_for_min_contract_leverage_cap", targetRiskUsd, oneContractRisk.totalRiskUsd);
  }

  const desiredRawContracts = (targetRiskUsd / unitRiskPerStep) * product.baseIncrement;
  let candidateContracts = Math.min(
    maxContractsByCap,
    Math.max(product.baseMinSize, roundContractsToIncrement(desiredRawContracts, product.baseIncrement))
  );

  let riskEval = calcTotalRiskForContracts(candidateContracts);
  // If rounding up pushed risk past `maxRoundingRiskOvershoot * targetRiskUsd`, step down 1 increment if possible
  if (riskEval.totalRiskUsd > cfg.maxRoundingRiskOvershoot * targetRiskUsd + 1e-9) {
    const steppedDown = normalizePrecision(candidateContracts - product.baseIncrement, product.baseIncrement);
    if (steppedDown >= product.baseMinSize) {
      candidateContracts = steppedDown;
      riskEval = calcTotalRiskForContracts(candidateContracts);
    }
  }

  // Hard invariant: if actual risk after contract rounding exceeds maxRoundingRiskOvershoot * target risk, OMIT trade!
  if (riskEval.totalRiskUsd > cfg.maxRoundingRiskOvershoot * targetRiskUsd + 1e-9) {
    const overshootTag =
      Math.abs(cfg.maxRoundingRiskOvershoot - 1.25) < 1e-9
        ? "1.25x"
        : `${Number(cfg.maxRoundingRiskOvershoot.toFixed(2))}x`;
    return fail(`rounding_risk_exceeds_${overshootTag}`, targetRiskUsd, riskEval.totalRiskUsd);
  }

  const notionalUsd = candidateContracts * notionalPerContract;
  const effectiveLeverage = notionalUsd / s1CapitalUsd;
  const requiredMarginUsd = computeRequiredMarginUsd(
    notionalUsd,
    side,
    product,
    cfg.maxEffectiveLeverage,
    cfg.respectOvernightMargin
  );

  const partialTpPrice = cfg.enablePartialTp
    ? side === "LONG"
      ? roundPriceUpToTick(entryPrice + cfg.partialTpTriggerR * stopDistPrice, tick)
      : roundPriceDownToTick(entryPrice - cfg.partialTpTriggerR * stopDistPrice, tick)
    : null;

  const maxProfitTpPrice =
    cfg.maxProfitCapR > 0
      ? side === "LONG"
        ? roundPriceUpToTick(entryPrice + cfg.maxProfitCapR * stopDistPrice, tick)
        : roundPriceDownToTick(entryPrice - cfg.maxProfitCapR * stopDistPrice, tick)
      : null;

  return {
    ok: true,
    reason: "ok",
    contracts: candidateContracts,
    notionalUsd,
    effectiveLeverage,
    requiredMarginUsd,
    entryPrice,
    initialStopPrice,
    stopDistPrice,
    initialRPrice: stopDistPrice,
    targetRiskUsd,
    actualRiskUsd: riskEval.totalRiskUsd,
    riskOvershootRatio: riskEval.totalRiskUsd / targetRiskUsd,
    estimatedEntryFeeUsd: riskEval.entryFee,
    estimatedStopFeeUsd: riskEval.stopFee,
    partialTpPrice,
    maxProfitTpPrice,
  };
}

export interface BreakoutEntrySignal {
  action: "ENTER" | "SKIP";
  side: PositionDirection | null;
  reason: string;
  /** Signal evaluated at close of bar `i`; execution MUST occur at open of bar `i + 1`. */
  executeOnNextBarOpen: boolean;
  signalBarTs: number;
  expectedExecOpenTs: number;
  exchangeStopRequired: true;
  diagnostics: {
    priorDonchianUpper: number;
    priorDonchianLower: number;
    minPriorBbPercentile: number;
    relativeVolume: number;
    adverseWickRatio: number;
    spreadBps: number;
    atr15m: number;
  } | null;
  sizing: S1PositionSizingResult | null;
}

export interface S1PrecomputedSeries {
  priorUpper: number[];
  priorLower: number[];
  bbPctile: number[];
  volSma: number[];
  atr: number[];
  emaFast15m: number[];
  emaMacro15m: number[];
}

export function buildS1PrecomputedSeries(
  candles15m: ReadonlyArray<CryptoCandle>,
  rawCfg?: Partial<CoinbaseBreakoutConfig>
): S1PrecomputedSeries {
  const cfg: CoinbaseBreakoutConfig = { ...DEFAULT_COINBASE_BREAKOUT_CONFIG, ...(rawCfg || {}) };
  const closes = candles15m.map((c) => c.close);
  const volumes = candles15m.map((c) => c.volume);
  const donchian = computePriorDonchianChannels(candles15m, cfg.donchianPeriod);
  const bb = computeBollingerBandsSeries(closes, cfg.bbPeriod, 2.0);
  const bbPctile = computeRollingPercentileRankSeries(bb.bandwidthPct, cfg.bbPercentileLookback);
  const volSma = computeSmaSeries(volumes, cfg.volumeSmaPeriod);
  const atrSeries = computeWilderAtrSeries(candles15m, cfg.atrPeriod);
  const emaFast15m = computeEmaSeries(closes, 20);
  const emaMacro15m = computeEmaSeries(closes, cfg.emaMacro15mPeriod);
  return {
    priorUpper: donchian.priorUpper,
    priorLower: donchian.priorLower,
    bbPctile,
    volSma,
    atr: atrSeries.atr,
    emaFast15m,
    emaMacro15m,
  };
}

export interface EvaluateBreakoutEntryInput {
  candles15m: ReadonlyArray<CryptoCandle>;
  /** Index `i` of the closed bar being evaluated (defaults to `candles15m.length - 1`). Never reads `> evalIndex`! */
  evalIndex?: number;
  regimeDecision: CryptoRegimeDecision;
  spreadBps: number;
  s1CapitalUsd: number;
  product: CfmProductSpec;
  /** Timestamp (`ts` in seconds) of the bar where the most recent SL occurred on this symbol, if any. */
  lastSlExitBarTs?: number | null;
  feeModel?: CoinbaseFeeModel;
  config?: Partial<CoinbaseBreakoutConfig>;
  /** Optional O(N) causal indicator arrays precomputed over `candles15m` to avoid O(N^2) allocations in 180d backtests. */
  precomputed?: S1PrecomputedSeries;
}

export function evaluateBreakoutEntryAtBarClose(input: EvaluateBreakoutEntryInput): BreakoutEntrySignal {
  const cfg: CoinbaseBreakoutConfig = { ...DEFAULT_COINBASE_BREAKOUT_CONFIG, ...(input.config || {}) };
  const idx = input.evalIndex !== undefined ? input.evalIndex : input.candles15m.length - 1;

  const skip = (
    reason: string,
    barTs = 0,
    diagnostics: BreakoutEntrySignal["diagnostics"] = null,
    sizing: S1PositionSizingResult | null = null
  ): BreakoutEntrySignal => ({
    action: "SKIP",
    side: null,
    reason,
    executeOnNextBarOpen: true,
    signalBarTs: barTs,
    expectedExecOpenTs: barTs > 0 ? barTs + cfg.barIntervalSec : 0,
    exchangeStopRequired: true,
    diagnostics,
    sizing,
  });

  if (!input.candles15m || idx < 0 || idx >= input.candles15m.length) {
    return skip("empty_candles");
  }

  const bar = input.candles15m[idx];
  const causalLen = idx + 1;

  const minBarsNeeded = Math.max(
    cfg.donchianPeriod + 2,
    cfg.volumeSmaPeriod + 2,
    cfg.bbPeriod + cfg.compressionLookbackBars + 5,
    cfg.atrPeriod + 2
  );
  if (causalLen < minBarsNeeded) {
    return skip(`insufficient_warmup(${causalLen}/${minBarsNeeded})`, bar.ts);
  }

  // 1. Operational Liquidity Session Filter (blocks weekends & dead Asian hours on next-bar execution open)
  const expectedExecOpenTs = bar.ts + cfg.barIntervalSec;
  const sessionDec = evaluateCryptoLiquiditySession(expectedExecOpenTs, cfg.sessionFilter);
  if (!sessionDec.allowed) {
    return skip(`session_blocked:${sessionDec.reason}`, bar.ts);
  }

  // 2. Regime & Higher-Timeframe (4h + 1h EMA200) macro alignment check (zero look-ahead)
  const { regime, s1Allowed, s1Direction, metrics } = input.regimeDecision;
  if (!s1Allowed || !s1Direction || (regime !== "TREND_UP" && regime !== "TREND_DOWN")) {
    return skip(`regime_blocked:${regime}`, bar.ts);
  }
  if (metrics) {
    if (s1Direction === "LONG") {
      if (metrics.slope4hPct <= 0) return skip("slope_4h_not_positive", bar.ts);
      if (metrics.macroDist1hPct !== undefined && Number.isFinite(metrics.macroDist1hPct) && metrics.macroDist1hPct <= 0) {
        return skip("below_htf_1h_ema200", bar.ts);
      }
      if (metrics.macroDist4hPct !== undefined && Number.isFinite(metrics.macroDist4hPct) && metrics.macroDist4hPct <= 0) {
        return skip("below_htf_4h_macro_ema", bar.ts);
      }
    }
    if (s1Direction === "SHORT") {
      if (metrics.slope4hPct >= 0) return skip("slope_4h_not_negative", bar.ts);
      if (metrics.macroDist1hPct !== undefined && Number.isFinite(metrics.macroDist1hPct) && metrics.macroDist1hPct >= 0) {
        return skip("above_htf_1h_ema200", bar.ts);
      }
      if (metrics.macroDist4hPct !== undefined && Number.isFinite(metrics.macroDist4hPct) && metrics.macroDist4hPct >= 0) {
        return skip("above_htf_4h_macro_ema", bar.ts);
      }
    }
  }

  // 2. Anti-whipsaw post-SL cooldown check
  if (
    input.lastSlExitBarTs !== undefined &&
    input.lastSlExitBarTs !== null &&
    Number.isFinite(input.lastSlExitBarTs)
  ) {
    const elapsedSec = bar.ts - input.lastSlExitBarTs;
    if (elapsedSec >= 0 && elapsedSec < cfg.cooldownBarsAfterSl * cfg.barIntervalSec) {
      return skip("post_sl_cooldown", bar.ts);
    }
  }

  // 3. Spread sanity check (fail-closed)
  if (!Number.isFinite(input.spreadBps) || input.spreadBps < 0 || input.spreadBps > cfg.maxSpreadBps) {
    return skip(`spread_exceeded(${input.spreadBps}bps>${cfg.maxSpreadBps}bps)`, bar.ts);
  }

  // 4. Compute or read strictly causal indicators at `idx` (`0..idx` ONLY — never reads `> idx`!)
  const series = input.precomputed || buildS1PrecomputedSeries(input.candles15m.slice(0, idx + 1), cfg);
  const priorUpper = series.priorUpper[idx];
  const priorLower = series.priorLower[idx];
  const atr15m = series.atr[idx];
  const avgVol = series.volSma[idx];
  const bbPctile = series.bbPctile;
  const emaFast15m = series.emaFast15m[idx];
  const emaMacro15m = series.emaMacro15m[idx];

  if (!Number.isFinite(priorUpper) || !Number.isFinite(priorLower) || !Number.isFinite(atr15m) || atr15m <= 0) {
    return skip("indicator_nan", bar.ts);
  }

  // Causal 15m EMA200 Macro Trend alignment (enforced whenever >= emaMacro15mPeriod bars exist) & anti-exhaustion check
  if (Number.isFinite(emaMacro15m)) {
    if (s1Direction === "LONG" && (bar.close <= emaMacro15m || (Number.isFinite(emaFast15m) && emaFast15m < emaMacro15m))) {
      return skip("macro_15m_ema200_misaligned_long", bar.ts);
    }
    if (s1Direction === "SHORT" && (bar.close >= emaMacro15m || (Number.isFinite(emaFast15m) && emaFast15m > emaMacro15m))) {
      return skip("macro_15m_ema200_misaligned_short", bar.ts);
    }
  }
  if (Number.isFinite(emaFast15m) && Math.abs(bar.close - emaFast15m) > cfg.maxExtensionFromEmaAtr * atr15m) {
    return skip("overextended_from_ema20", bar.ts);
  }

  let minPriorBbPct = Infinity;
  const compStart = Math.max(0, idx - cfg.compressionLookbackBars);
  for (let j = compStart; j < idx; j++) {
    const p = bbPctile[j];
    if (Number.isFinite(p) && p < minPriorBbPct) {
      minPriorBbPct = p;
    }
  }
  if (!Number.isFinite(minPriorBbPct)) {
    minPriorBbPct = 50;
  }

  const relativeVolume = Number.isFinite(avgVol) && avgVol > 0 ? bar.volume / avgVol : 0;
  const barRange = bar.high - bar.low;
  if (barRange <= 0) {
    return skip("zero_range_bar", bar.ts);
  }

  const adverseWickRatio =
    s1Direction === "LONG"
      ? (bar.high - Math.max(bar.open, bar.close)) / barRange
      : (Math.min(bar.open, bar.close) - bar.low) / barRange;

  const diagnostics: BreakoutEntrySignal["diagnostics"] = {
    priorDonchianUpper: priorUpper,
    priorDonchianLower: priorLower,
    minPriorBbPercentile: minPriorBbPct,
    relativeVolume,
    adverseWickRatio,
    spreadBps: input.spreadBps,
    atr15m,
  };

  // 5. Prior compression check
  if (minPriorBbPct > cfg.maxPriorBbWidthPercentile) {
    return skip(
      `no_prior_compression(minBbPct=${minPriorBbPct.toFixed(1)}>${cfg.maxPriorBbWidthPercentile})`,
      bar.ts,
      diagnostics
    );
  }

  // 6. Donchian N-bar breakout + anti-poke ATR buffer + directional candle body check
  const bodyRatio = Math.abs(bar.close - bar.open) / barRange;
  const minBuf = cfg.breakoutMinBufferAtr * atr15m;
  if (s1Direction === "LONG") {
    if (bar.close <= priorUpper + minBuf || bar.close <= bar.open || bodyRatio < cfg.minBodyToRangeRatio) {
      return skip("no_bullish_donchian_breakout", bar.ts, diagnostics);
    }
  } else {
    if (bar.close >= priorLower - minBuf || bar.close >= bar.open || bodyRatio < cfg.minBodyToRangeRatio) {
      return skip("no_bearish_donchian_breakout", bar.ts, diagnostics);
    }
  }

  // 7. Relative volume >= 1.35x
  if (relativeVolume < cfg.minRelativeVolume) {
    return skip(
      `low_relative_volume(${relativeVolume.toFixed(2)}x<${cfg.minRelativeVolume}x)`,
      bar.ts,
      diagnostics
    );
  }

  // 8. Adverse rejection wick <= 35% (checked before exhaustion spike so wick rejections report cleanly)
  if (adverseWickRatio > cfg.maxAdverseWickRatio) {
    return skip(
      `adverse_wick_too_large(${(adverseWickRatio * 100).toFixed(1)}%>${(cfg.maxAdverseWickRatio * 100).toFixed(0)}%)`,
      bar.ts,
      diagnostics
    );
  }

  if (barRange > cfg.maxBreakoutBarAtrMult * atr15m) {
    return skip("breakout_bar_exhaustion_spike", bar.ts, diagnostics);
  }

  // 9. Risk-first contract sizing, 2.0x leverage cap, and 1.25x rounding guard
  const sizing = sizeBreakoutPosition({
    side: s1Direction,
    entryPrice: bar.close,
    atrPrice: atr15m,
    s1CapitalUsd: input.s1CapitalUsd,
    product: input.product,
    feeModel: input.feeModel,
    config: cfg,
  });

  if (!sizing.ok) {
    return skip(`sizing_rejected:${sizing.reason}`, bar.ts, diagnostics, sizing);
  }

  return {
    action: "ENTER",
    side: s1Direction,
    reason: `s1_breakout_${s1Direction.toLowerCase()}(vol=${relativeVolume.toFixed(2)}x,bbComp=${minPriorBbPct.toFixed(0)}p)`,
    executeOnNextBarOpen: true,
    signalBarTs: bar.ts,
    expectedExecOpenTs: bar.ts + cfg.barIntervalSec,
    exchangeStopRequired: true,
    diagnostics,
    sizing,
  };
}

// ============================================================================
// S1 OPEN POSITION MANAGEMENT (NET BREAK-EVEN, PARTIAL +1.5R, ATR TRAIL, +5R)
// ============================================================================

export interface S1OpenPositionState {
  asset: CryptoAssetSymbol;
  productId: string;
  side: PositionDirection;
  entryPrice: number;
  entryTs: number;
  initialContracts: number;
  remainingContracts: number;
  initialStopPrice: number;
  activeStopPrice: number;
  initialRPrice: number;
  partialTaken: boolean;
  beArmed: boolean;
  trailingArmed: boolean;
  highestPriceSinceEntry: number;
  lowestPriceSinceEntry: number;
  /** Cumulative entry fees allocated to remaining contracts (USD). */
  entryFeeRemainingUsd: number;
  /** Net funding cost paid (>0 means cost paid by position; <0 means funding received). */
  accruedFundingCostUsd: number;
}

export function computeS1NetBreakEvenStop(
  pos: Pick<
    S1OpenPositionState,
    "side" | "entryPrice" | "remainingContracts" | "entryFeeRemainingUsd" | "accruedFundingCostUsd"
  >,
  product: CfmProductSpec,
  feeModel: CoinbaseFeeModel = DEFAULT_COINBASE_FEE_MODEL,
  config?: Partial<CoinbaseBreakoutConfig>
): number {
  const cfg: CoinbaseBreakoutConfig = { ...DEFAULT_COINBASE_BREAKOUT_CONFIG, ...(config || {}) };
  const units = pos.remainingContracts * product.contractSize;
  if (units <= 0) return pos.entryPrice;

  const estExitNotional = units * pos.entryPrice;
  const estExitFeeUsd = computeCoinbaseOrderFeeUsd(estExitNotional, pos.remainingContracts, "taker", feeModel);
  const roundTripFeesUsd = Math.max(0, pos.entryFeeRemainingUsd) + estExitFeeUsd;
  const fundingCostUsd = Math.max(0, pos.accruedFundingCostUsd);
  const slippageBufferUsd = estExitNotional * (Math.max(0, cfg.beSlippageBufferBps) / 10_000);

  const priceOffset = (roundTripFeesUsd + fundingCostUsd + slippageBufferUsd) / units;
  return pos.side === "LONG"
    ? roundPriceUpToTick(pos.entryPrice + priceOffset, product.priceIncrement)
    : roundPriceDownToTick(pos.entryPrice - priceOffset, product.priceIncrement);
}

export type S1ExitReason =
  | "INITIAL_HARD_SL"
  | "NET_BREAK_EVEN"
  | "TRAIL_STOP"
  | "PARTIAL_TP_1_5R"
  | "MAX_R_TARGET";

export interface S1PositionStepResult {
  action: "HOLD" | "UPDATE_STOP" | "PARTIAL_EXIT" | "FULL_EXIT";
  exitReason: S1ExitReason | null;
  exitContracts: number;
  exitPrice: number | null;
  /** True only when full exit was an initial/unprotected SL loss that triggers anti-whipsaw cooldown. */
  triggersSlCooldown: boolean;
  /** Maximum favorable excursion reached so far in initial R units (>= 0). */
  mfeR: number;
  /** Maximum adverse excursion reached so far in initial R units (<= 0). */
  maeR: number;
  updatedPosition: S1OpenPositionState;
}

/**
 * Computes Maximum Favorable Excursion (MFE) and Maximum Adverse Excursion (MAE) in R-multiples
 * from entry price, initial 1R price distance, and observed high/low extremes since entry.
 */
export function computeTradeExcursionsR(params: {
  side: PositionDirection;
  entryPrice: number;
  initialRPrice: number;
  highestSinceEntry: number;
  lowestSinceEntry: number;
}): { mfeR: number; maeR: number } {
  const r = Number(params.initialRPrice);
  const entry = Number(params.entryPrice);
  if (!Number.isFinite(r) || r <= 0 || !Number.isFinite(entry)) {
    return { mfeR: 0, maeR: 0 };
  }
  const hi = Number.isFinite(Number(params.highestSinceEntry)) ? Math.max(entry, Number(params.highestSinceEntry)) : entry;
  const lo = Number.isFinite(Number(params.lowestSinceEntry)) ? Math.min(entry, Number(params.lowestSinceEntry)) : entry;
  const rawMfe = params.side === "LONG" ? (hi - entry) / r : (entry - lo) / r;
  const rawMae = params.side === "LONG" ? (lo - entry) / r : (entry - hi) / r;
  return {
    mfeR: Number(Math.max(0, rawMfe).toFixed(3)),
    maeR: Number(Math.min(0, rawMae).toFixed(3)),
  };
}

/**
 * Evaluates one closed/intrabar step on an active S1 position.
 * Strictly assumes WORST-CASE intrabar execution order:
 *   1. Active Hard/Trail Stop is checked BEFORE any same-bar TP or trailing lift.
 *   2. Full `+5R` cap / Partial `+1.5R` TP checked next.
 *   3. Net Break-Even (`+1.2R`) and ATR Trailing (`2.0x ATR`, tightened on `VOL_SHOCK`) ratcheted for subsequent bars.
 */
export function evaluateBreakoutOpenPositionStep(params: {
  position: S1OpenPositionState;
  bar: CryptoCandle;
  atr15m: number;
  regimeDecision?: Pick<CryptoRegimeDecision, "regime" | "stopAtrTightenMult">;
  product: CfmProductSpec;
  feeModel?: CoinbaseFeeModel;
  config?: Partial<CoinbaseBreakoutConfig>;
}): S1PositionStepResult {
  const cfg: CoinbaseBreakoutConfig = { ...DEFAULT_COINBASE_BREAKOUT_CONFIG, ...(params.config || {}) };
  const feeModel = params.feeModel || DEFAULT_COINBASE_FEE_MODEL;
  const { bar, product } = params;
  const atr = Number.isFinite(params.atr15m) && params.atr15m > 0 ? params.atr15m : params.position.initialRPrice;
  const pos: S1OpenPositionState = { ...params.position };
  const tick = product.priceIncrement;

  // 0. Strict causality guard: never evaluate a closed bar that ended at or before the position opened
  // (prevents pre-entry breakout bar wicks from inflating MFE or prematurely arming BE/Trail).
  if (
    Number.isFinite(bar.ts) &&
    Number.isFinite(pos.entryTs) &&
    pos.entryTs > 0 &&
    bar.ts + cfg.barIntervalSec <= pos.entryTs
  ) {
    const excPre = computeTradeExcursionsR({
      side: pos.side,
      entryPrice: pos.entryPrice,
      initialRPrice: pos.initialRPrice,
      highestSinceEntry: pos.highestPriceSinceEntry,
      lowestSinceEntry: pos.lowestPriceSinceEntry,
    });
    return {
      action: "HOLD",
      exitReason: null,
      exitContracts: 0,
      exitPrice: null,
      triggersSlCooldown: false,
      mfeR: excPre.mfeR,
      maeR: excPre.maeR,
      updatedPosition: pos,
    };
  }

  // 1. WORST-CASE FIRST: Did bar breach the active stop entering this bar?
  const stopHit =
    pos.side === "LONG" ? bar.low <= pos.activeStopPrice : bar.high >= pos.activeStopPrice;

  if (stopHit) {
    // Gap-through realism: if bar opened beyond stop, fill at bar.open, else at activeStopPrice
    const rawStopFill =
      pos.side === "LONG"
        ? Math.min(bar.open, pos.activeStopPrice)
        : Math.max(bar.open, pos.activeStopPrice);
    const exitReason: S1ExitReason = pos.trailingArmed
      ? "TRAIL_STOP"
      : pos.beArmed
        ? "NET_BREAK_EVEN"
        : "INITIAL_HARD_SL";
    const triggersSlCooldown =
      exitReason === "INITIAL_HARD_SL" && !pos.partialTaken;

    const exc = computeTradeExcursionsR({
      side: pos.side,
      entryPrice: pos.entryPrice,
      initialRPrice: pos.initialRPrice,
      highestSinceEntry: Math.max(pos.highestPriceSinceEntry, bar.high),
      lowestSinceEntry: Math.min(pos.lowestPriceSinceEntry, bar.low),
    });

    return {
      action: "FULL_EXIT",
      exitReason,
      exitContracts: pos.remainingContracts,
      exitPrice: rawStopFill,
      triggersSlCooldown,
      mfeR: exc.mfeR,
      maeR: exc.maeR,
      updatedPosition: { ...pos, remainingContracts: 0 },
    };
  }

  // 2. Primary Maker Limit Take Profit (`maxProfitCapR`, default 2.6R — requires strict price cross after SL check!)
  if (cfg.maxProfitCapR > 0) {
    const capPrice =
      pos.side === "LONG"
        ? roundPriceUpToTick(pos.entryPrice + cfg.maxProfitCapR * pos.initialRPrice, tick)
        : roundPriceDownToTick(pos.entryPrice - cfg.maxProfitCapR * pos.initialRPrice, tick);
    const capHit = pos.side === "LONG" ? bar.high > capPrice : bar.low < capPrice;
    if (capHit) {
      const exc = computeTradeExcursionsR({
        side: pos.side,
        entryPrice: pos.entryPrice,
        initialRPrice: pos.initialRPrice,
        highestSinceEntry: Math.max(pos.highestPriceSinceEntry, bar.high),
        lowestSinceEntry: Math.min(pos.lowestPriceSinceEntry, bar.low),
      });
      return {
        action: "FULL_EXIT",
        exitReason: "MAX_R_TARGET",
        exitContracts: pos.remainingContracts,
        exitPrice: capPrice,
        triggersSlCooldown: false,
        mfeR: exc.mfeR,
        maeR: exc.maeR,
        updatedPosition: { ...pos, remainingContracts: 0 },
      };
    }
  }

  let partialEmitted = false;
  let partialContracts = 0;
  let partialPrice: number | null = null;

  // 3. Optional Partial Take Profit (when explicitly enabled and holding >= 2 increments)
  if (cfg.enablePartialTp && !pos.partialTaken && pos.remainingContracts >= product.baseMinSize + product.baseIncrement) {
    const targetPartialPrice =
      pos.side === "LONG"
        ? roundPriceUpToTick(pos.entryPrice + cfg.partialTpTriggerR * pos.initialRPrice, tick)
        : roundPriceDownToTick(pos.entryPrice - cfg.partialTpTriggerR * pos.initialRPrice, tick);
    const partialHit =
      pos.side === "LONG" ? bar.high >= targetPartialPrice : bar.low <= targetPartialPrice;

    if (partialHit) {
      const desiredQty = roundContractsToIncrement(
        pos.remainingContracts * cfg.partialTpFraction,
        product.baseIncrement
      );
      const boundedQty = Math.min(
        normalizePrecision(pos.remainingContracts - product.baseMinSize, product.baseIncrement),
        Math.max(product.baseIncrement, desiredQty)
      );
      if (boundedQty >= product.baseIncrement) {
        const prevRem = pos.remainingContracts;
        pos.remainingContracts = normalizePrecision(prevRem - boundedQty, product.baseIncrement);
        pos.entryFeeRemainingUsd = pos.entryFeeRemainingUsd * (pos.remainingContracts / prevRem);
        pos.partialTaken = true;
        partialEmitted = true;
        partialContracts = boundedQty;
        partialPrice = targetPartialPrice;
      }
    }
  }

  // 4. Update favorable extremes and enforce strict BE (>= netBreakEvenTriggerR) and ATR Trail (>= trailActivationR)
  pos.highestPriceSinceEntry = Math.max(pos.highestPriceSinceEntry, bar.high);
  pos.lowestPriceSinceEntry = Math.min(pos.lowestPriceSinceEntry, bar.low);

  const favorableExcursionPrice =
    pos.side === "LONG"
      ? pos.highestPriceSinceEntry - pos.entryPrice
      : pos.entryPrice - pos.lowestPriceSinceEntry;
  const favorableR = pos.initialRPrice > 0 ? favorableExcursionPrice / pos.initialRPrice : 0;

  let nextStop = pos.activeStopPrice;
  const tightenMult =
    params.regimeDecision && Number.isFinite(params.regimeDecision.stopAtrTightenMult)
      ? Math.max(0.3, params.regimeDecision.stopAtrTightenMult)
      : 1.0;

  const effectiveBeTriggerR = Math.max(0.3, Number(cfg.netBreakEvenTriggerR) || 1.25);
  const effectiveTrailTriggerR = Math.max(effectiveBeTriggerR, Number(cfg.trailActivationR) || 1.55);
  const prevStop = pos.activeStopPrice;
  let trailCandidateRaisedStop = false;

  if (favorableR >= effectiveBeTriggerR || pos.beArmed) {
    const netBeStop = computeS1NetBreakEvenStop(pos, product, feeModel, cfg);
    pos.beArmed = true;
    nextStop = pos.side === "LONG" ? Math.max(nextStop, netBeStop) : Math.min(nextStop, netBeStop);

    // Strictly enforce trail activation ONLY once excursion reaches >= effectiveTrailTriggerR (never lowered by partialTaken!)
    if (favorableR >= effectiveTrailTriggerR || pos.trailingArmed) {
      const trailDist = cfg.trailAtrMult * tightenMult * atr;
      const rawTrailStop =
        pos.side === "LONG"
          ? roundPriceDownToTick(pos.highestPriceSinceEntry - trailDist, tick)
          : roundPriceUpToTick(pos.lowestPriceSinceEntry + trailDist, tick);

      if (
        (pos.side === "LONG" && rawTrailStop > nextStop) ||
        (pos.side === "SHORT" && rawTrailStop < nextStop)
      ) {
        nextStop = rawTrailStop;
        trailCandidateRaisedStop = true;
      }
    }
  } else if (params.regimeDecision?.regime === "VOL_SHOCK" && tightenMult < 1.0) {
    // Risk-first VOL_SHOCK protection before +BE: tighten initial stop monotonically without ever arming BE or Trail
    const shockDist = cfg.initialStopAtrMult * tightenMult * atr;
    const rawShockStop =
      pos.side === "LONG"
        ? roundPriceDownToTick(Math.max(pos.entryPrice, pos.highestPriceSinceEntry) - shockDist, tick)
        : roundPriceUpToTick(Math.min(pos.entryPrice, pos.lowestPriceSinceEntry) + shockDist, tick);
    // Keep VOL_SHOCK stop strictly on the loss side of entry so it can never masquerade as BE/Trail
    const cappedShockStop =
      pos.side === "LONG"
        ? Math.min(roundPriceDownToTick(pos.entryPrice - tick, tick), rawShockStop)
        : Math.max(roundPriceUpToTick(pos.entryPrice + tick, tick), rawShockStop);
    nextStop = pos.side === "LONG" ? Math.max(nextStop, cappedShockStop) : Math.min(nextStop, cappedShockStop);
  }

  // Never place active stop across bar.close on a passive ratchet if bar hasn't exited
  if (pos.side === "LONG" && nextStop >= bar.close) {
    nextStop = Math.max(prevStop, roundPriceDownToTick(bar.close - tick, tick));
  } else if (pos.side === "SHORT" && nextStop <= bar.close) {
    nextStop = Math.min(prevStop, roundPriceUpToTick(bar.close + tick, tick));
  }

  // Only latch `trailingArmed` if excursion truly reached `>= effectiveTrailTriggerR` AND stop actually ratcheted past Net BE
  if (trailCandidateRaisedStop && favorableR >= effectiveTrailTriggerR) {
    const netBeRef = computeS1NetBreakEvenStop(pos, product, feeModel, cfg);
    const aboveBe =
      pos.side === "LONG" ? nextStop > netBeRef + tick * 0.25 : nextStop < netBeRef - tick * 0.25;
    if (aboveBe) {
      pos.trailingArmed = true;
    }
  }

  const stopMoved = Math.abs(nextStop - prevStop) >= tick * 0.5;
  pos.activeStopPrice = nextStop;

  const excNow = computeTradeExcursionsR({
    side: pos.side,
    entryPrice: pos.entryPrice,
    initialRPrice: pos.initialRPrice,
    highestSinceEntry: pos.highestPriceSinceEntry,
    lowestSinceEntry: pos.lowestPriceSinceEntry,
  });

  if (partialEmitted) {
    return {
      action: "PARTIAL_EXIT",
      exitReason: "PARTIAL_TP_1_5R",
      exitContracts: partialContracts,
      exitPrice: partialPrice,
      triggersSlCooldown: false,
      mfeR: excNow.mfeR,
      maeR: excNow.maeR,
      updatedPosition: pos,
    };
  }

  return {
    action: stopMoved ? "UPDATE_STOP" : "HOLD",
    exitReason: null,
    exitContracts: 0,
    exitPrice: null,
    triggersSlCooldown: false,
    mfeR: excNow.mfeR,
    maeR: excNow.maeR,
    updatedPosition: pos,
  };
}
