import WebSocket from "ws";
import { KALSHI_15M_CATALOG, getKalshi15mSeriesInfo } from "./kalshiSeries.js";
import { normalCdf } from "./probModels.js";

export interface ExchangeL1Quote {
  exchange: "coinbase" | "kraken" | "bitstamp" | "gemini" | "rest";
  bid: number;
  ask: number;
  mid: number;
  tsMs: number;
}

export interface BrtiCompositeQuote {
  spot: number;
  sources: number;
  exchanges: string[];
  tsMs: number;
}

export interface LiveTick1s {
  time: number; // Unix seconds (integer, strictly monotonic)
  value: number;
}

export interface RealtimePredictionSnapshot {
  model_yes_pct: number | null;
  kalshi_yes_pct: number | null;
  kalshi_no_pct: number | null;
  edge_yes_cents: number | null;
  edge_no_cents: number | null;
  delta_usd: number | null;
  delta_pct: number | null;
  winning_side: "yes" | "no" | "tie" | null;
  minutes_left: number;
}

function medianSorted(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const mid = Math.floor(n / 2);
  return n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Zero-array fast extractor for Bitstamp `order_book_<pair>` WebSocket frames.
 * Avoids JSON.parse allocating 200+ nested bid/ask level arrays every 100ms just to read L1 top-of-book.
 */
export function extractBitstampTopOfBook(
  rawText: string
): { pair: string; bid: number; ask: number } | null {
  if (!rawText || !rawText.includes('"event":"data"')) return null;
  const chMatch = /"channel"\s*:\s*"order_book_([a-z0-9]+)"/i.exec(rawText);
  if (!chMatch) return null;
  const bidMatch = /"bids"\s*:\s*\[\s*\[\s*"([0-9]+(?:\.[0-9]+)?)"/.exec(rawText);
  const askMatch = /"asks"\s*:\s*\[\s*\[\s*"([0-9]+(?:\.[0-9]+)?)"/.exec(rawText);
  if (!bidMatch || !askMatch) return null;
  const bid = Number(bidMatch[1]);
  const ask = Number(askMatch[1]);
  if (!Number.isFinite(bid) || bid <= 0 || !Number.isFinite(ask) || ask <= 0 || ask < bid) {
    return null;
  }
  return { pair: chMatch[1].toLowerCase(), bid, ask };
}

/**
 * Computes a CF Benchmarks BRTI-aligned composite spot from live L1 orderbook midpoints `(bid+ask)/2`.
 * Drops stale feeds (> maxAgeMs) and rejects single-exchange outlier spikes (> 0.45% from median when >= 3 feeds).
 */
export function computeBrtiComposite(
  quotes: ExchangeL1Quote[],
  nowMs = Date.now(),
  maxAgeMs = 5_000
): BrtiCompositeQuote | null {
  const fresh = quotes.filter(
    (q) =>
      q &&
      Number.isFinite(q.mid) &&
      q.mid > 0 &&
      Number.isFinite(q.tsMs) &&
      nowMs - q.tsMs <= maxAgeMs
  );
  if (!fresh.length) return null;

  const sortedAll = fresh.map((q) => q.mid).sort((a, b) => a - b);
  const rawMed = medianSorted(sortedAll);

  const filtered =
    fresh.length >= 3 && rawMed > 0
      ? fresh.filter((q) => Math.abs(q.mid - rawMed) / rawMed <= 0.0045)
      : fresh;
  const used = filtered.length > 0 ? filtered : fresh;
  const usedSorted = used.map((q) => q.mid).sort((a, b) => a - b);
  const spot = medianSorted(usedSorted);
  if (!Number.isFinite(spot) || spot <= 0) return null;

  let latestTs = 0;
  for (const q of used) {
    if (q.tsMs > latestTs) latestTs = q.tsMs;
  }

  return {
    spot,
    sources: used.length,
    exchanges: used.map((q) => q.exchange),
    tsMs: latestTs || nowMs,
  };
}

export interface WeightedBrtiProxyQuote extends BrtiCompositeQuote {
  medianSpot: number;
  weightedSpot: number;
  weightsUsed: Record<string, number>;
}

const DEFAULT_BRTI_PROXY_WEIGHTS: Record<string, number> = {
  coinbase: 0.4,
  kraken: 0.35,
  bitstamp: 0.25,
  gemini: 0.15,
  rest: 0.1,
};

/**
 * Computes a BRTI-aligned 3-exchange proxy combining Coinbase (0.40), Kraken (0.35),
 * and Bitstamp (0.25) with median outlier rejection (> 0.45% from median when >= 3 feeds).
 */
export function computeWeightedBrtiProxy(
  quotes: ExchangeL1Quote[],
  nowMs = Date.now(),
  maxAgeMs = 5_000,
  customWeights: Record<string, number> = DEFAULT_BRTI_PROXY_WEIGHTS
): WeightedBrtiProxyQuote | null {
  const fresh = quotes.filter(
    (q) =>
      q &&
      Number.isFinite(q.mid) &&
      q.mid > 0 &&
      Number.isFinite(q.tsMs) &&
      nowMs - q.tsMs <= maxAgeMs
  );
  if (!fresh.length) return null;

  const sortedAll = fresh.map((q) => q.mid).sort((a, b) => a - b);
  const rawMed = medianSorted(sortedAll);

  const filtered =
    fresh.length >= 3 && rawMed > 0
      ? fresh.filter((q) => Math.abs(q.mid - rawMed) / rawMed <= 0.0045)
      : fresh;
  const used = filtered.length > 0 ? filtered : fresh;
  const usedSorted = used.map((q) => q.mid).sort((a, b) => a - b);
  const medianSpot = medianSorted(usedSorted);

  let weightSum = 0;
  let weightedSum = 0;
  const rawWeights: Record<string, number> = {};
  for (const q of used) {
    const w = Math.max(0.01, Number(customWeights[q.exchange] ?? DEFAULT_BRTI_PROXY_WEIGHTS[q.exchange] ?? 0.1));
    rawWeights[q.exchange] = w;
    weightSum += w;
    weightedSum += q.mid * w;
  }
  const weightedSpot = weightSum > 0 ? weightedSum / weightSum : medianSpot;
  const weightsUsed: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawWeights)) {
    weightsUsed[k] = Number((v / Math.max(1e-9, weightSum)).toFixed(4));
  }

  let latestTs = 0;
  for (const q of used) {
    if (q.tsMs > latestTs) latestTs = q.tsMs;
  }
  const spot = Number(weightedSpot.toFixed(6));
  if (!Number.isFinite(spot) || spot <= 0) return null;

  return {
    spot,
    medianSpot: Number(medianSpot.toFixed(6)),
    weightedSpot: spot,
    weightsUsed,
    sources: used.length,
    exchanges: used.map((q) => q.exchange),
    tsMs: latestTs || nowMs,
  };
}

/**
 * Ultra-fast (<0.05ms) real-time probability & Kalshi prediction alignment snapshot.
 * Recalculated on every sub-second BRTI spot or Kalshi orderbook tick so the web chart
 * moves in lockstep with Kalshi's own live market probability.
 */
export function computeRealtimePrediction(params: {
  spot: number | null;
  targetPrice: number | null;
  yesIsAbove?: boolean | null;
  minutesLeft: number;
  atrPct?: number | null;
  yesBid?: number | null;
  yesAsk?: number | null;
  noBid?: number | null;
  noAsk?: number | null;
  basisProneFeed?: boolean;
}): RealtimePredictionSnapshot {
  const minLeft = Math.max(0.02, Number(params.minutesLeft || 0.02));
  const validC = (v: any): number | null => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  };

  const yBid = validC(params.yesBid);
  const yAsk = validC(params.yesAsk);
  const nBid = validC(params.noBid);
  const nAsk = validC(params.noAsk);

  let kalshiYesPct: number | null = null;
  if (yBid !== null && yAsk !== null && yAsk >= yBid) {
    kalshiYesPct = Number(((yBid + yAsk) / 2).toFixed(1));
  } else if (yAsk !== null && yAsk >= 1 && yAsk <= 99) {
    kalshiYesPct = Number(yAsk.toFixed(1));
  } else if (yBid !== null && yBid >= 1 && yBid <= 99) {
    kalshiYesPct = Number(yBid.toFixed(1));
  } else if (nAsk !== null && nAsk >= 1 && nAsk <= 99) {
    kalshiYesPct = Number((100 - nAsk).toFixed(1));
  }
  const kalshiNoPct = kalshiYesPct !== null ? Number((100 - kalshiYesPct).toFixed(1)) : null;

  const spot = params.spot != null && Number.isFinite(params.spot) && params.spot > 0 ? Number(params.spot) : null;
  const target =
    params.targetPrice != null && Number.isFinite(params.targetPrice) && params.targetPrice > 0
      ? Number(params.targetPrice)
      : null;

  if (spot === null || target === null) {
    return {
      model_yes_pct: null,
      kalshi_yes_pct: kalshiYesPct,
      kalshi_no_pct: kalshiNoPct,
      edge_yes_cents: null,
      edge_no_cents: null,
      delta_usd: null,
      delta_pct: null,
      winning_side: null,
      minutes_left: Number(minLeft.toFixed(2)),
    };
  }

  const yesIsAbove = params.yesIsAbove !== false;
  const deltaUsd = spot - target;
  const deltaPct = (deltaUsd / target) * 100;
  const winningSide: "yes" | "no" | "tie" =
    Math.abs(deltaUsd) < 1e-12
      ? "tie"
      : yesIsAbove
      ? spot >= target
        ? "yes"
        : "no"
      : spot <= target
      ? "yes"
      : "no";

  // Match probModels.ts volatility scaling (1m ATR% -> per-minute log-return sigma)
  const atrPct =
    params.atrPct != null && Number.isFinite(params.atrPct) && params.atrPct > 0
      ? Math.max(0.015, Math.min(2.5, Number(params.atrPct)))
      : 0.08;
  const sigma1m = Math.max(0.00018, (atrPct / 100) * 0.68);
  const sigmaT = Math.max(1e-6, sigma1m * Math.sqrt(minLeft));
  const z = (Math.log(spot / target) - 0.5 * sigma1m * sigma1m * minLeft) / sigmaT;
  const probAbove = normalCdf(z);
  let adjYesProb = Math.max(0.001, Math.min(0.999, yesIsAbove ? probAbove : 1 - probAbove));

  // Calibrate against liquid two-sided Kalshi book (mirrors probModels.ts defense-in-depth)
  const effYesBid = yBid ?? (nAsk !== null && nAsk >= 1 && nAsk <= 99 ? 100 - nAsk : null);
  const effYesAsk = yAsk ?? (nBid !== null && nBid >= 1 && nBid <= 99 ? 100 - nBid : null);
  const hasLiquidBook =
    kalshiYesPct !== null &&
    effYesBid !== null &&
    effYesAsk !== null &&
    effYesAsk >= effYesBid &&
    effYesBid >= 2 &&
    effYesAsk <= 98;
  const bookProb = hasLiquidBook ? Math.max(0.01, Math.min(0.99, kalshiYesPct! / 100)) : null;

  if (hasLiquidBook && bookProb !== null) {
    const spread = Math.max(0, effYesAsk! - effYesBid!);
    const rawGap = Math.abs(adjYesProb - bookProb);
    if (params.basisProneFeed && spread <= 12) {
      let basisBookWeight = spread <= 3 ? 0.56 : spread <= 6 ? 0.48 : 0.40;
      if (rawGap > 0.16) {
        basisBookWeight = Math.min(0.84, basisBookWeight + (rawGap - 0.16) * 0.90);
      }
      adjYesProb = (1 - basisBookWeight) * adjYesProb + basisBookWeight * bookProb;
    } else if (spread <= 6 && rawGap > 0.22) {
      const guardWeight = Math.min(0.55, 0.14 + (rawGap - 0.22) * 1.6);
      adjYesProb = (1 - guardWeight) * adjYesProb + guardWeight * bookProb;
    }
  }

  // Outside the final 2.0 minutes, damp unconfirmed tail saturation (>82% / <18%)
  if (minLeft > 2.0) {
    if (adjYesProb > 0.82 && (bookProb === null || bookProb < 0.76)) {
      adjYesProb = 0.82 + (adjYesProb - 0.82) * 0.50;
    } else if (adjYesProb < 0.18 && (bookProb === null || bookProb > 0.24)) {
      adjYesProb = 0.18 - (0.18 - adjYesProb) * 0.50;
    }
  }

  const modelYesPct = Number(Math.max(0.1, Math.min(99.9, adjYesProb * 100)).toFixed(1));

  const edgeYes = yAsk !== null && yAsk >= 1 && yAsk <= 99 ? Number((modelYesPct - yAsk).toFixed(1)) : null;
  const edgeNo = nAsk !== null && nAsk >= 1 && nAsk <= 99 ? Number((100 - modelYesPct - nAsk).toFixed(1)) : null;

  return {
    model_yes_pct: modelYesPct,
    kalshi_yes_pct: kalshiYesPct,
    kalshi_no_pct: kalshiNoPct,
    edge_yes_cents: edgeYes,
    edge_no_cents: edgeNo,
    delta_usd: deltaUsd,
    delta_pct: Number(deltaPct.toFixed(4)),
    winning_side: winningSide,
    minutes_left: Number(minLeft.toFixed(2)),
  };
}

const MAX_1S_TICKS_PER_SERIES = 1080; // 18 minutes of 1-second resolution
const MAX_TRACKED_SERIES = 40;

export class BrtiStreamHub {
  private started = false;
  private closed = false;
  private cbWs: WebSocket | null = null;
  private krWs: WebSocket | null = null;
  private bsWs: WebSocket | null = null;
  private cbReconnectTimer: NodeJS.Timeout | null = null;
  private krReconnectTimer: NodeJS.Timeout | null = null;
  private bsReconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private cbBackoffMs = 1_000;
  private krBackoffMs = 1_000;
  private bsBackoffMs = 1_000;
  private cbLastFrameMs = 0;
  private krLastFrameMs = 0;
  private bsLastFrameMs = 0;

  private readonly cbPairToSeries = new Map<string, string>();
  private readonly krPairToSeries = new Map<string, string>();
  private readonly bsPairToSeries = new Map<string, string>([
    ["btcusd", "KXBTC15M"],
    ["ethusd", "KXETH15M"],
  ]);
  private readonly quotesBySeries = new Map<string, Map<string, ExchangeL1Quote>>();
  private readonly ticks1sBySeries = new Map<string, LiveTick1s[]>();
  private readonly listenersBySeries = new Map<string, Set<(q: BrtiCompositeQuote) => void>>();

  constructor() {
    for (const info of KALSHI_15M_CATALOG) {
      if (info.category !== "crypto") continue;
      if (info.coinbasePair) {
        this.cbPairToSeries.set(info.coinbasePair.toUpperCase(), info.ticker);
      }
      if (info.krakenPair) {
        const krSym = `${info.asset.toUpperCase()}/USD`;
        this.krPairToSeries.set(krSym, info.ticker);
        if (info.asset.toUpperCase() === "BTC") {
          this.krPairToSeries.set("XBT/USD", info.ticker);
        }
        if (info.asset.toUpperCase() === "DOGE") {
          this.krPairToSeries.set("XDG/USD", info.ticker);
        }
      }
    }
  }

  ensureStarted(): void {
    if (this.started || this.closed || process.env.NODE_ENV === "test") return;
    this.started = true;
    this.ensureWatchdog();
    this.connectCoinbase();
    this.connectKraken();
    this.connectBitstamp();
  }

  private ensureWatchdog(): void {
    if (this.watchdogTimer || this.closed) return;
    this.watchdogTimer = setInterval(() => {
      const now = Date.now();
      const checkSocket = (ws: WebSocket | null, lastMs: number): void => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const idleMs = lastMs > 0 ? now - lastMs : 0;
        if (idleMs > 20_000) {
          try {
            ws.terminate();
          } catch {}
          return;
        }
        if (idleMs > 8_000) {
          try {
            ws.ping();
          } catch {}
        }
      };
      checkSocket(this.cbWs, this.cbLastFrameMs);
      checkSocket(this.krWs, this.krLastFrameMs);
      checkSocket(this.bsWs, this.bsLastFrameMs);
    }, 8_000);
    if (typeof this.watchdogTimer.unref === "function") {
      this.watchdogTimer.unref();
    }
  }

  stop(): void {
    this.closed = true;
    if (this.cbReconnectTimer) clearTimeout(this.cbReconnectTimer);
    if (this.krReconnectTimer) clearTimeout(this.krReconnectTimer);
    if (this.bsReconnectTimer) clearTimeout(this.bsReconnectTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.cbReconnectTimer = null;
    this.krReconnectTimer = null;
    this.bsReconnectTimer = null;
    this.watchdogTimer = null;
    this.cbLastFrameMs = 0;
    this.krLastFrameMs = 0;
    this.bsLastFrameMs = 0;
    try {
      this.cbWs?.close();
    } catch {}
    try {
      this.krWs?.close();
    } catch {}
    try {
      this.bsWs?.close();
    } catch {}
    this.cbWs = null;
    this.krWs = null;
    this.bsWs = null;
    this.quotesBySeries.clear();
    this.ticks1sBySeries.clear();
    this.listenersBySeries.clear();
  }

  pruneStaleQuotes(nowMs = Date.now(), maxAgeMs = 15 * 60_000): number {
    let pruned = 0;
    for (const [series, exMap] of this.quotesBySeries.entries()) {
      for (const [ex, q] of exMap.entries()) {
        if (nowMs - q.tsMs > maxAgeMs) {
          exMap.delete(ex);
          pruned++;
        }
      }
      if (exMap.size === 0) {
        this.quotesBySeries.delete(series);
      }
    }
    const minTickSec = Math.floor((nowMs - maxAgeMs) / 1000);
    const maxTicksPerSeries = maxAgeMs <= 5 * 60_000 ? 180 : 600;
    for (const [series, arr] of this.ticks1sBySeries.entries()) {
      if (arr.length === 0) {
        this.ticks1sBySeries.delete(series);
        pruned++;
        continue;
      }
      let dropCount = 0;
      while (dropCount < arr.length && arr[dropCount].time < minTickSec) {
        dropCount++;
      }
      if (dropCount > 0) {
        arr.splice(0, dropCount);
        pruned += dropCount;
      }
      if (arr.length > maxTicksPerSeries) {
        const extra = arr.length - maxTicksPerSeries;
        arr.splice(0, extra);
        pruned += extra;
      }
      if (arr.length === 0) {
        this.ticks1sBySeries.delete(series);
      }
    }
    return pruned;
  }

  subscribe(seriesTicker: string, cb: (q: BrtiCompositeQuote) => void): () => void {
    this.ensureStarted();
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    let set = this.listenersBySeries.get(sUp);
    if (!set) {
      set = new Set();
      this.listenersBySeries.set(sUp, set);
    }
    set.add(cb);
    return () => {
      const cur = this.listenersBySeries.get(sUp);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) this.listenersBySeries.delete(sUp);
    };
  }

  recordExternalQuote(
    seriesTicker: string,
    exchange: ExchangeL1Quote["exchange"],
    bid: number,
    ask: number,
    tsMs = Date.now()
  ): BrtiCompositeQuote | null {
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    const validBid = Number.isFinite(bid) && bid > 0 ? bid : 0;
    const validAsk = Number.isFinite(ask) && ask > 0 ? ask : 0;
    const mid = validBid > 0 && validAsk > 0 ? (validBid + validAsk) / 2 : validBid || validAsk;
    if (!Number.isFinite(mid) || mid <= 0) return null;

    let exMap = this.quotesBySeries.get(sUp);
    if (!exMap) {
      if (this.quotesBySeries.size >= MAX_TRACKED_SERIES) {
        const oldest = this.quotesBySeries.keys().next().value;
        if (oldest !== undefined) this.quotesBySeries.delete(oldest);
      }
      exMap = new Map();
      this.quotesBySeries.set(sUp, exMap);
    }
    exMap.set(exchange, { exchange, bid: validBid || mid, ask: validAsk || mid, mid, tsMs });

    const comp = computeBrtiComposite(Array.from(exMap.values()), tsMs, 5_500);
    if (comp) {
      this.recordTick(sUp, comp.spot, comp.tsMs);
      const listeners = this.listenersBySeries.get(sUp);
      if (listeners && listeners.size > 0) {
        for (const fn of listeners) {
          try {
            fn(comp);
          } catch {}
        }
      }
    }
    return comp;
  }

  recordTick(seriesTicker: string, spot: number, tsMs = Date.now()): void {
    if (!Number.isFinite(spot) || spot <= 0) return;
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    const sec = Math.floor(tsMs / 1000);
    let arr = this.ticks1sBySeries.get(sUp);
    if (!arr) {
      if (this.ticks1sBySeries.size >= MAX_TRACKED_SERIES) {
        const oldest = this.ticks1sBySeries.keys().next().value;
        if (oldest !== undefined) this.ticks1sBySeries.delete(oldest);
      }
      arr = [];
      this.ticks1sBySeries.set(sUp, arr);
    }
    const last = arr.length > 0 ? arr[arr.length - 1] : null;
    if (last && sec < last.time) {
      return; // Ignore out-of-order older tick
    }
    if (last && sec === last.time) {
      last.value = spot;
    } else {
      arr.push({ time: sec, value: spot });
      if (arr.length > MAX_1S_TICKS_PER_SERIES) {
        arr.splice(0, arr.length - MAX_1S_TICKS_PER_SERIES);
      }
    }
  }

  getLiveBrtiSpot(seriesTicker: string, maxAgeMs = 4_500): BrtiCompositeQuote | null {
    this.ensureStarted();
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    const exMap = this.quotesBySeries.get(sUp);
    if (!exMap || exMap.size === 0) return null;
    return computeBrtiComposite(Array.from(exMap.values()), Date.now(), maxAgeMs);
  }

  getRecentTicks1s(seriesTicker: string, windowSec = 960): LiveTick1s[] {
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    const arr = this.ticks1sBySeries.get(sUp);
    if (!arr || !arr.length) return [];
    const cutoff = Math.floor(Date.now() / 1000) - Math.max(60, Math.min(MAX_1S_TICKS_PER_SERIES, windowSec));
    const out: LiveTick1s[] = [];
    for (const pt of arr) {
      if (pt.time >= cutoff) out.push({ time: pt.time, value: pt.value });
    }
    return out;
  }

  getLiveBrtiProxy(seriesTicker: string, maxAgeMs = 4_500): WeightedBrtiProxyQuote | null {
    this.ensureStarted();
    const sUp = getKalshi15mSeriesInfo(seriesTicker).ticker;
    const exMap = this.quotesBySeries.get(sUp);
    if (!exMap || exMap.size === 0) return null;
    return computeWeightedBrtiProxy(Array.from(exMap.values()), Date.now(), maxAgeMs);
  }

  isConnected(): boolean {
    return (
      (this.cbWs !== null && this.cbWs.readyState === WebSocket.OPEN) ||
      (this.krWs !== null && this.krWs.readyState === WebSocket.OPEN) ||
      (this.bsWs !== null && this.bsWs.readyState === WebSocket.OPEN)
    );
  }

  private connectCoinbase(): void {
    if (this.closed) return;
    const productIds = Array.from(this.cbPairToSeries.keys());
    if (!productIds.length) return;
    try {
      const ws = new WebSocket("wss://ws-feed.exchange.coinbase.com", { handshakeTimeout: 5_000 });
      this.cbWs = ws;
      ws.on("open", () => {
        this.cbBackoffMs = 1_000;
        this.cbLastFrameMs = Date.now();
        this.ensureWatchdog();
        try {
          ws.send(JSON.stringify({ type: "subscribe", product_ids: productIds, channels: ["ticker"] }));
        } catch {}
      });
      ws.on("pong", () => {
        this.cbLastFrameMs = Date.now();
      });
      ws.on("message", (raw) => {
        this.cbLastFrameMs = Date.now();
        try {
          const msg = JSON.parse(raw.toString());
          if (msg?.type !== "ticker") return;
          const pid = String(msg.product_id || "").toUpperCase();
          const series = this.cbPairToSeries.get(pid);
          if (!series) return;
          const bid = Number(msg.best_bid);
          const ask = Number(msg.best_ask);
          const price = Number(msg.price);
          const tsMs = Date.now();
          if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) {
            this.recordExternalQuote(series, "coinbase", bid, ask, tsMs);
          } else if (Number.isFinite(price) && price > 0) {
            this.recordExternalQuote(series, "coinbase", price, price, tsMs);
          }
        } catch {}
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        if (this.cbWs === ws) {
          this.cbWs = null;
          this.cbLastFrameMs = 0;
        }
        if (this.closed) return;
        const wait = this.cbBackoffMs + Math.floor(Math.random() * 400);
        this.cbBackoffMs = Math.min(15_000, Math.round(this.cbBackoffMs * 1.7));
        if (this.cbReconnectTimer) clearTimeout(this.cbReconnectTimer);
        this.cbReconnectTimer = setTimeout(() => this.connectCoinbase(), wait);
      });
    } catch {
      const wait = this.cbBackoffMs;
      this.cbBackoffMs = Math.min(15_000, Math.round(this.cbBackoffMs * 1.7));
      if (this.cbReconnectTimer) clearTimeout(this.cbReconnectTimer);
      this.cbReconnectTimer = setTimeout(() => this.connectCoinbase(), wait);
    }
  }

  private connectKraken(): void {
    if (this.closed) return;
    const symbols = Array.from(
      new Set(
        KALSHI_15M_CATALOG.filter((x) => x.category === "crypto" && x.krakenPair).map(
          (x) => `${x.asset.toUpperCase()}/USD`
        )
      )
    );
    if (!symbols.length) return;
    try {
      const ws = new WebSocket("wss://ws.kraken.com/v2", { handshakeTimeout: 5_000 });
      this.krWs = ws;
      ws.on("open", () => {
        this.krBackoffMs = 1_000;
        this.krLastFrameMs = Date.now();
        this.ensureWatchdog();
        try {
          ws.send(JSON.stringify({ method: "subscribe", params: { channel: "ticker", symbol: symbols } }));
        } catch {}
      });
      ws.on("pong", () => {
        this.krLastFrameMs = Date.now();
      });
      ws.on("message", (raw) => {
        this.krLastFrameMs = Date.now();
        try {
          const msg = JSON.parse(raw.toString());
          if (msg?.channel !== "ticker" || !Array.isArray(msg.data)) return;
          const tsMs = Date.now();
          for (const d of msg.data) {
            const sym = String(d?.symbol || "").toUpperCase();
            const series = this.krPairToSeries.get(sym);
            if (!series) continue;
            const bid = Number(d?.bid);
            const ask = Number(d?.ask);
            const last = Number(d?.last);
            if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) {
              this.recordExternalQuote(series, "kraken", bid, ask, tsMs);
            } else if (Number.isFinite(last) && last > 0) {
              this.recordExternalQuote(series, "kraken", last, last, tsMs);
            }
          }
        } catch {}
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        if (this.krWs === ws) {
          this.krWs = null;
          this.krLastFrameMs = 0;
        }
        if (this.closed) return;
        const wait = this.krBackoffMs + Math.floor(Math.random() * 400);
        this.krBackoffMs = Math.min(15_000, Math.round(this.krBackoffMs * 1.7));
        if (this.krReconnectTimer) clearTimeout(this.krReconnectTimer);
        this.krReconnectTimer = setTimeout(() => this.connectKraken(), wait);
      });
    } catch {
      const wait = this.krBackoffMs;
      this.krBackoffMs = Math.min(15_000, Math.round(this.krBackoffMs * 1.7));
      if (this.krReconnectTimer) clearTimeout(this.krReconnectTimer);
      this.krReconnectTimer = setTimeout(() => this.connectKraken(), wait);
    }
  }

  private connectBitstamp(): void {
    if (this.closed) return;
    const pairs = Array.from(this.bsPairToSeries.keys());
    if (!pairs.length) return;
    try {
      const ws = new WebSocket("wss://ws.bitstamp.net", { handshakeTimeout: 5_000 });
      this.bsWs = ws;
      ws.on("open", () => {
        this.bsBackoffMs = 1_000;
        this.bsLastFrameMs = Date.now();
        this.ensureWatchdog();
        for (const pair of pairs) {
          try {
            ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel: `order_book_${pair}` } }));
          } catch {}
        }
      });
      ws.on("pong", () => {
        this.bsLastFrameMs = Date.now();
      });
      ws.on("message", (raw) => {
        this.bsLastFrameMs = Date.now();
        try {
          const text = typeof raw === "string" ? raw : raw.toString();
          const parsedTop = extractBitstampTopOfBook(text);
          if (!parsedTop) return;
          const series = this.bsPairToSeries.get(parsedTop.pair);
          if (!series) return;
          this.recordExternalQuote(series, "bitstamp", parsedTop.bid, parsedTop.ask, Date.now());
        } catch {}
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        if (this.bsWs === ws) {
          this.bsWs = null;
          this.bsLastFrameMs = 0;
        }
        if (this.closed) return;
        const wait = this.bsBackoffMs + Math.floor(Math.random() * 400);
        this.bsBackoffMs = Math.min(15_000, Math.round(this.bsBackoffMs * 1.7));
        if (this.bsReconnectTimer) clearTimeout(this.bsReconnectTimer);
        this.bsReconnectTimer = setTimeout(() => this.connectBitstamp(), wait);
      });
    } catch {
      const wait = this.bsBackoffMs;
      this.bsBackoffMs = Math.min(15_000, Math.round(this.bsBackoffMs * 1.7));
      if (this.bsReconnectTimer) clearTimeout(this.bsReconnectTimer);
      this.bsReconnectTimer = setTimeout(() => this.connectBitstamp(), wait);
    }
  }
}

export const brtiStream = new BrtiStreamHub();
