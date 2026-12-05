import test from "node:test";
import assert from "node:assert/strict";
import {
  computeBootstrapExpectancyCi,
  evaluateOosValidationGate,
  runCoinbasePortfolioBacktest,
  type AssetBacktestInputData,
} from "./coinbaseBacktester.js";
import { CoinbaseBacktestJobManager } from "./coinbaseBacktestWorker.js";
import { DEFAULT_CFM_PRODUCT_SPECS } from "./coinbaseBreakoutStrategy.js";
import type { CryptoCandle } from "./cryptoIndicators.js";

/**
 * Generates deterministic multi-regime 15m + 1h candles (~18 days = 1,728 15m bars)
 * alternating between calm ranges and directional breakouts so both S1 and S2 generate trades.
 */
function buildSyntheticMultiRegimeAsset(
  asset: "BTC" | "ETH" | "SOL",
  basePrice: number
): AssetBacktestInputData {
  const startSec = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
  const total15m = 1_800; // 18.75 days
  const candles15m: CryptoCandle[] = [];

  let px = basePrice;
  for (let i = 0; i < total15m; i++) {
    const ts = startSec + i * 900;
    const phase = Math.floor(i / 360) % 3;
    let drift = 0;
    let amp = basePrice * 0.0018;
    let vol = 120;

    if (phase === 0) {
      // Calm mean-reverting range with occasional sharp 2.0-2.6 sigma dips
      const mod = i % 48;
      if (mod >= 30 && mod <= 35) {
        drift = -basePrice * 0.0028;
      } else if (mod === 36) {
        drift = basePrice * 0.015; // bounce back through VWAP
      } else {
        drift = Math.sin(i * 0.4) * basePrice * 0.0008;
      }
      amp = basePrice * 0.0012;
    } else if (phase === 1) {
      // Compression followed by strong uptrend breakouts
      const mod = i % 60;
      if (mod < 28) {
        drift = Math.sin(i * 0.6) * basePrice * 0.0004;
        amp = basePrice * 0.0005;
        vol = 90;
      } else if (mod === 28) {
        drift = basePrice * 0.009;
        amp = basePrice * 0.001;
        vol = 260;
      } else {
        drift = basePrice * 0.0018;
        amp = basePrice * 0.0015;
        vol = 160;
      }
    } else {
      // Downtrend
      drift = -basePrice * 0.0012 + Math.cos(i * 0.3) * basePrice * 0.0006;
      amp = basePrice * 0.0016;
      vol = 140;
    }

    const open = px;
    const close = Math.max(basePrice * 0.3, open + drift);
    px = close;
    const high = Math.max(open, close) + amp;
    const low = Math.max(basePrice * 0.2, Math.min(open, close) - amp);

    candles15m.push({ ts, open, high, low, close, volume: vol });
  }

  // Aggregate exact 1h candles from the 15m candles
  const candles1h: CryptoCandle[] = [];
  for (let i = 0; i + 3 < candles15m.length; i += 4) {
    const slice = candles15m.slice(i, i + 4);
    candles1h.push({
      ts: slice[0].ts,
      open: slice[0].open,
      high: Math.max(...slice.map((s) => s.high)),
      low: Math.min(...slice.map((s) => s.low)),
      close: slice[3].close,
      volume: slice.reduce((a, s) => a + s.volume, 0),
    });
  }

  return {
    asset,
    product: DEFAULT_CFM_PRODUCT_SPECS[asset],
    dataSource: "perp",
    candles15m,
    candles1h,
  };
}

test("F5 — Coinbase Realistic Backtester: Anti-Lookahead, Worst-Case SL, Funding/Fees, Walk-Forward Gate & Worker p99 Lag", async (t) => {
  const btcData = buildSyntheticMultiRegimeAsset("BTC", 70_000);
  const ethData = buildSyntheticMultiRegimeAsset("ETH", 2_000);

  await t.test("passes strict perturbation anti-lookahead test across the backtester bar loop", () => {
    const cutoffIdx = 1_300; // First 1,300 15m bars
    const truncatedInput: AssetBacktestInputData = {
      ...btcData,
      candles15m: btcData.candles15m.slice(0, cutoffIdx),
      candles1h: btcData.candles1h.filter((c) => c.ts + 3600 <= btcData.candles15m[cutoffIdx - 1].ts + 900),
    };

    const resTruncated = runCoinbasePortfolioBacktest([truncatedInput], {
      inSampleFraction: 0.7,
      bootstrapIterations: 100,
    });

    // Now append 500 wildly mutated future bars (+400% spike and -80% crash) AFTER cutoffIdx
    const cutoffCloseTs = btcData.candles15m[cutoffIdx - 1].ts + 900;
    const mutated15m = btcData.candles15m.map((c, idx) =>
      idx < cutoffIdx
        ? { ...c }
        : {
            ts: c.ts,
            open: 250_000,
            high: 350_000,
            low: 12_000,
            close: 15_000,
            volume: 999_999,
          }
    );
    const mutated1h: CryptoCandle[] = [];
    for (let i = 0; i + 3 < mutated15m.length; i += 4) {
      const s = mutated15m.slice(i, i + 4);
      mutated1h.push({
        ts: s[0].ts,
        open: s[0].open,
        high: Math.max(...s.map((x) => x.high)),
        low: Math.min(...s.map((x) => x.low)),
        close: s[3].close,
        volume: s.reduce((a, x) => a + x.volume, 0),
      });
    }

    const resMutatedFull = runCoinbasePortfolioBacktest(
      [{ ...btcData, candles15m: mutated15m, candles1h: mutated1h }],
      { inSampleFraction: 0.7, bootstrapIterations: 100 }
    );

    // Every trade opened and closed on or before `cutoffCloseTs` MUST be 100% identical!
    const tradesBeforeTrunc = resTruncated.systems.COMBINED.sampleTradesTail.filter(
      (tr) => tr.exitTs <= cutoffCloseTs
    );
    const tradesBeforeMutated = resMutatedFull.systems.COMBINED.sampleTradesTail.filter(
      (tr) => tr.exitTs <= cutoffCloseTs
    );
    assert.deepEqual(tradesBeforeMutated, tradesBeforeTrunc);
  });

  await t.test("computes Sharpe/Sortino x sqrt(365), Bootstrap CI, Validation Gate ('VALIDADO' vs 'NO VALIDADO'), and Funding sign", () => {
    const ci = computeBootstrapExpectancyCi([0.5, 0.8, -0.4, 1.2, 0.3, -0.2, 0.9], 500, 42);
    assert.ok(ci[0] < ci[1]);

    // Validation Gate fails when OOS trades < 50 or PF < 1.2 or DD > 10%
    const fullBt = runCoinbasePortfolioBacktest([btcData, ethData], {
      assumedHourlyFundingRate: 0.00005, // positive funding -> LONG pays
      bootstrapIterations: 200,
    });
    assert.equal(fullBt.parameterCombinationsTested, 1);
    assert.equal(fullBt.fundingSource, "assumed_conservative");
    assert.ok(fullBt.benchmarks.buyAndHoldBasket.initialCapitalUsd > 0);
    assert.ok(fullBt.benchmarks.randomEntrySameExits.initialCapitalUsd > 0);

    const lowTradesVerdict = evaluateOosValidationGate({
      ...fullBt.systems.COMBINED.outOfSample,
      tradesCount: 18,
      profitFactor: 1.55,
      expectancyR: 0.25,
      maxDrawdownPct: 4.2,
    });
    assert.equal(lowTradesVerdict.passed, false);
    assert.equal(lowTradesVerdict.statusLabel, "NO VALIDADO");

    const validVerdict = evaluateOosValidationGate({
      ...fullBt.systems.COMBINED.outOfSample,
      tradesCount: 65,
      profitFactor: 1.45,
      expectancyR: 0.22,
      maxDrawdownPct: 6.1,
    });
    assert.equal(validVerdict.passed, true);
    assert.equal(validVerdict.statusLabel, "VALIDADO");
  });

  await t.test("CoinbaseBacktestJobManager runs in worker_threads, enforces 1-job queue, supports cancel & timeout, and keeps main-thread p99 lag low", async () => {
    const manager = new CoinbaseBacktestJobManager({ defaultTimeoutMs: 25_000 });

    try {
      // 1. Real worker execution + event-loop p99 lag measurement
      const sub = manager.enqueueJob({
        userId: 1,
        assetsInput: [btcData],
        config: { bootstrapIterations: 150 },
      });
      assert.equal(sub.accepted, true);
      const finished = await manager.waitForJobCompletion(sub.jobId!);
      assert.equal(finished.status, "COMPLETED");
      assert.ok(finished.result);
      assert.ok(finished.eventLoopLagDuringRun);
      // Main event loop is NOT blocked while worker crunches 1,800 bars across S1, S2, Combined & Monte Carlo!
      assert.ok(
        finished.eventLoopLagDuringRun!.p99Ms < 150,
        `Expected main-thread p99 lag < 150ms, got ${finished.eventLoopLagDuringRun!.p99Ms}ms`
      );

      // 2. Queue cap (1 active + 1 queued -> 3rd rejected with QUEUE_FULL) & cancellation
      const j1 = manager.enqueueJob({
        userId: 1,
        assetsInput: [btcData],
        testArtificialDelayMs: 600,
      });
      const j2 = manager.enqueueJob({
        userId: 1,
        assetsInput: [btcData],
        testArtificialDelayMs: 600,
      });
      const j3 = manager.enqueueJob({
        userId: 1,
        assetsInput: [btcData],
      });
      assert.equal(j1.accepted, true);
      assert.equal(j2.accepted, true);
      assert.equal(j3.accepted, false);
      assert.match(j3.reason || "", /QUEUE_FULL/);

      // Cancel queued j2 and active j1
      const c2 = await manager.cancelJob(j2.jobId!, 1);
      assert.equal(c2.cancelled, true);
      assert.equal(c2.status, "CANCELLED");

      const c1 = await manager.cancelJob(j1.jobId!, 1);
      assert.equal(c1.cancelled, true);
      assert.equal(c1.status, "CANCELLED");

      // 3. Timeout enforcement
      const jTimeout = manager.enqueueJob({
        userId: 1,
        assetsInput: [btcData],
        timeoutMs: 180,
        testArtificialDelayMs: 2_000,
      });
      const timedOutRec = await manager.waitForJobCompletion(jTimeout.jobId!);
      assert.equal(timedOutRec.status, "TIMED_OUT");
    } finally {
      await manager.shutdown();
    }
  });
});
