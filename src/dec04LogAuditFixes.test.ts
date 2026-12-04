import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  TradingBot,
  shouldLogClockDriftWarning,
  SMART_MAKER_UNFILLED_COOLDOWN_MS,
} from "./botEngine.js";
import { DEFAULT_CONFIG, resetInMemoryDbForTest, savePosition } from "./database.js";
import { ADMIN_AUTO_WINNER_CONFIG_PATCH } from "./presets.js";
import { WINNING_BTC_ETH_CONFIG_SETTINGS } from "./configBackup.js";
import { computeAllProbModels, type ProbCandle } from "./probModels.js";
import { buildMlQualityReport, type MlQualityRecord } from "./mlDataset.js";
import { KalshiClient } from "./kalshiClient.js";

test("Fix #1: smart_15m_automaton respects configured sl_cents=14 in mid-round checkTpSl and defaults elastic_tp_enabled to 0", async () => {
  assert.equal(DEFAULT_CONFIG.elastic_tp_enabled, 0);
  assert.equal(ADMIN_AUTO_WINNER_CONFIG_PATCH.elastic_tp_enabled, 0);
  assert.equal(WINNING_BTC_ETH_CONFIG_SETTINGS.elastic_tp_enabled, 0);

  resetInMemoryDbForTest();
  const userId = 9801;
  const bot = new TradingBot(userId);
  const ticker = "KXBTC15M-26DEC041200-00";
  const cfg = {
    ...DEFAULT_CONFIG,
    user_id: userId,
    mode: "live" as const,
    strategy_mode: "smart_15m_automaton" as const,
    tp_cents: 16,
    sl_cents: 14,
    strike_shield_enabled: 0,
    elastic_tp_enabled: 0,
  };

  try {
    savePosition("live", ticker, "yes", 60, 4, { user_id: userId, tp_cents: 16, sl_cents: 14, tp_price: 76 });
    bot.openPositions[ticker] = {
      side: "yes",
      entry_cents: 60,
      contracts: 4,
      tp_cents: 16,
      sl_cents: 14,
      tp_price: 76,
      opened_at_ms: Date.now() - 45_000,
    };
    bot.lastMarketData = {
      ticker,
      minutes_left: 8.5,
      close_time: new Date(Date.now() + 8.5 * 60_000).toISOString(),
    };

    const sellCalls: Array<{ ticker: string; side: string; count: number; bid: number }> = [];
    const mockClient: any = {
      sellPosition: async (tk: string, side: string, count: number, bid: number) => {
        sellCalls.push({ ticker: tk, side, count, bid });
        return { ok: true, filled: count, order_id: "sl-ord-1" };
      },
      getPositionCount: async () => 4,
      getPositions: async () => [{ ticker, position: 4 }],
      getOrder: async () => null,
      getRestingOrders: async () => [],
      cancelOrderFast: async () => ({ ok: true }),
      getLiveOrderbookSummaryFast: async () => ({
        summary: { yes_bid: 46, yes_ask: 47, no_bid: 53, no_ask: 54 },
        source: "ws",
      }),
    };

    // At bid=46 (-14c from 60c entry): must trigger SL immediately instead of silently overriding SL to 16c.
    await (bot as any).checkTpSl(mockClient, cfg, ticker, 46, 54, { spreadCents: 1 });
    assert.equal(sellCalls.length, 1, "checkTpSl must trigger SL at -14c instead of overriding SL to 16c");
    assert.equal(sellCalls[0].bid, 46);
  } finally {
    resetInMemoryDbForTest();
  }
});

test("Fix #2: tight-spread crypto shrinkage preserves genuine 6-9c edge while retaining basisProneFeed protection", () => {
  const candles: ProbCandle[] = Array.from({ length: 24 }, (_, idx) => {
    const base = 90_000 + idx * 6.5;
    return {
      open: base - 4,
      high: base + 22,
      low: base - 18,
      close: base,
      volume: 120,
    };
  });
  const baseInputs = {
    price: 90_150,
    targetPrice: 90_000,
    candles,
    minutesLeft: 8.0,
    yesIsAbove: true,
    ema5: 90_135,
    ema15: 90_080,
    vwap: 90_070,
    rsi: 62,
    atrPct: 0.08,
    bbPos: 0.72,
    chg3mPct: 0.06,
    chg15mPct: 0.17,
    yesBid: 75,
    yesAsk: 76, // 1c tight Kalshi BTC book (implied mid = 75.5%, moderate edge below 20c outlier ramp)
    noBid: 24,
    noAsk: 25,
  };

  const standardCrypto = computeAllProbModels({ ...baseInputs, basisProneFeed: false });
  const basisFeed = computeAllProbModels({ ...baseInputs, basisProneFeed: true });
  const noBookRef = computeAllProbModels({ ...baseInputs, yesBid: null, yesAsk: null, noBid: null, noAsk: null, basisProneFeed: false });

  const rawGap = noBookRef.ensemble - 0.755;
  const cryptoRetainedGap = standardCrypto.ensemble - 0.755;
  const basisRetainedGap = basisFeed.ensemble - 0.755;

  assert.ok(rawGap > 0.05 && rawGap < 0.20, `expected moderate raw edge (5-20c), got ${(rawGap * 100).toFixed(2)}c`);
  assert.ok(
    cryptoRetainedGap >= rawGap * 0.80,
    `standard crypto should retain >=80% of moderate edge (got ${(cryptoRetainedGap * 100).toFixed(2)}c of ${(rawGap * 100).toFixed(2)}c)`
  );
  assert.ok(
    basisRetainedGap < cryptoRetainedGap * 0.65,
    "basisProneFeed must remain heavily shrunk toward orderbook mid"
  );
});

test("Fix #3: ML quality report passes when >24h legacy rows are dirty but recent 24h window is clean", () => {
  const nowMs = Date.parse("2026-12-04T15:30:00.000Z");
  const cleanFeatures = Array.from({ length: 14 }, (_, i) => (i === 1 ? 0.5 : 0));

  const legacyDirtyRows: MlQualityRecord[] = [
    {
      ticker: "KXWTI15M-LEGACY-1",
      series_ticker: "KXWTI15M",
      round_id: "KXWTI15M-LEGACY-1",
      captured_at: "2026-12-01T15:00:00.000Z",
      close_time: "2026-12-01T15:15:00.000Z",
      phase_bucket: "early",
      seconds_left: 840,
      yes_bid: null,
      yes_ask: null,
      no_bid: null,
      no_ask: null,
      yes_mid_prob: null,
      price_valid: false,
      quote_source: "empty",
      features: Array.from({ length: 14 }, (_, i) => (i === 1 ? 14 : 0)),
      outcome_yes: 1,
    },
  ];

  const recentCleanRows: MlQualityRecord[] = [
    {
      ticker: "KXBTC15M-RECENT-1",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-RECENT-1",
      captured_at: "2026-12-04T15:14:15.000Z",
      close_time: "2026-12-04T15:15:00.000Z",
      round_started_at: "2026-12-04T15:00:00.000Z",
      phase_bucket: "late",
      seconds_left: 45,
      yes_bid: 55,
      yes_ask: 56,
      no_bid: 44,
      no_ask: 45,
      yes_mid_prob: 0.555,
      spread_cents: 1,
      price_valid: true,
      quote_source: "orderbook",
      features: cleanFeatures,
      outcome_yes: 1,
    },
  ];

  const mixedReport = buildMlQualityReport([...legacyDirtyRows, ...recentCleanRows], nowMs);
  assert.equal(mixedReport.invalid_prices, 1);
  assert.equal(mixedReport.checks.recent_24h_invalid_price_rate_ok, true);
  assert.equal(mixedReport.checks.recent_24h_closed_rounds_have_late, true);
  assert.equal(mixedReport.checks.recent_24h_pass, true);
  assert.equal(mixedReport.checks.pass, true, "clean 24h rolling window must pass despite >24h legacy rows");

  const dirtyRecentReport = buildMlQualityReport(
    [
      ...legacyDirtyRows,
      ...recentCleanRows,
      {
        ...recentCleanRows[0],
        ticker: "KXBTC15M-RECENT-BAD",
        round_id: "KXBTC15M-RECENT-BAD",
        yes_bid: null,
        yes_ask: null,
        no_bid: null,
        no_ask: null,
        yes_mid_prob: null,
        price_valid: false,
      },
    ],
    nowMs
  );
  assert.equal(dirtyRecentReport.checks.recent_24h_pass, false);
  assert.equal(dirtyRecentReport.checks.pass, false);
});

test("Fix #4: server runtime monitor uses >=380 MB RSS threshold and avoids duplicate logEvent in onAlert", () => {
  const src = fs.readFileSync("server.ts", "utf8");
  const idx = src.indexOf("startRuntimeMonitor({");
  assert.ok(idx > 0, "startRuntimeMonitor call must exist in server.ts");
  const block = src.slice(idx, idx + 1200);
  const rssMatch = block.match(/rssWarnThresholdMb:\s*(\d+)/);
  assert.ok(rssMatch, "rssWarnThresholdMb must be configured");
  assert.ok(Number(rssMatch![1]) >= 380, `expected rssWarnThresholdMb >= 380, got ${rssMatch![1]}`);
  const onAlertBlock = block.slice(block.indexOf("onAlert:"));
  assert.ok(onAlertBlock.includes("notifyAdminsCriticalAlert("), "onAlert must call notifyAdminsCriticalAlert");
  assert.equal(
    onAlertBlock.includes('logEvent("WARN"'),
    false,
    "onAlert must not duplicate logEvent('WARN') since notifyAdminsCriticalAlert already logs it"
  );
});

test("Fix #5: KalshiClient ignores CDN-cached Date headers and clock-drift warning stops 5m WARN spam on -12s steady offset", () => {
  const client = new KalshiClient("", "", "demo");
  const nowMs = Date.now();
  const staleDate = new Date(nowMs - 14_000).toUTCString();
  const freshDate = new Date(nowMs - 400).toUTCString();

  // Cached responses (Age > 0, X-Cache Hit, CF-Cache-Status HIT) must NOT drag serverClockOffsetMs
  (client as any).updateClockOffsetFromResponse(
    new Response("", { headers: { date: staleDate, age: "14" } }),
    nowMs - 40,
    nowMs
  );
  assert.equal(client.getClockOffsetMs(), 0);

  (client as any).updateClockOffsetFromResponse(
    new Response("", { headers: { date: staleDate, "x-cache": "Hit from cloudfront" } }),
    nowMs - 40,
    nowMs
  );
  assert.equal(client.getClockOffsetMs(), 0);

  (client as any).updateClockOffsetFromResponse(
    new Response("", { headers: { date: staleDate, "cf-cache-status": "HIT" } }),
    nowMs - 40,
    nowMs
  );
  assert.equal(client.getClockOffsetMs(), 0);

  // Uncached origin response updates offset normally via Cristian's NTP midpoint
  (client as any).updateClockOffsetFromResponse(
    new Response("", { headers: { date: freshDate, "x-cache": "Miss from cloudfront", age: "0" } }),
    nowMs - 40,
    nowMs
  );
  assert.ok(Math.abs(client.getClockOffsetMs()) < 2_500);

  // Steady compensated -12.5s drift must NOT spam WARN every 5 minutes
  const t0 = 1_700_000_000_000;
  assert.deepEqual(
    shouldLogClockDriftWarning({ clockOffsetMs: -12_500, lastLoggedOffsetMs: -12_100, lastWarnMs: t0, nowMs: t0 + 6 * 60_000 }),
    { shouldLog: false, level: "INFO" }
  );
  assert.deepEqual(
    shouldLogClockDriftWarning({ clockOffsetMs: -12_500, lastLoggedOffsetMs: -12_100, lastWarnMs: t0, nowMs: t0 + 61 * 60_000 }),
    { shouldLog: true, level: "INFO" }
  );
});

test("Fix #6: Smart Maker unfilled cooldown blocks rapid 3s retry loop on the same ticker for 25s", () => {
  const bot = new TradingBot(9806);
  const t0 = 1_700_000_000_000;
  const tk = "KXETH15M-26DEC041200-00";
  const otherTk = "KXBTC15M-26DEC041200-00";

  assert.equal(bot.getSmartMakerCooldownRemainingMs(tk, t0), 0);
  bot.recordSmartMakerUnfilledCooldown(tk, t0);

  const rem3s = bot.getSmartMakerCooldownRemainingMs(tk, t0 + 3_000);
  assert.equal(rem3s, SMART_MAKER_UNFILLED_COOLDOWN_MS - 3_000);
  assert.equal(bot.getSmartMakerCooldownRemainingMs(otherTk, t0 + 3_000), 0);
  assert.equal(bot.getSmartMakerCooldownRemainingMs(tk, t0 + SMART_MAKER_UNFILLED_COOLDOWN_MS + 1), 0);
});
