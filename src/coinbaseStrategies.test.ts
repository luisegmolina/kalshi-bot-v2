import test from "node:test";
import assert from "node:assert/strict";
import type { CryptoCandle } from "./cryptoIndicators.js";
import type { CryptoRegimeDecision } from "./cryptoRegimeEngine.js";
import {
  computeCoinbaseOrderFeeUsd,
  computeS1NetBreakEvenStop,
  DEFAULT_CFM_PRODUCT_SPECS,
  DEFAULT_COINBASE_FEE_MODEL,
  evaluateBreakoutEntryAtBarClose,
  evaluateBreakoutOpenPositionStep,
  sizeBreakoutPosition,
  type S1OpenPositionState,
} from "./coinbaseBreakoutStrategy.js";
import {
  computeS2HardStopPrice,
  evaluateRangeMakerOpenPositionStep,
  evaluateRangeMakerQuotes,
  repriceRejectedPostOnlyOrder,
  resolvePostOnlyLimitPrice,
  type S2OpenPositionState,
} from "./coinbaseRangeMakerStrategy.js";

function makeRegimeDecision(
  regime: CryptoRegimeDecision["regime"],
  slope4hPct = 0.45
): CryptoRegimeDecision {
  return {
    regime,
    rawRegime: regime,
    reason: `mock_${regime}`,
    s1Allowed: regime === "TREND_UP" || regime === "TREND_DOWN",
    s1Direction: regime === "TREND_UP" ? "LONG" : regime === "TREND_DOWN" ? "SHORT" : null,
    s2Allowed: regime === "RANGE_CALM",
    stopAtrTightenMult: regime === "VOL_SHOCK" ? 0.7 : 1.0,
    hysteresisState: { confirmedRegime: regime, candidateRegime: null, candidateCount: 0 },
    metrics: {
      emaFast1h: 70200,
      emaSlow1h: 69800,
      emaFast4h: 70100,
      emaSlow4h: 69500,
      slope4hPct,
      atr15m: 220,
      atrPct15m: 0.31,
      atrPct1h: 0.75,
      adx1h: regime === "RANGE_CALM" ? 14 : 28,
      plusDi1h: regime === "TREND_DOWN" ? 14 : 29,
      minusDi1h: regime === "TREND_DOWN" ? 30 : 13,
      bbBandwidthPct15m: 0.9,
      bbWidthPercentile15m: 25,
      volBurstRatio15m: 1.0,
    },
  };
}

/**
 * Builds deterministic 15m candles with wide volatility first (so rolling BB percentile establishes a high baseline),
 * followed by tight compression, then a final breakout bar at index `length - 1`.
 */
function buildBreakoutCandles(direction: "LONG" | "SHORT"): CryptoCandle[] {
  const startTs = Date.UTC(2026, 5, 1, 0, 0, 0) / 1000; // 00:00 UTC
  const out: CryptoCandle[] = [];
  const base = 70_000;

  // Bars 0..59: moderate/wide oscillation (+/- 550)
  for (let i = 0; i < 60; i++) {
    const wave = Math.sin(i * 0.55) * 550;
    const prevWave = i > 0 ? Math.sin((i - 1) * 0.55) * 550 : 0;
    const open = base + prevWave;
    const close = base + wave;
    out.push({
      ts: startTs + i * 900,
      open,
      high: Math.max(open, close) + 260,
      low: Math.min(open, close) - 260,
      close,
      volume: 100,
    });
  }

  // Bars 60..84: tight compression (+/- 65)
  for (let i = 60; i < 85; i++) {
    const wave = Math.sin(i * 0.8) * 65;
    const prevWave = Math.sin((i - 1) * 0.8) * 65;
    const open = base + prevWave;
    const close = base + wave;
    out.push({
      ts: startTs + i * 900,
      open,
      high: Math.max(open, close) + 35,
      low: Math.min(open, close) - 35,
      close,
      volume: 100,
    });
  }

  // Bar 85: decisive Donchian breakout with volume >= 1.35x and clean wick <= 45%
  const breakoutTs = startTs + 85 * 900;
  if (direction === "LONG") {
    out.push({
      ts: breakoutTs,
      open: 70_040,
      low: 70_010,
      close: 70_340,
      high: 70_390, // range = 380, upper wick = 50 -> 13.1% <= 45%
      volume: 185, // ~1.8x SMA20
    });
  } else {
    out.push({
      ts: breakoutTs,
      open: 69_960,
      high: 69_990,
      close: 69_660,
      low: 69_610, // range = 380, lower wick = 50 -> 13.1% <= 45%
      volume: 185,
    });
  }

  return out;
}

/**
 * Builds deterministic calm-range 15m candles starting at `00:00 UTC` that dip into lower 2.0σ band with low RSI(14),
 * or rally into upper 2.0σ band with high RSI(14).
 */
function buildRangeExtremityCandles(extremity: "OVERSOLD" | "OVERBOUGHT"): CryptoCandle[] {
  const startTs = Date.UTC(2026, 5, 2, 0, 0, 0) / 1000; // Exact 00:00 UTC session start
  const out: CryptoCandle[] = [];
  const base = 2_000; // ETH ~$2,000

  // Bars 0..29: gentle oscillation around $2,000 (+/- $1.50) with heavy volume so 00:00 UTC VWAP stays anchored near $2,000
  for (let i = 0; i < 30; i++) {
    const off = (i % 2 === 0 ? 1 : -1) * 1.5;
    const open = base - off;
    const close = base + off;
    out.push({
      ts: startTs + i * 900,
      open,
      high: Math.max(open, close) + 1.0,
      low: Math.min(open, close) - 1.0,
      close,
      volume: 500,
    });
  }

  // Bars 30..35: 6 consecutive pullbacks/pushes pushing RSI(14) past 36 / 64 and touching 2.0σ band
  let price = out[out.length - 1].close;
  const step = extremity === "OVERSOLD" ? -5.5 : 6.0;
  for (let i = 30; i < 36; i++) {
    const open = price;
    const close = price + step;
    price = close;
    out.push({
      ts: startTs + i * 900,
      open,
      high: Math.max(open, close) + 1.0,
      low: Math.min(open, close) - 1.0,
      close,
      volume: 120,
    });
  }

  return out;
}

test("F2 — S1 Breakout Strategy: filters, sizing, 2x leverage cap, 1.25x rounding omission, Net BE, Trailing & Cooldown", async (t) => {
  await t.test("CFM fee model enforces $0.15/contract minimum floor vs bps accurately", () => {
    // 1 ETH nano contract @ $2,000 (0.10 ETH = $200 notional): 2 bps = $0.04 < $0.15 floor -> $0.15!
    const ethMakerFee = computeCoinbaseOrderFeeUsd(200, 1, "maker", DEFAULT_COINBASE_FEE_MODEL);
    assert.equal(ethMakerFee, 0.15);

    // 10 BTC nano contracts @ $70,000 (0.10 BTC = $7,000 notional): 5 bps taker = $3.50 > $1.50 floor -> $3.50!
    const btcTakerFee = computeCoinbaseOrderFeeUsd(7_000, 10, "taker", DEFAULT_COINBASE_FEE_MODEL);
    assert.ok(Math.abs(btcTakerFee - 3.5) < 1e-9);
  });

  await t.test("S1 validates 4h regime alignment, compression, Donchian breakout, volume >= 1.35x, wick <= 45%, spread <= 8bps, and cooldown", () => {
    const btcSpec = DEFAULT_CFM_PRODUCT_SPECS.BTC;
    const upCandles = buildBreakoutCandles("LONG");

    // Valid LONG setup
    const okLong = evaluateBreakoutEntryAtBarClose({
      candles15m: upCandles,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.5,
      s1CapitalUsd: 3_150,
      product: btcSpec,
    });
    assert.equal(okLong.action, "ENTER");
    assert.equal(okLong.side, "LONG");
    assert.equal(okLong.executeOnNextBarOpen, true);
    assert.equal(okLong.expectedExecOpenTs, upCandles[upCandles.length - 1].ts + 900);
    assert.ok(okLong.sizing && okLong.sizing.contracts >= 1);
    assert.equal(okLong.sizing!.initialStopPrice % btcSpec.priceIncrement, 0); // $5 tick aligned

    // Blocked in RANGE_CALM / VOL_SHOCK / opposing TREND_DOWN
    const blockedRange = evaluateBreakoutEntryAtBarClose({
      candles15m: upCandles,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.05),
      spreadBps: 3.5,
      s1CapitalUsd: 3_150,
      product: btcSpec,
    });
    assert.equal(blockedRange.action, "SKIP");
    assert.match(blockedRange.reason, /regime_blocked/);

    // Blocked by spread > 8 bps
    const blockedSpread = evaluateBreakoutEntryAtBarClose({
      candles15m: upCandles,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 9.2,
      s1CapitalUsd: 3_150,
      product: btcSpec,
    });
    assert.equal(blockedSpread.action, "SKIP");
    assert.match(blockedSpread.reason, /spread_exceeded/);

    // Blocked by low relative volume (< 1.35x)
    const lowVolCandles = upCandles.map((c, idx) =>
      idx === upCandles.length - 1 ? { ...c, volume: 110 } : c
    );
    const blockedVol = evaluateBreakoutEntryAtBarClose({
      candles15m: lowVolCandles,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.5,
      s1CapitalUsd: 3_150,
      product: btcSpec,
    });
    assert.equal(blockedVol.action, "SKIP");
    assert.match(blockedVol.reason, /low_relative_volume/);

    // Blocked by adverse upper rejection wick (> 35% of bar range)
    const bigWickCandles = upCandles.map((c, idx) =>
      idx === upCandles.length - 1
        ? { ...c, open: 70_040, low: 70_020, close: 70_260, high: 70_620 } // range 600, upper wick 360 = 60% > 35%
        : c
    );
    const blockedWick = evaluateBreakoutEntryAtBarClose({
      candles15m: bigWickCandles,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.5,
      s1CapitalUsd: 3_150,
      product: btcSpec,
      config: { minBodyToRangeRatio: 0.3 },
    });
    assert.equal(blockedWick.action, "SKIP");
    assert.match(blockedWick.reason, /adverse_wick_too_large/);

    // Blocked by post-SL anti-whipsaw cooldown (3 bars elapsed < 6 required)
    const lastBarTs = upCandles[upCandles.length - 1].ts;
    const blockedCooldown = evaluateBreakoutEntryAtBarClose({
      candles15m: upCandles,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.5,
      s1CapitalUsd: 3_150,
      product: btcSpec,
      lastSlExitBarTs: lastBarTs - 3 * 900,
    });
    assert.equal(blockedCooldown.action, "SKIP");
    assert.equal(blockedCooldown.reason, "post_sl_cooldown");

    // Valid SHORT setup in TREND_DOWN
    const downCandles = buildBreakoutCandles("SHORT");
    const okShort = evaluateBreakoutEntryAtBarClose({
      candles15m: downCandles,
      regimeDecision: makeRegimeDecision("TREND_DOWN", -0.55),
      spreadBps: 4.0,
      s1CapitalUsd: 3_150,
      product: btcSpec,
    });
    assert.equal(okShort.action, "ENTER");
    assert.equal(okShort.side, "SHORT");
  });

  await t.test("S1 sizing enforces 1% risk, <= 2.0x leverage cap, overnight margin, and omits trade when rounding > 1.25x risk", () => {
    const btcSpec = DEFAULT_CFM_PRODUCT_SPECS.BTC;
    const solSpec = DEFAULT_CFM_PRODUCT_SPECS.SOL;

    // 1. Tight stop -> raw contracts would exceed 2.0x leverage; must clamp to <= 2.0x leverage!
    const cappedLev = sizeBreakoutPosition({
      side: "LONG",
      entryPrice: 70_000,
      atrPrice: 80, // very small ATR -> minStructuralStop 0.40% = $280 ($2.80/ct), 31.50 / ~3.6 = ~9 contracts ($6,300 <= 2.0x of $3,150)
      s1CapitalUsd: 2_000, // 2.0x cap = $4,000 -> max 5 BTC contracts ($3,500)
      product: btcSpec,
    });
    assert.equal(cappedLev.ok, true);
    assert.ok(cappedLev.effectiveLeverage <= 2.0);
    assert.equal(cappedLev.contracts, 5);

    // 2. SOL SHORT overnight margin rate is 55.975% -> max safe leverage is 0.95 / 0.55975 = ~1.697x (< 2.0x)
    const solShortCapped = sizeBreakoutPosition({
      side: "SHORT",
      entryPrice: 100, // 1 contract = 5 SOL = $500 notional
      atrPrice: 0.1, // minStructuralStop 0.40% = $0.40 -> $2.80/ct -> raw ~11.25 contracts, clamped to 10 ($5,000) by overnight margin!
      s1CapitalUsd: 3_150,
      product: solSpec,
    });
    assert.equal(solShortCapped.ok, true);
    assert.ok(solShortCapped.requiredMarginUsd <= 3_150 * 0.95 + 1e-6);
    assert.equal(solShortCapped.contracts, 10);

    // 3. Omission by contract rounding > 1.25x target risk:
    // Small S1 capital ($1,000 -> 1% targetRisk = $10.00, 1.25x max = $12.50), high BTC ATR ($1,200 -> 1.5x ATR = $1,800 -> $18 loss on 1 contract > $12.50)
    const omittedRounding = sizeBreakoutPosition({
      side: "LONG",
      entryPrice: 70_000,
      atrPrice: 1_200,
      s1CapitalUsd: 1_000,
      product: btcSpec,
    });
    assert.equal(omittedRounding.ok, false);
    assert.equal(omittedRounding.reason, "rounding_risk_exceeds_1.25x");
  });

  await t.test("S1 position manager executes Net Break-Even (+1.2R), Partial TP (+1.5R), ATR Trail (2.0x), and worst-case SL-first", () => {
    const ethSpec = DEFAULT_CFM_PRODUCT_SPECS.ETH; // 0.10 ETH, $0.50 tick
    const basePos: S1OpenPositionState = {
      asset: "ETH",
      productId: ethSpec.productId,
      side: "LONG",
      entryPrice: 2_000,
      entryTs: 1_000_000,
      initialContracts: 5,
      remainingContracts: 5,
      initialStopPrice: 1_970, // 1R = $30
      activeStopPrice: 1_970,
      initialRPrice: 30,
      partialTaken: false,
      beArmed: false,
      trailingArmed: false,
      highestPriceSinceEntry: 2_000,
      lowestPriceSinceEntry: 2_000,
      entryFeeRemainingUsd: 0.75, // 5 * $0.15 floor
      accruedFundingCostUsd: 0.5, // $0.50 funding paid
    };

    // Net Break-Even check: must strictly exceed $2,000 to cover entry fee ($0.75) + exit fee ($0.75) + funding ($0.50) + slippage buffer
    const netBe = computeS1NetBreakEvenStop(basePos, ethSpec, DEFAULT_COINBASE_FEE_MODEL);
    assert.ok(netBe >= 2_004.5, `Expected net BE >= 2004.5, got ${netBe}`);
    assert.equal(netBe % ethSpec.priceIncrement, 0);

    const mgrConfig = {
      netBreakEvenTriggerR: 1.2,
      enablePartialTp: true,
      partialTpTriggerR: 1.5,
      partialTpFraction: 0.4,
      trailActivationR: 1.5,
      trailAtrMult: 2.0,
      maxProfitCapR: 5.0,
    };

    // Step 1: Bar reaches +1.25R ($2,037.50 < +1.5R $2,045) -> arms Net Break-Even without partial exit yet
    const stepBe = evaluateBreakoutOpenPositionStep({
      position: basePos,
      bar: { ts: 1_000_900, open: 2_002, high: 2_038, low: 2_001, close: 2_032, volume: 100 },
      atr15m: 20,
      product: ethSpec,
      config: mgrConfig,
    });
    assert.equal(stepBe.action, "UPDATE_STOP");
    assert.equal(stepBe.updatedPosition.beArmed, true);
    assert.ok(stepBe.updatedPosition.activeStopPrice >= netBe);

    // Step 2: Bar reaches +1.6R ($2,048 >= $2,045) and rallies to $2,065 -> takes 40% partial (2 of 5 contracts) AND trails 2.0x ATR ($40 below $2,065 = $2,025)
    const stepPartial = evaluateBreakoutOpenPositionStep({
      position: stepBe.updatedPosition,
      bar: { ts: 1_001_800, open: 2_032, high: 2_065, low: 2_030, close: 2_058, volume: 150 },
      atr15m: 20,
      product: ethSpec,
      config: mgrConfig,
    });
    assert.equal(stepPartial.action, "PARTIAL_EXIT");
    assert.equal(stepPartial.exitReason, "PARTIAL_TP_1_5R");
    assert.equal(stepPartial.exitContracts, 2);
    assert.equal(stepPartial.updatedPosition.remainingContracts, 3);
    assert.equal(stepPartial.updatedPosition.trailingArmed, true);
    assert.equal(stepPartial.updatedPosition.activeStopPrice, 2_025);

    // Step 3: Worst-case intrabar priority — if a crazy bar hits BOTH activeStopPrice ($2,025) AND +5R ($2,150), STOP wins!
    const stepWorstCase = evaluateBreakoutOpenPositionStep({
      position: stepPartial.updatedPosition,
      bar: { ts: 1_002_700, open: 2_055, high: 2_160, low: 2_020, close: 2_140, volume: 300 },
      atr15m: 20,
      product: ethSpec,
      config: mgrConfig,
    });
    assert.equal(stepWorstCase.action, "FULL_EXIT");
    assert.equal(stepWorstCase.exitReason, "TRAIL_STOP");
    assert.equal(stepWorstCase.exitPrice, 2_025);
    assert.equal(stepWorstCase.triggersSlCooldown, false);
  });
});

test("F2 — S2 Range Maker Strategy: RANGE_CALM gate, post_only repricing, 2 layers <=1% risk, Hard SL, Time-Stop & Anti-Lookahead", async (t) => {
  const ethSpec = DEFAULT_CFM_PRODUCT_SPECS.ETH;

  await t.test("blocks outside RANGE_CALM with cancelPendingEntries=true and blocks SHORT by default", () => {
    const oversoldCandles = buildRangeExtremityCandles("OVERSOLD");

    const inTrend = evaluateRangeMakerQuotes({
      candles15m: oversoldCandles,
      regimeDecision: makeRegimeDecision("TREND_DOWN", -0.5),
      bestBid: 1966.5,
      bestAsk: 1967.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
    });
    assert.equal(inTrend.armed, false);
    assert.equal(inTrend.cancelPendingEntries, true);
    assert.match(inTrend.reason, /regime_not_range_calm/);

    // Overbought in RANGE_CALM with allowShort=false (default) -> disarmed
    const overboughtCandles = buildRangeExtremityCandles("OVERBOUGHT");
    const shortBlocked = evaluateRangeMakerQuotes({
      candles15m: overboughtCandles,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.02),
      bestBid: 2032.5,
      bestAsk: 2033.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
    });
    assert.equal(shortBlocked.armed, false);
    assert.equal(shortBlocked.reason, "short_disabled_in_s2");

    // Overbought with allowShort=true -> arms SHORT post_only layers
    const shortAllowed = evaluateRangeMakerQuotes({
      candles15m: overboughtCandles,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.02),
      bestBid: 2032.5,
      bestAsk: 2033.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
      config: { allowShort: true },
    });
    assert.equal(shortAllowed.armed, true);
    assert.equal(shortAllowed.side, "SHORT");
  });

  await t.test("arms 1 layer by default and up to 2 staggered post_only layers in RANGE_CALM with total risk <= 1.0% of S2 capital and reports R:R", () => {
    const oversoldCandles = buildRangeExtremityCandles("OVERSOLD");
    const defaultQuote = evaluateRangeMakerQuotes({
      candles15m: oversoldCandles,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.01),
      bestBid: 1966.5,
      bestAsk: 1967.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
    });
    assert.equal(defaultQuote.armed, true);
    assert.equal(defaultQuote.layers.length, 1);

    const quote = evaluateRangeMakerQuotes({
      candles15m: oversoldCandles,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.01),
      bestBid: 1966.5,
      bestAsk: 1967.5,
      s2CapitalUsd: 2_100, // 1.0% budget = $21.00
      product: ethSpec,
      config: { maxLayers: 2, maxTotalRiskPct: 0.01, minEffectiveRr: 0.65 },
    });

    assert.equal(quote.armed, true);
    assert.equal(quote.side, "LONG");
    assert.equal(quote.layers.length, 2);
    assert.ok(quote.totalPlannedRiskUsd <= 21.0 + 1e-6, `Expected total risk <= $21, got ${quote.totalPlannedRiskUsd}`);
    assert.ok(quote.layers[0].limitPrice > quote.layers[1].limitPrice, "Layer 2 (2.6 sigma) must sit below Layer 1 (2.0 sigma)");
    for (const layer of quote.layers) {
      assert.equal(layer.postOnly, true);
      assert.ok(layer.limitPrice < 1967.5, "BUY post_only must sit strictly below bestAsk");
      assert.ok(layer.effectiveRr >= 0.65);
      assert.equal(layer.timeStopBars15m, 16);
    }
  });

  await t.test("post_only repricer steps 1 tick up to N retries and omits when crossing persists", () => {
    // Desired BUY at 2001.0 when bestAsk is 2000.0 ($0.50 tick):
    // Retry 0: 2001.0 (crosses) -> Retry 1: 2000.5 (crosses) -> Retry 2: 2000.0 (crosses) -> Retry 3: 1999.5 (< 2000.0 OK!)
    const ok3 = resolvePostOnlyLimitPrice({
      desiredPrice: 2001.0,
      orderSide: "BUY",
      bestBid: 1999.5,
      bestAsk: 2000.0,
      priceIncrement: 0.5,
      maxRetries: 3,
    });
    assert.equal(ok3.accepted, true);
    assert.equal(ok3.limitPrice, 1999.5);
    assert.equal(ok3.retriesUsed, 3);

    // With maxRetries=2, 2001.0 -> 2000.5 -> 2000.0 still >= bestAsk (2000.0) -> OMIT!
    const fail2 = resolvePostOnlyLimitPrice({
      desiredPrice: 2001.0,
      orderSide: "BUY",
      bestBid: 1999.5,
      bestAsk: 2000.0,
      priceIncrement: 0.5,
      maxRetries: 2,
    });
    assert.equal(fail2.accepted, false);
    assert.equal(fail2.reason, "post_only_max_retries_exceeded");

    // Exchange rejection repricer steps 1 tick and stops at maxRetries
    const r1 = repriceRejectedPostOnlyOrder({
      rejectedPrice: 2000.0,
      orderSide: "BUY",
      bestBid: 1999.0,
      bestAsk: 1999.5,
      priceIncrement: 0.5,
      priorRejectCount: 0,
      maxRetries: 2,
    });
    assert.equal(r1.accepted, true);
    assert.equal(r1.limitPrice, 1999.0);

    const rExhausted = repriceRejectedPostOnlyOrder({
      rejectedPrice: 1999.0,
      orderSide: "BUY",
      bestBid: 1998.0,
      bestAsk: 1998.5,
      priceIncrement: 0.5,
      priorRejectCount: 2,
      maxRetries: 2,
    });
    assert.equal(rExhausted.accepted, false);
  });

  await t.test("Hard SL chooses closer of 3.2 sigma vs 1.8x ATR floored by minHardStopPct, and open S2 enforces Time-Stop & regime exit", () => {
    const closerCfg = { hardStopMode: "closer_of_sigma_atr" as const, hardStopAtrMult: 1.8, minHardStopPct: 0.0045 };
    // Case A: 3.2 sigma is closer ($12) than 1.8x ATR ($25), both > minFloor ($9) -> 3.2_sigma wins
    const slSigma = computeS2HardStopPrice({
      entryPrice: 2000, // 2.0 sigma = 2000 when middle = 2020, std = 10 -> 3.2 sigma = 1988 ($12 dist)
      side: "LONG",
      bbMiddle: 2020,
      bbStdPop: 10,
      atr15m: 14, // 1.8x ATR = $25.20
      product: ethSpec,
      config: closerCfg,
    });
    assert.equal(slSigma.governingRule, "3.2_sigma");
    assert.equal(slSigma.hardStopPrice, 1988);

    // Case B: 1.8x ATR is closer ($10.80) than 3.2 sigma ($24) -> 1.8_atr wins
    const slAtr = computeS2HardStopPrice({
      entryPrice: 2000,
      side: "LONG",
      bbMiddle: 2040,
      bbStdPop: 20, // 3.2 sigma = 1976 ($24 dist)
      atr15m: 6, // 1.8x ATR = $10.80
      product: ethSpec,
      config: closerCfg,
    });
    assert.equal(slAtr.governingRule, "1.8_atr");
    assert.equal(slAtr.hardStopPrice, 1989);

    // Case C: Ultra-tight bands where both < minHardStopPct (0.45% of $2,000 = $9.00) -> min_floor wins
    const slFloor = computeS2HardStopPrice({
      entryPrice: 2000,
      side: "LONG",
      bbMiddle: 2004,
      bbStdPop: 2,
      atr15m: 2,
      product: ethSpec,
      config: closerCfg,
    });
    assert.equal(slFloor.governingRule, "min_floor");
    assert.equal(slFloor.hardStopPrice, 1991);

    // Open position: Maker TP requires STRICT cross (high === tpLimitPrice does NOT fill; high > tpLimitPrice fills)
    const openS2: S2OpenPositionState = {
      asset: "ETH",
      productId: ethSpec.productId,
      side: "LONG",
      avgEntryPrice: 1970,
      entryTs: 1_000_000,
      contracts: 4,
      filledLayers: 1,
      tpLimitPrice: 1995,
      activeHardStopPrice: 1958,
      barsHeld15m: 15,
      entryFeesPaidUsd: 0.6,
      accruedFundingCostUsd: 0,
    };

    // Touch without cross on bar 16 -> triggers TIME_STOP!
    const touchTimeStop = evaluateRangeMakerOpenPositionStep({
      position: openS2,
      bar: { ts: 1_014_400, open: 1985, high: 1995, low: 1980, close: 1988, volume: 100 },
      regimeDecision: { regime: "RANGE_CALM" },
      product: ethSpec,
    });
    assert.equal(touchTimeStop.action, "FULL_EXIT");
    assert.equal(touchTimeStop.exitReason, "TIME_STOP");

    // Adverse transition to VOL_SHOCK -> immediate defensive exit + cancelPendingEntries
    const shockExit = evaluateRangeMakerOpenPositionStep({
      position: { ...openS2, barsHeld15m: 3 },
      bar: { ts: 1_003_600, open: 1972, high: 1976, low: 1968, close: 1971, volume: 200 },
      regimeDecision: { regime: "VOL_SHOCK" },
      product: ethSpec,
    });
    assert.equal(shockExit.action, "FULL_EXIT");
    assert.equal(shockExit.exitReason, "REGIME_DEFENSIVE_EXIT");
    assert.equal(shockExit.cancelPendingEntries, true);
  });

  await t.test("passes strict perturbation anti-lookahead test for both S1 and S2", () => {
    const s1Candles = buildBreakoutCandles("LONG");
    const evalIdxS1 = s1Candles.length - 1;
    const s1Base = evaluateBreakoutEntryAtBarClose({
      candles15m: s1Candles,
      evalIndex: evalIdxS1,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.0,
      s1CapitalUsd: 3_150,
      product: DEFAULT_CFM_PRODUCT_SPECS.BTC,
    });

    // Append extreme future crash bars AFTER evalIdxS1
    const s1Perturbed = [
      ...s1Candles,
      { ts: s1Candles[evalIdxS1].ts + 900, open: 70_340, high: 70_400, low: 45_000, close: 46_000, volume: 99_999 },
      { ts: s1Candles[evalIdxS1].ts + 1800, open: 46_000, high: 95_000, low: 40_000, close: 90_000, volume: 99_999 },
    ];
    const s1After = evaluateBreakoutEntryAtBarClose({
      candles15m: s1Perturbed,
      evalIndex: evalIdxS1,
      regimeDecision: makeRegimeDecision("TREND_UP", 0.55),
      spreadBps: 3.0,
      s1CapitalUsd: 3_150,
      product: DEFAULT_CFM_PRODUCT_SPECS.BTC,
    });
    assert.deepEqual(s1After, s1Base);

    const s2Candles = buildRangeExtremityCandles("OVERSOLD");
    const evalIdxS2 = s2Candles.length - 1;
    const s2Base = evaluateRangeMakerQuotes({
      candles15m: s2Candles,
      evalIndex: evalIdxS2,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.01),
      bestBid: 1966.5,
      bestAsk: 1967.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
    });
    const s2Perturbed = [
      ...s2Candles,
      { ts: s2Candles[evalIdxS2].ts + 900, open: 1967, high: 3500, low: 800, close: 900, volume: 500_000 },
    ];
    const s2After = evaluateRangeMakerQuotes({
      candles15m: s2Perturbed,
      evalIndex: evalIdxS2,
      regimeDecision: makeRegimeDecision("RANGE_CALM", 0.01),
      bestBid: 1966.5,
      bestAsk: 1967.5,
      s2CapitalUsd: 2_100,
      product: ethSpec,
    });
    assert.deepEqual(s2After, s2Base);
  });
});
