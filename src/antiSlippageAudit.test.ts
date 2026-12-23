import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  evaluateFreshEntryPrice,
  formatAntiSlippageBlockBreakdown,
  resolveEntrySideProbability,
} from "./executionOptimizer.js";
import { kalshiMakerFeeCents, kalshiTakerFeeCents } from "./marketAnalyzer.js";
import { TradingBot } from "./botEngine.js";
import { DEFAULT_COINBASE_USER_CONFIG, DEFAULT_CONFIG, getRecentLogs, initDb } from "./database.js";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";

initDb();

test("V2.184.0: evaluateFreshEntryPrice approves NO entries at 57c–64c Maker with initial edge >= 7c and single 1.75% Maker fee", () => {
  const cases = [
    { label: "57c Maker (2c spread)", noBid: 56, noAsk: 58, expectedEvalPx: 57, fairNoCents: 65.5 },
    { label: "57c Maker (1c spread)", noBid: 57, noAsk: 58, expectedEvalPx: 57, fairNoCents: 65.5 },
    { label: "60c Maker (2c spread)", noBid: 59, noAsk: 61, expectedEvalPx: 60, fairNoCents: 68.5 },
    { label: "64c Maker (2c spread)", noBid: 63, noAsk: 65, expectedEvalPx: 64, fairNoCents: 72.5 },
    { label: "64c Maker (1c spread)", noBid: 64, noAsk: 65, expectedEvalPx: 64, fairNoCents: 72.5 },
  ];

  for (const c of cases) {
    const expectedFee = kalshiMakerFeeCents(c.expectedEvalPx);
    const initialMakerEdge = Number((c.fairNoCents - c.expectedEvalPx - expectedFee).toFixed(1));
    assert.ok(initialMakerEdge >= 7.0, `${c.label}: initial Maker edge (${initialMakerEdge}c) must be >= 7.0c`);

    const guard = evaluateFreshEntryPrice({
      plannedAsk: c.noAsk,
      liveAsk: c.noAsk,
      liveBid: c.noBid,
      minPriceCents: 42,
      maxPriceCents: 66,
      maxSpreadCents: 6,
      fairSideCents: c.fairNoCents,
      minEdgeCents: 7,
      maxDriftCents: 2,
      maxDropCents: 5,
      isMakerPostOnly: true,
    });

    assert.equal(guard.allowed, true, `${c.label}: should pass anti-slippage, got ${guard.reason}`);
    assert.equal(guard.evalPriceCents, c.expectedEvalPx, `${c.label}: evalPriceCents must match Maker limit`);
    assert.equal(guard.isMakerApplied, true, `${c.label}: Maker 1.75% fee path must be applied`);
    assert.equal(guard.feeCents, expectedFee, `${c.label}: must apply exact 1.75% Maker fee once (no double fee)`);
    assert.equal(guard.freshEdgeCents, initialMakerEdge, `${c.label}: fresh edge must match initial edge 1-to-1`);
  }

  // Contrast: Taker IOC path uses liveAsk and exact 7% Taker fee once
  const takerGuard = evaluateFreshEntryPrice({
    plannedAsk: 58,
    liveAsk: 58,
    liveBid: 56,
    minPriceCents: 50,
    maxPriceCents: 66,
    maxSpreadCents: 6,
    fairSideCents: 68.0,
    minEdgeCents: 8,
    maxDriftCents: 1,
    maxDropCents: 5,
    isMakerPostOnly: false,
  });
  const expectedTakerFee = kalshiTakerFeeCents(58);
  assert.equal(takerGuard.allowed, true);
  assert.equal(takerGuard.evalPriceCents, 58);
  assert.equal(takerGuard.isMakerApplied, false);
  assert.equal(takerGuard.feeCents, expectedTakerFee);
  assert.equal(takerGuard.freshEdgeCents, Number((68.0 - 58 - expectedTakerFee).toFixed(1)));
});

test("V2.184.0: resolveEntrySideProbability never inverts YES/NO and preserves exact side fair cents", () => {
  assert.equal(
    resolveEntrySideProbability({ side: "no", fairYesCents: 34.0, fairNoCents: 66.0 }),
    0.66
  );
  assert.equal(
    resolveEntrySideProbability({ side: "yes", fairYesCents: 34.0, fairNoCents: 66.0 }),
    0.34
  );
  assert.equal(
    resolveEntrySideProbability({ side: "no", fairYesCents: null, fairNoCents: null, probModelsFairYes: 0.27 }),
    0.73
  );
  assert.equal(
    resolveEntrySideProbability({ side: "no", fairYesCents: null, fairNoCents: null, probModelsEnsemble: 0.34 }),
    0.66
  );
});

test("V2.184.0: executeCandidateEntry KXETH15M NO 57c–64c Maker does NOT collapse to ~50% when legacy sprint2_calibrator_enabled=1", async () => {
  const uid = 99841;
  const bot = new TradingBot(uid);

  // Inject a flat legacy Sprint 2 Platt report (slope a=0.15, b=0.12) that previously crushed
  // raw NO fair 66%–73% (rawProbYes 0.34->0.27) down to ~49.4%–50.9% inside executeCandidateEntry!
  (bot as any).sprint2CalibrationCache = {
    tsMs: Date.now(),
    report: {
      status: "ready",
      totalSamples: 120,
      trainSamples: 84,
      testSamples: 36,
      minRequiredSamples: 30,
      bestMethod: "platt",
      metrics: {
        uncalibratedBrier: 0.25,
        plattBrier: 0.24,
        isotonicBrier: 0.25,
        bookBrier: 0.24,
        calibratedBrier: 0.24,
        beatsBook: false,
        promisedEvCentsAvg: 8,
        realizedEvCentsAvg: 0,
        evGapAbsCents: 8,
        meetsEvGapKpi: false,
        eceUncalibrated: 0.1,
        eceCalibrated: 0.05,
      },
      platt: { type: "platt", a: 0.15, b: 0.12, trainCount: 84 },
      isotonic: null,
      permutationTest: null,
    },
  };

  for (const scenario of [
    { ticker: "KXETH15M-26DEC230630-30", noBid: 56, noAsk: 58, makerPx: 57, fairNoCents: 66.0 },
    { ticker: "KXETH15M-26DEC230645-45", noBid: 63, noAsk: 65, makerPx: 64, fairNoCents: 73.0 },
  ]) {
    const makerFee = kalshiMakerFeeCents(scenario.makerPx);
    const initialEdgeNo = Number((scenario.fairNoCents - scenario.makerPx - makerFee).toFixed(1));
    assert.ok(initialEdgeNo >= 7.0);

    let placedMakerPrice = 0;
    const mockClient: any = {
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => ({
        source: "ws",
        summary: {
          yes_bid: 100 - scenario.noAsk,
          yes_ask: 100 - scenario.noBid,
          no_bid: scenario.noBid,
          no_ask: scenario.noAsk,
          yes_levels: [[100 - scenario.noAsk, 100]],
          no_levels: [[scenario.noBid, 100]],
        },
      }),
      placeRestingBuyOrder: async (_tk: string, side: string, count: number, priceCents: number) => {
        assert.equal(side, "no");
        placedMakerPrice = priceCents;
        return {
          order_id: `oid-${scenario.ticker}`,
          client_order_id: `cid-${scenario.ticker}`,
          filled: count,
          latency_ms: 8,
          response: { order: { order_id: `oid-${scenario.ticker}`, fill_count: count, status: "executed" } },
        };
      },
      placeMakerLimitOrder: async (_tk: string, side: string, count: number, priceCents: number) => {
        assert.equal(side, "no");
        placedMakerPrice = priceCents;
        return {
          order_id: `oid-${scenario.ticker}`,
          client_order_id: `cid-${scenario.ticker}`,
          filled: count,
          latency_ms: 8,
          response: { order: { order_id: `oid-${scenario.ticker}`, fill_count: count, status: "executed" } },
        };
      },
      getOrder: async () => ({ status: "executed", fill_count: 1, remaining_count: 0 }),
      cancelOrderFast: async () => ({ ok: true }),
      placeLimitOrder: async () => {
        throw new Error("Should have filled via Maker post_only without IOC fallback");
      },
      placeRestingSellOrder: async () => ({ order_id: "tp-none", latency_ms: 5 }),
    };

    const cfg: any = {
      ...DEFAULT_CONFIG,
      user_id: uid,
      mode: "demo",
      strategy_mode: "smart_15m_automaton",
      sizing_mode: "fixed_contracts",
      contracts_per_trade: 1,
      max_order_usd: 15,
      maker_entry: 1,
      smart_maker_first_enabled: 1,
      min_edge_cents: 7,
      edge_min_maker_cents: 7,
      anti_slippage_min_edge_cents: 7,
      sprint2_calibrator_enabled: 1, // legacy flag ON
      use_calibrated_prob_live: 0, // V2.181.0 live gate OFF
      tp_cents: 0,
      sl_cents: 18,
    };

    const spent = await (bot as any).executeCandidateEntry({
      client: mockClient,
      cfg,
      chosen: {
        series: "KXETH15M",
        ticker: scenario.ticker,
        minutesLeft: 8.5,
        yesBid: 100 - scenario.noAsk,
        yesAsk: 100 - scenario.noBid,
        noBid: scenario.noBid,
        noAsk: scenario.noAsk,
        obFetchedAtMs: Date.now(),
        obSummary: {
          yes_bid: 100 - scenario.noAsk,
          yes_ask: 100 - scenario.noBid,
          no_bid: scenario.noBid,
          no_ask: scenario.noAsk,
          yes_levels: [[100 - scenario.noAsk, 100]],
          no_levels: [[scenario.noBid, 100]],
        },
        analysis: {
          decision: "no",
          fair_yes_cents: Number((100 - scenario.fairNoCents).toFixed(1)),
          fair_no_cents: scenario.fairNoCents,
          edge_yes_cents: -12.0,
          edge_no_cents: initialEdgeNo,
          prob_models: {
            fair_prob_yes: (100 - scenario.fairNoCents) / 100,
            ensemble: (100 - scenario.fairNoCents) / 100,
            ml_local: 0.51,
          },
          ml_local_prob_yes: 0.51,
          price: 2985.5,
          target_price: 2992.0,
          yes_is_above: true,
          atr_pct: 0.12,
          reason: "Test KXETH15M NO 57c-64c Maker parity",
        },
      },
      primarySeries: "KXBTC15M",
      multiScanEnabled: true,
      stratCur: "smart_15m_automaton",
      availableBalanceUsd: 100,
      remainingDailyUsd: 100,
      maxSpendCfg: 100,
      todaySpend: 0,
    });

    assert.ok(spent > 0, `${scenario.ticker}: Maker NO entry @ ${scenario.makerPx}c must execute, not block in anti-slippage`);
    assert.equal(placedMakerPrice, scenario.makerPx, `${scenario.ticker}: Maker order price must be ${scenario.makerPx}c`);
  }

  const funnel = (bot as any).automatonFunnel;
  assert.equal(funnel.blocked_by_anti_slippage, 0, "Zero false anti-slippage blocks expected");
  assert.equal(funnel.passed_anti_slippage, 2, "Both 57c and 64c NO Maker signals must pass anti-slippage");
});

test("V2.184.0: anti-slippage rejection log includes explicit edge_inicial, prob_usada, lado, ask_fresco, fee_cents, and edge_fresco", async () => {
  const uid = 99842;
  const bot = new TradingBot(uid);
  const ticker = "KXETH15M-26DEC230630-30";

  // Simulate genuine edge erosion on fresh book: planned NO 58c (fair 66c -> initial edge +8.6c),
  // fresh NO book jumped to bid=58, ask=60 (Maker limit 59c -> fresh edge 66 - 59 - 0.42 = +6.6c < 7.0c min!)
  const mockClient: any = {
    isWsConnected: () => true,
    getLiveOrderbookSummaryFast: async () => ({
      source: "ws",
      summary: {
        yes_bid: 40,
        yes_ask: 42,
        no_bid: 58,
        no_ask: 60,
        yes_levels: [[40, 100]],
        no_levels: [[58, 100]],
      },
    }),
  };

  const cfg: any = {
    ...DEFAULT_CONFIG,
    user_id: uid,
    mode: "demo",
    strategy_mode: "smart_15m_automaton",
    maker_entry: 1,
    smart_maker_first_enabled: 1,
    min_edge_cents: 7,
    edge_min_maker_cents: 7,
    anti_slippage_min_edge_cents: 7,
    use_calibrated_prob_live: 0,
  };

  const spent = await (bot as any).executeCandidateEntry({
    client: mockClient,
    cfg,
    chosen: {
      series: "KXETH15M",
      ticker,
      minutesLeft: 8.0,
      yesBid: 42,
      yesAsk: 44,
      noBid: 56,
      noAsk: 58,
      obFetchedAtMs: Date.now(),
      obSummary: {
        yes_bid: 42,
        yes_ask: 44,
        no_bid: 56,
        no_ask: 58,
        yes_levels: [[42, 100]],
        no_levels: [[56, 100]],
      },
      analysis: {
        decision: "no",
        fair_yes_cents: 34.0,
        fair_no_cents: 66.0,
        edge_yes_cents: -12.0,
        edge_no_cents: 8.6,
        prob_models: { fair_prob_yes: 0.34, ensemble: 0.34 },
        reason: "Test anti-slippage explicit breakdown log",
      },
    },
    primarySeries: "KXBTC15M",
    multiScanEnabled: true,
    stratCur: "smart_15m_automaton",
    availableBalanceUsd: 100,
    remainingDailyUsd: 100,
    maxSpendCfg: 100,
    todaySpend: 0,
  });

  assert.equal(spent, 0, "Genuine edge erosion below 7c min must still be blocked by anti-slippage");
  const events = getRecentLogs(20, uid);
  const blockEvt = events.find((e) => String(e.message || "").includes(`Protección anti-slippage en ${ticker} (NO)`));
  assert.ok(blockEvt, "Anti-slippage block event must be logged");

  const msg = String(blockEvt.message);
  assert.ok(msg.includes("edge_inicial=+8.6¢"), `Missing edge_inicial in: ${msg}`);
  assert.ok(msg.includes("prob_usada=66.0%"), `Missing prob_usada in: ${msg}`);
  assert.ok(msg.includes("lado=NO"), `Missing lado=NO in: ${msg}`);
  assert.ok(msg.includes("ask_fresco=60¢ (Maker@59¢)"), `Missing ask_fresco in: ${msg}`);
  assert.ok(msg.includes("fee_cents=0.42¢"), `Missing fee_cents in: ${msg}`);
  assert.ok(msg.includes("edge_fresco=+6.6¢"), `Missing edge_fresco in: ${msg}`);
  assert.ok(!msg.includes("+-"), `Must never emit +- duplicate sign: ${msg}`);
});

test("V2.184.0: formatAntiSlippageBlockBreakdown formats negative fresh edge cleanly without +-", () => {
  const formatted = formatAntiSlippageBlockBreakdown({
    edgeInicialCents: 7.5,
    probUsada: 0.66,
    lado: "no",
    askFrescoCents: 65,
    evalPriceCents: 64,
    feeCents: 0.4,
    edgeFrescoCents: -2.4,
    isMaker: true,
  });
  assert.equal(
    formatted,
    "edge_inicial=+7.5¢ | prob_usada=66.0% | lado=NO | ask_fresco=65¢ (Maker@64¢) | fee_cents=0.40¢ | edge_fresco=-2.4¢"
  );
  assert.ok(!formatted.includes("+-"));
});

test("V2.184.0: guardrails preserved (version 2.184.0 synced, edge_min not lowered, lot sizes not raised, Coinbase stays PAPER)", () => {
  const versionTxt = fs.readFileSync(path.resolve(process.cwd(), "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  assert.equal(versionTxt, "2.185.0");
  assert.equal(pkg.version, "2.185.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.185.0");

  assert.equal(Number(DEFAULT_CONFIG.edge_min_maker_cents), 7, "edge_min_maker_cents must stay at 7c");
  assert.equal(Number(DEFAULT_CONFIG.edge_min_taker_cents), 8, "edge_min_taker_cents must stay at 8c");
  assert.ok(Number(DEFAULT_CONFIG.min_edge_cents) >= 6, "min_edge_cents must not be lowered");
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper", "Coinbase must stay in PAPER mode");
});
