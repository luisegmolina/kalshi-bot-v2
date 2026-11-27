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
import { MARKET_SPECIALIZED_PROFILES, resolveMarketSpecializedConfig } from "./presets.js";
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
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXNEAR15M?.status, "live");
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
