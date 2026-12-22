import test from "node:test";
import assert from "node:assert/strict";
import {
  createEmptyFunnelCounters,
  formatFunnelSummaryEs,
  recordFunnelStep,
} from "./automatonFunnel.js";
import { evaluateFreshEntryPrice, formatSignedCents } from "./executionOptimizer.js";
import {
  evaluateUnifiedOrderPriceFloor,
  resolveSeriesExecutionDifferentiator,
} from "./sprint2Engines.js";
import { computeSmartMakerEdgeCreditCents } from "./quantBoosters.js";
import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";

interface ReplaySnapshot {
  series: "KXBTC15M" | "KXETH15M";
  minutesLeft: number;
  inChopOrStuckStrike: boolean;
  bidCents: number;
  askCents: number;
  fairSideProb: number;
  expectedWinOutcome: 0 | 1;
}

/**
 * Generates a realistic 48h deterministic sample of 384 KXBTC15M / KXETH15M
 * 15-minute round scans (192 rounds × 2 series) spanning:
 *   - late/gamma-lock scans
 *   - chop/stuck-strike scans
 *   - 21¢–41¢ underdog traps (must ALWAYS be rejected)
 *   - 42¢–49¢ Smart Maker post_only setups (previously killed by Taker 50¢ floor!)
 *   - 50¢–66¢ core setups with 2¢–4¢ spreads (previously killed by Taker-fee anti-slippage!)
 *   - 67¢–78¢ overextended asks (must remain capped at 66¢ core ceiling)
 */
function build48hReplayTape(): ReplaySnapshot[] {
  const tape: ReplaySnapshot[] = [];
  for (let r = 0; r < 192; r++) {
    for (const series of ["KXBTC15M", "KXETH15M"] as const) {
      const mod = r % 24;
      if (mod < 4) {
        // Gamma lock / outside window
        tape.push({
          series,
          minutesLeft: 1.8,
          inChopOrStuckStrike: false,
          bidCents: 54,
          askCents: 56,
          fairSideProb: 0.65,
          expectedWinOutcome: 1,
        });
      } else if (mod < 11) {
        // Chop / stuck strike
        tape.push({
          series,
          minutesLeft: 8.5,
          inChopOrStuckStrike: true,
          bidCents: 49,
          askCents: 51,
          fairSideProb: 0.54,
          expectedWinOutcome: r % 2 === 0 ? 1 : 0,
        });
      } else if (mod < 14) {
        // 21¢–41¢ underdog trap (must be blocked by both pipelines)
        tape.push({
          series,
          minutesLeft: 7.2,
          inChopOrStuckStrike: false,
          bidCents: 28,
          askCents: 31,
          fairSideProb: 0.42,
          expectedWinOutcome: 0,
        });
      } else if (mod === 14 || mod === 15) {
        // 67¢–75¢ overextended ask (blocked by 66¢ core ceiling)
        tape.push({
          series,
          minutesLeft: 7.5,
          inChopOrStuckStrike: false,
          bidCents: 69,
          askCents: 72,
          fairSideProb: 0.80,
          expectedWinOutcome: 1,
        });
      } else if (mod === 16) {
        // High-quality 44¢–46¢ Smart Maker post_only setup (spread 3¢)
        tape.push({
          series,
          minutesLeft: 9.0,
          inChopOrStuckStrike: false,
          bidCents: 43,
          askCents: 46,
          fairSideProb: 0.535,
          expectedWinOutcome: r % 5 === 0 ? 0 : 1,
        });
      } else if (mod === 17) {
        // Core 54¢–57¢ setup with 3¢ spread (+7.2¢ Maker edge, ~+4.1¢ Taker edge!)
        tape.push({
          series,
          minutesLeft: 8.0,
          inChopOrStuckStrike: false,
          bidCents: 54,
          askCents: 57,
          fairSideProb: 0.625,
          expectedWinOutcome: r % 4 === 0 ? 0 : 1,
        });
      } else {
        // Normal low-edge Core 50¢–62¢ market noise (edge < 5¢, must be skipped)
        const base = 51 + (mod % 8);
        tape.push({
          series,
          minutesLeft: 7.8,
          inChopOrStuckStrike: false,
          bidCents: base,
          askCents: base + 2,
          fairSideProb: (base + 3) / 100,
          expectedWinOutcome: r % 2 === 0 ? 1 : 0,
        });
      }
    }
  }
  return tape;
}

function runReplay(
  tape: ReplaySnapshot[],
  opts: {
    recognizeSmartMaker: boolean;
    ethStricterEnabled: boolean;
    edgeMinMaker: number;
    edgeMinTaker: number;
    antiSlipMinEdge: number;
  }
) {
  const funnel = createEmptyFunnelCounters();
  let simulatedNetPnlCents = 0;
  let totalEdgeCents = 0;
  let underdogLeaks = 0;

  for (const snap of tape) {
    recordFunnelStep(funnel, snap.series, "scan");
    // 1. Time window / Gamma lock
    if (snap.minutesLeft < 2.8 || snap.minutesLeft > 13.85) continue;
    recordFunnelStep(funnel, snap.series, "time_gamma");

    // 2. Chop / stuck strike
    if (snap.inChopOrStuckStrike) continue;
    recordFunnelStep(funnel, snap.series, "chop_strike");

    const spread = snap.askCents - snap.bidCents;
    const isMakerPlanned = opts.recognizeSmartMaker && spread >= 1 && spread <= 6 && snap.minutesLeft >= 2.6;
    const makerPx = spread >= 2 ? Math.min(snap.askCents - 1, snap.bidCents + 1) : snap.bidCents;
    const evalPx = isMakerPlanned ? makerPx : snap.askCents;

    // 3. Unified price floor (42c Maker / 50c Taker, max 66c core)
    const floor = evaluateUnifiedOrderPriceFloor({
      enabled: true,
      source: "mid_round",
      isMakerPostOnly: isMakerPlanned,
      priceCents: evalPx,
      makerMinCents: 42,
      takerMinCents: 50,
      maxCoreCents: 66,
    });
    if (!floor.allowed) continue;
    recordFunnelStep(funnel, snap.series, "price_band");

    // Signal edge computed by marketAnalyzer (includes Smart Maker expected credit when enabled)
    const smCredit = computeSmartMakerEdgeCreditCents({
      enabled: true,
      legacyMakerEntry: false,
      isEndgame: false,
      askCents: snap.askCents,
      bidCents: snap.bidCents,
      minutesLeft: snap.minutesLeft,
    });
    const analyzerEdge = Number(
      (snap.fairSideProb * 100 - snap.askCents - kalshiTakerFeeCents(snap.askCents) + smCredit).toFixed(1)
    );
    const baseMinEdge = isMakerPlanned ? opts.edgeMinMaker : opts.edgeMinTaker;
    if (analyzerEdge < baseMinEdge) continue;

    // 4. Optional ETH stricter filter (+2¢ & maxSpread 3¢)
    const ethDiff = resolveSeriesExecutionDifferentiator(snap.series, opts.ethStricterEnabled);
    if (ethDiff.extraMinEdgeCents > 0) {
      if (spread > ethDiff.maxSpreadCents || analyzerEdge < baseMinEdge + ethDiff.extraMinEdgeCents) {
        recordFunnelStep(funnel, snap.series, "eth_stricter");
        continue;
      }
    }
    recordFunnelStep(funnel, snap.series, "min_edge");

    // 5. Anti-slippage check
    const guard = evaluateFreshEntryPrice({
      plannedAsk: snap.askCents,
      liveAsk: snap.askCents,
      liveBid: snap.bidCents,
      minPriceCents: isMakerPlanned ? 42 : 50,
      maxPriceCents: 66,
      maxSpreadCents: 6,
      fairSideCents: snap.fairSideProb * 100,
      minEdgeCents: opts.antiSlipMinEdge,
      isMakerPostOnly: isMakerPlanned,
    });
    if (!guard.allowed) continue;
    recordFunnelStep(funnel, snap.series, "anti_slippage");

    // 6. Order sent
    recordFunnelStep(funnel, snap.series, "order_sent");
    if (evalPx < 42) underdogLeaks += 1;
    const feeCents = isMakerPlanned ? kalshiMakerFeeCents(evalPx) : kalshiTakerFeeCents(evalPx);
    const pnl = snap.expectedWinOutcome === 1 ? 100 - evalPx - feeCents : -evalPx - feeCents;
    simulatedNetPnlCents += pnl;
    totalEdgeCents += guard.freshEdgeCents;
  }

  return {
    funnel,
    underdogLeaks,
    avgEdgeCents: funnel.orders_sent > 0 ? Number((totalEdgeCents / funnel.orders_sent).toFixed(2)) : 0,
    simulatedNetPnlUsd: Number((simulatedNetPnlCents / 100).toFixed(2)),
  };
}

test("48h replay sanity audit: old buggy pipeline starves to 0 while fixed Smart Maker pipeline admits selective +EV entries with zero underdog leaks", () => {
  const tape = build48hReplayTape();
  assert.equal(tape.length, 384);

  const oldRun = runReplay(tape, {
    recognizeSmartMaker: false,
    ethStricterEnabled: true,
    edgeMinMaker: 7,
    edgeMinTaker: 8,
    antiSlipMinEdge: 5,
  });

  const fixedRun = runReplay(tape, {
    recognizeSmartMaker: true,
    ethStricterEnabled: false,
    edgeMinMaker: 7,
    edgeMinTaker: 8,
    antiSlipMinEdge: 5,
  });

  // Old pipeline starved to 0 orders over the entire 48h tape!
  assert.equal(oldRun.funnel.orders_sent, 0, `Expected old pipeline 0 orders, got ${formatFunnelSummaryEs(oldRun.funnel)}`);
  // Fixed pipeline admits selective entries (>0 and far below 100 spam) with positive edge & PnL and 0 underdog leaks
  assert.ok(fixedRun.funnel.orders_sent > 0, `Expected >0 orders after fix, got ${formatFunnelSummaryEs(fixedRun.funnel)}`);
  assert.ok(fixedRun.funnel.orders_sent <= 40, `Expected selective entry rate <=40 in 48h, got ${fixedRun.funnel.orders_sent}`);
  assert.equal(fixedRun.underdogLeaks, 0);
  assert.ok(fixedRun.avgEdgeCents >= 5.0, `Expected avg fresh Maker edge >= 5¢, got ${fixedRun.avgEdgeCents}¢`);
  assert.ok(fixedRun.simulatedNetPnlUsd > 0, `Expected positive simulated PnL, got $${fixedRun.simulatedNetPnlUsd}`);

  // Verify formatFunnelSummaryEs outputs clean sequential counters
  const summary = formatFunnelSummaryEs(fixedRun.funnel);
  assert.match(summary, /escaneos=384/);
  assert.match(summary, /órdenes=\d+/);
});

test("evaluateFreshEntryPrice evaluates Smart Maker post_only at Maker limit price + Maker fee and never emits +-", () => {
  // Setup: Ask 57¢, Bid 54¢ (3¢ spread), fair 62.5¢
  // Maker limit = 55¢, Maker fee ≈ 0.43¢ -> Maker edge = +7.1¢ (ALLOWED >= +5¢!)
  const makerCheck = evaluateFreshEntryPrice({
    plannedAsk: 57,
    liveAsk: 57,
    liveBid: 54,
    minPriceCents: 42,
    maxPriceCents: 66,
    maxSpreadCents: 6,
    fairSideCents: 62.5,
    minEdgeCents: 5,
    isMakerPostOnly: true,
  });
  assert.equal(makerCheck.allowed, true);
  assert.equal(makerCheck.evalPriceCents, 55);
  assert.ok(makerCheck.freshEdgeCents >= 7.0);

  // Same setup evaluated as Taker IOC: Ask 57¢, Taker fee ≈ 1.72¢ -> edge = +3.8¢ (BLOCKED < +5¢)
  const takerCheck = evaluateFreshEntryPrice({
    plannedAsk: 57,
    liveAsk: 57,
    liveBid: 54,
    minPriceCents: 50,
    maxPriceCents: 66,
    maxSpreadCents: 6,
    fairSideCents: 62.5,
    minEdgeCents: 5,
    isMakerPostOnly: false,
  });
  assert.equal(takerCheck.allowed, false);
  assert.equal(takerCheck.evalPriceCents, 57);
  assert.ok(!String(takerCheck.reason || "").includes("+-"));

  // Negative edge formatting must never duplicate +-
  assert.equal(formatSignedCents(-15, 1), "-15.0¢");
  assert.equal(formatSignedCents(7.2, 1), "+7.2¢");
  assert.equal(formatSignedCents(0, 1), "0.0¢");
});
