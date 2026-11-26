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
const aiInFlight = new Map<string, Promise<AiPrediction>>();
const advisorCache = new Map<string, { ts: number; recommendation: AiStrategyRecommendation }>();
const advisorInFlight = new Map<string, Promise<AiStrategyRecommendation>>();

const MODEL_OVERLOAD_COOLDOWN_MS = 90_000;
const MODEL_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MODEL_NOT_FOUND_COOLDOWN_MS = 600_000;
const modelCooldownUntil = new Map<string, number>();

export interface GeminiWireTelemetryEvent {
  ok: boolean;
  model_used: string | null;
  attempted_models: string[];
  status_code: number | null;
  latency_ms: number;
  error_raw?: string;
  error_formatted?: string;
}

let geminiTelemetryHook: ((ev: GeminiWireTelemetryEvent) => void) | null = null;

export function setGeminiTelemetryHook(fn: ((ev: GeminiWireTelemetryEvent) => void) | null): void {
  geminiTelemetryHook = fn;
}

export function getPrimaryAiModelName(): string {
  const custom = (process.env.GEMINI_MODEL || "").trim();
  return custom || AI_MODEL_NAME;
}

export function getFallbackAiModelName(): string {
  const custom = (process.env.GEMINI_FALLBACK_MODEL || "").trim();
  return custom || AI_FALLBACK_MODEL_NAME;
}

export function getAiModelHealthSnapshot(nowMs = Date.now()) {
  const primary = getPrimaryAiModelName();
  const fallback = getFallbackAiModelName();
  const cooldowns: Record<string, number> = {};
  for (const [m, until] of modelCooldownUntil.entries()) {
    if (until > nowMs) {
      cooldowns[m] = Math.round((until - nowMs) / 1000);
    }
  }
  return {
    api_key_configured: Boolean((process.env.GEMINI_API_KEY || "").trim()),
    primary_model: primary,
    fallback_model: fallback,
    cooldowns_remaining_sec: cooldowns,
    cache_entries: aiCache.size,
    advisor_cache_entries: advisorCache.size,
  };
}

export interface RetryStep {
  model: string;
  delayBeforeMs: number;
  timeoutMs: number;
}

export function resetAiModelHealth(): void {
  modelCooldownUntil.clear();
  aiInFlight.clear();
  advisorInFlight.clear();
}

export function markModelOverloaded(model: string, nowMs = Date.now(), cooldownMs = MODEL_OVERLOAD_COOLDOWN_MS): void {
  modelCooldownUntil.set(model, nowMs + cooldownMs);
}

export function isModelInCooldown(model: string, nowMs = Date.now()): boolean {
  const until = modelCooldownUntil.get(model) ?? 0;
  return until > nowMs;
}

export function buildRetryPlan(nowMs = Date.now()): RetryStep[] {
  const primary = getPrimaryAiModelName();
  const fallback = getFallbackAiModelName();
  const primaryHot = !isModelInCooldown(primary, nowMs);
  if (primaryHot) {
    return [
      { model: primary, delayBeforeMs: 0, timeoutMs: 9_000 },
      { model: fallback, delayBeforeMs: 0, timeoutMs: 8_000 },
      { model: fallback, delayBeforeMs: 1_200, timeoutMs: 8_000 },
    ];
  }
  // Primary recently returned 503/429/timeout: start immediately on healthy fallback, probe primary at end
  return [
    { model: fallback, delayBeforeMs: 0, timeoutMs: 8_000 },
    { model: fallback, delayBeforeMs: 1_200, timeoutMs: 8_000 },
    { model: primary, delayBeforeMs: 1_200, timeoutMs: 8_000 },
  ];
}

export function getThinkingLevelForModel(model: string): ThinkingLevel {
  return model === getFallbackAiModelName() || model.includes("lite") ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;
}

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

export function classifyGeminiHttpStatus(err: unknown): number {
  const raw = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  if (raw.includes("gemini_api_key") || raw.includes("api_key_invalid") || raw.includes("api key not valid")) {
    return 400;
  }
  if (raw.includes("permission_denied") || raw.includes("403")) {
    return 403;
  }
  if (raw.includes("429") || raw.includes("resource_exhausted") || raw.includes("cuota")) {
    return 429;
  }
  if (
    raw.includes("503") ||
    raw.includes("unavailable") ||
    raw.includes("high demand") ||
    raw.includes("overloaded") ||
    raw.includes("alta demanda") ||
    raw.includes("timed out") ||
    raw.includes("timeout")
  ) {
    return 503;
  }
  return 502;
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
        if (low.includes("monthly spending cap") || low.includes("ai.studio/spend")) {
          return "Tu proyecto en Google AI Studio alcanzó su límite de gasto mensual (429). Súbelo en https://ai.studio/spend o usa 'Auto-Seleccionar Mejor Perfil' (0 cuota).";
        }
        if (low.includes("429") || low.includes("resource_exhausted")) {
          return "Límite de cuota temporal alcanzado en Gemini (429). Espera unos segundos o revisa tu plan de API.";
        }
        if (low.includes("api_key_invalid") || low.includes("permission_denied")) {
          return "Clave API de Gemini inválida o sin permisos. Verifica GEMINI_API_KEY en Settings > Secrets.";
        }
        const tag = [code, status].filter(Boolean).join(" ");
        return tag ? `Gemini (${tag}): ${msg}` : `Gemini: ${msg}`;
      }
    } catch {
      // fallback to raw message below
    }
  }
  const lowRaw = trimmed.toLowerCase();
  if (
    (lowRaw.includes("503") || lowRaw.includes("unavailable") || lowRaw.includes("overloaded") || lowRaw.includes("high demand")) &&
    !lowRaw.includes("alta demanda temporal")
  ) {
    return "Gemini está con alta demanda temporal (503). Reintenta en unos segundos.";
  }
  if (lowRaw.includes("timeout") || lowRaw.includes("timed out") || lowRaw.includes("aborted")) {
    return "Gemini tardó demasiado en responder (timeout temporal). Reintenta en unos segundos.";
  }
  return trimmed;
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("504") ||
    msg.includes("unavailable") ||
    msg.includes("resource_exhausted") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("internal") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("respuesta vacía")
  );
}

function isOverloadError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("timeout") ||
    msg.includes("timed out")
  );
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Gemini timeout (${label} > ${timeoutMs}ms)`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export type GeminiModelInvoker = (args: {
  model: string;
  contents: string;
  config: Record<string, any>;
}) => Promise<{ text?: string }>;

export async function generateStructuredJsonWithRetry(
  ai: GoogleGenAI | null,
  prompt: string,
  responseSchema: Record<string, any>,
  opts: {
    invoker?: GeminiModelInvoker;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {}
): Promise<{ text: string; modelUsed: string }> {
  const nowFn = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const invoke: GeminiModelInvoker =
    opts.invoker ??
    ((args) => {
      if (!ai) throw new Error("Cliente Gemini no inicializado.");
      return ai.models.generateContent(args as any);
    });

  const plan = buildRetryPlan(nowFn());
  const disabledThinkingModels = new Set<string>();
  const skippedModels = new Set<string>();
  const attemptedModels: string[] = [];
  const tStart = nowFn();

  let lastErr: unknown = null;
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (skippedModels.has(step.model)) continue;

    if (step.delayBeforeMs > 0) {
      await sleepFn(step.delayBeforeMs);
    }

    let retriedWithoutThinking = false;
    while (true) {
      try {
        attemptedModels.push(step.model);
        const cfg: Record<string, any> = {
          responseMimeType: "application/json",
          responseSchema,
        };
        if (!disabledThinkingModels.has(step.model)) {
          cfg.thinkingConfig = { thinkingLevel: getThinkingLevelForModel(step.model) };
        }
        const response = await withHardTimeout(
          invoke({
            model: step.model,
            contents: prompt,
            config: cfg,
          }),
          step.timeoutMs,
          step.model
        );
        const text = (response?.text || "").trim();
        if (!text) {
          throw new Error("El modelo Gemini devolvió una respuesta vacía.");
        }
        // Clear any prior overload cooldown on success
        modelCooldownUntil.delete(step.model);
        if (geminiTelemetryHook && !opts.invoker) {
          try {
            geminiTelemetryHook({
              ok: true,
              model_used: step.model,
              attempted_models: attemptedModels,
              status_code: 200,
              latency_ms: Math.max(0, nowFn() - tStart),
            });
          } catch {}
        }
        return { text, modelUsed: step.model };
      } catch (err) {
        lastErr = err;
        const errMsg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
        if (
          !retriedWithoutThinking &&
          !disabledThinkingModels.has(step.model) &&
          (errMsg.includes("thinking") || errMsg.includes("thinkinglevel"))
        ) {
          disabledThinkingModels.add(step.model);
          retriedWithoutThinking = true;
          continue;
        }
        const isModelNotFound = errMsg.includes("not_found") || errMsg.includes("404");
        if (isModelNotFound) {
          skippedModels.add(step.model);
          markModelOverloaded(step.model, nowFn(), MODEL_NOT_FOUND_COOLDOWN_MS);
          break;
        }
        const isRateLimit = errMsg.includes("429") || errMsg.includes("resource_exhausted");
        if (isRateLimit) {
          // Do not hammer a rate-limited model again in this request; fail over cleanly to the other model
          skippedModels.add(step.model);
          markModelOverloaded(step.model, nowFn(), MODEL_RATE_LIMIT_COOLDOWN_MS);
          break;
        }
        if (isOverloadError(err)) {
          markModelOverloaded(step.model, nowFn(), MODEL_OVERLOAD_COOLDOWN_MS);
        }
        if (!isTransientGeminiError(err)) {
          const formattedNonTransient = formatGeminiErrorMessage(err);
          if (geminiTelemetryHook && !opts.invoker) {
            try {
              geminiTelemetryHook({
                ok: false,
                model_used: null,
                attempted_models: attemptedModels,
                status_code: classifyGeminiHttpStatus(err),
                latency_ms: Math.max(0, nowFn() - tStart),
                error_raw: err instanceof Error ? err.message : String(err),
                error_formatted: formattedNonTransient,
              });
            } catch {}
          }
          throw new Error(formattedNonTransient);
        }
        break;
      }
    }
  }
  const formattedFinal = formatGeminiErrorMessage(lastErr);
  if (geminiTelemetryHook && !opts.invoker) {
    try {
      geminiTelemetryHook({
        ok: false,
        model_used: null,
        attempted_models: attemptedModels,
        status_code: classifyGeminiHttpStatus(lastErr),
        latency_ms: Math.max(0, nowFn() - tStart),
        error_raw: lastErr instanceof Error ? lastErr.message : String(lastErr),
        error_formatted: formattedFinal,
      });
    } catch {}
  }
  throw new Error(formattedFinal);
}

export async function runGeminiMarketPrediction(
  ctx: AiMarketContext,
  opts: { cacheTtlMs?: number; forceRefresh?: boolean } = {}
): Promise<AiPrediction> {
  const ttlMs = opts.cacheTtlMs ?? 45_000;
  // Bucket prices into 2c bands for background caching so 1c orderbook ticks don't spam Gemini every second
  const askBucket = ctx.yes_ask != null ? Math.round(ctx.yes_ask / 2) * 2 : "-";
  const noBucket = ctx.no_ask != null ? Math.round(ctx.no_ask / 2) * 2 : "-";
  const cacheKey = `${ctx.series_ticker}::${ctx.ticker}::${askBucket}::${noBucket}::${ctx.quant_candidate?.side ?? "-"}`;
  const flightKey = `${ctx.series_ticker}::${ctx.ticker}::${ctx.quant_candidate?.side ?? "-"}`;

  if (!opts.forceRefresh) {
    const cached = aiCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return { ...cached.prediction, cached: true };
    }
  }

  // Coalesce concurrent requests for the same market so user clicks + bot loop never pile up 503s
  const pending = aiInFlight.get(flightKey);
  if (pending) {
    return pending;
  }

  const ai = getGeminiClient();
  const prompt = buildMarketPrompt(ctx);
  const t0 = Date.now();

  const job = (async (): Promise<AiPrediction> => {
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
  })();

  aiInFlight.set(flightKey, job);
  try {
    return await job;
  } finally {
    if (aiInFlight.get(flightKey) === job) {
      aiInFlight.delete(flightKey);
    }
  }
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
  if (cachedAdv && Date.now() - cachedAdv.ts < 90_000) {
    return cachedAdv.recommendation;
  }

  const pendingAdv = advisorInFlight.get(advKey);
  if (pendingAdv) {
    return pendingAdv;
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

  const job = (async (): Promise<AiStrategyRecommendation> => {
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
  })();

  advisorInFlight.set(advKey, job);
  try {
    return await job;
  } finally {
    if (advisorInFlight.get(advKey) === job) {
      advisorInFlight.delete(advKey);
    }
  }
}
