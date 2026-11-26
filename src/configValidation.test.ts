import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type BotConfig } from "./database.js";
import {
  sanitizeCustomPresetSettings,
  validateBotConfigInput,
  type ConfigValidationInput,
} from "./configValidation.js";

function validInput(overrides: Partial<ConfigValidationInput> = {}): ConfigValidationInput {
  return {
    series_ticker: "KXBTC15M",
    strategy_mode: "ai_quant_hybrid",
    min_price_cents: 15,
    max_price_cents: 85,
    min_minutes_left: 2.0,
    max_minutes_left: 12.5,
    contracts_per_trade: 3,
    poll_interval_sec: 5,
    max_daily_spend_usd: 100,
    max_trades_per_market: 2,
    kelly_fraction: 0.25,
    rsi_oversold: 28,
    rsi_overbought: 72,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 16,
    sl_cents: 18,
    min_edge_cents: 6,
    max_spread_cents: 5,
    min_atr_pct: 0.04,
    max_atr_pct: 0.38,
    maker_timeout_sec: 12,
    reentry_cooldown_sec: 60,
    max_daily_loss_usd: 40,
    max_daily_profit_usd: 0,
    ai_min_confidence: 65,
    ...overrides,
  };
}

test("validateBotConfigInput accepts valid configuration", () => {
  assert.equal(validateBotConfigInput(validInput()), null);
  assert.equal(validateBotConfigInput(validInput({ max_atr_pct: 0 })), null);
});

test("validateBotConfigInput rejects invalid series_ticker", () => {
  const errRace = validateBotConfigInput(validInput({ series_ticker: "KXCRYPTOLEAD15M" }));
  assert.ok(errRace && errRace.includes("Serie 15m inválida"));
  const errBad = validateBotConfigInput(validInput({ series_ticker: "KXFAKE99M" }));
  assert.ok(errBad && errBad.includes("Serie 15m inválida"));
});

test("validateBotConfigInput rejects inverted ATR bounds when max_atr_pct > 0", () => {
  const err = validateBotConfigInput(validInput({ min_atr_pct: 0.5, max_atr_pct: 0.2 }));
  assert.ok(err && err.includes("ATR mínimo"));
});

test("validateBotConfigInput rejects invalid strategy_mode and inverted price range", () => {
  assert.ok(validateBotConfigInput(validInput({ strategy_mode: "unknown_mode" })));
  assert.ok(validateBotConfigInput(validInput({ min_price_cents: 70, max_price_cents: 50 })));
});

test("sanitizeCustomPresetSettings clamps out-of-range values and preserves valid whitelisted fields", () => {
  const base: BotConfig = { user_id: 1, ...DEFAULT_CONFIG };
  const clean = sanitizeCustomPresetSettings(base, {
    series_ticker: "INVALID_SERIES",
    strategy_mode: "hacked_mode",
    prob_model: "not_a_model",
    contracts_per_trade: -10,
    min_price_cents: 90,
    max_price_cents: 20,
    min_atr_pct: 0.6,
    max_atr_pct: 0.1,
    ai_min_confidence: 200,
    poll_interval_sec: 0,
  });

  assert.equal(clean.series_ticker, base.series_ticker);
  assert.equal(clean.strategy_mode, base.strategy_mode);
  assert.equal(clean.prob_model, base.prob_model);
  assert.equal(clean.contracts_per_trade, 1);
  assert.equal(clean.min_price_cents, 90);
  assert.equal(clean.max_price_cents, 91);
  assert.equal(clean.min_atr_pct, 0.6);
  assert.equal(clean.max_atr_pct, 0.6);
  assert.equal(clean.ai_min_confidence, 95);
  assert.equal(clean.poll_interval_sec, 1);
});
