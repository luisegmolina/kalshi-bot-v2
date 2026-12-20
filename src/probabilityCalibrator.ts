/**
 * Sprint 2 — Out-of-Sample Probability Calibrator & Permutation Test
 *
 * Calibrates raw ensemble probabilities against realized LIVE outcomes strictly
 * using a chronological (temporal) train/test split to eliminate look-ahead bias:
 *   1. Platt / Temperature Scaling (logistic calibration in logit space)
 *   2. Isotonic Regression (Pool Adjacent Violators Algorithm — PAVA)
 *   3. Empirical Permutation Test (shuffles outcomes vs timestamps/book to verify edge is non-random)
 */

export interface CalibrationSample {
  tsMs: number;
  rawProbYes: number; // Model predicted P(YES) in (0, 1)
  bookProbYes: number; // Kalshi implied P(YES) in (0, 1)
  outcomeYes: 0 | 1; // Realized settlement outcome (1 = YES won, 0 = NO won)
  side?: "yes" | "no";
  entryCents?: number;
  contracts?: number;
  feeUsd?: number;
  realizedPnlUsd?: number;
}

export interface PlattCalibrator {
  type: "platt";
  a: number; // slope in logit space (temperature inverse)
  b: number; // intercept in logit space
  trainCount: number;
}

export interface IsotonicPoint {
  x: number;
  y: number;
}

export interface IsotonicCalibrator {
  type: "isotonic";
  points: IsotonicPoint[];
  trainCount: number;
}

export interface PermutationTestResult {
  iterations: number;
  observedBrierGainVsBook: number; // positive means model beat Kalshi book
  meanNullBrierGain: number;
  pValue: number;
  significant: boolean; // pValue < 0.05 && observedBrierGainVsBook > 0
  verdictEs: string;
}

export interface OutOfSampleCalibrationReport {
  status: "ready" | "insufficient_data";
  totalSamples: number;
  trainSamples: number;
  testSamples: number;
  minRequiredSamples: number;
  bestMethod: "uncalibrated" | "platt" | "isotonic";
  metrics: {
    uncalibratedBrier: number | null;
    plattBrier: number | null;
    isotonicBrier: number | null;
    bookBrier: number | null;
    calibratedBrier: number | null;
    beatsBook: boolean;
    promisedEvCentsAvg: number | null;
    realizedEvCentsAvg: number | null;
    evGapAbsCents: number | null; // |EV promised - EV real| — KPI target < 2.0c
    meetsEvGapKpi: boolean;
    eceUncalibrated: number | null;
    eceCalibrated: number | null;
  };
  platt: PlattCalibrator | null;
  isotonic: IsotonicCalibrator | null;
  permutationTest: PermutationTestResult | null;
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(1e-4, Math.min(1 - 1e-4, p));
}

function logit(p: number): number {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

function sigmoid(z: number): number {
  if (z >= 35) return 1 - 1e-15;
  if (z <= -35) return 1e-15;
  return 1 / (1 + Math.exp(-z));
}

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export function computeBrierScore(probs: ReadonlyArray<number>, outcomes: ReadonlyArray<0 | 1>): number {
  const n = Math.min(probs.length, outcomes.length);
  if (n === 0) return NaN;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const p = clampProb(probs[i]);
    const diff = p - outcomes[i];
    sum += diff * diff;
  }
  return sum / n;
}

export function computeExpectedCalibrationError(
  probs: ReadonlyArray<number>,
  outcomes: ReadonlyArray<0 | 1>,
  bins = 10
): number {
  const n = Math.min(probs.length, outcomes.length);
  if (n === 0) return NaN;
  const bucketCount = new Array<number>(bins).fill(0);
  const bucketProb = new Array<number>(bins).fill(0);
  const bucketOut = new Array<number>(bins).fill(0);
  for (let i = 0; i < n; i++) {
    const p = clampProb(probs[i]);
    const idx = Math.min(bins - 1, Math.floor(p * bins));
    bucketCount[idx] += 1;
    bucketProb[idx] += p;
    bucketOut[idx] += outcomes[i];
  }
  let ece = 0;
  for (let b = 0; b < bins; b++) {
    if (bucketCount[b] === 0) continue;
    ece += (bucketCount[b] / n) * Math.abs(bucketProb[b] / bucketCount[b] - bucketOut[b] / bucketCount[b]);
  }
  return ece;
}

/**
 * Fits L2-regularized Platt / Temperature Scaling in logit space via batch gradient descent.
 * Clamps slope `a` to [0.15, 2.5] to prevent over-sharpening on small LIVE samples.
 */
export function fitPlattCalibrator(samples: ReadonlyArray<CalibrationSample>): PlattCalibrator {
  const n = samples.length;
  if (n < 6) {
    return { type: "platt", a: 1.0, b: 0.0, trainCount: n };
  }
  const xs = samples.map((s) => logit(s.rawProbYes));
  const ys = samples.map((s) => s.outcomeYes);

  let a = 1.0;
  let b = 0.0;
  const lr = 0.08;
  const regA = 0.02; // pulls temperature gently toward 1.0
  const regB = 0.01;

  for (let iter = 0; iter < 600; iter++) {
    let gradA = regA * (a - 1.0);
    let gradB = regB * b;
    for (let i = 0; i < n; i++) {
      const pHat = sigmoid(a * xs[i] + b);
      const err = pHat - ys[i];
      gradA += (err * xs[i]) / n;
      gradB += err / n;
    }
    a = Math.max(0.15, Math.min(2.5, a - lr * gradA));
    b = Math.max(-2.0, Math.min(2.0, b - lr * gradB));
  }

  return {
    type: "platt",
    a: roundTo(a, 5),
    b: roundTo(b, 5),
    trainCount: n,
  };
}

export function applyPlattCalibrator(cal: PlattCalibrator | null | undefined, rawProbYes: number): number {
  const p = clampProb(rawProbYes);
  if (!cal) return p;
  return clampProb(sigmoid(cal.a * logit(p) + cal.b));
}

/**
 * Fits monotone non-decreasing Isotonic Regression via Pool Adjacent Violators Algorithm (PAVA).
 */
export function fitIsotonicCalibrator(samples: ReadonlyArray<CalibrationSample>): IsotonicCalibrator {
  const n = samples.length;
  if (n === 0) {
    return { type: "isotonic", points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }], trainCount: 0 };
  }
  const sorted = [...samples]
    .map((s) => ({ x: clampProb(s.rawProbYes), y: Number(s.outcomeYes) }))
    .sort((p, q) => p.x - q.x);

  const blocks: Array<{ xMin: number; xMax: number; sumY: number; count: number }> = [];
  for (const pt of sorted) {
    blocks.push({ xMin: pt.x, xMax: pt.x, sumY: pt.y, count: 1 });
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      const lastMean = last.sumY / last.count;
      const prevMean = prev.sumY / prev.count;
      if (prevMean <= lastMean) break;
      prev.xMax = last.xMax;
      prev.sumY += last.sumY;
      prev.count += last.count;
      blocks.pop();
    }
  }

  const points: IsotonicPoint[] = blocks.map((blk) => ({
    x: roundTo((blk.xMin + blk.xMax) / 2, 5),
    // Slight Laplace smoothing prevents hard 0%/100% outputs in live EV checks
    y: roundTo(clampProb((blk.sumY + 0.25) / (blk.count + 0.5)), 5),
  }));

  return { type: "isotonic", points, trainCount: n };
}

export function applyIsotonicCalibrator(cal: IsotonicCalibrator | null | undefined, rawProbYes: number): number {
  const p = clampProb(rawProbYes);
  if (!cal || !cal.points.length) return p;
  const pts = cal.points;
  if (p <= pts[0].x) return clampProb(pts[0].y);
  if (p >= pts[pts.length - 1].x) return clampProb(pts[pts.length - 1].y);
  for (let i = 1; i < pts.length; i++) {
    if (p <= pts[i].x) {
      const x0 = pts[i - 1].x;
      const x1 = pts[i].x;
      if (x1 <= x0) return clampProb(pts[i].y);
      const t = (p - x0) / (x1 - x0);
      return clampProb(pts[i - 1].y + t * (pts[i].y - pts[i - 1].y));
    }
  }
  return clampProb(pts[pts.length - 1].y);
}

/** Deterministic PRNG (Mulberry32) so permutation tests are 100% reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Permutation test: shuffles model probabilities relative to (outcome, bookProb) pairs
 * to check if observed Brier Score improvement over Kalshi's implied book probability
 * is statistically distinguishable from luck / timestamp alignment overfitting.
 */
export function runEdgePermutationTest(
  samples: ReadonlyArray<{ modelProbYes: number; bookProbYes: number; outcomeYes: 0 | 1 }>,
  opts: { iterations?: number; seed?: number } = {}
): PermutationTestResult {
  const n = samples.length;
  const iterations = Math.max(50, Math.min(2000, Math.trunc(opts.iterations ?? 500)));
  if (n < 10) {
    return {
      iterations: 0,
      observedBrierGainVsBook: 0,
      meanNullBrierGain: 0,
      pValue: 1.0,
      significant: false,
      verdictEs: `Muestra insuficiente para test de permutación (${n}/10 mín.).`,
    };
  }

  const outcomes = samples.map((s) => s.outcomeYes);
  const bookProbs = samples.map((s) => clampProb(s.bookProbYes));
  const modelProbs = samples.map((s) => clampProb(s.modelProbYes));

  const bookBrier = computeBrierScore(bookProbs, outcomes);
  const obsModelBrier = computeBrierScore(modelProbs, outcomes);
  const observedGain = bookBrier - obsModelBrier;

  const rng = mulberry32(opts.seed ?? 20261219);
  const shuffled = [...modelProbs];
  let geCount = 0;
  let sumNullGain = 0;

  for (let it = 0; it < iterations; it++) {
    // Fisher-Yates shuffle of spot/model alignment vs Kalshi book & outcome
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffled[i];
      shuffled[i] = shuffled[j];
      shuffled[j] = tmp;
    }
    const permBrier = computeBrierScore(shuffled, outcomes);
    const permGain = bookBrier - permBrier;
    sumNullGain += permGain;
    if (permGain >= observedGain - 1e-12) {
      geCount++;
    }
  }

  const pValue = (geCount + 1) / (iterations + 1);
  const meanNullGain = sumNullGain / iterations;
  const significant = observedGain > 0 && pValue < 0.05;

  return {
    iterations,
    observedBrierGainVsBook: roundTo(observedGain, 6),
    meanNullBrierGain: roundTo(meanNullGain, 6),
    pValue: roundTo(pValue, 4),
    significant,
    verdictEs: significant
      ? `Edge estadísticamente real (ganancia Brier +${observedGain.toFixed(4)}, p=${pValue.toFixed(4)} < 0.05).`
      : `Sin significancia frente a ruido (ganancia Brier ${observedGain >= 0 ? "+" : ""}${observedGain.toFixed(4)}, p=${pValue.toFixed(4)}): posible overfitting o muestra corta.`,
  };
}

/**
 * Full out-of-sample calibration report using chronological 70% train / 30% test split.
 * Never leaks future outcomes into training.
 */
export function buildOutOfSampleCalibrationReport(
  rawSamples: ReadonlyArray<CalibrationSample>,
  opts: {
    trainRatio?: number;
    minSamples?: number;
    permutationIterations?: number;
    seed?: number;
  } = {}
): OutOfSampleCalibrationReport {
  const minRequired = Math.max(20, Math.trunc(opts.minSamples ?? 30));
  const clean = rawSamples
    .filter(
      (s) =>
        s &&
        Number.isFinite(s.tsMs) &&
        Number.isFinite(s.rawProbYes) &&
        Number.isFinite(s.bookProbYes) &&
        (s.outcomeYes === 0 || s.outcomeYes === 1)
    )
    .sort((a, b) => a.tsMs - b.tsMs);

  if (clean.length < minRequired) {
    return {
      status: "insufficient_data",
      totalSamples: clean.length,
      trainSamples: 0,
      testSamples: 0,
      minRequiredSamples: minRequired,
      bestMethod: "uncalibrated",
      metrics: {
        uncalibratedBrier: null,
        plattBrier: null,
        isotonicBrier: null,
        bookBrier: null,
        calibratedBrier: null,
        beatsBook: false,
        promisedEvCentsAvg: null,
        realizedEvCentsAvg: null,
        evGapAbsCents: null,
        meetsEvGapKpi: false,
        eceUncalibrated: null,
        eceCalibrated: null,
      },
      platt: null,
      isotonic: null,
      permutationTest: null,
    };
  }

  const ratio = Math.max(0.5, Math.min(0.85, Number(opts.trainRatio ?? 0.7)));
  const splitIdx = Math.max(10, Math.min(clean.length - 8, Math.floor(clean.length * ratio)));
  const train = clean.slice(0, splitIdx);
  const test = clean.slice(splitIdx);

  const platt = fitPlattCalibrator(train);
  const isotonic = fitIsotonicCalibrator(train);

  const testOutcomes = test.map((s) => s.outcomeYes);
  const testRaw = test.map((s) => clampProb(s.rawProbYes));
  const testBook = test.map((s) => clampProb(s.bookProbYes));
  const testPlatt = test.map((s) => applyPlattCalibrator(platt, s.rawProbYes));
  const testIso = test.map((s) => applyIsotonicCalibrator(isotonic, s.rawProbYes));

  const uncalibratedBrier = computeBrierScore(testRaw, testOutcomes);
  const bookBrier = computeBrierScore(testBook, testOutcomes);
  const plattBrier = computeBrierScore(testPlatt, testOutcomes);
  const isotonicBrier = computeBrierScore(testIso, testOutcomes);

  let bestMethod: OutOfSampleCalibrationReport["bestMethod"] = "uncalibrated";
  let bestProbs = testRaw;
  let bestBrier = uncalibratedBrier;
  if (plattBrier < bestBrier - 1e-6) {
    bestMethod = "platt";
    bestProbs = testPlatt;
    bestBrier = plattBrier;
  }
  if (isotonicBrier < bestBrier - 1e-6) {
    bestMethod = "isotonic";
    bestProbs = testIso;
    bestBrier = isotonicBrier;
  }

  // Compute Promised EV vs Realized EV in cents per contract on OOS test set
  let promisedSum = 0;
  let realizedSum = 0;
  let evCount = 0;
  for (let i = 0; i < test.length; i++) {
    const s = test[i];
    const side: "yes" | "no" = s.side || (bestProbs[i] >= s.bookProbYes ? "yes" : "no");
    const entryCents = Number.isFinite(Number(s.entryCents)) && Number(s.entryCents) > 0
      ? Number(s.entryCents)
      : (side === "yes" ? s.bookProbYes : 1 - s.bookProbYes) * 100;
    const feeCentsPerCt =
      s.feeUsd != null && s.contracts && s.contracts > 0
        ? (s.feeUsd * 100) / s.contracts
        : 7 * (entryCents / 100) * (1 - entryCents / 100);
    const pSide = side === "yes" ? bestProbs[i] : 1 - bestProbs[i];
    const won = side === "yes" ? s.outcomeYes === 1 : s.outcomeYes === 0;
    const promisedEv = pSide * 100 - entryCents - feeCentsPerCt;
    const realizedEv =
      s.realizedPnlUsd != null && s.contracts && s.contracts > 0
        ? (s.realizedPnlUsd * 100) / s.contracts
        : (won ? 100 : 0) - entryCents - feeCentsPerCt;
    promisedSum += promisedEv;
    realizedSum += realizedEv;
    evCount++;
  }

  const promisedEvAvg = evCount > 0 ? promisedSum / evCount : null;
  const realizedEvAvg = evCount > 0 ? realizedSum / evCount : null;
  const evGapAbs =
    promisedEvAvg !== null && realizedEvAvg !== null ? Math.abs(promisedEvAvg - realizedEvAvg) : null;

  const permutationTest = runEdgePermutationTest(
    test.map((s, idx) => ({
      modelProbYes: bestProbs[idx],
      bookProbYes: s.bookProbYes,
      outcomeYes: s.outcomeYes,
    })),
    { iterations: opts.permutationIterations ?? 500, seed: opts.seed }
  );

  return {
    status: "ready",
    totalSamples: clean.length,
    trainSamples: train.length,
    testSamples: test.length,
    minRequiredSamples: minRequired,
    bestMethod,
    metrics: {
      uncalibratedBrier: roundTo(uncalibratedBrier, 5),
      plattBrier: roundTo(plattBrier, 5),
      isotonicBrier: roundTo(isotonicBrier, 5),
      bookBrier: roundTo(bookBrier, 5),
      calibratedBrier: roundTo(bestBrier, 5),
      beatsBook: bestBrier < bookBrier,
      promisedEvCentsAvg: promisedEvAvg !== null ? roundTo(promisedEvAvg, 2) : null,
      realizedEvCentsAvg: realizedEvAvg !== null ? roundTo(realizedEvAvg, 2) : null,
      evGapAbsCents: evGapAbs !== null ? roundTo(evGapAbs, 2) : null,
      meetsEvGapKpi: evGapAbs !== null && evGapAbs < 2.0,
      eceUncalibrated: roundTo(computeExpectedCalibrationError(testRaw, testOutcomes), 5),
      eceCalibrated: roundTo(computeExpectedCalibrationError(bestProbs, testOutcomes), 5),
    },
    platt,
    isotonic,
    permutationTest,
  };
}

/**
 * Applies the selected active calibrator from a ready OOS report.
 */
export function applyCalibrationReportProbYes(
  report: OutOfSampleCalibrationReport | null | undefined,
  rawProbYes: number
): number {
  const p = clampProb(rawProbYes);
  if (!report || report.status !== "ready") return p;
  if (report.bestMethod === "platt") return applyPlattCalibrator(report.platt, p);
  if (report.bestMethod === "isotonic") return applyIsotonicCalibrator(report.isotonic, p);
  return p;
}

/**
 * Converts persisted TradeRecord rows (live settled/closed pairs) into chronological calibration samples.
 */
export function extractCalibrationSamplesFromTrades(
  trades: ReadonlyArray<{
    created_at?: string;
    ticker?: string;
    side?: string;
    contracts?: number;
    price_cents?: number;
    pnl_usd?: number;
    predicted_prob_yes?: number;
    fee_usd?: number | null;
    reason?: string;
    mode?: string;
  }>
): CalibrationSample[] {
  const entriesByTicker = new Map<string, (typeof trades)[number]>();
  const samples: CalibrationSample[] = [];

  for (const t of trades) {
    if (!t || !t.ticker) continue;
    if (t.mode && t.mode !== "live") continue;
    const rawSide = String(t.side || "").toLowerCase();
    const isEntry = rawSide === "yes" || rawSide === "no";
    const key = String(t.ticker).toUpperCase();

    if (isEntry) {
      if (t.predicted_prob_yes != null && Number.isFinite(Number(t.predicted_prob_yes))) {
        entriesByTicker.set(key, t);
      }
      continue;
    }

    const entry = entriesByTicker.get(key);
    if (!entry || entry.predicted_prob_yes == null) continue;
    const entrySide: "yes" | "no" = String(entry.side || "").toLowerCase() === "no" ? "no" : "yes";
    const pnl = Number(t.pnl_usd ?? 0);
    const reasonUp = String(t.reason || "").toUpperCase();
    const entryWon =
      reasonUp.includes("GANADA") || reasonUp.includes("SETTLE WIN")
        ? true
        : reasonUp.includes("PERDIDA") || reasonUp.includes("SETTLE LOSS")
        ? false
        : pnl > 0;
    const outcomeYes: 0 | 1 = entrySide === "yes" ? (entryWon ? 1 : 0) : entryWon ? 0 : 1;
    const entryCents = Number(entry.price_cents || 50);
    const bookProbYes = clampProb(entrySide === "yes" ? entryCents / 100 : 1 - entryCents / 100);
    const tsMs = Date.parse(String(entry.created_at || t.created_at || "")) || Date.now();

    samples.push({
      tsMs,
      rawProbYes: clampProb(Number(entry.predicted_prob_yes)),
      bookProbYes,
      outcomeYes,
      side: entrySide,
      entryCents,
      contracts: Math.max(1, Math.trunc(Number(entry.contracts || 1))),
      feeUsd: t.fee_usd != null ? Number(t.fee_usd) : undefined,
      realizedPnlUsd: pnl,
    });
    entriesByTicker.delete(key);
  }

  return samples.sort((a, b) => a.tsMs - b.tsMs);
}
