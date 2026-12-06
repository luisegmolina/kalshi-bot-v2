import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import {
  buildCoinbaseConfigExportPayload,
  buildStrategyConfigsFromRules,
  COINBASE_EXPORT_SCHEMA,
  COINBASE_RULE_PRESETS,
  DEFAULT_COINBASE_STRATEGY_RULES,
  getPresetRulesById,
  parseCoinbaseConfigImportPayload,
  sanitizeCoinbaseStrategyRules,
} from "./coinbaseRulesConfig.js";
import {
  createUser,
  getCoinbaseConfig,
  getCoinbaseConfigForClient,
  initDb,
  resetInMemoryDbForTest,
  saveCoinbaseConfig,
  type User,
} from "./database.js";
import { createCoinbaseRouter } from "./routes/coinbaseRoutes.js";
import { evaluateCryptoLiquiditySession } from "./cryptoRegimeEngine.js";

test("Coinbase Strategy Rules — Sanitization, Presets, DB Persistence & Routes", async (t) => {
  await t.test("clamps out-of-range, NaN, and invalid values safely while preserving sigma ordering", () => {
    const dirty = {
      presetId: "unknown_hack",
      sessionFilter: {
        enabled: false,
        blockWeekendsUtc: "not-a-bool",
        activeUtcStartHour: -10,
        activeUtcEndHour: 99,
      },
      regime: {
        trendMinAdx1h: 2,
        trendMin4hSlopePct: Number.NaN,
        confirmBars: 99,
      },
      s1: {
        donchianPeriod: 1,
        minRelativeVolume: 999,
        riskPerTradePct: 0.5,
        maxRoundingRiskOvershoot: 0.2,
      },
      s2: {
        allowShort: true,
        maxLayers: 5,
        layer1StdMult: 2.8,
        layer2StdMult: 1.5, // lower than layer1 -> must bump above layer1
        hardStopStdMult: 2.0, // lower than layer2 -> must bump above layer2
        hardStopMode: "invalid_mode",
        adverseRegimePolicy: "flatten_all",
      },
      simulation: {
        inSampleFraction: 0.99,
        minOosTrades: 1,
        maxDrawdownPct: 200,
      },
    };

    const clean = sanitizeCoinbaseStrategyRules(dirty);
    assert.equal(clean.presetId, "custom");
    assert.equal(clean.sessionFilter.enabled, false);
    assert.equal(clean.sessionFilter.blockWeekendsUtc, true); // fallback
    assert.equal(clean.sessionFilter.activeUtcStartHour, 0);
    assert.equal(clean.sessionFilter.activeUtcEndHour, 24);
    assert.equal(clean.regime.trendMinAdx1h, 5);
    assert.equal(clean.regime.trendMin4hSlopePct, DEFAULT_COINBASE_STRATEGY_RULES.regime.trendMin4hSlopePct);
    assert.equal(clean.regime.confirmBars, 6);
    assert.equal(clean.s1.donchianPeriod, 5);
    assert.equal(clean.s1.minRelativeVolume, 4.0);
    assert.equal(clean.s1.riskPerTradePct, 0.05);
    assert.equal(clean.s1.maxRoundingRiskOvershoot, 1.0);
    assert.equal(clean.s2.allowShort, true);
    assert.equal(clean.s2.maxLayers, 2);
    assert.equal(clean.s2.layer1StdMult, 2.8);
    assert.ok(clean.s2.layer2StdMult >= 2.9, "layer2StdMult must exceed layer1StdMult");
    assert.ok(clean.s2.hardStopStdMult > clean.s2.layer2StdMult, "hardStopStdMult must exceed layer2StdMult");
    assert.equal(clean.s2.hardStopMode, "atr_primary");
    assert.equal(clean.s2.adverseRegimePolicy, "flatten_all");
    assert.equal(clean.simulation.inSampleFraction, 0.85);
    assert.equal(clean.simulation.minOosTrades, 5);
    assert.equal(clean.simulation.maxDrawdownPct, 50);
  });

  await t.test("presets unlock 24/7 crypto sessions and map cleanly into engine/backtest configs", () => {
    assert.equal(COINBASE_RULE_PRESETS.length, 4);
    const inst = getPresetRulesById("institutional_default");
    const pro = getPresetRulesById("pro_profitable");
    const bal = getPresetRulesById("balanced_active");
    const act = getPresetRulesById("active_24x7");
    assert.ok(inst && pro && bal && act);

    assert.equal(pro.sessionFilter.enabled, false);
    assert.equal(pro.s1.maxSpreadBps, 15);
    assert.equal(pro.s2.maxSpreadBps, 15);

    // Saturday 03:00 UTC is blocked under Institutional default, allowed under Pro Profitable / Balanced / Active 24/7
    const sat03UtcSec = Math.floor(Date.parse("2026-10-17T03:00:00Z") / 1000);
    const instSess = evaluateCryptoLiquiditySession(sat03UtcSec, inst.sessionFilter);
    const proSess = evaluateCryptoLiquiditySession(sat03UtcSec, pro.sessionFilter);
    const balSess = evaluateCryptoLiquiditySession(sat03UtcSec, bal.sessionFilter);
    assert.equal(instSess.allowed, false);
    assert.equal(proSess.allowed, true);
    assert.equal(balSess.allowed, true);

    const bundle = buildStrategyConfigsFromRules(act);
    assert.equal(bundle.s1Config.donchianPeriod, 12);
    assert.equal(bundle.s1Config.sessionFilter?.enabled, false);
    assert.equal(bundle.s2Config.allowShort, true);
    assert.equal(bundle.s2Config.maxLayers, 2);
    assert.equal(bundle.regimeConfig.trendMinAdx1h, 14);
    assert.equal(bundle.backtestOverrides.inSampleFraction, 0.7);
  });

  await t.test("export/import payload sanitizes rules, strips secret keys, and validates public coinbase-pro-profitable-config.json", () => {
    const pro = getPresetRulesById("pro_profitable")!;
    const exported = buildCoinbaseConfigExportPayload({
      rules: pro,
      coinbaseConfig: { s1_enabled: true, s2_enabled: true, s2_allow_short: false, max_order_notional_usd: 4500 },
      budget: { s1Pct: 45, s2Pct: 30, s3Pct: 25 },
      name: "Test Export",
    });
    assert.equal(exported.schema, COINBASE_EXPORT_SCHEMA);
    assert.equal((exported as any).cdp_key_name, undefined);

    const polluted = {
      ...exported,
      cdp_key_name: "organizations/bad/apiKeys/bad",
      cdp_private_key_pem: "SECRET_PEM",
      keyName: "bad",
      privateKeyPem: "bad",
    };
    const parsed = parseCoinbaseConfigImportPayload(polluted);
    assert.equal(parsed.ok, true);
    assert.equal((parsed.bundle as any).cdp_key_name, undefined);
    assert.equal((parsed.bundle as any).privateKeyPem, undefined);
    assert.equal(parsed.bundle?.strategy_rules.presetId, "pro_profitable");

    const badAlloc = parseCoinbaseConfigImportPayload({
      schema: COINBASE_EXPORT_SCHEMA,
      strategy_rules: pro,
      portfolio_allocation: { s1Pct: 50, s2Pct: 50, s3Pct: 50 },
    });
    assert.equal(badAlloc.ok, false);

    const diskFile = fs.readFileSync(path.resolve(process.cwd(), "public/coinbase-pro-profitable-config.json"), "utf8");
    const parsedDisk = parseCoinbaseConfigImportPayload(diskFile);
    assert.equal(parsedDisk.ok, true);
    assert.equal(parsedDisk.bundle?.strategy_rules.sessionFilter.enabled, false);
    assert.equal(parsedDisk.bundle?.strategy_rules.s1.maxSpreadBps, 15);
    assert.equal(parsedDisk.bundle?.portfolio_allocation?.s1Pct, 45);
  });

  await t.test("database persists strategy_rules and syncs s2_allow_short bidirectionally", () => {
    resetInMemoryDbForTest();
    initDb();
    const user = createUser("rules@test.local", "RulesPass#2026!", "user");

    const initial = getCoinbaseConfig(user.id);
    assert.equal(initial.strategy_rules.presetId, "institutional_default");
    assert.equal(initial.s2_allow_short, false);

    // Updating s2_allow_short syncs into strategy_rules.s2.allowShort
    saveCoinbaseConfig(user.id, { s2_allow_short: true });
    assert.equal(getCoinbaseConfig(user.id).strategy_rules.s2.allowShort, true);

    // Updating strategy_rules syncs into s2_allow_short and survives client projection
    const bal = getPresetRulesById("balanced_active")!;
    bal.s1.donchianPeriod = 14;
    bal.s2.allowShort = false;
    saveCoinbaseConfig(user.id, { strategy_rules: bal });

    const clientCfg = getCoinbaseConfigForClient(user.id);
    assert.equal(clientCfg.strategy_rules.s1.donchianPeriod, 14);
    assert.equal(clientCfg.strategy_rules.sessionFilter.enabled, false);
    assert.equal(clientCfg.s2_allow_short, false);
  });

  await t.test("HTTP routes expose rule_presets and persist/reset custom strategy rules via POST /api/coinbase/rules", async () => {
    resetInMemoryDbForTest();
    initDb();
    const user: User = createUser("route-rules@test.local", "RoutePass#2026!", "admin");

    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => user,
        requireAdmin: () => user,
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Overview returns rule_presets & default strategy_rules
      const ovRes = await fetch(`${baseUrl}/api/portfolio/overview`);
      assert.equal(ovRes.status, 200);
      const ovJson: any = await ovRes.json();
      assert.equal(ovJson.ok, true);
      assert.equal(Array.isArray(ovJson.rule_presets), true);
      assert.equal(ovJson.rule_presets.length, 4);
      assert.equal(ovJson.coinbase_config.strategy_rules.s1.donchianPeriod, 20);

      // 2. Apply preset by ID
      const pRes = await fetch(`${baseUrl}/api/coinbase/rules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ presetId: "balanced_active" }),
      });
      assert.equal(pRes.status, 200);
      const pJson: any = await pRes.json();
      assert.equal(pJson.strategy_rules.presetId, "balanced_active");
      assert.equal(pJson.strategy_rules.sessionFilter.enabled, false);
      assert.equal(pJson.coinbase_config.s2_allow_short, true);

      // 3. Save custom tweaked rules
      const customRules = {
        ...pJson.strategy_rules,
        presetId: "custom",
        s1: { ...pJson.strategy_rules.s1, donchianPeriod: 13, minRelativeVolume: 1.1 },
      };
      const cRes = await fetch(`${baseUrl}/api/coinbase/rules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rules: customRules }),
      });
      assert.equal(cRes.status, 200);
      const cJson: any = await cRes.json();
      assert.equal(cJson.strategy_rules.s1.donchianPeriod, 13);
      assert.equal(cJson.strategy_rules.s1.minRelativeVolume, 1.1);

      // 4. Reject unknown preset
      const badRes = await fetch(`${baseUrl}/api/coinbase/rules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ presetId: "non_existent" }),
      });
      assert.equal(badRes.status, 400);

      // 5. Reset to institutional defaults
      const rRes = await fetch(`${baseUrl}/api/coinbase/rules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      assert.equal(rRes.status, 200);
      const rJson: any = await rRes.json();
      assert.equal(rJson.strategy_rules.presetId, "institutional_default");
      assert.equal(rJson.strategy_rules.s1.donchianPeriod, 20);
      assert.equal(rJson.strategy_rules.sessionFilter.enabled, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
