import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getMlDatasetQualityReport,
  getMlDatasetRecords,
  getPendingMlDatasetTickers,
  recordMlDatasetSnapshot,
  repairMlDatasetRoundStarts,
  repairMlRoundStartsInRecords,
  resetInMemoryDbForTest,
} from "./database.js";
import { runMlOutcomeBackfill, runMlRoundStartRepair } from "./mlBackfill.js";
import type { MlDatasetRecord } from "./localMlModel.js";

const MODEL_PROBS = {
  ensemble: 0.6,
  gbm_classic: 0.6,
  parkinson_drift: 0.6,
  student_t_jumps: 0.6,
  mean_reversion_ou: 0.6,
};

function seedPending(ticker: string, capturedAt: string, closeTime: string): void {
  const inserted = recordMlDatasetSnapshot({
    ticker,
    series_ticker: "KXBTC15M",
    round_id: ticker,
    phase_bucket: "mid",
    close_time: closeTime,
    captured_at: capturedAt,
    target_price: 90_000,
    yes_is_above: true,
    spot_price: 90_100,
    features: Array.from({ length: 14 }, () => 0),
    model_probs: MODEL_PROBS,
    quotes: { yes_bid: 59, yes_ask: 61, no_bid: 39, no_ask: 41 },
    seconds_left: 300,
  });
  assert.equal(inserted.inserted, true, `seed failed for ${ticker}`);
}

describe("ML outcome backfill: oldest-first, no starvation (Parte 2, tarea 4)", () => {
  it("probes oldest-first and labels settled tickers on both sides of an unsettled one", async () => {
    resetInMemoryDbForTest();
    seedPending("KXBTC15M-OLD", "2026-11-29T13:00:00.000Z", "2026-11-29T13:15:00.000Z");
    seedPending("KXBTC15M-MID", "2026-11-29T15:00:00.000Z", "2026-11-29T15:15:00.000Z");
    seedPending("KXBTC15M-NEW", "2026-11-29T17:00:00.000Z", "2026-11-29T17:15:00.000Z");
    assert.deepEqual(
      getPendingMlDatasetTickers(10).map((t) => t.ticker),
      ["KXBTC15M-OLD", "KXBTC15M-MID", "KXBTC15M-NEW"],
      "pending list is oldest-first"
    );
    const probed: string[] = [];
    const stats = await runMlOutcomeBackfill(async (ticker) => {
      probed.push(ticker);
      if (ticker === "KXBTC15M-OLD") return "yes";
      if (ticker === "KXBTC15M-NEW") return "no";
      return null; // MID not settled yet
    });
    assert.deepEqual(probed, ["KXBTC15M-OLD", "KXBTC15M-MID", "KXBTC15M-NEW"]);
    assert.equal(stats.resolved, 2);
    assert.deepEqual(stats.resolved_tickers, ["KXBTC15M-OLD", "KXBTC15M-NEW"]);
    assert.deepEqual(stats.skipped_not_settled, ["KXBTC15M-MID"]);
    assert.equal(stats.pending_remaining, 1);
    const byTicker = new Map(getMlDatasetRecords().map((r) => [r.ticker, r]));
    assert.equal(byTicker.get("KXBTC15M-OLD")?.outcome_yes, 1);
    assert.equal(byTicker.get("KXBTC15M-OLD")?.resolution_source, "kalshi_settlement");
    assert.ok(byTicker.get("KXBTC15M-OLD")?.resolved_at);
    assert.equal(byTicker.get("KXBTC15M-NEW")?.outcome_yes, 0);
    assert.equal(byTicker.get("KXBTC15M-MID")?.outcome_yes, null);
  });

  it("an unsettled ticker does not consume the resolution budget", async () => {
    resetInMemoryDbForTest();
    seedPending("KXBTC15M-A", "2026-11-29T13:00:00.000Z", "2026-11-29T13:15:00.000Z");
    seedPending("KXBTC15M-B", "2026-11-29T14:00:00.000Z", "2026-11-29T14:15:00.000Z");
    seedPending("KXBTC15M-C", "2026-11-29T15:00:00.000Z", "2026-11-29T15:15:00.000Z");
    const stats = await runMlOutcomeBackfill(
      async (ticker) => (ticker === "KXBTC15M-A" ? null : "yes"),
      { maxProbes: 2, maxResolutions: 10 }
    );
    assert.equal(stats.probed, 2, "probes are capped, resolutions are not spent on unsettled");
    assert.equal(stats.resolved, 1);
    assert.deepEqual(stats.resolved_tickers, ["KXBTC15M-B"]);
  });

  it("the resolution budget stops the pass after N labels", async () => {
    resetInMemoryDbForTest();
    seedPending("KXBTC15M-A", "2026-11-29T13:00:00.000Z", "2026-11-29T13:15:00.000Z");
    seedPending("KXBTC15M-B", "2026-11-29T14:00:00.000Z", "2026-11-29T14:15:00.000Z");
    seedPending("KXBTC15M-C", "2026-11-29T15:00:00.000Z", "2026-11-29T15:15:00.000Z");
    const stats = await runMlOutcomeBackfill(async () => "yes", { maxProbes: 10, maxResolutions: 1 });
    assert.equal(stats.resolved, 1);
    assert.deepEqual(stats.resolved_tickers, ["KXBTC15M-A"], "oldest is labeled first");
    assert.equal(stats.pending_remaining, 2);
  });

  it("a fetcher error on one ticker does not abort the pass", async () => {
    resetInMemoryDbForTest();
    seedPending("KXBTC15M-A", "2026-11-29T13:00:00.000Z", "2026-11-29T13:15:00.000Z");
    seedPending("KXBTC15M-B", "2026-11-29T14:00:00.000Z", "2026-11-29T14:15:00.000Z");
    const stats = await runMlOutcomeBackfill(async (ticker) => {
      if (ticker === "KXBTC15M-A") throw new Error("HTTP 429");
      return "no";
    });
    assert.equal(stats.resolved, 1);
    assert.equal(stats.errors.length, 1);
    assert.equal(stats.errors[0].ticker, "KXBTC15M-A");
  });
});

describe("ML round_start repair: legacy rows (Parte 2, tarea 5)", () => {
  function legacyRow(overrides: Partial<MlDatasetRecord>): MlDatasetRecord {
    return {
      id: 1,
      ticker: "KXBTC15M-26NOV29-LEGACY",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-26NOV29-LEGACY",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: null,
      round_started_at: null,
      phase_bucket: "mid",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, () => 0),
      model_probs: MODEL_PROBS,
      bot_decision: "wait",
      seconds_left: null,
      outcome_yes: null,
      resolved_at: null,
      resolution_source: null,
      ...overrides,
    };
  }

  it("repairs from captured_at + seconds_left and marks the rest unknown", () => {
    const rows = [
      legacyRow({ id: 1, seconds_left: 60 }),
      legacyRow({ id: 2, ticker: "KXBTC15M-NODATE", seconds_left: null }),
      legacyRow({ id: 3, ticker: "KXBTC15M-26NOV292330", captured_at: "2026-11-30T04:20:00.000Z", seconds_left: null }),
    ];
    const result = repairMlRoundStartsInRecords(rows);
    assert.deepEqual(result, { examined: 3, repaired: 2, marked_unknown: 1, remaining_missing: 0 });
    assert.equal(rows[0].round_started_at, "2026-11-30T04:00:00.000Z");
    assert.equal(rows[0].close_time, "2026-11-30T04:15:00.000Z");
    assert.equal(rows[1].round_started_at, null);
    assert.equal(rows[1].round_start_unknown, true);
    assert.equal(rows[2].round_started_at, "2026-11-30T04:15:00.000Z");
    // Second run is a no-op: nothing left to examine.
    assert.deepEqual(repairMlRoundStartsInRecords(rows), {
      examined: 0,
      repaired: 0,
      marked_unknown: 0,
      remaining_missing: 0,
    });
  });

  it("new snapshots already carry round_start at insert, and repair is a no-op on them", () => {
    resetInMemoryDbForTest();
    // close_time null, but seconds_left reconstructs the round start.
    const inserted = recordMlDatasetSnapshot({
      ticker: "KXBTC15M-26NOV29-NEW",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-26NOV29-NEW",
      phase_bucket: "mid",
      captured_at: "2026-11-30T04:14:00.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, () => 0),
      model_probs: MODEL_PROBS,
      quotes: { yes_bid: 59, yes_ask: 61, no_bid: 39, no_ask: 41 },
      seconds_left: 60,
    });
    assert.equal(inserted.record.round_started_at, "2026-11-30T04:00:00.000Z");
    assert.equal(inserted.record.close_time, "2026-11-30T04:15:00.000Z");
    assert.equal(inserted.record.round_start_unknown, false);
    const repaired = runMlRoundStartRepair();
    assert.deepEqual(repaired, { examined: 0, repaired: 0, marked_unknown: 0, remaining_missing: 0 });
    assert.equal(repairMlDatasetRoundStarts().remaining_missing, 0);
    assert.equal(getMlDatasetQualityReport(Date.parse("2026-11-30T04:16:00Z")).missing_round_start, 0);
  });
});
