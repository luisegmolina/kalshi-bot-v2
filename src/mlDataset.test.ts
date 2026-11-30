import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMlQualityReport,
  diagnoseMlQuoteGaps,
  ML_ROUND_MS,
  parseKalshi15mTickerCloseMs,
  resolveMlRoundStart,
  resolveMlSnapshotQuotes,
  summarizeMlInvalidReasons,
  validateMlQuotes,
  type MlQualityRecord,
} from "./mlDataset.js";

function qualityRow(overrides: Partial<MlQualityRecord> = {}): MlQualityRecord {
  return {
    ticker: "KXBTC15M-26NOV292200",
    series_ticker: "KXBTC15M",
    captured_at: "2026-11-30T04:14:00.000Z",
    close_time: "2026-11-30T04:15:00.000Z",
    round_id: "KXBTC15M-26NOV292200",
    seconds_left: 60,
    round_started_at: "2026-11-30T04:00:00.000Z",
    phase_bucket: "late",
    features: Array.from({ length: 14 }, (_, i) => (i === 1 ? 1 : 0)),
    yes_bid: 59,
    yes_ask: 61,
    no_bid: 39,
    no_ask: 41,
    yes_mid_prob: 0.6,
    spread_cents: 2,
    price_valid: true,
    outcome_yes: null,
    ...overrides,
  };
}

describe("ML dataset quotes: per-field diagnosis and live-book merge (Parte 2, tarea 1)", () => {
  it("names the exact missing leg instead of only the side", () => {
    const v = validateMlQuotes({ yes_bid: 60, yes_ask: null, no_bid: 38, no_ask: 40 });
    assert.equal(v.price_valid, false);
    assert.ok(v.invalid_reason?.includes("yes_quote_missing"));
    assert.ok(v.invalid_reason?.includes("yes_ask_missing"), v.invalid_reason ?? "");
    assert.ok(!v.invalid_reason?.includes("yes_bid_missing"), v.invalid_reason ?? "");
    assert.ok(!v.invalid_reason?.includes("no_bid_missing"), v.invalid_reason ?? "");
    const empty = validateMlQuotes({ yes_bid: null, yes_ask: null, no_bid: null, no_ask: null });
    for (const token of ["yes_bid_missing", "yes_ask_missing", "no_bid_missing", "no_ask_missing"]) {
      assert.ok(empty.invalid_reason?.includes(token), empty.invalid_reason ?? "");
    }
    // Back-compat: the old side tokens and the other rules are unchanged.
    assert.ok(empty.invalid_reason?.includes("yes_quote_missing"));
    assert.ok(
      validateMlQuotes({ yes_bid: 60, yes_ask: 60, no_bid: 40, no_ask: 40 }).invalid_reason?.includes(
        "zero_spread_while_open"
      )
    );
    assert.equal(validateMlQuotes({ yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 }).price_valid, true);
  });

  it("diagnoseMlQuoteGaps lists the missing legs", () => {
    assert.deepEqual(diagnoseMlQuoteGaps({ yes_bid: 60, yes_ask: null, no_bid: null, no_ask: 40 }), [
      "yes_ask",
      "no_bid",
    ]);
    assert.deepEqual(diagnoseMlQuoteGaps({ yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 }), []);
  });

  it("merges live orderbook over analysis per leg (no more paired clobbering)", () => {
    // One-sided live book (no NO bids, so its yes_ask is null) + analysis that
    // still carries the market-field fallback: the merged snapshot is valid.
    const merged = resolveMlSnapshotQuotes(
      { yes_bid: 59, yes_ask: 70, no_bid: 30, no_ask: 41 },
      { yes_bid: 60, yes_ask: null, no_bid: null, no_ask: 40 }
    );
    assert.deepEqual(merged.quotes, { yes_bid: 60, yes_ask: 70, no_bid: 30, no_ask: 40 });
    assert.equal(merged.quote_source, "mixed");
    assert.equal(validateMlQuotes(merged.quotes).price_valid, true);

    const fromBook = resolveMlSnapshotQuotes(null, { yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 });
    assert.equal(fromBook.quote_source, "orderbook");
    const fromAnalysis = resolveMlSnapshotQuotes({ yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 }, null);
    assert.equal(fromAnalysis.quote_source, "analysis");
  });

  it("derives missing legs from the Kalshi binary identity when only bids rest", () => {
    // Book with resting bids on both sides but no asks (the exchange derives
    // asks as 100 - opposite bid, exactly like parseOrderbookSummary does).
    const derived = resolveMlSnapshotQuotes(null, { yes_bid: 60, yes_ask: null, no_bid: 30, no_ask: null });
    assert.deepEqual(derived.quotes, { yes_bid: 60, yes_ask: 70, no_bid: 30, no_ask: 40 });
    assert.equal(derived.quote_source, "complement");
    assert.equal(validateMlQuotes(derived.quotes).price_valid, true);
  });

  it("still records invalid when the book is empty on both sides (no invented quotes)", () => {
    const empty = resolveMlSnapshotQuotes(null, { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null });
    assert.equal(validateMlQuotes(empty.quotes).price_valid, false);
    assert.ok(validateMlQuotes(empty.quotes).invalid_reason?.includes("yes_bid_missing"));
    // One leg alone cannot reconstruct the opposite side's ask.
    const oneLeg = resolveMlSnapshotQuotes(null, { yes_bid: 60, yes_ask: null, no_bid: null, no_ask: null });
    assert.deepEqual(oneLeg.quotes, { yes_bid: 60, yes_ask: null, no_bid: null, no_ask: 40 });
    assert.equal(validateMlQuotes(oneLeg.quotes).price_valid, false);
    assert.ok(validateMlQuotes(oneLeg.quotes).invalid_reason?.includes("yes_ask_missing"));
    assert.ok(validateMlQuotes(oneLeg.quotes).invalid_reason?.includes("no_bid_missing"));
  });

  it("summarizeMlInvalidReasons counts every invalid_reason token", () => {
    const rows = [
      qualityRow({ price_valid: false, invalid_reason: "yes_quote_missing;yes_ask_missing" }),
      qualityRow({ price_valid: false, invalid_reason: "yes_quote_missing;yes_ask_missing" }),
      qualityRow({ price_valid: false, invalid_reason: "no_quote_missing;no_bid_missing" }),
      qualityRow({ price_valid: true, invalid_reason: null }),
    ];
    assert.deepEqual(summarizeMlInvalidReasons(rows), {
      yes_quote_missing: 2,
      yes_ask_missing: 2,
      no_quote_missing: 1,
      no_bid_missing: 1,
    });
  });
});

describe("ML round identity: ticker close time and round_start reconstruction (Parte 2, tarea 5)", () => {
  it("parses the close time embedded in a Kalshi 15m ticker (ET wall time)", () => {
    // 2026-11-30 00:00 ET (EST, UTC-5) = 05:00 UTC.
    assert.equal(
      parseKalshi15mTickerCloseMs("KXBTC15M-26NOV300000"),
      Date.UTC(2026, 10, 30, 5, 0, 0)
    );
    // Example from kalshiSeries.ts: 2026-11-24 12:45 ET = 17:45 UTC.
    assert.equal(
      parseKalshi15mTickerCloseMs("KXGOLD15M-26NOV241245-45"),
      Date.UTC(2026, 10, 24, 17, 45, 0)
    );
    assert.equal(parseKalshi15mTickerCloseMs("KXBTC15M-ROUND-LATE"), null);
    assert.equal(parseKalshi15mTickerCloseMs(""), null);
    assert.equal(parseKalshi15mTickerCloseMs("KXBTC15M-26NOV302500"), null);
  });

  it("derives round_start from close_time first", () => {
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-26NOV292200",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: "2026-11-30T04:15:00.000Z",
      seconds_left: null,
    });
    assert.equal(r.round_started_at, "2026-11-30T04:00:00.000Z");
    assert.equal(r.close_time, "2026-11-30T04:15:00.000Z");
    assert.equal(r.round_start_unknown, false);
  });

  it("derives round_start from captured_at + seconds_left when close_time is null", () => {
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-26NOV292200",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: null,
      seconds_left: 60,
    });
    assert.equal(r.round_started_at, "2026-11-30T04:00:00.000Z");
    assert.equal(r.close_time, "2026-11-30T04:15:00.000Z");
    assert.equal(r.round_start_unknown, false);
  });

  it("derives round_start from the ticker when it falls inside the captured round", () => {
    // Ticker close 23:30 ET (EST, UTC-5) = 04:30 UTC; captured 04:20 UTC is inside that round.
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-26NOV292330",
      captured_at: "2026-11-30T04:20:00.000Z",
      close_time: null,
      seconds_left: null,
    });
    assert.equal(r.round_started_at, "2026-11-30T04:15:00.000Z");
    assert.equal(r.close_time, "2026-11-30T04:30:00.000Z");
    assert.equal(r.round_start_unknown, false);
  });

  it("rejects a ticker close that cannot belong to the captured round", () => {
    // Ticker close 00:00 ET = 05:00 UTC is 46 min after a 04:14 UTC capture.
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-26NOV300000",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: null,
      seconds_left: null,
    });
    assert.equal(r.round_started_at, null);
    assert.equal(r.round_start_unknown, true);
  });

  it("prefers seconds_left over a disagreeing ticker close", () => {
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-26NOV292230",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: null,
      seconds_left: 60,
    });
    assert.equal(r.close_time, "2026-11-30T04:15:00.000Z");
    assert.equal(r.round_started_at, "2026-11-30T04:00:00.000Z");
  });

  it("marks round_start explicitly unknown when nothing reconstructs it", () => {
    const r = resolveMlRoundStart({
      ticker: "KXBTC15M-NODATE",
      captured_at: "2026-11-30T04:14:00.000Z",
      close_time: null,
      seconds_left: null,
    });
    assert.equal(r.round_started_at, null);
    assert.equal(r.round_start_unknown, true);
    assert.equal(r.close_time, null);
  });

  it("a 15-minute round is 900_000 ms", () => {
    assert.equal(ML_ROUND_MS, 900_000);
  });
});

describe("ML quality report: unknown round starts and invalid-reason breakdown (Parte 2)", () => {
  it("does not count explicitly-marked unknown round starts as missing", () => {
    const nowMs = Date.parse("2026-11-30T04:16:00.000Z");
    const legacy = buildMlQualityReport(
      [qualityRow({ round_started_at: null, round_start_unknown: undefined })],
      nowMs
    );
    assert.equal(legacy.missing_round_start, 1);
    const marked = buildMlQualityReport(
      [qualityRow({ round_started_at: null, round_start_unknown: true })],
      nowMs
    );
    assert.equal(marked.missing_round_start, 0);
  });

  it("reports the per-cause invalid breakdown and has no gap in the minutes_left histogram", () => {
    const nowMs = Date.parse("2026-11-30T04:16:00.000Z");
    const rows = [
      qualityRow({ price_valid: false, invalid_reason: "yes_quote_missing;yes_ask_missing", yes_ask: null }),
      qualityRow({ price_valid: false, invalid_reason: "no_quote_missing;no_bid_missing", no_bid: null }),
      // 2.5 minutes left: the old 1.5-3.5m hole now has a row.
      qualityRow({
        ticker: "KXBTC15M-26NOV292215",
        round_id: "KXBTC15M-26NOV292215",
        phase_bucket: "mid",
        seconds_left: 150,
        features: Array.from({ length: 14 }, (_, i) => (i === 1 ? 2.5 : 0)),
      }),
    ];
    const report = buildMlQualityReport(rows, nowMs);
    assert.equal(report.invalid_prices, 2);
    assert.equal(report.invalid_reasons["yes_ask_missing"], 1);
    assert.equal(report.invalid_reasons["no_bid_missing"], 1);
    assert.equal(report.invalid_reasons["yes_quote_missing"], 1);
    assert.equal(report.minutes_left_histogram["1.5-3.5m"], 1);
  });
});
