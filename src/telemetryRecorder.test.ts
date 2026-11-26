import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTelemetryAiFeedbackMarkdown,
  computeTelemetryStats,
  filterTelemetryRecords,
  sanitizeTelemetryPayload,
} from "./telemetryRecorder.js";
import {
  clearTelemetryEvents,
  getTelemetryStats,
  logEvent,
  queryTelemetryEvents,
  recordTelemetryEvent,
  resetInMemoryDbForTest,
} from "./database.js";
import { KalshiClient, parseKalshiShardBreakdown } from "./kalshiClient.js";
import { applyOrderbookWsEvent, summarizeBookState } from "./kalshiWs.js";
import { formatGeminiErrorMessage } from "./aiTrader.js";
import crypto from "crypto";

test("sanitizeTelemetryPayload redacts sensitive credentials, cookies, totp, and PEM private keys", () => {
  const dirty = {
    email: "admin@kalshi.test",
    password: "super-secret-password",
    api_key_id: "kalshi-key-12345",
    private_key_pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----",
    totp_code: "123456",
    nested: {
      cookie: "kalshi_session=abc.def.ghi",
      note: "Inline key -----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY----- should be scrubbed",
      order_size_usd: 15,
    },
  };

  const clean = sanitizeTelemetryPayload(dirty);
  assert.equal(clean.email, "admin@kalshi.test");
  assert.equal(clean.password, "[REDACTED]");
  assert.equal(clean.api_key_id, "[REDACTED]");
  assert.equal(clean.private_key_pem, "[REDACTED]");
  assert.equal(clean.totp_code, "[REDACTED]");
  assert.equal(clean.nested.cookie, "[REDACTED]");
  assert.equal(clean.nested.order_size_usd, 15);
  assert.ok(!clean.nested.note.includes("BEGIN RSA PRIVATE KEY"));
  assert.ok(clean.nested.note.includes("[REDACTED_PEM_KEY]"));
});

test("database telemetry recorder stores, filters, mirrors bot errors/trades, and builds AI feedback markdown", () => {
  resetInMemoryDbForTest();

  recordTelemetryEvent({
    source: "web_ui",
    level: "ACTION",
    user_id: 1,
    user_email: "admin@local",
    action: "UI_CLICK sendManualOrder",
    target: "KXBTC15M-26NOV252130-30",
    ok: true,
    summary: 'Clic en "Comprar YES" ($15 USD)',
    input: { order_unit: "usd", order_size_input: "15", yes_ask: 77 },
  });

  const errEv = recordTelemetryEvent({
    source: "kalshi_api",
    level: "ERROR",
    user_id: 1,
    user_email: "admin@local",
    action: "KALSHI POST /trade-api/v2/portfolio/events/orders",
    target: "KXBTC15M-26NOV252130-30",
    ok: false,
    status_code: 400,
    latency_ms: 6,
    summary: "Saldo insuficiente en tu cuenta Kalshi para ejecutar esta orden.",
    error_raw: 'Kalshi HTTP 400: {"error":{"code":"insufficient_balance","message":"insufficient balance"}}',
    input: { ticker: "KXBTC15M-26NOV252130-30", side: "bid", count: "19.00", price: "0.7700" },
    context: {
      balance_cached_usd: 472.21,
      kalshi_balance_details: {
        balance_usd: 472.21,
        portfolio_value_usd: 472.21,
        balance_breakdown: [{ exchange_index: 0, balance: 47221 }, { exchange_index: 1, balance: 0 }],
      },
    },
  });

  // logEvent ERROR and TRADE should automatically mirror into bot_engine telemetry
  logEvent("ERROR", "Gemini 429 quota test", 1);
  logEvent("TRADE", "COMPRA REAL 5x YES @ 60¢", 1);

  const all = queryTelemetryEvents({ limit: 50 });
  assert.equal(all.length, 4);

  const onlyErrors = filterTelemetryRecords(
    all.slice().reverse(),
    { only_errors: true }
  );
  assert.equal(onlyErrors.length, 2);

  const stats = getTelemetryStats();
  assert.equal(stats.total, 4);
  assert.equal(stats.errors, 2);
  assert.equal(stats.by_source.kalshi_api.errors, 1);

  const report = buildTelemetryAiFeedbackMarkdown({
    appVersion: "v2.131",
    focusMode: "single_event",
    focalEventId: errEv.id,
    allRecords: all.slice().reverse(),
    liveSystemSnapshot: { balance_usd: 472.21, active_bots: [1] },
  });
  assert.equal(report.focalEvent?.id, errEv.id);
  assert.ok(report.markdown.includes("REPORTE FORENSE DE TELEMETRÍA WEB & API"));
  assert.ok(report.markdown.includes("insufficient_balance"));
  assert.ok(report.markdown.includes("472.21"));

  const cleared = clearTelemetryEvents();
  assert.equal(cleared, 4);
  assert.equal(computeTelemetryStats(queryTelemetryEvents()).total, 0);
});

test("KalshiClient.parseOrderbookSummary preserves orderbook_fp yes_dollars when legacy orderbook has null arrays", () => {
  const summary = KalshiClient.parseOrderbookSummary({
    orderbook: { yes: null, no: null },
    orderbook_fp: {
      yes_dollars: [
        ["0.7600", "6180.00"],
        ["0.7500", "3583.00"],
      ],
      no_dollars: [
        ["0.2300", "749.00"],
        ["0.2200", "4387.00"],
      ],
    },
  });
  assert.equal(summary.yes_bid, 76);
  assert.equal(summary.yes_ask, 77);
  assert.equal(summary.no_bid, 23);
  assert.equal(summary.no_ask, 24);
  assert.equal(summary.yes_levels[0][1], 6180);
  assert.equal(summary.no_levels[0][1], 749);
});

test("applyOrderbookWsEvent eliminates crossed opposite-side zombie levels and tracks fractional delta_fp accurately", () => {
  // Initial snapshot: YES bid 48c, NO bid 51c (YES ask 49c)
  let st = applyOrderbookWsEvent(undefined, "orderbook_snapshot", {
    yes_dollars: [["0.4800", "100.00"]],
    no_dollars: [["0.5100", "80.00"], ["0.3800", "250.00"]],
  });
  // Market rallies: YES bid jumps to 61c -> must automatically wipe out stale NO bid at 51c (since 51 >= 100 - 61 = 39)
  st = applyOrderbookWsEvent(st, "orderbook_delta", {
    side: "yes",
    price_dollars: "0.6100",
    delta_fp: "45.50",
  });
  const sum = summarizeBookState(st);
  assert.equal(sum.yes_bid, 61);
  assert.equal(sum.no_bid, 38);
  assert.equal(sum.yes_ask, 62);
  assert.equal(sum.no_ask, 39);
  assert.ok(sum.yes_bid! + sum.no_bid! <= 100);
});

test("KalshiClient auto-transfers funds from Shard #0 to Crypto Shard #2 and retries order on insufficient_balance", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const origFetch = globalThis.fetch;
  const calls: Array<{ method: string; url: string; body: any }> = [];
  let orderAttempts = 0;

  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ method: init?.method || "GET", url: u, body });

    if (u.includes("/portfolio/events/orders") && init?.method === "POST") {
      orderAttempts++;
      if (orderAttempts === 1) {
        return new Response('{"error":{"code":"insufficient_balance","message":"insufficient balance"}}', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          order: {
            order_id: "ord-after-transfer",
            client_order_id: body.client_order_id,
            fill_count_fp: "19.00",
            remaining_count_fp: "0.00",
            average_fill_price: "0.6200",
            status: "executed",
            exchange_index: 2,
          },
        }),
        { status: 201 }
      );
    }
    if (u.includes("/portfolio/balance")) {
      return new Response(
        JSON.stringify({
          balance: 47221,
          portfolio_value: 0,
          balance_breakdown: [
            { balance: "470.2355", exchange_index: 0 },
            { balance: "0.0000", exchange_index: 1 },
            { balance: "1.9788", exchange_index: 2 },
            { balance: "0.0000", exchange_index: 3 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/portfolio/intra_exchange_instance_transfer")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as any;

  try {
    const shards = parseKalshiShardBreakdown(
      [
        { balance: "470.2355", exchange_index: 0 },
        { balance: "1.9788", exchange_index: 2 },
      ],
      472.21
    );
    assert.equal(shards[0].balance_usd, 470.2355);
    assert.equal(shards[1].balance_usd, 1.9788);

    const client = new KalshiClient("k-test", privateKey, "live");
    const res = await client.placeOrderFast({
      ticker: "KXDOGE15M-26NOV252200-00",
      side: "yes",
      action: "buy",
      count: 19,
      priceCents: 62,
      orderType: "ioc",
    });

    assert.equal(res.filled, 19);
    assert.equal(orderAttempts, 2);
    const txCall = calls.find((c) => c.url.includes("/portfolio/intra_exchange_instance_transfer"));
    assert.ok(txCall, "Expected automatic cross-shard transfer call");
    assert.equal(txCall!.body.source, "event_contract");
    assert.equal(txCall!.body.destination, "event_contract");
    assert.equal(txCall!.body.source_exchange_shard, 0);
    assert.equal(txCall!.body.destination_exchange_shard, 2);
    assert.ok(txCall!.body.amount >= 500_000); // >= $50 in centicents
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("formatGeminiErrorMessage surfaces Google AI Studio monthly spending cap clearly", () => {
  const msg = formatGeminiErrorMessage(
    new Error(
      '{"error":{"code":429,"message":"Your project has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/spend to manage your project spend cap.","status":"RESOURCE_EXHAUSTED"}}'
    )
  );
  assert.ok(msg.includes("https://ai.studio/spend"));
  assert.ok(msg.includes("gasto mensual"));
});
