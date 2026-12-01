import type { TradeRecord } from "./database.js";
import { classifyEntryOriginBucket, classifyStrategyLabel, extractTradePnlUsd, isClosedTradeSide } from "./analytics.js";

export type ShadowStrategyKey =
  | "ai_hibrido"
  | "ganar_ronda"
  | "automata_15m"
  | "conservador"
  | "endgame_safe"
  | "manual";

export interface ShadowStrategyRow {
  key: ShadowStrategyKey;
  label_es: string;
  is_active: boolean;
  source: "recorded" | "empty";
  rounds: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;
  pnl_usd: number;
  expectancy_usd: number;
  delta_vs_active_usd: number | null;
}

export interface ShadowStrategyComparison {
  active_profile_key: string;
  total_recorded_rounds: number;
  profiles: ShadowStrategyRow[];
  best_observed_key: ShadowStrategyKey | null;
  sample_note_es: string;
}

const SHADOW_CATALOG: ReadonlyArray<{ key: ShadowStrategyKey; label_es: string }> = [
  { key: "ai_hibrido", label_es: "IA + Quant Híbrido" },
  { key: "endgame_safe", label_es: "Endgame Élite 1:30" },
  { key: "ganar_ronda", label_es: "Tendencia Macro 60m" },
  { key: "automata_15m", label_es: "Autómata 3 Fases 15m" },
  { key: "conservador", label_es: "Defensivo / Preservación" },
  { key: "manual", label_es: "Manual / Copiloto" },
];

export function mapStrategyModeToShadowKey(strategyMode?: string | null): ShadowStrategyKey {
  const s = String(strategyMode || "").trim().toLowerCase();
  if (s === "ai_quant_hybrid" || s === "ai_gemini" || s === "ai_hibrido") return "ai_hibrido";
  if (s === "endgame_safe" || s === "copilot_endgame") return "endgame_safe";
  if (s === "round_winner" || s === "ganar_ronda") return "ganar_ronda";
  if (s === "smart_15m_automaton" || s === "automata_15m") return "automata_15m";
  if (s === "pro_context" || s === "conservador" || s === "chop_reversion") return "conservador";
  return "ai_hibrido";
}

function classifyShadowKeyFromReason(reason: string): ShadowStrategyKey {
  const origin = classifyEntryOriginBucket(reason);
  if (origin === "manual") return "manual";
  if (origin === "bot_endgame") return "endgame_safe";

  const lbl = classifyStrategyLabel(reason);
  if (lbl === "Gemini AI" || lbl === "Auto Híbrido") return "ai_hibrido";
  if (lbl === "Ganar Ronda" || lbl === "Auto Tendencia") return "ganar_ronda";
  if (lbl === "Autómata 15m") return "automata_15m";
  if (lbl === "Pro Contexto" || lbl === "Auto Reversión" || lbl === "Reversión Fin de Semana" || lbl === "Caza-Latigazos") {
    return "conservador";
  }
  return "ai_hibrido";
}

/**
 * Pure side-by-side comparison of strategies over REAL recorded rounds for the user & mode.
 * Never fabricates or extrapolates PnL when a profile has 0 recorded rounds.
 */
export function buildShadowStrategyComparison(
  trades: TradeRecord[],
  mode: string,
  userId = 1,
  activeStrategyMode = "ai_quant_hybrid"
): ShadowStrategyComparison {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();
  const activeKey = mapStrategyModeToShadowKey(activeStrategyMode);

  const modeRows = trades.filter(
    (r) => r.user_id === uid && String(r.mode || "").toLowerCase() === modeLower
  );

  const entryKeyByTicker = new Map<string, ShadowStrategyKey>();
  for (const r of modeRows) {
    if (isClosedTradeSide(r.side)) continue;
    const tk = String(r.ticker || "").trim();
    if (!tk) continue;
    entryKeyByTicker.set(tk, classifyShadowKeyFromReason(r.reason));
  }

  // Group closed PnL by unique 15m round ticker
  const roundMap = new Map<string, { key: ShadowStrategyKey; pnl: number }>();
  for (const r of modeRows) {
    if (!isClosedTradeSide(r.side)) continue;
    const tk = String(r.ticker || "").trim();
    if (!tk) continue;
    const key = entryKeyByTicker.get(tk) || classifyShadowKeyFromReason(r.reason);
    const cur = roundMap.get(tk) || { key, pnl: 0 };
    cur.pnl = Number((cur.pnl + extractTradePnlUsd(r)).toFixed(4));
    roundMap.set(tk, cur);
  }

  const acc: Record<
    ShadowStrategyKey,
    { rounds: number; wins: number; losses: number; grossWin: number; grossLoss: number; pnl: number }
  > = {
    ai_hibrido: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
    endgame_safe: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
    ganar_ronda: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
    automata_15m: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
    conservador: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
    manual: { rounds: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, pnl: 0 },
  };

  for (const rd of roundMap.values()) {
    const st = acc[rd.key];
    st.rounds += 1;
    st.pnl += rd.pnl;
    if (rd.pnl > 0.005) {
      st.wins += 1;
      st.grossWin += rd.pnl;
    } else if (rd.pnl < -0.005) {
      st.losses += 1;
      st.grossLoss += Math.abs(rd.pnl);
    }
  }

  const activePnl = acc[activeKey].rounds > 0 ? Number(acc[activeKey].pnl.toFixed(2)) : null;

  const profiles: ShadowStrategyRow[] = SHADOW_CATALOG.map((item) => {
    const st = acc[item.key];
    const decided = st.wins + st.losses;
    const wr = decided > 0 ? Number(((st.wins / decided) * 100).toFixed(1)) : 0;
    const pf =
      st.grossLoss > 0
        ? Number((st.grossWin / st.grossLoss).toFixed(2))
        : st.grossWin > 0
        ? 99.0
        : 0;
    const pnl = Number(st.pnl.toFixed(2));
    const expectancy = st.rounds > 0 ? Number((st.pnl / st.rounds).toFixed(2)) : 0;
    const deltaVsActive =
      st.rounds > 0 && activePnl !== null && item.key !== activeKey
        ? Number((pnl - activePnl).toFixed(2))
        : null;

    return {
      key: item.key,
      label_es: item.label_es,
      is_active: item.key === activeKey,
      source: st.rounds > 0 ? "recorded" : "empty",
      rounds: st.rounds,
      wins: st.wins,
      losses: st.losses,
      win_rate: wr,
      profit_factor: pf,
      pnl_usd: pnl,
      expectancy_usd: expectancy,
      delta_vs_active_usd: deltaVsActive,
    };
  });

  // Best observed only among profiles with at least 3 recorded rounds and positive PnL
  let bestKey: ShadowStrategyKey | null = null;
  let bestScore = -Infinity;
  for (const row of profiles) {
    if (row.rounds >= 3 && row.pnl_usd > 0) {
      const score = row.expectancy_usd * Math.min(20, row.rounds);
      if (score > bestScore) {
        bestScore = score;
        bestKey = row.key;
      }
    }
  }

  const totalRounds = roundMap.size;
  const populatedCount = profiles.filter((p) => p.rounds > 0).length;
  let sampleNoteEs = "";
  if (totalRounds === 0) {
    sampleNoteEs = "Sin rondas cerradas aún en este modo. A medida que operes o alternes perfiles, verás aquí su desempeño comparado real.";
  } else if (populatedCount < 2) {
    sampleNoteEs = `${totalRounds} ronda(s) reales registradas en 1 perfil. Prueba un segundo perfil o el Simulador What-If para comparar A/B.`;
  } else {
    sampleNoteEs = `${totalRounds} rondas reales agrupadas por bloque de 15m en ${populatedCount} perfiles (sin datos simulados).`;
  }

  return {
    active_profile_key: activeKey,
    total_recorded_rounds: totalRounds,
    profiles,
    best_observed_key: bestKey,
    sample_note_es: sampleNoteEs,
  };
}
