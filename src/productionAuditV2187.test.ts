import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CoinbaseWsStream, type MinimalWebSocketLike } from "./coinbaseWs.js";
import { extractBitstampTopOfBook } from "./brtiStream.js";
import {
  evaluateRuntimeHealthCheck,
  resetRuntimeMonitorForTest,
} from "./runtimeMonitor.js";
import {
  createEmptyFunnelCounters,
  formatFunnelSummaryEs,
  recordFunnelPostAntislipBlock,
  recordFunnelStep,
} from "./automatonFunnel.js";
import {
  DEFAULT_CONFIG,
  DEFAULT_COINBASE_USER_CONFIG,
  getCoinbaseConfig,
  getMemoryDiagnostics,
  listCoinbaseConfigUserIds,
  pruneDatabaseCaches,
  resetInMemoryDbForTest,
  saveCoinbaseConfig,
} from "./database.js";
import { CoinbaseBotManager } from "./coinbaseBotEngine.js";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";

const ROOT = process.cwd();

function createMockWsFactory(): {
  factory: (url: string) => MinimalWebSocketLike;
  sockets: Array<MinimalWebSocketLike & { emitMessage: (raw: string) => void; emitOpen: () => void }>;
} {
  const sockets: Array<MinimalWebSocketLike & { emitMessage: (raw: string) => void; emitOpen: () => void }> = [];
  const factory = (_url: string): MinimalWebSocketLike => {
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const sock: any = {
      readyState: 1,
      send: (_data: string) => {},
      close: () => {
        sock.readyState = 3;
      },
      addEventListener: (type: string, fn: (ev: any) => void) => {
        let s = listeners.get(type);
        if (!s) {
          s = new Set();
          listeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: any) => void) => {
        listeners.get(type)?.delete(fn);
      },
      emitOpen: () => {
        for (const fn of listeners.get("open") || []) fn({});
      },
      emitMessage: (raw: string) => {
        for (const fn of listeners.get("message") || []) fn({ data: raw });
      },
    };
    sockets.push(sock);
    return sock;
  };
  return { factory, sockets };
}

test("V2.187.0: CoinbaseWsStream bounds L2 orderbook Maps to top-32 levels, preserves exact Top-5 OBI & clears on close", () => {
  const mock = createMockWsFactory();
  let lastSummary: any = null;
  const ws = new CoinbaseWsStream({
    productIds: ["BIP-20DEC30-CDE"],
    webSocketFactory: mock.factory,
    onBookUpdate: (_pid, summary) => {
      lastSummary = summary;
    },
  });
  ws.start();
  assert.equal(mock.sockets.length, 1);
  mock.sockets[0].emitOpen();

  // Feed 250 bid levels (99750..100000) and 250 ask levels (100005..100255)
  const updates: any[] = [];
  for (let i = 0; i < 250; i++) {
    updates.push({ side: "bid", price_level: String(100_000 - i), new_quantity: String(i < 5 ? 10 : 2) });
    updates.push({ side: "offer", price_level: String(100_005 + i), new_quantity: String(i < 5 ? 5 : 2) });
  }
  mock.sockets[0].emitMessage(
    JSON.stringify({
      channel: "l2_data",
      sequence_num: 1,
      timestamp: new Date().toISOString(),
      events: [{ type: "snapshot", product_id: "BIP-20DEC30-CDE", updates }],
    })
  );

  const diag = ws.getDiagnostics();
  assert.ok(diag.trackedBookBidLevels <= 32, `expected bids trimmed to <=32, got ${diag.trackedBookBidLevels}`);
  assert.ok(diag.trackedBookAskLevels <= 32, `expected asks trimmed to <=32, got ${diag.trackedBookAskLevels}`);
  assert.ok(lastSummary, "expected L2 summary emitted");
  assert.equal(lastSummary.bestBid, 100_000);
  assert.equal(lastSummary.bestAsk, 100_005);
  assert.equal(lastSummary.bidDepthTop5Contracts, 50);
  assert.equal(lastSummary.askDepthTop5Contracts, 25);
  assert.ok(lastSummary.obi > 0.3, `expected positive top-5 OBI, got ${lastSummary.obi}`);

  const pruned = ws.pruneBooks(16);
  assert.ok(pruned > 0, "pruneBooks(16) should trim from 32 down to 16 per side");
  assert.equal(ws.getDiagnostics().trackedBookBidLevels, 16);
  assert.equal(ws.getDiagnostics().trackedBookAskLevels, 16);

  ws.close();
  assert.equal(ws.getDiagnostics().trackedBookBidLevels, 0, "close() must release bid Map memory");
  assert.equal(ws.getDiagnostics().trackedBookAskLevels, 0, "close() must release ask Map memory");
});

test("V2.187.0: extractBitstampTopOfBook parses L1 bid/ask directly from 100-level Bitstamp frames without full array churn", () => {
  const fakeBids = Array.from({ length: 100 }, (_, i) => `["${(96500.5 - i * 0.5).toFixed(2)}","0.25"]`).join(",");
  const fakeAsks = Array.from({ length: 100 }, (_, i) => `["${(96501.0 + i * 0.5).toFixed(2)}","0.30"]`).join(",");
  const payload = `{"data":{"timestamp":"1760000000","microtimestamp":"1760000000123456","bids":[${fakeBids}],"asks":[${fakeAsks}]},"channel":"order_book_btcusd","event":"data"}`;

  const top = extractBitstampTopOfBook(payload);
  assert.ok(top);
  assert.equal(top.pair, "btcusd");
  assert.equal(top.bid, 96500.5);
  assert.equal(top.ask, 96501.0);

  // Ignores non-data control frames and crossed books
  assert.equal(extractBitstampTopOfBook(`{"event":"bts:subscription_succeeded","channel":"order_book_btcusd"}`), null);
  assert.equal(
    extractBitstampTopOfBook(`{"event":"data","channel":"order_book_ethusd","data":{"bids":[["3505.0","1"]],"asks":[["3500.0","1"]]}}`),
    null
  );
});

test("V2.187.0: runtimeMonitor triggers proactive soft RSS relief on every sweep (not gated by 20m alert cooldown) & includes memory breakdown on hard alert", () => {
  resetRuntimeMonitorForTest();
  const reliefModes: Array<"soft" | "hard" | undefined> = [];
  const t0 = 1_760_000_000_000;

  // 1) At 290 MB (>270 soft, <380 hard): soft relief fires, NO alert emitted
  const a1 = evaluateRuntimeHealthCheck({
    nowMs: t0,
    rssMb: 290,
    rssSoftReliefThresholdMb: 270,
    rssWarnThresholdMb: 380,
    alertCooldownMs: 20 * 60_000,
    onMemoryPressure: (_before, mode) => {
      reliefModes.push(mode);
      return 255;
    },
  });
  assert.equal(a1.length, 0);
  assert.deepEqual(reliefModes, ["soft"]);

  // 2) At 395 MB (>380 hard) and stays at 384 MB post-GC -> emits hard alert with heap/ext/ab breakdown
  const a2 = evaluateRuntimeHealthCheck({
    nowMs: t0 + 2 * 60_000,
    rssMb: 395,
    rssSoftReliefThresholdMb: 270,
    rssWarnThresholdMb: 380,
    alertCooldownMs: 20 * 60_000,
    onMemoryPressure: (_before, mode) => {
      reliefModes.push(mode);
      return 384;
    },
  });
  assert.equal(a2.length, 1);
  assert.equal(a2[0].kind, "high_rss");
  assert.match(a2[0].message, /heap=.*MB, ext=.*MB, ab=.*MB/);
  assert.deepEqual(reliefModes, ["soft", "hard"]);

  // 3) 2 minutes later (STILL inside 20m alert cooldown), RSS at 390 MB MUST STILL run onMemoryPressure!
  const a3 = evaluateRuntimeHealthCheck({
    nowMs: t0 + 4 * 60_000,
    rssMb: 390,
    rssSoftReliefThresholdMb: 270,
    rssWarnThresholdMb: 380,
    alertCooldownMs: 20 * 60_000,
    onMemoryPressure: (_before, mode) => {
      reliefModes.push(mode);
      return 360;
    },
  });
  assert.equal(a3.length, 0, "cooldown suppresses duplicate alert, NOT memory relief");
  assert.equal(reliefModes.length, 3, "onMemoryPressure must still execute during alert cooldown");
});

test("V2.187.0: Coinbase PAPER auto-resumes after server restart, respects user stop, and NEVER auto-starts LIVE", async () => {
  resetInMemoryDbForTest();
  const mock = createMockWsFactory();
  const mgr = new CoinbaseBotManager();

  const stubClientFactory = () =>
    ({
      resolveCfmNanoPerpProducts: async () => ({
        BTC: { asset: "BTC", productId: "BIP-20DEC30-CDE", contractSize: 0.01, priceIncrement: 5, sizeIncrement: 1, minContracts: 1, maxContracts: 1000, initialMarginRateLong: 0.25, initialMarginRateShort: 0.25, maintenanceMarginRate: 0.1 },
        ETH: { asset: "ETH", productId: "ETP-20DEC30-CDE", contractSize: 0.1, priceIncrement: 0.5, sizeIncrement: 1, minContracts: 1, maxContracts: 1000, initialMarginRateLong: 0.25, initialMarginRateShort: 0.25, maintenanceMarginRate: 0.1 },
        SOL: { asset: "SOL", productId: "SLP-20DEC30-CDE", contractSize: 5, priceIncrement: 0.05, sizeIncrement: 1, minContracts: 1, maxContracts: 1000, initialMarginRateLong: 0.25, initialMarginRateShort: 0.25, maintenanceMarginRate: 0.1 },
      }),
      getCandlesForAsset: async () => ({ source: "perp", candles: [] }),
      getFundingRate: async () => 0,
      pruneMemCache: () => 0,
    }) as any;

  // User 1: PAPER bot running prior to server restart
  saveCoinbaseConfig(1, { mode: "paper", auto_running: false, stopped_by_user: false });
  const bot1 = mgr.getBot(1, {
    clientFactory: stubClientFactory,
    wsFactory: mock.factory,
    pollIntervalMs: 60_000,
    batchFlushIntervalMs: 60_000,
  });
  const startRes = await bot1.start();
  assert.equal(startRes.ok, true);
  assert.equal(getCoinbaseConfig(1).auto_running, true);
  assert.equal(getCoinbaseConfig(1).stopped_by_user, false);

  // User 2: PAPER bot explicitly stopped by user (must NOT auto-resume)
  saveCoinbaseConfig(2, { mode: "paper", auto_running: false, stopped_by_user: true });

  // User 3: LIVE config with auto_running=true (must NEVER auto-start on boot!)
  saveCoinbaseConfig(3, { mode: "live", auto_running: true, stopped_by_user: false });

  // Simulate graceful server shutdown (preserves auto_running=true for user 1!)
  mgr.shutdownAll("Servidor reiniciando (SIGTERM).", { preserveAutoRunning: true });
  assert.equal(bot1.getStatus().running, false);
  assert.equal(getCoinbaseConfig(1).auto_running, true, "server shutdown must preserve auto_running=true");
  assert.equal(getCoinbaseConfig(1).stopped_by_user, false, "server shutdown must NOT mark stopped_by_user=true");

  assert.deepEqual(listCoinbaseConfigUserIds(), [1, 2, 3]);

  // Simulate fresh process boot restoring eligible PAPER bots
  const mgrAfterBoot = new CoinbaseBotManager();
  mgrAfterBoot.getBot(1, {
    clientFactory: stubClientFactory,
    wsFactory: mock.factory,
    pollIntervalMs: 60_000,
    batchFlushIntervalMs: 60_000,
  });
  const bootRes = await mgrAfterBoot.restorePaperBotsOnBoot();
  assert.deepEqual(bootRes.restoredUserIds, [1], "only active PAPER user 1 should auto-resume");
  assert.deepEqual(bootRes.skippedLiveUserIds, [3], "LIVE user 3 must be explicitly skipped");
  assert.equal(mgrAfterBoot.getBot(1).getStatus().running, true);

  // Now simulate explicit manual stop by user 1 -> must set auto_running=false & stopped_by_user=true
  mgrAfterBoot.getBot(1).stop("Detenido desde panel web");
  assert.equal(getCoinbaseConfig(1).auto_running, false);
  assert.equal(getCoinbaseConfig(1).stopped_by_user, true);

  const bootRes2 = await mgrAfterBoot.restorePaperBotsOnBoot();
  assert.deepEqual(bootRes2.restoredUserIds, [], "manually stopped PAPER bot must NOT auto-resume");

  mgrAfterBoot.resetForTest();
  mgr.resetForTest();
});

test("V2.187.0: Automaton 15m funnel tracks every post-anti-slippage block reason with zero silent drops", () => {
  const funnel = createEmptyFunnelCounters(1_760_000_000_000);

  // Simulate 5 signals passing anti-slippage, 0 orders sent, blocked by QDI + Smart Maker cooldown
  for (let i = 0; i < 5; i++) {
    recordFunnelStep(funnel, "KXETH15M", "scan");
    recordFunnelStep(funnel, "KXETH15M", "time_gamma");
    recordFunnelStep(funnel, "KXETH15M", "chop_strike");
    recordFunnelStep(funnel, "KXETH15M", "price_band");
    recordFunnelStep(funnel, "KXETH15M", "min_edge");
    recordFunnelStep(funnel, "KXETH15M", "anti_slippage");
  }
  recordFunnelPostAntislipBlock(funnel, "KXETH15M", "qdi_edge_gate");
  recordFunnelPostAntislipBlock(funnel, "KXETH15M", "qdi_edge_gate");
  recordFunnelPostAntislipBlock(funnel, "KXETH15M", "smart_maker_cooldown");
  recordFunnelPostAntislipBlock(funnel, "KXETH15M", "smart_maker_cooldown");
  recordFunnelPostAntislipBlock(funnel, "KXETH15M", "smart_maker_cooldown");

  assert.equal(funnel.passed_anti_slippage, 5);
  assert.equal(funnel.blocked_post_antislip, 5);
  assert.equal(funnel.orders_sent, 0);
  assert.equal(funnel.passed_anti_slippage, funnel.orders_sent + funnel.blocked_post_antislip);
  assert.equal(funnel.post_antislip_reasons.qdi_edge_gate, 2);
  assert.equal(funnel.post_antislip_reasons.smart_maker_cooldown, 3);
  assert.equal(funnel.by_series.KXETH15M.blocked_post_antislip, 5);

  const summary = formatFunnelSummaryEs(funnel);
  assert.match(summary, /anti-slip=5 → post-slip bloq=5 \[smart_maker_cooldown:3, qdi_edge_gate:2\] → órdenes=0/);
});

test("V2.187.0: Database memory diagnostics, start flags, version sync & strict safety invariants", () => {
  const versionTxt = fs.readFileSync(path.join(ROOT, "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(versionTxt, "2.189.0");
  assert.equal(pkg.version, "2.189.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.189.0");
  assert.ok(pkg.scripts.start.includes("--max-old-space-size=256"));
  assert.ok(pkg.scripts.start.includes("--max-semi-space-size=8"));
  assert.ok(pkg.scripts.start.includes("--expose-gc"));

  const mem = getMemoryDiagnostics();
  assert.equal(typeof mem.collections.coinbase_configs_cached, "number");
  assert.equal(typeof mem.collections.coinbase_trades, "number");
  assert.equal(typeof mem.collections.coinbase_equity_snapshots, "number");
  assert.equal(typeof mem.collections.coinbase_order_intents, "number");
  assert.equal(typeof mem.collections.panic_fade_shadow_signals, "number");
  assert.ok(pruneDatabaseCaches(true) >= 0);

  // Strict safety invariants untouched
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.stopped_by_user, false);
  assert.equal(DEFAULT_CONFIG.shadow_ofi_vpin_enabled, 0);
  assert.equal(DEFAULT_CONFIG.shadow_as_binary_maker_enabled, 0);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
});
