import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { BotConfig } from "./database.js";
import {
  buildExportableConfigPayload,
  buildWinningConfigBackupPayload,
  CONFIG_BACKUP_SCHEMA,
  FORBIDDEN_BACKUP_KEYS,
  MAX_IMPORT_PAYLOAD_BYTES,
  parseImportedConfigPayload,
  WINNING_BTC_ETH_CONFIG_SETTINGS,
} from "./configBackup.js";
import { validateBotConfigInput } from "./configValidation.js";

function makeSampleConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    user_id: 42,
    mode: "live",
    api_key_id: "secret-live-key-id",
    private_key_pem: "-----BEGIN PRIVATE KEY-----\nSUPERSECRET\n-----END PRIVATE KEY-----",
    demo_api_key_id: "secret-demo-key-id",
    demo_private_key_pem: "-----BEGIN PRIVATE KEY-----\nDEMOSECRET\n-----END PRIVATE KEY-----",
    live_api_key_id: "secret-live-key-id",
    live_private_key_pem: "-----BEGIN PRIVATE KEY-----\nLIVESECRET\n-----END PRIVATE KEY-----",
    series_ticker: "KXBTC15M",
    strategy_mode: "ai_quant_hybrid",
    side: "yes",
    rsi_overbought: 70,
    rsi_oversold: 30,
    min_price_cents: 40,
    max_price_cents: 68,
    min_minutes_left: 4.5,
    max_minutes_left: 12.5,
    contracts_per_trade: 4,
    max_daily_spend_usd: 100,
    max_trades_per_market: 2,
    max_daily_trades_per_series: 12,
    dynamic_trades_by_volatility: 1,
    poll_interval_sec: 5,
    tp_cents: 18,
    sl_cents: 16,
    min_edge_cents: 7,
    max_spread_cents: 3,
    use_kelly: 1,
    kelly_fraction: 0.25,
    min_atr_pct: 0.04,
    max_atr_pct: 0.35,
    max_daily_loss_usd: 20,
    max_daily_profit_usd: 50,
    reentry_cooldown_sec: 90,
    maker_entry: 0,
    maker_timeout_sec: 12,
    trade_start_hour: 0,
    trade_end_hour: 23,
    auto_running: 1,
    stopped_by_user: 0,
    auto_schedule_start: 1,
    settlements_since_ts: "2026-12-01T00:00:00Z",
    prob_model: "ensemble",
    ai_min_confidence: 72,
    ntfy_topic: "my-private-ntfy-topic",
    auto_select_profile: 0,
    admin_adaptive_mode: 0,
    admin_strategy_override: "",
    multi_series_scan: 1,
    enabled_series: ["KXBTC15M", "KXETH15M"],
    max_total_open_positions: 3,
    sizing_mode: "pct_balance",
    order_size_pct: 3,
    order_size_usd: 15,
    max_order_usd: 25,
    liquidity_guard_mode: "cap_to_book",
    max_book_impact_cents: 1,
    manual_pos_sl_mode: "hold_settlement",
    strike_shield_enabled: 1,
    auto_endgame_harvest: 1,
    endgame_size_mult: 1.5,
    scale_out_50_enabled: 0,
    trailing_equity_lock_enabled: 1,
    trailing_lock_activate_usd: 15,
    trailing_lock_keep_pct: 70,
    macro_news_pause_enabled: 1,
    smart_maker_first_enabled: 1,
    btc_lead_lag_enabled: 1,
    theta_cliff_stop_enabled: 1,
    streak_accelerator_enabled: 0,
    runner_smart_harvest_enabled: 1,
    midround_gamma_shield_enabled: 1,
    midround_min_minutes: 4.5,
    midround_min_strike_atr: 0.3,
    copilot_endgame_only: 0,
    auto_scale_daily_locks: 0,
    pre_endgame_discount_enabled: 0,
    winner_endgame_addons_enabled: 0,
    elastic_tp_enabled: 0,
    endgame_maker_snipe_enabled: 1,
    blocked_hours_by_series: { KXBTC15M: [3, 4] },
    telegram_bot_token: "123456:ABC-SECRET-TELEGRAM-TOKEN",
    telegram_chat_id: "999888777",
    weekend_auto_schedule: 1,
    ml_model_enabled: 0,
    parity_arb_enabled: 1,
    parity_arb_max_combined_cents: 95,
    parity_arb_allocation_pct: 15,
    overnight_guard_enabled: 1,
    ...overrides,
  };
}

test("buildExportableConfigPayload strips all credentials, mode, alerts, and runtime flags", () => {
  const cfg = makeSampleConfig();
  const payload = buildExportableConfigPayload(cfg, [
    {
      name: "Mi Perfil BTC",
      description: "Prueba segura",
      settings: {
        ...cfg,
        tp_cents: 20,
      },
    },
  ]);

  assert.equal(payload.schema, CONFIG_BACKUP_SCHEMA);
  const jsonText = JSON.stringify(payload);
  assert.ok(!jsonText.includes("SUPERSECRET"), "private_key_pem must never appear in export");
  assert.ok(!jsonText.includes("secret-live-key-id"), "api_key_id must never appear in export");
  assert.ok(!jsonText.includes("ABC-SECRET-TELEGRAM-TOKEN"), "telegram_bot_token must never appear in export");
  assert.ok(!jsonText.includes("my-private-ntfy-topic"), "ntfy_topic must never appear in export");

  for (const forbiddenKey of FORBIDDEN_BACKUP_KEYS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(payload.config, forbiddenKey),
      false,
      `Forbidden key ${forbiddenKey} leaked into exported config`
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(payload.custom_presets[0].settings, forbiddenKey),
      false,
      `Forbidden key ${forbiddenKey} leaked into exported custom preset`
    );
  }

  assert.deepEqual(payload.config.enabled_series, ["KXBTC15M", "KXETH15M"]);
  assert.deepEqual(payload.config.blocked_hours_by_series, { KXBTC15M: [3, 4] });
});

test("parseImportedConfigPayload restores valid wrapped backup and preserves secrets & mode", () => {
  const current = makeSampleConfig({ mode: "live", tp_cents: 12, sl_cents: 18 });
  const incoming = {
    schema: CONFIG_BACKUP_SCHEMA,
    label: "Backup Produccion",
    config: {
      series_ticker: "KXBTC15M",
      enabled_series: ["KXBTC15M", "KXETH15M"],
      strategy_mode: "ai_quant_hybrid",
      prob_model: "ensemble",
      tp_cents: 18,
      sl_cents: 14,
      min_edge_cents: 8,
      max_daily_loss_usd: 12,
      // Attempt to overwrite forbidden fields — must be stripped silently
      mode: "demo",
      api_key_id: "attacker-key",
      private_key_pem: "attacker-pem",
      telegram_bot_token: "attacker-tg",
      admin_strategy_override: "bypass",
      auto_endgame_harvest: 0,
    },
    custom_presets: [
      {
        name: "Preset Importado",
        description: "Test",
        settings: {
          series_ticker: "KXETH15M",
          strategy_mode: "ai_quant_hybrid",
          tp_cents: 17,
          sl_cents: 14,
          api_key_id: "should-not-persist",
        },
      },
    ],
  };

  const result = parseImportedConfigPayload(incoming, current, {
    isAdmin: false,
    restoreCustomPresets: true,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.configPatch.tp_cents, 18);
  assert.equal(result.configPatch.sl_cents, 14);
  assert.equal(result.configPatch.min_edge_cents, 8);
  assert.equal(result.configPatch.max_daily_loss_usd, 12);
  assert.equal(result.configPatch.auto_endgame_harvest, 1);
  assert.equal(result.customPresets.length, 1);
  assert.equal(result.customPresets[0].name, "Preset Importado");

  for (const forbiddenKey of FORBIDDEN_BACKUP_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(result.configPatch, forbiddenKey), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result.customPresets[0].settings, forbiddenKey), false);
  }
});

test("parseImportedConfigPayload rejects malicious, corrupted, out-of-range, and admin-locked payloads", () => {
  const current = makeSampleConfig();

  // 1. Prototype pollution
  const protoPayload = JSON.parse('{"schema":"kalshi-quant-config-v1","config":{"tp_cents":18,"__proto__":{"polluted":true}}}');
  const protoRes = parseImportedConfigPayload(protoPayload, current);
  assert.equal(protoRes.ok, false);

  // 2. Unsupported schema
  const badSchema = parseImportedConfigPayload({ schema: "unknown-v99", config: { tp_cents: 18 } }, current);
  assert.equal(badSchema.ok, false);

  // 3. Empty / unrelated JSON
  const unrelated = parseImportedConfigPayload({ foo: "bar", baz: 123 }, current);
  assert.equal(unrelated.ok, false);

  // 4. Corrupted numeric field
  const badNum = parseImportedConfigPayload({ config: { tp_cents: "not-a-number" } }, current);
  assert.equal(badNum.ok, false);

  // 5. Out-of-range SL for ai_quant_hybrid (bounds 10..22)
  const badSl = parseImportedConfigPayload(
    { config: { strategy_mode: "ai_quant_hybrid", sl_cents: 45 } },
    current
  );
  assert.equal(badSl.ok, false);

  // 6. Oversized payload
  const hugePayload = {
    schema: CONFIG_BACKUP_SCHEMA,
    config: { tp_cents: 18 },
    notes: "x".repeat(MAX_IMPORT_PAYLOAD_BYTES + 1000),
  };
  const hugeRes = parseImportedConfigPayload(hugePayload, current);
  assert.equal(hugeRes.ok, false);

  // 7. Admin strategy override lock blocks non-admin strategy swap
  const lockedCurrent = makeSampleConfig({ admin_strategy_override: "ai_hibrido", strategy_mode: "ai_quant_hybrid" });
  const lockedRes = parseImportedConfigPayload(
    { config: { strategy_mode: "smart_15m_automaton", sl_cents: 18 } },
    lockedCurrent,
    { isAdmin: false }
  );
  assert.equal(lockedRes.ok, false);
});

test("Winning BTC/ETH 24/7 preset and standalone JSON file pass full validation", () => {
  const current = makeSampleConfig();
  const winningPayload = buildWinningConfigBackupPayload();

  // Validate programmatic payload
  const parsedProgrammatic = parseImportedConfigPayload(winningPayload, current);
  assert.equal(parsedProgrammatic.ok, true);
  if (!parsedProgrammatic.ok) return;

  const merged: BotConfig = { ...current, ...parsedProgrammatic.configPatch };
  assert.equal(validateBotConfigInput(merged), null);
  assert.deepEqual(merged.enabled_series, ["KXBTC15M", "KXETH15M"]);
  assert.equal(merged.strategy_mode, "smart_15m_automaton");
  assert.equal(merged.prob_model, "ensemble");
  assert.equal(merged.ml_model_enabled, 1);
  assert.equal(merged.tp_cents, 0);
  assert.equal(merged.sl_cents, 18);
  assert.equal(merged.min_edge_cents, 10);
  assert.equal(merged.min_price_cents, 50);
  assert.equal(merged.max_price_cents, 66);
  assert.equal(merged.poll_interval_sec, 0.5);
  assert.equal(merged.maker_timeout_sec, 2.5);
  assert.equal(merged.pre_endgame_discount_enabled, 0);
  assert.equal(merged.weekend_auto_schedule, 1);
  assert.equal(merged.endgame_size_mult, 0.8);
  assert.equal(merged.max_trades_per_market, 1);
  assert.equal(merged.manual_pos_sl_mode, "target_break");
  assert.equal(WINNING_BTC_ETH_CONFIG_SETTINGS.tp_cents, 0);

  // Validate standalone downloadable file in public/
  const filePath = path.join(process.cwd(), "public", "kalshi-config-ganadora-btc-eth-24x7.json");
  assert.equal(fs.existsSync(filePath), true, "Standalone winning config file must exist in public/");
  const fileJson = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const parsedFile = parseImportedConfigPayload(fileJson, current);
  assert.equal(parsedFile.ok, true);
});
