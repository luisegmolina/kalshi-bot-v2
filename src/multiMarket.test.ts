import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_KALSHI_15M_TICKERS,
  getKalshi15mSeriesInfo,
  HARD_MAX_SIMULTANEOUS_POSITIONS,
  isSupported15mMarketTicker,
  KALSHI_15M_CATALOG,
  mapWithConcurrency,
  normalizeEnabledSeries,
} from "./kalshiSeries.js";
import { validateBotConfigInput } from "./configValidation.js";
import { extractTargetPrice } from "./botEngine.js";
import { computeDynamicPositionSize } from "./positionSizing.js";

test("KALSHI_15M_CATALOG contains all 30 verified binary 15m series across 5 asset classes", () => {
  assert.equal(KALSHI_15M_CATALOG.length, 30);
  const categories = new Set(KALSHI_15M_CATALOG.map((s) => s.category));
  assert.deepEqual(Array.from(categories).sort(), ["commodities", "crypto", "forex", "indices", "rates"]);

  for (const item of KALSHI_15M_CATALOG) {
    assert.ok(item.ticker.endsWith("15M"), `Expected 15M suffix on ${item.ticker}`);
    assert.ok(item.atrScale > 0 && item.atrScale <= 1.5);
    assert.ok(item.maxBasisPct > 0 && item.maxBasisPct <= 0.05);
    assert.equal(getKalshi15mSeriesInfo(item.ticker).asset, item.asset);
  }
});

test("validateBotConfigInput accepts all 30 Kalshi 15m series and up to 30 simultaneous positions", () => {
  for (const tk of ALL_KALSHI_15M_TICKERS) {
    const err = validateBotConfigInput({
      series_ticker: tk,
      enabled_series: ALL_KALSHI_15M_TICKERS,
      strategy_mode: "pro_context",
      min_price_cents: 36,
      max_price_cents: 84,
      min_minutes_left: 2.0,
      max_minutes_left: 12.5,
      contracts_per_trade: 10,
      poll_interval_sec: 2,
      max_daily_spend_usd: 250,
      max_trades_per_market: 1,
      kelly_fraction: 0.25,
      rsi_oversold: 28,
      rsi_overbought: 72,
      trade_start_hour: 0,
      trade_end_hour: 23,
      tp_cents: 16,
      sl_cents: 22,
      min_edge_cents: 7,
      max_spread_cents: 5,
      min_atr_pct: 0.04,
      max_atr_pct: 0.4,
      maker_timeout_sec: 10,
      reentry_cooldown_sec: 60,
      max_daily_loss_usd: 100,
      max_daily_profit_usd: 0,
      ai_min_confidence: 68,
      multi_series_scan: 1,
      max_total_open_positions: HARD_MAX_SIMULTANEOUS_POSITIONS,
      sizing_mode: "pct_balance",
      order_size_pct: 4,
      order_size_usd: 100,
      max_order_usd: 5000,
      liquidity_guard_mode: "maker_overflow",
      max_book_impact_cents: 1,
    });
    assert.equal(err, null, `Unexpected error for ${tk}: ${err}`);
  }
});

test("normalizeEnabledSeries filters unsupported/race series and preserves catalog order", () => {
  const fromCsv = normalizeEnabledSeries("kxinx15m, kxgold15m, KXCRYPTOLEAD15M, kxeurusd15m, INVALID", "KXBTC15M");
  assert.deepEqual(fromCsv, ["KXGOLD15M", "KXINX15M", "KXEURUSD15M"]);

  const fallback = normalizeEnabledSeries([], "KXSOL15M");
  assert.deepEqual(fallback, ["KXSOL15M"]);
});

test("isSupported15mMarketTicker accepts binary 15m contracts and blocks race/test tickers", () => {
  assert.equal(isSupported15mMarketTicker("KXGOLD15M-26NOV241245-45"), true);
  assert.equal(isSupported15mMarketTicker("KXEURUSD15M-26NOV241245-30"), true);
  assert.equal(isSupported15mMarketTicker("KX10YRRATE15M-26NOV241300-00"), true);
  assert.equal(isSupported15mMarketTicker("KXCRYPTOLEAD15M-26NOV241300-BTC"), false);
  assert.equal(isSupported15mMarketTicker("KXBTCTEST15M-26NOV241300"), false);
});

test("extractTargetPrice parses USD, Forex decimal strikes, and Treasury Yield % strikes", () => {
  assert.equal(extractTargetPrice({ floor_strike: 89450.25 }), 89450.25);
  assert.equal(extractTargetPrice({ subtitle: "Target price: 1.09690" }), 1.0969);
  assert.equal(extractTargetPrice({ yes_sub_title: "Target Yield: 4.90634%" }), 4.90634);
  assert.equal(extractTargetPrice({ title: "Bitcoin price above $94,250.50?" }), 94250.5);
});

test("mapWithConcurrency enforces strict max concurrency <= 4 across 30 markets", async () => {
  let active = 0;
  let peakActive = 0;
  const results = await mapWithConcurrency(ALL_KALSHI_15M_TICKERS, 4, async (tk) => {
    active++;
    peakActive = Math.max(peakActive, active);
    await new Promise((r) => setTimeout(r, 8));
    active--;
    return tk;
  });
  assert.equal(results.length, 30);
  assert.ok(peakActive <= 4, `Expected peak concurrency <= 4, got ${peakActive}`);
});

test("computeDynamicPositionSize returns 0 contracts instead of throwing insufficient_balance when balanceUsd is $0.00", () => {
  const zeroBal = computeDynamicPositionSize({
    sizingMode: "pct_balance",
    orderSizePct: 4,
    orderSizeUsd: 25,
    contractsPerTrade: 3,
    maxOrderUsd: 25,
    useKelly: true,
    kellyFraction: 0.25,
    fairProb: 0.7,
    priceCents: 35,
    balanceUsd: 0,
  });
  assert.equal(zeroBal.contracts, 0);
  assert.equal(zeroBal.cappedBy, "balance");
});
