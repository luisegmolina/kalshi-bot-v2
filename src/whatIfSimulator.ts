import type { TradeRecord } from "./database.js";
import {
  classifyEntryOriginBucket,
  extractTradePnlUsd,
  getAnalyticsLocalDateInfo,
  isClosedTradeSide,
  type OriginBucketKey,
} from "./analytics.js";
import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";

// ============================================================================
// 1. 15-MINUTE ROUND PHASE TIMELINE EVALUATOR
// ============================================================================

export type RoundPhaseKey =
  | "opening_noise"
  | "phase1_open"
  | "phase2_mid"
  | "gamma_lock"
  | "pre_endgame"
  | "endgame_130"
  | "expired";

export interface RoundPhaseTimelineSnapshot {
  minutes_left: number;
  elapsed_minutes: number;
  cursor_pct: number;
  phase_key: RoundPhaseKey;
  phase_label_es: string;
  phase_label_en: string;
  entries_allowed: boolean;
  tone: "warn" | "ok" | "info" | "lock";
  summary_es: string;
}

export function resolveMonotonicRoundMinutesLeft(opts: {
  nowMs?: number;
  closeTimeIso?: string | null;
  fallbackCloseTimeIso?: string | null;
} = {}): number {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const blockMs = 15 * 60 * 1000;
  const utcRemMin = (blockMs - (nowMs % blockMs)) / 60_000;
  const candidates = [opts.closeTimeIso, opts.fallbackCloseTimeIso];
  for (const iso of candidates) {
    if (!iso || typeof iso !== "string") continue;
    const closeMs = Date.parse(iso);
    if (!Number.isFinite(closeMs)) continue;
    const remMin = (closeMs - nowMs) / 60_000;
    // Accept exchange close_time only when inside the active 15m window (0.01..15.15m)
    // and consistent with the canonical UTC 15m block boundary (±0.35m / 21s).
    // Prevents random phase jumps during the first 50s of a new round rollover.
    if (remMin > 0.01 && remMin <= 15.15 && Math.abs(remMin - utcRemMin) <= 0.35) {
      return Number(remMin.toFixed(3));
    }
  }
  return Number(Math.max(0, Math.min(15, utcRemMin)).toFixed(3));
}

export function evaluateRoundPhaseTimeline(
  minutesLeftRaw: number | null | undefined,
  midRoundMinMinutes = 4.0
): RoundPhaseTimelineSnapshot {
  const m = minutesLeftRaw === null || minutesLeftRaw === undefined ? NaN : Number(minutesLeftRaw);
  if (!Number.isFinite(m) || m < 0) {
    return {
      minutes_left: 0,
      elapsed_minutes: 15,
      cursor_pct: 100,
      phase_key: "expired",
      phase_label_es: "Esperando nueva ronda",
      phase_label_en: "Waiting for next round",
      entries_allowed: false,
      tone: "info",
      summary_es: "Sin ventana 15m activa en este segundo.",
    };
  }
  const clamped = Math.max(0, Math.min(15, m));
  const elapsed = Number((15 - clamped).toFixed(2));
  const cursorPct = Number(Math.max(0, Math.min(100, (elapsed / 15) * 100)).toFixed(1));
  const gammaStart = Math.max(3.0, Math.min(7.5, Number(midRoundMinMinutes) || 4.0));

  if (clamped > 13.8) {
    return {
      minutes_left: Number(clamped.toFixed(2)),
      elapsed_minutes: elapsed,
      cursor_pct: cursorPct,
      phase_key: "opening_noise",
      phase_label_es: "Ruido de Apertura",
      phase_label_en: "Opening Noise",
      entries_allowed: false,
      tone: "warn",
      summary_es: "Primeros 72s bloqueados para evitar spreads inflados y latigazos de apertura.",
    };
  }
  if (clamped > 9.5) {
    return {
      minutes_left: Number(clamped.toFixed(2)),
      elapsed_minutes: elapsed,
      cursor_pct: cursorPct,
      phase_key: "phase1_open",
      phase_label_es: "Fase 1 · Apertura +EV",
      phase_label_en: "Phase 1 · Early +EV",
      entries_allowed: true,
      tone: "ok",
      summary_es: "Ventana principal de entrada temprana con mayor valor temporal y liquidez Maker.",
    };
  }
  if (clamped >= gammaStart) {
    return {
      minutes_left: Number(clamped.toFixed(2)),
      elapsed_minutes: elapsed,
      cursor_pct: cursorPct,
      phase_key: "phase2_mid",
      phase_label_es: "Fase 2 · Desarrollo",
      phase_label_en: "Phase 2 · Mid-Round",
      entries_allowed: true,
      tone: "ok",
      summary_es: "Zona de confirmación de tendencia y pullbacks con TP/SL dinámicos.",
    };
  }
  if (clamped > 2.65) {
    return {
      minutes_left: Number(clamped.toFixed(2)),
      elapsed_minutes: elapsed,
      cursor_pct: cursorPct,
      phase_key: "gamma_lock",
      phase_label_es: "Zona Gamma Bloqueada",
      phase_label_en: "Gamma Lockout",
      entries_allowed: false,
      tone: "lock",
      summary_es: "Nuevas compras mid-round bloqueadas por aceleración gamma; solo gestión de salidas.",
    };
  }
  if (clamped > 1.5) {
    return {
      minutes_left: Number(clamped.toFixed(2)),
      elapsed_minutes: elapsed,
      cursor_pct: cursorPct,
      phase_key: "pre_endgame",
      phase_label_es: "Pre-Endgame 2:30",
      phase_label_en: "Pre-Endgame 2:30",
      entries_allowed: true,
      tone: "info",
      summary_es: "Caza-gangas institucional (80–88¢) solo si existe colchón ≥3.2× ATR a favor.",
    };
  }
  return {
    minutes_left: Number(clamped.toFixed(2)),
    elapsed_minutes: elapsed,
    cursor_pct: cursorPct,
    phase_key: "endgame_130",
    phase_label_es: "Endgame Élite 1:30",
    phase_label_en: "Elite Endgame 1:30",
    entries_allowed: clamped >= 0.25,
    tone: "info",
    summary_es: "Ventana de cierre seguro con validación TWAP 60s y probabilidad ≥93%.",
  };
}

// ============================================================================
// 2. TRADE POST-MORTEM EXCURSION METRICS (MFE / MAE / EXIT EFFICIENCY)
// ============================================================================

export interface ReplayCandleLite {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface TradeExcursionMetrics {
  available: boolean;
  entry_spot: number | null;
  exit_spot: number | null;
  peak_favorable_spot: number | null;
  peak_adverse_spot: number | null;
  mfe_pct: number | null;
  mae_pct: number | null;
  hold_seconds: number | null;
  exit_efficiency_pct: number | null;
  candles_in_trade: number;
  verdict_es: string;
}

export function computeTradeExcursionMetrics(params: {
  candles: ReplayCandleLite[];
  entrySide: "yes" | "no";
  entryTsMs: number;
  exitTsMs?: number | null;
  realizedPnlUsd?: number;
  holdToWinNetUsd?: number;
}): TradeExcursionMetrics {
  const { candles, entrySide, entryTsMs, exitTsMs, realizedPnlUsd, holdToWinNetUsd } = params;
  const hasEntryTs = Number.isFinite(entryTsMs) && entryTsMs > 0;
  const safeExitMs =
    exitTsMs !== undefined && exitTsMs !== null && Number.isFinite(exitTsMs) && exitTsMs >= entryTsMs
      ? exitTsMs
      : null;
  const holdSeconds =
    hasEntryTs && safeExitMs !== null ? Math.max(1, Math.round((safeExitMs - entryTsMs) / 1000)) : null;

  // Capture efficiency based on realized PnL vs theoretical win-at-100c ceiling
  let exitEfficiencyPct: number | null = null;
  if (
    typeof realizedPnlUsd === "number" &&
    typeof holdToWinNetUsd === "number" &&
    Number.isFinite(realizedPnlUsd) &&
    Number.isFinite(holdToWinNetUsd) &&
    holdToWinNetUsd > 0.01
  ) {
    exitEfficiencyPct = Number(
      Math.max(-150, Math.min(125, (realizedPnlUsd / holdToWinNetUsd) * 100)).toFixed(1)
    );
  }

  if (!Array.isArray(candles) || candles.length === 0 || !hasEntryTs) {
    return {
      available: false,
      entry_spot: null,
      exit_spot: null,
      peak_favorable_spot: null,
      peak_adverse_spot: null,
      mfe_pct: null,
      mae_pct: null,
      hold_seconds: holdSeconds,
      exit_efficiency_pct: exitEfficiencyPct,
      candles_in_trade: 0,
      verdict_es: "Velas 1m fuera de la ventana de retención de 24h; mostrando métricas de ejecución.",
    };
  }

  const entrySec = Math.floor(entryTsMs / 1000) - 60;
  const endSec = safeExitMs !== null ? Math.ceil(safeExitMs / 1000) + 60 : Math.floor(entryTsMs / 1000) + 15 * 60;

  const sorted = candles
    .filter((c) => Number.isFinite(c.ts) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close))
    .slice()
    .sort((a, b) => a.ts - b.ts);

  const inTrade = sorted.filter((c) => c.ts >= entrySec && c.ts <= endSec);
  const windowCandles = inTrade.length > 0 ? inTrade : sorted;
  if (windowCandles.length === 0) {
    return {
      available: false,
      entry_spot: null,
      exit_spot: null,
      peak_favorable_spot: null,
      peak_adverse_spot: null,
      mfe_pct: null,
      mae_pct: null,
      hold_seconds: holdSeconds,
      exit_efficiency_pct: exitEfficiencyPct,
      candles_in_trade: 0,
      verdict_es: "Sin velas coincidentes durante el trade.",
    };
  }

  const entrySpot = windowCandles[0].open > 0 ? windowCandles[0].open : windowCandles[0].close;
  const exitSpot = windowCandles[windowCandles.length - 1].close;
  if (!(entrySpot > 0)) {
    return {
      available: false,
      entry_spot: null,
      exit_spot: null,
      peak_favorable_spot: null,
      peak_adverse_spot: null,
      mfe_pct: null,
      mae_pct: null,
      hold_seconds: holdSeconds,
      exit_efficiency_pct: exitEfficiencyPct,
      candles_in_trade: windowCandles.length,
      verdict_es: "Precio spot de entrada no válido.",
    };
  }

  let maxHigh = windowCandles[0].high;
  let minLow = windowCandles[0].low;
  for (const c of windowCandles) {
    if (c.high > maxHigh) maxHigh = c.high;
    if (c.low < minLow) minLow = c.low;
  }

  // For YES, favorable = price moving UP; for NO, favorable = price moving DOWN
  const isYes = entrySide === "yes";
  const peakFavorable = isYes ? maxHigh : minLow;
  const peakAdverse = isYes ? minLow : maxHigh;

  const mfePct = Number(
    Math.max(0, isYes ? ((maxHigh - entrySpot) / entrySpot) * 100 : ((entrySpot - minLow) / entrySpot) * 100).toFixed(3)
  );
  const maePct = Number(
    Math.max(0, isYes ? ((entrySpot - minLow) / entrySpot) * 100 : ((maxHigh - entrySpot) / entrySpot) * 100).toFixed(3)
  );

  let verdictEs = "";
  if (exitEfficiencyPct !== null && exitEfficiencyPct >= 75) {
    verdictEs = `Salida muy eficiente: capturaste ${exitEfficiencyPct}% del recorrido máximo con MAE controlado (${maePct.toFixed(2)}%).`;
  } else if (mfePct > maePct * 1.5 && (realizedPnlUsd ?? 0) < 0) {
    verdictEs = `La operación llegó a ir +${mfePct.toFixed(2)}% a favor antes de girar; un Trailing/BE más temprano protegía ganancia.`;
  } else if (maePct > mfePct * 1.8 && (realizedPnlUsd ?? 0) < 0) {
    verdictEs = `Presión adversa desde el inicio (MAE ${maePct.toFixed(2)}% vs MFE ${mfePct.toFixed(2)}%); timing de entrada exigía mayor confirmación.`;
  } else {
    verdictEs = `Excursión equilibrada: MFE +${mfePct.toFixed(2)}% frente a MAE -${maePct.toFixed(2)}% durante ${windowCandles.length} vela(s) 1m.`;
  }

  return {
    available: true,
    entry_spot: entrySpot,
    exit_spot: exitSpot,
    peak_favorable_spot: peakFavorable,
    peak_adverse_spot: peakAdverse,
    mfe_pct: mfePct,
    mae_pct: maePct,
    hold_seconds: holdSeconds,
    exit_efficiency_pct: exitEfficiencyPct,
    candles_in_trade: windowCandles.length,
    verdict_es: verdictEs,
  };
}

// ============================================================================
// 3. WHAT-IF SENSITIVITY SIMULATOR OVER REAL CLOSED TRADES
// ============================================================================

export interface WhatIfOptions {
  origin_filter?: "all" | OriginBucketKey;
  series_filter?: string; // "" or "ALL" = all series
  exclude_losing_series?: boolean;
  exclude_losing_hours?: boolean;
  sim_sl_cap_cents?: number; // 0 = no simulated cap; e.g. 12 = cap loss at 12c/contract
  sim_maker_fees?: boolean; // estimate fee delta converting Taker exits/entries to Maker 1.75%
}

export interface WhatIfMetricsSnapshot {
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;
  total_pnl_usd: number;
  expectancy_usd: number;
  max_drawdown_usd: number;
}

export interface WhatIfSimulationResult {
  mode: string;
  options: Required<WhatIfOptions>;
  actual: WhatIfMetricsSnapshot;
  simulated: WhatIfMetricsSnapshot;
  delta_pnl_usd: number;
  delta_win_rate: number;
  delta_drawdown_usd: number;
  fee_savings_usd: number;
  sl_savings_usd: number;
  filtered_out_trades: number;
  excluded_series: string[];
  excluded_hours: number[];
  available_series: string[];
  summary_es: string;
}

function summarizeTradePnls(pnls: number[]): WhatIfMetricsSnapshot {
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let peak = 0;
  let maxDd = 0;

  for (const p of pnls) {
    if (p > 0.005) {
      wins++;
      grossWin += p;
    } else if (p < -0.005) {
      losses++;
      grossLoss += Math.abs(p);
    }
    cum += p;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
  }

  const decided = wins + losses;
  const winRate = decided > 0 ? Number(((wins / decided) * 100).toFixed(1)) : 0;
  const pf =
    grossLoss > 0
      ? Number((grossWin / grossLoss).toFixed(2))
      : grossWin > 0
      ? 99.0
      : 0;
  const totalPnl = Number(cum.toFixed(2));
  const expectancy = pnls.length > 0 ? Number((cum / pnls.length).toFixed(2)) : 0;

  return {
    trades: pnls.length,
    wins,
    losses,
    win_rate: winRate,
    profit_factor: pf,
    total_pnl_usd: totalPnl,
    expectancy_usd: expectancy,
    max_drawdown_usd: Number(maxDd.toFixed(2)),
  };
}

export function simulateWhatIfOnTrades(
  trades: TradeRecord[],
  mode: string,
  userId = 1,
  rawOptions: WhatIfOptions = {}
): WhatIfSimulationResult {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();

  const opts: Required<WhatIfOptions> = {
    origin_filter:
      rawOptions.origin_filter === "manual" ||
      rawOptions.origin_filter === "bot_endgame" ||
      rawOptions.origin_filter === "bot_midround"
        ? rawOptions.origin_filter
        : "all",
    series_filter: String(rawOptions.series_filter || "ALL").trim().toUpperCase() || "ALL",
    exclude_losing_series: Boolean(rawOptions.exclude_losing_series),
    exclude_losing_hours: Boolean(rawOptions.exclude_losing_hours),
    sim_sl_cap_cents: Math.max(0, Math.min(60, Math.trunc(Number(rawOptions.sim_sl_cap_cents || 0)))),
    sim_maker_fees: Boolean(rawOptions.sim_maker_fees),
  };

  const modeTrades = trades.filter(
    (r) => r.user_id === uid && String(r.mode || "").toLowerCase() === modeLower
  );

  const entryByTicker = new Map<string, { origin: OriginBucketKey; priceCents: number; isMaker: boolean }>();
  for (const r of modeTrades) {
    if (isClosedTradeSide(r.side)) continue;
    const tk = String(r.ticker || "").trim();
    if (!tk) continue;
    const txt = String(r.reason || "").toUpperCase();
    entryByTicker.set(tk, {
      origin: classifyEntryOriginBucket(r.reason),
      priceCents: Math.max(1, Math.min(99, Number(r.price_cents || 50))),
      isMaker: txt.includes("MAKER") || txt.includes("POST-ONLY") || txt.includes("LIMIT"),
    });
  }

  const closedRows = modeTrades
    .filter((r) => isClosedTradeSide(r.side))
    .slice()
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const seriesTotals = new Map<string, number>();
  const hourTotals = new Map<number, { trades: number; pnl: number }>();
  const seriesSet = new Set<string>();

  for (const r of closedRows) {
    const sKey = String(r.ticker || "").split("-")[0].trim().toUpperCase();
    const pnl = extractTradePnlUsd(r);
    if (sKey) {
      seriesSet.add(sKey);
      seriesTotals.set(sKey, (seriesTotals.get(sKey) || 0) + pnl);
    }
    const ms = Date.parse(r.created_at || "");
    if (Number.isFinite(ms)) {
      const hr = getAnalyticsLocalDateInfo(new Date(ms)).hour;
      const cur = hourTotals.get(hr) || { trades: 0, pnl: 0 };
      cur.trades += 1;
      cur.pnl += pnl;
      hourTotals.set(hr, cur);
    }
  }

  const excludedSeries: string[] = [];
  if (opts.exclude_losing_series) {
    for (const [sKey, total] of seriesTotals.entries()) {
      if (total < -0.01) excludedSeries.push(sKey);
    }
  }
  const excludedSeriesSet = new Set(excludedSeries);

  const excludedHours: number[] = [];
  if (opts.exclude_losing_hours) {
    for (const [hr, st] of hourTotals.entries()) {
      if (st.trades >= 2 && st.pnl < -0.01) excludedHours.push(hr);
    }
  }
  excludedHours.sort((a, b) => a - b);
  const excludedHoursSet = new Set(excludedHours);

  const actualPnls: number[] = [];
  const simPnls: number[] = [];
  let feeSavingsUsd = 0;
  let slSavingsUsd = 0;
  let filteredOut = 0;

  for (const r of closedRows) {
    const basePnl = extractTradePnlUsd(r);
    actualPnls.push(basePnl);

    const tk = String(r.ticker || "").trim();
    const sKey = tk.split("-")[0].trim().toUpperCase();
    const entryMeta = entryByTicker.get(tk);
    const origin = entryMeta ? entryMeta.origin : classifyEntryOriginBucket(r.reason);

    if (opts.origin_filter !== "all" && origin !== opts.origin_filter) {
      filteredOut++;
      continue;
    }
    if (opts.series_filter !== "ALL" && sKey !== opts.series_filter) {
      filteredOut++;
      continue;
    }
    if (excludedSeriesSet.has(sKey)) {
      filteredOut++;
      continue;
    }
    const ms = Date.parse(r.created_at || "");
    if (Number.isFinite(ms)) {
      const hr = getAnalyticsLocalDateInfo(new Date(ms)).hour;
      if (excludedHoursSet.has(hr)) {
        filteredOut++;
        continue;
      }
    }

    let adjPnl = basePnl;
    const cts = Math.max(1, Math.trunc(Number(r.contracts || 1)));
    const exitPx = Math.max(1, Math.min(99, Number(r.price_cents || 50)));
    const entryPx = entryMeta ? entryMeta.priceCents : exitPx;

    // Simulated SL loss cap per contract (does not alter winning trades)
    if (opts.sim_sl_cap_cents > 0 && adjPnl < 0) {
      const sideUp = String(r.side || "").toUpperCase();
      const isSettleLoss = sideUp.includes("SETTLE LOSS");
      const maxCapLossUsd = Number(((opts.sim_sl_cap_cents * cts) / 100).toFixed(2));
      // For binary contracts, SL cap only applies meaningfully when entry wasn't settled instantaneously at 0c with zero exit liquidity
      const capFactor = isSettleLoss ? 1.15 : 1.0;
      const flooredLoss = -Number((maxCapLossUsd * capFactor).toFixed(2));
      if (adjPnl < flooredLoss) {
        slSavingsUsd += flooredLoss - adjPnl;
        adjPnl = flooredLoss;
      }
    }

    // Simulated 100% Maker fee upgrade (7% Taker -> 1.75% Maker on entry and non-settlement exit)
    if (opts.sim_maker_fees) {
      const sideUp = String(r.side || "").toUpperCase();
      const isSettlement = sideUp.includes("SETTLE");
      const entryWasMaker = entryMeta ? entryMeta.isMaker : false;
      const reasonUp = String(r.reason || "").toUpperCase();
      const exitWasMaker =
        isSettlement ||
        sideUp.includes("(TP") ||
        reasonUp.includes("MAKER") ||
        reasonUp.includes("POST-ONLY");

      let savedCentsPerCt = 0;
      if (!entryWasMaker) {
        savedCentsPerCt += Math.max(0, kalshiTakerFeeCents(entryPx) - kalshiMakerFeeCents(entryPx));
      }
      if (!exitWasMaker) {
        savedCentsPerCt += Math.max(0, kalshiTakerFeeCents(exitPx) - kalshiMakerFeeCents(exitPx));
      }
      const savedUsd = (savedCentsPerCt * cts) / 100;
      if (savedUsd > 0) {
        feeSavingsUsd += savedUsd;
        adjPnl += savedUsd;
      }
    }

    simPnls.push(Number(adjPnl.toFixed(2)));
  }

  const actual = summarizeTradePnls(actualPnls);
  const simulated = summarizeTradePnls(simPnls);
  const deltaPnl = Number((simulated.total_pnl_usd - actual.total_pnl_usd).toFixed(2));
  const deltaWr = Number((simulated.win_rate - actual.win_rate).toFixed(1));
  const deltaDd = Number((actual.max_drawdown_usd - simulated.max_drawdown_usd).toFixed(2));

  let summaryEs = "";
  if (actual.trades === 0) {
    summaryEs = "Aún no hay operaciones cerradas en este modo para simular escenarios.";
  } else if (deltaPnl > 0.01) {
    summaryEs = `Este escenario habría mejorado tu PnL en +$${deltaPnl.toFixed(2)} USD (${simulated.trades} trades, WR ${simulated.win_rate.toFixed(1)}%).`;
  } else if (deltaPnl < -0.01) {
    summaryEs = `Este filtro habría reducido tu PnL en $${deltaPnl.toFixed(2)} USD (${simulated.trades} trades); conviene mantener la configuración actual.`;
  } else {
    summaryEs = `Sin impacto material en el PnL neto con los filtros seleccionados (${simulated.trades} trades evaluados).`;
  }

  return {
    mode: modeLower,
    options: opts,
    actual,
    simulated,
    delta_pnl_usd: deltaPnl,
    delta_win_rate: deltaWr,
    delta_drawdown_usd: deltaDd,
    fee_savings_usd: Number(feeSavingsUsd.toFixed(2)),
    sl_savings_usd: Number(slSavingsUsd.toFixed(2)),
    filtered_out_trades: filteredOut,
    excluded_series: excludedSeries.sort(),
    excluded_hours: excludedHours,
    available_series: Array.from(seriesSet).sort(),
    summary_es: summaryEs,
  };
}
