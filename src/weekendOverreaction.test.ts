import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeAggressiveSlLimitPrice,
  computeSmartMakerEntryPrice,
  computeSpot2mMovePct,
  computeSpotWindowMovePct,
  computeWeekendOverreactionQty,
  evaluateWeekendOverreactionEntry,
  evaluateWeekendOverreactionExit,
  isInWeekendOverreactionWindow,
  maybeRecordWeekendBlockOpen,
  resolveWeekendSlOffsetCents,
  type WeekendBlockState,
} from "./weekendOverreaction.js";
import { classifyStrategyLabel } from "./analytics.js";
import { ADMIN_PERSONAL_CONFIG_PRESET, MARKET_SPECIALIZED_PROFILES, PRESETS_CFG } from "./presets.js";
import { sanitizeCustomPresetSettings, validateBotConfigInput } from "./configValidation.js";
import { DEFAULT_CONFIG, getConfig, saveConfig } from "./database.js";
import { extractAdaptivePresetPatch } from "./autoProfileSelector.js";
import { TradingBot } from "./botEngine.js";
import fs from "fs";

describe("Weekend Overreaction Mean-Reversion (Reversión Fin de Semana)", () => {
  it("preset reversion_finde exists and passes server config validation", () => {
    const preset = PRESETS_CFG.reversion_finde;
    assert.ok(preset, "reversion_finde preset must exist");
    assert.equal(preset.strategy_mode, "weekend_overreaction");
    assert.equal(preset.maker_entry, 1);
    assert.equal(preset.maker_timeout_sec, 12);
    assert.equal(preset.tp_cents, 18);
    assert.equal(preset.sl_cents, 8);
    assert.equal(preset.max_trades_per_market, 1);

    const errMsg = validateBotConfigInput({
      series_ticker: "KXBTC15M",
      ai_min_confidence: 65,
      ...(preset as any),
    });
    assert.equal(errMsg, null, errMsg || "");
  });

  it("computeSmartMakerEntryPrice avoids post_only rejection when spread is 1c and improves +1c when spread >= 2c", () => {
    assert.equal(computeSmartMakerEntryPrice(21, 22), 21); // spread 1c -> exact best_bid
    assert.equal(computeSmartMakerEntryPrice(20, 22), 21); // spread 2c -> best_bid + 1c
    assert.equal(computeSmartMakerEntryPrice(20, 23), 21); // spread 3c -> best_bid + 1c
  });

  it("computeWeekendOverreactionQty and computeAggressiveSlLimitPrice calculate exact floor contracts and bid-2c limit", () => {
    assert.equal(computeWeekendOverreactionQty(10, 20), 50); // $10 / $0.20 = 50 ct
    assert.equal(computeWeekendOverreactionQty(10, 22), 45); // floor($10 / $0.22) = 45 ct
    assert.equal(computeAggressiveSlLimitPrice(12), 10); // 12c - 2c = 10c
    assert.equal(computeAggressiveSlLimitPrice(2), 1); // clamped >= 1c
  });

  it("records P_open at ~840s (14:00) and blocks altcoins / unbalanced opens / real spot moves (>0.12% BTC)", () => {
    let block: WeekendBlockState = { ticker: "KXBTC15M-TEST", pOpenYesCents: null, pOpenRecordedAtSec: null, entered: false };
    block = maybeRecordWeekendBlockOpen(block, 840, 49, 51);
    assert.equal(block.pOpenYesCents, 50);

    // 1. Reject SOL/altcoins strictly
    const solRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXSOL15M",
      ticker: "KXSOL15M-TEST",
      secondsToExpiry: 600,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.05,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
    });
    assert.equal(solRes.ok, false);
    assert.match(solRes.reason, /KXBTC15M y KXETH15M/);

    // 2. Reject real BTC spot move (0.20% > 0.12%)
    const realMoveRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-TEST",
      secondsToExpiry: 600,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.2,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
    });
    assert.equal(realMoveRes.ok, false);
    assert.match(realMoveRes.reason, /Movimiento spot real/);

    // 3. Reject shallow top-level book (< $300)
    const thinBookRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-TEST",
      secondsToExpiry: 600,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 180,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.06,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
    });
    assert.equal(thinBookRes.ok, false);
    assert.match(thinBookRes.reason, /Profundidad insuficiente/);

    // 4. Reject dying contracts / sub-floor prices (< 42¢ unified Maker floor by default)
    const dyingKnifeRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-TEST",
      secondsToExpiry: 600,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 420,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.05,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      riskPctOfBalance: 2,
    });
    assert.equal(dyingKnifeRes.ok, false);
    assert.match(dyingKnifeRes.reason, /42¢/);

    // 4b. Default options (strictPriceFloorEnabled omitted) strictly reject 30¢ and 36¢ entries (20/12 16:09 & 16:23 cases)
    const reject30Res = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXETH15M",
      ticker: "KXETH15M-30C",
      secondsToExpiry: 600,
      yesBid: 29,
      yesAsk: 31, // smartMaker = 30¢
      noBid: 69,
      noAsk: 71,
      yesTopDepthUsd: 420,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.05,
      spotMove6mPct: 0.08,
      blockState: { ticker: "KXETH15M-30C", pOpenYesCents: 52, pOpenRecordedAtSec: 840, entered: false },
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      riskPctOfBalance: 2,
    });
    assert.equal(reject30Res.ok, false);
    assert.match(reject30Res.reason, /42¢/);

    const reject36Res = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-36C",
      secondsToExpiry: 600,
      yesBid: 35,
      yesAsk: 37, // smartMaker = 36¢
      noBid: 63,
      noAsk: 65,
      yesTopDepthUsd: 420,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.05,
      spotMove6mPct: 0.08,
      blockState: { ticker: "KXBTC15M-36C", pOpenYesCents: 58, pOpenRecordedAtSec: 840, entered: false },
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      riskPctOfBalance: 2,
    });
    assert.equal(reject36Res.ok, false);
    assert.match(reject36Res.reason, /42¢/);

    // 5. Approve valid BTC overreaction inside 810s..240s window (legacy 25¢ floor opt-out for unit coverage)
    const validRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-TEST",
      secondsToExpiry: 805, // 13:25 left (no blind minute!)
      yesBid: 26,
      yesAsk: 28,
      noBid: 72,
      noAsk: 74,
      yesTopDepthUsd: 420,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.08,
      spotMove6mPct: 0.12,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      riskPctOfBalance: 2,
      strictPriceFloorEnabled: false,
    });
    assert.equal(validRes.ok, true);
    assert.equal(validRes.side, "yes");
    assert.equal(validRes.entryPriceCents, 27); // spread 2c -> best_bid + 1c
    assert.equal(validRes.tpPriceCents, 45); // 27 + 18
    assert.equal(validRes.slTriggerCents, 19); // 27 - 8
    assert.equal(validRes.contracts, 37); // floor($10 / $0.27)
  });

  it("enforces circuit breakers (3 consecutive SL or -5% daily loss) and max 1 entry per block", () => {
    const block: WeekendBlockState = { ticker: "KXETH15M-TEST", pOpenYesCents: 52, pOpenRecordedAtSec: 840, entered: false };

    const cbSl = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXETH15M",
      ticker: "KXETH15M-TEST",
      secondsToExpiry: 500,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 400,
      noTopDepthUsd: 400,
      spotMove2mPct: 0.14,
      blockState: block,
      consecutiveStopLosses: 3,
      todayNetPnlUsd: -12,
      accountBalanceUsd: 500,
    });
    assert.equal(cbSl.ok, false);
    assert.equal(cbSl.circuitBreakerTripped, true);

    const cbDaily = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXETH15M",
      ticker: "KXETH15M-TEST",
      secondsToExpiry: 500,
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 400,
      noTopDepthUsd: 400,
      spotMove2mPct: 0.14,
      blockState: block,
      consecutiveStopLosses: 1,
      todayNetPnlUsd: -25, // -5% of $500
      accountBalanceUsd: 500,
    });
    assert.equal(cbDaily.ok, false);
    assert.equal(cbDaily.circuitBreakerTripped, true);
  });

  it("exit state machine enforces 3s SL confirmation, aggressive IOC bid-2c, Time-Stop at 120s, and immediate partial-fill retry", () => {
    // 1. First breach arms SL (does not exit yet)
    const arm = evaluateWeekendOverreactionExit({
      entryPriceCents: 20,
      currentBidCents: 12,
      secondsToExpiry: 400,
      nowMs: 10_000,
      slBreachedSinceMs: null,
    });
    assert.equal(arm.action, "arm_sl");
    assert.equal(arm.slBreachedSinceMs, 10_000);

    // 2. After 3s still <= 12c -> triggers aggressive IOC SL at bid - 2c (10c)
    const fire = evaluateWeekendOverreactionExit({
      entryPriceCents: 20,
      currentBidCents: 12,
      secondsToExpiry: 397,
      nowMs: 13_100,
      slBreachedSinceMs: 10_000,
    });
    assert.equal(fire.action, "exit_sl_ioc");
    assert.equal(fire.limitPriceCents, 10);

    // 3. Partial fill retry fires immediately on next tick with new bid - 2c
    const retry = evaluateWeekendOverreactionExit({
      entryPriceCents: 20,
      currentBidCents: 9,
      secondsToExpiry: 395,
      nowMs: 14_100,
      slBreachedSinceMs: null,
      pendingPartialExit: true,
    });
    assert.equal(retry.action, "exit_sl_ioc");
    assert.equal(retry.limitPriceCents, 7);

    // 4. Mandatory Time-Stop at <= 120s
    const timeStop = evaluateWeekendOverreactionExit({
      entryPriceCents: 20,
      currentBidCents: 26,
      secondsToExpiry: 119,
      nowMs: 50_000,
      slBreachedSinceMs: null,
    });
    assert.equal(timeStop.action, "exit_time_stop_ioc");
    assert.equal(timeStop.limitPriceCents, 24);

    // 5. Missing/0c bid quote MUST hold (never dump at 1c on stale/empty orderbook)
    const zeroBid = evaluateWeekendOverreactionExit({
      entryPriceCents: 50,
      currentBidCents: 0,
      secondsToExpiry: 60,
      nowMs: 60_000,
      slBreachedSinceMs: 50_000,
      pendingPartialExit: true,
    });
    assert.equal(zeroBid.action, "hold");
  });

  it("computeSpot2mMovePct computes exact 2-minute absolute percentage move from 1m candles", () => {
    const pct = computeSpot2mMovePct([{ close: 90000 }, { close: 90040 }, { close: 90090 }]);
    assert.equal(pct, 0.1);
  });

  it("isInWeekendOverreactionWindow activates strictly Friday 17:00 EST through Sunday 18:00 EST and labels strategy_mode cleanly", () => {
    // 2026-11-27 is Friday (EST = UTC-5)
    assert.equal(isInWeekendOverreactionWindow(new Date("2026-11-27T21:59:00Z")), false); // Fri 16:59 EST
    assert.equal(isInWeekendOverreactionWindow(new Date("2026-11-27T22:00:00Z")), true);  // Fri 17:00 EST
    assert.equal(isInWeekendOverreactionWindow(new Date("2026-11-28T15:00:00Z")), true);  // Sat 10:00 EST
    assert.equal(isInWeekendOverreactionWindow(new Date("2026-11-29T22:59:00Z")), true);  // Sun 17:59 EST
    assert.equal(isInWeekendOverreactionWindow(new Date("2026-11-29T23:00:00Z")), false); // Sun 18:00 EST (CME reopen)

    assert.equal(classifyStrategyLabel("[weekend_overreaction] Sobre-reacción YES"), "Reversión Fin de Semana");
  });

  it("weekend_auto_schedule persists through saveConfig/getConfig and can be switched off", () => {
    saveConfig({ weekend_auto_schedule: 1 }, 9971);
    assert.equal(getConfig(9971).weekend_auto_schedule, 1);
    saveConfig({ weekend_auto_schedule: 0 }, 9971);
    assert.equal(getConfig(9971).weekend_auto_schedule, 0);
  });

  it("hardens weekend SL ceiling (<=8c), blocks 6m spot drift & adverse Target distance, and NEVER triggers SL while winning Target", () => {
    // 1. SL offset is strictly clamped to <= 8c even if base profile sets sl_cents=20
    assert.equal(resolveWeekendSlOffsetCents(20), 8);
    assert.equal(resolveWeekendSlOffsetCents(16), 8);
    assert.equal(resolveWeekendSlOffsetCents(6), 6);
    assert.equal(resolveWeekendSlOffsetCents(0), 8);

    const block: WeekendBlockState = { ticker: "KXBTC15M-DRIFT", pOpenYesCents: 50, pOpenRecordedAtSec: 840, entered: false };

    // 2. Rejects 6m gradual directional trend (>0.25% BTC) even when 2m move is tiny (0.04%)
    const candles6m = [
      { close: 90000 },
      { close: 90060 },
      { close: 90120 },
      { close: 90180 },
      { close: 90240 },
      { close: 90270 },
      { close: 90300 }, // +0.333% over 6m
    ];
    const move6m = computeSpotWindowMovePct(candles6m, 6);
    assert.ok(move6m > 0.25);

    const driftRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-DRIFT",
      secondsToExpiry: 550,
      yesBid: 28,
      yesAsk: 30,
      noBid: 70,
      noAsk: 72,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.04,
      spotMove6mPct: move6m,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      strictPriceFloorEnabled: false,
    });
    assert.equal(driftRes.ok, false);
    assert.match(driftRes.reason, /Tendencia spot real en 6m/);

    // 3. Rejects adverse Target distance (>0.28% BTC against our side)
    const adverseTargetRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-DRIFT",
      secondsToExpiry: 550,
      yesBid: 26,
      yesAsk: 28,
      noBid: 72,
      noAsk: 74,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.04,
      spotMove6mPct: 0.1,
      spotPrice: 89600,
      targetPrice: 90000, // -0.444% adverse for YES
      yesIsAbove: true,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      strictPriceFloorEnabled: false,
    });
    assert.equal(adverseTargetRes.ok, false);
    assert.match(adverseTargetRes.reason, /en contra del Target/);

    // 3b. Rejects high 1m ATR (>0.25%, reproducing Friday night 0.558% chainsaw)
    const highAtrRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-DRIFT",
      secondsToExpiry: 550,
      yesBid: 26,
      yesAsk: 28,
      noBid: 72,
      noAsk: 74,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.04,
      spotMove6mPct: 0.1,
      atrPct: 0.558,
      macro60mScore: 0,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      strictPriceFloorEnabled: false,
    });
    assert.equal(highAtrRes.ok, false);
    assert.match(highAtrRes.reason, /Volatilidad ATR 1m demasiado alta/);

    // 3c. Rejects strong Macro 60m trend (|score| >= 60%, reproducing -100% bearish trend)
    const strongMacroRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXETH15M",
      ticker: "KXETH15M-DRIFT",
      secondsToExpiry: 550,
      yesBid: 26,
      yesAsk: 28,
      noBid: 72,
      noAsk: 74,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.05,
      spotMove6mPct: 0.12,
      atrPct: 0.14,
      macro60mScore: -100,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      strictPriceFloorEnabled: false,
    });
    assert.equal(strongMacroRes.ok, false);
    assert.match(strongMacroRes.reason, /Tendencia Macro 60m demasiado fuerte/);

    // 3d. Still allows calm weekend range (ATR 0.14% <= 0.25% and |Macro 60m| 20% < 60%)
    const calmWeekendOk = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-DRIFT",
      secondsToExpiry: 550,
      yesBid: 26,
      yesAsk: 28,
      noBid: 72,
      noAsk: 74,
      yesTopDepthUsd: 500,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.04,
      spotMove6mPct: 0.1,
      atrPct: 0.14,
      macro60mScore: -20,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      strictPriceFloorEnabled: false,
    });
    assert.equal(calmWeekendOk.ok, true);

    // 4. Exit NEVER fires SL while winningTarget=true (even if bid is momentarily below entry - 8c)
    const shieldWin = evaluateWeekendOverreactionExit({
      entryPriceCents: 35,
      currentBidCents: 24,
      secondsToExpiry: 400,
      nowMs: 20_000,
      slBreachedSinceMs: 10_000,
      slOffsetCents: 8,
      winningTarget: true,
    });
    assert.equal(shieldWin.action, "hold");
    assert.equal(shieldWin.slBreachedSinceMs, null);

    // 5. Exit enforces hard -8c cap even if caller passes slOffsetCents=20
    const capSl = evaluateWeekendOverreactionExit({
      entryPriceCents: 35,
      currentBidCents: 27, // -8c exact breach
      secondsToExpiry: 400,
      nowMs: 25_000,
      slBreachedSinceMs: 20_000,
      slOffsetCents: 20,
      winningTarget: false,
    });
    assert.equal(capSl.action, "exit_sl_ioc");
    assert.equal(capSl.limitPriceCents, 25);
  });

  it("enforces universal Endgame 1:30 across EVERY preset, adaptive profile, config patch, and UI template", () => {
    // 1. Every preset in PRESETS_CFG keeps auto_endgame_harvest === 1
    for (const [key, preset] of Object.entries(PRESETS_CFG)) {
      assert.equal(preset.auto_endgame_harvest, 1, `Preset ${key} must keep auto_endgame_harvest=1`);
    }
    assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.auto_endgame_harvest, 1);

    // 2. Adaptive profile patches always preserve auto_endgame_harvest === 1
    for (const key of Object.keys(PRESETS_CFG)) {
      const patch = extractAdaptivePresetPatch(key);
      assert.equal(patch.auto_endgame_harvest, 1, `Adaptive patch for ${key} must keep auto_endgame_harvest=1`);
    }

    // 3. sanitizeCustomPresetSettings refuses disabling auto_endgame_harvest even if payload sends 0
    const sanitized = sanitizeCustomPresetSettings({ user_id: 1, ...DEFAULT_CONFIG }, { auto_endgame_harvest: 0 });
    assert.equal(sanitized.auto_endgame_harvest, 1);

    // 4. Mid-Round recalibrated defaults & KXGOLD15M tightening
    assert.equal(DEFAULT_CONFIG.ai_min_confidence, 68);
    assert.equal(DEFAULT_CONFIG.midround_min_minutes, 2.8);
    assert.equal(DEFAULT_CONFIG.midround_min_strike_atr, 0.15);
    assert.equal(MARKET_SPECIALIZED_PROFILES.KXGOLD15M.min_edge_cents, 10);
    assert.equal(MARKET_SPECIALIZED_PROFILES.KXGOLD15M.max_trades_per_market, 1);
    assert.equal(MARKET_SPECIALIZED_PROFILES.KXNEAR15M.status, "paper");

    // 5. Demo shadow worker tags logs with [DEMO] and UI_CLICK dedup guard is wired
    const demoBot = new TradingBot(9972, { adminDemoShadow: true });
    assert.equal(demoBot.isAdminDemoShadow, true);

    const appCoreSrc = fs.readFileSync("public/app-core.js", "utf8");
    assert.ok(appCoreSrc.includes("__kqClickTelemetryBound"), "app-core.js must guard against duplicate click listeners");
    assert.ok(appCoreSrc.includes("ev.isTrusted === false"), "app-core.js must ignore synthetic clicks");

    const htmlSrc = fs.readFileSync("templates/index.html", "utf8");
    assert.ok(htmlSrc.includes('id="cfg_auto_endgame_harvest"'), "index.html must include cfg_auto_endgame_harvest");
    assert.ok(!htmlSrc.includes('<option value="0">Desactivado</option>\n                    <option value="1">Activo (80'), "cfg_auto_endgame_harvest must not expose Desactivado");
  });
});
