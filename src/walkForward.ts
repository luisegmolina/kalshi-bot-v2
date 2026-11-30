/**
 * walkForward.ts — Parte 1, tarea 9: validación fuera de muestra.
 *
 * Elige el perfil con los días 1–6 y lo prueba en el día 7, avanzando la
 * ventana un día cada vez. El día de test NUNCA está en la ventana de
 * selección (sin fuga): el slice de entrenamiento es estrictamente
 * `ts < test_start` y el de test es `[test_start, test_end)`.
 *
 * Si el ranking no persiste fuera de muestra, el veredicto lo dice
 * explícitamente: el método de selección es ruido y no debe usarse para
 * cambiar el perfil.
 */
import { simulatePreset, type HistCandleLike } from "./backtester.js";
import { rankProfiles, MIN_TRADES_FOR_RANKING, type ProfileRanking } from "./profileRanking.js";
import type { BotConfig } from "./database.js";

export interface WalkForwardSimConfig {
  key: string;
  label: string;
  simCfg: Partial<BotConfig>;
  fixedContracts: number;
  startBalance: number;
}

export interface WalkForwardFold {
  fold: number;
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

export interface WalkForwardResult {
  train_days: number;
  test_days: number;
  folds: WalkForwardFold[];
  folds_with_valid_train: number;
  folds_chosen_beats_active: number;
  mean_test_pnl_chosen: number | null;
  mean_test_pnl_active: number | null;
  verdict: WalkForwardVerdict;
  verdict_reason: string;
  generated_at: string;
}

const DAY_SEC = 86_400;

function iso(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString();
}

/**
 * Corre el walk-forward sobre velas 1m ya congeladas (misma ventana que el
 * backtest). `activeKey` es el perfil que estaba activo (comparación).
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
  const trainDays = Math.max(1, Math.trunc(opts.trainDays ?? 6));
  const testDays = Math.max(1, Math.trunc(opts.testDays ?? 1));
  const sorted = [...candles].sort((a, b) => a.ts - b.ts);
  const windowStart = sorted[0]?.ts ?? 0;
  const windowEnd = sorted[sorted.length - 1]?.ts ?? 0;

  const folds: WalkForwardFold[] = [];
  let foldIdx = 0;
  for (;;) {
    const testStart = windowStart + (trainDays + foldIdx * testDays) * DAY_SEC;
    const testEnd = testStart + testDays * DAY_SEC;
    // El día de test debe estar completo dentro de la ventana congelada.
    if (testEnd > windowEnd + 60) break;
    const trainCandles = sorted.filter((c) => c.ts < testStart);
    const testCandles = sorted.filter((c) => c.ts >= testStart && c.ts < testEnd);
    if (trainCandles.length < 60 || testCandles.length < 60) break;

    const trainRows = simConfigs.map((sc) => {
      const res = simulatePreset(trainCandles as any, sc.simCfg, sc.fixedContracts, sc.startBalance);
      return { key: sc.key, label: sc.label, strategy: sc.simCfg.strategy_mode || "", prob_model: sc.simCfg.prob_model || "", ...res };
    });
    const trainRanking: ProfileRanking = rankProfiles(trainRows, {
      hours: opts.hours,
      window_start: iso(trainCandles[0].ts),
      window_end: iso(trainCandles[trainCandles.length - 1].ts),
      frozen_at: null,
      usd_per_trade: opts.usdPerTrade,
      series_ticker: opts.seriesTicker,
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
      fold: foldIdx + 1,
      train_start: iso(trainCandles[0].ts),
      train_end: iso(trainCandles[trainCandles.length - 1].ts),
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
    foldIdx++;
    if (foldIdx > 60) break; // seguridad
  }

  const validFolds = folds.filter((f) => f.train_status === "ok" && f.outperformance_usd !== null);
  const beats = validFolds.filter((f) => (f.outperformance_usd ?? 0) > 0).length;
  const meanChosen =
    validFolds.length > 0
      ? Number((validFolds.reduce((a, f) => a + (f.chosen_test_net_pnl ?? 0), 0) / validFolds.length).toFixed(2))
      : null;
  const meanActive =
    validFolds.length > 0
      ? Number((validFolds.reduce((a, f) => a + (f.active_test_net_pnl ?? 0), 0) / validFolds.length).toFixed(2))
      : null;

  let verdict: WalkForwardVerdict;
  let reason: string;
  if (validFolds.length === 0) {
    verdict = "DATOS INSUFICIENTES";
    reason = `Ningún fold tiene entrenamiento válido (mínimo ${MIN_TRADES_FOR_RANKING} trades por perfil en ${trainDays} días): no se puede validar fuera de muestra`;
  } else if (beats * 2 > validFolds.length && (meanChosen ?? 0) > 0) {
    verdict = "PERSISTE";
    reason = `El perfil elegido en muestra gana al activo en ${beats}/${validFolds.length} días de test, PnL medio en test $${meanChosen} vs $${meanActive} del activo`;
  } else {
    verdict = "NO PERSISTE (RUIDO)";
    reason = `El ranking NO persiste fuera de muestra: el elegido gana al activo solo en ${beats}/${validFolds.length} días de test (PnL medio $${meanChosen} vs $${meanActive} del activo). El método de selección es ruido y NO debe usarse para cambiar el perfil`;
  }

  return {
    train_days: trainDays,
    test_days: testDays,
    folds,
    folds_with_valid_train: validFolds.length,
    folds_chosen_beats_active: beats,
    mean_test_pnl_chosen: meanChosen,
    mean_test_pnl_active: meanActive,
    verdict,
    verdict_reason: reason,
    generated_at: new Date().toISOString(),
  };
}
