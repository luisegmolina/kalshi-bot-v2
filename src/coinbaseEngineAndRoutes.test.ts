import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  appendCoinbaseEquitySnapshotsBatch,
  computeCoinbasePaperProgress,
  createUser,
  flushDbToDisk,
  getCoinbaseConfig,
  getCoinbaseConfigForClient,
  getCoinbaseEquitySnapshots,
  getCoinbaseOpenPositions,
  getRecentLogs,
  initDb,
  logEvent,
  resetInMemoryDbForTest,
  saveCoinbaseConfig,
  setPersistPathForTest,
  type User,
} from "./database.js";
import {
  sanitizeTelemetryPayload,
  sanitizeTelemetryString,
} from "./telemetryRecorder.js";
import { buildCoinbaseCdpJwt, type CoinbaseClient } from "./coinbaseClient.js";
import { coinbaseBotManager } from "./coinbaseBotEngine.js";
import {
  createCoinbaseRouter,
  LIVE_CONFIRMATION_PHRASE,
  UNVALIDATED_OOS_CONFIRMATION_PHRASE,
} from "./routes/coinbaseRoutes.js";
import { DEFAULT_CFM_PRODUCT_SPECS } from "./coinbaseBreakoutStrategy.js";
import type { MinimalWebSocketLike } from "./coinbaseWs.js";

function makeEphemeralCdpKey() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    keyName: "organizations/org-live-777/apiKeys/key-sec-9999",
    privateKeyPem: privateKey.export({ type: "sec1", format: "pem" }).toString(),
  };
}

class QuietWsMock implements MinimalWebSocketLike {
  readyState = 1;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
  addEventListener(type: string, fn: (ev: any) => void): void {
    if (type === "open") queueMicrotask(() => fn({}));
  }
  removeEventListener(): void {}
}

test("F6 — Telemetry JWT/PEM Redaction, Legacy v1->v2 DB Migration, Paper/Live Engine, Reconciliation & HTTP Routes", async (t) => {
  const cdp = makeEphemeralCdpKey();

  await t.test("redacts PEM private keys, ES256 JWTs (eyJ...), Authorization Bearer headers, and long base64 blobs in telemetry and logs", () => {
    const sampleJwt = buildCoinbaseCdpJwt({
      credentials: cdp,
      method: "GET",
      host: "api.coinbase.com",
      requestPath: "/api/v3/brokerage/key_permissions",
    });
    const fakeB64Secret = crypto.randomBytes(64).toString("base64");

    const dirtyText = `Header Authorization: Bearer ${sampleJwt} | RawKey=${cdp.privateKeyPem} | Blob=${fakeB64Secret}`;
    const cleaned = sanitizeTelemetryString(dirtyText, 4000);

    assert.ok(!cleaned.includes("eyJ"), "JWT eyJ... must never survive sanitization");
    assert.ok(!cleaned.includes("BEGIN EC PRIVATE KEY"), "PEM block must never survive sanitization");
    assert.ok(!cleaned.includes(fakeB64Secret), "Long base64 secret blob must be redacted");
    assert.match(cleaned, /\[REDACTED_TOKEN\]|\[REDACTED_JWT\]/);
    assert.match(cleaned, /\[REDACTED_PEM_KEY\]/);

    const payloadCleaned = sanitizeTelemetryPayload({
      cdp_private_key: cdp.privateKeyPem,
      authorization: `Bearer ${sampleJwt}`,
      nested: { note: `token ${sampleJwt}` },
    });
    assert.equal(payloadCleaned.cdp_private_key, "[REDACTED]");
    assert.equal(payloadCleaned.authorization, "[REDACTED]");
    assert.ok(!String(payloadCleaned.nested.note).includes("eyJ"));

    resetInMemoryDbForTest();
    initDb();
    logEvent("ERROR", `Leak attempt ${sampleJwt} ${cdp.privateKeyPem}`, 1);
    const logs = getRecentLogs(5, 1);
    assert.ok(!logs[0].message.includes("eyJ"));
    assert.ok(!logs[0].message.includes("PRIVATE KEY"));
  });

  await t.test("migrates legacy v1 snapshot with automatic .pre-v2.bak backup, encrypts CDP PEM at rest, bounds equity snapshots, and isolates users", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coinbase-v2-mig-"));
    const stateFile = path.join(tmpDir, "kalshi-state.json");

    try {
      // Write a genuine legacy version:1 snapshot (zero Coinbase fields!)
      const legacySnapshot = {
        version: 1,
        nextUserId: 3,
        nextTradeId: 10,
        nextLogId: 5,
        users: [
          {
            id: 1,
            email: "admin@test.local",
            password_hash: "scrypt$dummy",
            role: "admin",
            is_active: 1,
            plan: "lifetime",
            sub_expires_at: null,
            created_at: "2026-01-01T00:00:00.000Z",
          },
          {
            id: 2,
            email: "trader2@test.local",
            password_hash: "scrypt$dummy2",
            role: "user",
            is_active: 1,
            plan: "monthly",
            sub_expires_at: "2027-01-01T00:00:00.000Z",
            created_at: "2026-01-02T00:00:00.000Z",
          },
        ],
        configs: [],
        trades: [],
        positions: [],
        logs: [],
      };
      fs.writeFileSync(stateFile, JSON.stringify(legacySnapshot));

      resetInMemoryDbForTest();
      setPersistPathForTest(stateFile);
      initDb();

      // 1. Pre-migration backup `.pre-v2.bak` created automatically!
      assert.equal(fs.existsSync(`${stateFile}.pre-v2.bak`), true);

      // 2. Save CDP credentials for User #1 and verify AES-256-GCM encryption on disk + multi-user isolation vs User #2
      saveCoinbaseConfig(
        1,
        {
          cdp_key_name: cdp.keyName,
          cdp_private_key_pem: cdp.privateKeyPem,
          cdp_permissions_verified: true,
        },
        { durableSync: true }
      );
      flushDbToDisk();

      const rawDiskJson = fs.readFileSync(stateFile, "utf8");
      assert.ok(!rawDiskJson.includes("BEGIN EC PRIVATE KEY"), "Plaintext PEM must NEVER hit disk!");
      assert.ok(!rawDiskJson.includes(cdp.keyName), "Plaintext CDP keyName must be encrypted on disk!");
      const parsedDisk = JSON.parse(rawDiskJson);
      assert.equal(parsedDisk.version, 2);
      assert.match(parsedDisk.coinbaseConfigs[0].cdp_private_key_pem, /^enc::/);

      // Decrypted in memory ONLY for User #1; User #2 has empty credentials!
      assert.equal(getCoinbaseConfig(1).cdp_key_name, cdp.keyName);
      assert.equal(getCoinbaseConfig(2).cdp_key_name, "");

      // Write-only client projection strips secret fields completely
      const clientSafe = getCoinbaseConfigForClient(1) as Record<string, any>;
      assert.equal(clientSafe.has_credentials, true);
      assert.equal("cdp_private_key_pem" in clientSafe, false);
      assert.equal("cdp_key_name" in clientSafe, false);
      assert.match(clientSafe.masked_key_name, /apiKeys/);

      // 3. Downsampled equity snapshots stay <= 720 even after pushing 950 snapshots!
      const manySnaps = Array.from({ length: 950 }, (_, idx) => ({
        ts_iso: new Date(1_780_000_000_000 + idx * 60_000).toISOString(),
        mode: "paper" as const,
        equity_usd: 5_250 + idx * 0.1,
        realized_pnl_usd: idx * 0.1,
        unrealized_pnl_usd: 0,
      }));
      appendCoinbaseEquitySnapshotsBatch(1, manySnaps);
      const retained = getCoinbaseEquitySnapshots(1);
      assert.ok(retained.length <= 720, `Expected <= 720 snapshots, got ${retained.length}`);
    } finally {
      setPersistPathForTest(null);
      resetInMemoryDbForTest();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test("CoinbaseUserBot executes paper cycle cleanly and halts on unknown exchange position/order during LIVE startup reconciliation", async () => {
    resetInMemoryDbForTest();
    initDb();
    coinbaseBotManager.resetForTest();

    const nowSec = Math.floor(Date.UTC(2026, 6, 10, 12, 0, 0) / 1000);
    const makeCalmCandles = (count: number, stepSec: number, basePx: number) =>
      Array.from({ length: count }, (_, i) => ({
        ts: nowSec - (count - i) * stepSec,
        open: basePx,
        high: basePx + basePx * 0.001,
        low: basePx - basePx * 0.001,
        close: basePx,
        volume: 150,
      }));

    let remoteUnknownPositions: any[] = [];
    const mockClient: Partial<CoinbaseClient> = {
      resolveCfmNanoPerpProducts: async () => ({ ...DEFAULT_CFM_PRODUCT_SPECS }),
      getPublicProductBook: async (pid: string) => ({
        productId: pid,
        bestBid: pid.startsWith("BIP") ? 70_000 : pid.startsWith("ETP") ? 2_000 : 100,
        bestAsk: pid.startsWith("BIP") ? 70_005 : pid.startsWith("ETP") ? 2_000.5 : 100.02,
        midPrice: pid.startsWith("BIP") ? 70_002.5 : pid.startsWith("ETP") ? 2_000.25 : 100.01,
        spreadBps: 1.5,
        obi: 0.1,
        bidDepthTop5Contracts: 50,
        askDepthTop5Contracts: 45,
        timestampIso: new Date().toISOString(),
      }),
      fetchPaginatedProductCandles: async ({ productId, granularity }) => ({
        candles: makeCalmCandles(
          granularity === "ONE_HOUR" ? 260 : 120,
          granularity === "ONE_HOUR" ? 3600 : 900,
          productId.startsWith("BIP") ? 70_000 : productId.startsWith("ETP") ? 2_000 : 100
        ),
        duplicatesRemoved: 0,
        anomaliesDropped: 0,
        missingBarsCount: 0,
        maxGapSec: 0,
      }),
      getCurrentFundingRate: async (pid: string) => ({
        productId: pid,
        hourlyFundingRate: 0.00001,
        fundingSource: "assumed_conservative" as const,
      }),
      verifyKeyPermissionsForLive: async () => ({
        ok: true,
        permissions: { canView: true, canTrade: true, canTransfer: false, portfolioUuid: "p1", portfolioType: "DEFAULT" },
      }),
      getCfmPositions: async () => remoteUnknownPositions,
      listRecentOrders: async () => [],
    };

    const bot = coinbaseBotManager.replaceBotForTest(1, {
      clientFactory: () => mockClient as CoinbaseClient,
      wsFactory: () => new QuietWsMock(),
      pollIntervalMs: 60_000,
      batchFlushIntervalMs: 60_000,
    });

    // 1. Paper start & clean shutdown without API keys
    const paperStart = await bot.start();
    assert.equal(paperStart.ok, true);
    assert.equal(bot.getStatus().running, true);
    assert.equal(bot.getStatus().mode, "paper");
    assert.equal(getCoinbaseOpenPositions(1, "paper").length, 0);
    bot.stop("Test stop");
    assert.equal(bot.getStatus().running, false);
    assert.ok(getCoinbaseEquitySnapshots(1).length >= 1, "Batched equity snapshot flushed on stop");

    // 2. Live startup reconciliation halts immediately when exchange has an unknown open position!
    saveCoinbaseConfig(1, {
      mode: "live",
      cdp_key_name: cdp.keyName,
      cdp_private_key_pem: cdp.privateKeyPem,
      cdp_permissions_verified: true,
      cdp_can_transfer_blocked: false,
      paper_accumulated_sec: 10 * 86_400, // 10 days >= 7 required
      min_paper_days_before_live: 7,
      live_activated_at: new Date().toISOString(),
    });
    remoteUnknownPositions = [
      {
        productId: "BIP-20DEC30-CDE",
        side: "LONG",
        contracts: 3,
        avgEntryPrice: 68_500,
        currentPrice: 70_000,
        unrealizedPnlUsd: 45,
      },
    ];

    const liveStart = await bot.start();
    assert.equal(liveStart.ok, false);
    assert.match(liveStart.error || "", /Reconciliaci[oó]n bloqueada/i);
    assert.equal(bot.getStatus().reconciliationHalted, true);
    assert.equal(bot.getStatus().running, false);
    // Initial 7-day live ramp scales capital to 25%!
    assert.equal(bot.getStatus().effectiveLiveSizeMultiplier, 0.25);

    coinbaseBotManager.resetForTest();
  });

  await t.test("coinbaseRoutes enforces write-only credentials, blocks can_transfer=true, and requires password + double written confirmation for LIVE", async () => {
    resetInMemoryDbForTest();
    initDb();
    const trader = createUser("trader@kalshi.local", "StrongPass#2026", "user", "lifetime");

    let mockCanTransfer = false;
    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => trader as User,
        requireAdmin: () => {
          throw new Error("not_admin");
        },
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
        clientFactoryForVerify: () =>
          ({
            verifyKeyPermissionsForLive: async () => ({
              ok: !mockCanTransfer,
              error: mockCanTransfer ? "can_transfer=true bloqueado" : undefined,
              permissions: {
                canView: true,
                canTrade: true,
                canTransfer: mockCanTransfer,
                portfolioUuid: "u1",
                portfolioType: "DEFAULT",
              },
            }),
          }) as unknown as CoinbaseClient,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;

    try {
      // 1. Overview returns $7,000 default budget and unified dual-context validation summary ("NO VALIDADO" empirical OOS)
      const ovRes = await fetch(`${url}/api/portfolio/overview`);
      const ovJson: any = await ovRes.json();
      assert.equal(ovRes.status, 200);
      assert.equal(ovJson.overview.budget.totalCapitalUsd, 7_000);
      assert.equal(ovJson.validation_badges.S1, "EN PAPER · SIN VALIDAR");
      assert.equal(ovJson.validation_summary?.S1?.empiricalOosLabel, "NO VALIDADO");
      assert.equal(ovJson.validation_summary?.S1?.accountLiveValidated, false);
      assert.ok(ovJson.cfm_margin_feasibility, "cfm_margin_feasibility debe estar presente en overview");
      assert.ok(ovJson.cdp_permissions, "cdp_permissions debe estar presente en overview");

      // 2. Rejects credentials when `can_transfer === true`
      mockCanTransfer = true;
      const badCredRes = await fetch(`${url}/api/coinbase/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyName: cdp.keyName, privateKeyPem: cdp.privateKeyPem }),
      });
      assert.equal(badCredRes.status, 400);

      // 3. Saves valid credentials write-only (NEVER echoes `keyName` or `privateKeyPem`!)
      mockCanTransfer = false;
      const okCredRes = await fetch(`${url}/api/coinbase/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyName: cdp.keyName, privateKeyPem: cdp.privateKeyPem }),
      });
      const okCredText = await okCredRes.text();
      assert.equal(okCredRes.status, 200);
      assert.ok(!okCredText.includes("BEGIN EC PRIVATE KEY"));
      assert.ok(!okCredText.includes(cdp.keyName));

      // 4. Switching to LIVE fails with wrong password, missing written phrase, missing "NO VALIDADO" phrase, or < 7 paper days!
      const badPassRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "WrongPassword",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
          unvalidatedConfirmationText: UNVALIDATED_OOS_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(badPassRes.status, 401);

      const missingUnvalPhraseRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "StrongPass#2026",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(missingUnvalPhraseRes.status, 400);

      const insufficientPaperDaysRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "StrongPass#2026",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
          unvalidatedConfirmationText: UNVALIDATED_OOS_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(insufficientPaperDaysRes.status, 400);
      const insuffJson: any = await insufficientPaperDaysRes.json();
      assert.match(insuffJson.error || "", /PAPER/);

      // Grant 8 completed paper days -> now LIVE switch succeeds with full re-auth + double confirmation!
      saveCoinbaseConfig(trader.id, { paper_accumulated_sec: 8 * 86_400 });
      const liveOkRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "StrongPass#2026",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
          unvalidatedConfirmationText: UNVALIDATED_OOS_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(liveOkRes.status, 200);
      const liveOkJson: any = await liveOkRes.json();
      assert.equal(liveOkJson.coinbase_config.mode, "live");
    } finally {
      coinbaseBotManager.resetForTest();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  await t.test("coinbaseRoutes syncs Capital Total from real Coinbase USD balance in LIVE, enforces cap <= real balance, and keeps PAPER/manual fallback", async () => {
    resetInMemoryDbForTest();
    initDb();
    const trader = createUser("balance-trader@kalshi.local", "StrongPass#2026", "user", "lifetime");

    let mockRealAvailableUsd = 162.45;
    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => trader as User,
        requireAdmin: () => {
          throw new Error("not_admin");
        },
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
        clientFactoryForVerify: () =>
          ({
            verifyKeyPermissionsForLive: async () => ({
              ok: true,
              permissions: {
                canView: true,
                canTrade: true,
                canTransfer: false,
                portfolioUuid: "port-principal",
                portfolioType: "DEFAULT",
              },
            }),
            getRealUsdBalanceSummary: async () => ({
              accountsAvailableUsd: mockRealAvailableUsd,
              accountsHoldUsd: 25,
              cfmAvailableMarginUsd: mockRealAvailableUsd,
              cfmTotalUsdBalance: mockRealAvailableUsd + 25,
              effectiveAvailableUsd: mockRealAvailableUsd,
              portfolioUuid: "port-principal",
              portfolioType: "DEFAULT",
              matchedAccountCount: 1,
              source: "accounts_available" as const,
              fetchedAtIso: new Date().toISOString(),
            }),
          }) as unknown as CoinbaseClient,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;

    try {
      // 1. Without CDP credentials: field is manual and accepts $50 (not blocked at $100!)
      const noKeyOv: any = await (await fetch(`${url}/api/portfolio/overview`)).json();
      assert.equal(noKeyOv.coinbase_balance.configured, false);
      assert.equal(noKeyOv.capital_governance.source, "manual_virtual");

      const manualFiftyRes = await fetch(`${url}/api/portfolio/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totalCapitalUsd: 50 }),
      });
      assert.equal(manualFiftyRes.status, 200);
      const manualFiftyJson: any = await manualFiftyRes.json();
      assert.equal(manualFiftyJson.budget.totalCapitalUsd, 50);

      // Reset Paper virtual capital to $7,000 before connecting CDP key
      await fetch(`${url}/api/portfolio/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totalCapitalUsd: 7_000 }),
      });

      // 2. Save CDP key: overview in PAPER shows real Coinbase balance ($162.45) while Paper capital stays manual ($7,000)
      const saveCredRes = await fetch(`${url}/api/coinbase/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyName: cdp.keyName, privateKeyPem: cdp.privateKeyPem }),
      });
      assert.equal(saveCredRes.status, 200);
      const saveCredJson: any = await saveCredRes.json();
      assert.equal(saveCredJson.coinbase_balance.availableUsd, 162.45);

      const paperWithKeyOv: any = await (await fetch(`${url}/api/portfolio/overview`)).json();
      assert.equal(paperWithKeyOv.coinbase_balance.configured, true);
      assert.equal(paperWithKeyOv.coinbase_balance.availableUsd, 162.45);
      assert.equal(paperWithKeyOv.overview.budget.totalCapitalUsd, 7_000);

      // 3. Switch to LIVE -> Capital Total auto-fills to $162.45 from real Coinbase balance!
      saveCoinbaseConfig(trader.id, { paper_accumulated_sec: 8 * 86_400 });
      const liveSwitchRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "StrongPass#2026",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
          unvalidatedConfirmationText: UNVALIDATED_OOS_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(liveSwitchRes.status, 200);

      const liveOv: any = await (await fetch(`${url}/api/portfolio/overview`)).json();
      assert.equal(liveOv.overview.budget.totalCapitalUsd, 162.45);
      assert.equal(liveOv.capital_governance.source, "coinbase_live_synced");

      // 4. Attempting to set $7,000 or $200 (> $162.45) in LIVE MUST be rejected!
      const overCapRes = await fetch(`${url}/api/portfolio/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totalCapitalUsd: 200 }),
      });
      assert.equal(overCapRes.status, 400);
      const overCapJson: any = await overCapRes.json();
      assert.match(overCapJson.error || "", /Saldo real insuficiente/i);

      // 5. Setting a lower manual cap ($50 <= $162.45) succeeds!
      const lowerCapRes = await fetch(`${url}/api/portfolio/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totalCapitalUsd: 50 }),
      });
      assert.equal(lowerCapRes.status, 200);
      const lowerCapJson: any = await lowerCapRes.json();
      assert.equal(lowerCapJson.budget.totalCapitalUsd, 50);

      // 6. If real balance drops to $35 below the $50 cap, overview clamps active capital to $35 and warns!
      mockRealAvailableUsd = 35;
      const droppedOv: any = await (await fetch(`${url}/api/portfolio/overview?refresh_balance=1`)).json();
      assert.equal(droppedOv.overview.budget.totalCapitalUsd, 35);
      assert.match(droppedOv.capital_governance.warning || "", /\$35\.00/);

      // 7. Switching back to PAPER restores Paper virtual capital ($7,000) cleanly!
      const backPaperRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "paper" }),
      });
      assert.equal(backPaperRes.status, 200);
      const restoredPaperOv: any = await (await fetch(`${url}/api/portfolio/overview`)).json();
      assert.equal(restoredPaperOv.overview.budget.totalCapitalUsd, 7_000);
    } finally {
      coinbaseBotManager.resetForTest();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  await t.test("POST /api/portfolio/config and POST /api/portfolio/kill-switch clear daily kill switch and return updated overview", async () => {
    resetInMemoryDbForTest();
    initDb();
    coinbaseBotManager.resetForTest();
    const trader = createUser("killswitch-trader@kalshi.local", "StrongPass#2026", "user", "lifetime");

    const { portfolioRiskSupervisor } = await import("./portfolioRiskSupervisor.js");
    // Ensure a fresh bot instance exists and evaluate a small -$50 budget daily kill switch trip
    const bot = coinbaseBotManager.getBot(trader.id);
    portfolioRiskSupervisor.updateBudgetConfig(trader.id, { totalCapitalUsd: 50, dailyLossLimitPct: 0.03 });
    const preTrip = portfolioRiskSupervisor.evaluatePortfolio(trader.id, {
      ...bot.buildLiveSupervisorTelemetry(),
      kalshiTodayPnlUsd: -6.08,
      kalshiWeekPnlUsd: -6.08,
    });
    assert.equal(preTrip.dailyKillSwitchActive, true);

    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => trader as User,
        requireAdmin: () => {
          throw new Error("not_admin");
        },
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;

    try {
      // 1. Widening budget via POST /api/portfolio/config returns unblocked overview
      const cfgRes = await fetch(`${url}/api/portfolio/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          totalCapitalUsd: 7_000,
          dailyLossLimitPct: 0.04,
          maxDirectionalExposurePct: 0.5,
        }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgJson: any = await cfgRes.json();
      assert.equal(cfgJson.overview.dailyKillSwitchActive, false);
      assert.equal(cfgJson.overview.budget.dailyLossLimitPct, 0.04);
      assert.equal(cfgJson.overview.budget.maxDirectionalExposurePct, 0.5);

      // 2. Trip at current budget (-$280 limit) then clear via POST /api/portfolio/kill-switch { action: "resume_all" }
      const trippedAgain = portfolioRiskSupervisor.evaluatePortfolio(trader.id, {
        ...bot.buildLiveSupervisorTelemetry(),
        s1TodayPnlUsd: -300,
        s1WeekPnlUsd: -300,
      });
      assert.equal(trippedAgain.dailyKillSwitchActive, true);

      const resumeRes = await fetch(`${url}/api/portfolio/kill-switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume_all" }),
      });
      assert.equal(resumeRes.status, 200);
      const resumeJson: any = await resumeRes.json();
      assert.equal(resumeJson.overview.dailyKillSwitchActive, false);
      assert.equal(resumeJson.overview.entriesBlockedAllSystems, false);
    } finally {
      coinbaseBotManager.resetForTest();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  await t.test("POST /api/coinbase/mode -> paper then /api/coinbase/start succeeds without LIVE 7-day guard and unifies paper days across paper/live", async () => {
    resetInMemoryDbForTest();
    initDb();
    coinbaseBotManager.resetForTest();
    const trader = createUser("paper-start-fix@kalshi.local", "StrongPass#2026", "user", "lifetime");
    const cdpLocal = makeEphemeralCdpKey();

    // Simulate the production bug scenario:
    // - 3.9 days running accumulated (paper_accumulated_sec)
    // - 16.23 calendar days since paper_started_at (would have been 20.13 in old paper vs 3.9 in old live!)
    const runningSec = Math.round(3.9 * 86_400);
    const startedAtIso = new Date(Date.now() - 16.23 * 86_400 * 1000).toISOString();
    saveCoinbaseConfig(trader.id, {
      mode: "live",
      cdp_key_name: cdpLocal.keyName,
      cdp_private_key_pem: cdpLocal.privateKeyPem,
      cdp_permissions_verified: true,
      cdp_can_transfer_blocked: false,
      paper_started_at: startedAtIso,
      paper_accumulated_sec: runningSec,
      min_paper_days_before_live: 7,
    });

    const mockClient: any = {
      verifyKeyPermissionsForLive: async () => ({
        ok: true,
        permissions: { canView: true, canTrade: true, canTransfer: false },
      }),
      getRealUsdBalanceSummary: async () => ({
        configured: true,
        availableUsd: 243.78,
        source: "cfm_margin",
        cfmAvailableMarginUsd: 243.78,
        canView: true,
        canTrade: true,
        canTransfer: false,
      }),
      resolveCfmNanoPerpProducts: async () => ({ ...DEFAULT_CFM_PRODUCT_SPECS }),
      getCandles: async () => [],
      getL2BookSummary: async () => ({
        midPrice: 0,
        bestBid: 0,
        bestAsk: 0,
        spreadBps: 0,
        bidDepthUsd: 0,
        askDepthUsd: 0,
      }),
      listOpenPositions: async () => [],
      listOpenOrders: async () => [],
    };

    coinbaseBotManager.replaceBotForTest(trader.id, {
      clientFactory: () => mockClient as CoinbaseClient,
      wsFactory: () => new QuietWsMock(),
      pollIntervalMs: 60_000,
      batchFlushIntervalMs: 60_000,
    });

    const app = express();
    app.use(express.json());
    app.use(
      createCoinbaseRouter({
        getCurrentUser: () => trader as User,
        requireAdmin: () => {
          throw new Error("not_admin");
        },
        clientIp: () => "127.0.0.1",
        empiricalSummaryOverride: null,
        clientFactoryForVerify: () => mockClient as CoinbaseClient,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;

    try {
      // 1. Paper days calculation must NOT jump between live and paper and must NOT double-count (16.23, not 20.13 vs 3.9)
      const liveCfgView = getCoinbaseConfigForClient(trader.id);
      const liveHelper = computeCoinbasePaperProgress(getCoinbaseConfig(trader.id));
      assert.equal(liveCfgView.mode, "live");
      assert.equal(liveCfgView.paper_days_completed, liveHelper.paper_days_completed);
      assert.ok(liveCfgView.paper_days_completed >= 16.2 && liveCfgView.paper_days_completed <= 16.3);
      assert.equal(liveCfgView.paper_days_running, 3.9);

      // 2. Switch to PAPER (even with 0 days accumulated!) and verify POST /api/coinbase/start returns 200 without LIVE guard
      saveCoinbaseConfig(trader.id, {
        paper_started_at: new Date().toISOString(),
        paper_accumulated_sec: 0,
      });

      const modePaperRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "paper" }),
      });
      assert.equal(modePaperRes.status, 200);
      const modePaperJson: any = await modePaperRes.json();
      assert.equal(modePaperJson.mode, "paper");
      assert.equal(modePaperJson.coinbase_config.mode, "paper");
      assert.equal(modePaperJson.status.mode, "paper");

      const startPaperRes = await fetch(`${url}/api/coinbase/start`, { method: "POST" });
      assert.equal(startPaperRes.status, 200);
      const startPaperJson: any = await startPaperRes.json();
      assert.equal(startPaperJson.ok, true);
      assert.equal(startPaperJson.mode, "paper");
      assert.equal(startPaperJson.status.running, true);

      // Stop before testing LIVE switch guard
      await fetch(`${url}/api/coinbase/stop`, { method: "POST" });

      // 3. Attempting to switch to LIVE with < 7 days returns 400 with real backend mode and exact overview paper days count
      saveCoinbaseConfig(trader.id, {
        paper_started_at: new Date(Date.now() - 2.5 * 86_400 * 1000).toISOString(),
        paper_accumulated_sec: Math.round(1.2 * 86_400),
      });
      const ovRes = await fetch(`${url}/api/portfolio/overview`);
      assert.equal(ovRes.status, 200);
      const ovJson: any = await ovRes.json();
      const expectedDays = ovJson.coinbase_config.paper_days_completed;
      assert.equal(expectedDays, ovJson.coinbase_status.paperDaysCompleted);
      assert.ok(expectedDays >= 2.49 && expectedDays <= 2.51);

      const failLiveRes = await fetch(`${url}/api/coinbase/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "live",
          password: "StrongPass#2026",
          confirmationText: LIVE_CONFIRMATION_PHRASE,
          unvalidatedConfirmationText: UNVALIDATED_OOS_CONFIRMATION_PHRASE,
        }),
      });
      assert.equal(failLiveRes.status, 400);
      const failLiveJson: any = await failLiveRes.json();
      assert.equal(failLiveJson.mode, "paper");
      assert.equal(failLiveJson.coinbase_config.mode, "paper");
      assert.equal(failLiveJson.paper_days_completed, expectedDays);
      assert.equal(failLiveJson.status.paperDaysCompleted, expectedDays);
      assert.ok(String(failLiveJson.error || "").includes(`actual: ${expectedDays} días`));

      // 4. Even if DB is in LIVE with < 7 days, POST /api/coinbase/start 400 returns real mode="live" and the exact same paper_days_completed as overview
      saveCoinbaseConfig(trader.id, { mode: "live" });
      const ovLiveRes = await fetch(`${url}/api/portfolio/overview`);
      const ovLiveJson: any = await ovLiveRes.json();
      assert.equal(ovLiveJson.coinbase_config.paper_days_completed, expectedDays);

      const startLiveFailRes = await fetch(`${url}/api/coinbase/start`, { method: "POST" });
      assert.equal(startLiveFailRes.status, 400);
      const startLiveFailJson: any = await startLiveFailRes.json();
      assert.equal(startLiveFailJson.mode, "live");
      assert.equal(startLiveFailJson.coinbase_config.mode, "live");
      assert.equal(startLiveFailJson.paper_days_completed, expectedDays);
      assert.ok(String(startLiveFailJson.error || "").includes(`actual: ${expectedDays} días`));
    } finally {
      coinbaseBotManager.resetForTest();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

