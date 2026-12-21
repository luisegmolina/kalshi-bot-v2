/**
 * Weekend Overreaction Mean-Reversion Engine ("Reversión Fin de Semana").
 *
 * Pure state-machine helpers for KXBTC15M / KXETH15M 15-minute Kalshi blocks:
 * - Captures P_open once the opening minute settles (~840s left) and requires 40c <= P_open <= 60c.
 * - Watches for sharp orderbook overreactions (>= 22c drop from P_open) between 810s (13m30s) and 240s (4m00s)
 *   while 2-minute spot movement stays quiet (<= 0.12% BTC, <= 0.15% ETH).
 * - Places a smart post_only Maker bid (best_bid + 1c if spread >= 2c, else best_bid) with a strict 10-15s timeout.
 * - Exits via passive Maker TP (+18c), aggressive IOC SL (-8c after 3s confirmation at best_bid - 2c, retrying any
 *   partial fill on the next tick until position == 0), or mandatory Time-Stop at 120s (2m00s).
 * - Enforces max 1 trade per 15m block and a circuit breaker after 3 consecutive Stop Losses or -5% daily drawdown.
 */

export const WEEKEND_OVERREACTION_ALLOWED_SERIES = new Set<string>(["KXBTC15M", "KXETH15M"]);

export const WEEKEND_P_OPEN_TARGET_SEC = 840; // 14:00 left (1m elapsed)
export const WEEKEND_P_OPEN_MAX_SEC = 855;
export const WEEKEND_P_OPEN_MIN_SEC = 720;

export const WEEKEND_ENTRY_WINDOW_MAX_SEC = 810; // 13:30 left
export const WEEKEND_ENTRY_WINDOW_MIN_SEC = 240; // 4:00 left
export const WEEKEND_TIME_STOP_SEC = 120; // 2:00 left (never cross final 60s TWAP)

export const WEEKEND_P_OPEN_MIN_CENTS = 40;
export const WEEKEND_P_OPEN_MAX_CENTS = 60;
export const WEEKEND_MIN_DROP_CENTS = 22;
export const WEEKEND_MAX_SPREAD_CENTS = 3;
export const WEEKEND_MIN_TOP_DEPTH_USD = 300;

export const WEEKEND_MAX_SPOT_MOVE_2M_PCT: Record<string, number> = {
  KXBTC15M: 0.12,
  KXETH15M: 0.15,
};
export const WEEKEND_MAX_SPOT_MOVE_6M_PCT: Record<string, number> = {
  KXBTC15M: 0.25,
  KXETH15M: 0.32,
};
export const WEEKEND_MAX_ADVERSE_TARGET_DIST_PCT: Record<string, number> = {
  KXBTC15M: 0.28,
  KXETH15M: 0.36,
};
export const WEEKEND_MIN_ENTRY_PRICE_CENTS = 25;
export const WEEKEND_MAX_ATR_PCT = 0.25;
export const WEEKEND_MAX_MACRO_60M_ABS_SCORE = 60;

export const WEEKEND_MAKER_ENTRY_TIMEOUT_SEC = 12; // 10-15s strict expiry
export const WEEKEND_TP_OFFSET_CENTS = 18;
export const WEEKEND_SL_OFFSET_CENTS = 8;
export const WEEKEND_SL_CONFIRM_MS = 3000;
export const WEEKEND_SL_AGGRESSIVE_SLIPPAGE_CENTS = 2;

export const WEEKEND_MAX_CONSECUTIVE_SL = 3;
export const WEEKEND_MAX_DAILY_LOSS_PCT = 5;

/**
 * Enforces the hard -8c Stop Loss ceiling for weekend_overreaction so it NEVER inherits
 * a wider SL (e.g. -20c from ai_quant_hybrid) when weekend_auto_schedule triggers automatically.
 */
export function resolveWeekendSlOffsetCents(cfgSlCents?: number | null): number {
  const n = Math.trunc(Number(cfgSlCents));
  if (!Number.isFinite(n) || n <= 0) return WEEKEND_SL_OFFSET_CENTS;
  return Math.max(1, Math.min(WEEKEND_SL_OFFSET_CENTS, n));
}

/**
 * Returns true during the CME-closed weekend window:
 * Friday 17:00 America/New_York (EST/EDT) through Sunday 18:00 America/New_York (when CME futures reopen).
 */
export function isInWeekendOverreactionWindow(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    hour12: false,
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value || "";
  const rawHour = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
  const hour = rawHour === 24 ? 0 : rawHour;
  if (!Number.isFinite(hour)) return false;
  if (weekday === "Fri") return hour >= 17;
  if (weekday === "Sat") return true;
  if (weekday === "Sun") return hour < 18;
  return false;
}

export interface WeekendBlockState {
  ticker: string;
  pOpenYesCents: number | null;
  pOpenRecordedAtSec: number | null;
  entered: boolean;
}

export interface WeekendEntryInput {
  seriesTicker: string;
  ticker: string;
  secondsToExpiry: number;
  yesBid: number;
  yesAsk: number;
  noBid: number;
  noAsk: number;
  yesTopDepthUsd: number;
  noTopDepthUsd: number;
  spotMove2mPct: number | null;
  spotMove6mPct?: number | null;
  atrPct?: number | null;
  macro60mScore?: number | null;
  spotPrice?: number | null;
  targetPrice?: number | null;
  yesIsAbove?: boolean | null;
  fairProbYes?: number | null;
  slOffsetCents?: number | null;
  blockState: WeekendBlockState;
  consecutiveStopLosses: number;
  todayNetPnlUsd: number;
  accountBalanceUsd: number;
  riskPctOfBalance?: number;
  maxOrderUsd?: number;
  strictPriceFloorEnabled?: boolean;
}

export interface WeekendEntryDecision {
  ok: boolean;
  side?: "yes" | "no";
  entryPriceCents?: number;
  tpPriceCents?: number;
  slTriggerCents?: number;
  slOffsetCents?: number;
  contracts?: number;
  riskUsd?: number;
  dropFromOpenCents?: number;
  reason: string;
  circuitBreakerTripped?: boolean;
}

export interface WeekendExitInput {
  entryPriceCents: number;
  currentBidCents: number;
  secondsToExpiry: number;
  nowMs: number;
  slBreachedSinceMs: number | null;
  slOffsetCents?: number;
  slConfirmMs?: number;
  pendingPartialExit?: boolean;
  winningTarget?: boolean | null;
}

export interface WeekendExitDecision {
  action: "hold" | "arm_sl" | "exit_sl_ioc" | "exit_time_stop_ioc";
  limitPriceCents?: number;
  slBreachedSinceMs: number | null;
  reason: string;
}

/**
 * Smart post_only Maker bid:
 * - If spread >= 2c, improves best_bid by +1c without crossing best_ask.
 * - If spread <= 1c, quotes exact best_bid so Kalshi never rejects post_only.
 */
export function computeSmartMakerEntryPrice(bestBid: number, bestAsk: number): number {
  const bid = Math.max(1, Math.min(98, Math.round(bestBid)));
  const ask = Math.max(bid, Math.min(99, Math.round(bestAsk)));
  const spread = ask - bid;
  if (spread >= 2) {
    return Math.min(ask - 1, bid + 1);
  }
  return bid;
}

/**
 * Aggressive IOC limit price for Stop Loss / Time-Stop: best_bid - 2c (clamped 1..99).
 */
export function computeAggressiveSlLimitPrice(bestBid: number): number {
  if (!Number.isFinite(bestBid) || bestBid <= 1) return 1;
  return Math.max(1, Math.min(99, Math.round(bestBid) - WEEKEND_SL_AGGRESSIVE_SLIPPAGE_CENTS));
}

/**
 * Floor contract quantity for a fixed dollar risk budget at entryPriceCents.
 */
export function computeWeekendOverreactionQty(riskBudgetUsd: number, entryPriceCents: number): number {
  if (!Number.isFinite(riskBudgetUsd) || riskBudgetUsd <= 0) return 0;
  if (!Number.isFinite(entryPriceCents) || entryPriceCents < 1 || entryPriceCents > 99) return 0;
  return Math.floor(riskBudgetUsd / (entryPriceCents / 100));
}

/**
 * Computes absolute percentage spot price move over the last `minutesBack` minutes from 1m OHLCV candles.
 */
export function computeSpotWindowMovePct(candles1m: Array<{ close: number }>, minutesBack: number): number | null {
  const steps = Math.max(1, Math.trunc(minutesBack));
  if (!Array.isArray(candles1m) || candles1m.length < steps + 1) return null;
  const latest = Number(candles1m[candles1m.length - 1]?.close);
  const earlier = Number(candles1m[candles1m.length - 1 - steps]?.close);
  if (!Number.isFinite(latest) || !Number.isFinite(earlier) || earlier <= 0) return null;
  return Math.round((Math.abs(latest - earlier) / earlier) * 100 * 10000) / 10000;
}

/**
 * Computes absolute percentage spot price move over the last 2 minutes from 1m OHLCV candles.
 */
export function computeSpot2mMovePct(candles1m: Array<{ close: number }>): number | null {
  return computeSpotWindowMovePct(candles1m, 2);
}

/**
 * Records P_open at ~840s (14m00s left, after the opening minute settles).
 */
export function maybeRecordWeekendBlockOpen(
  blockState: WeekendBlockState,
  secondsToExpiry: number,
  yesBid: number,
  yesAsk: number
): WeekendBlockState {
  if (blockState.pOpenYesCents !== null) return blockState;
  if (secondsToExpiry > WEEKEND_P_OPEN_MAX_SEC || secondsToExpiry < WEEKEND_P_OPEN_MIN_SEC) {
    return blockState;
  }
  if (yesBid <= 0 || yesAsk <= 0 || yesAsk < yesBid) return blockState;
  const mid = Math.round(((yesBid + yesAsk) / 2) * 10) / 10;
  return {
    ...blockState,
    pOpenYesCents: mid,
    pOpenRecordedAtSec: Math.round(secondsToExpiry),
  };
}

export function evaluateWeekendOverreactionEntry(input: WeekendEntryInput): WeekendEntryDecision {
  const series = String(input.seriesTicker || "").trim().toUpperCase();
  if (!WEEKEND_OVERREACTION_ALLOWED_SERIES.has(series)) {
    return {
      ok: false,
      reason: `Serie ${series} excluida: Reversión Fin de Semana opera únicamente KXBTC15M y KXETH15M.`,
    };
  }

  // Circuit breakers: 3 consecutive Stop Losses OR -5% daily drawdown
  if (input.consecutiveStopLosses >= WEEKEND_MAX_CONSECUTIVE_SL) {
    return {
      ok: false,
      circuitBreakerTripped: true,
      reason: `Circuit Breaker activo: ${input.consecutiveStopLosses} Stop Loss seguidos (límite ${WEEKEND_MAX_CONSECUTIVE_SL}).`,
    };
  }
  const balance = Math.max(0, Number(input.accountBalanceUsd || 0));
  const maxDailyLossUsd = balance > 0 ? (balance * WEEKEND_MAX_DAILY_LOSS_PCT) / 100 : 25;
  if (input.todayNetPnlUsd <= -maxDailyLossUsd && maxDailyLossUsd > 0) {
    return {
      ok: false,
      circuitBreakerTripped: true,
      reason: `Circuit Breaker activo: pérdida diaria $${Math.abs(input.todayNetPnlUsd).toFixed(2)} >= ${WEEKEND_MAX_DAILY_LOSS_PCT}% ($${maxDailyLossUsd.toFixed(2)}).`,
    };
  }

  // Max 1 entry per 15m block
  if (input.blockState.entered) {
    return {
      ok: false,
      reason: `Bloque ${input.ticker} ya operado (máx. 1 entrada por bloque de 15m).`,
    };
  }

  // Time window: 810s (13m30s) down to 240s (4m00s)
  if (input.secondsToExpiry > WEEKEND_ENTRY_WINDOW_MAX_SEC) {
    return {
      ok: false,
      reason: `Esperando ventana 13:30–4:00 (faltan ${Math.round(input.secondsToExpiry)}s).`,
    };
  }
  if (input.secondsToExpiry < WEEKEND_ENTRY_WINDOW_MIN_SEC) {
    return {
      ok: false,
      reason: `Fuera de ventana de entrada (< 4:00 restantes: ${Math.round(input.secondsToExpiry)}s).`,
    };
  }

  // P_open must exist and start balanced (40c..60c)
  const pOpenYes = input.blockState.pOpenYesCents;
  if (pOpenYes === null) {
    return {
      ok: false,
      reason: `Sin P_open registrado en el minuto 1 para ${input.ticker}.`,
    };
  }
  if (pOpenYes < WEEKEND_P_OPEN_MIN_CENTS || pOpenYes > WEEKEND_P_OPEN_MAX_CENTS) {
    return {
      ok: false,
      reason: `Bloque desequilibrado al inicio (P_open=${pOpenYes}¢ fuera de 40¢–60¢).`,
    };
  }

  // Spot 2-minute & 6-minute quiet filter (prevents catching falling knives after an earlier real move)
  const maxSpotPct = WEEKEND_MAX_SPOT_MOVE_2M_PCT[series] ?? 0.12;
  if (input.spotMove2mPct === null || !Number.isFinite(input.spotMove2mPct)) {
    return {
      ok: false,
      reason: "Sin confirmación de velas spot 1m para validar sobre-reacción.",
    };
  }
  if (input.spotMove2mPct > maxSpotPct) {
    return {
      ok: false,
      reason: `Movimiento spot real en 2m (${input.spotMove2mPct.toFixed(3)}% > ${maxSpotPct}%): no es sobre-reacción falsa.`,
    };
  }
  const maxSpot6mPct = WEEKEND_MAX_SPOT_MOVE_6M_PCT[series] ?? 0.25;
  if (input.spotMove6mPct != null && Number.isFinite(input.spotMove6mPct) && input.spotMove6mPct > maxSpot6mPct) {
    return {
      ok: false,
      reason: `Tendencia spot real en 6m (${input.spotMove6mPct.toFixed(3)}% > ${maxSpot6mPct}%): evitando atrapar cuchillo cayendo.`,
    };
  }

  // Volatility (1m ATR) & Macro 60m directional bias guards:
  // Mean-reversion with tight -8c SL bleeds out during high-volatility (>0.25% ATR) or strong 60m trends (|Macro| >= 60%).
  if (input.atrPct != null && Number.isFinite(input.atrPct) && input.atrPct > WEEKEND_MAX_ATR_PCT) {
    return {
      ok: false,
      reason: `Volatilidad ATR 1m demasiado alta para reversión (${input.atrPct.toFixed(3)}% > ${WEEKEND_MAX_ATR_PCT}%): evitando barridas de SL -8¢.`,
    };
  }
  if (
    input.macro60mScore != null &&
    Number.isFinite(input.macro60mScore) &&
    Math.abs(input.macro60mScore) >= WEEKEND_MAX_MACRO_60M_ABS_SCORE
  ) {
    return {
      ok: false,
      reason: `Tendencia Macro 60m demasiado fuerte (${input.macro60mScore > 0 ? "+" : ""}${Math.round(input.macro60mScore)}% · límite ±${WEEKEND_MAX_MACRO_60M_ABS_SCORE}%): bloqueando reversión contra tendencia.`,
    };
  }

  // Detect sharp drop >= 22c on YES side OR NO side
  const pOpenNo = 100 - pOpenYes;
  const yesMid = (input.yesBid + input.yesAsk) / 2;
  const noMid = (input.noBid + input.noAsk) / 2;
  const yesDrop = pOpenYes - yesMid;
  const noDrop = pOpenNo - noMid;

  let chosenSide: "yes" | "no" | null = null;
  let dropCents = 0;
  let bestBid = 0;
  let bestAsk = 0;
  let topDepthUsd = 0;

  if (yesDrop >= WEEKEND_MIN_DROP_CENTS && yesDrop >= noDrop) {
    chosenSide = "yes";
    dropCents = yesDrop;
    bestBid = input.yesBid;
    bestAsk = input.yesAsk;
    topDepthUsd = input.yesTopDepthUsd;
  } else if (noDrop >= WEEKEND_MIN_DROP_CENTS) {
    chosenSide = "no";
    dropCents = noDrop;
    bestBid = input.noBid;
    bestAsk = input.noAsk;
    topDepthUsd = input.noTopDepthUsd;
  }

  if (!chosenSide) {
    return {
      ok: false,
      reason: `Sin sobre-reacción aún (caída YES=${yesDrop.toFixed(1)}¢, NO=${noDrop.toFixed(1)}¢ < ${WEEKEND_MIN_DROP_CENTS}¢).`,
    };
  }

  // Spread & best-level depth preconditions
  const spread = bestAsk - bestBid;
  if (spread < 0 || spread > WEEKEND_MAX_SPREAD_CENTS) {
    return {
      ok: false,
      reason: `Spread ${chosenSide.toUpperCase()} demasiado amplio (${spread}¢ > ${WEEKEND_MAX_SPREAD_CENTS}¢).`,
    };
  }
  if (topDepthUsd < WEEKEND_MIN_TOP_DEPTH_USD) {
    return {
      ok: false,
      reason: `Profundidad insuficiente en mejor nivel ($${topDepthUsd.toFixed(0)} < $${WEEKEND_MIN_TOP_DEPTH_USD}).`,
    };
  }

  const entryPriceCents = computeSmartMakerEntryPrice(bestBid, bestAsk);
  const enforceUnifiedFloor = input.strictPriceFloorEnabled !== false;
  const minEntryFloor = enforceUnifiedFloor ? 42 : WEEKEND_MIN_ENTRY_PRICE_CENTS;
  if (entryPriceCents < minEntryFloor) {
    return {
      ok: false,
      reason: `Precio Maker ${entryPriceCents}¢ demasiado bajo (< ${minEntryFloor}¢): evitando contrato desplomado.`,
    };
  }
  if (enforceUnifiedFloor && entryPriceCents > 66) {
    return {
      ok: false,
      reason: `Precio Maker ${entryPriceCents}¢ fuera de rango core (42¢–66¢).`,
    };
  }

  // Target-distance & fair-value sanity guard (blocks buying dying contracts when spot is already far on the losing side)
  if (
    input.spotPrice != null &&
    Number.isFinite(input.spotPrice) &&
    input.spotPrice > 0 &&
    input.targetPrice != null &&
    Number.isFinite(input.targetPrice) &&
    input.targetPrice > 0 &&
    input.yesIsAbove != null
  ) {
    const yesWinning = input.yesIsAbove ? input.spotPrice >= input.targetPrice : input.spotPrice < input.targetPrice;
    const chosenWinning = chosenSide === "yes" ? yesWinning : !yesWinning;
    const distPct = Math.abs(((input.spotPrice - input.targetPrice) / input.targetPrice) * 100);
    const maxAdverseDist = WEEKEND_MAX_ADVERSE_TARGET_DIST_PCT[series] ?? 0.28;
    if (!chosenWinning && distPct > maxAdverseDist) {
      return {
        ok: false,
        reason: `Spot ya alejado ${distPct.toFixed(3)}% en contra del Target (> ${maxAdverseDist}%): contrato ${chosenSide.toUpperCase()} decantado.`,
      };
    }
  }

  if (input.fairProbYes != null && Number.isFinite(input.fairProbYes) && input.fairProbYes > 0 && input.fairProbYes < 1) {
    const fairSideCents = (chosenSide === "yes" ? input.fairProbYes : 1 - input.fairProbYes) * 100;
    if (fairSideCents < entryPriceCents - 3) {
      return {
        ok: false,
        reason: `Sin valor real: prob. justa ${fairSideCents.toFixed(0)}¢ < entrada Maker ${entryPriceCents}¢.`,
      };
    }
  }

  const slOffset = resolveWeekendSlOffsetCents(input.slOffsetCents);
  const riskPct = Math.max(0.5, Math.min(5, Number(input.riskPctOfBalance ?? 2)));
  const rawRiskUsd = balance > 0 ? (balance * riskPct) / 100 : 10;
  const riskUsd = input.maxOrderUsd && input.maxOrderUsd > 0 ? Math.min(rawRiskUsd, input.maxOrderUsd) : rawRiskUsd;
  const contracts = computeWeekendOverreactionQty(riskUsd, entryPriceCents);
  if (contracts < 1) {
    return {
      ok: false,
      reason: `Presupuesto de riesgo ($${riskUsd.toFixed(2)}) insuficiente para 1 contrato a ${entryPriceCents}¢.`,
    };
  }

  return {
    ok: true,
    side: chosenSide,
    entryPriceCents,
    tpPriceCents: Math.min(95, entryPriceCents + WEEKEND_TP_OFFSET_CENTS),
    slTriggerCents: Math.max(1, entryPriceCents - slOffset),
    slOffsetCents: slOffset,
    contracts,
    riskUsd: Math.round(contracts * (entryPriceCents / 100) * 100) / 100,
    dropFromOpenCents: Math.round(dropCents * 10) / 10,
    reason: `Sobre-reacción ${chosenSide.toUpperCase()} (-${dropCents.toFixed(1)}¢ desde P_open, spot 2m ${input.spotMove2mPct.toFixed(3)}%) → Maker post_only @ ${entryPriceCents}¢ (${contracts} ct · SL -${slOffset}¢).`,
  };
}

/**
 * Evaluates exit state machine:
 * 1. Immediate retry if a prior IOC SL/Time-Stop filled partially.
 * 2. Mandatory Time-Stop at <= 120s (2m00s) before expiry.
 * 3. Hard Stop Loss capped at max -8c after 3s confirmation, exiting with aggressive IOC (best_bid - 2c),
 *    NEVER triggering while the position is winning the Target or in profit.
 */
export function evaluateWeekendOverreactionExit(input: WeekendExitInput): WeekendExitDecision {
  // Guard: never trigger SL or Time-Stop on missing/0c quote data (prevents false 1c market dumps)
  if (!Number.isFinite(input.currentBidCents) || input.currentBidCents <= 0) {
    return {
      action: "hold",
      slBreachedSinceMs: null,
      reason: "Sin cotización bid válida (>0¢) — esperando libro L2 fresco.",
    };
  }
  const aggressiveLimit = computeAggressiveSlLimitPrice(input.currentBidCents);

  if (input.pendingPartialExit) {
    return {
      action: input.secondsToExpiry <= WEEKEND_TIME_STOP_SEC ? "exit_time_stop_ioc" : "exit_sl_ioc",
      limitPriceCents: aggressiveLimit,
      slBreachedSinceMs: input.slBreachedSinceMs,
      reason: `Reintento inmediato de cierre parcial IOC @ ${aggressiveLimit}¢ (bid ${input.currentBidCents}¢ - 2¢).`,
    };
  }

  if (input.secondsToExpiry <= WEEKEND_TIME_STOP_SEC) {
    return {
      action: "exit_time_stop_ioc",
      limitPriceCents: aggressiveLimit,
      slBreachedSinceMs: null,
      reason: `Time-Stop obligatorio (${Math.round(input.secondsToExpiry)}s <= 120s) → cancelar TP y salir IOC @ ${aggressiveLimit}¢.`,
    };
  }

  // Global rule: NEVER trigger Stop Loss while winning the Target or while position is in profit
  if (input.winningTarget === true || input.currentBidCents >= input.entryPriceCents) {
    return {
      action: "hold",
      slBreachedSinceMs: null,
      reason: "Escudo Target/Ganancia activo: posición ganando — Stop Loss desactivado.",
    };
  }

  const slOffset = resolveWeekendSlOffsetCents(input.slOffsetCents);
  const slConfirmMs = input.slConfirmMs ?? WEEKEND_SL_CONFIRM_MS;
  const slTrigger = Math.max(1, input.entryPriceCents - slOffset);

  if (input.currentBidCents <= slTrigger) {
    const startedAt = input.slBreachedSinceMs ?? input.nowMs;
    const elapsed = input.nowMs - startedAt;
    if (elapsed >= slConfirmMs) {
      return {
        action: "exit_sl_ioc",
        limitPriceCents: aggressiveLimit,
        slBreachedSinceMs: startedAt,
        reason: `Stop Loss confirmado (${input.currentBidCents}¢ <= ${slTrigger}¢ por ${(elapsed / 1000).toFixed(1)}s) → cancelar TP y salir IOC @ ${aggressiveLimit}¢.`,
      };
    }
    return {
      action: "arm_sl",
      slBreachedSinceMs: startedAt,
      reason: `SL armado (${input.currentBidCents}¢ <= ${slTrigger}¢, esperando confirmación ${(elapsed / 1000).toFixed(1)}s/${(slConfirmMs / 1000).toFixed(0)}s).`,
    };
  }

  return {
    action: "hold",
    slBreachedSinceMs: null,
    reason: "Posición dentro de rango (TP Maker pasivo activo).",
  };
}
