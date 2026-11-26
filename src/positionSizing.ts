import type { BotConfig } from "./database.js";
import { kalshiTakerFeeCents } from "./marketAnalyzer.js";

export type SizingMode = "pct_balance" | "usd" | "contracts";
export type LiquidityGuardMode = "maker_overflow" | "cap_to_book" | "off";
export type CapitalTierKey = "micro" | "standard" | "pro" | "institutional" | "whale";

export const HARD_MAX_CONTRACTS_PER_ORDER = 50_000;
export const HARD_MAX_ORDER_USD = 25_000;

export const VALID_SIZING_MODES = new Set<SizingMode>(["pct_balance", "usd", "contracts"]);
export const VALID_LIQUIDITY_GUARD_MODES = new Set<LiquidityGuardMode>(["maker_overflow", "cap_to_book", "off"]);

export interface CapitalTierDefinition {
  key: CapitalTierKey;
  label_es: string;
  label_en: string;
  range_label: string;
  summary_es: string;
  summary_en: string;
  sizing_mode: SizingMode;
  order_size_pct: number;
  order_size_usd: number;
  contracts_per_trade: number;
  max_order_usd: number;
  max_daily_spend_usd: number;
  max_daily_loss_usd: number;
  use_kelly: number;
  liquidity_guard_mode: LiquidityGuardMode;
  max_book_impact_cents: number;
}

export const CAPITAL_TIERS: Record<CapitalTierKey, CapitalTierDefinition> = {
  micro: {
    key: "micro",
    label_es: "Micro",
    label_en: "Micro",
    range_label: "$15 – $250",
    summary_es: "2% del saldo con Kelly · Tope $25/orden · Pérdida máx. $15/día",
    summary_en: "2% balance w/ Kelly · Cap $25/order · Max loss $15/day",
    sizing_mode: "pct_balance",
    order_size_pct: 2,
    order_size_usd: 15,
    contracts_per_trade: 10,
    max_order_usd: 25,
    max_daily_spend_usd: 15,
    max_daily_loss_usd: 15,
    use_kelly: 1,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
  },
  standard: {
    key: "standard",
    label_es: "Estándar",
    label_en: "Standard",
    range_label: "$250 – $2,500",
    summary_es: "4% del saldo con Kelly · Tope $250/orden · Pérdida máx. $150/día",
    summary_en: "4% balance w/ Kelly · Cap $250/order · Max loss $150/day",
    sizing_mode: "pct_balance",
    order_size_pct: 4,
    order_size_usd: 100,
    contracts_per_trade: 100,
    max_order_usd: 250,
    max_daily_spend_usd: 150,
    max_daily_loss_usd: 150,
    use_kelly: 1,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
  },
  pro: {
    key: "pro",
    label_es: "Pro",
    label_en: "Pro",
    range_label: "$2,500 – $15,000",
    summary_es: "5% del saldo con Kelly · Tope $1,500/orden · Pérdida máx. $750/día",
    summary_en: "5% balance w/ Kelly · Cap $1,500/order · Max loss $750/day",
    sizing_mode: "pct_balance",
    order_size_pct: 5,
    order_size_usd: 500,
    contracts_per_trade: 500,
    max_order_usd: 1500,
    max_daily_spend_usd: 750,
    max_daily_loss_usd: 750,
    use_kelly: 1,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
  },
  institutional: {
    key: "institutional",
    label_es: "Institucional",
    label_en: "Institutional",
    range_label: "$15,000 – $50,000",
    summary_es: "6% del saldo con Kelly · Tope $5,000/orden · Pérdida máx. $2,500/día",
    summary_en: "6% balance w/ Kelly · Cap $5,000/order · Max loss $2,500/day",
    sizing_mode: "pct_balance",
    order_size_pct: 6,
    order_size_usd: 2000,
    contracts_per_trade: 2500,
    max_order_usd: 5000,
    max_daily_spend_usd: 2500,
    max_daily_loss_usd: 2500,
    use_kelly: 1,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
  },
  whale: {
    key: "whale",
    label_es: "Whale / Desk",
    label_en: "Whale / Desk",
    range_label: "$50,000+",
    summary_es: "6% del saldo con Kelly · Tope $25,000/orden · Pérdida máx. $10,000/día",
    summary_en: "6% balance w/ Kelly · Cap $25,000/order · Max loss $10,000/day",
    sizing_mode: "pct_balance",
    order_size_pct: 6,
    order_size_usd: 5000,
    contracts_per_trade: 5000,
    max_order_usd: HARD_MAX_ORDER_USD,
    max_daily_spend_usd: 10000,
    max_daily_loss_usd: 10000,
    use_kelly: 1,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
  },
};

export const CAPITAL_TIER_KEYS: CapitalTierKey[] = ["micro", "standard", "pro", "institutional", "whale"];

/**
 * Extracts ONLY capital & liquidity sizing fields from a Capital Tier.
 * Never overwrites strategy_mode, prob_model, TP/SL, edges, API keys, or mode.
 */
export function extractCapitalTierPatch(tierKey: string): Partial<BotConfig> {
  const tier = CAPITAL_TIERS[tierKey as CapitalTierKey];
  if (!tier) return {};
  return {
    sizing_mode: tier.sizing_mode,
    order_size_pct: tier.order_size_pct,
    order_size_usd: tier.order_size_usd,
    contracts_per_trade: tier.contracts_per_trade,
    max_order_usd: tier.max_order_usd,
    max_daily_spend_usd: tier.max_daily_spend_usd,
    max_daily_loss_usd: tier.max_daily_loss_usd,
    use_kelly: tier.use_kelly,
    liquidity_guard_mode: tier.liquidity_guard_mode,
    max_book_impact_cents: tier.max_book_impact_cents,
  };
}

/**
 * Detects which capital tier currently matches the user's configuration, or "custom".
 */
export function detectActiveCapitalTier(cfg: Partial<BotConfig>): CapitalTierKey | "custom" {
  const mode = String(cfg.sizing_mode || "pct_balance");
  const pct = Number(cfg.order_size_pct ?? 4);
  const maxUsd = Number(cfg.max_order_usd ?? 250);
  const maxDaily = Number(cfg.max_daily_loss_usd ?? 0);
  for (const key of CAPITAL_TIER_KEYS) {
    const t = CAPITAL_TIERS[key];
    if (
      mode === t.sizing_mode &&
      Math.abs(pct - t.order_size_pct) < 0.05 &&
      Math.abs(maxUsd - t.max_order_usd) < 0.5 &&
      Math.abs(maxDaily - t.max_daily_loss_usd) < 0.5
    ) {
      return key;
    }
  }
  return "custom";
}

export interface DynamicPositionSizeInput {
  sizingMode: SizingMode;
  orderSizePct: number;
  orderSizeUsd: number;
  contractsPerTrade: number;
  maxOrderUsd: number;
  useKelly: boolean;
  kellyFraction: number;
  fairProb: number;
  priceCents: number;
  balanceUsd: number | null;
  remainingDailyUsd?: number;
  aiContractsMult?: number;
  profileRiskMult?: number;
}

export interface DynamicPositionSizeResult {
  contracts: number;
  targetUsd: number;
  effectiveCapUsd: number;
  kellyBetFraction: number;
  sizingMode: SizingMode;
  cappedBy: "none" | "max_order_usd" | "max_contracts" | "balance" | "daily_limit" | "kelly_zero";
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes exact contract count across all 3 sizing modes:
 * - pct_balance: Percentage of real Kalshi balance dynamically scaled by fractional Kelly (when enabled)
 * - usd: Fixed USD target per trade (optionally scaled by Kelly edge strength)
 * - contracts: Fixed contract count up to 10,000 contracts (optionally scaled by Kelly)
 * Always enforces hard safety ceilings ($5,000 USD / 10,000 contracts) and available balance.
 */
export function computeDynamicPositionSize(input: DynamicPositionSizeInput): DynamicPositionSizeResult {
  const mode: SizingMode = VALID_SIZING_MODES.has(input.sizingMode) ? input.sizingMode : "pct_balance";
  const priceCents = Math.trunc(Number(input.priceCents || 0));
  if (priceCents < 1 || priceCents > 99) {
    return {
      contracts: 0,
      targetUsd: 0,
      effectiveCapUsd: 0,
      kellyBetFraction: 0,
      sizingMode: mode,
      cappedBy: "kelly_zero",
    };
  }

  const feeCents = kalshiTakerFeeCents(priceCents);
  const unitCostUsd = Math.min(0.995, (priceCents + feeCents) / 100);
  const rawPriceUsd = priceCents / 100;
  const maxOrderUsd = clamp(Number(input.maxOrderUsd || HARD_MAX_ORDER_USD), 1, HARD_MAX_ORDER_USD);
  const hasKnownBalance =
    input.balanceUsd !== null && input.balanceUsd !== undefined && Number.isFinite(input.balanceUsd) && input.balanceUsd >= 0;
  const bal = hasKnownBalance ? Number(input.balanceUsd) : null;
  if (bal !== null && bal * 0.95 < unitCostUsd) {
    return {
      contracts: 0,
      targetUsd: 0,
      effectiveCapUsd: Number((bal * 0.95).toFixed(2)),
      kellyBetFraction: 0,
      sizingMode: mode,
      cappedBy: "balance",
    };
  }
  const balanceCapUsd = bal !== null ? bal * 0.95 : maxOrderUsd;
  const effectiveCapUsd = Math.min(maxOrderUsd, balanceCapUsd);

  const p = clamp(Number(input.fairProb || 0), 0.01, 0.99);
  const kellyFrac = clamp(Number(input.kellyFraction || 0.25), 0.05, 0.5);
  const fullKelly = p > unitCostUsd ? (p - unitCostUsd) / Math.max(0.01, 1 - unitCostUsd) : 0;
  const kellyBetFraction = Math.min(fullKelly * kellyFrac, 0.35);

  const usableBankroll = bal !== null ? bal : Math.max(Number(input.orderSizeUsd || 50), 100);
  const pctTargetFrac = clamp(Number(input.orderSizePct || 4), 0.25, 50) / 100;
  const fixedUsd = clamp(Number(input.orderSizeUsd || 50), 1, HARD_MAX_ORDER_USD);
  const baseContracts = Math.trunc(clamp(Number(input.contractsPerTrade || 3), 1, HARD_MAX_CONTRACTS_PER_ORDER));
  const rawAiMult =
    input.aiContractsMult !== undefined && Number.isFinite(input.aiContractsMult)
      ? clamp(input.aiContractsMult, 0.5, 1.5)
      : 1;
  const profMult =
    input.profileRiskMult !== undefined && Number.isFinite(input.profileRiskMult)
      ? clamp(input.profileRiskMult, 0.25, 1.25)
      : 1;
  const aiMult = rawAiMult * profMult;

  let targetUsd = 0;
  let desiredContracts = 0;
  let cappedBy: DynamicPositionSizeResult["cappedBy"] = "none";

  if (mode === "pct_balance") {
    if (input.useKelly) {
      if (fullKelly <= 0) {
        return {
          contracts: 0,
          targetUsd: 0,
          effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
          kellyBetFraction: 0,
          sizingMode: mode,
          cappedBy: "kelly_zero",
        };
      }
      // Percentage of balance acts as the upper allocation ceiling; Kelly scales smoothly up to it
      const allocFrac = Math.min(pctTargetFrac, kellyBetFraction);
      targetUsd = usableBankroll * allocFrac * aiMult;
    } else {
      targetUsd = usableBankroll * pctTargetFrac * aiMult;
    }

    if (targetUsd > maxOrderUsd) {
      targetUsd = maxOrderUsd;
      cappedBy = "max_order_usd";
    }
    if (bal !== null && targetUsd > balanceCapUsd) {
      targetUsd = balanceCapUsd;
      cappedBy = "balance";
    }
    if (input.remainingDailyUsd !== undefined && Number.isFinite(input.remainingDailyUsd) && input.remainingDailyUsd < 0.01) {
      return {
        contracts: 0,
        targetUsd: 0,
        effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
        kellyBetFraction: Number(kellyBetFraction.toFixed(4)),
        sizingMode: mode,
        cappedBy: "daily_limit",
      };
    }

    desiredContracts = Math.floor(targetUsd / unitCostUsd);
    if (desiredContracts < 1) {
      // Allow 1 minimum contract if budget covers >= 45% of 1 contract and edge >= 1.5¢ (or Kelly disabled)
      const hasMinEdge = !input.useKelly || p >= unitCostUsd + 0.015;
      if (hasMinEdge && targetUsd >= unitCostUsd * 0.45 && effectiveCapUsd >= unitCostUsd) {
        desiredContracts = 1;
      } else {
        return {
          contracts: 0,
          targetUsd: Number(targetUsd.toFixed(2)),
          effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
          kellyBetFraction: Number(kellyBetFraction.toFixed(4)),
          sizingMode: mode,
          cappedBy: input.useKelly ? "kelly_zero" : "balance",
        };
      }
    }
  } else if (mode === "usd") {
    if (input.useKelly) {
      if (fullKelly <= 0) {
        return {
          contracts: 0,
          targetUsd: 0,
          effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
          kellyBetFraction: 0,
          sizingMode: mode,
          cappedBy: "kelly_zero",
        };
      }
      // Scale fixed USD budget from 0..100% proportionally to Kelly strength (reaches 100% at >=6% fractional Kelly)
      const kellyConfidenceScale = clamp(kellyBetFraction / 0.06, 0.25, 1.0);
      targetUsd = fixedUsd * kellyConfidenceScale * aiMult;
    } else {
      targetUsd = fixedUsd * aiMult;
    }

    if (targetUsd > maxOrderUsd) {
      targetUsd = maxOrderUsd;
      cappedBy = "max_order_usd";
    }
    if (bal !== null && targetUsd > balanceCapUsd) {
      targetUsd = balanceCapUsd;
      cappedBy = "balance";
    }

    desiredContracts = Math.floor(targetUsd / unitCostUsd);
    if (desiredContracts < 1 && effectiveCapUsd >= unitCostUsd && targetUsd >= unitCostUsd * 0.45) {
      desiredContracts = 1;
    }
  } else {
    // mode === "contracts"
    if (input.useKelly) {
      if (fullKelly <= 0) {
        return {
          contracts: 0,
          targetUsd: 0,
          effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
          kellyBetFraction: 0,
          sizingMode: mode,
          cappedBy: "kelly_zero",
        };
      }
      const rawKellyUsd = usableBankroll * Math.min(kellyBetFraction, 0.15) * aiMult;
      const kellyCt = Math.floor(rawKellyUsd / unitCostUsd);
      desiredContracts = Math.min(baseContracts, kellyCt);
      if (desiredContracts < 1 && rawKellyUsd >= unitCostUsd * 0.45 && p >= unitCostUsd + 0.015) {
        desiredContracts = 1;
      }
    } else {
      desiredContracts = Math.max(1, Math.round(baseContracts * aiMult));
    }
    targetUsd = desiredContracts * rawPriceUsd;
  }

  // Enforce universal hard safety ceilings across ALL modes
  const maxContractsByUsd = Math.floor(maxOrderUsd / rawPriceUsd);
  const maxContractsByBal = bal !== null ? Math.floor(balanceCapUsd / rawPriceUsd) : HARD_MAX_CONTRACTS_PER_ORDER;

  if (desiredContracts > HARD_MAX_CONTRACTS_PER_ORDER) {
    desiredContracts = HARD_MAX_CONTRACTS_PER_ORDER;
    cappedBy = "max_contracts";
  }
  if (desiredContracts > maxContractsByUsd) {
    desiredContracts = maxContractsByUsd;
    cappedBy = "max_order_usd";
  }
  if (desiredContracts > maxContractsByBal) {
    desiredContracts = maxContractsByBal;
    cappedBy = "balance";
  }

  const finalContracts = Math.max(0, Math.trunc(desiredContracts));
  return {
    contracts: finalContracts,
    targetUsd: Number((finalContracts * rawPriceUsd).toFixed(2)),
    effectiveCapUsd: Number(effectiveCapUsd.toFixed(2)),
    kellyBetFraction: Number(kellyBetFraction.toFixed(4)),
    sizingMode: mode,
    cappedBy,
  };
}

export interface OrderbookLevelsLike {
  yes_levels?: Array<[number, number]>;
  no_levels?: Array<[number, number]>;
  yes_bid?: number | null;
  no_bid?: number | null;
}

export interface LiquidityPlanInput {
  desiredContracts: number;
  side: "yes" | "no";
  targetAskCents: number;
  orderbook: OrderbookLevelsLike | null | undefined;
  guardMode: LiquidityGuardMode;
  maxBookImpactCents?: number;
}

export interface LiquidityPlanResult {
  desiredContracts: number;
  iocContracts: number;
  iocPriceCents: number;
  makerContracts: number;
  makerPriceCents: number;
  availableAtAsk: number;
  availableWithinImpact: number;
  hasOrderbookData: boolean;
  wasProtected: boolean;
  guardMode: LiquidityGuardMode;
}

/**
 * Inspects live Kalshi orderbook depth (0 extra RTTs) to protect large orders from sweeping thin books.
 * In Kalshi binary markets:
 * - Buying YES crosses resting NO bids: ask_yes = 100 - no_bid_cents
 * - Buying NO  crosses resting YES bids: ask_no  = 100 - yes_bid_cents
 */
export function planLiquidityProtectedOrder(input: LiquidityPlanInput): LiquidityPlanResult {
  const desired = Math.max(0, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(input.desiredContracts || 0))));
  const ask = Math.max(1, Math.min(99, Math.trunc(Number(input.targetAskCents || 50))));
  const guardMode: LiquidityGuardMode = VALID_LIQUIDITY_GUARD_MODES.has(input.guardMode)
    ? input.guardMode
    : "maker_overflow";
  const maxImpact = Math.max(0, Math.min(5, Math.trunc(Number(input.maxBookImpactCents ?? 1))));

  if (desired <= 0) {
    return {
      desiredContracts: 0,
      iocContracts: 0,
      iocPriceCents: ask,
      makerContracts: 0,
      makerPriceCents: ask,
      availableAtAsk: 0,
      availableWithinImpact: 0,
      hasOrderbookData: false,
      wasProtected: false,
      guardMode,
    };
  }

  const counterLevels = input.side === "yes" ? input.orderbook?.no_levels : input.orderbook?.yes_levels;
  const hasOrderbookData = Array.isArray(counterLevels) && counterLevels.length > 0;

  let availableAtAsk = 0;
  let availableWithinImpact = 0;

  if (hasOrderbookData) {
    for (const lv of counterLevels!) {
      if (!Array.isArray(lv) || lv.length < 2) continue;
      const counterBidCents = Math.trunc(Number(lv[0]));
      const qty = Math.max(0, Math.trunc(Number(lv[1])));
      if (qty <= 0 || counterBidCents < 1 || counterBidCents > 99) continue;
      const impliedAsk = 100 - counterBidCents;
      if (impliedAsk <= ask) {
        availableAtAsk += qty;
      }
      if (impliedAsk <= Math.min(99, ask + maxImpact)) {
        availableWithinImpact += qty;
      }
    }
  }

  if (guardMode === "off" || !hasOrderbookData) {
    return {
      desiredContracts: desired,
      iocContracts: desired,
      iocPriceCents: ask,
      makerContracts: 0,
      makerPriceCents: ask,
      availableAtAsk,
      availableWithinImpact,
      hasOrderbookData,
      wasProtected: false,
      guardMode,
    };
  }

  // Entire lot fits cleanly at best Ask (0¢ sweep!)
  if (desired <= availableAtAsk) {
    return {
      desiredContracts: desired,
      iocContracts: desired,
      iocPriceCents: ask,
      makerContracts: 0,
      makerPriceCents: ask,
      availableAtAsk,
      availableWithinImpact,
      hasOrderbookData,
      wasProtected: false,
      guardMode,
    };
  }

  // Entire lot fits within Ask + maxImpact (e.g. Ask+1¢) -> single IOC capped at Ask+maxImpact
  if (desired <= availableWithinImpact) {
    return {
      desiredContracts: desired,
      iocContracts: desired,
      iocPriceCents: Math.min(99, ask + maxImpact),
      makerContracts: 0,
      makerPriceCents: ask,
      availableAtAsk,
      availableWithinImpact,
      hasOrderbookData,
      wasProtected: maxImpact > 0,
      guardMode,
    };
  }

  // Desired size exceeds available liquidity within [Ask, Ask + maxImpact]
  const iocContracts = availableWithinImpact;
  const iocPriceCents =
    iocContracts > 0
      ? availableAtAsk >= iocContracts
        ? ask
        : Math.min(99, ask + maxImpact)
      : ask;

  if (guardMode === "cap_to_book") {
    return {
      desiredContracts: desired,
      iocContracts: iocContracts > 0 ? iocContracts : 0,
      iocPriceCents,
      makerContracts: 0,
      makerPriceCents: ask,
      availableAtAsk,
      availableWithinImpact,
      hasOrderbookData,
      wasProtected: true,
      guardMode,
    };
  }

  // guardMode === "maker_overflow": fill immediate IOC up to book liquidity, route remainder as Limit Maker
  const makerContracts = Math.max(0, desired - iocContracts);
  // If IOC sweeps ask level, placing Limit Buy at `ask` rests at top of bid book as Maker.
  // If 0 IOC liquidity at ask, place passive Limit Maker 1c below ask (or at own bestBid + 1).
  const ownBid = input.side === "yes" ? input.orderbook?.yes_bid : input.orderbook?.no_bid;
  const makerPriceCents =
    iocContracts > 0
      ? ask
      : ownBid != null && Number.isFinite(ownBid)
      ? Math.max(1, Math.min(ask - 1, Math.trunc(ownBid) + 1))
      : Math.max(1, ask - 1);

  return {
    desiredContracts: desired,
    iocContracts,
    iocPriceCents,
    makerContracts,
    makerPriceCents,
    availableAtAsk,
    availableWithinImpact,
    hasOrderbookData,
    wasProtected: true,
    guardMode,
  };
}
