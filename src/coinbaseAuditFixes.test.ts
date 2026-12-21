import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildCdpPermissionsSummary,
  buildStrategyValidationSummary,
  computeCfmMarginFeasibility,
} from "./coinbaseMarginFeasibility.js";
import { buildCoinbaseAnalyticsReport } from "./coinbaseMarketAnalytics.js";
import { getPresetRulesById } from "./coinbaseRulesConfig.js";
import type { CoinbaseTradeRecord } from "./database.js";

test("CFM margin feasibility with $48.78 available margin blocks 1 ct safely at BTC ~$45k (snapshot) and BTC ~$90k", () => {
  const proRules = getPresetRulesById("pro_profitable");
  assert.ok(proRules, "pro_profitable preset should exist");

  // Case A: User's observed snapshot notional BTC ~$450.30 ($45,030 BTC), ETH ~$2,500, SOL ~$150
  const repSnap = computeCfmMarginFeasibility({
    availableMarginUsd: 48.78,
    marginSource: "cfm_margin",
    s1CapitalUsd: 21.95, // 45% of $48.78
    s2CapitalUsd: 14.63, // 30% of $48.78
    rules: {
      s1: { ...proRules.s1, riskPerTradePct: 0.0125, maxRoundingRiskOvershoot: 1.5 },
      s2: { ...proRules.s2, maxTotalRiskPct: 0.005 },
    },
    prices: { BTC: 45_030, ETH: 2_500, SOL: 150 },
    priceSource: "live_book",
  });

  assert.equal(repSnap.availableMarginUsd, 48.78);
  const btcSnap = repSnap.contracts.find((c) => c.asset === "BTC")!;
  const ethSnap = repSnap.contracts.find((c) => c.asset === "ETH")!;
  const solSnap = repSnap.contracts.find((c) => c.asset === "SOL")!;

  // At $45,030 BTC: notional $450.30, intraday 10% = $45.03 (fits $48.78), overnight Long 21.025% = $94.68 (does NOT fit)
  assert.equal(btcSnap.notionalPerCtUsd, 450.3);
  assert.equal(btcSnap.intradayMarginPerCtUsd, 45.03);
  assert.equal(btcSnap.fitsIntradayMargin, true);
  assert.equal(btcSnap.fitsOvernightLong, false);
  assert.equal(btcSnap.status, "SOLO_INTRADAY");
  assert.equal(btcSnap.fitsS1RiskRule, false);
  assert.equal(btcSnap.fitsS2RiskRule, false);

  // ETH at $2,500 -> notional $250, intraday 10% = $25 (fits), overnight Long 24.125% = $60.31 (does NOT fit)
  assert.equal(ethSnap.intradayMarginPerCtUsd, 25);
  assert.equal(ethSnap.fitsIntradayMargin, true);
  assert.equal(ethSnap.fitsOvernightLong, false);
  assert.equal(ethSnap.status, "SOLO_INTRADAY");

  // SOL at $150 -> notional $750, intraday 20% = $150 (does NOT fit)
  assert.equal(solSnap.intradayMarginPerCtUsd, 150);
  assert.equal(solSnap.fitsIntradayMargin, false);
  assert.equal(solSnap.status, "INSUFICIENTE_MARGEN");

  assert.equal(repSnap.overallStatus, "BLOCKED_INSUFFICIENT_MARGIN");
  assert.equal(repSnap.canOpenAnyLivePositionSafely, false);
  assert.ok(repSnap.warningMessageEs && repSnap.warningMessageEs.includes("$48.78"));
  assert.ok(repSnap.recommendedMinLiveCapitalLongOnlyUsd > 48.78);
  assert.ok(repSnap.recommendedMinLiveCapitalS1Usd > 100);
  assert.ok(repSnap.recommendedMinLiveCapitalS2Usd > 100);

  // Case B: Realistic BTC ~$90,000, ETH ~$3,000, SOL ~$150 -> only ETH fits intraday ($30), none overnight
  const rep90k = computeCfmMarginFeasibility({
    availableMarginUsd: 48.78,
    marginSource: "cfm_margin",
    s1CapitalUsd: 21.95,
    s2CapitalUsd: 14.63,
    rules: {
      s1: { ...proRules.s1, riskPerTradePct: 0.0125, maxRoundingRiskOvershoot: 1.5 },
      s2: { ...proRules.s2, maxTotalRiskPct: 0.005 },
    },
    prices: { BTC: 90_000, ETH: 3_000, SOL: 150 },
    priceSource: "live_book",
  });
  assert.deepEqual(rep90k.assetsFittingIntraday, ["ETH"]);
  assert.deepEqual(rep90k.assetsFittingOvernightLong, []);
  assert.equal(rep90k.overallStatus, "BLOCKED_INSUFFICIENT_MARGIN");
});

test("buildCoinbaseAnalyticsReport accurately syncs the 4 real [PAPER] trades (-$15.36 net, 2W/2L)", () => {
  const trades: CoinbaseTradeRecord[] = [
    {
      id: 1,
      user_id: 1,
      mode: "paper",
      system: "S1",
      asset: "BTC",
      product_id: "BIP-20DEC30-CDE",
      client_order_id: "s1-btc-1",
      side: "LONG",
      contracts: 1,
      entry_price: 90000,
      exit_price: 93034,
      notional_usd: 900,
      pnl_usd: 30.34,
      fee_usd: 0.3,
      funding_usd: 0,
      realized_r: 1.85,
      exit_reason: "TP_LIMIT",
      created_at: "2026-12-18T10:00:00.000Z",
    },
    {
      id: 2,
      user_id: 1,
      mode: "paper",
      system: "S1",
      asset: "ETH",
      product_id: "ETP-20DEC30-CDE",
      client_order_id: "s1-eth-2",
      side: "LONG",
      contracts: 1,
      entry_price: 3000,
      exit_price: 3287.5,
      notional_usd: 300,
      pnl_usd: 28.75,
      fee_usd: 0.3,
      funding_usd: 0,
      realized_r: 1.62,
      exit_reason: "TRAIL_STOP",
      created_at: "2026-12-18T16:00:00.000Z",
    },
    {
      id: 3,
      user_id: 1,
      mode: "paper",
      system: "S2",
      asset: "BTC",
      product_id: "BIP-20DEC30-CDE",
      client_order_id: "s2-btc-3",
      side: "LONG",
      contracts: 1,
      entry_price: 91000,
      exit_price: 87302,
      notional_usd: 910,
      pnl_usd: -36.98,
      fee_usd: 0.3,
      funding_usd: 0,
      realized_r: -1.0,
      exit_reason: "HARD_STOP",
      created_at: "2026-12-19T12:00:00.000Z",
    },
    {
      id: 4,
      user_id: 1,
      mode: "paper",
      system: "S2",
      asset: "SOL",
      product_id: "SLP-20DEC30-CDE",
      client_order_id: "s2-sol-4",
      side: "LONG",
      contracts: 1,
      entry_price: 150,
      exit_price: 142.51,
      notional_usd: 750,
      pnl_usd: -37.47,
      fee_usd: 0.3,
      funding_usd: 0,
      realized_r: -1.02,
      exit_reason: "HARD_STOP",
      created_at: "2026-12-20T09:00:00.000Z",
    },
  ];

  // Mode ALL
  const allReport = buildCoinbaseAnalyticsReport({
    trades,
    initialCapitalUsd: 48.78,
    modeFilter: "all",
    assetFilter: "ALL",
  });
  assert.equal(allReport.summary.tradesCount, 4);
  assert.equal(allReport.summary.winsCount, 2);
  assert.equal(allReport.summary.lossesCount, 2);
  assert.equal(allReport.summary.winRatePct, 50);
  assert.equal(allReport.summary.netPnlUsd, -15.36);
  assert.equal(allReport.summary.initialCapitalUsd, 48.78);
  assert.deepEqual(allReport.modeCounts, { all: 4, paper: 4, live: 0 });
  assert.equal(allReport.equityCurve.length, 4);

  // Mode PAPER (including case normalization)
  const mixedCaseTrades = trades.map((t) => ({ ...t, mode: "PAPER" as any }));
  const paperReport = buildCoinbaseAnalyticsReport({
    trades: mixedCaseTrades,
    initialCapitalUsd: 48.78,
    modeFilter: "paper",
    assetFilter: "ALL",
  });
  assert.equal(paperReport.summary.tradesCount, 4);
  assert.equal(paperReport.summary.netPnlUsd, -15.36);

  // Mode LIVE shows 0 trades BUT exposes modeCounts.paper === 4 for mismatch banner
  const liveReport = buildCoinbaseAnalyticsReport({
    trades,
    initialCapitalUsd: 48.78,
    modeFilter: "live",
    assetFilter: "ALL",
  });
  assert.equal(liveReport.summary.tradesCount, 0);
  assert.deepEqual(liveReport.modeCounts, { all: 4, paper: 4, live: 0 });
});

test("CDP permissions summary and S1/S2 validation labels remain consistent and non-contradictory", () => {
  const permsOk = buildCdpPermissionsSummary({
    hasCredentials: true,
    maskedKeyName: "org/.../key1",
    permissionsVerified: true,
    canTransferBlocked: false,
    liveCanView: true,
    liveCanTrade: true,
    liveCanTransfer: false,
  });
  assert.equal(permsOk.status, "OK");
  assert.equal(permsOk.canView, true);
  assert.equal(permsOk.canTrade, true);
  assert.equal(permsOk.canTransfer, false);

  const permsBlocked = buildCdpPermissionsSummary({
    hasCredentials: true,
    maskedKeyName: "org/.../key2",
    permissionsVerified: false,
    canTransferBlocked: true,
    liveCanView: true,
    liveCanTrade: true,
    liveCanTransfer: true,
  });
  assert.equal(permsBlocked.status, "BLOCKED_TRANSFER");

  // Preset with OOS claim vs unvalidated real account must clearly distinguish theoretical vs account
  const valPaper = buildStrategyValidationSummary({
    system: "S1",
    presetId: "pro_profitable",
    presetName: "Rentable 24/7 Pro (Validado OOS)",
    empiricalOosPassed: false,
    empiricalOosLabel: "NO VALIDADO",
    accountLiveValidated: false,
    paperDaysCompleted: 19.49,
    minPaperDaysRequired: 7,
    mode: "paper",
  });
  assert.equal(valPaper.presetHasOosClaim, true);
  assert.equal(valPaper.badgeLabel, "PAPER OK · SIN VALIDAR LIVE");
  assert.equal(valPaper.badgeTone, "sky");
  assert.ok(valPaper.presetTagEs.includes("OOS: OK"));
  assert.ok(valPaper.accountTagEs.includes("19.49/7d"));

  const valLive = buildStrategyValidationSummary({
    system: "S2",
    presetId: "pro_profitable",
    presetName: "Rentable 24/7 Pro (Validado OOS)",
    empiricalOosPassed: false,
    accountLiveValidated: true,
    paperDaysCompleted: 19.49,
    minPaperDaysRequired: 7,
    mode: "live",
  });
  assert.equal(valLive.badgeLabel, "CUENTA: VALIDADO LIVE");
  assert.equal(valLive.badgeTone, "emerald");
});

test("UI templates remove broken ↻ glyph, align S2 short checkbox, avoid hydration flash defaults, and unwrap BRTI legend", () => {
  const partialHtml = fs.readFileSync(
    path.resolve(process.cwd(), "templates/partials/crypto-portfolio.html"),
    "utf8"
  );
  const indexHtml = fs.readFileSync(path.resolve(process.cwd(), "templates/index.html"), "utf8");
  const portfolioJs = fs.readFileSync(
    path.resolve(process.cwd(), "public/app-crypto-portfolio.js"),
    "utf8"
  );
  const chartsJs = fs.readFileSync(
    path.resolve(process.cwd(), "public/app-coinbase-pro-charts.js"),
    "utf8"
  );

  // Zero Unicode ↻ glyphs (rendered as ▯ on Android fonts)
  assert.equal(partialHtml.includes("↻"), false);
  assert.equal(portfolioJs.includes("↻"), false);
  assert.equal(chartsJs.includes("↻"), false);

  // S2 Short checkbox aligned right next to label (justify-start gap-2)
  assert.ok(partialHtml.includes('justify-start gap-2 text-slate-300 cursor-pointer">\n          <input type="checkbox" id="cbToggleS2Short"'));

  // Stale hydration flash placeholders removed
  assert.equal(partialHtml.includes("Paper: 0.0 / 7 días"), false);
  assert.equal(partialHtml.includes("ADX &gt;= 23"), false);
  assert.equal(partialHtml.includes("Lun–Vie 07:00–22:00 UTC"), false);
  assert.equal(partialHtml.includes(">Sin configurar</span>"), false);

  // New margin feasibility & CDP permissions panels + analytics mismatch hint exist
  assert.ok(partialHtml.includes('id="cbCfmMarginPanel"'));
  assert.ok(partialHtml.includes('id="cbCdpPermsStrip"'));
  assert.ok(partialHtml.includes('id="cbAnModeMismatchHint"'));

  // Centro de Mando BRTI legend wraps cleanly without horizontal clipping
  const legendLine = indexHtml.split("\n").find((l) => l.includes('id="chartLegend"')) || "";
  assert.ok(legendLine.includes("whitespace-normal"));
  assert.equal(legendLine.includes("whitespace-nowrap"), false);
});
