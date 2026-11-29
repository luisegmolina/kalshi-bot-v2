import test from "node:test";
import assert from "node:assert/strict";
import {
  canAdminDemoShadowOpenEntry,
  createAdminDemoRuntimeConfig,
  createAdminQuietDemoProfile,
} from "./adminAdaptiveProfile.js";
import { DEFAULT_CONFIG, type BotConfig } from "./database.js";

test("Admin Demo worker uses only Demo credentials without changing the saved LIVE selection", () => {
  const liveCfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    mode: "live",
    live_api_key_id: "live-key",
    live_private_key_pem: "live-private-key",
    demo_api_key_id: "demo-key",
    demo_private_key_pem: "demo-private-key",
    api_key_id: "live-key",
    private_key_pem: "live-private-key",
  };
  const demoRuntimeCfg = createAdminDemoRuntimeConfig(liveCfg);

  assert.ok(demoRuntimeCfg);
  assert.equal(demoRuntimeCfg.mode, "demo");
  assert.equal(demoRuntimeCfg.api_key_id, "demo-key");
  assert.equal(demoRuntimeCfg.private_key_pem, "demo-private-key");
  assert.equal(demoRuntimeCfg.live_api_key_id, "live-key");
  assert.equal(liveCfg.mode, "live");
  assert.equal(liveCfg.api_key_id, "live-key");
});

test("Admin Demo worker refuses to start without a separate Demo credential pair", () => {
  const cfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    mode: "live",
    api_key_id: "live-key",
    private_key_pem: "live-private-key",
  };

  assert.equal(createAdminDemoRuntimeConfig(cfg), null);
});

test("parallel Demo entries are allowed only outside the specialized schedule", () => {
  assert.equal(canAdminDemoShadowOpenEntry(true, "demo", 6, 7, 18), true);
  assert.equal(canAdminDemoShadowOpenEntry(true, "demo", 7, 7, 18), false);
  assert.equal(canAdminDemoShadowOpenEntry(true, "live", 6, 7, 18), false);
  assert.equal(canAdminDemoShadowOpenEntry(false, "demo", 6, 7, 18), false);
});

test("quiet Demo profile applies small order, position, and daily loss caps", () => {
  const cfg: BotConfig = {
    user_id: 1,
    ...DEFAULT_CONFIG,
    mode: "demo",
    demo_api_key_id: "demo-key-kept",
    live_api_key_id: "live-key-kept",
    max_daily_loss_usd: 50,
    max_daily_spend_usd: 60,
    max_daily_profit_usd: 480,
    max_order_usd: 40,
    order_size_usd: 30,
    order_size_pct: 3,
    kelly_fraction: 0.2,
    max_total_open_positions: 4,
  };
  const quiet = createAdminQuietDemoProfile(cfg);

  assert.equal(quiet.mode, "demo");
  assert.equal(quiet.demo_api_key_id, "demo-key-kept");
  assert.equal(quiet.live_api_key_id, "live-key-kept");
  assert.equal(quiet.max_daily_loss_usd, 15);
  assert.equal(quiet.max_daily_spend_usd, 30);
  assert.equal(quiet.max_daily_profit_usd, 30);
  assert.equal(quiet.min_edge_cents, 9);
  assert.equal(quiet.max_spread_cents, 3);
  assert.equal(quiet.order_size_pct, 1);
  assert.equal(quiet.order_size_usd, 10);
  assert.equal(quiet.max_order_usd, 10);
  assert.equal(quiet.kelly_fraction, 0.1);
  assert.equal(quiet.max_total_open_positions, 1);
  assert.equal(quiet.trade_start_hour, 0);
  assert.equal(quiet.trade_end_hour, 23);
});
