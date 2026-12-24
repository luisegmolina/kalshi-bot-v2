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
import { getProfileSlBounds } from "./presets.js";

export const VALID_SERIES_TICKERS = VALID_15M_SERIES_SET;

export const VALID_STRATEGY_MODES = new Set<string>([
  "ai_quant_hybrid",
  "pro_context",
  "pro_quant",
  "round_winner",
  "smart_15m_automaton",
  "endgame_safe",
  "chop_reversion",
  "weekend_overreaction",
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

export interface NumericParseOptions {
  min?: number;
  max?: number;
  decimals?: number;
  label?: string;
}

export interface NumericParseResult {
  ok: boolean;
  value: number;
  error?: string;
}

const STRICT_DECIMAL_RE = /^-?\d+(?:[.,]\d+)?$/;
const MAX_NUMERIC_STR_LEN = 32;
const ABS_NUMERIC_CEILING = 1_000_000_000;

/**
 * Eliminates IEEE-754 floating-point drift (e.g. `0.1 + 0.2 -> 0.3`, `-0 -> 0`)
 * at the specified decimal precision.
 */
export function roundCleanFloat(val: number, decimals = 4): number {
  if (!Number.isFinite(val) || val === 0) return 0;
  const d = Math.max(0, Math.min(8, Math.trunc(decimals)));
  if (d === 0) {
    const r = Math.round(val);
    return r === 0 ? 0 : r;
  }
  const factor = Math.pow(10, d);
  const rounded = Math.round((val + Math.sign(val) * 1e-12) * factor) / factor;
  return rounded === 0 ? 0 : Number(rounded.toFixed(d));
}

/**
 * Converts a dollar float safely into integer cents without binary float drift
 * (`19.99 * 100 -> 1999`, `0.1 + 0.2 -> 30`).
 */
export function usdToCentsExact(usd: number): number {
  if (!Number.isFinite(usd) || usd === 0) return 0;
  const c = Math.round((usd + Math.sign(usd) * 1e-9) * 100);
  return c === 0 ? 0 : c;
}

export function centsToUsdExact(cents: number): number {
  if (!Number.isFinite(cents) || cents === 0) return 0;
  return roundCleanFloat(cents / 100, 2);
}

/**
 * Strictly parses a user-supplied floating-point number:
 * - Accepts Spanish comma `,` and English dot `.` decimal separators (`"3,9"`, `"0,25"`, `"20.5"`).
 * - Rejects `null`, `undefined`, booleans, arrays, objects, empty/whitespace strings,
 *   scientific notation (`"1e5"`, `1e308`), multiple separators (`"1.5.2"`, `"1,5,2"`),
 *   `NaN`, `±Infinity`, and strings > 32 chars.
 * - Normalizes `-0` to `0` and rounds to `opts.decimals` (default `4`).
 */
export function parseStrictFloat(raw: unknown, opts: NumericParseOptions = {}): NumericParseResult {
  const label = opts.label || "Valor numérico";
  if (raw === null || raw === undefined || typeof raw === "boolean" || typeof raw === "object" || typeof raw === "function" || typeof raw === "symbol" || typeof raw === "bigint") {
    return { ok: false, value: NaN, error: `${label}: formato inválido (ingresa un número válido).` };
  }

  let parsed: number;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || Math.abs(raw) > ABS_NUMERIC_CEILING) {
      return { ok: false, value: NaN, error: `${label}: valor numérico fuera de límite permitido.` };
    }
    // Reject scientific-notation extremes passed as raw numbers
    if (/[eE]/.test(String(raw)) && Math.abs(raw) >= 1e21) {
      return { ok: false, value: NaN, error: `${label}: no se permite notación científica.` };
    }
    parsed = raw === 0 ? 0 : raw;
  } else if (typeof raw === "string") {
    if (raw.length > MAX_NUMERIC_STR_LEN) {
      return { ok: false, value: NaN, error: `${label}: texto demasiado largo.` };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, value: NaN, error: `${label}: el campo no puede estar vacío.` };
    }
    if (!STRICT_DECIMAL_RE.test(trimmed)) {
      return { ok: false, value: NaN, error: `${label}: número inválido (usa dígitos y punto o coma decimal, ej. 3.9 o 3,9).` };
    }
    const normalized = trimmed.replace(",", ".");
    const num = Number(normalized);
    if (!Number.isFinite(num) || Math.abs(num) > ABS_NUMERIC_CEILING) {
      return { ok: false, value: NaN, error: `${label}: valor numérico fuera de límite.` };
    }
    parsed = num === 0 ? 0 : num;
  } else {
    return { ok: false, value: NaN, error: `${label}: tipo de dato no soportado.` };
  }

  const clean = roundCleanFloat(parsed, opts.decimals ?? 4);
  if (opts.min !== undefined && clean < opts.min - 1e-9) {
    return {
      ok: false,
      value: NaN,
      error: opts.max !== undefined
        ? `${label} fuera de rango (${opts.min} a ${opts.max}).`
        : `${label} debe ser mayor o igual a ${opts.min}.`,
    };
  }
  if (opts.max !== undefined && clean > opts.max + 1e-9) {
    return {
      ok: false,
      value: NaN,
      error: opts.min !== undefined
        ? `${label} fuera de rango (${opts.min} a ${opts.max}).`
        : `${label} debe ser menor o igual a ${opts.max}.`,
    };
  }
  return { ok: true, value: clean === 0 ? 0 : clean };
}

/**
 * Strictly parses an integer parameter (e.g. Kalshi tick cents `1..99`, contracts `1..25000`, hours `0..23`).
 * Rejects fractional values (`"15.5"`, `"15,5"`) while allowing exact integer representations (`15`, `"15"`).
 */
export function parseStrictInt(raw: unknown, opts: Omit<NumericParseOptions, "decimals"> = {}): NumericParseResult {
  const label = opts.label || "Valor entero";
  if (typeof raw === "string") {
    if (raw.length > MAX_NUMERIC_STR_LEN) {
      return { ok: false, value: NaN, error: `${label}: texto demasiado largo.` };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, value: NaN, error: `${label}: el campo no puede estar vacío.` };
    }
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, value: NaN, error: `${label}: debe ser un número entero sin decimales.` };
    }
  } else if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      return { ok: false, value: NaN, error: `${label}: debe ser un número entero exacto.` };
    }
  }
  const res = parseStrictFloat(raw, { ...opts, decimals: 0 });
  if (!res.ok) return res;
  const intVal = Math.trunc(res.value);
  return { ok: true, value: intVal === 0 ? 0 : intVal };
}

export interface FieldValidationSpec {
  kind: "int" | "float";
  min: number;
  max: number;
  decimals: number;
  labelEs: string;
  labelEn: string;
}

/**
 * Canonical validation specs mirrored between server (`src/configValidation.ts`) and client (`public/app-core.js`).
 */
export const CONFIG_NUMERIC_FIELD_SPECS: Record<string, FieldValidationSpec> = {
  ai_min_confidence: { kind: "float", min: 40, max: 95, decimals: 1, labelEs: "Confianza mínima IA (%)", labelEn: "Min AI confidence (%)" },
  poll_interval_sec: { kind: "float", min: 0.5, max: 300, decimals: 1, labelEs: "Escaneo rápido (seg)", labelEn: "Fast scan interval (s)" },
  maker_timeout_sec: { kind: "float", min: 2, max: 30, decimals: 1, labelEs: "Timeout Maker (seg)", labelEn: "Maker timeout (s)" },
  ioc_fallback_max_drift_cents: { kind: "int", min: 0, max: 2, decimals: 0, labelEs: "Drift máx fallback IOC (¢)", labelEn: "IOC fallback max drift (¢)" },
  reentry_cooldown_sec: { kind: "int", min: 0, max: 900, decimals: 0, labelEs: "Cooldown re-entrada (seg)", labelEn: "Re-entry cooldown (s)" },
  max_total_open_positions: { kind: "int", min: 1, max: HARD_MAX_SIMULTANEOUS_POSITIONS, decimals: 0, labelEs: "Máx posiciones simultáneas", labelEn: "Max simultaneous positions" },
  min_edge_cents: { kind: "float", min: 1, max: 40, decimals: 2, labelEs: "Edge mínimo (¢)", labelEn: "Min edge (¢)" },
  max_spread_cents: { kind: "int", min: 1, max: 30, decimals: 0, labelEs: "Spread máximo (¢)", labelEn: "Max spread (¢)" },
  min_price_cents: { kind: "int", min: 1, max: 98, decimals: 0, labelEs: "Precio mínimo (¢)", labelEn: "Min price (¢)" },
  max_price_cents: { kind: "int", min: 2, max: 99, decimals: 0, labelEs: "Precio máximo (¢)", labelEn: "Max price (¢)" },
  min_minutes_left: { kind: "float", min: 0, max: 14.5, decimals: 2, labelEs: "Minutos mínimos", labelEn: "Min minutes left" },
  max_minutes_left: { kind: "float", min: 0.5, max: 15, decimals: 2, labelEs: "Minutos máximos", labelEn: "Max minutes left" },
  tp_cents: { kind: "int", min: 0, max: 90, decimals: 0, labelEs: "Take Profit (¢)", labelEn: "Take Profit (¢)" },
  sl_cents: { kind: "int", min: 0, max: 90, decimals: 0, labelEs: "Stop Loss (¢)", labelEn: "Stop Loss (¢)" },
  endgame_size_mult: { kind: "float", min: 0.5, max: 4.0, decimals: 2, labelEs: "Multiplicador capital Endgame (x)", labelEn: "Endgame size multiplier (x)" },
  order_size_pct: { kind: "float", min: 0.25, max: 50, decimals: 2, labelEs: "Porcentaje por operación (%)", labelEn: "Order size (%)" },
  order_size_usd: { kind: "float", min: 1, max: HARD_MAX_ORDER_USD, decimals: 2, labelEs: "Monto fijo USD ($)", labelEn: "Fixed USD size ($)" },
  max_order_usd: { kind: "float", min: 1, max: HARD_MAX_ORDER_USD, decimals: 2, labelEs: "Tope máximo por orden ($)", labelEn: "Max order cap ($)" },
  contracts_per_trade: { kind: "int", min: 1, max: HARD_MAX_CONTRACTS_PER_ORDER, decimals: 0, labelEs: "Contratos base", labelEn: "Base contracts" },
  kelly_fraction: { kind: "float", min: 0.05, max: 0.5, decimals: 3, labelEs: "Fracción Kelly", labelEn: "Kelly fraction" },
  max_book_impact_cents: { kind: "int", min: 0, max: 5, decimals: 0, labelEs: "Impacto máximo en libro (¢)", labelEn: "Max book impact (¢)" },
  max_trades_per_market: { kind: "int", min: 1, max: 10, decimals: 0, labelEs: "Tope tratos / 15m", labelEn: "Max trades / 15m" },
  max_daily_trades_per_series: { kind: "int", min: 1, max: 200, decimals: 0, labelEs: "Máx tratos / serie día", labelEn: "Max daily trades / series" },
  max_daily_spend_usd: { kind: "float", min: 0, max: 1_000_000, decimals: 2, labelEs: "Gasto diario máximo ($)", labelEn: "Max daily spend ($)" },
  max_daily_loss_usd: { kind: "float", min: 0, max: 1_000_000, decimals: 2, labelEs: "Pérdida diaria máxima ($)", labelEn: "Max daily loss ($)" },
  max_daily_profit_usd: { kind: "float", min: 0, max: 1_000_000, decimals: 2, labelEs: "Meta ganancia día ($)", labelEn: "Daily profit goal ($)" },
  min_atr_pct: { kind: "float", min: 0.005, max: 2.0, decimals: 4, labelEs: "ATR mínimo (%)", labelEn: "Min ATR (%)" },
  max_atr_pct: { kind: "float", min: 0, max: 5.0, decimals: 4, labelEs: "ATR máximo (%)", labelEn: "Max ATR (%)" },
  trade_start_hour: { kind: "int", min: 0, max: 23, decimals: 0, labelEs: "Hora inicio", labelEn: "Start hour" },
  trade_end_hour: { kind: "int", min: 0, max: 23, decimals: 0, labelEs: "Hora fin", labelEn: "End hour" },
  rsi_oversold: { kind: "float", min: 5, max: 49, decimals: 2, labelEs: "RSI sobreventa", labelEn: "RSI oversold" },
  rsi_overbought: { kind: "float", min: 51, max: 95, decimals: 2, labelEs: "RSI sobrecompra", labelEn: "RSI overbought" },
  midround_min_minutes: { kind: "float", min: 2.0, max: 12.0, decimals: 2, labelEs: "Corte mínimo Mid-Round (min)", labelEn: "Mid-Round cutoff (min)" },
  midround_min_strike_atr: { kind: "float", min: 0.05, max: 2.5, decimals: 3, labelEs: "Colchón Strike Mid-Round (×ATR)", labelEn: "Mid-Round Strike cushion (×ATR)" },
  trailing_lock_activate_usd: { kind: "float", min: 0, max: 50_000, decimals: 2, labelEs: "Activación Candado Ganancias ($)", labelEn: "Trailing Lock activation ($)" },
  trailing_lock_keep_pct: { kind: "float", min: 20, max: 95, decimals: 1, labelEs: "Porcentaje guardado Candado (%)", labelEn: "Trailing Lock keep (%)" },
  parity_arb_max_combined_cents: { kind: "int", min: 85, max: 98, decimals: 0, labelEs: "Tope Paridad YES+NO (¢)", labelEn: "Parity YES+NO cap (¢)" },
  parity_arb_allocation_pct: { kind: "float", min: 5, max: 40, decimals: 1, labelEs: "Bolsa Arbitraje Paridad (%)", labelEn: "Parity Arb Allocation (%)" },
  edge_min_maker_cents: { kind: "float", min: 1, max: 40, decimals: 2, labelEs: "Edge mínimo Maker (¢)", labelEn: "Min Maker edge (¢)" },
  edge_min_taker_cents: { kind: "float", min: 1, max: 40, decimals: 2, labelEs: "Edge mínimo Taker (¢)", labelEn: "Min Taker edge (¢)" },
  anti_slippage_min_edge_cents: { kind: "float", min: 0, max: 40, decimals: 2, labelEs: "Edge mínimo anti-slippage (¢)", labelEn: "Anti-slippage min edge (¢)" },
  price_floor_maker_cents: { kind: "int", min: 1, max: 98, decimals: 0, labelEs: "Piso de precio Maker (¢)", labelEn: "Maker price floor (¢)" },
  price_floor_taker_cents: { kind: "int", min: 1, max: 98, decimals: 0, labelEs: "Piso de precio Taker (¢)", labelEn: "Taker price floor (¢)" },
  panic_threshold_cents: { kind: "float", min: 1, max: 30, decimals: 1, labelEs: "Umbral sacudida Panic-Fade (¢)", labelEn: "Panic-Fade shakeout threshold (¢)" },
  panic_window_sec: { kind: "int", min: 5, max: 120, decimals: 0, labelEs: "Ventana Panic-Fade (seg)", labelEn: "Panic-Fade window (s)" },
  panic_min_time_remaining_sec: { kind: "int", min: 60, max: 720, decimals: 0, labelEs: "Tiempo mínimo restante Panic-Fade (seg)", labelEn: "Panic-Fade min time remaining (s)" },
  cooldown_markets_after_loss: { kind: "int", min: 0, max: 20, decimals: 0, labelEs: "Cooldown mercados tras pérdida", labelEn: "Cooldown markets after loss" },
  shadow_vpin_toxic_threshold: { kind: "float", min: 0.4, max: 0.95, decimals: 2, labelEs: "Umbral toxicidad VPIN Shadow", labelEn: "Shadow VPIN toxic threshold" },
  shadow_maker_queue_penetration_cents: { kind: "int", min: 0, max: 3, decimals: 0, labelEs: "Penetración cola Maker Shadow (¢)", labelEn: "Shadow Maker queue penetration (¢)" },
};

/**
 * Parses a field from a request payload using `CONFIG_NUMERIC_FIELD_SPECS`, falling back
 * to `fallback` ONLY when the key is `undefined` (omitted), NEVER when blank `""` or invalid!
 */
export function parseConfigNumericField(
  rawBody: Record<string, unknown>,
  key: keyof typeof CONFIG_NUMERIC_FIELD_SPECS,
  fallback: number
): NumericParseResult {
  const spec = CONFIG_NUMERIC_FIELD_SPECS[key];
  const raw = rawBody[key];
  if (raw === undefined) {
    return { ok: true, value: roundCleanFloat(fallback, spec.decimals) };
  }
  if (spec.kind === "int") {
    return parseStrictInt(raw, { min: spec.min, max: spec.max, label: spec.labelEs });
  }
  return parseStrictFloat(raw, {
    min: spec.min,
    max: spec.max,
    decimals: spec.decimals,
    label: spec.labelEs,
  });
}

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
  ioc_fallback_max_drift_cents?: number;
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
  max_daily_trades_per_series?: number;
  trailing_lock_activate_usd?: number;
  trailing_lock_keep_pct?: number;
  parity_arb_max_combined_cents?: number;
  parity_arb_allocation_pct?: number;
  edge_min_maker_cents?: number;
  edge_min_taker_cents?: number;
  anti_slippage_min_edge_cents?: number;
  price_floor_maker_cents?: number;
  price_floor_taker_cents?: number;
  panic_threshold_cents?: number;
  panic_window_sec?: number;
  panic_min_time_remaining_sec?: number;
  cooldown_markets_after_loss?: number;
  shadow_vpin_toxic_threshold?: number;
  shadow_maker_queue_penetration_cents?: number;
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
  if (
    !Number.isInteger(v.min_price_cents) ||
    !Number.isInteger(v.max_price_cents) ||
    !(1 <= v.min_price_cents && v.min_price_cents < v.max_price_cents && v.max_price_cents <= 99)
  ) {
    return "Rango de precios inválido (requiere enteros 1 <= mín < máx <= 99¢).";
  }
  if (
    !Number.isFinite(v.min_minutes_left) ||
    !Number.isFinite(v.max_minutes_left) ||
    !(0.0 <= v.min_minutes_left && v.min_minutes_left < v.max_minutes_left && v.max_minutes_left <= 15.0)
  ) {
    return "Ventana de minutos inválida (requiere 0 <= mín < máx <= 15).";
  }
  if (!Number.isInteger(v.contracts_per_trade) || !(1 <= v.contracts_per_trade && v.contracts_per_trade <= HARD_MAX_CONTRACTS_PER_ORDER)) {
    return `Contratos base fuera de rango (1 a ${HARD_MAX_CONTRACTS_PER_ORDER.toLocaleString("en-US")}).`;
  }
  if (!Number.isFinite(v.poll_interval_sec) || v.poll_interval_sec < 0.5 || v.poll_interval_sec > 300) {
    return "Intervalo de escaneo inválido (0.5 a 300s).";
  }
  if (
    !Number.isFinite(v.max_daily_spend_usd) ||
    v.max_daily_spend_usd < 0 ||
    v.max_daily_spend_usd > 1_000_000 ||
    !Number.isInteger(v.max_trades_per_market) ||
    !(1 <= v.max_trades_per_market && v.max_trades_per_market <= 10)
  ) {
    return "Límite diario o máximo de trades por mercado inválido.";
  }
  if (
    v.max_daily_trades_per_series !== undefined &&
    (!Number.isInteger(v.max_daily_trades_per_series) || v.max_daily_trades_per_series < 1 || v.max_daily_trades_per_series > 200)
  ) {
    return "Máximo de tratos diarios por serie fuera de rango (1 a 200).";
  }
  if (
    !Number.isFinite(v.kelly_fraction) ||
    !(0.05 <= v.kelly_fraction && v.kelly_fraction <= 0.5) ||
    !Number.isFinite(v.rsi_oversold) ||
    !Number.isFinite(v.rsi_overbought) ||
    !(5 <= v.rsi_oversold && v.rsi_oversold < v.rsi_overbought && v.rsi_overbought <= 95)
  ) {
    return "Fracción Kelly (0.05–0.50) o umbrales RSI inválidos.";
  }
  if (
    !Number.isInteger(v.trade_start_hour) ||
    !Number.isInteger(v.trade_end_hour) ||
    !(0 <= v.trade_start_hour && v.trade_start_hour <= 23 && 0 <= v.trade_end_hour && v.trade_end_hour <= 23)
  ) {
    return "Horario local inválido (enteros de 0 a 23).";
  }
  if (
    !Number.isInteger(v.tp_cents) ||
    !Number.isInteger(v.sl_cents) ||
    !(0 <= v.tp_cents && v.tp_cents <= 90 && 0 <= v.sl_cents && v.sl_cents <= 90)
  ) {
    return "TP/SL fuera de rango (enteros de 0 a 90¢).";
  }
  const slBounds = getProfileSlBounds(v.strategy_mode);
  if (v.sl_cents < slBounds.min || v.sl_cents > slBounds.max) {
    return `Stop Loss fuera del rango validado para ${slBounds.labelEs} (${slBounds.min} a ${slBounds.max}¢).`;
  }
  if (
    !Number.isFinite(v.min_edge_cents) ||
    !(1 <= v.min_edge_cents && v.min_edge_cents <= 40) ||
    !Number.isInteger(v.max_spread_cents) ||
    !(1 <= v.max_spread_cents && v.max_spread_cents <= 30)
  ) {
    return "Edge mínimo (1–40¢) o Spread máximo (1–30¢) inválido.";
  }
  if (
    !Number.isFinite(v.min_atr_pct) ||
    !Number.isFinite(v.max_atr_pct) ||
    !(0.005 <= v.min_atr_pct && v.min_atr_pct <= 2.0) ||
    !(0.0 <= v.max_atr_pct && v.max_atr_pct <= 5.0)
  ) {
    return "Rango de ATR inválido.";
  }
  if (v.max_atr_pct > 0 && v.min_atr_pct > v.max_atr_pct) {
    return "ATR mínimo no puede ser mayor que ATR máximo.";
  }
  if (
    !Number.isFinite(v.maker_timeout_sec) ||
    !Number.isInteger(v.reentry_cooldown_sec) ||
    !(2 <= v.maker_timeout_sec && v.maker_timeout_sec <= 30 && 0 <= v.reentry_cooldown_sec && v.reentry_cooldown_sec <= 900)
  ) {
    return "Timeout Maker (2–30s) o Cooldown (0–900s) inválido.";
  }
  if (
    !Number.isFinite(v.max_daily_loss_usd) ||
    v.max_daily_loss_usd < 0 ||
    v.max_daily_loss_usd > 1_000_000 ||
    !Number.isFinite(v.max_daily_profit_usd) ||
    v.max_daily_profit_usd < 0 ||
    v.max_daily_profit_usd > 1_000_000
  ) {
    return "Límites diarios de ganancia/pérdida inválidos.";
  }
  if (!Number.isFinite(v.ai_min_confidence) || v.ai_min_confidence < 40 || v.ai_min_confidence > 95) {
    return "Confianza mínima IA fuera de rango (40 a 95%).";
  }
  if (
    v.max_total_open_positions !== undefined &&
    (!Number.isInteger(v.max_total_open_positions) ||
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
  if (
    v.max_book_impact_cents !== undefined &&
    (!Number.isInteger(v.max_book_impact_cents) || v.max_book_impact_cents < 0 || v.max_book_impact_cents > 5)
  ) {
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
  if (
    v.parity_arb_max_combined_cents !== undefined &&
    (!Number.isInteger(v.parity_arb_max_combined_cents) || v.parity_arb_max_combined_cents < 85 || v.parity_arb_max_combined_cents > 98)
  ) {
    return "Tope de paridad YES+NO fuera de rango (85¢ a 98¢).";
  }
  if (
    v.parity_arb_allocation_pct !== undefined &&
    (!Number.isFinite(v.parity_arb_allocation_pct) || v.parity_arb_allocation_pct < 5 || v.parity_arb_allocation_pct > 40)
  ) {
    return "Asignación máxima de Arbitraje Paridad fuera de rango (5% a 40%).";
  }
  if (
    v.trailing_lock_activate_usd !== undefined &&
    (!Number.isFinite(v.trailing_lock_activate_usd) || v.trailing_lock_activate_usd < 0 || v.trailing_lock_activate_usd > 50_000)
  ) {
    return "Activación del Candado de Ganancias fuera de rango ($0 a $50,000).";
  }
  if (
    v.trailing_lock_keep_pct !== undefined &&
    (!Number.isFinite(v.trailing_lock_keep_pct) || v.trailing_lock_keep_pct < 20 || v.trailing_lock_keep_pct > 95)
  ) {
    return "Porcentaje guardado del Candado fuera de rango (20% a 95%).";
  }
  if (
    v.edge_min_maker_cents !== undefined &&
    (!Number.isFinite(v.edge_min_maker_cents) || v.edge_min_maker_cents < 1 || v.edge_min_maker_cents > 40)
  ) {
    return "Edge mínimo Maker fuera de rango (1¢ a 40¢).";
  }
  if (
    v.edge_min_taker_cents !== undefined &&
    (!Number.isFinite(v.edge_min_taker_cents) || v.edge_min_taker_cents < 1 || v.edge_min_taker_cents > 40)
  ) {
    return "Edge mínimo Taker fuera de rango (1¢ a 40¢).";
  }
  if (
    v.anti_slippage_min_edge_cents !== undefined &&
    (!Number.isFinite(v.anti_slippage_min_edge_cents) || v.anti_slippage_min_edge_cents < 0 || v.anti_slippage_min_edge_cents > 40)
  ) {
    return "Edge mínimo anti-slippage no puede ser negativo (rango 0¢ a 40¢).";
  }
  if (
    v.price_floor_maker_cents !== undefined &&
    (!Number.isInteger(v.price_floor_maker_cents) || v.price_floor_maker_cents < 1 || v.price_floor_maker_cents > 98)
  ) {
    return "Piso de precio Maker fuera de rango (1¢ a 98¢).";
  }
  if (
    v.price_floor_taker_cents !== undefined &&
    (!Number.isInteger(v.price_floor_taker_cents) || v.price_floor_taker_cents < 1 || v.price_floor_taker_cents > 98)
  ) {
    return "Piso de precio Taker fuera de rango (1¢ a 98¢).";
  }
  if (
    v.price_floor_maker_cents !== undefined &&
    v.price_floor_taker_cents !== undefined &&
    v.price_floor_maker_cents > v.price_floor_taker_cents
  ) {
    return "Piso de precio Maker (¢) no puede ser mayor que el piso Taker (¢).";
  }
  if (
    v.panic_threshold_cents !== undefined &&
    (!Number.isFinite(v.panic_threshold_cents) || v.panic_threshold_cents < 1 || v.panic_threshold_cents > 30)
  ) {
    return "Umbral Panic-Fade fuera de rango (1¢ a 30¢).";
  }
  if (
    v.panic_window_sec !== undefined &&
    (!Number.isInteger(v.panic_window_sec) || v.panic_window_sec < 5 || v.panic_window_sec > 120)
  ) {
    return "Ventana Panic-Fade fuera de rango (5s a 120s).";
  }
  if (
    v.panic_min_time_remaining_sec !== undefined &&
    (!Number.isInteger(v.panic_min_time_remaining_sec) || v.panic_min_time_remaining_sec < 60 || v.panic_min_time_remaining_sec > 720)
  ) {
    return "Tiempo mínimo restante Panic-Fade fuera de rango (60s a 720s).";
  }
  if (
    v.cooldown_markets_after_loss !== undefined &&
    (!Number.isInteger(v.cooldown_markets_after_loss) || v.cooldown_markets_after_loss < 0 || v.cooldown_markets_after_loss > 20)
  ) {
    return "Cooldown de mercados tras pérdida fuera de rango (0 a 20).";
  }
  if (
    v.ioc_fallback_max_drift_cents !== undefined &&
    (!Number.isInteger(v.ioc_fallback_max_drift_cents) || v.ioc_fallback_max_drift_cents < 0 || v.ioc_fallback_max_drift_cents > 2)
  ) {
    return "Drift máximo fallback IOC fuera de rango (0¢ a 2¢).";
  }
  if (
    v.shadow_vpin_toxic_threshold !== undefined &&
    (!Number.isFinite(v.shadow_vpin_toxic_threshold) || v.shadow_vpin_toxic_threshold < 0.4 || v.shadow_vpin_toxic_threshold > 0.95)
  ) {
    return "Umbral toxicidad VPIN Shadow fuera de rango (0.40 a 0.95).";
  }
  if (
    v.shadow_maker_queue_penetration_cents !== undefined &&
    (!Number.isInteger(v.shadow_maker_queue_penetration_cents) || v.shadow_maker_queue_penetration_cents < 0 || v.shadow_maker_queue_penetration_cents > 3)
  ) {
    return "Penetración cola Maker Shadow fuera de rango (0¢ a 3¢).";
  }
  return null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/**
 * Merges and sanitizes raw custom-preset parameters on top of currentCfg so applying
 * a saved custom preset can never inject invalid or out-of-range values into BotConfig,
 * while accepting Spanish comma or English dot floats and preserving all 50+ strategy/booster fields.
 */
export function sanitizeCustomPresetSettings(
  currentCfg: BotConfig,
  rawSettings: Record<string, any>
): Partial<BotConfig> {
  const merged: Partial<BotConfig> = { ...currentCfg };
  const num = (k: keyof BotConfig, fallback: number): number => {
    const v = rawSettings[k];
    if (v === undefined || v === null || v === "") return fallback;
    const p = parseStrictFloat(v, { decimals: 4 });
    return p.ok ? p.value : fallback;
  };
  const flag = (k: keyof BotConfig, fallback: number): number => {
    const v = rawSettings[k];
    if (v === undefined || v === null || v === "") return fallback ? 1 : 0;
    if (typeof v === "boolean") return v ? 1 : 0;
    const p = parseStrictFloat(v, { decimals: 0 });
    return (p.ok ? p.value : Number(v)) ? 1 : 0;
  };

  const rsiOs = roundCleanFloat(clamp(num("rsi_oversold", currentCfg.rsi_oversold), 5, 49), 2);
  const rsiOb = roundCleanFloat(clamp(num("rsi_overbought", currentCfg.rsi_overbought), Math.max(51, rsiOs + 2), 95), 2);
  const minPx = Math.trunc(clamp(num("min_price_cents", currentCfg.min_price_cents), 1, 98));
  const maxPx = Math.trunc(clamp(num("max_price_cents", currentCfg.max_price_cents), minPx + 1, 99));
  const minMin = roundCleanFloat(clamp(num("min_minutes_left", currentCfg.min_minutes_left), 0, 14.5), 2);
  const maxMin = roundCleanFloat(clamp(num("max_minutes_left", currentCfg.max_minutes_left), Math.min(15, minMin + 0.5), 15), 2);
  const minAtr = roundCleanFloat(clamp(num("min_atr_pct", currentCfg.min_atr_pct), 0.005, 2.0), 4);
  const rawMaxAtr = roundCleanFloat(clamp(num("max_atr_pct", currentCfg.max_atr_pct), 0, 5.0), 4);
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
  merged.max_daily_spend_usd = roundCleanFloat(clamp(num("max_daily_spend_usd", currentCfg.max_daily_spend_usd), 0, 1_000_000), 2);
  merged.max_trades_per_market = Math.trunc(clamp(num("max_trades_per_market", currentCfg.max_trades_per_market), 1, 10));
  merged.max_daily_trades_per_series = Math.trunc(
    clamp(num("max_daily_trades_per_series", currentCfg.max_daily_trades_per_series ?? 18), 1, 200)
  );
  merged.dynamic_trades_by_volatility = flag("dynamic_trades_by_volatility", currentCfg.dynamic_trades_by_volatility ?? 1);
  const rawPollSec = num("poll_interval_sec", currentCfg.poll_interval_sec);
  merged.poll_interval_sec =
    rawPollSec > 0 && rawPollSec < 1
      ? roundCleanFloat(clamp(rawPollSec, 0.5, 300), 1)
      : roundCleanFloat(clamp(rawPollSec, 1, 300), 1);
  merged.tp_cents = Math.trunc(clamp(num("tp_cents", currentCfg.tp_cents), 0, 90));
  merged.sl_cents = Math.trunc(clamp(num("sl_cents", currentCfg.sl_cents), 0, 90));
  merged.min_edge_cents = roundCleanFloat(clamp(num("min_edge_cents", currentCfg.min_edge_cents), 1, 40), 2);
  merged.max_spread_cents = Math.trunc(clamp(num("max_spread_cents", currentCfg.max_spread_cents), 1, 30));
  merged.use_kelly = flag("use_kelly", currentCfg.use_kelly);
  merged.kelly_fraction = roundCleanFloat(clamp(num("kelly_fraction", currentCfg.kelly_fraction), 0.05, 0.5), 3);
  merged.min_atr_pct = minAtr;
  merged.max_atr_pct = maxAtr;
  merged.max_daily_loss_usd = roundCleanFloat(clamp(num("max_daily_loss_usd", currentCfg.max_daily_loss_usd), 0, 1_000_000), 2);
  merged.max_daily_profit_usd = roundCleanFloat(clamp(num("max_daily_profit_usd", currentCfg.max_daily_profit_usd), 0, 1_000_000), 2);
  merged.reentry_cooldown_sec = Math.trunc(clamp(num("reentry_cooldown_sec", currentCfg.reentry_cooldown_sec), 0, 900));
  merged.maker_entry = flag("maker_entry", currentCfg.maker_entry);
  merged.maker_timeout_sec = roundCleanFloat(clamp(num("maker_timeout_sec", currentCfg.maker_timeout_sec), 2, 30), 1);
  merged.ioc_fallback_max_drift_cents = Math.trunc(clamp(num("ioc_fallback_max_drift_cents", currentCfg.ioc_fallback_max_drift_cents ?? 0), 0, 2));
  merged.trade_start_hour = Math.trunc(clamp(num("trade_start_hour", currentCfg.trade_start_hour), 0, 23));
  merged.trade_end_hour = Math.trunc(clamp(num("trade_end_hour", currentCfg.trade_end_hour), 0, 23));
  merged.auto_schedule_start = flag("auto_schedule_start", currentCfg.auto_schedule_start ?? 1);
  merged.auto_select_profile = flag("auto_select_profile", currentCfg.auto_select_profile ?? 0);
  merged.admin_adaptive_mode = Number(currentCfg.admin_adaptive_mode ?? 0) === 1 ? 1 : 0;
  merged.multi_series_scan = flag("multi_series_scan", currentCfg.multi_series_scan ?? 0);
  if (rawSettings.enabled_series !== undefined) {
    merged.enabled_series = normalizeEnabledSeries(rawSettings.enabled_series, currentCfg.series_ticker);
  } else if (Array.isArray(currentCfg.enabled_series)) {
    merged.enabled_series = normalizeEnabledSeries(currentCfg.enabled_series, currentCfg.series_ticker);
  }
  merged.max_total_open_positions = Math.trunc(
    clamp(num("max_total_open_positions", currentCfg.max_total_open_positions ?? 6), 1, HARD_MAX_SIMULTANEOUS_POSITIONS)
  );
  merged.ai_min_confidence = roundCleanFloat(clamp(num("ai_min_confidence", currentCfg.ai_min_confidence), 40, 95), 1);
  merged.order_size_pct = roundCleanFloat(clamp(num("order_size_pct", currentCfg.order_size_pct ?? 4), 0.25, 50), 2);
  merged.order_size_usd = roundCleanFloat(clamp(num("order_size_usd", currentCfg.order_size_usd ?? 100), 1, HARD_MAX_ORDER_USD), 2);
  merged.max_order_usd = roundCleanFloat(clamp(num("max_order_usd", currentCfg.max_order_usd ?? HARD_MAX_ORDER_USD), 1, HARD_MAX_ORDER_USD), 2);
  merged.max_book_impact_cents = Math.trunc(clamp(num("max_book_impact_cents", currentCfg.max_book_impact_cents ?? 1), 0, 5));
  merged.strike_shield_enabled = flag("strike_shield_enabled", currentCfg.strike_shield_enabled ?? 1);
  // Endgame 1:30 stays permanently enabled across ALL configurations
  merged.auto_endgame_harvest = 1;
  merged.endgame_size_mult = roundCleanFloat(clamp(num("endgame_size_mult", currentCfg.endgame_size_mult ?? 1.5), 0.5, 4.0), 2);
  merged.scale_out_50_enabled = flag("scale_out_50_enabled", currentCfg.scale_out_50_enabled ?? 1);
  merged.trailing_equity_lock_enabled = flag("trailing_equity_lock_enabled", currentCfg.trailing_equity_lock_enabled ?? 1);
  merged.trailing_lock_activate_usd = roundCleanFloat(
    clamp(num("trailing_lock_activate_usd", currentCfg.trailing_lock_activate_usd ?? 25), 0, 50_000),
    2
  );
  merged.trailing_lock_keep_pct = roundCleanFloat(
    clamp(num("trailing_lock_keep_pct", currentCfg.trailing_lock_keep_pct ?? 65), 20, 95),
    1
  );
  merged.macro_news_pause_enabled = flag("macro_news_pause_enabled", currentCfg.macro_news_pause_enabled ?? 1);
  merged.smart_maker_first_enabled = flag("smart_maker_first_enabled", currentCfg.smart_maker_first_enabled ?? 1);
  merged.btc_lead_lag_enabled = flag("btc_lead_lag_enabled", currentCfg.btc_lead_lag_enabled ?? 1);
  merged.theta_cliff_stop_enabled = flag("theta_cliff_stop_enabled", currentCfg.theta_cliff_stop_enabled ?? 1);
  merged.streak_accelerator_enabled = flag("streak_accelerator_enabled", currentCfg.streak_accelerator_enabled ?? 1);
  merged.runner_smart_harvest_enabled = flag("runner_smart_harvest_enabled", currentCfg.runner_smart_harvest_enabled ?? 1);
  merged.midround_gamma_shield_enabled = flag("midround_gamma_shield_enabled", currentCfg.midround_gamma_shield_enabled ?? 1);
  merged.midround_min_minutes = roundCleanFloat(clamp(num("midround_min_minutes", currentCfg.midround_min_minutes ?? 4.0), 2.0, 12.0), 2);
  merged.midround_min_strike_atr = roundCleanFloat(clamp(num("midround_min_strike_atr", currentCfg.midround_min_strike_atr ?? 0.25), 0.05, 2.5), 3);
  merged.copilot_endgame_only = flag("copilot_endgame_only", currentCfg.copilot_endgame_only ?? 0);
  merged.auto_scale_daily_locks = flag("auto_scale_daily_locks", currentCfg.auto_scale_daily_locks ?? 0);
  merged.pre_endgame_discount_enabled = flag("pre_endgame_discount_enabled", currentCfg.pre_endgame_discount_enabled ?? 1);
  merged.winner_endgame_addons_enabled = flag("winner_endgame_addons_enabled", currentCfg.winner_endgame_addons_enabled ?? 1);
  merged.elastic_tp_enabled = flag("elastic_tp_enabled", currentCfg.elastic_tp_enabled ?? 0);
  merged.endgame_maker_snipe_enabled = flag("endgame_maker_snipe_enabled", currentCfg.endgame_maker_snipe_enabled ?? 1);
  merged.ml_model_enabled = flag("ml_model_enabled", currentCfg.ml_model_enabled ?? 0);
  merged.parity_arb_enabled = flag("parity_arb_enabled", currentCfg.parity_arb_enabled ?? 1);
  merged.parity_arb_max_combined_cents = Math.trunc(clamp(num("parity_arb_max_combined_cents", currentCfg.parity_arb_max_combined_cents ?? 96), 85, 98));
  merged.parity_arb_allocation_pct = roundCleanFloat(clamp(num("parity_arb_allocation_pct", currentCfg.parity_arb_allocation_pct ?? 20), 5, 40), 1);
  merged.overnight_guard_enabled = flag("overnight_guard_enabled", currentCfg.overnight_guard_enabled ?? 1);
  merged.sprint2_calibrator_enabled = flag("sprint2_calibrator_enabled", currentCfg.sprint2_calibrator_enabled ?? 0);
  merged.sprint2_phase_a_maker_enabled = flag("sprint2_phase_a_maker_enabled", currentCfg.sprint2_phase_a_maker_enabled ?? 0);
  merged.sprint2_phase_d_twap_enabled = flag("sprint2_phase_d_twap_enabled", currentCfg.sprint2_phase_d_twap_enabled ?? 0);
  merged.sprint2_markout_logging_enabled = flag("sprint2_markout_logging_enabled", currentCfg.sprint2_markout_logging_enabled ?? 1);
  merged.sprint2_silence_demo_503_in_live = flag("sprint2_silence_demo_503_in_live", currentCfg.sprint2_silence_demo_503_in_live ?? 1);
  merged.sprint2_strict_price_floor_enabled = flag("sprint2_strict_price_floor_enabled", currentCfg.sprint2_strict_price_floor_enabled ?? 1);
  merged.sprint2_eth_stricter_filter_enabled = flag("sprint2_eth_stricter_filter_enabled", currentCfg.sprint2_eth_stricter_filter_enabled ?? 0);
  merged.sprint2_isolate_gemini_exits_enabled = flag("sprint2_isolate_gemini_exits_enabled", currentCfg.sprint2_isolate_gemini_exits_enabled ?? 1);
  merged.sprint2_staged_exit_enabled = flag("sprint2_staged_exit_enabled", currentCfg.sprint2_staged_exit_enabled ?? 1);
  merged.edge_min_maker_cents = roundCleanFloat(clamp(num("edge_min_maker_cents", currentCfg.edge_min_maker_cents ?? 7), 1, 40), 2);
  merged.edge_min_taker_cents = roundCleanFloat(clamp(num("edge_min_taker_cents", currentCfg.edge_min_taker_cents ?? 8), 1, 40), 2);
  merged.anti_slippage_min_edge_cents = roundCleanFloat(clamp(num("anti_slippage_min_edge_cents", currentCfg.anti_slippage_min_edge_cents ?? 5), 0, 40), 2);
  merged.price_floor_maker_cents = Math.trunc(clamp(num("price_floor_maker_cents", currentCfg.price_floor_maker_cents ?? 42), 1, 98));
  merged.price_floor_taker_cents = Math.trunc(clamp(num("price_floor_taker_cents", currentCfg.price_floor_taker_cents ?? 50), 1, 98));
  if (merged.price_floor_maker_cents > merged.price_floor_taker_cents) {
    merged.price_floor_maker_cents = merged.price_floor_taker_cents;
  }
  merged.use_calibrated_prob_live = flag("use_calibrated_prob_live", currentCfg.use_calibrated_prob_live ?? 0);
  merged.panic_fade_enabled = flag("panic_fade_enabled", currentCfg.panic_fade_enabled ?? 0);
  merged.panic_fade_shadow_enabled = flag("panic_fade_shadow_enabled", currentCfg.panic_fade_shadow_enabled ?? 1);
  merged.panic_threshold_cents = roundCleanFloat(clamp(num("panic_threshold_cents", currentCfg.panic_threshold_cents ?? 4), 1, 30), 1);
  merged.panic_window_sec = Math.trunc(clamp(num("panic_window_sec", currentCfg.panic_window_sec ?? 30), 5, 120));
  merged.panic_min_time_remaining_sec = Math.trunc(clamp(num("panic_min_time_remaining_sec", currentCfg.panic_min_time_remaining_sec ?? 180), 60, 720));
  merged.cooldown_markets_after_loss = Math.trunc(clamp(num("cooldown_markets_after_loss", currentCfg.cooldown_markets_after_loss ?? 3), 0, 20));
  merged.shadow_ofi_vpin_enabled = flag("shadow_ofi_vpin_enabled", currentCfg.shadow_ofi_vpin_enabled ?? 0);
  merged.shadow_as_binary_maker_enabled = flag("shadow_as_binary_maker_enabled", currentCfg.shadow_as_binary_maker_enabled ?? 0);
  merged.shadow_vpin_toxic_threshold = roundCleanFloat(clamp(num("shadow_vpin_toxic_threshold", currentCfg.shadow_vpin_toxic_threshold ?? 0.65), 0.4, 0.95), 2);
  merged.shadow_maker_queue_penetration_cents = Math.trunc(clamp(num("shadow_maker_queue_penetration_cents", currentCfg.shadow_maker_queue_penetration_cents ?? 1), 0, 3));
  merged.hold_to_settlement_shadow_enabled = flag("hold_to_settlement_shadow_enabled", currentCfg.hold_to_settlement_shadow_enabled ?? 1);
  merged.weekend_auto_schedule = flag("weekend_auto_schedule", currentCfg.weekend_auto_schedule ?? 1);
  if (rawSettings.blocked_hours_by_series && typeof rawSettings.blocked_hours_by_series === "object" && !Array.isArray(rawSettings.blocked_hours_by_series)) {
    const cleanBlocked: Record<string, number[]> = {};
    for (const [rawSeries, rawHours] of Object.entries(rawSettings.blocked_hours_by_series as Record<string, unknown>)) {
      const series = String(rawSeries || "").trim().toUpperCase();
      if (!VALID_15M_SERIES_SET.has(series) || !Array.isArray(rawHours)) continue;
      const validHours = Array.from(
        new Set(rawHours.map((h) => Number(h)).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23))
      ).sort((a, b) => a - b);
      if (validHours.length > 0) cleanBlocked[series] = validHours;
    }
    merged.blocked_hours_by_series = cleanBlocked;
  }

  if (rawSettings.manual_pos_sl_mode && VALID_MANUAL_POS_SL_MODES.has(String(rawSettings.manual_pos_sl_mode))) {
    merged.manual_pos_sl_mode = String(rawSettings.manual_pos_sl_mode) as BotConfig["manual_pos_sl_mode"];
  }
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
  const customSlBounds = getProfileSlBounds(String(merged.strategy_mode || currentCfg.strategy_mode || ""));
  merged.sl_cents = Math.trunc(clamp(Number(merged.sl_cents ?? customSlBounds.defaultSl), customSlBounds.min, customSlBounds.max));
  const pmCandidate = String(rawSettings.prob_model || "");
  if (pmCandidate && VALID_PROB_MODELS.has(pmCandidate as any)) {
    merged.prob_model = pmCandidate;
  }
  if (rawSettings.side === "yes" || rawSettings.side === "no") {
    merged.side = rawSettings.side;
  }

  // Never allow named strategy presets to capture or overwrite API keys, environment mode, alerts, admin override, or user identity
  delete merged.user_id;
  delete merged.mode;
  delete merged.api_key_id;
  delete merged.private_key_pem;
  delete merged.demo_api_key_id;
  delete merged.demo_private_key_pem;
  delete merged.live_api_key_id;
  delete merged.live_private_key_pem;
  delete merged.ntfy_topic;
  delete merged.telegram_bot_token;
  delete merged.telegram_chat_id;
  delete merged.admin_strategy_override;

  return merged;
}
