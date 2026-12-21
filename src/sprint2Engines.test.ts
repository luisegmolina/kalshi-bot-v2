import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCalibrationReportProbYes,
  buildOutOfSampleCalibrationReport,
  computeBrierScore,
  extractCalibrationSamplesFromTrades,
  fitIsotonicCalibrator,
  applyIsotonicCalibrator,
  fitPlattCalibrator,
  applyPlattCalibrator,
  runEdgePermutationTest,
  type CalibrationSample,
} from "./probabilityCalibrator.js";
import {
  analyzeFeeAsymmetry,
  canEnterRoundWithPhaseSplit,
  classifySprint2Phase,
  computeTwap60sBounds,
  dampenOverconfidentParametricProb,
  evaluateMidRoundPriceFloor,
  evaluatePhaseAMakerQuote,
  evaluatePhaseDTwap60sEntry,
  evaluateUnifiedOrderPriceFloor,
  formatExitSlippageAuditLog,
  isValidAiPredictionForExecution,
  kalshiRoundedFeeCentsPerContract,
  MicrostructureMarkoutTracker,
  planStagedIlliquidExit,
  resolveSeriesExecutionDifferentiator,
  shouldCancelPhaseAMakerToxicFlow,
} from "./sprint2Engines.js";
import { evaluateWeekendOverreactionEntry } from "./weekendOverreaction.js";
import { buildAnalyticsSummary, computeEmpiricalCalibration } from "./analytics.js";
import { computeWeightedBrtiProxy } from "./brtiStream.js";
import fs from "node:fs";
import {
  DEFAULT_CONFIG,
  getConfig,
  getFilteredLogs,
  getRecentLogs,
  logEvent,
  saveConfig,
  savePersistedGeminiQuotaState,
  shouldHideDemoLogRowInLive,
} from "./database.js";
import { isGeminiMonthlySpendCapExhausted, runGeminiMarketPrediction } from "./aiTrader.js";
import { shouldSuppressDemo503LogInLive, shouldSuppressDemoLogInLive } from "./botEngine.js";
import { sanitizeCustomPresetSettings } from "./configValidation.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("Sprint 2 calibrator: chronological OOS split, Platt & Isotonic beat miscalibrated baseline, KPI < 2c", () => {
  const rng = mulberry32(20261219);
  const samples: CalibrationSample[] = [];
  const baseTs = Date.UTC(2026, 11, 1, 0, 0, 0);

  // Generate 160 synthetic trades where true probability is stronger and smoother than noisy book,
  // while raw model probability is overconfident (pushed toward extremes) so Platt/Isotonic improves Brier!
  for (let i = 0; i < 160; i++) {
    const latent = (rng() - 0.5) * 4.0;
    const trueP = 1 / (1 + Math.exp(-latent));
    const rawP = 1 / (1 + Math.exp(-(latent * 2.1 + 0.35))); // overconfident + biased raw model
    const bookP = Math.max(0.05, Math.min(0.95, 0.5 + (trueP - 0.5) * 0.35));
    const outcomeYes: 0 | 1 = rng() < trueP ? 1 : 0;
    samples.push({
      tsMs: baseTs + i * 900_000,
      rawProbYes: rawP,
      bookProbYes: bookP,
      outcomeYes,
      side: trueP >= 0.5 ? "yes" : "no",
      entryCents: Math.round((trueP >= 0.5 ? bookP : 1 - bookP) * 100),
      contracts: 10,
    });
  }

  // Deliberately shuffle input to verify chronological sorting prevents future leakage
  const shuffled = [...samples].reverse();
  const report = buildOutOfSampleCalibrationReport(shuffled, {
    minSamples: 30,
    trainRatio: 0.7,
    permutationIterations: 300,
    seed: 42,
  });

  assert.equal(report.status, "ready");
  assert.equal(report.totalSamples, 160);
  assert.equal(report.trainSamples, 112);
  assert.equal(report.testSamples, 48);
  assert.ok(report.metrics.calibratedBrier !== null && report.metrics.bookBrier !== null);
  assert.ok(
    report.metrics.calibratedBrier! <= report.metrics.uncalibratedBrier!,
    `calibrated Brier ${report.metrics.calibratedBrier} should be <= uncalibrated ${report.metrics.uncalibratedBrier}`
  );
  assert.equal(report.metrics.beatsBook, true);
  assert.ok(report.permutationTest !== null);
  assert.ok(report.permutationTest!.pValue < 0.05, `expected significant p < 0.05, got ${report.permutationTest!.pValue}`);
  assert.equal(report.permutationTest!.significant, true);

  // Platt & Isotonic apply cleanly and stay in (0, 1)
  const platt = fitPlattCalibrator(samples.slice(0, 100));
  const iso = fitIsotonicCalibrator(samples.slice(0, 100));
  const pPlatt = applyPlattCalibrator(platt, 0.85);
  const pIso = applyIsotonicCalibrator(iso, 0.85);
  const pReport = applyCalibrationReportProbYes(report, 0.85);
  assert.ok(pPlatt > 0 && pPlatt < 1);
  assert.ok(pIso > 0 && pIso < 1);
  assert.ok(pReport > 0 && pReport < 1);
  assert.ok(computeBrierScore([0.8, 0.2], [1, 0]) < 0.1);

  // Pure noise permutation test must NOT falsely claim significance
  const rngNoise = mulberry32(99);
  const noiseObs = Array.from({ length: 80 }, () => ({
    modelProbYes: 0.45 + rngNoise() * 0.1,
    bookProbYes: 0.5,
    outcomeYes: (rngNoise() < 0.5 ? 1 : 0) as 0 | 1,
  }));
  const noisePerm = runEdgePermutationTest(noiseObs, { iterations: 200, seed: 7 });
  assert.equal(noisePerm.significant, false);
});

test("Sprint 2 calibrator: extractCalibrationSamplesFromTrades pairs LIVE entries and settlements chronologically", () => {
  const samples = extractCalibrationSamplesFromTrades([
    {
      created_at: "2026-12-19T12:00:00Z",
      mode: "live",
      ticker: "KXBTC15M-26DEC190715-15",
      side: "yes",
      contracts: 2,
      price_cents: 55,
      predicted_prob_yes: 0.66,
    },
    {
      created_at: "2026-12-19T12:15:02Z",
      mode: "live",
      ticker: "KXBTC15M-26DEC190715-15",
      side: "yes (SETTLE WIN)",
      contracts: 2,
      price_cents: 100,
      pnl_usd: 0.88,
      fee_usd: 0.02,
      reason: "LIQUIDACIÓN KALSHI (GANADA)",
    },
    {
      created_at: "2026-12-19T12:00:00Z",
      mode: "demo",
      ticker: "KXBTC15M-DEMO-1",
      side: "yes",
      contracts: 2,
      price_cents: 55,
      predicted_prob_yes: 0.70,
    },
  ]);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].outcomeYes, 1);
  assert.equal(samples[0].rawProbYes, 0.66);
  assert.equal(samples[0].contracts, 2);
});

test("Sprint 2 Kalshi fee rounding drag captures small-lot (1-3 ct) upward cent rounding", () => {
  // At 50c Taker: raw = 1.75c/ct; 1 ct rounds UP to 2.00c (+0.25c drag); 10 ct = 18c -> 1.80c/ct
  const taker1 = kalshiRoundedFeeCentsPerContract(50, 1, false);
  const taker10 = kalshiRoundedFeeCentsPerContract(50, 10, false);
  assert.equal(taker1.rawFeeCentsPerCt, 1.75);
  assert.equal(taker1.roundedFeeCentsPerCt, 2.0);
  assert.equal(taker1.roundingDragCentsPerCt, 0.25);
  assert.ok(taker10.roundingDragCentsPerCt < taker1.roundingDragCentsPerCt);

  // At 50c Maker: raw = 0.4375c/ct; 1 ct rounds UP to 1.00c (+0.5625c drag)
  const maker1 = kalshiRoundedFeeCentsPerContract(50, 1, true);
  assert.equal(maker1.rawFeeCentsPerCt, 0.4375);
  assert.equal(maker1.roundedFeeCentsPerCt, 1.0);
  assert.ok(maker1.roundingDragCentsPerCt > 0.5);
});

test("Sprint 2 Phase A Maker-Only: window, postOnly, inventory skew, confluence, spread, toxic-flow shield", () => {
  assert.equal(classifySprint2Phase(13.5), "phase_a_maker");
  assert.equal(classifySprint2Phase(8.0), "phase_b_core");
  assert.equal(classifySprint2Phase(2.0), "phase_c_preclose");
  assert.equal(classifySprint2Phase(0.75), "phase_d_twap");
  assert.equal(classifySprint2Phase(0), "closed");

  // Feature flag OFF -> refuses to quote
  const off = evaluatePhaseAMakerQuote({
    enabled: false,
    minutesLeft: 12.5,
    side: "yes",
    bidCents: 50,
    askCents: 53,
    fairSideProb: 0.65,
    confluenceCount: 3,
    contracts: 3,
  });
  assert.equal(off.shouldQuote, false);
  assert.equal(off.postOnly, true);

  // Valid Phase A Maker quote with spread >= 2c and confluence >= 2/4
  const ok = evaluatePhaseAMakerQuote({
    enabled: true,
    minutesLeft: 12.5,
    side: "yes",
    bidCents: 50,
    askCents: 53,
    fairSideProb: 0.62,
    confluenceCount: 2,
    obiAligned: true,
    inventoryNetContracts: 0,
    contracts: 4,
  });
  assert.equal(ok.shouldQuote, true);
  assert.equal(ok.postOnly, true);
  assert.equal(ok.quotePriceCents, 51); // Bid + 1c, never crosses Ask (53)
  assert.equal(ok.skewCents, 0);
  assert.ok(ok.netEdgeCents >= 7);

  // Inventory skew shades quote down when already long
  const skewed = evaluatePhaseAMakerQuote({
    enabled: true,
    minutesLeft: 12.5,
    side: "yes",
    bidCents: 50,
    askCents: 53,
    fairSideProb: 0.62,
    confluenceCount: 2,
    inventoryNetContracts: 4,
    contracts: 4,
  });
  assert.equal(skewed.shouldQuote, true);
  assert.equal(skewed.skewCents, -2);
  assert.equal(skewed.quotePriceCents, 49);

  // Rejects tight 1c spread without confluence
  const noEdgeFlow = evaluatePhaseAMakerQuote({
    enabled: true,
    minutesLeft: 12.5,
    side: "yes",
    bidCents: 50,
    askCents: 51,
    fairSideProb: 0.65,
    confluenceCount: 1,
    contracts: 4,
  });
  assert.equal(noEdgeFlow.shouldQuote, false);

  // Anti-toxic-flow shield: > 0.03% adverse move in <= 1000ms triggers cancel
  const toxic = shouldCancelPhaseAMakerToxicFlow({
    side: "yes",
    yesIsAbove: true,
    spotAtPlace: 100_000,
    currentSpot: 99_960, // -0.04%
    elapsedMs: 450,
  });
  assert.equal(toxic.cancel, true);
  assert.ok(toxic.adverseMovePct > 0.03);

  const safeSlow = shouldCancelPhaseAMakerToxicFlow({
    side: "yes",
    yesIsAbove: true,
    spotAtPlace: 100_000,
    currentSpot: 99_960,
    elapsedMs: 2_500,
  });
  assert.equal(safeSlow.cancel, false);

  // 2 trades/round split (1 A/B + 1 D) + rate-limit write token reserve >= 10
  assert.equal(
    canEnterRoundWithPhaseSplit({ phase: "phase_a_maker", phaseABTradesInRound: 0, phaseDTradesInRound: 0, writeTokensAvailable: 20 })
      .allowed,
    true
  );
  assert.equal(
    canEnterRoundWithPhaseSplit({ phase: "phase_b_core", phaseABTradesInRound: 1, phaseDTradesInRound: 0, writeTokensAvailable: 20 })
      .allowed,
    false
  );
  assert.equal(
    canEnterRoundWithPhaseSplit({ phase: "phase_d_twap", phaseABTradesInRound: 1, phaseDTradesInRound: 0, writeTokensAvailable: 20 })
      .allowed,
    true
  );
  assert.equal(
    canEnterRoundWithPhaseSplit({ phase: "phase_d_twap", phaseABTradesInRound: 0, phaseDTradesInRound: 0, writeTokensAvailable: 8 })
      .allowed,
    false
  );
});

test("Sprint 2 Phase D TWAP-60s: floor/ceiling bounds, >= tie favors YES, 0c slip, Ask <= 95c, caps", () => {
  // Exact tie after 60s resolves YES per Kalshi rule
  const tieBounds = computeTwap60sBounds({
    lockedSamples: Array.from({ length: 60 }, () => 100_000),
    currentSpot: 100_000,
    targetPrice: 100_000,
    yesIsAbove: true,
    sigma1sPct: 0.008,
  });
  assert.equal(tieBounds.elapsedSec, 60);
  assert.equal(tieBounds.remainingSec, 0);
  assert.equal(tieBounds.pYesLock, 1.0);
  assert.equal(tieBounds.winningSide, "yes");
  assert.equal(tieBounds.isMathematicallyLocked, true);

  // Locked YES with 50/60 prints well above strike enters IOC at 0c slip when net edge > +2.5c and Ask <= 95c
  const entry = evaluatePhaseDTwap60sEntry({
    enabled: true,
    secondsLeft: 10,
    lockedSamples: Array.from({ length: 50 }, () => 100_080),
    currentSpot: 100_080,
    targetPrice: 100_000,
    yesIsAbove: true,
    yesAskCents: 94,
    noAskCents: 7,
    contracts: 5,
    sigma1sPct: 0.008,
    phase: "phase_d_twap",
  });
  assert.equal(entry.shouldEnter, true);
  assert.equal(entry.orderType, "ioc_taker");
  assert.equal(entry.slipCents, 0);
  assert.equal(entry.maxExposurePct, 10);
  assert.ok(entry.netEdgeCents > 2.5);

  // Ask > 95c blocked
  const tooExpensive = evaluatePhaseDTwap60sEntry({
    enabled: true,
    secondsLeft: 10,
    lockedSamples: Array.from({ length: 50 }, () => 100_080),
    currentSpot: 100_080,
    targetPrice: 100_000,
    yesIsAbove: true,
    yesAskCents: 97,
    noAskCents: 4,
    contracts: 5,
    sigma1sPct: 0.008,
  });
  assert.equal(tooExpensive.shouldEnter, false);

  // Phase C cap clamped strictly <= 2%
  const phaseCCap = evaluatePhaseDTwap60sEntry({
    enabled: true,
    secondsLeft: 10,
    lockedSamples: Array.from({ length: 50 }, () => 100_080),
    currentSpot: 100_080,
    targetPrice: 100_000,
    yesIsAbove: true,
    yesAskCents: 94,
    noAskCents: 7,
    contracts: 5,
    phase: "phase_c_preclose",
    maxExposurePct: 10,
  });
  assert.equal(phaseCCap.maxExposurePct, 2);
});

test("Sprint 2 BRTI 3-exchange weighted proxy rejects outlier spike across Coinbase + Kraken + Bitstamp", () => {
  const now = Date.now();
  const proxy = computeWeightedBrtiProxy(
    [
      { exchange: "coinbase", bid: 99_999, ask: 100_001, mid: 100_000, tsMs: now },
      { exchange: "kraken", bid: 100_009, ask: 100_011, mid: 100_010, tsMs: now },
      { exchange: "bitstamp", bid: 100_019, ask: 100_021, mid: 100_020, tsMs: now },
      { exchange: "gemini", bid: 102_000, ask: 102_010, mid: 102_005, tsMs: now }, // +2% outlier rejected!
    ],
    now
  );
  assert.ok(proxy !== null);
  assert.equal(proxy!.sources, 3);
  assert.ok(!proxy!.exchanges.includes("gemini"));
  assert.ok(proxy!.weightedSpot >= 100_000 && proxy!.weightedSpot <= 100_020);
  // Coinbase (0.40) pulls slightly closer to 100_000 than Bitstamp (0.25)
  assert.ok(proxy!.weightedSpot < proxy!.medianSpot);
});

test("Sprint 2 MicrostructureMarkoutTracker logs +5s/+30s/+60s markouts, toxic rate, and fee rounding drag", () => {
  const tracker = new MicrostructureMarkoutTracker(50);
  const t0 = 1_700_000_000_000;
  tracker.recordFill({
    orderId: "ord-1",
    ticker: "KXBTC15M-TEST",
    side: "yes",
    phase: "phase_a_maker",
    isMaker: true,
    entryCents: 50,
    contracts: 1,
    filledAtMs: t0,
  });
  tracker.recordFill({
    orderId: "ord-2",
    ticker: "KXETH15M-TEST",
    side: "no",
    phase: "phase_b_core",
    isMaker: false,
    entryCents: 50,
    contracts: 2,
    filledAtMs: t0,
  });

  tracker.onQuoteTick("KXBTC15M-TEST", "yes", 47, t0 + 5_500); // -3c (toxic!)
  tracker.onQuoteTick("KXBTC15M-TEST", "yes", 52, t0 + 31_000); // +2c
  tracker.onQuoteTick("KXBTC15M-TEST", "yes", 56, t0 + 61_000); // +6c
  tracker.onQuoteTick("KXETH15M-TEST", "no", 51, t0 + 6_000); // +1c (healthy)

  const summary = tracker.getSummary(10);
  assert.equal(summary.totalFills, 2);
  assert.equal(summary.makerFills, 1);
  assert.equal(summary.takerFills, 1);
  assert.equal(summary.avgMarkout5sCents, -1); // (-3 + 1) / 2
  assert.equal(summary.avgMarkout30sCents, 2);
  assert.equal(summary.avgMarkout60sCents, 6);
  assert.equal(summary.toxicFillRatePct5s, 50);
  assert.ok(summary.avgFeeRoundingDragCentsPerCt !== null && summary.avgFeeRoundingDragCentsPerCt > 0);
});

test("Sprint 2 hygiene: silence DEMO 503 during LIVE, Gemini 429 monthly_spend_cap 0ms circuit breaker, and safe default flags", async () => {
  // Feature flags MUST default OFF (0) for new trading/calibrator engines
  assert.equal(DEFAULT_CONFIG.sprint2_calibrator_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_phase_a_maker_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_phase_d_twap_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_markout_logging_enabled, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_silence_demo_503_in_live, 1);

  // configValidation parses flags and preserves Endgame 1:30 invariant
  const merged = sanitizeCustomPresetSettings({ user_id: 1, ...DEFAULT_CONFIG }, {
    sprint2_calibrator_enabled: 1,
    sprint2_phase_a_maker_enabled: 1,
    sprint2_phase_d_twap_enabled: 0,
    sprint2_markout_logging_enabled: 1,
    sprint2_silence_demo_503_in_live: 1,
    auto_endgame_harvest: 0,
  });
  assert.equal(merged.sprint2_calibrator_enabled, 1);
  assert.equal(merged.sprint2_phase_a_maker_enabled, 1);
  assert.equal(merged.sprint2_phase_d_twap_enabled, 0);
  assert.equal(merged.auto_endgame_harvest, 1);

  // DEMO 503 log suppression during LIVE
  assert.equal(
    shouldSuppressDemo503LogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "ERROR",
      msg: "HTTP 503 CloudFront Service Unavailable",
    }),
    true
  );
  assert.equal(
    shouldSuppressDemo503LogInLive({
      isAdminDemoShadow: false,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "ERROR",
      msg: "HTTP 503 CloudFront Service Unavailable",
    }),
    false
  );
  assert.equal(
    shouldSuppressDemo503LogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "demo",
      silenceEnabled: true,
      level: "ERROR",
      msg: "HTTP 503 Service Unavailable",
    }),
    false
  );

  // Gemini 429 monthly_spend_cap 0ms short-circuit
  savePersistedGeminiQuotaState({
    exhausted: true,
    exhaustion_kind: "monthly_spend_cap",
  });
  try {
    assert.equal(isGeminiMonthlySpendCapExhausted(), true);
    const pred = await runGeminiMarketPrediction(
      {
        series_ticker: "KXBTC15M",
        ticker: "KXBTC15M-CB-TEST",
        asset: "BTC",
        spot_price: 100_000,
        target_price: 99_950,
        yes_is_above: true,
        minutes_left: 8,
        yes_bid: 55,
        yes_ask: 57,
        no_bid: 43,
        no_ask: 45,
        spread_cents: 2,
      } as any,
      { forceRefresh: true }
    );
    assert.equal(pred.ok, false);
    assert.equal(pred.decision, "wait");
    assert.equal(pred.model, "circuit_breaker_429");
    assert.equal(pred.latency_ms, 0);
  } finally {
    savePersistedGeminiQuotaState({
      exhausted: false,
      exhaustion_kind: null,
    });
  }
});

test("V2.174.0 audit: Mid-Round price floor 42c Maker / 50c Taker blocks 21c-30c losers and preserves Endgame", () => {
  // Feature flag OFF -> allows
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: false, isEndgame: false, isMakerPostOnly: false, priceCents: 25 }).allowed,
    true
  );
  // 21c-30c zone (0W / 5L, -$4.93 on 20/12/2026) blocked for BOTH Maker & Taker
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: true, priceCents: 28 }).allowed,
    false
  );
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: false, priceCents: 30 }).allowed,
    false
  );
  // 42c-49c allowed ONLY in Maker post_only, blocked in Taker
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: true, priceCents: 44 }).allowed,
    true
  );
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: false, priceCents: 44 }).allowed,
    false
  );
  // 50c-66c allowed in both; >66c blocked in Mid-Round
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: false, priceCents: 50 }).allowed,
    true
  );
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: false, isMakerPostOnly: true, priceCents: 72 }).allowed,
    false
  );
  // Endgame bypasses Mid-Round core ceiling (e.g. 92c allowed)
  assert.equal(
    evaluateMidRoundPriceFloor({ enabled: true, isEndgame: true, isMakerPostOnly: false, priceCents: 92 }).allowed,
    true
  );
});

test("V2.174.0 audit: ETH vs BTC differentiator, fee asymmetry (TP Maker vs BE/SL Taker), and Gemini exit isolation", () => {
  // ETH stricter than BTC when flag enabled
  const eth = resolveSeriesExecutionDifferentiator("KXETH15M", true);
  const btc = resolveSeriesExecutionDifferentiator("KXBTC15M", true);
  assert.equal(eth.extraMinEdgeCents, 2.0);
  assert.equal(eth.maxSpreadCents, 3);
  assert.equal(btc.extraMinEdgeCents, 0);
  assert.equal(btc.maxSpreadCents, 4);
  assert.equal(resolveSeriesExecutionDifferentiator("KXETH15M", false).extraMinEdgeCents, 0);

  // Fee asymmetry: 21c fixed USD buys >2x contracts than 49c, and Taker SL exit costs much more than Maker TP exit
  const lowPxSl = analyzeFeeAsymmetry({
    entryCents: 21,
    exitCents: 10,
    budgetUsd: 2.0,
    entryIsMaker: false,
    exitIsMaker: false,
  });
  const corePxTp = analyzeFeeAsymmetry({
    entryCents: 49,
    exitCents: 66,
    budgetUsd: 2.0,
    entryIsMaker: true,
    exitIsMaker: true,
  });
  assert.ok(lowPxSl.contractsForBudget >= 2 * corePxTp.contractsForBudget);
  assert.ok(lowPxSl.totalFeeUsd > corePxTp.totalFeeUsd);
  assert.ok(lowPxSl.savingsIfMakerExitUsd > 0);

  // Gemini AI isolation blocks SIN ANÁLISIS / ok:false / wait / circuit_breaker_429
  assert.equal(isValidAiPredictionForExecution(null), false);
  assert.equal(isValidAiPredictionForExecution({ ok: false, model: "gemini-2.5-flash", decision: "yes", confidence: 80 }), false);
  assert.equal(isValidAiPredictionForExecution({ ok: true, model: "circuit_breaker_429", decision: "yes", confidence: 80 }), false);
  assert.equal(isValidAiPredictionForExecution({ ok: true, model: "gemini-2.5-flash", decision: "wait", confidence: 70 }), false);
  assert.equal(isValidAiPredictionForExecution({ ok: true, model: "gemini-2.5-flash", decision: "yes", confidence: 0 }), false);
  assert.equal(isValidAiPredictionForExecution({ ok: true, model: "gemini-2.5-flash", decision: "yes", confidence: 72 }), true);

  // Safe defaults: strict floor, staged exit & Gemini isolation are ON (1); ETH stricter filter remains OFF (0)
  assert.equal(DEFAULT_CONFIG.sprint2_strict_price_floor_enabled, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_eth_stricter_filter_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_isolate_gemini_exits_enabled, 1);
  const sanitized = sanitizeCustomPresetSettings({ user_id: 1, ...DEFAULT_CONFIG }, {
    sprint2_strict_price_floor_enabled: 0,
    sprint2_eth_stricter_filter_enabled: 1,
    sprint2_isolate_gemini_exits_enabled: 0,
  });
  assert.equal(sanitized.sprint2_strict_price_floor_enabled, 0);
  assert.equal(sanitized.sprint2_eth_stricter_filter_enabled, 1);
  assert.equal(sanitized.sprint2_isolate_gemini_exits_enabled, 0);
});

test("V2.174.0 audit: dampenOverconfidentParametricProb resolves 99.0% parametric vs 51.2% ML Local divergence outside final 2m", () => {
  const damped = dampenOverconfidentParametricProb({
    parametricProbYes: 0.99,
    mlLocalProbYes: 0.512,
    bookProbYes: 0.51,
    minutesLeft: 8.0,
  });
  assert.equal(damped.isOverconfidentDivergence, true);
  assert.ok(damped.divergencePct >= 47);
  assert.ok(damped.calibratedProbYes < 0.72, `expected dampened < 0.72, got ${damped.calibratedProbYes}`);

  // Inside final 2m Endgame window, genuine locked probability stays intact
  const endgame = dampenOverconfidentParametricProb({
    parametricProbYes: 0.99,
    mlLocalProbYes: 0.512,
    bookProbYes: 0.94,
    minutesLeft: 1.0,
  });
  assert.equal(endgame.isOverconfidentDivergence, false);
  assert.equal(endgame.calibratedProbYes, 0.99);
});

test("V2.174.0 audit: buildAnalyticsSummary calculates exact peak-to-trough Max Drawdown ($ and %)", () => {
  const now = new Date("2026-12-20T13:13:00Z");
  const mkClose = (id: number, ts: string, pnl: number) => ({
    id,
    user_id: 1,
    created_at: ts,
    mode: "live",
    ticker: `KXBTC15M-T${id}`,
    side: pnl >= 0 ? "yes (TP)" : "yes (SL)",
    contracts: 3,
    price_cents: 50,
    cost_usd: 0,
    client_order_id: `cid-${id}`,
    reason: pnl >= 0 ? "TP" : "SL",
    status: "placed",
    pnl_usd: pnl,
  });
  // Equity curve: +5.48 -> +7.25 -> +2.32 (DD = 7.25 - 2.32 = $4.93, baseRef = max(100, 7.25) = 100 -> 4.93%)
  const summary = buildAnalyticsSummary(
    [
      mkClose(1, "2026-12-20T06:10:00Z", 5.48),
      mkClose(2, "2026-12-20T06:40:00Z", 1.77),
      mkClose(3, "2026-12-20T07:10:00Z", -4.93),
    ],
    "live",
    1,
    now
  );
  assert.equal(summary.total_pnl, 2.32);
  assert.equal(summary.max_drawdown_usd, 4.93);
  assert.equal(summary.max_drawdown_pct, 4.93);
});

test("V2.174.0 (15:35 CST): unified price floor blocks weekend_overreaction 26¢–30¢ and Taker fallback <50¢", () => {
  // Unified helper blocks weekend_overreaction 28¢ when flag ON, allows 42¢ Maker, blocks 46¢ Taker fallback
  assert.equal(
    evaluateUnifiedOrderPriceFloor({
      enabled: false,
      source: "weekend_overreaction",
      isMakerPostOnly: true,
      priceCents: 28,
    }).allowed,
    true
  );
  const blockWk = evaluateUnifiedOrderPriceFloor({
    enabled: true,
    source: "weekend_overreaction",
    isMakerPostOnly: true,
    priceCents: 28,
  });
  assert.equal(blockWk.allowed, false);
  assert.match(blockWk.reasonEs, /weekend_overreaction/);

  assert.equal(
    evaluateUnifiedOrderPriceFloor({
      enabled: true,
      source: "weekend_overreaction",
      isMakerPostOnly: true,
      priceCents: 42,
    }).allowed,
    true
  );
  assert.equal(
    evaluateUnifiedOrderPriceFloor({
      enabled: true,
      source: "taker_fallback",
      isMakerPostOnly: false,
      priceCents: 46,
    }).allowed,
    false
  );
  assert.equal(
    evaluateUnifiedOrderPriceFloor({
      enabled: true,
      source: "taker_fallback",
      isMakerPostOnly: false,
      priceCents: 50,
    }).allowed,
    true
  );

  // Inside evaluateWeekendOverreactionEntry directly: flag OFF keeps legacy 25¢ floor, flag ON blocks 26¢–30¢
  const blockState = { ticker: "KXBTC15M-WK", pOpenYesCents: 52, pOpenRecordedAtSec: 840, entered: false };
  const legacyRes = evaluateWeekendOverreactionEntry({
    seriesTicker: "KXBTC15M",
    ticker: "KXBTC15M-WK",
    secondsToExpiry: 600,
    yesBid: 26,
    yesAsk: 28,
    noBid: 72,
    noAsk: 74,
    yesTopDepthUsd: 420,
    noTopDepthUsd: 500,
    spotMove2mPct: 0.05,
    spotMove6mPct: 0.08,
    blockState,
    consecutiveStopLosses: 0,
    todayNetPnlUsd: 0,
    accountBalanceUsd: 500,
    riskPctOfBalance: 2,
    strictPriceFloorEnabled: false,
  });
  assert.equal(legacyRes.ok, true);

  const strictRes = evaluateWeekendOverreactionEntry({
    seriesTicker: "KXBTC15M",
    ticker: "KXBTC15M-WK",
    secondsToExpiry: 600,
    yesBid: 26,
    yesAsk: 28,
    noBid: 72,
    noAsk: 74,
    yesTopDepthUsd: 420,
    noTopDepthUsd: 500,
    spotMove2mPct: 0.05,
    spotMove6mPct: 0.08,
    blockState,
    consecutiveStopLosses: 0,
    todayNetPnlUsd: 0,
    accountBalanceUsd: 500,
    riskPctOfBalance: 2,
    strictPriceFloorEnabled: true,
  });
  assert.equal(strictRes.ok, false);
  assert.match(strictRes.reason, /42¢/);
});

test("V2.174.0 (15:35 CST): planStagedIlliquidExit prevents 7¢->3¢ empty-book sweeps and caps retries", () => {
  assert.equal(DEFAULT_CONFIG.sprint2_staged_exit_enabled, 1);
  const sanitized = sanitizeCustomPresetSettings({ user_id: 1, ...DEFAULT_CONFIG }, { sprint2_staged_exit_enabled: 0 });
  assert.equal(sanitized.sprint2_staged_exit_enabled, 0);

  // Attempt 0 on thin book starts at 0¢ slip with short backoff
  const attempt0 = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 13,
    targetBidCents: 23,
    currentBidCents: 23,
    l2BidDepthContracts: 4,
    spreadCents: 4,
    retryAttempt: 0,
    minutesLeft: 5.0,
  });
  assert.equal(attempt0.action, "fire");
  assert.equal(attempt0.effectiveSlipCents, 0);
  assert.equal(attempt0.limitPriceCents, 23);
  assert.equal(attempt0.bookIsIlliquid, true);
  assert.equal(attempt0.backoffMs, 900);

  // Collapsed empty book (7¢ -> 2¢ while target was 7¢) holds instead of sweeping down to 3¢
  const collapsed = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 13,
    targetBidCents: 7,
    currentBidCents: 2,
    l2BidDepthContracts: 1,
    spreadCents: 8,
    retryAttempt: 1,
    minutesLeft: 4.5,
  });
  assert.equal(collapsed.action, "hold");
  assert.equal(collapsed.bookIsIlliquid, true);
  assert.match(collapsed.reasonEs, /barrida/i);

  // Retry cap reached outside final 60s holds instead of looping worse forever
  const capped = planStagedIlliquidExit({
    enabled: true,
    trigger: "TRAIL",
    contracts: 3,
    targetBidCents: 37,
    currentBidCents: 35,
    l2BidDepthContracts: 2,
    retryAttempt: 4,
    minutesLeft: 3.0,
    maxRetries: 4,
  });
  assert.equal(capped.action, "hold");
  assert.equal(capped.retryCapReached, true);

  // Final 60s urgent exit still fires with bounded slip (never unclipped)
  const urgent = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 3,
    targetBidCents: 23,
    currentBidCents: 20,
    l2BidDepthContracts: 1,
    retryAttempt: 4,
    minutesLeft: 0.7,
    maxRetries: 4,
  });
  assert.equal(urgent.action, "fire");
  assert.ok(urgent.effectiveSlipCents <= 4);

  const auditLine = formatExitSlippageAuditLog({
    trigger: "SL",
    ticker: "KXETH15M-TEST",
    targetBidCents: 7,
    limitCents: 5,
    execCents: 3,
    attempt: 1,
    maxRetries: 4,
    l2BidDepthContracts: 1,
  });
  assert.match(auditLine, /SLIPPAGE EXIT/);
  assert.match(auditLine, /slipReal=-4¢/);
});

test("V2.174.0 (15:35 CST): buildAnalyticsSummary reports daily fees (USD & % of PnL) and manual vs autonomous separation", () => {
  const now = new Date("2026-12-20T21:35:00Z"); // 15:35 CST
  const trades = [
    // Manual synced entry + loss (-$3.07)
    {
      id: 1, user_id: 1, created_at: "2026-12-20T13:40:00Z", mode: "live",
      ticker: "KXETH15M-MAN", side: "yes", contracts: 13, price_cents: 25, cost_usd: 3.25,
      client_order_id: "m1", reason: "SINCRONIZADO KALSHI MANUAL", status: "placed", pnl_usd: 0,
    },
    {
      id: 2, user_id: 1, created_at: "2026-12-20T13:40:55Z", mode: "live",
      ticker: "KXETH15M-MAN", side: "yes (SL)", contracts: 13, price_cents: 3, cost_usd: 0,
      client_order_id: "m2", reason: "SL manual", status: "placed", pnl_usd: -3.07,
    },
    // Autonomous BTC Maker win (+$2.44)
    {
      id: 3, user_id: 1, created_at: "2026-12-20T16:10:00Z", mode: "live",
      ticker: "KXBTC15M-AUTO", side: "yes", contracts: 4, price_cents: 50, cost_usd: 2.0,
      client_order_id: "a1", reason: "[Maker 1.75%] AUTÓMATA PRO", status: "placed", pnl_usd: 0,
    },
    {
      id: 4, user_id: 1, created_at: "2026-12-20T16:15:00Z", mode: "live",
      ticker: "KXBTC15M-AUTO", side: "yes (TP)", contracts: 4, price_cents: 80, cost_usd: 0,
      client_order_id: "a2", reason: "TP Maker", status: "placed", pnl_usd: 2.44,
    },
  ];
  const summary = buildAnalyticsSummary(trades, "live", 1, now);
  assert.equal(summary.today_pnl, -0.63);
  assert.equal(summary.manual_impact_usd, -3.07);
  assert.equal(summary.manual_today_usd, -3.07);
  assert.equal(summary.autonomous_pnl_usd, 2.44);
  assert.equal(summary.autonomous_today_pnl_usd, 2.44);
  assert.ok(summary.execution_quality.fees_today_usd > 0);
  assert.ok(summary.execution_quality.fees_today_taker_usd > summary.execution_quality.fees_today_maker_usd);
  assert.ok(summary.execution_quality.fees_today_pct_of_pnl > 0);
});

test("V2.175.0: shouldSuppressDemoLogInLive silences DEMO INFO/WARN logs during LIVE while keeping ERRORs visible", () => {
  assert.equal(
    shouldSuppressDemoLogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "INFO",
      msg: "[DEMO] Evaluando mercado KXBTC15M...",
    }),
    true
  );
  assert.equal(
    shouldSuppressDemoLogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "WARN",
      msg: "[DEMO] Spread demasiado alto",
    }),
    true
  );
  // Real non-503 ERROR in DEMO remains visible
  assert.equal(
    shouldSuppressDemoLogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "ERROR",
      msg: "[DEMO] Excepción inesperada en parseo JSON",
    }),
    false
  );
  // Shadow 503 ERROR is still suppressed
  assert.equal(
    shouldSuppressDemoLogInLive({
      isAdminDemoShadow: true,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "ERROR",
      msg: "[DEMO] HTTP 503 CloudFront Service Unavailable",
    }),
    true
  );
  // Primary LIVE bot logs are never suppressed
  assert.equal(
    shouldSuppressDemoLogInLive({
      isAdminDemoShadow: false,
      mainBotMode: "live",
      silenceEnabled: true,
      level: "INFO",
      msg: "Orden Maker colocada",
    }),
    false
  );
});

test("V2.175.0: computeEmpiricalCalibration reports OOS |EV prometido - EV real|, permutation p-value, and lot-size alert", () => {
  // Too few samples -> lot-size alert warns before scaling lot size
  const fewCal = computeEmpiricalCalibration([], []);
  assert.equal(fewCal.ev_kpi_passed, false);
  assert.ok(fewCal.lot_size_alert_es && fewCal.lot_size_alert_es.length > 0);

  // Build 40 resolved LIVE pairs where model consistently overpromises EV (+20c edge vs ~50% actual WR)
  const entryRows: any[] = [];
  const closedRows: any[] = [];
  const baseTs = Date.UTC(2026, 11, 15, 0, 0, 0);
  for (let i = 0; i < 40; i++) {
    const ticker = `KXBTC15M-CAL-${i}`;
    const entryAt = new Date(baseTs + i * 900_000).toISOString();
    const closeAt = new Date(baseTs + i * 900_000 + 890_000).toISOString();
    const won = i % 2 === 0; // 50% actual WR at 52c entry => EV_real ~ -2c
    entryRows.push({
      id: i * 2 + 1,
      user_id: 1,
      created_at: entryAt,
      mode: "live",
      ticker,
      side: "yes",
      contracts: 2,
      price_cents: 52,
      cost_usd: 1.04,
      pnl_usd: 0,
      status: "placed",
      reason: "[Maker] +EV +20.0¢",
      predicted_prob_yes: 0.72,
      model_probs: { ensemble: 0.72 },
    });
    closedRows.push({
      id: i * 2 + 2,
      user_id: 1,
      created_at: closeAt,
      mode: "live",
      ticker,
      side: won ? "yes (SETTLE WIN)" : "yes (SETTLE LOSS)",
      contracts: 2,
      price_cents: won ? 100 : 0,
      cost_usd: 0,
      pnl_usd: won ? 0.96 : -1.04,
      status: "placed",
      reason: won ? "LIQUIDACIÓN KALSHI (GANADA)" : "LIQUIDACIÓN KALSHI (PERDIDA)",
    });
  }
  const cal = computeEmpiricalCalibration(entryRows, closedRows);
  assert.ok(cal.ev_promised_avg_cents !== null && cal.ev_realized_avg_cents !== null);
  assert.ok(cal.ev_gap_abs_cents !== null && cal.ev_gap_abs_cents >= 2.0);
  assert.equal(cal.ev_kpi_passed, false);
  assert.ok(cal.permutation_p_value !== null);
  assert.ok(cal.lot_size_alert_es && /NO subir tamaño de lote/i.test(cal.lot_size_alert_es));
});

test("V2.175.0: planStagedIlliquidExit treats empty L2 bid book (0 depth) as illiquid", () => {
  const emptyBook = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 5,
    targetBidCents: 7,
    currentBidCents: 2, // below hardFloorCents=3 (7 - 4)
    l2BidDepthContracts: 0,
    spreadCents: 10,
    retryAttempt: 1,
    minutesLeft: 4.0,
  });
  assert.equal(emptyBook.bookIsIlliquid, true);
  assert.equal(emptyBook.action, "hold");
  assert.match(emptyBook.reasonEs, /barrida/i);
});

test("V2.176.0: exposes all 9 Sprint 2 flags in UI/backup/defaults (5 ON, 4 OFF) and persists toggles cleanly", () => {
  const expectedDefaults: Record<string, number> = {
    sprint2_staged_exit_enabled: 1,
    sprint2_strict_price_floor_enabled: 1,
    sprint2_isolate_gemini_exits_enabled: 1,
    sprint2_silence_demo_503_in_live: 1,
    sprint2_markout_logging_enabled: 1,
    sprint2_phase_a_maker_enabled: 0,
    sprint2_phase_d_twap_enabled: 0,
    sprint2_calibrator_enabled: 0,
    sprint2_eth_stricter_filter_enabled: 0,
  };

  for (const [k, v] of Object.entries(expectedDefaults)) {
    assert.equal((DEFAULT_CONFIG as Record<string, unknown>)[k], v, `DEFAULT_CONFIG.${k} must be ${v}`);
  }

  const html = fs.readFileSync("templates/index.html", "utf8");
  const appLive = fs.readFileSync("public/app-live.js", "utf8");
  const cfgJson = JSON.parse(fs.readFileSync("public/kalshi-config-ganadora-btc-eth-24x7.json", "utf8"));
  assert.equal(cfgJson.app_version, "2.176.0");

  for (const [k, v] of Object.entries(expectedDefaults)) {
    assert.ok(html.includes(`id="cfg_${k}"`), `index.html missing cfg_${k}`);
    assert.ok(appLive.includes(`"${k}"`), `app-live.js syncFormFromConfig missing ${k}`);
    assert.ok(appLive.includes(`numVal("cfg_${k}")`), `app-live.js collectConfigPayload missing ${k}`);
    assert.equal(cfgJson.config[k], v, `kalshi-config JSON config.${k} must be ${v}`);
  }

  // Persistence round-trip via saveConfig/getConfig
  const uid = 9986;
  saveConfig({ sprint2_staged_exit_enabled: 0, sprint2_strict_price_floor_enabled: 0, sprint2_phase_a_maker_enabled: 1 }, uid);
  const loaded = getConfig(uid);
  assert.equal(loaded.sprint2_staged_exit_enabled, 0);
  assert.equal(loaded.sprint2_strict_price_floor_enabled, 0);
  assert.equal(loaded.sprint2_phase_a_maker_enabled, 1);
});

test("V2.176.0: hides [INFO] [DEMO] 15m diagnostics and worker start logs from LIVE log queries while keeping real ERRORs", () => {
  const uid = 9987;
  saveConfig({ mode: "live", sprint2_silence_demo_503_in_live: 1 }, uid);

  logEvent("INFO", "[DEMO] 📊 [DIAGNÓSTICO 15M DEMO · smart_15m_automaton] 0 entradas en 15m", uid);
  logEvent("INFO", "[DEMO] 🧪 Worker Demo paralelo iniciado: gestiona posiciones Demo.", uid);
  logEvent("WARN", "[DEMO] Spread demasiado alto en KXETH15M", uid);
  logEvent("ERROR", "[DEMO] HTTP 503 CloudFront Service Unavailable", uid);
  logEvent("ERROR", "[DEMO] Fallo real de validación JSON", uid);
  logEvent("INFO", "📊 [DIAGNÓSTICO 15M LIVE · smart_15m_automaton] 1 entrada en 15m", uid);

  assert.equal(
    shouldHideDemoLogRowInLive("INFO", "[DEMO] 📊 [DIAGNÓSTICO 15M DEMO · smart_15m_automaton]...", {
      mode: "live",
      sprint2_silence_demo_503_in_live: 1,
    }),
    true
  );

  const recentLive = getRecentLogs(150, uid);
  assert.equal(recentLive.length, 2, `expected only LIVE diagnostic + real DEMO ERROR, got: ${JSON.stringify(recentLive)}`);
  assert.ok(recentLive.some((r) => r.message.includes("DIAGNÓSTICO 15M LIVE")));
  assert.ok(recentLive.some((r) => r.level === "ERROR" && r.message.includes("validación JSON")));
  assert.ok(!recentLive.some((r) => r.message.includes("DIAGNÓSTICO 15M DEMO")));
  assert.ok(!recentLive.some((r) => r.message.includes("Worker Demo paralelo")));
  assert.ok(!recentLive.some((r) => r.message.includes("CloudFront")));

  const filteredLive = getFilteredLogs(150, uid, "ALL", "");
  assert.equal(filteredLive.length, 2);

  // When switch is turned OFF (0), all 6 rows become visible again
  saveConfig({ mode: "live", sprint2_silence_demo_503_in_live: 0 }, uid);
  assert.equal(getRecentLogs(150, uid).length, 6);
});



