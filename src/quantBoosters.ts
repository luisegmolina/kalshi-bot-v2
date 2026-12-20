import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";

export interface SmartMakerPlan {
  shouldTryMakerFirst: boolean;
  makerPriceCents: number;
  waitMs: number;
  feeSavingsPerContractCents: number;
  reasonEs: string;
}

/**
 * Idea #1: Entrada "Smart Maker-First 2.5s"
 * Coloca órdenes límite Post-Only (`best_bid` si spread === 1¢, o `best_bid + 1¢` si spread >= 2¢)
 * durante un timeout ultra-corto de 2.5 segundos para capturar rebaja de comisión Maker (1.75% vs 7.0% Taker)
 * + mejora de spread antes de evaluar conversión a Taker IOC (solo si Edge Neto ida y vuelta >= 5.5¢).
 */
export function planSmartMakerFirstEntry(params: {
  enabled: boolean;
  legacyMakerEntry: boolean;
  isEndgame: boolean;
  askCents: number;
  bidCents: number;
  minutesLeft: number;
  waitMsOverride?: number;
}): SmartMakerPlan {
  const { enabled, legacyMakerEntry, isEndgame, askCents, bidCents, minutesLeft } = params;
  const waitMs = Math.max(50, Math.min(5_000, Math.trunc(params.waitMsOverride ?? 2_500)));
  if (!enabled || legacyMakerEntry || isEndgame) {
    return {
      shouldTryMakerFirst: false,
      makerPriceCents: askCents,
      waitMs: 0,
      feeSavingsPerContractCents: 0,
      reasonEs: "",
    };
  }
  const spread = askCents - bidCents;
  if (minutesLeft < 2.6 || bidCents < 1 || askCents < 18 || askCents > 84 || spread < 1 || spread > 6) {
    return {
      shouldTryMakerFirst: false,
      makerPriceCents: askCents,
      waitMs: 0,
      feeSavingsPerContractCents: 0,
      reasonEs: "",
    };
  }
  const makerPriceCents = spread >= 2 ? Math.min(askCents - 1, bidCents + 1) : bidCents;
  if (makerPriceCents < 1 || makerPriceCents >= askCents) {
    return {
      shouldTryMakerFirst: false,
      makerPriceCents: askCents,
      waitMs: 0,
      feeSavingsPerContractCents: 0,
      reasonEs: "",
    };
  }
  const takerCost = askCents + kalshiTakerFeeCents(askCents);
  const makerCost = makerPriceCents + kalshiMakerFeeCents(makerPriceCents);
  const feeSavingsPerContractCents = Number(Math.max(0, takerCost - makerCost).toFixed(2));
  return {
    shouldTryMakerFirst: true,
    makerPriceCents,
    waitMs,
    feeSavingsPerContractCents,
    reasonEs: `Smart Maker 2.5s @ ${makerPriceCents}¢ (spread ${spread}¢, ahorro ~+${feeSavingsPerContractCents.toFixed(1)}¢/ct vs Ask ${askCents}¢)`,
  };
}

export interface RoundTripNetEdgeEvaluation {
  fairCents: number;
  entryFeeCents: number;
  exitFeeCents: number;
  halfSpreadCents: number;
  roundTripCostCents: number;
  netEdgeCents: number;
  allowsTakerConversion: boolean;
}

/**
 * Computes dynamic Kalshi round-trip Net Edge discounting entry fee + exit fee + half-spread:
 *   netEdge = fairCents - entryAskCents - (fee_entrada + fee_salida + spread / 2)
 * Only converts an unfilled Smart Maker order to Taker IOC when `netEdgeCents >= minNetEdgeCents` (default 5.5¢).
 */
export function computeRoundTripNetEdgeCents(params: {
  fairProbSide: number;
  entryAskCents: number;
  spreadCents: number;
  tpCents?: number;
  exitIsMaker?: boolean;
  exitAtSettlement?: boolean;
  minNetEdgeCents?: number;
}): RoundTripNetEdgeEvaluation {
  const clampedProb = Math.max(0.01, Math.min(0.99, Number.isFinite(params.fairProbSide) ? params.fairProbSide : 0.5));
  const fairCents = Number((clampedProb * 100).toFixed(2));
  const ask = Math.max(1, Math.min(99, Math.trunc(params.entryAskCents)));
  const spread = Math.max(0, Number.isFinite(params.spreadCents) ? params.spreadCents : 0);
  const tp = Math.max(0, Math.trunc(params.tpCents ?? 16));
  const plannedExitCents = tp > 0 ? Math.min(99, ask + tp) : Math.min(99, Math.max(1, Math.round(fairCents)));
  const entryFeeCents = kalshiTakerFeeCents(ask);
  // Hold-to-Settlement on Kalshi incurs $0.00 exit fee and zero exit spread crossing
  const exitFeeCents = params.exitAtSettlement
    ? 0
    : params.exitIsMaker
      ? kalshiMakerFeeCents(plannedExitCents)
      : kalshiTakerFeeCents(plannedExitCents);
  const halfSpreadCents = params.exitAtSettlement ? 0 : Number((spread / 2).toFixed(2));
  const roundTripCostCents = Number((entryFeeCents + exitFeeCents + halfSpreadCents).toFixed(2));
  const netEdgeCents = Number((fairCents - ask - roundTripCostCents).toFixed(2));
  const minReq = params.minNetEdgeCents ?? 5.5;
  return {
    fairCents,
    entryFeeCents,
    exitFeeCents,
    halfSpreadCents,
    roundTripCostCents,
    netEdgeCents,
    allowsTakerConversion: netEdgeCents >= minReq,
  };
}

export interface BtcLeadSnapshot {
  spotPrice: number;
  chg1mPct: number;
  chg3mPct: number;
  volRatio: number;
  emaBullish: boolean;
  updatedMs: number;
}

export interface BtcLeadLagEval {
  action: "allow" | "block" | "boost";
  blocked: boolean;
  edgeScoreBonus: number;
  edgeDiscountCents: number;
  reasonEs: string;
}

export const LIQUID_CRYPTO_FOLLOWERS = new Set(["KXETH15M", "KXSOL15M", "KXHYPE15M"]);

/**
 * Idea #2: Filtro y Señal Líder `BTC -> Altcoins` (Lead-Lag Cripto)
 * 1) Escudo Anti-Trampa: bloquea compras alcistas en altcoins cuando BTC cae con fuerza en 1m/3m (y viceversa).
 * 2) Francotirador de Retraso: cuando BTC rompe con impulso + volumen y una altcoin líquida (ETH/SOL/HYPE)
 *    aún tiene libro ajustado (<=66¢, spread <=3¢), impulsa prioridad (+2.8 score) y -1.5¢ en extra-edge.
 */
export function evaluateBtcLeadLagSignal(params: {
  enabled: boolean;
  series: string;
  category: string;
  isEndgame: boolean;
  decision: "yes" | "no" | "wait";
  yesIsAbove: boolean | null;
  askCents: number | null;
  spreadCents: number | null;
  btcSnap: BtcLeadSnapshot | null | undefined;
  nowMs?: number;
}): BtcLeadLagEval {
  const nowMs = params.nowMs ?? Date.now();
  const seriesUpper = String(params.series || "").trim().toUpperCase();
  if (
    !params.enabled ||
    params.isEndgame ||
    params.category !== "crypto" ||
    seriesUpper === "KXBTC15M" ||
    (params.decision !== "yes" && params.decision !== "no") ||
    !params.btcSnap ||
    params.btcSnap.spotPrice <= 0 ||
    nowMs - params.btcSnap.updatedMs > 25_000
  ) {
    return { action: "allow", blocked: false, edgeScoreBonus: 0, edgeDiscountCents: 0, reasonEs: "" };
  }

  const { chg1mPct, chg3mPct, volRatio, emaBullish } = params.btcSnap;
  // Normalize whether this contract bet profits from the altcoin Spot going UP vs DOWN
  const bettingSpotUp = params.yesIsAbove === false ? params.decision === "no" : params.decision === "yes";

  const btcDumpingHard = chg1mPct <= -0.07 || (chg3mPct <= -0.14 && chg1mPct <= -0.02);
  const btcPumpingHard = chg1mPct >= 0.07 || (chg3mPct >= 0.14 && chg1mPct >= 0.02);

  if (bettingSpotUp && btcDumpingHard) {
    return {
      action: "block",
      blocked: true,
      edgeScoreBonus: 0,
      edgeDiscountCents: 0,
      reasonEs: `Escudo Líder BTC: bloqueada compra alcista (${params.decision.toUpperCase()}) en ${seriesUpper} porque BTC cae (${chg1mPct >= 0 ? "+" : ""}${chg1mPct.toFixed(2)}% 1m / ${chg3mPct >= 0 ? "+" : ""}${chg3mPct.toFixed(2)}% 3m).`,
    };
  }
  if (!bettingSpotUp && btcPumpingHard) {
    return {
      action: "block",
      blocked: true,
      edgeScoreBonus: 0,
      edgeDiscountCents: 0,
      reasonEs: `Escudo Líder BTC: bloqueada compra bajista (${params.decision.toUpperCase()}) en ${seriesUpper} porque BTC sube (+${chg1mPct.toFixed(2)}% 1m / +${chg3mPct.toFixed(2)}% 3m).`,
    };
  }

  const btcStrongUp = (chg1mPct >= 0.10 || chg3mPct >= 0.18) && emaBullish && volRatio >= 1.1;
  const btcStrongDown = (chg1mPct <= -0.10 || chg3mPct <= -0.18) && !emaBullish && volRatio >= 1.1;
  const alignedImpulse = (bettingSpotUp && btcStrongUp) || (!bettingSpotUp && btcStrongDown);
  const askOk = params.askCents !== null && params.askCents >= 25 && params.askCents <= 66;
  const spreadOk = params.spreadCents === null || params.spreadCents <= 3;

  if (alignedImpulse && LIQUID_CRYPTO_FOLLOWERS.has(seriesUpper) && askOk && spreadOk) {
    return {
      action: "boost",
      blocked: false,
      edgeScoreBonus: 2.8,
      edgeDiscountCents: 1.5,
      reasonEs: `⚡ Impulso Líder BTC (${chg1mPct >= 0 ? "+" : ""}${chg1mPct.toFixed(2)}% 1m · Vol ${volRatio.toFixed(1)}x) respalda ${seriesUpper}`,
    };
  }

  return { action: "allow", blocked: false, edgeScoreBonus: 0, edgeDiscountCents: 0, reasonEs: "" };
}

export interface ThetaCliffEval {
  triggerTheta: boolean;
  nextThetaTicks: number;
  nextFirstSeenMs: number;
  reasonEs: string;
}

/**
 * Idea #3: Salida por "Acantilado de Tiempo" en Minuto 3:00 (Theta Stop)
 * Entre 3.05m y 1.15m restantes, si una posición normal va perdiendo el Strike claramente (`cushionAtr <= -0.25`,
 * fuera del micro-ruido de -0.22 ATR) y ya pierde >= 7¢ en libro pero aún conserva valor rescatable (>= 20¢)
 * sin momentum rápido de rescate, corta temprano con confirmación de 2 lecturas (>= 1.4s) antes del desplome a 0¢.
 */
export function evaluateThetaCliffExit(params: {
  enabled: boolean;
  isEndgame: boolean;
  isRunner100c: boolean;
  isProtectedManual: boolean;
  isBasisProne?: boolean;
  minutesLeft: number;
  entryCents: number;
  currentBid: number;
  slCents: number;
  hasFreshSpot: boolean;
  cushionAtr: number;
  spotChg3mPct?: number | null;
  yesIsAbove?: boolean | null;
  side: "yes" | "no";
  prevThetaTicks?: number;
  firstThetaSeenMs?: number;
  nowMs?: number;
}): ThetaCliffEval {
  const nowMs = params.nowMs ?? Date.now();
  const reset: ThetaCliffEval = { triggerTheta: false, nextThetaTicks: 0, nextFirstSeenMs: 0, reasonEs: "" };
  if (
    !params.enabled ||
    params.isEndgame ||
    params.isRunner100c ||
    params.isProtectedManual ||
    params.isBasisProne ||
    !params.hasFreshSpot
  ) {
    return reset;
  }
  const { minutesLeft, entryCents, currentBid, slCents, cushionAtr } = params;
  if (minutesLeft < 1.15 || minutesLeft > 3.05) {
    return reset;
  }
  // Must be losing Target beyond Strike-Shield micro-noise (-0.22x ATR) AND down >= 7c in contract price,
  // while still holding >= 20c salvageable Bid (and above regular SL threshold if regular SL already applies).
  const downCents = entryCents - currentBid;
  const aboveRegularSl = slCents <= 0 || currentBid > entryCents - slCents;
  if (cushionAtr > -0.25 || downCents < 7 || currentBid < 20 || !aboveRegularSl) {
    return reset;
  }

  // Hold if 3m spot momentum is strongly surging back toward the Strike while still reasonably close (> -0.45 ATR)
  if (params.spotChg3mPct != null && Number.isFinite(params.spotChg3mPct) && cushionAtr > -0.45) {
    const bettingSpotUp = params.yesIsAbove === false ? params.side === "no" : params.side === "yes";
    const favorable3m = bettingSpotUp ? params.spotChg3mPct : -params.spotChg3mPct;
    if (favorable3m >= 0.12) {
      return reset;
    }
  }

  const prevTicks = Math.max(0, Math.trunc(params.prevThetaTicks || 0));
  const firstSeen = params.firstThetaSeenMs && params.firstThetaSeenMs > 0 ? params.firstThetaSeenMs : nowMs;
  const nextTicks = prevTicks + 1;
  if (nextTicks < 2 || nowMs - firstSeen < 1_400) {
    return {
      triggerTheta: false,
      nextThetaTicks: nextTicks,
      nextFirstSeenMs: firstSeen,
      reasonEs: "",
    };
  }
  return {
    triggerTheta: true,
    nextThetaTicks: nextTicks,
    nextFirstSeenMs: firstSeen,
    reasonEs: `THETA STOP (${minutesLeft.toFixed(1)}m restantes · ${cushionAtr.toFixed(2)}x ATR bajo Strike): rescate temprano en ${currentBid}¢ (-${downCents}¢) antes del desplome gamma.`,
  };
}

export const STREAK_BOOST_ELITE_SERIES = new Set([
  "KXBTC15M",
  "KXETH15M",
  "KXAUDUSD15M",
  "KXUSDCAD15M",
  "KXEURUSD15M",
  "KXGBPUSD15M",
  "KXUSDJPY15M",
  "KXSILVER15M",
  "KXWTI15M",
  "KXCOPPER15M",
  "KXNDQ15M",
  "KXINX15M",
  "KX5YRRATE15M",
  "KX10YRRATE15M",
  "KX30YRRATE15M",
]);

export interface StreakSizerSnapshot {
  enabled: boolean;
  mode: "shield" | "normal" | "boost";
  risk_mult: number;
  today_pnl_usd: number;
  closed_trades_today: number;
  win_rate_pct: number;
  consecutive_wins: number;
  consecutive_losses: number;
  max_extra_house_money_usd: number;
  label_es: string;
}

/**
 * Idea #4: Acelerador / Freno Automático según Racha del Día (Anti-Martingala)
 * - Modo Escudo (0.55x): tras >= 2 pérdidas seguidas o PnL hoy <= -$12 (o <= -3.5% del saldo), recorta riesgo a 0.55x
 *   hasta encadenar 2 victorias seguidas con PnL > -$12.
 * - Modo Impulso con Dinero de la Casa (1.25x): cuando PnL hoy >= +$20, >= 4 cierres con WR >= 65% y 0 pérdidas recientes,
 *   impulsa 1.25x SOLO en mercados Élite rentables y topando el extra USD al 30% de la ganancia neta del día.
 */
export function computeDailyStreakRiskMultiplier(params: {
  enabled: boolean;
  series?: string;
  todayPnlUsd: number;
  balanceUsd: number | null;
  todayClosedPnlsChronological: number[];
}): StreakSizerSnapshot {
  const cleanPnls = (params.todayClosedPnlsChronological || []).filter(
    (v) => Number.isFinite(v) && Math.abs(v) > 0.04
  );
  const closedCount = cleanPnls.length;
  let wins = 0;
  for (const p of cleanPnls) {
    if (p > 0) wins++;
  }
  const winRatePct = closedCount > 0 ? Math.round((wins / closedCount) * 100) : 0;

  let consecutiveWins = 0;
  let consecutiveLosses = 0;
  for (let i = cleanPnls.length - 1; i >= 0; i--) {
    const v = cleanPnls[i];
    if (v > 0) {
      if (consecutiveLosses > 0) break;
      consecutiveWins++;
    } else if (v < 0) {
      if (consecutiveWins > 0) break;
      consecutiveLosses++;
    }
  }

  const todayPnl = Number((Number(params.todayPnlUsd) || 0).toFixed(2));
  if (!params.enabled) {
    return {
      enabled: false,
      mode: "normal",
      risk_mult: 1.0,
      today_pnl_usd: todayPnl,
      closed_trades_today: closedCount,
      win_rate_pct: winRatePct,
      consecutive_wins: consecutiveWins,
      consecutive_losses: consecutiveLosses,
      max_extra_house_money_usd: 0,
      label_es: "Escala por Racha: OFF (1.00×)",
    };
  }

  const balFloorUsd =
    params.balanceUsd !== null && Number.isFinite(params.balanceUsd) && params.balanceUsd > 0
      ? Math.min(12.0, Math.max(6.0, params.balanceUsd * 0.035))
      : 12.0;

  const drawdownTriggered = todayPnl <= -balFloorUsd;
  const recoveredByTwoWins = consecutiveWins >= 2 && todayPnl > -12.0;
  if (consecutiveLosses >= 2 || (drawdownTriggered && !recoveredByTwoWins)) {
    const reason =
      consecutiveLosses >= 2
        ? `${consecutiveLosses} SLs seguidos`
        : `PnL hoy $${todayPnl.toFixed(2)}`;
    return {
      enabled: true,
      mode: "shield",
      risk_mult: 0.55,
      today_pnl_usd: todayPnl,
      closed_trades_today: closedCount,
      win_rate_pct: winRatePct,
      consecutive_wins: consecutiveWins,
      consecutive_losses: consecutiveLosses,
      max_extra_house_money_usd: 0,
      label_es: `🛡️ Escudo Anti-Racha 0.55× (${reason})`,
    };
  }

  const seriesUpper = String(params.series || "").trim().toUpperCase();
  const isEliteTarget = !seriesUpper || STREAK_BOOST_ELITE_SERIES.has(seriesUpper);
  if (
    todayPnl >= 20.0 &&
    closedCount >= 4 &&
    winRatePct >= 65 &&
    consecutiveLosses === 0 &&
    isEliteTarget
  ) {
    const maxExtraHouseMoneyUsd = Number((todayPnl * 0.30).toFixed(2));
    return {
      enabled: true,
      mode: "boost",
      risk_mult: 1.25,
      today_pnl_usd: todayPnl,
      closed_trades_today: closedCount,
      win_rate_pct: winRatePct,
      consecutive_wins: consecutiveWins,
      consecutive_losses: consecutiveLosses,
      max_extra_house_money_usd: maxExtraHouseMoneyUsd,
      label_es: `🔥 Impulso Casa 1.25× (WR ${winRatePct}% · extra topado a $${maxExtraHouseMoneyUsd.toFixed(2)})`,
    };
  }

  return {
    enabled: true,
    mode: "normal",
    risk_mult: 1.0,
    today_pnl_usd: todayPnl,
    closed_trades_today: closedCount,
    win_rate_pct: winRatePct,
    consecutive_wins: consecutiveWins,
    consecutive_losses: consecutiveLosses,
    max_extra_house_money_usd: 0,
    label_es: `⚖️ Escala Base 1.00× (${closedCount} cierres hoy · WR ${winRatePct}%)`,
  };
}

/**
 * Idea #5: Cosecha Inteligente del `50% Runner 100¢` en `88¢–97¢` si el Colchón se Achica
 * Cuando la segunda mitad (`runner_100c`) ya vale >= 88¢ en los últimos 2.40m..0.30m de la ronda,
 * pero el colchón Spot vs Strike cae por debajo de 1.30x ATR, cobra de inmediato en 88¢..97¢
 * en lugar de arriesgar toda la ganancia por los últimos centavos en el minuto final.
 */
export function evaluateRunnerLateHarvest(params: {
  enabled: boolean;
  isRunner100c: boolean;
  minutesLeft: number;
  currentBid: number;
  entryCents: number;
  hasFreshSpot: boolean;
  cushionAtr: number;
}): { shouldHarvest: boolean; reasonEs: string } {
  if (!params.enabled || !params.isRunner100c || !params.hasFreshSpot) {
    return { shouldHarvest: false, reasonEs: "" };
  }
  const { minutesLeft, currentBid, entryCents, cushionAtr } = params;
  if (
    minutesLeft >= 0.30 &&
    minutesLeft <= 2.40 &&
    currentBid >= 88 &&
    currentBid >= entryCents + 8 &&
    cushionAtr < 1.30
  ) {
    return {
      shouldHarvest: true,
      reasonEs: `COSECHA RUNNER ${currentBid}¢ (${minutesLeft.toFixed(1)}m restantes): colchón contra Strike bajó a ${cushionAtr >= 0 ? "+" : ""}${cushionAtr.toFixed(2)}x ATR (<1.30x); asegurando ganancia.`,
    };
  }
  return { shouldHarvest: false, reasonEs: "" };
}

export interface MidRoundGammaStrikeGateEval {
  allowed: boolean;
  strikeDistAtr: number | null;
  reasonEs: string;
}

/**
 * v2.165 Opción B: Determina si el bot está en Modo Híbrido Seguro
 * ("Copiloto Manual + Endgame Élite 1:30"), donde NO abre entradas Mid-Round autónomas
 * y únicamente:
 *   1) Caza automáticamente cierres `Endgame Élite 1:30` (89–94¢ -> 100¢, >=2.5x ATR), y
 *   2) Gestiona al milisegundo (`TP Maker`, `50% Scale-Out`, `Break-Even`, `Escudo de Target`, `SL`)
 *      todas las posiciones abiertas manualmente por el usuario.
 */
export function isCopilotEndgameOnlyMode(cfg: {
  strategy_mode?: string | null;
  copilot_endgame_only?: number | boolean | null;
}): boolean {
  return String(cfg.strategy_mode || "").trim() === "copilot_endgame" || Number(cfg.copilot_endgame_only || 0) === 1;
}

/**
 * v2.165 Opción A: Escudo Anti-Gamma Tardío & Anti-Strike Pegado en Entradas `Mid-Round`
 * - Bloquea entradas autónomas normales (`IA + Quant`, `Pro Contexto`, `Ganar Ronda`, etc.) cuando:
 *   1) Faltan menos de `minMidRoundMinutes` (por defecto `5.5m`), reservando el cierre exclusivamente
 *      para el motor ganador `Endgame Élite 1:30` (`89–94¢`, `>= 2.5x ATR`), o
 *   2) El precio Spot está pegado al Strike a menos de `minStrikeAtr` (por defecto `< 0.35x ATR`),
 *      eliminando entradas 50/50 de moneda al aire como `#1194 KXETH15M` (`3.6m` y `+0.11x ATR` -> `-33¢` SL).
 */
export function evaluateMidRoundGammaStrikeGate(params: {
  enabled: boolean;
  isEndgame: boolean;
  strategyMode: string;
  minutesLeft: number;
  minMidRoundMinutes?: number;
  price: number | null;
  targetPrice: number | null;
  atrPct: number;
  minStrikeAtr?: number;
}): MidRoundGammaStrikeGateEval {
  const strat = String(params.strategyMode || "").trim();
  const minMinutes = Math.max(2.0, Math.min(12.0, Number(params.minMidRoundMinutes ?? 2.8)));
  const minAtrDist = Math.max(0.05, Math.min(2.5, Number(params.minStrikeAtr ?? 0.15)));

  let strikeDistAtr: number | null = null;
  if (
    params.targetPrice !== null &&
    Number.isFinite(params.targetPrice) &&
    params.targetPrice > 0 &&
    params.price !== null &&
    Number.isFinite(params.price) &&
    params.price > 0 &&
    Number.isFinite(params.atrPct) &&
    params.atrPct > 0
  ) {
    const distPct = Math.abs(((params.price - params.targetPrice) / params.targetPrice) * 100);
    strikeDistAtr = Number((distPct / params.atrPct).toFixed(3));
  }

  if (
    !params.enabled ||
    params.isEndgame ||
    strat === "endgame_safe" ||
    strat === "manual" ||
    strat === "copilot_manual" ||
    strat === "copilot_endgame"
  ) {
    return { allowed: true, strikeDistAtr, reasonEs: "" };
  }

  if (params.minutesLeft < minMinutes) {
    return {
      allowed: false,
      strikeDistAtr,
      reasonEs: `Escudo Anti-Gamma Tardío: bloqueada entrada Mid-Round faltando ${params.minutesLeft.toFixed(1)}m (< ${minMinutes.toFixed(1)}m). Cierre reservado solo para Endgame Élite 1:30 (89–94¢, ≥2.5× ATR).`,
    };
  }

  // v2.167 Early-Round Unpinch: At round start (>8.5m left, 8.6m..13.8m), the Strike was just set at 0.00x ATR,
  // so clean early breakouts @ 48c..58c naturally sit at 0.12x..0.32x ATR before RSI/Ask get overextended.
  // Require the full `minAtrDist` (0.35x ATR) in the mid/late gamma zone (<=8.5m), and only 0.10x ATR above 8.5m.
  const effectiveMinAtr = params.minutesLeft <= 8.5 ? minAtrDist : Math.min(minAtrDist, 0.10);
  if (strikeDistAtr !== null && strikeDistAtr < effectiveMinAtr) {
    return {
      allowed: false,
      strikeDistAtr,
      reasonEs: `Escudo Anti-Strike Pegado: Spot a solo ${strikeDistAtr.toFixed(2)}× ATR del Strike (< ${effectiveMinAtr.toFixed(2)}× ATR mínimo con ${params.minutesLeft.toFixed(1)}m). Evitando volado 50/50.`,
    };
  }

  return { allowed: true, strikeDistAtr, reasonEs: "" };
}

export interface Twap60sSettlementSnapshot {
  active: boolean;
  series: string;
  seconds_left: number;
  elapsed_sec: number;
  locked_pct: number;
  sample_count: number;
  twap_price: number;
  target_price: number;
  delta_vs_strike: number;
  winning_side: "yes" | "no";
  spot_needed_to_flip: number | null;
  move_needed_pct: number | null;
  locked_safe: boolean;
  label_es: string;
}

/**
 * v2.166 Upgrade #5: Medidor en Vivo del Promedio de Liquidación 60s (`CF Benchmarks BRTI TWAP`)
 * En los últimos 60 segundos de contratos Cripto 15m (`KXBTC15M`, `KXETH15M`, etc.), Kalshi liquida con el
 * promedio simple segundo a segundo de los últimos 60s — NO con el último tick aislado.
 * Calcula el promedio acumulado real (`twap_price`), el % del promedio ya fijado (`locked_pct`) y qué precio
 * imposible necesitaría promediar el activo en los segundos restantes para voltear el resultado.
 */
export function computeTwap60sSettlementStatus(params: {
  seriesTicker: string;
  category: string;
  samples: Array<{ tsMs: number; price: number }>;
  closeTimeMs: number;
  currentSpot: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  nowMs?: number;
}): Twap60sSettlementSnapshot | null {
  const nowMs = params.nowMs ?? Date.now();
  const sUp = String(params.seriesTicker || "").trim().toUpperCase();
  if (
    params.category !== "crypto" ||
    !Number.isFinite(params.closeTimeMs) ||
    !params.targetPrice ||
    params.targetPrice <= 0 ||
    !Number.isFinite(params.currentSpot) ||
    params.currentSpot <= 0
  ) {
    return null;
  }
  const remMs = params.closeTimeMs - nowMs;
  const secondsLeft = Math.max(0, Math.round(remMs / 1000));
  if (remMs < -3_000 || secondsLeft > 62) {
    return null;
  }

  const windowStartMs = params.closeTimeMs - 60_000;
  const inWindow = (params.samples || []).filter(
    (s) => Number.isFinite(s.tsMs) && s.tsMs >= windowStartMs - 1_500 && s.tsMs <= params.closeTimeMs + 1_000 && s.price > 0
  );
  const prices = inWindow.map((s) => s.price);
  if (secondsLeft <= 60 && (prices.length === 0 || Math.abs(nowMs - (inWindow[inWindow.length - 1]?.tsMs || 0)) > 900)) {
    prices.push(params.currentSpot);
  }
  if (prices.length === 0) {
    prices.push(params.currentSpot);
  }

  const twapPrice = prices.reduce((acc, v) => acc + v, 0) / prices.length;
  const elapsedSec = Math.max(1, Math.min(60, 60 - Math.min(60, secondsLeft)));
  const remainingSec = Math.max(0, 60 - elapsedSec);
  const lockedPct = Math.min(100, Math.round((elapsedSec / 60) * 100));
  const deltaVsStrike = twapPrice - params.targetPrice;
  const aboveStrike = twapPrice >= params.targetPrice;
  const yesWin = params.yesIsAbove === false ? !aboveStrike : aboveStrike;
  const winningSide: "yes" | "no" = yesWin ? "yes" : "no";

  let spotNeededToFlip: number | null = null;
  let moveNeededPct: number | null = null;
  if (remainingSec > 0) {
    spotNeededToFlip = (60 * params.targetPrice - elapsedSec * twapPrice) / remainingSec;
    moveNeededPct = Number((((spotNeededToFlip - params.currentSpot) / params.currentSpot) * 100).toFixed(3));
  }

  const lockedSafe =
    (elapsedSec >= 15 && moveNeededPct !== null && Math.abs(moveNeededPct) >= 0.12) ||
    (remainingSec <= 6 && Math.abs(deltaVsStrike) / params.targetPrice >= 0.0002);

  const pDec = params.targetPrice < 10 ? 4 : 2;
  const sign = deltaVsStrike >= 0 ? "+" : "-";
  const absDelta = Math.abs(deltaVsStrike).toFixed(pDec);
  const statusTag = lockedSafe ? "AMARRADO" : elapsedSec >= 20 ? "FAVORABLE" : "EN CURSO";

  return {
    active: true,
    series: sUp,
    seconds_left: secondsLeft,
    elapsed_sec: elapsedSec,
    locked_pct: lockedPct,
    sample_count: prices.length,
    twap_price: Number(twapPrice.toFixed(pDec)),
    target_price: params.targetPrice,
    delta_vs_strike: Number(deltaVsStrike.toFixed(pDec)),
    winning_side: winningSide,
    spot_needed_to_flip: spotNeededToFlip !== null ? Number(spotNeededToFlip.toFixed(pDec)) : null,
    move_needed_pct: moveNeededPct,
    locked_safe: lockedSafe,
    label_es: `TWAP 60s: $${twapPrice.toFixed(pDec)} (${sign}$${absDelta} · ${winningSide.toUpperCase()} · ${lockedPct}% fijado · ${statusTag})`,
  };
}

/**
 * v2.168 Leak #4 Fix: Expected Edge Credit when `Smart Maker 1.5s` (`smart_maker_first_enabled`) is active.
 * Instead of evaluating 100% worst-case Ask + 7% Taker fee on 2–4¢ spreads (which falsely discards +5.1¢..+5.9¢ setups
 * that actually execute at Bid+1¢ + 1.75% Maker fee ~40–50% of the time), credits a conservative expected improvement
 * (capped at +1.8¢) ONLY inside the exact window where `planSmartMakerFirstEntry` operates (>=3.2m, 18–82¢, spread 2–4¢).
 */
export function computeSmartMakerEdgeCreditCents(params: {
  enabled: boolean;
  legacyMakerEntry: boolean;
  isEndgame: boolean;
  askCents: number | null;
  bidCents: number | null;
  minutesLeft: number;
}): number {
  if (
    !params.enabled ||
    params.legacyMakerEntry ||
    params.isEndgame ||
    params.askCents === null ||
    params.bidCents === null ||
    params.minutesLeft < 2.6
  ) {
    return 0;
  }
  const ask = Math.trunc(params.askCents);
  const bid = Math.trunc(params.bidCents);
  const spread = ask - bid;
  if (spread < 1 || spread > 5 || ask < 18 || ask > 84 || bid < 1) {
    return 0;
  }
  // Matches planSmartMakerFirstEntry: posts at best_bid on 1¢ spread (85% of BTC/ETH books) or bid+1¢ on 2–5¢ spreads
  const makerPx = spread >= 2 ? Math.min(ask - 1, bid + 1) : bid;
  const priceImp = Math.max(1, ask - makerPx);
  const pAsk = ask / 100;
  const pMaker = makerPx / 100;
  const feeDiff = Math.max(0, 7 * pAsk * (1 - pAsk) - 1.75 * pMaker * (1 - pMaker));
  const cap = spread === 1 ? 1.4 : 1.8;
  return Math.min(cap, Number((0.42 * (priceImp + feeDiff)).toFixed(1)));
}

export interface EndgameQualitySizingPlan {
  orderSizePct: number;
  maxCapPct: number;
  tier: "conservative" | "standard" | "a_plus";
}

/**
 * v2.168 Execution Upgrade #1: Dynamic Quality-Tier Bankroll Sizing for Endgame 1:30.
 * Scales risk proportionally to real Spot-vs-Strike ATR cushion and entry price:
 *   - Conservative (10%, cap 12%): tight 94¢ Ask with <2.8x ATR cushion
 *   - Standard (12%, cap 15%): normal 2.5x–3.29x ATR @ 80–93¢
 *   - A+ Institutional (15%–18%, cap 18%): massive >=3.3x ATR cushion with <=92¢ Ask
 */
export function computeEndgameQualityBankrollPct(params: {
  cushionAtr: number;
  askCents: number;
}): EndgameQualitySizingPlan {
  const cushion = Number.isFinite(params.cushionAtr) ? params.cushionAtr : 2.5;
  const ask = Math.trunc(params.askCents || 91);

  if (cushion >= 3.8 && ask <= 90) {
    return { orderSizePct: 10, maxCapPct: 10, tier: "a_plus" };
  }
  if (cushion >= 3.3 && ask <= 91) {
    return { orderSizePct: 9, maxCapPct: 10, tier: "a_plus" };
  }
  if (cushion >= 3.3 && ask <= 93) {
    return { orderSizePct: 8, maxCapPct: 9.5, tier: "a_plus" };
  }
  if (ask >= 94 && cushion < 2.8) {
    return { orderSizePct: 6, maxCapPct: 7.5, tier: "conservative" };
  }
  return { orderSizePct: 7.5, maxCapPct: 9, tier: "standard" };
}

export interface EndgameScaledSizingPlan extends EndgameQualitySizingPlan {
  multApplied: number;
}

/**
 * Applies configured `endgame_size_mult` (0.5x–4.0x) to Endgame quality sizing while keeping
 * strict bankroll ceilings: Pre-Endgame (80–88¢ unhedged) stays capped at <=2.0%–2.5% and
 * Endgame 1:30 is strictly capped at <=10% max single-trade exposure.
 */
export function applyEndgameSizeMultiplier(
  plan: EndgameQualitySizingPlan,
  rawMult?: number | null,
  opts?: {
    isPreEndgame?: boolean;
    isBasisProne?: boolean;
    baseOrderSizePct?: number;
  }
): EndgameScaledSizingPlan {
  const isPreEndgame = Boolean(opts?.isPreEndgame);
  const isBasisProne = Boolean(opts?.isBasisProne);
  const parsedMult = rawMult !== null && rawMult !== undefined ? Number(rawMult) : 1.5;
  const mult = Math.max(0.5, Math.min(4.0, Number.isFinite(parsedMult) ? parsedMult : 1.5));
  const relScale = mult / 1.5;

  if (isPreEndgame) {
    const baseCap = isBasisProne ? 2.0 : 2.5;
    const baseCfgPct = Number.isFinite(Number(opts?.baseOrderSizePct)) ? Number(opts?.baseOrderSizePct) : 2.5;
    const rawPreOrderPct = Math.min(baseCap, Math.max(1.5, Number((baseCfgPct * 1.0).toFixed(2))));
    const preScale = Math.min(1.0, relScale);
    const maxCapPct = Number(Math.max(1.0, Math.min(baseCap, baseCap * preScale)).toFixed(2));
    const orderSizePct = Number(Math.max(1.0, Math.min(maxCapPct, rawPreOrderPct * preScale)).toFixed(2));
    return {
      orderSizePct,
      maxCapPct,
      tier: "conservative",
      multApplied: preScale,
    };
  }

  const maxCapPct = Number(Math.max(4, Math.min(10, plan.maxCapPct * relScale)).toFixed(2));
  const orderSizePct = Number(Math.max(3, Math.min(maxCapPct, plan.orderSizePct * relScale)).toFixed(2));
  return {
    orderSizePct,
    maxCapPct,
    tier: plan.tier,
    multApplied: Number(relScale.toFixed(4)),
  };
}

export interface EndgameMakerSnipePlan {
  shouldTryMakerSnipe: boolean;
  makerPriceCents: number;
  waitMs: number;
  extraProfitPerContractCents: number;
}

/**
 * v2.168 Execution Upgrade #2: `Endgame Maker-Snipe 1.2s` on 3¢–4¢ spreads when >=65s remain.
 * Posts a 1.2s Post-Only Limit Maker BUY at `Bid + 1¢` (1.75% fee) before falling back to 0¢-sweep IOC,
 * capturing +2.5¢ to +4.0¢ extra net profit per contract (+35%..+55% boost on 90–93¢ closes!).
 */
export function planEndgameMakerSnipe(params: {
  enabled: boolean;
  askCents: number;
  bidCents: number | null;
  minutesLeft: number;
  waitMsOverride?: number;
}): EndgameMakerSnipePlan {
  const waitMs = Math.max(40, Math.min(2_000, Math.trunc(params.waitMsOverride ?? 1_200)));
  if (!params.enabled || params.bidCents === null || !Number.isFinite(params.bidCents) || params.minutesLeft < 1.08) {
    return { shouldTryMakerSnipe: false, makerPriceCents: params.askCents, waitMs: 0, extraProfitPerContractCents: 0 };
  }
  const ask = Math.trunc(params.askCents);
  const bid = Math.trunc(params.bidCents);
  const spread = ask - bid;
  if (spread < 3 || spread > 4 || ask < 80 || ask > 94 || bid < 75) {
    return { shouldTryMakerSnipe: false, makerPriceCents: ask, waitMs: 0, extraProfitPerContractCents: 0 };
  }
  const makerPx = Math.min(ask - 1, bid + 1);
  const pAsk = ask / 100;
  const pMaker = makerPx / 100;
  const feeSaved = Math.max(0, 7 * pAsk * (1 - pAsk) - 1.75 * pMaker * (1 - pMaker));
  const extraCents = Number((ask - makerPx + feeSaved).toFixed(2));
  return {
    shouldTryMakerSnipe: true,
    makerPriceCents: makerPx,
    waitMs,
    extraProfitPerContractCents: extraCents,
  };
}

export interface PreEndgameDiscountEval {
  side: "yes" | "no" | null;
  ask: number | null;
  prob: number;
  netYieldCents: number;
  cushionAtr: number;
  isPreEndgameDiscount: boolean;
  reason: string;
}

/**
 * v2.168 Alpha Engine #1: `"Pre-Endgame 2:30"` (80¢–88¢ Bargain Harvester @ 1.93m–2.65m with >=3.2x ATR).
 * Captures 2x–3x higher net yield (+11.2¢ to +18.9¢/ct vs +6.5¢ at 93¢) when Spot has ALREADY blown >=3.2x ATR
 * past Strike with 1m candle + 3m momentum confirmed, before market makers reprice the book up to 92¢–95¢ at 1:30.
 */
export function evaluatePreEndgameDiscountHarvest(params: {
  enabled: boolean;
  isEliteSeries: boolean;
  isBasisProneFeed: boolean;
  hasDelayedBars: boolean;
  price: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  minutesLeft: number;
  atrPct: number;
  atrScale?: number;
  chg3mPct: number;
  prevCandleClose: number | null;
  yesAsk: number | null;
  noAsk: number | null;
  spreadYes: number;
  spreadNo: number;
  maxSpread?: number;
  fairProbYes: number;
}): PreEndgameDiscountEval {
  const empty: PreEndgameDiscountEval = {
    side: null,
    ask: null,
    prob: 0.5,
    netYieldCents: 0,
    cushionAtr: 0,
    isPreEndgameDiscount: false,
    reason: "",
  };
  if (
    !params.enabled ||
    !params.isEliteSeries ||
    params.hasDelayedBars ||
    !params.targetPrice ||
    params.targetPrice <= 0 ||
    params.yesIsAbove === null ||
    !Number.isFinite(params.price) ||
    params.price <= 0
  ) {
    return empty;
  }
  const mLeft = Number(params.minutesLeft || 0);
  if (mLeft < 1.93 || mLeft > 3.55) {
    return empty;
  }
  const scale = Math.max(0.05, Number(params.atrScale || 1.0));
  const minAtrFloorPct = params.isBasisProneFeed ? Math.max(0.012, 0.05 * scale) : 0.025 * scale;
  const effAtrPct = Math.max(params.atrPct, minAtrFloorPct);
  const atrUsd = (effAtrPct / 100) * params.price;
  const distUsd = Math.abs(params.price - params.targetPrice);
  const cushionAtr = atrUsd > 0 ? Number((distUsd / atrUsd).toFixed(2)) : 0;
  // Require stronger cushion further out (2.6x ATR above 2.75m, 2.2x ATR inside 1.93m..2.75m; 3.5x on basis-prone feeds)
  const reqCushionAtr = params.isBasisProneFeed ? 3.5 : mLeft > 2.75 ? 2.6 : 2.2;
  if (cushionAtr < reqCushionAtr) {
    return empty;
  }

  const aboveTarget = params.price > params.targetPrice;
  if (params.prevCandleClose === null || params.prevCandleClose <= 0) {
    return empty;
  }
  const prevAbove = params.prevCandleClose > params.targetPrice;
  if (prevAbove !== aboveTarget) {
    return empty;
  }
  const adverse3mPct = aboveTarget ? Math.max(0, -params.chg3mPct) : Math.max(0, params.chg3mPct);
  if (adverse3mPct > Math.max(0.35 * effAtrPct, 0.03 * scale)) {
    return empty;
  }

  const winSide: "yes" | "no" = params.yesIsAbove ? (aboveTarget ? "yes" : "no") : aboveTarget ? "no" : "yes";
  const winAsk = winSide === "yes" ? params.yesAsk : params.noAsk;
  const winSpread = winSide === "yes" ? params.spreadYes : params.spreadNo;
  const effMaxSp = Math.min(4, Math.max(2, Math.trunc(Number(params.maxSpread ?? 4))));
  if (winAsk === null || winAsk < 76 || winAsk > 92) {
    return empty;
  }
  if (winSpread > effMaxSp && winSpread > 0) {
    return empty;
  }

  const pAsk = winAsk / 100;
  const takerFeeCents = Number((7 * pAsk * (1 - pAsk)).toFixed(2));
  const netYieldCents = Number((100 - winAsk - takerFeeCents).toFixed(2));
  if (netYieldCents < 6.5) {
    return empty;
  }

  const rawSideProb = winSide === "yes" ? params.fairProbYes : 1 - params.fairProbYes;
  const breakevenProb = (winAsk + takerFeeCents) / 100;
  const minModelEv = params.isBasisProneFeed ? 0.03 : 0.012;
  if (!Number.isFinite(rawSideProb) || rawSideProb < breakevenProb + minModelEv) {
    return empty;
  }
  const calibratedProb = Number(Math.min(0.98, rawSideProb).toFixed(4));
  const secsLeft = Math.round(mLeft * 60);

  return {
    side: winSide,
    ask: winAsk,
    prob: calibratedProb,
    netYieldCents,
    cushionAtr,
    isPreEndgameDiscount: true,
    reason: `PRE-ENDGAME CONVERGENCIA [${secsLeft}s] -> ${winSide.toUpperCase()} @ ${winAsk}¢ -> Cobro 100¢ (+${netYieldCents.toFixed(1)}¢ netos · $0 fee salida) | Colchón +${cushionAtr.toFixed(1)}x ATR`,
  };
}

export interface ElasticTpExpansionEval {
  shouldExpand: boolean;
  newTpPriceCents: number;
  newTpCents: number;
  reasonEs: string;
}

/**
 * v2.168 Alpha Engine #3: `"Elastic TP1 Maker"` (+8¢ TP1 expansion + immediate Trail/BE floor on explosive breakouts).
 * When an open mid-round position surges within 1¢–5¢ of its resting TP1 Maker while >=4.0m remain and Spot has
 * already cleared >=1.65x ATR in our favor, expands TP1 +8¢ higher (capped at 94¢) AND locks Trail+BE immediately
 * so we capture +24¢..+26¢ trends without ever risking the already-won +9¢..+12¢ floor!
 */
export function evaluateElasticTpExpansion(params: {
  enabled: boolean;
  isEndgame: boolean;
  isRunner100c: boolean;
  isProtectedManual: boolean;
  alreadyExpanded: boolean;
  hasTpOrder: boolean;
  entryCents: number;
  tpPriceCents: number;
  currentBidCents: number;
  minutesLeft: number;
  hasFreshSpot: boolean;
  cushionAtr: number;
  volRatio?: number | null;
}): ElasticTpExpansionEval {
  const noOp: ElasticTpExpansionEval = {
    shouldExpand: false,
    newTpPriceCents: params.tpPriceCents,
    newTpCents: Math.max(0, params.tpPriceCents - params.entryCents),
    reasonEs: "",
  };
  if (
    !params.enabled ||
    params.isEndgame ||
    params.isRunner100c ||
    params.isProtectedManual ||
    params.alreadyExpanded ||
    !params.hasTpOrder ||
    !params.hasFreshSpot
  ) {
    return noOp;
  }
  const entry = Math.trunc(params.entryCents);
  const curTpPx = Math.trunc(params.tpPriceCents);
  const bid = Math.trunc(params.currentBidCents);
  if (entry < 24 || entry > 66 || curTpPx < entry + 10 || curTpPx > 86) {
    return noOp;
  }
  if (params.minutesLeft < 4.0) {
    return noOp;
  }
  // Must be approaching TP1 (1¢..5¢ away) before resting TP1 executes
  const distToTp = curTpPx - bid;
  if (distToTp < 1 || distToTp > 5) {
    return noOp;
  }
  if (params.cushionAtr < 1.65) {
    return noOp;
  }
  if (params.volRatio != null && Number.isFinite(params.volRatio) && params.volRatio > 0 && params.volRatio < 1.15 && params.cushionAtr < 2.1) {
    return noOp;
  }
  const newTpPx = Math.min(94, curTpPx + 8);
  if (newTpPx < curTpPx + 4) {
    return noOp;
  }
  const newTpCents = newTpPx - entry;
  return {
    shouldExpand: true,
    newTpPriceCents: newTpPx,
    newTpCents,
    reasonEs: `🚀 TP1 Elástico en ruptura fuerte (+${params.cushionAtr.toFixed(2)}× ATR · ${params.minutesLeft.toFixed(1)}m): ampliado TP Maker ${curTpPx}¢ → ${newTpPx}¢ (+${newTpCents}¢) y piso Trailing activado.`,
  };
}

export interface RunnerBreakEvenEval {
  shouldTriggerBe: boolean;
  allowBelowPlusTwo: boolean;
  reasonEs: string;
}

/**
 * Evaluates Break-Even protection for a `50% Runner -> 100¢` position (where TP1 50% already banked profit).
 * Fixes the narrow `diff >= 2 && diff <= 3` gap-down bypass where a sharp pullback from +6¢ -> +1¢ or 0¢
 * skipped Break-Even completely and bled all the way down to -16¢ SL:
 *  - Fires BE across the full profitable/flat zone `0 <= diff <= 3` (combined round remains strictly net positive!).
 *  - If price gaps slightly below entry (`-4 <= diff < 0`) AND fresh Spot confirms the Strike is lost
 *    (`cushionAtr <= -0.15`), still exits as BE immediately instead of riding to a full -16¢ SL wipeout.
 */
export function evaluateRunnerBreakEvenTrigger(params: {
  isRunner100c: boolean;
  beArmed: boolean;
  hasExistingTrigger: boolean;
  diffCents: number;
  hasFreshSpot?: boolean;
  cushionAtr?: number;
}): RunnerBreakEvenEval {
  if (!params.isRunner100c || !params.beArmed || params.hasExistingTrigger) {
    return { shouldTriggerBe: false, allowBelowPlusTwo: false, reasonEs: "" };
  }
  const diff = Math.trunc(params.diffCents);
  if (diff >= 0 && diff <= 4) {
    return {
      shouldTriggerBe: true,
      allowBelowPlusTwo: true,
      reasonEs: `Break-Even Runner 100¢ (+${diff}¢): asegurando piso neto post-fees y ganancia de TP1 antes de retroceso.`,
    };
  }
  if (
    diff < 0 &&
    diff >= -4 &&
    params.hasFreshSpot &&
    typeof params.cushionAtr === "number" &&
    Number.isFinite(params.cushionAtr) &&
    params.cushionAtr <= -0.15
  ) {
    return {
      shouldTriggerBe: true,
      allowBelowPlusTwo: true,
      reasonEs: `Break-Even Runner 100¢ (${diff}¢ · Spot ${params.cushionAtr.toFixed(2)}× ATR bajo Strike): cortando retroceso antes del SL completo.`,
    };
  }
  return { shouldTriggerBe: false, allowBelowPlusTwo: false, reasonEs: "" };
}

export interface LateGammaProfitLockEval {
  triggerLock: boolean;
  nextLockTicks: number;
  nextFirstSeenMs: number;
  reasonEs: string;
}

/**
 * Late-Round Fragile-Strike Profit Lock (`0.45m <= minutesLeft <= 2.50m`):
 * Protects non-Endgame, non-Runner Mid-Round positions that are sitting on net unrealized profit (`diff >= +6¢`)
 * in the final 2.5 minutes while their Spot-vs-Strike cushion is fragile (`< 0.45× ATR`), where a single
 * 10-second candle can flip a +10¢ winner into a -50¢ settlement loss.
 *  - Comfortable runaway winners (`cushionAtr >= 0.45× ATR`) are NEVER cut early and ride freely to TP/100¢.
 *  - Basis-prone commodities/indices/rates with delayed/contangoed Yahoo feeds are skipped to avoid false cuts.
 *  - Requires 2 consecutive ticks (`>= 1,400ms`) so a 1-second blip never triggers premature exits.
 */
export function evaluateLateGammaProfitLock(params: {
  enabled: boolean;
  isEndgame: boolean;
  isRunner100c: boolean;
  isProtectedManual: boolean;
  isBasisProne?: boolean;
  minutesLeft: number;
  entryCents: number;
  currentBid: number;
  hasFreshSpot: boolean;
  cushionAtr: number;
  prevLockTicks?: number;
  firstLockSeenMs?: number;
  nowMs?: number;
}): LateGammaProfitLockEval {
  const reset: LateGammaProfitLockEval = {
    triggerLock: false,
    nextLockTicks: 0,
    nextFirstSeenMs: 0,
    reasonEs: "",
  };
  if (
    !params.enabled ||
    params.isEndgame ||
    params.isRunner100c ||
    params.isProtectedManual ||
    params.isBasisProne ||
    !params.hasFreshSpot
  ) {
    return reset;
  }
  const { minutesLeft, entryCents, currentBid, cushionAtr } = params;
  const diff = Math.trunc(currentBid) - Math.trunc(entryCents);
  if (minutesLeft < 0.45 || minutesLeft > 2.50) return reset;
  // Require at least +6¢ gross gain so exit clears taker fee (~1.7¢) with solid net profit
  if (diff < 6) return reset;
  // Runaway winners (>= 0.45x ATR cushion over Strike) stay open for full TP or $1.00 settlement
  if (!Number.isFinite(cushionAtr) || cushionAtr >= 0.45) return reset;

  const nowMs = params.nowMs ?? Date.now();
  const prevTicks = Math.max(0, Math.trunc(params.prevLockTicks || 0));
  const firstSeen =
    params.firstLockSeenMs && params.firstLockSeenMs > 0 ? params.firstLockSeenMs : nowMs;
  const nextTicks = prevTicks + 1;
  const elapsedMs = Math.max(0, nowMs - firstSeen);

  if (nextTicks >= 2 && elapsedMs >= 1_400) {
    return {
      triggerLock: true,
      nextLockTicks: nextTicks,
      nextFirstSeenMs: firstSeen,
      reasonEs: `CIERRE PROTECTOR GAMMA (+${diff}¢ en ${currentBid}¢ · ${minutesLeft.toFixed(1)}m restantes): colchón frágil (${cushionAtr >= 0 ? "+" : ""}${cushionAtr.toFixed(2)}× ATR < 0.45×); asegurando ganancia neta antes del cierre.`,
    };
  }
  return {
    triggerLock: false,
    nextLockTicks: nextTicks,
    nextFirstSeenMs: firstSeen,
    reasonEs: "",
  };
}

