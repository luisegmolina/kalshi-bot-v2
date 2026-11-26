import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  createUser,
  getConfig,
  initDb,
  isWithinTradingSchedule,
  resetInMemoryDbForTest,
  saveConfig,
} from "./database.js";
import { botManager, SERIES_SL_PAUSE_SEC } from "./botEngine.js";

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
