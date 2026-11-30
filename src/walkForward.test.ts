import test from "node:test";
import assert from "node:assert/strict";
import { runWalkForward } from "./walkForward.js";
import { buildPresetSimConfigs } from "./backtester.js";
import { DEFAULT_CONFIG } from "./database.js";

function waveCandles(days: number, baseTs = 1700000100) {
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

test("walk-forward sin fuga: el día de test nunca está en la ventana de selección", () => {
  const candles = waveCandles(8);
  const { configs } = buildPresetSimConfigs("KXBTC15M", { ...DEFAULT_CONFIG }, 1, 25, 500);
  const res = runWalkForward(candles as any, configs, {
    seriesTicker: "KXBTC15M",
    hours: 168,
    usdPerTrade: 25,
    activeKey: "conservador",
    trainDays: 6,
    testDays: 1,
  });
  // 8 días, entreno 6 + test 1 → 2 folds (días 7 y 8).
  assert.equal(res.folds.length, 2);
  for (const f of res.folds) {
    const trainEnd = Date.parse(f.train_end) / 1000;
    const testStart = Date.parse(f.test_start) / 1000;
    assert.ok(testStart > trainEnd, `fold ${f.fold}: test_start debe ser posterior a train_end`);
    assert.ok(testStart - trainEnd < 3600, "el test empieza justo al terminar el entreno");
    assert.equal(f.test_candles, 1440, "el día de test tiene 1.440 velas 1m");
  }
  assert.ok(["PERSISTE", "NO PERSISTE (RUIDO)", "DATOS INSUFICIENTES"].includes(res.verdict));
  if (res.verdict === "NO PERSISTE (RUIDO)") {
    assert.match(res.verdict_reason, /NO debe usarse para cambiar el perfil/);
  }
});

test("walk-forward avanza la ventana un día cada vez", () => {
  const candles = waveCandles(10);
  const { configs } = buildPresetSimConfigs("KXBTC15M", { ...DEFAULT_CONFIG }, 1, 25, 500);
  const res = runWalkForward(candles as any, configs, {
    seriesTicker: "KXBTC15M",
    hours: 168,
    usdPerTrade: 25,
    activeKey: "conservador",
    trainDays: 6,
    testDays: 1,
  });
  assert.equal(res.folds.length, 4);
  for (let i = 1; i < res.folds.length; i++) {
    const prevTest = Date.parse(res.folds[i - 1].test_start);
    const curTest = Date.parse(res.folds[i].test_start);
    assert.equal(curTest - prevTest, 86_400_000, "cada fold avanza exactamente un día");
  }
  // El elegido en muestra se compara contra el activo en cada día de test.
  for (const f of res.folds) {
    if (f.chosen_key) {
      assert.notEqual(f.chosen_test_net_pnl, null);
      assert.notEqual(f.active_test_net_pnl, null);
      assert.equal(f.outperformance_usd, Number((f.chosen_test_net_pnl! - f.active_test_net_pnl!).toFixed(2)));
    }
  }
});
