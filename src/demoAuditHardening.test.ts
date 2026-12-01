import test from "node:test";
import assert from "node:assert/strict";
import { analyzeMarket, evaluateModelConsensusGuard } from "./marketAnalyzer.js";
import {
  TradingBot,
  computeIocNoFillCooldownMs,
  planSafeStopLossSlice,
  shouldLogMlInvalidSnapshotWarning,
} from "./botEngine.js";
import { DEFAULT_CONFIG } from "./database.js";

function buildFlatThenDropCandles(count: number, basePrice: number, dropLastCandles = 0) {
  const out = [];
  const startTs = Math.floor(Date.now() / 1000) - count * 60;
  for (let i = 0; i < count; i++) {
    const isDrop = i >= count - dropLastCandles;
    const p = isDrop ? basePrice * (1 - 0.0025 * (i - (count - dropLastCandles) + 1)) : basePrice * (1 + (i % 2 === 0 ? 0.0005 : -0.0002));
    out.push({
      time: startTs + i * 60,
      open: Number(p.toFixed(4)),
      high: Number((p * 1.0008).toFixed(4)),
      low: Number((p * 0.9992).toFixed(4)),
      close: Number(p.toFixed(4)),
      volume: 1000,
    });
  }
  return out;
}

test("Hardening #1: evaluateModelConsensusGuard reproduces and blocks KXNEAR15M #1738 flash-wick trap", () => {
  // Exact numbers observed in user Replay Post-Mortem #1738 (KXNEAR15M-26DEC011315-15)
  const near1738 = evaluateModelConsensusGuard({
    side: "no",
    askCents: 46,
    strategy: "smart_15m_automaton",
    isEndgame: false,
    probModels: {
      gbm_classic: 0.344,
      parkinson_drift: 0.154,
      student_t_jumps: 0.304,
      mean_reversion_ou: 0.99,
      ensemble: 0.423,
      model_confidence: 14,
    },
  });
  assert.equal(near1738.allowed, false);
  assert.equal(near1738.code, "extreme_model_disagreement");
  assert.ok(near1738.spreadPctPts >= 80, `Expected ~84pp spread, got ${near1738.spreadPctPts}`);

  // Direct OU front-contradiction on an underdog NO <= 52c even if model_confidence >= 45
  const ouBlock = evaluateModelConsensusGuard({
    side: "no",
    askCents: 48,
    strategy: "smart_15m_automaton",
    probModels: {
      gbm_classic: 0.42,
      parkinson_drift: 0.39,
      student_t_jumps: 0.41,
      mean_reversion_ou: 0.81,
      ensemble: 0.44,
      model_confidence: 52,
    },
  });
  assert.equal(ouBlock.allowed, false);
  assert.equal(ouBlock.code, "ou_contradicts_underdog");

  // Ensemble floor sanity: buying NO @ 46c when Ensemble says NO is only 48.5% (< 4c edge)
  const ensBlock = evaluateModelConsensusGuard({
    side: "no",
    askCents: 46,
    strategy: "confluence",
    probModels: {
      gbm_classic: 0.48,
      parkinson_drift: 0.46,
      student_t_jumps: 0.49,
      mean_reversion_ou: 0.55,
      ensemble: 0.515,
      model_confidence: 72,
    },
  });
  assert.equal(ensBlock.allowed, false);
  assert.equal(ensBlock.code, "ensemble_underdog_no_edge");

  // Clean aligned trade (e.g. BTC #1723 NO @ 54c with consensus around 35% YES / 65% NO) MUST pass!
  const btc1723Clean = evaluateModelConsensusGuard({
    side: "no",
    askCents: 54,
    strategy: "ai_quant_hybrid",
    probModels: {
      gbm_classic: 0.34,
      parkinson_drift: 0.32,
      student_t_jumps: 0.36,
      mean_reversion_ou: 0.41,
      ensemble: 0.35,
      model_confidence: 74,
    },
  });
  assert.equal(btc1723Clean.allowed, true);
  assert.equal(btc1723Clean.code, "ok");

  // Endgame and mean-reversion strategies remain exempt
  const endgameExempt = evaluateModelConsensusGuard({
    side: "yes",
    askCents: 91,
    strategy: "endgame_safe",
    isEndgame: true,
    probModels: {
      gbm_classic: 0.97,
      parkinson_drift: 0.96,
      student_t_jumps: 0.95,
      mean_reversion_ou: 0.25,
      ensemble: 0.94,
      model_confidence: 30,
    },
  });
  assert.equal(endgameExempt.allowed, true);
  assert.equal(endgameExempt.code, "exempt");
});

test("Hardening #2: smart_15m_automaton Fase 2 blocks underdog (<50c) flash-wick chase and unquoted books", async () => {
  // Simulate NEAR hovering at $3.289 above Strike $3.2817 then poking down to $3.279 for 2 candles,
  // while Kalshi still favors YES (NO ask = 46c, NO bid = 44c)
  const candles = buildFlatThenDropCandles(65, 3.289, 2);
  const cfg = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    strategy_mode: "smart_15m_automaton",
    min_edge_cents: 5,
    max_spread_cents: 6,
    min_atr_pct: 0.01,
    min_price_cents: 25,
    max_price_cents: 75,
  };

  const wickRes = await analyzeMarket({
    candles_override: candles,
    spot_override: 3.279,
    ticker: "KXNEAR15M-26DEC011315-15",
    series_ticker: "KXNEAR15M",
    target_price: 3.2817,
    yes_is_above: true,
    minutes_left: 6.9,
    yes_ask: 56,
    yes_bid: 54,
    no_ask: 46,
    no_bid: 44,
    balance_usd: 100,
    remaining_daily_usd: 50,
    skip_ai: true,
    cfg,
  });
  assert.equal(
    wickRes.decision,
    "wait",
    `Fase 2 must NOT chase underdog NO @ 46c on a flash wick (got ${wickRes.decision}: ${wickRes.reason})`
  );

  // Also verify empty/missing bid book is blocked in Fase 2
  const emptyBookRes = await analyzeMarket({
    candles_override: buildFlatThenDropCandles(65, 60500, 5),
    spot_override: 60250,
    ticker: "KXBTC15M-26DEC011315-15",
    series_ticker: "KXBTC15M",
    target_price: 60450,
    yes_is_above: true,
    minutes_left: 6.5,
    yes_ask: 42,
    yes_bid: null,
    no_ask: 58,
    no_bid: null,
    balance_usd: 100,
    remaining_daily_usd: 50,
    skip_ai: true,
    cfg,
  });
  assert.equal(emptyBookRes.decision, "wait", "Fase 2 must not trade when bid is missing");
});

test("Hardening #3: Progressive IOC no-fill cooldown stops 81x/min Endgame spam loop and resets on fill", () => {
  assert.equal(computeIocNoFillCooldownMs(1, true), 10_000);
  assert.equal(computeIocNoFillCooldownMs(2, true), 22_000);
  assert.equal(computeIocNoFillCooldownMs(3, true), 60_000);
  assert.equal(computeIocNoFillCooldownMs(10, true), 60_000);
  assert.equal(computeIocNoFillCooldownMs(1, false), 8_000);

  const bot = new TradingBot(9991);
  const tk = "KXBTC15M-26DEC011230-30";
  const t0 = 1_700_000_000_000;

  assert.equal(bot.getIocNoFillCooldownRemainingMs(tk, t0), 0);

  const a1 = bot.recordIocNoFillAttempt(tk, true, t0);
  assert.equal(a1.count, 1);
  assert.equal(a1.cooldownMs, 10_000);
  // 1 second later (when the old loop fired 81x), ticker MUST still be in cooldown!
  assert.equal(bot.getIocNoFillCooldownRemainingMs(tk, t0 + 1_000), 9_000);
  // After 10s, cooldown expires
  assert.equal(bot.getIocNoFillCooldownRemainingMs(tk, t0 + 10_001), 0);

  // Second consecutive miss escalates to 22s, third escalates to 60s
  const a2 = bot.recordIocNoFillAttempt(tk, true, t0 + 11_000);
  assert.equal(a2.count, 2);
  assert.equal(a2.cooldownMs, 22_000);

  const a3 = bot.recordIocNoFillAttempt(tk, true, t0 + 34_000);
  assert.equal(a3.count, 3);
  assert.equal(a3.cooldownMs, 60_000);
  assert.ok(bot.getIocNoFillCooldownRemainingMs(tk, t0 + 60_000) > 30_000);

  // Successful fill clears the backoff completely
  bot.clearIocNoFillState(tk);
  assert.equal(bot.getIocNoFillCooldownRemainingMs(tk, t0 + 60_000), 0);
});

test("Hardening #4: planSafeStopLossSlice protects small/medium thin-book SLs from -35c/-39c vacuum sweeps", () => {
  const now = 1_700_000_100_000;

  // Scenario A (reproduces #1615-#1617): 5ct position just had a partial SL fill 1.5s ago that vacuumed bid to 26c
  // (entry 62c, SL 18c -> trigger 44c; bid 26c is 18c below SL trigger!)
  const smallVacuum = planSafeStopLossSlice({
    contracts: 3,
    entryCents: 62,
    slCents: 18,
    currentBid: 26,
    effSlip: 5,
    minutesLeft: 4.5,
    pos: { _last_sl_fill_ms: now - 1_500, _sl_vacuum_hold_done: false },
    nowMs: now,
  });
  assert.equal(smallVacuum.hold, true, "Small thin-book partial SL vacuum must pause up to 3.5s for MM replenishment");

  // Scenario B: Deep underwater single-shot small SL (bid <= slTrigger - 10) caps slippage at <= 3c instead of 5-6c
  const deepSmall = planSafeStopLossSlice({
    contracts: 9,
    entryCents: 46,
    slCents: 16,
    currentBid: 19,
    effSlip: 6,
    minutesLeft: 6.0,
    pos: {},
    nowMs: now,
  });
  assert.equal(deepSmall.hold, false);
  assert.equal(deepSmall.sliceContracts, 9);
  assert.equal(deepSmall.cappedSlip, 3, "Deep underwater SL must cap extra slippage at <= 3c");
});

test("Hardening #5: shouldLogMlInvalidSnapshotWarning quiets dead DEMO books while preserving genuine anomalies", () => {
  // Dead/empty orderbook (like KX5YRRATE / KXUSDMXN in DEMO) -> suppressed
  assert.equal(
    shouldLogMlInvalidSnapshotWarning({
      mode: "demo",
      quoteSource: "empty",
      invalidReason: "yes_quote_missing;yes_bid_missing;yes_ask_missing;no_quote_missing;no_bid_missing;no_ask_missing",
      isPrimarySeries: false,
    }),
    false
  );

  // Secondary DEMO thin altcoin missing one side -> suppressed
  assert.equal(
    shouldLogMlInvalidSnapshotWarning({
      mode: "demo",
      quoteSource: "orderbook",
      invalidReason: "yes_quote_missing;yes_bid_missing;no_quote_missing;no_ask_missing",
      isPrimarySeries: false,
    }),
    false
  );

  // Primary series (KXBTC15M) missing quotes on live orderbook -> STILL logged
  assert.equal(
    shouldLogMlInvalidSnapshotWarning({
      mode: "demo",
      quoteSource: "orderbook",
      invalidReason: "yes_quote_missing;yes_ask_missing;no_quote_missing;no_bid_missing",
      isPrimarySeries: true,
    }),
    true
  );

  // Genuine crossed book / zero spread anomaly -> ALWAYS logged even in DEMO secondary
  assert.equal(
    shouldLogMlInvalidSnapshotWarning({
      mode: "demo",
      quoteSource: "orderbook",
      invalidReason: "yes_quote_crossed_or_out_of_range;zero_spread_while_open",
      isPrimarySeries: false,
    }),
    true
  );
});
