import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { KalshiClient, inferTargetShardForTicker } from "./kalshiClient.js";
import { KalshiWsStream } from "./kalshiWs.js";
import {
  TradingBot,
  extractStrikeDecimals,
  extractTargetPrice,
  resolveAuthoritativeMarketTarget,
} from "./botEngine.js";
import {
  initDb,
  saveConfig,
  getTodayRealizedPnl,
  getRecentTrades,
  recordTrade,
} from "./database.js";
import { isClosedTradeSide } from "./analytics.js";
import { formatTelegramTradeHtml } from "./telegramAlerts.js";
import {
  BrtiStreamHub,
  computeBrtiComposite,
  computeRealtimePrediction,
} from "./brtiStream.js";

test("KalshiClient.getOpenPositions sends count_filter=position, settlement_status=unsettled, and paginates cursor", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const client = new KalshiClient("k", pem, "demo");
  const seenPaths: string[] = [];

  (client as any).request = async (_method: string, path: string) => {
    seenPaths.push(path);
    if (!path.includes("cursor=")) {
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        ticker: `KXBTC15M-PAGE1-${i}`,
        position: i === 0 ? 10 : 0,
        market_exposure: i === 0 ? 450 : 0,
      }));
      return { market_positions: page1, cursor: "CUR_PAGE_2" };
    }
    return {
      market_positions: [
        { ticker: "KXETH15M-PAGE2-ACTIVE", position: -7, market_exposure_dollars: "3.50" },
      ],
      cursor: "",
    };
  };

  const positions = await client.getOpenPositions();
  assert.ok(positions);
  assert.equal(seenPaths.length, 2);
  assert.match(seenPaths[0], /settlement_status=unsettled/);
  assert.match(seenPaths[0], /count_filter=position/);
  assert.match(seenPaths[1], /cursor=CUR_PAGE_2/);
  assert.equal(positions.length, 2);
  assert.deepEqual(
    positions.map((p) => ({ ticker: p.ticker, side: p.side, contracts: p.contracts })),
    [
      { ticker: "KXBTC15M-PAGE1-0", side: "yes", contracts: 10 },
      { ticker: "KXETH15M-PAGE2-ACTIVE", side: "no", contracts: 7 },
    ]
  );
});

test("KalshiWsStream uses V2 update_subscription with server sid for add_markets and delete_markets", () => {
  const ws = new KalshiWsStream("demo", () => ({}));
  const sent: any[] = [];
  (ws as any).connected = true;
  (ws as any).sendJson = (obj: any) => sent.push(obj);

  // Initial subscribe before sid is known
  ws.ensureSubscribed(["KXBTC15M-R1"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cmd, "subscribe");
  assert.deepEqual(sent[0].params.market_tickers, ["KXBTC15M-R1"]);

  // Receive server subscribed confirmation with sid=77
  (ws as any).handleTextMessage(JSON.stringify({ type: "subscribed", msg: { channel: "orderbook_delta", sid: 77 } }));

  // Fill up to 40 subscribed tickers -> should use update_subscription add_markets with sid=77
  const batch39 = Array.from({ length: 39 }, (_, i) => `KXBTC15M-R${i + 2}`);
  ws.ensureSubscribed(batch39);
  const addCmd = sent[sent.length - 1];
  assert.equal(addCmd.cmd, "update_subscription");
  assert.equal(addCmd.params.sid, 77);
  assert.equal(addCmd.params.action, "add_markets");
  assert.equal(addCmd.params.market_tickers.length, 39);

  // Adding a 41st ticker evicts oldest (KXBTC15M-R1) via update_subscription delete_markets (never invalid unsubscribe schema)
  sent.length = 0;
  ws.ensureSubscribed(["KXBTC15M-R41"]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].cmd, "update_subscription");
  assert.equal(sent[0].params.sid, 77);
  assert.equal(sent[0].params.action, "delete_markets");
  assert.deepEqual(sent[0].params.market_tickers, ["KXBTC15M-R1"]);
  assert.equal(sent[1].cmd, "update_subscription");
  assert.equal(sent[1].params.sid, 77);
  assert.equal(sent[1].params.action, "add_markets");
  assert.deepEqual(sent[1].params.market_tickers, ["KXBTC15M-R41"]);

  // Disconnect resets sid to null
  (ws as any).handleDisconnect();
  assert.equal((ws as any).orderbookSid, null);
});

test("KalshiWsStream honors custom 80-ticker cap and quietConnectionMaxAgeMs while connection is alive", () => {
  const ws = new KalshiWsStream("demo", () => ({}), 80);
  const sent: any[] = [];
  (ws as any).connected = true;
  (ws as any).sendJson = (obj: any) => sent.push(obj);

  ws.ensureSubscribed(["KXBTC15M-C1"]);
  (ws as any).handleTextMessage(JSON.stringify({ type: "subscribed", msg: { channel: "orderbook_delta", sid: 88 } }));

  // Subscribing 60 more tickers (total 61 <= 80) must not evict C1
  const batch60 = Array.from({ length: 60 }, (_, i) => `KXBTC15M-C${i + 2}`);
  ws.ensureSubscribed(batch60);
  assert.equal(sent.some((m) => m.params?.action === "delete_markets"), false);

  // Receive a resting snapshot on KXBTC15M-C1 and simulate 12s of quiet book while WS still gets heartbeats/deltas
  (ws as any).handleTextMessage(
    JSON.stringify({
      type: "orderbook_snapshot",
      msg: { market_ticker: "KXBTC15M-C1", yes: [[62, 10]], no: [[36, 12]] },
    })
  );
  const book = (ws as any).books.get("KXBTC15M-C1");
  assert.ok(book);
  book.updatedAtMs = Date.now() - 12_000;
  (ws as any).lastMessageAtMs = Date.now() - 1_000;

  // Without quietConnectionMaxAgeMs (3.5s TTL), book expires
  assert.equal(ws.getBookSummary("KXBTC15M-C1", 3500, 5), null);
  // With quietConnectionMaxAgeMs (45s TTL) while connection is alive, resting L2 book remains fresh
  const fresh = ws.getBookSummary("KXBTC15M-C1", 3500, 5, 45_000);
  assert.ok(fresh);
  assert.equal(fresh.yes_bid, 62);
  assert.equal(fresh.no_bid, 36);

  // If connection itself goes silent (>30s), quietConnectionMaxAgeMs must no longer keep the book alive
  (ws as any).lastMessageAtMs = Date.now() - 35_000;
  assert.equal(ws.getBookSummary("KXBTC15M-C1", 3500, 5, 45_000), null);
});

test("TradingBot checkTpSl retains tp_order_id when cancelOrderFast fails transiently instead of trapping position", async () => {
  initDb();
  const uid = 9101;
  saveConfig({ mode: "demo", sl_cents: 10, tp_cents: 15, strike_shield_enabled: 0 }, uid);
  const bot = new TradingBot(uid);
  const ticker = "KXBTC15M-26NOV-T90000";
  bot.openPositions[ticker] = {
    side: "yes",
    entry_cents: 50,
    contracts: 10,
    opened_at_ms: Date.now() - 120_000,
    tp_order_id: "TP-OID-999",
    tp_price: 65,
    tp_cents: 15,
    sl_cents: 10,
  };

  let sellCalled = false;
  const mockClient: any = {
    cancelOrderFast: async () => ({ ok: false, notFound: false, error: "503 Service Unavailable", latency_ms: 40 }),
    sellPosition: async () => {
      sellCalled = true;
      return { filled: 10, avg_price_cents: 38, latency_ms: 20 };
    },
  };

  const cfg = (bot as any).getRuntimeConfig();
  await (bot as any).checkTpSl(mockClient, cfg, ticker, 38, 62, {}, 2);

  assert.equal(sellCalled, false, "must not send IOC sell while TP contracts are still locked");
  assert.equal(bot.openPositions[ticker]?.tp_order_id, "TP-OID-999", "must retain tp_order_id for next tick retry");
  assert.equal(bot.openPositions[ticker]?.tp_price, 65, "must retain tp_price for next tick retry");
});

test("TradingBot snipeEndgameOpportunity and reversePosition enforce ALLOW_LIVE_TRADING guard", async () => {
  initDb();
  const uid = 9102;
  const prevAllow = process.env.ALLOW_LIVE_TRADING;
  try {
    process.env.ALLOW_LIVE_TRADING = "0";
    saveConfig({ mode: "live" }, uid);
    const bot = new TradingBot(uid);

    const snipeRes = await bot.snipeEndgameOpportunity("KXBTC15M-26NOV-T90000", 25);
    assert.equal(snipeRes.ok, false);
    assert.match(String(snipeRes.error), /ALLOW_LIVE_TRADING/);

    const revRes = await bot.reversePosition("KXBTC15M-26NOV-T90000");
    assert.equal(revRes.ok, false);
    assert.match(String(revRes.error), /ALLOW_LIVE_TRADING/);
  } finally {
    if (prevAllow === undefined) delete process.env.ALLOW_LIVE_TRADING;
    else process.env.ALLOW_LIVE_TRADING = prevAllow;
  }
});

test("runWeekendOverreactionCycle reads nested orderbook summary, places postOnly entry, tracks post-cancel fill, and accounts TIME_STOP/SL PnL", async () => {
  initDb();
  const uid = 9103;
  saveConfig(
    {
      mode: "demo",
      strategy_mode: "weekend_overreaction",
      enabled_series: ["KXBTC15M"],
      series_ticker: "KXBTC15M",
      order_size_pct: 5,
      max_order_usd: 25,
      sl_cents: 8,
    },
    uid
  );
  const bot = new TradingBot(uid);
  bot.running = true;
  bot.lastBalance = 500;
  bot.lastBalanceTs = Date.now();

  const ticker = "KXBTC15M-26NOV-WKND";
  const closeIso = new Date(Date.now() + 90_000).toISOString(); // 90s left (<=120s) -> triggers TIME_STOP for an open position!

  // Pre-seed an open weekend position with a resting TP order to verify SL/TIME_STOP exit path with nested `{ summary }`
  bot.openPositions[ticker] = {
    side: "yes",
    entry_cents: 42,
    contracts: 10,
    opened_at_ms: Date.now() - 300_000,
    tp_order_id: "WKND-TP-1",
    tp_price: 60,
    tp_cents: 18,
    sl_cents: 8,
    entry_is_maker: true,
  };
  bot.registerKnownTpOrder({
    order_id: "WKND-TP-1",
    ticker,
    side: "yes",
    entry_cents: 42,
    tp_price: 60,
    contracts: 10,
    placed_at_ms: Date.now() - 300_000,
    entry_is_maker: true,
    scale_out_50: false,
  });

  const cancelledOrderIds: string[] = [];
  let soldLimit = 0;
  const mockClient: any = {
    getBalance: async () => 500,
    getOpenMarkets: async () => [{ ticker, close_time: closeIso }],
    // Real KalshiClient.getLiveOrderbookSummaryFast returns `{ summary, source }`!
    getLiveOrderbookSummaryFast: async () => ({
      source: "ws",
      summary: {
        yes_bid: 39,
        yes_ask: 41,
        no_bid: 59,
        no_ask: 61,
        yes_levels: [[39, 500]],
        no_levels: [[59, 500]],
      },
    }),
    cancelOrderFast: async (oid: string) => {
      cancelledOrderIds.push(oid);
      return { ok: true, notFound: false, latency_ms: 15 };
    },
    sellPosition: async (_tk: string, _side: string, contracts: number, limitCents: number) => {
      soldLimit = limitCents;
      return { ok: true, order_id: "WKND-EXIT-1", filled: contracts, avg_price_cents: 39, latency_ms: 18 };
    },
  };

  const cfg = (bot as any).getRuntimeConfig();
  const managed = await (bot as any).runWeekendOverreactionCycle(cfg, mockClient, "2026-11-28");

  assert.equal(managed.has(ticker), true);
  assert.deepEqual(cancelledOrderIds, ["WKND-TP-1"]);
  assert.equal(soldLimit, 39, "TIME_STOP attempt 0 with sprint2_staged_exit_enabled=1 starts at 0c slip (best_bid)");
  assert.equal(bot.openPositions[ticker], undefined, "position must be closed and removed");
  assert.equal(bot.getKnownTpOrder("WKND-TP-1"), undefined, "knownTpOrders must be cleared by order_id");

  const trades = getRecentTrades(5, uid, "demo");
  assert.equal(trades.length, 1);
  assert.equal(trades[0].side, "yes (TIME_STOP)");
  assert.equal(trades[0].cost_usd, 0);
  assert.ok(trades[0].pnl_usd < 0, "realized TIME_STOP loss must be negative");
  assert.ok(getTodayRealizedPnl("demo", uid) < 0, "TIME_STOP trade must count toward today realized PnL");
});

test("TIME_STOP closed side classification and KXTON15M shard #2 routing", () => {
  assert.equal(isClosedTradeSide("yes (TIME_STOP)"), true);
  assert.equal(isClosedTradeSide("no (SL)"), true);
  const html = formatTelegramTradeHtml({
    mode: "live",
    ticker: "KXBTC15M-26NOV-T90000",
    side: "yes (TIME_STOP)",
    contracts: 5,
    priceCents: 40,
    pnlUsd: -0.5,
    reason: "Time-stop",
  });
  assert.match(html, /CIERRE \/ LIQUIDACIÓN/);
  assert.equal(inferTargetShardForTicker("KXTON15M-26NOV-T500"), 2);

  // Confirm recordTrade + getTodayRealizedPnl includes TIME_STOP even when PnL is negative
  initDb();
  const uid = 9104;
  recordTrade({
    mode: "demo",
    ticker: "KXBTC15M-TS-CHECK",
    side: "no (TIME_STOP)",
    contracts: 4,
    price_cents: 35,
    cost_usd: 0,
    pnl_usd: -1.25,
    status: "TIME_STOP",
    reason: "test time stop",
    user_id: uid,
  });
  assert.equal(getTodayRealizedPnl("demo", uid), -1.25);
});

test("TradingBot.pruneStaleTickerMaps bounds knownTpOrders and weekend maps over 7-day runs", () => {
  initDb();
  const bot = new TradingBot(9105);
  const nowSec = Date.now() / 1000;
  const oldMs = Date.now() - 3 * 3600_000;

  for (let i = 0; i < 45; i++) {
    (bot as any).knownTpOrders.set(`OLD-OID-${i}`, {
      order_id: `OLD-OID-${i}`,
      ticker: `KXBTC15M-OLD-${i}`,
      side: "yes",
      entry_cents: 50,
      tp_price: 65,
      contracts: 1,
      placed_at_ms: oldMs,
    });
    (bot as any).weekendBlockStates.set(`KXBTC15M-OLD-${i}`, {
      ticker: `KXBTC15M-OLD-${i}`,
      pOpenYesCents: 50,
      pOpenRecordedAtSec: 840,
      entered: false,
    });
  }
  for (let i = 0; i < 25; i++) {
    (bot as any).weekendSlBreachedSinceMs.set(`KXBTC15M-OLD-${i}`, oldMs);
    (bot as any).weekendPendingPartialExit.add(`KXBTC15M-OLD-${i}`);
  }

  (bot as any).pruneStaleTickerMaps(nowSec);

  assert.equal((bot as any).knownTpOrders.size, 0);
  assert.ok((bot as any).weekendBlockStates.size <= 20);
  assert.equal((bot as any).weekendSlBreachedSinceMs.size, 0);
  assert.equal((bot as any).weekendPendingPartialExit.size, 0);
});

test("resolveAuthoritativeMarketTarget & extractStrikeDecimals match exact Kalshi floor_strike and reject stale/cross-series data", () => {
  const nowMs = Date.UTC(2026, 10, 29, 7, 20, 0);
  const futureClose = new Date(nowMs + 10 * 60_000).toISOString();
  const expiredClose = new Date(nowMs - 5_000).toISOString();

  // Exact 4-decimal SOL strike preservation via custom_strike.round_digits + floor_strike
  const solMkt = {
    ticker: "KXSOL15M-26NOV290230-30",
    close_time: futureClose,
    floor_strike: 70.7213,
    strike_type: "greater_or_equal",
    custom_strike: { round_digits: "4" },
    yes_sub_title: "Target Price: $70.7213",
  };
  assert.equal(extractStrikeDecimals(solMkt, 70.7213, 2), 4);
  const solRes = resolveAuthoritativeMarketTarget({
    series: "KXSOL15M",
    fallbackDecimals: 2,
    nowMs,
    fetchedMarket: solMkt,
  });
  assert.equal(solRes.target_source, "kalshi_live");
  assert.equal(solRes.target_price, 70.7213);
  assert.equal(solRes.target_decimals, 4);
  assert.equal(solRes.yes_is_above, true);

  // Expired market or mismatched series must NEVER be accepted as BTC's strike
  const staleRes = resolveAuthoritativeMarketTarget({
    series: "KXBTC15M",
    fallbackDecimals: 2,
    nowMs,
    botCachedEntry: {
      market: { ticker: "KXBTC15M-OLD", close_time: expiredClose, floor_strike: 58000.12 },
      closeMs: Date.parse(expiredClose),
    },
    copilotSnapshot: {
      series: "KXETH15M",
      ticker: "KXETH15M-26NOV290230-30",
      target_price: 1648.36,
      close_time: futureClose,
    },
  });
  assert.equal(staleRes.target_source, "none");
  assert.equal(staleRes.target_price, null);

  // Market open with TBD floor_strike must report kalshi_tbd (null target_price), never invent a fake price
  const tbdRes = resolveAuthoritativeMarketTarget({
    series: "KXBTC15M",
    fallbackDecimals: 2,
    nowMs,
    fetchedMarket: {
      ticker: "KXBTC15M-26NOV290245-45",
      close_time: futureClose,
      floor_strike: null,
      yes_sub_title: "Target price: TBD",
    },
  });
  assert.equal(tbdRes.target_source, "kalshi_tbd");
  assert.equal(tbdRes.target_price, null);
  assert.equal(tbdRes.ticker, "KXBTC15M-26NOV290245-45");

  // Placeholder floor_strike: 0 falls back cleanly to yes_sub_title
  assert.equal(
    extractTargetPrice({ floor_strike: 0, yes_sub_title: "Target Price: $59,455.37" }),
    59455.37
  );
});

test("getActiveMarketFast uses short 1.5s TTL when Kalshi floor_strike is initially TBD at rollover", async () => {
  initDb();
  const bot = new TradingBot(9106);
  const closeIso = new Date(Date.now() + 14 * 60_000).toISOString();
  let calls = 0;
  const fakeClient: any = {
    getOpenMarkets: async (series: string) => {
      calls++;
      if (calls === 1) {
        return [{ ticker: `${series}-26NOV290245-45`, close_time: closeIso, floor_strike: null, yes_sub_title: "Target price: TBD" }];
      }
      return [{ ticker: `${series}-26NOV290245-45`, close_time: closeIso, floor_strike: 59455.37, yes_sub_title: "Target Price: $59,455.37" }];
    },
  };

  const first = await bot.getActiveMarketFast(fakeClient, "KXBTC15M");
  assert.equal(calls, 1);
  assert.equal(extractTargetPrice(first), null);

  // Simulate 1.6s elapsed since TBD fetch: must refresh and pick up official floor_strike (NOT stay cached for 30s!)
  const entry = bot.getCachedActiveMarketEntry("KXBTC15M");
  assert.ok(entry);
  entry.ts -= 1_600;

  const second = await bot.getActiveMarketFast(fakeClient, "KXBTC15M");
  assert.equal(calls, 2);
  assert.equal(extractTargetPrice(second), 59455.37);

  // Once floor_strike is present, subsequent call within 20s must hit cache (0 extra HTTP calls)
  const entry2 = bot.getCachedActiveMarketEntry("KXBTC15M");
  assert.ok(entry2);
  entry2.ts -= 5_000;
  const third = await bot.getActiveMarketFast(fakeClient, "KXBTC15M");
  assert.equal(calls, 2);
  assert.equal(extractTargetPrice(third), 59455.37);
});

test("computeBrtiComposite computes BRTI median, filters stale feeds and single-exchange outliers", () => {
  const now = 1_700_000_000_000;
  // 3 fresh quotes + 1 outlier (>0.45% off median) + 1 stale (>15s old)
  const res = computeBrtiComposite(
    [
      { exchange: "coinbase", bid: 60000, ask: 60002, mid: 60001, tsMs: now - 100 },
      { exchange: "kraken", bid: 59998, ask: 60000, mid: 59999, tsMs: now - 200 },
      { exchange: "bitstamp", bid: 60002, ask: 60004, mid: 60003, tsMs: now - 300 },
      { exchange: "gemini", bid: 61500, ask: 61510, mid: 61505, tsMs: now - 150 }, // +2.5% outlier -> must drop
      { exchange: "rest", bid: 55000, ask: 55002, mid: 55001, tsMs: now - 25_000 }, // stale -> must ignore
    ],
    now,
    15_000
  );
  assert.ok(res);
  assert.equal(res.spot, 60001);
  assert.equal(res.sources, 3);
  assert.deepEqual(res.exchanges.slice().sort(), ["bitstamp", "coinbase", "kraken"]);
  assert.equal(res.tsMs, now - 100);

  // All stale returns null
  assert.equal(
    computeBrtiComposite([{ exchange: "coinbase", bid: 60000, ask: 60002, mid: 60001, tsMs: now - 20_000 }], now, 15_000),
    null
  );
});

test("BrtiStreamHub records external quotes, maintains monotonic 1-second tick ring buffer, and caps at 1080 ticks", () => {
  const hub = new BrtiStreamHub();
  const nowSec = Math.floor(Date.now() / 1000);
  const baseSec = nowSec - 10;
  // Record out-of-order / duplicate second ticks -> must deduplicate same second and ignore backward timestamp
  hub.recordTick("KXBTC15M", 60000, baseSec * 1000 + 100);
  hub.recordTick("KXBTC15M", 60005, baseSec * 1000 + 800); // same second updates value
  hub.recordTick("KXBTC15M", 59990, (baseSec - 5) * 1000); // older second ignored
  hub.recordTick("KXBTC15M", 60010, (baseSec + 1) * 1000);

  const ticks = hub.getRecentTicks1s("KXBTC15M", 60);
  assert.deepEqual(ticks, [
    { time: baseSec, value: 60005 },
    { time: baseSec + 1, value: 60010 },
  ]);

  // Verify 1080-second ring buffer cap on a fresh series
  const capStart = nowSec - 1079;
  for (let i = 0; i < 1200; i++) {
    hub.recordTick("KXETH15M", 2000 + i, (capStart - 120 + i) * 1000);
  }
  const allTicks = hub.getRecentTicks1s("KXETH15M", 1080);
  assert.equal(allTicks.length, 1080);
  assert.equal(allTicks[allTicks.length - 1].value, 3199);
  assert.equal(allTicks[0].time, capStart);
});

test("computeRealtimePrediction computes Kalshi parity, GBM model probability, edge cents, and winning side", () => {
  const pred = computeRealtimePrediction({
    spot: 60120,
    targetPrice: 60000,
    yesIsAbove: true,
    minutesLeft: 5,
    atrPct: 0.12,
    yesBid: 64,
    yesAsk: 66,
    noBid: 34,
    noAsk: 36,
  });
  assert.equal(pred.winning_side, "yes");
  assert.equal(pred.delta_usd, 120);
  assert.equal(pred.kalshi_yes_pct, 65);
  assert.equal(pred.kalshi_no_pct, 35);
  assert.ok(pred.model_yes_pct !== null && pred.model_yes_pct > 55 && pred.model_yes_pct < 99.5);
  assert.equal(pred.edge_yes_cents, Number((pred.model_yes_pct! - 66).toFixed(1)));
  assert.equal(pred.edge_no_cents, Number(((100 - pred.model_yes_pct!) - 36).toFixed(1)));

  // Below strike flips winning_side to no when yesIsAbove=true
  const predNo = computeRealtimePrediction({
    spot: 59850,
    targetPrice: 60000,
    yesIsAbove: true,
    minutesLeft: 5,
    atrPct: 0.12,
    yesBid: 28,
    yesAsk: 30,
  });
  assert.equal(predNo.winning_side, "no");
  assert.ok(predNo.model_yes_pct !== null && predNo.model_yes_pct < 45);

  // Missing target returns null model fields while keeping Kalshi quotes intact
  const predTbd = computeRealtimePrediction({
    spot: 60000,
    targetPrice: null,
    yesIsAbove: true,
    minutesLeft: 5,
    atrPct: 0.12,
    yesBid: 49,
    yesAsk: 51,
  });
  assert.equal(predTbd.model_yes_pct, null);
  assert.equal(predTbd.winning_side, null);
  assert.equal(predTbd.kalshi_yes_pct, 50);
});


