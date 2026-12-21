import type { TradeRecord } from "./database.js";
import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";
import { runEdgePermutationTest } from "./probabilityCalibrator.js";

export interface DailyPnlPoint {
  date: string;
  label: string;
  daily_pnl: number;
  cumulative_pnl: number;
  trades: number;
  wins: number;
  losses: number;
}

export interface ModelCalibrationRow {
  model: string;
  label: string;
  samples: number;
  brier_score: number | null;
  brier_ci_low: number | null;
  brier_ci_high: number | null;
  accuracy_pct: number | null;
  avg_confidence_pct: number | null;
}

export interface CalibrationBucketRow {
  bucket: string;
  count: number;
  avg_pred_pct: number;
  actual_win_pct: number;
}

export interface EmpiricalCalibrationSummary {
  total_samples: number;
  best_model: string | null;
  best_label: string | null;
  ev_promised_avg_cents: number | null;
  ev_realized_avg_cents: number | null;
  ev_gap_abs_cents: number | null;
  ev_kpi_passed: boolean;
  permutation_p_value: number | null;
  permutation_edge_verified: boolean;
  lot_size_alert_es: string;
  models: ModelCalibrationRow[];
  buckets: CalibrationBucketRow[];
}

export interface SeriesHourHeatmapCell {
  hour: number;
  trades: number;
  wins: number;
  pnl: number;
  win_rate: number;
}

export interface SeriesHourHeatmapRow {
  series: string;
  short_label: string;
  total_trades: number;
  total_pnl: number;
  win_rate: number;
  hours: SeriesHourHeatmapCell[];
}

export type OriginBucketKey = "manual" | "bot_endgame" | "bot_midround";

export interface OriginBucketMetrics {
  key: OriginBucketKey;
  label_es: string;
  rounds: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;
  pnl_usd: number;
  today_pnl_usd: number;
}

export interface CapitalScaleReadiness {
  autonomous_rounds: number;
  target_rounds: number;
  autonomous_wins: number;
  autonomous_losses: number;
  autonomous_win_rate: number;
  autonomous_profit_factor: number;
  target_profit_factor: number;
  autonomous_pnl_usd: number;
  autonomous_today_pnl_usd: number;
  ready_for_scale: boolean;
  progress_pct: number;
  verdict_es: string;
}

export interface ExecutionQualitySeriesRow {
  series: string;
  short_label: string;
  fills: number;
  maker_ratio_pct: number;
  est_fees_usd: number;
  maker_savings_usd: number;
}

export interface ExecutionQualitySummary {
  total_fills: number;
  total_entries: number;
  total_exits: number;
  maker_fills: number;
  taker_fills: number;
  settlement_exits: number;
  maker_ratio_pct: number;
  est_fees_paid_usd: number;
  fees_today_usd: number;
  fees_today_maker_usd: number;
  fees_today_taker_usd: number;
  fees_today_pct_of_pnl: number;
  maker_savings_usd: number;
  potential_extra_maker_savings_usd: number;
  avg_entry_cents: number;
  by_series: ExecutionQualitySeriesRow[];
}

export interface AnalyticsSummary {
  closed_trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;
  max_loss_streak: number;
  max_drawdown_usd: number;
  max_drawdown_pct: number;
  total_pnl: number;
  today_pnl: number;
  manual_impact_usd: number;
  manual_today_usd: number;
  autonomous_pnl_usd: number;
  autonomous_today_pnl_usd: number;
  equity_curve: Array<{ ts: string; pnl: number; ticker: string }>;
  pnl_30d: DailyPnlPoint[];
  by_strategy: Array<{ name: string; trades: number; wins: number; pnl: number }>;
  by_hour: Array<{ hour: string; trades: number; wins: number; pnl: number }>;
  heatmap_series_hour: SeriesHourHeatmapRow[];
  calibration: EmpiricalCalibrationSummary;
  origin_attribution: OriginBucketMetrics[];
  scale_readiness: CapitalScaleReadiness;
  execution_quality: ExecutionQualitySummary;
}

const analyticsTzFormatters = new Map<string, Intl.DateTimeFormat>();

function getCachedAnalyticsFormatter(tzName: string): Intl.DateTimeFormat {
  let fmt = analyticsTzFormatters.get(tzName);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    });
    if (analyticsTzFormatters.size > 16) analyticsTzFormatters.clear();
    analyticsTzFormatters.set(tzName, fmt);
  }
  return fmt;
}

export function getAnalyticsLocalDateInfo(date = new Date()): { dayKey: string; hour: number; tzName: string } {
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  try {
    const fmt = getCachedAnalyticsFormatter(tzName);
    const parts = fmt.formatToParts(date);
    let yr = "";
    let mo = "";
    let dy = "";
    let hr = "0";
    for (const p of parts) {
      if (p.type === "year") yr = p.value;
      else if (p.type === "month") mo = p.value;
      else if (p.type === "day") dy = p.value;
      else if (p.type === "hour") hr = p.value;
    }
    const h = Number(hr || 0) % 24;
    return { dayKey: `${yr}-${mo}-${dy}`, hour: h, tzName };
  } catch {
    const iso = date.toISOString();
    return { dayKey: iso.slice(0, 10), hour: date.getUTCHours(), tzName: "UTC" };
  }
}

export function extractTradePnlUsd(row: Pick<TradeRecord, "pnl_usd" | "reason">): number {
  const val = Number(row.pnl_usd || 0);
  if (val !== 0) return val;
  const m = String(row.reason || "").match(/PnL[^+-]*([+-]?\d+(?:\.\d+)?)\s*USD/i);
  return m ? Number(m[1]) : 0;
}

export function isClosedTradeSide(side: string): boolean {
  const s = String(side || "").toUpperCase();
  return (
    s.includes("(TP") ||
    s.includes("(SL)") ||
    s.includes("(THETA") ||
    s.includes("(TIME_STOP") ||
    s.includes("(HARVEST") ||
    s.includes("(BE)") ||
    s.includes("(TRAIL)") ||
    s.includes("(CLOSE") ||
    s.includes("(SELL)") ||
    s.includes("(SETTLE")
  );
}

export function classifyStrategyLabel(reasonTxt: string): string {
  const txt = String(reasonTxt || "").toUpperCase();
  if (txt.includes("WEEKEND_OVERREACTION") || txt.includes("REV. FINDE") || txt.includes("REVERSIÓN FIN DE SEMANA") || txt.includes("REVERSION FIN DE SEMANA")) {
    return "Reversión Fin de Semana";
  }
  if (txt.includes("ENDGAME") || txt.includes("CIERRE SEGURO BLOQUE")) return "Endgame Seguro";
  if (txt.includes("GEMINI") || txt.includes("IA ") || txt.includes("IA + QUANT")) return "Gemini AI";
  if (txt.includes("CAZA-LATIGAZOS")) return "Caza-Latigazos";
  if (txt.includes("AUTÓMATA 15M") || txt.includes("AUTOMATA 15M")) return "Autómata 15m";
  if (txt.includes("RONDA 15M")) return "Ganar Ronda";
  if (txt.includes("CONFLUENCIA")) return "Pro Contexto";
  if (txt.includes("MANUAL") || txt.includes("COPILOTO") || txt.includes("SINCRONIZADO KALSHI")) return "Manual";
  if (txt.includes("HÍBRIDO") || txt.includes("HIBRIDO")) return "Auto Híbrido";
  if (txt.includes("TENDENCIA")) return "Auto Tendencia";
  if (txt.includes("SOBREVENTA") || txt.includes("SOBRECOMPRA")) return "Auto Reversión";
  return "Otro";
}

export function classifyEntryOriginBucket(reasonTxt: string): OriginBucketKey {
  const txt = String(reasonTxt || "").toUpperCase();
  if (
    txt.includes("[1-CLIC]") ||
    txt.includes("MANUAL") ||
    txt.includes("COPILOTO") ||
    txt.includes("SINCRONIZADO KALSHI") ||
    txt.includes("ORDEN EN LIBRO")
  ) {
    return "manual";
  }
  if (txt.includes("CIERRE SEGURO BLOQUE") || txt.includes("ENDGAME")) {
    return "bot_endgame";
  }
  return "bot_midround";
}

function buildOriginAttributionAndReadiness(
  entryRows: TradeRecord[],
  closedRows: TradeRecord[],
  todayKey: string
): { origin_attribution: OriginBucketMetrics[]; scale_readiness: CapitalScaleReadiness } {
  const entryContractsByTicker = new Map<string, Record<OriginBucketKey, number>>();
  for (const er of entryRows) {
    const tk = String(er.ticker || "").trim();
    if (!tk) continue;
    const bucket = classifyEntryOriginBucket(er.reason);
    const cts = Math.max(1, Number(er.contracts || 1));
    const cur = entryContractsByTicker.get(tk) || { manual: 0, bot_endgame: 0, bot_midround: 0 };
    cur[bucket] += cts;
    entryContractsByTicker.set(tk, cur);
  }

  // Group closed PnL by 15m ticker round so multi-leg exits (50% TP + 50% Runner) count as 1 logical round
  const closedByTicker = new Map<string, { pnl: number; todayPnl: number; fallbackBucket: OriginBucketKey }>();
  for (const r of closedRows) {
    const tk = String(r.ticker || "").trim();
    if (!tk) continue;
    const p = extractTradePnlUsd(r);
    const dtMs = Date.parse(r.created_at || "");
    const rDay = Number.isFinite(dtMs) ? getAnalyticsLocalDateInfo(new Date(dtMs)).dayKey : todayKey;
    const prev = closedByTicker.get(tk) || {
      pnl: 0,
      todayPnl: 0,
      fallbackBucket: classifyEntryOriginBucket(r.reason),
    };
    prev.pnl = Number((prev.pnl + p).toFixed(4));
    if (rDay === todayKey) {
      prev.todayPnl = Number((prev.todayPnl + p).toFixed(4));
    }
    closedByTicker.set(tk, prev);
  }

  const acc: Record<
    OriginBucketKey,
    { label_es: string; rounds: number; wins: number; losses: number; grossWin: number; grossLoss: number; pnl: number; todayPnl: number }
  > = {
    manual: {
      label_es: "🖐️ Abiertas por Ti (Manual + Copiloto)",
      rounds: 0,
      wins: 0,
      losses: 0,
      grossWin: 0,
      grossLoss: 0,
      pnl: 0,
      todayPnl: 0,
    },
    bot_endgame: {
      label_es: "🎯 Bot Autónomo · Endgame 1:30",
      rounds: 0,
      wins: 0,
      losses: 0,
      grossWin: 0,
      grossLoss: 0,
      pnl: 0,
      todayPnl: 0,
    },
    bot_midround: {
      label_es: "🤖 Bot Autónomo · Mid-Round",
      rounds: 0,
      wins: 0,
      losses: 0,
      grossWin: 0,
      grossLoss: 0,
      pnl: 0,
      todayPnl: 0,
    },
  };

  for (const [tk, round] of closedByTicker.entries()) {
    const ctsMap = entryContractsByTicker.get(tk);
    const totalEntryCts = ctsMap ? ctsMap.manual + ctsMap.bot_endgame + ctsMap.bot_midround : 0;
    const shares: Array<[OriginBucketKey, number]> =
      ctsMap && totalEntryCts > 0
        ? (["manual", "bot_endgame", "bot_midround"] as OriginBucketKey[])
            .filter((k) => ctsMap[k] > 0)
            .map((k) => [k, ctsMap[k] / totalEntryCts])
        : [[round.fallbackBucket, 1]];

    // Primary bucket gets the round win/loss count; PnL is split proportionally across participating origins
    let primaryKey: OriginBucketKey = shares[0][0];
    let bestShare = -1;
    for (const [k, sh] of shares) {
      if (sh > bestShare) {
        bestShare = sh;
        primaryKey = k;
      }
      const partPnl = round.pnl * sh;
      const partToday = round.todayPnl * sh;
      acc[k].pnl += partPnl;
      acc[k].todayPnl += partToday;
      if (partPnl > 0.005) acc[k].grossWin += partPnl;
      else if (partPnl < -0.005) acc[k].grossLoss += Math.abs(partPnl);
    }
    acc[primaryKey].rounds += 1;
    if (round.pnl > 0.005) acc[primaryKey].wins += 1;
    else if (round.pnl < -0.005) acc[primaryKey].losses += 1;
  }

  const keysOrder: OriginBucketKey[] = ["manual", "bot_endgame", "bot_midround"];
  const origin_attribution: OriginBucketMetrics[] = keysOrder.map((k) => {
    const b = acc[k];
    const decided = b.wins + b.losses;
    const wr = decided > 0 ? Number(((b.wins / decided) * 100).toFixed(1)) : 0;
    const pf =
      b.grossLoss > 0
        ? Number((b.grossWin / b.grossLoss).toFixed(2))
        : b.grossWin > 0
        ? 99.0
        : 0;
    return {
      key: k,
      label_es: b.label_es,
      rounds: b.rounds,
      wins: b.wins,
      losses: b.losses,
      win_rate: wr,
      profit_factor: pf,
      pnl_usd: Number(b.pnl.toFixed(2)),
      today_pnl_usd: Number(b.todayPnl.toFixed(2)),
    };
  });

  const autoRounds = acc.bot_endgame.rounds + acc.bot_midround.rounds;
  const autoWins = acc.bot_endgame.wins + acc.bot_midround.wins;
  const autoLosses = acc.bot_endgame.losses + acc.bot_midround.losses;
  const autoDecided = autoWins + autoLosses;
  const autoWr = autoDecided > 0 ? Number(((autoWins / autoDecided) * 100).toFixed(1)) : 0;
  const autoGw = acc.bot_endgame.grossWin + acc.bot_midround.grossWin;
  const autoGl = acc.bot_endgame.grossLoss + acc.bot_midround.grossLoss;
  const autoPf = autoGl > 0 ? Number((autoGw / autoGl).toFixed(2)) : autoGw > 0 ? 99.0 : 0;
  const autoPnl = Number((acc.bot_endgame.pnl + acc.bot_midround.pnl).toFixed(2));
  const autoTodayPnl = Number((acc.bot_endgame.todayPnl + acc.bot_midround.todayPnl).toFixed(2));

  const targetRounds = 40;
  const targetPf = 1.35;
  const ready = autoRounds >= targetRounds && autoPnl > 0 && autoPf >= targetPf;
  const samplePct = Math.min(100, Math.round((autoRounds / targetRounds) * 100));
  const pfPct = autoPf >= targetPf ? 100 : Math.min(99, Math.max(0, Math.round((autoPf / targetPf) * 100)));
  const progressPct = ready ? 100 : Math.min(99, Math.round(samplePct * 0.65 + (autoPnl > 0 ? pfPct * 0.35 : 0)));

  let verdictEs = "";
  if (ready) {
    verdictEs = `✅ VALIDADO PARA ESCALAR CAPITAL: ${autoRounds}/${targetRounds} rondas autónomas con PF ${autoPf >= 50 ? "∞" : autoPf.toFixed(2)} (≥ ${targetPf}) y PnL neto +$${autoPnl.toFixed(2)}.`;
  } else if (autoRounds < targetRounds && autoPnl > 0 && autoPf >= targetPf) {
    verdictEs = `🟡 EN BUEN CAMINO: PnL autónomo positivo (+$${autoPnl.toFixed(2)} · PF ${autoPf >= 50 ? "∞" : autoPf.toFixed(2)}), faltan ${targetRounds - autoRounds} rondas para completar la muestra (${autoRounds}/${targetRounds}).`;
  } else if (acc.bot_endgame.pnl > 0 && acc.bot_midround.pnl < 0) {
    verdictEs = `🛡️ USA MODO COPILOTO + ENDGAME 1:30: Endgame autónomo gana (+$${acc.bot_endgame.pnl.toFixed(2)}), mientras Mid-Round resta ($${acc.bot_midround.pnl.toFixed(2)}). Valida 3–5 días antes de inyectar $2,000.`;
  } else {
    verdictEs = `⏳ EN FASE DE VALIDACIÓN ($361): acumula ≥ ${targetRounds} rondas autónomas con PF ≥ ${targetPf} y PnL positivo antes de inyectar $2,000 USD.`;
  }

  return {
    origin_attribution,
    scale_readiness: {
      autonomous_rounds: autoRounds,
      target_rounds: targetRounds,
      autonomous_wins: autoWins,
      autonomous_losses: autoLosses,
      autonomous_win_rate: autoWr,
      autonomous_profit_factor: autoPf,
      target_profit_factor: targetPf,
      autonomous_pnl_usd: autoPnl,
      autonomous_today_pnl_usd: autoTodayPnl,
      ready_for_scale: ready,
      progress_pct: progressPct,
      verdict_es: verdictEs,
    },
  };
}

function inferActualYesOutcome(closedRowsForTicker: TradeRecord[]): 0 | 1 | null {
  // Prefer authoritative Kalshi settlement row if present
  for (let i = closedRowsForTicker.length - 1; i >= 0; i--) {
    const r = closedRowsForTicker[i];
    const s = String(r.side || "").toUpperCase();
    const isNo = s.startsWith("NO");
    if (s.includes("(SETTLE WIN)")) return isNo ? 0 : 1;
    if (s.includes("(SETTLE LOSS)")) return isNo ? 1 : 0;
  }
  // Otherwise infer from decisive market exit price (>=68c or <=32c)
  for (let i = closedRowsForTicker.length - 1; i >= 0; i--) {
    const r = closedRowsForTicker[i];
    const px = Number(r.price_cents || 0);
    const s = String(r.side || "").toUpperCase();
    const isNo = s.startsWith("NO");
    if (px >= 68) return isNo ? 0 : 1;
    if (px >= 1 && px <= 32) return isNo ? 1 : 0;
  }
  return null;
}

const CALIB_MODEL_DEFS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "ensemble", label: "Ensemble (Consenso)" },
  { key: "student_t_jumps", label: "Student-t Saltos" },
  { key: "parkinson_drift", label: "Parkinson + Drift" },
  { key: "mean_reversion_ou", label: "Ornstein-Uhlenbeck" },
  { key: "gbm_classic", label: "GBM Black-Scholes" },
];

const CALIBRATION_BOOTSTRAP_REPLICATES = 1000;

function bootstrapMeanInterval(values: number[], seedKey: string): [number, number] | null {
  if (values.length < 2) return null;

  let seed = 2166136261;
  for (const char of seedKey) {
    seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  }
  for (const value of values) {
    seed = Math.imul(seed ^ Math.round(value * 1_000_000), 16777619);
  }
  if (seed === 0) seed = 0x9e3779b9;

  const samples = new Array<number>(CALIBRATION_BOOTSTRAP_REPLICATES);
  for (let replicate = 0; replicate < samples.length; replicate++) {
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const index = Math.floor(((seed >>> 0) / 0x1_0000_0000) * values.length);
      sum += values[index];
    }
    samples[replicate] = sum / values.length;
  }

  samples.sort((a, b) => a - b);
  const lowIndex = Math.floor((samples.length - 1) * 0.025);
  const highIndex = Math.ceil((samples.length - 1) * 0.975);
  return [Number(samples[lowIndex].toFixed(4)), Number(samples[highIndex].toFixed(4))];
}

export function computeEmpiricalCalibration(
  entryRows: TradeRecord[],
  closedRows: TradeRecord[]
): EmpiricalCalibrationSummary {
  const closedByTicker = new Map<string, TradeRecord[]>();
  for (const cr of closedRows) {
    const arr = closedByTicker.get(cr.ticker) || [];
    arr.push(cr);
    closedByTicker.set(cr.ticker, arr);
  }

  const stats: Record<
    string,
    { n: number; brierSum: number; correct: number; confSum: number; losses: number[] }
  > = {};
  for (const m of CALIB_MODEL_DEFS) {
    stats[m.key] = { n: 0, brierSum: 0, correct: 0, confSum: 0, losses: [] };
  }

  const bucketDefs = [
    { label: "0–35%", lo: 0, hi: 0.35, n: 0, predSum: 0, yesSum: 0 },
    { label: "35–50%", lo: 0.35, hi: 0.5, n: 0, predSum: 0, yesSum: 0 },
    { label: "50–65%", lo: 0.5, hi: 0.65, n: 0, predSum: 0, yesSum: 0 },
    { label: "65–100%", lo: 0.65, hi: 1.01, n: 0, predSum: 0, yesSum: 0 },
  ];

  let totalSamples = 0;
  const seenTickers = new Set<string>();
  const evPairs: Array<{ promisedCents: number; realizedCents: number; modelProbYes: number; bookProbYes: number; outcomeYes: 0 | 1 }> = [];
  const sortedEntries = [...entryRows].sort((a, b) => {
    const aTime = Date.parse(a.created_at);
    const bTime = Date.parse(b.created_at);
    const safeATime = Number.isFinite(aTime) ? aTime : Number.MAX_SAFE_INTEGER;
    const safeBTime = Number.isFinite(bTime) ? bTime : Number.MAX_SAFE_INTEGER;
    return safeATime - safeBTime || Number(a.id) - Number(b.id);
  });

  for (const er of sortedEntries) {
    if (seenTickers.has(er.ticker)) continue;
    if (!er.model_probs && er.predicted_prob_yes === undefined) continue;
    const closedList = closedByTicker.get(er.ticker);
    if (!closedList || !closedList.length) continue;
    const outcomeYes = inferActualYesOutcome(closedList);
    if (outcomeYes === null) continue;

    const primaryP =
      er.predicted_prob_yes !== undefined
        ? Number(er.predicted_prob_yes)
        : er.model_probs?.ensemble !== undefined
          ? Number(er.model_probs.ensemble)
          : null;

    const modelPredictions: Record<string, number> = {};
    for (const m of CALIB_MODEL_DEFS) {
      const raw = er.model_probs?.[m.key];
      const pVal = raw !== undefined && Number.isFinite(Number(raw))
        ? Number(raw)
        : m.key === "ensemble" && primaryP !== null && Number.isFinite(primaryP)
          ? primaryP
          : null;
      if (pVal !== null) modelPredictions[m.key] = Math.max(0.01, Math.min(0.99, pVal));
    }
    if (Object.keys(modelPredictions).length === 0) continue;

    seenTickers.add(er.ticker);
    totalSamples++;

    if (primaryP !== null && Number.isFinite(primaryP)) {
      const clamped = Math.max(0.01, Math.min(0.99, primaryP));
      for (const b of bucketDefs) {
        if (clamped >= b.lo && clamped < b.hi) {
          b.n++;
          b.predSum += clamped;
          b.yesSum += outcomeYes;
          break;
        }
      }
    }

    for (const m of CALIB_MODEL_DEFS) {
      const p = modelPredictions[m.key];
      if (p === undefined) continue;
      const st = stats[m.key];
      const loss = (p - outcomeYes) * (p - outcomeYes);
      st.n++;
      st.brierSum += loss;
      st.losses.push(loss);
      const predDir = p >= 0.5 ? 1 : 0;
      if (predDir === outcomeYes) st.correct++;
      st.confSum += Math.max(p, 1 - p) * 100;
    }

    const entryPx = Number(er.price_cents || 0);
    if (primaryP !== null && Number.isFinite(primaryP) && Number.isFinite(entryPx) && entryPx >= 1 && entryPx <= 99) {
      const clampedYes = Math.max(0.01, Math.min(0.99, primaryP));
      const sideStr = String(er.side || "").toLowerCase();
      const isNoSide = sideStr === "no" || sideStr.startsWith("no ");
      const isMakerEntry = String(er.reason || "").toUpperCase().includes("MAKER");
      const feeCents = isMakerEntry ? kalshiMakerFeeCents(entryPx) : kalshiTakerFeeCents(entryPx);
      const pSide = isNoSide ? 1 - clampedYes : clampedYes;
      const sideWon = isNoSide ? outcomeYes === 0 : outcomeYes === 1;
      const promisedCents = pSide * 100 - entryPx - feeCents;
      const realizedCents = (sideWon ? 100 - entryPx : -entryPx) - feeCents;
      const bookProbYes = isNoSide ? Math.max(0.01, Math.min(0.99, 1 - entryPx / 100)) : Math.max(0.01, Math.min(0.99, entryPx / 100));
      evPairs.push({
        promisedCents,
        realizedCents,
        modelProbYes: clampedYes,
        bookProbYes,
        outcomeYes: outcomeYes === 1 ? 1 : 0,
      });
    }
  }

  const modelRows: ModelCalibrationRow[] = CALIB_MODEL_DEFS.map((m) => {
    const st = stats[m.key];
    if (st.n === 0) {
      return {
        model: m.key,
        label: m.label,
        samples: 0,
        brier_score: null,
        brier_ci_low: null,
        brier_ci_high: null,
        accuracy_pct: null,
        avg_confidence_pct: null,
      };
    }
    const interval = bootstrapMeanInterval(st.losses, m.key);
    return {
      model: m.key,
      label: m.label,
      samples: st.n,
      brier_score: Number((st.brierSum / st.n).toFixed(4)),
      brier_ci_low: interval?.[0] ?? null,
      brier_ci_high: interval?.[1] ?? null,
      accuracy_pct: Number(((st.correct / st.n) * 100).toFixed(1)),
      avg_confidence_pct: Number((st.confSum / st.n).toFixed(1)),
    };
  });

  const sortedModels = [...modelRows].sort((a, b) => {
    if (a.brier_score === null && b.brier_score === null) return 0;
    if (a.brier_score === null) return 1;
    if (b.brier_score === null) return -1;
    return a.brier_score - b.brier_score || (b.accuracy_pct || 0) - (a.accuracy_pct || 0);
  });

  // Out-of-sample (last 30% chronological slice when n >= 20) |EV promised - EV real| & permutation test
  const oosSlice = evPairs.length >= 20 ? evPairs.slice(Math.floor(evPairs.length * 0.7)) : evPairs;
  const evPromisedAvg =
    oosSlice.length > 0
      ? Number((oosSlice.reduce((a, x) => a + x.promisedCents, 0) / oosSlice.length).toFixed(2))
      : null;
  const evRealizedAvg =
    oosSlice.length > 0
      ? Number((oosSlice.reduce((a, x) => a + x.realizedCents, 0) / oosSlice.length).toFixed(2))
      : null;
  const evGapAbs =
    evPromisedAvg !== null && evRealizedAvg !== null
      ? Number(Math.abs(evPromisedAvg - evRealizedAvg).toFixed(2))
      : null;
  const evKpiPassed = evGapAbs !== null && oosSlice.length >= 20 && evGapAbs < 2.0;

  const permRes = runEdgePermutationTest(
    evPairs.map((x) => ({
      modelProbYes: x.modelProbYes,
      bookProbYes: x.bookProbYes,
      outcomeYes: x.outcomeYes,
    })),
    { iterations: 200, seed: 42 }
  );
  const permVerified = permRes.iterations > 0 && permRes.significant;
  const lotSizeAlertEs =
    evKpiPassed && permVerified
      ? `✅ Calibrador validado OOS: |EV prom − real| ${evGapAbs!.toFixed(2)}¢ (< 2.0¢) y permutación p=${permRes.pValue.toFixed(3)}.`
      : evPairs.length < 20
      ? `⚠️ Muestra OOS insuficiente (${evPairs.length}/20 mín.) — mantén lote base antes de subir contratos.`
      : !evKpiPassed
      ? `⚠️ |EV prom − real| = ${evGapAbs != null ? `${evGapAbs.toFixed(2)}¢` : "--"} (meta < 2.0¢) — NO subir tamaño de lote hasta calibrar.`
      : `⚠️ Test de permutación sin significancia (p=${permRes.pValue.toFixed(3)}) — mantén lote base antes de escalar.`;

  return {
    total_samples: totalSamples,
    // Keep the legacy fields null: selecting a winner on the same outcomes used
    // for comparison would overstate what this descriptive history establishes.
    best_model: null,
    best_label: null,
    ev_promised_avg_cents: evPromisedAvg,
    ev_realized_avg_cents: evRealizedAvg,
    ev_gap_abs_cents: evGapAbs,
    ev_kpi_passed: evKpiPassed,
    permutation_p_value: permRes.iterations > 0 ? Number(permRes.pValue.toFixed(4)) : null,
    permutation_edge_verified: permVerified,
    lot_size_alert_es: lotSizeAlertEs,
    models: sortedModels,
    buckets: bucketDefs.map((b) => ({
      bucket: b.label,
      count: b.n,
      avg_pred_pct: b.n > 0 ? Number(((b.predSum / b.n) * 100).toFixed(1)) : 0,
      actual_win_pct: b.n > 0 ? Number(((b.yesSum / b.n) * 100).toFixed(1)) : 0,
    })),
  };
}

function shiftDayKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

/**
 * Pure analytics builder covering KPIs, hourly/strategy breakdown, trade equity curve,
 * and a dense 30-day daily + cumulative PnL time series for D3 rendering.
 */
export function buildAnalyticsSummary(
  trades: TradeRecord[],
  mode: string,
  userId = 1,
  nowDate = new Date()
): AnalyticsSummary {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();

  const rows = trades
    .filter((r) => r.user_id === uid && r.mode.toLowerCase() === modeLower && isClosedTradeSide(r.side))
    .slice()
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const entryRows = trades.filter(
    (r) => r.user_id === uid && r.mode.toLowerCase() === modeLower && !String(r.side || "").includes("(")
  );

  const tickerStrat: Record<string, string> = {};
  for (const er of entryRows) {
    tickerStrat[er.ticker] = classifyStrategyLabel(er.reason);
  }

  const { dayKey: todayKey } = getAnalyticsLocalDateInfo(nowDate);
  const startWindowKey = shiftDayKey(todayKey, -29);

  let wins = 0;
  let losses = 0;
  let curLossStreak = 0;
  let maxLossStreak = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let peakCum = 0;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let todayPnl = 0;
  let preWindowPnl = 0;

  const curve: Array<{ ts: string; pnl: number; ticker: string }> = [];
  const byStrat: Record<string, { name: string; trades: number; wins: number; pnl: number }> = {};
  const byHour: Record<string, { hour: string; trades: number; wins: number; pnl: number }> = {};
  const byDay = new Map<string, { daily_pnl: number; trades: number; wins: number; losses: number }>();

  for (const r of rows) {
    const p = extractTradePnlUsd(r);
    if (p > 0) {
      wins++;
      grossWin += p;
      curLossStreak = 0;
    } else if (p < 0) {
      losses++;
      grossLoss += Math.abs(p);
      curLossStreak++;
      maxLossStreak = Math.max(maxLossStreak, curLossStreak);
    }
    cum = Number((cum + p).toFixed(2));
    if (cum > peakCum) peakCum = cum;
    const ddUsd = Math.max(0, peakCum - cum);
    if (ddUsd > maxDrawdownUsd) {
      maxDrawdownUsd = ddUsd;
      const baseRef = Math.max(100, peakCum);
      maxDrawdownPct = (ddUsd / baseRef) * 100;
    }
    curve.push({ ts: (r.created_at || "").slice(11, 19), pnl: cum, ticker: r.ticker });

    const sLbl = tickerStrat[r.ticker] || classifyStrategyLabel(r.reason);
    if (!byStrat[sLbl]) byStrat[sLbl] = { name: sLbl, trades: 0, wins: 0, pnl: 0 };
    byStrat[sLbl].trades++;
    if (p > 0) byStrat[sLbl].wins++;
    byStrat[sLbl].pnl = Number((byStrat[sLbl].pnl + p).toFixed(2));

    const dtMs = Date.parse(r.created_at);
    let hLbl = "??:00";
    let tradeDayKey = todayKey;
    if (Number.isFinite(dtMs)) {
      const info = getAnalyticsLocalDateInfo(new Date(dtMs));
      hLbl = `${String(info.hour).padStart(2, "0")}:00`;
      tradeDayKey = info.dayKey;
    }

    if (tradeDayKey === todayKey) {
      todayPnl = Number((todayPnl + p).toFixed(2));
    }

    if (tradeDayKey < startWindowKey) {
      preWindowPnl = Number((preWindowPnl + p).toFixed(2));
    } else if (tradeDayKey <= todayKey) {
      const dayEntry = byDay.get(tradeDayKey) || { daily_pnl: 0, trades: 0, wins: 0, losses: 0 };
      dayEntry.daily_pnl = Number((dayEntry.daily_pnl + p).toFixed(2));
      dayEntry.trades += 1;
      if (p > 0) dayEntry.wins += 1;
      else if (p < 0) dayEntry.losses += 1;
      byDay.set(tradeDayKey, dayEntry);
    }

    if (!byHour[hLbl]) byHour[hLbl] = { hour: hLbl, trades: 0, wins: 0, pnl: 0 };
    byHour[hLbl].trades++;
    if (p > 0) byHour[hLbl].wins++;
    byHour[hLbl].pnl = Number((byHour[hLbl].pnl + p).toFixed(2));
  }

  // Build 24h × Series Profitability Heatmap (Feature #8)
  const seriesHourMap = new Map<string, { trades: number; wins: number; pnl: number; cells: Map<number, { trades: number; wins: number; pnl: number }> }>();
  for (const r of rows) {
    const sKey = String(r.ticker || "").split("-")[0].trim().toUpperCase();
    if (!sKey) continue;
    const dtMs = Date.parse(r.created_at || "");
    if (!Number.isFinite(dtMs)) continue;
    const hr = getAnalyticsLocalDateInfo(new Date(dtMs)).hour;
    const p = extractTradePnlUsd(r);
    let grp = seriesHourMap.get(sKey);
    if (!grp) {
      grp = { trades: 0, wins: 0, pnl: 0, cells: new Map() };
      seriesHourMap.set(sKey, grp);
    }
    grp.trades += 1;
    if (p > 0) grp.wins += 1;
    grp.pnl = Number((grp.pnl + p).toFixed(2));
    const cell = grp.cells.get(hr) || { trades: 0, wins: 0, pnl: 0 };
    cell.trades += 1;
    if (p > 0) cell.wins += 1;
    cell.pnl = Number((cell.pnl + p).toFixed(2));
    grp.cells.set(hr, cell);
  }
  const heatmapSeriesHour: SeriesHourHeatmapRow[] = Array.from(seriesHourMap.entries())
    .map(([series, grp]) => {
      const shortLabel = series.replace(/^KX|15M$/g, "") || series;
      const hours: SeriesHourHeatmapCell[] = [];
      for (let h = 0; h < 24; h++) {
        const c = grp.cells.get(h);
        hours.push({
          hour: h,
          trades: c ? c.trades : 0,
          wins: c ? c.wins : 0,
          pnl: c ? c.pnl : 0,
          win_rate: c && c.trades > 0 ? Number(((c.wins / c.trades) * 100).toFixed(0)) : 0,
        });
      }
      return {
        series,
        short_label: shortLabel,
        total_trades: grp.trades,
        total_pnl: grp.pnl,
        win_rate: grp.trades > 0 ? Number(((grp.wins / grp.trades) * 100).toFixed(1)) : 0,
        hours,
      };
    })
    .sort((a, b) => b.total_trades - a.total_trades || b.total_pnl - a.total_pnl);

  const pnl30d: DailyPnlPoint[] = [];
  let running30d = preWindowPnl;
  for (let offset = 29; offset >= 0; offset--) {
    const dk = shiftDayKey(todayKey, -offset);
    const stat = byDay.get(dk);
    const daily = stat ? stat.daily_pnl : 0;
    running30d = Number((running30d + daily).toFixed(2));
    pnl30d.push({
      date: dk,
      label: dk.slice(5), // MM-DD
      daily_pnl: daily,
      cumulative_pnl: running30d,
      trades: stat ? stat.trades : 0,
      wins: stat ? stat.wins : 0,
      losses: stat ? stat.losses : 0,
    });
  }

  const total = wins + losses;
  const wr = total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0;
  const pf =
    grossLoss > 0
      ? Number((grossWin / grossLoss).toFixed(2))
      : grossWin > 0
        ? Number(grossWin.toFixed(2))
        : 0;

  const calibration = computeEmpiricalCalibration(entryRows, rows);
  const { origin_attribution, scale_readiness } = buildOriginAttributionAndReadiness(entryRows, rows, todayKey);
  const execution_quality = computeExecutionQuality(trades, modeLower, uid, todayKey, todayPnl);
  const manualBucket = origin_attribution.find((b) => b.key === "manual");
  const manualImpactUsd = Number(manualBucket?.pnl_usd ?? 0);
  const manualTodayUsd = Number(manualBucket?.today_pnl_usd ?? 0);
  const autonomousPnlUsd = Number((cum - manualImpactUsd).toFixed(2));
  const autonomousTodayPnlUsd = Number((todayPnl - manualTodayUsd).toFixed(2));

  return {
    closed_trades: rows.length,
    wins,
    losses,
    win_rate: wr,
    profit_factor: pf,
    max_loss_streak: maxLossStreak,
    max_drawdown_usd: Number(maxDrawdownUsd.toFixed(2)),
    max_drawdown_pct: Number(maxDrawdownPct.toFixed(2)),
    total_pnl: Number(cum.toFixed(2)),
    today_pnl: Number(todayPnl.toFixed(2)),
    manual_impact_usd: manualImpactUsd,
    manual_today_usd: manualTodayUsd,
    autonomous_pnl_usd: autonomousPnlUsd,
    autonomous_today_pnl_usd: autonomousTodayPnlUsd,
    equity_curve: curve.slice(-40),
    pnl_30d: pnl30d,
    by_strategy: Object.values(byStrat).sort((a, b) => b.pnl - a.pnl),
    by_hour: Object.values(byHour).sort((a, b) => a.hour.localeCompare(b.hour)),
    heatmap_series_hour: heatmapSeriesHour,
    calibration,
    origin_attribution,
    scale_readiness,
    execution_quality,
  };
}

/**
 * Pure Execution Quality & Fee Telemetry calculator (Maker 1.75% vs Taker 7% fee drag).
 */
export function computeExecutionQuality(
  trades: TradeRecord[],
  mode: string,
  userId = 1,
  todayKey?: string,
  todayPnlUsd = 0
): ExecutionQualitySummary {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();
  const modeRows = trades.filter(
    (r) => r.user_id === uid && String(r.mode || "").toLowerCase() === modeLower
  );
  const effTodayKey = todayKey || getAnalyticsLocalDateInfo(new Date()).dayKey;

  let totalEntries = 0;
  let totalExits = 0;
  let makerFills = 0;
  let takerFills = 0;
  let settlementExits = 0;
  let estFeesPaidUsd = 0;
  let feesTodayMakerUsd = 0;
  let feesTodayTakerUsd = 0;
  let makerSavingsUsd = 0;
  let potentialExtraSavingsUsd = 0;
  let entryPxWeightedSum = 0;
  let entryContractsSum = 0;

  const bySeries = new Map<
    string,
    { fills: number; makerFills: number; estFeesUsd: number; makerSavingsUsd: number }
  >();

  for (const r of modeRows) {
    const sideUp = String(r.side || "").toUpperCase();
    const reasonUp = String(r.reason || "").toUpperCase();
    const isClosed = isClosedTradeSide(r.side);
    const isSettlement = sideUp.includes("SETTLE");
    const cts = Math.max(1, Math.trunc(Number(r.contracts || 1)));
    const px = Math.max(1, Math.min(99, Number(r.price_cents || 50)));
    const sKey = String(r.ticker || "").split("-")[0].trim().toUpperCase() || "OTHER";

    if (isClosed) {
      totalExits++;
    } else {
      totalEntries++;
      entryPxWeightedSum += px * cts;
      entryContractsSum += cts;
    }

    if (isSettlement) {
      settlementExits++;
      continue;
    }

    const isMaker =
      (isClosed && sideUp.includes("(TP")) ||
      reasonUp.includes("MAKER") ||
      reasonUp.includes("POST-ONLY") ||
      reasonUp.includes("TP LIMIT");

    const makerFeeUsd = (kalshiMakerFeeCents(px) * cts) / 100;
    const takerFeeUsd = (kalshiTakerFeeCents(px) * cts) / 100;
    const feeDiffUsd = Math.max(0, takerFeeUsd - makerFeeUsd);

    const serAcc = bySeries.get(sKey) || {
      fills: 0,
      makerFills: 0,
      estFeesUsd: 0,
      makerSavingsUsd: 0,
    };
    serAcc.fills += 1;

    const dtMs = Date.parse(r.created_at || "");
    const isToday = Number.isFinite(dtMs) && getAnalyticsLocalDateInfo(new Date(dtMs)).dayKey === effTodayKey;

    if (isMaker) {
      makerFills++;
      estFeesPaidUsd += makerFeeUsd;
      if (isToday) feesTodayMakerUsd += makerFeeUsd;
      makerSavingsUsd += feeDiffUsd;
      serAcc.makerFills += 1;
      serAcc.estFeesUsd += makerFeeUsd;
      serAcc.makerSavingsUsd += feeDiffUsd;
    } else {
      takerFills++;
      estFeesPaidUsd += takerFeeUsd;
      if (isToday) feesTodayTakerUsd += takerFeeUsd;
      potentialExtraSavingsUsd += feeDiffUsd;
      serAcc.estFeesUsd += takerFeeUsd;
    }

    bySeries.set(sKey, serAcc);
  }

  const feesTodayUsd = Number((feesTodayMakerUsd + feesTodayTakerUsd).toFixed(2));
  const feesTodayPctOfPnl =
    Math.abs(todayPnlUsd) > 0.01 ? Number(((feesTodayUsd / Math.abs(todayPnlUsd)) * 100).toFixed(1)) : 0;

  const billedFills = makerFills + takerFills;
  const makerRatioPct = billedFills > 0 ? Number(((makerFills / billedFills) * 100).toFixed(1)) : 0;
  const avgEntryCents =
    entryContractsSum > 0 ? Number((entryPxWeightedSum / entryContractsSum).toFixed(1)) : 0;

  const seriesRows: ExecutionQualitySeriesRow[] = Array.from(bySeries.entries())
    .map(([series, st]) => ({
      series,
      short_label: series.replace(/^KX|15M$/g, "") || series,
      fills: st.fills,
      maker_ratio_pct: st.fills > 0 ? Number(((st.makerFills / st.fills) * 100).toFixed(1)) : 0,
      est_fees_usd: Number(st.estFeesUsd.toFixed(2)),
      maker_savings_usd: Number(st.makerSavingsUsd.toFixed(2)),
    }))
    .sort((a, b) => b.est_fees_usd - a.est_fees_usd || b.fills - a.fills)
    .slice(0, 6);

  return {
    total_fills: billedFills,
    total_entries: totalEntries,
    total_exits: totalExits,
    maker_fills: makerFills,
    taker_fills: takerFills,
    settlement_exits: settlementExits,
    maker_ratio_pct: makerRatioPct,
    est_fees_paid_usd: Number(estFeesPaidUsd.toFixed(2)),
    fees_today_usd: feesTodayUsd,
    fees_today_maker_usd: Number(feesTodayMakerUsd.toFixed(2)),
    fees_today_taker_usd: Number(feesTodayTakerUsd.toFixed(2)),
    fees_today_pct_of_pnl: feesTodayPctOfPnl,
    maker_savings_usd: Number(makerSavingsUsd.toFixed(2)),
    potential_extra_maker_savings_usd: Number(potentialExtraSavingsUsd.toFixed(2)),
    avg_entry_cents: avgEntryCents,
    by_series: seriesRows,
  };
}
