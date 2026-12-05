/**
 * profileHierarchy.ts — Parte 1, tareas 6 y 7.
 *
 * JERARQUÍA, NO VOTO. Solo un método tiene autoridad para cambiar el
 * perfil; los demás vetan o aconsejan:
 *   (a) el backtest (ventana ampliada de 7 días, mínimo de muestra cumplido,
 *       ganador estable ante el tamaño) propone el perfil candidato;
 *   (b) las reglas heurísticas pueden VETARLO si el régimen actual lo
 *       contradice (p. ej. no correr un perfil de tendencia en mercado
 *       plano), y el veto queda registrado con su motivo;
 *   (c) Gemini queda como ASESORÍA REGISTRADA, sin autoridad para cambiar
 *       el perfil, hasta que sus picks demuestren ventaja fuera de muestra.
 * Ningún método puede cambiar el perfil por su cuenta fuera de esta jerarquía.
 *
 * HISTÉRESIS: tiempo mínimo en un perfil (4 horas o 16 rondas — 16×15m = 4h,
 * así que el tiempo las cubre a ambas); para cambiar, el perfil nuevo debe
 * superar al actual por un margen claro (20% mejor en PnL neto por ronda);
 * enfriamiento tras cada cambio (sin otro cambio durante al menos 4 horas
 * salvo veto de reglas por cambio de régimen brusco, registrado).
 *
 * RÉGIMEN (30-nov-2026): en modo jerarquía el ranking debe ser del régimen
 * actual en America/Chicago (ver regime.ts): un ganador de fin de semana
 * no se selecciona un lunes y viceversa; un ranking mezclado ("all") o sin
 * régimen no autoriza ningún cambio.
 *
 * MODO: `hierarchy` (por defecto, jerarquía completa) o `rules` (solo
 * reglas, para validar el sistema). Se resuelve desde la variable de entorno
 * AUTO_SWITCH_MODE o desde el modo en memoria que fija el operador en el
 * panel (POST /api/profile-switch-mode). Pendiente: persistirlo como campo
 * de configuración en database.ts (lo gestiona otro agente; no se edita aquí).
 */
import { PRESETS_CFG } from "./presets.js";
import type { ProfileRanking } from "./profileRanking.js";
import { getRegime, regimeLabelES } from "./regime.js";

export const MIN_TIME_IN_PROFILE_MS = 4 * 3600_000; // 4h = 16 rondas de 15m
export const SWITCH_COOLDOWN_MS = 4 * 3600_000;
export const REQUIRED_PNL_MARGIN_PCT = 20;

export type AutoSwitchMode = "hierarchy" | "rules";

let memoryMode: AutoSwitchMode | null = null;

export function resolveAutoSwitchMode(): AutoSwitchMode {
  if (memoryMode) return memoryMode;
  const env = String(process.env.AUTO_SWITCH_MODE || "").trim().toLowerCase();
  return env === "rules" ? "rules" : "hierarchy";
}

export function setAutoSwitchMode(mode: AutoSwitchMode): void {
  memoryMode = mode;
}

export function resetAutoSwitchMode(): void {
  memoryMode = null;
}

// Perfiles de tendencia: solo tienen sentido con flujo direccional.
const TREND_PROFILE_KEYS = new Set(["ai_hibrido", "ganar_ronda", "automata_15m"]);
// Perfiles de reversión / fin de semana.
const REVERSION_PROFILE_KEYS = new Set(["reversion_finde", "caza_latigazos"]);

export interface RegimeSnapshotForVeto {
  regime: string;
  macro_60m_score: number;
  minutes_left: number;
  is_weekend: boolean;
  spread_cents: number | null;
  atr_pct?: number | null;
  series_ticker?: string | null;
}

export interface RulesVeto {
  vetoed: boolean;
  reason: string | null;
  /** Cambio brusco de régimen: permite un cambio de emergencia pese al enfriamiento. */
  abrupt_regime_change: boolean;
}

/**
 * Veto de reglas (tarea 6b): el régimen actual contradice al candidato.
 * No es una puntuación más: es un veto registrado con motivo.
 */
export function rulesVetoForCandidate(
  candidateKey: string,
  snap: RegimeSnapshotForVeto
): RulesVeto {
  const regime = String(snap.regime || "").toUpperCase();
  const isRange = regime.includes("RANGO") || regime.includes("LATERAL") || regime.includes("CHOP");
  const isFlat = isRange && Math.abs(Number(snap.macro_60m_score || 0)) < 30;
  const isTrend = regime.includes("TENDENCIA") || regime.includes("TREND");
  const spread = snap.spread_cents;

  // Mercado plano + perfil de tendencia = veto (el caso verificado del 30-nov:
  // las reglas recomendaban IA + Quant Tendencia en rango con sesgo, y ese
  // perfil perdía en las 6 corridas).
  if (isFlat && TREND_PROFILE_KEYS.has(candidateKey)) {
    return {
      vetoed: true,
      reason: `Veto de reglas: mercado plano (régimen ${snap.regime}, macro 60m ${snap.macro_60m_score}%) y el candidato ${PRESETS_CFG[candidateKey]?.label || candidateKey} es de tendencia`,
      abrupt_regime_change: false,
    };
  }
  // Reversión de fin de semana fuera de fin de semana, con ATR > 0.25% o tendencia Macro 60m fuerte = veto.
  const atrPct =
    snap.atr_pct !== undefined && snap.atr_pct !== null && Number.isFinite(Number(snap.atr_pct))
      ? Math.max(0, Number(snap.atr_pct))
      : null;
  const seriesUpper = String(snap.series_ticker || "").trim().toUpperCase();
  const isBtcEth = seriesUpper === "KXBTC15M" || seriesUpper === "KXETH15M";
  const maxSafeAtr = isBtcEth ? 0.65 : 0.42;

  if (REVERSION_PROFILE_KEYS.has(candidateKey)) {
    if (!snap.is_weekend) {
      return {
        vetoed: true,
        reason: `Veto de reglas: ${PRESETS_CFG[candidateKey]?.label || candidateKey} es de fin de semana y hoy no es fin de semana`,
        abrupt_regime_change: false,
      };
    }
    if (atrPct !== null && atrPct > 0.25) {
      return {
        vetoed: true,
        reason: `Veto de reglas: volatilidad ATR 1m (${atrPct.toFixed(2)}% > 0.25%) demasiado alta para reversión con SL -8¢`,
        abrupt_regime_change: false,
      };
    }
    if (Math.abs(Number(snap.macro_60m_score || 0)) >= 60) {
      return {
        vetoed: true,
        reason: `Veto de reglas: tendencia Macro 60m fuerte (${snap.macro_60m_score}%) bloquea reversión contra tendencia`,
        abrupt_regime_change: false,
      };
    }
  }
  // Endgame fuera de su ventana = veto.
  if (candidateKey === "endgame_safe" && (snap.minutes_left < 0.35 || snap.minutes_left > 2.1)) {
    return {
      vetoed: true,
      reason: `Veto de reglas: Cierre Seguro 1:30 solo opera con 0.35–2.1m restantes (ahora ${snap.minutes_left}m)`,
      abrupt_regime_change: false,
    };
  }
  // Libro ilíquido o volatilidad flash-crash: ningún perfil agresivo.
  const isExtremeVolCrash = atrPct !== null && atrPct > maxSafeAtr;
  if (spread !== null && spread >= 8 && TREND_PROFILE_KEYS.has(candidateKey)) {
    return {
      vetoed: true,
      reason: `Veto de reglas: spread ${spread}¢ (libro ilíquido); perfil de tendencia bloqueado`,
      abrupt_regime_change: true,
    };
  }
  if (isExtremeVolCrash && TREND_PROFILE_KEYS.has(candidateKey)) {
    return {
      vetoed: true,
      reason: `Veto de reglas: volatilidad extrema (ATR ${atrPct!.toFixed(2)}% > ${maxSafeAtr}%); perfil agresivo bloqueado`,
      abrupt_regime_change: true,
    };
  }
  // Cambio brusco de régimen (spread ilíquido >=8¢ o flash-crash ATR > maxSafeAtr)
  // habilita la excepción de emergencia del enfriamiento hacia el perfil defensivo.
  const abrupt =
    (spread !== null && spread >= 8 && (isTrend || isRange)) ||
    isExtremeVolCrash;
  return { vetoed: false, reason: null, abrupt_regime_change: abrupt };
}

export interface HierarchyDecisionInput {
  mode: AutoSwitchMode;
  autoSelectEnabled: boolean;
  openPositionsCount: number;
  adminOverridePreset: string | null;
  currentKey: string | null;
  /** Candidato que proponen las reglas (o el backtest, según el modo). */
  candidateKey: string | null;
  /** Ranking vigente del backtest (7 días, mínimo cumplido). */
  ranking: ProfileRanking | null;
  rules: { recommended_key: string; confidence: number; score_lead: number } | null;
  gemini: { recommended_preset: string; confidence: number } | null;
  regime: RegimeSnapshotForVeto;
  elapsedSinceLastSwitchMs: number;
  consecutiveTicks: number;
  /** Rollover mecánico endgame→nueva ronda: no es una selección de perfil. */
  isEndgameRollover: boolean;
}

export interface HierarchyDecision {
  allowed: boolean;
  targetKey: string | null;
  method: "backtest" | "rules" | "emergency_rules" | "none";
  reason: string;
  veto: { by: "rules"; reason: string } | null;
  /** Margen de PnL/ronda del candidato sobre el actual, en %. null si no computable. */
  margin_pct: number | null;
  gemini_agrees: boolean | null;
}

/** Margen % del candidato sobre el actual en PnL neto por ronda. */
export function pnlMarginPct(
  ranking: ProfileRanking,
  candidateKey: string,
  currentKey: string | null
): number | null {
  const cand = ranking.rows.find((r) => r.key === candidateKey);
  if (!cand || cand.status !== "ranked") return null;
  if (!currentKey) return null;
  const cur = ranking.rows.find((r) => r.key === currentKey);
  if (!cur || cur.status !== "ranked") return null; // actual sin ranking: margen no computable
  if (cur.pnl_per_round <= 0) return cand.pnl_per_round > 0 ? Number.POSITIVE_INFINITY : 0;
  return Number((((cand.pnl_per_round - cur.pnl_per_round) / Math.abs(cur.pnl_per_round)) * 100).toFixed(1));
}

/**
 * Decisión autoritativa de cambio de perfil. Pura y testeable: no toca
 * configuración, no ordena, no llama a Gemini.
 */
export function decideProfileSwitch(input: HierarchyDecisionInput): HierarchyDecision {
  const noVeto = { allowed: false, targetKey: null, method: "none" as const, reason: "", veto: null, margin_pct: null, gemini_agrees: null };
  const deny = (reason: string, veto: HierarchyDecision["veto"] = null, margin: number | null = null): HierarchyDecision => ({
    ...noVeto, reason, veto, margin_pct: margin,
  });

  if (input.adminOverridePreset) {
    return deny("Bloqueado por override manual del Admin");
  }
  if (!input.autoSelectEnabled) {
    return deny("Auto-cambio desactivado");
  }
  if (input.openPositionsCount > 0) {
    return deny("Hay posiciones abiertas; el cambio espera al cierre");
  }
  // Rollover mecánico endgame→nueva ronda: no es selección, no pasa por la jerarquía.
  if (input.isEndgameRollover && input.candidateKey && input.candidateKey !== input.currentKey) {
    return {
      allowed: true,
      targetKey: input.candidateKey,
      method: "rules",
      reason: "Rollover endgame→nueva ronda (mecánico, sin histéresis)",
      veto: null,
      margin_pct: null,
      gemini_agrees: null,
    };
  }
  if (!input.candidateKey || input.candidateKey === input.currentKey) {
    return deny("Sin cambio: mismo perfil");
  }

  const geminiAgrees =
    input.gemini && input.candidateKey ? input.gemini.recommended_preset === input.candidateKey : null;

  // --- Veto de reglas (aplica en ambos modos) ---
  const veto = rulesVetoForCandidate(input.candidateKey, input.regime);
  if (veto.vetoed) {
    return deny(`Cambio bloqueado: ${veto.reason}`, { by: "rules", reason: veto.reason! }, null);
  }

  // --- Excepción de emergencia: cambio brusco de régimen hacia el perfil
  // defensivo, pese al enfriamiento (registrado como emergency_rules). ---
  const isEmergency =
    veto.abrupt_regime_change && input.candidateKey === "conservador";
  if (isEmergency) {
    return {
      allowed: true,
      targetKey: input.candidateKey,
      method: "emergency_rules",
      reason: "Emergencia por cambio brusco de régimen: cambio al perfil defensivo pese al enfriamiento",
      veto: null,
      margin_pct: null,
      gemini_agrees: geminiAgrees,
    };
  }

  if (input.mode === "hierarchy") {
    // (a) Solo el backtest propone.
    if (!input.ranking || input.ranking.verdict !== "WINNER" || !input.ranking.winner_key) {
      return deny(
        `Sin ranking válido de backtest (7 días, mínimo ${30} trades): ${input.ranking ? input.ranking.verdict_reason : "no hay ranking cacheado; corre un backtest de 7 días primero"}. Las reglas no pueden proponer por su cuenta`
      );
    }
    if (input.ranking.winner_key !== input.candidateKey) {
      return deny(
        `El backtest propone ${input.ranking.winner_label} y el candidato era ${PRESETS_CFG[input.candidateKey]?.label || input.candidateKey}: la jerarquía exige que el candidato sea el ganador del backtest`
      );
    }
    // (a2) RÉGIMEN (30-nov-2026): el ranking debe ser del régimen ACTUAL
    // en America/Chicago. Un ganador de fin de semana NO se selecciona un
    // lunes y viceversa; un ranking mezclado ("all") o sin régimen
    // registrado no autoriza ningún cambio (sus números mezclan regímenes).
    const currentRegime = getRegime(Date.now());
    const rankingRegime = input.ranking.window.regime;
    if (rankingRegime !== currentRegime) {
      return deny(
        rankingRegime === undefined
          ? `Régimen del ranking desconocido: no se puede verificar que el ganador sea del régimen actual (${regimeLabelES(currentRegime)}); corre un backtest con filtro de régimen antes de cambiar`
          : rankingRegime === "all"
            ? `Ranking mezclado (all): el ganador sale de números de semana y fin de semana juntos; corre un backtest del régimen actual (${regimeLabelES(currentRegime)}) antes de cambiar`
            : `Régimen distinto: el ranking es de ${regimeLabelES(rankingRegime)} y hoy es ${regimeLabelES(currentRegime)}; un ganador de fin de semana no se selecciona un lunes y viceversa`
      );
    }
    // (b) Margen del 20% en PnL neto por ronda sobre el perfil actual.
    const margin = pnlMarginPct(input.ranking, input.candidateKey, input.currentKey);
    if (margin !== null && margin !== Number.POSITIVE_INFINITY && margin < REQUIRED_PNL_MARGIN_PCT) {
      return deny(
        `Margen insuficiente: el candidato supera al actual solo ${margin}% en PnL/ronda (mínimo ${REQUIRED_PNL_MARGIN_PCT}%)`,
        null,
        margin
      );
    }
    // (c) Gemini solo asesora: su desacuerdo no bloquea, su acuerdo no autoriza.
    // (d) Histéresis: 4h mínimo en el perfil / enfriamiento.
    if (input.elapsedSinceLastSwitchMs < MIN_TIME_IN_PROFILE_MS) {
      const remainingMin = Math.ceil((MIN_TIME_IN_PROFILE_MS - input.elapsedSinceLastSwitchMs) / 60_000);
      return deny(
        `Histéresis: lleva ${Math.floor(input.elapsedSinceLastSwitchMs / 60_000)}m en el perfil actual; faltan ${remainingMin}m para el mínimo de 4h`,
        null,
        margin
      );
    }
    return {
      allowed: true,
      targetKey: input.candidateKey,
      method: "backtest",
      reason: `Jerarquía: backtest propone ${input.ranking.winner_label} (PnL/ronda, margen ${margin === Number.POSITIVE_INFINITY ? "∞" : `${margin}%`} sobre el actual), reglas no vetan, Gemini ${geminiAgrees === true ? "coincide (asesoría)" : geminiAgrees === false ? "discrepa (asesoría, no bloquea)" : "sin recomendación"}`,
      veto: null,
      margin_pct: margin === Number.POSITIVE_INFINITY ? null : margin,
      gemini_agrees: geminiAgrees,
    };
  }

  // --- Modo "rules": solo las reglas proponen (validación del sistema). ---
  if (!input.rules) {
    return deny("Modo solo-reglas sin decisión de reglas");
  }
  if (input.rules.recommended_key !== input.candidateKey) {
    return deny("El candidato no coincide con la recomendación de reglas");
  }
  if (input.rules.confidence < 78) {
    return deny(`Confianza de reglas ${input.rules.confidence}% < 78%`);
  }
  if (input.rules.score_lead < 4) {
    return deny(`Ventaja de reglas ${input.rules.score_lead} pts < 4 pts`);
  }
  if (input.consecutiveTicks < 2) {
    return deny(`Confirmación pendiente: ${input.consecutiveTicks}/2 ticks consecutivos`);
  }
  if (input.elapsedSinceLastSwitchMs < MIN_TIME_IN_PROFILE_MS) {
    const remainingMin = Math.ceil((MIN_TIME_IN_PROFILE_MS - input.elapsedSinceLastSwitchMs) / 60_000);
    return deny(
      `Histéresis: lleva ${Math.floor(input.elapsedSinceLastSwitchMs / 60_000)}m en el perfil actual; faltan ${remainingMin}m para el mínimo de 4h`
    );
  }
  return {
    allowed: true,
    targetKey: input.candidateKey,
    method: "rules",
    reason: `Modo solo-reglas: ${PRESETS_CFG[input.candidateKey]?.label || input.candidateKey} (confianza ${input.rules.confidence}%, ventaja ${input.rules.score_lead} pts, ${input.consecutiveTicks} ticks); Gemini ${geminiAgrees === true ? "coincide" : geminiAgrees === false ? "discrepa (asesoría)" : "sin recomendación"}`,
    veto: null,
    margin_pct: null,
    gemini_agrees: geminiAgrees,
  };
}
