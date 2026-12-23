import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  DEFAULT_COINBASE_USER_CONFIG,
  getConfig,
  saveConfig,
  saveCustomPreset,
  deleteCustomPreset,
} from "./database.js";
import { CONFIG_BACKUP_APP_VERSION, EXPORTABLE_CONFIG_KEYS } from "./configBackup.js";
import { sanitizeCustomPresetSettings } from "./configValidation.js";

const ROOT = process.cwd();
const INDEX_HTML = fs.readFileSync(path.join(ROOT, "templates/index.html"), "utf8");
const CRYPTO_PARTIAL_HTML = fs.readFileSync(path.join(ROOT, "templates/partials/crypto-portfolio.html"), "utf8");
const APP_LIVE_JS = fs.readFileSync(path.join(ROOT, "public/app-live.js"), "utf8");
const APP_CORE_JS = fs.readFileSync(path.join(ROOT, "public/app-core.js"), "utf8");

test("V2.185.0: 100% of EXPORTABLE_CONFIG_KEYS appear in view-config, syncFormFromConfig, and collectConfigParamsFromForm", () => {
  const viewConfigMatch = INDEX_HTML.match(/id="view-config"[\s\S]*?(?=<section[^>]+id="view-)/);
  assert.ok(viewConfigMatch, "view-config section must exist");
  const viewConfigHtml = viewConfigMatch[0];

  const syncMatch = APP_LIVE_JS.match(/function syncFormFromConfig\(c\)[\s\S]*?\n    \}/);
  assert.ok(syncMatch, "syncFormFromConfig must exist");
  const syncBody = syncMatch[0];

  const collectMatch = APP_LIVE_JS.match(/function collectConfigParamsFromForm\(\)[\s\S]*?\n    \}/);
  assert.ok(collectMatch, "collectConfigParamsFromForm must exist");
  const collectBody = collectMatch[0];

  const missingInView: string[] = [];
  const missingInSync: string[] = [];
  const missingInCollect: string[] = [];

  for (const key of EXPORTABLE_CONFIG_KEYS) {
    const hasControl = new RegExp(`(id="cfg_${key}"|name="${key}")`).test(viewConfigHtml);
    if (!hasControl) missingInView.push(key);
    if (!new RegExp(`\\b${key}\\b`).test(syncBody)) missingInSync.push(key);
    if (!new RegExp(`\\b${key}\\b`).test(collectBody)) missingInCollect.push(key);
  }

  assert.deepEqual(missingInView, [], `Keys missing from view-config: ${missingInView.join(", ")}`);
  assert.deepEqual(missingInSync, [], `Keys missing from syncFormFromConfig: ${missingInSync.join(", ")}`);
  assert.deepEqual(missingInCollect, [], `Keys missing from collectConfigParamsFromForm: ${missingInCollect.join(", ")}`);

  // Ensure previously hidden technical inputs are now visible controls with cfg_* IDs
  assert.ok(viewConfigHtml.includes('id="cfg_side"'), "cfg_side must be visible in view-config");
  assert.ok(viewConfigHtml.includes('id="cfg_rsi_oversold"'), "cfg_rsi_oversold must be visible in view-config");
  assert.ok(viewConfigHtml.includes('id="cfg_rsi_overbought"'), "cfg_rsi_overbought must be visible in view-config");
  assert.ok(viewConfigHtml.includes('id="cfg_scale_out_50_enabled"'), "cfg_scale_out_50_enabled must exist");
  assert.ok(viewConfigHtml.includes('id="cfg_trailing_equity_lock_enabled"'), "cfg_trailing_equity_lock_enabled must exist");
  assert.ok(viewConfigHtml.includes('id="cfg_trailing_lock_activate_usd"'), "cfg_trailing_lock_activate_usd must exist");
  assert.ok(viewConfigHtml.includes('id="cfg_trailing_lock_keep_pct"'), "cfg_trailing_lock_keep_pct must exist");
  assert.ok(viewConfigHtml.includes('id="cfg_macro_news_pause_enabled"'), "cfg_macro_news_pause_enabled must exist");
  assert.ok(viewConfigHtml.includes('id="cfg_blocked_hours_by_series"'), "cfg_blocked_hours_by_series must exist");
});

test("V2.185.0: getConfig deep-clones blocked_hours_by_series and saveConfig sanitizes invalid series/hours", () => {
  const uid = 98185;
  saveConfig(
    {
      blocked_hours_by_series: {
        KXBTC15M: [3, 1, 3, -2, 25, 1.5 as any],
        INVALID_SERIES: [2, 4],
      },
    },
    uid
  );

  const first = getConfig(uid);
  assert.deepEqual(first.blocked_hours_by_series, { KXBTC15M: [1, 3] });

  // Mutating the returned object must NOT corrupt cached config
  const blocked = first.blocked_hours_by_series as Record<string, number[]>;
  blocked.KXBTC15M.push(22);
  blocked.KXETH15M = [5];

  const second = getConfig(uid);
  assert.deepEqual(second.blocked_hours_by_series, { KXBTC15M: [1, 3] });
});

test("V2.185.0: custom presets preserve edge/floor/anti-slippage, weekend_auto_schedule, and blocked_hours_by_series", () => {
  const uid = 98186;
  const preset = saveCustomPreset(uid, "Audit V2.185 Preset", "Full parity check", {
    edge_min_maker_cents: 9,
    edge_min_taker_cents: 10,
    anti_slippage_min_edge_cents: 6,
    price_floor_maker_cents: 44,
    price_floor_taker_cents: 52,
    weekend_auto_schedule: 0,
    blocked_hours_by_series: { KXBTC15M: [2, 4] },
  });

  try {
    assert.equal(preset.settings.edge_min_maker_cents, 9);
    assert.equal(preset.settings.edge_min_taker_cents, 10);
    assert.equal(preset.settings.anti_slippage_min_edge_cents, 6);
    assert.equal(preset.settings.price_floor_maker_cents, 44);
    assert.equal(preset.settings.price_floor_taker_cents, 52);
    assert.equal(preset.settings.weekend_auto_schedule, 0);
    assert.deepEqual(preset.settings.blocked_hours_by_series, { KXBTC15M: [2, 4] });

    const sanitized = sanitizeCustomPresetSettings(getConfig(uid), preset.settings);
    assert.equal(sanitized.edge_min_maker_cents, 9);
    assert.equal(sanitized.edge_min_taker_cents, 10);
    assert.equal(sanitized.anti_slippage_min_edge_cents, 6);
    assert.equal(sanitized.price_floor_maker_cents, 44);
    assert.equal(sanitized.price_floor_taker_cents, 52);
    assert.equal(sanitized.weekend_auto_schedule, 0);
    assert.deepEqual(sanitized.blocked_hours_by_series, { KXBTC15M: [2, 4] });
  } finally {
    deleteCustomPreset(preset.id, uid);
  }
});

test("V2.185.0: zero duplicate DOM IDs across templates and every view-* section is directly reachable from #appSidebar", () => {
  const combined = `${INDEX_HTML}\n${CRYPTO_PARTIAL_HTML}`;
  const ids = [...combined.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const counts = new Map<string, number>();
  for (const id of ids) {
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  assert.deepEqual(duplicates, [], `Duplicate DOM IDs found: ${duplicates.join(", ")}`);

  const sidebarMatch = INDEX_HTML.match(/<aside id="appSidebar"[\s\S]*?<\/aside>/);
  assert.ok(sidebarMatch, "appSidebar must exist");
  const sidebarHtml = sidebarMatch[0];

  const expectedViews = [
    "command",
    "strategies",
    "analytics",
    "config",
    "apis",
    "portfolio",
    "coinbase",
    "coinbase-charts",
    "coinbase-analytics",
  ];
  for (const view of expectedViews) {
    assert.ok(combined.includes(`id="view-${view}"`), `Section view-${view} must exist`);
    assert.ok(
      sidebarHtml.includes(`switchView('${view}')`),
      `Sidebar must include direct navigation button for view '${view}'`
    );
  }

  assert.ok(INDEX_HTML.includes('id="cfgQuickNav"'), "Config tab must expose quick section navigator");
  assert.ok(APP_CORE_JS.includes("function scrollToConfigSection("), "scrollToConfigSection helper must exist");
});

test("V2.185.0: production guardrails preserved (version 2.185.0 synced, edge_min & lot sizes untouched, Coinbase stays PAPER)", () => {
  const versionTxt = fs.readFileSync(path.join(ROOT, "version.txt"), "utf8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(versionTxt, "2.187.0");
  assert.equal(pkg.version, "2.187.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.187.0");

  assert.equal(DEFAULT_CONFIG.edge_min_maker_cents, 7);
  assert.equal(DEFAULT_CONFIG.edge_min_taker_cents, 8);
  assert.equal(DEFAULT_CONFIG.anti_slippage_min_edge_cents, 5);
  assert.equal(DEFAULT_CONFIG.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.order_size_pct, 4);
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
});
