import test from "node:test";
import assert from "node:assert/strict";
import {
  buildExitSlippageSchedule,
  computeAdaptiveRoundTradeCap,
  evaluateFreshEntryPrice,
} from "./executionOptimizer.js";
import { MARKET_SPECIALIZED_PROFILES, resolveMarketSpecializedConfig } from "./presets.js";
import { shouldHoldStopLossForWickConfirmation } from "./botEngine.js";
import { preRoundContext } from "./marketAnalyzer.js";
import { validateBotConfigInput } from "./configValidation.js";
import { DEFAULT_CONFIG, getSeriesTodayTradeCount, recordTrade, resetInMemoryDbForTest } from "./database.js";

test("evaluateFreshEntryPrice aborts when live Ask jumped more than maxDriftCents", () => {
  const res = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 57,
    liveBid: 56,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 66,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.driftCents, 2);
});

test("evaluateFreshEntryPrice allows +1c drift when fresh net edge remains valid and captures cheaper fills", () => {
  const okDrift = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 56,
    liveBid: 55,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 66,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(okDrift.allowed, true);
  assert.equal(okDrift.execAsk, 56);

  const improved = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 53,
    liveBid: 52,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 64,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(improved.allowed, true);
  assert.equal(improved.execAsk, 53);
  assert.equal(improved.driftCents, -2);
});

test("evaluateFreshEntryPrice rejects when fresh net edge falls below minEdgeCents or spread exceeds maxSpread", () => {
  const lowEdge = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 56,
    liveBid: 55,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 60,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(lowEdge.allowed, false);

  const wideSpread = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 55,
    liveBid: 47,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 68,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(wideSpread.allowed, false);
});

test("buildExitSlippageSchedule starts at 0c for TP/BE/MANUAL and tight-spread SL/TRAIL", () => {
  assert.deepEqual(buildExitSlippageSchedule("TP", 1), [0, 1, 3]);
  assert.deepEqual(buildExitSlippageSchedule("BE", 3), [0, 1, 3]);
  assert.deepEqual(buildExitSlippageSchedule("MANUAL", 2), [0, 2, 6]);
  assert.deepEqual(buildExitSlippageSchedule("SL", 2), [0, 2, 5]);
  assert.deepEqual(buildExitSlippageSchedule("TRAIL", 1), [0, 2, 5]);
  assert.deepEqual(buildExitSlippageSchedule("SL", 4), [1, 3, 6]);
});

test("evaluateFreshEntryPrice blocks falling-knife drops > maxDropCents during AI analysis latency", () => {
  // Real log incident #1: KXXRP15M analyzed at 69c, crashed to 37c (-32c) 4s later
  const xrpCrash = evaluateFreshEntryPrice({
    plannedAsk: 69,
    liveAsk: 37,
    liveBid: 36,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 75,
    minEdgeCents: 5,
    maxDriftCents: 1,
    maxDropCents: 5,
  });
  assert.equal(xrpCrash.allowed, false);
  assert.equal(xrpCrash.driftCents, -32);
  assert.match(xrpCrash.reason, /desplomó|cuchillo/i);

  // Real log incident #2: KXHYPE15M analyzed at 60c, dropped to 45c (-15c)
  const hypeCrash = evaluateFreshEntryPrice({
    plannedAsk: 60,
    liveAsk: 45,
    liveBid: 44,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 68,
    minEdgeCents: 5,
    maxDriftCents: 1,
    maxDropCents: 5,
  });
  assert.equal(hypeCrash.allowed, false);
  assert.equal(hypeCrash.driftCents, -15);

  // Boundary: -6c rejected, -5c and -4c allowed
  const drop6 = evaluateFreshEntryPrice({
    plannedAsk: 50,
    liveAsk: 44,
    liveBid: 43,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 60,
    minEdgeCents: 5,
    maxDriftCents: 1,
    maxDropCents: 5,
  });
  assert.equal(drop6.allowed, false);

  const drop5 = evaluateFreshEntryPrice({
    plannedAsk: 50,
    liveAsk: 45,
    liveBid: 44,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 60,
    minEdgeCents: 5,
    maxDriftCents: 1,
    maxDropCents: 5,
  });
  assert.equal(drop5.allowed, true);
  assert.equal(drop5.execAsk, 45);
});

test("computeAdaptiveRoundTradeCap scales 1..4 by market volatility, blocks post-SL revenge trades, and enforces daily cap", () => {
  // 1. Low volatility (flat tape) -> capped to 1 trade max
  const lowVol = computeAdaptiveRoundTradeCap({
    configuredMaxTrades: 4,
    atrPct: 0.04,
    atrScale: 1.0,
    minutesLeft: 10,
    currentTradesInRound: 0,
    configuredCooldownSec: 35,
  });
  assert.equal(lowVol.volatilityRegime, "low");
  assert.equal(lowVol.effectiveMaxTrades, 1);

  // 2. Normal volatility -> up to 2 trades after a WIN
  const normalVol = computeAdaptiveRoundTradeCap({
    configuredMaxTrades: 4,
    atrPct: 0.1,
    atrScale: 1.0,
    minutesLeft: 8.5,
    lastRoundOutcome: "WIN",
    currentTradesInRound: 1,
    configuredCooldownSec: 45,
  });
  assert.equal(normalVol.volatilityRegime, "normal");
  assert.equal(normalVol.effectiveMaxTrades, 2);
  assert.equal(normalVol.extraMinEdgeCents, 1);

  // 3. High volatility (e.g. Gold 0.075% with atrScale 0.32 => normalizedAtr ~0.234) -> up to 4 trades with fast cooldown
  const highVolGold = computeAdaptiveRoundTradeCap({
    configuredMaxTrades: 4,
    atrPct: 0.075,
    atrScale: 0.32,
    minutesLeft: 7.0,
    lastRoundOutcome: "WIN",
    currentTradesInRound: 1,
    configuredCooldownSec: 40,
  });
  assert.equal(highVolGold.volatilityRegime, "high");
  assert.equal(highVolGold.effectiveMaxTrades, 4);
  assert.equal(highVolGold.effectiveCooldownSec, 24);

  // 4. Post-SL on same 15m round ticker -> strictly blocked (no revenge trading!)
  const postSlBlocked = computeAdaptiveRoundTradeCap({
    configuredMaxTrades: 4,
    atrPct: 0.22,
    atrScale: 1.0,
    minutesLeft: 9.0,
    lastRoundOutcome: "SL",
    currentTradesInRound: 1,
  });
  assert.equal(postSlBlocked.blockedByRoundSl, true);
  assert.equal(postSlBlocked.effectiveMaxTrades, 1);

  // 5. Daily per-series trade cap -> blocks when todaySeriesTrades >= maxDailyTradesPerSeries
  const dailyBlocked = computeAdaptiveRoundTradeCap({
    configuredMaxTrades: 3,
    atrPct: 0.2,
    atrScale: 1.0,
    minutesLeft: 10,
    todaySeriesTrades: 18,
    maxDailyTradesPerSeries: 18,
  });
  assert.equal(dailyBlocked.blockedByDailyCap, true);
  assert.equal(dailyBlocked.effectiveMaxTrades, 0);
});

test("All 10 MARKET_SPECIALIZED_PROFILES satisfy validation and getSeriesTodayTradeCount isolates per market", () => {
  const keys = Object.keys(MARKET_SPECIALIZED_PROFILES);
  assert.equal(keys.length, 10);

  const baseCfg = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    mode: "live" as const,
    api_key_id: "live-k",
    private_key_pem: "LIVE_P",
    order_size_pct: 3.5,
    max_order_usd: 450,
  };

  for (const series of keys) {
    const mp = MARKET_SPECIALIZED_PROFILES[series];
    const resolved = resolveMarketSpecializedConfig(baseCfg, series);
    // Preserves user's capital & API keys while applying market-specific strategy filters
    assert.equal(resolved.api_key_id, "live-k");
    assert.equal(resolved.order_size_pct, 3.5);
    assert.equal(resolved.max_order_usd, 450);
    assert.equal(resolved.tp_cents, mp.tp_cents);
    assert.equal(resolved.sl_cents, mp.sl_cents);

    const valErr = validateBotConfigInput({
      series_ticker: resolved.series_ticker,
      strategy_mode: resolved.strategy_mode,
      min_price_cents: resolved.min_price_cents,
      max_price_cents: resolved.max_price_cents,
      min_minutes_left: resolved.min_minutes_left,
      max_minutes_left: resolved.max_minutes_left,
      contracts_per_trade: resolved.contracts_per_trade,
      poll_interval_sec: resolved.poll_interval_sec,
      max_daily_spend_usd: resolved.max_daily_spend_usd,
      max_trades_per_market: resolved.max_trades_per_market,
      kelly_fraction: resolved.kelly_fraction,
      rsi_oversold: resolved.rsi_oversold,
      rsi_overbought: resolved.rsi_overbought,
      trade_start_hour: resolved.trade_start_hour,
      trade_end_hour: resolved.trade_end_hour,
      tp_cents: resolved.tp_cents,
      sl_cents: resolved.sl_cents,
      min_edge_cents: resolved.min_edge_cents,
      max_spread_cents: resolved.max_spread_cents,
      min_atr_pct: resolved.min_atr_pct,
      max_atr_pct: resolved.max_atr_pct,
      maker_timeout_sec: resolved.maker_timeout_sec,
      reentry_cooldown_sec: resolved.reentry_cooldown_sec,
      max_daily_loss_usd: resolved.max_daily_loss_usd,
      max_daily_profit_usd: resolved.max_daily_profit_usd,
      ai_min_confidence: resolved.ai_min_confidence,
    });
    assert.equal(valErr, null, `Validation failed for ${series}: ${valErr}`);
  }

  resetInMemoryDbForTest();
  try {
    recordTrade({
      user_id: 77,
      mode: "live",
      ticker: "KXBTC15M-26NOV261000-00",
      side: "yes",
      contracts: 5,
      price_cents: 52,
      cost_usd: 2.6,
      reason: "Entry 1 BTC",
      silent: true,
    });
    recordTrade({
      user_id: 77,
      mode: "live",
      ticker: "KXBTC15M-26NOV261000-00",
      side: "yes (TP)",
      contracts: 5,
      price_cents: 68,
      cost_usd: 0,
      pnl_usd: 0.72,
      reason: "TP BTC",
      silent: true,
    });
    recordTrade({
      user_id: 77,
      mode: "live",
      ticker: "KXETH15M-26NOV261000-00",
      side: "no",
      contracts: 4,
      price_cents: 48,
      cost_usd: 1.92,
      reason: "Entry 1 ETH",
      silent: true,
    });
    assert.equal(getSeriesTodayTradeCount("live", "KXBTC15M", 77), 1);
    assert.equal(getSeriesTodayTradeCount("live", "KXETH15M", 77), 1);
    assert.equal(getSeriesTodayTradeCount("live", "KXGOLD15M", 77), 0);
  } finally {
    resetInMemoryDbForTest();
  }
});

test("shouldHoldStopLossForWickConfirmation blocks 1-tick wide-spread bid vacuums and executes confirmed SLs", () => {
  const t0 = 1_000_000;
  // 1) 2.9s after entry with 24c spread (Bid 28c / Ask 52c phantom hole) -> HOLD on first tick!
  const tick1 = shouldHoldStopLossForWickConfirmation({
    pos: { opened_at_ms: t0 - 2_900 },
    spreadCents: 24,
    minutesLeft: 8.3,
    nowMs: t0,
  });
  assert.equal(tick1.hold, true);
  assert.equal(tick1.nextConfirmTicks, 1);

  // 2) Persistent real crash 2.0s later -> RELEASE and execute SL!
  const tick2 = shouldHoldStopLossForWickConfirmation({
    pos: {
      opened_at_ms: t0 - 2_900,
      _sl_confirm_ticks: tick1.nextConfirmTicks,
      _sl_first_seen_ms: tick1.nextFirstSeenMs,
    },
    spreadCents: 20,
    minutesLeft: 8.2,
    nowMs: t0 + 2_000,
  });
  assert.equal(tick2.hold, false);

  // 3) Mature position (>4s) on tight liquid spread (<=3c) -> execute SL immediately with 0 delay!
  const tightMature = shouldHoldStopLossForWickConfirmation({
    pos: { opened_at_ms: t0 - 30_000 },
    spreadCents: 3,
    minutesLeft: 6.0,
    nowMs: t0,
  });
  assert.equal(tightMature.hold, false);
});

test("resolveMarketSpecializedConfig enforces RTH schedule and tight spread caps across secondary Multi-15m series", () => {
  const baseCfg = { user_id: 1, ...DEFAULT_CONFIG, trade_start_hour: 0, trade_end_hour: 23, max_spread_cents: 6 };
  for (const s of ["KXSILVER15M", "KXCOPPER15M", "KXNATGAS15M", "KX10YRRATE15M"]) {
    const r = resolveMarketSpecializedConfig(baseCfg, s);
    assert.equal(r.trade_start_hour, 8);
    assert.equal(r.trade_end_hour, 16);
    assert.ok(r.max_spread_cents <= 4);
    assert.ok(r.min_edge_cents >= 8);
  }
  const fx = resolveMarketSpecializedConfig(baseCfg, "KXGBPUSD15M");
  assert.equal(fx.trade_start_hour, 7);
  assert.equal(fx.trade_end_hour, 16);
  assert.ok(fx.max_spread_cents <= 4);
});

test("preRoundContext refuses to declare ALCISTA when 30m return is flat/negative (-0.01%)", () => {
  // Build 60 candles where EMA20 > EMA50 and price > VWAP60 slightly, but 30m return is -0.01% (rolling over)
  const candles = Array.from({ length: 60 }, (_, i) => {
    let close = 1680;
    if (i >= 20 && i < 55) close = 1690;
    else if (i >= 55) close = 1689.8; // -0.01% vs i=29 (1690)
    return { ts: 1700000000 + i * 60, open: close, high: close + 0.5, low: close - 0.5, close, volume: 100 };
  });
  const closes = candles.map((c) => c.close);
  const ctx = preRoundContext(candles, closes);
  assert.equal(ctx.bias, "wait");
  assert.equal(ctx.label, "INDECISO");
});

