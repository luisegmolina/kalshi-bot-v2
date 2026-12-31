/**
 * Ancla-OFI + Escalera — Fase 2 Standalone PAPER/SHADOW Engine.
 *
 * Runs in an isolated Node.js process (`--max-old-space-size=80 --max-semi-space-size=4`),
 * wrapping the Fase 1 recorder (gzip rotation + unchanged delta filtering + 120 MB disk guard)
 * and executing strictly PAPER/SHADOW strategies:
 * - CKS (2014) OFI_norm calculated STRICTLY on `coinbase_book` BBO updates (never `coinbase_trade_1s`).
 * - Fat-tailed Student-t binary fair value anchored to live 1s BRTI (`BRTI_REAL`).
 * - Ancla-OFI 15m Maker (`KXBTC15M`, `KXETH15M`) + Escalera (`KXBTCD` arb & RV).
 * - 500ms-latency Maker paper simulator with queue penetration, markouts +5s/+30s/+60s,
 *   verified official Kalshi fee rounding, Brier calibration, and 10% Max DD Total Halt.
 * - 28-day calendar (7d tuning + Day-10 early-rejection checkpoint + 21d frozen).
 *
 * HARD ARCHITECTURAL GUARANTEE: Zero live order placement code exists in this module.
 */

import fs from "fs";
import path from "path";
import { readJournalSummary } from "./diskJournal.js";
import { computeAffectedWindowIds } from "./gapAndRamMonitor.js";
import type { KalshiFeeType } from "./kalshiFees.js";
import {
  DEFAULT_PAPER_SIM_CONFIG,
  PaperMakerSimulator,
  type PaperBookSnapshot,
  type PaperSimulatorConfig,
  type SimulatedPaperOrder,
} from "./paperSimulator.js";
import {
  AnchorVolatilityTracker,
  CksBboOfiTracker,
  computeFractionalKellyContracts,
  DEFAULT_ANCLA_FASE2_PARAMS,
  evaluateAnclaOfiSignal,
  evaluateEscaleraLadderSignals,
  type AnclaFase2StrategyParams,
  type LadderStrikeSnapshot,
  type OfiSnapshot,
} from "./quantModels.js";
import {
  AnclaFase1Recorder,
  KALSHI_PUBLIC_API_BASE,
  type Fase1RecorderConfig,
} from "./recorderRunner.js";
import type {
  AnyRecordedEvent,
  CoinbaseBookRecord,
  DataGapRecord,
  IndexTickRecord,
  KalshiL2Record,
  KalshiMarketMetaRecord,
  KalshiSeriesFeesRecord,
  KalshiTradeRecord,
} from "./recorderTypes.js";
import {
  evaluateFase2Validation,
  loadOrInitCalendar,
  type Fase2EvaluationReport,
  type ValidationCalendarState,
} from "./validationCalendar.js";

export interface Fase2EngineConfig {
  recorder: Partial<Fase1RecorderConfig>;
  strategy: Partial<AnclaFase2StrategyParams>;
  simulator: Partial<PaperSimulatorConfig>;
  settlementPollMs: number;
  reportSaveIntervalMs: number;
}

interface MarketMetaCache {
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  floorStrike: number | null;
  closeTimeMs: number | null;
}

interface AnchorState {
  value: number;
  avg60sValue: number | null;
  source: IndexTickRecord["source"];
  tsMs: number;
}

export class AnclaFase2PaperEngine {
  public readonly recorder: AnclaFase1Recorder;
  public readonly strategyParams: AnclaFase2StrategyParams;
  public readonly ofiTracker: CksBboOfiTracker;
  public readonly volTracker: AnchorVolatilityTracker;
  public readonly simulator: PaperMakerSimulator;
  public readonly calendar: ValidationCalendarState;

  private readonly settlementPollMs: number;
  private readonly reportSaveIntervalMs: number;
  private readonly ledgerPath: string;
  private readonly reportPath: string;

  private running = false;
  private settlementTimer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;
  private onAutoStopCallback?: (reason: string) => void;

  private readonly seriesFees = new Map<
    string,
    { feeType: KalshiFeeType; feeMultiplier: number }
  >();
  private readonly marketMeta = new Map<string, MarketMetaCache>();
  private readonly latestAnchor = new Map<"BTC" | "ETH", AnchorState>();
  private readonly ladderBooks = new Map<string, LadderStrikeSnapshot>();
  private readonly contaminatedWindows15m = new Set<string>();
  private readonly contaminatedWindows1h = new Set<string>();

  private totalIndexTicks = 0;
  private brtiRealTicks = 0;
  private discardedRestIndexTicks = 0;
  private brtiLatencySumMs = 0;
  private brtiLatencyCount = 0;
  private dataGapsTotal = 0;
  private nonCriticalDataGapsTotal = 0;
  private bboUpdatesProcessedForOfi = 0;

  constructor(
    config: Partial<Fase2EngineConfig> = {},
    onAutoStop?: (reason: string) => void
  ) {
    this.strategyParams = {
      ...DEFAULT_ANCLA_FASE2_PARAMS,
      ...(config.strategy ?? {}),
    };
    this.settlementPollMs = config.settlementPollMs ?? 20_000;
    this.reportSaveIntervalMs = config.reportSaveIntervalMs ?? 60_000;
    this.onAutoStopCallback = onAutoStop;

    this.ofiTracker = new CksBboOfiTracker(this.strategyParams.ofiWindowMs);
    this.volTracker = new AnchorVolatilityTracker(360);
    this.simulator = new PaperMakerSimulator({
      ...DEFAULT_PAPER_SIM_CONFIG,
      makerLatencyMs: this.strategyParams.makerLatencyMs,
      orderTtlMs: this.strategyParams.orderTtlMs,
      accountPrecision: this.strategyParams.accountPrecision,
      ...(config.simulator ?? {}),
    });

    this.recorder = new AnclaFase1Recorder({
      maxOldSpaceMb: 80,
      minFreeDiskMb: 120,
      ...(config.recorder ?? {}),
      onCoinbaseBbo: (bbo) => this.handleCoinbaseBbo(bbo),
      onEvent: (ev) => this.handleRecordedEvent(ev),
      onDiskGuardStop: (info) => {
        this.saveReportToDisk();
        if (this.onAutoStopCallback) {
          this.onAutoStopCallback(
            `disk_guard_below_${info.minFreeDiskMb}mb_avail_${info.availMb}mb`
          );
        }
      },
    });

    this.calendar = loadOrInitCalendar(
      this.recorder.journal.dataDir,
      this.strategyParams
    );
    this.ledgerPath = path.join(
      this.recorder.journal.dataDir,
      "ancla-fase2-paper-ledger.ndjson"
    );
    this.reportPath = path.join(
      this.recorder.journal.dataDir,
      "ancla-fase2-report.json"
    );
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.recorder.start();
    this.saveReportToDisk();

    this.settlementTimer = setInterval(() => {
      void this.pollPendingSettlements();
    }, this.settlementPollMs);

    this.reportTimer = setInterval(() => {
      this.saveReportToDisk();
    }, this.reportSaveIntervalMs);
  }

  public async stop(reason = "requested_stop"): Promise<Fase2EvaluationReport> {
    if (this.settlementTimer) {
      clearInterval(this.settlementTimer);
      this.settlementTimer = null;
    }
    if (this.reportTimer) {
      clearInterval(this.reportTimer);
      this.reportTimer = null;
    }
    this.running = false;
    await this.recorder.stop(reason);
    return this.saveReportToDisk();
  }

  public getOfiSnapshots(nowMs = Date.now()): {
    btc: OfiSnapshot | null;
    eth: OfiSnapshot | null;
    bboUpdatesProcessed: number;
    ofiSource: "coinbase_book_bbo_only";
  } {
    return {
      btc: this.ofiTracker.getSnapshot("BTC-USD", nowMs),
      eth: this.ofiTracker.getSnapshot("ETH-USD", nowMs),
      bboUpdatesProcessed: this.bboUpdatesProcessedForOfi,
      ofiSource: "coinbase_book_bbo_only",
    };
  }

  public buildReport(nowMs = Date.now()): Fase2EvaluationReport {
    const mem = this.recorder.getMemorySummary();
    const elapsedSec = Math.max(1, this.recorder.getElapsedSec(nowMs));
    const journalSummary = readJournalSummary(this.recorder.journal.dataDir);
    const projectedDiskMbPerDay =
      journalSummary.total_bytes > 0
        ? Number(
            (
              ((journalSummary.total_bytes * (86_400 / elapsedSec)) /
                (1024 * 1024))
            ).toFixed(2)
          )
        : null;

    const indexModeInfo = this.recorder.getIndexMode();
    const diskGuard = this.recorder.getDiskGuardState();
    const brtiAvgLatencyMs =
      this.brtiLatencyCount > 0
        ? Number((this.brtiLatencySumMs / this.brtiLatencyCount).toFixed(2))
        : null;

    const metrics = this.simulator.getMetrics(this.calendar.tuning_end_ms);

    return evaluateFase2Validation({
      calendar: this.calendar,
      nowMs,
      indexMode: indexModeInfo.index_mode,
      approvalEligible: indexModeInfo.approval_eligible,
      brtiRealTicks: this.brtiRealTicks,
      totalIndexTicks: this.totalIndexTicks,
      brtiAvgLatencyMs,
      recorderRssPeakMb: mem.peakRecorderRssMb,
      combinedRssPeakMb: mem.peakCombinedRssMb,
      diskAvailMb: mem.diskSpace?.avail_mb ?? null,
      diskProjectedMbPerDay: projectedDiskMbPerDay,
      diskGuardTriggered: diskGuard.triggered,
      dataGapsTotal: this.dataGapsTotal,
      nonCriticalDataGapsTotal: this.nonCriticalDataGapsTotal,
      discardedRestIndexTicks: this.discardedRestIndexTicks,
      paperMetrics: metrics,
    });
  }

  public saveReportToDisk(nowMs = Date.now()): Fase2EvaluationReport {
    const report = this.buildReport(nowMs);
    try {
      fs.mkdirSync(this.recorder.journal.dataDir, { recursive: true });
      const tmp = `${this.reportPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2), "utf8");
      fs.renameSync(tmp, this.reportPath);
    } catch {
      // Never crash on report write
    }
    return report;
  }

  private appendLedger(eventType: string, payload: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.recorder.journal.dataDir, { recursive: true });
      const line = JSON.stringify({
        ts_ms: Date.now(),
        event: eventType,
        paper_only: true,
        ...payload,
      });
      fs.appendFileSync(this.ledgerPath, `${line}\n`, "utf8");
    } catch {
      // Ignore ledger write errors
    }
  }

  /**
   * STRICT REQUIREMENT #1: OFI_norm is fed EXCLUSIVELY from `coinbase_book` BBO updates.
   * `coinbase_trade_1s` is NEVER passed to `ofiTracker`.
   */
  private handleCoinbaseBbo(bbo: CoinbaseBookRecord): void {
    if (bbo.kind !== "spot") return;
    if (bbo.product_id !== "BTC-USD" && bbo.product_id !== "ETH-USD") return;
    this.ofiTracker.onCoinbaseBookBbo(bbo);
    this.bboUpdatesProcessedForOfi += 1;
  }

  private handleRecordedEvent(ev: AnyRecordedEvent): void {
    switch (ev.event_type) {
      case "index_tick":
        this.onIndexTick(ev);
        break;
      case "kalshi_series_fees":
        this.onSeriesFees(ev);
        break;
      case "kalshi_market_meta":
        this.onMarketMeta(ev);
        break;
      case "kalshi_l2":
        this.onKalshiL2(ev);
        break;
      case "kalshi_trade":
        this.onKalshiTrade(ev);
        break;
      case "data_gap":
        this.onDataGap(ev);
        break;
      default:
        // Note: coinbase_trade_1s is intentionally NOT fed into OFI_norm!
        break;
    }
  }

  private onIndexTick(ev: IndexTickRecord): void {
    const prev = this.latestAnchor.get(ev.asset);
    // Prefer real 1s BRTI over REST 60s avg or proxy when real 1s BRTI is fresh (<10s)
    const prevIsFreshReal =
      prev &&
      prev.source === "KALSHI_WS_CFBENCHMARKS_1S" &&
      ev.recv_ts_ms - prev.tsMs < 10_000;

    // Discard redundant REST/proxy ticks BEFORE incrementing totalIndexTicks so they do not
    // artificially dilute brtiRealCoveragePct when 1s WS BRTI_REAL is live and fresh.
    if (prevIsFreshReal && ev.source !== "KALSHI_WS_CFBENCHMARKS_1S") {
      this.discardedRestIndexTicks += 1;
      return;
    }

    this.totalIndexTicks += 1;
    if (ev.source === "KALSHI_WS_CFBENCHMARKS_1S") {
      this.brtiRealTicks += 1;
      if (ev.clock_skew_ms !== null && ev.clock_skew_ms >= 0 && ev.clock_skew_ms < 60_000) {
        this.brtiLatencySumMs += ev.clock_skew_ms;
        this.brtiLatencyCount += 1;
      }
    }

    this.latestAnchor.set(ev.asset, {
      value: ev.value,
      avg60sValue: ev.avg_60s_value ?? prev?.avg60sValue ?? null,
      source: ev.source,
      tsMs: ev.recv_ts_ms,
    });
    this.volTracker.recordPrice(ev.asset, ev.value, ev.recv_ts_ms);
  }

  private onSeriesFees(ev: KalshiSeriesFeesRecord): void {
    this.seriesFees.set(ev.series_ticker, {
      feeType: ev.fee_type,
      feeMultiplier: ev.fee_multiplier,
    });
  }

  private onMarketMeta(ev: KalshiMarketMetaRecord): void {
    const closeTimeMs = ev.close_time ? Date.parse(ev.close_time) : null;
    this.marketMeta.set(ev.ticker, {
      seriesTicker: ev.series_ticker,
      eventTicker: ev.event_ticker,
      ticker: ev.ticker,
      floorStrike: ev.floor_strike,
      closeTimeMs: Number.isFinite(closeTimeMs) ? closeTimeMs : null,
    });
    // Keep cache bounded
    if (this.marketMeta.size > 400) {
      const oldest = this.marketMeta.keys().next().value;
      if (oldest) this.marketMeta.delete(oldest);
    }
  }

  private onDataGap(ev: DataGapRecord): void {
    // Filter out feeds NOT consumed by Ancla-OFI Fase 2 so they never inflate dataGapsTotal
    // or contaminate trading windows (kept separately in nonCriticalDataGapsTotal telemetry):
    // - coinbase_perp_ws (CDE nano futures not used by Ancla-OFI)
    // - kalshi_live_data (60s REST fallback, redundant while 1s BRTI_REAL WS is active)
    const isUnusedPerpFeed = ev.feed_id === "coinbase_perp_ws";
    const isRedundantLiveDataFeed =
      ev.feed_id === "kalshi_live_data" && this.recorder.getIndexMode().index_mode === "BRTI_REAL";
    if (isUnusedPerpFeed || isRedundantLiveDataFeed) {
      this.nonCriticalDataGapsTotal += 1;
      return;
    }

    this.dataGapsTotal += 1;
    for (const w of ev.affected_windows_15m) this.contaminatedWindows15m.add(w);
    for (const w of ev.affected_windows_1h) this.contaminatedWindows1h.add(w);
    // Bound set sizes
    while (this.contaminatedWindows15m.size > 500) {
      const first = this.contaminatedWindows15m.values().next().value;
      if (first) this.contaminatedWindows15m.delete(first);
    }
    while (this.contaminatedWindows1h.size > 200) {
      const first = this.contaminatedWindows1h.values().next().value;
      if (first) this.contaminatedWindows1h.delete(first);
    }
    for (const meta of this.marketMeta.values()) {
      this.simulator.markWindowContaminated(meta.eventTicker);
    }
  }

  private isWindowClean(nowMs: number, bucketMinutes: 15 | 60): boolean {
    const [currentWin] = computeAffectedWindowIds(nowMs, nowMs, bucketMinutes);
    if (!currentWin) return true;
    return bucketMinutes === 15
      ? !this.contaminatedWindows15m.has(currentWin)
      : !this.contaminatedWindows1h.has(currentWin);
  }

  private onKalshiL2(ev: KalshiL2Record): void {
    const book: PaperBookSnapshot = {
      ticker: ev.ticker,
      recvTsMs: ev.recv_ts_ms,
      yesBids: ev.yes_bids,
      noBids: ev.no_bids,
      bestYesBid: ev.best_yes_bid,
      bestYesAsk: ev.best_yes_ask,
      bestNoBid: ev.best_no_bid,
      bestNoAsk: ev.best_no_ask,
    };

    const transitions = this.simulator.onBookUpdate(book);
    for (const o of transitions) {
      this.appendLedger(`ORDER_${o.status}`, { order: o });
    }

    if (this.simulator.isHalted()) return;

    const meta = this.marketMeta.get(ev.ticker);
    if (!meta || meta.floorStrike === null || meta.closeTimeMs === null) return;
    const tauSec = (meta.closeTimeMs - ev.recv_ts_ms) / 1000;
    if (tauSec <= 0) return;

    const feeSpec = this.seriesFees.get(ev.series_ticker) ?? {
      feeType: "quadratic" as KalshiFeeType,
      feeMultiplier: 1,
    };
    const indexModeInfo = this.recorder.getIndexMode();

    // --- Strategy A: Ancla-OFI 15m (KXBTC15M / KXETH15M) ---
    if (ev.series_ticker === "KXBTC15M" || ev.series_ticker === "KXETH15M") {
      if (!this.isWindowClean(ev.recv_ts_ms, 15)) return;
      const asset: "BTC" | "ETH" = ev.series_ticker.includes("ETH") ? "ETH" : "BTC";
      const anchor = this.latestAnchor.get(asset);
      if (!anchor || ev.recv_ts_ms - anchor.tsMs > 15_000) return;

      const productId = asset === "ETH" ? "ETH-USD" : "BTC-USD";
      const ofi = this.ofiTracker.getSnapshot(productId, ev.recv_ts_ms);
      const vol = this.volTracker.getSigmaPerSqrtSec(asset);

      const proposal = evaluateAnclaOfiSignal({
        seriesTicker: ev.series_ticker,
        eventTicker: meta.eventTicker,
        ticker: ev.ticker,
        floorStrike: meta.floorStrike,
        anchorPrice: anchor.value,
        avg60sValue: anchor.avg60sValue,
        tauSec,
        sigma1s: vol.sigma1s,
        bestYesBid: ev.best_yes_bid,
        bestYesAsk: ev.best_yes_ask,
        bestNoBid: ev.best_no_bid,
        bestNoAsk: ev.best_no_ask,
        ofi,
        feeType: feeSpec.feeType,
        feeMultiplier: feeSpec.feeMultiplier,
        params: this.strategyParams,
      });

      if (proposal) {
        this.trySubmitPaperProposal(
          proposal,
          book,
          feeSpec,
          indexModeInfo.index_mode,
          indexModeInfo.approval_eligible,
          ev.recv_ts_ms
        );
      }
      return;
    }

    // --- Strategy B: Escalera KXBTCD Hourly Ladder ---
    if (ev.series_ticker === "KXBTCD") {
      if (!this.isWindowClean(ev.recv_ts_ms, 60)) return;
      this.ladderBooks.set(ev.ticker, {
        seriesTicker: ev.series_ticker,
        eventTicker: meta.eventTicker,
        ticker: ev.ticker,
        floorStrike: meta.floorStrike,
        tauSec,
        bestYesBid: ev.best_yes_bid,
        bestYesAsk: ev.best_yes_ask,
        bestNoBid: ev.best_no_bid,
        bestNoAsk: ev.best_no_ask,
      });
      if (this.ladderBooks.size > 40) {
        const oldest = this.ladderBooks.keys().next().value;
        if (oldest) this.ladderBooks.delete(oldest);
      }

      const anchor = this.latestAnchor.get("BTC");
      if (!anchor || ev.recv_ts_ms - anchor.tsMs > 15_000) return;
      const ofi = this.ofiTracker.getSnapshot("BTC-USD", ev.recv_ts_ms);
      const vol = this.volTracker.getSigmaPerSqrtSec("BTC");

      const sameEventStrikes = [...this.ladderBooks.values()].filter(
        (s) => s.eventTicker === meta.eventTicker
      );
      const proposals = evaluateEscaleraLadderSignals({
        strikes: sameEventStrikes,
        anchorPrice: anchor.value,
        avg60sValue: anchor.avg60sValue,
        sigma1s: vol.sigma1s,
        ofi,
        feeType: feeSpec.feeType,
        feeMultiplier: feeSpec.feeMultiplier,
        params: this.strategyParams,
      });

      for (const p of proposals) {
        if (p.ticker !== ev.ticker) continue;
        this.trySubmitPaperProposal(
          p,
          book,
          feeSpec,
          indexModeInfo.index_mode,
          indexModeInfo.approval_eligible,
          ev.recv_ts_ms
        );
      }
    }
  }

  private trySubmitPaperProposal(
    proposal: NonNullable<ReturnType<typeof evaluateAnclaOfiSignal>>,
    book: PaperBookSnapshot,
    feeSpec: { feeType: KalshiFeeType; feeMultiplier: number },
    indexMode: "BRTI_REAL" | "SOLO_RECOLECCION",
    approvalEligible: boolean,
    nowMs: number
  ): SimulatedPaperOrder | null {
    const can = this.simulator.canAcceptNewOrder(nowMs, proposal.ticker);
    if (!can.allowed) return null;

    const sizing = computeFractionalKellyContracts({
      bankrollUsd: this.simulator.getEquityUsd(),
      pFair: proposal.pFair,
      limitPriceUsd: proposal.limitPriceUsd,
      feePerContractUsd: proposal.feePerContractUsd,
      kellyFraction: this.strategyParams.kellyFraction,
      maxRiskPctPerTrade: this.strategyParams.maxRiskPctPerTrade,
      maxContractsPerOrder: this.strategyParams.maxContractsPerOrder,
    });
    if (sizing.contracts <= 0) return null;

    const order = this.simulator.submitOrder({
      proposal,
      contracts: sizing.contracts,
      book,
      feeType: feeSpec.feeType,
      feeMultiplier: feeSpec.feeMultiplier,
      indexMode,
      approvalEligible,
      nowMs,
    });
    if (order) {
      this.appendLedger("ORDER_SUBMITTED", {
        order,
        kelly: sizing,
      });
    }
    return order;
  }

  private onKalshiTrade(ev: KalshiTradeRecord): void {
    const fills = this.simulator.onTradePrint({
      ticker: ev.ticker,
      recvTsMs: ev.recv_ts_ms,
      yesPriceUsd: ev.yes_price_dollars,
      noPriceUsd: ev.no_price_dollars,
      count: ev.count_fp,
    });
    for (const f of fills) {
      this.appendLedger("ORDER_FILLED_TRADE_THROUGH", { order: f });
    }
  }

  private async pollPendingSettlements(): Promise<void> {
    if (!this.running) return;
    const tickers = this.simulator.getPendingSettlementTickers();
    if (tickers.length === 0) return;

    const nowMs = Date.now();
    await Promise.all(
      tickers.map(async (ticker) => {
        const meta = this.marketMeta.get(ticker);
        // Only query settlement endpoint after market close_time
        if (meta?.closeTimeMs && nowMs < meta.closeTimeMs + 5_000) return;
        try {
          const res = await fetch(
            `${KALSHI_PUBLIC_API_BASE}/markets/${encodeURIComponent(ticker)}`,
            {
              headers: {
                Accept: "application/json",
                "User-Agent": "kalshi-bot-v2-ancla-fase2-paper/1.0",
              },
            }
          );
          if (!res.ok) return;
          const json = (await res.json()) as { market?: Record<string, unknown> };
          const result = String(json?.market?.result || "").toLowerCase();
          if (result === "yes" || result === "no") {
            const settled = this.simulator.settleTicker(ticker, result, Date.now());
            for (const s of settled) {
              this.appendLedger("ORDER_SETTLED", { order: s });
            }
            if (settled.length > 0) {
              this.saveReportToDisk();
            }
          }
        } catch {
          // Retry next poll
        }
      })
    );
  }
}
