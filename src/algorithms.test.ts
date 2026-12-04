import test from "node:test";
import assert from "node:assert/strict";
import {
  calcNetClosePnlUsd,
  centsFromMarket,
  extractTargetPrice,
  marketYesIsAbove,
  parseFillPriceCents,
  reconcileKalshiPositions,
} from "./botEngine.js";
import {
  computeConfluenceScore,
  computeKellyContracts,
  emaSeries,
  kalshiMakerFeeCents,
  kalshiTakerFeeCents,
  rsiSeries,
  vwapSeries,
} from "./marketAnalyzer.js";
import {
  authenticateUser,
  clearLogs,
  clearTrades,
  decryptSecret,
  deduplicateTradeRecords,
  deduplicateTrades,
  DEFAULT_CONFIG,
  deleteCustomPreset,
  encryptSecret,
  getAdminCredentials,
  getFilteredLogs,
  getRecentTrades,
  getTickerClosedPnl,
  getTodayRealizedPnl,
  getTodaySpend,
  hasTradeRefRecorded,
  initDb,
  listCustomPresets,
  logEvent,
  recordTrade,
  saveCustomPreset,
} from "./database.js";
import { PRESETS_CFG, simulatePreset } from "./backtester.js";
import { calcExitProtectionLevels, PRESET_KEYS } from "./presets.js";
import { VALID_PROB_MODELS } from "./probModels.js";

test("computeKellyContracts refuses sub-Kelly micro noise trades and sizes positive edges properly", () => {
  // Negative or sub-fee edge -> 0 contracts
  assert.equal(computeKellyContracts(0.51, 50, 100, 0.25, 5, 50, 50), 0);

  // Tiny edge (+0.4¢ over fee-adjusted cost) where targetUsd < 45% of 1 contract -> 0 contracts
  assert.equal(computeKellyContracts(0.525, 50, 20, 0.15, 5, 20, 20), 0);

  // Clear positive edge (+15¢) -> sizes > 0 and respects baseContracts cap
  const ct = computeKellyContracts(0.7, 50, 500, 0.25, 4, 100, 100);
  assert.ok(ct >= 1 && ct <= 4, `Expected 1..4 contracts, got ${ct}`);

  // Insufficient remaining daily spend -> 0 contracts
  assert.equal(computeKellyContracts(0.75, 50, 500, 0.25, 4, 100, 0.2), 0);
});

test("kalshiTakerFeeCents peaks near 50c and vanishes at extremes", () => {
  const fee50 = kalshiTakerFeeCents(50);
  const fee10 = kalshiTakerFeeCents(10);
  assert.ok(Math.abs(fee50 - 1.75) < 0.01);
  assert.ok(fee10 < fee50);
  assert.equal(kalshiTakerFeeCents(0), 0);
  assert.equal(kalshiTakerFeeCents(100), 0);
});

test("calcNetClosePnlUsd deducts Kalshi entry and exit fees accurately", () => {
  // Entry 40c, exit 55c (taker), 10 contracts -> gross = +$1.50
  // Entry taker fee ~ 0.07*0.4*0.6*10 = $0.168, Exit taker fee ~ 0.07*0.55*0.45*10 = $0.173
  const takerRes = calcNetClosePnlUsd(40, 55, 10, false, false);
  assert.equal(takerRes.grossUsd, 1.5);
  assert.ok(takerRes.feesUsd > 0.3 && takerRes.feesUsd < 0.4);
  assert.equal(takerRes.netUsd, Number((1.5 - takerRes.feesUsd).toFixed(2)));

  // Maker exit pays 1.75% instead of 7% -> lower fees and higher net PnL
  const makerExitRes = calcNetClosePnlUsd(40, 55, 10, true, false);
  assert.ok(makerExitRes.feesUsd < takerRes.feesUsd);
  assert.ok(makerExitRes.netUsd > takerRes.netUsd);
});

test("Market target extraction and YES direction parsing handle Kalshi formats", () => {
  assert.equal(extractTargetPrice({ floor_strike: 91250.5 }), 91250.5);
  assert.equal(extractTargetPrice({ title: "BTC above $92,400.25 at 15:30?" }), 92400.25);
  assert.equal(marketYesIsAbove({ strike_type: "greater" }), true);
  assert.equal(marketYesIsAbove({ strike_type: "less_than" }), false);
  assert.equal(marketYesIsAbove({ title: "Will ETH be below $3,100?" }), false);
  assert.equal(parseFillPriceCents(0.42, "no", 50), 58);
  assert.equal(parseFillPriceCents(42, "yes", 50), 42);
});

test("Indicator series helpers output aligned arrays for charting", () => {
  const candles = Array.from({ length: 30 }, (_, i) => ({
    ts: 1700000000 + i * 60,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 50 + i * 2,
  }));
  const closes = candles.map((c) => c.close);
  const e5 = emaSeries(closes, 5);
  const v20 = vwapSeries(candles, 20);
  const r14 = rsiSeries(closes, 14);
  assert.equal(e5.length, 30);
  assert.equal(v20.length, 30);
  assert.equal(r14.length, 30);
  assert.ok(r14[29] > 70, "Monotonically rising closes must yield high RSI");
});

test("AES-256-GCM secret encryption round-trips cleanly", () => {
  const samplePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkey\n-----END RSA PRIVATE KEY-----";
  const enc = encryptSecret(samplePem);
  assert.ok(enc.startsWith("enc::"));
  assert.equal(decryptSecret(enc), samplePem);
});

test("simulatePreset evaluates synthetic 15m blocks with net fees and drawdown metrics", () => {
  const baseTs = 1700000100; // aligned to 900s multiple + offset
  const candles = Array.from({ length: 300 }, (_, i) => {
    const wave = Math.sin(i / 6) * 180 + Math.cos(i / 11) * 95;
    const close = 65000 + wave;
    const prev = i === 0 ? close : 65000 + Math.sin((i - 1) / 6) * 180 + Math.cos((i - 1) / 11) * 95;
    return {
      ts: baseTs + i * 60,
      open: prev,
      high: Math.max(prev, close) + 45,
      low: Math.min(prev, close) - 45,
      close,
      volume: 120 + (i % 15) * 10,
    };
  });
  const res = simulatePreset(candles, { ...DEFAULT_CONFIG, ...PRESETS_CFG.equilibrado }, 1);
  assert.ok(res.blocks >= 10, `Expected >=10 blocks, got ${res.blocks}`);
  assert.equal(res.wins + res.losses, res.trades);
  assert.ok(Number.isFinite(res.net_pnl));
  assert.ok(Number.isFinite(res.max_drawdown) && res.max_drawdown >= 0);
  assert.ok(Number.isFinite(res.fees_usd) && res.fees_usd >= 0);
});

test("getAdminCredentials honors 8-char ADMIN_PASS and syncs admin login via initDb", () => {
  const prevUser = process.env.ADMIN_USER;
  const prevPass = process.env.ADMIN_PASS;
  try {
    process.env.ADMIN_USER = "LuisAdmin";
    process.env.ADMIN_PASS = "clave1234";
    const creds = getAdminCredentials();
    assert.equal(creds.adminUser, "luisadmin");
    assert.equal(creds.adminPass, "clave1234");
    assert.equal(creds.isGeneratedFallback, false);

    initDb();
    const okUser = authenticateUser("LuisAdmin", "clave1234");
    assert.ok(okUser && okUser.role === "admin");
    assert.equal(authenticateUser("LuisAdmin", "wrongpass"), null);
  } finally {
    if (prevUser === undefined) delete process.env.ADMIN_USER;
    else process.env.ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.ADMIN_PASS;
    else process.env.ADMIN_PASS = prevPass;
  }
});

test("All 10 calibrated presets satisfy server validation rules and valid prob models", () => {
  assert.equal(PRESET_KEYS.length, 10);
  const validStrats = new Set([
    "ai_quant_hybrid",
    "pro_context",
    "round_winner",
    "smart_15m_automaton",
    "endgame_safe",
    "chop_reversion",
    "weekend_overreaction",
    "copilot_manual",
    "ai_gemini",
  ]);
  for (const key of PRESET_KEYS) {
    const p = PRESETS_CFG[key];
    assert.ok(p, `Missing preset ${key}`);
    assert.ok(validStrats.has(p.strategy_mode), `Invalid strategy ${p.strategy_mode} in ${key}`);
    assert.ok(VALID_PROB_MODELS.has(p.prob_model), `Invalid prob_model ${p.prob_model} in ${key}`);
    assert.ok(p.min_price_cents >= 1 && p.min_price_cents < p.max_price_cents && p.max_price_cents <= 99, `Price bounds in ${key}`);
    assert.ok(p.min_minutes_left >= 0 && p.min_minutes_left < p.max_minutes_left && p.max_minutes_left <= 15, `Minute bounds in ${key}`);
    assert.ok(p.poll_interval_sec >= 0.5 && p.poll_interval_sec <= 300, `Poll interval in ${key}`);
    assert.ok(p.min_edge_cents >= 1 && p.min_edge_cents <= 40, `Edge bounds in ${key}`);
    assert.ok(p.max_spread_cents >= 1 && p.max_spread_cents <= 30, `Spread bounds in ${key}`);
    assert.ok(p.kelly_fraction >= 0.05 && p.kelly_fraction <= 0.5, `Kelly bounds in ${key}`);
    if (p.ai_min_confidence !== undefined) {
      assert.ok(p.ai_min_confidence >= 40 && p.ai_min_confidence <= 95, `AI conf bounds in ${key}`);
    }
  }
});

test("calcExitProtectionLevels scales proportionally and disables on hold-to-settlement", () => {
  const hold = calcExitProtectionLevels(0);
  assert.equal(hold.enabled, false);

  const tp16 = calcExitProtectionLevels(16);
  assert.equal(tp16.enabled, true);
  assert.ok(tp16.beFloor > 0 && tp16.beArm > tp16.beFloor);
  assert.ok(tp16.trailFloor > tp16.beFloor && tp16.trailArm > tp16.beArm);
  assert.ok(tp16.trailArm <= 16);

  const tp12 = calcExitProtectionLevels(12);
  assert.equal(tp12.enabled, true);
  assert.ok(tp12.beArm < tp16.beArm);
});

test("kalshiMakerFeeCents is one-quarter of taker fee (rounded to 2 decimals)", () => {
  const taker50 = kalshiTakerFeeCents(50);
  const maker50 = kalshiMakerFeeCents(50);
  assert.equal(taker50, 1.75);
  assert.equal(maker50, 0.44);
  assert.ok(Math.abs(maker50 - taker50 / 4) < 0.01);
  assert.equal(kalshiMakerFeeCents(0), 0);
});

test("LIVE trade history preserves custom timestamps, deduplicates refs, and sorts newest first", () => {
  const testUid = 987654;
  clearTrades(testUid, "live");
  recordTrade({
    ticker: "KXBTC15M-OLD",
    side: "yes",
    contracts: 2,
    price_cents: 45,
    cost_usd: 0.9,
    mode: "live",
    client_order_id: "fill-001",
    reason: "Kalshi fill",
    created_at: "2026-11-20T10:00:00.000Z",
    silent: true,
    user_id: testUid,
  });
  recordTrade({
    ticker: "KXBTC15M-NEW",
    side: "yes (TP)",
    contracts: 2,
    price_cents: 60,
    cost_usd: 0,
    pnl_usd: 0.3,
    mode: "live",
    client_order_id: "fill-002",
    reason: "Kalshi TP",
    created_at: "2026-11-21T12:00:00.000Z",
    silent: true,
    user_id: testUid,
  });

  assert.equal(hasTradeRefRecorded("live", "fill-001", testUid), true);
  assert.equal(hasTradeRefRecorded("live", "fill-missing", testUid), false);

  const list = getRecentTrades(10, testUid, "live");
  assert.equal(list.length, 2);
  assert.equal(list[0].ticker, "KXBTC15M-NEW");
  assert.equal(list[1].ticker, "KXBTC15M-OLD");
  clearTrades(testUid, "live");
});

test("getFilteredLogs filters by level and search query accurately", () => {
  const testUid = 987655;
  clearLogs(testUid);
  logEvent("INFO", "Escaneando KXBTC15M ronda", testUid);
  logEvent("TRADE", "COMPRA 2x YES @ 44c KXBTC15M", testUid);
  logEvent("ERROR", "Saldo insuficiente en Kalshi", testUid);

  assert.equal(getFilteredLogs(50, testUid, "TRADE").length, 1);
  assert.equal(getFilteredLogs(50, testUid, "ERROR").length, 1);
  assert.equal(getFilteredLogs(50, testUid, "ALL", "kxbtc15m").length, 2);
  assert.equal(getFilteredLogs(50, testUid, "TRADE", "saldo").length, 0);
  clearLogs(testUid);
});

test("Custom named presets save, list, strip sensitive credentials, and delete cleanly", () => {
  const testUid = 987656;
  const saved = saveCustomPreset(
    testUid,
    "Mi BTC Noche",
    "Edge 9c con TP 16c",
    {
      ...DEFAULT_CONFIG,
      min_edge_cents: 9,
      tp_cents: 16,
      api_key_id: "SECRET_SHOULD_NOT_BE_SAVED",
      private_key_pem: "PRIVATE_KEY_SHOULD_NOT_BE_SAVED",
      mode: "live",
    } as any
  );
  assert.ok(saved.id);
  assert.equal(saved.name, "Mi BTC Noche");
  assert.equal(saved.settings.min_edge_cents, 9);
  assert.equal((saved.settings as any).api_key_id, undefined);
  assert.equal((saved.settings as any).private_key_pem, undefined);
  assert.equal((saved.settings as any).mode, undefined);

  const all = listCustomPresets(testUid);
  assert.ok(all.some((p) => p.id === saved.id));
  assert.equal(deleteCustomPreset(saved.id, testUid), true);
  assert.equal(listCustomPresets(testUid).some((p) => p.id === saved.id), false);
});

test("deduplicateTradeRecords eliminates multi-leg synced Kalshi duplicates and opposite-side close mirrors", () => {
  const now = new Date().toISOString();
  const sample = [
    // Primary bot buy of 3 YES @ 42c ($1.26), legacy row without order_id
    {
      id: 1, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "yes", contracts: 3, price_cents: 42, cost_usd: 1.26,
      client_order_id: "bot-uuid-1", reason: "IA + Quant compra", status: "placed", pnl_usd: 0,
    },
    // 3 partial fill legs imported from Kalshi /portfolio/fills for the exact same buy
    {
      id: 2, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "yes", contracts: 1, price_cents: 42, cost_usd: 0.42,
      client_order_id: "fill-leg-1", reason: "Sincronizado Kalshi LIVE (Compra · Taker)", status: "filled", pnl_usd: 0,
    },
    {
      id: 3, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "yes", contracts: 1, price_cents: 42, cost_usd: 0.42,
      client_order_id: "fill-leg-2", reason: "Sincronizado Kalshi LIVE (Compra · Taker)", status: "filled", pnl_usd: 0,
    },
    {
      id: 4, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "yes", contracts: 1, price_cents: 42, cost_usd: 0.42,
      client_order_id: "fill-leg-3", reason: "Sincronizado Kalshi LIVE (Compra · Taker)", status: "filled", pnl_usd: 0,
    },
    // Primary bot TP close of 3 YES @ 58c
    {
      id: 5, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "yes (TP)", contracts: 3, price_cents: 58, cost_usd: 0,
      client_order_id: "bot-tp-1", reason: "TAKE PROFIT MAKER +16c", status: "placed", pnl_usd: 0.45,
    },
    // Kalshi synced opposite-side mirror of that close (3 NO @ 42c)
    {
      id: 6, user_id: 1, created_at: now, mode: "live", ticker: "KXBTC15M-T1",
      side: "no", contracts: 3, price_cents: 42, cost_usd: 1.26,
      client_order_id: "fill-mirror-1", reason: "Sincronizado Kalshi LIVE (Compra · Maker)", status: "filled", pnl_usd: 0,
    },
    // Genuine external trade on a different ticker (must be kept and merged by order_id)
    {
      id: 7, user_id: 1, created_at: now, mode: "live", ticker: "KXETH15M-T2",
      side: "no", contracts: 2, price_cents: 50, cost_usd: 1.0,
      client_order_id: "ext-f1", order_id: "kalshi-ord-ext", fill_ids: ["ext-f1"],
      reason: "Sincronizado Kalshi LIVE (Compra · Taker)", status: "filled", pnl_usd: 0,
    },
    {
      id: 8, user_id: 1, created_at: now, mode: "live", ticker: "KXETH15M-T2",
      side: "no", contracts: 3, price_cents: 50, cost_usd: 1.5,
      client_order_id: "ext-f2", order_id: "kalshi-ord-ext", fill_ids: ["ext-f2"],
      reason: "Sincronizado Kalshi LIVE (Compra · Taker)", status: "filled", pnl_usd: 0,
    },
  ];

  const { trades: clean, removed } = deduplicateTradeRecords(sample);
  assert.equal(removed, 5);
  assert.equal(clean.length, 3);
  const ethSynced = clean.find((t) => t.ticker === "KXETH15M-T2");
  assert.ok(ethSynced);
  assert.equal(ethSynced.contracts, 5);
  assert.equal(ethSynced.cost_usd, 2.5);
});

test("getTodaySpend counts ONLY net realized losses today (never gross invested capital) and deduplicates closing rows", () => {
  const testUid = 987657;
  clearTrades(testUid, "live");
  const nowIso = new Date().toISOString();

  // Bot records buy with order_id ($3.00 invested)
  recordTrade({
    mode: "live",
    ticker: "KXBTC15M-SPEND",
    side: "yes",
    contracts: 5,
    price_cents: 60,
    cost_usd: 3.0,
    client_order_id: "cli-buy-1",
    order_id: "kalshi-oid-1",
    reason: "IA + Quant",
    created_at: nowIso,
    silent: true,
    user_id: testUid,
  });
  // Verify order_id lookup blocks re-sync
  assert.equal(hasTradeRefRecorded("live", "kalshi-oid-1", testUid), true);
  // Open invested buy with $0 realized loss => Gasto Hoy MUST be $0.00
  assert.equal(getTodaySpend("live", testUid), 0);

  // Even if a duplicate synced fill slipped in without order_id, deduplicateTrades cleans it
  recordTrade({
    mode: "live",
    ticker: "KXBTC15M-SPEND",
    side: "yes",
    contracts: 5,
    price_cents: 60,
    cost_usd: 3.0,
    client_order_id: "kalshi-fill-dup-1",
    reason: "Sincronizado Kalshi LIVE (Compra · Taker)",
    created_at: nowIso,
    silent: true,
    user_id: testUid,
  });
  // Profitable closing sell (+$0.45): realized PnL is positive, so Gasto Hoy remains $0.00
  recordTrade({
    mode: "live",
    ticker: "KXBTC15M-SPEND",
    side: "yes (SELL)",
    contracts: 5,
    price_cents: 70,
    cost_usd: 0,
    pnl_usd: 0.45,
    client_order_id: "cli-sell-1",
    order_id: "kalshi-oid-sell-1",
    reason: "VENTA MANUAL",
    created_at: nowIso,
    silent: true,
    user_id: testUid,
  });

  const removed = deduplicateTrades(testUid, "live");
  assert.equal(removed, 1);
  assert.equal(getTodaySpend("live", testUid), 0);
  assert.equal(getTodayRealizedPnl("live", testUid), 0.45);
  assert.equal(getTickerClosedPnl("live", "KXBTC15M-SPEND", testUid), 0.45);

  // Add a losing closed trade (-$1.25): net realized PnL = +0.45 - 1.25 = -0.80 => Gasto Hoy = $0.80
  recordTrade({
    mode: "live",
    ticker: "KXBTC15M-LOSS1",
    side: "no (SL)",
    contracts: 5,
    price_cents: 35,
    cost_usd: 0,
    pnl_usd: -1.25,
    client_order_id: "cli-sl-1",
    order_id: "kalshi-oid-sl-1",
    reason: "STOP LOSS",
    created_at: nowIso,
    silent: true,
    user_id: testUid,
  });
  // Duplicate closing row with same order_id must NOT double-count the loss
  recordTrade({
    mode: "live",
    ticker: "KXBTC15M-LOSS1",
    side: "no (SL)",
    contracts: 5,
    price_cents: 35,
    cost_usd: 0,
    pnl_usd: -1.25,
    client_order_id: "cli-sl-1-dup",
    order_id: "kalshi-oid-sl-1",
    reason: "STOP LOSS DUP",
    created_at: nowIso,
    silent: true,
    user_id: testUid,
  });

  assert.equal(getTodayRealizedPnl("live", testUid), -0.8);
  assert.equal(getTodaySpend("live", testUid), 0.8);
  clearTrades(testUid, "live");
});

test("computeConfluenceScore computes full 0..6 range accurately for YES and NO sides", () => {
  // All 6 factors aligned for YES -> 6/6
  const perfectYes = computeConfluenceScore({
    edgeYes: 9.5,
    edgeNo: -4.0,
    minEdge: 6,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 5,
    price: 60600,
    vwap: 60500,
    ema5: 60580,
    ema15: 60520,
    rsi: 54,
    rsiOb: 72,
    rsiOs: 28,
    bbPos: 65,
    chg3m: 0.08,
    atrPct: 0.12,
    minAtr: 0.04,
    maxAtr: 0.38,
    volRatio: 1.4,
    macroBias: "yes",
    yesWinningStrike: true,
  });
  assert.equal(perfectYes, 6);

  // Typical mixed market (no +EV yet, but EMA/VWAP, Macro 60m, healthy ATR/spread, and above strike align) -> 4/6 (not stuck at 0/6!)
  const mixedYes = computeConfluenceScore({
    edgeYes: 2.9,
    edgeNo: -7.3,
    minEdge: 6,
    spreadYes: 1,
    spreadNo: 1,
    maxSpread: 5,
    price: 60603,
    vwap: 60550,
    ema5: 60590,
    ema15: 60560,
    rsi: 59,
    rsiOb: 72,
    rsiOs: 28,
    bbPos: 66,
    chg3m: -0.02,
    atrPct: 0.096,
    minAtr: 0.04,
    maxAtr: 0.38,
    volRatio: 0.21,
    macroBias: "yes",
    yesWinningStrike: true,
  });
  assert.equal(mixedYes, 4);

  // Adverse dead/wide-spread market opposing best side -> 0/6
  const zeroScore = computeConfluenceScore({
    edgeYes: -2.0,
    edgeNo: -5.0,
    minEdge: 6,
    spreadYes: 12,
    spreadNo: 12,
    maxSpread: 5,
    price: 60400,
    vwap: 60600,
    ema5: 60450,
    ema15: 60550,
    rsi: 55,
    rsiOb: 72,
    rsiOs: 28,
    bbPos: 50,
    chg3m: -0.05,
    atrPct: 0.01,
    minAtr: 0.04,
    maxAtr: 0.38,
    volRatio: 0.5,
    macroBias: "no",
    yesWinningStrike: false,
  });
  assert.equal(zeroScore, 0);
});

test("reconcileKalshiPositions detects manual opens, updates, and closes immediately across 15m crypto series", () => {
  const current = {
    "KXBTC15M-OLD": { side: "yes" as const, entry_cents: 52, contracts: 5, external: true },
    "KXETH15M-LIVE": { side: "no" as const, entry_cents: 45, contracts: 3, external: true },
    "KXSOL15M-SAME": { side: "yes" as const, entry_cents: 60, contracts: 2, external: false },
  };
  const remote = [
    { ticker: "KXETH15M-LIVE", side: "no" as const, contracts: 8, entry_cents: 47 }, // increased contracts manually
    { ticker: "KXSOL15M-SAME", side: "yes" as const, contracts: 2, entry_cents: 60 }, // unchanged
    { ticker: "KXBTC15M-NEW", side: "yes" as const, contracts: 10, entry_cents: 55 }, // brand new manual Kalshi position
    { ticker: "PRES-2028-OTHER", side: "yes" as const, contracts: 5, entry_cents: 50 }, // unrelated Kalshi market -> ignored
  ];
  const diff = reconcileKalshiPositions(current, remote, ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"]);
  assert.deepEqual(diff.removed, ["KXBTC15M-OLD"]);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].ticker, "KXBTC15M-NEW");
  assert.equal(diff.updated.length, 1);
  assert.equal(diff.updated[0].ticker, "KXETH15M-LIVE");
  assert.equal(diff.updated[0].contracts, 8);
});

test("centsFromMarket treats 0/100 market fields as no resting order (null)", () => {
  // A 0 or 100 on a market field means "no order on this side", not a price.
  assert.equal(centsFromMarket({ yes_bid: 0 }, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid: 100 }, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid: 0, yes_bid_dollars: 0 }, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid: 100, yes_bid_dollars: 1 }, "yes_bid", "yes_bid_dollars"), null);
  // Normal prices pass through, including the 1..99 edges.
  assert.equal(centsFromMarket({ yes_bid: 60 }, "yes_bid", "yes_bid_dollars"), 60);
  assert.equal(centsFromMarket({ yes_bid: 1 }, "yes_bid", "yes_bid_dollars"), 1);
  assert.equal(centsFromMarket({ yes_bid: 99 }, "yes_bid", "yes_bid_dollars"), 99);
  // Dollars fallback still works, and is range-checked the same way.
  assert.equal(centsFromMarket({}, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid_dollars: 0.6 }, "yes_bid", "yes_bid_dollars"), 60);
  assert.equal(centsFromMarket({ yes_bid_dollars: 0 }, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid_dollars: 1 }, "yes_bid", "yes_bid_dollars"), null);
  // Out-of-range values (never executable) also fall through to null.
  assert.equal(centsFromMarket({ yes_bid: 150 }, "yes_bid", "yes_bid_dollars"), null);
  assert.equal(centsFromMarket({ yes_bid: -5 }, "yes_bid", "yes_bid_dollars"), null);
});



