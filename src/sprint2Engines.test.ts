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
  canEnterRoundWithPhaseSplit,
  classifySprint2Phase,
  computeTwap60sBounds,
  evaluatePhaseAMakerQuote,
  evaluatePhaseDTwap60sEntry,
  kalshiRoundedFeeCentsPerContract,
  MicrostructureMarkoutTracker,
  shouldCancelPhaseAMakerToxicFlow,
} from "./sprint2Engines.js";
import { computeWeightedBrtiProxy } from "./brtiStream.js";
import { DEFAULT_CONFIG, savePersistedGeminiQuotaState } from "./database.js";
import { isGeminiMonthlySpendCapExhausted, runGeminiMarketPrediction } from "./aiTrader.js";
import { shouldSuppressDemo503LogInLive } from "./botEngine.js";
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
