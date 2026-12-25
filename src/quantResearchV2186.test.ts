import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  CksOfiVpinTracker,
  DEFAULT_QUANT_OOS_GATE_CRITERIA,
  QuantMakerShadowSimulator,
  computeBoundedBinaryAsQuote,
  computeCksOfiStep,
  evaluateQuantShadowOosGate,
  type OosEvalTradeSample,
} from "./quantShadowLab.js";
import {
  DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
  composeCoinbaseQuantOverlays,
  computeEwmaVolatilityTargetScale,
  evaluateFundingRateOverlay,
  evaluateSoftDrawdownThrottle,
} from "./coinbaseQuantOverlays.js";
import {
  DEFAULT_COINBASE_STRATEGY_RULES,
  cloneCoinbaseStrategyRules,
  sanitizeCoinbaseStrategyRules,
} from "./coinbaseRulesConfig.js";
import { coinbaseBotManager } from "./coinbaseBotEngine.js";
import { DEFAULT_COINBASE_USER_CONFIG, DEFAULT_CONFIG, getConfig, saveConfig } from "./database.js";
import {
  CONFIG_BACKUP_APP_VERSION,
  EXPORTABLE_CONFIG_KEYS,
  buildExportableConfigPayload,
  parseImportedConfigPayload,
} from "./configBackup.js";
import { evaluateRuntimeHealthCheck, resetRuntimeMonitorForTest } from "./runtimeMonitor.js";
import {
  computeOrderbookImbalance,
  pruneOrderbookFlowHistory,
  resetOrderbookFlowHistoryForTest,
} from "./orderbookFlow.js";
import { TradingBot } from "./botEngine.js";
import type { CryptoCandle } from "./cryptoIndicators.js";

const ROOT = process.cwd();

function makeCandles(returnsPct: number[], startPrice = 50_000): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  let px = startPrice;
  const baseTs = 1_700_000_000_000;
  out.push({ ts: baseTs, open: px, high: px * 1.001, low: px * 0.999, close: px, volume: 100 });
  for (let i = 0; i < returnsPct.length; i++) {
    const next = px * (1 + returnsPct[i] / 100);
    out.push({
      ts: baseTs + (i + 1) * 15 * 60_000,
      open: px,
      high: Math.max(px, next) * 1.0005,
      low: Math.min(px, next) * 0.9995,
      close: next,
      volume: 100,
    });
    px = next;
  }
  return out;
}

test("V2.186.0: CKS event-level OFI step math & bounded CksOfiVpinTracker toxicity detection + eviction", () => {
  // Price improves on bid (50 -> 51 @ 40) while ask retreats (52 -> 53, removing prev ask 30) => +40 - (-30) = +70
  const bullishStep = computeCksOfiStep(
    { bidPx: 50, bidSz: 20, askPx: 52, askSz: 30 },
    { bidPx: 51, bidSz: 40, askPx: 53, askSz: 25 }
  );
  assert.equal(bullishStep, 70);

  // Price drops on bid (51 -> 49, removing prev bid 40) while ask drops (53 -> 50 @ 60) => -40 - 60 = -100
  const bearishStep = computeCksOfiStep(
    { bidPx: 51, bidSz: 40, askPx: 53, askSz: 25 },
    { bidPx: 49, bidSz: 15, askPx: 50, askSz: 60 }
  );
  assert.equal(bearishStep, -100);

  const tracker = new CksOfiVpinTracker({ maxTickers: 10, maxTicksPerTicker: 20, windowMs: 60_000 });
  const t0 = 1_700_000_000_000;
  // Feed persistent one-sided selling sweep on YES (toxic bearish flow)
  for (let i = 0; i < 8; i++) {
    tracker.recordQuote(
      {
        ticker: "KXBTC15M-TOXIC",
        tsMs: t0 + i * 1_000,
        yesBidCents: 60 - i,
        yesBidSize: 20,
        yesAskCents: 62 - i,
        yesAskSize: 80 + i * 10,
      },
      { vpinToxicThreshold: 0.65 }
    );
  }
  const snap = tracker.getSnapshot("KXBTC15M-TOXIC", { vpinToxicThreshold: 0.65 });
  assert.ok(snap.samples >= 6);
  assert.ok(snap.ofiNormalized < -0.5, `expected negative OFI, got ${snap.ofiNormalized}`);
  assert.ok(snap.vpinToxicity >= 0.65, `expected high VPIN, got ${snap.vpinToxicity}`);
  assert.equal(snap.isToxicFlow, true);
  assert.equal(snap.pressureSide, "no");

  // Bounded eviction check: feeding 25 distinct tickers never exceeds maxTickers=10
  for (let k = 0; k < 25; k++) {
    tracker.recordQuote({
      ticker: `KXETH15M-T${k}`,
      tsMs: t0 + 10_000 + k * 500,
      yesBidCents: 52,
      yesBidSize: 20,
      yesAskCents: 54,
      yesAskSize: 20,
    });
  }
  assert.ok(tracker.size() <= 10, `expected bounded size <= 10, got ${tracker.size()}`);
  const pruned = tracker.pruneStaleState(t0 + 20 * 60_000, false);
  assert.ok(pruned >= 10);
  assert.equal(tracker.size(), 0);
});

test("V2.186.0: Bounded Binary A-S Maker quote enforces >=42c floor, never crosses Ask, shades gamma/inventory & blocks toxic VPIN", () => {
  // Normal healthy passive YES quote with spread >= 2c
  const healthy = computeBoundedBinaryAsQuote({
    side: "yes",
    fairSideProb: 0.68,
    bidCents: 55,
    askCents: 58,
    secondsLeft: 480,
    contracts: 3,
    inventoryNetContracts: 0,
  });
  assert.equal(healthy.shouldQuote, true);
  assert.equal(healthy.postOnly, true);
  assert.ok(healthy.quotePriceCents >= 42 && healthy.quotePriceCents <= 57, `quote=${healthy.quotePriceCents}`);
  assert.ok(healthy.netEdgeCents >= 7.0, `netEdge=${healthy.netEdgeCents}`);

  // Positive inventory pushes reservation price lower than zero inventory
  const withInv = computeBoundedBinaryAsQuote({
    side: "yes",
    fairSideProb: 0.68,
    bidCents: 55,
    askCents: 58,
    secondsLeft: 480,
    contracts: 3,
    inventoryNetContracts: 10,
  });
  assert.ok(withInv.inventorySkewCents < 0);
  assert.ok(withInv.reservationCents < healthy.reservationCents);

  // Near expiry (<240s) applies terminal gamma shade of 2c
  const nearExpiry = computeBoundedBinaryAsQuote({
    side: "yes",
    fairSideProb: 0.68,
    bidCents: 55,
    askCents: 58,
    secondsLeft: 180,
    contracts: 3,
  });
  assert.equal(nearExpiry.gammaShadeCents, 2);

  // Favorite-longshot safety floor: even if caller passes makerMinCents=25, floor is clamped at 42c!
  const longshotBlocked = computeBoundedBinaryAsQuote({
    side: "yes",
    fairSideProb: 0.50,
    bidCents: 35,
    askCents: 38,
    secondsLeft: 480,
    contracts: 3,
    makerMinCents: 25,
  });
  assert.equal(longshotBlocked.shouldQuote, false);
  assert.ok(longshotBlocked.reasonEs.includes("42¢"), longshotBlocked.reasonEs);

  // Toxic opposing VPIN blocks passive YES Maker quote before adverse fill
  const vpinBlocked = computeBoundedBinaryAsQuote({
    side: "yes",
    fairSideProb: 0.68,
    bidCents: 55,
    askCents: 58,
    secondsLeft: 480,
    contracts: 3,
    vpinBlockThreshold: 0.65,
    ofiSnapshot: {
      ticker: "KXBTC15M-1",
      samples: 8,
      stepOfi: -50,
      ofiNormalized: -0.82,
      vpinToxicity: 0.88,
      isToxicFlow: true,
      pressureSide: "no",
      reasonEs: "toxic",
    },
  });
  assert.equal(vpinBlocked.shouldQuote, false);
  assert.equal(vpinBlocked.blockedByVpin, true);
});

test("V2.186.0: QuantMakerShadowSimulator enforces strict limit-cross fill, VPIN cancel, +5s/+30s/+60s markout & settlement PnL", () => {
  const sim = new QuantMakerShadowSimulator({ maxResting: 20, maxHistory: 100 });
  const t0 = 1_700_000_000_000;

  // Submit resting NO limit BUY @ 56c with queuePenetrationCents=1 => fills ONLY when noAsk <= 55c
  const ord = sim.submitShadowQuote({
    ticker: "KXETH15M-TEST",
    seriesTicker: "KXETH15M",
    side: "no",
    limitCents: 56,
    contracts: 3,
    fairSideProb: 0.66,
    estEdgeCents: 9.2,
    nowMs: t0,
    ttlMs: 90_000,
    queuePenetrationCents: 1,
    windowTag: "holdout",
  });
  assert.equal(ord.status, "resting");

  // Mere touch (noAsk = 56c) MUST NOT fill when queuePenetrationCents = 1
  const touchRes = sim.onMarketTick({
    ticker: "KXETH15M-TEST",
    yesBidCents: 44,
    yesAskCents: 46,
    noBidCents: 54,
    noAskCents: 56,
    nowMs: t0 + 2_000,
  });
  assert.equal(touchRes.filledCount, 0);
  assert.equal(sim.getSummary().restingOrders, 1);

  // Strict cross through limit (noAsk = 55c <= 56 - 1) fills realistically at 56c
  const crossRes = sim.onMarketTick({
    ticker: "KXETH15M-TEST",
    yesBidCents: 45,
    yesAskCents: 47,
    noBidCents: 53,
    noAskCents: 55,
    nowMs: t0 + 4_000,
  });
  assert.equal(crossRes.filledCount, 1);
  assert.equal(sim.getSummary().filledOrders, 1);

  // +5s, +30s, +60s post-fill markout checks (noMid rises to 58c, 60c, 62c => positive markout +2c, +4c, +6c)
  sim.onMarketTick({
    ticker: "KXETH15M-TEST",
    yesBidCents: 41,
    yesAskCents: 43,
    noBidCents: 57,
    noAskCents: 59,
    nowMs: t0 + 10_000,
  });
  sim.onMarketTick({
    ticker: "KXETH15M-TEST",
    yesBidCents: 39,
    yesAskCents: 41,
    noBidCents: 59,
    noAskCents: 61,
    nowMs: t0 + 36_000,
  });
  sim.onMarketTick({
    ticker: "KXETH15M-TEST",
    yesBidCents: 37,
    yesAskCents: 39,
    noBidCents: 61,
    noAskCents: 63,
    nowMs: t0 + 66_000,
  });

  // Resolve ticker as NO win (outcomeYes = 0)
  const resolvedCount = sim.resolveTicker("KXETH15M-TEST", 0);
  assert.equal(resolvedCount, 1);

  // Also test toxic VPIN cancellation of a resting YES order before fill
  sim.submitShadowQuote({
    ticker: "KXBTC15M-CANCEL",
    seriesTicker: "KXBTC15M",
    side: "yes",
    limitCents: 54,
    contracts: 3,
    fairSideProb: 0.64,
    estEdgeCents: 9.0,
    nowMs: t0 + 70_000,
    queuePenetrationCents: 1,
  });
  const cancelRes = sim.onMarketTick({
    ticker: "KXBTC15M-CANCEL",
    yesBidCents: 54,
    yesAskCents: 56,
    noBidCents: 44,
    noAskCents: 46,
    nowMs: t0 + 72_000,
    vpinCancelThreshold: 0.70,
    ofiSnapshot: {
      ticker: "KXBTC15M-CANCEL",
      samples: 6,
      stepOfi: -40,
      ofiNormalized: -0.8,
      vpinToxicity: 0.85,
      isToxicFlow: true,
      pressureSide: "no",
      reasonEs: "toxic",
    },
  });
  assert.equal(cancelRes.cancelledToxicCount, 1);

  const summary = sim.getSummary();
  assert.equal(summary.filledOrders, 1);
  assert.equal(summary.resolvedOrders, 1);
  assert.equal(summary.cancelledToxicOrders, 1);
  assert.equal(summary.avgMarkout5sCents, 2);
  assert.equal(summary.avgMarkout30sCents, 4);
  assert.equal(summary.avgMarkout60sCents, 6);
  assert.ok(summary.netPnlUsd > 1.2, `expected net PnL > $1.20 on 3ct NO win @ 56c, got ${summary.netPnlUsd}`);
});

test("V2.186.0: 2-window OOS promotion gate enforces |ΔEV| < 2.0c, PF >= 1.30, n >= 50 in BOTH holdout & forward", () => {
  assert.equal(DEFAULT_QUANT_OOS_GATE_CRITERIA.maxEvGapAbsCents, 2.0);
  assert.equal(DEFAULT_QUANT_OOS_GATE_CRITERIA.minProfitFactor, 1.3);
  assert.equal(DEFAULT_QUANT_OOS_GATE_CRITERIA.minSamplesPerWindow, 50);

  const makeGoodWindow = (n: number): OosEvalTradeSample[] =>
    Array.from({ length: n }, (_, i) =>
      i % 3 === 0
        ? { estEvCents: 8.0, realizedEvCents: -10.0, pnlUsd: -0.3, markout30sCents: -0.5 }
        : { estEvCents: 8.0, realizedEvCents: 16.5, pnlUsd: 0.5, markout30sCents: 1.5 }
    );

  // Under-sampled holdout => SHADOW_OBSERVATION
  const obs1 = evaluateQuantShadowOosGate({ holdoutSamples: makeGoodWindow(30), forwardSamples: [] });
  assert.equal(obs1.decision, "SHADOW_OBSERVATION");

  // Holdout passes, forward missing => SHADOW_OBSERVATION
  const obs2 = evaluateQuantShadowOosGate({ holdoutSamples: makeGoodWindow(50), forwardSamples: makeGoodWindow(25) });
  assert.equal(obs2.decision, "SHADOW_OBSERVATION");
  assert.equal(obs2.holdout.passed, true);

  // Both holdout & forward pass => PROMOTE_READY
  const pass = evaluateQuantShadowOosGate({ holdoutSamples: makeGoodWindow(54), forwardSamples: makeGoodWindow(54) });
  assert.equal(pass.decision, "PROMOTE_READY");
  assert.equal(pass.holdout.passed, true);
  assert.equal(pass.forward.passed, true);
  assert.ok(pass.holdout.evGapAbsCents < 2.0);
  assert.ok((pass.holdout.profitFactor ?? 0) >= 1.3);

  // Forward degrades (bad markout or high |ΔEV|) => REJECTED
  const badForward: OosEvalTradeSample[] = Array.from({ length: 50 }, () => ({
    estEvCents: 9.0,
    realizedEvCents: 2.0, // |ΔEV| = 7.0c >= 2.0c
    pnlUsd: 0.1,
    markout30sCents: -2.5,
  }));
  const rej = evaluateQuantShadowOosGate({ holdoutSamples: makeGoodWindow(54), forwardSamples: badForward });
  assert.equal(rej.decision, "REJECTED");
  assert.equal(rej.forward.passed, false);
});

test("V2.186.0/V2.191.0: Coinbase quant overlays (EWMA Vol Target <=1.0x, Funding Crowding Guard, Soft Drawdown Throttle) work & default ON in V2.191.0", () => {
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.volTargetEnabled, true);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.fundingGuardEnabled, true);
  assert.equal(DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG.drawdownThrottleEnabled, true);

  // High-vol 15m series (+/-1.2% per bar => >200% annualized vol) scales strictly down (< 1.0x)
  const highVolCandles = makeCandles(Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 1.2 : -1.2)));
  const highVolRes = computeEwmaVolatilityTargetScale({
    candles15m: highVolCandles,
    config: { volTargetEnabled: true, targetAnnualVolPct: 45, volMinScale: 0.35 },
  });
  assert.equal(highVolRes.enabled, true);
  assert.ok((highVolRes.realizedAnnualVolPct ?? 0) > 100);
  assert.ok(highVolRes.sizeMultiplier >= 0.35 && highVolRes.sizeMultiplier < 0.6);

  // Calm 15m series (+/-0.05% per bar) MUST NEVER exceed 1.0x leverage
  const calmCandles = makeCandles(Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.05)));
  const calmRes = computeEwmaVolatilityTargetScale({
    candles15m: calmCandles,
    config: { volTargetEnabled: true, targetAnnualVolPct: 45, volMinScale: 0.35 },
  });
  assert.equal(calmRes.sizeMultiplier, 1.0);

  // Funding crowding: +2.5 bps/h blocks LONG, allows SHORT, and skews passive S2 quotes downward (-2 ticks)
  const longBlocked = evaluateFundingRateOverlay({
    side: "LONG",
    hourlyFundingRate: 0.00025,
    config: { fundingGuardEnabled: true, fundingThrottleHourlyRate: 0.0001, fundingBlockHourlyRate: 0.0002, fundingMaxSkewTicks: 2 },
  });
  assert.equal(longBlocked.action, "BLOCK");
  assert.equal(longBlocked.sizeMultiplier, 0);
  assert.equal(longBlocked.s2QuoteSkewTicks, -2);

  const shortAllowed = evaluateFundingRateOverlay({
    side: "SHORT",
    hourlyFundingRate: 0.00025,
    config: { fundingGuardEnabled: true, fundingThrottleHourlyRate: 0.0001, fundingBlockHourlyRate: 0.0002, fundingMaxSkewTicks: 2 },
  });
  assert.equal(shortAllowed.action, "ALLOW");
  assert.equal(shortAllowed.sizeMultiplier, 1.0);

  // Soft Drawdown Throttle activates at >=50% of daily Kill Switch
  const ddThrottled = evaluateSoftDrawdownThrottle({
    consolidatedTodayPnlUsd: -110,
    dailyLossLimitUsd: 210, // 52.4% of limit
    consolidatedWeekPnlUsd: -110,
    weeklyLossLimitUsd: 490,
    config: { drawdownThrottleEnabled: true, drawdownSoftTriggerFraction: 0.5, drawdownThrottleScale: 0.5 },
  });
  assert.equal(ddThrottled.throttled, true);
  assert.equal(ddThrottled.sizeMultiplier, 0.5);

  // Composed overlay multiplies defensively and stays strictly <= 1.0x
  const composed = composeCoinbaseQuantOverlays({
    side: "LONG",
    candles15m: highVolCandles,
    hourlyFundingRate: 0.00012, // throttle 0.5x
    consolidatedTodayPnlUsd: -110,
    dailyLossLimitUsd: 210, // throttle 0.5x
    consolidatedWeekPnlUsd: -110,
    weeklyLossLimitUsd: 490,
    config: {
      volTargetEnabled: true,
      fundingGuardEnabled: true,
      drawdownThrottleEnabled: true,
    },
  });
  assert.equal(composed.blocked, false);
  assert.ok(composed.effectiveCapitalScale >= 0.15 && composed.effectiveCapitalScale <= 0.25);

  // Coinbase rules sanitizer preserves & clamps quantOverlays cleanly
  const sanitized = sanitizeCoinbaseStrategyRules(
    {
      quantOverlays: {
        volTargetEnabled: true,
        targetAnnualVolPct: 999, // clamped to 120
        volMinScale: 0.01, // clamped to 0.15
        fundingGuardEnabled: true,
        fundingThrottleHourlyRate: 0.00015,
        fundingBlockHourlyRate: 0.0001, // clamped >= throttle
        fundingMaxSkewTicks: 10, // clamped to 5
        drawdownThrottleEnabled: true,
        drawdownSoftTriggerFraction: 0.6,
        drawdownThrottleScale: 0.45,
      },
    },
    cloneCoinbaseStrategyRules(DEFAULT_COINBASE_STRATEGY_RULES)
  );
  assert.equal(sanitized.quantOverlays?.volTargetEnabled, true);
  assert.equal(sanitized.quantOverlays?.targetAnnualVolPct, 150);
  assert.equal(sanitized.quantOverlays?.volMinScale, 0.2);
  assert.equal(sanitized.quantOverlays?.fundingBlockHourlyRate, 0.00015);
  assert.equal(sanitized.quantOverlays?.fundingMaxSkewTicks, 5);
  assert.equal(sanitized.quantOverlays?.drawdownThrottleScale, 0.45);
});

test("V2.186.0: RSS 380 MB hardening & stale cache pruning (runtimeMonitor, orderbookFlow, TradingBot, CoinbaseBotManager)", () => {
  resetRuntimeMonitorForTest();
  // Default RSS warning threshold is tightened to 380 MB (safe buffer under Render 512 MB limit)
  const memAlerts = evaluateRuntimeHealthCheck({
    nowMs: Date.now() + 20 * 60_000,
    rssMb: 385,
  });
  assert.ok(memAlerts.some((a) => a.kind === "high_rss" && a.threshold === 380), "385 MB RSS must trigger high_rss at 380 MB threshold");

  // Orderbook flow history prunes stale entries cleanly
  resetOrderbookFlowHistoryForTest();
  const t0 = 1_700_000_000_000;
  computeOrderbookImbalance({ ticker: "KXBTC15M-OLD", yesLevels: [[50, 10]], noLevels: [[49, 10]], nowMs: t0 });
  computeOrderbookImbalance({ ticker: "KXETH15M-OLD", yesLevels: [[52, 10]], noLevels: [[47, 10]], nowMs: t0 });
  const obPruned = pruneOrderbookFlowHistory(t0 + 20 * 60_000, false);
  assert.equal(obPruned, 2);

  // TradingBot prunes quantOfiTracker & quantShadowSim without error
  const bot = new TradingBot(9987);
  bot.quantOfiTracker.recordQuote({
    ticker: "KXBTC15M-PRUNE",
    tsMs: t0,
    yesBidCents: 51,
    yesBidSize: 20,
    yesAskCents: 53,
    yesAskSize: 20,
  });
  bot.quantShadowSim.submitShadowQuote({
    ticker: "KXBTC15M-PRUNE",
    seriesTicker: "KXBTC15M",
    side: "yes",
    limitCents: 51,
    contracts: 3,
    fairSideProb: 0.65,
    estEdgeCents: 12,
    nowMs: t0,
    ttlMs: 10_000,
  });
  const botPruned = bot.pruneStaleState(Math.trunc((t0 + 30 * 60_000) / 1000), false);
  assert.ok(botPruned >= 2);
  assert.equal(bot.quantOfiTracker.size(), 0);

  // CoinbaseBotManager prunes all user bots safely
  const cbPruned = coinbaseBotManager.pruneAllBots(Date.now(), true);
  assert.ok(Number.isFinite(cbPruned) && cbPruned >= 0);
});

test("V2.186.0: Config persistence, backup/import, UI wiring & strict capital/LIVE safety guardrails", () => {
  const versionTxt = fs.readFileSync(path.join(ROOT, "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(versionTxt, "2.192.0");
  assert.equal(pkg.version, "2.192.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.192.0");

  // Strict safety defaults: all new algorithms OFF in LIVE, Kalshi lots & floors frozen, Coinbase stays PAPER
  assert.equal(DEFAULT_CONFIG.shadow_ofi_vpin_enabled, 0);
  assert.equal(DEFAULT_CONFIG.shadow_as_binary_maker_enabled, 0);
  assert.equal(DEFAULT_CONFIG.shadow_vpin_toxic_threshold, 0.65);
  assert.equal(DEFAULT_CONFIG.shadow_maker_queue_penetration_cents, 1);
  assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_shadow_enabled, 1);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
  assert.equal(DEFAULT_CONFIG.anti_slippage_min_edge_cents, 5);
  assert.equal(DEFAULT_CONFIG.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.order_size_pct, 4);
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");

  // Backup export & import round-trip preserves all 4 new Shadow keys
  const uid = 9988;
  saveConfig(
    {
      shadow_ofi_vpin_enabled: 1,
      shadow_as_binary_maker_enabled: 1,
      shadow_vpin_toxic_threshold: 0.72,
      shadow_maker_queue_penetration_cents: 2,
    },
    uid
  );
  const saved = getConfig(uid);
  const exported = buildExportableConfigPayload(saved, []);
  assert.equal(exported.config.shadow_ofi_vpin_enabled, 1);
  assert.equal(exported.config.shadow_as_binary_maker_enabled, 1);
  assert.equal(exported.config.shadow_vpin_toxic_threshold, 0.72);
  assert.equal(exported.config.shadow_maker_queue_penetration_cents, 2);

  const imported = parseImportedConfigPayload(exported, { user_id: uid, ...DEFAULT_CONFIG });
  assert.equal(imported.ok, true);
  if (imported.ok) {
    assert.equal(imported.configPatch.shadow_ofi_vpin_enabled, 1);
    assert.equal(imported.configPatch.shadow_as_binary_maker_enabled, 1);
    assert.equal(imported.configPatch.shadow_vpin_toxic_threshold, 0.72);
    assert.equal(imported.configPatch.shadow_maker_queue_penetration_cents, 2);
  }

  // Verify 4 new keys are in EXPORTABLE_CONFIG_KEYS and Coinbase overlays controls exist in partial HTML
  for (const k of [
    "shadow_ofi_vpin_enabled",
    "shadow_as_binary_maker_enabled",
    "shadow_vpin_toxic_threshold",
    "shadow_maker_queue_penetration_cents",
  ] as const) {
    assert.ok(EXPORTABLE_CONFIG_KEYS.includes(k), `${k} must be in EXPORTABLE_CONFIG_KEYS`);
  }
  const cbHtml = fs.readFileSync(path.join(ROOT, "templates/partials/crypto-portfolio.html"), "utf8");
  for (const id of [
    "cbRuleQoVolEnabled",
    "cbRuleQoTargetVolPct",
    "cbRuleQoVolMinScale",
    "cbRuleQoFundingEnabled",
    "cbRuleQoFundThrottleBps",
    "cbRuleQoFundBlockBps",
    "cbRuleQoFundMaxSkew",
    "cbRuleQoDdEnabled",
    "cbRuleQoDdTriggerPct",
    "cbRuleQoDdScale",
  ]) {
    assert.ok(cbHtml.includes(`id="${id}"`), `crypto-portfolio.html missing id="${id}"`);
  }
});
