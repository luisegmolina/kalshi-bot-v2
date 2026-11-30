import test from "node:test";
import assert from "node:assert/strict";
import { simulatePreset, runPresetsBacktestOnCandles, buildPresetSimConfigs } from "./backtester.js";
import { DEFAULT_CONFIG, type BotConfig } from "./database.js";
import { PRESETS_CFG } from "./presets.js";

function waveCandles(count: number, baseTs = 1700000100) {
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

test("reproducibilidad: misma entrada = misma salida (tarea 5)", () => {
  const candles = waveCandles(600);
  const cfg = { ...DEFAULT_CONFIG, ...PRESETS_CFG.equilibrado };
  const a = simulatePreset(candles, cfg, 1);
  const b = simulatePreset(candles, cfg, 1);
  assert.deepEqual(a, b);
  // Y con traza: mismos trades, mismo orden.
  const ta = simulatePreset(candles, cfg, 1, 100, { trace: true });
  const tb = simulatePreset(candles, cfg, 1, 100, { trace: true });
  assert.deepEqual(ta, tb);
  assert.equal(ta.trades_detail!.length, ta.trades);
});

test("traza por trade: cada trade tiene entrada, salida y PnL neto", () => {
  const candles = waveCandles(600);
  // Config permisiva para que las velas de onda generen entradas (el preset
  // equilibrado con edge ≥8¢ no entra en esta serie sintética).
  const permissive: Partial<BotConfig> = {
    ...DEFAULT_CONFIG,
    strategy_mode: "pro_context",
    prob_model: "student_t_jumps",
    min_edge_cents: 1,
    min_atr_pct: 0.01,
    max_atr_pct: 2,
    max_spread_cents: 10,
    min_price_cents: 1,
    max_price_cents: 99,
    min_minutes_left: 0.5,
    max_minutes_left: 14.5,
    tp_cents: 8,
    sl_cents: 8,
    use_kelly: 0,
    contracts_per_trade: 1,
    sizing_mode: "contracts",
    max_daily_spend_usd: 10000,
    max_daily_loss_usd: 10000,
    max_trades_per_market: 3,
    reentry_cooldown_sec: 0,
    maker_entry: 0,
  };
  const res = simulatePreset(candles, permissive, 1, 100, { trace: true });
  assert.ok(res.trades > 0, "las velas de onda deben generar trades");
  for (const t of res.trades_detail!) {
    assert.ok(t.entry_ts > 0 && Number.isFinite(t.net_pnl));
    assert.ok(["yes", "no"].includes(t.side));
    assert.ok(t.contracts >= 1);
    assert.ok(["TP", "SL", "BE", "TRAIL", "SETTLE"].includes(t.exit));
  }
  const wins = res.trades_detail!.filter((t) => t.net_pnl > 0).length;
  assert.equal(wins, res.wins);
});

test("runPresetsBacktestOnCandles congela la ventana y no corona ganador con pocos datos", () => {
  const candles = waveCandles(600);
  const frozenAt = 1700000100_000 + 600 * 60_000;
  const run = runPresetsBacktestOnCandles(
    "BTC",
    candles,
    "KXBTC15M",
    { ...DEFAULT_CONFIG },
    24,
    1,
    0,
    null,
    { endMs: frozenAt }
  );
  assert.equal(run.ok, true);
  assert.equal(run.frozen_at, new Date(frozenAt).toISOString());
  assert.equal(run.forming_candle_excluded, true);
  assert.equal(run.window_start, new Date(candles[0].ts * 1000).toISOString());
  assert.equal(run.window_end, new Date(candles[candles.length - 1].ts * 1000).toISOString());
  assert.ok(run.ranking);
  assert.equal(run.ranking.metric, "net_pnl_per_round");
  // Ventana de 24h < 7 días: sin ganador aunque haya PnL positivo.
  assert.equal(run.ranking.verdict, "INSUFFICIENT_DATA");
  assert.equal(run.best_preset, null);
  assert.equal(run.best_status, "INSUFFICIENT_DATA");
  // Cada fila lleva su IC de win rate y su estado.
  for (const r of run.results) {
    assert.ok("win_rate_ci_low" in r && "win_rate_ci_high" in r);
    assert.ok(["ranked", "insufficient_data", "no_data"].includes(r.status));
  }
  // Dos corridas sobre las mismas velas dan el mismo resultado (la única
  // diferencia permitida es el sello de generación del ranking).
  const run2 = runPresetsBacktestOnCandles("BTC", candles, "KXBTC15M", { ...DEFAULT_CONFIG }, 24, 1, 0, null, { endMs: frozenAt });
  assert.deepEqual(run2.results, run.results);
  assert.equal(run2.ranking.verdict, run.ranking.verdict);
  assert.equal(run2.ranking.winner_key, run.ranking.winner_key);
  assert.deepEqual(run2.ranking.rows, run.ranking.rows);
  assert.equal(run2.window_start, run.window_start);
  assert.equal(run2.window_end, run.window_end);
});

test("buildPresetSimConfigs comparte la misma construcción para backtest y walk-forward", () => {
  const { configs } = buildPresetSimConfigs("KXBTC15M", { ...DEFAULT_CONFIG }, 1, 25, 500);
  assert.ok(configs.length > 5);
  assert.equal(configs[0].key, "current");
  assert.ok(configs.some((c) => c.key === "conservador"));
  assert.ok(configs.every((c) => c.startBalance === 500));
});
