import { brtiStream, type LiveTick1s } from "./brtiStream.js";

export type WindowPhase15m =
  | "EXPIRED"
  | "ROLLOVER_LOCK"
  | "OPEN_NOISE"
  | "CORE_MID"
  | "PRE_SETTLEMENT"
  | "TWAP_60S_LOCK";

export interface KalshiBookSnapshot {
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
}

export interface KalshiReferenceSnapshot {
  series: string;
  ticker: string | null;
  synced_now_ms: number;
  round_start_sec: number | null;
  round_close_sec: number | null;
  close_time_authoritative: boolean;
  secs_left: number;
  minutes_left: number;
  rollover_pending: boolean;
  window_phase: WindowPhase15m;

  // Authoritative Kalshi reference price (BRTI / live feed)
  ref_price: number | null;
  ref_source: string;
  ref_sources_count: number;
  ref_age_ms: number | null;
  ref_is_fresh: boolean;
  ref_is_live_ws: boolean;

  // Unified distance & direction vs Kalshi Target (single consistent operator)
  target_price: number | null;
  yes_is_above: boolean | null;
  raw_diff_usd: number | null; // ref_price - target_price
  signed_dist_usd: number | null; // > 0 means YES is winning target
  abs_dist_usd: number | null;
  signed_dist_pct: number | null;
  abs_dist_pct: number | null;
  signed_dist_atr: number | null;
  abs_dist_atr: number | null;
  leading_side: "yes" | "no" | "flat" | null;

  // Momentum / volatility computed exclusively on the 1s BRTI series
  brti_ticks_count: number;
  vel_15s_pct: number;
  vel_30s_pct: number;
  vel_60s_pct: number;
  accel_15s_vs_60s: number;
  sigma_60s_pct: number;
  twap_60s: number | null;
  twap_60s_samples: number;
  twap_60s_leading_side: "yes" | "no" | "flat" | null;

  // Chop / lateral zone around Kalshi Target
  target_crossings_round: number;
  target_crossings_3m: number;
  noise_band_usd: number | null;
  inside_noise_band: boolean;
  chop_zone: boolean;
  chop_reason: string | null;

  // Synchronized Kalshi orderbook state
  yes_mid_prob: number | null;
  yes_spread_cents: number | null;
  no_spread_cents: number | null;
  book_two_sided: boolean;
}

export interface KalshiTruthGateResult {
  allowed: boolean;
  vetoCode:
    | null
    | "ROLLOVER_OR_EXPIRED"
    | "STALE_REF_FEED"
    | "NO_TARGET"
    | "TWAP_60S_LOCK"
    | "CHOP_AROUND_TARGET"
    | "ADVERSE_BRTI_IMPULSE"
    | "ONE_SIDED_BOOK";
  reasonEs: string;
  sizeMultiplier: number;
}

export function classify15mWindowPhase(
  secsLeft: number,
  hasValidWindow: boolean
): { phase: WindowPhase15m; rolloverPending: boolean } {
  if (!hasValidWindow || !Number.isFinite(secsLeft) || secsLeft <= 0) {
    return { phase: "EXPIRED", rolloverPending: true };
  }
  // First 35s of a new 15m round: strike just opened and MMs are re-quoting
  if (secsLeft > 865) {
    return { phase: "ROLLOVER_LOCK", rolloverPending: true };
  }
  if (secsLeft > 780) {
    return { phase: "OPEN_NOISE", rolloverPending: false };
  }
  if (secsLeft > 150) {
    return { phase: "CORE_MID", rolloverPending: false };
  }
  if (secsLeft > 65) {
    return { phase: "PRE_SETTLEMENT", rolloverPending: false };
  }
  return { phase: "TWAP_60S_LOCK", rolloverPending: false };
}

function findTickAtOrBefore(ticks: LiveTick1s[], targetSec: number): LiveTick1s | null {
  for (let i = ticks.length - 1; i >= 0; i--) {
    if (ticks[i].time <= targetSec) return ticks[i];
  }
  return ticks.length ? ticks[0] : null;
}

/**
 * Computes 15s/30s/60s velocity, realized 60s volatility, 60s TWAP,
 * and target-crossing chop metrics strictly from the 1s BRTI series.
 */
export function computeBrtiVelocityAndChop(params: {
  ticks: LiveTick1s[];
  refPrice: number | null;
  targetPrice: number | null;
  roundStartSec: number | null;
  nowSec: number;
  atrPct: number;
}): {
  ticksCount: number;
  vel15sPct: number;
  vel30sPct: number;
  vel60sPct: number;
  accel15sVs60s: number;
  sigma60sPct: number;
  twap60s: number | null;
  twap60sSamples: number;
  targetCrossingsRound: number;
  targetCrossings3m: number;
  noiseBandUsd: number | null;
  insideNoiseBand: boolean;
  chopZone: boolean;
  chopReason: string | null;
} {
  const { ticks, refPrice, targetPrice, roundStartSec, nowSec, atrPct } = params;
  const cleanTicks = (ticks || []).filter(
    (tk) => tk && Number.isFinite(tk.time) && Number.isFinite(tk.value) && tk.value > 0
  );
  const latest =
    refPrice && Number.isFinite(refPrice) && refPrice > 0
      ? refPrice
      : cleanTicks.length
        ? cleanTicks[cleanTicks.length - 1].value
        : null;

  if (!latest || latest <= 0 || cleanTicks.length < 2) {
    return {
      ticksCount: cleanTicks.length,
      vel15sPct: 0,
      vel30sPct: 0,
      vel60sPct: 0,
      accel15sVs60s: 0,
      sigma60sPct: 0,
      twap60s: latest,
      twap60sSamples: latest ? 1 : 0,
      targetCrossingsRound: 0,
      targetCrossings3m: 0,
      noiseBandUsd: null,
      insideNoiseBand: false,
      chopZone: false,
      chopReason: null,
    };
  }

  const t15 = findTickAtOrBefore(cleanTicks, nowSec - 15);
  const t30 = findTickAtOrBefore(cleanTicks, nowSec - 30);
  const t60 = findTickAtOrBefore(cleanTicks, nowSec - 60);

  const pct = (base: LiveTick1s | null) =>
    base && base.value > 0 ? Number((((latest - base.value) / base.value) * 100).toFixed(4)) : 0;

  const vel15sPct = pct(t15);
  const vel30sPct = pct(t30);
  const vel60sPct = pct(t60);
  const accel15sVs60s = Number((vel15sPct * 4 - vel60sPct).toFixed(4));

  const cut60 = nowSec - 60;
  const recent60 = cleanTicks.filter((x) => x.time >= cut60);
  let twap60s: number | null = latest;
  if (recent60.length > 0) {
    const sum = recent60.reduce((acc, x) => acc + x.value, 0);
    twap60s = Number((sum / recent60.length).toFixed(6));
  }

  let sigma60sPct = 0;
  if (recent60.length >= 6) {
    const rets: number[] = [];
    for (let i = 1; i < recent60.length; i++) {
      const prev = recent60[i - 1].value;
      const cur = recent60[i].value;
      if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
    }
    if (rets.length >= 5) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
      sigma60sPct = Number((Math.sqrt(variance * Math.min(60, rets.length)) * 100).toFixed(4));
    }
  }

  let targetCrossingsRound = 0;
  let targetCrossings3m = 0;
  let noiseBandUsd: number | null = null;
  let insideNoiseBand = false;
  let chopZone = false;
  let chopReason: string | null = null;

  if (targetPrice && targetPrice > 0) {
    const atrUsd = atrPct > 0 ? (atrPct / 100) * latest : 0;
    const sigma60Usd = sigma60sPct > 0 ? (sigma60sPct / 100) * latest : 0;
    noiseBandUsd = Number(Math.max(atrUsd * 0.25, sigma60Usd * 0.60, latest * 0.00015).toFixed(6));
    const absDist = Math.abs(latest - targetPrice);
    insideNoiseBand = absDist <= noiseBandUsd;

    const hysteresis = Math.max(noiseBandUsd * 0.15, latest * 0.00005);
    const countCrossings = (fromSec: number): number => {
      let lastSign = 0;
      let count = 0;
      for (const tk of cleanTicks) {
        if (tk.time < fromSec) continue;
        const d = tk.value - targetPrice;
        const sign = d > hysteresis ? 1 : d < -hysteresis ? -1 : 0;
        if (sign !== 0) {
          if (lastSign !== 0 && sign !== lastSign) count++;
          lastSign = sign;
        }
      }
      return count;
    };

    targetCrossingsRound = countCrossings(roundStartSec ?? nowSec - 900);
    targetCrossings3m = countCrossings(nowSec - 180);

    // Require enough 1s BRTI samples before declaring chop so cold-start / synthetic snapshots don't false-trigger
    if (cleanTicks.length >= 15) {
      if (targetCrossings3m >= 2 && insideNoiseBand) {
        chopZone = true;
        chopReason = `CHOP EN TARGET (${targetCrossings3m} cruces en 3m · |Δ| ${absDist.toFixed(2)} <= banda ${noiseBandUsd.toFixed(2)})`;
      } else if (targetCrossingsRound >= 4 && absDist < noiseBandUsd * 1.25) {
        chopZone = true;
        chopReason = `CHOP DE RONDA (${targetCrossingsRound} cruces del target en 15m)`;
      } else if (
        absDist <= noiseBandUsd * 0.45 &&
        Math.abs(vel60sPct) < Math.max(0.015, sigma60sPct * 0.35) &&
        (targetCrossings3m >= 1 || absDist <= noiseBandUsd * 0.28)
      ) {
        chopZone = true;
        chopReason = `PRECIO PEGADO AL TARGET sin impulso BRTI (|Δ| <= banda de ruido)`;
      }
    }
  }

  return {
    ticksCount: cleanTicks.length,
    vel15sPct,
    vel30sPct,
    vel60sPct,
    accel15sVs60s,
    sigma60sPct,
    twap60s,
    twap60sSamples: recent60.length,
    targetCrossingsRound,
    targetCrossings3m,
    noiseBandUsd,
    insideNoiseBand,
    chopZone,
    chopReason,
  };
}

/**
 * Single authoritative operational reference for signal evaluation, risk gates, and the 15m chart.
 */
export function buildKalshiReferenceSnapshot(params: {
  series: string;
  ticker: string | null;
  syncedNowMs?: number;
  closeTimeIso?: string | null;
  minutesLeftFallback?: number | null;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  fallbackSpotPrice?: number | null;
  fallbackSpotSource?: string;
  fallbackSpotSourcesCount?: number;
  fallbackSpotAgeMs?: number | null;
  isSyntheticOverride?: boolean;
  ticksOverride?: LiveTick1s[] | null;
  atrPct: number;
  book?: KalshiBookSnapshot;
}): KalshiReferenceSnapshot {
  const seriesUpper = String(params.series || "KXBTC15M").trim().toUpperCase();
  const syncedNowMs =
    params.syncedNowMs != null && Number.isFinite(params.syncedNowMs) ? params.syncedNowMs : Date.now();
  const nowSec = Math.floor(syncedNowMs / 1000);

  const closeMs = params.closeTimeIso ? Date.parse(params.closeTimeIso) : NaN;
  const hasAuthoritativeClose = Number.isFinite(closeMs) && closeMs > 0;
  let roundCloseSec: number | null = null;
  let roundStartSec: number | null = null;
  let secsLeft = 0;
  let hasValidWindow = false;

  if (hasAuthoritativeClose) {
    roundCloseSec = Math.floor(closeMs / 1000);
    roundStartSec = roundCloseSec - 900;
    secsLeft = Math.max(0, (closeMs - syncedNowMs) / 1000);
    hasValidWindow = true;
  } else if (
    params.minutesLeftFallback != null &&
    Number.isFinite(params.minutesLeftFallback) &&
    params.minutesLeftFallback > 0
  ) {
    secsLeft = Math.max(0, Number(params.minutesLeftFallback) * 60);
    roundCloseSec = Math.round(nowSec + secsLeft);
    roundStartSec = roundCloseSec - 900;
    hasValidWindow = true;
  }

  const minutesLeft = Number((secsLeft / 60).toFixed(3));
  const { phase, rolloverPending } = classify15mWindowPhase(secsLeft, hasValidWindow);

  // Absolute priority: fresh live BRTI WS -> explicit fresh fallback (never override synthetic tests with live WS)
  const liveWs = params.isSyntheticOverride ? null : brtiStream.getLiveBrtiSpot(seriesUpper, 8_000);
  const wsFresh = Boolean(liveWs && liveWs.spot > 0 && syncedNowMs - liveWs.tsMs <= 8_000);

  const refPrice = wsFresh
    ? liveWs!.spot
    : params.fallbackSpotPrice != null &&
        Number.isFinite(params.fallbackSpotPrice) &&
        params.fallbackSpotPrice > 0
      ? Number(params.fallbackSpotPrice)
      : null;

  const refSource = wsFresh
    ? `brti_ws:${liveWs!.exchanges.join("+") || "live"}`
    : params.fallbackSpotSource || (params.isSyntheticOverride ? "synthetic_override" : "unavailable");

  const refSourcesCount = wsFresh
    ? liveWs!.sources
    : Math.max(0, Math.trunc(Number(params.fallbackSpotSourcesCount ?? (refPrice ? 1 : 0))));

  const refAgeMs = wsFresh
    ? Math.max(0, syncedNowMs - liveWs!.tsMs)
    : params.fallbackSpotAgeMs != null && Number.isFinite(params.fallbackSpotAgeMs)
      ? Math.max(0, params.fallbackSpotAgeMs)
      : params.isSyntheticOverride
        ? 0
        : null;

  const refIsFresh =
    refPrice !== null &&
    refPrice > 0 &&
    (params.isSyntheticOverride || refAgeMs === null || refAgeMs <= 12_000);

  const targetPrice =
    params.targetPrice != null && Number.isFinite(params.targetPrice) && params.targetPrice > 0
      ? Number(params.targetPrice)
      : null;
  const yesIsAbove = params.yesIsAbove;

  let rawDiffUsd: number | null = null;
  let signedDistUsd: number | null = null;
  let absDistUsd: number | null = null;
  let signedDistPct: number | null = null;
  let absDistPct: number | null = null;
  let signedDistAtr: number | null = null;
  let absDistAtr: number | null = null;
  let leadingSide: "yes" | "no" | "flat" | null = null;

  if (refPrice !== null && targetPrice !== null && yesIsAbove !== null) {
    const rawDiff = refPrice - targetPrice;
    const dirSign = yesIsAbove ? 1 : -1;
    rawDiffUsd = Number(rawDiff.toFixed(6));
    signedDistUsd = Number((rawDiff * dirSign).toFixed(6));
    absDistUsd = Number(Math.abs(rawDiff).toFixed(6));
    signedDistPct = Number((((rawDiff * dirSign) / targetPrice) * 100).toFixed(4));
    absDistPct = Number(((Math.abs(rawDiff) / targetPrice) * 100).toFixed(4));
    const atrUsd = params.atrPct > 0 ? (params.atrPct / 100) * refPrice : 0;
    if (atrUsd > 0) {
      signedDistAtr = Number(((rawDiff * dirSign) / atrUsd).toFixed(3));
      absDistAtr = Number((Math.abs(rawDiff) / atrUsd).toFixed(3));
    }
    // Consistent tie handling: exact 0 diff is marked "flat" rather than arbitrarily yes/no
    leadingSide = Math.abs(signedDistUsd) < 1e-12 ? "flat" : signedDistUsd > 0 ? "yes" : "no";
  }

  const ticks =
    params.ticksOverride != null
      ? params.ticksOverride
      : params.isSyntheticOverride
        ? []
        : brtiStream.getRecentTicks1s(seriesUpper, 960);

  const dyn = computeBrtiVelocityAndChop({
    ticks,
    refPrice,
    targetPrice,
    roundStartSec,
    nowSec,
    atrPct: params.atrPct,
  });

  let twapLeading: "yes" | "no" | "flat" | null = null;
  if (dyn.twap60s !== null && targetPrice !== null && yesIsAbove !== null) {
    const d = (dyn.twap60s - targetPrice) * (yesIsAbove ? 1 : -1);
    twapLeading = Math.abs(d) < 1e-12 ? "flat" : d > 0 ? "yes" : "no";
  }

  const b = params.book || { yesBid: null, yesAsk: null, noBid: null, noAsk: null };
  const validC = (v: number | null) =>
    v !== null && Number.isFinite(v) && v >= 1 && v <= 99 ? v : null;
  const yB = validC(b.yesBid);
  const yA = validC(b.yesAsk);
  const nB = validC(b.noBid);
  const nA = validC(b.noAsk);

  const yesSpread = yB !== null && yA !== null && yA >= yB ? yA - yB : null;
  const noSpread = nB !== null && nA !== null && nA >= nB ? nA - nB : null;
  const bookTwoSided = (yB !== null && yA !== null) || (nB !== null && nA !== null);
  const yesMidProb =
    yB !== null && yA !== null && yA >= yB
      ? Number(((yB + yA) / 200).toFixed(4))
      : nB !== null && nA !== null && nA >= nB
        ? Number((1 - (nB + nA) / 200).toFixed(4))
        : null;

  return {
    series: seriesUpper,
    ticker: params.ticker,
    synced_now_ms: syncedNowMs,
    round_start_sec: roundStartSec,
    round_close_sec: roundCloseSec,
    close_time_authoritative: hasAuthoritativeClose,
    secs_left: Number(secsLeft.toFixed(1)),
    minutes_left: minutesLeft,
    rollover_pending: rolloverPending,
    window_phase: phase,
    ref_price: refPrice,
    ref_source: refSource,
    ref_sources_count: refSourcesCount,
    ref_age_ms: refAgeMs,
    ref_is_fresh: refIsFresh,
    ref_is_live_ws: wsFresh,
    target_price: targetPrice,
    yes_is_above: yesIsAbove,
    raw_diff_usd: rawDiffUsd,
    signed_dist_usd: signedDistUsd,
    abs_dist_usd: absDistUsd,
    signed_dist_pct: signedDistPct,
    abs_dist_pct: absDistPct,
    signed_dist_atr: signedDistAtr,
    abs_dist_atr: absDistAtr,
    leading_side: leadingSide,
    brti_ticks_count: dyn.ticksCount,
    vel_15s_pct: dyn.vel15sPct,
    vel_30s_pct: dyn.vel30sPct,
    vel_60s_pct: dyn.vel60sPct,
    accel_15s_vs_60s: dyn.accel15sVs60s,
    sigma_60s_pct: dyn.sigma60sPct,
    twap_60s: dyn.twap60s,
    twap_60s_samples: dyn.twap60sSamples,
    twap_60s_leading_side: twapLeading,
    target_crossings_round: dyn.targetCrossingsRound,
    target_crossings_3m: dyn.targetCrossings3m,
    noise_band_usd: dyn.noiseBandUsd,
    inside_noise_band: dyn.insideNoiseBand,
    chop_zone: dyn.chopZone,
    chop_reason: dyn.chopReason,
    yes_mid_prob: yesMidProb,
    yes_spread_cents: yesSpread,
    no_spread_cents: noSpread,
    book_two_sided: bookTwoSided,
  };
}

/**
 * Hard operational gate based purely on Kalshi truth (BRTI, Target, 15m phase, TWAP 60s, book).
 * Visual chart indicators (EMA/VWAP/RSI) can never bypass this gate.
 */
export function evaluateKalshiTruthGate(params: {
  ref: KalshiReferenceSnapshot;
  proposedSide: "yes" | "no";
  isEndgame: boolean;
}): KalshiTruthGateResult {
  const { ref, proposedSide, isEndgame } = params;

  if (ref.rollover_pending || ref.window_phase === "EXPIRED" || ref.window_phase === "ROLLOVER_LOCK") {
    return {
      allowed: false,
      vetoCode: "ROLLOVER_OR_EXPIRED",
      reasonEs: `Bloqueado por fase ${ref.window_phase} (${ref.secs_left}s restantes): esperando estabilización de ronda 15m.`,
      sizeMultiplier: 0,
    };
  }

  if (!ref.ref_is_fresh || ref.ref_price === null) {
    return {
      allowed: false,
      vetoCode: "STALE_REF_FEED",
      reasonEs: `Feed de referencia Kalshi/BRTI sin dato fresco (${ref.ref_source}, age=${ref.ref_age_ms ?? "n/a"}ms).`,
      sizeMultiplier: 0,
    };
  }

  if (ref.target_price === null || ref.yes_is_above === null || ref.leading_side === null) {
    return {
      allowed: false,
      vetoCode: "NO_TARGET",
      reasonEs: "Sin target autoritativo de Kalshi para la ventana activa de 15m.",
      sizeMultiplier: 0,
    };
  }

  if (!ref.book_two_sided) {
    return {
      allowed: false,
      vetoCode: "ONE_SIDED_BOOK",
      reasonEs: "Libro de órdenes de un solo lado o vacío en Kalshi.",
      sizeMultiplier: 0,
    };
  }

  // Final 65s: settlement uses 60s TWAP; block entries unless high-cushion endgame confirmed by TWAP
  if (ref.window_phase === "TWAP_60S_LOCK") {
    const twapOk = ref.twap_60s_samples < 5 || ref.twap_60s_leading_side === proposedSide;
    const safeEndgame =
      isEndgame &&
      ref.leading_side === proposedSide &&
      twapOk &&
      (ref.abs_dist_atr ?? 0) >= 2.2;
    if (!safeEndgame) {
      return {
        allowed: false,
        vetoCode: "TWAP_60S_LOCK",
        reasonEs: `Ventana TWAP 60s (${ref.secs_left}s): nueva entrada bloqueada cerca del target (TWAP=${ref.twap_60s_leading_side ?? "n/a"}).`,
        sizeMultiplier: 0,
      };
    }
  }

  // Anti-chop directly over Kalshi target (only active when 1s BRTI series has sufficient history)
  if (ref.chop_zone && !isEndgame) {
    return {
      allowed: false,
      vetoCode: "CHOP_AROUND_TARGET",
      reasonEs: ref.chop_reason || "Zona lateral/chop pegada al target de Kalshi.",
      sizeMultiplier: 0,
    };
  }

  // Recent 15s/30s BRTI impulse veto: don't enter directly against a live BRTI burst
  if (ref.brti_ticks_count >= 15 && !isEndgame) {
    const bettingSpotUp = ref.yes_is_above ? proposedSide === "yes" : proposedSide === "no";
    const favorableVel15 = bettingSpotUp ? ref.vel_15s_pct : -ref.vel_15s_pct;
    const favorableVel30 = bettingSpotUp ? ref.vel_30s_pct : -ref.vel_30s_pct;
    const adverseThreshold = Math.max(0.06, ref.sigma_60s_pct * 0.9);
    if (favorableVel15 <= -adverseThreshold && favorableVel30 <= -adverseThreshold * 0.85) {
      return {
        allowed: false,
        vetoCode: "ADVERSE_BRTI_IMPULSE",
        reasonEs: `Impulso BRTI 15s/30s en contra (${ref.vel_15s_pct.toFixed(3)}% / ${ref.vel_30s_pct.toFixed(3)}%) pese a contexto de velas.`,
        sizeMultiplier: 0,
      };
    }
  }

  // Opening noise (0:35 - 2:00 elapsed): require target separation (>=0.25x ATR) or scale down size
  if (ref.window_phase === "OPEN_NOISE") {
    if (ref.target_crossings_round >= 2 || (ref.abs_dist_atr !== null && ref.abs_dist_atr < 0.25)) {
      return {
        allowed: false,
        vetoCode: "CHOP_AROUND_TARGET",
        reasonEs: `Apertura ruidosa (${ref.secs_left}s): esperando separación >= 0.25x ATR del target.`,
        sizeMultiplier: 0,
      };
    }
    return {
      allowed: true,
      vetoCode: null,
      reasonEs: "OK (OPEN_NOISE tamaño 0.70x)",
      sizeMultiplier: 0.7,
    };
  }

  return { allowed: true, vetoCode: null, reasonEs: "OK", sizeMultiplier: 1.0 };
}
