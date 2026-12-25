import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import {
  CksBboOfiTracker,
  computeBinaryFairValueStudentT,
  computeCksBboStep,
  computeFractionalKellyContracts,
  DEFAULT_ANCLA_FASE2_PARAMS,
  evaluateAnclaOfiSignal,
  evaluateEscaleraLadderSignals,
  studentTCdf,
} from "./anclaOfi/quantModels.js";
import { PaperMakerSimulator } from "./anclaOfi/paperSimulator.js";
import {
  AnclaFase1Recorder,
  shouldTriggerDiskGuard,
} from "./anclaOfi/recorderRunner.js";
import {
  computeDailyPnlCi95,
  evaluateFase2Validation,
  loadOrInitCalendar,
} from "./anclaOfi/validationCalendar.js";
import { DEFAULT_COINBASE_USER_CONFIG, DEFAULT_CONFIG } from "./database.js";

describe("Ancla-OFI Fase 2 — CKS BBO OFI (strictly coinbase_book), Student-t & Escalera", () => {
  it("computes exact CKS (2014) Level-1 BBO OFI strictly on coinbase_book and rejects coinbase_trade_1s", () => {
    // Bid rises 100->101 (+2.5), Ask rises 102->103 (+1.5 removed from ask) => +4.0
    assert.equal(computeCksBboStep(100, 2, 102, 1.5, 101, 2.5, 103, 1), 4);
    // Bid unchanged 100 (depth 2->5 => +3), Ask unchanged 102 (depth 4->1 => +3) => +6
    assert.equal(computeCksBboStep(100, 2, 102, 4, 100, 5, 102, 1), 6);
    // Bid drops 100->99 (-2), Ask drops 102->101 (-3) => -5
    assert.equal(computeCksBboStep(100, 2, 102, 4, 99, 1, 101, 3), -5);

    const tracker = new CksBboOfiTracker(10_000);
    const t0 = 1_798_225_000_000;

    tracker.onCoinbaseBookBbo({
      event_type: "coinbase_book",
      product_id: "BTC-USD",
      recv_ts_ms: t0,
      best_bid: 50_000,
      best_bid_size: 1.0,
      best_ask: 50_001,
      best_ask_size: 1.0,
    });
    tracker.onCoinbaseBookBbo({
      event_type: "coinbase_book",
      product_id: "BTC-USD",
      recv_ts_ms: t0 + 500,
      best_bid: 50_000,
      best_bid_size: 2.5, // +1.5 bid depth
      best_ask: 50_001,
      best_ask_size: 0.5, // +0.5 ask consumed
    });
    const snap = tracker.onCoinbaseBookBbo({
      event_type: "coinbase_book",
      product_id: "BTC-USD",
      recv_ts_ms: t0 + 1_000,
      best_bid: 50_001,
      best_bid_size: 1.0, // +1.0 bid up
      best_ask: 50_002,
      best_ask_size: 1.0, // +0.5 ask up
    });

    assert.ok(snap);
    assert.equal(snap.sourceVerified, "coinbase_book_bbo_only");
    assert.equal(snap.bboUpdatesInWindow, 2);
    assert.equal(snap.ofiRaw, 3.5);
    assert.equal(snap.ofiNorm, 1);

    // Must throw if non-coinbase_book (e.g. coinbase_trade_1s) is ever passed
    assert.throws(() => {
      tracker.onCoinbaseBookBbo({
        event_type: "coinbase_trade_1s" as unknown as "coinbase_book",
        product_id: "BTC-USD",
        recv_ts_ms: t0 + 2_000,
        best_bid: 50_000,
        best_bid_size: 1,
        best_ask: 50_001,
        best_ask_size: 1,
      });
    }, /coinbase_book/);
  });

  it("computes accurate fat-tailed Student-t CDF and binary fair value with 60s settlement bridge", () => {
    assert.equal(studentTCdf(0, 5), 0.5);
    // Cauchy (nu=1) exact formula: 0.5 + atan(1)/pi = 0.75
    assert.ok(Math.abs(studentTCdf(1, 1) - 0.75) < 1e-7);
    // nu=2 exact formula at t=2: 0.5 + 2 / (2 * sqrt(6)) = 0.5 + 1/sqrt(6)
    assert.ok(Math.abs(studentTCdf(2, 2) - (0.5 + 1 / Math.sqrt(6))) < 1e-7);

    // Fat tails: for large z=3.5, Student-t (nu=5) assigns MORE tail probability than near-Gaussian (nu=100)
    const pFat = 1 - studentTCdf(3.5, 5);
    const pThin = 1 - studentTCdf(3.5, 100);
    assert.ok(pFat > pThin * 10);

    // ATM binary fair value is 0.50
    const atm = computeBinaryFairValueStudentT({
      anchorPrice: 50_000,
      strikePrice: 50_000,
      tauSec: 450,
      sigma1s: 0.0001,
      nu: 5,
    });
    assert.equal(atm.pYesFair, 0.5);

    // ITM binary fair value > 0.50 and inside final 60s blends avg60sValue
    const itm = computeBinaryFairValueStudentT({
      anchorPrice: 50_120,
      strikePrice: 50_000,
      tauSec: 30,
      sigma1s: 0.0001,
      nu: 5,
      avg60sValue: 50_100,
    });
    assert.ok(itm.pYesFair > 0.85);
  });

  it("evaluates Ancla-OFI Maker alignment, blocks adverse BBO OFI, and detects Escalera KXBTCD monotonicity arb", () => {
    const bullishOfi = {
      productId: "BTC-USD",
      windowMs: 10_000,
      bboUpdatesInWindow: 12,
      ofiRaw: 4.2,
      ofiNorm: 0.65,
      ofiDepthRatio: 1.5,
      lastUpdateTsMs: Date.now(),
      sourceVerified: "coinbase_book_bbo_only" as const,
    };
    const bearishOfi = { ...bullishOfi, ofiRaw: -4.2, ofiNorm: -0.65 };

    // Anchor > strike -> YES fair ~0.72, best YES bid 0.55 / ask 0.57 -> strong Maker edge
    const yesSig = evaluateAnclaOfiSignal({
      seriesTicker: "KXBTC15M",
      eventTicker: "KXBTC15M-TEST",
      ticker: "KXBTC15M-TEST-00",
      floorStrike: 49_950,
      anchorPrice: 50_050,
      avg60sValue: 50_040,
      tauSec: 400,
      sigma1s: 0.00009,
      bestYesBid: 0.55,
      bestYesAsk: 0.57,
      bestNoBid: 0.43,
      bestNoAsk: 0.45,
      ofi: bullishOfi,
      feeType: "quadratic",
      feeMultiplier: 1,
      params: DEFAULT_ANCLA_FASE2_PARAMS,
    });
    assert.ok(yesSig);
    assert.equal(yesSig.side, "yes");
    assert.equal(yesSig.role, "maker");
    assert.equal(yesSig.limitPriceUsd, 0.56); // +1c improvement inside 2c spread
    assert.equal(yesSig.ofiSource, "coinbase_book_bbo_only");

    // Same setup with strongly adverse bearish BBO OFI (-0.65) must block YES Maker quote
    const blocked = evaluateAnclaOfiSignal({
      seriesTicker: "KXBTC15M",
      eventTicker: "KXBTC15M-TEST",
      ticker: "KXBTC15M-TEST-00",
      floorStrike: 49_950,
      anchorPrice: 50_050,
      avg60sValue: 50_040,
      tauSec: 400,
      sigma1s: 0.00009,
      bestYesBid: 0.55,
      bestYesAsk: 0.57,
      bestNoBid: 0.43,
      bestNoAsk: 0.45,
      ofi: bearishOfi,
      feeType: "quadratic",
      feeMultiplier: 1,
      params: DEFAULT_ANCLA_FASE2_PARAMS,
    });
    assert.equal(blocked, null);

    // Escalera monotonicity violation: K_low=49500 YES ask 0.40 + K_high=50000 NO ask 0.52 = 0.92 + fees < 1.00
    const arbLegs = evaluateEscaleraLadderSignals({
      strikes: [
        {
          seriesTicker: "KXBTCD",
          eventTicker: "KXBTCD-TEST",
          ticker: "KXBTCD-TEST-T49500",
          floorStrike: 49_500,
          tauSec: 1800,
          bestYesBid: 0.39,
          bestYesAsk: 0.4,
          bestNoBid: 0.6,
          bestNoAsk: 0.61,
        },
        {
          seriesTicker: "KXBTCD",
          eventTicker: "KXBTCD-TEST",
          ticker: "KXBTCD-TEST-T50000",
          floorStrike: 50_000,
          tauSec: 1800,
          bestYesBid: 0.48,
          bestYesAsk: 0.49,
          bestNoBid: 0.51,
          bestNoAsk: 0.52,
        },
      ],
      anchorPrice: 49_750,
      avg60sValue: 49_750,
      sigma1s: 0.00009,
      ofi: bullishOfi,
      feeType: "quadratic",
      feeMultiplier: 1,
      params: DEFAULT_ANCLA_FASE2_PARAMS,
    });
    assert.equal(arbLegs.length, 2);
    assert.equal(arbLegs[0].strategy, "ESCALERA_ARB");
    assert.equal(arbLegs[0].ticker, "KXBTCD-TEST-T49500");
    assert.equal(arbLegs[0].side, "yes");
    assert.equal(arbLegs[1].ticker, "KXBTCD-TEST-T50000");
    assert.equal(arbLegs[1].side, "no");

    // Fractional Kelly obeys micro-lot cap (<= 3 contracts)
    const sz = computeFractionalKellyContracts({
      bankrollUsd: 500,
      pFair: 0.65,
      limitPriceUsd: 0.55,
      feePerContractUsd: 0,
      kellyFraction: 0.25,
      maxRiskPctPerTrade: 0.02,
      maxContractsPerOrder: 3,
    });
    assert.ok(sz.contracts >= 1 && sz.contracts <= 3);
    assert.ok(sz.appliedRiskUsd <= 500 * 0.02 + 1e-6);
  });
});

describe("Ancla-OFI Fase 2 — 120MB Disk Guard, 500ms Maker Simulator & Day-10/Day-28 Calendar", () => {
  it("enforces automatic 120 MB free disk guard cleanly without affecting main bot", async () => {
    assert.equal(
      shouldTriggerDiskGuard(
        { path: "/var/data", total_mb: 974, free_mb: 824, avail_mb: 824, used_pct: 15.4 },
        120
      ),
      false
    );
    assert.equal(
      shouldTriggerDiskGuard(
        { path: "/var/data", total_mb: 974, free_mb: 120, avail_mb: 120, used_pct: 87.7 },
        120
      ),
      false
    );
    assert.equal(
      shouldTriggerDiskGuard(
        { path: "/var/data", total_mb: 974, free_mb: 119.5, avail_mb: 119.5, used_pct: 87.7 },
        120
      ),
      true
    );

    // End-to-end recorder test: set minFreeDiskMb higher than local filesystem -> auto clean stop
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-diskguard-"));
    try {
      let guardFired = false;
      const rec = new AnclaFase1Recorder({
        dataDir: tmpDir,
        minFreeDiskMb: 999_999_999, // Guaranteed above any local disk avail_mb
        enableCoinbaseWs: false,
        enableKalshiBrtiWs: false,
        kalshiSeries: [],
        coinbaseSpotProducts: [],
        coinbasePerpProducts: [],
        onDiskGuardStop: () => {
          guardFired = true;
        },
      });
      await rec.start();
      // Give stop() microtask a tick to finish closing state cleanly
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(guardFired, true);
      assert.equal(rec.getDiskGuardState().triggered, true);
      const stateJson = JSON.parse(
        fs.readFileSync(path.join(tmpDir, "recorder-state.json"), "utf8")
      ) as { status: string };
      assert.equal(stateJson.status, "stopped_clean");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("simulates 500ms Maker latency, post-only rejection, queue penetration fills, markouts & 10% Max DD Total Halt", () => {
    const sim = new PaperMakerSimulator({
      initialBankrollUsd: 10, // Small virtual bankroll to test 10% Max DD Total Halt cleanly
      makerLatencyMs: 500,
      orderTtlMs: 30_000,
      maxTotalDrawdownPct: 0.1,
    });

    const t0 = 1_798_225_000_000;
    const baseProposal = {
      strategy: "ANCLA_OFI_15M" as const,
      seriesTicker: "KXBTC15M",
      eventTicker: "EVT-1",
      ticker: "KXBTC15M-1",
      side: "yes" as const,
      role: "maker" as const,
      limitPriceUsd: 0.55,
      pFair: 0.65,
      expectedEdgeUsd: 0.1,
      feePerContractUsd: 0,
      ofiNorm: 0.4,
      ofiSource: "coinbase_book_bbo_only" as const,
      zScore: 0.8,
      tauSec: 400,
      floorStrike: 50_000,
      anchorPrice: 50_050,
      reason: "test",
    };

    // 1) Post-only rejection if ask crosses <= limit during 500ms latency
    const rejOrder = sim.submitOrder({
      proposal: baseProposal,
      contracts: 1,
      book: {
        ticker: "KXBTC15M-1",
        recvTsMs: t0,
        yesBids: [[0.55, 5]],
        noBids: [[0.43, 5]],
        bestYesBid: 0.55,
        bestYesAsk: 0.57,
        bestNoBid: 0.43,
        bestNoAsk: 0.45,
      },
      feeType: "quadratic",
      feeMultiplier: 1,
      indexMode: "BRTI_REAL",
      approvalEligible: true,
      nowMs: t0,
    });
    assert.ok(rejOrder);
    // At t0+600ms (post-latency), bestYesAsk dropped to 0.55 -> post-only rejected!
    sim.onBookUpdate({
      ticker: "KXBTC15M-1",
      recvTsMs: t0 + 600,
      yesBids: [[0.54, 5]],
      noBids: [[0.45, 5]],
      bestYesBid: 0.54,
      bestYesAsk: 0.55,
      bestNoBid: 0.45,
      bestNoAsk: 0.46,
    });
    assert.equal(sim.getMetrics().ordersRejectedPostOnlyLatency, 1);

    // 2) Resting order filled via queue penetration (queueAhead = 5, qty = 3 -> needs >= 8 traded at <= 0.55)
    const restOrder = sim.submitOrder({
      proposal: { ...baseProposal, eventTicker: "EVT-2", ticker: "KXBTC15M-2" },
      contracts: 3,
      book: {
        ticker: "KXBTC15M-2",
        recvTsMs: t0 + 1_000,
        yesBids: [[0.55, 5]],
        noBids: [[0.43, 5]],
        bestYesBid: 0.55,
        bestYesAsk: 0.57,
        bestNoBid: 0.43,
        bestNoAsk: 0.45,
      },
      feeType: "quadratic",
      feeMultiplier: 1,
      indexMode: "BRTI_REAL",
      approvalEligible: true,
      nowMs: t0 + 1_000,
    });
    assert.ok(restOrder);

    // Activate at t0 + 1600ms
    sim.onBookUpdate({
      ticker: "KXBTC15M-2",
      recvTsMs: t0 + 1_600,
      yesBids: [[0.55, 5]],
      noBids: [[0.43, 5]],
      bestYesBid: 0.55,
      bestYesAsk: 0.57,
      bestNoBid: 0.43,
      bestNoAsk: 0.45,
    });
    // Partial trade volume (6 < 5+3=8) must NOT fill yet
    assert.equal(
      sim.onTradePrint({
        ticker: "KXBTC15M-2",
        recvTsMs: t0 + 2_000,
        yesPriceUsd: 0.55,
        noPriceUsd: 0.45,
        count: 6,
      }).length,
      0
    );
    // Additional 2 contracts reaches 8 >= 8 -> FILLED!
    const fills = sim.onTradePrint({
      ticker: "KXBTC15M-2",
      recvTsMs: t0 + 2_500,
      yesPriceUsd: 0.55,
      noPriceUsd: 0.45,
      count: 2,
    });
    assert.equal(fills.length, 1);
    assert.equal(fills[0].fillPriceUsd, 0.55);

    // +5s markout check (mid moves to 0.60 -> +0.05 markout)
    sim.onBookUpdate({
      ticker: "KXBTC15M-2",
      recvTsMs: t0 + 8_000,
      yesBids: [[0.59, 5]],
      noBids: [[0.39, 5]],
      bestYesBid: 0.59,
      bestYesAsk: 0.61,
      bestNoBid: 0.39,
      bestNoAsk: 0.41,
    });

    // Losing settlement (-$1.65 on $10 bankroll = 16.5% DD >= 10%) triggers TOTAL_HALT!
    sim.settleTicker("KXBTC15M-2", "no", t0 + 60_000);
    const m = sim.getMetrics();
    assert.equal(m.avgMarkout5sUsd, 0.05);
    assert.equal(m.totalHaltTriggered, true);
    assert.ok(m.maxDrawdownPct >= 10);
    assert.equal(sim.canAcceptNewOrder(t0 + 65_000, "KXBTC15M-3").allowed, false);
  });

  it("enforces Day-10 early-rejection checkpoint (NEVER approves live) and Day-28 full approval criteria", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-cal-test-"));
    try {
      const day1 = Date.parse("2026-12-25T19:00:00.000Z");
      const cal = loadOrInitCalendar(tmpDir, DEFAULT_ANCLA_FASE2_PARAMS, day1);
      const day10Ms = day1 + 9.5 * 86_400_000;
      const day29Ms = day1 + 28.5 * 86_400_000;

      // Healthy Day-10 checkpoint -> CONTINUE_EXPAND_DISK_5GB, NEVER approves live!
      const healthyDay10 = evaluateFase2Validation({
        calendar: cal,
        nowMs: day10Ms,
        indexMode: "BRTI_REAL",
        approvalEligible: true,
        brtiRealTicks: 9500,
        totalIndexTicks: 9600,
        brtiAvgLatencyMs: 22,
        recorderRssPeakMb: 175,
        combinedRssPeakMb: 365,
        diskAvailMb: 300,
        diskProjectedMbPerDay: 75,
        diskGuardTriggered: false,
        dataGapsTotal: 0,
        paperMetrics: {
          initialBankrollUsd: 500,
          equityUsd: 525,
          peakEquityUsd: 530,
          maxDrawdownPct: 2.1,
          realizedNetPnlUsd: 25,
          totalFeesPaidUsd: 0.5,
          totalHaltTriggered: false,
          totalHaltReason: null,
          dailyLossPausedUtcDate: null,
          ordersSubmitted: 180,
          ordersFilled: 95,
          ordersRejectedPostOnlyLatency: 12,
          ordersCancelledTtl: 73,
          fillRatePct: 52.78,
          settledCount: 95,
          winRatePct: 58.9,
          independentSettledWindows: 95,
          independentFrozenCleanWindows: 25,
          brierScore: 0.19,
          calibrationBuckets: [],
          avgMarkout5sUsd: 0.008,
          avgMarkout30sUsd: 0.011,
          avgMarkout60sUsd: 0.012,
          dailyPnl: [],
        },
      });
      assert.equal(healthyDay10.day10Checkpoint.reached, true);
      assert.equal(healthyDay10.day10Checkpoint.liveApprovalAllowed, false);
      assert.equal(healthyDay10.day10Checkpoint.verdict, "CONTINUE_EXPAND_DISK_5GB");
      assert.equal(healthyDay10.day28ApprovalGate.approvedForLive, false);

      // Day-10 with Max DD >= 10% -> REJECT_AND_SHUTDOWN
      const failedDay10 = evaluateFase2Validation({
        calendar: cal,
        nowMs: day10Ms,
        indexMode: "BRTI_REAL",
        approvalEligible: true,
        brtiRealTicks: 9500,
        totalIndexTicks: 9600,
        brtiAvgLatencyMs: 22,
        recorderRssPeakMb: 175,
        combinedRssPeakMb: 365,
        diskAvailMb: 300,
        diskProjectedMbPerDay: 75,
        diskGuardTriggered: false,
        dataGapsTotal: 0,
        paperMetrics: {
          ...healthyDay10.paperMetrics,
          maxDrawdownPct: 10.4,
          totalHaltTriggered: true,
          totalHaltReason: "Max DD >= 10%",
        },
      });
      assert.equal(failedDay10.day10Checkpoint.verdict, "REJECT_AND_SHUTDOWN");
      assert.equal(failedDay10.day10Checkpoint.liveApprovalAllowed, false);

      // Day-28 passing ALL criteria (21 frozen positive days, >=300 independent clean windows, BRTI_REAL, DD < 10%)
      const frozenDays = Array.from({ length: 21 }, (_, idx) => {
        const d = new Date(day1 + (7 + idx) * 86_400_000).toISOString().slice(0, 10);
        return {
          utcDate: d,
          settledTrades: 16,
          wins: 10,
          netPnlUsd: idx % 3 === 0 ? 4.5 : 2.8,
          feesUsd: 0.1,
          independentWindows: 15,
        };
      });
      const ci = computeDailyPnlCi95(frozenDays.map((x) => x.netPnlUsd));
      assert.equal(ci.passesPositiveLowerBound, true);

      const passDay28 = evaluateFase2Validation({
        calendar: cal,
        nowMs: day29Ms,
        indexMode: "BRTI_REAL",
        approvalEligible: true,
        brtiRealTicks: 100_000,
        totalIndexTicks: 100_500,
        brtiAvgLatencyMs: 21,
        recorderRssPeakMb: 176,
        combinedRssPeakMb: 368,
        diskAvailMb: 3000,
        diskProjectedMbPerDay: 75,
        diskGuardTriggered: false,
        dataGapsTotal: 1,
        paperMetrics: {
          ...healthyDay10.paperMetrics,
          independentSettledWindows: 350,
          independentFrozenCleanWindows: 315,
          maxDrawdownPct: 4.2,
          totalHaltTriggered: false,
          dailyPnl: frozenDays,
        },
      });
      assert.equal(passDay28.day28ApprovalGate.approvedForLive, true);
      assert.equal(passDay28.day28ApprovalGate.verdict, "APPROVED_FOR_LIVE_CANDIDATE");

      // Protected production flags untouched
      assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
      assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);
      assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
