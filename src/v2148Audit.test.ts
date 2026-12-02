import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_FALLBACK_MODEL_NAME,
  AI_MODEL_NAME,
  buildRetryPlan,
  clearAiCache,
  generateStructuredJsonWithRetry,
  isModelInCooldown,
  resetAiModelHealth,
} from "./aiTrader.js";
import { buildAnalyticsSummary, classifyStrategyLabel } from "./analytics.js";
import {
  TradingBot,
  botManager,
  evaluateAutoProfileRuntimeSwitch,
  evaluateStrikeShieldDecision,
  extractFillPricesCents,
  parseFillPriceCents,
} from "./botEngine.js";
import {
  KalshiClient,
  roundKalshiFillCount,
  roundKalshiPositionContracts,
  setKalshiTelemetryHook,
  type KalshiWireTelemetryEvent,
} from "./kalshiClient.js";
import { DEFAULT_CONFIG, getRecentTrades, resetInMemoryDbForTest, recordTrade, type TradeRecord } from "./database.js";
import {
  ENDGAME_MIN_TOP3_BOOK_CONTRACTS,
  evaluateEarlyOpeningGuard,
  evaluateEndgameBlockHarvest,
  isEndgameEliteSeries,
  resolveEffectiveMinAtrPct,
} from "./marketAnalyzer.js";
import {
  computeOrderbookImbalance,
  evaluateOrderbookFlowGate,
  resetOrderbookFlowHistoryForTest,
} from "./orderbookFlow.js";
import { MARKET_SPECIALIZED_PROFILES, PRESETS_CFG, resolveMarketSpecializedConfig } from "./presets.js";
import type { AutoProfileSelectionResult } from "./autoProfileSelector.js";
import crypto from "node:crypto";

function makeMockAutoDecision(key: string, confidence = 85): AutoProfileSelectionResult {
  return {
    recommended_key: key,
    label: key,
    short_label: key,
    badge: "Test",
    confidence,
    market_condition_es: "Tendencia",
    market_condition_en: "Trend",
    reason_es: "Prueba unitaria",
    reason_en: "Unit test",
    evaluated_at: new Date().toISOString(),
    metrics: {
      regime: "TENDENCIA ALCISTA",
      macro_60m_score: 70,
      atr_pct: 0.09,
      spread_cents: 2,
      rsi: 58,
      bb_pos: 55,
      vol_ratio: 1.2,
      minutes_left: 10,
      ai_available: true,
    },
    top_candidates: [
      { key, label: key, badge: "Top 1", score: 90, fit_es: "Top 1", fit_en: "Top 1" },
      { key: "ai_hibrido", label: "IA + Quant Autónomo", badge: "Top 2", score: 84, fit_es: "Top 2", fit_en: "Top 2" },
    ],
  };
}

test("evaluateAutoProfileRuntimeSwitch prevents sticky endgame_safe trap across 15m round rollover", () => {
  // Case 1: With auto_endgame_harvest=1, mid-round profile is NOT overwritten into endgame_safe at 1.2m left
  const holdMidRound = evaluateAutoProfileRuntimeSwitch({
    autoSelectEnabled: true,
    openPositionsCount: 0,
    currentStrategyMode: "smart_15m_automaton",
    currentPresetKey: "automata_15m",
    autoDecision: makeMockAutoDecision("endgame_safe", 92),
    minutesLeft: 1.2,
    autoEndgameHarvestEnabled: true,
    elapsedSinceLastSwitchMs: 1_200_000,
  });
  assert.equal(holdMidRound.shouldSwitch, false);
  assert.equal(holdMidRound.targetPresetKey, "automata_15m");

  // Case 2: If bot was in endgame_safe when new round starts (minutesLeft=14.2 > 3.2), exits immediately (0ms hysteresis)
  const immediateExit = evaluateAutoProfileRuntimeSwitch({
    autoSelectEnabled: true,
    openPositionsCount: 0,
    currentStrategyMode: "endgame_safe",
    currentPresetKey: "endgame_safe",
    autoDecision: makeMockAutoDecision("ganar_ronda", 82),
    minutesLeft: 14.2,
    autoEndgameHarvestEnabled: true,
    elapsedSinceLastSwitchMs: 45_000, // Even within 15m hysteresis!
  });
  assert.equal(immediateExit.shouldSwitch, true);
  assert.equal(immediateExit.targetPresetKey, "ganar_ronda");
});

test("classifyStrategyLabel and buildAnalyticsSummary attribute Cierre Seguro Bloque 15M and Sincronizado Kalshi cleanly", () => {
  assert.equal(
    classifyStrategyLabel("[MULTI KXUSDCAD15M] CIERRE SEGURO BLOQUE 15M (2.1x ATR sobre Target)"),
    "Endgame Seguro"
  );
  assert.equal(classifyStrategyLabel("Sincronizado Kalshi LIVE (Compra · Taker)"), "Manual");
  assert.equal(
    classifyStrategyLabel("[MULTI KXDOGE15M] IA + QUANT CONFIRMADO (75% · +EV +20.2¢) -> NO"),
    "Gemini AI"
  );

  const nowIso = new Date().toISOString();
  const sampleTrades: TradeRecord[] = [
    {
      id: 1,
      user_id: 1,
      created_at: nowIso,
      mode: "live",
      ticker: "KXUSDCAD15M-TEST",
      side: "no",
      contracts: 16,
      price_cents: 88,
      cost_usd: 14.08,
      pnl_usd: 0,
      status: "filled",
      reason: "[MULTI KXUSDCAD15M] CIERRE SEGURO BLOQUE 15M (2.1x ATR)",
      client_order_id: "c1",
    },
    {
      id: 2,
      user_id: 1,
      created_at: nowIso,
      mode: "live",
      ticker: "KXUSDCAD15M-TEST",
      side: "no (SETTLE WIN)",
      contracts: 16,
      price_cents: 100,
      cost_usd: 0,
      pnl_usd: 1.92,
      status: "placed",
      reason: "LIQUIDACIÓN KALSHI (GANADA) | Cobro $16.00 | Costo $14.08 | PnL neto +1.92 USD",
      client_order_id: "",
    },
  ];
  const summary = buildAnalyticsSummary(sampleTrades, "live", 1);
  const endgameBucket = summary.by_strategy.find((s) => s.name === "Endgame Seguro");
  assert.ok(endgameBucket, "Expected Endgame Seguro bucket in by_strategy");
  assert.equal(endgameBucket!.trades, 1);
  assert.equal(endgameBucket!.pnl, 1.92);
});

test("Expanded MARKET_SPECIALIZED_PROFILES cover Copper, DOGE, NEAR, HYPE, and ZEC with strict risk discipline", () => {
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXCOPPER15M?.status, "live");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXAUDUSD15M?.status, "live");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXDOGE15M?.status, "live");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXNEAR15M?.status, "paper");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXHYPE15M?.status, "paper");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXZEC15M?.status, "discarded");

  // Never raise risk_mult > 1.0 to compensate for lower WR
  for (const [k, prof] of Object.entries(MARKET_SPECIALIZED_PROFILES)) {
    assert.ok(prof.risk_mult <= 1.0, `${k} risk_mult must never exceed 1.0`);
    if (prof.status !== "live") {
      assert.ok(prof.risk_mult <= 0.8, `${k} non-live profile must scale down risk_mult <= 0.8`);
    }
  }

  const baseCfg = { user_id: 1, ...DEFAULT_CONFIG };
  const hypeCfg = resolveMarketSpecializedConfig(baseCfg, "KXHYPE15M");
  assert.ok(hypeCfg.min_edge_cents >= 9);
  assert.equal(hypeCfg.max_trades_per_market, 1);
});

test("generateStructuredJsonWithRetry escalates persistent primary failures to 60m cooldown and faster probe timeout", async () => {
  resetAiModelHealth();
  clearAiCache();
  let now = 5_000_000;
  const failPrimary = async ({ model }: { model: string }) => {
    if (model === AI_MODEL_NAME) {
      throw new Error("503 Service Unavailable");
    }
    return { text: '{"decision":"wait"}' };
  };

  // Failure #1 -> 90s cooldown, primary probe timeout tightens to 1450ms
  await generateStructuredJsonWithRetry(null, "t1", {}, { now: () => now, sleep: async () => {}, invoker: failPrimary });
  now += 95_000;
  assert.equal(buildRetryPlan(now)[0].timeoutMs, 1_450);

  // Failure #2 -> 5m (300s)
  await generateStructuredJsonWithRetry(null, "t2", {}, { now: () => now, sleep: async () => {}, invoker: failPrimary });
  now += 305_000;

  // Failure #3 -> 15m (900s)
  await generateStructuredJsonWithRetry(null, "t3", {}, { now: () => now, sleep: async () => {}, invoker: failPrimary });
  now += 905_000;

  // Failure #4 -> 60m (3600s) extended cooldown
  await generateStructuredJsonWithRetry(null, "t4", {}, { now: () => now, sleep: async () => {}, invoker: failPrimary });
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now + 1_800_000), true);
  assert.equal(buildRetryPlan(now + 1_800_000)[0].model, AI_FALLBACK_MODEL_NAME);
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now + 3_605_000), false);
  resetAiModelHealth();
});

test("KalshiClient.getOrderbook coalesces concurrent calls and marks gateway 503 fallback cleanly", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const client = new KalshiClient("test-key", pem, "demo");

  const events: KalshiWireTelemetryEvent[] = [];
  setKalshiTelemetryHook((ev) => events.push(ev));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    // 1) Transient 503 on Attempt #1 followed by 200 OK on Attempt #2 emits NO false error event
    globalThis.fetch = (async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response("<html>503</html>", { status: 503 });
      }
      return new Response(JSON.stringify({ orderbook_fp: { yes_dollars: [[0.55, 10]], no_dollars: [[0.43, 12]] } }), {
        status: 200,
      });
    }) as typeof fetch;

    const [ob1, ob2] = await Promise.all([
      client.getOrderbook("KXBTC15M-RETRY", 3),
      client.getOrderbook("KXBTC15M-RETRY", 3),
    ]);
    assert.ok(ob1.orderbook_fp);
    assert.deepEqual(ob1, ob2);
    // Concurrent calls shared a single flight (2 HTTP attempts total: 1st 503 + 2nd 200)
    assert.equal(fetchCalls, 2);
    assert.equal(events.filter((e) => !e.ok).length, 0);
    assert.equal(events.filter((e) => e.ok && (e.retry_count ?? 0) > 0).length, 1);

    // 2) Persistent 503 across all attempts marks degraded_fallback=true and falls back to cached orderbook
    events.length = 0;
    globalThis.fetch = (async () => new Response("<html>503 Service Unavailable</html>", { status: 503 })) as typeof fetch;
    const cachedFallback = await client.getOrderbook("KXBTC15M-RETRY", 3);
    assert.ok(cachedFallback.orderbook_fp);
    assert.equal(events.length, 1);
    assert.equal(events[0].degraded_fallback, true);
  } finally {
    globalThis.fetch = origFetch;
    setKalshiTelemetryHook(null);
  }
});

test("v2.152: Stop Loss ONLY fires when BOTH SL price condition AND losing 15m round hold (blocks micro-noise, unverified spot, and non-SL price)", async () => {
  const nowMs = Date.now();
  const ticker = "KXDOGE15M-26NOV270915-15";

  // 1) Bot position touching Strike within -0.15x ATR micro-noise (#2442 KXDOGE15M / #2416 KXBTC15M) -> SL BLOCKED
  const strikeNoiseBlocked = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 54 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 0.19995,
      targetPrice: 0.20000,
      yesIsAbove: true,
      atrPct: 0.20,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 6.0,
    currentBid: 31,
    ticker,
    slCents: 20,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(strikeNoiseBlocked.overrideTrigger, null);
  assert.equal(strikeNoiseBlocked.shielded, true);

  // 2) Live check with missing/unverified Spot-vs-Target (`requireVerifiedTargetLoss: true`) -> fail-safe SL BLOCKED
  const unverifiedBlocked = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 60 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: null,
    minutesLeft: 5.0,
    currentBid: 38,
    ticker,
    slCents: 18,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(unverifiedBlocked.overrideTrigger, null);
  assert.equal(unverifiedBlocked.shielded, true);

  // 3) Losing the 15m round (-1.2x ATR) BUT SL price condition NOT met (Bid 46c > 54c - 20c = 34c) -> SL BLOCKED
  const slNotMetBlocked = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 54 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 0.19940,
      targetPrice: 0.20000,
      yesIsAbove: true,
      atrPct: 0.20,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 5.0,
    currentBid: 46,
    ticker,
    slCents: 20,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(slNotMetBlocked.overrideTrigger, null);
  assert.equal(slNotMetBlocked.shielded, true);

  // 4) BOTH SL price condition met (Bid 31c <= 34c) AND genuinely losing 15m round (-1.5x ATR) -> SL FIRES!
  const bothConditionsMet = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 54 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 0.19940,
      targetPrice: 0.20000,
      yesIsAbove: true,
      atrPct: 0.20,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 5.0,
    currentBid: 31,
    ticker,
    slCents: 20,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(bothConditionsMet.overrideTrigger, "SL");
  assert.equal(bothConditionsMet.shielded, false);
});

test("v2.152: Sub-penny 0.1c fills (#925), fractional 1.01+5.99 fills (#3868/#3870), orphan positions (#1011/#927), and partial TP Maker reconciliation (#1010)", async () => {
  // 1) Sub-penny $0.0010 NO fill (916x NO @ 0.1c = $0.92, #925) never defaults to 50c ($458.00)!
  const subPenny = extractFillPricesCents({
    side: "no",
    yes_price_dollars: "0.9990",
    no_price_dollars: "0.0010",
  });
  assert.equal(subPenny.noPriceCents, 1);
  assert.equal(subPenny.yesPriceCents, 99);
  assert.ok(Math.abs(subPenny.reportedExactCents - 0.1) < 0.001);
  assert.equal(Number(((916 * subPenny.reportedExactCents) / 100).toFixed(2)), 0.92);
  assert.equal(parseFillPriceCents("0.9990", "no", 50), 1);

  // 2) Fractional fills 1.01 + 5.99 = 7 (#3868 + #3870) and fractional positions 12.63 -> 13 (#927), 20.93 -> 21 (#1011)
  assert.equal(roundKalshiFillCount("1.01"), 1);
  assert.equal(roundKalshiFillCount("5.99"), 6);
  assert.equal(roundKalshiFillCount("1.01") + roundKalshiFillCount("5.99"), 7);
  assert.equal(roundKalshiPositionContracts(12.63), 13);
  assert.equal(roundKalshiPositionContracts(-20.93), 21);
  assert.equal(roundKalshiPositionContracts(0.01), 0);

  // 3) Partial 1x TP Maker snapshot (#1010) upgrades cleanly to full 7x TP Maker when remaining fills arrive in syncKalshiHistory
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(95);
    const tpOrderId = "01a21d5e-5860-7d46-af06-c6fe790ca118";
    const tk = "KXNEAR15M-26NOV270930-30";
    bot.registerKnownTpOrder({
      order_id: tpOrderId,
      ticker: tk,
      side: "no",
      entry_cents: 59,
      tp_price: 77,
      contracts: 7,
      placed_at_ms: Date.now(),
    });
    // Earlier partial snapshot only recorded 1x of 7x
    recordTrade({
      user_id: 95,
      mode: "live",
      ticker: tk,
      side: "no (TP)",
      contracts: 1,
      price_cents: 77,
      cost_usd: 0,
      client_order_id: tpOrderId,
      order_id: tpOrderId,
      reason: "TAKE PROFIT MAKER +18¢ | parcial",
      pnl_usd: 0.16,
      silent: true,
    });

    const mockClient: any = {
      getFills: async () => [
        {
          trade_id: "f-tp-1",
          order_id: tpOrderId,
          ticker: tk,
          side: "yes",
          action: "sell",
          count: 1,
          yes_price: 23,
          no_price: 77,
          is_taker: false,
          created_time: new Date().toISOString(),
        },
        {
          trade_id: "f-tp-2",
          order_id: tpOrderId,
          ticker: tk,
          side: "yes",
          action: "sell",
          count: 6,
          yes_price: 23,
          no_price: 77,
          is_taker: false,
          created_time: new Date().toISOString(),
        },
      ],
      getSettlements: async () => [],
    };
    await bot.syncKalshiHistory(
      mockClient,
      { user_id: 95, ...DEFAULT_CONFIG, mode: "live", settlements_since_ts: new Date(Date.now() - 3600_000).toISOString() },
      true
    );
    const rows = getRecentTrades(5, 95, "live");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].contracts, 7);
    assert.ok(rows[0].pnl_usd > 1.0, `Expected full 7x Maker TP PnL > $1.00, got ${rows[0].pnl_usd}`);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});


test("v2.153+: 4 Golden Rules block Gold contango (#1080 KXGOLD15M), Yahoo Forex (#11372 KXAUDUSD15M), thin altcoins, delayed bars, <89c asks, and <2.5x ATR while allowing deep benchmarks at ~1:30", () => {
  // Rule 1: Whitelist check (BTC, ETH, S&P, NDQ only — Yahoo Forex excluded due to feed basis)
  assert.equal(isEndgameEliteSeries("KXBTC15M"), true);
  assert.equal(isEndgameEliteSeries("KXETH15M"), true);
  assert.equal(isEndgameEliteSeries("KXINX15M"), true);
  assert.equal(isEndgameEliteSeries("KXNDQ15M"), true);
  assert.equal(isEndgameEliteSeries("KXAUDUSD15M"), false);
  assert.equal(isEndgameEliteSeries("KXUSDCAD15M"), false);
  assert.equal(isEndgameEliteSeries("KXEURUSD15M"), false);
  assert.equal(isEndgameEliteSeries("KXGOLD15M"), false);
  assert.equal(isEndgameEliteSeries("KXSILVER15M"), false);
  assert.equal(isEndgameEliteSeries("KXNATGAS15M"), false);
  assert.equal(isEndgameEliteSeries("KXNEAR15M"), false);
  assert.equal(isEndgameEliteSeries("KXDOGE15M"), false);
  assert.equal(isEndgameEliteSeries("KX30YRRATE15M"), false);

  // Exact reproduction of Gold #1080 loss (KXGOLD15M, 41s left, +10.0x fake GC=F contango ATR, 86c YES Ask) -> BLOCKED!
  const goldBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXGOLD15M",
    strictGoldenRules: true,
    price: 2675.0,
    targetPrice: 2655.0,
    yesIsAbove: true,
    minutesLeft: 41 / 60,
    atrPct: 0.075,
    chg3mPct: 0.02,
    yesAsk: 86,
    noAsk: 16,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.96,
    prevCandleClose: 2674.5,
  });
  assert.equal(goldBlocked.side, null);
  assert.match(goldBlocked.reason, /bloqueado en KXGOLD15M/i);

  // Delayed exchange bars (>240s lag) on S&P 500 -> BLOCKED
  const delayedBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXINX15M",
    strictGoldenRules: true,
    hasDelayedBars: true,
    price: 6020,
    targetPrice: 6000,
    yesIsAbove: true,
    minutesLeft: 1.4,
    atrPct: 0.05,
    chg3mPct: 0.04,
    yesAsk: 91,
    noAsk: 11,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.95,
    prevCandleClose: 6019,
  });
  assert.equal(delayedBlocked.side, null);

  // BTC with >=3x ATR cushion at 1.5m (90s) BUT Ask is 86c (<89c book confirmation) -> BLOCKED
  const unconfirmedBookBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXBTC15M",
    strictGoldenRules: true,
    price: 95_350,
    targetPrice: 95_000,
    yesIsAbove: true,
    minutesLeft: 1.5,
    atrPct: 0.10,
    chg3mPct: 0.08,
    yesAsk: 86,
    noAsk: 16,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.95,
    prevCandleClose: 95_320,
  });
  assert.equal(unconfirmedBookBlocked.side, null);

  // BTC at 1.5m (90s) with only 2.0x ATR (<2.5x ATR required) -> BLOCKED
  const shallowCushionBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXBTC15M",
    strictGoldenRules: true,
    price: 95_190,
    targetPrice: 95_000,
    yesIsAbove: true,
    minutesLeft: 1.5,
    atrPct: 0.10,
    chg3mPct: 0.04,
    yesAsk: 91,
    noAsk: 11,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.95,
    prevCandleClose: 95_180,
  });
  assert.equal(shallowCushionBlocked.side, null);

  // Valid ~1:30 (90s) Endgame setup on KXETH15M (multi-source BRTI): >=3.0x ATR, prior candle confirmed, Ask 91c, spread 2c -> ALLOWED!
  const ethAllowed = evaluateEndgameBlockHarvest({
    seriesTicker: "KXETH15M",
    strictGoldenRules: true,
    spotSourcesCount: 3,
    price: 3480,
    targetPrice: 3500,
    yesIsAbove: true,
    minutesLeft: 1.5,
    atrPct: 0.14,
    atrScale: 1.0,
    chg3mPct: -0.08,
    yesAsk: 11,
    noAsk: 91,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.04,
    prevCandleClose: 3483,
  });
  assert.equal(ethAllowed.side, "no");
  assert.equal(ethAllowed.ask, 91);
  assert.ok(ethAllowed.cushionAtr >= 2.5);
  assert.ok(ethAllowed.netYieldCents >= 8.0);
});

test("v2.153: Endgame execution enforces Top-3 book depth (>=35 ct at exact Ask), pure 0c-sweep IOC, and 12% (10%-15%) bankroll sizing", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(96);
    const tk = "KXBTC15M-26NOV271300-00";
    let placedIocCalls: Array<{ ticker: string; side: string; count: number; priceCents: number; slip: number }> = [];
    let restingBuyCalled = false;

    const makeMockClient = (noAskDepthAt91: number): any => ({
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => ({
        summary: {
          yes_bid: 9,
          yes_ask: 11,
          no_bid: 89,
          no_ask: 91,
          // NO Ask @ 91c corresponds to YES Bid @ 9c (100 - 9 = 91c)
          yes_levels: [
            [9, noAskDepthAt91],
            [4, 500],
          ],
          no_levels: [[89, 120]],
        },
        source: "ws",
      }),
      placeRestingBuyOrder: async () => {
        restingBuyCalled = true;
        return { filled: 0, order_id: "never" };
      },
      placeLimitOrder: async (ticker: string, side: string, count: number, priceCents: number, slip = 0) => {
        placedIocCalls.push({ ticker, side, count, priceCents, slip });
        return {
          client_order_id: "c-endgame-1",
          order_id: "o-endgame-1",
          filled: count,
          remaining: 0,
          avg_price_cents: priceCents,
          status: "executed",
          exchange_index: 0,
          latency_ms: 18,
          response: { order: { fill_count_fp: count.toFixed(2), taker_fill_cost_dollars: ((count * priceCents) / 100).toFixed(2) } },
        };
      },
      getBalance: async () => 316,
    });

    const baseCandidate = {
      series: "KXBTC15M",
      ticker: tk,
      minutesLeft: 1.5,
      yesAsk: 11,
      noAsk: 91,
      yesBid: 9,
      noBid: 89,
      obFetchedAtMs: Date.now(),
      obSummary: null,
      analysis: {
        decision: "no",
        is_endgame_harvest: true,
        fair_yes_cents: 4,
        fair_no_cents: 96,
        edge_no_cents: 8.2,
        phase_tp_cents: 0,
        phase_sl_cents: 0,
        reason: "CIERRE SEGURO BLOQUE 15M [90s] -> NO @ 91¢",
      },
    };

    const userCfg = {
      user_id: 96,
      ...DEFAULT_CONFIG,
      mode: "live" as const,
      maker_entry: 1, // Even with maker_entry=1, Endgame MUST use pure IOC!
      sizing_mode: "fixed_usd" as const,
      order_size_usd: 200, // Even if user had $200 configured, Rule #4 caps Endgame to 12% (<=15%) of $316!
      max_order_usd: 500,
    };

    // Case A: Thin Top-3 book (only 12 ct resting at 91c < 35 ct minimum, even with 500 ct deeper at 96c) -> SKIPPED (0 filled)!
    const thinFilled = await (bot as any).executeCandidateEntry({
      client: makeMockClient(12),
      cfg: userCfg,
      chosen: { ...baseCandidate },
      primarySeries: "KXBTC15M",
      multiScanEnabled: true,
      stratCur: "ai_quant_hybrid",
      availableBalanceUsd: 316,
      remainingDailyUsd: 500,
      maxSpendCfg: 500,
      todaySpend: 0,
    });
    assert.equal(thinFilled, 0);
    assert.equal(placedIocCalls.length, 0);
    assert.equal(restingBuyCalled, false);
    assert.ok(ENDGAME_MIN_TOP3_BOOK_CONTRACTS >= 35);

    // Case B: Deep Top-3 book (280 ct resting at exact 91c) on $316 account -> Pure IOC, 0c sweep, ~12% ($37.31) sizing!
    const deepFilled = await (bot as any).executeCandidateEntry({
      client: makeMockClient(280),
      cfg: userCfg,
      chosen: { ...baseCandidate },
      primarySeries: "KXBTC15M",
      multiScanEnabled: true,
      stratCur: "ai_quant_hybrid",
      availableBalanceUsd: 316,
      remainingDailyUsd: 500,
      maxSpendCfg: 500,
      todaySpend: 0,
    });
    assert.ok(deepFilled > 0);
    assert.equal(restingBuyCalled, false, "Endgame must use pure IOC, never resting maker buy");
    assert.equal(placedIocCalls.length, 1);
    assert.equal(placedIocCalls[0].priceCents, 91);
    assert.equal(placedIocCalls[0].slip, 0);
    const deployedUsdOn316 = (placedIocCalls[0].count * 91) / 100;
    assert.ok(
      deployedUsdOn316 >= 31.6 && deployedUsdOn316 <= 47.4,
      `Expected 10%-15% of $316 ($31.60-$47.40), got $${deployedUsdOn316.toFixed(2)} (${placedIocCalls[0].count}x)`
    );
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});


test("v2.154: placeRestingSellOrder NEVER combines reduce_only with good_till_canceled (fixes HTTP 400 invalid_order on /api/position/update-tp), prevents fractional over-sell, and releases commodity SL at <=22c", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const client = new KalshiClient("test-key", pem, "demo");
  const origFetch = globalThis.fetch;
  const capturedBodies: any[] = [];
  try {
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      if (init?.body) capturedBodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          order: {
            order_id: `tp-gtc-${capturedBodies.length}`,
            client_order_id: `c-gtc-${capturedBodies.length}`,
            status: "resting",
            fill_count_fp: "0.00",
            remaining_count_fp: "10.12",
          },
        }),
        { status: 201 }
      );
    }) as typeof fetch;

    // 1a) Resting GTC TP Maker MUST NOT include reduce_only (Kalshi V2 rejects GTC + reduce_only with HTTP 400 invalid_order!)
    await client.placeRestingSellOrder("KXBTC15M-TEST", "yes", 11, 72, 10.12);
    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0].time_in_force, "good_till_canceled");
    assert.equal(
      capturedBodies[0].reduce_only,
      undefined,
      "good_till_canceled resting TP must NEVER send reduce_only: true (Kalshi HTTP 400 invalid_order)"
    );
    assert.equal(capturedBodies[0].count, "10.12", "Uses exact fractional count 10.12 instead of rounded-up 11.00");

    // 1b) IOC sellPosition STILL sends reduce_only: true with immediate_or_cancel
    await client.sellPosition("KXBTC15M-TEST", "yes", 10, 68, 0);
    assert.equal(capturedBodies.length, 2);
    assert.equal(capturedBodies[1].time_in_force, "immediate_or_cancel");
    assert.equal(capturedBodies[1].reduce_only, true);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 1c) End-to-end upsertPositionTp must not cancel an unknown resting order that locks the position
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(97);
    const tk = "KXBTC15M-26NOV271315-15";
    bot.openPositions[tk] = {
      side: "yes",
      entry_cents: 55,
      contracts: 11,
      external: true,
      _exact_contracts: 10.63,
    };
    let sellAttempts = 0;
    let canceledTickerOrders = false;
    let canceledTrackedTp = false;
    (bot as any).getClient = () => ({
      cancelTickerOrders: async () => {
        canceledTickerOrders = true;
        return 1;
      },
      cancelOrderFast: async () => {
        canceledTrackedTp = true;
        return { ok: true, notFound: false, latency_ms: 1 };
      },
      getExactPositionCount: async () => 10.63,
      placeRestingSellOrder: async (_t: string, _s: string, _c: number, px: number, exactFp?: number) => {
        sellAttempts++;
        assert.equal(exactFp, 10.63);
        assert.equal(px, 74);
        throw new Error('Kalshi HTTP 400: {"error":{"code":"insufficient_balance","message":"resting order lock"}}');
      },
    });

    const tpRes = await bot.upsertPositionTp(tk, 74);
    assert.equal(tpRes.ok, false);
    assert.equal(canceledTickerOrders, false);
    assert.equal(canceledTrackedTp, false);
    assert.equal(sellAttempts, 1);
    assert.ok(bot.openPositions[tk], "A failed TP update must preserve the imported manual position");
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }

  // 2) Verify delayed commodity futures feed (KXNATGAS15M NG=F #2565) does NOT block SL when live Kalshi book collapses <=22c
  const nowMs = Date.now();
  const natgasTicker = "KXNATGAS15M-26NOV271145-45";
  const collapsedCommoditySl = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 84 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: natgasTicker,
      spotPrice: 3.398,
      targetPrice: 3.400,
      yesIsAbove: true,
      atrPct: 0.65,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 4.5,
    currentBid: 15,
    ticker: natgasTicker,
    slCents: 20,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(collapsedCommoditySl.overrideTrigger, "SL");
  assert.equal(collapsedCommoditySl.shielded, false);
});

test("v2.155 (#3): computeOrderbookImbalance and evaluateOrderbookFlowGate detect Institutional Walls, sweeps, and gate mid-round signals", () => {
  resetOrderbookFlowHistoryForTest();

  // 1) Heavy NO Institutional Wall (680 ct @ 48c vs 90 ct on YES)
  const noWallFlow = computeOrderbookImbalance({
    ticker: "KXBTC15M-FLOW",
    yesLevels: [
      [50, 50],
      [49, 40],
    ],
    noLevels: [
      [48, 680],
      [47, 120],
    ],
    yesBid: 50,
    noBid: 48,
    nowMs: 1_000_000,
  });
  assert.equal(noWallFlow.has_depth, true);
  assert.equal(noWallFlow.wall_side, "no");
  assert.equal(noWallFlow.pressure_side, "no");
  assert.equal(noWallFlow.strength, "strong");
  assert.ok(noWallFlow.obi < -0.5);

  // Buying YES directly into that 680-ct NO wall at 52c with normal +7c edge -> BLOCKED
  const blockedYes = evaluateOrderbookFlowGate({
    side: "yes",
    askCents: 52,
    edgeCents: 7.0,
    minEdgeCents: 6.0,
    flow: noWallFlow,
  });
  assert.equal(blockedYes.blocked, true);
  assert.match(blockedYes.blockReason || "", /Presión Institucional L2/i);

  // Buying NO aligned with that 680-ct NO wall -> ALLOWED + +1 Confluence bonus
  const alignedNo = evaluateOrderbookFlowGate({
    side: "no",
    askCents: 50,
    edgeCents: 7.0,
    minEdgeCents: 6.0,
    flow: noWallFlow,
  });
  assert.equal(alignedNo.blocked, false);
  assert.equal(alignedNo.confluenceBonus, 1);

  // 2) Rolling 1.5s aggressive sweep detection (balanced -> NO liquidity vacuumed while YES surges)
  computeOrderbookImbalance({
    ticker: "KXETH15M-SWEEP",
    yesLevels: [[52, 160]],
    noLevels: [[46, 160]],
    nowMs: 2_000_000,
  });
  const sweptYes = computeOrderbookImbalance({
    ticker: "KXETH15M-SWEEP",
    yesLevels: [[54, 310]],
    noLevels: [[44, 50]],
    nowMs: 2_001_500,
  });
  assert.equal(sweptYes.sweep_side, "yes");
  assert.equal(sweptYes.pressure_side, "yes");
  resetOrderbookFlowHistoryForTest();
});

test("v2.155 (#2): Automated 50% TP Maker + 50% Runner 100c scale-out and manual partialClosePosition(0.5)", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(98);
    const tk = "KXETH15M-26NOV271330-30";
    const restingTpCalls: Array<{ count: number; priceCents: number }> = [];

    const mockClient: any = {
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => ({
        summary: {
          yes_bid: 49,
          yes_ask: 50,
          no_bid: 50,
          no_ask: 51,
          yes_levels: [[49, 200]],
          no_levels: [[50, 200]],
        },
        source: "ws",
      }),
      placeLimitOrder: async (_t: string, _s: string, count: number, priceCents: number) => ({
        client_order_id: "c-buy-8",
        order_id: "o-buy-8",
        filled: count,
        remaining: 0,
        avg_price_cents: priceCents,
        status: "executed",
        exchange_index: 2,
        latency_ms: 14,
        response: { order: { fill_count_fp: count.toFixed(2), average_fill_price: (priceCents / 100).toFixed(4) } },
      }),
      placeRestingSellOrder: async (_t: string, _s: string, count: number, priceCents: number) => {
        restingTpCalls.push({ count, priceCents });
        return {
          client_order_id: "c-tp1-4",
          order_id: "o-tp1-4",
          filled: 0,
          remaining: count,
          avg_price_cents: priceCents,
          status: "resting",
          exchange_index: 2,
          latency_ms: 12,
        };
      },
      getBalance: async () => 200,
    };

    const cfg = {
      user_id: 98,
      ...DEFAULT_CONFIG,
      mode: "live" as const,
      sizing_mode: "contracts" as const,
      contracts_per_trade: 8,
      use_kelly: 0,
      tp_cents: 16,
      sl_cents: 18,
      scale_out_50_enabled: 1,
      overnight_guard_enabled: 0,
    };

    // 1) Bot enters 8x YES @ 50c -> places TP1 Maker for ONLY 4x (50%) @ 66c!
    await (bot as any).executeCandidateEntry({
      client: mockClient,
      cfg,
      chosen: {
        series: "KXETH15M",
        ticker: tk,
        minutesLeft: 9.0,
        yesAsk: 50,
        noAsk: 51,
        yesBid: 49,
        noBid: 50,
        obFetchedAtMs: Date.now(),
        obSummary: { yes_levels: [[49, 200]], no_levels: [[50, 200]], yes_bid: 49, no_bid: 50 },
        analysis: {
          decision: "yes",
          is_endgame_harvest: false,
          fair_yes_cents: 62,
          fair_no_cents: 38,
          edge_yes_cents: 10.2,
          reason: "Test 50% scale-out",
        },
      },
      primarySeries: "KXETH15M",
      multiScanEnabled: false,
      stratCur: "pro_context",
      availableBalanceUsd: 200,
      remainingDailyUsd: 200,
      maxSpendCfg: 200,
      todaySpend: 0,
    });

    assert.equal(restingTpCalls.length, 1);
    assert.equal(restingTpCalls[0].count, 4, "TP1 Maker must sell 50% (4 of 8 contracts)");
    assert.equal(restingTpCalls[0].priceCents, 66);
    assert.equal(bot.openPositions[tk]?.contracts, 8);
    assert.equal(bot.openPositions[tk]?.scale_out_50, true);

    // 2) TP1 Maker (4x @ 66c) fills on Kalshi -> remaining 4x stays open as Runner Gratis -> 100c with BE armed!
    await (bot as any).checkTpSl(mockClient, cfg, tk, 66, 34, {
      prefetchedTpOrder: {
        order_id: "o-tp1-4",
        status: "executed",
        fill_count_fp: "4.00",
        remaining_count_fp: "0.00",
        average_fill_price: "0.6600",
      },
      positionsJustSynced: true,
      spreadCents: 2,
    });

    const runnerPos = bot.openPositions[tk];
    assert.ok(runnerPos, "Remaining 50% Runner position must stay open toward 100c");
    assert.equal(runnerPos!.contracts, 4);
    assert.equal(runnerPos!.runner_100c, true);
    assert.equal(runnerPos!.be_armed, true);
    assert.equal(runnerPos!.tp_cents, 0);
    assert.equal(runnerPos!.tp_order_id, undefined);

    // 3) Manual 1-click partialClosePosition(0.5) on remaining 4x sells 2x and keeps 2x Runner
    (bot as any).getClient = () => ({
      cancelOrder: async () => true,
      getOrderbook: async () => ({ orderbook_fp: { yes_dollars: [[0.74, 150]], no_dollars: [[0.24, 150]] } }),
      sellPosition: async (_t: string, _s: string, count: number, bidCents: number) => ({
        client_order_id: "c-half-2",
        order_id: "o-half-2",
        filled: count,
        remaining: 0,
        avg_price_cents: bidCents,
        latency_ms: 11,
      }),
    });
    const halfRes = await bot.partialClosePosition(tk, 0.5);
    assert.equal(halfRes.ok, true);
    assert.equal(halfRes.filled, 2);
    assert.equal((halfRes as any).remaining_contracts, 2);
    assert.equal(bot.openPositions[tk]?.contracts, 2);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});


test("v2.155 (#1): snipeEndgameOpportunity blocks Gold contango and executes 1-click 12% 0c-sweep IOC on Elite 1:30 benchmarks", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(99);
    // 1) Rejects KXGOLD15M immediately per Golden Rule #1
    const goldSnipe = await bot.snipeEndgameOpportunity("KXGOLD15M-26NOV271345-45");
    assert.equal(goldSnipe.ok, false);
    assert.match(goldSnipe.error || "", /Regla de Oro #1/i);

    // 2) Rejects thin Top-3 book (<35 ct at Ask) on KXBTC15M per Golden Rule #3
    const nowSec = Math.floor(Date.now() / 1000);
    const closeIso85s = new Date(Date.now() + 85_000).toISOString();
    const origFetch = globalThis.fetch;
    try {
      // Mock external BTC spot + 1m candles so fetchCandles1m & fetchCompositeSpotForSeries resolve cleanly in 0ms
      const fakeCandles = Array.from({ length: 25 }, (_, i) => {
        const ts = nowSec - (24 - i) * 60;
        const px = 95_400;
        return [ts, px - 20, px + 20, px - 10, px, 12];
      });
      globalThis.fetch = (async (url: any) => {
        const u = String(url);
        if (u.includes("coinbase.com") && u.includes("/candles")) {
          return new Response(JSON.stringify(fakeCandles.slice().reverse()), { status: 200 });
        }
        if (u.includes("coinbase.com")) {
          return new Response(JSON.stringify({ data: { amount: "95420.00" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ price: "95420.00", last: "95420.00" }), { status: 200 });
      }) as typeof fetch;

      let snipeOrders: Array<{ count: number; priceCents: number; slip: number }> = [];
      (bot as any).getClient = () => ({
        getMarket: async () => ({
          market: {
            ticker: "KXBTC15M-26NOV271345-45",
            close_time: closeIso85s,
            floor_strike: 95_000,
            subtitle: "$95,000.00 or above",
          },
        }),
        getLiveOrderbookSummaryFast: async () => ({
          summary: {
            yes_bid: 89,
            yes_ask: 91,
            no_bid: 9,
            no_ask: 11,
            yes_levels: [[89, 180]],
            // NO Bid @ 9c => YES Ask @ 91c with 260 contracts resting
            no_levels: [[9, 260]],
          },
          source: "ws",
        }),
        getBalance: async () => 320,
        placeLimitOrder: async (_t: string, _s: string, count: number, priceCents: number, slip = 0) => {
          snipeOrders.push({ count, priceCents, slip });
          return {
            client_order_id: "c-snipe-1",
            order_id: "o-snipe-1",
            filled: count,
            remaining: 0,
            avg_price_cents: priceCents,
            latency_ms: 15,
          };
        },
      });

      const okSnipe = await bot.snipeEndgameOpportunity("KXBTC15M-26NOV271345-45");
      assert.equal(okSnipe.ok, true);
      assert.equal(snipeOrders.length, 1);
      assert.equal(snipeOrders[0].priceCents, 91);
      assert.equal(snipeOrders[0].slip, 0);
      // 12% of $320 = $38.40 -> 42 contracts @ 91c ($38.22)
      assert.ok(okSnipe.cost_usd! >= 32 && okSnipe.cost_usd! <= 48);
      assert.equal(bot.openPositions["KXBTC15M-26NOV271345-45"]?.is_endgame, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("v2.157: Default 13.8m opening window + evaluateEarlyOpeningGuard captures clean early breakouts while blocking 1st-minute traps", () => {
  assert.equal(DEFAULT_CONFIG.max_minutes_left, 13.8);
  assert.equal(PRESETS_CFG.ai_hibrido.max_minutes_left, 13.8);
  assert.equal(PRESETS_CFG.ganar_ronda.max_minutes_left, 13.8);
  assert.equal(PRESETS_CFG.equilibrado.max_minutes_left, 13.8);
  assert.equal(PRESETS_CFG.automata_15m.max_minutes_left, 13.8);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXBTC15M.max_minutes_left, 13.8);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXETH15M.max_minutes_left, 13.8);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXXRP15M.max_minutes_left, 12.2);
  assert.equal(resolveMarketSpecializedConfig({ user_id: 1, ...DEFAULT_CONFIG }, "KXBNB15M").max_minutes_left, 13.8);

  // Blocks >13.8m (<72s into round: 1st 1m candle hasn't closed yet)
  assert.equal(
    evaluateEarlyOpeningGuard({
      side: "yes",
      minutesLeft: 14.4,
      spreadCents: 2,
      maxSpreadCents: 5,
      price: 3120,
      targetPrice: 3100,
      yesIsAbove: true,
      atrPct: 0.08,
      ema5: 3118,
      ema15: 3110,
      prevCandleClose: 3119,
      macroBias: "yes",
    }).allowed,
    false
  );

  // Blocks unseeded wide spread (>4c), 50/50 Strike coin-flip (<0.30x ATR), or opposing Macro 60m inside 12.5m..13.8m
  assert.equal(
    evaluateEarlyOpeningGuard({
      side: "yes",
      minutesLeft: 13.4,
      spreadCents: 5,
      maxSpreadCents: 5,
      price: 3115,
      targetPrice: 3100,
      yesIsAbove: true,
      atrPct: 0.08,
      ema5: 3114,
      ema15: 3108,
      prevCandleClose: 3113,
      macroBias: "yes",
    }).allowed,
    false
  );
  assert.equal(
    evaluateEarlyOpeningGuard({
      side: "yes",
      minutesLeft: 13.4,
      spreadCents: 2,
      maxSpreadCents: 5,
      price: 3100.3,
      targetPrice: 3100,
      yesIsAbove: true,
      atrPct: 0.08,
      ema5: 3100.3,
      ema15: 3100.1,
      prevCandleClose: 3100.2,
      macroBias: "yes",
    }).allowed,
    false
  );
  assert.equal(
    evaluateEarlyOpeningGuard({
      side: "yes",
      minutesLeft: 13.4,
      spreadCents: 2,
      maxSpreadCents: 5,
      price: 3105,
      targetPrice: 3100,
      yesIsAbove: true,
      atrPct: 0.08,
      ema5: 3104,
      ema15: 3101,
      prevCandleClose: 3104,
      macroBias: "no",
    }).allowed,
    false
  );

  // ALLOWS clean early ETH breakout at 13.4m (spread 2c, +0.98x ATR over Target, 1st 1m candle + Macro 60m aligned!)
  const cleanEarlyEth = evaluateEarlyOpeningGuard({
    side: "yes",
    minutesLeft: 13.4,
    spreadCents: 2,
    maxSpreadCents: 5,
    price: 3102.5,
    targetPrice: 3100.0,
    yesIsAbove: true,
    atrPct: 0.08,
    ema5: 3102.2,
    ema15: 3100.5,
    prevCandleClose: 3101.8,
    macroBias: "yes",
  });
  assert.equal(cleanEarlyEth.allowed, true);
});

test("v2.158: Trailing Equity Lock, US Macro News Shield, 24h Series Heatmap & Telegram Interactive Formatter", async () => {
  const { computeTrailingEquityLockState } = await import("./riskLocks.js");
  const { evaluateMacroCalendar, isCategoryPausedByMacro } = await import("./macroCalendar.js");
  const { buildAnalyticsSummary } = await import("./analytics.js");
  const { formatTelegramTradeHtml, buildTelegramInteractiveKeyboard } = await import("./telegramAlerts.js");

  // 1. Dynamic Daily Profit Lock (#6)
  const belowArm = computeTrailingEquityLockState({
    enabled: true,
    activateAtUsd: 25,
    keepPct: 65,
    storedPeakTodayUsd: 18.5,
    currentPnlOverrideUsd: 18.5,
  });
  assert.equal(belowArm.armed, false);
  assert.equal(belowArm.triggered, false);

  const armedAtPeak = computeTrailingEquityLockState({
    enabled: true,
    activateAtUsd: 25,
    keepPct: 65,
    storedPeakTodayUsd: 28.0,
    currentPnlOverrideUsd: 40.0,
  });
  assert.equal(armedAtPeak.armed, true);
  assert.equal(armedAtPeak.peak_pnl_usd, 40.0);
  assert.equal(armedAtPeak.floor_usd, 26.0);
  assert.equal(armedAtPeak.triggered, false);

  const triggeredOnPullback = computeTrailingEquityLockState({
    enabled: true,
    activateAtUsd: 25,
    keepPct: 65,
    storedPeakTodayUsd: 40.0,
    currentPnlOverrideUsd: 25.5,
  });
  assert.equal(triggeredOnPullback.armed, true);
  assert.equal(triggeredOnPullback.floor_usd, 26.0);
  assert.equal(triggeredOnPullback.triggered, true);

  // 2. Automated US Macro News Calendar (#7)
  // First Friday of Dec 2026 is 2026-12-04; 08:27 ET is 13:27 UTC -> NFP active pause ("all", preMin=4)
  const nfpSnap = evaluateMacroCalendar(new Date("2026-12-04T13:27:00Z"), true);
  assert.ok(nfpSnap.active_pause);
  assert.ok(nfpSnap.active_pause.event_id.startsWith("NFP-"));
  assert.equal(isCategoryPausedByMacro("crypto", nfpSnap).paused, true);
  assert.equal(isCategoryPausedByMacro("commodities", nfpSnap).paused, true);

  // FOMC Rate Decision on 2026-12-09 at 14:02 ET (19:02 UTC) -> pauses all categories
  const fomcSnap = evaluateMacroCalendar(new Date("2026-12-09T19:02:00Z"), true);
  assert.ok(fomcSnap.active_pause);
  assert.ok(fomcSnap.active_pause.event_id.startsWith("FOMC-"));
  assert.equal(isCategoryPausedByMacro("indices", fomcSnap).paused, true);

  // EIA Crude Oil Inventories on Wednesday 2026-12-02 at 10:29 ET (15:29 UTC) -> pauses ONLY commodities!
  const eiaSnap = evaluateMacroCalendar(new Date("2026-12-02T15:29:00Z"), true);
  assert.ok(eiaSnap.active_pause);
  assert.equal(isCategoryPausedByMacro("commodities", eiaSnap).paused, true);
  assert.equal(isCategoryPausedByMacro("crypto", eiaSnap).paused, false);
  assert.equal(isCategoryPausedByMacro("forex", eiaSnap).paused, false);

  // Calm Tuesday 2026-12-01 at 13:00 ET (18:00 UTC) -> not paused, lists upcoming macro releases
  const calmSnap = evaluateMacroCalendar(new Date("2026-12-01T18:00:00Z"), true);
  assert.equal(calmSnap.active_pause, null);
  assert.equal(calmSnap.upcoming.length, 3);

  // 3. 24h × Market Profitability Heatmap (#8)
  const prevTz = process.env.BOT_TIMEZONE;
  process.env.BOT_TIMEZONE = "UTC";
  try {
    const analytics = buildAnalyticsSummary(
      [
        {
          id: 1,
          user_id: 1,
          client_order_id: "",
          created_at: "2026-11-27T14:10:00.000Z",
          mode: "live",
          ticker: "KXBTC15M-26NOV270915-15",
          side: "yes (TP)",
          contracts: 20,
          price_cents: 68,
          cost_usd: 0,
          pnl_usd: 4.2,
          status: "filled",
          reason: "TAKE PROFIT MAKER",
        },
        {
          id: 2,
          user_id: 1,
          client_order_id: "",
          created_at: "2026-11-27T14:40:00.000Z",
          mode: "live",
          ticker: "KXBTC15M-26NOV270945-45",
          side: "no (SL)",
          contracts: 15,
          price_cents: 32,
          cost_usd: 0,
          pnl_usd: -2.5,
          status: "placed",
          reason: "STOP LOSS",
        },
        {
          id: 3,
          user_id: 1,
          client_order_id: "",
          created_at: "2026-11-27T03:20:00.000Z",
          mode: "live",
          ticker: "KXETH15M-26NOV262230-30",
          side: "yes (SETTLE WIN)",
          contracts: 30,
          price_cents: 100,
          cost_usd: 0,
          pnl_usd: 6.0,
          status: "placed",
          reason: "LIQUIDACIÓN KALSHI",
        },
      ],
      "live"
    );
    assert.equal(analytics.heatmap_series_hour.length, 2);
    const btcRow = analytics.heatmap_series_hour.find((r) => r.series === "KXBTC15M");
    assert.ok(btcRow);
    assert.equal(btcRow.hours.length, 24);
    assert.equal(btcRow.hours[14].trades, 2);
    assert.equal(btcRow.hours[14].wins, 1);
    assert.equal(btcRow.hours[14].pnl, 1.7);
  } finally {
    if (prevTz === undefined) delete process.env.BOT_TIMEZONE;
    else process.env.BOT_TIMEZONE = prevTz;
  }

  // 4. Interactive Telegram Trade HTML & Remote Keyboard (#10)
  const tgHtml = formatTelegramTradeHtml({
    mode: "live",
    ticker: "KXBTC15M-26NOV271200-00",
    side: "yes (TP)",
    contracts: 25,
    priceCents: 72,
    pnlUsd: 5.4,
    reason: "Edge +9.2¢ & Flow <MAKER>",
  });
  assert.ok(tgHtml.includes("LIVE"));
  assert.ok(tgHtml.includes("&lt;MAKER&gt;"));
  assert.ok(tgHtml.includes("+$5.40 USD"));
  const kb = buildTelegramInteractiveKeyboard();
  assert.equal(kb.inline_keyboard.length, 1);
  assert.equal(kb.inline_keyboard[0][1].callback_data, "kqp_close_only");
});

test("v2.160: Redacts telegram_bot_token in telemetry (#4597) and prevents syncExternalPositions race from deleting 50% Runner 100c (#2821/#2841)", async () => {
  const { sanitizeTelemetryPayload, sanitizeTelemetryString } = await import("./telemetryRecorder.js");
  const { getConfig } = await import("./database.js");

  // 1. Telemetry secret redaction (#4593 / #4597)
  const sanitized = sanitizeTelemetryPayload({
    body: {
      telegram_bot_token: "123456:TEST_BOT_TOKEN_EXAMPLE_00000000000",
      telegram_chat_id: "6710628428",
    },
    raw_note: "Failed URL https://api.telegram.org/bot123456:TEST_BOT_TOKEN_EXAMPLE_00000000000/sendMessage",
  });
  assert.equal(sanitized.body.telegram_bot_token, "[REDACTED]");
  assert.equal(sanitized.body.telegram_chat_id, "6710628428");
  assert.ok(!sanitized.raw_note.includes("TEST_BOT_TOKEN_EXAMPLE"));
  assert.ok(sanitizeTelemetryString("token=123456:TEST_BOT_TOKEN_EXAMPLE_00000000000").includes("[REDACTED_TELEGRAM_TOKEN]"));

  // 2. Sub-30ms syncExternalPositions + tryReconcileFilledTpOrder race (#2841/#2842 KXNEAR15M 22x -> 11x)
  const bot = new TradingBot(9960);
  const ticker = "KXNEAR15M-26NOV271530-30";
  bot.openPositions[ticker] = {
    side: "no",
    entry_cents: 61,
    contracts: 22,
    tp_order_id: "tp-near-11x",
    tp_price: 79,
    tp_cents: 18,
    sl_cents: 20,
    scale_out_50: true,
    _tp_order_contracts: 11,
    _scale_out_initial_contracts: 22,
    trail_armed: true,
  };

  const mockClient: any = {
    getOrder: async () => ({
      order_id: "tp-near-11x",
      fill_count_fp: "11.00",
      average_fill_price: "0.2100", // unified book YES ask 21c = NO exit 79c!
    }),
    getFills: async () => [],
  };
  const cfg = { ...getConfig(1), mode: "demo" as const };

  // Simulate `syncExternalPositions` seeing Kalshi drop from 22x to 11x 28ms BEFORE `tryReconcileFilledTpOrder` runs!
  await bot.syncExternalPositions(
    mockClient,
    cfg,
    [
      {
        ticker,
        side: "no",
        contracts: 11,
        entry_cents: 61,
      },
    ],
    true
  );

  // Position MUST still exist in `openPositions` with 11 contracts and `runner_100c = true` (NEVER deleted or re-imported as manual!)
  const surv = bot.openPositions[ticker];
  assert.ok(surv, "Remaining 11x Runner MUST NOT be deleted from openPositions");
  assert.equal(surv.contracts, 11);
  assert.equal(surv.runner_100c, true);
  assert.equal(surv.scale_out_50, false);
  assert.equal(surv.be_armed, true);
  assert.equal(surv.trail_armed, false);
  assert.equal(surv.tp_cents, 0);
  assert.equal(surv.external, undefined);
});

test("v2.161: Surgical anti-loss calibration for KXNEAR15M, KXXRP15M, KXDOGE15M, KXNATGAS15M & 30m whipsaw SL cooldown", async () => {
  const { getSeriesRiskMultiplier } = await import("./presets.js");

  const baseCfg = { user_id: 1, ...DEFAULT_CONFIG, ai_min_confidence: 68, kelly_fraction: 0.25 };

  // 1. NEAR tightened to +12c EV, <=3c spread, 42-66c price, 5.0-11.8m window, >=82% AI conf, 1 trade/round, 0.40x size
  const nearCfg = resolveMarketSpecializedConfig(baseCfg, "KXNEAR15M");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXNEAR15M.status, "paper");
  assert.equal(nearCfg.min_edge_cents, 12);
  assert.equal(nearCfg.max_spread_cents, 3);
  assert.equal(nearCfg.min_price_cents, 42);
  assert.equal(nearCfg.max_price_cents, 66);
  assert.equal(nearCfg.min_minutes_left, 5.0);
  assert.equal(nearCfg.max_minutes_left, 11.8);
  assert.equal(nearCfg.ai_min_confidence, 82);
  assert.equal(nearCfg.max_trades_per_market, 1);
  assert.equal(nearCfg.dynamic_trades_by_volatility, 0);
  assert.equal(nearCfg.kelly_fraction, 0.14);
  assert.equal(getSeriesRiskMultiplier("KXNEAR15M"), 0.4);

  // 2. XRP & DOGE tightened against churn and >65-68c expensive entries
  const xrpCfg = resolveMarketSpecializedConfig(baseCfg, "KXXRP15M");
  assert.equal(xrpCfg.min_edge_cents, 10);
  assert.equal(xrpCfg.max_spread_cents, 3);
  assert.equal(xrpCfg.max_price_cents, 68);
  assert.equal(xrpCfg.ai_min_confidence, 78);
  assert.equal(getSeriesRiskMultiplier("KXXRP15M"), 0.55);

  const dogeCfg = resolveMarketSpecializedConfig(baseCfg, "KXDOGE15M");
  assert.equal(dogeCfg.min_edge_cents, 10);
  assert.equal(dogeCfg.max_spread_cents, 3);
  assert.equal(dogeCfg.max_price_cents, 65);
  assert.equal(dogeCfg.ai_min_confidence, 80);
  assert.equal(getSeriesRiskMultiplier("KXDOGE15M"), 0.55);

  // 3. Bleeder/illiquid series discarded automatically in Multi-15m
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXNATGAS15M?.status, "discarded");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXADA15M?.status, "discarded");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXBCH15M?.status, "discarded");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXTON15M?.status, "discarded");
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXZEC15M?.status, "discarded");

  // 4. Core profit benchmarks (BTC, ETH, AUDUSD, EURUSD, Copper) remain untouched at full strength!
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXBTC15M.status, "live");
  assert.equal(getSeriesRiskMultiplier("KXBTC15M"), 1.0);
  assert.equal(getSeriesRiskMultiplier("KXETH15M"), 1.0);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXAUDUSD15M.status, "live");

  // 5. High-whipsaw altcoins pause for 30 minutes (1,800s) on 2 SLs while standard markets pause 15 minutes (900s)
  const bot = new TradingBot(9961);
  const t0 = 50_000;
  bot.recordSeriesOutcome("KXNEAR15M-26NOV271500-00", "SL", t0);
  const nearPause = bot.recordSeriesOutcome("KXNEAR15M-26NOV271515-15", "SL", t0 + 60);
  assert.equal(nearPause.paused, true);
  assert.equal(nearPause.pauseUntil - (t0 + 60), 1800);
});

test("v2.162: All 5 Quant Profit Boosters & Loss Shields (Smart Maker 1.5s, BTC Lead-Lag, Theta Stop 3m, Streak Sizer, Runner Harvest 88c+)", async () => {
  const {
    planSmartMakerFirstEntry,
    evaluateBtcLeadLagSignal,
    evaluateThetaCliffExit,
    computeDailyStreakRiskMultiplier,
    evaluateRunnerLateHarvest,
  } = await import("./quantBoosters.js");
  const { recordTrade, clearTrades } = await import("./database.js");

  // --- 1. Smart Maker-First 1.5s: pure planner + hybrid Maker+IOC execution ---
  const smPlan = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 53,
    bidCents: 50,
    minutesLeft: 8.5,
  });
  assert.equal(smPlan.shouldTryMakerFirst, true);
  assert.equal(smPlan.makerPriceCents, 51);
  assert.ok(smPlan.feeSavingsPerContractCents > 3.0, "Saves 2c price + ~1.3c fee per contract");

  // Tight 1c spread skips Maker-First and goes straight to IOC
  const tightPlan = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 51,
    bidCents: 50,
    minutesLeft: 8.5,
  });
  assert.equal(tightPlan.shouldTryMakerFirst, false);

  // End-to-end hybrid fill: 3x filled via Post-Only Maker @ 51c + 5x filled via fallback IOC @ 53c -> 8x @ 52c avg!
  const uidSm = 9962;
  clearTrades(uidSm, "live");
  const botSm = new TradingBot(uidSm);
  let makerPostCalls = 0;
  let iocFallbackCalls = 0;
  const mockSmClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: {
        yes_bid: 50,
        yes_ask: 53,
        no_bid: 47,
        no_ask: 50,
        yes_levels: [[50, 120]],
        no_levels: [[47, 120]],
      },
      source: "ws",
    }),
    placeOrderFast: async (p: any) => {
      makerPostCalls++;
      assert.equal(p.postOnly, true);
      assert.equal(p.priceCents, 51);
      return { order_id: "sm-oid-1", filled: 3, status: "resting" };
    },
    getOrder: async () => ({ fill_count_fp: "3.00", status: "resting" }),
    cancelOrderFast: async () => ({ notFound: false }),
    placeLimitOrder: async (_tk: string, _side: string, count: number, px: number) => {
      iocFallbackCalls++;
      assert.equal(count, 5);
      assert.equal(px, 53);
      return {
        client_order_id: "ioc-leg-5",
        order_id: "ioc-oid-5",
        filled: 5,
        remaining: 0,
        avg_price_cents: 53,
        status: "executed",
        latency_ms: 8,
        response: { order: { fill_count_fp: "5.00", average_fill_price: "0.5300" } },
      };
    },
    placeRestingSellOrder: async (_tk: string, _side: string, count: number, px: number) => ({
      order_id: "tp-sm-1",
      filled: 0,
      remaining: count,
      avg_price_cents: px,
      status: "resting",
      latency_ms: 6,
    }),
    getBalance: async () => 300,
  };
  await (botSm as any).executeCandidateEntry({
    client: mockSmClient,
    cfg: {
      user_id: uidSm,
      ...DEFAULT_CONFIG,
      mode: "live",
      sizing_mode: "contracts",
      contracts_per_trade: 8,
      use_kelly: 0,
      smart_maker_first_enabled: 1,
      overnight_guard_enabled: 0,
    },
    chosen: {
      series: "KXBTC15M",
      ticker: "KXBTC15M-26NOV271700-00",
      minutesLeft: 8.5,
      yesAsk: 53,
      noAsk: 50,
      yesBid: 50,
      noBid: 47,
      obFetchedAtMs: Date.now(),
      obSummary: { yes_levels: [[50, 120]], no_levels: [[47, 120]], yes_bid: 50, no_bid: 47 },
      analysis: {
        decision: "yes",
        is_endgame_harvest: false,
        fair_yes_cents: 66,
        fair_no_cents: 34,
        edge_yes_cents: 11.2,
        reason: "Hybrid Smart Maker test",
      },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: false,
    stratCur: "pro_context",
    availableBalanceUsd: 300,
    remainingDailyUsd: 300,
    maxSpendCfg: 100,
    todaySpend: 0,
  });
  assert.equal(makerPostCalls, 1);
  assert.equal(iocFallbackCalls, 1);
  const smOpen = botSm.openPositions["KXBTC15M-26NOV271700-00"];
  assert.ok(smOpen);
  assert.equal(smOpen.contracts, 8);
  assert.equal(smOpen.entry_cents, Math.round((3 * 51 + 5 * 53) / 8)); // 52c weighted!

  // --- 2. BTC -> Altcoins Lead-Lag Shield & Sniper Boost ---
  const nowMs = Date.now();
  const btcDumpBlock = evaluateBtcLeadLagSignal({
    enabled: true,
    series: "KXSOL15M",
    category: "crypto",
    isEndgame: false,
    decision: "yes",
    yesIsAbove: true,
    askCents: 54,
    spreadCents: 2,
    btcSnap: { spotPrice: 95000, chg1mPct: -0.09, chg3mPct: -0.16, volRatio: 1.4, emaBullish: false, updatedMs: nowMs },
    nowMs,
  });
  assert.equal(btcDumpBlock.blocked, true);

  const btcBreakoutBoost = evaluateBtcLeadLagSignal({
    enabled: true,
    series: "KXETH15M",
    category: "crypto",
    isEndgame: false,
    decision: "yes",
    yesIsAbove: true,
    askCents: 55,
    spreadCents: 2,
    btcSnap: { spotPrice: 95500, chg1mPct: 0.14, chg3mPct: 0.24, volRatio: 1.5, emaBullish: true, updatedMs: nowMs },
    nowMs,
  });
  assert.equal(btcBreakoutBoost.action, "boost");
  assert.equal(btcBreakoutBoost.edgeScoreBonus, 2.8);

  // --- 3. Theta Stop at 3:00m Cliff (2-tick confirmation, respects -0.22 ATR Strike-Shield zone) ---
  const microNoiseHold = evaluateThetaCliffExit({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    minutesLeft: 2.3,
    entryCents: 56,
    currentBid: 44,
    slCents: 20,
    hasFreshSpot: true,
    cushionAtr: -0.18, // inside -0.22x Strike micro-noise -> hold!
    side: "yes",
    nowMs,
  });
  assert.equal(microNoiseHold.triggerTheta, false);

  const thetaTick1 = evaluateThetaCliffExit({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    minutesLeft: 2.3,
    entryCents: 56,
    currentBid: 43,
    slCents: 20,
    hasFreshSpot: true,
    cushionAtr: -0.38,
    side: "yes",
    nowMs,
  });
  assert.equal(thetaTick1.triggerTheta, false);
  assert.equal(thetaTick1.nextThetaTicks, 1);

  const thetaTick2 = evaluateThetaCliffExit({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    minutesLeft: 2.2,
    entryCents: 56,
    currentBid: 42,
    slCents: 20,
    hasFreshSpot: true,
    cushionAtr: -0.41,
    side: "yes",
    prevThetaTicks: thetaTick1.nextThetaTicks,
    firstThetaSeenMs: thetaTick1.nextFirstSeenMs,
    nowMs: nowMs + 1_600,
  });
  assert.equal(thetaTick2.triggerTheta, true);

  // --- 4. Daily Streak Sizer (0.55x Shield vs 1.25x House-Money Elite Boost) ---
  const shieldSnap = computeDailyStreakRiskMultiplier({
    enabled: true,
    series: "KXBTC15M",
    todayPnlUsd: -9.5,
    balanceUsd: 360,
    todayClosedPnlsChronological: [4.2, -6.8, -6.9],
  });
  assert.equal(shieldSnap.mode, "shield");
  assert.equal(shieldSnap.risk_mult, 0.55);

  const boostElite = computeDailyStreakRiskMultiplier({
    enabled: true,
    series: "KXBTC15M",
    todayPnlUsd: 26.0,
    balanceUsd: 360,
    todayClosedPnlsChronological: [6.5, -3.0, 8.0, 7.5, 7.0],
  });
  assert.equal(boostElite.mode, "boost");
  assert.equal(boostElite.risk_mult, 1.25);
  assert.equal(boostElite.max_extra_house_money_usd, 7.8); // 30% of $26.00

  // Non-elite altcoins (e.g. KXNEAR15M) NEVER receive 1.25x House-Money boost!
  const nearNoBoost = computeDailyStreakRiskMultiplier({
    enabled: true,
    series: "KXNEAR15M",
    todayPnlUsd: 26.0,
    balanceUsd: 360,
    todayClosedPnlsChronological: [6.5, -3.0, 8.0, 7.5, 7.0],
  });
  assert.equal(nearNoBoost.mode, "normal");
  assert.equal(nearNoBoost.risk_mult, 1.0);

  // --- 5. Runner 100c Smart Harvest at >=88c when Strike cushion shrinks < 1.30x ATR ---
  const holdStrongRunner = evaluateRunnerLateHarvest({
    enabled: true,
    isRunner100c: true,
    minutesLeft: 1.5,
    currentBid: 92,
    entryCents: 52,
    hasFreshSpot: true,
    cushionAtr: 2.1, // strong cushion -> ride to 100c!
  });
  assert.equal(holdStrongRunner.shouldHarvest, false);

  const harvestShrinkingRunner = evaluateRunnerLateHarvest({
    enabled: true,
    isRunner100c: true,
    minutesLeft: 1.5,
    currentBid: 91,
    entryCents: 52,
    hasFreshSpot: true,
    cushionAtr: 0.95, // < 1.30x ATR in final 1.5m -> bank 91c immediately!
  });
  assert.equal(harvestShrinkingRunner.shouldHarvest, true);

  // End-to-end checkTpSl Runner Harvest execution
  const tkRunner = "KXAUDUSD15M-26NOV271715-15";
  botSm.openPositions[tkRunner] = {
    side: "yes",
    entry_cents: 50,
    contracts: 6,
    tp_cents: 0,
    sl_cents: 18,
    runner_100c: true,
    be_armed: true,
  };
  (botSm as any).activeMarketsBySeries.set("KXAUDUSD15M", {
    ts: Date.now(),
    market: { ticker: tkRunner },
    closeMs: Date.now() + 90_000, // 1.5m left
  });
  botSm.spotContextByTicker.set(tkRunner, {
    ticker: tkRunner,
    spotPrice: 0.6504,
    targetPrice: 0.65,
    yesIsAbove: true,
    atrPct: 0.08, // 1 ATR = 0.00052 -> dist 0.0004 = +0.77x ATR (<1.30x!)
    atrScale: 1.0,
    updatedMs: Date.now(),
  });
  let runnerHarvestSold = 0;
  const harvestClient: any = {
    getPositionCount: async () => 6,
    sellPosition: async (_t: string, _s: string, cnt: number, bid: number, slip: number) => {
      runnerHarvestSold = cnt;
      assert.equal(bid, 91);
      assert.ok(bid - slip >= 87, "Runner Harvest limit never drops below 87c");
      return {
        client_order_id: "rh-1",
        order_id: "rh-oid-1",
        filled: cnt,
        response: { order: { fill_count_fp: String(cnt), average_fill_price: "0.9100" } },
      };
    },
  };
  await (botSm as any).checkTpSl(
    harvestClient,
    { user_id: uidSm, ...DEFAULT_CONFIG, mode: "live", runner_smart_harvest_enabled: 1 },
    tkRunner,
    91,
    9,
    { positionsJustSynced: true, spreadCents: 2 }
  );
  assert.equal(runnerHarvestSold, 6);
  assert.equal(botSm.openPositions[tkRunner], undefined);
  void recordTrade;
});

test("v2.163: Admin-only 'config personal' preset enforces exact 12 Elite markets, $5.5k->$400/d parameters, and passes full validation", async () => {
  const { ADMIN_PERSONAL_CONFIG_PRESET, ADMIN_PERSONAL_ELITE_12_SERIES } = await import("./presets.js");
  const { validateBotConfigInput } = await import("./configValidation.js");
  const fs = await import("fs");

  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.name, "config personal");
  assert.equal(ADMIN_PERSONAL_ELITE_12_SERIES.length, 13);
  assert.deepEqual(ADMIN_PERSONAL_CONFIG_PRESET.enabled_series, [
    "KXBTC15M",
    "KXETH15M",
    "KXAUDUSD15M",
    "KXUSDCAD15M",
    "KXEURUSD15M",
    "KXGBPUSD15M",
    "KXUSDJPY15M",
    "KXNDQ15M",
    "KXINX15M",
    "KXSILVER15M",
    "KXWTI15M",
    "KXCOPPER15M",
    "KX10YRRATE15M",
  ]);

  // Verify zero thin altcoins / contango bleeders are included
  for (const excluded of [
    "KXNEAR15M",
    "KXDOGE15M",
    "KXXRP15M",
    "KXSOL15M",
    "KXBNB15M",
    "KXADA15M",
    "KXBCH15M",
    "KXTON15M",
    "KXZEC15M",
    "KXNATGAS15M",
  ]) {
    assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.enabled_series!.includes(excluded), false, `${excluded} must be excluded`);
  }

  // Exact strategy, sizing, 5 boosters, and 3 daily locks
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.strategy_mode, "ai_quant_hybrid");
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.prob_model, "ensemble");
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.ai_min_confidence, 68);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.multi_series_scan, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_total_open_positions, 4);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.min_minutes_left, 2.0);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_minutes_left, 13.8);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.min_edge_cents, 6);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_spread_cents, 4);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.tp_cents, 16);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.sl_cents, 16);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.scale_out_50_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.auto_endgame_harvest, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.sizing_mode, "pct_balance");
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.order_size_pct, 3.9);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.kelly_fraction, 0.25);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_order_usd, 240);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.liquidity_guard_mode, "maker_overflow");
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_book_impact_cents, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.smart_maker_first_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.btc_lead_lag_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.theta_cliff_stop_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.streak_accelerator_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.runner_smart_harvest_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_daily_loss_usd, 250);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.trailing_equity_lock_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.trailing_lock_activate_usd, 220);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.trailing_lock_keep_pct, 70);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.max_daily_profit_usd, 480);

  const p = ADMIN_PERSONAL_CONFIG_PRESET;
  const valErr = validateBotConfigInput({
    series_ticker: p.series_ticker!,
    enabled_series: p.enabled_series,
    strategy_mode: p.strategy_mode!,
    min_price_cents: p.min_price_cents!,
    max_price_cents: p.max_price_cents!,
    min_minutes_left: p.min_minutes_left!,
    max_minutes_left: p.max_minutes_left!,
    contracts_per_trade: p.contracts_per_trade!,
    poll_interval_sec: p.poll_interval_sec!,
    max_daily_spend_usd: p.max_daily_spend_usd!,
    max_trades_per_market: p.max_trades_per_market!,
    kelly_fraction: p.kelly_fraction!,
    rsi_oversold: 26,
    rsi_overbought: 74,
    trade_start_hour: p.trade_start_hour!,
    trade_end_hour: p.trade_end_hour!,
    tp_cents: p.tp_cents!,
    sl_cents: p.sl_cents!,
    min_edge_cents: p.min_edge_cents!,
    max_spread_cents: p.max_spread_cents!,
    min_atr_pct: p.min_atr_pct!,
    max_atr_pct: p.max_atr_pct!,
    maker_timeout_sec: p.maker_timeout_sec!,
    reentry_cooldown_sec: p.reentry_cooldown_sec!,
    max_daily_loss_usd: p.max_daily_loss_usd!,
    max_daily_profit_usd: p.max_daily_profit_usd!,
    ai_min_confidence: p.ai_min_confidence!,
    multi_series_scan: p.multi_series_scan,
    max_total_open_positions: p.max_total_open_positions,
    sizing_mode: p.sizing_mode,
    order_size_pct: p.order_size_pct,
    order_size_usd: p.order_size_usd,
    max_order_usd: p.max_order_usd,
    liquidity_guard_mode: p.liquidity_guard_mode,
    max_book_impact_cents: p.max_book_impact_cents,
    manual_pos_sl_mode: p.manual_pos_sl_mode,
    endgame_size_mult: p.endgame_size_mult,
  });
  assert.equal(valErr, null);

  // Verify strict Admin-only gating in both template and server route
  const htmlSrc = fs.readFileSync("templates/index.html", "utf8");
  const serverSrc = fs.readFileSync("server.ts", "utf8");
  assert.ok(htmlSrc.includes("{% if user.role == 'admin' %}\n          <!-- ADMIN-ONLY ADAPTIVE PROFILE -->"));
  assert.ok(serverSrc.includes('app.post("/api/admin/apply-personal-config", (req, res) => {\n  const admin = requireAdmin(req);'));
  assert.ok(serverSrc.includes('app.post("/api/admin/adaptive-profile", (req, res) => {\n  const admin = requireAdmin(req);'));
});

test("v2.164: Fixes #4672 reversePosition partial-close corruption & #4687/#4688 shard rebalance HTTP 429 burst", async () => {
  // 1) #4672: If closing leg only partially fills (e.g. 1/48 on thin book), reversePosition MUST abort before buying opposite leg!
  const uidRev = 9964;
  const botRev = new TradingBot(uidRev);
  const tk = "KXAUDUSD15M-26NOV271700-30";
  botRev.openPositions[tk] = {
    side: "yes",
    entry_cents: 93,
    contracts: 48,
    is_endgame: true,
  };
  let buyOppositeCalled = 0;
  let sellAttempts = 0;
  const mockPartialClient: any = {
    getOrderbook: async () => ({
      orderbook_fp: {
        yes_dollars: [["0.93", "1"]],
        no_dollars: [["0.06", "50"]],
      },
    }),
    sellPosition: async () => {
      sellAttempts++;
      if (sellAttempts === 1) {
        return { client_order_id: "c1", order_id: "o1", filled: 1, avg_price_cents: 93 };
      }
      return { client_order_id: "c2", order_id: "o2", filled: 0, avg_price_cents: 93 };
    },
    getPositionCount: async () => 47,
    getLiveOrderbookSummaryFast: async () => ({
      summary: { yes_bid: 93, yes_ask: 94, no_bid: 6, no_ask: 8, yes_levels: [[93, 0]], no_levels: [[6, 50]] },
      source: "ws",
    }),
    placeLimitOrder: async () => {
      buyOppositeCalled++;
      return { filled: 48, avg_price_cents: 8 };
    },
  };
  (botRev as any).getClient = () => mockPartialClient;

  const revRes: any = await botRev.reversePosition(tk);
  assert.equal(revRes.ok, false, "reversePosition MUST abort when 47/48 contracts remain open");
  assert.equal(buyOppositeCalled, 0, "Opposite-side BUY MUST NOT fire while previous side is still open");
  assert.equal(botRev.openPositions[tk]?.contracts, 47);
  assert.equal(botRev.openPositions[tk]?.side, "yes");

  // 2) #4687/#4688: transferBetweenShards updates shard balances optimistically with ZERO extra GET /portfolio/balance calls!
  const cryptoMod = await import("crypto");
  const { privateKey } = cryptoMod.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const { KalshiClient } = await import("./kalshiClient.js");
  const kc = new KalshiClient("k-test", privateKey, "live");
  kc.lastBalanceDetails = {
    balance_usd: 373.41,
    balance_cents: 37341,
    portfolio_value_usd: 0,
    balance_breakdown: [],
    shards: [
      { exchange_index: 0, balance_usd: 133.0488 },
      { exchange_index: 1, balance_usd: 0 },
      { exchange_index: 2, balance_usd: 240.3647 },
      { exchange_index: 3, balance_usd: 0 },
    ],
    updated_ts: 1795818306,
    fetched_at: new Date().toISOString(),
  };
  let balanceGetCount = 0;
  let transferPostCount = 0;
  (kc as any).request = async (method: string, path: string) => {
    if (method === "GET" && path.includes("/portfolio/balance")) balanceGetCount++;
    if (method === "POST" && path.includes("intra_exchange_instance_transfer")) transferPostCount++;
    return {};
  };
  const tx = await kc.transferBetweenShards(2, 0, 53.66);
  assert.equal(tx.ok, true);
  assert.equal(transferPostCount, 1);
  assert.equal(balanceGetCount, 0, "Must NOT fire back-to-back GET /portfolio/balance after transfer");
  const s0 = kc.lastBalanceDetails?.shards?.find((s) => s.exchange_index === 0)?.balance_usd ?? 0;
  const s2 = kc.lastBalanceDetails?.shards?.find((s) => s.exchange_index === 2)?.balance_usd ?? 0;
  assert.equal(Number(s0.toFixed(2)), 186.71);
  assert.equal(Number(s2.toFixed(2)), 186.7);
});

test("v2.165 Option A: Mid-Round Gamma (<5.5m) & Strike-Cushion (<0.35x ATR) Shield blocks #1194 KXETH15M trap while preserving Endgame 1:30", async () => {
  const { evaluateMidRoundGammaStrikeGate } = await import("./quantBoosters.js");
  const { ADMIN_PERSONAL_CONFIG_PRESET } = await import("./presets.js");

  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.midround_gamma_shield_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.midround_min_minutes, 4.0);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.midround_min_strike_atr, 0.25);

  // 1) Exact #1194 replay: KXETH15M at 3.6m left and +0.11x ATR from Strike -> BLOCKED on time (<5.5m)
  const trap1194Time = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 3.6,
    minMidRoundMinutes: 5.5,
    price: 2502.2,
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(trap1194Time.allowed, false);
  assert.ok(trap1194Time.reasonEs.includes("Escudo Anti-Gamma Tardío"));

  // 2) Mid-round at 8.5m left, but Spot glued to Strike (+0.11x ATR < 0.35x ATR) -> BLOCKED on Strike cushion
  const trapKnifeStrike = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 8.5,
    minMidRoundMinutes: 5.5,
    price: 2502.2,
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(trapKnifeStrike.allowed, false);
  assert.ok(trapKnifeStrike.reasonEs.includes("Escudo Anti-Strike Pegado"));

  // 3) Clean Mid-Round setup at 8.5m left with +0.62x ATR cushion -> ALLOWED
  const cleanMidRound = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 8.5,
    minMidRoundMinutes: 5.5,
    price: 2512.5,
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(cleanMidRound.allowed, true);

  // 4) Endgame 1:30 harvest at 1.25m left -> ALWAYS ALLOWED (exempt from 5.5m Mid-Round cutoff)
  const endgame130 = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: true,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 1.25,
    minMidRoundMinutes: 5.5,
    price: 2560.0,
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(endgame130.allowed, true);
});

test("v2.165 Option B: 'Copiloto Manual + Endgame Élite 1:30' blocks all autonomous Mid-Round buys, allows Endgame 1:30, and protects Auto-Perfil/Validation", async () => {
  const { isCopilotEndgameOnlyMode } = await import("./quantBoosters.js");
  const { validateBotConfigInput } = await import("./configValidation.js");
  const { detectActivePresetKey, extractAdaptivePresetPatch } = await import("./autoProfileSelector.js");

  assert.equal(isCopilotEndgameOnlyMode({ strategy_mode: "copilot_endgame", copilot_endgame_only: 0 }), true);
  assert.equal(isCopilotEndgameOnlyMode({ strategy_mode: "ai_quant_hybrid", copilot_endgame_only: 1 }), true);
  assert.equal(isCopilotEndgameOnlyMode({ strategy_mode: "ai_quant_hybrid", copilot_endgame_only: 0 }), false);

  // Auto-Perfil must NEVER overwrite copilot_endgame
  const noSwitch = evaluateAutoProfileRuntimeSwitch({
    autoSelectEnabled: true,
    openPositionsCount: 0,
    currentStrategyMode: "copilot_endgame",
    currentPresetKey: "ai_hibrido",
    autoDecision: makeMockAutoDecision("ganar_ronda", 95),
    minutesLeft: 9.5,
    autoEndgameHarvestEnabled: true,
    elapsedSinceLastSwitchMs: 1_500_000,
  });
  assert.equal(noSwitch.shouldSwitch, false);

  // Preset switching cleanly resets copilot_endgame_only=0 and detectActivePresetKey returns null while in Option B
  assert.equal(detectActivePresetKey({ strategy_mode: "copilot_endgame", copilot_endgame_only: 1 }), null);
  const patchAi = extractAdaptivePresetPatch("ai_hibrido");
  assert.equal(patchAi.copilot_endgame_only, 0);

  // Config validation accepts copilot_endgame + valid Option A bounds and rejects out-of-range bounds
  const baseVal: any = {
    series_ticker: "KXBTC15M",
    strategy_mode: "copilot_endgame",
    min_price_cents: 36,
    max_price_cents: 72,
    min_minutes_left: 2.0,
    max_minutes_left: 13.8,
    contracts_per_trade: 5,
    poll_interval_sec: 2,
    max_daily_spend_usd: 250,
    max_trades_per_market: 2,
    kelly_fraction: 0.25,
    rsi_oversold: 26,
    rsi_overbought: 74,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 16,
    sl_cents: 18,
    min_edge_cents: 6,
    max_spread_cents: 4,
    min_atr_pct: 0.04,
    max_atr_pct: 0.38,
    maker_timeout_sec: 10,
    reentry_cooldown_sec: 45,
    max_daily_loss_usd: 250,
    max_daily_profit_usd: 480,
    ai_min_confidence: 68,
    midround_min_minutes: 5.5,
    midround_min_strike_atr: 0.35,
  };
  assert.equal(validateBotConfigInput(baseVal), null);
  assert.ok(validateBotConfigInput({ ...baseVal, midround_min_minutes: 1.2 })?.includes("Mid-Round"));
  assert.ok(validateBotConfigInput({ ...baseVal, midround_min_strike_atr: 4.0 })?.includes("Strike"));

  // Ironclad execution check: executeCandidateEntry refuses autonomous Mid-Round when Option B is active, but executes Elite Endgame 1:30!
  const uidCop = 9965;
  const botCop = new TradingBot(uidCop);
  let placedOrders = 0;
  const mockClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: {
        yes_bid: 91,
        yes_ask: 92,
        no_bid: 7,
        no_ask: 9,
        yes_levels: [[92, 60]],
        no_levels: [[8, 60]],
      },
      source: "ws",
    }),
    placeLimitOrder: async () => {
      placedOrders++;
      return { order_id: "ord-endgame-1", client_order_id: "cid-endgame-1", filled: 10, avg_price_cents: 92 };
    },
  };
  const cfgCop: any = {
    user_id: uidCop,
    ...DEFAULT_CONFIG,
    mode: "demo",
    strategy_mode: "copilot_endgame",
    copilot_endgame_only: 1,
    tp_cents: 16,
    sl_cents: 18,
  };

  // Mid-round candidate MUST be blocked with 0 orders
  const midSpent = await (botCop as any).executeCandidateEntry({
    client: mockClient,
    cfg: cfgCop,
    chosen: {
      series: "KXETH15M",
      ticker: "KXETH15M-26NOV271800-30",
      minutesLeft: 8.5,
      yesAsk: 52,
      noAsk: 49,
      yesBid: 50,
      noBid: 47,
      obFetchedAtMs: Date.now(),
      obSummary: { yes_bid: 50, yes_ask: 52, no_bid: 47, no_ask: 49, yes_levels: [[52, 60]], no_levels: [[49, 60]] },
      analysis: { decision: "yes", is_endgame_harvest: false, fair_yes_cents: 64 },
    },
    primarySeries: "KXETH15M",
    multiScanEnabled: true,
    stratCur: "copilot_endgame",
    availableBalanceUsd: 360,
    remainingDailyUsd: 250,
    maxSpendCfg: 250,
    todaySpend: 0,
  });
  assert.equal(midSpent, 0);
  assert.equal(placedOrders, 0, "Option B MUST NOT place any autonomous mid-round orders");

  // Elite Endgame 1:30 candidate (KXETH15M) MUST still execute cleanly!
  const endSpent = await (botCop as any).executeCandidateEntry({
    client: mockClient,
    cfg: cfgCop,
    chosen: {
      series: "KXETH15M",
      ticker: "KXETH15M-26NOV271800-30",
      minutesLeft: 1.2,
      yesAsk: 92,
      noAsk: 9,
      yesBid: 91,
      noBid: 7,
      obFetchedAtMs: Date.now(),
      obSummary: { yes_bid: 91, yes_ask: 92, no_bid: 7, no_ask: 9, yes_levels: [[92, 60]], no_levels: [[8, 60]] },
      analysis: { decision: "yes", is_endgame_harvest: true, fair_yes_cents: 99.2 },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "copilot_endgame",
    availableBalanceUsd: 360,
    remainingDailyUsd: 250,
    maxSpendCfg: 250,
    todaySpend: 0,
  });
  assert.ok(endSpent > 0, "Option B MUST execute Elite Endgame 1:30 harvest orders");
  assert.equal(placedOrders, 1);
  assert.equal(botCop.openPositions["KXETH15M-26NOV271800-30"]?.is_endgame, true);
});

test("v2.166 Web Suite: 3-Bucket Origin Attribution + $2,000 Scale Meter, 60s TWAP Settlement Meter, Shards HUD & Custom Endgame Snipe", async () => {
  const { buildAnalyticsSummary, classifyEntryOriginBucket } = await import("./analytics.js");
  const { computeTwap60sSettlementStatus } = await import("./quantBoosters.js");

  // 1) Origin classification & proportional attribution across Manual, Endgame 1:30, and Mid-Round
  assert.equal(classifyEntryOriginBucket("COMPRA MANUAL 50x YES @ 48¢"), "manual");
  assert.equal(classifyEntryOriginBucket("RADAR CIERRE SEGURO 1:30 [1-CLIC] -> YES @ 92¢"), "manual");
  assert.equal(classifyEntryOriginBucket("CIERRE SEGURO BLOQUE 15M -> YES @ 91¢ -> 100¢"), "bot_endgame");
  assert.equal(classifyEntryOriginBucket("IA + QUANT [ENSEMBLE] -> NO @ 46¢"), "bot_midround");

  const nowIso = new Date().toISOString();
  const sampleTrades: any[] = [
    // Pure manual win: +$20
    { id: 1, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXBTC15M-R1", side: "yes", contracts: 50, price_cents: 45, cost_usd: 22.5, client_order_id: "c1", reason: "COMPRA MANUAL", status: "filled", pnl_usd: 0 },
    { id: 2, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXBTC15M-R1", side: "yes (TP MAKER)", contracts: 50, price_cents: 86, cost_usd: 0, client_order_id: "c2", reason: "TP Maker PnL +20.00 USD", status: "filled", pnl_usd: 20.0 },
    // Mixed round (25% bot_endgame 25ct + 75% manual 75ct): +$12 total -> +$3 endgame / +$9 manual
    { id: 3, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXAUDUSD15M-R2", side: "yes", contracts: 25, price_cents: 91, cost_usd: 22.75, client_order_id: "c3", reason: "CIERRE SEGURO BLOQUE 15M", status: "filled", pnl_usd: 0 },
    { id: 4, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXAUDUSD15M-R2", side: "yes", contracts: 75, price_cents: 92, cost_usd: 69.0, client_order_id: "c4", reason: "SINCRONIZADO KALSHI", status: "filled", pnl_usd: 0 },
    { id: 5, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXAUDUSD15M-R2", side: "yes (SETTLE WIN)", contracts: 100, price_cents: 100, cost_usd: 0, client_order_id: "c5", reason: "Liquidación 100¢", status: "settled", pnl_usd: 12.0 },
    // Mid-round loss: -$8
    { id: 6, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXETH15M-R3", side: "no", contracts: 30, price_cents: 48, cost_usd: 14.4, client_order_id: "c6", reason: "IA + QUANT HÍBRIDO", status: "filled", pnl_usd: 0 },
    { id: 7, user_id: 1, created_at: nowIso, mode: "live", ticker: "KXETH15M-R3", side: "no (SL)", contracts: 30, price_cents: 21, cost_usd: 0, client_order_id: "c7", reason: "Stop Loss", status: "filled", pnl_usd: -8.0 },
  ];
  const summary = buildAnalyticsSummary(sampleTrades, "live", 1, new Date());
  const bManual = summary.origin_attribution.find((b) => b.key === "manual")!;
  const bEndgame = summary.origin_attribution.find((b) => b.key === "bot_endgame")!;
  const bMid = summary.origin_attribution.find((b) => b.key === "bot_midround")!;
  assert.equal(bManual.pnl_usd, 29.0);
  assert.equal(bEndgame.pnl_usd, 3.0);
  assert.equal(bMid.pnl_usd, -8.0);
  assert.equal(summary.scale_readiness.ready_for_scale, false);

  // Verify scale_readiness turns TRUE once >=40 autonomous rounds achieve PF >= 1.35 and net profit > 0
  const fortyEndgameTrades: any[] = [];
  for (let i = 0; i < 42; i++) {
    const tk = `KXEURUSD15M-E${i}`;
    fortyEndgameTrades.push(
      { id: 100 + i * 2, user_id: 1, created_at: nowIso, mode: "live", ticker: tk, side: "yes", contracts: 40, price_cents: 92, cost_usd: 36.8, client_order_id: `e${i}`, reason: "CIERRE SEGURO BLOQUE 15M", status: "filled", pnl_usd: 0 },
      { id: 101 + i * 2, user_id: 1, created_at: nowIso, mode: "live", ticker: tk, side: "yes (SETTLE WIN)", contracts: 40, price_cents: 100, cost_usd: 0, client_order_id: `es${i}`, reason: "Liquidación", status: "settled", pnl_usd: 2.95 }
    );
  }
  const validatedSummary = buildAnalyticsSummary(fortyEndgameTrades, "live", 1, new Date());
  assert.equal(validatedSummary.scale_readiness.autonomous_rounds, 42);
  assert.equal(validatedSummary.scale_readiness.ready_for_scale, true);
  assert.equal(validatedSummary.scale_readiness.progress_pct, 100);

  // 2) 60s TWAP Settlement Meter math in final minute of Crypto 15m
  const nowMs = 1_800_000_040_000;
  const closeMs = nowMs + 20_000; // 20s remaining -> 40s (67%) already locked in!
  const twapSamples = Array.from({ length: 20 }, (_, idx) => ({
    tsMs: closeMs - 60_000 + idx * 2_000,
    price: 90_820,
  }));
  const twap = computeTwap60sSettlementStatus({
    seriesTicker: "KXBTC15M",
    category: "crypto",
    samples: twapSamples,
    closeTimeMs: closeMs,
    currentSpot: 90_820,
    targetPrice: 90_780,
    yesIsAbove: true,
    nowMs,
  });
  assert.ok(twap && twap.active);
  assert.equal(twap!.twap_price, 90_820);
  assert.equal(twap!.winning_side, "yes");
  assert.equal(twap!.locked_pct, 67);
  // (60 * 90780 - 40 * 90820) / 20 = 90700 -> requires -$120 (-0.132%) instant drop to flip!
  assert.equal(twap!.spot_needed_to_flip, 90_700);
  assert.equal(twap!.locked_safe, true);

  // Non-crypto or >62s remaining returns null
  assert.equal(
    computeTwap60sSettlementStatus({
      seriesTicker: "KXAUDUSD15M",
      category: "forex",
      samples: twapSamples,
      closeTimeMs: closeMs,
      currentSpot: 0.652,
      targetPrice: 0.651,
      yesIsAbove: true,
      nowMs,
    }),
    null
  );

  // 3) Guardrail: Full Nunjucks render of templates/index.html + vm.Script AST parse on every executable <script>
  const fsMod = await import("fs");
  const pathMod = await import("path");
  const vmMod = await import("vm");
  const nunjucksMod = (await import("nunjucks")).default;
  const { PRESETS_CFG, ADMIN_PERSONAL_CONFIG_PRESET, MARKET_SPECIALIZED_PROFILES } = await import("./presets.js");
  const { KALSHI_15M_CATALOG } = await import("./kalshiSeries.js");
  const { CAPITAL_TIERS } = await import("./positionSizing.js");

  const njEnv = nunjucksMod.configure(pathMod.join(process.cwd(), "templates"), { autoescape: true });
  njEnv.addFilter("format", (fmt: string, val: any) => {
    const num = Number(val ?? 0);
    if (!Number.isFinite(num)) return String(val ?? "");
    if (fmt === "%.2f") return num.toFixed(2);
    if (fmt === "%+.2f") return (num >= 0 ? "+" : "") + num.toFixed(2);
    if (fmt === "%.0f") return num.toFixed(0);
    if (fmt === "%.1f") return num.toFixed(1);
    if (fmt === "%+.1f") return (num >= 0 ? "+" : "") + num.toFixed(1);
    if (fmt === "%.4g") return Number(num.toPrecision(4)).toString();
    return String(num);
  });
  njEnv.addFilter("float", (val: any) => (Number.isFinite(Number(val)) ? Number(val) : 0));
  njEnv.addFilter("urlencode", (val: any) => encodeURIComponent(String(val ?? "")));

  const renderedHtml = njEnv.render("index.html", {
    app_version: "2.168.1",
    user: { id: 1, email: "admin@test.com", role: "admin" },
    sub_active: true,
    sub_days_left: null,
    cfg: { ...DEFAULT_CONFIG, mode: "live" },
    creds_summary: { active_configured: true, demo_configured: true, live_configured: true },
    creds_summary_json: JSON.stringify({ active_configured: true, demo_configured: true, live_configured: true }),
    running: true,
    balance: 361.33,
    market_info: "KXBTC15M",
    analysis: null,
    today_spend: 0,
    trades: [],
    logs: [],
    open_positions: [],
    allow_live: true,
    plan_monthly_price: "29",
    plan_annual_price: "290",
    zelle_info: "",
    zelle_name: "",
    cashapp_tag: "",
    pay_whatsapp_url: "",
    presets_cfg: PRESETS_CFG,
    presets_json: JSON.stringify(PRESETS_CFG),
    admin_personal_preset: ADMIN_PERSONAL_CONFIG_PRESET,
    market_profiles_cfg: MARKET_SPECIALIZED_PROFILES,
    market_profiles_json: JSON.stringify(MARKET_SPECIALIZED_PROFILES),
    capital_tiers: CAPITAL_TIERS,
    capital_tiers_json: JSON.stringify(CAPITAL_TIERS),
    active_capital_tier: "intermedio",
    hard_max_order_usd: 5000,
    hard_max_contracts: 5000,
    kalshi_15m_catalog: KALSHI_15M_CATALOG,
    kalshi_15m_catalog_json: JSON.stringify(KALSHI_15M_CATALOG),
    enabled_series_json: JSON.stringify(["KXBTC15M"]),
    custom_presets: [],
    custom_presets_json: "[]",
    totp_enabled: false,
  });

  const scriptRegex = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let jsScriptCount = 0;
  while ((match = scriptRegex.exec(renderedHtml)) !== null) {
    const attrs = match[1] || "";
    const body = match[2] || "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/application\/json/i.test(attrs)) {
      assert.doesNotThrow(() => JSON.parse(body), "Embedded JSON <script> block must be valid JSON");
      continue;
    }
    jsScriptCount++;
    const lineOffset = renderedHtml.slice(0, match.index).split("\n").length - 1;
    assert.doesNotThrow(
      () => new vmMod.Script(body, { filename: "rendered-index.html", lineOffset }),
      `Rendered executable <script> #${jsScriptCount} in templates/index.html must have zero JS SyntaxErrors`
    );
  }
  assert.ok(jsScriptCount >= 1);
  const rawHtml = fsMod.readFileSync("templates/index.html", "utf8");
  const appCoreSrc = fsMod.readFileSync("public/app-core.js", "utf8");
  const appLiveSrc = fsMod.readFileSync("public/app-live.js", "utf8");
  assert.ok(rawHtml.trimEnd().endsWith("</html>"), "templates/index.html must end with </html>");
  assert.ok(!rawHtml.includes("truncated for diff preview"), "No diff truncation marker in index.html");
  assert.ok(!appCoreSrc.includes("truncated for diff preview"), "No diff truncation marker in app-core.js");
  assert.ok(!appLiveSrc.includes("truncated for diff preview"), "No diff truncation marker in app-live.js");
  assert.ok(Buffer.byteLength(rawHtml, "utf8") < 240_000, "templates/index.html must stay <240KB so IDE diff never truncates it");
  assert.ok(Buffer.byteLength(appCoreSrc, "utf8") < 240_000, "public/app-core.js must stay <240KB");
  assert.ok(Buffer.byteLength(appLiveSrc, "utf8") < 240_000, "public/app-live.js must stay <240KB");
  assert.doesNotThrow(() => new vmMod.Script(appCoreSrc, { filename: "public/app-core.js" }));
  assert.doesNotThrow(() => new vmMod.Script(appLiveSrc, { filename: "public/app-live.js" }));
  assert.doesNotThrow(() => new vmMod.Script(`${appCoreSrc}\n${appLiveSrc}`, { filename: "combined-app.js" }));
  const combinedUiSrc = `${rawHtml}\n${appCoreSrc}\n${appLiveSrc}`;
  assert.ok(combinedUiSrc.includes("function renderFilteredLogs("), "renderFilteredLogs must be intact");
  assert.ok(combinedUiSrc.includes("function updateCredentialsUi("), "updateCredentialsUi must be intact");
  assert.ok(combinedUiSrc.includes("function renderOpenPositions("), "renderOpenPositions must be intact");
  assert.ok(combinedUiSrc.includes("function renderCompoundPlannerUi("), "renderCompoundPlannerUi must be intact");
  assert.ok(combinedUiSrc.includes("async function fastCopilotLoop("), "fastCopilotLoop bootstrap must be intact");
});

test("v2.167: Unpinches early-round (>8.5m) 0.18x ATR breakouts while keeping <=8.5m 0.35x ATR gamma shield + adds KXUSDJPY15M", async () => {
  const { evaluateMidRoundGammaStrikeGate, STREAK_BOOST_ELITE_SERIES } = await import("./quantBoosters.js");
  const { ADMIN_PERSONAL_CONFIG_PRESET } = await import("./presets.js");
  const { isEndgameEliteSeries } = await import("./marketAnalyzer.js");

  // 1) KXUSDJPY15M is in config personal AND Streak Boost Elite set, while excluded from Endgame 1:30 (Yahoo FX basis risk)
  assert.ok(ADMIN_PERSONAL_CONFIG_PRESET.enabled_series!.includes("KXUSDJPY15M"));
  assert.equal(isEndgameEliteSeries("KXUSDJPY15M"), false);
  assert.equal(STREAK_BOOST_ELITE_SERIES.has("KXUSDJPY15M"), true);

  // 2) Early round (11.5m left > 8.5m) with +0.18x ATR fresh breakout (@ ~52c before RSI exhaustion) -> ALLOWED!
  const earlyBreakout = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 11.5,
    minMidRoundMinutes: 5.5,
    price: 2503.6, // +0.144% / 0.80% ATR = +0.18x ATR
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(earlyBreakout.allowed, true, "Early >8.5m breakout at 0.18x ATR MUST NOT be pinched out");

  // 3) Dead-flat 0.04x ATR noise even at 11.5m left (< 0.10x ATR floor) -> BLOCKED
  const earlyDeadFlat = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 11.5,
    minMidRoundMinutes: 5.5,
    price: 2500.8, // +0.032% / 0.80% ATR = +0.04x ATR
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(earlyDeadFlat.allowed, false);

  // 4) Mid-late gamma zone (7.2m left <= 8.5m) with +0.18x ATR -> STILL BLOCKED (< 0.35x ATR)
  const midLatePin = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 7.2,
    minMidRoundMinutes: 5.5,
    price: 2503.6,
    targetPrice: 2500.0,
    atrPct: 0.8,
    minStrikeAtr: 0.35,
  });
  assert.equal(midLatePin.allowed, false, "<=8.5m must still enforce full 0.35x ATR cushion");
});

test("v2.168 Full Profit Suite: 5 Real-Money Leak Fixes + 3 Execution Upgrades + 4 Alpha Engines toward $400/day", async () => {
  const {
    computeEndgameQualityBankrollPct,
    computeSmartMakerEdgeCreditCents,
    evaluateElasticTpExpansion,
    evaluatePreEndgameDiscountHarvest,
    planEndgameMakerSnipe,
  } = await import("./quantBoosters.js");
  const { computeCompound400Planner, resolveEffectiveDailyRiskLocks } = await import("./riskLocks.js");
  const { ADMIN_PERSONAL_CONFIG_PRESET } = await import("./presets.js");

  // --- LEAK #3 + ALPHA #4: Auto-Scaled Daily Risk Locks & $400/day Compound Planner ---
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.auto_scale_daily_locks, 0);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.pre_endgame_discount_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.winner_endgame_addons_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.elastic_tp_enabled, 1);
  assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.endgame_maker_snipe_enabled, 1);

  const autoScaledCfg = { ...ADMIN_PERSONAL_CONFIG_PRESET, auto_scale_daily_locks: 1 };
  const locks361 = resolveEffectiveDailyRiskLocks(autoScaledCfg, 361.33);
  assert.equal(locks361.auto_scaled, true);
  assert.equal(locks361.max_daily_loss_usd, 16.26); // 4.5% of $361.33 when opt-in Candados % Saldo ON
  assert.equal(locks361.trailing_lock_activate_usd, 14.45);
  assert.equal(locks361.max_daily_profit_usd, 31.44);

  const locks2361 = resolveEffectiveDailyRiskLocks(autoScaledCfg, 2361.33);
  assert.equal(locks2361.max_daily_loss_usd, 106.26);
  assert.equal(locks2361.trailing_lock_activate_usd, 94.45);
  assert.equal(locks2361.max_daily_profit_usd, 205.44);

  const locks5500 = resolveEffectiveDailyRiskLocks(autoScaledCfg, 5500);
  assert.equal(locks5500.max_daily_loss_usd, 247.5);
  assert.equal(locks5500.trailing_lock_activate_usd, 220);
  assert.equal(locks5500.max_daily_profit_usd, 478.5);

  const planner = computeCompound400Planner({
    balanceUsd: 361.33,
    todayPnlUsd: 13.5,
    isAdmin: true,
    cfg: ADMIN_PERSONAL_CONFIG_PRESET,
  });
  assert.equal(planner.is_admin, true);
  assert.equal(planner.daily_goal_final_usd, 400);
  assert.equal(planner.target_bankroll_usd, 5500);
  assert.equal(planner.today_compound_target_usd, 25.94);
  assert.ok(planner.with_2000_deposit_daily_usd > 168 && planner.with_2000_deposit_daily_usd < 175);
  assert.ok(planner.with_2000_deposit_days_to_400 < planner.est_compound_days_to_400);

  // Regular non-admin SaaS users get THEIR own configured goal (no hardcoded $400/day or +$2k admin note!)
  const user50Goal = computeCompound400Planner({
    balanceUsd: 200,
    todayPnlUsd: 6,
    isAdmin: false,
    cfg: { ...DEFAULT_CONFIG, max_daily_profit_usd: 50, max_daily_loss_usd: 20, order_size_pct: 4 },
  });
  assert.equal(user50Goal.is_admin, false);
  assert.equal(user50Goal.has_explicit_profit_goal, true);
  assert.equal(user50Goal.daily_goal_final_usd, 50);
  assert.ok(user50Goal.target_bankroll_usd > 600 && user50Goal.target_bankroll_usd < 750);
  assert.ok(!user50Goal.headline_es.includes("+$2k"));
  assert.ok(!user50Goal.headline_es.includes("$400/día"));

  const userOpenGoal = computeCompound400Planner({
    balanceUsd: 150,
    todayPnlUsd: 0,
    isAdmin: false,
    cfg: { ...DEFAULT_CONFIG, max_daily_profit_usd: 0, max_daily_loss_usd: 20, order_size_pct: 2 },
  });
  assert.equal(userOpenGoal.is_admin, false);
  assert.equal(userOpenGoal.has_explicit_profit_goal, false);
  assert.equal(userOpenGoal.daily_goal_final_usd, 30); // 1.5x of $20 max_daily_loss_usd!

  // --- LEAK #4: Smart Maker 1.5s Expected Edge Credit on 2–4¢ Mid-Round Spreads ---
  const smCredit3c = computeSmartMakerEdgeCreditCents({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 52,
    bidCents: 49, // 3¢ spread -> Maker @ 50¢ saves 2¢ price + ~1.31¢ fee -> +1.4¢ expected credit
    minutesLeft: 8.5,
  });
  assert.ok(smCredit3c >= 1.2 && smCredit3c <= 1.8);
  assert.equal(
    computeSmartMakerEdgeCreditCents({
      enabled: true,
      legacyMakerEntry: false,
      isEndgame: false,
      askCents: 52,
      bidCents: 51, // 1¢ spread -> 0¢ credit
      minutesLeft: 8.5,
    }),
    0
  );

  // --- UPGRADE #1: Dynamic Endgame Quality Bankroll Sizing (10% -> 12% -> 16%–18%) ---
  assert.equal(computeEndgameQualityBankrollPct({ cushionAtr: 2.6, askCents: 94 }).orderSizePct, 10);
  assert.equal(computeEndgameQualityBankrollPct({ cushionAtr: 2.8, askCents: 92 }).orderSizePct, 12);
  assert.equal(computeEndgameQualityBankrollPct({ cushionAtr: 3.5, askCents: 91 }).orderSizePct, 16);
  assert.equal(computeEndgameQualityBankrollPct({ cushionAtr: 4.0, askCents: 90 }).orderSizePct, 18);

  // --- UPGRADE #2: Endgame Maker-Snipe 1.2s on 3–4¢ Spreads (>=65s remaining) ---
  const snipePlan = planEndgameMakerSnipe({
    enabled: true,
    askCents: 93,
    bidCents: 89, // 4¢ spread -> Bid+1¢ = 90¢ (+3¢ price + Maker fee savings!)
    minutesLeft: 1.35,
    waitMsOverride: 60,
  });
  assert.equal(snipePlan.shouldTryMakerSnipe, true);
  assert.equal(snipePlan.makerPriceCents, 90);
  assert.ok(snipePlan.extraProfitPerContractCents >= 3.2);

  // Tight 1–2¢ spread or <65s left skips Maker-Snipe and goes straight to 0¢-sweep IOC
  assert.equal(
    planEndgameMakerSnipe({ enabled: true, askCents: 92, bidCents: 91, minutesLeft: 1.35 }).shouldTryMakerSnipe,
    false
  );
  assert.equal(
    planEndgameMakerSnipe({ enabled: true, askCents: 93, bidCents: 89, minutesLeft: 0.85 }).shouldTryMakerSnipe,
    false
  );

  // --- UPGRADE #3: Preventive Shard Auto-Rebalance at Minute ~3:00 ---
  const uidReb = 99681;
  const botReb = new TradingBot(uidReb);
  let rebTransfer: any = null;
  const mockRebClient: any = {
    lastBalanceDetails: {
      balance_usd: 360,
      shards: [
        { exchange_index: 0, balance_usd: 50 }, // Only 13.9% in Shard #0 (<35% threshold!)
        { exchange_index: 2, balance_usd: 310 },
      ],
    },
    transferBetweenShards: async (src: number, dst: number, amt: number) => {
      rebTransfer = { src, dst, amt };
      return { ok: true, transferred_usd: amt };
    },
  };
  const rebCfg: any = { ...DEFAULT_CONFIG, user_id: uidReb, multi_series_scan: 1 };
  const rebRes = await botReb.runPreEndgameShardRebalanceCheck(mockRebClient, rebCfg, 3.0, 1_800_000_000_000);
  assert.equal(rebRes.rebalanced, true);
  assert.equal(rebTransfer.src, 2);
  assert.equal(rebTransfer.dst, 0);
  assert.equal(rebTransfer.amt, 148); // 55% of $360 = $198 -> +$148 moved from Shard #2 to Shard #0!

  // Second call in the same 15m quarter MUST be a no-op
  const rebResDup = await botReb.runPreEndgameShardRebalanceCheck(mockRebClient, rebCfg, 2.8, 1_800_000_050_000);
  assert.equal(rebResDup.rebalanced, false);

  // --- ALPHA #1: Pre-Endgame 2:30 Bargain Harvester (80–88¢ @ 1.93m–2.65m with >=3.2x ATR) ---
  const preBargain = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: false,
    hasDelayedBars: false,
    price: 91_200,
    targetPrice: 90_800,
    yesIsAbove: true,
    minutesLeft: 2.35,
    atrPct: 0.12, // 1 ATR = $109.44 -> $400 cushion = +3.65x ATR!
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
  assert.equal(preBargain.side, "yes");
  assert.equal(preBargain.ask, 84);
  assert.equal(preBargain.isPreEndgameDiscount, true);
  assert.ok(preBargain.netYieldCents >= 15.0); // +15.06¢ net/ct vs +6.5¢ at 93¢!

  // Non-elite series or <3.2x ATR MUST reject Pre-Endgame 2:30
  assert.equal(
    evaluatePreEndgameDiscountHarvest({
      enabled: true,
      isEliteSeries: false,
      isBasisProneFeed: true,
      hasDelayedBars: false,
      price: 2700,
      targetPrice: 2680,
      yesIsAbove: true,
      minutesLeft: 2.3,
      atrPct: 0.1,
      chg3mPct: 0.2,
      prevCandleClose: 2698,
      yesAsk: 84,
      noAsk: 18,
      spreadYes: 2,
      spreadNo: 2,
      fairProbYes: 0.94,
    }).side,
    null
  );

  // --- LEAK #1: External Manual Position Auto-Places Resting TP Maker (1.75% fee) & Preserves >=86¢ Endgame ---
  const uidExt = 99682;
  const botExt = new TradingBot(uidExt);
  const tkMidManual = "KXBTC15M-26NOV271900-00";
  const tkEndManual = "KXETH15M-26NOV271900-00";
  botExt.openPositions[tkMidManual] = {
    side: "yes",
    entry_cents: 50,
    contracts: 20,
    external: true,
  };
  botExt.openPositions[tkEndManual] = {
    side: "yes",
    entry_cents: 91,
    contracts: 30,
    external: true,
  };
  const restingSells: any[] = [];
  const mockExtClient: any = {
    getLiveOrderbookSummaryFast: async (tk: string) => ({
      summary:
        tk === tkMidManual
          ? { yes_bid: 52, yes_ask: 54, no_bid: 46, no_ask: 48, yes_levels: [[52, 40]], no_levels: [[46, 40]] }
          : { yes_bid: 92, yes_ask: 93, no_bid: 7, no_ask: 8, yes_levels: [[92, 40]], no_levels: [[7, 40]] },
      source: "ws",
    }),
    placeRestingSellOrder: async (ticker: string, side: string, count: number, tpPx: number) => {
      restingSells.push({ ticker, side, count, tpPx });
      return { order_id: `tp-ext-${restingSells.length}`, latency_ms: 8 };
    },
    getOrder: async () => ({ status: "resting", fill_count: 0, remaining_count: 10 }),
    getPositionCount: async () => 20,
  };
  const cfgExt: any = {
    ...DEFAULT_CONFIG,
    user_id: uidExt,
    mode: "demo",
    tp_cents: 16,
    sl_cents: 18,
    scale_out_50_enabled: 1,
    manual_pos_sl_mode: "target_break",
  };
  await (botExt as any).manageSavedPositions(mockExtClient, cfgExt, undefined, null, null, { positionsJustSynced: true });
  assert.equal(restingSells.length, 1, "Mid-round manual buy gets auto TP Maker; 91¢ Endgame manual buy rides to 100¢");
  assert.equal(restingSells[0].ticker, tkMidManual);
  assert.equal(restingSells[0].count, 10); // 50% scale-out on 20x!
  assert.equal(restingSells[0].tpPx, 66); // 50¢ + 16¢ TP
  assert.equal(botExt.openPositions[tkMidManual]?.tp_order_id, "tp-ext-1");
  assert.equal(botExt.openPositions[tkMidManual]?.scale_out_50, true);
  assert.equal(botExt.openPositions[tkEndManual]?.is_endgame, true);
  assert.equal(botExt.openPositions[tkEndManual]?.tp_order_id, undefined);

  // --- LEAK #5: syncKalshiHistory 50% Scale-Out Partial Fill Arms Runner 100¢ + Credits 1.75% Maker Entry ---
  const uidSync = 99683;
  const botSync = new TradingBot(uidSync);
  const tkScale = "KXETH15M-26NOV271915-15";
  botSync.openPositions[tkScale] = {
    side: "yes",
    entry_cents: 50,
    contracts: 20,
    tp_order_id: "oid-tp50-sync",
    tp_price: 66,
    tp_cents: 16,
    sl_cents: 18,
    scale_out_50: true,
    entry_is_maker: true,
    _scale_out_initial_contracts: 20,
  };
  botSync.registerKnownTpOrder({
    order_id: "oid-tp50-sync",
    ticker: tkScale,
    side: "yes",
    entry_cents: 50,
    tp_price: 66,
    contracts: 10,
    placed_at_ms: Date.now(),
    entry_is_maker: true,
    scale_out_50: true,
  });
  const nowIsoSync = new Date().toISOString();
  const mockSyncClient: any = {
    getFills: async () => [
      {
        trade_id: "fill-tp50-1",
        order_id: "oid-tp50-sync",
        ticker: tkScale,
        action: "sell",
        side: "yes",
        yes_price: 66,
        no_price: 34,
        count: 10,
        is_taker: false,
        created_time: nowIsoSync,
      },
    ],
    getSettlements: async () => [],
  };
  const cfgSync: any = {
    ...DEFAULT_CONFIG,
    user_id: uidSync,
    mode: "demo",
    settlements_since_ts: new Date(Date.now() - 3600_000).toISOString(),
  };
  const syncedN = await botSync.syncKalshiHistory(mockSyncClient, cfgSync, true);
  assert.equal(syncedN, 1);
  assert.equal(botSync.openPositions[tkScale]?.contracts, 10, "Remaining 10x contracts stay open as Runner");
  assert.equal(botSync.openPositions[tkScale]?.runner_100c, true, "Runner 100¢ MUST arm on 50% TP sync");
  assert.equal(botSync.openPositions[tkScale]?.be_armed, true, "Break-Even MUST arm on 50% TP sync");
  assert.equal(botSync.openPositions[tkScale]?.scale_out_50, false);

  // --- ALPHA #2: Winner Double-Dip 1:30 Add-On Over Risk-Free Runner ---
  const canDip = botSync.canWinnerDoubleDipOnPosition({
    pos: botSync.openPositions[tkScale],
    side: "yes",
    isEndgameCand: true,
    isPreEndgameCand: false,
    cushionAtr: 3.1,
    cfg: cfgSync,
  });
  assert.equal(canDip, true, "Risk-free Runner 100¢ with >=2.8x ATR qualifies for 1x Endgame Double-Dip");
  assert.equal(
    botSync.canWinnerDoubleDipOnPosition({
      pos: { side: "yes", entry_cents: 50, contracts: 10, runner_100c: false, be_armed: false },
      side: "yes",
      isEndgameCand: true,
      isPreEndgameCand: false,
      cushionAtr: 3.1,
      cfg: cfgSync,
    }),
    false,
    "Unprotected position without Runner/BE MUST NOT double-dip"
  );

  const mockDipClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: { yes_bid: 90, yes_ask: 91, no_bid: 9, no_ask: 10, yes_levels: [[90, 60]], no_levels: [[9, 60]] },
      source: "ws",
    }),
    placeLimitOrder: async () => ({ order_id: "ord-dip-1", client_order_id: "cid-dip-1", filled: 10, avg_price_cents: 91 }),
  };
  const dipCost = await (botSync as any).executeCandidateEntry({
    client: mockDipClient,
    cfg: cfgSync,
    chosen: {
      series: "KXETH15M",
      ticker: tkScale,
      minutesLeft: 1.2,
      yesAsk: 91,
      noAsk: 10,
      yesBid: 90,
      noBid: 9,
      obFetchedAtMs: Date.now(),
      obSummary: { yes_bid: 90, yes_ask: 91, no_bid: 9, no_ask: 10, yes_levels: [[90, 60]], no_levels: [[9, 60]] },
      analysis: { decision: "yes", is_endgame_harvest: true, endgame_cushion_atr: 3.1, fair_yes_cents: 99 },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "ai_quant_hybrid",
    availableBalanceUsd: 360,
    remainingDailyUsd: 250,
    maxSpendCfg: 250,
    todaySpend: 0,
  });
  assert.ok(dipCost > 0);
  assert.equal(botSync.openPositions[tkScale]?.contracts, 20, "10x Runner + 10x Endgame Double-Dip = 20x");
  assert.equal(botSync.openPositions[tkScale]?._endgame_addon_done, true);
  assert.equal(
    botSync.canWinnerDoubleDipOnPosition({
      pos: botSync.openPositions[tkScale],
      side: "yes",
      isEndgameCand: true,
      isPreEndgameCand: false,
      cushionAtr: 3.5,
      cfg: cfgSync,
    }),
    false,
    "Second Double-Dip on same ticker MUST be blocked"
  );

  // --- ALPHA #3: Elastic TP1 Maker (+8¢ TP1 Expansion + Immediate Trail/BE Floor on >=1.65x ATR Breakout) ---
  const elasticCheck = evaluateElasticTpExpansion({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    alreadyExpanded: false,
    hasTpOrder: true,
    entryCents: 48,
    tpPriceCents: 64, // +16¢ TP1
    currentBidCents: 61, // 3¢ away from TP1!
    minutesLeft: 7.2,
    hasFreshSpot: true,
    cushionAtr: 2.05,
    volRatio: 1.35,
  });
  assert.equal(elasticCheck.shouldExpand, true);
  assert.equal(elasticCheck.newTpPriceCents, 72); // Expanded +8¢ to 72¢ (+24¢)!

  const uidEl = 99684;
  const botEl = new TradingBot(uidEl);
  const tkEl = "KXBTC15M-26NOV271930-30";
  botEl.openPositions[tkEl] = {
    side: "yes",
    entry_cents: 48,
    contracts: 20,
    tp_order_id: "tp-orig-64",
    tp_price: 64,
    tp_cents: 16,
    sl_cents: 18,
    scale_out_50: true,
    _tp_order_contracts: 10,
  };
  (botEl as any).setSpotContext("KXBTC15M", tkEl, {
    ticker: tkEl,
    spotPrice: 91_250,
    targetPrice: 91_000,
    yesIsAbove: true,
    atrPct: 0.12, // 1 ATR = ~$109.5 -> $250 = +2.28x ATR!
    atrScale: 1.0,
    updatedMs: Date.now(),
  });
  let amendedToPx = 0;
  const mockElClient: any = {
    getOrder: async () => ({ status: "resting", fill_count: 0, remaining_count: 10 }),
    amendOrder: async (_oid: string, opts: any) => {
      amendedToPx = opts.priceCents;
      return { order_id: "tp-expanded-72", amended: true };
    },
  };
  const cfgEl: any = { ...DEFAULT_CONFIG, user_id: uidEl, mode: "demo", tp_cents: 16, sl_cents: 18, elastic_tp_enabled: 1 };
  await (botEl as any).checkTpSl(mockElClient, cfgEl, tkEl, 61, 38, { positionsJustSynced: true });
  assert.equal(amendedToPx, 72, "Resting TP1 Maker order MUST be amended in-place from 64¢ to 72¢");
  assert.equal(botEl.openPositions[tkEl]?.tp_price, 72);
  assert.equal(botEl.openPositions[tkEl]?.trail_armed, true, "Trailing floor MUST arm immediately when Elastic TP expands");
  assert.equal(botEl.openPositions[tkEl]?.be_armed, true);
  assert.equal(botEl.openPositions[tkEl]?._elastic_tp_expanded, true);

  // --- UPGRADE #2 EXECUTION: Endgame Maker-Snipe 1.2s executes via placeOrderFast @ Bid+1¢ before IOC ---
  const uidSnipe = 99685;
  const botSnipe = new TradingBot(uidSnipe);
  let makerFastCalls = 0;
  let iocFallbackCalls = 0;
  const mockSnipeClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      summary: {
        yes_bid: 89,
        yes_ask: 93, // 4¢ spread -> Endgame Maker-Snipe @ 90¢!
        no_bid: 7,
        no_ask: 11,
        yes_levels: [[93, 60]],
        no_levels: [[7, 60]],
      },
      source: "ws",
    }),
    placeOrderFast: async (opts: any) => {
      makerFastCalls++;
      assert.equal(opts.postOnly, true);
      assert.equal(opts.priceCents, 90);
      return { order_id: "ord-end-maker-1", filled: opts.count, response: { order: { average_fill_price: 90 } } };
    },
    getOrder: async () => ({ status: "executed", fill_count: 50 }),
    placeLimitOrder: async () => {
      iocFallbackCalls++;
      return { order_id: "ord-ioc", filled: 0, avg_price_cents: 93 };
    },
  };
  const cfgSnipe: any = { ...DEFAULT_CONFIG, user_id: uidSnipe, mode: "demo", endgame_maker_snipe_enabled: 1 };
  const snipeSpent = await (botSnipe as any).executeCandidateEntry({
    client: mockSnipeClient,
    cfg: cfgSnipe,
    chosen: {
      series: "KXBTC15M",
      ticker: "KXBTC15M-26NOV271945-45",
      minutesLeft: 1.3,
      yesAsk: 93,
      noAsk: 11,
      yesBid: 89,
      noBid: 7,
      obFetchedAtMs: Date.now(),
      obSummary: { yes_bid: 89, yes_ask: 93, no_bid: 7, no_ask: 11, yes_levels: [[93, 60]], no_levels: [[7, 60]] },
      analysis: { decision: "yes", is_endgame_harvest: true, endgame_cushion_atr: 3.6, fair_yes_cents: 99 },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "ai_quant_hybrid",
    availableBalanceUsd: 360,
    remainingDailyUsd: 250,
    maxSpendCfg: 250,
    todaySpend: 0,
  });
  assert.ok(snipeSpent > 0);
  assert.equal(makerFastCalls, 1, "Endgame Maker-Snipe 1.2s MUST place Post-Only Maker order @ 90¢ on 89/93 book");
  assert.equal(iocFallbackCalls, 0, "Full Maker fill skips IOC Taker leg completely");
  assert.equal(botSnipe.openPositions["KXBTC15M-26NOV271945-45"]?.entry_cents, 90);
  assert.equal(botSnipe.openPositions["KXBTC15M-26NOV271945-45"]?.entry_is_maker, true);
});

test("v2.171: Weekend/Holiday safeguards — closed CME delayed feed guard (#5023 WTI), late manual Endgame hold, & tight-spread BTC/ETH ATR floor", async () => {
  const { evaluateThetaCliffExit } = await import("./quantBoosters.js");

  // 1) Adaptive ATR floor on 1–2¢ spread BTC/ETH vs wide spread or altcoins
  assert.equal(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXBTC15M", configuredMinAtrPct: 0.045, atrScale: 1.0, spreadCents: 1 }),
    0.024
  );
  assert.equal(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXETH15M", configuredMinAtrPct: 0.045, atrScale: 1.0, spreadCents: 2 }),
    0.028
  );
  assert.equal(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXBTC15M", configuredMinAtrPct: 0.045, atrScale: 1.0, spreadCents: 4 }),
    0.045,
    "Wide spread (>=3¢) keeps full min_atr_pct guard"
  );
  assert.equal(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXNEAR15M", configuredMinAtrPct: 0.055, atrScale: 1.0, spreadCents: 1 }),
    0.055,
    "Altcoins NEVER relax min_atr_pct"
  );

  // 2) #5023 Fix: Closed/delayed CME feed (`hasDelayedBars: true` or `isBasisProne: true`) MUST NOT trigger Theta Stop!
  const shieldDelayed = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: true, entry_cents: 82, sl_cents: 18 },
    trigger: null,
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXWTI15M-26NOV272045-45",
      spotPrice: 83.08,
      targetPrice: 83.4,
      yesIsAbove: true,
      atrPct: 0.11,
      atrScale: 0.45,
      isBasisProne: true,
      hasDelayedBars: true,
      updatedMs: Date.now(),
    },
    minutesLeft: 2.0,
    currentBid: 69,
    ticker: "KXWTI15M-26NOV272045-45",
    slCents: 18,
    requireVerifiedTargetLoss: true,
  });
  assert.equal(shieldDelayed.hasFreshSpot, false, "Frozen/closed CME bars MUST mark hasFreshSpot = false");

  const thetaBasisBlocked = evaluateThetaCliffExit({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: true,
    minutesLeft: 2.0,
    entryCents: 82,
    currentBid: 69,
    slCents: 18,
    hasFreshSpot: true,
    cushionAtr: -3.41,
    side: "yes",
    prevThetaTicks: 2,
    firstThetaSeenMs: Date.now() - 2500,
  });
  assert.equal(thetaBasisBlocked.triggerTheta, false, "Basis-prone commodities/indices MUST NEVER fire Theta Cliff Stop");

  // 3) Manual late-round buy (>=78¢ with <=3.5m left) marks `is_endgame = true` (rides to 100¢ without 95¢ TP or Theta Stop)
  const uidWti = 9971;
  const botWti = new TradingBot(uidWti);
  const wtiTk = "KXWTI15M-26NOV272045-45";
  (botWti as any).activeMarketsBySeries.set("KXWTI15M", {
    market: { ticker: wtiTk },
    closeMs: Date.now() + 2.6 * 60_000,
    fetchedMs: Date.now(),
  });
  botWti.openPositions[wtiTk] = {
    side: "yes",
    entry_cents: 82,
    contracts: 2,
    external: true,
  };
  let restingTpPlaced = 0;
  const mockWtiClient: any = {
    getLiveOrderbookSummaryFast: async () => ({
      summary: { yes_bid: 69, yes_ask: 72, no_bid: 28, no_ask: 31, yes_levels: [[69, 10]], no_levels: [[28, 10]] },
      source: "ws",
    }),
    placeRestingSellOrder: async () => {
      restingTpPlaced++;
      return { order_id: "tp-should-not-place", latency_ms: 4 };
    },
    getPositionCount: async () => 2,
  };
  const cfgWti: any = {
    ...DEFAULT_CONFIG,
    user_id: uidWti,
    mode: "demo",
    tp_cents: 15,
    sl_cents: 18,
    manual_pos_sl_mode: "target_break",
  };
  await (botWti as any).manageSavedPositions(mockWtiClient, cfgWti, wtiTk, 69, 28, { positionsJustSynced: true });
  assert.equal(restingTpPlaced, 0, "Late manual 82¢ buy inside <=3.5m MUST NOT cap upside with 95¢ TP");
  assert.equal(botWti.openPositions[wtiTk]?.is_endgame, true, "Late manual >=78¢ buy inside <=3.5m rides to 100¢ Endgame");
});

test("v2.172: Fixes false 'Meta diaria alcanzada' lock, $18 vs $250 config personal mismatch, & getTickerClosedPnl TP 50% accounting", async () => {
  const { getTickerClosedPnl, saveConfig } = await import("./database.js");
  const { ADMIN_PERSONAL_CONFIG_PRESET } = await import("./presets.js");
  const { resolveEffectiveDailyRiskLocks } = await import("./riskLocks.js");

  // 1) `config personal` honors its explicit -$250 / +$220 / +$480 locks on a $465.22 balance (NOT -$18 / +$40!)
  const locksDefaultPersonal = resolveEffectiveDailyRiskLocks(ADMIN_PERSONAL_CONFIG_PRESET, 465.22);
  assert.equal(locksDefaultPersonal.auto_scaled, false);
  assert.equal(locksDefaultPersonal.max_daily_spend_usd, 2500);
  assert.equal(locksDefaultPersonal.max_daily_loss_usd, 250);
  assert.equal(locksDefaultPersonal.trailing_lock_activate_usd, 220);
  assert.equal(locksDefaultPersonal.max_daily_profit_usd, 480);

  // 2) `getTickerClosedPnl` MUST count "TP 50%", "CLOSE 50%", "THETA", and "HARVEST" so settlement sync never double-counts partial closes!
  const uid72 = 9972;
  const tk72 = "KXBTC15M-26NOV272045-45";
  recordTrade({
    mode: "live",
    ticker: tk72,
    side: "yes (TP 50%)",
    contracts: 16,
    price_cents: 76,
    cost_usd: 0,
    reason: "TAKE PROFIT 50% MAKER +15¢ | PnL neto +2.08 USD",
    pnl_usd: 2.08,
    user_id: uid72,
  });
  recordTrade({
    mode: "live",
    ticker: tk72,
    side: "yes (THETA)",
    contracts: 4,
    price_cents: 45,
    cost_usd: 0,
    reason: "THETA STOP 3M -10¢ | PnL neto -0.45 USD",
    pnl_usd: -0.45,
    user_id: uid72,
  });
  assert.equal(getTickerClosedPnl("live", tk72, uid72), 1.63, "Partial TP 50% and THETA exits must be deducted before settlement");

  // 3) `reconcileDailyLimits` clears false trailing-lock / daily-profit closeOnly & pauseBanner immediately when switching to `config personal`
  saveConfig({ ...ADMIN_PERSONAL_CONFIG_PRESET, mode: "live" }, uid72);
  const bot72 = new TradingBot(uid72);
  bot72.lastBalance = 465.22;
  bot72.closeOnly = true;
  bot72.autoCloseOnlyDay = "2026-11-27";
  bot72.autoCloseOnlySource = "trailing_lock";
  bot72.trailingLockHitDay = "2026-11-27";
  bot72.pauseReason = "Meta diaria alcanzada · Reanuda automáticamente mañana.";
  bot72.reconcileDailyLimits();
  assert.equal(bot72.closeOnly, false);
  assert.equal(bot72.autoCloseOnlyDay, "");
  assert.equal(bot72.autoCloseOnlySource, "");
  assert.equal(bot72.trailingLockHitDay, "");
  assert.equal(bot72.pauseReason, "");
});











