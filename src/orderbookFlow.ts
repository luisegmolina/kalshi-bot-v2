/**
 * Real-Time L2 Orderbook Flow & Institutional Imbalance Engine (`v2.155`).
 *
 * Evaluates Kalshi L2 orderbook depth (Top 3–5 levels on both YES Bid and NO Bid sides)
 * plus short-window (`~1.5s–10s`) delta velocity to detect:
 * 1. Distance-weighted Orderbook Imbalance (`obi` in `[-1, +1]`).
 * 2. Institutional Liquidity Walls (`wall_side`: `"yes" | "no" | null`) absorbing price near top-of-book.
 * 3. Rapid Book Sweeps / Absorptions (`sweep_side`: `"yes" | "no" | null`) when resting liquidity on one side
 *    collapses >= 38% or shifts >= 0.28 OBI units within seconds.
 */

export interface OrderbookFlowInput {
  ticker?: string;
  yesLevels?: Array<[number, number]> | null;
  noLevels?: Array<[number, number]> | null;
  yesBid?: number | null;
  noBid?: number | null;
  nowMs?: number;
}

export interface OrderbookFlowMetrics {
  has_depth: boolean;
  yes_total_contracts: number;
  no_total_contracts: number;
  weighted_yes: number;
  weighted_no: number;
  /** Normalized Orderbook Imbalance in [-1, +1]: +1 = 100% YES bid pressure, -1 = 100% NO bid pressure */
  obi: number;
  /** Percentage share of weighted liquidity supporting YES (0..100) */
  yes_share_pct: number;
  pressure_side: "yes" | "no" | "neutral";
  strength: "strong" | "moderate" | "neutral";
  wall_side: "yes" | "no" | null;
  wall_contracts: number;
  wall_price_cents: number | null;
  flow_delta: number;
  sweep_side: "yes" | "no" | null;
  label_es: string;
  label_en: string;
}

interface RollingBookSample {
  ts: number;
  obi: number;
  yesTotal: number;
  noTotal: number;
}

const FLOW_HISTORY_BY_TICKER = new Map<string, RollingBookSample[]>();

export function resetOrderbookFlowHistoryForTest(): void {
  FLOW_HISTORY_BY_TICKER.clear();
}

export function pruneOrderbookFlowHistory(nowMs = Date.now(), aggressive = false): number {
  let pruned = 0;
  const maxAgeMs = aggressive ? 15_000 : 60_000;
  for (const [tk, hist] of FLOW_HISTORY_BY_TICKER.entries()) {
    const latestTs = hist.length > 0 ? hist[hist.length - 1].ts : 0;
    if (aggressive || hist.length === 0 || nowMs - latestTs > maxAgeMs) {
      FLOW_HISTORY_BY_TICKER.delete(tk);
      pruned++;
    }
  }
  return pruned;
}

function sanitizeSideLevels(raw?: Array<[number, number]> | null): Array<[number, number]> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: Array<[number, number]> = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const px = Math.trunc(Number(row[0]));
    const qty = Math.max(0, Math.trunc(Number(row[1])));
    if (px >= 1 && px <= 99 && qty >= 1) {
      out.push([px, qty]);
    }
  }
  out.sort((a, b) => b[0] - a[0]);
  return out.slice(0, 5);
}

export function computeOrderbookImbalance(input: OrderbookFlowInput): OrderbookFlowMetrics {
  const nowMs = input.nowMs ?? Date.now();
  const yesLv = sanitizeSideLevels(input.yesLevels);
  const noLv = sanitizeSideLevels(input.noLevels);

  const bestYesBid = yesLv.length > 0 ? yesLv[0][0] : input.yesBid ?? null;
  const bestNoBid = noLv.length > 0 ? noLv[0][0] : input.noBid ?? null;

  let yesTotal = 0;
  let noTotal = 0;
  let weightedYes = 0;
  let weightedNo = 0;

  let maxYesWallCt = 0;
  let maxYesWallPx: number | null = null;
  for (const [px, qty] of yesLv) {
    yesTotal += qty;
    const dist = bestYesBid !== null ? Math.max(0, bestYesBid - px) : 0;
    const w = 1 / (1 + 0.35 * dist);
    weightedYes += qty * w;
    if (dist <= 4 && qty > maxYesWallCt) {
      maxYesWallCt = qty;
      maxYesWallPx = px;
    }
  }

  let maxNoWallCt = 0;
  let maxNoWallPx: number | null = null;
  for (const [px, qty] of noLv) {
    noTotal += qty;
    const dist = bestNoBid !== null ? Math.max(0, bestNoBid - px) : 0;
    const w = 1 / (1 + 0.35 * dist);
    weightedNo += qty * w;
    if (dist <= 4 && qty > maxNoWallCt) {
      maxNoWallCt = qty;
      maxNoWallPx = px;
    }
  }

  const totalContracts = yesTotal + noTotal;
  const weightedSum = weightedYes + weightedNo;
  const hasDepth = totalContracts >= 10 && weightedSum > 0;
  const rawObi = hasDepth ? (weightedYes - weightedNo) / weightedSum : 0;
  const obi = Number(Math.max(-1, Math.min(1, rawObi)).toFixed(3));
  const yesSharePct = hasDepth ? Math.max(0, Math.min(100, Math.round(((obi + 1) / 2) * 100))) : 50;

  // Institutional Wall Detection: >= 250 contracts within 4c of best bid AND >= 2.1x opposite side total (or >= 600 ct with |obi| >= 0.30)
  let wallSide: "yes" | "no" | null = null;
  let wallContracts = 0;
  let wallPriceCents: number | null = null;

  if (
    maxYesWallCt >= 250 &&
    (maxYesWallCt >= Math.max(250, noTotal * 2.1) || (maxYesWallCt >= 600 && obi >= 0.3))
  ) {
    wallSide = "yes";
    wallContracts = maxYesWallCt;
    wallPriceCents = maxYesWallPx;
  } else if (
    maxNoWallCt >= 250 &&
    (maxNoWallCt >= Math.max(250, yesTotal * 2.1) || (maxNoWallCt >= 600 && obi <= -0.3))
  ) {
    wallSide = "no";
    wallContracts = maxNoWallCt;
    wallPriceCents = maxNoWallPx;
  }

  // Rolling 1.2s..10s delta velocity & sweep detection
  let flowDelta = 0;
  let sweepSide: "yes" | "no" | null = null;
  const tk = String(input.ticker || "").trim().toUpperCase();
  if (tk && hasDepth) {
    if (FLOW_HISTORY_BY_TICKER.size > 80 && !FLOW_HISTORY_BY_TICKER.has(tk)) {
      const oldestKey = FLOW_HISTORY_BY_TICKER.keys().next().value;
      if (oldestKey) FLOW_HISTORY_BY_TICKER.delete(oldestKey);
    }
    const hist = (FLOW_HISTORY_BY_TICKER.get(tk) || []).filter((s) => nowMs - s.ts <= 12_000);
    // Reference baseline >= 1.0s ago (or earliest sample in window)
    let baseline: RollingBookSample | null = null;
    for (const s of hist) {
      if (nowMs - s.ts >= 900) {
        baseline = s;
        break;
      }
    }
    if (!baseline && hist.length > 0) {
      baseline = hist[0];
    }
    if (baseline && nowMs >= baseline.ts) {
      flowDelta = Number((obi - baseline.obi).toFixed(3));
      const noDroppedHard = baseline.noTotal >= 80 && noTotal <= baseline.noTotal * 0.6 && yesTotal >= baseline.yesTotal * 0.85;
      const yesDroppedHard = baseline.yesTotal >= 80 && yesTotal <= baseline.yesTotal * 0.6 && noTotal >= baseline.noTotal * 0.85;
      if ((flowDelta >= 0.28 && totalContracts >= 80) || noDroppedHard) {
        sweepSide = "yes";
      } else if ((flowDelta <= -0.28 && totalContracts >= 80) || yesDroppedHard) {
        sweepSide = "no";
      }
    }
    if (hist.length === 0 || nowMs - hist[hist.length - 1].ts >= 450) {
      hist.push({ ts: nowMs, obi, yesTotal, noTotal });
      if (hist.length > 16) hist.splice(0, hist.length - 16);
      FLOW_HISTORY_BY_TICKER.set(tk, hist);
    }
  }

  let pressureSide: "yes" | "no" | "neutral" = "neutral";
  let strength: "strong" | "moderate" | "neutral" = "neutral";

  if (hasDepth) {
    if (wallSide === "yes" || sweepSide === "yes" || (obi >= 0.38 && totalContracts >= 100)) {
      pressureSide = "yes";
      strength = "strong";
    } else if (wallSide === "no" || sweepSide === "no" || (obi <= -0.38 && totalContracts >= 100)) {
      pressureSide = "no";
      strength = "strong";
    } else if (obi >= 0.18 && totalContracts >= 50) {
      pressureSide = "yes";
      strength = "moderate";
    } else if (obi <= -0.18 && totalContracts >= 50) {
      pressureSide = "no";
      strength = "moderate";
    }
  }

  const obiPctSigned = `${obi >= 0 ? "+" : ""}${Math.round(obi * 100)}%`;
  let labelEs = "Equilibrio L2";
  let labelEn = "Balanced L2";

  if (!hasDepth) {
    labelEs = "Libro delgado";
    labelEn = "Thin book";
  } else if (wallSide === "yes") {
    labelEs = `Muro Institucional YES (${wallContracts} ct @ ${wallPriceCents}¢)`;
    labelEn = `YES Institutional Wall (${wallContracts} ct @ ${wallPriceCents}¢)`;
  } else if (wallSide === "no") {
    labelEs = `Muro Institucional NO (${wallContracts} ct @ ${wallPriceCents}¢)`;
    labelEn = `NO Institutional Wall (${wallContracts} ct @ ${wallPriceCents}¢)`;
  } else if (sweepSide === "yes") {
    labelEs = `Barrido Agresivo YES (${obiPctSigned})`;
    labelEn = `Aggressive YES Sweep (${obiPctSigned})`;
  } else if (sweepSide === "no") {
    labelEs = `Barrido Agresivo NO (${obiPctSigned})`;
    labelEn = `Aggressive NO Sweep (${obiPctSigned})`;
  } else if (strength === "strong") {
    labelEs = `Presión Fuerte ${pressureSide.toUpperCase()} (${obiPctSigned})`;
    labelEn = `Strong ${pressureSide.toUpperCase()} Pressure (${obiPctSigned})`;
  } else if (strength === "moderate") {
    labelEs = `Flujo ${pressureSide.toUpperCase()} (${obiPctSigned})`;
    labelEn = `${pressureSide.toUpperCase()} Flow (${obiPctSigned})`;
  }

  return {
    has_depth: hasDepth,
    yes_total_contracts: yesTotal,
    no_total_contracts: noTotal,
    weighted_yes: Number(weightedYes.toFixed(1)),
    weighted_no: Number(weightedNo.toFixed(1)),
    obi,
    yes_share_pct: yesSharePct,
    pressure_side: pressureSide,
    strength,
    wall_side: wallSide,
    wall_contracts: wallContracts,
    wall_price_cents: wallPriceCents,
    flow_delta: flowDelta,
    sweep_side: sweepSide,
    label_es: labelEs,
    label_en: labelEn,
  };
}

export interface OrderbookFlowGateResult {
  blocked: boolean;
  confluenceBonus: number;
  reasonSuffix: string;
  blockReason?: string;
}

/**
 * Evaluates whether live L2 Institutional Orderbook Pressure confirms or vetoes a mid-round trade:
 * - Blocks buying directly into an opposing Institutional Wall (`>= 250 ct`) or strong opposing sweep (`|obi| >= 0.48` & `>= 180 ct`)
 *   in competitive mid-round prices (`28c..74c`) unless quantitative +EV edge exceeds `minEdge + 6.5c`.
 * - Grants `+1` Confluence bonus and tags the trade reason when L2 institutional flow strongly backs our side.
 */
export function evaluateOrderbookFlowGate(params: {
  side: "yes" | "no";
  askCents: number | null;
  edgeCents: number;
  minEdgeCents: number;
  flow: OrderbookFlowMetrics;
}): OrderbookFlowGateResult {
  const { side, askCents, edgeCents, minEdgeCents, flow } = params;
  if (!flow.has_depth || askCents === null) {
    return { blocked: false, confluenceBonus: 0, reasonSuffix: "" };
  }

  const oppSide: "yes" | "no" = side === "yes" ? "no" : "yes";
  const totalDepth = flow.yes_total_contracts + flow.no_total_contracts;
  const inMidZone = askCents >= 28 && askCents <= 74;
  const overwhelmingQuantEdge = edgeCents >= minEdgeCents + 6.5;

  // 1. Veto entry if slamming head-first into an opposing Institutional Wall or heavy L2 sweep
  const opposingWall = flow.wall_side === oppSide && flow.wall_contracts >= 250 && Math.abs(flow.obi) >= 0.42;
  const opposingHeavyImbalance =
    flow.pressure_side === oppSide &&
    flow.strength === "strong" &&
    totalDepth >= 180 &&
    (Math.abs(flow.obi) >= 0.50 || flow.sweep_side === oppSide);

  if (inMidZone && !overwhelmingQuantEdge && (opposingWall || opposingHeavyImbalance)) {
    return {
      blocked: true,
      confluenceBonus: 0,
      reasonSuffix: "",
      blockReason: `Filtro Presión Institucional L2: evitando entrar ${side.toUpperCase()} contra ${flow.label_es} (YES ${flow.yes_total_contracts} ct vs NO ${flow.no_total_contracts} ct).`,
    };
  }

  // 2. Confluence boost when L2 institutional flow aligns with our chosen side
  if (flow.pressure_side === side && (flow.strength === "strong" || flow.sweep_side === side)) {
    return {
      blocked: false,
      confluenceBonus: 1,
      reasonSuffix: ` · L2 ${flow.label_es}`,
    };
  }

  return { blocked: false, confluenceBonus: 0, reasonSuffix: "" };
}
