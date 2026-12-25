/**
 * Realistic 500ms-Latency Maker/Taker Paper Simulator & Risk Governor (Fase 2 — PAPER/SHADOW ONLY).
 *
 * Strictly zero exchange orders! Simulates:
 * - 500ms placement latency (`activeAtMs = submittedAtMs + latencyMs`).
 * - Post-only rejection if opposite ask crosses our bid during the 500ms latency window.
 * - Conservative Maker fills: requires EITHER implied ask strictly crossing below our limit
 *   OR cumulative real Kalshi public trades at/through our price >= initial queue ahead + qty.
 * - Adverse-selection markout at +5s, +30s, +60s after fill.
 * - Official verified Kalshi fee rounding (`calculateKalshiSingleFillFee`, Direct $0.0001).
 * - Hard paper risk limits: daily loss pause (3%) and TOTAL_HALT at >= 10% Max Drawdown.
 */

import {
  calculateKalshiSingleFillFee,
  type KalshiAccountPrecision,
  type KalshiFeeType,
} from "./kalshiFees.js";
import type { ProposedPaperOrder } from "./quantModels.js";
import type { IndexMode } from "./recorderTypes.js";

export type PaperOrderStatus =
  | "PENDING_LATENCY"
  | "RESTING"
  | "FILLED"
  | "CANCELLED_TTL"
  | "REJECTED_POST_ONLY_LATENCY"
  | "CANCELLED_RISK_HALT";

export interface SimulatedPaperOrder {
  orderId: string;
  strategy: ProposedPaperOrder["strategy"];
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  side: "yes" | "no";
  role: "maker" | "taker";
  contracts: number;
  limitPriceUsd: number;
  pFair: number;
  expectedEdgeUsd: number;
  ofiNorm: number;
  ofiSource: "coinbase_book_bbo_only";
  anchorPrice: number;
  floorStrike: number;
  indexModeAtEntry: IndexMode;
  approvalEligibleEntry: boolean;
  submittedAtMs: number;
  activeAtMs: number;
  expiresAtMs: number;
  status: PaperOrderStatus;
  initialQueueAhead: number;
  cumTradeVolAtOrThrough: number;
  filledAtMs: number | null;
  fillPriceUsd: number | null;
  feePaidUsd: number;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  markout5sUsd: number | null;
  markout30sUsd: number | null;
  markout60sUsd: number | null;
  settled: boolean;
  settledAtMs: number | null;
  settlementResult: "yes" | "no" | null;
  realizedPnlUsd: number | null;
  windowContaminated: boolean;
  reason: string;
}

export interface PaperSimulatorConfig {
  initialBankrollUsd: number;
  makerLatencyMs: number;
  orderTtlMs: number;
  maxDailyLossPct: number;
  maxTotalDrawdownPct: number;
  maxConcurrentOpenOrders: number;
  accountPrecision: KalshiAccountPrecision;
}

export const DEFAULT_PAPER_SIM_CONFIG: Readonly<PaperSimulatorConfig> =
  Object.freeze({
    initialBankrollUsd: 500,
    makerLatencyMs: 500,
    orderTtlMs: 30_000,
    maxDailyLossPct: 0.03,
    maxTotalDrawdownPct: 0.1,
    maxConcurrentOpenOrders: 6,
    accountPrecision: "direct",
  });

export interface PaperBookSnapshot {
  ticker: string;
  recvTsMs: number;
  yesBids: Array<[number, number]>;
  noBids: Array<[number, number]>;
  bestYesBid: number | null;
  bestYesAsk: number | null;
  bestNoBid: number | null;
  bestNoAsk: number | null;
}

export interface PaperTradePrint {
  ticker: string;
  recvTsMs: number;
  yesPriceUsd: number | null;
  noPriceUsd: number | null;
  count: number;
}

export interface DailyPaperPnl {
  utcDate: string;
  settledTrades: number;
  wins: number;
  netPnlUsd: number;
  feesUsd: number;
  independentWindows: number;
}

export interface CalibrationBucket {
  bucketLabel: string;
  count: number;
  avgPredictedProb: number;
  realizedWinRate: number;
}

export interface PaperSimMetrics {
  initialBankrollUsd: number;
  equityUsd: number;
  peakEquityUsd: number;
  maxDrawdownPct: number;
  realizedNetPnlUsd: number;
  totalFeesPaidUsd: number;
  totalHaltTriggered: boolean;
  totalHaltReason: string | null;
  dailyLossPausedUtcDate: string | null;
  ordersSubmitted: number;
  ordersFilled: number;
  ordersRejectedPostOnlyLatency: number;
  ordersCancelledTtl: number;
  fillRatePct: number;
  settledCount: number;
  winRatePct: number;
  independentSettledWindows: number;
  independentFrozenCleanWindows: number;
  brierScore: number | null;
  calibrationBuckets: CalibrationBucket[];
  avgMarkout5sUsd: number | null;
  avgMarkout30sUsd: number | null;
  avgMarkout60sUsd: number | null;
  dailyPnl: DailyPaperPnl[];
}

function utcDateKey(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

export class PaperMakerSimulator {
  public readonly config: PaperSimulatorConfig;
  private orderSeq = 0;
  private equityUsd: number;
  private peakEquityUsd: number;
  private maxDrawdownPct = 0;
  private totalFeesPaidUsd = 0;
  private realizedNetPnlUsd = 0;
  private totalHaltTriggered = false;
  private totalHaltReason: string | null = null;
  private dailyLossPausedUtcDate: string | null = null;
  private readonly dailyRealizedPnl = new Map<string, number>();

  private readonly openOrders = new Map<string, SimulatedPaperOrder>();
  private readonly filledPendingSettlement = new Map<string, SimulatedPaperOrder>();
  private readonly settledOrders: SimulatedPaperOrder[] = [];
  private readonly latestMidByTicker = new Map<string, { yesMid: number; noMid: number; tsMs: number }>();

  private ordersSubmitted = 0;
  private ordersFilled = 0;
  private ordersRejectedPostOnlyLatency = 0;
  private ordersCancelledTtl = 0;

  constructor(configOverrides: Partial<PaperSimulatorConfig> = {}) {
    this.config = { ...DEFAULT_PAPER_SIM_CONFIG, ...configOverrides };
    this.equityUsd = this.config.initialBankrollUsd;
    this.peakEquityUsd = this.config.initialBankrollUsd;
  }

  public getEquityUsd(): number {
    return Number(this.equityUsd.toFixed(4));
  }

  public isHalted(): boolean {
    return this.totalHaltTriggered;
  }

  public canAcceptNewOrder(nowMs: number, ticker: string): { allowed: boolean; reason?: string } {
    if (this.totalHaltTriggered) {
      return { allowed: false, reason: `TOTAL_HALT: ${this.totalHaltReason}` };
    }
    const day = utcDateKey(nowMs);
    if (this.dailyLossPausedUtcDate === day) {
      return { allowed: false, reason: "DAILY_LOSS_CAP_REACHED" };
    }
    if (this.openOrders.size >= this.config.maxConcurrentOpenOrders) {
      return { allowed: false, reason: "MAX_CONCURRENT_OPEN_ORDERS" };
    }
    for (const o of this.openOrders.values()) {
      if (o.ticker === ticker) return { allowed: false, reason: "ORDER_ALREADY_OPEN_ON_TICKER" };
    }
    for (const f of this.filledPendingSettlement.values()) {
      if (f.ticker === ticker) return { allowed: false, reason: "POSITION_ALREADY_OPEN_ON_TICKER" };
    }
    return { allowed: true };
  }

  public submitOrder(params: {
    proposal: ProposedPaperOrder;
    contracts: number;
    book: PaperBookSnapshot;
    feeType: KalshiFeeType;
    feeMultiplier: number;
    indexMode: IndexMode;
    approvalEligible: boolean;
    nowMs: number;
  }): SimulatedPaperOrder | null {
    const check = this.canAcceptNewOrder(params.nowMs, params.proposal.ticker);
    if (!check.allowed || params.contracts <= 0) return null;

    this.orderSeq += 1;
    const orderId = `paper_${params.nowMs}_${this.orderSeq}`;
    const queueAhead = this.estimateQueueAhead(
      params.book,
      params.proposal.side,
      params.proposal.limitPriceUsd
    );

    const order: SimulatedPaperOrder = {
      orderId,
      strategy: params.proposal.strategy,
      seriesTicker: params.proposal.seriesTicker,
      eventTicker: params.proposal.eventTicker,
      ticker: params.proposal.ticker,
      side: params.proposal.side,
      role: params.proposal.role,
      contracts: params.contracts,
      limitPriceUsd: params.proposal.limitPriceUsd,
      pFair: params.proposal.pFair,
      expectedEdgeUsd: params.proposal.expectedEdgeUsd,
      ofiNorm: params.proposal.ofiNorm,
      ofiSource: "coinbase_book_bbo_only",
      anchorPrice: params.proposal.anchorPrice,
      floorStrike: params.proposal.floorStrike,
      indexModeAtEntry: params.indexMode,
      approvalEligibleEntry: params.approvalEligible,
      submittedAtMs: params.nowMs,
      activeAtMs: params.nowMs + this.config.makerLatencyMs,
      expiresAtMs: params.nowMs + this.config.makerLatencyMs + this.config.orderTtlMs,
      status: "PENDING_LATENCY",
      initialQueueAhead: queueAhead,
      cumTradeVolAtOrThrough: 0,
      filledAtMs: null,
      fillPriceUsd: null,
      feePaidUsd: 0,
      feeType: params.feeType,
      feeMultiplier: params.feeMultiplier,
      markout5sUsd: null,
      markout30sUsd: null,
      markout60sUsd: null,
      settled: false,
      settledAtMs: null,
      settlementResult: null,
      realizedPnlUsd: null,
      windowContaminated: false,
      reason: params.proposal.reason,
    };

    this.openOrders.set(orderId, order);
    this.ordersSubmitted += 1;
    return order;
  }

  public onBookUpdate(book: PaperBookSnapshot): SimulatedPaperOrder[] {
    const updated: SimulatedPaperOrder[] = [];
    const yesMid =
      book.bestYesBid !== null && book.bestYesAsk !== null
        ? (book.bestYesBid + book.bestYesAsk) / 2
        : book.bestYesBid ?? book.bestYesAsk ?? null;
    if (yesMid !== null) {
      this.latestMidByTicker.set(book.ticker, {
        yesMid,
        noMid: 1 - yesMid,
        tsMs: book.recvTsMs,
      });
    }

    // 1) Advance markouts on already-filled positions
    for (const pos of this.filledPendingSettlement.values()) {
      if (pos.ticker !== book.ticker || pos.filledAtMs === null || pos.fillPriceUsd === null) {
        continue;
      }
      const midObj = this.latestMidByTicker.get(book.ticker);
      if (!midObj) continue;
      const sideMid = pos.side === "yes" ? midObj.yesMid : midObj.noMid;
      const elapsed = book.recvTsMs - pos.filledAtMs;
      if (pos.markout5sUsd === null && elapsed >= 5_000) {
        pos.markout5sUsd = Number((sideMid - pos.fillPriceUsd).toFixed(5));
      }
      if (pos.markout30sUsd === null && elapsed >= 30_000) {
        pos.markout30sUsd = Number((sideMid - pos.fillPriceUsd).toFixed(5));
      }
      if (pos.markout60sUsd === null && elapsed >= 60_000) {
        pos.markout60sUsd = Number((sideMid - pos.fillPriceUsd).toFixed(5));
      }
    }

    // 2) Advance open orders through 500ms latency, post-only checks, fills, and TTL
    for (const [id, o] of [...this.openOrders.entries()]) {
      if (o.ticker !== book.ticker) continue;

      if (book.recvTsMs < o.activeAtMs) {
        continue;
      }

      const sideAsk = o.side === "yes" ? book.bestYesAsk : book.bestNoAsk;

      // Transition PENDING_LATENCY -> RESTING (or Taker immediate fill / Post-only reject)
      if (o.status === "PENDING_LATENCY") {
        if (o.role === "taker") {
          if (sideAsk !== null && sideAsk <= o.limitPriceUsd + 0.005) {
            this.fillOrder(o, sideAsk, book.recvTsMs);
            this.openOrders.delete(id);
            updated.push(o);
          } else {
            o.status = "CANCELLED_TTL";
            this.ordersCancelledTtl += 1;
            this.openOrders.delete(id);
            updated.push(o);
          }
          continue;
        }

        // Maker post-only check after 500ms network latency: if ask already <= limit, exchange rejects post_only!
        if (sideAsk !== null && sideAsk <= o.limitPriceUsd) {
          o.status = "REJECTED_POST_ONLY_LATENCY";
          this.ordersRejectedPostOnlyLatency += 1;
          this.openOrders.delete(id);
          updated.push(o);
          continue;
        }

        // Refresh realistic queue ahead at activation time
        o.initialQueueAhead = this.estimateQueueAhead(book, o.side, o.limitPriceUsd);
        o.status = "RESTING";
      }

      if (o.status === "RESTING") {
        // Check TTL expiry
        if (book.recvTsMs >= o.expiresAtMs) {
          o.status = "CANCELLED_TTL";
          this.ordersCancelledTtl += 1;
          this.openOrders.delete(id);
          updated.push(o);
          continue;
        }

        // Conservative price-cross fill: implied ask strictly crossed BELOW our resting Maker bid
        if (sideAsk !== null && sideAsk < o.limitPriceUsd) {
          this.fillOrder(o, o.limitPriceUsd, book.recvTsMs);
          this.openOrders.delete(id);
          updated.push(o);
        }
      }
    }

    return updated;
  }

  public onTradePrint(trade: PaperTradePrint): SimulatedPaperOrder[] {
    const filled: SimulatedPaperOrder[] = [];
    for (const [id, o] of [...this.openOrders.entries()]) {
      if (o.ticker !== trade.ticker || o.status !== "RESTING") continue;
      if (trade.recvTsMs < o.activeAtMs) continue;

      const sideTradePrice = o.side === "yes" ? trade.yesPriceUsd : trade.noPriceUsd;
      if (sideTradePrice === null) continue;

      // Queue penetration: real trade executed at or below our resting bid price
      if (sideTradePrice <= o.limitPriceUsd + 1e-6) {
        o.cumTradeVolAtOrThrough += trade.count;
        if (o.cumTradeVolAtOrThrough >= o.initialQueueAhead + o.contracts) {
          this.fillOrder(o, o.limitPriceUsd, trade.recvTsMs);
          this.openOrders.delete(id);
          filled.push(o);
        }
      }
    }
    return filled;
  }

  public markWindowContaminated(eventTicker: string): void {
    for (const o of this.openOrders.values()) {
      if (o.eventTicker === eventTicker) o.windowContaminated = true;
    }
    for (const p of this.filledPendingSettlement.values()) {
      if (p.eventTicker === eventTicker) p.windowContaminated = true;
    }
  }

  public getPendingSettlementTickers(): string[] {
    const s = new Set<string>();
    for (const p of this.filledPendingSettlement.values()) s.add(p.ticker);
    return [...s];
  }

  /**
   * Settles all open filled positions on `ticker` given official settlement result ("yes" | "no").
   */
  public settleTicker(
    ticker: string,
    result: "yes" | "no",
    settledAtMs: number
  ): SimulatedPaperOrder[] {
    const settledNow: SimulatedPaperOrder[] = [];

    // Cancel any lingering unfilled resting orders on this ticker
    for (const [id, o] of [...this.openOrders.entries()]) {
      if (o.ticker === ticker) {
        o.status = "CANCELLED_TTL";
        this.ordersCancelledTtl += 1;
        this.openOrders.delete(id);
      }
    }

    for (const [id, pos] of [...this.filledPendingSettlement.entries()]) {
      if (pos.ticker !== ticker) continue;
      const won = pos.side === result;
      const payoutUsd = won ? pos.contracts * 1.0 : 0;
      const entryCostUsd = pos.contracts * (pos.fillPriceUsd ?? pos.limitPriceUsd);
      const netPnlUsd = Number((payoutUsd - entryCostUsd - pos.feePaidUsd).toFixed(6));

      pos.settled = true;
      pos.settledAtMs = settledAtMs;
      pos.settlementResult = result;
      pos.realizedPnlUsd = netPnlUsd;

      this.filledPendingSettlement.delete(id);
      this.settledOrders.push(pos);
      settledNow.push(pos);

      this.equityUsd = Number((this.equityUsd + netPnlUsd).toFixed(6));
      this.realizedNetPnlUsd = Number((this.realizedNetPnlUsd + netPnlUsd).toFixed(6));
      if (this.equityUsd > this.peakEquityUsd) {
        this.peakEquityUsd = this.equityUsd;
      }

      const ddPct =
        this.peakEquityUsd > 0
          ? (this.peakEquityUsd - this.equityUsd) / this.peakEquityUsd
          : 0;
      if (ddPct > this.maxDrawdownPct) {
        this.maxDrawdownPct = ddPct;
      }

      const day = utcDateKey(settledAtMs);
      const prevDayPnl = this.dailyRealizedPnl.get(day) ?? 0;
      const nextDayPnl = prevDayPnl + netPnlUsd;
      this.dailyRealizedPnl.set(day, nextDayPnl);

      // Daily loss cap check (-3% of peak equity)
      if (
        this.peakEquityUsd > 0 &&
        -nextDayPnl / this.peakEquityUsd >= this.config.maxDailyLossPct
      ) {
        this.dailyLossPausedUtcDate = day;
      }

      // Hard Total Halt at >= 10% Max Drawdown
      if (ddPct >= this.config.maxTotalDrawdownPct && !this.totalHaltTriggered) {
        this.totalHaltTriggered = true;
        this.totalHaltReason = `Max Drawdown ${(ddPct * 100).toFixed(2)}% reached >= ${(this.config.maxTotalDrawdownPct * 100).toFixed(1)}% threshold`;
        for (const [oid, o] of [...this.openOrders.entries()]) {
          o.status = "CANCELLED_RISK_HALT";
          this.openOrders.delete(oid);
        }
      }
    }

    return settledNow;
  }

  public getSettledOrders(): readonly SimulatedPaperOrder[] {
    return this.settledOrders;
  }

  public getMetrics(frozenStartMs?: number): PaperSimMetrics {
    const fillRatePct =
      this.ordersSubmitted > 0
        ? Number(((this.ordersFilled / this.ordersSubmitted) * 100).toFixed(2))
        : 0;

    let wins = 0;
    let brierSum = 0;
    const allWindows = new Set<string>();
    const frozenCleanWindows = new Set<string>();
    const byDay = new Map<
      string,
      { trades: number; wins: number; pnl: number; fees: number; windows: Set<string> }
    >();

    const m5: number[] = [];
    const m30: number[] = [];
    const m60: number[] = [];

    const bucketDefs = [
      { label: "0.00-0.25", lo: 0, hi: 0.25 },
      { label: "0.25-0.45", lo: 0.25, hi: 0.45 },
      { label: "0.45-0.55", lo: 0.45, hi: 0.55 },
      { label: "0.55-0.75", lo: 0.55, hi: 0.75 },
      { label: "0.75-1.00", lo: 0.75, hi: 1.01 },
    ];
    const bucketAgg = bucketDefs.map((b) => ({
      label: b.label,
      count: 0,
      predSum: 0,
      winSum: 0,
    }));

    for (const s of this.settledOrders) {
      const won = s.side === s.settlementResult ? 1 : 0;
      wins += won;
      const err = s.pFair - won;
      brierSum += err * err;

      for (let i = 0; i < bucketDefs.length; i++) {
        if (s.pFair >= bucketDefs[i].lo && s.pFair < bucketDefs[i].hi) {
          bucketAgg[i].count += 1;
          bucketAgg[i].predSum += s.pFair;
          bucketAgg[i].winSum += won;
          break;
        }
      }

      if (s.markout5sUsd !== null) m5.push(s.markout5sUsd);
      if (s.markout30sUsd !== null) m30.push(s.markout30sUsd);
      if (s.markout60sUsd !== null) m60.push(s.markout60sUsd);

      allWindows.add(s.eventTicker);
      const inFrozen =
        frozenStartMs === undefined || (s.filledAtMs ?? s.submittedAtMs) >= frozenStartMs;
      if (inFrozen && !s.windowContaminated && s.approvalEligibleEntry) {
        frozenCleanWindows.add(s.eventTicker);
      }

      const day = utcDateKey(s.settledAtMs ?? s.submittedAtMs);
      let d = byDay.get(day);
      if (!d) {
        d = { trades: 0, wins: 0, pnl: 0, fees: 0, windows: new Set<string>() };
        byDay.set(day, d);
      }
      d.trades += 1;
      d.wins += won;
      d.pnl += s.realizedPnlUsd ?? 0;
      d.fees += s.feePaidUsd;
      d.windows.add(s.eventTicker);
    }

    const avgOrNull = (arr: number[]) =>
      arr.length > 0
        ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(5))
        : null;

    const dailyPnl: DailyPaperPnl[] = [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([utcDate, d]) => ({
        utcDate,
        settledTrades: d.trades,
        wins: d.wins,
        netPnlUsd: Number(d.pnl.toFixed(4)),
        feesUsd: Number(d.fees.toFixed(4)),
        independentWindows: d.windows.size,
      }));

    return {
      initialBankrollUsd: this.config.initialBankrollUsd,
      equityUsd: Number(this.equityUsd.toFixed(4)),
      peakEquityUsd: Number(this.peakEquityUsd.toFixed(4)),
      maxDrawdownPct: Number((this.maxDrawdownPct * 100).toFixed(2)),
      realizedNetPnlUsd: Number(this.realizedNetPnlUsd.toFixed(4)),
      totalFeesPaidUsd: Number(this.totalFeesPaidUsd.toFixed(4)),
      totalHaltTriggered: this.totalHaltTriggered,
      totalHaltReason: this.totalHaltReason,
      dailyLossPausedUtcDate: this.dailyLossPausedUtcDate,
      ordersSubmitted: this.ordersSubmitted,
      ordersFilled: this.ordersFilled,
      ordersRejectedPostOnlyLatency: this.ordersRejectedPostOnlyLatency,
      ordersCancelledTtl: this.ordersCancelledTtl,
      fillRatePct,
      settledCount: this.settledOrders.length,
      winRatePct:
        this.settledOrders.length > 0
          ? Number(((wins / this.settledOrders.length) * 100).toFixed(2))
          : 0,
      independentSettledWindows: allWindows.size,
      independentFrozenCleanWindows: frozenCleanWindows.size,
      brierScore:
        this.settledOrders.length > 0
          ? Number((brierSum / this.settledOrders.length).toFixed(5))
          : null,
      calibrationBuckets: bucketAgg
        .filter((b) => b.count > 0)
        .map((b) => ({
          bucketLabel: b.label,
          count: b.count,
          avgPredictedProb: Number((b.predSum / b.count).toFixed(4)),
          realizedWinRate: Number((b.winSum / b.count).toFixed(4)),
        })),
      avgMarkout5sUsd: avgOrNull(m5),
      avgMarkout30sUsd: avgOrNull(m30),
      avgMarkout60sUsd: avgOrNull(m60),
      dailyPnl,
    };
  }

  private estimateQueueAhead(
    book: PaperBookSnapshot,
    side: "yes" | "no",
    limitPriceUsd: number
  ): number {
    const levels = side === "yes" ? book.yesBids : book.noBids;
    let ahead = 0;
    for (const [price, qty] of levels) {
      if (price >= limitPriceUsd - 1e-6) {
        ahead += qty;
      }
    }
    return Number(ahead.toFixed(2));
  }

  private fillOrder(
    o: SimulatedPaperOrder,
    fillPriceUsd: number,
    filledAtMs: number
  ): void {
    const fee = calculateKalshiSingleFillFee({
      contracts: o.contracts,
      priceUsd: fillPriceUsd,
      role: o.role,
      feeType: o.feeType,
      feeMultiplier: o.feeMultiplier,
      accountPrecision: this.config.accountPrecision,
    });
    o.status = "FILLED";
    o.filledAtMs = filledAtMs;
    o.fillPriceUsd = fillPriceUsd;
    o.feePaidUsd = fee.netFeeUsd;
    this.totalFeesPaidUsd = Number((this.totalFeesPaidUsd + fee.netFeeUsd).toFixed(6));
    this.ordersFilled += 1;
    this.filledPendingSettlement.set(o.orderId, o);
  }
}
