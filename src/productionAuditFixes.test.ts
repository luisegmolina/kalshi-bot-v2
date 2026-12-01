import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePreEndgameDiscountHarvest } from "./quantBoosters.js";
import { TradingBot } from "./botEngine.js";
import {
  DEFAULT_CONFIG,
  getMlDatasetRecords,
  hasTradeRefRecorded,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
} from "./database.js";
import { runMlOutcomeBackfill } from "./mlBackfill.js";
import { trainLogisticLocalMlModel, ML_FEATURE_NAMES, type MlDatasetRecord } from "./localMlModel.js";

const MODEL_PROBS = {
  ensemble: 0.6,
  gbm_classic: 0.6,
  parkinson_drift: 0.6,
  student_t_jumps: 0.6,
  mean_reversion_ou: 0.6,
};

test("Pre-Endgame 2:30 rejects negative-EV Forex setup (reproduces -$98.13 KXEURUSD15M leak) and low-ATR noise", () => {
  // Exact production failure: KXEURUSD15M @ 86c YES with ensemble fairProbYes=0.8446 (negative EV!)
  const negEvForex = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: true,
    hasDelayedBars: false,
    price: 1.1585,
    targetPrice: 1.1581, // ~3.5 pips
    yesIsAbove: true,
    minutesLeft: 2.08, // 125s
    atrPct: 0.0035,
    atrScale: 0.14,
    chg3mPct: 0.02,
    prevCandleClose: 1.1584,
    yesAsk: 86,
    noAsk: 16,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.8446,
  });
  assert.equal(negEvForex.side, null, "Negative-EV Pre-Endgame setup MUST be rejected");

  // Even with high fairProbYes, tiny 3-pip move on Forex must NOT inflate to +9x ATR under the basis-prone floor
  const tinyPipForex = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: true,
    hasDelayedBars: false,
    price: 1.1585,
    targetPrice: 1.15815, // 3.5 pips = 0.030% -> under 0.012% floor, only 2.5x ATR (< 3.5x req)
    yesIsAbove: true,
    minutesLeft: 2.1,
    atrPct: 0.003,
    atrScale: 0.14,
    chg3mPct: 0.01,
    prevCandleClose: 1.1584,
    yesAsk: 84,
    noAsk: 18,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.93,
  });
  assert.equal(tinyPipForex.side, null, "Tiny Forex pip noise must not inflate ATR cushion past 3.5x");

  // Genuine positive-EV crypto Pre-Endgame setup still passes
  const validCrypto = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: false,
    hasDelayedBars: false,
    price: 91_200,
    targetPrice: 90_800,
    yesIsAbove: true,
    minutesLeft: 2.35,
    atrPct: 0.12,
    atrScale: 1.0,
    chg3mPct: 0.25,
    prevCandleClose: 91_150,
    yesAsk: 84,
    noAsk: 18,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.94,
  });
  assert.equal(validCrypto.side, "yes");
  assert.equal(validCrypto.prob, 0.94);
});

test("Admin Demo Shadow worker never pollutes LIVE ML dataset or duplicates ML backfill", async () => {
  resetInMemoryDbForTest();
  const beforeCount = getMlDatasetRecords(50_000).length;
  const shadowBot = new TradingBot(99811, { adminDemoShadow: true });

  (shadowBot as any).captureMlSnapshotFromAnalysis(
    "KXBTC15M",
    "KXBTC15M-26NOV301500-00",
    new Date(Date.now() + 60_000).toISOString(),
    90_000,
    true,
    1.0,
    {
      ml_features: new Array(ML_FEATURE_NAMES.length).fill(0.5),
      prob_models: {
        ensemble: 0.85,
        gbm_classic: 0.84,
        parkinson_drift: 0.85,
        student_t_jumps: 0.86,
        mean_reversion_ou: 0.85,
      },
      price: 90_200,
      decision: "hold",
      fair_yes_cents: 85,
      fair_no_cents: 15,
    },
    DEFAULT_CONFIG,
    { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
    { obSource: "empty" }
  );

  assert.equal(
    getMlDatasetRecords(50_000).length,
    beforeCount,
    "Demo Shadow worker must NEVER insert rows into LIVE ML dataset"
  );

  let getMarketCalls = 0;
  const mockClient: any = {
    getMarket: async () => {
      getMarketCalls++;
      return { market: { result: "yes" } };
    },
  };
  await (shadowBot as any).resolvePendingMlSnapshots(mockClient);
  assert.equal(getMarketCalls, 0, "Demo Shadow worker must NEVER run ML backfill");
});

test("runMlOutcomeBackfill single-flight lock prevents duplicate concurrent Kalshi getMarket probes", async () => {
  resetInMemoryDbForTest();
  const ticker = `KXBTC15M-SINGLEFLIGHT-${Date.now()}`;
  recordMlDatasetSnapshot({
    series_ticker: "KXBTC15M",
    ticker,
    round_id: ticker,
    phase_bucket: "late",
    captured_at: new Date(Date.now() - 120_000).toISOString(),
    close_time: new Date(Date.now() - 30_000).toISOString(),
    target_price: 90_000,
    yes_is_above: true,
    spot_price: 90_100,
    seconds_left: 30,
    features: new Array(ML_FEATURE_NAMES.length).fill(0.1),
    model_probs: MODEL_PROBS,
    quotes: { yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 },
    quote_source: "orderbook",
  });

  let probeCount = 0;
  const slowFetcher = async (tk: string): Promise<"yes" | "no" | null> => {
    probeCount++;
    await new Promise((r) => setTimeout(r, 40));
    return tk === ticker ? "yes" : null;
  };

  const [r1, r2] = await Promise.all([
    runMlOutcomeBackfill(slowFetcher, { limit: 10, maxProbes: 10, maxResolutions: 5 }),
    runMlOutcomeBackfill(slowFetcher, { limit: 10, maxProbes: 10, maxResolutions: 5 }),
  ]);
  assert.strictEqual(r1, r2, "Concurrent backfill calls must share the same in-flight promise");
  assert.equal(probeCount, 1, "Concurrent callers must only probe the pending ticker once");
});

test("Smart Maker + IOC multi-leg entry stores BOTH smOid and IOC order_id in fill_ids to stop phantom SELL duplicates", async () => {
  const uid = 99812;
  const bot = new TradingBot(uid);
  const ticker = `KXHYPE15M-MULTILEG-${Date.now()}`;
  const smOid = "sm-leg-order-uuid-001";
  const iocOid = "ioc-leg-order-uuid-002";

  const mockClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: {
        yes_bid: 40,
        yes_ask: 43,
        no_bid: 57,
        no_ask: 60,
        yes_levels: [[40, 80]],
        no_levels: [[57, 80]],
      },
      source: "ws",
    }),
    placeOrderFast: async () => ({
      order_id: smOid,
      client_order_id: "cid-sm-001",
      filled: 4,
      latency_ms: 12,
      response: { order: { order_id: smOid, fill_count: 4, status: "resting" } },
    }),
    getOrder: async () => ({ status: "canceled", fill_count: 4, remaining_count: 0 }),
    cancelOrderFast: async () => ({ ok: true }),
    placeLimitOrder: async (_tk: string, _side: string, count: number, priceCents: number) => ({
      order_id: iocOid,
      client_order_id: "cid-ioc-002",
      filled: count,
      avg_price_cents: priceCents,
      latency_ms: 10,
      response: { order: { order_id: iocOid, fill_count: count, average_fill_price: priceCents } },
    }),
    placeRestingSellOrder: async () => ({ order_id: "tp-001", latency_ms: 8 }),
  };

  const cfg: any = {
    ...DEFAULT_CONFIG,
    user_id: uid,
    mode: "demo",
    strategy_mode: "smart_15m_automaton",
    sizing_mode: "fixed_contracts",
    contracts_per_trade: 10,
    max_order_usd: 50,
    smart_maker_first_enabled: 1,
    liquidity_guard_mode: "cap_to_book",
    tp_cents: 12,
    sl_cents: 16,
  };

  const filled = await (bot as any).executeCandidateEntry({
    client: mockClient,
    cfg,
    chosen: {
      series: "KXHYPE15M",
      ticker,
      minutesLeft: 8.5,
      yesBid: 40,
      yesAsk: 43,
      noBid: 57,
      noAsk: 60,
      obFetchedAtMs: Date.now(),
      obSummary: {
        yes_bid: 40,
        yes_ask: 43,
        no_bid: 57,
        no_ask: 60,
        yes_levels: [[40, 80]],
        no_levels: [[57, 80]],
      },
      analysis: {
        decision: "no",
        fair_yes_cents: 28,
        fair_no_cents: 72,
        prob_models: { ensemble: 0.28, gbm_classic: 0.29, parkinson_drift: 0.28, student_t_jumps: 0.27, mean_reversion_ou: 0.28 },
        reason: "Test multi-leg smart maker",
      },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "smart_15m_automaton",
    availableBalanceUsd: 500,
    remainingDailyUsd: 500,
    maxSpendCfg: 500,
    todaySpend: 0,
  });

  assert.ok(filled > 0, "Multi-leg entry should return positive USD cost");
  assert.equal(hasTradeRefRecorded("demo", iocOid, uid), true, "IOC order_id must be recorded");
  assert.equal(
    hasTradeRefRecorded("demo", smOid, uid),
    true,
    "Smart Maker order_id MUST be recorded in fill_ids so syncKalshiHistory never creates a phantom SELL trade"
  );
});

test("Pre-Endgame 2:30 sizing is strictly capped at <=5% on Forex/basis-prone instead of 18% Endgame tier", async () => {
  const uid = 99813;
  const bot = new TradingBot(uid);
  const ticker = `KXEURUSD15M-PRECAP-${Date.now()}`;
  let placedCount = 0;

  const mockClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: {
        yes_bid: 84,
        yes_ask: 86,
        no_bid: 14,
        no_ask: 16,
        yes_levels: [[84, 200]],
        no_levels: [[14, 200]],
      },
      source: "ws",
    }),
    placeLimitOrder: async (_tk: string, _side: string, count: number, priceCents: number) => {
      placedCount = count;
      return {
        order_id: "pre-end-001",
        client_order_id: "cid-pre-001",
        filled: count,
        avg_price_cents: priceCents,
        latency_ms: 8,
        response: { order: { order_id: "pre-end-001", fill_count: count, average_fill_price: priceCents } },
      };
    },
  };

  const cfg: any = {
    ...DEFAULT_CONFIG,
    user_id: uid,
    mode: "demo",
    strategy_mode: "smart_15m_automaton",
    sizing_mode: "pct_balance",
    order_size_pct: 4,
    max_order_usd: 200,
    smart_maker_first_enabled: 0,
    endgame_maker_snipe_enabled: 0,
  };

  // 1) Yahoo Forex (KXEURUSD15M) is now strictly excluded from Endgame/Pre-Endgame whitelist -> 0 contracts filled!
  const forexBlocked = await (bot as any).executeCandidateEntry({
    client: mockClient,
    cfg,
    chosen: {
      series: "KXEURUSD15M",
      ticker,
      minutesLeft: 2.15,
      yesBid: 84,
      yesAsk: 86,
      noBid: 14,
      noAsk: 16,
      obFetchedAtMs: Date.now(),
      obSummary: {
        yes_bid: 84,
        yes_ask: 86,
        no_bid: 14,
        no_ask: 16,
        yes_levels: [[84, 200]],
        no_levels: [[14, 200]],
      },
      analysis: {
        decision: "yes",
        is_endgame_harvest: true,
        is_pre_endgame_discount: true,
        endgame_cushion_atr: 5.5,
        fair_yes_cents: 93,
        fair_no_cents: 7,
        prob_models: { ensemble: 0.93, gbm_classic: 0.93, parkinson_drift: 0.93, student_t_jumps: 0.93, mean_reversion_ou: 0.93 },
        reason: "PRE-ENDGAME GANGA 2:30",
      },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "smart_15m_automaton",
    availableBalanceUsd: 554,
    remainingDailyUsd: 500,
    maxSpendCfg: 500,
    todaySpend: 0,
  });
  assert.equal(forexBlocked, 0, "Yahoo Forex must be excluded from Endgame/Pre-Endgame execution");

  // 2) Allowed basis-prone Elite index (KXINX15M) running Pre-Endgame 2:30 is strictly capped at <=5% (~32 ct) instead of 18% tier!
  const inxTicker = `KXINX15M-TEST-PRE-${Date.now()}`;
  const filled = await (bot as any).executeCandidateEntry({
    client: mockClient,
    cfg,
    chosen: {
      series: "KXINX15M",
      ticker: inxTicker,
      minutesLeft: 2.15,
      yesBid: 84,
      yesAsk: 86,
      noBid: 14,
      noAsk: 16,
      obFetchedAtMs: Date.now(),
      obSummary: {
        yes_bid: 84,
        yes_ask: 86,
        no_bid: 14,
        no_ask: 16,
        yes_levels: [[84, 200]],
        no_levels: [[14, 200]],
      },
      analysis: {
        decision: "yes",
        is_endgame_harvest: true,
        is_pre_endgame_discount: true,
        endgame_cushion_atr: 5.5,
        fair_yes_cents: 93,
        fair_no_cents: 7,
        prob_models: { ensemble: 0.93, gbm_classic: 0.93, parkinson_drift: 0.93, student_t_jumps: 0.93, mean_reversion_ou: 0.93 },
        reason: "PRE-ENDGAME GANGA 2:30",
      },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "smart_15m_automaton",
    availableBalanceUsd: 554,
    remainingDailyUsd: 500,
    maxSpendCfg: 500,
    todaySpend: 0,
  });

  // 5% of $554 = $27.70 -> at 86c/ct max 32 contracts (vs 113 contracts / $97.18 before!)
  assert.ok(filled > 0 && placedCount <= 33, `Expected Pre-Endgame basis-prone index contracts <= 33 (~5% cap), got ${placedCount}`);
});

test("Single-day ML training failure reports clear 1-day calendar holdout explanation instead of train=0, val=0", () => {
  const singleDayRecords: MlDatasetRecord[] = Array.from({ length: 65 }, (_, i) => ({
    id: i + 1,
    ticker: `KXBTC15M-26NOV30-R${i}`,
    series_ticker: "KXBTC15M",
    round_id: `KXBTC15M-26NOV30-R${i}`,
    close_time: `2026-11-30T15:${String(i % 60).padStart(2, "0")}:30.000Z`,
    round_started_at: `2026-11-30T14:${String(i % 60).padStart(2, "0")}:00.000Z`,
    captured_at: `2026-11-30T15:${String(i % 60).padStart(2, "0")}:00.000Z`,
    phase_bucket: "late",
    target_price: 90_000,
    yes_is_above: true,
    spot_price: 90_100,
    seconds_left: 30,
    features: new Array(ML_FEATURE_NAMES.length).fill(i % 2 === 0 ? 0.8 : -0.8),
    model_probs: MODEL_PROBS,
    yes_bid: 55,
    yes_ask: 57,
    no_bid: 43,
    no_ask: 45,
    yes_mid_prob: 0.56,
    spread_cents: 2,
    price_valid: true,
    price_validation_errors: [],
    quote_source: "orderbook",
    book_state: "two_sided",
    quotes_imputed: false,
    bot_decision: "hold",
    outcome_yes: i % 2 === 0 ? 1 : 0,
    resolved_at: `2026-11-30T15:${String(i % 60).padStart(2, "0")}:45.000Z`,
    resolution_source: "kalshi_settlement",
  }));

  const res = trainLogisticLocalMlModel(singleDayRecords);
  assert.equal(res.ok, false);
  assert.match(res.error || "", /Solo hay 1 día calendario.*al menos 2 días distintos/i);
});
