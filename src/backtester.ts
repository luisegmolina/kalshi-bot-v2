import { getLocalDateInfo, type BotConfig } from "./database.js";
import { computeAdaptiveRoundTradeCap } from "./executionOptimizer.js";
import { getKalshi15mSeriesInfo } from "./kalshiSeries.js";
import {
  atrPctCalc,
  bollingerCalc,
  computeKellyContracts,
  ema,
  evaluateEndgameBlockHarvest,
  FASE1_MAX_ENTRY_PRICE_CENTS,
  isBasisProneCategory,
  isEndgameEliteSeries,
  kalshiMakerFeeCents,
  kalshiTakerFeeCents,
  normalCdf,
  phaseTpSl,
  preRoundContext,
  rsiCalc,
  vwapAndVolume,
  type Candle,
} from "./marketAnalyzer.js";
import { computeAllProbModels } from "./probModels.js";
import {
  computeSmartMakerEdgeCreditCents,
  evaluatePreEndgameDiscountHarvest,
} from "./quantBoosters.js";
import { PRESETS_CFG, calcExitProtectionLevels } from "./presets.js";
import { extractAdaptivePresetPatch, getActiveProfileRiskMult } from "./autoProfileSelector.js";
import {
  rankProfiles,
  assessSizeStability,
  STABILITY_SIZES_USD,
  type ProfileRanking,
  type SizeStabilityAssessment,
} from "./profileRanking.js";
import { computeDynamicPositionSize, HARD_MAX_CONTRACTS_PER_ORDER, HARD_MAX_ORDER_USD, type SizingMode } from "./positionSizing.js";
import { getRegime, type RegimeFilter } from "./regime.js";

export { PRESETS_CFG };

const COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/{pair}/candles";
const BINANCE_ENDPOINTS = [
  "https://api.binance.us/api/v3/klines",
  "https://api.binance.com/api/v3/klines",
];

interface HistCandle extends Candle {
  ts: number;
}

/** Vela 1m con timestamp (tipo público para walk-forward y tests). */
export type HistCandleLike = HistCandle;

function makerFeeUsd(priceCents: number, contracts: number): number {
  const p = Math.max(1, Math.min(99, Math.trunc(priceCents))) / 100;
  return Number((0.0175 * p * (1 - p) * contracts).toFixed(4));
}

function takerFeeUsd(priceCents: number, contracts: number): number {
  const p = Math.max(1, Math.min(99, Math.trunc(priceCents))) / 100;
  return Number((0.07 * p * (1 - p) * contracts).toFixed(4));
}

async function fetchJson(url: string, timeoutMs = 8000, init?: RequestInit): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      ...init,
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; KalshiQuantPro/3.0)",
        ...(init?.headers || {}),
      },
      signal: controller.signal,
    });
    if (!r.ok) {
      r.body?.cancel().catch(() => {});
      return null;
    }
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchHistory1m(
  seriesTicker: string,
  hours = 24,
  opts: { endMs?: number } = {}
): Promise<[string, HistCandle[]]> {
  // Parte 1, tarea 3: ventana hasta 14 días (336h) para walk-forward con
  // varios folds; el ranking por defecto usa 7 días (168h). La paginación
  // de Coinbase ya pedía en tramos de 295 velas, así que 10.080 velas
  // (7 días) son ~35 peticiones, no un cambio de protocolo.
  const hrs = Math.max(4, Math.min(336, Math.trunc(hours || 24)));
  const info = getKalshi15mSeriesInfo(seriesTicker);
  const { asset, binanceSym, coinbasePair, krakenPair, hyperliquidCoin, yahooSym } = info;
  const totalMins = (hrs + 2) * 60;
  // Parte 1, tarea 5 (reproducibilidad): la ventana se CONGELA al iniciar
  // la corrida. `endMs` permite fijar el borde derecho; por defecto es el
  // minuto actual. Las consultas usan end=endMs, así que la vela en
  // formación (ts >= endMs) queda excluida; abajo se descarta por seguridad.
  const endMs = opts.endMs ?? Math.floor(Date.now() / 60_000) * 60_000;
  const startLimitMs = endMs - totalMins * 60_000;
  const byTs = new Map<number, HistCandle>();

  if (coinbasePair) {
    let curEndMs = endMs;
    while (curEndMs > startLimitMs) {
      const curStartMs = Math.max(startLimitMs, curEndMs - 295 * 60_000);
      const qs = new URLSearchParams({
        granularity: "60",
        start: new Date(curStartMs).toISOString(),
        end: new Date(curEndMs).toISOString(),
      }).toString();
      const rows = await fetchJson(`${COINBASE_CANDLES_URL.replace("{pair}", encodeURIComponent(coinbasePair))}?${qs}`);
      if (Array.isArray(rows)) {
        for (const c of rows) {
          const ts = Math.trunc(Number(c[0]));
          byTs.set(ts, {
            ts,
            low: Number(c[1]),
            high: Number(c[2]),
            open: Number(c[3]),
            close: Number(c[4]),
            volume: Math.max(Number(c[5] || 0), 1e-6),
          });
        }
      } else {
        break;
      }
      curEndMs = curStartMs;
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  if (byTs.size < hrs * 50 && binanceSym) {
    for (const url of BINANCE_ENDPOINTS) {
      byTs.clear();
      let curMs = startLimitMs;
      while (curMs < endMs) {
        const qs = new URLSearchParams({
          symbol: binanceSym,
          interval: "1m",
          startTime: String(curMs),
          endTime: String(endMs),
          limit: "1000",
        }).toString();
        const rows = await fetchJson(`${url}?${qs}`);
        if (!Array.isArray(rows) || !rows.length) break;
        for (const c of rows) {
          const ts = Math.trunc(Number(c[0]) / 1000);
          byTs.set(ts, {
            ts,
            open: Number(c[1]),
            high: Number(c[2]),
            low: Number(c[3]),
            close: Number(c[4]),
            volume: Math.max(Number(c[5] || 0), 1e-6),
          });
        }
        curMs = Number(rows[rows.length - 1][0]) + 60_000;
        if (rows.length < 1000) break;
      }
      if (byTs.size >= hrs * 50) break;
    }
  }

  if (byTs.size < 240 && hyperliquidCoin) {
    const hlRows = await fetchJson("https://api.hyperliquid.xyz/info", 6000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "candleSnapshot",
        req: { coin: hyperliquidCoin, interval: "1m", startTime: startLimitMs, endTime: endMs },
      }),
    });
    if (Array.isArray(hlRows)) {
      for (const c of hlRows) {
        const ts = Math.trunc(Number(c.t) / 1000);
        if (ts > 0 && Number(c.c) > 0) {
          byTs.set(ts, {
            ts,
            open: Number(c.o),
            high: Number(c.h),
            low: Number(c.l),
            close: Number(c.c),
            volume: Math.max(Number(c.v || 0), 1e-6),
          });
        }
      }
    }
  }

  if (byTs.size < 240 && krakenPair) {
    const sinceSec = Math.floor(startLimitMs / 1000);
    const krData = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(krakenPair)}&interval=1&since=${sinceSec}`);
    const krRes = krData?.result;
    if (krRes && typeof krRes === "object") {
      const kKey = Object.keys(krRes).find((k) => k !== "last" && Array.isArray(krRes[k]));
      if (kKey) {
        for (const c of krRes[kKey]) {
          const ts = Math.trunc(Number(c[0]));
          if (ts > 0) {
            byTs.set(ts, {
              ts,
              open: Number(c[1]),
              high: Number(c[2]),
              low: Number(c[3]),
              close: Number(c[4]),
              volume: Math.max(Number(c[6] ?? c[5] ?? 0), 1e-6),
            });
          }
        }
      }
    }
  }

  if (byTs.size < 180 && yahooSym) {
    const yRaw = await fetchJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1m&range=5d`,
      7000
    );
    const yRes = yRaw?.chart?.result?.[0];
    const tsArr: any[] = yRes?.timestamp || [];
    const q = yRes?.indicators?.quote?.[0] || {};
    const yCandles: HistCandle[] = [];
    for (let i = 0; i < tsArr.length; i++) {
      const ts = Math.trunc(Number(tsArr[i]));
      const o = Number(q.open?.[i]);
      const h = Number(q.high?.[i]);
      const l = Number(q.low?.[i]);
      const c = Number(q.close?.[i]);
      if (!Number.isFinite(ts) || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || c <= 0) {
        continue;
      }
      const rawV = Number(q.volume?.[i]);
      const v = Number.isFinite(rawV) && rawV > 0 ? rawV : Math.max(Math.abs(h - l), c * 0.0001, 1e-6);
      yCandles.push({ ts, open: o, high: h, low: l, close: c, volume: v });
    }
    // Keep the most recent `totalMins` active trading minutes so non-24/7 markets (Indices/Commodities/Forex) work even on weekends
    for (const yc of yCandles.slice(-totalMins)) {
      byTs.set(yc.ts, yc);
    }
  }

  const candles = Array.from(byTs.keys())
    .sort((a, b) => a - b)
    // Ventana congelada: fuera la vela en formación (ts >= endMs) y fuera
    // de rango; lo que queda es el snapshot exacto de esta corrida.
    .filter((k) => k < endMs / 1000 && k >= startLimitMs / 1000)
    .map((k) => byTs.get(k)!);
  if (candles.length < 120) {
    throw new Error(`Datos históricos insuficientes para ${asset} (${candles.length} velas).`);
  }
  return [asset, candles];
}

function mmQuote(
  price: number,
  prevPrice: number,
  target: number,
  mmSigma1m: number,
  minutesLeft: number,
  atrPct: number
): [number, number, number, number] {
  const tMin = Math.max(minutesLeft, 0.15);
  const sigmaT = Math.max(mmSigma1m, 0.00045) * Math.sqrt(tMin);
  const refP = prevPrice > 0 ? 0.72 * price + 0.28 * prevPrice : price;
  const z = Math.log(Math.max(refP, 1e-9) / Math.max(target, 1e-9)) / sigmaT;
  const prob = Math.max(0.01, Math.min(0.99, normalCdf(z)));
  const mid = Math.max(2, Math.min(98, Math.round(prob * 100)));
  const halfSp = atrPct < 0.12 ? 1 : 2;
  const yesBid = Math.max(1, Math.min(98, mid - halfSp));
  const yesAsk = Math.max(yesBid + 1, Math.min(99, mid + halfSp));
  const noBid = Math.max(1, Math.min(98, 100 - yesAsk));
  const noAsk = Math.max(noBid + 1, Math.min(99, 100 - yesBid));
  return [yesBid, yesAsk, noBid, noAsk];
}

function evaluateSignalSync(
  candles60: HistCandle[],
  cfg: Partial<BotConfig>,
  targetPrice: number,
  minutesLeft: number,
  yesAsk: number,
  noAsk: number,
  yesBid: number,
  noBid: number,
  balanceUsd: number,
  remainingDailyUsd: number
): ["yes" | "no" | "wait", number, number, number] {
  const closes = candles60.map((c) => c.close);
  const price = closes[closes.length - 1];
  const ema5 = ema(closes.slice(-20), 5);
  const ema15 = ema(closes.slice(-30), 15);
  const rsi = rsiCalc(closes, 14);
  const atrPct = atrPctCalc(candles60, 14);
  const [, , , bbPos] = bollingerCalc(closes, 20, 2.0);
  const [vwap, volRatio] = vwapAndVolume(candles60, 20);

  const c3 = closes.length >= 4 ? closes[closes.length - 4] : closes[0];
  const c15 = closes.length >= 16 ? closes[closes.length - 16] : closes[0];
  const chg3m = c3 ? ((price - c3) / c3) * 100 : 0;
  const chg15m = c15 ? ((price - c15) / c15) * 100 : 0;

  const probModels = computeAllProbModels({
    price,
    targetPrice,
    candles: candles60,
    minutesLeft,
    yesIsAbove: true,
    ema5,
    ema15,
    vwap,
    rsi,
    atrPct,
    bbPos,
    chg3mPct: chg3m,
    chg15mPct: chg15m,
    yesAsk,
    yesBid,
    noAsk,
    noBid,
    activeModel: cfg.prob_model || "ensemble",
  });
  const fairProbYes = probModels.fair_prob_yes;
  const fairYesC = Number((fairProbYes * 100).toFixed(1));
  const fairNoC = Number(((1 - fairProbYes) * 100).toFixed(1));
  const spreadYes = Math.max(0, yesAsk - yesBid);
  const spreadNo = Math.max(0, noAsk - noBid);
  const useMakerEdge = Boolean(Number(cfg.maker_entry ?? 0));
  const smartMakerOn = Number(cfg.smart_maker_first_enabled ?? 1) !== 0;
  const effYesPx = useMakerEdge && spreadYes >= 2 ? Math.min(yesAsk - 1, yesBid + 1) : yesAsk;
  const effNoPx = useMakerEdge && spreadNo >= 2 ? Math.min(noAsk - 1, noBid + 1) : noAsk;
  const smCredYes = computeSmartMakerEdgeCreditCents({
    enabled: smartMakerOn,
    legacyMakerEntry: useMakerEdge,
    isEndgame: cfg.strategy_mode === "endgame_safe",
    askCents: yesAsk,
    bidCents: yesBid,
    minutesLeft,
  });
  const smCredNo = computeSmartMakerEdgeCreditCents({
    enabled: smartMakerOn,
    legacyMakerEntry: useMakerEdge,
    isEndgame: cfg.strategy_mode === "endgame_safe",
    askCents: noAsk,
    bidCents: noBid,
    minutesLeft,
  });
  const edgeYes = Number(
    (fairYesC - effYesPx - (useMakerEdge && spreadYes >= 2 ? kalshiMakerFeeCents(effYesPx) : kalshiTakerFeeCents(effYesPx)) + smCredYes).toFixed(1)
  );
  const edgeNo = Number(
    (fairNoC - effNoPx - (useMakerEdge && spreadNo >= 2 ? kalshiMakerFeeCents(effNoPx) : kalshiTakerFeeCents(effNoPx)) + smCredNo).toFixed(1)
  );

  const seriesInfo = getKalshi15mSeriesInfo(cfg.series_ticker || "KXBTC15M");
  const atrScale = seriesInfo.atrScale || 1.0;
  const effMinAtr = Number(cfg.min_atr_pct ?? 0.04) * atrScale;
  const rawMaxAtr = Number(cfg.max_atr_pct ?? 0.35);
  const effMaxAtr = rawMaxAtr > 0 ? rawMaxAtr * Math.max(atrScale, 0.5) : 0;

  const emaGapPct = ema15 ? ((ema5 - ema15) / ema15) * 100 : 0;
  let regime = "RANGO LATERAL";
  if (Math.abs(emaGapPct) >= 0.08 * atrScale || Math.abs(chg15m) >= 0.35 * atrScale) {
    regime = emaGapPct > 0 ? "TENDENCIA ALCISTA" : "TENDENCIA BAJISTA";
  } else if (atrPct < effMinAtr) {
    regime = "MERCADO MUERTO";
  }

  const ctx60m = preRoundContext(candles60, closes);
  const strategy = cfg.strategy_mode || "pro_context";
  const rsiOb = Number(cfg.rsi_overbought ?? 72);
  const rsiOs = Number(cfg.rsi_oversold ?? 28);
  const minEdge = Number(cfg.min_edge_cents ?? 5);
  const maxSpread = Math.trunc(Number(cfg.max_spread_cents ?? 6));
  const minAtr = effMinAtr;
  const maxAtr = effMaxAtr;

  let decision: "yes" | "no" | "wait" = "wait";
  let chosenProb = 0.5;
  let chosenAsk: number | null = null;

  if (strategy === "pro_context" || strategy === "pro_quant" || strategy === "copilot_manual") {
    if (atrPct >= minAtr) {
      const bestSide: "yes" | "no" = edgeYes >= edgeNo ? "yes" : "no";
      const bestEdge = bestSide === "yes" ? edgeYes : edgeNo;
      const bestAsk = bestSide === "yes" ? yesAsk : noAsk;
      const bestSpread = bestSide === "yes" ? spreadYes : spreadNo;
      const bestProb = bestSide === "yes" ? fairProbYes : 1 - fairProbYes;
      let score = 0;
      if (bestEdge >= minEdge) score += 2;
      if (bestSide === "yes" && (price >= vwap || ema5 > ema15)) score += 1;
      else if (bestSide === "no" && (price <= vwap || ema5 < ema15)) score += 1;
      if (bestSide === "yes" && (rsi <= rsiOs || bbPos <= 18 || (regime === "TENDENCIA ALCISTA" && chg3m > 0.05))) score += 1;
      else if (bestSide === "no" && (rsi >= rsiOb || bbPos >= 82 || (regime === "TENDENCIA BAJISTA" && chg3m < -0.05))) score += 1;
      if (volRatio >= 1.15) score += 1;

      let effMinEdge = minEdge;
      if (ctx60m.bias === bestSide) score = Math.min(5, score + 1);
      else if ((ctx60m.bias === "yes" || ctx60m.bias === "no") && ctx60m.bias !== bestSide) {
        score = Math.max(0, score - 1);
        effMinEdge = minEdge + 2.0;
      }
      if (bestSpread <= maxSpread && bestEdge >= effMinEdge && score >= 3) {
        decision = bestSide;
        chosenProb = bestProb;
        chosenAsk = bestAsk;
      }
    }
  } else if (strategy === "smart_15m_automaton") {
    const minMidM = Math.max(2.6, Number(cfg.midround_min_minutes ?? 2.8));
    const minStrikeAtrCfg = Number(cfg.midround_min_strike_atr ?? 0.15);
    const effMinAtrDist = minutesLeft <= 8.5 ? minStrikeAtrCfg : Math.min(minStrikeAtrCfg, 0.10);
    const distAtrNow = atrPct > 0 && targetPrice > 0 ? Math.abs(((price - targetPrice) / targetPrice) * 100) / atrPct : 99;
    const yesWinNow = price > targetPrice;
    const momMin = 0.012 * Math.max(0.25, atrScale);
    const maxAdvMom = 0.02 * Math.max(0.25, atrScale);

    if (atrPct >= minAtr && minutesLeft <= 13.85 && minutesLeft >= minMidM && distAtrNow >= effMinAtrDist) {
      const yesConf = (ema5 > ema15 ? 1 : 0) + (price >= vwap ? 1 : 0) + (chg3m >= momMin ? 1 : 0);
      const noConf = (ema5 < ema15 ? 1 : 0) + (price <= vwap ? 1 : 0) + (chg3m <= -momMin ? 1 : 0);
      const yesMacroOk =
        ctx60m.bias === "yes"
          ? yesConf >= 1 && chg3m >= -maxAdvMom && edgeYes >= minEdge
          : ctx60m.bias === "wait"
          ? yesConf >= 2 && chg3m >= -maxAdvMom && edgeYes >= minEdge
          : yesConf >= 3 && chg3m >= momMin && edgeYes >= minEdge + 1.5;
      const noMacroOk =
        ctx60m.bias === "no"
          ? noConf >= 1 && chg3m <= maxAdvMom && edgeNo >= minEdge
          : ctx60m.bias === "wait"
          ? noConf >= 2 && chg3m <= maxAdvMom && edgeNo >= minEdge
          : noConf >= 3 && chg3m <= -momMin && edgeNo >= minEdge + 1.5;

      const phaseMaxAsk = minutesLeft > 9.5 ? FASE1_MAX_ENTRY_PRICE_CENTS : 76;
      const trendYes = yesWinNow && yesAsk >= 34 && yesAsk <= phaseMaxAsk && yesMacroOk && spreadYes <= maxSpread;
      const trendNo = !yesWinNow && noAsk >= 34 && noAsk <= phaseMaxAsk && noMacroOk && spreadNo <= maxSpread;
      const isChop = regime === "RANGO LATERAL" && minutesLeft <= 9.5;
      const revYes = isChop && (rsi <= rsiOs || bbPos <= 16) && edgeYes >= minEdge + 1.5 && spreadYes <= maxSpread;
      const revNo = isChop && (rsi >= rsiOb || bbPos >= 84) && edgeNo >= minEdge + 1.5 && spreadNo <= maxSpread;

      if (trendYes && edgeYes >= edgeNo) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (trendNo && edgeNo > edgeYes) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      } else if (revYes && edgeYes >= edgeNo) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (revNo && edgeNo > edgeYes) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    }
  } else if (strategy === "chop_reversion") {
    if (atrPct >= minAtr) {
      const spikeUp = (rsi >= rsiOb || bbPos >= 86) && (chg3m >= 0.1 || price > vwap * 1.001);
      const spikeDn = (rsi <= rsiOs || bbPos <= 14) && (chg3m <= -0.1 || price < vwap * 0.999);
      const cMin = Math.trunc(Number(cfg.min_price_cents ?? 16));
      const cMax = Math.trunc(Number(cfg.max_price_cents ?? 46));
      if (spikeDn && edgeYes >= minEdge && spreadYes <= maxSpread && yesAsk >= cMin && yesAsk <= cMax) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (spikeUp && edgeNo >= minEdge && spreadNo <= maxSpread && noAsk >= cMin && noAsk <= cMax) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    }
  } else if (strategy === "endgame_safe" || strategy === "copilot_endgame") {
    const winMax = Math.min(2.5, Math.max(0.95, Number(cfg.max_minutes_left ?? 1.5)));
    const winMin = Math.max(0.3, Math.min(winMax - 0.1, Number(cfg.min_minutes_left ?? 0.45)));
    if (minutesLeft >= winMin && minutesLeft <= winMax) {
      const distUsd = Math.abs(price - targetPrice);
      const atrUsd = (Math.max(atrPct, 0.02) / 100) * price;
      const minSafeDist = Math.max(2.0 * atrUsd, price * 0.0009);
      const winSide: "yes" | "no" = price > targetPrice ? "yes" : "no";
      const wAsk = winSide === "yes" ? yesAsk : noAsk;
      const wEdge = winSide === "yes" ? edgeYes : edgeNo;
      const wSp = winSide === "yes" ? spreadYes : spreadNo;
      const cMin = Math.trunc(Number(cfg.min_price_cents ?? 84));
      const cMax = Math.trunc(Number(cfg.max_price_cents ?? 96));
      if (distUsd >= minSafeDist && wSp <= maxSpread && wEdge >= minEdge && wAsk >= cMin && wAsk <= cMax) {
        decision = winSide;
        chosenProb = winSide === "yes" ? fairProbYes : 1 - fairProbYes;
        chosenAsk = wAsk;
      }
    }
  } else if (strategy === "round_winner" || strategy === "ai_quant_hybrid" || strategy === "ai_gemini") {
    const preBias = ctx60m.bias;
    if (atrPct >= minAtr && (preBias === "yes" || preBias === "no")) {
      const sEdge = preBias === "yes" ? edgeYes : edgeNo;
      const sAsk = preBias === "yes" ? yesAsk : noAsk;
      const sSp = preBias === "yes" ? spreadYes : spreadNo;
      const onWin = preBias === "yes" ? price >= targetPrice : price <= targetPrice;
      const momOk = preBias === "yes" ? chg3m >= -0.02 : chg3m <= 0.02;
      const exhausted = (preBias === "yes" && rsi >= 78) || (preBias === "no" && rsi <= 22);
      if (!exhausted && sSp <= maxSpread && sEdge >= minEdge && (minutesLeft >= 7.0 || (onWin && momOk))) {
        decision = preBias;
        chosenProb = preBias === "yes" ? fairProbYes : 1 - fairProbYes;
        chosenAsk = sAsk;
      }
    }
  } else if (strategy === "auto_hybrid" || strategy === "auto_trend" || strategy === "auto_reversion") {
    if (strategy === "auto_reversion") {
      if (rsi <= rsiOs && (chg3m <= -0.15 || bbPos <= 15)) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (rsi >= rsiOb && (chg3m >= 0.15 || bbPos >= 85)) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    } else if (strategy === "auto_trend") {
      if (ema5 > ema15 && price > vwap && chg3m > 0.05) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (ema5 < ema15 && price < vwap && chg3m < -0.05) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    } else {
      if (rsi <= rsiOs && bbPos <= 20) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (rsi >= rsiOb && bbPos >= 80) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      } else if (ema5 > ema15 && chg3m > 0.08 && volRatio >= 1.1) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (ema5 < ema15 && chg3m < -0.08 && volRatio >= 1.1) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    }
    if ((strategy === "auto_trend" || strategy === "auto_hybrid") && (decision === "yes" || decision === "no")) {
      if ((ctx60m.bias === "yes" || ctx60m.bias === "no") && ctx60m.bias !== decision && !(rsi <= rsiOs || rsi >= rsiOb)) {
        decision = "wait";
      }
    }
  }

  let isAutoEndgame = false;
  if (decision === "wait" && strategy !== "endgame_safe" && Number(cfg.auto_endgame_harvest ?? 1) !== 0) {
    const prevBarClose = candles60.length >= 2 ? candles60[candles60.length - 2].close : null;
    const isBasisProne = isBasisProneCategory(seriesInfo.category);
    const eg = evaluateEndgameBlockHarvest({
      seriesTicker: seriesInfo.ticker,
      price,
      targetPrice,
      yesIsAbove: true,
      minutesLeft,
      atrPct,
      atrScale,
      chg3mPct: chg3m,
      yesAsk,
      noAsk,
      spreadYes,
      spreadNo,
      maxSpread,
      fairProbYes,
      isBasisProneFeed: isBasisProne,
      hasDelayedBars: false,
      spotSourcesCount: 2,
      strictGoldenRules: true,
      prevCandleClose: prevBarClose,
      minMinutesLeft: 0.65,
      maxMinutesLeft: 1.92,
      minPriceCents: 89,
      maxPriceCents: 94,
    });
    const preEg =
      !eg.side && Number(cfg.pre_endgame_discount_enabled ?? 0) !== 0
        ? evaluatePreEndgameDiscountHarvest({
            enabled: true,
            isEliteSeries: isEndgameEliteSeries(seriesInfo.ticker),
            isBasisProneFeed: isBasisProne,
            hasDelayedBars: false,
            price,
            targetPrice,
            yesIsAbove: true,
            minutesLeft,
            atrPct,
            atrScale,
            chg3mPct: chg3m,
            prevCandleClose: prevBarClose,
            yesAsk,
            noAsk,
            spreadYes,
            spreadNo,
            maxSpread,
            fairProbYes,
          })
        : null;
    const chosenEg = eg.side && eg.ask !== null ? eg : preEg && preEg.side && preEg.ask !== null ? preEg : null;
    if (chosenEg && chosenEg.side && chosenEg.ask !== null) {
      decision = chosenEg.side;
      chosenProb = chosenEg.prob;
      chosenAsk = chosenEg.ask;
      isAutoEndgame = true;
    }
  }

  if ((decision === "yes" || decision === "no") && strategy !== "endgame_safe" && !isAutoEndgame) {
    if (strategy !== "chop_reversion" && strategy !== "auto_reversion") {
      if (decision === "yes" && ((bbPos >= 93 && rsi >= 64) || rsi >= 76)) {
        decision = "wait";
      } else if (decision === "no" && ((bbPos <= 7 && rsi <= 36) || rsi <= 24)) {
        decision = "wait";
      }
    }
    if ((decision === "yes" || decision === "no") && minutesLeft < 6.0) {
      const onWinNow = decision === "yes" ? price >= targetPrice : price < targetPrice;
      if (!onWinNow) {
        decision = "wait";
      }
    }
  }
  if ((decision === "yes" || decision === "no") && !isAutoEndgame && maxAtr > 0 && atrPct > maxAtr) {
    decision = "wait";
  }
  if ((decision === "yes" || decision === "no") && chosenAsk !== null && !isAutoEndgame) {
    const selEdge = decision === "yes" ? edgeYes : edgeNo;
    const selSp = decision === "yes" ? spreadYes : spreadNo;
    const cMinP = Math.trunc(Number(cfg.min_price_cents ?? 1));
    const cMaxP = Math.trunc(Number(cfg.max_price_cents ?? 99));
    if (selEdge < minEdge || selSp > maxSpread || chosenAsk < cMinP || chosenAsk > cMaxP) {
      decision = "wait";
    }
  }

  if ((decision !== "yes" && decision !== "no") || chosenAsk === null) {
    return ["wait", 0, 0, 0];
  }

  const baseCt = Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(cfg.contracts_per_trade ?? 1))));
  const sizingModeCfg = (cfg.sizing_mode || "contracts") as SizingMode;
  let ct: number;
  if (sizingModeCfg === "pct_balance" || sizingModeCfg === "usd") {
    const dyn = computeDynamicPositionSize({
      sizingMode: sizingModeCfg,
      orderSizePct: Number(cfg.order_size_pct ?? 4),
      orderSizeUsd: Number(cfg.order_size_usd ?? 100),
      contractsPerTrade: baseCt,
      maxOrderUsd: Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
      useKelly: Boolean(Number(cfg.use_kelly ?? 0)),
      kellyFraction: Number(cfg.kelly_fraction ?? 0.25),
      fairProb: chosenProb,
      priceCents: chosenAsk,
      balanceUsd,
      remainingDailyUsd,
      profileRiskMult: getActiveProfileRiskMult(cfg),
    });
    ct = dyn.contracts;
  } else {
    ct = Number(cfg.use_kelly ?? 0)
      ? computeKellyContracts(
          chosenProb,
          chosenAsk,
          balanceUsd,
          Number(cfg.kelly_fraction ?? 0.25),
          baseCt,
          Number(cfg.max_daily_spend_usd ?? 25),
          remainingDailyUsd
        )
      : baseCt;
  }

  const [tpEff, slEff] = isAutoEndgame
    ? [0, 0]
    : strategy === "smart_15m_automaton"
      ? phaseTpSl(cfg, minutesLeft)
      : [Math.trunc(Number(cfg.tp_cents ?? 0)), Math.trunc(Number(cfg.sl_cents ?? 0))];

  return [decision, ct, tpEff, slEff];
}

export interface SimulatedTradeTrace {
  entry_ts: number;
  side: "yes" | "no";
  entry_cents: number;
  contracts: number;
  exit: string;
  exit_cents: number;
  net_pnl: number;
}

export interface SimulatePresetResult {
  blocks: number;
  trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  net_pnl: number;
  fees_usd: number;
  profit_factor: number;
  max_drawdown: number;
  avg_entry: number;
  exits: Record<string, number>;
  /** Traza por trade, solo cuando opts.trace=true (tarea 4). */
  trades_detail?: SimulatedTradeTrace[];
}

export function simulatePreset(
  candles: HistCandle[],
  cfg: Partial<BotConfig>,
  fixedContracts = 1,
  startBalance = 100.0,
  opts: { trace?: boolean; regime?: RegimeFilter } = {}
): SimulatePresetResult {
  // Filtro de régimen (por régimen): cada trade pertenece al régimen de su
  // día en America/Chicago. Se filtran las velas ANTES de simular, así que
  // los bloques de 15m y el warmup se calculan solo con días de ese régimen
  // y un trade de fin de semana nunca contamina un backtest de semana.
  const regimeFilter: RegimeFilter = opts.regime ?? "all";
  if (regimeFilter !== "all") {
    candles = candles.filter((c) => getRegime(c.ts * 1000) === regimeFilter);
  }
  const simCfg: Partial<BotConfig> = { ...cfg };
  if (fixedContracts && fixedContracts > 0) {
    simCfg.sizing_mode = "contracts";
    simCfg.contracts_per_trade = Math.trunc(fixedContracts);
    simCfg.use_kelly = 0;
  }

  const blocks = new Map<number, number[]>();
  candles.forEach((c, idx) => {
    if (idx < 70) return;
    const bTs = Math.floor(c.ts / 900) * 900;
    const arr = blocks.get(bTs) || [];
    arr.push(idx);
    blocks.set(bTs, arr);
  });

  const closesAll = candles.map((c) => c.close);
  const retsAll = [0];
  for (let i = 1; i < closesAll.length; i++) {
    retsAll.push(closesAll[i - 1] > 0 ? Math.log(closesAll[i] / closesAll[i - 1]) : 0);
  }
  const mmSigma = (idx: number) => {
    const w = retsAll.slice(Math.max(1, idx - 90), idx + 1);
    if (w.length < 10) return 0.0008;
    const m = w.reduce((a, b) => a + b, 0) / w.length;
    const v = w.reduce((a, r) => a + (r - m) ** 2, 0) / Math.max(w.length - 1, 1);
    return Math.max(Math.sqrt(v), 0.00045);
  };

  let balance = startBalance;
  // Traza por trade (tarea 4): solo se rellena cuando opts.trace=true.
  const tradeTrace: SimulatedTradeTrace[] = [];
  let peakPnl = 0;
  let maxDd = 0;
  let cumPnl = 0;
  let totalFees = 0;
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let entrySum = 0;
  let tradesCount = 0;
  const exitCounts: Record<string, number> = { TP: 0, SL: 0, BE: 0, TRAIL: 0, SETTLE: 0 };
  let consecutiveSl = 0;
  let pauseUntilTs = 0;

  const dailyPnl = new Map<string, number>();

  const strat = simCfg.strategy_mode || "pro_context";
  const effMinM =
    strat === "smart_15m_automaton"
      ? Math.min(Number(simCfg.min_minutes_left ?? 2), 1.0)
      : strat === "endgame_safe"
        ? Math.max(0.3, Number(simCfg.min_minutes_left ?? 0.45))
        : Number(simCfg.min_minutes_left ?? 2);
  const effMaxM =
    strat === "smart_15m_automaton"
      ? Math.max(Number(simCfg.max_minutes_left ?? 12), 14.5)
      : strat === "endgame_safe"
        ? Math.min(2.5, Math.max(0.95, Number(simCfg.max_minutes_left ?? 1.5)))
        : Number(simCfg.max_minutes_left ?? 12);

  const hStart = Math.trunc(Number(simCfg.trade_start_hour ?? 0));
  const hEnd = Math.trunc(Number(simCfg.trade_end_hour ?? 23));
  const maxLoss = Number(simCfg.max_daily_loss_usd ?? 20);
  const maxProfit = Number(simCfg.max_daily_profit_usd ?? 0);
  const maxSpend = Number(simCfg.max_daily_spend_usd ?? 50);
  const maxTpm = Math.trunc(Number(simCfg.max_trades_per_market ?? 1));
  const maxDailySeriesBt = Math.trunc(Number((simCfg as any).max_daily_trades_per_series ?? 0));
  const cooldownS = Math.trunc(Number(simCfg.reentry_cooldown_sec ?? 60));
  const useMaker = Boolean(Number(simCfg.maker_entry ?? 0));
  const dynVolTrades = (simCfg as any).dynamic_trades_by_volatility !== undefined
    ? Boolean(Number((simCfg as any).dynamic_trades_by_volatility))
    : true;
  const seriesInfoBt = getKalshi15mSeriesInfo(String(simCfg.series_ticker || "KXBTC15M"));
  const dailyTradesByDay = new Map<string, number>();

  let blocksTested = 0;
  for (const bTs of Array.from(blocks.keys()).sort((a, b) => a - b)) {
    const idxs = blocks.get(bTs)!;
    if (idxs.length < 12) continue;
    blocksTested++;
    const targetPrice = candles[idxs[0]].open;
    const blockEndTs = bTs + 900;
    let blockTrades = 0;
    let lastCloseTs = 0;
    let lastRoundOutcome: "WIN" | "SL" | null = null;
    let pos: {
      side: "yes" | "no";
      entry: number;
      ct: number;
      tp: number;
      sl: number;
      entryFee: number;
      entryTs: number;
      beArmed: boolean;
      trailArmed: boolean;
    } | null = null;

    const evalSteps: Array<[number, number, boolean]> = [];
    const probeEndgame = strat === "endgame_safe" || Number(simCfg.auto_endgame_harvest ?? 1) !== 0;
    idxs.forEach((idx, kPos) => {
      const c = candles[idx];
      const mLeft = Math.max(0, (blockEndTs - (c.ts + 60)) / 60);
      if (probeEndgame && kPos === idxs.length - 2) {
        evalSteps.push([idx, 1.25, true]);
      }
      if (probeEndgame && kPos === idxs.length - 1) {
        evalSteps.push([idx, 0.75, true]);
      }
      evalSteps.push([idx, mLeft, false]);
    });

    for (let stepI = 0; stepI < evalSteps.length; stepI++) {
      const [idx, mLeft, isEndgameProbe] = evalSteps[stepI];
      const c = candles[idx];
      const prevC = candles[idx - 1];
      const window60 = candles.slice(idx - 59, idx + 1);
      const atrNow = atrPctCalc(window60, 14);
      const mmSig = mmSigma(idx);
      const pxNow = isEndgameProbe ? c.open : c.close;
      const [yb, ya, nb, na] = mmQuote(pxNow, prevC.close, targetPrice, mmSig, mLeft, atrNow);

      if (pos !== null && !isEndgameProbe) {
        const { side, entry, ct, tp, sl } = pos;
        const advSpot = side === "yes" ? c.low : c.high;
        const favSpot = side === "yes" ? c.high : c.low;
        const [ybAdv, , nbAdv] = mmQuote(advSpot, prevC.close, targetPrice, mmSig, mLeft, atrNow);
        const [ybFav, , nbFav] = mmQuote(favSpot, prevC.close, targetPrice, mmSig, mLeft, atrNow);
        const bidAdv = side === "yes" ? ybAdv : nbAdv;
        const bidFav = side === "yes" ? ybFav : nbFav;
        const bidClose = side === "yes" ? yb : nb;

        const prot = calcExitProtectionLevels(tp);
        let exitTag: string | null = null;
        let exitPx = 0;
        let exitIsMaker = false;
        const advDiff = bidAdv - entry;

        if (prot.trailEnabled && pos.trailArmed && advDiff <= prot.trailFloor && bidAdv > 2) {
          exitTag = "TRAIL";
          exitPx = Math.max(1, Math.min(99, entry + prot.trailFloor - 2));
        } else if (prot.enabled && pos.beArmed && !pos.trailArmed && advDiff <= prot.beFloor && bidAdv > 2) {
          exitTag = "BE";
          exitPx = Math.max(1, Math.min(99, entry + prot.beFloor - 1));
        } else if (sl > 0 && advDiff <= -sl && bidAdv > 2) {
          exitTag = "SL";
          exitPx = Math.max(1, Math.min(99, entry - sl - 2));
        } else if (tp > 0 && bidFav >= Math.min(99, entry + tp)) {
          exitTag = "TP";
          exitPx = Math.min(99, entry + tp);
          exitIsMaker = true;
        }

        if (exitTag !== null) {
          const exitFee = exitIsMaker ? makerFeeUsd(exitPx, ct) : takerFeeUsd(exitPx, ct);
          const netPnl = Number((((exitPx - entry) * ct) / 100 - pos.entryFee - exitFee).toFixed(2));
          totalFees = Number((totalFees + pos.entryFee + exitFee).toFixed(2));
          cumPnl = Number((cumPnl + netPnl).toFixed(2));
          balance = Number((balance + (exitPx * ct) / 100 - exitFee).toFixed(2));
          const { dayKey } = getLocalDateInfo(new Date(c.ts * 1000));
          dailyPnl.set(dayKey, Number(((dailyPnl.get(dayKey) || 0) + netPnl).toFixed(2)));
          if (netPnl > 0) {
            wins++;
            grossWin += netPnl;
            consecutiveSl = 0;
            lastRoundOutcome = "WIN";
          } else {
            losses++;
            grossLoss += Math.abs(netPnl);
            lastRoundOutcome = exitTag === "SL" ? "SL" : "WIN";
            if (exitTag === "SL") {
              consecutiveSl++;
              if (consecutiveSl >= 2) {
                pauseUntilTs = c.ts + 600;
                consecutiveSl = 0;
              }
            }
          }
          peakPnl = Math.max(peakPnl, cumPnl);
          maxDd = Math.max(maxDd, Number((peakPnl - cumPnl).toFixed(2)));
          if (opts.trace) {
            tradeTrace.push({ entry_ts: pos.entryTs, side: pos.side, entry_cents: pos.entry, contracts: pos.ct, exit: exitTag, exit_cents: exitPx, net_pnl: netPnl });
          }
          exitCounts[exitTag]++;
          lastCloseTs = c.ts;
          pos = null;
        } else if (prot.enabled) {
          const clDiff = bidClose - entry;
          if (prot.trailEnabled && clDiff >= prot.trailArm) {
            pos.trailArmed = true;
            pos.beArmed = true;
          } else if (clDiff >= prot.beArm) {
            pos.beArmed = true;
          }
        }
      }

      if (pos !== null || mLeft < effMinM || mLeft > effMaxM) continue;
      const { dayKey, hour: curH } = getLocalDateInfo(new Date(c.ts * 1000));
      const todaySeriesCnt = dailyTradesByDay.get(dayKey) || 0;
      const adaptiveCap = computeAdaptiveRoundTradeCap({
        configuredMaxTrades: maxTpm,
        atrPct: atrNow,
        atrScale: seriesInfoBt.atrScale,
        minutesLeft: mLeft,
        lastRoundOutcome,
        currentTradesInRound: blockTrades,
        todaySeriesTrades: todaySeriesCnt,
        maxDailyTradesPerSeries: maxDailySeriesBt,
        strategyMode: strat,
        configuredCooldownSec: cooldownS,
        dynamicByVolatility: dynVolTrades,
      });
      if (
        adaptiveCap.blockedByDailyCap ||
        adaptiveCap.blockedByRoundSl ||
        blockTrades >= adaptiveCap.effectiveMaxTrades ||
        (adaptiveCap.effectiveCooldownSec > 0 && c.ts - lastCloseTs < adaptiveCap.effectiveCooldownSec)
      ) {
        continue;
      }
      if (c.ts < pauseUntilTs) continue;

      const inSched = hStart <= hEnd ? curH >= hStart && curH <= hEnd : curH >= hStart || curH <= hEnd;
      if (!inSched) continue;
      if (maxLoss > 0 && (dailyPnl.get(dayKey) || 0) <= -Math.abs(maxLoss)) continue;
      if (maxProfit > 0 && (dailyPnl.get(dayKey) || 0) >= Math.abs(maxProfit)) continue;
      // Match production getTodaySpend(): track only net realized daily losses, not gross turnover
      const realizedToday = dailyPnl.get(dayKey) || 0;
      const spentToday = realizedToday < 0 ? Math.abs(realizedToday) : 0;
      const remDaily = maxSpend > 0 ? Math.max(0, maxSpend - spentToday) : 1_000_000;
      if (maxSpend > 0 && spentToday >= maxSpend) continue;

      const wEval = isEndgameProbe
        ? [...window60.slice(0, -1), { ...c, close: c.open, high: c.open, low: c.open }]
        : window60;
      const evalCfg =
        adaptiveCap.extraMinEdgeCents > 0
          ? { ...simCfg, min_edge_cents: Number(simCfg.min_edge_cents ?? 6) + adaptiveCap.extraMinEdgeCents }
          : simCfg;
      const [dec, ct, tpEff, slEff] = evaluateSignalSync(wEval, evalCfg, targetPrice, mLeft, ya, na, yb, nb, balance, remDaily);
      if ((dec !== "yes" && dec !== "no") || ct < 1) continue;

      const askPx = dec === "yes" ? ya : na;
      const bidPx = dec === "yes" ? yb : nb;
      if (askPx < bidPx || askPx - bidPx > Math.trunc(Number(simCfg.max_spread_cents ?? 6))) continue;

      let entryPx: number;
      let entryFee: number;
      if (useMaker && askPx - bidPx >= 2) {
        entryPx = Math.min(askPx - 1, bidPx + 1);
        if (stepI + 1 >= evalSteps.length) continue;
        const nxtC = candles[evalSteps[stepI + 1][0]];
        const nxtAdv = dec === "yes" ? nxtC.low : nxtC.high;
        const [, yaN, , naN] = mmQuote(nxtAdv, c.close, targetPrice, mmSig, Math.max(0.1, mLeft - 1), atrNow);
        const nxtAsk = dec === "yes" ? yaN : naN;
        if (nxtAsk > entryPx) continue;
        entryFee = makerFeeUsd(entryPx, ct);
      } else {
        entryPx = askPx;
        entryFee = takerFeeUsd(entryPx, ct);
      }

      const costUsd = (entryPx / 100) * ct;
      if (costUsd > balance * 0.95) continue;

      balance = Number((balance - costUsd - entryFee).toFixed(2));
      pos = { side: dec, entry: entryPx, ct, tp: tpEff, sl: slEff, entryFee, entryTs: c.ts, beArmed: false, trailArmed: false };
      blockTrades++;
      dailyTradesByDay.set(dayKey, todaySeriesCnt + 1);
      tradesCount++;
      entrySum += entryPx;
    }

    if (pos !== null) {
      const closeP = candles[idxs[idxs.length - 1]].close;
      const won = pos.side === "yes" ? closeP >= targetPrice : closeP < targetPrice;
      const payoutC = won ? 100 : 0;
      const netPnl = Number((((payoutC - pos.entry) * pos.ct) / 100 - pos.entryFee).toFixed(2));
      totalFees = Number((totalFees + pos.entryFee).toFixed(2));
      cumPnl = Number((cumPnl + netPnl).toFixed(2));
      balance = Number((balance + (payoutC * pos.ct) / 100).toFixed(2));
      const { dayKey } = getLocalDateInfo(new Date(candles[idxs[idxs.length - 1]].ts * 1000));
      dailyPnl.set(dayKey, Number(((dailyPnl.get(dayKey) || 0) + netPnl).toFixed(2)));
      if (netPnl > 0) {
        wins++;
        grossWin += netPnl;
        consecutiveSl = 0;
      } else {
        losses++;
        grossLoss += Math.abs(netPnl);
      }
      peakPnl = Math.max(peakPnl, cumPnl);
      maxDd = Math.max(maxDd, Number((peakPnl - cumPnl).toFixed(2)));
      if (opts.trace) {
        tradeTrace.push({ entry_ts: pos.entryTs, side: pos.side, entry_cents: pos.entry, contracts: pos.ct, exit: "SETTLE", exit_cents: payoutC, net_pnl: netPnl });
      }
      exitCounts.SETTLE++;
    }
  }

  const closed = wins + losses;
  const winRate = closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0;
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? Number(grossWin.toFixed(2)) : 0;

  return {
    blocks: blocksTested,
    trades: tradesCount,
    wins,
    losses,
    win_rate: winRate,
    net_pnl: Number(cumPnl.toFixed(2)),
    fees_usd: Number(totalFees.toFixed(2)),
    profit_factor: pf,
    max_drawdown: Number(maxDd.toFixed(2)),
    avg_entry: tradesCount > 0 ? Number((entrySum / tradesCount).toFixed(1)) : 0,
    exits: exitCounts,
    ...(opts.trace ? { trades_detail: tradeTrace } : {}),
  };
}

export interface PresetSimConfig {
  key: string;
  label: string;
  simCfg: Partial<BotConfig>;
  fixedContracts: number;
  startBalance: number;
}

export interface BacktestRunOptions {
  /** Borde derecho congelado de la ventana (ms). Por defecto, el minuto actual. */
  endMs?: number;
  /** Incluye la traza por trade en cada fila (tarea 4). */
  trace?: boolean;
  /**
   * Filtro de régimen (por régimen): "all" = sin filtrar (mezclado, el
   * comportamiento histórico), "weekday" = solo lunes–viernes,
   * "weekend" = solo sábado/domingo, siempre en America/Chicago.
   */
  regime?: RegimeFilter;
}

export interface BacktestRunResult {
  ok: true;
  asset: string;
  series_ticker: string;
  prob_model: string;
  hours: number;
  /** Régimen aplicado a esta corrida (all = mezclado, sin filtrar). */
  regime: RegimeFilter;
  fixed_contracts: number;
  usd_per_trade: number;
  start_balance: number;
  candles_count: number;
  blocks_count: number;
  /** Ventana congelada (tarea 5): mismos timestamps en cada reporte. */
  window_start: string | null;
  window_end: string | null;
  frozen_at: string;
  forming_candle_excluded: boolean;
  /** Ganador SOLO si el ranking es válido; null con DATOS INSUFICIENTES. */
  best_preset: string | null;
  best_label: string | null;
  best_status: string;
  /** Ranking único (tareas 1/2/10): métrica, CI, duplicados, veredicto. */
  ranking: ProfileRanking;
  results: any[];
}

/**
 * Construye las configuraciones de simulación (actual + presets) para un
 * tamaño de orden dado. Compartido por runPresetsBacktest y walk-forward
 * para que ambos simulen exactamente lo mismo.
 */
export function buildPresetSimConfigs(
  seriesTicker: string,
  userCfg: Partial<BotConfig>,
  fixedContracts = 1,
  usdPerTrade = 0,
  liveBalanceUsd: number | null = null
): { baseSimCfg: Partial<BotConfig>; simFixedContracts: number; simStartBalance: number; configs: PresetSimConfig[] } {
  // Determine simulation bankroll & capital scale:
  // - usdPerTrade === -1 => use user's real active Capital Scale & balance
  // - usdPerTrade > 0    => simulate explicit USD ticket per trade ($25 .. $25,000) with matching bankroll & daily caps
  // - else               => fixed contracts mode
  let baseSimCfg: Partial<BotConfig> = { ...userCfg, series_ticker: seriesTicker.toUpperCase() };
  let simFixedContracts = fixedContracts;
  let simStartBalance = Math.max(100, Number(liveBalanceUsd || 0));

  if (usdPerTrade === -1) {
    simFixedContracts = 0;
    const estOrderUsd =
      userCfg.sizing_mode === "usd"
        ? Number(userCfg.order_size_usd || 100)
        : userCfg.sizing_mode === "pct_balance"
        ? Math.max(25, (simStartBalance > 0 ? simStartBalance : 1000) * (Number(userCfg.order_size_pct || 4) / 100))
        : Math.max(10, Number(userCfg.contracts_per_trade || 3) * 0.5);
    if (!liveBalanceUsd || liveBalanceUsd <= 0) {
      simStartBalance = Math.max(1000, estOrderUsd * 25);
    }
  } else if (usdPerTrade > 0) {
    simFixedContracts = 0;
    const cleanUsd = Math.max(1, Math.min(HARD_MAX_ORDER_USD, Number(usdPerTrade)));
    simStartBalance = Math.max(cleanUsd * 20, 500);
    baseSimCfg = {
      ...userCfg,
      sizing_mode: "usd",
      order_size_usd: cleanUsd,
      max_order_usd: Math.max(cleanUsd, Number(userCfg.max_order_usd || HARD_MAX_ORDER_USD)),
      use_kelly: 0,
      max_daily_spend_usd: cleanUsd * 8,
      max_daily_loss_usd: cleanUsd * 8,
      max_daily_profit_usd: 0,
    };
  } else {
    const cleanCt = Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(fixedContracts || 1)));
    simFixedContracts = cleanCt;
    simStartBalance = Math.max(100, cleanCt * 20);
    baseSimCfg = {
      ...userCfg,
      max_daily_spend_usd: Math.max(Number(userCfg.max_daily_spend_usd || 100), cleanCt * 8),
      max_daily_loss_usd: Math.max(Number(userCfg.max_daily_loss_usd || 20), cleanCt * 8),
    };
  }

  const configs: PresetSimConfig[] = [
    {
      key: "current",
      label: "Tu Config Actual",
      simCfg: baseSimCfg,
      fixedContracts: simFixedContracts,
      startBalance: simStartBalance,
    },
  ];
  for (const [key, pcfg] of Object.entries(PRESETS_CFG)) {
    const modelToUse = pcfg.prob_model || userCfg.prob_model || "ensemble";
    const stratPatch = extractAdaptivePresetPatch(key);
    const mergedPresetSim: Partial<BotConfig> = {
      ...baseSimCfg,
      ...stratPatch,
      prob_model: modelToUse,
      // When user explicitly selected fixed USD ticket (e.g. $500/trade), evaluate pure ticket without Kelly zeroing
      use_kelly: usdPerTrade > 0 ? 0 : (stratPatch.use_kelly ?? baseSimCfg.use_kelly ?? 1),
    };
    configs.push({
      key,
      label: pcfg.label,
      simCfg: mergedPresetSim,
      fixedContracts: simFixedContracts,
      startBalance: simStartBalance,
    });
  }
  return { baseSimCfg, simFixedContracts, simStartBalance, configs };
}

/**
 * Corre todos los presets sobre velas YA congeladas (misma ventana para
 * todos los tamaños y para el walk-forward: sin fuga, reproducible).
 */
export function runPresetsBacktestOnCandles(
  asset: string,
  candles: HistCandle[],
  seriesTicker: string,
  userCfg: Partial<BotConfig>,
  hours = 24,
  fixedContracts = 1,
  usdPerTrade = 0,
  liveBalanceUsd: number | null = null,
  opts: BacktestRunOptions = {}
): BacktestRunResult {
  const frozenAtMs = opts.endMs ?? Math.floor(Date.now() / 60_000) * 60_000;
  const regimeFilter: RegimeFilter = opts.regime ?? "all";
  // Filtro de régimen: se aplica UNA vez aquí, sobre las velas congeladas,
  // para que todos los presets, el ranking y la ventana vean el mismo
  // subconjunto (simulatePreset vuelve a filtrar, idempotente).
  const regimeCandles =
    regimeFilter === "all" ? candles : candles.filter((c) => getRegime(c.ts * 1000) === regimeFilter);
  const { simFixedContracts, simStartBalance, configs } = buildPresetSimConfigs(
    seriesTicker,
    userCfg,
    fixedContracts,
    usdPerTrade,
    liveBalanceUsd
  );
  const rows: any[] = configs.map((c) => {
    const res = simulatePreset(regimeCandles, c.simCfg, c.fixedContracts, c.startBalance, {
      trace: opts.trace,
      regime: regimeFilter,
    });
    return {
      key: c.key,
      label: c.label,
      strategy: c.simCfg.strategy_mode || "",
      prob_model: c.simCfg.prob_model || "ensemble",
      ...res,
    };
  });
  // Orden de presentación heredado (PnL neto desc); el GANADOR lo decide el ranking.
  rows.sort((a, b) => b.net_pnl - a.net_pnl || b.profit_factor - a.profit_factor || b.win_rate - a.win_rate);

  const windowStart = regimeCandles.length > 0 ? new Date(regimeCandles[0].ts * 1000).toISOString() : null;
  const windowEnd =
    regimeCandles.length > 0 ? new Date(regimeCandles[regimeCandles.length - 1].ts * 1000).toISOString() : null;
  const ranking = rankProfiles(rows, {
    hours: Math.trunc(hours),
    window_start: windowStart,
    window_end: windowEnd,
    frozen_at: new Date(frozenAtMs).toISOString(),
    usd_per_trade: usdPerTrade,
    series_ticker: seriesTicker.toUpperCase(),
    regime: regimeFilter,
  });

  return {
    ok: true,
    asset,
    series_ticker: seriesTicker.toUpperCase(),
    prob_model: userCfg.prob_model || "ensemble",
    hours: Math.trunc(hours),
    regime: regimeFilter,
    fixed_contracts: Math.trunc(simFixedContracts),
    usd_per_trade: usdPerTrade,
    start_balance: simStartBalance,
    candles_count: regimeCandles.length,
    blocks_count: rows.length ? rows[0].blocks : 0,
    window_start: windowStart,
    window_end: windowEnd,
    frozen_at: new Date(frozenAtMs).toISOString(),
    forming_candle_excluded: true,
    best_preset: ranking.winner_key,
    best_label: ranking.winner_label,
    best_status: ranking.verdict,
    ranking,
    results: ranking.rows,
  };
}

export async function runPresetsBacktest(
  seriesTicker: string,
  userCfg: BotConfig,
  hours = 24,
  fixedContracts = 1,
  usdPerTrade = 0,
  liveBalanceUsd: number | null = null,
  opts: BacktestRunOptions = {}
): Promise<BacktestRunResult> {
  const frozenAtMs = opts.endMs ?? Math.floor(Date.now() / 60_000) * 60_000;
  const [asset, candles] = await fetchHistory1m(seriesTicker, hours, { endMs: frozenAtMs });
  return runPresetsBacktestOnCandles(asset, candles, seriesTicker, userCfg, hours, fixedContracts, usdPerTrade, liveBalanceUsd, {
    ...opts,
    endMs: frozenAtMs,
  });
}

export interface StabilityRunResult {
  ok: true;
  asset: string;
  series_ticker: string;
  hours: number;
  /** Régimen aplicado a todas las corridas de esta evaluación. */
  regime: RegimeFilter;
  window_start: string | null;
  window_end: string | null;
  frozen_at: string;
  /** Ranking por tamaño de orden, todos sobre la MISMA ventana congelada. */
  by_size: Record<string, BacktestRunResult>;
  stability: SizeStabilityAssessment;
}

/**
 * Estabilidad ante el tamaño (tarea 4): mismo ranking a $25, $50 y $100
 * sobre las mismas velas congeladas. Si el ganador cambia, el veredicto es
 * "SIN GANADOR ESTABLE" y no se corona a nadie.
 */
export async function runPresetsBacktestWithStability(
  seriesTicker: string,
  userCfg: BotConfig,
  hours = 168,
  liveBalanceUsd: number | null = null,
  opts: BacktestRunOptions = {}
): Promise<StabilityRunResult> {
  const frozenAtMs = opts.endMs ?? Math.floor(Date.now() / 60_000) * 60_000;
  const [asset, candles] = await fetchHistory1m(seriesTicker, hours, { endMs: frozenAtMs });
  const bySize: Record<string, BacktestRunResult> = {};
  const rankingsBySize: Record<string, ProfileRanking> = {};
  for (const usd of STABILITY_SIZES_USD) {
    const run = runPresetsBacktestOnCandles(asset, candles, seriesTicker, userCfg, hours, 0, usd, liveBalanceUsd, {
      ...opts,
      endMs: frozenAtMs,
    });
    bySize[`$${usd}`] = run;
    rankingsBySize[`$${usd}`] = run.ranking;
  }
  return {
    ok: true,
    asset,
    series_ticker: seriesTicker.toUpperCase(),
    hours: Math.trunc(hours),
    regime: opts.regime ?? "all",
    window_start: bySize["$25"].window_start,
    window_end: bySize["$25"].window_end,
    frozen_at: new Date(frozenAtMs).toISOString(),
    by_size: bySize,
    stability: assessSizeStability(rankingsBySize),
  };
}
