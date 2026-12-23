import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";

export interface FreshEntryCheckInput {
  plannedAsk: number;
  liveAsk: number | null;
  liveBid: number | null;
  minPriceCents: number;
  maxPriceCents: number;
  maxSpreadCents: number;
  fairSideCents: number;
  minEdgeCents: number;
  maxDriftCents?: number;
  maxDropCents?: number;
  isMakerPostOnly?: boolean;
}

export interface FreshEntryCheckResult {
  allowed: boolean;
  execAsk: number;
  evalPriceCents: number;
  freshEdgeCents: number;
  feeCents: number;
  isMakerApplied: boolean;
  fairSideCents: number;
  driftCents: number;
  reason?: string;
}

export interface AntiSlippageLogBreakdown {
  edgeInicialCents: number;
  probUsada: number;
  lado: "yes" | "no";
  askFrescoCents: number | null;
  evalPriceCents: number;
  feeCents: number;
  edgeFrescoCents: number;
  isMaker: boolean;
}

/**
 * Resolves the exact side probability (`YES` vs `NO`) used for entry edge parity,
 * matching `analyzeMarket()`'s `fair_yes_cents` / `fair_no_cents` without ever inverting sides.
 */
export function resolveEntrySideProbability(params: {
  side: "yes" | "no";
  fairYesCents?: number | null;
  fairNoCents?: number | null;
  probModelsFairYes?: number | null;
  probModelsEnsemble?: number | null;
}): number {
  const { side, fairYesCents, fairNoCents, probModelsFairYes, probModelsEnsemble } = params;
  const round6 = (v: number) => Number(v.toFixed(6));
  const sideCents = side === "yes" ? fairYesCents : fairNoCents;
  if (sideCents != null && Number.isFinite(Number(sideCents)) && Number(sideCents) > 0 && Number(sideCents) < 100) {
    return round6(Number(sideCents) / 100);
  }
  const oppCents = side === "yes" ? fairNoCents : fairYesCents;
  if (oppCents != null && Number.isFinite(Number(oppCents)) && Number(oppCents) > 0 && Number(oppCents) < 100) {
    return round6((100 - Number(oppCents)) / 100);
  }
  if (
    probModelsFairYes != null &&
    Number.isFinite(Number(probModelsFairYes)) &&
    Number(probModelsFairYes) > 0 &&
    Number(probModelsFairYes) < 1
  ) {
    const pYes = Number(probModelsFairYes);
    return round6(side === "yes" ? pYes : 1 - pYes);
  }
  if (
    probModelsEnsemble != null &&
    Number.isFinite(Number(probModelsEnsemble)) &&
    Number(probModelsEnsemble) > 0 &&
    Number(probModelsEnsemble) < 1
  ) {
    const pYes = Number(probModelsEnsemble);
    return round6(side === "yes" ? pYes : 1 - pYes);
  }
  return 0.5;
}

/**
 * Formats the explicit anti-slippage rejection diagnostic breakdown:
 * `edge_inicial`, `prob_usada`, `lado`, `ask_fresco`, `fee_cents`, and `edge_fresco`.
 */
export function formatAntiSlippageBlockBreakdown(info: AntiSlippageLogBreakdown): string {
  const probPct = Number.isFinite(info.probUsada) ? (info.probUsada * 100).toFixed(1) : "0.0";
  const askStr =
    info.askFrescoCents != null && Number.isFinite(info.askFrescoCents)
      ? `${Math.trunc(info.askFrescoCents)}¢`
      : "N/A";
  const modeTag = info.isMaker ? `Maker@${info.evalPriceCents}¢` : `Taker@${info.evalPriceCents}¢`;
  const feeStr = Number.isFinite(info.feeCents) ? `${info.feeCents.toFixed(2)}¢` : "0.00¢";
  return (
    `edge_inicial=${formatSignedCents(info.edgeInicialCents, 1)} | ` +
    `prob_usada=${probPct}% | ` +
    `lado=${info.lado.toUpperCase()} | ` +
    `ask_fresco=${askStr} (${modeTag}) | ` +
    `fee_cents=${feeStr} | ` +
    `edge_fresco=${formatSignedCents(info.edgeFrescoCents, 1)}`
  );
}

/**
 * Formats a signed cent value without duplicate signs (e.g. `7 -> "+7.0¢"`, `-15 -> "-15.0¢"`, `0 -> "0.0¢"`).
 */
export function formatSignedCents(value: number, decimals = 1): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return `${(0).toFixed(decimals)}¢`;
  const rounded = Number(n.toFixed(decimals));
  const absFixed = Math.abs(rounded).toFixed(decimals);
  if (rounded > 0) return `+${absFixed}¢`;
  if (rounded < 0) return `-${absFixed}¢`;
  return `${absFixed}¢`;
}

/**
 * Re-validates the fresh live Kalshi orderbook right before sending an entry order.
 *
 * When `isMakerPostOnly` is true (Smart Maker / Maker limit entry), evaluates fresh edge
 * against the actual resting Maker limit price (`min(liveAsk - 1, liveBid + 1)` on spread >= 2¢,
 * else `liveBid`) and `kalshiMakerFeeCents` (1.75%) — preventing false aborts caused by
 * subtracting Taker ask + 7% Taker fee from a Maker signal.
 *
 * When `isMakerPostOnly` is false (Taker IOC), evaluates against `liveAsk` and
 * `kalshiTakerFeeCents` (7.0%) as before.
 */
export function evaluateFreshEntryPrice(input: FreshEntryCheckInput): FreshEntryCheckResult {
  const {
    plannedAsk,
    liveAsk,
    liveBid,
    minPriceCents,
    maxPriceCents,
    maxSpreadCents,
    fairSideCents,
    minEdgeCents,
    isMakerPostOnly = false,
  } = input;
  const maxDrift = Math.max(0, Math.trunc(input.maxDriftCents ?? 1));
  const maxDrop = Math.max(0, Math.trunc(input.maxDropCents ?? 5));

  if (liveAsk === null || !Number.isFinite(liveAsk) || liveAsk < 1 || liveAsk > 99) {
    return {
      allowed: false,
      execAsk: plannedAsk,
      evalPriceCents: plannedAsk,
      freshEdgeCents: 0,
      feeCents: 0,
      isMakerApplied: false,
      fairSideCents,
      driftCents: 0,
      reason: "Sin liquidez Ask en la verificación previa a la orden.",
    };
  }
  const ask = Math.trunc(liveAsk);
  const validBid = liveBid !== null && Number.isFinite(liveBid) ? Math.trunc(liveBid) : null;
  const spread = validBid !== null ? ask - validBid : 0;
  const makerLimitPx =
    isMakerPostOnly && validBid !== null && validBid >= 1 && spread >= 1
      ? spread >= 2
        ? Math.min(ask - 1, validBid + 1)
        : validBid
      : ask;
  const evalPx = isMakerPostOnly ? makerLimitPx : ask;
  const isMakerApplied = Boolean(isMakerPostOnly && makerLimitPx < ask);
  const feeCents = isMakerApplied ? kalshiMakerFeeCents(evalPx) : kalshiTakerFeeCents(evalPx);
  const freshEdge = Number((fairSideCents - evalPx - feeCents).toFixed(1));

  const drift = ask - Math.trunc(plannedAsk);
  if (drift > maxDrift) {
    return {
      allowed: false,
      execAsk: ask,
      evalPriceCents: evalPx,
      freshEdgeCents: freshEdge,
      feeCents,
      isMakerApplied,
      fairSideCents,
      driftCents: drift,
      reason: `Precio se encareció ${formatSignedCents(drift, 0)} (${plannedAsk}¢ → ${ask}¢) durante análisis; entrada cancelada para no pagar de más.`,
    };
  }
  if (maxDrop > 0 && drift < -maxDrop) {
    return {
      allowed: false,
      execAsk: ask,
      evalPriceCents: evalPx,
      freshEdgeCents: freshEdge,
      feeCents,
      isMakerApplied,
      fairSideCents,
      driftCents: drift,
      reason: `Precio se desplomó ${formatSignedCents(drift, 0)} (${plannedAsk}¢ → ${ask}¢) durante análisis IA; entrada cancelada para evitar cuchillo cayendo (tesis invalidada).`,
    };
  }
  if (evalPx < minPriceCents || evalPx > maxPriceCents) {
    return {
      allowed: false,
      execAsk: ask,
      evalPriceCents: evalPx,
      freshEdgeCents: freshEdge,
      feeCents,
      isMakerApplied,
      fairSideCents,
      driftCents: drift,
      reason: `${isMakerPostOnly ? "Límite Maker" : "Ask fresco"} (${evalPx}¢) fuera del rango configurado (${minPriceCents}–${maxPriceCents}¢).`,
    };
  }
  if (validBid !== null) {
    if (spread < 0 || spread > maxSpreadCents) {
      return {
        allowed: false,
        execAsk: ask,
        evalPriceCents: evalPx,
        freshEdgeCents: freshEdge,
        feeCents,
        isMakerApplied,
        fairSideCents,
        driftCents: drift,
        reason: `Spread fresco (${spread}¢) excede máximo (${maxSpreadCents}¢).`,
      };
    }
  }
  if (Number.isFinite(fairSideCents) && fairSideCents > 0 && freshEdge < minEdgeCents) {
    return {
      allowed: false,
      execAsk: ask,
      evalPriceCents: evalPx,
      freshEdgeCents: freshEdge,
      feeCents,
      isMakerApplied,
      fairSideCents,
      driftCents: drift,
      reason: `Edge fresco (${formatSignedCents(freshEdge, 1)} @ ${evalPx}¢${isMakerApplied ? " Maker" : ""}) cayó debajo del mínimo (${formatSignedCents(minEdgeCents, 1)}).`,
    };
  }
  return {
    allowed: true,
    execAsk: ask,
    evalPriceCents: evalPx,
    freshEdgeCents: freshEdge,
    feeCents,
    isMakerApplied,
    fairSideCents,
    driftCents: drift,
  };
}

/**
 * Progressive slippage schedule (in cents) for closing exits.
 * Always tries exact live bid (0¢) or minimal 1¢ first so we don't leave cents on the table.
 */
export function buildExitSlippageSchedule(
  trigger: "TP" | "BE" | "TRAIL" | "SL" | "THETA" | "HARVEST" | "MANUAL",
  spreadCents?: number | null
): number[] {
  const tightSpread = spreadCents != null && Number.isFinite(spreadCents) && spreadCents <= 2;
  if (trigger === "HARVEST") return [0, 1, 2];
  if (trigger === "TP" || trigger === "BE") return [0, 1, 3];
  if (trigger === "THETA") return tightSpread ? [0, 1, 3] : [1, 2, 4];
  if (trigger === "MANUAL") return [0, 2, 6];
  if (trigger === "TRAIL") return tightSpread ? [0, 2, 5] : [1, 3, 6];
  // SL: prioritize quick fill while still avoiding throwing away 3¢ immediately when 1¢ fills
  return tightSpread ? [0, 2, 5] : [1, 3, 6];
}

export type VolatilityTradeRegime = "low" | "normal" | "high" | "extreme";

export interface AdaptiveRoundTradeCapInput {
  configuredMaxTrades: number;
  atrPct: number;
  atrScale?: number;
  minutesLeft: number;
  lastRoundOutcome?: "WIN" | "SL" | null;
  currentTradesInRound?: number;
  todaySeriesTrades?: number;
  maxDailyTradesPerSeries?: number;
  strategyMode?: string;
  configuredCooldownSec?: number;
  dynamicByVolatility?: boolean;
}

export interface AdaptiveRoundTradeCapResult {
  effectiveMaxTrades: number;
  effectiveCooldownSec: number;
  extraMinEdgeCents: number;
  volatilityRegime: VolatilityTradeRegime;
  normalizedAtr: number;
  blockedByRoundSl: boolean;
  blockedByDailyCap: boolean;
}

/**
 * Dynamically adjusts the allowed trade count, re-entry cooldown, and extra edge cushion
 * independently for EACH 15-minute market round based on its live normalized ATR volatility
 * and prior outcome in that exact 15m contract.
 *
 * - Each 15m market ticker (e.g. KXBTC15M-..., KXETH15M-..., KXGOLD15M-...) has its own
 *   independent counter and volatility regime.
 * - After a Stop Loss (SL) in a specific 15m round ticker, re-entry on that same 15m round
 *   is locked to prevent whipsaw revenge trading (next 15m strike resets fresh).
 * - After a profitable exit (TP / TRAIL / BE), active & high-volatility rounds unlock
 *   2 to 4 trades within the 15m window with adaptive cooldowns.
 */
export function computeAdaptiveRoundTradeCap(
  input: AdaptiveRoundTradeCapInput
): AdaptiveRoundTradeCapResult {
  const configuredMax = Math.max(1, Math.min(10, Math.trunc(Number(input.configuredMaxTrades || 1))));
  const baseCooldown = Math.max(0, Math.min(900, Math.trunc(Number(input.configuredCooldownSec ?? 45))));
  const scale = Math.max(0.12, Number(input.atrScale || 1.0));
  const rawAtr = Math.max(0, Number(input.atrPct || 0));
  const normalizedAtr = Number((rawAtr / scale).toFixed(4));
  const currentTrades = Math.max(0, Math.trunc(Number(input.currentTradesInRound || 0)));
  const todayTrades = Math.max(0, Math.trunc(Number(input.todaySeriesTrades || 0)));
  const maxDailySeries = Math.max(0, Math.trunc(Number(input.maxDailyTradesPerSeries || 0)));
  const strat = String(input.strategyMode || "");
  const dynamicEnabled = input.dynamicByVolatility !== false;

  let volatilityRegime: VolatilityTradeRegime = "normal";
  if (normalizedAtr < 0.065) {
    volatilityRegime = "low";
  } else if (normalizedAtr < 0.145) {
    volatilityRegime = "normal";
  } else if (normalizedAtr < 0.34) {
    volatilityRegime = "high";
  } else {
    volatilityRegime = "extreme";
  }

  // Enforce per-market daily trade ceiling to prevent overtrading any single series
  if (maxDailySeries > 0 && todayTrades >= maxDailySeries) {
    return {
      effectiveMaxTrades: 0,
      effectiveCooldownSec: Math.max(baseCooldown, 60),
      extraMinEdgeCents: 0,
      volatilityRegime,
      normalizedAtr,
      blockedByRoundSl: false,
      blockedByDailyCap: true,
    };
  }

  // Never revenge-trade the exact same 15m contract after taking an SL on it
  if (input.lastRoundOutcome === "SL" && currentTrades >= 1) {
    return {
      effectiveMaxTrades: currentTrades,
      effectiveCooldownSec: Math.max(baseCooldown, 60),
      extraMinEdgeCents: 2,
      volatilityRegime,
      normalizedAtr,
      blockedByRoundSl: true,
      blockedByDailyCap: false,
    };
  }

  if (strat === "endgame_safe") {
    return {
      effectiveMaxTrades: 1,
      effectiveCooldownSec: baseCooldown,
      extraMinEdgeCents: 0,
      volatilityRegime,
      normalizedAtr,
      blockedByRoundSl: false,
      blockedByDailyCap: false,
    };
  }

  if (!dynamicEnabled) {
    return {
      effectiveMaxTrades: configuredMax,
      effectiveCooldownSec: baseCooldown,
      extraMinEdgeCents: currentTrades >= 1 ? 1 : 0,
      volatilityRegime,
      normalizedAtr,
      blockedByRoundSl: false,
      blockedByDailyCap: false,
    };
  }

  let volCap: number;
  let effectiveCooldownSec: number;
  let extraMinEdgeCents = 0;

  switch (volatilityRegime) {
    case "low":
      // Dead/flat tape: 1 sniper entry max per 15m round; avoid overtrading noise
      volCap = 1;
      effectiveCooldownSec = Math.max(baseCooldown, 55);
      break;
    case "normal":
      // Standard 15m movement: up to 2 clean trades if Trade #1 hits fast TP
      volCap = Math.min(configuredMax, 2);
      effectiveCooldownSec = Math.min(baseCooldown, 38);
      if (currentTrades >= 1) extraMinEdgeCents = 1;
      break;
    case "high":
      // Active expansion waves: up to 3–4 trades per 15m round with fast re-arm
      volCap = Math.min(configuredMax, 4);
      effectiveCooldownSec = Math.min(baseCooldown, 24);
      if (currentTrades === 1) extraMinEdgeCents = 1;
      else if (currentTrades >= 2) extraMinEdgeCents = 2;
      break;
    case "extreme":
      // Violent spike/news tape: cap at 2 trades with stricter +EV cushion
      volCap = Math.min(configuredMax, 2);
      effectiveCooldownSec = Math.max(Math.min(baseCooldown, 45), 30);
      extraMinEdgeCents = currentTrades >= 1 ? 2 : 1;
      break;
  }

  // Require at least 2.8 minutes left to open a 2nd/3rd trade in the same 15m round
  if (currentTrades >= 1 && Number(input.minutesLeft || 0) < 2.8) {
    volCap = Math.min(volCap, currentTrades);
  }

  return {
    effectiveMaxTrades: Math.max(1, volCap),
    effectiveCooldownSec,
    extraMinEdgeCents,
    volatilityRegime,
    normalizedAtr,
    blockedByRoundSl: false,
    blockedByDailyCap: false,
  };
}
