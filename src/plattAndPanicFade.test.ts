import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  PLATT_PREREGISTERED_GATE,
  bucketEdgeLabel,
  bucketPriceLabel,
  bucketTimeRemainingLabel,
  buildPlattOutOfSampleReport,
  classifySampleAdequacy,
  computeBootstrapCi95PfAndEvGap,
  computeWilsonCi95Pct,
  evaluateGateDecision,
  extractAutonomousCalibrationSamples,
  type AutonomousCalibrationSample,
} from "./plattCalibration.js";
import { PanicFadeShadowTracker } from "./panicFadeShadow.js";
import { DEFAULT_CONFIG, getConfig, saveConfig, type TradeRecord } from "./database.js";
import { validateBotConfigInput } from "./configValidation.js";

function makeAutoTradePair(
  idx: number,
  tsIso: string,
  opts: {
    series?: "KXBTC15M" | "KXETH15M";
    priceCents?: number;
    won?: boolean;
    probYes?: number;
    reason?: string;
    mode?: string;
  } = {}
): [TradeRecord, TradeRecord] {
  const series = opts.series ?? (idx % 2 === 0 ? "KXBTC15M" : "KXETH15M");
  const ticker = `${series}-26DEC22-${String(1000 + idx)}`;
  const priceCents = opts.priceCents ?? (idx % 3 === 0 ? 48 : idx % 3 === 1 ? 58 : 38);
  const won = opts.won ?? idx % 5 !== 0;
  const probYes = opts.probYes ?? Math.min(0.92, Math.max(0.15, priceCents / 100 + 0.09));
  const contracts = 5;
  const feeUsd = 0.05;
  const pnlUsd = won ? Number((((100 - priceCents) * contracts) / 100 - feeUsd).toFixed(2)) : Number((-(priceCents * contracts) / 100 - feeUsd).toFixed(2));
  const mode = opts.mode ?? "live";
  const reason = opts.reason ?? `🤖 AUTÓMATA 15M MAKER post_only (8.0m rest.)`;
  const entry: TradeRecord = {
    id: idx * 2 + 1,
    user_id: 1,
    created_at: tsIso,
    mode,
    ticker,
    side: "yes",
    contracts,
    price_cents: priceCents,
    cost_usd: (priceCents * contracts) / 100,
    client_order_id: `cid_e_${idx}`,
    reason,
    status: "filled",
    pnl_usd: 0,
    predicted_prob_yes: probYes,
    fee_usd: feeUsd,
  };
  const closeTs = new Date(Date.parse(tsIso) + 420_000).toISOString();
  const exit: TradeRecord = {
    id: idx * 2 + 2,
    user_id: 1,
    created_at: closeTs,
    mode,
    ticker,
    side: "yes (SETTLE)",
    contracts,
    price_cents: won ? 100 : 0,
    cost_usd: 0,
    client_order_id: `cid_x_${idx}`,
    reason: won ? "SETTLE WIN (GANADA)" : "SETTLE LOSS (PERDIDA)",
    status: "settled",
    pnl_usd: pnlUsd,
    fee_usd: 0,
  };
  return [entry, exit];
}

test("(a) Platt extraction strictly excludes manual/synced/demo trades and splits chronologically 70/30 without leakage", () => {
  const baseMs = Date.parse("2026-12-01T00:00:00Z");
  const trades: TradeRecord[] = [];
  // 200 autonomous LIVE pairs
  for (let i = 0; i < 200; i++) {
    const [e, x] = makeAutoTradePair(i, new Date(baseMs + i * 900_000).toISOString());
    trades.push(e, x);
  }
  // 15 manual / synced Kalshi LIVE pairs that MUST be excluded
  for (let i = 200; i < 215; i++) {
    const [e, x] = makeAutoTradePair(i, new Date(baseMs + i * 900_000).toISOString(), {
      reason: i % 2 === 0 ? "🖐️ [1-CLIC] Compra manual" : "SINCRONIZADO KALSHI fill",
    });
    trades.push(e, x);
  }
  // 5 demo pairs that MUST be excluded
  for (let i = 215; i < 220; i++) {
    const [e, x] = makeAutoTradePair(i, new Date(baseMs + i * 900_000).toISOString(), { mode: "demo" });
    trades.push(e, x);
  }

  // Intentionally shuffle input array to prove chronological sorting prevents leakage
  const shuffled = [...trades].reverse();
  const ext = extractAutonomousCalibrationSamples(shuffled, [], { mode: "live", includeMlBackfillAux: false });

  assert.equal(ext.autonomousSamples.length, 200);
  assert.ok(ext.excludedManualTrades >= 15);
  assert.equal(ext.excludedNonLiveTrades, 10);

  const report = buildPlattOutOfSampleReport(ext, { trainRatio: 0.7, bootstrapIterations: 200 });
  assert.equal(report.method, "platt_2param_only");
  assert.equal(report.sample_summary.train_n, 140);
  assert.equal(report.sample_summary.holdout_n, 60);
  assert.equal(report.sample_summary.chronological_split_ok, true);
  assert.ok(Date.parse(report.sample_summary.train_max_ts!) <= Date.parse(report.sample_summary.holdout_min_ts!));
});

test("(b) Platt Scaling (2 params only), Wilson & bootstrap 95% CIs, 1D marginal buckets, and n<30 / n>=50 labels", () => {
  const baseMs = Date.parse("2026-12-01T00:00:00Z");
  const trades: TradeRecord[] = [];
  for (let i = 0; i < 220; i++) {
    const [e, x] = makeAutoTradePair(i, new Date(baseMs + i * 900_000).toISOString(), {
      priceCents: i % 4 === 0 ? 39 : i % 4 === 1 ? 50 : i % 4 === 2 ? 62 : 70,
      won: i % 3 !== 0,
    });
    trades.push(e, x);
  }
  const ext = extractAutonomousCalibrationSamples(trades, [], { mode: "live" });
  const report = buildPlattOutOfSampleReport(ext, { trainRatio: 0.7, bootstrapIterations: 200 });

  assert.equal(report.status, "ready");
  assert.ok(report.platt !== null);
  assert.equal(report.platt.type, "platt");
  assert.ok(Number.isFinite(report.platt.a) && Number.isFinite(report.platt.b));
  // Ensure NO isotonic field exists in the Platt report
  assert.equal("isotonic" in report, false);

  // Sample adequacy thresholds
  assert.equal(classifySampleAdequacy(0), "INSUFICIENTE");
  assert.equal(classifySampleAdequacy(29), "INSUFICIENTE");
  assert.equal(classifySampleAdequacy(30), "EXPLORATORIA");
  assert.equal(classifySampleAdequacy(49), "EXPLORATORIA");
  assert.equal(classifySampleAdequacy(50), "CONCLUYENTE");

  // 1D marginal buckets present for all 5 requested dimensions
  assert.deepEqual(
    report.marginal_buckets.price.map((b) => b.bucket),
    ["<42¢", "42¢–55¢", "56¢–66¢", ">66¢"]
  );
  assert.deepEqual(
    report.marginal_buckets.edge.map((b) => b.bucket),
    ["<7¢", "7¢–10¢", ">10¢"]
  );
  assert.deepEqual(
    report.marginal_buckets.asset.map((b) => b.bucket),
    ["KXBTC15M", "KXETH15M"]
  );
  assert.deepEqual(
    report.marginal_buckets.execution.map((b) => b.bucket),
    ["Maker", "Taker"]
  );
  assert.deepEqual(
    report.marginal_buckets.time_remaining.map((b) => b.bucket),
    [">10m", "5m–10m", "2m–5m", "<2m"]
  );

  // Bucket helper ranges
  assert.equal(bucketPriceLabel(41), "<42¢");
  assert.equal(bucketPriceLabel(42), "42¢–55¢");
  assert.equal(bucketPriceLabel(55), "42¢–55¢");
  assert.equal(bucketPriceLabel(56), "56¢–66¢");
  assert.equal(bucketPriceLabel(66), "56¢–66¢");
  assert.equal(bucketPriceLabel(67), ">66¢");
  assert.equal(bucketEdgeLabel(6.9), "<7¢");
  assert.equal(bucketEdgeLabel(7), "7¢–10¢");
  assert.equal(bucketEdgeLabel(10.1), ">10¢");
  assert.equal(bucketTimeRemainingLabel(601), ">10m");
  assert.equal(bucketTimeRemainingLabel(300), "5m–10m");
  assert.equal(bucketTimeRemainingLabel(180), "2m–5m");
  assert.equal(bucketTimeRemainingLabel(90), "<2m");

  // Wilson & Bootstrap 95% CIs are ordered & finite
  const wCi = computeWilsonCi95Pct(35, 50);
  assert.ok(wCi.low > 0 && wCi.low < 70 && wCi.high > 70 && wCi.high < 100);
  const boot = computeBootstrapCi95PfAndEvGap(
    Array.from({ length: 40 }, (_, i) => ({
      pnlUsd: i % 3 === 0 ? -2 : 2.5,
      evEstCents: 6,
      evRealCents: i % 3 === 0 ? -40 : 50,
    })),
    { iterations: 200, seed: 42 }
  );
  assert.ok(boot.pfCi95 && boot.pfCi95.low <= boot.pfCi95.high);
  assert.ok(boot.evGapCi95.low <= boot.evGapCi95.high);
});

test("(c) Panic-Fade Shadow fills ONLY on real trade-through (never on touch) and logs +5s/+30s/+60s markouts", () => {
  const tracker = new PanicFadeShadowTracker(50);
  const cfg = {
    enabled: true,
    panic_threshold_cents: 4,
    panic_window_sec: 30,
    panic_min_time_remaining_sec: 180,
    cooldown_markets_after_loss: 3,
    timeout_sec: 20,
  };
  const t0 = 1_766_400_000_000;
  // Initial calm quote (YES mid 55¢)
  tracker.onTick(
    {
      ticker: "KXBTC15M-TEST-1",
      seriesTicker: "KXBTC15M",
      tsMs: t0,
      yesBid: 54,
      yesAsk: 56,
      noBid: 44,
      noAsk: 46,
      timeRemainingSec: 420,
      spotPrice: 90000,
      targetPrice: 89900,
      yesIsAbove: true,
    },
    cfg
  );
  // Fast shakeout down 6¢ within 10s -> resting Maker limit at YES bid 48¢
  const sigRes = tracker.onTick(
    {
      ticker: "KXBTC15M-TEST-1",
      seriesTicker: "KXBTC15M",
      tsMs: t0 + 10_000,
      yesBid: 48,
      yesAsk: 50,
      noBid: 50,
      noAsk: 52,
      timeRemainingSec: 410,
      spotPrice: 89940,
      targetPrice: 89900,
      yesIsAbove: true,
    },
    cfg
  );
  assert.ok(sigRes.createdSignal);
  const sig = sigRes.createdSignal;
  assert.equal(sig.side, "yes");
  assert.equal(sig.limit_price_cents, 48);
  assert.equal(sig.spread_at_signal, 2);
  assert.ok(sig.distance_to_strike_pct !== null && sig.distance_to_strike_pct > 0);
  assert.ok(sig.spot_vel_30s !== null && sig.spot_vel_30s < 0);

  // Touch ONLY (yesAsk === 48 === limit) MUST NOT fill!
  tracker.onTick(
    {
      ticker: "KXBTC15M-TEST-1",
      seriesTicker: "KXBTC15M",
      tsMs: t0 + 14_000,
      yesBid: 47,
      yesAsk: 48,
      noBid: 52,
      noAsk: 53,
      lastYesTradeCents: 48,
      timeRemainingSec: 406,
    },
    cfg
  );
  assert.equal(tracker.getSignals()[0].status, "pending_fill");

  // Trade-through strictly BELOW 48¢ (lastYesTradeCents = 47) MUST fill!
  tracker.onTick(
    {
      ticker: "KXBTC15M-TEST-1",
      seriesTicker: "KXBTC15M",
      tsMs: t0 + 16_000,
      yesBid: 46,
      yesAsk: 48,
      noBid: 52,
      noAsk: 54,
      lastYesTradeCents: 47,
      timeRemainingSec: 404,
    },
    cfg
  );
  const filled = tracker.getSignals()[0];
  assert.equal(filled.status, "filled");
  assert.equal(filled.fill_trigger, "trade_through_last");

  // Markouts at +5s, +30s, +60s post-fill
  tracker.onTick(
    { ticker: "KXBTC15M-TEST-1", seriesTicker: "KXBTC15M", tsMs: t0 + 21_500, yesBid: 49, yesAsk: 51, noBid: 49, noAsk: 51, timeRemainingSec: 398 },
    cfg
  );
  tracker.onTick(
    { ticker: "KXBTC15M-TEST-1", seriesTicker: "KXBTC15M", tsMs: t0 + 47_000, yesBid: 51, yesAsk: 53, noBid: 47, noAsk: 49, timeRemainingSec: 373 },
    cfg
  );
  tracker.onTick(
    { ticker: "KXBTC15M-TEST-1", seriesTicker: "KXBTC15M", tsMs: t0 + 77_000, yesBid: 53, yesAsk: 55, noBid: 45, noAsk: 47, timeRemainingSec: 343 },
    cfg
  );
  const afterMo = tracker.getSignals()[0];
  assert.equal(afterMo.markout_5s_cents, 2); // 50 - 48
  assert.equal(afterMo.markout_30s_cents, 4); // 52 - 48
  assert.equal(afterMo.markout_60s_cents, 6); // 54 - 48

  // Settlement win computes Maker fee and positive net PnL
  tracker.resolveSettlement("KXBTC15M-TEST-1", 1, 3, t0 + 420_000);
  const settled = tracker.getSignals()[0];
  assert.equal(settled.status, "settled");
  assert.ok(settled.fee_cents !== null && settled.fee_cents > 0 && settled.fee_cents < 1);
  assert.ok(settled.net_pnl_cents !== null && settled.net_pnl_cents > 50);
  assert.equal(tracker.getCooldownRemaining("KXBTC15M"), 0);
});

test("(d) Panic-Fade Shadow blocks time_remaining_sec <= 180s and enforces cooldown_markets_after_loss=3", () => {
  const tracker = new PanicFadeShadowTracker(50);
  const cfg = {
    enabled: true,
    panic_threshold_cents: 4,
    panic_window_sec: 30,
    panic_min_time_remaining_sec: 180,
    cooldown_markets_after_loss: 3,
    timeout_sec: 20,
  };
  const t0 = 1_766_500_000_000;

  // Inside <= 180s decay zone -> NO signal even on massive drop
  tracker.onTick({ ticker: "KXETH15M-LATE", seriesTicker: "KXETH15M", tsMs: t0, yesBid: 55, yesAsk: 57, noBid: 43, noAsk: 45, timeRemainingSec: 185 }, cfg);
  const lateRes = tracker.onTick({ ticker: "KXETH15M-LATE", seriesTicker: "KXETH15M", tsMs: t0 + 5_000, yesBid: 45, yesAsk: 47, noBid: 53, noAsk: 55, timeRemainingSec: 180 }, cfg);
  assert.equal(lateRes.createdSignal, null);

  // Trigger a losing shadow trade on MKT-0 to arm 3-market cooldown
  tracker.onTick({ ticker: "KXETH15M-MKT-0", seriesTicker: "KXETH15M", tsMs: t0 + 10_000, yesBid: 55, yesAsk: 57, noBid: 43, noAsk: 45, timeRemainingSec: 500 }, cfg);
  tracker.onTick({ ticker: "KXETH15M-MKT-0", seriesTicker: "KXETH15M", tsMs: t0 + 15_000, yesBid: 49, yesAsk: 51, noBid: 49, noAsk: 51, timeRemainingSec: 495 }, cfg);
  tracker.onTick({ ticker: "KXETH15M-MKT-0", seriesTicker: "KXETH15M", tsMs: t0 + 18_000, yesBid: 47, yesAsk: 48, noBid: 52, noAsk: 53, timeRemainingSec: 492 }, cfg);
  tracker.resolveSettlement("KXETH15M-MKT-0", 0, 3, t0 + 500_000);
  assert.equal(tracker.getCooldownRemaining("KXETH15M"), 3);

  // Next 3 distinct markets MUST be cooled down (0 signals emitted)
  for (let m = 1; m <= 3; m++) {
    const tk = `KXETH15M-MKT-${m}`;
    tracker.onTick({ ticker: tk, seriesTicker: "KXETH15M", tsMs: t0 + 600_000 + m * 100_000, yesBid: 55, yesAsk: 57, noBid: 43, noAsk: 45, timeRemainingSec: 500 }, cfg);
    const r = tracker.onTick({ ticker: tk, seriesTicker: "KXETH15M", tsMs: t0 + 605_000 + m * 100_000, yesBid: 48, yesAsk: 50, noBid: 50, noAsk: 52, timeRemainingSec: 495 }, cfg);
    assert.equal(r.createdSignal, null);
  }
  assert.equal(tracker.getCooldownRemaining("KXETH15M"), 0);

  // 4th market is allowed again
  const tk4 = "KXETH15M-MKT-4";
  tracker.onTick({ ticker: tk4, seriesTicker: "KXETH15M", tsMs: t0 + 1_100_000, yesBid: 55, yesAsk: 57, noBid: 43, noAsk: 45, timeRemainingSec: 500 }, cfg);
  const r4 = tracker.onTick({ ticker: tk4, seriesTicker: "KXETH15M", tsMs: t0 + 1_105_000, yesBid: 48, yesAsk: 50, noBid: 50, noAsk: 52, timeRemainingSec: 495 }, cfg);
  assert.ok(r4.createdSignal !== null);
});

test("(e) Fixed pre-registered gate & default safe flags + UI panel checks", () => {
  assert.equal(PLATT_PREREGISTERED_GATE.max_holdout_ev_gap_cents, 2.0);
  assert.equal(PLATT_PREREGISTERED_GATE.min_holdout_pf, 1.3);
  assert.equal(PLATT_PREREGISTERED_GATE.min_bucket_n, 50);
  assert.equal(PLATT_PREREGISTERED_GATE.require_second_forward_window, true);

  // n < 50 -> EN OBSERVACIÓN
  assert.equal(
    evaluateGateDecision({ n: 49, evGapAbsCents: 1.0, pf: 1.8, forwardAvailable: true, forwardPassed: true }).status,
    "EN OBSERVACIÓN"
  );
  // Holdout passed, missing 2nd forward window -> EN OBSERVACIÓN
  assert.equal(
    evaluateGateDecision({ n: 60, evGapAbsCents: 1.2, pf: 1.45, forwardAvailable: false, forwardPassed: null }).status,
    "EN OBSERVACIÓN"
  );
  // Holdout passed + 2nd forward passed -> APROBADA
  assert.equal(
    evaluateGateDecision({ n: 60, evGapAbsCents: 1.2, pf: 1.45, forwardAvailable: true, forwardPassed: true }).status,
    "APROBADA"
  );
  // Holdout passed + 2nd forward failed -> DESCARTADA
  assert.equal(
    evaluateGateDecision({ n: 60, evGapAbsCents: 1.2, pf: 1.45, forwardAvailable: true, forwardPassed: false }).status,
    "DESCARTADA"
  );
  // Holdout failed (|ΔEV| >= 2.0 or PF < 1.30) with n >= 50 -> DESCARTADA
  assert.equal(
    evaluateGateDecision({ n: 55, evGapAbsCents: 2.3, pf: 1.5, forwardAvailable: true, forwardPassed: true }).status,
    "DESCARTADA"
  );
  assert.equal(
    evaluateGateDecision({ n: 55, evGapAbsCents: 1.1, pf: 1.25, forwardAvailable: true, forwardPassed: true }).status,
    "DESCARTADA"
  );

  // Safe defaults
  assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_shadow_enabled, 1);
  assert.equal(DEFAULT_CONFIG.panic_threshold_cents, 4);
  assert.equal(DEFAULT_CONFIG.panic_window_sec, 30);
  assert.equal(DEFAULT_CONFIG.panic_min_time_remaining_sec, 180);
  assert.equal(DEFAULT_CONFIG.cooldown_markets_after_loss, 3);

  // Config validation bounds
  assert.ok(validateBotConfigInput({ ...DEFAULT_CONFIG, panic_threshold_cents: 0 }));
  assert.ok(validateBotConfigInput({ ...DEFAULT_CONFIG, panic_window_sec: 2 }));
  assert.ok(validateBotConfigInput({ ...DEFAULT_CONFIG, panic_min_time_remaining_sec: 30 }));
  assert.ok(validateBotConfigInput({ ...DEFAULT_CONFIG, cooldown_markets_after_loss: 25 }));
  assert.equal(validateBotConfigInput({ ...DEFAULT_CONFIG }), null);

  // Config persistence roundtrip (restore defaults afterwards)
  const prev = getConfig(1);
  saveConfig({ panic_threshold_cents: 6, cooldown_markets_after_loss: 5, use_calibrated_prob_live: 0, panic_fade_enabled: 0 }, 1);
  const after = getConfig(1);
  assert.equal(after.panic_threshold_cents, 6);
  assert.equal(after.cooldown_markets_after_loss, 5);
  assert.equal(after.use_calibrated_prob_live, 0);
  assert.equal(after.panic_fade_enabled, 0);
  saveConfig({ panic_threshold_cents: prev.panic_threshold_cents ?? 4, cooldown_markets_after_loss: prev.cooldown_markets_after_loss ?? 3 }, 1);

  // UI contains required controls & pre-registered gate text
  const html = fs.readFileSync(path.join(process.cwd(), "templates/index.html"), "utf8");
  for (const id of [
    "plattOosPanel",
    "plattPreregisteredGateBox",
    "panicFadeShadowPanel",
    "cfg_use_calibrated_prob_live",
    "cfg_panic_fade_shadow_enabled",
    "cfg_panic_fade_enabled",
    "cfg_panic_threshold_cents",
    "cfg_panic_window_sec",
    "cfg_panic_min_time_remaining_sec",
    "cfg_cooldown_markets_after_loss",
  ]) {
    assert.ok(html.includes(id), `Missing UI id: ${id}`);
  }
  assert.ok(html.includes("APROBADA solo si |ΔEV| holdout"));
  const _: AutonomousCalibrationSample[] = [];
  assert.equal(_.length, 0);
});
