import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DEFAULT_CONFIG, getRecentTrades, recordOrConsolidateExitTrade, type BotConfig } from "./database.js";
import { resolveMarketSpecializedConfig } from "./presets.js";
import { resolveEffectiveMinAtrPct, analyzeMarket } from "./marketAnalyzer.js";
import { matchRecentMakerAttempt, type RecentMakerAttemptRecord } from "./botEngine.js";
import { KalshiClient } from "./kalshiClient.js";

test("User Config Adherence #1: resolveMarketSpecializedConfig({ respectUserConfig: true }) preserves ALL user rules across primary & secondary series", () => {
  const customUserCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    series_ticker: "KXBTC15M",
    strategy_mode: "smart_15m_automaton",
    prob_model: "bayesian",
    tp_cents: 0,
    sl_cents: 18,
    min_edge_cents: 9,
    max_spread_cents: 3,
    min_price_cents: 52,
    max_price_cents: 74,
    min_minutes_left: 3.5,
    max_minutes_left: 11.5,
    min_atr_pct: 0.09,
    max_atr_pct: 0.55,
    kelly_fraction: 0.2,
    ai_min_confidence: 73,
    max_trades_per_market: 1,
    trade_start_hour: 8,
    trade_end_hour: 20,
    multi_series_scan: 1,
  };

  // On BTC & ETH, user's exact rules must NOT be overwritten by MARKET_SPECIALIZED_PROFILES (e.g. BTC spec tp=15, sl=20)
  const btcRespected = resolveMarketSpecializedConfig(customUserCfg, "KXBTC15M", { respectUserConfig: true });
  assert.equal(btcRespected.tp_cents, 0);
  assert.equal(btcRespected.sl_cents, 18);
  assert.equal(btcRespected.prob_model, "bayesian");
  assert.equal(btcRespected.min_edge_cents, 9);
  assert.equal(btcRespected.min_price_cents, 52);
  assert.equal(btcRespected.max_price_cents, 74);
  assert.equal(btcRespected.min_minutes_left, 3.5);
  assert.equal(btcRespected.max_minutes_left, 11.5);
  assert.equal(btcRespected.min_atr_pct, 0.09);
  assert.equal(btcRespected.max_atr_pct, 0.55);
  assert.equal(btcRespected.max_trades_per_market, 1);
  assert.equal(btcRespected.trade_start_hour, 8);
  assert.equal(btcRespected.trade_end_hour, 20);

  const ethRespected = resolveMarketSpecializedConfig(customUserCfg, "KXETH15M", { respectUserConfig: true });
  assert.equal(ethRespected.tp_cents, 0);
  assert.equal(ethRespected.sl_cents, 18);
  assert.equal(ethRespected.min_edge_cents, 9);
  assert.equal(ethRespected.min_price_cents, 52);
  assert.equal(ethRespected.max_price_cents, 74);
  assert.equal(ethRespected.min_minutes_left, 3.5);

  // If user leaves full-day 0..23 on macro/FX (like S&P500 15m), respectUserConfig still guards off-hours via RTH unless user explicitly narrowed hours
  const spFullDay: BotConfig = { ...customUserCfg, trade_start_hour: 0, trade_end_hour: 23 };
  const spRespected = resolveMarketSpecializedConfig(spFullDay, "KXINX15M", { respectUserConfig: true });
  assert.equal(spRespected.tp_cents, 0);
  assert.equal(spRespected.sl_cents, 18);
  assert.equal(spRespected.trade_start_hour, 8);
  assert.equal(spRespected.trade_end_hour, 16);
});

test("User Config Adherence #2: resolveEffectiveMinAtrPct honors explicit user min_atr_pct > 0.045 without quiet-window relaxation", () => {
  const highUserMin = resolveEffectiveMinAtrPct({
    seriesTicker: "KXBTC15M",
    configuredMinAtrPct: 0.09,
    atrScale: 1.0,
    spreadCents: 1,
  });
  assert.equal(highUserMin, 0.09, "Explicit user min_atr_pct=0.09 must not be lowered to 0.022");

  const defaultQuiet = resolveEffectiveMinAtrPct({
    seriesTicker: "KXBTC15M",
    configuredMinAtrPct: 0.04,
    atrScale: 1.0,
    spreadCents: 1,
  });
  assert.ok(defaultQuiet <= 0.04, `Default min_atr_pct=0.04 may adapt down in quiet window (got ${defaultQuiet})`);
});

test("User Config Adherence #3: smart_15m_automaton enforces user min_price_cents & min_minutes_left instead of hardcoded overrides", async () => {
  const { fetchCompositeSpotForSeries } = await import("./marketAnalyzer.js");
  const [liveBtcSpot] = await fetchCompositeSpotForSeries("KXBTC15M").catch(() => [90000, 0]);
  const basePx = Number(liveBtcSpot && liveBtcSpot > 0 ? liveBtcSpot : 90000);
  // Place target 0.25% below spot so Anti-Strike Pegado cushion passes and smart_15m_automaton window/price rules execute
  const targetPx = Number((basePx * 0.9975).toFixed(2));

  const cfgCustomBounds: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    series_ticker: "KXBTC15M",
    strategy_mode: "smart_15m_automaton",
    min_price_cents: 58,
    max_price_cents: 74,
    min_minutes_left: 4.5,
    max_minutes_left: 11.0,
    pre_endgame_discount_enabled: 0,
    auto_endgame_harvest: 0,
    midround_gamma_shield_enabled: 0,
    strike_shield_enabled: 0,
  };

  // Setup where minutes_left = 3.2 (< user min_minutes_left 4.5) must be blocked even though legacy automaton allowed >= 2.5m
  const resTooLate = await analyzeMarket({
    series_ticker: "KXBTC15M",
    ticker: "KXBTC15M-26DEC08-TESTMIN",
    cfg: cfgCustomBounds,
    target_price: targetPx,
    yes_is_above: true,
    minutes_left: 3.2,
    yes_ask: 64,
    yes_bid: 63,
    no_ask: 37,
    no_bid: 36,
    balance_usd: 500,
    remaining_daily_usd: 100,
    skip_ai: true,
  });
  assert.equal(resTooLate.decision, "wait", "Must honor user min_minutes_left=4.5 and reject minutes_left=3.2");
  assert.match(String(resTooLate.reason || ""), /4\.5|ventana|min/i);

  // Setup inside window (6.5m) where both yes_ask (48c) and no_ask (53c) are < user min_price_cents (58c) must wait
  const resTooCheap = await analyzeMarket({
    series_ticker: "KXBTC15M",
    ticker: "KXBTC15M-26DEC08-TESTPX",
    cfg: cfgCustomBounds,
    target_price: targetPx,
    yes_is_above: true,
    minutes_left: 6.5,
    yes_ask: 48,
    yes_bid: 47,
    no_ask: 53,
    no_bid: 52,
    balance_usd: 500,
    remaining_daily_usd: 100,
    skip_ai: true,
  });
  assert.equal(resTooCheap.decision, "wait", "Must honor user min_price_cents=58 instead of clamping to 36c");
  assert.match(String(resTooCheap.reason || ""), /58|rango|Edge|esperando/i);
});

test("LIVE Fixes #1 & #2: matchRecentMakerAttempt propagates order_id & recordOrConsolidateExitTrade merges split IOC SL fills", () => {
  const attempts = new Map<string, RecentMakerAttemptRecord>();
  const nowMs = Date.now();
  attempts.set("KXBTC15M-SPLIT", {
    ticker: "KXBTC15M-SPLIT",
    side: "no",
    entry_cents: 62,
    tp_cents: 0,
    sl_cents: 18,
    order_id: "ord-maker-991",
    client_order_id: "coid-maker-991",
    tsMs: nowMs - 1_500,
  });
  const matched = matchRecentMakerAttempt(attempts, "KXBTC15M-SPLIT", "no", nowMs);
  assert.ok(matched);
  assert.equal(matched?.order_id, "ord-maker-991");
  assert.equal(matched?.client_order_id, "coid-maker-991");

  // Rapid split SL IOC exit consolidation (simulating #2600 + #2601 1.3s apart)
  const testTicker = `KXBTC15M-TESTCONSOL-${Date.now()}`;
  const t0 = new Date(nowMs).toISOString();
  const t1 = new Date(nowMs + 1_340).toISOString();
  recordOrConsolidateExitTrade({
    mode: "demo",
    ticker: testTicker,
    side: "no (SL)",
    contracts: 3,
    price_cents: 42,
    cost_usd: 0,
    order_id: "sl-ord-1",
    client_order_id: "sl-coid-1",
    reason: "STOP LOSS -20¢ | Entrada 62¢ -> Salida 42¢ | Cobro $1.26 | Fees ~$0.05 | PnL neto -0.65 USD",
    pnl_usd: -0.65,
    user_id: 9991,
    created_at: t0,
    silent: true,
    entry_cents: 62,
    trig_label: "STOP LOSS",
    fees_usd: 0.05,
  });
  recordOrConsolidateExitTrade({
    mode: "demo",
    ticker: testTicker,
    side: "no (SL)",
    contracts: 3,
    price_cents: 40,
    cost_usd: 0,
    order_id: "sl-ord-2",
    client_order_id: "sl-coid-2",
    reason: "STOP LOSS -22¢ | Entrada 62¢ -> Salida 40¢ | Cobro $1.20 | Fees ~$0.05 | PnL neto -0.71 USD",
    pnl_usd: -0.71,
    user_id: 9991,
    created_at: t1,
    silent: true,
    entry_cents: 62,
    trig_label: "STOP LOSS",
    fees_usd: 0.05,
  });

  const rows = getRecentTrades(20, 9991, "demo").filter((r) => r.ticker === testTicker);
  assert.equal(rows.length, 1, "Split SL fills within 1.34s must consolidate into 1 clean TradeRecord");
  assert.equal(rows[0].contracts, 6);
  assert.equal(rows[0].price_cents, 41);
  assert.equal(Number(rows[0].pnl_usd.toFixed(2)), -1.36);
  assert.ok(rows[0].fill_ids?.includes("sl-ord-1") && rows[0].fill_ids?.includes("sl-ord-2"));
  assert.match(rows[0].reason, /Entrada 62¢ -> Salida 41¢/);
  assert.match(rows[0].reason, /Fees ~\$0\.10/);
});

test("LIVE Fix #3: KalshiClient.getBalance falls back to warm <60s snapshot on transient HTTP 503 Gateway error", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const client = new KalshiClient("demo-key-503", pem, "demo");

  let callCount = 0;
  (client as any).request = async () => {
    callCount++;
    if (callCount === 1) {
      return { balance: 12345, portfolio_value: 15000 };
    }
    throw new Error("Kalshi HTTP 503 Service Unavailable (CloudFront)");
  };

  const bal1 = await client.getBalance(true);
  assert.equal(bal1, 123.45);

  const balOn503 = await client.getBalance(true);
  assert.equal(balOn503, 123.45, "Transient HTTP 503 must reuse warm <60s cached balance instead of crashing tick loop");
});
