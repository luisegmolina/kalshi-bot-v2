import crypto from "crypto";
import fs from "fs";
import path from "path";
import { StringDecoder } from "string_decoder";
import { buildAnalyticsSummary } from "./analytics.js";
import { DEFAULT_ENABLED_15M_SERIES, normalizeEnabledSeries, VALID_15M_SERIES_SET } from "./kalshiSeries.js";
import { getOrCreateVapidKeys, sendWebPushMessage } from "./webPush.js";
import { formatTelegramTradeHtml, sendTelegramMessage } from "./telegramAlerts.js";
import {
  applyActualExitToShadowRecord,
  resolveVirtualSettlementOnShadowRecord,
  type HoldToSettlementShadowRecord,
} from "./holdToSettlementShadow.js";
import {
  computeTelemetryStats,
  filterTelemetryRecords,
  sanitizeTelemetryPayload,
  sanitizeTelemetryString,
  type TelemetryEventRecord,
  type TelemetryLevel,
  type TelemetryQueryFilter,
  type TelemetrySource,
} from "./telemetryRecorder.js";
import {
  ML_MAX_DATASET_RECORDS,
  ML_LATE_SNAPSHOT_INTERVAL_MS,
  ML_MIN_SAMPLES_TO_TRAIN,
  ML_RECOMMENDED_SAMPLES,
  summarizeLocalMlModel,
  validateLocalMlModelArtifact,
  type LocalMlModelArtifact,
  type MlDatasetRecord,
  type MlDatasetStats,
  type MlModelProbsSnapshot,
  type MlPhaseBucket,
  type MlPublicModelSummary,
  type MlResolutionSource,
  type MlDecisionEvaluation,
} from "./localMlModel.js";
import {
  buildMlQualityReport,
  classifyMlBlockingFilter,
  computeMlBookSpreadFeatureCents,
  getMlChicagoCalendar,
  getMlChicagoSession,
  resolveMlRoundStart,
  validateMlQuotes,
  type MlQualityReport,
  type MlQuoteSnapshot,
} from "./mlDataset.js";
import {
  cloneCoinbaseStrategyRules,
  DEFAULT_COINBASE_STRATEGY_RULES,
  sanitizeCoinbaseStrategyRules,
  type CoinbaseStrategyRulesConfig,
} from "./coinbaseRulesConfig.js";
import { maskCdpKeyName, type CoinbaseOrderIntentRecord } from "./coinbaseClient.js";
import {
  portfolioRiskSupervisor,
  type CoinbaseSubSystemOwner,
  type PersistedSupervisorUserState,
} from "./portfolioRiskSupervisor.js";
import type { CryptoAssetSymbol, PositionDirection } from "./coinbaseBreakoutStrategy.js";

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role: "admin" | "user";
  is_active: number;
  plan: string;
  sub_expires_at: string | null;
  created_at: string;
  totp_enabled?: number;
  totp_secret?: string;
  pending_totp_secret?: string;
}

export interface BotConfig {
  user_id: number;
  mode: "demo" | "live";
  api_key_id: string;
  private_key_pem: string;
  demo_api_key_id: string;
  demo_private_key_pem: string;
  live_api_key_id: string;
  live_private_key_pem: string;
  series_ticker: string;
  strategy_mode: string;
  side: "yes" | "no";
  rsi_overbought: number;
  rsi_oversold: number;
  min_price_cents: number;
  max_price_cents: number;
  min_minutes_left: number;
  max_minutes_left: number;
  contracts_per_trade: number;
  max_daily_spend_usd: number;
  max_trades_per_market: number;
  max_daily_trades_per_series?: number;
  dynamic_trades_by_volatility?: number;
  poll_interval_sec: number;
  tp_cents: number;
  sl_cents: number;
  min_edge_cents: number;
  max_spread_cents: number;
  use_kelly: number;
  kelly_fraction: number;
  min_atr_pct: number;
  max_atr_pct: number;
  max_daily_loss_usd: number;
  max_daily_profit_usd: number;
  reentry_cooldown_sec: number;
  maker_entry: number;
  maker_timeout_sec: number;
  ioc_fallback_max_drift_cents?: number;
  trade_start_hour: number;
  trade_end_hour: number;
  auto_running: number;
  stopped_by_user: number;
  auto_schedule_start: number;
  settlements_since_ts: string;
  prob_model: string;
  ai_min_confidence: number;
  ntfy_topic: string;
  auto_select_profile: number;
  admin_adaptive_mode: number;
  admin_strategy_override?: string;
  multi_series_scan: number;
  enabled_series: string[];
  max_total_open_positions: number;
  sizing_mode: "pct_balance" | "usd" | "contracts";
  order_size_pct: number;
  order_size_usd: number;
  max_order_usd: number;
  liquidity_guard_mode: "maker_overflow" | "cap_to_book" | "off";
  max_book_impact_cents: number;
  manual_pos_sl_mode?: "target_break" | "hold_settlement" | "normal_sl";
  strike_shield_enabled?: number;
  auto_endgame_harvest?: number;
  endgame_size_mult?: number;
  scale_out_50_enabled?: number;
  trailing_equity_lock_enabled?: number;
  trailing_lock_activate_usd?: number;
  trailing_lock_keep_pct?: number;
  macro_news_pause_enabled?: number;
  smart_maker_first_enabled?: number;
  btc_lead_lag_enabled?: number;
  theta_cliff_stop_enabled?: number;
  streak_accelerator_enabled?: number;
  runner_smart_harvest_enabled?: number;
  midround_gamma_shield_enabled?: number;
  midround_min_minutes?: number;
  midround_min_strike_atr?: number;
  copilot_endgame_only?: number;
  auto_scale_daily_locks?: number;
  pre_endgame_discount_enabled?: number;
  winner_endgame_addons_enabled?: number;
  elastic_tp_enabled?: number;
  endgame_maker_snipe_enabled?: number;
  blocked_hours_by_series?: Record<string, number[]>;
  telegram_bot_token?: string;
  telegram_chat_id?: string;
  weekend_auto_schedule?: number;
  ml_model_enabled?: number;
  parity_arb_enabled?: number;
  parity_arb_max_combined_cents?: number;
  parity_arb_allocation_pct?: number;
  overnight_guard_enabled?: number;
  sprint2_calibrator_enabled?: number;
  sprint2_phase_a_maker_enabled?: number;
  sprint2_phase_d_twap_enabled?: number;
  sprint2_markout_logging_enabled?: number;
  sprint2_silence_demo_503_in_live?: number;
  sprint2_strict_price_floor_enabled?: number;
  sprint2_eth_stricter_filter_enabled?: number;
  sprint2_isolate_gemini_exits_enabled?: number;
  sprint2_staged_exit_enabled?: number;
  edge_min_maker_cents?: number;
  edge_min_taker_cents?: number;
  anti_slippage_min_edge_cents?: number;
  price_floor_maker_cents?: number;
  price_floor_taker_cents?: number;
  use_calibrated_prob_live?: number;
  panic_fade_enabled?: number;
  panic_fade_shadow_enabled?: number;
  panic_threshold_cents?: number;
  panic_window_sec?: number;
  panic_min_time_remaining_sec?: number;
  cooldown_markets_after_loss?: number;
  shadow_ofi_vpin_enabled?: number;
  shadow_as_binary_maker_enabled?: number;
  shadow_vpin_toxic_threshold?: number;
  shadow_maker_queue_penetration_cents?: number;
  hold_to_settlement_shadow_enabled?: number;
}

export interface TradeRecord {
  id: number;
  user_id: number;
  created_at: string;
  mode: string;
  ticker: string;
  side: string;
  contracts: number;
  price_cents: number;
  cost_usd: number;
  client_order_id: string;
  order_id?: string;
  fill_ids?: string[];
  reason: string;
  status: string;
  pnl_usd: number;
  predicted_prob_yes?: number;
  strategy_mode?: string;
  model_probs?: Record<string, number>;
  ml_snapshot_id?: number;
  fee_usd?: number | null;
  fee_source?: "exchange" | "fee_schedule_estimate";
}

export interface MlExecutionEvent {
  snapshot_id: number;
  round_id: string;
  trade_id?: number;
  occurred_at: string;
  outcome: "attempted" | "filled" | "settled";
  side: string;
  requested_contracts: number;
  requested_price_cents: number | null;
  filled_contracts: number;
  average_fill_price_cents: number | null;
  order_id: string | null;
  client_order_id: string | null;
  fee_usd: number | null;
  fee_source?: "exchange" | "fee_schedule_estimate" | null;
  pnl_usd: number | null;
  resolution_source?: MlResolutionSource | null;
}

export interface OpenPosition {
  side: "yes" | "no";
  entry_cents: number;
  contracts: number;
  opened_at_ms?: number;
  close_time?: string;
  tp_order_id?: string;
  tp_price?: number;
  tp_cents?: number;
  sl_cents?: number;
  trail_armed?: boolean;
  be_armed?: boolean;
  external?: boolean;
  is_endgame?: boolean;
  runner_100c?: boolean;
  scale_out_50?: boolean;
  entry_is_maker?: boolean;
  _last_shield_log_ts?: number;
  _tp_recorded_fills?: number;
  _tp_order_contracts?: number;
  _scale_out_initial_contracts?: number;
  _sl_confirm_ticks?: number;
  _sl_first_seen_ms?: number;
  _sl_retries?: number;
  _last_exit_warn_ts?: number;
  _next_sl_slice_ms?: number;
  _last_sl_fill_ms?: number;
  _sl_vacuum_hold_done?: boolean;
  _last_bot_exit_ms?: number;
  _sl_target_loss_ticks?: number;
  _sl_target_loss_ms?: number;
  _theta_loss_ticks?: number;
  _theta_first_seen_ms?: number;
  _late_lock_ticks?: number;
  _late_lock_first_ms?: number;
  _prot_pullback_ticks?: number;
  _prot_pullback_ms?: number;
  _exact_contracts?: number;
  _external_tp_attempted?: boolean;
  _endgame_addon_done?: boolean;
  _elastic_tp_expanded?: boolean;
  _exit_target_bid_cents?: number;
  _exit_retries?: number;
}

export interface LogRecord {
  id: number;
  user_id: number;
  created_at: string;
  level: string;
  message: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  user_id: number;
  p256dh: string;
  auth: string;
  created_at: string;
}

export interface GeminiQuotaPersistentState {
  day_key: string;
  month_key: string;
  requests_today: number;
  requests_month: number;
  cache_hits_today: number;
  tokens_today: number;
  tokens_month: number;
  estimated_cost_today_usd: number;
  estimated_cost_month_usd: number;
  rpm_limit: number;
  daily_req_limit: number;
  monthly_budget_usd: number;
  exhausted: boolean;
  exhaustion_kind: "monthly_spend_cap" | "daily_quota" | "rate_limit_429" | "budget_cap" | null;
  last_ok_at: string | null;
  last_429_at: string | null;
  last_429_message: string | null;
  last_admin_alert_at: string | null;
}

const DEFAULT_GEMINI_QUOTA_STATE: GeminiQuotaPersistentState = {
  day_key: "",
  month_key: "",
  requests_today: 0,
  requests_month: 0,
  cache_hits_today: 0,
  tokens_today: 0,
  tokens_month: 0,
  estimated_cost_today_usd: 0,
  estimated_cost_month_usd: 0,
  rpm_limit: 15,
  daily_req_limit: 1500,
  monthly_budget_usd: 20,
  exhausted: false,
  exhaustion_kind: null,
  last_ok_at: null,
  last_429_at: null,
  last_429_message: null,
  last_admin_alert_at: null,
};

export interface AuditLogRecord {
  id: number;
  created_at: string;
  actor_id: number | null;
  actor_email: string;
  action: string;
  target: string;
  details: string;
  ip_address: string;
}

export interface CustomPresetRecord {
  id: number;
  user_id: number;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  settings: Partial<BotConfig>;
}

export interface BotRuntimeRiskState {
  close_only: boolean;
  auto_close_only_day: string;
  auto_close_only_source: "" | "daily_loss" | "daily_profit" | "trailing_lock";
  daily_loss_hit_day: string;
  daily_profit_hit_day: string;
  daily_spend_hit_day: string;
  trailing_lock_hit_day: string;
  peak_today_pnl_by_day: Record<string, number>;
  global_sl_cooldown_until: number;
  recent_global_sl_timestamps: number[];
  series_sl_pause_until: Record<string, number>;
  series_sl_streak: Record<string, number>;
  last_round_outcome_by_ticker: Record<string, { outcome: "SL" | "WIN_OR_PROTECTED"; ts: number }>;
  updated_at: string;
}

export const DEFAULT_CONFIG: Omit<BotConfig, "user_id"> = {
  mode: "demo",
  api_key_id: "",
  private_key_pem: "",
  demo_api_key_id: "",
  demo_private_key_pem: "",
  live_api_key_id: "",
  live_private_key_pem: "",
  series_ticker: "KXBTC15M",
  strategy_mode: "ai_quant_hybrid",
  side: "no",
  rsi_overbought: 75.0,
  rsi_oversold: 25.0,
  min_price_cents: 22,
  max_price_cents: 78,
  min_minutes_left: 2.0,
  max_minutes_left: 13.8,
  contracts_per_trade: 3,
  max_daily_spend_usd: 100.0,
  max_trades_per_market: 3,
  max_daily_trades_per_series: 18,
  dynamic_trades_by_volatility: 1,
  poll_interval_sec: 2,
  tp_cents: 16,
  sl_cents: 18,
  min_edge_cents: 6,
  max_spread_cents: 5,
  use_kelly: 1,
  kelly_fraction: 0.25,
  min_atr_pct: 0.04,
  max_atr_pct: 0.38,
  max_daily_loss_usd: 20.0,
  max_daily_profit_usd: 0.0,
  reentry_cooldown_sec: 60,
  maker_entry: 0,
  maker_timeout_sec: 10,
  ioc_fallback_max_drift_cents: 0,
  trade_start_hour: 0,
  trade_end_hour: 23,
  auto_running: 0,
  stopped_by_user: 0,
  auto_schedule_start: 1,
  settlements_since_ts: "",
  prob_model: "ensemble",
  ai_min_confidence: 68,
  ntfy_topic: "",
  auto_select_profile: 0,
  admin_adaptive_mode: 0,
  admin_strategy_override: "",
  multi_series_scan: 0,
  enabled_series: [...DEFAULT_ENABLED_15M_SERIES],
  max_total_open_positions: 6,
  sizing_mode: "pct_balance",
  order_size_pct: 4.0,
  order_size_usd: 100.0,
  max_order_usd: 5000.0,
  liquidity_guard_mode: "maker_overflow",
  max_book_impact_cents: 1,
  manual_pos_sl_mode: "hold_settlement",
  strike_shield_enabled: 1,
  auto_endgame_harvest: 1,
  endgame_size_mult: 1.5,
  scale_out_50_enabled: 1,
  trailing_equity_lock_enabled: 1,
  trailing_lock_activate_usd: 25.0,
  trailing_lock_keep_pct: 65,
  macro_news_pause_enabled: 1,
  smart_maker_first_enabled: 1,
  btc_lead_lag_enabled: 1,
  theta_cliff_stop_enabled: 1,
  streak_accelerator_enabled: 1,
  runner_smart_harvest_enabled: 1,
  midround_gamma_shield_enabled: 1,
  midround_min_minutes: 2.8,
  midround_min_strike_atr: 0.15,
  copilot_endgame_only: 0,
  auto_scale_daily_locks: 0,
  pre_endgame_discount_enabled: 0,
  winner_endgame_addons_enabled: 1,
  elastic_tp_enabled: 0,
  endgame_maker_snipe_enabled: 1,
  weekend_auto_schedule: 1,
  ml_model_enabled: 0,
  parity_arb_enabled: 1,
  parity_arb_max_combined_cents: 96,
  parity_arb_allocation_pct: 20,
  overnight_guard_enabled: 1,
  sprint2_calibrator_enabled: 0,
  sprint2_phase_a_maker_enabled: 0,
  sprint2_phase_d_twap_enabled: 0,
  sprint2_markout_logging_enabled: 1,
  sprint2_silence_demo_503_in_live: 1,
  sprint2_strict_price_floor_enabled: 1,
  sprint2_eth_stricter_filter_enabled: 0,
  sprint2_isolate_gemini_exits_enabled: 1,
  sprint2_staged_exit_enabled: 1,
  edge_min_maker_cents: 7,
  edge_min_taker_cents: 8,
  anti_slippage_min_edge_cents: 5,
  price_floor_maker_cents: 42,
  price_floor_taker_cents: 50,
  use_calibrated_prob_live: 0,
  panic_fade_enabled: 0,
  panic_fade_shadow_enabled: 1,
  panic_threshold_cents: 4,
  panic_window_sec: 30,
  panic_min_time_remaining_sec: 180,
  cooldown_markets_after_loss: 3,
  shadow_ofi_vpin_enabled: 0,
  shadow_as_binary_maker_enabled: 0,
  shadow_vpin_toxic_threshold: 0.65,
  shadow_maker_queue_penetration_cents: 1,
  hold_to_settlement_shadow_enabled: 1,
  blocked_hours_by_series: {},
  telegram_bot_token: "",
  telegram_chat_id: "",
};

// In-memory store (migrated from SQLite for AI Studio ephemeral container)
const usersMap = new Map<number, User>();
const configsMap = new Map<number, BotConfig>();
const tradesList: TradeRecord[] = [];
const positionsMap = new Map<string, OpenPosition & { user_id: number; mode: string; ticker: string; updated_at: string }>();
const logsList: LogRecord[] = [];
const pushSubsMap = new Map<string, PushSubscriptionRecord>();
const auditLogsList: AuditLogRecord[] = [];
const customPresetsList: CustomPresetRecord[] = [];
const telemetryList: TelemetryEventRecord[] = [];
const MAX_TELEMETRY_EVENTS = 800;
const MAX_TRADES_IN_MEMORY = 4000;
const mlDatasetList: MlDatasetRecord[] = [];
const mlInvalidPriceErrorLoggedByHour = new Set<string>();
let globalMlModel: LocalMlModelArtifact | null = null;
let globalMlModelDisabledByAdmin = false;
let sprint2ProtectionV2176Migrated = false;
let geminiQuotaState: GeminiQuotaPersistentState = { ...DEFAULT_GEMINI_QUOTA_STATE };
const MAX_PANIC_FADE_SHADOW_SIGNALS = 600;
const panicFadeShadowSignalsMap = new Map<number, any[]>();
const MAX_HOLD_TO_SETTLEMENT_SHADOW = 600;
const holdToSettlementShadowMap = new Map<number, HoldToSettlementShadowRecord[]>();

// Atomic file-backed persistence (skipped automatically during unit tests)
let nextUserId = 1;
let nextTradeId = 1;
let nextLogId = 1;
let nextAuditId = 1;
let nextCustomPresetId = 1;
let nextTelemetryId = 1;
let nextMlSnapshotId = 1;
let persistTimer: NodeJS.Timeout | null = null;
let persistenceLoaded = false;
let persistBlockedByCorruption = false;
let lastPersistError: string | null = null;
let lastPersistedAt: string | null = null;
let customPersistPathOverride: string | null = null;
let mlHourlyQualityCounts: Map<string, { total: number; invalid: number }> | null = null;

// Hydrated (decrypted) BotConfig cache per userId so hot paths (250ms SSE stream, 2.2s /api/live poll)
// avoid running 3x AES-256-GCM decrypts on every tick. Invalidated on every configsMap mutation.
const hydratedConfigCache = new Map<number, BotConfig>();
const botRiskStatesMap = new Map<string, BotRuntimeRiskState>();
const revokedSessionsMap = new Map<string, number>();

// ================= COINBASE MULTI-BOT & SUPERVISOR PERSISTENCE =================
export interface CoinbaseUserConfig {
  user_id: number;
  mode: "paper" | "live";
  cdp_key_name: string;
  cdp_private_key_pem: string;
  cdp_permissions_verified: boolean;
  cdp_can_transfer_blocked: boolean;
  s1_enabled: boolean;
  s1_btc_enabled: boolean;
  s1_eth_enabled: boolean;
  s1_sol_enabled: boolean;
  s2_enabled: boolean;
  s2_allow_short: boolean;
  spot_post_only_enabled: boolean;
  s1_live_validated: boolean;
  s2_live_validated: boolean;
  auto_running: boolean;
  stopped_by_user?: boolean;
  paper_started_at: string | null;
  paper_accumulated_sec: number;
  min_paper_days_before_live: number;
  live_activated_at: string | null;
  initial_live_size_cap_pct: number;
  initial_live_ramp_days: number;
  max_order_notional_usd: number;
  max_orders_per_minute: number;
  mark_price_sanity_band_bps: number;
  strategy_rules: CoinbaseStrategyRulesConfig;
  paper_baseline_reset_at?: string | null;
  v2191_coinbase_repair_applied?: boolean;
  v2192_overlays_enforced?: boolean;
  updated_at: string;
}

export const DEFAULT_COINBASE_USER_CONFIG: Omit<CoinbaseUserConfig, "user_id"> = {
  mode: "paper",
  cdp_key_name: "",
  cdp_private_key_pem: "",
  cdp_permissions_verified: false,
  cdp_can_transfer_blocked: false,
  s1_enabled: true,
  s1_btc_enabled: true,
  s1_eth_enabled: true,
  s1_sol_enabled: true,
  s2_enabled: true,
  s2_allow_short: false,
  spot_post_only_enabled: false,
  s1_live_validated: false,
  s2_live_validated: false,
  auto_running: false,
  stopped_by_user: false,
  paper_started_at: null,
  paper_accumulated_sec: 0,
  min_paper_days_before_live: 7,
  live_activated_at: null,
  initial_live_size_cap_pct: 25,
  initial_live_ramp_days: 7,
  max_order_notional_usd: 3_500,
  max_orders_per_minute: 10,
  mark_price_sanity_band_bps: 80,
  strategy_rules: cloneCoinbaseStrategyRules(DEFAULT_COINBASE_STRATEGY_RULES),
  paper_baseline_reset_at: null,
  v2191_coinbase_repair_applied: false,
  v2192_overlays_enforced: false,
  updated_at: "",
};

export interface CoinbasePersistedPosition {
  user_id: number;
  mode: "paper" | "live";
  asset: CryptoAssetSymbol;
  product_id: string;
  owner: CoinbaseSubSystemOwner;
  side: PositionDirection;
  contracts: number;
  avg_entry_price: number;
  initial_stop_price: number;
  active_stop_price: number;
  tp_limit_price: number | null;
  initial_r_price: number;
  initial_risk_usd: number;
  partial_taken: boolean;
  be_armed: boolean;
  trailing_armed: boolean;
  highest_since_entry: number;
  lowest_since_entry: number;
  bars_held_15m: number;
  filled_layers: number;
  entry_fees_paid_usd: number;
  accrued_funding_cost_usd: number;
  exchange_stop_order_id: string | null;
  exchange_tp_order_id: string | null;
  opened_at: string;
  updated_at: string;
}

export interface CoinbaseTradeRecord {
  id: number;
  user_id: number;
  created_at: string;
  opened_at?: string;
  closed_at?: string;
  duration_sec?: number;
  mode: "paper" | "live";
  system: CoinbaseSubSystemOwner;
  asset: CryptoAssetSymbol;
  product_id: string;
  side: PositionDirection;
  contracts: number;
  entry_price: number;
  exit_price: number;
  notional_usd: number;
  gross_pnl_usd?: number;
  fee_usd: number;
  funding_usd: number;
  pnl_usd: number;
  realized_r: number;
  mfe_r?: number;
  mae_r?: number;
  exit_reason: string;
  client_order_id: string;
  archived?: boolean;
  archived_at?: string;
  archive_reason?: string;
  baseline_id?: string;
}

export interface CoinbaseEquitySnapshot {
  ts_iso: string;
  mode: "paper" | "live";
  equity_usd: number;
  realized_pnl_usd: number;
  unrealized_pnl_usd: number;
  archived?: boolean;
  baseline_id?: string;
}

const MAX_COINBASE_TRADES = 2500;
const MAX_COINBASE_EQUITY_SNAPSHOTS_PER_USER = 720;
const MAX_COINBASE_ORDER_INTENTS = 1000;

const coinbaseConfigsMap = new Map<number, CoinbaseUserConfig>();
const hydratedCoinbaseConfigCache = new Map<number, CoinbaseUserConfig>();
const coinbasePositionsMap = new Map<string, CoinbasePersistedPosition>();
const coinbaseTradesList: CoinbaseTradeRecord[] = [];
const coinbaseEquitySnapshotsMap = new Map<number, CoinbaseEquitySnapshot[]>();
const coinbaseOrderIntentsMap = new Map<string, CoinbaseOrderIntentRecord>();
const portfolioSupervisorStatesMap = new Map<number, PersistedSupervisorUserState>();
let portfolioAdminMasterSwitch: { paused: boolean; reason: string } = { paused: false, reason: "" };
let nextCoinbaseTradeId = 1;

// O(1) ML round index + versioned quality report cache (eliminates 2x O(25k) array scans per snapshot insert)
interface MlRoundIndexEntry {
  earlyIdx: number;
  midIdx: number;
  lastLateIdx: number;
  maxSeq: number;
}
let mlDatasetVersion = 0;
let mlRoundIndex: Map<string, MlRoundIndexEntry> | null = null;
let mlQualityReportCache: { version: number; cachedAtMs: number; report: MlQualityReport } | null = null;
const ML_QUALITY_REPORT_CACHE_TTL_MS = 5_000;

function markMlDatasetMutated(invalidateIndex = false): void {
  mlDatasetVersion++;
  mlQualityReportCache = null;
  if (invalidateIndex) mlRoundIndex = null;
}

function ensureMlRoundIndex(): Map<string, MlRoundIndexEntry> {
  if (mlRoundIndex) return mlRoundIndex;
  mlRoundIndex = new Map();
  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    const rid = r.round_id || r.ticker;
    let entry = mlRoundIndex.get(rid);
    if (!entry) {
      entry = { earlyIdx: -1, midIdx: -1, lastLateIdx: -1, maxSeq: 0 };
      mlRoundIndex.set(rid, entry);
    }
    if (r.phase_bucket === "early" && entry.earlyIdx === -1) entry.earlyIdx = i;
    else if (r.phase_bucket === "mid" && entry.midIdx === -1) entry.midIdx = i;
    else if (r.phase_bucket === "late") entry.lastLateIdx = i;
    const seq = Number(r.round_sequence || 0);
    if (seq > entry.maxSeq) entry.maxSeq = seq;
  }
  return mlRoundIndex;
}

export function getMemoryDiagnostics(): {
  rss_mb: number;
  heap_used_mb: number;
  heap_total_mb: number;
  external_mb: number;
  array_buffers_mb: number;
  collections: {
    users: number;
    configs_cached: number;
    coinbase_configs_cached: number;
    trades: number;
    positions: number;
    logs: number;
    audit_logs: number;
    telemetry_events: number;
    ml_dataset_records: number;
    ml_round_index_entries: number;
    coinbase_trades: number;
    coinbase_equity_snapshots: number;
    coinbase_order_intents: number;
    panic_fade_shadow_signals: number;
    hold_to_settlement_shadow: number;
  };
} {
  const m = process.memoryUsage();
  const toMb = (b: number) => Number((b / (1024 * 1024)).toFixed(1));
  let cbEqCount = 0;
  for (const arr of coinbaseEquitySnapshotsMap.values()) cbEqCount += arr.length;
  let pfCount = 0;
  for (const arr of panicFadeShadowSignalsMap.values()) pfCount += arr.length;
  let h2sCount = 0;
  for (const arr of holdToSettlementShadowMap.values()) h2sCount += arr.length;
  return {
    rss_mb: toMb(m.rss),
    heap_used_mb: toMb(m.heapUsed),
    heap_total_mb: toMb(m.heapTotal),
    external_mb: toMb(m.external),
    array_buffers_mb: toMb(m.arrayBuffers),
    collections: {
      users: usersMap.size,
      configs_cached: hydratedConfigCache.size,
      coinbase_configs_cached: hydratedCoinbaseConfigCache.size,
      trades: tradesList.length,
      positions: positionsMap.size,
      logs: logsList.length,
      audit_logs: auditLogsList.length,
      telemetry_events: telemetryList.length,
      ml_dataset_records: mlDatasetList.length,
      ml_round_index_entries: mlRoundIndex ? mlRoundIndex.size : 0,
      coinbase_trades: coinbaseTradesList.length,
      coinbase_equity_snapshots: cbEqCount,
      coinbase_order_intents: coinbaseOrderIntentsMap.size,
      panic_fade_shadow_signals: pfCount,
      hold_to_settlement_shadow: h2sCount,
    },
  };
}

/** Releases rebuildable in-memory database caches (ML quality report, round index, hourly counts, config caches, and excess telemetry/trades under pressure). */
export function pruneDatabaseCaches(aggressive = false): number {
  let pruned = 0;
  if (mlQualityReportCache) {
    mlQualityReportCache = null;
    pruned++;
  }
  if (aggressive || mlInvalidPriceErrorLoggedByHour.size > 200) {
    pruned += mlInvalidPriceErrorLoggedByHour.size;
    mlInvalidPriceErrorLoggedByHour.clear();
  }
  if (aggressive || isoDayKeyCache.size > 1000) {
    pruned += isoDayKeyCache.size;
    isoDayKeyCache.clear();
  }
  if (tradesList.length > MAX_TRADES_IN_MEMORY) {
    const drop = tradesList.length - MAX_TRADES_IN_MEMORY;
    tradesList.splice(0, drop);
    pruned += drop;
  }
  if (aggressive) {
    if (mlRoundIndex) {
      pruned += mlRoundIndex.size;
      mlRoundIndex = null;
    }
    if (mlHourlyQualityCounts) {
      pruned += mlHourlyQualityCounts.size;
      mlHourlyQualityCounts = null;
    }
    if (hydratedConfigCache.size > 0) {
      pruned += hydratedConfigCache.size;
      hydratedConfigCache.clear();
    }
    if (hydratedCoinbaseConfigCache.size > 0) {
      pruned += hydratedCoinbaseConfigCache.size;
      hydratedCoinbaseConfigCache.clear();
    }
    // Under memory pressure, drop silenced demo_noise telemetry first and cap buffer to 400 recent LIVE events
    for (let i = telemetryList.length - 1; i >= 0; i--) {
      if (telemetryList[i].context?.demo_noise === true) {
        telemetryList.splice(i, 1);
        pruned++;
      }
    }
    if (telemetryList.length > 400) {
      const drop = telemetryList.length - 400;
      telemetryList.splice(0, drop);
      pruned += drop;
    }
    if (logsList.length > 300) {
      const drop = logsList.length - 300;
      logsList.splice(0, drop);
      pruned += drop;
    }
    if (auditLogsList.length > 600) {
      const drop = auditLogsList.length - 600;
      auditLogsList.splice(0, drop);
      pruned += drop;
    }
    for (const [uid, arr] of holdToSettlementShadowMap.entries()) {
      if (arr.length > 300) {
        const drop = arr.length - 300;
        holdToSettlementShadowMap.set(uid, arr.slice(-300));
        pruned += drop;
      }
    }
  }
  return pruned;
}

function getMlSnapshotHourKey(record: MlDatasetRecord): string {
  const calendar = getMlChicagoCalendar(Date.parse(record.captured_at));
  return `${calendar.day_key}T${String(calendar.hour).padStart(2, "0")}:00`;
}

function isMlSnapshotPriceInvalid(record: MlDatasetRecord): boolean {
  return record.price_valid === undefined
    ? !validateMlQuotes({
        yes_bid: record.yes_bid ?? null,
        yes_ask: record.yes_ask ?? null,
        no_bid: record.no_bid ?? null,
        no_ask: record.no_ask ?? null,
        last_price_cents: record.last_price_cents ?? null,
        quote_source: record.quote_source ?? null,
      }).price_valid
    : !record.price_valid;
}

function updateMlHourlyQualityCount(record: MlDatasetRecord, delta: 1 | -1): void {
  if (!mlHourlyQualityCounts) return;
  const key = getMlSnapshotHourKey(record);
  const count = mlHourlyQualityCounts.get(key) || { total: 0, invalid: 0 };
  count.total += delta;
  if (isMlSnapshotPriceInvalid(record)) count.invalid += delta;
  if (count.total <= 0) mlHourlyQualityCounts.delete(key);
  else mlHourlyQualityCounts.set(key, count);
}

function getMlHourlyQualityCount(hourKey: string): { total: number; invalid: number } | null {
  if (!mlHourlyQualityCounts) {
    mlHourlyQualityCounts = new Map();
    for (const record of mlDatasetList) updateMlHourlyQualityCount(record, 1);
  }
  return mlHourlyQualityCounts.get(hourKey) || null;
}

function isTestRuntime(): boolean {
  if (customPersistPathOverride) return false;
  return (
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.argv.some((a) => a.includes("--test") || a.endsWith(".test.ts") || a.endsWith(".test.js"))
  );
}

export function setPersistPathForTest(filePath: string | null): void {
  customPersistPathOverride = filePath;
  persistenceLoaded = false;
  persistBlockedByCorruption = false;
  lastPersistError = null;
  lastPersistedAt = null;
  cachedDiskMasterKey = undefined;
  hydratedConfigCache.clear();
}

export function resetInMemoryDbForTest(): void {
  usersMap.clear();
  configsMap.clear();
  hydratedConfigCache.clear();
  tradesList.length = 0;
  positionsMap.clear();
  logsList.length = 0;
  pushSubsMap.clear();
  auditLogsList.length = 0;
  customPresetsList.length = 0;
  telemetryList.length = 0;
  mlDatasetList.length = 0;
  mlHourlyQualityCounts = null;
  mlRoundIndex = null;
  mlQualityReportCache = null;
  mlDatasetVersion = 0;
  mlInvalidPriceErrorLoggedByHour.clear();
  globalMlModel = null;
  globalMlModelDisabledByAdmin = false;
  geminiQuotaState = { ...DEFAULT_GEMINI_QUOTA_STATE };
  botRiskStatesMap.clear();
  revokedSessionsMap.clear();
  coinbaseConfigsMap.clear();
  hydratedCoinbaseConfigCache.clear();
  coinbasePositionsMap.clear();
  coinbaseTradesList.length = 0;
  coinbaseEquitySnapshotsMap.clear();
  coinbaseOrderIntentsMap.clear();
  portfolioSupervisorStatesMap.clear();
  portfolioAdminMasterSwitch = { paused: false, reason: "" };
  panicFadeShadowSignalsMap.clear();
  holdToSettlementShadowMap.clear();
  nextCoinbaseTradeId = 1;
  nextUserId = 1;
  nextTradeId = 1;
  nextLogId = 1;
  nextAuditId = 1;
  nextCustomPresetId = 1;
  nextTelemetryId = 1;
  nextMlSnapshotId = 1;
  persistenceLoaded = false;
  persistBlockedByCorruption = false;
  lastPersistError = null;
}

export function getPersistFilePath(): string | null {
  if (customPersistPathOverride) return path.resolve(customPersistPathOverride);
  if (isTestRuntime()) return null;
  const explicit = (process.env.PERSIST_DB_PATH || "").trim();
  if (explicit) return path.resolve(explicit);
  const diskDir = (process.env.RENDER_DISK_PATH || process.env.DATA_DIR || "").trim();
  const baseDir = diskDir ? path.resolve(diskDir) : path.join(process.cwd(), "data");
  return path.join(baseDir, "kalshi-state.json");
}

function getBackupFilePath(filePath: string): string {
  return `${filePath}.bak`;
}

function getMasterKeyFilePath(filePath: string): string {
  return path.join(path.dirname(filePath), ".kalshi-master.key");
}

let persistInFlight = false;
let persistPending = false;
let persistGeneration = 0;

function buildDbSnapshotJson(): string {
  // NOTE: the ML dataset is NOT embedded here on purpose. It lives in its own
  // streaming NDJSON file (kalshi-ml-dataset.ndjson, see flushMlDatasetToDisk)
  // so the hot persist path stays ~2-3 MB instead of ~40 MB. loadDbFromDisk()
  // still reads legacy kalshi-ml-dataset.json or embedded snap.mlDataset on
  // migration boot.
  return JSON.stringify({
    version: 2,
    nextUserId,
    nextTradeId,
    nextCoinbaseTradeId,
    nextLogId,
    nextAuditId,
    nextCustomPresetId,
    nextTelemetryId,
    nextMlSnapshotId,
    users: Array.from(usersMap.values()),
    configs: Array.from(configsMap.values()),
    trades: tradesList.slice(-4000),
    positions: Array.from(positionsMap.entries()),
    logs: logsList.slice(-800),
    pushSubs: Array.from(pushSubsMap.values()),
    auditLogs: auditLogsList.slice(-2000),
    customPresets: customPresetsList.slice(-500),
    telemetryEvents: telemetryList.slice(-MAX_TELEMETRY_EVENTS),
    globalMlModel,
    globalMlModelDisabledByAdmin,
    sprint2ProtectionV2176Migrated,
    geminiQuotaState,
    botRiskStates: Array.from(botRiskStatesMap.entries()),
    revokedSessions: Array.from(revokedSessionsMap.entries()),
    coinbaseConfigs: Array.from(coinbaseConfigsMap.values()),
    coinbasePositions: Array.from(coinbasePositionsMap.entries()),
    coinbaseTrades: coinbaseTradesList.slice(-MAX_COINBASE_TRADES),
    coinbaseEquitySnapshots: Array.from(coinbaseEquitySnapshotsMap.entries()),
    coinbaseOrderIntents: Array.from(coinbaseOrderIntentsMap.values()).slice(-MAX_COINBASE_ORDER_INTENTS),
    portfolioSupervisorStates: Array.from(portfolioSupervisorStatesMap.entries()),
    portfolioAdminMasterSwitch,
    panicFadeShadowSignals: Array.from(panicFadeShadowSignalsMap.entries()),
    holdToSettlementShadow: Array.from(holdToSettlementShadowMap.entries()).map(([uid, arr]) => [
      uid,
      arr.slice(-MAX_HOLD_TO_SETTLEMENT_SHADOW),
    ]),
  });
}

function writeAtomicSyncWithFsync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  // Keep a rolling backup of the previous valid state before replacing
  if (fs.existsSync(filePath)) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 2) {
        fs.copyFileSync(filePath, getBackupFilePath(filePath));
      }
    } catch {
      // Best-effort backup copy
    }
  }
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function flushDbToDisk(options?: { includeMlDataset?: boolean }): boolean {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (slowPersistTimer) {
    clearTimeout(slowPersistTimer);
    slowPersistTimer = null;
  }
  if (persistBlockedByCorruption) return false;
  const filePath = getPersistFilePath();
  if (!filePath) return false;
  persistGeneration++;
  try {
    writeAtomicSyncWithFsync(filePath, buildDbSnapshotJson());
    // Skip synchronous ML dataset flush during routine config/credential writes
    // so the Node event loop never stalls on a large dataset write; gracefulShutdown
    // passes { includeMlDataset: true } to guarantee durability on process exit.
    if (options?.includeMlDataset === true) {
      flushMlDatasetToDisk();
    }
    lastPersistError = null;
    lastPersistedAt = new Date().toISOString();
    return true;
  } catch (err) {
    lastPersistError = err instanceof Error ? err.message : String(err);
    console.warn("[DB Persist Warning]", lastPersistError);
    return false;
  }
}

async function flushDbToDiskAsync(): Promise<void> {
  if (persistBlockedByCorruption) return;
  const filePath = getPersistFilePath();
  if (!filePath) return;
  if (persistInFlight) {
    persistPending = true;
    return;
  }
  persistInFlight = true;
  try {
    do {
      persistPending = false;
      const dir = path.dirname(filePath);
      await fs.promises.mkdir(dir, { recursive: true });
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.size > 2) {
          await fs.promises.copyFile(filePath, getBackupFilePath(filePath));
        }
      } catch {
        // File does not exist yet or best-effort backup copy failed
      }
      const tmpPath = `${filePath}.${process.pid}.async.tmp`;
      const fh = await fs.promises.open(tmpPath, "w", 0o600);
      try {
        const generation = persistGeneration;
        const snapshot = buildDbSnapshotJson();
        await fh.writeFile(snapshot, "utf8");
        await fh.sync();
        if (generation !== persistGeneration) {
          persistPending = true;
          continue;
        }
        // Keep the generation check and rename in one event-loop turn so an older async snapshot
        // cannot replace a newer synchronous credential/configuration write.
        fs.renameSync(tmpPath, filePath);
      } finally {
        await fh.close();
      }
      lastPersistError = null;
      lastPersistedAt = new Date().toISOString();
    } while (persistPending);
  } catch (err) {
    lastPersistError = err instanceof Error ? err.message : String(err);
    console.warn("[DB Async Persist Warning]", lastPersistError);
  } finally {
    persistInFlight = false;
  }
}

// ================= ML DATASET: STREAMING NDJSON PERSIST FILE =================
// Stores the ML dataset as chunked newline-delimited JSON (kalshi-ml-dataset.ndjson)
// so periodic 5-minute flushes and shutdown writes never allocate a monolithic
// ~40 MB JSON.stringify string in the V8 heap (<1 MB peak write buffer).
// Backward-compatible loader migrates transparently from legacy kalshi-ml-dataset.json
// or embedded kalshi-state.json snapshots on first boot.
const ML_DATASET_FILE_NAME = "kalshi-ml-dataset.ndjson";
const ML_DATASET_LEGACY_FILE_NAME = "kalshi-ml-dataset.json";
const ML_NDJSON_WRITE_CHUNK_RECORDS = 250;
const ML_DATASET_PERSIST_DEBOUNCE_MS = 5 * 60_000;
let mlDatasetPersistTimer: NodeJS.Timeout | null = null;
let mlDatasetPersistInFlight = false;
let mlDatasetPersistPending = false;
let mlDatasetPersistGeneration = 0;

export function getMlDatasetFilePath(): string | null {
  const mainPath = getPersistFilePath();
  if (!mainPath) return null;
  return path.join(path.dirname(mainPath), ML_DATASET_FILE_NAME);
}

function getLegacyMlDatasetFilePath(): string | null {
  const mainPath = getPersistFilePath();
  if (!mainPath) return null;
  return path.join(path.dirname(mainPath), ML_DATASET_LEGACY_FILE_NAME);
}

export function flushMlDatasetToDisk(): boolean {
  if (mlDatasetPersistTimer) {
    clearTimeout(mlDatasetPersistTimer);
    mlDatasetPersistTimer = null;
  }
  if (persistBlockedByCorruption) return false;
  const filePath = getMlDatasetFilePath();
  if (!filePath) return false;
  mlDatasetPersistGeneration++;
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(filePath)) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.size > 2) {
          fs.copyFileSync(filePath, getBackupFilePath(filePath));
        }
      } catch {
        // Best-effort backup copy
      }
    }
    const startIdx = Math.max(0, mlDatasetList.length - ML_MAX_DATASET_RECORDS);
    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      const metaLine = `${JSON.stringify({ __meta: true, version: 2, nextMlSnapshotId })}\n`;
      fs.writeSync(fd, metaLine, null, "utf8");
      let chunk = "";
      let countInChunk = 0;
      for (let i = startIdx; i < mlDatasetList.length; i++) {
        chunk += `${JSON.stringify(mlDatasetList[i])}\n`;
        countInChunk++;
        if (countInChunk >= ML_NDJSON_WRITE_CHUNK_RECORDS) {
          fs.writeSync(fd, chunk, null, "utf8");
          chunk = "";
          countInChunk = 0;
        }
      }
      if (chunk.length > 0) {
        fs.writeSync(fd, chunk, null, "utf8");
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    console.warn("[ML Dataset Persist Warning]", err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function flushMlDatasetToDiskAsync(): Promise<void> {
  if (persistBlockedByCorruption) return;
  const filePath = getMlDatasetFilePath();
  if (!filePath) return;
  if (mlDatasetPersistInFlight) {
    mlDatasetPersistPending = true;
    return;
  }
  mlDatasetPersistInFlight = true;
  try {
    do {
      mlDatasetPersistPending = false;
      const dir = path.dirname(filePath);
      await fs.promises.mkdir(dir, { recursive: true });
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.size > 2) {
          await fs.promises.copyFile(filePath, getBackupFilePath(filePath));
        }
      } catch {
        // File does not exist yet or best-effort backup copy failed
      }
      // NOTE: the tmp suffix intentionally does NOT end in ".async.tmp", so the
      // persistence race test (which monkey-patches fsPromises.open for that
      // suffix) never intercepts dataset writes.
      const tmpPath = `${filePath}.${process.pid}.ml-async.tmp`;
      const fh = await fs.promises.open(tmpPath, "w", 0o600);
      let renamed = false;
      try {
        const generation = mlDatasetPersistGeneration;
        const records = mlDatasetList.slice(-ML_MAX_DATASET_RECORDS);
        const metaLine = `${JSON.stringify({ __meta: true, version: 2, nextMlSnapshotId })}\n`;
        await fh.write(metaLine, undefined, "utf8");
        let chunk = "";
        let countInChunk = 0;
        let chunksWritten = 0;
        let aborted = false;
        for (let i = 0; i < records.length; i++) {
          chunk += `${JSON.stringify(records[i])}\n`;
          countInChunk++;
          if (countInChunk >= ML_NDJSON_WRITE_CHUNK_RECORDS) {
            await fh.write(chunk, undefined, "utf8");
            chunk = "";
            countInChunk = 0;
            chunksWritten++;
            if (generation !== mlDatasetPersistGeneration) {
              mlDatasetPersistPending = true;
              aborted = true;
              break;
            }
            // Yield to the event loop every 1,000 records so background flushes never stall live orderbook ticks.
            if (chunksWritten % 4 === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
        }
        if (aborted) continue;
        if (chunk.length > 0) {
          await fh.write(chunk, undefined, "utf8");
        }
        await fh.sync();
        if (generation !== mlDatasetPersistGeneration) {
          mlDatasetPersistPending = true;
          continue;
        }
        fs.renameSync(tmpPath, filePath);
        renamed = true;
      } finally {
        await fh.close();
        if (!renamed) {
          try {
            await fs.promises.unlink(tmpPath);
          } catch {}
        }
      }
    } while (mlDatasetPersistPending);
  } catch (err) {
    console.warn("[ML Dataset Async Persist Warning]", err instanceof Error ? err.message : String(err));
  } finally {
    mlDatasetPersistInFlight = false;
  }
}

export function scheduleMlDatasetPersist(): void {
  if (isTestRuntime() || persistBlockedByCorruption) return;
  mlDatasetPersistGeneration++;
  if (mlDatasetPersistTimer) return;
  mlDatasetPersistTimer = setTimeout(() => {
    mlDatasetPersistTimer = null;
    flushMlDatasetToDiskAsync().catch(() => {});
  }, ML_DATASET_PERSIST_DEBOUNCE_MS);
  if (typeof mlDatasetPersistTimer.unref === "function") {
    mlDatasetPersistTimer.unref();
  }
}

function tryReadMlDatasetNdjsonFile(
  candidatePath: string
): { ok: boolean; records?: MlDatasetRecord[]; nextMlSnapshotId?: number; exists: boolean; truncatedLines?: number } {
  if (!fs.existsSync(candidatePath)) return { ok: false, exists: false };
  const READ_BUF_SIZE = 256 * 1024;
  const buf = Buffer.allocUnsafe(READ_BUF_SIZE);
  const decoder = new StringDecoder("utf8");
  const records: MlDatasetRecord[] = [];
  let parsedMeta = false;
  let metaNextId = 1;
  let truncatedLines = 0;
  let leftover = "";
  let totalNonEmptyLines = 0;

  const processLine = (rawLine: string, isFinalLine: boolean): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    totalNonEmptyLines++;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== "object") {
        truncatedLines++;
        return;
      }
      if ((obj as any).__meta === true) {
        parsedMeta = true;
        metaNextId = Math.max(metaNextId, Number((obj as any).nextMlSnapshotId || 1));
        return;
      }
      if (typeof (obj as any).ticker === "string") {
        records.push(obj as MlDatasetRecord);
        if (records.length > ML_MAX_DATASET_RECORDS * 1.15) {
          records.splice(0, records.length - ML_MAX_DATASET_RECORDS);
        }
      } else {
        truncatedLines++;
      }
    } catch {
      truncatedLines++;
      if (!isFinalLine) {
        // Non-final malformed line still counted so totally corrupt files fall back to .bak
      }
    }
  };

  let fd: number | null = null;
  try {
    fd = fs.openSync(candidatePath, "r");
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, READ_BUF_SIZE, null)) > 0) {
      const text = leftover + decoder.write(buf.subarray(0, bytesRead));
      let lineStart = 0;
      let nlIdx = text.indexOf("\n", lineStart);
      while (nlIdx !== -1) {
        processLine(text.slice(lineStart, nlIdx), false);
        lineStart = nlIdx + 1;
        nlIdx = text.indexOf("\n", lineStart);
      }
      leftover = text.slice(lineStart);
    }
    const tail = leftover + decoder.end();
    if (tail.trim()) {
      processLine(tail, true);
    }
  } catch {
    return { ok: false, exists: true };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  if (totalNonEmptyLines === 0) return { ok: false, exists: true };
  // Valid if we parsed the meta header (even for an intentionally empty 0-record dataset)
  // OR we recovered at least one valid record (tolerating a truncated final line).
  if (!parsedMeta && records.length === 0) {
    return { ok: false, exists: true, truncatedLines };
  }
  const capped = records.length > ML_MAX_DATASET_RECORDS ? records.slice(-ML_MAX_DATASET_RECORDS) : records;
  return { ok: true, exists: true, records: capped, nextMlSnapshotId: metaNextId, truncatedLines };
}

function tryReadMlDatasetLegacyJsonFile(candidatePath: string): { ok: boolean; snap?: any; exists: boolean } {
  if (!fs.existsSync(candidatePath)) return { ok: false, exists: false };
  try {
    const raw = fs.readFileSync(candidatePath, "utf8");
    if (!raw.trim()) return { ok: false, exists: true };
    const snap = JSON.parse(raw);
    if (!snap || typeof snap !== "object" || !Array.isArray(snap.mlDataset)) {
      return { ok: false, exists: true };
    }
    return { ok: true, exists: true, snap };
  } catch {
    return { ok: false, exists: true };
  }
}

function applyLoadedMlDataset(records: MlDatasetRecord[], loadedNextId: number): void {
  mlDatasetList.length = 0;
  mlDatasetList.push(...records.slice(-ML_MAX_DATASET_RECORDS));
  mlHourlyQualityCounts = null;
  markMlDatasetMutated(true);
  const maxId = mlDatasetList.length ? Number(mlDatasetList[mlDatasetList.length - 1].id) || 0 : 0;
  nextMlSnapshotId = Math.max(nextMlSnapshotId, Number(loadedNextId || 1), maxId + 1);
}

function loadMlDatasetFromDisk(): void {
  const ndjsonPath = getMlDatasetFilePath();
  if (!ndjsonPath) return;

  // 1. Primary streaming NDJSON file
  const primaryNdjson = tryReadMlDatasetNdjsonFile(ndjsonPath);
  if (primaryNdjson.ok && primaryNdjson.records) {
    applyLoadedMlDataset(primaryNdjson.records, primaryNdjson.nextMlSnapshotId || 1);
    if (primaryNdjson.truncatedLines && primaryNdjson.truncatedLines > 0) {
      console.warn(
        `[ML Dataset Load] Ignored ${primaryNdjson.truncatedLines} truncated/malformed NDJSON line(s) in ${ndjsonPath}; loaded ${mlDatasetList.length} records.`
      );
    }
    return;
  }

  // 2. Backup streaming NDJSON file
  const ndjsonBackupPath = getBackupFilePath(ndjsonPath);
  const backupNdjson = tryReadMlDatasetNdjsonFile(ndjsonBackupPath);
  if (backupNdjson.ok && backupNdjson.records) {
    applyLoadedMlDataset(backupNdjson.records, backupNdjson.nextMlSnapshotId || 1);
    console.warn(`[ML Dataset Load Recovery] Recovered ML dataset from NDJSON backup ${ndjsonBackupPath}`);
    return;
  }

  // 3. Legacy monolithic JSON file (seamless migration from kalshi-ml-dataset.json)
  const legacyPath = getLegacyMlDatasetFilePath();
  if (legacyPath) {
    const legacyPrimary = tryReadMlDatasetLegacyJsonFile(legacyPath);
    if (legacyPrimary.ok && legacyPrimary.snap) {
      applyLoadedMlDataset(legacyPrimary.snap.mlDataset, legacyPrimary.snap.nextMlSnapshotId || 1);
      console.log(`[ML Dataset Migration] Loaded ${mlDatasetList.length} records from legacy ${legacyPath}; next flush will persist as streaming NDJSON.`);
      return;
    }
    const legacyBackupPath = getBackupFilePath(legacyPath);
    const legacyBackup = tryReadMlDatasetLegacyJsonFile(legacyBackupPath);
    if (legacyBackup.ok && legacyBackup.snap) {
      applyLoadedMlDataset(legacyBackup.snap.mlDataset, legacyBackup.snap.nextMlSnapshotId || 1);
      console.warn(`[ML Dataset Load Recovery] Recovered ML dataset from legacy backup ${legacyBackupPath}`);
      return;
    }
  }

  if (primaryNdjson.exists) {
    console.warn("[ML Dataset Load] Dataset file unreadable; keeping dataset from main snapshot (may be empty).");
  }
  // No separate file yet: keep the dataset applyParsedSnapshot loaded from
  // the main snapshot (first boot after the migration).
}

function schedulePersist(immediate = false, durableSync = false): void {
  if (isTestRuntime() || persistBlockedByCorruption) return;
  persistGeneration++;
  if (durableSync) {
    // Guaranteed synchronous fsync for critical identity & Kalshi API credential mutations
    flushDbToDisk();
    return;
  }
  if (immediate) {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (slowPersistTimer) {
      clearTimeout(slowPersistTimer);
      slowPersistTimer = null;
    }
    // Non-blocking atomic persist so hot order execution never stalls the Node event loop
    queueMicrotask(() => {
      flushDbToDiskAsync().catch(() => {});
    });
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushDbToDiskAsync().catch(() => {});
  }, 1500);
  if (typeof persistTimer.unref === "function") {
    persistTimer.unref();
  }
}

// Slow persist: 60 s debounce for high-frequency, non-critical main-snapshot
// writers (logEvent, recordTelemetryEvent). Any other flush (immediate or
// debounced) picks up their changes sooner, so this only ever delays the
// write — it never loses data beyond the normal flush window.
let slowPersistTimer: NodeJS.Timeout | null = null;
const SLOW_PERSIST_DEBOUNCE_MS = 60_000;

function schedulePersistSlow(): void {
  if (isTestRuntime() || persistBlockedByCorruption) return;
  persistGeneration++;
  if (slowPersistTimer) return;
  slowPersistTimer = setTimeout(() => {
    slowPersistTimer = null;
    flushDbToDiskAsync().catch(() => {});
  }, SLOW_PERSIST_DEBOUNCE_MS);
  if (typeof slowPersistTimer.unref === "function") {
    slowPersistTimer.unref();
  }
}

function applyParsedSnapshot(snap: any): boolean {
  if (Array.isArray(snap.users)) {
    usersMap.clear();
    for (const u of snap.users) {
      if (u && Number.isFinite(Number(u.id))) usersMap.set(Number(u.id), u);
    }
  }
  if (Array.isArray(snap.configs)) {
    configsMap.clear();
    hydratedConfigCache.clear();
    for (const c of snap.configs) {
      if (c && Number.isFinite(Number(c.user_id))) configsMap.set(Number(c.user_id), c);
    }
  }
  sprint2ProtectionV2176Migrated = Boolean(snap.sprint2ProtectionV2176Migrated);
  if (!sprint2ProtectionV2176Migrated) {
    let migratedAny = false;
    for (const [uid, c] of configsMap.entries()) {
      configsMap.set(uid, {
        ...c,
        sprint2_staged_exit_enabled: 1,
        sprint2_strict_price_floor_enabled: 1,
        sprint2_isolate_gemini_exits_enabled: 1,
        sprint2_silence_demo_503_in_live: 1,
        sprint2_markout_logging_enabled: 1,
        sprint2_phase_a_maker_enabled: Number(c.sprint2_phase_a_maker_enabled ?? 0) === 1 ? 1 : 0,
        sprint2_phase_d_twap_enabled: Number(c.sprint2_phase_d_twap_enabled ?? 0) === 1 ? 1 : 0,
        sprint2_calibrator_enabled: Number(c.sprint2_calibrator_enabled ?? 0) === 1 ? 1 : 0,
        sprint2_eth_stricter_filter_enabled: Number(c.sprint2_eth_stricter_filter_enabled ?? 0) === 1 ? 1 : 0,
      });
      migratedAny = true;
    }
    hydratedConfigCache.clear();
    sprint2ProtectionV2176Migrated = true;
    if (migratedAny) schedulePersistSlow();
  }
  if (Array.isArray(snap.trades)) {
    tradesList.length = 0;
    tradesList.push(...snap.trades);
  }
  if (Array.isArray(snap.positions)) {
    positionsMap.clear();
    for (const entry of snap.positions) {
      if (Array.isArray(entry) && entry.length === 2) {
        positionsMap.set(String(entry[0]), entry[1]);
      }
    }
  }
  if (Array.isArray(snap.logs)) {
    logsList.length = 0;
    logsList.push(...snap.logs);
  }
  if (Array.isArray(snap.pushSubs)) {
    pushSubsMap.clear();
    for (const s of snap.pushSubs) {
      if (s?.endpoint) pushSubsMap.set(s.endpoint, s);
    }
  }
  if (Array.isArray(snap.auditLogs)) {
    auditLogsList.length = 0;
    auditLogsList.push(...snap.auditLogs);
  }
  if (Array.isArray(snap.customPresets)) {
    customPresetsList.length = 0;
    customPresetsList.push(...snap.customPresets);
  }
  if (Array.isArray(snap.telemetryEvents)) {
    telemetryList.length = 0;
    telemetryList.push(...snap.telemetryEvents.slice(-MAX_TELEMETRY_EVENTS));
  }
  if (Array.isArray(snap.mlDataset)) {
    mlDatasetList.length = 0;
    mlDatasetList.push(...snap.mlDataset.slice(-ML_MAX_DATASET_RECORDS));
    mlHourlyQualityCounts = null;
    markMlDatasetMutated(true);
  }
  globalMlModelDisabledByAdmin = Boolean(snap.globalMlModelDisabledByAdmin);
  if (snap.globalMlModel && typeof snap.globalMlModel === "object") {
    const validated = validateLocalMlModelArtifact(snap.globalMlModel);
    globalMlModel = validated.ok && validated.artifact ? validated.artifact : null;
  } else {
    globalMlModel = null;
  }
  if (snap.geminiQuotaState && typeof snap.geminiQuotaState === "object") {
    geminiQuotaState = {
      ...DEFAULT_GEMINI_QUOTA_STATE,
      ...snap.geminiQuotaState,
    };
  }
  if (Array.isArray(snap.botRiskStates)) {
    botRiskStatesMap.clear();
    for (const entry of snap.botRiskStates) {
      if (Array.isArray(entry) && entry.length === 2 && entry[1] && typeof entry[1] === "object") {
        botRiskStatesMap.set(String(entry[0]), entry[1] as BotRuntimeRiskState);
      }
    }
  }
  if (Array.isArray(snap.revokedSessions)) {
    revokedSessionsMap.clear();
    const nowSec = Math.floor(Date.now() / 1000);
    for (const entry of snap.revokedSessions) {
      if (Array.isArray(entry) && entry.length === 2) {
        const sig = String(entry[0] || "");
        const exp = Number(entry[1] || 0);
        if (sig && Number.isFinite(exp) && exp > nowSec) {
          revokedSessionsMap.set(sig, exp);
        }
      }
    }
  }
  nextUserId = Math.max(1, Number(snap.nextUserId || 1));
  nextTradeId = Math.max(1, Number(snap.nextTradeId || 1));
  nextCoinbaseTradeId = Math.max(1, Number(snap.nextCoinbaseTradeId || 1));
  nextLogId = Math.max(1, Number(snap.nextLogId || 1));
  nextAuditId = Math.max(1, Number(snap.nextAuditId || 1));
  nextCustomPresetId = Math.max(1, Number(snap.nextCustomPresetId || 1));
  nextTelemetryId = Math.max(1, Number(snap.nextTelemetryId || (telemetryList.length ? telemetryList[telemetryList.length - 1].id + 1 : 1)));
  nextMlSnapshotId = Math.max(1, Number(snap.nextMlSnapshotId || (mlDatasetList.length ? mlDatasetList[mlDatasetList.length - 1].id + 1 : 1)));

  // Versioned backward-compatible Coinbase & Portfolio Supervisor hydration (v1 -> v2 defaults)
  coinbaseConfigsMap.clear();
  hydratedCoinbaseConfigCache.clear();
  if (Array.isArray(snap.coinbaseConfigs)) {
    for (const cc of snap.coinbaseConfigs) {
      if (cc && Number.isFinite(Number(cc.user_id))) {
        coinbaseConfigsMap.set(Number(cc.user_id), {
          ...DEFAULT_COINBASE_USER_CONFIG,
          ...cc,
          user_id: Number(cc.user_id),
          // Preserve persisted migration flags explicitly — NEVER let defaults mask unmigrated rows!
          v2191_coinbase_repair_applied: cc.v2191_coinbase_repair_applied === true,
          v2192_overlays_enforced: cc.v2192_overlays_enforced === true,
        });
      }
    }
  }
  coinbasePositionsMap.clear();
  if (Array.isArray(snap.coinbasePositions)) {
    for (const entry of snap.coinbasePositions) {
      if (Array.isArray(entry) && entry.length === 2 && entry[1]) {
        coinbasePositionsMap.set(String(entry[0]), entry[1] as CoinbasePersistedPosition);
      }
    }
  }
  coinbaseTradesList.length = 0;
  if (Array.isArray(snap.coinbaseTrades)) {
    coinbaseTradesList.push(...snap.coinbaseTrades.slice(-MAX_COINBASE_TRADES));
  }
  coinbaseEquitySnapshotsMap.clear();
  if (Array.isArray(snap.coinbaseEquitySnapshots)) {
    for (const entry of snap.coinbaseEquitySnapshots) {
      if (Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[1])) {
        coinbaseEquitySnapshotsMap.set(
          Number(entry[0]),
          entry[1].slice(-MAX_COINBASE_EQUITY_SNAPSHOTS_PER_USER)
        );
      }
    }
  }
  coinbaseOrderIntentsMap.clear();
  if (Array.isArray(snap.coinbaseOrderIntents)) {
    for (const it of snap.coinbaseOrderIntents.slice(-MAX_COINBASE_ORDER_INTENTS)) {
      if (it?.clientOrderId) {
        coinbaseOrderIntentsMap.set(String(it.clientOrderId), it as CoinbaseOrderIntentRecord);
      }
    }
  }
  portfolioSupervisorStatesMap.clear();
  if (Array.isArray(snap.portfolioSupervisorStates)) {
    for (const entry of snap.portfolioSupervisorStates) {
      if (Array.isArray(entry) && entry.length === 2 && entry[1]) {
        portfolioSupervisorStatesMap.set(Number(entry[0]), entry[1] as PersistedSupervisorUserState);
      }
    }
  }
  if (snap.portfolioAdminMasterSwitch && typeof snap.portfolioAdminMasterSwitch === "object") {
    portfolioAdminMasterSwitch = {
      paused: Boolean(snap.portfolioAdminMasterSwitch.paused),
      reason: String(snap.portfolioAdminMasterSwitch.reason || ""),
    };
  } else {
    portfolioAdminMasterSwitch = { paused: false, reason: "" };
  }
  panicFadeShadowSignalsMap.clear();
  if (Array.isArray(snap.panicFadeShadowSignals)) {
    for (const entry of snap.panicFadeShadowSignals) {
      if (Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[1])) {
        panicFadeShadowSignalsMap.set(Number(entry[0]), entry[1].slice(-MAX_PANIC_FADE_SHADOW_SIGNALS));
      }
    }
  }
  holdToSettlementShadowMap.clear();
  if (Array.isArray(snap.holdToSettlementShadow)) {
    for (const entry of snap.holdToSettlementShadow) {
      if (Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[1])) {
        holdToSettlementShadowMap.set(
          Number(entry[0]),
          (entry[1] as HoldToSettlementShadowRecord[]).slice(-MAX_HOLD_TO_SETTLEMENT_SHADOW)
        );
      }
    }
  }
  // Self-heal any historical duplicate Kalshi fill sync rows on load
  const { trades: deduped, removed } = deduplicateTradeRecords(tradesList);
  if (removed > 0) {
    tradesList.length = 0;
    tradesList.push(...deduped);
  }
  // Eagerly enforce V2.192.0 defensive overlays migration + archive pre-baseline Paper snapshots
  return reconcileLoadedCoinbaseState();
}

function tryReadSnapshotFile(candidatePath: string): { ok: boolean; snap?: any; exists: boolean; err?: string } {
  if (!fs.existsSync(candidatePath)) return { ok: false, exists: false };
  try {
    const raw = fs.readFileSync(candidatePath, "utf8");
    if (!raw.trim()) return { ok: false, exists: true, err: "Empty state file" };
    const snap = JSON.parse(raw);
    if (!snap || typeof snap !== "object") {
      return { ok: false, exists: true, err: "Invalid snapshot structure" };
    }
    return { ok: true, exists: true, snap };
  } catch (err) {
    return { ok: false, exists: true, err: err instanceof Error ? err.message : String(err) };
  }
}

function loadDbFromDisk(): { loaded: boolean; recoveredFromBackup: boolean; fileExisted: boolean } {
  if (persistenceLoaded) return { loaded: true, recoveredFromBackup: false, fileExisted: true };
  persistenceLoaded = true;
  const filePath = getPersistFilePath();
  if (!filePath) return { loaded: false, recoveredFromBackup: false, fileExisted: false };

  const primary = tryReadSnapshotFile(filePath);
  if (primary.ok && primary.snap) {
    // Invariant #9: Create pre-migration backup automatically when upgrading a legacy v1 snapshot to v2!
    const snapVer = Number(primary.snap.version || 1);
    if (snapVer < 2) {
      try {
        const preMigBackup = `${filePath}.pre-v2.bak`;
        if (!fs.existsSync(preMigBackup)) {
          fs.copyFileSync(filePath, preMigBackup);
        }
      } catch {
        // best-effort pre-migration backup
      }
    }
    const needsCoinbasePersist = applyParsedSnapshot(primary.snap);
    loadMlDatasetFromDisk();
    if (needsCoinbasePersist) {
      schedulePersist(true, true);
    }
    return { loaded: true, recoveredFromBackup: false, fileExisted: true };
  }

  const backupPath = getBackupFilePath(filePath);
  const backup = tryReadSnapshotFile(backupPath);
  if (backup.ok && backup.snap) {
    const needsCoinbasePersist = applyParsedSnapshot(backup.snap);
    loadMlDatasetFromDisk();
    if (needsCoinbasePersist) {
      schedulePersist(true, true);
    }
    console.warn(`[DB Load Recovery] Recovered state from backup ${backupPath} (primary error: ${primary.err || "missing"})`);
    return { loaded: true, recoveredFromBackup: true, fileExisted: true };
  }

  // If a non-empty primary file existed but BOTH primary and backup failed to parse,
  // quarantine it and refuse to clobber it with an empty database!
  if (primary.exists && primary.err) {
    persistBlockedByCorruption = true;
    lastPersistError = `Corrupt state file (${primary.err}); write protection active to prevent data loss.`;
    try {
      const quarantinePath = `${filePath}.corrupt-${Date.now()}.json`;
      fs.copyFileSync(filePath, quarantinePath);
      console.error(`[DB CORRUPTION GUARD] Quarantined unreadable state file to ${quarantinePath}. Refusing to overwrite.`);
    } catch {
      console.error(`[DB CORRUPTION GUARD] Unreadable state file (${primary.err}). Refusing to overwrite.`);
    }
  }
  // Even with a corrupt main state, the ML dataset file is independent and
  // still loadable into memory (writes stay blocked by the corruption guard).
  loadMlDatasetFromDisk();
  return { loaded: false, recoveredFromBackup: false, fileExisted: primary.exists };
}

let cachedDiskMasterKey: string | null | undefined = undefined;

function getOrCreateDiskMasterKey(): string | null {
  if (cachedDiskMasterKey !== undefined) return cachedDiskMasterKey;
  const filePath = getPersistFilePath();
  if (!filePath) {
    cachedDiskMasterKey = null;
    return null;
  }
  const keyPath = getMasterKeyFilePath(filePath);
  try {
    if (fs.existsSync(keyPath)) {
      const existing = fs.readFileSync(keyPath, "utf8").trim();
      if (existing.length >= 16) {
        cachedDiskMasterKey = existing;
        return existing;
      }
    }
    const dir = path.dirname(keyPath);
    fs.mkdirSync(dir, { recursive: true });
    const generated = crypto.randomBytes(32).toString("hex");
    const fd = fs.openSync(keyPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, generated, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    cachedDiskMasterKey = generated;
    return generated;
  } catch {
    cachedDiskMasterKey = null;
    return null;
  }
}

function isProdRuntime(): boolean {
  return String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
}

let ephemeralDevEncryptionKey: string | null = null;

function getSecretKeyMaterial(): string {
  const envEnc = (process.env.ENCRYPTION_KEY || "").trim();
  if (envEnc) return envEnc;
  if (isProdRuntime()) {
    throw new Error(
      "[FATAL] ENCRYPTION_KEY is required in production (NODE_ENV=production). Refusing to start with an insecure fallback key."
    );
  }
  const diskKey = getOrCreateDiskMasterKey();
  if (diskKey) return diskKey;
  if (!ephemeralDevEncryptionKey) {
    ephemeralDevEncryptionKey = (process.env.SECRET_KEY || "").trim() || crypto.randomBytes(32).toString("hex");
  }
  return ephemeralDevEncryptionKey;
}

function getCandidateKeyMaterials(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val?: string | null) => {
    const t = (val || "").trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  push(process.env.ENCRYPTION_KEY);
  if (isProdRuntime()) {
    // In production, only ENCRYPTION_KEY is permitted — never fall back to public/weak keys.
    if (out.length === 0) {
      throw new Error(
        "[FATAL] ENCRYPTION_KEY is required in production (NODE_ENV=production)."
      );
    }
    return out;
  }
  push(getOrCreateDiskMasterKey());
  push(process.env.SECRET_KEY);
  push(ephemeralDevEncryptionKey);
  return out;
}

function deriveAesKey(material: string): Buffer {
  return crypto.createHash("sha256").update(material).digest();
}

function getEncryptionKey(): Buffer {
  return deriveAesKey(getSecretKeyMaterial());
}

export function encryptSecret(val: string): string {
  if (!val || val.startsWith("enc::")) return val || "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(val, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc::${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(val: string): string {
  if (!val) return "";
  if (!val.startsWith("enc::")) return val;
  const rest = val.slice(5);
  const [ivB64, tagB64, dataB64] = rest.split(":");
  if (!ivB64 || !tagB64 || !dataB64) return "";
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  for (const material of getCandidateKeyMaterials()) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", deriveAesKey(material), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      // Try next candidate key material (handles env rotation cleanly)
    }
  }
  return "";
}

export interface PersistenceDiagnostics {
  file_path: string | null;
  env_configured: boolean;
  dir_exists: boolean;
  file_exists: boolean;
  backup_exists: boolean;
  writable: boolean;
  is_separate_mount: boolean | null;
  users_count: number;
  configured_keys_count: number;
  last_saved_at: string | null;
  last_error: string | null;
  warning: string | null;
}

export function getPersistenceDiagnostics(): PersistenceDiagnostics {
  const filePath = getPersistFilePath();
  const envConfigured = Boolean(
    (process.env.PERSIST_DB_PATH || process.env.RENDER_DISK_PATH || process.env.DATA_DIR || "").trim()
  );
  let configuredKeysCount = 0;
  for (const c of configsMap.values()) {
    const hasActive = Boolean((c.api_key_id || "").trim() && decryptSecret(String(c.private_key_pem || "")).trim());
    const hasDemo = Boolean((c.demo_api_key_id || "").trim() && decryptSecret(String(c.demo_private_key_pem || "")).trim());
    const hasLive = Boolean((c.live_api_key_id || "").trim() && decryptSecret(String(c.live_private_key_pem || "")).trim());
    if (hasActive || hasDemo || hasLive) {
      configuredKeysCount++;
    }
  }
  if (!filePath) {
    return {
      file_path: null,
      env_configured: envConfigured,
      dir_exists: false,
      file_exists: false,
      backup_exists: false,
      writable: false,
      is_separate_mount: null,
      users_count: usersMap.size,
      configured_keys_count: configuredKeysCount,
      last_saved_at: lastPersistedAt,
      last_error: lastPersistError,
      warning: "Persistencia en disco desactivada en modo test.",
    };
  }
  const dir = path.dirname(filePath);
  const dirExists = fs.existsSync(dir);
  const fileExists = fs.existsSync(filePath);
  const backupExists = fs.existsSync(getBackupFilePath(filePath));
  let writable = false;
  if (dirExists) {
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      writable = !persistBlockedByCorruption && !lastPersistError;
    } catch {
      writable = false;
    }
  }
  let isSeparateMount: boolean | null = null;
  if (dirExists && process.platform === "linux") {
    try {
      const dirStat = fs.statSync(dir);
      const rootStat = fs.statSync("/");
      isSeparateMount = dirStat.dev !== rootStat.dev;
    } catch {
      isSeparateMount = null;
    }
  }
  let warning: string | null = null;
  if (persistBlockedByCorruption) {
    warning = lastPersistError;
  } else if (lastPersistError) {
    warning = `Error escribiendo en disco persistente: ${lastPersistError}`;
  } else if (envConfigured && isSeparateMount === false) {
    warning = `La ruta ${dir} está en el disco efímero del contenedor (no es un Persistent Disk montado). En Render debes crear/adjuntar un Disk montado en ${dir} desde la pestaña Disks (no basta con la variable RENDER_DISK_PATH).`;
  } else if (!envConfigured && isSeparateMount === false) {
    warning = "Usando almacenamiento local efímero (data/). Configura un Persistent Disk montado o base de datos externa para conservar datos entre despliegues.";
  }
  return {
    file_path: filePath,
    env_configured: envConfigured,
    dir_exists: dirExists,
    file_exists: fileExists,
    backup_exists: backupExists,
    writable,
    is_separate_mount: isSeparateMount,
    users_count: usersMap.size,
    configured_keys_count: configuredKeysCount,
    last_saved_at: lastPersistedAt,
    last_error: lastPersistError,
    warning,
  };
}

export const PBKDF2_ITERATIONS = 600_000;
export const PBKDF2_LEGACY_ITERATIONS = 120_000;

function parsePasswordHash(stored: string): { iterations: number; salt: string; expectedHex: string } | null {
  if (!stored || typeof stored !== "string") return null;
  const parts = stored.split("$");
  if (parts.length === 4 && parts[0] === "pbkdf2") {
    const iters = Math.trunc(Number(parts[1]));
    if (!Number.isFinite(iters) || iters < 100_000 || iters > 2_000_000) return null;
    if (!parts[2] || !parts[3]) return null;
    return { iterations: iters, salt: parts[2], expectedHex: parts[3] };
  }
  if (parts.length === 3 && parts[0] === "pbkdf2") {
    if (!parts[1] || !parts[2]) return null;
    return { iterations: PBKDF2_LEGACY_ITERATIONS, salt: parts[1], expectedHex: parts[2] };
  }
  return null;
}

export function needsPasswordRehash(stored: string): boolean {
  const parsed = parsePasswordHash(stored);
  return Boolean(parsed && parsed.iterations < PBKDF2_ITERATIONS);
}

export function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): string {
  const iters = Math.max(100_000, Math.min(2_000_000, Math.trunc(Number(iterations) || PBKDF2_ITERATIONS)));
  const salt = crypto.randomBytes(16).toString("hex");
  const dk = crypto.pbkdf2Sync(password, salt, iters, 32, "sha256").toString("hex");
  return `pbkdf2$${iters}$${salt}$${dk}`;
}

export function hashPasswordAsync(password: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const iters = Math.max(100_000, Math.min(2_000_000, Math.trunc(Number(iterations) || PBKDF2_ITERATIONS)));
  const salt = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, iters, 32, "sha256", (err, derived) => {
      if (err) return reject(err);
      resolve(`pbkdf2$${iters}$${salt}$${derived.toString("hex")}`);
    });
  });
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const parsed = parsePasswordHash(stored);
    if (!parsed) return false;
    const dk = crypto.pbkdf2Sync(password, parsed.salt, parsed.iterations, 32, "sha256").toString("hex");
    const a = Buffer.from(dk, "hex");
    const b = Buffer.from(parsed.expectedHex, "hex");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parsed = parsePasswordHash(stored);
  if (!parsed) return Promise.resolve(false);
  return new Promise((resolve) => {
    crypto.pbkdf2(password, parsed.salt, parsed.iterations, 32, "sha256", (err, derived) => {
      if (err) return resolve(false);
      try {
        const b = Buffer.from(parsed.expectedHex, "hex");
        if (derived.length !== b.length) return resolve(false);
        resolve(crypto.timingSafeEqual(derived, b));
      } catch {
        resolve(false);
      }
    });
  });
}

let ephemeralDevAdminPass: string | null = null;

export function getAdminCredentials(): { adminUser: string; adminPass: string; isGeneratedFallback: boolean } {
  const adminUser = (
    process.env.ADMIN_USER ||
    process.env.ADMIN_USERNAME ||
    process.env.ADMIN_EMAIL ||
    "admin"
  )
    .trim()
    .toLowerCase();
  const envPass = (process.env.ADMIN_PASS || process.env.ADMIN_PASSWORD || "").trim();
  if (envPass.length > 0) {
    if (isProdRuntime() && envPass.length < 8) {
      throw new Error("[FATAL] ADMIN_PASS must be at least 8 characters in production.");
    }
    return { adminUser, adminPass: envPass, isGeneratedFallback: false };
  }
  if (isProdRuntime()) {
    throw new Error(
      "[FATAL] ADMIN_PASS is required in production (NODE_ENV=production). Refusing to start with a default admin password."
    );
  }
  if (!ephemeralDevAdminPass) {
    ephemeralDevAdminPass = `dev_${crypto.randomBytes(12).toString("hex")}`;
  }
  return { adminUser, adminPass: ephemeralDevAdminPass, isGeneratedFallback: true };
}

export function initDb(): void {
  portfolioRiskSupervisor.setStorageAdapter({
    loadUserState: (uid) => {
      const st = portfolioSupervisorStatesMap.get(Math.trunc(uid));
      return st ? JSON.parse(JSON.stringify(st)) : null;
    },
    saveUserState: (uid, st) => {
      portfolioSupervisorStatesMap.set(Math.trunc(uid), JSON.parse(JSON.stringify(st)));
      schedulePersist(true);
    },
    loadAdminMasterSwitch: () => ({ ...portfolioAdminMasterSwitch }),
    saveAdminMasterSwitch: (st) => {
      portfolioAdminMasterSwitch = { paused: Boolean(st.paused), reason: String(st.reason || "") };
      schedulePersist(true);
    },
  });
  const loadInfo = loadDbFromDisk();
  let mutated = false;
  const { adminUser, adminPass, isGeneratedFallback } = getAdminCredentials();
  const existingAdmin = Array.from(usersMap.values()).find((u) => u.role === "admin");
  if (!existingAdmin) {
    const now = new Date().toISOString();
    usersMap.set(1, {
      id: 1,
      email: adminUser,
      password_hash: hashPassword(adminPass),
      role: "admin",
      is_active: 1,
      plan: "lifetime",
      sub_expires_at: null,
      created_at: now,
    });
    nextUserId = Math.max(nextUserId, 2);
    mutated = true;
  } else {
    // Keep admin account synced with env ADMIN_USER / ADMIN_PASS if configured
    if (existingAdmin.email !== adminUser) {
      existingAdmin.email = adminUser;
      mutated = true;
    }
    if (!isGeneratedFallback && !verifyPassword(adminPass, existingAdmin.password_hash)) {
      existingAdmin.password_hash = hashPassword(adminPass);
      mutated = true;
    }
  }
  const adminAccount = Array.from(usersMap.values()).find((u) => u.role === "admin");
  const envAdminTotpSecret = String(process.env.ADMIN_TOTP_SECRET || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (
    adminAccount &&
    envAdminTotpSecret &&
    /^[A-Z2-7]{16,64}$/.test(envAdminTotpSecret) &&
    !Number(adminAccount.totp_enabled || 0)
  ) {
    adminAccount.totp_secret = encryptSecret(envAdminTotpSecret);
    adminAccount.totp_enabled = 1;
    delete adminAccount.pending_totp_secret;
    mutated = true;
  }
  if (!configsMap.has(1)) {
    configsMap.set(1, { user_id: 1, ...DEFAULT_CONFIG });
    mutated = true;
  }
  // Smoothly upgrade legacy 12.5m/13.0m upper window on active live profiles to the calibrated 13.8m sweet spot
  for (const [, c] of configsMap.entries()) {
    const sm = String(c.strategy_mode || "");
    if (
      sm !== "endgame_safe" &&
      sm !== "chop_reversion" &&
      !Number(c.maker_entry || 0) &&
      (c.max_minutes_left === 12.5 || c.max_minutes_left === 13.0)
    ) {
      c.max_minutes_left = 13.8;
      mutated = true;
    }
  }
  // One-time V2.192 migration: unify legacy persisted 4%/50% portfolio supervisor rows to canonical 3%/65% defaults
  for (const [, st] of portfolioSupervisorStatesMap.entries()) {
    if (!st || !st.budget || st.migratedBudget65_3V2192) continue;
    const isLegacy4And50 =
      Math.abs(Number(st.budget.dailyLossLimitPct) - 0.04) < 1e-6 &&
      Math.abs(Number(st.budget.maxDirectionalExposurePct) - 0.5) < 1e-6;
    if (isLegacy4And50) {
      st.budget.dailyLossLimitPct = 0.03;
      st.budget.maxDirectionalExposurePct = 0.65;
      st.updatedAtIso = new Date().toISOString();
    }
    st.migratedBudget65_3V2192 = true;
    mutated = true;
  }
  let mlPrunedOnBoot = false;
  if (!isTestRuntime() && mlDatasetList.length > 0) {
    if (pruneLegacyInvalidMlRecords() > 0) {
      mutated = true;
      mlPrunedOnBoot = true;
    }
  }
  if (!isTestRuntime() && !globalMlModel && !globalMlModelDisabledByAdmin) {
    if (loadBundledGlobalMlModelIfMissing()) {
      mutated = true;
    }
  }
  hydratedConfigCache.clear();
  if (!persistBlockedByCorruption && (!loadInfo.fileExisted || loadInfo.recoveredFromBackup || mutated)) {
    flushDbToDisk({ includeMlDataset: mlPrunedOnBoot });
  }
  if (!isTestRuntime()) {
    const diag = getPersistenceDiagnostics();
    console.log(
      `[Kalshi DB] Path=${diag.file_path} | SeparateMount=${String(diag.is_separate_mount)} | Writable=${diag.writable} | Users=${diag.users_count} | Keys=${diag.configured_keys_count}`
    );
    if (diag.warning) {
      console.warn(`[Kalshi DB WARNING] ${diag.warning}`);
    }
  }
}

// ================= USERS & SUBSCRIPTIONS =================

export function createUser(
  email: string,
  password: string,
  role: "admin" | "user" = "user",
  plan = "pending",
  days = 0
): User | null {
  const emailClean = (email || "").trim().toLowerCase();
  if (!emailClean || !password || password.length < 8) return null;
  for (const u of usersMap.values()) {
    if (u.email.toLowerCase() === emailClean) return null;
  }
  const now = new Date();
  const expires = days > 0 ? new Date(now.getTime() + days * 86400_000).toISOString() : null;
  const uid = nextUserId++;
  const user: User = {
    id: uid,
    email: emailClean,
    password_hash: hashPassword(password),
    role,
    is_active: 1,
    plan,
    sub_expires_at: expires,
    created_at: now.toISOString(),
  };
  usersMap.set(uid, user);
  if (!configsMap.has(uid)) {
    configsMap.set(uid, { user_id: uid, ...DEFAULT_CONFIG });
    hydratedConfigCache.delete(uid);
  }
  schedulePersist(true, true);
  return { ...user };
}

export async function createUserAsync(
  email: string,
  password: string,
  role: "admin" | "user" = "user",
  plan = "pending",
  days = 0
): Promise<User | null> {
  const emailClean = (email || "").trim().toLowerCase();
  if (!emailClean || !password || password.length < 8) return null;
  for (const u of usersMap.values()) {
    if (u.email.toLowerCase() === emailClean) return null;
  }
  const passwordHash = await hashPasswordAsync(password);
  for (const u of usersMap.values()) {
    if (u.email.toLowerCase() === emailClean) return null;
  }
  const now = new Date();
  const expires = days > 0 ? new Date(now.getTime() + days * 86400_000).toISOString() : null;
  const uid = nextUserId++;
  const user: User = {
    id: uid,
    email: emailClean,
    password_hash: passwordHash,
    role,
    is_active: 1,
    plan,
    sub_expires_at: expires,
    created_at: now.toISOString(),
  };
  usersMap.set(uid, user);
  if (!configsMap.has(uid)) {
    configsMap.set(uid, { user_id: uid, ...DEFAULT_CONFIG });
    hydratedConfigCache.delete(uid);
  }
  schedulePersist(true, true);
  return { ...user };
}

export function authenticateUser(email: string, password: string): User | null {
  const emailClean = (email || "").trim().toLowerCase();
  for (const u of usersMap.values()) {
    if (u.email.toLowerCase() === emailClean) {
      if (verifyPassword(password, u.password_hash)) {
        return { ...u };
      }
      return null;
    }
  }
  return null;
}

export async function authenticateUserAsync(email: string, password: string): Promise<User | null> {
  const emailClean = (email || "").trim().toLowerCase();
  for (const u of usersMap.values()) {
    if (u.email.toLowerCase() === emailClean) {
      const ok = await verifyPasswordAsync(password, u.password_hash);
      if (!ok) return null;
      if (needsPasswordRehash(u.password_hash)) {
        try {
          u.password_hash = await hashPasswordAsync(password);
          schedulePersist(true, true);
        } catch {
          // Keep existing valid hash if upgrade fails transiently
        }
      }
      return { ...u };
    }
  }
  return null;
}

export function getUserById(userId: number | null | undefined): User | null {
  if (!userId) return null;
  const u = usersMap.get(Number(userId));
  return u ? { ...u } : null;
}

export function listUsers(): User[] {
  return Array.from(usersMap.values())
    .sort((a, b) => a.id - b.id)
    .map((u) => ({ ...u }));
}

export function isSubscriptionActive(user: User | null): boolean {
  if (!user || !Number(user.is_active || 0)) return false;
  if (user.role === "admin" || user.plan === "lifetime") return true;
  if (String(user.plan || "").trim().toLowerCase() === "pending") return false;
  if (!user.sub_expires_at) return false;
  const expMs = Date.parse(user.sub_expires_at);
  return Number.isFinite(expMs) && expMs > Date.now();
}

export function subscriptionDaysLeft(user: User | null): number | null {
  if (!user) return 0;
  if (user.role === "admin" || user.plan === "lifetime") return null;
  if (!user.sub_expires_at) return 0;
  const expMs = Date.parse(user.sub_expires_at);
  if (!Number.isFinite(expMs)) return 0;
  const deltaSec = (expMs - Date.now()) / 1000;
  return Math.max(0, Math.floor(deltaSec / 86400) + (deltaSec > 0 ? 1 : 0));
}

export function extendUserSubscription(userId: number, plan: string, days: number): void {
  const u = usersMap.get(Number(userId));
  if (!u) return;
  const now = Date.now();
  let base = now;
  if (u.sub_expires_at) {
    const cur = Date.parse(u.sub_expires_at);
    if (Number.isFinite(cur) && cur > now) base = cur;
  }
  u.plan = plan;
  u.sub_expires_at = plan === "lifetime" ? null : new Date(base + Number(days) * 86400_000).toISOString();
  u.is_active = 1;
  schedulePersist(true, true);
}

export function setUserActive(userId: number, active: boolean): void {
  const u = usersMap.get(Number(userId));
  if (u && u.role !== "admin") {
    u.is_active = active ? 1 : 0;
    schedulePersist(true, true);
  }
}

export function getUserTotpState(userId: number): {
  enabled: boolean;
  secret: string;
  pendingSecret: string;
} {
  const u = usersMap.get(Number(userId));
  if (!u) return { enabled: false, secret: "", pendingSecret: "" };
  const secret = u.totp_secret ? decryptSecret(String(u.totp_secret)) : "";
  const pendingSecret = u.pending_totp_secret ? decryptSecret(String(u.pending_totp_secret)) : "";
  return {
    enabled: Boolean(Number(u.totp_enabled || 0) && secret),
    secret,
    pendingSecret,
  };
}

export function setPendingUserTotpSecret(userId: number, rawSecret: string): boolean {
  const u = usersMap.get(Number(userId));
  if (!u || !rawSecret) return false;
  u.pending_totp_secret = encryptSecret(rawSecret.trim());
  schedulePersist(true, true);
  return true;
}

export function enableUserTotp(userId: number, rawSecret: string): boolean {
  const u = usersMap.get(Number(userId));
  if (!u || !rawSecret) return false;
  u.totp_secret = encryptSecret(rawSecret.trim());
  u.totp_enabled = 1;
  delete u.pending_totp_secret;
  schedulePersist(true, true);
  return true;
}

export function disableUserTotp(userId: number): boolean {
  const u = usersMap.get(Number(userId));
  if (!u) return false;
  u.totp_enabled = 0;
  delete u.totp_secret;
  delete u.pending_totp_secret;
  schedulePersist(true, true);
  return true;
}

// ================= CONFIG PER USER (DUAL DEMO + LIVE CREDENTIALS) =================

export interface DualCredentialsSummary {
  active_mode: "demo" | "live";
  active_configured: boolean;
  demo_configured: boolean;
  live_configured: boolean;
  demo_api_key_id: string;
  live_api_key_id: string;
  demo_key_masked: string;
  live_key_masked: string;
}

function maskKeyId(rawKey: string): string {
  const k = String(rawKey || "").trim();
  if (!k) return "";
  if (k.length <= 10) return `${k.slice(0, 3)}•••${k.slice(-2)}`;
  return `${k.slice(0, 6)}••••${k.slice(-4)}`;
}

/**
 * Ensures legacy single-slot (`api_key_id` / `private_key_pem`) configs auto-populate
 * their corresponding `demo_*` or `live_*` slot without losing either environment's credentials,
 * and projects the active `mode` credentials onto `api_key_id` / `private_key_pem` (encrypted at rest).
 */
function hydrateStoredDualCredentialSlots(cfg: BotConfig): BotConfig {
  const mode: "demo" | "live" = cfg.mode === "live" ? "live" : "demo";
  let demoId = String(cfg.demo_api_key_id || "").trim();
  let demoPemEnc = String(cfg.demo_private_key_pem || "").trim();
  let liveId = String(cfg.live_api_key_id || "").trim();
  let livePemEnc = String(cfg.live_private_key_pem || "").trim();

  const legacyId = String(cfg.api_key_id || "").trim();
  const legacyPemEnc = String(cfg.private_key_pem || "").trim();

  if (legacyId && legacyPemEnc) {
    if (mode === "demo" && (!demoId || !demoPemEnc)) {
      demoId = demoId || legacyId;
      demoPemEnc = demoPemEnc || legacyPemEnc;
    } else if (mode === "live" && (!liveId || !livePemEnc)) {
      liveId = liveId || legacyId;
      livePemEnc = livePemEnc || legacyPemEnc;
    }
  }

  if (demoPemEnc && !demoPemEnc.startsWith("enc::")) demoPemEnc = encryptSecret(demoPemEnc);
  if (livePemEnc && !livePemEnc.startsWith("enc::")) livePemEnc = encryptSecret(livePemEnc);
  let tgTokenEnc = String(cfg.telegram_bot_token || "").trim();
  if (tgTokenEnc && !tgTokenEnc.startsWith("enc::")) tgTokenEnc = encryptSecret(tgTokenEnc);

  const activeId = mode === "live" ? liveId : demoId;
  const activePemEnc = mode === "live" ? livePemEnc : demoPemEnc;

  return {
    ...DEFAULT_CONFIG,
    ...cfg,
    mode,
    demo_api_key_id: demoId,
    demo_private_key_pem: demoPemEnc,
    live_api_key_id: liveId,
    live_private_key_pem: livePemEnc,
    api_key_id: activeId,
    private_key_pem: activePemEnc,
    telegram_bot_token: tgTokenEnc,
  };
}

function cloneBlockedHoursMap(raw: unknown): Record<string, number[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clean: Record<string, number[]> = {};
  for (const [rawSeries, rawHours] of Object.entries(raw as Record<string, unknown>)) {
    const series = String(rawSeries || "").trim().toUpperCase();
    if (!VALID_15M_SERIES_SET.has(series) || !Array.isArray(rawHours)) continue;
    const validHours = Array.from(
      new Set(
        rawHours
          .map((h) => Number(h))
          .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
      )
    ).sort((a, b) => a - b);
    if (validHours.length > 0) clean[series] = validHours;
  }
  return clean;
}

export function getConfig(userId = 1): BotConfig {
  const uid = Number(userId);
  const cached = hydratedConfigCache.get(uid);
  if (cached) {
    return {
      ...cached,
      enabled_series: [...cached.enabled_series],
      blocked_hours_by_series: cloneBlockedHoursMap(cached.blocked_hours_by_series),
    };
  }
  let stored = configsMap.get(uid);
  if (!stored) {
    stored = { user_id: uid, ...DEFAULT_CONFIG };
    configsMap.set(uid, stored);
  }
  const normalized = hydrateStoredDualCredentialSlots(stored);
  // Keep migrated dual slots cached in memory so subsequent mode switches never lose legacy keys
  if (
    stored.demo_api_key_id !== normalized.demo_api_key_id ||
    stored.demo_private_key_pem !== normalized.demo_private_key_pem ||
    stored.live_api_key_id !== normalized.live_api_key_id ||
    stored.live_private_key_pem !== normalized.live_private_key_pem ||
    stored.api_key_id !== normalized.api_key_id ||
    stored.private_key_pem !== normalized.private_key_pem ||
    stored.telegram_bot_token !== normalized.telegram_bot_token
  ) {
    configsMap.set(uid, normalized);
  }
  const demoPem = decryptSecret(String(normalized.demo_private_key_pem || ""));
  const livePem = decryptSecret(String(normalized.live_private_key_pem || ""));
  const tgTokenPlain = decryptSecret(String(normalized.telegram_bot_token || ""));
  const activeMode: "demo" | "live" = normalized.mode === "live" ? "live" : "demo";
  const activeKeyId = activeMode === "live" ? normalized.live_api_key_id : normalized.demo_api_key_id;
  const activePem = activeMode === "live" ? livePem : demoPem;
  const primarySeries = String(normalized.series_ticker || DEFAULT_CONFIG.series_ticker || "KXBTC15M").toUpperCase();

  const hydrated: BotConfig = {
    ...DEFAULT_CONFIG,
    ...normalized,
    user_id: uid,
    mode: activeMode,
    enabled_series: normalizeEnabledSeries(normalized.enabled_series ?? DEFAULT_ENABLED_15M_SERIES, primarySeries),
    blocked_hours_by_series: cloneBlockedHoursMap(normalized.blocked_hours_by_series),
    demo_api_key_id: normalized.demo_api_key_id,
    demo_private_key_pem: demoPem,
    live_api_key_id: normalized.live_api_key_id,
    live_private_key_pem: livePem,
    api_key_id: activeKeyId,
    private_key_pem: activePem,
    telegram_bot_token: tgTokenPlain,
  };
  hydratedConfigCache.set(uid, hydrated);
  return {
    ...hydrated,
    enabled_series: [...hydrated.enabled_series],
    blocked_hours_by_series: cloneBlockedHoursMap(hydrated.blocked_hours_by_series),
  };
}

export function getCredentialsSummary(userOrCfg: number | BotConfig = 1): DualCredentialsSummary {
  const cfg = typeof userOrCfg === "number" ? getConfig(userOrCfg) : userOrCfg;
  const activeMode: "demo" | "live" = cfg.mode === "live" ? "live" : "demo";
  const demoId = String(cfg.demo_api_key_id || "").trim();
  const demoPem = String(cfg.demo_private_key_pem || "").trim();
  const liveId = String(cfg.live_api_key_id || "").trim();
  const livePem = String(cfg.live_private_key_pem || "").trim();
  const demoConfigured = Boolean(demoId && demoPem);
  const liveConfigured = Boolean(liveId && livePem);
  const activeConfigured = activeMode === "live" ? liveConfigured : demoConfigured;

  return {
    active_mode: activeMode,
    active_configured: activeConfigured,
    demo_configured: demoConfigured,
    live_configured: liveConfigured,
    demo_api_key_id: demoId,
    live_api_key_id: liveId,
    demo_key_masked: maskKeyId(demoId),
    live_key_masked: maskKeyId(liveId),
  };
}

export interface SaveConfigOptions {
  clearDemoKeys?: boolean;
  clearLiveKeys?: boolean;
  clearTelegramToken?: boolean;
}

let persistScheduleCount = 0;

export function getPersistScheduleCount(): number {
  return persistScheduleCount;
}

function areConfigsEquivalent(a: BotConfig | undefined, b: BotConfig): boolean {
  if (!a) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const va = (a as any)[k];
    const vb = (b as any)[k];
    if (Array.isArray(va) || Array.isArray(vb)) {
      if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i++) {
        if (va[i] !== vb[i]) return false;
      }
      continue;
    }
    if (va && typeof va === "object" && vb && typeof vb === "object") {
      if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
      continue;
    }
    if (va !== vb) return false;
  }
  return true;
}

export function saveConfig(
  updates: Partial<BotConfig>,
  userId = 1,
  options?: SaveConfigOptions
): void {
  const uid = Number(userId);
  const hadStoredBefore = configsMap.get(uid);
  const rawExisting = hadStoredBefore || { user_id: uid, ...DEFAULT_CONFIG };
  const existing = hydrateStoredDualCredentialSlots(rawExisting);
  const allowed = new Set(Object.keys(DEFAULT_CONFIG));
  const next: BotConfig = { ...existing, user_id: uid };

  const hasExplicitDualFields =
    updates.demo_api_key_id !== undefined ||
    updates.demo_private_key_pem !== undefined ||
    updates.live_api_key_id !== undefined ||
    updates.live_private_key_pem !== undefined;

  for (const [k, v] of Object.entries(updates)) {
    if (!allowed.has(k) || v === undefined) continue;
    if (
      k === "api_key_id" ||
      k === "private_key_pem" ||
      k === "demo_api_key_id" ||
      k === "demo_private_key_pem" ||
      k === "live_api_key_id" ||
      k === "live_private_key_pem" ||
      k === "telegram_bot_token"
    ) {
      continue;
    }
    if (k === "mode") {
      next.mode = v === "live" ? "live" : "demo";
    } else if (k === "enabled_series") {
      const fb = String(updates.series_ticker || next.series_ticker || "KXBTC15M").toUpperCase();
      next.enabled_series = normalizeEnabledSeries(v, fb);
    } else if (k === "blocked_hours_by_series") {
      next.blocked_hours_by_series = cloneBlockedHoursMap(v);
    } else {
      (next as any)[k] = v;
    }
  }

  // Encrypt Telegram bot token at rest with AES-256-GCM (preserving existing cipher when plaintext is unchanged)
  if (options?.clearTelegramToken) {
    next.telegram_bot_token = "";
  } else if (updates.telegram_bot_token !== undefined) {
    const trimmedTg = String(updates.telegram_bot_token).trim();
    if (!trimmedTg) {
      next.telegram_bot_token = "";
    } else if (trimmedTg !== "********" && trimmedTg !== "[ENCRYPTED]") {
      const curTgPlain = decryptSecret(String(existing.telegram_bot_token || ""));
      if (trimmedTg === curTgPlain && existing.telegram_bot_token?.startsWith("enc::")) {
        next.telegram_bot_token = existing.telegram_bot_token;
      } else {
        next.telegram_bot_token = trimmedTg.startsWith("enc::") ? trimmedTg : encryptSecret(trimmedTg);
      }
    }
  }

  // 1. Apply explicit DEMO slot updates (preserving stored credentials when inputs are blank unless clearDemoKeys is true)
  if (options?.clearDemoKeys) {
    next.demo_api_key_id = "";
    next.demo_private_key_pem = "";
  } else {
    if (updates.demo_api_key_id !== undefined) {
      const trimmedDemoId = String(updates.demo_api_key_id).trim();
      if (trimmedDemoId) next.demo_api_key_id = trimmedDemoId;
    }
    if (updates.demo_private_key_pem !== undefined) {
      const trimmedDemoPem = String(updates.demo_private_key_pem).trim();
      if (trimmedDemoPem && trimmedDemoPem !== "[ENCRYPTED]") {
        const curDemoPlain = decryptSecret(String(existing.demo_private_key_pem || ""));
        next.demo_private_key_pem =
          trimmedDemoPem === curDemoPlain && existing.demo_private_key_pem?.startsWith("enc::")
            ? existing.demo_private_key_pem
            : encryptSecret(trimmedDemoPem);
      }
    }
  }

  // 2. Apply explicit LIVE slot updates (preserving stored credentials when inputs are blank unless clearLiveKeys is true)
  if (options?.clearLiveKeys) {
    next.live_api_key_id = "";
    next.live_private_key_pem = "";
  } else {
    if (updates.live_api_key_id !== undefined) {
      const trimmedLiveId = String(updates.live_api_key_id).trim();
      if (trimmedLiveId) next.live_api_key_id = trimmedLiveId;
    }
    if (updates.live_private_key_pem !== undefined) {
      const trimmedLivePem = String(updates.live_private_key_pem).trim();
      if (trimmedLivePem && trimmedLivePem !== "[ENCRYPTED]") {
        const curLivePlain = decryptSecret(String(existing.live_private_key_pem || ""));
        next.live_private_key_pem =
          trimmedLivePem === curLivePlain && existing.live_private_key_pem?.startsWith("enc::")
            ? existing.live_private_key_pem
            : encryptSecret(trimmedLivePem);
      }
    }
  }

  // 3. Backward-compatible single-slot updates (`api_key_id` / `private_key_pem`) route into `next.mode`'s slot
  //    ONLY when explicit dual fields were not supplied, so switching mode never overwrites the other environment!
  if (!hasExplicitDualFields && (updates.api_key_id !== undefined || updates.private_key_pem !== undefined)) {
    const legacyId = updates.api_key_id !== undefined ? String(updates.api_key_id).trim() : "";
    const legacyPem = updates.private_key_pem !== undefined ? String(updates.private_key_pem).trim() : "";
    // Guard: if `mode` also changed in this same call and caller merely echoed old `current.api_key_id` / `current.private_key_pem`,
    // do NOT copy the previous mode's credentials into the new mode's slot!
    const prevActiveId = existing.mode === "live" ? existing.live_api_key_id : existing.demo_api_key_id;
    const prevActivePemPlain = decryptSecret(
      existing.mode === "live" ? existing.live_private_key_pem : existing.demo_private_key_pem
    );
    const echoedFromPreviousMode =
      existing.mode !== next.mode &&
      Boolean(prevActiveId) &&
      legacyId === prevActiveId &&
      (!legacyPem || legacyPem === prevActivePemPlain);

    if (!echoedFromPreviousMode) {
      if (next.mode === "live") {
        if (legacyId) next.live_api_key_id = legacyId;
        if (legacyPem && legacyPem !== "[ENCRYPTED]") {
          const curPlain = decryptSecret(String(existing.live_private_key_pem || ""));
          next.live_private_key_pem =
            legacyPem === curPlain && existing.live_private_key_pem?.startsWith("enc::")
              ? existing.live_private_key_pem
              : encryptSecret(legacyPem);
        }
      } else {
        if (legacyId) next.demo_api_key_id = legacyId;
        if (legacyPem && legacyPem !== "[ENCRYPTED]") {
          const curPlain = decryptSecret(String(existing.demo_private_key_pem || ""));
          next.demo_private_key_pem =
            legacyPem === curPlain && existing.demo_private_key_pem?.startsWith("enc::")
              ? existing.demo_private_key_pem
              : encryptSecret(legacyPem);
        }
      }
    }
  }

  // 4. Always project active mode's credentials onto `api_key_id` & `private_key_pem`
  if (next.mode === "live") {
    next.api_key_id = next.live_api_key_id;
    next.private_key_pem = next.live_private_key_pem;
  } else {
    next.api_key_id = next.demo_api_key_id;
    next.private_key_pem = next.demo_private_key_pem;
  }

  // Dirty-check: skip redundant synchronous fsync write if stored config already matches `next`
  if (hadStoredBefore && areConfigsEquivalent(hadStoredBefore, next)) {
    return;
  }
  configsMap.set(uid, next);
  hydratedConfigCache.delete(uid);
  persistScheduleCount++;
  schedulePersist(true, true);
}

// ================= TIMEZONE & LOCAL DAY HELPERS =================

const localDateFormatters = new Map<string, Intl.DateTimeFormat>();
const isoDayKeyCache = new Map<string, string>();

function getCachedLocalDateFormatter(tzName: string): Intl.DateTimeFormat {
  let fmt = localDateFormatters.get(tzName);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    });
    if (localDateFormatters.size > 16) localDateFormatters.clear();
    localDateFormatters.set(tzName, fmt);
  }
  return fmt;
}

export function getLocalDateInfo(date = new Date()): { dayKey: string; hour: number; tzName: string } {
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  try {
    const fmt = getCachedLocalDateFormatter(tzName);
    const parts = fmt.formatToParts(date);
    let yr = "";
    let mo = "";
    let dy = "";
    let hr = "0";
    for (const p of parts) {
      if (p.type === "year") yr = p.value;
      else if (p.type === "month") mo = p.value;
      else if (p.type === "day") dy = p.value;
      else if (p.type === "hour") hr = p.value;
    }
    const h = Number(hr || 0) % 24;
    return { dayKey: `${yr}-${mo}-${dy}`, hour: h, tzName };
  } catch {
    const iso = date.toISOString();
    return { dayKey: iso.slice(0, 10), hour: date.getUTCHours(), tzName: "UTC" };
  }
}

export function isWithinTradingSchedule(curHour: number, startHour: number, endHour: number): boolean {
  const h = ((Math.trunc(Number(curHour || 0)) % 24) + 24) % 24;
  const s = Math.max(0, Math.min(23, Math.trunc(Number(startHour ?? 0))));
  const e = Math.max(0, Math.min(23, Math.trunc(Number(endHour ?? 23))));
  return s <= e ? h >= s && h <= e : h >= s || h <= e;
}

function isSameLocalDay(isoTs: string, targetDayKey: string): boolean {
  if (!isoTs) return false;
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  const cacheKey = `${tzName}::${isoTs}`;
  let dayKey = isoDayKeyCache.get(cacheKey);
  if (!dayKey) {
    const ms = Date.parse(isoTs);
    if (!Number.isFinite(ms)) return false;
    dayKey = getLocalDateInfo(new Date(ms)).dayKey;
    while (isoDayKeyCache.size >= 2500) {
      const oldest = isoDayKeyCache.keys().next().value;
      if (oldest === undefined) break;
      isoDayKeyCache.delete(oldest);
    }
    isoDayKeyCache.set(cacheKey, dayKey);
  }
  return dayKey === targetDayKey;
}

// ================= LOGS, TRADES & POSITIONS =================

export function logEvent(level: string, rawMessage: string, userId = 1): void {
  const uid = Number(userId);
  const lvlUp = level.toUpperCase();
  const createdAt = new Date().toISOString();
  const message = sanitizeTelemetryString(rawMessage, 1800);
  logsList.push({
    id: nextLogId++,
    user_id: uid,
    created_at: createdAt,
    level: lvlUp,
    message,
  });
  // Cap at 400 logs per user and 800 globally in memory to prevent unbounded RAM growth
  let count = 0;
  for (let i = logsList.length - 1; i >= 0; i--) {
    if (logsList[i].user_id === uid) {
      count++;
      if (count > 400) {
        logsList.splice(i, 1);
      }
    }
  }
  if (logsList.length > 800) {
    logsList.splice(0, logsList.length - 800);
  }
  // Mirror bot trades, warnings, and errors into Admin Forensic Telemetry timeline
  // (skip silenced [DEMO] noise while main bot is running in LIVE so it never pollutes LIVE warnings/errors).
  const cfgForLog = configsMap.get(uid);
  const isSilencedDemoInLive = shouldHideDemoLogRowInLive(lvlUp, message, cfgForLog);
  if (lvlUp === "ERROR" || lvlUp === "WARN" || lvlUp === "TRADE") {
    const u = usersMap.get(uid);
    if (!isSilencedDemoInLive) {
      const teleLevel: TelemetryLevel = lvlUp === "ERROR" ? "ERROR" : lvlUp === "WARN" ? "WARN" : "ACTION";
      const msgTickerMatch = message.match(/\b(KX[A-Z0-9]+15M(?:-[A-Z0-9-]+)?)\b/);
      recordTelemetryEvent({
        source: "bot_engine",
        level: teleLevel,
        user_id: uid,
        user_email: u?.email || `user#${uid}`,
        action: `BOT_${lvlUp}`,
        target: msgTickerMatch?.[1] || cfgForLog?.series_ticker || "",
        ok: lvlUp !== "ERROR",
        status_code: null,
        latency_ms: null,
        summary: message,
        error_raw: lvlUp === "ERROR" ? message : null,
        context: cfgForLog
          ? {
              mode: cfgForLog.mode,
              strategy_mode: cfgForLog.strategy_mode,
              prob_model: cfgForLog.prob_model,
              multi_series_scan: cfgForLog.multi_series_scan,
              sizing_mode: cfgForLog.sizing_mode,
            }
          : null,
        created_at: createdAt,
      });
    }
  }
  // Mirror sanitized high-signal events to container stdout/stderr so Render Application Logs stay alive
  if (process.env.NODE_ENV !== "test" && !isSilencedDemoInLive) {
    const shouldMirrorInfo =
      lvlUp === "INFO" &&
      /^(?:ML backfill|\[PAPER\]|\[LIVE\]|\[COINBASE\]|🚀|⏹️|♻️|Auto-Perfil)/.test(message);
    if (lvlUp === "ERROR") {
      console.error(`[${createdAt}] [BotLog ERROR u=${uid}] ${message}`);
    } else if (lvlUp === "WARN") {
      console.warn(`[${createdAt}] [BotLog WARN u=${uid}] ${message}`);
    } else if (lvlUp === "TRADE" || shouldMirrorInfo) {
      console.log(`[${createdAt}] [BotLog ${lvlUp} u=${uid}] ${message}`);
    }
  }
  schedulePersistSlow();
}

function resolveNtfyTopic(userId = 1, overrideTopic?: string): string {
  if (overrideTopic !== undefined) {
    const clean = String(overrideTopic || "").trim();
    return /^[a-zA-Z0-9_-]{3,64}$/.test(clean) ? clean : "";
  }
  const cfg = configsMap.get(Number(userId));
  const userTopic = String(cfg?.ntfy_topic || "").trim();
  if (/^[a-zA-Z0-9_-]{3,64}$/.test(userTopic)) return userTopic;
  if (Number(userId) === 1) {
    const envTopic = (process.env.NTFY_TOPIC || "").trim();
    if (/^[a-zA-Z0-9_-]{3,64}$/.test(envTopic)) return envTopic;
  }
  return "";
}

function resolveDecryptedTelegramConfig(userId = 1): { botToken: string; chatId: string } {
  const userCfgTg = configsMap.get(Number(userId));
  const rawStored = String(userCfgTg?.telegram_bot_token || "").trim();
  const decryptedStored = rawStored ? decryptSecret(rawStored).trim() : "";
  const botToken = decryptedStored || (Number(userId) === 1 ? (process.env.TELEGRAM_BOT_TOKEN || "").trim() : "");
  const chatId = String(userCfgTg?.telegram_chat_id || (Number(userId) === 1 ? process.env.TELEGRAM_CHAT_ID || "" : "")).trim();
  return { botToken, chatId };
}

function sendPhoneNotification(
  mode: string,
  ticker: string,
  side: string,
  contracts: number,
  priceCents: number,
  costUsd: number,
  pnlUsd: number,
  reason: string,
  userId = 1
): void {
  const topic = resolveNtfyTopic(userId);
  const subsCount = getPushSubscriptions(userId).length;
  const { botToken: tgToken, chatId: tgChat } = resolveDecryptedTelegramConfig(userId);
  const hasTelegram = Boolean(tgToken && tgChat);
  if (!topic && subsCount === 0 && !hasTelegram) return;
  const sideUp = String(side || "").toUpperCase();
  let title = `COMPRA ${sideUp} · ${ticker}`;
  let tags = "chart_with_upwards_trend,moneybag";
  if (sideUp.includes("(TP")) {
    title = `TAKE PROFIT · ${ticker}`;
    tags = "dart,white_check_mark";
  } else if (sideUp.includes("(HARVEST")) {
    title = `COSECHA RUNNER · ${ticker}`;
    tags = "trophy,white_check_mark";
  } else if (sideUp.includes("(TRAIL)")) {
    title = `TRAILING STOP · ${ticker}`;
    tags = "chart_with_upwards_trend,shield";
  } else if (sideUp.includes("(BE)")) {
    title = `BREAK-EVEN · ${ticker}`;
    tags = "shield";
  } else if (sideUp.includes("(THETA")) {
    title = `THETA STOP 3M · ${ticker}`;
    tags = "hourglass_flowing_sand,shield";
  } else if (sideUp.includes("(TIME_STOP")) {
    title = `TIME STOP · ${ticker}`;
    tags = "hourglass_flowing_sand,shield";
  } else if (sideUp.includes("(SL)")) {
    title = `STOP LOSS · ${ticker}`;
    tags = "octagonal_sign,warning";
  } else if (sideUp.includes("(CLOSE") || sideUp.includes("(SELL)")) {
    title = `VENTA ${sideUp.split(" ")[0]} · ${ticker}`;
    tags = pnlUsd >= 0 ? "money_with_wings,white_check_mark" : "money_with_wings";
  } else if (sideUp.includes("(SETTLE WIN)")) {
    title = `LIQUIDACION GANADA · ${ticker}`;
    tags = "trophy,white_check_mark";
  } else if (sideUp.includes("(SETTLE LOSS)")) {
    title = `LIQUIDACION PERDIDA · ${ticker}`;
    tags = "x";
  }

  const pnlLine =
    pnlUsd !== 0
      ? `PnL neto: ${pnlUsd >= 0 ? "+" : ""}$${pnlUsd.toFixed(2)} USD`
      : `Costo: $${Number(costUsd || 0).toFixed(2)} USD`;
  const body = `Modo: ${String(mode).toUpperCase()}\nOperación: ${contracts}x ${sideUp} @ ${priceCents}c\n${pnlLine}\n${reason}`;

  // 1. Dispatch native Web Push VAPID notifications to subscribed browsers / PWAs (works with browser closed)
  if (subsCount > 0) {
    dispatchUserWebPush(userId, title, `${contracts}x ${sideUp} @ ${priceCents}¢ · ${pnlLine}`, "/").catch(() => {});
  }

  // 2. Dispatch interactive Telegram Bot alert if configured (decrypted token)
  if (hasTelegram && !isTestRuntime()) {
    sendTelegramMessage({
      botToken: tgToken,
      chatId: tgChat,
      htmlText: formatTelegramTradeHtml({
        mode,
        ticker,
        side,
        contracts,
        priceCents,
        pnlUsd,
        reason,
      }),
      withButtons: true,
    }).catch(() => {});
  }

  // 3. Dispatch ntfy.sh mobile push if configured
  if (!topic) return;
  fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      Title: title,
      Tags: tags,
      Priority: sideUp.includes("(SL)") ? "4" : "3",
    },
    body,
    signal: AbortSignal.timeout(4500),
  })
    .then((r) => {
      r.body?.cancel().catch(() => {});
    })
    .catch(() => {});
}

export async function sendTestPhoneNotification(
  userId = 1,
  topicOverride?: string
): Promise<{ ok: boolean; topic?: string; error?: string }> {
  const topic = resolveNtfyTopic(userId, topicOverride);
  if (!topic) {
    return {
      ok: false,
      error: "Ingresa un nombre de canal ntfy válido (3 a 64 caracteres: letras, números, - o _).",
    };
  }
  try {
    const resp = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: {
        Title: "Kalshi Quant Pro - Alerta de Prueba",
        Tags: "white_check_mark,bell",
        Priority: "3",
      },
      body: "Las alertas al celular para compras y ventas en Kalshi Quant Pro están conectadas correctamente.",
      signal: AbortSignal.timeout(5000),
    });
    resp.body?.cancel().catch(() => {});
    if (!resp.ok) {
      return { ok: false, error: `ntfy.sh respondió HTTP ${resp.status}. Verifica tu canal.` };
    }
    return { ok: true, topic };
  } catch (e: any) {
    return { ok: false, error: `Error enviando alerta a ntfy.sh: ${e?.message || e}` };
  }
}

export function recordTrade(params: {
  mode: string;
  ticker: string;
  side: string;
  contracts: number;
  price_cents: number;
  cost_usd: number;
  client_order_id?: string;
  order_id?: string;
  fill_ids?: string[];
  reason?: string;
  status?: string;
  pnl_usd?: number;
  user_id?: number;
  created_at?: string;
  silent?: boolean;
  predicted_prob_yes?: number;
  strategy_mode?: string;
  model_probs?: Record<string, number>;
  fee_usd?: number | null;
  fee_source?: "exchange" | "fee_schedule_estimate";
  ml_execution?: {
    requested_contracts: number;
    requested_price_cents: number | null;
    filled_contracts: number;
    average_fill_price_cents: number | null;
    order_id?: string | null;
    client_order_id?: string | null;
  };
}): void {
  const uid = Number(params.user_id ?? 1);
  const createdIso =
    params.created_at && Number.isFinite(Date.parse(params.created_at))
      ? new Date(params.created_at).toISOString()
      : new Date().toISOString();
  const cleanOrderId = String(params.order_id || "").trim();
  const cleanFillIds = Array.isArray(params.fill_ids)
    ? Array.from(new Set(params.fill_ids.map((x) => String(x || "").trim()).filter(Boolean)))
    : undefined;
  const predProb =
    params.predicted_prob_yes !== undefined && Number.isFinite(Number(params.predicted_prob_yes))
      ? Number(Math.max(0.01, Math.min(0.99, Number(params.predicted_prob_yes))).toFixed(4))
      : undefined;
  let cleanModelProbs: Record<string, number> | undefined;
  if (params.model_probs && typeof params.model_probs === "object") {
    cleanModelProbs = {};
    for (const [mk, mv] of Object.entries(params.model_probs)) {
      if (Number.isFinite(Number(mv))) {
        cleanModelProbs[mk] = Number(Math.max(0.01, Math.min(0.99, Number(mv))).toFixed(4));
      }
    }
    if (Object.keys(cleanModelProbs).length === 0) cleanModelProbs = undefined;
  }
  const row: TradeRecord = {
    id: nextTradeId++,
    user_id: uid,
    created_at: createdIso,
    mode: params.mode,
    ticker: params.ticker,
    side: params.side,
    contracts: Math.trunc(params.contracts),
    price_cents: Math.trunc(params.price_cents),
    cost_usd: Number(Number(params.cost_usd || 0).toFixed(4)),
    client_order_id: String(params.client_order_id || "").trim(),
    ...(cleanOrderId ? { order_id: cleanOrderId } : {}),
    ...(cleanFillIds && cleanFillIds.length > 0 ? { fill_ids: cleanFillIds } : {}),
    ...(predProb !== undefined ? { predicted_prob_yes: predProb } : {}),
    ...(params.strategy_mode ? { strategy_mode: String(params.strategy_mode).trim() } : {}),
    ...(cleanModelProbs ? { model_probs: cleanModelProbs } : {}),
    ...(params.fee_usd !== undefined
      ? {
          fee_usd: Number.isFinite(params.fee_usd) ? Number(Number(params.fee_usd).toFixed(4)) : null,
          ...(params.fee_source ? { fee_source: params.fee_source } : {}),
        }
      : {}),
    reason: params.reason || "",
    status: params.status || "placed",
    pnl_usd: Number(Number(params.pnl_usd || 0).toFixed(4)),
  };
  const mlSnapshot = mlDatasetList
    .filter((snapshot) => snapshot.ticker === String(params.ticker || "").trim().toUpperCase())
    .filter((snapshot) => {
      const ageMs = Date.parse(createdIso) - Date.parse(snapshot.captured_at);
      return ageMs >= 0 && ageMs <= 15 * 60_000;
    })
    .sort((a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at))[0];
  if (mlSnapshot) {
    row.ml_snapshot_id = mlSnapshot.id;
  }
  tradesList.push(row);
  if (tradesList.length > MAX_TRADES_IN_MEMORY) {
    tradesList.splice(0, tradesList.length - MAX_TRADES_IN_MEMORY);
  }
  if (mlSnapshot) {
    mlSnapshot.linked_trade_ids ||= [];
    if (!mlSnapshot.linked_trade_ids.includes(row.id)) mlSnapshot.linked_trade_ids.push(row.id);
    mlSnapshot.linked_trade_ids = mlSnapshot.linked_trade_ids.slice(-20);
  }
  if (mlSnapshot && params.ml_execution) {
    recordMlExecutionEvent({
      ticker: params.ticker,
      snapshot_id: mlSnapshot.id,
      trade_id: row.id,
      occurred_at: createdIso,
      outcome: "filled",
      side: params.side,
      requested_contracts: params.ml_execution.requested_contracts,
      requested_price_cents: params.ml_execution.requested_price_cents,
      filled_contracts: params.ml_execution.filled_contracts,
      average_fill_price_cents: params.ml_execution.average_fill_price_cents,
      order_id: params.ml_execution.order_id ?? (cleanOrderId || null),
      client_order_id: (params.ml_execution.client_order_id ?? String(params.client_order_id || "").trim()) || null,
    });
  }
  if (tradesList.length > 4200) {
    tradesList.splice(0, tradesList.length - 4000);
  }
  persistScheduleCount++;
  schedulePersist(true);
  if (!params.silent) {
    sendPhoneNotification(
      params.mode,
      params.ticker,
      params.side,
      params.contracts,
      params.price_cents,
      params.cost_usd,
      Number(params.pnl_usd || 0),
      params.reason || "",
      uid
    );
  }
}

export function recordOrConsolidateExitTrade(
  params: Parameters<typeof recordTrade>[0] & {
    entry_cents?: number;
    trig_label?: string;
    fees_usd?: number;
    consolidate_window_ms?: number;
  }
): void {
  const uid = Number(params.user_id ?? 1);
  const modeLower = String(params.mode || "").toLowerCase();
  const sideLower = String(params.side || "").trim().toLowerCase();
  const createdMs =
    params.created_at && Number.isFinite(Date.parse(params.created_at))
      ? Date.parse(params.created_at)
      : Date.now();
  const windowMs = Math.max(1_000, Number(params.consolidate_window_ms ?? 20_000));
  const addContracts = Math.max(1, Math.trunc(Number(params.contracts || 1)));
  const addExitCents = Math.max(1, Math.min(99, Math.trunc(Number(params.price_cents || 50))));
  const addPnlUsd = Number(params.pnl_usd || 0);
  const cleanOrderId = String(params.order_id || "").trim();
  const cleanClientOid = String(params.client_order_id || "").trim();

  if (isClosedSide(sideLower)) {
    for (let i = tradesList.length - 1; i >= 0; i--) {
      const prev = tradesList[i];
      if (
        prev.user_id !== uid ||
        prev.mode.toLowerCase() !== modeLower ||
        prev.ticker !== params.ticker ||
        String(prev.side || "").trim().toLowerCase() !== sideLower
      ) {
        continue;
      }
      if (isSyncedKalshiFillRow(prev) || isSettlementSide(prev.side)) continue;
      const prevMs = Date.parse(prev.created_at) || 0;
      if (Math.abs(createdMs - prevMs) > windowMs) break;

      const prevContracts = Math.max(1, Math.trunc(Number(prev.contracts || 1)));
      const prevExitCents = Math.max(1, Math.min(99, Math.trunc(Number(prev.price_cents || addExitCents))));
      const totalContracts = prevContracts + addContracts;
      const avgExitCents = Math.max(
        1,
        Math.min(99, Math.round((prevContracts * prevExitCents + addContracts * addExitCents) / totalContracts))
      );
      const totalPnlUsd = Number((Number(prev.pnl_usd || 0) + addPnlUsd).toFixed(4));
      const mergedRefs = new Set<string>([
        ...(prev.order_id ? [String(prev.order_id).trim()] : []),
        ...(prev.client_order_id ? [String(prev.client_order_id).trim()] : []),
        ...(Array.isArray(prev.fill_ids) ? prev.fill_ids.map((x) => String(x || "").trim()) : []),
        ...(cleanOrderId ? [cleanOrderId] : []),
        ...(cleanClientOid ? [cleanClientOid] : []),
        ...(Array.isArray(params.fill_ids) ? params.fill_ids.map((x) => String(x || "").trim()) : []),
      ]);
      mergedRefs.delete("");
      prev.contracts = totalContracts;
      prev.price_cents = avgExitCents;
      prev.pnl_usd = totalPnlUsd;
      if (mergedRefs.size > 0) {
        prev.fill_ids = Array.from(mergedRefs);
      }
      const prevFeeMatch = String(prev.reason || "").match(/Fees\s*~\$([0-9]+(?:\.[0-9]+)?)/i);
      const prevFees = prevFeeMatch ? Number(prevFeeMatch[1]) : 0;
      const totalFees = Number((prevFees + Math.max(0, Number(params.fees_usd || 0))).toFixed(2));
      const entryMatch = String(prev.reason || "").match(/Entrada\s+(\d+)¢/i);
      const entryCents =
        params.entry_cents && params.entry_cents > 0
          ? Math.trunc(params.entry_cents)
          : entryMatch
          ? Math.trunc(Number(entryMatch[1]))
          : 0;
      const totalPayout = Number(((avgExitCents * totalContracts) / 100).toFixed(2));
      const trigLabel =
        params.trig_label ||
        String(prev.reason || "").match(/^([A-Z0-9\-\s]+?)\s+[+\-]?\d+¢/)?.[1]?.trim() ||
        "STOP LOSS";
      if (entryCents > 0) {
        const diff = avgExitCents - entryCents;
        prev.reason = `${trigLabel} ${diff >= 0 ? "+" : ""}${diff}¢ | Entrada ${entryCents}¢ -> Salida ${avgExitCents}¢ | Cobro $${totalPayout.toFixed(2)} | Fees ~$${totalFees.toFixed(2)} | PnL neto ${totalPnlUsd >= 0 ? "+" : ""}${totalPnlUsd.toFixed(2)} USD`;
      }
      persistScheduleCount++;
      schedulePersist(true);
      return;
    }
  }

  recordTrade(params);
}

export function getRecentTrades(limit = 25, userId = 1, mode?: string): TradeRecord[] {
  const uid = Number(userId);
  const modeLower = mode ? mode.toLowerCase() : null;
  const filtered: TradeRecord[] = [];
  for (let i = 0; i < tradesList.length; i++) {
    const t = tradesList[i];
    if (t.user_id !== uid) continue;
    if (modeLower && t.mode.toLowerCase() !== modeLower) continue;
    filtered.push({ ...t });
  }
  filtered.sort((a, b) => {
    const tb = Date.parse(b.created_at) || 0;
    const ta = Date.parse(a.created_at) || 0;
    if (tb !== ta) return tb - ta;
    return b.id - a.id;
  });
  return filtered.slice(0, Math.max(1, limit));
}

export function isDemoShadowLogMessage(message: string): boolean {
  const m = String(message || "");
  return /\[DEMO\]|DIAGNÓSTICO 15M DEMO|Worker Demo paralelo/i.test(m);
}

export function shouldHideDemoLogRowInLive(
  level: string,
  message: string,
  cfg?: Pick<BotConfig, "mode" | "sprint2_silence_demo_503_in_live"> | null
): boolean {
  if (!cfg) return false;
  if (String(cfg.mode || "").toLowerCase() !== "live") return false;
  if (Number(cfg.sprint2_silence_demo_503_in_live ?? 1) === 0) return false;
  if (!isDemoShadowLogMessage(message)) return false;
  if (/\b503\b|cloudfront|service unavailable/i.test(String(message || ""))) return true;
  return String(level || "").toUpperCase() !== "ERROR";
}

export function getRecentLogs(limit = 40, userId = 1): LogRecord[] {
  const uid = Number(userId);
  const mainCfg = configsMap.get(uid) || null;
  const out: LogRecord[] = [];
  for (let i = logsList.length - 1; i >= 0 && out.length < limit; i--) {
    const item = logsList[i];
    if (item.user_id !== uid) continue;
    if (shouldHideDemoLogRowInLive(item.level, item.message, mainCfg)) continue;
    out.push({ ...item });
  }
  return out;
}

export function getFilteredLogs(limit = 300, userId = 1, level = "", query = ""): LogRecord[] {
  const uid = Number(userId);
  const mainCfg = configsMap.get(uid) || null;
  const lvl = String(level || "").trim().toUpperCase();
  const q = String(query || "").trim().toLowerCase();
  const out: LogRecord[] = [];
  for (let i = logsList.length - 1; i >= 0 && out.length < limit; i--) {
    const item = logsList[i];
    if (item.user_id !== uid) continue;
    if (shouldHideDemoLogRowInLive(item.level, item.message, mainCfg)) continue;
    if (lvl && lvl !== "ALL" && item.level.toUpperCase() !== lvl) continue;
    if (q && !item.message.toLowerCase().includes(q) && !item.level.toLowerCase().includes(q)) continue;
    out.push({ ...item });
  }
  return out;
}

function isSyncedKalshiFillRow(t: TradeRecord): boolean {
  const r = String(t.reason || "").trim().toLowerCase();
  return r.startsWith("sincronizado kalshi");
}

function parseBaseSide(side: string): "yes" | "no" {
  return String(side || "").trim().toLowerCase().startsWith("no") ? "no" : "yes";
}

function isSettlementSide(side: string): boolean {
  return String(side || "").toUpperCase().includes("(SETTLE");
}

/**
 * Pure deduplicator that removes duplicate "Sincronizado Kalshi" rows caused by
 * Kalshi /portfolio/fills splitting an order across multiple fills or omitting client_order_id,
 * merges partial fills sharing the same order_id, and removes duplicate settlements per ticker.
 */
export function deduplicateTradeRecords(trades: TradeRecord[]): { trades: TradeRecord[]; removed: number } {
  if (!Array.isArray(trades) || trades.length <= 1) {
    return { trades: Array.isArray(trades) ? trades.map((t) => ({ ...t })) : [], removed: 0 };
  }

  const out: TradeRecord[] = [];
  let removed = 0;

  // Separate primary (bot/manual/IA/settlement) trades from synced Kalshi fills
  const primaryList: TradeRecord[] = [];
  const syncedList: TradeRecord[] = [];
  const seenSettlement = new Set<string>();

  for (const raw of trades) {
    const t: TradeRecord = { ...raw, ...(Array.isArray(raw.fill_ids) ? { fill_ids: [...raw.fill_ids] } : {}) };
    if (isSettlementSide(t.side)) {
      const sKey = `${t.user_id}::${String(t.mode || "").toLowerCase()}::${t.ticker}`;
      if (seenSettlement.has(sKey)) {
        removed++;
        continue;
      }
      seenSettlement.add(sKey);
      primaryList.push(t);
    } else if (isSyncedKalshiFillRow(t)) {
      syncedList.push(t);
    } else {
      primaryList.push(t);
    }
  }

  // Index primary trade refs and contract budgets for fuzzy matching of legacy rows without order_id
  const primaryRefs = new Set<string>();
  const primaryMeta = primaryList
    .filter((t) => !isSettlementSide(t.side))
    .map((t) => {
      const uid = Number(t.user_id);
      const modeL = String(t.mode || "").toLowerCase();
      const oid = String(t.order_id || "").trim().toLowerCase();
      const cid = String(t.client_order_id || "").trim().toLowerCase();
      if (oid) primaryRefs.add(`${uid}::${modeL}::${oid}`);
      if (cid) primaryRefs.add(`${uid}::${modeL}::${cid}`);
      if (Array.isArray(t.fill_ids)) {
        for (const fid of t.fill_ids) {
          const cf = String(fid || "").trim().toLowerCase();
          if (cf) primaryRefs.add(`${uid}::${modeL}::${cf}`);
        }
      }
      return {
        trade: t,
        uid,
        modeL,
        ticker: t.ticker,
        baseSide: parseBaseSide(t.side),
        isClose: isClosedSide(t.side),
        tsMs: Date.parse(t.created_at) || 0,
        priceCents: Number(t.price_cents || 0),
        remainingContracts: Math.max(0, Math.trunc(Number(t.contracts || 0))),
      };
    });

  // Merge synced rows sharing the exact same order_id first, while dropping any matching a primary trade
  const mergedSyncedByOrder = new Map<string, TradeRecord>();
  const keptSynced: TradeRecord[] = [];

  for (const s of syncedList) {
    const uid = Number(s.user_id);
    const modeL = String(s.mode || "").toLowerCase();
    const oid = String(s.order_id || "").trim().toLowerCase();
    const cid = String(s.client_order_id || "").trim().toLowerCase();
    const fillIds = Array.isArray(s.fill_ids) ? s.fill_ids.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean) : [];

    // 1. Exact ref match against a primary trade
    if (
      (oid && primaryRefs.has(`${uid}::${modeL}::${oid}`)) ||
      (cid && primaryRefs.has(`${uid}::${modeL}::${cid}`)) ||
      fillIds.some((fid) => primaryRefs.has(`${uid}::${modeL}::${fid}`))
    ) {
      removed++;
      continue;
    }

    // 2. Fuzzy match against a primary trade on the same ticker within ±120s (handles legacy trades without order_id
    //    AND Kalshi reporting closing sells as opposite-side buys!)
    const sBase = parseBaseSide(s.side);
    const sIsClose = isClosedSide(s.side);
    const sMs = Date.parse(s.created_at) || 0;
    const sPx = Number(s.price_cents || 0);
    const sCnt = Math.max(1, Math.trunc(Number(s.contracts || 1)));

    let matchedPrimary = false;
    for (const pm of primaryMeta) {
      if (pm.uid !== uid || pm.modeL !== modeL || pm.ticker !== s.ticker) continue;
      if (pm.remainingContracts < sCnt) continue;
      if (pm.tsMs > 0 && sMs > 0 && Math.abs(pm.tsMs - sMs) > 120_000) continue;

      const sameSideSameAction = pm.baseSide === sBase && pm.isClose === sIsClose && Math.abs(pm.priceCents - sPx) <= 4;
      const oppositeSideCloseMirror =
        pm.isClose &&
        pm.baseSide !== sBase &&
        Math.abs(pm.priceCents + sPx - 100) <= 4;

      if (sameSideSameAction || oppositeSideCloseMirror) {
        pm.remainingContracts -= sCnt;
        matchedPrimary = true;
        break;
      }
    }
    if (matchedPrimary) {
      removed++;
      continue;
    }

    // 3. Aggregate multiple synced partial fills sharing the same non-empty order_id
    if (oid) {
      const mKey = `${uid}::${modeL}::${oid}::${sBase}::${sIsClose ? "close" : "open"}`;
      const prev = mergedSyncedByOrder.get(mKey);
      if (prev) {
        const prevCnt = Math.max(1, Math.trunc(Number(prev.contracts || 1)));
        const totCnt = prevCnt + sCnt;
        const wPx = Math.round((prevCnt * Number(prev.price_cents || 0) + sCnt * sPx) / totCnt);
        prev.contracts = totCnt;
        prev.price_cents = Math.max(1, Math.min(99, wPx));
        prev.cost_usd = sIsClose ? 0.0 : Number(((totCnt * prev.price_cents) / 100).toFixed(2));
        const combinedFids = new Set<string>([
          ...(Array.isArray(prev.fill_ids) ? prev.fill_ids : []),
          ...(Array.isArray(s.fill_ids) ? s.fill_ids : []),
          ...(s.client_order_id ? [s.client_order_id] : []),
        ]);
        prev.fill_ids = Array.from(combinedFids).filter(Boolean);
        removed++;
        continue;
      }
      mergedSyncedByOrder.set(mKey, s);
    }

    keptSynced.push(s);
  }

  out.push(...primaryList, ...keptSynced);
  out.sort((a, b) => a.id - b.id);
  return { trades: out, removed };
}

export function deduplicateTrades(userId?: number, mode?: string): number {
  const { trades: deduped, removed } = deduplicateTradeRecords(tradesList);
  if (removed > 0) {
    tradesList.length = 0;
    tradesList.push(...deduped);
    schedulePersist(true);
  }
  void userId;
  void mode;
  return removed;
}

export function findSyncedTradeByOrderId(mode: string, orderId: string, userId = 1): TradeRecord | null {
  const clean = String(orderId || "").trim().toLowerCase();
  if (!clean) return null;
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  for (const t of tradesList) {
    if (
      t.user_id === uid &&
      t.mode.toLowerCase() === modeLower &&
      isSyncedKalshiFillRow(t) &&
      String(t.order_id || "").trim().toLowerCase() === clean
    ) {
      return t;
    }
  }
  return null;
}

export function appendSyncedOrderFill(
  mode: string,
  orderId: string,
  addContracts: number,
  addPriceCents: number,
  newFillIds: string[],
  isSell: boolean,
  userId = 1
): boolean {
  const row = findSyncedTradeByOrderId(mode, orderId, userId);
  if (!row) return false;
  const existingFids = new Set<string>((row.fill_ids || []).map((x) => x.toLowerCase()));
  const trulyNew = newFillIds.map((x) => String(x || "").trim()).filter((x) => x && !existingFids.has(x.toLowerCase()));
  if (!trulyNew.length) return false;

  const prevCnt = Math.max(0, Math.trunc(Number(row.contracts || 0)));
  const addCnt = Math.max(1, Math.trunc(addContracts));
  const totCnt = prevCnt + addCnt;
  const wPx = totCnt > 0 ? Math.round((prevCnt * Number(row.price_cents || 50) + addCnt * addPriceCents) / totCnt) : addPriceCents;
  row.contracts = totCnt;
  row.price_cents = Math.max(1, Math.min(99, wPx));
  row.cost_usd = isSell ? 0.0 : Number(((totCnt * row.price_cents) / 100).toFixed(2));
  row.fill_ids = Array.from(new Set([...(row.fill_ids || []), ...trulyNew]));
  schedulePersist(true);
  return true;
}

export function reconcileRecordedTpTradeByOrderId(params: {
  mode: string;
  orderId: string;
  totalContracts: number;
  exitCents: number;
  pnlUsd: number;
  reason: string;
  fillIds: string[];
  userId?: number;
}): boolean {
  const clean = String(params.orderId || "").trim().toLowerCase();
  if (!clean) return false;
  const uid = Number(params.userId ?? 1);
  const modeLower = params.mode.toLowerCase();
  for (const row of tradesList) {
    if (
      row.user_id === uid &&
      row.mode.toLowerCase() === modeLower &&
      String(row.side || "").toUpperCase().includes("(TP)") &&
      (String(row.order_id || "").trim().toLowerCase() === clean ||
        String(row.client_order_id || "").trim().toLowerCase() === clean)
    ) {
      const nextCnt = Math.max(1, Math.trunc(params.totalContracts));
      if (nextCnt <= Math.max(0, Math.trunc(row.contracts || 0))) {
        return false;
      }
      row.contracts = nextCnt;
      row.price_cents = Math.max(1, Math.min(99, Math.trunc(params.exitCents)));
      row.pnl_usd = Number(Number(params.pnlUsd || 0).toFixed(4));
      row.reason = params.reason;
      row.fill_ids = Array.from(new Set([...(row.fill_ids || []), ...params.fillIds.filter(Boolean)]));
      schedulePersist(true);
      return true;
    }
  }
  return false;
}

export function hasMatchingPrimaryTradeNearby(params: {
  mode: string;
  ticker: string;
  side: "yes" | "no";
  isSell: boolean;
  priceCents: number;
  createdMs: number | null;
  userId?: number;
}): boolean {
  const uid = Number(params.userId ?? 1);
  const modeLower = params.mode.toLowerCase();
  const targetMs = params.createdMs ?? Date.now();
  for (const t of tradesList) {
    if (t.user_id !== uid || t.mode.toLowerCase() !== modeLower || t.ticker !== params.ticker) continue;
    if (isSyncedKalshiFillRow(t) || isSettlementSide(t.side)) continue;
    const tMs = Date.parse(t.created_at) || 0;
    if (tMs > 0 && Math.abs(tMs - targetMs) > 120_000) continue;
    const tBase = parseBaseSide(t.side);
    const tIsClose = isClosedSide(t.side);
    const tPx = Number(t.price_cents || 0);
    if (tBase === params.side && tIsClose === params.isSell && Math.abs(tPx - params.priceCents) <= 4) {
      return true;
    }
    if (tIsClose && tBase !== params.side && Math.abs(tPx + params.priceCents - 100) <= 4) {
      return true;
    }
  }
  return false;
}

export interface OpenEntryBasis {
  side: "yes" | "no";
  remainingContracts: number;
  avgEntryCents: number;
  entryIsMaker: boolean;
}

/**
 * Computes the net unclosed entry basis for `ticker` from recorded trades so manual closes on Kalshi's UI
 * (often reported in V2 `/portfolio/fills` as opposite-side `SELL` fills) record accurate realized PnL.
 */
export function findOpenEntryBasisForTicker(
  mode: string,
  ticker: string,
  userId = 1
): OpenEntryBasis | null {
  const uid = Number(userId);
  const modeLower = String(mode || "").toLowerCase();
  let yesOpen = 0;
  let yesWeightedSum = 0;
  let yesMakerCnt = 0;
  let noOpen = 0;
  let noWeightedSum = 0;
  let noMakerCnt = 0;

  for (const t of tradesList) {
    if (t.user_id !== uid || t.mode.toLowerCase() !== modeLower || t.ticker !== ticker) continue;
    if (isSettlementSide(t.side)) continue;
    if (String(t.status || "").toLowerCase() === "canceled") continue;
    const cnt = Math.max(0, Math.trunc(Number(t.contracts || 0)));
    if (cnt <= 0) continue;
    const base = parseBaseSide(t.side);
    const px = Math.max(1, Math.min(99, Math.trunc(Number(t.price_cents || 50))));
    const isClose = isClosedSide(t.side);
    const isMaker = /\bmaker\b/i.test(String(t.reason || ""));

    if (!isClose) {
      if (base === "yes") {
        yesOpen += cnt;
        yesWeightedSum += cnt * px;
        if (isMaker) yesMakerCnt += cnt;
      } else {
        noOpen += cnt;
        noWeightedSum += cnt * px;
        if (isMaker) noMakerCnt += cnt;
      }
    } else {
      if (base === "yes" && yesOpen > 0) {
        const avgBefore = yesWeightedSum / yesOpen;
        const reduced = Math.min(yesOpen, cnt);
        yesOpen -= reduced;
        yesWeightedSum = Math.max(0, yesOpen * avgBefore);
        yesMakerCnt = Math.min(yesMakerCnt, yesOpen);
      } else if (base === "no" && noOpen > 0) {
        const avgBefore = noWeightedSum / noOpen;
        const reduced = Math.min(noOpen, cnt);
        noOpen -= reduced;
        noWeightedSum = Math.max(0, noOpen * avgBefore);
        noMakerCnt = Math.min(noMakerCnt, noOpen);
      } else if (base === "no" && yesOpen > 0 && Number(t.pnl_usd || 0) === 0) {
        // Prior unnormalized opposite-side manual close already reduced the YES position
        const avgBefore = yesWeightedSum / yesOpen;
        const reduced = Math.min(yesOpen, cnt);
        yesOpen -= reduced;
        yesWeightedSum = Math.max(0, yesOpen * avgBefore);
        yesMakerCnt = Math.min(yesMakerCnt, yesOpen);
      } else if (base === "yes" && noOpen > 0 && Number(t.pnl_usd || 0) === 0) {
        const avgBefore = noWeightedSum / noOpen;
        const reduced = Math.min(noOpen, cnt);
        noOpen -= reduced;
        noWeightedSum = Math.max(0, noOpen * avgBefore);
        noMakerCnt = Math.min(noMakerCnt, noOpen);
      }
    }
  }

  if (yesOpen >= noOpen && yesOpen > 0) {
    return {
      side: "yes",
      remainingContracts: yesOpen,
      avgEntryCents: Math.max(1, Math.min(99, Math.round(yesWeightedSum / yesOpen))),
      entryIsMaker: yesMakerCnt > yesOpen / 2,
    };
  }
  if (noOpen > 0) {
    return {
      side: "no",
      remainingContracts: noOpen,
      avgEntryCents: Math.max(1, Math.min(99, Math.round(noWeightedSum / noOpen))),
      entryIsMaker: noMakerCnt > noOpen / 2,
    };
  }
  return null;
}

/**
 * Daily spend ("GASTO HOY") tracks ONLY net realized losses today — never gross invested turnover.
 * If today's realized PnL is >= $0.00 (winning or breakeven), today's spend is $0.00.
 */
export function getTodaySpend(mode: string, userId = 1): number {
  const realizedPnl = getTodayRealizedPnl(mode, userId);
  return realizedPnl < 0 ? Number(Math.abs(realizedPnl).toFixed(2)) : 0.0;
}

export function getMarketTradeCount(mode: string, ticker: string, userId = 1): number {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  let cnt = 0;
  for (const t of tradesList) {
    if (t.user_id !== uid || t.mode.toLowerCase() !== modeLower || t.ticker !== ticker) continue;
    if (isClosedSide(t.side)) continue;
    if (String(t.status || "").toLowerCase() === "canceled") continue;
    cnt++;
  }
  return cnt;
}

/**
 * Counts today's executed opening entries for a specific 15m market series (e.g. "KXBTC15M")
 * in the bot's local timezone so no individual market can overtrade across the day.
 */
export function getSeriesTodayTradeCount(mode: string, seriesTicker: string, userId = 1, nowDate = new Date()): number {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  const sPrefix = `${String(seriesTicker || "").trim().toUpperCase()}-`;
  if (sPrefix === "-") return 0;
  const { dayKey: todayKey } = getLocalDateInfo(nowDate);
  let cnt = 0;
  for (const t of tradesList) {
    if (t.user_id !== uid || t.mode.toLowerCase() !== modeLower) continue;
    if (!String(t.ticker || "").toUpperCase().startsWith(sPrefix)) continue;
    if (isClosedSide(t.side) || isSettlementSide(t.side)) continue;
    if (String(t.status || "").toLowerCase() === "canceled") continue;
    const ms = Date.parse(t.created_at);
    if (!Number.isFinite(ms)) continue;
    if (getLocalDateInfo(new Date(ms)).dayKey === todayKey) {
      cnt++;
    }
  }
  return cnt;
}

function posKey(userId: number, mode: string, ticker: string): string {
  return `${Number(userId)}::${mode}::${ticker}`;
}

export function getOpenPositions(mode: string, userId = 1): Record<string, OpenPosition> {
  const uid = Number(userId);
  const out: Record<string, OpenPosition> = {};
  for (const p of positionsMap.values()) {
    if (p.user_id === uid && p.mode === mode) {
      const item: OpenPosition = {
        side: p.side,
        entry_cents: p.entry_cents,
        contracts: p.contracts,
        trail_armed: Boolean(p.trail_armed),
        be_armed: Boolean(p.be_armed),
        external: Boolean(p.external),
        is_endgame: Boolean(p.is_endgame),
        runner_100c: Boolean(p.runner_100c),
        scale_out_50: Boolean(p.scale_out_50),
        entry_is_maker: Boolean(p.entry_is_maker),
      };
      if (p.tp_order_id) item.tp_order_id = p.tp_order_id;
      if (p.close_time) item.close_time = p.close_time;
      if (p.tp_price && p.tp_price > 0) item.tp_price = p.tp_price;
      if (p.tp_cents !== undefined) item.tp_cents = p.tp_cents;
      if (p.sl_cents !== undefined) item.sl_cents = p.sl_cents;
      if (p._tp_order_contracts !== undefined) item._tp_order_contracts = p._tp_order_contracts;
      if (p._scale_out_initial_contracts !== undefined) {
        item._scale_out_initial_contracts = p._scale_out_initial_contracts;
      }
      if (p._external_tp_attempted) item._external_tp_attempted = true;
      if (p._endgame_addon_done) item._endgame_addon_done = true;
      if (p._elastic_tp_expanded) item._elastic_tp_expanded = true;
      out[p.ticker] = item;
    }
  }
  return out;
}

export function savePosition(
  mode: string,
  ticker: string,
  side: "yes" | "no",
  entryCents: number,
  contracts: number,
  opts: {
    user_id?: number;
    close_time?: string;
    tp_order_id?: string;
    tp_price?: number;
    tp_cents?: number;
    sl_cents?: number;
    trail_armed?: boolean;
    be_armed?: boolean;
    is_external?: boolean;
    is_endgame?: boolean;
    runner_100c?: boolean;
    scale_out_50?: boolean;
    entry_is_maker?: boolean;
    tp_order_contracts?: number;
    scale_out_initial_contracts?: number;
    external_tp_attempted?: boolean;
    endgame_addon_done?: boolean;
    elastic_tp_expanded?: boolean;
  } = {}
): void {
  const uid = Number(opts.user_id ?? 1);
  const key = posKey(uid, mode, ticker);
  const prev = positionsMap.get(key);
  const nextTpOrderId = opts.tp_order_id !== undefined ? opts.tp_order_id : prev?.tp_order_id || "";
  const nextTpPrice = opts.tp_price !== undefined ? opts.tp_price : prev?.tp_price || 0;
  const nextPos = {
    user_id: uid,
    mode,
    ticker,
    side,
    entry_cents: Math.trunc(entryCents),
    contracts: Math.trunc(contracts),
    updated_at: prev?.updated_at || new Date().toISOString(),
    ...(opts.close_time ? { close_time: opts.close_time } : prev?.close_time ? { close_time: prev.close_time } : {}),
    tp_order_id: nextTpOrderId,
    tp_price: nextTpPrice,
    tp_cents: opts.tp_cents !== undefined ? Math.trunc(opts.tp_cents) : prev?.tp_cents,
    sl_cents: opts.sl_cents !== undefined ? Math.trunc(opts.sl_cents) : prev?.sl_cents,
    trail_armed: opts.trail_armed !== undefined ? Boolean(opts.trail_armed) : Boolean(prev?.trail_armed),
    be_armed: opts.be_armed !== undefined ? Boolean(opts.be_armed) : Boolean(prev?.be_armed),
    external: opts.is_external !== undefined ? Boolean(opts.is_external) : Boolean(prev?.external),
    is_endgame: opts.is_endgame !== undefined ? Boolean(opts.is_endgame) : Boolean(prev?.is_endgame),
    runner_100c: opts.runner_100c !== undefined ? Boolean(opts.runner_100c) : Boolean(prev?.runner_100c),
    scale_out_50: opts.scale_out_50 !== undefined ? Boolean(opts.scale_out_50) : Boolean(prev?.scale_out_50),
    entry_is_maker: opts.entry_is_maker !== undefined ? Boolean(opts.entry_is_maker) : Boolean(prev?.entry_is_maker),
    ...(opts.tp_order_contracts !== undefined
      ? { _tp_order_contracts: Math.trunc(opts.tp_order_contracts) }
      : prev?._tp_order_contracts !== undefined && nextTpOrderId
      ? { _tp_order_contracts: prev._tp_order_contracts }
      : {}),
    ...(opts.scale_out_initial_contracts !== undefined
      ? { _scale_out_initial_contracts: Math.trunc(opts.scale_out_initial_contracts) }
      : prev?._scale_out_initial_contracts !== undefined
      ? { _scale_out_initial_contracts: prev._scale_out_initial_contracts }
      : {}),
    ...(opts.external_tp_attempted !== undefined
      ? { _external_tp_attempted: Boolean(opts.external_tp_attempted) }
      : prev?._external_tp_attempted
      ? { _external_tp_attempted: true }
      : {}),
    ...(opts.endgame_addon_done !== undefined
      ? { _endgame_addon_done: Boolean(opts.endgame_addon_done) }
      : prev?._endgame_addon_done
      ? { _endgame_addon_done: true }
      : {}),
    ...(opts.elastic_tp_expanded !== undefined
      ? { _elastic_tp_expanded: Boolean(opts.elastic_tp_expanded) }
      : prev?._elastic_tp_expanded
      ? { _elastic_tp_expanded: true }
      : {}),
  };
  if (prev && JSON.stringify(prev) === JSON.stringify(nextPos)) {
    return;
  }
  nextPos.updated_at = new Date().toISOString();
  positionsMap.set(key, nextPos);
  persistScheduleCount++;
  schedulePersist(true);
}

export function deletePosition(mode: string, ticker: string, userId = 1): void {
  if (positionsMap.delete(posKey(Number(userId), mode, ticker))) {
    persistScheduleCount++;
    schedulePersist(true);
  }
}

export function clearLogs(userId = 1): void {
  const uid = Number(userId);
  for (let i = logsList.length - 1; i >= 0; i--) {
    if (logsList[i].user_id === uid) logsList.splice(i, 1);
  }
  schedulePersist(false);
}

export function clearTrades(userId = 1, mode?: string): void {
  const uid = Number(userId);
  const modeLower = mode ? mode.toLowerCase() : null;
  for (let i = tradesList.length - 1; i >= 0; i--) {
    const t = tradesList[i];
    if (t.user_id === uid && (!modeLower || t.mode.toLowerCase() === modeLower)) {
      tradesList.splice(i, 1);
    }
  }
  saveConfig({ settlements_since_ts: new Date().toISOString() }, uid);
}

export function savePushSubscription(endpoint: string, p256dh: string, auth: string, userId = 1): void {
  pushSubsMap.set(endpoint, {
    endpoint,
    user_id: Number(userId),
    p256dh,
    auth,
    created_at: new Date().toISOString(),
  });
  schedulePersist(false);
}

export function deletePushSubscription(endpoint: string): void {
  pushSubsMap.delete(endpoint);
  schedulePersist(false);
}

export function getPushSubscriptions(userId = 1): PushSubscriptionRecord[] {
  const uid = Number(userId);
  return Array.from(pushSubsMap.values()).filter((s) => s.user_id === uid);
}

export function getVapidPublicKey(): string {
  const envPub = (process.env.VAPID_PUBLIC_KEY || "").trim();
  if (envPub && (process.env.VAPID_PRIVATE_KEY_JWK || "").trim()) {
    return envPub;
  }
  return getOrCreateVapidKeys(getPersistFilePath()).publicKey;
}

export async function dispatchUserWebPush(
  userId: number,
  title: string,
  body: string,
  url = "/"
): Promise<{ sent: number; removed: number }> {
  if (isTestRuntime()) return { sent: 0, removed: 0 };
  const subs = getPushSubscriptions(userId);
  if (!subs.length) return { sent: 0, removed: 0 };
  const vapid = getOrCreateVapidKeys(getPersistFilePath());
  let sent = 0;
  let removed = 0;
  const results = await Promise.allSettled(
    subs.map((s) => sendWebPushMessage({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, { title, body, url }, vapid))
  );
  results.forEach((r, idx) => {
    if (r.status === "fulfilled") {
      if (r.value.ok) sent++;
      else if (r.value.expired) {
        deletePushSubscription(subs[idx].endpoint);
        removed++;
      }
    }
  });
  return { sent, removed };
}

export function sendSystemPushAlert(title: string, body: string, userId = 1): void {
  dispatchUserWebPush(userId, title, body, "/").catch(() => {});
  const { botToken: tgToken, chatId: tgChat } = resolveDecryptedTelegramConfig(userId);
  if (tgToken && tgChat && !isTestRuntime()) {
    sendTelegramMessage({
      botToken: tgToken,
      chatId: tgChat,
      htmlText: `<b>${title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</b>\n${body.replace(/&/g, "&amp;").replace(/</g, "&lt;")}`,
      withButtons: true,
    }).catch(() => {});
  }
}

export function getTradeByIdForUser(tradeId: number, userId = 1): TradeRecord | null {
  const uid = Number(userId);
  const tid = Math.trunc(Number(tradeId));
  for (let i = tradesList.length - 1; i >= 0; i--) {
    const t = tradesList[i];
    if (t.id === tid && t.user_id === uid) {
      return { ...t };
    }
  }
  return null;
}

export function getTradesByTickerForUser(ticker: string, userId = 1, mode?: string): TradeRecord[] {
  const uid = Number(userId);
  const tk = String(ticker || "").trim().toUpperCase();
  const modeLower = mode ? mode.toLowerCase() : null;
  const out: TradeRecord[] = [];
  for (const t of tradesList) {
    if (t.user_id === uid && String(t.ticker || "").trim().toUpperCase() === tk) {
      if (!modeLower || t.mode.toLowerCase() === modeLower) {
        out.push({ ...t });
      }
    }
  }
  out.sort((a, b) => Date.parse(a.created_at || "") - Date.parse(b.created_at || ""));
  return out;
}

export function getPersistedGeminiQuotaState(): GeminiQuotaPersistentState {
  loadDbFromDisk();
  const { dayKey } = getLocalDateInfo();
  const monthKey = dayKey.slice(0, 7);
  let mutated = false;
  if (geminiQuotaState.day_key !== dayKey) {
    geminiQuotaState.day_key = dayKey;
    geminiQuotaState.requests_today = 0;
    geminiQuotaState.cache_hits_today = 0;
    geminiQuotaState.tokens_today = 0;
    geminiQuotaState.estimated_cost_today_usd = 0;
    if (geminiQuotaState.exhaustion_kind === "daily_quota") {
      geminiQuotaState.exhausted = false;
      geminiQuotaState.exhaustion_kind = null;
    }
    mutated = true;
  }
  if (geminiQuotaState.month_key !== monthKey) {
    geminiQuotaState.month_key = monthKey;
    geminiQuotaState.requests_month = 0;
    geminiQuotaState.tokens_month = 0;
    geminiQuotaState.estimated_cost_month_usd = 0;
    if (geminiQuotaState.exhaustion_kind === "monthly_spend_cap" || geminiQuotaState.exhaustion_kind === "budget_cap") {
      geminiQuotaState.exhausted = false;
      geminiQuotaState.exhaustion_kind = null;
    }
    mutated = true;
  }
  if (mutated) schedulePersist(false);
  return { ...geminiQuotaState };
}

export function savePersistedGeminiQuotaState(patch: Partial<GeminiQuotaPersistentState>): GeminiQuotaPersistentState {
  const cur = getPersistedGeminiQuotaState();
  geminiQuotaState = {
    ...cur,
    ...patch,
  };
  schedulePersist(false);
  return { ...geminiQuotaState };
}

export async function notifyAdminsCriticalAlert(params: {
  title: string;
  body: string;
  shortBody?: string;
  tags?: string;
  priority?: "3" | "4" | "5";
  url?: string;
}): Promise<{ admins_notified: number; ntfy_sent: number; web_push_sent: number; topics: string[] }> {
  const admins = Array.from(usersMap.values()).filter((u) => u.role === "admin" && Number(u.is_active || 0) === 1);
  const targets = admins.length > 0 ? admins : [{ id: 1, email: "admin" } as any];
  let ntfySent = 0;
  let webPushSent = 0;
  const topicsUsed: string[] = [];

  await Promise.allSettled(
    targets.map(async (adm) => {
      logEvent("WARN", `${params.title}: ${params.shortBody || params.body.replace(/\n+/g, " · ")}`, adm.id);
      if (!isTestRuntime()) {
        try {
          const wp = await dispatchUserWebPush(
            adm.id,
            params.title,
            params.shortBody || params.body,
            params.url || "/admin"
          );
          webPushSent += wp.sent;
        } catch {}
      }
      const topic = resolveNtfyTopic(adm.id);
      if (topic && !topicsUsed.includes(topic)) {
        topicsUsed.push(topic);
        if (!isTestRuntime()) {
          try {
            const r = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
              method: "POST",
              headers: {
                Title: params.title,
                Tags: params.tags || "rotating_light,warning",
                Priority: params.priority || "5",
              },
              body: params.body,
              signal: AbortSignal.timeout(4500),
            });
            r.body?.cancel().catch(() => {});
            if (r.ok) ntfySent++;
          } catch {}
        }
      }
    })
  );

  return {
    admins_notified: targets.length,
    ntfy_sent: ntfySent,
    web_push_sent: webPushSent,
    topics: topicsUsed,
  };
}

function extractPnlUsd(row: TradeRecord): number {
  const val = Number(row.pnl_usd || 0);
  if (val !== 0) return val;
  const m = String(row.reason || "").match(/PnL[^+-]*([+-]?\d+(?:\.\d+)?)\s*USD/i);
  return m ? Number(m[1]) : 0;
}

function isClosedSide(side: string): boolean {
  const s = String(side || "").toUpperCase();
  return (
    s.includes("(TP") ||
    s.includes("(SL)") ||
    s.includes("(THETA") ||
    s.includes("(TIME_STOP") ||
    s.includes("(HARVEST") ||
    s.includes("(BE)") ||
    s.includes("(TRAIL)") ||
    s.includes("(CLOSE") ||
    s.includes("(SELL)") ||
    s.includes("(SETTLE")
  );
}

export function getTodayClosedTradePnlsChronological(mode: string, userId = 1): number[] {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  const { dayKey } = getLocalDateInfo();
  const seenCloseKeys = new Set<string>();
  const matched: Array<{ tsMs: number; id: number; pnl: number }> = [];
  for (const r of tradesList) {
    if (
      r.user_id === uid &&
      r.mode.toLowerCase() === modeLower &&
      isSameLocalDay(r.created_at, dayKey) &&
      isClosedSide(r.side)
    ) {
      const oid = String(r.order_id || "").trim().toLowerCase();
      const cid = String(r.client_order_id || "").trim().toLowerCase();
      const dedupKey = oid ? `oid:${oid}` : cid ? `cid:${cid}` : "";
      if (dedupKey) {
        if (seenCloseKeys.has(dedupKey)) continue;
        seenCloseKeys.add(dedupKey);
      }
      matched.push({
        tsMs: Date.parse(r.created_at) || 0,
        id: r.id,
        pnl: extractPnlUsd(r),
      });
    }
  }
  matched.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.id - b.id));
  return matched.map((m) => m.pnl);
}

export function getTodayRealizedPnl(mode: string, userId = 1): number {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  const { dayKey } = getLocalDateInfo();
  const seenCloseKeys = new Set<string>();
  let sum = 0;
  for (const r of tradesList) {
    if (
      r.user_id === uid &&
      r.mode.toLowerCase() === modeLower &&
      isSameLocalDay(r.created_at, dayKey) &&
      isClosedSide(r.side)
    ) {
      const oid = String(r.order_id || "").trim().toLowerCase();
      const cid = String(r.client_order_id || "").trim().toLowerCase();
      const dedupKey = oid ? `oid:${oid}` : cid ? `cid:${cid}` : "";
      if (dedupKey) {
        if (seenCloseKeys.has(dedupKey)) continue;
        seenCloseKeys.add(dedupKey);
      }
      sum += extractPnlUsd(r);
    }
  }
  return Number(sum.toFixed(2));
}

export function hasSettlementRecorded(mode: string, ticker: string, userId = 1): boolean {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  return tradesList.some(
    (r) =>
      r.user_id === uid &&
      r.mode.toLowerCase() === modeLower &&
      r.ticker === ticker &&
      r.side.toUpperCase().includes("(SETTLE")
  );
}

export function hasTradeRefRecorded(mode: string, refId: string, userId = 1): boolean {
  const clean = String(refId || "").trim().toLowerCase();
  if (!clean) return false;
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  return tradesList.some((r) => {
    if (r.user_id !== uid || r.mode.toLowerCase() !== modeLower) return false;
    if (String(r.client_order_id || "").trim().toLowerCase() === clean) return true;
    if (String(r.order_id || "").trim().toLowerCase() === clean) return true;
    if (Array.isArray(r.fill_ids) && r.fill_ids.some((fid) => String(fid || "").trim().toLowerCase() === clean)) {
      return true;
    }
    return false;
  });
}

export function getTickerClosedPnl(mode: string, ticker: string, userId = 1): number {
  const uid = Number(userId);
  const modeLower = mode.toLowerCase();
  let sum = 0;
  for (const r of tradesList) {
    if (r.user_id !== uid || r.mode.toLowerCase() !== modeLower || r.ticker !== ticker) continue;
    const s = r.side.toUpperCase();
    if (
      !s.includes("(SETTLE") &&
      (s.includes("(TP") ||
        s.includes("(SL)") ||
        s.includes("(THETA") ||
        s.includes("(HARVEST") ||
        s.includes("(BE)") ||
        s.includes("(TRAIL)") ||
        s.includes("(CLOSE") ||
        s.includes("(SELL)"))
    ) {
      sum += extractPnlUsd(r);
    }
  }
  return Number(sum.toFixed(2));
}

export function getAllTradesForCsv(mode: string, limit = 2000, userId = 1): TradeRecord[] {
  return getRecentTrades(limit, userId, mode);
}

export function getAllTradesSnapshot(mode: string, userId = 1): TradeRecord[] {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();
  return tradesList.filter(
    (r) => r.user_id === uid && String(r.mode || "").toLowerCase() === modeLower
  );
}

export function getAnalyticsSummary(mode: string, userId = 1) {
  return buildAnalyticsSummary(tradesList, mode, Number(userId));
}

// ================= AUDIT & USER MANAGEMENT =================

export function recordAudit(
  actorId: number | null,
  actorEmail: string,
  action: string,
  target = "",
  details = "",
  ipAddress = ""
): void {
  auditLogsList.push({
    id: nextAuditId++,
    created_at: new Date().toISOString(),
    actor_id: actorId,
    actor_email: (actorEmail || "sistema").trim(),
    action: action.toUpperCase().trim(),
    target: String(target || ""),
    details: String(details || ""),
    ip_address: String(ipAddress || ""),
  });
  if (auditLogsList.length > 2000) {
    auditLogsList.splice(0, auditLogsList.length - 2000);
  }
  schedulePersist(false);
}

export function getAuditLogs(limit = 150, search = ""): AuditLogRecord[] {
  const q = (search || "").trim().toLowerCase();
  const out: AuditLogRecord[] = [];
  for (let i = auditLogsList.length - 1; i >= 0 && out.length < limit; i--) {
    const a = auditLogsList[i];
    if (q) {
      const hay = `${a.actor_email} ${a.action} ${a.target} ${a.details} ${a.ip_address}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push({ ...a });
  }
  return out;
}

export function resetUserPassword(userId: number, newPassword: string): boolean {
  if (!newPassword || newPassword.trim().length < 8) return false;
  const u = usersMap.get(Number(userId));
  if (!u) return false;
  u.password_hash = hashPassword(newPassword.trim());
  schedulePersist(true, true);
  return true;
}

export function deleteUserCompletely(userId: number): boolean {
  const uid = Number(userId);
  const u = usersMap.get(uid);
  if (!u || u.role === "admin") return false;
  for (const [k, p] of positionsMap.entries()) {
    if (p.user_id === uid) positionsMap.delete(k);
  }
  for (let i = tradesList.length - 1; i >= 0; i--) {
    if (tradesList[i].user_id === uid) tradesList.splice(i, 1);
  }
  for (let i = logsList.length - 1; i >= 0; i--) {
    if (logsList[i].user_id === uid) logsList.splice(i, 1);
  }
  for (const [k, s] of pushSubsMap.entries()) {
    if (s.user_id === uid) pushSubsMap.delete(k);
  }
  for (let i = customPresetsList.length - 1; i >= 0; i--) {
    if (customPresetsList[i].user_id === uid) customPresetsList.splice(i, 1);
  }
  configsMap.delete(uid);
  hydratedConfigCache.delete(uid);
  coinbaseConfigsMap.delete(uid);
  hydratedCoinbaseConfigCache.delete(uid);
  portfolioSupervisorStatesMap.delete(uid);
  coinbaseEquitySnapshotsMap.delete(uid);
  for (const [k, p] of coinbasePositionsMap.entries()) {
    if (p.user_id === uid) coinbasePositionsMap.delete(k);
  }
  for (let i = coinbaseTradesList.length - 1; i >= 0; i--) {
    if (coinbaseTradesList[i].user_id === uid) coinbaseTradesList.splice(i, 1);
  }
  usersMap.delete(uid);
  schedulePersist(true, true);
  return true;
}

// ================= CUSTOM USER PRESETS =================

const PRESET_SAFE_KEYS: ReadonlyArray<keyof BotConfig> = [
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
  "blocked_hours_by_series",
  "weekend_auto_schedule",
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

function sanitizePresetSettings(input: Partial<BotConfig>): Partial<BotConfig> {
  const clean: Partial<BotConfig> = {};
  for (const key of PRESET_SAFE_KEYS) {
    if (input[key] !== undefined) {
      (clean as any)[key] = input[key];
    }
  }
  return clean;
}

export function listCustomPresets(userId = 1): CustomPresetRecord[] {
  const uid = Number(userId);
  return customPresetsList
    .filter((p) => p.user_id === uid)
    .sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0))
    .map((p) => ({ ...p, settings: { ...p.settings } }));
}

export function getCustomPresetById(id: number, userId = 1): CustomPresetRecord | null {
  const uid = Number(userId);
  const pid = Math.trunc(Number(id));
  const found = customPresetsList.find((p) => p.id === pid && p.user_id === uid);
  return found ? { ...found, settings: { ...found.settings } } : null;
}

export function saveCustomPreset(
  userId: number,
  name: string,
  description: string,
  settings: Partial<BotConfig>
): CustomPresetRecord {
  const uid = Number(userId);
  const cleanName = String(name || "").trim().slice(0, 48);
  const cleanDesc = String(description || "").trim().slice(0, 140);
  const safeSettings = sanitizePresetSettings(settings);
  const nowIso = new Date().toISOString();

  const existing = customPresetsList.find(
    (p) => p.user_id === uid && p.name.toLowerCase() === cleanName.toLowerCase()
  );
  if (existing) {
    existing.name = cleanName;
    existing.description = cleanDesc;
    existing.settings = { ...existing.settings, ...safeSettings };
    existing.updated_at = nowIso;
    schedulePersist(true);
    return { ...existing, settings: { ...existing.settings } };
  }

  const record: CustomPresetRecord = {
    id: nextCustomPresetId++,
    user_id: uid,
    name: cleanName,
    description: cleanDesc,
    created_at: nowIso,
    updated_at: nowIso,
    settings: safeSettings,
  };
  customPresetsList.push(record);
  schedulePersist(true);
  return { ...record, settings: { ...record.settings } };
}

export function deleteCustomPreset(id: number, userId = 1): boolean {
  const uid = Number(userId);
  const pid = Math.trunc(Number(id));
  const idx = customPresetsList.findIndex((p) => p.id === pid && p.user_id === uid);
  if (idx < 0) return false;
  customPresetsList.splice(idx, 1);
  schedulePersist(true);
  return true;
}

// ================= ADMIN-ONLY WEB & API FORENSIC TELEMETRY =================

export function recordTelemetryEvent(params: {
  source: TelemetrySource;
  level?: TelemetryLevel;
  user_id?: number | null;
  user_email?: string;
  action: string;
  target?: string;
  ok?: boolean;
  status_code?: number | null;
  latency_ms?: number | null;
  summary: string;
  input?: any;
  result?: any;
  error_raw?: string | null;
  context?: Record<string, any> | null;
  created_at?: string;
}): TelemetryEventRecord {
  const okVal = params.ok !== undefined ? Boolean(params.ok) : true;
  const lvl: TelemetryLevel = params.level || (okVal ? "ACTION" : "ERROR");
  const uid =
    params.user_id !== undefined && params.user_id !== null && Number.isFinite(Number(params.user_id))
      ? Math.trunc(Number(params.user_id))
      : null;
  const email =
    params.user_email ||
    (uid !== null ? usersMap.get(uid)?.email || `user#${uid}` : "anonymous");

  const entry: TelemetryEventRecord = {
    id: nextTelemetryId++,
    created_at: params.created_at || new Date().toISOString(),
    source: params.source,
    level: lvl,
    user_id: uid,
    user_email: String(email).slice(0, 120),
    action: sanitizeTelemetryString(String(params.action || "UNKNOWN"), 140),
    target: sanitizeTelemetryString(String(params.target || ""), 140),
    ok: okVal,
    status_code:
      params.status_code !== undefined && params.status_code !== null && Number.isFinite(Number(params.status_code))
        ? Math.trunc(Number(params.status_code))
        : null,
    latency_ms:
      params.latency_ms !== undefined && params.latency_ms !== null && Number.isFinite(Number(params.latency_ms))
        ? Math.max(0, Math.round(Number(params.latency_ms)))
        : null,
    summary: sanitizeTelemetryString(String(params.summary || ""), 600),
    ...(params.input !== undefined ? { input: sanitizeTelemetryPayload(params.input) } : {}),
    ...(params.result !== undefined ? { result: sanitizeTelemetryPayload(params.result) } : {}),
    ...(params.error_raw ? { error_raw: sanitizeTelemetryString(String(params.error_raw), 2400) } : {}),
    ...(params.context ? { context: sanitizeTelemetryPayload(params.context) } : {}),
  };

  telemetryList.push(entry);
  if (telemetryList.length > MAX_TELEMETRY_EVENTS) {
    telemetryList.splice(0, telemetryList.length - MAX_TELEMETRY_EVENTS);
  }
  schedulePersistSlow();
  return entry;
}

export function queryTelemetryEvents(filter: TelemetryQueryFilter = {}): TelemetryEventRecord[] {
  return filterTelemetryRecords(telemetryList, filter);
}

export function getAllTelemetryEvents(): ReadonlyArray<TelemetryEventRecord> {
  return telemetryList;
}

export function getTelemetryStats() {
  return computeTelemetryStats(telemetryList);
}

export function clearTelemetryEvents(): number {
  const removed = telemetryList.length;
  telemetryList.length = 0;
  schedulePersist(true);
  return removed;
}

// ================= FREE LOCAL ML DATASET & GLOBAL MODEL =================

export function recordMlDatasetSnapshot(input: {
  ticker: string;
  series_ticker: string;
  phase_bucket: MlPhaseBucket;
  close_time?: string | null;
  round_id?: string;
  captured_at?: string;
  target_price: number;
  yes_is_above: boolean;
  spot_price: number;
  features: number[];
  model_probs: MlModelProbsSnapshot;
  bot_decision?: string;
  decision_evaluation?: MlDecisionEvaluation | null;
  seconds_left?: number | null;
  quotes?: MlQuoteSnapshot;
  last_price_cents?: number | null;
  quote_source?: string | null;
  spread_cents?: number | null;
  executable_price_cents?: number | null;
  executable_yes_cents?: number | null;
  executable_no_cents?: number | null;
  top_yes_bid_depth?: number | null;
  top_yes_ask_depth?: number | null;
  top_no_bid_depth?: number | null;
  top_no_ask_depth?: number | null;
  recent_trade_flow?: number | null;
  fair_yes_cents?: number | null;
  fair_no_cents?: number | null;
  net_ev_yes_cents?: number | null;
  net_ev_no_cents?: number | null;
  day_volatility_pct?: number | null;
  day_volatility_sample_minutes?: number | null;
  regime?: string | null;
}): { inserted: boolean; record: MlDatasetRecord } {
  const tk = String(input.ticker || "").trim().toUpperCase();
  const series = String(input.series_ticker || "").trim().toUpperCase();
  const roundId = String(input.round_id || tk).trim().toUpperCase();
  const parsedCapturedMs = Date.parse(String(input.captured_at || ""));
  const capturedAt =
    Number.isFinite(parsedCapturedMs) ? new Date(parsedCapturedMs).toISOString() : new Date().toISOString();
  const capturedMs = Date.parse(capturedAt);
  const quoteValidation = validateMlQuotes({
    yes_bid: input.quotes?.yes_bid ?? null,
    yes_ask: input.quotes?.yes_ask ?? null,
    no_bid: input.quotes?.no_bid ?? null,
    no_ask: input.quotes?.no_ask ?? null,
    last_price_cents: input.last_price_cents ?? input.quotes?.last_price_cents ?? null,
    quote_source: input.quote_source ?? null,
  });

  const roundIndex = ensureMlRoundIndex();
  const roundEntry = roundIndex.get(roundId);
  let existingIndex = -1;
  if (roundEntry) {
    if (input.phase_bucket === "late") existingIndex = roundEntry.lastLateIdx;
    else if (input.phase_bucket === "early") existingIndex = roundEntry.earlyIdx;
    else existingIndex = roundEntry.midIdx;
  }
  const existing =
    existingIndex >= 0 && existingIndex < mlDatasetList.length ? mlDatasetList[existingIndex] : undefined;

  let upgradeExistingInvalid = false;
  if (existing) {
    if (input.phase_bucket !== "late") {
      // Do not freeze an invalid early/mid snapshot if a later tick in the same phase
      // brings valid quotes: upgrade the existing row in place instead of sticking forever.
      if (isMlSnapshotPriceInvalid(existing) && quoteValidation.price_valid) {
        upgradeExistingInvalid = true;
      } else {
        return { inserted: false, record: existing };
      }
    } else if (
      capturedMs <= Date.parse(existing.captured_at) ||
      capturedMs - Date.parse(existing.captured_at) < ML_LATE_SNAPSHOT_INTERVAL_MS
    ) {
      return { inserted: false, record: existing };
    }
  }

  const calendar = getMlChicagoCalendar(capturedMs);
  // Round identity: derive close/round-start from close_time, else from
  // captured_at + seconds_left, else from the close time embedded in the
  // ticker; when nothing reconstructs it the record is explicitly marked
  // round_start_unknown instead of silently leaving round_started_at empty.
  const roundStart = resolveMlRoundStart({
    ticker: tk,
    captured_at: capturedAt,
    close_time: input.close_time ?? null,
    seconds_left: input.seconds_left ?? null,
  });
  const datasetFeatures = [...input.features];
  if (datasetFeatures.length >= 14) {
    datasetFeatures[2] = quoteValidation.yes_mid_prob ?? 0;
    datasetFeatures[3] = computeMlBookSpreadFeatureCents(quoteValidation);
    datasetFeatures[13] = calendar.is_weekend ? 1 : 0;
  }
  const roundSequence =
    upgradeExistingInvalid && existing?.round_sequence
      ? existing.round_sequence
      : (roundEntry?.maxSeq || 0) + 1;
  const record: MlDatasetRecord = {
    id: upgradeExistingInvalid && existing ? existing.id : nextMlSnapshotId++,
    ticker: tk,
    series_ticker: series,
    round_id: roundId,
    round_sequence: roundSequence,
    round_started_at: roundStart.round_started_at,
    round_start_unknown: roundStart.round_start_unknown,
    captured_at: capturedAt,
    close_time: roundStart.close_time,
    phase_bucket: input.phase_bucket,
    target_price: Number(input.target_price),
    yes_is_above: Boolean(input.yes_is_above),
    spot_price: Number(input.spot_price),
    spot_strike_distance: Number.isFinite(Number(input.spot_price)) && Number.isFinite(Number(input.target_price))
      ? Number(input.spot_price) - Number(input.target_price)
      : null,
    features: datasetFeatures,
    model_probs: { ...input.model_probs },
    bot_decision: String(input.bot_decision || "wait").slice(0, 16),
    decision_evaluation: input.decision_evaluation ? { ...input.decision_evaluation } : null,
    seconds_left: input.seconds_left ?? null,
    yes_bid: quoteValidation.yes_bid,
    yes_ask: quoteValidation.yes_ask,
    no_bid: quoteValidation.no_bid,
    no_ask: quoteValidation.no_ask,
    last_price_cents: quoteValidation.last_price_cents ?? null,
    yes_ask_implied_prob: quoteValidation.yes_ask === null ? null : quoteValidation.yes_ask / 100,
    no_ask_implied_prob: quoteValidation.no_ask === null ? null : quoteValidation.no_ask / 100,
    yes_mid_prob: quoteValidation.yes_mid_prob,
    no_mid_prob: quoteValidation.no_mid_prob,
    yes_spread_cents: quoteValidation.yes_spread_cents,
    no_spread_cents: quoteValidation.no_spread_cents,
    spread_cents: input.spread_cents ?? null,
    executable_price_cents: input.executable_price_cents ?? null,
    executable_yes_cents: input.executable_yes_cents ?? quoteValidation.yes_ask,
    executable_no_cents: input.executable_no_cents ?? quoteValidation.no_ask,
    top_yes_bid_depth: input.top_yes_bid_depth ?? null,
    top_yes_ask_depth: input.top_yes_ask_depth ?? null,
    top_no_bid_depth: input.top_no_bid_depth ?? null,
    top_no_ask_depth: input.top_no_ask_depth ?? null,
    recent_trade_flow: input.recent_trade_flow ?? null,
    fair_yes_cents: input.fair_yes_cents ?? null,
    fair_no_cents: input.fair_no_cents ?? null,
    net_ev_yes_cents: input.net_ev_yes_cents ?? null,
    net_ev_no_cents: input.net_ev_no_cents ?? null,
    day_of_week: calendar.day_of_week,
    chicago_session: getMlChicagoSession(calendar.hour),
    day_volatility_pct: input.day_volatility_pct ?? null,
    day_volatility_sample_minutes: input.day_volatility_sample_minutes ?? null,
    regime: input.regime ?? null,
    book_state: quoteValidation.book_state,
    quotes_imputed: quoteValidation.quotes_imputed,
    imputation_source: quoteValidation.imputation_source,
    price_valid: quoteValidation.price_valid,
    invalid_reason: quoteValidation.invalid_reason,
    quote_source: input.quote_source ?? null,
    linked_trade_ids: upgradeExistingInvalid && existing?.linked_trade_ids ? [...existing.linked_trade_ids] : [],
    execution_events: upgradeExistingInvalid && existing?.execution_events ? [...existing.execution_events] : [],
    outcome_yes: upgradeExistingInvalid && existing ? existing.outcome_yes : null,
    resolved_at: upgradeExistingInvalid && existing ? existing.resolved_at : null,
    resolution_source: upgradeExistingInvalid && existing ? existing.resolution_source : null,
  };

  if (upgradeExistingInvalid && existing && existingIndex >= 0) {
    updateMlHourlyQualityCount(existing, -1);
    mlDatasetList[existingIndex] = record;
    updateMlHourlyQualityCount(record, 1);
    markMlDatasetMutated(false);
  } else {
    const newIndex = mlDatasetList.length;
    mlDatasetList.push(record);
    if (mlDatasetList.length > ML_MAX_DATASET_RECORDS) {
      const removed = mlDatasetList.splice(0, mlDatasetList.length - ML_MAX_DATASET_RECORDS);
      for (const oldRecord of removed) updateMlHourlyQualityCount(oldRecord, -1);
      // Indices shifted after splice; rebuild round index lazily on next lookup.
      markMlDatasetMutated(true);
    } else {
      let entry = roundEntry;
      if (!entry) {
        entry = { earlyIdx: -1, midIdx: -1, lastLateIdx: -1, maxSeq: 0 };
        roundIndex.set(roundId, entry);
      }
      if (input.phase_bucket === "early" && entry.earlyIdx === -1) entry.earlyIdx = newIndex;
      else if (input.phase_bucket === "mid" && entry.midIdx === -1) entry.midIdx = newIndex;
      else if (input.phase_bucket === "late") entry.lastLateIdx = newIndex;
      if (roundSequence > entry.maxSeq) entry.maxSeq = roundSequence;
      markMlDatasetMutated(false);
    }
    updateMlHourlyQualityCount(record, 1);
  }
  if (!record.price_valid) {
    const hourKey = getMlSnapshotHourKey(record);
    const hourlyCounts = getMlHourlyQualityCount(hourKey);
    const invalidPct = hourlyCounts ? (hourlyCounts.invalid / hourlyCounts.total) * 100 : 0;
    if (hourlyCounts && hourlyCounts.total >= 5 && invalidPct > 5 && !mlInvalidPriceErrorLoggedByHour.has(hourKey)) {
      mlInvalidPriceErrorLoggedByHour.add(hourKey);
      if (mlInvalidPriceErrorLoggedByHour.size > 500) {
        const oldestHour = mlInvalidPriceErrorLoggedByHour.values().next().value;
        if (oldestHour) mlInvalidPriceErrorLoggedByHour.delete(oldestHour);
      }
      logEvent(
        "ERROR",
        `ML dataset: ${Number(invalidPct.toFixed(2))}% de precios inválidos en ${hourKey} (${hourlyCounts.invalid}/${hourlyCounts.total}); supera el límite de 5%.`,
        1
      );
    }
  }
  scheduleMlDatasetPersist();
  return { inserted: true, record };
}

export function updateMlDatasetDecision(
  ticker: string,
  decision: string,
  blockingFilter: string | null
): boolean {
  const tk = String(ticker || "").trim().toUpperCase();
  let latest: MlDatasetRecord | null = null;
  for (const record of mlDatasetList) {
    if (
      record.ticker === tk &&
      (!latest || Date.parse(record.captured_at) > Date.parse(latest.captured_at))
    ) {
      latest = record;
    }
  }
  if (!latest) return false;

  const normalizedDecision = String(decision || "wait").slice(0, 16);
  latest.bot_decision = normalizedDecision;
  if (latest.decision_evaluation) {
    latest.decision_evaluation.decision = normalizedDecision;
    latest.decision_evaluation.blocking_filter = blockingFilter;
    latest.decision_evaluation.blocking_filter_category =
      classifyMlBlockingFilter(blockingFilter, latest.decision_evaluation.ml_filter_blocked);
  }
  markMlDatasetMutated(false);
  scheduleMlDatasetPersist();
  return true;
}

export function recordMlExecutionEvent(input: {
  ticker: string;
  snapshot_id?: number;
  trade_id?: number;
  occurred_at?: string;
  outcome: MlExecutionEvent["outcome"];
  side: string;
  requested_contracts: number;
  requested_price_cents?: number | null;
  filled_contracts: number;
  average_fill_price_cents?: number | null;
  order_id?: string | null;
  client_order_id?: string | null;
  fee_usd?: number | null;
  fee_source?: "exchange" | "fee_schedule_estimate" | null;
  pnl_usd?: number | null;
}): number | null {
  const ticker = String(input.ticker || "").trim().toUpperCase();
  const occurredAt = input.occurred_at || new Date().toISOString();
  const occurredMs = Date.parse(occurredAt);
  const record = input.snapshot_id !== undefined
    ? mlDatasetList.find((r) => r.id === input.snapshot_id && r.ticker === ticker)
    : mlDatasetList
        .filter((r) => r.ticker === ticker && Date.parse(r.captured_at) <= occurredMs)
        .sort((a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at))[0];
  if (!record || occurredMs - Date.parse(record.captured_at) > 15 * 60_000) return null;
  if (Date.parse(record.captured_at) > occurredMs) return null;
  const filledContracts = Math.max(0, Math.trunc(input.filled_contracts || 0));
  if (input.outcome === "filled" && filledContracts <= 0) {
    throw new Error("Cannot record a filled ML execution without exchange-confirmed contracts.");
  }
  if (input.outcome !== "filled" && filledContracts > 0) {
    throw new Error("Only a filled ML execution may contain exchange-confirmed filled contracts.");
  }
  const event: MlExecutionEvent = {
    snapshot_id: record.id,
    round_id: record.round_id || record.ticker,
    ...(input.trade_id !== undefined ? { trade_id: input.trade_id } : {}),
    occurred_at: occurredAt,
    outcome: input.outcome,
    side: String(input.side || "").slice(0, 16),
    requested_contracts: Math.max(0, Math.trunc(input.requested_contracts || 0)),
    requested_price_cents:
      input.requested_price_cents != null && Number.isFinite(input.requested_price_cents)
        ? input.requested_price_cents
        : null,
    filled_contracts: filledContracts,
    average_fill_price_cents:
      input.average_fill_price_cents != null && Number.isFinite(input.average_fill_price_cents)
        ? input.average_fill_price_cents
        : null,
    order_id: String(input.order_id || "").trim() || null,
    client_order_id: String(input.client_order_id || "").trim() || null,
    fee_usd: input.fee_usd != null && Number.isFinite(input.fee_usd) ? input.fee_usd : null,
    fee_source: input.fee_source ?? null,
    pnl_usd: input.pnl_usd != null && Number.isFinite(input.pnl_usd) ? input.pnl_usd : null,
  };
  record.execution_events ||= [];
  record.execution_events.push(event);
  record.execution_events = record.execution_events.slice(-20);
  if (input.trade_id !== undefined) {
    record.linked_trade_ids ||= [];
    if (!record.linked_trade_ids.includes(input.trade_id)) record.linked_trade_ids.push(input.trade_id);
    record.linked_trade_ids = record.linked_trade_ids.slice(-20);
  }
  markMlDatasetMutated(false);
  scheduleMlDatasetPersist();
  return record.id;
}

export function resolveMlDatasetOutcome(
  ticker: string,
  outcomeYes: 0 | 1,
  source: MlResolutionSource
): number {
  const tk = String(ticker || "").trim().toUpperCase();
  if (!tk) return 0;
  const nowIso = new Date().toISOString();
  let updated = 0;
  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    if (r.ticker === tk && r.outcome_yes === null) {
      const closeMs = r.close_time ? Date.parse(r.close_time) : NaN;
      if (Number.isFinite(closeMs) && Date.now() < closeMs) continue;
      r.outcome_yes = outcomeYes;
      r.resolved_at = nowIso;
      r.resolution_source = source;
      r.execution_events ||= [];
      r.execution_events.push({
        snapshot_id: r.id,
        round_id: r.round_id || r.ticker,
        occurred_at: nowIso,
        outcome: "settled",
        side: outcomeYes === 1 ? "market_yes" : "market_no",
        requested_contracts: 0,
        requested_price_cents: null,
        filled_contracts: 0,
        average_fill_price_cents: null,
        order_id: null,
        client_order_id: null,
        fee_usd: null,
        fee_source: null,
        pnl_usd: null,
        resolution_source: source,
      });
      r.execution_events = r.execution_events.slice(-20);
      updated++;
    }
  }
  if (updated > 0) {
    markMlDatasetMutated(false);
    scheduleMlDatasetPersist();
  }
  resolveHoldToSettlementOutcomeForAllUsers(tk, outcomeYes, {
    settledAt: nowIso,
    resolutionSource: source,
  });
  return updated;
}

export interface PendingMlTickerInfo {
  ticker: string;
  series_ticker: string;
  close_time: string | null;
  target_price: number;
  yes_is_above: boolean;
  captured_at: string;
}

export function markMlDatasetTickerUnresolvable(
  ticker: string,
  source: MlResolutionSource = "kalshi_not_found"
): number {
  const tk = String(ticker || "").trim().toUpperCase();
  if (!tk) return 0;
  const nowIso = new Date().toISOString();
  let updated = 0;
  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    if (r.ticker === tk && r.outcome_yes === null && r.resolution_source !== source) {
      r.resolution_source = source;
      r.resolved_at = nowIso;
      updated++;
    }
  }
  if (updated > 0) {
    markMlDatasetMutated(false);
    scheduleMlDatasetPersist();
  }
  return updated;
}

export function getPendingMlDatasetTickers(limit = 40): PendingMlTickerInfo[] {
  // Oldest-first: the previous newest-first order starved the oldest tickers
  // (the backfill only ever probed the newest 20, so >6h-old pendings never
  // got a settlement check). Keep each ticker's OLDEST pending record so the
  // returned list is ordered by true pending age.
  const seen = new Map<string, PendingMlTickerInfo>();
  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    if (r.outcome_yes !== null || r.resolution_source === "kalshi_not_found") continue;
    if (!seen.has(r.ticker)) {
      seen.set(r.ticker, {
        ticker: r.ticker,
        series_ticker: r.series_ticker,
        close_time: r.close_time,
        target_price: r.target_price,
        yes_is_above: r.yes_is_above,
        captured_at: r.captured_at,
      });
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at))
    .slice(0, Math.max(0, Math.trunc(limit)));
}

/**
/**
 * Backfills round_started_at on records stored before the collector derived it
 * (the 1,561 rows with a null round_start in the 2026-11-30 quality report).
 * Reconstructs from captured_at + seconds_left, or from the ticker's embedded
 * close time; rows where nothing reconstructs it are marked
 * round_start_unknown=true explicitly. Pure list version, so legacy rows can
 * be repaired and unit-tested without going through recordMlDatasetSnapshot.
 */
export function repairMlRoundStartsInRecords(records: MlDatasetRecord[]): {
  examined: number;
  repaired: number;
  marked_unknown: number;
  remaining_missing: number;
} {
  let examined = 0;
  let repaired = 0;
  let markedUnknown = 0;
  for (const r of records) {
    if (r.round_started_at || r.round_start_unknown) continue;
    examined++;
    const resolved = resolveMlRoundStart({
      ticker: r.ticker,
      captured_at: r.captured_at,
      close_time: r.close_time,
      seconds_left: r.seconds_left ?? null,
    });
    if (resolved.round_started_at) {
      r.round_started_at = resolved.round_started_at;
      r.close_time = resolved.close_time;
      repaired++;
    } else {
      r.round_start_unknown = true;
      markedUnknown++;
    }
  }
  const remainingMissing = records.filter((r) => !r.round_started_at && !r.round_start_unknown).length;
  return { examined, repaired, marked_unknown: markedUnknown, remaining_missing: remainingMissing };
}

export function repairMlDatasetRoundStarts(): {
  examined: number;
  repaired: number;
  marked_unknown: number;
  remaining_missing: number;
} {
  const result = repairMlRoundStartsInRecords(mlDatasetList);
  if (result.examined > 0) {
    markMlDatasetMutated(false);
    scheduleMlDatasetPersist();
  }
  return result;
}

/** Zero-clone read-only view for streaming CSV exports and in-process ML training. */
export function getMlDatasetRecordsReadonly(): readonly MlDatasetRecord[] {
  return mlDatasetList;
}

export function getMlDatasetRecords(limit?: number): MlDatasetRecord[] {
  const slice =
    typeof limit === "number" && limit > 0 && mlDatasetList.length > limit
      ? mlDatasetList.slice(-limit)
      : mlDatasetList;
  return slice.map((r) => ({
    ...r,
    features: [...r.features],
    model_probs: { ...r.model_probs },
    linked_trade_ids: [...(r.linked_trade_ids || [])],
    execution_events: (r.execution_events || []).map((event) => ({ ...event })),
    decision_evaluation: r.decision_evaluation ? { ...r.decision_evaluation } : null,
  }));
}

export function getMlDatasetQualityReport(nowMs?: number): MlQualityReport {
  if (nowMs !== undefined) {
    return buildMlQualityReport(mlDatasetList, nowMs);
  }
  const now = Date.now();
  if (
    mlQualityReportCache &&
    mlQualityReportCache.version === mlDatasetVersion &&
    now - mlQualityReportCache.cachedAtMs < ML_QUALITY_REPORT_CACHE_TTL_MS
  ) {
    return mlQualityReportCache.report;
  }
  const report = buildMlQualityReport(mlDatasetList, now);
  mlQualityReportCache = { version: mlDatasetVersion, cachedAtMs: now, report };
  return report;
}

export function getMlDatasetStats(): MlDatasetStats {
  let labeled = 0;
  let pending = 0;
  let yesCount = 0;
  const tickers = new Set<string>();
  const seriesCounts: Record<string, number> = {};
  let lastCapturedAt: string | null = null;
  let lastResolvedAt: string | null = null;

  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    tickers.add(r.ticker);
    seriesCounts[r.series_ticker] = (seriesCounts[r.series_ticker] || 0) + 1;
    if (!lastCapturedAt || r.captured_at > lastCapturedAt) lastCapturedAt = r.captured_at;
    if (r.outcome_yes === 0 || r.outcome_yes === 1) {
      labeled++;
      if (r.outcome_yes === 1) yesCount++;
      if (r.resolved_at && (!lastResolvedAt || r.resolved_at > lastResolvedAt)) {
        lastResolvedAt = r.resolved_at;
      }
    } else {
      pending++;
    }
  }

  return {
    total_snapshots: mlDatasetList.length,
    labeled_snapshots: labeled,
    pending_snapshots: pending,
    unique_tickers: tickers.size,
    labeled_yes_rate: labeled > 0 ? Number((yesCount / labeled).toFixed(4)) : null,
    series_counts: seriesCounts,
    min_samples_to_train: ML_MIN_SAMPLES_TO_TRAIN,
    recommended_samples: ML_RECOMMENDED_SAMPLES,
    ready_to_train: labeled >= ML_MIN_SAMPLES_TO_TRAIN,
    last_captured_at: lastCapturedAt,
    last_resolved_at: lastResolvedAt,
  };
}

export function clearMlDataset(): number {
  const removed = mlDatasetList.length;
  mlDatasetList.length = 0;
  mlHourlyQualityCounts = null;
  markMlDatasetMutated(true);
  mlInvalidPriceErrorLoggedByHour.clear();
  // Flush the (now empty) dataset file immediately: otherwise a restart
  // would resurrect the old dataset from the separate file.
  flushMlDatasetToDisk();
  schedulePersist(true);
  return removed;
}

export function loadBundledGlobalMlModelIfMissing(): boolean {
  if (globalMlModel || globalMlModelDisabledByAdmin) return false;
  try {
    const candidatePath = path.join(process.cwd(), "public", "kalshi-ml-model-btc-eth-15m.json");
    if (!fs.existsSync(candidatePath)) return false;
    const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
    const validated = validateLocalMlModelArtifact(parsed);
    if (!validated.ok || !validated.artifact) return false;
    globalMlModel = validated.artifact;
    return true;
  } catch {
    return false;
  }
}

export function pruneLegacyInvalidMlRecords(): number {
  if (mlDatasetList.length === 0) return 0;
  const allowedSeries = new Set(["KXBTC15M", "KXETH15M"]);
  const seenHistoricalPhaseKeys = new Set<string>();
  const kept: MlDatasetRecord[] = [];
  let changed = 0;

  for (let i = 0; i < mlDatasetList.length; i++) {
    const r = mlDatasetList[i];
    const sUp = String(r.series_ticker || "").trim().toUpperCase();
    if (!allowedSeries.has(sUp)) {
      changed++;
      continue;
    }
    if (r.price_valid === false || r.quotes_imputed === true || r.book_state === "one_sided" || r.book_state === "empty") {
      changed++;
      continue;
    }
    const isHist =
      r.quote_source === "historical_bootstrap" ||
      (r.bot_decision === "WAIT" && Boolean(r.resolved_at) && r.resolved_at === r.close_time);
    if (isHist) {
      const pk = `${String(r.round_id || r.ticker).toUpperCase()}:${r.phase_bucket}`;
      if (seenHistoricalPhaseKeys.has(pk)) {
        changed++;
        continue;
      }
      seenHistoricalPhaseKeys.add(pk);
      if (r.quote_source !== "historical_bootstrap") {
        r.quote_source = "historical_bootstrap";
        changed++;
      }
    }
    kept.push(r);
  }

  if (changed > 0) {
    mlDatasetList.length = 0;
    mlDatasetList.push(...kept);
    mlHourlyQualityCounts = null;
    markMlDatasetMutated(true);
    scheduleMlDatasetPersist();
  }
  return changed;
}

export function mergeHistoricalMlRecords(
  incoming: ReadonlyArray<MlDatasetRecord>,
  opts: { prioritizeIncoming?: boolean } = {}
): { inserted: number; skipped: number; total: number } {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return { inserted: 0, skipped: 0, total: mlDatasetList.length };
  }
  const keyOf = (r: MlDatasetRecord): string =>
    `${String(r.round_id || r.ticker).toUpperCase()}:${r.phase_bucket}`;

  if (opts.prioritizeIncoming) {
    // Keep ALL freshly downloaded clean historical records + newest clean non-overlapping live BTC/ETH records up to ML_MAX_DATASET_RECORDS
    const incomingClean = incoming.slice(-ML_MAX_DATASET_RECORDS);
    const incomingKeys = new Set<string>(incomingClean.map(keyOf));
    const roomForExisting = Math.max(0, ML_MAX_DATASET_RECORDS - incomingClean.length);
    const preservedExisting: MlDatasetRecord[] = [];
    if (roomForExisting > 0) {
      for (let i = mlDatasetList.length - 1; i >= 0 && preservedExisting.length < roomForExisting; i--) {
        const ex = mlDatasetList[i];
        const sUp = String(ex.series_ticker || "").trim().toUpperCase();
        if (sUp !== "KXBTC15M" && sUp !== "KXETH15M") continue;
        if (ex.price_valid === false || ex.quotes_imputed === true || ex.book_state === "one_sided" || ex.book_state === "empty") {
          continue;
        }
        const k = keyOf(ex);
        if (!incomingKeys.has(k)) {
          incomingKeys.add(k);
          preservedExisting.push(ex);
        }
      }
      preservedExisting.reverse();
    }
    const merged: MlDatasetRecord[] = [
      ...preservedExisting,
      ...incomingClean.map((rec) => ({
        ...rec,
        id: nextMlSnapshotId++,
        features: [...rec.features],
        model_probs: { ...rec.model_probs },
      })),
    ];
    merged.sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
    mlDatasetList.length = 0;
    mlDatasetList.push(...merged.slice(-ML_MAX_DATASET_RECORDS));
    mlHourlyQualityCounts = null;
    markMlDatasetMutated(true);
    scheduleMlDatasetPersist();
    return { inserted: incomingClean.length, skipped: 0, total: mlDatasetList.length };
  }

  const existingKeys = new Set<string>();
  for (let i = 0; i < mlDatasetList.length; i++) {
    existingKeys.add(keyOf(mlDatasetList[i]));
  }
  let inserted = 0;
  let skipped = 0;
  for (let i = 0; i < incoming.length; i++) {
    const rec = incoming[i];
    const key = keyOf(rec);
    if (existingKeys.has(key)) {
      skipped++;
      continue;
    }
    existingKeys.add(key);
    mlDatasetList.push({
      ...rec,
      id: nextMlSnapshotId++,
      features: [...rec.features],
      model_probs: { ...rec.model_probs },
    });
    inserted++;
  }
  if (inserted > 0) {
    mlDatasetList.sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
    if (mlDatasetList.length > ML_MAX_DATASET_RECORDS) {
      mlDatasetList.splice(0, mlDatasetList.length - ML_MAX_DATASET_RECORDS);
    }
    mlHourlyQualityCounts = null;
    markMlDatasetMutated(true);
    scheduleMlDatasetPersist();
  }
  return { inserted, skipped, total: mlDatasetList.length };
}

export function getGlobalMlModel(): LocalMlModelArtifact | null {
  return globalMlModel;
}

export function setGlobalMlModel(model: LocalMlModelArtifact | null): MlPublicModelSummary | null {
  globalMlModel = model;
  globalMlModelDisabledByAdmin = model === null;
  schedulePersist(true);
  return summarizeLocalMlModel(globalMlModel);
}

export function getPublicMlModelSummary(): MlPublicModelSummary | null {
  return summarizeLocalMlModel(globalMlModel);
}

function botRiskStateKey(userId: number, mode: string): string {
  return `${Number(userId)}:${String(mode || "demo").toLowerCase()}`;
}

export function getBotRuntimeRiskState(userId: number, mode: string): BotRuntimeRiskState | null {
  const rec = botRiskStatesMap.get(botRiskStateKey(userId, mode));
  if (!rec) return null;
  return {
    ...rec,
    peak_today_pnl_by_day: { ...(rec.peak_today_pnl_by_day || {}) },
    recent_global_sl_timestamps: [...(rec.recent_global_sl_timestamps || [])],
    series_sl_pause_until: { ...(rec.series_sl_pause_until || {}) },
    series_sl_streak: { ...(rec.series_sl_streak || {}) },
    last_round_outcome_by_ticker: { ...(rec.last_round_outcome_by_ticker || {}) },
  };
}

export function saveBotRuntimeRiskState(
  userId: number,
  mode: string,
  state: Omit<BotRuntimeRiskState, "updated_at">
): void {
  const key = botRiskStateKey(userId, mode);
  const next: BotRuntimeRiskState = {
    ...state,
    peak_today_pnl_by_day: { ...(state.peak_today_pnl_by_day || {}) },
    recent_global_sl_timestamps: [...(state.recent_global_sl_timestamps || [])].slice(-20),
    series_sl_pause_until: { ...(state.series_sl_pause_until || {}) },
    series_sl_streak: { ...(state.series_sl_streak || {}) },
    last_round_outcome_by_ticker: { ...(state.last_round_outcome_by_ticker || {}) },
    updated_at: new Date().toISOString(),
  };
  botRiskStatesMap.set(key, next);
  schedulePersist(true);
}

export function isSessionSigRevoked(sig: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!sig) return false;
  const exp = revokedSessionsMap.get(sig);
  if (exp === undefined) return false;
  if (exp <= nowSec) {
    revokedSessionsMap.delete(sig);
    return false;
  }
  return true;
}

export function recordRevokedSessionSig(sig: string, expSec: number): void {
  if (!sig || !Number.isFinite(expSec)) return;
  const nowSec = Math.floor(Date.now() / 1000);
  if (expSec <= nowSec) return;
  revokedSessionsMap.set(sig, Math.floor(expSec));
  if (revokedSessionsMap.size > 5000) {
    pruneExpiredRevokedSessions(nowSec);
    if (revokedSessionsMap.size > 5000) {
      const oldest = revokedSessionsMap.keys().next().value;
      if (oldest !== undefined) revokedSessionsMap.delete(oldest);
    }
  }
  schedulePersist(true);
}

export function pruneExpiredRevokedSessions(nowSec = Math.floor(Date.now() / 1000)): number {
  let removed = 0;
  for (const [sig, exp] of revokedSessionsMap.entries()) {
    if (exp <= nowSec) {
      revokedSessionsMap.delete(sig);
      removed++;
    }
  }
  if (removed > 0) schedulePersist(false);
  return removed;
}

// ============================================================================
// COINBASE MULTI-BOT ENCRYPTED CONFIG, TRADES, SNAPSHOTS & ORDER INTENTS CRUD
// ============================================================================

export interface CoinbasePaperProgress {
  paper_days_completed: number;
  paper_days_calendar: number;
  paper_days_running: number;
  paper_accumulated_sec: number;
  min_paper_days_before_live: number;
  paper_started_at: string | null;
}

/**
 * Single source of truth for Coinbase PAPER progress across UI overview,
 * `/api/coinbase/mode`, and `/api/coinbase/start`.
 *
 * Uses a mode-independent calculation so switching between `paper` and `live`
 * never drops the reported days abruptly and never double-counts running time
 * on top of calendar time:
 *   - `paper_days_calendar`: wall-clock days elapsed since `paper_started_at`.
 *   - `paper_days_running`: accumulated days with the Coinbase engine running.
 *   - `paper_days_completed`: max(calendar, running) rounded to 2 decimals.
 */
export function computeCoinbasePaperProgress(
  cfg: Pick<CoinbaseUserConfig, "paper_started_at" | "paper_accumulated_sec" | "min_paper_days_before_live">,
  nowMs = Date.now()
): CoinbasePaperProgress {
  const startedMs = cfg.paper_started_at ? Date.parse(cfg.paper_started_at) : NaN;
  const calendarSec = Number.isFinite(startedMs) ? Math.max(0, (nowMs - startedMs) / 1000) : 0;
  const runningSec = Math.max(0, Number(cfg.paper_accumulated_sec) || 0);
  const effectiveSec = Math.max(calendarSec, runningSec);
  return {
    paper_days_completed: Number((effectiveSec / 86_400).toFixed(2)),
    paper_days_calendar: Number((calendarSec / 86_400).toFixed(2)),
    paper_days_running: Number((runningSec / 86_400).toFixed(2)),
    paper_accumulated_sec: runningSec,
    min_paper_days_before_live: Math.max(0, Number(cfg.min_paper_days_before_live ?? 7)),
    paper_started_at: cfg.paper_started_at || null,
  };
}

export function listCoinbaseConfigUserIds(): number[] {
  return Array.from(coinbaseConfigsMap.keys()).sort((a, b) => a - b);
}

function applyCoinbaseV2192OverlaysMigration(stored: CoinbaseUserConfig): boolean {
  if (stored.v2192_overlays_enforced === true) return false;
  const hydratedRules = sanitizeCoinbaseStrategyRules(
    stored.strategy_rules,
    DEFAULT_COINBASE_STRATEGY_RULES
  );
  if (typeof stored.s2_allow_short === "boolean") {
    hydratedRules.s2.allowShort = stored.s2_allow_short;
  }
  const qo = hydratedRules.quantOverlays || { ...DEFAULT_COINBASE_STRATEGY_RULES.quantOverlays! };
  hydratedRules.quantOverlays = {
    ...qo,
    volTargetEnabled: true,
    targetAnnualVolPct: qo.targetAnnualVolPct || 45,
    volMinScale: qo.volMinScale || 0.35,
    fundingGuardEnabled: true,
    fundingThrottleHourlyRate: qo.fundingThrottleHourlyRate || 0.0001,
    fundingBlockHourlyRate: qo.fundingBlockHourlyRate || 0.0002,
    fundingMaxSkewTicks: qo.fundingMaxSkewTicks || 2,
    drawdownThrottleEnabled: true,
    drawdownSoftTriggerFraction: qo.drawdownSoftTriggerFraction || 0.5,
    drawdownThrottleScale: qo.drawdownThrottleScale || 0.5,
  };
  if (
    (hydratedRules.s1.netBreakEvenTriggerR === 1.5 && hydratedRules.s1.trailActivationR === 1.5) ||
    hydratedRules.s1.trailActivationR <= hydratedRules.s1.netBreakEvenTriggerR
  ) {
    hydratedRules.s1.netBreakEvenTriggerR = 1.25;
    hydratedRules.s1.trailActivationR = 1.55;
    hydratedRules.s1.trailAtrMult = 2.2;
    hydratedRules.s1.maxProfitCapR = 2.6;
    hydratedRules.s1.enablePartialTp = false;
  }
  if (hydratedRules.s2.maxEffectiveLeverage > 1.2) {
    hydratedRules.s2.maxEffectiveLeverage = 1.2;
  }
  stored.strategy_rules = cloneCoinbaseStrategyRules(hydratedRules);
  stored.s2_allow_short = hydratedRules.s2.allowShort;
  stored.v2191_coinbase_repair_applied = true;
  stored.v2192_overlays_enforced = true;
  stored.updated_at = new Date().toISOString();
  hydratedCoinbaseConfigCache.delete(Number(stored.user_id));
  return true;
}

function reconcileLoadedCoinbaseState(): boolean {
  let mutated = false;
  for (const [uid, stored] of coinbaseConfigsMap.entries()) {
    if (applyCoinbaseV2192OverlaysMigration(stored)) {
      mutated = true;
    }
    const resetIso = stored.paper_baseline_reset_at;
    const resetMs = resetIso ? Date.parse(resetIso) : NaN;
    if (Number.isFinite(resetMs)) {
      const snaps = coinbaseEquitySnapshotsMap.get(uid);
      if (snaps && snaps.length > 0) {
        for (let i = 0; i < snaps.length; i++) {
          const s = snaps[i];
          if (s.mode === "paper" && !s.archived) {
            const snapMs = Date.parse(s.ts_iso);
            if (!Number.isFinite(snapMs) || snapMs < resetMs) {
              snaps[i] = { ...s, archived: true };
              mutated = true;
            }
          }
        }
      }
      for (let i = 0; i < coinbaseTradesList.length; i++) {
        const tr = coinbaseTradesList[i];
        if (tr.user_id === uid && tr.mode === "paper" && !tr.archived) {
          const trMs = Date.parse(tr.closed_at || tr.created_at);
          if (Number.isFinite(trMs) && trMs < resetMs) {
            coinbaseTradesList[i] = {
              ...tr,
              archived: true,
              archived_at: tr.archived_at || resetIso || new Date().toISOString(),
              archive_reason: tr.archive_reason || "pre_paper_baseline_reset",
            };
            mutated = true;
          }
        }
      }
    }
  }
  return mutated;
}

function getPaperBaselineResetMs(userId: number): number {
  const stored = coinbaseConfigsMap.get(Math.trunc(userId));
  const iso = stored?.paper_baseline_reset_at;
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

export function getCoinbaseConfig(userId: number): CoinbaseUserConfig {
  const uid = Math.trunc(Number(userId));
  let stored = coinbaseConfigsMap.get(uid);
  const cached = hydratedCoinbaseConfigCache.get(uid);
  if (
    cached &&
    stored &&
    cached.updated_at === stored.updated_at &&
    stored.v2192_overlays_enforced === true
  ) {
    return {
      ...cached,
      strategy_rules: cloneCoinbaseStrategyRules(cached.strategy_rules),
    };
  }

  if (!stored) {
    stored = {
      user_id: uid,
      ...DEFAULT_COINBASE_USER_CONFIG,
      strategy_rules: cloneCoinbaseStrategyRules(DEFAULT_COINBASE_STRATEGY_RULES),
      paper_started_at: new Date().toISOString(),
      v2191_coinbase_repair_applied: true,
      v2192_overlays_enforced: true,
      updated_at: new Date().toISOString(),
    };
    coinbaseConfigsMap.set(uid, stored);
  } else if (applyCoinbaseV2192OverlaysMigration(stored)) {
    schedulePersist(true, true);
  }

  const hydratedRules = sanitizeCoinbaseStrategyRules(
    stored.strategy_rules,
    DEFAULT_COINBASE_STRATEGY_RULES
  );
  if (typeof stored.s2_allow_short === "boolean") {
    hydratedRules.s2.allowShort = stored.s2_allow_short;
  }

  const normalizedMode: "paper" | "live" = stored.mode === "live" ? "live" : "paper";
  const hydrated: CoinbaseUserConfig = {
    ...DEFAULT_COINBASE_USER_CONFIG,
    ...stored,
    user_id: uid,
    mode: normalizedMode,
    strategy_rules: hydratedRules,
    s1_btc_enabled: stored.s1_btc_enabled !== false,
    s1_eth_enabled: stored.s1_eth_enabled !== false,
    s1_sol_enabled: stored.s1_sol_enabled !== false,
    s2_allow_short: hydratedRules.s2.allowShort,
    v2191_coinbase_repair_applied: true,
    v2192_overlays_enforced: true,
    cdp_key_name: decryptSecret(stored.cdp_key_name || ""),
    cdp_private_key_pem: decryptSecret(stored.cdp_private_key_pem || ""),
  };
  hydratedCoinbaseConfigCache.set(uid, hydrated);
  return {
    ...hydrated,
    strategy_rules: cloneCoinbaseStrategyRules(hydrated.strategy_rules),
  };
}

/**
 * Write-only HTTP sanitizer: NEVER returns `cdp_key_name` or `cdp_private_key_pem`!
 * Exposes only `has_credentials` and `masked_key_name`.
 */
export function getCoinbaseConfigForClient(userId: number): Omit<
  CoinbaseUserConfig,
  "cdp_key_name" | "cdp_private_key_pem"
> & {
  has_credentials: boolean;
  masked_key_name: string;
  paper_days_completed: number;
  paper_days_calendar: number;
  paper_days_running: number;
} {
  const cfg = getCoinbaseConfig(userId);
  const hasCreds = Boolean(cfg.cdp_key_name.trim() && cfg.cdp_private_key_pem.trim());
  const masked = hasCreds ? maskCdpKeyName(cfg.cdp_key_name) : "";
  const paper = computeCoinbasePaperProgress(cfg);

  const { cdp_key_name: _k, cdp_private_key_pem: _p, ...publicRest } = cfg;
  void _k;
  void _p;

  return {
    ...publicRest,
    has_credentials: hasCreds,
    masked_key_name: masked,
    paper_days_completed: paper.paper_days_completed,
    paper_days_calendar: paper.paper_days_calendar,
    paper_days_running: paper.paper_days_running,
  };
}

export function saveCoinbaseConfig(
  userId: number,
  patch: Partial<Omit<CoinbaseUserConfig, "user_id">>,
  options?: { durableSync?: boolean }
): CoinbaseUserConfig {
  const uid = Math.trunc(Number(userId));
  const current = getCoinbaseConfig(uid);
  const nextRules = patch.strategy_rules
    ? sanitizeCoinbaseStrategyRules(patch.strategy_rules, current.strategy_rules)
    : cloneCoinbaseStrategyRules(current.strategy_rules);

  if (typeof patch.s2_allow_short === "boolean" && !patch.strategy_rules) {
    nextRules.s2.allowShort = patch.s2_allow_short;
  }

  const mergedPlain: CoinbaseUserConfig = {
    ...current,
    ...patch,
    user_id: uid,
    strategy_rules: nextRules,
    s2_allow_short: nextRules.s2.allowShort,
    updated_at: new Date().toISOString(),
  };

  const encryptedRecord: CoinbaseUserConfig = {
    ...mergedPlain,
    strategy_rules: cloneCoinbaseStrategyRules(nextRules),
    cdp_key_name: mergedPlain.cdp_key_name ? encryptSecret(mergedPlain.cdp_key_name.trim()) : "",
    cdp_private_key_pem: mergedPlain.cdp_private_key_pem
      ? encryptSecret(mergedPlain.cdp_private_key_pem.trim())
      : "",
  };

  coinbaseConfigsMap.set(uid, encryptedRecord);
  hydratedCoinbaseConfigCache.set(uid, mergedPlain);
  schedulePersist(true, Boolean(options?.durableSync));
  return {
    ...mergedPlain,
    strategy_rules: cloneCoinbaseStrategyRules(nextRules),
  };
}

export function clearCoinbaseCredentials(userId: number): void {
  saveCoinbaseConfig(
    userId,
    {
      mode: "paper",
      cdp_key_name: "",
      cdp_private_key_pem: "",
      cdp_permissions_verified: false,
      cdp_can_transfer_blocked: false,
    },
    { durableSync: true }
  );
}

function coinbasePosKey(userId: number, mode: "paper" | "live", productId: string): string {
  return `${Math.trunc(userId)}:${mode}:${productId}`;
}

export function getCoinbaseOpenPositions(
  userId: number,
  mode?: "paper" | "live"
): CoinbasePersistedPosition[] {
  const uid = Math.trunc(userId);
  const out: CoinbasePersistedPosition[] = [];
  for (const pos of coinbasePositionsMap.values()) {
    if (pos.user_id !== uid) continue;
    if (mode && pos.mode !== mode) continue;
    if (pos.contracts > 0) out.push({ ...pos });
  }
  return out;
}

export function saveCoinbasePosition(pos: CoinbasePersistedPosition): void {
  const key = coinbasePosKey(pos.user_id, pos.mode, pos.product_id);
  coinbasePositionsMap.set(key, {
    ...pos,
    updated_at: new Date().toISOString(),
  });
  schedulePersist(true);
}

export function deleteCoinbasePosition(userId: number, mode: "paper" | "live", productId: string): void {
  const key = coinbasePosKey(userId, mode, productId);
  if (coinbasePositionsMap.delete(key)) {
    schedulePersist(true);
  }
}

export function recordCoinbaseTradesBatch(
  trades: ReadonlyArray<Omit<CoinbaseTradeRecord, "id">>
): CoinbaseTradeRecord[] {
  if (!trades || trades.length === 0) return [];
  const inserted: CoinbaseTradeRecord[] = [];
  for (const tr of trades) {
    const rec: CoinbaseTradeRecord = {
      ...tr,
      id: nextCoinbaseTradeId++,
    };
    coinbaseTradesList.push(rec);
    inserted.push(rec);
  }
  if (coinbaseTradesList.length > MAX_COINBASE_TRADES) {
    coinbaseTradesList.splice(0, coinbaseTradesList.length - MAX_COINBASE_TRADES);
  }
  schedulePersist(false);
  return inserted;
}

export function getCoinbaseTrades(
  userId: number,
  mode?: "paper" | "live",
  limit = 100,
  opts?: { includeArchived?: boolean }
): CoinbaseTradeRecord[] {
  const uid = Math.trunc(userId);
  const maxItems = Math.max(1, Math.min(1000, Math.trunc(limit)));
  const includeArchived = Boolean(opts?.includeArchived);
  const paperResetMs = includeArchived ? NaN : getPaperBaselineResetMs(uid);
  const out: CoinbaseTradeRecord[] = [];
  for (let i = coinbaseTradesList.length - 1; i >= 0; i--) {
    const tr = coinbaseTradesList[i];
    if (tr.user_id !== uid) continue;
    if (mode && tr.mode !== mode) continue;
    if (!includeArchived && tr.archived) continue;
    if (!includeArchived && tr.mode === "paper" && Number.isFinite(paperResetMs)) {
      const trMs = Date.parse(tr.closed_at || tr.created_at);
      if (Number.isFinite(trMs) && trMs < paperResetMs) continue;
    }
    out.push({ ...tr });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function getArchivedCoinbaseTrades(
  userId: number,
  mode?: "paper" | "live",
  limit = 200
): CoinbaseTradeRecord[] {
  const uid = Math.trunc(userId);
  const maxItems = Math.max(1, Math.min(500, Math.trunc(limit)));
  const out: CoinbaseTradeRecord[] = [];
  for (let i = coinbaseTradesList.length - 1; i >= 0; i--) {
    const tr = coinbaseTradesList[i];
    if (tr.user_id !== uid) continue;
    if (!tr.archived) continue;
    if (mode && tr.mode !== mode) continue;
    out.push({ ...tr });
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Non-destructively archives legacy distorted Paper trades (NEVER deletes rows)
 * so clean Paper baseline metrics (PF, Exp, Fees+Fund, Max DD) are not skewed by
 * pre-parity oversized runs (e.g. ~$37-$38 risk per trade against a $182.84 Paper base).
 */
export function archiveCoinbasePaperTrades(
  userId: number,
  opts?: {
    reason?: string;
    onlyOversized?: boolean;
    paperCryptoCapitalUsd?: number;
    maxRiskShareOfPaperCapital?: number;
  }
): { archivedCount: number; archivedSnapshotsCount: number; baselineId: string | null } {
  const uid = Math.trunc(userId);
  const onlyOversized = Boolean(opts?.onlyOversized);
  const reason = String(
    opts?.reason || (onlyOversized ? "legacy_oversized_paper_baseline_v2191" : "paper_baseline_reset")
  );
  const paperCap = Number(opts?.paperCryptoCapitalUsd);
  const maxRiskShare = Number(opts?.maxRiskShareOfPaperCapital ?? 0.08);
  const nowIso = new Date().toISOString();
  const baselineId = `paper-base-${nowIso.slice(0, 19).replace(/[^0-9]/g, "")}`;

  const activePaperIndices: number[] = [];
  for (let i = 0; i < coinbaseTradesList.length; i++) {
    const tr = coinbaseTradesList[i];
    if (tr.user_id === uid && tr.mode === "paper" && !tr.archived) {
      activePaperIndices.push(i);
    }
  }
  if (activePaperIndices.length === 0) {
    // Even with 0 active paper trades, a manual baseline reset (!onlyOversized) MUST archive
    // any lingering unarchived paper equity snapshots so Drawdown/Curve stay strictly at 0!
    if (!onlyOversized) {
      let archivedSnapshotsCount = 0;
      const snaps = coinbaseEquitySnapshotsMap.get(uid);
      if (snaps && snaps.length > 0) {
        for (let i = 0; i < snaps.length; i++) {
          if (snaps[i].mode === "paper" && !snaps[i].archived) {
            snaps[i] = { ...snaps[i], archived: true, baseline_id: baselineId };
            archivedSnapshotsCount++;
          }
        }
      }
      if (archivedSnapshotsCount > 0) {
        saveCoinbaseConfig(uid, { paper_baseline_reset_at: nowIso }, { durableSync: true });
        schedulePersist(true, true);
        return { archivedCount: 0, archivedSnapshotsCount, baselineId };
      }
    }
    return { archivedCount: 0, archivedSnapshotsCount: 0, baselineId: null };
  }

  let shouldArchiveIndices = activePaperIndices;
  if (onlyOversized) {
    if (!Number.isFinite(paperCap) || paperCap <= 0) {
      return { archivedCount: 0, archivedSnapshotsCount: 0, baselineId: null };
    }
    // Threshold: implied 1R risk or single-trade PnL exceeding max(12 USD, 8% of Paper crypto capital)
    // e.g. on $182.84 Paper base, threshold is $14.63; legacy $37-$38 risk trades are >2.5x above!
    const riskAnomalyThresholdUsd = Math.max(12, paperCap * Math.max(0.04, maxRiskShare));
    const hasOversizedTrade = activePaperIndices.some((idx) => {
      const tr = coinbaseTradesList[idx];
      const absPnl = Math.abs(Number(tr.pnl_usd) || 0);
      const absR = Math.abs(Number(tr.realized_r) || 0);
      const impliedOneRUsd = absR >= 0.2 ? absPnl / absR : absPnl;
      return impliedOneRUsd > riskAnomalyThresholdUsd || absPnl > riskAnomalyThresholdUsd * 1.4;
    });
    if (!hasOversizedTrade) {
      return { archivedCount: 0, archivedSnapshotsCount: 0, baselineId: null };
    }
    shouldArchiveIndices = activePaperIndices;
  }

  for (const idx of shouldArchiveIndices) {
    const tr = coinbaseTradesList[idx];
    coinbaseTradesList[idx] = {
      ...tr,
      archived: true,
      archived_at: nowIso,
      archive_reason: reason,
      baseline_id: baselineId,
    };
  }

  let archivedSnapshotsCount = 0;
  const snaps = coinbaseEquitySnapshotsMap.get(uid);
  if (snaps && snaps.length > 0) {
    for (let i = 0; i < snaps.length; i++) {
      if (snaps[i].mode === "paper" && !snaps[i].archived) {
        snaps[i] = { ...snaps[i], archived: true, baseline_id: baselineId };
        archivedSnapshotsCount++;
      }
    }
  }

  saveCoinbaseConfig(uid, { paper_baseline_reset_at: nowIso }, { durableSync: true });
  schedulePersist(true);
  return {
    archivedCount: shouldArchiveIndices.length,
    archivedSnapshotsCount,
    baselineId,
  };
}

export function resetCoinbasePaperBaseline(
  userId: number,
  reason = "manual_paper_baseline_reset"
): { archivedCount: number; archivedSnapshotsCount: number; baselineId: string } {
  const res = archiveCoinbasePaperTrades(userId, { reason, onlyOversized: false });
  const nowIso = new Date().toISOString();
  const baselineId = res.baselineId || `paper-base-${nowIso.slice(0, 19).replace(/[^0-9]/g, "")}`;
  if (!res.baselineId) {
    saveCoinbaseConfig(userId, { paper_baseline_reset_at: nowIso }, { durableSync: true });
  }
  return {
    archivedCount: res.archivedCount,
    archivedSnapshotsCount: res.archivedSnapshotsCount,
    baselineId,
  };
}

export function getCoinbaseRealizedPnlSince(
  userId: number,
  mode: "paper" | "live",
  sinceEpochMs: number,
  system?: CoinbaseSubSystemOwner
): number {
  const uid = Math.trunc(userId);
  const paperResetMs = mode === "paper" ? getPaperBaselineResetMs(uid) : NaN;
  const effectiveSinceMs = Number.isFinite(paperResetMs)
    ? Math.max(sinceEpochMs, paperResetMs)
    : sinceEpochMs;
  let sum = 0;
  for (let i = coinbaseTradesList.length - 1; i >= 0; i--) {
    const tr = coinbaseTradesList[i];
    if (tr.user_id !== uid || tr.mode !== mode) continue;
    if (tr.archived) continue;
    if (system && tr.system !== system) continue;
    const ms = Date.parse(tr.closed_at || tr.created_at);
    if (Number.isFinite(ms) && ms >= effectiveSinceMs) {
      sum += Number(tr.pnl_usd) || 0;
    }
  }
  return Number(sum.toFixed(2));
}

/**
 * Batched equity snapshot persistence with automatic 2x downsampling of the older half
 * so history stays bounded (`<= 720` points per user) across multi-month 24/7 runs.
 */
export function appendCoinbaseEquitySnapshotsBatch(
  userId: number,
  snapshots: ReadonlyArray<CoinbaseEquitySnapshot>
): void {
  if (!snapshots || snapshots.length === 0) return;
  const uid = Math.trunc(userId);
  let arr = coinbaseEquitySnapshotsMap.get(uid);
  if (!arr) {
    arr = [];
    coinbaseEquitySnapshotsMap.set(uid, arr);
  }
  for (const s of snapshots) {
    arr.push({ ...s });
  }
  if (arr.length > MAX_COINBASE_EQUITY_SNAPSHOTS_PER_USER) {
    const half = Math.floor(arr.length / 2);
    const downsampledOlder = arr.slice(0, half).filter((_, idx) => idx % 2 === 0);
    const recentHalf = arr.slice(half);
    const combined = [...downsampledOlder, ...recentHalf];
    coinbaseEquitySnapshotsMap.set(
      uid,
      combined.slice(-MAX_COINBASE_EQUITY_SNAPSHOTS_PER_USER)
    );
  }
  schedulePersistSlow();
}

export function getCoinbaseEquitySnapshots(
  userId: number,
  opts?: { includeArchived?: boolean; sinceIso?: string | null }
): CoinbaseEquitySnapshot[] {
  const uid = Math.trunc(userId);
  const includeArchived = Boolean(opts?.includeArchived);
  const explicitSinceMs = opts?.sinceIso ? Date.parse(opts.sinceIso) : NaN;
  const paperResetMs = includeArchived
    ? NaN
    : Number.isFinite(explicitSinceMs)
      ? explicitSinceMs
      : getPaperBaselineResetMs(uid);
  const arr = coinbaseEquitySnapshotsMap.get(uid) || [];
  return arr
    .filter((s) => {
      if (includeArchived) return true;
      if (s.archived) return false;
      if (s.mode === "paper" && Number.isFinite(paperResetMs)) {
        const snapMs = Date.parse(s.ts_iso);
        if (!Number.isFinite(snapMs) || snapMs < paperResetMs) return false;
      }
      return true;
    })
    .map((s) => ({ ...s }));
}

export function saveCoinbaseOrderIntent(intent: CoinbaseOrderIntentRecord): void {
  if (!intent?.clientOrderId) return;
  if (
    coinbaseOrderIntentsMap.size >= MAX_COINBASE_ORDER_INTENTS &&
    !coinbaseOrderIntentsMap.has(intent.clientOrderId)
  ) {
    const oldest = coinbaseOrderIntentsMap.keys().next().value;
    if (oldest) coinbaseOrderIntentsMap.delete(oldest);
  }
  coinbaseOrderIntentsMap.set(intent.clientOrderId, { ...intent });
  schedulePersist(true);
}

export function getCoinbaseOrderIntent(clientOrderId: string): CoinbaseOrderIntentRecord | null {
  const rec = coinbaseOrderIntentsMap.get(String(clientOrderId || ""));
  return rec ? { ...rec } : null;
}

export function getPanicFadeShadowSignals(userId = 1): any[] {
  const uid = Math.trunc(Number(userId || 1));
  const arr = panicFadeShadowSignalsMap.get(uid) || [];
  return arr.map((s) => ({ ...s }));
}

export function savePanicFadeShadowSignals(userId: number, signals: ReadonlyArray<any>): void {
  const uid = Math.trunc(Number(userId || 1));
  const clean = Array.isArray(signals) ? signals.slice(-MAX_PANIC_FADE_SHADOW_SIGNALS).map((s) => ({ ...s })) : [];
  panicFadeShadowSignalsMap.set(uid, clean);
  schedulePersistSlow();
}

export function getHoldToSettlementShadowRecords(userId = 1): HoldToSettlementShadowRecord[] {
  const uid = Math.trunc(Number(userId || 1));
  const arr = holdToSettlementShadowMap.get(uid) || [];
  return arr.map((r) => ({ ...r }));
}

export function saveHoldToSettlementShadowRecords(
  userId: number,
  records: ReadonlyArray<HoldToSettlementShadowRecord>
): void {
  const uid = Math.trunc(Number(userId || 1));
  const clean = Array.isArray(records)
    ? records.slice(-MAX_HOLD_TO_SETTLEMENT_SHADOW).map((r) => ({ ...r }))
    : [];
  holdToSettlementShadowMap.set(uid, clean);
  schedulePersistSlow();
}

export function appendHoldToSettlementShadowRecord(
  userId: number,
  rec: HoldToSettlementShadowRecord
): void {
  const uid = Math.trunc(Number(userId || 1));
  const arr = holdToSettlementShadowMap.get(uid) || [];
  // Deduplicate by order_id if already appended for this exact fill
  if (rec.order_id && arr.some((existing) => existing.order_id && existing.order_id === rec.order_id && existing.record_kind === rec.record_kind)) {
    return;
  }
  arr.push({ ...rec });
  if (arr.length > MAX_HOLD_TO_SETTLEMENT_SHADOW) {
    arr.splice(0, arr.length - MAX_HOLD_TO_SETTLEMENT_SHADOW);
  }
  holdToSettlementShadowMap.set(uid, arr);
  schedulePersistSlow();
}

export function recordActualExitForHoldToSettlementShadow(
  userId: number,
  params: {
    mode: string;
    ticker: string;
    side?: string;
    exitType: string;
    exitPriceCents: number;
    closedContracts: number;
    pnlUsd: number;
    feesUsd?: number | null;
    closedAt?: string;
    forceClose?: boolean;
  }
): boolean {
  const uid = Math.trunc(Number(userId || 1));
  const arr = holdToSettlementShadowMap.get(uid);
  if (!arr || arr.length === 0) return false;
  const tk = String(params.ticker || "").trim().toUpperCase();
  const mode = params.mode === "live" ? "live" : "demo";
  const sideFilter = params.side ? String(params.side).trim().toLowerCase() : null;
  // Find latest unclosed trade record matching ticker (+ mode + side if provided)
  for (let i = arr.length - 1; i >= 0; i--) {
    const r = arr[i];
    if (r.record_kind !== "trade" || r.ticker !== tk || r.mode !== mode) continue;
    if (sideFilter && (sideFilter === "yes" || sideFilter === "no") && r.side !== sideFilter) continue;
    if (r.actual_closed) continue;
    arr[i] = applyActualExitToShadowRecord(r, {
      exitType: params.exitType,
      exitPriceCents: params.exitPriceCents,
      closedContracts: params.closedContracts,
      pnlUsd: params.pnlUsd,
      feesUsd: params.feesUsd,
      closedAt: params.closedAt,
      forceClose: params.forceClose,
    });
    schedulePersistSlow();
    return true;
  }
  return false;
}

export function resolveHoldToSettlementOutcomeForAllUsers(
  ticker: string,
  outcomeYes: 0 | 1,
  opts: {
    settledAt?: string;
    resolutionSource?: string;
    alsoCloseUnclosedAsSettle?: boolean;
    userId?: number;
  } = {}
): number {
  const tk = String(ticker || "").trim().toUpperCase();
  if (!tk) return 0;
  let updated = 0;
  const targetUid = opts.userId !== undefined ? Math.trunc(Number(opts.userId)) : null;
  for (const [uid, arr] of holdToSettlementShadowMap.entries()) {
    if (targetUid !== null && uid !== targetUid) continue;
    for (let i = 0; i < arr.length; i++) {
      const r = arr[i];
      if (r.ticker !== tk) continue;
      if (r.virtual_settled && (!opts.alsoCloseUnclosedAsSettle || r.actual_closed)) continue;
      arr[i] = resolveVirtualSettlementOnShadowRecord(r, outcomeYes, {
        settledAt: opts.settledAt,
        resolutionSource: opts.resolutionSource,
        alsoCloseUnclosedAsSettle: opts.alsoCloseUnclosedAsSettle,
      });
      updated++;
    }
  }
  if (updated > 0) {
    schedulePersistSlow();
  }
  return updated;
}

export function getPendingHoldToSettlementShadowTickers(userId = 1, limit = 10): string[] {
  const uid = Math.trunc(Number(userId || 1));
  const arr = holdToSettlementShadowMap.get(uid) || [];
  const nowMs = Date.now();
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < arr.length && out.length < limit; i++) {
    const r = arr[i];
    if (r.virtual_settled) continue;
    const closeMs = r.close_time ? Date.parse(r.close_time) : NaN;
    // Only probe tickers whose market close time has already passed (or > 16m after entry if close_time missing)
    const readyByClose = Number.isFinite(closeMs) ? nowMs >= closeMs + 10_000 : nowMs >= r.ts_ms + 16 * 60_000;
    if (!readyByClose) continue;
    if (seen.has(r.ticker)) continue;
    seen.add(r.ticker);
    out.push(r.ticker);
  }
  return out;
}
