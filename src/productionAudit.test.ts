import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { app } from "../server.js";
import { botManager } from "./botEngine.js";
import {
  centsToUsdExact,
  CONFIG_NUMERIC_FIELD_SPECS,
  parseStrictFloat,
  parseStrictInt,
  roundCleanFloat,
  sanitizeCustomPresetSettings,
  usdToCentsExact,
  validateBotConfigInput,
} from "./configValidation.js";
import {
  createUser,
  enableUserTotp,
  flushDbToDisk,
  getAuditLogs,
  getConfig,
  getOpenPositions,
  getPersistScheduleCount,
  listUsers,
  resetInMemoryDbForTest,
  saveConfig,
  savePosition,
} from "./database.js";
import {
  clearSharedKalshiMarketCaches,
  KalshiClient,
  setSharedMarketCacheForTest,
} from "./kalshiClient.js";
import { analyzeMarket } from "./marketAnalyzer.js";
import { CAPITAL_TIER_KEYS, CAPITAL_TIERS } from "./positionSizing.js";
import {
  applyEndgameSizeMultiplier,
  computeEndgameQualityBankrollPct,
} from "./quantBoosters.js";
import {
  ADMIN_PERSONAL_CONFIG_PRESET,
  MARKET_SPECIALIZED_PROFILES,
  PRESET_KEYS,
  PRESETS_CFG,
} from "./presets.js";
import { generateTotpSecret, verifyTotpCode } from "./totp.js";

function computeValidTotpCode(secret: string): string {
  // Brute-search current 6-digit code? Even faster: RFC 6238 HMAC-SHA1 over Math.floor(Date.now()/30000)
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.replace(/=+$/, "").toUpperCase();
  let bits = "";
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);
  const counter = BigInt(Math.floor(Date.now() / 1000 / 30));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter);
  const digest = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const codeInt =
    (((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)) %
    1_000_000;
  const code = String(codeInt).padStart(6, "0");
  assert.equal(verifyTotpCode(secret, code), true);
  return code;
}

describe("Production Readiness Audit Suite (Phases 1–9)", () => {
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
    setSharedMarketCacheForTest(false);
    clearSharedKalshiMarketCaches();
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

  it("Phase 1A: Strict float/int parser accepts es/en comma & dot decimals and rejects all hostile inputs", () => {
    // Valid Spanish comma & English dot floats
    assert.deepEqual(parseStrictFloat("3,9", { min: 0.25, max: 50, decimals: 2 }), { ok: true, value: 3.9 });
    assert.deepEqual(parseStrictFloat("1,5", { min: 0, max: 10, decimals: 2 }), { ok: true, value: 1.5 });
    assert.deepEqual(parseStrictFloat("0,045", { min: 0.005, max: 2, decimals: 4 }), { ok: true, value: 0.045 });
    assert.deepEqual(parseStrictFloat("  240,50 ", { min: 1, max: 25000, decimals: 2 }), { ok: true, value: 240.5 });
    assert.deepEqual(parseStrictFloat(0.1 + 0.2, { min: 0, max: 1, decimals: 4 }), { ok: true, value: 0.3 });

    // -0 normalized to +0
    const negZeroFloat = parseStrictFloat("-0", { min: 0, max: 100 });
    assert.equal(negZeroFloat.ok, true);
    assert.equal(Object.is(negZeroFloat.value, 0), true);
    const negZeroInt = parseStrictInt(-0, { min: 0, max: 100 });
    assert.equal(negZeroInt.ok, true);
    assert.equal(Object.is(negZeroInt.value, 0), true);

    // Exact cent conversions without IEEE-754 drift
    assert.equal(roundCleanFloat(0.1 + 0.2, 4), 0.3);
    assert.equal(usdToCentsExact(19.99), 1999);
    assert.equal(usdToCentsExact(0.1 + 0.2), 30);
    assert.equal(centsToUsdExact(1999), 19.99);

    // Hostile inputs MUST all fail cleanly
    const hostileValues: unknown[] = [
      NaN,
      Infinity,
      -Infinity,
      1e308,
      "1e308",
      "1e5",
      "1E-2",
      "1.5.2",
      "1,5,2",
      "1,5.2",
      "",
      "    ",
      "\t\n",
      "12 34",
      ".5",
      "5.",
      "abc",
      "50px",
      null,
      undefined,
      true,
      false,
      [],
      [10],
      {},
      { valueOf: () => 5 },
      "9".repeat(5000),
    ];
    for (const bad of hostileValues) {
      const rf = parseStrictFloat(bad, { min: 0, max: 25000 });
      assert.equal(rf.ok, false, `Expected parseStrictFloat to reject hostile input: ${String(bad)}`);
      assert.equal(Number.isNaN(rf.value), true);

      const ri = parseStrictInt(bad, { min: 0, max: 25000 });
      assert.equal(ri.ok, false, `Expected parseStrictInt to reject hostile input: ${String(bad)}`);
    }

    // parseStrictInt must reject decimals while accepting exact integers
    assert.equal(parseStrictInt("55,5", { min: 1, max: 99 }).ok, false);
    assert.equal(parseStrictInt("55.5", { min: 1, max: 99 }).ok, false);
    assert.equal(parseStrictInt(55.2, { min: 1, max: 99 }).ok, false);
    assert.deepEqual(parseStrictInt("55", { min: 1, max: 99 }), { ok: true, value: 55 });
  });

  it("Phase 1B: Client numeric specs in public/app-core.js mirror server CONFIG_NUMERIC_FIELD_SPECS 1:1", () => {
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
    vm.runInContext(
      `${coreJs}\n;globalThis.__specs = CLIENT_CONFIG_NUMERIC_SPECS; globalThis.__parseClient = parseStrictNumberClient;`,
      sandbox
    );
    const clientSpecs = sandbox.__specs;
    const parseClient = sandbox.__parseClient;

    for (const [key, clientSpec] of Object.entries<any>(clientSpecs)) {
      const serverSpec = CONFIG_NUMERIC_FIELD_SPECS[key];
      assert.ok(serverSpec, `Missing server spec for client field ${key}`);
      assert.equal(clientSpec.kind, serverSpec.kind, `Kind mismatch on ${key}`);
      assert.equal(clientSpec.min, serverSpec.min, `Min mismatch on ${key}`);
      assert.equal(clientSpec.max, serverSpec.max, `Max mismatch on ${key}`);
      assert.equal(clientSpec.decimals, serverSpec.decimals, `Decimals mismatch on ${key}`);
    }

    assert.equal(parseClient("3,9", clientSpecs.order_size_pct).ok, true);
    assert.equal(parseClient("3,9", clientSpecs.order_size_pct).value, 3.9);
    assert.equal(parseClient("1.5.2", clientSpecs.order_size_pct).ok, false);
    assert.equal(parseClient("1e5", clientSpecs.order_size_usd).ok, false);
  });

  it("Phase 1C: HTTP endpoints accept comma floats and block NaN bypasses in /config, /amend-order, /manual/order & /trailing-lock", async () => {
    resetInMemoryDbForTest();
    const user = createUser("float_tester@kalshi.local", "StrongPass#2026", "user", "monthly", 30)!;
    assert.ok(user);
    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "demo-test-key-9999",
        demo_private_key_pem: testPrivateKeyPem,
      },
      user.id
    );
    const cookie = await loginAndGetCookie("float_tester@kalshi.local", "StrongPass#2026");

    // 1. POST /config with Spanish comma-decimal floats ("3,9", "4,5", "5,5", "0,35", "22,50")
    const validForm = new URLSearchParams({
      mode: "demo",
      series_ticker: "KXBTC15M",
      strategy_mode: "ai_quant_hybrid",
      prob_model: "ensemble",
      side: "no",
      rsi_oversold: "28,5",
      rsi_overbought: "72,5",
      min_price_cents: "22",
      max_price_cents: "78",
      min_minutes_left: "2,25",
      max_minutes_left: "13,75",
      contracts_per_trade: "15",
      poll_interval_sec: "2",
      max_daily_spend_usd: "250,50",
      max_trades_per_market: "2",
      max_daily_trades_per_series: "14",
      tp_cents: "16",
      sl_cents: "18",
      min_edge_cents: "4,5",
      max_spread_cents: "5",
      use_kelly: "1",
      kelly_fraction: "0,25",
      min_atr_pct: "0,025",
      max_atr_pct: "1,45",
      max_daily_loss_usd: "45,75",
      max_daily_profit_usd: "120,25",
      reentry_cooldown_sec: "45",
      maker_entry: "0",
      maker_timeout_sec: "10",
      trade_start_hour: "0",
      trade_end_hour: "23",
      ai_min_confidence: "67,5",
      sizing_mode: "pct_balance",
      order_size_pct: "3,9",
      order_size_usd: "110,50",
      max_order_usd: "240,50",
      liquidity_guard_mode: "maker_overflow",
      max_book_impact_cents: "1",
      endgame_size_mult: "1,75",
      midround_min_minutes: "5,5",
      midround_min_strike_atr: "0,35",
      trailing_lock_activate_usd: "35,5",
      trailing_lock_keep_pct: "67,5",
    });

    const cfgRes = await origFetch(`${baseUrl}/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie,
        Origin: baseUrl,
      },
      body: validForm.toString(),
      redirect: "manual",
    });
    assert.equal(cfgRes.status, 303);
    assert.match(cfgRes.headers.get("location") || "", /flash_ok=/);

    const savedCfg = getConfig(user.id);
    assert.equal(savedCfg.order_size_pct, 3.9);
    assert.equal(savedCfg.min_edge_cents, 4.5);
    assert.equal(savedCfg.midround_min_minutes, 5.5);
    assert.equal(savedCfg.midround_min_strike_atr, 0.35);
    assert.equal(savedCfg.max_daily_loss_usd, 45.75);
    assert.equal(savedCfg.endgame_size_mult, 1.75);
    assert.equal(savedCfg.trailing_lock_activate_usd, 35.5);
    assert.equal(savedCfg.trailing_lock_keep_pct, 67.5);

    // 2. Hostile POST /config ("1.5.2") must fail with flash_err and leave stored config intact
    const badForm = new URLSearchParams(validForm);
    badForm.set("order_size_pct", "1.5.2");
    const badCfgRes = await origFetch(`${baseUrl}/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie,
        Origin: baseUrl,
      },
      body: badForm.toString(),
      redirect: "manual",
    });
    assert.equal(badCfgRes.status, 303);
    assert.match(badCfgRes.headers.get("location") || "", /flash_err=/);
    assert.equal(getConfig(user.id).order_size_pct, 3.9);

    // 3. POST /api/manual/amend-order must block NaN / comma / non-integer price_cents with 0 Kalshi wire calls
    let wireCount = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(baseUrl)) {
        return origFetch(input, init);
      }
      wireCount++;
      throw new Error("Unexpected external Kalshi network call!");
    }) as typeof fetch;

    for (const badPx of ["abc", "55,5", "55.5", "", null, "1e5", 0, 100]) {
      const amendRes = await origFetch(`${baseUrl}/api/manual/amend-order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: baseUrl,
        },
        body: JSON.stringify({
          order_id: "ord-test-123",
          ticker: "KXBTC15M-26NOV281200-00",
          side: "yes",
          action: "buy",
          price_cents: badPx,
          contracts: 5,
        }),
      });
      assert.equal(amendRes.status, 400, `Expected 400 on amend-order price_cents=${String(badPx)}`);
    }
    assert.equal(wireCount, 0, "Zero external Kalshi calls should have been made on invalid amend inputs");

    // 4. POST /api/manual/order rejects invalid usd_amount ("abc", "-10") instead of silently placing 1 contract,
    //    and accepts Spanish comma usd_amount ("20,5") on DEMO mock!
    const badOrderRes = await origFetch(`${baseUrl}/api/manual/order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        side: "yes",
        action: "buy",
        order_type: "limit",
        usd_amount: "abc",
        limit_cents: 50,
        ticker: "KXBTC15M-26NOV281200-00",
      }),
    });
    assert.equal(badOrderRes.status, 400);
    assert.equal(wireCount, 0);

    // Mock DEMO Kalshi balance + order placement to verify "20,5" USD @ 50¢ => exact 41 contracts ($20.50)
    let capturedOrderPayload: any = null;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(baseUrl)) return origFetch(input, init);
      if (urlStr.includes("/portfolio/balance")) {
        return new Response(JSON.stringify({ balance: 100_000 }), { status: 200 });
      }
      if (urlStr.includes("/portfolio/events/orders")) {
        capturedOrderPayload = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            order: {
              order_id: "demo-ord-41",
              client_order_id: capturedOrderPayload.client_order_id,
              status: "resting",
              remaining_count_fp: capturedOrderPayload.count,
              fill_count_fp: "0.00",
            },
          }),
          { status: 201 }
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const okCommaOrder = await origFetch(`${baseUrl}/api/manual/order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        side: "yes",
        action: "buy",
        order_type: "limit",
        usd_amount: "20,5",
        limit_cents: "50",
        auto_tp_cents: "0",
        ticker: "KXBTC15M-26NOV281200-00",
      }),
    });
    const okOrderJson: any = await okCommaOrder.json();
    assert.equal(okCommaOrder.status, 200, `Unexpected manual order error: ${JSON.stringify(okOrderJson)}`);
    assert.equal(okOrderJson.ok, true);
    assert.equal(okOrderJson.contracts, 41);
    assert.equal(capturedOrderPayload?.count, "41.00");
    globalThis.fetch = origFetch;

    // 5. POST /api/config/trailing-lock accepts comma floats and rejects NaN
    const okTrail = await origFetch(`${baseUrl}/api/config/trailing-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ enabled: 1, activate_usd: "220,5", keep_pct: "68,5" }),
    });
    assert.equal(okTrail.status, 200);
    assert.equal(getConfig(user.id).trailing_lock_activate_usd, 220.5);
    assert.equal(getConfig(user.id).trailing_lock_keep_pct, 68.5);

    const badTrail = await origFetch(`${baseUrl}/api/config/trailing-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ enabled: 1, activate_usd: "not-a-number", keep_pct: 65 }),
    });
    assert.equal(badTrail.status, 400);
    assert.equal(getConfig(user.id).trailing_lock_activate_usd, 220.5);

    // 6. Pass-2 edge cases: blank hour in toggle-series-hour, invalid exchange_index in cancel-order, invalid crypto_pct
    const badHourRes = await origFetch(`${baseUrl}/api/config/toggle-series-hour`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ series: "KXBTC15M", hour: "" }),
    });
    assert.equal(badHourRes.status, 400);

    const badCancelRes = await origFetch(`${baseUrl}/api/manual/cancel-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ order_id: "ord-1", ticker: "KXBTC15M-26NOV281200-00", exchange_index: "abc" }),
    });
    assert.equal(badCancelRes.status, 400);

    const badShardRes = await origFetch(`${baseUrl}/api/kalshi/rebalance-shards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ crypto_pct: "abc" }),
    });
    assert.equal(badShardRes.status, 400);
  });

  it("Phase 2: Tests EVERY profile & preset one-by-one (9 Strategy + 16 Market + 5 Capital + Admin Personal A/B + Custom) + strict multi-user isolation", async () => {
    resetInMemoryDbForTest();
    const adminUser = createUser("admin_p2@kalshi.local", "AdminPass#2026!", "admin", "lifetime", 3650)!;
    assert.ok(adminUser);
    const userA = createUser("user_a@kalshi.local", "PassUserA#2026", "user", "annual", 365)!;
    const userB = createUser("user_b@kalshi.local", "PassUserB#2026", "user", "annual", 365)!;

    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "userA-demo-key",
        demo_private_key_pem: testPrivateKeyPem,
        order_size_pct: 6.5,
        max_order_usd: 350,
      },
      userA.id
    );
    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "userB-demo-key",
        demo_private_key_pem: testPrivateKeyPem,
        strategy_mode: "conservador_ev" in PRESETS_CFG ? PRESETS_CFG.conservador_ev.strategy_mode : "pro_context",
        tp_cents: 19,
        order_size_pct: 2.5,
      },
      userB.id
    );

    const cookieA = await loginAndGetCookie("user_a@kalshi.local", "PassUserA#2026");
    const cookieB = await loginAndGetCookie("user_b@kalshi.local", "PassUserB#2026");
    const beforeUserBCfg = getConfig(userB.id);

    // Mock external spot/candles so analyzeMarket runs offline deterministically on next bot cycle
    const nowSec = Math.floor(Date.now() / 1000);
    const sampleCandles = Array.from({ length: 80 }, (_, idx) => {
      const base = 90_000 + idx * 12;
      return [nowSec - (80 - idx) * 60, base - 8, base + 15, base, base + 10, 45];
    });
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(baseUrl)) return origFetch(input, init);
      if (urlStr.includes("coinbase.com") && urlStr.includes("/candles")) {
        return new Response(JSON.stringify(sampleCandles.slice().reverse()), { status: 200 });
      }
      if (urlStr.includes("coinbase.com")) {
        return new Response(JSON.stringify({ data: { amount: "90960.00" } }), { status: 200 });
      }
      if (urlStr.includes("kraken.com") || urlStr.includes("binance") || urlStr.includes("yahoo")) {
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    // 2A. Test all 9 Strategy Presets one by one
    assert.equal(PRESET_KEYS.length, 10);
    for (const presetKey of PRESET_KEYS) {
      const expected = PRESETS_CFG[presetKey];
      const r = await origFetch(`${baseUrl}/api/presets/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieA, Origin: baseUrl },
        body: JSON.stringify({ preset_key: presetKey }),
      });
      assert.equal(r.status, 200, `Failed applying preset ${presetKey}`);
      const j: any = await r.json();
      assert.equal(j.ok, true);

      const persisted = getConfig(userA.id);
      assert.equal(persisted.strategy_mode, expected.strategy_mode);
      assert.equal(persisted.prob_model, expected.prob_model);
      assert.equal(persisted.tp_cents, expected.tp_cents);
      assert.equal(persisted.sl_cents, expected.sl_cents);
      assert.equal(persisted.min_edge_cents, expected.min_edge_cents);
      // User A's capital scale & API keys must remain untouched
      assert.equal(persisted.order_size_pct, 6.5);
      assert.equal(persisted.max_order_usd, 350);
      assert.equal(persisted.demo_api_key_id, "userA-demo-key");
      assert.equal(validateBotConfigInput(persisted), null, `Preset ${presetKey} produced invalid config`);

      // Confirm bot's next cycle uses the persisted strategy_mode & prob_model
      const cycleEval = await analyzeMarket({
        series_ticker: "KXBTC15M",
        ticker: "KXBTC15M-26NOV281200-00",
        cfg: persisted,
        target_price: 90_500,
        yes_is_above: true,
        minutes_left: 8.0,
        yes_ask: 56,
        no_ask: 46,
        yes_bid: 54,
        no_bid: 44,
        balance_usd: 1000,
        remaining_daily_usd: 250,
      });
      assert.ok(["yes", "no", "wait"].includes(cycleEval.decision));

      // Confirm User B was 100% isolated
      assert.equal(getConfig(userB.id).tp_cents, beforeUserBCfg.tp_cents);
      assert.equal(getConfig(userB.id).order_size_pct, 2.5);
    }

    // 2B. Test all 19 Market-Specialized Profiles one by one
    const marketKeys = Object.keys(MARKET_SPECIALIZED_PROFILES);
    assert.equal(marketKeys.length, 19);
    for (const mKey of marketKeys) {
      const spec = MARKET_SPECIALIZED_PROFILES[mKey];
      const r = await origFetch(`${baseUrl}/api/presets/apply-market`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieA, Origin: baseUrl },
        body: JSON.stringify({ series_ticker: mKey }),
      });
      assert.equal(r.status, 200, `Failed applying market profile ${mKey}`);
      const persisted = getConfig(userA.id);
      assert.equal(persisted.series_ticker, spec.series_ticker);
      assert.equal(persisted.strategy_mode, spec.strategy_mode);
      assert.equal(persisted.prob_model, spec.prob_model);
      assert.equal(persisted.min_edge_cents, spec.min_edge_cents);
      assert.equal(persisted.tp_cents, spec.tp_cents);
      assert.equal(persisted.sl_cents, spec.sl_cents);
      assert.equal(persisted.max_daily_trades_per_series, spec.max_daily_trades_per_series);
      assert.equal(validateBotConfigInput(persisted), null, `Market profile ${mKey} failed validation`);
    }

    // 2C. Test all 5 Capital Scale Tiers one by one
    assert.equal(CAPITAL_TIER_KEYS.length, 5);
    for (const tKey of CAPITAL_TIER_KEYS) {
      const tier = CAPITAL_TIERS[tKey];
      const prevStrategy = getConfig(userA.id).strategy_mode;
      const r = await origFetch(`${baseUrl}/api/capital-tiers/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieA, Origin: baseUrl },
        body: JSON.stringify({ tier_key: tKey }),
      });
      assert.equal(r.status, 200);
      const persisted = getConfig(userA.id);
      assert.equal(persisted.order_size_pct, tier.order_size_pct);
      assert.equal(persisted.max_order_usd, tier.max_order_usd);
      assert.equal(persisted.max_daily_loss_usd, tier.max_daily_loss_usd);
      assert.equal(persisted.strategy_mode, prevStrategy);
      assert.equal(validateBotConfigInput(persisted), null);
    }

    // 2D. Custom User Presets + Anti-IDOR isolation between User A and User B
    const saveCustomRes = await origFetch(`${baseUrl}/api/custom-presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA, Origin: baseUrl },
      body: JSON.stringify({
        name: "Mi Estrategia Blindada",
        description: "Prueba integral floats y propulsores",
        settings: {
          series_ticker: "KXETH15M",
          strategy_mode: "pro_context",
          prob_model: "student_t_jumps",
          order_size_pct: "4,25",
          min_edge_cents: "6,5",
          midround_min_minutes: "6,2",
          midround_min_strike_atr: "0,42",
          trailing_lock_activate_usd: "55,5",
          trailing_lock_keep_pct: "72,5",
          smart_maker_first_enabled: 0,
          elastic_tp_enabled: 0,
          // Hostile injection attempts that MUST be stripped:
          api_key_id: "hacked-key",
          private_key_pem: "hacked-pem",
          telegram_bot_token: "hacked-tg",
          user_id: userB.id,
        },
      }),
    });
    assert.equal(saveCustomRes.status, 200);
    const savedCustomJson: any = await saveCustomRes.json();
    const presetId = savedCustomJson.preset.id;
    assert.equal(savedCustomJson.preset.settings.order_size_pct, 4.25);
    assert.equal(savedCustomJson.preset.settings.min_edge_cents, 6.5);
    assert.equal(savedCustomJson.preset.settings.smart_maker_first_enabled, 0);
    assert.equal(savedCustomJson.preset.settings.elastic_tp_enabled, 0);
    assert.equal(savedCustomJson.preset.settings.api_key_id, undefined);
    assert.equal(savedCustomJson.preset.settings.private_key_pem, undefined);
    assert.equal(savedCustomJson.preset.settings.telegram_bot_token, undefined);

    // User B MUST get 404 when trying to apply or delete User A's custom preset (Anti-IDOR)
    const idorApply = await origFetch(`${baseUrl}/api/custom-presets/${presetId}/apply`, {
      method: "POST",
      headers: { Cookie: cookieB, Origin: baseUrl },
    });
    assert.equal(idorApply.status, 404);
    const idorDelete = await origFetch(`${baseUrl}/api/custom-presets/${presetId}`, {
      method: "DELETE",
      headers: { Cookie: cookieB, Origin: baseUrl },
    });
    assert.equal(idorDelete.status, 404);

    // User A applies their custom preset cleanly
    const okApplyCustom = await origFetch(`${baseUrl}/api/custom-presets/${presetId}/apply`, {
      method: "POST",
      headers: { Cookie: cookieA, Origin: baseUrl },
    });
    assert.equal(okApplyCustom.status, 200);
    const afterCustomCfg = getConfig(userA.id);
    assert.equal(afterCustomCfg.order_size_pct, 4.25);
    assert.equal(afterCustomCfg.smart_maker_first_enabled, 0);
    assert.equal(afterCustomCfg.demo_api_key_id, "userA-demo-key");

    // 2E. Admin-only "config personal" boundary (403 for regular user; hidden in non-admin HTML; valid for Admin)
    const nonAdminAttempt = await origFetch(`${baseUrl}/api/admin/apply-personal-config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA, Origin: baseUrl },
      body: JSON.stringify({ mode_variant: "autonomous" }),
    });
    assert.equal(nonAdminAttempt.status, 403);

    const userDashboardHtml = await (await origFetch(`${baseUrl}/`, { headers: { Cookie: cookieA } })).text();
    assert.equal(userDashboardHtml.includes("adminPersonalConfigBanner"), false);

    // Verify ADMIN_PERSONAL_CONFIG_PRESET passes strict validation
    const mergedAdminCfg = sanitizeCustomPresetSettings(getConfig(adminUser.id), ADMIN_PERSONAL_CONFIG_PRESET as any) as any;
    assert.equal(validateBotConfigInput({ ...getConfig(adminUser.id), ...mergedAdminCfg }), null);
    assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.order_size_pct, 3.9);
    assert.equal(ADMIN_PERSONAL_CONFIG_PRESET.auto_scale_daily_locks, 0);

    globalThis.fetch = origFetch;
  });

  it("Phase 3 & 4: Encrypts telegram_bot_token at rest, eliminates plaintext password from 2FA DOM, revokes sessions, blocks CSRF/proto-pollution & runs Admin Global Kill-Switch", async () => {
    resetInMemoryDbForTest();
    const adminPass = "SuperAdmin#2026!";
    const adminUser = createUser("root_admin@kalshi.local", adminPass, "admin", "lifetime", 3650)!;
    const trader = createUser("trader2fa@kalshi.local", "TraderSecret#99", "user", "monthly", 30)!;

    // 1. Encrypt telegram_bot_token at rest on disk + mask in client responses
    const secretTgToken = "987654321:AAH_SUPER_SECRET_TELEGRAM_TOKEN_XYZ";
    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "plain-demo-key-id-7777",
        demo_private_key_pem: testPrivateKeyPem,
        telegram_bot_token: secretTgToken,
        telegram_chat_id: "12345678",
      },
      trader.id
    );
    flushDbToDisk();
    assert.equal(getConfig(trader.id).telegram_bot_token, secretTgToken);

    // Inspect raw JSON file on disk if PERSIST_DB_PATH / state file exists: must NEVER contain plaintext secretTgToken or RSA key
    const dbCandidates = [
      process.env.PERSIST_DB_PATH,
      path.join(process.cwd(), "data", "kalshi-state.json"),
    ].filter(Boolean) as string[];
    for (const p of dbCandidates) {
      if (fs.existsSync(p)) {
        const rawDisk = fs.readFileSync(p, "utf8");
        assert.equal(rawDisk.includes(secretTgToken), false, "Plaintext telegram_bot_token leaked to disk!");
        assert.equal(rawDisk.includes("BEGIN PRIVATE KEY"), false, "Plaintext PEM leaked to disk!");
      }
    }

    // 2. Enable 2FA on trader and test 2-step login: HTML must NEVER contain plaintext password!
    const totpSecret = generateTotpSecret();
    enableUserTotp(trader.id, totpSecret);

    const step1Res = await origFetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
      body: new URLSearchParams({ email: "trader2fa@kalshi.local", password: "TraderSecret#99" }).toString(),
      redirect: "manual",
    });
    assert.equal(step1Res.status, 200);
    const step1Html = await step1Res.text();
    assert.equal(step1Html.includes("TraderSecret#99"), false, "Plaintext password must NEVER be echoed in 2FA HTML!");
    const challengeMatch = step1Html.match(/name="totp_challenge"\s+value="([^"]+)"/);
    assert.ok(challengeMatch, "Expected signed totp_challenge hidden input in 2FA step");

    // Complete 2FA step 2 using ONLY totp_challenge + 6-digit TOTP code (no password sent!)
    const validCode = computeValidTotpCode(totpSecret);
    const step2Res = await origFetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
      body: new URLSearchParams({
        email: "trader2fa@kalshi.local",
        totp_challenge: challengeMatch[1],
        totp_code: validCode,
      }).toString(),
      redirect: "manual",
    });
    assert.equal(step2Res.status, 303);
    const traderCookie = (step2Res.headers.get("set-cookie") || "").match(/kalshi_session=[^;]+/)![0];

    // Verify /api/live masks demo_api_key_id and security headers are present
    const liveRes = await origFetch(`${baseUrl}/api/live`, { headers: { Cookie: traderCookie } });
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok((liveRes.headers.get("content-security-policy") || "").includes("frame-ancestors 'self'"));
    const liveJson: any = await liveRes.json();
    assert.equal(liveJson.credentials.demo_api_key_id, "");
    assert.ok(liveJson.credentials.demo_key_masked.includes("••••"));

    // 3. Cross-Origin CSRF & Prototype Pollution checks
    const csrfRes = await origFetch(`${baseUrl}/api/bot/quick-mode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: traderCookie,
        Origin: "https://attacker.evil.example",
      },
      body: JSON.stringify({ op_mode: "close_only" }),
    });
    assert.equal(csrfRes.status, 403);

    await origFetch(`${baseUrl}/api/bot/quick-mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: traderCookie, Origin: baseUrl },
      body: '{"op_mode":"close_only","__proto__":{"pollutedAdmin":true}}',
    });
    assert.equal(({} as any).pollutedAdmin, undefined);

    // 4. Global Admin Kill-Switch: forbidden for regular user, stops all bots for Admin
    const traderKillAll = await origFetch(`${baseUrl}/api/admin/kill-all`, {
      method: "POST",
      headers: { Cookie: traderCookie, Origin: baseUrl },
    });
    assert.equal(traderKillAll.status, 403);

    // Mock Kalshi cancelAllOrders for killSwitch
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(JSON.stringify({ orders: [] }), { status: 200 });
    }) as typeof fetch;

    const bTrader = botManager.getBot(trader.id);
    bTrader.running = true;
    saveConfig({ auto_running: 1, stopped_by_user: 0 }, trader.id);

    const adminCookie = await loginAndGetCookie("root_admin@kalshi.local", adminPass);
    const adminKillAll = await origFetch(`${baseUrl}/api/admin/kill-all`, {
      method: "POST",
      headers: { Cookie: adminCookie, Origin: baseUrl },
    });
    assert.equal(adminKillAll.status, 200);
    const killJson: any = await adminKillAll.json();
    assert.equal(killJson.ok, true);
    assert.ok(killJson.stopped_users.includes(trader.id));
    assert.equal(bTrader.running, false);
    assert.equal(getConfig(trader.id).auto_running, 0);
    assert.equal(getConfig(trader.id).stopped_by_user, 1);
    assert.ok(getAuditLogs(10).some((a) => a.action === "ADMIN_GLOBAL_KILL_SWITCH"));
    globalThis.fetch = origFetch;

    // 5. Session revocation on POST /logout immediately invalidates the old cookie (and GET /logout is disabled)
    const getLogoutRes = await origFetch(`${baseUrl}/logout`, {
      headers: { Cookie: traderCookie },
      redirect: "manual",
    });
    assert.equal(getLogoutRes.status, 404);
    const logoutRes = await origFetch(`${baseUrl}/logout`, {
      method: "POST",
      headers: { Cookie: traderCookie, Origin: baseUrl },
      redirect: "manual",
    });
    assert.equal(logoutRes.status, 303);
    const replayAfterLogout = await origFetch(`${baseUrl}/api/live`, {
      headers: { Cookie: traderCookie },
    });
    assert.equal(replayAfterLogout.status, 401);
  });

  it("Phase 5 & 6: Deduplicates cross-user Kalshi public market/orderbook calls and skips redundant unchanged DB writes", async () => {
    // Phase 5: 4 users in DEMO mode scanning KXBTC15M simultaneously share 1 market discovery + 1 orderbook HTTP call
    clearSharedKalshiMarketCaches();
    setSharedMarketCacheForTest(true);
    let marketsCalls = 0;
    let orderbookCalls = 0;

    globalThis.fetch = (async (input: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes("/trade-api/v2/markets?")) {
        marketsCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            markets: [{ ticker: "KXBTC15M-SHARED-01", status: "open", close_time: new Date(Date.now() + 600_000).toISOString() }],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes("/orderbook")) {
        orderbookCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            orderbook_fp: {
              yes_dollars: [["0.54", "120"]],
              no_dollars: [["0.45", "140"]],
            },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const clientsDemo = [1, 2, 3, 4].map((i) => new KalshiClient(`demo-user-${i}`, testPrivateKeyPem, "demo"));
    const mktResults = await Promise.all(clientsDemo.map((c) => c.getOpenMarkets("KXBTC15M")));
    assert.equal(marketsCalls, 1, "4 concurrent DEMO users must coalesce into 1 getOpenMarkets HTTP call");
    for (const r of mktResults) {
      assert.equal(r[0]?.ticker, "KXBTC15M-SHARED-01");
    }

    const obResults = await Promise.all(clientsDemo.map((c) => c.getOrderbook("KXBTC15M-SHARED-01", 3)));
    assert.equal(orderbookCalls, 1, "4 concurrent DEMO users must coalesce into 1 getOrderbook HTTP call");
    assert.equal(obResults.length, 4);

    // Separate LIVE mode client must NOT read DEMO cache (strict Demo vs Live isolation)
    const clientLive = new KalshiClient("live-user-1", testPrivateKeyPem, "live");
    await clientLive.getOpenMarkets("KXBTC15M");
    assert.equal(marketsCalls, 2, "LIVE mode must maintain an isolated market cache from DEMO");

    setSharedMarketCacheForTest(false);
    clearSharedKalshiMarketCaches();
    globalThis.fetch = origFetch;

    // Phase 6: Dirty-check skips redundant disk persistence when config or position has not changed
    const uid = 8842;
    saveConfig({ tp_cents: 17, order_size_pct: 3.9 }, uid);
    const countAfterFirstCfg = getPersistScheduleCount();
    for (let i = 0; i < 5; i++) {
      saveConfig({ tp_cents: 17, order_size_pct: 3.9 }, uid);
    }
    assert.equal(getPersistScheduleCount(), countAfterFirstCfg, "Identical saveConfig calls must trigger 0 extra disk writes");

    savePosition("demo", "KXBTC15M-26NOV281200-00", "yes", 54, 20, {
      user_id: uid,
      tp_order_id: "tp-1",
      tp_price: 70,
    });
    const countAfterFirstPos = getPersistScheduleCount();
    for (let i = 0; i < 5; i++) {
      savePosition("demo", "KXBTC15M-26NOV281200-00", "yes", 54, 20, {
        user_id: uid,
        tp_order_id: "tp-1",
        tp_price: 70,
      });
    }
    assert.equal(getPersistScheduleCount(), countAfterFirstPos, "Identical savePosition calls must trigger 0 extra disk writes");
    assert.equal(getOpenPositions("demo", uid)["KXBTC15M-26NOV281200-00"]?.contracts, 20);

    // Phase 7: Partial savePosition updates MUST preserve tp_order_id, trail_armed, be_armed, and external unless explicitly cleared
    const partialTicker = "KXBTC15M-26NOV281215-15";
    savePosition("demo", partialTicker, "yes", 52, 10, {
      user_id: uid,
      tp_order_id: "tp-keep-99",
      tp_price: 69,
      tp_order_contracts: 5,
      trail_armed: true,
      be_armed: true,
      is_external: true,
    });
    savePosition("demo", partialTicker, "yes", 52, 8, { user_id: uid });
    const preservedPos = getOpenPositions("demo", uid)[partialTicker];
    assert.equal(preservedPos?.contracts, 8);
    assert.equal(preservedPos?.tp_order_id, "tp-keep-99");
    assert.equal(preservedPos?.tp_price, 69);
    assert.equal(preservedPos?._tp_order_contracts, 5);
    assert.equal(preservedPos?.trail_armed, true);
    assert.equal(preservedPos?.be_armed, true);
    assert.equal(preservedPos?.external, true);

    savePosition("demo", partialTicker, "yes", 52, 8, {
      user_id: uid,
      tp_order_id: "",
      tp_price: 0,
      trail_armed: false,
    });
    const clearedPos = getOpenPositions("demo", uid)[partialTicker];
    assert.equal(clearedPos?.tp_order_id, undefined);
    assert.equal(clearedPos?.tp_price, undefined);
    assert.equal(clearedPos?._tp_order_contracts, undefined);
    assert.equal(clearedPos?.trail_armed, false);
    assert.equal(clearedPos?.be_armed, true);

    // Phase 8: applyEndgameSizeMultiplier scales Endgame 1:30 around 1.5x baseline while capping Endgame <= 10% and Pre-Endgame <= 2.5%
    const stdPlan = computeEndgameQualityBankrollPct({ cushionAtr: 2.9, askCents: 91 });
    assert.equal(applyEndgameSizeMultiplier(stdPlan, 1.5).orderSizePct, 7.5);
    assert.equal(applyEndgameSizeMultiplier(stdPlan, 1.5).maxCapPct, 9);
    assert.equal(applyEndgameSizeMultiplier(stdPlan, 0.5).orderSizePct, 3);
    assert.equal(applyEndgameSizeMultiplier(stdPlan, 1.2).orderSizePct, 6);
    assert.equal(applyEndgameSizeMultiplier(stdPlan, 3.0).orderSizePct, 10);
    const maxClamped = applyEndgameSizeMultiplier(stdPlan, 4.0);
    assert.equal(maxClamped.orderSizePct, 10);
    assert.equal(maxClamped.maxCapPct, 10);

    const preCrypto = applyEndgameSizeMultiplier(stdPlan, 3.0, {
      isPreEndgame: true,
      isBasisProne: false,
      baseOrderSizePct: 4,
    });
    assert.equal(preCrypto.orderSizePct, 2.5);
    assert.equal(preCrypto.maxCapPct, 2.5);

    const preDownscaled = applyEndgameSizeMultiplier(stdPlan, 0.5, {
      isPreEndgame: true,
      isBasisProne: true,
      baseOrderSizePct: 4,
    });
    assert.equal(preDownscaled.orderSizePct, 1);
    assert.equal(preDownscaled.maxCapPct, 1);
  });
});
