import assert from "node:assert/strict";
import test from "node:test";
import crypto from "crypto";
import { KalshiClient } from "./kalshiClient.js";
import { applyOrderbookWsEventInPlace, summarizeBookState } from "./kalshiWs.js";
import { TradingBot, botManager } from "./botEngine.js";
import { DEFAULT_CONFIG, resetInMemoryDbForTest, saveConfig } from "./database.js";

function makeTestEd25519Pem(): string {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

test("Execution Opt #1: KalshiWs applyOrderbookWsEventInPlace mutates state zero-copy, prunes crossed levels, and invalidates cachedSummary", () => {
  const snap = applyOrderbookWsEventInPlace(
    undefined,
    "orderbook_snapshot",
    {
      yes_dollars: [
        ["0.4800", "50"],
        ["0.4700", "80"],
      ],
      no_dollars: [
        ["0.5000", "40"],
        ["0.4900", "60"],
      ],
    },
    1000
  );
  const sum1 = summarizeBookState(snap, 3);
  snap.cachedSummary = { topN: 3, summary: sum1 };
  assert.equal(sum1.yes_bid, 48);
  assert.equal(sum1.yes_ask, 50);

  // Delta mutates same state object in-place without cloning Maps and clears cachedSummary
  const yesRefBefore = snap.yes;
  const noRefBefore = snap.no;
  const updated = applyOrderbookWsEventInPlace(
    snap,
    "orderbook_delta",
    { side: "yes", price_dollars: "0.5200", delta_fp: "25" },
    1050
  );
  assert.equal(updated, snap, "must mutate state in place");
  assert.equal(updated.yes, yesRefBefore, "yes Map must not be cloned on delta");
  assert.equal(updated.no, noRefBefore, "no Map must not be cloned on delta");
  assert.equal(updated.cachedSummary, null, "cachedSummary must be invalidated on delta");
  assert.equal(updated.updatedAtMs, 1050);

  // Crossed opposite level (no @ 50c > 100 - 52 = 48c, and no @ 49c > 48c) must be pruned
  const sum2 = summarizeBookState(updated, 3);
  assert.equal(sum2.yes_bid, 52);
  assert.equal(sum2.no_bid, null);
});

test("Execution Opt #2: KalshiClient coalesces concurrent getPositionCount / getExactPositionCount and routes cancelOrderFast to known shard", async () => {
  const client = new KalshiClient("test-key", makeTestEd25519Pem(), "demo");
  let posHttpCalls = 0;
  let lastDeletePath = "";

  (client as any).request = async (method: string, path: string) => {
    if (method === "GET" && path.includes("/portfolio/positions?ticker=")) {
      posHttpCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return { market_positions: [{ ticker: "KXBTC15M-TEST", position_fp: "12.50" }] };
    }
    if (method === "DELETE" && path.includes("/events/orders/")) {
      lastDeletePath = path;
      return { ok: true };
    }
    return {};
  };

  // Concurrent identical getPositionCount calls coalesce into a single HTTP request
  const [c1, c2, c3] = await Promise.all([
    client.getPositionCount("KXBTC15M-TEST"),
    client.getPositionCount("KXBTC15M-TEST"),
    client.getPositionCount("KXBTC15M-TEST"),
  ]);
  assert.equal(c1, 13);
  assert.equal(c2, 13);
  assert.equal(c3, 13);
  assert.equal(posHttpCalls, 1, "3 concurrent getPositionCount calls must coalesce to 1 HTTP request");

  // Concurrent identical getExactPositionCount calls coalesce into a single HTTP request
  posHttpCalls = 0;
  const [e1, e2] = await Promise.all([
    client.getExactPositionCount("KXBTC15M-TEST"),
    client.getExactPositionCount("KXBTC15M-TEST"),
  ]);
  assert.equal(e1, 12.5);
  assert.equal(e2, 12.5);
  assert.equal(posHttpCalls, 1, "2 concurrent getExactPositionCount calls must coalesce to 1 HTTP request");

  // cancelOrderFast uses confirmed seriesShardMap shard when exchangeIndex is omitted
  (client as any).seriesShardMap.set("KXBTC15M", 2);
  const cancelRes = await client.cancelOrderFast("ord-tp-1", { marketTicker: "KXBTC15M-TEST" });
  assert.equal(cancelRes.ok, true);
  assert.ok(lastDeletePath.includes("exchange_index=2"), `expected direct shard routing exchange_index=2, got ${lastDeletePath}`);
});

test("Execution Opt #3: flattenPosition and partialClosePosition use WS-first getLiveOrderbookSummaryFast without HTTP getOrderbook RTT", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const uid = 7701;
    saveConfig({ ...DEFAULT_CONFIG, mode: "demo", series_ticker: "KXBTC15M" }, uid);
    const bot = new TradingBot(uid);
    const tk = "KXBTC15M-26DEC020030-30";

    let wsFastCalls = 0;
    let legacyHttpObCalls = 0;
    const mockClient: any = {
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => {
        wsFastCalls++;
        return {
          summary: {
            yes_bid: 64,
            yes_ask: 65,
            no_bid: 35,
            no_ask: 36,
            yes_levels: [[64, 100]],
            no_levels: [[35, 100]],
          },
          source: "ws",
        };
      },
      getOrderbook: async () => {
        legacyHttpObCalls++;
        return {};
      },
      cancelOrder: async () => true,
      sellPosition: async (_t: string, _s: string, count: number, bid: number) => ({
        order_id: `sell-${count}`,
        client_order_id: `csell-${count}`,
        filled: count,
        remaining: 0,
        avg_price_cents: bid,
        status: "executed",
        latency_ms: 9,
        response: {},
      }),
    };
    (bot as any).getClient = () => mockClient;

    // 1) partialClosePosition uses WS-first orderbook (0 legacy HTTP getOrderbook calls)
    bot.openPositions[tk] = { side: "yes", entry_cents: 50, contracts: 6, tp_order_id: "tp-1", tp_price: 68 };
    const pRes = await bot.partialClosePosition(tk, 0.5);
    assert.equal(pRes.ok, true);
    assert.equal(pRes.filled, 3);
    assert.equal(wsFastCalls, 1);
    assert.equal(legacyHttpObCalls, 0, "partialClosePosition must not fall back to HTTP getOrderbook when getLiveOrderbookSummaryFast is available");

    // 2) flattenPosition uses WS-first orderbook (0 legacy HTTP getOrderbook calls)
    const fRes = await bot.flattenPosition(tk);
    assert.equal(fRes.ok, true);
    assert.equal(fRes.filled, 3);
    assert.equal(wsFastCalls, 2);
    assert.equal(legacyHttpObCalls, 0, "flattenPosition must not fall back to HTTP getOrderbook when getLiveOrderbookSummaryFast is available");
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("Execution Opt #4: executeCandidateEntry places TP Maker immediately before DB persistence and preserves exact TP state", async () => {
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const uid = 7702;
    const bot = new TradingBot(uid);
    const tk = "KXBTC15M-26DEC020045-45";
    const events: string[] = [];

    const mockClient: any = {
      isWsConnected: () => true,
      getLiveOrderbookSummaryFast: async () => ({
        summary: {
          yes_bid: 50,
          yes_ask: 51,
          no_bid: 49,
          no_ask: 50,
          yes_levels: [[50, 200]],
          no_levels: [[49, 200]],
        },
        source: "ws",
      }),
      placeLimitOrder: async (_t: string, _s: string, count: number, px: number) => {
        events.push("buy_ioc");
        return {
          order_id: "buy-fast-1",
          client_order_id: "cbuy-fast-1",
          filled: count,
          remaining: 0,
          avg_price_cents: px,
          status: "executed",
          latency_ms: 10,
          response: { order: { fill_count_fp: count.toFixed(2), average_fill_price: (px / 100).toFixed(4) } },
        };
      },
      placeRestingSellOrder: async (_t: string, _s: string, count: number, px: number) => {
        events.push("tp_maker");
        return {
          order_id: "tp-fast-1",
          client_order_id: "ctp-fast-1",
          filled: 0,
          remaining: count,
          avg_price_cents: px,
          status: "resting",
          latency_ms: 8,
          response: {},
        };
      },
      getBalance: async () => 500,
    };

    const cost = await (bot as any).executeCandidateEntry({
      client: mockClient,
      cfg: {
        user_id: uid,
        ...DEFAULT_CONFIG,
        mode: "live",
        sizing_mode: "contracts",
        contracts_per_trade: 4,
        use_kelly: 0,
        tp_cents: 16,
        sl_cents: 18,
        scale_out_50_enabled: 1,
        overnight_guard_enabled: 0,
      },
      chosen: {
        series: "KXBTC15M",
        ticker: tk,
        minutesLeft: 9.0,
        yesAsk: 51,
        noAsk: 50,
        yesBid: 50,
        noBid: 49,
        obFetchedAtMs: Date.now(),
        obSummary: { yes_levels: [[50, 200]], no_levels: [[49, 200]], yes_bid: 50, no_bid: 49 },
        analysis: {
          decision: "yes",
          is_endgame_harvest: false,
          fair_yes_cents: 63,
          fair_no_cents: 37,
          edge_yes_cents: 10.5,
          reason: "Fast entry TP order test",
        },
      },
      primarySeries: "KXBTC15M",
      multiScanEnabled: false,
      stratCur: "pro_context",
      availableBalanceUsd: 500,
      remainingDailyUsd: 500,
      maxSpendCfg: 500,
      todaySpend: 0,
    });

    assert.ok(cost > 0);
    assert.deepEqual(events, ["buy_ioc", "tp_maker"]);
    assert.equal(bot.openPositions[tk]?.tp_order_id, "tp-fast-1");
    assert.equal(bot.openPositions[tk]?.tp_price, 67);
    assert.equal(bot.openPositions[tk]?._tp_order_contracts, 2);
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});
