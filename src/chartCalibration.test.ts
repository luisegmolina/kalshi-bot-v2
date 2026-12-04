import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
  applyChartBasisToSeries,
  bridgeTrailingCandleGap,
  clearChartBasisCache,
  estimateChartBasisCalibration,
  inverseNormalCdf,
  normalizeFeedUnitScale,
} from "./chartCalibration.js";
import { computeRealtimePrediction } from "./brtiStream.js";
import { KALSHI_15M_CATALOG } from "./kalshiSeries.js";
import { emaSeries, rsiSeries } from "./marketAnalyzer.js";

test("inverseNormalCdf is accurate and symmetric across (0.01..0.99)", () => {
  assert.ok(Math.abs(inverseNormalCdf(0.5)) < 1e-8);
  assert.ok(Math.abs(inverseNormalCdf(0.841344746) - 1.0) < 1e-4);
  assert.ok(Math.abs(inverseNormalCdf(0.158655254) + 1.0) < 1e-4);
  assert.ok(Math.abs(inverseNormalCdf(0.975) - 1.959964) < 1e-4);
});

test("Gold KXGOLD15M contango repro: calibrates GC=F $3,753.20 vs Kalshi Target $3,734.15 (51%/49%) and eliminates 99.9% / +48.9c mirage", () => {
  clearChartBasisCache();
  const roundStartSec = 1764812700; // 19:45:00
  const nowSec = roundStartSec + 741; // 19:57:21 (2m39s left)
  const targetPrice = 3734.15;

  // COMEX GC=F futures carrying +$19.67 structural contango over Kalshi Gold Spot
  const rawCandles = Array.from({ length: 15 }, (_, i) => {
    const ts = roundStartSec - 180 + i * 60;
    const base = 3753.82 - (i >= 3 ? 0.05 * (i - 3) : 0);
    return { ts, open: base, high: base + 0.8, low: base - 0.8, close: base - 0.05, volume: 120 };
  });
  const rawSpot = 3753.20;
  const rawTicks1s = [
    { time: nowSec - 2, value: 3753.15 },
    { time: nowSec - 1, value: 3753.18 },
    { time: nowSec, value: rawSpot },
  ];

  const cal = estimateChartBasisCalibration({
    series: "KXGOLD15M",
    ticker: "KXGOLD15M-26DEC032000-00",
    category: "commodities",
    rawSpot,
    targetPrice,
    yesIsAbove: true,
    minutesLeft: 2.65,
    atrPct: 0.08,
    roundStartSec,
    candles: rawCandles,
    yesBid: 50,
    yesAsk: 52,
    noBid: 48,
    noAsk: 50,
    nowMs: nowSec * 1000,
  });

  assert.equal(cal.calibrated, true);
  assert.equal(cal.method, "open_and_book");
  assert.ok(cal.basisOffset > 17 && cal.basisOffset < 22, `Expected Gold contango basis ~$19.67, got ${cal.basisOffset}`);
  assert.ok(
    cal.calibratedSpot !== null && Math.abs(cal.calibratedSpot - 3733.53) < 1.5,
    `Calibrated Gold spot should align near Kalshi $3,733.53 (got ${cal.calibratedSpot})`
  );

  // Shifted candles and 1s ticks stay aligned in the exact same coordinate space
  const shifted = applyChartBasisToSeries(rawCandles, rawTicks1s, cal.unitScale, cal.basisOffset);
  assert.ok(Math.abs(shifted.ticks1s[shifted.ticks1s.length - 1].value - cal.calibratedSpot!) < 1e-4);
  assert.ok(Math.abs(shifted.candles[3].open - targetPrice) < 1.5);

  // Realtime prediction on calibrated spot aligns cleanly with Kalshi 51%/49% (NO 99.9% / +48.9c mirage!)
  const pred = computeRealtimePrediction({
    spot: cal.calibratedSpot,
    targetPrice,
    yesIsAbove: true,
    minutesLeft: 2.65,
    atrPct: 0.08,
    yesBid: 50,
    yesAsk: 52,
    noBid: 48,
    noAsk: 50,
    basisProneFeed: true,
  });
  assert.ok(pred.model_yes_pct !== null && pred.model_yes_pct >= 38 && pred.model_yes_pct <= 58, `Unexpected model_yes_pct=${pred.model_yes_pct}`);
  assert.ok(pred.edge_yes_cents !== null && Math.abs(pred.edge_yes_cents) < 10, `Unexpected mirage edge_yes_cents=${pred.edge_yes_cents}`);

  // Subsequent /api/spot-tick (without candles) reuses cached per-round basis without jumping
  const tickCal = estimateChartBasisCalibration({
    series: "KXGOLD15M",
    ticker: "KXGOLD15M-26DEC032000-00",
    category: "commodities",
    rawSpot: 3753.45,
    targetPrice,
    yesIsAbove: true,
    minutesLeft: 2.6,
    atrPct: 0.08,
    yesBid: 51,
    yesAsk: 53,
    nowMs: (nowSec + 2) * 1000,
  });
  assert.equal(tickCal.calibrated, true);
  assert.ok(Math.abs(tickCal.basisOffset - cal.basisOffset) < 1.0, "Per-round cached basis must stay locked across REST/SSE ticks");
});

test("Basis calibration NEVER alters Crypto direct spot feeds or genuine in-round non-crypto moves without structural basis", () => {
  clearChartBasisCache();
  const roundStartSec = 1764812700;

  // 1) Crypto BTC rallies +$500 above strike -> NEVER offset!
  const btcCal = estimateChartBasisCalibration({
    series: "KXBTC15M",
    ticker: "KXBTC15M-26DEC032000-00",
    category: "crypto",
    rawSpot: 95500,
    targetPrice: 95000,
    yesIsAbove: true,
    minutesLeft: 6,
    atrPct: 0.12,
    roundStartSec,
    yesBid: 50,
    yesAsk: 52,
  });
  assert.equal(btcCal.calibrated, false);
  assert.equal(btcCal.basisOffset, 0);
  assert.equal(btcCal.calibratedSpot, 95500);

  // 2) Forex EUR/USD with NO structural contango (opened right at target 1.0850, rallied genuinely to 1.0875, book 88/90)
  const fxCandles = [
    { ts: roundStartSec, open: 1.08502, high: 1.0855, low: 1.0849, close: 1.0854, volume: 10 },
    { ts: roundStartSec + 60, open: 1.0854, high: 1.0876, low: 1.0853, close: 1.0875, volume: 10 },
  ];
  const fxCal = estimateChartBasisCalibration({
    series: "KXEURUSD15M",
    ticker: "KXEURUSD15M-26DEC032000-00",
    category: "forex",
    rawSpot: 1.0875,
    targetPrice: 1.0850,
    yesIsAbove: true,
    minutesLeft: 5,
    atrPct: 0.03,
    roundStartSec,
    candles: fxCandles,
    yesBid: 88,
    yesAsk: 90,
    useCache: false,
  });
  assert.equal(fxCal.calibrated, false);
  assert.equal(fxCal.basisOffset, 0);
  assert.equal(fxCal.calibratedSpot, 1.0875);

  // 3) US Treasury Yield 10x Yahoo scale guard (^TNX quoted 42.55 vs Kalshi 4.2500%)
  const rateScale = normalizeFeedUnitScale(42.55, 4.25, "rates");
  assert.equal(rateScale.unitScale, 0.1);
  assert.ok(Math.abs(rateScale.scaledSpot! - 4.255) < 1e-6);
});

test("bridgeTrailingCandleGap preserves stale Yahoo candle integrity and keeps EMA/RSI evolving smoothly across 10m lag", () => {
  const startTs = 1764812040; // 19:34:00
  // Simulate Yahoo GC=F candles stopping 10 minutes early at 19:47 while current time is 19:57
  const rawCandles = Array.from({ length: 14 }, (_, i) => ({
    ts: startTs + i * 60,
    open: 3735 - i * 0.15,
    high: 3735.5 - i * 0.15,
    low: 3734.5 - i * 0.15,
    close: 3734.8 - i * 0.15,
    volume: 100,
  }));
  const staleLastTs = rawCandles[rawCandles.length - 1].ts; // 19:47
  const staleLastClose = rawCandles[rawCandles.length - 1].close;
  const nowSec = staleLastTs + 600 + 21; // 19:57:21

  // Include genuine recorded ticks inside minute 19:52..19:56
  const liveTicks = [
    { time: staleLastTs + 300 + 5, value: 3736.2 },
    { time: staleLastTs + 300 + 40, value: 3736.8 },
    { time: staleLastTs + 480 + 10, value: 3733.1 },
    { time: nowSec, value: 3733.53 },
  ];

  const bridged = bridgeTrailingCandleGap(rawCandles, 3733.53, nowSec * 1000, liveTicks);
  assert.equal(bridged.length, rawCandles.length + 10);
  // Original 19:47 candle MUST NOT be overwritten with 19:57's price
  assert.equal(bridged[rawCandles.length - 1].ts, staleLastTs);
  assert.equal(bridged[rawCandles.length - 1].close, staleLastClose);
  // Minute 19:52 uses the real recorded ticks (high >= 3736.8)
  const m1952 = bridged.find((c) => c.ts === staleLastTs + 300)!;
  assert.ok(m1952.high >= 3736.8);
  // Final candle sits at 19:57 with current live spot
  assert.equal(bridged[bridged.length - 1].ts, Math.floor(nowSec / 60) * 60);
  assert.equal(bridged[bridged.length - 1].close, 3733.53);

  // Indicators evolve dynamically across bridged minutes instead of freezing flat
  const ema5 = emaSeries(bridged.map((c) => c.close), 5);
  const rsi = rsiSeries(bridged.map((c) => c.close), 14);
  assert.notEqual(ema5[rawCandles.length - 1], ema5[ema5.length - 1]);
  assert.notEqual(rsi[rawCandles.length - 1], rsi[rsi.length - 1]);
});

test("Client chart engine (public/app-live.js): contiguous 1s grid, gap bridging, live indicator stepping, Target marker on targetSegmentSeries, and accurate non-BTC labels across all 30 markets", () => {
  const appLiveSrc = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(process.cwd(), "templates", "index.html"), "utf8");

  // HTML must not hardcode BRTI feed label or mismatched dotted Target label
  assert.ok(!indexHtml.includes(">BRTI En vivo<"), "templates/index.html must not hardcode 'BRTI En vivo' for non-BTC markets");
  assert.ok(!indexHtml.includes("Target Kalshi (línea punteada)"), "Legend text must match Target line styling");

  // Extract pure chart helpers directly from public/app-live.js and execute them in an isolated VM
  const startIdx = appLiveSrc.indexOf("function sanitizeTicks1s(");
  const endIdx = appLiveSrc.indexOf("function resetChartSeriesForSwitch(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected chart builder functions in public/app-live.js");
  const snippet = appLiveSrc.slice(startIdx, endIdx);

  const sandbox: any = {
    KALSHI_15M_CATALOG,
    STATE: {
      series: "KXGOLD15M",
      chartDecimals: 2,
      chartStrike: 3734.15,
      chartCategory: "commodities",
      chartBasisCalibrated: true,
    },
    tr: (es: string) => es,
    chartDecimals: () => 2,
    fmtChartPx: (v: number) => Number(v).toFixed(2),
  };
  vm.createContext(sandbox);
  vm.runInContext(snippet, sandbox);

  // 1) Non-BTC labels: ONLY KXBTC15M should ever display "BRTI"
  for (const item of KALSHI_15M_CATALOG) {
    const meta = sandbox.getChartFeedMeta(item.ticker, item.category, { asset: item.shortLabel, basisCalibrated: item.category !== "crypto" });
    if (item.ticker === "KXBTC15M") {
      assert.equal(meta.prefix, "BRTI");
      assert.equal(meta.modeTag, "1s BRTI");
    } else {
      assert.ok(!String(meta.prefix).includes("BRTI"), `${item.ticker} must not show BRTI prefix (got ${meta.prefix})`);
      assert.ok(!String(meta.modeTag).includes("BRTI"), `${item.ticker} must not show BRTI modeTag (got ${meta.modeTag})`);
      assert.ok(!String(meta.restLabel).includes("BRTI"), `${item.ticker} must not show BRTI restLabel (got ${meta.restLabel})`);
    }
  }

  // 2) Gap bridging + contiguous 1s grid + dynamic indicators past final 1m candle + Target marker placement
  const roundStartSec = 1764812700; // 19:45:00
  const endSec = roundStartSec + 740; // 19:57:20
  // 1m candles cover 19:42..19:54 (stop 3 minutes before endSec to verify dynamic stepLiveIndicators!)
  const candles = Array.from({ length: 13 }, (_, i) => {
    const t = roundStartSec - 180 + i * 60;
    const base = 3734.5 + Math.sin(i * 0.7) * 2.2;
    return {
      time: t,
      open: base,
      high: base + 0.9,
      low: base - 0.9,
      close: base + 0.3,
      volume: 50,
      ema5: base + 0.1,
      ema15: base - 0.2,
      vwap: base,
      rsi: 48 + i,
    };
  });
  // Sparse REST ticks with a huge 5-minute gap (19:47 -> 19:52) followed by live 2s ticks up to 19:57:20
  const wsTicks = [
    { time: roundStartSec + 120, value: 3735.1 }, // 19:47:00
    { time: roundStartSec + 420, value: 3732.4 }, // 19:52:00 (5m gap overlapping candles!)
    { time: roundStartSec + 600, value: 3731.0 },
    { time: endSec - 4, value: 3733.1 },
    { time: endSec - 2, value: 3733.3 },
    { time: endSec, value: 3733.53 },
  ];
  const kalshiRef = {
    synced_now_ms: endSec * 1000,
    round_start_sec: roundStartSec,
    round_close_sec: roundStartSec + 900,
    close_time_authoritative: true,
    target_price: 3734.15,
    leading_side: "no",
    chop_zone: false,
  };

  const payload = sandbox.buildLive15mSeriesPayload(wsTicks, candles, kalshiRef);
  assert.ok(payload.ticks.length >= 900, `Expected full 15m 1s grid, got ${payload.ticks.length}`);

  // Strictly contiguous 1-second timestamps (zero X-axis warps!)
  for (let i = 1; i < payload.ticks.length; i++) {
    assert.equal(payload.ticks[i].time - payload.ticks[i - 1].time, 1, `Non-1s step at index ${i}`);
  }

  // Inside the 19:47..19:52 tick gap, values MUST reflect the 1m candle variation (NOT flatline at 3735.1!)
  const gapSlice = payload.ticks.filter((p: any) => p.time > roundStartSec + 180 && p.time < roundStartSec + 410);
  const uniqueGapVals = new Set(gapSlice.map((p: any) => Number(p.value.toFixed(3))));
  assert.ok(uniqueGapVals.size > 50, `Expected candle detail across 5m live-tick gap instead of flatline (unique=${uniqueGapVals.size})`);

  // Indicators past the final 1m candle (19:54 -> 19:57:20) MUST evolve dynamically, not freeze flat
  const lastCandleT = candles[candles.length - 1].time;
  const tailEma5 = payload.ema5.filter((p: any) => p.time > lastCandleT);
  assert.ok(tailEma5.length > 100);
  assert.notEqual(tailEma5[0].value, tailEma5[tailEma5.length - 1].value, "EMA5 must evolve dynamically past last 1m candle");
  assert.ok(payload.indState && Number.isFinite(payload.indState.ema5), "indState must be returned for live tick stepping");

  // Round-open Target marker MUST be on targetMarkers (for targetSegmentSeries), NOT floating on phaseMarkers (liveBaselineSeries)
  assert.equal(payload.targetMarkers.length, 1);
  assert.equal(payload.targetMarkers[0].time, roundStartSec);
  assert.ok(payload.targetMarkers[0].text.includes("3734.15"));
  assert.equal(
    payload.phaseMarkers.some((m: any) => String(m.text || "").includes("Target")),
    false,
    "Target marker must NOT be attached to liveBaselineSeries phaseMarkers"
  );
  // Target segment itself is contiguous 1s across [roundStartSec..endSec]
  assert.equal(payload.targetSegment.length, endSec - roundStartSec + 1);
  assert.equal(payload.targetSegment[0].value, 3734.15);

  // Crosshair 1-second lookup map contains exact values for arbitrary seconds
  const sampleHover = payload.tickByTime.get(endSec - 3);
  assert.ok(sampleHover && Number.isFinite(sampleHover.value) && Number.isFinite(sampleHover.ema5));
});

test("Client applyLiveTick backfills missing integer seconds on 3s REST polls to prevent X-axis compression/warping", () => {
  const appLiveSrc = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf8");
  const buildStart = appLiveSrc.indexOf("function sanitizeTicks1s(");
  const buildEnd = appLiveSrc.indexOf("function resetChartSeriesForSwitch(");
  const tickStart = appLiveSrc.indexOf("function applyLiveTick(");
  const tickEnd = appLiveSrc.indexOf("function disconnectChartStream(");
  assert.ok(buildStart > 0 && tickStart > 0 && tickEnd > tickStart);

  const updates = {
    live: [] as Array<{ time: number; value: number }>,
    target: [] as Array<{ time: number; value: number }>,
    ema5: [] as Array<{ time: number; value: number }>,
    ema15: [] as Array<{ time: number; value: number }>,
    vwap: [] as Array<{ time: number; value: number }>,
    rsi: [] as Array<{ time: number; value: number }>,
  };
  const makeSeries = (arr: Array<{ time: number; value: number }>) => ({
    update: (pt: { time: number; value: number }) => arr.push(pt),
    applyOptions: () => {},
  });

  const roundStartSec = 1764812700;
  const startSec = roundStartSec + 600;
  const sandbox: any = {
    KALSHI_15M_CATALOG,
    document: { getElementById: () => null },
    STATE: {
      series: "KXGOLD15M",
      chartMode: "live15m",
      chartDecimals: 2,
      chartStrike: 3734.15,
      chartCategory: "commodities",
      chartBasisCalibrated: true,
      chartRows: [
        { time: Math.floor(startSec / 60) * 60, open: 3733.5, high: 3734.0, low: 3733.0, close: 3733.6, volume: 10, ema5: 3733.5, ema15: 3733.8, vwap: 3733.7, rsi: 48 },
      ],
      chartRowByTime: new Map(),
      liveTicks1s: [{ time: startSec, value: 3733.6 }],
      liveRenderedLastSec: startSec,
      liveRenderedLastPx: 3733.6,
      live15mBounds: { roundStartSec, roundCloseSec: roundStartSec + 900, authoritative: true },
      liveTickByTime: new Map(),
      liveIndState: null,
      liveIndPrevState: null,
      kalshiRef: { ticker: "KXGOLD15M-26DEC032000-00" },
    },
    liveBaselineSeries: makeSeries(updates.live),
    ema5Series: makeSeries(updates.ema5),
    ema15Series: makeSeries(updates.ema15),
    vwapSeries: makeSeries(updates.vwap),
    rsiSeries: makeSeries(updates.rsi),
    candleSeries: null,
    tr: (es: string) => es,
    chartDecimals: () => 2,
    fmtChartPx: (v: number) => Number(v).toFixed(2),
    renderChartLegend: () => {},
    renderLivePredictionParity: () => {},
    applyAuthoritativeStrike: () => {},
    syncStickySpotStrikeDelta: () => {},
    renderActiveChartSeries: () => {},
    loadChart: () => {},
  };
  sandbox.STATE.targetSegmentSeries = makeSeries(updates.target);

  vm.createContext(sandbox);
  vm.runInContext(appLiveSrc.slice(buildStart, buildEnd) + "\n" + appLiveSrc.slice(tickStart, tickEnd), sandbox);

  // Deliver two 3-second REST ticks (+3s, then +6s) -> MUST emit contiguous 1-second points (+1,+2,+3,+4,+5,+6)
  sandbox.applyLiveTick(3733.9, (startSec + 3) * 1000, {
    series: "KXGOLD15M",
    synced_now_ms: (startSec + 3) * 1000,
    ticker: "KXGOLD15M-26DEC032000-00",
  });
  sandbox.applyLiveTick(3734.2, (startSec + 6) * 1000, {
    series: "KXGOLD15M",
    synced_now_ms: (startSec + 6) * 1000,
    ticker: "KXGOLD15M-26DEC032000-00",
  });

  assert.deepEqual(
    updates.live.map((p) => p.time),
    [startSec + 1, startSec + 2, startSec + 3, startSec + 4, startSec + 5, startSec + 6]
  );
  // Smooth linear interpolation across backfilled seconds
  assert.ok(Math.abs(updates.live[0].value - 3733.7) < 1e-6);
  assert.ok(Math.abs(updates.live[1].value - 3733.8) < 1e-6);
  assert.ok(Math.abs(updates.live[2].value - 3733.9) < 1e-6);
  assert.equal(updates.target.length, 6);
  assert.equal(updates.ema5.length, 6);
  assert.equal(updates.rsi.length, 6);
  assert.ok(sandbox.STATE.liveTickByTime.has(startSec + 2));
});

