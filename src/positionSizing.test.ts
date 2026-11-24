import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CAPITAL_TIERS,
  CAPITAL_TIER_KEYS,
  HARD_MAX_CONTRACTS_PER_ORDER,
  HARD_MAX_ORDER_USD,
  computeDynamicPositionSize,
  detectActiveCapitalTier,
  extractCapitalTierPatch,
  planLiquidityProtectedOrder,
} from "./positionSizing.js";
import { extractAdaptivePresetPatch } from "./autoProfileSelector.js";
import { PRESETS_CFG } from "./presets.js";
import { validateBotConfigInput, type ConfigValidationInput } from "./configValidation.js";

function makeBaseValidationInput(overrides: Partial<ConfigValidationInput> = {}): ConfigValidationInput {
  return {
    series_ticker: "KXBTC15M",
    strategy_mode: "pro_context",
    min_price_cents: 25,
    max_price_cents: 75,
    min_minutes_left: 2.0,
    max_minutes_left: 13.5,
    contracts_per_trade: 250,
    poll_interval_sec: 2,
    max_daily_spend_usd: 500,
    max_trades_per_market: 3,
    kelly_fraction: 0.25,
    rsi_oversold: 30,
    rsi_overbought: 70,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 12,
    sl_cents: 10,
    min_edge_cents: 5,
    max_spread_cents: 5,
    min_atr_pct: 0.04,
    max_atr_pct: 0.8,
    maker_timeout_sec: 10,
    reentry_cooldown_sec: 45,
    max_daily_loss_usd: 500,
    max_daily_profit_usd: 1000,
    ai_min_confidence: 68,
    sizing_mode: "pct_balance",
    order_size_pct: 4,
    order_size_usd: 100,
    max_order_usd: 5000,
    liquidity_guard_mode: "maker_overflow",
    max_book_impact_cents: 1,
    ...overrides,
  };
}

describe("computeDynamicPositionSize", () => {
  it("scales pct_balance + Kelly proportionally across $100, $10,000, and $100,000 accounts", () => {
    const small = computeDynamicPositionSize({
      sizingMode: "pct_balance",
      orderSizePct: 5,
      orderSizeUsd: 100,
      contractsPerTrade: 3, // Legacy field must NOT clamp pct_balance mode
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: true,
      kellyFraction: 0.25,
      fairProb: 0.65,
      priceCents: 50,
      balanceUsd: 100,
    });

    const medium = computeDynamicPositionSize({
      sizingMode: "pct_balance",
      orderSizePct: 5,
      orderSizeUsd: 100,
      contractsPerTrade: 3,
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: true,
      kellyFraction: 0.25,
      fairProb: 0.65,
      priceCents: 50,
      balanceUsd: 10_000,
    });

    const large = computeDynamicPositionSize({
      sizingMode: "pct_balance",
      orderSizePct: 10,
      orderSizeUsd: 100,
      contractsPerTrade: 3,
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: true,
      kellyFraction: 0.5,
      fairProb: 0.72,
      priceCents: 50,
      balanceUsd: 500_000,
    });

    assert.ok(small.contracts >= 5 && small.contracts <= 15, `Expected small ~9 ct, got ${small.contracts}`);
    assert.ok(medium.contracts > 500 && medium.contracts < 1200, `Expected medium > 500 ct (past old 100 cap), got ${medium.contracts}`);
    // On $500k account with 10% target ($50k) and $25k hard cap at 50c -> capped at $25,000 / $0.50 = 50,000 contracts max
    assert.ok(large.targetUsd <= HARD_MAX_ORDER_USD, `targetUsd ${large.targetUsd} must be <= $25,000`);
    assert.ok(large.contracts <= HARD_MAX_CONTRACTS_PER_ORDER, `contracts ${large.contracts} must be <= 50,000`);
    assert.equal(large.cappedBy, "max_order_usd");
  });

  it("enforces hard 50,000 contract ceiling even at cheap prices ($25,000 at 20c = 125,000 raw -> clamped to 50,000)", () => {
    const res = computeDynamicPositionSize({
      sizingMode: "pct_balance",
      orderSizePct: 25,
      orderSizeUsd: 25000,
      contractsPerTrade: 50000,
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.45,
      priceCents: 20,
      balanceUsd: 200_000,
    });

    assert.equal(res.contracts, HARD_MAX_CONTRACTS_PER_ORDER);
    assert.equal(res.cappedBy, "max_contracts");
    assert.ok(res.targetUsd <= HARD_MAX_ORDER_USD);
  });

  it("scales USD allocation proportionally by profileRiskMult (0.5x Defensivo / 0.7x Conservador) on large accounts", () => {
    const full = computeDynamicPositionSize({
      sizingMode: "usd",
      orderSizePct: 5,
      orderSizeUsd: 2000,
      contractsPerTrade: 3,
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.65,
      priceCents: 50,
      balanceUsd: 50_000,
      profileRiskMult: 1.0,
    });
    const defensive = computeDynamicPositionSize({
      sizingMode: "usd",
      orderSizePct: 5,
      orderSizeUsd: 2000,
      contractsPerTrade: 3,
      maxOrderUsd: HARD_MAX_ORDER_USD,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.65,
      priceCents: 50,
      balanceUsd: 50_000,
      profileRiskMult: 0.5,
    });
    assert.ok(full.contracts > 3500);
    assert.equal(defensive.contracts, Math.floor(full.contracts / 2));
  });

  it("returns 0 contracts in pct_balance + Kelly when edge <= 0 after Kalshi taker fees", () => {
    const res = computeDynamicPositionSize({
      sizingMode: "pct_balance",
      orderSizePct: 5,
      orderSizeUsd: 500,
      contractsPerTrade: 50,
      maxOrderUsd: 5000,
      useKelly: true,
      kellyFraction: 0.25,
      fairProb: 0.505, // Below 50c + ~1.75c taker fee
      priceCents: 50,
      balanceUsd: 10_000,
    });

    assert.equal(res.contracts, 0);
    assert.equal(res.cappedBy, "kelly_zero");
  });

  it("converts fixed USD dynamically by contract price (more contracts at 25c than at 75c)", () => {
    const cheap = computeDynamicPositionSize({
      sizingMode: "usd",
      orderSizePct: 4,
      orderSizeUsd: 500,
      contractsPerTrade: 3,
      maxOrderUsd: 5000,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.40,
      priceCents: 25,
      balanceUsd: 20_000,
    });

    const expensive = computeDynamicPositionSize({
      sizingMode: "usd",
      orderSizePct: 4,
      orderSizeUsd: 500,
      contractsPerTrade: 3,
      maxOrderUsd: 5000,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.85,
      priceCents: 75,
      balanceUsd: 20_000,
    });

    assert.ok(cheap.contracts > expensive.contracts * 2.5);
    assert.ok(cheap.contracts > 1500, `Expected ~1850+ ct for $500 at 25c, got ${cheap.contracts}`);
    assert.ok(expensive.contracts > 600 && expensive.contracts < 700, `Expected ~650 ct for $500 at 75c, got ${expensive.contracts}`);
  });

  it("allows up to 10,000 contracts in fixed contracts mode while honoring maxOrderUsd and balance*0.95", () => {
    const allowed = computeDynamicPositionSize({
      sizingMode: "contracts",
      orderSizePct: 4,
      orderSizeUsd: 100,
      contractsPerTrade: 5000,
      maxOrderUsd: 5000,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.60,
      priceCents: 50,
      balanceUsd: 25_000,
    });
    assert.equal(allowed.contracts, 5000);
    assert.equal(allowed.targetUsd, 2500);

    const usdCapped = computeDynamicPositionSize({
      sizingMode: "contracts",
      orderSizePct: 4,
      orderSizeUsd: 100,
      contractsPerTrade: 8000,
      maxOrderUsd: 1000,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.60,
      priceCents: 50,
      balanceUsd: 25_000,
    });
    assert.equal(usdCapped.contracts, 2000);
    assert.equal(usdCapped.cappedBy, "max_order_usd");

    const balCapped = computeDynamicPositionSize({
      sizingMode: "contracts",
      orderSizePct: 4,
      orderSizeUsd: 100,
      contractsPerTrade: 5000,
      maxOrderUsd: 5000,
      useKelly: false,
      kellyFraction: 0.25,
      fairProb: 0.60,
      priceCents: 50,
      balanceUsd: 1000, // 95% = $950 -> max 1,900 ct at 50c
    });
    assert.equal(balCapped.contracts, 1900);
    assert.equal(balCapped.cappedBy, "balance");
  });
});

describe("planLiquidityProtectedOrder", () => {
  // Buying YES at 55c crosses NO bids at 45c (100 - 45 = 55c) and 44c (100 - 44 = 56c)
  const sampleOb = {
    yes_bid: 53,
    no_bid: 45,
    no_levels: [
      [45, 120] as [number, number], // implied YES ask = 55c, qty 120
      [44, 180] as [number, number], // implied YES ask = 56c, qty 180
      [42, 500] as [number, number], // implied YES ask = 58c, outside +1c impact
    ],
    yes_levels: [
      [53, 80] as [number, number], // implied NO ask = 47c, qty 80
      [52, 120] as [number, number], // implied NO ask = 48c, qty 120
    ],
  };

  it("sends 1 clean IOC at Ask when order fits inside top-of-book depth", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 100,
      side: "yes",
      targetAskCents: 55,
      orderbook: sampleOb,
      guardMode: "maker_overflow",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.iocContracts, 100);
    assert.equal(plan.iocPriceCents, 55);
    assert.equal(plan.makerContracts, 0);
    assert.equal(plan.wasProtected, false);
    assert.equal(plan.availableAtAsk, 120);
    assert.equal(plan.availableWithinImpact, 300);
  });

  it("sends 1 IOC at Ask+1c when order fits within maxBookImpactCents", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 250,
      side: "yes",
      targetAskCents: 55,
      orderbook: sampleOb,
      guardMode: "maker_overflow",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.iocContracts, 250);
    assert.equal(plan.iocPriceCents, 56);
    assert.equal(plan.makerContracts, 0);
    assert.equal(plan.wasProtected, true);
  });

  it("splits large BUY YES orders into IOC + Limit Maker in maker_overflow mode", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 1000,
      side: "yes",
      targetAskCents: 55,
      orderbook: sampleOb,
      guardMode: "maker_overflow",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.iocContracts, 300);
    assert.equal(plan.iocPriceCents, 56);
    assert.equal(plan.makerContracts, 700);
    assert.equal(plan.makerPriceCents, 55);
    assert.equal(plan.wasProtected, true);
  });

  it("splits large BUY NO orders reading inverted yes_levels accurately", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 500,
      side: "no",
      targetAskCents: 47,
      orderbook: sampleOb,
      guardMode: "maker_overflow",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.availableAtAsk, 80);
    assert.equal(plan.availableWithinImpact, 200);
    assert.equal(plan.iocContracts, 200);
    assert.equal(plan.iocPriceCents, 48);
    assert.equal(plan.makerContracts, 300);
    assert.equal(plan.makerPriceCents, 47);
    assert.equal(plan.wasProtected, true);
  });

  it("caps IOC to available liquidity with 0 maker overflow in cap_to_book mode", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 1000,
      side: "yes",
      targetAskCents: 55,
      orderbook: sampleOb,
      guardMode: "cap_to_book",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.iocContracts, 300);
    assert.equal(plan.makerContracts, 0);
    assert.equal(plan.wasProtected, true);
  });

  it("sends full desired contracts unmodified when guardMode is off", () => {
    const plan = planLiquidityProtectedOrder({
      desiredContracts: 1000,
      side: "yes",
      targetAskCents: 55,
      orderbook: sampleOb,
      guardMode: "off",
      maxBookImpactCents: 1,
    });

    assert.equal(plan.iocContracts, 1000);
    assert.equal(plan.iocPriceCents, 55);
    assert.equal(plan.makerContracts, 0);
    assert.equal(plan.wasProtected, false);
  });
});

describe("Capital Tiers & Strategy Preset Decoupling", () => {
  const CAPITAL_PROTECTED_KEYS = [
    "sizing_mode",
    "order_size_pct",
    "order_size_usd",
    "max_order_usd",
    "contracts_per_trade",
    "max_daily_spend_usd",
    "max_daily_loss_usd",
    "max_daily_profit_usd",
    "liquidity_guard_mode",
    "max_book_impact_cents",
  ] as const;

  it("extractAdaptivePresetPatch NEVER includes capital sizing or daily limit fields for any preset", () => {
    for (const presetKey of Object.keys(PRESETS_CFG)) {
      const patch = extractAdaptivePresetPatch(presetKey);
      for (const capKey of CAPITAL_PROTECTED_KEYS) {
        assert.equal(
          (patch as Record<string, unknown>)[capKey],
          undefined,
          `Preset "${presetKey}" must NOT overwrite capital field "${capKey}"`
        );
      }
    }
  });

  it("extractCapitalTierPatch extracts only capital fields and detects every built-in tier accurately", () => {
    for (const tierKey of CAPITAL_TIER_KEYS) {
      const patch = extractCapitalTierPatch(tierKey);
      assert.equal(patch.sizing_mode, CAPITAL_TIERS[tierKey].sizing_mode);
      assert.equal(patch.max_order_usd, CAPITAL_TIERS[tierKey].max_order_usd);
      assert.equal((patch as Record<string, unknown>).strategy_mode, undefined);
      assert.equal((patch as Record<string, unknown>).prob_model, undefined);
      assert.equal(detectActiveCapitalTier(patch), tierKey);
    }

    assert.equal(
      detectActiveCapitalTier({
        sizing_mode: "usd",
        order_size_pct: 7,
        max_order_usd: 1234,
        max_daily_loss_usd: 333,
      }),
      "custom"
    );
  });
});

describe("validateBotConfigInput high-capital limits", () => {
  it("accepts up to 25,000 contracts and $25,000 max_order_usd with valid sizing & liquidity guard modes", () => {
    assert.equal(
      validateBotConfigInput(
        makeBaseValidationInput({
          contracts_per_trade: HARD_MAX_CONTRACTS_PER_ORDER,
          order_size_usd: HARD_MAX_ORDER_USD,
          max_order_usd: HARD_MAX_ORDER_USD,
          sizing_mode: "pct_balance",
          liquidity_guard_mode: "maker_overflow",
          max_book_impact_cents: 2,
        })
      ),
      null
    );
  });

  it("rejects contracts > 25,000, max_order_usd > $25,000, or invalid sizing/guard modes", () => {
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ contracts_per_trade: HARD_MAX_CONTRACTS_PER_ORDER + 1 })) !== null);
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ max_order_usd: HARD_MAX_ORDER_USD + 1 })) !== null);
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ order_size_usd: HARD_MAX_ORDER_USD + 1 })) !== null);
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ sizing_mode: "invalid_mode" })) !== null);
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ liquidity_guard_mode: "invalid_guard" })) !== null);
    assert.ok(validateBotConfigInput(makeBaseValidationInput({ max_book_impact_cents: 6 })) !== null);
  });
});
