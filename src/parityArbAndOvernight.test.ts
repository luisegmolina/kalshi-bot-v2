import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { DEFAULT_CONFIG, getConfig, saveConfig, type BotConfig } from "./database.js";
import { validateBotConfigInput, sanitizeCustomPresetSettings } from "./configValidation.js";
import { KalshiClient } from "./kalshiClient.js";
import { TradingBot } from "./botEngine.js";
import {
  buildStrategyClientOrderPrefix,
  computeMaxSafeSecondLegAsk,
  evaluateOvernightEntryGate,
  evaluateOvernightWindow,
  evaluateParityArbOpportunity,
  extractTopAskLiquidity,
} from "./parityArbAndOvernight.js";

test("Parity Arb #1: Asymmetric Kalshi fee math filters false arbs and accepts guaranteed net-positive YES+NO pairs", () => {
  const deepBook = {
    yes_levels: [[54, 40]] as Array<[number, number]>, // implies NO ask @ 46c with 40ct
    no_levels: [[55, 25]] as Array<[number, number]>, // implies YES ask @ 45c with 25ct
  };

  // 1) YES 45c + NO 46c = 91c -> gross +9c, fees ~3.48c -> net ~+5.52c/ct -> ELIGIBLE
  const goodOpp = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXBTC15M-26DEC011200-00",
    minutesLeft: 1.2, // Phase 3 (last 2m): Parity Arb stays active!
    yesAskCents: 45,
    noAskCents: 46,
    orderbook: deepBook,
    balanceUsd: 500,
    allocationPct: 20,
    maxCombinedCents: 96,
  });
  assert.equal(goodOpp.eligible, true, `Expected 45+46=91c pair to be eligible, got: ${goodOpp.reason}`);
  assert.equal(goodOpp.combinedAskCents, 91);
  assert.ok(goodOpp.netProfitCentsPerCt >= 5.0);
  // YES has 25ct vs NO 40ct -> MUST pick YES (least liquid leg) FIRST!
  assert.equal(goodOpp.firstLegSide, "yes");
  assert.equal(goodOpp.secondLegSide, "no");
  assert.equal(goodOpp.plannedContracts, 25); // 25 * ~$0.945 = $23.62 <= $100 (20% of $500)

  // 2) YES 48c + NO 48c = 96c -> gross 4c, symmetric middle taker fees ~1.75+1.75=3.50c -> net 0.50c < 1.0c -> REJECTED!
  const midFeeTrap = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXBTC15M-26DEC011200-00",
    minutesLeft: 8.0,
    yesAskCents: 48,
    noAskCents: 48,
    orderbook: {
      yes_levels: [[52, 50]],
      no_levels: [[52, 50]],
    },
    balanceUsd: 500,
    allocationPct: 20,
    maxCombinedCents: 96,
    minNetProfitCents: 1.0,
  });
  assert.equal(midFeeTrap.eligible, false, "48c+48c=96c must be rejected when middle taker fees leave <1c net");
  assert.ok(midFeeTrap.reason.includes("net_after_fees_too_low"));

  // 3) Extreme asymmetric quotes: YES 14c + NO 81c = 95c -> low extreme fees (~0.84c + 1.08c = 1.92c) -> net +3.08c -> ELIGIBLE!
  const extremeArb = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXETH15M-26DEC011200-00",
    minutesLeft: 5.0,
    yesAskCents: 14,
    noAskCents: 81,
    orderbook: {
      yes_levels: [[19, 10]], // NO ask @ 81c has 10ct (LESS liquid)
      no_levels: [[86, 60]], // YES ask @ 14c has 60ct
    },
    balanceUsd: 500,
    allocationPct: 20,
    maxCombinedCents: 96,
  });
  assert.equal(extremeArb.eligible, true, `Expected asymmetric extreme 14c+81c=95c to pass, got: ${extremeArb.reason}`);
  assert.equal(extremeArb.firstLegSide, "no", "NO leg (10ct) is thinner than YES leg (60ct) so NO must fire first");
  assert.equal(extremeArb.plannedContracts, 10);

  // 4) Above cap (97c > 96c) -> REJECTED
  const aboveCap = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXBTC15M-26DEC011200-00",
    minutesLeft: 7.0,
    yesAskCents: 48,
    noAskCents: 49,
    orderbook: { yes_levels: [[51, 50]], no_levels: [[52, 50]] },
    balanceUsd: 500,
    maxCombinedCents: 96,
  });
  assert.equal(aboveCap.eligible, false);
  assert.ok(aboveCap.reason.includes("combined_above_threshold"));

  // 5) Dedicated 20% allocation bucket cap ($500 * 20% = $100; with $85 already allocated, only $15 left)
  const bucketCapped = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXSOL15M-26DEC011200-00",
    minutesLeft: 6.0,
    yesAskCents: 45,
    noAskCents: 46,
    orderbook: { yes_levels: [[54, 200]], no_levels: [[55, 200]] },
    balanceUsd: 500,
    allocationPct: 20,
    currentlyAllocatedArbUsd: 85,
  });
  assert.equal(bucketCapped.eligible, true);
  assert.ok(bucketCapped.estimatedCostUsd <= 15.05, `Expected remaining arb bucket <= $15, got $${bucketCapped.estimatedCostUsd}`);
  assert.ok(bucketCapped.plannedContracts >= 10 && bucketCapped.plannedContracts <= 16);

  // 6) Missing L2 book or < 15s left -> REJECTED cleanly
  const noBook = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXBTC15M-26DEC011200-00",
    minutesLeft: 5.0,
    yesAskCents: 44,
    noAskCents: 45,
    orderbook: null,
    balanceUsd: 500,
  });
  assert.equal(noBook.eligible, false);
  assert.equal(noBook.reason, "missing_l2_orderbook_depth");

  const tooLate = evaluateParityArbOpportunity({
    enabled: true,
    ticker: "KXBTC15M-26DEC011200-00",
    minutesLeft: 0.15,
    yesAskCents: 44,
    noAskCents: 45,
    orderbook: deepBook,
    balanceUsd: 500,
  });
  assert.equal(tooLate.eligible, false);
  assert.equal(tooLate.reason, "too_close_to_expiry");
});

test("Parity Arb #2: Atomic 2-leg execution handles full fill, partial Leg-1 matching, Leg-1 zero-fill abort, Leg-2 unwind, mutex, and separate arb_ inventory", async () => {
  const uid = 9981;
  const bot = new TradingBot(uid);
  const cfg: BotConfig = { user_id: uid, ...DEFAULT_CONFIG, mode: "demo", parity_arb_enabled: 1 };

  const makeOpp = (ticker: string) =>
    evaluateParityArbOpportunity({
      enabled: true,
      ticker,
      minutesLeft: 4.5,
      yesAskCents: 45,
      noAskCents: 46,
      orderbook: {
        yes_levels: [[54, 40]], // NO ask @ 46c (40ct)
        no_levels: [[55, 15]], // YES ask @ 45c (15ct -> firstLegSide = yes)
      },
      balanceUsd: 500,
      allocationPct: 20,
    });

  // Scenario A: Partial fill on Leg 1 (9/15) -> Leg 2 MUST request EXACTLY 9 contracts with `arb_` prefix,
  // and position MUST reside in `parityArbPositions` (NOT `openPositions`)!
  const callsA: Array<{ side: string; count: number; price: number; prefix?: string }> = [];
  const clientA: any = {
    placeLimitOrder: async (
      _tk: string,
      side: string,
      count: number,
      price: number,
      _slip: number,
      prefix?: string
    ) => {
      callsA.push({ side, count, price, prefix });
      const cid = `${prefix || ""}${callsA.length}`;
      if (callsA.length === 1) {
        return { filled: 9, avg_price_cents: 45, client_order_id: cid };
      }
      return { filled: count, avg_price_cents: 46, client_order_id: cid };
    },
    sellPosition: async () => ({ filled: 0, avg_price_cents: 44 }),
  };

  const tkA = "KXBTC15M-26DEC011215-15";
  const oppA = makeOpp(tkA);
  const resA = await bot.executeParityArbPair(clientA, cfg, oppA, new Date(Date.now() + 270_000).toISOString());
  assert.equal(resA.executed, true);
  assert.equal(resA.matchedContracts, 9);
  assert.equal(resA.unhedgedContracts, 0);
  assert.equal(callsA.length, 2);
  assert.equal(callsA[0].side, "yes");
  assert.equal(callsA[0].count, 15);
  assert.equal(callsA[0].prefix, "arb_");
  assert.equal(callsA[1].side, "no");
  assert.equal(callsA[1].count, 9, "Leg 2 MUST match exact Leg 1 filled quantity (9), never planned (15)");
  assert.equal(callsA[1].prefix, "arb_");
  assert.ok(resA.leg1ClientOrderId.startsWith("arb_"));
  assert.ok(resA.leg2ClientOrderId.startsWith("arb_"));
  assert.ok(resA.lockedNetProfitUsd > 0.45);
  assert.equal(bot.parityArbPositions.has(tkA), true, "Matched arb pair stored in dedicated parityArbPositions");
  assert.equal(bot.openPositions[tkA], undefined, "Parity arb pair MUST NOT pollute directional openPositions");

  // Mutex / duplicate prevention on already-hedged ticker
  const dupRes = await bot.executeParityArbPair(clientA, cfg, oppA);
  assert.equal(dupRes.executed, false);
  assert.equal(dupRes.reason, "mutex_or_position_exists");

  // Verify syncExternalPositions skips hedged parityArbPositions so Kalshi import cannot inject it into directional SL/TP!
  await bot.syncExternalPositions(
    clientA,
    cfg,
    [{ ticker: tkA, side: "yes", contracts: 9, entry_cents: 45 }],
    true
  );
  assert.equal(bot.openPositions[tkA], undefined, "syncExternalPositions must ignore hedged parityArbPositions tickers");

  // Scenario B: Leg 1 gets 0 fill -> abort immediately without sending Leg 2!
  let legCountB = 0;
  const clientB: any = {
    placeLimitOrder: async () => {
      legCountB++;
      return { filled: 0, avg_price_cents: 45, client_order_id: "arb_zero" };
    },
    sellPosition: async () => {
      throw new Error("sellPosition should not be called when Leg 1 filled 0");
    },
  };
  const resB = await bot.executeParityArbPair(clientB, cfg, makeOpp("KXETH15M-26DEC011215-15"));
  assert.equal(resB.executed, false);
  assert.equal(resB.reason, "leg1_no_fill");
  assert.equal(legCountB, 1, "Must NEVER send Leg 2 if Leg 1 filled 0");

  // Scenario C: Leg 1 fills 10, Leg 2 fills only 4 -> matched=4 locked, excess 6 immediately unwound via sellPosition!
  const unwindCallsC: Array<{ side: string; count: number }> = [];
  let legIdxC = 0;
  const clientC: any = {
    placeLimitOrder: async (_tk: string, _side: string, _count: number, price: number, _slip: number, prefix?: string) => {
      legIdxC++;
      return {
        filled: legIdxC === 1 ? 10 : 4,
        avg_price_cents: price,
        client_order_id: `${prefix || ""}c${legIdxC}`,
      };
    },
    sellPosition: async (_tk: string, side: string, count: number) => {
      unwindCallsC.push({ side, count });
      return { filled: count, avg_price_cents: 44 };
    },
  };
  const tkC = "KXSOL15M-26DEC011215-15";
  const resC = await bot.executeParityArbPair(clientC, cfg, makeOpp(tkC));
  assert.equal(resC.executed, true);
  assert.equal(resC.matchedContracts, 4);
  assert.equal(resC.unhedgedContracts, 6);
  assert.equal(resC.unwoundContracts, 6);
  assert.equal(unwindCallsC.length, 1);
  assert.equal(unwindCallsC[0].side, "yes");
  assert.equal(unwindCallsC[0].count, 6);
  assert.equal(bot.parityArbPositions.get(tkC)?.contracts, 4);
});

test("Overnight Guard #3: Detects exact 00:00–06:00 America/New_York window (EST & EDT) and enforces overnight risk rules", () => {
  // Winter EST (UTC-5): December 1, 2026
  const est2359 = Date.parse("2026-12-01T04:59:00.000Z"); // 23:59 EST (Nov 30) -> Normal
  const est0000 = Date.parse("2026-12-01T05:00:00.000Z"); // 00:00 EST -> ACTIVE
  const est0330 = Date.parse("2026-12-01T08:30:00.000Z"); // 03:30 EST -> ACTIVE
  const est0559 = Date.parse("2026-12-01T10:59:00.000Z"); // 05:59 EST -> ACTIVE
  const est0600 = Date.parse("2026-12-01T11:00:00.000Z"); // 06:00 EST -> Normal

  assert.equal(evaluateOvernightWindow(true, est2359).active, false);
  assert.equal(evaluateOvernightWindow(true, est0000).active, true);
  assert.equal(evaluateOvernightWindow(true, est0330).active, true);
  assert.equal(evaluateOvernightWindow(true, est0559).active, true);
  assert.equal(evaluateOvernightWindow(true, est0600).active, false);

  // Summer EDT (UTC-4): July 15, 2026
  const edt0200 = Date.parse("2026-07-15T06:00:00.000Z"); // 02:00 EDT -> ACTIVE
  const edt0600 = Date.parse("2026-07-15T10:00:00.000Z"); // 06:00 EDT -> Normal
  assert.equal(evaluateOvernightWindow(true, edt0200).active, true);
  assert.equal(evaluateOvernightWindow(true, edt0600).active, false);

  // Disabled flag always stays inactive
  assert.equal(evaluateOvernightWindow(false, est0330).active, false);

  const deepBook = { no_levels: [[40, 30]] as Array<[number, number]> }; // YES ask @ 60c has 30ct
  const thinBook = { no_levels: [[40, 6]] as Array<[number, number]> }; // YES ask @ 60c has only 6ct (< 15ct)

  // 1) Pure Momentum (`round_winner`) is PAUSED during 00:00–06:00 ET
  const momBlock = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "round_winner",
    isEndgame: false,
    candEdgeCents: 10,
    configuredMinEdgeCents: 6,
    spreadCents: 2,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 60,
    orderbook: deepBook,
  });
  assert.equal(momBlock.allowed, false);
  assert.equal(momBlock.reasonCode, "overnight_momentum_paused");

  // 2) Thin L2 book (< 15ct) is BLOCKED overnight
  const thinBlock = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "ai_quant_hybrid",
    isEndgame: false,
    candEdgeCents: 9,
    configuredMinEdgeCents: 6,
    spreadCents: 2,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 60,
    orderbook: thinBook,
  });
  assert.equal(thinBlock.allowed, false);
  assert.equal(thinBlock.reasonCode, "overnight_thin_book");

  // 3) Wide spread (> 3c on crypto) is BLOCKED overnight
  const spreadBlock = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "ai_quant_hybrid",
    isEndgame: false,
    candEdgeCents: 9,
    configuredMinEdgeCents: 6,
    spreadCents: 4,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 60,
    orderbook: deepBook,
  });
  assert.equal(spreadBlock.allowed, false);
  assert.equal(spreadBlock.reasonCode, "overnight_spread_too_wide");

  // 4) Weak edge (+6.5c < 6.0 + 1.5 = 7.5c) is BLOCKED overnight
  const weakEdgeBlock = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "ai_quant_hybrid",
    isEndgame: false,
    candEdgeCents: 6.5,
    configuredMinEdgeCents: 6,
    spreadCents: 2,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 60,
    orderbook: deepBook,
  });
  assert.equal(weakEdgeBlock.allowed, false);
  assert.equal(weakEdgeBlock.reasonCode, "overnight_edge_too_low");

  // 5) High-conviction Spot +EV (+8.5c, spread 2c, depth 30ct) PASSES overnight with 50% size reduction
  const spotOk = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "ai_quant_hybrid",
    isEndgame: false,
    candEdgeCents: 8.5,
    configuredMinEdgeCents: 6,
    spreadCents: 2,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 60,
    orderbook: deepBook,
  });
  assert.equal(spotOk.allowed, true);
  assert.equal(spotOk.sizeMult, 0.5);

  // 6) Priority strategies (Parity Arb & Endgame 1:30) NEVER get blocked or downsized overnight
  const endgamePriority = evaluateOvernightEntryGate({
    enabled: true,
    nowMs: est0330,
    strategyMode: "round_winner",
    isEndgame: true,
    candEdgeCents: 3,
    configuredMinEdgeCents: 6,
    spreadCents: 4,
    configuredMaxSpreadCents: 4,
    side: "yes",
    askCents: 92,
    orderbook: thinBook,
  });
  assert.equal(endgamePriority.allowed, true);
  assert.equal(endgamePriority.sizeMult, 1.0);
});

test("Parity Arb & Overnight #4: KalshiClient client_order_id prefix, DB persistence, config validation, and UI wiring", async () => {
  // 1) KalshiClient attaches `arb_` prefix to outbound client_order_id
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const kc = new KalshiClient("k-arb-test", privateKey, "demo");
  let capturedCid = "";
  (kc as any).request = async (_m: string, _p: string, body: any) => {
    capturedCid = String(body?.client_order_id || "");
    return { order: { order_id: "o-arb-1", client_order_id: capturedCid, fill_count_fp: "5.00", status: "executed" } };
  };
  const orderRes = await kc.placeLimitOrder(
    "KXBTC15M-26DEC011215-15",
    "yes",
    5,
    45,
    0,
    buildStrategyClientOrderPrefix("arb")
  );
  assert.ok(capturedCid.startsWith("arb_"), `Expected outbound client_order_id to start with arb_, got ${capturedCid}`);
  assert.equal(orderRes.client_order_id, capturedCid);

  // 2) DB saveConfig / getConfig persistence & custom preset sanitization
  const uidCfg = 9982;
  saveConfig(
    {
      parity_arb_enabled: 1,
      parity_arb_max_combined_cents: 95,
      parity_arb_allocation_pct: 25,
      overnight_guard_enabled: 1,
    },
    uidCfg
  );
  const loaded = getConfig(uidCfg);
  assert.equal(loaded.parity_arb_enabled, 1);
  assert.equal(loaded.parity_arb_max_combined_cents, 95);
  assert.equal(loaded.parity_arb_allocation_pct, 25);
  assert.equal(loaded.overnight_guard_enabled, 1);

  const sanitized = sanitizeCustomPresetSettings(loaded, {
    parity_arb_max_combined_cents: 120,
    parity_arb_allocation_pct: 80,
    overnight_guard_enabled: 0,
  });
  assert.equal(sanitized.parity_arb_max_combined_cents, 98);
  assert.equal(sanitized.parity_arb_allocation_pct, 40);
  assert.equal(sanitized.overnight_guard_enabled, 0);

  // 3) Config validation bounds
  const baseValid = {
    series_ticker: "KXBTC15M",
    strategy_mode: "ai_quant_hybrid",
    min_price_cents: 32,
    max_price_cents: 72,
    min_minutes_left: 2.5,
    max_minutes_left: 13.8,
    contracts_per_trade: 5,
    poll_interval_sec: 5,
    max_daily_spend_usd: 500,
    max_trades_per_market: 3,
    kelly_fraction: 0.25,
    rsi_oversold: 28,
    rsi_overbought: 72,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 16,
    sl_cents: 16,
    min_edge_cents: 6,
    max_spread_cents: 4,
    min_atr_pct: 0.04,
    max_atr_pct: 0,
    maker_timeout_sec: 12,
    reentry_cooldown_sec: 45,
    max_daily_loss_usd: 100,
    max_daily_profit_usd: 250,
    ai_min_confidence: 68,
  };
  assert.equal(
    validateBotConfigInput({ ...baseValid, parity_arb_max_combined_cents: 96, parity_arb_allocation_pct: 20 }),
    null
  );
  assert.ok(
    validateBotConfigInput({ ...baseValid, parity_arb_max_combined_cents: 99 })?.includes("Tope de paridad")
  );
  assert.ok(
    validateBotConfigInput({ ...baseValid, parity_arb_allocation_pct: 55 })?.includes("Asignación máxima")
  );

  // 4) Helper math & UI controls wiring
  assert.ok(computeMaxSafeSecondLegAsk(45, 0.25) >= 51);
  assert.equal(extractTopAskLiquidity({ no_levels: [[55, 12], [54, 8]] }, "yes", 45, 1).qtyWithinSlip, 20);

  const htmlSrc = fs.readFileSync("templates/index.html", "utf8");
  const liveJsSrc = fs.readFileSync("public/app-live.js", "utf8");
  const coreJsSrc = fs.readFileSync("public/app-core.js", "utf8");
  assert.ok(htmlSrc.includes('id="cfg_parity_arb_enabled"'));
  assert.ok(htmlSrc.includes('id="cfg_overnight_guard_enabled"'));
  assert.ok(htmlSrc.includes('id="parityOvernightStatusBadge"'));
  assert.ok(liveJsSrc.includes("parity_arb_max_combined_cents"));
  assert.ok(liveJsSrc.includes("overnight_guard_enabled"));
  assert.ok(coreJsSrc.includes("parity_arb_allocation_pct"));
});
