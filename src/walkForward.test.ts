import test from "node:test";
import assert from "node:assert/strict";
import { runWalkForward } from "./walkForward.js";
import { buildPresetSimConfigs } from "./backtester.js";
import { DEFAULT_CONFIG } from "./database.js";
import { getRegime } from "./regime.js";

/**
 * Velas de onda alineadas a días de Chicago: baseTs es medianoche CST
 * (06:00 UTC), así que cada 1.440 velas es exactamente un día en
 * America/Chicago y el régimen de cada vela es el de su día.
 */
function waveCandles(days: number, baseTs: number) {
  const count = days * 24 * 60;
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin(i / 6) * 180 + Math.cos(i / 11) * 95;
    const close = 65000 + wave;
    const prev = i === 0 ? close : 65000 + Math.sin((i - 1) / 6) * 180 + Math.cos((i - 1) / 11) * 95;
    return {
      ts: baseTs + i * 60,
      open: prev,
      high: Math.max(prev, close) + 45,
      low: Math.min(prev, close) - 45,
      close,
      volume: 120 + (i % 15) * 10,
    };
  });
}

// Sábado 2026-11-28 00:00 CST = 06:00 UTC.
const SAT_28_NOV_2026 = Math.floor(Date.UTC(2026, 10, 28, 6, 0, 0) / 1000);
// Domingo 2026-11-22 00:00 CST.
const SUN_22_NOV_2026 = Math.floor(Date.UTC(2026, 10, 22, 6, 0, 0) / 1000);
// Lunes 2026-11-23 00:00 CST.
const MON_23_NOV_2026 = Math.floor(Date.UTC(2026, 10, 23, 6, 0, 0) / 1000);

function run(candles: any[], trainDays: number) {
  const { configs } = buildPresetSimConfigs("KXBTC15M", { ...DEFAULT_CONFIG }, 1, 25, 500);
  return runWalkForward(candles as any, configs, {
    seriesTicker: "KXBTC15M",
    hours: 168,
    usdPerTrade: 25,
    activeKey: "conservador",
    trainDays,
    testDays: 1,
  });
}

test("walk-forward por régimen: entreno y test del mismo régimen, sin mezcla", () => {
  // 15 días desde el sábado 28-nov: 5 días de fin de semana y 10 de semana.
  const candles = waveCandles(15, SAT_28_NOV_2026);
  const res = run(candles, 3);
  assert.ok(res.by_regime.weekday.folds.length > 0, "debe haber folds de semana");
  assert.ok(res.by_regime.weekend.folds.length > 0, "debe haber folds de fin de semana");
  for (const f of res.folds) {
    // El día de test pertenece al régimen del fold.
    assert.equal(getRegime(Date.parse(f.test_start)), f.regime);
    assert.equal(f.train_days_regime, 3, "cada fold entrena con 3 días del mismo régimen");
    const trainEnd = Date.parse(f.train_end) / 1000;
    const testStart = Date.parse(f.test_start) / 1000;
    assert.ok(testStart > trainEnd, `fold ${f.fold}: test_start posterior a train_end (sin fuga)`);
    if (f.chosen_key) {
      assert.notEqual(f.chosen_test_net_pnl, null);
      assert.notEqual(f.active_test_net_pnl, null);
      assert.equal(f.outperformance_usd, Number((f.chosen_test_net_pnl! - f.active_test_net_pnl!).toFixed(2)));
    }
  }
  // Veredictos separados y nunca un solo número mezclado.
  assert.equal(res.mean_test_pnl_chosen, null, "la media mezclada nunca se calcula");
  assert.equal(res.mean_test_pnl_active, null, "la media mezclada nunca se calcula");
  assert.match(res.verdict_reason, /Semana:/);
  assert.match(res.verdict_reason, /Fin de semana:/);
  assert.ok(["PERSISTE", "NO PERSISTE (RUIDO)", "DATOS INSUFICIENTES"].includes(res.verdict));
  assert.ok(["PERSISTE", "NO PERSISTE (RUIDO)", "DATOS INSUFICIENTES"].includes(res.by_regime.weekday.verdict));
  assert.ok(["PERSISTE", "NO PERSISTE (RUIDO)", "DATOS INSUFICIENTES"].includes(res.by_regime.weekend.verdict));
});

test("walk-forward sin fuga: el día de test nunca está en la ventana de selección", () => {
  const candles = waveCandles(15, SAT_28_NOV_2026);
  const res = run(candles, 3);
  assert.ok(res.folds.length > 0);
  for (const f of res.folds) {
    const trainEnd = Date.parse(f.train_end) / 1000;
    const testStart = Date.parse(f.test_start) / 1000;
    assert.ok(testStart > trainEnd, `fold ${f.fold}: test_start debe ser posterior a train_end`);
    // Por régimen el test NO empieza necesariamente una hora después del
    // entreno: entre un viernes y el lunes siguiente hay un fin de semana
    // entero. Lo que no puede pasar es que el test se solape con el entreno.
    assert.ok(f.test_day > f.train_start.slice(0, 10), "el día de test es posterior al entreno");
    assert.equal(f.test_candles, 1440, "el día de test tiene 1.440 velas 1m");
  }
});

test("el caso del 30-nov-2026: test en sábado con entreno de semana NO se valida", () => {
  // Ventana real del walk-forward 01:39: dom 22-nov → sáb 28-nov (7 días),
  // entreno 6 días, test 1 día. En semana hay solo 5 días (lun–vie) y en
  // fin de semana solo 2 (dom 22, sáb 28): ningún régimen llega a 6+1.
  // Antes esto daba "NO PERSISTE (RUIDO)" mezclando regímenes; ahora es
  // DATOS INSUFICIENTES en ambos, sin tomar prestados días del otro.
  const candles = waveCandles(7, SUN_22_NOV_2026);
  const res = run(candles, 6);
  assert.equal(res.folds.length, 0, "sin folds: ningún régimen tiene 6 días de entreno + 1 de test");
  assert.equal(res.by_regime.weekday.verdict, "DATOS INSUFICIENTES");
  assert.equal(res.by_regime.weekend.verdict, "DATOS INSUFICIENTES");
  assert.equal(res.verdict, "DATOS INSUFICIENTES");
  assert.match(res.by_regime.weekday.verdict_reason, /5 días/);
  assert.match(res.by_regime.weekend.verdict_reason, /2 días/);
  assert.match(res.by_regime.weekend.verdict_reason, /No se mezclan/);
});

test("datos insuficientes por régimen: 4 días de fin de semana no producen folds", () => {
  // 14 días desde el lunes 23-nov: 10 de semana, 4 de fin de semana.
  // Con 6 días de entreno, la semana produce 4 folds y el fin de semana 0.
  const candles = waveCandles(14, MON_23_NOV_2026);
  const res = run(candles, 6);
  assert.equal(res.by_regime.weekday.folds.length, 4, "10 días de semana - 6 de entreno = 4 folds");
  assert.equal(res.by_regime.weekend.folds.length, 0);
  assert.equal(res.by_regime.weekend.verdict, "DATOS INSUFICIENTES");
  assert.equal(res.by_regime.weekend.regime_days_in_window, 4);
  assert.match(res.by_regime.weekend.verdict_reason, /se necesitan 7 como mínimo/);
  // El veredicto global no esconde el régimen sin datos.
  assert.match(res.verdict_reason, /Fin de semana: DATOS INSUFICIENTES/);
});

test("walk-forward avanza un día del régimen cada vez", () => {
  const candles = waveCandles(15, SAT_28_NOV_2026);
  const res = run(candles, 3);
  for (const regime of ["weekday", "weekend"] as const) {
    const folds = res.by_regime[regime].folds;
    for (let i = 1; i < folds.length; i++) {
      const prevTest = folds[i - 1].test_day;
      const curTest = folds[i].test_day;
      assert.ok(curTest > prevTest, "los días de test avanzan en orden");
      // Cada test es el siguiente día del MISMO régimen tras el entreno.
      assert.equal(folds[i].regime, regime);
    }
  }
});
