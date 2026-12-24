import {
  computeBollingerBandsSeries,
  computeEmaSeries,
  computePriorDonchianChannels,
  computeRollingPercentileRankSeries,
  computeSmaSeries,
  computeUtcSessionVwapSeries,
  computeWilderAtrSeries,
  computeWilderRsiSeries,
  type CryptoCandle,
} from "./cryptoIndicators.js";
import {
  evaluateCryptoLiquiditySession,
  type CryptoRegimeDecision,
} from "./cryptoRegimeEngine.js";
import {
  evaluateBreakoutEntryAtBarClose,
  type CfmProductSpec,
  type CryptoAssetSymbol,
} from "./coinbaseBreakoutStrategy.js";
import { evaluateRangeMakerQuotes } from "./coinbaseRangeMakerStrategy.js";
import {
  buildStrategyConfigsFromRules,
  type CoinbaseStrategyRulesConfig,
} from "./coinbaseRulesConfig.js";
import type { CoinbaseL2BookSummary } from "./coinbaseClient.js";
import type { CoinbaseEquitySnapshot, CoinbaseTradeRecord } from "./database.js";

export interface GateCheckItem {
  id: string;
  label: string;
  passed: boolean;
  actual: string;
  required: string;
}

export interface SystemGateDiagnostics {
  enabled: boolean;
  ready: boolean;
  primaryBlocker: string;
  gates: GateCheckItem[];
}

export interface AssetLiveGateDiagnostics {
  asset: CryptoAssetSymbol;
  productId: string;
  lastPrice: number;
  spreadBps: number;
  regime: string;
  regimeReason: string;
  sessionAllowed: boolean;
  sessionReason: string;
  rsi14: number;
  atr15m: number;
  bbWidthPctile: number;
  adx1h: number;
  primaryBlocker: string;
  s1: SystemGateDiagnostics;
  s2: SystemGateDiagnostics;
}

export interface ChartPointLine {
  time: number;
  value: number;
}

export interface ChartCandlePoint {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CoinbaseMarketChartsPayload {
  asset: CryptoAssetSymbol;
  productId: string;
  timeframe: "15m" | "1h";
  barsCount: number;
  lastPrice: number;
  changePctWindow: number;
  spreadBps: number;
  bestBid: number;
  bestAsk: number;
  rsi14: number;
  atr: number;
  atrPct: number;
  candles: ChartCandlePoint[];
  overlays: {
    ema20: ChartPointLine[];
    ema50: ChartPointLine[];
    ema200: ChartPointLine[];
    bbUpper: ChartPointLine[];
    bbMiddle: ChartPointLine[];
    bbLower: ChartPointLine[];
    donchianUpper: ChartPointLine[];
    donchianLower: ChartPointLine[];
    vwapUtc: ChartPointLine[];
  };
  gates: AssetLiveGateDiagnostics;
}

export interface CoinbaseAnalyticsSummary {
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  winRatePct: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  profitFactor: number;
  expectancyR: number;
  avgWinUsd: number;
  avgLossUsd: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  maxDrawdownPct: number;
  initialCapitalUsd: number;
  currentEquityUsd: number;
}

export interface CoinbaseAttributionBucket {
  key: string;
  label: string;
  tradesCount: number;
  winsCount: number;
  winRatePct: number;
  netPnlUsd: number;
  profitFactor: number;
  expectancyR: number;
}

export interface CoinbaseAnalyticsEquityPoint {
  time: number;
  tsIso: string;
  equityUsd: number;
  drawdownPct: number;
  cumPnlUsd: number;
}

export interface CoinbaseRMultipleBucket {
  label: string;
  minR: number;
  maxR: number;
  count: number;
}

export interface EnrichedCoinbaseTradeView extends CoinbaseTradeRecord {
  opened_at: string;
  closed_at: string;
  duration_sec: number;
  duration: string;
  symbol: string;
  strategy: "S1" | "S2";
  gross_pnl: number;
  fees: number;
  funding: number;
  net_pnl: number;
  r_multiple: number;
  pnl_pct_display: number;
}

export interface CoinbaseAnalyticsReport {
  summary: CoinbaseAnalyticsSummary;
  modeCounts: { all: number; paper: number; live: number };
  equityCurve: CoinbaseAnalyticsEquityPoint[];
  bySystem: CoinbaseAttributionBucket[];
  byAsset: CoinbaseAttributionBucket[];
  byExitReason: Array<{ reason: string; count: number; netPnlUsd: number }>;
  rHistogram: CoinbaseRMultipleBucket[];
  trades: EnrichedCoinbaseTradeView[];
}

export function formatTradeDurationHuman(durationSec: number | null | undefined, hasOpenedAt: boolean): string {
  if (!hasOpenedAt) return "N/D";
  const s = Number(durationSec);
  if (!Number.isFinite(s) || s < 0) return "N/D";
  const totalSec = Math.round(s);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 && totalMin < 10 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

export function enrichCoinbaseTradeRecord(t: CoinbaseTradeRecord): EnrichedCoinbaseTradeView {
  const closedAt = String(t.closed_at || t.created_at || "");
  const hasExplicitOpenedAt = Boolean(t.opened_at && String(t.opened_at).trim().length > 0);
  const openedAt = hasExplicitOpenedAt ? String(t.opened_at) : closedAt;

  let durationSec = Number(t.duration_sec);
  if (!Number.isFinite(durationSec) || durationSec < 0) {
    const openMs = Date.parse(openedAt);
    const closeMs = Date.parse(closedAt);
    durationSec =
      Number.isFinite(openMs) && Number.isFinite(closeMs) && closeMs >= openMs
        ? Math.round((closeMs - openMs) / 1000)
        : 0;
  } else {
    durationSec = Math.round(durationSec);
  }

  const fees = Number.isFinite(Number(t.fee_usd)) ? Number(Number(t.fee_usd).toFixed(2)) : 0;
  const funding = Number.isFinite(Number(t.funding_usd)) ? Number(Number(t.funding_usd).toFixed(2)) : 0;
  const netPnl = Number.isFinite(Number(t.pnl_usd)) ? Number(Number(t.pnl_usd).toFixed(2)) : 0;
  const grossPnl =
    t.gross_pnl_usd !== undefined && Number.isFinite(Number(t.gross_pnl_usd))
      ? Number(Number(t.gross_pnl_usd).toFixed(2))
      : Number((netPnl + fees + funding).toFixed(2));
  const rMultiple = Number.isFinite(Number(t.realized_r)) ? Number(Number(t.realized_r).toFixed(4)) : 0;
  const notional = Number.isFinite(Number(t.notional_usd)) ? Number(t.notional_usd) : 0;
  const strategy: "S1" | "S2" = String(t.system || "S1").toUpperCase() === "S2" ? "S2" : "S1";
  const symbol = String(t.product_id || t.asset || "").trim() || String(t.asset || "BTC");

  return {
    ...t,
    opened_at: openedAt,
    closed_at: closedAt,
    duration_sec: durationSec,
    duration: formatTradeDurationHuman(durationSec, hasExplicitOpenedAt || durationSec > 0),
    symbol,
    strategy,
    gross_pnl_usd: grossPnl,
    gross_pnl: grossPnl,
    fees,
    funding,
    net_pnl: netPnl,
    r_multiple: rMultiple,
    exit_reason: String(t.exit_reason || "OTHER"),
    pnl_pct_display: notional > 0 ? Number(((netPnl / notional) * 100).toFixed(2)) : 0,
  };
}

function fmtNum(v: number, dec = 2): string {
  return Number.isFinite(v) ? v.toFixed(dec) : "--";
}

function humanizePrimaryBlocker(
  regime: string,
  sessionAllowed: boolean,
  sessionReason: string,
  s1Reason: string,
  s2Reason: string,
  spreadBps: number,
  maxSpreadS1: number,
  maxSpreadS2: number
): string {
  if (!sessionAllowed) {
    if (sessionReason.includes("weekend")) return "Bloqueado por filtro fin de semana UTC (activa 24/7 para operar)";
    return "Bloqueado por horario UTC (fuera de ventana líquida)";
  }
  if (spreadBps > Math.max(maxSpreadS1, maxSpreadS2)) {
    return `Spread alto (${spreadBps.toFixed(1)} bps > máx ${Math.max(maxSpreadS1, maxSpreadS2)} bps)`;
  }
  if (regime === "VOL_SHOCK") return "Régimen VOL_SHOCK: entradas bloqueadas por volatilidad extrema";
  if (regime === "NEUTRAL") {
    return "Régimen NEUTRAL (sin tendencia fuerte ni rango calmado)";
  }
  if (regime === "TREND_UP" || regime === "TREND_DOWN") {
    if (s1Reason === "ok" || s1Reason === "enter") return `S1 listo en ${regime}`;
    if (s1Reason.includes("no_prior_compression")) return `${regime}: esperando compresión BB previa (S1)`;
    if (s1Reason.includes("donchian_breakout")) return `${regime}: esperando ruptura Donchian confirmada (S1)`;
    if (s1Reason.includes("low_relative_volume")) return `${regime}: volumen relativo insuficiente (S1)`;
    if (s1Reason.includes("rounding_risk")) return `${regime}: riesgo por contrato supera overshoot máx. (S1)`;
    if (s1Reason.includes("spread_exceeded")) return `${regime}: spread excede límite S1 (${spreadBps.toFixed(1)} bps)`;
    if (s1Reason.includes("post_sl_cooldown")) return `${regime}: enfriamiento post-SL activo (S1)`;
    return `${regime}: ${s1Reason}`;
  }
  if (regime === "RANGE_CALM") {
    if (s2Reason === "armed" || s2Reason === "ok") return "S2 armado en RANGE_CALM";
    if (s2Reason.includes("spread")) return `RANGE_CALM: spread excede límite S2 (${spreadBps.toFixed(1)} bps)`;
    if (s2Reason.includes("rsi")) return "RANGE_CALM: precio/RSI dentro de banda central (sin extremo σ)";
    return `RANGE_CALM: esperando extremo BB/RSI (${s2Reason})`;
  }
  return "Monitoreando mercado";
}

export function evaluateAssetLiveGates(params: {
  asset: CryptoAssetSymbol;
  candles15m: ReadonlyArray<CryptoCandle>;
  candles1h?: ReadonlyArray<CryptoCandle>;
  book: CoinbaseL2BookSummary | null;
  regimeDecision: CryptoRegimeDecision | null;
  rules: CoinbaseStrategyRulesConfig;
  s1CapitalUsd: number;
  s2CapitalUsd: number;
  product: CfmProductSpec;
  s1Enabled?: boolean;
  s2Enabled?: boolean;
  lastSlExitBarTs?: number | null;
}): AssetLiveGateDiagnostics {
  const {
    asset,
    candles15m,
    book,
    regimeDecision,
    rules,
    s1CapitalUsd,
    s2CapitalUsd,
    product,
  } = params;
  const bundle = buildStrategyConfigsFromRules(rules);
  const s1Enabled = params.s1Enabled !== false;
  const s2Enabled = params.s2Enabled !== false;

  const lastBar = candles15m.length > 0 ? candles15m[candles15m.length - 1] : null;
  const lastPrice = book?.midPrice && book.midPrice > 0 ? book.midPrice : lastBar?.close || 0;
  const spreadBps = book?.spreadBps ?? 0;
  const evalTsSec = lastBar ? lastBar.ts + 900 : Math.floor(Date.now() / 1000);
  const sessionDec = evaluateCryptoLiquiditySession(evalTsSec, bundle.sessionFilter);

  const closes = candles15m.map((c) => c.close);
  const bb = computeBollingerBandsSeries(closes, 20, 2.0);
  const bbPctileSeries = computeRollingPercentileRankSeries(bb.bandwidthPct, 80);
  const rsiSeries = computeWilderRsiSeries(closes, 14);
  const atrObj = computeWilderAtrSeries(candles15m, 14);
  const volSma = computeSmaSeries(
    candles15m.map((c) => c.volume),
    20
  );
  const donchian = computePriorDonchianChannels(candles15m, rules.s1.donchianPeriod);
  const idx = candles15m.length - 1;

  const rsi14 = idx >= 0 && Number.isFinite(rsiSeries[idx]) ? rsiSeries[idx] : 50;
  const atr15m =
    regimeDecision?.metrics?.atr15m && Number.isFinite(regimeDecision.metrics.atr15m)
      ? regimeDecision.metrics.atr15m
      : idx >= 0 && Number.isFinite(atrObj.atr[idx])
        ? atrObj.atr[idx]
        : 0;
  const bbWidthPctile =
    regimeDecision?.metrics?.bbWidthPercentile15m ??
    (idx >= 0 && Number.isFinite(bbPctileSeries[idx]) ? bbPctileSeries[idx] : 50);
  const adx1h = regimeDecision?.metrics?.adx1h ?? 0;
  const regime = regimeDecision?.regime || "NEUTRAL";
  const regimeReason = regimeDecision?.reason || "sin_evaluar";

  let minPriorBbPct = bbWidthPctile;
  if (idx >= 1) {
    let minVal = Infinity;
    const start = Math.max(0, idx - rules.s1.compressionLookbackBars);
    for (let j = start; j < idx; j++) {
      if (Number.isFinite(bbPctileSeries[j]) && bbPctileSeries[j] < minVal) {
        minVal = bbPctileSeries[j];
      }
    }
    if (Number.isFinite(minVal)) minPriorBbPct = minVal;
  }

  const avgVol = idx >= 0 ? volSma[idx] : 0;
  const relVol = lastBar && Number.isFinite(avgVol) && avgVol > 0 ? lastBar.volume / avgVol : 0;
  const barRange = lastBar ? Math.max(0, lastBar.high - lastBar.low) : 0;
  const bodyRatio = lastBar && barRange > 0 ? Math.abs(lastBar.close - lastBar.open) / barRange : 0;
  const priorUpper = idx >= 0 ? donchian.priorUpper[idx] : NaN;
  const priorLower = idx >= 0 ? donchian.priorLower[idx] : NaN;

  let s1SigReason = "no_eval";
  let s1Ready = false;
  if (regimeDecision && candles15m.length >= 25 && book) {
    const sig = evaluateBreakoutEntryAtBarClose({
      candles15m,
      regimeDecision,
      spreadBps,
      s1CapitalUsd: Math.max(100, s1CapitalUsd),
      product,
      lastSlExitBarTs: params.lastSlExitBarTs ?? null,
      config: bundle.s1Config,
    });
    s1Ready = sig.action === "ENTER";
    s1SigReason = sig.action === "ENTER" ? "ok" : sig.reason;
  } else if (!regimeDecision) {
    s1SigReason = "regime_unready";
  }

  const donchianLongBroken =
    Number.isFinite(priorUpper) && lastBar ? lastBar.close > priorUpper + rules.s1.breakoutMinBufferAtr * atr15m : false;
  const donchianShortBroken =
    Number.isFinite(priorLower) && lastBar ? lastBar.close < priorLower - rules.s1.breakoutMinBufferAtr * atr15m : false;
  const donchianPass =
    regime === "TREND_UP" ? donchianLongBroken : regime === "TREND_DOWN" ? donchianShortBroken : donchianLongBroken || donchianShortBroken;

  const cooldownLeft =
    params.lastSlExitBarTs && lastBar
      ? Math.max(0, rules.s1.cooldownBarsAfterSl - Math.floor((lastBar.ts - params.lastSlExitBarTs) / 900))
      : 0;

  const s1Gates: GateCheckItem[] = [
    {
      id: "s1_session",
      label: "Sesión UTC",
      passed: sessionDec.allowed,
      actual: sessionDec.allowed ? (rules.sessionFilter.enabled ? "Líquida" : "24/7 Activo") : "Bloqueada",
      required: rules.sessionFilter.enabled
        ? `${rules.sessionFilter.activeUtcStartHour}-${rules.sessionFilter.activeUtcEndHour} UTC`
        : "24/7",
    },
    {
      id: "s1_regime",
      label: "Régimen Tendencia",
      passed: regime === "TREND_UP" || regime === "TREND_DOWN",
      actual: `${regime} (ADX1h ${fmtNum(adx1h, 1)})`,
      required: `TREND (ADX ≥ ${rules.regime.trendMinAdx1h})`,
    },
    {
      id: "s1_spread",
      label: "Spread L2",
      passed: Number.isFinite(spreadBps) && spreadBps <= rules.s1.maxSpreadBps,
      actual: `${fmtNum(spreadBps, 1)} bps`,
      required: `≤ ${rules.s1.maxSpreadBps} bps`,
    },
    {
      id: "s1_compression",
      label: "Compresión BB Previa",
      passed: minPriorBbPct <= rules.s1.maxPriorBbWidthPercentile,
      actual: `${fmtNum(minPriorBbPct, 1)}%ile`,
      required: `≤ ${rules.s1.maxPriorBbWidthPercentile}%ile`,
    },
    {
      id: "s1_donchian",
      label: `Ruptura Donchian(${rules.s1.donchianPeriod})`,
      passed: donchianPass,
      actual: lastBar ? `$${fmtNum(lastBar.close, product.priceIncrement >= 1 ? 0 : 2)}` : "--",
      required:
        regime === "TREND_DOWN"
          ? `< $${fmtNum(priorLower, 2)}`
          : `> $${fmtNum(priorUpper, 2)}`,
    },
    {
      id: "s1_volume_body",
      label: "Volumen Rel. y Cuerpo",
      passed: relVol >= rules.s1.minRelativeVolume && bodyRatio >= rules.s1.minBodyToRangeRatio,
      actual: `${fmtNum(relVol, 2)}x · ${(bodyRatio * 100).toFixed(0)}%`,
      required: `≥ ${rules.s1.minRelativeVolume}x · ≥ ${(rules.s1.minBodyToRangeRatio * 100).toFixed(0)}%`,
    },
    {
      id: "s1_cooldown",
      label: "Enfriamiento Post-SL",
      passed: cooldownLeft === 0,
      actual: cooldownLeft === 0 ? "Libre" : `${cooldownLeft} velas`,
      required: "0 velas",
    },
  ];

  let s2Reason = "no_eval";
  let s2Armed = false;
  if (regimeDecision && candles15m.length >= 25 && book) {
    const q2 = evaluateRangeMakerQuotes({
      candles15m,
      regimeDecision,
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      s2CapitalUsd: Math.max(100, s2CapitalUsd),
      product,
      config: bundle.s2Config,
    });
    s2Armed = q2.armed && q2.layers.length > 0;
    s2Reason = s2Armed ? "armed" : q2.reason;
  } else if (!regimeDecision) {
    s2Reason = "regime_unready";
  }

  const rsiTriggerPass =
    rsi14 <= rules.s2.rsiLongTriggerMax || (rules.s2.allowShort && rsi14 >= rules.s2.rsiShortTriggerMin);
  const signalBarAtrMult = atr15m > 0 && lastBar ? (lastBar.high - lastBar.low) / atr15m : 0;

  const s2Gates: GateCheckItem[] = [
    {
      id: "s2_session",
      label: "Sesión UTC",
      passed: sessionDec.allowed,
      actual: sessionDec.allowed ? (rules.sessionFilter.enabled ? "Líquida" : "24/7 Activo") : "Bloqueada",
      required: rules.sessionFilter.enabled
        ? `${rules.sessionFilter.activeUtcStartHour}-${rules.sessionFilter.activeUtcEndHour} UTC`
        : "24/7",
    },
    {
      id: "s2_regime",
      label: "Régimen RANGE_CALM",
      passed: regime === "RANGE_CALM",
      actual: `${regime} (ATR1h ${fmtNum(regimeDecision?.metrics?.atrPct1h ?? 0, 2)}%)`,
      required: `RANGE_CALM (ADX ≤ ${rules.regime.rangeMaxAdx1h})`,
    },
    {
      id: "s2_spread",
      label: "Spread L2",
      passed: Number.isFinite(spreadBps) && spreadBps <= rules.s2.maxSpreadBps,
      actual: `${fmtNum(spreadBps, 1)} bps`,
      required: `≤ ${rules.s2.maxSpreadBps} bps`,
    },
    {
      id: "s2_rsi",
      label: "RSI(14) Extremo",
      passed: rsiTriggerPass,
      actual: `RSI ${fmtNum(rsi14, 1)}`,
      required: rules.s2.allowShort
        ? `≤ ${rules.s2.rsiLongTriggerMax} ó ≥ ${rules.s2.rsiShortTriggerMin}`
        : `≤ ${rules.s2.rsiLongTriggerMax}`,
    },
    {
      id: "s2_bar_volatility",
      label: "Rango Vela Señal",
      passed: signalBarAtrMult <= rules.s2.maxSignalBarAtrMult,
      actual: `${fmtNum(signalBarAtrMult, 2)}× ATR`,
      required: `≤ ${rules.s2.maxSignalBarAtrMult}× ATR`,
    },
  ];

  const primaryBlocker = humanizePrimaryBlocker(
    regime,
    sessionDec.allowed,
    sessionDec.reason,
    s1SigReason,
    s2Reason,
    spreadBps,
    rules.s1.maxSpreadBps,
    rules.s2.maxSpreadBps
  );

  return {
    asset,
    productId: product.productId,
    lastPrice,
    spreadBps,
    regime,
    regimeReason,
    sessionAllowed: sessionDec.allowed,
    sessionReason: sessionDec.reason,
    rsi14: Number(rsi14.toFixed(2)),
    atr15m: Number(atr15m.toFixed(4)),
    bbWidthPctile: Number(bbWidthPctile.toFixed(1)),
    adx1h: Number(adx1h.toFixed(1)),
    primaryBlocker,
    s1: {
      enabled: s1Enabled,
      ready: s1Enabled && s1Ready,
      primaryBlocker: s1Enabled ? s1SigReason : "Deshabilitado por usuario",
      gates: s1Gates,
    },
    s2: {
      enabled: s2Enabled,
      ready: s2Enabled && s2Armed,
      primaryBlocker: s2Enabled ? s2Reason : "Deshabilitado por usuario",
      gates: s2Gates,
    },
  };
}

function toChartLineSeries(
  candles: ReadonlyArray<CryptoCandle>,
  values: ReadonlyArray<number>,
  startIndex: number
): ChartPointLine[] {
  const out: ChartPointLine[] = [];
  for (let i = startIndex; i < candles.length; i++) {
    const v = values[i];
    if (Number.isFinite(v)) {
      out.push({ time: candles[i].ts, value: Number(v.toFixed(6)) });
    }
  }
  return out;
}

export function buildCoinbaseMarketChartsData(params: {
  asset: CryptoAssetSymbol;
  timeframe: "15m" | "1h";
  candles15m: ReadonlyArray<CryptoCandle>;
  candles1h: ReadonlyArray<CryptoCandle>;
  book: CoinbaseL2BookSummary | null;
  regimeDecision: CryptoRegimeDecision | null;
  gates: AssetLiveGateDiagnostics;
  rules: CoinbaseStrategyRulesConfig;
  product: CfmProductSpec;
  maxBars?: number;
}): CoinbaseMarketChartsPayload {
  const {
    asset,
    timeframe,
    candles15m,
    candles1h,
    book,
    gates,
    rules,
    product,
  } = params;

  const activeCandles = timeframe === "1h" ? candles1h : candles15m;
  const maxBars = Math.max(40, Math.min(320, params.maxBars ?? 200));
  const sliceStart = Math.max(0, activeCandles.length - maxBars);

  const closes = activeCandles.map((c) => c.close);
  const ema20 = computeEmaSeries(closes, 20);
  const ema50 = computeEmaSeries(closes, 50);
  const ema200 = computeEmaSeries(closes, 200);
  const bb = computeBollingerBandsSeries(closes, 20, rules.s2.layer1StdMult);
  const donchian = computePriorDonchianChannels(activeCandles, rules.s1.donchianPeriod);
  const vwap = computeUtcSessionVwapSeries(activeCandles);
  const rsiSeries = computeWilderRsiSeries(closes, 14);
  const atrObj = computeWilderAtrSeries(activeCandles, 14);

  const candlesOut: ChartCandlePoint[] = [];
  for (let i = sliceStart; i < activeCandles.length; i++) {
    const c = activeCandles[i];
    candlesOut.push({
      time: c.ts,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    });
  }

  const lastIdx = activeCandles.length - 1;
  const lastClose = lastIdx >= 0 ? activeCandles[lastIdx].close : 0;
  const firstClose = candlesOut.length > 0 ? candlesOut[0].close : 0;
  const lastPrice = book?.midPrice && book.midPrice > 0 ? book.midPrice : lastClose;
  const changePctWindow =
    firstClose > 0 && lastPrice > 0 ? Number((((lastPrice - firstClose) / firstClose) * 100).toFixed(2)) : 0;
  const latestRsi = lastIdx >= 0 && Number.isFinite(rsiSeries[lastIdx]) ? Number(rsiSeries[lastIdx].toFixed(2)) : 50;
  const latestAtr = lastIdx >= 0 && Number.isFinite(atrObj.atr[lastIdx]) ? Number(atrObj.atr[lastIdx].toFixed(4)) : 0;
  const latestAtrPct =
    lastIdx >= 0 && Number.isFinite(atrObj.atrPct[lastIdx]) ? Number(atrObj.atrPct[lastIdx].toFixed(2)) : 0;

  return {
    asset,
    productId: product.productId,
    timeframe,
    barsCount: candlesOut.length,
    lastPrice,
    changePctWindow,
    spreadBps: Number((book?.spreadBps ?? 0).toFixed(2)),
    bestBid: book?.bestBid ?? 0,
    bestAsk: book?.bestAsk ?? 0,
    rsi14: latestRsi,
    atr: latestAtr,
    atrPct: latestAtrPct,
    candles: candlesOut,
    overlays: {
      ema20: toChartLineSeries(activeCandles, ema20, sliceStart),
      ema50: toChartLineSeries(activeCandles, ema50, sliceStart),
      ema200: toChartLineSeries(activeCandles, ema200, sliceStart),
      bbUpper: toChartLineSeries(activeCandles, bb.upper, sliceStart),
      bbMiddle: toChartLineSeries(activeCandles, bb.middle, sliceStart),
      bbLower: toChartLineSeries(activeCandles, bb.lower, sliceStart),
      donchianUpper: toChartLineSeries(activeCandles, donchian.priorUpper, sliceStart),
      donchianLower: toChartLineSeries(activeCandles, donchian.priorLower, sliceStart),
      vwapUtc: toChartLineSeries(activeCandles, vwap, sliceStart),
    },
    gates,
  };
}

function buildAttributionBucket(
  key: string,
  label: string,
  trades: ReadonlyArray<CoinbaseTradeRecord>
): CoinbaseAttributionBucket {
  let wins = 0;
  let grossWin = 0;
  let grossLossAbs = 0;
  let netPnl = 0;
  let rSum = 0;

  for (const t of trades) {
    const pnl = Number(t.pnl_usd) || 0;
    const r = Number(t.realized_r) || 0;
    netPnl += pnl;
    rSum += r;
    if (pnl > 0) {
      wins++;
      grossWin += pnl;
    } else if (pnl < 0) {
      grossLossAbs += Math.abs(pnl);
    }
  }

  const pf = grossLossAbs > 0 ? grossWin / grossLossAbs : grossWin > 0 ? 99.99 : 0;
  return {
    key,
    label,
    tradesCount: trades.length,
    winsCount: wins,
    winRatePct: trades.length > 0 ? Number(((wins / trades.length) * 100).toFixed(1)) : 0,
    netPnlUsd: Number(netPnl.toFixed(2)),
    profitFactor: Number(Math.min(99.99, pf).toFixed(2)),
    expectancyR: trades.length > 0 ? Number((rSum / trades.length).toFixed(3)) : 0,
  };
}

export interface S1AssetValidationSemaphore {
  asset: CryptoAssetSymbol;
  tradesCount: number;
  winsCount: number;
  lossesCount: number;
  winRatePct: number;
  netPnlUsd: number;
  profitFactor: number;
  expectancyR: number;
  avgFeesFundingUsd: number;
  avgMfeR: number | null;
  avgMaeR: number | null;
  minTradesRequired: number;
  targetTradesMax: number;
  minProfitFactor: number;
  minExpectancyR: number;
  progressPct: number;
  meetsTradesTarget: boolean;
  meetsPfTarget: boolean;
  meetsExpectancyTarget: boolean;
  status: "READY_FOR_1CT_LIVE" | "VALIDATING_PAPER" | "NEGATIVE_EDGE";
  labelEs: string;
  missingCriteriaEs: string[];
}

export function computeS1AssetValidationSemaphores(
  trades: ReadonlyArray<CoinbaseTradeRecord>,
  targets?: {
    minTradesRequired?: number;
    targetTradesMax?: number;
    minProfitFactor?: number;
    minExpectancyR?: number;
  }
): Record<CryptoAssetSymbol, S1AssetValidationSemaphore> {
  const minTradesRequired = Math.max(5, Math.floor(Number(targets?.minTradesRequired) || 20));
  const targetTradesMax = Math.max(minTradesRequired, Math.floor(Number(targets?.targetTradesMax) || 30));
  const minProfitFactor = Number(targets?.minProfitFactor) || 1.3;
  const minExpectancyR = Number(targets?.minExpectancyR) || 0.15;

  const assets: CryptoAssetSymbol[] = ["BTC", "ETH", "SOL"];
  const result = {} as Record<CryptoAssetSymbol, S1AssetValidationSemaphore>;

  for (const asset of assets) {
    const matched = (Array.isArray(trades) ? trades : []).filter(
      (t) =>
        String(t.system || "").toUpperCase() === "S1" &&
        String(t.mode || "paper").trim().toLowerCase() === "paper" &&
        String(t.asset || "").trim().toUpperCase() === asset
    );

    let winsCount = 0;
    let lossesCount = 0;
    let grossProfit = 0;
    let grossLossAbs = 0;
    let netPnlUsd = 0;
    let totalFriction = 0;
    let rSum = 0;
    let mfeSum = 0;
    let mfeCnt = 0;
    let maeSum = 0;
    let maeCnt = 0;

    for (const t of matched) {
      const pnl = Number(t.pnl_usd) || 0;
      netPnlUsd += pnl;
      totalFriction += (Number(t.fee_usd) || 0) + (Number(t.funding_usd) || 0);
      rSum += Number(t.realized_r) || 0;
      if (pnl > 0) {
        winsCount++;
        grossProfit += pnl;
      } else if (pnl < 0) {
        lossesCount++;
        grossLossAbs += Math.abs(pnl);
      }
      if (t.mfe_r !== undefined && Number.isFinite(Number(t.mfe_r))) {
        mfeSum += Number(t.mfe_r);
        mfeCnt++;
      }
      if (t.mae_r !== undefined && Number.isFinite(Number(t.mae_r))) {
        maeSum += Number(t.mae_r);
        maeCnt++;
      }
    }

    const tradesCount = matched.length;
    const winRatePct = tradesCount > 0 ? Number(((winsCount / tradesCount) * 100).toFixed(1)) : 0;
    const profitFactor =
      grossLossAbs > 0
        ? Number(Math.min(99.99, grossProfit / grossLossAbs).toFixed(2))
        : grossProfit > 0
          ? 99.99
          : 0;
    const expectancyR = tradesCount > 0 ? Number((rSum / tradesCount).toFixed(3)) : 0;
    const avgFeesFundingUsd = tradesCount > 0 ? Number((totalFriction / tradesCount).toFixed(2)) : 0;

    const meetsTradesTarget = tradesCount >= minTradesRequired;
    const meetsPfTarget = tradesCount > 0 && profitFactor >= minProfitFactor;
    const meetsExpectancyTarget = tradesCount > 0 && expectancyR > minExpectancyR;

    const missingCriteriaEs: string[] = [];
    if (!meetsTradesTarget) {
      missingCriteriaEs.push(`Faltan ${minTradesRequired - tradesCount} trades (${tradesCount}/${minTradesRequired}–${targetTradesMax})`);
    }
    if (!meetsPfTarget) {
      missingCriteriaEs.push(`PF ${profitFactor.toFixed(2)} < ${minProfitFactor.toFixed(2)}`);
    }
    if (!meetsExpectancyTarget) {
      missingCriteriaEs.push(`Exp ${expectancyR >= 0 ? "+" : ""}${expectancyR.toFixed(2)}R ≤ +${minExpectancyR.toFixed(2)}R`);
    }

    let status: S1AssetValidationSemaphore["status"] = "VALIDATING_PAPER";
    let labelEs = "EN VALIDACIÓN PAPER";
    if (meetsTradesTarget && meetsPfTarget && meetsExpectancyTarget) {
      status = "READY_FOR_1CT_LIVE";
      labelEs = "APTO 1 CT LIVE";
    } else if (tradesCount >= 3 && (netPnlUsd < 0 || profitFactor < 1.0)) {
      status = "NEGATIVE_EDGE";
      labelEs = "NO APTO (EDGE NEGATIVO)";
    }

    result[asset] = {
      asset,
      tradesCount,
      winsCount,
      lossesCount,
      winRatePct,
      netPnlUsd: Number(netPnlUsd.toFixed(2)),
      profitFactor,
      expectancyR,
      avgFeesFundingUsd,
      avgMfeR: mfeCnt > 0 ? Number((mfeSum / mfeCnt).toFixed(2)) : null,
      avgMaeR: maeCnt > 0 ? Number((maeSum / maeCnt).toFixed(2)) : null,
      minTradesRequired,
      targetTradesMax,
      minProfitFactor,
      minExpectancyR,
      progressPct: Math.min(100, Math.round((tradesCount / minTradesRequired) * 100)),
      meetsTradesTarget,
      meetsPfTarget,
      meetsExpectancyTarget,
      status,
      labelEs,
      missingCriteriaEs,
    };
  }

  return result;
}

export interface CoinbaseAnalyticsCapitalBase {
  mode: "paper" | "live_real";
  label: "Base Paper" | "Base Real Coinbase";
  initialCapitalUsd: number;
  paperBaseUsd: number;
  realCoinbaseBalanceUsd: number | null;
  realBalanceSource: string | null;
  realBalanceFetchedAtIso: string | null;
}

export function resolveCoinbaseAnalyticsCapitalBase(params: {
  modeFilter: "all" | "paper" | "live";
  paperTotalCapitalUsd?: number | null;
  s1Pct: number;
  s2Pct: number;
  fallbackCryptoCapitalUsd?: number | null;
  realCoinbaseBalanceUsd?: number | null;
  realBalanceSource?: string | null;
  realBalanceFetchedAtIso?: string | null;
}): CoinbaseAnalyticsCapitalBase {
  const cryptoPct = Math.max(0, Math.min(100, (Number(params.s1Pct) || 0) + (Number(params.s2Pct) || 0)));
  const rawPaperTotal = Number(params.paperTotalCapitalUsd);
  const paperTotal = Number.isFinite(rawPaperTotal) && rawPaperTotal >= 1 ? rawPaperTotal : 7000;
  const computedPaperCrypto = cryptoPct > 0 ? Number(((paperTotal * cryptoPct) / 100).toFixed(2)) : 0;
  const fallbackCrypto = Number(params.fallbackCryptoCapitalUsd);
  const paperBaseUsd =
    computedPaperCrypto >= 1
      ? computedPaperCrypto
      : Number.isFinite(fallbackCrypto) && fallbackCrypto >= 1
        ? Number(fallbackCrypto.toFixed(2))
        : 5250;

  const hasRealBal =
    params.realCoinbaseBalanceUsd !== null &&
    params.realCoinbaseBalanceUsd !== undefined &&
    Number.isFinite(Number(params.realCoinbaseBalanceUsd)) &&
    Number(params.realCoinbaseBalanceUsd) >= 0;
  const realBalanceUsd = hasRealBal ? Number(Number(params.realCoinbaseBalanceUsd).toFixed(2)) : null;

  if (params.modeFilter === "live") {
    return {
      mode: "live_real",
      label: "Base Real Coinbase",
      initialCapitalUsd: realBalanceUsd !== null ? realBalanceUsd : 0,
      paperBaseUsd,
      realCoinbaseBalanceUsd: realBalanceUsd,
      realBalanceSource: params.realBalanceSource || null,
      realBalanceFetchedAtIso: params.realBalanceFetchedAtIso || null,
    };
  }

  return {
    mode: "paper",
    label: "Base Paper",
    initialCapitalUsd: paperBaseUsd,
    paperBaseUsd,
    realCoinbaseBalanceUsd: realBalanceUsd,
    realBalanceSource: params.realBalanceSource || null,
    realBalanceFetchedAtIso: params.realBalanceFetchedAtIso || null,
  };
}

export function buildCoinbaseAnalyticsReport(params: {
  trades: ReadonlyArray<CoinbaseTradeRecord>;
  snapshots?: ReadonlyArray<CoinbaseEquitySnapshot>;
  initialCapitalUsd: number;
  modeFilter?: "all" | "paper" | "live";
  assetFilter?: "ALL" | CryptoAssetSymbol;
}): CoinbaseAnalyticsReport {
  const modeFilter = String(params.modeFilter || "all").trim().toLowerCase() as "all" | "paper" | "live";
  const assetFilter = String(params.assetFilter || "ALL").trim().toUpperCase() as "ALL" | CryptoAssetSymbol;
  const rawCap = Number(params.initialCapitalUsd);
  const initialCapitalUsd = Number.isFinite(rawCap) && rawCap >= 0 ? Number(rawCap.toFixed(2)) : 5250;

  const normMode = (m: unknown): "paper" | "live" =>
    String(m || "paper").trim().toLowerCase() === "live" ? "live" : "paper";
  const normAsset = (a: unknown): string => String(a || "").trim().toUpperCase();

  const allTrades = Array.isArray(params.trades)
    ? params.trades.filter((t) => Boolean(t) && !t.archived)
    : [];
  const assetMatchedAllModes = allTrades.filter((t) =>
    assetFilter === "ALL" ? true : normAsset(t.asset) === assetFilter
  );
  const modeCounts = {
    all: assetMatchedAllModes.length,
    paper: assetMatchedAllModes.filter((t) => normMode(t.mode) === "paper").length,
    live: assetMatchedAllModes.filter((t) => normMode(t.mode) === "live").length,
  };

  const filteredTrades = assetMatchedAllModes
    .filter((t) => (modeFilter === "all" ? true : normMode(t.mode) === modeFilter))
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.closed_at || a.created_at);
      const tb = Date.parse(b.closed_at || b.created_at);
      if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

  let winsCount = 0;
  let lossesCount = 0;
  let grossProfit = 0;
  let grossLossAbs = 0;
  let netPnl = 0;
  let totalFees = 0;
  let totalFunding = 0;
  let rSum = 0;

  for (const t of filteredTrades) {
    const pnl = Number(t.pnl_usd) || 0;
    netPnl += pnl;
    totalFees += Number(t.fee_usd) || 0;
    totalFunding += Number(t.funding_usd) || 0;
    rSum += Number(t.realized_r) || 0;
    if (pnl > 0) {
      winsCount++;
      grossProfit += pnl;
    } else if (pnl < 0) {
      lossesCount++;
      grossLossAbs += Math.abs(pnl);
    }
  }

  // Build equity curve from filtered trades if snapshots are absent or asset/mode-filtered
  const equityCurve: CoinbaseAnalyticsEquityPoint[] = [];
  const canUseSnapshots =
    assetFilter === "ALL" &&
    Array.isArray(params.snapshots) &&
    params.snapshots.length >= 2 &&
    filteredTrades.length === 0;

  let peakEq = initialCapitalUsd;
  let maxDdPct = 0;

  if (canUseSnapshots && params.snapshots) {
    const snaps = params.snapshots.filter((s) => (modeFilter === "all" ? true : s.mode === modeFilter));
    for (const s of snaps) {
      const tsSec = Math.floor(Date.parse(s.ts_iso) / 1000);
      if (!Number.isFinite(tsSec) || tsSec <= 0) continue;
      const eq = Number(s.equity_usd) || initialCapitalUsd;
      if (eq > peakEq) peakEq = eq;
      const ddPct = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
      equityCurve.push({
        time: tsSec,
        tsIso: s.ts_iso,
        equityUsd: Number(eq.toFixed(2)),
        drawdownPct: Number((-ddPct).toFixed(2)),
        cumPnlUsd: Number((eq - initialCapitalUsd).toFixed(2)),
      });
    }
  } else {
    let cumPnl = 0;
    let lastTs = 0;
    for (const t of filteredTrades) {
      let tsSec = Math.floor(Date.parse(t.created_at) / 1000);
      if (!Number.isFinite(tsSec) || tsSec <= 0) tsSec = lastTs + 60;
      if (tsSec <= lastTs) tsSec = lastTs + 1;
      lastTs = tsSec;

      cumPnl += Number(t.pnl_usd) || 0;
      const eq = initialCapitalUsd + cumPnl;
      if (eq > peakEq) peakEq = eq;
      const ddPct = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
      equityCurve.push({
        time: tsSec,
        tsIso: t.created_at,
        equityUsd: Number(eq.toFixed(2)),
        drawdownPct: Number((-ddPct).toFixed(2)),
        cumPnlUsd: Number(cumPnl.toFixed(2)),
      });
    }
  }

  const profitFactor =
    grossLossAbs > 0 ? grossProfit / grossLossAbs : grossProfit > 0 ? 99.99 : 0;
  const currentEquityUsd =
    equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].equityUsd : initialCapitalUsd + netPnl;

  const bySystem: CoinbaseAttributionBucket[] = [
    buildAttributionBucket(
      "S1",
      "S1 · Tendencia & Rupturas",
      filteredTrades.filter((t) => t.system === "S1")
    ),
    buildAttributionBucket(
      "S2",
      "S2 · Maker Rango",
      filteredTrades.filter((t) => t.system === "S2")
    ),
  ];

  const byAsset: CoinbaseAttributionBucket[] = (["BTC", "ETH", "SOL"] as CryptoAssetSymbol[]).map((a) =>
    buildAttributionBucket(a, a, filteredTrades.filter((t) => t.asset === a))
  );

  const reasonMap = new Map<string, { reason: string; count: number; netPnlUsd: number }>();
  for (const t of filteredTrades) {
    const r = String(t.exit_reason || "OTHER");
    const cur = reasonMap.get(r) || { reason: r, count: 0, netPnlUsd: 0 };
    cur.count += 1;
    cur.netPnlUsd = Number((cur.netPnlUsd + (Number(t.pnl_usd) || 0)).toFixed(2));
    reasonMap.set(r, cur);
  }
  const byExitReason = Array.from(reasonMap.values()).sort((a, b) => b.count - a.count);

  const rBuckets: CoinbaseRMultipleBucket[] = [
    { label: "< -1.5R", minR: -Infinity, maxR: -1.5, count: 0 },
    { label: "-1.5..-0.5R", minR: -1.5, maxR: -0.5, count: 0 },
    { label: "-0.5..0R", minR: -0.5, maxR: 0, count: 0 },
    { label: "0..+1R", minR: 0, maxR: 1.0, count: 0 },
    { label: "+1..+2R", minR: 1.0, maxR: 2.0, count: 0 },
    { label: "≥ +2R", minR: 2.0, maxR: Infinity, count: 0 },
  ];
  for (const t of filteredTrades) {
    const r = Number(t.realized_r) || 0;
    for (const b of rBuckets) {
      if (r >= b.minR && r < b.maxR) {
        b.count += 1;
        break;
      }
    }
  }

  const tradesDesc = filteredTrades
    .slice()
    .reverse()
    .map((t) => enrichCoinbaseTradeRecord(t));

  return {
    summary: {
      tradesCount: filteredTrades.length,
      winsCount,
      lossesCount,
      winRatePct:
        filteredTrades.length > 0 ? Number(((winsCount / filteredTrades.length) * 100).toFixed(1)) : 0,
      netPnlUsd: Number(netPnl.toFixed(2)),
      grossProfitUsd: Number(grossProfit.toFixed(2)),
      grossLossUsd: Number((-grossLossAbs).toFixed(2)),
      profitFactor: Number(Math.min(99.99, profitFactor).toFixed(2)),
      expectancyR:
        filteredTrades.length > 0 ? Number((rSum / filteredTrades.length).toFixed(3)) : 0,
      avgWinUsd: winsCount > 0 ? Number((grossProfit / winsCount).toFixed(2)) : 0,
      avgLossUsd: lossesCount > 0 ? Number((-grossLossAbs / lossesCount).toFixed(2)) : 0,
      totalFeesUsd: Number(totalFees.toFixed(2)),
      totalFundingUsd: Number(totalFunding.toFixed(2)),
      maxDrawdownPct: Number(maxDdPct.toFixed(2)),
      initialCapitalUsd: Number(initialCapitalUsd.toFixed(2)),
      currentEquityUsd: Number(currentEquityUsd.toFixed(2)),
    },
    modeCounts,
    equityCurve,
    bySystem,
    byAsset,
    byExitReason,
    rHistogram: rBuckets.map(({ label, minR, maxR, count }) => ({
      label,
      minR: Number.isFinite(minR) ? minR : -99,
      maxR: Number.isFinite(maxR) ? maxR : 99,
      count,
    })),
    trades: tradesDesc,
  };
}
