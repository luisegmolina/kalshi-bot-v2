/**
 * Ancla-OFI + Escalera — Fase 1 Standalone Disk Data Recorder (NO STRATEGIES).
 *
 * Strictly read-only market data collection:
 * - Zero order placement (no live or paper orders).
 * - Zero modifications to existing Kalshi 15m / Coinbase S1/S2 / /admin Caja Negra.
 * - Authenticated read-only Kalshi WS client (`cfbenchmarks_value` 1s BRTI/ETHUSD_RTI):
 *   promotes mode to "BRTI_REAL" (approval_eligible=true) ONLY when real 1s frames arrive;
 *   records exact HTTP/WS server error responses and stays in "SOLO_RECOLECCION" otherwise.
 * - Disk efficiency for Render 1 GB persistent disk:
 *   (a) Lossless unchanged-tick delta filtering on L2 books, market metadata & index ticks
 *   (b) Lossless 1-second signed OFI trade buckets for high-frequency Coinbase spot trades
 *       (raw individual trades preserved for Kalshi & Coinbase perps)
 *   (c) Automatic streaming gzip rotation (.ndjson -> .ndjson.gz)
 * - Continuous RAM statistics (min / avg / peak for recorder, main process, and combined).
 */

import crypto from "crypto";
import { DiskJournal } from "./diskJournal.js";
import {
  computeAffectedWindowIds,
  computeNumericStats,
  FeedGapWatchdog,
  sampleCombinedMemoryUsage,
  sampleDiskSpace,
  type NumericSeriesStats,
} from "./gapAndRamMonitor.js";
import {
  calculateKalshiSingleFillFee,
  normalizeKalshiFeeType,
  type KalshiFeeType,
} from "./kalshiFees.js";
import {
  KalshiBrtiWsClient,
  type KalshiBrtiProbeStatus,
  type KalshiBrtiTick,
} from "./kalshiWsBrti.js";
import {
  ANCLA_FASE1_SCHEMA_VERSION,
  type AnyRecordedEvent,
  type CoinbaseBookRecord,
  type CoinbaseTrade1sRecord,
  type CoinbaseTradeRecord,
  type DataGapRecord,
  type DiskSpaceSample,
  type IndexMode,
  type IndexSource,
  type IndexTickRecord,
  type KalshiL2Record,
  type KalshiMarketMetaRecord,
  type KalshiSeriesFeesRecord,
  type KalshiTradeRecord,
  type LifecycleEventKind,
  type LifecycleRecord,
  type MemorySampleRecord,
} from "./recorderTypes.js";

export const KALSHI_PUBLIC_API_BASE = "https://api.elections.kalshi.com/trade-api/v2";
export const COINBASE_PUBLIC_API_BASE = "https://api.coinbase.com/api/v3/brokerage/market";
export const COINBASE_PUBLIC_WS_URL = "wss://advanced-trade-ws.coinbase.com";

export const DEFAULT_KALSHI_SERIES = ["KXBTC15M", "KXETH15M", "KXBTCD"] as const;
export const DEFAULT_COINBASE_SPOT_PRODUCTS = ["BTC-USD", "ETH-USD"] as const;
export const DEFAULT_COINBASE_PERP_PRODUCTS = [
  "BIP-20DEC30-CDE",
  "ETP-20DEC30-CDE",
  "SLP-20DEC30-CDE",
] as const;

export interface Fase1RecorderConfig {
  dataDir: string;
  kalshiSeries: string[];
  coinbaseSpotProducts: string[];
  coinbasePerpProducts: string[];
  maxOldSpaceMb: number;
  renderPlanLimitMb: number;
  maxLadderStrikesMeta: number;
  maxLadderStrikesL2: number;
  seriesFeesPollMs: number;
  marketsMetaPollMs: number;
  kalshiL2PollMs: number;
  kalshiTradesPollMs: number;
  kalshiLiveDataPollMs: number;
  coinbaseRestBookPollMs: number;
  memoryAndGapCheckMs: number;
  coinbaseBookMinIntervalMs: number;
  coinbaseProxyTickIntervalMs: number;
  /** Minimum heartbeat interval to emit an unchanged L2/meta snapshot (default 30s). */
  unchangedHeartbeatMs: number;
  /** "bucket_1s" aggregates high-freq Coinbase spot trades into lossless 1s OFI buckets; "raw" writes every tick. */
  coinbaseSpotTradeMode: "bucket_1s" | "raw";
  /** Rotate active .ndjson -> .ndjson.gz once reaching this raw size (default 256 KB). */
  gzipRotateMaxBytes: number;
  /** Rotate active .ndjson -> .ndjson.gz once reaching this age (default 10 min). */
  gzipRotateMaxAgeMs: number;
  /** Safe disk guard threshold in MB: cleanly stops recorder if free space < this value (default 120 MB). */
  minFreeDiskMb: number;
  enableCoinbaseWs: boolean;
  enableKalshiBrtiWs: boolean;
  /** Optional read-only real-time event hook (used by Fase 2 PAPER/SHADOW engine). */
  onEvent?: (event: AnyRecordedEvent) => void;
  /** Optional real-time Coinbase BBO hook (fires on every Coinbase ticker/book BBO before disk throttle). */
  onCoinbaseBbo?: (bbo: CoinbaseBookRecord) => void;
  /** Optional callback fired when automatic disk guard stops the recorder cleanly. */
  onDiskGuardStop?: (info: { availMb: number; totalMb: number; minFreeDiskMb: number }) => void;
}

export function createDefaultRecorderConfig(
  overrides: Partial<Fase1RecorderConfig> = {}
): Fase1RecorderConfig {
  const envDataDir = process.env.ANCLA_DATA_DIR || "data/ancla-ofi-fase1";
  const envMaxOldSpace = Number(process.env.ANCLA_RECORDER_MAX_OLD_SPACE_MB || "64");
  const envPlanLimit = Number(process.env.RENDER_PLAN_MEMORY_MB || "512");
  const envMinDiskMb = Number(process.env.ANCLA_MIN_FREE_DISK_MB || "120");
  return {
    dataDir: envDataDir,
    kalshiSeries: [...DEFAULT_KALSHI_SERIES],
    coinbaseSpotProducts: [...DEFAULT_COINBASE_SPOT_PRODUCTS],
    coinbasePerpProducts: [...DEFAULT_COINBASE_PERP_PRODUCTS],
    maxOldSpaceMb: Number.isFinite(envMaxOldSpace) && envMaxOldSpace > 0 ? envMaxOldSpace : 64,
    renderPlanLimitMb: Number.isFinite(envPlanLimit) && envPlanLimit > 0 ? envPlanLimit : 512,
    maxLadderStrikesMeta: 12,
    maxLadderStrikesL2: 6,
    seriesFeesPollMs: 15 * 60_000,
    marketsMetaPollMs: 15_000,
    kalshiL2PollMs: 2_000,
    kalshiTradesPollMs: 5_000,
    kalshiLiveDataPollMs: 3_000,
    coinbaseRestBookPollMs: 3_000,
    memoryAndGapCheckMs: 5_000,
    coinbaseBookMinIntervalMs: 1_000,
    coinbaseProxyTickIntervalMs: 1_000,
    unchangedHeartbeatMs: 30_000,
    coinbaseSpotTradeMode: "bucket_1s",
    gzipRotateMaxBytes: 256 * 1024,
    gzipRotateMaxAgeMs: 10 * 60_000,
    minFreeDiskMb: Number.isFinite(envMinDiskMb) && envMinDiskMb > 0 ? envMinDiskMb : 120,
    enableCoinbaseWs: true,
    enableKalshiBrtiWs: true,
    ...overrides,
  };
}

/**
 * Pure disk space safety brake: triggers clean stop whenever available disk drops
 * strictly below `minFreeDiskMb` (default 120 MB on Render 1 GB /var/data disk).
 */
export function shouldTriggerDiskGuard(
  disk: DiskSpaceSample | null,
  minFreeDiskMb: number
): boolean {
  if (!disk || !Number.isFinite(disk.avail_mb) || minFreeDiskMb <= 0) return false;
  return disk.avail_mb < minFreeDiskMb;
}

/**
 * Pure compliance rule: ONLY raw 1s CF Benchmarks BRTI stream is eligible for
 * strategy approval ("BRTI_REAL"). Both Kalshi's 60s rolling average REST feed
 * and Coinbase spot proxy MUST be tagged "SOLO_RECOLECCION" (approval_eligible=false).
 */
export function resolveIndexEligibility(source: IndexSource): {
  index_mode: IndexMode;
  approval_eligible: boolean;
} {
  if (source === "KALSHI_WS_CFBENCHMARKS_1S") {
    return { index_mode: "BRTI_REAL", approval_eligible: true };
  }
  return { index_mode: "SOLO_RECOLECCION", approval_eligible: false };
}

export function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Bounded FIFO Set to deduplicate trade IDs in O(1) memory forever.
 */
export class BoundedIdSet {
  private readonly maxSize: number;
  private readonly set = new Set<string>();

  constructor(maxSize: number) {
    this.maxSize = Math.max(10, maxSize);
  }

  public addIfNew(id: string): boolean {
    if (this.set.has(id)) return false;
    this.set.add(id);
    if (this.set.size > this.maxSize) {
      const oldest = this.set.values().next().value;
      if (oldest !== undefined) this.set.delete(oldest);
    }
    return true;
  }

  public get size(): number {
    return this.set.size;
  }
}

/**
 * Pure lossless unchanged-tick delta filter: emits if fingerprint changed OR
 * heartbeat interval elapsed. Bounds map size to prevent memory leaks.
 */
export class DeltaStateFilter {
  private readonly heartbeatMs: number;
  private readonly state = new Map<string, { sig: string; lastEmitMs: number }>();
  public skippedCount = 0;

  constructor(heartbeatMs: number) {
    this.heartbeatMs = Math.max(0, heartbeatMs);
  }

  public shouldEmit(key: string, signature: string, nowMs: number): boolean {
    const prev = this.state.get(key);
    if (
      prev &&
      prev.sig === signature &&
      (this.heartbeatMs === 0 || nowMs - prev.lastEmitMs < this.heartbeatMs)
    ) {
      this.skippedCount += 1;
      return false;
    }
    this.state.set(key, { sig: signature, lastEmitMs: nowMs });
    if (this.state.size > 500) {
      const oldestKey = this.state.keys().next().value;
      if (oldestKey !== undefined) this.state.delete(oldestKey);
    }
    return true;
  }
}

interface ActiveTradeBucket {
  productId: string;
  kind: "spot" | "perp";
  bucketStartMs: number;
  lastExchangeTsMs: number | null;
  tradeCount: number;
  buyCount: number;
  sellCount: number;
  buyVol: number;
  sellVol: number;
  notionalSum: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Pure lossless 1-second signed trade flow aggregator for OFI analysis.
 */
export class TradeBucket1sAggregator {
  private readonly buckets = new Map<string, ActiveTradeBucket>();
  public rawTradesIngested = 0;

  public ingest(params: {
    productId: string;
    kind: "spot" | "perp";
    side: string;
    price: number;
    size: number;
    exchangeTsMs: number | null;
    recvTsMs: number;
    bootId: string;
  }): CoinbaseTrade1sRecord | null {
    this.rawTradesIngested += 1;
    const refTs = params.exchangeTsMs ?? params.recvTsMs;
    const bucketStartMs = Math.floor(refTs / 1000) * 1000;
    const isBuy = params.side.toUpperCase() === "BUY";

    const existing = this.buckets.get(params.productId);
    let flushed: CoinbaseTrade1sRecord | null = null;

    if (existing && existing.bucketStartMs !== bucketStartMs) {
      flushed = this.toRecord(existing, params.bootId, params.recvTsMs);
      this.buckets.delete(params.productId);
    }

    const cur = this.buckets.get(params.productId);
    if (!cur) {
      this.buckets.set(params.productId, {
        productId: params.productId,
        kind: params.kind,
        bucketStartMs,
        lastExchangeTsMs: params.exchangeTsMs,
        tradeCount: 1,
        buyCount: isBuy ? 1 : 0,
        sellCount: isBuy ? 0 : 1,
        buyVol: isBuy ? params.size : 0,
        sellVol: isBuy ? 0 : params.size,
        notionalSum: params.price * params.size,
        open: params.price,
        high: params.price,
        low: params.price,
        close: params.price,
      });
    } else {
      cur.tradeCount += 1;
      if (isBuy) {
        cur.buyCount += 1;
        cur.buyVol += params.size;
      } else {
        cur.sellCount += 1;
        cur.sellVol += params.size;
      }
      cur.notionalSum += params.price * params.size;
      if (params.price > cur.high) cur.high = params.price;
      if (params.price < cur.low) cur.low = params.price;
      cur.close = params.price;
      if (params.exchangeTsMs !== null) cur.lastExchangeTsMs = params.exchangeTsMs;
    }

    return flushed;
  }

  public flushExpired(
    nowMs: number,
    bootId: string,
    forceAll = false
  ): CoinbaseTrade1sRecord[] {
    const out: CoinbaseTrade1sRecord[] = [];
    const currentSec = Math.floor(nowMs / 1000) * 1000;
    for (const [productId, b] of [...this.buckets.entries()]) {
      if (forceAll || b.bucketStartMs < currentSec) {
        out.push(this.toRecord(b, bootId, nowMs));
        this.buckets.delete(productId);
      }
    }
    return out;
  }

  private toRecord(
    b: ActiveTradeBucket,
    bootId: string,
    recvTsMs: number
  ): CoinbaseTrade1sRecord {
    const totalVol = b.buyVol + b.sellVol;
    const vwap = totalVol > 0 ? b.notionalSum / totalVol : b.close;
    return {
      schema_version: ANCLA_FASE1_SCHEMA_VERSION,
      event_type: "coinbase_trade_1s",
      boot_id: bootId,
      recv_ts_ms: recvTsMs,
      exchange_ts_ms: b.lastExchangeTsMs ?? b.bucketStartMs + 999,
      clock_skew_ms:
        b.lastExchangeTsMs !== null ? recvTsMs - b.lastExchangeTsMs : null,
      product_id: b.productId,
      kind: b.kind,
      bucket_start_ms: b.bucketStartMs,
      trade_count: b.tradeCount,
      buy_count: b.buyCount,
      sell_count: b.sellCount,
      buy_vol: Number(b.buyVol.toFixed(8)),
      sell_vol: Number(b.sellVol.toFixed(8)),
      signed_vol_delta: Number((b.buyVol - b.sellVol).toFixed(8)),
      vwap: Number(vwap.toFixed(6)),
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    };
  }
}

interface ActiveMarketInfo {
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  floorStrike: number | null;
  closeTimeMs: number | null;
}

interface LocalBookThrottle {
  lastWriteMs: number;
  lastTopKey: string;
}

export function parseKalshiOrderbookLevels(
  payload: Record<string, unknown>
): { yesBids: Array<[number, number]>; noBids: Array<[number, number]> } {
  const parseSide = (
    raw: unknown,
    centsToDollars: boolean
  ): Array<[number, number]> => {
    if (!Array.isArray(raw)) return [];
    const out: Array<[number, number]> = [];
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const pRaw = toFiniteNumber(row[0]);
      const qRaw = toFiniteNumber(row[1]);
      if (pRaw === null || qRaw === null || qRaw <= 0) continue;
      const price = centsToDollars ? Number((pRaw / 100).toFixed(4)) : pRaw;
      if (price > 0 && price < 1) {
        out.push([price, qRaw]);
      }
    }
    out.sort((a, b) => b[0] - a[0]);
    return out.slice(0, 10);
  };

  const fp = payload.orderbook_fp as Record<string, unknown> | undefined;
  if (fp && (Array.isArray(fp.yes_dollars) || Array.isArray(fp.no_dollars))) {
    return {
      yesBids: parseSide(fp.yes_dollars, false),
      noBids: parseSide(fp.no_dollars, false),
    };
  }

  const legacy = payload.orderbook as Record<string, unknown> | undefined;
  if (legacy) {
    return {
      yesBids: parseSide(legacy.yes, true),
      noBids: parseSide(legacy.no, true),
    };
  }

  return { yesBids: [], noBids: [] };
}

export interface ParsedKalshiLiveDataPoint {
  coin: string | null;
  value: number;
  exchangeTsMs: number | null;
  maturityTsMs: number | null;
}

export function parseKalshiLiveDataEvent(
  payload: Record<string, unknown>
): ParsedKalshiLiveDataPoint | null {
  const live = (payload.live_data ?? payload) as Record<string, unknown>;
  const details = (live.details ?? live) as Record<string, unknown>;
  const timeseries = Array.isArray(details.timeseries)
    ? (details.timeseries as Array<Record<string, unknown>>)
    : [];
  if (timeseries.length === 0) return null;

  const latest = timeseries[timeseries.length - 1];
  const value = toFiniteNumber(latest?.v);
  if (value === null) return null;

  return {
    coin: typeof details.coin === "string" ? details.coin : null,
    value,
    exchangeTsMs: parseIsoTimestampMs(latest?.t),
    maturityTsMs: parseIsoTimestampMs(details.maturity_ts_ms),
  };
}

export interface RecorderRamSummary {
  sampleCount: number;
  lastSample: MemorySampleRecord | null;
  recorderRssMb: NumericSeriesStats | null;
  recorderHeapUsedMb: NumericSeriesStats | null;
  mainProcessRssMb: NumericSeriesStats | null;
  combinedRssMb: NumericSeriesStats | null;
  peakRecorderRssMb: number;
  peakCombinedRssMb: number;
  minHeadroomMb: number | null;
  renderPlanLimitMb: number;
  diskSpace: DiskSpaceSample | null;
}

export class AnclaFase1Recorder {
  public readonly config: Fase1RecorderConfig;
  public readonly bootId: string;
  public readonly journal: DiskJournal;
  public readonly watchdog: FeedGapWatchdog;

  private running = false;
  private startedAtMs = 0;
  private indexMode: IndexMode = "SOLO_RECOLECCION";
  private approvalEligible = false;
  private lastRealBrtiTickAtMs = 0;

  private readonly timers: NodeJS.Timeout[] = [];
  private activeMarkets: ActiveMarketInfo[] = [];
  private readonly activeEventBySeries = new Map<string, string>();
  private readonly seenKalshiTrades = new BoundedIdSet(500);
  private readonly seenCoinbaseTrades = new BoundedIdSet(1000);
  private readonly lastLiveDataTsByEvent = new Map<string, number>();
  private readonly lastProxyTickByAsset = new Map<"BTC" | "ETH", number>();
  private readonly latestSpotMidByAsset = new Map<"BTC" | "ETH", number>();
  private readonly coinbaseThrottle = new Map<string, LocalBookThrottle>();
  private readonly deltaFilter: DeltaStateFilter;
  private readonly tradeBucket1s = new TradeBucket1sAggregator();

  private cbWs: WebSocket | null = null;
  private cbReconnectTimer: NodeJS.Timeout | null = null;
  private cbReconnectAttempt = 0;
  private brtiWsClient: KalshiBrtiWsClient | null = null;

  private lastMemorySample: MemorySampleRecord | null = null;
  private peakRecorderRssMb = 0;
  private peakCombinedRssMb = 0;
  private minHeadroomMb: number | null = null;
  private diskGuardTriggered = false;
  private diskGuardDetail: { availMb: number; totalMb: number; minFreeDiskMb: number } | null = null;
  // Lightweight rolling stats arrays (at 5s intervals, 10 min = 120 numbers < 1 KB)
  private readonly recorderRssSeries: number[] = [];
  private readonly recorderHeapSeries: number[] = [];
  private readonly mainRssSeries: number[] = [];
  private readonly combinedRssSeries: number[] = [];
  private readonly pollInFlight = new Set<string>();

  private runGuardedPoll(name: string, fn: () => Promise<void>): void {
    if (!this.running || this.pollInFlight.has(name)) return;
    this.pollInFlight.add(name);
    void fn().finally(() => {
      this.pollInFlight.delete(name);
    });
  }

  constructor(configOverrides: Partial<Fase1RecorderConfig> = {}) {
    this.config = createDefaultRecorderConfig(configOverrides);
    this.bootId = `fase1_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    this.journal = new DiskJournal(this.config.dataDir, this.bootId, {
      rotateMaxBytes: this.config.gzipRotateMaxBytes,
      rotateMaxAgeMs: this.config.gzipRotateMaxAgeMs,
      compressOnClose: true,
    });
    this.deltaFilter = new DeltaStateFilter(this.config.unchangedHeartbeatMs);
    this.watchdog = new FeedGapWatchdog(this.bootId, {
      kalshi_brti_ws: 10_000,
      kalshi_l2: Math.max(12_000, this.config.kalshiL2PollMs * 4),
      kalshi_live_data: Math.max(15_000, this.config.kalshiLiveDataPollMs * 4),
      coinbase_spot_ws: 10_000,
      coinbase_perp_ws: 30_000,
    });
  }

  public getIndexMode(): { index_mode: IndexMode; approval_eligible: boolean } {
    return {
      index_mode: this.indexMode,
      approval_eligible: this.approvalEligible,
    };
  }

  public getBrtiProbeStatus(): KalshiBrtiProbeStatus | null {
    return this.brtiWsClient ? { ...this.brtiWsClient.status } : null;
  }

  public getDiskGuardState(): {
    triggered: boolean;
    minFreeDiskMb: number;
    detail: { availMb: number; totalMb: number; minFreeDiskMb: number } | null;
  } {
    return {
      triggered: this.diskGuardTriggered,
      minFreeDiskMb: this.config.minFreeDiskMb,
      detail: this.diskGuardDetail,
    };
  }

  private emitEvent(event: AnyRecordedEvent): void {
    this.journal.append(event);
    if (this.config.onEvent) {
      try {
        this.config.onEvent(event);
      } catch {
        // Observer errors must never crash recorder persistence
      }
    }
  }

  public getSkippedUnchangedCount(): number {
    return this.deltaFilter.skippedCount;
  }

  public getRawCoinbaseSpotTradesIngested(): number {
    return this.tradeBucket1s.rawTradesIngested;
  }

  public getElapsedSec(nowMs = Date.now()): number {
    if (!this.startedAtMs) return 0;
    return Number(((nowMs - this.startedAtMs) / 1000).toFixed(2));
  }

  public getMemorySummary(): RecorderRamSummary {
    return {
      sampleCount: this.recorderRssSeries.length,
      lastSample: this.lastMemorySample,
      recorderRssMb: computeNumericStats(this.recorderRssSeries),
      recorderHeapUsedMb: computeNumericStats(this.recorderHeapSeries),
      mainProcessRssMb: computeNumericStats(this.mainRssSeries),
      combinedRssMb: computeNumericStats(this.combinedRssSeries),
      peakRecorderRssMb: this.peakRecorderRssMb,
      peakCombinedRssMb: this.peakCombinedRssMb,
      minHeadroomMb: this.minHeadroomMb,
      renderPlanLimitMb: this.config.renderPlanLimitMb,
      diskSpace: sampleDiskSpace(this.journal.dataDir),
    };
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const nowMs = Date.now();
    this.startedAtMs = nowMs;
    const unclean = this.journal.open(nowMs, this.indexMode);

    if (unclean) {
      this.emitLifecycle("UNCLEAN_RESTART_DETECTED", {
        previous_boot_id: unclean.previousBootId,
        previous_pid: unclean.previousPid,
        previous_last_heartbeat_ms: unclean.previousLastHeartbeatMs,
        downtime_ms: unclean.downtimeMs,
      });
      const gapRec: DataGapRecord = {
        schema_version: ANCLA_FASE1_SCHEMA_VERSION,
        event_type: "data_gap",
        boot_id: this.bootId,
        recv_ts_ms: nowMs,
        exchange_ts_ms: null,
        clock_skew_ms: null,
        feed_id: "recorder_process",
        gap_start_ms: unclean.previousLastHeartbeatMs,
        gap_end_ms: nowMs,
        gap_duration_ms: unclean.downtimeMs,
        threshold_ms: 0,
        affected_windows_15m: computeAffectedWindowIds(
          unclean.previousLastHeartbeatMs,
          nowMs,
          15
        ),
        affected_windows_1h: computeAffectedWindowIds(
          unclean.previousLastHeartbeatMs,
          nowMs,
          60
        ),
        reason: "unclean_process_restart",
        resolved: true,
      };
      this.emitEvent(gapRec);
    }

    this.emitLifecycle("PROCESS_START", {
      data_dir: this.journal.dataDir,
      kalshi_series: this.config.kalshiSeries,
      coinbase_spot_products: this.config.coinbaseSpotProducts,
      coinbase_perp_products: this.config.coinbasePerpProducts,
      coinbase_spot_trade_mode: this.config.coinbaseSpotTradeMode,
      gzip_rotate_max_bytes: this.config.gzipRotateMaxBytes,
      gzip_rotate_max_age_ms: this.config.gzipRotateMaxAgeMs,
      max_old_space_mb: this.config.maxOldSpaceMb,
      render_plan_limit_mb: this.config.renderPlanLimitMb,
      strategies_enabled: false,
      paper_orders_enabled: false,
      live_orders_enabled: false,
    });

    // Attempt authenticated read-only Kalshi WS for raw 1s CF Benchmarks BRTI
    if (this.config.enableKalshiBrtiWs) {
      this.startKalshiBrtiWs();
    }

    // Initial memory + disk sample (may trigger immediate disk-guard clean stop if disk < minFreeDiskMb)
    this.sampleMemoryAndCheckGaps();
    if (!this.running) return;

    // Bootstrap Coinbase REST books & start WS immediately so spot price is ready for KXBTCD strike selection
    await this.bootstrapCoinbaseRestBooks();
    if (!this.running) return;
    if (this.config.enableCoinbaseWs) {
      this.connectCoinbaseWs();
    }

    // Immediate initial polls for Kalshi fees, markets/floor_strike, L2, trades, and live_data
    await this.pollKalshiSeriesFees();
    if (!this.running) return;
    await this.pollKalshiMarketsMeta();
    if (!this.running) return;
    await Promise.all([
      this.pollKalshiL2Orderbooks(),
      this.pollKalshiPublicTrades(),
      this.pollKalshiLiveData(),
    ]);
    if (!this.running) return;

    this.timers.push(
      setInterval(() => {
        this.runGuardedPoll("seriesFees", () => this.pollKalshiSeriesFees());
      }, this.config.seriesFeesPollMs),
      setInterval(() => {
        this.runGuardedPoll("marketsMeta", () => this.pollKalshiMarketsMeta());
      }, this.config.marketsMetaPollMs),
      setInterval(() => {
        this.runGuardedPoll("kalshiL2", () => this.pollKalshiL2Orderbooks());
      }, this.config.kalshiL2PollMs),
      setInterval(() => {
        this.runGuardedPoll("kalshiTrades", () => this.pollKalshiPublicTrades());
      }, this.config.kalshiTradesPollMs),
      setInterval(() => {
        this.runGuardedPoll("kalshiLiveData", () => this.pollKalshiLiveData());
      }, this.config.kalshiLiveDataPollMs),
      setInterval(() => {
        this.runGuardedPoll("coinbaseRestBooks", () => this.bootstrapCoinbaseRestBooks());
      }, this.config.coinbaseRestBookPollMs),
      setInterval(() => {
        this.flushCoinbaseTradeBuckets(false);
      }, 1_000),
      setInterval(() => {
        this.sampleMemoryAndCheckGaps();
      }, this.config.memoryAndGapCheckMs)
    );
  }

  public async stop(reason = "requested_stop"): Promise<void> {
    if (!this.running) return;
    this.running = false;

    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;

    if (this.cbReconnectTimer) {
      clearTimeout(this.cbReconnectTimer);
      this.cbReconnectTimer = null;
    }

    if (this.cbWs) {
      try {
        this.cbWs.close();
      } catch {
        // Ignore close errors
      }
      this.cbWs = null;
    }

    if (this.brtiWsClient) {
      this.brtiWsClient.stop();
    }

    // Flush any remaining partial 1-second Coinbase trade buckets
    this.flushCoinbaseTradeBuckets(true);

    this.sampleMemoryAndCheckGaps();

    const stats = this.journal.getStats();
    this.emitLifecycle("PROCESS_STOP", {
      clean: true,
      reason,
      elapsed_sec: this.getElapsedSec(),
      total_events_written: stats.totalEventsWritten,
      skipped_unchanged_ticks: this.deltaFilter.skippedCount,
      raw_coinbase_spot_trades_ingested: this.tradeBucket1s.rawTradesIngested,
      counts_by_stream: stats.countsByStream,
      peak_recorder_rss_mb: this.peakRecorderRssMb,
      peak_combined_rss_mb: this.peakCombinedRssMb,
      brti_probe_status: this.getBrtiProbeStatus(),
    });
    this.journal.closeClean(Date.now(), this.indexMode);
  }

  private startKalshiBrtiWs(): void {
    this.brtiWsClient = new KalshiBrtiWsClient({
      onTick: (tick: KalshiBrtiTick) => {
        if (!this.running) return;
        const recvTsMs = Date.now();
        this.lastRealBrtiTickAtMs = recvTsMs;

        const eligibility = resolveIndexEligibility("KALSHI_WS_CFBENCHMARKS_1S");
        if (this.indexMode !== "BRTI_REAL") {
          this.indexMode = eligibility.index_mode;
          this.approvalEligible = eligibility.approval_eligible;
          this.emitLifecycle("INDEX_MODE_STATUS", {
            index_mode: this.indexMode,
            approval_eligible: this.approvalEligible,
            reason: "Authenticated Kalshi cfbenchmarks_value 1s BRTI stream active",
            index_id: tick.indexId,
          });
        }

        const sig = `${tick.value}|${tick.avg60sValue ?? ""}`;
        if (!this.deltaFilter.shouldEmit(`brti_ws:${tick.indexId}`, sig, recvTsMs)) {
          this.recordFeedTick("kalshi_brti_ws", recvTsMs);
          return;
        }

        const rec: IndexTickRecord = {
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "index_tick",
          boot_id: this.bootId,
          recv_ts_ms: recvTsMs,
          exchange_ts_ms: tick.exchangeTsMs,
          clock_skew_ms:
            tick.exchangeTsMs !== null ? recvTsMs - tick.exchangeTsMs : null,
          asset: tick.asset,
          index_id: tick.indexId,
          source: "KALSHI_WS_CFBENCHMARKS_1S",
          index_mode: eligibility.index_mode,
          approval_eligible: eligibility.approval_eligible,
          value: tick.value,
          avg_60s_value: tick.avg60sValue,
          event_ticker: null,
          maturity_ts_ms: null,
        };
        this.emitEvent(rec);
        this.recordFeedTick("kalshi_brti_ws", recvTsMs);
      },
      onStatusChange: (status: KalshiBrtiProbeStatus) => {
        if (!this.running) return;
        if (!status.handshakeSucceeded || status.wsError) {
          this.indexMode = "SOLO_RECOLECCION";
          this.approvalEligible = false;
        }
        this.emitLifecycle("BRTI_WS_STATUS", {
          ...status,
        });
      },
    });
    this.brtiWsClient.start(undefined, true);
  }

  private emitLifecycle(
    kind: LifecycleEventKind,
    detail: Record<string, unknown>
  ): void {
    const rec: LifecycleRecord = {
      schema_version: ANCLA_FASE1_SCHEMA_VERSION,
      event_type: "lifecycle",
      boot_id: this.bootId,
      recv_ts_ms: Date.now(),
      exchange_ts_ms: null,
      clock_skew_ms: null,
      kind,
      pid: process.pid,
      index_mode: this.indexMode,
      approval_eligible: this.approvalEligible,
      detail,
    };
    this.emitEvent(rec);
  }

  private recordFeedTick(feedId: string, recvTsMs: number): void {
    const gap = this.watchdog.recordTick(feedId, recvTsMs);
    if (gap) {
      this.emitEvent(gap);
    }
  }

  private sampleMemoryAndCheckGaps(): void {
    const nowMs = Date.now();
    // Demote back to SOLO_RECOLECCION if real 1s BRTI stream goes silent >15s
    if (
      this.indexMode === "BRTI_REAL" &&
      this.lastRealBrtiTickAtMs > 0 &&
      nowMs - this.lastRealBrtiTickAtMs > 15_000
    ) {
      this.indexMode = "SOLO_RECOLECCION";
      this.approvalEligible = false;
      this.emitLifecycle("INDEX_MODE_STATUS", {
        index_mode: this.indexMode,
        approval_eligible: this.approvalEligible,
        reason: "BRTI 1s stream stale >15s; demoted back to SOLO_RECOLECCION",
      });
    }

    const disk = sampleDiskSpace(this.journal.dataDir);
    const sample = sampleCombinedMemoryUsage({
      bootId: this.bootId,
      maxOldSpaceMb: this.config.maxOldSpaceMb,
      renderPlanLimitMb: this.config.renderPlanLimitMb,
      diskDir: this.journal.dataDir,
      nowMs,
    });
    this.lastMemorySample = sample;

    this.pushBoundedStat(this.recorderRssSeries, sample.recorder_rss_mb);
    this.pushBoundedStat(this.recorderHeapSeries, sample.recorder_heap_used_mb);
    if (sample.main_process_rss_mb !== null) {
      this.pushBoundedStat(this.mainRssSeries, sample.main_process_rss_mb);
    }
    this.pushBoundedStat(this.combinedRssSeries, sample.combined_rss_mb);

    if (sample.recorder_rss_mb > this.peakRecorderRssMb) {
      this.peakRecorderRssMb = sample.recorder_rss_mb;
    }
    if (sample.combined_rss_mb > this.peakCombinedRssMb) {
      this.peakCombinedRssMb = sample.combined_rss_mb;
    }
    if (this.minHeadroomMb === null || sample.headroom_mb < this.minHeadroomMb) {
      this.minHeadroomMb = sample.headroom_mb;
    }
    this.emitEvent(sample);

    // Automatic safe disk guard (< 120 MB free): cleanly stops ONLY this recorder process
    if (
      this.running &&
      !this.diskGuardTriggered &&
      shouldTriggerDiskGuard(disk, this.config.minFreeDiskMb)
    ) {
      this.diskGuardTriggered = true;
      this.diskGuardDetail = {
        availMb: disk!.avail_mb,
        totalMb: disk!.total_mb,
        minFreeDiskMb: this.config.minFreeDiskMb,
      };
      this.emitLifecycle("DISK_GUARD_STOP", {
        avail_mb: disk!.avail_mb,
        total_mb: disk!.total_mb,
        min_free_disk_mb: this.config.minFreeDiskMb,
        reason: `Free disk space (${disk!.avail_mb} MB) dropped below safe threshold (${this.config.minFreeDiskMb} MB); stopping recorder cleanly without affecting main bot.`,
      });
      if (this.config.onDiskGuardStop) {
        try {
          this.config.onDiskGuardStop(this.diskGuardDetail);
        } catch {
          // Ignore callback error
        }
      }
      void this.stop(`disk_guard_below_${this.config.minFreeDiskMb}mb`);
      return;
    }

    const gaps = this.watchdog.checkSilence(nowMs);
    for (const g of gaps) {
      this.emitEvent(g);
    }

    // Age-based gzip rotation
    const rotated = this.journal.rotateAgedFiles(nowMs);
    if (rotated.length > 0) {
      this.emitLifecycle("DISK_ROTATION_GZIP", {
        rotated_count: rotated.length,
        raw_bytes: rotated.reduce((a, r) => a + r.rawBytes, 0),
        gz_bytes: rotated.reduce((a, r) => a + r.gzBytes, 0),
      });
    }

    this.journal.heartbeat(nowMs, this.indexMode);
  }

  private pushBoundedStat(arr: number[], val: number): void {
    arr.push(val);
    // Keep at most 2,000 samples (~2.7h at 5s interval) so RAM stays strictly O(1)
    if (arr.length > 2_000) {
      arr.shift();
    }
  }

  private flushCoinbaseTradeBuckets(forceAll: boolean): void {
    const flushed = this.tradeBucket1s.flushExpired(
      Date.now(),
      this.bootId,
      forceAll
    );
    for (const rec of flushed) {
      this.emitEvent(rec);
    }
  }

  private async fetchJson(
    url: string,
    timeoutMs = 8_000
  ): Promise<Record<string, unknown> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "kalshi-bot-v2-ancla-fase1-recorder/1.0",
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async pollKalshiSeriesFees(): Promise<void> {
    if (!this.running) return;
    for (const seriesTicker of this.config.kalshiSeries) {
      if (!this.running) return;
      const [seriesData, feeChangesData] = await Promise.all([
        this.fetchJson(
          `${KALSHI_PUBLIC_API_BASE}/series/${encodeURIComponent(seriesTicker)}`
        ),
        this.fetchJson(
          `${KALSHI_PUBLIC_API_BASE}/series/fee_changes?series_ticker=${encodeURIComponent(seriesTicker)}&show_historical=true`
        ),
      ]);
      const series = (seriesData?.series ?? null) as Record<string, unknown> | null;
      if (!series) {
        this.emitLifecycle("FEED_ERROR", {
          feed: "kalshi_series_fees",
          series_ticker: seriesTicker,
          message: "Failed to fetch Kalshi series fee metadata",
        });
        continue;
      }

      const feeType: KalshiFeeType = normalizeKalshiFeeType(series.fee_type);
      const feeMultiplier = toFiniteNumber(series.fee_multiplier) ?? 1;
      const feeChanges = Array.isArray(feeChangesData?.series_fee_change_arr)
        ? (feeChangesData.series_fee_change_arr as unknown[])
        : [];
      const settlementSources = Array.isArray(series.settlement_sources)
        ? (series.settlement_sources as Array<{ name?: string; url?: string }>)
        : [];

      const refDirectTaker = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: 0.5,
        role: "taker",
        feeType,
        feeMultiplier,
        accountPrecision: "direct",
      });
      const refDirectMaker = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: 0.5,
        role: "maker",
        feeType,
        feeMultiplier,
        accountPrecision: "direct",
      });
      const refNonDirectTaker = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: 0.5,
        role: "taker",
        feeType,
        feeMultiplier,
        accountPrecision: "non_direct",
      });
      const refNonDirectMaker = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: 0.5,
        role: "maker",
        feeType,
        feeMultiplier,
        accountPrecision: "non_direct",
      });

      const rec: KalshiSeriesFeesRecord = {
        schema_version: ANCLA_FASE1_SCHEMA_VERSION,
        event_type: "kalshi_series_fees",
        boot_id: this.bootId,
        recv_ts_ms: Date.now(),
        exchange_ts_ms: null,
        clock_skew_ms: null,
        series_ticker: seriesTicker,
        title: typeof series.title === "string" ? series.title : null,
        frequency: typeof series.frequency === "string" ? series.frequency : null,
        fee_type: feeType,
        fee_multiplier: feeMultiplier,
        fee_changes_count: feeChanges.length,
        fee_changes: feeChanges.slice(0, 10),
        settlement_sources: settlementSources,
        ref_direct_taker_1ct_50c_usd: refDirectTaker.netFeeUsd,
        ref_direct_maker_1ct_50c_usd: refDirectMaker.netFeeUsd,
        ref_nondirect_taker_1ct_50c_usd: refNonDirectTaker.netFeeUsd,
        ref_nondirect_maker_1ct_50c_usd: refNonDirectMaker.netFeeUsd,
      };
      this.emitEvent(rec);
    }
  }

  private async pollKalshiMarketsMeta(): Promise<void> {
    if (!this.running) return;
    const nextActive: ActiveMarketInfo[] = [];

    for (const seriesTicker of this.config.kalshiSeries) {
      if (!this.running) return;
      const data = await this.fetchJson(
        `${KALSHI_PUBLIC_API_BASE}/markets?series_ticker=${encodeURIComponent(seriesTicker)}&status=open&limit=100`
      );
      const markets = Array.isArray(data?.markets)
        ? (data.markets as Array<Record<string, unknown>>)
        : [];
      if (markets.length === 0) continue;

      const sorted = [...markets].sort((a, b) => {
        const ta = parseIsoTimestampMs(a.close_time) ?? Number.MAX_SAFE_INTEGER;
        const tb = parseIsoTimestampMs(b.close_time) ?? Number.MAX_SAFE_INTEGER;
        return ta - tb;
      });

      const nearestEventTicker = String(sorted[0].event_ticker || "");
      if (nearestEventTicker) {
        this.activeEventBySeries.set(seriesTicker, nearestEventTicker);
      }

      let selected = sorted.filter(
        (m) => String(m.event_ticker || "") === nearestEventTicker
      );

      if (selected.length > this.config.maxLadderStrikesMeta) {
        const btcSpot = this.latestSpotMidByAsset.get("BTC") ?? null;
        if (btcSpot !== null) {
          selected = [...selected]
            .sort((a, b) => {
              const fa = toFiniteNumber(a.floor_strike) ?? 0;
              const fb = toFiniteNumber(b.floor_strike) ?? 0;
              return Math.abs(fa - btcSpot) - Math.abs(fb - btcSpot);
            })
            .slice(0, this.config.maxLadderStrikesMeta)
            .sort(
              (a, b) =>
                (toFiniteNumber(a.floor_strike) ?? 0) -
                (toFiniteNumber(b.floor_strike) ?? 0)
            );
        } else {
          const mid = Math.floor(selected.length / 2);
          const half = Math.floor(this.config.maxLadderStrikesMeta / 2);
          selected = selected.slice(
            Math.max(0, mid - half),
            Math.max(0, mid - half) + this.config.maxLadderStrikesMeta
          );
        }
      }

      const recvTsMs = Date.now();
      for (const m of selected) {
        const ticker = String(m.ticker || "");
        const eventTicker = String(m.event_ticker || "");
        if (!ticker) continue;
        const floorStrike = toFiniteNumber(m.floor_strike);
        const yesBid = toFiniteNumber(m.yes_bid_dollars);
        const yesAsk = toFiniteNumber(m.yes_ask_dollars);
        const statusStr = String(m.status || "");

        nextActive.push({
          seriesTicker,
          eventTicker,
          ticker,
          floorStrike,
          closeTimeMs: parseIsoTimestampMs(m.close_time),
        });

        const metaSig = `${statusStr}|${floorStrike}|${yesBid}|${yesAsk}|${m.close_time}`;
        if (!this.deltaFilter.shouldEmit(`meta:${ticker}`, metaSig, recvTsMs)) {
          continue;
        }

        const rec: KalshiMarketMetaRecord = {
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "kalshi_market_meta",
          boot_id: this.bootId,
          recv_ts_ms: recvTsMs,
          exchange_ts_ms: null,
          clock_skew_ms: null,
          series_ticker: seriesTicker,
          event_ticker: eventTicker,
          ticker,
          status: statusStr,
          strike_type: typeof m.strike_type === "string" ? m.strike_type : null,
          floor_strike: floorStrike,
          cap_strike: toFiniteNumber(m.cap_strike),
          open_time: typeof m.open_time === "string" ? m.open_time : null,
          close_time: typeof m.close_time === "string" ? m.close_time : null,
          expiration_time:
            typeof m.expiration_time === "string" ? m.expiration_time : null,
          price_level_structure:
            typeof m.price_level_structure === "string"
              ? m.price_level_structure
              : null,
          yes_bid_dollars: yesBid,
          yes_ask_dollars: yesAsk,
          no_bid_dollars: toFiniteNumber(m.no_bid_dollars),
          no_ask_dollars: toFiniteNumber(m.no_ask_dollars),
          last_price_dollars: toFiniteNumber(m.last_price_dollars),
          volume_fp: toFiniteNumber(m.volume_fp),
          open_interest_fp: toFiniteNumber(m.open_interest_fp),
        };
        this.emitEvent(rec);
      }
    }

    if (nextActive.length > 0) {
      this.activeMarkets = nextActive;
    }
  }

  private getMarketsForL2AndTrades(): ActiveMarketInfo[] {
    const out: ActiveMarketInfo[] = [];
    const ladderMarkets: ActiveMarketInfo[] = [];

    for (const m of this.activeMarkets) {
      if (m.seriesTicker === "KXBTCD") {
        ladderMarkets.push(m);
      } else {
        out.push(m);
      }
    }

    if (ladderMarkets.length > 0) {
      const btcSpot = this.latestSpotMidByAsset.get("BTC") ?? null;
      const sortedLadder =
        btcSpot !== null
          ? [...ladderMarkets].sort(
              (a, b) =>
                Math.abs((a.floorStrike ?? 0) - btcSpot) -
                Math.abs((b.floorStrike ?? 0) - btcSpot)
            )
          : ladderMarkets;
      out.push(...sortedLadder.slice(0, this.config.maxLadderStrikesL2));
    }

    return out;
  }

  private async pollKalshiL2Orderbooks(): Promise<void> {
    if (!this.running) return;
    const targets = this.getMarketsForL2AndTrades();
    if (targets.length === 0) return;

    let anySuccess = false;
    await Promise.all(
      targets.map(async (m) => {
        if (!this.running) return;
        const payload = await this.fetchJson(
          `${KALSHI_PUBLIC_API_BASE}/markets/${encodeURIComponent(m.ticker)}/orderbook?depth=10`
        );
        if (!payload) return;
        const { yesBids, noBids } = parseKalshiOrderbookLevels(payload);
        anySuccess = true;

        const recvTsMs = Date.now();
        const sig = JSON.stringify([yesBids, noBids]);
        if (!this.deltaFilter.shouldEmit(`kl2:${m.ticker}`, sig, recvTsMs)) {
          return;
        }

        const bestYesBid = yesBids.length > 0 ? yesBids[0][0] : null;
        const bestNoBid = noBids.length > 0 ? noBids[0][0] : null;
        const bestYesAsk =
          bestNoBid !== null ? Number((1 - bestNoBid).toFixed(4)) : null;
        const bestNoAsk =
          bestYesBid !== null ? Number((1 - bestYesBid).toFixed(4)) : null;
        const spreadYes =
          bestYesBid !== null && bestYesAsk !== null
            ? Number((bestYesAsk - bestYesBid).toFixed(4))
            : null;

        const rec: KalshiL2Record = {
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "kalshi_l2",
          boot_id: this.bootId,
          recv_ts_ms: recvTsMs,
          exchange_ts_ms: null,
          clock_skew_ms: null,
          series_ticker: m.seriesTicker,
          ticker: m.ticker,
          floor_strike: m.floorStrike,
          yes_bids: yesBids,
          no_bids: noBids,
          best_yes_bid: bestYesBid,
          best_yes_ask: bestYesAsk,
          best_no_bid: bestNoBid,
          best_no_ask: bestNoAsk,
          spread_yes: spreadYes,
          depth_levels_yes: yesBids.length,
          depth_levels_no: noBids.length,
        };
        this.emitEvent(rec);
      })
    );

    if (anySuccess) {
      this.recordFeedTick("kalshi_l2", Date.now());
    }
  }

  private async pollKalshiPublicTrades(): Promise<void> {
    if (!this.running) return;
    const targets = this.getMarketsForL2AndTrades();
    if (targets.length === 0) return;

    await Promise.all(
      targets.map(async (m) => {
        if (!this.running) return;
        const payload = await this.fetchJson(
          `${KALSHI_PUBLIC_API_BASE}/markets/trades?ticker=${encodeURIComponent(m.ticker)}&limit=15`
        );
        const trades = Array.isArray(payload?.trades)
          ? (payload.trades as Array<Record<string, unknown>>)
          : [];
        const recvTsMs = Date.now();
        for (const t of trades) {
          const tradeId = String(t.trade_id || "");
          if (!tradeId || !this.seenKalshiTrades.addIfNew(tradeId)) continue;
          const exchangeTsMs = parseIsoTimestampMs(t.created_time);
          const rec: KalshiTradeRecord = {
            schema_version: ANCLA_FASE1_SCHEMA_VERSION,
            event_type: "kalshi_trade",
            boot_id: this.bootId,
            recv_ts_ms: recvTsMs,
            exchange_ts_ms: exchangeTsMs,
            clock_skew_ms: exchangeTsMs !== null ? recvTsMs - exchangeTsMs : null,
            series_ticker: m.seriesTicker,
            ticker: m.ticker,
            trade_id: tradeId,
            taker_side: String(t.taker_side || ""),
            yes_price_dollars: toFiniteNumber(t.yes_price_dollars),
            no_price_dollars: toFiniteNumber(t.no_price_dollars),
            count_fp: toFiniteNumber(t.count_fp) ?? 0,
          };
          this.emitEvent(rec);
        }
      })
    );
  }

  private async pollKalshiLiveData(): Promise<void> {
    if (!this.running) return;
    const entries = [...this.activeEventBySeries.entries()];
    if (entries.length === 0) return;

    let anySuccess = false;
    await Promise.all(
      entries.map(async ([seriesTicker, eventTicker]) => {
        if (!this.running) return;
        const payload = await this.fetchJson(
          `${KALSHI_PUBLIC_API_BASE}/live_data/events/${encodeURIComponent(eventTicker)}`
        );
        if (!payload) return;
        const parsed = parseKalshiLiveDataEvent(payload);
        if (!parsed) return;

        const { value, exchangeTsMs, maturityTsMs, coin } = parsed;
        const prevTs = this.lastLiveDataTsByEvent.get(eventTicker);
        const recvTsMs = Date.now();
        anySuccess = true;
        if (exchangeTsMs !== null && prevTs === exchangeTsMs) {
          return;
        }
        if (exchangeTsMs !== null) {
          this.lastLiveDataTsByEvent.set(eventTicker, exchangeTsMs);
        }

        const coinRaw = String(coin || "").toUpperCase();
        const asset: "BTC" | "ETH" =
          coinRaw === "ETH" || seriesTicker.includes("ETH") ? "ETH" : "BTC";

        if (
          !this.deltaFilter.shouldEmit(
            `live60s:${eventTicker}`,
            String(value),
            recvTsMs
          )
        ) {
          return;
        }

        const eligibility = resolveIndexEligibility("KALSHI_CF_BRTI_60S_AVG_REST");

        const rec: IndexTickRecord = {
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "index_tick",
          boot_id: this.bootId,
          recv_ts_ms: recvTsMs,
          exchange_ts_ms: exchangeTsMs,
          clock_skew_ms: exchangeTsMs !== null ? recvTsMs - exchangeTsMs : null,
          asset,
          index_id: asset === "ETH" ? "ETHUSD_RTI_60S_AVG" : "BRTI_60S_AVG",
          source: "KALSHI_CF_BRTI_60S_AVG_REST",
          index_mode: eligibility.index_mode,
          approval_eligible: eligibility.approval_eligible,
          value,
          avg_60s_value: value,
          event_ticker: eventTicker,
          maturity_ts_ms: maturityTsMs,
        };
        this.emitEvent(rec);
      })
    );

    if (anySuccess) {
      this.recordFeedTick("kalshi_live_data", Date.now());
    }
  }

  private getCoinbaseKind(productId: string): "spot" | "perp" {
    return this.config.coinbasePerpProducts.includes(productId) ? "perp" : "spot";
  }

  private async bootstrapCoinbaseRestBooks(): Promise<void> {
    if (!this.running) return;
    const allProducts = [
      ...this.config.coinbaseSpotProducts,
      ...this.config.coinbasePerpProducts,
    ];
    await Promise.all(
      allProducts.map(async (productId) => {
        if (!this.running) return;
        const payload = await this.fetchJson(
          `${COINBASE_PUBLIC_API_BASE}/product_book?product_id=${encodeURIComponent(productId)}&limit=10`
        );
        const pb = (payload?.pricebook ?? null) as Record<string, unknown> | null;
        if (!pb) return;

        const recvTsMs = Date.now();
        const exchangeTsMs = parseIsoTimestampMs(pb.time);
        const bids = this.parseCoinbaseRestSide(pb.bids, true);
        const asks = this.parseCoinbaseRestSide(pb.asks, false);

        this.recordCoinbaseBookSnapshot(
          productId,
          "rest_product_book",
          bids,
          asks,
          recvTsMs,
          exchangeTsMs,
          false
        );
      })
    );
  }

  private parseCoinbaseRestSide(
    raw: unknown,
    descending: boolean
  ): Array<[number, number]> {
    if (!Array.isArray(raw)) return [];
    const out: Array<[number, number]> = [];
    for (const row of raw) {
      const obj = row as Record<string, unknown>;
      const p = toFiniteNumber(obj.price);
      const s = toFiniteNumber(obj.size);
      if (p !== null && s !== null && s > 0) {
        out.push([p, s]);
      }
    }
    out.sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]));
    return out.slice(0, 10);
  }

  private connectCoinbaseWs(): void {
    if (!this.running) return;
    if (typeof WebSocket === "undefined") {
      this.emitLifecycle("FEED_ERROR", {
        feed: "coinbase_ws",
        message: "Global WebSocket unavailable in current Node runtime",
      });
      return;
    }

    const allProducts = [
      ...this.config.coinbaseSpotProducts,
      ...this.config.coinbasePerpProducts,
    ];
    if (allProducts.length === 0) return;

    try {
      const ws = new WebSocket(COINBASE_PUBLIC_WS_URL);
      this.cbWs = ws;

      ws.addEventListener("open", () => {
        if (!this.running) {
          ws.close();
          return;
        }
        this.cbReconnectAttempt = 0;
        this.emitLifecycle("WS_CONNECTED", {
          feed: "coinbase_public_ws",
          url: COINBASE_PUBLIC_WS_URL,
          products: allProducts,
        });
        for (const channel of ["ticker", "market_trades"]) {
          ws.send(
            JSON.stringify({
              type: "subscribe",
              product_ids: allProducts,
              channel,
            })
          );
        }
      });

      ws.addEventListener("message", (evt) => {
        if (!this.running) return;
        const text =
          typeof evt.data === "string" ? evt.data : String(evt.data ?? "");
        this.handleCoinbaseWsMessage(text);
      });

      ws.addEventListener("close", (evt) => {
        this.cbWs = null;
        if (!this.running) return;
        this.emitLifecycle("WS_DISCONNECTED", {
          feed: "coinbase_public_ws",
          code: evt.code,
          reason: evt.reason || "",
        });
        this.scheduleCoinbaseReconnect();
      });

      ws.addEventListener("error", () => {
        if (!this.running) return;
        this.emitLifecycle("FEED_ERROR", {
          feed: "coinbase_public_ws",
          message: "WebSocket error event",
        });
      });
    } catch (err) {
      this.emitLifecycle("FEED_ERROR", {
        feed: "coinbase_public_ws",
        message: err instanceof Error ? err.message : String(err),
      });
      this.scheduleCoinbaseReconnect();
    }
  }

  private scheduleCoinbaseReconnect(): void {
    if (!this.running || this.cbReconnectTimer) return;
    const delays = [1_000, 2_000, 5_000, 10_000];
    const delayMs = delays[Math.min(this.cbReconnectAttempt, delays.length - 1)];
    this.cbReconnectAttempt += 1;
    this.cbReconnectTimer = setTimeout(() => {
      this.cbReconnectTimer = null;
      this.connectCoinbaseWs();
    }, delayMs);
  }

  private handleCoinbaseWsMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const channel = String(msg.channel || "");
    const events = Array.isArray(msg.events)
      ? (msg.events as Array<Record<string, unknown>>)
      : [];
    const recvTsMs = Date.now();
    const exchangeTsMs = parseIsoTimestampMs(msg.timestamp);

    if (channel === "ticker") {
      for (const ev of events) {
        const tickers = Array.isArray(ev.tickers)
          ? (ev.tickers as Array<Record<string, unknown>>)
          : [];
        for (const t of tickers) {
          const productId = String(t.product_id || "");
          if (!productId) continue;
          const bestBid = toFiniteNumber(t.best_bid);
          const bestBidQty = toFiniteNumber(t.best_bid_quantity) ?? 0;
          const bestAsk = toFiniteNumber(t.best_ask);
          const bestAskQty = toFiniteNumber(t.best_ask_quantity) ?? 0;
          const bids: Array<[number, number]> =
            bestBid !== null ? [[bestBid, bestBidQty]] : [];
          const asks: Array<[number, number]> =
            bestAsk !== null ? [[bestAsk, bestAskQty]] : [];
          this.recordCoinbaseBookSnapshot(
            productId,
            "ticker",
            bids,
            asks,
            recvTsMs,
            exchangeTsMs,
            false
          );
          const kind = this.getCoinbaseKind(productId);
          this.recordFeedTick(
            kind === "spot" ? "coinbase_spot_ws" : "coinbase_perp_ws",
            recvTsMs
          );
        }
      }
      return;
    }

    if (channel === "market_trades") {
      for (const ev of events) {
        const trades = Array.isArray(ev.trades)
          ? (ev.trades as Array<Record<string, unknown>>)
          : [];
        for (const tr of trades) {
          const productId = String(tr.product_id || "");
          const tradeId = String(tr.trade_id || "");
          const price = toFiniteNumber(tr.price);
          const size = toFiniteNumber(tr.size);
          if (!productId || !tradeId || price === null || size === null) continue;
          const dedupKey = `${productId}:${tradeId}`;
          if (!this.seenCoinbaseTrades.addIfNew(dedupKey)) continue;

          const trTsMs = parseIsoTimestampMs(tr.time) ?? exchangeTsMs;
          const kind = this.getCoinbaseKind(productId);
          const side = String(tr.side || "");

          if (kind === "spot" && this.config.coinbaseSpotTradeMode === "bucket_1s") {
            const flushed = this.tradeBucket1s.ingest({
              productId,
              kind,
              side,
              price,
              size,
              exchangeTsMs: trTsMs,
              recvTsMs,
              bootId: this.bootId,
            });
            if (flushed) {
              this.emitEvent(flushed);
            }
          } else {
            const rec: CoinbaseTradeRecord = {
              schema_version: ANCLA_FASE1_SCHEMA_VERSION,
              event_type: "coinbase_trade",
              boot_id: this.bootId,
              recv_ts_ms: recvTsMs,
              exchange_ts_ms: trTsMs,
              clock_skew_ms: trTsMs !== null ? recvTsMs - trTsMs : null,
              product_id: productId,
              kind,
              trade_id: tradeId,
              side,
              price,
              size,
            };
            this.emitEvent(rec);
          }

          this.recordFeedTick(
            kind === "spot" ? "coinbase_spot_ws" : "coinbase_perp_ws",
            recvTsMs
          );
        }
      }
    }
  }

  private recordCoinbaseBookSnapshot(
    productId: string,
    channel: "level2" | "ticker" | "rest_product_book",
    bids: Array<[number, number]>,
    asks: Array<[number, number]>,
    recvTsMs: number,
    exchangeTsMs: number | null,
    forceWrite: boolean
  ): void {
    const bestBid = bids.length > 0 ? bids[0][0] : null;
    const bestBidSize = bids.length > 0 ? bids[0][1] : null;
    const bestAsk = asks.length > 0 ? asks[0][0] : null;
    const bestAskSize = asks.length > 0 ? asks[0][1] : null;
    const mid =
      bestBid !== null && bestAsk !== null
        ? Number(((bestBid + bestAsk) / 2).toFixed(4))
        : bestBid ?? bestAsk;
    const spreadBps =
      bestBid !== null && bestAsk !== null && mid !== null && mid > 0
        ? Number((((bestAsk - bestBid) / mid) * 10_000).toFixed(3))
        : null;

    if (mid !== null && productId === "BTC-USD") {
      this.latestSpotMidByAsset.set("BTC", mid);
      this.maybeEmitSpotProxyTick("BTC", mid, recvTsMs, exchangeTsMs);
    } else if (mid !== null && productId === "ETH-USD") {
      this.latestSpotMidByAsset.set("ETH", mid);
      this.maybeEmitSpotProxyTick("ETH", mid, recvTsMs, exchangeTsMs);
    }

    const rec: CoinbaseBookRecord = {
      schema_version: ANCLA_FASE1_SCHEMA_VERSION,
      event_type: "coinbase_book",
      boot_id: this.bootId,
      recv_ts_ms: recvTsMs,
      exchange_ts_ms: exchangeTsMs,
      clock_skew_ms: exchangeTsMs !== null ? recvTsMs - exchangeTsMs : null,
      product_id: productId,
      kind: this.getCoinbaseKind(productId),
      channel,
      best_bid: bestBid,
      best_bid_size: bestBidSize,
      best_ask: bestAsk,
      best_ask_size: bestAskSize,
      mid,
      spread_bps: spreadBps,
      bids: bids.slice(0, 10),
      asks: asks.slice(0, 10),
    };

    // Always notify live BBO OFI observer BEFORE disk throttle so CKS OFI_norm sees
    // every real Coinbase BBO update while disk writes stay throttled for Render's disk!
    if (this.config.onCoinbaseBbo) {
      try {
        this.config.onCoinbaseBbo(rec);
      } catch {
        // Ignore observer error
      }
    }

    const deltaSig =
      channel === "rest_product_book"
        ? JSON.stringify([bids.slice(0, 10), asks.slice(0, 10)])
        : `${bestBid}|${bestBidSize}|${bestAsk}|${bestAskSize}`;

    if (
      !forceWrite &&
      !this.deltaFilter.shouldEmit(`cb:${channel}:${productId}`, deltaSig, recvTsMs)
    ) {
      return;
    }

    let throttle = this.coinbaseThrottle.get(`${channel}:${productId}`);
    if (!throttle) {
      throttle = { lastWriteMs: 0, lastTopKey: "" };
      this.coinbaseThrottle.set(`${channel}:${productId}`, throttle);
    }

    const topKey = `${bestBid ?? ""}|${bestAsk ?? ""}`;
    const elapsed = recvTsMs - throttle.lastWriteMs;
    const minInterval =
      channel === "rest_product_book"
        ? Math.max(1_000, this.config.coinbaseRestBookPollMs - 200)
        : this.config.coinbaseBookMinIntervalMs;

    if (
      !forceWrite &&
      elapsed < minInterval &&
      topKey === throttle.lastTopKey
    ) {
      this.deltaFilter.skippedCount += 1;
      return;
    }

    throttle.lastWriteMs = recvTsMs;
    throttle.lastTopKey = topKey;

    this.emitEvent(rec);
  }

  private maybeEmitSpotProxyTick(
    asset: "BTC" | "ETH",
    mid: number,
    recvTsMs: number,
    exchangeTsMs: number | null
  ): void {
    // When real 1s BRTI is actively streaming, skip redundant proxy index ticks
    if (
      this.indexMode === "BRTI_REAL" &&
      recvTsMs - this.lastRealBrtiTickAtMs < 10_000
    ) {
      return;
    }
    const last = this.lastProxyTickByAsset.get(asset) ?? 0;
    if (recvTsMs - last < this.config.coinbaseProxyTickIntervalMs) return;
    if (!this.deltaFilter.shouldEmit(`proxy:${asset}`, String(mid), recvTsMs)) {
      return;
    }
    this.lastProxyTickByAsset.set(asset, recvTsMs);

    const eligibility = resolveIndexEligibility("COINBASE_SPOT_PROXY");
    const rec: IndexTickRecord = {
      schema_version: ANCLA_FASE1_SCHEMA_VERSION,
      event_type: "index_tick",
      boot_id: this.bootId,
      recv_ts_ms: recvTsMs,
      exchange_ts_ms: exchangeTsMs,
      clock_skew_ms: exchangeTsMs !== null ? recvTsMs - exchangeTsMs : null,
      asset,
      index_id: asset === "BTC" ? "COINBASE_BTC_USD_MID" : "COINBASE_ETH_USD_MID",
      source: "COINBASE_SPOT_PROXY",
      index_mode: eligibility.index_mode,
      approval_eligible: eligibility.approval_eligible,
      value: mid,
      avg_60s_value: null,
      event_ticker: null,
      maturity_ts_ms: null,
    };
    this.emitEvent(rec);
  }
}
