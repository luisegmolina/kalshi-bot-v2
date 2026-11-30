import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  KalshiClient,
  toEventBookOrder,
  parseRestingOrder,
  extractOrderFill,
  formatKalshiErrorMessage,
} from "./kalshiClient.js";
import { resolveKalshiApiBaseUrl, resolveKalshiWsUrl } from "./kalshiEndpoints.js";

const { privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Kalshi V2 pure order helpers", () => {
  it("maps all 4 (YES/NO x BUY/SELL) combinations into YES-space event-book bids/asks", () => {
    const buyYes = toEventBookOrder("yes", "buy", 62);
    assert.deepEqual(buyYes, { bookSide: "bid", priceDollars: "0.6200", execCents: 62 });

    const sellYes = toEventBookOrder("yes", "sell", 74);
    assert.deepEqual(sellYes, { bookSide: "ask", priceDollars: "0.7400", execCents: 74 });

    const buyNo = toEventBookOrder("no", "buy", 40);
    assert.deepEqual(buyNo, { bookSide: "ask", priceDollars: "0.6000", execCents: 40 });

    const sellNo = toEventBookOrder("no", "sell", 35);
    assert.deepEqual(sellNo, { bookSide: "bid", priceDollars: "0.6500", execCents: 35 });
  });

  it("parses both V2 bid/ask and legacy yes/no resting orders cleanly", () => {
    const v2 = parseRestingOrder({
      order_id: "ord-v2-1",
      client_order_id: "cid-1",
      ticker: "KXBTC15M-26NOV-T90000",
      side: "bid",
      price: "0.5400",
      remaining_count_fp: "3.00",
      fill_count_fp: "1.00",
      exchange_index: 4,
      status: "resting",
    });
    assert.equal(v2.order_id, "ord-v2-1");
    assert.equal(v2.side, "yes");
    assert.equal(v2.action, "buy");
    assert.equal(v2.price_cents, 54);
    assert.equal(v2.remaining_count, 3);
    assert.equal(v2.filled_count, 1);
    assert.equal(v2.total_count, 4);
    assert.equal(v2.exchange_index, 4);

    const legacy = parseRestingOrder({
      order_id: "ord-leg-2",
      ticker: "KXETH15M-26NOV-T3200",
      side: "no",
      action: "sell",
      no_price: 71,
      remaining_count: 5,
      fill_count: 0,
      status: "resting",
    });
    assert.equal(legacy.side, "no");
    assert.equal(legacy.action, "sell");
    assert.equal(legacy.book_side, "bid");
    assert.equal(legacy.price_cents, 71);
    assert.equal(legacy.remaining_count, 5);

    // V2 Event Book TP sell on NO position (side="bid", price="0.3500" => SELL NO @ 65¢)
    const v2NoTp = parseRestingOrder(
      {
        order_id: "ord-tp-no-1",
        ticker: "KXBTC15M-26NOV-T90000",
        side: "bid",
        price: "0.3500",
        remaining_count_fp: "4.00",
        status: "resting",
      },
      { noPositionTpOrderIds: new Set(["ord-tp-no-1"]) }
    );
    assert.equal(v2NoTp.side, "no");
    assert.equal(v2NoTp.action, "sell");
    assert.equal(v2NoTp.book_side, "bid");
    assert.equal(v2NoTp.price_cents, 65);
  });

  it("extracts fills and converts NO average_fill_price from YES-book space", () => {
    const fill = extractOrderFill(
      {
        order: {
          order_id: "o-99",
          client_order_id: "c-99",
          fill_count_fp: "2.00",
          remaining_count_fp: "0.00",
          average_fill_price: "0.6200",
          status: "executed",
          exchange_index: 2,
        },
      },
      "no",
      40
    );
    assert.equal(fill.filled, 2);
    assert.equal(fill.remaining, 0);
    assert.equal(fill.avg_price_cents, 38); // 100 - 62
    assert.equal(fill.exchange_index, 2);
  });

  it("parseOrderbookSummary nulls the legs of a crossed book (WS-guard mirror)", () => {
    // Crossed HTTP book (yes_bid 97 + no_bid 8 = 105 > 100): the legs must not
    // reach the collector or the trading paths as executable prices.
    const crossed = KalshiClient.parseOrderbookSummary({
      orderbook: {
        yes: [[97, 10]],
        no: [[8, 10]],
      },
    });
    assert.equal(crossed.yes_bid, null);
    assert.equal(crossed.no_bid, null);
    assert.equal(crossed.yes_ask, null);
    assert.equal(crossed.no_ask, null);
    // The level arrays stay as raw evidence (depth/display only).
    assert.deepEqual(crossed.yes_levels, [[97, 10]]);
    assert.deepEqual(crossed.no_levels, [[8, 10]]);

    // A locked book (sum exactly 100, spread 0) still passes, like the WS guard.
    const locked = KalshiClient.parseOrderbookSummary({
      orderbook: {
        yes: [[98, 10]],
        no: [[2, 10]],
      },
    });
    assert.equal(locked.yes_bid, 98);
    assert.equal(locked.yes_ask, 98);
    assert.equal(locked.no_bid, 2);
    assert.equal(locked.no_ask, 2);

    // A normal book is untouched.
    const normal = KalshiClient.parseOrderbookSummary({
      orderbook: {
        yes: [[60, 10]],
        no: [[38, 10]],
      },
    });
    assert.equal(normal.yes_bid, 60);
    assert.equal(normal.yes_ask, 62);
    assert.equal(normal.no_bid, 38);
    assert.equal(normal.no_ask, 40);
  });
});

describe("KalshiClient ultra-fast V2 endpoints", () => {
  it("uses configured HTTPS/WSS endpoints and rejects insecure endpoint overrides", () => {
    const previous = {
      liveBase: process.env.KALSHI_LIVE_BASE_URL,
      demoWs: process.env.KALSHI_DEMO_WS_URL,
    };
    try {
      process.env.KALSHI_LIVE_BASE_URL = "https://api.example.test";
      process.env.KALSHI_DEMO_WS_URL = "wss://stream.example.test/trade-api/ws/v2";
      assert.equal(resolveKalshiApiBaseUrl("live"), "https://api.example.test");
      assert.equal(resolveKalshiWsUrl("demo"), "wss://stream.example.test/trade-api/ws/v2");
      assert.equal(new KalshiClient("test-key", privateKey, "live").baseUrl, "https://api.example.test");

      process.env.KALSHI_LIVE_BASE_URL = "http://api.example.test";
      assert.throws(() => resolveKalshiApiBaseUrl("live"), /HTTPS origin/);
      process.env.KALSHI_DEMO_WS_URL = "ws://stream.example.test/trade-api/ws/v2";
      assert.throws(() => resolveKalshiWsUrl("demo"), /WSS URL/);
    } finally {
      if (previous.liveBase === undefined) delete process.env.KALSHI_LIVE_BASE_URL;
      else process.env.KALSHI_LIVE_BASE_URL = previous.liveBase;
      if (previous.demoWs === undefined) delete process.env.KALSHI_DEMO_WS_URL;
      else process.env.KALSHI_DEMO_WS_URL = previous.demoWs;
    }
  });

  it("applies the request timeout until the response body has been consumed", async () => {
    let sawAbort = false;
    globalThis.fetch = (async (_url: any, init: any) => ({
      status: 200,
      text: () =>
        new Promise((resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => {
              sawAbort = true;
              reject(new Error("response body aborted"));
            },
            { once: true }
          );
          setTimeout(() => resolve("{}"), 40);
        }),
    })) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");
    await assert.rejects(
      client.request("GET", "/trade-api/v2/test", undefined, { timeoutMs: 5, maxRetries: 0 }),
      /response body aborted/
    );
    assert.equal(sawAbort, true);
  });

  it("placeOrderFast sends IOC/Limit orders to /portfolio/events/orders with slippage and reduce_only", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return new Response(
        JSON.stringify({
          order: {
            order_id: "fast-1",
            client_order_id: "cli-1",
            fill_count_fp: "2.00",
            remaining_count_fp: "0.00",
            average_fill_price: "0.5800",
            status: "executed",
            exchange_index: 3,
          },
        }),
        { status: 200 }
      );
    }) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");
    const res = await client.placeOrderFast({
      ticker: "KXBTC15M-TEST",
      side: "yes",
      action: "sell",
      count: 2,
      priceCents: 60,
      orderType: "ioc",
      reduceOnly: true,
      slippageCents: 2,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith("/trade-api/v2/portfolio/events/orders"));
    assert.equal(calls[0].body.side, "ask");
    assert.equal(calls[0].body.price, "0.5800"); // 60 - 2 slippage
    assert.equal(calls[0].body.reduce_only, true);
    assert.equal(calls[0].body.time_in_force, "immediate_or_cancel");
    assert.equal(res.filled, 2);
    assert.equal(res.avg_price_cents, 58);
    assert.equal(res.exchange_index, 3);
  });

  it("amendOrder hits /amend, handles AMEND_ORDER_NO_OP, and supports fallbackCancelReplace", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ order: { order_id: "ord-1", client_order_id: "u-1" } }), { status: 200 });
      }
      if (calls.length === 2) {
        return new Response(JSON.stringify({ code: "AMEND_ORDER_NO_OP" }), { status: 400 });
      }
      if (calls.length === 3) {
        return new Response(JSON.stringify({ error: "cannot amend price" }), { status: 400 });
      }
      if (calls.length === 4) {
        // Cancel during fallback
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      // Replace create
      return new Response(JSON.stringify({ order: { order_id: "ord-new-2", status: "resting" } }), { status: 200 });
    }) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");

    // 1. Direct in-place amend
    const okRes = await client.amendOrder("ord-1", {
      ticker: "KXBTC15M-TEST",
      side: "yes",
      action: "sell",
      priceCents: 72,
      remainingCount: 3,
      filledCount: 1,
      exchangeIndex: 2,
    });
    assert.equal(okRes.amended, true);
    assert.equal(okRes.total_count, 4);
    assert.equal(calls[0].body.count, "4.00");
    assert.equal(calls[0].body.price, "0.7200");
    assert.equal(calls[0].body.exchange_index, 2);

    // 2. NO_OP treated cleanly as ok
    const noopRes = await client.amendOrder("ord-1", {
      ticker: "KXBTC15M-TEST",
      side: "yes",
      action: "sell",
      priceCents: 72,
      remainingCount: 3,
    });
    assert.equal(noopRes.ok, true);
    assert.equal(noopRes.noop, true);

    // 3. Fallback cancel + replace when amend rejects
    const repRes = await client.amendOrder("ord-1", {
      ticker: "KXBTC15M-TEST",
      side: "yes",
      action: "sell",
      priceCents: 75,
      remainingCount: 3,
      fallbackCancelReplace: true,
    });
    assert.equal(repRes.ok, true);
    assert.equal(repRes.replaced, true);
    assert.equal(repRes.order_id, "ord-new-2");
    assert.equal(calls[3].method, "DELETE");
    assert.ok(calls[3].url.includes("exchange_index=-1"));
    assert.ok(calls[3].url.includes("market_ticker=KXBTC15M-TEST"));
  });

  it("cancelOrderFast sends shard-routed exchange_index and market_ticker query params", async () => {
    let capturedUrl = "";
    globalThis.fetch = (async (url: any) => {
      capturedUrl = String(url);
      return new Response("{}", { status: 200 });
    }) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");
    const r = await client.cancelOrderFast("ord-xyz", { marketTicker: "KXSOL15M-1", exchangeIndex: 5 });
    assert.equal(r.ok, true);
    assert.ok(capturedUrl.includes("/trade-api/v2/portfolio/events/orders/ord-xyz?"));
    assert.ok(capturedUrl.includes("market_ticker=KXSOL15M-1"));
    assert.ok(capturedUrl.includes("exchange_index=5"));
  });

  it("cancelBatchOrders uses /events/orders/batched and falls back to parallel single cancels", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push(`${init.method} ${String(url)}`);
      if (String(url).includes("/batched")) {
        return new Response("batch unsupported", { status: 400 });
      }
      return new Response("{}", { status: 200 });
    }) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");
    const res = await client.cancelBatchOrders([
      { order_id: "o1", ticker: "KXBTC15M-A", exchange_index: 1 },
      { order_id: "o2", ticker: "KXBTC15M-A", exchange_index: 2 },
    ]);
    assert.equal(res.canceled, 2);
    assert.equal(calls.length, 3);
    assert.ok(calls[0].includes("/events/orders/batched"));
  });

  it("extractOrderFill sums taker_fill_count + maker_fill_count and handles executed fallback", () => {
    const splitFill = extractOrderFill(
      {
        order: {
          order_id: "o-split",
          taker_fill_count_fp: "2.00",
          maker_fill_count_fp: "3.00",
          remaining_count_fp: "0.00",
          yes_price: 52,
          status: "executed",
        },
      },
      "yes",
      52
    );
    assert.equal(splitFill.filled, 5);
    assert.equal(splitFill.avg_price_cents, 52);

    const execFallback = extractOrderFill(
      {
        order: {
          order_id: "o-exec",
          status: "executed",
          initial_count_fp: "4.00",
          remaining_count_fp: "0.00",
        },
      },
      "yes",
      60
    );
    assert.equal(execFallback.filled, 4);
  });

  it("formatKalshiErrorMessage converts raw HTTP/JSON Kalshi errors into clean Spanish messages", () => {
    const e401 = formatKalshiErrorMessage('Kalshi HTTP 401: {"error":{"code":"unauthorized","message":"bad sig"}}');
    assert.ok(e401.toLowerCase().includes("credenciales") || e401.toLowerCase().includes("api key"));

    const eBal = formatKalshiErrorMessage('Kalshi HTTP 400: {"error":{"code":"insufficient_balance","message":"not enough cash"}}');
    assert.ok(eBal.toLowerCase().includes("saldo insuficiente"));

    const eClosed = formatKalshiErrorMessage('Kalshi HTTP 400: {"error":{"code":"market_closed","message":"Market is closed"}}');
    assert.ok(eClosed.toLowerCase().includes("cerró") || eClosed.toLowerCase().includes("cerrado"));

    const e429 = formatKalshiErrorMessage("Kalshi HTTP 429: too many requests");
    assert.ok(e429.toLowerCase().includes("peticiones") || e429.includes("429"));
  });

  it("retries GET /orderbook transparently on transient CloudFront HTTP 503 errors", async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      if (attempts === 1) {
        return new Response("<html>503 Service Temporarily Unavailable</html>", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          orderbook: {
            yes: [[54, 12]],
            no: [[44, 15]],
          },
        }),
        { status: 200 }
      );
    }) as any;

    const client = new KalshiClient("test-key", privateKey, "demo");
    const ob = await client.getLiveOrderbookSummaryFast("KXCOPPER15M-TEST", 3);
    assert.equal(attempts, 2);
    assert.equal(ob.summary.yes_bid, 54);
    assert.equal(ob.summary.no_bid, 44);
    assert.equal(ob.summary.yes_ask, 56);
  });
});

