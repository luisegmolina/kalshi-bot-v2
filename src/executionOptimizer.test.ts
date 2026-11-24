import test from "node:test";
import assert from "node:assert/strict";
import { buildExitSlippageSchedule, evaluateFreshEntryPrice } from "./executionOptimizer.js";

test("evaluateFreshEntryPrice aborts when live Ask jumped more than maxDriftCents", () => {
  const res = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 57,
    liveBid: 56,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 66,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.driftCents, 2);
});

test("evaluateFreshEntryPrice allows +1c drift when fresh net edge remains valid and captures cheaper fills", () => {
  const okDrift = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 56,
    liveBid: 55,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 66,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(okDrift.allowed, true);
  assert.equal(okDrift.execAsk, 56);

  const improved = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 53,
    liveBid: 52,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 64,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(improved.allowed, true);
  assert.equal(improved.execAsk, 53);
  assert.equal(improved.driftCents, -2);
});

test("evaluateFreshEntryPrice rejects when fresh net edge falls below minEdgeCents or spread exceeds maxSpread", () => {
  const lowEdge = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 56,
    liveBid: 55,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 60,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(lowEdge.allowed, false);

  const wideSpread = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 55,
    liveBid: 47,
    minPriceCents: 20,
    maxPriceCents: 85,
    maxSpreadCents: 6,
    fairSideCents: 68,
    minEdgeCents: 5,
    maxDriftCents: 1,
  });
  assert.equal(wideSpread.allowed, false);
});

test("buildExitSlippageSchedule starts at 0c for TP/BE/MANUAL and tight-spread SL/TRAIL", () => {
  assert.deepEqual(buildExitSlippageSchedule("TP", 1), [0, 1, 3]);
  assert.deepEqual(buildExitSlippageSchedule("BE", 3), [0, 1, 3]);
  assert.deepEqual(buildExitSlippageSchedule("MANUAL", 2), [0, 2, 6]);
  assert.deepEqual(buildExitSlippageSchedule("SL", 2), [0, 2, 5]);
  assert.deepEqual(buildExitSlippageSchedule("TRAIL", 1), [0, 2, 5]);
  assert.deepEqual(buildExitSlippageSchedule("SL", 4), [1, 3, 6]);
});
