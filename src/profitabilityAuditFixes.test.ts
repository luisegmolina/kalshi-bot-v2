import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  TradingBot,
  botManager,
  computeTargetShard0Ratio,
  shouldAllowPostMakerIocFallback,
  evaluateStrikeShieldDecision,
} from "./botEngine.js";
import { DEFAULT_CONFIG, resetInMemoryDbForTest, initDb } from "./database.js";
import {
  computeEndgameQualityBankrollPct,
  applyEndgameSizeMultiplier,
} from "./quantBoosters.js";
import {
  evaluateQuantDecisionIntelligence,
  evaluateEvOptimalProfitHarvest,
} from "./quantDecisionIntelligence.js";
import { sanitizeTelemetryString } from "./telemetryRecorder.js";
import { PRESETS_CFG, ADMIN_AUTO_WINNER_CONFIG_PATCH } from "./presets.js";
import { WINNING_BTC_ETH_CONFIG_SETTINGS } from "./configBackup.js";
import { validateBotConfigInput } from "./configValidation.js";
import { analyzeMarket } from "./marketAnalyzer.js";

test("Audit Fix #1: computeTargetShard0Ratio & runPreEndgameShardRebalanceCheck stop stranding crypto bankroll on Shard #0", async () => {
  assert.equal(computeTargetShard0Ratio(["KXBTC15M", "KXETH15M"]), 0.0);
  assert.equal(computeTargetShard0Ratio(["KXWTI15M", "KXGOLD15M"]), 1.0);
  assert.equal(computeTargetShard0Ratio(["KXBTC15M", "KXWTI15M"]), 0.55);
  assert.equal(computeTargetShard0Ratio([]), 0.0);

  resetInMemoryDbForTest();
  initDb();
  botManager.resetForTest();
  try {
    const bot = new TradingBot(9101);
    const transfers: Array<{ from: number; to: number; amt: number }> = [];
    const mockClient: any = {
      lastBalanceDetails: {
        shards: [
          { exchange_index: 0, balance_usd: 82.38 },
          { exchange_index: 2, balance_usd: 53.44 },
        ],
      },
      transferBetweenShards: async (from: number, to: number, amt: number) => {
        transfers.push({ from, to, amt });
        return { ok: true, transferred_usd: amt };
      },
    };
    const res = await bot.runPreEndgameShardRebalanceCheck(
      mockClient,
      {
        user_id: 9101,
        ...DEFAULT_CONFIG,
        multi_series_scan: 1,
        enabled_series: ["KXBTC15M", "KXETH15M"],
      },
      3.0,
      Date.now()
    );
    assert.equal(res.rebalanced, true);
    assert.equal(res.from_shard, 0);
    assert.equal(res.to_shard, 2);
    assert.equal(res.transferred_usd, 82.38);
    assert.deepEqual(transfers, [{ from: 0, to: 2, amt: 82.38 }]);

    // When both crypto and macro series are active, 55%/45% stays within tolerance and avoids churning
    const botMixed = new TradingBot(9102);
    const mixedRes = await botMixed.runPreEndgameShardRebalanceCheck(
      mockClient,
      {
        user_id: 9102,
        ...DEFAULT_CONFIG,
        multi_series_scan: 1,
        enabled_series: ["KXBTC15M", "KXWTI15M"],
      },
      3.0,
      Date.now()
    );
    assert.equal(mixedRes.rebalanced, false);
    assert.equal(transfers.length, 1);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("Audit Fix #2: Hardened Endgame 1:30 <=10% cap & Pre-Endgame <=2.5% cap prevent #3052-style concentration", () => {
  const aPlus = computeEndgameQualityBankrollPct({ cushionAtr: 4.2, askCents: 89 });
  assert.ok(aPlus.orderSizePct <= 10, `A+ Endgame orderSizePct ${aPlus.orderSizePct} must be <= 10%`);
  assert.ok(aPlus.maxCapPct <= 10, `A+ Endgame maxCapPct ${aPlus.maxCapPct} must be <= 10%`);

  const scaledMax = applyEndgameSizeMultiplier(aPlus, 4.0);
  assert.equal(scaledMax.maxCapPct, 10);
  assert.equal(scaledMax.orderSizePct, 10);

  const preCrypto = applyEndgameSizeMultiplier(aPlus, 1.5, {
    isPreEndgame: true,
    isBasisProne: false,
    baseOrderSizePct: 2.5,
  });
  assert.ok(preCrypto.maxCapPct <= 2.5);
  assert.ok(preCrypto.orderSizePct <= 2.5);

  const preBasis = applyEndgameSizeMultiplier(aPlus, 1.5, {
    isPreEndgame: true,
    isBasisProne: true,
    baseOrderSizePct: 2.5,
  });
  assert.ok(preBasis.maxCapPct <= 2.0);
  assert.ok(preBasis.orderSizePct <= 2.0);
});

test("Audit Fix #3: Pre-Endgame (<86c) emergency stop cuts losses at -0.10x ATR / -14c while Endgame 1:30 (>=86c) keeps -0.30x ATR / -18c", () => {
  const nowMs = Date.now();
  const baseSpot = {
    ticker: "KXBTC15M-26DEC191900-00",
    spotPrice: 99985,
    targetPrice: 100000,
    yesIsAbove: true,
    atrPct: 0.1, // $100 ATR -> -$15 = -0.15x ATR
    atrScale: 1.0,
    updatedMs: nowMs,
    sourceCount: 2,
  };

  // Pre-Endgame entry @ 83c (#3108 pattern): down -15c @ 68c and losing by -0.15x ATR -> MUST fire emergency SL!
  const preEgStop = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, is_endgame: true, entry_cents: 83, sl_cents: 0 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 0 },
    spotCtx: baseSpot,
    minutesLeft: 2.0,
    currentBid: 68,
    ticker: baseSpot.ticker,
    nowMs,
  });
  assert.equal(preEgStop.overrideTrigger, "SL");
  assert.equal(preEgStop.shielded, false);

  // Standard Endgame 1:30 entry @ 90c: same -0.15x ATR & -15c drop -> stays shielded (waits for -0.30x ATR & >=18c drop)
  const egHold = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, is_endgame: true, entry_cents: 90, sl_cents: 0 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 0 },
    spotCtx: baseSpot,
    minutesLeft: 1.1,
    currentBid: 75,
    ticker: baseSpot.ticker,
    nowMs,
  });
  assert.equal(egHold.overrideTrigger, null);
  assert.equal(egHold.shielded, true);
});

test("Audit Fix #4: Anti-chase Smart Maker IOC fallback blocks #29785->#29787 upward chase (68c maker -> 70c taker)", () => {
  // Exact live sequence: planned 69c, maker rested at 68c, timed out, live ask jumped to 70c -> MUST BLOCK
  const chaseBlocked = shouldAllowPostMakerIocFallback({
    plannedAsk: 69,
    makerPriceCents: 68,
    liveAsk: 70,
    isEndgame: false,
  });
  assert.equal(chaseBlocked.allowed, false);
  assert.match(String(chaseBlocked.reason || ""), /Anti-chase/i);

  // Same-price fill allowed when ask stayed <= plannedAsk and <= maker+1c
  const flatAllowed = shouldAllowPostMakerIocFallback({
    plannedAsk: 69,
    makerPriceCents: 68,
    liveAsk: 69,
    isEndgame: false,
  });
  assert.equal(flatAllowed.allowed, true);

  // Static 3c spread (bid 57, maker 58, planned & live ask 60) -> NO upward drift, allowed for multi-leg completion
  const staticSpreadAllowed = shouldAllowPostMakerIocFallback({
    plannedAsk: 60,
    makerPriceCents: 58,
    liveAsk: 60,
    isEndgame: false,
  });
  assert.equal(staticSpreadAllowed.allowed, true);
});

test("Audit Fix #5: QDI rejects low-quality weekend chop (score < 52) and EV-Harvest holds mid-round winners to $1.00", () => {
  // Saturday 14:00 Chicago (20:00 UTC on 2026-12-19) with rich candles, mediocre edge & weak flow -> MUST REJECT (score < 52)
  const saturdayUtcMs = Date.parse("2026-12-19T20:00:00.000Z");
  const wkndCandles = Array.from({ length: 10 }, (_, i) => ({
    time: Math.floor(saturdayUtcMs / 1000) - (10 - i) * 60,
    open: 100025 - i * 1,
    high: 100040 - i * 1,
    low: 100010 - i * 1,
    close: 100020 - i * 1,
    volume: 10,
  }));
  const wknd = evaluateQuantDecisionIntelligence({
    enabled: true,
    isEndgame: false,
    side: "yes",
    spotPrice: 100020,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 7.0,
    yesBid: 60,
    yesAsk: 62,
    noBid: 38,
    noAsk: 40,
    fairSideProb: 0.72,
    edgeCents: 10,
    minEdgeCents: 10,
    atrPct: 0.08,
    candles: wkndCandles,
    nowMs: saturdayUtcMs,
  });
  assert.equal(wknd.session.session, "weekend");
  assert.equal(wknd.applied, true);
  assert.equal(wknd.allowed, false);
  assert.equal(wknd.tier, "REJECT");

  // EV-Harvest holds 90c winner in moderate burst (1.50x) instead of churning taker exit fees
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      tpCents: 0,
      minutesLeft: 5.5,
      entryCents: 62,
      currentBidCents: 90,
      fairSideProb: 0.90,
      volBurstRatio: 1.5,
    }).shouldHarvest,
    false
  );
  // Fires when >= 95c and Exit EV beats Hold EV - 0.5c
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      tpCents: 0,
      minutesLeft: 5.5,
      entryCents: 62,
      currentBidCents: 95,
      fairSideProb: 0.945,
      volBurstRatio: 1.0,
    }).shouldHarvest,
    true
  );
});

test("Audit Fix #6: sanitizeTelemetryString preserves REST order UUID paths while still redacting real secrets", () => {
  const pathLine = "KALSHI DELETE /trade-api/v2/portfolio/orders/efd2bc7c-9ce2-4014-ae4a-d3dc92ef5233?ticker=KXBTC15M";
  const secretBlob = crypto.randomBytes(64).toString("base64");
  const cleaned = sanitizeTelemetryString(`${pathLine} | secret=${secretBlob}`, 2000);

  assert.ok(cleaned.includes("/trade-api/v2/portfolio/orders/efd2bc7c-9ce2-4014-ae4a-d3dc92ef5233"));
  assert.ok(!cleaned.includes(secretBlob));
  assert.ok(cleaned.includes("[REDACTED_B64_SECRET]"));
});

test("Audit Fix #7: All synchronized winning configs pass validation and enforce calibrated live-audit guardrails", () => {
  const jsonPath = path.join(process.cwd(), "public", "kalshi-config-ganadora-btc-eth-24x7.json");
  const jsonDoc = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const configs = [
    PRESETS_CFG.automata_15m,
    ADMIN_AUTO_WINNER_CONFIG_PATCH,
    WINNING_BTC_ETH_CONFIG_SETTINGS,
    jsonDoc.config,
    jsonDoc.custom_presets[0].settings,
  ];
  for (const cfg of configs) {
    assert.equal(cfg.max_price_cents, 66);
    assert.equal(cfg.min_edge_cents, 10);
    assert.equal(cfg.max_minutes_left, 11.0);
    assert.equal(cfg.pre_endgame_discount_enabled, 0);
    assert.equal(cfg.weekend_auto_schedule, 1);
    if ("endgame_size_mult" in cfg && cfg.endgame_size_mult !== undefined) {
      assert.equal(cfg.endgame_size_mult, 0.8);
    }
    assert.equal(cfg.auto_endgame_harvest, 1);
    assert.equal(validateBotConfigInput({ ...DEFAULT_CONFIG, ...cfg } as any), null);
  }
});

test("Audit Fix #8: smart_15m_automaton Fase 1 requires >=2/4 confluence even when macro 60m aligns", async () => {
  const closes = Array.from({ length: 65 }, (_, i) => 100000 + i * 2);
  const candles = closes.map((c, idx) => ({
    time: 1700000000 + idx * 60,
    open: c - 1,
    high: c + 2,
    low: c - 2,
    close: c,
    volume: 100,
  }));
  // Make the last 3m flat/pulling back below recent average while still barely > target
  candles[candles.length - 1].close = 100095;
  candles[candles.length - 1].low = 100090;
  const result = await analyzeMarket({
    series_ticker: "KXBTC15M",
    ticker: "KXBTC15M-26DEC191915-15",
    cfg: {
      ...DEFAULT_CONFIG,
      strategy_mode: "smart_15m_automaton",
      prob_model: "ensemble",
      min_price_cents: 50,
      max_price_cents: 66,
      min_edge_cents: 5,
      max_minutes_left: 11.0,
      min_minutes_left: 2.8,
      max_spread_cents: 4,
    } as any,
    target_price: 100000,
    yes_is_above: true,
    minutes_left: 10.5,
    yes_bid: 55,
    yes_ask: 56,
    no_bid: 44,
    no_ask: 45,
    balance_usd: 150,
    remaining_daily_usd: 100,
    skip_ai: true,
    candles_override: candles,
    spot_override: 100095,
    spot_sources_override: 2,
  });
  // Verify Fase 1 macro-aligned condition source enforces >=2/4 confluence AND weak entry waits
  assert.ok(result.decision === "wait" || (result.confluence_score ?? 0) >= 2);
});
