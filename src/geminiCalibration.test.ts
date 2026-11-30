import test from "node:test";
import assert from "node:assert/strict";
import {
  recordGeminiRecommendation,
  recordGeminiOutcome,
  geminiHitRate,
  geminiConfidenceLabel,
  getLastGeminiRecommendation,
  getGeminiAdvisorState,
  clearGeminiRecords,
  MIN_GEMINI_SAMPLE,
} from "./geminiCalibration.js";

function rec(preset = "automata_15m", confidence = 85) {
  return recordGeminiRecommendation({
    recommended_preset: preset,
    preset_label: preset,
    confidence,
    market_regime_note: "Rango lateral",
    reasoning: "Test",
    numbers_used: [`${preset}: trades=20, WR=50%, PF=0.65, PnL=-$10.69`],
    backtest_window: { hours: 168, usd_per_trade: 25, window_start: "2026-11-23T00:00:00.000Z", window_end: "2026-11-30T00:00:00.000Z" },
  });
}

test("confianza sin calibrar hasta 20 recomendaciones medidas", () => {
  clearGeminiRecords();
  assert.equal(MIN_GEMINI_SAMPLE, 20);
  const uncal = geminiConfidenceLabel(85, 0);
  assert.equal(uncal.calibrated, false);
  assert.match(uncal.text, /sin calibrar/);
  assert.match(uncal.text, /NO es una probabilidad/);
  const cal = geminiConfidenceLabel(85, 20);
  assert.equal(cal.calibrated, true);
  assert.match(cal.text, /calibrado/);
});

test("se registra cada cambio de recomendación de Gemini", () => {
  clearGeminiRecords();
  const first = rec("automata_15m");
  assert.equal(first.changed, false);
  assert.equal(first.previous_preset, null);
  // El cambio verificado del 30-nov: Autómata → Selectivo en ~20 minutos.
  const second = rec("micro");
  assert.equal(second.changed, true);
  assert.equal(second.previous_preset, "automata_15m");
  const third = rec("micro");
  assert.equal(third.changed, false);
  assert.equal(getLastGeminiRecommendation()!.recommended_preset, "micro");
});

test("tasa de acierto medida: recomendado vs activo en la ventana posterior", () => {
  clearGeminiRecords();
  const a = rec("micro").record;
  const b = rec("conservador").record;
  recordGeminiOutcome(a.id, {
    active_preset_at_recommendation: "conservador",
    pnl_recommended_per_round: 0.08,
    pnl_active_per_round: 0.05,
  });
  recordGeminiOutcome(b.id, {
    active_preset_at_recommendation: "conservador",
    pnl_recommended_per_round: 0.01,
    pnl_active_per_round: 0.05,
  });
  const hr = geminiHitRate();
  assert.equal(hr.evaluated, 2);
  assert.equal(hr.hits, 1);
  assert.equal(hr.rate, 0.5);
  assert.equal(hr.measured, false); // hacen falta 20
  const state = getGeminiAdvisorState();
  assert.equal(state.total_recorded, 2);
  assert.equal(state.last!.recommended_preset, "conservador");
});
