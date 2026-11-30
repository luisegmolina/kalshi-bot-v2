/**
 * geminiCalibration.ts — Parte 1, tarea 8 (b/c/d) y 11.
 *
 * Gemini es ASESORÍA REGISTRADA, sin autoridad para cambiar el perfil.
 * Cada recomendación queda registrada con su resultado real, y su tasa de
 * acierto se mide. Mientras no tenga tasa de acierto medida sobre al menos
 * 20 recomendaciones, la interfaz muestra su confianza como PUNTAJE SIN
 * CALIBRAR, no como probabilidad.
 *
 * Persistencia: listas en memoria (máx. 200 registros). NO se crea tabla en
 * database.ts (lo gestiona otro agente en paralelo); si hace falta
 * persistencia durable, queda como pendiente documentado. Los cambios de
 * recomendación sí se escriben en el audit log existente vía recordAudit
 * desde server.ts.
 */

import type { Regime } from "./regime.js";

export const MIN_GEMINI_SAMPLE = 20;

export interface GeminiBacktestWindow {
  hours: number;
  usd_per_trade: number;
  window_start: string | null;
  window_end: string | null;
}

export interface GeminiRecommendationRecord {
  id: number;
  ts: string;
  recommended_preset: string;
  preset_label: string;
  /** Puntaje 50–95 declarado por el modelo. NO es una probabilidad. */
  confidence: number;
  /** true solo cuando hay tasa de acierto medida con n >= 20. */
  confidence_calibrated: boolean;
  market_regime_note: string;
  reasoning: string;
  /** Números del backtest que Gemini citó para justificar su recomendación. */
  numbers_used: string[];
  backtest_window: GeminiBacktestWindow | null;
  /**
   * Régimen (America/Chicago) al que aplica la recomendación: una
   * recomendación de semana no se evalúa contra resultados de fin de
   * semana ni viceversa.
   */
  regime: Regime | null;
  /** Resultado real, medido después (PnL posterior del recomendado vs el activo). */
  outcome: {
    evaluated_at: string;
    active_preset_at_recommendation: string;
    pnl_recommended_per_round: number | null;
    pnl_active_per_round: number | null;
    /** true si el recomendado superó al activo en la ventana posterior. */
    recommended_beat_active: boolean | null;
    note: string;
  } | null;
}

const MAX_RECORDS = 200;
let nextId = 1;
const records: GeminiRecommendationRecord[] = [];

/** Etiqueta de confianza para la UI: sin calibrar hasta n >= 20 medidos. */
export function geminiConfidenceLabel(
  confidence: number,
  evaluatedCount: number
): { text: string; calibrated: boolean } {
  if (evaluatedCount >= MIN_GEMINI_SAMPLE) {
    return { text: `${confidence}% (calibrado, n=${evaluatedCount})`, calibrated: true };
  }
  return {
    text: `${confidence} (puntaje sin calibrar — NO es una probabilidad; n=${evaluatedCount}/${MIN_GEMINI_SAMPLE})`,
    calibrated: false,
  };
}

/**
 * Registra una recomendación. Detecta si Gemini CAMBIÓ de recomendación
 * respecto a la anterior (el 30-nov cambió de Autómata a Selectivo en
 * 20 minutos sin que quedara constancia).
 */
export function recordGeminiRecommendation(input: {
  recommended_preset: string;
  preset_label: string;
  confidence: number;
  market_regime_note: string;
  reasoning: string;
  numbers_used: string[];
  backtest_window: GeminiBacktestWindow | null;
  regime?: Regime | null;
}): { record: GeminiRecommendationRecord; changed: boolean; previous_preset: string | null } {
  const prev = records.length > 0 ? records[records.length - 1] : null;
  const evaluated = records.filter((r) => r.outcome !== null).length;
  const record: GeminiRecommendationRecord = {
    id: nextId++,
    ts: new Date().toISOString(),
    recommended_preset: input.recommended_preset,
    preset_label: input.preset_label,
    confidence: Math.max(50, Math.min(95, Math.round(Number(input.confidence || 72)))),
    confidence_calibrated: evaluated >= MIN_GEMINI_SAMPLE,
    market_regime_note: input.market_regime_note,
    reasoning: input.reasoning,
    numbers_used: [...input.numbers_used],
    backtest_window: input.backtest_window,
    regime: input.regime ?? null,
    outcome: null,
  };
  records.push(record);
  if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
  const changed = prev !== null && prev.recommended_preset !== record.recommended_preset;
  return { record, changed, previous_preset: prev ? prev.recommended_preset : null };
}

/** Registra el resultado real posterior de una recomendación. */
export function recordGeminiOutcome(
  id: number,
  outcome: {
    active_preset_at_recommendation: string;
    pnl_recommended_per_round: number | null;
    pnl_active_per_round: number | null;
    note?: string;
  }
): GeminiRecommendationRecord | null {
  const rec = records.find((r) => r.id === id);
  if (!rec) return null;
  const beat =
    outcome.pnl_recommended_per_round !== null && outcome.pnl_active_per_round !== null
      ? outcome.pnl_recommended_per_round > outcome.pnl_active_per_round
      : null;
  rec.outcome = {
    evaluated_at: new Date().toISOString(),
    active_preset_at_recommendation: outcome.active_preset_at_recommendation,
    pnl_recommended_per_round: outcome.pnl_recommended_per_round,
    pnl_active_per_round: outcome.pnl_active_per_round,
    recommended_beat_active: beat,
    note: outcome.note || "",
  };
  return rec;
}

/** Tasa de acierto medida: recomendado superó al activo en la ventana posterior. */
export function geminiHitRate(): {
  evaluated: number;
  hits: number;
  rate: number | null;
  measured: boolean;
} {
  const evaluatedRecs = records.filter((r) => r.outcome && r.outcome.recommended_beat_active !== null);
  const hits = evaluatedRecs.filter((r) => r.outcome!.recommended_beat_active === true).length;
  return {
    evaluated: evaluatedRecs.length,
    hits,
    rate: evaluatedRecs.length > 0 ? Number((hits / evaluatedRecs.length).toFixed(3)) : null,
    measured: evaluatedRecs.length >= MIN_GEMINI_SAMPLE,
  };
}

export function getLastGeminiRecommendation(): GeminiRecommendationRecord | null {
  return records.length > 0 ? records[records.length - 1] : null;
}

export function getGeminiRecommendationHistory(limit = 20): GeminiRecommendationRecord[] {
  return [...records].slice(-limit).reverse();
}

/** Estado único que leen las dos pantallas de Gemini (tarea 8e). */
export function getGeminiAdvisorState(): {
  last: GeminiRecommendationRecord | null;
  history: GeminiRecommendationRecord[];
  hit_rate: ReturnType<typeof geminiHitRate>;
  total_recorded: number;
} {
  return {
    last: getLastGeminiRecommendation(),
    history: getGeminiRecommendationHistory(10),
    hit_rate: geminiHitRate(),
    total_recorded: records.length,
  };
}

export function clearGeminiRecords(): void {
  records.length = 0;
  nextId = 1;
}
