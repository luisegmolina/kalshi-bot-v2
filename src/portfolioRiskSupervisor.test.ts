import test from "node:test";
import assert from "node:assert/strict";
import {
  buildScopedCoinbaseClientOrderId,
  computeKalshiSignedCryptoExposureUsd,
  getChicagoMidnightEpochMs,
  getChicagoWeekBoundary,
  NOOP_GLOBAL_RISK_GATE,
  parseCoinbaseClientOrderIdOwner,
  PortfolioRiskSupervisor,
  validateLiveCapitalAssignment,
  validatePortfolioBudgetConfig,
  type PersistedSupervisorUserState,
  type PortfolioSupervisorStorage,
} from "./portfolioRiskSupervisor.js";
import { TradingBot } from "./botEngine.js";
import { getConfig } from "./database.js";

function createJsonDiskLikeStorage() {
  const rawByUser = new Map<number, string>();
  let rawAdmin: string | null = null;

  const adapter: PortfolioSupervisorStorage = {
    loadUserState: (uid) => {
      const s = rawByUser.get(uid);
      return s ? (JSON.parse(s) as PersistedSupervisorUserState) : null;
    },
    saveUserState: (uid, st) => {
      rawByUser.set(uid, JSON.stringify(st));
    },
    loadAdminMasterSwitch: () => (rawAdmin ? JSON.parse(rawAdmin) : null),
    saveAdminMasterSwitch: (st) => {
      rawAdmin = JSON.stringify(st);
    },
  };

  return { adapter, rawByUser };
}

test("F3 — Global Portfolio Risk Supervisor, DST Calendar, Anti-Correlation, Netting & Kalshi Characterization", async (t) => {
  await t.test("validates $7,000 default budget (45% S1 / 30% S2 / 25% S3) and rejects allocations != 100%", () => {
    const def = validatePortfolioBudgetConfig(undefined);
    assert.equal(def.ok, true);
    assert.equal(def.budget.totalCapitalUsd, 7_000);
    assert.equal(def.budget.s1CapitalUsd, 3_150);
    assert.equal(def.budget.s2CapitalUsd, 2_100);
    assert.equal(def.budget.s3CapitalUsd, 1_750);
    assert.equal(def.budget.dailyLossLimitUsd, 210);
    assert.equal(def.budget.weeklyLossLimitUsd, 490);
    assert.equal(def.budget.maxDirectionalExposureUsd, 4_550);

    const bad = validatePortfolioBudgetConfig({ s1Pct: 50, s2Pct: 30, s3Pct: 25 });
    assert.equal(bad.ok, false);
    assert.match(bad.error || "", /100%/);

    // Small account budgets (< $100, e.g. $50) must be accepted down to $1
    const smallOk = validatePortfolioBudgetConfig({ totalCapitalUsd: 50 });
    assert.equal(smallOk.ok, true);
    assert.equal(smallOk.budget.totalCapitalUsd, 50);

    const zeroBad = validatePortfolioBudgetConfig({ totalCapitalUsd: 0 });
    assert.equal(zeroBad.ok, false);

    // LIVE capital assignment validation against real Coinbase available USD balance
    assert.equal(
      validateLiveCapitalAssignment({ requestedCapitalUsd: 100, realAvailableUsd: null }).ok,
      false
    );
    assert.equal(
      validateLiveCapitalAssignment({ requestedCapitalUsd: 200, realAvailableUsd: 162 }).ok,
      false
    );
    const lowerCap = validateLiveCapitalAssignment({ requestedCapitalUsd: 50, realAvailableUsd: 162 });
    assert.equal(lowerCap.ok, true);
    assert.equal(lowerCap.effectiveCapitalUsd, 50);
    assert.equal(lowerCap.isCustomLowerCap, true);

    // LIVE sync auto-fills from real balance, preserves user lower cap, clamps if balance drops, and restores Paper capital
    const supSync = new PortfolioRiskSupervisor();
    supSync.recordPaperCapitalUsd(88, 7_000);
    const firstLive = supSync.syncCapitalWithCoinbaseLiveBalance(88, 162);
    assert.equal(firstLive.effectiveCapitalUsd, 162);
    assert.equal(supSync.getUserState(88).budget.totalCapitalUsd, 162);

    supSync.setLiveCapitalCap(88, 100, 162);
    assert.equal(supSync.getUserState(88).budget.totalCapitalUsd, 100);

    const dropClamp = supSync.syncCapitalWithCoinbaseLiveBalance(88, 75);
    assert.equal(dropClamp.effectiveCapitalUsd, 75);
    assert.equal(dropClamp.clampedFromHigherCap, true);
    assert.match(dropClamp.warning || "", /\$75\.00/);

    const restoredPaper = supSync.restorePaperCapitalOnModeSwitch(88);
    assert.equal(restoredPaper, 7_000);
  });

  await t.test("computes exact Monday 00:00 America/Chicago week boundaries across Spring-Forward and Fall-Back DST", () => {
    // 1. Spring Forward 2026: Sunday March 8, 2026 (23-hour day in Chicago: CST UTC-6 -> CDT UTC-5)
    // Sunday 2026-03-08 23:30 CDT = 2026-03-09T04:30:00Z -> still belongs to week of Monday 2026-03-02!
    const sunBeforeMidnightMs = Date.UTC(2026, 2, 9, 4, 30, 0);
    const sunBound = getChicagoWeekBoundary(sunBeforeMidnightMs);
    assert.equal(sunBound.dayKey, "2026-03-08");
    assert.equal(sunBound.mondayDayKey, "2026-03-02");
    assert.equal(sunBound.mondayStartEpochMs, Date.UTC(2026, 2, 2, 6, 0, 0)); // CST = 06:00Z

    // 30 minutes later: Monday 2026-03-09 00:00 CDT = 2026-03-09T05:00:00Z -> new week Monday 2026-03-09!
    const monAfterDstMs = Date.UTC(2026, 2, 9, 5, 0, 0);
    const monBound = getChicagoWeekBoundary(monAfterDstMs);
    assert.equal(monBound.dayKey, "2026-03-09");
    assert.equal(monBound.mondayDayKey, "2026-03-09");
    assert.equal(monBound.mondayStartEpochMs, Date.UTC(2026, 2, 9, 5, 0, 0)); // CDT = 05:00Z
    // Verify Sunday March 8 had exact 23 hours between midnights
    assert.equal(
      getChicagoMidnightEpochMs("2026-03-09") - getChicagoMidnightEpochMs("2026-03-08"),
      23 * 3_600_000
    );

    // 2. Fall Back 2026: Sunday November 1, 2026 (25-hour day in Chicago: CDT UTC-5 -> CST UTC-6)
    assert.equal(
      getChicagoMidnightEpochMs("2026-11-02") - getChicagoMidnightEpochMs("2026-11-01"),
      25 * 3_600_000
    );
    const sunNovLateCst = Date.UTC(2026, 10, 2, 5, 30, 0); // 2026-11-01 23:30 CST -> week of 2026-10-26
    const sunNovBound = getChicagoWeekBoundary(sunNovLateCst);
    assert.equal(sunNovBound.dayKey, "2026-11-01");
    assert.equal(sunNovBound.mondayDayKey, "2026-10-26");

    const monNovStartCst = Date.UTC(2026, 10, 2, 6, 0, 0); // 2026-11-02 00:00 CST -> new week 2026-11-02
    const monNovBound = getChicagoWeekBoundary(monNovStartCst);
    assert.equal(monNovBound.dayKey, "2026-11-02");
    assert.equal(monNovBound.mondayDayKey, "2026-11-02");
  });

  await t.test("enforces -3.0% daily auto-resetting kill switch, -7.0% persistent weekly pause across restarts, and manual reactivation", () => {
    const store = createJsonDiskLikeStorage();
    const sup1 = new PortfolioRiskSupervisor(store.adapter);
    const uid = 42;

    // Wednesday 2026-06-03 14:00 CDT (19:00 UTC): consolidated loss -$220 (<= -$210 = -3.0% of $7,000)
    const wedMs = Date.UTC(2026, 5, 3, 19, 0, 0);
    const snapDaily = sup1.evaluatePortfolio(uid, {
      nowMs: wedMs,
      s1TodayPnlUsd: -140,
      s2TodayPnlUsd: -30,
      kalshiTodayPnlUsd: -50, // -$220 total today
      s1WeekPnlUsd: -140,
      s2WeekPnlUsd: -30,
      kalshiWeekPnlUsd: -50,
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    });
    assert.equal(snapDaily.dailyKillSwitchActive, true);
    assert.equal(snapDaily.weeklyKillSwitchActive, false);
    assert.equal(snapDaily.activeBlockCode, "DAILY_LOSS_KILL_SWITCH");

    // Simulate process restart: new supervisor instance reading persisted storage still blocks on Wednesday!
    const supRestarted = new PortfolioRiskSupervisor(store.adapter);
    const blockedCoinbase = supRestarted.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "BTC",
      side: "LONG",
      notionalUsd: 1_400,
      requiredMarginUsd: 700,
      clientOrderId: buildScopedCoinbaseClientOrderId("S1", uid, "BTC"),
      telemetry: {
        nowMs: wedMs + 60_000,
        s1TodayPnlUsd: -100, // even if unrealized bounced slightly, latched daily kill switch holds for rest of day!
        s2TodayPnlUsd: 0,
        kalshiTodayPnlUsd: 0,
        s1WeekPnlUsd: -100,
        s2WeekPnlUsd: 0,
        kalshiWeekPnlUsd: 0,
        coinbasePositions: [],
        coinbaseStateHealthy: true,
      },
    });
    assert.equal(blockedCoinbase.allowed, false);
    assert.equal(blockedCoinbase.code, "DAILY_LOSS_KILL_SWITCH");

    // Advance past 00:00 America/Chicago to Thursday 2026-06-04 00:05 CDT (05:05 UTC) -> daily switch auto-resets!
    const thuMorningMs = Date.UTC(2026, 5, 4, 5, 5, 0);
    const allowedThu = supRestarted.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "BTC",
      side: "LONG",
      notionalUsd: 1_400,
      requiredMarginUsd: 700,
      clientOrderId: buildScopedCoinbaseClientOrderId("S1", uid, "BTC"),
      telemetry: {
        nowMs: thuMorningMs,
        s1TodayPnlUsd: 0,
        s2TodayPnlUsd: 0,
        kalshiTodayPnlUsd: 0,
        s1WeekPnlUsd: -220,
        s2WeekPnlUsd: 0,
        kalshiWeekPnlUsd: 0,
        coinbasePositions: [],
        coinbaseStateHealthy: true,
      },
    });
    assert.equal(allowedThu.allowed, true);

    // Now hit -7.0% weekly loss (-$500 <= -$490) on Friday: pauses globally and DOES NOT auto-clear on next Monday!
    const friMs = Date.UTC(2026, 5, 5, 18, 0, 0);
    supRestarted.evaluatePortfolio(uid, {
      nowMs: friMs,
      s1TodayPnlUsd: -280,
      s2TodayPnlUsd: 0,
      kalshiTodayPnlUsd: 0,
      s1WeekPnlUsd: -400,
      s2WeekPnlUsd: -50,
      kalshiWeekPnlUsd: -50, // -$500 weekly loss
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    });

    // Next Monday 2026-06-08 09:00 CDT (14:00 UTC) after restart -> STILL PAUSED until manual reactivation!
    const nextMonMs = Date.UTC(2026, 5, 8, 14, 0, 0);
    const sup3 = new PortfolioRiskSupervisor(store.adapter);
    const stillPausedMon = sup3.evaluatePortfolio(uid, {
      nowMs: nextMonMs,
      s1TodayPnlUsd: 0,
      s2TodayPnlUsd: 0,
      kalshiTodayPnlUsd: 0,
      s1WeekPnlUsd: 0,
      s2WeekPnlUsd: 0,
      kalshiWeekPnlUsd: 0,
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    });
    assert.equal(stillPausedMon.weeklyKillSwitchActive, true);
    assert.equal(stillPausedMon.activeBlockCode, "WEEKLY_LOSS_PAUSED");

    // Explicit manual reactivation clears pause
    sup3.resumeGlobalTrading(uid, 0, nextMonMs);
    const afterResume = sup3.evaluatePortfolio(uid, {
      nowMs: nextMonMs + 1000,
      s1TodayPnlUsd: 0,
      s2TodayPnlUsd: 0,
      kalshiTodayPnlUsd: 0,
      s1WeekPnlUsd: 0,
      s2WeekPnlUsd: 0,
      kalshiWeekPnlUsd: 0,
      coinbasePositions: [],
      coinbaseStateHealthy: true,
    });
    assert.equal(afterResume.weeklyKillSwitchActive, false);
    assert.equal(afterResume.entriesBlockedAllSystems, false);
  });

  await t.test("enforces 65% anti-correlation shield across S1 + S2 + Kalshi while allowing risk-reducing opposite trades", async () => {
    const sup = new PortfolioRiskSupervisor();
    const uid = 7;

    // Kalshi exposure helper check: YES on floor strike = +LONG, NO on floor strike = -SHORT, non-crypto ignored
    const kalshiExp = computeKalshiSignedCryptoExposureUsd({
      "KXBTC15M-26JUN05-T70000": { side: "yes", contracts: 500, entry_cents: 60 }, // +$300 LONG
      "KXETH15M-26JUN05-T2000": { side: "no", contracts: 100, entry_cents: 50 }, // -$50 SHORT
      "KXINX15M-26JUN05-T5500": { side: "yes", contracts: 400, entry_cents: 70 }, // S&P 500 -> $0 crypto!
    });
    assert.equal(kalshiExp.netSignedUsd, 250);

    // Current net exposure: S1 LONG BTC $2,800 + S2 LONG ETH $1,500 + Kalshi LONG BTC $300 = +$4,600 (> 65% of $7,000 = $4,550!)
    const telemetry = {
      s1TodayPnlUsd: 10,
      s2TodayPnlUsd: 5,
      kalshiTodayPnlUsd: 12,
      s1WeekPnlUsd: 20,
      s2WeekPnlUsd: 10,
      kalshiWeekPnlUsd: 15,
      coinbasePositions: [
        { asset: "BTC" as const, productId: "BIP-20DEC30-CDE", owner: "S1" as const, side: "LONG" as const, contracts: 4, notionalUsd: 2_800, unrealizedPnlUsd: 10, usedMarginUsd: 700 },
        { asset: "ETH" as const, productId: "ETP-20DEC30-CDE", owner: "S2" as const, side: "LONG" as const, contracts: 7, notionalUsd: 1_500, unrealizedPnlUsd: 5, usedMarginUsd: 450 },
      ],
      kalshiOpenPositions: {
        "KXBTC15M-26JUN05-T70000": { side: "yes" as const, contracts: 500, entry_cents: 60 }, // +$300
      },
      coinbaseStateHealthy: true,
    };

    // New SOL LONG ($500) increases net LONG to +$5,100 -> BLOCKED!
    const blockedLong = sup.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "SOL",
      side: "LONG",
      notionalUsd: 500,
      requiredMarginUsd: 250,
      clientOrderId: buildScopedCoinbaseClientOrderId("S1", uid, "SOL"),
      telemetry,
    });
    assert.equal(blockedLong.allowed, false);
    assert.equal(blockedLong.code, "CORRELATION_SHIELD_EXCEEDED");

    // Opposite SOL SHORT ($500) reduces net LONG from +$4,600 to +$4,100 -> ALLOWED!
    const allowedShortHedge = sup.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "SOL",
      side: "SHORT",
      notionalUsd: 500,
      requiredMarginUsd: 280,
      clientOrderId: buildScopedCoinbaseClientOrderId("S1", uid, "SOL"),
      telemetry,
    });
    assert.equal(allowedShortHedge.allowed, true);

    // Kalshi gate also blocks bullish KXETH15M YES (+$100) while allowing non-crypto KXEURUSD15M!
    const kGate = sup.createKalshiRiskGate(uid, () => telemetry);
    const kBlocked = await kGate.canOpenKalshiEntry({
      userId: uid,
      mode: "live",
      seriesTicker: "KXETH15M",
      marketTicker: "KXETH15M-26JUN05",
      side: "yes",
      yesIsAbove: true,
      contracts: 200,
      priceCents: 50,
      maxLossUsd: 105,
    });
    assert.equal(kBlocked.allowed, false);
    assert.equal(kBlocked.code, "CORRELATION_SHIELD_EXCEEDED");

    const kNonCryptoOk = await kGate.canOpenKalshiEntry({
      userId: uid,
      mode: "live",
      seriesTicker: "KXEURUSD15M",
      marketTicker: "KXEURUSD15M-26JUN05",
      side: "yes",
      yesIsAbove: true,
      contracts: 200,
      priceCents: 50,
      maxLossUsd: 105,
    });
    assert.equal(kNonCryptoOk.allowed, true);
  });

  await t.test("enforces per-symbol exclusive ownership (s1-/s2- netting guard), emergency Coinbase flatten, and fail-closed/fail-open semantics", async () => {
    const sup = new PortfolioRiskSupervisor();
    const uid = 9;

    const s1Oid = buildScopedCoinbaseClientOrderId("S1", uid, "BTC", "entry");
    assert.equal(parseCoinbaseClientOrderIdOwner(s1Oid), "S1");

    const claim = sup.claimSymbolOwnership(uid, "BTC", "S1", s1Oid);
    assert.equal(claim.ok, true);

    // S2 cannot claim BTC or trigger a stop on BTC while S1 owns BTC!
    const s2Claim = sup.claimSymbolOwnership(uid, "BTC", "S2", buildScopedCoinbaseClientOrderId("S2", uid, "BTC"));
    assert.equal(s2Claim.ok, false);
    assert.equal(s2Claim.code, "SYMBOL_OWNED_BY_OTHER_SYSTEM");

    const s2StopAttempt = sup.canExecuteSystemStopOrClose(uid, "BTC", "S2");
    assert.equal(s2StopAttempt.allowed, false);
    assert.equal(sup.canExecuteSystemStopOrClose(uid, "BTC", "S1", s1Oid).allowed, true);

    // Fail-closed on Coinbase when coinbaseStateHealthy=false
    const staleReject = sup.canOpenCoinbaseEntry({
      userId: uid,
      system: "S1",
      asset: "ETH",
      side: "LONG",
      notionalUsd: 400,
      requiredMarginUsd: 200,
      clientOrderId: buildScopedCoinbaseClientOrderId("S1", uid, "ETH"),
      telemetry: {
        s1TodayPnlUsd: 0,
        s2TodayPnlUsd: 0,
        kalshiTodayPnlUsd: 0,
        s1WeekPnlUsd: 0,
        s2WeekPnlUsd: 0,
        kalshiWeekPnlUsd: 0,
        coinbasePositions: [],
        coinbaseStateHealthy: false,
      },
    });
    assert.equal(staleReject.allowed, false);
    assert.equal(staleReject.code, "STALE_OR_INVALID_STATE_FAIL_CLOSED");

    // Manual Kill Switch "Cerrar posiciones Coinbase" cancels orders, flattens positions, verifies flat, and NEVER touches Kalshi
    let mockOpenPos = [
      { productId: "BIP-20DEC30-CDE", asset: "BTC" as const, side: "LONG" as const, contracts: 2 },
    ];
    let kalshiClosedCalls = 0;
    const closeRes = await sup.emergencyCloseCoinbasePositions(uid, {
      cancelAllCoinbaseOrders: async () => 3,
      getOpenCoinbasePositions: async () => mockOpenPos,
      closeCoinbasePositionMarketReduce: async ({ contracts }) => {
        assert.equal(contracts, 2);
        mockOpenPos = [];
      },
      closeAllKalshiPositionsOptional: async () => {
        kalshiClosedCalls++;
        return 1;
      },
    });
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.verifiedFlat, true);
    assert.equal(closeRes.cancelledOrders, 3);
    assert.equal(closeRes.closeOrdersSent, 1);
    assert.equal(closeRes.kalshiTouched, false);
    assert.equal(kalshiClosedCalls, 0);
    assert.equal(sup.getSymbolOwner(uid, "BTC"), null);
  });

  await t.test("Kalshi Characterization Test: identical behavior with default no-op gate; blocks only new non-Endgame entries; never blocks Endgame 1:30 or SL; fails-open on error", async () => {
    const uid = 1;
    const baseCfg = {
      ...getConfig(uid),
      mode: "demo" as const,
      sizing_mode: "contracts" as const,
      contracts_per_trade: 2,
      use_kelly: 0,
      smart_maker_first_enabled: 0,
      min_edge_cents: 4,
      min_price_cents: 20,
      max_price_cents: 85,
      max_spread_cents: 6,
      tp_cents: 0,
      sl_cents: 15,
    };

    const runMockCandidate = async (
      gateConfigure: (bot: TradingBot) => void,
      isEndgame = false
    ) => {
      const bot = new TradingBot(uid);
      assert.equal(bot.getGlobalRiskGate(), NOOP_GLOBAL_RISK_GATE);
      gateConfigure(bot);

      const placedOrders: any[] = [];
      const mockClient: any = {
        isWsConnected: () => true,
        getLiveOrderbookSummaryFast: async () => ({
          source: "ws",
          summary: {
            yes_bid: isEndgame ? 90 : 54,
            yes_ask: isEndgame ? 92 : 56,
            no_bid: isEndgame ? 8 : 44,
            no_ask: isEndgame ? 10 : 46,
            yes_levels: [[isEndgame ? 90 : 54, 100]],
            no_levels: [[isEndgame ? 8 : 44, 100]],
          },
        }),
        placeLimitOrder: async (ticker: string, side: string, count: number, priceCents: number, timeoutSec: number) => {
          placedOrders.push({ ticker, side, count, priceCents, timeoutSec });
          return {
            filled: count,
            client_order_id: `coid-${placedOrders.length}`,
            response: {
              order: {
                order_id: `ord-char-${placedOrders.length}`,
                status: "executed",
                taker_fill_count: count,
                taker_fill_cost: count * priceCents,
                taker_fees: 2,
              },
            },
          };
        },
        placeRestingSellOrder: async () => ({ order: { order_id: "tp-1" } }),
      };

      const spent = await (bot as any).executeCandidateEntry({
        client: mockClient,
        cfg: baseCfg,
        chosen: {
          series: "KXBTC15M",
          ticker: `KXBTC15M-CHAR-${isEndgame ? "EG" : "MID"}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          minutesLeft: isEndgame ? 1.2 : 8.5,
          yesAsk: isEndgame ? 92 : 56,
          noAsk: isEndgame ? 10 : 46,
          yesBid: isEndgame ? 90 : 54,
          noBid: isEndgame ? 8 : 44,
          obFetchedAtMs: Date.now(),
          obSummary: {
            yes_levels: [[isEndgame ? 90 : 54, 100]],
            no_levels: [[isEndgame ? 8 : 44, 100]],
          },
          analysis: {
            decision: "yes",
            price: 70_250,
            target_price: 70_000,
            yes_is_above: true,
            fair_yes_cents: isEndgame ? 99 : 66,
            fair_no_cents: isEndgame ? 1 : 34,
            edge_yes_cents: isEndgame ? 7 : 8.5,
            edge_no_cents: -10,
            prob_models: { ensemble: isEndgame ? 0.99 : 0.66 },
            is_endgame_harvest: isEndgame,
            endgame_cushion_atr: 3.1,
            atr_pct: 0.25,
          },
        },
        primarySeries: "KXBTC15M",
        multiScanEnabled: false,
        stratCur: isEndgame ? "endgame_safe" : "smart_15m_automaton",
        availableBalanceUsd: 500,
        remainingDailyUsd: 500,
        maxSpendCfg: 500,
        todaySpend: 0,
      });

      return { spent, placedOrders };
    };

    // 1. Characterization parity: default NOOP gate vs explicit allow gate produce IDENTICAL execution!
    const defaultRun = await runMockCandidate(() => {});
    const explicitAllowRun = await runMockCandidate((b) =>
      b.setGlobalRiskGate({ canOpenKalshiEntry: () => ({ allowed: true, code: "OK" }) })
    );
    assert.ok(defaultRun.placedOrders.length === 1, "Expected 1 order placed with default gate");
    assert.equal(defaultRun.spent, explicitAllowRun.spent);
    assert.equal(defaultRun.placedOrders[0].count, explicitAllowRun.placedOrders[0].count);
    assert.equal(defaultRun.placedOrders[0].priceCents, explicitAllowRun.placedOrders[0].priceCents);

    // 2. Blocking gate blocks non-Endgame new entry cleanly (0 orders sent)
    const blockedMidRun = await runMockCandidate((b) =>
      b.setGlobalRiskGate({
        canOpenKalshiEntry: () => ({
          allowed: false,
          code: "DAILY_LOSS_KILL_SWITCH",
          reason: "Test -3% daily stop",
        }),
      })
    );
    assert.equal(blockedMidRun.placedOrders.length, 0);
    assert.equal(blockedMidRun.spent, 0);

    // 3. Blocking gate NEVER blocks Endgame 1:30!
    const endgameRunWhileBlocked = await runMockCandidate(
      (b) =>
        b.setGlobalRiskGate({
          canOpenKalshiEntry: () => ({
            allowed: false,
            code: "DAILY_LOSS_KILL_SWITCH",
            reason: "Must never block Endgame 1:30",
          }),
        }),
      true
    );
    assert.equal(endgameRunWhileBlocked.placedOrders.length, 1);
    assert.ok(endgameRunWhileBlocked.spent > 0);

    // 4. Throwing gate fails OPEN on Kalshi so Kalshi never breaks!
    const throwingGateRun = await runMockCandidate((b) =>
      b.setGlobalRiskGate({
        canOpenKalshiEntry: () => {
          throw new Error("Simulated supervisor crash");
        },
      })
    );
    assert.equal(throwingGateRun.placedOrders.length, 1);
    assert.equal(throwingGateRun.spent, defaultRun.spent);
  });
});
