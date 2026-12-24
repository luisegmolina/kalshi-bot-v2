import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  planStagedIlliquidExit,
  resolveHarvestExitPricing,
} from "./sprint2Engines.js";
import {
  evaluateQuantDecisionIntelligence,
  formatPlattQdiTraceLog,
  type QdiCandle,
} from "./quantDecisionIntelligence.js";
import {
  buildTelemetryAiFeedbackMarkdown,
  computeTelemetryStats,
  filterTelemetryRecords,
  shouldTagDemoNoiseInLive,
  type TelemetryEventRecord,
} from "./telemetryRecorder.js";
import {
  DEFAULT_COINBASE_USER_CONFIG,
  DEFAULT_CONFIG,
  getAllTelemetryEvents,
  getMemoryDiagnostics,
  getTelemetryStats,
  logEvent,
  pruneDatabaseCaches,
  recordTelemetryEvent,
  resetInMemoryDbForTest,
  saveConfig,
} from "./database.js";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";

const ROOT = process.cwd();

function makeCalmCandles(base = 100000, count = 20, stepPct = 0.0005): QdiCandle[] {
  const out: QdiCandle[] = [];
  let px = base;
  for (let i = 0; i < count; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    const open = px;
    const close = open * (1 + dir * stepPct);
    const high = Math.max(open, close) * (1 + stepPct * 0.4);
    const low = Math.min(open, close) * (1 - stepPct * 0.4);
    out.push({ open, high, low, close, volume: 100 });
    px = close;
  }
  return out;
}

test("V2.189.0 #1A: SL spike/vacuum protection prevents catastrophic -38¢ (#31719) and -23¢ (#31762) first-tick sweeps", () => {
  // Reproduces #31719: entry 57¢, SL -18¢ -> slTriggerPriceCents = 39¢; sudden thin-book drop straight to 22¢ (17¢ below SL trigger!)
  const hold1 = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 4,
    targetBidCents: 22, // even if caller passed gapped bid, slTriggerPriceCents anchors target to 39¢
    currentBidCents: 22,
    l2BidDepthContracts: 3,
    spreadCents: 8,
    retryAttempt: 0,
    minutesLeft: 5.5,
    slTriggerPriceCents: 39,
  });
  assert.equal(hold1.action, "hold");
  assert.match(hold1.reasonEs, /Protección anti-spike SL/i);
  assert.ok(hold1.backoffMs >= 1500);

  // Attempt 1 still confirms before dumping into a 17¢ vacuum
  const hold2 = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 4,
    targetBidCents: 39,
    currentBidCents: 22,
    l2BidDepthContracts: 5,
    spreadCents: 5,
    retryAttempt: 1,
    minutesLeft: 5.4,
    slTriggerPriceCents: 39,
  });
  assert.equal(hold2.action, "hold");
  assert.match(hold2.reasonEs, /confirmación 2\/2/i);

  // Attempt 2 (sustained drop confirmed): fires with tightly capped slip (<=1¢, or 0¢ on thin book) — NEVER compounds -5¢..-6¢ slip!
  const confirmedFireLiquid = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 4,
    targetBidCents: 39,
    currentBidCents: 22,
    l2BidDepthContracts: 20,
    spreadCents: 3,
    retryAttempt: 2,
    minutesLeft: 5.3,
    slTriggerPriceCents: 39,
  });
  assert.equal(confirmedFireLiquid.action, "fire");
  assert.ok(confirmedFireLiquid.effectiveSlipCents <= 1, `expected slip <= 1c, got ${confirmedFireLiquid.effectiveSlipCents}`);
  assert.ok(confirmedFireLiquid.limitPriceCents >= 21);

  // Reproduces #31762: entry 56¢, SL -15¢ -> slTriggerPriceCents = 41¢; sudden drop to 33¢ (8¢ below SL trigger)
  const hold31762 = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 4,
    targetBidCents: 41,
    currentBidCents: 33,
    l2BidDepthContracts: 10,
    spreadCents: 4,
    retryAttempt: 0,
    minutesLeft: 3.2,
    slTriggerPriceCents: 41,
  });
  assert.equal(hold31762.action, "hold");
  assert.match(hold31762.reasonEs, /Protección anti-spike SL/i);

  // Inside final 1.0m (urgent settlement window): never holds, fires immediately with bounded emergency slip
  const urgentFire = planStagedIlliquidExit({
    enabled: true,
    trigger: "SL",
    contracts: 4,
    targetBidCents: 39,
    currentBidCents: 22,
    l2BidDepthContracts: 10,
    spreadCents: 4,
    retryAttempt: 0,
    minutesLeft: 0.8,
    slTriggerPriceCents: 39,
  });
  assert.equal(urgentFire.action, "fire");
  assert.ok(urgentFire.effectiveSlipCents <= 1);
});

test("V2.189.0 #1B: QDI blocks high-IV (>2.0x) C_REDUCE traps on 60¢–66¢ entries and evening sessions (e.g. 19:52 CST 2.89x)", () => {
  const calm = makeCalmCandles(100000, 20, 0.0005);
  const eveningCstMs = Date.parse("2026-12-24T01:52:45Z"); // 19:52:45 CST (evening session)
  const usAfternoonMs = Date.parse("2026-12-23T23:50:32Z"); // 17:50:32 CST (Wait: 17:50 CT = evening; let's also test 14:30 CT)
  const usAfternoonRealMs = Date.parse("2026-12-23T20:30:00Z"); // 14:30 CST (us_afternoon)

  // 1) Reproduces 19:52:45 CST KXBTC15M rapid SL: 65¢ entry with IV/RV > 2.5x in evening -> HARD REJECTED
  const eveningHighIv = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100250,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 63,
    yesAsk: 65,
    fairSideProb: 0.77,
    edgeCents: 10.5,
    minEdgeCents: 7,
    candles: calm,
    obiImbalance: 0.1,
    nowMs: eveningCstMs,
  });
  assert.equal(eveningHighIv.applied, true);
  assert.equal(eveningHighIv.allowed, false);
  assert.equal(eveningHighIv.tier, "REJECT");
  assert.ok((eveningHighIv.ivRv.ivRvRatio ?? 0) > 2.0);
  assert.match(eveningHighIv.reasonEs, /sobreprecio extremo de IV/i);

  // 2) Expensive 64¢ entry in US Afternoon with IV/RV > 2.0x and moderate edge/neutral flow -> HARD REJECTED
  const afternoonTrap = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100220,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 62,
    yesAsk: 64,
    fairSideProb: 0.75,
    edgeCents: 9.8,
    minEdgeCents: 7,
    candles: calm,
    obiImbalance: 0.05,
    nowMs: usAfternoonRealMs,
  });
  assert.equal(afternoonTrap.allowed, false);
  assert.equal(afternoonTrap.tier, "REJECT");
  assert.ok((afternoonTrap.ivRv.ivRvRatio ?? 0) > 2.0);
  assert.match(afternoonTrap.reasonEs, /sobreprecio extremo|C_REDUCE en entrada alta/i);

  // 3) 17:50 CST (evening window) also rejects high IV/RV > 2.0x cleanly
  const lateAfternoonTrap = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100220,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8,
    yesBid: 60,
    yesAsk: 62,
    fairSideProb: 0.74,
    edgeCents: 10.5,
    minEdgeCents: 7,
    candles: calm,
    obiImbalance: 0.1,
    nowMs: usAfternoonMs,
  });
  assert.equal(lateAfternoonTrap.allowed, false);
  assert.equal(lateAfternoonTrap.tier, "REJECT");
});

test("V2.189.0 #2: HARVEST refreshes fresh L2 bid on every retry, keeps obj >= bid (never obj=92¢ vs bid=95¢), and reports real L2 depth", () => {
  // Reproduces 18:24:12 KXBTC15M-26DEC231930-30 where prevTarget was 92¢ and live L2 bid moved up to 95¢ with 24ct depth
  const attempt0 = resolveHarvestExitPricing({
    currentBidCents: 92, // stale quote cache
    liveL2BidCents: 95, // fresh L2 orderbook bid
    l2BidDepthContracts: 24,
    prevTargetBidCents: 92,
    isRunner100c: false,
    retryAttempt: 0,
  });
  assert.equal(attempt0.shouldSend, true);
  assert.equal(attempt0.effectiveBidCents, 95);
  assert.equal(attempt0.targetBidCents, 95, "obj must update upward so obj >= bid (never 92¢ < 95¢)");
  assert.equal(attempt0.l2BidDepthContracts, 24, "L2 depth must never be N/D when fresh L2 returned levels");
  assert.equal(attempt0.effectiveSlipCents, 0);
  assert.equal(attempt0.limitPriceCents, 95);

  // Retry 1 allows 1¢ protective slip above 90¢ floor so HARVEST fills cleanly instead of repeating 0/3 at slip=0¢ forever
  const attempt1 = resolveHarvestExitPricing({
    currentBidCents: 95,
    liveL2BidCents: 95,
    l2BidDepthContracts: 18,
    prevTargetBidCents: 95,
    isRunner100c: false,
    retryAttempt: 1,
  });
  assert.equal(attempt1.shouldSend, true);
  assert.equal(attempt1.effectiveSlipCents, 1);
  assert.equal(attempt1.limitPriceCents, 94);
  assert.ok(attempt1.limitPriceCents >= 90);

  // If fresh L2 bid dropped below 90¢ floor (mid-round) or L2 depth is 0ct, defer without firing a doomed 0-fill order
  const deferredFloor = resolveHarvestExitPricing({
    currentBidCents: 93,
    liveL2BidCents: 88,
    l2BidDepthContracts: 12,
    prevTargetBidCents: 93,
    isRunner100c: false,
    retryAttempt: 1,
  });
  assert.equal(deferredFloor.shouldSend, false);
  assert.match(deferredFloor.reasonEs, /piso 90¢/);

  const deferredEmptyL2 = resolveHarvestExitPricing({
    currentBidCents: 95,
    liveL2BidCents: 95,
    l2BidDepthContracts: 0,
    prevTargetBidCents: 95,
    isRunner100c: false,
    retryAttempt: 0,
  });
  assert.equal(deferredEmptyL2.shouldSend, false);
  assert.match(deferredEmptyL2.reasonEs, /L2=0ct/);
});

test("V2.189.0 #3: formatPlattQdiTraceLog outputs concise [PLATT]/[QDI] line with p_raw, p_usada, edge_final, and exact gate/adjustment reason", () => {
  const calm = makeCalmCandles(100000, 20, 0.0005);
  const qdiBlocked = evaluateQuantDecisionIntelligence({
    side: "no",
    spotPrice: 99900,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8,
    noBid: 60,
    noAsk: 62,
    fairSideProb: 0.70,
    edgeCents: 6.2,
    minEdgeCents: 7,
    candles: calm,
    nowMs: Date.parse("2026-12-23T15:30:00Z"),
  });
  assert.equal(qdiBlocked.allowed, false);

  const blockLine = formatPlattQdiTraceLog({
    ticker: "KXBTC15M-26DEC231945-45",
    side: "no",
    pRaw: 0.735,
    pUsed: 0.70,
    plattLive: true,
    edgeFinalCents: 6.2,
    qdi: qdiBlocked,
    gateReasonCode: "qdi_edge_gate",
  });
  assert.match(blockLine, /^\[PLATT\]\/\[QDI\] BLOQ KXBTC15M-26DEC231945-45 \(NO\)/);
  assert.match(blockLine, /p_raw=73\.5%/);
  assert.match(blockLine, /p_usada=70\.0% \(Platt:LIVE\)/);
  assert.match(blockLine, /edge_final=\+6\.2¢/);
  assert.match(blockLine, /motivo=qdi_edge_gate/);

  const qdiOk = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100100,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 67,
    yesAsk: 69,
    fairSideProb: 0.79,
    edgeCents: 8.8,
    minEdgeCents: 7,
    candles: calm,
    obiImbalance: 0.3,
    nowMs: Date.parse("2026-12-23T15:30:00Z"),
  });
  assert.equal(qdiOk.allowed, true);

  const okLine = formatPlattQdiTraceLog({
    ticker: "KXBTC15M-26DEC231945-45",
    side: "yes",
    pRaw: 0.79,
    pUsed: 0.79,
    plattLive: false,
    edgeFinalCents: 8.8,
    qdi: qdiOk,
  });
  assert.match(okLine, /^\[PLATT\]\/\[QDI\] OK KXBTC15M-26DEC231945-45 \(YES\)/);
  assert.match(okLine, /p_raw=79\.0% · p_usada=79\.0% \(Platt:OFF\)/);
  assert.match(okLine, /edge_final=\+8\.8¢/);
  assert.match(okLine, /ajuste=tier=/);
});

test("V2.189.0 #4: Caja Negra Forense cleanly isolates [DEMO] noise from LIVE counters/timeline and pruneDatabaseCaches bounds RSS buffers", () => {
  resetInMemoryDbForTest();
  saveConfig({ mode: "live", sprint2_silence_demo_503_in_live: 1 }, 1);

  // 1) shouldTagDemoNoiseInLive catches 503, 429, degraded_fallback, and transient network failures in LIVE
  assert.equal(shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: 503 }), true);
  assert.equal(shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: 429 }), true);
  assert.equal(shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: null, ok: false }), true);
  assert.equal(shouldTagDemoNoiseInLive({ isDemoMode: true, mainBotMode: "live", silenceEnabled: true, statusCode: 400, degradedFallback: true }), true);
  assert.equal(shouldTagDemoNoiseInLive({ isDemoMode: false, mainBotMode: "live", silenceEnabled: true, statusCode: 503 }), false);

  // 2) [DEMO] WARN logs in LIVE must NOT mirror into LIVE telemetry warnings/errors
  logEvent("WARN", "[DEMO] Pasarela Kalshi 503 transitoria tras 2 reintentos; respaldado por caché L2/WS", 1);
  assert.equal(getTelemetryStats().warnings, 0);
  assert.equal(getTelemetryStats().errors, 0);

  // 3) Default ALL view and LIVE forensic timeline exclude demo_noise while DEMO_NOISE filter retains access
  const records: TelemetryEventRecord[] = [
    {
      id: 31261,
      created_at: "2026-12-23T18:34:23.000Z",
      source: "kalshi_api",
      level: "INFO",
      user_id: 1,
      user_email: "admin@test",
      action: "[DEMO] KALSHI GET /markets",
      target: "demo",
      ok: true,
      status_code: 503,
      latency_ms: 90,
      summary: "[demo_noise] [DEMO] HTTP 503 silenciado en LIVE (90ms)",
      context: { mode: "demo", demo_noise: true },
    },
    {
      id: 31262,
      created_at: "2026-12-23T18:35:00.000Z",
      source: "bot_engine",
      level: "ACTION",
      user_id: 1,
      user_email: "admin@test",
      action: "BOT_TRADE",
      target: "KXBTC15M-26DEC231900-00",
      ok: true,
      status_code: null,
      latency_ms: 45,
      summary: "[LIVE] COMPRA REAL 3x YES",
      context: { mode: "live", demo_noise: false },
    },
  ];
  const stats = computeTelemetryStats(records);
  assert.equal(stats.errors, 0);
  assert.equal(stats.warnings, 0);
  assert.equal(stats.demo_noise, 1);

  assert.deepEqual(filterTelemetryRecords(records, { level: "ALL" }).map((r) => r.id), [31262]);
  assert.deepEqual(filterTelemetryRecords(records, { level: "DEMO_NOISE" }).map((r) => r.id), [31261]);

  const md = buildTelemetryAiFeedbackMarkdown({
    appVersion: "2.189.0",
    focusMode: "full_panorama",
    allRecords: records,
  });
  assert.ok(!md.markdown.includes("#31261"), "LIVE forensic timeline must omit silenced DEMO noise");
  assert.ok(md.markdown.includes("COMPRA REAL 3x YES"));

  // 4) Aggressive pruneDatabaseCaches drops demo_noise and trims telemetryList <= 400
  for (let i = 0; i < 460; i++) {
    recordTelemetryEvent({
      source: "kalshi_api",
      level: "INFO",
      user_id: 1,
      action: i % 3 === 0 ? "[DEMO] KALSHI GET /markets" : "KALSHI GET /markets",
      target: "KXBTC15M",
      ok: true,
      summary: `ev-${i}`,
      context: { mode: i % 3 === 0 ? "demo" : "live", demo_noise: i % 3 === 0 },
    });
  }
  assert.ok(getAllTelemetryEvents().length > 400);
  const pruned = pruneDatabaseCaches(true);
  assert.ok(pruned > 0);
  assert.ok(getAllTelemetryEvents().length <= 400);
  assert.equal(getTelemetryStats().demo_noise, 0, "aggressive prune must evict demo_noise records first");
  assert.ok(getMemoryDiagnostics().collections.telemetry_events <= 400);

  // 5) /admin teleStatErrors no longer appends 'demo:N' into the LIVE error counter
  const serverSrc = fs.readFileSync(path.join(ROOT, "server.ts"), "utf8");
  assert.ok(
    !serverSrc.includes('· demo:" + st.demo_noise'),
    "LIVE error counter teleStatErrors must not mix demo_noise count into LIVE errors"
  );
  resetInMemoryDbForTest();
});

test("V2.189.0: Version sync and strict safety invariants (Kalshi lot size & Coinbase PAPER untouched)", () => {
  const versionTxt = fs.readFileSync(path.join(ROOT, "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const cfgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "public/kalshi-config-ganadora-btc-eth-24x7.json"), "utf8"));
  assert.equal(versionTxt, "2.191.0");
  assert.equal(pkg.version, "2.191.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.191.0");
  assert.equal(cfgJson.app_version, "2.191.0");

  // Strict safety invariants untouched
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.stopped_by_user, false);
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.cdp_permissions_verified, false);
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.cdp_can_transfer_blocked, false);
  assert.equal(DEFAULT_CONFIG.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
});
