import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  applyActualExitToShadowRecord,
  classifyHoldShadowPriceBucket,
  computeHoldToSettlementSummary,
  computeVirtualHoldToSettlementPnl,
  createHoldToSettlementShadowRecord,
  extractHoldShadowAsset,
  HOLD_SHADOW_MIN_SAMPLE_SIZE,
  MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS,
  resolveVirtualSettlementOnShadowRecord,
  type HoldToSettlementShadowRecord,
} from "./holdToSettlementShadow.js";
import {
  appendHoldToSettlementShadowRecord,
  DEFAULT_COINBASE_USER_CONFIG,
  DEFAULT_CONFIG,
  getConfig,
  getHoldToSettlementShadowRecords,
  getMemoryDiagnostics,
  getPendingHoldToSettlementShadowTickers,
  pruneDatabaseCaches,
  recordActualExitForHoldToSettlementShadow,
  resetInMemoryDbForTest,
  resolveHoldToSettlementOutcomeForAllUsers,
  resolveMlDatasetOutcome,
  saveConfig,
} from "./database.js";
import {
  buildExportableConfigPayload,
  CONFIG_BACKUP_APP_VERSION,
  parseImportedConfigPayload,
} from "./configBackup.js";
import { kalshiRoundedFeeCentsPerContract } from "./sprint2Engines.js";

const ROOT = process.cwd();

test("V2.190.0 #1: Paired A vs B PnL calculation respects exact Maker (1.75%) and Taker (7%) fees and $1/$0 settlement", () => {
  // Case A: YES @ 60¢ Maker, 3 contracts, official outcome YES ($1.00)
  const makerFee = kalshiRoundedFeeCentsPerContract(60, 3, true).totalRoundedFeeUsd;
  const winYes = computeVirtualHoldToSettlementPnl({
    side: "yes",
    entryPriceCents: 60,
    contracts: 3,
    entryExecType: "maker",
    outcomeYes: 1,
  });
  assert.equal(winYes.virtualWon, true);
  assert.equal(winYes.settlementCents, 100);
  assert.equal(winYes.costUsd, 1.8);
  assert.equal(winYes.payoutUsd, 3);
  assert.equal(winYes.entryFeeUsd, makerFee);
  assert.equal(winYes.netPnlUsd, Number((3 - 1.8 - makerFee).toFixed(4)));

  // Case B: NO @ 64¢ Taker, 3 contracts, official outcome YES (NO loses -> $0.00)
  const takerFee = kalshiRoundedFeeCentsPerContract(64, 3, false).totalRoundedFeeUsd;
  const loseNo = computeVirtualHoldToSettlementPnl({
    side: "no",
    entryPriceCents: 64,
    contracts: 3,
    entryExecType: "taker",
    outcomeYes: 1,
  });
  assert.equal(loseNo.virtualWon, false);
  assert.equal(loseNo.settlementCents, 0);
  assert.equal(loseNo.costUsd, 1.92);
  assert.equal(loseNo.payoutUsd, 0);
  assert.equal(loseNo.entryFeeUsd, takerFee);
  assert.equal(loseNo.netPnlUsd, Number((0 - 1.92 - takerFee).toFixed(4)));
  assert.ok(takerFee > makerFee, "Taker 7% fee must exceed Maker 1.75% fee");

  // Case C: NO @ 57¢ Maker, 3 contracts, official outcome NO (outcomeYes = 0 -> NO wins $1.00)
  const noWin = computeVirtualHoldToSettlementPnl({
    side: "no",
    entryPriceCents: 57,
    contracts: 3,
    entryExecType: "maker",
    outcomeYes: 0,
  });
  assert.equal(noWin.virtualWon, true);
  assert.equal(noWin.settlementCents, 100);
  assert.ok(noWin.netPnlUsd > 1.25);
});

test("V2.190.0 #2: Detects premature SL exits, computes breakdowns (Asset, Exit Type, Price Bucket), and warns when n < 50", () => {
  // 1) BTC 62¢ YES Maker: stopped out via SL @ 44¢ (-$0.60), BUT market settled YES ($1.00) -> PREMATURE SL!
  let r1 = createHoldToSettlementShadowRecord({
    mode: "live",
    ticker: "KXBTC15M-26DEC241015-15",
    side: "yes",
    entryPriceCents: 62,
    contracts: 3,
    entryExecType: "maker",
    ivRvRatio: 1.85,
    pRaw: 0.71,
    pUsed: 0.69,
  });
  r1 = applyActualExitToShadowRecord(r1, {
    exitType: "SL",
    exitPriceCents: 44,
    closedContracts: 3,
    pnlUsd: -0.6,
    feesUsd: 0.06,
  });
  r1 = resolveVirtualSettlementOnShadowRecord(r1, 1);
  assert.equal(r1.is_premature_sl, true);
  assert.equal(r1.asset, "BTC");
  assert.equal(r1.price_bucket, "60¢–69¢");
  assert.ok((r1.delta_b_minus_a_usd ?? 0) > 1.6, "Holding to $1.00 beat premature SL by >$1.60");

  // 2) ETH 55¢ NO Maker: stopped out via SL @ 38¢ (-$0.56), AND market settled YES (NO lost $0.00) -> SL SAVED MONEY!
  let r2 = createHoldToSettlementShadowRecord({
    mode: "live",
    ticker: "KXETH15M-26DEC241030-30",
    side: "no",
    entryPriceCents: 55,
    contracts: 3,
    entryExecType: "maker",
    ivRvRatio: 1.42,
    pRaw: 0.65,
    pUsed: 0.65,
  });
  r2 = applyActualExitToShadowRecord(r2, {
    exitType: "SL",
    exitPriceCents: 38,
    closedContracts: 3,
    pnlUsd: -0.56,
    feesUsd: 0.05,
  });
  r2 = resolveVirtualSettlementOnShadowRecord(r2, 1); // YES won -> NO lost
  assert.equal(r2.is_premature_sl, false);
  assert.equal(r2.asset, "ETH");
  assert.equal(r2.price_bucket, "50¢–59¢");
  assert.ok((r2.delta_b_minus_a_usd ?? 0) < -1.0, "SL protected capital versus -$1.65 full loss");

  // 3) BTC 72¢ YES Maker: HARVEST @ 94¢ (+$0.64), market settled YES ($1.00, +$0.83)
  let r3 = createHoldToSettlementShadowRecord({
    mode: "live",
    ticker: "KXBTC15M-26DEC241045-45",
    side: "yes",
    entryPriceCents: 72,
    contracts: 3,
    entryExecType: "maker",
    ivRvRatio: 1.15,
    pRaw: 0.81,
    pUsed: 0.8,
  });
  r3 = applyActualExitToShadowRecord(r3, {
    exitType: "HARVEST",
    exitPriceCents: 94,
    closedContracts: 3,
    pnlUsd: 0.64,
    feesUsd: 0.02,
  });
  r3 = resolveVirtualSettlementOnShadowRecord(r3, 1);
  assert.equal(r3.price_bucket, "70¢+");
  assert.equal(r3.is_premature_sl, false);

  // 4) ETH 65¢ YES Maker: held to SETTLE (won $1.00) -> A and B identical (delta = 0)
  let r4 = createHoldToSettlementShadowRecord({
    mode: "live",
    ticker: "KXETH15M-26DEC241100-00",
    side: "yes",
    entryPriceCents: 65,
    contracts: 3,
    entryExecType: "maker",
  });
  r4 = resolveVirtualSettlementOnShadowRecord(r4, 1, { alsoCloseUnclosedAsSettle: true });
  assert.equal(r4.actual_exit_type, "SETTLE");
  assert.equal(r4.delta_b_minus_a_usd, 0);

  const summary = computeHoldToSettlementSummary([r1, r2, r3, r4], { mode: "live" });
  assert.equal(summary.n, 4);
  assert.equal(summary.min_sample_size, HOLD_SHADOW_MIN_SAMPLE_SIZE);
  assert.equal(summary.sample_insufficient, true);
  assert.ok(summary.sample_warning_es && summary.sample_warning_es.includes("insuficiente"));

  // Premature SL: 1 of 2 SL trades won at settlement -> 50.0%
  assert.equal(summary.sl_total_settled, 2);
  assert.equal(summary.premature_sl_count, 1);
  assert.equal(summary.premature_sl_pct, 50.0);

  // Delta (B - A) matches virtual - actual
  assert.equal(
    summary.delta_b_minus_a_usd,
    Number((summary.virtual_hold.net_pnl_usd - summary.actual.net_pnl_usd).toFixed(2))
  );

  // Breakdowns present and accurate
  const btcRow = summary.by_asset.find((x) => x.key === "BTC");
  const ethRow = summary.by_asset.find((x) => x.key === "ETH");
  assert.equal(btcRow?.n, 2);
  assert.equal(ethRow?.n, 2);

  const slRow = summary.by_exit_type.find((x) => x.key === "SL");
  const harvestRow = summary.by_exit_type.find((x) => x.key === "HARVEST");
  const settleRow = summary.by_exit_type.find((x) => x.key === "SETTLE");
  assert.equal(slRow?.n, 2);
  assert.equal(slRow?.premature_sl_pct, 50.0);
  assert.equal(harvestRow?.n, 1);
  assert.equal(settleRow?.n, 1);
  assert.equal(settleRow?.delta_b_minus_a_usd, 0);

  assert.equal(summary.by_price_bucket.find((x) => x.key === "50¢–59¢")?.n, 1);
  assert.equal(summary.by_price_bucket.find((x) => x.key === "60¢–69¢")?.n, 2);
  assert.equal(summary.by_price_bucket.find((x) => x.key === "70¢+")?.n, 1);

  // Sample warning clears once n >= 50
  const fiftyPairs: HoldToSettlementShadowRecord[] = Array.from({ length: 50 }, (_, idx) => {
    let rec = createHoldToSettlementShadowRecord({
      mode: "live",
      ticker: `KXBTC15M-SAMPLE-${idx}`,
      side: "yes",
      entryPriceCents: 60,
      contracts: 3,
      entryExecType: "maker",
    });
    rec = resolveVirtualSettlementOnShadowRecord(rec, idx % 3 === 0 ? 0 : 1, { alsoCloseUnclosedAsSettle: true });
    return rec;
  });
  const bigSummary = computeHoldToSettlementSummary(fiftyPairs, { mode: "live" });
  assert.equal(bigSummary.n, 50);
  assert.equal(bigSummary.sample_insufficient, false);
  assert.equal(bigSummary.sample_warning_es, null);
});

test("V2.190.0 #3: DB persistence, ML settlement bridge, bounded memory cap (600), and aggressive RSS prune (<=300)", () => {
  resetInMemoryDbForTest();
  assert.equal(extractHoldShadowAsset("KXBTC15M-26DEC241200-00"), "BTC");
  assert.equal(extractHoldShadowAsset("KXETH15M-26DEC241200-00"), "ETH");
  assert.equal(classifyHoldShadowPriceBucket(46), "<50¢");
  assert.equal(classifyHoldShadowPriceBucket(55), "50¢–59¢");
  assert.equal(classifyHoldShadowPriceBucket(66), "60¢–69¢");
  assert.equal(classifyHoldShadowPriceBucket(75), "70¢+");

  // 1) Append trade -> record early SL exit -> resolve via resolveMlDatasetOutcome bridge
  const pastClose = new Date(Date.now() - 60_000).toISOString();
  appendHoldToSettlementShadowRecord(
    1,
    createHoldToSettlementShadowRecord({
      mode: "live",
      ticker: "KXBTC15M-26DEC241215-15",
      side: "yes",
      entryPriceCents: 61,
      contracts: 3,
      entryExecType: "maker",
      closeTime: pastClose,
      orderId: "ord-h2s-1",
    })
  );
  // Pending tickers includes past-close unsettled ticker
  assert.deepEqual(getPendingHoldToSettlementShadowTickers(1, 5), ["KXBTC15M-26DEC241215-15"]);

  const exitRecorded = recordActualExitForHoldToSettlementShadow(1, {
    mode: "live",
    ticker: "KXBTC15M-26DEC241215-15",
    side: "yes",
    exitType: "SL",
    exitPriceCents: 43,
    closedContracts: 3,
    pnlUsd: -0.58,
    feesUsd: 0.04,
  });
  assert.equal(exitRecorded, true);

  // Calling resolveMlDatasetOutcome automatically settles Hold-to-Settlement Shadow arm (B)
  resolveMlDatasetOutcome("KXBTC15M-26DEC241215-15", 1, "kalshi_settlement");
  const afterResolve = getHoldToSettlementShadowRecords(1);
  assert.equal(afterResolve.length, 1);
  assert.equal(afterResolve[0].actual_closed, true);
  assert.equal(afterResolve[0].actual_exit_type, "SL");
  assert.equal(afterResolve[0].virtual_settled, true);
  assert.equal(afterResolve[0].virtual_won, true);
  assert.equal(afterResolve[0].is_premature_sl, true);
  assert.equal(getPendingHoldToSettlementShadowTickers(1, 5).length, 0);

  // 2) Verify bounded memory cap (MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS = 600) & aggressive prune (<= 300)
  for (let i = 0; i < MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS + 80; i++) {
    appendHoldToSettlementShadowRecord(
      1,
      createHoldToSettlementShadowRecord({
        mode: "live",
        ticker: `KXETH15M-CAP-${i}`,
        side: "no",
        entryPriceCents: 58,
        contracts: 3,
        entryExecType: "maker",
      })
    );
  }
  assert.equal(getHoldToSettlementShadowRecords(1).length, MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS);
  assert.equal(getMemoryDiagnostics().collections.hold_to_settlement_shadow, MAX_HOLD_TO_SETTLEMENT_SHADOW_RECORDS);

  const pruned = pruneDatabaseCaches(true);
  assert.ok(pruned >= 300);
  assert.equal(getHoldToSettlementShadowRecords(1).length, 300);
  assert.equal(getMemoryDiagnostics().collections.hold_to_settlement_shadow, 300);

  // Explicit resolver works cleanly for multi-user isolation
  resolveHoldToSettlementOutcomeForAllUsers("KXETH15M-CAP-679", 0, {
    resolutionSource: "kalshi_market_result",
    alsoCloseUnclosedAsSettle: true,
    userId: 1,
  });
  const latest = getHoldToSettlementShadowRecords(1).find((r) => r.ticker === "KXETH15M-CAP-679");
  assert.equal(latest?.virtual_settled, true);
  assert.equal(latest?.actual_exit_type, "SETTLE");

  resetInMemoryDbForTest();
});

test("V2.190.0 #4: Config flag default=1, backup/validation parity, Bitácora UI placement, version 2.190.0, and strict safety invariants", () => {
  resetInMemoryDbForTest();
  // Feature flag defaults to 1 (strictly Shadow-only)
  assert.equal(DEFAULT_CONFIG.hold_to_settlement_shadow_enabled, 1);

  saveConfig({ hold_to_settlement_shadow_enabled: 0 }, 1);
  assert.equal(getConfig(1).hold_to_settlement_shadow_enabled, 0);

  const exported = buildExportableConfigPayload(getConfig(1), []);
  assert.equal(exported.config.hold_to_settlement_shadow_enabled, 0);
  const imported = parseImportedConfigPayload(exported, { user_id: 1, ...DEFAULT_CONFIG });
  assert.equal(imported.ok, true);
  if (imported.ok) {
    assert.equal(imported.configPatch.hold_to_settlement_shadow_enabled, 0);
  }

  // UI template checks: card exists inside Bitácora & Historial and config control exists
  const html = fs.readFileSync(path.join(ROOT, "templates/index.html"), "utf8");
  assert.ok(html.includes('id="holdToSettlementShadowPanel"'));
  assert.ok(html.includes('id="h2sSampleWarnBanner"'));
  assert.ok(html.includes('id="h2sKpiPremSl"'));
  assert.ok(html.includes('id="h2sByAssetTbody"'));
  assert.ok(html.includes('id="h2sByExitTbody"'));
  assert.ok(html.includes('id="h2sByBucketTbody"'));
  assert.ok(html.includes('id="cfg_hold_to_settlement_shadow_enabled"'));

  // Version sync across all manifests
  const versionTxt = fs.readFileSync(path.join(ROOT, "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const cfgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "public/kalshi-config-ganadora-btc-eth-24x7.json"), "utf8"));
  assert.equal(versionTxt, "2.192.0");
  assert.equal(pkg.version, "2.192.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.192.0");
  assert.equal(cfgJson.app_version, "2.192.0");

  // Strict safety invariants untouched
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.stopped_by_user, false);
  assert.equal(DEFAULT_CONFIG.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
  assert.equal(DEFAULT_CONFIG.anti_slippage_min_edge_cents, 5);
  resetInMemoryDbForTest();
});
