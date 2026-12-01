import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_CONFIG, type BotConfig } from "./database.js";
import {
  ADMIN_PERSONAL_CONFIG_PRESET,
  MARKET_SPECIALIZED_PROFILES,
  PRESETS_CFG,
  resolveMarketSpecializedConfig,
} from "./presets.js";
import { resolveEffectiveDailyRiskLocks } from "./riskLocks.js";
import { evaluateMidRoundGammaStrikeGate } from "./quantBoosters.js";
import { preRoundContext, type Candle } from "./marketAnalyzer.js";
import { computeAllProbModels, type ProbCandle } from "./probModels.js";
import {
  evaluateRoundPhaseTimeline,
  resolveMonotonicRoundMinutesLeft,
} from "./whatIfSimulator.js";

function makeSyntheticCandles(
  count: number,
  startPrice: number,
  stepPct: number
): Candle[] {
  const out: Candle[] = [];
  let px = startPrice;
  const nowSec = Math.floor(Date.now() / 1000) - count * 60;
  for (let i = 0; i < count; i++) {
    const open = px;
    const close = Number((px * (1 + stepPct / 100)).toFixed(6));
    const high = Math.max(open, close) * (1 + Math.abs(stepPct) / 250 + 0.0001);
    const low = Math.min(open, close) * (1 - Math.abs(stepPct) / 250 - 0.0001);
    out.push({
      ts: (nowSec + i * 60) * 1000,
      open,
      high,
      low,
      close,
      volume: 100,
    });
    px = close;
  }
  return out;
}

test("Bottleneck Audit #1: Auto-scaled daily locks separate gross notional spend from 4.5% daily loss cap", () => {
  const autoCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    auto_scale_daily_locks: 1,
    max_daily_spend_usd: 500,
    max_daily_loss_usd: 100,
  };

  // On a $435 balance, 4.5% daily loss is ~$19.58, while daily notional spend turnover
  // must stay proportional (~65% = $282.75) instead of collapsing to $19.58 (which halted trading after 1 trade).
  const locks = resolveEffectiveDailyRiskLocks(autoCfg, 435);
  assert.equal(locks.auto_scaled, true);
  assert.ok(locks.max_daily_loss_usd >= 18 && locks.max_daily_loss_usd <= 21);
  assert.ok(
    locks.max_daily_spend_usd >= 250,
    `Expected daily notional spend cap >= $250 on $435 balance, got $${locks.max_daily_spend_usd}`
  );
  assert.ok(
    locks.max_daily_spend_usd > locks.max_daily_loss_usd * 8,
    "Gross daily spend budget must not collapse to daily loss cap"
  );

  // Explicit ADMIN_PERSONAL_CONFIG_PRESET must allow multiple $200 orders per day (not $250 cap!)
  assert.ok(
    Number(ADMIN_PERSONAL_CONFIG_PRESET.max_daily_spend_usd) >=
      Number(ADMIN_PERSONAL_CONFIG_PRESET.order_size_usd) * 5,
    "Personal preset max_daily_spend_usd must support multiple intraday trades"
  );
});

test("Bottleneck Audit #2: Mid-Round Gamma & Strike Shield removes 6.0m/0.45x Catch-22 while keeping real late-gamma protection", () => {
  // 1) Phase 2 mid-round at 4.8m left with solid 0.30x ATR cushion -> ALLOWED under recalibrated 4.0m / 0.25x defaults
  const phase2Valid = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 4.8,
    minMidRoundMinutes: DEFAULT_CONFIG.midround_min_minutes,
    price: 100240,
    targetPrice: 100000,
    atrPct: 0.8, // 1 ATR = $800 -> $240 = 0.30x ATR
    minStrikeAtr: DEFAULT_CONFIG.midround_min_strike_atr,
  });
  assert.equal(phase2Valid.allowed, true, `Expected 4.8m / 0.30x ATR to pass, got: ${phase2Valid.reasonEs}`);

  // 2) Early opening phase at 11.5m left with 0.12x ATR cushion -> ALLOWED (effective floor 0.10x ATR)
  const earlyOpen = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 11.5,
    minMidRoundMinutes: DEFAULT_CONFIG.midround_min_minutes,
    price: 100096,
    targetPrice: 100000,
    atrPct: 0.8, // 0.12x ATR
    minStrikeAtr: DEFAULT_CONFIG.midround_min_strike_atr,
  });
  assert.equal(earlyOpen.allowed, true, `Expected 11.5m / 0.12x ATR early entry to pass, got: ${earlyOpen.reasonEs}`);

  // 3) Late gamma trap at 3.6m left -> STILL BLOCKED (< 4.0m)
  const lateGamma = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 3.6,
    minMidRoundMinutes: DEFAULT_CONFIG.midround_min_minutes,
    price: 100400,
    targetPrice: 100000,
    atrPct: 0.8,
    minStrikeAtr: DEFAULT_CONFIG.midround_min_strike_atr,
  });
  assert.equal(lateGamma.allowed, false);
  assert.ok(lateGamma.reasonEs.includes("Escudo Anti-Gamma Tardío"));

  // 4) Mid-round coin-flip glued to Strike at 6.5m (0.15x ATR < 0.25x ATR) -> STILL BLOCKED
  const coinFlip = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 6.5,
    minMidRoundMinutes: DEFAULT_CONFIG.midround_min_minutes,
    price: 100120,
    targetPrice: 100000,
    atrPct: 0.8, // 0.15x ATR
    minStrikeAtr: DEFAULT_CONFIG.midround_min_strike_atr,
  });
  assert.equal(coinFlip.allowed, false);
  assert.ok(coinFlip.reasonEs.includes("Escudo Anti-Strike"));
});

test("Bottleneck Audit #3: preRoundContext scales 30m momentum thresholds by atrScale so Forex detects real macro trends", () => {
  // Realistic EUR/USD 60-minute uptrend: +0.045% over 30m (~5 pips on 1.0850).
  // Previously unscaled >= 0.08% marked Forex as neutral nearly all day.
  const fxUpCandles = makeSyntheticCandles(45, 1.085, 0.0015);
  const fxUpCloses = fxUpCandles.map((c) => c.close);
  const fxCtx = preRoundContext(fxUpCandles, fxUpCloses, 0.22);
  assert.equal(
    fxCtx.bias,
    "yes",
    `Expected EUR/USD uptrend with atrScale=0.22 to classify as 'yes', got ${fxCtx.bias} (${fxCtx.label})`
  );

  // Flat noisy Forex session (+0.00005%/min) remains indecisive ('wait')
  const fxFlatCandles = makeSyntheticCandles(45, 1.085, 0.00005);
  const fxFlatCloses = fxFlatCandles.map((c) => c.close);
  const fxFlatCtx = preRoundContext(fxFlatCandles, fxFlatCloses, 0.22);
  assert.equal(fxFlatCtx.bias, "wait");
});

test("Bottleneck Audit #4: computeAllProbModels preserves real +6..+12c mispricings while dampening contango basis mirages", () => {
  const candles: ProbCandle[] = makeSyntheticCandles(30, 100000, 0.025).map((c) => ({
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));
  const spot = candles[candles.length - 1].close;
  // Spot comfortably above strike (+0.22% above strike, ~0.7x ATR), book underpricing YES at 62c/64c
  const strike = Number((spot * 0.9978).toFixed(2));
  const res = computeAllProbModels({
    price: spot,
    targetPrice: strike,
    candles,
    minutesLeft: 10.5,
    yesIsAbove: true,
    ema5: spot * 0.9997,
    ema15: spot * 0.9992,
    vwap: spot * 0.9994,
    rsi: 59,
    atrPct: 0.30,
    bbPos: 0.68,
    chg3mPct: 0.06,
    chg15mPct: 0.22,
    yesBid: 62,
    yesAsk: 64,
    noBid: 36,
    noAsk: 38,
    activeModel: "ensemble",
    basisProneFeed: false,
  });

  const yesProbCents = res.fair_prob_yes * 100;
  const edgeCents = yesProbCents - 64;
  assert.ok(
    edgeCents >= 5.5,
    `Expected liquid crypto mispricing to preserve >= +5.5c edge after calibrated shrinkage, got +${edgeCents.toFixed(1)}c (prob=${yesProbCents.toFixed(1)}c)`
  );

  // Basis-prone feed (e.g. Yahoo GC=F futures vs spot) still applies stronger book anchoring
  const basisRes = computeAllProbModels({
    price: spot,
    targetPrice: strike,
    candles,
    minutesLeft: 10.5,
    yesIsAbove: true,
    ema5: spot * 0.9997,
    ema15: spot * 0.9992,
    vwap: spot * 0.9994,
    rsi: 59,
    atrPct: 0.30,
    bbPos: 0.68,
    chg3mPct: 0.06,
    chg15mPct: 0.22,
    yesBid: 62,
    yesAsk: 64,
    noBid: 36,
    noAsk: 38,
    activeModel: "ensemble",
    basisProneFeed: true,
  });
  assert.ok(
    basisRes.fair_prob_yes < res.fair_prob_yes,
    "Basis-prone feed must remain more anchored to Kalshi book than clean spot feeds"
  );
});

test("Bottleneck Audit #5: Active profile hierarchy & specialized market profiles stay coherent and unblocked", () => {
  // Core LIVE active profiles unblocked from 8c/68c/6.0m/0.45x to 6c/72c/4.0m/0.25x
  for (const key of ["ai_hibrido", "ganar_ronda", "automata_15m"] as const) {
    const p = PRESETS_CFG[key];
    assert.equal(p.min_edge_cents, 6, `${key} min_edge_cents should be 6`);
    assert.equal(p.max_price_cents, 72, `${key} max_price_cents should be 72`);
    assert.equal(p.midround_min_minutes, 4.0, `${key} midround_min_minutes should be 4.0`);
    assert.equal(p.midround_min_strike_atr, 0.25, `${key} midround_min_strike_atr should be 0.25`);
  }

  // Defensive conservador remains strictly tighter than core active profiles
  assert.ok(
    Number(PRESETS_CFG.conservador.min_edge_cents) > Number(PRESETS_CFG.ai_hibrido.min_edge_cents),
    "conservador must require higher min_edge_cents than ai_hibrido"
  );
  assert.ok(
    Number(PRESETS_CFG.conservador.midround_min_minutes) > Number(PRESETS_CFG.ai_hibrido.midround_min_minutes),
    "conservador must enforce a wider gamma cutoff than ai_hibrido"
  );

  // Liquid majors unlocked to 6c while thin/contango markets keep strict guards
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXBTC15M.min_edge_cents, 6);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXETH15M.min_edge_cents, 6);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXEURUSD15M.min_edge_cents, 6);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXGOLD15M.min_edge_cents, 10);
  assert.equal(MARKET_SPECIALIZED_PROFILES.KXNEAR15M.min_edge_cents, 12);

  // resolveMarketSpecializedConfig honors liquid major 6c without silently lifting to 8c
  const btcResolved = resolveMarketSpecializedConfig(
    { user_id: 1, ...DEFAULT_CONFIG, ...PRESETS_CFG.ai_hibrido },
    "KXBTC15M"
  );
  assert.equal(btcResolved.min_edge_cents, 6);
});

test("Bottleneck Audit #6: 15m Round Phase Timeline stays strictly monotonic during the first 50s rollover (no random state jumps)", () => {
  // Simulated new 15-minute round starting at 12:15:00.000Z (closes at 12:30:00.000Z)
  const blockStartMs = Date.parse("2026-12-01T12:15:00.000Z");
  const activeCloseIso = "2026-12-01T12:30:00.000Z";
  const stalePrevCloseIso = "2026-12-01T12:15:00.000Z"; // expired previous round!
  const staleJustBeforeCloseIso = "2026-12-01T12:15:10.000Z"; // stale 0.08m endgame bleed!
  const nextPlusOneCloseIso = "2026-12-01T12:45:00.000Z"; // +29.5m next-next round!

  let prevMins = 15.01;
  for (let sec = 1; sec <= 55; sec++) {
    const nowMs = blockStartMs + sec * 1000;
    // Inject chaotic rollover payloads alternating every second (stale prev, null, +29m next, valid active)
    const closeCand =
      sec % 4 === 0
        ? stalePrevCloseIso
        : sec % 4 === 1
        ? null
        : sec % 4 === 2
        ? nextPlusOneCloseIso
        : sec % 7 === 0
        ? staleJustBeforeCloseIso
        : activeCloseIso;

    const minsLeft = resolveMonotonicRoundMinutesLeft({
      nowMs,
      closeTimeIso: closeCand,
      fallbackCloseTimeIso: stalePrevCloseIso,
    });

    assert.ok(
      minsLeft <= prevMins,
      `Round clock must be monotonically non-increasing at t+${sec}s (prev=${prevMins}, curr=${minsLeft})`
    );
    prevMins = minsLeft;

    const snap = evaluateRoundPhaseTimeline(minsLeft, 4.0);
    assert.equal(
      snap.phase_key,
      "opening_noise",
      `At t+${sec}s (${minsLeft}m left), phase MUST stay opening_noise, got ${snap.phase_key}`
    );
    assert.ok(snap.cursor_pct >= 0 && snap.cursor_pct <= 7.0);
  }

  // Full lifecycle boundaries with recalibrated 4.0m gamma start
  assert.equal(evaluateRoundPhaseTimeline(13.5, 4.0).phase_key, "phase1_open");
  assert.equal(evaluateRoundPhaseTimeline(5.0, 4.0).phase_key, "phase2_mid");
  assert.equal(evaluateRoundPhaseTimeline(4.0, 4.0).phase_key, "phase2_mid");
  assert.equal(evaluateRoundPhaseTimeline(3.5, 4.0).phase_key, "gamma_lock");
  assert.equal(evaluateRoundPhaseTimeline(2.1, 4.0).phase_key, "pre_endgame");
  assert.equal(evaluateRoundPhaseTimeline(1.0, 4.0).phase_key, "endgame_130");

  // Frontend timeline renderer uses single monotonic clock & dynamic segment widths (no transition-all jitter)
  const appProSrc = fs.readFileSync("public/app-pro.js", "utf8");
  const timelineHtml = fs.readFileSync("templates/partials/round-timeline.html", "utf8");
  assert.ok(appProSrc.includes("syncRoundTimelineSegmentWidths"), "app-pro.js must dynamically sync segment widths");
  assert.ok(appProSrc.includes("isAnalysisMatchingActiveRound"), "app-pro.js must suppress stale previous-round reason text");
  assert.ok(!appProSrc.includes("STATE.copilot?.minutes_left"), "app-pro.js must not read stale frozen STATE.copilot.minutes_left");
  assert.ok(timelineHtml.includes('id="roundTimelineSegPhase2"'), "round-timeline.html must expose dynamic segment IDs");
  assert.ok(!timelineHtml.includes("transition-all duration-500"), "roundTimelineCursor must not use transition-all");
});
