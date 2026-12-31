/**
 * ML dataset backfill (Parte 2, tarea 3 + reparación de round_start).
 *
 * Outcome backfill: labels every pending snapshot oldest-first. The previous
 * resolver iterated newest-first and stopped after 4 tickers per pass, so the
 * oldest pendings starved while not-yet-settled recent tickers consumed the
 * slots. This runner probes oldest-first, does NOT count a not-yet-settled
 * ticker against the resolution budget (it keeps probing older... i.e. later
 * in the oldest-first order), and caps total HTTP probes per pass so one pass
 * can never burst past Kalshi's rate limits.
 *
 * The Kalshi client is injected as a minimal `{ getMarket(ticker) }` fetcher
 * (or a plain `(ticker) => "yes" | "no" | null` function) so the runner is
 * unit-testable without credentials and without importing the engine.
 */
import {
  getMlDatasetStats,
  getPendingMlDatasetTickers,
  markMlDatasetTickerUnresolvable,
  repairMlDatasetRoundStarts,
  resolveMlDatasetOutcome,
} from "./database.js";

export const ML_BACKFILL_DEFAULTS = {
  /** Oldest pending tickers considered per pass. */
  limit: 40,
  /** Max Kalshi getMarket probes per pass (rate-limit bound). */
  maxProbes: 40,
  /** Max tickers resolved per pass. */
  maxResolutions: 16,
  /** Per-ticker probe timeout in ms so a hung HTTP request can never stall the pass. */
  probeTimeoutMs: 8_000,
  /** Overall pass wall-clock budget in ms. */
  passTimeoutMs: 45_000,
  /** Max age of an in-flight backfill promise before breaking the stale lock. */
  staleLockMs: 90_000,
  /** Backoff window for deprioritizing tickers that returned unsettled (moves to back of queue). */
  unsettledDeprioritizeMs: 3 * 60_000,
} as const;

export type MlBackfillOutcome = "yes" | "no" | null;

export interface MlBackfillStats {
  probed: number;
  resolved: number;
  resolved_tickers: string[];
  skipped_not_settled: string[];
  skipped_not_found?: string[];
  skipped_future_close?: number;
  timed_out?: boolean;
  recovered_stale_lock?: boolean;
  errors: Array<{ ticker: string; error: string }>;
  pending_remaining: number;
}

export interface MlBackfillOptions {
  limit?: number;
  maxProbes?: number;
  maxResolutions?: number;
  probeTimeoutMs?: number;
  passTimeoutMs?: number;
  staleLockMs?: number;
  unsettledDeprioritizeMs?: number;
  nowMs?: number;
}

export type MlOutcomeFetcher = (ticker: string) => Promise<MlBackfillOutcome>;

/** Builds an outcome fetcher from a Kalshi-client-like object. */
export function createKalshiOutcomeFetcher(client: {
  getMarket: (ticker: string) => Promise<any>;
}): MlOutcomeFetcher {
  return async (ticker: string): Promise<MlBackfillOutcome> => {
    const resp = await client.getMarket(ticker);
    const mkt = resp?.market || resp || null;
    const result = String(mkt?.result || "").trim().toLowerCase();
    if (result === "yes" || result === "no") return result;
    return null;
  };
}

let activeMlBackfillPromise: Promise<MlBackfillStats> | null = null;
let activeMlBackfillStartedAtMs = 0;
const notFoundMissCountByTicker = new Map<string, number>();
const unsettledCooldownUntilByTicker = new Map<string, number>();

export function resetMlBackfillNotFoundCache(): void {
  notFoundMissCountByTicker.clear();
  unsettledCooldownUntilByTicker.clear();
}

export function resetMlBackfillStateForTest(): void {
  activeMlBackfillPromise = null;
  activeMlBackfillStartedAtMs = 0;
  notFoundMissCountByTicker.clear();
  unsettledCooldownUntilByTicker.clear();
}

export function pruneMlBackfillCaches(aggressive = false): number {
  const cap = aggressive ? 50 : 200;
  let pruned = 0;
  while (notFoundMissCountByTicker.size > cap) {
    const oldest = notFoundMissCountByTicker.keys().next().value;
    if (oldest === undefined) break;
    notFoundMissCountByTicker.delete(oldest);
    pruned++;
  }
  const nowMs = Date.now();
  for (const [tk, untilMs] of unsettledCooldownUntilByTicker.entries()) {
    if (untilMs <= nowMs) {
      unsettledCooldownUntilByTicker.delete(tk);
      pruned++;
    }
  }
  while (unsettledCooldownUntilByTicker.size > cap) {
    const oldest = unsettledCooldownUntilByTicker.keys().next().value;
    if (oldest === undefined) break;
    unsettledCooldownUntilByTicker.delete(oldest);
    pruned++;
  }
  return pruned;
}

function isPermanentKalshiNotFoundError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  if (msg.includes("insufficient_shard_balance") || msg.includes("insufficient_balance")) return false;
  return /\b404\b/.test(msg) || msg.includes("not_found") || msg.includes("market not found");
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timeout after ${Math.trunc(timeoutMs)}ms`));
    }, timeoutMs);
    if (typeof (timer as any).unref === "function") {
      (timer as any).unref();
    }
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function runMlOutcomeBackfillImpl(
  fetcher: MlOutcomeFetcher,
  opts: MlBackfillOptions = {},
  recoveredStaleLock = false
): Promise<MlBackfillStats> {
  const wallStartMs = Date.now();
  const logicalNowMs = opts.nowMs ?? wallStartMs;
  const limit = Math.max(1, Math.trunc(opts.limit ?? ML_BACKFILL_DEFAULTS.limit));
  const maxProbes = Math.max(1, Math.trunc(opts.maxProbes ?? ML_BACKFILL_DEFAULTS.maxProbes));
  const maxResolutions = Math.max(1, Math.trunc(opts.maxResolutions ?? ML_BACKFILL_DEFAULTS.maxResolutions));
  const probeTimeoutMs = Math.max(50, Math.trunc(opts.probeTimeoutMs ?? ML_BACKFILL_DEFAULTS.probeTimeoutMs));
  const passTimeoutMs = Math.max(100, Math.trunc(opts.passTimeoutMs ?? ML_BACKFILL_DEFAULTS.passTimeoutMs));
  const unsettledDeprioritizeMs = Math.max(
    0,
    Math.trunc(opts.unsettledDeprioritizeMs ?? ML_BACKFILL_DEFAULTS.unsettledDeprioritizeMs)
  );

  // Pull a wider pool so still-open rounds or stuck/unsettled maintenance tickers at the front
  // cannot starve newly closed tickers behind them.
  const rawPool = getPendingMlDatasetTickers(Math.max(limit, 200));
  let skippedFutureClose = 0;
  const eligible: typeof rawPool = [];
  for (const item of rawPool) {
    const closeMs = item.close_time ? Date.parse(item.close_time) : NaN;
    if (Number.isFinite(closeMs) && closeMs > logicalNowMs + 5_000) {
      skippedFutureClose++;
      continue;
    }
    eligible.push(item);
  }
  const passCapacity = Math.min(limit, maxProbes);
  let pending: typeof rawPool;
  if (unsettledDeprioritizeMs > 0 && eligible.length > passCapacity) {
    const readyFresh: typeof rawPool = [];
    const cooledDown: typeof rawPool = [];
    for (const item of eligible) {
      const cooldownUntil = unsettledCooldownUntilByTicker.get(item.ticker) ?? 0;
      if (cooldownUntil > logicalNowMs) {
        cooledDown.push(item);
      } else {
        readyFresh.push(item);
      }
    }
    pending = [...readyFresh, ...cooledDown].slice(0, limit);
  } else {
    pending = eligible.slice(0, limit);
  }

  const stats: MlBackfillStats = {
    probed: 0,
    resolved: 0,
    resolved_tickers: [],
    skipped_not_settled: [],
    skipped_not_found: [],
    skipped_future_close: skippedFutureClose,
    timed_out: false,
    recovered_stale_lock: recoveredStaleLock,
    errors: [],
    pending_remaining: 0,
  };
  for (const item of pending) {
    if (stats.resolved >= maxResolutions || stats.probed >= maxProbes) break;
    if (Date.now() - wallStartMs >= passTimeoutMs) {
      stats.timed_out = true;
      break;
    }
    stats.probed++;
    let outcome: MlBackfillOutcome;
    try {
      const remainingPassMs = Math.max(50, passTimeoutMs - (Date.now() - wallStartMs));
      const effectiveProbeTimeout = Math.min(probeTimeoutMs, remainingPassMs);
      outcome = await withTimeout(fetcher(item.ticker), effectiveProbeTimeout, `ml_backfill(${item.ticker})`);
      notFoundMissCountByTicker.delete(item.ticker);
    } catch (err: any) {
      const errStr = String(err?.message || err || "error").slice(0, 180);
      if (isPermanentKalshiNotFoundError(err)) {
        const misses = (notFoundMissCountByTicker.get(item.ticker) ?? 0) + 1;
        notFoundMissCountByTicker.set(item.ticker, misses);
        if (notFoundMissCountByTicker.size > 500) {
          const oldest = notFoundMissCountByTicker.keys().next().value;
          if (oldest) notFoundMissCountByTicker.delete(oldest);
        }
        if (misses >= 2) {
          markMlDatasetTickerUnresolvable(item.ticker, "kalshi_not_found");
          notFoundMissCountByTicker.delete(item.ticker);
          unsettledCooldownUntilByTicker.delete(item.ticker);
          stats.skipped_not_found!.push(item.ticker);
          continue;
        }
      }
      stats.errors.push({ ticker: item.ticker, error: errStr });
      continue;
    }
    if (outcome === "yes" || outcome === "no") {
      resolveMlDatasetOutcome(item.ticker, outcome === "yes" ? 1 : 0, "kalshi_settlement");
      unsettledCooldownUntilByTicker.delete(item.ticker);
      stats.resolved++;
      stats.resolved_tickers.push(item.ticker);
    } else {
      // Not settled yet: deprioritize briefly so stuck maintenance/voided tickers never starve newer ones.
      if (unsettledDeprioritizeMs > 0) {
        const closeMs = item.close_time ? Date.parse(item.close_time) : NaN;
        const agePastCloseMs = Number.isFinite(closeMs) ? Math.max(0, logicalNowMs - closeMs) : 0;
        const backoffMs =
          agePastCloseMs > 6 * 3600_000
            ? Math.max(unsettledDeprioritizeMs, 30 * 60_000)
            : agePastCloseMs > 30 * 60_000
              ? Math.max(unsettledDeprioritizeMs, 10 * 60_000)
              : unsettledDeprioritizeMs;
        unsettledCooldownUntilByTicker.set(item.ticker, logicalNowMs + backoffMs);
        if (unsettledCooldownUntilByTicker.size > 500) {
          const oldest = unsettledCooldownUntilByTicker.keys().next().value;
          if (oldest) unsettledCooldownUntilByTicker.delete(oldest);
        }
      }
      stats.skipped_not_settled.push(item.ticker);
    }
  }
  stats.pending_remaining = getMlDatasetStats().pending_snapshots;
  return stats;
}

export async function runMlOutcomeBackfill(
  fetcher: MlOutcomeFetcher,
  opts: MlBackfillOptions = {}
): Promise<MlBackfillStats> {
  const nowMs = opts.nowMs ?? Date.now();
  const staleLockMs = Math.max(100, Math.trunc(opts.staleLockMs ?? ML_BACKFILL_DEFAULTS.staleLockMs));
  let recoveredStaleLock = false;
  if (activeMlBackfillPromise) {
    if (activeMlBackfillStartedAtMs > 0 && nowMs - activeMlBackfillStartedAtMs >= staleLockMs) {
      // Previous pass hung beyond staleLockMs (e.g., stalled HTTP socket during exchange maintenance).
      // Break the stale lock cleanly so ML backfill self-recovers without requiring a process restart.
      activeMlBackfillPromise = null;
      activeMlBackfillStartedAtMs = 0;
      recoveredStaleLock = true;
    } else {
      return activeMlBackfillPromise;
    }
  }
  const run = runMlOutcomeBackfillImpl(fetcher, opts, recoveredStaleLock).finally(() => {
    if (activeMlBackfillPromise === run) {
      activeMlBackfillPromise = null;
      activeMlBackfillStartedAtMs = 0;
    }
  });
  activeMlBackfillPromise = run;
  activeMlBackfillStartedAtMs = nowMs;
  return run;
}

/** Same runner, driven directly by a Kalshi client (used by the engine). */
export async function runMlOutcomeBackfillForClient(
  client: { getMarket: (ticker: string) => Promise<any> },
  opts: MlBackfillOptions = {}
): Promise<MlBackfillStats> {
  return runMlOutcomeBackfill(createKalshiOutcomeFetcher(client), opts);
}

/** Repairs round_started_at on already-stored rows (see repairMlDatasetRoundStarts). */
export function runMlRoundStartRepair(): {
  examined: number;
  repaired: number;
  marked_unknown: number;
  remaining_missing: number;
} {
  return repairMlDatasetRoundStarts();
}

/**
 * Handler for the admin backfill endpoint (server.ts must wire the route;
 * this module stays server-free so it can be unit-tested on its own).
 *
 * Route to add in server.ts, next to GET /api/admin/ml/dataset/quality:
 *
 *   app.post("/api/admin/ml/dataset/backfill", async (req, res) => {
 *     const admin = requireAdmin(req);
 *     const cfg = getConfig(admin.id);
 *     if (!hasApiKeys(cfg)) {
 *       res.status(400).json({ ok: false, error: "Configura primero tus claves API de Kalshi en Ajustes." });
 *       return;
 *     }
 *     try {
 *       const client = botManager.getBot(admin.id).getClient(cfg);
 *       const outcomes = await runMlOutcomeBackfillForClient(client);
 *       const roundStarts = runMlRoundStartRepair();
 *       const quality = getMlDatasetQualityReport();
 *       res.json({ ok: true, outcomes, roundStarts, quality });
 *     } catch (err: any) {
 *       res.status(500).json({ ok: false, error: String(err?.message || err) });
 *     }
 *   });
 *
 * `getMlDatasetQualityReport` and `botManager`/`hasApiKeys` already exist in
 * server.ts; this file only exports the two runner functions used above.
 */
export const ML_BACKFILL_ROUTE_SPEC = "POST /api/admin/ml/dataset/backfill";
