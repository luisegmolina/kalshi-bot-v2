import test from "node:test";
import assert from "node:assert/strict";
import {
  adminDemoHourKey,
  buildAdminDemoPerformanceIndex,
  createAdminQuietDemoProfile,
  evaluateAdminDemoLiveGate,
} from "./adminAdaptiveProfile.js";
import { DEFAULT_CONFIG, getLocalDateInfo, type TradeRecord } from "./database.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function closedDemoTrade(id: number, createdAt: string, pnl: number, ticker = "KXBTC15M-26NOV281200-00"): TradeRecord {
  return {
    id,
    user_id: 1,
    created_at: createdAt,
    mode: "demo",
    ticker,
    side: "yes (TP)",
    contracts: 10,
    price_cents: 70,
    cost_usd: 0,
    client_order_id: `demo-exit-${id}`,
    reason: "TAKE PROFIT net PnL",
    status: "placed",
    pnl_usd: pnl,
  };
}

test("Admin LIVE gate needs 20 positive net Demo closes across at least 3 local days for the same market-hour", () => {
  const nowMs = Date.now();
  const hour = getLocalDateInfo(new Date(nowMs - 60_000)).hour;
  const training = Array.from({ length: 21 }, (_, i) =>
    closedDemoTrade(i + 1, new Date(nowMs - (i % 3) * DAY_MS - 60_000).toISOString(), i % 4 === 0 ? -0.5 : 1)
  );
  const index = buildAdminDemoPerformanceIndex(training, nowMs);
  const stats = index.get(adminDemoHourKey("KXBTC15M", hour));

  assert.ok(stats);
  assert.equal(stats.closedTrades, 21);
  assert.equal(stats.activeDays, 3);
  assert.equal(evaluateAdminDemoLiveGate(stats).allowed, true);
  assert.equal(evaluateAdminDemoLiveGate(index.get(adminDemoHourKey("KXETH15M", hour))).reason, "no_demo_history");
});

test("Admin LIVE gate blocks insufficient, stale, and negative Demo performance", () => {
  const nowMs = Date.now();
  const hour = getLocalDateInfo(new Date(nowMs - 60_000)).hour;
  const insufficient = Array.from({ length: 10 }, (_, i) =>
    closedDemoTrade(i + 1, new Date(nowMs - (i % 3) * DAY_MS - 60_000).toISOString(), 1)
  );
  const negative = Array.from({ length: 21 }, (_, i) =>
    closedDemoTrade(i + 1, new Date(nowMs - (i % 3) * DAY_MS - 60_000).toISOString(), i % 2 === 0 ? -2 : 1)
  );
  const stale = [closedDemoTrade(1, new Date(nowMs - 31 * DAY_MS).toISOString(), 10)];

  const insufficientStats = buildAdminDemoPerformanceIndex(insufficient, nowMs).get(adminDemoHourKey("KXBTC15M", hour));
  const negativeStats = buildAdminDemoPerformanceIndex(negative, nowMs).get(adminDemoHourKey("KXBTC15M", hour));
  const staleStats = buildAdminDemoPerformanceIndex(stale, nowMs).get(adminDemoHourKey("KXBTC15M", hour));

  assert.equal(evaluateAdminDemoLiveGate(insufficientStats).reason, "insufficient_sample");
  assert.equal(evaluateAdminDemoLiveGate(negativeStats).reason, "not_profitable");
  assert.equal(evaluateAdminDemoLiveGate(staleStats).reason, "no_demo_history");
});

test("Demo performance indexing ignores entry fills and malformed close records", () => {
  const now = new Date();
  const entry = {
    ...closedDemoTrade(1, now.toISOString(), 8),
    side: "yes",
    cost_usd: 5,
    reason: "ENTRY",
  };
  const malformed = {
    ...closedDemoTrade(2, "invalid-time", 8),
  };
  const index = buildAdminDemoPerformanceIndex([entry, malformed], now.getTime());

  assert.equal(index.size, 0);
});

test("quiet Demo profile tightens filters and size without changing mode, keys, or increasing any risk cap", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    user_id: 1,
    mode: "demo" as const,
    demo_api_key_id: "demo-key-kept",
    live_api_key_id: "live-key-kept",
    max_daily_loss_usd: 50,
    max_daily_spend_usd: 60,
    max_daily_profit_usd: 480,
    max_order_usd: 40,
    order_size_usd: 30,
    order_size_pct: 3,
    kelly_fraction: 0.2,
    max_total_open_positions: 4,
  };
  const quiet = createAdminQuietDemoProfile(cfg);

  assert.equal(quiet.mode, "demo");
  assert.equal(quiet.demo_api_key_id, "demo-key-kept");
  assert.equal(quiet.live_api_key_id, "live-key-kept");
  assert.equal(quiet.max_daily_loss_usd, 15);
  assert.equal(quiet.max_daily_spend_usd, 30);
  assert.equal(quiet.max_daily_profit_usd, 30);
  assert.equal(quiet.min_edge_cents, 9);
  assert.equal(quiet.max_spread_cents, 3);
  assert.equal(quiet.order_size_pct, 1);
  assert.equal(quiet.order_size_usd, 10);
  assert.equal(quiet.max_order_usd, 10);
  assert.equal(quiet.kelly_fraction, 0.1);
  assert.equal(quiet.max_total_open_positions, 1);
  assert.equal(quiet.trade_start_hour, 0);
  assert.equal(quiet.trade_end_hour, 23);
});
