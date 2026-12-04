import test from "node:test";
import assert from "node:assert/strict";
import {
  calcProbGbmClassic,
  calcProbOrnsteinUhlenbeck,
  calcProbParkinsonDrift,
  calcProbStudentTJumps,
  computeAllProbModels,
  normalCdf,
  parkinsonSigma1m,
  studentTCdf,
  type ProbCandle,
} from "./probModels.js";

function makeCandles(base = 65000, step = 12, range = 30, count = 25): ProbCandle[] {
  const out: ProbCandle[] = [];
  for (let i = 0; i < count; i++) {
    const open = base + i * step;
    const close = open + step * 0.8;
    const high = Math.max(open, close) + range * 0.6;
    const low = Math.min(open, close) - range * 0.4;
    out.push({ open, high, low, close, volume: 100 + i * 5 });
  }
  return out;
}

test("CDFs are symmetric and bounded", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.equal(normalCdf(Number.NaN), 0.5);
  assert.ok(Math.abs(normalCdf(2) + normalCdf(-2) - 1) < 1e-6);
  assert.ok(Math.abs(studentTCdf(0, 4.5) - 0.5) < 1e-6);
  assert.equal(studentTCdf(Number.NaN, 4.5), 0.5);
  assert.equal(studentTCdf(2, Number.NaN), 0.5);
  assert.ok(Math.abs(studentTCdf(2.5, 4.5) + studentTCdf(-2.5, 4.5) - 1) < 1e-5);
  // Fat tail: Student-t puts more probability outside +2.5 sigma than Normal
  assert.ok(1 - studentTCdf(2.5, 4.2) > 1 - normalCdf(2.5));
});

test("Probability models fail closed to neutral when required inputs are non-finite", () => {
  const result = computeAllProbModels({
    price: 65000,
    targetPrice: 64800,
    candles: makeCandles(),
    minutesLeft: 5,
    yesIsAbove: true,
    ema5: 65000,
    ema15: 64900,
    vwap: 64950,
    rsi: 55,
    atrPct: Number.NaN,
    bbPos: 60,
    chg3mPct: 0.1,
    chg15mPct: 0.2,
  });
  assert.equal(result.ensemble, 0.5);
  assert.equal(result.gbm_classic, 0.5);
  assert.equal(result.parkinson_drift, 0.5);
  assert.equal(result.student_t_jumps, 0.5);
  assert.equal(result.mean_reversion_ou, 0.5);
  assert.equal(result.model_confidence, 0);
  assert.equal(result.regime_hint, "INVALID_INPUT");
});

test("Parkinson range volatility rises when candle High-Low range expands", () => {
  const tight = makeCandles(65000, 2, 10, 20);
  const wide = makeCandles(65000, 2, 220, 20);
  assert.ok(parkinsonSigma1m(wide) > parkinsonSigma1m(tight) * 3);
});

test("All 5 probability models are monotonic around target strike", () => {
  const candles = makeCandles(65000, 15, 45, 30);
  const closes = candles.map((c) => c.close);

  const bullInputs = {
    price: 65600,
    targetPrice: 65200,
    candles,
    minutesLeft: 6,
    yesIsAbove: true,
    ema5: 65520,
    ema15: 65380,
    vwap: 65350,
    rsi: 62,
    atrPct: 0.11,
    bbPos: 74,
    chg3mPct: 0.18,
    chg15mPct: 0.45,
  };
  const bearInputs = { ...bullInputs, price: 64800, chg3mPct: -0.18, chg15mPct: -0.45, ema5: 64900 };

  assert.ok(calcProbGbmClassic(bullInputs.price, bullInputs.targetPrice, closes, 6, true) > 0.5);
  assert.ok(calcProbGbmClassic(bearInputs.price, bearInputs.targetPrice, closes, 6, true) < 0.5);

  assert.ok(calcProbParkinsonDrift(bullInputs) > calcProbParkinsonDrift(bearInputs));
  assert.ok(calcProbStudentTJumps(bullInputs) > calcProbStudentTJumps(bearInputs));
  assert.ok(calcProbOrnsteinUhlenbeck(bullInputs) > calcProbOrnsteinUhlenbeck(bearInputs));

  const resBull = computeAllProbModels({ ...bullInputs, activeModel: "ensemble" });
  const resBear = computeAllProbModels({ ...bearInputs, activeModel: "ensemble" });

  assert.ok(resBull.fair_prob_yes > 0.5 && resBull.fair_prob_yes <= 0.99);
  assert.ok(resBear.fair_prob_yes < 0.5 && resBear.fair_prob_yes >= 0.01);
  assert.ok(resBull.model_confidence >= 0 && resBull.model_confidence <= 100);
});

test("yesIsAbove=false inverts probability direction properly", () => {
  const candles = makeCandles(65000, 10, 40, 25);
  const resAbove = computeAllProbModels({
    price: 65500,
    targetPrice: 65200,
    candles,
    minutesLeft: 5,
    yesIsAbove: true,
    ema5: 65450,
    ema15: 65300,
    vwap: 65320,
    rsi: 60,
    atrPct: 0.1,
    bbPos: 65,
    chg3mPct: 0.1,
    chg15mPct: 0.3,
  });
  const resBelow = computeAllProbModels({
    price: 65500,
    targetPrice: 65200,
    candles,
    minutesLeft: 5,
    yesIsAbove: false,
    ema5: 65450,
    ema15: 65300,
    vwap: 65320,
    rsi: 60,
    atrPct: 0.1,
    bbPos: 65,
    chg3mPct: 0.1,
    chg15mPct: 0.3,
  });
  assert.ok(resAbove.ensemble > 0.5);
  assert.ok(resBelow.ensemble < 0.5);
});

test("Volatility estimators resist single-candle outlier wicks via Winsorization", () => {
  const baseCandles = makeCandles(65000, 5, 35, 30);
  const cleanSigma = parkinsonSigma1m(baseCandles);

  const outlierCandles = baseCandles.map((c, idx) =>
    idx === 15 ? { ...c, high: c.open * 1.18, low: c.open * 0.82 } : { ...c }
  );
  const outlierSigma = parkinsonSigma1m(outlierCandles);

  // Winsorization should keep sigma bounded instead of exploding 10x+
  assert.ok(outlierSigma < cleanSigma * 3.0, `Expected bounded sigma, got ${outlierSigma} vs ${cleanSigma}`);
});

test("Dead 1c/99c Kalshi orderbook quotes do not pull fair probability toward 50%", () => {
  const candles = makeCandles(65000, 12, 35, 28);
  const baseParams = {
    price: 65900,
    targetPrice: 65200,
    candles,
    minutesLeft: 4,
    yesIsAbove: true,
    ema5: 65820,
    ema15: 65500,
    vwap: 65450,
    rsi: 68,
    atrPct: 0.1,
    bbPos: 82,
    chg3mPct: 0.25,
    chg15mPct: 0.65,
    activeModel: "ensemble",
  };
  const noBook = computeAllProbModels(baseParams);
  const deadBook = computeAllProbModels({
    ...baseParams,
    yesBid: 1,
    yesAsk: 99,
    noBid: 1,
    noAsk: 99,
  });
  assert.ok(Math.abs(noBook.fair_prob_yes - deadBook.fair_prob_yes) < 1e-6);
});

test("basisProneFeed anchors futures contango mirages (Gold GC=F / NatGas NG=F) toward Kalshi book across all models", () => {
  const goldCandles = makeCandles(2670, -0.4, 1.8, 28);
  const rawUnanchored = computeAllProbModels({
    price: 2670, // +0.72% COMEX GC=F contango over Kalshi spot Gold strike 2651
    targetPrice: 2651,
    candles: goldCandles,
    minutesLeft: 3.0,
    yesIsAbove: true,
    ema5: 2669.5,
    ema15: 2671.0,
    vwap: 2671.2,
    rsi: 44,
    atrPct: 0.06,
    bbPos: 35,
    chg3mPct: -0.05,
    chg15mPct: -0.12,
    yesBid: 57,
    yesAsk: 60,
    noBid: 40,
    noAsk: 43,
    activeModel: "student_t_jumps",
    basisProneFeed: false,
  });
  const anchoredFutures = computeAllProbModels({
    price: 2670,
    targetPrice: 2651,
    candles: goldCandles,
    minutesLeft: 3.0,
    yesIsAbove: true,
    ema5: 2669.5,
    ema15: 2671.0,
    vwap: 2671.2,
    rsi: 44,
    atrPct: 0.06,
    bbPos: 35,
    chg3mPct: -0.05,
    chg15mPct: -0.12,
    yesBid: 57,
    yesAsk: 60,
    noBid: 40,
    noAsk: 43,
    activeModel: "student_t_jumps",
    basisProneFeed: true,
  });
  assert.ok(rawUnanchored.fair_prob_yes > 0.9, `Expected unanchored futures >90%, got ${rawUnanchored.fair_prob_yes}`);
  assert.ok(
    anchoredFutures.fair_prob_yes < 0.72 && anchoredFutures.ensemble < 0.72,
    `Expected basis-anchored prob <72c near 58.5c book mid, got stuT=${anchoredFutures.fair_prob_yes}, ens=${anchoredFutures.ensemble}`
  );
  // All exported diagnostic model fields must also reflect basis shrinkage so AI prompts never see raw 99% mirages
  assert.ok(anchoredFutures.parkinson_drift < 0.76 && anchoredFutures.student_t_jumps < 0.72);
});

test("Ensemble linear orderbook calibration prevents ~88% overconfidence against tight ~60c Kalshi book", () => {
  const quietBullCandles = makeCandles(65000, 4, 14, 28);
  const res = computeAllProbModels({
    price: 65240,
    targetPrice: 65080,
    candles: quietBullCandles,
    minutesLeft: 6.0,
    yesIsAbove: true,
    ema5: 65220,
    ema15: 65160,
    vwap: 65150,
    rsi: 63,
    atrPct: 0.06,
    bbPos: 72,
    chg3mPct: 0.14,
    chg15mPct: 0.28,
    yesBid: 59,
    yesAsk: 61,
    noBid: 39,
    noAsk: 41,
    activeModel: "ensemble",
  });
  assert.ok(
    res.ensemble > 0.62 && res.ensemble < 0.80,
    `Expected calibrated ensemble in (0.62, 0.80) against 60c tight book, got ${res.ensemble}`
  );
});

test("Quant Pro v3 Ensemble prioritizes Student-t & Parkinson momentum over mean_reversion_ou in TREND_MOMENTUM", () => {
  // Sharp 3m selloff below strike: Student-t + Parkinson capture genuine momentum without 50% OU suppression
  const bearishCandles = makeCandles(65300, -14, 38, 28);
  const res = computeAllProbModels({
    price: 64940,
    targetPrice: 65000,
    candles: bearishCandles,
    minutesLeft: 8.5,
    yesIsAbove: true,
    ema5: 64980,
    ema15: 65140,
    vwap: 65180,
    rsi: 28,
    atrPct: 0.09,
    bbPos: 15,
    chg3mPct: -0.22,
    chg15mPct: -0.45,
    activeModel: "ensemble",
  });

  assert.equal(res.regime_hint, "TREND_MOMENTUM");
  // Tempered parkinson_drift captures directional drift without collapsing to 0%
  assert.ok(
    res.parkinson_drift > 0.08 && res.parkinson_drift < 0.30,
    `Expected tempered parkinson_drift in (0.08, 0.30), got ${res.parkinson_drift}`
  );
  // Ensemble matches the Quant Pro v3 TREND_MOMENTUM weights (14% GBM, 30% Parkinson, 44% Student-t, 12% OU)
  const expectedCalibrated =
    0.14 * res.gbm_classic + 0.30 * res.parkinson_drift + 0.44 * res.student_t_jumps + 0.12 * res.mean_reversion_ou;
  assert.ok(
    Math.abs(res.ensemble - expectedCalibrated) < 0.015,
    `Expected ensemble (${res.ensemble}) to match Quant Pro v3 TREND_MOMENTUM weights (${expectedCalibrated.toFixed(4)})`
  );
  // Directional momentum clearly leans bearish (<0.42) instead of getting neutralized to 0.50 by OU
  assert.ok(
    res.ensemble > 0.18 && res.ensemble < 0.42,
    `Expected directional bearish ensemble in (0.18, 0.42), got ${res.ensemble}`
  );
});

test("Recalibrated liquid crypto shrinkage preserves genuine +5c..+12c trend edges against tight 2c orderbooks", () => {
  const bullishCandles = makeCandles(65000, 12, 30, 18);
  const res = computeAllProbModels({
    price: 65120,
    targetPrice: 65000,
    candles: bullishCandles,
    minutesLeft: 8.0,
    yesIsAbove: true,
    ema5: 65100,
    ema15: 65040,
    vwap: 65030,
    rsi: 64,
    atrPct: 0.08,
    bbPos: 74,
    chg3mPct: 0.16,
    chg15mPct: 0.25,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    activeModel: "ensemble",
  });
  const edgeYesCents = res.ensemble * 100 - 58;
  assert.ok(
    edgeYesCents >= 5.0 && res.ensemble < 0.85,
    `Expected liquid 2c book to preserve >= +5c edge without saturating, got ensemble=${res.ensemble.toFixed(4)} (edge=${edgeYesCents.toFixed(1)}c)`
  );
});



