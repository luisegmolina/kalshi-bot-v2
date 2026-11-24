import { getLocalDateInfo, type BotConfig } from "./database.js";
import {
  assetFromSeries,
  atrPctCalc,
  bollingerCalc,
  computeKellyContracts,
  ema,
  kalshiTakerFeeCents,
  normalCdf,
  phaseTpSl,
  preRoundContext,
  rsiCalc,
  vwapAndVolume,
  type Candle,
} from "./marketAnalyzer.js";
import { computeAllProbModels } from "./probModels.js";

const COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/{pair}/candles";
const BINANCE_ENDPOINTS = [
  "https://api.binance.us/api/v3/klines",
  "https://api.binance.com/api/v3/klines",
];

export const PRESETS_CFG: Record<string, Partial<BotConfig> & { label: string }> = {
  micro: {
    label: "🪙 Micro / Prueba",
    strategy_mode: "pro_context",
    min_edge_cents: 6,
    max_spread_cents: 4,
    use_kelly: 0,
    kelly_fraction: 0.15,
    min_atr_pct: 0.04,
    max_atr_pct: 0.35,
    rsi_overbought: 73,
    rsi_oversold: 27,
    min_price_cents: 15,
    max_price_cents: 55,
    min_minutes_left: 2.5,
    max_minutes_left: 11.5,
    contracts_per_trade: 1,
    max_daily_spend_usd: 10,
    max_trades_per_market: 1,
    tp_cents: 15,
    sl_cents: 15,
    max_daily_loss_usd: 3,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 90,
    maker_entry: 0,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
  conservador: {
    label: "🛡️ Conservador",
    strategy_mode: "pro_context",
    min_edge_cents: 7,
    max_spread_cents: 4,
    use_kelly: 1,
    kelly_fraction: 0.15,
    min_atr_pct: 0.05,
    max_atr_pct: 0.35,
    rsi_overbought: 74,
    rsi_oversold: 26,
    min_price_cents: 18,
    max_price_cents: 70,
    min_minutes_left: 3.0,
    max_minutes_left: 11.0,
    contracts_per_trade: 2,
    max_daily_spend_usd: 50,
    max_trades_per_market: 1,
    tp_cents: 15,
    sl_cents: 10,
    max_daily_loss_usd: 10,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 90,
    maker_entry: 0,
    trade_start_hour: 7,
    trade_end_hour: 22,
  },
  equilibrado: {
    label: "🏆 Equilibrado Pro",
    strategy_mode: "pro_context",
    min_edge_cents: 5,
    max_spread_cents: 5,
    use_kelly: 1,
    kelly_fraction: 0.25,
    min_atr_pct: 0.04,
    max_atr_pct: 0.35,
    rsi_overbought: 72,
    rsi_oversold: 28,
    min_price_cents: 15,
    max_price_cents: 75,
    min_minutes_left: 2.0,
    max_minutes_left: 12.0,
    contracts_per_trade: 3,
    max_daily_spend_usd: 100,
    max_trades_per_market: 2,
    tp_cents: 16,
    sl_cents: 12,
    max_daily_loss_usd: 20,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 60,
    maker_entry: 0,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
  automata_15m: {
    label: "🤖 Autómata 15m",
    strategy_mode: "smart_15m_automaton",
    min_edge_cents: 5,
    max_spread_cents: 5,
    use_kelly: 1,
    kelly_fraction: 0.25,
    min_atr_pct: 0.04,
    max_atr_pct: 0.35,
    rsi_overbought: 72,
    rsi_oversold: 28,
    min_price_cents: 15,
    max_price_cents: 75,
    min_minutes_left: 1.0,
    max_minutes_left: 14.0,
    contracts_per_trade: 3,
    max_daily_spend_usd: 100,
    max_trades_per_market: 2,
    tp_cents: 18,
    sl_cents: 16,
    max_daily_loss_usd: 20,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 60,
    maker_entry: 0,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
  maker: {
    label: "💎 Maker Pasivo",
    strategy_mode: "pro_context",
    min_edge_cents: 4,
    max_spread_cents: 7,
    use_kelly: 1,
    kelly_fraction: 0.25,
    min_atr_pct: 0.04,
    max_atr_pct: 0.35,
    rsi_overbought: 72,
    rsi_oversold: 28,
    min_price_cents: 15,
    max_price_cents: 75,
    min_minutes_left: 2.5,
    max_minutes_left: 12.5,
    contracts_per_trade: 3,
    max_daily_spend_usd: 100,
    max_trades_per_market: 2,
    tp_cents: 15,
    sl_cents: 12,
    max_daily_loss_usd: 20,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 60,
    maker_entry: 1,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
  caza_latigazos: {
    label: "🌪️ Caza-Latigazos",
    strategy_mode: "chop_reversion",
    min_edge_cents: 6,
    max_spread_cents: 5,
    use_kelly: 0,
    kelly_fraction: 0.2,
    min_atr_pct: 0.05,
    max_atr_pct: 0.65,
    rsi_overbought: 74,
    rsi_oversold: 26,
    min_price_cents: 15,
    max_price_cents: 38,
    min_minutes_left: 2.0,
    max_minutes_left: 14.0,
    contracts_per_trade: 2,
    max_daily_spend_usd: 40,
    max_trades_per_market: 4,
    tp_cents: 12,
    sl_cents: 10,
    max_daily_loss_usd: 12,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 45,
    maker_entry: 0,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
  endgame_safe: {
    label: "🏁 Cierre Seguro",
    strategy_mode: "endgame_safe",
    min_edge_cents: 1,
    max_spread_cents: 4,
    use_kelly: 0,
    kelly_fraction: 0.15,
    min_atr_pct: 0.02,
    max_atr_pct: 0.3,
    rsi_overbought: 75,
    rsi_oversold: 25,
    min_price_cents: 93,
    max_price_cents: 97,
    min_minutes_left: 0.52,
    max_minutes_left: 0.95,
    contracts_per_trade: 3,
    max_daily_spend_usd: 25,
    max_trades_per_market: 1,
    tp_cents: 0,
    sl_cents: 0,
    max_daily_loss_usd: 15,
    max_daily_profit_usd: 0,
    reentry_cooldown_sec: 60,
    maker_entry: 0,
    trade_start_hour: 0,
    trade_end_hour: 23,
  },
};

interface HistCandle extends Candle {
  ts: number;
}

function makerFeeUsd(priceCents: number, contracts: number): number {
  const p = Math.max(1, Math.min(99, Math.trunc(priceCents))) / 100;
  return Number((0.0175 * p * (1 - p) * contracts).toFixed(4));
}

function takerFeeUsd(priceCents: number, contracts: number): number {
  const p = Math.max(1, Math.min(99, Math.trunc(priceCents))) / 100;
  return Number((0.07 * p * (1 - p) * contracts).toFixed(4));
}

async function fetchJson(url: string, timeoutMs = 8000): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: controller.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchHistory1m(seriesTicker: string, hours = 24): Promise<[string, HistCandle[]]> {
  const hrs = Math.max(4, Math.min(48, Math.trunc(hours || 24)));
  const [asset, binanceSym, coinbasePair, krakenPair] = assetFromSeries(seriesTicker);
  const totalMins = (hrs + 2) * 60;
  const endMs = Math.floor(Date.now() / 60_000) * 60_000;
  const startLimitMs = endMs - totalMins * 60_000;
  const byTs = new Map<number, HistCandle>();

  let curEndMs = endMs;
  while (curEndMs > startLimitMs) {
    const curStartMs = Math.max(startLimitMs, curEndMs - 295 * 60_000);
    const qs = new URLSearchParams({
      granularity: "60",
      start: new Date(curStartMs).toISOString(),
      end: new Date(curEndMs).toISOString(),
    }).toString();
    const rows = await fetchJson(`${COINBASE_CANDLES_URL.replace("{pair}", coinbasePair)}?${qs}`);
    if (Array.isArray(rows)) {
      for (const c of rows) {
        const ts = Math.trunc(Number(c[0]));
        byTs.set(ts, {
          ts,
          low: Number(c[1]),
          high: Number(c[2]),
          open: Number(c[3]),
          close: Number(c[4]),
          volume: Number(c[5]),
        });
      }
    }
    curEndMs = curStartMs;
    await new Promise((r) => setTimeout(r, 100));
  }

  if (byTs.size < hrs * 50) {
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
            volume: Number(c[5]),
          });
        }
        curMs = Number(rows[rows.length - 1][0]) + 60_000;
        if (rows.length < 1000) break;
      }
      if (byTs.size >= hrs * 50) break;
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
              volume: Number(c[6] ?? c[5] ?? 0),
            });
          }
        }
      }
    }
  }

  const candles = Array.from(byTs.keys())
    .sort((a, b) => a - b)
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
  const edgeYes = Number((fairYesC - yesAsk - kalshiTakerFeeCents(yesAsk)).toFixed(1));
  const edgeNo = Number((fairNoC - noAsk - kalshiTakerFeeCents(noAsk)).toFixed(1));
  const spreadYes = Math.max(0, yesAsk - yesBid);
  const spreadNo = Math.max(0, noAsk - noBid);

  const emaGapPct = ema15 ? ((ema5 - ema15) / ema15) * 100 : 0;
  let regime = "RANGO LATERAL";
  if (Math.abs(emaGapPct) >= 0.08 || Math.abs(chg15m) >= 0.35) {
    regime = emaGapPct > 0 ? "TENDENCIA ALCISTA" : "TENDENCIA BAJISTA";
  } else if (atrPct < Number(cfg.min_atr_pct ?? 0.04)) {
    regime = "MERCADO MUERTO";
  }

  const ctx60m = preRoundContext(candles60, closes);
  const strategy = cfg.strategy_mode || "pro_context";
  const rsiOb = Number(cfg.rsi_overbought ?? 72);
  const rsiOs = Number(cfg.rsi_oversold ?? 28);
  const minEdge = Number(cfg.min_edge_cents ?? 5);
  const maxSpread = Math.trunc(Number(cfg.max_spread_cents ?? 6));
  const minAtr = Number(cfg.min_atr_pct ?? 0.04);
  const maxAtr = Number(cfg.max_atr_pct ?? 0.35);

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
    if (atrPct >= minAtr && minutesLeft <= 11.5) {
      if (minutesLeft <= 2.5) {
        const preBias = ctx60m.bias;
        if (preBias === "yes" || preBias === "no") {
          const sEdge = preBias === "yes" ? edgeYes : edgeNo;
          const sAsk = preBias === "yes" ? yesAsk : noAsk;
          const sSp = preBias === "yes" ? spreadYes : spreadNo;
          const exhausted = (preBias === "yes" && rsi >= 78) || (preBias === "no" && rsi <= 22);
          if (!exhausted && sSp <= maxSpread && sEdge >= minEdge) {
            decision = preBias;
            chosenProb = preBias === "yes" ? fairProbYes : 1 - fairProbYes;
            chosenAsk = sAsk;
          }
        }
      } else {
        const revYes = (rsi <= rsiOs || bbPos <= 18) && edgeYes >= minEdge && spreadYes <= maxSpread;
        const revNo = (rsi >= rsiOb || bbPos >= 82) && edgeNo >= minEdge && spreadNo <= maxSpread;
        const trendYes = ema5 > ema15 && price > vwap && chg3m >= 0.05 && ctx60m.bias !== "no" && edgeYes >= minEdge && spreadYes <= maxSpread;
        const trendNo = ema5 < ema15 && price < vwap && chg3m <= -0.05 && ctx60m.bias !== "yes" && edgeNo >= minEdge && spreadNo <= maxSpread;
        if (revYes && edgeYes >= edgeNo) {
          decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
        } else if (revNo && edgeNo > edgeYes) {
          decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
        } else if (trendYes && edgeYes >= edgeNo) {
          decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
        } else if (trendNo && edgeNo > edgeYes) {
          decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
        }
      }
    }
  } else if (strategy === "chop_reversion") {
    if (atrPct >= minAtr) {
      const spikeUp = (rsi >= rsiOb || bbPos >= 88) && (chg3m >= 0.12 || price > vwap * 1.0012);
      const spikeDn = (rsi <= rsiOs || bbPos <= 12) && (chg3m <= -0.12 || price < vwap * 0.9988);
      const cMin = Math.trunc(Number(cfg.min_price_cents ?? 15));
      const cMax = Math.trunc(Number(cfg.max_price_cents ?? 38));
      if (spikeDn && edgeYes >= minEdge && spreadYes <= maxSpread && yesAsk >= cMin && yesAsk <= cMax) {
        decision = "yes"; chosenProb = fairProbYes; chosenAsk = yesAsk;
      } else if (spikeUp && edgeNo >= minEdge && spreadNo <= maxSpread && noAsk >= cMin && noAsk <= cMax) {
        decision = "no"; chosenProb = 1 - fairProbYes; chosenAsk = noAsk;
      }
    }
  } else if (strategy === "endgame_safe") {
    if (minutesLeft >= 0.52 && minutesLeft <= 0.95) {
      const distUsd = Math.abs(price - targetPrice);
      const atrUsd = (Math.max(atrPct, 0.02) / 100) * price;
      const minSafeDist = Math.max(3.0 * atrUsd, price * 0.0015);
      const winSide: "yes" | "no" = price > targetPrice ? "yes" : "no";
      const wAsk = winSide === "yes" ? yesAsk : noAsk;
      const wEdge = winSide === "yes" ? edgeYes : edgeNo;
      const wSp = winSide === "yes" ? spreadYes : spreadNo;
      const cMin = Math.trunc(Number(cfg.min_price_cents ?? 93));
      const cMax = Math.trunc(Number(cfg.max_price_cents ?? 97));
      if (distUsd >= minSafeDist && wSp <= maxSpread && wEdge >= minEdge && wAsk >= cMin && wAsk <= cMax) {
        decision = winSide;
        chosenProb = winSide === "yes" ? fairProbYes : 1 - fairProbYes;
        chosenAsk = wAsk;
      }
    }
  } else if (strategy === "round_winner") {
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

  if ((decision === "yes" || decision === "no") && maxAtr > 0 && atrPct > maxAtr) {
    decision = "wait";
  }
  if ((decision === "yes" || decision === "no") && chosenAsk !== null) {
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

  const baseCt = Math.trunc(Number(cfg.contracts_per_trade ?? 1));
  const ct = Number(cfg.use_kelly ?? 0)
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

  const [tpEff, slEff] =
    strategy === "smart_15m_automaton"
      ? phaseTpSl(cfg, minutesLeft)
      : [Math.trunc(Number(cfg.tp_cents ?? 0)), Math.trunc(Number(cfg.sl_cents ?? 0))];

  return [decision, ct, tpEff, slEff];
}

export function simulatePreset(candles: HistCandle[], cfg: Partial<BotConfig>, fixedContracts = 1, startBalance = 100.0) {
  const simCfg: Partial<BotConfig> = { ...cfg };
  if (fixedContracts && fixedContracts > 0) {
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

  const dailySpend = new Map<string, number>();
  const dailyPnl = new Map<string, number>();

  const strat = simCfg.strategy_mode || "pro_context";
  const effMinM =
    strat === "smart_15m_automaton"
      ? Math.min(Number(simCfg.min_minutes_left ?? 2), 1.0)
      : strat === "endgame_safe"
        ? 0.5
        : Number(simCfg.min_minutes_left ?? 2);
  const effMaxM =
    strat === "smart_15m_automaton"
      ? Math.max(Number(simCfg.max_minutes_left ?? 12), 14.5)
      : strat === "endgame_safe"
        ? 1.0
        : Number(simCfg.max_minutes_left ?? 12);

  const hStart = Math.trunc(Number(simCfg.trade_start_hour ?? 0));
  const hEnd = Math.trunc(Number(simCfg.trade_end_hour ?? 23));
  const maxLoss = Number(simCfg.max_daily_loss_usd ?? 20);
  const maxProfit = Number(simCfg.max_daily_profit_usd ?? 0);
  const maxSpend = Number(simCfg.max_daily_spend_usd ?? 50);
  const maxTpm = Math.trunc(Number(simCfg.max_trades_per_market ?? 1));
  const cooldownS = Math.trunc(Number(simCfg.reentry_cooldown_sec ?? 60));
  const useMaker = Boolean(Number(simCfg.maker_entry ?? 0));

  let blocksTested = 0;
  for (const bTs of Array.from(blocks.keys()).sort((a, b) => a - b)) {
    const idxs = blocks.get(bTs)!;
    if (idxs.length < 12) continue;
    blocksTested++;
    const targetPrice = candles[idxs[0]].open;
    const blockEndTs = bTs + 900;
    let blockTrades = 0;
    let lastCloseTs = 0;
    let pos: {
      side: "yes" | "no";
      entry: number;
      ct: number;
      tp: number;
      sl: number;
      entryFee: number;
      beArmed: boolean;
      trailArmed: boolean;
    } | null = null;

    const evalSteps: Array<[number, number, boolean]> = [];
    idxs.forEach((idx, kPos) => {
      const c = candles[idx];
      const mLeft = Math.max(0, (blockEndTs - (c.ts + 60)) / 60);
      if (strat === "endgame_safe" && kPos === idxs.length - 1) {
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

        let exitTag: string | null = null;
        let exitPx = 0;
        let exitIsMaker = false;
        const advDiff = bidAdv - entry;

        if (pos.trailArmed && advDiff <= 9 && bidAdv > 2) {
          exitTag = "TRAIL";
          exitPx = Math.max(1, Math.min(99, entry + 9 - 2));
        } else if (pos.beArmed && !pos.trailArmed && advDiff <= 4 && bidAdv > 2) {
          exitTag = "BE";
          exitPx = Math.max(1, Math.min(99, entry + 4 - 1));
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
          } else {
            losses++;
            grossLoss += Math.abs(netPnl);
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
          exitCounts[exitTag]++;
          lastCloseTs = c.ts;
          pos = null;
        } else {
          const clDiff = bidClose - entry;
          if (clDiff >= 16) {
            pos.trailArmed = true;
            pos.beArmed = true;
          } else if (clDiff >= 11) {
            pos.beArmed = true;
          }
        }
      }

      if (pos !== null || mLeft < effMinM || mLeft > effMaxM) continue;
      if (blockTrades >= maxTpm || (cooldownS > 0 && c.ts - lastCloseTs < cooldownS)) continue;
      if (c.ts < pauseUntilTs) continue;

      const { dayKey, hour: curH } = getLocalDateInfo(new Date(c.ts * 1000));
      const inSched = hStart <= hEnd ? curH >= hStart && curH <= hEnd : curH >= hStart || curH <= hEnd;
      if (!inSched) continue;
      if (maxLoss > 0 && (dailyPnl.get(dayKey) || 0) <= -Math.abs(maxLoss)) continue;
      if (maxProfit > 0 && (dailyPnl.get(dayKey) || 0) >= Math.abs(maxProfit)) continue;
      const spentToday = dailySpend.get(dayKey) || 0;
      const remDaily = Math.max(0, maxSpend - spentToday);
      if (maxSpend > 0 && remDaily <= 0.01) continue;

      const wEval = isEndgameProbe
        ? [...window60.slice(0, -1), { ...c, close: c.open, high: c.open, low: c.open }]
        : window60;
      const [dec, ct, tpEff, slEff] = evaluateSignalSync(wEval, simCfg, targetPrice, mLeft, ya, na, yb, nb, balance, remDaily);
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
      if (costUsd > balance * 0.95 || (maxSpend > 0 && spentToday + costUsd > maxSpend + 1e-9)) continue;

      balance = Number((balance - costUsd - entryFee).toFixed(2));
      dailySpend.set(dayKey, Number((spentToday + costUsd).toFixed(2)));
      pos = { side: dec, entry: entryPx, ct, tp: tpEff, sl: slEff, entryFee, beArmed: false, trailArmed: false };
      blockTrades++;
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
  };
}

export async function runPresetsBacktest(
  seriesTicker: string,
  userCfg: BotConfig,
  hours = 24,
  fixedContracts = 1
) {
  const [asset, candles] = await fetchHistory1m(seriesTicker, hours);
  const rows: any[] = [];
  const curRes = simulatePreset(candles, userCfg, fixedContracts);
  rows.push({ key: "current", label: "⚙️ Tu Config Actual", strategy: userCfg.strategy_mode || "", ...curRes });
  for (const [key, pcfg] of Object.entries(PRESETS_CFG)) {
    const res = simulatePreset(candles, { ...pcfg, prob_model: userCfg.prob_model || "ensemble" }, fixedContracts);
    rows.push({ key, label: pcfg.label, strategy: pcfg.strategy_mode || "", ...res });
  }
  rows.sort((a, b) => b.net_pnl - a.net_pnl || b.profit_factor - a.profit_factor || b.win_rate - a.win_rate);
  const best = rows.find((r) => r.key !== "current" && r.trades > 0) || rows[0] || null;

  return {
    ok: true,
    asset,
    series_ticker: seriesTicker.toUpperCase(),
    prob_model: userCfg.prob_model || "ensemble",
    hours: Math.trunc(hours),
    fixed_contracts: Math.trunc(fixedContracts),
    candles_count: candles.length,
    blocks_count: rows.length ? rows[0].blocks : 0,
    best_preset: best ? best.key : null,
    best_label: best ? best.label : null,
    results: rows,
  };
}
