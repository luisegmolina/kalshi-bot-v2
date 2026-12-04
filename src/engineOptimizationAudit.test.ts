import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type BotConfig } from "./database.js";
import { PRESETS_CFG, resolveMarketSpecializedConfig, calcExitProtectionLevels } from "./presets.js";
import { extractAdaptivePresetPatch } from "./autoProfileSelector.js";
import { phaseTpSl } from "./marketAnalyzer.js";
import {
  evaluateLateGammaProfitLock,
  evaluateMidRoundGammaStrikeGate,
  evaluateRunnerBreakEvenTrigger,
} from "./quantBoosters.js";
import { evaluateFreshEntryPrice } from "./executionOptimizer.js";
import { evaluateExitProtectionState } from "./botEngine.js";

test("Engine Audit #1: Zero parameter overlap across active presets, resolveMarketSpecializedConfig & autoProfileSelector", () => {
  const activePresets = Object.values(PRESETS_CFG).filter(
    (p) => !p.hidden_from_catalog && p.recommendation_status === "live"
  );
  assert.ok(activePresets.length >= 5, "Expected at least 5 active LIVE presets");

  for (const preset of activePresets) {
    // 1. SL configured value must lie inside declared [sl_min_cents, sl_max_cents]
    const sl = Number(preset.sl_cents ?? 0);
    assert.ok(
      sl >= preset.sl_min_cents && sl <= preset.sl_max_cents,
      `Preset ${preset.key}: sl_cents=${sl} outside [${preset.sl_min_cents}, ${preset.sl_max_cents}]`
    );

    // 2. Time window bounds must be ordered & consistent
    const minM = Number(preset.min_minutes_left ?? 0);
    const maxM = Number(preset.max_minutes_left ?? 15);
    assert.ok(minM < maxM, `Preset ${preset.key}: min_minutes_left (${minM}) must be < max_minutes_left (${maxM})`);
    if (preset.strategy_mode !== "endgame_safe" && preset.strategy_mode !== "weekend_overreaction") {
      assert.ok(
        minM >= 2.5,
        `Mid-round preset ${preset.key} should not set contradictory min_minutes_left < 2.5 (got ${minM})`
      );
      const expectedMidMin =
        preset.key === "conservador" || preset.key === "micro"
          ? 4.5
          : preset.key === "automata_15m"
            ? 2.8
            : 4.0;
      const expectedMidAtr =
        preset.key === "conservador" || preset.key === "micro"
          ? 0.3
          : preset.key === "automata_15m"
            ? 0.15
            : 0.25;
      assert.equal(preset.midround_min_minutes, expectedMidMin, `Preset ${preset.key} should align midround_min_minutes to ${expectedMidMin}`);
      assert.equal(preset.midround_min_strike_atr, expectedMidAtr, `Preset ${preset.key} should align midround_min_strike_atr to ${expectedMidAtr}`);
    }

    // 3. Adaptive patch MUST carry midround gamma shield keys whenever defined on preset
    const patch = extractAdaptivePresetPatch(preset.key);
    if (preset.midround_min_minutes !== undefined) {
      assert.equal(
        patch.midround_min_minutes,
        preset.midround_min_minutes,
        `extractAdaptivePresetPatch(${preset.key}) must sync midround_min_minutes`
      );
      assert.equal(
        patch.midround_min_strike_atr,
        preset.midround_min_strike_atr,
        `extractAdaptivePresetPatch(${preset.key}) must sync midround_min_strike_atr`
      );
    }
  }

  // 4. resolveMarketSpecializedConfig preserves user strategies (smart_15m_automaton, round_winner, weekend_overreaction)
  const autoCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    ...PRESETS_CFG.automata_15m,
  };
  assert.equal(resolveMarketSpecializedConfig(autoCfg, "KXBTC15M").strategy_mode, "smart_15m_automaton");
  assert.equal(resolveMarketSpecializedConfig(autoCfg, "KXEURUSD15M").strategy_mode, "smart_15m_automaton");
  assert.equal(resolveMarketSpecializedConfig(autoCfg, "KXGBPUSD15M").strategy_mode, "smart_15m_automaton");

  const macroCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    ...PRESETS_CFG.ganar_ronda,
  };
  assert.equal(resolveMarketSpecializedConfig(macroCfg, "KXBTC15M").strategy_mode, "round_winner");
  assert.equal(resolveMarketSpecializedConfig(macroCfg, "KXGBPUSD15M").strategy_mode, "round_winner");

  // 5. Category-fallback series respect tighter user SL (conservador SL -14c is NOT inflated to -18c!)
  const defCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    ...PRESETS_CFG.conservador,
  };
  const gbpResolved = resolveMarketSpecializedConfig(defCfg, "KXGBPUSD15M");
  assert.equal(gbpResolved.sl_cents, 14, "Defensive SL -14c must not be widened to -18c on fallback FX series");
  assert.equal(gbpResolved.tp_cents, 16, "Defensive TP +16c must be preserved");
});

test("Engine Audit #2: phaseTpSl respects tighter configured TP/SL during active 15m window", () => {
  const [tpDef, slDef, lblDef] = phaseTpSl({ tp_cents: 16, sl_cents: 14 }, 9.5);
  assert.equal(tpDef, 16, "Active phase must not forcibly inflate TP from 16c to 18c");
  assert.equal(slDef, 14, "Active phase must not forcibly inflate SL from 14c to 16c");
  assert.ok(lblDef.includes("ACTIVA"));

  const [tpOpen, slOpen] = phaseTpSl({ tp_cents: 18, sl_cents: 16 }, 14.2);
  assert.equal(tpOpen, 12);
  assert.equal(slOpen, 10);

  const [tpFinal, slFinal] = phaseTpSl({ tp_cents: 18, sl_cents: 16 }, 2.0);
  assert.equal(tpFinal, 9);
  assert.equal(slFinal, 9);
});

test("Engine Audit #3: 15-minute window handoff between Opening, Mid-Round Gamma Shield, and Endgame 1:30 has zero gaps or conflicts", () => {
  // Phase 1 (11.0m): early breakout with 0.15x ATR clears the early-round unpinch (>= 0.10x ATR)
  const phase1Early = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "smart_15m_automaton",
    minutesLeft: 11.0,
    minMidRoundMinutes: 6.0,
    price: 100.18,
    targetPrice: 100.0,
    atrPct: 1.0,
    minStrikeAtr: 0.45,
  });
  assert.equal(phase1Early.allowed, true, "Clean 11.0m opening breakout >= 0.10x ATR should pass");

  // Phase 2 (7.5m): mid-round requires >= 0.45x ATR cushion
  const phase2Blocked = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 7.5,
    minMidRoundMinutes: 6.0,
    price: 100.25,
    targetPrice: 100.0,
    atrPct: 1.0,
    minStrikeAtr: 0.45,
  });
  assert.equal(phase2Blocked.allowed, false, "7.5m knife-edge 0.25x ATR < 0.45x must be blocked");

  const phase2Allowed = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 7.5,
    minMidRoundMinutes: 6.0,
    price: 100.60,
    targetPrice: 100.0,
    atrPct: 1.0,
    minStrikeAtr: 0.45,
  });
  assert.equal(phase2Allowed.allowed, true, "7.5m clear trend 0.60x ATR >= 0.45x must be allowed");

  // Phase 2b (<6.0m): Mid-round entries blocked to avoid gamma traps
  const lateMidBlocked = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: false,
    strategyMode: "smart_15m_automaton",
    minutesLeft: 4.8,
    minMidRoundMinutes: 6.0,
    price: 101.0,
    targetPrice: 100.0,
    atrPct: 1.0,
    minStrikeAtr: 0.45,
  });
  assert.equal(lateMidBlocked.allowed, false, "4.8m mid-round entry must wait for Endgame 1:30");

  // Phase 3 (1.4m): Endgame 1:30 bypasses mid-round cutoff cleanly
  const phase3Endgame = evaluateMidRoundGammaStrikeGate({
    enabled: true,
    isEndgame: true,
    strategyMode: "ai_quant_hybrid",
    minutesLeft: 1.4,
    minMidRoundMinutes: 6.0,
    price: 103.0,
    targetPrice: 100.0,
    atrPct: 1.0,
    minStrikeAtr: 0.45,
  });
  assert.equal(phase3Endgame.allowed, true, "Endgame 1:30 must pass cleanly at 1.4m");
});

test("Engine Audit #4: Runner 100c Break-Even prevents gap-down wipeouts after TP1 50% banks profit", () => {
  // 1. Standard pullback into +2c..+3c triggers BE
  const normalBe = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 2,
  });
  assert.equal(normalBe.shouldTriggerBe, true);

  // 2. Gap-down skipping +2c directly to +1c or 0c MUST STILL fire BE (fixes former diff>=2 bypass!)
  const gapPlusOne = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 1,
  });
  assert.equal(gapPlusOne.shouldTriggerBe, true, "Runner gap-down to +1c must trigger BE");

  const gapZero = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 0,
  });
  assert.equal(gapZero.shouldTriggerBe, true, "Runner gap-down to 0c must trigger BE");

  // 3. Gap-down to -2c WITH confirmed Strike loss (-0.25x ATR) exits immediately instead of riding to -16c SL
  const gapLostStrike = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: -2,
    hasFreshSpot: true,
    cushionAtr: -0.25,
  });
  assert.equal(gapLostStrike.shouldTriggerBe, true, "Runner at -2c losing Strike must exit before full SL");

  // 4. Gap-down to -2c while STILL WINNING Strike (+0.30x ATR) holds through 1-tick book noise
  const gapStillWinning = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: -2,
    hasFreshSpot: true,
    cushionAtr: 0.30,
  });
  assert.equal(gapStillWinning.shouldTriggerBe, false, "Runner at -2c still winning Strike holds through book noise");

  // 5. Healthy runner (+12c) keeps riding to 100c
  const healthyRunner = evaluateRunnerBreakEvenTrigger({
    isRunner100c: true,
    beArmed: true,
    hasExistingTrigger: false,
    diffCents: 12,
  });
  assert.equal(healthyRunner.shouldTriggerBe, false);
});

test("Engine Audit #5: Late-Round Fragile-Strike Profit Lock secures +6c+ net gains while letting runaway winners ride", () => {
  const t0 = 1_700_000_000_000;

  // 1. Runaway winner (+1.10x ATR cushion) with 1.8m left -> NEVER cut early!
  const runaway = evaluateLateGammaProfitLock({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: false,
    minutesLeft: 1.8,
    entryCents: 50,
    currentBid: 62,
    hasFreshSpot: true,
    cushionAtr: 1.10,
    prevLockTicks: 2,
    firstLockSeenMs: t0 - 3000,
    nowMs: t0,
  });
  assert.equal(runaway.triggerLock, false, "Safe >=0.45x ATR winner must ride to TP/settlement");

  // 2. Fragile winner (+0.20x ATR cushion, +9c unrealized profit, 1.8m left): tick 1 arms confirmation, tick 2 (>=1.4s) locks profit!
  const tick1 = evaluateLateGammaProfitLock({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: false,
    minutesLeft: 1.8,
    entryCents: 50,
    currentBid: 59,
    hasFreshSpot: true,
    cushionAtr: 0.20,
    nowMs: t0,
  });
  assert.equal(tick1.triggerLock, false, "First tick must wait for 2-tick confirmation");
  assert.equal(tick1.nextLockTicks, 1);

  const tick2 = evaluateLateGammaProfitLock({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: false,
    minutesLeft: 1.75,
    entryCents: 50,
    currentBid: 59,
    hasFreshSpot: true,
    cushionAtr: 0.20,
    prevLockTicks: tick1.nextLockTicks,
    firstLockSeenMs: tick1.nextFirstSeenMs,
    nowMs: t0 + 1_600,
  });
  assert.equal(tick2.triggerLock, true, "Second confirmed tick locks +9c gain before late-gamma flip");
  assert.ok(tick2.reasonEs.includes("CIERRE PROTECTOR GAMMA"));

  // 3. Never fires on Endgame, Runner 100c, protected manual, basis-prone delayed feeds, or small (<+6c) profit
  const basisSkipped = evaluateLateGammaProfitLock({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: true,
    minutesLeft: 1.6,
    entryCents: 50,
    currentBid: 60,
    hasFreshSpot: true,
    cushionAtr: 0.15,
    prevLockTicks: 3,
    firstLockSeenMs: t0 - 4000,
    nowMs: t0,
  });
  assert.equal(basisSkipped.triggerLock, false, "Basis-prone feeds must skip Late Gamma Profit Lock");

  const smallGainSkipped = evaluateLateGammaProfitLock({
    enabled: true,
    isEndgame: false,
    isRunner100c: false,
    isProtectedManual: false,
    isBasisProne: false,
    minutesLeft: 1.6,
    entryCents: 50,
    currentBid: 54,
    hasFreshSpot: true,
    cushionAtr: 0.15,
    prevLockTicks: 3,
    firstLockSeenMs: t0 - 4000,
    nowMs: t0,
  });
  assert.equal(smallGainSkipped.triggerLock, false, "Gain < +6c must not trigger taker profit lock");
});

test("Engine Audit #6: Edge-backed +2c drift tolerance unblocks high-EV entries while exit protection ladder stays strictly ordered", () => {
  // High-conviction +13c EV signal ticks +2c during Gemini latency (52c -> 54c, still +10c net edge >= 8c)
  const highEvDriftOk = evaluateFreshEntryPrice({
    plannedAsk: 52,
    liveAsk: 54,
    liveBid: 52,
    minPriceCents: 38,
    maxPriceCents: 68,
    maxSpreadCents: 4,
    fairSideCents: 66,
    minEdgeCents: 8,
    maxDriftCents: 2,
    maxDropCents: 5,
  });
  assert.equal(highEvDriftOk.allowed, true);
  assert.equal(highEvDriftOk.execAsk, 54);

  // Strict ordering across TP ladder (16c, 17c, 18c): 0 < beFloor < trailFloor < beArm < trailArm < tp
  for (const tp of [16, 17, 18, 20]) {
    const p = calcExitProtectionLevels(tp);
    assert.equal(p.enabled, true);
    assert.equal(p.trailEnabled, true);
    assert.ok(p.beFloor > 0 && p.beFloor < p.trailFloor, `TP ${tp}: beFloor (${p.beFloor}) < trailFloor (${p.trailFloor})`);
    assert.ok(p.trailFloor < p.beArm, `TP ${tp}: trailFloor (${p.trailFloor}) < beArm (${p.beArm})`);
    assert.ok(p.beArm < p.trailArm && p.trailArm < tp, `TP ${tp}: beArm (${p.beArm}) < trailArm (${p.trailArm}) < tp (${tp})`);

    const armed = evaluateExitProtectionState({
      tpCents: tp,
      slCents: 16,
      diffCents: p.trailArm,
      wasTrailArmed: false,
      wasBeArmed: false,
    });
    assert.equal(armed.trailArmed, true);
    assert.equal(armed.trigger, null);
  }
});
