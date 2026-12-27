import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AddressInfo } from "node:net";

import {
  authenticateUserAsync,
  createUser,
  disableUserTotp,
  enableUserTotp,
  getAdminCredentials,
  getConfig,
  getMemoryDiagnostics,
  getRecentLogs,
  getUserById,
  hashPasswordAsync,
  isSubscriptionActive,
  logEvent,
  needsPasswordRehash,
  PBKDF2_ITERATIONS,
  PBKDF2_LEGACY_ITERATIONS,
  pruneDatabaseCaches,
  recordTrade,
  saveConfig,
  verifyPassword,
  verifyPasswordAsync,
} from "./database.js";
import { app } from "../server.js";
import { botManager } from "./botEngine.js";
import { analyzeMarket, fetchCompositeUsdSpot } from "./marketAnalyzer.js";
import { MicrostructureMarkoutTracker } from "./sprint2Engines.js";
import { computeTotpCode, generateTotpSecret } from "./totp.js";

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  const m = raw.match(/kalshi_session=[^;]+/);
  return m ? m[0] : "";
}

async function loginAs(baseUrl: string, email: string, password: string, totpCode?: string): Promise<string> {
  const form = new URLSearchParams({ email, password });
  if (totpCode) form.set("totp_code", totpCode);
  const res = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    redirect: "manual",
  });
  const cookie = extractSessionCookie(res);
  assert.ok(cookie, `Expected session cookie for ${email}, got status ${res.status}`);
  return cookie;
}

test("PBKDF2 600k async hashing preserves legacy 120k hashes and upgrades transparently on login", async () => {
  const pw = "StrongPass!2026";
  const newHash = await hashPasswordAsync(pw);
  assert.ok(newHash.startsWith(`pbkdf2$${PBKDF2_ITERATIONS}$`), `Expected 600k prefix, got ${newHash.slice(0, 24)}`);
  assert.equal(needsPasswordRehash(newHash), false);
  assert.equal(await verifyPasswordAsync(pw, newHash), true);
  assert.equal(await verifyPasswordAsync("WrongPass!2026", newHash), false);
  assert.equal(verifyPassword(pw, newHash), true);

  // Legacy 3-part 120,000-iteration hash format must still verify and flag rehash
  const salt = crypto.randomBytes(16).toString("hex");
  const legacyDk = crypto.pbkdf2Sync(pw, salt, PBKDF2_LEGACY_ITERATIONS, 32, "sha256").toString("hex");
  const legacyHash = `pbkdf2$${salt}$${legacyDk}`;
  assert.equal(needsPasswordRehash(legacyHash), true);
  assert.equal(verifyPassword(pw, legacyHash), true);
  assert.equal(await verifyPasswordAsync(pw, legacyHash), true);

  // Authenticate a real user whose hash is upgraded cleanly
  const email = `legacy_${Date.now()}@example.com`;
  const created = createUser(email, pw, "user", "pending", 0);
  assert.ok(created);
  const authed = await authenticateUserAsync(email, pw);
  assert.ok(authed);
  const freshUser = getUserById(created!.id);
  assert.ok(freshUser?.password_hash.startsWith(`pbkdf2$${PBKDF2_ITERATIONS}$`));
});

test("RAM pruning bounds logsList, markoutTracker, and botEngine stale maps", () => {
  for (let i = 0; i < 450; i++) {
    logEvent("INFO", `ram-cap-test-a-${i}`, 9901);
    logEvent("INFO", `ram-cap-test-b-${i}`, 9902);
  }
  const beforeMem = getMemoryDiagnostics();
  assert.ok(beforeMem.collections.logs <= 800, `Global logs cap should be <=800, got ${beforeMem.collections.logs}`);

  const prunedDb = pruneDatabaseCaches(true);
  assert.ok(prunedDb > 0);
  const afterMem = getMemoryDiagnostics();
  assert.ok(afterMem.collections.logs <= 300, `Aggressive prune should trim logs <=300, got ${afterMem.collections.logs}`);

  const tracker = new MicrostructureMarkoutTracker(400);
  for (let i = 0; i < 260; i++) {
    tracker.recordFill({
      orderId: `ord-${i}`,
      ticker: "KXBTC15M-TEST",
      side: "yes",
      isMaker: true,
      entryCents: 60,
      contracts: 3,
      filledAtMs: Date.now() - 120_000,
    });
  }
  const dropped = tracker.trimTo(120);
  assert.equal(dropped, 140);

  const bot = botManager.getBot(1);
  bot.lastAnalysis = { decision: "wait", reason: "Modo Copiloto + Endgame 1:30", candles_tail: new Array(60).fill(1) };
  bot.lastMultiScan = [{ ticker: "KXBTC15M-OLD" } as any];
  bot.reloadConfig(getConfig(1));
  assert.equal(bot.lastAnalysis, null);
  assert.equal(bot.lastMultiScan.length, 0);
  assert.equal(getRecentLogs(5, 9901).length >= 0, true);
});

test("Weekend overlay in analyzeMarket reports distinct Weekend label instead of Copilot mode", async () => {
  const cfg = {
    ...getConfig(1),
    strategy_mode: "copilot_endgame",
    copilot_endgame_only: 1,
    _weekend_overlay_active: true,
    _base_strategy_mode: "smart_15m_automaton",
  };
  let targetPrice = 90000;
  try {
    const [spotVal] = await fetchCompositeUsdSpot("BTC", "XBTUSD");
    if (spotVal && Number(spotVal) > 0) targetPrice = Number(spotVal);
  } catch {}
  const res = await analyzeMarket({
    series_ticker: "KXBTC15M",
    ticker: "KXBTC15M-WEEKEND-TEST",
    cfg: cfg as any,
    target_price: targetPrice,
    yes_is_above: true,
    minutes_left: 8.5,
    yes_ask: 55,
    no_ask: 46,
    yes_bid: 53,
    no_bid: 44,
    balance_usd: 200,
    remaining_daily_usd: 100,
    open_position: null,
  });
  assert.equal(res.decision, "wait");
  assert.match(res.reason, /Horario Fin de Semana/i);
  assert.match(res.reason, /smart_15m_automaton/i);
  assert.doesNotMatch(res.reason, /Modo Copiloto \+ Endgame 1:30/i);
});

test("HTTP integration: config reload + Sprint 2 badge, pending user AI/trade block, manual max_daily_loss_usd, Admin 2FA LIVE, and /api/ancla/report", async () => {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const prevAllowLive = process.env.ALLOW_LIVE_TRADING;
  const prevAnclaDir = process.env.ANCLA_FASE2_DATA_DIR;
  const tmpAnclaDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-report-test-"));

  try {
    process.env.ALLOW_LIVE_TRADING = "1";
    process.env.ANCLA_FASE2_DATA_DIR = tmpAnclaDir;
    disableUserTotp(1);
    const { privateKey: testPem } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "demo-key-test",
        demo_private_key_pem: testPem,
        live_api_key_id: "live-key-test",
        live_private_key_pem: testPem,
        strategy_mode: "smart_15m_automaton",
        copilot_endgame_only: 0,
        max_daily_spend_usd: 100,
        max_daily_loss_usd: 15,
        sprint2_calibrator_enabled: 1,
        sprint2_phase_a_maker_enabled: 1,
        sprint2_phase_d_twap_enabled: 1,
        sprint2_markout_logging_enabled: 1,
        sprint2_silence_demo_503_in_live: 1,
        sprint2_strict_price_floor_enabled: 1,
        sprint2_eth_stricter_filter_enabled: 1,
        sprint2_isolate_gemini_exits_enabled: 1,
        sprint2_staged_exit_enabled: 1,
      },
      1
    );

    const { adminUser, adminPass } = getAdminCredentials();
    const adminCookie = await loginAs(baseUrl, adminUser, adminPass);

    // 1. GET / reflects exact 9 ON · 0 OFF Sprint 2 count (no hardcoded 5 ON · 4 OFF)
    const homeRes = await fetch(`${baseUrl}/`, { headers: { Cookie: adminCookie } });
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /id="sprint2FlagsCountBadge"[^>]*>9 ON · 0 OFF<\/span>/);

    // 2. Saving /config reloads in-memory bot state without restart
    const adminBot = botManager.getBot(1);
    adminBot.lastAnalysis = { decision: "wait", reason: "Modo Copiloto + Endgame 1:30: stale" };
    const cfgSaveRes = await fetch(`${baseUrl}/config`, {
      method: "POST",
      headers: {
        Cookie: adminCookie,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        ...getConfig(1),
        mode: "demo",
        strategy_mode: "smart_15m_automaton",
        copilot_endgame_only: 0,
        weekend_auto_schedule: 0,
      }),
    });
    const cfgSaveBody = await cfgSaveRes.text();
    assert.equal(cfgSaveRes.status, 200, `POST /config failed: ${cfgSaveBody}`);
    assert.equal(adminBot.lastAnalysis, null, "POST /config must clear stale lastAnalysis immediately");

    // 3. /register defaults to plan=pending (FREE_TRIAL_DAYS=0) and blocks trading + Gemini AI quota
    const pendingEmail = `pending_${Date.now()}@example.com`;
    const regForm = new URLSearchParams({ email: pendingEmail, password: "PendingUser123!" });
    const regRes = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: regForm.toString(),
      redirect: "manual",
    });
    assert.equal(regRes.status, 303);
    const pendingCookie = extractSessionCookie(regRes);
    assert.ok(pendingCookie);

    const pendingAiPredict = await fetch(`${baseUrl}/api/ai/predict`, {
      method: "POST",
      headers: { Cookie: pendingCookie, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(pendingAiPredict.status, 402, "Pending user must be blocked from Gemini /api/ai/predict");

    const pendingAiOpt = await fetch(`${baseUrl}/api/ai/optimize-profile`, {
      method: "POST",
      headers: { Cookie: pendingCookie, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(pendingAiOpt.status, 402, "Pending user must be blocked from Gemini /api/ai/optimize-profile");

    const pendingOrder = await fetch(`${baseUrl}/api/manual/order`, {
      method: "POST",
      headers: { Cookie: pendingCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ side: "yes", action: "buy", contracts: 1, limit_cents: 50, order_type: "limit" }),
    });
    assert.equal(pendingOrder.status, 402, "Pending user must be blocked from /api/manual/order");

    // Non-admin must be forbidden from /api/ancla/report
    const pendingAncla = await fetch(`${baseUrl}/api/ancla/report`, {
      headers: { Cookie: pendingCookie },
    });
    assert.equal(pendingAncla.status, 403);

    // Explicitly verify isSubscriptionActive returns false for plan="pending" even with future expiry
    assert.equal(
      isSubscriptionActive({
        id: 9999,
        email: "x@test.com",
        password_hash: "",
        role: "user",
        is_active: 1,
        plan: "pending",
        sub_expires_at: new Date(Date.now() + 86400_000).toISOString(),
        created_at: new Date().toISOString(),
      }),
      false
    );

    // 4. POST /api/manual/order enforces max_daily_loss_usd in addition to max_daily_spend_usd
    recordTrade({
      mode: "demo",
      ticker: "KXBTC15M-LOSS-CHECK",
      side: "YES (SL)",
      contracts: 3,
      price_cents: 20,
      cost_usd: 0.6,
      reason: "SL test",
      order_id: "ord-loss-1",
      status: "STOP_LOSS | PnL $-18.00",
      user_id: 1,
      pnl_usd: -18.0,
    });
    adminBot.lastBalance = 500;
    adminBot.lastBalanceTs = Date.now();
    const manualBlockedRes = await fetch(`${baseUrl}/api/manual/order`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        ticker: "KXBTC15M-LOSS-CHECK",
        side: "yes",
        action: "buy",
        contracts: 1,
        limit_cents: 50,
        order_type: "limit",
      }),
    });
    assert.equal(manualBlockedRes.status, 400);
    const manualBlockedBody = await manualBlockedRes.json();
    assert.match(String(manualBlockedBody.error || ""), /límite de pérdida diaria/i);

    // 5. Admin 2FA required to switch into or operate in LIVE
    const switchNo2fa = await fetch(`${baseUrl}/api/mode/switch`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "live" }),
    });
    assert.equal(switchNo2fa.status, 403);
    const switchNo2faJson = await switchNo2fa.json();
    assert.equal(switchNo2faJson.needs_totp_setup, true);

    const cfgLiveNo2fa = await fetch(`${baseUrl}/config`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ...getConfig(1), mode: "live" }),
    });
    assert.equal(cfgLiveNo2fa.status, 403);

    // Enable Admin 2FA -> switch to LIVE with valid TOTP succeeds -> disabling 2FA while in LIVE is blocked
    const secret = generateTotpSecret();
    enableUserTotp(1, secret);
    const validTotp = computeTotpCode(secret);
    const switchWith2fa = await fetch(`${baseUrl}/api/mode/switch`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "live", totp_code: validTotp }),
    });
    assert.equal(switchWith2fa.status, 200);
    assert.equal(getConfig(1).mode, "live");

    const disableInLive = await fetch(`${baseUrl}/api/security/2fa/disable`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPass }),
    });
    assert.equal(disableInLive.status, 403);

    // Cleanly restore admin back to DEMO and disable test TOTP
    saveConfig({ mode: "demo" }, 1);
    disableUserTotp(1);

    // 6. Read-only GET /api/ancla/report: 404 when missing, 200 with secret redaction when present
    const missingAncla = await fetch(`${baseUrl}/api/ancla/report`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(missingAncla.status, 404);
    const missingJson = await missingAncla.json();
    assert.equal(missingJson.exists, false);

    fs.writeFileSync(
      path.join(tmpAnclaDir, "ancla-fase2-report.json"),
      JSON.stringify({
        phase: "fase2_paper_shadow",
        index_mode: "BRTI_REAL",
        day: 3,
        pnl_usd: 12.45,
        max_dd_pct: 1.8,
        nested: { api_key_id: "should-not-leak", private_key_pem: "SECRET_PEM" },
      }),
      "utf8"
    );
    const okAncla = await fetch(`${baseUrl}/api/ancla/report`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(okAncla.status, 200);
    const okJson = await okAncla.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.exists, true);
    assert.equal(okJson.report.index_mode, "BRTI_REAL");
    assert.equal(okJson.report.pnl_usd, 12.45);
    assert.equal(okJson.report.nested.api_key_id, "[REDACTED]");
    assert.equal(okJson.report.nested.private_key_pem, "[REDACTED]");
  } finally {
    if (prevAllowLive === undefined) delete process.env.ALLOW_LIVE_TRADING;
    else process.env.ALLOW_LIVE_TRADING = prevAllowLive;
    if (prevAnclaDir === undefined) delete process.env.ANCLA_FASE2_DATA_DIR;
    else process.env.ANCLA_FASE2_DATA_DIR = prevAnclaDir;
    fs.rmSync(tmpAnclaDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
