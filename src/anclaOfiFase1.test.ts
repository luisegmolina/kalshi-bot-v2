import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import {
  calculateKalshiSingleFillFee,
  ceilUsdToMicro,
  computeRawModelFeeUsd,
  KALSHI_OFFICIAL_FEE_DOCS,
  KalshiOrderFeeAccumulator,
} from "./anclaOfi/kalshiFees.js";
import crypto from "crypto";
import { DiskJournal, readJournalSummary } from "./anclaOfi/diskJournal.js";
import {
  computeAffectedWindowIds,
  computeNumericStats,
  FeedGapWatchdog,
  sampleCombinedMemoryUsage,
  sampleDiskSpace,
} from "./anclaOfi/gapAndRamMonitor.js";
import {
  buildKalshiWsAuthHeaders,
  decodeWsServerFrame,
  encodeWsClientFrame,
  parseCfBenchmarksWsMessage,
} from "./anclaOfi/kalshiWsBrti.js";
import {
  BoundedIdSet,
  DeltaStateFilter,
  parseKalshiLiveDataEvent,
  parseKalshiOrderbookLevels,
  resolveIndexEligibility,
  TradeBucket1sAggregator,
} from "./anclaOfi/recorderRunner.js";
import { ANCLA_FASE1_SCHEMA_VERSION } from "./anclaOfi/recorderTypes.js";
import { DEFAULT_COINBASE_USER_CONFIG, DEFAULT_CONFIG } from "./database.js";

describe("Ancla-OFI Fase 1 — Official Kalshi Fee Rounding & Small Lots (1–3 ct)", () => {
  it("cites official Kalshi fee rounding & series API documentation URLs", () => {
    assert.equal(
      KALSHI_OFFICIAL_FEE_DOCS.feeRoundingUrl,
      "https://docs.kalshi.com/getting_started/fee_rounding"
    );
    assert.ok(
      KALSHI_OFFICIAL_FEE_DOCS.feeRoundingSections.includes("Rounding Mechanics")
    );
    assert.ok(
      KALSHI_OFFICIAL_FEE_DOCS.feeRoundingSections.includes("Fee Accumulator")
    );
    assert.equal(
      KALSHI_OFFICIAL_FEE_DOCS.seriesApiUrl,
      "https://docs.kalshi.com/api-reference/market/get-series"
    );
  });

  it("matches official Kalshi docs Worked Example 1 (FCM / Non-Direct $0.01 fill)", () => {
    // Official example from https://docs.kalshi.com/getting_started/fee_rounding:
    // Non-Direct ($0.01 precision), buy revenue = -$0.055000, model_fee = $0.00363825
    // Expected: trade_fee = $0.003639, aligned_change = -$0.060000,
    //           rounding_fee = $0.001361, net_fee = $0.005000.
    const res = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.055,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "non_direct",
      revenueUsdOverride: -0.055,
      modelFeeUsdOverride: 0.00363825,
    });

    assert.equal(res.tradeFeeUsd, 0.003639);
    assert.equal(res.alignedChangeUsd, -0.06);
    assert.equal(res.roundingFeeUsd, 0.001361);
    assert.equal(res.rebateUsd, 0);
    assert.equal(res.netFeeUsd, 0.005);
    assert.equal(res.tradeFeeMicro + res.roundingFeeMicro, res.netFeeMicro);
  });

  it("matches official Kalshi docs Worked Example 2 (3-fill Accumulator across fills)", () => {
    // Official example: Non-Direct ($0.01 precision), 3 fills each with $0.004 rounding overpayment:
    // Fill 1: carry $0.004, rebate $0
    // Fill 2: carry $0.008, rebate $0
    // Fill 3: accumulator hits $0.012 -> rebate $0.010, carry $0.002
    const acc = new KalshiOrderFeeAccumulator("non_direct");

    const f1 = acc.recordFill({
      contracts: 1,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      revenueUsdOverride: -0.5,
      modelFeeUsdOverride: 0.006, // -0.506 -> aligned -0.510 -> rounding 0.004
    });
    assert.equal(f1.roundingFeeUsd, 0.004);
    assert.equal(f1.rebateUsd, 0);
    assert.equal(f1.accumulatorCarryUsd, 0.004);

    const f2 = acc.recordFill({
      contracts: 1,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      revenueUsdOverride: -0.5,
      modelFeeUsdOverride: 0.006,
    });
    assert.equal(f2.roundingFeeUsd, 0.004);
    assert.equal(f2.rebateUsd, 0);
    assert.equal(f2.accumulatorCarryUsd, 0.008);

    const f3 = acc.recordFill({
      contracts: 1,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      revenueUsdOverride: -0.5,
      modelFeeUsdOverride: 0.006,
    });
    assert.equal(f3.roundingFeeUsd, 0.004);
    assert.equal(f3.rebateUsd, 0.01);
    assert.equal(f3.accumulatorCarryUsd, 0.002);

    const totals = acc.getOrderTotals();
    assert.equal(totals.fillCount, 3);
    assert.equal(totals.totalTradeFeeUsd, 0.018);
    assert.equal(totals.totalRoundingFeeUsd, 0.012);
    assert.equal(totals.totalRebateUsd, 0.01);
    assert.equal(totals.totalNetFeeUsd, 0.02); // Exact $0.018 + $0.002 residual
  });

  it("is immune to IEEE-754 micro-dollar drift (e.g. 1 ct @ $0.30 taker = exact $0.0147)", () => {
    const raw = computeRawModelFeeUsd({
      contracts: 1,
      priceUsd: 0.3,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
    });
    // Raw JS float is 0.014700000000000002; ceilUsdToMicro must return 14700, NOT 14701
    assert.equal(ceilUsdToMicro(raw), 14_700);
    const res = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.3,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    assert.equal(res.tradeFeeUsd, 0.0147);
    assert.equal(res.roundingFeeUsd, 0);
    assert.equal(res.netFeeUsd, 0.0147);
  });

  it("verifies small lots (1, 2, 3 contracts) for Direct ($0.0001) vs Non-Direct ($0.01), Taker & Maker", () => {
    // 1) KXBTC15M / KXETH15M / KXBTCD live API fee_type = "quadratic", fee_multiplier = 1
    // Maker fee is strictly $0.00 on "quadratic" series
    for (const c of [1, 2, 3]) {
      for (const p of [0.05, 0.25, 0.5, 0.75, 0.95]) {
        const directMaker = calculateKalshiSingleFillFee({
          contracts: c,
          priceUsd: p,
          role: "maker",
          feeType: "quadratic",
          feeMultiplier: 1,
          accountPrecision: "direct",
        });
        assert.equal(directMaker.netFeeUsd, 0);
      }
    }

    // 2) Taker on 1, 2, 3 contracts at $0.50: Direct ($0.0001) vs Non-Direct ($0.01)
    const d1 = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    const nd1 = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "non_direct",
    });
    assert.equal(d1.netFeeUsd, 0.0175); // Exact 1.75¢ on Direct Member ($0.0001)
    assert.equal(nd1.netFeeUsd, 0.02); // Rounded up to 2.00¢ on Non-Direct ($0.01)

    const d2 = calculateKalshiSingleFillFee({
      contracts: 2,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    const nd2 = calculateKalshiSingleFillFee({
      contracts: 2,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "non_direct",
    });
    assert.equal(d2.netFeeUsd, 0.035);
    assert.equal(nd2.netFeeUsd, 0.04);

    const d3 = calculateKalshiSingleFillFee({
      contracts: 3,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    const nd3 = calculateKalshiSingleFillFee({
      contracts: 3,
      priceUsd: 0.5,
      role: "taker",
      feeType: "quadratic",
      feeMultiplier: 1,
      accountPrecision: "non_direct",
    });
    assert.equal(d3.netFeeUsd, 0.0525);
    assert.equal(nd3.netFeeUsd, 0.06);

    // 3) Maker fee series ("quadratic_with_maker_fees", rate = 0.0175) on 1, 2, 3 contracts at $0.50:
    // Raw model fee = 0.004375 * C
    const dm1 = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.5,
      role: "maker",
      feeType: "quadratic_with_maker_fees",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    const ndm1 = calculateKalshiSingleFillFee({
      contracts: 1,
      priceUsd: 0.5,
      role: "maker",
      feeType: "quadratic_with_maker_fees",
      feeMultiplier: 1,
      accountPrecision: "non_direct",
    });
    assert.equal(dm1.tradeFeeUsd, 0.004375);
    assert.equal(dm1.roundingFeeUsd, 0.000025);
    assert.equal(dm1.netFeeUsd, 0.0044);
    assert.equal(ndm1.netFeeUsd, 0.01);

    const dm3 = calculateKalshiSingleFillFee({
      contracts: 3,
      priceUsd: 0.5,
      role: "maker",
      feeType: "quadratic_with_maker_fees",
      feeMultiplier: 1,
      accountPrecision: "direct",
    });
    // 3 * 0.004375 = 0.013125 -> Direct rounds to $0.0132
    assert.equal(dm3.tradeFeeUsd, 0.013125);
    assert.equal(dm3.netFeeUsd, 0.0132);
  });

  it("converges split 1+1+1 partial fills via per-order accumulator to a single 3-contract fill", () => {
    for (const precision of ["direct", "non_direct"] as const) {
      const step = precision === "direct" ? 0.0001 : 0.01;
      const single = calculateKalshiSingleFillFee({
        contracts: 3,
        priceUsd: 0.5,
        role: "maker",
        feeType: "quadratic_with_maker_fees",
        feeMultiplier: 1,
        accountPrecision: precision,
      });

      const acc = new KalshiOrderFeeAccumulator(precision);
      for (let i = 0; i < 3; i++) {
        acc.recordFill({
          contracts: 1,
          priceUsd: 0.5,
          role: "maker",
          feeType: "quadratic_with_maker_fees",
          feeMultiplier: 1,
        });
      }
      const splitTotals = acc.getOrderTotals();
      assert.ok(splitTotals.totalNetFeeUsd >= 0);
      assert.ok(
        Math.abs(splitTotals.totalNetFeeUsd - single.netFeeUsd) <= step + 1e-9,
        `Split total (${splitTotals.totalNetFeeUsd}) should match single (${single.netFeeUsd}) within 1 precision unit (${step})`
      );
    }
  });
});

describe("Ancla-OFI Fase 1 — Index Mode, Gap Watchdog, Disk Journal & Combined RAM", () => {
  it("enforces SOLO_RECOLECCION (approval_eligible=false) for 60s REST average & spot proxy", () => {
    const rest60s = resolveIndexEligibility("KALSHI_CF_BRTI_60S_AVG_REST");
    assert.equal(rest60s.index_mode, "SOLO_RECOLECCION");
    assert.equal(rest60s.approval_eligible, false);

    const spotProxy = resolveIndexEligibility("COINBASE_SPOT_PROXY");
    assert.equal(spotProxy.index_mode, "SOLO_RECOLECCION");
    assert.equal(spotProxy.approval_eligible, false);

    const real1s = resolveIndexEligibility("KALSHI_WS_CFBENCHMARKS_1S");
    assert.equal(real1s.index_mode, "BRTI_REAL");
    assert.equal(real1s.approval_eligible, true);
  });

  it("detects feed silence and computes exact affected 15m & 1h UTC window IDs", () => {
    const t0 = Date.parse("2026-12-25T17:14:50.000Z");
    const tGapCheck = Date.parse("2026-12-25T17:15:10.000Z"); // 20s silence crossing 17:15 boundary
    const tRecover = Date.parse("2026-12-25T17:15:25.000Z");

    const w15 = computeAffectedWindowIds(t0, tRecover, 15);
    assert.deepEqual(w15, [
      "2026-12-25T17:00:00.000Z",
      "2026-12-25T17:15:00.000Z",
    ]);
    const w1h = computeAffectedWindowIds(t0, tRecover, 60);
    assert.deepEqual(w1h, ["2026-12-25T17:00:00.000Z"]);

    const watchdog = new FeedGapWatchdog("boot_test_1", {
      coinbase_spot_ws: 10_000,
    });
    assert.equal(watchdog.recordTick("coinbase_spot_ws", t0), null);

    const silenceGaps = watchdog.checkSilence(tGapCheck);
    assert.equal(silenceGaps.length, 1);
    assert.equal(silenceGaps[0].resolved, false);
    assert.equal(silenceGaps[0].gap_duration_ms, 20_000);
    assert.deepEqual(silenceGaps[0].affected_windows_15m, [
      "2026-12-25T17:00:00.000Z",
      "2026-12-25T17:15:00.000Z",
    ]);

    // Second check while already in gap does not duplicate unresolved alerts
    assert.equal(watchdog.checkSilence(tGapCheck + 2_000).length, 0);

    // Recovery emits resolved gap with full duration
    const recovered = watchdog.recordTick("coinbase_spot_ws", tRecover);
    assert.ok(recovered);
    assert.equal(recovered.resolved, true);
    assert.equal(recovered.gap_duration_ms, 35_000);
  });

  it("writes NDJSON streams to disk and detects unclean restarts vs clean stops", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-fase1-test-"));
    try {
      const t1 = Date.parse("2026-12-25T18:00:00.123Z");
      const j1 = new DiskJournal(tmpDir, "boot_A");
      assert.equal(j1.open(t1, "SOLO_RECOLECCION"), null);
      j1.append({
        schema_version: ANCLA_FASE1_SCHEMA_VERSION,
        event_type: "index_tick",
        boot_id: "boot_A",
        recv_ts_ms: t1,
        exchange_ts_ms: t1 - 45,
        clock_skew_ms: 45,
        asset: "BTC",
        index_id: "BRTI_60S_AVG",
        source: "KALSHI_CF_BRTI_60S_AVG_REST",
        index_mode: "SOLO_RECOLECCION",
        approval_eligible: false,
        value: 88250.5,
        avg_60s_value: 88250.5,
        event_ticker: "KXBTC15M-TEST",
        maturity_ts_ms: t1 + 600_000,
      });
      // Intentionally DO NOT call j1.closeClean() to simulate OOM / SIGKILL crash!

      const t2 = t1 + 12_500;
      const j2 = new DiskJournal(tmpDir, "boot_B");
      const unclean = j2.open(t2, "SOLO_RECOLECCION");
      assert.ok(unclean, "Must detect unclean crash when prior state remained 'running'");
      assert.equal(unclean.previousBootId, "boot_A");
      assert.equal(unclean.downtimeMs, 12_500);
      j2.closeClean(t2 + 1_000, "SOLO_RECOLECCION");

      // Next open after closeClean() must NOT report unclean restart
      const j3 = new DiskJournal(tmpDir, "boot_C");
      assert.equal(j3.open(t2 + 5_000, "SOLO_RECOLECCION"), null);
      j3.closeClean(t2 + 6_000, "SOLO_RECOLECCION");

      const summary = readJournalSummary(tmpDir);
      assert.equal(summary.total_records, 1);
      assert.equal(summary.streams.index_tick.records, 1);
      assert.equal(summary.streams.index_tick.first_recv_ts_ms, t1);
      assert.equal(summary.state?.status, "stopped_clean");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("samples combined RAM (recorder + sibling main bot server) from /proc cleanly", () => {
    const fakeProc = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-proc-test-"));
    try {
      // Simulate sibling kalshi-bot-v2 main process (PID 4242, VmRSS 210 MB)
      const mainDir = path.join(fakeProc, "4242");
      fs.mkdirSync(mainDir);
      fs.writeFileSync(
        path.join(mainDir, "cmdline"),
        "node\0--max-old-space-size=256\0dist/server.js\0",
        "utf8"
      );
      fs.writeFileSync(
        path.join(mainDir, "status"),
        "Name:\tnode\nVmRSS:\t215040 kB\n",
        "utf8"
      );

      // Simulate unrelated process that must be ignored
      const otherDir = path.join(fakeProc, "9999");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "cmdline"), "bash\0-c\0sleep 10\0", "utf8");
      fs.writeFileSync(path.join(otherDir, "status"), "VmRSS:\t900000 kB\n", "utf8");

      const sample = sampleCombinedMemoryUsage({
        bootId: "boot_ram_test",
        maxOldSpaceMb: 64,
        renderPlanLimitMb: 512,
        procDir: fakeProc,
        ownPid: 5555,
        ownMemoryUsage: {
          rss: 50 * 1024 * 1024,
          heapTotal: 20 * 1024 * 1024,
          heapUsed: 12 * 1024 * 1024,
          external: 2 * 1024 * 1024,
          arrayBuffers: 1 * 1024 * 1024,
        },
      });

      assert.equal(sample.recorder_rss_mb, 50);
      assert.equal(sample.main_process_pid, 4242);
      assert.equal(sample.main_process_rss_mb, 210);
      assert.equal(sample.combined_rss_mb, 260);
      assert.equal(sample.headroom_mb, 252);
      assert.equal(sample.memory_status, "OK");
    } finally {
      fs.rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  it("parses Kalshi fixed-point orderbook_fp descending and bounds trade dedup set", () => {
    const parsed = parseKalshiOrderbookLevels({
      orderbook_fp: {
        yes_dollars: [
          ["0.4100", "15"],
          ["0.4600", "22.5"],
          ["0.4300", "10"],
        ],
        no_dollars: [
          ["0.5000", "8"],
          ["0.5200", "12"],
        ],
      },
    });
    assert.deepEqual(parsed.yesBids[0], [0.46, 22.5]);
    assert.deepEqual(parsed.noBids[0], [0.52, 12]);

    const bounded = new BoundedIdSet(10);
    for (let i = 0; i < 25; i++) {
      assert.equal(bounded.addIfNew(`t_${i}`), true);
    }
    assert.equal(bounded.size, 10);
    assert.equal(bounded.addIfNew("t_24"), false);

    const parsedLive = parseKalshiLiveDataEvent({
      live_data: {
        type: "crypto",
        details: {
          coin: "BTC",
          maturity_ts_ms: 1798221600000,
          timeseries: [
            { t: 1798221575000, v: 49359.1 },
            { t: 1798221576000, v: 49360.46683333335 },
          ],
        },
      },
    });
    assert.ok(parsedLive);
    assert.equal(parsedLive.coin, "BTC");
    assert.equal(parsedLive.value, 49360.46683333335);
    assert.equal(parsedLive.exchangeTsMs, 1798221576000);
    assert.equal(parsedLive.maturityTsMs, 1798221600000);
  });

  it("preserves all protected production flags on existing Kalshi 15m and Coinbase systems", () => {
    assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
    assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);
    assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
  });

  it("signs Kalshi WS auth headers with valid RSA-PSS and parses cfbenchmarks_value 1s frames", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const ts = "1798221600000";
    const headers = buildKalshiWsAuthHeaders("test-key-id", pem, "/trade-api/ws/v2", ts);
    assert.equal(headers["KALSHI-ACCESS-KEY"], "test-key-id");
    assert.equal(headers["KALSHI-ACCESS-TIMESTAMP"], ts);

    const verified = crypto.verify(
      "sha256",
      Buffer.from(`${ts}GET/trade-api/ws/v2`, "utf8"),
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      },
      Buffer.from(headers["KALSHI-ACCESS-SIGNATURE"], "base64")
    );
    assert.equal(verified, true);

    // Official Kalshi cfbenchmarks_value WS payload shape
    const tick = parseCfBenchmarksWsMessage({
      type: "cfbenchmarks_value",
      sending_ts_ms: 1710000000200,
      sid: 1,
      seq: 42,
      msg: {
        index_id: "BRTI",
        received_at: 1710000000123,
        data: JSON.stringify({
          type: "value",
          id: "BRTI",
          time: 1710000000123,
          value: "68000.12",
        }),
        avg_60s_data: { value: "68000.15" },
        last_60s_windowed_average_15min: { value: "68000.23" },
      },
    });
    assert.ok(tick);
    assert.equal(tick.asset, "BTC");
    assert.equal(tick.indexId, "BRTI");
    assert.equal(tick.value, 68000.12);
    assert.equal(tick.avg60sValue, 68000.15);
    assert.equal(tick.last60s15mAvgValue, 68000.23);
    assert.equal(tick.exchangeTsMs, 1710000000123);

    // RFC 6455 encode/decode round-trip (short & medium 16-bit payloads)
    for (const payloadStr of ["hello-kalshi", "x".repeat(300)]) {
      const encoded = encodeWsClientFrame(Buffer.from(payloadStr, "utf8"), 0x1);
      const decoded = decodeWsServerFrame(encoded);
      assert.ok(decoded);
      assert.equal(decoded.fin, true);
      assert.equal(decoded.opcode, 0x1);
      assert.equal(decoded.payload.toString("utf8"), payloadStr);
      assert.equal(decoded.bytesConsumed, encoded.length);
    }
  });

  it("rotates active NDJSON to .ndjson.gz and reads compressed summary accurately", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ancla-gzip-test-"));
    try {
      const j = new DiskJournal(tmpDir, "boot_gz", {
        rotateMaxBytes: 1024,
        compressOnClose: true,
      });
      const baseTs = Date.parse("2026-12-25T18:30:00.000Z");
      j.open(baseTs, "SOLO_RECOLECCION");
      for (let i = 0; i < 20; i++) {
        j.append({
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "index_tick",
          boot_id: "boot_gz",
          recv_ts_ms: baseTs + i * 1000,
          exchange_ts_ms: baseTs + i * 1000 - 10,
          clock_skew_ms: 10,
          asset: "BTC",
          index_id: "BRTI",
          source: "KALSHI_WS_CFBENCHMARKS_1S",
          index_mode: "BRTI_REAL",
          approval_eligible: true,
          value: 49350 + i * 0.25,
          avg_60s_value: 49350,
          event_ticker: null,
          maturity_ts_ms: null,
        });
      }
      j.closeClean(baseTs + 21_000, "BRTI_REAL");

      const summary = readJournalSummary(tmpDir);
      assert.equal(summary.total_records, 20);
      assert.ok(summary.streams.index_tick.gzip_files >= 2);
      assert.ok(summary.total_bytes < summary.total_raw_bytes);
      assert.ok(summary.compression_ratio > 1.5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("filters unchanged ticks with DeltaStateFilter and aggregates lossless 1s OFI buckets", () => {
    const filter = new DeltaStateFilter(30_000);
    assert.equal(filter.shouldEmit("k1", "sigA", 1_000), true);
    assert.equal(filter.shouldEmit("k1", "sigA", 5_000), false);
    assert.equal(filter.skippedCount, 1);
    assert.equal(filter.shouldEmit("k1", "sigB", 6_000), true);
    assert.equal(filter.shouldEmit("k1", "sigB", 36_000), true); // Heartbeat elapsed

    const agg = new TradeBucket1sAggregator();
    const t0 = 1_798_221_600_100;
    assert.equal(
      agg.ingest({
        productId: "BTC-USD",
        kind: "spot",
        side: "BUY",
        price: 50_000,
        size: 0.2,
        exchangeTsMs: t0,
        recvTsMs: t0 + 10,
        bootId: "b1",
      }),
      null
    );
    assert.equal(
      agg.ingest({
        productId: "BTC-USD",
        kind: "spot",
        side: "SELL",
        price: 50_010,
        size: 0.05,
        exchangeTsMs: t0 + 400,
        recvTsMs: t0 + 410,
        bootId: "b1",
      }),
      null
    );
    // Next second triggers flush of prior bucket
    const flushed = agg.ingest({
      productId: "BTC-USD",
      kind: "spot",
      side: "BUY",
      price: 50_020,
      size: 0.1,
      exchangeTsMs: t0 + 1_100,
      recvTsMs: t0 + 1_110,
      bootId: "b1",
    });
    assert.ok(flushed);
    assert.equal(flushed.trade_count, 2);
    assert.equal(flushed.buy_count, 1);
    assert.equal(flushed.sell_count, 1);
    assert.equal(flushed.buy_vol, 0.2);
    assert.equal(flushed.sell_vol, 0.05);
    assert.equal(flushed.signed_vol_delta, 0.15);
    assert.equal(flushed.open, 50_000);
    assert.equal(flushed.high, 50_010);
    assert.equal(flushed.low, 50_000);
    assert.equal(flushed.close, 50_010);
    assert.equal(flushed.vwap, 50_002);

    const stats = computeNumericStats([100, 120, 140]);
    assert.deepEqual(stats, { count: 3, min: 100, avg: 120, max: 140 });

    const disk = sampleDiskSpace(process.cwd());
    assert.ok(disk);
    assert.ok(disk.total_mb > 0);
    assert.ok(disk.avail_mb > 0);
  });
});
