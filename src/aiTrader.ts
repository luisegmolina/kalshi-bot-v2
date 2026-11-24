import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type { ProbModelResult } from "./probModels.js";
import { PRESETS_CFG } from "./presets.js";

export const AI_MODEL_NAME = "gemini-4-hydrogen";
export const AI_FALLBACK_MODEL_NAME = "gemini-3.1-flash-lite";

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
  quant_candidate?: {
    side: "yes" | "no";
    edge_cents: number;
    confluence_score: number;
    source: string;
  } | null;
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
  recommended_tp_cents: number;
  recommended_sl_cents: number;
  risk_flags: string[];
  reasoning: string;
  edge_yes_cents: number;
  edge_no_cents: number;
  generated_at: string;
  latency_ms?: number;
  cached?: boolean;
  error?: string;
}

export interface AiStrategyRecommendation {
  ok: boolean;
  model: string;
  recommended_preset: string;
  preset_label: string;
  confidence: number;
  market_regime_note: string;
  reasoning: string;
  suggested_tweaks: {
    min_edge_cents?: number;
    tp_cents?: number;
    sl_cents?: number;
    maker_entry?: number;
  };
  generated_at: string;
}

const aiCache = new Map<string, { ts: number; prediction: AiPrediction }>();
const advisorCache = new Map<string, { ts: number; recommendation: AiStrategyRecommendation }>();

function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en el entorno del servidor.");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

export function buildMarketPrompt(ctx: AiMarketContext): string {
  const distUsd = ctx.target_price ? ctx.spot_price - ctx.target_price : 0;
  const distPct = ctx.target_price && ctx.target_price > 0 ? (distUsd / ctx.target_price) * 100 : 0;
  const candleTape = (ctx.recent_candles || [])
    .slice(-10)
    .map((c, idx) => `t-${10 - idx}:C=${c.close.toFixed(2)},H=${c.high.toFixed(2)},L=${c.low.toFixed(2)},V=${c.volume.toFixed(2)}`)
    .join(" | ");

  const quantLine = ctx.quant_candidate
    ? `- Señal candidata Quant (${ctx.quant_candidate.source}): ${ctx.quant_candidate.side.toUpperCase()} | Edge +${ctx.quant_candidate.edge_cents.toFixed(1)}c | Confluencia ${ctx.quant_candidate.confluence_score}/5`
    : "";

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
    quantLine,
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
    `1) Si no hay Target claro, liquidez nula, spread > 7c o la ventaja esperada (+EV tras comisiones) es débil, responde decision="wait".`,
    `2) Elige "yes" o "no" SOLO si tu probabilidad justa estimada supera claramente el Ask de mercado + comisión taker (~1.7c) y no estás comprando un pico agotado.`,
    `3) Recomienda TP Maker óptimo (10–25c, o 0 si conviene liquidar al vencimiento) y SL óptimo (14–24c para evitar whipsaw, o 0 en cierre).`,
    `4) Incluye 1–3 etiquetas cortas en risk_flags (máx 4 palabras cada una) y un razonamiento conciso en español (máx. 220 caracteres).`,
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

  const tpRaw = Number(rawJson?.recommended_tp_cents);
  const recommendedTp = Number.isFinite(tpRaw) ? Math.max(0, Math.min(40, Math.round(tpRaw))) : 16;

  const slRaw = Number(rawJson?.recommended_sl_cents);
  const recommendedSl = Number.isFinite(slRaw) ? Math.max(0, Math.min(40, Math.round(slRaw))) : 18;

  const riskFlags = Array.isArray(rawJson?.risk_flags)
    ? rawJson.risk_flags
        .map((x: any) => String(x || "").trim().slice(0, 40))
        .filter(Boolean)
        .slice(0, 3)
    : [];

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
    recommended_tp_cents: recommendedTp,
    recommended_sl_cents: recommendedSl,
    risk_flags: riskFlags,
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
        const low = `${code} ${status} ${msg}`.toLowerCase();
        if (low.includes("503") || low.includes("unavailable") || low.includes("high demand") || low.includes("overloaded")) {
          return "Gemini está con alta demanda temporal (503). Reintenta en unos segundos.";
        }
        if (low.includes("429") || low.includes("resource_exhausted")) {
          return "Límite de cuota temporal alcanzado en Gemini (429). Espera unos segundos o revisa tu plan de API.";
        }
        const tag = [code, status].filter(Boolean).join(" ");
        return tag ? `Gemini (${tag}): ${msg}` : `Gemini: ${msg}`;
      }
    } catch {
      // fallback to raw message below
    }
  }
  const lowRaw = trimmed.toLowerCase();
  if (lowRaw.includes("503") && (lowRaw.includes("high demand") || lowRaw.includes("unavailable") || lowRaw.includes("overloaded"))) {
    return "Gemini está con alta demanda temporal (503). Reintenta en unos segundos.";
  }
  return trimmed;
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("500") ||
    msg.includes("unavailable") ||
    msg.includes("resource_exhausted") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("internal") ||
    msg.includes("timed out") ||
    msg.includes("fetch failed")
  );
}

async function generateStructuredJsonWithRetry(
  ai: GoogleGenAI,
  prompt: string,
  responseSchema: Record<string, any>
): Promise<{ text: string; modelUsed: string }> {
  const plan: Array<{ model: string; delayBeforeMs: number }> = [
    { model: AI_MODEL_NAME, delayBeforeMs: 0 },
    { model: AI_MODEL_NAME, delayBeforeMs: 700 },
    { model: AI_FALLBACK_MODEL_NAME, delayBeforeMs: 250 },
    { model: AI_FALLBACK_MODEL_NAME, delayBeforeMs: 800 },
  ];

  let lastErr: unknown = null;
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (step.delayBeforeMs > 0) {
      await new Promise((r) => setTimeout(r, step.delayBeforeMs));
    }
    try {
      const response = await ai.models.generateContent({
        model: step.model,
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema,
        },
      });
      const text = (response?.text || "").trim();
      if (!text) {
        throw new Error("El modelo Gemini devolvió una respuesta vacía.");
      }
      return { text, modelUsed: step.model };
    } catch (err) {
      lastErr = err;
      const transient = isTransientGeminiError(err);
      const isModelNotFound = (err instanceof Error ? err.message : String(err || "")).toLowerCase().includes("not_found");
      if (!transient && !isModelNotFound) {
        throw new Error(formatGeminiErrorMessage(err));
      }
      // If primary model is missing or overloaded, skip extra primary retries and jump straight to fallback on 404
      if (isModelNotFound && step.model === AI_MODEL_NAME && i === 0) {
        i = 1;
      }
    }
  }
  throw new Error(formatGeminiErrorMessage(lastErr));
}

export async function runGeminiMarketPrediction(
  ctx: AiMarketContext,
  opts: { cacheTtlMs?: number; forceRefresh?: boolean } = {}
): Promise<AiPrediction> {
  const ttlMs = opts.cacheTtlMs ?? 18_000;
  const cacheKey = `${ctx.series_ticker}::${ctx.ticker}::${ctx.yes_ask ?? "-"}::${ctx.no_ask ?? "-"}::${ctx.quant_candidate?.side ?? "-"}`;

  if (!opts.forceRefresh) {
    const cached = aiCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return { ...cached.prediction, cached: true };
    }
  }

  const ai = getGeminiClient();
  const prompt = buildMarketPrompt(ctx);
  const t0 = Date.now();

  const { text: rawText, modelUsed } = await generateStructuredJsonWithRetry(ai, prompt, {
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
      recommended_tp_cents: {
        type: Type.NUMBER,
        description: "Recommended Maker take-profit in cents (0 for settlement hold, or 10-25)",
      },
      recommended_sl_cents: {
        type: Type.NUMBER,
        description: "Recommended stop-loss in cents (0 for settlement hold, or 14-24)",
      },
      risk_flags: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "1 to 3 concise tactical risk tags in Spanish",
      },
      reasoning: {
        type: Type.STRING,
        description: "Short tactical explanation in Spanish under 220 chars",
      },
    },
    required: ["decision", "confidence", "fair_prob_yes", "suggested_contracts_mult", "reasoning"],
  });

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Gemini devolvió un formato JSON inválido.");
  }

  const validated = validateAiDecision(parsed, ctx);
  const result: AiPrediction = {
    ok: true,
    model: modelUsed,
    ...validated,
    latency_ms: Date.now() - t0,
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

export async function runGeminiStrategyAdvisor(params: {
  series_ticker: string;
  asset: string;
  regime: string;
  atr_pct: number;
  rsi: number;
  spread_cents: number;
  macro_60m_label: string;
  macro_60m_score: number;
  backtest_rows?: Array<{
    key: string;
    label: string;
    trades: number;
    win_rate: number;
    profit_factor: number;
    net_pnl: number;
    max_drawdown: number;
  }>;
}): Promise<AiStrategyRecommendation> {
  const advKey = `${params.series_ticker}::${params.regime}::${params.spread_cents}::${params.backtest_rows?.length ?? 0}`;
  const cachedAdv = advisorCache.get(advKey);
  if (cachedAdv && Date.now() - cachedAdv.ts < 20_000) {
    return cachedAdv.recommendation;
  }

  const ai = getGeminiClient();
  const availableKeys = Object.keys(PRESETS_CFG);
  const presetCatalog = availableKeys
    .map((k) => {
      const p = PRESETS_CFG[k];
      return `- ${k}: ${p.label} | strat=${p.strategy_mode} | prob=${p.prob_model} | edge>=${p.min_edge_cents}c | TP=${p.tp_cents}c SL=${p.sl_cents}c | maker=${p.maker_entry}`;
    })
    .join("\n");

  const btSummary = (params.backtest_rows || [])
    .slice(0, 10)
    .map(
      (r) =>
        `- ${r.key} (${r.label}): trades=${r.trades}, WR=${r.win_rate}%, PF=${r.profit_factor}, PnL=${r.net_pnl >= 0 ? "+" : ""}$${r.net_pnl.toFixed(2)}, DD=$${r.max_drawdown.toFixed(2)}`
    )
    .join("\n");

  const prompt = [
    `Eres un gestor cuantitativo seleccionando el mejor perfil de bot automático para Kalshi 15m (${params.series_ticker} · ${params.asset}).`,
    `CONDICIONES ACTUALES EN VIVO:`,
    `- Régimen: ${params.regime} | Macro 60m: ${params.macro_60m_label} (${params.macro_60m_score}%)`,
    `- ATR 1m: ${params.atr_pct.toFixed(3)}% | RSI(14): ${params.rsi.toFixed(1)} | Spread actual: ${params.spread_cents}c`,
    btSummary ? `\nRESULTADOS BACKTEST 24H RECIENTE:\n${btSummary}` : "",
    `\nPERFILES DISPONIBLES (elige EXACTAMENTE una clave de esta lista):\n${presetCatalog}`,
    `\nDevuelve el mejor perfil para maximizar expectativa neta con drawdown controlado y explica brevemente en español.`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text: rawText, modelUsed } = await generateStructuredJsonWithRetry(ai, prompt, {
    type: Type.OBJECT,
    properties: {
      recommended_preset: { type: Type.STRING, description: "One exact preset key from the catalog" },
      confidence: { type: Type.NUMBER, description: "Confidence 50-95" },
      market_regime_note: { type: Type.STRING, description: "Short regime summary under 80 chars" },
      reasoning: { type: Type.STRING, description: "Concise rationale in Spanish under 240 chars" },
      suggested_min_edge_cents: { type: Type.NUMBER },
      suggested_tp_cents: { type: Type.NUMBER },
      suggested_sl_cents: { type: Type.NUMBER },
      suggested_maker_entry: { type: Type.NUMBER },
    },
    required: ["recommended_preset", "confidence", "market_regime_note", "reasoning"],
  });

  let parsed: any;
  try {
    parsed = JSON.parse(rawText || "{}");
  } catch {
    throw new Error("Gemini devolvió un formato JSON inválido en el asesor de estrategia.");
  }
  const rawKey = String(parsed.recommended_preset || "ai_hibrido").trim();
  const chosenKey = PRESETS_CFG[rawKey] ? rawKey : "ai_hibrido";
  const presetObj = PRESETS_CFG[chosenKey];

  const recommendation: AiStrategyRecommendation = {
    ok: true,
    model: modelUsed,
    recommended_preset: chosenKey,
    preset_label: presetObj.label,
    confidence: Math.max(50, Math.min(95, Math.round(Number(parsed.confidence || 72)))),
    market_regime_note: String(parsed.market_regime_note || params.regime).slice(0, 100),
    reasoning: String(parsed.reasoning || presetObj.summary).slice(0, 260),
    suggested_tweaks: {
      min_edge_cents: Number.isFinite(Number(parsed.suggested_min_edge_cents))
        ? Math.max(1, Math.min(20, Math.round(Number(parsed.suggested_min_edge_cents))))
        : presetObj.min_edge_cents,
      tp_cents: Number.isFinite(Number(parsed.suggested_tp_cents))
        ? Math.max(0, Math.min(40, Math.round(Number(parsed.suggested_tp_cents))))
        : presetObj.tp_cents,
      sl_cents: Number.isFinite(Number(parsed.suggested_sl_cents))
        ? Math.max(0, Math.min(40, Math.round(Number(parsed.suggested_sl_cents))))
        : presetObj.sl_cents,
      maker_entry: Number(parsed.suggested_maker_entry) === 1 ? 1 : Number(presetObj.maker_entry || 0),
    },
    generated_at: new Date().toISOString(),
  };

  advisorCache.set(advKey, { ts: Date.now(), recommendation });
  if (advisorCache.size > 30) {
    const oldest = advisorCache.keys().next().value;
    if (oldest) advisorCache.delete(oldest);
  }
  return recommendation;
}
