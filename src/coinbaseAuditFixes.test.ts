import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildCdpPermissionsSummary,
  buildStrategyValidationSummary,
  computeCfmMarginFeasibility,
} from "./coinbaseMarginFeasibility.js";
import {
  buildCoinbaseAnalyticsReport,
  resolveCoinbaseAnalyticsCapitalBase,
} from "./coinbaseMarketAnalytics.js";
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

  // V2.177.0: s1-/s2- nowrap, Chicago date nowrap, no broken ⛶ glyph, Base Paper badge & Paper warn slot, OHLC nowrap spans
  assert.ok(partialHtml.includes('whitespace-nowrap shrink-0">s1- / s2-</span>'));
  assert.ok(portfolioJs.includes('Lunes Chicago: <span class="whitespace-nowrap">'));
  assert.equal(indexHtml.includes("⛶"), false);
  assert.ok(partialHtml.includes('id="cbAnCapitalBaseBadge"'));
  assert.ok(partialHtml.includes('id="cbCfmMarginPaperWarn"'));
  const appLiveJs = fs.readFileSync(path.resolve(process.cwd(), "public/app-live.js"), "utf8");
  assert.ok(appLiveJs.includes('whitespace-nowrap mr-2"><span class="text-slate-500">H</span>'));
});

test("V2.177.0: dynamic CFM recalculation marks LISTO PARA VALIDAR EN LIVE only when margin + risk pass, and reminds on negative Paper history", () => {
  const proRules = getPresetRulesById("pro_profitable");
  assert.ok(proRules);
  const rules = {
    s1: { ...proRules.s1, riskPerTradePct: 0.0125, maxRoundingRiskOvershoot: 1.5 },
    s2: { ...proRules.s2, maxTotalRiskPct: 0.005 },
  };
  const prices = { BTC: 90_000, ETH: 3_000, SOL: 150 };

  // Intermediate deposit: $350 total ($157.50 S1 / $105 S2) -> ETH fits overnight ($72.38) and passes S1 risk ($144),
  // NOT S2 risk ($280), while BTC/SOL still fail overnight/risk.
  const repPartial = computeCfmMarginFeasibility({
    availableMarginUsd: 350,
    marginSource: "cfm_margin",
    s1CapitalUsd: 157.5,
    s2CapitalUsd: 105,
    rules,
    prices,
    priceSource: "live_book",
    paperTradesCount: 4,
    paperNetPnlUsd: -15.36,
  });
  assert.equal(repPartial.overallStatus, "MARGIN_WARNING");
  assert.equal(repPartial.canOpenAnyLivePositionSafely, true);
  assert.ok(repPartial.headlineEs.includes("LISTO PARA VALIDAR EN LIVE"));
  assert.deepEqual(
    repPartial.readyForLiveContracts.map((rc) => `${rc.asset}:${rc.strategies.join("/")}`),
    ["ETH:S1"]
  );
  assert.ok(repPartial.paperPerformanceWarningEs?.includes("4 trades"));
  assert.ok(repPartial.paperPerformanceWarningEs?.includes("-$15.36"));
  assert.ok(repPartial.warningMessageEs?.includes("-$15.36"));

  const ethPartial = repPartial.contracts.find((c) => c.asset === "ETH")!;
  const btcPartial = repPartial.contracts.find((c) => c.asset === "BTC")!;
  assert.equal(ethPartial.readyForLiveValidationS1, true);
  assert.equal(ethPartial.readyForLiveValidationS2, false);
  assert.equal(btcPartial.readyForLiveValidationAny, false);

  // Larger deposit: $2,500 total ($1,125 S1 / $750 S2) -> BTC/ETH/SOL cover overnight + S1, only BTC/ETH cover S2 ($804 BTC S2)
  const repLarge = computeCfmMarginFeasibility({
    availableMarginUsd: 2_500,
    marginSource: "cfm_margin",
    s1CapitalUsd: 1_125,
    s2CapitalUsd: 750,
    rules,
    prices,
    priceSource: "live_book",
    paperTradesCount: 4,
    paperNetPnlUsd: -15.36,
  });
  assert.equal(repLarge.canOpenAnyLivePositionSafely, true);
  assert.deepEqual(repLarge.readyForLiveAssetsS1, ["BTC", "ETH", "SOL"]);
  assert.deepEqual(repLarge.readyForLiveAssetsS2, ["ETH", "SOL"]);
  assert.ok(repLarge.paperPerformanceWarningEs?.includes("-$15.36"));

  // Full coverage ($3,000 -> S1 $1,350 / S2 $900) -> overallStatus OK + still shows negative Paper reminder
  const repFull = computeCfmMarginFeasibility({
    availableMarginUsd: 3_000,
    marginSource: "cfm_margin",
    s1CapitalUsd: 1_350,
    s2CapitalUsd: 900,
    rules,
    prices,
    priceSource: "live_book",
    paperTradesCount: 4,
    paperNetPnlUsd: -15.36,
  });
  assert.equal(repFull.overallStatus, "OK");
  assert.ok(repFull.headlineEs.startsWith("LISTO PARA VALIDAR EN LIVE:"));
  assert.ok(repFull.warningMessageEs?.includes("-$15.36"));
});

test("V2.177.0: Analítica Pro Coinbase separates Base Paper ($5,250) from Base Real Coinbase in LIVE without $100 floor", () => {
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
      exit_price: 91500,
      notional_usd: 900,
      pnl_usd: -15.36,
      fee_usd: 0.3,
      funding_usd: 0,
      realized_r: -0.5,
      exit_reason: "HARD_STOP",
      created_at: "2026-12-20T10:00:00.000Z",
    },
  ];

  const baseAll = resolveCoinbaseAnalyticsCapitalBase({
    modeFilter: "all",
    paperTotalCapitalUsd: 7000,
    s1Pct: 45,
    s2Pct: 30,
    realCoinbaseBalanceUsd: 325.4,
    realBalanceSource: "cfm_margin",
  });
  assert.equal(baseAll.mode, "paper");
  assert.equal(baseAll.label, "Base Paper");
  assert.equal(baseAll.initialCapitalUsd, 5250);
  assert.equal(baseAll.realCoinbaseBalanceUsd, 325.4);

  const basePaper = resolveCoinbaseAnalyticsCapitalBase({
    modeFilter: "paper",
    paperTotalCapitalUsd: 7000,
    s1Pct: 45,
    s2Pct: 30,
    realCoinbaseBalanceUsd: 325.4,
  });
  assert.equal(basePaper.label, "Base Paper");
  assert.equal(basePaper.initialCapitalUsd, 5250);

  const repPaper = buildCoinbaseAnalyticsReport({
    trades,
    initialCapitalUsd: basePaper.initialCapitalUsd,
    modeFilter: "paper",
  });
  assert.equal(repPaper.summary.initialCapitalUsd, 5250);
  assert.equal(repPaper.summary.currentEquityUsd, 5234.64);

  // LIVE uses exact real balance without any $100 floor (even for small balances like $48.78 or $0)
  const baseLiveSmall = resolveCoinbaseAnalyticsCapitalBase({
    modeFilter: "live",
    paperTotalCapitalUsd: 7000,
    s1Pct: 45,
    s2Pct: 30,
    realCoinbaseBalanceUsd: 48.78,
  });
  assert.equal(baseLiveSmall.mode, "live_real");
  assert.equal(baseLiveSmall.label, "Base Real Coinbase");
  assert.equal(baseLiveSmall.initialCapitalUsd, 48.78);

  const baseLiveZero = resolveCoinbaseAnalyticsCapitalBase({
    modeFilter: "live",
    paperTotalCapitalUsd: 7000,
    s1Pct: 45,
    s2Pct: 30,
    realCoinbaseBalanceUsd: 0,
  });
  assert.equal(baseLiveZero.initialCapitalUsd, 0);

  const repLiveZero = buildCoinbaseAnalyticsReport({
    trades,
    initialCapitalUsd: baseLiveZero.initialCapitalUsd,
    modeFilter: "live",
  });
  assert.equal(repLiveZero.summary.initialCapitalUsd, 0);
  assert.equal(repLiveZero.summary.tradesCount, 0);

  // LIVE with newly deposited funds ($325.40) uses $325.40 directly
  const baseLiveDeposited = resolveCoinbaseAnalyticsCapitalBase({
    modeFilter: "live",
    paperTotalCapitalUsd: 7000,
    s1Pct: 45,
    s2Pct: 30,
    realCoinbaseBalanceUsd: 325.4,
  });
  assert.equal(baseLiveDeposited.initialCapitalUsd, 325.4);
});
