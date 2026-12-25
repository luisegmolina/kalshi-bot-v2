/**
 * Pure Quantitative Models for Ancla-OFI + Escalera (Fase 2 — PAPER/SHADOW ONLY).
 *
 * 1. CksBboOfiTracker: Exact Cont-Kukanov-Stoikov (2014) Level-1 Order Flow Imbalance
 *    computed STRICTLY on `coinbase_book` BBO updates (never on `coinbase_trade_1s`).
 * 2. Student-t Fat-Tail Binary Fair Value: Heavy-tailed fair probability for 15m/1h
 *    binary digital contracts anchored to live 1s CF Benchmarks BRTI + realized 1s vol.
 * 3. Ancla-OFI 15m Maker Signal Evaluator: Post-only quoting with net-of-official-fee
 *    EV threshold and CKS BBO OFI adverse-selection filter.
 * 4. Escalera KXBTCD Cross-Strike Monotonicity & Curve Mispricing Evaluator.
 * 5. Conservative Fractional Kelly Position Sizer (micro-lot capped).
 */

import {
  calculateKalshiSingleFillFee,
  type KalshiAccountPrecision,
  type KalshiFeeType,
} from "./kalshiFees.js";
import type { CoinbaseBookRecord } from "./recorderTypes.js";

// ---------------------------------------------------------------------------
// 1. Cont-Kukanov-Stoikov (2014) BBO OFI — STRICTLY on coinbase_book BBO!
// ---------------------------------------------------------------------------

export interface CoinbaseBboInput {
  event_type: "coinbase_book";
  product_id: string;
  recv_ts_ms: number;
  best_bid: number | null;
  best_bid_size: number | null;
  best_ask: number | null;
  best_ask_size: number | null;
}

export interface OfiSnapshot {
  productId: string;
  windowMs: number;
  bboUpdatesInWindow: number;
  ofiRaw: number;
  /** Scale-invariant normalized OFI in [-1, +1]: sum(e_k) / sum(|e_k|) */
  ofiNorm: number;
  /** Depth-normalized OFI: sum(e_k) / mean(bid_sz + ask_sz) */
  ofiDepthRatio: number;
  lastUpdateTsMs: number;
  sourceVerified: "coinbase_book_bbo_only";
}

interface BboPoint {
  tsMs: number;
  e: number;
  absE: number;
  totalTopDepth: number;
}

interface ProductBboState {
  prevBid: number;
  prevBidSz: number;
  prevAsk: number;
  prevAskSz: number;
  window: BboPoint[];
  sumE: number;
  sumAbsE: number;
  sumDepth: number;
  lastTsMs: number;
}

/**
 * Pure CKS (2014) BBO Order Flow Imbalance step:
 *   e_n = I(Pb_n >= Pb_{n-1})*qb_n - I(Pb_n <= Pb_{n-1})*qb_{n-1}
 *       - I(Pa_n <= Pa_{n-1})*qa_n + I(Pa_n >= Pa_{n-1})*qa_{n-1}
 */
export function computeCksBboStep(
  prevBid: number,
  prevBidSz: number,
  prevAsk: number,
  prevAskSz: number,
  currBid: number,
  currBidSz: number,
  currAsk: number,
  currAskSz: number
): number {
  const bidTerm =
    (currBid >= prevBid ? currBidSz : 0) -
    (currBid <= prevBid ? prevBidSz : 0);
  const askTerm =
    -(currAsk <= prevAsk ? currAskSz : 0) +
    (currAsk >= prevAsk ? prevAskSz : 0);
  return bidTerm + askTerm;
}

export class CksBboOfiTracker {
  private readonly windowMs: number;
  private readonly maxPointsPerProduct: number;
  private readonly byProduct = new Map<string, ProductBboState>();

  constructor(windowMs = 10_000, maxPointsPerProduct = 400) {
    this.windowMs = Math.max(1_000, windowMs);
    this.maxPointsPerProduct = Math.max(50, maxPointsPerProduct);
  }

  /**
   * Ingests ONLY `coinbase_book` BBO updates. Runtime-asserts `event_type === "coinbase_book"`
   * so `coinbase_trade_1s` can NEVER contaminate BBO OFI calculation.
   */
  public onCoinbaseBookBbo(
    ev: Pick<
      CoinbaseBookRecord,
      | "event_type"
      | "product_id"
      | "recv_ts_ms"
      | "best_bid"
      | "best_bid_size"
      | "best_ask"
      | "best_ask_size"
    >
  ): OfiSnapshot | null {
    if (ev.event_type !== "coinbase_book") {
      throw new Error(
        `[CksBboOfiTracker] Invalid event_type "${String(ev.event_type)}": OFI_norm must be computed strictly on coinbase_book BBO updates.`
      );
    }
    const { product_id, recv_ts_ms, best_bid, best_bid_size, best_ask, best_ask_size } = ev;
    if (
      best_bid === null ||
      best_bid_size === null ||
      best_ask === null ||
      best_ask_size === null ||
      !Number.isFinite(best_bid) ||
      !Number.isFinite(best_ask) ||
      best_bid <= 0 ||
      best_ask <= 0 ||
      best_bid_size < 0 ||
      best_ask_size < 0
    ) {
      return null;
    }

    const st = this.byProduct.get(product_id);
    if (!st) {
      this.byProduct.set(product_id, {
        prevBid: best_bid,
        prevBidSz: best_bid_size,
        prevAsk: best_ask,
        prevAskSz: best_ask_size,
        window: [],
        sumE: 0,
        sumAbsE: 0,
        sumDepth: 0,
        lastTsMs: recv_ts_ms,
      });
      return this.getSnapshot(product_id, recv_ts_ms);
    }

    // Ignore exact identical BBO duplicates (zero delta)
    if (
      best_bid === st.prevBid &&
      best_bid_size === st.prevBidSz &&
      best_ask === st.prevAsk &&
      best_ask_size === st.prevAskSz
    ) {
      this.pruneWindow(st, recv_ts_ms);
      return this.getSnapshot(product_id, recv_ts_ms);
    }

    const e = computeCksBboStep(
      st.prevBid,
      st.prevBidSz,
      st.prevAsk,
      st.prevAskSz,
      best_bid,
      best_bid_size,
      best_ask,
      best_ask_size
    );
    const absE = Math.abs(e);
    const totalTopDepth = best_bid_size + best_ask_size;

    st.prevBid = best_bid;
    st.prevBidSz = best_bid_size;
    st.prevAsk = best_ask;
    st.prevAskSz = best_ask_size;
    st.lastTsMs = recv_ts_ms;

    st.window.push({ tsMs: recv_ts_ms, e, absE, totalTopDepth });
    st.sumE += e;
    st.sumAbsE += absE;
    st.sumDepth += totalTopDepth;

    this.pruneWindow(st, recv_ts_ms);
    return this.getSnapshot(product_id, recv_ts_ms);
  }

  public getSnapshot(productId: string, nowMs = Date.now()): OfiSnapshot | null {
    const st = this.byProduct.get(productId);
    if (!st) return null;
    this.pruneWindow(st, nowMs);
    const n = st.window.length;
    const ofiNorm =
      st.sumAbsE > 1e-12
        ? Math.max(-1, Math.min(1, st.sumE / st.sumAbsE))
        : 0;
    const meanDepth = n > 0 ? st.sumDepth / n : 0;
    const ofiDepthRatio = meanDepth > 1e-12 ? st.sumE / meanDepth : 0;

    return {
      productId,
      windowMs: this.windowMs,
      bboUpdatesInWindow: n,
      ofiRaw: Number(st.sumE.toFixed(6)),
      ofiNorm: Number(ofiNorm.toFixed(4)),
      ofiDepthRatio: Number(ofiDepthRatio.toFixed(4)),
      lastUpdateTsMs: st.lastTsMs,
      sourceVerified: "coinbase_book_bbo_only",
    };
  }

  private pruneWindow(st: ProductBboState, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (
      st.window.length > 0 &&
      (st.window[0].tsMs < cutoff || st.window.length > this.maxPointsPerProduct)
    ) {
      const removed = st.window.shift()!;
      st.sumE -= removed.e;
      st.sumAbsE -= removed.absE;
      st.sumDepth -= removed.totalTopDepth;
    }
    if (st.window.length === 0) {
      st.sumE = 0;
      st.sumAbsE = 0;
      st.sumDepth = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Realized 1s Volatility Estimator & Exact Student-t Binary Fair Value
// ---------------------------------------------------------------------------

/**
 * Lanczos approximation for ln(Gamma(z)), accurate to ~1e-12 for z > 0.
 */
function logGamma(z: number): number {
  const g = 7;
  const p = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i++) {
    x += p[i] / (zm + i);
  }
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/**
 * Lentz continued fraction for regularized incomplete beta I_x(a, b).
 */
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) -
      logGamma(a) -
      logGamma(b) +
      a * Math.log(x) +
      b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * Exact Student-t cumulative distribution function F_nu(t) for any nu > 0.
 */
export function studentTCdf(t: number, nu: number): number {
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  if (t === 0) return 0.5;
  const df = Math.max(1, nu);
  const x = df / (df + t * t);
  const ib = regularizedIncompleteBeta(x, df / 2, 0.5);
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

export class AnchorVolatilityTracker {
  private readonly maxSamples: number;
  private readonly samples = new Map<
    "BTC" | "ETH",
    Array<{ tsMs: number; price: number }>
  >();

  constructor(maxSamples = 360) {
    this.maxSamples = Math.max(30, maxSamples);
  }

  public recordPrice(asset: "BTC" | "ETH", price: number, tsMs: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    let arr = this.samples.get(asset);
    if (!arr) {
      arr = [];
      this.samples.set(asset, arr);
    }
    const last = arr[arr.length - 1];
    // Sample at ~1-second resolution
    if (last && tsMs - last.tsMs < 800) return;
    arr.push({ tsMs, price });
    if (arr.length > this.maxSamples) arr.shift();
  }

  /**
   * Returns per-second realized log-return volatility sigma_1s with a sensible
   * crypto prior floor (~45% annualized = ~0.000080/sqrt(s)) when cold-starting.
   */
  public getSigmaPerSqrtSec(asset: "BTC" | "ETH"): {
    sigma1s: number;
    annualizedVol: number;
    sampleCount: number;
  } {
    const SECONDS_PER_YEAR = 365 * 24 * 3600;
    const defaultAnn = asset === "ETH" ? 0.65 : 0.52;
    const floorAnn = 0.25;
    const capAnn = 2.5;

    const arr = this.samples.get(asset);
    if (!arr || arr.length < 15) {
      const sigma1s = defaultAnn / Math.sqrt(SECONDS_PER_YEAR);
      return {
        sigma1s,
        annualizedVol: defaultAnn,
        sampleCount: arr ? arr.length : 0,
      };
    }

    let sumSqPerSec = 0;
    let count = 0;
    for (let i = 1; i < arr.length; i++) {
      const dtSec = (arr[i].tsMs - arr[i - 1].tsMs) / 1000;
      if (dtSec <= 0.2 || dtSec > 30) continue;
      const r = Math.log(arr[i].price / arr[i - 1].price);
      sumSqPerSec += (r * r) / dtSec;
      count += 1;
    }

    if (count < 10) {
      const sigma1s = defaultAnn / Math.sqrt(SECONDS_PER_YEAR);
      return { sigma1s, annualizedVol: defaultAnn, sampleCount: count };
    }

    const rawSigma1s = Math.sqrt(sumSqPerSec / count);
    const rawAnn = rawSigma1s * Math.sqrt(SECONDS_PER_YEAR);
    const clampedAnn = Math.max(floorAnn, Math.min(capAnn, rawAnn));
    return {
      sigma1s: clampedAnn / Math.sqrt(SECONDS_PER_YEAR),
      annualizedVol: Number(clampedAnn.toFixed(4)),
      sampleCount: count,
    };
  }
}

export interface BinaryFairValueResult {
  pYesFair: number;
  pNoFair: number;
  zScore: number;
  effectiveTauSec: number;
  nu: number;
}

/**
 * Computes fat-tailed Student-t fair probability P(S_T >= K) accounting for
 * Kalshi's final-60s settlement averaging window.
 */
export function computeBinaryFairValueStudentT(params: {
  anchorPrice: number;
  strikePrice: number;
  tauSec: number;
  sigma1s: number;
  nu?: number;
  avg60sValue?: number | null;
}): BinaryFairValueResult {
  const nu = Math.max(2.5, params.nu ?? 5);
  const tau = Math.max(1, params.tauSec);

  // Kalshi settles on the 60s average at maturity. For tau > 60s, variance is
  // reduced by 40s (since Var of final 60s average adds tau_avg/3 = 20s vs 60s).
  // Inside final 60s, blend realized avg60s with remaining Brownian bridge.
  let effectiveAnchor = params.anchorPrice;
  let effectiveTauSec = tau;
  if (tau > 60) {
    effectiveTauSec = tau - 40;
  } else {
    const elapsedInFinal60 = 60 - tau;
    const remFrac = tau / 60;
    if (
      params.avg60sValue !== undefined &&
      params.avg60sValue !== null &&
      Number.isFinite(params.avg60sValue) &&
      params.avg60sValue > 0
    ) {
      effectiveAnchor =
        (elapsedInFinal60 / 60) * params.avg60sValue +
        remFrac * params.anchorPrice;
    }
    effectiveTauSec = Math.max(1, (tau * remFrac * remFrac) / 3);
  }

  const stdLogMove = params.sigma1s * Math.sqrt(effectiveTauSec);
  if (
    !Number.isFinite(stdLogMove) ||
    stdLogMove <= 1e-12 ||
    params.anchorPrice <= 0 ||
    params.strikePrice <= 0
  ) {
    const pYes = effectiveAnchor >= params.strikePrice ? 0.99 : 0.01;
    return {
      pYesFair: pYes,
      pNoFair: Number((1 - pYes).toFixed(6)),
      zScore: effectiveAnchor >= params.strikePrice ? 10 : -10,
      effectiveTauSec,
      nu,
    };
  }

  // Normalize Student-t scale so Var(t_nu * scale) = stdLogMove^2
  const scale = stdLogMove * Math.sqrt((nu - 2) / nu);
  const zScore = Math.log(effectiveAnchor / params.strikePrice) / scale;
  const pYesRaw = studentTCdf(zScore, nu);
  const pYesFair = Number(Math.max(0.005, Math.min(0.995, pYesRaw)).toFixed(6));

  return {
    pYesFair,
    pNoFair: Number((1 - pYesFair).toFixed(6)),
    zScore: Number(zScore.toFixed(4)),
    effectiveTauSec: Number(effectiveTauSec.toFixed(2)),
    nu,
  };
}

// ---------------------------------------------------------------------------
// 3. Frozen-Eligible Strategy Parameters & Ancla-OFI + Escalera Evaluators
// ---------------------------------------------------------------------------

export interface AnclaFase2StrategyParams {
  studentTNu: number;
  minEdgeUsd: number;
  ofiWindowMs: number;
  minOfiBboUpdates: number;
  /** Blocks Maker quote if BBO OFI against our direction exceeds this magnitude. */
  adverseOfiBlockThreshold: number;
  /** Minimum directional OFI alignment required (-0.10 = allow neutral/aligned, block opposing flow). */
  minOfiAlignment: number;
  minTauSec15m: number;
  maxTauSec15m: number;
  minPriceUsd: number;
  maxPriceUsd: number;
  /** Ladder KXBTCD minimum riskless arb edge in USD after fees. */
  ladderMinArbEdgeUsd: number;
  /** Ladder KXBTCD minimum Student-t relative-value Maker edge in USD. */
  ladderMinRvEdgeUsd: number;
  kellyFraction: number;
  maxRiskPctPerTrade: number;
  maxContractsPerOrder: number;
  makerLatencyMs: number;
  orderTtlMs: number;
  accountPrecision: KalshiAccountPrecision;
}

export const DEFAULT_ANCLA_FASE2_PARAMS: Readonly<AnclaFase2StrategyParams> =
  Object.freeze({
    studentTNu: 5,
    minEdgeUsd: 0.03,
    ofiWindowMs: 10_000,
    minOfiBboUpdates: 3,
    adverseOfiBlockThreshold: 0.35,
    minOfiAlignment: -0.1,
    minTauSec15m: 90,
    maxTauSec15m: 810,
    minPriceUsd: 0.12,
    maxPriceUsd: 0.88,
    ladderMinArbEdgeUsd: 0.015,
    ladderMinRvEdgeUsd: 0.04,
    kellyFraction: 0.25,
    maxRiskPctPerTrade: 0.02,
    maxContractsPerOrder: 3,
    makerLatencyMs: 500,
    orderTtlMs: 30_000,
    accountPrecision: "direct",
  });

export interface ProposedPaperOrder {
  strategy: "ANCLA_OFI_15M" | "ESCALERA_ARB" | "ESCALERA_RV";
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  side: "yes" | "no";
  role: "maker" | "taker";
  limitPriceUsd: number;
  pFair: number;
  expectedEdgeUsd: number;
  feePerContractUsd: number;
  ofiNorm: number;
  ofiSource: "coinbase_book_bbo_only";
  zScore: number;
  tauSec: number;
  floorStrike: number;
  anchorPrice: number;
  reason: string;
}

/**
 * Evaluates a single 15m Kalshi BTC/ETH market for Ancla-OFI Maker quoting.
 */
export function evaluateAnclaOfiSignal(input: {
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  floorStrike: number;
  anchorPrice: number;
  avg60sValue: number | null;
  tauSec: number;
  sigma1s: number;
  bestYesBid: number | null;
  bestYesAsk: number | null;
  bestNoBid: number | null;
  bestNoAsk: number | null;
  ofi: OfiSnapshot | null;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  params: AnclaFase2StrategyParams;
}): ProposedPaperOrder | null {
  const { params, ofi } = input;
  if (input.tauSec < params.minTauSec15m || input.tauSec > params.maxTauSec15m) {
    return null;
  }
  if (!ofi || ofi.bboUpdatesInWindow < params.minOfiBboUpdates) {
    return null;
  }

  const fv = computeBinaryFairValueStudentT({
    anchorPrice: input.anchorPrice,
    strikePrice: input.floorStrike,
    tauSec: input.tauSec,
    sigma1s: input.sigma1s,
    nu: params.studentTNu,
    avg60sValue: input.avg60sValue,
  });

  const candidates: ProposedPaperOrder[] = [];

  // Candidate 1: Post-only YES Maker bid
  if (input.bestYesBid !== null && input.bestYesAsk !== null) {
    // Join best bid, or step +$0.01 inside spread if spread >= $0.02 (strictly post-only < bestYesAsk)
    const spread = Number((input.bestYesAsk - input.bestYesBid).toFixed(4));
    const quotePrice =
      spread >= 0.02
        ? Number((input.bestYesBid + 0.01).toFixed(4))
        : input.bestYesBid;

    if (
      quotePrice < input.bestYesAsk &&
      quotePrice >= params.minPriceUsd &&
      quotePrice <= params.maxPriceUsd
    ) {
      // CKS BBO OFI alignment: YES benefits from positive/non-adverse spot buying pressure
      const ofiOk =
        ofi.ofiNorm >= params.minOfiAlignment &&
        ofi.ofiNorm > -params.adverseOfiBlockThreshold;
      if (ofiOk) {
        const fee = calculateKalshiSingleFillFee({
          contracts: 1,
          priceUsd: quotePrice,
          role: "maker",
          feeType: input.feeType,
          feeMultiplier: input.feeMultiplier,
          accountPrecision: params.accountPrecision,
        });
        const netEdge = Number((fv.pYesFair - quotePrice - fee.netFeeUsd).toFixed(6));
        if (netEdge >= params.minEdgeUsd) {
          candidates.push({
            strategy: "ANCLA_OFI_15M",
            seriesTicker: input.seriesTicker,
            eventTicker: input.eventTicker,
            ticker: input.ticker,
            side: "yes",
            role: "maker",
            limitPriceUsd: quotePrice,
            pFair: fv.pYesFair,
            expectedEdgeUsd: netEdge,
            feePerContractUsd: fee.netFeeUsd,
            ofiNorm: ofi.ofiNorm,
            ofiSource: "coinbase_book_bbo_only",
            zScore: fv.zScore,
            tauSec: input.tauSec,
            floorStrike: input.floorStrike,
            anchorPrice: input.anchorPrice,
            reason: `YES Maker edge ${(netEdge * 100).toFixed(2)}c | pFair=${(fv.pYesFair * 100).toFixed(1)}% vs q=${(quotePrice * 100).toFixed(1)}c | BBO OFI=${ofi.ofiNorm.toFixed(2)}`,
          });
        }
      }
    }
  }

  // Candidate 2: Post-only NO Maker bid
  if (input.bestNoBid !== null && input.bestNoAsk !== null) {
    const spread = Number((input.bestNoAsk - input.bestNoBid).toFixed(4));
    const quotePrice =
      spread >= 0.02
        ? Number((input.bestNoBid + 0.01).toFixed(4))
        : input.bestNoBid;

    if (
      quotePrice < input.bestNoAsk &&
      quotePrice >= params.minPriceUsd &&
      quotePrice <= params.maxPriceUsd
    ) {
      // CKS BBO OFI alignment: NO benefits from negative/non-adverse spot selling pressure
      const ofiOk =
        -ofi.ofiNorm >= params.minOfiAlignment &&
        ofi.ofiNorm < params.adverseOfiBlockThreshold;
      if (ofiOk) {
        const fee = calculateKalshiSingleFillFee({
          contracts: 1,
          priceUsd: quotePrice,
          role: "maker",
          feeType: input.feeType,
          feeMultiplier: input.feeMultiplier,
          accountPrecision: params.accountPrecision,
        });
        const netEdge = Number((fv.pNoFair - quotePrice - fee.netFeeUsd).toFixed(6));
        if (netEdge >= params.minEdgeUsd) {
          candidates.push({
            strategy: "ANCLA_OFI_15M",
            seriesTicker: input.seriesTicker,
            eventTicker: input.eventTicker,
            ticker: input.ticker,
            side: "no",
            role: "maker",
            limitPriceUsd: quotePrice,
            pFair: fv.pNoFair,
            expectedEdgeUsd: netEdge,
            feePerContractUsd: fee.netFeeUsd,
            ofiNorm: ofi.ofiNorm,
            ofiSource: "coinbase_book_bbo_only",
            zScore: fv.zScore,
            tauSec: input.tauSec,
            floorStrike: input.floorStrike,
            anchorPrice: input.anchorPrice,
            reason: `NO Maker edge ${(netEdge * 100).toFixed(2)}c | pFair=${(fv.pNoFair * 100).toFixed(1)}% vs q=${(quotePrice * 100).toFixed(1)}c | BBO OFI=${ofi.ofiNorm.toFixed(2)}`,
          });
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.expectedEdgeUsd - a.expectedEdgeUsd);
  return candidates[0];
}

export interface LadderStrikeSnapshot {
  seriesTicker: string;
  eventTicker: string;
  ticker: string;
  floorStrike: number;
  tauSec: number;
  bestYesBid: number | null;
  bestYesAsk: number | null;
  bestNoBid: number | null;
  bestNoAsk: number | null;
}

/**
 * Evaluates KXBTCD hourly ladder strikes for:
 * (1) Strict cross-strike monotonicity arbitrage: YES(K_low) + NO(K_high) < $1.00 - fees
 *     (mathematically guarantees >= $1.00 payout, and $2.00 if S_T lands in [K_low, K_high)).
 * (2) Relative-value Student-t curve Maker mispricing aligned with Coinbase BBO OFI.
 */
export function evaluateEscaleraLadderSignals(input: {
  strikes: LadderStrikeSnapshot[];
  anchorPrice: number;
  avg60sValue: number | null;
  sigma1s: number;
  ofi: OfiSnapshot | null;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  params: AnclaFase2StrategyParams;
}): ProposedPaperOrder[] {
  const { params, ofi } = input;
  const sorted = [...input.strikes]
    .filter((s) => Number.isFinite(s.floorStrike) && s.tauSec >= 180)
    .sort((a, b) => a.floorStrike - b.floorStrike);

  if (sorted.length < 2) return [];

  // 1) Check strict monotonicity arbitrage across adjacent strikes K_i < K_j
  for (let i = 0; i < sorted.length; i++) {
    const low = sorted[i];
    if (low.bestYesAsk === null) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const high = sorted[j];
      if (high.eventTicker !== low.eventTicker) continue;
      if (high.bestNoAsk === null) continue;

      const feeLow = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: low.bestYesAsk,
        role: "taker",
        feeType: input.feeType,
        feeMultiplier: input.feeMultiplier,
        accountPrecision: params.accountPrecision,
      });
      const feeHigh = calculateKalshiSingleFillFee({
        contracts: 1,
        priceUsd: high.bestNoAsk,
        role: "taker",
        feeType: input.feeType,
        feeMultiplier: input.feeMultiplier,
        accountPrecision: params.accountPrecision,
      });

      const totalCost =
        low.bestYesAsk + high.bestNoAsk + feeLow.netFeeUsd + feeHigh.netFeeUsd;
      const arbEdge = Number((1 - totalCost).toFixed(6));

      if (arbEdge >= params.ladderMinArbEdgeUsd) {
        const fvLow = computeBinaryFairValueStudentT({
          anchorPrice: input.anchorPrice,
          strikePrice: low.floorStrike,
          tauSec: low.tauSec,
          sigma1s: input.sigma1s,
          nu: params.studentTNu,
          avg60sValue: input.avg60sValue,
        });
        const fvHigh = computeBinaryFairValueStudentT({
          anchorPrice: input.anchorPrice,
          strikePrice: high.floorStrike,
          tauSec: high.tauSec,
          sigma1s: input.sigma1s,
          nu: params.studentTNu,
          avg60sValue: input.avg60sValue,
        });
        const ofiNorm = ofi?.ofiNorm ?? 0;
        return [
          {
            strategy: "ESCALERA_ARB",
            seriesTicker: low.seriesTicker,
            eventTicker: low.eventTicker,
            ticker: low.ticker,
            side: "yes",
            role: "taker",
            limitPriceUsd: low.bestYesAsk,
            pFair: fvLow.pYesFair,
            expectedEdgeUsd: arbEdge / 2,
            feePerContractUsd: feeLow.netFeeUsd,
            ofiNorm,
            ofiSource: "coinbase_book_bbo_only",
            zScore: fvLow.zScore,
            tauSec: low.tauSec,
            floorStrike: low.floorStrike,
            anchorPrice: input.anchorPrice,
            reason: `Escalera Arb leg1 YES(${low.floorStrike}) + NO(${high.floorStrike}) guaranteed >=1.00 | edge=${(arbEdge * 100).toFixed(2)}c`,
          },
          {
            strategy: "ESCALERA_ARB",
            seriesTicker: high.seriesTicker,
            eventTicker: high.eventTicker,
            ticker: high.ticker,
            side: "no",
            role: "taker",
            limitPriceUsd: high.bestNoAsk,
            pFair: fvHigh.pNoFair,
            expectedEdgeUsd: arbEdge / 2,
            feePerContractUsd: feeHigh.netFeeUsd,
            ofiNorm,
            ofiSource: "coinbase_book_bbo_only",
            zScore: fvHigh.zScore,
            tauSec: high.tauSec,
            floorStrike: high.floorStrike,
            anchorPrice: input.anchorPrice,
            reason: `Escalera Arb leg2 YES(${low.floorStrike}) + NO(${high.floorStrike}) guaranteed >=1.00 | edge=${(arbEdge * 100).toFixed(2)}c`,
          },
        ];
      }
    }
  }

  // 2) Relative-value Maker quote on best mispriced ladder strike aligned with BBO OFI
  if (!ofi || ofi.bboUpdatesInWindow < params.minOfiBboUpdates) return [];
  let bestRv: ProposedPaperOrder | null = null;
  for (const s of sorted) {
    const candidate = evaluateAnclaOfiSignal({
      seriesTicker: s.seriesTicker,
      eventTicker: s.eventTicker,
      ticker: s.ticker,
      floorStrike: s.floorStrike,
      anchorPrice: input.anchorPrice,
      avg60sValue: input.avg60sValue,
      tauSec: s.tauSec,
      sigma1s: input.sigma1s,
      bestYesBid: s.bestYesBid,
      bestYesAsk: s.bestYesAsk,
      bestNoBid: s.bestNoBid,
      bestNoAsk: s.bestNoAsk,
      ofi,
      feeType: input.feeType,
      feeMultiplier: input.feeMultiplier,
      params: {
        ...params,
        minEdgeUsd: params.ladderMinRvEdgeUsd,
        minTauSec15m: 180,
        maxTauSec15m: 3500,
      },
    });
    if (candidate) {
      const rv: ProposedPaperOrder = {
        ...candidate,
        strategy: "ESCALERA_RV",
      };
      if (!bestRv || rv.expectedEdgeUsd > bestRv.expectedEdgeUsd) {
        bestRv = rv;
      }
    }
  }

  return bestRv ? [bestRv] : [];
}

// ---------------------------------------------------------------------------
// 4. Fractional Kelly Micro-Lot Sizer
// ---------------------------------------------------------------------------

/**
 * Computes conservative fractional Kelly contract count for a binary contract
 * with net cost `c = limitPriceUsd + feePerContractUsd` and win prob `pFair`.
 * Full binary Kelly fraction: f* = (p - c) / (1 - c).
 */
export function computeFractionalKellyContracts(params: {
  bankrollUsd: number;
  pFair: number;
  limitPriceUsd: number;
  feePerContractUsd: number;
  kellyFraction: number;
  maxRiskPctPerTrade: number;
  maxContractsPerOrder: number;
}): { contracts: number; rawKellyFraction: number; appliedRiskUsd: number } {
  const cost = params.limitPriceUsd + params.feePerContractUsd;
  if (
    !Number.isFinite(params.bankrollUsd) ||
    params.bankrollUsd <= 0 ||
    cost <= 0 ||
    cost >= 1 ||
    params.pFair <= cost
  ) {
    return { contracts: 0, rawKellyFraction: 0, appliedRiskUsd: 0 };
  }

  const rawKelly = (params.pFair - cost) / (1 - cost);
  const scaledFraction = Math.min(
    params.maxRiskPctPerTrade,
    Math.max(0, rawKelly * params.kellyFraction)
  );
  const riskBudgetUsd = params.bankrollUsd * scaledFraction;
  const rawContracts = Math.floor(riskBudgetUsd / cost);
  const contracts = Math.max(
    0,
    Math.min(params.maxContractsPerOrder, rawContracts)
  );

  return {
    contracts,
    rawKellyFraction: Number(rawKelly.toFixed(4)),
    appliedRiskUsd: Number((contracts * cost).toFixed(4)),
  };
}
