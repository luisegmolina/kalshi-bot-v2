import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { formatSignedCents, evaluateFreshEntryPrice } from "./executionOptimizer.js";
import {
  DEFAULT_CONFIG,
  getConfig,
  saveConfig,
  getCoinbaseConfigForClient,
  saveCoinbaseConfig,
} from "./database.js";
import { validateBotConfigInput } from "./configValidation.js";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";

test("V2.179.0: formatSignedCents never outputs duplicate +- signs", () => {
  assert.equal(formatSignedCents(7, 1), "+7.0¢");
  assert.equal(formatSignedCents(-15, 1), "-15.0¢");
  assert.equal(formatSignedCents(-0.04, 1), "0.0¢");
  assert.equal(formatSignedCents(0, 1), "0.0¢");
  assert.equal(formatSignedCents(-5, 0), "-5¢");
  assert.equal(formatSignedCents(3, 0), "+3¢");
});

test("V2.179.0: evaluateFreshEntryPrice formats negative edge and drift without +-", () => {
  const res = evaluateFreshEntryPrice({
    plannedAsk: 55,
    liveAsk: 56,
    liveBid: 54,
    minPriceCents: 42,
    maxPriceCents: 75,
    maxSpreadCents: 6,
    fairSideCents: 42.7, // ~ -15.0¢ after taker fee at 56¢
    minEdgeCents: 5,
    maxDriftCents: 2,
    maxDropCents: 5,
  });
  assert.equal(res.allowed, false);
  assert.ok(res.reason, "rejection reason must be present");
  assert.ok(!res.reason.includes("+-"), `reason must not contain "+-": ${res.reason}`);
  assert.match(res.reason, /-\d+\.\d¢/);
  assert.ok(res.reason.includes("+5.0¢"), `expected min edge formatted as +5.0¢, got: ${res.reason}`);

  const dropRes = evaluateFreshEntryPrice({
    plannedAsk: 60,
    liveAsk: 50,
    liveBid: 48,
    minPriceCents: 42,
    maxPriceCents: 75,
    maxSpreadCents: 6,
    fairSideCents: 70,
    minEdgeCents: 5,
    maxDriftCents: 2,
    maxDropCents: 5,
  });
  assert.equal(dropRes.allowed, false);
  assert.ok(dropRes.reason);
  assert.ok(!dropRes.reason.includes("+-"), `drop reason must not contain "+-": ${dropRes.reason}`);
  assert.ok(dropRes.reason.includes("-10¢"), `expected -10¢ drift, got: ${dropRes.reason}`);
});

test("V2.179.0: DEFAULT_CONFIG sets safe Kalshi entry/floor defaults and Sprint 2 flags at 0 for experimental", () => {
  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
  assert.equal(DEFAULT_CONFIG.anti_slippage_min_edge_cents, 5);
  assert.equal(DEFAULT_CONFIG.price_floor_maker_cents, 42);
  assert.equal(DEFAULT_CONFIG.price_floor_taker_cents, 50);

  // 4 experimental flags must default to 0
  assert.equal(DEFAULT_CONFIG.sprint2_phase_a_maker_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_phase_d_twap_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_calibrator_enabled, 0);
  assert.equal(DEFAULT_CONFIG.sprint2_eth_stricter_filter_enabled, 0);

  // 5 safety protection flags remain at 1
  assert.equal(DEFAULT_CONFIG.sprint2_staged_exit_enabled, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_strict_price_floor_enabled, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_isolate_gemini_exits_enabled, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_silence_demo_503_in_live, 1);
  assert.equal(DEFAULT_CONFIG.sprint2_markout_logging_enabled, 1);
});

test("V2.179.0: new Kalshi entry/floor config fields persist across saveConfig/getConfig", () => {
  const uid = 9979;
  const orig = getConfig(uid);
  const frozenContracts = orig.contracts_per_trade;
  saveConfig(
    {
      edge_min_maker_cents: 9,
      edge_min_taker_cents: 11,
      anti_slippage_min_edge_cents: 6,
      price_floor_maker_cents: 45,
      price_floor_taker_cents: 53,
    },
    uid
  );
  const saved = getConfig(uid);
  assert.equal(saved.edge_min_maker_cents, 9);
  assert.equal(saved.edge_min_taker_cents, 11);
  assert.equal(saved.anti_slippage_min_edge_cents, 6);
  assert.equal(saved.price_floor_maker_cents, 45);
  assert.equal(saved.price_floor_taker_cents, 53);
  assert.equal(saved.contracts_per_trade, frozenContracts);
});

test("V2.179.0: validateBotConfigInput enforces safe ranges and cross-field constraints", () => {
  const base = {
    series_ticker: "KXBTC15M",
    strategy_mode: "smart_15m_automaton",
    rsi_oversold: 30,
    rsi_overbought: 70,
    min_price_cents: 42,
    max_price_cents: 75,
    min_minutes_left: 2,
    max_minutes_left: 12,
    min_atr_pct: 0.05,
    max_atr_pct: 2.0,
    max_spread_cents: 6,
    min_edge_cents: 5,
    tp_cents: 12,
    sl_cents: 18,
    contracts_per_trade: 3,
    kelly_fraction: 0.25,
    poll_interval_sec: 1.0,
    max_trades_per_market: 2,
    max_daily_trades_per_series: 18,
    max_daily_spend_usd: 50,
    max_daily_loss_usd: 25,
    max_daily_profit_usd: 50,
    maker_timeout_sec: 15,
    reentry_cooldown_sec: 60,
    ai_min_confidence: 65,
    trade_start_hour: 0,
    trade_end_hour: 23,
    edge_min_maker_cents: 7,
    edge_min_taker_cents: 8,
    anti_slippage_min_edge_cents: 5,
    price_floor_maker_cents: 42,
    price_floor_taker_cents: 50,
  };
  assert.equal(validateBotConfigInput(base), null);
  assert.ok(validateBotConfigInput({ ...base, anti_slippage_min_edge_cents: -1 }));
  assert.ok(validateBotConfigInput({ ...base, edge_min_maker_cents: 45 }));
  assert.ok(validateBotConfigInput({ ...base, edge_min_taker_cents: -2 }));
  assert.ok(validateBotConfigInput({ ...base, price_floor_maker_cents: 55, price_floor_taker_cents: 50 }));
  assert.ok(validateBotConfigInput({ ...base, price_floor_maker_cents: 0 }));
  assert.ok(validateBotConfigInput({ ...base, price_floor_taker_cents: 99 }));
});

test("V2.179.0: getCoinbaseConfigForClient redacts CDP secrets completely", () => {
  const uid = 9978;
  saveCoinbaseConfig(
    uid,
    {
      cdp_key_name: "organizations/test-org/apiKeys/secret-key-id-9999",
      cdp_private_key_pem: "-----BEGIN EC PRIVATE KEY-----\nSECRET_MATERIAL\n-----END EC PRIVATE KEY-----",
      mode: "paper",
    },
    { durableSync: false }
  );
  const safe = getCoinbaseConfigForClient(uid) as Record<string, unknown>;
  assert.equal(safe.has_credentials, true);
  assert.equal("cdp_private_key_pem" in safe, false);
  assert.equal("cdp_key_name" in safe, false);
  assert.ok(!JSON.stringify(safe).includes("SECRET_MATERIAL"));
  assert.equal(safe.mode, "paper");
});

test("V2.179.0: UI separates 5 main tabs, isolates API secrets in view-apis, hides idle Radar 1:30, and moves sound controls", () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), "templates/index.html"), "utf8");
  const cbPartial = fs.readFileSync(path.resolve(process.cwd(), "templates/partials/crypto-portfolio.html"), "utf8");

  // Strictly 5 top-level tabs inside <nav aria-label="Navegación principal">
  const navMatch = html.match(/<nav[^>]*aria-label="Navegación principal"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(navMatch, "main sidebar nav must exist");
  const navInner = navMatch[1];
  const topTabs = [...navInner.matchAll(/class="nav-btn\b/g)];
  assert.equal(topTabs.length, 5, `expected exactly 5 top-level sidebar tabs, found ${topTabs.length}`);
  for (const id of ["nav-command", "nav-coinbase", "nav-analytics", "nav-config", "nav-apis"]) {
    assert.ok(navInner.includes(`id="${id}"`), `sidebar missing ${id}`);
  }

  // Extract view-config and view-apis sections
  const cfgStart = html.indexOf('<section id="view-config"');
  const apisStart = html.indexOf('<section id="view-apis"');
  const includeIdx = html.indexOf('{% include "partials/crypto-portfolio.html" %}');
  assert.ok(cfgStart > 0 && apisStart > cfgStart && includeIdx > apisStart);
  const viewConfigHtml = html.slice(cfgStart, apisStart);
  const viewApisHtml = html.slice(apisStart, includeIdx);

  // Secret inputs live ONLY in view-apis, never in view-config or crypto-portfolio partial
  for (const secretId of [
    "cfg_demo_api_key_id",
    "cfg_demo_private_key_pem",
    "cfg_live_api_key_id",
    "cfg_live_private_key_pem",
    "cbCredentialsForm",
    "cbInputKeyName",
    "cbInputKeyPem",
    "cfg_telegram_bot_token",
    "apisWsStatusBadge",
    "apisRestLatencyTxt",
    "apisActiveEnvBadge",
  ]) {
    assert.ok(viewApisHtml.includes(`id="${secretId}"`), `view-apis missing ${secretId}`);
    assert.ok(!viewConfigHtml.includes(`id="${secretId}"`), `view-config must not contain ${secretId}`);
    assert.ok(!cbPartial.includes(`id="${secretId}"`), `crypto-portfolio.html must not duplicate ${secretId}`);
  }

  // view-config keeps hidden mode field, 5 new Kalshi inputs, readonly contracts, Coinbase drawer, Sprint 2 drawer, and moved sound buttons
  for (const cfgId of [
    "cfg_mode_hidden",
    "cfg_edge_min_maker_cents",
    "cfg_edge_min_taker_cents",
    "cfg_anti_slippage_min_edge_cents",
    "cfg_price_floor_maker_cents",
    "cfg_price_floor_taker_cents",
    "cfg_sprint2_eth_stricter_filter_enabled",
    "cfgCoinbaseDrawer",
    "cbCfgAdxS1",
    "cbCfgAdxS2",
    "cbCfgTrailR",
    "cfgSprint2Drawer",
    "cfgAlertsDrawer",
    "btnEndgameSoundToggle",
  ]) {
    assert.ok(viewConfigHtml.includes(`id="${cfgId}"`), `view-config missing ${cfgId}`);
  }
  assert.match(viewConfigHtml, /id="cfg_contracts_per_trade"[^>]*readonly/);
  assert.ok(viewConfigHtml.includes("playEndgameRadarChime(true)"), "sound test button must live in view-config");

  // Radar 1:30 panel starts hidden and has no sound controls inside it
  const radarStart = html.indexOf('<div id="endgameRadarPanel"');
  assert.ok(radarStart > 0);
  const radarBlock = html.slice(radarStart, html.indexOf('<details id="riskShieldsDrawer"'));
  assert.match(radarBlock, /id="endgameRadarPanel"[^>]*class="[^"]*\bhidden\b/);
  assert.ok(!radarBlock.includes("btnEndgameSoundToggle"), "sound toggle must be removed from radar panel");
  assert.ok(!radarBlock.includes("playEndgameRadarChime"), "sound test button must be removed from radar panel");

  // Version sync across all manifests
  const versionTxt = fs.readFileSync(path.resolve(process.cwd(), "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  assert.equal(versionTxt, "2.184.0");
  assert.equal(pkg.version, "2.184.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.184.0");
});

test("V2.180.0: app-crypto-portfolio.js defines setTxt at module scope and loads cleanly with zero ReferenceError", async () => {
  const vm = await import("node:vm");
  const code = fs.readFileSync(path.resolve(process.cwd(), "public/app-crypto-portfolio.js"), "utf8");

  // Verify setTxt is declared before syncCoinbaseHeaderBadges (never shadowed solely inside renderOverviewUi)
  const defIdx = code.indexOf("function setTxt(id, val)");
  const useIdx = code.indexOf('setTxt("cbPaperDaysBadge"');
  assert.ok(defIdx > 0, "setTxt must be defined as a module-scope function in app-crypto-portfolio.js");
  assert.ok(defIdx < useIdx, "setTxt must be defined before syncCoinbaseHeaderBadges calls it");

  // Execute the script in a minimal DOM sandbox and invoke startCoinbaseEngine error sync path
  const elements = new Map<string, { textContent: string; className: string; classList: { toggle: () => void; add: () => void; remove: () => void; contains: () => boolean }; value: string; innerHTML: string; disabled: boolean; style: Record<string, string>; addEventListener: () => void; setAttribute: () => void; querySelector: () => null }>();
  const makeEl = () => ({
    textContent: "",
    className: "",
    value: "",
    innerHTML: "",
    disabled: false,
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    querySelector: () => null,
  });
  for (const id of ["cbModeBadge", "cbEngineRunBadge", "cbPaperDaysBadge", "btnCbStart", "btnCbStop"]) {
    elements.set(id, makeEl());
  }

  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Promise,
    Error,
    Intl,
    document: {
      activeElement: null,
      getElementById: (id: string) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    window: {
      addEventListener: () => {},
      location: { pathname: "/" },
      showToast: () => {},
      LANG: "es",
    },
    fetch: async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        ok: false,
        error: "Bloqueado",
        mode: "live",
        paper_days_completed: 2.5,
        paper_days_calendar: 2.5,
        paper_days_running: 1.2,
        coinbase_config: {
          mode: "live",
          paper_days_completed: 2.5,
          paper_days_calendar: 2.5,
          paper_days_running: 1.2,
          min_paper_days_before_live: 7,
        },
        status: {
          running: false,
          mode: "live",
          paperDaysCompleted: 2.5,
          paperDaysCalendar: 2.5,
          paperDaysRunning: 1.2,
          minPaperDaysRequired: 7,
        },
      }),
    }),
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(code, sandbox, { filename: "public/app-crypto-portfolio.js" });
  assert.ok(sandbox.window.CryptoPortfolioUI, "CryptoPortfolioUI must mount cleanly");
  await sandbox.window.CryptoPortfolioUI.startCoinbaseEngine();
  assert.equal(
    elements.get("cbPaperDaysBadge")?.textContent,
    "Paper: 2.5 / 7 días (cal: 2.5d · motor: 1.2d)"
  );
  assert.match(elements.get("cbModeBadge")?.textContent || "", /LIVE/i);
});
