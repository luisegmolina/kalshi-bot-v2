import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  createUser,
  getConfig,
  getRecentTrades,
  initDb,
  isWithinTradingSchedule,
  resetInMemoryDbForTest,
  saveConfig,
} from "./database.js";
import { botManager, extractFillPricesCents, SERIES_SL_PAUSE_SEC } from "./botEngine.js";

const { privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

test("isWithinTradingSchedule handles both daytime and overnight hour windows", () => {
  // Daytime window: 09:00..17:59
  assert.equal(isWithinTradingSchedule(8, 9, 17), false);
  assert.equal(isWithinTradingSchedule(9, 9, 17), true);
  assert.equal(isWithinTradingSchedule(17, 9, 17), true);
  assert.equal(isWithinTradingSchedule(18, 9, 17), false);

  // Overnight window: 21:00..05:59
  assert.equal(isWithinTradingSchedule(20, 21, 5), false);
  assert.equal(isWithinTradingSchedule(21, 21, 5), true);
  assert.equal(isWithinTradingSchedule(0, 21, 5), true);
  assert.equal(isWithinTradingSchedule(5, 21, 5), true);
  assert.equal(isWithinTradingSchedule(6, 21, 5), false);
});

test("BotManager supervisor auto-starts on schedule, restores on restart, and respects manual user stop", () => {
  const prevTz = process.env.BOT_TIMEZONE;
  process.env.BOT_TIMEZONE = "UTC";
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("sched@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig(
      {
        mode: "demo",
        api_key_id: "demo-key-1",
        private_key_pem: privateKey,
        trade_start_hour: 9,
        trade_end_hour: 17,
        auto_schedule_start: 1,
      },
      user.id
    );

    // 1. Outside schedule (06:00 UTC) and not previously running -> stays idle
    const startedAt6 = botManager.superviseOnce(new Date("2026-11-24T06:00:00Z"));
    assert.equal(startedAt6, 0);
    assert.equal(botManager.getBot(user.id).running, false);

    // 2. Schedule arrives (09:00 UTC) -> starts automatically!
    const startedAt9 = botManager.superviseOnce(new Date("2026-11-24T09:05:00Z"));
    assert.equal(startedAt9, 1);
    assert.equal(botManager.getBot(user.id).running, true);
    assert.equal(getConfig(user.id).auto_running, 1);
    assert.equal(getConfig(user.id).stopped_by_user, 0);

    // 3. Simulate server restart at 02:00 UTC (outside schedule) while auto_running=1 -> restores bot without closing!
    botManager.resetForTest();
    assert.equal(botManager.getBot(user.id).running, false);
    const restored = botManager.superviseOnce(new Date("2026-11-25T02:00:00Z"));
    assert.equal(restored, 1);
    assert.equal(botManager.getBot(user.id).running, true);

    // 4. User manually stops the bot -> stopped_by_user=1, supervisor MUST NOT auto-start it even inside schedule!
    botManager.getBot(user.id).stop("Detenido por el usuario", true);
    assert.equal(botManager.getBot(user.id).running, false);
    assert.equal(getConfig(user.id).auto_running, 0);
    assert.equal(getConfig(user.id).stopped_by_user, 1);

    const afterManualStop = botManager.superviseOnce(new Date("2026-11-25T10:00:00Z"));
    assert.equal(afterManualStop, 0);
    assert.equal(botManager.getBot(user.id).running, false);

    // 5. User starts the bot manually again -> clears stopped_by_user
    botManager.getBot(user.id).start(true);
    assert.equal(botManager.getBot(user.id).running, true);
    assert.equal(getConfig(user.id).stopped_by_user, 0);
    assert.equal(getConfig(user.id).auto_running, 1);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
    if (prevTz === undefined) delete process.env.BOT_TIMEZONE;
    else process.env.BOT_TIMEZONE = prevTz;
  }
});

test("Bot never stops itself when LIVE mode is locked by ALLOW_LIVE_TRADING (holds in standby instead)", async () => {
  const prevLive = process.env.ALLOW_LIVE_TRADING;
  process.env.ALLOW_LIVE_TRADING = "0";
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("livehold@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig(
      {
        mode: "live",
        api_key_id: "live-key-1",
        private_key_pem: privateKey,
      },
      user.id
    );

    const bot = botManager.getBot(user.id);
    bot.start(true);
    await new Promise((r) => setTimeout(r, 80));

    // Must still be running (never auto-closed!) with clear standby reason
    assert.equal(bot.running, true);
    assert.equal(getConfig(user.id).auto_running, 1);
    assert.ok(bot.pauseReason.includes("ALLOW_LIVE_TRADING"));
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
    if (prevLive === undefined) delete process.env.ALLOW_LIVE_TRADING;
    else process.env.ALLOW_LIVE_TRADING = prevLive;
  }
});

test("Bot stops persistently when its background run loop rejects unexpectedly", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  initDb();

  const user = createUser("runloop-error@example.com", "StrongPass123!", "user", "monthly", 30);
  assert.ok(user);
  saveConfig({ mode: "demo", api_key_id: "demo-key-2", private_key_pem: privateKey }, user.id);
  const bot = botManager.getBot(user.id);
  const originalRunLoop = (bot as any).runLoop;

  try {
    (bot as any).runLoop = async () => {
      throw new Error("simulated loop failure");
    };
    bot.start(true);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(bot.running, false);
    assert.equal(getConfig(user.id).auto_running, 0);
    assert.equal(getConfig(user.id).stopped_by_user, 1);
  } finally {
    (bot as any).runLoop = originalRunLoop;
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("Per-series 2-SL pause isolates only the affected 15m series for 15 minutes and supports manual resume", () => {
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("slseries@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    const bot = botManager.getBot(user.id);
    const t0 = 1_800_000_000;

    assert.equal(SERIES_SL_PAUSE_SEC, 900);

    // 1. 1 SL on WTI + 1 SL on USDMXN must NOT pause either market or trigger a global pause
    const r1 = bot.recordSeriesOutcome("KXWTI15M-26NOV251245-45", "SL", t0);
    const r2 = bot.recordSeriesOutcome("KXUSDMXN15M-26NOV251245-45", "SL", t0 + 10);
    assert.equal(r1.paused, false);
    assert.equal(r1.streak, 1);
    assert.equal(r2.paused, false);
    assert.equal(r2.streak, 1);
    assert.equal(bot.isSeriesSlPaused("KXWTI15M", t0 + 10), false);
    assert.equal(bot.isSeriesSlPaused("KXUSDMXN15M", t0 + 10), false);
    assert.equal(bot.getPausedSeriesList(t0 + 10).length, 0);
    assert.equal(bot.pauseReason, "");

    // 2. 2nd consecutive SL on WTI pauses ONLY WTI for 15 minutes; USDMXN and BTC stay active
    const r3 = bot.recordSeriesOutcome("KXWTI15M-26NOV251300-00", "SL", t0 + 60);
    assert.equal(r3.paused, true);
    assert.equal(r3.streak, 0);
    assert.equal(r3.pauseUntil, t0 + 60 + 900);
    assert.equal(bot.isSeriesSlPaused("KXWTI15M", t0 + 61), true);
    assert.equal(bot.getSeriesSlPauseRemainingSec("KXWTI15M", t0 + 60), 900);
    assert.equal(bot.isSeriesSlPaused("KXUSDMXN15M", t0 + 61), false);
    assert.equal(bot.isSeriesSlPaused("KXBTC15M", t0 + 61), false);
    assert.equal(bot.pauseReason, "");

    // 3. Winning/protected close on USDMXN resets USDMXN streak without affecting WTI's pause
    const r4 = bot.recordSeriesOutcome("KXUSDMXN15M-26NOV251300-00", "WIN_OR_PROTECTED", t0 + 120);
    assert.equal(r4.streak, 0);
    assert.equal(bot.getSeriesSlStreak("KXUSDMXN15M"), 0);
    assert.equal(bot.isSeriesSlPaused("KXWTI15M", t0 + 120), true);

    // 4. getLiveMultiScan masks decision to 'wait' and shows sl_paused only on WTI
    bot.lastMultiScan = [
      {
        series: "KXWTI15M",
        asset: "WTI",
        status: "open",
        ticker: "KXWTI15M-26NOV251315-15",
        minutes_left: 11,
        yes_ask: 55,
        no_ask: 47,
        spread_cents: 2,
        decision: "yes",
        best_side: "yes",
        best_edge_cents: 9,
        confluence_score: 5,
        regime: "TREND",
      },
      {
        series: "KXBTC15M",
        asset: "BTC",
        status: "open",
        ticker: "KXBTC15M-26NOV251315-15",
        minutes_left: 11,
        yes_ask: 52,
        no_ask: 50,
        spread_cents: 2,
        decision: "yes",
        best_side: "yes",
        best_edge_cents: 8,
        confluence_score: 5,
        regime: "TREND",
      },
    ];
    const liveScan = bot.getLiveMultiScan(t0 + 160);
    assert.equal(liveScan[0].sl_paused, true);
    assert.equal(liveScan[0].sl_pause_remaining_s, 800);
    assert.equal(liveScan[0].decision, "wait");
    assert.equal(liveScan[1].sl_paused, false);
    assert.equal(liveScan[1].decision, "yes");

    // 5. Automatic expiry after 15 minutes resumes WTI
    const resumed = bot.pruneExpiredSeriesSlPauses(t0 + 60 + 900, true);
    assert.deepEqual(resumed, ["KXWTI15M"]);
    assert.equal(bot.isSeriesSlPaused("KXWTI15M", t0 + 60 + 900), false);

    // 6. Manual unpause (single series and ALL) clears immediately
    bot.recordSeriesOutcome("KXGOLD15M-26NOV251400-00", "SL", t0 + 2000);
    bot.recordSeriesOutcome("KXGOLD15M-26NOV251415-15", "SL", t0 + 2010);
    bot.recordSeriesOutcome("KXETH15M-26NOV251400-00", "SL", t0 + 2020);
    bot.recordSeriesOutcome("KXETH15M-26NOV251415-15", "SL", t0 + 2030);
    assert.equal(bot.getPausedSeriesList(t0 + 2040).length, 2);

    const singleRes = bot.unpauseSeries("KXGOLD15M", t0 + 2040);
    assert.deepEqual(singleRes.unpaused, ["KXGOLD15M"]);
    assert.equal(singleRes.remaining.length, 1);
    assert.equal(singleRes.remaining[0].series, "KXETH15M");

    const allRes = bot.unpauseSeries("ALL", t0 + 2045);
    assert.deepEqual(allRes.unpaused, ["KXETH15M"]);
    assert.equal(allRes.remaining.length, 0);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("extractFillPricesCents and syncKalshiHistory reconcile Kalshi V2 unified-book TP Maker fills with real Maker PnL", async () => {
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    // 1. Verify unified-book fill price extraction (resting YES sell @ 85c reported as NO sell @ 15c)
    const p1 = extractFillPricesCents({ side: "no", no_price: 15 });
    assert.equal(p1.reportedSide, "no");
    assert.equal(p1.noPriceCents, 15);
    assert.equal(p1.yesPriceCents, 85);

    const p2 = extractFillPricesCents({ side: "no", no_price_dollars: "0.01" });
    assert.equal(p2.noPriceCents, 1);
    assert.equal(p2.yesPriceCents, 99);

    // 2. Verify knownTpOrders reconciles as `yes (TP)` @ 85c with real positive Maker PnL and resets series SL streak
    const user = createUser("tpmaker@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig({ mode: "demo", series_ticker: "KXGOLD15M" }, user.id);
    const cfg = getConfig(user.id);
    const bot = botManager.getBot(user.id);

    const ticker = "KXGOLD15M-26NOV251400-00";
    const tpOrderId = "tp-maker-oid-gold-1";
    bot.recordSeriesOutcome(ticker, "SL");
    assert.equal(bot.getSeriesSlStreak("KXGOLD15M"), 1);

    bot.registerKnownTpOrder({
      order_id: tpOrderId,
      ticker,
      side: "yes",
      entry_cents: 66,
      tp_price: 85,
      contracts: 19,
      placed_at_ms: Date.now(),
    });
    bot.openPositions[ticker] = {
      side: "yes",
      entry_cents: 66,
      contracts: 19,
      tp_order_id: tpOrderId,
      tp_price: 85,
    };

    const fakeClient: any = {
      getFills: async () => [
        {
          trade_id: "fill-gold-tp-1",
          order_id: tpOrderId,
          ticker,
          action: "sell",
          side: "no",
          no_price: 15,
          count: 19,
          is_taker: false,
          created_time: new Date().toISOString(),
        },
      ],
      getSettlements: async () => [],
    };

    const synced = await bot.syncKalshiHistory(fakeClient, cfg, true);
    assert.equal(synced, 1);

    const trades = getRecentTrades(10, user.id, "demo");
    assert.equal(trades.length, 1);
    assert.equal(trades[0].side, "yes (TP)");
    assert.equal(trades[0].price_cents, 85);
    assert.equal(trades[0].contracts, 19);
    assert.ok(trades[0].pnl_usd > 3.0, `Expected real positive Maker PnL, got ${trades[0].pnl_usd}`);
    assert.match(trades[0].reason, /TAKE PROFIT MAKER \+19¢/);
    assert.equal(bot.openPositions[ticker], undefined);
    assert.equal(bot.getSeriesSlStreak("KXGOLD15M"), 0);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("syncExternalPositions ignores tickers in-flight or exited while getOpenPositions was in flight", async () => {
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("raceguard@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig({ mode: "demo", series_ticker: "KXBTC15M" }, user.id);
    const cfg = getConfig(user.id);
    const bot = botManager.getBot(user.id);

    const enteringTicker = "KXHYPE15M-26NOV251500-00";
    const exitedTicker = "KXXRP15M-26NOV251500-00";
    const genuineManualTicker = "KXETH15M-26NOV251500-00";

    // Mark HYPE as in-flight entry (bot hasn't written openPositions yet)
    bot.markTickerOrderInFlight(enteringTicker);

    const fakeClient: any = {
      getOpenPositions: async () => {
        // Simulate XRP completing an SL exit WHILE getOpenPositions("") HTTP call was in flight
        bot.markTickerRecentlyExited(exitedTicker);
        return [
          { ticker: enteringTicker, side: "yes", contracts: 18, entry_cents: 45 },
          { ticker: exitedTicker, side: "no", contracts: 38, entry_cents: 50 },
          { ticker: genuineManualTicker, side: "yes", contracts: 5, entry_cents: 52 },
        ];
      },
    };

    const changed = await bot.syncExternalPositions(fakeClient, cfg, undefined, true);
    assert.equal(changed, true);

    // Neither the in-flight entry nor the just-exited SL ticker may be imported as manual!
    assert.equal(bot.openPositions[enteringTicker], undefined);
    assert.equal(bot.openPositions[exitedTicker], undefined);
    // Genuine manual position IS imported cleanly
    assert.ok(bot.openPositions[genuineManualTicker]);
    assert.equal(bot.openPositions[genuineManualTicker].external, true);
    assert.equal(bot.openPositions[genuineManualTicker].contracts, 5);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("getActiveMarketFast retains cache until 2s before close, deduplicates concurrent calls, and survives transient 429", async () => {
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("cache429@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    const bot = botManager.getBot(user.id);

    let callCount = 0;
    let shouldFail429 = false;
    const closeIso = new Date(Date.now() + 8_000).toISOString(); // 8s left (previously caused cache miss at <15s!)
    const fakeClient: any = {
      getOpenMarkets: async (series: string) => {
        callCount++;
        await new Promise((r) => setTimeout(r, 15));
        if (shouldFail429) {
          throw new Error("Kalshi HTTP 429: too_many_requests");
        }
        return [{ ticker: `${series}-26NOV251600-00`, close_time: closeIso }];
      },
    };

    // 1. Concurrent calls for the same series share a single in-flight request
    const [m1, m2, m3] = await Promise.all([
      bot.getActiveMarketFast(fakeClient, "KXSOL15M"),
      bot.getActiveMarketFast(fakeClient, "KXSOL15M"),
      bot.getActiveMarketFast(fakeClient, "KXSOL15M"),
    ]);
    assert.equal(callCount, 1);
    assert.equal(m1?.ticker, "KXSOL15M-26NOV251600-00");
    assert.equal(m2?.ticker, m1?.ticker);
    assert.equal(m3?.ticker, m1?.ticker);

    // 2. Subsequent call at 8s before close hits cache (0 extra HTTP calls; old code missed at <15s)
    const m4 = await bot.getActiveMarketFast(fakeClient, "KXSOL15M");
    assert.equal(callCount, 1);
    assert.equal(m4?.ticker, "KXSOL15M-26NOV251600-00");

    // 3. Forced refresh during a transient 429 gracefully falls back to still-open cached market
    shouldFail429 = true;
    const m5 = await bot.getActiveMarketFast(fakeClient, "KXSOL15M", true);
    assert.equal(callCount, 2);
    assert.equal(m5?.ticker, "KXSOL15M-26NOV251600-00");
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("recordSeriesOutcome deduplicates partial IOC SL exits on same ticker and syncKalshiHistory labels profitable paired settlements as SETTLE WIN", async () => {
  try {
    resetInMemoryDbForTest();
    botManager.resetForTest();
    initDb();

    const user = createUser("nearcheck@example.com", "StrongPass123!", "user", "monthly", 30);
    assert.ok(user);
    saveConfig({ mode: "live", series_ticker: "KXNEAR15M" }, user.id);
    const cfg = getConfig(user.id);
    const bot = botManager.getBot(user.id);

    // 1. Two partial IOC Stop-Loss fills (12x + 6x, 45ms apart) on the exact same 15m round ticker must count as 1 SL, NOT 2!
    const t0 = 10_000;
    const leg1 = bot.recordSeriesOutcome("KXNEAR15M-26NOV261200-00", "SL", t0);
    assert.equal(leg1.paused, false);
    assert.equal(leg1.streak, 1);

    const leg2 = bot.recordSeriesOutcome("KXNEAR15M-26NOV261200-00", "SL", t0 + 0.045);
    assert.equal(leg2.paused, false);
    assert.equal(leg2.streak, 1);
    assert.equal(bot.isSeriesSlPaused("KXNEAR15M", t0 + 1), false);

    // A genuine second SL on the NEXT 15m round ticker DOES trigger the 15m series pause
    const nextRound = bot.recordSeriesOutcome("KXNEAR15M-26NOV261215-15", "SL", t0 + 900);
    assert.equal(nextRound.paused, true);

    // 2. Paired settlement where 42 contracts closed in profit (+$24.93) and 1 residual expired at $0 must record as SETTLE WIN (GANADA) with real Cobro/Costo
    const fakeClient: any = {
      getFills: async () => [],
      getSettlements: async () => [
        {
          ticker: "KXXRP15M-26NOV260100-00",
          settled_time: new Date().toISOString(),
          yes_count_fp: "43.00",
          no_count_fp: "42.00",
          revenue: 0,
          yes_total_cost: 1650,
          no_total_cost: 57,
          fee_cost: 0,
        },
      ],
    };
    const synced = await bot.syncKalshiHistory(fakeClient, cfg, true);
    assert.equal(synced, 1);
    const trades = getRecentTrades(10, user.id, "live");
    assert.equal(trades.length, 1);
    assert.equal(trades[0].side, "yes (SETTLE WIN)");
    assert.equal(trades[0].pnl_usd, 24.93);
    assert.ok(trades[0].reason.includes("GANADA"));
    assert.ok(trades[0].reason.includes("Cobro $42.00"));
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

