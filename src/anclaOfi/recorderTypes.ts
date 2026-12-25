/**
 * Strongly typed NDJSON event schemas for Ancla-OFI + Escalera — Fase 1 Recorder.
 * Every record includes UTC millisecond timestamps (`recv_ts_ms`, `exchange_ts_ms`)
 * so Phase 2 simulations can replay causally with zero lookahead.
 */

import type { KalshiFeeType } from "./kalshiFees.js";

export const ANCLA_FASE1_SCHEMA_VERSION = "ancla_ofi_fase1_v1" as const;

export type RecorderStreamName =
  | "lifecycle"
  | "data_gap"
  | "memory_sample"
  | "kalshi_series_fees"
  | "kalshi_market_meta"
  | "kalshi_l2"
  | "kalshi_trade"
  | "index_tick"
  | "coinbase_book"
  | "coinbase_trade"
  | "coinbase_trade_1s";

export type IndexMode = "BRTI_REAL" | "SOLO_RECOLECCION";

export type IndexSource =
  | "KALSHI_WS_CFBENCHMARKS_1S"
  | "KALSHI_CF_BRTI_60S_AVG_REST"
  | "COINBASE_SPOT_PROXY";

export interface BaseRecordedEvent<T extends RecorderStreamName> {
  schema_version: typeof ANCLA_FASE1_SCHEMA_VERSION;
  event_type: T;
  boot_id: string;
  recv_ts_ms: number;
  exchange_ts_ms: number | null;
  clock_skew_ms: number | null;
}

export type LifecycleEventKind =
  | "PROCESS_START"
  | "PROCESS_STOP"
  | "UNCLEAN_RESTART_DETECTED"
  | "WS_CONNECTED"
  | "WS_DISCONNECTED"
  | "INDEX_MODE_STATUS"
  | "BRTI_WS_STATUS"
  | "DISK_ROTATION_GZIP"
  | "DISK_GUARD_STOP"
  | "FEED_ERROR";

export interface LifecycleRecord extends BaseRecordedEvent<"lifecycle"> {
  kind: LifecycleEventKind;
  pid: number;
  index_mode: IndexMode;
  approval_eligible: boolean;
  detail: Record<string, unknown>;
}

export interface DataGapRecord extends BaseRecordedEvent<"data_gap"> {
  feed_id: string;
  gap_start_ms: number;
  gap_end_ms: number;
  gap_duration_ms: number;
  threshold_ms: number;
  affected_windows_15m: string[];
  affected_windows_1h: string[];
  reason: string;
  resolved: boolean;
}

export interface DiskSpaceSample {
  path: string;
  total_mb: number;
  free_mb: number;
  avail_mb: number;
  used_pct: number;
}

export interface MemorySampleRecord extends BaseRecordedEvent<"memory_sample"> {
  recorder_pid: number;
  recorder_rss_mb: number;
  recorder_heap_used_mb: number;
  recorder_heap_total_mb: number;
  recorder_external_mb: number;
  max_old_space_mb: number;
  main_process_pid: number | null;
  main_process_rss_mb: number | null;
  combined_rss_mb: number;
  render_plan_limit_mb: number;
  headroom_mb: number;
  combined_pct_of_limit: number;
  memory_status: "OK" | "WARN" | "CRITICAL";
  disk_avail_mb?: number | null;
  disk_total_mb?: number | null;
}

export interface KalshiSeriesFeesRecord
  extends BaseRecordedEvent<"kalshi_series_fees"> {
  series_ticker: string;
  title: string | null;
  frequency: string | null;
  fee_type: KalshiFeeType;
  fee_multiplier: number;
  fee_changes_count: number;
  fee_changes: unknown[];
  settlement_sources: Array<{ name?: string; url?: string }>;
  // Verified reference costs at 50¢ for 1 contract (Direct $0.0001 vs Non-Direct $0.01)
  ref_direct_taker_1ct_50c_usd: number;
  ref_direct_maker_1ct_50c_usd: number;
  ref_nondirect_taker_1ct_50c_usd: number;
  ref_nondirect_maker_1ct_50c_usd: number;
}

export interface KalshiMarketMetaRecord
  extends BaseRecordedEvent<"kalshi_market_meta"> {
  series_ticker: string;
  event_ticker: string;
  ticker: string;
  status: string;
  strike_type: string | null;
  floor_strike: number | null;
  cap_strike: number | null;
  open_time: string | null;
  close_time: string | null;
  expiration_time: string | null;
  price_level_structure: string | null;
  yes_bid_dollars: number | null;
  yes_ask_dollars: number | null;
  no_bid_dollars: number | null;
  no_ask_dollars: number | null;
  last_price_dollars: number | null;
  volume_fp: number | null;
  open_interest_fp: number | null;
}

export interface KalshiL2Record extends BaseRecordedEvent<"kalshi_l2"> {
  series_ticker: string;
  ticker: string;
  floor_strike: number | null;
  /** Sorted descending by price [price_usd, qty_contracts] */
  yes_bids: Array<[number, number]>;
  /** Sorted descending by price [price_usd, qty_contracts] */
  no_bids: Array<[number, number]>;
  best_yes_bid: number | null;
  best_yes_ask: number | null;
  best_no_bid: number | null;
  best_no_ask: number | null;
  spread_yes: number | null;
  depth_levels_yes: number;
  depth_levels_no: number;
}

export interface KalshiTradeRecord extends BaseRecordedEvent<"kalshi_trade"> {
  series_ticker: string;
  ticker: string;
  trade_id: string;
  taker_side: "yes" | "no" | string;
  yes_price_dollars: number | null;
  no_price_dollars: number | null;
  count_fp: number;
}

export interface IndexTickRecord extends BaseRecordedEvent<"index_tick"> {
  asset: "BTC" | "ETH";
  index_id: string;
  source: IndexSource;
  index_mode: IndexMode;
  /** Strictly false when running on 60s average REST fallback or Coinbase spot proxy. */
  approval_eligible: boolean;
  value: number;
  avg_60s_value: number | null;
  event_ticker: string | null;
  maturity_ts_ms: number | null;
}

export interface CoinbaseBookRecord extends BaseRecordedEvent<"coinbase_book"> {
  product_id: string;
  kind: "spot" | "perp";
  channel: "level2" | "ticker" | "rest_product_book";
  best_bid: number | null;
  best_bid_size: number | null;
  best_ask: number | null;
  best_ask_size: number | null;
  mid: number | null;
  spread_bps: number | null;
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
}

export interface CoinbaseTradeRecord extends BaseRecordedEvent<"coinbase_trade"> {
  product_id: string;
  kind: "spot" | "perp";
  trade_id: string;
  side: string;
  price: number;
  size: number;
}

/**
 * Lossless 1-second signed order-flow bucket aggregated from live Coinbase market_trades.
 * Preserves exact buy/sell volume, trade counts, VWAP, high/low/close, and signed OFI delta
 * while shrinking Coinbase spot trade disk usage by ~20x for Render's 1 GB persistent disk.
 */
export interface CoinbaseTrade1sRecord
  extends BaseRecordedEvent<"coinbase_trade_1s"> {
  product_id: string;
  kind: "spot" | "perp";
  bucket_start_ms: number;
  trade_count: number;
  buy_count: number;
  sell_count: number;
  buy_vol: number;
  sell_vol: number;
  signed_vol_delta: number;
  vwap: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type AnyRecordedEvent =
  | LifecycleRecord
  | DataGapRecord
  | MemorySampleRecord
  | KalshiSeriesFeesRecord
  | KalshiMarketMetaRecord
  | KalshiL2Record
  | KalshiTradeRecord
  | IndexTickRecord
  | CoinbaseBookRecord
  | CoinbaseTradeRecord
  | CoinbaseTrade1sRecord;

export interface RecorderStateFile {
  schema_version: typeof ANCLA_FASE1_SCHEMA_VERSION;
  last_boot_id: string;
  pid: number;
  status: "running" | "stopped_clean";
  started_at_ms: number;
  last_heartbeat_ms: number;
  stopped_at_ms: number | null;
  total_events_written: number;
  index_mode: IndexMode;
}

export interface StreamSummary {
  stream: RecorderStreamName;
  files: string[];
  gzip_files: number;
  records: number;
  bytes: number;
  raw_bytes: number;
  first_recv_ts_ms: number | null;
  last_recv_ts_ms: number | null;
  sample_record: Record<string, unknown> | null;
}

export interface JournalSummary {
  data_dir: string;
  total_records: number;
  total_bytes: number;
  total_raw_bytes: number;
  compression_ratio: number;
  streams: Record<string, StreamSummary>;
  state: RecorderStateFile | null;
}
