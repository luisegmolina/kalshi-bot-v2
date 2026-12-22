/**
 * V2.181.0 — Out-of-Sample Platt Scaling Calibration & Pre-Registered Success Gate
 *
 * Strictly uses:
 *   - Closed AUTONOMOUS trades only (excludes manual / copilot / synced Kalshi fills).
 *   - Optional resolved ML backfill snapshots as auxiliary calibration points (deduplicated by ticker).
 *   - Strict chronological split (70% train / 30% holdout) with zero look-ahead leakage.
 *   - Optional 2nd independent forward window validation.
 *   - 2-parameter Platt Scaling ONLY (NO isotonic regression to avoid overfitting ~220 train samples).
 *   - 1D marginal buckets only (NO 5x5 crosses):
 *       * Price: <42¢, 42¢–55¢, 56¢–66¢, >66¢
 *       * Estimated Edge: <7¢, 7¢–10¢, >10¢
 *       * Asset: KXBTC15M, KXETH15M
 *       * Execution: Maker, Taker
 *       * Time remaining: >10m, 5m–10m, 2m–5m, <2m
 *   - 95% confidence intervals: Wilson score for WR, deterministic bootstrap for PF and |ΔEV|.
 *   - Sample-size labels: INSUFICIENTE (n < 30), EXPLORATORIA (30 <= n < 50), CONCLUYENTE (n >= 50).
 *   - Fixed pre-registered success gate:
 *       APROBADA iff |ΔEV| holdout < 2.0¢ AND PF holdout >= 1.30 AND n >= 50
 *       AND sustained in an independent 2nd forward window.
 */

import { classifyEntryOriginBucket, extractTradePnlUsd, isClosedTradeSide } from "./analytics.js";
import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";
import {
  applyPlattCalibrator,
  computeBrierScore,
  fitPlattCalibrator,
  type CalibrationSample,
  type PlattCalibrator,
} from "./probabilityCalibrator.js";
import type { TradeRecord } from "./database.js";
import type { MlDatasetRecord } from "./localMlModel.js";

export type SampleAdequacyLabel = "INSUFICIENTE" | "EXPLORATORIA" | "CONCLUYENTE";
export type GateDecision = "APROBADA" | "EN OBSERVACIÓN" | "DESCARTADA";
export type MarginalDimension = "price" | "edge" | "asset" | "execution" | "time_remaining";

export interface PreregisteredGateCriteria {
  id: string;
  max_holdout_ev_gap_cents: number;
  min_holdout_pf: number;
  min_bucket_n: number;
  require_second_forward_window: boolean;
  summary_es: string;
}

export const PLATT_PREREGISTERED_GATE: Readonly<PreregisteredGateCriteria> = Object.freeze({
  id: "platt_oos_gate_v1",
  max_holdout_ev_gap_cents: 2.0,
  min_holdout_pf: 1.3,
  min_bucket_n: 50,
  require_second_forward_window: true,
  summary_es:
    "APROBADA solo si |ΔEV| holdout < 2.0¢, PF holdout ≥ 1.30 con n ≥ 50 en la cubeta y se sostiene en una segunda ventana forward independiente.",
});

export interface AutonomousCalibrationSample {
  id: string;
  source: "autonomous_trade" | "ml_backfill";
  tsMs: number;
  ticker: string;
  seriesTicker: string;
  side: "yes" | "no";
  entryCents: number;
  contracts: number;
  rawProbYes: number;
  bookProbYes: number;
  outcomeYes: 0 | 1;
  execution: "Maker" | "Taker";
  timeRemainingSec: number | null;
  estEdgeCents: number;
  feeUsd: number;
  realizedPnlUsd: number;
}

export interface ConfidenceInterval {
  low: number;
  high: number;
}

export interface MarginalBucketMetrics {
  dimension: MarginalDimension;
  bucket: string;
  n: number;
  wins: number;
  losses: number;
  sample_label: SampleAdequacyLabel;
  wr_pct: number;
  wr_ci95_pct: ConfidenceInterval;
  pf: number | null;
  pf_ci95: ConfidenceInterval | null;
  ev_est_cents: number;
  ev_real_cents: number;
  ev_gap_abs_cents: number;
  ev_gap_ci95_cents: ConfidenceInterval;
  fees_usd: number;
  net_pnl_usd: number;
  forward_n: number | null;
  forward_pf: number | null;
  forward_ev_gap_abs_cents: number | null;
  forward_passed: boolean | null;
  gate_status: GateDecision;
  gate_reason_es: string;
}

export interface PlattDatasetExtractionResult {
  autonomousSamples: AutonomousCalibrationSample[];
  mlBackfillSamples: AutonomousCalibrationSample[];
  combinedSamples: AutonomousCalibrationSample[];
  excludedManualTrades: number;
  excludedNonLiveTrades: number;
  excludedMissingProbTrades: number;
}

export interface PlattOutOfSampleReport {
  method: "platt_2param_only";
  generated_at: string;
  gate_criteria: PreregisteredGateCriteria;
  status: "ready" | "insufficient_data";
  sample_summary: {
    total_autonomous_trades: number;
    total_ml_backfill_aux: number;
    total_combined: number;
    excluded_manual_synced: number;
    excluded_non_live: number;
    excluded_missing_prob: number;
    train_n: number;
    holdout_n: number;
    forward_n: number;
    train_max_ts: string | null;
    holdout_min_ts: string | null;
    holdout_max_ts: string | null;
    forward_min_ts: string | null;
    chronological_split_ok: boolean;
  };
  platt: PlattCalibrator | null;
  holdout_metrics: {
    uncalibrated_brier: number | null;
    platt_brier: number | null;
    book_brier: number | null;
    ev_est_cents: number | null;
    ev_real_cents: number | null;
    ev_gap_abs_cents: number | null;
    ev_gap_ci95_cents: ConfidenceInterval | null;
    wr_pct: number | null;
    wr_ci95_pct: ConfidenceInterval | null;
    pf: number | null;
    pf_ci95: ConfidenceInterval | null;
    fees_usd: number;
    net_pnl_usd: number;
    sample_label: SampleAdequacyLabel;
    gate_status: GateDecision;
    gate_reason_es: string;
  };
  forward_metrics: {
    available: boolean;
    n: number;
    sample_label: SampleAdequacyLabel;
    ev_gap_abs_cents: number | null;
    pf: number | null;
    wr_pct: number | null;
    net_pnl_usd: number;
    passed: boolean | null;
  };
  marginal_buckets: Record<MarginalDimension, MarginalBucketMetrics[]>;
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(1e-4, Math.min(1 - 1e-4, p));
}

function roundTo(v: number, digits: number): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  const r = Math.round((v + Math.sign(v) * 1e-12) * f) / f;
  return r === 0 ? 0 : r;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function classifySampleAdequacy(n: number): SampleAdequacyLabel {
  if (n < 30) return "INSUFICIENTE";
  if (n < 50) return "EXPLORATORIA";
  return "CONCLUYENTE";
}

/**
 * Wilson score 95% confidence interval for a binomial win rate (returned in percent 0..100).
 */
export function computeWilsonCi95Pct(wins: number, n: number): ConfidenceInterval {
  if (n <= 0) return { low: 0, high: 0 };
  const z = 1.959963984540054;
  const z2 = z * z;
  const p = Math.max(0, Math.min(1, wins / n));
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    low: roundTo(Math.max(0, (center - half) * 100), 1),
    high: roundTo(Math.min(100, (center + half) * 100), 1),
  };
}

function computeProfitFactorFromPnl(pnls: ReadonlyArray<number>): number | null {
  let grossWin = 0;
  let grossLoss = 0;
  for (const p of pnls) {
    if (p > 0) grossWin += p;
    else if (p < 0) grossLoss += Math.abs(p);
  }
  if (grossLoss <= 1e-9) {
    return grossWin > 1e-9 ? 99.0 : null;
  }
  return grossWin / grossLoss;
}

/**
 * Deterministic bootstrap 95% confidence interval for Profit Factor and |ΔEV|.
 */
export function computeBootstrapCi95PfAndEvGap(
  items: ReadonlyArray<{ pnlUsd: number; evEstCents: number; evRealCents: number }>,
  opts: { iterations?: number; seed?: number } = {}
): { pfCi95: ConfidenceInterval | null; evGapCi95: ConfidenceInterval } {
  const n = items.length;
  if (n === 0) {
    return { pfCi95: null, evGapCi95: { low: 0, high: 0 } };
  }
  if (n === 1) {
    const gap = roundTo(Math.abs(items[0].evEstCents - items[0].evRealCents), 2);
    const pf = computeProfitFactorFromPnl([items[0].pnlUsd]);
    return {
      pfCi95: pf === null ? null : { low: roundTo(pf, 2), high: roundTo(pf, 2) },
      evGapCi95: { low: gap, high: gap },
    };
  }
  const iters = Math.max(100, Math.min(2000, Math.trunc(opts.iterations ?? 400)));
  const rng = mulberry32(opts.seed ?? 20261222);
  const pfSamples: number[] = [];
  const gapSamples: number[] = [];

  for (let b = 0; b < iters; b++) {
    let gw = 0;
    let gl = 0;
    let sumEst = 0;
    let sumReal = 0;
    for (let i = 0; i < n; i++) {
      const pick = items[Math.floor(rng() * n)];
      if (pick.pnlUsd > 0) gw += pick.pnlUsd;
      else if (pick.pnlUsd < 0) gl += Math.abs(pick.pnlUsd);
      sumEst += pick.evEstCents;
      sumReal += pick.evRealCents;
    }
    if (gl > 1e-9) {
      pfSamples.push(gw / gl);
    } else if (gw > 1e-9) {
      pfSamples.push(99.0);
    }
    gapSamples.push(Math.abs(sumEst / n - sumReal / n));
  }

  gapSamples.sort((a, b) => a - b);
  const loIdx = Math.floor(0.025 * (gapSamples.length - 1));
  const hiIdx = Math.ceil(0.975 * (gapSamples.length - 1));
  const evGapCi95: ConfidenceInterval = {
    low: roundTo(gapSamples[loIdx], 2),
    high: roundTo(gapSamples[hiIdx], 2),
  };

  let pfCi95: ConfidenceInterval | null = null;
  if (pfSamples.length >= 10) {
    pfSamples.sort((a, b) => a - b);
    const pLo = Math.floor(0.025 * (pfSamples.length - 1));
    const pHi = Math.ceil(0.975 * (pfSamples.length - 1));
    pfCi95 = {
      low: roundTo(pfSamples[pLo], 2),
      high: roundTo(pfSamples[pHi], 2),
    };
  }
  return { pfCi95, evGapCi95 };
}

function inferSeriesFromTicker(ticker: string): string {
  const up = String(ticker || "").toUpperCase();
  if (up.startsWith("KXBTC15M")) return "KXBTC15M";
  if (up.startsWith("KXETH15M")) return "KXETH15M";
  if (up.startsWith("KXSOL15M")) return "KXSOL15M";
  if (up.startsWith("KXXRP15M")) return "KXXRP15M";
  const parts = up.split("-");
  return parts[0] || "OTRO";
}

function inferExecutionKind(reason: string): "Maker" | "Taker" {
  const up = String(reason || "").toUpperCase();
  if (up.includes("MAKER") || up.includes("POST_ONLY") || up.includes("POST-ONLY") || up.includes("LÍMITE") || up.includes("LIMITE")) {
    return "Maker";
  }
  return "Taker";
}

function parseEntryTimeRemainingSecFromReason(reason: string): number | null {
  const m = String(reason || "").match(/(\d+(?:\.\d+)?)\s*(?:m\b|min\b)/i);
  if (m) {
    const mins = Number(m[1]);
    if (Number.isFinite(mins) && mins >= 0 && mins <= 16) return Math.round(mins * 60);
  }
  const s = String(reason || "").match(/(\d+)\s*s\b/i);
  if (s) {
    const secs = Number(s[1]);
    if (Number.isFinite(secs) && secs >= 0 && secs <= 960) return secs;
  }
  return null;
}

function isManualOrSyncedReason(reason: string): boolean {
  return classifyEntryOriginBucket(reason) === "manual";
}

/**
 * Extracts strictly AUTONOMOUS closed live trades (excluding manual/copilot/synced Kalshi fills)
 * and enriches them with ML backfill snapshots (`ml_snapshot_id` or ticker match).
 * Optionally includes non-traded resolved ML backfill snapshots as auxiliary Platt samples.
 */
export function extractAutonomousCalibrationSamples(
  trades: ReadonlyArray<TradeRecord>,
  mlSnapshots: ReadonlyArray<MlDatasetRecord> = [],
  opts: { includeMlBackfillAux?: boolean; mode?: "live" | "demo" | "all" } = {}
): PlattDatasetExtractionResult {
  const targetMode = opts.mode ?? "live";
  const snapById = new Map<number, MlDatasetRecord>();
  const resolvedSnapByTicker = new Map<string, MlDatasetRecord>();

  for (const s of mlSnapshots) {
    if (!s || !s.ticker) continue;
    snapById.set(Number(s.id), s);
    if (s.outcome_yes === 0 || s.outcome_yes === 1) {
      const tk = String(s.ticker).toUpperCase();
      const prev = resolvedSnapByTicker.get(tk);
      if (!prev || (Date.parse(s.captured_at) || 0) >= (Date.parse(prev.captured_at) || 0)) {
        resolvedSnapByTicker.set(tk, s);
      }
    }
  }

  // Sort chronologically first so entry always precedes exit
  const sortedTrades = [...trades].sort((a, b) => {
    const ta = Date.parse(String(a.created_at || "")) || 0;
    const tb = Date.parse(String(b.created_at || "")) || 0;
    if (ta !== tb) return ta - tb;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const entryByTicker = new Map<string, TradeRecord>();
  const tradedTickers = new Set<string>();
  const autonomousSamples: AutonomousCalibrationSample[] = [];
  let excludedManualTrades = 0;
  let excludedNonLiveTrades = 0;
  let excludedMissingProbTrades = 0;

  for (const t of sortedTrades) {
    if (!t || !t.ticker) continue;
    if (targetMode !== "all" && t.mode && String(t.mode).toLowerCase() !== targetMode) {
      excludedNonLiveTrades++;
      continue;
    }
    const tk = String(t.ticker).toUpperCase();
    const rawSide = String(t.side || "").toLowerCase().trim();
    const isClose = isClosedTradeSide(t.side);
    const isEntry = !isClose && (rawSide === "yes" || rawSide === "no");

    if (isEntry) {
      if (isManualOrSyncedReason(t.reason)) {
        excludedManualTrades++;
        entryByTicker.delete(tk);
        continue;
      }
      entryByTicker.set(tk, t);
      tradedTickers.add(tk);
      continue;
    }

    if (!isClose) continue;
    if (isManualOrSyncedReason(t.reason)) {
      const hadAutoEntry = entryByTicker.has(tk);
      if (!hadAutoEntry) {
        excludedManualTrades++;
        continue;
      }
    }

    const entry = entryByTicker.get(tk);
    if (!entry) {
      // Closed row with no autonomous entry in memory (e.g. orphan manual/synced fill)
      excludedManualTrades++;
      continue;
    }

    const linkedSnap =
      (entry.ml_snapshot_id != null ? snapById.get(Number(entry.ml_snapshot_id)) : undefined) ||
      resolvedSnapByTicker.get(tk);

    const rawProbYesFromEntry =
      entry.predicted_prob_yes != null && Number.isFinite(Number(entry.predicted_prob_yes))
        ? Number(entry.predicted_prob_yes)
        : null;
    const rawProbYesFromSnap =
      linkedSnap?.model_probs && typeof linkedSnap.model_probs === "object"
        ? Number(
            linkedSnap.model_probs.ensemble ??
              linkedSnap.model_probs.gbm_classic ??
              Object.values(linkedSnap.model_probs).find((v) => Number.isFinite(Number(v))) ??
              NaN
          )
        : NaN;
    const rawProbYes =
      rawProbYesFromEntry !== null
        ? rawProbYesFromEntry
        : Number.isFinite(rawProbYesFromSnap) && rawProbYesFromSnap > 0 && rawProbYesFromSnap < 1
        ? rawProbYesFromSnap
        : null;

    if (rawProbYes === null) {
      excludedMissingProbTrades++;
      entryByTicker.delete(tk);
      continue;
    }

    const entrySide: "yes" | "no" = String(entry.side || "").toLowerCase() === "no" ? "no" : "yes";
    const entryCents = Math.max(1, Math.min(99, Number(entry.price_cents || 50)));
    const contracts = Math.max(1, Math.trunc(Number(entry.contracts || 1)));
    const realizedPnlUsd = extractTradePnlUsd(t);
    const reasonUp = String(t.reason || "").toUpperCase();

    let outcomeYes: 0 | 1;
    if (linkedSnap && (linkedSnap.outcome_yes === 0 || linkedSnap.outcome_yes === 1)) {
      outcomeYes = linkedSnap.outcome_yes;
    } else {
      const won =
        reasonUp.includes("GANADA") || reasonUp.includes("SETTLE WIN")
          ? true
          : reasonUp.includes("PERDIDA") || reasonUp.includes("SETTLE LOSS")
          ? false
          : realizedPnlUsd > 0;
      outcomeYes = entrySide === "yes" ? (won ? 1 : 0) : won ? 0 : 1;
    }

    const execution = inferExecutionKind(entry.reason);
    const estFeeCentsPerCt =
      execution === "Maker" ? kalshiMakerFeeCents(entryCents) : kalshiTakerFeeCents(entryCents);
    const feeUsd =
      t.fee_usd != null && Number.isFinite(Number(t.fee_usd))
        ? Math.max(0, Number(t.fee_usd))
        : roundTo((estFeeCentsPerCt * contracts) / 100, 4);
    const feeCentsPerCt = (feeUsd * 100) / contracts;

    const pRawYes = clampProb(rawProbYes);
    const pSideRaw = entrySide === "yes" ? pRawYes : 1 - pRawYes;
    const estEdgeCents = roundTo(pSideRaw * 100 - entryCents - feeCentsPerCt, 2);

    const timeRemainingSec =
      linkedSnap?.seconds_left != null && Number.isFinite(Number(linkedSnap.seconds_left))
        ? Math.max(0, Math.round(Number(linkedSnap.seconds_left)))
        : parseEntryTimeRemainingSecFromReason(entry.reason);

    const bookProbYes = clampProb(
      linkedSnap?.yes_mid_prob != null && Number.isFinite(Number(linkedSnap.yes_mid_prob))
        ? Number(linkedSnap.yes_mid_prob)
        : entrySide === "yes"
        ? entryCents / 100
        : 1 - entryCents / 100
    );

    const tsMs = Date.parse(String(entry.created_at || t.created_at || "")) || Date.now();
    autonomousSamples.push({
      id: `trade_${entry.id}_${t.id}`,
      source: "autonomous_trade",
      tsMs,
      ticker: tk,
      seriesTicker: inferSeriesFromTicker(tk),
      side: entrySide,
      entryCents,
      contracts,
      rawProbYes: pRawYes,
      bookProbYes,
      outcomeYes,
      execution,
      timeRemainingSec,
      estEdgeCents,
      feeUsd,
      realizedPnlUsd,
    });
    entryByTicker.delete(tk);
  }

  const mlBackfillSamples: AutonomousCalibrationSample[] = [];
  if (opts.includeMlBackfillAux) {
    for (const s of resolvedSnapByTicker.values()) {
      const tk = String(s.ticker).toUpperCase();
      if (tradedTickers.has(tk)) continue;
      if (s.outcome_yes !== 0 && s.outcome_yes !== 1) continue;
      const pRaw = Number(
        s.model_probs?.ensemble ??
          s.model_probs?.gbm_classic ??
          (s.fair_yes_cents != null ? s.fair_yes_cents / 100 : NaN)
      );
      if (!Number.isFinite(pRaw) || pRaw <= 0 || pRaw >= 1) continue;
      const yesAsk = s.yes_ask != null && Number.isFinite(Number(s.yes_ask)) ? Number(s.yes_ask) : null;
      const noAsk = s.no_ask != null && Number.isFinite(Number(s.no_ask)) ? Number(s.no_ask) : null;
      if (yesAsk === null && noAsk === null) continue;
      const side: "yes" | "no" = pRaw >= (s.yes_mid_prob ?? 0.5) ? "yes" : "no";
      const entryCents = Math.max(1, Math.min(99, side === "yes" ? (yesAsk ?? 50) : (noAsk ?? 50)));
      const feeCents = kalshiMakerFeeCents(entryCents);
      const pSide = side === "yes" ? pRaw : 1 - pRaw;
      const won = side === "yes" ? s.outcome_yes === 1 : s.outcome_yes === 0;
      const realizedPnlUsd = roundTo(((won ? 100 : 0) - entryCents - feeCents) / 100, 4);
      const tsMs = Date.parse(String(s.captured_at || "")) || Date.now();
      mlBackfillSamples.push({
        id: `ml_${s.id}`,
        source: "ml_backfill",
        tsMs,
        ticker: tk,
        seriesTicker: String(s.series_ticker || inferSeriesFromTicker(tk)).toUpperCase(),
        side,
        entryCents,
        contracts: 1,
        rawProbYes: clampProb(pRaw),
        bookProbYes: clampProb(s.yes_mid_prob ?? entryCents / 100),
        outcomeYes: s.outcome_yes,
        execution: "Maker",
        timeRemainingSec:
          s.seconds_left != null && Number.isFinite(Number(s.seconds_left))
            ? Math.max(0, Math.round(Number(s.seconds_left)))
            : null,
        estEdgeCents: roundTo(pSide * 100 - entryCents - feeCents, 2),
        feeUsd: roundTo(feeCents / 100, 4),
        realizedPnlUsd,
      });
    }
  }

  const combinedSamples = [...autonomousSamples, ...mlBackfillSamples].sort((a, b) => {
    if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
    return a.ticker.localeCompare(b.ticker);
  });

  return {
    autonomousSamples: autonomousSamples.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.ticker.localeCompare(b.ticker))),
    mlBackfillSamples: mlBackfillSamples.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.ticker.localeCompare(b.ticker))),
    combinedSamples,
    excludedManualTrades,
    excludedNonLiveTrades,
    excludedMissingProbTrades,
  };
}

export function bucketPriceLabel(entryCents: number): string {
  if (entryCents < 42) return "<42¢";
  if (entryCents <= 55) return "42¢–55¢";
  if (entryCents <= 66) return "56¢–66¢";
  return ">66¢";
}

export function bucketEdgeLabel(edgeCents: number): string {
  if (edgeCents < 7) return "<7¢";
  if (edgeCents <= 10) return "7¢–10¢";
  return ">10¢";
}

export function bucketTimeRemainingLabel(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return "N/D";
  if (sec > 600) return ">10m";
  if (sec >= 300) return "5m–10m";
  if (sec >= 120) return "2m–5m";
  return "<2m";
}

function getBucketKeyForDimension(s: AutonomousCalibrationSample, dim: MarginalDimension): string {
  switch (dim) {
    case "price":
      return bucketPriceLabel(s.entryCents);
    case "edge":
      return bucketEdgeLabel(s.estEdgeCents);
    case "asset":
      return s.seriesTicker || inferSeriesFromTicker(s.ticker);
    case "execution":
      return s.execution;
    case "time_remaining":
      return bucketTimeRemainingLabel(s.timeRemainingSec);
  }
}

const DIMENSION_BUCKET_ORDER: Record<MarginalDimension, string[]> = {
  price: ["<42¢", "42¢–55¢", "56¢–66¢", ">66¢"],
  edge: ["<7¢", "7¢–10¢", ">10¢"],
  asset: ["KXBTC15M", "KXETH15M"],
  execution: ["Maker", "Taker"],
  time_remaining: [">10m", "5m–10m", "2m–5m", "<2m"],
};

export interface EvaluatedSampleRow {
  sample: AutonomousCalibrationSample;
  calibratedProbYes: number;
  evEstCents: number;
  evRealCents: number;
  won: boolean;
}

export function evaluateGateDecision(params: {
  n: number;
  evGapAbsCents: number;
  pf: number | null;
  forwardAvailable: boolean;
  forwardPassed: boolean | null;
  criteria?: PreregisteredGateCriteria;
}): { status: GateDecision; reasonEs: string } {
  const c = params.criteria ?? PLATT_PREREGISTERED_GATE;
  if (params.n < c.min_bucket_n) {
    return {
      status: "EN OBSERVACIÓN",
      reasonEs: `Muestra ${params.n}/${c.min_bucket_n} (${classifySampleAdequacy(params.n)}).`,
    };
  }
  const pfVal = params.pf ?? 0;
  const evOk = params.evGapAbsCents < c.max_holdout_ev_gap_cents;
  const pfOk = pfVal >= c.min_holdout_pf;

  if (!evOk || !pfOk) {
    const fails: string[] = [];
    if (!evOk) fails.push(`|ΔEV| ${params.evGapAbsCents.toFixed(2)}¢ ≥ ${c.max_holdout_ev_gap_cents.toFixed(1)}¢`);
    if (!pfOk) fails.push(`PF ${pfVal.toFixed(2)} < ${c.min_holdout_pf.toFixed(2)}`);
    return {
      status: "DESCARTADA",
      reasonEs: `No supera gate fijo con n=${params.n}: ${fails.join(" · ")}.`,
    };
  }

  if (c.require_second_forward_window) {
    if (!params.forwardAvailable || params.forwardPassed === null) {
      return {
        status: "EN OBSERVACIÓN",
        reasonEs: `Cumple holdout (|ΔEV| ${params.evGapAbsCents.toFixed(2)}¢, PF ${pfVal.toFixed(2)}, n=${params.n}); falta 2ª ventana forward independiente.`,
      };
    }
    if (!params.forwardPassed) {
      return {
        status: "DESCARTADA",
        reasonEs: `Cumplió holdout pero NO se sostuvo en la 2ª ventana forward independiente.`,
      };
    }
  }

  return {
    status: "APROBADA",
    reasonEs: `Cumple gate fijo: |ΔEV| ${params.evGapAbsCents.toFixed(2)}¢ < ${c.max_holdout_ev_gap_cents.toFixed(1)}¢, PF ${pfVal.toFixed(2)} ≥ ${c.min_holdout_pf.toFixed(2)}, n=${params.n}, confirmado en forward.`,
  };
}

function buildEvaluatedRows(
  samples: ReadonlyArray<AutonomousCalibrationSample>,
  platt: PlattCalibrator | null
): EvaluatedSampleRow[] {
  return samples.map((s) => {
    const calYes = platt ? applyPlattCalibrator(platt, s.rawProbYes) : s.rawProbYes;
    const pSide = s.side === "yes" ? calYes : 1 - calYes;
    const feeCentsPerCt = (s.feeUsd * 100) / Math.max(1, s.contracts);
    const evEstCents = pSide * 100 - s.entryCents - feeCentsPerCt;
    const evRealCents = (s.realizedPnlUsd * 100) / Math.max(1, s.contracts);
    const won = s.realizedPnlUsd > 0;
    return { sample: s, calibratedProbYes: calYes, evEstCents, evRealCents, won };
  });
}

function summarizeEvaluatedRows(
  rows: ReadonlyArray<EvaluatedSampleRow>,
  bootstrapIterations = 400,
  seed = 20261222
) {
  const n = rows.length;
  if (n === 0) {
    return {
      n: 0,
      wins: 0,
      losses: 0,
      sampleLabel: "INSUFICIENTE" as SampleAdequacyLabel,
      wrPct: 0,
      wrCi95: { low: 0, high: 0 },
      pf: null as number | null,
      pfCi95: null as ConfidenceInterval | null,
      evEstCents: 0,
      evRealCents: 0,
      evGapAbsCents: 0,
      evGapCi95: { low: 0, high: 0 },
      feesUsd: 0,
      netPnlUsd: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let sumEst = 0;
  let sumReal = 0;
  let feesUsd = 0;
  let netPnlUsd = 0;
  const pnls: number[] = [];
  const bootItems: Array<{ pnlUsd: number; evEstCents: number; evRealCents: number }> = [];

  for (const r of rows) {
    if (r.won) wins++;
    else losses++;
    sumEst += r.evEstCents;
    sumReal += r.evRealCents;
    feesUsd += r.sample.feeUsd;
    netPnlUsd += r.sample.realizedPnlUsd;
    pnls.push(r.sample.realizedPnlUsd);
    bootItems.push({ pnlUsd: r.sample.realizedPnlUsd, evEstCents: r.evEstCents, evRealCents: r.evRealCents });
  }

  const evEstCents = sumEst / n;
  const evRealCents = sumReal / n;
  const evGapAbsCents = Math.abs(evEstCents - evRealCents);
  const pfRaw = computeProfitFactorFromPnl(pnls);
  const { pfCi95, evGapCi95 } = computeBootstrapCi95PfAndEvGap(bootItems, {
    iterations: bootstrapIterations,
    seed,
  });

  return {
    n,
    wins,
    losses,
    sampleLabel: classifySampleAdequacy(n),
    wrPct: roundTo((wins / n) * 100, 1),
    wrCi95: computeWilsonCi95Pct(wins, n),
    pf: pfRaw === null ? null : roundTo(pfRaw, 2),
    pfCi95,
    evEstCents: roundTo(evEstCents, 2),
    evRealCents: roundTo(evRealCents, 2),
    evGapAbsCents: roundTo(evGapAbsCents, 2),
    evGapCi95,
    feesUsd: roundTo(feesUsd, 2),
    netPnlUsd: roundTo(netPnlUsd, 2),
  };
}

/**
 * Builds the full Out-of-Sample Platt Scaling (2-param only) report with strict
 * chronological 70/30 split, optional independent 2nd forward window, 1D marginal
 * buckets, Wilson/Bootstrap 95% CIs, sample adequacy flags, and fixed gate evaluation.
 */
export function buildPlattOutOfSampleReport(
  extraction: PlattDatasetExtractionResult,
  opts: {
    trainRatio?: number;
    forwardSamples?: ReadonlyArray<AutonomousCalibrationSample>;
    bootstrapIterations?: number;
    seed?: number;
    nowIso?: string;
  } = {}
): PlattOutOfSampleReport {
  const clean = [...extraction.combinedSamples].sort((a, b) =>
    a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.ticker.localeCompare(b.ticker)
  );
  const forwardClean = (opts.forwardSamples ?? [])
    .filter((s) => s && Number.isFinite(s.tsMs))
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.ticker.localeCompare(b.ticker)));

  const emptyBuckets: Record<MarginalDimension, MarginalBucketMetrics[]> = {
    price: [],
    edge: [],
    asset: [],
    execution: [],
    time_remaining: [],
  };

  if (clean.length < 16) {
    return {
      method: "platt_2param_only",
      generated_at: opts.nowIso ?? new Date().toISOString(),
      gate_criteria: PLATT_PREREGISTERED_GATE,
      status: "insufficient_data",
      sample_summary: {
        total_autonomous_trades: extraction.autonomousSamples.length,
        total_ml_backfill_aux: extraction.mlBackfillSamples.length,
        total_combined: clean.length,
        excluded_manual_synced: extraction.excludedManualTrades,
        excluded_non_live: extraction.excludedNonLiveTrades,
        excluded_missing_prob: extraction.excludedMissingProbTrades,
        train_n: 0,
        holdout_n: 0,
        forward_n: forwardClean.length,
        train_max_ts: null,
        holdout_min_ts: null,
        holdout_max_ts: null,
        forward_min_ts: forwardClean.length ? new Date(forwardClean[0].tsMs).toISOString() : null,
        chronological_split_ok: true,
      },
      platt: null,
      holdout_metrics: {
        uncalibrated_brier: null,
        platt_brier: null,
        book_brier: null,
        ev_est_cents: null,
        ev_real_cents: null,
        ev_gap_abs_cents: null,
        ev_gap_ci95_cents: null,
        wr_pct: null,
        wr_ci95_pct: null,
        pf: null,
        pf_ci95: null,
        fees_usd: 0,
        net_pnl_usd: 0,
        sample_label: classifySampleAdequacy(clean.length),
        gate_status: "EN OBSERVACIÓN",
        gate_reason_es: `Muestra insuficiente (${clean.length}/16 mín. para ajuste Platt 70/30; 50 en holdout para gate).`,
      },
      forward_metrics: {
        available: forwardClean.length > 0,
        n: forwardClean.length,
        sample_label: classifySampleAdequacy(forwardClean.length),
        ev_gap_abs_cents: null,
        pf: null,
        wr_pct: null,
        net_pnl_usd: 0,
        passed: null,
      },
      marginal_buckets: emptyBuckets,
    };
  }

  const ratio = Math.max(0.5, Math.min(0.85, Number(opts.trainRatio ?? 0.7)));
  const splitIdx = Math.max(8, Math.min(clean.length - 4, Math.floor(clean.length * ratio)));
  const train = clean.slice(0, splitIdx);
  const holdout = clean.slice(splitIdx);
  const chronologicalSplitOk = train[train.length - 1].tsMs <= holdout[0].tsMs;

  const trainCalSamples: CalibrationSample[] = train.map((s) => ({
    tsMs: s.tsMs,
    rawProbYes: s.rawProbYes,
    bookProbYes: s.bookProbYes,
    outcomeYes: s.outcomeYes,
    side: s.side,
    entryCents: s.entryCents,
    contracts: s.contracts,
    feeUsd: s.feeUsd,
    realizedPnlUsd: s.realizedPnlUsd,
  }));

  // 2-parameter Platt scaling ONLY (never isotonic!)
  const platt = fitPlattCalibrator(trainCalSamples);

  const holdoutRows = buildEvaluatedRows(holdout, platt);
  const forwardRows = buildEvaluatedRows(forwardClean, platt);

  const holdoutOutcomes = holdout.map((s) => s.outcomeYes);
  const uncalibratedBrier = roundTo(
    computeBrierScore(
      holdout.map((s) => s.rawProbYes),
      holdoutOutcomes
    ),
    5
  );
  const plattBrier = roundTo(
    computeBrierScore(
      holdoutRows.map((r) => r.calibratedProbYes),
      holdoutOutcomes
    ),
    5
  );
  const bookBrier = roundTo(
    computeBrierScore(
      holdout.map((s) => s.bookProbYes),
      holdoutOutcomes
    ),
    5
  );

  const bootIters = opts.bootstrapIterations ?? 400;
  const seed = opts.seed ?? 20261222;
  const holdoutAgg = summarizeEvaluatedRows(holdoutRows, bootIters, seed);
  const forwardAgg = summarizeEvaluatedRows(forwardRows, bootIters, seed + 17);
  const forwardAvailable = forwardRows.length > 0;
  const forwardPassed =
    forwardAvailable && forwardAgg.n >= 10
      ? forwardAgg.evGapAbsCents < PLATT_PREREGISTERED_GATE.max_holdout_ev_gap_cents &&
        (forwardAgg.pf ?? 0) >= PLATT_PREREGISTERED_GATE.min_holdout_pf
      : null;

  const globalGate = evaluateGateDecision({
    n: holdoutAgg.n,
    evGapAbsCents: holdoutAgg.evGapAbsCents,
    pf: holdoutAgg.pf,
    forwardAvailable,
    forwardPassed,
  });

  // 1D Marginal Buckets ONLY (zero 5x5 crosses)
  const dims: MarginalDimension[] = ["price", "edge", "asset", "execution", "time_remaining"];
  const marginalBuckets: Record<MarginalDimension, MarginalBucketMetrics[]> = {
    price: [],
    edge: [],
    asset: [],
    execution: [],
    time_remaining: [],
  };

  for (const dim of dims) {
    const groups = new Map<string, EvaluatedSampleRow[]>();
    const fwdGroups = new Map<string, EvaluatedSampleRow[]>();
    for (const k of DIMENSION_BUCKET_ORDER[dim]) groups.set(k, []);
    for (const r of holdoutRows) {
      const k = getBucketKeyForDimension(r.sample, dim);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
    for (const r of forwardRows) {
      const k = getBucketKeyForDimension(r.sample, dim);
      if (!fwdGroups.has(k)) fwdGroups.set(k, []);
      fwdGroups.get(k)!.push(r);
    }

    let dimIdx = 0;
    for (const [bucketName, bRows] of groups.entries()) {
      dimIdx++;
      if (bRows.length === 0 && !DIMENSION_BUCKET_ORDER[dim].includes(bucketName)) continue;
      const bAgg = summarizeEvaluatedRows(bRows, Math.min(300, bootIters), seed + dimIdx * 31);
      const fRows = fwdGroups.get(bucketName) || [];
      const fAgg = fRows.length > 0 ? summarizeEvaluatedRows(fRows, 200, seed + dimIdx * 53) : null;
      const bFwdPassed =
        fAgg && fAgg.n >= 10
          ? fAgg.evGapAbsCents < PLATT_PREREGISTERED_GATE.max_holdout_ev_gap_cents &&
            (fAgg.pf ?? 0) >= PLATT_PREREGISTERED_GATE.min_holdout_pf
          : null;
      const bGate = evaluateGateDecision({
        n: bAgg.n,
        evGapAbsCents: bAgg.evGapAbsCents,
        pf: bAgg.pf,
        forwardAvailable: Boolean(fAgg && fAgg.n >= 10),
        forwardPassed: bFwdPassed,
      });

      marginalBuckets[dim].push({
        dimension: dim,
        bucket: bucketName,
        n: bAgg.n,
        wins: bAgg.wins,
        losses: bAgg.losses,
        sample_label: bAgg.sampleLabel,
        wr_pct: bAgg.wrPct,
        wr_ci95_pct: bAgg.wrCi95,
        pf: bAgg.pf,
        pf_ci95: bAgg.pfCi95,
        ev_est_cents: bAgg.evEstCents,
        ev_real_cents: bAgg.evRealCents,
        ev_gap_abs_cents: bAgg.evGapAbsCents,
        ev_gap_ci95_cents: bAgg.evGapCi95,
        fees_usd: bAgg.feesUsd,
        net_pnl_usd: bAgg.netPnlUsd,
        forward_n: fAgg ? fAgg.n : null,
        forward_pf: fAgg ? fAgg.pf : null,
        forward_ev_gap_abs_cents: fAgg ? fAgg.evGapAbsCents : null,
        forward_passed: bFwdPassed,
        gate_status: bGate.status,
        gate_reason_es: bGate.reasonEs,
      });
    }
  }

  return {
    method: "platt_2param_only",
    generated_at: opts.nowIso ?? new Date().toISOString(),
    gate_criteria: PLATT_PREREGISTERED_GATE,
    status: "ready",
    sample_summary: {
      total_autonomous_trades: extraction.autonomousSamples.length,
      total_ml_backfill_aux: extraction.mlBackfillSamples.length,
      total_combined: clean.length,
      excluded_manual_synced: extraction.excludedManualTrades,
      excluded_non_live: extraction.excludedNonLiveTrades,
      excluded_missing_prob: extraction.excludedMissingProbTrades,
      train_n: train.length,
      holdout_n: holdout.length,
      forward_n: forwardClean.length,
      train_max_ts: new Date(train[train.length - 1].tsMs).toISOString(),
      holdout_min_ts: new Date(holdout[0].tsMs).toISOString(),
      holdout_max_ts: new Date(holdout[holdout.length - 1].tsMs).toISOString(),
      forward_min_ts: forwardClean.length ? new Date(forwardClean[0].tsMs).toISOString() : null,
      chronological_split_ok: chronologicalSplitOk,
    },
    platt,
    holdout_metrics: {
      uncalibrated_brier: uncalibratedBrier,
      platt_brier: plattBrier,
      book_brier: bookBrier,
      ev_est_cents: holdoutAgg.evEstCents,
      ev_real_cents: holdoutAgg.evRealCents,
      ev_gap_abs_cents: holdoutAgg.evGapAbsCents,
      ev_gap_ci95_cents: holdoutAgg.evGapCi95,
      wr_pct: holdoutAgg.wrPct,
      wr_ci95_pct: holdoutAgg.wrCi95,
      pf: holdoutAgg.pf,
      pf_ci95: holdoutAgg.pfCi95,
      fees_usd: holdoutAgg.feesUsd,
      net_pnl_usd: holdoutAgg.netPnlUsd,
      sample_label: holdoutAgg.sampleLabel,
      gate_status: globalGate.status,
      gate_reason_es: globalGate.reasonEs,
    },
    forward_metrics: {
      available: forwardAvailable,
      n: forwardAgg.n,
      sample_label: forwardAgg.sampleLabel,
      ev_gap_abs_cents: forwardAvailable ? forwardAgg.evGapAbsCents : null,
      pf: forwardAvailable ? forwardAgg.pf : null,
      wr_pct: forwardAvailable ? forwardAgg.wrPct : null,
      net_pnl_usd: forwardAgg.netPnlUsd,
      passed: forwardPassed,
    },
    marginal_buckets: marginalBuckets,
  };
}
