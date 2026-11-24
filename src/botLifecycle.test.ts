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
import { botManager } from "./botEngine.js";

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
