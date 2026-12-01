import test from "node:test";
import assert from "node:assert/strict";
import {
  ENDGAME_ELITE_SERIES,
  evaluateEndgameBlockHarvest,
  evaluateSingleSourceAndMacroGuard,
  isEndgameEliteSeries,
} from "./marketAnalyzer.js";
import {
  evaluateStrikeShieldDecision,
  matchRecentMakerAttempt,
  type RecentMakerAttemptRecord,
} from "./botEngine.js";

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
