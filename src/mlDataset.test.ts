import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMlQualityReport,
  computeMlBookSpreadFeatureCents,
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
    assert.equal(empty.book_state, "empty");
    // Incoherent zero spread (spread 0 without yes_bid + no_bid === 100) still fails.
    assert.ok(
      validateMlQuotes({ yes_bid: 60, yes_ask: 60, no_bid: 35, no_ask: 40 }).invalid_reason?.includes(
        "zero_spread_while_open"
      )
    );
    // Coherent locked book (punto 4: yes_bid === yes_ask, no_bid === no_ask, sum === 100, mid > 1c) is valid.
    const lockedMid = validateMlQuotes({ yes_bid: 60, yes_ask: 60, no_bid: 40, no_ask: 40 });
    assert.equal(lockedMid.price_valid, true);
    assert.equal(lockedMid.book_state, "locked");
    assert.equal(lockedMid.yes_mid_prob, 0.6);
    // Locked at 1c/99c still fails mid_at_or_below_one_cent.
    assert.equal(validateMlQuotes({ yes_bid: 1, yes_ask: 1, no_bid: 99, no_ask: 99 }).price_valid, false);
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
    assert.equal(empty.quote_source, "empty");
    assert.equal(validateMlQuotes(empty.quotes).price_valid, false);
    assert.ok(validateMlQuotes(empty.quotes).invalid_reason?.includes("yes_bid_missing"));
    // Mid-range one-sided book without last_price cannot reliably reconstruct midpoint.
    const oneLeg = resolveMlSnapshotQuotes(null, { yes_bid: 60, yes_ask: null, no_bid: null, no_ask: null });
    assert.deepEqual(oneLeg.quotes, { yes_bid: 60, yes_ask: null, no_bid: null, no_ask: 40 });
    const vOne = validateMlQuotes(oneLeg.quotes);
    assert.equal(vOne.book_state, "one_sided");
    assert.equal(vOne.price_valid, false);
    assert.ok(vOne.invalid_reason?.includes("yes_ask_missing"));
    assert.ok(vOne.invalid_reason?.includes("no_bid_missing"));
    // Mid-range one-sided book WITH consistent market last_price imputes mid honestly without inventing yes_ask.
    const vOneLast = validateMlQuotes({ ...oneLeg.quotes, last_price_cents: 62 });
    assert.equal(vOneLast.price_valid, true);
    assert.equal(vOneLast.book_state, "one_sided");
    assert.equal(vOneLast.quotes_imputed, true);
    assert.equal(vOneLast.imputation_source, "market_last_price");
    assert.equal(vOneLast.yes_mid_prob, 0.62);
    assert.equal(vOneLast.yes_ask, null);
    // Decided NO-only book (no_bid >= 85) imputes tight bound symmetrically without fabricating yes_bid.
    const vNoDecided = validateMlQuotes({ yes_bid: null, yes_ask: 3, no_bid: 97, no_ask: null });
    assert.equal(vNoDecided.price_valid, true);
    assert.equal(vNoDecided.book_state, "one_sided");
    assert.equal(vNoDecided.quotes_imputed, true);
    assert.equal(vNoDecided.imputation_source, "one_sided_book_bound");
    assert.equal(vNoDecided.yes_mid_prob, 0.015);
    assert.equal(vNoDecided.yes_bid, null);
  });

  it("coherence guard re-derives a crossed mixed side from the fresh leg", () => {
    // Diagnosis case: live book one-sided (yes_bid 97, no_bid 2) + stale
    // analysis yes_ask 92 -> merged yes side crossed (97 >= 92). The guard
    // discards the stale ask and re-derives it from the fresh no_bid: 98.
    const repaired = resolveMlSnapshotQuotes(
      { yes_bid: 95, yes_ask: 92, no_bid: 8, no_ask: 5 },
      { yes_bid: 97, yes_ask: null, no_bid: 2, no_ask: 3 }
    );
    assert.deepEqual(repaired.quotes, { yes_bid: 97, yes_ask: 98, no_bid: 2, no_ask: 3 });
    assert.deepEqual(repaired.coherence_repairs, [
      { leg: "yes_ask", discarded_value: 92, repaired_value: 98 },
    ]);
    assert.equal(repaired.quote_source, "complement");
    assert.equal(validateMlQuotes(repaired.quotes).price_valid, true);
  });

  it("coherence guard drops the stale leg when no fresh opposite leg exists", () => {
    // Book one-sided (yes_bid 97, no_ask 3) + stale analysis legs (yes_ask 92,
    // no_bid 8): both sides crossed. No fresh opposite leg to re-derive
    // from, so the stale legs are dropped (never left crossed); the surviving
    // decided one-sided book (yes_bid=97 >= 85) is then honestly marked one_sided + imputed.
    const dropped = resolveMlSnapshotQuotes(
      { yes_bid: 95, yes_ask: 92, no_bid: 8, no_ask: 5 },
      { yes_bid: 97, yes_ask: null, no_bid: null, no_ask: 3 }
    );
    assert.deepEqual(dropped.quotes, { yes_bid: 97, yes_ask: null, no_bid: null, no_ask: 3 });
    assert.deepEqual(dropped.coherence_repairs, [
      { leg: "yes_ask", discarded_value: 92, repaired_value: null },
      { leg: "no_bid", discarded_value: 8, repaired_value: null },
    ]);
    const v = validateMlQuotes(dropped.quotes);
    assert.equal(v.price_valid, true);
    assert.equal(v.book_state, "one_sided");
    assert.equal(v.quotes_imputed, true);
    assert.equal(v.imputation_source, "one_sided_book_bound");
    assert.equal(v.yes_mid_prob, 0.985);
    assert.equal(v.yes_ask, null);
  });

  it("coherence guard leaves crossed same-source pairs alone (no invented price)", () => {
    // Both legs from analysis: the pair is crossed as recorded; there is no
    // fresh leg to repair from.
    const fromAnalysis = resolveMlSnapshotQuotes(
      { yes_bid: 97, yes_ask: 92, no_bid: 8, no_ask: 3 },
      null
    );
    assert.deepEqual(fromAnalysis.quotes, { yes_bid: 97, yes_ask: 92, no_bid: 8, no_ask: 3 });
    assert.deepEqual(fromAnalysis.coherence_repairs, []);
    assert.ok(
      validateMlQuotes(fromAnalysis.quotes).invalid_reason?.includes("yes_quote_crossed_or_out_of_range")
    );
    // Both legs from the live book: also left alone (a crossed book is the
    // book guards' job, not the resolver's).
    const fromBook = resolveMlSnapshotQuotes(null, { yes_bid: 97, yes_ask: 92, no_bid: 8, no_ask: 3 });
    assert.deepEqual(fromBook.quotes, { yes_bid: 97, yes_ask: 92, no_bid: 8, no_ask: 3 });
    assert.deepEqual(fromBook.coherence_repairs, []);
  });

  it("accepts a coherent locked book (punto 4: bid == ask, sum 100, mid > 1c) with book_state=locked, and rejects mixed-source locked books (H3)", () => {
    const locked = resolveMlSnapshotQuotes(null, { yes_bid: 98, yes_ask: 98, no_bid: 2, no_ask: 2 });
    assert.deepEqual(locked.quotes, { yes_bid: 98, yes_ask: 98, no_bid: 2, no_ask: 2 });
    assert.deepEqual(locked.coherence_repairs, []);
    const v = validateMlQuotes({ ...locked.quotes, quote_source: locked.quote_source });
    assert.equal(v.price_valid, true);
    assert.equal(v.book_state, "locked");
    assert.equal(v.yes_spread_cents, 0);
    assert.equal(v.yes_mid_prob, 0.98);
    assert.equal(computeMlBookSpreadFeatureCents(v), 0);

    // H3: mixed-source locked book must NEVER pass validation as a coherent locked book
    const mixedLocked = validateMlQuotes({
      yes_bid: 60,
      yes_ask: 60,
      no_bid: 40,
      no_ask: 40,
      quote_source: "mixed",
    });
    assert.equal(mixedLocked.price_valid, false);
    assert.ok(mixedLocked.invalid_reason?.includes("zero_spread_while_open"));
  });

  it("enforces 15c proximity cap on one-sided market_last_price (H2) and encodes resting-bid spread bound (H1)", () => {
    // Stale last_price 39c away from resting YES bid (60 vs 99) is rejected
    const staleYes = validateMlQuotes({
      yes_bid: 60,
      yes_ask: null,
      no_bid: null,
      no_ask: 40,
      last_price_cents: 99,
    });
    assert.equal(staleYes.price_valid, false);
    assert.equal(staleYes.book_state, "one_sided");
    assert.equal(staleYes.quotes_imputed, false);

    // Stale last_price 39c away from resting NO bid (no_bid 60 / yes_ask 40 vs last 1) is rejected
    const staleNo = validateMlQuotes({
      yes_bid: null,
      yes_ask: 40,
      no_bid: 60,
      no_ask: null,
      last_price_cents: 1,
    });
    assert.equal(staleNo.price_valid, false);
    assert.equal(staleNo.book_state, "one_sided");

    // Near last_price within 15c passes and encodes honest spread bound (100 - restingBid), never 0
    const nearYes = validateMlQuotes({
      yes_bid: 88,
      yes_ask: null,
      no_bid: null,
      no_ask: 12,
      last_price_cents: 93,
    });
    assert.equal(nearYes.price_valid, true);
    assert.equal(nearYes.imputation_source, "market_last_price");
    assert.equal(computeMlBookSpreadFeatureCents(nearYes), 12);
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
    assert.equal(report.invalid_by_phase.late.invalid, 2);
    assert.equal(report.invalid_by_phase.mid.invalid, 0);
    assert.equal(report.invalid_by_series["KXBTC15M"].invalid, 2);
    assert.equal(report.recent_hour_key, "2026-11-29T22:00");
    assert.equal(report.recent_hour_invalid_reasons["yes_ask_missing"], 1);
  });

  it("reports invalid_by_phase, invalid_by_source, invalid_by_series, book_state_counts, and recent_hour breakdowns", () => {
    const nowMs = Date.parse("2026-11-30T16:45:00.000Z");
    const rows: MlQualityRecord[] = [
      // Earlier hour: broken legacy empty row
      qualityRow({
        ticker: "KXWTI15M-26NOV301015",
        series_ticker: "KXWTI15M",
        round_id: "KXWTI15M-26NOV301015",
        captured_at: "2026-11-30T15:01:00.000Z",
        close_time: "2026-11-30T15:15:00.000Z",
        phase_bucket: "early",
        seconds_left: 840,
        yes_bid: null,
        yes_ask: null,
        no_bid: null,
        no_ask: null,
        yes_mid_prob: null,
        price_valid: false,
        quote_source: "empty",
      }),
      // Recent hour: valid two-sided late + valid decided one-sided late
      qualityRow({
        ticker: "KXBTC15M-26NOV301145",
        series_ticker: "KXBTC15M",
        round_id: "KXBTC15M-26NOV301145",
        captured_at: "2026-11-30T16:44:00.000Z",
        close_time: "2026-11-30T16:45:00.000Z",
        phase_bucket: "late",
        seconds_left: 60,
        quote_source: "orderbook",
      }),
      qualityRow({
        ticker: "KXETH15M-26NOV301145",
        series_ticker: "KXETH15M",
        round_id: "KXETH15M-26NOV301145",
        captured_at: "2026-11-30T16:44:30.000Z",
        close_time: "2026-11-30T16:45:00.000Z",
        phase_bucket: "late",
        seconds_left: 30,
        yes_bid: 97,
        yes_ask: null,
        no_bid: null,
        no_ask: 3,
        yes_mid_prob: 0.985,
        spread_cents: null,
        book_state: "one_sided",
        quotes_imputed: true,
        imputation_source: "one_sided_book_bound",
        price_valid: true,
        quote_source: "orderbook",
      }),
    ];
    const report = buildMlQualityReport(rows, nowMs);
    assert.equal(report.book_state_counts.empty, 1);
    assert.equal(report.book_state_counts.two_sided, 1);
    assert.equal(report.book_state_counts.one_sided, 1);
    assert.equal(report.imputed_snapshots, 1);
    assert.equal(report.invalid_by_phase.early.invalid_pct, 100);
    assert.equal(report.invalid_by_phase.late.invalid_pct, 0);
    assert.equal(report.invalid_by_source.empty.invalid, 1);
    assert.equal(report.invalid_by_source.orderbook.invalid, 0);
    assert.equal(report.invalid_by_series["KXWTI15M"].empty, 1);
    assert.equal(report.invalid_by_series["KXETH15M"].one_sided, 1);
    assert.equal(report.recent_hour_key, "2026-11-30T10:00");
    assert.equal(report.checks.recent_hour_invalid_price_rate_ok, true);
    assert.equal(report.checks.hourly_invalid_price_rate_ok, false);
    assert.deepEqual(report.recent_hour_invalid_reasons, {});
  });
});
