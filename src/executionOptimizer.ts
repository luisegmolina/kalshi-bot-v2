import { kalshiTakerFeeCents } from "./marketAnalyzer.js";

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
}

export interface FreshEntryCheckResult {
  allowed: boolean;
  execAsk: number;
  freshEdgeCents: number;
  driftCents: number;
  reason?: string;
}

/**
 * Re-validates the fresh live Kalshi orderbook right before sending a BUY IOC order.
 * Prevents overpaying when price moved up while indicators/AI ran, AND blocks falling-knife
 * entries when price crashes sharply (> maxDropCents) during AI latency, invalidating the stale thesis.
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
  } = input;
  const maxDrift = Math.max(0, Math.trunc(input.maxDriftCents ?? 1));
  const maxDrop = Math.max(0, Math.trunc(input.maxDropCents ?? 5));

  if (liveAsk === null || !Number.isFinite(liveAsk) || liveAsk < 1 || liveAsk > 99) {
    return {
      allowed: false,
      execAsk: plannedAsk,
      freshEdgeCents: 0,
      driftCents: 0,
      reason: "Sin liquidez Ask en la verificación previa a la orden.",
    };
  }
  const ask = Math.trunc(liveAsk);
  const drift = ask - Math.trunc(plannedAsk);
  if (drift > maxDrift) {
    return {
      allowed: false,
      execAsk: ask,
      freshEdgeCents: Number((fairSideCents - ask - kalshiTakerFeeCents(ask)).toFixed(1)),
      driftCents: drift,
      reason: `Precio se encareció +${drift}¢ (${plannedAsk}¢ → ${ask}¢) durante análisis; entrada cancelada para no pagar de más.`,
    };
  }
  if (maxDrop > 0 && drift < -maxDrop) {
    return {
      allowed: false,
      execAsk: ask,
      freshEdgeCents: Number((fairSideCents - ask - kalshiTakerFeeCents(ask)).toFixed(1)),
      driftCents: drift,
      reason: `Precio se desplomó ${drift}¢ (${plannedAsk}¢ → ${ask}¢) durante análisis IA; entrada cancelada para evitar cuchillo cayendo (tesis invalidada).`,
    };
  }
  if (ask < minPriceCents || ask > maxPriceCents) {
    return {
      allowed: false,
      execAsk: ask,
      freshEdgeCents: Number((fairSideCents - ask - kalshiTakerFeeCents(ask)).toFixed(1)),
      driftCents: drift,
      reason: `Ask fresco (${ask}¢) fuera del rango configurado (${minPriceCents}–${maxPriceCents}¢).`,
    };
  }
  if (liveBid !== null && Number.isFinite(liveBid)) {
    const spread = ask - Math.trunc(liveBid);
    if (spread < 0 || spread > maxSpreadCents) {
      return {
        allowed: false,
        execAsk: ask,
        freshEdgeCents: Number((fairSideCents - ask - kalshiTakerFeeCents(ask)).toFixed(1)),
        driftCents: drift,
        reason: `Spread fresco (${spread}¢) excede máximo (${maxSpreadCents}¢).`,
      };
    }
  }
  const freshEdge = Number((fairSideCents - ask - kalshiTakerFeeCents(ask)).toFixed(1));
  if (Number.isFinite(fairSideCents) && fairSideCents > 0 && freshEdge < minEdgeCents) {
    return {
      allowed: false,
      execAsk: ask,
      freshEdgeCents: freshEdge,
      driftCents: drift,
      reason: `Edge fresco (+${freshEdge.toFixed(1)}¢ @ ${ask}¢) cayó debajo del mínimo (+${minEdgeCents}¢).`,
    };
  }
  return {
    allowed: true,
    execAsk: ask,
    freshEdgeCents: freshEdge,
    driftCents: drift,
  };
}

/**
 * Progressive slippage schedule (in cents) for closing exits.
 * Always tries exact live bid (0¢) or minimal 1¢ first so we don't leave cents on the table.
 */
export function buildExitSlippageSchedule(
  trigger: "TP" | "BE" | "TRAIL" | "SL" | "MANUAL",
  spreadCents?: number | null
): number[] {
  const tightSpread = spreadCents != null && Number.isFinite(spreadCents) && spreadCents <= 2;
  if (trigger === "TP" || trigger === "BE") return [0, 1, 3];
  if (trigger === "MANUAL") return [0, 2, 6];
  if (trigger === "TRAIL") return tightSpread ? [0, 2, 5] : [1, 3, 6];
  // SL: prioritize quick fill while still avoiding throwing away 3¢ immediately when 1¢ fills
  return tightSpread ? [0, 2, 5] : [1, 3, 6];
}
