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
import { evaluateAutoProfileRuntimeSwitch } from "./botEngine.js";
import { KalshiClient, setKalshiTelemetryHook, type KalshiWireTelemetryEvent } from "./kalshiClient.js";
import { DEFAULT_CONFIG, type TradeRecord } from "./database.js";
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
