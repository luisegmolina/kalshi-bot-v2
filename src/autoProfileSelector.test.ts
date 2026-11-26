import test from "node:test";
import assert from "node:assert/strict";
import {
  detectActivePresetKey,
  extractAdaptivePresetPatch,
  selectBestProfileForMarket,
} from "./autoProfileSelector.js";

test("selects ganar_ronda in strong 60m trend with tight spread when AI key is unavailable", () => {
  const res = selectBestProfileForMarket({
    regime: "TENDENCIA ALCISTA",
    macro_60m_score: 85,
    atr_pct: 0.14,
    spread_cents: 2,
    rsi: 58,
    bb_pos: 62,
    vol_ratio: 1.2,
    minutes_left: 8.0,
    ai_available: false,
  });
  assert.equal(res.recommended_key, "ganar_ronda");
  assert.ok(res.confidence >= 65);
  assert.equal(res.top_candidates.length, 3);
});

test("boosts ai_hibrido when Gemini AI is available in clean trend", () => {
  const res = selectBestProfileForMarket({
    regime: "TENDENCIA ALCISTA",
    macro_60m_score: 2,
    atr_pct: 0.13,
    spread_cents: 2,
    rsi: 55,
    bb_pos: 58,
    vol_ratio: 1.1,
    minutes_left: 7.5,
    ai_available: true,
  });
  assert.equal(res.recommended_key, "ai_hibrido");
  assert.ok(res.confidence >= 62);
});

test("selects maker when Kalshi spread is wide (4-7c) to save 75% in fees", () => {
  const res = selectBestProfileForMarket({
    regime: "NEUTRAL",
    macro_60m_score: 0,
    atr_pct: 0.14,
    spread_cents: 6,
    rsi: 51,
    bb_pos: 50,
    vol_ratio: 1.0,
    minutes_left: 8.5,
    ai_available: false,
  });
  assert.equal(res.recommended_key, "maker");
  assert.ok(res.market_condition_es.includes("Spread Amplio"));
});

test("selects caza_latigazos in ranging market with extreme RSI/Bollinger", () => {
  const res = selectBestProfileForMarket({
    regime: "RANGO",
    macro_60m_score: 0,
    atr_pct: 0.24,
    spread_cents: 3,
    rsi: 24,
    bb_pos: 8,
    vol_ratio: 1.6,
    minutes_left: 7.0,
    ai_available: false,
  });
  assert.equal(res.recommended_key, "caza_latigazos");
  assert.ok(res.confidence >= 68);
});

test("selects conservador during extreme volatility or illiquid spread", () => {
  const resVol = selectBestProfileForMarket({
    regime: "TENDENCIA BAJISTA",
    macro_60m_score: -1,
    atr_pct: 0.52,
    spread_cents: 3,
    rsi: 42,
    bb_pos: 35,
    vol_ratio: 2.1,
    minutes_left: 6.5,
    ai_available: false,
  });
  assert.equal(resVol.recommended_key, "conservador");

  const resSpread = selectBestProfileForMarket({
    regime: "NEUTRAL",
    macro_60m_score: 0,
    atr_pct: 0.15,
    spread_cents: 9,
    rsi: 50,
    bb_pos: 50,
    vol_ratio: 1.0,
    minutes_left: 7.0,
    ai_available: false,
  });
  assert.equal(resSpread.recommended_key, "conservador");
});

test("selects endgame_safe in final closing window with strong favorite & strike cushion", () => {
  const res = selectBestProfileForMarket({
    regime: "TENDENCIA ALCISTA",
    macro_60m_score: 1,
    atr_pct: 0.11,
    spread_cents: 2,
    rsi: 61,
    bb_pos: 70,
    vol_ratio: 1.0,
    minutes_left: 1.1,
    yes_ask: 90,
    no_ask: 12,
    dist_atr_ratio: 2.4,
    ai_available: false,
  });
  assert.equal(res.recommended_key, "endgame_safe");
  assert.ok(res.confidence >= 70);
});

test("selects micro for very small account balances (<$20)", () => {
  const res = selectBestProfileForMarket({
    regime: "NEUTRAL",
    macro_60m_score: 0,
    atr_pct: 0.12,
    spread_cents: 2,
    rsi: 50,
    bb_pos: 50,
    minutes_left: 8.0,
    balance_usd: 14.5,
    ai_available: false,
  });
  assert.equal(res.recommended_key, "micro");
});

test("extractAdaptivePresetPatch never overwrites credentials, mode, daily spend caps, or ntfy_topic", () => {
  const patch = extractAdaptivePresetPatch("maker");
  assert.equal(patch.strategy_mode, "pro_context");
  assert.equal(patch.maker_entry, 1);
  assert.equal((patch as any).api_key_id, undefined);
  assert.equal((patch as any).private_key_pem, undefined);
  assert.equal((patch as any).mode, undefined);
  assert.equal((patch as any).series_ticker, undefined);
  assert.equal((patch as any).contracts_per_trade, undefined);
  assert.equal((patch as any).max_daily_spend_usd, undefined);
  assert.equal((patch as any).max_daily_loss_usd, undefined);
  assert.equal((patch as any).ntfy_topic, undefined);
  assert.equal((patch as any).auto_select_profile, undefined);
});

test("detectActivePresetKey accurately identifies active profiles", () => {
  assert.equal(detectActivePresetKey({ strategy_mode: "ai_quant_hybrid", prob_model: "ensemble" }), "ai_hibrido");
  assert.equal(detectActivePresetKey({ strategy_mode: "round_winner", prob_model: "ensemble" }), "ganar_ronda");
  assert.equal(detectActivePresetKey({ strategy_mode: "pro_context", prob_model: "student_t_jumps", maker_entry: 1 }), "maker");
  assert.equal(detectActivePresetKey({ strategy_mode: "pro_context", prob_model: "student_t_jumps", maker_entry: 0, kelly_fraction: 0.18, max_spread_cents: 4 }), "conservador");
  assert.equal(detectActivePresetKey({ strategy_mode: "chop_reversion", prob_model: "student_t_jumps" }), "caza_latigazos");
});

test("interprets unsigned positive macro_60m_score with BAJISTA label as bearish (-100%)", () => {
  const res = selectBestProfileForMarket({
    regime: "RANGO LATERAL",
    macro_60m_score: 100,
    macro_60m_label: "BAJISTA",
    atr_pct: 0.105,
    spread_cents: 0,
    rsi: 46.3,
    bb_pos: 37,
    vol_ratio: 0.8,
    minutes_left: 6.5,
    yes_ask: 52,
    no_ask: 48,
    ai_available: true,
    balance_usd: 150,
  });
  assert.equal(res.metrics.macro_60m_score, -100);
  assert.equal(res.market_condition_es, "Rango con Sesgo Bajista 60m");
  assert.equal(res.market_condition_en, "Range with 60m Bearish Bias");
});

test("excludeDiscarded prevents Auto-Profile from selecting maker or caza_latigazos", () => {
  const wideSpreadSnap = {
    regime: "NEUTRAL",
    macro_60m_score: 10,
    atr_pct: 0.14,
    spread_cents: 6,
    rsi: 50,
    bb_pos: 50,
    vol_ratio: 1.0,
    minutes_left: 9.0,
    ai_available: true,
    balance_usd: 5000,
  };
  const resWide = selectBestProfileForMarket(wideSpreadSnap, { excludeDiscarded: true });
  assert.notEqual(resWide.recommended_key, "maker");
  assert.notEqual(resWide.recommended_key, "caza_latigazos");
  assert.equal(
    resWide.top_candidates.some((c) => c.key === "maker" || c.key === "caza_latigazos"),
    false
  );

  const chopExtremeSnap = {
    regime: "RANGO LATERAL",
    macro_60m_score: 0,
    atr_pct: 0.22,
    spread_cents: 2,
    rsi: 22,
    bb_pos: 5,
    vol_ratio: 1.5,
    minutes_left: 8.0,
    ai_available: true,
    balance_usd: 250,
  };
  const resChop = selectBestProfileForMarket(chopExtremeSnap, { excludeDiscarded: true });
  assert.notEqual(resChop.recommended_key, "caza_latigazos");
  assert.notEqual(resChop.recommended_key, "maker");

  // When Gemini AI is available in ranging market without RSI/BB extremes, keep ai_hibrido active instead of dropping AI veto
  const rangeWithAi = selectBestProfileForMarket(
    {
      regime: "RANGO LATERAL",
      macro_60m_score: 0,
      atr_pct: 0.09,
      spread_cents: 2,
      rsi: 49,
      bb_pos: 48,
      vol_ratio: 1.0,
      minutes_left: 10.0,
      ai_available: true,
      balance_usd: 400,
    },
    { excludeDiscarded: true }
  );
  assert.equal(rangeWithAi.recommended_key, "ai_hibrido");

  // In ultra-low volatility ("Volatilidad Muy Baja (Calma)"), keep ai_hibrido active instead of switching to automata_15m (#1808)
  const calmWithAi = selectBestProfileForMarket(
    {
      regime: "NEUTRAL",
      macro_60m_score: 5,
      atr_pct: 0.032,
      spread_cents: 2,
      rsi: 50,
      bb_pos: 50,
      vol_ratio: 0.8,
      minutes_left: 13.5,
      ai_available: true,
      balance_usd: 400,
    },
    { excludeDiscarded: true }
  );
  assert.equal(calmWithAi.recommended_key, "ai_hibrido");
  assert.notEqual(calmWithAi.recommended_key, "automata_15m");
});
