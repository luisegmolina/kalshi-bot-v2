import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import nunjucks from "nunjucks";
import {
  DEFAULT_CONFIG,
  getConfig,
  getCredentialsSummary,
  saveConfig,
} from "./database.js";
import { sanitizeCustomPresetSettings } from "./configValidation.js";
import { KALSHI_15M_CATALOG } from "./kalshiSeries.js";
import { CAPITAL_TIERS } from "./positionSizing.js";
import { MARKET_SPECIALIZED_PROFILES, PRESETS_CFG } from "./presets.js";

test("Dual DEMO & LIVE API credentials persist independently and project onto active mode", () => {
  const uid = 9901;
  saveConfig(
    {
      mode: "demo",
      demo_api_key_id: "demo-key-alpha-1234",
      demo_private_key_pem: "-----BEGIN RSA PRIVATE KEY-----\nDEMO_SECRET_PAYLOAD\n-----END RSA PRIVATE KEY-----",
      live_api_key_id: "live-key-omega-9876",
      live_private_key_pem: "-----BEGIN RSA PRIVATE KEY-----\nLIVE_SECRET_PAYLOAD\n-----END RSA PRIVATE KEY-----",
    },
    uid
  );

  const cfgDemo = getConfig(uid);
  assert.equal(cfgDemo.mode, "demo");
  assert.equal(cfgDemo.api_key_id, "demo-key-alpha-1234");
  assert.match(cfgDemo.private_key_pem, /DEMO_SECRET_PAYLOAD/);
  assert.equal(cfgDemo.demo_api_key_id, "demo-key-alpha-1234");
  assert.equal(cfgDemo.live_api_key_id, "live-key-omega-9876");
  assert.match(cfgDemo.live_private_key_pem, /LIVE_SECRET_PAYLOAD/);

  const summary1 = getCredentialsSummary(cfgDemo);
  assert.equal(summary1.demo_configured, true);
  assert.equal(summary1.live_configured, true);
  assert.equal(summary1.active_mode, "demo");
  assert.equal(summary1.active_configured, true);

  // Saving config with blank PEM strings while switching to LIVE must keep BOTH stored keys intact
  saveConfig(
    {
      mode: "live",
      demo_api_key_id: "demo-key-alpha-1234",
      demo_private_key_pem: "",
      live_api_key_id: "live-key-omega-9876",
      live_private_key_pem: "",
    },
    uid
  );

  const cfgLive = getConfig(uid);
  assert.equal(cfgLive.mode, "live");
  assert.equal(cfgLive.api_key_id, "live-key-omega-9876");
  assert.match(cfgLive.private_key_pem, /LIVE_SECRET_PAYLOAD/);
  // Verify DEMO credentials were NOT lost
  assert.equal(cfgLive.demo_api_key_id, "demo-key-alpha-1234");
  assert.match(cfgLive.demo_private_key_pem, /DEMO_SECRET_PAYLOAD/);

  // Hot-switching back to DEMO reactivates DEMO credentials immediately
  saveConfig({ mode: "demo" }, uid);
  const cfgBackToDemo = getConfig(uid);
  assert.equal(cfgBackToDemo.mode, "demo");
  assert.equal(cfgBackToDemo.api_key_id, "demo-key-alpha-1234");
  assert.match(cfgBackToDemo.private_key_pem, /DEMO_SECRET_PAYLOAD/);
  assert.equal(cfgBackToDemo.live_api_key_id, "live-key-omega-9876");
  assert.match(cfgBackToDemo.live_private_key_pem, /LIVE_SECRET_PAYLOAD/);
});

test("Clearing one environment's API keys never erases the other environment", () => {
  const uid = 9902;
  saveConfig(
    {
      mode: "live",
      demo_api_key_id: "demo-keep-1111",
      demo_private_key_pem: "DEMO_PEM_KEEP",
      live_api_key_id: "live-clear-2222",
      live_private_key_pem: "LIVE_PEM_CLEAR",
    },
    uid
  );

  saveConfig({}, uid, { clearLiveKeys: true });
  const afterClearLive = getConfig(uid);
  const sum = getCredentialsSummary(afterClearLive);
  assert.equal(sum.live_configured, false);
  assert.equal(sum.demo_configured, true);
  assert.equal(afterClearLive.api_key_id, "");
  assert.equal(afterClearLive.demo_api_key_id, "demo-keep-1111");
  assert.equal(afterClearLive.demo_private_key_pem, "DEMO_PEM_KEEP");
});

test("Legacy single-slot API updates route cleanly per mode without cross-contaminating slots", () => {
  const uid = 9903;
  saveConfig(
    {
      mode: "demo",
      api_key_id: "legacy-demo-id",
      private_key_pem: "LEGACY_DEMO_PEM",
    },
    uid
  );
  const c1 = getConfig(uid);
  assert.equal(c1.demo_api_key_id, "legacy-demo-id");
  assert.equal(c1.live_api_key_id, "");

  // Echoing old demo key when switching mode to live must NOT copy demo key into live slot
  saveConfig(
    {
      mode: "live",
      api_key_id: c1.api_key_id,
      private_key_pem: c1.private_key_pem,
    },
    uid
  );
  const c2 = getConfig(uid);
  assert.equal(c2.mode, "live");
  assert.equal(c2.live_api_key_id, "");
  assert.equal(c2.demo_api_key_id, "legacy-demo-id");

  // Explicitly setting new live key populates live slot while preserving demo slot
  saveConfig(
    {
      mode: "live",
      api_key_id: "legacy-live-id",
      private_key_pem: "LEGACY_LIVE_PEM",
    },
    uid
  );
  const c3 = getConfig(uid);
  assert.equal(c3.api_key_id, "legacy-live-id");
  assert.equal(c3.live_api_key_id, "legacy-live-id");
  assert.equal(c3.demo_api_key_id, "legacy-demo-id");
});

test("sanitizeCustomPresetSettings strips all DEMO/LIVE API keys and mode", () => {
  const baseCfg = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    mode: "live" as const,
    api_key_id: "live-k",
    private_key_pem: "LIVE_P",
    demo_api_key_id: "demo-k",
    demo_private_key_pem: "DEMO_P",
    live_api_key_id: "live-k",
    live_private_key_pem: "LIVE_P",
  };
  const sanitized = sanitizeCustomPresetSettings(baseCfg, {
    strategy_mode: "ai_quant_hybrid",
    demo_api_key_id: "injected",
    live_private_key_pem: "injected",
  });
  assert.equal(sanitized.demo_api_key_id, undefined);
  assert.equal(sanitized.demo_private_key_pem, undefined);
  assert.equal(sanitized.live_api_key_id, undefined);
  assert.equal(sanitized.live_private_key_pem, undefined);
  assert.equal(sanitized.api_key_id, undefined);
  assert.equal(sanitized.private_key_pem, undefined);
  assert.equal(sanitized.mode, undefined);
});

test("All inline <script> blocks in index.html and server.ts (Auth + Admin i18n) compile with zero syntax errors", () => {
  const tplDir = path.join(process.cwd(), "templates");
  const njk = nunjucks.configure(tplDir, { autoescape: true, noCache: true });
  njk.addFilter("format", (_fmt: string, val: any) => String(Number(val ?? 0).toFixed(2)));
  njk.addFilter("float", (val: any) => Number(val) || 0);
  njk.addFilter("urlencode", (val: any) => encodeURIComponent(String(val ?? "")));

  const cfgSample = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    demo_api_key_id: "demo-sample-123456",
    live_api_key_id: "live-sample-654321",
  };
  const credsSummary = {
    active_mode: "demo",
    active_configured: true,
    demo_configured: true,
    live_configured: true,
    demo_api_key_id: "demo-sample-123456",
    live_api_key_id: "live-sample-654321",
    demo_key_masked: "demo-s••••3456",
    live_key_masked: "live-s••••4321",
  };

  const renderedIndex = njk.render("index.html", {
    app_version: "2.136",
    user: { id: 1, email: "admin@test.com", role: "admin" },
    sub_active: true,
    sub_days_left: null,
    cfg: cfgSample,
    creds_summary: credsSummary,
    creds_summary_json: JSON.stringify(credsSummary),
    running: false,
    balance: 250.5,
    market_info: "",
    analysis: null,
    today_spend: 0,
    trades: [],
    logs: [],
    open_positions: [],
    allow_live: true,
    plan_monthly_price: "29",
    plan_annual_price: "290",
    zelle_info: "",
    zelle_name: "",
    cashapp_tag: "",
    pay_whatsapp_url: "",
    presets_cfg: PRESETS_CFG,
    presets_json: JSON.stringify(PRESETS_CFG),
    market_profiles_cfg: MARKET_SPECIALIZED_PROFILES,
    market_profiles_json: JSON.stringify(MARKET_SPECIALIZED_PROFILES),
    capital_tiers: CAPITAL_TIERS,
    capital_tiers_json: JSON.stringify(CAPITAL_TIERS),
    active_capital_tier: "standard",
    hard_max_order_usd: 25000,
    hard_max_contracts: 25000,
    kalshi_15m_catalog: KALSHI_15M_CATALOG,
    kalshi_15m_catalog_json: JSON.stringify(KALSHI_15M_CATALOG),
    enabled_series_json: JSON.stringify(["KXBTC15M", "KXETH15M"]),
    custom_presets: [],
    custom_presets_json: "[]",
    totp_enabled: true,
  });

  // Check Dual API inputs & 1-click mode switcher exist in rendered HTML
  assert.match(renderedIndex, /id="cfg_demo_api_key_id"/);
  assert.match(renderedIndex, /id="cfg_live_api_key_id"/);
  assert.match(renderedIndex, /id="hdrModeSwitchBtn"/);
  assert.match(renderedIndex, /id="marketSpecializedSection"/);
  assert.match(renderedIndex, /id="cfg_dynamic_trades_by_volatility"/);
  assert.match(renderedIndex, /id="cfg_max_daily_trades_per_series"/);
  // Verify v2.148 sticky telemetry HUD, 6-section PC/Mobile nav & complete ES/EN i18n coverage
  assert.match(renderedIndex, /id="stickyTelemetryHud"[^>]*class="fixed top-0 left-0 right-0 lg:left-\[244px\]/);
  assert.match(renderedIndex, /id="stickyHudSpacer"/);
  assert.match(renderedIndex, /overflow-x:\s*clip/);
  assert.doesNotMatch(renderedIndex, /html,\s*body\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(renderedIndex, /id="stickyPositionsStrip"/);
  assert.match(renderedIndex, /id="stickyPosCards"/);
  const appCoreJs = fs.readFileSync(path.join(process.cwd(), "public", "app-core.js"), "utf8");
  const appLiveJs = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf8");
  const fullClientBundle = `${renderedIndex}\n${appCoreJs}\n${appLiveJs}`;

  assert.match(renderedIndex, /id="openPositionsPanel"/);
  assert.match(renderedIndex, /id="openPositionsList"/);
  assert.match(fullClientBundle, /quickCloseStickyPosition/);
  assert.match(renderedIndex, /id="hdrCountdown"/);
  assert.match(renderedIndex, /id="hdrStickyUpnl"/);
  assert.match(renderedIndex, /id="hdrBotStatusPill"/);
  assert.match(renderedIndex, /id="hdrSignalBadge"/);
  assert.match(renderedIndex, /id="mobileBottomNav"/);
  assert.match(renderedIndex, /id="nav-markets"/);
  assert.match(renderedIndex, /id="nav-logs"/);
  assert.match(fullClientBundle, /SL on Manual Orders/);
  assert.match(fullClientBundle, /15m Decided-Block Harvest/);
  assert.match(fullClientBundle, /DISCARDED LIVE/);
  assert.doesNotMatch(fullClientBundle, /Contratos Base \(1–50,000\)/);
  assert.doesNotMatch(fullClientBundle, /hdrTodaySpend/);

  // Parse every executable <script> block in rendered index.html + extracted /app-core.js & /app-live.js via vm.Script
  const scriptRegex = /<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let jsBlocksChecked = 0;
  while ((match = scriptRegex.exec(renderedIndex)) !== null) {
    const code = match[1].trim();
    if (!code) continue;
    assert.doesNotThrow(() => new vm.Script(code), "index.html inline script must have valid JS syntax");
    jsBlocksChecked++;
  }
  assert.ok(jsBlocksChecked >= 1, "Expected at least 1 executable inline JS block in index.html");
  assert.doesNotThrow(() => new vm.Script(appCoreJs, { filename: "public/app-core.js" }));
  assert.doesNotThrow(() => new vm.Script(appLiveJs, { filename: "public/app-live.js" }));

  // Also verify AUTH_I18N_SCRIPT and ADMIN_I18N_SCRIPT in server.ts have valid JS syntax
  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf8");
  const authMatch = serverSrc.match(/const AUTH_I18N_SCRIPT = `<script>([\s\S]*?)<\/script>`;/);
  const adminMatch = serverSrc.match(/const ADMIN_I18N_SCRIPT = `<script>([\s\S]*?)<\/script>`;/);
  assert.ok(authMatch, "AUTH_I18N_SCRIPT found");
  assert.ok(adminMatch, "ADMIN_I18N_SCRIPT found");
  // Unescape template-literal double-backslashes (`\\s`, `\\b`) the same way JS template strings evaluate them
  const unescapeTpl = (s: string) => s.replace(/\\\\/g, "\\");
  assert.doesNotThrow(() => new vm.Script(unescapeTpl(authMatch![1])), "AUTH_I18N_SCRIPT must compile cleanly");
  assert.doesNotThrow(() => new vm.Script(unescapeTpl(adminMatch![1])), "ADMIN_I18N_SCRIPT must compile cleanly");
});
