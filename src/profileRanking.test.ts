import test from "node:test";
import assert from "node:assert/strict";
import {
  rankProfiles,
  assessSizeStability,
  assessRegimeStability,
  wilsonWinRateCI,
  MIN_TRADES_FOR_RANKING,
  type BacktestRowInput,
  type ProfileRanking,
} from "./profileRanking.js";

function row(over: Partial<BacktestRowInput> & { key: string }): BacktestRowInput {
  return {
    label: over.key,
    strategy: "pro_context",
    prob_model: "student_t_jumps",
    trades: 40,
    wins: 24,
    losses: 16,
    win_rate: 60,
    net_pnl: 10,
    profit_factor: 1.5,
    max_drawdown: 5,
    blocks: 100,
    ...over,
  };
}

function window(hours = 168): ProfileRanking["window"] {
  return {
    hours,
    window_start: "2026-11-23T00:00:00.000Z",
    window_end: "2026-11-30T00:00:00.000Z",
    frozen_at: "2026-11-30T00:00:00.000Z",
    usd_per_trade: 25,
    series_ticker: "KXBTC15M",
  };
}

test("ranking usa PnL neto por ronda como métrica única", () => {
  const ranking = rankProfiles(
    [
      row({ key: "a", net_pnl: 5, blocks: 100 }), // 0.05/ronda
      row({ key: "b", net_pnl: 20, blocks: 1000 }), // 0.02/ronda: más PnL total, menos por ronda
    ],
    window()
  );
  assert.equal(ranking.winner_key, "a");
  assert.equal(ranking.rows.find((r) => r.key === "a")!.pnl_per_round, 0.05);
  assert.equal(ranking.rows.find((r) => r.key === "b")!.pnl_per_round, 0.02);
});

test("puerta de mínimo de muestra: menos de 30 trades = DATOS INSUFICIENTES, sin ganador", () => {
  const ranking = rankProfiles(
    [
      row({ key: "conservador", trades: 20, wins: 14, losses: 6, net_pnl: 7.11, blocks: 195 }),
      row({ key: "micro", trades: 10, wins: 7, losses: 3, net_pnl: 4.74, blocks: 195 }),
      row({ key: "endgame_safe", trades: 1, wins: 1, losses: 0, net_pnl: 2.27, blocks: 195 }),
      row({ key: "caza_latigazos", trades: 0, wins: 0, losses: 0, net_pnl: 0, blocks: 195 }),
    ],
    window()
  );
  assert.equal(ranking.verdict, "INSUFFICIENT_DATA");
  assert.equal(ranking.winner_key, null);
  assert.equal(ranking.rows.find((r) => r.key === "conservador")!.status, "insufficient_data");
  assert.match(ranking.rows.find((r) => r.key === "conservador")!.status_reason, /DATOS INSUFICIENTES/);
  assert.equal(ranking.rows.find((r) => r.key === "endgame_safe")!.status, "insufficient_data");
  assert.equal(ranking.rows.find((r) => r.key === "caza_latigazos")!.status, "no_data");
  assert.match(ranking.rows.find((r) => r.key === "caza_latigazos")!.status_reason, /sin datos/);
  assert.equal(ranking.insufficient_count, 3);
  assert.equal(ranking.no_data_count, 1);
});

test("con 30+ trades y ventana de 7 días sí hay ganador", () => {
  const ranking = rankProfiles(
    [
      row({ key: "conservador", trades: 40, wins: 28, losses: 12, net_pnl: 12, blocks: 200 }),
      row({ key: "micro", trades: 35, wins: 20, losses: 15, net_pnl: 4, blocks: 200 }),
    ],
    window()
  );
  assert.equal(ranking.verdict, "WINNER");
  assert.equal(ranking.winner_key, "conservador");
});

test("ventana menor de 7 días no puede coronar ganador (vista rápida)", () => {
  const ranking = rankProfiles(
    [row({ key: "conservador", trades: 40, wins: 28, losses: 12, net_pnl: 12, blocks: 100 })],
    window(24)
  );
  assert.equal(ranking.verdict, "INSUFFICIENT_DATA");
  assert.equal(ranking.winner_key, null);
  assert.match(ranking.verdict_reason, /24h < mínimo 168h/);
});

test("intervalo de confianza Wilson del win rate acompaña cada PnL", () => {
  const [lo, hi] = wilsonWinRateCI(7, 10);
  assert.ok(lo < 70 && hi > 70, `IC95 de 7/10 debe contener 70%: [${lo}, ${hi}]`);
  assert.ok(hi - lo > 20, "con 10 trades el IC debe ser ancho (>20 pts)");
  const [lo50, hi50] = wilsonWinRateCI(35, 50);
  assert.ok(hi50 - lo50 < hi - lo, "con 50 trades el IC debe ser más estrecho que con 10");
  const ranking = rankProfiles([row({ key: "conservador" })], window());
  const r = ranking.rows[0];
  assert.ok(r.win_rate_ci_low < r.win_rate && r.win_rate_ci_high > r.win_rate);
});

test("filas con 0 trades NO se marcan como duplicados entre sí", () => {
  const ranking = rankProfiles(
    [
      row({ key: "caza_latigazos", trades: 0, wins: 0, losses: 0, net_pnl: 0, profit_factor: 0, max_drawdown: 0 }),
      row({ key: "reversion_finde", trades: 0, wins: 0, losses: 0, net_pnl: 0, profit_factor: 0, max_drawdown: 0 }),
    ],
    window()
  );
  assert.equal(ranking.rows.find((r) => r.key === "reversion_finde")!.duplicate_of, null);
  assert.equal(ranking.duplicate_count, 0);
});

test("duplicados empíricos: mismos números = un solo comportamiento", () => {
  const ranking = rankProfiles(
    [
      row({ key: "current", trades: 40, wins: 28, losses: 12, net_pnl: 12, blocks: 200 }),
      row({ key: "conservador", trades: 40, wins: 28, losses: 12, net_pnl: 12, blocks: 200 }),
      row({ key: "micro", trades: 35, wins: 20, losses: 15, net_pnl: 4, blocks: 200 }),
    ],
    window()
  );
  // La actual es duplicado del preset, no al revés; el preset sigue rankeado.
  assert.equal(ranking.rows.find((r) => r.key === "current")!.duplicate_of, "conservador");
  assert.equal(ranking.rows.find((r) => r.key === "conservador")!.duplicate_of, null);
  assert.equal(ranking.duplicate_count, 1);
  assert.equal(ranking.winner_key, "conservador");
});

test("alias estático: ganar_ronda comparte motor con ai_hibrido", () => {
  const ranking = rankProfiles(
    [
      row({ key: "ai_hibrido", trades: 40, wins: 20, losses: 20, net_pnl: -5, blocks: 200 }),
      row({ key: "ganar_ronda", trades: 40, wins: 20, losses: 20, net_pnl: -5, blocks: 200 }),
    ],
    window()
  );
  const gr = ranking.rows.find((r) => r.key === "ganar_ronda")!;
  assert.equal(gr.backtest_alias_of, "ai_hibrido");
  assert.equal(gr.duplicate_of, "ai_hibrido");
  assert.match(gr.duplicate_note || "", /Mismo comportamiento/);
});

test("estabilidad ante el tamaño: ganador distinto = SIN GANADOR ESTABLE", () => {
  const mk = (winnerKey: string, winnerLabel: string): ProfileRanking => {
    const base = rankProfiles([row({ key: winnerKey, label: winnerLabel })], window());
    return { ...base, winner_key: winnerKey, winner_label: winnerLabel, verdict: "WINNER" as const };
  };
  const unstable = assessSizeStability({
    "$25": mk("conservador", "Defensivo / Preservación"),
    "$50": mk("conservador", "Defensivo / Preservación"),
    "$100": mk("micro", "Defensivo / Selectivo"),
  });
  assert.equal(unstable.verdict, "SIN GANADOR ESTABLE");
  assert.match(unstable.reason, /cambia con el tamaño/);

  const stable = assessSizeStability({
    "$25": mk("conservador", "Defensivo / Preservación"),
    "$50": mk("conservador", "Defensivo / Preservación"),
    "$100": mk("conservador", "Defensivo / Preservación"),
  });
  assert.equal(stable.verdict, "STABLE");

  const noData = assessSizeStability({
    "$25": { ...mk("conservador", "X"), winner_key: null, winner_label: null, verdict: "INSUFFICIENT_DATA" as const },
    "$50": { ...mk("conservador", "X"), winner_key: null, winner_label: null, verdict: "INSUFFICIENT_DATA" as const },
    "$100": { ...mk("conservador", "X"), winner_key: null, winner_label: null, verdict: "INSUFFICIENT_DATA" as const },
  });
  assert.equal(noData.verdict, "DATOS INSUFICIENTES");
});

test("las 6 corridas reales del 30-nov no coronan ganador: 10-20 trades < 30", () => {
  // Corrida 6 (48h, $100): mejor perfil 20 trades. Con la puerta de 30,
  // el ranking debe decir DATOS INSUFICIENTES aunque el PnL sea +$23.51.
  const ranking = rankProfiles(
    [
      row({ key: "micro", label: "Defensivo / Selectivo", trades: 20, wins: 13, losses: 7, win_rate: 65, net_pnl: 23.51, profit_factor: 1.2, max_drawdown: 40.15, blocks: 195 }),
      row({ key: "conservador", label: "Defensivo / Preservación", trades: 20, wins: 11, losses: 9, win_rate: 55, net_pnl: -18.82, profit_factor: 0.86, max_drawdown: 62.53, blocks: 195 }),
      row({ key: "endgame_safe", label: "Cierre Seguro 1:30", trades: 1, wins: 1, losses: 0, win_rate: 100, net_pnl: 11.45, profit_factor: 11.45, max_drawdown: 0, blocks: 195 }),
      row({ key: "caza_latigazos", label: "Caza-Latigazos", trades: 0, wins: 0, losses: 0, win_rate: 0, net_pnl: 0, profit_factor: 0, max_drawdown: 0, blocks: 195 }),
    ],
    window(48)
  );
  assert.equal(ranking.verdict, "INSUFFICIENT_DATA");
  assert.equal(ranking.winner_key, null);
  assert.equal(MIN_TRADES_FOR_RANKING, 30);
});

test("ranking por régimen: la ventana registra el régimen aplicado", () => {
  const ranking = rankProfiles([row({ key: "micro", label: "Defensivo / Selectivo" })], {
    ...window(),
    regime: "weekday",
  });
  assert.equal(ranking.window.regime, "weekday");
  assert.equal(ranking.winner_key, "micro");
});

test("estabilidad por régimen: ganador distinto por régimen = SIN GANADOR ESTABLE", () => {
  const mk = (winnerKey: string, winnerLabel: string, regime: "weekday" | "weekend"): ProfileRanking => {
    const base = rankProfiles([row({ key: winnerKey, label: winnerLabel })], { ...window(), regime });
    return { ...base, winner_key: winnerKey, winner_label: winnerLabel, verdict: "WINNER" as const };
  };
  // Semana gana Preservación, fin de semana gana Selectivo: no hay ganador único.
  const unstable = assessRegimeStability({
    weekday: mk("conservador", "Defensivo / Preservación", "weekday"),
    weekend: mk("micro", "Defensivo / Selectivo", "weekend"),
  });
  assert.equal(unstable.verdict, "SIN GANADOR ESTABLE");
  assert.equal(unstable.winner_by_regime.weekday, "conservador");
  assert.equal(unstable.winner_by_regime.weekend, "micro");
  assert.match(unstable.reason, /cambia con el régimen/);

  // Mismo ganador en ambos: estable.
  const stable = assessRegimeStability({
    weekday: mk("conservador", "Defensivo / Preservación", "weekday"),
    weekend: mk("conservador", "Defensivo / Preservación", "weekend"),
  });
  assert.equal(stable.verdict, "STABLE");

  // Un régimen sin ganador válido: estable para el que sí tiene, y el otro queda sin ganador.
  const partial = assessRegimeStability({
    weekday: mk("conservador", "Defensivo / Preservación", "weekday"),
    weekend: { ...mk("conservador", "X", "weekend"), winner_key: null, winner_label: null, verdict: "INSUFFICIENT_DATA" as const },
  });
  assert.equal(partial.verdict, "STABLE");
  assert.equal(partial.winner_by_regime.weekend, null);
  assert.match(partial.reason, /sin ganador válido en: fin de semana/);

  // Ningún régimen con ganador: datos insuficientes.
  const noData = assessRegimeStability({
    weekday: { ...mk("conservador", "X", "weekday"), winner_key: null, winner_label: null, verdict: "INSUFFICIENT_DATA" as const },
    weekend: null,
  });
  assert.equal(noData.verdict, "DATOS INSUFICIENTES");
});
