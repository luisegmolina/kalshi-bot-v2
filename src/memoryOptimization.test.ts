import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { TradingBot } from "./botEngine.js";
import { PanicFadeShadowTracker } from "./panicFadeShadow.js";
import { KalshiClient, pruneSharedKalshiCaches } from "./kalshiClient.js";
import { pruneMarketAnalyzerCaches } from "./marketAnalyzer.js";
import { brtiStream } from "./brtiStream.js";
import { pruneDatabaseCaches } from "./database.js";
import { CoinbaseClient } from "./coinbaseClient.js";
import { evaluateRuntimeHealthCheck, resetRuntimeMonitorForTest } from "./runtimeMonitor.js";

test("V2.182.0: package.json start script enforces tight V8 heap limit and --expose-gc for 512 MB containers", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  assert.ok(pkg.scripts.start.includes("--max-old-space-size=256"), `expected 256MB old-space limit, got: ${pkg.scripts.start}`);
  assert.ok(pkg.scripts.start.includes("--expose-gc"), `expected --expose-gc flag, got: ${pkg.scripts.start}`);
});

test("V2.182.0: TradingBot.pruneStaleState fixes lastPosSync seconds unit and bounds all ticker Maps/Sets", () => {
  const bot = new TradingBot(1);
  const nowSec = 1_766_000_000;
  const nowMs = nowSec * 1000;

  // Fresh lastPosSync (stored in SECONDS) must NOT be deleted immediately!
  (bot as any).lastPosSync = {
    FRESH_TK: nowSec - 60,
    STALE_TK: nowSec - 7 * 3600,
  };

  // Populate unbounded ticker maps & sets
  for (let i = 0; i < 210; i++) {
    (bot as any).settledOrClosedTickers.set(`OLD_SETTLED_${i}`, nowMs - 40 * 60_000);
    (bot as any).lastQdiRejectLogMs.set(`QDI_${i}`, nowMs - 2 * 3600_000);
    (bot as any).slCountedTickers.add(`SL_${i}`);
    (bot as any).marketTargetByTicker.set(`TGT_${i}`, { targetPrice: 90000 + i, yesIsAbove: true });
    (bot as any).spotContextByTicker.set(`SPOT_${i}`, {
      spotPrice: 90000,
      targetPrice: 90000,
      yesIsAbove: true,
      updatedAtMs: nowMs - 45 * 60_000,
    });
    (bot as any).twapSamplesByTicker.set(`TWAP_${i}`, [{ tsMs: nowMs - 20 * 60_000, price: 90000 }]);
  }
  (bot as any).quotesByTicker["STALE_QUOTE"] = { yes_bid: 40, no_bid: 58, yes_ask: 42, no_ask: 60, updated_ms: nowMs - 30 * 60_000 };
  (bot as any).quotesByTicker["OPEN_QUOTE"] = { yes_bid: 50, no_bid: 48, yes_ask: 52, no_ask: 50, updated_ms: nowMs - 30 * 60_000 };
  bot.openPositions["OPEN_QUOTE"] = {
    ticker: "OPEN_QUOTE",
    side: "yes",
    entry_cents: 50,
    contracts: 1,
    high_bid: 50,
    sl_cents: 15,
    tp_cents: 0,
  } as any;

  (bot as any).sprint2CalibrationCache = { tsMs: nowMs - 120_000, report: {} };
  (bot as any).plattCalibrationCache = { tsMs: nowMs - 120_000, forwardTs: 0, report: {} };

  const pruned = bot.pruneStaleState(nowSec);
  assert.ok(pruned > 500, `expected >500 pruned entries, got ${pruned}`);

  assert.equal((bot as any).lastPosSync.FRESH_TK, nowSec - 60, "fresh lastPosSync in seconds must be retained");
  assert.equal((bot as any).lastPosSync.STALE_TK, undefined, "stale lastPosSync (>6h) must be deleted");
  assert.equal((bot as any).settledOrClosedTickers.size, 0);
  assert.equal((bot as any).lastQdiRejectLogMs.size, 0);
  assert.ok((bot as any).slCountedTickers.size <= 160);
  assert.ok((bot as any).marketTargetByTicker.size <= 80);
  assert.ok((bot as any).spotContextByTicker.size <= 80);
  assert.equal((bot as any).twapSamplesByTicker.size, 0);
  assert.equal((bot as any).quotesByTicker["STALE_QUOTE"], undefined);
  assert.ok((bot as any).quotesByTicker["OPEN_QUOTE"], "open position quote must be kept");
  assert.equal((bot as any).sprint2CalibrationCache, null);
  assert.equal((bot as any).plattCalibrationCache, null);
});

test("V2.182.0: PanicFadeShadowTracker.pruneStaleState bounds signalIssuedTickers, cooledTickersBySeries, and quote histories", () => {
  const tracker = new PanicFadeShadowTracker(600);
  const nowMs = Date.now();

  for (let i = 0; i < 420; i++) {
    (tracker as any).signalIssuedTickers.add(`TK_${i}`);
  }
  const seen = new Set<string>();
  for (let i = 0; i < 150; i++) {
    seen.add(`COOL_${i}`);
  }
  (tracker as any).cooledTickersBySeries.set("KXBTC15M", seen);
  (tracker as any).quoteHistoryByTicker.set("OLD_TK", [{ tsMs: nowMs - 10 * 60_000, yesMid: 50, noMid: 50, spotPrice: 90000 }]);
  (tracker as any).quoteHistoryByTicker.set("FRESH_TK", [{ tsMs: nowMs - 30_000, yesMid: 50, noMid: 50, spotPrice: 90000 }]);

  const pruned = tracker.pruneStaleState(nowMs, 5 * 60_000);
  assert.ok(pruned > 150);
  assert.ok((tracker as any).signalIssuedTickers.size <= 300);
  assert.ok((tracker as any).cooledTickersBySeries.get("KXBTC15M").size <= 60);
  assert.equal((tracker as any).quoteHistoryByTicker.has("OLD_TK"), false);
  assert.equal((tracker as any).quoteHistoryByTicker.has("FRESH_TK"), true);
});

test("V2.182.0: cache prune helpers safely evict expired entries across Kalshi, MarketAnalyzer, BRTI, Coinbase, and DB", () => {
  const nowMs = Date.now();
  const kClient = new KalshiClient("", "", "demo");
  (kClient as any).orderbookCache.set("OLD_OB", { ts: nowMs - 120_000, raw: {}, summary: {} });
  (kClient as any).restingOrdersCache.set("OLD_RO", { ts: nowMs - 120_000, orders: [] });
  (kClient as any).openPositionsCache.set("OLD_OP", { ts: nowMs - 120_000, positions: [] });
  (kClient as any).orderbookErrorCooldownUntil.set("OLD_CD", nowMs - 1000);
  assert.equal(kClient.pruneInstanceCaches(nowMs), 4);

  const cbClient = new CoinbaseClient();
  (cbClient as any).candleMemCache.set("OLD_CB", { fetchedAtMs: nowMs - 10 * 60_000, candles: [] });
  assert.equal(cbClient.pruneMemCache(nowMs), 1);

  brtiStream.recordTick("KXBTC15M", 95000, nowMs - 20 * 60_000);
  brtiStream.recordTick("KXBTC15M", 95100, nowMs);
  const brtiPruned = brtiStream.pruneStaleQuotes(nowMs, 15 * 60_000);
  assert.ok(brtiPruned >= 1);

  assert.ok(pruneSharedKalshiCaches(nowMs, true) >= 0);
  assert.ok(pruneMarketAnalyzerCaches(nowMs, true) >= 0);
  assert.ok(pruneDatabaseCaches(true) >= 0);
});

test("V2.182.0: evaluateRuntimeHealthCheck invokes onMemoryPressure before alerting and skips false-positive push if RSS recovers", () => {
  resetRuntimeMonitorForTest();
  let pressureCalled = 0;

  // Case 1: RSS drops below threshold after cleanup/GC -> NO alert emitted
  const alertsRecovered = evaluateRuntimeHealthCheck({
    nowMs: 1_000_000,
    rssMb: 392,
    rssWarnThresholdMb: 380,
    onMemoryPressure: () => {
      pressureCalled++;
      return 295.4;
    },
  });
  assert.equal(pressureCalled, 1);
  assert.equal(alertsRecovered.length, 0);

  // Case 2: RSS remains above threshold after cleanup/GC -> alert emitted with honest post-GC value
  const alertsStillHigh = evaluateRuntimeHealthCheck({
    nowMs: 1_020_000,
    rssMb: 412,
    rssWarnThresholdMb: 380,
    onMemoryPressure: () => {
      pressureCalled++;
      return 391.2;
    },
  });
  assert.equal(pressureCalled, 2);
  assert.equal(alertsStillHigh.length, 1);
  assert.equal(alertsStillHigh[0].kind, "high_rss");
  assert.equal(alertsStillHigh[0].value, 391.2);
  assert.ok(alertsStillHigh[0].message.includes("tras limpieza/GC desde 412.0 MB"));
});
