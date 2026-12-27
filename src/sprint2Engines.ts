/**
 * Sprint 2 — Specialized 15-Minute Full-Window Quantitative Engines
 *
 * Implements:
 *   1. Phase A (14.2m -> 11.0m): 100% Post-Only Maker engine with Inventory Skew & Anti-Toxic Flow cancel
 *   2. Phase D (01:00 -> 00:00): Deterministic TWAP-60s (CF Benchmarks BRTI) mathematical floor/ceiling arbitrage
 *   3. Exact Round-Split Scheduler: 2 trades/round max (1 in Phase A/B + 1 in Phase D Endgame/TWAP)
 *   4. Microstructure Markout (+5s / +30s / +60s) & Real Fee Rounding-Drag Tracker
 */

import { kalshiOrderFeeUsd } from "./marketAnalyzer.js";

export type Sprint2RoundPhase = "phase_a_maker" | "phase_b_core" | "phase_c_preclose" | "phase_d_twap" | "closed";

export function classifySprint2Phase(minutesLeft: number): Sprint2RoundPhase {
  if (!Number.isFinite(minutesLeft) || minutesLeft <= 0) return "closed";
  if (minutesLeft <= 1.0) return "phase_d_twap";
  if (minutesLeft <= 3.0) return "phase_c_preclose";
  if (minutesLeft <= 11.0) return "phase_b_core";
  if (minutesLeft <= 14.2) return "phase_a_maker";
  return "closed";
}

/**
 * Exact Kalshi quadratic fee in cents per contract for a specific order clip size,
 * accounting for whole-cent upward rounding drag on small 1–3 contract lots.
 */
export function kalshiRoundedFeeCentsPerContract(
  priceCents: number,
  contracts: number,
  isMaker: boolean
): { rawFeeCentsPerCt: number; roundedFeeCentsPerCt: number; totalRoundedFeeUsd: number; roundingDragCentsPerCt: number } {
  const n = Math.max(1, Math.trunc(contracts));
  const p = Math.max(1, Math.min(99, priceCents)) / 100;
  const rate = isMaker ? 1.75 : 7.0;
  const rawFeeCentsPerCt = rate * p * (1 - p);
  const totalRoundedFeeUsd = kalshiOrderFeeUsd(priceCents, n, isMaker);
  const roundedFeeCentsPerCt = (totalRoundedFeeUsd * 100) / n;
  return {
    rawFeeCentsPerCt: Number(rawFeeCentsPerCt.toFixed(4)),
    roundedFeeCentsPerCt: Number(roundedFeeCentsPerCt.toFixed(4)),
    totalRoundedFeeUsd: Number(totalRoundedFeeUsd.toFixed(4)),
    roundingDragCentsPerCt: Number(Math.max(0, roundedFeeCentsPerCt - rawFeeCentsPerCt).toFixed(4)),
  };
}

/**
 * Allows up to 2 trades per 15-minute round when Phase A/D split is enabled:
 *   - Max 1 entry in Phase A / B combined
 *   - Max 1 entry in Phase D (Endgame / TWAP-60s)
 * Also enforces Kalshi Basic rate-limit token reserve (1 order = 10 write tokens).
 */
export function canEnterRoundWithPhaseSplit(params: {
  phase: Sprint2RoundPhase;
  phaseABTradesInRound: number;
  phaseDTradesInRound: number;
  writeTokensAvailable?: number;
  maxDailyTradesPerSeries?: number;
  todaySeriesTrades?: number;
}): { allowed: boolean; reasonEs: string } {
  if (params.phase === "closed") {
    return { allowed: false, reasonEs: "Ventana de 15m cerrada." };
  }
  if (params.writeTokensAvailable !== undefined && params.writeTokensAvailable < 10) {
    return {
      allowed: false,
      reasonEs: `Rate-limit Kalshi: tokens insuficientes (${params.writeTokensAvailable} < 10 por orden).`,
    };
  }
  if (
    params.maxDailyTradesPerSeries !== undefined &&
    params.todaySeriesTrades !== undefined &&
    params.todaySeriesTrades >= params.maxDailyTradesPerSeries
  ) {
    return { allowed: false, reasonEs: "Límite diario de trades por serie alcanzado." };
  }
  const total = params.phaseABTradesInRound + params.phaseDTradesInRound;
  if (total >= 2) {
    return { allowed: false, reasonEs: "Tope de 2 trades por ronda alcanzado (1 A/B + 1 D)." };
  }
  if ((params.phase === "phase_a_maker" || params.phase === "phase_b_core") && params.phaseABTradesInRound >= 1) {
    return { allowed: false, reasonEs: "Ya se usó el slot único de Fase A/B en esta ronda." };
  }
  if (params.phase === "phase_d_twap" && params.phaseDTradesInRound >= 1) {
    return { allowed: false, reasonEs: "Ya se usó el slot único de Fase D (TWAP/Endgame) en esta ronda." };
  }
  return { allowed: true, reasonEs: "" };
}

// ============================================================================
// 1. PHASE A (14.2m -> 11.0m): MAKER-ONLY WITH INVENTORY SKEW & TOXIC SHIELD
// ============================================================================

export interface PhaseAMakerQuotePlan {
  shouldQuote: boolean;
  postOnly: true; // Hard invariant: Phase A never crosses as Taker
  side: "yes" | "no";
  quotePriceCents: number;
  skewCents: number;
  netEdgeCents: number;
  feeCentsPerCt: number;
  reasonEs: string;
}

export function evaluatePhaseAMakerQuote(params: {
  enabled: boolean;
  minutesLeft: number;
  side: "yes" | "no";
  bidCents: number | null;
  askCents: number | null;
  fairSideProb: number; // calibrated probability for `side` in (0, 1)
  confluenceCount: number; // 0..4 (EMA, VWAP, 3m mom, OBI/lag)
  obiAligned?: boolean;
  leadLagAligned?: boolean;
  inventoryNetContracts?: number; // positive = long `side`, negative = short `side`
  contracts: number;
  minEdgeMakerCents?: number; // default 7c
  minPriceCents?: number; // default 42c (Maker range 42-66c)
  maxPriceCents?: number; // default 66c
}): PhaseAMakerQuotePlan {
  const deny = (reasonEs: string): PhaseAMakerQuotePlan => ({
    shouldQuote: false,
    postOnly: true,
    side: params.side,
    quotePriceCents: 0,
    skewCents: 0,
    netEdgeCents: 0,
    feeCentsPerCt: 0,
    reasonEs,
  });

  if (!params.enabled) return deny("Fase A Maker-Only desactivada por feature flag.");
  if (params.minutesLeft < 11.0 || params.minutesLeft > 14.2) {
    return deny(`Fuera de ventana Fase A (${params.minutesLeft.toFixed(2)}m; requiere 11.0–14.2m).`);
  }
  const bid = Number(params.bidCents);
  const ask = Number(params.askCents);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid < 1 || ask > 99 || ask <= bid) {
    return deny("Libro bilateral inválido en Fase A.");
  }

  const spread = ask - bid;
  const minEdge = Number(params.minEdgeMakerCents ?? 7.0);
  const minPx = Math.trunc(Number(params.minPriceCents ?? 42));
  const maxPx = Math.trunc(Number(params.maxPriceCents ?? 66));

  const hasConfluenceOrFlow =
    params.confluenceCount >= 2 || Boolean(params.obiAligned) || Boolean(params.leadLagAligned);
  const hasSpreadMm = spread >= 2;
  if (!hasConfluenceOrFlow && !hasSpreadMm) {
    return deny(`Fase A exige confluencia >=2/4 (actual ${params.confluenceCount}) o spread >=2¢ (actual ${spread}¢).`);
  }

  // Avellaneda-Stoikov-inspired inventory skew: shade quote down when already long this side
  const inv = Number(params.inventoryNetContracts ?? 0);
  const skewCents = inv >= 4 ? -2 : inv >= 2 ? -1 : inv <= -2 ? 1 : 0;

  // Base passive quote: Bid + 1c when spread >= 2c (never cross Ask!), otherwise Bid
  const basePx = spread >= 2 ? Math.min(ask - 1, bid + 1) : bid;
  const quotePx = Math.max(1, Math.min(ask - 1, basePx + skewCents));

  if (quotePx < minPx || quotePx > maxPx) {
    return deny(`Precio Maker Fase A (${quotePx}¢) fuera de rango permitido ${minPx}–${maxPx}¢.`);
  }

  const feeInfo = kalshiRoundedFeeCentsPerContract(quotePx, params.contracts, true);
  const netEdgeCents = Number((params.fairSideProb * 100 - quotePx - feeInfo.roundedFeeCentsPerCt).toFixed(2));
  if (netEdgeCents < minEdge) {
    return deny(
      `Edge Maker neto insuficiente en Fase A (${netEdgeCents.toFixed(2)}¢ < +${minEdge.toFixed(1)}¢ tras fee ${feeInfo.roundedFeeCentsPerCt.toFixed(2)}¢).`
    );
  }

  return {
    shouldQuote: true,
    postOnly: true,
    side: params.side,
    quotePriceCents: quotePx,
    skewCents,
    netEdgeCents,
    feeCentsPerCt: feeInfo.roundedFeeCentsPerCt,
    reasonEs: `Fase A Maker post_only @ ${quotePx}¢ (skew ${skewCents >= 0 ? "+" : ""}${skewCents}¢, spread ${spread}¢, EV +${netEdgeCents.toFixed(1)}¢, fee ${feeInfo.roundedFeeCentsPerCt.toFixed(2)}¢/ct).`,
  };
}

/**
 * Anti-adverse-selection (toxic flow) cancellation shield for resting Phase A Maker orders.
 * Cancels immediately if spot moves > 0.03% against the resting side in under 1 second.
 */
export function shouldCancelPhaseAMakerToxicFlow(params: {
  side: "yes" | "no";
  yesIsAbove: boolean | null;
  spotAtPlace: number;
  currentSpot: number;
  elapsedMs: number;
  maxAdverseMovePct?: number; // default 0.03%
  windowMs?: number; // default 1000ms
}): { cancel: boolean; adverseMovePct: number; reasonEs: string } {
  const maxPct = Number(params.maxAdverseMovePct ?? 0.03);
  const winMs = Number(params.windowMs ?? 1_000);
  if (
    !Number.isFinite(params.spotAtPlace) ||
    params.spotAtPlace <= 0 ||
    !Number.isFinite(params.currentSpot) ||
    params.currentSpot <= 0
  ) {
    return { cancel: false, adverseMovePct: 0, reasonEs: "" };
  }
  const rawMovePct = ((params.currentSpot - params.spotAtPlace) / params.spotAtPlace) * 100;
  const sideBenefitsFromUp = params.yesIsAbove === false ? params.side === "no" : params.side === "yes";
  const adverseMovePct = sideBenefitsFromUp ? Math.max(0, -rawMovePct) : Math.max(0, rawMovePct);
  const triggered = adverseMovePct > maxPct && params.elapsedMs <= winMs;
  return {
    cancel: triggered,
    adverseMovePct: Number(adverseMovePct.toFixed(4)),
    reasonEs: triggered
      ? `Escudo toxic-flow Fase A: spot movió ${adverseMovePct.toFixed(3)}% en contra en ${params.elapsedMs}ms (> ${maxPct}% en <${winMs}ms). Cancelando post_only.`
      : "",
  };
}

// ============================================================================
// 2. PHASE D (01:00 -> 00:00): DETERMINISTIC TWAP-60s MATHEMATICAL ARBITRAGE
// ============================================================================

export interface Twap60sBounds {
  elapsedSec: number; // k locked 1s samples (0..60)
  remainingSec: number; // 60 - k
  lockedAvg: number;
  sigma1sUsd: number;
  sigmaHorizonUsd: number; // 3 * sigma1s * sqrt(remainingSec)
  floorTwap: number; // worst-case lower bound at -zSigma
  ceilingTwap: number; // worst-case upper bound at +zSigma
  projectedTwap: number;
  pYesLock: number; // statistical probability final TWAP >= targetPrice (tie favors YES)
  pNoLock: number;
  winningSide: "yes" | "no";
  isMathematicallyLocked: boolean;
}

function normalCdfStd(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

/**
 * Computes exact mathematical floor/ceiling bounds for Kalshi's 60-second CF Benchmarks BRTI TWAP:
 *   TWAP_60 = (sum of k locked 1s prints + (60 - k) * E[future_print]) / 60
 * Remaining volatility uses ±3σ (default zSigma=3.0) with tie (>= target) resolving YES.
 */
export function computeTwap60sBounds(params: {
  lockedSamples: ReadonlyArray<number>; // 1s prints already observed inside the final 60s
  currentSpot: number;
  targetPrice: number;
  yesIsAbove?: boolean | null;
  sigma1sPct?: number; // realized 1s return volatility in % (e.g. 0.008%)
  zSigma?: number; // default 3.0
}): Twap60sBounds {
  const validLocked = params.lockedSamples.filter((v) => Number.isFinite(v) && v > 0);
  const k = Math.min(60, validLocked.length);
  const rem = 60 - k;
  const spot = Math.max(1e-6, Number(params.currentSpot));
  const target = Math.max(1e-6, Number(params.targetPrice));
  const zSigma = Math.max(1.5, Math.min(5.0, Number(params.zSigma ?? 3.0)));
  const lockedSum = validLocked.slice(-k).reduce((acc, v) => acc + v, 0);
  const lockedAvg = k > 0 ? lockedSum / k : spot;

  const sigma1sPct = Math.max(0.001, Number(params.sigma1sPct ?? 0.008));
  const sigma1sUsd = spot * (sigma1sPct / 100);
  // Variance of the average of `rem` correlated random-walk steps ~ rem*(rem+1)*(2*rem+1)/(6*rem^2) * sigma1s^2
  const rwVarFactor = rem > 0 ? (rem * (rem + 1) * (2 * rem + 1)) / 6 : 0;
  const twapStdUsd = (sigma1sUsd * Math.sqrt(rwVarFactor)) / 60;
  const projectedTwap = (lockedSum + rem * spot) / 60;
  const sigmaHorizonUsd = zSigma * twapStdUsd;

  const floorTwap = projectedTwap - sigmaHorizonUsd;
  const ceilingTwap = projectedTwap + sigmaHorizonUsd;

  // Kalshi inclusive tie rule: >= target resolves YES (when yesIsAbove !== false)
  let pAbove: number;
  if (rem === 0) {
    pAbove = lockedAvg >= target ? 1.0 : 0.0;
  } else if (twapStdUsd <= 1e-12) {
    pAbove = projectedTwap >= target ? 1.0 : 0.0;
  } else {
    const z = (projectedTwap - target) / twapStdUsd;
    pAbove = normalCdfStd(z);
  }

  const pYesLock = params.yesIsAbove === false ? 1 - pAbove : pAbove;
  const pNoLock = 1 - pYesLock;
  const winningSide: "yes" | "no" = pYesLock >= pNoLock ? "yes" : "no";

  // Strictly locked against ±3σ tail
  const yesLocked = params.yesIsAbove === false ? ceilingTwap < target : floorTwap >= target;
  const noLocked = params.yesIsAbove === false ? floorTwap >= target : ceilingTwap < target;

  return {
    elapsedSec: k,
    remainingSec: rem,
    lockedAvg: Number(lockedAvg.toFixed(4)),
    sigma1sUsd: Number(sigma1sUsd.toFixed(4)),
    sigmaHorizonUsd: Number(sigmaHorizonUsd.toFixed(4)),
    floorTwap: Number(floorTwap.toFixed(4)),
    ceilingTwap: Number(ceilingTwap.toFixed(4)),
    projectedTwap: Number(projectedTwap.toFixed(4)),
    pYesLock: Number(pYesLock.toFixed(6)),
    pNoLock: Number(pNoLock.toFixed(6)),
    winningSide,
    isMathematicallyLocked: yesLocked || noLocked,
  };
}

export interface PhaseDTwapEntryDecision {
  shouldEnter: boolean;
  side: "yes" | "no";
  orderType: "ioc_taker";
  slipCents: 0; // Hard invariant: Phase D enters strictly at 0c slip
  askCents: number;
  pLock: number;
  feeCentsPerCt: number;
  netEdgeCents: number;
  maxExposurePct: number;
  bounds: Twap60sBounds;
  reasonEs: string;
}

export function evaluatePhaseDTwap60sEntry(params: {
  enabled: boolean;
  secondsLeft: number;
  lockedSamples: ReadonlyArray<number>;
  currentSpot: number;
  targetPrice: number;
  yesIsAbove?: boolean | null;
  yesAskCents: number | null;
  noAskCents: number | null;
  contracts: number;
  sigma1sPct?: number;
  minNetEdgeCents?: number; // default +2.5c
  maxAskCents?: number; // default 95c
  maxExposurePct?: number; // default 10% (clamped <= 10%)
  phase?: "phase_c_preclose" | "phase_d_twap";
}): PhaseDTwapEntryDecision {
  const bounds = computeTwap60sBounds({
    lockedSamples: params.lockedSamples,
    currentSpot: params.currentSpot,
    targetPrice: params.targetPrice,
    yesIsAbove: params.yesIsAbove,
    sigma1sPct: params.sigma1sPct,
  });
  const isPhaseC = params.phase === "phase_c_preclose";
  const capPct = isPhaseC
    ? Math.min(2.0, Math.max(0.5, Number(params.maxExposurePct ?? 2.0)))
    : Math.min(10.0, Math.max(1.0, Number(params.maxExposurePct ?? 10.0)));
  const side = bounds.winningSide;
  const ask = Number(side === "yes" ? params.yesAskCents : params.noAskCents);
  const pLock = side === "yes" ? bounds.pYesLock : bounds.pNoLock;
  const minEdge = Number(params.minNetEdgeCents ?? 2.5);
  const maxAsk = Math.trunc(Number(params.maxAskCents ?? 95));

  const deny = (reasonEs: string, feeCents = 0, edge = 0): PhaseDTwapEntryDecision => ({
    shouldEnter: false,
    side,
    orderType: "ioc_taker",
    slipCents: 0,
    askCents: Number.isFinite(ask) ? ask : 0,
    pLock,
    feeCentsPerCt: feeCents,
    netEdgeCents: edge,
    maxExposurePct: capPct,
    bounds,
    reasonEs,
  });

  if (!params.enabled) return deny("Fase D TWAP-60s desactivada por feature flag.");
  if (params.secondsLeft <= 2 || params.secondsLeft > 60) {
    return deny(`Fuera de ventana TWAP-60s (${params.secondsLeft}s; requiere 3–60s).`);
  }
  if (!Number.isFinite(ask) || ask < 1 || ask > 99) {
    return deny("Ask inválido en ventana TWAP-60s.");
  }
  if (ask > maxAsk) {
    return deny(`Ask TWAP (${ask}¢) supera tope ${maxAsk}¢.`);
  }
  if (!bounds.isMathematicallyLocked) {
    return deny(
      `TWAP-60s aún no bloqueado contra ±3σ (piso ${bounds.floorTwap} / techo ${bounds.ceilingTwap} vs strike ${params.targetPrice}).`
    );
  }

  const feeInfo = kalshiRoundedFeeCentsPerContract(ask, params.contracts, false);
  const netEdgeCents = Number((pLock * 100 - ask - feeInfo.roundedFeeCentsPerCt).toFixed(2));
  if (netEdgeCents <= minEdge) {
    return deny(
      `Edge TWAP neto insuficiente (${netEdgeCents.toFixed(2)}¢ <= +${minEdge.toFixed(1)}¢ tras fee ${feeInfo.roundedFeeCentsPerCt.toFixed(2)}¢/ct).`,
      feeInfo.roundedFeeCentsPerCt,
      netEdgeCents
    );
  }

  return {
    shouldEnter: true,
    side,
    orderType: "ioc_taker",
    slipCents: 0,
    askCents: ask,
    pLock,
    feeCentsPerCt: feeInfo.roundedFeeCentsPerCt,
    netEdgeCents,
    maxExposurePct: capPct,
    bounds,
    reasonEs: `FASE D TWAP-60s LOCK [${bounds.elapsedSec}/60s] -> ${side.toUpperCase()} @ ${ask}¢ (0¢ slip) | P_lock ${(pLock * 100).toFixed(1)}% | Edge neto +${netEdgeCents.toFixed(2)}¢ | Cap ${capPct}%`,
  };
}

// ============================================================================
// 3. MICROSTRUCTURE MARKOUT (+5s / +30s / +60s) & REAL FEE TRACKER
// ============================================================================

export interface MarkoutRecord {
  orderId: string;
  ticker: string;
  side: "yes" | "no";
  phase: Sprint2RoundPhase | "unknown";
  isMaker: boolean;
  entryCents: number;
  contracts: number;
  filledAtMs: number;
  expectedFeeUsd: number;
  actualFeeUsd: number;
  feeRoundingDragCentsPerCt: number;
  markout5sCents: number | null;
  markout30sCents: number | null;
  markout60sCents: number | null;
}

export interface MarkoutSummary {
  totalFills: number;
  makerFills: number;
  takerFills: number;
  avgMarkout5sCents: number | null;
  avgMarkout30sCents: number | null;
  avgMarkout60sCents: number | null;
  toxicFillRatePct5s: number | null; // % of fills with markout5s < -2c
  avgFeeRoundingDragCentsPerCt: number | null;
  recent: MarkoutRecord[];
}

export class MicrostructureMarkoutTracker {
  private readonly records: MarkoutRecord[] = [];
  private readonly maxRecords: number;

  constructor(maxRecords = 400) {
    this.maxRecords = Math.max(50, maxRecords);
  }

  recordFill(params: {
    orderId: string;
    ticker: string;
    side: "yes" | "no";
    phase?: Sprint2RoundPhase | "unknown";
    isMaker: boolean;
    entryCents: number;
    contracts: number;
    actualFeeUsd?: number | null;
    filledAtMs?: number;
  }): MarkoutRecord {
    const filledAtMs = params.filledAtMs ?? Date.now();
    const feeInfo = kalshiRoundedFeeCentsPerContract(params.entryCents, params.contracts, params.isMaker);
    const expectedFeeUsd = Number(((feeInfo.rawFeeCentsPerCt * params.contracts) / 100).toFixed(4));
    const actualFeeUsd =
      params.actualFeeUsd != null && Number.isFinite(params.actualFeeUsd)
        ? Number(params.actualFeeUsd.toFixed(4))
        : feeInfo.totalRoundedFeeUsd;
    const dragCentsPerCt = Number(
      Math.max(0, ((actualFeeUsd - expectedFeeUsd) * 100) / Math.max(1, params.contracts)).toFixed(4)
    );

    const rec: MarkoutRecord = {
      orderId: params.orderId,
      ticker: params.ticker,
      side: params.side,
      phase: params.phase ?? "unknown",
      isMaker: params.isMaker,
      entryCents: params.entryCents,
      contracts: Math.max(1, Math.trunc(params.contracts)),
      filledAtMs,
      expectedFeeUsd,
      actualFeeUsd,
      feeRoundingDragCentsPerCt: dragCentsPerCt,
      markout5sCents: null,
      markout30sCents: null,
      markout60sCents: null,
    };
    this.records.push(rec);
    while (this.records.length > this.maxRecords) {
      this.records.shift();
    }
    return rec;
  }

  /** Trims oldest markout records down to maxKeep during aggressive memory relief. */
  trimTo(maxKeep: number): number {
    const cap = Math.max(20, Math.trunc(maxKeep));
    if (this.records.length <= cap) return 0;
    const drop = this.records.length - cap;
    this.records.splice(0, drop);
    return drop;
  }

  /** Updates +5s, +30s, +60s signed markouts (cents vs entry price) from live mid/bid quote. */
  onQuoteTick(ticker: string, side: "yes" | "no", currentPriceCents: number, nowMs = Date.now()): number {
    if (!Number.isFinite(currentPriceCents) || currentPriceCents <= 0) return 0;
    let updated = 0;
    for (const r of this.records) {
      if (r.ticker !== ticker || r.side !== side) continue;
      const ageMs = nowMs - r.filledAtMs;
      if (r.markout5sCents === null && ageMs >= 5_000) {
        r.markout5sCents = Number((currentPriceCents - r.entryCents).toFixed(2));
        updated++;
      }
      if (r.markout30sCents === null && ageMs >= 30_000) {
        r.markout30sCents = Number((currentPriceCents - r.entryCents).toFixed(2));
        updated++;
      }
      if (r.markout60sCents === null && ageMs >= 60_000) {
        r.markout60sCents = Number((currentPriceCents - r.entryCents).toFixed(2));
        updated++;
      }
    }
    return updated;
  }

  getSummary(recentLimit = 25): MarkoutSummary {
    const avgOf = (vals: Array<number | null>): number | null => {
      const f = vals.filter((v): v is number => v !== null && Number.isFinite(v));
      if (!f.length) return null;
      return Number((f.reduce((a, b) => a + b, 0) / f.length).toFixed(2));
    };
    const m5Vals = this.records.map((r) => r.markout5sCents).filter((v): v is number => v !== null);
    const toxic5 = m5Vals.filter((v) => v < -2).length;
    return {
      totalFills: this.records.length,
      makerFills: this.records.filter((r) => r.isMaker).length,
      takerFills: this.records.filter((r) => !r.isMaker).length,
      avgMarkout5sCents: avgOf(this.records.map((r) => r.markout5sCents)),
      avgMarkout30sCents: avgOf(this.records.map((r) => r.markout30sCents)),
      avgMarkout60sCents: avgOf(this.records.map((r) => r.markout60sCents)),
      toxicFillRatePct5s: m5Vals.length ? Number(((toxic5 / m5Vals.length) * 100).toFixed(1)) : null,
      avgFeeRoundingDragCentsPerCt: avgOf(this.records.map((r) => r.feeRoundingDragCentsPerCt)),
      recent: this.records.slice(-Math.max(1, recentLimit)).reverse(),
    };
  }
}

// ============================================================================
// 4. V2.174.0 (20/12/2026) AUDIT GUARDS: PRICE FLOOR, ETH FILTER, FEE AUDIT & GEMINI ISOLATION
// ============================================================================

export interface MidRoundPriceFloorResult {
  allowed: boolean;
  minAllowedCents: number;
  maxAllowedCents: number;
  reasonEs: string;
}

/**
 * Enforces hard Mid-Round price-floor guard calibrated from 20/12/2026 LIVE audit:
 *   - 21¢–30¢ entries: 0W / 5L (0% WR), -$4.93 (100% of losses today)
 *   - Maker post_only core range: 42¢–66¢
 *   - Taker core range: 50¢–66¢
 */
export function evaluateMidRoundPriceFloor(params: {
  enabled: boolean;
  isEndgame: boolean;
  isMakerPostOnly: boolean;
  priceCents: number;
  makerMinCents?: number; // default 42
  takerMinCents?: number; // default 50
  maxCoreCents?: number; // default 66
}): MidRoundPriceFloorResult {
  const minMaker = Math.trunc(Number(params.makerMinCents ?? 42));
  const minTaker = Math.trunc(Number(params.takerMinCents ?? 50));
  const maxCore = Math.trunc(Number(params.maxCoreCents ?? 66));
  const minAllowed = params.isMakerPostOnly ? minMaker : minTaker;

  if (!params.enabled || params.isEndgame) {
    return { allowed: true, minAllowedCents: minAllowed, maxAllowedCents: maxCore, reasonEs: "" };
  }
  const px = Number(params.priceCents);
  if (!Number.isFinite(px) || px < minAllowed) {
    const modeLbl = params.isMakerPostOnly ? "Maker post_only" : "Taker";
    return {
      allowed: false,
      minAllowedCents: minAllowed,
      maxAllowedCents: maxCore,
      reasonEs: `Piso de precio Mid-Round (${modeLbl}): entrada ${px}¢ < ${minAllowed}¢ bloqueada (evita zona 21¢–30¢ con 0% WR).`,
    };
  }
  if (px > maxCore) {
    return {
      allowed: false,
      minAllowedCents: minAllowed,
      maxAllowedCents: maxCore,
      reasonEs: `Techo de precio Mid-Round: entrada ${px}¢ > ${maxCore}¢ fuera del rango core ${minAllowed}¢–${maxCore}¢.`,
    };
  }
  return { allowed: true, minAllowedCents: minAllowed, maxAllowedCents: maxCore, reasonEs: "" };
}

export interface SeriesExecutionDifferentiator {
  seriesTicker: string;
  extraMinEdgeCents: number;
  maxSpreadCents: number;
  noteEs: string;
}

/**
 * Shadow/DEMO series differentiator informed by 20/12/2026 LIVE results:
 *   - KXBTC15M: 66.7% WR (+$2.45) -> baseline EV & max spread 4¢
 *   - KXETH15M: 40.0% WR (-$0.13) -> requires +2.0¢ extra EV & tighter max spread 3¢
 */
export function resolveSeriesExecutionDifferentiator(
  seriesTicker: string,
  enabled: boolean
): SeriesExecutionDifferentiator {
  const s = String(seriesTicker || "").trim().toUpperCase();
  if (!enabled) {
    return { seriesTicker: s, extraMinEdgeCents: 0, maxSpreadCents: 4, noteEs: "Diferenciador ETH/BTC desactivado." };
  }
  if (s === "KXETH15M") {
    return {
      seriesTicker: s,
      extraMinEdgeCents: 2.0,
      maxSpreadCents: 3,
      noteEs: "KXETH15M stricter filter: +2.0¢ EV extra y spread máx 3¢ (shadow/demo).",
    };
  }
  return {
    seriesTicker: s,
    extraMinEdgeCents: 0,
    maxSpreadCents: 4,
    noteEs: `${s || "KXBTC15M"} baseline: +0.0¢ EV extra y spread máx 4¢.`,
  };
}

/**
 * Quantifies why BE/SL exits paid ~2× the fees of TP exits on 20/12/2026:
 *   1. Resting limit TP executes at Maker 1.75% vs aggressive IOC BE/SL at Taker 7.0% (4×).
 *   2. Fixed-USD sizing buys ~2.3× more contracts at 21¢ than at 49¢, multiplying fee * N.
 */
export function analyzeFeeAsymmetry(params: {
  entryCents: number;
  exitCents: number;
  budgetUsd: number;
  entryIsMaker: boolean;
  exitIsMaker: boolean;
}): {
  contractsForBudget: number;
  entryFeeUsd: number;
  exitFeeUsd: number;
  totalFeeUsd: number;
  makerExitAlternativeUsd: number;
  savingsIfMakerExitUsd: number;
} {
  const px = Math.max(1, Math.min(99, params.entryCents));
  const ex = Math.max(1, Math.min(99, params.exitCents));
  const n = Math.max(1, Math.floor((Math.max(0.5, params.budgetUsd) * 100) / px));
  const entryFee = kalshiRoundedFeeCentsPerContract(px, n, params.entryIsMaker).totalRoundedFeeUsd;
  const exitFee = kalshiRoundedFeeCentsPerContract(ex, n, params.exitIsMaker).totalRoundedFeeUsd;
  const makerExitAlt = kalshiRoundedFeeCentsPerContract(ex, n, true).totalRoundedFeeUsd;
  return {
    contractsForBudget: n,
    entryFeeUsd: Number(entryFee.toFixed(2)),
    exitFeeUsd: Number(exitFee.toFixed(2)),
    totalFeeUsd: Number((entryFee + exitFee).toFixed(2)),
    makerExitAlternativeUsd: Number(makerExitAlt.toFixed(2)),
    savingsIfMakerExitUsd: Number(Math.max(0, exitFee - makerExitAlt).toFixed(2)),
  };
}

/**
 * Prevents Gemini AI from altering TP/SL or position sizing whenever it shows "SIN ANÁLISIS",
 * failed (`ok: false`), returned `wait`, or tripped the `429 monthly_spend_cap` circuit breaker.
 */
export function isValidAiPredictionForExecution(
  aiPred:
    | {
        ok?: boolean;
        model?: string;
        decision?: string;
        confidence?: number;
      }
    | null
    | undefined
): boolean {
  if (!aiPred) return false;
  if (aiPred.ok === false) return false;
  const model = String(aiPred.model || "").toLowerCase();
  if (model.includes("circuit_breaker") || model.includes("fallback") || model.includes("none")) {
    return false;
  }
  const decision = String(aiPred.decision || "").toLowerCase();
  if (decision !== "yes" && decision !== "no") return false;
  if (aiPred.confidence !== undefined && (!Number.isFinite(Number(aiPred.confidence)) || Number(aiPred.confidence) <= 0)) {
    return false;
  }
  return true;
}

/**
 * Flags and dampens parametric overconfidence (e.g. 99.0% Student-t/GBM/Parkinson/OU vs 51.2% ML Local)
 * outside the final 2.0 minutes when calibrated against ML Local and the live Kalshi book mid.
 */
export function dampenOverconfidentParametricProb(params: {
  parametricProbYes: number;
  mlLocalProbYes: number;
  bookProbYes: number | null;
  minutesLeft: number;
}): {
  calibratedProbYes: number;
  divergencePct: number;
  isOverconfidentDivergence: boolean;
} {
  const pParam = Math.max(0.01, Math.min(0.99, Number(params.parametricProbYes)));
  const pMl = Math.max(0.01, Math.min(0.99, Number(params.mlLocalProbYes)));
  const divergence = Math.abs(pParam - pMl);
  const isOverconfident =
    params.minutesLeft > 2.0 && (pParam >= 0.90 || pParam <= 0.10) && divergence >= 0.25;
  if (!isOverconfident) {
    return {
      calibratedProbYes: Number(pParam.toFixed(4)),
      divergencePct: Number((divergence * 100).toFixed(1)),
      isOverconfidentDivergence: false,
    };
  }
  const anchor =
    params.bookProbYes != null && Number.isFinite(params.bookProbYes)
      ? 0.55 * pMl + 0.45 * Math.max(0.01, Math.min(0.99, params.bookProbYes))
      : pMl;
  // Blend 65% toward ML/book anchor when parametric tail saturates without ML confirmation
  const blended = 0.35 * pParam + 0.65 * anchor;
  return {
    calibratedProbYes: Number(Math.max(0.01, Math.min(0.99, blended)).toFixed(4)),
    divergencePct: Number((divergence * 100).toFixed(1)),
    isOverconfidentDivergence: true,
  };
}

// ============================================================================
// 5. V2.174.0 (20/12/2026 15:35 CST): UNIFIED PRICE FLOOR & STAGED ILLIQUID EXITS
// ============================================================================

export type UnifiedPriceFloorSource =
  | "mid_round"
  | "phase_a_maker"
  | "weekend_overreaction"
  | "taker_fallback"
  | "endgame";

export interface UnifiedOrderPriceFloorResult extends MidRoundPriceFloorResult {
  source: UnifiedPriceFloorSource;
}

/**
 * Global unified price-floor gate evaluated immediately before sending ANY entry order
 * (Mid-Round, Phase A Maker, weekend_overreaction, and Smart-Maker -> Taker fallback).
 * Blocks 26¢–30¢ entries that leaked through weekend_overreaction on 20/12/2026 after 07:25 CST.
 */
export function evaluateUnifiedOrderPriceFloor(params: {
  enabled: boolean;
  source: UnifiedPriceFloorSource;
  isMakerPostOnly: boolean;
  priceCents: number;
  makerMinCents?: number; // default 42
  takerMinCents?: number; // default 50
  maxCoreCents?: number; // default 66
}): UnifiedOrderPriceFloorResult {
  const base = evaluateMidRoundPriceFloor({
    enabled: params.enabled,
    isEndgame: params.source === "endgame",
    isMakerPostOnly: params.isMakerPostOnly,
    priceCents: params.priceCents,
    makerMinCents: params.makerMinCents,
    takerMinCents: params.takerMinCents,
    maxCoreCents: params.maxCoreCents,
  });
  if (base.allowed) {
    return { ...base, source: params.source };
  }
  const sourceLabel =
    params.source === "weekend_overreaction"
      ? "weekend_overreaction"
      : params.source === "phase_a_maker"
      ? "Fase A Maker"
      : params.source === "taker_fallback"
      ? "Fallback Taker"
      : "Mid-Round";
  const modeLbl = params.isMakerPostOnly ? "Maker post_only" : "Taker";
  return {
    ...base,
    source: params.source,
    reasonEs: `Guardia unificado (${sourceLabel} · ${modeLbl}): ${params.priceCents}¢ fuera del rango core ${base.minAllowedCents}¢–${base.maxAllowedCents}¢.`,
  };
}

export interface StagedIlliquidExitPlan {
  action: "fire" | "hold";
  limitPriceCents: number;
  effectiveSlipCents: number;
  backoffMs: number;
  attempt: number;
  maxRetries: number;
  l2BidDepthContracts: number;
  bookIsIlliquid: boolean;
  retryCapReached: boolean;
  reasonEs: string;
}

/**
 * Tiered exit policy for SL / TRAIL / TIME_STOP in thin or evaporating L2 orderbooks.
 * Addresses 20/12/2026 LIVE no-fill worse retries: ETH SL 07:40:54 (7¢ -> 3¢),
 * BTC SL 11:21:20 (23¢), BTC TRAIL 13:50:39 (37¢).
 *
 * Rules:
 *   1. Validates top L2 bid depth before dispatching a 0¢-slip exit.
 *   2. Caps worst-case slippage against initial trigger price (`targetBidCents`) so
 *      an empty/thin book never blindly sweeps contracts down to 3¢.
 *   3. Applies short exponential-style backoff (900ms, 1500ms, 2500ms, 3500ms) with retry cap
 *      (maxRetries=4 outside the final 60s).
 */
export function planStagedIlliquidExit(params: {
  enabled: boolean;
  trigger: "SL" | "TRAIL" | "BE" | "THETA" | "TIME_STOP" | "TP" | "HARVEST";
  contracts: number;
  targetBidCents: number; // initial trigger bid captured on attempt 0
  currentBidCents: number;
  l2BidDepthContracts: number | null; // null = unknown (treat cautiously)
  spreadCents?: number | null;
  retryAttempt: number; // 0-indexed before current send
  minutesLeft: number;
  maxSlipNormalCents?: number; // default 2¢ on thin books / 3¢ on liquid
  maxSlipEmergencyCents?: number; // default 4¢ in final 60s
  maxTotalDropFromTargetCents?: number; // default 4¢ (never dump to 3¢ on empty book)
  maxRetries?: number; // default 4
  /** Optional intended SL trigger price (`entry - sl_cents`) to detect first-tick flash-drops/vacuums before sweeping deep below SL. */
  slTriggerPriceCents?: number | null;
}): StagedIlliquidExitPlan {
  const attempt = Math.max(0, Math.trunc(params.retryAttempt));
  const maxRetries = Math.max(1, Math.trunc(params.maxRetries ?? 4));
  const curBid = Math.max(1, Math.min(99, Math.trunc(params.currentBidCents)));
  const slTriggerAnchor =
    params.trigger === "SL" &&
    params.slTriggerPriceCents != null &&
    Number.isFinite(params.slTriggerPriceCents) &&
    params.slTriggerPriceCents > 0
      ? Math.max(2, Math.min(99, Math.trunc(params.slTriggerPriceCents)))
      : null;
  const rawTargetBid = Math.max(1, Math.min(99, Math.trunc(params.targetBidCents || curBid)));
  const targetBid = slTriggerAnchor !== null ? Math.max(rawTargetBid, slTriggerAnchor) : rawTargetBid;
  const depth =
    params.l2BidDepthContracts != null && Number.isFinite(params.l2BidDepthContracts)
      ? Math.max(0, Math.trunc(params.l2BidDepthContracts))
      : 0;
  const qty = Math.max(1, Math.trunc(params.contracts));
  const mLeft = Number.isFinite(params.minutesLeft) ? params.minutesLeft : 5.0;
  const spread =
    params.spreadCents != null && Number.isFinite(params.spreadCents)
      ? Math.max(0, Math.trunc(params.spreadCents))
      : null;

  if (!params.enabled) {
    return {
      action: "fire",
      limitPriceCents: curBid,
      effectiveSlipCents: 0,
      backoffMs: 1_000,
      attempt,
      maxRetries,
      l2BidDepthContracts: depth,
      bookIsIlliquid: false,
      retryCapReached: false,
      reasonEs: "",
    };
  }

  const isUrgent = mLeft <= 1.0;
  const hasKnownDepth = params.l2BidDepthContracts != null && Number.isFinite(params.l2BidDepthContracts);
  const bookIsIlliquid =
    (hasKnownDepth && depth < Math.max(2, qty)) || (spread !== null && spread >= 6) || curBid <= 5;
  const gapBelowSlCents = slTriggerAnchor !== null ? Math.max(0, slTriggerAnchor - curBid) : 0;

  const backoffScheduleMs = [900, 1_500, 2_500, 3_500];
  const backoffMs = backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length - 1)];

  const maxDropFromTarget = isUrgent
    ? Math.max(4, Math.trunc(params.maxTotalDropFromTargetCents ?? 4) + 2)
    : Math.max(2, Math.trunc(params.maxTotalDropFromTargetCents ?? 4));
  const hardFloorCents = Math.max(1, targetBid - maxDropFromTarget);

  if (!isUrgent && attempt >= maxRetries) {
    return {
      action: "hold",
      limitPriceCents: Math.max(hardFloorCents, curBid),
      effectiveSlipCents: 0,
      backoffMs: 3_500,
      attempt,
      maxRetries,
      l2BidDepthContracts: depth,
      bookIsIlliquid,
      retryCapReached: true,
      reasonEs: `Salida escalonada ${params.trigger}: tope de ${maxRetries} reintentos alcanzado (L2=${depth} ct, bid ${curBid}¢ vs obj ${targetBid}¢, piso ${hardFloorCents}¢). Esperando reposición de liquidez.`,
    };
  }

  // SL spike/vacuum protection: prevent catastrophic first-tick sweeps (e.g. -23¢ / -38¢) when bid gaps >= 8¢
  // straight below the intended SL trigger price while > 1.2m remain in the round.
  if (params.trigger === "SL" && slTriggerAnchor !== null && mLeft > 1.2 && gapBelowSlCents >= 8 && attempt < 2) {
    const spikeHoldBackoffMs = attempt === 0 ? 1_600 : 2_200;
    const spikeFloorCents = Math.max(curBid, slTriggerAnchor - 6);
    return {
      action: "hold",
      limitPriceCents: spikeFloorCents,
      effectiveSlipCents: 0,
      backoffMs: spikeHoldBackoffMs,
      attempt,
      maxRetries,
      l2BidDepthContracts: depth,
      bookIsIlliquid: bookIsIlliquid || gapBelowSlCents >= 12,
      retryCapReached: false,
      reasonEs: `Protección anti-spike SL: bid ${curBid}¢ cayó ${gapBelowSlCents}¢ debajo del disparo SL (${slTriggerAnchor}¢) [confirmación ${attempt + 1}/2, L2=${hasKnownDepth ? `${depth}ct` : "N/D"}]. Evitando barrida extrema.`,
    };
  }

  if (!isUrgent && curBid < hardFloorCents && (bookIsIlliquid || curBid <= 5)) {
    return {
      action: "hold",
      limitPriceCents: hardFloorCents,
      effectiveSlipCents: 0,
      backoffMs,
      attempt,
      maxRetries,
      l2BidDepthContracts: depth,
      bookIsIlliquid: true,
      retryCapReached: false,
      reasonEs: `Salida escalonada ${params.trigger}: libro vacío/desplomado (bid ${curBid}¢ < piso ${hardFloorCents}¢ desde obj ${targetBid}¢, L2=${depth} ct). Evitando barrida extrema.`,
    };
  }

  let rawSlip = 0;
  if (attempt === 0) {
    rawSlip = bookIsIlliquid ? 0 : spread !== null && spread >= 4 ? 1 : 0;
  } else if (attempt === 1) {
    rawSlip = 1;
  } else if (attempt === 2) {
    rawSlip = 2;
  } else {
    rawSlip = isUrgent ? Math.trunc(params.maxSlipEmergencyCents ?? 4) : Math.trunc(params.maxSlipNormalCents ?? 2);
  }

  let maxAllowedSlip = isUrgent
    ? Math.trunc(params.maxSlipEmergencyCents ?? 4)
    : bookIsIlliquid
    ? Math.trunc(params.maxSlipNormalCents ?? 2)
    : Math.trunc(params.maxSlipNormalCents ?? 3);

  // Never compound an already deep SL gap with aggressive IOC slippage
  if (params.trigger === "SL" && gapBelowSlCents >= 6) {
    const gapSlipCap = gapBelowSlCents >= 10 ? (hasKnownDepth && depth < qty && !isUrgent ? 0 : 1) : 2;
    maxAllowedSlip = Math.min(maxAllowedSlip, gapSlipCap);
  }

  const boundedSlip = Math.max(0, Math.min(rawSlip, maxAllowedSlip));
  const rawLimit = Math.max(1, curBid - boundedSlip);
  const clampedLimit = isUrgent
    ? Math.max(1, Math.min(curBid, rawLimit))
    : gapBelowSlCents >= 8
    ? Math.max(1, Math.min(curBid, rawLimit))
    : Math.max(hardFloorCents, rawLimit);
  const effSlip = Math.max(0, curBid - clampedLimit);

  return {
    action: "fire",
    limitPriceCents: clampedLimit,
    effectiveSlipCents: effSlip,
    backoffMs,
    attempt,
    maxRetries,
    l2BidDepthContracts: depth,
    bookIsIlliquid,
    retryCapReached: false,
    reasonEs: `Salida escalonada ${params.trigger} [${attempt + 1}/${maxRetries}]: obj=${targetBid}¢, bid=${curBid}¢, límite=${clampedLimit}¢ (slip=${effSlip}¢, piso=${hardFloorCents}¢, L2=${hasKnownDepth ? `${depth}ct` : "N/D"}).`,
  };
}

export interface HarvestExitPricingInput {
  currentBidCents: number;
  liveL2BidCents?: number | null;
  l2BidDepthContracts?: number | null;
  prevTargetBidCents?: number | null;
  isRunner100c: boolean;
  retryAttempt: number;
}

export interface HarvestExitPricingResult {
  shouldSend: boolean;
  effectiveBidCents: number;
  targetBidCents: number;
  effectiveSlipCents: number;
  limitPriceCents: number;
  floorCents: number;
  l2BidDepthContracts: number | null;
  reasonEs: string;
}

/**
 * Resolves fresh L2-backed pricing for HARVEST exits on every attempt/retry:
 * - Refreshes the sell bid from the live L2 orderbook before submitting the IOC order.
 * - Keeps `targetBidCents` monotonically updated (`>= effectiveBidCents`) so `obj` never lags behind a rising bid.
 * - Avoids firing doomed 0-fill IOC orders when fresh L2 bid recedes below the harvest floor (90¢ mid-round / 87¢ runner) or L2 depth is 0.
 */
export function resolveHarvestExitPricing(input: HarvestExitPricingInput): HarvestExitPricingResult {
  const floorCents = input.isRunner100c ? 87 : 90;
  const attempt = Math.max(0, Math.trunc(input.retryAttempt || 0));
  const hasFreshL2Bid =
    input.liveL2BidCents != null &&
    Number.isFinite(input.liveL2BidCents) &&
    input.liveL2BidCents >= 1 &&
    input.liveL2BidCents <= 99;
  const effectiveBidCents = hasFreshL2Bid
    ? Math.max(1, Math.min(99, Math.round(Number(input.liveL2BidCents))))
    : Math.max(1, Math.min(99, Math.round(Number(input.currentBidCents || 1))));
  const prevTarget =
    input.prevTargetBidCents != null && Number.isFinite(input.prevTargetBidCents) && input.prevTargetBidCents > 0
      ? Math.max(1, Math.min(99, Math.round(input.prevTargetBidCents)))
      : 0;
  const targetBidCents = Math.max(effectiveBidCents, prevTarget);
  const depth =
    input.l2BidDepthContracts != null && Number.isFinite(input.l2BidDepthContracts)
      ? Math.max(0, Math.trunc(input.l2BidDepthContracts))
      : null;

  if (effectiveBidCents < floorCents) {
    return {
      shouldSend: false,
      effectiveBidCents,
      targetBidCents,
      effectiveSlipCents: 0,
      limitPriceCents: floorCents,
      floorCents,
      l2BidDepthContracts: depth,
      reasonEs: `HARVEST diferido: bid L2 fresco ${effectiveBidCents}¢ < piso ${floorCents}¢ (obj=${targetBidCents}¢, L2=${depth !== null ? `${depth}ct` : "N/D"}).`,
    };
  }
  if (depth !== null && depth <= 0) {
    return {
      shouldSend: false,
      effectiveBidCents,
      targetBidCents,
      effectiveSlipCents: 0,
      limitPriceCents: effectiveBidCents,
      floorCents,
      l2BidDepthContracts: depth,
      reasonEs: `HARVEST diferido: libro L2 sin liquidez en bid (L2=0ct, bid=${effectiveBidCents}¢, obj=${targetBidCents}¢).`,
    };
  }

  const maxAllowedSlip = Math.max(0, effectiveBidCents - floorCents);
  const desiredSlip = attempt === 0 ? 0 : Math.min(attempt >= 2 ? 2 : 1, maxAllowedSlip);
  const effectiveSlipCents = Math.max(0, Math.min(desiredSlip, maxAllowedSlip));
  const limitPriceCents = Math.max(floorCents, effectiveBidCents - effectiveSlipCents);

  return {
    shouldSend: true,
    effectiveBidCents,
    targetBidCents,
    effectiveSlipCents,
    limitPriceCents,
    floorCents,
    l2BidDepthContracts: depth,
    reasonEs: `HARVEST L2 fresco [${attempt + 1}]: obj=${targetBidCents}¢ · bid=${effectiveBidCents}¢ · lim=${limitPriceCents}¢ (slip=${effectiveSlipCents}¢, L2=${depth !== null ? `${depth}ct` : "N/D"}).`,
  };
}

/**
 * Formats an explicit realized-slippage audit log comparing execution price vs initial target bid.
 */
export function formatExitSlippageAuditLog(params: {
  trigger: string;
  ticker: string;
  targetBidCents: number;
  limitCents: number;
  execCents: number;
  attempt: number;
  maxRetries: number;
  l2BidDepthContracts: number;
}): string {
  const slipVsTarget = Math.trunc(params.targetBidCents) - Math.trunc(params.execCents);
  const sign = slipVsTarget > 0 ? "-" : slipVsTarget < 0 ? "+" : "";
  return `[SLIPPAGE EXIT] ${params.trigger} ${params.ticker} [${params.attempt + 1}/${params.maxRetries}] | obj=${params.targetBidCents}¢ · lim=${params.limitCents}¢ · exec=${params.execCents}¢ · slipReal=${sign}${Math.abs(slipVsTarget)}¢ · L2=${params.l2BidDepthContracts}ct`;
}


