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
import { KalshiClient } from "./kalshiClient.js";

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
