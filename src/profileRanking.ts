/**
 * profileRanking.ts — Parte 1, tareas 1/2/4/10.
 *
 * UNA SOLA MÉTRICA Y UNA SOLA VENTANA: todos los perfiles se rankean con lo
 * mismo — PnL neto por ronda tras comisiones, con profit factor y max
 * drawdown como control — sobre los mismos mercados, el mismo periodo y el
 * mismo tamaño de orden. El backtest, las reglas y Gemini leen de este ranking.
 *
 * MÍNIMO DE MUESTRA: ningún ranking es válido con menos de 30 trades por
 * perfil (objetivo 50) ni con menos de 7 días de datos. Por debajo del
 * mínimo el perfil NO se rankea: se muestra "DATOS INSUFICIENTES" y no puede
 * ser propuesto por ningún método. Con 0 trades se muestra "sin datos".
 *
 * DUPLICADOS (tarea 10): dos filas con números idénticos en una corrida se
 * marcan como duplicado empírico (`duplicate_of`) y se cuentan una sola vez.
 * Además, un preset puede declarar `backtest_alias_of` (ver presets.ts):
 * mismo motor de simulación con otro nombre (p. ej. ganar_ronda comparte la
 * rama de simulación de ai_hibrido; solo difiere el veto IA en vivo, que el
 * backtest no simula).
 */
import { PRESETS_CFG } from "./presets.js";
import type { Regime, RegimeFilter } from "./regime.js";

export const MIN_TRADES_FOR_RANKING = 30;
export const TARGET_TRADES_FOR_RANKING = 50;
export const MIN_WINDOW_HOURS = 168; // 7 días
export const DEFAULT_RANKING_HOURS = 168;
export const STABILITY_SIZES_USD = [25, 50, 100] as const;

export interface BacktestRowInput {
  key: string;
  label: string;
  strategy?: string;
  prob_model?: string;
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  net_pnl: number;
  profit_factor: number;
  max_drawdown: number;
  blocks: number;
  fees_usd?: number;
  avg_entry?: number;
}

export type RankedRowStatus = "ranked" | "insufficient_data" | "no_data";

export interface RankedRow extends BacktestRowInput {
  /** PnL neto por ronda (15m) tras comisiones: LA métrica única del ranking. */
  pnl_per_round: number;
  /** Intervalo de confianza Wilson 95% del win rate, en puntos porcentuales. */
  win_rate_ci_low: number;
  win_rate_ci_high: number;
  status: RankedRowStatus;
  status_reason: string;
  /** Clave del perfil canónico cuando esta fila es un duplicado empírico. */
  duplicate_of: string | null;
  duplicate_note: string | null;
  /** Alias estático declarado en presets.ts (mismo motor de simulación). */
  backtest_alias_of: string | null;
  /** Controles: PF < 1 o drawdown desproporcionado frente al PnL. */
  pf_flag: boolean;
  dd_flag: boolean;
}

export type RankingVerdict = "WINNER" | "INSUFFICIENT_DATA" | "NO_PROFITABLE_WINNER";

export interface ProfileRanking {
  /** Métrica única: PnL neto por ronda. Ventana y tamaño en `window`. */
  metric: "net_pnl_per_round";
  window: {
    hours: number;
    window_start: string | null;
    window_end: string | null;
    frozen_at: string | null;
    usd_per_trade: number;
    series_ticker: string;
    /**
     * Régimen del que salió este ranking (por régimen): "weekday",
     * "weekend" o "all" (mezclado). Opcional por compatibilidad con
     * rankings construidos antes del cambio; un ranking sin régimen NO
     * puede autorizar un cambio de perfil (ver profileHierarchy.ts).
     */
    regime?: RegimeFilter;
  };
  rows: RankedRow[];
  ranked_count: number;
  insufficient_count: number;
  no_data_count: number;
  duplicate_count: number;
  winner_key: string | null;
  winner_label: string | null;
  verdict: RankingVerdict;
  verdict_reason: string;
  generated_at: string;
}

/** Intervalo de Wilson (95%) para una proporción, en puntos porcentuales. */
export function wilsonWinRateCI(wins: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 0];
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  const lo = Math.max(0, (center - spread) / denom) * 100;
  const hi = Math.min(1, (center + spread) / denom) * 100;
  return [Number(lo.toFixed(1)), Number(hi.toFixed(1))];
}

function rowKey(r: BacktestRowInput): string {
  return [
    r.trades,
    r.wins,
    r.losses,
    Number(r.net_pnl ?? 0).toFixed(2),
    Number(r.profit_factor ?? 0).toFixed(2),
    Number(r.max_drawdown ?? 0).toFixed(2),
  ].join("|");
}

/**
 * Rankea filas de backtest con una sola métrica. Los duplicados empíricos
 * (mismos números exactos) se agrupan bajo la primera clave; el ranking
 * cuenta cada comportamiento distinto una sola vez.
 */
export function rankProfiles(
  rows: BacktestRowInput[],
  window: ProfileRanking["window"]
): ProfileRanking {
  // Dedup en dos pasadas: los presets son canónicos; "Tu Config Actual" no
  // es un perfil rankeable, así que si coincide con un preset, es LA ACTUAL
  // la que se marca como duplicado del preset (y no al revés).
  const seen = new Map<string, string>();
  for (const r of rows) {
    if (r.key === "current") continue;
    // Dos filas con 0 trades no son "el mismo comportamiento": simplemente
    // no operaron, cada una por sus propios filtros. Solo se agrupan filas
    // que realmente operaron y dieron los mismos números.
    if (Number(r.trades || 0) <= 0) continue;
    const fp = rowKey(r);
    if (!seen.has(fp)) seen.set(fp, r.key);
  }
  let duplicateCount = 0;
  const ranked: RankedRow[] = rows.map((r) => {
    const blocks = Math.max(1, Number(r.blocks || 0));
    const pnlPerRound = Number((Number(r.net_pnl ?? 0) / blocks).toFixed(4));
    const [ciLow, ciHigh] = wilsonWinRateCI(Number(r.wins || 0), Number(r.trades || 0));
    const aliasOf = PRESETS_CFG[r.key]?.backtest_alias_of ?? null;

    let status: RankedRowStatus;
    let reason: string;
    if (Number(r.trades || 0) <= 0) {
      status = "no_data";
      reason = "sin datos: 0 trades en la ventana";
    } else if (Number(r.trades || 0) < MIN_TRADES_FOR_RANKING) {
      status = "insufficient_data";
      reason = `DATOS INSUFICIENTES: ${r.trades} trades < mínimo ${MIN_TRADES_FOR_RANKING} (objetivo ${TARGET_TRADES_FOR_RANKING})`;
    } else {
      status = "ranked";
      reason = `${r.trades} trades ≥ mínimo ${MIN_TRADES_FOR_RANKING}`;
    }

    const fingerprint = rowKey(r);
    let duplicateOf: string | null = null;
    let duplicateNote: string | null = null;
    const canonical = Number(r.trades || 0) > 0 ? seen.get(fingerprint) : undefined;
    if (canonical && canonical !== r.key) {
      duplicateOf = canonical;
      duplicateCount++;
      duplicateNote =
        r.key === "current"
          ? `Tu Config Actual es el mismo perfil que ${PRESETS_CFG[canonical]?.label || canonical} (números idénticos en esta corrida): no se cuenta dos veces`
          : `Mismo comportamiento que ${PRESETS_CFG[canonical]?.label || canonical} (números idénticos en esta corrida)`;
    }
    if (aliasOf && !duplicateNote) {
      duplicateNote = `Mismo motor de simulación que ${PRESETS_CFG[aliasOf]?.label || aliasOf} (solo difiere el veto IA en vivo, no simulado en backtest)`;
    }

    return {
      ...r,
      pnl_per_round: pnlPerRound,
      win_rate_ci_low: ciLow,
      win_rate_ci_high: ciHigh,
      status,
      status_reason: reason,
      duplicate_of: duplicateOf,
      duplicate_note: duplicateNote,
      backtest_alias_of: aliasOf,
      pf_flag: Number(r.profit_factor ?? 0) < 1,
      dd_flag:
        Number(r.max_drawdown ?? 0) > 0 &&
        Number(r.net_pnl ?? 0) > 0 &&
        Number(r.max_drawdown ?? 0) > 2 * Number(r.net_pnl ?? 0),
    };
  });

  // Orden único: PnL neto por ronda desc; PF y MaxDD como desempate/control.
  // Los duplicados empíricos y "Tu Config Actual" no compiten: la fila
  // canónica representa al grupo (la "current" nunca es ganadora del ranking).
  const contenders = ranked.filter((r) => r.status === "ranked" && !r.duplicate_of && r.key !== "current");
  contenders.sort(
    (a, b) =>
      b.pnl_per_round - a.pnl_per_round ||
      b.profit_factor - a.profit_factor ||
      a.max_drawdown - b.max_drawdown
  );

  const insufficientCount = ranked.filter((r) => r.status === "insufficient_data").length;
  const noDataCount = ranked.filter((r) => r.status === "no_data").length;
  const rankedCount = ranked.filter((r) => r.status === "ranked").length;

  let winner: RankedRow | null = null;
  let verdict: RankingVerdict;
  let verdictReason: string;
  if (window.hours < MIN_WINDOW_HOURS) {
    verdict = "INSUFFICIENT_DATA";
    verdictReason = `Ventana de ${window.hours}h < mínimo ${MIN_WINDOW_HOURS}h (7 días): vista rápida, no válida para coronar un ganador`;
  } else if (contenders.length === 0) {
    verdict = "INSUFFICIENT_DATA";
    verdictReason = `Ningún perfil llega al mínimo de ${MIN_TRADES_FOR_RANKING} trades en ${window.hours}h: DATOS INSUFICIENTES, sin ganador`;
  } else if (contenders[0].pnl_per_round <= 0 || contenders[0].profit_factor < 1) {
    verdict = "NO_PROFITABLE_WINNER";
    verdictReason = `El mejor perfil rankeado (${contenders[0].label}) no es rentable (PnL/ronda $${contenders[0].pnl_per_round.toFixed(4)}, PF ${contenders[0].profit_factor}): sin ganador rentable`;
  } else {
    winner = contenders[0];
    verdict = "WINNER";
    verdictReason = `${winner.label}: PnL/ronda $${winner.pnl_per_round.toFixed(4)} · ${winner.trades} trades · WR ${winner.win_rate}% (IC95 ${winner.win_rate_ci_low}–${winner.win_rate_ci_high}%) · PF ${winner.profit_factor} · MaxDD $${winner.max_drawdown}`;
  }

  return {
    metric: "net_pnl_per_round",
    window,
    rows: ranked,
    ranked_count: rankedCount,
    insufficient_count: insufficientCount,
    no_data_count: noDataCount,
    duplicate_count: duplicateCount,
    winner_key: winner ? winner.key : null,
    winner_label: winner ? winner.label : null,
    verdict,
    verdict_reason: verdictReason,
    generated_at: new Date().toISOString(),
  };
}

export type SizeStabilityVerdict = "STABLE" | "SIN GANADOR ESTABLE" | "DATOS INSUFICIENTES";

export interface SizeStabilityAssessment {
  verdict: SizeStabilityVerdict;
  winner_by_size: Record<string, string | null>;
  winner_label_by_size: Record<string, string | null>;
  reason: string;
}

/**
 * Estabilidad ante el tamaño (tarea 4): el ranking se evalúa al tamaño que
 * el bot usa en vivo y se prueba a $25, $50 y $100. Si el ganador cambia
 * con el tamaño, el reporte dice "SIN GANADOR ESTABLE" en vez de coronar a uno.
 */
export function assessSizeStability(
  rankingsBySize: Record<string, ProfileRanking>
): SizeStabilityAssessment {
  const winnerBySize: Record<string, string | null> = {};
  const winnerLabelBySize: Record<string, string | null> = {};
  for (const [size, ranking] of Object.entries(rankingsBySize)) {
    winnerBySize[size] = ranking.winner_key;
    winnerLabelBySize[size] = ranking.winner_label;
  }
  const winners = Object.values(winnerBySize);
  const allInsufficient = winners.every((w) => w === null);
  if (allInsufficient) {
    return {
      verdict: "DATOS INSUFICIENTES",
      winner_by_size: winnerBySize,
      winner_label_by_size: winnerLabelBySize,
      reason: "Ningún tamaño produce un ganador válido (datos insuficientes en todos)",
    };
  }
  const distinct = new Set(winners.filter((w) => w !== null));
  if (distinct.size <= 1) {
    const sole = [...distinct][0] ?? null;
    return {
      verdict: "STABLE",
      winner_by_size: winnerBySize,
      winner_label_by_size: winnerLabelBySize,
      reason: sole
        ? `Ganador estable ante el tamaño: ${winnerLabelBySize[Object.keys(winnerLabelBySize)[0]]} en todos los tamaños evaluados`
        : "Sin ganador rentable en ningún tamaño (estable)",
    };
  }
  const detail = Object.entries(winnerLabelBySize)
    .map(([size, label]) => `${size}: ${label || "sin ganador"}`)
    .join(" · ");
  return {
    verdict: "SIN GANADOR ESTABLE",
    winner_by_size: winnerBySize,
    winner_label_by_size: winnerLabelBySize,
    reason: `El ganador cambia con el tamaño (${detail}): NO se corona ningún perfil`,
  };
}

export type RegimeStabilityVerdict = "STABLE" | "SIN GANADOR ESTABLE" | "DATOS INSUFICIENTES";

export interface RegimeStabilityAssessment {
  /** Ganador por régimen (null = ese régimen no tiene ganador válido). */
  winner_by_regime: Record<Regime, string | null>;
  winner_label_by_regime: Record<Regime, string | null>;
  verdict: RegimeStabilityVerdict;
  reason: string;
}

/**
 * Estabilidad POR RÉGIMEN: el veredicto "SIN GANADOR ESTABLE" es por
 * régimen. Si el ganador de semana y el de fin de semana son distintos,
 * NO hay un ganador único: cada régimen usa el suyo y nunca se corona a
 * un perfil con números mezclados. Si un régimen no tiene ganador válido,
 * ese régimen queda como "sin ganador" (su ranking lo explica).
 */
export function assessRegimeStability(
  rankingsByRegime: Partial<Record<Regime, ProfileRanking | null>>
): RegimeStabilityAssessment {
  const winnerByRegime: Record<Regime, string | null> = {
    weekday: rankingsByRegime.weekday?.winner_key ?? null,
    weekend: rankingsByRegime.weekend?.winner_key ?? null,
  };
  const winnerLabelByRegime: Record<Regime, string | null> = {
    weekday: rankingsByRegime.weekday?.winner_label ?? null,
    weekend: rankingsByRegime.weekend?.winner_label ?? null,
  };
  const present = (Object.values(winnerByRegime).filter((w): w is string => w !== null));
  if (present.length === 0) {
    return {
      verdict: "DATOS INSUFICIENTES",
      winner_by_regime: winnerByRegime,
      winner_label_by_regime: winnerLabelByRegime,
      reason:
        "Ningún régimen tiene ganador válido (semana: " +
        (rankingsByRegime.weekday?.verdict_reason ?? "sin ranking") +
        "; fin de semana: " +
        (rankingsByRegime.weekend?.verdict_reason ?? "sin ranking") +
        ")",
    };
  }
  const distinct = new Set(present);
  if (distinct.size <= 1) {
    const sole = present[0];
    const missing = (Object.entries(winnerByRegime) as Array<[Regime, string | null]>)
      .filter(([, w]) => w === null)
      .map(([r]) => (r === "weekday" ? "semana" : "fin de semana"));
    return {
      verdict: "STABLE",
      winner_by_regime: winnerByRegime,
      winner_label_by_regime: winnerLabelByRegime,
      reason:
        `Ganador estable entre regímenes: ${winnerLabelByRegime.weekday ?? winnerLabelByRegime.weekend} (${sole})` +
        (missing.length ? `; sin ganador válido en: ${missing.join(", ")} (ese régimen no cambia de perfil)` : ""),
    };
  }
  return {
    verdict: "SIN GANADOR ESTABLE",
    winner_by_regime: winnerByRegime,
    winner_label_by_regime: winnerLabelByRegime,
    reason:
      `El ganador cambia con el régimen (semana: ${winnerLabelByRegime.weekday ?? "sin ganador"}; ` +
      `fin de semana: ${winnerLabelByRegime.weekend ?? "sin ganador"}): cada régimen usa su propio ganador, nunca uno mezclado`,
  };
}

// ---------------------------------------------------------------------------
// Caché en memoria del último ranking (para que el asesor Gemini y el
// auto-switch lean del MISMO ranking que el backtest). Sin persistencia en
// base de datos a propósito: database.ts lo gestiona otro agente; si hace
// falta una tabla, queda como pendiente documentado, no implementado aquí.
// ---------------------------------------------------------------------------
export interface LastRankingCache {
  ranking: ProfileRanking;
  stability: SizeStabilityAssessment | null;
  stored_at: string;
}

let lastRankingCache: LastRankingCache | null = null;

export function rememberBacktestRanking(
  ranking: ProfileRanking,
  stability: SizeStabilityAssessment | null = null
): void {
  lastRankingCache = { ranking, stability, stored_at: new Date().toISOString() };
}

export function getLastBacktestRanking(): LastRankingCache | null {
  return lastRankingCache;
}

export function clearLastBacktestRanking(): void {
  lastRankingCache = null;
}
