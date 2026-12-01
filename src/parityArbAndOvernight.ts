import { kalshiTakerFeeCents } from "./marketAnalyzer.js";
import { HARD_MAX_CONTRACTS_PER_ORDER, HARD_MAX_ORDER_USD, type OrderbookLevelsLike } from "./positionSizing.js";

// ============================================================================
// 1. STRATEGY CLIENT_ORDER_ID PREFIXING (SEPARATE INVENTORIES & TELEMETRY)
// ============================================================================

export type StrategyOrderTag = "arb" | "spot" | "mom" | "mm" | "eg";

export function buildStrategyClientOrderPrefix(tag: StrategyOrderTag): string {
  return `${tag}_`;
}

// ============================================================================
// 2. INTRA-MARKET PARITY ARBITRAGE ENGINE (YES + NO < $1.00, PRIORITY LEVEL 1)
// ============================================================================

export interface ParityArbEvaluationInput {
  enabled: boolean;
  ticker: string;
  minutesLeft: number;
  yesAskCents: number | null;
  noAskCents: number | null;
  orderbook?: OrderbookLevelsLike | null;
  balanceUsd: number | null;
  /** Maximum fraction of total balance allocated to Parity Arb module (default 20%). */
  allocationPct?: number;
  /** USD already deployed in active open parity-arb pairs across all tickers. */
  currentlyAllocatedArbUsd?: number;
  maxOrderUsd?: number;
  remainingDailyUsd?: number;
  /** Maximum combined Ask(YES) + Ask(NO) in cents (default 96¢). */
  maxCombinedCents?: number;
  /** Minimum guaranteed net profit per contract in cents after both legs' asymmetric Kalshi taker fees (default 1.0¢). */
  minNetProfitCents?: number;
  /** Minimum available contracts on BOTH legs at Ask before attempting atomic execution (default 2). */
  minBookContracts?: number;
}

export interface ParityArbOpportunity {
  eligible: boolean;
  reason: string;
  ticker: string;
  yesAskCents: number;
  noAskCents: number;
  combinedAskCents: number;
  yesFeeCents: number;
  noFeeCents: number;
  totalFeesCents: number;
  grossProfitCentsPerCt: number;
  netProfitCentsPerCt: number;
  yesTopQty: number;
  noTopQty: number;
  firstLegSide: "yes" | "no";
  secondLegSide: "yes" | "no";
  firstLegAskCents: number;
  secondLegAskCents: number;
  maxSecondLegAskCents: number;
  plannedContracts: number;
  estimatedCostUsd: number;
  estimatedNetProfitUsd: number;
}

export interface ParityArbPosition {
  ticker: string;
  contracts: number;
  yes_entry_cents: number;
  no_entry_cents: number;
  combined_cents: number;
  fees_cents_per_ct: number;
  locked_net_profit_usd: number;
  total_cost_usd: number;
  leg1_client_order_id: string;
  leg2_client_order_id: string;
  opened_at_ms: number;
  close_time?: string | null;
}

/**
 * Extracts available Ask quantity at `<= targetAskCents` from Kalshi's binary orderbook.
 * In Kalshi binary books:
 * - Buying YES crosses resting NO bids (`impliedAsk = 100 - noBid`).
 * - Buying NO crosses resting YES bids (`impliedAsk = 100 - yesBid`).
 */
export function extractTopAskLiquidity(
  orderbook: OrderbookLevelsLike | null | undefined,
  side: "yes" | "no",
  targetAskCents: number,
  maxSlipCents = 0
): { hasBook: boolean; qtyAtAsk: number; qtyWithinSlip: number } {
  const levels = side === "yes" ? orderbook?.no_levels : orderbook?.yes_levels;
  if (!Array.isArray(levels) || levels.length === 0) {
    return { hasBook: false, qtyAtAsk: 0, qtyWithinSlip: 0 };
  }
  const askCap = Math.max(1, Math.min(99, Math.trunc(targetAskCents)));
  const slipCap = Math.max(askCap, Math.min(99, askCap + Math.max(0, Math.trunc(maxSlipCents))));
  let qtyAtAsk = 0;
  let qtyWithinSlip = 0;
  for (const lv of levels) {
    if (!Array.isArray(lv) || lv.length < 2) continue;
    const counterBid = Math.trunc(Number(lv[0]));
    const qty = Math.max(0, Math.trunc(Number(lv[1])));
    if (qty <= 0 || counterBid < 1 || counterBid > 99) continue;
    const impliedAsk = 100 - counterBid;
    if (impliedAsk <= askCap) qtyAtAsk += qty;
    if (impliedAsk <= slipCap) qtyWithinSlip += qty;
  }
  return { hasBook: true, qtyAtAsk, qtyWithinSlip };
}

/**
 * Computes the highest acceptable fill price for Leg 2 that still guarantees
 * at least `minGuaranteedNetCents` net profit per contract after both asymmetric taker fees.
 */
export function computeMaxSafeSecondLegAsk(
  firstLegFillCents: number,
  minGuaranteedNetCents = 0.25
): number {
  const f1 = Math.max(1, Math.min(98, Math.trunc(firstLegFillCents)));
  const fee1 = kalshiTakerFeeCents(f1);
  let maxLeg2 = 0;
  for (let p2 = 1; p2 <= 98; p2++) {
    const fee2 = kalshiTakerFeeCents(p2);
    const net = 100 - (f1 + p2 + fee1 + fee2);
    if (net >= minGuaranteedNetCents) {
      maxLeg2 = p2;
    } else {
      break;
    }
  }
  return maxLeg2;
}

/**
 * Evaluates a live 15m binary market for risk-free Parity Arbitrage (YES + NO < $1.00).
 * - Enforces exact asymmetric Kalshi taker fees on BOTH legs.
 * - Always selects the LESS liquid leg to execute FIRST (atomic anti-legging order).
 * - Respects the dedicated capital allocation bucket (default 20% of account balance).
 */
export function evaluateParityArbOpportunity(input: ParityArbEvaluationInput): ParityArbOpportunity {
  const ticker = String(input.ticker || "").trim();
  const yAsk = input.yesAskCents !== null && Number.isFinite(input.yesAskCents) ? Math.trunc(input.yesAskCents) : 0;
  const nAsk = input.noAskCents !== null && Number.isFinite(input.noAskCents) ? Math.trunc(input.noAskCents) : 0;
  const combined = yAsk + nAsk;
  const maxCombined = Math.max(85, Math.min(98, Math.trunc(Number(input.maxCombinedCents ?? 96))));
  const minNetProfit = Math.max(0.25, Number(input.minNetProfitCents ?? 1.0));
  const minBookContracts = Math.max(1, Math.trunc(Number(input.minBookContracts ?? 2)));
  const allocPct = Math.max(5, Math.min(40, Number(input.allocationPct ?? 20)));

  const baseReject = (reason: string): ParityArbOpportunity => ({
    eligible: false,
    reason,
    ticker,
    yesAskCents: yAsk,
    noAskCents: nAsk,
    combinedAskCents: combined,
    yesFeeCents: yAsk >= 1 && yAsk <= 99 ? kalshiTakerFeeCents(yAsk) : 0,
    noFeeCents: nAsk >= 1 && nAsk <= 99 ? kalshiTakerFeeCents(nAsk) : 0,
    totalFeesCents:
      (yAsk >= 1 && yAsk <= 99 ? kalshiTakerFeeCents(yAsk) : 0) +
      (nAsk >= 1 && nAsk <= 99 ? kalshiTakerFeeCents(nAsk) : 0),
    grossProfitCentsPerCt: 100 - combined,
    netProfitCentsPerCt: 0,
    yesTopQty: 0,
    noTopQty: 0,
    firstLegSide: "yes",
    secondLegSide: "no",
    firstLegAskCents: yAsk,
    secondLegAskCents: nAsk,
    maxSecondLegAskCents: 0,
    plannedContracts: 0,
    estimatedCostUsd: 0,
    estimatedNetProfitUsd: 0,
  });

  if (!input.enabled) return baseReject("parity_arb_disabled");
  if (!ticker) return baseReject("missing_ticker");
  if (!Number.isFinite(input.minutesLeft) || input.minutesLeft < 0.25) {
    return baseReject("too_close_to_expiry");
  }
  if (yAsk < 2 || yAsk > 97 || nAsk < 2 || nAsk > 97) {
    return baseReject("invalid_ask_quotes");
  }
  if (combined > maxCombined) {
    return baseReject(`combined_above_threshold (${combined}c > ${maxCombined}c)`);
  }

  const yesFee = kalshiTakerFeeCents(yAsk);
  const noFee = kalshiTakerFeeCents(nAsk);
  const totalFees = Number((yesFee + noFee).toFixed(3));
  const grossProfit = 100 - combined;
  const netProfit = Number((grossProfit - totalFees).toFixed(3));

  if (netProfit < minNetProfit) {
    return {
      ...baseReject(`net_after_fees_too_low (${netProfit.toFixed(2)}c < ${minNetProfit.toFixed(2)}c)`),
      yesFeeCents: yesFee,
      noFeeCents: noFee,
      totalFeesCents: totalFees,
      grossProfitCentsPerCt: grossProfit,
      netProfitCentsPerCt: netProfit,
    };
  }

  const yesDepth = extractTopAskLiquidity(input.orderbook, "yes", yAsk, 0);
  const noDepth = extractTopAskLiquidity(input.orderbook, "no", nAsk, 0);
  // Require verified real book depth on BOTH legs to avoid phantom/stale quote legging risk.
  if (!yesDepth.hasBook || !noDepth.hasBook) {
    return {
      ...baseReject("missing_l2_orderbook_depth"),
      yesFeeCents: yesFee,
      noFeeCents: noFee,
      totalFeesCents: totalFees,
      grossProfitCentsPerCt: grossProfit,
      netProfitCentsPerCt: netProfit,
    };
  }

  const yesTopQty = yesDepth.qtyAtAsk;
  const noTopQty = noDepth.qtyAtAsk;
  const maxBookQty = Math.min(yesTopQty, noTopQty);
  if (maxBookQty < minBookContracts) {
    return {
      ...baseReject(`thin_arb_book (YES=${yesTopQty}ct, NO=${noTopQty}ct < ${minBookContracts}ct)`),
      yesFeeCents: yesFee,
      noFeeCents: noFee,
      totalFeesCents: totalFees,
      grossProfitCentsPerCt: grossProfit,
      netProfitCentsPerCt: netProfit,
      yesTopQty,
      noTopQty,
    };
  }

  const unitPairCostUsd = (combined + totalFees) / 100;
  const bal = input.balanceUsd !== null && Number.isFinite(input.balanceUsd) ? Math.max(0, input.balanceUsd) : null;
  const alreadyAllocated = Math.max(0, Number(input.currentlyAllocatedArbUsd || 0));
  const bucketCapUsd = bal !== null ? Math.max(0, bal * (allocPct / 100) - alreadyAllocated) : HARD_MAX_ORDER_USD;
  const maxOrderUsd = Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(input.maxOrderUsd ?? HARD_MAX_ORDER_USD)));
  const remainingDailyUsd =
    input.remainingDailyUsd !== undefined && Number.isFinite(input.remainingDailyUsd)
      ? Math.max(0, input.remainingDailyUsd)
      : HARD_MAX_ORDER_USD;
  const usableUsd = Math.min(bucketCapUsd, maxOrderUsd, remainingDailyUsd, bal !== null ? bal * 0.92 : HARD_MAX_ORDER_USD);

  const maxContractsByCapital = Math.floor(usableUsd / Math.max(0.05, unitPairCostUsd));
  const plannedContracts = Math.min(maxBookQty, maxContractsByCapital, HARD_MAX_CONTRACTS_PER_ORDER);
  if (plannedContracts < 1) {
    return {
      ...baseReject(`insufficient_arb_bucket_usd ($${usableUsd.toFixed(2)} < $${unitPairCostUsd.toFixed(2)}/par)`),
      yesFeeCents: yesFee,
      noFeeCents: noFee,
      totalFeesCents: totalFees,
      grossProfitCentsPerCt: grossProfit,
      netProfitCentsPerCt: netProfit,
      yesTopQty,
      noTopQty,
    };
  }

  // Atomic Execution Rule: ALWAYS execute the side with LOWER top-of-book liquidity FIRST.
  // Tie-breaker: execute the higher-priced leg first (harder to hedge if it moves).
  const firstLegSide: "yes" | "no" =
    yesTopQty < noTopQty ? "yes" : noTopQty < yesTopQty ? "no" : yAsk >= nAsk ? "yes" : "no";
  const secondLegSide: "yes" | "no" = firstLegSide === "yes" ? "no" : "yes";
  const firstLegAskCents = firstLegSide === "yes" ? yAsk : nAsk;
  const secondLegAskCents = secondLegSide === "yes" ? yAsk : nAsk;
  const maxSecondLegAskCents = computeMaxSafeSecondLegAsk(firstLegAskCents, 0.25);

  const estimatedCostUsd = Number((plannedContracts * unitPairCostUsd).toFixed(2));
  const estimatedNetProfitUsd = Number(((plannedContracts * netProfit) / 100).toFixed(2));

  return {
    eligible: true,
    reason: `Paridad YES(${yAsk}¢)+NO(${nAsk}¢)=${combined}¢ | Fees ${totalFees.toFixed(2)}¢ | Neto +${netProfit.toFixed(2)}¢/ct`,
    ticker,
    yesAskCents: yAsk,
    noAskCents: nAsk,
    combinedAskCents: combined,
    yesFeeCents: yesFee,
    noFeeCents: noFee,
    totalFeesCents: totalFees,
    grossProfitCentsPerCt: grossProfit,
    netProfitCentsPerCt: netProfit,
    yesTopQty,
    noTopQty,
    firstLegSide,
    secondLegSide,
    firstLegAskCents,
    secondLegAskCents,
    maxSecondLegAskCents,
    plannedContracts,
    estimatedCostUsd,
    estimatedNetProfitUsd,
  };
}

// ============================================================================
// 3. 24/7 OVERNIGHT GUARD (00:00–06:00 EST / AMERICA/NEW_YORK)
// ============================================================================

export interface OvernightWindowStatus {
  enabled: boolean;
  active: boolean;
  etHour: number;
  etMinute: number;
  etDayOfWeek: string;
  etTimeLabel: string;
  sizeMult: number;
  extraMinEdgeCents: number;
  maxSpreadCapCents: number;
  minTop3AskContracts: number;
  disablePureMomentum: boolean;
  summaryEs: string;
}

export interface OvernightEntryGateInput {
  enabled: boolean;
  nowMs?: number;
  strategyMode: string;
  isEndgame: boolean;
  isParityArb?: boolean;
  isWeekendOverreaction?: boolean;
  assetCategory?: string;
  candEdgeCents: number;
  configuredMinEdgeCents: number;
  spreadCents: number | null;
  configuredMaxSpreadCents: number;
  side: "yes" | "no";
  askCents: number | null;
  orderbook?: OrderbookLevelsLike | null;
}

export interface OvernightEntryGateResult {
  allowed: boolean;
  overnightActive: boolean;
  sizeMult: number;
  reasonCode: string;
  reasonEs: string;
}

const PURE_MOMENTUM_MODES = new Set(["round_winner", "momentum", "trend_follow", "scalper"]);

export function getNewYorkClockParts(nowMs = Date.now()): {
  dayOfWeek: string;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(nowMs));

  const dayOfWeek = parts.find((p) => p.type === "weekday")?.value || "Mon";
  let hour = Number(parts.find((p) => p.type === "hour")?.value ?? 12);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  if (hour === 24) hour = 0;
  return { dayOfWeek, hour, minute };
}

/**
 * Evaluates whether the 24/7 Overnight Guard (00:00–06:00 America/New_York) is active.
 * During overnight low-liquidity hours, pure Momentum is paused, minimum L2 book depth (>=15ct)
 * and stricter spreads/edges are enforced, and mid-round sizing scales down 50% to reserve
 * capital for Spot Fair-Value Arbitrage, Parity Arb (YES+NO), and Endgame 1:30.
 */
export function evaluateOvernightWindow(enabled: boolean, nowMs = Date.now()): OvernightWindowStatus {
  const { dayOfWeek, hour, minute } = getNewYorkClockParts(nowMs);
  const active = Boolean(enabled) && hour >= 0 && hour < 6;
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const etTimeLabel = `${dayOfWeek} ${hh}:${mm} ET`;

  if (!active) {
    return {
      enabled: Boolean(enabled),
      active: false,
      etHour: hour,
      etMinute: minute,
      etDayOfWeek: dayOfWeek,
      etTimeLabel,
      sizeMult: 1.0,
      extraMinEdgeCents: 0,
      maxSpreadCapCents: 99,
      minTop3AskContracts: 0,
      disablePureMomentum: false,
      summaryEs: enabled
        ? `Horario normal (${etTimeLabel}) · Modo Madrugada en espera (activo 00:00–06:00 ET).`
        : "Modo Madrugada desactivado por configuración.",
    };
  }

  return {
    enabled: true,
    active: true,
    etHour: hour,
    etMinute: minute,
    etDayOfWeek: dayOfWeek,
    etTimeLabel,
    sizeMult: 0.5,
    extraMinEdgeCents: 1.5,
    maxSpreadCapCents: 3,
    minTop3AskContracts: 15,
    disablePureMomentum: true,
    summaryEs: `Modo Madrugada ACTIVO (${etTimeLabel}, 00:00–06:00 ET): Momentum pausado, liquidez mín ≥15ct, spread ≤3¢, tamaño 50%, prioridad Arb YES+NO y Spot +EV.`,
  };
}

/**
 * Evaluates a candidate trade against the 00:00–06:00 EST Overnight Guard.
 */
export function evaluateOvernightEntryGate(input: OvernightEntryGateInput): OvernightEntryGateResult {
  const win = evaluateOvernightWindow(input.enabled, input.nowMs);
  if (!win.active) {
    return {
      allowed: true,
      overnightActive: false,
      sizeMult: 1.0,
      reasonCode: "normal_hours",
      reasonEs: "",
    };
  }

  // Priority-1 Parity Arbitrage (YES+NO), Elite Endgame 1:30, and dedicated Weekend Overreaction
  // retain full operational priority overnight (they carry their own strict book depth guards).
  if (input.isParityArb || input.isEndgame || input.isWeekendOverreaction) {
    return {
      allowed: true,
      overnightActive: true,
      sizeMult: 1.0,
      reasonCode: "overnight_priority_strategy",
      reasonEs: "",
    };
  }

  const strat = String(input.strategyMode || "").trim().toLowerCase();
  if (PURE_MOMENTUM_MODES.has(strat)) {
    return {
      allowed: false,
      overnightActive: true,
      sizeMult: 0,
      reasonCode: "overnight_momentum_paused",
      reasonEs: `Modo Madrugada (${win.etTimeLabel}): Momentum (${strat}) pausado entre 00:00–06:00 ET para evitar libros finos.`,
    };
  }

  const cat = String(input.assetCategory || "crypto").toLowerCase();
  const maxAllowedSpread = Math.min(
    Math.max(1, Math.trunc(Number(input.configuredMaxSpreadCents || 4))),
    cat === "commodities" || cat === "indices" ? 4 : win.maxSpreadCapCents
  );
  if (input.spreadCents !== null && Number.isFinite(input.spreadCents) && input.spreadCents > maxAllowedSpread) {
    return {
      allowed: false,
      overnightActive: true,
      sizeMult: 0,
      reasonCode: "overnight_spread_too_wide",
      reasonEs: `Modo Madrugada (${win.etTimeLabel}): spread ${input.spreadCents}¢ > ${maxAllowedSpread}¢ máximo nocturno.`,
    };
  }

  const requiredEdge = Number(input.configuredMinEdgeCents || 6) + win.extraMinEdgeCents;
  if (Number(input.candEdgeCents || 0) < requiredEdge) {
    return {
      allowed: false,
      overnightActive: true,
      sizeMult: 0,
      reasonCode: "overnight_edge_too_low",
      reasonEs: `Modo Madrugada (${win.etTimeLabel}): exige edge +${requiredEdge.toFixed(1)}¢ (actual +${Number(input.candEdgeCents || 0).toFixed(1)}¢) para filtrar ruido nocturno.`,
    };
  }

  // Enforce minimum L2 book depth (>= 15 contracts within Ask + 1c) whenever orderbook snapshot exists
  if (input.orderbook && input.askCents !== null && Number.isFinite(input.askCents)) {
    const depth = extractTopAskLiquidity(input.orderbook, input.side, input.askCents, 1);
    if (depth.hasBook && depth.qtyWithinSlip < win.minTop3AskContracts) {
      return {
        allowed: false,
        overnightActive: true,
        sizeMult: 0,
        reasonCode: "overnight_thin_book",
        reasonEs: `Modo Madrugada (${win.etTimeLabel}): liquidez insuficiente (${depth.qtyWithinSlip}ct < ${win.minTop3AskContracts}ct en Ask/+1¢).`,
      };
    }
  }

  return {
    allowed: true,
    overnightActive: true,
    sizeMult: win.sizeMult,
    reasonCode: "overnight_spot_ev_approved",
    reasonEs: `Modo Madrugada (${win.etTimeLabel}): entrada Spot +EV aprobada con tamaño reducido al 50%.`,
  };
}
