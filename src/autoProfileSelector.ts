import type { BotConfig } from "./database.js";
import { PRESETS_CFG, type PresetDefinition } from "./presets.js";
import { VALID_PROB_MODELS } from "./probModels.js";

export interface AutoProfileMarketSnapshot {
  regime?: string | null;
  macro_60m_score?: number | null;
  macro_60m_label?: string | null;
  atr_pct?: number | null;
  spread_cents?: number | null;
  rsi?: number | null;
  bb_pos?: number | null; // 0..100
  vol_ratio?: number | null;
  minutes_left?: number | null;
  yes_ask?: number | null;
  no_ask?: number | null;
  dist_atr_ratio?: number | null;
  ai_available?: boolean;
  balance_usd?: number | null;
  series_ticker?: string | null;
  is_weekend?: boolean;
}

export interface ProfileScoreItem {
  key: string;
  label: string;
  label_en?: string;
  badge: string;
  score: number;
  fit_es: string;
  fit_en: string;
}

export interface AutoProfileSelectionResult {
  recommended_key: string;
  label: string;
  label_en?: string;
  short_label: string;
  short_label_en?: string;
  badge: string;
  confidence: number;
  score_lead?: number;
  market_condition_es: string;
  market_condition_en: string;
  reason_es: string;
  reason_en: string;
  metrics: {
    regime: string;
    macro_60m_score: number;
    atr_pct: number;
    spread_cents: number | null;
    rsi: number;
    bb_pos: number;
    vol_ratio: number;
    minutes_left: number;
    ai_available: boolean;
  };
  top_candidates: ProfileScoreItem[];
  evaluated_at: string;
}

const ADAPTIVE_STRATEGY_KEYS: Array<keyof BotConfig> = [
  "strategy_mode",
  "prob_model",
  "min_edge_cents",
  "max_spread_cents",
  "min_price_cents",
  "max_price_cents",
  "min_minutes_left",
  "max_minutes_left",
  "tp_cents",
  "sl_cents",
  "use_kelly",
  "kelly_fraction",
  "min_atr_pct",
  "max_atr_pct",
  "rsi_overbought",
  "rsi_oversold",
  "max_trades_per_market",
  "max_daily_trades_per_series",
  "dynamic_trades_by_volatility",
  "reentry_cooldown_sec",
  "maker_entry",
  "maker_timeout_sec",
  "poll_interval_sec",
  "ai_min_confidence",
  "midround_gamma_shield_enabled",
  "midround_min_minutes",
  "midround_min_strike_atr",
  "strike_shield_enabled",
  "smart_maker_first_enabled",
  "pre_endgame_discount_enabled",
  "elastic_tp_enabled",
  "weekend_auto_schedule",
];

/**
 * Extracts ONLY safe strategy/filter/execution fields from a preset so auto-switching
 * NEVER overwrites API keys, mode (demo/live), series_ticker, contracts_per_trade,
 * daily spend/loss/profit caps, schedule hours, ntfy_topic, or auto_select_profile.
 */
export function extractAdaptivePresetPatch(presetKey: string): Partial<BotConfig> {
  const preset = PRESETS_CFG[presetKey];
  if (!preset) return {};
  const patch: Partial<BotConfig> = {};
  for (const k of ADAPTIVE_STRATEGY_KEYS) {
    const val = (preset as any)[k];
    if (val !== undefined) {
      (patch as any)[k] = val;
    }
  }
  if (patch.prob_model && !VALID_PROB_MODELS.has(patch.prob_model as any)) {
    patch.prob_model = "ensemble";
  }
  if (patch.poll_interval_sec !== undefined) {
    const rawPoll = Number(patch.poll_interval_sec || 2);
    patch.poll_interval_sec = Number.isFinite(rawPoll) ? Math.max(0.5, Math.round(rawPoll * 10) / 10) : 2;
  }
  if (patch.ai_min_confidence === undefined) {
    patch.ai_min_confidence = 72;
  }
  const isAutomaton = patch.strategy_mode === "smart_15m_automaton";
  const isWeekendMode = patch.strategy_mode === "weekend_overreaction";
  if (patch.strike_shield_enabled === undefined) {
    patch.strike_shield_enabled = isAutomaton ? 0 : 1;
  }
  if (patch.smart_maker_first_enabled === undefined) {
    patch.smart_maker_first_enabled = Number(patch.maker_entry || 0) === 1 ? 0 : 1;
  }
  if (patch.pre_endgame_discount_enabled === undefined) {
    patch.pre_endgame_discount_enabled = isAutomaton ? 1 : 0;
  }
  if (patch.elastic_tp_enabled === undefined) {
    patch.elastic_tp_enabled = 0;
  }
  if (patch.weekend_auto_schedule === undefined) {
    patch.weekend_auto_schedule = isWeekendMode ? 1 : 0;
  }
  patch.auto_endgame_harvest = 1;
  patch.copilot_endgame_only = patch.strategy_mode === "copilot_endgame" ? 1 : 0;
  return patch;
}

/**
 * Identifies which built-in preset currently matches the bot's active configuration.
 */
export function detectActivePresetKey(cfg: Partial<BotConfig>): string | null {
  const strat = String(cfg.strategy_mode || "");
  if (strat === "copilot_endgame" || Number(cfg.copilot_endgame_only || 0) === 1) return null;
  const model = String(cfg.prob_model || "");
  const maker = Number(cfg.maker_entry || 0) ? 1 : 0;

  if (strat === "ai_quant_hybrid") return "ai_hibrido";
  if (strat === "round_winner") return "ganar_ronda";
  if (strat === "smart_15m_automaton") return "automata_15m";
  if (strat === "chop_reversion") return "caza_latigazos";
  if (strat === "endgame_safe") return "endgame_safe";
  if (strat === "weekend_overreaction") return "reversion_finde";

  if (strat === "pro_context") {
    if (maker === 1) return "maker";
    if (Number(cfg.use_kelly || 0) === 0 && Number(cfg.max_price_cents || 76) <= 68 && Number(cfg.max_spread_cents || 5) <= 4) {
      return "micro";
    }
    if (Number(cfg.kelly_fraction || 0.25) <= 0.19 && Number(cfg.max_spread_cents || 5) <= 4) {
      return "conservador";
    }
    if (model === "student_t_jumps") return "equilibrado";
  }
  return null;
}

/**
 * Returns the relative exposure multiplier (0.5x .. 1.0x) associated with the active strategy profile
 * so conservative/defensive profiles scale down USD size proportionally at ANY account balance ($20 to $100k+).
 */
export function getActiveProfileRiskMult(cfg: Partial<BotConfig>): number {
  const key = detectActivePresetKey(cfg);
  if (!key || !PRESETS_CFG[key]) return 1.0;
  const m = Number(PRESETS_CFG[key].risk_mult);
  return Number.isFinite(m) && m > 0 ? m : 1.0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Pure deterministic market-regime scoring engine that selects the optimal calibrated
 * strategy profile from PRESETS_CFG based on real-time market microstructure & volatility.
 */
export function selectBestProfileForMarket(
  snapshot: AutoProfileMarketSnapshot,
  opts: { excludeDiscarded?: boolean } = {}
): AutoProfileSelectionResult {
  const regimeRaw = String(snapshot.regime || "NEUTRAL").trim().toUpperCase();
  const isTrend = regimeRaw.includes("TENDENCIA") || regimeRaw.includes("TREND");
  const isRange = regimeRaw.includes("RANGO") || regimeRaw.includes("CHOP") || regimeRaw.includes("LATERAL");
  const rawMacro = num(snapshot.macro_60m_score, 0);
  // marketAnalyzer emits macro_60m_score in [-100, +100]; also support legacy [-3, +3] callers cleanly
  const macroLabel = String(snapshot.macro_60m_label || "").trim().toUpperCase();
  const normalizedMacroMag = Math.round(
    Math.abs(rawMacro) > 0 && Math.abs(rawMacro) <= 3
      ? clamp((Math.abs(rawMacro) / 3) * 100, 0, 100)
      : clamp(Math.abs(rawMacro), 0, 100)
  );
  let macroScore: number;
  if (macroLabel.includes("BAJ") || macroLabel.includes("BEAR")) {
    macroScore = -normalizedMacroMag;
  } else if (macroLabel.includes("ALC") || macroLabel.includes("BULL")) {
    macroScore = normalizedMacroMag;
  } else if (macroLabel.includes("INDEC") || macroLabel.includes("NEUT")) {
    macroScore = 0;
  } else {
    macroScore = rawMacro < 0 ? -normalizedMacroMag : normalizedMacroMag;
  }
  const absMacro = Math.abs(macroScore);
  const strongMacro = absMacro >= 60;
  const modMacro = absMacro >= 30;
  const atrPct = Math.max(0, num(snapshot.atr_pct, 0.12));
  const spread =
    snapshot.spread_cents !== undefined && snapshot.spread_cents !== null && Number.isFinite(Number(snapshot.spread_cents))
      ? Math.max(0, Number(snapshot.spread_cents))
      : null;
  const rsi = clamp(num(snapshot.rsi, 50), 0, 100);
  const bbPos = clamp(num(snapshot.bb_pos, 50), 0, 100);
  const volRatio = Math.max(0, num(snapshot.vol_ratio, 1.0));
  const minutesLeft = clamp(num(snapshot.minutes_left, 7.5), 0, 15);
  const yesAsk = snapshot.yes_ask != null && Number.isFinite(Number(snapshot.yes_ask)) ? Number(snapshot.yes_ask) : null;
  const noAsk = snapshot.no_ask != null && Number.isFinite(Number(snapshot.no_ask)) ? Number(snapshot.no_ask) : null;
  const favAsk = yesAsk !== null && noAsk !== null ? Math.max(yesAsk, noAsk) : (yesAsk ?? noAsk ?? null);
  const distAtr = snapshot.dist_atr_ratio != null && Number.isFinite(Number(snapshot.dist_atr_ratio)) ? Math.abs(Number(snapshot.dist_atr_ratio)) : null;
  const aiAvailable = Boolean(snapshot.ai_available);
  const balanceUsd = snapshot.balance_usd != null && Number.isFinite(Number(snapshot.balance_usd)) ? Number(snapshot.balance_usd) : null;

  const seriesUpper = String(snapshot.series_ticker || "").trim().toUpperCase();
  const isBtcEth = seriesUpper === "KXBTC15M" || seriesUpper === "KXETH15M";
  const rsiExtreme = rsi <= 29 || rsi >= 71;
  // Require genuine RSI confirmation alongside Bollinger touch so mild trends (RSI ~57, BB ~90%) never flip into chop_reversion
  const bbExtreme = (bbPos <= 12 && rsi <= 36) || (bbPos >= 88 && rsi >= 64);
  const isEndgameWindow = minutesLeft >= 0.35 && minutesLeft <= 2.1;
  const hasEndgameSetup = isEndgameWindow && (favAsk === null || (favAsk >= 80 && favAsk <= 97)) && (distAtr === null || distAtr >= 1.6);
  // Quant Pro v3 BTC/ETH is calibrated up to 0.65% 1m ATR; reserve "Extreme Volatility" on BTC/ETH for true flash-crash tape (>0.65%).
  const isExtremeVol = isBtcEth ? atrPct > 0.65 : atrPct >= 0.42;
  const isElevatedVol = isBtcEth ? atrPct >= 0.35 && atrPct <= 0.65 : atrPct >= 0.28 && atrPct < 0.42;
  const isDeadVol = atrPct > 0 && atrPct < 0.045;
  const isWideSpread = spread !== null && spread >= 4 && spread <= 7;
  const isIlliquidSpread = spread !== null && spread >= 8;
  const isTightSpread = spread !== null && spread <= 3;

  // Classify dominant market condition for clear user display
  let condEs = "Mercado Equilibrado";
  let condEn = "Balanced Market";
  if (balanceUsd !== null && balanceUsd > 0 && balanceUsd < 20) {
    condEs = "Cuenta Pequeña (<$20)";
    condEn = "Small Balance (<$20)";
  } else if (hasEndgameSetup) {
    condEs = "Cierre Endgame (≤2m)";
    condEn = "Endgame Closing Window (≤2m)";
  } else if (isExtremeVol || isIlliquidSpread) {
    condEs = isIlliquidSpread ? "Libro Poco Líquido (Spread ≥8¢)" : "Volatilidad Extrema (ATR Alto)";
    condEn = isIlliquidSpread ? "Thin Orderbook (Spread ≥8¢)" : "Extreme Volatility (High ATR)";
  } else if (isWideSpread) {
    condEs = `Spread Amplio (${spread}¢)`;
    condEn = `Wide Spread (${spread}¢)`;
  } else if ((isRange || isElevatedVol) && (rsiExtreme || bbExtreme)) {
    condEs = "Lateral / Latigazos Extremos";
    condEn = "Ranging / Mean-Reversion Whipsaws";
  } else if (strongMacro && isTrend) {
    condEs = macroScore > 0 ? "Tendencia Alcista Fuerte 60m" : "Tendencia Bajista Fuerte 60m";
    condEn = macroScore > 0 ? "Strong 60m Uptrend" : "Strong 60m Downtrend";
  } else if (isElevatedVol && isBtcEth) {
    condEs = `Alta Volatilidad Activa (ATR ${atrPct.toFixed(2)}%)`;
    condEn = `Active High Volatility (ATR ${atrPct.toFixed(2)}%)`;
  } else if (isDeadVol) {
    condEs = "Volatilidad Muy Baja (Calma)";
    condEn = "Ultra-Low Volatility (Calm)";
  } else if (isRange && strongMacro) {
    condEs = macroScore > 0 ? "Rango con Sesgo Alcista 60m" : "Rango con Sesgo Bajista 60m";
    condEn = macroScore > 0 ? "Range with 60m Bullish Bias" : "Range with 60m Bearish Bias";
  } else if (isRange) {
    condEs = "Mercado Lateral / Rango";
    condEn = "Ranging / Sideways Market";
  } else if (isTrend) {
    condEs = "Tendencia Moderada";
    condEn = "Moderate Trend";
  }

  const scores: Record<string, { score: number; fit_es: string; fit_en: string }> = {
    ai_hibrido: {
      score: 52,
      fit_es: "Combina consenso cuantitativo +EV con filtro contextual Gemini IA.",
      fit_en: "Combines +EV quant consensus with real-time Gemini AI filtering.",
    },
    ganar_ronda: {
      score: 54,
      fit_es: "Alineado con la tendencia macro horaria (EMA20/50 + VWAP60).",
      fit_en: "Aligned with the 60m macro trend (EMA20/50 + VWAP60).",
    },
    equilibrado: {
      score: 56,
      fit_es: "Balance óptimo de frecuencia y colas pesadas Student-t.",
      fit_en: "Optimal signal frequency with heavy-tailed Student-t modeling.",
    },
    automata_15m: {
      score: 53,
      fit_es: "Adapta TP/SL automáticamente en las 3 fases de la ronda de 15m.",
      fit_en: "Adapts TP/SL across all 3 phases of the 15m round.",
    },
    maker: {
      score: 48,
      fit_es: "Órdenes Limit Maker Post-Only reducen comisiones 75% (1.75% vs 7%).",
      fit_en: "Post-Only Limit Maker orders cut fees by 75% (1.75% vs 7%).",
    },
    conservador: {
      score: 50,
      fit_es: "Máxima selectividad (+8¢ edge) y Kelly prudente (0.18) para proteger capital.",
      fit_en: "Strict selectivity (+8¢ edge) and prudent Kelly (0.18) for capital defense.",
    },
    caza_latigazos: {
      score: 44,
      fit_es: "Captura rebotes asimétricos tras extremos de RSI y Bollinger.",
      fit_en: "Captures asymmetric reversals after extreme RSI and Bollinger spikes.",
    },
    endgame_safe: {
      score: 36,
      fit_es: "Especialista en cierre final (40–115s) con colchón ≥2.5× ATR al strike en Majors líquidos.",
      fit_en: "Specialist for final 40–115s settlements with ≥2.5× ATR strike cushion on liquid Majors.",
    },
    reversion_finde: {
      score: 30,
      fit_es: "Reversión Maker post_only (1.75% fee) en sobre-reacciones BTC/ETH de fin de semana con SL duro -8¢.",
      fit_en: "Post-only Maker mean-reversion (1.75% fee) on weekend BTC/ETH overreactions with hard -8¢ SL.",
    },
    micro: {
      score: 28,
      fit_es: "Exposición reducida (0.5x de tu escala USD) y filtro estricto +8¢ EV para defensa de capital.",
      fit_en: "Half exposure (0.5x of your USD capital scale) and strict +8¢ EV filter for capital defense.",
    },
  };

  // 0. Weekend BTC/ETH overreaction boost when weekend flag is active AND volatility/macro stay calm (ATR <= 0.25%, |Macro| < 60%)
  if (
    snapshot.is_weekend &&
    isBtcEth &&
    (isRange || rsiExtreme || bbExtreme) &&
    !isIlliquidSpread &&
    minutesLeft >= 4.0 &&
    atrPct <= 0.25 &&
    !strongMacro
  ) {
    scores.reversion_finde.score += 56;
    scores.reversion_finde.fit_es = `Fin de semana en ${seriesUpper} con sobre-reacción (RSI ${rsi.toFixed(0)} · ATR ${atrPct.toFixed(2)}%): Maker Post-Only con SL duro -8¢ y Time-Stop 2m.`;
    scores.reversion_finde.fit_en = `Weekend ${seriesUpper} overreaction (RSI ${rsi.toFixed(0)} · ATR ${atrPct.toFixed(2)}%): Post-Only Maker with hard -8¢ SL and 2m Time-Stop.`;
  }

  // 1. Small account safeguard (<$20) & High-Capital ($2,500+) fee/liquidity awareness
  if (balanceUsd !== null && balanceUsd > 0 && balanceUsd < 20) {
    if (opts.excludeDiscarded) {
      scores.conservador.score += 64;
      scores.conservador.fit_es = `Saldo bajo ($${balanceUsd.toFixed(2)}): Defensivo / Preservación protege tu cuenta (0.65× escala, +9¢ EV, SL -14¢).`;
      scores.conservador.fit_en = `Small balance ($${balanceUsd.toFixed(2)}): Defensive / Preservation protects equity (0.65× scale, +9¢ EV, SL -14¢).`;
    } else {
      scores.micro.score += 64;
      scores.micro.fit_es = `Saldo bajo ($${balanceUsd.toFixed(2)}): protege tu cuenta operando tamaño mínimo controlado con +8¢ EV.`;
      scores.micro.fit_en = `Small balance ($${balanceUsd.toFixed(2)}): protects equity using controlled minimum sizing with +8¢ EV.`;
    }
  } else if (balanceUsd !== null && balanceUsd >= 2500 && spread !== null && spread >= 3 && spread <= 7) {
    scores.maker.score += 8;
    scores.maker.fit_es = `Cuenta de alto capital ($${balanceUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}) con spread ${spread}¢: Limit Maker ahorra 75% en comisiones USD y evita barrer el libro.`;
    scores.maker.fit_en = `High-capital account ($${balanceUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}) with ${spread}¢ spread: Limit Maker saves 75% in USD fees and avoids sweeping the book.`;
  }

  // 2. Endgame closing window
  if (hasEndgameSetup) {
    scores.endgame_safe.score += 54;
    if (favAsk !== null && favAsk >= 84 && favAsk <= 96) scores.endgame_safe.score += 12;
    if (distAtr !== null && distAtr >= 2.0) scores.endgame_safe.score += 10;
    scores.endgame_safe.fit_es = `Quedan ${minutesLeft.toFixed(1)}m con colchón sólido al strike: ventana ideal para liquidación segura.`;
    scores.endgame_safe.fit_en = `${minutesLeft.toFixed(1)}m remaining with solid strike cushion: ideal high-probability closing window.`;
  } else if (minutesLeft > 3.0) {
    scores.endgame_safe.score -= 18;
  }

  // 3. Spread / orderbook liquidity
  if (isWideSpread) {
    scores.maker.score += 36;
    if (spread! >= 5) scores.maker.score += 8;
    scores.maker.fit_es = `Spread amplio (${spread}¢): entrar con Limit Maker ahorra 75% en comisiones y evita cruzar el libro.`;
    scores.maker.fit_en = `Wide spread (${spread}¢): Limit Maker entry saves 75% in fees and avoids crossing the spread.`;
    scores.equilibrado.score -= 6;
    scores.ganar_ronda.score -= 6;
  } else if (isIlliquidSpread) {
    scores.conservador.score += 34;
    scores.maker.score += 14;
    scores.conservador.fit_es = `Spread muy alto (${spread}¢): modo defensivo bloquea entradas caras hasta que mejore la liquidez.`;
    scores.conservador.fit_en = `Very wide spread (${spread}¢): defensive profile blocks costly fills until liquidity returns.`;
  } else if (isTightSpread) {
    scores.equilibrado.score += 8;
    scores.ganar_ronda.score += 8;
    scores.ai_hibrido.score += 8;
    scores.automata_15m.score += 6;
  }

  // 4. Volatility (ATR)
  if (isExtremeVol) {
    scores.conservador.score += isBtcEth ? 46 : 34;
    scores.caza_latigazos.score += 16;
    scores.ganar_ronda.score -= 10;
    scores.ai_hibrido.score -= isBtcEth ? 14 : 6;
    if (isBtcEth) scores.automata_15m.score -= 12;
    scores.conservador.fit_es = `Volatilidad extrema (ATR ${atrPct.toFixed(2)}%): reduce Kelly y pausa entradas agresivas para evitar barridas.`;
    scores.conservador.fit_en = `Extreme volatility (ATR ${atrPct.toFixed(2)}%): cuts Kelly exposure and pauses aggressive entries.`;
  } else if (isDeadVol) {
    scores.conservador.score += 24;
    scores.automata_15m.score -= 6;
    scores.caza_latigazos.score -= 14;
    scores.conservador.fit_es = `Volatilidad muy baja (ATR ${atrPct.toFixed(3)}%): preserva capital evitando falsos rompimientos.`;
    scores.conservador.fit_en = `Ultra-low volatility (ATR ${atrPct.toFixed(3)}%): preserves capital by filtering noise.`;
  } else if (atrPct >= 0.06 && atrPct <= (isBtcEth ? 0.35 : 0.28)) {
    scores.equilibrado.score += 12;
    scores.ai_hibrido.score += 10;
    scores.ganar_ronda.score += 10;
    scores.automata_15m.score += 10;
  } else if (isElevatedVol) {
    scores.caza_latigazos.score += 14;
    scores.equilibrado.score += 6;
    if (isBtcEth) {
      // Elevated BTC/ETH tape (0.35%–0.65% ATR): Quant Pro v3 handles it cleanly up to 0.65%, while legacy 0.36% ATR profiles stay blind
      scores.automata_15m.score += 16;
      scores.ai_hibrido.score -= 6;
      scores.ganar_ronda.score -= 6;
      scores.automata_15m.fit_es = `Alta volatilidad activa en ${seriesUpper} (ATR ${atrPct.toFixed(2)}% ≤ 0.65%): Quant Pro v3 opera con cobro $1.00 ($0 fee) + Hard SL -18¢.`;
      scores.automata_15m.fit_en = `Active high-vol tape on ${seriesUpper} (ATR ${atrPct.toFixed(2)}% ≤ 0.65%): Quant Pro v3 runs $1.00 settlement ($0 fee) + Hard SL -18¢.`;
    } else {
      scores.conservador.score += 8;
    }
  }

  // 5. Trend vs Range + Macro 60m (-100..+100%)
  if (strongMacro && isTrend) {
    scores.ganar_ronda.score += 30;
    scores.ai_hibrido.score += 24;
    scores.automata_15m.score += 12;
    scores.caza_latigazos.score -= 14;
    scores.ganar_ronda.fit_es = `Tendencia 60m marcada (Macro ${macroScore > 0 ? "+" : ""}${macroScore}%): operar a favor del flujo horario maximiza tasa de acierto.`;
    scores.ganar_ronda.fit_en = `Strong 60m trend (Macro ${macroScore > 0 ? "+" : ""}${macroScore}%): trading with hourly flow maximizes win rate.`;
    if (isBtcEth && isTightSpread && !isExtremeVol) {
      scores.automata_15m.score += 32;
      scores.automata_15m.fit_es = `Quant Pro v3 en ${seriesUpper} con tendencia 60m (${macroScore > 0 ? "+" : ""}${macroScore}%) y ATR ${atrPct.toFixed(2)}% (≤0.65%): cobro a liquidación $1.00 ($0 fee) + Hard SL -18¢.`;
      scores.automata_15m.fit_en = `Quant Pro v3 on ${seriesUpper} with 60m trend (${macroScore > 0 ? "+" : ""}${macroScore}%) & ${atrPct.toFixed(2)}% ATR (≤0.65%): $1.00 settlement ($0 fee) + Hard SL -18¢.`;
    }
  } else if (modMacro && isTrend) {
    scores.ai_hibrido.score += 14;
    scores.ganar_ronda.score += 14;
    scores.equilibrado.score += 12;
  } else if (isRange) {
    if (rsiExtreme || bbExtreme) {
      scores.caza_latigazos.score += 46;
      scores.automata_15m.score += 10;
      scores.ganar_ronda.score -= 10;
      scores.caza_latigazos.fit_es = `Mercado lateral con extremos (RSI ${rsi.toFixed(0)}, BB ${bbPos.toFixed(0)}%): ideal para capturar rebotes asimétricos.`;
      scores.caza_latigazos.fit_en = `Ranging market at extremes (RSI ${rsi.toFixed(0)}, BB ${bbPos.toFixed(0)}%): ideal for asymmetric mean reversion.`;
    } else if (strongMacro) {
      scores.ganar_ronda.score += 18;
      scores.ai_hibrido.score += 16;
      scores.automata_15m.score += 12;
      scores.ganar_ronda.fit_es = `Rango corto con sesgo horario fuerte (Macro ${macroScore > 0 ? "+" : ""}${macroScore}%): favorece entradas a favor del flujo 60m.`;
      scores.ganar_ronda.fit_en = `Short-term range with strong hourly bias (Macro ${macroScore > 0 ? "+" : ""}${macroScore}%): favors 60m trend alignment.`;
    } else {
      scores.caza_latigazos.score += 22;
      scores.automata_15m.score += 14;
      scores.ganar_ronda.score -= 8;
    }
  } else {
    // Mixed / neutral regime
    scores.automata_15m.score += 14;
    scores.equilibrado.score += 12;
  }

  // 6. RSI / Bollinger extremes outside strong trend
  if ((rsiExtreme || bbExtreme) && !strongMacro && !isExtremeVol && !isWideSpread) {
    scores.caza_latigazos.score += 18;
    if (volRatio >= 1.4) scores.caza_latigazos.score += 6;
  }

  // 7. Round phase bonus for 3-phase automaton (steady bonus without artificial 3-minute oscillation)
  if (!isWideSpread && !isExtremeVol && !strongMacro && !rsiExtreme && !bbExtreme) {
    scores.automata_15m.score += 6;
  }

  // 8. AI availability adjustment (keep Gemini AI trap-veto active across trend, range, AND calm/low-vol regimes when API key is configured)
  if (aiAvailable) {
    scores.ai_hibrido.score += isRange || isDeadVol ? 26 : 14;
    if (!isExtremeVol && !isIlliquidSpread && !hasEndgameSetup) {
      scores.ai_hibrido.fit_es = isRange || isDeadVol
        ? `Gemini IA activa en rango/calma (ATR ${atrPct.toFixed(2)}%): el veto IA bloquea falsos rompimientos y trampas.`
        : `Gemini IA activa + tendencia limpia (ATR ${atrPct.toFixed(2)}%): validación híbrida filtra trampas en tiempo real.`;
      scores.ai_hibrido.fit_en = isRange || isDeadVol
        ? `Gemini AI active in range/calm (ATR ${atrPct.toFixed(2)}%): AI veto blocks fakeouts and traps.`
        : `Gemini AI active + clean trend (ATR ${atrPct.toFixed(2)}%): hybrid validation filters traps in real time.`;
    }
  } else {
    scores.ai_hibrido.score -= 28;
  }

  // Rank candidates by RAW unclamped score first so two profiles both >=100 never falsely tie at 100/100
  const rankedRaw = Object.entries(scores)
    .filter(([key]) => {
      if (!opts.excludeDiscarded) return true;
      const def = PRESETS_CFG[key];
      return def?.recommendation_status !== "discarded" && !def?.hidden_from_catalog;
    })
    .map(([key, info]) => {
      const def: PresetDefinition | undefined = PRESETS_CFG[key];
      const rawScore = Number.isFinite(info.score) ? info.score : 50;
      return {
        key,
        label: def?.label || key,
        label_en: def?.label_en || def?.label || key,
        badge: def?.badge || "",
        rawScore,
        score: Math.round(clamp(rawScore, 10, 100)),
        fit_es: info.fit_es,
        fit_en: info.fit_en,
      };
    })
    .sort((a, b) => b.rawScore - a.rawScore);
  const fallbackKey = opts.excludeDiscarded ? "conservador" : "equilibrado";
  const rankedWithRaw = rankedRaw.length > 0 ? rankedRaw : [
    {
      key: fallbackKey,
      label: PRESETS_CFG[fallbackKey].label,
      label_en: PRESETS_CFG[fallbackKey].label_en || PRESETS_CFG[fallbackKey].label,
      badge: PRESETS_CFG[fallbackKey].badge,
      rawScore: 60,
      score: 60,
      fit_es: scores[fallbackKey].fit_es,
      fit_en: scores[fallbackKey].fit_en,
    },
  ];
  const ranked: ProfileScoreItem[] = rankedWithRaw.map(({ rawScore: _raw, ...item }) => item);

  const bestRaw = rankedWithRaw[0];
  const secondRaw = rankedWithRaw[1];
  const best = ranked[0];
  const gap = Math.max(0, Math.round(bestRaw.rawScore - (secondRaw?.rawScore ?? 50)));
  const confidence = Math.round(clamp(62 + gap * 1.4 + Math.max(0, best.score - 65) * 0.45, 58, 96));
  const bestDef = PRESETS_CFG[best.key];

  return {
    recommended_key: best.key,
    label: bestDef?.label || best.label,
    label_en: bestDef?.label_en || bestDef?.label || best.label,
    short_label: bestDef?.short_label || best.label,
    short_label_en: bestDef?.short_label_en || bestDef?.short_label || best.label,
    badge: bestDef?.badge || best.badge,
    confidence,
    score_lead: gap,
    market_condition_es: condEs,
    market_condition_en: condEn,
    reason_es: best.fit_es,
    reason_en: best.fit_en,
    metrics: {
      regime: regimeRaw,
      macro_60m_score: macroScore,
      atr_pct: Number(atrPct.toFixed(4)),
      spread_cents: spread,
      rsi: Number(rsi.toFixed(1)),
      bb_pos: Number(bbPos.toFixed(0)),
      vol_ratio: Number(volRatio.toFixed(2)),
      minutes_left: Number(minutesLeft.toFixed(2)),
      ai_available: aiAvailable,
    },
    top_candidates: ranked.slice(0, 3),
    evaluated_at: new Date().toISOString(),
  };
}
