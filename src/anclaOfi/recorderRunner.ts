/**
 * Ancla-OFI + Escalera — Fase 1 Standalone Disk Data Recorder (NO STRATEGIES).
 *
 * Strictly read-only market data collection:
 * - Zero order placement (no live or paper orders).
 * - Zero modifications to existing Kalshi 15m / Coinbase S1/S2 / /admin Caja Negra.
 * - Runs in an isolated Node.js process with explicit --max-old-space-size and
 *   measures combined RAM (recorder + main kalshi-bot-v2 process) periodically.
 * - Honest index classification: marks index_mode = "SOLO_RECOLECCION" and
 *   approval_eligible = false whenever raw 1s CF Benchmarks BRTI WS is unavailable.
 */

import crypto from "crypto";
import { DiskJournal } from "./diskJournal.js";
import {
  computeAffectedWindowIds,
  FeedGapWatchdog,
  sampleCombinedMemoryUsage,
} from "./gapAndRamMonitor.js";
import {
  calculateKalshiSingleFillFee,
  normalizeKalshiFeeType,
  type KalshiFeeType,
} from "./kalshiFees.js";
import {
  ANCLA_FASE1_SCHEMA_VERSION,
  type CoinbaseBookRecord,
  type CoinbaseTradeRecord,
  type DataGapRecord,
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
  enableCoinbaseWs: boolean;
}

export function createDefaultRecorderConfig(
  overrides: Partial<Fase1RecorderConfig> = {}
): Fase1RecorderConfig {
  const envDataDir = process.env.ANCLA_DATA_DIR || "data/ancla-ofi-fase1";
  const envMaxOldSpace = Number(process.env.ANCLA_RECORDER_MAX_OLD_SPACE_MB || "64");
  const envPlanLimit = Number(process.env.RENDER_PLAN_MEMORY_MB || "512");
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
    coinbaseRestBookPollMs: 2_000,
    memoryAndGapCheckMs: 5_000,
    coinbaseBookMinIntervalMs: 500,
    coinbaseProxyTickIntervalMs: 1_000,
    enableCoinbaseWs: true,
    ...overrides,
  };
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

interface ActiveMarketInfo {
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  floorStrike: number | null;
  closeTimeMs: number | null;
}

interface LocalOrderBook {
  bids: Map<number, number>;
  asks: Map<number, number>;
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
    // Sort descending so [0] is strictly best bid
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

/**
 * Unwraps Kalshi /trade-api/v2/live_data/events/{event_ticker} payloads where
 * `timeseries`, `coin`, and `maturity_ts_ms` reside inside `live_data.details`.
 */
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

export class AnclaFase1Recorder {
  public readonly config: Fase1RecorderConfig;
  public readonly bootId: string;
  public readonly journal: DiskJournal;
  public readonly watchdog: FeedGapWatchdog;

  private running = false;
  private indexMode: IndexMode = "SOLO_RECOLECCION";
  private approvalEligible = false;

  private readonly timers: NodeJS.Timeout[] = [];
  private activeMarkets: ActiveMarketInfo[] = [];
  private readonly activeEventBySeries = new Map<string, string>();
  private readonly seenKalshiTrades = new BoundedIdSet(500);
  private readonly seenCoinbaseTrades = new BoundedIdSet(1000);
  private readonly lastLiveDataTsByEvent = new Map<string, number>();
  private readonly lastProxyTickByAsset = new Map<"BTC" | "ETH", number>();
  private readonly latestSpotMidByAsset = new Map<"BTC" | "ETH", number>();
  private readonly coinbaseBooks = new Map<string, LocalOrderBook>();

  private cbWs: WebSocket | null = null;
  private cbReconnectTimer: NodeJS.Timeout | null = null;
  private cbReconnectAttempt = 0;

  private lastMemorySample: MemorySampleRecord | null = null;
  private peakRecorderRssMb = 0;
  private peakCombinedRssMb = 0;

  constructor(configOverrides: Partial<Fase1RecorderConfig> = {}) {
    this.config = createDefaultRecorderConfig(configOverrides);
    this.bootId = `fase1_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    this.journal = new DiskJournal(this.config.dataDir, this.bootId);
    this.watchdog = new FeedGapWatchdog(this.bootId, {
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

  public getMemorySummary(): {
    lastSample: MemorySampleRecord | null;
    peakRecorderRssMb: number;
    peakCombinedRssMb: number;
  } {
    return {
      lastSample: this.lastMemorySample,
      peakRecorderRssMb: this.peakRecorderRssMb,
      peakCombinedRssMb: this.peakCombinedRssMb,
    };
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const nowMs = Date.now();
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
      this.journal.append(gapRec);
    }

    this.emitLifecycle("PROCESS_START", {
      data_dir: this.journal.dataDir,
      kalshi_series: this.config.kalshiSeries,
      coinbase_spot_products: this.config.coinbaseSpotProducts,
      coinbase_perp_products: this.config.coinbasePerpProducts,
      max_old_space_mb: this.config.maxOldSpaceMb,
      render_plan_limit_mb: this.config.renderPlanLimitMb,
      strategies_enabled: false,
      paper_orders_enabled: false,
      live_orders_enabled: false,
    });

    this.emitLifecycle("INDEX_MODE_STATUS", {
      index_mode: this.indexMode,
      approval_eligible: this.approvalEligible,
      reason:
        "Raw 1s Kalshi CF Benchmarks WS (cfbenchmarks_value) requires authenticated RSA WS handshake; collecting Kalshi official 60s rolling average REST (/live_data/events) + Coinbase spot proxy in SOLO_RECOLECCION mode.",
    });

    // Initial memory sample right after startup
    this.sampleMemoryAndCheckGaps();

    // Bootstrap Coinbase REST books & start WS immediately so spot price is ready for KXBTCD strike selection
    await this.bootstrapCoinbaseRestBooks();
    if (this.config.enableCoinbaseWs) {
      this.connectCoinbaseWs();
    }

    // Immediate initial polls for Kalshi fees, markets/floor_strike, L2, trades, and live_data
    await this.pollKalshiSeriesFees();
    await this.pollKalshiMarketsMeta();
    await Promise.all([
      this.pollKalshiL2Orderbooks(),
      this.pollKalshiPublicTrades(),
      this.pollKalshiLiveData(),
    ]);

    // Periodic loops (all guard against overlap and errors)
    this.timers.push(
      setInterval(() => {
        void this.pollKalshiSeriesFees();
      }, this.config.seriesFeesPollMs),
      setInterval(() => {
        void this.pollKalshiMarketsMeta();
      }, this.config.marketsMetaPollMs),
      setInterval(() => {
        void this.pollKalshiL2Orderbooks();
      }, this.config.kalshiL2PollMs),
      setInterval(() => {
        void this.pollKalshiPublicTrades();
      }, this.config.kalshiTradesPollMs),
      setInterval(() => {
        void this.pollKalshiLiveData();
      }, this.config.kalshiLiveDataPollMs),
      setInterval(() => {
        void this.bootstrapCoinbaseRestBooks();
      }, this.config.coinbaseRestBookPollMs),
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

    this.sampleMemoryAndCheckGaps();

    const stats = this.journal.getStats();
    this.emitLifecycle("PROCESS_STOP", {
      clean: true,
      reason,
      total_events_written: stats.totalEventsWritten,
      counts_by_stream: stats.countsByStream,
      peak_recorder_rss_mb: this.peakRecorderRssMb,
      peak_combined_rss_mb: this.peakCombinedRssMb,
    });
    this.journal.closeClean(Date.now(), this.indexMode);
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
    this.journal.append(rec);
  }

  private recordFeedTick(feedId: string, recvTsMs: number): void {
    const gap = this.watchdog.recordTick(feedId, recvTsMs);
    if (gap) {
      this.journal.append(gap);
    }
  }

  private sampleMemoryAndCheckGaps(): void {
    const nowMs = Date.now();
    const sample = sampleCombinedMemoryUsage({
      bootId: this.bootId,
      maxOldSpaceMb: this.config.maxOldSpaceMb,
      renderPlanLimitMb: this.config.renderPlanLimitMb,
      nowMs,
    });
    this.lastMemorySample = sample;
    if (sample.recorder_rss_mb > this.peakRecorderRssMb) {
      this.peakRecorderRssMb = sample.recorder_rss_mb;
    }
    if (sample.combined_rss_mb > this.peakCombinedRssMb) {
      this.peakCombinedRssMb = sample.combined_rss_mb;
    }
    this.journal.append(sample);

    const gaps = this.watchdog.checkSilence(nowMs);
    for (const g of gaps) {
      this.journal.append(g);
    }

    this.journal.heartbeat(nowMs, this.indexMode);
  }

  private async fetchJson(url: string, timeoutMs = 8_000): Promise<Record<string, unknown> | null> {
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
        this.fetchJson(`${KALSHI_PUBLIC_API_BASE}/series/${encodeURIComponent(seriesTicker)}`),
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
      this.journal.append(rec);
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

      // Sort by earliest upcoming close_time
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

      // For multi-strike hourly ladder (KXBTCD), pick strikes nearest to current BTC spot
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
          status: String(m.status || ""),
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
          yes_bid_dollars: toFiniteNumber(m.yes_bid_dollars),
          yes_ask_dollars: toFiniteNumber(m.yes_ask_dollars),
          no_bid_dollars: toFiniteNumber(m.no_bid_dollars),
          no_ask_dollars: toFiniteNumber(m.no_ask_dollars),
          last_price_dollars: toFiniteNumber(m.last_price_dollars),
          volume_fp: toFiniteNumber(m.volume_fp),
          open_interest_fp: toFiniteNumber(m.open_interest_fp),
        };
        this.journal.append(rec);

        nextActive.push({
          seriesTicker,
          eventTicker,
          ticker,
          floorStrike,
          closeTimeMs: parseIsoTimestampMs(m.close_time),
        });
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
          recv_ts_ms: Date.now(),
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
        this.journal.append(rec);
        anySuccess = true;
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
          this.journal.append(rec);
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
        this.journal.append(rec);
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
          true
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
        // Subscribe to lightweight ticker (real-time BBO) + market_trades only.
        // 10-level L2 depth is polled via REST /product_book?limit=10 to avoid Coinbase's
        // multi-megabyte full-book WS level2 snapshot that spikes native RSS by ~45 MB on 512 MB plans.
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

    if (channel === "l2_data" || channel === "level2") {
      for (const ev of events) {
        const productId = String(ev.product_id || "");
        const evType = String(ev.type || "");
        const updates = Array.isArray(ev.updates)
          ? (ev.updates as Array<Record<string, unknown>>)
          : [];
        if (!productId || updates.length === 0) continue;

        let book = this.coinbaseBooks.get(productId);
        if (!book) {
          book = {
            bids: new Map<number, number>(),
            asks: new Map<number, number>(),
            lastWriteMs: 0,
            lastTopKey: "",
          };
          this.coinbaseBooks.set(productId, book);
        }

        if (evType === "snapshot") {
          book.bids.clear();
          book.asks.clear();
        }

        for (const u of updates) {
          const side = String(u.side || "");
          const p = toFiniteNumber(u.price_level);
          const q = toFiniteNumber(u.new_quantity);
          if (p === null || q === null) continue;
          const targetMap = side === "bid" ? book.bids : book.asks;
          if (q <= 0) {
            targetMap.delete(p);
          } else {
            targetMap.set(p, q);
          }
        }

        // Prune local L2 book strictly to top 20 levels per side so RAM never grows!
        const topBids = [...book.bids.entries()]
          .sort((a, b) => b[0] - a[0])
          .slice(0, 20);
        const topAsks = [...book.asks.entries()]
          .sort((a, b) => a[0] - b[0])
          .slice(0, 20);
        if (book.bids.size > 40) {
          book.bids = new Map(topBids);
        }
        if (book.asks.size > 40) {
          book.asks = new Map(topAsks);
        }

        this.recordCoinbaseBookSnapshot(
          productId,
          "level2",
          topBids.slice(0, 10),
          topAsks.slice(0, 10),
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
            side: String(tr.side || ""),
            price,
            size,
          };
          this.journal.append(rec);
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

    let bookState = this.coinbaseBooks.get(productId);
    if (!bookState) {
      bookState = {
        bids: new Map(bids),
        asks: new Map(asks),
        lastWriteMs: 0,
        lastTopKey: "",
      };
      this.coinbaseBooks.set(productId, bookState);
    }

    const topKey = `${bestBid ?? ""}|${bestAsk ?? ""}`;
    const elapsed = recvTsMs - bookState.lastWriteMs;
    const shouldWrite =
      forceWrite ||
      elapsed >= this.config.coinbaseBookMinIntervalMs ||
      (topKey !== bookState.lastTopKey && elapsed >= 200);

    if (!shouldWrite) return;

    bookState.lastWriteMs = recvTsMs;
    bookState.lastTopKey = topKey;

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
    this.journal.append(rec);
  }

  private maybeEmitSpotProxyTick(
    asset: "BTC" | "ETH",
    mid: number,
    recvTsMs: number,
    exchangeTsMs: number | null
  ): void {
    const last = this.lastProxyTickByAsset.get(asset) ?? 0;
    if (recvTsMs - last < this.config.coinbaseProxyTickIntervalMs) return;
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
    this.journal.append(rec);
  }
}
