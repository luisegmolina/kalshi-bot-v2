import test from "node:test";
import assert from "node:assert/strict";
import { buildAnalyticsSummary, getAnalyticsLocalDateInfo } from "./analytics.js";
import type { TradeRecord } from "./database.js";

function makeTrade(overrides: Partial<TradeRecord>): TradeRecord {
  return {
    id: 1,
    created_at: "2026-11-20T15:00:00.000Z",
    mode: "demo",
    ticker: "KXBTC15M-TEST",
    side: "yes (TP)",
    contracts: 2,
    price_cents: 65,
    cost_usd: 0,
    reason: "TAKE PROFIT +15c | Pro Confluencia",
    client_order_id: "",
    pnl_usd: 0.3,
    status: "filled",
    user_id: 1,
    ...overrides,
  };
}

test("buildAnalyticsSummary returns dense 30-day cumulative PnL series including pre-window baseline", () => {
  const now = new Date("2026-11-23T18:00:00.000Z");
  const { dayKey: todayKey } = getAnalyticsLocalDateInfo(now);

  const dayMinus35 = new Date(now.getTime() - 35 * 86400_000).toISOString();
  const dayMinus5 = new Date(now.getTime() - 5 * 86400_000).toISOString();
  const dayToday = now.toISOString();

  const trades: TradeRecord[] = [
    // Entry row should not be counted as closed PnL
    makeTrade({ id: 1, side: "yes", pnl_usd: 0, cost_usd: 1.0, created_at: dayMinus5 }),
    // Closed trade 35 days ago -> adds to baseline before 30-day window
    makeTrade({ id: 2, side: "yes (SETTLE)", pnl_usd: 10.0, created_at: dayMinus35 }),
    // Closed trade 5 days ago
    makeTrade({ id: 3, side: "no (SL)", pnl_usd: -4.0, created_at: dayMinus5 }),
    // Closed trade today
    makeTrade({ id: 4, side: "yes (TP)", pnl_usd: 6.5, created_at: dayToday }),
    // Different user / mode should be excluded
    makeTrade({ id: 5, user_id: 2, mode: "demo", side: "yes (TP)", pnl_usd: 99, created_at: dayToday }),
    makeTrade({ id: 6, user_id: 1, mode: "live", side: "yes (TP)", pnl_usd: 50, created_at: dayToday }),
  ];

  const summary = buildAnalyticsSummary(trades, "demo", 1, now);
  assert.equal(summary.closed_trades, 3);
  assert.equal(summary.wins, 2);
  assert.equal(summary.losses, 1);
  assert.equal(summary.total_pnl, 12.5);
  assert.equal(summary.today_pnl, 6.5);
  assert.equal(summary.max_loss_streak, 1);
  assert.equal(summary.pnl_30d.length, 30);

  // First day of 30d window starts from +10.00 pre-window baseline
  assert.equal(summary.pnl_30d[0].cumulative_pnl, 10.0);
  // Last day is today and matches total_pnl
  const last = summary.pnl_30d[summary.pnl_30d.length - 1];
  assert.equal(last.date, todayKey);
  assert.equal(last.daily_pnl, 6.5);
  assert.equal(last.cumulative_pnl, 12.5);
});

test("buildAnalyticsSummary handles empty trades cleanly with 30 zero points", () => {
  const now = new Date("2026-11-23T18:00:00.000Z");
  const summary = buildAnalyticsSummary([], "demo", 1, now);
  assert.equal(summary.closed_trades, 0);
  assert.equal(summary.total_pnl, 0);
  assert.equal(summary.pnl_30d.length, 30);
  assert.ok(summary.pnl_30d.every((p) => p.cumulative_pnl === 0 && p.daily_pnl === 0));
});

test("buildAnalyticsSummary includes manual (SELL) closures in KPIs and equity curve", () => {
  const now = new Date("2026-11-23T18:00:00.000Z");
  const trades: TradeRecord[] = [
    makeTrade({ id: 10, side: "yes", pnl_usd: 0, cost_usd: 2.5, created_at: now.toISOString() }),
    makeTrade({ id: 11, side: "yes (SELL)", pnl_usd: 1.75, cost_usd: 0, created_at: now.toISOString() }),
    makeTrade({ id: 12, side: "no (SELL)", pnl_usd: -0.5, cost_usd: 0, created_at: now.toISOString() }),
  ];
  const summary = buildAnalyticsSummary(trades, "demo", 1, now);
  assert.equal(summary.closed_trades, 2);
  assert.equal(summary.wins, 1);
  assert.equal(summary.losses, 1);
  assert.equal(summary.win_rate, 50);
  assert.equal(summary.total_pnl, 1.25);
  assert.equal(summary.today_pnl, 1.25);
});
