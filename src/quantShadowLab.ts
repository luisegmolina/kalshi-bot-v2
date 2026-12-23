/**
 * V2.186.0 — Quantitative Microstructure Shadow Lab for Kalshi 15m Binary Markets
 *
 * Implements verifiable, peer-reviewed microstructure & market-making methodologies
 * strictly behind Shadow / Paper feature flags (OFF by default in LIVE execution):
 *
 *   1. Event-Level CKS Order Flow Imbalance (OFI) — Cont, Kukanov & Stoikov (2014)
 *      Tracks incremental best-bid / best-ask quote updates rather than static OBI snapshots.
 *   2. VPIN Flow Toxicity — Easley, López de Prado & O'Hara (2012)
 *      Volume-synchronized buy/sell imbalance estimator to detect toxic adverse selection
 *      before posting passive Maker limit orders.
 *   3. Bounded Binary Avellaneda-Stoikov Quote Engine + Favorite-Longshot Bias Filter
 *      Avellaneda & Stoikov (2008) adapted to [0, 1] binary variance p(1-p) with terminal
 *      gamma compression (T-t) and Bürgi, Deng & Whelan (2025) Kalshi fee-asymmetry discipline.
 *      Strictly preserves the 42c Maker / 50c Taker safety floors and never crosses Ask.
 *   4. Realistic Maker Shadow Fill Simulator (+5s / +30s / +60s Markout)
 *      Simulates passive fills ONLY when future Ask strictly crosses through the limit price
 *      (limitCents - queuePenetrationCents), recording post-fill signed markouts.
 *   5. Unified 2-Window Out-of-Sample Promotion Gate
 *      Requires |ΔEV| < 2.0c, PF >= 1.30, and n >= 50 in BOTH holdout AND a 2nd independent
 *      forward window before any Shadow algorithm can be promoted to LIVE.
 */

import { kalshiRoundedFeeCentsPerContract } from "./sprint2Engines.js";

export interface TopOfBookQuote {
  ticker: string;
  tsMs: number;
  yesBidCents: number;
  yesBidSize: number;
  yesAskCents: number;
  yesAskSize: number;
  noBidCents?: number;
  noBidSize?: number;
  noAskCents?: number;
  noAskSize?: number;
}

export interface CksOfiVpinSnapshot {
  ticker: string;
  samples: number;
  /** Latest single-step Cont-Kukanov-Stoikov event OFI (contracts). */
  stepOfi: number;
  /** Rolling cumulative OFI normalized to [-1, +1] (+1 = strong YES buying pressure). */
  ofiNormalized: number;
  /** Volume-synchronized order-flow toxicity score in [0, 1] (higher = more toxic). */
  vpinToxicity: number;
  /** True when VPIN exceeds toxicity threshold or extreme opposing OFI sweep occurs. */
  isToxicFlow: boolean;
  /** Preferred directional pressure inferred from event-level OFI. */
  pressureSide: "yes" | "no" | "neutral";
  reasonEs: string;
}

interface OfiTickRecord {
  tsMs: number;
  stepOfi: number;
  absVolume: number;
  buyVol: number;
  sellVol: number;
}

interface PrevTopQuote {
  tsMs: number;
  bidPx: number;
  bidSz: number;
  askPx: number;
  askSz: number;
}

/**
 * Pure Cont-Kukanov-Stoikov (2014) single-event Order Flow Imbalance step:
 *   e_n = I{P_b >= P_b_prev}*q_b - I{P_b <= P_b_prev}*q_b_prev
 *       - I{P_a <= P_a_prev}*q_a + I{P_a >= P_a_prev}*q_a_prev
 */
export function computeCksOfiStep(
  prev: { bidPx: number; bidSz: number; askPx: number; askSz: number },
  curr: { bidPx: number; bidSz: number; askPx: number; askSz: number }
): number {
  let bidDelta = 0;
  if (curr.bidPx > prev.bidPx) {
    bidDelta = curr.bidSz;
  } else if (curr.bidPx === prev.bidPx) {
    bidDelta = curr.bidSz - prev.bidSz;
  } else {
    bidDelta = -prev.bidSz;
  }

  let askDelta = 0;
  if (curr.askPx < prev.askPx) {
    askDelta = curr.askSz;
  } else if (curr.askPx === prev.askPx) {
    askDelta = curr.askSz - prev.askSz;
  } else {
    askDelta = -prev.askSz;
  }

  return Number((bidDelta - askDelta).toFixed(2));
}

/**
 * Bounded per-ticker CKS OFI + VPIN tracker.
 * Strictly capped in memory (maxTickers <= 40, maxTicksPerTicker <= 60) for Render 512 MB safety.
 */
export class CksOfiVpinTracker {
  private readonly prevByTicker = new Map<string, PrevTopQuote>();
  private readonly historyByTicker = new Map<string, OfiTickRecord[]>();
  private readonly maxTickers: number;
  private readonly maxTicksPerTicker: number;
  private readonly windowMs: number;

  constructor(opts: { maxTickers?: number; maxTicksPerTicker?: number; windowMs?: number } = {}) {
    this.maxTickers = Math.max(8, Math.min(60, Math.trunc(opts.maxTickers ?? 40)));
    this.maxTicksPerTicker = Math.max(12, Math.min(80, Math.trunc(opts.maxTicksPerTicker ?? 60)));
    this.windowMs = Math.max(5_000, Math.min(120_000, Math.trunc(opts.windowMs ?? 45_000)));
  }

  recordQuote(
    quote: TopOfBookQuote,
    opts: { vpinToxicThreshold?: number } = {}
  ): CksOfiVpinSnapshot {
    const tk = String(quote.ticker || "").trim().toUpperCase();
    const tsMs = Number.isFinite(quote.tsMs) ? quote.tsMs : Date.now();
    const vpinThresh = Math.max(0.35, Math.min(0.95, Number(opts.vpinToxicThreshold ?? 0.65)));

    const bidPx = Math.max(1, Math.min(99, Math.trunc(Number(quote.yesBidCents))));
    const askPx = Math.max(1, Math.min(99, Math.trunc(Number(quote.yesAskCents))));
    const bidSz = Math.max(0, Math.trunc(Number(quote.yesBidSize)));
    const askSz = Math.max(0, Math.trunc(Number(quote.yesAskSize)));

    if (!tk || askPx <= bidPx) {
      return {
        ticker: tk,
        samples: 0,
        stepOfi: 0,
        ofiNormalized: 0,
        vpinToxicity: 0,
        isToxicFlow: false,
        pressureSide: "neutral",
        reasonEs: "Libro top-of-book inválido para OFI/VPIN.",
      };
    }

    if (!this.prevByTicker.has(tk) && this.prevByTicker.size >= this.maxTickers) {
      const oldestKey = this.prevByTicker.keys().next().value;
      if (oldestKey) {
        this.prevByTicker.delete(oldestKey);
        this.historyByTicker.delete(oldestKey);
      }
    }

    const prev = this.prevByTicker.get(tk);
    let stepOfi = 0;
    if (prev && tsMs >= prev.tsMs) {
      stepOfi = computeCksOfiStep(prev, { bidPx, bidSz, askPx, askSz });
      const absVolume = Math.max(1, Math.abs(stepOfi) + Math.abs(bidSz - prev.bidSz) * 0.25 + Math.abs(askSz - prev.askSz) * 0.25);
      const buyVol = stepOfi > 0 ? stepOfi : 0;
      const sellVol = stepOfi < 0 ? Math.abs(stepOfi) : 0;

      const hist = (this.historyByTicker.get(tk) || []).filter((r) => tsMs - r.tsMs <= this.windowMs);
      hist.push({ tsMs, stepOfi, absVolume, buyVol, sellVol });
      if (hist.length > this.maxTicksPerTicker) {
        hist.splice(0, hist.length - this.maxTicksPerTicker);
      }
      this.historyByTicker.set(tk, hist);
    }

    this.prevByTicker.set(tk, { tsMs, bidPx, bidSz, askPx, askSz });
    return this.getSnapshot(tk, { vpinToxicThreshold: vpinThresh });
  }

  getSnapshot(ticker: string, opts: { vpinToxicThreshold?: number } = {}): CksOfiVpinSnapshot {
    const tk = String(ticker || "").trim().toUpperCase();
    const vpinThresh = Math.max(0.35, Math.min(0.95, Number(opts.vpinToxicThreshold ?? 0.65)));
    const hist = this.historyByTicker.get(tk) || [];
    if (hist.length === 0) {
      return {
        ticker: tk,
        samples: 0,
        stepOfi: 0,
        ofiNormalized: 0,
        vpinToxicity: 0,
        isToxicFlow: false,
        pressureSide: "neutral",
        reasonEs: "Sin historial OFI/VPIN suficiente.",
      };
    }

    let netOfi = 0;
    let totalAbsOfi = 0;
    let bucketSumRatio = 0;
    let bucketCount = 0;

    // Group into up to 12 volume-synchronized micro-buckets for VPIN approximation
    const bucketSize = Math.max(1, Math.ceil(hist.length / 12));
    for (let i = 0; i < hist.length; i += bucketSize) {
      let bBuy = 0;
      let bSell = 0;
      for (let j = i; j < Math.min(hist.length, i + bucketSize); j++) {
        const rec = hist[j];
        netOfi += rec.stepOfi;
        totalAbsOfi += Math.abs(rec.stepOfi);
        bBuy += rec.buyVol;
        bSell += rec.sellVol;
      }
      const bTot = bBuy + bSell;
      if (bTot > 0) {
        bucketSumRatio += Math.abs(bBuy - bSell) / bTot;
        bucketCount++;
      }
    }

    const ofiNormalized =
      totalAbsOfi > 1e-6 ? Number(Math.max(-1, Math.min(1, netOfi / totalAbsOfi)).toFixed(3)) : 0;
    const vpinToxicity =
      bucketCount > 0 ? Number(Math.max(0, Math.min(1, bucketSumRatio / bucketCount)).toFixed(3)) : 0;
    const lastStep = hist[hist.length - 1].stepOfi;

    const isToxicFlow = hist.length >= 4 && (vpinToxicity >= vpinThresh || Math.abs(ofiNormalized) >= 0.85);
    const pressureSide: "yes" | "no" | "neutral" =
      ofiNormalized >= 0.25 ? "yes" : ofiNormalized <= -0.25 ? "no" : "neutral";

    const reasonEs = isToxicFlow
      ? `Flujo tóxico detectado (VPIN=${(vpinToxicity * 100).toFixed(0)}% >= ${(vpinThresh * 100).toFixed(0)}%, OFI=${ofiNormalized >= 0 ? "+" : ""}${ofiNormalized.toFixed(2)}).`
      : `OFI=${ofiNormalized >= 0 ? "+" : ""}${ofiNormalized.toFixed(2)} · VPIN=${(vpinToxicity * 100).toFixed(0)}% (${hist.length} eventos).`;

    return {
      ticker: tk,
      samples: hist.length,
      stepOfi: lastStep,
      ofiNormalized,
      vpinToxicity,
      isToxicFlow,
      pressureSide,
      reasonEs,
    };
  }

  pruneStaleState(nowMs = Date.now(), aggressive = false): number {
    const maxAgeMs = aggressive ? 2 * 60_000 : 10 * 60_000;
    let pruned = 0;
    for (const [tk, prev] of this.prevByTicker.entries()) {
      if (nowMs - prev.tsMs > maxAgeMs) {
        this.prevByTicker.delete(tk);
        this.historyByTicker.delete(tk);
        pruned++;
      }
    }
    if (aggressive && this.prevByTicker.size > 12) {
      const toDrop = this.prevByTicker.size - 12;
      let dropped = 0;
      for (const tk of this.prevByTicker.keys()) {
        if (dropped >= toDrop) break;
        this.prevByTicker.delete(tk);
        this.historyByTicker.delete(tk);
        pruned++;
        dropped++;
      }
    }
    return pruned;
  }

  size(): number {
    return this.prevByTicker.size;
  }

  resetForTest(): void {
    this.prevByTicker.clear();
    this.historyByTicker.clear();
  }
}

// ============================================================================
// 2. BOUNDED BINARY AVELLANEDA-STOIKOV + FAVORITE-LONGSHOT MAKER QUOTE ENGINE
// ============================================================================

export interface BoundedBinaryAsQuoteInput {
  side: "yes" | "no";
  fairSideProb: number; // Calibrated probability for chosen side in (0, 1)
  bidCents: number;
  askCents: number;
  secondsLeft: number;
  contracts: number;
  inventoryNetContracts?: number; // + long chosen side, - short chosen side
  riskAversionGamma?: number; // default 0.35
  ofiSnapshot?: CksOfiVpinSnapshot | null;
  vpinBlockThreshold?: number; // default 0.65
  /** Safety floor invariants — NEVER relaxed below 42c Maker / 50c Taker! */
  makerMinCents?: number; // default 42, clamped >= 42
  maxCoreCents?: number; // default 66, clamped <= 95
  minEdgeMakerCents?: number; // default 7.0, clamped >= 7.0
}

export interface BoundedBinaryAsQuotePlan {
  shouldQuote: boolean;
  postOnly: true;
  side: "yes" | "no";
  reservationCents: number;
  quotePriceCents: number;
  inventorySkewCents: number;
  gammaShadeCents: number;
  netEdgeCents: number;
  feeCentsPerCt: number;
  blockedByVpin: boolean;
  reasonEs: string;
}

/**
 * Computes a bounded binary [0, 1] Avellaneda-Stoikov passive Maker bid:
 *   r = fair_cents - q * gamma * p*(1-p) * tau * 100 - terminalGammaShade
 * Strictly enforces:
 *   - Favorite-longshot floor >= 42c Maker (never buys cheap longshots)
 *   - Never crosses Ask (quotePriceCents <= askCents - 1)
 *   - Blocks passive quoting when VPIN detects toxic opposing flow
 *   - Preserves minimum net Maker edge >= 7.0c after exact rounded Kalshi fee
 */
export function computeBoundedBinaryAsQuote(
  input: BoundedBinaryAsQuoteInput
): BoundedBinaryAsQuotePlan {
  const minMakerFloor = Math.max(42, Math.trunc(Number(input.makerMinCents ?? 42)));
  const maxCore = Math.min(95, Math.max(minMakerFloor, Math.trunc(Number(input.maxCoreCents ?? 66))));
  const minEdge = Math.max(7.0, Number(input.minEdgeMakerCents ?? 7.0));
  const gamma = Math.max(0.05, Math.min(2.0, Number(input.riskAversionGamma ?? 0.35)));
  const vpinBlock = Math.max(0.4, Math.min(0.95, Number(input.vpinBlockThreshold ?? 0.65)));

  const deny = (reasonEs: string, blockedByVpin = false, resCents = 0, fee = 0, edge = 0): BoundedBinaryAsQuotePlan => ({
    shouldQuote: false,
    postOnly: true,
    side: input.side,
    reservationCents: resCents,
    quotePriceCents: 0,
    inventorySkewCents: 0,
    gammaShadeCents: 0,
    netEdgeCents: edge,
    feeCentsPerCt: fee,
    blockedByVpin,
    reasonEs,
  });

  const p = Number(input.fairSideProb);
  const bid = Math.trunc(Number(input.bidCents));
  const ask = Math.trunc(Number(input.askCents));
  const secLeft = Number(input.secondsLeft);

  if (!Number.isFinite(p) || p <= 0.01 || p >= 0.99) {
    return deny("Probabilidad calibrada inválida para cotización A-S.");
  }
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid < 1 || ask > 99 || ask <= bid) {
    return deny("Libro bilateral inválido para cotización A-S.");
  }
  if (!Number.isFinite(secLeft) || secLeft < 120 || secLeft > 900) {
    return deny(`Ventana temporal fuera de zona A-S (${Math.round(secLeft)}s; requiere 120s–900s).`);
  }

  // VPIN / opposing OFI adverse-selection shield BEFORE posting Maker quote
  const ofi = input.ofiSnapshot;
  if (ofi && ofi.samples >= 4) {
    const oppSide: "yes" | "no" = input.side === "yes" ? "no" : "yes";
    const opposingToxic =
      ofi.vpinToxicity >= vpinBlock && (ofi.pressureSide === oppSide || ofi.isToxicFlow);
    if (opposingToxic && ofi.pressureSide !== input.side) {
      return deny(
        `Escudo VPIN/OFI Shadow: bloquea Maker ${input.side.toUpperCase()} por toxicidad ${(ofi.vpinToxicity * 100).toFixed(0)}% (OFI=${ofi.ofiNormalized.toFixed(2)}).`,
        true
      );
    }
  }

  // Bounded binary variance p*(1-p) scaled by remaining horizon tau = secLeft / 900
  const tau = Math.max(0.05, Math.min(1.0, secLeft / 900));
  const binaryVar = p * (1 - p); // max 0.25 at p=0.50, vanishes near 0/1
  const inv = Number(input.inventoryNetContracts ?? 0);
  const rawInvSkew = -inv * gamma * binaryVar * tau * 40; // cents
  const inventorySkewCents = Number(Math.max(-4, Math.min(2, rawInvSkew)).toFixed(2));

  // Terminal gamma shade: widen passive margin as expiry approaches (<5m)
  const gammaShadeCents = secLeft < 240 ? 2 : secLeft < 360 ? 1 : 0;

  const fairCents = p * 100;
  const reservationCents = Number((fairCents + inventorySkewCents - gammaShadeCents).toFixed(2));

  // Passive Maker placement: improve bid by +1c only if spread >= 2c AND reservation supports it, NEVER cross Ask!
  const spread = ask - bid;
  const maxPassiveBid = spread >= 2 ? Math.min(ask - 1, bid + 1) : bid;
  const desiredLimit = Math.floor(Math.min(maxPassiveBid, reservationCents - minEdge));
  const quotePriceCents = Math.max(1, Math.min(ask - 1, desiredLimit));

  // Favorite-longshot bias & hard safety floor guard (>= 42c Maker, <= maxCore)
  if (quotePriceCents < minMakerFloor || quotePriceCents > maxCore) {
    return deny(
      `Cotización A-S Maker (${quotePriceCents}¢) fuera del rango seguro ${minMakerFloor}¢–${maxCore}¢ (sesgo favorite-longshot).`,
      false,
      reservationCents
    );
  }

  const feeInfo = kalshiRoundedFeeCentsPerContract(quotePriceCents, Math.max(1, Math.trunc(input.contracts)), true);
  const netEdgeCents = Number((fairCents - quotePriceCents - feeInfo.roundedFeeCentsPerCt).toFixed(2));
  if (netEdgeCents < minEdge) {
    return deny(
      `Edge A-S Maker insuficiente (${netEdgeCents.toFixed(2)}¢ < +${minEdge.toFixed(1)}¢ tras fee ${feeInfo.roundedFeeCentsPerCt.toFixed(2)}¢/ct).`,
      false,
      reservationCents,
      feeInfo.roundedFeeCentsPerCt,
      netEdgeCents
    );
  }

  return {
    shouldQuote: true,
    postOnly: true,
    side: input.side,
    reservationCents,
    quotePriceCents,
    inventorySkewCents,
    gammaShadeCents,
    netEdgeCents,
    feeCentsPerCt: feeInfo.roundedFeeCentsPerCt,
    blockedByVpin: false,
    reasonEs: `A-S Binary Maker Shadow @ ${quotePriceCents}¢ (res=${reservationCents.toFixed(1)}¢, skew=${inventorySkewCents >= 0 ? "+" : ""}${inventorySkewCents.toFixed(1)}¢, γShade=-${gammaShadeCents}¢, EV=+${netEdgeCents.toFixed(1)}¢).`,
  };
}

// ============================================================================
// 3. REALISTIC MAKER SHADOW FILL SIMULATOR (+5s / +30s / +60s MARKOUT)
// ============================================================================

export interface ShadowMakerOrder {
  id: string;
  ticker: string;
  seriesTicker: string;
  side: "yes" | "no";
  limitCents: number;
  contracts: number;
  fairSideProb: number;
  estEdgeCents: number;
  placedAtMs: number;
  expiresAtMs: number;
  queuePenetrationCents: number;
  status: "resting" | "filled" | "expired" | "cancelled_toxic";
  filledAtMs: number | null;
  fillPriceCents: number | null;
  feeUsd: number;
  markout5sCents: number | null;
  markout30sCents: number | null;
  markout60sCents: number | null;
  outcomeYes: 0 | 1 | null;
  realizedPnlUsd: number | null;
  realizedEvCents: number | null;
  windowTag: "holdout" | "forward";
}

export interface ShadowMakerSummary {
  restingOrders: number;
  filledOrders: number;
  resolvedOrders: number;
  cancelledToxicOrders: number;
  expiredOrders: number;
  fillRatePct: number;
  avgMarkout5sCents: number | null;
  avgMarkout30sCents: number | null;
  avgMarkout60sCents: number | null;
  toxicFillRate5sPct: number | null;
  netPnlUsd: number;
  oosGate: QuantOosPromotionReport;
}

/**
 * Bounded Shadow simulator for passive Maker orders:
 * - A resting limit BUY at `limitCents` fills ONLY when live Ask strictly crosses
 *   `askCents <= limitCents - queuePenetrationCents` (default 1c penetration so mere touch never overstates fills).
 * - Automatically cancels resting orders if VPIN toxicity breaches threshold before fill.
 * - Tracks +5s, +30s, +60s signed markout after fill and settled PnL on market resolution.
 */
export class QuantMakerShadowSimulator {
  private readonly resting: ShadowMakerOrder[] = [];
  private readonly history: ShadowMakerOrder[] = [];
  private readonly maxResting: number;
  private readonly maxHistory: number;
  private seq = 0;

  constructor(opts: { maxResting?: number; maxHistory?: number } = {}) {
    this.maxResting = Math.max(10, Math.min(60, Math.trunc(opts.maxResting ?? 40)));
    this.maxHistory = Math.max(40, Math.min(300, Math.trunc(opts.maxHistory ?? 240)));
  }

  submitShadowQuote(params: {
    ticker: string;
    seriesTicker: string;
    side: "yes" | "no";
    limitCents: number;
    contracts: number;
    fairSideProb: number;
    estEdgeCents: number;
    nowMs?: number;
    ttlMs?: number;
    queuePenetrationCents?: number;
    windowTag?: "holdout" | "forward";
  }): ShadowMakerOrder {
    const nowMs = params.nowMs ?? Date.now();
    const ttlMs = Math.max(5_000, Math.min(600_000, Math.trunc(params.ttlMs ?? 90_000)));
    const tk = String(params.ticker || "").trim().toUpperCase();

    // Avoid duplicate resting shadow orders on same ticker + side
    const existing = this.resting.find((o) => o.ticker === tk && o.side === params.side && o.status === "resting");
    if (existing) {
      return existing;
    }

    const feeInfo = kalshiRoundedFeeCentsPerContract(params.limitCents, Math.max(1, Math.trunc(params.contracts)), true);
    const order: ShadowMakerOrder = {
      id: `sh_${++this.seq}_${nowMs}`,
      ticker: tk,
      seriesTicker: String(params.seriesTicker || "").trim().toUpperCase() || tk.split("-")[0],
      side: params.side,
      limitCents: Math.max(1, Math.min(99, Math.trunc(params.limitCents))),
      contracts: Math.max(1, Math.trunc(params.contracts)),
      fairSideProb: Math.max(0.01, Math.min(0.99, Number(params.fairSideProb))),
      estEdgeCents: Number(params.estEdgeCents.toFixed(2)),
      placedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      queuePenetrationCents: Math.max(0, Math.min(3, Math.trunc(params.queuePenetrationCents ?? 1))),
      status: "resting",
      filledAtMs: null,
      fillPriceCents: null,
      feeUsd: feeInfo.totalRoundedFeeUsd,
      markout5sCents: null,
      markout30sCents: null,
      markout60sCents: null,
      outcomeYes: null,
      realizedPnlUsd: null,
      realizedEvCents: null,
      windowTag: params.windowTag ?? "holdout",
    };

    this.resting.push(order);
    while (this.resting.length > this.maxResting) {
      const evicted = this.resting.shift();
      if (evicted) {
        evicted.status = "expired";
        this.pushHistory(evicted);
      }
    }
    return order;
  }

  /**
   * Advances shadow resting orders & filled markouts on each live top-of-book tick.
   */
  onMarketTick(params: {
    ticker: string;
    yesBidCents: number;
    yesAskCents: number;
    noBidCents: number;
    noAskCents: number;
    nowMs?: number;
    ofiSnapshot?: CksOfiVpinSnapshot | null;
    vpinCancelThreshold?: number;
  }): { filledCount: number; cancelledToxicCount: number; markoutUpdates: number } {
    const tk = String(params.ticker || "").trim().toUpperCase();
    const nowMs = params.nowMs ?? Date.now();
    const vpinCancel = Math.max(0.45, Math.min(0.95, Number(params.vpinCancelThreshold ?? 0.70)));

    let filledCount = 0;
    let cancelledToxicCount = 0;
    let markoutUpdates = 0;

    for (let i = this.resting.length - 1; i >= 0; i--) {
      const o = this.resting[i];
      if (o.ticker !== tk) continue;

      if (nowMs >= o.expiresAtMs) {
        o.status = "expired";
        this.resting.splice(i, 1);
        this.pushHistory(o);
        continue;
      }

      // Cancel resting order if opposing toxic flow spikes before fill
      if (params.ofiSnapshot && params.ofiSnapshot.samples >= 4) {
        const oppSide: "yes" | "no" = o.side === "yes" ? "no" : "yes";
        if (params.ofiSnapshot.vpinToxicity >= vpinCancel && params.ofiSnapshot.pressureSide === oppSide) {
          o.status = "cancelled_toxic";
          this.resting.splice(i, 1);
          this.pushHistory(o);
          cancelledToxicCount++;
          continue;
        }
      }

      // Realistic Maker limit fill: Ask MUST strictly cross through limitCents - queuePenetrationCents!
      const sideAsk = o.side === "yes" ? params.yesAskCents : params.noAskCents;
      if (Number.isFinite(sideAsk) && sideAsk > 0 && sideAsk <= o.limitCents - o.queuePenetrationCents) {
        o.status = "filled";
        o.filledAtMs = nowMs;
        o.fillPriceCents = o.limitCents;
        this.resting.splice(i, 1);
        this.pushHistory(o);
        filledCount++;
      }
    }

    // Update +5s / +30s / +60s signed markouts on already-filled shadow records
    for (const r of this.history) {
      if (r.ticker !== tk || r.status !== "filled" || r.filledAtMs === null || r.fillPriceCents === null) continue;
      const sideBid = r.side === "yes" ? params.yesBidCents : params.noBidCents;
      const sideAsk = r.side === "yes" ? params.yesAskCents : params.noAskCents;
      if (!Number.isFinite(sideBid) || !Number.isFinite(sideAsk) || sideBid <= 0 || sideAsk <= 0) continue;
      const sideMid = (sideBid + sideAsk) / 2;
      const ageMs = nowMs - r.filledAtMs;

      if (r.markout5sCents === null && ageMs >= 5_000) {
        r.markout5sCents = Number((sideMid - r.fillPriceCents).toFixed(2));
        markoutUpdates++;
      }
      if (r.markout30sCents === null && ageMs >= 30_000) {
        r.markout30sCents = Number((sideMid - r.fillPriceCents).toFixed(2));
        markoutUpdates++;
      }
      if (r.markout60sCents === null && ageMs >= 60_000) {
        r.markout60sCents = Number((sideMid - r.fillPriceCents).toFixed(2));
        markoutUpdates++;
      }
    }

    return { filledCount, cancelledToxicCount, markoutUpdates };
  }

  /**
   * Resolves all filled shadow orders for a settled ticker (`outcomeYes`: 1 if YES won, 0 if NO won).
   */
  resolveTicker(ticker: string, outcomeYes: 0 | 1): number {
    const tk = String(ticker || "").trim().toUpperCase();
    let resolved = 0;

    // Expire any still-resting orders for the settled ticker
    for (let i = this.resting.length - 1; i >= 0; i--) {
      if (this.resting[i].ticker === tk) {
        const o = this.resting.splice(i, 1)[0];
        o.status = "expired";
        this.pushHistory(o);
      }
    }

    for (const r of this.history) {
      if (r.ticker !== tk || r.status !== "filled" || r.outcomeYes !== null || r.fillPriceCents === null) continue;
      r.outcomeYes = outcomeYes;
      const won = r.side === "yes" ? outcomeYes === 1 : outcomeYes === 0;
      const grossPnlCentsPerCt = (won ? 100 : 0) - r.fillPriceCents;
      const feeCentsPerCt = (r.feeUsd * 100) / Math.max(1, r.contracts);
      const netCentsPerCt = grossPnlCentsPerCt - feeCentsPerCt;
      r.realizedEvCents = Number(netCentsPerCt.toFixed(2));
      r.realizedPnlUsd = Number(((netCentsPerCt * r.contracts) / 100).toFixed(4));
      resolved++;
    }
    return resolved;
  }

  getSummary(): ShadowMakerSummary {
    const filled = this.history.filter((r) => r.status === "filled");
    const resolved = filled.filter((r) => r.outcomeYes !== null && r.realizedPnlUsd !== null && r.realizedEvCents !== null);
    const cancelledToxic = this.history.filter((r) => r.status === "cancelled_toxic").length;
    const expired = this.history.filter((r) => r.status === "expired").length;
    const totalSubmitted = filled.length + cancelledToxic + expired;
    const fillRatePct = totalSubmitted > 0 ? Number(((filled.length / totalSubmitted) * 100).toFixed(1)) : 0;

    const avg = (vals: Array<number | null>): number | null => {
      const f = vals.filter((v): v is number => v !== null && Number.isFinite(v));
      if (!f.length) return null;
      return Number((f.reduce((a, b) => a + b, 0) / f.length).toFixed(2));
    };

    const m5 = filled.map((r) => r.markout5sCents).filter((v): v is number => v !== null);
    const toxic5 = m5.filter((v) => v < -2).length;
    const netPnlUsd = Number(resolved.reduce((acc, r) => acc + (r.realizedPnlUsd ?? 0), 0).toFixed(2));

    const holdoutItems: OosEvalTradeSample[] = [];
    const forwardItems: OosEvalTradeSample[] = [];
    for (const r of resolved) {
      const item: OosEvalTradeSample = {
        estEvCents: r.estEdgeCents,
        realizedEvCents: r.realizedEvCents!,
        pnlUsd: r.realizedPnlUsd!,
        markout30sCents: r.markout30sCents,
      };
      if (r.windowTag === "forward") forwardItems.push(item);
      else holdoutItems.push(item);
    }

    const oosGate = evaluateQuantShadowOosGate({
      holdoutSamples: holdoutItems,
      forwardSamples: forwardItems,
    });

    return {
      restingOrders: this.resting.length,
      filledOrders: filled.length,
      resolvedOrders: resolved.length,
      cancelledToxicOrders: cancelledToxic,
      expiredOrders: expired,
      fillRatePct,
      avgMarkout5sCents: avg(filled.map((r) => r.markout5sCents)),
      avgMarkout30sCents: avg(filled.map((r) => r.markout30sCents)),
      avgMarkout60sCents: avg(filled.map((r) => r.markout60sCents)),
      toxicFillRate5sPct: m5.length ? Number(((toxic5 / m5.length) * 100).toFixed(1)) : null,
      netPnlUsd,
      oosGate,
    };
  }

  pruneStaleState(nowMs = Date.now(), aggressive = false): number {
    let pruned = 0;
    for (let i = this.resting.length - 1; i >= 0; i--) {
      if (nowMs >= this.resting[i].expiresAtMs) {
        const o = this.resting.splice(i, 1)[0];
        o.status = "expired";
        this.pushHistory(o);
        pruned++;
      }
    }
    const maxKeep = aggressive ? 80 : this.maxHistory;
    if (this.history.length > maxKeep) {
      const drop = this.history.length - maxKeep;
      this.history.splice(0, drop);
      pruned += drop;
    }
    return pruned;
  }

  private pushHistory(order: ShadowMakerOrder): void {
    this.history.push(order);
    while (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }
}

// ============================================================================
// 4. UNIFIED 2-WINDOW OUT-OF-SAMPLE PROMOTION GATE
// ============================================================================

export interface OosEvalTradeSample {
  estEvCents: number;
  realizedEvCents: number;
  pnlUsd: number;
  markout30sCents?: number | null;
}

export interface OosWindowStats {
  n: number;
  evEstCents: number;
  evRealCents: number;
  evGapAbsCents: number;
  profitFactor: number | null;
  netPnlUsd: number;
  avgMarkout30sCents: number | null;
  passed: boolean;
}

export interface QuantOosPromotionReport {
  decision: "PROMOTE_READY" | "SHADOW_OBSERVATION" | "REJECTED";
  criteria: {
    maxEvGapAbsCents: number;
    minProfitFactor: number;
    minSamplesPerWindow: number;
    minAvgMarkout30sCents: number;
  };
  holdout: OosWindowStats;
  forward: OosWindowStats;
  reasonEs: string;
}

export const DEFAULT_QUANT_OOS_GATE_CRITERIA = Object.freeze({
  maxEvGapAbsCents: 2.0,
  minProfitFactor: 1.3,
  minSamplesPerWindow: 50,
  minAvgMarkout30sCents: -1.5,
});

function summarizeOosWindow(
  samples: ReadonlyArray<OosEvalTradeSample>,
  criteria: typeof DEFAULT_QUANT_OOS_GATE_CRITERIA
): OosWindowStats {
  const n = samples.length;
  if (n === 0) {
    return {
      n: 0,
      evEstCents: 0,
      evRealCents: 0,
      evGapAbsCents: 0,
      profitFactor: null,
      netPnlUsd: 0,
      avgMarkout30sCents: null,
      passed: false,
    };
  }
  let sumEst = 0;
  let sumReal = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let netPnl = 0;
  let m30Sum = 0;
  let m30Count = 0;

  for (const s of samples) {
    sumEst += s.estEvCents;
    sumReal += s.realizedEvCents;
    netPnl += s.pnlUsd;
    if (s.pnlUsd > 0) grossWin += s.pnlUsd;
    else if (s.pnlUsd < 0) grossLoss += Math.abs(s.pnlUsd);
    if (s.markout30sCents !== undefined && s.markout30sCents !== null && Number.isFinite(s.markout30sCents)) {
      m30Sum += s.markout30sCents;
      m30Count++;
    }
  }

  const evEstCents = Number((sumEst / n).toFixed(2));
  const evRealCents = Number((sumReal / n).toFixed(2));
  const evGapAbsCents = Number(Math.abs(evEstCents - evRealCents).toFixed(2));
  const pf =
    grossLoss > 1e-9 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 1e-9 ? 99.0 : 0;
  const avgMarkout30sCents = m30Count > 0 ? Number((m30Sum / m30Count).toFixed(2)) : null;

  const markoutOk = avgMarkout30sCents === null || avgMarkout30sCents >= criteria.minAvgMarkout30sCents;
  const passed =
    n >= criteria.minSamplesPerWindow &&
    evGapAbsCents < criteria.maxEvGapAbsCents &&
    pf >= criteria.minProfitFactor &&
    markoutOk;

  return {
    n,
    evEstCents,
    evRealCents,
    evGapAbsCents,
    profitFactor: pf,
    netPnlUsd: Number(netPnl.toFixed(2)),
    avgMarkout30sCents,
    passed,
  };
}

/**
 * Evaluates whether a Shadow/Paper strategy meets the strict 2-window OOS promotion gate:
 *   - Window 1 (Holdout): |ΔEV| < 2.0¢, PF >= 1.30, n >= 50
 *   - Window 2 (Independent Forward): |ΔEV| < 2.0¢, PF >= 1.30, n >= 50
 *   - Markout sanity: avg +30s markout >= -1.5¢ (if recorded)
 */
export function evaluateQuantShadowOosGate(params: {
  holdoutSamples: ReadonlyArray<OosEvalTradeSample>;
  forwardSamples: ReadonlyArray<OosEvalTradeSample>;
  criteria?: Partial<typeof DEFAULT_QUANT_OOS_GATE_CRITERIA>;
}): QuantOosPromotionReport {
  const criteria = {
    ...DEFAULT_QUANT_OOS_GATE_CRITERIA,
    ...(params.criteria || {}),
  };

  const holdout = summarizeOosWindow(params.holdoutSamples, criteria);
  const forward = summarizeOosWindow(params.forwardSamples, criteria);

  if (holdout.n < criteria.minSamplesPerWindow) {
    return {
      decision: "SHADOW_OBSERVATION",
      criteria,
      holdout,
      forward,
      reasonEs: `En observación Shadow: holdout n=${holdout.n}/${criteria.minSamplesPerWindow} (se requiere n>=${criteria.minSamplesPerWindow} por ventana).`,
    };
  }

  if (!holdout.passed) {
    return {
      decision: "REJECTED",
      criteria,
      holdout,
      forward,
      reasonEs: `Rechazado en Holdout (n=${holdout.n}): |ΔEV|=${holdout.evGapAbsCents.toFixed(2)}¢ (máx <${criteria.maxEvGapAbsCents}¢), PF=${(holdout.profitFactor ?? 0).toFixed(2)} (mín ${criteria.minProfitFactor}).`,
    };
  }

  if (forward.n < criteria.minSamplesPerWindow) {
    return {
      decision: "SHADOW_OBSERVATION",
      criteria,
      holdout,
      forward,
      reasonEs: `Holdout aprobado (PF=${(holdout.profitFactor ?? 0).toFixed(2)}, |ΔEV|=${holdout.evGapAbsCents.toFixed(2)}¢); falta 2ª ventana forward (${forward.n}/${criteria.minSamplesPerWindow}).`,
    };
  }

  if (!forward.passed) {
    return {
      decision: "REJECTED",
      criteria,
      holdout,
      forward,
      reasonEs: `No se sostuvo en 2ª ventana forward (n=${forward.n}): |ΔEV|=${forward.evGapAbsCents.toFixed(2)}¢, PF=${(forward.profitFactor ?? 0).toFixed(2)}.`,
    };
  }

  return {
    decision: "PROMOTE_READY",
    criteria,
    holdout,
    forward,
    reasonEs: `APROBADA OOS (2 ventanas): Holdout PF=${(holdout.profitFactor ?? 0).toFixed(2)} (|ΔEV|=${holdout.evGapAbsCents.toFixed(2)}¢, n=${holdout.n}) · Forward PF=${(forward.profitFactor ?? 0).toFixed(2)} (|ΔEV|=${forward.evGapAbsCents.toFixed(2)}¢, n=${forward.n}).`,
  };
}
