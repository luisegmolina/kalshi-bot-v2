import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  ML_LIQUID_CAPTURE_SERIES,
  TradingBot,
  botManager,
  evaluateStrikeShieldDecision,
  shouldCaptureMlLiquidSnapshot,
  shouldHoldStopLossForWickConfirmation,
} from "./botEngine.js";
import {
  DEFAULT_CONFIG,
  getMlDatasetRecords,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
} from "./database.js";
import { ML_MAX_DATASET_RECORDS } from "./localMlModel.js";
import { computeRoundTripNetEdgeCents, planSmartMakerFirstEntry } from "./quantBoosters.js";
import { analyzeMarket, kalshiTakerFeeCents } from "./marketAnalyzer.js";
import { AI_MODEL_NAME, clearAiCache } from "./aiTrader.js";
import { calcExitProtectionLevels } from "./presets.js";

test("1. Hard Stop Loss (sl_cents) fires strictly without retention in the final 4 minutes or when drop >= sl_cents + 2c", () => {
  const nowMs = Date.now();
  const ticker = "KXBTC15M-26DEC032200-00";

  // 1A) < 4.0 minutes left (e.g., 3.4m): even if Spot claims winning Target (+1.2x ATR) or micro-noise (-0.17x ATR), Hard SL MUST fire!
  const gammaZoneWinningSpot = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, is_endgame: false, entry_cents: 60, sl_cents: 14 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 60080,
      targetPrice: 60000,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      updatedMs: nowMs,
      sourceCount: 3,
    },
    minutesLeft: 3.4,
    currentBid: 46, // exact -14c Hard SL
    ticker,
    slCents: 14,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(gammaZoneWinningSpot.overrideTrigger, "SL", "Hard SL must NEVER be retained when minutesLeft < 4.0");
  assert.equal(gammaZoneWinningSpot.shielded, false);

  // 1B) >= 4.0 minutes left (e.g., 7.5m), but book dropped >= sl_cents + 2c (entry 60c -> bid 44c = -16c >= 14+2): Hard SL MUST fire!
  const beyondPlus2 = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, is_endgame: false, entry_cents: 60, sl_cents: 14 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 60120,
      targetPrice: 60000,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      updatedMs: nowMs,
      sourceCount: 3,
    },
    minutesLeft: 7.5,
    currentBid: 44, // -16c drop (sl 14 + 2)
    ticker,
    slCents: 14,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(beyondPlus2.overrideTrigger, "SL", "Hard SL must NEVER be retained when drop >= sl_cents + 2c");
  assert.equal(beyondPlus2.shielded, false);

  // 1C) Wick confirmation never delays SL in the final 4 minutes
  const wickFinal4m = shouldHoldStopLossForWickConfirmation({
    pos: { opened_at_ms: nowMs - 1_000 },
    spreadCents: 15,
    minutesLeft: 3.8,
    nowMs,
  });
  assert.equal(wickFinal4m.hold, false);

  // 1D) Break-Even arms only from >= +10c and locks >= +8c gross (~+6c net after fees) for TP 16c
  const prot16 = calcExitProtectionLevels(16);
  assert.ok(prot16.beArm >= 10, `Expected beArm >= 10c, got ${prot16.beArm}c`);
  assert.ok(prot16.beFloor >= 8, `Expected beFloor >= 8c (~+6c net), got ${prot16.beFloor}c`);
});

test("2. Dynamic Kalshi round-trip Net Edge (fee_entrada + fee_salida + spread/2 >= 5.5c) & Smart Maker 2.5s", () => {
  // Smart Maker defaults to 2,500ms (2.5s), places at best_bid when spread=1c and best_bid+1c when spread>=2c
  const sm1c = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 54,
    bidCents: 53,
    minutesLeft: 8.0,
  });
  assert.equal(sm1c.shouldTryMakerFirst, true);
  assert.equal(sm1c.waitMs, 2_500);
  assert.equal(sm1c.makerPriceCents, 53);

  const sm3c = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 56,
    bidCents: 53,
    minutesLeft: 8.0,
  });
  assert.equal(sm3c.shouldTryMakerFirst, true);
  assert.equal(sm3c.waitMs, 2_500);
  assert.equal(sm3c.makerPriceCents, 54);

  // Marginal edge: Fair 58c vs Ask 50c (spread 2c, TP +16c -> exit 66c)
  // fee_in(50c)=1.75c + fee_out(66c)=1.57c + spread/2(1.0c) = 4.32c -> netEdge = 8 - 4.32 = +3.68c (< 5.5c -> BLOCKED)
  const lowNet = computeRoundTripNetEdgeCents({
    fairProbSide: 0.58,
    entryAskCents: 50,
    spreadCents: 2,
    tpCents: 16,
    exitIsMaker: false,
    minNetEdgeCents: 5.5,
  });
  const expectedCost = Number((kalshiTakerFeeCents(50) + kalshiTakerFeeCents(66) + 1.0).toFixed(2));
  assert.equal(lowNet.roundTripCostCents, expectedCost);
  assert.equal(lowNet.allowsTakerConversion, false);
  assert.ok(lowNet.netEdgeCents < 5.5);

  // High edge: Fair 61c vs Ask 50c (spread 2c, TP +16c -> exit 66c)
  // 11.0 - 4.32 = +6.68c (>= 5.5c -> ALLOWED to convert to Taker IOC)
  const highNet = computeRoundTripNetEdgeCents({
    fairProbSide: 0.61,
    entryAskCents: 50,
    spreadCents: 2,
    tpCents: 16,
    exitIsMaker: false,
    minNetEdgeCents: 5.5,
  });
  assert.equal(highNet.allowsTakerConversion, true);
  assert.ok(highNet.netEdgeCents >= 5.5);
});

test("3. Zero-blocking deterministic execution (<50ms from signal to order) without waiting on external Gemini AI", async () => {
  assert.equal(AI_MODEL_NAME, "gemini-3.1-flash-lite");
  clearAiCache();
  resetInMemoryDbForTest();
  botManager.resetForTest();

  const startSec = Math.floor(Date.now() / 1000) - 65 * 60;
  const candles = Array.from({ length: 65 }, (_, i) => {
    const px = 60000 + i * 5;
    return {
      time: startSec + i * 60,
      open: px - 2,
      high: px + 8,
      low: px - 6,
      close: px,
      volume: 1500,
    };
  });

  try {
    // Warm V8 JIT once (mirrors steady-state 24/7 bot loop after boot) before measuring hot-path tick latency
    await analyzeMarket({
      candles_override: candles,
      spot_override: 60345,
      spot_sources_override: 3,
      ticker: "KXBTC15M-WARMUP",
      series_ticker: "KXBTC15M",
      target_price: 60200,
      yes_is_above: true,
      minutes_left: 9.2,
      yes_ask: 54,
      yes_bid: 53,
      no_ask: 47,
      no_bid: 46,
      balance_usd: 200,
      remaining_daily_usd: 100,
      skip_ai: true,
      cfg: { user_id: 9501, ...DEFAULT_CONFIG, strategy_mode: "smart_15m_automaton" },
    });
    const bot = new TradingBot(9501);

    const t0 = performance.now();
    const analysis = await analyzeMarket({
      candles_override: candles,
      spot_override: 60345,
      spot_sources_override: 3,
      ticker: "KXBTC15M-26DEC032215-15",
      series_ticker: "KXBTC15M",
      target_price: 60200,
      yes_is_above: true,
      minutes_left: 9.2,
      yes_ask: 54,
      yes_bid: 53,
      no_ask: 47,
      no_bid: 46,
      balance_usd: 200,
      remaining_daily_usd: 100,
      skip_ai: false,
      cfg: {
        user_id: 9501,
        ...DEFAULT_CONFIG,
        strategy_mode: "smart_15m_automaton",
        prob_model: "ensemble",
        ml_model_enabled: 1,
        min_edge_cents: 6,
        tp_cents: 16,
        sl_cents: 14,
        min_price_cents: 38,
        max_price_cents: 68,
      },
    });

    let orderPlacedAtMs = 0;
    const mockClient: any = {
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => ({
        summary: {
          yes_bid: 53,
          yes_ask: 54,
          no_bid: 46,
          no_ask: 47,
          yes_levels: [[53, 120]],
          no_levels: [[46, 120]],
        },
        source: "ws",
      }),
      placeOrderFast: async () => {
        orderPlacedAtMs = performance.now();
        return {
          order_id: "fast-sm-order-1",
          client_order_id: "cid-fast-1",
          filled: 3,
          avg_price_cents: 53,
          latency_ms: 2,
          response: { order: { order_id: "fast-sm-order-1", fill_count: 3, status: "executed" } },
        };
      },
      getOrder: async () => ({ status: "executed", fill_count: 3, remaining_count: 0 }),
      cancelOrderFast: async () => ({ ok: true }),
      placeLimitOrder: async (_tk: string, _side: string, count: number, priceCents: number) => {
        if (!orderPlacedAtMs) orderPlacedAtMs = performance.now();
        return {
          order_id: "fast-ioc-order-1",
          client_order_id: "cid-ioc-fast-1",
          filled: count,
          avg_price_cents: priceCents,
          latency_ms: 2,
          response: { order: { order_id: "fast-ioc-order-1", fill_count: count, status: "executed" } },
        };
      },
      placeRestingSellOrder: async () => ({ order_id: "tp-fast-1", latency_ms: 2 }),
    };

    const spent = await (bot as any).executeCandidateEntry({
      client: mockClient,
      cfg: {
        user_id: 9501,
        ...DEFAULT_CONFIG,
        mode: "demo",
        strategy_mode: "smart_15m_automaton",
        prob_model: "ensemble",
        smart_maker_first_enabled: 1,
        sizing_mode: "fixed_contracts",
        contracts_per_trade: 3,
        tp_cents: 16,
        sl_cents: 14,
        min_edge_cents: 6,
        min_price_cents: 38,
        max_price_cents: 68,
      },
      chosen: {
        series: "KXBTC15M",
        ticker: "KXBTC15M-26DEC032215-15",
        minutesLeft: 9.2,
        yesBid: 53,
        yesAsk: 54,
        noBid: 46,
        noAsk: 47,
        obFetchedAtMs: Date.now(),
        obSummary: {
          yes_bid: 53,
          yes_ask: 54,
          no_bid: 46,
          no_ask: 47,
          yes_levels: [[53, 120]],
          no_levels: [[46, 120]],
        },
        analysis: {
          ...analysis,
          decision: "yes",
          fair_yes_cents: 70,
          fair_no_cents: 30,
        },
      },
      primarySeries: "KXBTC15M",
      multiScanEnabled: true,
      stratCur: "smart_15m_automaton",
      availableBalanceUsd: 200,
      remainingDailyUsd: 100,
      maxSpendCfg: 100,
      todaySpend: 0,
    });

    const elapsedSignalToOrderMs = orderPlacedAtMs - t0;
    assert.ok(spent > 0, "Expected entry order to execute cleanly");
    assert.ok(
      elapsedSignalToOrderMs < 50,
      `Expected <50ms from signal evaluation to order dispatch, took ${elapsedSignalToOrderMs.toFixed(2)}ms`
    );
  } finally {
    clearAiCache();
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("4. ML snapshot buffer enforces 5,000-record RAM ceiling and filters out illiquid/empty/one-sided series", () => {
  assert.equal(ML_MAX_DATASET_RECORDS, 5_000);
  assert.deepEqual(Array.from(ML_LIQUID_CAPTURE_SERIES), ["KXBTC15M", "KXETH15M"]);

  // Rejects illiquid series, empty books, and one-sided books
  assert.equal(
    shouldCaptureMlLiquidSnapshot("KXNATGAS15M", { yes_bid: 48, yes_ask: 52, no_bid: 48, no_ask: 52 }, "orderbook"),
    false
  );
  assert.equal(
    shouldCaptureMlLiquidSnapshot("KXBTC15M", { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null }, "empty"),
    false
  );
  assert.equal(
    shouldCaptureMlLiquidSnapshot("KXETH15M", { yes_bid: 55, yes_ask: null, no_bid: null, no_ask: 45 }, "one_sided"),
    false
  );
  assert.equal(
    shouldCaptureMlLiquidSnapshot("KXBTC15M", { yes_bid: 52, yes_ask: 54, no_bid: 46, no_ask: 48 }, "orderbook"),
    true
  );

  // Verify strict 5,000-record in-memory ring-buffer cap
  resetInMemoryDbForTest();
  try {
    const baseMs = Date.parse("2026-12-03T12:00:00.000Z");
    for (let i = 0; i < 5_120; i++) {
      recordMlDatasetSnapshot({
        ticker: `KXBTC15M-CAP-${i}`,
        series_ticker: "KXBTC15M",
        round_id: `KXBTC15M-CAP-${i}`,
        phase_bucket: "mid",
        close_time: new Date(baseMs + 600_000).toISOString(),
        captured_at: new Date(baseMs + i * 100).toISOString(),
        target_price: 60000,
        yes_is_above: true,
        spot_price: 60050,
        features: new Array(14).fill(0.25),
        model_probs: {
          ensemble: 0.58,
          gbm_classic: 0.57,
          parkinson_drift: 0.58,
          student_t_jumps: 0.59,
          mean_reversion_ou: 0.57,
        },
        bot_decision: "wait",
        seconds_left: 420,
        quotes: { yes_bid: 54, yes_ask: 56, no_bid: 44, no_ask: 46 },
        quote_source: "orderbook",
      });
    }
    const allInRam = getMlDatasetRecords();
    assert.equal(allInRam.length, 5_000, `RAM buffer must never exceed 5,000 records (got ${allInRam.length})`);
    assert.equal(allInRam[0]?.ticker, "KXBTC15M-CAP-120", "Oldest 120 snapshots must be evicted FIFO");
    assert.equal(allInRam[allInRam.length - 1]?.ticker, "KXBTC15M-CAP-5119");
  } finally {
    resetInMemoryDbForTest();
  }
});
