/**
 * V2.186.0 — Verifiable Quantitative Risk & Microstructure Overlays for Coinbase Perpetuals (S1/S2)
 *
 * All overlays are gated behind explicit feature flags (OFF by default so existing strategies
 * and LIVE safety guardrails remain untouched until validated in Paper/OOS):
 *
 *   1. EWMA Volatility-Managed Sizing — Moreira & Muir (2017, Journal of Finance)
 *      Scales risk budget inversely to realized EWMA volatility, STRICTLY CAPPED <= 1.0x
 *      so it can only de-risk high-volatility regimes and never amplify leverage above caps.
 *   2. Funding-Rate Crowding Filter & GLFT Drift Skew — Guéant-Lehalle-Fernandez-Tapia (2012–2015)
 *      Throttles or blocks crowded LONGs in extreme positive funding and crowded SHORTs in
 *      extreme negative funding (short-squeeze protection), and computes passive tick skew
 *      for S2 Range Maker post_only quotes.
 *   3. Soft Drawdown Equity Throttle
 *      Smoothly reduces sizing to 0.50x when daily or weekly drawdown exceeds 50% of the
 *      configured Kill Switch threshold, cushioning tail drawdown before hard circuit breakers.
 */

import type { CryptoCandle } from "./cryptoIndicators.js";
import type { PositionDirection } from "./coinbaseBreakoutStrategy.js";

export interface CoinbaseQuantOverlaysConfig {
  /** Enable EWMA Volatility-Managed Sizing (strictly <= 1.0x risk cap; default: false). */
  volTargetEnabled: boolean;
  /** Target annualized volatility % for full 1.0x sizing (default: 45%). */
  targetAnnualVolPct: number;
  /** EWMA decay lambda per 15m bar (default: 0.94). */
  ewmaLambda: number;
  /** Minimum scale floor during extreme volatility spikes (default: 0.35 = 35% of base risk). */
  volMinScale: number;

  /** Enable Funding-Rate Crowding Filter & S2 GLFT Funding-Drift Skew (default: false). */
  fundingGuardEnabled: boolean;
  /** Hourly funding rate triggering 50% throttle on crowded side (default: 0.00010 = 1.0 bps/hr). */
  fundingThrottleHourlyRate: number;
  /** Hourly funding rate blocking new entries on crowded side (default: 0.00020 = 2.0 bps/hr). */
  fundingBlockHourlyRate: number;
  /** Max passive quote skew in ticks applied to S2 Range Maker quotes (default: 2). */
  fundingMaxSkewTicks: number;

  /** Enable Soft Drawdown Equity Throttle before hard Kill Switch (default: false). */
  drawdownThrottleEnabled: boolean;
  /** Fraction of Daily/Weekly Kill Switch drawdown that activates throttle (default: 0.50 = 50%). */
  drawdownSoftTriggerFraction: number;
  /** Risk scale applied when soft drawdown throttle is active (default: 0.50 = 50%). */
  drawdownThrottleScale: number;
}

export const DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG: Readonly<CoinbaseQuantOverlaysConfig> = Object.freeze({
  volTargetEnabled: false,
  targetAnnualVolPct: 45.0,
  ewmaLambda: 0.94,
  volMinScale: 0.35,
  fundingGuardEnabled: false,
  fundingThrottleHourlyRate: 0.0001,
  fundingBlockHourlyRate: 0.0002,
  fundingMaxSkewTicks: 2,
  drawdownThrottleEnabled: false,
  drawdownSoftTriggerFraction: 0.5,
  drawdownThrottleScale: 0.5,
});

export interface EwmaVolTargetResult {
  enabled: boolean;
  realizedAnnualVolPct: number | null;
  /** Strictly in [volMinScale, 1.0] when enabled; 1.0 when disabled or insufficient bars. */
  sizeMultiplier: number;
  reason: string;
}

const BARS_15M_PER_YEAR = 365 * 24 * 4; // 35,040 15m bars/year in 24/7 crypto

/**
 * Computes causal EWMA realized annualized volatility from 15m candle closes
 * and returns a strictly defensive sizing multiplier `<= 1.0`.
 */
export function computeEwmaVolatilityTargetScale(params: {
  candles15m: ReadonlyArray<CryptoCandle>;
  config?: Partial<CoinbaseQuantOverlaysConfig>;
}): EwmaVolTargetResult {
  const cfg: CoinbaseQuantOverlaysConfig = {
    ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
    ...(params.config || {}),
  };
  if (!cfg.volTargetEnabled) {
    return { enabled: false, realizedAnnualVolPct: null, sizeMultiplier: 1.0, reason: "disabled" };
  }
  const bars = params.candles15m;
  if (!Array.isArray(bars) || bars.length < 22) {
    return { enabled: true, realizedAnnualVolPct: null, sizeMultiplier: 1.0, reason: "insufficient_bars" };
  }

  const lambda = Math.max(0.8, Math.min(0.99, Number(cfg.ewmaLambda)));
  const minScale = Math.max(0.15, Math.min(1.0, Number(cfg.volMinScale)));
  const targetVol = Math.max(10, Math.min(200, Number(cfg.targetAnnualVolPct)));

  // Use last 96 bars (24h of 15m bars) for bounded O(1) runtime
  const startIdx = Math.max(1, bars.length - 96);
  let ewmaVar = 0;
  let validReturns = 0;

  for (let i = startIdx; i < bars.length; i++) {
    const prevClose = bars[i - 1].close;
    const currClose = bars[i].close;
    if (!Number.isFinite(prevClose) || prevClose <= 0 || !Number.isFinite(currClose) || currClose <= 0) {
      continue;
    }
    const r = Math.log(currClose / prevClose);
    const r2 = r * r;
    if (validReturns === 0) {
      ewmaVar = r2;
    } else {
      ewmaVar = lambda * ewmaVar + (1 - lambda) * r2;
    }
    validReturns++;
  }

  if (validReturns < 15 || ewmaVar <= 1e-16) {
    return { enabled: true, realizedAnnualVolPct: 0, sizeMultiplier: 1.0, reason: "low_variance" };
  }

  const realizedAnnualVolPct = Number((Math.sqrt(ewmaVar * BARS_15M_PER_YEAR) * 100).toFixed(2));
  // Hard invariant: NEVER exceed 1.0x base risk!
  const rawScale = targetVol / Math.max(1e-6, realizedAnnualVolPct);
  const sizeMultiplier = Number(Math.max(minScale, Math.min(1.0, rawScale)).toFixed(3));

  return {
    enabled: true,
    realizedAnnualVolPct,
    sizeMultiplier,
    reason:
      sizeMultiplier < 0.999
        ? `ewma_vol_scaled(${realizedAnnualVolPct.toFixed(1)}%>${targetVol.toFixed(0)}%=>${sizeMultiplier.toFixed(2)}x)`
        : `ewma_vol_normal(${realizedAnnualVolPct.toFixed(1)}%)`,
  };
}

export interface FundingOverlayResult {
  enabled: boolean;
  action: "ALLOW" | "THROTTLE" | "BLOCK";
  /** 1.0 normal, 0.5 crowded throttle, 0.0 blocked. */
  sizeMultiplier: number;
  /** Signed passive price skew in ticks for S2 Range Maker (+ shades price up, - shades price down). */
  s2QuoteSkewTicks: number;
  hourlyFundingRate: number;
  reason: string;
}

/**
 * Evaluates Funding-Rate Crowding Protection & GLFT passive quote drift skew.
 * - Positive funding means LONGs pay SHORTs (crowded long risk).
 * - Negative funding means SHORTs pay LONGs (crowded short / squeeze risk).
 */
export function evaluateFundingRateOverlay(params: {
  side: PositionDirection;
  hourlyFundingRate: number;
  config?: Partial<CoinbaseQuantOverlaysConfig>;
}): FundingOverlayResult {
  const cfg: CoinbaseQuantOverlaysConfig = {
    ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
    ...(params.config || {}),
  };
  const rate = Number.isFinite(params.hourlyFundingRate) ? params.hourlyFundingRate : 0;

  if (!cfg.fundingGuardEnabled) {
    return {
      enabled: false,
      action: "ALLOW",
      sizeMultiplier: 1.0,
      s2QuoteSkewTicks: 0,
      hourlyFundingRate: rate,
      reason: "disabled",
    };
  }

  const throttleThresh = Math.max(0.00002, Math.abs(Number(cfg.fundingThrottleHourlyRate)));
  const blockThresh = Math.max(throttleThresh, Math.abs(Number(cfg.fundingBlockHourlyRate)));
  const maxSkewTicks = Math.max(0, Math.min(5, Math.trunc(Number(cfg.fundingMaxSkewTicks))));

  // Adverse funding paid by `side`: >0 means `side` is paying crowded funding
  const adverseFunding = params.side === "LONG" ? rate : -rate;

  // GLFT drift skew: when funding > 0 (longs pay), shade passive bids DOWN (-ticks); when funding < 0, shade asks UP (+ticks)
  const rawSkewRatio = throttleThresh > 0 ? -rate / throttleThresh : 0;
  const s2QuoteSkewTicks = Math.max(
    -maxSkewTicks,
    Math.min(maxSkewTicks, Math.trunc(Math.sign(rawSkewRatio) * Math.min(maxSkewTicks, Math.floor(Math.abs(rawSkewRatio)))))
  );

  if (adverseFunding >= blockThresh) {
    return {
      enabled: true,
      action: "BLOCK",
      sizeMultiplier: 0,
      s2QuoteSkewTicks,
      hourlyFundingRate: rate,
      reason: `funding_crowding_block(${params.side},hr=${(rate * 10_000).toFixed(2)}bps)`,
    };
  }

  if (adverseFunding >= throttleThresh) {
    return {
      enabled: true,
      action: "THROTTLE",
      sizeMultiplier: 0.5,
      s2QuoteSkewTicks,
      hourlyFundingRate: rate,
      reason: `funding_crowding_throttle(${params.side},hr=${(rate * 10_000).toFixed(2)}bps=>0.50x)`,
    };
  }

  return {
    enabled: true,
    action: "ALLOW",
    sizeMultiplier: 1.0,
    s2QuoteSkewTicks,
    hourlyFundingRate: rate,
    reason: `funding_ok(hr=${(rate * 10_000).toFixed(2)}bps,skew=${s2QuoteSkewTicks}t)`,
  };
}

export interface SoftDrawdownThrottleResult {
  enabled: boolean;
  throttled: boolean;
  sizeMultiplier: number;
  dailyDrawdownRatio: number;
  weeklyDrawdownRatio: number;
  reason: string;
}

/**
 * Evaluates Soft Drawdown Equity Throttle prior to hitting hard daily/weekly Kill Switches.
 */
export function evaluateSoftDrawdownThrottle(params: {
  consolidatedTodayPnlUsd: number;
  dailyLossLimitUsd: number;
  consolidatedWeekPnlUsd: number;
  weeklyLossLimitUsd: number;
  config?: Partial<CoinbaseQuantOverlaysConfig>;
}): SoftDrawdownThrottleResult {
  const cfg: CoinbaseQuantOverlaysConfig = {
    ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
    ...(params.config || {}),
  };

  if (!cfg.drawdownThrottleEnabled) {
    return {
      enabled: false,
      throttled: false,
      sizeMultiplier: 1.0,
      dailyDrawdownRatio: 0,
      weeklyDrawdownRatio: 0,
      reason: "disabled",
    };
  }

  const triggerFrac = Math.max(0.2, Math.min(0.9, Number(cfg.drawdownSoftTriggerFraction)));
  const throttleScale = Math.max(0.2, Math.min(0.9, Number(cfg.drawdownThrottleScale)));

  const dayLoss = Math.max(0, -(Number(params.consolidatedTodayPnlUsd) || 0));
  const weekLoss = Math.max(0, -(Number(params.consolidatedWeekPnlUsd) || 0));
  const dayLimit = Math.max(1, Number(params.dailyLossLimitUsd) || 1);
  const weekLimit = Math.max(1, Number(params.weeklyLossLimitUsd) || 1);

  const dailyDrawdownRatio = Number((dayLoss / dayLimit).toFixed(3));
  const weeklyDrawdownRatio = Number((weekLoss / weekLimit).toFixed(3));
  const peakRatio = Math.max(dailyDrawdownRatio, weeklyDrawdownRatio);

  if (peakRatio >= triggerFrac) {
    return {
      enabled: true,
      throttled: true,
      sizeMultiplier: throttleScale,
      dailyDrawdownRatio,
      weeklyDrawdownRatio,
      reason: `soft_dd_throttle(${(peakRatio * 100).toFixed(0)}%>=${(triggerFrac * 100).toFixed(0)}%=>${throttleScale.toFixed(2)}x)`,
    };
  }

  return {
    enabled: true,
    throttled: false,
    sizeMultiplier: 1.0,
    dailyDrawdownRatio,
    weeklyDrawdownRatio,
    reason: `soft_dd_ok(${(peakRatio * 100).toFixed(0)}%)`,
  };
}

export interface ComposedCoinbaseQuantOverlayDecision {
  blocked: boolean;
  /** Strictly in [0, 1.0] — overlays can only de-risk or block, never amplify size! */
  effectiveCapitalScale: number;
  s2QuoteSkewTicks: number;
  volTarget: EwmaVolTargetResult;
  funding: FundingOverlayResult;
  drawdown: SoftDrawdownThrottleResult;
  summary: string;
}

export function composeCoinbaseQuantOverlays(params: {
  side: PositionDirection;
  candles15m: ReadonlyArray<CryptoCandle>;
  hourlyFundingRate: number;
  consolidatedTodayPnlUsd: number;
  dailyLossLimitUsd: number;
  consolidatedWeekPnlUsd: number;
  weeklyLossLimitUsd: number;
  config?: Partial<CoinbaseQuantOverlaysConfig>;
}): ComposedCoinbaseQuantOverlayDecision {
  const volTarget = computeEwmaVolatilityTargetScale({
    candles15m: params.candles15m,
    config: params.config,
  });
  const funding = evaluateFundingRateOverlay({
    side: params.side,
    hourlyFundingRate: params.hourlyFundingRate,
    config: params.config,
  });
  const drawdown = evaluateSoftDrawdownThrottle({
    consolidatedTodayPnlUsd: params.consolidatedTodayPnlUsd,
    dailyLossLimitUsd: params.dailyLossLimitUsd,
    consolidatedWeekPnlUsd: params.consolidatedWeekPnlUsd,
    weeklyLossLimitUsd: params.weeklyLossLimitUsd,
    config: params.config,
  });

  if (funding.action === "BLOCK") {
    return {
      blocked: true,
      effectiveCapitalScale: 0,
      s2QuoteSkewTicks: funding.s2QuoteSkewTicks,
      volTarget,
      funding,
      drawdown,
      summary: funding.reason,
    };
  }

  const rawScale = volTarget.sizeMultiplier * funding.sizeMultiplier * drawdown.sizeMultiplier;
  const effectiveCapitalScale = Number(Math.max(0.15, Math.min(1.0, rawScale)).toFixed(3));
  const parts = [volTarget, funding, drawdown]
    .filter((x) => x.enabled)
    .map((x) => x.reason);

  return {
    blocked: false,
    effectiveCapitalScale,
    s2QuoteSkewTicks: funding.s2QuoteSkewTicks,
    volTarget,
    funding,
    drawdown,
    summary: parts.length ? parts.join(" · ") : "overlays_disabled(1.00x)",
  };
}
