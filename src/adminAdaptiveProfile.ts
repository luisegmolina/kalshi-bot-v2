import type { BotConfig } from "./database.js";
import { isWithinTradingSchedule } from "./database.js";

export function createAdminDemoRuntimeConfig(cfg: BotConfig): BotConfig | null {
  const apiKeyId = String(cfg.demo_api_key_id || "").trim();
  const privateKeyPem = String(cfg.demo_private_key_pem || "").trim();
  if (!apiKeyId || !privateKeyPem) return null;
  return {
    ...cfg,
    mode: "demo",
    api_key_id: apiKeyId,
    private_key_pem: privateKeyPem,
  };
}

export function canAdminDemoShadowOpenEntry(
  enabled: boolean,
  mode: string,
  currentHour: number,
  scheduleStartHour: number,
  scheduleEndHour: number
): boolean {
  return (
    enabled &&
    mode === "demo" &&
    !isWithinTradingSchedule(currentHour, scheduleStartHour, scheduleEndHour)
  );
}

export function createAdminQuietDemoProfile(cfg: BotConfig): BotConfig {
  const minAtr = Math.min(0.28, Math.max(Number(cfg.min_atr_pct || 0), 0.05));
  const maxAtr = Math.max(minAtr, Math.min(Number(cfg.max_atr_pct || 0.28), 0.28));
  return {
    ...cfg,
    min_edge_cents: Math.max(Number(cfg.min_edge_cents || 0), 9),
    max_spread_cents: Math.min(Number(cfg.max_spread_cents || 30), 3),
    use_kelly: 1,
    kelly_fraction: Math.min(Number(cfg.kelly_fraction || 0.25), 0.1),
    order_size_pct: Math.min(Number(cfg.order_size_pct || 4), 1),
    order_size_usd: Math.min(Number(cfg.order_size_usd || 100), 10),
    max_order_usd: Math.min(Number(cfg.max_order_usd || 5000), 10),
    max_daily_spend_usd: Math.min(Number(cfg.max_daily_spend_usd || 100), 30),
    max_daily_loss_usd: Math.min(Number(cfg.max_daily_loss_usd || 20), 15),
    max_daily_profit_usd: Math.min(Number(cfg.max_daily_profit_usd || 30), 30),
    max_trades_per_market: 1,
    max_daily_trades_per_series: Math.min(Number(cfg.max_daily_trades_per_series || 18), 3),
    max_total_open_positions: 1,
    ai_min_confidence: Math.max(Number(cfg.ai_min_confidence || 65), 75),
    min_atr_pct: minAtr,
    max_atr_pct: maxAtr,
    trade_start_hour: 0,
    trade_end_hour: 23,
  };
}
