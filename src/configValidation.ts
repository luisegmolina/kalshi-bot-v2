import type { BotConfig } from "./database.js";
import {
  HARD_MAX_SIMULTANEOUS_POSITIONS,
  normalizeEnabledSeries,
  VALID_15M_SERIES_SET,
} from "./kalshiSeries.js";
import { VALID_PROB_MODELS } from "./probModels.js";
import {
  HARD_MAX_CONTRACTS_PER_ORDER,
  HARD_MAX_ORDER_USD,
  VALID_LIQUIDITY_GUARD_MODES,
  VALID_SIZING_MODES,
  type LiquidityGuardMode,
  type SizingMode,
} from "./positionSizing.js";

export const VALID_SERIES_TICKERS = VALID_15M_SERIES_SET;

export const VALID_STRATEGY_MODES = new Set<string>([
  "ai_quant_hybrid",
  "pro_context",
  "pro_quant",
  "round_winner",
  "smart_15m_automaton",
  "endgame_safe",
  "chop_reversion",
  "copilot_manual",
  "copilot_endgame",
  "ai_gemini",
  "auto_hybrid",
  "auto_trend",
  "auto_reversion",
  "manual",
]);

export const VALID_MANUAL_POS_SL_MODES = new Set<string>([
  "target_break",
  "hold_settlement",
  "normal_sl",
]);

export interface ConfigValidationInput {
  series_ticker: string;
  strategy_mode: string;
  min_price_cents: number;
  max_price_cents: number;
  min_minutes_left: number;
  max_minutes_left: number;
  contracts_per_trade: number;
  poll_interval_sec: number;
  max_daily_spend_usd: number;
  max_trades_per_market: number;
  kelly_fraction: number;
  rsi_oversold: number;
  rsi_overbought: number;
  trade_start_hour: number;
  trade_end_hour: number;
  tp_cents: number;
  sl_cents: number;
  min_edge_cents: number;
  max_spread_cents: number;
  min_atr_pct: number;
  max_atr_pct: number;
  maker_timeout_sec: number;
  reentry_cooldown_sec: number;
  max_daily_loss_usd: number;
  max_daily_profit_usd: number;
  ai_min_confidence: number;
  multi_series_scan?: number;
  enabled_series?: string[];
  max_total_open_positions?: number;
  sizing_mode?: string;
  order_size_pct?: number;
  order_size_usd?: number;
  max_order_usd?: number;
  liquidity_guard_mode?: string;
  max_book_impact_cents?: number;
  manual_pos_sl_mode?: string;
  endgame_size_mult?: number;
  midround_min_minutes?: number;
  midround_min_strike_atr?: number;
}

/**
 * Validates core bot trading parameters before saving to disk.
 * Returns null if valid, or a user-facing Spanish error string if invalid.
 */
export function validateBotConfigInput(v: ConfigValidationInput): string | null {
  const seriesUpper = String(v.series_ticker || "").trim().toUpperCase();
  if (!VALID_SERIES_TICKERS.has(seriesUpper)) {
    return "Serie 15m inválida (elige un mercado de 15 minutos soportado en Kalshi).";
  }
  if (!VALID_STRATEGY_MODES.has(v.strategy_mode)) {
    return "Estrategia inválida.";
  }
  if (!(1 <= v.min_price_cents && v.min_price_cents < v.max_price_cents && v.max_price_cents <= 99)) {
    return "Rango de precios inválido (requiere 1 <= mín < máx <= 99).";
  }
  if (!(0.0 <= v.min_minutes_left && v.min_minutes_left < v.max_minutes_left && v.max_minutes_left <= 15.0)) {
    return "Ventana de minutos inválida (requiere 0 <= mín < máx <= 15).";
  }
  if (!(1 <= v.contracts_per_trade && v.contracts_per_trade <= HARD_MAX_CONTRACTS_PER_ORDER)) {
    return `Contratos base fuera de rango (1 a ${HARD_MAX_CONTRACTS_PER_ORDER.toLocaleString("en-US")}).`;
  }
  if (!Number.isFinite(v.poll_interval_sec) || v.poll_interval_sec < 1 || v.poll_interval_sec > 300) {
    return "Intervalo de escaneo inválido (1 a 300s).";
  }
  if (!Number.isFinite(v.max_daily_spend_usd) || v.max_daily_spend_usd < 0 || !(1 <= v.max_trades_per_market && v.max_trades_per_market <= 10)) {
    return "Límite diario o máximo de trades por mercado inválido.";
  }
  if (!(0.05 <= v.kelly_fraction && v.kelly_fraction <= 0.5) || !(v.rsi_oversold < v.rsi_overbought)) {
    return "Fracción Kelly (0.05–0.50) o umbrales RSI inválidos.";
  }
  if (!(0 <= v.trade_start_hour && v.trade_start_hour <= 23 && 0 <= v.trade_end_hour && v.trade_end_hour <= 23)) {
    return "Horario local inválido (0 a 23).";
  }
  if (!(0 <= v.tp_cents && v.tp_cents <= 90 && 0 <= v.sl_cents && v.sl_cents <= 90)) {
    return "TP/SL fuera de rango (0 a 90¢).";
  }
  if (!(1 <= v.min_edge_cents && v.min_edge_cents <= 40 && 1 <= v.max_spread_cents && v.max_spread_cents <= 30)) {
    return "Edge mínimo (1–40¢) o Spread máximo (1–30¢) inválido.";
  }
  if (!(0.005 <= v.min_atr_pct && v.min_atr_pct <= 2.0) || !(0.0 <= v.max_atr_pct && v.max_atr_pct <= 5.0)) {
    return "Rango de ATR inválido.";
  }
  if (v.max_atr_pct > 0 && v.min_atr_pct > v.max_atr_pct) {
    return "ATR mínimo no puede ser mayor que ATR máximo.";
  }
  if (!(4 <= v.maker_timeout_sec && v.maker_timeout_sec <= 30 && 0 <= v.reentry_cooldown_sec && v.reentry_cooldown_sec <= 900)) {
    return "Timeout Maker (4–30s) o Cooldown (0–900s) inválido.";
  }
  if (!Number.isFinite(v.max_daily_loss_usd) || v.max_daily_loss_usd < 0 || !Number.isFinite(v.max_daily_profit_usd) || v.max_daily_profit_usd < 0) {
    return "Límites diarios de ganancia/pérdida inválidos.";
  }
  if (!Number.isFinite(v.ai_min_confidence) || v.ai_min_confidence < 40 || v.ai_min_confidence > 95) {
    return "Confianza mínima IA fuera de rango (40 a 95%).";
  }
  if (
    v.max_total_open_positions !== undefined &&
    (!Number.isFinite(v.max_total_open_positions) ||
      v.max_total_open_positions < 1 ||
      v.max_total_open_positions > HARD_MAX_SIMULTANEOUS_POSITIONS)
  ) {
    return `Máximo de posiciones simultáneas fuera de rango (1 a ${HARD_MAX_SIMULTANEOUS_POSITIONS}).`;
  }
  if (v.enabled_series !== undefined) {
    if (!Array.isArray(v.enabled_series) || v.enabled_series.length < 1) {
      return "Selecciona al menos 1 mercado de 15 minutos para operar.";
    }
    for (const item of v.enabled_series) {
      if (!VALID_SERIES_TICKERS.has(String(item || "").trim().toUpperCase())) {
        return `Mercado 15m no soportado en la selección: ${item}`;
      }
    }
  }
  if (v.sizing_mode !== undefined && !VALID_SIZING_MODES.has(v.sizing_mode as SizingMode)) {
    return "Modo de tamaño inválido (usa pct_balance, usd o contracts).";
  }
  if (v.order_size_pct !== undefined && (!Number.isFinite(v.order_size_pct) || v.order_size_pct < 0.25 || v.order_size_pct > 50)) {
    return "Porcentaje por operación fuera de rango (0.25% a 50%).";
  }
  if (v.order_size_usd !== undefined && (!Number.isFinite(v.order_size_usd) || v.order_size_usd < 1 || v.order_size_usd > HARD_MAX_ORDER_USD)) {
    return `Monto fijo USD fuera de rango ($1 a $${HARD_MAX_ORDER_USD.toLocaleString("en-US")}).`;
  }
  if (v.max_order_usd !== undefined && (!Number.isFinite(v.max_order_usd) || v.max_order_usd < 1 || v.max_order_usd > HARD_MAX_ORDER_USD)) {
    return `Tope máximo por operación fuera de rango ($1 a $${HARD_MAX_ORDER_USD.toLocaleString("en-US")}).`;
  }
  if (v.liquidity_guard_mode !== undefined && !VALID_LIQUIDITY_GUARD_MODES.has(v.liquidity_guard_mode as LiquidityGuardMode)) {
    return "Modo anti-barrido inválido (usa maker_overflow, cap_to_book u off).";
  }
  if (v.max_book_impact_cents !== undefined && (!Number.isFinite(v.max_book_impact_cents) || v.max_book_impact_cents < 0 || v.max_book_impact_cents > 5)) {
    return "Impacto máximo en libro fuera de rango (0 a 5¢).";
  }
  if (v.manual_pos_sl_mode !== undefined && !VALID_MANUAL_POS_SL_MODES.has(v.manual_pos_sl_mode)) {
    return "Modo de protección para órdenes manuales inválido.";
  }
  if (v.endgame_size_mult !== undefined && (!Number.isFinite(v.endgame_size_mult) || v.endgame_size_mult < 0.5 || v.endgame_size_mult > 4.0)) {
    return "Multiplicador de capital Endgame fuera de rango (0.5x a 4.0x).";
  }
  if (
    v.midround_min_minutes !== undefined &&
    (!Number.isFinite(v.midround_min_minutes) || v.midround_min_minutes < 2.0 || v.midround_min_minutes > 12.0)
  ) {
    return "Corte mínimo Mid-Round anti-gamma fuera de rango (2.0m a 12.0m).";
  }
  if (
    v.midround_min_strike_atr !== undefined &&
    (!Number.isFinite(v.midround_min_strike_atr) || v.midround_min_strike_atr < 0.05 || v.midround_min_strike_atr > 2.5)
  ) {
    return "Colchón mínimo Strike Mid-Round fuera de rango (0.05× a 2.50× ATR).";
  }
  return null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Merges and sanitizes raw custom-preset parameters on top of currentCfg so applying
 * a saved custom preset can never inject invalid or out-of-range values into BotConfig.
 */
export function sanitizeCustomPresetSettings(
  currentCfg: BotConfig,
  rawSettings: Record<string, any>
): Partial<BotConfig> {
  const merged: Partial<BotConfig> = { ...currentCfg };
  const num = (k: keyof BotConfig, fallback: number): number => {
    const v = rawSettings[k];
    if (v === undefined || v === null || v === "") return fallback;
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const rsiOs = clamp(num("rsi_oversold", currentCfg.rsi_oversold), 5, 49);
  const rsiOb = clamp(num("rsi_overbought", currentCfg.rsi_overbought), Math.max(51, rsiOs + 2), 95);
  const minPx = Math.trunc(clamp(num("min_price_cents", currentCfg.min_price_cents), 1, 98));
  const maxPx = Math.trunc(clamp(num("max_price_cents", currentCfg.max_price_cents), minPx + 1, 99));
  const minMin = clamp(num("min_minutes_left", currentCfg.min_minutes_left), 0, 14.5);
  const maxMin = clamp(num("max_minutes_left", currentCfg.max_minutes_left), Math.min(15, minMin + 0.5), 15);
  const minAtr = clamp(num("min_atr_pct", currentCfg.min_atr_pct), 0.005, 2.0);
  const rawMaxAtr = clamp(num("max_atr_pct", currentCfg.max_atr_pct), 0, 5.0);
  const maxAtr = rawMaxAtr > 0 && rawMaxAtr < minAtr ? minAtr : rawMaxAtr;

  merged.rsi_oversold = rsiOs;
  merged.rsi_overbought = rsiOb;
  merged.min_price_cents = minPx;
  merged.max_price_cents = maxPx;
  merged.min_minutes_left = minMin;
  merged.max_minutes_left = maxMin;
  merged.contracts_per_trade = Math.trunc(
    clamp(num("contracts_per_trade", currentCfg.contracts_per_trade), 1, HARD_MAX_CONTRACTS_PER_ORDER)
  );
  merged.max_daily_spend_usd = Math.max(0, num("max_daily_spend_usd", currentCfg.max_daily_spend_usd));
  merged.max_trades_per_market = Math.trunc(clamp(num("max_trades_per_market", currentCfg.max_trades_per_market), 1, 10));
  merged.max_daily_trades_per_series = Math.trunc(
    clamp(num("max_daily_trades_per_series", currentCfg.max_daily_trades_per_series ?? 18), 1, 200)
  );
  merged.dynamic_trades_by_volatility = num("dynamic_trades_by_volatility", currentCfg.dynamic_trades_by_volatility ?? 1) ? 1 : 0;
  merged.poll_interval_sec = Math.trunc(clamp(num("poll_interval_sec", currentCfg.poll_interval_sec), 1, 300));
  merged.tp_cents = Math.trunc(clamp(num("tp_cents", currentCfg.tp_cents), 0, 90));
  merged.sl_cents = Math.trunc(clamp(num("sl_cents", currentCfg.sl_cents), 0, 90));
  merged.min_edge_cents = clamp(num("min_edge_cents", currentCfg.min_edge_cents), 1, 40);
  merged.max_spread_cents = Math.trunc(clamp(num("max_spread_cents", currentCfg.max_spread_cents), 1, 30));
  merged.use_kelly = num("use_kelly", currentCfg.use_kelly) ? 1 : 0;
  merged.kelly_fraction = clamp(num("kelly_fraction", currentCfg.kelly_fraction), 0.05, 0.5);
  merged.min_atr_pct = minAtr;
  merged.max_atr_pct = maxAtr;
  merged.max_daily_loss_usd = Math.max(0, num("max_daily_loss_usd", currentCfg.max_daily_loss_usd));
  merged.max_daily_profit_usd = Math.max(0, num("max_daily_profit_usd", currentCfg.max_daily_profit_usd));
  merged.reentry_cooldown_sec = Math.trunc(clamp(num("reentry_cooldown_sec", currentCfg.reentry_cooldown_sec), 0, 900));
  merged.maker_entry = num("maker_entry", currentCfg.maker_entry) ? 1 : 0;
  merged.maker_timeout_sec = Math.trunc(clamp(num("maker_timeout_sec", currentCfg.maker_timeout_sec), 4, 30));
  merged.trade_start_hour = Math.trunc(clamp(num("trade_start_hour", currentCfg.trade_start_hour), 0, 23));
  merged.trade_end_hour = Math.trunc(clamp(num("trade_end_hour", currentCfg.trade_end_hour), 0, 23));
  merged.auto_schedule_start = num("auto_schedule_start", currentCfg.auto_schedule_start ?? 1) ? 1 : 0;
  merged.multi_series_scan = num("multi_series_scan", currentCfg.multi_series_scan ?? 0) ? 1 : 0;
  if (rawSettings.enabled_series !== undefined) {
    merged.enabled_series = normalizeEnabledSeries(rawSettings.enabled_series, currentCfg.series_ticker);
  } else if (Array.isArray(currentCfg.enabled_series)) {
    merged.enabled_series = normalizeEnabledSeries(currentCfg.enabled_series, currentCfg.series_ticker);
  }
  merged.max_total_open_positions = Math.trunc(
    clamp(num("max_total_open_positions", currentCfg.max_total_open_positions ?? 6), 1, HARD_MAX_SIMULTANEOUS_POSITIONS)
  );
  merged.ai_min_confidence = Math.trunc(clamp(num("ai_min_confidence", currentCfg.ai_min_confidence), 40, 95));
  merged.order_size_pct = Number(clamp(num("order_size_pct", currentCfg.order_size_pct ?? 4), 0.25, 50).toFixed(2));
  merged.order_size_usd = Number(clamp(num("order_size_usd", currentCfg.order_size_usd ?? 100), 1, HARD_MAX_ORDER_USD).toFixed(2));
  merged.max_order_usd = Number(clamp(num("max_order_usd", currentCfg.max_order_usd ?? HARD_MAX_ORDER_USD), 1, HARD_MAX_ORDER_USD).toFixed(2));
  merged.max_book_impact_cents = Math.trunc(clamp(num("max_book_impact_cents", currentCfg.max_book_impact_cents ?? 1), 0, 5));
  merged.midround_gamma_shield_enabled = num("midround_gamma_shield_enabled", currentCfg.midround_gamma_shield_enabled ?? 1) ? 1 : 0;
  merged.midround_min_minutes = Number(clamp(num("midround_min_minutes", currentCfg.midround_min_minutes ?? 5.5), 2.0, 12.0).toFixed(2));
  merged.midround_min_strike_atr = Number(clamp(num("midround_min_strike_atr", currentCfg.midround_min_strike_atr ?? 0.35), 0.05, 2.5).toFixed(2));
  merged.copilot_endgame_only = num("copilot_endgame_only", currentCfg.copilot_endgame_only ?? 0) ? 1 : 0;
  merged.auto_scale_daily_locks = num("auto_scale_daily_locks", currentCfg.auto_scale_daily_locks ?? 0) ? 1 : 0;
  merged.pre_endgame_discount_enabled = num("pre_endgame_discount_enabled", currentCfg.pre_endgame_discount_enabled ?? 1) ? 1 : 0;
  merged.winner_endgame_addons_enabled = num("winner_endgame_addons_enabled", currentCfg.winner_endgame_addons_enabled ?? 1) ? 1 : 0;
  merged.elastic_tp_enabled = num("elastic_tp_enabled", currentCfg.elastic_tp_enabled ?? 1) ? 1 : 0;
  merged.endgame_maker_snipe_enabled = num("endgame_maker_snipe_enabled", currentCfg.endgame_maker_snipe_enabled ?? 1) ? 1 : 0;

  if (rawSettings.sizing_mode && VALID_SIZING_MODES.has(String(rawSettings.sizing_mode) as SizingMode)) {
    merged.sizing_mode = String(rawSettings.sizing_mode) as SizingMode;
  }
  if (rawSettings.liquidity_guard_mode && VALID_LIQUIDITY_GUARD_MODES.has(String(rawSettings.liquidity_guard_mode) as LiquidityGuardMode)) {
    merged.liquidity_guard_mode = String(rawSettings.liquidity_guard_mode) as LiquidityGuardMode;
  }
  if (rawSettings.series_ticker) {
    const s = String(rawSettings.series_ticker).trim().toUpperCase();
    if (VALID_SERIES_TICKERS.has(s)) merged.series_ticker = s;
  }
  if (rawSettings.strategy_mode) {
    const st = String(rawSettings.strategy_mode).trim();
    if (VALID_STRATEGY_MODES.has(st)) merged.strategy_mode = st;
  }
  const pmCandidate = String(rawSettings.prob_model || "");
  if (pmCandidate && VALID_PROB_MODELS.has(pmCandidate as any)) {
    merged.prob_model = pmCandidate;
  }
  if (rawSettings.side === "yes" || rawSettings.side === "no") {
    merged.side = rawSettings.side;
  }

  // Never allow named strategy presets to capture or overwrite API keys, environment mode, or user identity
  delete merged.user_id;
  delete merged.mode;
  delete merged.api_key_id;
  delete merged.private_key_pem;
  delete merged.demo_api_key_id;
  delete merged.demo_private_key_pem;
  delete merged.live_api_key_id;
  delete merged.live_private_key_pem;
  delete merged.ntfy_topic;

  return merged;
}
