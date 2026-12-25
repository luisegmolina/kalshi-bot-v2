import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  DEFAULT_CFM_PRODUCT_SPECS,
  DEFAULT_COINBASE_BREAKOUT_CONFIG,
  evaluateBreakoutOpenPositionStep,
  sizeBreakoutPosition,
  type S1OpenPositionState,
} from "./coinbaseBreakoutStrategy.js";
import { DEFAULT_COINBASE_RANGE_MAKER_CONFIG } from "./coinbaseRangeMakerStrategy.js";
import {
  COINBASE_RULE_PRESETS,
  DEFAULT_COINBASE_STRATEGY_RULES,
  sanitizeCoinbaseStrategyRules,
} from "./coinbaseRulesConfig.js";
import {
  composeCoinbaseQuantOverlays,
  DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
} from "./coinbaseQuantOverlays.js";
import {
  buildCoinbaseAnalyticsReport,
  enrichCoinbaseTradeRecord,
} from "./coinbaseMarketAnalytics.js";
import { resolveEffectiveCoinbaseBudgetCapital } from "./coinbaseBotEngine.js";
import {
  archiveCoinbasePaperTrades,
  createUser,
  DEFAULT_COINBASE_USER_CONFIG,
  DEFAULT_CONFIG,
  getArchivedCoinbaseTrades,
  getCoinbaseConfig,
  getCoinbaseConfigForClient,
  getCoinbaseEquitySnapshots,
  getCoinbaseTrades,
  initDb,
  recordCoinbaseTradesBatch,
  resetCoinbasePaperBaseline,
  resetInMemoryDbForTest,
  saveCoinbaseConfig,
  setPersistPathForTest,
} from "./database.js";
import { createCoinbaseRouter } from "./routes/coinbaseRoutes.js";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";
import type { CryptoCandle } from "./cryptoIndicators.js";

function makeCalmCandles(count: number, basePrice = 90_000, stepPct = 0.002): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  let px = basePrice;
  const startTs = 1_760_000_000;
  for (let i = 0; i < count; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = Number((open * (1 + dir * stepPct)).toFixed(2));
    const high = Number((Math.max(open, close) * (1 + stepPct * 0.5)).toFixed(2));
    const low = Number((Math.min(open, close) * (1 - stepPct * 0.5)).toFixed(2));
    out.push({ ts: startTs + i * 900, open, high, low, close, volume: 100 });
    px = close;
  }
  return out;
}

test("V2.191.0 #1: Analítica Pro enriches all 15 required trade fields and routes always return valid JSON", async () => {
  initDb();
  const email = `cb_v2191_an_${Date.now()}@test.local`;
  const user = createUser(email, "TestPass1234!", "user", "lifetime", 0);
  assert.ok(user);

  const openedIso = "2026-12-23T12:00:00.000Z";
  const closedIso = "2026-12-23T13:35:00.000Z";
  const inserted = recordCoinbaseTradesBatch([
    {
      user_id: user.id,
      mode: "paper",
      system: "S1",
      asset: "ETH",
      product_id: "ETP-20DEC30-CDE",
      side: "LONG",
      contracts: 1,
      entry_price: 3000,
      exit_price: 3060,
      notional_usd: 300,
      pnl_usd: 5.5,
      fee_usd: 0.4,
      funding_usd: 0.1,
      gross_pnl_usd: 6.0,
      realized_r: 1.55,
      exit_reason: "TRAIL_STOP",
      client_order_id: `s1-test-${Date.now()}`,
      opened_at: openedIso,
      closed_at: closedIso,
      duration_sec: 5700,
      created_at: closedIso,
    },
  ]);
  assert.equal(inserted.length, 1);

  const enriched = enrichCoinbaseTradeRecord(inserted[0]);
  assert.equal(enriched.opened_at, openedIso);
  assert.equal(enriched.closed_at, closedIso);
  assert.equal(enriched.duration, "1h 35m");
  assert.equal(enriched.symbol, "ETP-20DEC30-CDE");
  assert.equal(enriched.strategy, "S1");
  assert.equal(enriched.side, "LONG");
  assert.equal(enriched.contracts, 1);
  assert.equal(enriched.entry_price, 3000);
  assert.equal(enriched.exit_price, 3060);
  assert.equal(enriched.gross_pnl, 6.0);
  assert.equal(enriched.fees, 0.4);
  assert.equal(enriched.funding, 0.1);
  assert.equal(enriched.net_pnl, 5.5);
  assert.equal(enriched.r_multiple, 1.55);
  assert.equal(enriched.exit_reason, "TRAIL_STOP");

  const report = buildCoinbaseAnalyticsReport({
    trades: inserted,
    initialCapitalUsd: 182.84,
    modeFilter: "paper",
    assetFilter: "ALL",
  });
  assert.equal(report.trades.length, 1);
  assert.equal(report.trades[0].symbol, "ETP-20DEC30-CDE");
  assert.equal(report.trades[0].duration, "1h 35m");
  assert.equal(report.trades[0].gross_pnl, 6.0);
  assert.equal(report.trades[0].net_pnl, 5.5);

  // Express route smoke test: authenticated + unauthenticated (401 JSON, never HTML / "Respuesta inválida")
  let authed = true;
  const app = express();
  app.use(express.json());
  app.use(
    createCoinbaseRouter({
      getCurrentUser: () => {
        if (!authed) {
          const e: any = new Error("Sesión expirada");
          e.statusCode = 401;
          throw e;
        }
        return user;
      },
      requireAdmin: () => user,
      clientIp: () => "127.0.0.1",
    })
  );

  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    const rOk = await fetch(`${base}/api/coinbase/analytics?mode=paper&asset=ALL`);
    assert.equal(rOk.status, 200);
    const jOk: any = await rOk.json();
    assert.equal(jOk.ok, true);
    assert.equal(Array.isArray(jOk.live.trades), true);
    assert.equal(jOk.live.trades.length, 1);
    const tr = jOk.live.trades[0];
    for (const k of [
      "opened_at",
      "closed_at",
      "duration",
      "symbol",
      "strategy",
      "side",
      "contracts",
      "entry_price",
      "exit_price",
      "gross_pnl",
      "fees",
      "funding",
      "net_pnl",
      "r_multiple",
      "exit_reason",
    ]) {
      assert.notEqual(tr[k], undefined, `Missing field ${k} in /api/coinbase/analytics trade`);
    }

    const rTr = await fetch(`${base}/api/coinbase/trades?mode=paper`);
    assert.equal(rTr.status, 200);
    const jTr: any = await rTr.json();
    assert.equal(jTr.ok, true);
    assert.equal(jTr.trades[0].symbol, "ETP-20DEC30-CDE");
    assert.equal(jTr.trades[0].strategy, "S1");

    // Unauthenticated analytics & overview return structured 401 JSON (never Express HTML / "Respuesta inválida")
    authed = false;
    const rUnauth = await fetch(`${base}/api/coinbase/analytics?mode=paper`);
    assert.equal(rUnauth.status, 401);
    const jUnauth: any = await rUnauth.json();
    assert.equal(jUnauth.ok, false);
    assert.match(String(jUnauth.error), /Sesi[oó]n expirada/i);

    const rOvUnauth = await fetch(`${base}/api/portfolio/overview`);
    assert.equal(rOvUnauth.status, 401);
    const jOvUnauth: any = await rOvUnauth.json();
    assert.equal(jOvUnauth.ok, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("V2.191.0 #2: Paper sizing aligns 1:1 with CFM balance, omits oversized 1ct entries, and non-destructively archives legacy distorted Paper trades", () => {
  initDb();
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.BTC.productId, "BIP-20DEC30-CDE");
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.BTC.contractSize, 0.01);
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.ETH.productId, "ETP-20DEC30-CDE");
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.ETH.contractSize, 0.1);
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.SOL.productId, "SLP-20DEC30-CDE");
  assert.equal(DEFAULT_CFM_PRODUCT_SPECS.SOL.contractSize, 5);

  const aligned = resolveEffectiveCoinbaseBudgetCapital({
    mode: "paper",
    budget: {
      totalCapitalUsd: 7000,
      s1Pct: 45,
      s2Pct: 30,
      s1CapitalUsd: 3150,
      s2CapitalUsd: 2100,
      cryptoCapitalUsd: 5250,
    },
    paperCapitalUsd: 7000,
    cachedLiveCollateralUsd: 243.78,
    liveScale: 1,
  });
  assert.equal(aligned.source, "paper_cfm_aligned");
  assert.equal(aligned.totalCapitalUsd, 243.78);
  assert.equal(aligned.s1CapitalUsd, 109.7);
  assert.equal(aligned.s2CapitalUsd, 73.13);
  assert.equal(aligned.cryptoCapitalUsd, 182.83);

  const btcSizing = sizeBreakoutPosition({
    side: "SHORT",
    entryPrice: 90_000,
    atrPrice: 450,
    s1CapitalUsd: aligned.s1CapitalUsd,
    product: DEFAULT_CFM_PRODUCT_SPECS.BTC,
    config: {
      ...DEFAULT_COINBASE_BREAKOUT_CONFIG,
      riskPerTradePct: 0.0125,
      maxRoundingRiskOvershoot: 1.5,
      maxEffectiveLeverage: 2.0,
    },
  });
  assert.equal(btcSizing.ok, false);
  assert.equal(btcSizing.contracts, 0);
  assert.ok(btcSizing.reason.length > 0);

  const user = createUser(`cb_v2191_arch_${Date.now()}@test.local`, "TestPass1234!", "user", "lifetime", 0);
  assert.ok(user);

  recordCoinbaseTradesBatch([
    {
      user_id: user.id,
      mode: "paper",
      system: "S1",
      asset: "BTC",
      product_id: "BIP-20DEC30-CDE",
      side: "SHORT",
      contracts: 6,
      entry_price: 92000,
      exit_price: 92600,
      notional_usd: 5520,
      pnl_usd: -36.98,
      fee_usd: 4.02,
      funding_usd: 0.96,
      realized_r: -0.95,
      exit_reason: "STOP_LOSS",
      client_order_id: "legacy-1",
      created_at: "2026-12-23T06:00:00.000Z",
    },
    {
      user_id: user.id,
      mode: "paper",
      system: "S1",
      asset: "ETH",
      product_id: "ETP-20DEC30-CDE",
      side: "SHORT",
      contracts: 12,
      entry_price: 3100,
      exit_price: 3129,
      notional_usd: 3720,
      pnl_usd: -37.47,
      fee_usd: 4.1,
      funding_usd: 0.95,
      realized_r: -0.97,
      exit_reason: "STOP_LOSS",
      client_order_id: "legacy-2",
      created_at: "2026-12-23T07:00:00.000Z",
    },
    {
      user_id: user.id,
      mode: "paper",
      system: "S1",
      asset: "BTC",
      product_id: "BIP-20DEC30-CDE",
      side: "SHORT",
      contracts: 6,
      entry_price: 92500,
      exit_price: 92000,
      notional_usd: 5550,
      pnl_usd: 26.5,
      fee_usd: 3.1,
      funding_usd: 0.4,
      realized_r: 0.73,
      exit_reason: "TRAIL_STOP",
      client_order_id: "legacy-3",
      created_at: "2026-12-23T08:00:00.000Z",
    },
    {
      user_id: user.id,
      mode: "paper",
      system: "S1",
      asset: "ETH",
      product_id: "ETP-20DEC30-CDE",
      side: "SHORT",
      contracts: 12,
      entry_price: 3150,
      exit_price: 3122,
      notional_usd: 3780,
      pnl_usd: 29.9,
      fee_usd: 2.2,
      funding_usd: 0.37,
      realized_r: 0.8,
      exit_reason: "TRAIL_STOP",
      client_order_id: "legacy-4",
      created_at: "2026-12-23T09:00:00.000Z",
    },
  ]);

  const archRes = archiveCoinbasePaperTrades(user.id, {
    onlyOversized: true,
    paperCryptoCapitalUsd: 182.84,
    reason: "legacy_oversized_paper_baseline_v2191",
  });
  assert.equal(archRes.archivedCount, 4);

  // Active trades are clean (0), while archived trades remain intact (4, NEVER deleted!)
  assert.equal(getCoinbaseTrades(user.id, "paper", 100).length, 0);
  assert.equal(getArchivedCoinbaseTrades(user.id, "paper", 100).length, 4);
  assert.equal(getCoinbaseTrades(user.id, "paper", 100, { includeArchived: true }).length, 4);

  const cleanReport = buildCoinbaseAnalyticsReport({
    trades: getCoinbaseTrades(user.id, "paper", 100),
    initialCapitalUsd: 182.84,
    modeFilter: "paper",
    assetFilter: "ALL",
  });
  assert.equal(cleanReport.summary.tradesCount, 0);
  assert.equal(cleanReport.summary.maxDrawdownPct, 0);

  const resetRes = resetCoinbasePaperBaseline(user.id, "manual_test_reset");
  assert.ok(resetRes.baselineId.length > 5);
  assert.ok(String(getCoinbaseConfig(user.id).paper_baseline_reset_at || "").length > 10);
});

test("V2.191.0 #3: All 3 defensive overlays enabled by default and active (EWMA 45%/0.35x, Funding 1/2 bps/h + 2 ticks, Soft DD 50%/0.5x)", () => {
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.volTargetEnabled, true);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.targetAnnualVolPct, 45);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.volMinScale, 0.35);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.fundingGuardEnabled, true);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.fundingThrottleHourlyRate, 0.0001);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.fundingBlockHourlyRate, 0.0002);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.fundingMaxSkewTicks, 2);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.drawdownThrottleEnabled, true);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.drawdownSoftTriggerFraction, 0.5);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.drawdownThrottleScale, 0.5);

  assert.equal(DEFAULT_COINBASE_STRATEGY_RULES.quantOverlays.volTargetEnabled, true);
  assert.equal(DEFAULT_COINBASE_STRATEGY_RULES.quantOverlays.fundingGuardEnabled, true);
  assert.equal(DEFAULT_COINBASE_STRATEGY_RULES.quantOverlays.drawdownThrottleEnabled, true);
  assert.equal(DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxEffectiveLeverage, 1.2);

  const proPreset = COINBASE_RULE_PRESETS.find((p) => p.id === "pro_profitable");
  assert.ok(proPreset);
  assert.equal(proPreset.rules.quantOverlays.volTargetEnabled, true);
  assert.equal(proPreset.rules.quantOverlays.fundingGuardEnabled, true);
  assert.equal(proPreset.rules.quantOverlays.drawdownThrottleEnabled, true);
  assert.equal(proPreset.rules.s1.netBreakEvenTriggerR, 1.25);
  assert.equal(proPreset.rules.s1.trailActivationR, 1.55);
  assert.equal(proPreset.rules.s1.trailAtrMult, 2.2);
  assert.equal(proPreset.rules.s1.maxProfitCapR, 2.6);
  assert.equal(proPreset.rules.s2.maxEffectiveLeverage, 1.2);

  const pubProJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "public/coinbase-pro-profitable-config.json"), "utf8")
  );
  assert.equal(pubProJson.strategy_rules.quantOverlays.volTargetEnabled, true);
  assert.equal(pubProJson.strategy_rules.quantOverlays.fundingGuardEnabled, true);
  assert.equal(pubProJson.strategy_rules.quantOverlays.drawdownThrottleEnabled, true);

  const highVolCandles = makeCalmCandles(80, 90_000, 0.02);
  const ovThrottle = composeCoinbaseQuantOverlays({
    side: "LONG",
    candles15m: highVolCandles,
    hourlyFundingRate: 0.00012,
    consolidatedTodayPnlUsd: -110,
    dailyLossLimitUsd: 210,
    consolidatedWeekPnlUsd: -110,
    weeklyLossLimitUsd: 490,
  });
  assert.equal(ovThrottle.blocked, false);
  assert.ok(ovThrottle.volTarget.sizeMultiplier <= 1.0 && ovThrottle.volTarget.sizeMultiplier >= 0.35);
  assert.equal(ovThrottle.funding.sizeMultiplier, 0.5);
  assert.equal(ovThrottle.s2QuoteSkewTicks, -1);
  assert.equal(ovThrottle.drawdown.throttled, true);
  assert.equal(ovThrottle.drawdown.sizeMultiplier, 0.5);
  assert.ok(ovThrottle.effectiveCapitalScale <= 0.25);

  const ovBlock = composeCoinbaseQuantOverlays({
    side: "LONG",
    candles15m: makeCalmCandles(80, 90_000, 0.002),
    hourlyFundingRate: 0.00025,
    consolidatedTodayPnlUsd: 0,
    dailyLossLimitUsd: 210,
    consolidatedWeekPnlUsd: 0,
    weeklyLossLimitUsd: 490,
  });
  assert.equal(ovBlock.blocked, true);
  assert.equal(ovBlock.effectiveCapitalScale, 0);
  assert.equal(ovBlock.s2QuoteSkewTicks, -2);
});

test("V2.191.0 #4: S1 BE (+1.25R) and TRAIL_STOP (>= +1.55R, 2.2x ATR) CANNOT activate at +0.73R or +0.80R (LONG & SHORT)", () => {
  const ethSpec = DEFAULT_CFM_PRODUCT_SPECS.ETH;
  const s1Cfg = {
    ...DEFAULT_COINBASE_BREAKOUT_CONFIG,
    netBreakEvenTriggerR: 1.25,
    trailActivationR: 1.55,
    trailAtrMult: 2.2,
    maxProfitCapR: 2.6,
    enablePartialTp: false,
  };

  const sanitized = sanitizeCoinbaseStrategyRules(
    { s1: { netBreakEvenTriggerR: 1.25, trailActivationR: 0.8 } as any },
    DEFAULT_COINBASE_STRATEGY_RULES
  );
  assert.ok(sanitized.s1.trailActivationR >= sanitized.s1.netBreakEvenTriggerR);

  // SHORT position: Entry $3,000, Stop $3,060 (1R = $60, ATR = $25)
  const shortPos: S1OpenPositionState = {
    asset: "ETH",
    productId: ethSpec.productId,
    side: "SHORT",
    initialContracts: 1,
    remainingContracts: 1,
    entryPrice: 3000,
    entryTs: 1_760_000_900,
    initialStopPrice: 3060,
    activeStopPrice: 3060,
    initialRPrice: 60,
    entryFeeRemainingUsd: 0.15,
    accruedFundingCostUsd: 0,
    partialTaken: false,
    beArmed: false,
    trailingArmed: false,
    highestPriceSinceEntry: 3000,
    lowestPriceSinceEntry: 3000,
  };

  // (a) Pre-entry breakout bar (ts + 900 <= entryTs) with huge wick to +2.5R MUST be ignored
  const preEntryStep = evaluateBreakoutOpenPositionStep({
    position: shortPos,
    bar: { ts: 1_760_000_000, open: 3050, high: 3055, low: 2840, close: 3000, volume: 200 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(preEntryStep.action, "HOLD");
  assert.equal(preEntryStep.updatedPosition.beArmed, false);
  assert.equal(preEntryStep.updatedPosition.trailingArmed, false);
  assert.equal(preEntryStep.updatedPosition.activeStopPrice, 3060);

  // (b) Bar reaches +0.80R ($2,952) -> NEITHER BE nor Trail may activate!
  const step080 = evaluateBreakoutOpenPositionStep({
    position: shortPos,
    bar: { ts: 1_760_000_900, open: 2995, high: 3005, low: 2952, close: 2960, volume: 120 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(step080.action, "HOLD");
  assert.equal(step080.updatedPosition.beArmed, false);
  assert.equal(step080.updatedPosition.trailingArmed, false);
  assert.equal(step080.updatedPosition.activeStopPrice, 3060);

  // (c) Even under VOL_SHOCK at +1.10R ($2,934) -> stop stays strictly on the loss side (> 3000), NO BE/Trail!
  const stepVolShock = evaluateBreakoutOpenPositionStep({
    position: step080.updatedPosition,
    bar: { ts: 1_760_001_800, open: 2960, high: 2970, low: 2934, close: 2945, volume: 180 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "VOL_SHOCK", stopAtrTightenMult: 0.7 },
    config: s1Cfg,
  });
  assert.ok(stepVolShock.action === "HOLD" || stepVolShock.action === "UPDATE_STOP");
  assert.equal(stepVolShock.updatedPosition.beArmed, false);
  assert.equal(stepVolShock.updatedPosition.trailingArmed, false);
  assert.ok(stepVolShock.updatedPosition.activeStopPrice > 3000);

  // (d) Price pulls back to $2,956 (+0.73R) -> MUST STILL HOLD (never premature TRAIL_STOP at +0.73R!)
  const stepPullback = evaluateBreakoutOpenPositionStep({
    position: stepVolShock.updatedPosition,
    bar: { ts: 1_760_002_700, open: 2945, high: 2980, low: 2940, close: 2965, volume: 100 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(stepPullback.action, "HOLD");
  assert.equal(stepPullback.updatedPosition.beArmed, false);
  assert.equal(stepPullback.updatedPosition.trailingArmed, false);

  // (e) Price reaches +1.35R ($2,919) -> ONLY Net BE activates, trailingArmed stays FALSE!
  const stepBe = evaluateBreakoutOpenPositionStep({
    position: stepPullback.updatedPosition,
    bar: { ts: 1_760_003_600, open: 2965, high: 2970, low: 2919, close: 2925, volume: 150 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.ok(stepBe.action === "HOLD" || stepBe.action === "UPDATE_STOP");
  assert.equal(stepBe.updatedPosition.beArmed, true);
  assert.equal(stepBe.updatedPosition.trailingArmed, false);
  assert.ok(stepBe.updatedPosition.activeStopPrice < 3000);

  // (f) Price reaches +2.10R ($2,874) -> Trail activates (>= +1.55R, 2.2x ATR = $55 -> stop ~$2,929 < Net BE)
  const stepTrailArm = evaluateBreakoutOpenPositionStep({
    position: stepBe.updatedPosition,
    bar: { ts: 1_760_004_500, open: 2925, high: 2928, low: 2874, close: 2880, volume: 160 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.ok(stepTrailArm.action === "HOLD" || stepTrailArm.action === "UPDATE_STOP");
  assert.equal(stepTrailArm.updatedPosition.beArmed, true);
  assert.equal(stepTrailArm.updatedPosition.trailingArmed, true);
  assert.ok(stepTrailArm.updatedPosition.activeStopPrice < stepBe.updatedPosition.activeStopPrice);

  // (g) Next bar hits the armed trailing stop -> legitimate TRAIL_STOP well past Net BE
  const stepTrailExit = evaluateBreakoutOpenPositionStep({
    position: stepTrailArm.updatedPosition,
    bar: { ts: 1_760_005_400, open: 2885, high: 2940, low: 2880, close: 2935, volume: 140 },
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_DOWN", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(stepTrailExit.action, "FULL_EXIT");
  assert.equal(stepTrailExit.exitReason, "TRAIL_STOP");

  // (h) LONG position: no premature BE/Trail at +1.20R, and TP cap at +2.6R
  const longPos: S1OpenPositionState = {
    ...shortPos,
    side: "LONG",
    initialStopPrice: 2940,
    activeStopPrice: 2940,
  };
  const longBelowBe = evaluateBreakoutOpenPositionStep({
    position: longPos,
    bar: { ts: 1_760_000_900, open: 3005, high: 3072, low: 3000, close: 3060, volume: 120 }, // +1.20R
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_UP", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(longBelowBe.updatedPosition.beArmed, false);
  assert.equal(longBelowBe.updatedPosition.trailingArmed, false);

  const longTpCap = evaluateBreakoutOpenPositionStep({
    position: longBelowBe.updatedPosition,
    bar: { ts: 1_760_001_800, open: 3060, high: 3160, low: 3055, close: 3155, volume: 200 }, // >= 3156 (+2.6R)
    atr15m: 25,
    product: ethSpec,
    regimeDecision: { regime: "TREND_UP", stopAtrTightenMult: 1.0 },
    config: s1Cfg,
  });
  assert.equal(longTpCap.action, "FULL_EXIT");
  assert.equal(longTpCap.exitReason, "MAX_R_TARGET");
});

test("V2.191.0 #5: Strict safety guardrails (PAPER mode, no CDP leak, Kalshi untouched) and version 2.191.0 sync", () => {
  initDb();
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
  const u = createUser(`cb_v2191_guard_${Date.now()}@test.local`, "TestPass1234!", "user", "lifetime", 0);
  assert.ok(u);
  saveCoinbaseConfig(u.id, {
    cdp_key_name: "organizations/secret-org/apiKeys/secret-key",
    cdp_private_key_pem: "-----BEGIN EC PRIVATE KEY-----\nSECRET\n-----END EC PRIVATE KEY-----",
  });
  const clientCfg: any = getCoinbaseConfigForClient(u.id);
  assert.equal(clientCfg.mode, "paper");
  assert.equal(clientCfg.cdp_key_name, undefined);
  assert.equal(clientCfg.cdp_private_key_pem, undefined);
  assert.equal(clientCfg.has_credentials, true);

  assert.equal(DEFAULT_CONFIG.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
  assert.equal(DEFAULT_CONFIG.anti_slippage_min_edge_cents, 5);
  assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);

  const versionTxt = fs.readFileSync(path.resolve(process.cwd(), "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  const cfgJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "public/kalshi-config-ganadora-btc-eth-24x7.json"), "utf8")
  );
  assert.equal(versionTxt, "2.192.0");
  assert.equal(pkg.version, "2.192.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.192.0");
  assert.equal(cfgJson.app_version, "2.192.0");

  const tpl = fs.readFileSync(path.resolve(process.cwd(), "templates/partials/crypto-portfolio.html"), "utf8");
  assert.ok(tpl.includes("btnCbResetPaperBaseline"));
  assert.ok(tpl.includes("cbAnArchivedDrawer"));
  assert.ok(tpl.includes("Apertura / Cierre"));
  assert.ok(tpl.includes("PnL Bruto"));
  assert.ok(tpl.includes("Fees / Fund"));
});

test("V2.192.0 #6: Persisted DB upgrades all 3 overlays to true on boot (even after V2.191.0 flag) and 0 active trades since 2026-12-24 16:06 UTC yields 0.00% Max DD & 0 cierres", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kalshi-v2192-"));
  const dbPath = path.join(tmpDir, "state.json");
  const resetIso = "2026-12-24T16:06:00.000Z";

  try {
    // Reproduce EXACT live V2.191.0 persisted DB state:
    // - v2191_coinbase_repair_applied was falsely saved as true while all 3 overlays stayed false
    // - 4 legacy Paper trades already archived before 16:06 UTC
    // - 4 stale unarchived equity snapshots dropping 8.41% ($182.84 -> $167.46)
    const legacySnapshot = {
      version: 2,
      users: [
        {
          id: 7,
          email: "live.paper@test.local",
          password_hash: "hash",
          role: "admin",
          plan: "lifetime",
          trial_ends_at: null,
          is_active: 1,
          created_at: "2026-12-20T00:00:00.000Z",
        },
      ],
      configs: [],
      coinbaseConfigs: [
        {
          user_id: 7,
          mode: "paper",
          s1_enabled: true,
          s2_enabled: true,
          paper_baseline_reset_at: resetIso,
          v2191_coinbase_repair_applied: true,
          strategy_rules: {
            ...DEFAULT_COINBASE_STRATEGY_RULES,
            quantOverlays: {
              volTargetEnabled: false,
              targetAnnualVolPct: 45,
              ewmaLambda: 0.94,
              volMinScale: 0.35,
              fundingGuardEnabled: false,
              fundingThrottleHourlyRate: 0.0001,
              fundingBlockHourlyRate: 0.0002,
              fundingMaxSkewTicks: 2,
              drawdownThrottleEnabled: false,
              drawdownSoftTriggerFraction: 0.5,
              drawdownThrottleScale: 0.5,
            },
          },
          updated_at: "2026-12-24T16:06:00.000Z",
        },
      ],
      coinbaseTrades: [
        {
          id: 1,
          user_id: 7,
          mode: "paper",
          asset: "BTC",
          product_id: "BIP-20DEC30-CDE",
          system: "S1",
          side: "SHORT",
          contracts: 6,
          entry_price: 90000,
          exit_price: 90600,
          pnl_usd: -36.98,
          fee_usd: 4.1,
          funding_usd: 0.5,
          realized_r: -0.95,
          exit_reason: "STOP_LOSS",
          archived: true,
          archived_at: resetIso,
          archive_reason: "legacy_oversized_paper_baseline_v2191",
          created_at: "2026-12-23T12:00:00.000Z",
        },
        {
          id: 2,
          user_id: 7,
          mode: "paper",
          asset: "ETH",
          product_id: "ETP-20DEC30-CDE",
          system: "S1",
          side: "SHORT",
          contracts: 10,
          entry_price: 3000,
          exit_price: 3035,
          pnl_usd: -37.47,
          fee_usd: 4.0,
          funding_usd: 0.5,
          realized_r: -0.97,
          exit_reason: "STOP_LOSS",
          archived: true,
          archived_at: resetIso,
          archive_reason: "legacy_oversized_paper_baseline_v2191",
          created_at: "2026-12-23T15:00:00.000Z",
        },
        {
          id: 3,
          user_id: 7,
          mode: "paper",
          asset: "BTC",
          product_id: "BIP-20DEC30-CDE",
          system: "S1",
          side: "SHORT",
          contracts: 6,
          entry_price: 90500,
          exit_price: 90000,
          pnl_usd: 28.4,
          fee_usd: 3.5,
          funding_usd: 0.2,
          realized_r: 0.73,
          exit_reason: "TRAIL_STOP",
          archived: true,
          archived_at: resetIso,
          archive_reason: "legacy_oversized_paper_baseline_v2191",
          created_at: "2026-12-23T18:00:00.000Z",
        },
        {
          id: 4,
          user_id: 7,
          mode: "paper",
          asset: "ETH",
          product_id: "ETP-20DEC30-CDE",
          system: "S1",
          side: "SHORT",
          contracts: 10,
          entry_price: 3050,
          exit_price: 3015,
          pnl_usd: 30.69,
          fee_usd: 3.0,
          funding_usd: 0.3,
          realized_r: 0.8,
          exit_reason: "TRAIL_STOP",
          archived: true,
          archived_at: resetIso,
          archive_reason: "legacy_oversized_paper_baseline_v2191",
          created_at: "2026-12-23T21:00:00.000Z",
        },
      ],
      // 4 stale unarchived Paper snapshots (causing 8.41% Max DD and "4 cierres" in V2.191.0!)
      coinbaseEquitySnapshots: [
        [
          7,
          [
            { ts_iso: "2026-12-23T12:00:00.000Z", mode: "paper", equity_usd: 182.84, realized_pnl_usd: 0, unrealized_pnl_usd: 0 },
            { ts_iso: "2026-12-23T15:00:00.000Z", mode: "paper", equity_usd: 175.0, realized_pnl_usd: -7.84, unrealized_pnl_usd: 0 },
            { ts_iso: "2026-12-23T18:00:00.000Z", mode: "paper", equity_usd: 167.46, realized_pnl_usd: -15.38, unrealized_pnl_usd: 0 },
            { ts_iso: "2026-12-24T16:05:00.000Z", mode: "paper", equity_usd: 167.48, realized_pnl_usd: -15.36, unrealized_pnl_usd: 0 },
          ],
        ],
      ],
    };

    fs.writeFileSync(dbPath, JSON.stringify(legacySnapshot, null, 2), "utf8");

    resetInMemoryDbForTest();
    setPersistPathForTest(dbPath);
    initDb();

    // 1. All 3 overlays MUST now be true in memory AND durably persisted on disk!
    const cfg = getCoinbaseConfig(7);
    assert.equal(cfg.mode, "paper");
    assert.equal(cfg.v2192_overlays_enforced, true);
    assert.equal(cfg.strategy_rules.quantOverlays?.volTargetEnabled, true);
    assert.equal(cfg.strategy_rules.quantOverlays?.fundingGuardEnabled, true);
    assert.equal(cfg.strategy_rules.quantOverlays?.drawdownThrottleEnabled, true);

    const diskAfterBoot = JSON.parse(fs.readFileSync(dbPath, "utf8"));
    const diskCfg = diskAfterBoot.coinbaseConfigs.find((c: any) => Number(c.user_id) === 7);
    assert.ok(diskCfg);
    assert.equal(diskCfg.v2192_overlays_enforced, true);
    assert.equal(diskCfg.strategy_rules.quantOverlays.volTargetEnabled, true);
    assert.equal(diskCfg.strategy_rules.quantOverlays.fundingGuardEnabled, true);
    assert.equal(diskCfg.strategy_rules.quantOverlays.drawdownThrottleEnabled, true);

    // 2. Pre-baseline (pre 2026-12-24 16:06 UTC) snapshots MUST be archived/excluded
    const activeSnaps = getCoinbaseEquitySnapshots(7, { includeArchived: false });
    assert.equal(activeSnaps.length, 0);

    // 3. Even if stale snapshots were passed directly, 0 active trades MUST produce 0.00% Max DD & 0 equity points
    const reportZero = buildCoinbaseAnalyticsReport({
      trades: getCoinbaseTrades(7, "paper", 100, { includeArchived: false }),
      snapshots: [
        { ts_iso: "2026-12-24T16:07:00.000Z", mode: "paper", equity_usd: 182.84, realized_pnl_usd: 0, unrealized_pnl_usd: 0 },
        { ts_iso: "2026-12-24T16:08:00.000Z", mode: "paper", equity_usd: 167.46, realized_pnl_usd: -15.38, unrealized_pnl_usd: 0 },
      ],
      initialCapitalUsd: 182.84,
      modeFilter: "paper",
      assetFilter: "ALL",
      paperBaselineResetAt: resetIso,
    });
    assert.equal(reportZero.summary.tradesCount, 0);
    assert.equal(reportZero.summary.maxDrawdownPct, 0);
    assert.equal(reportZero.equityCurve.length, 0);
    assert.equal(reportZero.summary.currentEquityUsd, 182.84);

    // 4. Adding a post-baseline trade (>= 16:06 UTC) includes ONLY that trade; pre-16:06 unarchived trade stays excluded
    recordCoinbaseTradesBatch([
      {
        user_id: 7,
        mode: "paper",
        asset: "ETH",
        product_id: "ETP-20DEC30-CDE",
        system: "S1",
        side: "LONG",
        contracts: 1,
        entry_price: 3000,
        exit_price: 2980,
        notional_usd: 300,
        pnl_usd: -2.4,
        fee_usd: 0.3,
        funding_usd: 0.1,
        realized_r: -1.0,
        exit_reason: "STOP_LOSS",
        client_order_id: "v2192-pre-reset-1",
        opened_at: "2026-12-24T15:00:00.000Z",
        closed_at: "2026-12-24T15:30:00.000Z",
        created_at: "2026-12-24T15:30:00.000Z",
      },
      {
        user_id: 7,
        mode: "paper",
        asset: "ETH",
        product_id: "ETP-20DEC30-CDE",
        system: "S1",
        side: "LONG",
        contracts: 1,
        entry_price: 3000,
        exit_price: 3040,
        notional_usd: 300,
        pnl_usd: 3.6,
        fee_usd: 0.3,
        funding_usd: 0.1,
        realized_r: 1.5,
        exit_reason: "TRAIL_STOP",
        client_order_id: "v2192-post-reset-1",
        opened_at: "2026-12-24T16:10:00.000Z",
        closed_at: "2026-12-24T16:40:00.000Z",
        created_at: "2026-12-24T16:40:00.000Z",
      },
    ]);
    const activeAfter = getCoinbaseTrades(7, "paper", 100, { includeArchived: false });
    assert.equal(activeAfter.length, 1);
    const repAfter = buildCoinbaseAnalyticsReport({
      trades: activeAfter,
      initialCapitalUsd: 182.84,
      modeFilter: "paper",
      assetFilter: "ALL",
      paperBaselineResetAt: resetIso,
    });
    assert.equal(repAfter.summary.tradesCount, 1);
    assert.equal(repAfter.equityCurve.length, 1);
    assert.equal(repAfter.summary.maxDrawdownPct, 0);
    assert.equal(repAfter.summary.netPnlUsd, 3.6);

    // 5. Idempotency: once migrated, an explicit manual user toggle is preserved across reload!
    const customRules = getCoinbaseConfig(7).strategy_rules;
    customRules.quantOverlays = { ...customRules.quantOverlays!, volTargetEnabled: false };
    saveCoinbaseConfig(7, { strategy_rules: customRules }, { durableSync: true });

    resetInMemoryDbForTest();
    setPersistPathForTest(dbPath);
    initDb();
    const reloaded = getCoinbaseConfig(7);
    assert.equal(reloaded.strategy_rules.quantOverlays?.volTargetEnabled, false);
    assert.equal(reloaded.strategy_rules.quantOverlays?.fundingGuardEnabled, true);
    assert.equal(reloaded.strategy_rules.quantOverlays?.drawdownThrottleEnabled, true);

    // 6. Client chart subtitle uses active s.tradesCount (NOT snapshot eqCurve.length) + baseline timestamp
    const chartJs = fs.readFileSync(path.resolve(process.cwd(), "public/app-coinbase-pro-charts.js"), "utf8");
    assert.ok(chartJs.includes("const activeClosuresCount = Number(s.tradesCount || 0);"));
    assert.ok(chartJs.includes("${activeClosuresCount} cierres${baselineSinceTxt}"));
  } finally {
    setPersistPathForTest(null);
    resetInMemoryDbForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
