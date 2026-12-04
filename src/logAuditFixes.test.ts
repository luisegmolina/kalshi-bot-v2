import test from "node:test";
import assert from "node:assert/strict";
import {
  capEntryContractsToTrailingLockBuffer,
  computeTrailingEquityLockState,
} from "./riskLocks.js";
import {
  evaluateMidRoundBookDepthGuard,
  evaluateStrikeShieldDecision,
  reconcileLiveAndMarketQuotes,
  shouldSkipMlPinnedOrClosedBook,
} from "./botEngine.js";
import {
  getRecentLogs,
  getMlDatasetRecords,
  getPendingMlDatasetTickers,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
} from "./database.js";
import {
  resetMlBackfillNotFoundCache,
  runMlOutcomeBackfill,
} from "./mlBackfill.js";
import { MARKET_SPECIALIZED_PROFILES } from "./presets.js";
import {
  AI_FALLBACK_MODEL_NAME,
  AI_MODEL_NAME,
  generateStructuredJsonWithRetry,
  resetAiModelHealth,
} from "./aiTrader.js";

const MODEL_PROBS = {
  ensemble: 0.62,
  gbm_classic: 0.6,
  parkinson_drift: 0.61,
  student_t_jumps: 0.63,
  mean_reversion_ou: 0.64,
};

test("Trailing Equity Lock formats negative gap PnL cleanly (no +$-50.84) and caps new trade risk to floor buffer", () => {
  const snap = computeTrailingEquityLockState({
    enabled: true,
    activateAtUsd: 25,
    keepPct: 70,
    storedPeakTodayUsd: 48.47,
    currentPnlOverrideUsd: -50.84,
  });
  assert.equal(snap.triggered, true);
  assert.ok(!snap.label_es.includes("+$-"), `Must never emit +$- formatting, got: ${snap.label_es}`);
  assert.ok(snap.label_es.includes("-$50.84"), `Expected -$50.84 in Spanish label, got: ${snap.label_es}`);
  assert.ok(snap.label_es.toLowerCase().includes("pérdida"), `Expected loss indicator, got: ${snap.label_es}`);
  assert.ok(!snap.label_en.includes("+$-"), `Must never emit +$- formatting, got: ${snap.label_en}`);

  // Armed lock at peak +$48.47 (floor +$33.93 -> buffer $14.54) must cap an 86c Pre-Endgame bet so it cannot wipe out the day
  const armedSnap = computeTrailingEquityLockState({
    enabled: true,
    activateAtUsd: 25,
    keepPct: 70,
    storedPeakTodayUsd: 48.47,
    currentPnlOverrideUsd: 48.47,
  });
  assert.equal(armedSnap.armed, true);
  assert.equal(armedSnap.triggered, false);
  const capped = capEntryContractsToTrailingLockBuffer({
    lockSnapshot: armedSnap,
    desiredContracts: 113,
    maxLossPerContractUsd: 0.87,
    isEndgame: true,
  });
  assert.equal(capped.capped, true);
  assert.ok(capped.contracts <= 15 && capped.contracts >= 10, `Expected 10-15 contracts max, got ${capped.contracts}`);
  assert.ok(capped.contracts * 0.87 < armedSnap.buffer_to_floor_usd, "Worst-case loss must stay inside trailing floor buffer");
});

test("reconcileLiveAndMarketQuotes prevents crossed books when live one-sided orderbook merges with stale /markets fallback", () => {
  // Exact production bug from event #15564 (KXDOGE15M): live yes_bid=99/no_ask=1 + stale fallback yes_ask=74/no_bid=26
  const merged = reconcileLiveAndMarketQuotes(
    { yes_bid: 99, yes_ask: null, no_bid: null, no_ask: 1 },
    { yes_bid: 72, yes_ask: 74, no_bid: 26, no_ask: 28 }
  );
  assert.equal(merged.yes_bid, 99);
  assert.equal(merged.no_ask, 1);
  assert.equal(merged.yes_ask, null, "Stale crossed yes_ask=74 must be discarded");
  assert.equal(merged.no_bid, null, "Stale crossed no_bid=26 must be discarded");

  // Healthy two-sided live book passes untouched
  const healthy = reconcileLiveAndMarketQuotes(
    { yes_bid: 54, yes_ask: 56, no_bid: 44, no_ask: 46 },
    { yes_bid: 50, yes_ask: 52, no_bid: 48, no_ask: 50 }
  );
  assert.deepEqual(healthy, { yes_bid: 54, yes_ask: 56, no_bid: 44, no_ask: 46 });
});

test("shouldSkipMlPinnedOrClosedBook filters 99c/1c pinned late books and empty off-session books", () => {
  assert.equal(
    shouldSkipMlPinnedOrClosedBook(
      "late",
      { yes_bid: 99, yes_ask: 99, no_bid: 1, no_ask: 1 },
      "orderbook"
    ),
    true
  );
  assert.equal(
    shouldSkipMlPinnedOrClosedBook(
      "late",
      { yes_bid: 99, yes_ask: null, no_bid: null, no_ask: 1 },
      "orderbook"
    ),
    true
  );
  assert.equal(
    shouldSkipMlPinnedOrClosedBook(
      "early",
      { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
      "empty"
    ),
    true
  );
  assert.equal(
    shouldSkipMlPinnedOrClosedBook(
      "late",
      { yes_bid: 88, yes_ask: 90, no_bid: 10, no_ask: 12 },
      "orderbook"
    ),
    false
  );
});

test("ML hourly invalid-quote ERROR alarm requires >= 5 hourly samples (eliminates false 1/1 100% errors)", () => {
  resetInMemoryDbForTest();
  // Insert a single invalid row in an hour -> should NOT emit ERROR log
  recordMlDatasetSnapshot({
    ticker: "KXBTC15M-26DEC011515-15",
    series_ticker: "KXBTC15M",
    round_id: "KXBTC15M-26DEC011515-15",
    phase_bucket: "mid",
    close_time: "2026-12-01T15:15:00.000Z",
    captured_at: "2026-12-01T15:05:00.000Z",
    target_price: 90_000,
    yes_is_above: true,
    spot_price: 90_050,
    features: Array.from({ length: 14 }, () => 0),
    model_probs: MODEL_PROBS,
    quotes: { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
    seconds_left: 600,
  });
  const errorsAfterOne = getRecentLogs(50, 1).filter(
    (l) => l.level === "ERROR" && l.message.includes("ML dataset:")
  );
  assert.equal(errorsAfterOne.length, 0, "Single 1/1 invalid row must not trigger hourly 100% ERROR alarm");

  // Once hour accumulates >= 5 snapshots with >5% invalid, ERROR alarm SHOULD fire
  for (let i = 0; i < 4; i++) {
    recordMlDatasetSnapshot({
      ticker: `KXBTC15M-26DEC011515-T${i}`,
      series_ticker: "KXBTC15M",
      round_id: `KXBTC15M-26DEC011515-T${i}`,
      phase_bucket: "mid",
      close_time: "2026-12-01T15:15:00.000Z",
      captured_at: `2026-12-01T15:06:0${i}.000Z`,
      target_price: 90_000,
      yes_is_above: true,
      spot_price: 90_050,
      features: Array.from({ length: 14 }, () => 0),
      model_probs: MODEL_PROBS,
      quotes: { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
      seconds_left: 540,
    });
  }
  const errorsAfterFive = getRecentLogs(50, 1).filter(
    (l) => l.level === "ERROR" && l.message.includes("ML dataset:")
  );
  assert.equal(errorsAfterFive.length, 1, "Genuine >=5-sample >5% corruption must emit hourly ERROR alarm once");
});

test("ML backfill retires permanently missing Kalshi HTTP 404 tickers after 2 misses (stops infinite loop)", async () => {
  resetInMemoryDbForTest();
  resetMlBackfillNotFoundCache();
  recordMlDatasetSnapshot({
    ticker: "KXINX15M-26DEC010945-45",
    series_ticker: "KXINX15M",
    round_id: "KXINX15M-26DEC010945-45",
    phase_bucket: "mid",
    close_time: "2026-12-01T09:45:00.000Z",
    captured_at: "2026-12-01T09:38:00.000Z",
    target_price: 6000,
    yes_is_above: true,
    spot_price: 6002,
    features: Array.from({ length: 14 }, () => 0),
    model_probs: MODEL_PROBS,
    quotes: { yes_bid: 54, yes_ask: 56, no_bid: 44, no_ask: 46 },
    seconds_left: 420,
  });

  const throw404 = async () => {
    throw new Error('Kalshi HTTP 404: {"error":{"code":"not_found"}}');
  };

  // Pass 1: records transient error (1st miss)
  const p1 = await runMlOutcomeBackfill(throw404);
  assert.equal(p1.errors.length, 1);
  assert.equal(getPendingMlDatasetTickers(10).length, 1);

  // Pass 2: 2nd consecutive 404 retires ticker cleanly as kalshi_not_found
  const p2 = await runMlOutcomeBackfill(throw404);
  assert.equal(p2.errors.length, 0);
  assert.deepEqual(p2.skipped_not_found, ["KXINX15M-26DEC010945-45"]);
  assert.equal(getPendingMlDatasetTickers(10).length, 0, "Retired 404 ticker must no longer be polled");

  // Outcome stays null so ML training never treats a missing ticker as YES or NO
  const rec = getMlDatasetRecords().find((r) => r.ticker === "KXINX15M-26DEC010945-45");
  assert.equal(rec?.outcome_yes, null);
  assert.equal(rec?.resolution_source, "kalshi_not_found");
});

test("Thin-book Ask+Bid liquidity guard blocks Ask=1 ct entries on HYPE/DOGE and profiles enforce depth floors", () => {
  assert.ok((MARKET_SPECIALIZED_PROFILES.KXHYPE15M?.min_exit_book_depth ?? 0) >= 35);
  assert.ok((MARKET_SPECIALIZED_PROFILES.KXDOGE15M?.min_exit_book_depth ?? 0) >= 40);

  // Reproduces log #10872: KXHYPE15M with deep Bid (50 ct) but Ask depth = 1 ct -> BLOCKED
  const thinAsk = evaluateMidRoundBookDepthGuard({
    orderbook: {
      yes_levels: [[50, 50]],
      no_levels: [[48, 1]], // YES Ask depth = 1 ct
    },
    side: "yes",
    contracts: 15,
    minExitBookDepth: 35,
    minAskEntryDepth: 10,
  });
  assert.equal(thinAsk.allowed, false);
  assert.equal(thinAsk.entryAskDepth, 1);

  // Deep two-sided book passes
  const liquidBook = evaluateMidRoundBookDepthGuard({
    orderbook: {
      yes_levels: [[50, 45], [49, 25]],
      no_levels: [[48, 30], [47, 40]],
    },
    side: "yes",
    contracts: 15,
    minExitBookDepth: 35,
    minAskEntryDepth: 10,
  });
  assert.equal(liquidBook.allowed, true);
});

test("Strike Shield bypasses losing-target micro-noise hold on catastrophic collapse (>= SL + 6c)", () => {
  const nowMs = Date.now();
  const ticker = "KXHYPE15M-26DEC011030-30";
  // Losing target by -0.15x ATR AND collapsed -24c below entry (SL is 16c, so drop >= 16+6=22c) -> MUST NOT hold SL!
  const collapse = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 55, sl_cents: 16 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker,
      spotPrice: 34.98,
      targetPrice: 35.0,
      yesIsAbove: true,
      atrPct: 0.35,
      atrScale: 1.0,
      updatedMs: nowMs,
    },
    minutesLeft: 6.5,
    currentBid: 31, // -24c drop (>= 16 + 6)
    ticker,
    slCents: 16,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(collapse.overrideTrigger, "SL");
  assert.equal(collapse.shielded, false);
});

test("Gemini 4 requests omit deprecated temperature parameter while flash-lite primary keeps temperature", async () => {
  assert.equal(AI_MODEL_NAME, "gemini-3.1-flash-lite", "Primary model must default directly to gemini-3.1-flash-lite");
  const prevEnvModel = process.env.GEMINI_MODEL;
  process.env.GEMINI_MODEL = "gemini-4-hydrogen";
  resetAiModelHealth();
  try {
    const seenConfigs: Array<{ model: string; hasTemp: boolean }> = [];
    await generateStructuredJsonWithRetry(null, "ping", {}, {
      sleep: async () => {},
      invoker: async ({ model, config }) => {
        seenConfigs.push({ model, hasTemp: Object.prototype.hasOwnProperty.call(config, "temperature") });
        if (model === "gemini-4-hydrogen") {
          throw new Error("503 temporary");
        }
        return { text: '{"ok":true}' };
      },
    });
    assert.equal(seenConfigs[0].model, "gemini-4-hydrogen");
    assert.equal(seenConfigs[0].hasTemp, false, "gemini-4-* must NOT pass deprecated temperature param");
    assert.equal(seenConfigs[1].model, AI_FALLBACK_MODEL_NAME);
    assert.equal(seenConfigs[1].hasTemp, true, "non-gemini-4 models may pass temperature");
  } finally {
    if (prevEnvModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevEnvModel;
    resetAiModelHealth();
  }
});
