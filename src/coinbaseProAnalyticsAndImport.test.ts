import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import {
  buildCoinbaseAnalyticsReport,
  buildCoinbaseMarketChartsData,
  evaluateAssetLiveGates,
} from "./coinbaseMarketAnalytics.js";
import { DEFAULT_CFM_PRODUCT_SPECS } from "./coinbaseBreakoutStrategy.js";
import { COINBASE_EXPORT_SCHEMA, getPresetRulesById } from "./coinbaseRulesConfig.js";
import { evaluateCryptoRegime } from "./cryptoRegimeEngine.js";
import type { CryptoCandle } from "./cryptoIndicators.js";
import {
  createUser,
  getCoinbaseConfig,
  initDb,
  recordCoinbaseTradesBatch,
  resetInMemoryDbForTest,
  saveCoinbaseConfig,
  type CoinbaseTradeRecord,
  type User,
} from "./database.js";
import { createCoinbaseRouter } from "./routes/coinbaseRoutes.js";

function makeSampleCandles(count: number, stepSec: number, baseTs: number, basePrice = 70000): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 6) * (basePrice * 0.004) + i * (basePrice * 0.00015);
    const open = basePrice + wave;
    const close = open + (i % 2 === 0 ? 35 : -20);
    const high = Math.max(open, close) + 45;
    const low = Math.min(open, close) - 45;
    out.push({
      ts: baseTs + i * stepSec,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 120 + (i % 5) * 30,
    });
  }
  return out;
}

test("Coinbase Pro Market Analytics, Gate Diagnostics & Export/Import HTTP Routes", async (t) => {
  await t.test("evaluateAssetLiveGates differentiates weekend session block vs 24/7 unblocked rules", () => {
    // Saturday 03:00 UTC
    const satEnd = Math.floor(Date.parse("2026-10-17T03:00:00Z") / 1000);
    const c15m = makeSampleCandles(120, 900, satEnd - 120 * 900, 3000);
    const c1h = makeSampleCandles(240, 3600, satEnd - 240 * 3600, 3000);
    const book = {
      productId: DEFAULT_CFM_PRODUCT_SPECS.ETH.productId,
      bestBid: 3000,
      bestAsk: 3003, // ~10 bps
      midPrice: 3001.5,
      spreadBps: 10.0,
      obi: 0.12,
      bidDepthTop5Contracts: 25,
      askDepthTop5Contracts: 20,
      timestampIso: new Date().toISOString(),
    };

    const instRules = getPresetRulesById("institutional_default")!;
    const proRules = getPresetRulesById("pro_profitable")!;
    const regimeInst = evaluateCryptoRegime({
      candles15m: c15m,
      candles1h: c1h,
      evalCloseTs: c15m[c15m.length - 1].ts + 900,
    });

    const diagInst = evaluateAssetLiveGates({
      asset: "ETH",
      candles15m: c15m,
      candles1h: c1h,
      book,
      regimeDecision: regimeInst,
      rules: instRules,
      s1CapitalUsd: 3150,
      s2CapitalUsd: 2100,
      product: DEFAULT_CFM_PRODUCT_SPECS.ETH,
    });
    assert.equal(diagInst.sessionAllowed, false);
    assert.match(diagInst.primaryBlocker, /fin de semana/i);
    const spreadGateInst = diagInst.s1.gates.find((g) => g.id === "s1_spread");
    assert.equal(spreadGateInst?.passed, false);

    const diagPro = evaluateAssetLiveGates({
      asset: "ETH",
      candles15m: c15m,
      candles1h: c1h,
      book,
      regimeDecision: regimeInst,
      rules: proRules,
      s1CapitalUsd: 3150,
      s2CapitalUsd: 2100,
      product: DEFAULT_CFM_PRODUCT_SPECS.ETH,
    });
    assert.equal(diagPro.sessionAllowed, true);
    const spreadGatePro = diagPro.s1.gates.find((g) => g.id === "s1_spread");
    assert.equal(spreadGatePro?.passed, true);

    const chart15 = buildCoinbaseMarketChartsData({
      asset: "ETH",
      timeframe: "15m",
      candles15m: c15m,
      candles1h: c1h,
      book,
      regimeDecision: regimeInst,
      gates: diagPro,
      rules: proRules,
      product: DEFAULT_CFM_PRODUCT_SPECS.ETH,
    });
    assert.equal(chart15.asset, "ETH");
    assert.equal(chart15.timeframe, "15m");
    assert.equal(chart15.candles.length, 120);
    assert.ok(chart15.overlays.ema20.length > 50);
    assert.ok(chart15.overlays.bbUpper.length > 50);
    assert.ok(chart15.overlays.donchianUpper.length > 50);
    assert.ok(chart15.overlays.vwapUtc.length > 50);
  });

  await t.test("buildCoinbaseAnalyticsReport computes summary, attribution, drawdown and R-histogram accurately", () => {
    const sampleTrades: CoinbaseTradeRecord[] = [
      {
        id: 1,
        user_id: 1,
        mode: "paper",
        system: "S1",
        asset: "BTC",
        product_id: "BIP-20DEC30-CDE",
        side: "LONG",
        contracts: 2,
        entry_price: 70000,
        exit_price: 71400,
        notional_usd: 1400,
        pnl_usd: 26.5,
        fee_usd: 0.6,
        funding_usd: 0.1,
        realized_r: 2.1,
        exit_reason: "TP_LIMIT",
        client_order_id: "o1",
        created_at: "2026-10-10T10:00:00.000Z",
      },
      {
        id: 2,
        user_id: 1,
        mode: "paper",
        system: "S2",
        asset: "SOL",
        product_id: "SLP-20DEC30-CDE",
        side: "LONG",
        contracts: 2,
        entry_price: 150,
        exit_price: 148,
        notional_usd: 1500,
        pnl_usd: -20.8,
        fee_usd: 0.6,
        funding_usd: 0.2,
        realized_r: -1.0,
        exit_reason: "HARD_SL",
        client_order_id: "o3",
        created_at: "2026-10-11T12:00:00.000Z",
      },
      {
        id: 3,
        user_id: 1,
        mode: "live",
        system: "S1",
        asset: "ETH",
        product_id: "ETP-20DEC30-CDE",
        side: "LONG",
        contracts: 3,
        entry_price: 3000,
        exit_price: 3090,
        notional_usd: 900,
        pnl_usd: 25.0,
        fee_usd: 0.9,
        funding_usd: 0,
        realized_r: 1.5,
        exit_reason: "TRAIL_STOP",
        client_order_id: "o5",
        created_at: "2026-10-12T15:00:00.000Z",
      },
    ];

    const allRep = buildCoinbaseAnalyticsReport({
      trades: sampleTrades,
      initialCapitalUsd: 5250,
      modeFilter: "all",
      assetFilter: "ALL",
    });
    assert.equal(allRep.summary.tradesCount, 3);
    assert.equal(allRep.summary.winsCount, 2);
    assert.equal(allRep.summary.lossesCount, 1);
    assert.equal(allRep.summary.netPnlUsd, 30.7);
    assert.ok(allRep.summary.profitFactor > 2.4);
    assert.ok(allRep.summary.maxDrawdownPct > 0.3);
    assert.equal(allRep.equityCurve.length, 3);
    assert.equal(allRep.bySystem.find((b) => b.key === "S1")?.tradesCount, 2);
    assert.equal(allRep.byAsset.find((b) => b.key === "SOL")?.netPnlUsd, -20.8);
    assert.equal(allRep.rHistogram.reduce((acc, b) => acc + b.count, 0), 3);

    const paperOnly = buildCoinbaseAnalyticsReport({
      trades: sampleTrades,
      initialCapitalUsd: 5250,
      modeFilter: "paper",
      assetFilter: "ALL",
    });
    assert.equal(paperOnly.summary.tradesCount, 2);
  });

  await t.test("HTTP routes: config export/import preserves CDP credentials, market-charts and analytics return valid payloads", async () => {
    resetInMemoryDbForTest();
    initDb();
    const user: User = createUser("pro-routes@test.local", "ProPass#2026!", "admin");

    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const realPem = privateKey.export({ format: "pem", type: "sec1" }).toString();
    const realKeyName = "organizations/real-org/apiKeys/real-key-id";
    saveCoinbaseConfig(user.id, {
      cdp_key_name: realKeyName,
      cdp_private_key_pem: realPem,
      cdp_permissions_verified: true,
      mode: "paper",
    });

    recordCoinbaseTradesBatch([
      {
        user_id: user.id,
        created_at: new Date().toISOString(),
        mode: "paper",
        system: "S1",
        asset: "BTC",
        product_id: "BIP-20DEC30-CDE",
        side: "LONG",
        contracts: 1,
        entry_price: 70000,
        exit_price: 70700,
        notional_usd: 700,
        pnl_usd: 6.7,
        fee_usd: 0.3,
        funding_usd: 0,
        realized_r: 1.4,
        exit_reason: "TP_LIMIT",
        client_order_id: "e1",
      },
    ]);

    const endSec = Math.floor(Date.now() / 900) * 900;
    const sample15m = makeSampleCandles(120, 900, endSec - 120 * 900, 70000);
    const sample1h = makeSampleCandles(240, 3600, endSec - 240 * 3600, 70000);

    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => user,
        requireAdmin: () => user,
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
        publicMarketChartsProvider: async (asset) => ({
          product: DEFAULT_CFM_PRODUCT_SPECS[asset],
          candles15m: sample15m,
          candles1h: sample1h,
          book: {
            productId: DEFAULT_CFM_PRODUCT_SPECS[asset].productId,
            bestBid: 70000,
            bestAsk: 70030,
            midPrice: 70015,
            spreadBps: 4.28,
            obi: 0.15,
            bidDepthTop5Contracts: 30,
            askDepthTop5Contracts: 24,
            timestampIso: new Date().toISOString(),
          },
        }),
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Export current & recommended preset without leaking secrets
      const expRes = await fetch(`${baseUrl}/api/coinbase/config/export?preset=pro_profitable`);
      assert.equal(expRes.status, 200);
      const expJson: any = await expRes.json();
      assert.equal(expJson.ok, true);
      assert.equal(expJson.bundle.schema, COINBASE_EXPORT_SCHEMA);
      assert.equal(JSON.stringify(expJson).includes("PRIVATE KEY"), false);
      assert.equal(JSON.stringify(expJson).includes("real-key-id"), false);

      // 2. Import /public/coinbase-pro-profitable-config.json plus injected forbidden CDP keys
      const recommendedRaw = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), "public/coinbase-pro-profitable-config.json"), "utf8")
      );
      recommendedRaw.cdp_key_name = "organizations/attacker/apiKeys/evil";
      recommendedRaw.cdp_private_key_pem = "EVIL_PEM";
      recommendedRaw.mode = "live";

      const impRes = await fetch(`${baseUrl}/api/coinbase/config/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bundle: recommendedRaw, applyAllocation: true }),
      });
      assert.equal(impRes.status, 200);
      const impJson: any = await impRes.json();
      assert.equal(impJson.ok, true);
      assert.equal(impJson.strategy_rules.presetId, "pro_profitable");
      assert.equal(impJson.strategy_rules.sessionFilter.enabled, false);
      assert.equal(impJson.strategy_rules.s1.maxSpreadBps, 15);
      assert.equal(impJson.budget.s1Pct, 45);

      // Verify credentials and mode remained untouched in DB
      const dbCfg = getCoinbaseConfig(user.id);
      assert.equal(dbCfg.cdp_key_name, realKeyName);
      assert.equal(dbCfg.cdp_private_key_pem, realPem);
      assert.equal(dbCfg.mode, "paper");

      // 3. Reject invalid import
      const badImp = await fetch(`${baseUrl}/api/coinbase/config/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bundle: { schema: "wrong-schema" } }),
      });
      assert.equal(badImp.status, 400);

      // 4. Market charts + Gate diagnostics
      const chRes = await fetch(`${baseUrl}/api/coinbase/market-charts?asset=BTC&timeframe=15m`);
      assert.equal(chRes.status, 200);
      const chJson: any = await chRes.json();
      assert.equal(chJson.ok, true);
      assert.equal(chJson.asset, "BTC");
      assert.equal(chJson.candles.length, 120);
      assert.equal(chJson.gates.sessionAllowed, true);
      assert.ok(chJson.gates.s1.gates.length >= 6);
      assert.ok(chJson.gates.s2.gates.length >= 4);

      // 5. Pro analytics endpoint
      const anRes = await fetch(`${baseUrl}/api/coinbase/analytics?mode=all&asset=ALL`);
      assert.equal(anRes.status, 200);
      const anJson: any = await anRes.json();
      assert.equal(anJson.ok, true);
      assert.equal(anJson.live.summary.tradesCount, 1);
      assert.equal(anJson.live.summary.netPnlUsd, 6.7);
      assert.equal(anJson.live.bySystem[0].tradesCount, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
