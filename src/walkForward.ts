/**
 * walkForward.ts — Parte 1, tarea 9: validación fuera de muestra, POR RÉGIMEN.
 *
 * Elige el perfil con los días 1–6 y lo prueba en el día 7, avanzando la
 * ventana un día cada vez. El día de test NUNCA está en la ventana de
 * selección (sin fuga): el slice de entrenamiento es estrictamente
 * `ts < test_start` y el de test es `[test_start, test_end)`.
 *
 * POR RÉGIMEN (30-nov-2026, lo señaló Luis): el día de test y su ventana
 * de entrenamiento deben ser del MISMO régimen en America/Chicago. El
 * walk-forward del 30-nov 01:39 mezcló un test en sábado 28-nov con un
 * entrenamiento casi todo de días de semana (dom 22–vie 27) y el veredicto
 * "NO PERSISTE" era ruido, no evidencia: el mercado se comporta distinto
 * de lunes a viernes que en fin de semana. Aquí NUNCA se mezclan: cada
 * régimen tiene sus propios folds, su propio veredicto y su propio PnL
 * medio. Si un régimen no tiene suficientes días de ese régimen, su
 * veredicto es "DATOS INSUFICIENTES" en vez de tomar prestados días del
 * otro régimen.
 *
 * UMBRAL MÍNIMO POR RÉGIMEN: un fold necesita `trainDays` días completos
 * del mismo régimen antes del día de test (por defecto 6 + 1 = 7 días del
 * régimen). Con el mínimo absoluto MIN_TRAIN_DAYS_PER_REGIME = 3, un
 * régimen necesita al menos 4 días propios para el primer fold. Consecuencia
 * práctica: con trainDays=6, el fin de semana necesita ~3,5 semanas de
 * datos (7 días de fin de semana) para validar; con la ventana máxima
 * actual de 14 días el veredicto de fin de semana será casi siempre
 * "DATOS INSUFICIENTES" — y eso es lo correcto, no un fallo: no se puede
 * validar el fin de semana con 4 días.
 *
 * Si el ranking no persiste fuera de muestra, el veredicto lo dice
 * explícitamente: el método de selección es ruido y no debe usarse para
 * cambiar el perfil.
 */
import { simulatePreset, type HistCandleLike } from "./backtester.js";
import { rankProfiles, MIN_TRADES_FOR_RANKING, type ProfileRanking } from "./profileRanking.js";
import { getChicagoDayKey, getRegime, type Regime } from "./regime.js";
import type { BotConfig } from "./database.js";

/** Mínimo absoluto de días de entreno del mismo régimen por fold. */
export const MIN_TRAIN_DAYS_PER_REGIME = 3;

export interface WalkForwardSimConfig {
  key: string;
  label: string;
  simCfg: Partial<BotConfig>;
  fixedContracts: number;
  startBalance: number;
}

export interface WalkForwardFold {
  fold: number;
  /** Régimen de este fold: entreno y test son del mismo régimen. */
  regime: Regime;
  /** Día de test en America/Chicago ("YYYY-MM-DD"). */
  test_day: string;
  /** Días del régimen usados en el entreno de este fold. */
  train_days_regime: number;
  train_start: string;
  train_end: string;
  test_start: string;
  test_end: string;
  train_candles: number;
  test_candles: number;
  train_status: "ok" | "insufficient_data";
  chosen_key: string | null;
  chosen_label: string | null;
  chosen_train_pnl_per_round: number | null;
  chosen_test_net_pnl: number | null;
  chosen_test_trades: number;
  active_key: string;
  active_label: string | null;
  active_test_net_pnl: number | null;
  active_test_trades: number;
  /** PnL del elegido menos PnL del activo en el día de test. */
  outperformance_usd: number | null;
}

export type WalkForwardVerdict = "PERSISTE" | "NO PERSISTE (RUIDO)" | "DATOS INSUFICIENTES";

/** Veredicto y números de UN régimen (nunca mezclados con el otro). */
export interface WalkForwardRegimeResult {
  regime: Regime;
  /** Días de entreno por fold en este régimen. */
  train_days: number;
  test_days: number;
  /** Días distintos de este régimen presentes en la ventana. */
  regime_days_in_window: number;
  folds: WalkForwardFold[];
  folds_with_valid_train: number;
  folds_chosen_beats_active: number;
  mean_test_pnl_chosen: number | null;
  mean_test_pnl_active: number | null;
  verdict: WalkForwardVerdict;
  verdict_reason: string;
}

export interface WalkForwardResult {
  train_days: number;
  test_days: number;
  /** Veredictos separados por régimen: la única lectura válida. */
  by_regime: { weekday: WalkForwardRegimeResult; weekend: WalkForwardRegimeResult };
  /** Todos los folds de ambos regímenes, cada uno con su `regime`. */
  folds: WalkForwardFold[];
  folds_with_valid_train: number;
  folds_chosen_beats_active: number;
  /**
   * NUNCA se calculan medias mezcladas: un solo número con semana y fin
   * de semana juntos es justo el error que corrige este módulo. Las medias
   * viven en by_regime.{weekday,weekend}.mean_test_pnl_*.
   */
  mean_test_pnl_chosen: null;
  mean_test_pnl_active: null;
  verdict: WalkForwardVerdict;
  verdict_reason: string;
  generated_at: string;
}

function iso(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString();
}

function meanOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
}

/**
 * Corre el walk-forward POR RÉGIMEN sobre velas 1m ya congeladas (misma
 * ventana que el backtest). `activeKey` es el perfil que estaba activo
 * (comparación). Las velas se agrupan por día en America/Chicago; cada
 * fold entrena solo con días del régimen del día de test.
 */
export function runWalkForward(
  candles: HistCandleLike[],
  simConfigs: WalkForwardSimConfig[],
  opts: {
    seriesTicker: string;
    hours: number;
    usdPerTrade: number;
    activeKey: string;
    trainDays?: number;
    testDays?: number;
  }
): WalkForwardResult {
  const trainDays = Math.max(MIN_TRAIN_DAYS_PER_REGIME, Math.trunc(opts.trainDays ?? 6));
  const testDays = Math.max(1, Math.trunc(opts.testDays ?? 1));
  const sorted = [...candles].sort((a, b) => a.ts - b.ts);

  // Agrupar por día en America/Chicago (nunca por UTC ni por rebanadas
  // de 24h desde el inicio de la ventana: el régimen es del día).
  const byDay = new Map<string, HistCandleLike[]>();
  for (const c of sorted) {
    const dayKey = getChicagoDayKey(c.ts * 1000);
    const arr = byDay.get(dayKey) || [];
    arr.push(c);
    byDay.set(dayKey, arr);
  }
  const days = [...byDay.keys()].sort();

  const regimeResults: { weekday: WalkForwardRegimeResult; weekend: WalkForwardRegimeResult } = {
    weekday: runRegimeWalkForward("weekday"),
    weekend: runRegimeWalkForward("weekend"),
  };

  function runRegimeWalkForward(regime: Regime): WalkForwardRegimeResult {
    // El régimen de un día es el de sus propias velas (el day_key ya se
    // calculó en America/Chicago); no se reconstruye con offsets fijos.
    const regimeDays = days.filter((d) => getRegime((byDay.get(d)![0].ts) * 1000) === regime);
    const folds: WalkForwardFold[] = [];
    let foldIdx = 0;
    // Un fold necesita trainDays días del régimen + testDays días del
    // régimen; se avanza un día de test cada vez (solo días del régimen).
    for (let i = trainDays; i + testDays <= regimeDays.length; i += testDays) {
      const trainDayKeys = regimeDays.slice(i - trainDays, i);
      const testDayKeys = regimeDays.slice(i, i + testDays);
      const trainCandles = trainDayKeys.flatMap((d) => byDay.get(d) || []);
      const testCandles = testDayKeys.flatMap((d) => byDay.get(d) || []);
      if (trainCandles.length < 60 || testCandles.length < 60) continue;
      foldIdx++;
      if (foldIdx > 60) break; // seguridad

      const trainStart = trainCandles[0].ts;
      const trainEnd = trainCandles[trainCandles.length - 1].ts;
      const testStart = testCandles[0].ts;
      const testEnd = testCandles[testCandles.length - 1].ts;

      const trainRows = simConfigs.map((sc) => {
        const res = simulatePreset(trainCandles as any, sc.simCfg, sc.fixedContracts, sc.startBalance);
        return { key: sc.key, label: sc.label, strategy: sc.simCfg.strategy_mode || "", prob_model: sc.simCfg.prob_model || "", ...res };
      });
      const trainRanking: ProfileRanking = rankProfiles(trainRows, {
        hours: opts.hours,
        window_start: iso(trainStart),
        window_end: iso(trainEnd),
        frozen_at: null,
        usd_per_trade: opts.usdPerTrade,
        series_ticker: opts.seriesTicker,
        regime,
      });
      const chosenKey = trainRanking.winner_key;
      const chosenRow = trainRanking.rows.find((r) => r.key === chosenKey) ?? null;
      const activeCfg = simConfigs.find((sc) => sc.key === opts.activeKey) ?? simConfigs[0];
      const activeLabel = activeCfg?.label ?? opts.activeKey;

      let chosenTest: { net_pnl: number; trades: number } | null = null;
      if (chosenKey) {
        const sc = simConfigs.find((s) => s.key === chosenKey)!;
        const r = simulatePreset(testCandles as any, sc.simCfg, sc.fixedContracts, sc.startBalance);
        chosenTest = { net_pnl: r.net_pnl, trades: r.trades };
      }
      const activeTest = activeCfg
        ? simulatePreset(testCandles as any, activeCfg.simCfg, activeCfg.fixedContracts, activeCfg.startBalance)
        : null;

      folds.push({
        fold: foldIdx,
        regime,
        test_day: testDayKeys[0],
        train_days_regime: trainDayKeys.length,
        train_start: iso(trainStart),
        train_end: iso(trainEnd),
        test_start: iso(testStart),
        test_end: iso(testEnd),
        train_candles: trainCandles.length,
        test_candles: testCandles.length,
        train_status: chosenKey ? "ok" : "insufficient_data",
        chosen_key: chosenKey,
        chosen_label: chosenRow?.label ?? null,
        chosen_train_pnl_per_round: chosenRow ? chosenRow.pnl_per_round : null,
        chosen_test_net_pnl: chosenTest ? chosenTest.net_pnl : null,
        chosen_test_trades: chosenTest ? chosenTest.trades : 0,
        active_key: opts.activeKey,
        active_label: activeLabel,
        active_test_net_pnl: activeTest ? activeTest.net_pnl : null,
        active_test_trades: activeTest ? activeTest.trades : 0,
        outperformance_usd:
          chosenTest && activeTest ? Number((chosenTest.net_pnl - activeTest.net_pnl).toFixed(2)) : null,
      });
    }

    const validFolds = folds.filter((f) => f.train_status === "ok" && f.outperformance_usd !== null);
    const beats = validFolds.filter((f) => (f.outperformance_usd ?? 0) > 0).length;
    const meanChosen = meanOrNull(validFolds.map((f) => f.chosen_test_net_pnl ?? 0));
    const meanActive = meanOrNull(validFolds.map((f) => f.active_test_net_pnl ?? 0));
    const regimeLabel = regime === "weekday" ? "días de semana" : "fin de semana";

    let verdict: WalkForwardVerdict;
    let reason: string;
    if (validFolds.length === 0) {
      verdict = "DATOS INSUFICIENTES";
      reason =
        `Sin folds válidos en ${regimeLabel}: solo ${regimeDays.length} días de este régimen en la ventana ` +
        `(se necesitan ${trainDays + testDays} como mínimo: ${trainDays} de entreno + ${testDays} de test, ` +
        `todos del mismo régimen). No se mezclan días del otro régimen para completar la muestra`;
    } else if (beats * 2 > validFolds.length && (meanChosen ?? 0) > 0) {
      verdict = "PERSISTE";
      reason = `En ${regimeLabel}, el perfil elegido en muestra gana al activo en ${beats}/${validFolds.length} días de test, PnL medio en test $${meanChosen} vs $${meanActive} del activo`;
    } else {
      verdict = "NO PERSISTE (RUIDO)";
      reason = `En ${regimeLabel}, el ranking NO persiste fuera de muestra: el elegido gana al activo solo en ${beats}/${validFolds.length} días de test (PnL medio $${meanChosen} vs $${meanActive} del activo). El método de selección es ruido y NO debe usarse para cambiar el perfil`;
    }

    return {
      regime,
      train_days: trainDays,
      test_days: testDays,
      regime_days_in_window: regimeDays.length,
      folds,
      folds_with_valid_train: validFolds.length,
      folds_chosen_beats_active: beats,
      mean_test_pnl_chosen: meanChosen,
      mean_test_pnl_active: meanActive,
      verdict,
      verdict_reason: reason,
    };
  }

  const allFolds = [...regimeResults.weekday.folds, ...regimeResults.weekend.folds].sort(
    (a, b) => Date.parse(a.test_start) - Date.parse(b.test_start)
  );
  const validTotal = regimeResults.weekday.folds_with_valid_train + regimeResults.weekend.folds_with_valid_train;
  const beatsTotal = regimeResults.weekday.folds_chosen_beats_active + regimeResults.weekend.folds_chosen_beats_active;
  const regimesWithData = (Object.values(regimeResults) as WalkForwardRegimeResult[]).filter(
    (r) => r.folds_with_valid_train > 0
  );

  let verdict: WalkForwardVerdict;
  let reason: string;
  if (regimesWithData.length === 0) {
    verdict = "DATOS INSUFICIENTES";
    reason =
      `Semana: ${regimeResults.weekday.verdict} — ${regimeResults.weekday.verdict_reason} ` +
      `| Fin de semana: ${regimeResults.weekend.verdict} — ${regimeResults.weekend.verdict_reason}`;
  } else if (regimesWithData.every((r) => r.verdict === "PERSISTE")) {
    verdict = "PERSISTE";
    reason =
      `Semana: ${regimeResults.weekday.verdict} — ${regimeResults.weekday.verdict_reason} ` +
      `| Fin de semana: ${regimeResults.weekend.verdict} — ${regimeResults.weekend.verdict_reason}`;
  } else {
    verdict = "NO PERSISTE (RUIDO)";
    reason =
      `Semana: ${regimeResults.weekday.verdict} — ${regimeResults.weekday.verdict_reason} ` +
      `| Fin de semana: ${regimeResults.weekend.verdict} — ${regimeResults.weekend.verdict_reason}`;
  }

  return {
    train_days: trainDays,
    test_days: testDays,
    by_regime: regimeResults,
    folds: allFolds,
    folds_with_valid_train: validTotal,
    folds_chosen_beats_active: beatsTotal,
    // Intencionadamente null: nunca un solo número mezclado (ver tipo).
    mean_test_pnl_chosen: null,
    mean_test_pnl_active: null,
    verdict,
    verdict_reason: reason,
    generated_at: new Date().toISOString(),
  };
}
