import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { app } from "../server.js";
import { botManager, TradingBot } from "./botEngine.js";
import { CONFIG_NUMERIC_FIELD_SPECS } from "./configValidation.js";
import {
  createUser,
  getConfig,
  resetInMemoryDbForTest,
  savePosition,
} from "./database.js";
import { KalshiClient } from "./kalshiClient.js";
import {
  extractMlFeatureVector,
  ML_FEATURE_NAMES,
  trainLogisticLocalMlModel,
  type MlDatasetRecord,
} from "./localMlModel.js";
import { getMlChicagoCalendar } from "./mlDataset.js";
import { buildRealHistoricalMlRecords } from "./mlHistoricalBootstrap.js";
import {
  evaluateQuantDecisionIntelligence,
  type QdiCandle,
} from "./quantDecisionIntelligence.js";

function makeTrendCandles(startPx: number, deltaPerBar: number, bars = 24): QdiCandle[] {
  const out: QdiCandle[] = [];
  let px = startPx;
  for (let i = 0; i < bars; i++) {
    const open = px;
    const close = px + deltaPerBar;
    const high = Math.max(open, close) + Math.abs(deltaPerBar) * 0.35 + 4;
    const low = Math.min(open, close) - Math.abs(deltaPerBar) * 0.25 - 4;
    out.push({ open, high, low, close, volume: 120 + i * 3 });
    px = close;
  }
  return out;
}

describe("Full Production & Algorithmic Logic Hardening Suite", () => {
  let httpServer: Server;
  let baseUrl = "";
  let testPrivateKeyPem = "";
  const origFetch = globalThis.fetch;

  before(async () => {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    testPrivateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    globalThis.fetch = origFetch;
    botManager.resetForTest();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  async function loginAndGetCookie(email: string, password: string): Promise<string> {
    const body = new URLSearchParams({ email, password }).toString();
    const res = await origFetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: baseUrl,
      },
      body,
      redirect: "manual",
    });
    assert.equal(res.status, 303, `Expected 303 login redirect for ${email}, got ${res.status}`);
    const setCookie = res.headers.get("set-cookie") || "";
    const m = setCookie.match(/kalshi_session=[^;]+/);
    assert.ok(m, "Missing kalshi_session cookie");
    return m[0];
  }

  it("QDI blocks adverse Book-vs-Spot divergence traps while rewarding aligned Spot lead-lag alpha (floor & cap strikes)", () => {
    const morningChicagoMs = Date.UTC(2026, 11, 2, 15, 30, 0); // Wed 09:30 America/Chicago (us_morning)

    // 1. Adverse stale-book trap on floor_strike (yesIsAbove = true):
    // Kalshi YES mid is 63c (>50c), YET live Spot (89,860) has already fallen BELOW Strike (90,000) with downward flow!
    const downCandles = makeTrendCandles(90_040, -12, 20);
    const adverseFloor = evaluateQuantDecisionIntelligence({
      enabled: true,
      isEndgame: false,
      isWeekendOverreaction: false,
      side: "yes",
      spotPrice: 89_860,
      targetPrice: 90_000,
      yesIsAbove: true,
      minutesLeft: 4.5,
      yesBid: 62,
      yesAsk: 64,
      noBid: 36,
      noAsk: 38,
      fairSideProb: 0.72,
      edgeCents: 6.5,
      minEdgeCents: 5.0,
      candles: downCandles,
      atrPct: 0.14,
      obiImbalance: -0.1,
      nowMs: morningChicagoMs,
    });
    assert.equal(adverseFloor.ivRv.bookSpotDivergence, true);
    assert.equal(adverseFloor.allowed, false, "Must reject buying YES into a stale >50c book when Spot already lost Strike");
    assert.equal(adverseFloor.tier, "REJECT");
    assert.ok(adverseFloor.effectiveExtraMinEdgeCents >= 2.5);

    // 2. Favorable Spot lead-lag alpha on floor_strike (yesIsAbove = true):
    // Live Spot (90,150) has already broken ABOVE Strike (90,000) with strong upward flow, while Kalshi YES book lags at 44c/46c!
    const upCandles = makeTrendCandles(89_920, 14, 20);
    const favorableLead = evaluateQuantDecisionIntelligence({
      enabled: true,
      isEndgame: false,
      isWeekendOverreaction: false,
      side: "yes",
      spotPrice: 90_150,
      targetPrice: 90_000,
      yesIsAbove: true,
      minutesLeft: 6.5,
      yesBid: 44,
      yesAsk: 46,
      noBid: 54,
      noAsk: 56,
      fairSideProb: 0.58,
      edgeCents: 9.5,
      minEdgeCents: 5.0,
      candles: upCandles,
      atrPct: 0.14,
      obiImbalance: 0.25,
      nowMs: morningChicagoMs,
    });
    assert.equal(favorableLead.ivRv.bookSpotDivergence, true);
    assert.equal(favorableLead.allowed, true, "Must allow genuine Spot lead-lag alpha when Spot already leads Strike");
    assert.ok(favorableLead.tier === "A+" || favorableLead.tier === "A");

    // 3. Inverse cap_strike (yesIsAbove = false) symmetry:
    // Spot (90,160) is ABOVE cap_strike (90,000) -> YES is LOSING on Spot, while stale YES book still quotes 62c/64c!
    const adverseCap = evaluateQuantDecisionIntelligence({
      enabled: true,
      isEndgame: false,
      isWeekendOverreaction: false,
      side: "yes",
      spotPrice: 90_160,
      targetPrice: 90_000,
      yesIsAbove: false,
      minutesLeft: 4.2,
      yesBid: 62,
      yesAsk: 64,
      noBid: 36,
      noAsk: 38,
      fairSideProb: 0.72,
      edgeCents: 6.5,
      minEdgeCents: 5.0,
      candles: upCandles,
      atrPct: 0.14,
      obiImbalance: 0,
      nowMs: morningChicagoMs,
    });
    assert.equal(adverseCap.ivRv.bookSpotDivergence, true);
    assert.equal(adverseCap.allowed, false, "Must reject adverse Book-vs-Spot divergence on cap_strike markets too");
  });

  it("TradingBot Layer 5 EV Harvest ignores stale (>15s) cached probabilities and executes Hard SL immediately at <4.0m", async () => {
    resetInMemoryDbForTest();
    const user = createUser("ev_harvest_guard@kalshi.local", "StrongPass#2026", "user", "monthly", 30)!;
    const cfg = getConfig(user.id);
    cfg.strategy_mode = "round_winner";
    cfg.tp_cents = 0; // Hold-to-Settlement mode
    cfg.sl_cents = 15;
    cfg.strike_shield_enabled = 1;

    const bot = new TradingBot(user.id);
    const ticker = "KXBTC15M-26DEC042345-45";
    const closeIso = new Date(Date.now() + 5.0 * 60_000).toISOString(); // 5.0m left

    let sellCalls = 0;
    const mockClient: any = {
      sellPosition: async (_tk: string, _side: string, count: number, bidCents: number) => {
        sellCalls++;
        return {
          filled: count,
          order_id: `mock-sell-${sellCalls}`,
          client_order_id: `cid-sell-${sellCalls}`,
          response: { order: { fill_count: count, average_fill_price: bidCents } },
        };
      },
      cancelOrder: async () => true,
      getPositionCount: async () => 10,
    };

    bot.openPositions[ticker] = {
      side: "yes",
      entry_cents: 62,
      contracts: 10,
      tp_cents: 0,
      sl_cents: 15,
      close_time: closeIso,
      opened_at_ms: Date.now() - 180_000,
    };
    savePosition(cfg.mode, ticker, "yes", 62, 10, { user_id: user.id });

    // Multi-series rotation: bot's active lastMarketData is currently on ETH, while BTC cached ML analysis is 2 minutes old!
    bot.lastMarketData = { ticker: "KXETH15M-26DEC042345-45", minutes_left: 5.0 };
    (bot as any).setSpotContext("KXBTC15M", ticker, {
      ticker,
      spotPrice: 90_450,
      targetPrice: 90_000,
      yesIsAbove: true,
      atrPct: 0.12,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: Date.now(),
    });
    (bot as any).lastMlAnalysisByTicker.set(ticker, {
      seriesTicker: "KXBTC15M",
      closeIso,
      targetPrice: 90_000,
      yesIsAbove: true,
      capturedAtMs: Date.now() - 120_000, // STALE (120s > 15s limit)!
      analysis: {
        ml_features: new Array(14).fill(0),
        prob_models: { ensemble: 0.65, gbm_classic: 0.65, parkinson_drift: 0.65, student_t_jumps: 0.65, mean_reversion_ou: 0.65 },
        price: 90_050,
        decision: "yes",
        fair_yes_cents: 65,
        fair_no_cents: 35,
        ml_filter_reason: null,
        reason: null,
        ml_filter_blocked: false,
        kelly_contracts: 10,
        phase_sl_cents: 15,
        phase_tp_cents: 0,
        endgame_cushion_atr: null,
        spread_cents: 2,
        day_volatility_pct: 1.2,
        day_volatility_sample_minutes: 60,
        regime: "TENDENCIA ALCISTA",
        qdi_vol_burst_ratio: 1.0,
        yes_bid: null,
        yes_ask: null,
        no_bid: null,
        no_ask: null,
      },
      cfg: {
        min_edge_cents: 5,
        max_spread_cents: 3,
        min_price_cents: 30,
        max_price_cents: 80,
        sl_cents: 15,
        tp_cents: 0,
        strike_shield_enabled: 1,
      },
    });

    // Bid is 90c (+28c winner). Stale 65% probability MUST be ignored so position holds to 100c!
    await (bot as any).checkTpSl(mockClient, cfg, ticker, 90, 8, { spreadCents: 2 });
    assert.equal(sellCalls, 0, "Stale >15s cached probability must NOT prematurely dump a winning Hold-to-Settlement position");
    assert.ok(bot.openPositions[ticker], "Position must remain open");

    // Now refresh analysis to <=15s fresh with calibrated fair_yes_cents = 88 (EV_hold 88c <= EV_exit 89.37c + 1c)
    const freshCached = (bot as any).lastMlAnalysisByTicker.get(ticker);
    freshCached.capturedAtMs = Date.now();
    freshCached.analysis.fair_yes_cents = 88;
    freshCached.analysis.prob_models.ensemble = 0.88;
    await (bot as any).checkTpSl(mockClient, cfg, ticker, 90, 8, { spreadCents: 2 });
    assert.equal(sellCalls, 1, "Fresh <=15s calibrated probability where Exit EV >= Hold EV - 1c must harvest cleanly");
    assert.equal(bot.openPositions[ticker], undefined);

    // Hard Stop Loss at <4.0m remaining on borderline Strike (-0.05x ATR > -0.12x ATR, exact -15c SL):
    // Must execute on TICK 1 immediately without waiting 2 ticks / 1.8s!
    const lateSlTicker = "KXBTC15M-26DEC042355-55";
    const closeLateIso = new Date(Date.now() + 2.8 * 60_000).toISOString(); // 2.8m left (< 4.0m!)
    bot.openPositions[lateSlTicker] = {
      side: "yes",
      entry_cents: 60,
      contracts: 8,
      tp_cents: 16,
      sl_cents: 15,
      close_time: closeLateIso,
      opened_at_ms: Date.now() - 120_000,
    };
    savePosition(cfg.mode, lateSlTicker, "yes", 60, 8, { user_id: user.id });
    (bot as any).setSpotContext("KXBTC15M", lateSlTicker, {
      ticker: lateSlTicker,
      spotPrice: 89_995, // -0.046x ATR borderline touch (> -0.12x ATR)
      targetPrice: 90_000,
      yesIsAbove: true,
      atrPct: 0.12,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: Date.now(),
    });

    await (bot as any).checkTpSl(mockClient, cfg, lateSlTicker, 45, 53, { spreadCents: 2 });
    assert.equal(sellCalls, 2, "Hard Stop Loss inside <4.0m must fire immediately on tick 1 without 2-tick hold");
    assert.equal(bot.openPositions[lateSlTicker], undefined);
  });

  it("KalshiClient.placeRestingSellOrder never double-sells fractional contracts on timeout/5xx, falling back only on HTTP 400/422", async () => {
    const client = new KalshiClient("test-key-fractional", testPrivateKeyPem, "demo");

    const seenCalls: Array<{ count: number; exactCountFp?: number }> = [];
    let failMode: "timeout" | "503" | "400" = "timeout";

    (client as any).placeOrderFast = async (params: any) => {
      seenCalls.push({ count: params.count, exactCountFp: params.exactCountFp });
      if (seenCalls.length === 1) {
        if (failMode === "timeout") {
          const err: any = new Error("The operation was aborted due to timeout");
          err.name = "AbortError";
          throw err;
        }
        if (failMode === "503") {
          const err: any = new Error("Kalshi HTTP 503 Service Unavailable");
          err.status = 503;
          throw err;
        }
        if (failMode === "400") {
          const err: any = new Error("Kalshi HTTP 400: invalid fractional count for whole-contract market");
          err.status = 400;
          throw err;
        }
      }
      return {
        filled: 0,
        order_id: "resting-tp-whole-10",
        client_order_id: "cid-tp-10",
        response: {},
      };
    };

    // 1. Network timeout -> must NOT place a 2nd resting GTC sell!
    await assert.rejects(() => client.placeRestingSellOrder("KXBTC15M-TEST", "yes", 10, 74, 10.45));
    assert.equal(seenCalls.length, 1, "Must NEVER send second GTC sell order after ambiguous timeout");

    // 2. HTTP 503 -> must NOT place a 2nd resting GTC sell!
    seenCalls.length = 0;
    failMode = "503";
    await assert.rejects(() => client.placeRestingSellOrder("KXBTC15M-TEST", "yes", 10, 74, 10.45));
    assert.equal(seenCalls.length, 1, "Must NEVER send second GTC sell order after ambiguous HTTP 503");

    // 3. Explicit HTTP 400 validation error -> cleanly retries once with Math.floor(10.45) = 10 whole contracts
    seenCalls.length = 0;
    failMode = "400";
    const okRes = await client.placeRestingSellOrder("KXBTC15M-TEST", "yes", 10, 74, 10.45);
    assert.equal(okRes.order_id, "resting-tp-whole-10");
    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[0].exactCountFp, 10.45);
    assert.equal(seenCalls[1].count, 10);
    assert.equal(seenCalls[1].exactCountFp, undefined);
  });

  it("Historical ML Bootstrap preserves cap_strike (yes_is_above=false) sign symmetry and Chicago weekend alignment", async () => {
    // 1. Verify Chicago weekend alignment vs UTC boundary timestamps:
    // Sunday 22:30 Chicago (UTC-6) = Monday 04:30 UTC -> MUST be weekend (1)
    const sunNightChicagoMs = Date.UTC(2026, 11, 7, 4, 30, 0);
    assert.equal(getMlChicagoCalendar(sunNightChicagoMs).is_weekend, true);
    const fSunNight = extractMlFeatureVector({
      price: 90_100,
      targetPrice: 90_000,
      yesIsAbove: true,
      minutesLeft: 7.5,
      yesAsk: 56,
      yesBid: 54,
      noAsk: 46,
      noBid: 44,
      spreadCents: 2,
      obiImbalance: 0,
      rsi: 55,
      ema5: 90_080,
      ema15: 90_020,
      vwap: 90_040,
      atrPct: 0.12,
      bbPos: 60,
      chg3mPct: 0.08,
      chg15mPct: 0.15,
      macro60mScore: 20,
      nowMs: sunNightChicagoMs,
    });
    assert.equal(fSunNight[13], 1, "Sunday 22:30 Chicago (Monday 04:30 UTC) must encode is_weekend=1");

    // Friday 20:30 Chicago (UTC-6) = Saturday 02:30 UTC -> MUST be weekday (0)
    const friNightChicagoMs = Date.UTC(2026, 11, 5, 2, 30, 0);
    assert.equal(getMlChicagoCalendar(friNightChicagoMs).is_weekend, false);
    const fFriNight = extractMlFeatureVector({
      price: 90_100,
      targetPrice: 90_000,
      yesIsAbove: true,
      minutesLeft: 7.5,
      yesAsk: 56,
      yesBid: 54,
      noAsk: 46,
      noBid: 44,
      spreadCents: 2,
      obiImbalance: 0,
      rsi: 55,
      ema5: 90_080,
      ema15: 90_020,
      vwap: 90_040,
      atrPct: 0.12,
      bbPos: 60,
      chg3mPct: 0.08,
      chg15mPct: 0.15,
      macro60mScore: 20,
      nowMs: friNightChicagoMs,
    });
    assert.equal(fFriNight[13], 0, "Friday 20:30 Chicago (Saturday 02:30 UTC) must encode is_weekend=0");

    // 2. Verify Historical Bootstrap floor_strike vs cap_strike directional parity with mocked public APIs
    const nowSec = Math.floor(Date.now() / 1000) - 3600;
    const round1CloseSec = Math.floor(nowSec / 900) * 900;
    const round1OpenSec = round1CloseSec - 900;
    const round2CloseSec = round1OpenSec;
    const round2OpenSec = round2CloseSec - 900;

    // 120 1-minute Spot bars around 90,250 (strictly ABOVE strike 90,000!)
    const startBarSec = round2OpenSec - 95 * 60;
    const klines: any[] = [];
    for (let ts = startBarSec; ts <= round1CloseSec + 120; ts += 60) {
      klines.push([ts * 1000, "90240", "90270", "90220", "90250", "15.5"]);
    }

    globalThis.fetch = (async (urlInput: any) => {
      const u = String(urlInput);
      if (u.includes("/markets?")) {
        return new Response(
          JSON.stringify({
            markets: [
              {
                ticker: "KXBTC15M-FLOOR-TEST",
                floor_strike: 90_000,
                open_time: new Date(round1OpenSec * 1000).toISOString(),
                close_time: new Date(round1CloseSec * 1000).toISOString(),
                result: "yes",
              },
              {
                ticker: "KXBTC15M-CAP-TEST",
                cap_strike: 90_000,
                open_time: new Date(round2OpenSec * 1000).toISOString(),
                close_time: new Date(round2CloseSec * 1000).toISOString(),
                result: "no",
              },
            ],
            cursor: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("/markets/candlesticks?")) {
        const makeKalshiBars = (openS: number, closeS: number, bidC: number, askC: number) => {
          const arr = [];
          for (let endTs = openS + 60; endTs <= closeS; endTs += 60) {
            arr.push({
              end_period_ts: endTs,
              yes_bid: { close: bidC },
              yes_ask: { close: askC },
              price: { close: Math.round((bidC + askC) / 2) },
              volume: 50,
            });
          }
          return arr;
        };
        return new Response(
          JSON.stringify({
            markets: [
              { market_ticker: "KXBTC15M-FLOOR-TEST", candlesticks: makeKalshiBars(round1OpenSec, round1CloseSec, 68, 70) },
              { market_ticker: "KXBTC15M-CAP-TEST", candlesticks: makeKalshiBars(round2OpenSec, round2CloseSec, 30, 32) },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("api.binance.us")) {
        return new Response(JSON.stringify(klines), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    try {
      const boot = await buildRealHistoricalMlRecords({
        seriesTickers: ["KXBTC15M"],
        days: 3,
        maxRoundsPerSeries: 40,
      });
      const floorRec = boot.records.find((r) => r.ticker === "KXBTC15M-FLOOR-TEST" && r.phase_bucket === "mid");
      const capRec = boot.records.find((r) => r.ticker === "KXBTC15M-CAP-TEST" && r.phase_bucket === "mid");
      assert.ok(floorRec, "Expected mid-phase record for floor_strike market");
      assert.ok(capRec, "Expected mid-phase record for cap_strike market");

      assert.equal(floorRec.yes_is_above, true);
      assert.ok(floorRec.features[0] > 0, "floor_strike with spot > strike must have positive strike_dist_atr");
      assert.ok((floorRec.spot_strike_distance ?? 0) > 0);
      assert.ok(floorRec.model_probs.gbm_classic > 0.5);

      assert.equal(capRec.yes_is_above, false);
      assert.ok(capRec.features[0] < 0, "cap_strike with spot > strike must have negative strike_dist_atr");
      assert.ok((capRec.spot_strike_distance ?? 0) < 0);
      assert.ok(capRec.model_probs.gbm_classic < 0.5, "cap_strike with spot > strike must yield <50% YES GBM probability");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. Verify micro-variance standardization precision in trainLogisticLocalMlModel (no 1.0 + diff^2 - 1.0 cancellation)
    const synthRecords: MlDatasetRecord[] = [];
    const baseMs = Date.UTC(2026, 10, 20, 14, 0, 0);
    for (let i = 0; i < 60; i++) {
      const dayShift = Math.floor(i / 8) * 86_400_000;
      const roundOpen = baseMs + dayShift + (i % 8) * 900_000;
      const win = i % 2 === 0 ? 1 : 0;
      const feats = new Array(ML_FEATURE_NAMES.length).fill(0);
      feats[0] = win ? 0.8 : -0.8;
      feats[1] = 0.8; // late phase
      feats[2] = win ? 0.62 : 0.38;
      feats[8] = 0.01 + (win ? 2e-5 : -2e-5); // micro-variance feature (~4e-10 squared diff)
      synthRecords.push({
        id: i + 1,
        ticker: `KXBTC15M-SYNTH-${i}`,
        series_ticker: "KXBTC15M",
        round_id: `KXBTC15M-SYNTH-${i}`,
        captured_at: new Date(roundOpen + 850_000).toISOString(),
        close_time: new Date(roundOpen + 900_000).toISOString(),
        phase_bucket: "late",
        target_price: 90_000,
        yes_is_above: true,
        spot_price: win ? 90_100 : 89_900,
        features: feats,
        model_probs: { ensemble: feats[2], gbm_classic: feats[2], parkinson_drift: feats[2], student_t_jumps: feats[2], mean_reversion_ou: feats[2] },
        bot_decision: "WAIT",
        seconds_left: 50,
        quote_source: "orderbook",
        book_state: "two_sided",
        price_valid: true,
        quotes_imputed: false,
        yes_bid: win ? 61 : 37,
        yes_ask: win ? 62 : 38,
        no_bid: win ? 38 : 62,
        no_ask: win ? 39 : 63,
        yes_mid_prob: feats[2],
        outcome_yes: win as 0 | 1,
        resolved_at: new Date(roundOpen + 905_000).toISOString(),
        resolution_source: "kalshi_settlement",
      });
    }
    const trained = trainLogisticLocalMlModel(synthRecords);
    assert.equal(trained.ok, true, trained.error || "Logistic training should succeed");
    assert.ok(trained.artifact?.stds && trained.artifact.stds[8] < 1e-3 && trained.artifact.stds[8] > 1e-6);
  });

  it("Blocks /assets/aistudio over HTTP, enforces 409 concurrency lock on ML bootstrap, and maintains 100% bidirectional UI/Server config parity", async () => {
    resetInMemoryDbForTest();
    const adminPass = process.env.ADMIN_PASS || "AdminPass#2026";
    // Create an explicit admin test account for API route verification
    const admin = createUser("admin_audit@kalshi.local", adminPass, "admin", "lifetime", 3650)!;
    assert.ok(admin);
    const adminCookie = await loginAndGetCookie("admin_audit@kalshi.local", adminPass);

    // 1. /assets/aistudio/* must NEVER be exposed publicly or to authenticated sessions
    const leakUnauth = await origFetch(`${baseUrl}/assets/aistudio/Paste_December_01__2026_-_11_50AM_09efcad0`);
    assert.equal(leakUnauth.status, 404);
    const leakAuth = await origFetch(`${baseUrl}/assets/aistudio/kalshi-config-ganadora-btc-eth-24x7__3__f823f043.json`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(leakAuth.status, 404);

    // 2. Concurrent POST /api/admin/ml/bootstrap-historical must return 409 Conflict on second in-flight call
    let releaseExternalFetch!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseExternalFetch = resolve;
    });
    globalThis.fetch = (async (urlInput: any, init?: any) => {
      const u = String(urlInput);
      if (u.startsWith(baseUrl)) {
        return origFetch(urlInput, init);
      }
      await gatePromise;
      return new Response(JSON.stringify({ markets: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    try {
      const req1Promise = origFetch(`${baseUrl}/api/admin/ml/bootstrap-historical`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: baseUrl,
        },
        body: JSON.stringify({ days: 3, series_tickers: ["KXBTC15M", "INVALID_SERIES_XYZ"] }),
      });

      // Give req1 a tick to acquire activeMlAdminJob
      await new Promise((r) => setTimeout(r, 25));

      const req2Res = await origFetch(`${baseUrl}/api/admin/ml/bootstrap-historical`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: baseUrl,
        },
        body: JSON.stringify({ days: 3 }),
      });
      assert.equal(req2Res.status, 409, "Concurrent ML bootstrap request must be rejected with 409 Conflict");
      const req2Json: any = await req2Res.json();
      assert.equal(req2Json.ok, false);

      releaseExternalFetch();
      const req1Res = await req1Promise;
      assert.equal(req1Res.status, 400); // Empty mocked markets -> clean 400 after releasing lock

      // Verify lock was cleanly released in `finally`
      const afterReleaseRes = await origFetch(`${baseUrl}/api/admin/ml/train`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie,
          Origin: baseUrl,
        },
        body: JSON.stringify({}),
      });
      assert.notEqual(afterReleaseRes.status, 409, "ML admin mutex must be released after completion");
    } finally {
      releaseExternalFetch();
      globalThis.fetch = origFetch;
    }

    // 3. 100% Bidirectional parity between CONFIG_NUMERIC_FIELD_SPECS and CLIENT_CONFIG_NUMERIC_SPECS
    const coreJs = fs.readFileSync(path.join(process.cwd(), "public", "app-core.js"), "utf8");
    const sandbox: Record<string, any> = {
      STATE: { lang: "es" },
      window: { addEventListener: () => {} },
      document: { addEventListener: () => {}, getElementById: () => null },
      navigator: { onLine: true, sendBeacon: () => true },
      localStorage: { getItem: () => null, setItem: () => {} },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      setTimeout,
      clearTimeout,
    };
    vm.createContext(sandbox);
    vm.runInContext(`${coreJs}\n;globalThis.__specs = CLIENT_CONFIG_NUMERIC_SPECS;`, sandbox);
    const clientSpecs = sandbox.__specs as Record<string, any>;

    const serverKeys = Object.keys(CONFIG_NUMERIC_FIELD_SPECS).sort();
    const clientKeys = Object.keys(clientSpecs).sort();
    assert.deepEqual(clientKeys, serverKeys, "CLIENT_CONFIG_NUMERIC_SPECS and CONFIG_NUMERIC_FIELD_SPECS must match 1:1 in both directions");

    // 4. Every field synced in syncFormFromConfig(c) must also be serialized in collectConfigParamsFromForm()
    const liveJs = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf8");
    const syncBlock = liveJs.match(/function syncFormFromConfig\(c\)\s*\{([\s\S]*?)\n\s{4}\}/)?.[1] || "";
    const syncArrBlock = syncBlock.match(/const fields = \[([\s\S]*?)\];/)?.[1] || "";
    const syncKeys = [...syncArrBlock.matchAll(/"([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);

    const collectBlock = liveJs.match(/function collectConfigParamsFromForm\(\)\s*\{([\s\S]*?)\n\s{4}\}/)?.[1] || "";
    const collectKeys = new Set([...collectBlock.matchAll(/^\s{8}([a-zA-Z0-9_]+):/gm)].map((m) => m[1]));
    const missingInCollect = syncKeys.filter((k) => !collectKeys.has(k));
    assert.deepEqual(
      missingInCollect,
      [],
      `All fields in syncFormFromConfig must be serialized in collectConfigParamsFromForm, missing: ${missingInCollect.join(", ")}`
    );
  });
});
