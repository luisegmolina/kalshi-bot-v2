import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  AI_FALLBACK_MODEL_NAME,
  AI_MODEL_NAME,
  GEMINI_HTTP_TIMEOUT_MS,
  generateStructuredJsonWithRetry,
  getAiLatencyMetrics,
  isModelInCooldown,
  resetAiModelHealth,
} from "./aiTrader.js";
import {
  clearMarketEndpointCooldownsForTest,
  fetchCandles1m,
  isMarketEndpointInCooldown,
  raceFirstValidCandles,
  type Candle,
} from "./marketAnalyzer.js";
import {
  KalshiClient,
  clearSharedKalshiMarketCaches,
  setSharedMarketCacheForTest,
} from "./kalshiClient.js";

function makeTestRsaPem(): string {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

test("AI Speed #1: Speculative hedging fires flash-lite when primary stalls, omits maxOutputTokens on Gemini 4, and records EWMA latency", async () => {
  resetAiModelHealth();
  const seenConfigs: Array<{ model: string; hasMaxOutputTokens: boolean; systemInstruction?: string }> = [];

  // Scenario A: Primary responds fast (< hedgeDelayMs) -> hedge NEVER fires (1 single call)
  const fastRes = await generateStructuredJsonWithRetry(null, "fast prompt", {}, {
    hedgeDelayMs: 60,
    systemInstruction: "Sys fast",
    invoker: async ({ model, config }) => {
      seenConfigs.push({
        model,
        hasMaxOutputTokens: "maxOutputTokens" in config,
        systemInstruction: config.systemInstruction,
      });
      return { text: '{"decision":"yes"}' };
    },
  });
  assert.equal(fastRes.modelUsed, AI_MODEL_NAME);
  assert.equal(seenConfigs.length, 1, "Fast primary must not trigger speculative hedge");
  assert.equal(seenConfigs[0].hasMaxOutputTokens, true, "gemini-3.1-flash-lite primary sets bounded maxOutputTokens");
  assert.equal(seenConfigs[0].systemInstruction, "Sys fast");

  // Verify Gemini 4 override still omits maxOutputTokens so thinking tokens never truncate JSON
  const prevModelEnv = process.env.GEMINI_MODEL;
  process.env.GEMINI_MODEL = "gemini-4-hydrogen";
  try {
    let gem4HasMaxTokens = true;
    await generateStructuredJsonWithRetry(null, "gem4 prompt", {}, {
      invoker: async ({ config }) => {
        gem4HasMaxTokens = "maxOutputTokens" in config;
        return { text: '{"decision":"yes"}' };
      },
    });
    assert.equal(gem4HasMaxTokens, false, "Gemini 4 must omit maxOutputTokens so thinking tokens never truncate JSON");
  } finally {
    if (prevModelEnv === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevModelEnv;
    resetAiModelHealth();
  }

  // Scenario B: Primary stalls (> hedgeDelayMs) -> flash-lite hedge wins immediately in ~35ms!
  // Losing 2 consecutive hedge races routes primary into a 60s slow-lane cooldown automatically.
  for (let round = 0; round < 2; round++) {
    const t0 = Date.now();
    const hedged = await generateStructuredJsonWithRetry(null, `stalled-${round}`, {}, {
      hedgeDelayMs: 25,
      invoker: async ({ model }) => {
        if (model === AI_MODEL_NAME) {
          await new Promise((r) => setTimeout(r, 350));
          return { text: '{"decision":"yes"}' };
        }
        await new Promise((r) => setTimeout(r, 10));
        return { text: '{"decision":"no"}' };
      },
    });
    const elapsed = Date.now() - t0;
    assert.equal(hedged.modelUsed, AI_FALLBACK_MODEL_NAME);
    assert.ok(elapsed < 220, `Speculative hedge should win well before stalled primary (elapsed ${elapsed}ms)`);
  }

  assert.equal(
    isModelInCooldown(AI_MODEL_NAME),
    true,
    "Primary losing 2 consecutive hedge races should enter slow-lane cooldown so next ticks go direct to flash-lite"
  );
  const metrics = getAiLatencyMetrics();
  assert.ok(typeof metrics[AI_FALLBACK_MODEL_NAME] === "number", "EWMA latency must be tracked per model");
  assert.ok(
    GEMINI_HTTP_TIMEOUT_MS >= 10_000,
    `Gemini API rejects httpOptions.timeout < 10s with 400 INVALID_ARGUMENT (got ${GEMINI_HTTP_TIMEOUT_MS}ms)`
  );

  // Scenario C: A 400 deadline config error must NEVER quarantine primary model for 6 hours
  resetAiModelHealth();
  await assert.rejects(
    generateStructuredJsonWithRetry(null, "deadline test", {}, {
      invoker: async () => {
        throw new Error('{"error":{"code":400,"message":"Manually set deadline 6s is too short. Minimum allowed deadline is 10s.","status":"INVALID_ARGUMENT"}}');
      },
    })
  );
  assert.equal(isModelInCooldown(AI_MODEL_NAME), false, "400 deadline error must not trigger 6h model cooldown");
  resetAiModelHealth();
});

test("Market API Speed #2: raceFirstValidCandles returns fastest valid feed without waiting for slow sources, and 451/400 endpoints cool down", async () => {
  clearMarketEndpointCooldownsForTest();

  const sampleCandles: Candle[] = Array.from({ length: 25 }, (_, i) => ({
    ts: Math.floor(Date.now() / 1000) - (25 - i) * 60,
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 10,
  }));

  const t0 = Date.now();
  const winner = await raceFirstValidCandles([
    new Promise<Candle[] | null>((r) => setTimeout(() => r(sampleCandles), 250)),
    new Promise<Candle[] | null>((r) => setTimeout(() => r(null), 5)),
    new Promise<Candle[] | null>((r) => setTimeout(() => r(sampleCandles), 15)),
  ]);
  const elapsed = Date.now() - t0;
  assert.ok(winner && winner.length === 25);
  assert.ok(elapsed < 150, `Parallel candle race should settle on fastest source in <150ms (got ${elapsed}ms)`);

  // Verify HTTP 451 geo-block host cooldown on api.binance.com + parallel fetchCandles1m racing
  const origFetch = globalThis.fetch;
  const hitCounts: Record<string, number> = {};
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      const host = new URL(url).host;
      hitCounts[host] = (hitCounts[host] || 0) + 1;
      if (host === "api.binance.com") {
        return new Response("geo blocked", { status: 451 });
      }
      if (host === "api.exchange.coinbase.com") {
        // Return fresh 25 candles immediately
        const rows = Array.from({ length: 25 }, (_, i) => [nowSec - i * 60, 60000, 60100, 60050, 60080, 12]);
        return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 500 });
    }) as typeof fetch;

    const [, candles] = await fetchCandles1m("KXBTC15M", 30);
    assert.ok(candles.length >= 20);
    // Allow parallel 451 response to settle
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      isMarketEndpointInCooldown("https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=45"),
      true,
      "HTTP 451 geo-blocked host must enter 15m cooldown to avoid repeated wasted RTTs"
    );
  } finally {
    globalThis.fetch = origFetch;
    clearMarketEndpointCooldownsForTest();
  }
});

test("Kalshi API Speed #3: getMarket, getRestingOrders, and getOpenPositions coalesce concurrent calls and invalidate immediately on order writes", async () => {
  clearSharedKalshiMarketCaches();
  setSharedMarketCacheForTest(true);
  const origFetch = globalThis.fetch;
  const calls: string[] = [];

  try {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(String(input));
      const method = String(init?.method || "GET").toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      await new Promise((r) => setTimeout(r, 15));

      if (method === "GET" && url.pathname.includes("/markets/KXBTC15M-FAST-01")) {
        return new Response(JSON.stringify({ market: { ticker: "KXBTC15M-FAST-01", yes_bid: 55 } }), { status: 200 });
      }
      if (method === "GET" && url.pathname.includes("/portfolio/orders")) {
        return new Response(
          JSON.stringify({ orders: [{ order_id: "ord-1", ticker: "KXBTC15M-FAST-01", side: "yes", action: "sell", remaining_count: 2, yes_price: 75 }] }),
          { status: 200 }
        );
      }
      if (method === "GET" && url.pathname.includes("/portfolio/positions")) {
        return new Response(
          JSON.stringify({ market_positions: [{ ticker: "KXBTC15M-FAST-01", position: 2, market_exposure: 110 }] }),
          { status: 200 }
        );
      }
      if (method === "DELETE" && url.pathname.includes("/portfolio/events/orders/ord-1")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const client = new KalshiClient("key-fast-test", makeTestRsaPem(), "demo");

    // 1. Concurrent getMarket calls coalesce into 1 HTTP request + hit 1s micro-cache
    const [m1, m2, m3] = await Promise.all([
      client.getMarket("KXBTC15M-FAST-01"),
      client.getMarket("KXBTC15M-FAST-01"),
      client.getMarket("KXBTC15M-FAST-01"),
    ]);
    assert.equal(m1.ticker, "KXBTC15M-FAST-01");
    assert.equal(m2.ticker, "KXBTC15M-FAST-01");
    assert.equal(m3.ticker, "KXBTC15M-FAST-01");
    assert.equal(calls.filter((c) => c.includes("/markets/KXBTC15M-FAST-01")).length, 1);

    // 2. Concurrent getRestingOrders + getOpenPositions coalesce into 1 RTT each
    const [o1, o2, p1, p2] = await Promise.all([
      client.getRestingOrders("KXBTC15M-FAST-01"),
      client.getRestingOrders("KXBTC15M-FAST-01"),
      client.getOpenPositions("KXBTC15M"),
      client.getOpenPositions("KXBTC15M"),
    ]);
    assert.equal(o1.length, 1);
    assert.equal(o2.length, 1);
    assert.equal(p1?.length, 1);
    assert.equal(p2?.length, 1);
    assert.equal(calls.filter((c) => c === "GET /trade-api/v2/portfolio/orders").length, 1);
    assert.equal(calls.filter((c) => c === "GET /trade-api/v2/portfolio/positions").length, 1);

    // 3. Cancelling an order immediately invalidates resting/positions micro-caches so next read is fresh
    await client.cancelOrderFast("ord-1", { marketTicker: "KXBTC15M-FAST-01", exchangeIndex: 2 });
    await client.getRestingOrders("KXBTC15M-FAST-01");
    await client.getOpenPositions("KXBTC15M");
    assert.equal(calls.filter((c) => c === "GET /trade-api/v2/portfolio/orders").length, 2);
    assert.equal(calls.filter((c) => c === "GET /trade-api/v2/portfolio/positions").length, 2);
  } finally {
    globalThis.fetch = origFetch;
    setSharedMarketCacheForTest(false);
    clearSharedKalshiMarketCaches();
  }
});
