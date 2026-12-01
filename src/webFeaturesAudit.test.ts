import test from "node:test";
import assert from "node:assert/strict";
import type { TradeRecord } from "./database.js";
import { computeExecutionQuality, buildAnalyticsSummary } from "./analytics.js";
import { computeCompound400Planner } from "./riskLocks.js";
import {
  computeTradeExcursionMetrics,
  evaluateRoundPhaseTimeline,
  simulateWhatIfOnTrades,
} from "./whatIfSimulator.js";
import { buildShadowStrategyComparison, mapStrategyModeToShadowKey } from "./shadowComparator.js";

function makeTrade(overrides: Partial<TradeRecord> & { id: number }): TradeRecord {
  return {
    id: overrides.id,
    user_id: overrides.user_id ?? 1,
    created_at: overrides.created_at ?? "2026-11-30T15:00:00.000Z",
    mode: overrides.mode ?? "live",
    ticker: overrides.ticker ?? "KXBTC15M-26NOV30-T1515",
    side: overrides.side ?? "yes",
    contracts: overrides.contracts ?? 10,
    price_cents: overrides.price_cents ?? 55,
    cost_usd: overrides.cost_usd ?? 5.5,
    pnl_usd: overrides.pnl_usd ?? 0,
    order_id: overrides.order_id ?? `ord-${overrides.id}`,
    client_order_id: overrides.client_order_id ?? `cli-${overrides.id}`,
    status: overrides.status ?? "filled",
    reason: overrides.reason ?? "IA + QUANT Híbrido Maker Post-Only",
    predicted_prob_yes: overrides.predicted_prob_yes,
    model_probs: overrides.model_probs,
  };
}

// ============================================================================
// 1. 15-MINUTE ROUND PHASE TIMELINE
// ============================================================================

test("evaluateRoundPhaseTimeline maps all 6 phases of the 15-minute round accurately", () => {
  const noise = evaluateRoundPhaseTimeline(14.5, 5.5);
  assert.equal(noise.phase_key, "opening_noise");
  assert.equal(noise.entries_allowed, false);

  const p1 = evaluateRoundPhaseTimeline(12.0, 5.5);
  assert.equal(p1.phase_key, "phase1_open");
  assert.equal(p1.entries_allowed, true);
  assert.equal(p1.cursor_pct, 20);

  const p2 = evaluateRoundPhaseTimeline(7.5, 5.5);
  assert.equal(p2.phase_key, "phase2_mid");
  assert.equal(p2.entries_allowed, true);
  assert.equal(p2.cursor_pct, 50);

  const gamma = evaluateRoundPhaseTimeline(4.0, 5.5);
  assert.equal(gamma.phase_key, "gamma_lock");
  assert.equal(gamma.entries_allowed, false);
  assert.equal(gamma.tone, "lock");

  const preEndgame = evaluateRoundPhaseTimeline(2.1, 5.5);
  assert.equal(preEndgame.phase_key, "pre_endgame");
  assert.equal(preEndgame.entries_allowed, true);

  const endgame = evaluateRoundPhaseTimeline(1.0, 5.5);
  assert.equal(endgame.phase_key, "endgame_130");
  assert.equal(endgame.entries_allowed, true);

  const expired = evaluateRoundPhaseTimeline(null, 5.5);
  assert.equal(expired.phase_key, "expired");
  assert.equal(expired.entries_allowed, false);
});

// ============================================================================
// 2. POST-MORTEM MFE / MAE & EXIT EFFICIENCY
// ============================================================================

test("computeTradeExcursionMetrics computes YES and NO MFE/MAE, hold seconds, and capture efficiency", () => {
  const entryMs = Date.parse("2026-11-30T15:02:00.000Z");
  const exitMs = Date.parse("2026-11-30T15:06:30.000Z");
  const baseSec = Math.floor(entryMs / 1000);

  const candles = [
    { ts: baseSec, open: 100000, high: 100400, low: 99800, close: 100200 },
    { ts: baseSec + 60, open: 100200, high: 101000, low: 100100, close: 100800 },
    { ts: baseSec + 180, open: 100800, high: 100900, low: 99500, close: 100600 },
  ];

  // YES trade: favorable = UP (+1.0% to 101000), adverse = DOWN (-0.5% to 99500)
  const yesExc = computeTradeExcursionMetrics({
    candles,
    entrySide: "yes",
    entryTsMs: entryMs,
    exitTsMs: exitMs,
    realizedPnlUsd: 3.6,
    holdToWinNetUsd: 4.5,
  });
  assert.equal(yesExc.available, true);
  assert.equal(yesExc.mfe_pct, 1);
  assert.equal(yesExc.mae_pct, 0.5);
  assert.equal(yesExc.hold_seconds, 270);
  assert.equal(yesExc.exit_efficiency_pct, 80);
  assert.equal(yesExc.candles_in_trade, 3);

  // NO trade: favorable = DOWN (+0.5% to 99500), adverse = UP (-1.0% to 101000)
  const noExc = computeTradeExcursionMetrics({
    candles,
    entrySide: "no",
    entryTsMs: entryMs,
    exitTsMs: exitMs,
    realizedPnlUsd: -1.5,
    holdToWinNetUsd: 4.5,
  });
  assert.equal(noExc.available, true);
  assert.equal(noExc.mfe_pct, 0.5);
  assert.equal(noExc.mae_pct, 1);

  // Graceful fallback when candles are empty (>24h retention)
  const noCandles = computeTradeExcursionMetrics({
    candles: [],
    entrySide: "yes",
    entryTsMs: entryMs,
    exitTsMs: exitMs,
    realizedPnlUsd: 2.0,
    holdToWinNetUsd: 4.0,
  });
  assert.equal(noCandles.available, false);
  assert.equal(noCandles.hold_seconds, 270);
  assert.equal(noCandles.exit_efficiency_pct, 50);
});

// ============================================================================
// 3. WHAT-IF SENSITIVITY SIMULATOR
// ============================================================================

test("simulateWhatIfOnTrades accurately applies SL cap, Maker upgrade, and series/hour/origin filters", () => {
  const trades: TradeRecord[] = [
    // Round 1: BTC Endgame WIN (Taker entry + Settle Win)
    makeTrade({
      id: 1,
      created_at: "2026-11-30T14:13:45.000Z",
      ticker: "KXBTC15M-26NOV30-T1415",
      side: "yes",
      contracts: 20,
      price_cents: 85,
      reason: "CIERRE SEGURO BLOQUE ENDGAME 1:30",
    }),
    makeTrade({
      id: 2,
      created_at: "2026-11-30T14:15:05.000Z",
      ticker: "KXBTC15M-26NOV30-T1415",
      side: "yes (SETTLE WIN)",
      contracts: 20,
      price_cents: 100,
      pnl_usd: 2.6,
      reason: "Liquidación $1.00",
    }),
    // Round 2: ETH Mid-Round BIG LOSS (-$6.00 on 20 contracts = -30c/ct) at 16:00
    makeTrade({
      id: 3,
      created_at: "2026-11-30T16:05:00.000Z",
      ticker: "KXETH15M-26NOV30-T1615",
      side: "no",
      contracts: 20,
      price_cents: 50,
      reason: "AUTÓMATA 15M Taker IOC",
    }),
    makeTrade({
      id: 4,
      created_at: "2026-11-30T16:10:00.000Z",
      ticker: "KXETH15M-26NOV30-T1615",
      side: "no (SL)",
      contracts: 20,
      price_cents: 20,
      pnl_usd: -6.0,
      reason: "Stop Loss Taker IOC",
    }),
    // Round 3: ETH Mid-Round LOSS (-$2.00 on 10 contracts) at same hour 16:00
    makeTrade({
      id: 5,
      created_at: "2026-11-30T16:20:00.000Z",
      ticker: "KXETH15M-26NOV30-T1630",
      side: "no",
      contracts: 10,
      price_cents: 50,
      reason: "AUTÓMATA 15M Taker IOC",
    }),
    makeTrade({
      id: 6,
      created_at: "2026-11-30T16:25:00.000Z",
      ticker: "KXETH15M-26NOV30-T1630",
      side: "no (SL)",
      contracts: 10,
      price_cents: 30,
      pnl_usd: -2.0,
      reason: "Stop Loss Taker IOC",
    }),
  ];

  // Baseline: +2.60 - 6.00 - 2.00 = -5.40
  const base = simulateWhatIfOnTrades(trades, "live", 1, {});
  assert.equal(base.actual.trades, 3);
  assert.equal(base.actual.total_pnl_usd, -5.4);
  assert.equal(base.simulated.total_pnl_usd, -5.4);
  assert.equal(base.delta_pnl_usd, 0);

  // Filter: Solo Endgame 1:30 -> keeps only +2.60
  const endgameOnly = simulateWhatIfOnTrades(trades, "live", 1, { origin_filter: "bot_endgame" });
  assert.equal(endgameOnly.simulated.trades, 1);
  assert.equal(endgameOnly.simulated.total_pnl_usd, 2.6);
  assert.equal(endgameOnly.delta_pnl_usd, 8.0);
  assert.equal(endgameOnly.filtered_out_trades, 2);

  // Exclude losing series -> excludes KXETH15M (-8.00), keeps KXBTC15M (+2.60)
  const exclSer = simulateWhatIfOnTrades(trades, "live", 1, { exclude_losing_series: true });
  assert.deepEqual(exclSer.excluded_series, ["KXETH15M"]);
  assert.equal(exclSer.simulated.total_pnl_usd, 2.6);

  // Exclude losing hours (>=2 trades in hour with negative PnL)
  const exclHr = simulateWhatIfOnTrades(trades, "live", 1, { exclude_losing_hours: true });
  assert.equal(exclHr.excluded_hours.length, 1);
  assert.equal(exclHr.simulated.trades, 1);
  assert.equal(exclHr.simulated.total_pnl_usd, 2.6);

  // SL cap at 12c/ct: caps Round 2 (-$6.00 -> -$2.40, saves $3.60) and Round 3 (-$2.00 -> -$1.20, saves $0.80)
  const slCapped = simulateWhatIfOnTrades(trades, "live", 1, { sim_sl_cap_cents: 12 });
  assert.equal(slCapped.sl_savings_usd, 4.4);
  assert.equal(slCapped.simulated.total_pnl_usd, -1.0);

  // 100% Maker fee upgrade saves real fee dollars on Taker legs
  const makerSim = simulateWhatIfOnTrades(trades, "live", 1, { sim_maker_fees: true });
  assert.ok(makerSim.fee_savings_usd > 0, "Maker fee simulation must report positive fee savings on Taker legs");
  assert.ok(makerSim.simulated.total_pnl_usd > makerSim.actual.total_pnl_usd);

  // Empty history
  const empty = simulateWhatIfOnTrades([], "demo", 1, {});
  assert.equal(empty.actual.trades, 0);
  assert.equal(empty.simulated.trades, 0);
});

// ============================================================================
// 4. EXECUTION QUALITY (MAKER VS TAKER & FEES)
// ============================================================================

test("computeExecutionQuality measures Maker/Taker ratio, fee drag, and Maker savings accurately", () => {
  const trades: TradeRecord[] = [
    makeTrade({
      id: 10,
      ticker: "KXBTC15M-26NOV30-T1500",
      side: "yes",
      contracts: 20,
      price_cents: 50,
      reason: "IA + QUANT Maker Post-Only",
    }),
    makeTrade({
      id: 11,
      ticker: "KXBTC15M-26NOV30-T1500",
      side: "yes (TP)",
      contracts: 20,
      price_cents: 70,
      pnl_usd: 3.8,
      reason: "TP Limit ejecutado",
    }),
    makeTrade({
      id: 12,
      ticker: "KXETH15M-26NOV30-T1515",
      side: "no",
      contracts: 20,
      price_cents: 50,
      reason: "AUTÓMATA 15M IOC Taker",
    }),
    makeTrade({
      id: 13,
      ticker: "KXETH15M-26NOV30-T1515",
      side: "no (SETTLE WIN)",
      contracts: 20,
      price_cents: 100,
      pnl_usd: 9.3,
      reason: "Liquidación $1.00",
    }),
  ];

  const eq = computeExecutionQuality(trades, "live", 1);
  // 3 billed fills (2 Maker, 1 Taker) + 1 settlement exit (0 fee)
  assert.equal(eq.total_entries, 2);
  assert.equal(eq.total_exits, 2);
  assert.equal(eq.maker_fills, 2);
  assert.equal(eq.taker_fills, 1);
  assert.equal(eq.settlement_exits, 1);
  assert.equal(eq.maker_ratio_pct, 66.7);
  assert.ok(eq.est_fees_paid_usd > 0);
  assert.ok(eq.maker_savings_usd > 0);
  assert.ok(eq.potential_extra_maker_savings_usd > 0);
  assert.equal(eq.avg_entry_cents, 50);
  assert.equal(eq.by_series.length, 2);

  // Also exposed through buildAnalyticsSummary
  const summary = buildAnalyticsSummary(trades, "live", 1);
  assert.equal(summary.execution_quality.maker_fills, 2);
  assert.equal(summary.execution_quality.taker_fills, 1);
});

// ============================================================================
// 5. PROGRESSIVE BANKROLL LADDER IN COMPOUND PLANNER
// ============================================================================

test("computeCompound400Planner computes progressive bankroll ladder tiers accurately", () => {
  const baseCfg = {
    auto_scale_daily_locks: 1,
    max_daily_loss_usd: 50,
    max_daily_profit_usd: 480,
    order_size_pct: 4,
  };

  const low = computeCompound400Planner({ balanceUsd: 180, todayPnlUsd: 5, isAdmin: false, cfg: baseCfg });
  assert.equal(low.current_tier_label, "N0 Inicio");
  assert.equal(low.next_milestone_usd, 250);
  assert.equal(low.next_milestone_gap_usd, 70);
  assert.equal(low.bankroll_ladder.length, 5);

  const mid = computeCompound400Planner({ balanceUsd: 361, todayPnlUsd: 12, isAdmin: true, cfg: baseCfg });
  assert.equal(mid.current_tier_label, "N1 Base");
  assert.equal(mid.next_milestone_usd, 500);
  assert.equal(mid.next_milestone_gap_usd, 139);
  assert.equal(mid.bankroll_ladder[0].reached, true);
  assert.equal(mid.bankroll_ladder[0].is_current, true);
  assert.equal(mid.bankroll_ladder[1].reached, false);

  const elite = computeCompound400Planner({ balanceUsd: 6200, todayPnlUsd: 210, isAdmin: true, cfg: baseCfg });
  assert.equal(elite.current_tier_label, "N5 Élite");
  assert.equal(elite.next_milestone_usd, null);
  assert.equal(elite.next_milestone_gap_usd, 0);
  assert.ok(elite.bankroll_ladder.every((t) => t.reached));
});

// ============================================================================
// 6. PARALLEL SHADOW STRATEGY A/B COMPARATOR
// ============================================================================

test("buildShadowStrategyComparison groups real rounds per profile without fabricating data", () => {
  assert.equal(mapStrategyModeToShadowKey("ai_quant_hybrid"), "ai_hibrido");
  assert.equal(mapStrategyModeToShadowKey("copilot_endgame"), "endgame_safe");
  assert.equal(mapStrategyModeToShadowKey("smart_15m_automaton"), "automata_15m");

  const trades: TradeRecord[] = [
    // 3 Endgame wins (+$3.00 each = +$9.00)
    makeTrade({ id: 101, ticker: "KXBTC15M-A", side: "yes", reason: "CIERRE SEGURO BLOQUE ENDGAME 1:30" }),
    makeTrade({ id: 102, ticker: "KXBTC15M-A", side: "yes (SETTLE WIN)", pnl_usd: 3.0 }),
    makeTrade({ id: 103, ticker: "KXBTC15M-B", side: "yes", reason: "ENDGAME 1:30" }),
    makeTrade({ id: 104, ticker: "KXBTC15M-B", side: "yes (SETTLE WIN)", pnl_usd: 3.0 }),
    makeTrade({ id: 105, ticker: "KXBTC15M-C", side: "no", reason: "ENDGAME 1:30" }),
    makeTrade({ id: 106, ticker: "KXBTC15M-C", side: "no (SETTLE WIN)", pnl_usd: 3.0 }),
    // 1 IA + Quant Hybrid round split into 2 exit legs (+1.50 TP + 2.50 Runner = +4.00 as 1 round)
    makeTrade({ id: 107, ticker: "KXETH15M-D", side: "yes", reason: "IA + QUANT Híbrido" }),
    makeTrade({ id: 108, ticker: "KXETH15M-D", side: "yes (TP)", pnl_usd: 1.5 }),
    makeTrade({ id: 109, ticker: "KXETH15M-D", side: "yes (SETTLE WIN)", pnl_usd: 2.5 }),
  ];

  const cmp = buildShadowStrategyComparison(trades, "live", 1, "ai_quant_hybrid");
  assert.equal(cmp.active_profile_key, "ai_hibrido");
  assert.equal(cmp.total_recorded_rounds, 4);
  assert.equal(cmp.best_observed_key, "endgame_safe");

  const aiRow = cmp.profiles.find((p) => p.key === "ai_hibrido")!;
  assert.equal(aiRow.is_active, true);
  assert.equal(aiRow.rounds, 1);
  assert.equal(aiRow.pnl_usd, 4.0);
  assert.equal(aiRow.delta_vs_active_usd, null);

  const egRow = cmp.profiles.find((p) => p.key === "endgame_safe")!;
  assert.equal(egRow.rounds, 3);
  assert.equal(egRow.pnl_usd, 9.0);
  assert.equal(egRow.delta_vs_active_usd, 5.0);

  const emptyRow = cmp.profiles.find((p) => p.key === "conservador")!;
  assert.equal(emptyRow.source, "empty");
  assert.equal(emptyRow.rounds, 0);
  assert.equal(emptyRow.pnl_usd, 0);
});
