import { getLocalDateInfo, type BotConfig, type TradeRecord } from "./database.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEMO_HISTORY_DAYS = 30;
export const ADMIN_DEMO_MIN_CLOSED_TRADES = 20;
export const ADMIN_DEMO_MIN_ACTIVE_DAYS = 3;
export const ADMIN_DEMO_MIN_PROFIT_FACTOR = 1.15;

export interface AdminDemoHourStats {
  series: string;
  hour: number;
  closedTrades: number;
  activeDays: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  profitFactor: number;
}

export interface AdminDemoLiveGate {
  allowed: boolean;
  reason: "ready" | "no_demo_history" | "insufficient_sample" | "not_profitable";
  stats: AdminDemoHourStats | null;
}

interface MutableStats {
  series: string;
  hour: number;
  closedTrades: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  activeDays: Set<string>;
}

function isBotClosedOutcome(trade: TradeRecord): boolean {
  const pnl = Number(trade.pnl_usd);
  const reason = String(trade.reason || "");
  const isExitReason = /TAKE PROFIT|STOP LOSS|BREAK-EVEN|TRAIL|HARVEST|THETA|SETTLEMENT|LIQUIDATION/i.test(reason);
  return Number.isFinite(pnl) && Math.abs(pnl) >= 0.005 && Number(trade.cost_usd) <= 0.001 && isExitReason;
}

export function adminDemoHourKey(series: string, hour: number): string {
  return `${String(series || "").trim().toUpperCase()}::${Math.trunc(hour)}`;
}

export function buildAdminDemoPerformanceIndex(
  trades: readonly TradeRecord[],
  nowMs = Date.now(),
  historyDays = DEMO_HISTORY_DAYS
): Map<string, AdminDemoHourStats> {
  const cutoffMs = nowMs - Math.max(1, historyDays) * DAY_MS;
  const mutable = new Map<string, MutableStats>();

  for (const trade of trades) {
    if (String(trade.mode || "").toLowerCase() !== "demo" || !isBotClosedOutcome(trade)) continue;
    const createdMs = Date.parse(trade.created_at || "");
    if (!Number.isFinite(createdMs) || createdMs < cutoffMs || createdMs > nowMs) continue;

    const ticker = String(trade.ticker || "").trim().toUpperCase();
    const splitAt = ticker.indexOf("-");
    if (splitAt <= 0) continue;
    const series = ticker.slice(0, splitAt);
    const { dayKey, hour } = getLocalDateInfo(new Date(createdMs));
    const key = adminDemoHourKey(series, hour);
    let stats = mutable.get(key);
    if (!stats) {
      stats = {
        series,
        hour,
        closedTrades: 0,
        netPnlUsd: 0,
        grossProfitUsd: 0,
        grossLossUsd: 0,
        activeDays: new Set<string>(),
      };
      mutable.set(key, stats);
    }

    const pnl = Number(trade.pnl_usd);
    stats.closedTrades++;
    stats.netPnlUsd += pnl;
    stats.grossProfitUsd += Math.max(0, pnl);
    stats.grossLossUsd += Math.max(0, -pnl);
    stats.activeDays.add(dayKey);
  }

  const result = new Map<string, AdminDemoHourStats>();
  for (const [key, stats] of mutable) {
    const grossProfitUsd = Number(stats.grossProfitUsd.toFixed(2));
    const grossLossUsd = Number(stats.grossLossUsd.toFixed(2));
    result.set(key, {
      series: stats.series,
      hour: stats.hour,
      closedTrades: stats.closedTrades,
      activeDays: stats.activeDays.size,
      netPnlUsd: Number(stats.netPnlUsd.toFixed(2)),
      grossProfitUsd,
      grossLossUsd,
      profitFactor: grossLossUsd > 0 ? Number((grossProfitUsd / grossLossUsd).toFixed(3)) : grossProfitUsd > 0 ? 99 : 0,
    });
  }
  return result;
}

export function evaluateAdminDemoLiveGate(stats: AdminDemoHourStats | null | undefined): AdminDemoLiveGate {
  if (!stats || stats.closedTrades === 0) {
    return { allowed: false, reason: "no_demo_history", stats: stats || null };
  }
  if (stats.closedTrades < ADMIN_DEMO_MIN_CLOSED_TRADES || stats.activeDays < ADMIN_DEMO_MIN_ACTIVE_DAYS) {
    return { allowed: false, reason: "insufficient_sample", stats };
  }
  if (
    !Number.isFinite(stats.netPnlUsd) ||
    stats.netPnlUsd <= 0 ||
    stats.profitFactor < ADMIN_DEMO_MIN_PROFIT_FACTOR
  ) {
    return { allowed: false, reason: "not_profitable", stats };
  }
  return { allowed: true, reason: "ready", stats };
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
