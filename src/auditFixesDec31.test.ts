import assert from "node:assert/strict";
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

    // A later call past staleLockMs breaks the stale lock and resolves cleanly
    const recovered = await runMlOutcomeBackfill(
      async () => "no",
      { probeTimeoutMs: 1_000, passTimeoutMs: 5_000, staleLockMs: 500, nowMs: t0 + 1_000 }
    );

    assert.equal(recovered.recovered_stale_lock, true);
    assert.equal(recovered.resolved, 1);
    assert.deepEqual(recovered.resolved_tickers, ["KXBTC15M-STALE"]);

    // Cleanly release the simulated hung pass so no dangling promises remain
    if (releaseHung) (releaseHung as (v: MlBackfillOutcome) => void)(null);
    await hungPass.catch(() => {});
    resetMlBackfillStateForTest();
  });

  it("skips future-close markets and deprioritizes 45 stuck unsettled tickers so newly closed tickers are never starved", async () => {
    resetInMemoryDbForTest();
    resetMlBackfillStateForTest();

    const nowMs = Date.parse("2026-12-31T04:15:00.000Z");
    // Seed 45 old stuck/unsettled maintenance-window tickers (exceeding limit=40)
    for (let i = 0; i < 45; i++) {
      const hh = String(Math.floor(i / 4)).padStart(2, "0");
      const mm = String((i % 4) * 15).padStart(2, "0");
      seedSnapshot(
        `KXBTC15M-STUCK-${String(i).padStart(2, "0")}`,
        `2026-12-30T${hh}:${mm}:00.000Z`,
        `2026-12-30T${hh}:${mm}:30.000Z`
      );
    }
    // Seed 1 still-open future market
    seedSnapshot("KXBTC15M-FUTURE-OPEN", "2026-12-31T04:10:00.000Z", "2026-12-31T04:30:00.000Z");
    // Seed 2 newly closed settled markets behind the 45 stuck tickers
    seedSnapshot("KXBTC15M-NEW-1", "2026-12-31T03:45:00.000Z", "2026-12-31T04:00:00.000Z");
    seedSnapshot("KXBTC15M-NEW-2", "2026-12-31T04:00:00.000Z", "2026-12-31T04:14:00.000Z");

    const fetcher = async (ticker: string): Promise<MlBackfillOutcome> => {
      if (ticker.startsWith("KXBTC15M-NEW-")) return "yes";
      return null; // Stuck maintenance tickers stay unsettled
    };

    // Pass 1 probes first 40 stuck tickers and places them on cooldown
    const pass1 = await runMlOutcomeBackfill(fetcher, { limit: 40, maxProbes: 40, nowMs });
    assert.equal(pass1.skipped_future_close, 1);
    assert.equal(pass1.resolved, 0);
    assert.equal(pass1.skipped_not_settled.length, 40);

    // Pass 2 immediately reaches the remaining 5 stuck tickers AND both newly closed tickers!
    const pass2 = await runMlOutcomeBackfill(fetcher, { limit: 40, maxProbes: 40, nowMs: nowMs + 30_000 });
    assert.equal(pass2.resolved, 2);
    assert.deepEqual(pass2.resolved_tickers, ["KXBTC15M-NEW-1", "KXBTC15M-NEW-2"]);
  });
});

describe("Dec 31 audit fixes: Coinbase Paper execution blocker visibility", () => {
  it("surfaces CORRELATION_SHIELD_EXCEEDED via WARN logEvent and latestPrimaryBlocker instead of failing silently", async () => {
    resetInMemoryDbForTest();
    const uid = 9001;

    // Configure $243.78 CFM account (exact production capital where 65% shield = $158.46 < 1ct ETH $230 notional)
    const upd = portfolioRiskSupervisor.updateBudgetConfig(uid, {
      totalCapitalUsd: 243.78,
      maxDirectionalExposurePct: 0.65,
    });
    assert.equal(upd.ok, true);

    coinbaseBotManager.resetForTest();
    const engine = coinbaseBotManager.getBot(uid);
    const fakeClient = {} as any;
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
      client: fakeClient,
      nowSec: Math.floor(Date.now() / 1000),
    });

    assert.equal(ok, false);
    const status = engine.getStatus();
    assert.match(String(status.regimesByAsset.ETH?.primaryBlocker || ""), /CORRELATION_SHIELD_EXCEEDED/);
    const warns = getRecentLogs(20, uid).filter(
      (l) => l.level === "WARN" && l.message.includes("CORRELATION_SHIELD_EXCEEDED")
    );
    assert.equal(warns.length >= 1, true, "expected explicit WARN log for supervisor rejection");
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

    // Within cooldown: suppressed
    const suppressed = emitRuntimeHeartbeatIfDue({
      nowMs: t0 + 5 * 60_000,
      intervalMs: 15 * 60_000,
      logger: (l) => lines.push(l),
    });
    assert.equal(suppressed, null);
    assert.equal(lines.length, 1);

    // Past cooldown: emits again
    const second = emitRuntimeHeartbeatIfDue({
      nowMs: t0 + 16 * 60_000,
      intervalMs: 15 * 60_000,
      logger: (l) => lines.push(l),
    });
    assert.ok(second);
    assert.equal(lines.length, 2);
  });
});
