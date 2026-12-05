import test from "node:test";
import assert from "node:assert/strict";
import {
  decideProfileSwitch,
  pnlMarginPct,
  rulesVetoForCandidate,
  MIN_TIME_IN_PROFILE_MS,
  type HierarchyDecisionInput,
} from "./profileHierarchy.js";
import { rankProfiles, type ProfileRanking } from "./profileRanking.js";
import { getRegime, type Regime } from "./regime.js";

function rankingWith(winnerKey: string, winnerPnlPerRound: number, currentKey = "conservador", currentPnlPerRound = 0.05, regime: Regime | "all" | undefined = getRegime(Date.now())): ProfileRanking {
  const blocks = 700;
  const rows = [
    {
      key: winnerKey, label: winnerKey, strategy: "pro_context", prob_model: "student_t_jumps",
      trades: 60, wins: 39, losses: 21, win_rate: 65, net_pnl: winnerPnlPerRound * blocks,
      profit_factor: 1.4, max_drawdown: 5, blocks,
    },
    {
      key: currentKey, label: currentKey, strategy: "pro_context", prob_model: "student_t_jumps",
      trades: 55, wins: 33, losses: 22, win_rate: 60, net_pnl: currentPnlPerRound * blocks,
      profit_factor: 1.2, max_drawdown: 6, blocks,
    },
  ];
  const r = rankProfiles(rows, {
    hours: 168, window_start: "2026-11-23T00:00:00.000Z", window_end: "2026-11-30T00:00:00.000Z",
    frozen_at: "2026-11-30T00:00:00.000Z", usd_per_trade: 25, series_ticker: "KXBTC15M",
    regime,
  });
  return r;
}

const regimeTrend = { regime: "TENDENCIA ALCISTA", macro_60m_score: 70, minutes_left: 10, is_weekend: false, spread_cents: 3 };
const regimeFlat = { regime: "RANGO LATERAL", macro_60m_score: 10, minutes_left: 10, is_weekend: false, spread_cents: 3 };

function baseInput(over: Partial<HierarchyDecisionInput> = {}): HierarchyDecisionInput {
  return {
    mode: "hierarchy",
    autoSelectEnabled: true,
    openPositionsCount: 0,
    adminOverridePreset: null,
    currentKey: "conservador",
    candidateKey: "micro",
    ranking: rankingWith("micro", 0.08),
    rules: { recommended_key: "micro", confidence: 85, score_lead: 8 },
    gemini: { recommended_preset: "micro", confidence: 85 },
    regime: regimeTrend,
    elapsedSinceLastSwitchMs: MIN_TIME_IN_PROFILE_MS + 60_000,
    consecutiveTicks: 3,
    isEndgameRollover: false,
    ...over,
  };
}

test("jerarquía: el backtest propone y el cambio se autoriza con margen ≥20% y 4h cumplidas", () => {
  const d = decideProfileSwitch(baseInput());
  assert.equal(d.allowed, true);
  assert.equal(d.targetKey, "micro");
  assert.equal(d.method, "backtest");
  assert.ok((d.margin_pct ?? 0) >= 20, `margen ${(d.margin_pct)}% debe ser ≥20%`);
});

test("jerarquía: las reglas pueden VETAR al candidato (tendencia en mercado plano)", () => {
  const veto = rulesVetoForCandidate("ai_hibrido", regimeFlat);
  assert.equal(veto.vetoed, true);
  assert.match(veto.reason || "", /mercado plano/);
  const d = decideProfileSwitch(baseInput({
    candidateKey: "ai_hibrido",
    ranking: rankingWith("ai_hibrido", 0.08),
    rules: { recommended_key: "ai_hibrido", confidence: 90, score_lead: 10 },
    regime: regimeFlat,
  }));
  assert.equal(d.allowed, false);
  assert.ok(d.veto && d.veto.by === "rules");
});

test("jerarquía: Gemini NO cambia el perfil por sí sola (aunque recomiende otro)", () => {
  // Gemini recomienda automata_15m, backtest y reglas proponen micro.
  const d = decideProfileSwitch(baseInput({
    gemini: { recommended_preset: "automata_15m", confidence: 95 },
  }));
  assert.equal(d.allowed, true);
  assert.equal(d.targetKey, "micro");
  assert.equal(d.gemini_agrees, false);
  // Y si SOLO Gemini propone un cambio (sin backtest ni reglas), no hay cambio.
  const onlyGemini = decideProfileSwitch(baseInput({
    candidateKey: "automata_15m",
    ranking: rankingWith("micro", 0.08),
    rules: { recommended_key: "micro", confidence: 85, score_lead: 8 },
    gemini: { recommended_preset: "automata_15m", confidence: 95 },
  }));
  assert.equal(onlyGemini.allowed, false);
  assert.match(onlyGemini.reason, /backtest propone/);
});

test("jerarquía: sin ranking válido no hay cambio (las reglas no proponen solas)", () => {
  const d = decideProfileSwitch(baseInput({ ranking: null }));
  assert.equal(d.allowed, false);
  assert.match(d.reason, /Sin ranking válido/);
});

test("histéresis: no hay cambio antes de 4h en el perfil", () => {
  const d = decideProfileSwitch(baseInput({ elapsedSinceLastSwitchMs: 60 * 60_000 }));
  assert.equal(d.allowed, false);
  assert.match(d.reason, /Histéresis/);
  assert.match(d.reason, /4h/);
});

test("histéresis: margen por debajo del 20% bloquea aunque hayan pasado 4h", () => {
  // micro 0.055/ronda vs actual 0.05/ronda = +10% < 20%.
  const d = decideProfileSwitch(baseInput({ ranking: rankingWith("micro", 0.055) }));
  assert.equal(d.allowed, false);
  assert.match(d.reason, /Margen insuficiente/);
  assert.ok(d.margin_pct !== null && d.margin_pct < 20);
});

test("histéresis: margen del 20% exacto se calcula sobre PnL/ronda", () => {
  assert.equal(pnlMarginPct(rankingWith("micro", 0.06), "micro", "conservador"), 20);
  assert.equal(pnlMarginPct(rankingWith("micro", 0.055), "micro", "conservador"), 10);
});

test("histéresis: enfriamiento de 4h, salvo emergencia por cambio brusco de régimen", () => {
  // Dentro del enfriamiento, cambio normal bloqueado…
  const blocked = decideProfileSwitch(baseInput({ elapsedSinceLastSwitchMs: 30 * 60_000 }));
  assert.equal(blocked.allowed, false);
  // …pero un cambio brusco hacia el perfil defensivo sí pasa como emergencia.
  const emergency = decideProfileSwitch(baseInput({
    elapsedSinceLastSwitchMs: 30 * 60_000,
    candidateKey: "conservador",
    currentKey: "ai_hibrido",
    ranking: rankingWith("conservador", 0.08, "ai_hibrido", 0.05),
    rules: { recommended_key: "conservador", confidence: 90, score_lead: 12 },
    regime: { regime: "TENDENCIA BAJISTA", macro_60m_score: -80, minutes_left: 10, is_weekend: false, spread_cents: 9 },
  }));
  assert.equal(emergency.allowed, true);
  assert.equal(emergency.method, "emergency_rules");
});

test("modo solo-reglas: las reglas proponen con sus puertas clásicas + histéresis 4h", () => {
  const ok = decideProfileSwitch(baseInput({
    mode: "rules",
    ranking: null, // en modo reglas no hace falta ranking
    candidateKey: "micro",
    rules: { recommended_key: "micro", confidence: 85, score_lead: 8 },
  }));
  assert.equal(ok.allowed, true);
  assert.equal(ok.method, "rules");

  const lowConf = decideProfileSwitch(baseInput({
    mode: "rules", ranking: null,
    rules: { recommended_key: "micro", confidence: 70, score_lead: 8 },
  }));
  assert.equal(lowConf.allowed, false);

  const tooSoon = decideProfileSwitch(baseInput({
    mode: "rules", ranking: null,
    elapsedSinceLastSwitchMs: 60 * 60_000,
  }));
  assert.equal(tooSoon.allowed, false);
  assert.match(tooSoon.reason, /Histéresis/);
});

test("rollover endgame→nueva ronda no pasa por la jerarquía (mecánico)", () => {
  const d = decideProfileSwitch(baseInput({
    ranking: null,
    isEndgameRollover: true,
    elapsedSinceLastSwitchMs: 60_000,
    candidateKey: "ganar_ronda",
    currentKey: "endgame_safe",
  }));
  assert.equal(d.allowed, true);
  assert.match(d.reason, /Rollover/);
});

test("jerarquía por régimen: un ganador de fin de semana NO se selecciona un lunes y viceversa", () => {
  const today = getRegime(Date.now());
  const other: Regime = today === "weekday" ? "weekend" : "weekday";
  const d = decideProfileSwitch(baseInput({
    ranking: rankingWith("micro", 0.08, "conservador", 0.05, other),
  }));
  assert.equal(d.allowed, false);
  assert.match(d.reason, /Régimen distinto/);
  // Y con el régimen actual sí se autoriza (el caso base ya lo cubre).
  const ok = decideProfileSwitch(baseInput({
    ranking: rankingWith("micro", 0.08, "conservador", 0.05, today),
  }));
  assert.equal(ok.allowed, true);
});

test("jerarquía por régimen: ranking mezclado (all) o sin régimen no autoriza cambio", () => {
  const mixed = decideProfileSwitch(baseInput({
    ranking: rankingWith("micro", 0.08, "conservador", 0.05, "all"),
  }));
  assert.equal(mixed.allowed, false);
  assert.match(mixed.reason, /mezclado/);

  // Sin clave `regime` en la ventana (ranking construido antes del cambio):
  // no se puede verificar el régimen, así que no autoriza nada.
  const noRegimeRanking = rankingWith("micro", 0.08);
  delete (noRegimeRanking.window as Record<string, unknown>).regime;
  const unknown = decideProfileSwitch(baseInput({ ranking: noRegimeRanking }));
  assert.equal(unknown.allowed, false);
  assert.match(unknown.reason, /desconocido/);
});

test("jerarquía por régimen: el veto de fin de semana sigue aplicando aunque el ranking sea del régimen actual", () => {
  // Reversión de fin de semana en día de semana: veto de reglas (no de régimen del ranking).
  const d = decideProfileSwitch(baseInput({
    candidateKey: "reversion_finde",
    ranking: rankingWith("reversion_finde", 0.08, "conservador", 0.05, getRegime(Date.now())),
    rules: { recommended_key: "reversion_finde", confidence: 90, score_lead: 10 },
    regime: { ...regimeTrend, is_weekend: false },
  }));
  assert.equal(d.allowed, false);
  assert.ok(d.veto && d.veto.by === "rules");
});

test("emergencia defensiva por flash-crash ATR (>0.65% en BTC) y veto a reversión en finde volátil", () => {
  const emergencyAtr = decideProfileSwitch(baseInput({
    elapsedSinceLastSwitchMs: 15 * 60_000,
    candidateKey: "conservador",
    currentKey: "automata_15m",
    ranking: null,
    rules: { recommended_key: "conservador", confidence: 90, score_lead: 15 },
    regime: {
      regime: "TENDENCIA BAJISTA",
      macro_60m_score: -100,
      minutes_left: 8,
      is_weekend: false,
      spread_cents: 2,
      atr_pct: 0.82,
      series_ticker: "KXBTC15M",
    },
  }));
  assert.equal(emergencyAtr.allowed, true);
  assert.equal(emergencyAtr.method, "emergency_rules");
  assert.equal(emergencyAtr.targetKey, "conservador");

  const vetoHighAtrWeekend = rulesVetoForCandidate("reversion_finde", {
    regime: "RANGO",
    macro_60m_score: 0,
    minutes_left: 8,
    is_weekend: true,
    spread_cents: 1,
    atr_pct: 0.52,
    series_ticker: "KXBTC15M",
  });
  assert.equal(vetoHighAtrWeekend.vetoed, true);
  assert.match(vetoHighAtrWeekend.reason || "", /ATR/);
});
