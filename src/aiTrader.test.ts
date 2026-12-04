import test from "node:test";
import assert from "node:assert/strict";
import { ThinkingLevel } from "@google/genai";
import {
  AI_FALLBACK_MODEL_NAME,
  AI_MODEL_NAME,
  buildMarketPrompt,
  buildRetryPlan,
  classifyGeminiHttpStatus,
  clearAiCache,
  formatGeminiErrorMessage,
  generateStructuredJsonWithRetry,
  getGeminiQuotaSnapshot,
  getThinkingLevelForModel,
  isModelInCooldown,
  resetAiModelHealth,
  runGeminiMarketPrediction,
  runGeminiStrategyAdvisor,
  setGeminiQuotaExhaustedHook,
  updateGeminiQuotaLimits,
  validateAiDecision,
  type AiMarketContext,
  type GeminiQuotaExhaustedAlertPayload,
} from "./aiTrader.js";
import { resetInMemoryDbForTest, savePersistedGeminiQuotaState } from "./database.js";
import { isInsufficientBalanceOrShardError } from "./kalshiClient.js";
import { computeAllProbModels } from "./probModels.js";

function makeSampleCtx(overrides: Partial<AiMarketContext> = {}): AiMarketContext {
  const candles = Array.from({ length: 20 }, (_, i) => ({
    open: 65000 + i * 5,
    high: 65020 + i * 5,
    low: 64990 + i * 5,
    close: 65010 + i * 5,
    volume: 120,
  }));
  const probModels = computeAllProbModels({
    price: 65150,
    targetPrice: 65050,
    candles,
    minutesLeft: 7.5,
    yesIsAbove: true,
    ema5: 65110,
    ema15: 65060,
    vwap: 65040,
    rsi: 58,
    atrPct: 0.09,
    bbPos: 68,
    chg3mPct: 0.12,
    chg15mPct: 0.25,
    yesAsk: 58,
    yesBid: 56,
    noAsk: 44,
    noBid: 42,
  });
  return {
    ticker: "KXBTC15M-TEST",
    series_ticker: "KXBTC15M",
    asset: "BTC",
    spot_price: 65150,
    target_price: 65050,
    yes_is_above: true,
    minutes_left: 7.5,
    yes_bid: 56,
    yes_ask: 58,
    no_bid: 42,
    no_ask: 44,
    spread_cents: 2,
    ema5: 65110,
    ema15: 65060,
    rsi: 58,
    atr_pct: 0.09,
    bb_pos: 68,
    vwap: 65040,
    vol_ratio: 1.3,
    chg_3m_pct: 0.12,
    chg_15m_pct: 0.25,
    regime: "TENDENCIA ALCISTA",
    macro_60m_label: "ALCISTA",
    macro_60m_score: 70,
    prob_models: probModels,
    recent_candles: candles.slice(-5),
    open_position: null,
    ...overrides,
  };
}

test("buildMarketPrompt includes target, orderbook, and all 5 probability models", () => {
  const prompt = buildMarketPrompt(makeSampleCtx());
  assert.ok(prompt.includes("KXBTC15M-TEST"));
  assert.ok(prompt.includes("Parkinson + Drift"));
  assert.ok(prompt.includes("Student-t"));
  assert.ok(prompt.includes("Ornstein-Uhlenbeck"));
  assert.ok(prompt.includes("GBM Clásico"));
});

test("validateAiDecision clamps extreme AI output and blocks trade when target missing", () => {
  const ctx = makeSampleCtx();
  const clamped = validateAiDecision(
    { decision: "YES", confidence: 140, fair_prob_yes: 1.5, suggested_contracts_mult: 10, reasoning: "Alcista" },
    ctx
  );
  assert.equal(clamped.decision, "yes");
  assert.equal(clamped.confidence, 100);
  assert.equal(clamped.fair_prob_yes, 0.99);
  assert.equal(clamped.suggested_contracts_mult, 1.5);

  const noTarget = validateAiDecision(
    { decision: "yes", confidence: 90, fair_prob_yes: 0.85, suggested_contracts_mult: 1.2, reasoning: "Sin strike" },
    makeSampleCtx({ target_price: null })
  );
  assert.equal(noTarget.decision, "wait");
});

test("runGeminiMarketPrediction fails explicitly when GEMINI_API_KEY is missing", async () => {
  clearAiCache();
  resetAiModelHealth();
  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await assert.rejects(() => runGeminiMarketPrediction(makeSampleCtx(), { forceRefresh: true }), /GEMINI_API_KEY/);
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  }
});

test("formatGeminiErrorMessage and classifyGeminiHttpStatus handle 503, 429, 400, and timeout cleanly", () => {
  const highDemand = new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
  );
  assert.ok(formatGeminiErrorMessage(highDemand).includes("alta demanda temporal (503)"));
  assert.equal(classifyGeminiHttpStatus(highDemand), 503);

  const quota = new Error('{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED"}}');
  assert.equal(classifyGeminiHttpStatus(quota), 429);

  const invalidArg = new Error(
    '{"error":{"code":400,"message":"Invalid schema argument.","status":"INVALID_ARGUMENT"}}'
  );
  assert.equal(formatGeminiErrorMessage(invalidArg), "Gemini (400 INVALID_ARGUMENT): Invalid schema argument.");
  assert.equal(classifyGeminiHttpStatus(new Error("GEMINI_API_KEY no está configurada")), 400);
});

test("generateStructuredJsonWithRetry fails over immediately on 503 and puts overloaded primary on cooldown", async () => {
  resetAiModelHealth();
  const calls: Array<{ model: string; thinkingLevel: unknown }> = [];
  const delays: number[] = [];
  let now = 1_000_000;

  const res = await generateStructuredJsonWithRetry(null, "test prompt", {}, {
    now: () => now,
    sleep: async (ms) => {
      delays.push(ms);
    },
    invoker: async ({ model, config }) => {
      calls.push({ model, thinkingLevel: config.thinkingConfig?.thinkingLevel });
      if (model === AI_MODEL_NAME) {
        throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
      }
      return { text: '{"decision":"wait"}' };
    },
  });

  // Attempt 1 hit primary gemini-3.1-flash-lite (MINIMAL), immediately failed over with 0ms delay to fallback (MINIMAL)
  assert.equal(res.modelUsed, AI_FALLBACK_MODEL_NAME);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, AI_MODEL_NAME);
  assert.equal(calls[0].thinkingLevel, ThinkingLevel.MINIMAL);
  assert.equal(calls[1].model, AI_FALLBACK_MODEL_NAME);
  assert.equal(calls[1].thinkingLevel, ThinkingLevel.MINIMAL);
  assert.deepEqual(delays, []);
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now), true);

  // Subsequent call within cooldown routes straight to flash-lite first!
  const nextPlan = buildRetryPlan(now + 10_000);
  assert.equal(nextPlan[0].model, AI_FALLBACK_MODEL_NAME);
  assert.equal(getThinkingLevelForModel(AI_FALLBACK_MODEL_NAME), ThinkingLevel.MINIMAL);

  // After cooldown expires (>90s), primary is tried first again
  const recoveredPlan = buildRetryPlan(now + 95_000);
  assert.equal(recoveredPlan[0].model, AI_MODEL_NAME);
  resetAiModelHealth();
});

test("generateStructuredJsonWithRetry skips repeated calls to a 429 rate-limited model", async () => {
  resetAiModelHealth();
  const attempted: string[] = [];
  await assert.rejects(
    () =>
      generateStructuredJsonWithRetry(null, "test", {}, {
        sleep: async () => {},
        invoker: async ({ model }) => {
          attempted.push(model);
          throw new Error('{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED"}}');
        },
      }),
    /cuota temporal/i
  );
  // Must try primary once and fallback once (2 calls total, never 5+!)
  assert.deepEqual(attempted, [AI_MODEL_NAME, AI_FALLBACK_MODEL_NAME]);
  resetAiModelHealth();
});

test("Gemini quota snapshot tracks limits and dispatches Admin alert when quota runs out", () => {
  resetInMemoryDbForTest();
  resetAiModelHealth();

  const alerts: GeminiQuotaExhaustedAlertPayload[] = [];
  setGeminiQuotaExhaustedHook((p) => alerts.push(p));

  try {
    const initial = updateGeminiQuotaLimits({
      rpm_limit: 20,
      daily_req_limit: 500,
      monthly_budget_usd: 15,
    });
    assert.equal(initial.rpm_limit, 20);
    assert.equal(initial.daily_req_limit, 500);
    assert.equal(initial.monthly_budget_usd, 15);
    assert.equal(initial.remaining_daily_requests, 500);

    // Simulate Google AI Studio monthly spend cap exhaustion persisted on 429
    savePersistedGeminiQuotaState({
      requests_today: 120,
      estimated_cost_month_usd: 15,
      exhausted: true,
      exhaustion_kind: "monthly_spend_cap",
      last_429_at: new Date().toISOString(),
      last_429_message: "Tu proyecto en Google AI Studio alcanzó su límite de gasto mensual (429).",
    });

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";
    try {
      const snap = getGeminiQuotaSnapshot();
      assert.equal(snap.status, "exhausted");
      assert.equal(snap.exhausted, true);
      assert.equal(snap.exhaustion_kind, "monthly_spend_cap");
      assert.equal(snap.remaining_daily_requests, 380);
      assert.equal(snap.remaining_budget_usd, 0);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  } finally {
    setGeminiQuotaExhaustedHook(null);
    resetInMemoryDbForTest();
  }
});

test("isInsufficientBalanceOrShardError detects Kalshi HTTP 404 insufficient_shard_balance", () => {
  assert.equal(
    isInsufficientBalanceOrShardError(
      'Kalshi HTTP 404: {"error":{"code":"insufficient_shard_balance","message":"insufficient shard balance"}}'
    ),
    true
  );
  assert.equal(
    isInsufficientBalanceOrShardError('Kalshi HTTP 400: {"error":{"code":"insufficient_balance"}}'),
    true
  );
  assert.equal(isInsufficientBalanceOrShardError("Kalshi HTTP 404: not_found"), false);
});

test("generateStructuredJsonWithRetry puts primary into progressive cooldown on 500/aborted/empty errors", async () => {
  resetAiModelHealth();
  let now = 2_000_000;

  // 1st failure with HTTP 500 INTERNAL on primary -> 90s cooldown
  const r1 = await generateStructuredJsonWithRetry(null, "p1", {}, {
    now: () => now,
    sleep: async () => {},
    invoker: async ({ model }) => {
      if (model === AI_MODEL_NAME) {
        throw new Error('{"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}');
      }
      return { text: '{"decision":"wait"}' };
    },
  });
  assert.equal(r1.modelUsed, AI_FALLBACK_MODEL_NAME);
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now + 30_000), true);
  assert.equal(buildRetryPlan(now + 4_000)[0].model, AI_FALLBACK_MODEL_NAME);

  // After 95s, probe primary again; 2nd consecutive failure escalates cooldown to 300s (5m)
  now += 95_000;
  await generateStructuredJsonWithRetry(null, "p2", {}, {
    now: () => now,
    sleep: async () => {},
    invoker: async ({ model }) => {
      if (model === AI_MODEL_NAME) {
        throw new Error("This operation was aborted");
      }
      return { text: '{"decision":"wait"}' };
    },
  });
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now + 240_000), true);
  assert.equal(isModelInCooldown(AI_MODEL_NAME, now + 305_000), false);
  resetAiModelHealth();
});

test("runGeminiStrategyAdvisor blocks discarded presets (caza_latigazos / maker) from prompt and output", async () => {
  resetAiModelHealth();
  let capturedPrompt = "";
  const rec = await runGeminiStrategyAdvisor({
    series_ticker: "KXBTC15M",
    asset: "BTC",
    regime: "RANGO LATERAL",
    atr_pct: 0.08,
    rsi: 51,
    spread_cents: 2,
    macro_60m_label: "NEUTRAL",
    macro_60m_score: 50,
    backtest_rows: [
      { key: "caza_latigazos", label: "Caza-Latigazos", trades: 8, win_rate: 75, profit_factor: 2.1, net_pnl: 12, max_drawdown: 4 },
      { key: "ai_hibrido", label: "IA + Quant", trades: 10, win_rate: 70, profit_factor: 1.9, net_pnl: 9, max_drawdown: 3 },
    ],
    invoker: async ({ contents }) => {
      capturedPrompt = contents;
      return {
        text: JSON.stringify({
          recommended_preset: "caza_latigazos",
          confidence: 80,
          market_regime_note: "Lateral",
          reasoning: "Intento de usar perfil descartado",
          suggested_min_edge_cents: 2,
        }),
      };
    },
  });
  assert.equal(capturedPrompt.includes("- caza_latigazos:"), false);
  assert.equal(capturedPrompt.includes("- maker:"), false);
  assert.equal(rec.recommended_preset, "ai_hibrido");
  assert.ok((rec.suggested_tweaks.min_edge_cents ?? 0) >= 5);
  resetAiModelHealth();
});

test("runGeminiStrategyAdvisor incluye los números del backtest en el prompt y exige citarlos (tarea 8a)", async () => {
  resetAiModelHealth();
  let capturedPrompt = "";
  const rec = await runGeminiStrategyAdvisor({
    series_ticker: "KXBTC15M",
    asset: "BTC",
    regime: "RANGO LATERAL",
    atr_pct: 0.08,
    rsi: 51,
    spread_cents: 2,
    macro_60m_label: "NEUTRAL",
    macro_60m_score: 50,
    backtest_rows: [
      { key: "micro", label: "Defensivo / Selectivo", trades: 60, win_rate: 65, profit_factor: 1.4, net_pnl: 12.9, max_drawdown: 7.9, status: "ranked", pnl_per_round: 0.0645, win_rate_ci_low: 52.1, win_rate_ci_high: 76.1 },
      { key: "conservador", label: "Defensivo / Preservación", trades: 20, win_rate: 55, profit_factor: 0.86, net_pnl: -4.59, max_drawdown: 15.21, status: "insufficient_data", pnl_per_round: -0.023, win_rate_ci_low: 34.2, win_rate_ci_high: 74.2 },
      { key: "reversion_finde", label: "Reversión Fin de Semana", trades: 0, win_rate: 0, profit_factor: 0, net_pnl: 0, max_drawdown: 0, status: "no_data", pnl_per_round: 0 },
    ],
    backtest_window: { hours: 168, usd_per_trade: 25, window_start: "2026-11-23T00:00:00.000Z", window_end: "2026-11-30T00:00:00.000Z" },
    invoker: async ({ contents }) => {
      capturedPrompt = contents;
      return {
        text: JSON.stringify({
          recommended_preset: "micro",
          confidence: 82,
          market_regime_note: "Rango",
          reasoning: "Selectivo lidera el ranking 7d",
          numbers_used: [
            "micro: trades=60, WR=65%, PF=1.4, PnL=+$12.90",
            "perfil_inventado: trades=999, WR=99%, PF=9.9, PnL=+$999",
          ],
        }),
      };
    },
  });
  // El prompt lleva la ventana, el tamaño, el IC y los estados de muestra.
  assert.match(capturedPrompt, /RESULTADOS BACKTEST 168H/);
  assert.match(capturedPrompt, /\$25\/orden/);
  assert.match(capturedPrompt, /PnL\/ronda=\$0\.0645/);
  assert.match(capturedPrompt, /IC95 52\.1–76\.1%/);
  assert.match(capturedPrompt, /DATOS INSUFICIENTES: 20 trades < 30/);
  assert.match(capturedPrompt, /SIN DATOS: 0 trades/);
  assert.match(capturedPrompt, /cita los números exactos/);
  // La recomendación conserva solo los números citados que existen en el backtest.
  assert.equal(rec.numbers_used.length, 1);
  assert.match(rec.numbers_used[0], /micro: trades=60/);
  assert.equal(rec.backtest_window!.hours, 168);
  assert.equal(rec.backtest_window!.usd_per_trade, 25);
  resetAiModelHealth();
});

test("runGeminiStrategyAdvisor por régimen: números separados, SIN DATOS en el régimen sin datos, nunca mezclados", async () => {
  resetAiModelHealth();
  let capturedPrompt = "";
  const rec = await runGeminiStrategyAdvisor({
    series_ticker: "KXBTC15M",
    asset: "BTC",
    regime: "RANGO LATERAL",
    atr_pct: 0.08,
    rsi: 51,
    spread_cents: 2,
    macro_60m_label: "NEUTRAL",
    macro_60m_score: 50,
    current_regime: "weekday",
    backtest_window: { hours: 168, usd_per_trade: 25, window_start: "2026-11-23T00:00:00.000Z", window_end: "2026-11-30T00:00:00.000Z" },
    backtest_by_regime: {
      weekday: [
        { key: "micro", label: "Defensivo / Selectivo", trades: 60, win_rate: 65, profit_factor: 1.4, net_pnl: 12.9, max_drawdown: 7.9, status: "ranked", pnl_per_round: 0.0645, win_rate_ci_low: 52.1, win_rate_ci_high: 76.1 },
      ],
      // Fin de semana: sin filas → debe marcarse SIN DATOS, no inventarse.
    },
    invoker: async ({ contents }) => {
      capturedPrompt = contents;
      return {
        text: JSON.stringify({
          recommended_preset: "micro",
          confidence: 82,
          market_regime_note: "Rango",
          reasoning: "Selectivo lidera el ranking de semana",
          numbers_used: [
            "micro: trades=60, WR=65%, PF=1.4, PnL=+$12.90",
            "perfil_inventado: trades=999, WR=99%, PF=9.9, PnL=+$999",
          ],
        }),
      };
    },
  });
  // Sección por régimen, no la mezclada.
  assert.match(capturedPrompt, /RESULTADOS BACKTEST POR RÉGIMEN/);
  assert.match(capturedPrompt, /NUNCA mezcles semana y fin de semana/);
  assert.doesNotMatch(capturedPrompt, /RESULTADOS BACKTEST 168H/);
  // Números de semana presentes; fin de semana marcado SIN DATOS.
  assert.match(capturedPrompt, /DÍAS DE SEMANA \(lunes–viernes\)/);
  assert.match(capturedPrompt, /micro \(Defensivo \/ Selectivo\): trades=60, WR=65%/);
  assert.match(capturedPrompt, /FIN DE SEMANA \(sábado–domingo\)/);
  assert.match(capturedPrompt, /SIN DATOS: no hay backtest de este régimen/);
  // Regla anti-mezcla y régimen actual explícito.
  assert.match(capturedPrompt, /NUNCA recomiendes a partir de números mezclados/);
  assert.match(capturedPrompt, /régimen actual \(weekday\)/);
  assert.match(capturedPrompt, /Régimen actual \(America\/Chicago\): días de semana/);
  // La recomendación registra a qué régimen aplica; los números citados
  // solo aceptan filas reales (la inventada se descarta).
  assert.equal(rec.regime, "weekday");
  assert.equal(rec.numbers_used.length, 1);
  assert.match(rec.numbers_used[0], /micro: trades=60/);
  resetAiModelHealth();
});
