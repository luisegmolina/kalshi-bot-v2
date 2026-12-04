import test from "node:test";
import assert from "node:assert/strict";
import {
  TradingBot,
  ML_LATE_MAX_SAMPLES_PER_ROUND,
  SCALE_OUT_50_MIN_CONTRACTS,
  calcFeeAwareBeFloorCents,
  classifyBottleneckReason,
  shouldLogClockDriftWarning,
  shouldSkipMlPinnedOrClosedBook,
  shouldUseScaleOut50,
} from "./botEngine.js";
import {
  FASE1_MAX_ENTRY_PRICE_CENTS,
  FASE1_MIN_MINUTES_LEFT,
  evaluateFase1EntryPriceCap,
  kalshiMakerFeeCents,
  kalshiTakerFeeCents,
} from "./marketAnalyzer.js";
import { evaluateRunnerBreakEvenTrigger } from "./quantBoosters.js";
import { PRESETS_CFG } from "./presets.js";
import { getMlDatasetRecords, resetInMemoryDbForTest } from "./database.js";

test("Fee-aware Break-Even floor guarantees strictly net-positive exits across entry prices and Runner +4c trigger", () => {
  for (const entry of [20, 35, 50, 65, 78, 88]) {
    const takerBe = calcFeeAwareBeFloorCents(entry, false);
    const makerBe = calcFeeAwareBeFloorCents(entry, true);

    assert.ok(takerBe - entry >= 4, `Taker BE at ${entry}c must be >= +4c (got ${takerBe}c)`);
    assert.ok(makerBe - entry >= 3, `Maker BE at ${entry}c must be >= +3c (got ${makerBe}c)`);

    const takerNet = takerBe - entry - kalshiTakerFeeCents(entry) - kalshiTakerFeeCents(takerBe);
    const makerNet = makerBe - entry - kalshiMakerFeeCents(entry) - kalshiTakerFeeCents(makerBe);
    assert.ok(takerNet > 0.5, `Taker BE net profit at ${entry}c must be >0.5c (got ${takerNet.toFixed(2)}c)`);
    assert.ok(makerNet > 0.5, `Maker BE net profit at ${entry}c must be >0.5c (got ${makerNet.toFixed(2)}c)`);
  }

  // Runner 100c fires BE at +4c (locking fee-positive exit before dipping to +1c/+2c)
  const runnerPlus4 = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 4,
  });
  assert.equal(runnerPlus4.shouldTriggerBe, true);

  const runnerPlus5 = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 5,
  });
  assert.equal(runnerPlus5.shouldTriggerBe, false);
});

test("Scale-Out 50% disables on small positions (<10 contracts) and activates on >=10 contracts", () => {
  assert.equal(SCALE_OUT_50_MIN_CONTRACTS, 10);

  for (const smallQty of [2, 3, 5, 8, 9]) {
    assert.equal(
      shouldUseScaleOut50({
        enabled: true,
        isEndgame: false,
        tpCents: 18,
        contracts: smallQty,
        entryCents: 55,
      }),
      false,
      `Small position (${smallQty}ct) must collect 100% TP instead of splitting 50%`
    );
  }

  assert.equal(
    shouldUseScaleOut50({
      enabled: true,
      isEndgame: false,
      tpCents: 18,
      contracts: 10,
      entryCents: 55,
    }),
    true
  );

  // Disabled when Endgame, tp=0, config off, or entry > 82c
  assert.equal(shouldUseScaleOut50({ enabled: false, tpCents: 18, contracts: 12, entryCents: 55 }), false);
  assert.equal(shouldUseScaleOut50({ enabled: true, isEndgame: true, tpCents: 18, contracts: 12, entryCents: 55 }), false);
  assert.equal(shouldUseScaleOut50({ enabled: true, tpCents: 0, contracts: 12, entryCents: 55 }), false);
  assert.equal(shouldUseScaleOut50({ enabled: true, tpCents: 18, contracts: 12, entryCents: 84 }), false);
});

test("Fase 1 (>9.0m left) entry price cap blocks expensive >72c entries while preserving Fase 2 and Endgame", () => {
  assert.equal(FASE1_MIN_MINUTES_LEFT, 9.0);
  assert.equal(FASE1_MAX_ENTRY_PRICE_CENTS, 72);

  // Overpriced 73c+ entry in Fase 1 (>9.0m left) is blocked
  const blockedEarly = evaluateFase1EntryPriceCap({
    minutesLeft: 12.0,
    askCents: 73,
    maxPriceCents: 76,
    isEndgame: false,
    strategy: "ai_quant_hybrid",
  });
  assert.equal(blockedEarly.blocked, true);
  assert.equal(blockedEarly.effectiveMaxCents, 72);

  // 72c in Fase 1 is allowed (captures strong early breakout while blocking >72c overpaying)
  const okEarly = evaluateFase1EntryPriceCap({
    minutesLeft: 11.5,
    askCents: 72,
    maxPriceCents: 76,
    isEndgame: false,
    strategy: "smart_15m_automaton",
  });
  assert.equal(okEarly.blocked, false);

  // Fase 2 (<=9.0m left) allows up to configured max_price_cents (e.g. 74c <= 76c)
  const okMid = evaluateFase1EntryPriceCap({
    minutesLeft: 8.5,
    askCents: 74,
    maxPriceCents: 76,
    isEndgame: false,
    strategy: "ai_quant_hybrid",
  });
  assert.equal(okMid.blocked, false);

  // Endgame and manual orders are never blocked by Fase 1 cap
  assert.equal(
    evaluateFase1EntryPriceCap({
      minutesLeft: 12.0,
      askCents: 91,
      maxPriceCents: 95,
      isEndgame: true,
      strategy: "endgame_safe",
    }).blocked,
    false
  );

  // Core active presets enforce Hard SL18 and Smart Maker ON
  assert.equal(PRESETS_CFG.ai_hibrido.tp_cents, 18);
  assert.equal(PRESETS_CFG.ai_hibrido.sl_cents, 18);
  assert.equal(PRESETS_CFG.ai_hibrido.max_price_cents, 70);
  assert.equal(PRESETS_CFG.ai_hibrido.strike_shield_enabled, 1, "ai_hibrido strike_shield_enabled should be 1");
  assert.equal(PRESETS_CFG.automata_15m.tp_cents, 0, "automata_15m uses Hold-to-$1.00 Settlement ($0 exit fee)");
  assert.equal(PRESETS_CFG.automata_15m.sl_cents, 18, "automata_15m enforces Hard SL 18c");
  assert.equal(PRESETS_CFG.automata_15m.max_price_cents, 76);
  assert.equal(PRESETS_CFG.automata_15m.strike_shield_enabled, 0, "automata_15m keeps Hard SL -18c inviolable (strike_shield=0)");
  for (const key of ["ai_hibrido", "automata_15m"] as const) {
    const p = PRESETS_CFG[key];
    assert.equal(p.smart_maker_first_enabled, 1, `${key} smart_maker_first_enabled should be 1`);
  }
});

test("ML snapshot collector skips http_error / empty / illiquid one-sided books and caps late oversampling per round", () => {
  // 1) Pure filter checks
  assert.equal(
    shouldSkipMlPinnedOrClosedBook("mid", { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null }, "http_error"),
    true
  );
  assert.equal(
    shouldSkipMlPinnedOrClosedBook("early", { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null }, "orderbook"),
    true
  );
  // Illiquid off-session one-sided book (e.g. NATGAS/AUDUSD with only no_bid=40, no valid last_price) -> skipped
  assert.equal(
    shouldSkipMlPinnedOrClosedBook("mid", { yes_bid: null, yes_ask: 60, no_bid: 40, no_ask: null }, "complement", null),
    true
  );
  // Valid two-sided liquid BTC book -> kept
  assert.equal(
    shouldSkipMlPinnedOrClosedBook("mid", { yes_bid: 52, yes_ask: 54, no_bid: 46, no_ask: 48 }, "orderbook", 53),
    false
  );
  // Tight >=85c one-sided book -> valid & kept
  assert.equal(
    shouldSkipMlPinnedOrClosedBook("late", { yes_bid: 92, yes_ask: null, no_bid: null, no_ask: 8 }, "orderbook", 93),
    false
  );

  // 2) Per-round late cap (<= ML_LATE_MAX_SAMPLES_PER_ROUND)
  resetInMemoryDbForTest();
  try {
    const bot = new TradingBot(9101);
    const tk = "KXBTC15M-26DEC022200-00";
    const closeIso = new Date(Date.now() + 60_000).toISOString();
    const baseAnalysis = {
      price: 65200,
      decision: "wait",
      fair_yes_cents: 60,
      fair_no_cents: 40,
      spread_cents: 2,
      ml_features: Array(14).fill(0.5),
      prob_models: {
        ensemble: 0.6,
        gbm_classic: 0.58,
        parkinson_drift: 0.61,
        student_t_jumps: 0.59,
        mean_reversion_ou: 0.6,
      },
    };
    const ob = { yes_bid: 58, yes_ask: 60, no_bid: 40, no_ask: 42, yes_levels: [[58, 50]], no_levels: [[40, 50]] };
    const cfg = {
      min_edge_cents: 6,
      max_spread_cents: 4,
      min_price_cents: 38,
      max_price_cents: 70,
      sl_cents: 18,
      tp_cents: 18,
      strike_shield_enabled: 1,
    };

    // Call 10 times with advancing timestamps spaced > 5s apart via private map inspection
    for (let i = 0; i < 10; i++) {
      (bot as any).captureMlSnapshotFromAnalysis("KXBTC15M", tk, closeIso, 65100, true, 0.8, baseAnalysis, cfg, ob, {
        lastPriceCents: 59,
        obSource: "ws",
      });
    }
    const lateCountRecorded = (bot as any).lateMlSampleCountByRound.get(tk);
    assert.equal(lateCountRecorded, ML_LATE_MAX_SAMPLES_PER_ROUND);
    assert.ok(getMlDatasetRecords().filter((r) => r.ticker === tk).length <= ML_LATE_MAX_SAMPLES_PER_ROUND);
  } finally {
    resetInMemoryDbForTest();
  }
});

test("Clock-drift warning throttles stable compensated offsets to 1x/hour INFO while firing WARN on shifts or >10s", () => {
  const t0 = 1_700_000_000_000;

  // <= 3s drift: silent
  assert.equal(
    shouldLogClockDriftWarning({ clockOffsetMs: -2500, lastLoggedOffsetMs: 0, lastWarnMs: 0, nowMs: t0 }).shouldLog,
    false
  );

  // First detection >3s: WARN
  const first = shouldLogClockDriftWarning({ clockOffsetMs: -4200, lastLoggedOffsetMs: 0, lastWarnMs: 0, nowMs: t0 });
  assert.deepEqual(first, { shouldLog: true, level: "WARN" });

  // 10 minutes later, stable offset (-4500ms, delta 300ms): silent (no 5m WARN spam!)
  const stable10m = shouldLogClockDriftWarning({
    clockOffsetMs: -4500,
    lastLoggedOffsetMs: -4200,
    lastWarnMs: t0,
    nowMs: t0 + 10 * 60_000,
  });
  assert.equal(stable10m.shouldLog, false);

  // 61 minutes later, stable offset: INFO reminder
  const stable61m = shouldLogClockDriftWarning({
    clockOffsetMs: -4300,
    lastLoggedOffsetMs: -4200,
    lastWarnMs: t0,
    nowMs: t0 + 61 * 60_000,
  });
  assert.deepEqual(stable61m, { shouldLog: true, level: "INFO" });

  // 6 minutes later, routine 1.9s API/NTP jitter (-4200 -> -6100): SILENT (stops 5m WARN spam!)
  const minorJitter = shouldLogClockDriftWarning({
    clockOffsetMs: -6100,
    lastLoggedOffsetMs: -4200,
    lastWarnMs: t0,
    nowMs: t0 + 6 * 60_000,
  });
  assert.equal(minorJitter.shouldLog, false);

  // 16 minutes later, genuine >4.0s clock jump (-4200 -> -8500): WARN
  const shifted = shouldLogClockDriftWarning({
    clockOffsetMs: -8500,
    lastLoggedOffsetMs: -4200,
    lastWarnMs: t0,
    nowMs: t0 + 16 * 60_000,
  });
  assert.deepEqual(shifted, { shouldLog: true, level: "WARN" });

  // 6 minutes later, stably compensated -11.2s drift (delta 200ms): SILENT (no 5m WARN spam!)
  const steadyCompensated = shouldLogClockDriftWarning({
    clockOffsetMs: -11_200,
    lastLoggedOffsetMs: -11_000,
    lastWarnMs: t0,
    nowMs: t0 + 6 * 60_000,
  });
  assert.equal(steadyCompensated.shouldLog, false);

  // 31 minutes later, extreme >30s drift: WARN
  const severe = shouldLogClockDriftWarning({
    clockOffsetMs: -32_000,
    lastLoggedOffsetMs: -31_800,
    lastWarnMs: t0,
    nowMs: t0 + 31 * 60_000,
  });
  assert.deepEqual(severe, { shouldLog: true, level: "WARN" });
});

test("Bottleneck telemetry classifies rejection reasons and surfaces paper-blocked LIVE series cleanly", () => {
  assert.equal(classifyBottleneckReason("Autómata 15m [Fase 2]: esperando +EV y confluencia"), "low_edge");
  assert.equal(classifyBottleneckReason("CHOP / Target muy pegado (0.14x ATR)"), "strike_chop");
  assert.equal(classifyBottleneckReason("Gemini AI confianza IA 65% < 74%"), "ai_veto");
  assert.equal(classifyBottleneckReason("Ask 67c > max Fase 1 (#2017)"), "price_band");
  assert.equal(classifyBottleneckReason("Spread 6c > máximo 4c"), "spread_or_book");
  assert.equal(classifyBottleneckReason("Solo Paper/Demo en LIVE"), "paper_only_live");

  const bot = new TradingBot(9102);
  const t0 = 1_700_000_000_000;
  bot.resetBottleneckWindow(t0);
  bot.recordBottleneckReason("low_edge", 6);
  bot.recordBottleneckReason("paper_only_live", 3);
  bot.recordBottleneckReason("strike_chop", 1);
  bot.recordBottleneckScanTick(0, t0 + 4 * 60_000, "live");

  const snap = bot.getBottleneckTelemetry(t0 + 5 * 60_000);
  assert.equal(snap.scans, 1);
  assert.equal(snap.entries, 0);
  assert.equal(snap.total_rejections, 10);
  assert.equal(snap.top_reasons[0]?.code, "low_edge");
  assert.equal(snap.top_reasons[0]?.pct, 60);
  assert.equal(snap.top_reasons[1]?.code, "paper_only_live");
  assert.ok(snap.summary_es.includes("0 entradas"), `Expected 0 entradas summary, got: ${snap.summary_es}`);

  // Paper-blocked LIVE series must surface wait decision and retain explicit block_reason
  bot.lastMultiScan = [
    {
      series: "KXSOL15M",
      asset: "SOL",
      status: "open",
      ticker: "KXSOL15M-26DEC031200-00",
      minutes_left: 8.5,
      yes_ask: 56,
      no_ask: 46,
      spread_cents: 2,
      decision: "yes",
      best_side: "yes",
      best_edge_cents: 7.4,
      confluence_score: 5,
      regime: "TENDENCIA ALCISTA",
      live_paper_blocked: true,
      block_reason: "Solo Paper/Demo en LIVE (mid-round bloqueado)",
    },
  ];
  const liveScan = bot.getLiveMultiScan();
  assert.equal(liveScan[0]?.decision, "wait");
  assert.equal(liveScan[0]?.live_paper_blocked, true);
  assert.ok(liveScan[0]?.block_reason?.includes("Solo Paper/Demo"));

  // Regression: Spanish words ending in "-ia " (tendencia / confluencia) MUST NEVER misclassify as ai_veto!
  assert.equal(
    classifyBottleneckReason(
      "Autómata 15m [Fase 2 · 6.9m]: esperando +EV y confluencia (YES -0.8¢ / NO +0.6¢, TENDENCIA BAJISTA)."
    ),
    "low_edge"
  );
  assert.equal(
    classifyBottleneckReason(
      "Autómata 15m [Fase 1 · Apertura 11.4m]: esperando tendencia confirmada (EMA+VWAP+Ask 44–66¢, YES +1.1¢ / NO -2.3¢)."
    ),
    "trend_or_confluence"
  );
  assert.equal(
    classifyBottleneckReason(
      "Autómata 15m [Fase 1 · Apertura 11.4m]: esperando +EV y señal confirmada (Ask 44–66¢, YES +1.1¢ / NO -2.3¢)."
    ),
    "low_edge"
  );
  assert.equal(
    classifyBottleneckReason("Autómata 15m: volatilidad baja (ATR=0.032% < 0.040%). Esperando movimiento."),
    "low_volatility"
  );
  assert.equal(
    classifyBottleneckReason("IA VETÓ señal YES (WAIT 78%): agotamiento en techo."),
    "ai_veto"
  );
});

test("Entry bottleneck fix: smart_15m_automaton Fase 1 enters clean 2/3 breakout when 1 lagging indicator has not flipped yet", async () => {
  const { analyzeMarket, resolveEffectiveMinAtrPct } = await import("./marketAnalyzer.js");
  const { DEFAULT_CONFIG } = await import("./database.js");

  // Quiet BTC/ETH ATR floor remains active up to 4c normal spread
  assert.ok(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXBTC15M", configuredMinAtrPct: 0.04, atrScale: 1.0, spreadCents: 3 }) <= 0.025
  );
  assert.ok(
    resolveEffectiveMinAtrPct({ seriesTicker: "KXETH15M", configuredMinAtrPct: 0.04, atrScale: 1.0, spreadCents: 4 }) <= 0.026
  );

  // Reproduces live 20:02:41Z KXBTC15M @ 53c (+EV, 12.2m left): high-volume earlier bars inside the 15m VWAP window
  // keep 15m VWAP slightly above spot (~60180), while recent bars rally cleanly above Strike 60070 with EMA5 > EMA15
  // and positive 3m momentum (2/3 structural confirmation -> previously hard-blocked by 3/3 AND!).
  const startTs = Math.floor(Date.now() / 1000) - 65 * 60;
  const candles = Array.from({ length: 65 }, (_, i) => {
    let px = 60120;
    let vol = 1000;
    if (i < 50) {
      px = 60120 + (i % 4 - 1.5) * 10;
    } else if (i < 54) {
      // High-volume early 15m bars around 60215 pull 15m VWAP above 60175
      px = 60215;
      vol = 9000;
    } else if (i < 60) {
      // Brief pullback to 60105
      px = 60105 + (i - 54) * 3;
      vol = 900;
    } else {
      // Clean recovery above strike 60070 with EMA5 > EMA15 and positive 3m momentum
      px = 60126 + (i - 60) * 9;
      vol = 1100;
    }
    return {
      time: startTs + i * 60,
      open: Number((px - 6).toFixed(2)),
      high: Number((px + 20).toFixed(2)),
      low: Number((px - 20).toFixed(2)),
      close: Number(px.toFixed(2)),
      volume: vol,
    };
  });

  const res = await analyzeMarket({
    candles_override: candles,
    spot_override: 60162,
    spot_sources_override: 3,
    ticker: "KXBTC15M-26DEC031515-15",
    series_ticker: "KXBTC15M",
    target_price: 60070,
    yes_is_above: true,
    minutes_left: 12.2,
    yes_ask: 53,
    yes_bid: 52,
    no_ask: 48,
    no_bid: 47,
    balance_usd: 150,
    remaining_daily_usd: 100,
    skip_ai: true,
    cfg: {
      user_id: 1,
      ...DEFAULT_CONFIG,
      strategy_mode: "smart_15m_automaton",
      min_edge_cents: 5,
      max_spread_cents: 4,
      min_price_cents: 38,
      max_price_cents: 70,
      tp_cents: 18,
      sl_cents: 18,
    },
  });

  assert.ok(res.price < res.vwap, `Test setup expects price (${res.price}) < VWAP (${res.vwap}) to verify 2/3 confirmation`);
  assert.equal(
    res.decision,
    "yes",
    `smart_15m_automaton Fase 1 must enter clean +EV 2/3 breakout (got ${res.decision}: ${res.reason})`
  );
});

