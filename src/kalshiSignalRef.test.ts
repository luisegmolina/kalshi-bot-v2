import test from "node:test";
import assert from "node:assert/strict";
import {
  buildKalshiReferenceSnapshot,
  classify15mWindowPhase,
  evaluateKalshiTruthGate,
} from "./kalshiSignalRef.js";
import type { LiveTick1s } from "./brtiStream.js";

test("classify15mWindowPhase classifies all 15m round phases accurately", () => {
  assert.deepEqual(classify15mWindowPhase(0, true), { phase: "EXPIRED", rolloverPending: true });
  assert.deepEqual(classify15mWindowPhase(500, false), { phase: "EXPIRED", rolloverPending: true });
  assert.deepEqual(classify15mWindowPhase(890, true), { phase: "ROLLOVER_LOCK", rolloverPending: true });
  assert.deepEqual(classify15mWindowPhase(820, true), { phase: "OPEN_NOISE", rolloverPending: false });
  assert.deepEqual(classify15mWindowPhase(450, true), { phase: "CORE_MID", rolloverPending: false });
  assert.deepEqual(classify15mWindowPhase(100, true), { phase: "PRE_SETTLEMENT", rolloverPending: false });
  assert.deepEqual(classify15mWindowPhase(45, true), { phase: "TWAP_60S_LOCK", rolloverPending: false });
});

test("buildKalshiReferenceSnapshot computes unified signed distance and leading side", () => {
  const nowMs = 1_760_000_000_000;
  const closeIso = new Date(nowMs + 420_000).toISOString();

  const refAbove = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-TEST",
    syncedNowMs: nowMs,
    closeTimeIso: closeIso,
    targetPrice: 100_000,
    yesIsAbove: true,
    fallbackSpotPrice: 100_120,
    fallbackSpotSource: "brti_rest",
    fallbackSpotAgeMs: 200,
    atrPct: 0.1,
    book: { yesBid: 58, yesAsk: 60, noBid: 40, noAsk: 42 },
    isSyntheticOverride: true,
  });

  assert.equal(refAbove.window_phase, "CORE_MID");
  assert.equal(refAbove.leading_side, "yes");
  assert.equal(refAbove.signed_dist_usd, 120);
  assert.equal(refAbove.abs_dist_pct, 0.12);
  assert.equal(refAbove.book_two_sided, true);
  assert.equal(refAbove.round_close_sec! - refAbove.round_start_sec!, 900);

  // Inverted contract (yesIsAbove = false) flips sign cleanly
  const refBelow = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-TEST",
    syncedNowMs: nowMs,
    closeTimeIso: closeIso,
    targetPrice: 100_000,
    yesIsAbove: false,
    fallbackSpotPrice: 100_120,
    fallbackSpotSource: "brti_rest",
    fallbackSpotAgeMs: 200,
    atrPct: 0.1,
    book: { yesBid: 40, yesAsk: 42, noBid: 58, noAsk: 60 },
    isSyntheticOverride: true,
  });
  assert.equal(refBelow.leading_side, "no");
  assert.equal(refBelow.signed_dist_usd, -120);

  // Exact tie at target reports "flat"
  const refFlat = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-TEST",
    syncedNowMs: nowMs,
    closeTimeIso: closeIso,
    targetPrice: 100_000,
    yesIsAbove: true,
    fallbackSpotPrice: 100_000,
    fallbackSpotSource: "brti_rest",
    fallbackSpotAgeMs: 200,
    atrPct: 0.1,
    book: { yesBid: 49, yesAsk: 51, noBid: 49, noAsk: 51 },
    isSyntheticOverride: true,
  });
  assert.equal(refFlat.leading_side, "flat");
});

test("evaluateKalshiTruthGate vetoes chop around Kalshi target and TWAP 60s near strike", () => {
  const nowSec = 1_760_000_600;
  const nowMs = nowSec * 1000;
  const target = 100_000;

  // Build oscillating 1s BRTI series crossing target 4 times inside noise band
  const chopTicks: LiveTick1s[] = [];
  for (let i = 90; i >= 0; i--) {
    const wave = Math.sin(i / 6) * 20; // oscillates +/-$20 around $100k target (within 0.35x ATR = $35)
    chopTicks.push({ time: nowSec - i, value: Number((target + wave).toFixed(2)) });
  }

  const chopRef = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-CHOP",
    syncedNowMs: nowMs,
    closeTimeIso: new Date(nowMs + 360_000).toISOString(),
    targetPrice: target,
    yesIsAbove: true,
    fallbackSpotPrice: target + 5,
    fallbackSpotSource: "brti_ws",
    fallbackSpotAgeMs: 100,
    atrPct: 0.1,
    book: { yesBid: 50, yesAsk: 52, noBid: 48, noAsk: 50 },
    isSyntheticOverride: true,
    ticksOverride: chopTicks,
  });

  assert.equal(chopRef.chop_zone, true, "Oscillating BRTI around target must flag chop_zone");
  assert.ok(chopRef.target_crossings_3m >= 2, `Expected >=2 target crossings, got ${chopRef.target_crossings_3m}`);

  const chopGate = evaluateKalshiTruthGate({
    ref: chopRef,
    proposedSide: "yes",
    isEndgame: false,
  });
  assert.equal(chopGate.allowed, false);
  assert.equal(chopGate.vetoCode, "CHOP_AROUND_TARGET");

  // TWAP 60s lock near strike blocks non-endgame and fragile entries
  const twapRef = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-TWAP",
    syncedNowMs: nowMs,
    closeTimeIso: new Date(nowMs + 40_000).toISOString(),
    targetPrice: target,
    yesIsAbove: true,
    fallbackSpotPrice: target + 40,
    fallbackSpotSource: "brti_ws",
    fallbackSpotAgeMs: 100,
    atrPct: 0.1,
    book: { yesBid: 64, yesAsk: 66, noBid: 34, noAsk: 36 },
    isSyntheticOverride: true,
    ticksOverride: chopTicks,
  });
  assert.equal(twapRef.window_phase, "TWAP_60S_LOCK");
  const twapGate = evaluateKalshiTruthGate({
    ref: twapRef,
    proposedSide: "yes",
    isEndgame: false,
  });
  assert.equal(twapGate.allowed, false);
  assert.equal(twapGate.vetoCode, "TWAP_60S_LOCK");
});

test("evaluateKalshiTruthGate vetoes adverse BRTI 15s/30s burst even on clean trend candles", () => {
  const nowSec = 1_760_000_600;
  const nowMs = nowSec * 1000;
  const target = 100_000;

  // Price was +$260 above target 30s ago, now plunging sharply -$180 in 30s (still above target)
  const dumpTicks: LiveTick1s[] = [];
  for (let i = 60; i >= 0; i--) {
    const px = i > 30 ? 100_260 : 100_260 - ((30 - i) / 30) * 180;
    dumpTicks.push({ time: nowSec - i, value: Number(px.toFixed(2)) });
  }

  const ref = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-DUMP",
    syncedNowMs: nowMs,
    closeTimeIso: new Date(nowMs + 360_000).toISOString(),
    targetPrice: target,
    yesIsAbove: true,
    fallbackSpotPrice: 100_080,
    fallbackSpotSource: "brti_ws",
    fallbackSpotAgeMs: 100,
    atrPct: 0.1,
    book: { yesBid: 56, yesAsk: 58, noBid: 42, noAsk: 44 },
    isSyntheticOverride: true,
    ticksOverride: dumpTicks,
  });

  const gate = evaluateKalshiTruthGate({
    ref,
    proposedSide: "yes",
    isEndgame: false,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.vetoCode, "ADVERSE_BRTI_IMPULSE");
});

test("evaluateKalshiTruthGate allows calm one-way drift above target with zero crossings instead of false chop_zone", () => {
  const nowSec = 1_760_000_600;
  const nowMs = nowSec * 1000;
  const target = 100_000;

  // Steady calm upward drift staying cleanly above target ($100,012 -> $100,024, 0 crossings)
  const driftTicks: LiveTick1s[] = [];
  for (let i = 60; i >= 0; i--) {
    const px = target + 12 + ((60 - i) / 60) * 12;
    driftTicks.push({ time: nowSec - i, value: Number(px.toFixed(2)) });
  }

  const ref = buildKalshiReferenceSnapshot({
    series: "KXBTC15M",
    ticker: "KXBTC15M-DRIFT",
    syncedNowMs: nowMs,
    closeTimeIso: new Date(nowMs + 500_000).toISOString(),
    targetPrice: target,
    yesIsAbove: true,
    fallbackSpotPrice: 100_024,
    fallbackSpotSource: "brti_ws",
    fallbackSpotAgeMs: 100,
    atrPct: 0.1,
    book: { yesBid: 54, yesAsk: 55, noBid: 45, noAsk: 46 },
    isSyntheticOverride: true,
    ticksOverride: driftTicks,
  });

  assert.equal(ref.target_crossings_3m, 0);
  assert.equal(ref.chop_zone, false, "Calm one-way drift with 0 crossings must NOT false-trigger chop_zone");
  const gate = evaluateKalshiTruthGate({
    ref,
    proposedSide: "yes",
    isEndgame: false,
  });
  assert.equal(gate.allowed, true);
});

