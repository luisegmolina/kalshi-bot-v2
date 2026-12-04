import test from "node:test";
import assert from "node:assert/strict";
import {
  buildExitSlippageSchedule,
  computeAdaptiveRoundTradeCap,
  evaluateFreshEntryPrice,
} from "./executionOptimizer.js";
import { MARKET_SPECIALIZED_PROFILES, resolveMarketSpecializedConfig } from "./presets.js";
import {
  TradingBot,
  botManager,
  evaluateExitProtectionState,
  evaluateStrikeShieldDecision,
  planSafeStopLossSlice,
  shouldBotManagePosition,
  shouldHoldStopLossForWickConfirmation,
} from "./botEngine.js";
import { KalshiClient } from "./kalshiClient.js";
import { evaluateEndgameBlockHarvest, preRoundContext } from "./marketAnalyzer.js";
import { validateBotConfigInput } from "./configValidation.js";
import {
  DEFAULT_CONFIG,
  createUser,
  findOpenEntryBasisForTicker,
  getConfig,
  getRecentTrades,
  getSeriesTodayTradeCount,
  getTodayRealizedPnl,
  initDb,
  recordTrade,
  resetInMemoryDbForTest,
  saveConfig,
} from "./database.js";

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

test("manual positions stay untouched by default while bot positions and explicitly managed manual positions remain manageable", () => {
  assert.equal(shouldBotManagePosition({ external: true }, { manual_pos_sl_mode: undefined }), false);
  assert.equal(shouldBotManagePosition({ external: true }, { manual_pos_sl_mode: "hold_settlement" }), false);
  assert.equal(shouldBotManagePosition({ external: false }, { manual_pos_sl_mode: "hold_settlement" }), true);
  assert.equal(shouldBotManagePosition({ external: true }, { manual_pos_sl_mode: "target_break" }), true);
  assert.equal(shouldBotManagePosition({ external: true }, { manual_pos_sl_mode: "normal_sl" }), true);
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

test("All 19 MARKET_SPECIALIZED_PROFILES satisfy validation and getSeriesTodayTradeCount isolates per market", () => {
  const keys = Object.keys(MARKET_SPECIALIZED_PROFILES);
  assert.equal(keys.length, 19);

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

test("evaluateExitProtectionState NEVER arms or triggers TRAIL +0c when 10 <= tp < 15 (fixes #740 -$18.65 fee burn)", () => {
  for (const tp of [10, 11, 12, 13, 14]) {
    // At entry price (diff === 0c) and small fluctuations (-2c..+8c), neither TRAIL nor BE may arm or fire
    for (const diff of [-2, -1, 0, 1, 4, 8]) {
      const st = evaluateExitProtectionState({
        tpCents: tp,
        slCents: 18,
        diffCents: diff,
        wasTrailArmed: false,
        wasBeArmed: false,
      });
      assert.equal(st.trailArmed, false, `tp=${tp}, diff=${diff} must never arm trail`);
      assert.equal(st.newlyArmedTrail, false);
      assert.equal(st.trigger, null, `tp=${tp}, diff=${diff} must never trigger ${st.trigger}`);
    }
    // Even if a stale DB snapshot had wasTrailArmed=true while tp=12, trail must stay disabled!
    const staleArmed = evaluateExitProtectionState({
      tpCents: tp,
      slCents: 18,
      diffCents: 0,
      wasTrailArmed: true,
      wasBeArmed: false,
    });
    assert.equal(staleArmed.trailArmed, false);
    assert.equal(staleArmed.trigger, null);
  }

  // When tp >= 15 (e.g. tp = 18), TRAIL arms only at >= +15c and fires on pullback <= +10c
  const arm18 = evaluateExitProtectionState({
    tpCents: 18,
    slCents: 20,
    diffCents: 15,
    wasTrailArmed: false,
    wasBeArmed: false,
  });
  assert.equal(arm18.trailArmed, true);
  assert.equal(arm18.trigger, null);

  const hit18 = evaluateExitProtectionState({
    tpCents: 18,
    slCents: 20,
    diffCents: 10,
    wasTrailArmed: true,
    wasBeArmed: true,
  });
  assert.equal(hit18.trigger, "TRAIL");
});

test("planSafeStopLossSlice chunks large thin-book SLs and pauses on self-inflicted book vacuums (fixes #735 NatGas -50c sweep)", () => {
  const t0 = 5_000_000;
  // 1) Initial 310x NO @ 63c (sl=20c -> trigger 43c) at bid 42c with 4.5m left -> slices to 90x max with slip <= 3c
  const wave1 = planSafeStopLossSlice({
    contracts: 310,
    entryCents: 63,
    slCents: 20,
    currentBid: 42,
    effSlip: 6,
    minutesLeft: 4.5,
    pos: {},
    nowMs: t0,
  });
  assert.equal(wave1.hold, false);
  assert.equal(wave1.sliceContracts, 90);
  assert.equal(wave1.cappedSlip, 3);

  // 2) 400ms after partial fill -> holds during 1.2s quote-replenish window
  const pauseTick = planSafeStopLossSlice({
    contracts: 220,
    entryCents: 63,
    slCents: 20,
    currentBid: 38,
    effSlip: 6,
    minutesLeft: 4.4,
    pos: { _last_sl_fill_ms: t0, _next_sl_slice_ms: t0 + 1_200 },
    nowMs: t0 + 400,
  });
  assert.equal(pauseTick.hold, true);

  // 3) 1.5s after partial fill, book temporarily vacuumed to 13c (-30c below 43c SL target!) -> holds for MM recovery
  const vacuumTick = planSafeStopLossSlice({
    contracts: 175,
    entryCents: 63,
    slCents: 20,
    currentBid: 13,
    effSlip: 6,
    minutesLeft: 4.3,
    pos: { _last_sl_fill_ms: t0, _next_sl_slice_ms: t0 + 1_200 },
    nowMs: t0 + 1_500,
  });
  assert.equal(vacuumTick.hold, true);

  // 4) Inside final 1.0m before expiration -> never holds, exits remaining contracts immediately
  const urgentFinal = planSafeStopLossSlice({
    contracts: 175,
    entryCents: 63,
    slCents: 20,
    currentBid: 25,
    effSlip: 5,
    minutesLeft: 1.0,
    pos: { _last_sl_fill_ms: t0, _next_sl_slice_ms: t0 + 1_200 },
    nowMs: t0 + 400,
  });
  assert.equal(urgentFinal.hold, false);
  assert.equal(urgentFinal.sliceContracts, 175);
});

test("syncKalshiHistory reconciles opposite-side manual closes with true net PnL & leaves held manual positions untouched", async () => {
  resetInMemoryDbForTest();
  try {
    const bot = new TradingBot(88);
    const nowIso = new Date().toISOString();
    // Simulate #654 -> #660: Manual buy 186x YES @ 47c, followed by manual Kalshi UI sell reported as NO (SELL) @ 40c (YES @ 60c)
    recordTrade({
      user_id: 88,
      mode: "live",
      ticker: "KXBTC15M-26NOV261500-00",
      side: "yes",
      contracts: 186,
      price_cents: 47,
      cost_usd: 87.42,
      order_id: "ord-open-186",
      reason: "Sincronizado Kalshi LIVE (Compra · Taker)",
      status: "filled",
      created_at: nowIso,
      silent: true,
    });

    const basis = findOpenEntryBasisForTicker("live", "KXBTC15M-26NOV261500-00", 88);
    assert.ok(basis);
    assert.equal(basis.side, "yes");
    assert.equal(basis.remainingContracts, 186);
    assert.equal(basis.avgEntryCents, 47);

    const mockClient: any = {
      getFills: async () => [
        {
          trade_id: "fill-close-186",
          order_id: "ord-close-186",
          client_order_id: "01a219-manual-ui",
          ticker: "KXBTC15M-26NOV261500-00",
          side: "no",
          action: "sell",
          count: 186,
          no_price: 40,
          yes_price: 60,
          is_taker: true,
          created_time: new Date(Date.now() + 5_000).toISOString(),
        },
      ],
      getSettlements: async () => [],
      cancelTickerOrders: async () => {
        mockClient._cancelledTickerOrders = true;
        return 1;
      },
      sellPosition: async () => {
        mockClient._soldQty = true;
        throw new Error("A held manual position must not be sold by the bot");
      },
    };

    const cfg = {
      user_id: 88,
      ...DEFAULT_CONFIG,
      mode: "live" as const,
      settlements_since_ts: new Date(Date.now() - 3600_000).toISOString(),
    };

    await bot.syncKalshiHistory(mockClient, cfg, true);
    const rows = getRecentTrades(10, 88, "live");
    const closeRow = rows.find((r) => r.order_id === "ord-close-186");
    assert.ok(closeRow);
    assert.equal(closeRow.side, "yes (SELL)");
    assert.equal(closeRow.price_cents, 60);
    assert.ok(closeRow.pnl_usd > 15, `Expected positive net PnL (~+$18), got ${closeRow.pnl_usd}`);
    assert.equal(getTodayRealizedPnl("live", 88), Number(closeRow.pnl_usd.toFixed(2)));

    // Held manual positions are not auto-managed or sold by the bot.
    bot.openPositions["KXBTC15M-26NOV261515-15"] = {
      side: "yes",
      entry_cents: 55,
      contracts: 60,
      external: true,
      opened_at_ms: Date.now() - 30_000,
    };
    await (bot as any).checkTpSl(
      mockClient,
      { ...cfg, manual_pos_sl_mode: "hold_settlement", tp_cents: 16, sl_cents: 20 },
      "KXBTC15M-26NOV261515-15",
      32,
      68,
      {
        positionsJustSynced: true,
        spreadCents: 2,
      }
    );
    assert.equal(mockClient._cancelledTickerOrders, undefined);
    assert.equal(mockClient._soldQty, undefined);
    assert.ok(bot.openPositions["KXBTC15M-26NOV261515-15"]);
  } finally {
    resetInMemoryDbForTest();
  }
});

test("v2.144: stopDuplicateKeyBots prevents two users from running simultaneous LIVE bots on the same API key & reconcileDailyLimits clears pause in 0ms", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const uAdmin = createUser("admin_dup_test", "Password123!", "admin", "annual", 365);
    const uLuis = createUser("luis_dup_test", "Password123!", "user", "annual", 365);
    assert.ok(uAdmin && uLuis);

    // Both accounts share the exact same Kalshi LIVE api_key_id ("shared-live-key-75fa")
    saveConfig(
      {
        mode: "live",
        live_api_key_id: "shared-live-key-75fa",
        live_private_key_pem: "MOCK_PEM",
        auto_running: 1,
        stopped_by_user: 0,
      },
      uAdmin.id
    );
    saveConfig(
      {
        mode: "live",
        live_api_key_id: "shared-live-key-75fa",
        live_private_key_pem: "MOCK_PEM",
        auto_running: 1,
        stopped_by_user: 0,
      },
      uLuis.id
    );

    // 1) Supervisor only restores ONE bot (the dedicated higher-id user account) for the shared API key
    const prevLive = process.env.ALLOW_LIVE_TRADING;
    process.env.ALLOW_LIVE_TRADING = "1";
    try {
      const started = botManager.superviseOnce();
      assert.equal(started, 1);
      assert.equal(botManager.getBot(uLuis.id).running, true);
      assert.equal(botManager.getBot(uAdmin.id).running, false);

      // 2) If admin explicitly starts on the same LIVE key, luis's duplicate bot stops cleanly to avoid double trading & 429s
      const stopped = botManager.stopDuplicateKeyBots(uAdmin.id, "live", "shared-live-key-75fa");
      botManager.getBot(uAdmin.id).start(true);
      assert.deepEqual(stopped, [uLuis.id]);
      assert.equal(botManager.getBot(uLuis.id).running, false);
      assert.equal(botManager.getBot(uAdmin.id).running, true);
    } finally {
      process.env.ALLOW_LIVE_TRADING = prevLive;
    }

    // 3) Raising max_daily_loss_usd in Settings (#2738: $150 -> $300 with -$262.71 loss) clears pauseReason immediately
    recordTrade({
      user_id: uLuis.id,
      mode: "live",
      ticker: "KXBTC15M-26NOV261500-00",
      side: "yes (SL)",
      contracts: 100,
      price_cents: 25,
      cost_usd: 0,
      pnl_usd: -262.71,
      reason: "Test SL",
      silent: true,
    });
    const bLuis = botManager.getBot(uLuis.id);
    bLuis.dailyLossHitDay = "2026-11-26";
    bLuis.pauseReason = "Límite pérdida diaria ($-262.71). Reanuda mañana.";
    saveConfig({ max_daily_loss_usd: 300, max_daily_spend_usd: 400 }, uLuis.id);
    bLuis.reconcileDailyLimits();
    assert.equal(bLuis.dailyLossHitDay, "");
    assert.equal(bLuis.pauseReason, "");

    // 4) KalshiClient.getBalance falls back to warm cached balance (<60s) on transient HTTP 429 (#2773/#2788)
    const kc = new KalshiClient("", "", "live");
    let calls = 0;
    (kc as any).request = async () => {
      calls++;
      if (calls === 1) {
        return { balance: 27343, balance_breakdown: [{ exchange_index: 0, balance: "136.53" }, { exchange_index: 2, balance: "136.90" }] };
      }
      throw new Error('Kalshi HTTP 429: {"error":{"code":"too_many_requests"}}');
    };
    const b1 = await kc.getBalance(true);
    assert.equal(b1, 273.43);
    kc.invalidateBalanceCache();
    const b2 = await kc.getBalance(true);
    assert.equal(b2, 273.43);
    assert.equal(calls, 2);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("v2.145: Break-Even never sells in a loss (< entry + 2c), TP Maker holds against Taker IOC race, and syncKalshiHistory sorts newest-first fills chronologically", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(91);
    const cfg = {
      user_id: 91,
      ...DEFAULT_CONFIG,
      mode: "live" as const,
      manual_pos_sl_mode: "target_break" as const,
      tp_cents: 18,
      sl_cents: 20,
      settlements_since_ts: new Date(Date.now() - 3600_000).toISOString(),
    };

    let sellCalls = 0;
    let lastSlipSent = -1;
    let cancelTpCalled = false;

    const mockClient: any = {
      // Simulate Kalshi /portfolio/fills returning NEWEST-FIRST (SELL at t+30s BEFORE BUY at t+0s, as in #769/#770!)
      getFills: async () => [
        {
          trade_id: "fill-sell-311",
          order_id: "ord-sell-311",
          client_order_id: "cid-sell-311",
          ticker: "KXNATGAS15M-26NOV261545-45",
          side: "no",
          action: "sell",
          count: 311,
          no_price: 28,
          yes_price: 72,
          is_taker: false,
          created_time: new Date(Date.now() - 10_000).toISOString(),
        },
        {
          trade_id: "fill-buy-311",
          order_id: "ord-buy-311",
          client_order_id: "cid-buy-311",
          ticker: "KXNATGAS15M-26NOV261545-45",
          side: "yes",
          action: "buy",
          count: 311,
          yes_price: 64,
          no_price: 36,
          is_taker: true,
          created_time: new Date(Date.now() - 40_000).toISOString(),
        },
      ],
      getSettlements: async () => [],
      getOrder: async () => ({ status: "resting", fill_count: 0, remaining_count: 25 }),
      cancelOrderFast: async () => {
        cancelTpCalled = true;
        return { ok: true, notFound: false, latency_ms: 1 };
      },
      sellPosition: async (_tk: string, _side: string, qty: number, bid: number, slip: number) => {
        sellCalls++;
        lastSlipSent = slip;
        return {
          order_id: `ord-be-${sellCalls}`,
          client_order_id: `cid-be-${sellCalls}`,
          response: { order: { fill_count: qty, average_fill_price: (100 - bid) / 100 } },
        };
      },
    };

    // 1) Chronological sort: SELL received before BUY in getFills still computes true +$18+ Maker PnL!
    await bot.syncKalshiHistory(mockClient, cfg, true);
    const syncedRows = getRecentTrades(10, 91, "live");
    const natGasSell = syncedRows.find((r) => r.order_id === "ord-sell-311");
    assert.ok(natGasSell);
    assert.equal(natGasSell.side, "yes (SELL)");
    assert.equal(natGasSell.price_cents, 72);
    assert.ok(natGasSell.pnl_usd > 17, `Expected ~+$18.77 PnL, got ${natGasSell.pnl_usd}`);

    // 2) Break-Even floor: when bid gaps to 64c below entry 68c (#831-#833), BE disarms instead of selling at a -4c loss!
    bot.openPositions["KXNATGAS15M-26NOV261600-00"] = {
      side: "no",
      entry_cents: 68,
      contracts: 72,
      be_armed: true,
      external: true,
    };
    await (bot as any).checkTpSl(mockClient, cfg, "KXNATGAS15M-26NOV261600-00", 36, 64, {
      positionsJustSynced: true,
      spreadCents: 4,
    });
    assert.equal(sellCalls, 0);
    assert.equal(bot.openPositions["KXNATGAS15M-26NOV261600-00"].be_armed, false);

    // 3) Break-Even slip clamp: when bid is 70c (entry 68c -> floor 70c) even with _sl_retries=2 (schedule slip 3c), slip is clamped to 0c!
    bot.openPositions["KXNATGAS15M-26NOV261600-00"] = {
      side: "no",
      entry_cents: 68,
      contracts: 20,
      be_armed: true,
      _sl_retries: 2,
      external: true,
    };
    await (bot as any).checkTpSl(mockClient, cfg, "KXNATGAS15M-26NOV261600-00", 30, 70, {
      positionsJustSynced: true,
      spreadCents: 3,
    });
    assert.equal(sellCalls, 1);
    assert.equal(lastSlipSent, 0);

    // 4) TP Maker hold: when Bid hits 67c on a 48c entry with active TP Maker @ 66c (#1916), never cancel Maker TP to fire Taker IOC!
    bot.openPositions["KXNEAR15M-26NOV261600-00"] = {
      side: "yes",
      entry_cents: 48,
      contracts: 25,
      tp_order_id: "oid-tp-maker-66",
      tp_price: 66,
    };
    await (bot as any).checkTpSl(mockClient, cfg, "KXNEAR15M-26NOV261600-00", 67, 33, {
      prefetchedTpOrder: { status: "resting", fill_count: 0, remaining_count: 25 },
      positionsJustSynced: true,
      spreadCents: 1,
    });
    assert.equal(cancelTpCalled, false);
    assert.equal(sellCalls, 1); // no new Taker sell fired!
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("v2.147: Strike Cushion Shield & Manual Position Protection block false orderbook SLs while winning Target, and Endgame Block Harvest captures 80-94c -> 100c", () => {
  const nowMs = Date.now();
  // 1) Manual UP (YES) position with Spot ($65,400) well above Target ($65,100): orderbook SL trigger is BLOCKED!
  const manualWinning = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: true },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      spotPrice: 65400,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 6.5,
    currentBid: 48,
    nowMs,
  });
  assert.equal(manualWinning.overrideTrigger, null);
  assert.equal(manualWinning.shielded, true);

  // 2) Manual UP (YES) position when Spot genuinely breaks BELOW Target ($64,980 < $65,100): SL is ALLOWED to protect capital!
  const manualBroken = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: true },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      spotPrice: 64980,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 6.5,
    currentBid: 48,
    nowMs,
  });
  assert.equal(manualBroken.overrideTrigger, "SL");
  assert.equal(manualBroken.shielded, false);

  // 3) Bot position with >= 1.35x ATR cushion over Target blocks thin-book SL wicks
  const botShielded = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      spotPrice: 65250,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 4.5,
    currentBid: 40,
    nowMs,
  });
  assert.equal(botShielded.overrideTrigger, null);
  assert.equal(botShielded.shielded, true);

  // 4) Endgame Block Harvest enters 88c -> 100c in final 2.1m when Spot commands >= 2.4x ATR cushion over Target
  const harvestOk = evaluateEndgameBlockHarvest({
    price: 65350,
    targetPrice: 65100,
    yesIsAbove: true,
    minutesLeft: 2.1,
    atrPct: 0.08,
    atrScale: 1.0,
    chg3mPct: 0.12,
    yesAsk: 88,
    noAsk: 14,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 5,
    fairProbYes: 0.94,
    prevCandleClose: 65310,
  });
  assert.equal(harvestOk.side, "yes");
  assert.equal(harvestOk.ask, 88);
  assert.ok(harvestOk.netYieldCents > 10, `Expected >10c net yield after low 88c fee, got ${harvestOk.netYieldCents}`);

  // 5) Endgame emergency Target-Breach Stop fires if black-swan candle crosses Target against an is_endgame position
  const endgameBreach = evaluateStrikeShieldDecision({
    pos: { side: "yes", is_endgame: true },
    trigger: null,
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      spotPrice: 65020,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 0.9,
    currentBid: 38,
    nowMs,
  });
  assert.equal(endgameBreach.overrideTrigger, "SL");
});

test("NEVER trigger Stop Loss when winning the Target (any margin, YES/NO, bot/manual) or winning the position (Bid >= entry)", async () => {
  const nowMs = Date.now();

  // 1) Bot YES winning Target by tiny margin (+$5 = ~0.09x ATR), even with strike_shield_enabled=0 and 0.15m left -> SL BLOCKED
  const botYesTinyWin = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 70 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "normal_sl", strike_shield_enabled: 0 },
    spotCtx: {
      ticker: "KXBTC15M-26NOV271200-00",
      spotPrice: 65105,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 0.15,
    currentBid: 48,
    ticker: "KXBTC15M-26NOV271200-00",
    nowMs,
  });
  assert.equal(botYesTinyWin.overrideTrigger, null);
  assert.equal(botYesTinyWin.shielded, true);

  // 2) Bot NO winning Target (Spot < Target when yesIsAbove=true) -> SL BLOCKED
  const botNoWin = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 68 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "normal_sl", strike_shield_enabled: 0 },
    spotCtx: {
      ticker: "KXBTC15M-26NOV271200-00",
      spotPrice: 65095,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 5.0,
    currentBid: 45,
    ticker: "KXBTC15M-26NOV271200-00",
    nowMs,
  });
  assert.equal(botNoWin.overrideTrigger, null);
  assert.equal(botNoWin.shielded, true);

  // 3) Inverse market (yesIsAbove=false): NO wins when Spot > Target -> SL BLOCKED
  const inverseNoWin = evaluateStrikeShieldDecision({
    pos: { side: "no", external: true, entry_cents: 65 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "normal_sl", strike_shield_enabled: 0 },
    spotCtx: {
      ticker: "KXBTC15M-26NOV271200-00",
      spotPrice: 65102,
      targetPrice: 65100,
      yesIsAbove: false,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 4.0,
    currentBid: 42,
    ticker: "KXBTC15M-26NOV271200-00",
    nowMs,
  });
  assert.equal(inverseNoWin.overrideTrigger, null);
  assert.equal(inverseNoWin.shielded, true);

  // 4) Position winning in price (currentBid >= entry_cents) -> SL BLOCKED even without spotCtx or on endgame
  const priceWinning = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 50 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "normal_sl", strike_shield_enabled: 0 },
    spotCtx: null,
    minutesLeft: 5.0,
    currentBid: 52,
    nowMs,
  });
  assert.equal(priceWinning.overrideTrigger, null);
  assert.equal(priceWinning.shielded, true);

  // 5) Bot YES genuinely LOSING Target (Spot < Target) AND down -20c -> SL ALLOWED
  const botLosingTarget = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 70 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26NOV271200-00",
      spotPrice: 65050,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 5.0,
    currentBid: 48,
    ticker: "KXBTC15M-26NOV271200-00",
    nowMs,
  });
  assert.equal(botLosingTarget.overrideTrigger, "SL");
  assert.equal(botLosingTarget.shielded, false);

  // 6) Stale wrong-ticker spotCtx is ignored (never uses a different round's Target)
  const wrongTickerCtx = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 70 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26NOV271145-45",
      spotPrice: 66000,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 5.0,
    currentBid: 48,
    ticker: "KXBTC15M-26NOV271200-00",
    nowMs,
  });
  assert.equal(wrongTickerCtx.overrideTrigger, "SL");
  assert.equal(wrongTickerCtx.shielded, false);

  // 7) End-to-end checkTpSl: winning Target blocks sellPosition; losing Target allows sellPosition
  resetInMemoryDbForTest();
  botManager.resetForTest();
  initDb();
  try {
    const user = createUser("nowinsl@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig({ mode: "demo", series_ticker: "KXBTC15M", tp_cents: 18, sl_cents: 15, strike_shield_enabled: 1 }, user.id);
    const cfg = getConfig(user.id);
    const bot = botManager.getBot(user.id);
    const ticker = "KXBTC15M-26NOV271200-00";

    bot.openPositions[ticker] = {
      side: "yes",
      entry_cents: 70,
      contracts: 10,
      opened_at_ms: Date.now() - 30_000,
    };
    bot.spotContextByTicker.set(ticker, {
      ticker,
      spotPrice: 65160, // genuinely winning target (+$60 / +1.15x ATR above $65,100)
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: Date.now(),
    });

    let sellCalls = 0;
    const fakeClient: any = {
      sellPosition: async () => {
        sellCalls++;
        return {
          order_id: "sl-test-1",
          client_order_id: "c-sl-test-1",
          response: { order: { fill_count: 10, average_fill_price: "0.50" } },
        };
      },
      getPositionCount: async () => 10,
      cancelOrderFast: async () => ({ ok: true, latency_ms: 5 }),
    };

    // Bid hit exact SL -15c (55c vs 70c entry), BUT Spot commands genuine +1.15x ATR lead -> Strike Shield holds!
    await (bot as any).checkTpSl(fakeClient, cfg, ticker, 55, 45, {
      positionsJustSynced: true,
      spreadCents: 2,
    });
    assert.equal(sellCalls, 0);
    assert.ok(bot.openPositions[ticker], "Position must remain open while genuinely winning Target");

    // Now Spot genuinely crosses BELOW Target ($65,040 < $65,100) while Bid is 50c -> SL MUST execute!
    bot.spotContextByTicker.set(ticker, {
      ticker,
      spotPrice: 65040,
      targetPrice: 65100,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 1.0,
      updatedMs: Date.now(),
    });
    await (bot as any).checkTpSl(fakeClient, cfg, ticker, 50, 50, {
      positionsJustSynced: true,
      spreadCents: 2,
    });
    assert.equal(sellCalls, 1);
    assert.equal(bot.openPositions[ticker], undefined);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});





