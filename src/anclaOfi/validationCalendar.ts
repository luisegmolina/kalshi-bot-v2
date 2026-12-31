/**
 * 28-Day Validation Calendar with Mandatory Day-10 Early-Rejection Checkpoint
 * (7 days tuning + 21 days frozen parameters).
 *
 * STRICT GOVERNANCE RULES:
 * - Day 1 starts when Fase 2 launches after Fase 1 BRTI_REAL validation.
 * - Days 1–7: Tuning phase ("AJUSTE_DIAS_1_7").
 * - Days 8–28: Frozen phase ("CONGELADO_DIAS_8_28") with SHA-256 parameter lock.
 * - Day 10 Checkpoint: STRICTLY FOR EARLY REVIEW / REJECTION ONLY.
 *   `live_approval_allowed` is HARD-CODED `false` at Day 10.
 *   If Total Halt triggered, Max DD >= 10%, or structural failures occur -> REJECT_AND_SHUTDOWN.
 *   If healthy -> CONTINUE_EXPAND_DISK_5GB (expand /var/data to 5 GB and continue to Day 28).
 * - Final Day-28 Live Approval Gate requires ALL criteria simultaneously:
 *   1. BRTI_REAL active (>= 95% coverage, approval_eligible=true)
 *   2. >= 300 independent clean executions in the 21-day frozen window
 *   3. Daily PnL 95% confidence interval lower bound > 0
 *   4. Max Drawdown < 10%
 *   5. Zero Total Halt triggers
 *   6. Frozen parameter SHA-256 intact throughout Days 8–28
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { PaperSimMetrics } from "./paperSimulator.js";
import type { AnclaFase2StrategyParams } from "./quantModels.js";
import type { IndexMode } from "./recorderTypes.js";

export type CalendarPhase =
  | "AJUSTE_DIAS_1_7"
  | "CONGELADO_DIAS_8_28"
  | "COMPLETADO_DIA_28";

export interface ValidationCalendarState {
  schema_version: "ancla_fase2_calendar_v1";
  day1_start_ms: number;
  day1_start_iso: string;
  tuning_end_ms: number;
  day10_checkpoint_ms: number;
  day28_completion_ms: number;
  frozen_config_sha256: string | null;
  frozen_at_ms: number | null;
  frozen_config_violations: number;
  day10_checkpoint_evaluated: boolean;
  day10_verdict: "PENDING" | "CONTINUE_EXPAND_DISK_5GB" | "REJECT_AND_SHUTDOWN";
}

export interface DailyCi95Result {
  daysCount: number;
  meanDailyPnlUsd: number | null;
  stdDailyPnlUsd: number | null;
  ci95LowUsd: number | null;
  ci95HighUsd: number | null;
  passesPositiveLowerBound: boolean;
}

export interface Day10CheckpointReport {
  checkpointDay: 10;
  currentDayNumber: number;
  reached: boolean;
  /** HARD-CODED FALSE: Day 10 can NEVER approve real money. */
  liveApprovalAllowed: false;
  verdict: "PENDING" | "CONTINUE_EXPAND_DISK_5GB" | "REJECT_AND_SHUTDOWN";
  structuralFailures: string[];
  recommendedAction: string;
  health: {
    brtiRealCoveragePct: number;
    brtiAvgLatencyMs: number | null;
    brtiTicksTotal: number;
    recorderRssPeakMb: number;
    combinedRssPeakMb: number;
    diskAvailMb: number | null;
    diskProjectedMbPerDay: number | null;
    diskGuardTriggered: boolean;
    dataGapsTotal: number;
    nonCriticalDataGapsTotal?: number;
    discardedRestIndexTicks?: number;
    fillRatePct: number;
    brierScore: number | null;
    realizedNetPnlUsd: number;
    maxDrawdownPct: number;
    totalHaltTriggered: boolean;
  };
}

export interface Day28ApprovalGateReport {
  completed28Days: boolean;
  approvedForLive: boolean;
  verdict: "IN_PROGRESS" | "APPROVED_FOR_LIVE_CANDIDATE" | "REJECTED_STAY_PAPER";
  criteria: {
    brtiRealConfirmed: boolean;
    min300IndependentExecutions: boolean;
    dailyCi95Positive: boolean;
    maxDrawdownUnder10Pct: boolean;
    zeroTotalHalt: boolean;
    frozenConfigIntact: boolean;
  };
  dailyCi95: DailyCi95Result;
  missingRequirements: string[];
}

export interface Fase2EvaluationReport {
  generatedAtIso: string;
  calendar: ValidationCalendarState;
  currentDayNumber: number;
  currentPhase: CalendarPhase;
  indexMode: IndexMode;
  approvalEligible: boolean;
  day10Checkpoint: Day10CheckpointReport;
  day28ApprovalGate: Day28ApprovalGateReport;
  paperMetrics: PaperSimMetrics;
}

const MS_PER_DAY = 86_400_000;

export function hashStrategyParams(params: AnclaFase2StrategyParams): string {
  const keys = Object.keys(params).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of keys) {
    canonical[k] = params[k as keyof AnclaFase2StrategyParams];
  }
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
}

/**
 * Computes two-sided 95% confidence interval on daily realized PnL using
 * conservative Student-t critical values (exact lookup for small n, 1.96 for n >= 60).
 */
export function computeDailyPnlCi95(dailyPnls: number[]): DailyCi95Result {
  const n = dailyPnls.length;
  if (n < 2) {
    return {
      daysCount: n,
      meanDailyPnlUsd: n === 1 ? Number(dailyPnls[0].toFixed(4)) : null,
      stdDailyPnlUsd: null,
      ci95LowUsd: null,
      ci95HighUsd: null,
      passesPositiveLowerBound: false,
    };
  }

  const mean = dailyPnls.reduce((a, b) => a + b, 0) / n;
  const variance =
    dailyPnls.reduce((acc, x) => acc + (x - mean) * (x - mean), 0) / (n - 1);
  const std = Math.sqrt(variance);
  const se = std / Math.sqrt(n);

  // Two-sided 95% Student-t critical values by df = n - 1
  const df = n - 1;
  const tCritTable: Array<[number, number]> = [
    [1, 12.706],
    [2, 4.303],
    [3, 3.182],
    [4, 2.776],
    [5, 2.571],
    [6, 2.447],
    [7, 2.365],
    [8, 2.306],
    [9, 2.262],
    [10, 2.228],
    [12, 2.179],
    [15, 2.131],
    [20, 2.086],
    [25, 2.06],
    [30, 2.042],
    [60, 2.0],
  ];
  let tCrit = 1.96;
  for (const [d, tc] of tCritTable) {
    if (df <= d) {
      tCrit = tc;
      break;
    }
  }

  const low = mean - tCrit * se;
  const high = mean + tCrit * se;

  return {
    daysCount: n,
    meanDailyPnlUsd: Number(mean.toFixed(4)),
    stdDailyPnlUsd: Number(std.toFixed(4)),
    ci95LowUsd: Number(low.toFixed(4)),
    ci95HighUsd: Number(high.toFixed(4)),
    passesPositiveLowerBound: n >= 14 && low > 0,
  };
}

export function loadOrInitCalendar(
  dataDir: string,
  params: AnclaFase2StrategyParams,
  nowMs = Date.now()
): ValidationCalendarState {
  const resolved = path.resolve(dataDir);
  fs.mkdirSync(resolved, { recursive: true });
  const calPath = path.join(resolved, "ancla-fase2-calendar.json");

  let state: ValidationCalendarState | null = null;
  if (fs.existsSync(calPath)) {
    try {
      state = JSON.parse(fs.readFileSync(calPath, "utf8")) as ValidationCalendarState;
    } catch {
      state = null;
    }
  }

  if (!state) {
    state = {
      schema_version: "ancla_fase2_calendar_v1",
      day1_start_ms: nowMs,
      day1_start_iso: new Date(nowMs).toISOString(),
      tuning_end_ms: nowMs + 7 * MS_PER_DAY,
      day10_checkpoint_ms: nowMs + 9 * MS_PER_DAY, // Start of Day 10 (after 9 full days)
      day28_completion_ms: nowMs + 28 * MS_PER_DAY,
      frozen_config_sha256: null,
      frozen_at_ms: null,
      frozen_config_violations: 0,
      day10_checkpoint_evaluated: false,
      day10_verdict: "PENDING",
    };
  }

  const currentHash = hashStrategyParams(params);
  // Lock config SHA-256 as soon as Day 8 (frozen period) begins
  if (nowMs >= state.tuning_end_ms) {
    if (!state.frozen_config_sha256) {
      state.frozen_config_sha256 = currentHash;
      state.frozen_at_ms = nowMs;
    } else if (state.frozen_config_sha256 !== currentHash) {
      state.frozen_config_violations += 1;
    }
  }

  const tmp = `${calPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, calPath);
  return state;
}

export function evaluateFase2Validation(input: {
  calendar: ValidationCalendarState;
  nowMs: number;
  indexMode: IndexMode;
  approvalEligible: boolean;
  brtiRealTicks: number;
  totalIndexTicks: number;
  brtiAvgLatencyMs: number | null;
  recorderRssPeakMb: number;
  combinedRssPeakMb: number;
  diskAvailMb: number | null;
  diskProjectedMbPerDay: number | null;
  diskGuardTriggered: boolean;
  dataGapsTotal: number;
  nonCriticalDataGapsTotal?: number;
  discardedRestIndexTicks?: number;
  paperMetrics: PaperSimMetrics;
}): Fase2EvaluationReport {
  const { calendar, nowMs, paperMetrics } = input;
  const elapsedDays = Math.max(0, (nowMs - calendar.day1_start_ms) / MS_PER_DAY);
  const currentDayNumber = Math.floor(elapsedDays) + 1;

  let currentPhase: CalendarPhase = "AJUSTE_DIAS_1_7";
  if (nowMs >= calendar.day28_completion_ms) {
    currentPhase = "COMPLETADO_DIA_28";
  } else if (nowMs >= calendar.tuning_end_ms) {
    currentPhase = "CONGELADO_DIAS_8_28";
  }

  const brtiRealCoveragePct =
    input.totalIndexTicks > 0
      ? Number(((input.brtiRealTicks / input.totalIndexTicks) * 100).toFixed(2))
      : input.indexMode === "BRTI_REAL"
        ? 100
        : 0;

  // --- Mandatory Day 10 Checkpoint (EARLY REJECTION ONLY — NEVER APPROVES LIVE) ---
  const day10Reached = currentDayNumber >= 10;
  const structuralFailures: string[] = [];

  if (paperMetrics.totalHaltTriggered) {
    structuralFailures.push(
      `TOTAL_HALT triggered (${paperMetrics.totalHaltReason ?? "Max DD >= 10%"})`
    );
  }
  if (paperMetrics.maxDrawdownPct >= 10) {
    structuralFailures.push(
      `Max Drawdown ${paperMetrics.maxDrawdownPct}% >= 10.0% hard cap`
    );
  }
  if (input.diskGuardTriggered) {
    structuralFailures.push(
      "Disk guard (< 120 MB free) triggered shutdown — disk capacity exhausted"
    );
  }
  if (day10Reached && brtiRealCoveragePct < 90) {
    structuralFailures.push(
      `BRTI_REAL coverage ${brtiRealCoveragePct}% < 90% minimum reliability`
    );
  }
  if (calendar.frozen_config_violations > 0) {
    structuralFailures.push(
      `Frozen parameter lock violated (${calendar.frozen_config_violations}x) after Day 7`
    );
  }

  let day10Verdict: Day10CheckpointReport["verdict"] = "PENDING";
  let day10Action =
    "Continúa recolección y simulación PAPER hasta alcanzar el Checkpoint del Día 10 (PROHIBIDO aprobar dinero real antes del Día 28).";

  if (structuralFailures.length > 0) {
    day10Verdict = "REJECT_AND_SHUTDOWN";
    day10Action =
      "RECHAZAR Y APAGAR: se detectó parada total, Max DD >= 10% o fallo estructural grave.";
  } else if (day10Reached) {
    day10Verdict = "CONTINUE_EXPAND_DISK_5GB";
    day10Action =
      "Checkpoint Día 10 superado SIN fallos estructurales (PROHIBIDO pasar a LIVE todavía). Ampliar disco /var/data a 5 GB y continuar hasta completar Día 28 (21 días congelados).";
  }

  const day10Checkpoint: Day10CheckpointReport = {
    checkpointDay: 10,
    currentDayNumber,
    reached: day10Reached,
    liveApprovalAllowed: false,
    verdict: day10Verdict,
    structuralFailures,
    recommendedAction: day10Action,
    health: {
      brtiRealCoveragePct,
      brtiAvgLatencyMs: input.brtiAvgLatencyMs,
      brtiTicksTotal: input.brtiRealTicks,
      recorderRssPeakMb: input.recorderRssPeakMb,
      combinedRssPeakMb: input.combinedRssPeakMb,
      diskAvailMb: input.diskAvailMb,
      diskProjectedMbPerDay: input.diskProjectedMbPerDay,
      diskGuardTriggered: input.diskGuardTriggered,
      dataGapsTotal: input.dataGapsTotal,
      ...(input.nonCriticalDataGapsTotal !== undefined
        ? { nonCriticalDataGapsTotal: input.nonCriticalDataGapsTotal }
        : {}),
      ...(input.discardedRestIndexTicks !== undefined
        ? { discardedRestIndexTicks: input.discardedRestIndexTicks }
        : {}),
      fillRatePct: paperMetrics.fillRatePct,
      brierScore: paperMetrics.brierScore,
      realizedNetPnlUsd: paperMetrics.realizedNetPnlUsd,
      maxDrawdownPct: paperMetrics.maxDrawdownPct,
      totalHaltTriggered: paperMetrics.totalHaltTriggered,
    },
  };

  // --- Final Day-28 Approval Gate (7d tuning + 21d frozen) ---
  const completed28Days = nowMs >= calendar.day28_completion_ms;
  const frozenStartIso = new Date(calendar.tuning_end_ms).toISOString().slice(0, 10);
  const frozenDailyPnls = paperMetrics.dailyPnl
    .filter((d) => d.utcDate >= frozenStartIso)
    .map((d) => d.netPnlUsd);
  const dailyCi95 = computeDailyPnlCi95(frozenDailyPnls);

  const criteria = {
    brtiRealConfirmed: input.approvalEligible && brtiRealCoveragePct >= 95,
    min300IndependentExecutions: paperMetrics.independentFrozenCleanWindows >= 300,
    dailyCi95Positive: dailyCi95.passesPositiveLowerBound,
    maxDrawdownUnder10Pct: paperMetrics.maxDrawdownPct < 10,
    zeroTotalHalt: !paperMetrics.totalHaltTriggered,
    frozenConfigIntact: calendar.frozen_config_violations === 0,
  };

  const missingRequirements: string[] = [];
  if (!completed28Days) {
    missingRequirements.push(`Calendario en Día ${currentDayNumber}/28 (faltan ${Math.max(0, 28 - currentDayNumber)} días)`);
  }
  if (!criteria.brtiRealConfirmed) {
    missingRequirements.push(`BRTI_REAL requerido >=95% (actual: ${brtiRealCoveragePct}%)`);
  }
  if (!criteria.min300IndependentExecutions) {
    missingRequirements.push(
      `Ejecuciones independientes limpias en congelado: ${paperMetrics.independentFrozenCleanWindows}/300`
    );
  }
  if (!criteria.dailyCi95Positive) {
    missingRequirements.push(
      `IC 95% diario en congelado debe tener límite inferior > 0 (días=${dailyCi95.daysCount}, low=${dailyCi95.ci95LowUsd ?? "N/D"})`
    );
  }
  if (!criteria.maxDrawdownUnder10Pct) {
    missingRequirements.push(`Max DD ${paperMetrics.maxDrawdownPct}% >= 10%`);
  }
  if (!criteria.zeroTotalHalt) {
    missingRequirements.push("Parada total (TOTAL_HALT) activada");
  }
  if (!criteria.frozenConfigIntact) {
    missingRequirements.push("Parámetros congelados modificados después del Día 7");
  }

  const approvedForLive =
    completed28Days &&
    criteria.brtiRealConfirmed &&
    criteria.min300IndependentExecutions &&
    criteria.dailyCi95Positive &&
    criteria.maxDrawdownUnder10Pct &&
    criteria.zeroTotalHalt &&
    criteria.frozenConfigIntact;

  const day28Verdict: Day28ApprovalGateReport["verdict"] = !completed28Days
    ? paperMetrics.totalHaltTriggered || paperMetrics.maxDrawdownPct >= 10
      ? "REJECTED_STAY_PAPER"
      : "IN_PROGRESS"
    : approvedForLive
      ? "APPROVED_FOR_LIVE_CANDIDATE"
      : "REJECTED_STAY_PAPER";

  return {
    generatedAtIso: new Date(nowMs).toISOString(),
    calendar,
    currentDayNumber,
    currentPhase,
    indexMode: input.indexMode,
    approvalEligible: input.approvalEligible,
    day10Checkpoint,
    day28ApprovalGate: {
      completed28Days,
      approvedForLive,
      verdict: day28Verdict,
      criteria,
      dailyCi95,
      missingRequirements,
    },
    paperMetrics,
  };
}
