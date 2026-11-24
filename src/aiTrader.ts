import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type { ProbModelResult } from "./probModels.js";

export const AI_MODEL_NAME = "gemini-4-hydrogen";

export interface AiMarketContext {
  ticker: string;
  series_ticker: string;
  asset: string;
  spot_price: number;
  target_price: number | null;
  yes_is_above: boolean | null;
  minutes_left: number;
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
  spread_cents: number;
  ema5: number;
  ema15: number;
  rsi: number;
  atr_pct: number;
  bb_pos: number;
  vwap: number;
  vol_ratio: number;
  chg_3m_pct: number;
  chg_15m_pct: number;
  regime: string;
  macro_60m_label: string;
  macro_60m_score: number;
  prob_models: ProbModelResult;
  recent_candles?: Array<{ close: number; high: number; low: number; volume: number }>;
  open_position?: { side: string; entry_cents: number; contracts: number } | null;
}

export interface AiPrediction {
  ok: boolean;
  model: string;
  ticker: string;
  decision: "yes" | "no" | "wait";
  confidence: number;
  fair_prob_yes: number;
  suggested_contracts_mult: number;
  reasoning: string;
  edge_yes_cents: number;
  edge_no_cents: number;
  generated_at: string;
  cached?: boolean;
  error?: string;
}

const aiCache = new Map<string, { ts: number; prediction: AiPrediction }>();

export function buildMarketPrompt(ctx: AiMarketContext): string {
  const distUsd = ctx.target_price ? ctx.spot_price - ctx.target_price : 0;
  const distPct = ctx.target_price && ctx.target_price > 0 ? (distUsd / ctx.target_price) * 100 : 0;
  const candleTape = (ctx.recent_candles || [])
    .slice(-10)
    .map((c, idx) => `t-${10 - idx}:C=${c.close.toFixed(2)},H=${c.high.toFixed(2)},L=${c.low.toFixed(2)},V=${c.volume.toFixed(2)}`)
    .join(" | ");

  return [
    `Eres un trader cuantitativo experto en contratos binarios de 15 minutos en Kalshi (${ctx.series_ticker} · ${ctx.asset}).`,
    `Regla del contrato: YES paga $1.00 si al vencer en ${ctx.minutes_left.toFixed(2)} min el índice cierra ${
      ctx.yes_is_above === false ? "POR DEBAJO" : "POR ENCIMA"
    } del Strike $${ctx.target_price ?? "N/A"}.`,
    ``,
    `DATOS EN VIVO:`,
    `- Ticker: ${ctx.ticker || ctx.series_ticker}`,
    `- Spot actual: $${ctx.spot_price} | Strike Target: $${ctx.target_price ?? "N/A"} | Distancia: ${distUsd >= 0 ? "+" : ""}${distUsd.toFixed(2)} (${distPct >= 0 ? "+" : ""}${distPct.toFixed(3)}%)`,
    `- Tiempo restante: ${ctx.minutes_left.toFixed(2)} min`,
    `- Libro Kalshi: YES Bid ${ctx.yes_bid ?? "--"}c / Ask ${ctx.yes_ask ?? "--"}c | NO Bid ${ctx.no_bid ?? "--"}c / Ask ${ctx.no_ask ?? "--"}c | Spread ${ctx.spread_cents}c`,
    `- Posición abierta: ${ctx.open_position ? `${ctx.open_position.side.toUpperCase()} x${ctx.open_position.contracts} @ ${ctx.open_position.entry_cents}c` : "Ninguna"}`,
    ``,
    `MODELOS CUANTITATIVOS DE PROBABILIDAD YES (fair_prob_yes):`,
    `- Ensemble Adaptativo: ${(ctx.prob_models.ensemble * 100).toFixed(1)}% (confianza modelos: ${ctx.prob_models.model_confidence}%)`,
    `- Parkinson + Drift: ${(ctx.prob_models.parkinson_drift * 100).toFixed(1)}%`,
    `- Student-t Colas Pesadas: ${(ctx.prob_models.student_t_jumps * 100).toFixed(1)}%`,
    `- Ornstein-Uhlenbeck Reversión: ${(ctx.prob_models.mean_reversion_ou * 100).toFixed(1)}%`,
    `- GBM Clásico: ${(ctx.prob_models.gbm_classic * 100).toFixed(1)}%`,
    `- Probabilidad implícita Kalshi Mid: ${ctx.prob_models.implied_mid_yes != null ? (ctx.prob_models.implied_mid_yes * 100).toFixed(1) + "%" : "N/A"}`,
    ``,
    `INDICADORES TÉCNICOS 1m / 60m:`,
    `- Régimen: ${ctx.regime} | Macro 60m: ${ctx.macro_60m_label} (${ctx.macro_60m_score}%)`,
    `- EMA5=${ctx.ema5} vs EMA15=${ctx.ema15} | VWAP=${ctx.vwap}`,
    `- RSI(14)=${ctx.rsi.toFixed(1)} | BB%=${ctx.bb_pos.toFixed(1)}% | ATR%=${ctx.atr_pct.toFixed(3)}% | Vol=${ctx.vol_ratio.toFixed(2)}x`,
    `- Cambio 3m=${ctx.chg_3m_pct >= 0 ? "+" : ""}${ctx.chg_3m_pct.toFixed(2)}% | Cambio 15m=${ctx.chg_15m_pct >= 0 ? "+" : ""}${ctx.chg_15m_pct.toFixed(2)}%`,
    candleTape ? `- Últimas velas 1m: ${candleTape}` : "",
    ``,
    `CRITERIOS DE DECISIÓN:`,
    `1) Si no hay Target claro, liquidez nula, spread > 8c o la ventaja esperada (+EV tras comisiones) es débil, responde decision="wait".`,
    `2) Elige "yes" o "no" SOLO si tu probabilidad justa estimada supera claramente el Ask de mercado + comisión taker (~1.7c).`,
    `3) Sé estricto y disciplinado: espera si hay señales contradictorias o mercado muerto.`,
    `4) Responde razonamiento conciso en español (máx. 220 caracteres).`,
  ]
    .filter(Boolean)
    .join("\n");
}

function kalshiFeeCentsApprox(priceCents: number | null): number {
  if (!priceCents || priceCents <= 0 || priceCents >= 100) return 0;
  const p = priceCents / 100;
  return Number((7 * p * (1 - p)).toFixed(2));
}

export function validateAiDecision(rawJson: any, ctx: AiMarketContext): Omit<AiPrediction, "ok" | "model" | "generated_at"> {
  const decRaw = String(rawJson?.decision || "wait").trim().toLowerCase();
  let decision: "yes" | "no" | "wait" = decRaw === "yes" || decRaw === "no" ? decRaw : "wait";

  const confRaw = Number(rawJson?.confidence);
  const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(100, Math.round(confRaw))) : 0;

  const probRaw = Number(rawJson?.fair_prob_yes);
  const fairProbYes = Number.isFinite(probRaw)
    ? Math.max(0.01, Math.min(0.99, Number(probRaw.toFixed(4))))
    : ctx.prob_models.ensemble;

  const multRaw = Number(rawJson?.suggested_contracts_mult);
  const suggestedMult = Number.isFinite(multRaw) ? Math.max(0.5, Math.min(1.5, Number(multRaw.toFixed(2)))) : 1.0;

  const fairYesC = fairProbYes * 100;
  const fairNoC = (1 - fairProbYes) * 100;
  const edgeYes = ctx.yes_ask != null ? Number((fairYesC - ctx.yes_ask - kalshiFeeCentsApprox(ctx.yes_ask)).toFixed(1)) : 0;
  const edgeNo = ctx.no_ask != null ? Number((fairNoC - ctx.no_ask - kalshiFeeCentsApprox(ctx.no_ask)).toFixed(1)) : 0;

  let reasoning = String(rawJson?.reasoning || "").trim();
  if (!reasoning) {
    reasoning = "Análisis Gemini completado sin detalle adicional.";
  }

  // Enforce objective safety guardrails if target is missing
  if (!ctx.target_price || ctx.target_price <= 0 || ctx.yes_is_above === null) {
    decision = "wait";
    reasoning = `Sin target verificable en ${ctx.ticker || ctx.series_ticker}; AI mantiene espera.`;
  }

  return {
    ticker: ctx.ticker,
    decision,
    confidence,
    fair_prob_yes: fairProbYes,
    suggested_contracts_mult: suggestedMult,
    reasoning: reasoning.slice(0, 280),
    edge_yes_cents: edgeYes,
    edge_no_cents: edgeNo,
  };
}

export function clearAiCache(tickerPrefix?: string): void {
  if (!tickerPrefix) {
    aiCache.clear();
    return;
  }
  for (const key of aiCache.keys()) {
    if (key.includes(tickerPrefix)) aiCache.delete(key);
  }
}

export function formatGeminiErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "Error desconocido");
  const trimmed = raw.trim();
  if (!trimmed) return "Error desconocido en Gemini.";
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart));
      const inner = parsed?.error || parsed;
      const code = inner?.code ? String(inner.code) : "";
      const status = inner?.status ? String(inner.status) : "";
      const msg = inner?.message ? String(inner.message) : "";
      if (msg) {
        const tag = [code, status].filter(Boolean).join(" ");
        return tag ? `Gemini (${tag}): ${msg}` : `Gemini: ${msg}`;
      }
    } catch {
      // fallback to raw message below
    }
  }
  return trimmed;
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("unavailable") ||
    msg.includes("resource_exhausted") ||
    msg.includes("high demand") ||
    msg.includes("overloaded")
  );
}

export async function runGeminiMarketPrediction(
  ctx: AiMarketContext,
  opts: { cacheTtlMs?: number; forceRefresh?: boolean } = {}
): Promise<AiPrediction> {
  const ttlMs = opts.cacheTtlMs ?? 18_000;
  const cacheKey = `${ctx.series_ticker}::${ctx.ticker}::${ctx.yes_ask ?? "-"}::${ctx.no_ask ?? "-"}`;

  if (!opts.forceRefresh) {
    const cached = aiCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return { ...cached.prediction, cached: true };
    }
  }

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en el entorno del servidor.");
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });

  const prompt = buildMarketPrompt(ctx);

  let response: any;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await ai.models.generateContent({
        model: AI_MODEL_NAME,
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              decision: {
                type: Type.STRING,
                description: "Trading decision: yes, no, or wait",
              },
              confidence: {
                type: Type.NUMBER,
                description: "Confidence score from 0 to 100",
              },
              fair_prob_yes: {
                type: Type.NUMBER,
                description: "Estimated probability between 0.01 and 0.99 that YES settles winning",
              },
              suggested_contracts_mult: {
                type: Type.NUMBER,
                description: "Position sizing multiplier between 0.5 and 1.5",
              },
              reasoning: {
                type: Type.STRING,
                description: "Short tactical explanation in Spanish under 220 chars",
              },
            },
            required: ["decision", "confidence", "fair_prob_yes", "suggested_contracts_mult", "reasoning"],
          },
        },
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isTransientGeminiError(err)) {
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      throw new Error(formatGeminiErrorMessage(err));
    }
  }

  if (lastErr) {
    throw new Error(formatGeminiErrorMessage(lastErr));
  }

  const rawText = (response?.text || "").trim();
  if (!rawText) {
    throw new Error("El modelo Gemini devolvió una respuesta vacía.");
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Gemini devolvió un formato JSON inválido.");
  }

  const validated = validateAiDecision(parsed, ctx);
  const result: AiPrediction = {
    ok: true,
    model: AI_MODEL_NAME,
    ...validated,
    generated_at: new Date().toISOString(),
    cached: false,
  };

  aiCache.set(cacheKey, { ts: Date.now(), prediction: result });
  if (aiCache.size > 50) {
    const oldestKey = aiCache.keys().next().value;
    if (oldestKey) aiCache.delete(oldestKey);
  }
  return result;
}
