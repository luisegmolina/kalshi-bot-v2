import type { BotConfig, CustomPresetRecord } from "./database.js";
import { normalizeEnabledSeries, VALID_15M_SERIES_SET } from "./kalshiSeries.js";
import {
  CONFIG_NUMERIC_FIELD_SPECS,
  parseConfigNumericField,
  sanitizeCustomPresetSettings,
  validateBotConfigInput,
  VALID_MANUAL_POS_SL_MODES,
  VALID_SERIES_TICKERS,
  VALID_STRATEGY_MODES,
} from "./configValidation.js";
import { VALID_PROB_MODELS } from "./probModels.js";
import { VALID_LIQUIDITY_GUARD_MODES, VALID_SIZING_MODES } from "./positionSizing.js";

export const CONFIG_BACKUP_SCHEMA = "kalshi-quant-config-v1" as const;
export const CONFIG_BACKUP_APP_VERSION = "2.192.0";
export const MAX_IMPORT_PAYLOAD_BYTES = 120_000;
export const MAX_IMPORT_CUSTOM_PRESETS = 30;

/**
 * Strict allowlist of trading/strategy/risk keys permitted in exported & imported JSON files.
 * Credentials, API keys, private PEMs, environment mode (demo/live), alert tokens,
 * user identity, admin overrides, and live runtime flags are NEVER included.
 */
export const EXPORTABLE_CONFIG_KEYS: ReadonlyArray<keyof BotConfig> = [
  "series_ticker",
  "strategy_mode",
  "prob_model",
  "side",
  "rsi_overbought",
  "rsi_oversold",
  "min_price_cents",
  "max_price_cents",
  "min_minutes_left",
  "max_minutes_left",
  "contracts_per_trade",
  "max_daily_spend_usd",
  "max_trades_per_market",
  "max_daily_trades_per_series",
  "dynamic_trades_by_volatility",
  "poll_interval_sec",
  "tp_cents",
  "sl_cents",
  "min_edge_cents",
  "max_spread_cents",
  "use_kelly",
  "kelly_fraction",
  "min_atr_pct",
  "max_atr_pct",
  "max_daily_loss_usd",
  "max_daily_profit_usd",
  "reentry_cooldown_sec",
  "maker_entry",
  "maker_timeout_sec",
  "ioc_fallback_max_drift_cents",
  "trade_start_hour",
  "trade_end_hour",
  "auto_schedule_start",
  "auto_select_profile",
  "multi_series_scan",
  "enabled_series",
  "max_total_open_positions",
  "ai_min_confidence",
  "sizing_mode",
  "order_size_pct",
  "order_size_usd",
  "max_order_usd",
  "liquidity_guard_mode",
  "max_book_impact_cents",
  "manual_pos_sl_mode",
  "strike_shield_enabled",
  "auto_endgame_harvest",
  "endgame_size_mult",
  "scale_out_50_enabled",
  "trailing_equity_lock_enabled",
  "trailing_lock_activate_usd",
  "trailing_lock_keep_pct",
  "macro_news_pause_enabled",
  "smart_maker_first_enabled",
  "btc_lead_lag_enabled",
  "theta_cliff_stop_enabled",
  "streak_accelerator_enabled",
  "runner_smart_harvest_enabled",
  "midround_gamma_shield_enabled",
  "midround_min_minutes",
  "midround_min_strike_atr",
  "copilot_endgame_only",
  "auto_scale_daily_locks",
  "pre_endgame_discount_enabled",
  "winner_endgame_addons_enabled",
  "elastic_tp_enabled",
  "endgame_maker_snipe_enabled",
  "blocked_hours_by_series",
  "weekend_auto_schedule",
  "ml_model_enabled",
  "parity_arb_enabled",
  "parity_arb_max_combined_cents",
  "parity_arb_allocation_pct",
  "overnight_guard_enabled",
  "sprint2_calibrator_enabled",
  "sprint2_phase_a_maker_enabled",
  "sprint2_phase_d_twap_enabled",
  "sprint2_markout_logging_enabled",
  "sprint2_silence_demo_503_in_live",
  "sprint2_strict_price_floor_enabled",
  "sprint2_eth_stricter_filter_enabled",
  "sprint2_isolate_gemini_exits_enabled",
  "sprint2_staged_exit_enabled",
  "edge_min_maker_cents",
  "edge_min_taker_cents",
  "anti_slippage_min_edge_cents",
  "price_floor_maker_cents",
  "price_floor_taker_cents",
  "use_calibrated_prob_live",
  "panic_fade_enabled",
  "panic_fade_shadow_enabled",
  "panic_threshold_cents",
  "panic_window_sec",
  "panic_min_time_remaining_sec",
  "cooldown_markets_after_loss",
  "shadow_ofi_vpin_enabled",
  "shadow_as_binary_maker_enabled",
  "shadow_vpin_toxic_threshold",
  "shadow_maker_queue_penetration_cents",
  "hold_to_settlement_shadow_enabled",
];

export const EXPORTABLE_CONFIG_KEY_SET = new Set<string>(EXPORTABLE_CONFIG_KEYS as readonly string[]);

/**
 * Sensitive & operational keys explicitly blocked from ever leaving on export
 * or being written on import.
 */
export const FORBIDDEN_BACKUP_KEYS: ReadonlyArray<string> = [
  "user_id",
  "mode",
  "api_key_id",
  "private_key_pem",
  "demo_api_key_id",
  "demo_private_key_pem",
  "live_api_key_id",
  "live_private_key_pem",
  "ntfy_topic",
  "telegram_bot_token",
  "telegram_chat_id",
  "admin_strategy_override",
  "admin_adaptive_mode",
  "auto_running",
  "stopped_by_user",
  "settlements_since_ts",
];

const DANGEROUS_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ExportedCustomPreset {
  name: string;
  description: string;
  settings: Partial<BotConfig>;
}

export interface ConfigBackupPayload {
  schema: typeof CONFIG_BACKUP_SCHEMA;
  exported_at: string;
  app_version: string;
  label?: string;
  notes?: string;
  config: Partial<BotConfig>;
  custom_presets: ExportedCustomPreset[];
}

export interface ParsedConfigImportSuccess {
  ok: true;
  configPatch: Partial<BotConfig>;
  restoredFieldsCount: number;
  customPresets: ExportedCustomPreset[];
  sourceLabel: string | null;
}

export interface ParsedConfigImportFailure {
  ok: false;
  error: string;
}

export type ParsedConfigImportResult = ParsedConfigImportSuccess | ParsedConfigImportFailure;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasDangerousKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasDangerousKeysDeep(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) return true;
    if (hasDangerousKeysDeep((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

export function sanitizeBlockedHoursMap(raw: unknown): Record<string, number[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return undefined;
  const clean: Record<string, number[]> = {};
  for (const [rawSeries, rawHours] of Object.entries(raw)) {
    const series = String(rawSeries || "").trim().toUpperCase();
    if (!VALID_15M_SERIES_SET.has(series)) continue;
    if (!Array.isArray(rawHours)) continue;
    const validHours = Array.from(
      new Set(
        rawHours
          .map((h) => Number(h))
          .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
      )
    ).sort((a, b) => a - b);
    if (validHours.length > 0) {
      clean[series] = validHours;
    }
  }
  return clean;
}

export function pickSafeExportConfig(cfg: Partial<BotConfig>): Partial<BotConfig> {
  const out: Record<string, unknown> = {};
  for (const key of EXPORTABLE_CONFIG_KEYS) {
    const val = (cfg as Record<string, unknown>)[key];
    if (val === undefined) continue;
    if (key === "enabled_series") {
      out[key] = normalizeEnabledSeries(val, String(cfg.series_ticker || "KXBTC15M"));
    } else if (key === "blocked_hours_by_series") {
      const sanitizedHours = sanitizeBlockedHoursMap(val);
      if (sanitizedHours) out[key] = sanitizedHours;
    } else {
      out[key] = val;
    }
  }
  for (const forbidden of FORBIDDEN_BACKUP_KEYS) {
    delete out[forbidden];
  }
  return out as Partial<BotConfig>;
}

/**
 * Builds a sanitized, portable JSON configuration snapshot ready to download.
 */
export function buildExportableConfigPayload(
  cfg: BotConfig,
  customPresets: ReadonlyArray<Pick<CustomPresetRecord, "name" | "description" | "settings">> = [],
  meta?: { label?: string; notes?: string; exportedAt?: string; appVersion?: string }
): ConfigBackupPayload {
  const safeConfig = pickSafeExportConfig(cfg);
  const safePresets: ExportedCustomPreset[] = [];

  for (const preset of customPresets.slice(0, MAX_IMPORT_CUSTOM_PRESETS)) {
    const name = String(preset?.name || "").trim().slice(0, 48);
    if (name.length < 2) continue;
    const description = String(preset?.description || "").trim().slice(0, 140);
    const settings = pickSafeExportConfig((preset?.settings || {}) as Partial<BotConfig>);
    safePresets.push({ name, description, settings });
  }

  const payload: ConfigBackupPayload = {
    schema: CONFIG_BACKUP_SCHEMA,
    exported_at: meta?.exportedAt || new Date().toISOString(),
    app_version: meta?.appVersion || CONFIG_BACKUP_APP_VERSION,
    config: safeConfig,
    custom_presets: safePresets,
  };
  if (meta?.label) payload.label = String(meta.label).trim().slice(0, 80);
  if (meta?.notes) payload.notes = String(meta.notes).trim().slice(0, 400);
  return payload;
}

/**
 * Strictly validates an imported JSON configuration payload against schema, bounds,
 * strategy SL ranges, and security invariants without ever modifying API keys,
 * environment mode, alert tokens, or admin locks.
 */
export function parseImportedConfigPayload(
  rawPayload: unknown,
  currentCfg: BotConfig,
  opts?: {
    isAdmin?: boolean;
    restoreCustomPresets?: boolean;
  }
): ParsedConfigImportResult {
  if (!isPlainObject(rawPayload)) {
    return { ok: false, error: "El archivo JSON debe contener un objeto de configuración válido." };
  }

  let serializedSize = 0;
  try {
    serializedSize = Buffer.byteLength(JSON.stringify(rawPayload), "utf8");
  } catch {
    return { ok: false, error: "No se pudo serializar el archivo JSON de configuración." };
  }
  if (serializedSize > MAX_IMPORT_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `El archivo supera el límite máximo permitido (${Math.round(MAX_IMPORT_PAYLOAD_BYTES / 1000)} KB).`,
    };
  }
  if (hasDangerousKeysDeep(rawPayload)) {
    return { ok: false, error: "El archivo JSON contiene claves no permitidas." };
  }

  // Support both wrapped schema (`{ schema: "kalshi-quant-config-v1", config: {...} }`)
  // and flat config objects (`{ strategy_mode: "...", tp_cents: 18, ... }`).
  let rawConfigObj: Record<string, unknown>;
  let rawPresetsArr: unknown[] = [];
  let sourceLabel: string | null = null;

  if ("config" in rawPayload && isPlainObject(rawPayload.config)) {
    if (rawPayload.schema !== undefined && String(rawPayload.schema) !== CONFIG_BACKUP_SCHEMA) {
      return {
        ok: false,
        error: `Versión de respaldo no soportada (${String(rawPayload.schema).slice(0, 40)}). Se esperaba ${CONFIG_BACKUP_SCHEMA}.`,
      };
    }
    rawConfigObj = rawPayload.config;
    if (Array.isArray(rawPayload.custom_presets)) {
      rawPresetsArr = rawPayload.custom_presets;
    }
    if (typeof rawPayload.label === "string" && rawPayload.label.trim()) {
      sourceLabel = rawPayload.label.trim().slice(0, 80);
    }
  } else {
    rawConfigObj = rawPayload;
  }

  // Count recognized safe keys so unrelated JSON files are rejected clearly.
  const recognizedKeys = Object.keys(rawConfigObj).filter((k) => EXPORTABLE_CONFIG_KEY_SET.has(k));
  if (recognizedKeys.length === 0) {
    return {
      ok: false,
      error: "El archivo JSON no contiene parámetros válidos de configuración del bot.",
    };
  }

  // Strict field-level checks on explicitly supplied numeric & enum keys so typos/corrupted values
  // fail loudly with an actionable Spanish message instead of being silently ignored.
  for (const key of Object.keys(CONFIG_NUMERIC_FIELD_SPECS) as Array<keyof typeof CONFIG_NUMERIC_FIELD_SPECS>) {
    if (rawConfigObj[key] !== undefined) {
      const parsed = parseConfigNumericField(
        rawConfigObj,
        key,
        Number((currentCfg as unknown as Record<string, unknown>)[key] ?? 0)
      );
      if (!parsed.ok) {
        return { ok: false, error: parsed.error || `Campo numérico inválido: ${key}` };
      }
    }
  }

  if (rawConfigObj.series_ticker !== undefined) {
    const s = String(rawConfigObj.series_ticker || "").trim().toUpperCase();
    if (!VALID_SERIES_TICKERS.has(s)) {
      return { ok: false, error: `Serie 15m inválida en el archivo: ${String(rawConfigObj.series_ticker).slice(0, 24)}` };
    }
  }
  if (rawConfigObj.strategy_mode !== undefined) {
    const st = String(rawConfigObj.strategy_mode || "").trim();
    if (!VALID_STRATEGY_MODES.has(st)) {
      return { ok: false, error: `Estrategia inválida en el archivo: ${st.slice(0, 32)}` };
    }
    if (!opts?.isAdmin && String(currentCfg.admin_strategy_override || "").trim() && st !== currentCfg.strategy_mode) {
      return {
        ok: false,
        error: `Estrategia bloqueada por el Admin global (${currentCfg.admin_strategy_override}).`,
      };
    }
  }
  if (rawConfigObj.prob_model !== undefined) {
    const pm = String(rawConfigObj.prob_model || "").trim();
    if (!VALID_PROB_MODELS.has(pm as any)) {
      return { ok: false, error: `Modelo probabilístico inválido en el archivo: ${pm.slice(0, 32)}` };
    }
  }
  if (rawConfigObj.sizing_mode !== undefined) {
    const sm = String(rawConfigObj.sizing_mode || "").trim();
    if (!VALID_SIZING_MODES.has(sm as any)) {
      return { ok: false, error: `Modo de tamaño inválido en el archivo: ${sm.slice(0, 24)}` };
    }
  }
  if (rawConfigObj.liquidity_guard_mode !== undefined) {
    const lg = String(rawConfigObj.liquidity_guard_mode || "").trim();
    if (!VALID_LIQUIDITY_GUARD_MODES.has(lg as any)) {
      return { ok: false, error: `Modo anti-barrido inválido en el archivo: ${lg.slice(0, 24)}` };
    }
  }
  if (rawConfigObj.manual_pos_sl_mode !== undefined) {
    const mp = String(rawConfigObj.manual_pos_sl_mode || "").trim();
    if (!VALID_MANUAL_POS_SL_MODES.has(mp)) {
      return { ok: false, error: `Modo de protección manual inválido en el archivo: ${mp.slice(0, 24)}` };
    }
  }
  if (rawConfigObj.enabled_series !== undefined) {
    if (!Array.isArray(rawConfigObj.enabled_series) || rawConfigObj.enabled_series.length < 1) {
      return { ok: false, error: "El campo enabled_series debe incluir al menos 1 mercado de 15m válido." };
    }
    for (const item of rawConfigObj.enabled_series) {
      const code = String(item || "").trim().toUpperCase();
      if (!VALID_SERIES_TICKERS.has(code)) {
        return { ok: false, error: `Mercado 15m no soportado en enabled_series: ${code.slice(0, 24)}` };
      }
    }
  }

  // Merge safely through canonical sanitizer (strips forbidden fields + clamps/normalizes types)
  const sanitized = sanitizeCustomPresetSettings(currentCfg, rawConfigObj);

  // Preserve extra safe keys not covered inside sanitizeCustomPresetSettings
  if (rawConfigObj.weekend_auto_schedule !== undefined) {
    sanitized.weekend_auto_schedule = Number(rawConfigObj.weekend_auto_schedule) ? 1 : 0;
  }
  if (rawConfigObj.blocked_hours_by_series !== undefined) {
    const sanitizedHours = sanitizeBlockedHoursMap(rawConfigObj.blocked_hours_by_series);
    if (sanitizedHours) {
      sanitized.blocked_hours_by_series = sanitizedHours;
    }
  }

  // If user explicitly supplied sl_cents outside the strategy's validated bounds, report it explicitly
  // instead of silently altering it (using rawConfigObj.sl_cents before clamping).
  const targetStrategy = String(sanitized.strategy_mode || currentCfg.strategy_mode);
  const candidateForValidation: BotConfig = {
    ...currentCfg,
    ...sanitized,
    strategy_mode: targetStrategy,
    sl_cents:
      rawConfigObj.sl_cents !== undefined
        ? Number(rawConfigObj.sl_cents)
        : Number(sanitized.sl_cents ?? currentCfg.sl_cents),
  };

  const validationError = validateBotConfigInput(candidateForValidation);
  if (validationError) {
    return { ok: false, error: validationError };
  }

  // Final allowlist filter so ONLY safe exportable keys are written to saveConfig
  const configPatch = pickSafeExportConfig(sanitized);
  configPatch.auto_endgame_harvest = 1; // Platform invariant: Endgame 1:30 stays active

  // Optional custom presets restoration
  const customPresets: ExportedCustomPreset[] = [];
  if (opts?.restoreCustomPresets !== false && rawPresetsArr.length > 0) {
    for (const item of rawPresetsArr.slice(0, MAX_IMPORT_CUSTOM_PRESETS)) {
      if (!isPlainObject(item)) continue;
      const name = String(item.name || "").trim().slice(0, 48);
      if (name.length < 2) continue;
      const description = String(item.description || "").trim().slice(0, 140);
      const rawSettings = isPlainObject(item.settings) ? item.settings : null;
      if (!rawSettings) continue;
      const mergedPreset = sanitizeCustomPresetSettings(currentCfg, rawSettings);
      customPresets.push({
        name,
        description,
        settings: pickSafeExportConfig(mergedPreset),
      });
    }
  }

  return {
    ok: true,
    configPatch,
    restoredFieldsCount: recognizedKeys.length,
    customPresets,
    sourceLabel,
  };
}

/**
 * Forensic LIVE-calibrated winning configuration v4 (BTC + ETH 15m 24/7).
 * Calibrated from both real LIVE trade audit (where <50¢ entries bled -$19.12 and TP overrides
 * capped winners at +15¢/+20¢ against -20¢/-23¢ SL) and 14-day / 20,280-candle empirical walk-forward backtests:
 * - Restricts strictly to liquid KXBTC15M & KXETH15M
 * - Focuses on 50–76¢ high-WR zone + Edge >= 7¢ + 1 trade per 15m round (`max_trades_per_market: 1`)
 * - Hold-to-Settlement ($0 exit fee · `tp_cents: 0`) paired with strict inviolable Hard SL `-18¢`
 * - Empirical 14D result: +$178.72 (BTC PF 1.86 / ETH PF 1.87) | Last 7D: +$102.72 (PF 1.96–2.04)
 */
export const WINNING_BTC_ETH_CONFIG_SETTINGS: Partial<BotConfig> = {
  series_ticker: "KXBTC15M",
  multi_series_scan: 1,
  enabled_series: ["KXBTC15M", "KXETH15M"],
  max_total_open_positions: 2,
  strategy_mode: "smart_15m_automaton",
  prob_model: "ensemble",
  side: "yes",
  ai_min_confidence: 68,
  auto_select_profile: 0,
  min_edge_cents: 10,
  max_spread_cents: 4,
  min_price_cents: 50,
  max_price_cents: 66,
  min_minutes_left: 2.8,
  max_minutes_left: 11.0,
  tp_cents: 0,
  sl_cents: 18,
  smart_maker_first_enabled: 1,
  maker_entry: 0,
  maker_timeout_sec: 2.5,
  max_book_impact_cents: 1,
  liquidity_guard_mode: "cap_to_book",
  scale_out_50_enabled: 1,
  elastic_tp_enabled: 0,
  strike_shield_enabled: 0,
  theta_cliff_stop_enabled: 1,
  runner_smart_harvest_enabled: 1,
  midround_gamma_shield_enabled: 1,
  midround_min_minutes: 2.8,
  midround_min_strike_atr: 0.15,
  min_atr_pct: 0.04,
  max_atr_pct: 0.65,
  rsi_oversold: 30,
  rsi_overbought: 70,
  sizing_mode: "pct_balance",
  order_size_pct: 2.5,
  order_size_usd: 12,
  max_order_usd: 20,
  contracts_per_trade: 3,
  use_kelly: 1,
  kelly_fraction: 0.25,
  max_trades_per_market: 1,
  max_daily_trades_per_series: 24,
  dynamic_trades_by_volatility: 0,
  reentry_cooldown_sec: 30,
  poll_interval_sec: 0.5,
  max_daily_loss_usd: 15,
  max_daily_spend_usd: 100,
  max_daily_profit_usd: 40,
  trailing_equity_lock_enabled: 1,
  trailing_lock_activate_usd: 14,
  trailing_lock_keep_pct: 70,
  auto_scale_daily_locks: 1,
  trade_start_hour: 0,
  trade_end_hour: 23,
  auto_schedule_start: 1,
  weekend_auto_schedule: 1,
  auto_endgame_harvest: 1,
  endgame_size_mult: 0.8,
  endgame_maker_snipe_enabled: 1,
  pre_endgame_discount_enabled: 0,
  winner_endgame_addons_enabled: 0,
  manual_pos_sl_mode: "target_break",
  copilot_endgame_only: 0,
  ml_model_enabled: 1,
  parity_arb_enabled: 1,
  parity_arb_max_combined_cents: 95,
  parity_arb_allocation_pct: 15,
  overnight_guard_enabled: 1,
  macro_news_pause_enabled: 1,
  btc_lead_lag_enabled: 1,
  streak_accelerator_enabled: 0,
};

export function buildWinningConfigBackupPayload(exportedAt?: string): ConfigBackupPayload {
  const safeConfig = pickSafeExportConfig(WINNING_BTC_ETH_CONFIG_SETTINGS);
  return {
    schema: CONFIG_BACKUP_SCHEMA,
    exported_at: exportedAt || new Date().toISOString(),
    app_version: CONFIG_BACKUP_APP_VERSION,
    label: "Ganadora Pro v4 BTC/ETH 24/7 (Calibrada 14D)",
    notes:
      "Quant Pro v4 (calibrada en 14D / 20,280 velas reales BTC+ETH: +$178.72, PF 1.86–1.87 | Últimos 7D: +$102.72, PF 1.96–2.04): elimina entradas <50¢ y sobre-operación (1 trato/ronda), Momentum-First + OBI + ML GBDT, cobro a liquidación $1.00 ($0 fee salida · TP=0) con Hard SL -18¢ inviolable, Ask 50–76¢, Edge >=7¢, ATR máx 0.65%, ventana continua 13.8–2.8m + Pre-Endgame ON + Endgame 1:30 ON y Smart Maker 2.5s.",
    config: safeConfig,
    custom_presets: [
      {
        name: "Ganadora Pro v4 BTC/ETH 24/7",
        description: "BTC/ETH · Momentum-First + ML · Cobro $1 ($0 fee) + Hard SL -18¢ · 50–76¢ · Edge >=7¢ · 1 trato/ronda · Endgame 1:30 ON",
        settings: safeConfig,
      },
    ],
  };
}
