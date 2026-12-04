import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeAllProbModels, type ProbCandle } from "./probModels.js";
import {
  computeRoundTripNetEdgeCents,
  computeSmartMakerEdgeCreditCents,
  evaluateMidRoundGammaStrikeGate,
  evaluatePreEndgameDiscountHarvest,
  planSmartMakerFirstEntry,
} from "./quantBoosters.js";
import {
  ADMIN_AUTO_WINNER_CONFIG_PATCH,
  PRESETS_CFG,
} from "./presets.js";
import { WINNING_BTC_ETH_CONFIG_SETTINGS } from "./configBackup.js";
import { DEFAULT_CONFIG } from "./database.js";
import { validateBotConfigInput } from "./configValidation.js";
import { simulatePreset, type HistCandleLike } from "./backtester.js";

function makeTrendCandles(startPrice: number, stepPerMin: number, count = 40, spread = 18): ProbCandle[] {
  const out: ProbCandle[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = p + stepPerMin;
    out.push({
      open,
      high: Math.max(open, close) + spread * 0.6,
      low: Math.min(open, close) - spread * 0.4,
      close,
      volume: 120 + (i % 7) * 15,
    });
    p = close;
  }
  return out;
}

function buildDeterministicBtcRegimeCandles(rounds = 192): HistCandleLike[] {
  // 192 x 15m rounds = 2 full days of deterministic multi-wave BTC 1m candles + 90 warm-up candles
  // HistCandle.ts is in Unix SECONDS (aligned to 15-minute 900s boundaries)
  const total = rounds * 15 + 90;
  const startTsSec = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
  let seed = 4242;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rand()))) * Math.cos(2 * Math.PI * rand());

  const out: HistCandleLike[] = [];
  let price = 68_000;
  let regimeDrift = 0;
  let volCluster = 0.0007;
  for (let i = 0; i < total; i++) {
    if (i % 45 === 0) {
      const r = rand();
      regimeDrift = r < 0.4 ? 0.00045 : r < 0.8 ? -0.00045 : 0;
      volCluster = 0.00055 + rand() * 0.00065;
    }
    const impulse = i % 15 === 3 || i % 15 === 6 ? regimeDrift * 3.5 : 0;
    const ret = regimeDrift + impulse + gauss() * volCluster;
    const open = price;
    const close = Math.max(10_000, open * Math.exp(ret));
    const wick = open * (0.00025 + rand() * 0.00045);
    out.push({
      ts: startTsSec + i * 60,
      open,
      high: Math.max(open, close) + wick,
      low: Math.min(open, close) - wick,
      close,
      volume: 80 + Math.abs(ret) * 200_000,
    });
    price = close;
  }
  return out;
}

test("Quant Pro v3 #1: L2 Orderbook Imbalance (OBI) applies bounded micro-drift and Ensemble removes 50% OU drag", () => {
  const candles = makeTrendCandles(65_000, 14, 40, 20);
  const baseInputs = {
    price: 65_160,
    targetPrice: 65_080,
    candles,
    minutesLeft: 7.5,
    yesIsAbove: true,
    ema5: 65_145,
    ema15: 65_070,
    vwap: 65_060,
    rsi: 64,
    atrPct: 0.085,
    bbPos: 74,
    chg3mPct: 0.16,
    chg15mPct: 0.34,
    activeModel: "ensemble" as const,
  };

  const neutral = computeAllProbModels({ ...baseInputs, obiImbalance: 0 });
  const bullObi = computeAllProbModels({ ...baseInputs, obiImbalance: 0.65 });
  const bearObi = computeAllProbModels({ ...baseInputs, obiImbalance: -0.65 });
  const basisProne = computeAllProbModels({ ...baseInputs, obiImbalance: 0.85, basisProneFeed: true });

  assert.equal(neutral.regime_hint, "TREND_MOMENTUM");
  assert.ok(bullObi.ensemble > neutral.ensemble + 0.008, "Strong positive OBI must lift ensemble probability");
  assert.ok(bullObi.ensemble - neutral.ensemble <= 0.026, "OBI micro-drift must remain strictly bounded <= +2.5%");
  assert.ok(bearObi.ensemble < neutral.ensemble - 0.008, "Strong negative OBI must dampen ensemble probability");
  assert.equal(basisProne.ensemble, neutral.ensemble, "Basis-prone feeds must skip OBI micro-drift boost");

  // BALANCED_CHOP must no longer apply 50% OU weight (now 18% OU, 42% Student-t)
  const chopRes = computeAllProbModels({
    price: 65_040,
    targetPrice: 65_000,
    candles: makeTrendCandles(64_980, 1, 40, 18),
    minutesLeft: 7.0,
    yesIsAbove: true,
    ema5: 65_025,
    ema15: 65_015,
    vwap: 65_020,
    rsi: 54,
    atrPct: 0.08,
    bbPos: 56,
    chg3mPct: 0.04,
    chg15mPct: 0.08,
    activeModel: "ensemble",
  });
  assert.equal(chopRes.regime_hint, "BALANCED_CHOP");
  const expectedChop =
    0.16 * chopRes.gbm_classic +
    0.24 * chopRes.parkinson_drift +
    0.42 * chopRes.student_t_jumps +
    0.18 * chopRes.mean_reversion_ou;
  assert.ok(
    Math.abs(chopRes.ensemble - expectedChop) < 0.015,
    `BALANCED_CHOP should use 16/24/42/18 weights (got ${chopRes.ensemble} vs ${expectedChop.toFixed(4)})`
  );
});

test("Quant Pro v3 #2: Smart Maker Edge Credit supports 1c tight crypto spreads and Hold-to-Settlement models $0 exit fee", () => {
  // 85% of BTC/ETH books have 1c spread (e.g., 55c bid / 56c ask): Smart Maker must credit Maker savings at best_bid
  const credit1c = computeSmartMakerEdgeCreditCents({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 56,
    bidCents: 55,
    minutesLeft: 6.5,
  });
  assert.ok(credit1c >= 0.8 && credit1c <= 1.4, `Expected 1c spread Smart Maker credit in [0.8, 1.4], got ${credit1c}`);

  const plan1c = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 56,
    bidCents: 55,
    minutesLeft: 2.8,
  });
  assert.equal(plan1c.shouldTryMakerFirst, true);
  assert.equal(plan1c.makerPriceCents, 55, "1c spread posts Post-Only at best_bid");

  // Hold-to-Settlement (tp_cents === 0) incurs $0.00 Kalshi exit fee and 0c exit spread
  const rtSettle = computeRoundTripNetEdgeCents({
    fairProbSide: 0.62,
    entryAskCents: 56,
    spreadCents: 2,
    tpCents: 0,
    exitAtSettlement: true,
    minNetEdgeCents: 2.0,
  });
  assert.equal(rtSettle.exitFeeCents, 0, "Hold-to-Settlement must charge $0 exit fee");
  assert.equal(rtSettle.halfSpreadCents, 0, "Hold-to-Settlement must charge 0c exit half-spread");
  assert.equal(rtSettle.allowsTakerConversion, true, "+6c raw edge must convert cleanly on Hold-to-Settlement");

  // Compare vs legacy double-taker round-trip (which killed valid +6c setups!)
  const rtLegacy = computeRoundTripNetEdgeCents({
    fairProbSide: 0.62,
    entryAskCents: 56,
    spreadCents: 2,
    tpCents: 16,
    exitAtSettlement: false,
    exitIsMaker: false,
    minNetEdgeCents: 5.5,
  });
  assert.equal(rtLegacy.allowsTakerConversion, false, "Legacy double-taker 5.5c threshold starved +6c edges");
  assert.ok(rtSettle.netEdgeCents > rtLegacy.netEdgeCents + 2.0);
});

test("Quant Pro v3 #3: Screenshot BTC scenario (03:30 left, +0.32% above strike, YES 92c) is captured by Pre-Endgame Convergence instead of Gamma Lockout", () => {
  // Exact screenshot numbers: Spot $50,719.77, Target $50,558.25 (+0.32% -> ~3.6x ATR), 03:30 left (3.50m), YES Ask 92c
  const evalPre = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: false,
    hasDelayedBars: false,
    price: 50_719.77,
    targetPrice: 50_558.25,
    yesIsAbove: true,
    minutesLeft: 3.5,
    atrPct: 0.088, // ~$44.6/min -> $161.52 / $44.6 = 3.62x ATR cushion
    atrScale: 1.0,
    chg3mPct: 0.09,
    prevCandleClose: 50_695.0,
    yesAsk: 92,
    noAsk: 9,
    spreadYes: 1,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.965,
  });

  assert.equal(evalPre.isPreEndgameDiscount, true, "Strong +3.6x ATR lead at 03:30 left @ 92c must fire Pre-Endgame Convergence");
  assert.equal(evalPre.side, "yes");
  assert.equal(evalPre.ask, 92);
  assert.ok(evalPre.netYieldCents >= 6.5, `Expected net yield >= 6.5c, got ${evalPre.netYieldCents}`);
  assert.ok(evalPre.cushionAtr >= 2.6, `Expected cushion >= 2.6x ATR, got ${evalPre.cushionAtr}`);

  // Fragile cushion (<2.6x ATR at 3.5m) MUST still be rejected to protect against tail flips
  const rejectedFragile = evaluatePreEndgameDiscountHarvest({
    enabled: true,
    isEliteSeries: true,
    isBasisProneFeed: false,
    hasDelayedBars: false,
    price: 50_620.0,
    targetPrice: 50_558.25, // only ~1.38x ATR
    yesIsAbove: true,
    minutesLeft: 3.5,
    atrPct: 0.088,
    atrScale: 1.0,
    chg3mPct: 0.04,
    prevCandleClose: 50_610.0,
    yesAsk: 82,
    noAsk: 19,
    spreadYes: 1,
    spreadNo: 1,
    maxSpread: 4,
    fairProbYes: 0.89,
  });
  assert.equal(rejectedFragile.side, null, "Fragile <2.6x ATR cushion at 3.5m must be blocked");

  // Mid-round gamma shield defaults now permit entries down to 2.8m with >=0.15x ATR
  const midOk = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "smart_15m_automaton",
    minutesLeft: 3.0,
    price: 50_620,
    targetPrice: 50_558,
    atrPct: 0.09,
  });
  assert.equal(midOk.allowed, true, "Mid-round entry at 3.0m with strong ATR cushion must pass default shield");
});

test("Quant Pro v3 #4: All winning BTC/ETH configs (automata_15m, ADMIN_AUTO_WINNER_CONFIG_PATCH, backup & public JSON) are 100% synced and valid", () => {
  const jsonPath = path.join(process.cwd(), "public", "kalshi-config-ganadora-btc-eth-24x7.json");
  const jsonDoc = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const jsonSettings = jsonDoc.config ?? jsonDoc.settings ?? jsonDoc;

  const sources = [
    { name: "PRESETS_CFG.automata_15m", cfg: PRESETS_CFG.automata_15m },
    { name: "ADMIN_AUTO_WINNER_CONFIG_PATCH", cfg: ADMIN_AUTO_WINNER_CONFIG_PATCH },
    { name: "WINNING_BTC_ETH_CONFIG_SETTINGS", cfg: WINNING_BTC_ETH_CONFIG_SETTINGS },
    { name: "public/kalshi-config-ganadora-btc-eth-24x7.json", cfg: jsonSettings },
  ];

  for (const src of sources) {
    assert.equal(src.cfg.strategy_mode, "smart_15m_automaton", `${src.name} strategy_mode`);
    assert.equal(src.cfg.prob_model, "ensemble", `${src.name} prob_model`);
    assert.equal(src.cfg.tp_cents, 0, `${src.name} tp_cents must be 0 (Hold-to-Settlement $0 exit fee)`);
    assert.equal(src.cfg.sl_cents, 18, `${src.name} sl_cents must be 18 (Hard Catastrophe SL)`);
    assert.equal(src.cfg.min_price_cents, 36, `${src.name} min_price_cents`);
    assert.equal(src.cfg.max_price_cents, 76, `${src.name} max_price_cents`);
    assert.equal(src.cfg.min_minutes_left, 2.8, `${src.name} min_minutes_left`);
    assert.equal(src.cfg.max_minutes_left, 13.8, `${src.name} max_minutes_left`);
    assert.equal(src.cfg.pre_endgame_discount_enabled, 1, `${src.name} pre_endgame_discount_enabled`);
    assert.equal(src.cfg.auto_endgame_harvest, 1, `${src.name} auto_endgame_harvest`);
    assert.equal(src.cfg.elastic_tp_enabled, 0, `${src.name} elastic_tp_enabled`);
    assert.equal(src.cfg.max_trades_per_market, 2, `${src.name} max_trades_per_market`);

    const err = validateBotConfigInput({ ...DEFAULT_CONFIG, ...src.cfg } as any);
    assert.equal(err, null, `${src.name} must pass full server validation (got: ${err})`);
  }
});

test("Quant Pro v3 #5: Deterministic multi-regime BTC 15m backtest confirms Hold-to-Settlement asymmetry and outperforms legacy config", () => {
  const candles = buildDeterministicBtcRegimeCandles(192);
  const simV3 = simulatePreset(
    candles,
    {
      ...DEFAULT_CONFIG,
      ...PRESETS_CFG.automata_15m,
      series_ticker: "KXBTC15M",
      strategy_mode: "smart_15m_automaton",
    },
    10,
    500
  );
  const simLegacy = simulatePreset(
    candles,
    {
      ...DEFAULT_CONFIG,
      ...PRESETS_CFG.automata_15m,
      series_ticker: "KXBTC15M",
      strategy_mode: "smart_15m_automaton",
      tp_cents: 16,
      sl_cents: 14,
      min_price_cents: 38,
      max_price_cents: 68,
      min_minutes_left: 4.0,
      midround_min_minutes: 4.0,
      midround_min_strike_atr: 0.25,
      pre_endgame_discount_enabled: 0,
      max_trades_per_market: 1,
    },
    10,
    500
  );

  assert.ok(simV3.trades >= 8, `Quant Pro v3 must be active across 192 rounds (got ${simV3.trades} trades)`);
  assert.ok(simV3.net_pnl > 0, `Expected positive Net PnL after Kalshi fees, got $${simV3.net_pnl}`);
  assert.ok(simV3.profit_factor >= 1.3, `Expected Profit Factor >= 1.3 even at ~50% WR, got ${simV3.profit_factor}`);
  assert.ok(simV3.exits.SETTLE >= 3, `Expected winners held to $1.00 Settlement ($0 exit fee), got ${simV3.exits.SETTLE}`);
  assert.ok(
    simV3.net_pnl > simLegacy.net_pnl,
    `Quant Pro v3 ($${simV3.net_pnl}) must outperform legacy TP16/SL14 ($${simLegacy.net_pnl})`
  );
});
