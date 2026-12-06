import {
  DEFAULT_CRYPTO_REGIME_CONFIG,
  evaluateCryptoLiquiditySession,
  evaluateCryptoRegimeSeries,
  type CryptoRegimeConfig,
  type CryptoRegimeDecision,
  type CryptoSessionFilterConfig,
} from "./cryptoRegimeEngine.js";
import { resample1hTo4hUtc, type CryptoCandle } from "./cryptoIndicators.js";
import {
  buildS1PrecomputedSeries,
  computeCoinbaseOrderFeeUsd,
  DEFAULT_CFM_PRODUCT_SPECS,
  DEFAULT_COINBASE_BREAKOUT_CONFIG,
  DEFAULT_COINBASE_FEE_MODEL,
  evaluateBreakoutEntryAtBarClose,
  evaluateBreakoutOpenPositionStep,
  roundPriceDownToTick,
  roundPriceUpToTick,
  sizeBreakoutPosition,
  type CfmProductSpec,
  type CoinbaseBreakoutConfig,
  type CoinbaseFeeModel,
  type CryptoAssetSymbol,
  type PositionDirection,
  type S1OpenPositionState,
  type S1PrecomputedSeries,
} from "./coinbaseBreakoutStrategy.js";
import {
  buildS2PrecomputedSeries,
  DEFAULT_COINBASE_RANGE_MAKER_CONFIG,
  evaluateRangeMakerOpenPositionStep,
  evaluateRangeMakerQuotes,
  type CoinbaseRangeMakerConfig,
  type S2LayerOrderPlan,
  type S2OpenPositionState,
  type S2PrecomputedSeries,
} from "./coinbaseRangeMakerStrategy.js";
import { getChicagoWeekBoundary } from "./portfolioRiskSupervisor.js";
import type { BasisOverlapReport, CandleDataSource } from "./coinbaseClient.js";

// ============================================================================
// DETERMINISTIC SEEDED PRNG (`mulberry32`) FOR BOOTSTRAP CI & RANDOM BENCHMARK
// ============================================================================

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// BACKTEST INPUTS, CONFIG & VALIDATION GATE TYPES
// ============================================================================

export interface AssetBacktestInputData {
  asset: CryptoAssetSymbol;
  product: CfmProductSpec;
  dataSource: CandleDataSource;
  basisOverlap?: BasisOverlapReport | null;
  candles15m: CryptoCandle[];
  candles1h: CryptoCandle[];
  /** Optional historical hourly funding map (`epochHourSec -> decimalRate`). Falls back to `assumedHourlyFundingRate`. */
  hourlyFundingByEpochSec?: Record<number, number>;
}

export interface BacktestValidationThresholds {
  minProfitFactor: number;
  minExpectancyR: number;
  minOosTrades: number;
  maxDrawdownPct: number;
}

export const DEFAULT_BACKTEST_VALIDATION_THRESHOLDS: Readonly<BacktestValidationThresholds> = {
  minProfitFactor: 1.2,
  minExpectancyR: 0.1,
  minOosTrades: 20,
  maxDrawdownPct: 10.0,
};

export interface CoinbaseBacktestConfig {
  totalPortfolioCapitalUsd: number;
  s1AllocationPct: number;
  s2AllocationPct: number;
  /** Fraction `[0.5..0.85]` of timeline assigned to In-Sample; remainder `1 - inSampleFraction` is evaluated ONCE as OOS (default: 0.70). */
  inSampleFraction: number;
  feeModel: CoinbaseFeeModel;
  /** Assumed book half-spread / market order slippage in bps (default: 3.0). */
  marketSlippageBps: number;
  /** Assumed stop-order slippage in bps (default: 4.0). */
  stopSlippageBps: number;
  /** Assumed live spread in bps fed into S1/S2 spread filters (default: 3.5). */
  simulatedBookSpreadBps: number;
  /** Additional ticks beyond limit price required to consider a `post_only` maker order filled (queue penalty, default: 1). */
  makerQueuePenetrationTicks: number;
  /** Adverse selection penalty in bps applied against simulated maker fills (default: 1.5). */
  makerAdverseSelectionBps: number;
  /** Conservative hourly funding rate when historical funding is unavailable (`+0.00001` = `+0.001%/hour` = `~8.76% APR`, LONG pays). */
  assumedHourlyFundingRate: number;
  /** Number of parameter combinations tested before freezing OOS (default: 1 — zero curve-fitting). */
  parameterCombinationsTested: number;
  bootstrapIterations: number;
  randomSeed: number;
  regimeConfig?: Partial<CryptoRegimeConfig>;
  sessionFilter?: Partial<CryptoSessionFilterConfig>;
  s1Config?: Partial<CoinbaseBreakoutConfig>;
  s2Config?: Partial<CoinbaseRangeMakerConfig>;
  validationThresholds?: Partial<BacktestValidationThresholds>;
}

export const DEFAULT_COINBASE_BACKTEST_CONFIG: Readonly<CoinbaseBacktestConfig> = {
  totalPortfolioCapitalUsd: 7_000,
  s1AllocationPct: 45,
  s2AllocationPct: 30,
  inSampleFraction: 0.7,
  feeModel: { ...DEFAULT_COINBASE_FEE_MODEL },
  marketSlippageBps: 3.0,
  stopSlippageBps: 4.0,
  simulatedBookSpreadBps: 3.5,
  makerQueuePenetrationTicks: 1,
  makerAdverseSelectionBps: 1.5,
  assumedHourlyFundingRate: 0.00001,
  parameterCombinationsTested: 1,
  bootstrapIterations: 1_000,
  randomSeed: 20261205,
};

export interface SimulatedTradeRecord {
  system: "S1" | "S2";
  asset: CryptoAssetSymbol;
  side: PositionDirection;
  entryTs: number;
  exitTs: number;
  entryPrice: number;
  exitPrice: number;
  contracts: number;
  initialRiskUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  fundingCostUsd: number;
  slippageUsd: number;
  netPnlUsd: number;
  realizedR: number;
  exitReason: string;
}

export interface DailyEquityPoint {
  dayUtc: string;
  tsSec: number;
  equityUsd: number;
  drawdownUsd: number;
  drawdownPct: number;
}

export interface BacktestWindowMetrics {
  initialCapitalUsd: number;
  finalEquityUsd: number;
  netPnlUsd: number;
  netPnlPct: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  profitFactor: number;
  profitFactorCapped: boolean;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  winRatePct: number;
  expectancyR: number;
  expectancyRBootstrap95Ci: [number, number];
  sharpeAnnualized: number;
  sortinoAnnualized: number;
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  totalFeesUsd: number;
  totalFundingCostUsd: number;
  totalSlippageUsd: number;
  dailyEquityCurve: DailyEquityPoint[];
  byAsset: Record<
    CryptoAssetSymbol,
    {
      tradesCount: number;
      netPnlUsd: number;
      winRatePct: number;
      profitFactor: number;
      expectancyR: number;
    }
  >;
}

export interface SystemValidationVerdict {
  passed: boolean;
  statusLabel: "VALIDADO" | "NO VALIDADO";
  failedReasons: string[];
  thresholds: BacktestValidationThresholds;
}

export interface SystemWalkForwardReport {
  system: "S1" | "S2" | "COMBINED";
  allocatedCapitalUsd: number;
  fullWindow: BacktestWindowMetrics;
  inSample: BacktestWindowMetrics;
  outOfSample: BacktestWindowMetrics;
  validationGate: SystemValidationVerdict;
  sampleTradesTail: SimulatedTradeRecord[];
}

export interface BenchmarkSummary {
  name: string;
  initialCapitalUsd: number;
  netPnlUsd: number;
  netPnlPct: number;
  maxDrawdownPct: number;
  sharpeAnnualized: number;
  tradesCount: number;
  profitFactor: number;
  expectancyR: number;
}

export interface CoinbaseBacktestResult {
  generatedAtIso: string;
  rangeStartIso: string;
  rangeEndIso: string;
  daysCovered: number;
  splitBoundaryIso: string;
  parameterCombinationsTested: number;
  fundingSource: "exchange_historical" | "assumed_conservative";
  assumedHourlyFundingRate: number;
  assetsMetadata: Record<
    CryptoAssetSymbol,
    {
      productId: string;
      dataSource: CandleDataSource;
      bars15m: number;
      bars1h: number;
      bars4h: number;
      basisOverlap: BasisOverlapReport | null;
    }
  >;
  systems: {
    S1: SystemWalkForwardReport;
    S2: SystemWalkForwardReport;
    COMBINED: SystemWalkForwardReport;
  };
  benchmarks: {
    buyAndHoldBasket: BenchmarkSummary;
    randomEntrySameExits: BenchmarkSummary;
  };
  limitationsNotes: string[];
}

// ============================================================================
// METRIC COMPUTATION HELPERS (SHARPE/SORTINO x SQRT(365), BOOTSTRAP CI, INTRABAR DD)
// ============================================================================

export function computeBootstrapExpectancyCi(
  rMultiples: ReadonlyArray<number>,
  iterations = 1_000,
  seed = 20261205
): [number, number] {
  const n = rMultiples.length;
  if (n === 0) return [0, 0];
  if (n === 1) return [Number(rMultiples[0].toFixed(4)), Number(rMultiples[0].toFixed(4))];

  const rng = mulberry32(seed);
  const means = new Float64Array(Math.max(50, iterations));
  for (let b = 0; b < means.length; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      sum += rMultiples[idx];
    }
    means[b] = sum / n;
  }
  means.sort();
  const loIdx = Math.floor(means.length * 0.025);
  const hiIdx = Math.min(means.length - 1, Math.floor(means.length * 0.975));
  return [Number(means[loIdx].toFixed(4)), Number(means[hiIdx].toFixed(4))];
}

function computeSharpeAndSortino365(dailyEquities: ReadonlyArray<DailyEquityPoint>, initialCapitalUsd: number): {
  sharpeAnnualized: number;
  sortinoAnnualized: number;
} {
  if (dailyEquities.length < 2 || initialCapitalUsd <= 0) {
    return { sharpeAnnualized: 0, sortinoAnnualized: 0 };
  }
  const rets: number[] = [];
  let prevEq = initialCapitalUsd;
  for (let i = 0; i < dailyEquities.length; i++) {
    const curEq = dailyEquities[i].equityUsd;
    if (prevEq > 0) {
      rets.push((curEq - prevEq) / prevEq);
    }
    prevEq = curEq;
  }
  if (rets.length < 2) {
    return { sharpeAnnualized: 0, sortinoAnnualized: 0 };
  }

  const n = rets.length;
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  let varSum = 0;
  let downsideSqSum = 0;
  for (let i = 0; i < n; i++) {
    const diff = rets[i] - mean;
    varSum += diff * diff;
    if (rets[i] < 0) {
      downsideSqSum += rets[i] * rets[i];
    }
  }
  const std = Math.sqrt(varSum / n);
  const downsideDev = Math.sqrt(downsideSqSum / n);
  const annFactor = Math.sqrt(365);

  const sharpe = std > 1e-10 ? (mean / std) * annFactor : 0;
  const sortino = downsideDev > 1e-10 ? (mean / downsideDev) * annFactor : mean > 0 ? 99.99 : 0;

  return {
    sharpeAnnualized: Number(sharpe.toFixed(3)),
    sortinoAnnualized: Number(Math.min(99.99, Math.max(-99.99, sortino)).toFixed(3)),
  };
}

function summarizeTradesAndEquity(params: {
  initialCapitalUsd: number;
  trades: ReadonlyArray<SimulatedTradeRecord>;
  barMarks: ReadonlyArray<{ tsSec: number; closedEquityDeltaUsd: number; worstUnrealizedUsd: number; closeUnrealizedUsd: number }>;
  bootstrapIterations: number;
  seed: number;
}): BacktestWindowMetrics {
  const { initialCapitalUsd, trades, barMarks } = params;

  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let winsCount = 0;
  let lossesCount = 0;
  let totalFeesUsd = 0;
  let totalFundingCostUsd = 0;
  let totalSlippageUsd = 0;
  const rList: number[] = [];

  const assetAccum: Record<CryptoAssetSymbol, { n: number; wins: number; gp: number; gl: number; net: number; rSum: number }> = {
    BTC: { n: 0, wins: 0, gp: 0, gl: 0, net: 0, rSum: 0 },
    ETH: { n: 0, wins: 0, gp: 0, gl: 0, net: 0, rSum: 0 },
    SOL: { n: 0, wins: 0, gp: 0, gl: 0, net: 0, rSum: 0 },
  };

  for (const tr of trades) {
    totalFeesUsd += tr.feesUsd;
    totalFundingCostUsd += tr.fundingCostUsd;
    totalSlippageUsd += tr.slippageUsd;
    rList.push(tr.realizedR);

    const a = assetAccum[tr.asset];
    a.n++;
    a.net += tr.netPnlUsd;
    a.rSum += tr.realizedR;

    if (tr.netPnlUsd > 0) {
      winsCount++;
      grossProfitUsd += tr.netPnlUsd;
      a.wins++;
      a.gp += tr.netPnlUsd;
    } else if (tr.netPnlUsd < 0) {
      lossesCount++;
      grossLossUsd += Math.abs(tr.netPnlUsd);
      a.gl += Math.abs(tr.netPnlUsd);
    }
  }

  const tradesCount = trades.length;
  const winRatePct = tradesCount > 0 ? (winsCount / tradesCount) * 100 : 0;
  const profitFactorCapped = grossLossUsd <= 1e-9 && grossProfitUsd > 0;
  const profitFactor =
    grossLossUsd > 1e-9 ? grossProfitUsd / grossLossUsd : grossProfitUsd > 0 ? 99.99 : 0;
  const expectancyR = tradesCount > 0 ? rList.reduce((x, y) => x + y, 0) / tradesCount : 0;
  const expectancyCi = computeBootstrapExpectancyCi(rList, params.bootstrapIterations, params.seed);

  // Intrabar Max Drawdown & Daily Mark-to-Market Equity Curve
  let peakEquity = initialCapitalUsd;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  const dailyMap = new Map<string, DailyEquityPoint>();

  for (let i = 0; i < barMarks.length; i++) {
    const bm = barMarks[i];
    const closeEq = initialCapitalUsd + bm.closedEquityDeltaUsd + bm.closeUnrealizedUsd;
    const worstIntrabarEq = initialCapitalUsd + bm.closedEquityDeltaUsd + bm.worstUnrealizedUsd;

    if (closeEq > peakEquity) peakEquity = closeEq;
    const ddUsd = Math.max(0, peakEquity - Math.min(closeEq, worstIntrabarEq));
    const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
    if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    const dayUtc = new Date(bm.tsSec * 1000).toISOString().slice(0, 10);
    dailyMap.set(dayUtc, {
      dayUtc,
      tsSec: bm.tsSec,
      equityUsd: Number(closeEq.toFixed(2)),
      drawdownUsd: Number(ddUsd.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });
  }

  const dailyEquityCurve = Array.from(dailyMap.values()).sort((a, b) => a.tsSec - b.tsSec);
  const netPnlUsd = trades.reduce((acc, t) => acc + t.netPnlUsd, 0) +
    (barMarks.length > 0 ? barMarks[barMarks.length - 1].closeUnrealizedUsd : 0);
  const finalEquityUsd = initialCapitalUsd + netPnlUsd;
  const { sharpeAnnualized, sortinoAnnualized } = computeSharpeAndSortino365(
    dailyEquityCurve,
    initialCapitalUsd
  );

  const byAsset = {} as BacktestWindowMetrics["byAsset"];
  for (const asset of ["BTC", "ETH", "SOL"] as const) {
    const a = assetAccum[asset];
    byAsset[asset] = {
      tradesCount: a.n,
      netPnlUsd: Number(a.net.toFixed(2)),
      winRatePct: Number((a.n > 0 ? (a.wins / a.n) * 100 : 0).toFixed(2)),
      profitFactor: Number((a.gl > 1e-9 ? a.gp / a.gl : a.gp > 0 ? 99.99 : 0).toFixed(3)),
      expectancyR: Number((a.n > 0 ? a.rSum / a.n : 0).toFixed(4)),
    };
  }

  return {
    initialCapitalUsd: Number(initialCapitalUsd.toFixed(2)),
    finalEquityUsd: Number(finalEquityUsd.toFixed(2)),
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
    netPnlPct: Number(((netPnlUsd / Math.max(1, initialCapitalUsd)) * 100).toFixed(2)),
    grossProfitUsd: Number(grossProfitUsd.toFixed(2)),
    grossLossUsd: Number(grossLossUsd.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(3)),
    profitFactorCapped,
    tradesCount,
    winsCount,
    lossesCount,
    winRatePct: Number(winRatePct.toFixed(2)),
    expectancyR: Number(expectancyR.toFixed(4)),
    expectancyRBootstrap95Ci: expectancyCi,
    sharpeAnnualized,
    sortinoAnnualized,
    maxDrawdownUsd: Number(maxDrawdownUsd.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    totalFeesUsd: Number(totalFeesUsd.toFixed(2)),
    totalFundingCostUsd: Number(totalFundingCostUsd.toFixed(2)),
    totalSlippageUsd: Number(totalSlippageUsd.toFixed(2)),
    dailyEquityCurve,
    byAsset,
  };
}

export function evaluateOosValidationGate(
  oos: BacktestWindowMetrics,
  rawThresholds?: Partial<BacktestValidationThresholds>
): SystemValidationVerdict {
  const th: BacktestValidationThresholds = {
    ...DEFAULT_BACKTEST_VALIDATION_THRESHOLDS,
    ...(rawThresholds || {}),
  };
  const failedReasons: string[] = [];

  if (oos.tradesCount < th.minOosTrades) {
    failedReasons.push(`Muestra OOS insuficiente (${oos.tradesCount} < ${th.minOosTrades} trades)`);
  }
  if (oos.profitFactor < th.minProfitFactor) {
    failedReasons.push(`Profit Factor OOS bajo (${oos.profitFactor.toFixed(2)} < ${th.minProfitFactor.toFixed(2)})`);
  }
  if (oos.expectancyR < th.minExpectancyR) {
    failedReasons.push(`Expectativa OOS baja (${oos.expectancyR.toFixed(3)}R < +${th.minExpectancyR.toFixed(2)}R)`);
  }
  if (oos.maxDrawdownPct > th.maxDrawdownPct) {
    failedReasons.push(`Max Drawdown OOS excedido (${oos.maxDrawdownPct.toFixed(2)}% > ${th.maxDrawdownPct.toFixed(2)}%)`);
  }

  const passed = failedReasons.length === 0;
  return {
    passed,
    statusLabel: passed ? "VALIDADO" : "NO VALIDADO",
    failedReasons,
    thresholds: th,
  };
}

// ============================================================================
// CORE BAR-BY-BAR ENGINE (S1, S2, COMBINED)
// ============================================================================

interface PendingS1Signal {
  side: PositionDirection;
  signalBarTs: number;
  atrPrice: number;
}

interface SimS1Position {
  state: S1OpenPositionState;
  fullInitialRiskUsd: number;
  realizedPartialGrossPnlUsd: number;
  realizedPartialFeesUsd: number;
  realizedPartialNetPnlUsd: number;
  totalSlippagePaidUsd: number;
}

interface SimS2Position {
  state: S2OpenPositionState;
  initialRiskUsd: number;
  totalSlippagePaidUsd: number;
}

interface PreparedAssetContext {
  asset: CryptoAssetSymbol;
  product: CfmProductSpec;
  candles15m: CryptoCandle[];
  indexByTs: Map<number, number>;
  regimes15m: CryptoRegimeDecision[];
  s1Series: S1PrecomputedSeries;
  s2Series: S2PrecomputedSeries;
  hourlyFundingByEpochSec?: Record<number, number>;
}

function runSystemSimulationOnTimeline(params: {
  mode: "S1" | "S2" | "COMBINED";
  contexts: PreparedAssetContext[];
  timeline15m: number[];
  startIdx: number;
  endIdxExclusive: number;
  cfg: CoinbaseBacktestConfig;
  onProgress?: (pct: number) => void;
}): {
  initialCapitalUsd: number;
  trades: SimulatedTradeRecord[];
  barMarks: Array<{ tsSec: number; closedEquityDeltaUsd: number; worstUnrealizedUsd: number; closeUnrealizedUsd: number }>;
} {
  const { mode, contexts, timeline15m, startIdx, endIdxExclusive, cfg } = params;
  const s1CapitalBase = (cfg.totalPortfolioCapitalUsd * cfg.s1AllocationPct) / 100;
  const s2CapitalBase = (cfg.totalPortfolioCapitalUsd * cfg.s2AllocationPct) / 100;
  const initialCapitalUsd =
    mode === "S1" ? s1CapitalBase : mode === "S2" ? s2CapitalBase : s1CapitalBase + s2CapitalBase;

  const s1Cfg: CoinbaseBreakoutConfig = {
    ...DEFAULT_COINBASE_BREAKOUT_CONFIG,
    ...(cfg.s1Config || {}),
    sessionFilter: cfg.s1Config?.sessionFilter ?? cfg.sessionFilter,
  };
  const s2Cfg: CoinbaseRangeMakerConfig = {
    ...DEFAULT_COINBASE_RANGE_MAKER_CONFIG,
    ...(cfg.s2Config || {}),
    sessionFilter: cfg.s2Config?.sessionFilter ?? cfg.sessionFilter,
  };

  const pendingS1 = new Map<CryptoAssetSymbol, PendingS1Signal>();
  const pendingS2Layers = new Map<CryptoAssetSymbol, S2LayerOrderPlan[]>();
  const openS1 = new Map<CryptoAssetSymbol, SimS1Position>();
  const openS2 = new Map<CryptoAssetSymbol, SimS2Position>();
  const lastSlBarTsS1 = new Map<CryptoAssetSymbol, number>();

  const trades: SimulatedTradeRecord[] = [];
  const barMarks: Array<{ tsSec: number; closedEquityDeltaUsd: number; worstUnrealizedUsd: number; closeUnrealizedUsd: number }> = [];

  let closedPnlDeltaUsd = 0;
  let curChicagoDay = "";
  let dayStartClosedPnl = 0;
  let dailyKillSwitchLatchedDay = "";

  const maxDirectionalUsd = cfg.totalPortfolioCapitalUsd * 0.65;
  const dailyLossCapUsd = cfg.totalPortfolioCapitalUsd * 0.03;

  const currentSignedExposureUsd = (): number => {
    let net = 0;
    for (const [asset, p] of openS1.entries()) {
      const ctx = contexts.find((c) => c.asset === asset)!;
      const notional = p.state.remainingContracts * ctx.product.contractSize * p.state.entryPrice;
      net += (p.state.side === "LONG" ? 1 : -1) * notional;
    }
    for (const [asset, p] of openS2.entries()) {
      const ctx = contexts.find((c) => c.asset === asset)!;
      const notional = p.state.contracts * ctx.product.contractSize * p.state.avgEntryPrice;
      net += (p.state.side === "LONG" ? 1 : -1) * notional;
    }
    return net;
  };

  const totalSteps = Math.max(1, endIdxExclusive - startIdx);

  for (let tIdx = startIdx; tIdx < endIdxExclusive; tIdx++) {
    const barOpenTs = timeline15m[tIdx];
    const barCloseTs = barOpenTs + 900;

    if (params.onProgress && (tIdx - startIdx) % 500 === 0) {
      params.onProgress(((tIdx - startIdx) / totalSteps) * 100);
    }

    // Chicago daily `-3%` reset check in COMBINED mode
    const chicagoBound = getChicagoWeekBoundary(barOpenTs * 1000);
    if (chicagoBound.dayKey !== curChicagoDay) {
      curChicagoDay = chicagoBound.dayKey;
      dayStartClosedPnl = closedPnlDeltaUsd;
    }

    const entriesBlockedByDailyStop =
      mode === "COMBINED" && dailyKillSwitchLatchedDay === curChicagoDay;

    // ------------------------------------------------------------------------
    // PHASE A: OPEN OF BAR `tIdx` -> Execute pending S1 market entries from `tIdx - 1`
    // ------------------------------------------------------------------------
    if (mode === "S1" || mode === "COMBINED") {
      for (const ctx of contexts) {
        const pending = pendingS1.get(ctx.asset);
        if (!pending) continue;
        pendingS1.delete(ctx.asset);

        if (entriesBlockedByDailyStop) continue;
        if (openS1.has(ctx.asset) || openS2.has(ctx.asset)) continue;

        const cIdx = ctx.indexByTs.get(barOpenTs);
        if (cIdx === undefined) continue;
        const bar = ctx.candles15m[cIdx];

        const slipMult =
          pending.side === "LONG"
            ? 1 + cfg.marketSlippageBps / 10_000
            : 1 - cfg.marketSlippageBps / 10_000;
        const rawEntryPx = bar.open * slipMult;
        const execEntryPx =
          pending.side === "LONG"
            ? roundPriceUpToTick(rawEntryPx, ctx.product.priceIncrement)
            : roundPriceDownToTick(rawEntryPx, ctx.product.priceIncrement);
        const entrySlipUsd =
          Math.abs(execEntryPx - bar.open) * ctx.product.contractSize;

        const sizing = sizeBreakoutPosition({
          side: pending.side,
          entryPrice: execEntryPx,
          atrPrice: pending.atrPrice,
          s1CapitalUsd: s1CapitalBase,
          product: ctx.product,
          feeModel: cfg.feeModel,
          config: s1Cfg,
        });
        if (!sizing.ok) continue;

        if (mode === "COMBINED") {
          const curNet = currentSignedExposureUsd();
          const nextNet = curNet + (pending.side === "LONG" ? 1 : -1) * sizing.notionalUsd;
          if (Math.abs(nextNet) > maxDirectionalUsd && Math.abs(nextNet) > Math.abs(curNet)) {
            continue;
          }
        }

        const entryFeeUsd = computeCoinbaseOrderFeeUsd(
          sizing.notionalUsd,
          sizing.contracts,
          "taker",
          cfg.feeModel
        );

        openS1.set(ctx.asset, {
          state: {
            asset: ctx.asset,
            productId: ctx.product.productId,
            side: pending.side,
            entryPrice: execEntryPx,
            entryTs: barOpenTs,
            initialContracts: sizing.contracts,
            remainingContracts: sizing.contracts,
            initialStopPrice: sizing.initialStopPrice,
            activeStopPrice: sizing.initialStopPrice,
            initialRPrice: sizing.initialRPrice,
            partialTaken: false,
            beArmed: false,
            trailingArmed: false,
            highestPriceSinceEntry: execEntryPx,
            lowestPriceSinceEntry: execEntryPx,
            entryFeeRemainingUsd: entryFeeUsd,
            accruedFundingCostUsd: 0,
          },
          fullInitialRiskUsd: sizing.actualRiskUsd,
          realizedPartialGrossPnlUsd: 0,
          realizedPartialFeesUsd: 0,
          realizedPartialNetPnlUsd: 0,
          totalSlippagePaidUsd: entrySlipUsd * sizing.contracts,
        });
      }
    }

    // ------------------------------------------------------------------------
    // PHASE B: HOURLY FUNDING AT INTEGER UTC HOURS (`barOpenTs % 3600 === 0`)
    // ------------------------------------------------------------------------
    if (barOpenTs % 3600 === 0) {
      for (const ctx of contexts) {
        const cIdx = ctx.indexByTs.get(barOpenTs);
        if (cIdx === undefined) continue;
        const markPx = ctx.candles15m[cIdx].open;
        const rate =
          ctx.hourlyFundingByEpochSec?.[barOpenTs] !== undefined
            ? ctx.hourlyFundingByEpochSec[barOpenTs]
            : cfg.assumedHourlyFundingRate;

        const p1 = openS1.get(ctx.asset);
        if (p1 && p1.state.entryTs < barOpenTs) {
          const notional = p1.state.remainingContracts * ctx.product.contractSize * markPx;
          // LONG pays when rate > 0; SHORT pays when rate < 0 (receives when rate > 0)
          p1.state.accruedFundingCostUsd += notional * rate * (p1.state.side === "LONG" ? 1 : -1);
        }

        const p2 = openS2.get(ctx.asset);
        if (p2 && p2.state.entryTs < barOpenTs) {
          const notional = p2.state.contracts * ctx.product.contractSize * markPx;
          p2.state.accruedFundingCostUsd += notional * rate * (p2.state.side === "LONG" ? 1 : -1);
        }
      }
    }

    // ------------------------------------------------------------------------
    // PHASE C: INTRABAR RESTING S2 MAKER ENTRY FILLS & OPEN POSITION EXITS
    // ------------------------------------------------------------------------
    for (const ctx of contexts) {
      const cIdx = ctx.indexByTs.get(barOpenTs);
      if (cIdx === undefined) continue;
      const bar = ctx.candles15m[cIdx];
      const regimeAtClose = ctx.regimes15m[cIdx];
      const tick = ctx.product.priceIncrement;

      // C1. Resting S2 `post_only` maker fills (ONLY if liquid session AND price strictly crosses limit + queue ticks!)
      const restingLayers = pendingS2Layers.get(ctx.asset);
      const barSessionOk = evaluateCryptoLiquiditySession(barOpenTs, s2Cfg.sessionFilter).allowed;
      if (!barSessionOk && restingLayers) {
        pendingS2Layers.delete(ctx.asset);
      }
      if (barSessionOk && restingLayers && restingLayers.length > 0 && !openS1.has(ctx.asset) && !entriesBlockedByDailyStop) {
        const queueDist = cfg.makerQueuePenetrationTicks * tick;
        const remainingLayers: S2LayerOrderPlan[] = [];

        for (const layer of restingLayers) {
          const crossed =
            layer.side === "LONG"
              ? bar.low < layer.limitPrice - queueDist + 1e-9
              : bar.high > layer.limitPrice + queueDist - 1e-9;

          if (!crossed) {
            remainingLayers.push(layer);
            continue;
          }

          if (mode === "COMBINED") {
            const curNet = currentSignedExposureUsd();
            const nextNet = curNet + (layer.side === "LONG" ? 1 : -1) * layer.notionalUsd;
            if (Math.abs(nextNet) > maxDirectionalUsd && Math.abs(nextNet) > Math.abs(curNet)) {
              continue;
            }
          }

          const advSlipUsd = layer.notionalUsd * (Math.max(0, cfg.makerAdverseSelectionBps) / 10_000);
          const makerFeeUsd = computeCoinbaseOrderFeeUsd(
            layer.notionalUsd,
            layer.contracts,
            "maker",
            cfg.feeModel
          );

          const existingS2 = openS2.get(ctx.asset);
          if (!existingS2) {
            openS2.set(ctx.asset, {
              state: {
                asset: ctx.asset,
                productId: ctx.product.productId,
                side: layer.side,
                avgEntryPrice: layer.limitPrice,
                entryTs: barOpenTs,
                contracts: layer.contracts,
                filledLayers: 1,
                tpLimitPrice: layer.tpLimitPrice,
                activeHardStopPrice: layer.hardStopPrice,
                barsHeld15m: 0,
                entryFeesPaidUsd: makerFeeUsd,
                accruedFundingCostUsd: 0,
              },
              initialRiskUsd: layer.actualRiskUsd,
              totalSlippagePaidUsd: advSlipUsd,
            });
          } else if (existingS2.state.side === layer.side) {
            const totContracts = existingS2.state.contracts + layer.contracts;
            const newAvg =
              (existingS2.state.avgEntryPrice * existingS2.state.contracts +
                layer.limitPrice * layer.contracts) /
              totContracts;
            existingS2.state.avgEntryPrice = newAvg;
            existingS2.state.contracts = totContracts;
            existingS2.state.filledLayers += 1;
            existingS2.state.entryFeesPaidUsd += makerFeeUsd;
            existingS2.state.activeHardStopPrice =
              layer.side === "LONG"
                ? Math.min(existingS2.state.activeHardStopPrice, layer.hardStopPrice)
                : Math.max(existingS2.state.activeHardStopPrice, layer.hardStopPrice);
            existingS2.initialRiskUsd += layer.actualRiskUsd;
            existingS2.totalSlippagePaidUsd += advSlipUsd;
          }
        }
        if (remainingLayers.length > 0) {
          pendingS2Layers.set(ctx.asset, remainingLayers);
        } else {
          pendingS2Layers.delete(ctx.asset);
        }
      }

      // C2. Step active S1 position (worst-case SL before TP!)
      const activeS1 = openS1.get(ctx.asset);
      if (activeS1) {
        const atr15m = regimeAtClose.metrics?.atr15m ?? activeS1.state.initialRPrice;
        const prevEntryFeeRem = activeS1.state.entryFeeRemainingUsd;
        const prevRemContracts = activeS1.state.remainingContracts;

        const stepRes = evaluateBreakoutOpenPositionStep({
          position: activeS1.state,
          bar,
          atr15m,
          regimeDecision: regimeAtClose,
          product: ctx.product,
          feeModel: cfg.feeModel,
          config: s1Cfg,
        });

        if (stepRes.action === "PARTIAL_EXIT" && stepRes.exitPrice !== null) {
          const qty = stepRes.exitContracts;
          const rawExitPx = stepRes.exitPrice;
          const exitNotional = qty * ctx.product.contractSize * rawExitPx;
          const exitFee = computeCoinbaseOrderFeeUsd(exitNotional, qty, "maker", cfg.feeModel);
          const allocatedEntryFee = prevEntryFeeRem - stepRes.updatedPosition.entryFeeRemainingUsd;
          const grossPnl =
            (activeS1.state.side === "LONG"
              ? rawExitPx - activeS1.state.entryPrice
              : activeS1.state.entryPrice - rawExitPx) *
            qty *
            ctx.product.contractSize;
          const netPnl = grossPnl - allocatedEntryFee - exitFee;
          closedPnlDeltaUsd += netPnl;
          // Accumulate onto parent round-trip trade so trade count & 1R denominator are never distorted!
          activeS1.realizedPartialGrossPnlUsd += grossPnl;
          activeS1.realizedPartialFeesUsd += allocatedEntryFee + exitFee;
          activeS1.realizedPartialNetPnlUsd += netPnl;
          activeS1.state = stepRes.updatedPosition;
        } else if (stepRes.action === "FULL_EXIT" && stepRes.exitPrice !== null) {
          const qty = stepRes.exitContracts;
          const isStop = stepRes.exitReason !== "MAX_R_TARGET";
          const slipBps = isStop ? cfg.stopSlippageBps : 0;
          const slipMult =
            activeS1.state.side === "LONG" ? 1 - slipBps / 10_000 : 1 + slipBps / 10_000;
          const execExitPx = isStop
            ? activeS1.state.side === "LONG"
              ? roundPriceDownToTick(stepRes.exitPrice * slipMult, tick)
              : roundPriceUpToTick(stepRes.exitPrice * slipMult, tick)
            : stepRes.exitPrice;

          const exitSlipUsd = Math.abs(execExitPx - stepRes.exitPrice) * qty * ctx.product.contractSize;
          const exitNotional = qty * ctx.product.contractSize * execExitPx;
          const exitFee = computeCoinbaseOrderFeeUsd(
            exitNotional,
            qty,
            isStop ? "taker" : "maker",
            cfg.feeModel
          );
          const legGrossPnl =
            (activeS1.state.side === "LONG"
              ? execExitPx - activeS1.state.entryPrice
              : activeS1.state.entryPrice - execExitPx) *
            qty *
            ctx.product.contractSize;
          const legFees = prevEntryFeeRem + exitFee;
          const fundingCost = activeS1.state.accruedFundingCostUsd;
          const legNetPnl = legGrossPnl - legFees - fundingCost;
          closedPnlDeltaUsd += legNetPnl;

          const roundTripGross = activeS1.realizedPartialGrossPnlUsd + legGrossPnl;
          const roundTripFees = activeS1.realizedPartialFeesUsd + legFees;
          const roundTripSlip = activeS1.totalSlippagePaidUsd + exitSlipUsd;
          const roundTripNet = activeS1.realizedPartialNetPnlUsd + legNetPnl;

          trades.push({
            system: "S1",
            asset: ctx.asset,
            side: activeS1.state.side,
            entryTs: activeS1.state.entryTs,
            exitTs: barCloseTs,
            entryPrice: activeS1.state.entryPrice,
            exitPrice: execExitPx,
            contracts: activeS1.state.initialContracts,
            initialRiskUsd: activeS1.fullInitialRiskUsd,
            grossPnlUsd: Number(roundTripGross.toFixed(4)),
            feesUsd: Number(roundTripFees.toFixed(4)),
            fundingCostUsd: Number(fundingCost.toFixed(4)),
            slippageUsd: Number(roundTripSlip.toFixed(4)),
            netPnlUsd: Number(roundTripNet.toFixed(4)),
            realizedR: activeS1.fullInitialRiskUsd > 0 ? roundTripNet / activeS1.fullInitialRiskUsd : 0,
            exitReason: activeS1.state.partialTaken
              ? `PARTIAL_1.5R+${stepRes.exitReason || "EXIT"}`
              : stepRes.exitReason || "EXIT",
          });

          if (stepRes.triggersSlCooldown) {
            lastSlBarTsS1.set(ctx.asset, barOpenTs);
          }
          openS1.delete(ctx.asset);
        } else {
          activeS1.state = stepRes.updatedPosition;
        }
      }

      // C3. Step active S2 position (worst-case Hard SL before Maker TP!)
      const activeS2 = openS2.get(ctx.asset);
      if (activeS2) {
        const stepS2 = evaluateRangeMakerOpenPositionStep({
          position: activeS2.state,
          bar,
          regimeDecision: regimeAtClose,
          product: ctx.product,
          feeModel: cfg.feeModel,
          config: s2Cfg,
        });

        if (stepS2.cancelPendingEntries) {
          pendingS2Layers.delete(ctx.asset);
        }

        if (stepS2.action === "FULL_EXIT" && stepS2.exitPrice !== null) {
          const isMakerTp = stepS2.exitOrderType === "MAKER_LIMIT";
          const slipBps = isMakerTp ? 0 : cfg.stopSlippageBps;
          const slipMult =
            activeS2.state.side === "LONG" ? 1 - slipBps / 10_000 : 1 + slipBps / 10_000;
          const execExitPx = isMakerTp
            ? stepS2.exitPrice
            : activeS2.state.side === "LONG"
              ? roundPriceDownToTick(stepS2.exitPrice * slipMult, tick)
              : roundPriceUpToTick(stepS2.exitPrice * slipMult, tick);

          const qty = activeS2.state.contracts;
          const exitSlipUsd = Math.abs(execExitPx - stepS2.exitPrice) * qty * ctx.product.contractSize;
          const exitNotional = qty * ctx.product.contractSize * execExitPx;
          const exitFee = computeCoinbaseOrderFeeUsd(
            exitNotional,
            qty,
            isMakerTp ? "maker" : "taker",
            cfg.feeModel
          );
          const grossPnl =
            (activeS2.state.side === "LONG"
              ? execExitPx - activeS2.state.avgEntryPrice
              : activeS2.state.avgEntryPrice - execExitPx) *
              qty *
              ctx.product.contractSize -
            activeS2.totalSlippagePaidUsd; // deduct maker adverse selection penalty!

          const totalFees = activeS2.state.entryFeesPaidUsd + exitFee;
          const fundingCost = activeS2.state.accruedFundingCostUsd;
          const netPnl = grossPnl - totalFees - fundingCost;
          closedPnlDeltaUsd += netPnl;

          trades.push({
            system: "S2",
            asset: ctx.asset,
            side: activeS2.state.side,
            entryTs: activeS2.state.entryTs,
            exitTs: barCloseTs,
            entryPrice: Number(activeS2.state.avgEntryPrice.toFixed(4)),
            exitPrice: execExitPx,
            contracts: qty,
            initialRiskUsd: activeS2.initialRiskUsd,
            grossPnlUsd: Number(grossPnl.toFixed(4)),
            feesUsd: Number(totalFees.toFixed(4)),
            fundingCostUsd: Number(fundingCost.toFixed(4)),
            slippageUsd: Number((activeS2.totalSlippagePaidUsd + exitSlipUsd).toFixed(4)),
            netPnlUsd: Number(netPnl.toFixed(4)),
            realizedR: activeS2.initialRiskUsd > 0 ? netPnl / activeS2.initialRiskUsd : 0,
            exitReason: stepS2.exitReason || "EXIT",
          });

          openS2.delete(ctx.asset);
        } else {
          activeS2.state = stepS2.updatedPosition;
        }
      }
    }

    // ------------------------------------------------------------------------
    // PHASE D: RECORD INTRABAR & CLOSE MARK-TO-MARKET EQUITY + LATCH DAILY -3%
    // ------------------------------------------------------------------------
    let closeUnrealizedUsd = 0;
    let worstUnrealizedUsd = 0;

    for (const ctx of contexts) {
      const cIdx = ctx.indexByTs.get(barOpenTs);
      if (cIdx === undefined) continue;
      const bar = ctx.candles15m[cIdx];

      const p1 = openS1.get(ctx.asset);
      if (p1) {
        const units = p1.state.remainingContracts * ctx.product.contractSize;
        const uClose =
          (p1.state.side === "LONG" ? bar.close - p1.state.entryPrice : p1.state.entryPrice - bar.close) *
            units -
          p1.state.entryFeeRemainingUsd -
          p1.state.accruedFundingCostUsd;
        const worstPx = p1.state.side === "LONG" ? bar.low : bar.high;
        const uWorst =
          (p1.state.side === "LONG" ? worstPx - p1.state.entryPrice : p1.state.entryPrice - worstPx) *
            units -
          p1.state.entryFeeRemainingUsd -
          p1.state.accruedFundingCostUsd;
        closeUnrealizedUsd += uClose;
        worstUnrealizedUsd += uWorst;
      }

      const p2 = openS2.get(ctx.asset);
      if (p2) {
        const units = p2.state.contracts * ctx.product.contractSize;
        const uClose =
          (p2.state.side === "LONG" ? bar.close - p2.state.avgEntryPrice : p2.state.avgEntryPrice - bar.close) *
            units -
          p2.state.entryFeesPaidUsd -
          p2.state.accruedFundingCostUsd;
        const worstPx = p2.state.side === "LONG" ? bar.low : bar.high;
        const uWorst =
          (p2.state.side === "LONG" ? worstPx - p2.state.avgEntryPrice : p2.state.avgEntryPrice - worstPx) *
            units -
          p2.state.entryFeesPaidUsd -
          p2.state.accruedFundingCostUsd;
        closeUnrealizedUsd += uClose;
        worstUnrealizedUsd += uWorst;
      }
    }

    if (
      mode === "COMBINED" &&
      closedPnlDeltaUsd - dayStartClosedPnl + closeUnrealizedUsd <= -dailyLossCapUsd
    ) {
      dailyKillSwitchLatchedDay = curChicagoDay;
      pendingS1.clear();
      pendingS2Layers.clear();
    }

    barMarks.push({
      tsSec: barCloseTs,
      closedEquityDeltaUsd: closedPnlDeltaUsd,
      worstUnrealizedUsd,
      closeUnrealizedUsd,
    });

    // ------------------------------------------------------------------------
    // PHASE E: EVALUATE CLOSE-OF-BAR SIGNALS FOR NEXT BAR (`tIdx + 1`)
    // ------------------------------------------------------------------------
    if (tIdx + 1 >= endIdxExclusive) continue;

    for (const ctx of contexts) {
      const cIdx = ctx.indexByTs.get(barOpenTs);
      if (cIdx === undefined) continue;
      const bar = ctx.candles15m[cIdx];
      const regimeAtClose = ctx.regimes15m[cIdx];

      // Cancel resting S2 orders immediately if regime left RANGE_CALM
      if (regimeAtClose.regime !== "RANGE_CALM") {
        pendingS2Layers.delete(ctx.asset);
      }

      if (mode === "COMBINED" && dailyKillSwitchLatchedDay === curChicagoDay) continue;

      // S1 close-of-bar signal (executes on `tIdx + 1` open!)
      if ((mode === "S1" || mode === "COMBINED") && !openS1.has(ctx.asset) && !openS2.has(ctx.asset)) {
        const sig = evaluateBreakoutEntryAtBarClose({
          candles15m: ctx.candles15m,
          evalIndex: cIdx,
          regimeDecision: regimeAtClose,
          spreadBps: cfg.simulatedBookSpreadBps,
          s1CapitalUsd: s1CapitalBase,
          product: ctx.product,
          lastSlExitBarTs: lastSlBarTsS1.get(ctx.asset) ?? null,
          feeModel: cfg.feeModel,
          config: s1Cfg,
          precomputed: ctx.s1Series,
        });
        if (sig.action === "ENTER" && sig.side && sig.diagnostics) {
          pendingS1.set(ctx.asset, {
            side: sig.side,
            signalBarTs: bar.ts,
            atrPrice: sig.diagnostics.atr15m,
          });
          continue;
        }
      }

      // S2 close-of-bar `post_only` quote evaluation (rests on `tIdx + 1`!)
      if ((mode === "S2" || mode === "COMBINED") && !openS1.has(ctx.asset)) {
        const curS2 = openS2.get(ctx.asset);
        const halfSpread = bar.close * (cfg.simulatedBookSpreadBps / 20_000);
        const simBid = roundPriceDownToTick(bar.close - halfSpread, ctx.product.priceIncrement);
        const simAsk = Math.max(
          simBid + ctx.product.priceIncrement,
          roundPriceUpToTick(bar.close + halfSpread, ctx.product.priceIncrement)
        );

        const qDec = evaluateRangeMakerQuotes({
          candles15m: ctx.candles15m,
          evalIndex: cIdx,
          regimeDecision: regimeAtClose,
          bestBid: simBid,
          bestAsk: simAsk,
          s2CapitalUsd: s2CapitalBase,
          existingOpenRiskUsd: curS2 ? curS2.initialRiskUsd : 0,
          existingOpenNotionalUsd: curS2
            ? curS2.state.contracts * ctx.product.contractSize * curS2.state.avgEntryPrice
            : 0,
          alreadyFilledLayers: curS2 ? curS2.state.filledLayers : 0,
          product: ctx.product,
          feeModel: cfg.feeModel,
          config: s2Cfg,
          precomputed: ctx.s2Series,
        });

        if (qDec.cancelPendingEntries) {
          pendingS2Layers.delete(ctx.asset);
        } else if (qDec.armed && qDec.layers.length > 0) {
          pendingS2Layers.set(ctx.asset, qDec.layers);
        }
      }
    }
  }

  return { initialCapitalUsd, trades, barMarks };
}

// ============================================================================
// BENCHMARKS: 1) BUY & HOLD BASKET, 2) RANDOM ENTRIES WITH SAME EXITS
// ============================================================================

function computeBuyAndHoldBasketBenchmark(
  contexts: PreparedAssetContext[],
  timeline15m: number[],
  startIdx: number,
  endIdxExclusive: number,
  capitalUsd: number,
  cfg: CoinbaseBacktestConfig
): BenchmarkSummary {
  if (contexts.length === 0 || endIdxExclusive - startIdx < 2) {
    return {
      name: "Buy & Hold Equiponderado (BTC/ETH/SOL)",
      initialCapitalUsd: capitalUsd,
      netPnlUsd: 0,
      netPnlPct: 0,
      maxDrawdownPct: 0,
      sharpeAnnualized: 0,
      tradesCount: 0,
      profitFactor: 0,
      expectancyR: 0,
    };
  }

  const perAssetCap = capitalUsd / contexts.length;
  const holdings = contexts
    .map((ctx) => {
      const firstBar = ctx.candles15m.find((c) => c.ts >= timeline15m[startIdx]);
      const lastBar = [...ctx.candles15m].reverse().find((c) => c.ts <= timeline15m[endIdxExclusive - 1]);
      if (!firstBar || !lastBar) return null;
      const units = perAssetCap / firstBar.open;
      const contractsApprox = Math.max(1, Math.round(units / ctx.product.contractSize));
      const entryFee = computeCoinbaseOrderFeeUsd(perAssetCap, contractsApprox, "taker", cfg.feeModel);
      const exitFee = computeCoinbaseOrderFeeUsd(units * lastBar.close, contractsApprox, "taker", cfg.feeModel);
      return { ctx, firstOpen: firstBar.open, units, entryFee, exitFee };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  let peak = capitalUsd;
  let maxDdPct = 0;
  const dailyMap = new Map<string, DailyEquityPoint>();

  for (let i = startIdx; i < endIdxExclusive; i++) {
    const ts = timeline15m[i];
    let eq = 0;
    for (const h of holdings) {
      const cIdx = h.ctx.indexByTs.get(ts);
      const px = cIdx !== undefined ? h.ctx.candles15m[cIdx].close : h.firstOpen;
      eq += h.units * px - h.entryFee;
    }
    if (eq > peak) peak = eq;
    const ddPct = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    const dayUtc = new Date((ts + 900) * 1000).toISOString().slice(0, 10);
    dailyMap.set(dayUtc, { dayUtc, tsSec: ts + 900, equityUsd: eq, drawdownUsd: peak - eq, drawdownPct: ddPct });
  }

  const dailyArr = Array.from(dailyMap.values()).sort((a, b) => a.tsSec - b.tsSec);
  const totalExitFees = holdings.reduce((a, h) => a + h.exitFee, 0);
  const finalEq = (dailyArr.length > 0 ? dailyArr[dailyArr.length - 1].equityUsd : capitalUsd) - totalExitFees;
  const netPnlUsd = finalEq - capitalUsd;
  const { sharpeAnnualized } = computeSharpeAndSortino365(dailyArr, capitalUsd);

  return {
    name: "Buy & Hold Equiponderado (BTC/ETH/SOL)",
    initialCapitalUsd: Number(capitalUsd.toFixed(2)),
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
    netPnlPct: Number(((netPnlUsd / capitalUsd) * 100).toFixed(2)),
    maxDrawdownPct: Number(maxDdPct.toFixed(2)),
    sharpeAnnualized,
    tradesCount: holdings.length,
    profitFactor: netPnlUsd > 0 ? 99.99 : 0,
    expectancyR: 0,
  };
}

function computeRandomEntrySameExitsBenchmark(
  contexts: PreparedAssetContext[],
  timeline15m: number[],
  startIdx: number,
  endIdxExclusive: number,
  targetTradeCount: number,
  capitalUsd: number,
  cfg: CoinbaseBacktestConfig
): BenchmarkSummary {
  const rng = mulberry32(cfg.randomSeed ^ 0x9e3779b9);
  const totalBars = Math.max(1, endIdxExclusive - startIdx);
  const entryProbPerAssetBar = Math.min(
    0.05,
    Math.max(0.001, targetTradeCount / Math.max(1, totalBars * Math.max(1, contexts.length)))
  );

  const openMap = new Map<CryptoAssetSymbol, SimS1Position>();
  const trades: SimulatedTradeRecord[] = [];
  const barMarks: Array<{ tsSec: number; closedEquityDeltaUsd: number; worstUnrealizedUsd: number; closeUnrealizedUsd: number }> = [];
  let closedDelta = 0;

  for (let i = startIdx; i < endIdxExclusive; i++) {
    const ts = timeline15m[i];
    let uClose = 0;
    let uWorst = 0;

    for (const ctx of contexts) {
      const cIdx = ctx.indexByTs.get(ts);
      if (cIdx === undefined || cIdx < 30) continue;
      const bar = ctx.candles15m[cIdx];
      const atr = ctx.regimes15m[cIdx]?.metrics?.atr15m ?? bar.close * 0.005;

      const active = openMap.get(ctx.asset);
      if (active) {
        const step = evaluateBreakoutOpenPositionStep({
          position: active.state,
          bar,
          atr15m: atr,
          product: ctx.product,
          feeModel: cfg.feeModel,
          config: cfg.s1Config,
        });
        if (step.action === "FULL_EXIT" && step.exitPrice !== null) {
          const qty = step.exitContracts;
          const exitFee = computeCoinbaseOrderFeeUsd(
            qty * ctx.product.contractSize * step.exitPrice,
            qty,
            "taker",
            cfg.feeModel
          );
          const gross =
            (active.state.side === "LONG"
              ? step.exitPrice - active.state.entryPrice
              : active.state.entryPrice - step.exitPrice) *
            qty *
            ctx.product.contractSize;
          const net = gross - active.state.entryFeeRemainingUsd - exitFee;
          closedDelta += net;
          trades.push({
            system: "S1",
            asset: ctx.asset,
            side: active.state.side,
            entryTs: active.state.entryTs,
            exitTs: ts + 900,
            entryPrice: active.state.entryPrice,
            exitPrice: step.exitPrice,
            contracts: qty,
            initialRiskUsd: active.fullInitialRiskUsd,
            grossPnlUsd: gross,
            feesUsd: active.state.entryFeeRemainingUsd + exitFee,
            fundingCostUsd: 0,
            slippageUsd: 0,
            netPnlUsd: net,
            realizedR: active.fullInitialRiskUsd > 0 ? net / active.fullInitialRiskUsd : 0,
            exitReason: step.exitReason || "EXIT",
          });
          openMap.delete(ctx.asset);
        } else {
          active.state = step.updatedPosition;
          const units = active.state.remainingContracts * ctx.product.contractSize;
          uClose +=
            (active.state.side === "LONG"
              ? bar.close - active.state.entryPrice
              : active.state.entryPrice - bar.close) * units;
          const wPx = active.state.side === "LONG" ? bar.low : bar.high;
          uWorst +=
            (active.state.side === "LONG"
              ? wPx - active.state.entryPrice
              : active.state.entryPrice - wPx) * units;
        }
      } else if (rng() < entryProbPerAssetBar) {
        const side: PositionDirection = rng() < 0.5 ? "LONG" : "SHORT";
        const sz = sizeBreakoutPosition({
          side,
          entryPrice: bar.open,
          atrPrice: atr,
          s1CapitalUsd: capitalUsd,
          product: ctx.product,
          feeModel: cfg.feeModel,
        });
        if (sz.ok) {
          const fee = computeCoinbaseOrderFeeUsd(sz.notionalUsd, sz.contracts, "taker", cfg.feeModel);
          openMap.set(ctx.asset, {
            state: {
              asset: ctx.asset,
              productId: ctx.product.productId,
              side,
              entryPrice: bar.open,
              entryTs: ts,
              initialContracts: sz.contracts,
              remainingContracts: sz.contracts,
              initialStopPrice: sz.initialStopPrice,
              activeStopPrice: sz.initialStopPrice,
              initialRPrice: sz.initialRPrice,
              partialTaken: false,
              beArmed: false,
              trailingArmed: false,
              highestPriceSinceEntry: bar.open,
              lowestPriceSinceEntry: bar.open,
              entryFeeRemainingUsd: fee,
              accruedFundingCostUsd: 0,
            },
            fullInitialRiskUsd: sz.actualRiskUsd,
            realizedPartialGrossPnlUsd: 0,
            realizedPartialFeesUsd: 0,
            realizedPartialNetPnlUsd: 0,
            totalSlippagePaidUsd: 0,
          });
        }
      }
    }

    barMarks.push({ tsSec: ts + 900, closedEquityDeltaUsd: closedDelta, worstUnrealizedUsd: uWorst, closeUnrealizedUsd: uClose });
  }

  const m = summarizeTradesAndEquity({
    initialCapitalUsd: capitalUsd,
    trades,
    barMarks,
    bootstrapIterations: 200,
    seed: cfg.randomSeed,
  });

  return {
    name: "Entradas Aleatorias + Salidas Idénticas (Monte Carlo Seed)",
    initialCapitalUsd: m.initialCapitalUsd,
    netPnlUsd: m.netPnlUsd,
    netPnlPct: m.netPnlPct,
    maxDrawdownPct: m.maxDrawdownPct,
    sharpeAnnualized: m.sharpeAnnualized,
    tradesCount: m.tradesCount,
    profitFactor: m.profitFactor,
    expectancyR: m.expectancyR,
  };
}

// ============================================================================
// TOP-LEVEL WALK-FORWARD BACKTEST RUNNER (IS vs FROZEN SINGLE-SHOT OOS)
// ============================================================================

export function runCoinbasePortfolioBacktest(
  assetsInput: ReadonlyArray<AssetBacktestInputData>,
  rawConfig?: Partial<CoinbaseBacktestConfig>,
  onProgress?: (pct: number, stage: string) => void
): CoinbaseBacktestResult {
  const cfg: CoinbaseBacktestConfig = {
    ...DEFAULT_COINBASE_BACKTEST_CONFIG,
    ...(rawConfig || {}),
    feeModel: {
      ...DEFAULT_COINBASE_FEE_MODEL,
      ...(rawConfig?.feeModel || {}),
    },
  };

  if (!assetsInput || assetsInput.length === 0) {
    throw new Error("Se requiere al menos un activo (BTC/ETH/SOL) con velas históricas para el backtest.");
  }

  onProgress?.(5, "Precalculando regímenes causales 15m/1h/4h...");

  const regimeCfg: CryptoRegimeConfig = {
    ...DEFAULT_CRYPTO_REGIME_CONFIG,
    ...(cfg.regimeConfig || {}),
  };

  const timelineSet = new Set<number>();
  let hasHistoricalFunding = false;

  const assetsMetadata: CoinbaseBacktestResult["assetsMetadata"] = {
    BTC: { productId: DEFAULT_CFM_PRODUCT_SPECS.BTC.productId, dataSource: "perp", bars15m: 0, bars1h: 0, bars4h: 0, basisOverlap: null },
    ETH: { productId: DEFAULT_CFM_PRODUCT_SPECS.ETH.productId, dataSource: "perp", bars15m: 0, bars1h: 0, bars4h: 0, basisOverlap: null },
    SOL: { productId: DEFAULT_CFM_PRODUCT_SPECS.SOL.productId, dataSource: "perp", bars15m: 0, bars1h: 0, bars4h: 0, basisOverlap: null },
  };

  const contexts: PreparedAssetContext[] = [];
  for (const item of assetsInput) {
    if (!item.candles15m.length) continue;
    const sorted15m = [...item.candles15m].sort((a, b) => a.ts - b.ts);
    const sorted1h = [...item.candles1h].sort((a, b) => a.ts - b.ts);
    const lastCloseTs = sorted15m[sorted15m.length - 1].ts + 900;
    const c4h = resample1hTo4hUtc(sorted1h, lastCloseTs, true);
    const regimes15m = evaluateCryptoRegimeSeries(sorted15m, sorted1h, regimeCfg, c4h);

    const indexByTs = new Map<number, number>();
    for (let i = 0; i < sorted15m.length; i++) {
      indexByTs.set(sorted15m[i].ts, i);
      timelineSet.add(sorted15m[i].ts);
    }
    if (item.hourlyFundingByEpochSec && Object.keys(item.hourlyFundingByEpochSec).length > 0) {
      hasHistoricalFunding = true;
    }

    assetsMetadata[item.asset] = {
      productId: item.product.productId,
      dataSource: item.dataSource,
      bars15m: sorted15m.length,
      bars1h: sorted1h.length,
      bars4h: c4h.length,
      basisOverlap: item.basisOverlap ?? null,
    };

    contexts.push({
      asset: item.asset,
      product: item.product,
      candles15m: sorted15m,
      indexByTs,
      regimes15m,
      s1Series: buildS1PrecomputedSeries(sorted15m, cfg.s1Config),
      s2Series: buildS2PrecomputedSeries(sorted15m, cfg.s2Config),
      hourlyFundingByEpochSec: item.hourlyFundingByEpochSec,
    });
  }

  const timeline15m = Array.from(timelineSet).sort((a, b) => a - b);
  if (timeline15m.length < 100) {
    throw new Error(`Historial insuficiente (${timeline15m.length} barras 15m < 100 requeridas).`);
  }

  const isFrac = Math.min(0.85, Math.max(0.5, cfg.inSampleFraction));
  const splitIdx = Math.floor(timeline15m.length * isFrac);
  const splitTs = timeline15m[splitIdx];
  const oosDaysApprox = Math.max(1, ((timeline15m[timeline15m.length - 1] + 900 - splitTs) / 86_400));
  const windowScaledMinOosTrades = Math.max(10, Math.round(oosDaysApprox * 0.3));

  const buildSystemReport = (mode: "S1" | "S2" | "COMBINED", basePct: number): SystemWalkForwardReport => {
    const fullRun = runSystemSimulationOnTimeline({
      mode,
      contexts,
      timeline15m,
      startIdx: 0,
      endIdxExclusive: timeline15m.length,
      cfg,
      onProgress: (p) => onProgress?.(basePct + p * 0.12, `Simulando ${mode} ventana completa`),
    });

    const isRun = runSystemSimulationOnTimeline({
      mode,
      contexts,
      timeline15m,
      startIdx: 0,
      endIdxExclusive: splitIdx,
      cfg,
    });

    // Frozen single-shot Out-of-Sample evaluation (starts flat at `splitIdx` while indicators warm up causally from prior history!)
    const oosRun = runSystemSimulationOnTimeline({
      mode,
      contexts,
      timeline15m,
      startIdx: splitIdx,
      endIdxExclusive: timeline15m.length,
      cfg,
    });

    const fullWindow = summarizeTradesAndEquity({
      initialCapitalUsd: fullRun.initialCapitalUsd,
      trades: fullRun.trades,
      barMarks: fullRun.barMarks,
      bootstrapIterations: cfg.bootstrapIterations,
      seed: cfg.randomSeed,
    });
    const inSample = summarizeTradesAndEquity({
      initialCapitalUsd: isRun.initialCapitalUsd,
      trades: isRun.trades,
      barMarks: isRun.barMarks,
      bootstrapIterations: cfg.bootstrapIterations,
      seed: cfg.randomSeed + 1,
    });
    const outOfSample = summarizeTradesAndEquity({
      initialCapitalUsd: oosRun.initialCapitalUsd,
      trades: oosRun.trades,
      barMarks: oosRun.barMarks,
      bootstrapIterations: cfg.bootstrapIterations,
      seed: cfg.randomSeed + 2,
    });

    const effectiveThresholds: Partial<BacktestValidationThresholds> = {
      minOosTrades: mode === "S2" ? Math.max(5, Math.round(oosDaysApprox * 0.12)) : windowScaledMinOosTrades,
      ...(cfg.validationThresholds || {}),
    };
    const validationGate = evaluateOosValidationGate(outOfSample, effectiveThresholds);

    return {
      system: mode,
      allocatedCapitalUsd: fullWindow.initialCapitalUsd,
      fullWindow,
      inSample,
      outOfSample,
      validationGate,
      sampleTradesTail: fullRun.trades.slice(-60),
    };
  };

  onProgress?.(20, "Ejecutando S1 (Tendencia y Rupturas)...");
  const s1Report = buildSystemReport("S1", 20);

  onProgress?.(50, "Ejecutando S2 (Reversión Maker en Rango)...");
  const s2Report = buildSystemReport("S2", 50);

  onProgress?.(75, "Ejecutando Portafolio Combinado (S1 + S2 + Supervisor)...");
  const combinedReport = buildSystemReport("COMBINED", 75);

  onProgress?.(92, "Calculando benchmarks OOS (Buy&Hold y Entradas Aleatorias)...");
  const cryptoCombinedCap = combinedReport.allocatedCapitalUsd;
  const buyAndHoldBasket = computeBuyAndHoldBasketBenchmark(
    contexts,
    timeline15m,
    splitIdx,
    timeline15m.length,
    cryptoCombinedCap,
    cfg
  );
  const randomEntrySameExits = computeRandomEntrySameExitsBenchmark(
    contexts,
    timeline15m,
    splitIdx,
    timeline15m.length,
    Math.max(10, combinedReport.outOfSample.tradesCount),
    cryptoCombinedCap,
    cfg
  );

  const rangeStartSec = timeline15m[0];
  const rangeEndSec = timeline15m[timeline15m.length - 1] + 900;
  const daysCovered = Number(((rangeEndSec - rangeStartSec) / 86_400).toFixed(2));

  const limitationsNotes: string[] = [
    `Fills maker (post_only) simulados únicamente cuando el mínimo/máximo de la barra 15m atraviesa el precio límite más ${cfg.makerQueuePenetrationTicks} tick(s) de cola, descontando ${cfg.makerAdverseSelectionBps} bps de selección adversa.`,
    "Peor caso intrabarra aplicado estrictamente: si Hard SL y TP se alcanzan en la misma vela 15m, siempre se ejecuta primero el Stop Loss.",
  ];
  if (!hasHistoricalFunding) {
    limitationsNotes.push(
      `Coinbase no publica historial público no autenticado de funding_rate para CDE perps; se aplicó una tasa horaria conservadora supuesta de ${(cfg.assumedHourlyFundingRate * 100).toFixed(4)}%/hora (el largo paga cuando es positiva).`
    );
  }
  const proxyAssets = (["BTC", "ETH", "SOL"] as const).filter(
    (a) => assetsMetadata[a].bars15m > 0 && assetsMetadata[a].dataSource === "spot_proxy"
  );
  if (proxyAssets.length > 0) {
    limitationsNotes.push(
      `Activos con historia extendida vía proxy Spot (${proxyAssets.join(", ")}): se reporta basis (perp vs spot) sobre la ventana de solape.`
    );
  }

  onProgress?.(100, "Backtest completado.");

  return {
    generatedAtIso: new Date().toISOString(),
    rangeStartIso: new Date(rangeStartSec * 1000).toISOString(),
    rangeEndIso: new Date(rangeEndSec * 1000).toISOString(),
    daysCovered,
    splitBoundaryIso: new Date(splitTs * 1000).toISOString(),
    parameterCombinationsTested: cfg.parameterCombinationsTested,
    fundingSource: hasHistoricalFunding ? "exchange_historical" : "assumed_conservative",
    assumedHourlyFundingRate: cfg.assumedHourlyFundingRate,
    assetsMetadata,
    systems: {
      S1: s1Report,
      S2: s2Report,
      COMBINED: combinedReport,
    },
    benchmarks: {
      buyAndHoldBasket,
      randomEntrySameExits,
    },
    limitationsNotes,
  };
}
