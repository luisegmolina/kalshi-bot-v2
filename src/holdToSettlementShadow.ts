/**
 * V2.190.0 — Hold-to-Settlement Shadow Comparator (A vs B)
 *
 * Strictly SHADOW-only analytical tracker:
 *  - NEVER sends real orders, never alters entries, SL, TRAIL, HARVEST, lot sizing,
 *    floors (42¢/50¢), edge minimums (7¢/8¢/5¢), or Coinbase Paper execution.
 *  - Records paired (A) actual managed outcome vs (B) virtual Hold-to-Settlement
 *    ($1.00 win / $0.00 loss, $0 expiration fee, exact Maker 1.75% or Taker 7% entry fee)
 *    for every executed trade (and optionally approved post-anti-slippage/QDI signals).
 *  - Computes comparative metrics: n, Win Rate, Profit Factor, Net PnL (A) vs (B),
 *    Delta (B - A), Premature SL %, and breakdowns by Asset (BTC/ETH), (A) Exit Type
 *    (SL/TRAIL/HARVEST/SETTLE/...), and Price Bucket (50¢–59¢, 60¢–69¢, 70¢+).
 */

import { kalshiRoundedFeeCentsPerContract } from "./sprint2Engines.js";

export type HoldShadowAsset = "BTC" | "ETH" | "OTHER";
export type HoldShadowPriceBucket = "<50¢" | "50¢–59¢" | "60¢–69¢" | "70¢+";
export type HoldShadowExitType = "SL" | "TRAIL" | "HARVEST" | "SETTLE" | "TP" | "BE" | "THETA" | "OTHER";
export type HoldShadowRecordKind = "trade" | "approved_signal" | "qdi_high_iv_shadow";
export type QdiHighIvShadowClass = "NONE" | "LAGGED_BOOK_EV" | "TRUE_HIGH_IV";
export type QdiHighIvShadowAction = "blocked" | "allowed_lagged_ev";

export const HOLD_SHADOW_MIN_SAMPLE_SIZE = 50;
export const MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS = 600;

export interface HoldToSettlementShadowRecord {
  id: string;
  record_kind: HoldShadowRecordKind;
  mode: "live" | "demo";
  ticker: string;
  asset: HoldShadowAsset;
  created_at: string;
  ts_ms: number;
  hour_chicago: number;
  close_time: string | null;
  side: "yes" | "no";
  entry_price_cents: number;
  contracts: number;
  entry_exec_type: "maker" | "taker";
  entry_fee_usd: number;
  iv_rv_ratio: number | null;
  fair_iv_rv_ratio?: number | null;
  rv_sample_bars?: number | null;
  edge_cents?: number | null;
  qdi_high_iv_class?: QdiHighIvShadowClass | null;
  qdi_high_iv_action?: QdiHighIvShadowAction | null;
  p_raw: number | null;
  p_used: number | null;
  price_bucket: HoldShadowPriceBucket;
  order_id: string | null;
  client_order_id: string | null;

  // (A) Actual managed outcome
  actual_closed: boolean;
  actual_exit_type: HoldShadowExitType | null;
  actual_exit_price_cents: number | null;
  actual_closed_contracts: number;
  actual_fees_usd: number;
  actual_pnl_usd: number | null;
  actual_closed_at: string | null;

  // (B) Virtual Hold-to-Settlement outcome ($1.00 / $0.00, $0 exit fee)
  outcome_yes: 0 | 1 | null;
  virtual_settled: boolean;
  virtual_won: boolean | null;
  virtual_settlement_cents: 0 | 100 | null;
  virtual_fees_usd: number;
  virtual_pnl_usd: number | null;
  settled_at: string | null;
  resolution_source: string | null;

  // Derived pair flags
  is_premature_sl: boolean | null;
  delta_b_minus_a_usd: number | null;
}

export interface HoldShadowArmMetrics {
  wins: number;
  losses: number;
  breakeven: number;
  win_rate_pct: number;
  profit_factor: number | null;
  gross_profit_usd: number;
  gross_loss_usd: number;
  total_fees_usd: number;
  net_pnl_usd: number;
}

export interface HoldShadowBreakdownRow {
  key: string;
  label: string;
  n: number;
  actual_wr_pct: number;
  virtual_wr_pct: number;
  actual_pf: number | null;
  virtual_pf: number | null;
  actual_pnl_usd: number;
  virtual_pnl_usd: number;
  delta_b_minus_a_usd: number;
  sl_count: number;
  premature_sl_count: number;
  premature_sl_pct: number | null;
}

export interface QdiHighIvShadowBucketSummary {
  total: number;
  settled: number;
  pending: number;
  wins: number;
  losses: number;
  win_rate_pct: number | null;
  virtual_pnl_usd: number;
  avg_iv_rv_ratio: number | null;
  avg_fair_iv_rv_ratio: number | null;
  avg_edge_cents: number | null;
  avg_rv_sample_bars: number | null;
}

export interface QdiHighIvShadowCalibrationSummary {
  total_records: number;
  settled_records: number;
  pending_records: number;
  lagged_book_ev_allowed: QdiHighIvShadowBucketSummary;
  true_high_iv_blocked: QdiHighIvShadowBucketSummary;
  recent_events: HoldToSettlementShadowRecord[];
}

export interface HoldToSettlementShadowSummary {
  n: number;
  min_sample_size: number;
  sample_insufficient: boolean;
  sample_warning_es: string | null;
  total_tracked_trades: number;
  pending_settlement_trades: number;
  approved_signals_count: number;
  actual: HoldShadowArmMetrics;
  virtual_hold: HoldShadowArmMetrics;
  delta_b_minus_a_usd: number;
  sl_total_settled: number;
  premature_sl_count: number;
  premature_sl_pct: number | null;
  sl_delta_b_minus_a_usd: number;
  by_asset: HoldShadowBreakdownRow[];
  by_exit_type: HoldShadowBreakdownRow[];
  by_price_bucket: HoldShadowBreakdownRow[];
  recent_pairs: HoldToSettlementShadowRecord[];
  qdi_high_iv_shadow?: QdiHighIvShadowCalibrationSummary;
}

function roundTo(v: number, digits: number): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  const r = Math.round((v + Math.sign(v) * 1e-12) * f) / f;
  return r === 0 ? 0 : r;
}

export function extractHoldShadowAsset(ticker: string): HoldShadowAsset {
  const tk = String(ticker || "").trim().toUpperCase();
  if (tk.includes("KXBTC") || tk.startsWith("BTC")) return "BTC";
  if (tk.includes("KXETH") || tk.startsWith("ETH")) return "ETH";
  return "OTHER";
}

export function classifyHoldShadowPriceBucket(entryPriceCents: number): HoldShadowPriceBucket {
  const p = Number(entryPriceCents);
  if (!Number.isFinite(p) || p < 50) return "<50¢";
  if (p < 60) return "50¢–59¢";
  if (p < 70) return "60¢–69¢";
  return "70¢+";
}

export function normalizeHoldShadowExitType(raw: string | null | undefined): HoldShadowExitType {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "OTHER";
  if (s === "SL" || s.includes("STOP LOSS") || s.includes("(SL)")) return "SL";
  if (s === "TRAIL" || s.includes("TRAILING")) return "TRAIL";
  if (s === "HARVEST" || s.includes("COSECHA")) return "HARVEST";
  if (s === "SETTLE" || s.includes("SETTLE") || s.includes("LIQUIDACIÓN")) return "SETTLE";
  if (s === "TP" || s.includes("TAKE PROFIT") || s.includes("(TP")) return "TP";
  if (s === "BE" || s.includes("BREAK-EVEN") || s.includes("BREAK EVEN")) return "BE";
  if (s === "THETA" || s.includes("THETA")) return "THETA";
  return "OTHER";
}

function getChicagoHour(tsMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(tsMs));
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    return Number.isFinite(h) ? (h % 24) : 0;
  } catch {
    return new Date(tsMs).getUTCHours();
  }
}

/**
 * Exact virtual Hold-to-Settlement PnL for a single binary contract entry:
 *  - Exact Kalshi Maker (1.75%) or Taker (7%) entry fee (rounded per Kalshi fee schedule).
 *  - Official market settlement: $1.00/contract if entry side wins, $0.00/contract if it loses.
 *  - $0.00 exit fee at expiration settlement (no intermediate SL/TRAIL/HARVEST).
 */
export function computeVirtualHoldToSettlementPnl(params: {
  side: "yes" | "no";
  entryPriceCents: number;
  contracts: number;
  entryExecType: "maker" | "taker";
  entryFeeUsd?: number | null;
  outcomeYes: 0 | 1;
}): {
  virtualWon: boolean;
  settlementCents: 0 | 100;
  costUsd: number;
  payoutUsd: number;
  entryFeeUsd: number;
  netPnlUsd: number;
} {
  const contracts = Math.max(1, Math.trunc(Number(params.contracts || 1)));
  const entryCents = Math.max(1, Math.min(99, Number(params.entryPriceCents || 50)));
  const isMaker = params.entryExecType === "maker";
  const feeUsd =
    params.entryFeeUsd != null && Number.isFinite(Number(params.entryFeeUsd)) && Number(params.entryFeeUsd) >= 0
      ? roundTo(Number(params.entryFeeUsd), 4)
      : roundTo(kalshiRoundedFeeCentsPerContract(entryCents, contracts, isMaker).totalRoundedFeeUsd, 4);

  const virtualWon = (params.side === "yes" && params.outcomeYes === 1) || (params.side === "no" && params.outcomeYes === 0);
  const settlementCents: 0 | 100 = virtualWon ? 100 : 0;
  const costUsd = roundTo((entryCents * contracts) / 100, 4);
  const payoutUsd = virtualWon ? contracts : 0;
  const netPnlUsd = roundTo(payoutUsd - costUsd - feeUsd, 4);

  return {
    virtualWon,
    settlementCents,
    costUsd,
    payoutUsd,
    entryFeeUsd: feeUsd,
    netPnlUsd,
  };
}

export function createHoldToSettlementShadowRecord(input: {
  id?: string;
  recordKind?: HoldShadowRecordKind;
  mode: "live" | "demo";
  ticker: string;
  side: "yes" | "no";
  entryPriceCents: number;
  contracts: number;
  entryExecType: "maker" | "taker";
  entryFeeUsd?: number | null;
  tsMs?: number;
  createdAt?: string;
  closeTime?: string | null;
  ivRvRatio?: number | null;
  fairIvRvRatio?: number | null;
  rvSampleBars?: number | null;
  edgeCents?: number | null;
  qdiHighIvClass?: QdiHighIvShadowClass | null;
  qdiHighIvAction?: QdiHighIvShadowAction | null;
  pRaw?: number | null;
  pUsed?: number | null;
  orderId?: string | null;
  clientOrderId?: string | null;
}): HoldToSettlementShadowRecord {
  const tsMs = Number.isFinite(Number(input.tsMs)) ? Math.trunc(Number(input.tsMs)) : Date.now();
  const createdAt = input.createdAt && String(input.createdAt).trim() ? String(input.createdAt).trim() : new Date(tsMs).toISOString();
  const tk = String(input.ticker || "").trim().toUpperCase();
  const entryPriceCents = Math.max(1, Math.min(99, roundTo(Number(input.entryPriceCents || 50), 2)));
  const contracts = Math.max(1, Math.trunc(Number(input.contracts || 1)));
  const isMaker = input.entryExecType === "maker";
  const feeUsd =
    input.entryFeeUsd != null && Number.isFinite(Number(input.entryFeeUsd)) && Number(input.entryFeeUsd) >= 0
      ? roundTo(Number(input.entryFeeUsd), 4)
      : roundTo(kalshiRoundedFeeCentsPerContract(entryPriceCents, contracts, isMaker).totalRoundedFeeUsd, 4);

  return {
    id: input.id || `h2s-${tsMs}-${Math.random().toString(36).slice(2, 7)}`,
    record_kind: input.recordKind || "trade",
    mode: input.mode === "live" ? "live" : "demo",
    ticker: tk,
    asset: extractHoldShadowAsset(tk),
    created_at: createdAt,
    ts_ms: tsMs,
    hour_chicago: getChicagoHour(tsMs),
    close_time: input.closeTime || null,
    side: input.side === "no" ? "no" : "yes",
    entry_price_cents: entryPriceCents,
    contracts,
    entry_exec_type: isMaker ? "maker" : "taker",
    entry_fee_usd: feeUsd,
    iv_rv_ratio: input.ivRvRatio != null && Number.isFinite(Number(input.ivRvRatio)) ? roundTo(Number(input.ivRvRatio), 3) : null,
    fair_iv_rv_ratio:
      input.fairIvRvRatio != null && Number.isFinite(Number(input.fairIvRvRatio)) ? roundTo(Number(input.fairIvRvRatio), 3) : null,
    rv_sample_bars:
      input.rvSampleBars != null && Number.isFinite(Number(input.rvSampleBars)) ? Math.max(0, Math.trunc(Number(input.rvSampleBars))) : null,
    edge_cents: input.edgeCents != null && Number.isFinite(Number(input.edgeCents)) ? roundTo(Number(input.edgeCents), 2) : null,
    qdi_high_iv_class: input.qdiHighIvClass ?? null,
    qdi_high_iv_action: input.qdiHighIvAction ?? null,
    p_raw: input.pRaw != null && Number.isFinite(Number(input.pRaw)) ? roundTo(Number(input.pRaw), 4) : null,
    p_used: input.pUsed != null && Number.isFinite(Number(input.pUsed)) ? roundTo(Number(input.pUsed), 4) : null,
    price_bucket: classifyHoldShadowPriceBucket(entryPriceCents),
    order_id: input.orderId ? String(input.orderId) : null,
    client_order_id: input.clientOrderId ? String(input.clientOrderId) : null,

    actual_closed: false,
    actual_exit_type: null,
    actual_exit_price_cents: null,
    actual_closed_contracts: 0,
    actual_fees_usd: feeUsd,
    actual_pnl_usd: null,
    actual_closed_at: null,

    outcome_yes: null,
    virtual_settled: false,
    virtual_won: null,
    virtual_settlement_cents: null,
    virtual_fees_usd: feeUsd,
    virtual_pnl_usd: null,
    settled_at: null,
    resolution_source: null,

    is_premature_sl: null,
    delta_b_minus_a_usd: null,
  };
}

function refreshDerivedPairFields(rec: HoldToSettlementShadowRecord): void {
  if (rec.actual_closed && rec.virtual_settled && rec.actual_pnl_usd !== null && rec.virtual_pnl_usd !== null) {
    rec.delta_b_minus_a_usd = roundTo(rec.virtual_pnl_usd - rec.actual_pnl_usd, 4);
    rec.is_premature_sl = rec.actual_exit_type === "SL" ? rec.virtual_won === true : false;
  } else {
    rec.delta_b_minus_a_usd = null;
    rec.is_premature_sl = rec.virtual_settled && rec.actual_exit_type === "SL" ? rec.virtual_won === true : null;
  }
}

/**
 * Records a full or partial managed exit on arm (A) of an existing Hold-to-Settlement Shadow record.
 * Supports split fills (e.g. TP 50% + Runner SETTLE, or sliced IOC SL exits) by accumulating
 * weighted exit price, total fees, and net PnL cleanly.
 */
export function applyActualExitToShadowRecord(
  rec: HoldToSettlementShadowRecord,
  exit: {
    exitType: string;
    exitPriceCents: number;
    closedContracts: number;
    pnlUsd: number;
    feesUsd?: number | null;
    closedAt?: string;
    forceClose?: boolean;
  }
): HoldToSettlementShadowRecord {
  const next: HoldToSettlementShadowRecord = { ...rec };
  const exitType = normalizeHoldShadowExitType(exit.exitType);
  const qty = Math.max(1, Math.trunc(Number(exit.closedContracts || 1)));
  const exitPx = Math.max(0, Math.min(100, roundTo(Number(exit.exitPriceCents || 0), 2)));
  const prevQty = Math.max(0, Math.trunc(Number(next.actual_closed_contracts || 0)));
  const newQty = Math.min(next.contracts, prevQty + qty);
  const closedAt = exit.closedAt || new Date().toISOString();

  if (prevQty === 0) {
    next.actual_exit_price_cents = exitPx;
    next.actual_pnl_usd = roundTo(Number(exit.pnlUsd || 0), 4);
    next.actual_fees_usd =
      exit.feesUsd != null && Number.isFinite(Number(exit.feesUsd)) && Number(exit.feesUsd) >= 0
        ? roundTo(Number(exit.feesUsd), 4)
        : next.entry_fee_usd;
    next.actual_exit_type = exitType;
  } else {
    const prevPx = Number(next.actual_exit_price_cents ?? exitPx);
    const totalW = prevQty + qty;
    next.actual_exit_price_cents = roundTo((prevPx * prevQty + exitPx * qty) / Math.max(1, totalW), 2);
    next.actual_pnl_usd = roundTo(Number(next.actual_pnl_usd || 0) + Number(exit.pnlUsd || 0), 4);
    if (exit.feesUsd != null && Number.isFinite(Number(exit.feesUsd)) && Number(exit.feesUsd) >= 0) {
      next.actual_fees_usd = roundTo(Number(next.actual_fees_usd || 0) + Number(exit.feesUsd), 4);
    }
    // Preserve SL / HARVEST / TRAIL / SETTLE priority when partial exits combine
    if (exitType === "SL" || !next.actual_exit_type || next.actual_exit_type === "OTHER") {
      next.actual_exit_type = exitType;
    } else if (next.actual_exit_type === "TP" && (exitType === "SETTLE" || exitType === "HARVEST" || exitType === "BE")) {
      next.actual_exit_type = exitType;
    }
  }

  next.actual_closed_contracts = newQty;
  if (exit.forceClose || newQty >= next.contracts) {
    next.actual_closed = true;
    next.actual_closed_at = closedAt;
  }

  refreshDerivedPairFields(next);
  return next;
}

/**
 * Resolves arm (B) of a Hold-to-Settlement Shadow record using the official market settlement outcome.
 * If arm (A) was never closed early and settled at expiration (remaining open contracts), callers can pass
 * `alsoCloseUnclosedAsSettle: true` so held-to-settlement trades pair cleanly with `actual_exit_type = "SETTLE"`.
 */
export function resolveVirtualSettlementOnShadowRecord(
  rec: HoldToSettlementShadowRecord,
  outcomeYes: 0 | 1,
  opts: {
    settledAt?: string;
    resolutionSource?: string;
    alsoCloseUnclosedAsSettle?: boolean;
  } = {}
): HoldToSettlementShadowRecord {
  const next: HoldToSettlementShadowRecord = { ...rec };
  const calc = computeVirtualHoldToSettlementPnl({
    side: next.side,
    entryPriceCents: next.entry_price_cents,
    contracts: next.contracts,
    entryExecType: next.entry_exec_type,
    entryFeeUsd: next.entry_fee_usd,
    outcomeYes,
  });
  const settledAt = opts.settledAt || new Date().toISOString();

  next.outcome_yes = outcomeYes;
  next.virtual_settled = true;
  next.virtual_won = calc.virtualWon;
  next.virtual_settlement_cents = calc.settlementCents;
  next.virtual_fees_usd = calc.entryFeeUsd;
  next.virtual_pnl_usd = calc.netPnlUsd;
  next.settled_at = settledAt;
  next.resolution_source = opts.resolutionSource || "kalshi_settlement";

  if (opts.alsoCloseUnclosedAsSettle && next.record_kind === "trade" && !next.actual_closed) {
    const remainingContracts = Math.max(0, next.contracts - next.actual_closed_contracts);
    if (remainingContracts === next.contracts) {
      next.actual_closed = true;
      next.actual_closed_contracts = next.contracts;
      next.actual_exit_type = "SETTLE";
      next.actual_exit_price_cents = calc.settlementCents;
      next.actual_fees_usd = calc.entryFeeUsd;
      next.actual_pnl_usd = calc.netPnlUsd;
      next.actual_closed_at = settledAt;
    } else if (remainingContracts > 0) {
      const remCalc = computeVirtualHoldToSettlementPnl({
        side: next.side,
        entryPriceCents: next.entry_price_cents,
        contracts: remainingContracts,
        entryExecType: next.entry_exec_type,
        entryFeeUsd: roundTo((next.entry_fee_usd * remainingContracts) / next.contracts, 4),
        outcomeYes,
      });
      return applyActualExitToShadowRecord(next, {
        exitType: "SETTLE",
        exitPriceCents: remCalc.settlementCents,
        closedContracts: remainingContracts,
        pnlUsd: remCalc.netPnlUsd,
        feesUsd: 0, // entry fee was already accounted for in initial partial leg
        closedAt: settledAt,
        forceClose: true,
      });
    }
  }

  refreshDerivedPairFields(next);
  return next;
}

function computeArmMetrics(pnls: number[], fees: number[]): HoldShadowArmMetrics {
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let totalFees = 0;

  for (let i = 0; i < pnls.length; i++) {
    const p = Number(pnls[i] || 0);
    totalFees += Number(fees[i] || 0);
    if (p > 0.0005) {
      wins++;
      grossProfit += p;
    } else if (p < -0.0005) {
      losses++;
      grossLoss += Math.abs(p);
    } else {
      breakeven++;
    }
  }

  const n = pnls.length;
  const winRate = n > 0 ? roundTo((wins / n) * 100, 1) : 0;
  const pf =
    grossLoss > 0.0001
      ? roundTo(grossProfit / grossLoss, 2)
      : grossProfit > 0.0001
      ? 99.99
      : null;

  return {
    wins,
    losses,
    breakeven,
    win_rate_pct: winRate,
    profit_factor: pf,
    gross_profit_usd: roundTo(grossProfit, 2),
    gross_loss_usd: roundTo(grossLoss, 2),
    total_fees_usd: roundTo(totalFees, 2),
    net_pnl_usd: roundTo(grossProfit - grossLoss, 2),
  };
}

function buildBreakdownRow(key: string, label: string, rows: HoldToSettlementShadowRecord[]): HoldShadowBreakdownRow {
  const actualArm = computeArmMetrics(
    rows.map((r) => Number(r.actual_pnl_usd || 0)),
    rows.map((r) => Number(r.actual_fees_usd || 0))
  );
  const virtualArm = computeArmMetrics(
    rows.map((r) => Number(r.virtual_pnl_usd || 0)),
    rows.map((r) => Number(r.virtual_fees_usd || 0))
  );
  const slRows = rows.filter((r) => r.actual_exit_type === "SL");
  const prematureSl = slRows.filter((r) => r.virtual_won === true).length;

  return {
    key,
    label,
    n: rows.length,
    actual_wr_pct: actualArm.win_rate_pct,
    virtual_wr_pct: virtualArm.win_rate_pct,
    actual_pf: actualArm.profit_factor,
    virtual_pf: virtualArm.profit_factor,
    actual_pnl_usd: actualArm.net_pnl_usd,
    virtual_pnl_usd: virtualArm.net_pnl_usd,
    delta_b_minus_a_usd: roundTo(virtualArm.net_pnl_usd - actualArm.net_pnl_usd, 2),
    sl_count: slRows.length,
    premature_sl_count: prematureSl,
    premature_sl_pct: slRows.length > 0 ? roundTo((prematureSl / slRows.length) * 100, 1) : null,
  };
}

export function computeHoldToSettlementSummary(
  records: ReadonlyArray<HoldToSettlementShadowRecord>,
  opts: { mode?: "live" | "demo" | "all"; recentLimit?: number } = {}
): HoldToSettlementShadowSummary {
  const modeFilter = opts.mode && opts.mode !== "all" ? opts.mode : null;
  const recentLimit = Math.max(1, Math.min(100, Math.trunc(Number(opts.recentLimit ?? 20))));

  const scoped = modeFilter ? records.filter((r) => r.mode === modeFilter) : records.slice();
  const tradeRecords = scoped.filter((r) => r.record_kind === "trade");
  const approvedSignalsCount = scoped.filter((r) => r.record_kind === "approved_signal").length;

  const completed = tradeRecords.filter(
    (r) =>
      r.actual_closed &&
      r.virtual_settled &&
      r.actual_pnl_usd !== null &&
      r.virtual_pnl_usd !== null
  );
  const pendingSettlementTrades = tradeRecords.length - completed.length;

  const actualArm = computeArmMetrics(
    completed.map((r) => Number(r.actual_pnl_usd || 0)),
    completed.map((r) => Number(r.actual_fees_usd || 0))
  );
  const virtualArm = computeArmMetrics(
    completed.map((r) => Number(r.virtual_pnl_usd || 0)),
    completed.map((r) => Number(r.virtual_fees_usd || 0))
  );

  const slSettled = completed.filter((r) => r.actual_exit_type === "SL");
  const prematureSlCount = slSettled.filter((r) => r.virtual_won === true).length;
  const prematureSlPct = slSettled.length > 0 ? roundTo((prematureSlCount / slSettled.length) * 100, 1) : null;
  const slDeltaUsd = roundTo(
    slSettled.reduce((acc, r) => acc + (Number(r.virtual_pnl_usd || 0) - Number(r.actual_pnl_usd || 0)), 0),
    2
  );

  // Breakdown 1: By Asset (always show BTC and ETH; include OTHER only if present)
  const assetOrder: HoldShadowAsset[] = ["BTC", "ETH"];
  if (completed.some((r) => r.asset === "OTHER")) assetOrder.push("OTHER");
  const byAsset = assetOrder.map((asset) =>
    buildBreakdownRow(asset, asset, completed.filter((r) => r.asset === asset))
  );

  // Breakdown 2: By (A) Exit Type (always show core SL, TRAIL, HARVEST, SETTLE; append TP/BE/THETA/OTHER if present)
  const coreExitOrder: HoldShadowExitType[] = ["SL", "TRAIL", "HARVEST", "SETTLE"];
  const extraExitOrder: HoldShadowExitType[] = ["TP", "BE", "THETA", "OTHER"];
  const exitTypesToShow: HoldShadowExitType[] = [...coreExitOrder];
  for (const ex of extraExitOrder) {
    if (completed.some((r) => r.actual_exit_type === ex)) exitTypesToShow.push(ex);
  }
  const byExitType = exitTypesToShow.map((ex) =>
    buildBreakdownRow(ex, ex, completed.filter((r) => r.actual_exit_type === ex))
  );

  // Breakdown 3: By Price Bucket (always show requested 50¢–59¢, 60¢–69¢, 70¢+; include <50¢ if present)
  const bucketOrder: HoldShadowPriceBucket[] = [];
  if (completed.some((r) => r.price_bucket === "<50¢")) bucketOrder.push("<50¢");
  bucketOrder.push("50¢–59¢", "60¢–69¢", "70¢+");
  const byPriceBucket = bucketOrder.map((bucket) =>
    buildBreakdownRow(bucket, bucket, completed.filter((r) => r.price_bucket === bucket))
  );

  const n = completed.length;
  const sampleInsufficient = n < HOLD_SHADOW_MIN_SAMPLE_SIZE;

  const recentPairs = tradeRecords
    .slice()
    .sort((a, b) => b.ts_ms - a.ts_ms)
    .slice(0, recentLimit)
    .map((r) => ({ ...r }));

  const qdiHighIvShadow = summarizeQdiHighIvShadow(scoped, Math.min(20, recentLimit));

  return {
    n,
    min_sample_size: HOLD_SHADOW_MIN_SAMPLE_SIZE,
    sample_insufficient: sampleInsufficient,
    sample_warning_es: sampleInsufficient
      ? `Muestra insuficiente para concluir (n=${n} < ${HOLD_SHADOW_MIN_SAMPLE_SIZE})`
      : null,
    total_tracked_trades: tradeRecords.length,
    pending_settlement_trades: pendingSettlementTrades,
    approved_signals_count: approvedSignalsCount,
    actual: actualArm,
    virtual_hold: virtualArm,
    delta_b_minus_a_usd: roundTo(virtualArm.net_pnl_usd - actualArm.net_pnl_usd, 2),
    sl_total_settled: slSettled.length,
    premature_sl_count: prematureSlCount,
    premature_sl_pct: prematureSlPct,
    sl_delta_b_minus_a_usd: slDeltaUsd,
    by_asset: byAsset,
    by_exit_type: byExitType,
    by_price_bucket: byPriceBucket,
    recent_pairs: recentPairs,
    qdi_high_iv_shadow: qdiHighIvShadow,
  };
}

function summarizeQdiHighIvBucket(rows: ReadonlyArray<HoldToSettlementShadowRecord>): QdiHighIvShadowBucketSummary {
  const settled = rows.filter((r) => r.virtual_settled && r.virtual_pnl_usd !== null);
  const wins = settled.filter((r) => r.virtual_won === true).length;
  const losses = settled.filter((r) => r.virtual_won === false).length;
  const virtualPnl = roundTo(settled.reduce((acc, r) => acc + Number(r.virtual_pnl_usd || 0), 0), 2);
  const avgNum = (vals: Array<number | null | undefined>, digits = 2): number | null => {
    const clean = vals.filter((v): v is number => v != null && Number.isFinite(Number(v))).map(Number);
    if (clean.length === 0) return null;
    return roundTo(clean.reduce((a, b) => a + b, 0) / clean.length, digits);
  };
  return {
    total: rows.length,
    settled: settled.length,
    pending: rows.length - settled.length,
    wins,
    losses,
    win_rate_pct: settled.length > 0 ? roundTo((wins / settled.length) * 100, 1) : null,
    virtual_pnl_usd: virtualPnl,
    avg_iv_rv_ratio: avgNum(rows.map((r) => r.iv_rv_ratio), 2),
    avg_fair_iv_rv_ratio: avgNum(rows.map((r) => r.fair_iv_rv_ratio), 2),
    avg_edge_cents: avgNum(rows.map((r) => r.edge_cents), 2),
    avg_rv_sample_bars: avgNum(rows.map((r) => r.rv_sample_bars), 1),
  };
}

export function summarizeQdiHighIvShadow(
  records: ReadonlyArray<HoldToSettlementShadowRecord>,
  recentLimit = 20
): QdiHighIvShadowCalibrationSummary {
  const shadowRows = records.filter((r) => r.record_kind === "qdi_high_iv_shadow");
  const settledCount = shadowRows.filter((r) => r.virtual_settled).length;
  const laggedAllowed = shadowRows.filter(
    (r) => r.qdi_high_iv_class === "LAGGED_BOOK_EV" || r.qdi_high_iv_action === "allowed_lagged_ev"
  );
  const trueBlocked = shadowRows.filter(
    (r) => r.qdi_high_iv_class === "TRUE_HIGH_IV" || r.qdi_high_iv_action === "blocked"
  );
  const recentEvents = shadowRows
    .slice()
    .sort((a, b) => b.ts_ms - a.ts_ms)
    .slice(0, Math.max(1, Math.min(50, Math.trunc(recentLimit))))
    .map((r) => ({ ...r }));
  return {
    total_records: shadowRows.length,
    settled_records: settledCount,
    pending_records: shadowRows.length - settledCount,
    lagged_book_ev_allowed: summarizeQdiHighIvBucket(laggedAllowed),
    true_high_iv_blocked: summarizeQdiHighIvBucket(trueBlocked),
    recent_events: recentEvents,
  };
}
