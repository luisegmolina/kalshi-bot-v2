import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { app } from "../server.js";
import {
  clearMlDataset,
  createUser,
  getAllTelemetryEvents,
  getAdminCredentials,
  getConfig,
  getGlobalMlModel,
  getRecentLogs,
  getMlDatasetRecords,
  getMlDatasetQualityReport,
  getMlDatasetStats,
  initDb,
  recordMlDatasetSnapshot,
  recordMlExecutionEvent,
  recordTrade,
  resetInMemoryDbForTest,
  resolveMlDatasetOutcome,
  setGlobalMlModel,
  updateMlDatasetDecision,
} from "./database.js";
import {
  blendLocalMlIntoConsensus,
  buildColabNotebookJson,
  evaluateLocalMlEvFilter,
  extractMlFeatureVector,
  formatMlDatasetCsv,
  ML_FEATURE_NAMES,
  ML_LATE_SNAPSHOT_INTERVAL_MS,
  predictLocalMlProbYes,
  resolveMlPhaseBucket,
  trainLogisticLocalMlModel,
  validateLocalMlModelArtifact,
  type LocalMlModelArtifact,
  type MlDatasetRecord,
} from "./localMlModel.js";
import {
  buildMlQualityReport,
  classifyMlBlockingFilter,
  getMlChicagoCalendar,
  selectLatestValidLateSnapshotPerRound,
  splitMlRecordsByRoundAndDay,
  validateMlQuotes,
} from "./mlDataset.js";

function extractCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  return raw.split(";")[0] || "";
}

async function loginAs(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password }).toString(),
    redirect: "manual",
  });
  assert.ok(res.status === 303 || res.status === 302, `Expected login redirect, got ${res.status}`);
  const cookie = extractCookie(res);
  assert.ok(cookie.includes("kalshi_session="), "Expected kalshi_session cookie");
  return cookie;
}

function buildSyntheticDataset(count = 100): MlDatasetRecord[] {
  const baseMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const rows: MlDatasetRecord[] = [];
  for (let i = 0; i < count; i++) {
    // Deterministic pseudo-random signal where strike_dist_atr + obi + macro strongly predict YES
    const phase = "late" as const;
    const s = Math.sin(i * 1.73 + 0.4);
    const strikeDist = Number((s * 2.2).toFixed(4));
    const obi = Number((Math.cos(i * 1.13) * 0.4 + s * 0.45).toFixed(4));
    const yesMid = Number(Math.max(0.12, Math.min(0.88, 0.5 + strikeDist * 0.14)).toFixed(4));
    const macro = Number((s * 0.5).toFixed(4));
    const latent = 1.45 * strikeDist + 1.1 * obi + 0.65 * macro;
    const outcomeYes: 0 | 1 = latent >= 0 ? 1 : 0;

    const features = [
      strikeDist,
      0.8,
      yesMid,
      2,
      Math.max(-1, Math.min(1, obi)),
      Number((s * 0.35).toFixed(4)),
      Number((s * 0.15).toFixed(4)),
      Number((s * 0.12).toFixed(4)),
      0.11,
      Number((s * 0.4).toFixed(4)),
      Number((s * 0.25).toFixed(4)),
      Number((s * 0.45).toFixed(4)),
      macro,
      i % 7 === 0 ? 1 : 0,
    ];
    rows.push({
      id: i + 1,
      ticker: `KXBTC15M-26NOV01-${String(i).padStart(3, "0")}`,
      series_ticker: "KXBTC15M",
      round_id: `KXBTC15M-26NOV01-${String(i).padStart(3, "0")}`,
      round_sequence: 1,
      round_started_at: new Date(baseMs + i * 86_400_000).toISOString(),
      captured_at: new Date(baseMs + i * 86_400_000 + 850_000).toISOString(),
      close_time: new Date(baseMs + i * 86_400_000 + 900_000).toISOString(),
      phase_bucket: phase,
      seconds_left: 50,
      target_price: 90000,
      yes_is_above: true,
      spot_price: 90000 + strikeDist * 95,
      features,
      yes_bid: Math.round(yesMid * 100) - 1,
      yes_ask: Math.round(yesMid * 100) + 1,
      no_bid: 100 - (Math.round(yesMid * 100) + 1),
      no_ask: 100 - (Math.round(yesMid * 100) - 1),
      yes_mid_prob: Math.round(yesMid * 100) / 100,
      no_mid_prob: 1 - Math.round(yesMid * 100) / 100,
      yes_spread_cents: 2,
      no_spread_cents: 2,
      spread_cents: 2,
      price_valid: true,
      model_probs: {
        ensemble: yesMid,
        gbm_classic: yesMid,
        parkinson_drift: yesMid,
        student_t_jumps: yesMid,
        mean_reversion_ou: yesMid,
      },
      bot_decision: i % 3 === 0 ? (outcomeYes === 1 ? "yes" : "no") : "wait",
      outcome_yes: outcomeYes,
      resolved_at: new Date(baseMs + (i + 1) * 900_000 + 45_000).toISOString(),
      resolution_source: "kalshi_settlement",
    });
  }
  return rows;
}

describe("Free Local ML Engine — Unit & Security Suite", () => {
  it("extracts 14 finite bounded features and flips strike distance when yesIsAbove=false", () => {
    const fAbove = extractMlFeatureVector({
      price: 90200,
      targetPrice: 90000,
      yesIsAbove: true,
      minutesLeft: 9.5,
      yesAsk: 63,
      yesBid: 61,
      noAsk: 39,
      noBid: 37,
      spreadCents: 2,
      obiImbalance: 0.35,
      rsi: 64,
      ema5: 90180,
      ema15: 90050,
      vwap: 90090,
      atrPct: 0.12,
      bbPos: 74,
      chg3mPct: 0.18,
      chg15mPct: 0.42,
      macro60mScore: 45,
      nowMs: Date.UTC(2026, 10, 29, 15, 0, 0), // Sunday -> is_weekend = 1
    });
    const fBelow = extractMlFeatureVector({
      price: 90200,
      targetPrice: 90000,
      yesIsAbove: false,
      minutesLeft: 9.5,
      yesAsk: 39,
      yesBid: 37,
      noAsk: 63,
      noBid: 61,
      spreadCents: 2,
      obiImbalance: -0.35,
      rsi: 64,
      ema5: 90180,
      ema15: 90050,
      vwap: 90090,
      atrPct: 0.12,
      bbPos: 74,
      chg3mPct: 0.18,
      chg15mPct: 0.42,
      macro60mScore: 45,
      nowMs: Date.UTC(2026, 10, 25, 15, 0, 0), // Wednesday -> is_weekend = 0
    });

    assert.equal(fAbove.length, ML_FEATURE_NAMES.length);
    assert.ok(fAbove.every(Number.isFinite));
    assert.ok(fAbove[0] > 0, "strike_dist_atr positive when above strike & yesIsAbove=true");
    assert.ok(fBelow[0] < 0, "strike_dist_atr negative when above strike & yesIsAbove=false");
    assert.equal(fAbove[2], 0.62, "yes_mid_prob uses tight mid");
    assert.equal(fAbove[13], 1, "Sunday sets is_weekend=1");
    assert.equal(fBelow[13], 0, "Wednesday sets is_weekend=0");
  });

  it("buckets 15m capture windows into early, mid, or late with no gaps", () => {
    assert.equal(resolveMlPhaseBucket(11.2), "early");
    assert.equal(resolveMlPhaseBucket(15), "early");
    assert.equal(resolveMlPhaseBucket(14.5), "early");
    assert.equal(resolveMlPhaseBucket(8.0), "early");
    assert.equal(resolveMlPhaseBucket(6.0), "mid");
    assert.equal(resolveMlPhaseBucket(2.5), "mid", "the old 1.5-3.5m hole now buckets as mid");
    assert.equal(resolveMlPhaseBucket(1.501), "mid");
    assert.equal(resolveMlPhaseBucket(1.5), "late");
    assert.equal(resolveMlPhaseBucket(0.2), "late");
    assert.equal(resolveMlPhaseBucket(0), "late");
    assert.equal(resolveMlPhaseBucket(-0.001), null);
    assert.equal(resolveMlPhaseBucket(15.01), null);
    assert.equal(resolveMlPhaseBucket(Number.NaN), null);
  });

  it("uses Chicago calendar boundaries and rejects invalid or synthetic market quotes", () => {
    assert.equal(getMlChicagoCalendar(Date.parse("2026-11-30T04:00:00Z")).is_weekend, true);
    assert.equal(getMlChicagoCalendar(Date.parse("2026-11-30T06:30:00Z")).is_weekend, false);
    assert.equal(validateMlQuotes({ yes_bid: 60, yes_ask: 62, no_bid: 38, no_ask: 40 }).price_valid, true);
    assert.equal(validateMlQuotes({ yes_bid: 61, yes_ask: 60, no_bid: 39, no_ask: 40 }).price_valid, false);
    assert.equal(validateMlQuotes({ yes_bid: 60, yes_ask: 60, no_bid: 40, no_ask: 40 }).book_state, "locked");
    assert.ok(
      validateMlQuotes({ yes_bid: 60, yes_ask: 60, no_bid: 35, no_ask: 40 }).invalid_reason?.includes(
        "zero_spread_while_open"
      )
    );
    assert.equal(validateMlQuotes({ yes_bid: 1, yes_ask: 1, no_bid: 98, no_ask: 99 }).price_valid, false);
    assert.equal(classifyMlBlockingFilter("Faltan 75s para la ventana"), "minutes");
    assert.equal(classifyMlBlockingFilter("Spread alto: 9¢"), "price");
    assert.equal(classifyMlBlockingFilter("Tamaño insuficiente por liquidez"), "size");
    assert.equal(classifyMlBlockingFilter("Escudo de target bloqueó entrada"), "target_shield");
    assert.equal(classifyMlBlockingFilter("cualquier razón", true), "ev");
  });

  it("reports closed-round late coverage, measured cadence, price distributions, and pending age bins", () => {
    const quotes = { yes_bid: 59, yes_ask: 61, no_bid: 39, no_ask: 41 };
    const shared = {
      series_ticker: "KXBTC15M",
      close_time: "2026-11-30T04:15:00.000Z",
      features: Array.from({ length: 14 }, (_, index) => (index === 1 ? 1 : 0)),
      outcome_yes: null as 0 | 1 | null,
      ...quotes,
      yes_mid_prob: 0.6,
      spread_cents: 2,
      price_valid: true,
    };
    const rows = [
      {
        ...shared,
        ticker: "KXBTC15M-ROUND-LATE",
        round_id: "KXBTC15M-ROUND-LATE",
        phase_bucket: "late",
        seconds_left: 60,
        captured_at: "2026-11-30T04:14:00.000Z",
      },
      {
        ...shared,
        ticker: "KXBTC15M-ROUND-LATE",
        round_id: "KXBTC15M-ROUND-LATE",
        phase_bucket: "late",
        seconds_left: 50,
        captured_at: "2026-11-30T04:14:10.000Z",
      },
      {
        ...shared,
        ticker: "KXBTC15M-ROUND-MISSED",
        round_id: "KXBTC15M-ROUND-MISSED",
        phase_bucket: "mid",
        seconds_left: 300,
        captured_at: "2026-11-30T04:14:20.000Z",
      },
    ];
    const report = buildMlQualityReport(rows, Date.parse("2026-11-30T04:16:00Z"));
    assert.equal(report.late_snapshots, 2);
    assert.equal(report.minutes_left_histogram["late_<=1.5m"], 2);
    assert.equal(report.closed_rounds, 2);
    assert.equal(report.closed_rounds_without_late, 1);
    assert.equal(report.late_round_coverage_pct, 50);
    assert.equal(report.checks.closed_rounds_have_late, false);
    assert.equal(report.checks.pass, false);
    assert.equal(report.late_sampling_gaps_seconds.median, 10);
    assert.equal(report.late_sampling_gaps_seconds.over_10s, 0);
    assert.equal(report.yes_mid_prob_distribution.bins["0_50_to_0_80"], 3);
    assert.equal(report.spread_distribution.bins["1_to_2c"], 3);
    assert.equal(report.pending_age_buckets.under_15m.count, 3);

    const legacyLate = buildMlQualityReport(
      [{ ...shared, ticker: "LEGACY", series_ticker: "KXBTC15M", captured_at: "2026-11-30T04:14:00.000Z", phase_bucket: "late", features: [...shared.features.slice(0, 1), 0.5, ...shared.features.slice(2)] }],
      Date.parse("2026-11-30T04:16:00Z")
    );
    assert.equal(legacyLate.late_snapshots, 0, "a rounded legacy feature is not exact seconds-left evidence");
  });

  it("logs hourly invalid-price ERROR once per Chicago hour", () => {
    resetInMemoryDbForTest();
    const model_probs = {
      ensemble: 0.5,
      gbm_classic: 0.5,
      parkinson_drift: 0.5,
      student_t_jumps: 0.5,
      mean_reversion_ou: 0.5,
    };
    for (let i = 0; i < 6; i++) {
      recordMlDatasetSnapshot({
        ticker: `KXBTC15M-INVALID-${i}`,
        series_ticker: "KXBTC15M",
        round_id: `KXBTC15M-INVALID-${i}`,
        phase_bucket: "mid",
        close_time: "2026-11-30T04:30:00.000Z",
        captured_at: `2026-11-30T04:14:${String(i).padStart(2, "0")}.000Z`,
        target_price: 90_000,
        yes_is_above: true,
        spot_price: 90_100,
        features: Array.from({ length: 14 }, (_, index) => (index === 1 ? 5 : 0)),
        model_probs,
      });
    }
    const report = getMlDatasetQualityReport(Date.parse("2026-11-30T04:16:00Z"));
    assert.equal(report.invalid_prices_by_hour["2026-11-29T22:00"].invalid_pct, 100);
    const errors = getRecentLogs(50, 1).filter(
      (log) => log.level === "ERROR" && log.message.includes("ML dataset:") && log.message.includes("2026-11-29T22:00")
    );
    assert.equal(errors.length, 1);
    const telemetryErrors = getAllTelemetryEvents().filter(
      (event) => event.level === "ERROR" && event.summary.includes("ML dataset:") && event.summary.includes("2026-11-29T22:00")
    );
    assert.equal(telemetryErrors.length, 1, "the hourly quality error is also recorded in forensic telemetry");
  });

  it("updates dataset decision metadata when a downstream gate blocks an entry", () => {
    resetInMemoryDbForTest();
    const ticker = "KXBTC15M-ML-DOWNSTREAM-BLOCK";
    const model_probs = {
      ensemble: 0.6,
      gbm_classic: 0.6,
      parkinson_drift: 0.6,
      student_t_jumps: 0.6,
      mean_reversion_ou: 0.6,
    };
    recordMlDatasetSnapshot({
      ticker,
      series_ticker: "KXBTC15M",
      round_id: ticker,
      phase_bucket: "late",
      close_time: "2026-11-30T04:15:00.000Z",
      captured_at: "2026-11-30T04:14:10.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, () => 0),
      model_probs,
      bot_decision: "yes",
      decision_evaluation: {
        decision: "yes",
        blocking_filter: null,
        blocking_filter_category: null,
        net_ev_yes_cents: 2,
        net_ev_no_cents: null,
        executable_price_cents: 61,
        requested_contracts: 1,
        min_edge_cents: 1,
        max_spread_cents: 5,
        min_price_cents: 1,
        max_price_cents: 99,
        stop_loss_cents: 10,
        target_cents: 90,
        minutes_left: 0.83,
        strike_shield_enabled: false,
        strike_shield_cushion_atr: null,
        ml_filter_blocked: false,
      },
      quotes: { yes_bid: 60, yes_ask: 61, no_bid: 39, no_ask: 40 },
    });

    assert.equal(updateMlDatasetDecision(ticker, "wait", "btc_lead_lag: opposing impulse"), true);
    const updated = getMlDatasetRecords().find((record) => record.ticker === ticker);
    assert.equal(updated?.bot_decision, "wait");
    assert.equal(updated?.decision_evaluation?.decision, "wait");
    assert.equal(updated?.decision_evaluation?.blocking_filter, "btc_lead_lag: opposing impulse");
    assert.equal(updated?.decision_evaluation?.blocking_filter_category, "other");
  });

  it("records only exchange-confirmed fills and preserves exact snapshot-to-round linkage", () => {
    resetInMemoryDbForTest();
    const now = Date.now();
    const ticker = "KXBTC15M-ML-FILL-LINK";
    const model_probs = {
      ensemble: 0.6,
      gbm_classic: 0.6,
      parkinson_drift: 0.6,
      student_t_jumps: 0.6,
      mean_reversion_ou: 0.6,
    };
    const snapshot = recordMlDatasetSnapshot({
      ticker,
      series_ticker: "KXBTC15M",
      round_id: ticker,
      phase_bucket: "late",
      close_time: new Date(now + 50_000).toISOString(),
      captured_at: new Date(now - 10_000).toISOString(),
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_125,
      features: Array.from({ length: 14 }, (_, index) => (index === 1 ? 0.8 : 0)),
      model_probs,
      seconds_left: 60,
      quotes: { yes_bid: 59, yes_ask: 61, no_bid: 39, no_ask: 41 },
    });
    assert.equal(snapshot.record.spot_strike_distance, 125);
    assert.equal(snapshot.record.yes_ask_implied_prob, 0.61);
    recordTrade({
      mode: "live",
      ticker,
      side: "yes",
      contracts: 5,
      price_cents: 61,
      cost_usd: 3.05,
      silent: true,
    });
    assert.equal(getMlDatasetRecords()[0].execution_events?.length ?? 0, 0, "trade history alone is not fill confirmation");
    assert.equal(getMlDatasetRecords()[0].linked_trade_ids?.length, 1, "trade history remains linked without asserting a fill");
    recordTrade({
      mode: "live",
      ticker,
      side: "yes",
      contracts: 2,
      price_cents: 60,
      cost_usd: 1.2,
      silent: true,
      ml_execution: {
        requested_contracts: 5,
        requested_price_cents: 61,
        filled_contracts: 2,
        average_fill_price_cents: 60,
        order_id: "confirmed-order",
      },
    });
    const event = getMlDatasetRecords()[0].execution_events?.[0];
    assert.equal(event?.snapshot_id, snapshot.record.id);
    assert.equal(event?.round_id, ticker);
    assert.equal(event?.outcome, "filled");
    assert.equal(event?.requested_contracts, 5);
    assert.equal(event?.requested_price_cents, 61);
    assert.equal(event?.filled_contracts, 2);
    assert.equal(event?.average_fill_price_cents, 60);
    assert.equal(event?.fee_usd, null);
    assert.equal(event?.pnl_usd, null);
    assert.throws(
      () =>
        recordMlExecutionEvent({
          ticker,
          snapshot_id: snapshot.record.id,
          outcome: "filled",
          side: "yes",
          requested_contracts: 1,
          requested_price_cents: 61,
          filled_contracts: 0,
          average_fill_price_cents: null,
        }),
      /exchange-confirmed contracts/
    );
  });

  it("deduplicates early/mid, samples late every five seconds, labels after resolution, and reports quality", () => {
    resetInMemoryDbForTest();
    const base = {
      ticker: "KXBTC15M-26NOV29-TEST",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-26NOV29-TEST",
      phase_bucket: "late" as const,
      close_time: "2026-11-30T00:15:00.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, (_, index) => (index === 2 ? 0.6 : 1)),
      model_probs: {
        ensemble: 0.6,
        gbm_classic: 0.6,
        parkinson_drift: 0.6,
        student_t_jumps: 0.6,
        mean_reversion_ou: 0.6,
      },
      quotes: { yes_bid: 59, yes_ask: 61, no_bid: 39, no_ask: 41 },
      seconds_left: 60,
    };
    const first = recordMlDatasetSnapshot({ ...base, captured_at: "2026-11-30T04:14:00.000Z" });
    const tooSoon = recordMlDatasetSnapshot({ ...base, captured_at: "2026-11-30T04:14:04.999Z" });
    const next = recordMlDatasetSnapshot({ ...base, captured_at: "2026-11-30T04:14:05.000Z" });
    assert.equal(first.inserted, true);
    assert.equal(ML_LATE_SNAPSHOT_INTERVAL_MS, 5_000);
    assert.equal(first.record.features[2], 0.6, "dataset midpoint is derived from real bids and asks");
    assert.equal(first.record.features[13], 1, "dataset weekend feature uses Sunday 22:00 CST");
    assert.equal(first.record.price_valid, true);
    assert.equal(first.record.yes_ask_implied_prob, 0.61);
    assert.equal(first.record.spot_strike_distance, 100);
    const futureClose = new Date(Date.now() + 60 * 60_000).toISOString();
    const premature = recordMlDatasetSnapshot({
      ...base,
      ticker: "KXBTC15M-FUTURE-ROUND",
      round_id: "KXBTC15M-FUTURE-ROUND",
      phase_bucket: "mid",
      close_time: futureClose,
      captured_at: new Date().toISOString(),
    });
    assert.equal(resolveMlDatasetOutcome(premature.record.ticker, 1, "kalshi_settlement"), 0);
    assert.equal(getMlDatasetRecords().find((record) => record.ticker === premature.record.ticker)?.outcome_yes, null);
    assert.equal(tooSoon.inserted, false);
    assert.equal(next.inserted, true);
    assert.equal(next.record.round_sequence, 2);
    assert.equal(selectLatestValidLateSnapshotPerRound(getMlDatasetRecords()).length, 0, "unresolved rounds cannot train");
    const resolved = resolveMlDatasetOutcome(base.ticker, 1, "kalshi_settlement");
    assert.equal(resolved, 2);
    assert.equal(selectLatestValidLateSnapshotPerRound(getMlDatasetRecords()).length, 1);
    const linkedSnapshot = recordMlExecutionEvent({
      ticker: base.ticker,
      outcome: "attempted",
      side: "yes",
      requested_contracts: 3,
      filled_contracts: 0,
      occurred_at: "2026-11-30T04:14:16.000Z",
    });
    assert.equal(linkedSnapshot, next.record.id);
    const report = getMlDatasetQualityReport(Date.parse("2026-11-30T04:16:00Z"));
    assert.equal(report.late_snapshots, 2);
    assert.equal(report.late_sampling_gaps_seconds.median, 5);
    assert.equal(report.invalid_prices, 0);
    assert.equal(report.checks.pass, true);
    assert.equal(report.timezone, "America/Chicago");
    const legacyReport = buildMlQualityReport(
      [
        {
          ticker: "KXBTC15M-LEGACY",
          series_ticker: "KXBTC15M",
          captured_at: "2026-11-30T04:14:00.000Z",
          phase_bucket: "mid",
          features: Array.from({ length: 14 }, (_, index) => (index === 1 ? 8 : 0)),
          outcome_yes: null,
        },
      ],
      Date.parse("2026-11-30T04:16:00Z")
    );
    assert.equal(legacyReport.late_snapshots, 0);
    assert.equal(legacyReport.invalid_price_pct, 100);
    assert.equal(legacyReport.weekend_counts.weekend, 1);
    assert.equal(legacyReport.checks.pass, false);
  });

  it("upgrades an invalid early/mid snapshot in place once valid quotes arrive without duplicating the phase", () => {
    resetInMemoryDbForTest();
    const shared = {
      ticker: "KXBTC15M-26NOV30-UPGRADE",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-26NOV30-UPGRADE",
      phase_bucket: "early" as const,
      close_time: "2026-11-30T16:45:00.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, (_, i) => (i === 1 ? 14 : 0)),
      model_probs: {
        ensemble: 0.55,
        gbm_classic: 0.55,
        parkinson_drift: 0.55,
        student_t_jumps: 0.55,
        mean_reversion_ou: 0.55,
      },
      seconds_left: 840,
    };
    const firstEmpty = recordMlDatasetSnapshot({
      ...shared,
      captured_at: "2026-11-30T16:30:02.000Z",
      quotes: { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
      quote_source: "empty",
    });
    assert.equal(firstEmpty.inserted, true);
    assert.equal(firstEmpty.record.price_valid, false);
    assert.equal(getMlDatasetRecords().length, 1);

    // Another invalid early tick still dedups (does not bloat dataset)
    const secondEmpty = recordMlDatasetSnapshot({
      ...shared,
      captured_at: "2026-11-30T16:30:05.000Z",
      quotes: { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
      quote_source: "empty",
    });
    assert.equal(secondEmpty.inserted, false);
    assert.equal(getMlDatasetRecords().length, 1);

    // Once valid quotes arrive in the same early phase, the invalid row upgrades in place!
    const healed = recordMlDatasetSnapshot({
      ...shared,
      captured_at: "2026-11-30T16:30:10.000Z",
      quotes: { yes_bid: 54, yes_ask: 56, no_bid: 44, no_ask: 46 },
      quote_source: "orderbook",
    });
    assert.equal(healed.inserted, true);
    assert.equal(healed.record.id, firstEmpty.record.id);
    assert.equal(healed.record.price_valid, true);
    assert.equal(healed.record.book_state, "two_sided");
    assert.equal(getMlDatasetRecords().length, 1);

    // A subsequent valid early tick is strictly deduplicated
    const afterHealed = recordMlDatasetSnapshot({
      ...shared,
      captured_at: "2026-11-30T16:30:20.000Z",
      quotes: { yes_bid: 55, yes_ask: 57, no_bid: 43, no_ask: 45 },
      quote_source: "orderbook",
    });
    assert.equal(afterHealed.inserted, false);
    assert.equal(getMlDatasetRecords()[0].yes_bid, 54);
    assert.equal(getMlDatasetQualityReport(Date.parse("2026-11-30T16:31:00.000Z")).invalid_prices, 0);
  });

  it("splits by whole Chicago days and round IDs, selecting at most one late row per round", () => {
    const rows = buildSyntheticDataset(40);
    const duplicate = {
      ...rows[0],
      id: 1000,
      round_sequence: 2,
      captured_at: rows[39].captured_at,
    };
    const split = splitMlRecordsByRoundAndDay([...rows, duplicate]);
    const trainRounds = new Set(split.train.map((row) => row.round_id));
    assert.ok(split.validation.length >= 10);
    assert.ok(split.train.length >= 20);
    assert.ok(split.validation.every((row) => !trainRounds.has(row.round_id)));
    assert.equal(selectLatestValidLateSnapshotPerRound([...rows, duplicate]).length, 40);
  });

  it("trains walk-forward L2 Logistic model in 1 click and beats random on out-of-sample fold", () => {
    const tooSmall = trainLogisticLocalMlModel(buildSyntheticDataset(25));
    assert.equal(tooSmall.ok, false);

    const ds = buildSyntheticDataset(100);
    const trained = trainLogisticLocalMlModel(ds, { blendWeight: 0.25 });
    assert.equal(trained.ok, true, trained.error);
    assert.ok(trained.artifact);
    assert.ok(trained.summary);
    assert.equal(trained.artifact.kind, "logistic_v1");
    assert.equal(trained.artifact.train_samples, 75);
    assert.equal(trained.artifact.val_samples, 25);
    assert.ok(trained.artifact.val_accuracy >= 0.75, `Expected OOS accuracy >= 0.75, got ${trained.artifact.val_accuracy}`);
    assert.ok(trained.artifact.val_brier < 0.18, `Expected calibrated OOS Brier < 0.18, got ${trained.artifact.val_brier}`);
    assert.equal(trained.summary.maturity_warning, true, "< 200 rounds sets maturity warning");
    assert.equal(trained.summary.top_features.length, 5);

    const pBull = predictLocalMlProbYes(trained.artifact, ds.find((r) => r.outcome_yes === 1)!.features);
    const pBear = predictLocalMlProbYes(trained.artifact, ds.find((r) => r.outcome_yes === 0)!.features);
    assert.ok(pBull !== null && pBull > 0.65);
    assert.ok(pBear !== null && pBear < 0.35);
  });

  it("excludes imputed one-sided snapshots from training by default and encodes one-sided spread bound instead of 0 (H1)", () => {
    resetInMemoryDbForTest();
    // Recording a decided one-sided snapshot stores real bound width (100 - 91 = 9) in features[3], not 0
    const recorded = recordMlDatasetSnapshot({
      ticker: "KXBTC15M-26NOV30-H1",
      series_ticker: "KXBTC15M",
      round_id: "KXBTC15M-26NOV30-H1",
      phase_bucket: "late",
      captured_at: "2026-11-30T16:44:50.000Z",
      close_time: "2026-11-30T16:45:00.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_400,
      features: Array.from({ length: 14 }, (_, i) => (i === 1 ? 0.16 : 0)),
      model_probs: {
        ensemble: 0.94,
        gbm_classic: 0.94,
        parkinson_drift: 0.94,
        student_t_jumps: 0.94,
        mean_reversion_ou: 0.94,
      },
      quotes: { yes_bid: 91, yes_ask: null, no_bid: null, no_ask: 9 },
      seconds_left: 10,
      quote_source: "orderbook",
    });
    assert.equal(recorded.record.price_valid, true);
    assert.equal(recorded.record.book_state, "one_sided");
    assert.equal(recorded.record.quotes_imputed, true);
    assert.equal(recorded.record.features[3], 9, "one-sided spread feature must encode 100 - bid, not 0");

    // Trainer excludes imputed-only rounds by default, but falls back to an earlier executable snapshot in the same round
    const ds = buildSyntheticDataset(40);
    const imputedExtra = ds.map((r, idx) => ({
      ...r,
      id: 10_000 + idx,
      captured_at: new Date(Date.parse(r.captured_at) + 5_000).toISOString(),
      seconds_left: Math.max(1, (r.seconds_left ?? 30) - 5),
      yes_bid: 92,
      yes_ask: null,
      no_bid: null,
      no_ask: 8,
      yes_mid_prob: 0.96,
      book_state: "one_sided" as const,
      quotes_imputed: true,
      imputation_source: "one_sided_book_bound" as const,
    }));
    // All 40 rounds still train using the earlier two-sided executable snapshots instead of the later imputed ticks
    const execSelected = selectLatestValidLateSnapshotPerRound([...ds, ...imputedExtra], { excludeImputed: true });
    assert.equal(execSelected.length, 40);
    assert.ok(execSelected.every((r) => r.quotes_imputed !== true && r.book_state !== "one_sided"));

    // A dataset consisting ONLY of imputed snapshots refuses default executable training, and trains when opted in
    const imputedOnlyDefault = trainLogisticLocalMlModel(imputedExtra, { minSamples: 30 });
    assert.equal(imputedOnlyDefault.ok, false);
    const imputedOnlyOptIn = trainLogisticLocalMlModel(imputedExtra, { minSamples: 30, includeImputed: true });
    assert.equal(imputedOnlyOptIn.ok, true, imputedOnlyOptIn.error);
  });

  it("validates and evaluates gbdt_v1 trees while rejecting cyclic, polluted, or oversized JSON artifacts", () => {
    const validGbdt: LocalMlModelArtifact = {
      id: "colab_gbdt_test",
      version: "colab-lgb-240r",
      kind: "gbdt_v1",
      source: "colab",
      trained_at: new Date().toISOString(),
      feature_names: [...ML_FEATURE_NAMES],
      blend_weight: 0.22,
      train_samples: 180,
      val_samples: 60,
      val_brier: 0.165,
      baseline_brier: 0.198,
      val_accuracy: 0.78,
      val_logloss: 0.49,
      base_score: 0.0,
      learning_rate: 1.0,
      trees: [
        {
          nodes: [
            { f: 0, t: 0.0, l: 1, r: 2, v: 0 },
            { f: -1, t: 0, l: -1, r: -1, v: -1.1 },
            { f: -1, t: 0, l: -1, r: -1, v: 1.2 },
          ],
        },
      ],
    };

    const okRes = validateLocalMlModelArtifact(validGbdt);
    assert.equal(okRes.ok, true, okRes.error);
    const pPos = predictLocalMlProbYes(okRes.artifact!, [1.5, 8, 0.6, 2, 0.2, 0, 0, 0, 0.1, 0, 0, 0, 0, 0]);
    const pNeg = predictLocalMlProbYes(okRes.artifact!, [-1.5, 8, 0.4, 2, -0.2, 0, 0, 0, 0.1, 0, 0, 0, 0, 0]);
    assert.ok(pPos !== null && pPos > 0.7);
    assert.ok(pNeg !== null && pNeg < 0.3);

    // Reject cyclic / backward node pointer
    const cyclic = structuredClone(validGbdt);
    cyclic.trees![0].nodes[0].l = 0;
    assert.equal(validateLocalMlModelArtifact(cyclic).ok, false);

    // Reject prototype pollution key
    const polluted = JSON.parse('{"__proto__":{"polluted":true},"kind":"logistic_v1"}');
    assert.equal(validateLocalMlModelArtifact(polluted).ok, false);

    // Reject misaligned feature_names
    const misaligned = structuredClone(validGbdt);
    (misaligned.feature_names as string[])[0] = "evil_feature";
    assert.equal(validateLocalMlModelArtifact(misaligned).ok, false);

    // Reject oversized artifact
    assert.equal(validateLocalMlModelArtifact(JSON.stringify(validGbdt), 120).ok, false);
  });

  it("blends consensus only when opted-in and enforces +EV filter without ever blocking Endgame 1:30", () => {
    const offRes = blendLocalMlIntoConsensus({
      baseFairProbYes: 0.64,
      baseEnsemble: 0.64,
      mlProbYes: 0.30,
      mlEnabled: false,
      blendWeight: 0.25,
    });
    assert.equal(offRes.blendApplied, false);
    assert.equal(offRes.blendedFairProbYes, 0.64);

    const onRes = blendLocalMlIntoConsensus({
      baseFairProbYes: 0.64,
      baseEnsemble: 0.64,
      mlProbYes: 0.80,
      mlEnabled: true,
      blendWeight: 0.25,
    });
    assert.equal(onRes.blendApplied, true);
    assert.equal(onRes.blendedFairProbYes, 0.68);

    const blocked = evaluateLocalMlEvFilter({
      side: "yes",
      mlProbYes: 0.44,
      askCents: 55,
      feeCents: 1.7,
      mlEnabled: true,
      isEndgameHarvest: false,
    });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.reason && blocked.reason.includes("Filtro ML Local"));

    // Endgame 1:30 must NEVER be blocked by ML filter
    const endgameSafe = evaluateLocalMlEvFilter({
      side: "yes",
      mlProbYes: 0.44,
      askCents: 91,
      feeCents: 0.5,
      mlEnabled: true,
      isEndgameHarvest: true,
    });
    assert.equal(endgameSafe.allowed, true);
  });

  it("exports formula-safe CSV and valid nbformat 4 Google Colab notebook", () => {
    const ds = buildSyntheticDataset(2);
    ds[0].bot_decision = "=CMD|'/C calc'!A0";
    const csv = formatMlDatasetCsv(ds);
    assert.ok(csv.includes("strike_dist_atr,minutes_left,yes_mid_prob"));
    assert.ok(csv.includes("seconds_left,spot_strike_distance,target_price"));
    assert.ok(csv.includes("no_ask,yes_ask_implied_prob,no_ask_implied_prob"));
    assert.ok(csv.includes("last_price_cents,book_state,quotes_imputed,imputation_source"));
    assert.ok(csv.includes("'=CMD"), "CSV must neutralize spreadsheet formula injection");

    const nbRaw = buildColabNotebookJson();
    const nb = JSON.parse(nbRaw);
    assert.equal(nb.nbformat, 4);
    assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 4);
    assert.ok(nbRaw.includes("gbdt_v1") && nbRaw.includes("kalshi_local_ml_model.json"));
    assert.ok(!nbRaw.includes('"-q"') && !nbRaw.includes('"-1,"'), "Colab notebook must never quote flags or negative integers");
    assert.ok(nbRaw.includes("%pip install --quiet") && nbRaw.includes("LEAF_IDX = -1") && nbRaw.includes("labels=[0, 1]"));
  });
});

describe("Free Local ML Engine — HTTP RBAC & Multi-User Isolation", () => {
  let server: Server;
  let baseUrl = "";
  let adminCookie = "";
  let traderCookie = "";
  let traderId = 0;

  before(async () => {
    resetInMemoryDbForTest();
    initDb();
    const { adminUser, adminPass } = getAdminCredentials();
    const trader = createUser("trader-ml@example.com", "TraderPass123!", "user", "pro", 30);
    assert.ok(trader);
    traderId = trader.id;

    // Seed 60 deduplicated labeled 15m rounds into the ML dataset store
    const ds = buildSyntheticDataset(60);
    for (const r of ds) {
      const ins = recordMlDatasetSnapshot({
        ticker: r.ticker,
        series_ticker: r.series_ticker,
        round_id: r.round_id,
        phase_bucket: r.phase_bucket,
        close_time: r.close_time,
        seconds_left: r.seconds_left,
        target_price: r.target_price,
        yes_is_above: r.yes_is_above,
        spot_price: r.spot_price,
        features: r.features,
        model_probs: r.model_probs,
        bot_decision: r.bot_decision,
        captured_at: r.captured_at,
        quotes: {
          yes_bid: r.yes_bid ?? null,
          yes_ask: r.yes_ask ?? null,
          no_bid: r.no_bid ?? null,
          no_ask: r.no_ask ?? null,
        },
      });
      assert.equal(ins.inserted, true);
      // Verify deduplication for same (ticker, phase_bucket)
      const dup = recordMlDatasetSnapshot({
        ticker: r.ticker,
        series_ticker: r.series_ticker,
        round_id: r.round_id,
        phase_bucket: r.phase_bucket,
        close_time: r.close_time,
        seconds_left: r.seconds_left,
        target_price: r.target_price,
        yes_is_above: r.yes_is_above,
        spot_price: r.spot_price,
        features: r.features,
        model_probs: r.model_probs,
        bot_decision: r.bot_decision,
        captured_at: r.captured_at,
        quotes: {
          yes_bid: r.yes_bid ?? null,
          yes_ask: r.yes_ask ?? null,
          no_bid: r.no_bid ?? null,
          no_ask: r.no_ask ?? null,
        },
      });
      assert.equal(dup.inserted, false);
      resolveMlDatasetOutcome(r.ticker, r.outcome_yes!, "kalshi_settlement");
    }

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    adminCookie = await loginAs(baseUrl, adminUser, adminPass);
    traderCookie = await loginAs(baseUrl, "trader-ml@example.com", "TraderPass123!");
  });

  after(async () => {
    setGlobalMlModel(null);
    clearMlDataset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("enforces strict admin RBAC on train, upload, disable, csv, and colab endpoints", async () => {
    const rTrain = await fetch(`${baseUrl}/api/admin/ml/train`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ blend_weight: 0.2 }),
    });
    assert.equal(rTrain.status, 403);

    const rUpload = await fetch(`${baseUrl}/api/admin/ml/upload`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: {} }),
    });
    assert.equal(rUpload.status, 403);

    const rCsv = await fetch(`${baseUrl}/api/admin/ml/dataset.csv`, {
      headers: { Cookie: traderCookie, Accept: "application/json" },
    });
    assert.equal(rCsv.status, 403);

    const rNb = await fetch(`${baseUrl}/api/admin/ml/colab.ipynb`, {
      headers: { Cookie: traderCookie, Accept: "application/json" },
    });
    assert.equal(rNb.status, 403);
  });

  it("lets Admin train in 1 click, export CSV/Colab, upload GBDT, and isolates per-user ml_model_enabled", async () => {
    // 1. Admin trains global model in 1 click
    const rTrain = await fetch(`${baseUrl}/api/admin/ml/train`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ blend_weight: 0.25 }),
    });
    assert.equal(rTrain.status, 200);
    const jTrain = (await rTrain.json()) as any;
    assert.equal(jTrain.ok, true);
    assert.equal(jTrain.model.kind, "logistic_v1");
    assert.equal(jTrain.stats.labeled_snapshots, 60);
    assert.ok(getGlobalMlModel() !== null);

    // 2. Trader sees published summary and activates ML ONLY for their own bot
    const rStatusTrader = await fetch(`${baseUrl}/api/ml/status`, {
      headers: { Cookie: traderCookie },
    });
    assert.equal(rStatusTrader.status, 200);
    const jStatus = (await rStatusTrader.json()) as any;
    assert.equal(jStatus.is_admin, false);
    assert.equal(jStatus.user_enabled, false);
    assert.equal(jStatus.model.kind, "logistic_v1");

    const rToggle = await fetch(`${baseUrl}/api/ml/user-toggle`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: 1 }),
    });
    assert.equal(rToggle.status, 200);
    assert.equal(Number(getConfig(traderId).ml_model_enabled), 1);
    assert.equal(Number(getConfig(1).ml_model_enabled ?? 0), 0, "Admin's bot config must remain isolated");

    // 3. Admin downloads CSV & Colab notebook
    const rCsv = await fetch(`${baseUrl}/api/admin/ml/dataset.csv`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(rCsv.status, 200);
    const csvText = await rCsv.text();
    assert.ok(csvText.split("\n").length >= 61);

    const rNb = await fetch(`${baseUrl}/api/admin/ml/colab.ipynb`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(rNb.status, 200);
    const nbParsed = JSON.parse(await rNb.text());
    assert.equal(nbParsed.nbformat, 4);

    // 4. Admin disables model while preserving dataset
    const rDisable = await fetch(`${baseUrl}/api/admin/ml/disable`, {
      method: "POST",
      headers: { Cookie: adminCookie },
    });
    assert.equal(rDisable.status, 200);
    assert.equal(getGlobalMlModel(), null);
    assert.equal(getMlDatasetRecords().length, 60);
    assert.equal(getMlDatasetStats().labeled_snapshots, 60);
  });

  it("blocks CSV export and returns an hourly invalid-price counter when the quality gate fails", async () => {
    recordMlDatasetSnapshot({
      ticker: "KXBTC15M-LEGACY-INVALID",
      series_ticker: "KXBTC15M",
      phase_bucket: "early",
      close_time: "2026-11-30T12:15:00.000Z",
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_100,
      features: Array.from({ length: 14 }, () => 0),
      model_probs: {
        ensemble: 0.5,
        gbm_classic: 0.5,
        parkinson_drift: 0.5,
        student_t_jumps: 0.5,
        mean_reversion_ou: 0.5,
      },
      captured_at: "2026-11-30T12:00:00.000Z",
    });

    const qualityRes = await fetch(`${baseUrl}/api/admin/ml/dataset/quality`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(qualityRes.status, 200);
    const qualityJson = (await qualityRes.json()) as any;
    assert.equal(qualityJson.ok, false);
    assert.equal(qualityJson.pass, false);
    assert.equal(qualityJson.quality.invalid_prices, 1);
    assert.equal(Object.values(qualityJson.quality.invalid_prices_by_hour).some((hour: any) => hour.invalid_pct > 5), true);

    const csvRes = await fetch(`${baseUrl}/api/admin/ml/dataset.csv`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(csvRes.status, 422);
    const csvJson = (await csvRes.json()) as any;
    assert.match(csvJson.error, /calidad/);
  });
});
