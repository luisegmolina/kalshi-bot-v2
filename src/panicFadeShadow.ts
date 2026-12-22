/**
 * V2.181.0 — Conservative Panic-Fade Shadow Evaluator (Anti-Adverse Selection)
 *
 * Pure SHADOW-mode tracker — NEVER places real live orders.
 * Features:
 *   - Detects fast shakeout >= panic_threshold_cents (default 4¢) inside panic_window_sec (default 30s).
 *   - Strictly blocks late-round theta/gamma decay zone: time_remaining_sec > panic_min_time_remaining_sec (default 180s).
 *   - Stores full signal context: time_remaining_sec, distance_to_strike_pct, spread_at_signal,
 *     spot_vel_30s, side, and resting Maker limit price.
 *   - Conservative Maker fill simulation (NO fill on touch!): ONLY marks filled when the orderbook ask
 *     or traded last price crosses strictly BELOW the resting buy limit price (trade-through) within timeout.
 *   - Captures real markouts at +5s, +30s, and +60s post-fill to quantify adverse selection.
 *   - Tracks Maker fees, settlement outcome, net PnL, and cooldown_markets_after_loss (default 3 distinct markets).
 */

import { kalshiMakerFeeCents } from "./marketAnalyzer.js";

export type PanicFadeSignalStatus = "pending_fill" | "filled" | "expired" | "settled";

export interface PanicFadeConfigParams {
  enabled: boolean; // panic_fade_shadow_enabled (default true)
  panic_threshold_cents: number; // default 4
  panic_window_sec: number; // default 30
  panic_min_time_remaining_sec: number; // default 180
  cooldown_markets_after_loss: number; // default 3
  timeout_sec: number; // default 20
}

export interface PanicFadeTickInput {
  ticker: string;
  seriesTicker: string;
  tsMs: number;
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  lastYesTradeCents?: number | null;
  lastNoTradeCents?: number | null;
  timeRemainingSec: number | null;
  spotPrice?: number | null;
  targetPrice?: number | null;
  yesIsAbove?: boolean;
}

export interface PanicFadeShadowSignal {
  id: string;
  created_at: string;
  ts_ms: number;
  series_ticker: string;
  ticker: string;
  side: "yes" | "no";
  limit_price_cents: number;
  shakeout_cents: number;
  window_sec: number;
  timeout_sec: number;
  time_remaining_sec: number;
  distance_to_strike_pct: number | null;
  spread_at_signal: number | null;
  spot_vel_30s: number | null;
  status: PanicFadeSignalStatus;
  filled_at_ms: number | null;
  fill_trigger: "trade_through_ask" | "trade_through_last" | null;
  fill_ref_price_cents: number | null;
  markout_5s_cents: number | null;
  markout_30s_cents: number | null;
  markout_60s_cents: number | null;
  fee_cents: number | null;
  outcome_yes: 0 | 1 | null;
  settled_at_ms: number | null;
  net_pnl_cents: number | null;
  net_pnl_usd: number | null;
}

export interface PanicFadeShadowSummary {
  total_signals: number;
  pending_fill: number;
  expired_no_cross: number;
  filled_total: number;
  settled_total: number;
  fill_rate_pct: number;
  wins: number;
  losses: number;
  win_rate_pct: number;
  profit_factor: number | null;
  avg_markout_5s_cents: number | null;
  avg_markout_30s_cents: number | null;
  avg_markout_60s_cents: number | null;
  total_fees_usd: number;
  net_pnl_usd: number;
  cooldown_remaining_by_series: Record<string, number>;
  recent_signals: PanicFadeShadowSignal[];
}

interface QuoteHistorySample {
  tsMs: number;
  yesMid: number;
  noMid: number;
  spotPrice: number | null;
}

function roundTo(v: number, digits: number): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  const r = Math.round((v + Math.sign(v) * 1e-12) * f) / f;
  return r === 0 ? 0 : r;
}

function sideMidCents(q: {
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
}, side: "yes" | "no"): number | null {
  const b = side === "yes" ? q.yesBid : q.noBid;
  const a = side === "yes" ? q.yesAsk : q.noAsk;
  if (b != null && a != null && b > 0 && a > 0) return (b + a) / 2;
  if (b != null && b > 0) return b;
  if (a != null && a > 0) return a;
  return null;
}

export class PanicFadeShadowTracker {
  private readonly maxSignals: number;
  private signals: PanicFadeShadowSignal[] = [];
  private quoteHistoryByTicker = new Map<string, QuoteHistorySample[]>();
  private cooldownMarketsRemainingBySeries = new Map<string, number>();
  private cooledTickersBySeries = new Map<string, Set<string>>();
  private signalIssuedTickers = new Set<string>();
  private seq = 1;

  constructor(maxSignals = 600, initialSignals: ReadonlyArray<PanicFadeShadowSignal> = []) {
    this.maxSignals = Math.max(50, Math.min(2000, Math.trunc(maxSignals)));
    if (initialSignals.length > 0) {
      this.signals = initialSignals.slice(-this.maxSignals).map((s) => ({ ...s }));
      for (const s of this.signals) {
        this.signalIssuedTickers.add(s.ticker.toUpperCase());
      }
      this.seq = this.signals.length + 1;
    }
  }

  getSignals(): PanicFadeShadowSignal[] {
    return this.signals.map((s) => ({ ...s }));
  }

  getCooldownRemaining(seriesTicker: string): number {
    return this.cooldownMarketsRemainingBySeries.get(String(seriesTicker || "").toUpperCase()) ?? 0;
  }

  /**
   * Processes one live quote tick:
   *  1. Evaluates pending signals for conservative trade-through Maker fills or timeout expiration.
   *  2. Captures post-fill markouts at +5s, +30s, +60s.
   *  3. Checks for new panic-fade shakeout signals (when enabled, outside <= 180s decay zone, and not in cooldown).
   */
  onTick(
    tick: PanicFadeTickInput,
    cfg: PanicFadeConfigParams
  ): { createdSignal: PanicFadeShadowSignal | null; updated: boolean } {
    const tk = String(tick.ticker || "").trim().toUpperCase();
    const series = String(tick.seriesTicker || "").trim().toUpperCase();
    const tsMs = Number.isFinite(tick.tsMs) ? tick.tsMs : Date.now();
    if (!tk || !series) return { createdSignal: null, updated: false };

    let updated = false;

    const yesMid = sideMidCents(tick, "yes");
    const noMid = sideMidCents(tick, "no");

    // 1) Update existing active signals for this ticker (conservative fill + markouts)
    for (const sig of this.signals) {
      if (sig.ticker !== tk) continue;

      if (sig.status === "pending_fill") {
        if (tsMs - sig.ts_ms > sig.timeout_sec * 1000) {
          sig.status = "expired";
          updated = true;
          continue;
        }
        const sideAsk = sig.side === "yes" ? tick.yesAsk : tick.noAsk;
        const sideLast = sig.side === "yes" ? tick.lastYesTradeCents ?? null : tick.lastNoTradeCents ?? null;
        // STRICT trade-through rule: MUST trade/offer strictly BELOW resting buy limit (NOT at touch!)
        const askCrossed = sideAsk != null && Number.isFinite(sideAsk) && sideAsk > 0 && sideAsk < sig.limit_price_cents;
        const lastCrossed = sideLast != null && Number.isFinite(sideLast) && sideLast > 0 && sideLast < sig.limit_price_cents;

        if (askCrossed || lastCrossed) {
          sig.status = "filled";
          sig.filled_at_ms = tsMs;
          sig.fill_trigger = askCrossed ? "trade_through_ask" : "trade_through_last";
          sig.fill_ref_price_cents = askCrossed ? Number(sideAsk) : Number(sideLast);
          sig.fee_cents = roundTo(kalshiMakerFeeCents(sig.limit_price_cents), 3);
          updated = true;
        }
        continue;
      }

      if ((sig.status === "filled" || sig.status === "settled") && sig.filled_at_ms != null) {
        const curMid = sig.side === "yes" ? yesMid : noMid;
        if (curMid != null && curMid > 0) {
          const elapsedSec = (tsMs - sig.filled_at_ms) / 1000;
          if (sig.markout_5s_cents === null && elapsedSec >= 5) {
            sig.markout_5s_cents = roundTo(curMid - sig.limit_price_cents, 2);
            updated = true;
          }
          if (sig.markout_30s_cents === null && elapsedSec >= 30) {
            sig.markout_30s_cents = roundTo(curMid - sig.limit_price_cents, 2);
            updated = true;
          }
          if (sig.markout_60s_cents === null && elapsedSec >= 60) {
            sig.markout_60s_cents = roundTo(curMid - sig.limit_price_cents, 2);
            updated = true;
          }
        }
      }
    }

    // 2) Record quote history for shakeout & 30s spot velocity
    if (yesMid != null && noMid != null) {
      let hist = this.quoteHistoryByTicker.get(tk);
      if (!hist) {
        hist = [];
        this.quoteHistoryByTicker.set(tk, hist);
      }
      const lastH = hist[hist.length - 1];
      if (!lastH || tsMs - lastH.tsMs >= 250) {
        hist.push({
          tsMs,
          yesMid,
          noMid,
          spotPrice:
            tick.spotPrice != null && Number.isFinite(Number(tick.spotPrice)) && Number(tick.spotPrice) > 0
              ? Number(tick.spotPrice)
              : lastH?.spotPrice ?? null,
        });
        const maxKeepMs = Math.max(90_000, cfg.panic_window_sec * 1000 + 30_000);
        while (hist.length > 0 && tsMs - hist[0].tsMs > maxKeepMs) {
          hist.shift();
        }
        // Keep history map bounded
        if (this.quoteHistoryByTicker.size > 40) {
          const oldestKey = this.quoteHistoryByTicker.keys().next().value;
          if (oldestKey && oldestKey !== tk) this.quoteHistoryByTicker.delete(oldestKey);
        }
      }
    }

    // 3) Evaluate new panic-fade shadow signal
    if (!cfg.enabled) return { createdSignal: null, updated };
    if (this.signalIssuedTickers.has(tk)) return { createdSignal: null, updated };

    const timeRemSec = tick.timeRemainingSec;
    // Strict decay-zone guard: MUST be > panic_min_time_remaining_sec (default 180s)
    if (timeRemSec == null || !Number.isFinite(timeRemSec) || timeRemSec <= cfg.panic_min_time_remaining_sec) {
      return { createdSignal: null, updated };
    }

    // Cooldown tracking across DISTINCT markets/tickers after a losing shadow settlement
    const seenCooled = this.cooledTickersBySeries.get(series);
    if (seenCooled && seenCooled.has(tk)) {
      return { createdSignal: null, updated };
    }
    const coolRem = this.cooldownMarketsRemainingBySeries.get(series) ?? 0;
    if (coolRem > 0) {
      let seen = seenCooled;
      if (!seen) {
        seen = new Set();
        this.cooledTickersBySeries.set(series, seen);
      }
      seen.add(tk);
      this.cooldownMarketsRemainingBySeries.set(series, Math.max(0, coolRem - 1));
      return { createdSignal: null, updated };
    }

    const hist = this.quoteHistoryByTicker.get(tk);
    if (!hist || hist.length < 2 || yesMid == null || noMid == null) {
      return { createdSignal: null, updated };
    }

    const windowStartMs = tsMs - Math.max(5, cfg.panic_window_sec) * 1000;
    let peakYesInWindow = yesMid;
    let peakNoInWindow = noMid;
    for (const h of hist) {
      if (h.tsMs < windowStartMs) continue;
      if (h.yesMid > peakYesInWindow) peakYesInWindow = h.yesMid;
      if (h.noMid > peakNoInWindow) peakNoInWindow = h.noMid;
    }

    const yesDrop = peakYesInWindow - yesMid;
    const noDrop = peakNoInWindow - noMid;
    const threshold = Math.max(1, Number(cfg.panic_threshold_cents || 4));
    if (yesDrop < threshold && noDrop < threshold) {
      return { createdSignal: null, updated };
    }

    const side: "yes" | "no" = yesDrop >= noDrop ? "yes" : "no";
    const shakeoutCents = roundTo(side === "yes" ? yesDrop : noDrop, 2);
    const bid = side === "yes" ? tick.yesBid : tick.noBid;
    const ask = side === "yes" ? tick.yesAsk : tick.noAsk;
    if (bid == null || bid <= 1 || bid >= 98) {
      return { createdSignal: null, updated };
    }

    // Rest conservatively at bid (Maker post_only) — will ONLY fill on strict trade-through below bid!
    const limitPriceCents = Math.max(1, Math.min(98, Math.round(bid)));
    const spreadAtSignal = ask != null && bid != null ? Math.max(0, roundTo(ask - bid, 1)) : null;

    let distanceToStrikePct: number | null = null;
    if (
      tick.spotPrice != null &&
      tick.targetPrice != null &&
      Number.isFinite(tick.spotPrice) &&
      Number.isFinite(tick.targetPrice) &&
      tick.targetPrice > 0
    ) {
      const signed = ((tick.spotPrice - tick.targetPrice) / tick.targetPrice) * 100;
      distanceToStrikePct = roundTo(tick.yesIsAbove === false ? -signed : signed, 4);
    }

    let spotVel30s: number | null = null;
    const curSpot = hist[hist.length - 1].spotPrice;
    if (curSpot != null && curSpot > 0) {
      const target30Ms = tsMs - 30_000;
      let refSpot: number | null = null;
      for (const h of hist) {
        if (h.spotPrice != null && h.spotPrice > 0 && h.tsMs >= target30Ms - 5_000) {
          refSpot = h.spotPrice;
          break;
        }
      }
      if (refSpot != null && refSpot > 0 && refSpot !== curSpot) {
        spotVel30s = roundTo(((curSpot - refSpot) / refSpot) * 100, 4);
      } else {
        spotVel30s = 0;
      }
    }

    const sig: PanicFadeShadowSignal = {
      id: `pfs_${tsMs}_${this.seq++}`,
      created_at: new Date(tsMs).toISOString(),
      ts_ms: tsMs,
      series_ticker: series,
      ticker: tk,
      side,
      limit_price_cents: limitPriceCents,
      shakeout_cents: shakeoutCents,
      window_sec: Math.max(5, Math.round(cfg.panic_window_sec)),
      timeout_sec: Math.max(5, Math.round(cfg.timeout_sec)),
      time_remaining_sec: Math.round(timeRemSec),
      distance_to_strike_pct: distanceToStrikePct,
      spread_at_signal: spreadAtSignal,
      spot_vel_30s: spotVel30s,
      status: "pending_fill",
      filled_at_ms: null,
      fill_trigger: null,
      fill_ref_price_cents: null,
      markout_5s_cents: null,
      markout_30s_cents: null,
      markout_60s_cents: null,
      fee_cents: null,
      outcome_yes: null,
      settled_at_ms: null,
      net_pnl_cents: null,
      net_pnl_usd: null,
    };

    this.signalIssuedTickers.add(tk);
    this.signals.push(sig);
    if (this.signals.length > this.maxSignals) {
      this.signals = this.signals.slice(-this.maxSignals);
    }

    return { createdSignal: { ...sig }, updated: true };
  }

  /**
   * Resolves all signals on a settled ticker and arms `cooldown_markets_after_loss`
   * if any filled shadow trade ended with negative net PnL.
   */
  resolveSettlement(
    ticker: string,
    outcomeYes: 0 | 1,
    cooldownMarketsAfterLoss = 3,
    settledAtMs = Date.now()
  ): number {
    const tk = String(ticker || "").trim().toUpperCase();
    if (!tk) return 0;
    let settledCount = 0;

    for (const sig of this.signals) {
      if (sig.ticker !== tk) continue;
      if (sig.status === "pending_fill") {
        sig.status = "expired";
        sig.outcome_yes = outcomeYes;
        sig.settled_at_ms = settledAtMs;
        continue;
      }
      if (sig.status !== "filled") continue;

      sig.status = "settled";
      sig.outcome_yes = outcomeYes;
      sig.settled_at_ms = settledAtMs;
      const feeCents = sig.fee_cents ?? roundTo(kalshiMakerFeeCents(sig.limit_price_cents), 3);
      sig.fee_cents = feeCents;
      const won = sig.side === "yes" ? outcomeYes === 1 : outcomeYes === 0;
      const netCents = roundTo((won ? 100 : 0) - sig.limit_price_cents - feeCents, 2);
      sig.net_pnl_cents = netCents;
      sig.net_pnl_usd = roundTo(netCents / 100, 4);
      settledCount++;

      if (netCents < 0 && cooldownMarketsAfterLoss > 0) {
        const series = sig.series_ticker.toUpperCase();
        const cur = this.cooldownMarketsRemainingBySeries.get(series) ?? 0;
        if (cur < cooldownMarketsAfterLoss) {
          this.cooldownMarketsRemainingBySeries.set(series, Math.trunc(cooldownMarketsAfterLoss));
        }
        const seen = this.cooledTickersBySeries.get(series) ?? new Set<string>();
        seen.add(tk);
        this.cooledTickersBySeries.set(series, seen);
      }
    }
    return settledCount;
  }

  getSummary(recentLimit = 30): PanicFadeShadowSummary {
    let pending = 0;
    let expired = 0;
    let filledTotal = 0;
    let settledTotal = 0;
    let wins = 0;
    let losses = 0;
    let grossWin = 0;
    let grossLoss = 0;
    let totalFeesCents = 0;
    let netPnlCents = 0;
    const m5: number[] = [];
    const m30: number[] = [];
    const m60: number[] = [];

    for (const s of this.signals) {
      if (s.status === "pending_fill") pending++;
      else if (s.status === "expired") expired++;
      if (s.status === "filled" || s.status === "settled") {
        filledTotal++;
        if (s.markout_5s_cents !== null) m5.push(s.markout_5s_cents);
        if (s.markout_30s_cents !== null) m30.push(s.markout_30s_cents);
        if (s.markout_60s_cents !== null) m60.push(s.markout_60s_cents);
      }
      if (s.status === "settled" && s.net_pnl_cents !== null) {
        settledTotal++;
        totalFeesCents += s.fee_cents ?? 0;
        netPnlCents += s.net_pnl_cents;
        if (s.net_pnl_cents > 0) {
          wins++;
          grossWin += s.net_pnl_cents;
        } else if (s.net_pnl_cents < 0) {
          losses++;
          grossLoss += Math.abs(s.net_pnl_cents);
        }
      }
    }

    const avg = (arr: number[]) =>
      arr.length > 0 ? roundTo(arr.reduce((a, b) => a + b, 0) / arr.length, 2) : null;

    const total = this.signals.length;
    const pf =
      grossLoss > 1e-9 ? roundTo(grossWin / grossLoss, 2) : grossWin > 1e-9 ? 99.0 : null;
    const cooldown_remaining_by_series: Record<string, number> = {};
    for (const [k, v] of this.cooldownMarketsRemainingBySeries.entries()) {
      if (v > 0) cooldown_remaining_by_series[k] = v;
    }

    return {
      total_signals: total,
      pending_fill: pending,
      expired_no_cross: expired,
      filled_total: filledTotal,
      settled_total: settledTotal,
      fill_rate_pct: total > 0 ? roundTo((filledTotal / total) * 100, 1) : 0,
      wins,
      losses,
      win_rate_pct: settledTotal > 0 ? roundTo((wins / settledTotal) * 100, 1) : 0,
      profit_factor: pf,
      avg_markout_5s_cents: avg(m5),
      avg_markout_30s_cents: avg(m30),
      avg_markout_60s_cents: avg(m60),
      total_fees_usd: roundTo(totalFeesCents / 100, 4),
      net_pnl_usd: roundTo(netPnlCents / 100, 4),
      cooldown_remaining_by_series,
      recent_signals: this.signals.slice(-Math.max(1, Math.min(200, recentLimit))).reverse().map((s) => ({ ...s })),
    };
  }

  getSignalsReadonly(): ReadonlyArray<PanicFadeShadowSignal> {
    return this.signals;
  }

  /** Reclaims stale quote histories and bounds deduplication Sets over multi-day 24/7 operation. */
  pruneStaleState(nowMs = Date.now(), maxHistoryAgeMs = 5 * 60_000): number {
    let pruned = 0;
    for (const [tk, hist] of this.quoteHistoryByTicker.entries()) {
      const lastTs = hist.length > 0 ? hist[hist.length - 1].tsMs : 0;
      if (hist.length === 0 || nowMs - lastTs > maxHistoryAgeMs) {
        this.quoteHistoryByTicker.delete(tk);
        pruned++;
      }
    }
    if (this.signalIssuedTickers.size > 300) {
      const activeSet = new Set<string>();
      for (const s of this.signals) {
        if (s.status === "pending_fill" || s.status === "filled") activeSet.add(s.ticker);
      }
      for (const tk of Array.from(this.signalIssuedTickers)) {
        if (this.signalIssuedTickers.size <= 300) break;
        if (!activeSet.has(tk)) {
          this.signalIssuedTickers.delete(tk);
          pruned++;
        }
      }
    }
    for (const [series, seenSet] of this.cooledTickersBySeries.entries()) {
      const rem = this.cooldownMarketsRemainingBySeries.get(series) ?? 0;
      if (rem <= 0 && seenSet.size > 60) {
        const excess = seenSet.size - 60;
        let dropped = 0;
        for (const tk of Array.from(seenSet)) {
          if (dropped >= excess) break;
          seenSet.delete(tk);
          dropped++;
          pruned++;
        }
      } else if (seenSet.size > 120) {
        const excess = seenSet.size - 120;
        let dropped = 0;
        for (const tk of Array.from(seenSet)) {
          if (dropped >= excess) break;
          seenSet.delete(tk);
          dropped++;
          pruned++;
        }
      }
      if (rem <= 0 && seenSet.size === 0) {
        this.cooledTickersBySeries.delete(series);
        this.cooldownMarketsRemainingBySeries.delete(series);
      }
    }
    return pruned;
  }
}
