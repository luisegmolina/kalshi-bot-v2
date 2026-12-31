import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  computeEwmaRealizedSigma1mPct,
  computeImpliedVsRealizedVolSurface,
  evaluateQuantDecisionIntelligence,
  formatPlattQdiTraceLog,
  type QdiCandle,
} from "./quantDecisionIntelligence.js";
import {
  computeHoldToSettlementSummary,
  createHoldToSettlementShadowRecord,
  resolveVirtualSettlementOnShadowRecord,
} from "./holdToSettlementShadow.js";
import { DEFAULT_CONFIG } from "./database.js";
import { PRESETS_CFG } from "./presets.js";

function make30BarActiveThenCalmCandles(base = 100000): QdiCandle[] {
  const out: QdiCandle[] = [];
  let px = base;
  // First 18 bars: realistic normal BTC 1m vol (~0.09%)
  for (let i = 0; i < 18; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = open * (1 + dir * 0.0009);
    out.push({
      open,
      high: Math.max(open, close) * 1.0004,
      low: Math.min(open, close) * 0.9996,
      close,
      volume: 140,
    });
    px = close;
  }
  // Last 12 bars: brief quiet consolidation (~0.015%)
  for (let i = 0; i < 12; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = open * (1 + dir * 0.00015);
    out.push({
      open,
      high: Math.max(open, close) * 1.00008,
      low: Math.min(open, close) * 0.99992,
      close,
      volume: 95,
    });
    px = close;
  }
  return out;
}

function make30BarBullLagDriveCandles(base = 100000): QdiCandle[] {
  const out: QdiCandle[] = [];
  let px = base;
  // 27 normal calm 1m bars (~0.05% step)
  for (let i = 0; i < 27; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = open * (1 + dir * 0.0005);
    out.push({
      open,
      high: Math.max(open, close) * 1.0002,
      low: Math.min(open, close) * 0.9998,
      close,
      volume: 110,
    });
    px = close;
  }
  // Final 3 bars: clean steady bullish spot push (+0.045% each, strong body, no vol burst shock)
  for (let i = 0; i < 3; i++) {
    const open = px;
    const close = open * 1.00045;
    out.push({
      open,
      high: close * 1.00005,
      low: open * 0.99995,
      close,
      volume: 145,
    });
    px = close;
  }
  return out;
}

function make30BarBearLagDriveCandles(base = 100000): QdiCandle[] {
  const out: QdiCandle[] = [];
  let px = base;
  for (let i = 0; i < 27; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = open * (1 + dir * 0.0005);
    out.push({
      open,
      high: Math.max(open, close) * 1.0002,
      low: Math.min(open, close) * 0.9998,
      close,
      volume: 110,
    });
    px = close;
  }
  for (let i = 0; i < 3; i++) {
    const open = px;
    const close = open * 0.99955;
    out.push({
      open,
      high: open * 1.00005,
      low: close * 0.99995,
      close,
      volume: 145,
    });
    px = close;
  }
  return out;
}

test("1. 30-candle RV fix: marketAnalyzer passes 30 candles and 30-bar RV avoids 12-bar truncation collapse", () => {
  const marketAnalyzerTs = fs.readFileSync(path.join(process.cwd(), "src/marketAnalyzer.ts"), "utf8");
  const botEngineTs = fs.readFileSync(path.join(process.cwd(), "src/botEngine.ts"), "utf8");

  assert.doesNotMatch(marketAnalyzerTs, /candles_tail:\s*candles\.slice\(-12\)/);
  assert.match(marketAnalyzerTs, /candles_tail:\s*candles\.slice\(-30\)/);
  assert.match(botEngineTs, /candles_tail\.length > 30/);

  const full30 = make30BarActiveThenCalmCandles(100000);
  const truncated12 = full30.slice(-12);

  const rv30 = computeEwmaRealizedSigma1mPct(full30, 0.08);
  const rv12 = computeEwmaRealizedSigma1mPct(truncated12, 0.08);

  assert.equal(rv30.rvSampleBars, 29, "30 candles should yield 29 return bars");
  assert.equal(rv12.rvSampleBars, 11, "12 candles only yielded 11 return bars");
  assert.ok(
    rv30.ewmaSigma1mPct > rv12.ewmaSigma1mPct,
    `30-bar EWMA RV (${rv30.ewmaSigma1mPct}) should not collapse as harshly as truncated 12-bar RV (${rv12.ewmaSigma1mPct})`
  );
  assert.ok(rv30.slowSigma1mPct > rv12.slowSigma1mPct * 2, "30-bar slow RV preserves prior 18-bar regime");

  const surf30 = computeImpliedVsRealizedVolSurface({
    spotPrice: 100120,
    targetPrice: 100000,
    yesMidProb: 0.62,
    yesIsAbove: true,
    minutesLeft: 8,
    candles: full30,
  });
  const surf12 = computeImpliedVsRealizedVolSurface({
    spotPrice: 100120,
    targetPrice: 100000,
    yesMidProb: 0.62,
    yesIsAbove: true,
    minutesLeft: 8,
    candles: truncated12,
  });
  assert.equal(surf30.rvSampleBars, 29);
  assert.ok(
    (surf30.ivRvRatio ?? 99) < (surf12.ivRvRatio ?? 0),
    `30-bar IV/RV (${surf30.ivRvRatio}) should be materially less inflated than 12-bar (${surf12.ivRvRatio})`
  );
});

test("2. Cheap ITM lagged book (+EV) with +10c+ edge is separated as LAGGED_BOOK_EV and NOT false-positive blocked", () => {
  const candles30 = make30BarBullLagDriveCandles(100000);
  const usMorningMs = Date.parse("2026-12-30T15:30:00Z"); // 09:30 CT
  const eveningMs = Date.parse("2026-12-30T03:00:00Z"); // 21:00 CT

  // Cheap ITM YES @ 58c (bid 56 / ask 58, mid 57c) while spot is +0.14% above strike, fair=72%, edge=+12c (>=10c)
  const resUs = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100140,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    fairSideProb: 0.72,
    edgeCents: 11.0,
    minEdgeCents: 10,
    candles: candles30,
    obiImbalance: 0.2,
    nowMs: usMorningMs,
  });

  assert.equal(resUs.applied, true);
  assert.equal(resUs.ivRv.rvSampleBars, 29);
  assert.ok((resUs.ivRv.ivRvRatio ?? 0) > 2.0, "raw book-inverted IV/RV is >2.0x due to cheap ITM mid");
  assert.ok((resUs.ivRv.edgeInflationFactor ?? 0) >= 1.5, "z_fair / z_book inflation factor detected");
  assert.ok((resUs.ivRv.fairIvRvRatio ?? 99) <= 1.85, "fair-model IV/RV is calm once book lag is stripped");
  assert.equal(resUs.ivRv.highIvClassification, "LAGGED_BOOK_EV");
  assert.equal(resUs.allowed, true, "cheap ITM lagged book with +11c edge must NOT be blocked by qdi_high_iv_gate");
  assert.ok(resUs.requiredMinEdgeCents >= 10, "10c minimum edge floor is never lowered");
  assert.ok(resUs.sizeMultiplier <= 0.85, "sizing stays conservative while calibrating");
  assert.equal(resUs.highIvShadow?.triggered, true);
  assert.equal(resUs.highIvShadow?.classification, "LAGGED_BOOK_EV");
  assert.equal(resUs.highIvShadow?.action, "allowed_lagged_ev");

  // Same cheap ITM lagged-book setup in EVENING with +12.5c edge (covers 10c + 1.5c evening + 0.5c caution)
  const resEvening = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100140,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    fairSideProb: 0.72,
    edgeCents: 12.5,
    minEdgeCents: 10,
    candles: candles30,
    obiImbalance: 0.2,
    nowMs: eveningMs,
  });
  assert.equal(resEvening.ivRv.highIvClassification, "LAGGED_BOOK_EV");
  assert.equal(resEvening.allowed, true);
  assert.equal(resEvening.highIvShadow?.wouldBlockStrict, true);
  assert.equal(resEvening.highIvShadow?.action, "allowed_lagged_ev");

  // Symmetric cheap ITM NO @ 58c (spot -0.14% below strike, bearish drive, fair NO=72%, edge=+11c)
  const resNo = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "no",
    spotPrice: 99860,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 42,
    yesAsk: 44,
    noBid: 56,
    noAsk: 58,
    fairSideProb: 0.72,
    edgeCents: 11.0,
    minEdgeCents: 10,
    candles: make30BarBearLagDriveCandles(100000),
    obiImbalance: -0.2,
    nowMs: usMorningMs,
  });
  assert.equal(resNo.ivRv.highIvClassification, "LAGGED_BOOK_EV");
  assert.equal(resNo.allowed, true);

  const trace = formatPlattQdiTraceLog({
    ticker: "KXBTC15M-TEST",
    side: "yes",
    pRaw: 0.72,
    pUsed: 0.72,
    plattLive: false,
    edgeFinalCents: 11.0,
    qdi: resUs,
  });
  assert.match(trace, /rv=29b/);
  assert.match(trace, /fairIV\/RV=/);
  assert.match(trace, /LAGGED_BOOK_EV/);
});

test("3. Protection preserved: 10c floor never lowered, and flat/fading or expensive 64c+ TRUE_HIGH_IV traps remain BLOCKED", () => {
  const candles30 = make30BarBullLagDriveCandles(100000);
  const usMorningMs = Date.parse("2026-12-30T15:30:00Z");
  const eveningMs = Date.parse("2026-12-30T03:00:00Z");

  // A) Edge below 10c floor (9.5c) is ALWAYS blocked even on cheap ITM lagged book
  const belowFloor = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100140,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    fairSideProb: 0.72,
    edgeCents: 9.5,
    minEdgeCents: 10,
    candles: candles30,
    obiImbalance: 0.2,
    nowMs: usMorningMs,
  });
  assert.equal(belowFloor.allowed, false);

  // B) Cheap ITM 58c WITHOUT spot impulse (flat/choppy 30 bars) in evening stays TRUE_HIGH_IV and is BLOCKED
  const flatCandles30: QdiCandle[] = Array.from({ length: 30 }, (_, i) => ({
    open: 100000 + (i % 2 === 0 ? 0 : 15),
    high: 100035,
    low: 99985,
    close: 100000 + (i % 2 === 0 ? 15 : 0),
    volume: 100,
  }));
  const noImpulseTrap = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100140,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    fairSideProb: 0.72,
    edgeCents: 12.0,
    minEdgeCents: 10,
    candles: flatCandles30,
    obiImbalance: 0.0,
    nowMs: eveningMs,
  });
  assert.equal(noImpulseTrap.ivRv.highIvClassification, "TRUE_HIGH_IV");
  assert.equal(noImpulseTrap.allowed, false);
  assert.equal(noImpulseTrap.highIvShadow?.action, "blocked");

  // C) Expensive 65c evening trap stays TRUE_HIGH_IV and BLOCKED even with 30 bars
  const expensiveTrap = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100250,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9.0,
    yesBid: 63,
    yesAsk: 65,
    fairSideProb: 0.77,
    edgeCents: 11.0,
    minEdgeCents: 10,
    candles: candles30,
    obiImbalance: 0.1,
    nowMs: eveningMs,
  });
  assert.equal(expensiveTrap.ivRv.highIvClassification, "TRUE_HIGH_IV");
  assert.equal(expensiveTrap.allowed, false);
  assert.equal(expensiveTrap.highIvShadow?.action, "blocked");
});

test("4. QDI High-IV shadow telemetry records 30-bar ivRvRatio, edge, and settled outcome without polluting trade A/B metrics", () => {
  let recAllowed = createHoldToSettlementShadowRecord({
    recordKind: "qdi_high_iv_shadow",
    mode: "live",
    ticker: "KXBTC15M-26DEC310400-00",
    side: "yes",
    entryPriceCents: 58,
    contracts: 3,
    entryExecType: "maker",
    ivRvRatio: 3.8,
    fairIvRvRatio: 1.42,
    rvSampleBars: 29,
    edgeCents: 11.5,
    qdiHighIvClass: "LAGGED_BOOK_EV",
    qdiHighIvAction: "allowed_lagged_ev",
    pRaw: 0.72,
    pUsed: 0.72,
    orderId: "qdi-hiv-KXBTC15M-26DEC310400-00-yes-LAGGED_BOOK_EV-allowed_lagged_ev",
  });
  let recBlocked = createHoldToSettlementShadowRecord({
    recordKind: "qdi_high_iv_shadow",
    mode: "live",
    ticker: "KXBTC15M-26DEC310415-15",
    side: "yes",
    entryPriceCents: 65,
    contracts: 3,
    entryExecType: "taker",
    ivRvRatio: 2.9,
    fairIvRvRatio: 2.25,
    rvSampleBars: 29,
    edgeCents: 10.2,
    qdiHighIvClass: "TRUE_HIGH_IV",
    qdiHighIvAction: "blocked",
    pRaw: 0.77,
    pUsed: 0.77,
    orderId: "qdi-hiv-KXBTC15M-26DEC310415-15-yes-TRUE_HIGH_IV-blocked",
  });

  recAllowed = resolveVirtualSettlementOnShadowRecord(recAllowed, 1, { resolutionSource: "kalshi_settlement" });
  recBlocked = resolveVirtualSettlementOnShadowRecord(recBlocked, 0, { resolutionSource: "kalshi_settlement" });

  const summary = computeHoldToSettlementSummary([recAllowed, recBlocked], { mode: "live" });
  assert.equal(summary.total_tracked_trades, 0, "qdi_high_iv_shadow must not pollute trade A/B counts");
  assert.equal(summary.n, 0);

  const hiv = summary.qdi_high_iv_shadow!;
  assert.equal(hiv.total_records, 2);
  assert.equal(hiv.settled_records, 2);
  assert.equal(hiv.lagged_book_ev_allowed.settled, 1);
  assert.equal(hiv.lagged_book_ev_allowed.wins, 1);
  assert.equal(hiv.lagged_book_ev_allowed.win_rate_pct, 100);
  assert.equal(hiv.lagged_book_ev_allowed.avg_rv_sample_bars, 29);
  assert.equal(hiv.lagged_book_ev_allowed.avg_edge_cents, 11.5);
  assert.ok(hiv.lagged_book_ev_allowed.virtual_pnl_usd > 0);

  assert.equal(hiv.true_high_iv_blocked.settled, 1);
  assert.equal(hiv.true_high_iv_blocked.losses, 1);
  assert.equal(hiv.true_high_iv_blocked.win_rate_pct, 0);
  assert.equal(hiv.true_high_iv_blocked.avg_rv_sample_bars, 29);
  assert.ok(hiv.true_high_iv_blocked.virtual_pnl_usd < 0);

  // Guardrails still intact
  assert.equal(PRESETS_CFG.automata_15m.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);
});
