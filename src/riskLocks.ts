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
