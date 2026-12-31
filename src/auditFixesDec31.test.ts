import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  getRecentLogs,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
} from "./database.js";
import {
  resetMlBackfillStateForTest,
  runMlOutcomeBackfill,
  type MlBackfillOutcome,
} from "./mlBackfill.js";
import {
  emitRuntimeHeartbeatIfDue,
  resetRuntimeMonitorForTest,
} from "./runtimeMonitor.js";
import { portfolioRiskSupervisor } from "./portfolioRiskSupervisor.js";
import { coinbaseBotManager } from "./coinbaseBotEngine.js";
import { DEFAULT_CFM_PRODUCT_SPECS } from "./coinbaseBreakoutStrategy.js";
import { computeCfmMarginFeasibility } from "./coinbaseMarginFeasibility.js";
import { getPresetRulesById } from "./coinbaseRulesConfig.js";
import { AnclaFase2PaperEngine } from "./anclaOfi/fase2Runner.js";

const MODEL_PROBS = {
  ensemble: 0.62,
  gbm_classic: 0.61,
  parkinson_drift: 0.6,
  student_t_jumps: 0.59,
  mean_reversion_ou: 0.6,
};

function seedSnapshot(ticker: string, capturedAt: string, closeTime: string): void {
  const res = recordMlDatasetSnapshot({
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
  assert.equal(res.inserted, true, `seed failed for ${ticker}`);
}

describe("Dec 31 audit fixes: ML backfill recovery & anti-starvation", () => {
  it("recovers from a hung ticker probe via probeTimeoutMs and continues resolving the next ticker", async () => {
    resetInMemoryDbForTest();
    resetMlBackfillStateForTest();
    seedSnapshot("KXBTC15M-HUNG", "2026-12-30T01:00:00.000Z", "2026-12-30T01:15:00.000Z");
    seedSnapshot("KXBTC15M-GOOD", "2026-12-30T01:15:00.000Z", "2026-12-30T01:30:00.000Z");

    let slowTimer: NodeJS.Timeout | null = null;
    try {
      const stats = await runMlOutcomeBackfill(
        async (ticker) => {
          if (ticker === "KXBTC15M-HUNG") {
            return new Promise<MlBackfillOutcome>((resolve) => {
              slowTimer = setTimeout(() => resolve(null), 2_000);
            });
          }
          return "yes";
        },
        { probeTimeoutMs: 60, passTimeoutMs: 5_000, nowMs: Date.parse("2026-12-30T02:00:00.000Z") }
      );

      assert.equal(stats.errors.length, 1);
      assert.equal(stats.errors[0].ticker, "KXBTC15M-HUNG");
      assert.match(stats.errors[0].error, /timeout/i);
      assert.equal(stats.resolved, 1);
      assert.deepEqual(stats.resolved_tickers, ["KXBTC15M-GOOD"]);
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
    }
  });

  it("auto-recovers a stale in-flight lock after staleLockMs without requiring a server restart", async () => {
    resetInMemoryDbForTest();
    resetMlBackfillStateForTest();
    seedSnapshot("KXBTC15M-STALE", "2026-12-30T01:00:00.000Z", "2026-12-30T01:15:00.000Z");

    const t0 = Date.parse("2026-12-30T02:00:00.000Z");
    let releaseHung: ((v: MlBackfillOutcome) => void) | null = null;
    const hungPass = runMlOutcomeBackfill(
      async () =>
        new Promise<MlBackfillOutcome>((resolve) => {
          releaseHung = resolve;
        }),
      { probeTimeoutMs: 60_000, passTimeoutMs: 60_000, staleLockMs: 500, nowMs: t0 }
    );

    const recovered = await runMlOutcomeBackfill(
      async () => "no",
      { probeTimeoutMs: 1_000, passTimeoutMs: 5_000, staleLockMs: 500, nowMs: t0 + 1_000 }
    );

    assert.equal(recovered.recovered_stale_lock, true);
    assert.equal(recovered.resolved, 1);
    assert.deepEqual(recovered.resolved_tickers, ["KXBTC15M-STALE"]);

    if (releaseHung) (releaseHung as (v: MlBackfillOutcome) => void)(null);
    await hungPass.catch(() => {});
    resetMlBackfillStateForTest();
  });

  it("skips future-close markets and deprioritizes 45 stuck unsettled tickers so newly closed tickers are never starved", async () => {
    resetInMemoryDbForTest();
    resetMlBackfillStateForTest();

    const nowMs = Date.parse("2026-12-31T04:15:00.000Z");
    for (let i = 0; i < 45; i++) {
      const hh = String(Math.floor(i / 4)).padStart(2, "0");
      const mm = String((i % 4) * 15).padStart(2, "0");
      seedSnapshot(
        `KXBTC15M-STUCK-${String(i).padStart(2, "0")}`,
        `2026-12-30T${hh}:${mm}:00.000Z`,
        `2026-12-30T${hh}:${mm}:30.000Z`
      );
    }
    seedSnapshot("KXBTC15M-FUTURE-OPEN", "2026-12-31T04:10:00.000Z", "2026-12-31T04:30:00.000Z");
    seedSnapshot("KXBTC15M-NEW-1", "2026-12-31T03:45:00.000Z", "2026-12-31T04:00:00.000Z");
    seedSnapshot("KXBTC15M-NEW-2", "2026-12-31T04:00:00.000Z", "2026-12-31T04:14:00.000Z");

    const fetcher = async (ticker: string): Promise<MlBackfillOutcome> => {
      if (ticker.startsWith("KXBTC15M-NEW-")) return "yes";
      return null;
    };

    const pass1 = await runMlOutcomeBackfill(fetcher, { limit: 40, maxProbes: 40, nowMs });
    assert.equal(pass1.skipped_future_close, 1);
    assert.equal(pass1.resolved, 0);
    assert.equal(pass1.skipped_not_settled.length, 40);

    const pass2 = await runMlOutcomeBackfill(fetcher, { limit: 40, maxProbes: 40, nowMs: nowMs + 30_000 });
    assert.equal(pass2.resolved, 2);
    assert.deepEqual(pass2.resolved_tickers, ["KXBTC15M-NEW-1", "KXBTC15M-NEW-2"]);
  });
});

describe("Dec 31 audit fixes: Coinbase 1-ct flat shield, feasibility parity & PAPER/Kalshi decoupling", () => {
  it("allows 1 minimum ETH contract from flat on $243.78 CFM, but enforces 65% shield on multi-contract or stacked exposure", () => {
    resetInMemoryDbForTest();
    const uid = 9001;
    const upd = portfolioRiskSupervisor.updateBudgetConfig(uid, {
      totalCapitalUsd: 243.78,
      maxDirectionalExposurePct: 0.65,
    });
    assert.equal(upd.ok, true);

    const flatTelemetry = {
      s1TodayPnlUsd: 0,
      s2TodayPnlUsd: 0,
      kalshiTodayPnlUsd: 0,
      s1WeekPnlUsd: 0,
      s2WeekPnlUsd: 0,
      kalshiWeekPnlUsd: 0,
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    };

    // 1ct ETH ($195 notional, beta 1.2 => $234 > $158.46 65% shield) from flat: ALLOWED
    const singleFlat = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      contracts: 1,
      mode: "paper",
      notionalUsd: 195,
      requiredMarginUsd: 47.04,
      clientOrderId: "s1-u9001-eth-open-1",
      telemetry: flatTelemetry,
    });
    assert.equal(singleFlat.allowed, true);
    assert.equal(singleFlat.code, "OK");

    // 2 contracts from flat: still BLOCKED by 65% shield
    const multiCt = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      contracts: 2,
      mode: "paper",
      notionalUsd: 210,
      requiredMarginUsd: 50,
      clientOrderId: "s1-u9001-eth-open-2",
      telemetry: flatTelemetry,
    });
    assert.equal(multiCt.allowed, false);
    assert.equal(multiCt.code, "CORRELATION_SHIELD_EXCEEDED");

    // 1 contract when already exposed (curNet !== 0): still BLOCKED by 65% shield
    const stacked = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "SOL",
      side: "LONG",
      contracts: 1,
      mode: "paper",
      notionalUsd: 100,
      requiredMarginUsd: 25,
      clientOrderId: "s1-u9001-sol-open-3",
      telemetry: {
        ...flatTelemetry,
        coinbasePositions: [
          {
            asset: "ETH",
            productId: DEFAULT_CFM_PRODUCT_SPECS.ETH.productId,
            owner: "S1",
            side: "LONG",
            contracts: 1,
            notionalUsd: 195,
            unrealizedPnlUsd: 0,
            usedMarginUsd: 47.04,
          },
        ],
      },
    });
    assert.equal(stacked.allowed, false);
    assert.equal(stacked.code, "CORRELATION_SHIELD_EXCEEDED");
  });

  it("aligns computeCfmMarginFeasibility LISTO LIVE S1 100% with leverage & supervisor shield on $243.78", () => {
    const proRules = getPresetRulesById("pro_profitable")!;
    const rules = {
      s1: { ...proRules.s1, riskPerTradePct: 0.0125, maxRoundingRiskOvershoot: 1.5, maxEffectiveLeverage: 2.0 },
      s2: { ...proRules.s2, maxTotalRiskPct: 0.005, maxEffectiveLeverage: 1.5 },
    };

    // ETH at $1,950 (notional $195 <= 2.0x * $109.70 = $219.40): READY for S1 (with 1-ct flat shield parity)
    const feasOk = computeCfmMarginFeasibility({
      availableMarginUsd: 243.78,
      s1CapitalUsd: 109.7,
      s2CapitalUsd: 73.13,
      totalCapitalUsd: 243.78,
      cryptoCapitalUsd: 182.83,
      maxCryptoLeverage: 2.0,
      maxDirectionalExposurePct: 0.65,
      rules,
      prices: { BTC: 90_000, ETH: 1_950, SOL: 150 },
    });
    const ethOk = feasOk.contracts.find((c) => c.asset === "ETH")!;
    assert.equal(ethOk.fitsS1RiskRule, true);
    assert.equal(ethOk.fitsS1Leverage, true);
    assert.equal(ethOk.fitsDirectionalShieldRaw, false);
    assert.equal(ethOk.fitsDirectionalShield1CtFlat, true);
    assert.equal(ethOk.readyForLiveValidationS1, true);

    // ETH at $2,300 (notional $230 > 2.0x * $109.70 = $219.40): NOT ready for S1 (matches sizeBreakoutPosition!)
    const feasTooHigh = computeCfmMarginFeasibility({
      availableMarginUsd: 243.78,
      s1CapitalUsd: 109.7,
      s2CapitalUsd: 73.13,
      totalCapitalUsd: 243.78,
      cryptoCapitalUsd: 182.83,
      maxCryptoLeverage: 2.0,
      maxDirectionalExposurePct: 0.65,
      rules,
      prices: { BTC: 90_000, ETH: 2_300, SOL: 150 },
    });
    const ethHigh = feasTooHigh.contracts.find((c) => c.asset === "ETH")!;
    assert.equal(ethHigh.fitsS1Leverage, false);
    assert.equal(ethHigh.readyForLiveValidationS1, false);
  });

  it("decouples Coinbase PAPER kill switches from Kalshi LIVE losses while preserving LIVE global coupling", () => {
    resetInMemoryDbForTest();
    const uid = 9002;
    portfolioRiskSupervisor.updateBudgetConfig(uid, {
      totalCapitalUsd: 243.78,
      dailyLossLimitPct: 0.03, // -$7.31
      weeklyLossLimitPct: 0.07, // -$17.06
    });

    const kalshiLossTelemetry = {
      s1TodayPnlUsd: 0,
      s2TodayPnlUsd: 0,
      kalshiTodayPnlUsd: -25,
      s1WeekPnlUsd: 0,
      s2WeekPnlUsd: 0,
      kalshiWeekPnlUsd: -40,
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    };

    // PAPER mode ignores Kalshi LIVE losses -> ALLOWED
    const paperRes = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      contracts: 1,
      mode: "paper",
      notionalUsd: 195,
      requiredMarginUsd: 47.04,
      clientOrderId: "s1-u9002-eth-paper-1",
      telemetry: kalshiLossTelemetry,
    });
    assert.equal(paperRes.allowed, true);

    // LIVE mode keeps global consolidated coupling -> BLOCKED by weekly/daily kill switch
    const liveRes = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      contracts: 1,
      mode: "live",
      notionalUsd: 195,
      requiredMarginUsd: 47.04,
      clientOrderId: "s1-u9002-eth-live-1",
      telemetry: kalshiLossTelemetry,
    });
    assert.equal(liveRes.allowed, false);
    assert.match(liveRes.code, /WEEKLY_LOSS_PAUSED|DAILY_LOSS_KILL_SWITCH/);

    // PAPER mode DOES block when Coinbase Paper itself breaches -3% daily (-$10 <= -$7.31)
    const paperSelfLoss = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      contracts: 1,
      mode: "paper",
      notionalUsd: 195,
      requiredMarginUsd: 47.04,
      clientOrderId: "s1-u9002-eth-paper-2",
      telemetry: {
        ...kalshiLossTelemetry,
        s1TodayPnlUsd: -10,
        s1WeekPnlUsd: -10,
      },
    });
    assert.equal(paperSelfLoss.allowed, false);
    assert.equal(paperSelfLoss.code, "DAILY_LOSS_KILL_SWITCH");
  });

  it("surfaces supervisor rejection via WARN logEvent and primaryBlocker on tryOpenPositionS1", async () => {
    resetInMemoryDbForTest();
    const uid = 9003;
    portfolioRiskSupervisor.updateBudgetConfig(uid, {
      totalCapitalUsd: 243.78,
      maxDirectionalExposurePct: 0.65,
    });
    // Trigger manual pause so tryOpenPositionS1 hits Supervisor rejection cleanly
    portfolioRiskSupervisor.setManualPauseAll(uid, true, "Test pause visibility");

    coinbaseBotManager.resetForTest();
    const engine = coinbaseBotManager.getBot(uid);
    const ok = await (engine as any).tryOpenPositionS1({
      mode: "paper",
      asset: "ETH",
      spec: DEFAULT_CFM_PRODUCT_SPECS.ETH,
      side: "LONG",
      execPrice: 1950,
      atr15m: 4.5,
      s1CapitalUsd: 109.7,
      book: {
        productId: DEFAULT_CFM_PRODUCT_SPECS.ETH.productId,
        bestBid: 1949.5,
        bestAsk: 1950.5,
        midPrice: 1950,
        spreadBps: 5.13,
        bidDepthTop5: 50,
        askDepthTop5: 50,
        updatedAtMs: Date.now(),
      },
      client: {} as any,
      nowSec: Math.floor(Date.now() / 1000),
    });

    assert.equal(ok, false);
    const status = engine.getStatus();
    assert.match(String(status.regimesByAsset.ETH?.primaryBlocker || ""), /MANUAL_PAUSE_ALL/);
    const warns = getRecentLogs(20, uid).filter(
      (l) => l.level === "WARN" && l.message.includes("MANUAL_PAUSE_ALL")
    );
    assert.equal(warns.length >= 1, true);
  });
});

describe("Dec 31 audit fixes: Ancla-OFI coverage denominator, gap filtering & poll inFlight guard", () => {
  it("excludes discarded REST ticks from brtiRealCoveragePct denominator and filters unused feeds from dataGapsTotal", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-audit-test-"));
    try {
      const engine = new AnclaFase2PaperEngine({
        recorder: { dataDir: tmpDir },
      });
      // Simulate BRTI_REAL active on recorder
      (engine.recorder as any).indexMode = "BRTI_REAL";
      (engine.recorder as any).approvalEligible = true;

      const t0 = Date.now();
      for (let i = 0; i < 10; i++) {
        const ts = t0 + i * 1_000;
        (engine as any).onIndexTick({
          event_type: "index_tick",
          boot_id: "test",
          recv_ts_ms: ts,
          exchange_ts_ms: ts - 20,
          clock_skew_ms: 20,
          asset: "BTC",
          value: 90_000 + i,
          avg_60s_value: 90_000,
          source: "KALSHI_WS_CFBENCHMARKS_1S",
        });
        // Interleaved 60s REST tick while WS is fresh (<10s) -> must NOT dilute denominator
        (engine as any).onIndexTick({
          event_type: "index_tick",
          boot_id: "test",
          recv_ts_ms: ts + 200,
          exchange_ts_ms: null,
          clock_skew_ms: null,
          asset: "BTC",
          value: 90_000,
          avg_60s_value: 90_000,
          source: "KALSHI_CF_BRTI_60S_AVG_REST",
        });
      }

      // Gaps on unused coinbase_perp_ws & redundant kalshi_live_data must NOT inflate dataGapsTotal
      const mkGap = (feed_id: string) => ({
        event_type: "data_gap" as const,
        boot_id: "test",
        recv_ts_ms: t0 + 15_000,
        feed_id,
        reason: "feed_silence_detected",
        gap_start_ms: t0,
        gap_end_ms: t0 + 15_000,
        gap_duration_ms: 15_000,
        threshold_ms: 10_000,
        resolved: false,
        affected_windows_15m: ["2026-12-31T04:00Z"],
        affected_windows_1h: ["2026-12-31T04Z"],
      });
      (engine as any).onDataGap(mkGap("coinbase_perp_ws"));
      (engine as any).onDataGap(mkGap("kalshi_live_data"));
      (engine as any).onDataGap(mkGap("kalshi_brti_ws")); // Critical feed: MUST count!

      const report = engine.buildReport(t0 + 20_000);
      assert.equal(report.day10Checkpoint.health.brtiRealCoveragePct, 100);
      assert.equal(report.day10Checkpoint.health.discardedRestIndexTicks, 10);
      assert.equal(report.day10Checkpoint.health.dataGapsTotal, 1);
      assert.equal(report.day10Checkpoint.health.nonCriticalDataGapsTotal, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents overlapping async poll invocations via runGuardedPoll inFlight guard", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-poll-guard-"));
    try {
      const engine = new AnclaFase2PaperEngine({
        recorder: { dataDir: tmpDir },
      });
      (engine.recorder as any).running = true;

      let calls = 0;
      let release: (() => void) | null = null;
      const slowPoll = () =>
        new Promise<void>((resolve) => {
          calls += 1;
          release = resolve;
        });

      (engine.recorder as any).runGuardedPoll("kalshiL2", slowPoll);
      (engine.recorder as any).runGuardedPoll("kalshiL2", slowPoll);
      (engine.recorder as any).runGuardedPoll("kalshiL2", slowPoll);
      assert.equal(calls, 1, "overlapping ticks must be skipped while poll is inFlight");

      if (release) (release as () => void)();
      await new Promise((r) => setTimeout(r, 10));

      (engine.recorder as any).runGuardedPoll("kalshiL2", slowPoll);
      assert.equal(calls, 2, "next tick runs once previous poll completes");
      if (release) (release as () => void)();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Dec 31 audit fixes: Runtime stdout heartbeat", () => {
  it("emits formatted heartbeat line and enforces interval cooldown", () => {
    resetRuntimeMonitorForTest();
    const lines: string[] = [];
    const t0 = 1_700_000_000_000;

    const first = emitRuntimeHeartbeatIfDue({
      nowMs: t0,
      intervalMs: 15 * 60_000,
      lagMetrics: { enabled: true, mean_ms: 1.2, p50_ms: 1.0, p95_ms: 4.5, max_ms: 12.0 },
      heartbeatSummary: () => "kalshi=ON(ws=UP) ml=420ok/12pend cb=PAPER(last=04:15:00Z)",
      logger: (l) => lines.push(l),
    });
    assert.ok(first);
    assert.match(first!, /\[Runtime Heartbeat\].*lag_p95=4\.5ms \| kalshi=ON\(ws=UP\) ml=420ok\/12pend cb=PAPER/);

    const suppressed = emitRuntimeHeartbeatIfDue({
      nowMs: t0 + 5 * 60_000,
      intervalMs: 15 * 60_000,
      logger: (l) => lines.push(l),
    });
    assert.equal(suppressed, null);
    assert.equal(lines.length, 1);

    const second = emitRuntimeHeartbeatIfDue({
      nowMs: t0 + 16 * 60_000,
      intervalMs: 15 * 60_000,
      logger: (l) => lines.push(l),
    });
    assert.ok(second);
    assert.equal(lines.length, 2);
  });
});
