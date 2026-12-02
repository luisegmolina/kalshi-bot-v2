import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  flushDbToDisk,
  getBotRuntimeRiskState,
  getConfig,
  getLocalDateInfo,
  initDb,
  isSessionSigRevoked,
  pruneExpiredRevokedSessions,
  recordRevokedSessionSig,
  resetInMemoryDbForTest,
  saveConfig,
  setPersistPathForTest,
} from "./database.js";
import { KalshiClient } from "./kalshiClient.js";
import { KalshiWsStream } from "./kalshiWs.js";
import { kalshiEffectiveFeePerContractCents, kalshiOrderFeeUsd } from "./marketAnalyzer.js";
import { botManager, calcNetClosePnlUsd } from "./botEngine.js";

const TEST_RSA_PEM = crypto
  .generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  .privateKey as string;

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  setPersistPathForTest(null);
  botManager.resetForTest();
});

describe("24/7 Production Hardening Audit Suite", () => {
  it("CRIT-6: KalshiClient syncs server clock offset from HTTP Date headers", async () => {
    const client = new KalshiClient("test-key", TEST_RSA_PEM, "demo");
    const futureMs = Date.now() + 8_000;
    const futureDateHdr = new Date(futureMs).toUTCString();

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ balance: 10000 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          date: futureDateHdr,
        },
      })) as typeof fetch;

    const bal = await client.getBalance();
    assert.equal(bal, 100);
    const offset = client.getClockOffsetMs();
    assert.ok(offset >= 6_000 && offset <= 10_000, `Expected ~+8000ms offset, got ${offset}ms`);
    const syncedNow = client.getSyncedNowMs();
    assert.ok(syncedNow - Date.now() >= 6_000, "getSyncedNowMs() must incorporate Kalshi server clock offset");
    await client.close();
  });

  it("CRIT-1/2: getLiveOrderbookSummaryFast({ forExecution: true }) rejects stale WS books and HTTP error cache fallbacks", async () => {
    const client = new KalshiClient("test-key", TEST_RSA_PEM, "demo");
    const ticker = "KXBTC15M-26DEC02-T100";

    // Seed a 1s-old cached orderbook via successful HTTP fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          orderbook: {
            yes: [[48, 20]],
            no: [[50, 20]],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    const warm = await client.getLiveOrderbookSummaryFast(ticker, 3);
    assert.equal(warm.summary.yes_bid, 48);
    assert.equal(warm.summary.yes_ask, 50);

    // Inject a 10-second-old WS book AND fail HTTP with 503
    (client as any).wsStream = {
      isConnected: () => true,
      ensureSubscribed: () => {},
      close: () => {},
      getBookSummary: (_tk: string, maxAgeMs: number, _topN: number, quietMaxAgeMs?: number) => {
        const effMax = Math.max(maxAgeMs, quietMaxAgeMs ?? 0);
        // Pretend WS quote is 10_000ms old -> rejected when effMax = 2500
        if (effMax < 10_000) return null;
        return {
          yes_bid: 48,
          yes_ask: 50,
          no_bid: 50,
          no_ask: 52,
          yes_levels: [[48, 20]],
          no_levels: [[50, 20]],
          updated_at_ms: Date.now() - 10_000,
        };
      },
    };

    // Age the HTTP cache past 250ms execution window
    const obCache: Map<string, { ts: number; data: any }> = (client as any).orderbookCache;
    const entry = obCache.get(ticker);
    if (entry) entry.ts = Date.now() - 1_500;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "service unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const execRes = await client.getLiveOrderbookSummaryFast(ticker, 3, { forExecution: true });
    assert.equal(execRes.source, "http_error", "Execution path must fail closed on HTTP error instead of returning stale book");
    assert.equal(execRes.summary.yes_ask, null);
    assert.equal(execRes.summary.no_ask, null);
    await client.close();
  });

  it("CRIT-3: placeOrderFast reconciles executed order by client_order_id after network timeout", async () => {
    const client = new KalshiClient("test-key", TEST_RSA_PEM, "demo");
    let capturedClientOrderId = "";
    let callIdx = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      callIdx++;
      if (init?.method === "POST" && url.includes("/orders")) {
        const body = JSON.parse(String(init.body || "{}"));
        capturedClientOrderId = String(body.client_order_id || "");
        const err = new Error("The operation was aborted due to timeout");
        err.name = "AbortError";
        throw err;
      }
      if (url.includes("/portfolio/orders") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            orders: [
              {
                order_id: "ord-reconciled-999",
                client_order_id: capturedClientOrderId,
                ticker: "KXBTC15M-26DEC02-T101",
                status: "executed",
                fill_count: 5,
                average_fill_price: "0.5400",
                yes_price: 54,
                yes_price_dollars: "0.5400",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const res = await client.placeOrderFast({
      ticker: "KXBTC15M-26DEC02-T101",
      side: "yes",
      action: "buy",
      count: 5,
      priceCents: 55,
      orderType: "ioc",
    });

    assert.equal(res.order_id, "ord-reconciled-999");
    assert.equal(res.filled, 5);
    assert.equal(res.avg_price_cents, 54);
    assert.ok(callIdx >= 2, "Must query Kalshi orders after timeout to reconcile");
    await client.close();
  });

  it("ALTO-1: KalshiWsStream deduplicates concurrent orderbook_delta subscribes until ACK arrives", () => {
    const stream = new KalshiWsStream("wss://demo-api.kalshi.co/trade-api/ws/v2", () => ({}));
    const sentFrames: any[] = [];
    // Inject connected state & frame capture
    (stream as any).connected = true;
    (stream as any).sendJson = (obj: any) => sentFrames.push(obj);

    // Call ensureSubscribed twice concurrently before subscribed ACK arrives
    stream.ensureSubscribed(["KXBTC15M-A"]);
    stream.ensureSubscribed(["KXETH15M-B"]);

    const subFrames = sentFrames.filter((f) => f.cmd === "subscribe");
    assert.equal(subFrames.length, 1, "Must send only ONE subscribe frame while ACK is pending");
    assert.deepEqual(subFrames[0].params.market_tickers, ["KXBTC15M-A"]);

    // Simulate Kalshi returning subscribed ACK with sid=42
    (stream as any).handleTextMessage(
      JSON.stringify({
        type: "subscribed",
        msg: { channel: "orderbook_delta", sid: 42 },
      })
    );

    const updateFrames = sentFrames.filter((f) => f.cmd === "update_subscription");
    assert.equal(updateFrames.length, 1, "Queued ticker must be flushed via update_subscription after ACK");
    assert.equal(updateFrames[0].params.sid, 42);
    assert.equal(updateFrames[0].params.action, "add_markets");
    assert.deepEqual(updateFrames[0].params.market_tickers, ["KXETH15M-B"]);
    stream.close();
  });

  it("ALTO-3: kalshiOrderFeeUsd applies exact per-order ceil-to-cent rounding", () => {
    // 1 ct @ 90c taker: 0.07 * 1 * 0.9 * 0.1 = $0.0063 -> ceil to $0.01
    assert.equal(kalshiOrderFeeUsd(90, 1, false), 0.01);
    // 1 ct @ 50c taker: 0.07 * 1 * 0.5 * 0.5 = $0.0175 -> ceil to $0.02
    assert.equal(kalshiOrderFeeUsd(50, 1, false), 0.02);
    // 10 ct @ 40c taker: 0.07 * 10 * 0.4 * 0.6 = $0.168 -> ceil to $0.17
    assert.equal(kalshiOrderFeeUsd(40, 10, false), 0.17);
    // 1 ct @ 50c maker: 0.0175 * 1 * 0.5 * 0.5 = $0.004375 -> ceil to $0.01
    assert.equal(kalshiOrderFeeUsd(50, 1, true), 0.01);
    // Effective per-contract fee reflects ceil penalty on 1-contract trades
    assert.equal(kalshiEffectiveFeePerContractCents(90, 1, false), 1);

    const pnl = calcNetClosePnlUsd(90, 95, 1, false, false);
    assert.equal(pnl.grossUsd, 0.05);
    assert.equal(pnl.feesUsd, 0.02);
    assert.equal(pnl.netUsd, 0.03);
  });

  it("ALTO-4/5 & MED-4: Risk state + revoked sessions survive restart, clientSig hashes PEM, and in-flight lock lasts 40s", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kalshi-resilience-"));
    const dbPath = path.join(tmpDir, "state.json");
    try {
      setPersistPathForTest(dbPath);
      resetInMemoryDbForTest();
      initDb();

      saveConfig(
        {
          mode: "demo",
          api_key_id: "key-123",
          private_key_pem: TEST_RSA_PEM,
        },
        1
      );

      const bot1 = botManager.getBot(1);
      const cfg = getConfig(1);
      bot1.getClient(cfg);
      const sig = String((bot1 as any).clientSig || "");
      assert.ok(sig.includes("key-123::"), "clientSig should include key id");
      assert.ok(!sig.includes("BEGIN PRIVATE KEY"), "clientSig must NOT store raw PEM text");
      assert.ok(sig.length < 160, "clientSig should contain compact SHA-256 hex digest");

      // In-flight lock must hold past 25s (up to 40s) for 30s Maker timeouts
      const t0 = Date.now();
      bot1.markTickerOrderInFlight("KXBTC15M-LOCK");
      assert.equal(bot1.isTickerOrderInFlight("KXBTC15M-LOCK", t0 + 32_000), true);
      assert.equal(bot1.isTickerOrderInFlight("KXBTC15M-LOCK", t0 + 41_000), false);

      // Mutate risk locks & series SL pause, then flush to disk
      const { dayKey } = getLocalDateInfo();
      bot1.closeOnly = true;
      bot1.autoCloseOnlyDay = dayKey;
      bot1.autoCloseOnlySource = "trailing_lock";
      bot1.peakTodayPnlByDay = { dayKey, peakUsd: 84.5 };
      bot1.recordSeriesOutcome("KXNEAR15M-26DEC02-B1", "SL");
      bot1.recordSeriesOutcome("KXNEAR15M-26DEC02-B2", "SL");
      bot1.persistRiskState("demo");

      // Revoke a session signature
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      recordRevokedSessionSig("revoked-sig-abc", futureExp);
      assert.equal(isSessionSigRevoked("revoked-sig-abc"), true);

      assert.equal(flushDbToDisk(), true);

      // Simulate full process restart
      botManager.resetForTest();
      resetInMemoryDbForTest();
      initDb();

      // Verify revoked session survived restart
      assert.equal(isSessionSigRevoked("revoked-sig-abc"), true);
      assert.equal(pruneExpiredRevokedSessions(futureExp + 10), 1);
      assert.equal(isSessionSigRevoked("revoked-sig-abc", futureExp + 10), false);

      // Verify bot risk state survived restart
      const persisted = getBotRuntimeRiskState(1, "demo");
      assert.ok(persisted, "BotRuntimeRiskState must be persisted on disk");
      assert.equal(persisted!.close_only, true);
      assert.equal(persisted!.auto_close_only_source, "trailing_lock");
      assert.equal(persisted!.peak_today_pnl_by_day[dayKey], 84.5);

      const bot2 = botManager.getBot(1);
      assert.equal(bot2.closeOnly, true);
      assert.equal(bot2.autoCloseOnlyDay, dayKey);
      assert.equal(bot2.autoCloseOnlySource, "trailing_lock");
      assert.equal(bot2.peakTodayPnlByDay.peakUsd, 84.5);
      const paused = bot2.getPausedSeriesList();
      assert.ok(paused.some((p) => p.series === "KXNEAR15M"), "Series SL pause must survive process restart");
    } finally {
      setPersistPathForTest(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
