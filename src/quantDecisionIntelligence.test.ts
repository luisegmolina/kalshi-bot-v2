import test from "node:test";
import assert from "node:assert/strict";
import {
  computeEwmaRealizedSigma1mPct,
  computeImpliedVsRealizedVolSurface,
  computeSessionAdaptiveProfile,
  computeSpotMicroOrderflow,
  evaluateEvOptimalProfitHarvest,
  evaluateQuantDecisionIntelligence,
  normalInv,
  type QdiCandle,
} from "./quantDecisionIntelligence.js";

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

function makeBullDriveCandles(base = 100000, count = 16): QdiCandle[] {
  const out = makeCalmCandles(base, count - 3, 0.0006);
  let px = out[out.length - 1].close;
  for (let i = 0; i < 3; i++) {
    const open = px;
    const close = open * 1.0008;
    out.push({
      open,
      high: close * 1.00005,
      low: open * 0.99995,
      close,
      volume: 165,
    });
    px = close;
  }
  return out;
}

function makeBullWickTrapCandles(base = 100000, count = 16): QdiCandle[] {
  const out = makeCalmCandles(base, count - 1, 0.0004);
  const open = out[out.length - 1].close;
  // Huge upper rejection wick (75% of range) and negative close
  out.push({
    open,
    high: open * 1.0018,
    low: open * 0.9995,
    close: open * 0.9997,
    volume: 210,
  });
  return out;
}

function makeVolBurstCandles(base = 100000): QdiCandle[] {
  const out = makeCalmCandles(base, 18, 0.0003);
  let px = out[out.length - 1].close;
  // Sudden 6x volatility explosion on final 2 bars
  for (let i = 0; i < 2; i++) {
    const open = px;
    const close = open * (i === 0 ? 0.997 : 0.9965);
    out.push({
      open,
      high: open * 1.001,
      low: close * 0.998,
      close,
      volume: 380,
    });
    px = close;
  }
  return out;
}

test("normalInv matches standard normal quantiles accurately", () => {
  assert.ok(Math.abs(normalInv(0.5)) < 1e-7);
  assert.ok(Math.abs(normalInv(0.841344746) - 1.0) < 1e-4);
  assert.ok(Math.abs(normalInv(0.158655254) + 1.0) < 1e-4);
  assert.ok(Math.abs(normalInv(0.975) - 1.959964) < 1e-4);
  assert.ok(Math.abs(normalInv(0.025) + 1.959964) < 1e-4);
});

test("Layer 1: IV/RV surface distinguishes CALIBRATED_FAVORABLE, ADVERSE_HIGH_IV, and VOL_BURST_SHOCK", () => {
  const calm = makeCalmCandles(100000, 20, 0.0006); // ~0.06% 1m realized sigma
  const rv = computeEwmaRealizedSigma1mPct(calm, 0.1);
  assert.ok(rv.ewmaSigma1mPct > 0.03 && rv.ewmaSigma1mPct < 0.12);
  assert.ok(rv.volBurstRatio >= 0.7 && rv.volBurstRatio <= 1.3);

  // Calibrated favorable: spot +0.10% above strike, 9m left, book at 70c -> implied ~0.064% -> IV/RV ~ 1.0
  const fav = computeImpliedVsRealizedVolSurface({
    spotPrice: 100100,
    targetPrice: 100000,
    yesMidProb: 0.7,
    yesIsAbove: true,
    minutesLeft: 9,
    candles: calm,
  });
  assert.equal(fav.regime, "CALIBRATED_FAVORABLE");
  assert.ok(fav.ivRvRatio !== null && fav.ivRvRatio <= 1.15);

  // Adverse high IV: spot +0.25% above strike, 9m left, yet Kalshi book only at 66c -> MMs pricing huge vol!
  const adv = computeImpliedVsRealizedVolSurface({
    spotPrice: 100250,
    targetPrice: 100000,
    yesMidProb: 0.66,
    yesIsAbove: true,
    minutesLeft: 9,
    candles: calm,
  });
  assert.equal(adv.regime, "ADVERSE_HIGH_IV");
  assert.ok(adv.ivRvRatio !== null && adv.ivRvRatio > 1.3);

  // EWMA Vol burst shock: recent 2 candles 6x wider than prior 18 calm bars
  const burst = computeImpliedVsRealizedVolSurface({
    spotPrice: 100100,
    targetPrice: 100000,
    yesMidProb: 0.68,
    yesIsAbove: true,
    minutesLeft: 8,
    candles: makeVolBurstCandles(100000),
  });
  assert.equal(burst.regime, "VOL_BURST_SHOCK");
  assert.ok(burst.volBurstRatio >= 1.65);
});

test("Layer 2: Spot Micro-Orderflow scores bullish drive positively and flags fading-wick traps", () => {
  const bullFlow = computeSpotMicroOrderflow({
    candles: makeBullDriveCandles(100000),
    side: "yes",
    yesIsAbove: true,
    fairSideProb: 0.75,
    bookMidSideProb: 0.68,
    obiImbalance: 0.35,
  });
  assert.equal(bullFlow.isFadingWickTrap, false);
  assert.equal(bullFlow.alignedWithSide, true);
  assert.ok(bullFlow.flowScore >= 0.45, `expected strong positive flowScore, got ${bullFlow.flowScore}`);
  assert.ok(bullFlow.volumeSurge > 1.3);

  const trapFlow = computeSpotMicroOrderflow({
    candles: makeBullWickTrapCandles(100000),
    side: "yes",
    yesIsAbove: true,
    fairSideProb: 0.72,
    bookMidSideProb: 0.69,
    obiImbalance: -0.2,
  });
  assert.equal(trapFlow.isFadingWickTrap, true);
  assert.equal(trapFlow.alignedWithSide, false);
  assert.ok(trapFlow.flowScore < 0, `expected negative flowScore on wick trap, got ${trapFlow.flowScore}`);
});

test("Layer 3: Session-Adaptive Chicago profile maps all 5 regimes accurately", () => {
  // Wednesday Dec 3, 2025 CST (UTC-6):
  const usMorning = Date.parse("2025-12-03T15:30:00Z"); // 09:30 CT
  const usAfternoon = Date.parse("2025-12-03T20:00:00Z"); // 14:00 CT
  const evening = Date.parse("2025-12-04T01:30:00Z"); // 19:30 CT
  const overnight = Date.parse("2025-12-04T07:30:00Z"); // 01:30 CT
  const weekend = Date.parse("2025-12-06T16:00:00Z"); // Sat 10:00 CT

  const pAm = computeSessionAdaptiveProfile(usMorning);
  assert.equal(pAm.session, "us_morning");
  assert.equal(pAm.sizeMult, 1.15);
  assert.equal(pAm.extraMinEdgeCents, 0);

  const pPm = computeSessionAdaptiveProfile(usAfternoon);
  assert.equal(pPm.session, "us_afternoon");
  assert.equal(pPm.sizeMult, 1.0);

  const pEv = computeSessionAdaptiveProfile(evening);
  assert.equal(pEv.session, "evening");
  assert.equal(pEv.sizeMult, 0.75);
  assert.equal(pEv.extraMinEdgeCents, 1.5);

  const pOn = computeSessionAdaptiveProfile(overnight);
  assert.equal(pOn.session, "overnight");
  assert.equal(pOn.sizeMult, 0.65);
  assert.equal(pOn.extraMinEdgeCents, 2.0);

  const pWk = computeSessionAdaptiveProfile(weekend);
  assert.equal(pWk.session, "weekend");
  assert.equal(pWk.isWeekend, true);
  assert.equal(pWk.sizeMult, 0.7);
});

test("Layer 4: Meta-Labeling boosts A+ US Peak setups, cuts C_REDUCE, rejects toxic overnight traps, and bypasses Endgame", () => {
  const usMorningMs = Date.parse("2025-12-03T15:30:00Z"); // 09:30 CT
  const overnightMs = Date.parse("2025-12-04T07:30:00Z"); // 01:30 CT

  // 1) A+ setup: US Morning + calibrated IV/RV + strong bullish spot orderflow + solid edge
  const aPlus = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100100,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 67,
    yesAsk: 69,
    fairSideProb: 0.79,
    edgeCents: 8.5,
    minEdgeCents: 5,
    candles: makeBullDriveCandles(100000),
    obiImbalance: 0.35,
    nowMs: usMorningMs,
  });
  assert.equal(aPlus.applied, true);
  assert.equal(aPlus.allowed, true);
  assert.equal(aPlus.tier, "A+");
  assert.ok(aPlus.sizeMultiplier >= 1.15 && aPlus.sizeMultiplier <= 1.25);

  // 2) Toxic trap: Overnight + ADVERSE_HIGH_IV + fading wick trap -> REJECT
  const rejected = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100250,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 65,
    yesAsk: 67,
    fairSideProb: 0.76,
    edgeCents: 7.5,
    minEdgeCents: 5,
    candles: makeBullWickTrapCandles(100000),
    obiImbalance: -0.25,
    nowMs: overnightMs,
  });
  assert.equal(rejected.applied, true);
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.tier, "REJECT");
  assert.equal(rejected.sizeMultiplier, 0);

  // 3) Elevated IV/RV in US Afternoon with strong edge -> allowed with C_REDUCE sizing <= 0.75x
  const reduced = evaluateQuantDecisionIntelligence({
    side: "yes",
    spotPrice: 100250,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 9,
    yesBid: 65,
    yesAsk: 67,
    fairSideProb: 0.80,
    edgeCents: 11.5,
    minEdgeCents: 5,
    candles: makeBullDriveCandles(100000),
    obiImbalance: 0.2,
    nowMs: Date.parse("2025-12-03T20:00:00Z"),
  });
  assert.equal(reduced.allowed, true);
  assert.equal(reduced.tier, "C_REDUCE");
  assert.ok(reduced.sizeMultiplier <= 0.75 && reduced.sizeMultiplier >= 0.5);

  // 4) Endgame 1:30 bypasses QDI cleanly without interfering
  const endgameBypass = evaluateQuantDecisionIntelligence({
    isEndgame: true,
    side: "yes",
    spotPrice: 100250,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 1.2,
    yesBid: 90,
    yesAsk: 92,
    fairSideProb: 0.99,
    edgeCents: 6.5,
    minEdgeCents: 5.3,
    candles: makeBullWickTrapCandles(100000),
    nowMs: overnightMs,
  });
  assert.equal(endgameBypass.applied, false);
  assert.equal(endgameBypass.allowed, true);
  assert.equal(endgameBypass.sizeMultiplier, 1.0);
});

test("Layer 5: EV-Optimal Mid-Round Profit Harvest holds 89-91c winners to $1.00 and locks >=95c or severe >=93c/1.75x vol spikes", () => {
  // Case 0: Calm 89c (+29c) winner should HOLD to $1.00 settlement ($0 exit fee) instead of premature IOC taker exit
  const holdMid = evaluateEvOptimalProfitHarvest({
    tpCents: 0,
    minutesLeft: 6.5,
    entryCents: 60,
    currentBidCents: 89,
    fairSideProb: 0.885,
    volBurstRatio: 1.0,
  });
  assert.equal(holdMid.shouldHarvest, false);
  assert.equal(holdMid.triggerType, "hold");

  // Case 1: Entry 60c, now Bid 95c (+35c) with 6.5m left, fair prob 94.5% -> Exit EV (94.67c) >= Hold EV - 0.5c (94.0c)
  const lockEv = evaluateEvOptimalProfitHarvest({
    tpCents: 0,
    minutesLeft: 6.5,
    entryCents: 60,
    currentBidCents: 95,
    fairSideProb: 0.945,
    volBurstRatio: 1.0,
  });
  assert.equal(lockEv.shouldHarvest, true);
  assert.equal(lockEv.triggerType, "ev_optimal");
  assert.ok(lockEv.unrealizedProfitCents === 35);

  // Case 2: Entry 64c, Bid 93c (+29c), fair prob 96%, BUT severe EWMA vol burst is 1.85x -> Vol-Burst Profit Lock fires
  const lockBurst = evaluateEvOptimalProfitHarvest({
    tpCents: 0,
    minutesLeft: 5.0,
    entryCents: 64,
    currentBidCents: 93,
    fairSideProb: 0.96,
    volBurstRatio: 1.85,
  });
  assert.equal(lockBurst.shouldHarvest, true);
  assert.equal(lockBurst.triggerType, "vol_burst_lock");

  // Case 3: Calm trend, Bid 89c, fair prob 96% -> Hold EV (96c) strongly beats Exit EV (88.3c) -> hold for $1.00!
  const holdStrong = evaluateEvOptimalProfitHarvest({
    tpCents: 0,
    minutesLeft: 5.0,
    entryCents: 64,
    currentBidCents: 89,
    fairSideProb: 0.96,
    volBurstRatio: 1.0,
  });
  assert.equal(holdStrong.shouldHarvest, false);
  assert.equal(holdStrong.triggerType, "hold");

  // Case 4: Fixed TP > 0, or Endgame, or < 2.5m left, or profit < +20c -> never fires
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      tpCents: 18,
      minutesLeft: 6.0,
      entryCents: 60,
      currentBidCents: 90,
      fairSideProb: 0.88,
      volBurstRatio: 1.7,
    }).shouldHarvest,
    false
  );
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      isEndgame: true,
      tpCents: 0,
      minutesLeft: 6.0,
      entryCents: 60,
      currentBidCents: 90,
      fairSideProb: 0.88,
      volBurstRatio: 1.7,
    }).shouldHarvest,
    false
  );
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      tpCents: 0,
      minutesLeft: 1.8,
      entryCents: 60,
      currentBidCents: 90,
      fairSideProb: 0.88,
      volBurstRatio: 1.7,
    }).shouldHarvest,
    false
  );
  assert.equal(
    evaluateEvOptimalProfitHarvest({
      tpCents: 0,
      minutesLeft: 6.0,
      entryCents: 75,
      currentBidCents: 90,
      fairSideProb: 0.88,
      volBurstRatio: 1.7,
    }).shouldHarvest,
    false
  );
});
