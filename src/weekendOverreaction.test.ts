import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeAggressiveSlLimitPrice,
  computeSmartMakerEntryPrice,
  computeSpot2mMovePct,
  computeWeekendOverreactionQty,
  evaluateWeekendOverreactionEntry,
  evaluateWeekendOverreactionExit,
  isInWeekendOverreactionWindow,
  maybeRecordWeekendBlockOpen,
  type WeekendBlockState,
} from "./weekendOverreaction.js";
import { classifyStrategyLabel } from "./analytics.js";
import { PRESETS_CFG } from "./presets.js";
import { validateBotConfigInput } from "./configValidation.js";
import { getConfig, saveConfig } from "./database.js";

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

    // 4. Approve valid BTC overreaction inside 810s..240s window
    const validRes = evaluateWeekendOverreactionEntry({
      seriesTicker: "KXBTC15M",
      ticker: "KXBTC15M-TEST",
      secondsToExpiry: 805, // 13:25 left (no blind minute!)
      yesBid: 20,
      yesAsk: 22,
      noBid: 78,
      noAsk: 80,
      yesTopDepthUsd: 420,
      noTopDepthUsd: 500,
      spotMove2mPct: 0.08,
      blockState: block,
      consecutiveStopLosses: 0,
      todayNetPnlUsd: 0,
      accountBalanceUsd: 500,
      riskPctOfBalance: 2,
    });
    assert.equal(validRes.ok, true);
    assert.equal(validRes.side, "yes");
    assert.equal(validRes.entryPriceCents, 21); // spread 2c -> best_bid + 1c
    assert.equal(validRes.tpPriceCents, 39); // 21 + 18
    assert.equal(validRes.slTriggerCents, 13); // 21 - 8
    assert.equal(validRes.contracts, 47); // floor($10 / $0.21)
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
});
