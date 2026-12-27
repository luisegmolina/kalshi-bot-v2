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
} as const;

export type MlBackfillOutcome = "yes" | "no" | null;

export interface MlBackfillStats {
  probed: number;
  resolved: number;
  resolved_tickers: string[];
  skipped_not_settled: string[];
  skipped_not_found?: string[];
  errors: Array<{ ticker: string; error: string }>;
  pending_remaining: number;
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
const notFoundMissCountByTicker = new Map<string, number>();

export function resetMlBackfillNotFoundCache(): void {
  notFoundMissCountByTicker.clear();
}

export function pruneMlBackfillCaches(aggressive = false): number {
  const cap = aggressive ? 50 : 200;
  if (notFoundMissCountByTicker.size <= cap) return 0;
  let pruned = 0;
  while (notFoundMissCountByTicker.size > cap) {
    const oldest = notFoundMissCountByTicker.keys().next().value;
    if (oldest === undefined) break;
    notFoundMissCountByTicker.delete(oldest);
    pruned++;
  }
  return pruned;
}

function isPermanentKalshiNotFoundError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  if (msg.includes("insufficient_shard_balance") || msg.includes("insufficient_balance")) return false;
  return /\b404\b/.test(msg) || msg.includes("not_found") || msg.includes("market not found");
}

async function runMlOutcomeBackfillImpl(
  fetcher: MlOutcomeFetcher,
  opts: { limit?: number; maxProbes?: number; maxResolutions?: number } = {}
): Promise<MlBackfillStats> {
  const limit = Math.max(1, Math.trunc(opts.limit ?? ML_BACKFILL_DEFAULTS.limit));
  const maxProbes = Math.max(1, Math.trunc(opts.maxProbes ?? ML_BACKFILL_DEFAULTS.maxProbes));
  const maxResolutions = Math.max(1, Math.trunc(opts.maxResolutions ?? ML_BACKFILL_DEFAULTS.maxResolutions));
  const pending = getPendingMlDatasetTickers(limit);
  const stats: MlBackfillStats = {
    probed: 0,
    resolved: 0,
    resolved_tickers: [],
    skipped_not_settled: [],
    skipped_not_found: [],
    errors: [],
    pending_remaining: 0,
  };
  for (const item of pending) {
    if (stats.resolved >= maxResolutions || stats.probed >= maxProbes) break;
    stats.probed++;
    let outcome: MlBackfillOutcome;
    try {
      outcome = await fetcher(item.ticker);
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
          stats.skipped_not_found!.push(item.ticker);
          continue;
        }
      }
      stats.errors.push({ ticker: item.ticker, error: errStr });
      continue;
    }
    if (outcome === "yes" || outcome === "no") {
      resolveMlDatasetOutcome(item.ticker, outcome === "yes" ? 1 : 0, "kalshi_settlement");
      stats.resolved++;
      stats.resolved_tickers.push(item.ticker);
    } else {
      // Not settled yet: skip without consuming the resolution budget, so a
      // recent unresolvable ticker never blocks older pendings behind it.
      stats.skipped_not_settled.push(item.ticker);
    }
  }
  stats.pending_remaining = getMlDatasetStats().pending_snapshots;
  return stats;
}

export async function runMlOutcomeBackfill(
  fetcher: MlOutcomeFetcher,
  opts: { limit?: number; maxProbes?: number; maxResolutions?: number } = {}
): Promise<MlBackfillStats> {
  if (activeMlBackfillPromise) {
    return activeMlBackfillPromise;
  }
  const run = runMlOutcomeBackfillImpl(fetcher, opts).finally(() => {
    if (activeMlBackfillPromise === run) {
      activeMlBackfillPromise = null;
    }
  });
  activeMlBackfillPromise = run;
  return run;
}

/** Same runner, driven directly by a Kalshi client (used by the engine). */
export async function runMlOutcomeBackfillForClient(
  client: { getMarket: (ticker: string) => Promise<any> },
  opts: { limit?: number; maxProbes?: number; maxResolutions?: number } = {}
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
