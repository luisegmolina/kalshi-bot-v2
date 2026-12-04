import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ENDGAME_ELITE_SERIES,
  analyzeMarket,
  evaluateEndgameBlockHarvest,
  evaluateSingleSourceAndMacroGuard,
  evaluateSpotVsBookBasisGuard,
  isEndgameEliteSeries,
} from "./marketAnalyzer.js";
import {
  evaluateGlobalSlCircuitBreaker,
  evaluateProfitProtectionGuard,
  evaluateStrikeShieldDecision,
  matchRecentMakerAttempt,
  type RecentMakerAttemptRecord,
} from "./botEngine.js";
import { blendLocalMlIntoConsensus, isLocalMlModelPhaseCompatible } from "./localMlModel.js";
import { DEFAULT_CONFIG } from "./database.js";

test("Mitigation #1: Endgame 1:30 strictly excludes Yahoo Forex (repro #11372 KXAUDUSD15M -$50.03) and single-source crypto", () => {
  for (const fx of ["KXAUDUSD15M", "KXEURUSD15M", "KXGBPUSD15M", "KXUSDCAD15M", "KXUSDJPY15M"]) {
    assert.equal(isEndgameEliteSeries(fx), false, `${fx} must be excluded from Endgame whitelist`);
    assert.equal(ENDGAME_ELITE_SERIES.has(fx), false);
  }
  assert.equal(isEndgameEliteSeries("KXBTC15M"), true);
  assert.equal(isEndgameEliteSeries("KXETH15M"), true);

  // Exact reproduction of #11372 KXAUDUSD15M (81s left, +5.2x fake ATR, Ask 94c) -> BLOCKED!
  const audUsdBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXAUDUSD15M",
    strictGoldenRules: true,
    price: 0.6535,
    targetPrice: 0.6518,
    yesIsAbove: true,
    minutesLeft: 81 / 60,
    atrPct: 0.05,
    atrScale: 0.45,
    chg3mPct: 0.04,
    yesAsk: 94,
    noAsk: 8,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.97,
    prevCandleClose: 0.6533,
  });
  assert.equal(audUsdBlocked.side, null);
  assert.match(audUsdBlocked.reason, /bloqueado en KXAUDUSD15M/i);

  // Single-source crypto BTC/ETH (spotSourcesCount=1) -> BLOCKED from Endgame!
  const btcSingleSourceBlocked = evaluateEndgameBlockHarvest({
    seriesTicker: "KXBTC15M",
    strictGoldenRules: true,
    spotSourcesCount: 1,
    price: 95_400,
    targetPrice: 95_000,
    yesIsAbove: true,
    minutesLeft: 1.4,
    atrPct: 0.1,
    chg3mPct: 0.1,
    yesAsk: 91,
    noAsk: 11,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.96,
    prevCandleClose: 95_360,
  });
  assert.equal(btcSingleSourceBlocked.side, null);
  assert.match(btcSingleSourceBlocked.reason, /multi-fuente BRTI/i);

  // Multi-source BTC (spotSourcesCount=3) -> ALLOWED!
  const btcMultiAllowed = evaluateEndgameBlockHarvest({
    seriesTicker: "KXBTC15M",
    strictGoldenRules: true,
    spotSourcesCount: 3,
    price: 95_400,
    targetPrice: 95_000,
    yesIsAbove: true,
    minutesLeft: 1.4,
    atrPct: 0.1,
    chg3mPct: 0.1,
    yesAsk: 91,
    noAsk: 11,
    spreadYes: 2,
    spreadNo: 2,
    maxSpread: 4,
    fairProbYes: 0.96,
    prevCandleClose: 95_360,
  });
  assert.equal(btcMultiAllowed.side, "yes");
  assert.equal(btcMultiAllowed.ask, 91);
});

test("Mitigation #2: Stop Loss Target Shield refuses to hold past SL+5c collapse, absurd basis (>12x ATR), [Ref Spot] single-source, or <0.65x ATR razor-thin leads", () => {
  const nowMs = Date.now();

  // 1) Repro #11253 KXBRENT15M: entry 61c, SL 15c, fake contango +76.34x ATR while bid hits 44c (-17c) -> SL FIRES immediately!
  const brentContango = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 61, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBRENT15M-26DEC011245-45",
      spotPrice: 68.0,
      targetPrice: 72.5,
      yesIsAbove: true,
      atrPct: 0.08,
      atrScale: 0.85,
      sourceCount: 1,
      updatedMs: nowMs,
    },
    minutesLeft: 7.0,
    currentBid: 44,
    ticker: "KXBRENT15M-26DEC011245-45",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(brentContango.overrideTrigger, "SL");
  assert.equal(brentContango.shielded, false);

  // 2) Repro #11548 KXNEAR15M: single-source [Ref Spot] claiming +1.2x ATR while bid hits 45c (-15c SL) -> SL FIRES!
  const nearSingleSource = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 60, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXNEAR15M-26DEC011515-15",
      spotPrice: 3.27,
      targetPrice: 3.285,
      yesIsAbove: true,
      atrPct: 0.35,
      atrScale: 1.0,
      sourceCount: 1,
      updatedMs: nowMs,
    },
    minutesLeft: 8.5,
    currentBid: 45,
    ticker: "KXNEAR15M-26DEC011515-15",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(nearSingleSource.overrideTrigger, "SL");
  assert.equal(nearSingleSource.shielded, false);

  // 3) Repro #11324 KXSOL15M: multi-source razor-thin +0.13x ATR lead while bid hits 52c (-16c on 15c SL) -> SL FIRES (prevents -44c blowout)!
  const solRazorThin = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 68, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXSOL15M-26DEC011330-30",
      spotPrice: 139.96,
      targetPrice: 140.0,
      yesIsAbove: true,
      atrPct: 0.22,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 4.0,
    currentBid: 52,
    ticker: "KXSOL15M-26DEC011330-30",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(solRazorThin.overrideTrigger, "SL");
  assert.equal(solRazorThin.shielded, false);

  // 4) Hard book-collapse ceiling (SL + 5c): even with genuine +1.5x ATR multi-source lead, if Kalshi bid crashes -20c (on 15c SL) -> SL FIRES!
  const hardCeiling = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 60, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26DEC011515-15",
      spotPrice: 94_850,
      targetPrice: 95_000,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 6.0,
    currentBid: 40, // -20c <= -(15 + 5)
    ticker: "KXBTC15M-26DEC011515-15",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(hardCeiling.overrideTrigger, "SL");
  assert.equal(hardCeiling.shielded, false);

  // 5) Genuine healthy multi-source cushion (+1.5x ATR) with mild SL touch (-15c, not >= SL+5c) -> still shielded against 1-tick book flicker!
  const genuineShield = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 60, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26DEC011515-15",
      spotPrice: 94_850,
      targetPrice: 95_000,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 6.0,
    currentBid: 45, // exactly -15c (within 5c buffer of genuine multi-source lead)
    ticker: "KXBTC15M-26DEC011515-15",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(genuineShield.overrideTrigger, null);
  assert.equal(genuineShield.shielded, true);
});

test("Mitigation #3: Blocks single-source [Ref Spot] >+18c EV mirages, single-source <52c underdogs, and Macro INDECISO <52c trend entries", () => {
  // Repro #11548 KXNEAR15M: [Ref Spot] 1 source claiming +31.2c EV @ 60c -> BLOCKED
  const nearMirage = evaluateSingleSourceAndMacroGuard({
    category: "crypto",
    shortLabel: "NEAR",
    sourcesCount: 1,
    edgeCents: 31.2,
    askCents: 60,
    macroBias: "no",
  });
  assert.equal(nearMirage.allowed, false);
  assert.equal(nearMirage.code, "single_source_ev_mirage");

  // Repro #11485/#11308 KXNEAR15M: [Ref Spot] 1 source underdog @ 46c/51c -> BLOCKED
  const nearUnderdog = evaluateSingleSourceAndMacroGuard({
    category: "crypto",
    shortLabel: "NEAR",
    sourcesCount: 1,
    edgeCents: 12.0,
    askCents: 51,
    macroBias: "no",
  });
  assert.equal(nearUnderdog.allowed, false);
  assert.equal(nearUnderdog.code, "single_source_underdog");

  // Repro #11317 KX5YRRATE15M @ 49c & #11256 KXXRP15M @ 41c with Macro INDECISO -> BLOCKED
  const macroIndeciso = evaluateSingleSourceAndMacroGuard({
    category: "rates",
    shortLabel: "5YR",
    sourcesCount: 1,
    edgeCents: 10.5,
    askCents: 49,
    macroBias: "wait",
    isReversion: false,
  });
  assert.equal(macroIndeciso.allowed, false);
  assert.equal(macroIndeciso.code, "macro_indeciso_underdog");

  // Valid multi-source BTC favorite @ 58c with +11c EV and aligned Macro -> ALLOWED
  const btcValid = evaluateSingleSourceAndMacroGuard({
    category: "crypto",
    shortLabel: "BTC",
    sourcesCount: 3,
    edgeCents: 11.0,
    askCents: 58,
    macroBias: "yes",
  });
  assert.equal(btcValid.allowed, true);
  assert.equal(btcValid.code, "ok");

  // Explicit RSI/BB reversion @ 44c during Macro INDECISO -> ALLOWED (mean reversion intentionally buys dips)
  const reversionValid = evaluateSingleSourceAndMacroGuard({
    category: "crypto",
    shortLabel: "BTC",
    sourcesCount: 3,
    edgeCents: 10.0,
    askCents: 44,
    macroBias: "wait",
    isReversion: true,
  });
  assert.equal(reversionValid.allowed, true);
});

test("Mitigation #4: Late-filled expired Maker entry is matched and adopted as bot-managed instead of manual position (#11549->#11550)", () => {
  const attempts = new Map<string, RecentMakerAttemptRecord>();
  const t0 = 1_700_000_000_000;
  attempts.set("KX5YRRATE15M-26DEC011515-15", {
    ticker: "KX5YRRATE15M-26DEC011515-15",
    side: "yes",
    entry_cents: 46,
    tp_cents: 17,
    sl_cents: 15,
    tsMs: t0,
  });

  // Wrong side must NOT match
  assert.equal(matchRecentMakerAttempt(attempts, "KX5YRRATE15M-26DEC011515-15", "no", t0 + 1_000), null);
  assert.equal(attempts.size, 1);

  // Matching ticker + side within 25s adopts the bot's TP/SL and consumes the entry
  const matched = matchRecentMakerAttempt(attempts, "KX5YRRATE15M-26DEC011515-15", "yes", t0 + 1_200);
  assert.ok(matched);
  assert.equal(matched!.tp_cents, 17);
  assert.equal(matched!.sl_cents, 15);
  assert.equal(attempts.size, 0);

  // Expired record (>25s) returns null and cleans up
  attempts.set("KX5YRRATE15M-EXPIRED", {
    ticker: "KX5YRRATE15M-EXPIRED",
    side: "yes",
    entry_cents: 46,
    tp_cents: 17,
    sl_cents: 15,
    tsMs: t0,
  });
  assert.equal(matchRecentMakerAttempt(attempts, "KX5YRRATE15M-EXPIRED", "yes", t0 + 30_000), null);
  assert.equal(attempts.size, 0);
});

test("Mitigation #5: evaluateSpotVsBookBasisGuard blocks futures/rates contango offsets (repro #11679 BRENT +70x ATR @ 63c) while allowing genuine BTC leads", () => {
  // Repro #11679 KXBRENT15M: Yahoo futures feed $68.00 vs Kalshi Strike $72.50 (+70x ATR in favor of NO) while Kalshi Ask is only 63c -> BLOCKED!
  const brentOffset = evaluateSpotVsBookBasisGuard({
    category: "commodities",
    shortLabel: "BRENT",
    side: "no",
    price: 68.0,
    targetPrice: 72.5,
    yesIsAbove: true,
    atrPct: 0.09,
    atrScale: 0.85,
    askCents: 63,
  });
  assert.equal(brentOffset.allowed, false);
  assert.equal(brentOffset.code, "basis_contango_offset");
  assert.ok(brentOffset.cushionAtr > 3.5);

  // Rates offset (KX10YRRATE +7x ATR @ 51c) -> BLOCKED!
  const ratesOffset = evaluateSpotVsBookBasisGuard({
    category: "rates",
    shortLabel: "10YR",
    side: "yes",
    price: 4.35,
    targetPrice: 4.31,
    yesIsAbove: true,
    atrPct: 0.12,
    atrScale: 0.6,
    askCents: 51,
  });
  assert.equal(ratesOffset.allowed, false);
  assert.equal(ratesOffset.code, "basis_contango_offset");

  // Genuine BTC +1.5x ATR lead @ 62c -> ALLOWED!
  const btcGenuine = evaluateSpotVsBookBasisGuard({
    category: "crypto",
    shortLabel: "BTC",
    side: "yes",
    price: 95_142,
    targetPrice: 95_000,
    yesIsAbove: true,
    atrPct: 0.1,
    atrScale: 1.0,
    askCents: 62,
  });
  assert.equal(btcGenuine.allowed, true);
  assert.equal(btcGenuine.code, "ok");

  // Endgame bypasses non-Endgame basis guard
  const endgameBypass = evaluateSpotVsBookBasisGuard({
    category: "commodities",
    shortLabel: "BRENT",
    side: "no",
    price: 68.0,
    targetPrice: 72.5,
    yesIsAbove: true,
    atrPct: 0.09,
    atrScale: 0.85,
    askCents: 63,
    isEndgame: true,
  });
  assert.equal(endgameBypass.allowed, true);
});

test("Mitigation #6: Tightened Strike Shield fires immediately on basis-prone SL breach (#1786 WTI) and SL+2c collapse while shielding exact-SL multi-source BTC flicker", () => {
  const nowMs = Date.now();

  // Repro #1786 KXWTI15M: entry 51c, SL 15c, Yahoo spot claims +0.71x ATR while real Kalshi bid hits 36c (-15c) -> SL MUST FIRE!
  const wtiBasisSl = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 51, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXWTI15M-26DEC012015-15",
      spotPrice: 68.12,
      targetPrice: 68.05,
      yesIsAbove: true,
      atrPct: 0.14,
      atrScale: 0.85,
      sourceCount: 2,
      updatedMs: nowMs,
    },
    minutesLeft: 3.5,
    currentBid: 36,
    ticker: "KXWTI15M-26DEC012015-15",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(wtiBasisSl.overrideTrigger, "SL");
  assert.equal(wtiBasisSl.shielded, false);

  // Absurd basis cushion (>4x ATR on bot TP/SL while bid hits exact SL -15c) -> SL MUST FIRE!
  const btcAbsurdBasis = evaluateStrikeShieldDecision({
    pos: { side: "no", external: false, entry_cents: 60, sl_cents: 15 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "target_break", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26DEC012030-30",
      spotPrice: 94_500, // +5.26x ATR in favor while book hit -15c SL
      targetPrice: 95_000,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 6.0,
    currentBid: 45,
    ticker: "KXBTC15M-26DEC012030-30",
    slCents: 15,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(btcAbsurdBasis.overrideTrigger, "SL");
  assert.equal(btcAbsurdBasis.shielded, false);
});

test("Mitigation #7: evaluateGlobalSlCircuitBreaker triggers 5m pause after 2 SLs in 10m and 15m pause after 3 SLs in 20m", () => {
  const t0 = 1_764_620_000;

  // 1 SL -> no global pause
  const oneSl = evaluateGlobalSlCircuitBreaker([t0 - 30], t0);
  assert.equal(oneSl.cooldownSec, 0);
  assert.equal(oneSl.recent10m, 1);

  // 2 SLs within 10m -> 300s (5m) global pause
  const twoSl = evaluateGlobalSlCircuitBreaker([t0 - 180, t0 - 20], t0);
  assert.equal(twoSl.cooldownSec, 300);
  assert.equal(twoSl.recent10m, 2);

  // 3 SLs within 20m (repro #1799 DOGE -> #1801 INX -> #1802 BRENT in 2m) -> 900s (15m) pause
  const threeSl = evaluateGlobalSlCircuitBreaker([t0 - 120, t0 - 60, t0 - 5], t0);
  assert.equal(threeSl.cooldownSec, 900);
  assert.equal(threeSl.recent20m, 3);

  // Old SLs (>20m ago) are pruned and do not trigger cooldown
  const oldPruned = evaluateGlobalSlCircuitBreaker([t0 - 1500, t0 - 1300, t0 - 10], t0);
  assert.equal(oldPruned.cooldownSec, 0);
  assert.equal(oldPruned.prunedTimestamps.length, 1);
});

test("Mitigation #8: Hardened smart_15m_automaton Fase 1 blocks opening noise (13.5m), underdogs (46c), and terminal gamma (4.3m WTI)", async () => {
  const startTs = Math.floor(Date.now() / 1000) - 65 * 60;
  const trendingUp = Array.from({ length: 65 }, (_, i) => {
    const p = 6000 + i * 0.4;
    return {
      time: startTs + i * 60,
      open: Number((p - 0.1).toFixed(2)),
      high: Number((p + 0.3).toFixed(2)),
      low: Number((p - 0.3).toFixed(2)),
      close: Number(p.toFixed(2)),
      volume: 1000,
    };
  });
  const cfg = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    strategy_mode: "smart_15m_automaton",
    min_edge_cents: 4,
    max_spread_cents: 6,
    min_atr_pct: 0.01,
    min_price_cents: 25,
    max_price_cents: 75,
  };

  // Opening noise at 13.5m left (was previously allowed up to 13.8m) -> BLOCKED!
  const earlyNoise = await analyzeMarket({
    candles_override: trendingUp,
    spot_override: 6026.5,
    ticker: "KXINX15M-26DEC012045-45",
    series_ticker: "KXINX15M",
    target_price: 6024.0,
    yes_is_above: true,
    minutes_left: 13.5,
    yes_ask: 56,
    yes_bid: 54,
    no_ask: 46,
    no_bid: 44,
    balance_usd: 100,
    remaining_daily_usd: 50,
    skip_ai: true,
    cfg,
  });
  assert.equal(earlyNoise.decision, "wait", `13.5m opening noise must wait (got ${earlyNoise.decision}: ${earlyNoise.reason})`);

  // Repro #1800 KXINX15M Fase 1 underdog @ 46c -> BLOCKED!
  const underdogFase1 = await analyzeMarket({
    candles_override: trendingUp,
    spot_override: 6026.5,
    ticker: "KXINX15M-26DEC012045-45",
    series_ticker: "KXINX15M",
    target_price: 6027.0,
    yes_is_above: true,
    minutes_left: 11.2,
    yes_ask: 46,
    yes_bid: 44,
    no_ask: 56,
    no_bid: 54,
    balance_usd: 100,
    remaining_daily_usd: 50,
    skip_ai: true,
    cfg,
  });
  assert.equal(underdogFase1.decision, "wait", `Fase 1 must not buy 46c underdog (got ${underdogFase1.decision}: ${underdogFase1.reason})`);

  // Repro #1786 KXWTI15M at 4.3m remaining -> blocked by 4.5m non-major terminal gamma guard!
  const wtiGamma = await analyzeMarket({
    candles_override: trendingUp,
    spot_override: 6026.5,
    ticker: "KXWTI15M-26DEC012015-15",
    series_ticker: "KXWTI15M",
    target_price: 6025.0,
    yes_is_above: true,
    minutes_left: 4.3,
    yes_ask: 54,
    yes_bid: 52,
    no_ask: 48,
    no_bid: 46,
    balance_usd: 100,
    remaining_daily_usd: 50,
    skip_ai: true,
    cfg,
  });
  assert.equal(wtiGamma.decision, "wait", `WTI at 4.3m left must be blocked by 4.5m gamma guard (got ${wtiGamma.decision}: ${wtiGamma.reason})`);
});

test("UI/HUD: Fixed top bar renders always-visible real-time active profile indicator synced by pollLive", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "templates", "index.html"), "utf-8");
  const appPro = fs.readFileSync(path.join(process.cwd(), "public", "app-pro.js"), "utf-8");
  const appLive = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf-8");

  // Sticky top header includes the real-time active profile button & elements
  const headerStart = html.indexOf('id="stickyTelemetryHud"');
  const headerEnd = html.indexOf("</header>", headerStart);
  assert.ok(headerStart > 0 && headerEnd > headerStart, "stickyTelemetryHud header must exist");
  const headerHtml = html.slice(headerStart, headerEnd);
  assert.ok(headerHtml.includes('id="hdrActiveProfileBtn"'), "Top bar must contain #hdrActiveProfileBtn");
  assert.ok(headerHtml.includes('id="hdrActiveProfileName"'), "Top bar must contain #hdrActiveProfileName");
  assert.ok(headerHtml.includes('id="hdrActiveProfileModeTag"'), "Top bar must contain #hdrActiveProfileModeTag");
  assert.ok(headerHtml.includes('id="hdrActiveProfileDot"'), "Top bar must contain #hdrActiveProfileDot");

  // Client HUD renderer exists and is invoked on every live polling tick
  assert.ok(appPro.includes("function renderActiveProfileHud("), "app-pro.js must define renderActiveProfileHud");
  assert.ok(appPro.includes("function inferClientPresetKey("), "app-pro.js must define inferClientPresetKey");
  assert.ok(appLive.includes("renderActiveProfileHud("), "app-live.js must invoke renderActiveProfileHud in live updates");
});

test("Asymmetry Fix #1 (repro #2077/#2059): Bot-managed SL NEVER holds on negative Strike cushion (-0.03x/-0.17x ATR) and caps positive-lead drift at SL+3c", () => {
  const nowMs = Date.now();

  // Exact repro of #2077 (KXBTC15M 8x YES @ 65c, sl=14c -> bid hits 51c while Spot is -0.03x ATR below Strike)
  const negCushion003 = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 65, sl_cents: 14 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "hold_settlement", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26DEC031715-15",
      spotPrice: 91_297,
      targetPrice: 91_300,
      yesIsAbove: true,
      atrPct: 0.11,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 9.8,
    currentBid: 51, // exactly -14c configured SL
    ticker: "KXBTC15M-26DEC031715-15",
    slCents: 14,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(negCushion003.overrideTrigger, "SL", "Negative cushion must fire SL immediately at -14c");
  assert.equal(negCushion003.shielded, false);

  // Even with a genuine positive multi-source lead (+1.5x ATR), collapsing SL+3c (48c = -17c on 14c SL) fires SL!
  const posLeadSlPlus3 = evaluateStrikeShieldDecision({
    pos: { side: "yes", external: false, entry_cents: 65, sl_cents: 14 },
    trigger: "SL",
    cfg: { manual_pos_sl_mode: "hold_settlement", strike_shield_enabled: 1 },
    spotCtx: {
      ticker: "KXBTC15M-26DEC031715-15",
      spotPrice: 91_450,
      targetPrice: 91_300,
      yesIsAbove: true,
      atrPct: 0.1,
      atrScale: 1.0,
      sourceCount: 3,
      updatedMs: nowMs,
    },
    minutesLeft: 9.5,
    currentBid: 48, // -17c === -(14 + 3)
    ticker: "KXBTC15M-26DEC031715-15",
    slCents: 14,
    requireVerifiedTargetLoss: true,
    nowMs,
  });
  assert.equal(posLeadSlPlus3.overrideTrigger, "SL", "Book collapse to SL+3c must override Strike Shield");
  assert.equal(posLeadSlPlus3.shielded, false);
});

test("Asymmetry Fix #2 (repro #2073/#2061): Winner BE/TRAIL guard prevents 1-tick Taker chops while Spot dominates Strike and Maker TP rests", () => {
  const t0 = 1_765_000_000_000;

  // Repro #2073 (7x NO @ 67c, Maker TP resting @ 82c): 1-tick pullback to 76c (+9c) while Spot leads +0.75x ATR -> HOLD tick 1
  const tick1 = evaluateProfitProtectionGuard({
    trigger: "TRAIL",
    isExternal: false,
    isEndgame: false,
    isRunner100c: false,
    hasRestingTpOrder: true,
    entryCents: 67,
    currentBid: 76,
    entryIsMaker: false,
    minutesLeft: 6.5,
    hasFreshSpot: true,
    cushionAtr: 0.75,
    prevPullbackTicks: 0,
    firstPullbackMs: 0,
    nowMs: t0,
  });
  assert.equal(tick1.hold, true, "First tick of TRAIL pullback with strong Strike lead must not cancel Maker TP");
  assert.equal(tick1.nextTicks, 1);

  // Sustained pullback >= 4.0s later (tick 2) -> ALLOW exit to protect profits
  const tick2 = evaluateProfitProtectionGuard({
    trigger: "TRAIL",
    isExternal: false,
    isEndgame: false,
    isRunner100c: false,
    hasRestingTpOrder: true,
    entryCents: 67,
    currentBid: 76,
    entryIsMaker: false,
    minutesLeft: 6.4,
    hasFreshSpot: true,
    cushionAtr: 0.70,
    prevPullbackTicks: tick1.nextTicks,
    firstPullbackMs: tick1.nextFirstMs,
    nowMs: t0 + 4_200,
  });
  assert.equal(tick2.hold, false, "Sustained >= 4s TRAIL pullback must execute to lock gains");

  // Repro #2061 (6x YES @ 66c): BE at 72c (+6c -> +2.8c net) while Spot dominates +1.10x ATR -> HOLD for Maker TP!
  const beStrongWinner = evaluateProfitProtectionGuard({
    trigger: "BE",
    isExternal: false,
    isEndgame: false,
    isRunner100c: false,
    hasRestingTpOrder: true,
    entryCents: 66,
    currentBid: 72,
    entryIsMaker: false,
    minutesLeft: 7.0,
    hasFreshSpot: true,
    cushionAtr: 1.1,
    nowMs: t0,
  });
  assert.equal(beStrongWinner.hold, true, "Strong Strike winner (+1.10x ATR) must not panic-sell Taker BE for +2.8c net");

  // When Spot loses momentum (cushionAtr = +0.15x ATR), BE fires immediately with zero delay
  const beWeakLead = evaluateProfitProtectionGuard({
    trigger: "BE",
    isExternal: false,
    isEndgame: false,
    isRunner100c: false,
    hasRestingTpOrder: true,
    entryCents: 66,
    currentBid: 72,
    entryIsMaker: false,
    minutesLeft: 7.0,
    hasFreshSpot: true,
    cushionAtr: 0.15,
    nowMs: t0,
  });
  assert.equal(beWeakLead.hold, false, "Weak Strike lead (+0.15x ATR) must fire BE immediately");
});

test("Asymmetry Fix #3 (repro #2075): Late-only Local ML model NEVER inflates early/mid-round consensus probabilities", () => {
  const lateModel = {
    kind: "logistic_v1" as const,
    notes: "L2 Logistic; late, una ronda por muestra, holdout Chicago por día (84 rondas)",
    means: [0.1, 0.72, 0.52, 2.0, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0],
    stds: [1.0, 0.35, 0.2, 1.5, 0.4, 0.4, 0.1, 0.1, 0.05, 0.4, 0.2, 0.3, 0.3, 0.5],
  };

  assert.equal(isLocalMlModelPhaseCompatible(lateModel, 12.0), false, "Late-only ML must be incompatible at 12.0m left");
  assert.equal(isLocalMlModelPhaseCompatible(lateModel, 5.5), false, "Late-only ML must be incompatible at 5.5m left");
  assert.equal(isLocalMlModelPhaseCompatible(lateModel, 1.2), true, "Late-only ML remains compatible at 1.2m left");

  // Early round (12.0m left): out-of-distribution mlProbYes=0.8596 must NOT inflate base ensemble 0.7020!
  const earlyRes = blendLocalMlIntoConsensus({
    baseFairProbYes: 0.702,
    baseEnsemble: 0.702,
    mlProbYes: 0.8596,
    mlEnabled: true,
    blendWeight: 0.2,
    model: lateModel,
    minutesLeft: 12.0,
  });
  assert.equal(earlyRes.blendApplied, false);
  assert.equal(earlyRes.blendedFairProbYes, 0.702);
  assert.equal(earlyRes.blendedEnsemble, 0.702);

  // Late round (1.2m left): valid in-distribution blend still works normally
  const lateRes = blendLocalMlIntoConsensus({
    baseFairProbYes: 0.70,
    baseEnsemble: 0.70,
    mlProbYes: 0.80,
    mlEnabled: true,
    blendWeight: 0.2,
    model: lateModel,
    minutesLeft: 1.2,
  });
  assert.equal(lateRes.blendApplied, true);
  assert.equal(lateRes.blendedFairProbYes, 0.72);
});


