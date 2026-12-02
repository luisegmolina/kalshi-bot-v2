/**
 * profileSwitchLog.ts — Parte 1, tarea 11: registro de cambios con motivo.
 *
 * Cada cambio de perfil (manual o automático) guarda: qué método lo
 * disparó, los puntajes de los tres métodos en ese momento, las estadísticas
 * trailing del perfil saliente y del entrante, y si hubo veto. La vista de
 * auditoría muestra las discrepancias (cuando los tres métodos no coinciden)
 * en vez de que queden invisibles. También se registra cada vez que Gemini
 * cambia de recomendación.
 *
 * Persistencia: lista en memoria (máx. 100). Los cambios manuales y los
 * automáticos que pasan por server.ts además se escriben en el audit log
 * existente vía recordAudit (eso ya existe); este módulo es el registro
 * estructurado que alimenta la vista de auditoría del panel.
 */
import type { RankedRow } from "./profileRanking.js";
import type { Regime } from "./regime.js";

export type SwitchMethod = "backtest" | "rules" | "manual" | "emergency_rules" | "gemini_advisory_blocked";

export interface TrailingProfileStats {
  key: string;
  label: string;
  trades: number;
  win_rate: number;
  profit_factor: number;
  net_pnl: number;
  pnl_per_round: number | null;
  max_drawdown: number;
  status: string;
}

export interface ProfileSwitchLogEntry {
  id: number;
  ts: string;
  user_id?: number;
  from_key: string;
  to_key: string;
  /** Régimen (America/Chicago) en el que se intentó/aplicó el cambio. */
  regime?: Regime | null;
  /** Método que disparó el cambio (o que lo intentó y fue bloqueado). */
  method: SwitchMethod;
  applied: boolean;
  blocked_reason: string | null;
  /** Puntajes de los tres métodos en el momento del cambio. */
  scores: {
    backtest: { candidate: string | null; pnl_per_round: number | null; rank: number | null } | null;
    rules: { candidate: string | null; score: number | null; confidence: number | null } | null;
    gemini: { candidate: string | null; confidence: number | null; calibrated: boolean } | null;
  };
  /** Estadísticas trailing del saliente y del entrante (del último ranking). */
  trailing: {
    outgoing: TrailingProfileStats | null;
    incoming: TrailingProfileStats | null;
  };
  /** Veto de reglas, si lo hubo, con su motivo. */
  veto: { by: "rules"; reason: string } | null;
  hysteresis: { elapsed_since_last_switch_ms: number | null; min_time_ms: number; margin_pct: number | null } | null;
  reason_es: string;
  reason_en: string;
}

const MAX_ENTRIES_PER_USER = 100;
const MAX_TRACKED_USERS = 200;
let nextId = 1;
const entriesByUser = new Map<number, ProfileSwitchLogEntry[]>();

function normalizeUserBucket(userId?: number): number {
  const n = Number(userId);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function getBucketEntries(userId?: number): ProfileSwitchLogEntry[] {
  if (userId !== undefined) {
    return entriesByUser.get(normalizeUserBucket(userId)) || [];
  }
  const merged: ProfileSwitchLogEntry[] = [];
  for (const list of entriesByUser.values()) {
    for (const item of list) merged.push(item);
  }
  merged.sort((a, b) => b.id - a.id);
  return merged;
}

export function trailingStatsFromRow(row: RankedRow | null | undefined): TrailingProfileStats | null {
  if (!row) return null;
  return {
    key: row.key,
    label: row.label,
    trades: row.trades,
    win_rate: row.win_rate,
    profit_factor: row.profit_factor,
    net_pnl: row.net_pnl,
    pnl_per_round: row.pnl_per_round ?? null,
    max_drawdown: row.max_drawdown,
    status: row.status,
  };
}

export function recordProfileSwitch(
  entry: Omit<ProfileSwitchLogEntry, "id" | "ts">
): ProfileSwitchLogEntry {
  const bucket = normalizeUserBucket(entry.user_id);
  const full: ProfileSwitchLogEntry = {
    id: nextId++,
    ts: new Date().toISOString(),
    ...entry,
    user_id: bucket,
  };
  let list = entriesByUser.get(bucket);
  if (!list) {
    if (entriesByUser.size >= MAX_TRACKED_USERS) {
      const oldestUser = entriesByUser.keys().next().value;
      if (oldestUser !== undefined) entriesByUser.delete(oldestUser);
    }
    list = [];
    entriesByUser.set(bucket, list);
  }
  list.unshift(full);
  if (list.length > MAX_ENTRIES_PER_USER) list.length = MAX_ENTRIES_PER_USER;
  return full;
}

export function getProfileSwitchLog(limit = 50, userId?: number): ProfileSwitchLogEntry[] {
  return getBucketEntries(userId).slice(0, limit);
}

/**
 * Discrepancias: entradas donde los tres métodos NO coincidieron en el
 * candidato (o donde hubo veto). Son las que la vista de auditoría destaca.
 */
export function findSwitchDisagreements(limit = 50, userId?: number): ProfileSwitchLogEntry[] {
  return getBucketEntries(userId)
    .filter((e) => {
      const cands = new Set(
        [e.scores.backtest?.candidate, e.scores.rules?.candidate, e.scores.gemini?.candidate].filter(
          (c): c is string => Boolean(c)
        )
      );
      return cands.size > 1 || e.veto !== null || !e.applied;
    })
    .slice(0, limit);
}

export function clearProfileSwitchLog(userId?: number): void {
  if (userId !== undefined) {
    entriesByUser.delete(normalizeUserBucket(userId));
    return;
  }
  entriesByUser.clear();
  nextId = 1;
}
