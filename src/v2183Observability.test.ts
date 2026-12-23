import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  createEmptyFunnelCounters,
  formatFunnelSummaryEs,
  recordFunnelStep,
} from "./automatonFunnel.js";
import {
  buildTelemetryAiFeedbackMarkdown,
  computeTelemetryStats,
  filterTelemetryRecords,
  isDemoNoiseTelemetryEvent,
  shouldTagDemoNoiseInLive,
  type TelemetryEventRecord,
} from "./telemetryRecorder.js";
import { DEFAULT_CONFIG, getConfig, resetInMemoryDbForTest, saveConfig } from "./database.js";
import { parseConfigNumericField, validateBotConfigInput } from "./configValidation.js";
import { EXPORTABLE_CONFIG_KEY_SET } from "./configBackup.js";
import {
  getGeminiQuotaSnapshot,
  isGeminiMonthlySpendCapExhausted,
  isGeminiPrepayment402Error,
  recordGeminiQuota429,
  resetAiModelHealth,
  setGeminiQuotaExhaustedHook,
  type GeminiQuotaExhaustedAlertPayload,
} from "./aiTrader.js";

test("V2.183.0: automaton_funnel tracks Smart Maker, IOC fallback, and anti-slippage rejections and renders in forensic AI report", () => {
  const funnel = createEmptyFunnelCounters(1_700_000_000_000);
  recordFunnelStep(funnel, "KXBTC15M", "scan");
  recordFunnelStep(funnel, "KXBTC15M", "time_gamma");
  recordFunnelStep(funnel, "KXBTC15M", "chop_strike");
  recordFunnelStep(funnel, "KXBTC15M", "price_band");
  recordFunnelStep(funnel, "KXBTC15M", "min_edge");
  recordFunnelStep(funnel, "KXBTC15M", "anti_slippage_blocked");
  recordFunnelStep(funnel, "KXETH15M", "anti_slippage");
  recordFunnelStep(funnel, "KXETH15M", "smart_maker_sent");
  recordFunnelStep(funnel, "KXETH15M", "smart_maker_expired");
  recordFunnelStep(funnel, "KXETH15M", "ioc_fallback_aborted_drift");
  recordFunnelStep(funnel, "KXBTC15M", "smart_maker_sent");
  recordFunnelStep(funnel, "KXBTC15M", "smart_maker_filled");
  recordFunnelStep(funnel, "KXBTC15M", "ioc_fallback_approved");
  recordFunnelStep(funnel, "KXBTC15M", "order_sent");

  assert.equal(funnel.blocked_by_anti_slippage, 1);
  assert.equal(funnel.smart_maker_sent, 2);
  assert.equal(funnel.smart_maker_filled, 1);
  assert.equal(funnel.smart_maker_expired, 1);
  assert.equal(funnel.ioc_fallback_approved, 1);
  assert.equal(funnel.ioc_fallback_aborted_drift, 1);
  assert.equal(funnel.by_series.KXETH15M.smart_maker_expired, 1);
  assert.equal(funnel.by_series.KXETH15M.ioc_fallback_aborted_drift, 1);
  assert.equal(funnel.by_series.KXBTC15M.blocked_by_anti_slippage, 1);

  const summary = formatFunnelSummaryEs(funnel);
  assert.match(summary, /SmartMaker env=2 llen=1 exp=1/);
  assert.match(summary, /IOC aprob=1 abort_drift=1/);
  assert.match(summary, /bloq=1/);

  const report = buildTelemetryAiFeedbackMarkdown({
    appVersion: "2.183.0",
    focusMode: "full_panorama",
    allRecords: [],
    liveSystemSnapshot: {
      app_version: "2.183.0",
      uptime_sec: 120,
      admin_account_state: {
        mode: "live",
        automaton_funnel: funnel,
        bottleneck_telemetry: {
          top_reason_es: "Smart Maker expiró sin fill; IOC abortado por drift=0¢",
          edge_blocked_count: 14,
        },
      },
    },
  });

  assert.match(report.markdown, /## 1B\. EMBUDO 15M & CUELLOS DE BOTELLA/);
  assert.match(report.markdown, /"smart_maker_sent": 2/);
  assert.match(report.markdown, /"smart_maker_filled": 1/);
  assert.match(report.markdown, /"smart_maker_expired": 1/);
  assert.match(report.markdown, /"ioc_fallback_approved": 1/);
  assert.match(report.markdown, /"ioc_fallback_aborted_drift": 1/);
  assert.match(report.markdown, /"blocked_by_anti_slippage": 1/);
  assert.match(report.markdown, /"bottleneck_telemetry"/);
});

test("V2.183.0: [DEMO] HTTP 500/503 events are tagged demo_noise and excluded from LIVE error counts and recentErrors", () => {
  assert.equal(
    shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: 503 }),
    true
  );
  assert.equal(
    shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: 500 }),
    true
  );
  assert.equal(
    shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: false, statusCode: 503 }),
    false
  );
  assert.equal(
    shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "demo", silenceEnabled: true, statusCode: 503 }),
    false
  );
  assert.equal(
    shouldTagDemoNoiseInLive({ isDemoMode: false, mainBotMode: "live", silenceEnabled: true, statusCode: 503 }),
    false
  );

  const records: TelemetryEventRecord[] = [
    {
      id: 1,
      created_at: "2026-12-23T00:10:00.000Z",
      source: "kalshi_api",
      level: "INFO",
      user_id: 1,
      user_email: "admin@test",
      action: "[DEMO] KALSHI GET /portfolio/positions",
      target: "demo",
      ok: true,
      status_code: 503,
      latency_ms: 120,
      summary: "[demo_noise] [DEMO] HTTP 503 silenciado en LIVE (120ms)",
      context: { mode: "demo", demo_noise: true },
    },
    {
      id: 2,
      created_at: "2026-12-23T00:11:00.000Z",
      source: "kalshi_api",
      level: "ERROR",
      user_id: 1,
      user_email: "admin@test",
      action: "KALSHI GET /portfolio/balance",
      target: "live",
      ok: false,
      status_code: 500,
      latency_ms: 210,
      summary: "Error real LIVE",
      error_raw: "Internal error",
      context: { mode: "live", demo_noise: false },
    },
  ];

  assert.equal(isDemoNoiseTelemetryEvent(records[0]), true);
  assert.equal(isDemoNoiseTelemetryEvent(records[1]), false);

  const stats = computeTelemetryStats(records);
  assert.equal(stats.total, 2);
  assert.equal(stats.errors, 1);
  assert.equal(stats.demo_noise, 1);
  assert.equal(stats.last_error?.id, 2);

  const onlyErrs = filterTelemetryRecords(records, { level: "ERROR" });
  assert.deepEqual(onlyErrs.map((r) => r.id), [2]);

  const onlyNoise = filterTelemetryRecords(records, { level: "DEMO_NOISE" });
  assert.deepEqual(onlyNoise.map((r) => r.id), [1]);

  const md = buildTelemetryAiFeedbackMarkdown({
    appVersion: "2.183.0",
    focusMode: "full_panorama",
    allRecords: records,
  });
  assert.equal(md.errorsCount, 1);
  assert.match(md.markdown, /demo_noise=1/);
  assert.match(md.markdown, /Error real LIVE/);
  assert.ok(!md.markdown.includes("[#1 2026-12-23T00:10:00.000Z]"));
});

test("V2.183.0: maker_timeout_sec and ioc_fallback_max_drift_cents validate, default safely, and persist in DB", () => {
  resetInMemoryDbForTest();
  assert.equal(DEFAULT_CONFIG.ioc_fallback_max_drift_cents, 0);
  assert.equal(EXPORTABLE_CONFIG_KEY_SET.has("ioc_fallback_max_drift_cents"), true);
  assert.equal(EXPORTABLE_CONFIG_KEY_SET.has("maker_timeout_sec"), true);

  assert.equal(parseConfigNumericField({ ioc_fallback_max_drift_cents: "0" }, "ioc_fallback_max_drift_cents", 0).value, 0);
  assert.equal(parseConfigNumericField({ ioc_fallback_max_drift_cents: "2" }, "ioc_fallback_max_drift_cents", 0).value, 2);
  assert.equal(parseConfigNumericField({ ioc_fallback_max_drift_cents: "3" }, "ioc_fallback_max_drift_cents", 0).ok, false);
  assert.equal(parseConfigNumericField({ ioc_fallback_max_drift_cents: "-1" }, "ioc_fallback_max_drift_cents", 0).ok, false);
  assert.equal(parseConfigNumericField({ maker_timeout_sec: "2,5" }, "maker_timeout_sec", 10).value, 2.5);

  const baseInput = {
    series_ticker: "KXBTC15M",
    strategy_mode: "smart_15m_automaton",
    min_price_cents: 50,
    max_price_cents: 66,
    min_minutes_left: 2.8,
    max_minutes_left: 11,
    contracts_per_trade: 3,
    poll_interval_sec: 0.5,
    max_daily_spend_usd: 100,
    max_trades_per_market: 1,
    kelly_fraction: 0.25,
    rsi_oversold: 30,
    rsi_overbought: 70,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 0,
    sl_cents: 18,
    min_edge_cents: 7,
    max_spread_cents: 4,
    min_atr_pct: 0.04,
    max_atr_pct: 0.65,
    maker_timeout_sec: 6,
    ioc_fallback_max_drift_cents: 1,
    reentry_cooldown_sec: 30,
    max_daily_loss_usd: 15,
    max_daily_profit_usd: 40,
    ai_min_confidence: 68,
  };
  assert.equal(validateBotConfigInput(baseInput), null);
  assert.match(String(validateBotConfigInput({ ...baseInput, ioc_fallback_max_drift_cents: 3 })), /0¢ a 2¢/);

  const uid = 9991;
  saveConfig({ maker_timeout_sec: 2.5, ioc_fallback_max_drift_cents: 1 }, uid);
  const loaded = getConfig(uid);
  assert.equal(loaded.maker_timeout_sec, 2.5);
  assert.equal(loaded.ioc_fallback_max_drift_cents, 1);

  const html = fs.readFileSync("templates/index.html", "utf8");
  assert.match(html, /<input[^>]*inputmode="decimal"[^>]*id="cfg_maker_timeout_sec"/);
  assert.ok(html.includes('id="cfg_ioc_fallback_max_drift_cents"'));
});

test("V2.183.0: Gemini HTTP 402 prepayment credits depleted shows clean badge, keeps circuit breaker active, and dedupes alerts for 6h", () => {
  resetInMemoryDbForTest();
  resetAiModelHealth();

  const raw402 =
    '{"error":{"code":402,"message":"Your prepayment credits are depleted. Please go to AI Studio to purchase more credits.","status":"RESOURCE_EXHAUSTED"}}';
  assert.equal(isGeminiPrepayment402Error(raw402), true);
  assert.equal(isGeminiPrepayment402Error("HTTP 429 rate limit exceeded per minute"), false);

  const alerts: GeminiQuotaExhaustedAlertPayload[] = [];
  setGeminiQuotaExhaustedHook((p) => alerts.push(p));

  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  try {
    const t0 = 1_800_000_000_000;
    recordGeminiQuota429(new Error(raw402), "Créditos prepago agotados", t0);
    // Repeated failure 45 min later (was spamming every 30 min) -> must be deduplicated!
    recordGeminiQuota429(new Error(raw402), "Créditos prepago agotados", t0 + 45 * 60_000);
    // Repeated failure 5h later -> still deduplicated!
    recordGeminiQuota429(new Error(raw402), "Créditos prepago agotados", t0 + 5 * 60 * 60_000);
    assert.equal(alerts.length, 1);

    // After 6h+ cooldown passes, one reminder alert is allowed
    recordGeminiQuota429(new Error(raw402), "Créditos prepago agotados", t0 + 6 * 60 * 60_000 + 1_000);
    assert.equal(alerts.length, 2);

    const snap = getGeminiQuotaSnapshot(t0 + 10_000);
    assert.equal(snap.status, "exhausted");
    assert.equal(snap.exhaustion_kind, "monthly_spend_cap");
    assert.equal(snap.http_code, 402);
    assert.equal(snap.is_prepayment_402, true);
    assert.equal(snap.status_label_es, "Gemini IA: Sin créditos (402) · Circuit breaker activo");
    assert.equal(isGeminiMonthlySpendCapExhausted(), true);
  } finally {
    setGeminiQuotaExhaustedHook(null);
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    resetInMemoryDbForTest();
  }
});

test("V2.183.0: Candado Ganancias Diarias SSR and Candados % Saldo respect exact DB fields", () => {
  const html = fs.readFileSync("templates/index.html", "utf8");
  const appCore = fs.readFileSync("public/app-core.js", "utf8");

  assert.ok(html.includes("_trail_on = (cfg.trailing_equity_lock_enabled is not defined) or (cfg.trailing_equity_lock_enabled != 0)"));
  assert.match(html, /id="btnTrailingLockToggle"[\s\S]{0,300}if _trail_on %\}ON\{% else %\}OFF/);
  assert.ok(html.includes("Candado desactivado"));
  assert.ok(html.includes('id="apisGeminiQuotaBadge"'));
  assert.ok(html.includes('id="geminiQuotaHeaderBadge"'));
  assert.ok(appCore.includes("const hasServerFlag = cp.locks.auto_scaled !== undefined && cp.locks.auto_scaled !== null;"));
  assert.ok(appCore.includes("function renderGeminiQuotaBadgeUi(q)"));
});
