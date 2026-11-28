/**
 * Dynamic Daily Trailing Equity Lock ("Candado de Ganancias Diarias" — Feature #6, `v2.158`).
 *
 * Once today's realized net PnL reaches `activateAtUsd` (e.g. +$25, or 6% of balance when set to 0),
 * arms an upward-ratcheting profit floor at `keepPct%` (default 65%) of the day's highest realized PnL peak.
 * If subsequent trades pull today's realized PnL down to or below `floorUsd`, triggers `Solo Cerrar`
 * for the rest of the local session so a winning day can NEVER turn red!
 */

import { extractTradePnlUsd, getAnalyticsLocalDateInfo, isClosedTradeSide } from "./analytics.js";
import type { TradeRecord } from "./database.js";

export interface TrailingEquityLockInput {
  enabled: boolean;
  activateAtUsd: number;
  keepPct: number;
  balanceUsd?: number | null;
  trades?: TradeRecord[];
  storedPeakTodayUsd?: number;
  currentPnlOverrideUsd?: number;
  now?: Date;
}

export interface TrailingEquityLockSnapshot {
  enabled: boolean;
  armed: boolean;
  triggered: boolean;
  day_key: string;
  current_pnl_usd: number;
  peak_pnl_usd: number;
  activate_at_usd: number;
  keep_pct: number;
  floor_usd: number;
  buffer_to_floor_usd: number;
  label_es: string;
  label_en: string;
}

export function computeTrailingEquityLockState(input: TrailingEquityLockInput): TrailingEquityLockSnapshot {
  const now = input.now ?? new Date();
  const { dayKey } = getAnalyticsLocalDateInfo(now);
  const keepPct = Math.max(35, Math.min(90, Math.round(Number(input.keepPct || 65))));
  const rawAct = Number(input.activateAtUsd ?? 25);
  const autoAct =
    input.balanceUsd && Number.isFinite(input.balanceUsd) && input.balanceUsd > 0
      ? Math.max(10, Number((input.balanceUsd * 0.06).toFixed(2)))
      : 25;
  const effActivateUsd = rawAct > 0 ? Number(rawAct.toFixed(2)) : autoAct;

  // Reconstruct chronological intraday realized PnL curve from closed trades today
  let runningPnl = 0;
  let walkedPeak = 0;
  if (Array.isArray(input.trades) && input.trades.length > 0) {
    const closedToday = input.trades
      .filter((t) => {
        if (!isClosedTradeSide(t.side)) return false;
        const ms = Date.parse(t.created_at || "");
        if (!Number.isFinite(ms)) return false;
        return getAnalyticsLocalDateInfo(new Date(ms)).dayKey === dayKey;
      })
      .sort((a, b) => Date.parse(a.created_at || "") - Date.parse(b.created_at || ""));

    for (const row of closedToday) {
      runningPnl = Number((runningPnl + extractTradePnlUsd(row)).toFixed(2));
      if (runningPnl > walkedPeak) {
        walkedPeak = runningPnl;
      }
    }
  }

  const currentPnl =
    input.currentPnlOverrideUsd !== undefined && Number.isFinite(input.currentPnlOverrideUsd)
      ? Number(input.currentPnlOverrideUsd.toFixed(2))
      : runningPnl;
  const peakPnl = Number(Math.max(0, walkedPeak, Number(input.storedPeakTodayUsd || 0), currentPnl).toFixed(2));

  if (!input.enabled) {
    return {
      enabled: false,
      armed: false,
      triggered: false,
      day_key: dayKey,
      current_pnl_usd: currentPnl,
      peak_pnl_usd: peakPnl,
      activate_at_usd: effActivateUsd,
      keep_pct: keepPct,
      floor_usd: 0,
      buffer_to_floor_usd: 0,
      label_es: "Candado Diario OFF",
      label_en: "Daily Lock OFF",
    };
  }

  const armed = peakPnl >= effActivateUsd;
  const floorUsd = armed ? Number(((peakPnl * keepPct) / 100).toFixed(2)) : 0;
  const triggered = armed && currentPnl <= floorUsd;
  const bufferUsd = armed ? Number((currentPnl - floorUsd).toFixed(2)) : Number((effActivateUsd - currentPnl).toFixed(2));

  let labelEs: string;
  let labelEn: string;
  if (triggered) {
    labelEs = `🔒 Candado Disparado: protegiendo +$${currentPnl.toFixed(2)} hoy (suelo +$${floorUsd.toFixed(2)} · pico +$${peakPnl.toFixed(2)})`;
    labelEn = `🔒 Lock Triggered: protecting +$${currentPnl.toFixed(2)} today (floor +$${floorUsd.toFixed(2)} · peak +$${peakPnl.toFixed(2)})`;
  } else if (armed) {
    labelEs = `🛡️ Suelo Activo +$${floorUsd.toFixed(2)} (${keepPct}% de pico +$${peakPnl.toFixed(2)})`;
    labelEn = `🛡️ Floor Active +$${floorUsd.toFixed(2)} (${keepPct}% of peak +$${peakPnl.toFixed(2)})`;
  } else {
    labelEs = `Se activa en +$${effActivateUsd.toFixed(0)} hoy (actual ${currentPnl >= 0 ? "+" : ""}$${currentPnl.toFixed(2)})`;
    labelEn = `Arms at +$${effActivateUsd.toFixed(0)} today (now ${currentPnl >= 0 ? "+" : ""}$${currentPnl.toFixed(2)})`;
  }

  return {
    enabled: true,
    armed,
    triggered,
    day_key: dayKey,
    current_pnl_usd: currentPnl,
    peak_pnl_usd: peakPnl,
    activate_at_usd: effActivateUsd,
    keep_pct: keepPct,
    floor_usd: floorUsd,
    buffer_to_floor_usd: bufferUsd,
    label_es: labelEs,
    label_en: labelEn,
  };
}

export interface EffectiveDailyRiskLocks {
  auto_scaled: boolean;
  reference_balance_usd: number | null;
  max_daily_loss_usd: number;
  max_daily_spend_usd: number;
  trailing_lock_activate_usd: number;
  trailing_lock_keep_pct: number;
  max_daily_profit_usd: number;
}

/**
 * v2.168 Leak #3 Fix: Auto-Scaling Daily Risk Locks (`auto_scale_daily_locks`).
 * Prevents static $5,500-bankroll USD caps (-$250 Stop / +$220 Trailing / +$480 Goal) from leaving a smaller
 * live balance ($361 or $2,361) unprotected. Scales proportionally to live balance:
 *   - Stop Día: 4.5% of balance (min $12, capped at static `max_daily_loss_usd` if >0)
 *   - Candado Dinámico: +4.0% of balance (min $10, capped at static `trailing_lock_activate_usd` if >0)
 *   - Meta Día: +8.7% of balance (min $22, capped at static `max_daily_profit_usd` if >0)
 * At $5,500 bankroll this naturally converges to -$247.50 / +$220.00 / +$478.50!
 */
export function resolveEffectiveDailyRiskLocks(
  cfg: {
    auto_scale_daily_locks?: number | boolean | null;
    max_daily_loss_usd?: number | null;
    max_daily_spend_usd?: number | null;
    trailing_lock_activate_usd?: number | null;
    trailing_lock_keep_pct?: number | null;
    max_daily_profit_usd?: number | null;
  },
  balanceUsd?: number | null
): EffectiveDailyRiskLocks {
  const rawLoss = Math.max(0, Number(cfg.max_daily_loss_usd ?? 20));
  const rawSpend = Math.max(0, Number(cfg.max_daily_spend_usd ?? 0));
  const rawAct = Math.max(0, Number(cfg.trailing_lock_activate_usd ?? 25));
  const keepPct = Math.max(35, Math.min(90, Math.round(Number(cfg.trailing_lock_keep_pct ?? 65))));
  const rawProfit = Math.max(0, Number(cfg.max_daily_profit_usd ?? 0));

  const hasValidBal = balanceUsd !== undefined && balanceUsd !== null && Number.isFinite(balanceUsd) && balanceUsd > 0;
  const autoScale = Boolean(Number(cfg.auto_scale_daily_locks || 0)) && hasValidBal;

  if (!autoScale) {
    return {
      auto_scaled: false,
      reference_balance_usd: hasValidBal ? Number(balanceUsd!.toFixed(2)) : null,
      max_daily_loss_usd: Number(rawLoss.toFixed(2)),
      max_daily_spend_usd: Number(rawSpend.toFixed(2)),
      trailing_lock_activate_usd: Number(rawAct.toFixed(2)),
      trailing_lock_keep_pct: keepPct,
      max_daily_profit_usd: Number(rawProfit.toFixed(2)),
    };
  }

  const bal = Number(balanceUsd);
  const scaledLoss = Math.max(12, Number((bal * 0.045).toFixed(2)));
  const scaledActivate = Math.max(10, Number((bal * 0.04).toFixed(2)));
  const scaledProfit = Math.max(22, Number((bal * 0.087).toFixed(2)));

  const effLoss = rawLoss > 0 ? Math.min(rawLoss, scaledLoss) : scaledLoss;
  const effSpend = rawSpend > 0 ? Math.min(rawSpend, scaledLoss) : 0;
  const effActivate = rawAct > 0 ? Math.min(rawAct, scaledActivate) : scaledActivate;
  const effProfit = rawProfit > 0 ? Math.min(rawProfit, scaledProfit) : scaledProfit;

  return {
    auto_scaled: true,
    reference_balance_usd: Number(bal.toFixed(2)),
    max_daily_loss_usd: Number(effLoss.toFixed(2)),
    max_daily_spend_usd: Number(effSpend.toFixed(2)),
    trailing_lock_activate_usd: Number(effActivate.toFixed(2)),
    trailing_lock_keep_pct: keepPct,
    max_daily_profit_usd: Number(effProfit.toFixed(2)),
  };
}

export interface Compound400PlannerSnapshot {
  balance_usd: number;
  today_pnl_usd: number;
  daily_goal_final_usd: number;
  target_bankroll_for_400_usd: number;
  realistic_daily_target_pct: number;
  today_compound_target_usd: number;
  today_progress_pct: number;
  bankroll_progress_pct: number;
  est_compound_days_to_400: number;
  with_2000_deposit_balance_usd: number;
  with_2000_deposit_daily_usd: number;
  with_2000_deposit_days_to_400: number;
  locks: EffectiveDailyRiskLocks;
  headline_es: string;
}

/**
 * v2.168 Alpha Engine #4: Live Compounding Roadmap to +$400 USD/day.
 * Keeps daily expectations realistic relative to current live bankroll (~7.27% target on winning sessions,
 * ~5.5% conservative compound average across all sessions) so the bot compounds steadily to $5,500 without over-leveraging.
 */
export function computeCompound400Planner(params: {
  balanceUsd: number | null | undefined;
  todayPnlUsd: number;
  cfg: {
    auto_scale_daily_locks?: number | boolean | null;
    max_daily_loss_usd?: number | null;
    max_daily_spend_usd?: number | null;
    trailing_lock_activate_usd?: number | null;
    trailing_lock_keep_pct?: number | null;
    max_daily_profit_usd?: number | null;
  };
}): Compound400PlannerSnapshot {
  const bal =
    params.balanceUsd !== null && params.balanceUsd !== undefined && Number.isFinite(params.balanceUsd) && params.balanceUsd > 0
      ? Number(params.balanceUsd.toFixed(2))
      : 0;
  const todayPnl = Number((Number(params.todayPnlUsd) || 0).toFixed(2));
  const targetBankroll = 5500;
  const finalDailyGoal = 400;
  const dailyPct = 7.27;
  const compoundAvgRate = 0.055; // 5.5%/day net realistic average across winning + flat sessions

  const todayTarget = bal > 0 ? Number(Math.max(15, (bal * dailyPct) / 100).toFixed(2)) : 25;
  const todayProg = Math.max(0, Math.min(100, Math.round((todayPnl / Math.max(1, todayTarget)) * 100)));
  const bankrollProg = Math.max(0, Math.min(100, Number(((bal / targetBankroll) * 100).toFixed(1))));

  const estDays =
    bal >= targetBankroll
      ? 0
      : bal > 0
      ? Math.max(1, Math.ceil(Math.log(targetBankroll / Math.max(50, bal)) / Math.log(1 + compoundAvgRate)))
      : 60;

  const plus2kBal = Number((bal + 2000).toFixed(2));
  const plus2kDaily = Number(((plus2kBal * dailyPct) / 100).toFixed(2));
  const plus2kDays =
    plus2kBal >= targetBankroll
      ? 0
      : Math.max(1, Math.ceil(Math.log(targetBankroll / Math.max(50, plus2kBal)) / Math.log(1 + compoundAvgRate)));

  const locks = resolveEffectiveDailyRiskLocks(params.cfg, bal > 0 ? bal : null);
  const pnlSign = todayPnl >= 0 ? "+" : "";
  const headlineEs =
    bal >= targetBankroll
      ? `🏆 Banca en nivel meta ($${bal.toFixed(0)}/$${targetBankroll}): objetivo diario activo +$${todayTarget.toFixed(0)} USD (${pnlSign}$${todayPnl.toFixed(2)} hoy).`
      : `📈 Meta Compuesta Hoy: +$${todayTarget.toFixed(2)} (${pnlSign}$${todayPnl.toFixed(2)} · ${todayProg}%) | Rumbo a $400/día ($5,500): ~${estDays} sesiones (con +$2k: ~$${plus2kDaily.toFixed(0)}/día y ~${plus2kDays} sesiones).`;

  return {
    balance_usd: bal,
    today_pnl_usd: todayPnl,
    daily_goal_final_usd: finalDailyGoal,
    target_bankroll_for_400_usd: targetBankroll,
    realistic_daily_target_pct: dailyPct,
    today_compound_target_usd: todayTarget,
    today_progress_pct: todayProg,
    bankroll_progress_pct: bankrollProg,
    est_compound_days_to_400: estDays,
    with_2000_deposit_balance_usd: plus2kBal,
    with_2000_deposit_daily_usd: plus2kDaily,
    with_2000_deposit_days_to_400: plus2kDays,
    locks,
    headline_es: headlineEs,
  };
}
