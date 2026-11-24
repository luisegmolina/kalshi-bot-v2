import test from "node:test";
import assert from "node:assert/strict";
import {
  calcNetClosePnlUsd,
  extractTargetPrice,
  marketYesIsAbove,
  parseFillPriceCents,
} from "./botEngine.js";
import {
  computeKellyContracts,
  emaSeries,
  kalshiMakerFeeCents,
  kalshiTakerFeeCents,
  rsiSeries,
  vwapSeries,
} from "./marketAnalyzer.js";
import { authenticateUser, decryptSecret, DEFAULT_CONFIG, encryptSecret, getAdminCredentials, initDb } from "./database.js";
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

test("All 9 calibrated presets satisfy server validation rules and valid prob models", () => {
  assert.equal(PRESET_KEYS.length, 9);
  const validStrats = new Set([
    "ai_quant_hybrid",
    "pro_context",
    "round_winner",
    "smart_15m_automaton",
    "endgame_safe",
    "chop_reversion",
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
    assert.ok(p.poll_interval_sec >= 1 && p.poll_interval_sec <= 300, `Poll interval in ${key}`);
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

