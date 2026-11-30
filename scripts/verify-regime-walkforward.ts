/**
 * scripts/verify-regime-walkforward.ts — Verificación con datos reales
 * (BTC 15m, velas 1m de Coinbase) del arreglo por régimen (30-nov-2026).
 *
 * Luis señaló que el mercado se comporta totalmente diferente de lunes a
 * viernes y que el walk-forward 01:39 (6d→1d, test sábado 28-nov) mezclaba
 * un test de fin de semana con entrenamiento casi todo de días de semana.
 * Este script demuestra con velas reales:
 *  1. Que el 28-nov-2026 (sábado) se clasifica como fin de semana y solo
 *     se compara contra entrenamiento de fin de semana.
 *  2. Que la reproducción del caso 6d→1d (22–28 nov) ya no da
 *     "NO PERSISTE (RUIDO)" sino "DATOS INSUFICIENTES" por régimen.
 *  3. Veredictos separados por régimen en una ventana larga (7–30 nov).
 *  4. Que el ranking por régimen da ganadores distintos por régimen.
 *
 * Solo lectura + simulación: no toca el bot en vivo, no opera, no entrena.
 * Uso: npx tsx scripts/verify-regime-walkforward.ts
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  fetchHistory1m,
  buildPresetSimConfigs,
  runPresetsBacktestOnCandles,
  type HistCandle,
} from "../src/backtester.js";
import { runWalkForward, type WalkForwardSimConfig } from "../src/walkForward.js";
import { getRegime, getChicagoDayKey } from "../src/regime.js";

const SERIES = "KXBTC15M";
const USD_PER_TRADE = 25;
const ACTIVE_KEY = "conservador"; // Defensivo / Preservación, el activo en vivo
const USER_CFG = {};
/** Snapshot del dataset: la ventana congelada NO basta (el fetch puede
 *  sustituir silenciosamente Coinbase por Binance si falla un tramo);
 *  sin snapshot, dos corridas "idénticas" dan números distintos. */
const CANDLES_FILE = "/home/hatch/workspace/kalshi-verify-candles-2026-11-30.json";

function hashCandles(candles: HistCandle[]): string {
  const h = createHash("sha256");
  for (const c of [...candles].sort((a, b) => a.ts - b.ts)) h.update(`${c.ts}:${c.close};`);
  return h.digest("hex").slice(0, 16);
}

function chicagoMs(isoChicago: string): number {
  // "2026-11-29 00:00" en America/Chicago (CST, UTC-6 en noviembre).
  const [d, t] = isoChicago.split(" ");
  return Date.parse(`${d}T${t || "00:00"}:00-06:00`);
}

function dayList(candles: HistCandle[]): string[] {
  const days = new Set<string>();
  for (const c of candles) days.add(getChicagoDayKey(c.ts * 1000));
  return [...days].sort();
}

function main() {
  console.log("=== 1. Clasificación de régimen (America/Chicago) ===");
  const checks: Array<[string, string]> = [
    ["2026-11-28 12:00", "sábado 28-nov (día del test 01:39)"],
    ["2026-11-27 12:00", "viernes 27-nov"],
    ["2026-11-29 12:00", "domingo 29-nov"],
    ["2026-11-30 12:00", "lunes 30-nov"],
    ["2026-11-22 12:00", "domingo 22-nov"],
  ];
  for (const [when, label] of checks) {
    console.log(`  ${when} Chicago → ${getRegime(chicagoMs(when))} (${label})`);
  }
  // Caso límite: lunes 00:30 UTC = domingo 18:30 en Chicago.
  const utcMonday = Date.parse("2026-11-30T00:30:00Z");
  console.log(
    `  2026-11-30T00:30:00Z (lunes UTC) → ${getRegime(utcMonday)} (domingo noche en Chicago)`
  );

  return runAll();
}

async function runAll() {
  const { configs } = buildPresetSimConfigs(SERIES, USER_CFG as any, 0, USD_PER_TRADE, null);
  const simConfigs: WalkForwardSimConfig[] = configs.map((c) => ({
    key: c.key,
    label: c.label,
    simCfg: c.simCfg,
    fixedContracts: c.fixedContracts,
    startBalance: c.startBalance,
  }));
  console.log(`\nPerfiles en la simulación: ${simConfigs.length} (activo: ${ACTIVE_KEY})`);

  // Dataset largo 7–30 nov: se carga del snapshot si existe (reproducible);
  // con --refetch se vuelve a descargar de Coinbase y se guarda el snapshot.
  const endLongMs = chicagoMs("2026-11-30 00:00");
  const refetch = process.argv.includes("--refetch");
  let longCandles: HistCandle[];
  if (!refetch && existsSync(CANDLES_FILE)) {
    longCandles = JSON.parse(readFileSync(CANDLES_FILE, "utf-8")) as HistCandle[];
    console.log(`\nDataset cargado del snapshot ${CANDLES_FILE}: ${longCandles.length} velas, hash ${hashCandles(longCandles)}`);
  } else {
    const [, partA] = await fetchHistory1m(SERIES, 336, { endMs: endLongMs });
    const [, partB] = await fetchHistory1m(SERIES, 336, { endMs: chicagoMs("2026-11-16 00:00") });
    const byTs = new Map<number, HistCandle>();
    for (const c of [...partA, ...partB]) byTs.set(c.ts, c);
    longCandles = [...byTs.values()]
      .filter((c) => c.ts * 1000 >= chicagoMs("2026-11-07 00:00") && c.ts * 1000 < endLongMs)
      .sort((a, b) => a.ts - b.ts);
    writeFileSync(CANDLES_FILE, JSON.stringify(longCandles));
    console.log(`\nDataset descargado de Coinbase y guardado en ${CANDLES_FILE}: ${longCandles.length} velas, hash ${hashCandles(longCandles)}`);
  }
  const longCandlesForRepro = (): HistCandle[] =>
    longCandles
      .filter((c) => c.ts * 1000 >= chicagoMs("2026-11-22 00:00") && c.ts * 1000 < chicagoMs("2026-11-29 00:00"))
      .sort((a, b) => a.ts - b.ts);

  // --- 2. Reproducción del caso 01:39: ventana 22–28 nov, 6d→1d ---
  // (se deriva del snapshot largo: la ventana 22–28 es subconjunto de 7–30)
  console.log("\n=== 2. Reproducción del caso 01:39 (ventana 22–28 nov, 6d→1d) ===");
  const endReproMs = chicagoMs("2026-11-29 00:00");
  const repro = longCandlesForRepro();
  console.log(`  Velas 1m: ${repro.length}; días: ${dayList(repro).join(", ")}`);
  console.log(
    `  Días de semana: ${dayList(repro).filter((d) => getRegime(chicagoMs(`${d} 12:00`)) === "weekday").length}; ` +
      `fin de semana: ${dayList(repro).filter((d) => getRegime(chicagoMs(`${d} 12:00`)) === "weekend").length}`
  );
  const reproWf = runWalkForward(repro, simConfigs, {
    seriesTicker: SERIES,
    hours: 168,
    usdPerTrade: USD_PER_TRADE,
    activeKey: ACTIVE_KEY,
    trainDays: 6,
    testDays: 1,
  });
  printWalkForward(reproWf);
  console.log(
    "  Lectura: el veredicto mezclado anterior (NO PERSISTE, Equilibrado Pro -$5.78 vs activo +$7.44) " +
      "era un artefacto: con el arreglo, el test del sábado 28-nov solo admite entreno de fin de semana " +
      "y en esta ventana hay 2 días de fin de semana (dom 22, sáb 28), insuficientes para 6+1."
  );

  // --- 3. Ventana larga 7–30 nov: veredictos por régimen ---
  console.log("\n=== 3. Ventana larga 7–30 nov (23 días, 6d→1d) ===");
  const days = dayList(longCandles);
  console.log(`  Velas 1m: ${longCandles.length}; días (${days.length}): ${days.join(", ")}`);
  const hours = Math.round((longCandles[longCandles.length - 1].ts - longCandles[0].ts) / 3600);
  const longWf = runWalkForward(longCandles, simConfigs, {
    seriesTicker: SERIES,
    hours,
    usdPerTrade: USD_PER_TRADE,
    activeKey: ACTIVE_KEY,
    trainDays: 6,
    testDays: 1,
  });
  printWalkForward(longWf);

  // --- 4. Ranking por régimen en la misma ventana larga ---
  console.log("\n=== 4. Ranking por régimen (misma ventana, $25/orden) ===");
  for (const regime of ["weekday", "weekend"] as const) {
    const bt = runPresetsBacktestOnCandles("BTC", longCandles, SERIES, USER_CFG as any, hours, 0, USD_PER_TRADE, null, {
      regime,
    });
    console.log(`  -- ${regime === "weekday" ? "Días de semana" : "Fin de semana"} (${bt.candles_count} velas) --`);
    console.log(`  Ganador: ${bt.best_label ?? bt.best_preset} (${bt.best_preset}); veredicto: ${bt.best_status}`);
    for (const row of bt.results.slice(0, 3)) {
      console.log(
        `    ${row.label}: ${row.trades} trades, win ${row.win_rate.toFixed(1)}%, ` +
          `PnL/ronda $${row.pnl_per_round ?? "—"}, neto $${row.net_pnl}, estado ${row.status}`
      );
    }
  }

  // --- 5. Conclusión ---
  console.log("\n=== 5. Conclusión ===");
  const wd = longWf.by_regime.weekday;
  const we = longWf.by_regime.weekend;
  const anyPersistsWithSwitch =
    (wd.verdict === "PERSISTE" && wd.folds.some((f) => f.chosen_key && f.chosen_key !== ACTIVE_KEY)) ||
    (we.verdict === "PERSISTE" && we.folds.some((f) => f.chosen_key && f.chosen_key !== ACTIVE_KEY));
  console.log(`  Semana: ${wd.verdict} (${wd.folds_chosen_beats_active}/${wd.folds_with_valid_train} días persisten)`);
  console.log(`  Fin de semana: ${we.verdict} (${we.folds_chosen_beats_active}/${we.folds_with_valid_train} días persisten)`);
  console.log(
    anyPersistsWithSwitch
      ? "  HAY un régimen con PERSISTE y ganador distinto del activo: revisar si conviene cambiar SOLO ese régimen."
      : "  NINGÚN régimen persiste con ganador distinto del activo: NO CAMBIAR de perfil. El activo (Defensivo / Preservación) se queda."
  );
}

function printWalkForward(wf: ReturnType<typeof runWalkForward>) {
  console.log(`  Veredicto global: ${wf.verdict}`);
  for (const r of [wf.by_regime.weekday, wf.by_regime.weekend]) {
    const label = r.regime === "weekday" ? "Días de semana" : "Fin de semana";
    console.log(`  -- ${label}: ${r.verdict} --`);
    console.log(`     días del régimen en ventana: ${r.regime_days_in_window}; folds válidos: ${r.folds_with_valid_train}`);
    console.log(
      `     elegido gana al activo: ${r.folds_chosen_beats_active}/${r.folds_with_valid_train}; ` +
        `PnL medio test elegido $${r.mean_test_pnl_chosen ?? "—"} vs activo $${r.mean_test_pnl_active ?? "—"}`
    );
    console.log(`     motivo: ${r.verdict_reason}`);
    for (const f of r.folds) {
      console.log(
        `     fold ${f.fold} [${f.regime}] test ${f.test_day} (entreno ${f.train_days_regime} días ${f.regime}): ` +
          `elegido ${f.chosen_label ?? "—"} ($${f.chosen_test_net_pnl ?? "—"}, ${f.chosen_test_trades} trades) vs ` +
          `activo ${f.active_label ?? ACTIVE_KEY} ($${f.active_test_net_pnl ?? "—"}, ${f.active_test_trades} trades) → ` +
          `dif $${f.outperformance_usd ?? "—"}`
      );
    }
  }
}

main().catch((e) => {
  console.error("ERROR en la verificación:", e);
  process.exit(1);
});
