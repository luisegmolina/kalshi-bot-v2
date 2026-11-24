import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMarketPrompt,
  clearAiCache,
  formatGeminiErrorMessage,
  runGeminiMarketPrediction,
  validateAiDecision,
  type AiMarketContext,
} from "./aiTrader.js";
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
  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await assert.rejects(() => runGeminiMarketPrediction(makeSampleCtx(), { forceRefresh: true }), /GEMINI_API_KEY/);
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  }
});

test("formatGeminiErrorMessage formats 503 high-demand spikes and generic JSON error payloads cleanly", () => {
  const highDemand = new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
  );
  assert.ok(formatGeminiErrorMessage(highDemand).includes("alta demanda temporal (503)"));

  const invalidArg = new Error(
    '{"error":{"code":400,"message":"Invalid schema argument.","status":"INVALID_ARGUMENT"}}'
  );
  assert.equal(formatGeminiErrorMessage(invalidArg), "Gemini (400 INVALID_ARGUMENT): Invalid schema argument.");
});
