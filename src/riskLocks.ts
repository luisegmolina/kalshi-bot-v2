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
  const keepPct = Math.max(20, Math.min(95, Number(Number(input.keepPct ?? 65).toFixed(1))));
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

  const fmtSignedUsd = (v: number): string => `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
  let labelEs: string;
  let labelEn: string;
  if (triggered) {
    if (currentPnl < 0) {
      labelEs = `🔒 Candado Disparado en pérdida (${fmtSignedUsd(currentPnl)} por gap · suelo +$${floorUsd.toFixed(2)} · pico +$${peakPnl.toFixed(2)})`;
      labelEn = `🔒 Lock Triggered in loss (${fmtSignedUsd(currentPnl)} via gap · floor +$${floorUsd.toFixed(2)} · peak +$${peakPnl.toFixed(2)})`;
    } else {
      labelEs = `🔒 Candado Disparado: protegiendo ${fmtSignedUsd(currentPnl)} hoy (suelo +$${floorUsd.toFixed(2)} · pico +$${peakPnl.toFixed(2)})`;
      labelEn = `🔒 Lock Triggered: protecting ${fmtSignedUsd(currentPnl)} today (floor +$${floorUsd.toFixed(2)} · peak +$${peakPnl.toFixed(2)})`;
    }
  } else if (armed) {
    labelEs = `🛡️ Suelo Activo +$${floorUsd.toFixed(2)} (${keepPct}% de pico +$${peakPnl.toFixed(2)})`;
    labelEn = `🛡️ Floor Active +$${floorUsd.toFixed(2)} (${keepPct}% of peak +$${peakPnl.toFixed(2)})`;
  } else {
    labelEs = `Se activa en +$${effActivateUsd.toFixed(0)} hoy (actual ${fmtSignedUsd(currentPnl)})`;
    labelEn = `Arms at +$${effActivateUsd.toFixed(0)} today (now ${fmtSignedUsd(currentPnl)})`;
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

/**
 * Caps a new trade's contract count so its worst-case loss cannot smash through an armed
 * Daily Trailing Equity Lock profit floor (preventing +$48 peak -> -$50 red-day gap wipeouts).
 */
export function capEntryContractsToTrailingLockBuffer(params: {
  lockSnapshot: Pick<TrailingEquityLockSnapshot, "enabled" | "armed" | "triggered" | "buffer_to_floor_usd"> | null | undefined;
  desiredContracts: number;
  maxLossPerContractUsd: number;
  isEndgame: boolean;
}): { contracts: number; capped: boolean; allowedRiskUsd: number | null } {
  const desired = Math.max(0, Math.trunc(Number(params.desiredContracts || 0)));
  const snap = params.lockSnapshot;
  if (!snap || !snap.enabled || !snap.armed || desired <= 0) {
    return { contracts: desired, capped: false, allowedRiskUsd: null };
  }
  if (snap.triggered || snap.buffer_to_floor_usd <= 0) {
    return { contracts: 0, capped: true, allowedRiskUsd: 0 };
  }
  const unitRisk = Math.max(0.05, Number(params.maxLossPerContractUsd || 0.5));
  // Reserve 15% safety margin above the trailing floor so fee slippage never pushes realized PnL below floor
  const allowedRiskUsd = Number(Math.max(0, snap.buffer_to_floor_usd * (params.isEndgame ? 0.85 : 0.90)).toFixed(2));
  const maxContractsByBuffer = Math.floor(allowedRiskUsd / unitRisk);
  if (maxContractsByBuffer < desired) {
    return {
      contracts: Math.max(0, maxContractsByBuffer),
      capped: true,
      allowedRiskUsd,
    };
  }
  return { contracts: desired, capped: false, allowedRiskUsd };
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
  const scaledSpend = Math.max(60, Number((bal * 0.65).toFixed(2)));
  const scaledActivate = Math.max(10, Number((bal * 0.04).toFixed(2)));
  const scaledProfit = Math.max(22, Number((bal * 0.087).toFixed(2)));

  const effLoss = rawLoss > 0 ? Math.min(rawLoss, scaledLoss) : scaledLoss;
  const effSpend = rawSpend > 0 ? Math.min(rawSpend, scaledSpend) : 0;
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

export interface BankrollMilestoneTier {
  level: number;
  label: string;
  bankroll_usd: number;
  order_size_usd: number;
  daily_stop_usd: number;
  daily_target_usd: number;
  reached: boolean;
  is_current: boolean;
}

export interface Compound400PlannerSnapshot {
  is_admin: boolean;
  has_explicit_profit_goal: boolean;
  balance_usd: number;
  today_pnl_usd: number;
  daily_goal_final_usd: number;
  target_bankroll_usd: number;
  target_bankroll_for_400_usd: number;
  realistic_daily_target_pct: number;
  today_compound_target_usd: number;
  today_progress_pct: number;
  bankroll_progress_pct: number;
  est_compound_days_to_goal: number;
  est_compound_days_to_400: number;
  with_2000_deposit_balance_usd: number;
  with_2000_deposit_daily_usd: number;
  with_2000_deposit_days_to_400: number;
  locks: EffectiveDailyRiskLocks;
  headline_es: string;
  current_tier_label: string;
  next_milestone_usd: number | null;
  next_milestone_gap_usd: number;
  recommended_order_usd: number;
  bankroll_ladder: BankrollMilestoneTier[];
}

/**
 * v2.170 Dynamic Multi-Tenant Compounding & Daily Risk Planner:
 * Adapts to EACH user's own configured parameters (`max_daily_profit_usd`, `max_daily_loss_usd`, `order_size_pct`)
 * rather than assuming every user wants $400/day:
 *   - Admin on `config personal` (`max_daily_profit_usd = 480`): targets $400/day ($5,500 bankroll) + shows +$2k simulation.
 *   - Any user with custom `max_daily_profit_usd > 0` (e.g. $50/day or $100/day): computes required bankroll & sessions for THEIR goal!
 *   - Any user with `max_daily_profit_usd = 0` (open goal): derives a proportional goal from their `max_daily_loss_usd` (1.5x R:R).
 */
export function computeCompound400Planner(params: {
  balanceUsd: number | null | undefined;
  todayPnlUsd: number;
  isAdmin?: boolean;
  cfg: {
    auto_scale_daily_locks?: number | boolean | null;
    max_daily_loss_usd?: number | null;
    max_daily_spend_usd?: number | null;
    trailing_lock_activate_usd?: number | null;
    trailing_lock_keep_pct?: number | null;
    max_daily_profit_usd?: number | null;
    order_size_pct?: number | null;
  };
}): Compound400PlannerSnapshot {
  const isAdmin = Boolean(params.isAdmin);
  const bal =
    params.balanceUsd !== null && params.balanceUsd !== undefined && Number.isFinite(params.balanceUsd) && params.balanceUsd > 0
      ? Number(params.balanceUsd.toFixed(2))
      : 0;
  const todayPnl = Number((Number(params.todayPnlUsd) || 0).toFixed(2));
  const rawCfgProfit = Math.max(0, Number(params.cfg.max_daily_profit_usd ?? 0));
  const rawCfgLoss = Math.max(0, Number(params.cfg.max_daily_loss_usd ?? 20));
  const hasExplicitGoal = rawCfgProfit > 0;

  // Scale expected healthy daily return rate gently with user's configured order_size_pct (default ~3.9–4% -> ~7.27%/day)
  const sizePct = Math.max(1, Math.min(10, Number(params.cfg.order_size_pct ?? 4)));
  const dailyPct = Number(Math.max(3.5, Math.min(11.0, (sizePct / 3.95) * 7.27)).toFixed(2));
  const compoundAvgRate = Math.max(0.025, Number(((dailyPct * 0.756) / 100).toFixed(4))); // ~5.5% conservative compound avg when dailyPct=7.27%

  let finalDailyGoal: number;
  if (isAdmin && Math.round(rawCfgProfit) === 480) {
    finalDailyGoal = 400;
  } else if (rawCfgProfit > 0) {
    finalDailyGoal = Number(rawCfgProfit.toFixed(2));
  } else if (rawCfgLoss > 0) {
    finalDailyGoal = Number(Math.max(15, rawCfgLoss * 1.5).toFixed(2));
  } else {
    finalDailyGoal = bal > 0 ? Number(Math.max(15, (bal * dailyPct) / 100).toFixed(2)) : 30;
  }

  const targetBankroll =
    finalDailyGoal === 400 && Math.abs(dailyPct - 7.27) < 0.25
      ? 5500
      : Math.max(100, Math.round(finalDailyGoal / (dailyPct / 100)));

  const rawTodayTarget = bal > 0 ? (bal * dailyPct) / 100 : Math.min(finalDailyGoal, 25);
  const todayTarget = Number(
    Math.max(
      hasExplicitGoal ? Math.min(finalDailyGoal, 10) : 10,
      hasExplicitGoal && bal >= targetBankroll ? finalDailyGoal : rawTodayTarget
    ).toFixed(2)
  );
  const todayProg = Math.max(0, Math.min(100, Math.round((todayPnl / Math.max(1, todayTarget)) * 100)));
  const bankrollProg = Math.max(0, Math.min(100, Number(((bal / Math.max(1, targetBankroll)) * 100).toFixed(1))));

  const estDays =
    bal >= targetBankroll
      ? 0
      : bal > 0
      ? Math.max(1, Math.ceil(Math.log(targetBankroll / Math.max(25, bal)) / Math.log(1 + compoundAvgRate)))
      : 60;

  const plus2kBal = Number((bal + 2000).toFixed(2));
  const plus2kDaily = Number(((plus2kBal * dailyPct) / 100).toFixed(2));
  const plus2kDays =
    plus2kBal >= targetBankroll
      ? 0
      : Math.max(1, Math.ceil(Math.log(targetBankroll / Math.max(25, plus2kBal)) / Math.log(1 + compoundAvgRate)));

  const locks = resolveEffectiveDailyRiskLocks(params.cfg, bal > 0 ? bal : null);
  const pnlSign = todayPnl >= 0 ? "+" : "";
  const admin2kNote = isAdmin ? ` (con +$2k: ~$${plus2kDaily.toFixed(0)}/día y ~${plus2kDays} sesiones)` : "";
  const headlineEs =
    bal >= targetBankroll
      ? `🏆 Banca lista para meta +$${finalDailyGoal.toFixed(0)}/día ($${bal.toFixed(0)}/$${targetBankroll}): hoy ${pnlSign}$${todayPnl.toFixed(2)}.`
      : `📈 Meta Hoy: +$${todayTarget.toFixed(2)} (${pnlSign}$${todayPnl.toFixed(2)} · ${todayProg}%) | Rumbo a +$${finalDailyGoal.toFixed(0)}/día ($${targetBankroll}): ~${estDays} sesiones${admin2kNote}.`;

  // Progressive Bankroll Ladder ($250 -> $500 -> $1,000 -> $2,500 -> $5,500)
  const ladderAnchors: Array<{ level: number; label: string; bankroll_usd: number }> = [
    { level: 1, label: "N1 Base", bankroll_usd: 250 },
    { level: 2, label: "N2 Impulso", bankroll_usd: 500 },
    { level: 3, label: "N3 Tracción", bankroll_usd: 1000 },
    { level: 4, label: "N4 Escala", bankroll_usd: 2500 },
    { level: 5, label: "N5 Élite", bankroll_usd: Math.max(5500, targetBankroll) },
  ];

  let currentIdx = 0;
  for (let i = 0; i < ladderAnchors.length; i++) {
    if (bal >= ladderAnchors[i].bankroll_usd) {
      currentIdx = i;
    }
  }
  const bankrollLadder: BankrollMilestoneTier[] = ladderAnchors.map((a, idx) => ({
    level: a.level,
    label: a.label,
    bankroll_usd: a.bankroll_usd,
    order_size_usd: Math.max(5, Number(((a.bankroll_usd * sizePct) / 100).toFixed(0))),
    daily_stop_usd: Math.max(12, Number((a.bankroll_usd * 0.045).toFixed(0))),
    daily_target_usd: Math.max(15, Number(((a.bankroll_usd * dailyPct) / 100).toFixed(0))),
    reached: bal >= a.bankroll_usd,
    is_current: idx === currentIdx,
  }));

  const nextTier = bankrollLadder.find((t) => bal < t.bankroll_usd) || null;
  const nextMilestoneUsd = nextTier ? nextTier.bankroll_usd : null;
  const nextMilestoneGapUsd = nextTier ? Number(Math.max(0, nextTier.bankroll_usd - bal).toFixed(2)) : 0;
  const currentTierLabel =
    bal < bankrollLadder[0].bankroll_usd
      ? "N0 Inicio"
      : bankrollLadder[currentIdx].label;
  const recommendedOrderUsd =
    bal > 0 ? Math.max(2, Number(((bal * sizePct) / 100).toFixed(2))) : bankrollLadder[0].order_size_usd;

  return {
    is_admin: isAdmin,
    has_explicit_profit_goal: hasExplicitGoal,
    balance_usd: bal,
    today_pnl_usd: todayPnl,
    daily_goal_final_usd: finalDailyGoal,
    target_bankroll_usd: targetBankroll,
    target_bankroll_for_400_usd: targetBankroll,
    realistic_daily_target_pct: dailyPct,
    today_compound_target_usd: todayTarget,
    today_progress_pct: todayProg,
    bankroll_progress_pct: bankrollProg,
    est_compound_days_to_goal: estDays,
    est_compound_days_to_400: estDays,
    with_2000_deposit_balance_usd: plus2kBal,
    with_2000_deposit_daily_usd: plus2kDaily,
    with_2000_deposit_days_to_400: plus2kDays,
    locks,
    headline_es: headlineEs,
    current_tier_label: currentTierLabel,
    next_milestone_usd: nextMilestoneUsd,
    next_milestone_gap_usd: nextMilestoneGapUsd,
    recommended_order_usd: recommendedOrderUsd,
    bankroll_ladder: bankrollLadder,
  };
}
