import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type { ProbModelResult } from "./probModels.js";
import { PRESETS_CFG } from "./presets.js";
import { getPersistedGeminiQuotaState, savePersistedGeminiQuotaState } from "./database.js";
import { getRegime, type Regime } from "./regime.js";

export const AI_MODEL_NAME = "gemini-3.1-flash-lite";
export const AI_FALLBACK_MODEL_NAME = "gemini-2.5-flash";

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
  /**
   * Puntaje 50–95 declarado por el modelo. NO es una probabilidad calibrada
   * (tarea 8c): la UI debe mostrarlo como "puntaje sin calibrar" hasta que
   * haya tasa de acierto medida con n >= 20 (ver geminiCalibration.ts).
   */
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
  /**
   * Parte 1, tarea 8a: números exactos del backtest que Gemini citó para
   * justificar su recomendación (perfil, trades, WR, PF, PnL). Si Gemini
   * no cita números, la recomendación llega con la lista vacía y la UI lo
   * muestra como "sin números citados".
   */
  numbers_used: string[];
  /** Ventana y tamaño del backtest que alimentó el prompt (o null si no hubo). */
  backtest_window: {
    hours: number;
    usd_per_trade: number;
    window_start: string | null;
    window_end: string | null;
  } | null;
  /**
   * Régimen (America/Chicago) al que aplica esta recomendación: Gemini
   * solo debe recomendar con los números de ESE régimen, nunca mezclados.
   */
  regime?: Regime | null;
}

const aiCache = new Map<string, { ts: number; prediction: AiPrediction }>();
const aiInFlight = new Map<string, Promise<AiPrediction>>();
const bgMacroBiasCache = new Map<string, { ts: number; prediction: AiPrediction }>();
const bgMacroBiasInFlight = new Map<string, Promise<void>>();
const advisorCache = new Map<string, { ts: number; recommendation: AiStrategyRecommendation }>();
const advisorInFlight = new Map<string, Promise<AiStrategyRecommendation>>();

const MODEL_OVERLOAD_COOLDOWN_MS = 90_000;
const MODEL_OVERLOAD_COOLDOWN_STEP2_MS = 300_000;
const MODEL_OVERLOAD_COOLDOWN_MAX_MS = 900_000;
const MODEL_OVERLOAD_COOLDOWN_PERSISTENT_MS = 3_600_000;
const MODEL_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MODEL_SLOW_HEDGE_COOLDOWN_MS = 60_000;
const MODEL_NOT_FOUND_COOLDOWN_MS = 6 * 3_600_000;
const DEFAULT_SPECULATIVE_HEDGE_MS = 950;
const modelCooldownUntil = new Map<string, number>();
const modelFailureStreak = new Map<string, number>();
const modelLatencyEwmaMs = new Map<string, number>();
const modelSlowHedgeStreak = new Map<string, number>();

export interface GeminiWireTelemetryEvent {
  ok: boolean;
  model_used: string | null;
  attempted_models: string[];
  status_code: number | null;
  latency_ms: number;
  tokens_used?: number;
  error_raw?: string;
  error_formatted?: string;
}

export interface GeminiQuotaExhaustedAlertPayload {
  kind: "monthly_spend_cap" | "daily_quota" | "rate_limit_429" | "budget_cap";
  message_es: string;
  raw_error: string;
  requests_today: number;
  daily_req_limit: number;
  estimated_cost_month_usd: number;
  monthly_budget_usd: number;
  occurred_at: string;
}

export interface GeminiQuotaSnapshot {
  status: "ok" | "rpm_cooldown" | "exhausted" | "no_key";
  status_label_es: string;
  exhausted: boolean;
  exhaustion_kind: "monthly_spend_cap" | "daily_quota" | "rate_limit_429" | "budget_cap" | null;
  requests_last_minute: number;
  rpm_limit: number;
  rpm_used_pct: number;
  requests_today: number;
  daily_req_limit: number;
  remaining_daily_requests: number;
  remaining_daily_pct: number;
  requests_month: number;
  cache_hits_today: number;
  tokens_today: number;
  tokens_month: number;
  estimated_cost_today_usd: number;
  estimated_cost_month_usd: number;
  monthly_budget_usd: number;
  remaining_budget_usd: number;
  remaining_budget_pct: number;
  last_ok_at: string | null;
  last_429_at: string | null;
  last_429_message: string | null;
  last_admin_alert_at: string | null;
  http_code?: 402 | 429 | null;
  is_prepayment_402?: boolean;
}

const recentCallTimestampsMs: number[] = [];
const QUOTA_ALERT_COOLDOWN_MS = 30 * 60_000;
const HARD_CAP_ALERT_COOLDOWN_MS = 6 * 60 * 60_000;

let geminiTelemetryHook: ((ev: GeminiWireTelemetryEvent) => void) | null = null;
let geminiQuotaExhaustedHook: ((payload: GeminiQuotaExhaustedAlertPayload) => void) | null = null;

export function setGeminiTelemetryHook(fn: ((ev: GeminiWireTelemetryEvent) => void) | null): void {
  geminiTelemetryHook = fn;
}

export function setGeminiQuotaExhaustedHook(fn: ((payload: GeminiQuotaExhaustedAlertPayload) => void) | null): void {
  geminiQuotaExhaustedHook = fn;
}

function pruneRecentMinuteCalls(nowMs = Date.now()): number {
  while (recentCallTimestampsMs.length > 0 && nowMs - recentCallTimestampsMs[0] > 60_000) {
    recentCallTimestampsMs.shift();
  }
  return recentCallTimestampsMs.length;
}

export function isGeminiPrepayment402Error(rawErrStr: string): boolean {
  const low = String(rawErrStr || "").toLowerCase();
  return (
    low.includes("prepayment credits") ||
    low.includes("credits are depleted") ||
    low.includes("prepago agotado") ||
    low.includes("créditos prepago") ||
    low.includes("creditos prepago") ||
    (low.includes("402") && (low.includes("resource_exhausted") || low.includes("depleted") || low.includes("credit") || low.includes("gemini") || low.includes("ai studio") || low.includes("prepago"))) ||
    /"code"\s*:\s*402\b/.test(low)
  );
}

function classifyExhaustionKind(rawErrStr: string): "monthly_spend_cap" | "daily_quota" | "rate_limit_429" {
  const low = String(rawErrStr || "").toLowerCase();
  if (
    isGeminiPrepayment402Error(rawErrStr) ||
    low.includes("monthly spending cap") ||
    low.includes("ai.studio/spend") ||
    low.includes("billing")
  ) {
    return "monthly_spend_cap";
  }
  if (low.includes("per day") || low.includes("per_day") || low.includes("daily") || low.includes("rpd")) {
    return "daily_quota";
  }
  return "rate_limit_429";
}

/**
 * Sprint 2 circuit breaker: returns true when Gemini hit a hard 429/402 monthly_spend_cap or depleted prepayment credits
 * so the quantitative trading loop degrades cleanly in 0ms without blocking or spamming API errors.
 */
export function isGeminiMonthlySpendCapExhausted(): boolean {
  const q = getPersistedGeminiQuotaState();
  return Boolean(q && q.exhausted && q.exhaustion_kind === "monthly_spend_cap");
}

function maybeDispatchQuotaExhaustedAlert(
  kind: "monthly_spend_cap" | "daily_quota" | "rate_limit_429" | "budget_cap",
  messageEs: string,
  rawError: string,
  nowMs = Date.now()
): void {
  const cur = getPersistedGeminiQuotaState();
  const lastAlertMs = cur.last_admin_alert_at ? Date.parse(cur.last_admin_alert_at) || 0 : 0;
  // Deduplicate repeated hard-cap/402 alerts for 6 hours (transient 429 for 30 min) unless escalating from rate_limit_429
  const cooldownMs =
    kind === "monthly_spend_cap" || kind === "budget_cap" || isGeminiPrepayment402Error(rawError)
      ? HARD_CAP_ALERT_COOLDOWN_MS
      : QUOTA_ALERT_COOLDOWN_MS;
  const isEscalation =
    (kind === "monthly_spend_cap" || kind === "daily_quota") && cur.exhaustion_kind === "rate_limit_429";
  if (!isEscalation && lastAlertMs > 0 && nowMs - lastAlertMs < cooldownMs) {
    return;
  }
  const isoNow = new Date(nowMs).toISOString();
  const updated = savePersistedGeminiQuotaState({
    exhausted: true,
    exhaustion_kind: kind,
    last_admin_alert_at: isoNow,
  });
  if (geminiQuotaExhaustedHook) {
    try {
      geminiQuotaExhaustedHook({
        kind,
        message_es: messageEs,
        raw_error: rawError,
        requests_today: updated.requests_today,
        daily_req_limit: updated.daily_req_limit,
        estimated_cost_month_usd: Number(updated.estimated_cost_month_usd.toFixed(4)),
        monthly_budget_usd: updated.monthly_budget_usd,
        occurred_at: isoNow,
      });
    } catch {}
  }
}

function recordGeminiUsageSuccess(modelUsed: string, usageMeta: any, promptLen: number, outputLen: number, nowMs = Date.now()): number {
  pruneRecentMinuteCalls(nowMs);
  recentCallTimestampsMs.push(nowMs);
  const promptTok = Number(usageMeta?.promptTokenCount) > 0 ? Number(usageMeta.promptTokenCount) : Math.ceil(promptLen / 4);
  const outTok =
    Number(usageMeta?.candidatesTokenCount) > 0
      ? Number(usageMeta.candidatesTokenCount) + Number(usageMeta?.thoughtsTokenCount || 0)
      : Math.ceil(outputLen / 4);
  const totalTok = Number(usageMeta?.totalTokenCount) > 0 ? Number(usageMeta.totalTokenCount) : promptTok + outTok;
  // Approximate blended token cost USD ($0.15/1M in, $0.60/1M out on flash-lite; $0.50/1M in, $2.00/1M out on primary)
  const isLite = modelUsed.includes("lite") || modelUsed === getFallbackAiModelName();
  const callCostUsd = isLite
    ? (promptTok * 0.15 + outTok * 0.6) / 1_000_000
    : (promptTok * 0.5 + outTok * 2.0) / 1_000_000;

  const cur = getPersistedGeminiQuotaState();
  const nextReqToday = cur.requests_today + 1;
  const nextCostMonth = Number((cur.estimated_cost_month_usd + callCostUsd).toFixed(6));
  const hitSoftBudget = cur.monthly_budget_usd > 0 && nextCostMonth >= cur.monthly_budget_usd;
  const hitSoftDaily = cur.daily_req_limit > 0 && nextReqToday >= cur.daily_req_limit;

  savePersistedGeminiQuotaState({
    requests_today: nextReqToday,
    requests_month: cur.requests_month + 1,
    tokens_today: cur.tokens_today + totalTok,
    tokens_month: cur.tokens_month + totalTok,
    estimated_cost_today_usd: Number((cur.estimated_cost_today_usd + callCostUsd).toFixed(6)),
    estimated_cost_month_usd: nextCostMonth,
    exhausted: hitSoftBudget || hitSoftDaily ? true : false,
    exhaustion_kind: hitSoftBudget ? "budget_cap" : hitSoftDaily ? "daily_quota" : null,
    last_ok_at: new Date(nowMs).toISOString(),
  });

  if (hitSoftBudget) {
    maybeDispatchQuotaExhaustedAlert(
      "budget_cap",
      `El consumo estimado mensual de Gemini ($${nextCostMonth.toFixed(2)} USD) alcanzó el tope configurado ($${cur.monthly_budget_usd.toFixed(2)} USD).`,
      "soft_monthly_budget_reached",
      nowMs
    );
  } else if (hitSoftDaily) {
    maybeDispatchQuotaExhaustedAlert(
      "daily_quota",
      `Se alcanzó el límite diario configurado de peticiones Gemini (${nextReqToday}/${cur.daily_req_limit} hoy).`,
      "soft_daily_quota_reached",
      nowMs
    );
  }
  return totalTok;
}

function recordGeminiCacheHit(): void {
  const cur = getPersistedGeminiQuotaState();
  savePersistedGeminiQuotaState({
    cache_hits_today: cur.cache_hits_today + 1,
  });
}

export function recordGeminiQuota429(err: unknown, formattedMsg: string, nowMs = Date.now()): void {
  const rawStr = err instanceof Error ? err.message : String(err || "");
  const kind = classifyExhaustionKind(rawStr);
  const is402 = isGeminiPrepayment402Error(rawStr) || isGeminiPrepayment402Error(formattedMsg);
  const isoNow = new Date(nowMs).toISOString();
  const persistedMsg = is402 && !/\b402\b/.test(formattedMsg)
    ? `HTTP 402 · Créditos prepago agotados en AI Studio: ${formattedMsg}`.slice(0, 280)
    : formattedMsg.slice(0, 280);
  savePersistedGeminiQuotaState({
    exhausted: true,
    exhaustion_kind: kind,
    last_429_at: isoNow,
    last_429_message: persistedMsg,
  });
  maybeDispatchQuotaExhaustedAlert(kind, persistedMsg, rawStr, nowMs);
}

export function updateGeminiQuotaLimits(patch: {
  rpm_limit?: number;
  daily_req_limit?: number;
  monthly_budget_usd?: number;
}): GeminiQuotaSnapshot {
  const cur = getPersistedGeminiQuotaState();
  const nextRpm =
    patch.rpm_limit !== undefined && Number.isFinite(Number(patch.rpm_limit))
      ? Math.max(1, Math.min(2000, Math.trunc(Number(patch.rpm_limit))))
      : cur.rpm_limit;
  const nextDaily =
    patch.daily_req_limit !== undefined && Number.isFinite(Number(patch.daily_req_limit))
      ? Math.max(10, Math.min(1_000_000, Math.trunc(Number(patch.daily_req_limit))))
      : cur.daily_req_limit;
  const nextBudget =
    patch.monthly_budget_usd !== undefined && Number.isFinite(Number(patch.monthly_budget_usd))
      ? Math.max(0.5, Math.min(100_000, Number(Number(patch.monthly_budget_usd).toFixed(2))))
      : cur.monthly_budget_usd;

  // Re-evaluate soft exhaustion if admin raised limits
  let stillExhausted = cur.exhausted;
  let nextKind = cur.exhaustion_kind;
  if (cur.exhaustion_kind === "budget_cap" && cur.estimated_cost_month_usd < nextBudget) {
    stillExhausted = false;
    nextKind = null;
  }
  if (cur.exhaustion_kind === "daily_quota" && cur.requests_today < nextDaily) {
    stillExhausted = false;
    nextKind = null;
  }

  savePersistedGeminiQuotaState({
    rpm_limit: nextRpm,
    daily_req_limit: nextDaily,
    monthly_budget_usd: nextBudget,
    exhausted: stillExhausted,
    exhaustion_kind: nextKind,
  });
  return getGeminiQuotaSnapshot();
}

export function getGeminiQuotaSnapshot(nowMs = Date.now()): GeminiQuotaSnapshot {
  const apiKeyConfigured = Boolean((process.env.GEMINI_API_KEY || "").trim());
  const cur = getPersistedGeminiQuotaState();
  const rpmNow = pruneRecentMinuteCalls(nowMs);

  // Auto-expire transient 60s rate_limit_429 exhaustion once model cooldown clears
  let exhausted = cur.exhausted;
  let exhaustionKind = cur.exhaustion_kind;
  if (exhausted && exhaustionKind === "rate_limit_429" && cur.last_429_at) {
    const elapsed429 = nowMs - (Date.parse(cur.last_429_at) || 0);
    const primaryInCd = isModelInCooldown(getPrimaryAiModelName(), nowMs);
    const fallbackInCd = isModelInCooldown(getFallbackAiModelName(), nowMs);
    if (elapsed429 > 90_000 && !primaryInCd && !fallbackInCd) {
      exhausted = false;
      exhaustionKind = null;
      savePersistedGeminiQuotaState({ exhausted: false, exhaustion_kind: null });
    }
  }

  const rpmLimit = Math.max(1, cur.rpm_limit || 15);
  const dailyLimit = Math.max(1, cur.daily_req_limit || 1500);
  const monthlyBudget = Math.max(0.5, cur.monthly_budget_usd || 20);

  const remDaily = Math.max(0, dailyLimit - cur.requests_today);
  const remDailyPct = Math.max(0, Math.min(100, Math.round((remDaily / dailyLimit) * 100)));
  const remBudget = Math.max(0, Number((monthlyBudget - cur.estimated_cost_month_usd).toFixed(2)));
  const remBudgetPct = Math.max(0, Math.min(100, Math.round((remBudget / monthlyBudget) * 100)));
  const rpmUsedPct = Math.max(0, Math.min(100, Math.round((rpmNow / rpmLimit) * 100)));

  const isPrepayment402 = exhausted && isGeminiPrepayment402Error(cur.last_429_message || "");
  let status: GeminiQuotaSnapshot["status"] = "ok";
  let statusLabel = "CUOTA ACTIVA · DISPONIBLE";
  let httpCode: 402 | 429 | null = null;
  if (!apiKeyConfigured) {
    status = "no_key";
    statusLabel = "SIN GEMINI_API_KEY CONFIGURADA";
  } else if (exhausted) {
    if (isPrepayment402) {
      status = "exhausted";
      statusLabel = "Gemini IA: Sin créditos (402) · Circuit breaker activo";
      httpCode = 402;
    } else if (exhaustionKind === "monthly_spend_cap") {
      status = "exhausted";
      statusLabel = "AGOTADA · TOPE MENSUAL AI STUDIO (429)";
      httpCode = 429;
    } else if (exhaustionKind === "daily_quota") {
      status = "exhausted";
      statusLabel = "AGOTADA · CUOTA DIARIA RPD (429)";
      httpCode = 429;
    } else if (exhaustionKind === "budget_cap") {
      status = "exhausted";
      statusLabel = "TOPE PRESUPUESTO INTERNO ALCANZADO";
    } else {
      status = "rpm_cooldown";
      statusLabel = "LÍMITE RPM TEMPORAL (429 ENFRIAMIENTO)";
      httpCode = 429;
    }
  } else if (rpmNow >= rpmLimit) {
    status = "rpm_cooldown";
    statusLabel = "ALTA DEMANDA · CERCA DE LÍMITE RPM";
  }

  return {
    status,
    status_label_es: statusLabel,
    exhausted,
    exhaustion_kind: exhaustionKind,
    http_code: httpCode,
    is_prepayment_402: isPrepayment402,
    requests_last_minute: rpmNow,
    rpm_limit: rpmLimit,
    rpm_used_pct: rpmUsedPct,
    requests_today: cur.requests_today,
    daily_req_limit: dailyLimit,
    remaining_daily_requests: remDaily,
    remaining_daily_pct: remDailyPct,
    requests_month: cur.requests_month,
    cache_hits_today: cur.cache_hits_today,
    tokens_today: cur.tokens_today,
    tokens_month: cur.tokens_month,
    estimated_cost_today_usd: Number(cur.estimated_cost_today_usd.toFixed(4)),
    estimated_cost_month_usd: Number(cur.estimated_cost_month_usd.toFixed(4)),
    monthly_budget_usd: monthlyBudget,
    remaining_budget_usd: remBudget,
    remaining_budget_pct: remBudgetPct,
    last_ok_at: cur.last_ok_at,
    last_429_at: cur.last_429_at,
    last_429_message: cur.last_429_message,
    last_admin_alert_at: cur.last_admin_alert_at,
  };
}

export async function probeGeminiQuotaLive(): Promise<{
  ok: boolean;
  model_used: string | null;
  latency_ms: number;
  message_es: string;
  quota: GeminiQuotaSnapshot;
}> {
  const t0 = Date.now();
  try {
    const ai = getGeminiClient();
    const { modelUsed } = await generateStructuredJsonWithRetry(
      ai,
      'Responde únicamente {"ok":true} para verificar cuota activa.',
      {
        type: Type.OBJECT,
        properties: { ok: { type: Type.BOOLEAN } },
        required: ["ok"],
      }
    );
    const ms = Date.now() - t0;
    return {
      ok: true,
      model_used: modelUsed,
      latency_ms: ms,
      message_es: `Cuota Gemini ACTIVA y verificada en vivo (${modelUsed} respondió en ${ms}ms).`,
      quota: getGeminiQuotaSnapshot(),
    };
  } catch (err: any) {
    const ms = Date.now() - t0;
    const msg = formatGeminiErrorMessage(err);
    return {
      ok: false,
      model_used: null,
      latency_ms: ms,
      message_es: msg,
      quota: getGeminiQuotaSnapshot(),
    };
  }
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
  const latencies: Record<string, number> = {};
  for (const [m, ms] of modelLatencyEwmaMs.entries()) {
    latencies[m] = Math.round(ms);
  }
  return {
    api_key_configured: Boolean((process.env.GEMINI_API_KEY || "").trim()),
    primary_model: primary,
    fallback_model: fallback,
    cooldowns_remaining_sec: cooldowns,
    latency_ewma_ms: latencies,
    cache_entries: aiCache.size,
    advisor_cache_entries: advisorCache.size,
    quota: getGeminiQuotaSnapshot(nowMs),
  };
}

export interface RetryStep {
  model: string;
  delayBeforeMs: number;
  timeoutMs: number;
}

export function resetAiModelHealth(): void {
  modelCooldownUntil.clear();
  modelFailureStreak.clear();
  modelLatencyEwmaMs.clear();
  modelSlowHedgeStreak.clear();
  aiInFlight.clear();
  advisorInFlight.clear();
}

export function getAiLatencyMetrics(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [m, ms] of modelLatencyEwmaMs.entries()) {
    out[m] = Math.round(ms);
  }
  return out;
}

function recordModelLatency(model: string, latencyMs: number): void {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
  const prev = modelLatencyEwmaMs.get(model);
  const next = prev === undefined ? latencyMs : prev * 0.65 + latencyMs * 0.35;
  modelLatencyEwmaMs.set(model, next);
}

export function markModelOverloaded(model: string, nowMs = Date.now(), cooldownMs = MODEL_OVERLOAD_COOLDOWN_MS): void {
  modelCooldownUntil.set(model, nowMs + cooldownMs);
}

function recordModelTransientFailure(model: string, nowMs = Date.now(), minCooldownMs = MODEL_OVERLOAD_COOLDOWN_MS): void {
  const streak = (modelFailureStreak.get(model) ?? 0) + 1;
  modelFailureStreak.set(model, streak);
  const progressiveMs =
    streak <= 1
      ? MODEL_OVERLOAD_COOLDOWN_MS
      : streak === 2
        ? MODEL_OVERLOAD_COOLDOWN_STEP2_MS
        : streak === 3
          ? MODEL_OVERLOAD_COOLDOWN_MAX_MS
          : MODEL_OVERLOAD_COOLDOWN_PERSISTENT_MS;
  markModelOverloaded(model, nowMs, Math.max(minCooldownMs, progressiveMs));
}

export function isModelInCooldown(model: string, nowMs = Date.now()): boolean {
  const until = modelCooldownUntil.get(model) ?? 0;
  return until > nowMs;
}

export function buildRetryPlan(nowMs = Date.now()): RetryStep[] {
  const primary = getPrimaryAiModelName();
  const fallback = getFallbackAiModelName();
  const primaryHot = !isModelInCooldown(primary, nowMs);
  const primaryStreak = modelFailureStreak.get(primary) ?? 0;
  const primaryTimeoutMs = primaryStreak >= 1 ? 1_450 : 1_800;
  if (primaryHot) {
    return [
      { model: primary, delayBeforeMs: 0, timeoutMs: primaryTimeoutMs },
      { model: fallback, delayBeforeMs: 0, timeoutMs: 4_200 },
      { model: fallback, delayBeforeMs: 600, timeoutMs: 4_500 },
    ];
  }
  // Primary recently failed/timed out: route straight to healthy low-latency fallback (~1s), probe primary only if fallback fails
  return [
    { model: fallback, delayBeforeMs: 0, timeoutMs: 4_200 },
    { model: fallback, delayBeforeMs: 600, timeoutMs: 4_500 },
    { model: primary, delayBeforeMs: 800, timeoutMs: primaryTimeoutMs },
  ];
}

export function getThinkingLevelForModel(model: string): ThinkingLevel {
  return model === getFallbackAiModelName() || model.includes("lite") ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;
}

export const GEMINI_HTTP_TIMEOUT_MS = 15_000;

let cachedGeminiClient: GoogleGenAI | null = null;
let cachedGeminiApiKey = "";

function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en el entorno del servidor.");
  }
  if (!cachedGeminiClient || cachedGeminiApiKey !== apiKey) {
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
        // Gemini API strictly enforces a minimum server deadline of 10s (400 INVALID_ARGUMENT if <10s);
        // fast per-shot timeouts and speculative hedging are enforced client-side via AbortSignal.
        timeout: GEMINI_HTTP_TIMEOUT_MS,
      },
    });
    cachedGeminiApiKey = apiKey;
  }
  return cachedGeminiClient;
}

const MARKET_TRADER_SYSTEM_INSTRUCTION =
  "Eres un filtro táctico de veto para un motor cuantitativo 15m en Kalshi. Devuelve JSON estricto, breve y preciso. " +
  "Reglas: 1) Sin Target, spread>7c o trampa clara (agotamiento extremo/rechazo brusco) => decision='wait'. " +
  "2) Si hay candidato Quant ya validado con +EV neto, aprueba su lado (confidence 70-85) salvo que detectes una trampa real; ancla fair_prob_yes cerca del Ensemble (±0.06). " +
  "3) Reasoning conciso en español (<160 chars) y 1-2 risk_flags breves.";

export function buildMarketPrompt(ctx: AiMarketContext): string {
  const distUsd = ctx.target_price ? ctx.spot_price - ctx.target_price : 0;
  const distPct = ctx.target_price && ctx.target_price > 0 ? (distUsd / ctx.target_price) * 100 : 0;
  const tailCandles = (ctx.recent_candles || []).slice(-6);
  const candleTape = tailCandles
    .map((c, idx) => `t-${tailCandles.length - idx}:${c.close.toFixed(2)}(${c.low.toFixed(2)}-${c.high.toFixed(2)})`)
    .join(" ");

  const quantLine = ctx.quant_candidate
    ? `QuantStage1_OK(${ctx.quant_candidate.source}): ${ctx.quant_candidate.side.toUpperCase()} +${ctx.quant_candidate.edge_cents.toFixed(1)}c Conf=${ctx.quant_candidate.confluence_score}/5`
    : "";

  const rulesLine = ctx.quant_candidate
    ? `Reglas Veto Táctico: Stage-1 Quant ya verificó +EV neto y libro. 1) Aprueba "${ctx.quant_candidate.side}" (confidence 70-85) si la estructura/velas apoyan y no hay trampa ni agotamiento extremo. 2) Veta con "wait" SOLO si hay trampa real (vela de rechazo, contra-impulso brusco o spread>7c). 3) Mantén fair_prob_yes anclada al Ensemble (±0.06). Sugiere TP(12-22c), SL(14-20c), 1-2 risk_flags y reasoning breve (<160 chars).`
    : `Reglas: 1) Sin Target, spread>7c o bajo +EV neto tras fee(~1.7c) => decision="wait". 2) Opera "yes"/"no" solo con ventaja clara y sin comprar agotamiento extremo. 3) Sugiere TP(10-24c o 0) y SL(14-24c o 0), 1-2 risk_flags y reasoning conciso en español (<180 chars).`;

  return [
    `Trader Quant 15m Kalshi (${ctx.series_ticker} ${ctx.asset}). YES=$1 si en ${ctx.minutes_left.toFixed(2)}m cierra ${
      ctx.yes_is_above === false ? "<" : ">"
    } Strike $${ctx.target_price ?? "N/A"}.`,
    `Ticker:${ctx.ticker || ctx.series_ticker} | Spot:$${ctx.spot_price} | Dist:${distUsd >= 0 ? "+" : ""}${distUsd.toFixed(2)}(${distPct >= 0 ? "+" : ""}${distPct.toFixed(3)}%)`,
    `Libro: YES ${ctx.yes_bid ?? "--"}/${ctx.yes_ask ?? "--"}c | NO ${ctx.no_bid ?? "--"}/${ctx.no_ask ?? "--"}c | Spr:${ctx.spread_cents}c | Pos:${ctx.open_position ? `${ctx.open_position.side.toUpperCase()}x${ctx.open_position.contracts}@${ctx.open_position.entry_cents}c` : "0"}`,
    quantLine,
    `Modelos P(YES): Ensemble ${(ctx.prob_models.ensemble * 100).toFixed(1)}%(conf ${ctx.prob_models.model_confidence}%) | Parkinson + Drift ${(ctx.prob_models.parkinson_drift * 100).toFixed(1)}% | Student-t ${(ctx.prob_models.student_t_jumps * 100).toFixed(1)}% | Ornstein-Uhlenbeck ${(ctx.prob_models.mean_reversion_ou * 100).toFixed(1)}% | GBM Clásico ${(ctx.prob_models.gbm_classic * 100).toFixed(1)}% | Mid:${ctx.prob_models.implied_mid_yes != null ? (ctx.prob_models.implied_mid_yes * 100).toFixed(1) + "%" : "N/A"}`,
    `Técnicos: ${ctx.regime} | Macro60m:${ctx.macro_60m_label}(${ctx.macro_60m_score}%) | EMA5=${ctx.ema5}/EMA15=${ctx.ema15}/VWAP=${ctx.vwap} | RSI=${ctx.rsi.toFixed(1)} BB=${ctx.bb_pos.toFixed(0)}% ATR=${ctx.atr_pct.toFixed(3)}% Vol=${ctx.vol_ratio.toFixed(2)}x | 3m=${ctx.chg_3m_pct >= 0 ? "+" : ""}${ctx.chg_3m_pct.toFixed(2)}% 15m=${ctx.chg_15m_pct >= 0 ? "+" : ""}${ctx.chg_15m_pct.toFixed(2)}%`,
    candleTape ? `Velas1m: ${candleTape}` : "",
    rulesLine,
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
    bgMacroBiasCache.clear();
    return;
  }
  for (const key of aiCache.keys()) {
    if (key.includes(tickerPrefix)) aiCache.delete(key);
  }
  for (const key of bgMacroBiasCache.keys()) {
    if (key.includes(tickerPrefix)) bgMacroBiasCache.delete(key);
  }
}

/**
 * Non-blocking 0ms macro bias reader & background refresher (60s cadence per series).
 * NEVER awaits external Gemini HTTP calls on the hot order execution path:
 * - Returns warm cached `AiPrediction` immediately (`<0.1ms`) if updated within `ttlMs` (default 60s).
 * - Triggers an asynchronous fire-and-forget background refresh at most once every `ttlMs` per series.
 */
export function peekOrRefreshBackgroundAiMacroBias(
  ctx: AiMarketContext,
  ttlMs = 60_000,
  nowMs = Date.now()
): AiPrediction | null {
  const seriesKey = String(ctx.series_ticker || ctx.ticker || "KXBTC15M").trim().toUpperCase();
  const cached = bgMacroBiasCache.get(seriesKey);
  const isFresh = Boolean(cached && nowMs - cached.ts <= ttlMs);

  if (!isFresh && !bgMacroBiasInFlight.has(seriesKey) && Boolean((process.env.GEMINI_API_KEY || "").trim())) {
    const job = (async () => {
      try {
        const pred = await runGeminiMarketPrediction(ctx);
        bgMacroBiasCache.set(seriesKey, { ts: Date.now(), prediction: pred });
        if (bgMacroBiasCache.size > 40) {
          const oldest = bgMacroBiasCache.keys().next().value;
          if (oldest !== undefined) bgMacroBiasCache.delete(oldest);
        }
      } catch {
        // Silent background fail-safe: deterministic Quant + Ensemble + ML engine continues with 0ms latency
      } finally {
        bgMacroBiasInFlight.delete(seriesKey);
      }
    })();
    bgMacroBiasInFlight.set(seriesKey, job);
  }

  return cached && nowMs - cached.ts <= Math.max(ttlMs, 90_000) ? cached.prediction : null;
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
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("504") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("internal") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted") ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("respuesta vacía")
  );
}

function withHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  abortController?: AbortController
): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        abortController?.abort();
      } catch {}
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
}) => Promise<{ text?: string; usageMetadata?: any }>;

export async function generateStructuredJsonWithRetry(
  ai: GoogleGenAI | null,
  prompt: string,
  responseSchema: Record<string, any>,
  opts: {
    invoker?: GeminiModelInvoker;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    systemInstruction?: string;
    hedgeDelayMs?: number;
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

  const buildModelConfig = (model: string, abortSignal?: AbortSignal): Record<string, any> => {
    const isGemini4Model = /^gemini-4-/i.test(model);
    const cfg: Record<string, any> = {
      responseMimeType: "application/json",
      responseSchema,
      ...(opts.systemInstruction ? { systemInstruction: opts.systemInstruction } : {}),
      // Gemini 4 includes thinking tokens in maxOutputTokens; omitting maxOutputTokens prevents truncated JSON retries
      ...(isGemini4Model ? {} : { temperature: 0.1, maxOutputTokens: 280 }),
      ...(abortSignal ? { abortSignal } : {}),
    };
    if (!disabledThinkingModels.has(model)) {
      cfg.thinkingConfig = { thinkingLevel: getThinkingLevelForModel(model) };
    }
    return cfg;
  };

  const finalizeSuccess = (stepModel: string, text: string, usageMetadata: any, stepLatencyMs: number) => {
    modelCooldownUntil.delete(stepModel);
    modelFailureStreak.delete(stepModel);
    if (stepModel === getPrimaryAiModelName()) {
      modelSlowHedgeStreak.delete(stepModel);
    }
    recordModelLatency(stepModel, stepLatencyMs);
    const tokensUsed = !opts.invoker
      ? recordGeminiUsageSuccess(stepModel, usageMetadata, prompt.length, text.length, nowFn())
      : 0;
    if (geminiTelemetryHook && !opts.invoker) {
      try {
        geminiTelemetryHook({
          ok: true,
          model_used: stepModel,
          attempted_models: attemptedModels,
          status_code: 200,
          latency_ms: Math.max(0, nowFn() - tStart),
          tokens_used: tokensUsed,
        });
      } catch {}
    }
    return { text, modelUsed: stepModel };
  };

  // Speculative latency hedging: if primary (gemini-4-hydrogen) stalls past hedgeDelayMs (~950ms),
  // launch low-latency fallback (gemini-3.1-flash-lite, MINIMAL thinking) in parallel and accept the first valid JSON.
  // Disabled automatically for mocked unit tests unless opts.hedgeDelayMs is explicitly requested.
  const effectiveHedgeMs =
    opts.hedgeDelayMs !== undefined
      ? Math.max(0, Math.trunc(opts.hedgeDelayMs))
      : !opts.invoker
      ? DEFAULT_SPECULATIVE_HEDGE_MS
      : 0;
  const canHedgeInitialPair =
    effectiveHedgeMs > 0 &&
    plan.length >= 2 &&
    plan[0].model !== plan[1].model &&
    plan[0].delayBeforeMs === 0 &&
    plan[1].delayBeforeMs === 0;

  if (canHedgeInitialPair) {
    const primaryStep = plan[0];
    const hedgeStep = plan[1];
    const primaryAc = new AbortController();
    const hedgeAc = new AbortController();
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let hedgeLaunched = false;

    const runSingleShot = async (step: RetryStep, ac: AbortController) => {
      const shotStart = nowFn();
      attemptedModels.push(step.model);
      const response = await withHardTimeout(
        invoke({
          model: step.model,
          contents: prompt,
          config: buildModelConfig(step.model, !opts.invoker ? ac.signal : undefined),
        }),
        step.timeoutMs,
        step.model,
        ac
      );
      const text = (response?.text || "").trim();
      if (!text) throw new Error("El modelo Gemini devolvió una respuesta vacía.");
      return { model: step.model, text, usageMetadata: response?.usageMetadata, latencyMs: Math.max(0, nowFn() - shotStart) };
    };

    const hedgeWinner = await new Promise<{ model: string; text: string; usageMetadata: any; latencyMs: number; viaHedge: boolean } | null>((resolve) => {
      let settled = false;
      let primaryDone = false;
      let hedgeDone = false;
      const doneWin = (res: { model: string; text: string; usageMetadata: any; latencyMs: number }, viaHedge: boolean) => {
        if (settled) return;
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        if (viaHedge) {
          try { primaryAc.abort(); } catch {}
        } else {
          try { hedgeAc.abort(); } catch {}
        }
        resolve({ ...res, viaHedge });
      };
      const doneBothFailed = () => {
        if (settled) return;
        if (primaryDone && (!hedgeLaunched || hedgeDone)) {
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          resolve(null);
        }
      };
      const launchHedge = () => {
        if (settled || hedgeLaunched) return;
        hedgeLaunched = true;
        runSingleShot(hedgeStep, hedgeAc)
          .then((res) => doneWin(res, true))
          .catch(() => {
            hedgeDone = true;
            doneBothFailed();
          });
      };

      hedgeTimer = setTimeout(launchHedge, effectiveHedgeMs);
      runSingleShot(primaryStep, primaryAc)
        .then((res) => doneWin(res, false))
        .catch((err) => {
          primaryDone = true;
          const errMsg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
          const isAuth =
            errMsg.includes("gemini_api_key") ||
            errMsg.includes("api_key_invalid") ||
            errMsg.includes("api key not valid") ||
            errMsg.includes("permission_denied") ||
            errMsg.includes("403");
          if (isAuth) {
            if (hedgeTimer) clearTimeout(hedgeTimer);
            doneBothFailed();
            return;
          }
          if (isOverloadError(err)) {
            recordModelTransientFailure(primaryStep.model, nowFn(), MODEL_OVERLOAD_COOLDOWN_MS);
          }
          if (!hedgeLaunched) {
            if (hedgeTimer) clearTimeout(hedgeTimer);
            launchHedge();
          } else {
            doneBothFailed();
          }
        });
    });

    if (hedgeWinner) {
      if (hedgeWinner.viaHedge && hedgeWinner.model !== primaryStep.model) {
        const slowStreak = (modelSlowHedgeStreak.get(primaryStep.model) ?? 0) + 1;
        modelSlowHedgeStreak.set(primaryStep.model, slowStreak);
        if (slowStreak >= 2) {
          markModelOverloaded(primaryStep.model, nowFn(), MODEL_SLOW_HEDGE_COOLDOWN_MS);
        }
      }
      return finalizeSuccess(hedgeWinner.model, hedgeWinner.text, hedgeWinner.usageMetadata, hedgeWinner.latencyMs);
    }
    // Both initial hedged attempts failed -> fall through cleanly to standard retry loop starting at step 2 (or fallback)
  }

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
        const shotStart = nowFn();
        attemptedModels.push(step.model);
        const ac = new AbortController();
        const cfg = buildModelConfig(step.model, !opts.invoker ? ac.signal : undefined);
        const response = await withHardTimeout(
          invoke({
            model: step.model,
            contents: prompt,
            config: cfg,
          }),
          step.timeoutMs,
          step.model,
          ac
        );
        const text = (response?.text || "").trim();
        if (!text) {
          throw new Error("El modelo Gemini devolvió una respuesta vacía.");
        }
        return finalizeSuccess(step.model, text, response?.usageMetadata, Math.max(0, nowFn() - shotStart));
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
        const fallbackModel = getFallbackAiModelName();
        const isAuthOrKeyError =
          errMsg.includes("gemini_api_key") ||
          errMsg.includes("api_key_invalid") ||
          errMsg.includes("api key not valid") ||
          errMsg.includes("permission_denied") ||
          errMsg.includes("403");
        const isDeadlineConfigError = errMsg.includes("deadline") || errMsg.includes("minimum allowed deadline");
        const isModelNotFound =
          errMsg.includes("not_found") ||
          errMsg.includes("404") ||
          (!isAuthOrKeyError &&
            !isDeadlineConfigError &&
            step.model !== fallbackModel &&
            (errMsg.includes("invalid_argument") || errMsg.includes("not supported") || errMsg.includes("400")));
        if (isModelNotFound) {
          skippedModels.add(step.model);
          recordModelTransientFailure(step.model, nowFn(), MODEL_NOT_FOUND_COOLDOWN_MS);
          break;
        }
        const isRateLimit = errMsg.includes("429") || errMsg.includes("resource_exhausted");
        if (isRateLimit) {
          // Do not hammer a rate-limited model again in this request; fail over cleanly to the other model
          skippedModels.add(step.model);
          recordModelTransientFailure(step.model, nowFn(), MODEL_RATE_LIMIT_COOLDOWN_MS);
          break;
        }
        if (isOverloadError(err)) {
          if (step.model !== fallbackModel) {
            skippedModels.add(step.model);
          }
          recordModelTransientFailure(step.model, nowFn(), MODEL_OVERLOAD_COOLDOWN_MS);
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
  const finalStatus = classifyGeminiHttpStatus(lastErr);
  if (finalStatus === 429 && !opts.invoker) {
    recordGeminiQuota429(lastErr, formattedFinal, nowFn());
  }
  if (geminiTelemetryHook && !opts.invoker) {
    try {
      geminiTelemetryHook({
        ok: false,
        model_used: null,
        attempted_models: attemptedModels,
        status_code: finalStatus,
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
  const baseTtlMs = opts.cacheTtlMs ?? 95_000;
  // Single-anchor 5c bucketing on the evaluated side eliminates redundant yes+no spread misses,
  // while extended 120s veto caching avoids re-paying Gemini when it already vetoed ("wait") this 15m round!
  const candSide = ctx.quant_candidate?.side;
  const refAsk = candSide === "no" ? ctx.no_ask : ctx.yes_ask;
  const askBucket = refAsk != null ? Math.round(refAsk / 5) * 5 : "-";
  const cacheKey = `${ctx.series_ticker}::${ctx.ticker}::${askBucket}::${candSide ?? "-"}`;
  const latestTickerKey = `LATEST::${ctx.series_ticker}::${ctx.ticker}::${candSide ?? "-"}`;
  const roundVetoKey = `VETO::${ctx.series_ticker}::${ctx.ticker}::${candSide ?? "-"}`;
  const flightKey = `${ctx.series_ticker}::${ctx.ticker}::${candSide ?? "-"}`;

  const reprojectCachedEdges = (pred: AiPrediction): AiPrediction => {
    const fYes = pred.fair_prob_yes * 100;
    const fNo = (1 - pred.fair_prob_yes) * 100;
    const liveEdgeYes =
      ctx.yes_ask != null ? Number((fYes - ctx.yes_ask - kalshiFeeCentsApprox(ctx.yes_ask)).toFixed(1)) : pred.edge_yes_cents;
    const liveEdgeNo =
      ctx.no_ask != null ? Number((fNo - ctx.no_ask - kalshiFeeCentsApprox(ctx.no_ask)).toFixed(1)) : pred.edge_no_cents;
    return {
      ...pred,
      edge_yes_cents: liveEdgeYes,
      edge_no_cents: liveEdgeNo,
      cached: true,
    };
  };

  if (!opts.forceRefresh) {
    const nowCacheMs = Date.now();
    const bucketHit = aiCache.get(cacheKey);
    const latestHit = aiCache.get(latestTickerKey);
    // Prefer a newer recent (<45s) prediction on the same ticker if ask drifted slightly across a 5c bucket boundary
    if (
      latestHit &&
      nowCacheMs - latestHit.ts < Math.min(baseTtlMs, 45_000) &&
      (!bucketHit || latestHit.ts > bucketHit.ts)
    ) {
      recordGeminiCacheHit();
      return reprojectCachedEdges(latestHit.prediction);
    }
    if (bucketHit) {
      const effectiveTtl = bucketHit.prediction.decision === "wait" ? Math.max(baseTtlMs, 120_000) : baseTtlMs;
      if (nowCacheMs - bucketHit.ts < effectiveTtl) {
        recordGeminiCacheHit();
        return reprojectCachedEdges(bucketHit.prediction);
      }
    }
    const vetoCached = aiCache.get(roundVetoKey);
    if (vetoCached && nowCacheMs - vetoCached.ts < 120_000) {
      recordGeminiCacheHit();
      return reprojectCachedEdges(vetoCached.prediction);
    }
  }

  // Coalesce concurrent requests for the same market so user clicks + bot loop never pile up 503s
  const pending = aiInFlight.get(flightKey);
  if (pending) {
    return pending;
  }

  if (isGeminiMonthlySpendCapExhausted()) {
    return {
      ok: false,
      model: "circuit_breaker_429",
      ticker: ctx.ticker,
      decision: "wait",
      confidence: 0,
      fair_prob_yes: 0.5,
      suggested_contracts_mult: 1,
      recommended_tp_cents: 0,
      recommended_sl_cents: 0,
      risk_flags: ["429_MONTHLY_SPEND_CAP"],
      reasoning: "Gemini pausado por 429 monthly_spend_cap (loop cuantitativo activo sin degradación).",
      edge_yes_cents: 0,
      edge_no_cents: 0,
      generated_at: new Date().toISOString(),
      latency_ms: 0,
      cached: true,
      error: "429 monthly_spend_cap",
    };
  }

  const ai = getGeminiClient();
  const prompt = buildMarketPrompt(ctx);
  const t0 = Date.now();

  const job = (async (): Promise<AiPrediction> => {
    const { text: rawText, modelUsed } = await generateStructuredJsonWithRetry(
      ai,
      prompt,
      {
        type: Type.OBJECT,
        properties: {
          decision: { type: Type.STRING, description: "yes, no, or wait" },
          confidence: { type: Type.NUMBER, description: "0-100" },
          fair_prob_yes: { type: Type.NUMBER, description: "0.01-0.99 P(YES)" },
          suggested_contracts_mult: { type: Type.NUMBER, description: "0.5-1.5" },
          recommended_tp_cents: { type: Type.NUMBER, description: "0 or 10-25" },
          recommended_sl_cents: { type: Type.NUMBER, description: "0 or 14-24" },
          risk_flags: { type: Type.ARRAY, items: { type: Type.STRING }, description: "1-2 short tags ES" },
          reasoning: { type: Type.STRING, description: "Spanish <160 chars" },
        },
        required: ["decision", "confidence", "fair_prob_yes", "suggested_contracts_mult", "reasoning"],
      },
      { systemInstruction: MARKET_TRADER_SYSTEM_INSTRUCTION }
    );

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

    const savedTs = Date.now();
    aiCache.set(cacheKey, { ts: savedTs, prediction: result });
    aiCache.set(latestTickerKey, { ts: savedTs, prediction: result });
    if (result.decision === "wait") {
      aiCache.set(roundVetoKey, { ts: savedTs, prediction: result });
    } else {
      aiCache.delete(roundVetoKey);
    }
    while (aiCache.size > 80) {
      const oldestKey = aiCache.keys().next().value;
      if (!oldestKey) break;
      aiCache.delete(oldestKey);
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

/** Una fila de backtest tal como la recibe el asesor (ranking por régimen o mezclado). */
export interface AdvisorBacktestRow {
  key: string;
  label: string;
  trades: number;
  win_rate: number;
  profit_factor: number;
  net_pnl: number;
  max_drawdown: number;
  /** Estado del ranking (tarea 2): ranked | insufficient_data | no_data. */
  status?: string;
  /** Clave canónica si es duplicado empírico (tarea 10). */
  duplicate_of?: string | null;
  /** PnL neto por ronda (tarea 1). */
  pnl_per_round?: number;
  /** Intervalo de confianza Wilson 95% del win rate. */
  win_rate_ci_low?: number;
  win_rate_ci_high?: number;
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
  backtest_rows?: AdvisorBacktestRow[];
  /** Ventana y tamaño del backtest que generó las filas (tarea 8a). */
  backtest_window?: {
    hours: number;
    usd_per_trade: number;
    window_start: string | null;
    window_end: string | null;
  };
  /**
   * Régimen actual (America/Chicago). Por defecto getRegime(Date.now()).
   * La recomendación solo vale para este régimen.
   */
  current_regime?: Regime;
  /**
   * Números del backtest SEPARADOS por régimen (por régimen, 30-nov-2026).
   * Cuando se pasa, el prompt usa SOLO esta sección y NO la mezclada
   * (`backtest_rows`): Gemini nunca debe recomendar por números mezclados.
   * El régimen sin filas se marca "SIN DATOS" explícitamente.
   */
  backtest_by_regime?: {
    weekday?: AdvisorBacktestRow[];
    weekend?: AdvisorBacktestRow[];
  };
  invoker?: GeminiModelInvoker;
}): Promise<AiStrategyRecommendation> {
  const currentRegime: Regime = params.current_regime ?? getRegime(Date.now());
  const byRegime = params.backtest_by_regime ?? null;
  const advKey = `${params.series_ticker}::${params.regime}::${params.spread_cents}::${currentRegime}::${byRegime ? `wd${byRegime.weekday?.length ?? 0}/we${byRegime.weekend?.length ?? 0}` : `mixed${params.backtest_rows?.length ?? 0}`}::${params.backtest_window?.hours ?? 0}h::$${params.backtest_window?.usd_per_trade ?? 0}`;
  if (!params.invoker) {
    const cachedAdv = advisorCache.get(advKey);
    if (cachedAdv && Date.now() - cachedAdv.ts < 90_000) {
      return cachedAdv.recommendation;
    }

    const pendingAdv = advisorInFlight.get(advKey);
    if (pendingAdv) {
      return pendingAdv;
    }
  }

  const ai = params.invoker ? null : getGeminiClient();
  // Never recommend presets marked "discarded" (e.g., passive maker or chop_reversion / caza_latigazos) in LIVE 15m trading
  const availableKeys = Object.keys(PRESETS_CFG).filter(
    (k) => PRESETS_CFG[k]?.recommendation_status !== "discarded"
  );
  const allowedKeySet = new Set(availableKeys);
  const presetCatalog = availableKeys
    .map((k) => {
      const p = PRESETS_CFG[k];
      return `- ${k}: ${p.label} | strat=${p.strategy_mode} | prob=${p.prob_model} | edge>=${p.min_edge_cents}c | TP=${p.tp_cents}c SL=${p.sl_cents}c | maker=${p.maker_entry}`;
    })
    .join("\n");

  const btWindow = params.backtest_window ?? null;
  // Tarea 8a: el prompt lleva el ranking COMPLETO con trades, win rate
  // (+IC Wilson), PF, Max DD, PnL por ronda y estado de muestra, para
  // que Gemini se base en los mismos datos que el ranking.
  const formatAdvisorRows = (rows: AdvisorBacktestRow[]): string =>
    rows
      .filter((r) => allowedKeySet.has(r.key))
      .slice(0, 12)
      .map((r) => {
        const ci =
          r.win_rate_ci_low !== undefined && r.win_rate_ci_high !== undefined
            ? ` IC95 ${r.win_rate_ci_low}–${r.win_rate_ci_high}%`
            : "";
        const ppr = r.pnl_per_round !== undefined ? `, PnL/ronda=$${r.pnl_per_round.toFixed(4)}` : "";
        const status =
          r.status === "no_data"
            ? " [SIN DATOS: 0 trades — NO rankeable]"
            : r.status === "insufficient_data"
            ? ` [DATOS INSUFICIENTES: ${r.trades} trades < 30 — NO rankeable]`
            : "";
        const dup = r.duplicate_of ? ` [mismo comportamiento que ${r.duplicate_of}]` : "";
        return `- ${r.key} (${r.label}): trades=${r.trades}, WR=${r.win_rate}%${ci}, PF=${r.profit_factor}, PnL=${r.net_pnl >= 0 ? "+" : ""}$${r.net_pnl.toFixed(2)}${ppr}, DD=$${r.max_drawdown.toFixed(2)}${status}${dup}`;
      })
      .join("\n");
  const btSummary = formatAdvisorRows(params.backtest_rows || []);
  // Por régimen (30-nov-2026): cuando llegan números separados por
  // régimen, el prompt lleva SOLO esta sección y NUNCA la mezclada. El
  // régimen sin datos se marca "SIN DATOS" para ese régimen.
  const btRegimeHeader = byRegime
    ? (() => {
        const windowTag = btWindow
          ? ` (${btWindow.hours}H, $${btWindow.usd_per_trade}/orden; métrica: PnL neto por ronda)`
          : "";
        const section = (label: string, rows?: AdvisorBacktestRow[]): string => {
          const body = formatAdvisorRows(rows || []);
          return `- ${label}${windowTag}:\n${body || "  SIN DATOS: no hay backtest de este régimen — NO corones ganador para este régimen"}`;
        };
        return (
          `\nRESULTADOS BACKTEST POR RÉGIMEN (America/Chicago; NUNCA mezcles semana y fin de semana):\n` +
          `${section("DÍAS DE SEMANA (lunes–viernes)", byRegime.weekday)}\n` +
          `${section("FIN DE SEMANA (sábado–domingo)", byRegime.weekend)}`
        );
      })()
    : null;
  const btHeader = btRegimeHeader
    ? btRegimeHeader
    : btWindow
      ? `\nRESULTADOS BACKTEST ${btWindow.hours}H (${btWindow.window_start || "?"} → ${btWindow.window_end || "?"}; tamaño $${btWindow.usd_per_trade}/orden; métrica: PnL neto por ronda):\n${btSummary}`
      : btSummary
        ? `\nRESULTADOS BACKTEST RECIENTE (ventana sin registrar — pide un backtest de 7 días antes de fiarte del ranking):\n${btSummary}`
        : "";

  const prompt = [
    `Eres un gestor cuantitativo seleccionando el mejor perfil de bot automático para Kalshi 15m (${params.series_ticker} · ${params.asset}).`,
    `CONDICIONES ACTUALES EN VIVO:`,
    `- Régimen: ${params.regime} | Macro 60m: ${params.macro_60m_label} (${params.macro_60m_score}%)`,
    `- Régimen actual (America/Chicago): ${currentRegime === "weekday" ? "días de semana (lunes–viernes)" : "fin de semana (sábado–domingo)"} — la recomendación solo vale para ESTE régimen`,
    `- ATR 1m: ${params.atr_pct.toFixed(3)}% | RSI(14): ${params.rsi.toFixed(1)} | Spread actual: ${params.spread_cents}c`,
    btHeader,
    `\nPERFILES APROBADOS DISPONIBLES (elige EXACTAMENTE una clave de esta lista; NUNCA recomiendes caza_latigazos ni maker):\n${presetCatalog}`,
    `\nREGLAS: (1) Basa tu recomendación en los números del backtest de arriba, no solo en el régimen. (2) Si ningún perfil llega a 30 trades, responde DATOS INSUFICIENTES y no corones ganador. (3) En "numbers_used" cita los números exactos que usaste (perfil, trades, WR, PF, PnL). (4) Tu recomendación es ASESORÍA: no cambia el perfil por sí sola. (5) NUNCA recomiendes a partir de números mezclados de semana y fin de semana: usa SOLO los números del régimen actual (${currentRegime}); si el régimen actual marca SIN DATOS, responde DATOS INSUFICIENTES y no corones ganador.`,
    `\nDevuelve el mejor perfil aprobado para maximizar expectativa neta con drawdown controlado y explica brevemente en español.`,
  ]
    .filter(Boolean)
    .join("\n");

  const job = (async (): Promise<AiStrategyRecommendation> => {
    const { text: rawText, modelUsed } = await generateStructuredJsonWithRetry(
      ai,
      prompt,
      {
        type: Type.OBJECT,
        properties: {
          recommended_preset: {
            type: Type.STRING,
            enum: availableKeys,
            description: "One exact approved preset key from the catalog",
          },
          confidence: { type: Type.NUMBER, description: "Confidence 50-95 (puntaje declarado, NO probabilidad calibrada)" },
          market_regime_note: { type: Type.STRING, description: "Short regime summary under 80 chars" },
          reasoning: { type: Type.STRING, description: "Concise rationale in Spanish under 240 chars" },
          numbers_used: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Exact backtest numbers cited for this pick, e.g. 'micro: trades=60, WR=65%, PF=1.4, PnL=+$12.00'. Empty only if no backtest rows were provided.",
          },
          suggested_min_edge_cents: { type: Type.NUMBER },
          suggested_tp_cents: { type: Type.NUMBER },
          suggested_sl_cents: { type: Type.NUMBER },
          suggested_maker_entry: { type: Type.NUMBER },
        },
        required: ["recommended_preset", "confidence", "market_regime_note", "reasoning", "numbers_used"],
      },
      params.invoker ? { invoker: params.invoker } : {}
    );

    let parsed: any;
    try {
      parsed = JSON.parse(rawText || "{}");
    } catch {
      throw new Error("Gemini devolvió un formato JSON inválido en el asesor de estrategia.");
    }
    const rawKey = String(parsed.recommended_preset || "ai_hibrido").trim();
    const chosenKey = allowedKeySet.has(rawKey) ? rawKey : "ai_hibrido";
    const presetObj = PRESETS_CFG[chosenKey];
    // Tarea 8a: solo se aceptan números citados que correspondan a filas
    // reales del backtest enviado (perfil presente en las filas); el resto
    // se descarta para que Gemini no invente cifras. Con números por
    // régimen, las filas válidas son la unión de ambos regímenes.
    const rowKeys = new Set([
      ...(params.backtest_rows || []).map((r) => r.key),
      ...((byRegime?.weekday || []).map((r) => r.key)),
      ...((byRegime?.weekend || []).map((r) => r.key)),
    ]);
    const numbersUsed = Array.isArray(parsed.numbers_used)
      ? parsed.numbers_used
          .map((s: unknown) => String(s || "").slice(0, 200))
          .filter((s: string) => s.length > 0 && [...rowKeys].some((k) => s.includes(k)))
          .slice(0, 5)
      : [];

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
          ? Math.max(5, Math.min(20, Math.round(Number(parsed.suggested_min_edge_cents))))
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
      numbers_used: numbersUsed,
      backtest_window: btWindow,
      regime: currentRegime,
    };

    if (!params.invoker) {
      advisorCache.set(advKey, { ts: Date.now(), recommendation });
      if (advisorCache.size > 30) {
        const oldest = advisorCache.keys().next().value;
        if (oldest) advisorCache.delete(oldest);
      }
    }
    return recommendation;
  })();

  if (params.invoker) {
    return job;
  }
  advisorInFlight.set(advKey, job);
  try {
    return await job;
  } finally {
    if (advisorInFlight.get(advKey) === job) {
      advisorInFlight.delete(advKey);
    }
  }
}
