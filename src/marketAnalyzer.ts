import { createRequire } from "module";
import type { BotConfig } from "./database.js";
import { getKalshi15mSeriesInfo } from "./kalshiSeries.js";
import {
  computeDynamicPositionSize,
  HARD_MAX_ORDER_USD,
  type OrderbookLevelsLike,
  type SizingMode,
} from "./positionSizing.js";
import {
  computeOrderbookImbalance,
  evaluateOrderbookFlowGate,
  type OrderbookFlowMetrics,
} from "./orderbookFlow.js";
import { getActiveProfileRiskMult } from "./autoProfileSelector.js";
import { calcProbGbmClassic, computeAllProbModels, normalCdf } from "./probModels.js";
import {
  classifyGeminiHttpStatus,
  peekOrRefreshBackgroundAiMacroBias,
  runGeminiMarketPrediction,
  type AiPrediction,
} from "./aiTrader.js";
import {
  applyEndgameSizeMultiplier,
  computeEndgameQualityBankrollPct,
  computeSmartMakerEdgeCreditCents,
  evaluateMidRoundGammaStrikeGate,
  evaluatePreEndgameDiscountHarvest,
  isCopilotEndgameOnlyMode,
} from "./quantBoosters.js";
import { brtiStream } from "./brtiStream.js";
import { getGlobalMlModel } from "./database.js";
import { getMlChicagoCalendar } from "./mlDataset.js";
import { evaluateQuantDecisionIntelligence } from "./quantDecisionIntelligence.js";
import {
  blendLocalMlIntoConsensus,
  evaluateLocalMlEvFilter,
  extractMlFeatureVector,
  predictLocalMlProbYes,
  type LocalMlModelArtifact,
} from "./localMlModel.js";
import {
  buildKalshiReferenceSnapshot,
  evaluateKalshiTruthGate,
  type KalshiReferenceSnapshot,
} from "./kalshiSignalRef.js";
import type { LiveTick1s } from "./brtiStream.js";

export { normalCdf };

const NATIVE_MARKET_FETCH = globalThis.fetch;
const MARKET_FEED_DISPATCHER: any = (() => {
  if (process.env.NODE_ENV === "test") return null;
  try {
    const req = createRequire(import.meta.url);
    const undiciMod = req("undici");
    if (undiciMod && typeof undiciMod.Agent === "function") {
      return new undiciMod.Agent({
        keepAliveTimeout: 20_000,
        keepAliveMaxTimeout: 60_000,
        connections: 10,
        pipelining: 1,
        connect: { timeout: 1_500 },
      });
    }
  } catch {}
  return null;
})();

// Fast negative-response circuit breaker: skips geo-blocked hosts (e.g. Binance.com HTTP 451 on US Cloud Run)
// and unsupported symbol URLs (HTTP 400/404) in 0ms instead of burning RTTs on every candle/spot cycle.
const ENDPOINT_HOST_COOLDOWN = new Map<string, number>();
const ENDPOINT_URL_COOLDOWN = new Map<string, number>();

export function clearMarketEndpointCooldownsForTest(): void {
  ENDPOINT_HOST_COOLDOWN.clear();
  ENDPOINT_URL_COOLDOWN.clear();
}

export function isMarketEndpointInCooldown(url: string, nowMs = Date.now()): boolean {
  const urlUntil = ENDPOINT_URL_COOLDOWN.get(url) || 0;
  if (urlUntil > nowMs) return true;
  try {
    const host = new URL(url).host;
    const hostUntil = ENDPOINT_HOST_COOLDOWN.get(host) || 0;
    if (hostUntil > nowMs) return true;
  } catch {}
  return false;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const BINANCE_ENDPOINTS = [
  "https://api.binance.us/api/v3/klines",
  "https://api.binance.com/api/v3/klines",
];

export interface Candle {
  ts?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function assetFromSeries(seriesTicker: string): [string, string, string, string] {
  const info = getKalshi15mSeriesInfo(seriesTicker);
  return [info.asset, info.binanceSym || "", info.coinbasePair || "", info.krakenPair || ""];
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 2400, init?: RequestInit): Promise<any | null> {
  const nowMs = Date.now();
  if (isMarketEndpointInCooldown(url, nowMs)) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const fetchOpts: Record<string, any> = {
      ...init,
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; KalshiQuantPro/3.0)",
        ...(init?.headers || {}),
      },
      signal: controller.signal,
      keepalive: true,
    };
    if (MARKET_FEED_DISPATCHER && globalThis.fetch === NATIVE_MARKET_FETCH) {
      fetchOpts.dispatcher = MARKET_FEED_DISPATCHER;
    }
    const r = await fetch(url, fetchOpts as RequestInit);
    if (!r.ok) {
      r.body?.cancel().catch(() => {});
      if (r.status === 451) {
        try {
          setBoundedMap(ENDPOINT_HOST_COOLDOWN, new URL(url).host, Date.now() + 15 * 60_000, 32);
        } catch {}
      } else if (r.status === 400 || r.status === 404) {
        setBoundedMap(ENDPOINT_URL_COOLDOWN, url, Date.now() + 10 * 60_000, 128);
      }
      return null;
    }
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCoinbaseSpot(coinbasePair: string): Promise<number | null> {
  if (!coinbasePair) return null;
  // Use Coinbase Exchange real-time L1 orderbook ticker (sub-second bid/ask midpoint),
  // NOT api.coinbase.com/v2/prices/.../spot which is CDN-cached 10-30s behind BRTI!
  const data = await fetchJsonWithTimeout(
    `https://api.exchange.coinbase.com/products/${encodeURIComponent(coinbasePair)}/ticker`,
    1200
  );
  const bid = Number(data?.bid);
  const ask = Number(data?.ask);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid) {
    return (bid + ask) / 2;
  }
  const price = Number(data?.price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

async function fetchKrakenSpot(krakenPair: string): Promise<number | null> {
  if (!krakenPair) return null;
  const data = await fetchJsonWithTimeout(`https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(krakenPair)}`, 1200);
  const res = data?.result;
  if (res && typeof res === "object") {
    const first = Object.values(res)[0] as any;
    const bid = Number(first?.b?.[0]);
    const ask = Number(first?.a?.[0]);
    if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid) {
      return (bid + ask) / 2;
    }
    const val = Number(first?.c?.[0]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  return null;
}

async function fetchBitstampSpot(asset: string): Promise<number | null> {
  const data = await fetchJsonWithTimeout(`https://www.bitstamp.net/api/v2/ticker/${asset.toLowerCase()}usd/`, 1200);
  const bid = Number(data?.bid);
  const ask = Number(data?.ask);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid) {
    return (bid + ask) / 2;
  }
  const val = Number(data?.last);
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchGeminiSpot(asset: string): Promise<number | null> {
  const data = await fetchJsonWithTimeout(`https://api.gemini.com/v1/pubticker/${asset.toLowerCase()}usd`, 1200);
  const bid = Number(data?.bid);
  const ask = Number(data?.ask);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid) {
    return (bid + ask) / 2;
  }
  const val = Number(data?.last);
  return Number.isFinite(val) && val > 0 ? val : null;
}

let HYPERLIQUID_MIDS_CACHE: { ts: number; data: Record<string, string> } | null = null;
let HYPERLIQUID_MIDS_INFLIGHT: Promise<Record<string, string> | null> | null = null;

async function fetchHyperliquidSpot(coin?: string): Promise<number | null> {
  if (!coin) return null;
  const now = Date.now();
  let mids: Record<string, string> | null = null;
  if (HYPERLIQUID_MIDS_CACHE && now - HYPERLIQUID_MIDS_CACHE.ts < 2000) {
    mids = HYPERLIQUID_MIDS_CACHE.data;
  } else {
    if (!HYPERLIQUID_MIDS_INFLIGHT) {
      HYPERLIQUID_MIDS_INFLIGHT = (async () => {
        try {
          const raw = await fetchJsonWithTimeout("https://api.hyperliquid.xyz/info", 1600, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "allMids" }),
          });
          if (raw && typeof raw === "object") {
            HYPERLIQUID_MIDS_CACHE = { ts: Date.now(), data: raw as Record<string, string> };
            return raw as Record<string, string>;
          }
          return null;
        } finally {
          HYPERLIQUID_MIDS_INFLIGHT = null;
        }
      })();
    }
    mids = await HYPERLIQUID_MIDS_INFLIGHT;
  }
  const val = Number(mids?.[coin]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchHyperliquidCandles1m(coin: string, limit: number): Promise<Candle[] | null> {
  const nowMs = Date.now();
  const startMs = nowMs - (limit + 8) * 60_000;
  const raw = await fetchJsonWithTimeout("https://api.hyperliquid.xyz/info", 2400, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval: "1m", startTime: startMs, endTime: nowMs },
    }),
  });
  if (!Array.isArray(raw) || raw.length < 15) return null;
  return raw
    .map((c: any) => ({
      ts: Math.trunc(Number(c.t) / 1000),
      open: Number(c.o),
      high: Number(c.h),
      low: Number(c.l),
      close: Number(c.c),
      volume: Math.max(Number(c.v || 0), 1e-6),
    }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0))
    .slice(-limit);
}

async function fetchKrakenCandles1m(krakenPair: string, limit: number): Promise<Candle[] | null> {
  const raw = await fetchJsonWithTimeout(
    `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(krakenPair)}&interval=1`,
    2400
  );
  const res = raw?.result;
  if (!res || typeof res !== "object") return null;
  const key = Object.keys(res).find((k) => k !== "last" && Array.isArray(res[k]));
  if (!key || res[key].length < 15) return null;
  return (res[key] as any[])
    .slice(-limit)
    .map((c: any) => ({
      ts: Math.trunc(Number(c[0])),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Math.max(Number(c[6] ?? c[5] ?? 0), 1e-6),
    }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0);
}

interface YahooChartSnapshot {
  spot: number | null;
  candles: Candle[];
}
const YAHOO_CACHE = new Map<string, { ts: number; data: YahooChartSnapshot }>();
const YAHOO_INFLIGHT = new Map<string, Promise<YahooChartSnapshot | null>>();

async function fetchYahooChart1m(yahooSym: string, range = "2d"): Promise<YahooChartSnapshot | null> {
  if (!yahooSym) return null;
  const cacheKey = `${yahooSym}::${range}`;
  const now = Date.now();
  const cached = YAHOO_CACHE.get(cacheKey);
  if (cached && now - cached.ts < 4000) {
    return {
      spot: cached.data.spot,
      candles: cached.data.candles.map((c) => ({ ...c })),
    };
  }

  const startRefresh = (): Promise<YahooChartSnapshot | null> => {
    const inflight = YAHOO_INFLIGHT.get(cacheKey);
    if (inflight) return inflight;

    const job = (async (): Promise<YahooChartSnapshot | null> => {
      try {
        const pathTail = `/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1m&range=${range}`;
        let raw = await fetchJsonWithTimeout(`https://query1.finance.yahoo.com${pathTail}`, 2200);
        if (!raw?.chart?.result?.[0]) {
          raw = await fetchJsonWithTimeout(`https://query2.finance.yahoo.com${pathTail}`, 2200);
        }
        const result = raw?.chart?.result?.[0];
        if (!result) {
          return cached && Date.now() - cached.ts < 60_000 ? cached.data : null;
        }
        const metaPrice = Number(result?.meta?.regularMarketPrice);
        const spot = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : null;
        const tsArr: any[] = result?.timestamp || [];
        const q = result?.indicators?.quote?.[0] || {};
        const opens: any[] = q.open || [];
        const highs: any[] = q.high || [];
        const lows: any[] = q.low || [];
        const closes: any[] = q.close || [];
        const vols: any[] = q.volume || [];
        const candles: Candle[] = [];
        for (let i = 0; i < tsArr.length; i++) {
          const t = Math.trunc(Number(tsArr[i]));
          const o = Number(opens[i]);
          const h = Number(highs[i]);
          const l = Number(lows[i]);
          const c = Number(closes[i]);
          if (!Number.isFinite(t) || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || c <= 0) {
            continue;
          }
          const rawV = Number(vols[i]);
          // Use range proxy volume when feed reports 0 volume (Forex / Treasury Yields / Cash Indices)
          const v = Number.isFinite(rawV) && rawV > 0 ? rawV : Math.max(Math.abs(h - l), c * 0.0001, 1e-6);
          candles.push({ ts: t, open: o, high: h, low: l, close: c, volume: v });
        }
        const snap: YahooChartSnapshot = { spot, candles };
        if (candles.length > 0 || spot !== null) {
          setBoundedMap(YAHOO_CACHE, cacheKey, { ts: Date.now(), data: snap }, 64);
        }
        return snap;
      } finally {
        YAHOO_INFLIGHT.delete(cacheKey);
      }
    })();

    YAHOO_INFLIGHT.set(cacheKey, job);
    return job;
  };

  // Stale-while-revalidate (4s..12s): return warm Yahoo Forex/Index/Commodity snapshot in 0ms while refreshing async
  if (cached && now - cached.ts < 12_000) {
    startRefresh().catch(() => {});
    return {
      spot: cached.data.spot,
      candles: cached.data.candles.map((c) => ({ ...c })),
    };
  }

  return startRefresh();
}

function median(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[mid - 1] + sorted[mid]) / 2;
  return sorted[mid];
}

interface CacheEntry<T> {
  ts: number;
  data: T;
}
const SPOT_CACHE = new Map<string, CacheEntry<[number | null, number]>>();
const SPOT_INFLIGHT = new Map<string, Promise<[number | null, number]>>();
const CANDLE_CACHE = new Map<string, CacheEntry<[string, Candle[]]>>();
const CANDLE_INFLIGHT = new Map<string, Promise<[string, Candle[]]>>();

/** Reclaims stale Yahoo/spot/1m-candle/cooldown cache entries during periodic runtime housekeeping. */
export function pruneMarketAnalyzerCaches(nowMs = Date.now(), aggressive = false): number {
  let pruned = 0;
  for (const [k, v] of YAHOO_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 5 * 60_000) {
      YAHOO_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of SPOT_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 5 * 60_000) {
      SPOT_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of CANDLE_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 10 * 60_000) {
      CANDLE_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, untilMs] of ENDPOINT_HOST_COOLDOWN.entries()) {
    if (untilMs <= nowMs) {
      ENDPOINT_HOST_COOLDOWN.delete(k);
      pruned++;
    }
  }
  for (const [k, untilMs] of ENDPOINT_URL_COOLDOWN.entries()) {
    if (untilMs <= nowMs) {
      ENDPOINT_URL_COOLDOWN.delete(k);
      pruned++;
    }
  }
  if (HYPERLIQUID_MIDS_CACHE && (aggressive || nowMs - HYPERLIQUID_MIDS_CACHE.ts > 60_000)) {
    HYPERLIQUID_MIDS_CACHE = null;
    pruned++;
  }
  return pruned;
}

/**
 * Resolves as soon as `quorum` valid (>0) numbers arrive, or `graceMsAfterFirst` ms after
 * the 1st valid source responds — eliminating tail-latency stalls (300–1400ms) when any
 * single exchange feed lags, while `onAllSettled` updates the cache once all sources finish.
 */
function raceSpotQuorum(
  promises: Array<Promise<number | null>>,
  quorum = 2,
  graceMsAfterFirst = 160,
  onAllSettled?: (allValid: number[]) => void
): Promise<number[]> {
  return new Promise((resolve) => {
    const valid: number[] = [];
    let pending = promises.length;
    let settled = false;
    let graceTimer: NodeJS.Timeout | null = null;

    const finish = (vals: number[]) => {
      if (settled) return;
      settled = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      resolve(vals.slice());
    };

    if (pending === 0) {
      finish([]);
      return;
    }

    for (const p of promises) {
      p.then(
        (v) => {
          if (typeof v === "number" && Number.isFinite(v) && v > 0) {
            valid.push(v);
            if (!settled && valid.length >= quorum) {
              finish(valid);
            } else if (!settled && valid.length === 1 && !graceTimer) {
              graceTimer = setTimeout(() => finish(valid), graceMsAfterFirst);
            }
          }
        },
        () => {}
      ).finally(() => {
        pending--;
        if (pending === 0) {
          if (!settled) finish(valid);
          if (onAllSettled && valid.length > 0) {
            onAllSettled(valid.slice());
          }
        }
      });
    }
  });
}

function cloneCandlesLight(src: Candle[]): Candle[] {
  if (!src.length) return [];
  const copy = src.slice();
  copy[copy.length - 1] = { ...copy[copy.length - 1] };
  return copy;
}

export async function fetchCompositeSpotForSeries(
  seriesTicker: string,
  opts: { forceFresh?: boolean } = {}
): Promise<[number | null, number]> {
  const info = getKalshi15mSeriesInfo(seriesTicker);
  const key = `SERIES::${info.ticker}`;
  const now = Date.now();

  // 0ms Real-Time BRTI WebSocket L1 midpoints (Coinbase Exchange + Kraken v2) — identical constituent methodology to Kalshi BRTI!
  if (info.category === "crypto") {
    const wsSpot = brtiStream.getLiveBrtiSpot(info.ticker, opts.forceFresh ? 3_500 : 5_000);
    if (wsSpot && wsSpot.spot > 0) {
      const wsRes: [number | null, number] = [wsSpot.spot, wsSpot.sources];
      setBoundedMap(SPOT_CACHE, key, { ts: wsSpot.tsMs, data: wsRes }, 64);
      return wsRes;
    }
  }

  const cached = SPOT_CACHE.get(key);
  const maxDirectCacheMs = opts.forceFresh ? 250 : 1200;
  if (cached && now - cached.ts < maxDirectCacheMs) {
    return cached.data;
  }

  const startRefresh = (): Promise<[number | null, number]> => {
    const existing = SPOT_INFLIGHT.get(key);
    if (existing) return existing;

    const job = (async (): Promise<[number | null, number]> => {
      try {
        if (info.category === "crypto") {
          const majorBitstamp = ["BTC", "ETH", "SOL", "XRP"].includes(info.asset);
          const spotTasks: Array<Promise<number | null>> = [];
          if (info.coinbasePair) spotTasks.push(fetchCoinbaseSpot(info.coinbasePair));
          if (info.krakenPair) spotTasks.push(fetchKrakenSpot(info.krakenPair));
          if (majorBitstamp) {
            spotTasks.push(fetchBitstampSpot(info.asset));
            spotTasks.push(fetchGeminiSpot(info.asset));
          }
          // Only include Hyperliquid perpetuals if there are NO genuine USD spot constituents (e.g., HYPE)
          // so perpetual futures basis never pulls BTC/ETH/SOL/XRP off CF Benchmarks BRTI!
          const tasks =
            spotTasks.length > 0
              ? spotTasks
              : info.hyperliquidCoin
              ? [fetchHyperliquidSpot(info.hyperliquidCoin)]
              : [];

          if (tasks.length > 0) {
            const fastValid = await raceSpotQuorum(tasks, Math.min(2, tasks.length), 140, (allValid) => {
              const med = median(allValid);
              const tsNow = Date.now();
              setBoundedMap(SPOT_CACHE, key, { ts: tsNow, data: [med, allValid.length] }, 64);
              brtiStream.recordTick(info.ticker, med, tsNow);
            });
            if (fastValid.length > 0) {
              const med = median(fastValid);
              const tsNow = Date.now();
              const res: [number | null, number] = [med, fastValid.length];
              setBoundedMap(SPOT_CACHE, key, { ts: tsNow, data: res }, 64);
              brtiStream.recordTick(info.ticker, med, tsNow);
              return res;
            }
          }

          // Fallback to Hyperliquid only if all USD spot REST calls failed
          if (spotTasks.length > 0 && info.hyperliquidCoin) {
            const hl = await fetchHyperliquidSpot(info.hyperliquidCoin);
            if (hl && hl > 0) {
              const tsNow = Date.now();
              const res: [number | null, number] = [hl, 1];
              setBoundedMap(SPOT_CACHE, key, { ts: tsNow, data: res }, 64);
              brtiStream.recordTick(info.ticker, hl, tsNow);
              return res;
            }
          }
        }

        if (info.yahooSym) {
          const ySnap = await fetchYahooChart1m(info.yahooSym, "2d");
          const yPx =
            ySnap?.spot && ySnap.spot > 0
              ? ySnap.spot
              : ySnap?.candles?.length
              ? ySnap.candles[ySnap.candles.length - 1].close
              : null;
          if (yPx && yPx > 0) {
            const tsNow = Date.now();
            const res: [number | null, number] = [yPx, 1];
            setBoundedMap(SPOT_CACHE, key, { ts: tsNow, data: res }, 64);
            brtiStream.recordTick(info.ticker, yPx, tsNow);
            return res;
          }
        }

        if (cached && Date.now() - cached.ts < 45_000) return cached.data;
        return [null, 0];
      } finally {
        SPOT_INFLIGHT.delete(key);
      }
    })();

    SPOT_INFLIGHT.set(key, job);
    return job;
  };

  // Stale-while-revalidate (1.2s..6s): return warm spot in 0ms while refreshing asynchronously
  if (!opts.forceFresh && cached && now - cached.ts < 6_000) {
    startRefresh().catch(() => {});
    return cached.data;
  }

  return startRefresh();
}

export async function fetchCompositeUsdSpot(asset: string, krakenPair: string): Promise<[number | null, number]> {
  const cleanAsset = String(asset || "BTC").trim().toUpperCase();
  const matchedSeries = `KX${cleanAsset === "SPX" ? "INX" : cleanAsset === "NDX" ? "NDQ" : cleanAsset === "US10Y" ? "10YRRATE" : cleanAsset === "US30Y" ? "30YRRATE" : cleanAsset === "US5Y" ? "5YRRATE" : cleanAsset}15M`;
  const info = getKalshi15mSeriesInfo(matchedSeries);
  if (info.asset === cleanAsset) {
    return fetchCompositeSpotForSeries(info.ticker);
  }
  const key = `${cleanAsset}::${krakenPair}`.toUpperCase();
  const now = Date.now();
  const cached = SPOT_CACHE.get(key);
  if (cached && now - cached.ts < 2500) {
    return cached.data;
  }
  const existing = SPOT_INFLIGHT.get(key);
  if (existing) return existing;

  const job = (async (): Promise<[number | null, number]> => {
    try {
      const results = await Promise.all([
        fetchCoinbaseSpot(`${cleanAsset}-USD`),
        fetchKrakenSpot(krakenPair),
        fetchBitstampSpot(cleanAsset),
        fetchGeminiSpot(cleanAsset),
      ]);
      const valid = results.filter((p): p is number => typeof p === "number" && p > 0);
      if (!valid.length) {
        if (cached && Date.now() - cached.ts < 45_000) return cached.data;
        return [null, 0];
      }
      const res: [number | null, number] = [median(valid), valid.length];
      setBoundedMap(SPOT_CACHE, key, { ts: Date.now(), data: res }, 64);
      return res;
    } finally {
      SPOT_INFLIGHT.delete(key);
    }
  })();

  SPOT_INFLIGHT.set(key, job);
  return job;
}

/** Resolves immediately with the first non-null candle array from a parallel source race. */
export function raceFirstValidCandles(tasks: Array<Promise<Candle[] | null>>): Promise<Candle[] | null> {
  if (!tasks.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = tasks.length;
    let settled = false;
    for (const p of tasks) {
      p.then(
        (res) => {
          if (!settled && Array.isArray(res) && res.length >= 15) {
            settled = true;
            resolve(res);
          }
        },
        () => {}
      ).finally(() => {
        pending--;
        if (pending === 0 && !settled) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
}

export async function fetchCandles1m(seriesTicker: string, limit = 45): Promise<[string, Candle[]]> {
  const info = getKalshi15mSeriesInfo(seriesTicker);
  const { asset, binanceSym, coinbasePair, krakenPair, hyperliquidCoin, yahooSym } = info;
  const safeLimit = Math.max(20, Math.min(300, Math.trunc(limit)));
  const cacheKey = `${info.ticker}::${safeLimit}`;
  const now = Date.now();
  const cached = CANDLE_CACHE.get(cacheKey);
  if (cached && now - cached.ts < 4_000) {
    return [cached.data[0], cloneCandlesLight(cached.data[1])];
  }

  const startCandleRefresh = (): Promise<[string, Candle[]]> => {
    const existing = CANDLE_INFLIGHT.get(cacheKey);
    if (existing) return existing;

    const job = (async (): Promise<[string, Candle[]]> => {
      let staleCbCandles: Candle[] | null = null;
      try {
        // Race all configured crypto 1m sources in parallel (eliminates 4-6.6s sequential waterfall!)
        const parallelTasks: Array<Promise<Candle[] | null>> = [];

        if (coinbasePair) {
          parallelTasks.push(
            (async (): Promise<Candle[] | null> => {
              const cbRaw = await fetchJsonWithTimeout(
                `https://api.exchange.coinbase.com/products/${encodeURIComponent(coinbasePair)}/candles?granularity=60`,
                1800
              );
              if (!Array.isArray(cbRaw) || cbRaw.length < 20) return null;
              const sorted = cbRaw.slice(0, safeLimit).sort((a: any, b: any) => Number(a[0]) - Number(b[0]));
              const candles: Candle[] = sorted.map((c: any) => ({
                ts: Number(c[0]),
                low: Number(c[1]),
                high: Number(c[2]),
                open: Number(c[3]),
                close: Number(c[4]),
                volume: Math.max(Number(c[5] || 0), 1e-6),
              }));
              const nowSecCb = Math.floor(Date.now() / 1000);
              const latestCbTs = Number(candles[candles.length - 1]?.ts || 0);
              const oldestCbTs = Number(candles[0]?.ts || 0);
              const maxSpanSec = Math.max(2400, candles.length * 95);
              if (
                latestCbTs > 1_000_000_000 &&
                nowSecCb - latestCbTs <= 125 &&
                (candles.length < 15 || latestCbTs - oldestCbTs <= maxSpanSec)
              ) {
                return candles;
              }
              staleCbCandles = candles;
              return null;
            })()
          );
        }

        if (binanceSym) {
          for (const url of BINANCE_ENDPOINTS) {
            const fullUrl = `${url}?symbol=${encodeURIComponent(binanceSym)}&interval=1m&limit=${safeLimit}`;
            if (isMarketEndpointInCooldown(fullUrl)) continue;
            parallelTasks.push(
              (async (): Promise<Candle[] | null> => {
                const bRaw = await fetchJsonWithTimeout(fullUrl, 1800);
                if (!Array.isArray(bRaw) || bRaw.length < 20) return null;
                return bRaw.map((c: any) => ({
                  ts: Math.trunc(Number(c[0]) / 1000),
                  open: Number(c[1]),
                  high: Number(c[2]),
                  low: Number(c[3]),
                  close: Number(c[4]),
                  volume: Math.max(Number(c[5] || 0), 1e-6),
                }));
              })()
            );
          }
        }

        if (hyperliquidCoin) {
          parallelTasks.push(
            fetchHyperliquidCandles1m(hyperliquidCoin, safeLimit).then((c) => (c && c.length >= 20 ? c : null))
          );
        }

        if (krakenPair) {
          parallelTasks.push(
            fetchKrakenCandles1m(krakenPair, safeLimit).then((c) => (c && c.length >= 20 ? c : null))
          );
        }

        if (parallelTasks.length > 0) {
          const fastest = await raceFirstValidCandles(parallelTasks);
          if (fastest && fastest.length >= 20) {
            setBoundedMap(CANDLE_CACHE, cacheKey, { ts: Date.now(), data: [asset, fastest] }, 75);
            return [asset, fastest];
          }
        }

        if (yahooSym) {
          const yRange = safeLimit > 180 ? "5d" : "2d";
          const ySnap = await fetchYahooChart1m(yahooSym, yRange);
          if (ySnap && ySnap.candles.length >= 15) {
            const candles = ySnap.candles.slice(-safeLimit);
            setBoundedMap(CANDLE_CACHE, cacheKey, { ts: Date.now(), data: [asset, candles] }, 75);
            return [asset, candles];
          }
        }

        if (staleCbCandles && staleCbCandles.length >= 20) {
          setBoundedMap(CANDLE_CACHE, cacheKey, { ts: Date.now(), data: [asset, staleCbCandles] }, 75);
          return [asset, staleCbCandles];
        }

        if (cached && Date.now() - cached.ts < 60_000) {
          return cached.data;
        }

        throw new Error(`No se pudieron obtener velas 1m para ${asset} (${info.ticker}).`);
      } finally {
        CANDLE_INFLIGHT.delete(cacheKey);
      }
    })();

    CANDLE_INFLIGHT.set(cacheKey, job);
    return job;
  };

  // Stale-while-revalidate (8s..28s): return 1m history in 0ms (live spot splices current bar!) while refreshing in background
  if (cached && now - cached.ts < 28_000) {
    startCandleRefresh().catch(() => {});
    return [cached.data[0], cloneCandlesLight(cached.data[1])];
  }

  const [a, list] = await startCandleRefresh();
  return [a, cloneCandlesLight(list)];
}

export function emaSeries(values: number[], period: number): number[] {
  if (!values.length) return [];
  const k = 2.0 / (period + 1);
  const out: number[] = [values[0]];
  let val = values[0];
  for (let i = 1; i < values.length; i++) {
    val = values[i] * k + val * (1 - k);
    out.push(val);
  }
  return out;
}

export function ema(values: number[], period: number): number {
  if (!values.length) return 0;
  const arr = emaSeries(values, period);
  return arr[arr.length - 1];
}

export function rsiSeries(closes: number[], period = 14): number[] {
  if (!closes.length) return [];
  const out: number[] = new Array(closes.length).fill(50);
  if (closes.length < period + 1) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = Math.max(diff, 0);
    const l = Math.max(-diff, 0);
    if (i <= period) {
      avgGain += g;
      avgLoss += l;
      if (i === period) {
        avgGain /= period;
        avgLoss /= period;
        out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
      }
    } else {
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

export function rsiCalc(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  const arr = rsiSeries(closes, period);
  return arr[arr.length - 1];
}

export function atrPctCalc(candles: Candle[], period = 14): number {
  if (candles.length < period + 1) return 0;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const slice = trs.slice(-period);
  const atr = slice.reduce((a, b) => a + b, 0) / period;
  const price = candles[candles.length - 1].close;
  return price > 0 ? (atr / price) * 100 : 0;
}

export function bollingerCalc(closes: number[], period = 20, mult = 2.0): [number, number, number, number] {
  const window = closes.length >= period ? closes.slice(-period) : closes;
  const mid = window.reduce((a, b) => a + b, 0) / window.length;
  const variance = window.reduce((a, x) => a + (x - mid) ** 2, 0) / window.length;
  const std = Math.sqrt(variance);
  const upper = mid + mult * std;
  const lower = mid - mult * std;
  const pos = upper === lower ? 50 : ((closes[closes.length - 1] - lower) / (upper - lower)) * 100;
  return [lower, mid, upper, pos];
}

export function vwapSeries(candles: Candle[], windowSize = 20): number[] {
  const out: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - windowSize + 1);
    let pvSum = 0;
    let vSum = 0;
    for (let j = start; j <= i; j++) {
      const c = candles[j];
      const tp = (c.high + c.low + c.close) / 3;
      pvSum += tp * c.volume;
      vSum += c.volume;
    }
    out.push(vSum > 0 ? pvSum / vSum : candles[i].close);
  }
  return out;
}

export function vwapAndVolume(candles: Candle[], windowSize = 20): [number, number] {
  const recent = candles.length >= windowSize ? candles.slice(-windowSize) : candles;
  let pvSum = 0;
  let vSum = 0;
  for (const c of recent) {
    const tp = (c.high + c.low + c.close) / 3;
    pvSum += tp * c.volume;
    vSum += c.volume;
  }
  const vwap = vSum > 0 ? pvSum / vSum : recent[recent.length - 1].close;
  const prevVols = recent.slice(0, -1).map((c) => c.volume);
  const avgVol = prevVols.length ? prevVols.reduce((a, b) => a + b, 0) / prevVols.length : 1;
  const curVol = recent[recent.length - 1].volume;
  const volRatio = avgVol > 0 ? curVol / avgVol : 1;
  return [vwap, volRatio];
}

export function binaryFairProbYes(
  price: number,
  targetPrice: number | null,
  closes: number[],
  minutesLeft: number,
  yesIsAbove = true
): number {
  return calcProbGbmClassic(price, targetPrice, closes, minutesLeft, yesIsAbove);
}

export function kalshiTakerFeeCents(priceCents: number | null): number {
  if (!priceCents || priceCents <= 0 || priceCents >= 100) return 0;
  const p = priceCents / 100;
  return Number((7 * p * (1 - p)).toFixed(2));
}

export function kalshiMakerFeeCents(priceCents: number | null): number {
  if (!priceCents || priceCents <= 0 || priceCents >= 100) return 0;
  const p = priceCents / 100;
  return Number((1.75 * p * (1 - p)).toFixed(2));
}

/**
 * Exact Kalshi quadratic fee rounded UP to the next whole cent per order/fill:
 * `ceil(rate * contracts * P * (1 - P) * 100) / 100`.
 */
export function kalshiOrderFeeUsd(priceCents: number | null, contracts: number, isMaker = false): number {
  const n = Math.max(0, Math.trunc(contracts));
  if (priceCents === null || priceCents <= 0 || priceCents >= 100 || n <= 0) return 0;
  const p = Math.max(1, Math.min(99, priceCents)) / 100;
  const rate = isMaker ? 0.0175 : 0.07;
  const rawCents = rate * n * p * (1 - p) * 100;
  const ceilCents = Math.ceil(rawCents - 1e-9);
  return Number((ceilCents / 100).toFixed(2));
}

export function kalshiEffectiveFeePerContractCents(
  priceCents: number | null,
  contracts = 1,
  isMaker = false
): number {
  const n = Math.max(1, Math.trunc(contracts));
  return Number(((kalshiOrderFeeUsd(priceCents, n, isMaker) * 100) / n).toFixed(2));
}

export function computeKellyContracts(
  fairProb: number,
  priceCents: number,
  balanceUsd: number,
  kellyFraction: number,
  baseContracts: number,
  maxDailySpendUsd: number,
  remainingDailyUsd: number
): number {
  if (priceCents <= 1 || priceCents >= 99) return 0;
  const c = Math.min(0.99, (priceCents + kalshiTakerFeeCents(priceCents)) / 100);
  const p = Math.max(0.01, Math.min(0.99, fairProb));
  if (p <= c) return 0;

  const fullKelly = (p - c) / (1 - c);
  const frac = Math.max(0.05, Math.min(0.5, Number(kellyFraction || 0.25)));
  const betFraction = Math.min(fullKelly * frac, 0.12);

  const usableBankroll = balanceUsd && balanceUsd > 0 ? balanceUsd : maxDailySpendUsd;
  const targetUsd = Math.min(usableBankroll * betFraction, remainingDailyUsd);
  let contracts = Math.floor(targetUsd / c);
  if (contracts < 1) {
    // Only round up to 1 minimum contract when Kelly allocation covers >=45% of 1 contract and edge >= 1.5c
    contracts = remainingDailyUsd >= c && targetUsd >= c * 0.45 && p >= c + 0.015 ? 1 : 0;
  }
  return Math.min(contracts, Math.max(baseContracts, 1));
}

export function phaseTpSl(cfg: Partial<BotConfig>, minutesLeft: number): [number, number, string] {
  const baseTp = Math.max(0, Math.trunc(Number(cfg.tp_cents || 0)));
  const baseSl = Math.max(0, Math.trunc(Number(cfg.sl_cents || 0)));
  const mLeft = Number(minutesLeft || 0);
  if (mLeft <= 2.5) {
    return [baseTp > 0 ? Math.min(baseTp, 9) : 0, baseSl > 0 ? Math.min(baseSl, 9) : 0, "FINAL (<=2.5m)"];
  }
  if (mLeft > 13.8) {
    return [baseTp > 0 ? Math.min(baseTp, 12) : 0, baseSl > 0 ? Math.min(baseSl, 10) : 0, "APERTURA (>13.8m)"];
  }
  return [baseTp > 0 ? baseTp : 0, baseSl > 0 ? baseSl : 0, "ACTIVA (2.5m-13.8m)"];
}

export interface EarlyOpeningGuardParams {
  side: "yes" | "no";
  minutesLeft: number;
  spreadCents: number;
  maxSpreadCents: number;
  price: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  atrPct: number;
  atrScale?: number;
  ema5: number;
  ema15: number;
  prevCandleClose?: number | null;
  macroBias: "yes" | "no" | "wait";
}

/**
 * Calibrated Early-Opening Filter (`12.5m < minutesLeft <= 13.8m`, i.e., after the 1st 1m candle + 12s):
 * Allows capturing early 52c–65c momentum breakouts BEFORE they reach 80c–88c at 12.5m,
 * while strictly blocking 1st-minute opening traps (wide spreads, 50/50 Strike coin flips, or fading Macro 60m).
 */
export function evaluateEarlyOpeningGuard(p: EarlyOpeningGuardParams): { allowed: boolean; reason?: string } {
  if (p.minutesLeft <= 12.5) {
    return { allowed: true };
  }
  if (p.minutesLeft > 13.85) {
    return {
      allowed: false,
      reason: `Filtro apertura limpia (${p.minutesLeft.toFixed(1)}m > 13.8m): esperando cierre de la 1.ª vela de 1m y asentamiento del libro.`,
    };
  }
  const tightCap = Math.min(Math.max(2, p.maxSpreadCents), 4);
  if (p.spreadCents > tightCap) {
    return {
      allowed: false,
      reason: `Filtro apertura limpia (${p.minutesLeft.toFixed(1)}m): spread inicial aún ancho (${p.spreadCents}¢ > ${tightCap}¢).`,
    };
  }
  if (!p.targetPrice || p.targetPrice <= 0 || p.price <= 0 || p.yesIsAbove === null) {
    return {
      allowed: false,
      reason: `Filtro apertura limpia (${p.minutesLeft.toFixed(1)}m): Strike aún no verificable.`,
    };
  }
  const aboveTarget = p.price > p.targetPrice;
  const yesWinning = p.yesIsAbove ? aboveTarget : !aboveTarget;
  const onWinningSide = p.side === "yes" ? yesWinning : !yesWinning;
  if (!onWinningSide) {
    return {
      allowed: false,
      reason: `Filtro apertura temprana (${p.minutesLeft.toFixed(1)}m): evitando entrar contra la ruptura inicial del Strike.`,
    };
  }

  const scale = Math.max(0.2, Number(p.atrScale ?? 1.0));
  const effAtrPct = Math.max(p.atrPct, 0.025 * scale);
  const atrUsd = (effAtrPct / 100) * p.price;
  const cushionAtr = atrUsd > 0 ? Math.abs(p.price - p.targetPrice) / atrUsd : 0;
  if (cushionAtr < 0.30) {
    return {
      allowed: false,
      reason: `Filtro apertura temprana (${p.minutesLeft.toFixed(1)}m): Spot aún pegado al Strike (${cushionAtr.toFixed(2)}x < 0.30x ATR · zona 50/50).`,
    };
  }

  if ((p.macroBias === "yes" || p.macroBias === "no") && p.macroBias !== p.side) {
    return {
      allowed: false,
      reason: `Filtro apertura temprana (${p.minutesLeft.toFixed(1)}m): evitando operar ${p.side.toUpperCase()} contra el sesgo Macro 60m (${p.macroBias.toUpperCase()}).`,
    };
  }

  const prevBarConfirmed =
    p.prevCandleClose != null && p.prevCandleClose > 0
      ? (p.yesIsAbove ? p.prevCandleClose > p.targetPrice : p.prevCandleClose < p.targetPrice) === (p.side === "yes")
      : false;
  const emaAligned = p.side === "yes" ? p.ema5 >= p.ema15 : p.ema5 <= p.ema15;
  if (!prevBarConfirmed && !emaAligned) {
    return {
      allowed: false,
      reason: `Filtro apertura temprana (${p.minutesLeft.toFixed(1)}m): esperando que 1.ª vela / EMA5 confirme dirección ${p.side.toUpperCase()}.`,
    };
  }

  return { allowed: true };
}

export function preRoundContext(candles: Candle[], closes: number[], atrScale = 1.0) {
  const price = closes[closes.length - 1];
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const [vwap60] = vwapAndVolume(candles, Math.min(60, candles.length));
  const c30 = closes.length >= 31 ? closes[closes.length - 31] : closes[0];
  const chg30m = c30 ? ((price - c30) / c30) * 100 : 0;

  const scale = Math.max(0.2, Math.min(1.5, Number(atrScale) || 1.0));
  const strongChg30 = 0.08 * scale;
  const confirmChg30 = 0.02 * scale;

  let bullPts = 0;
  let bearPts = 0;
  if (ema20 > ema50) bullPts += 35;
  else if (ema20 < ema50) bearPts += 35;

  if (price > vwap60) bullPts += 35;
  else if (price < vwap60) bearPts += 35;

  if (chg30m >= strongChg30) bullPts += 30;
  else if (chg30m <= -strongChg30) bearPts += 30;

  let bias: "yes" | "no" | "wait" = "wait";
  let label = "INDECISO";
  let score = Math.max(bullPts, bearPts);
  // Require 30m return to not contradict the 60m bias (scaled by atrScale so Forex/calm hours aren't stuck INDECISO all day)
  if (bullPts >= 70 && chg30m >= confirmChg30) {
    bias = "yes";
    label = "ALCISTA";
    score = bullPts;
  } else if (bearPts >= 70 && chg30m <= -confirmChg30) {
    bias = "no";
    label = "BAJISTA";
    score = bearPts;
  }

  return { bias, label, score, vwap_60: vwap60, chg_30m: chg30m };
}

function roundTo(val: number, dec: number): number {
  const f = Math.pow(10, dec);
  return Math.round(val * f) / f;
}

/**
 * Single source of truth identifying asset categories whose external 1m feeds
 * carry front-month futures contango or interbank mid-quote basis vs Kalshi's settlement index.
 */
export function isBasisProneCategory(category: string): boolean {
  return category === "commodities" || category === "indices" || category === "rates" || category === "forex";
}

/**
 * Single source of truth uniting Sec. 3 `min_edge_cents` and Sec. 1 `edge_min_maker_cents` / `edge_min_taker_cents`.
 * Strictly takes the stricter threshold (`max(min_edge_cents, roleFloor)`) so neither Maker nor Taker
 * ever silently loosens below the global floor (e.g. +10¢ in `smart_15m_automaton`) or the per-role floor (7¢/8¢).
 */
export function resolveUnifiedMinEdgeCents(
  cfg: Partial<BotConfig> | null | undefined,
  opts?: { isMaker?: boolean }
): number {
  const globalMin = Math.max(0, Number(cfg?.min_edge_cents ?? 5));
  const rawRole = opts?.isMaker ? cfg?.edge_min_maker_cents : cfg?.edge_min_taker_cents;
  const roleMin =
    rawRole !== undefined && rawRole !== null && Number.isFinite(Number(rawRole))
      ? Math.max(0, Number(rawRole))
      : globalMin;
  return Math.max(globalMin, roleMin);
}

/**
 * Scale-aware market regime classifier shared across live bot analysis and AI/Copilot endpoints.
 */
export function resolveEffectiveMinAtrPct(params: {
  seriesTicker: string;
  configuredMinAtrPct: number;
  atrScale: number;
  spreadCents: number;
}): number {
  const scale = Math.max(0.05, Number(params.atrScale || 1.0));
  const configured = Math.max(0, Number(params.configuredMinAtrPct ?? 0.04));
  const base = configured * scale;
  const sUp = String(params.seriesTicker || "").trim().toUpperCase();
  // On ultra-deep 24/7 benchmarks (BTC & ETH) with normal spread <=4¢, relax the dead-market ATR floor
  // ONLY when user is using default/low threshold (<= 0.045%). Explicit stricter values (> 0.045%) are honored literally.
  if (
    configured <= 0.045 &&
    (sUp === "KXBTC15M" || sUp === "KXETH15M") &&
    params.spreadCents >= 0 &&
    params.spreadCents <= 4
  ) {
    const quietFloor = sUp === "KXBTC15M" ? 0.022 : 0.025;
    return Math.min(base, quietFloor);
  }
  return base;
}

export function classifyMarketRegime(params: {
  ema5: number;
  ema15: number;
  chg15mPct: number;
  atrPct: number;
  minAtrPct: number;
  atrScale?: number;
}): string {
  const scale = Math.max(0.05, Number(params.atrScale || 1.0));
  const emaGapPct = params.ema15 > 0 ? ((params.ema5 - params.ema15) / params.ema15) * 100 : 0;
  if (Math.abs(emaGapPct) >= 0.08 * scale || Math.abs(params.chg15mPct) >= 0.35 * scale) {
    return emaGapPct > 0 ? "TENDENCIA ALCISTA" : "TENDENCIA BAJISTA";
  }
  if (params.atrPct < params.minAtrPct * scale) {
    return "MERCADO MUERTO";
  }
  return "RANGO LATERAL";
}

export async function analyzeMarket(params: {
  series_ticker: string;
  ticker?: string;
  cfg: BotConfig;
  target_price: number | null;
  yes_is_above: boolean | null;
  minutes_left: number;
  yes_ask: number | null;
  no_ask: number | null;
  yes_bid: number | null;
  no_bid: number | null;
  balance_usd: number | null;
  remaining_daily_usd: number;
  open_position?: { side: string; entry_cents: number; contracts: number } | null;
  ob_summary?: OrderbookLevelsLike | null;
  skip_ai?: boolean;
  allow_stage1_decision_without_ai?: boolean;
  ml_model?: LocalMlModelArtifact | null;
  ml_enabled?: boolean;
  candles_override?: Candle[] | null;
  spot_override?: number | null;
  spot_sources_override?: number | null;
  close_time?: string | null;
  synced_now_ms?: number | null;
  ticks_1s_override?: LiveTick1s[] | null;
}) {
  const {
    series_ticker,
    ticker = "",
    cfg,
    target_price,
    yes_is_above,
    minutes_left,
    yes_ask,
    no_ask,
    yes_bid,
    no_bid,
    balance_usd,
    remaining_daily_usd,
    open_position = null,
    ob_summary = null,
    skip_ai = false,
    allow_stage1_decision_without_ai = false,
    ml_model,
    ml_enabled,
    candles_override = null,
    spot_override = null,
    spot_sources_override = null,
    close_time = null,
    synced_now_ms = null,
    ticks_1s_override = null,
  } = params;

  const seriesInfo = getKalshi15mSeriesInfo(series_ticker);
  const asset = seriesInfo.asset;
  const [[, candles], [compositePrice, sourcesCount]] = await Promise.all([
    candles_override && candles_override.length > 0
      ? Promise.resolve<[string, Candle[]]>(["override", candles_override.map((c) => ({ ...c }))])
      : fetchCandles1m(seriesInfo.ticker, 60),
    spot_override && spot_override > 0
      ? Promise.resolve<[number | null, number]>([
          spot_override,
          spot_sources_override != null ? Math.max(0, Math.trunc(spot_sources_override)) : 2,
        ])
      : fetchCompositeSpotForSeries(seriesInfo.ticker),
  ]);

  if (compositePrice && compositePrice > 0 && candles.length > 0) {
    const last = candles[candles.length - 1];
    last.close = compositePrice;
    last.high = Math.max(last.high, compositePrice);
    last.low = Math.min(last.low, compositePrice);
  }

  const isSyntheticOverride = Boolean(candles_override && candles_override.length > 0);
  const lastBarTs = candles.length > 0 ? Number(candles[candles.length - 1]?.ts || 0) : 0;
  const candleLagSec =
    !isSyntheticOverride && lastBarTs > 1_000_000_000
      ? Math.max(0, Math.floor(Date.now() / 1000) - lastBarTs)
      : 0;
  const hasDelayedExchangeBars = !isSyntheticOverride && candleLagSec > 125;
  const hasFreshSpot = Boolean(compositePrice && compositePrice > 0 && sourcesCount > 0);
  const dataIntegrityBlocked = !isSyntheticOverride && !hasFreshSpot && candleLagSec > 90;

  const closes = candles.map((c) => c.close);
  const rawPrice = hasFreshSpot ? compositePrice! : closes[closes.length - 1];

  const ema5 = ema(closes.slice(-20), 5);
  const ema15 = ema(closes.slice(-30), 15);
  const rsi = rsiCalc(closes, 14);
  const atrPct = atrPctCalc(candles, 14);
  const [, , , bbPos] = bollingerCalc(closes, 20, 2.0);
  const [vwap, volRatio] = vwapAndVolume(candles, 20);

  // Layer 1: Authoritative Kalshi Reference Snapshot (BRTI 1s + Target + 15m Phase + Anti-Chop)
  const kalshiRef: KalshiReferenceSnapshot = buildKalshiReferenceSnapshot({
    series: seriesInfo.ticker,
    ticker: ticker || null,
    syncedNowMs: synced_now_ms != null && Number.isFinite(synced_now_ms) ? synced_now_ms : Date.now(),
    closeTimeIso: close_time,
    minutesLeftFallback: minutes_left,
    targetPrice: target_price,
    yesIsAbove: yes_is_above,
    fallbackSpotPrice: hasFreshSpot ? compositePrice : rawPrice,
    fallbackSpotSource: hasFreshSpot ? "brti_rest" : isSyntheticOverride ? "synthetic_override" : "exchange_1m_close",
    fallbackSpotSourcesCount: sourcesCount,
    fallbackSpotAgeMs: hasFreshSpot || isSyntheticOverride ? 0 : candleLagSec * 1000,
    isSyntheticOverride,
    ticksOverride: ticks_1s_override,
    atrPct,
    book: { yesBid: yes_bid, yesAsk: yes_ask, noBid: no_bid, noAsk: no_ask },
  });

  const price = kalshiRef.ref_price != null && kalshiRef.ref_price > 0 ? kalshiRef.ref_price : rawPrice;
  const effMinutesLeft = kalshiRef.close_time_authoritative ? kalshiRef.minutes_left : minutes_left;

  const c3 = closes.length >= 4 ? closes[closes.length - 4] : closes[0];
  const c15 = closes.length >= 16 ? closes[closes.length - 16] : closes[0];
  const chg3m = c3 ? ((price - c3) / c3) * 100 : 0;
  const chg15m = c15 ? ((price - c15) / c15) * 100 : 0;
  const chicagoDay = getMlChicagoCalendar(Date.now()).day_key;
  const chicagoDayCandles = candles.filter(
    (c) => c.ts > 1_000_000_000 && getMlChicagoCalendar(c.ts * 1000).day_key === chicagoDay
  );
  const dayMeanClose = chicagoDayCandles.length
    ? chicagoDayCandles.reduce((sum, candle) => sum + candle.close, 0) / chicagoDayCandles.length
    : 0;
  const dayVolatilityPct =
    chicagoDayCandles.length >= 2 && dayMeanClose > 0
      ? ((Math.max(...chicagoDayCandles.map((c) => c.high)) - Math.min(...chicagoDayCandles.map((c) => c.low))) /
          dayMeanClose) *
        100
      : null;

  const isBasisProneFeed = isBasisProneCategory(seriesInfo.category);

  const spreadYes = yes_ask !== null && yes_bid !== null ? Math.max(0, yes_ask - yes_bid) : 0;
  const spreadNo = no_ask !== null && no_bid !== null ? Math.max(0, no_ask - no_bid) : 0;
  const spreadCents = yes_bid !== null && no_bid !== null ? Math.max(0, spreadYes, spreadNo) : 0;

  const atrScale = seriesInfo.atrScale || 1.0;
  const orderbookFlow: OrderbookFlowMetrics = computeOrderbookImbalance({
    ticker: ticker || seriesInfo.ticker,
    yesLevels: ob_summary?.yes_levels ?? null,
    noLevels: ob_summary?.no_levels ?? null,
    yesBid: yes_bid,
    noBid: no_bid,
  });

  const probModels = computeAllProbModels({
    price,
    targetPrice: target_price,
    candles,
    minutesLeft: minutes_left,
    yesIsAbove: yes_is_above !== false,
    ema5,
    ema15,
    vwap,
    rsi,
    atrPct,
    bbPos,
    chg3mPct: chg3m,
    chg15mPct: chg15m,
    yesAsk: yes_ask,
    yesBid: yes_bid,
    noAsk: no_ask,
    noBid: no_bid,
    activeModel: cfg.prob_model || "ensemble",
    basisProneFeed: isBasisProneFeed,
    obiImbalance: orderbookFlow.obi,
  });

  const ctx60m = preRoundContext(candles, closes, atrScale);
  const mlFeatures = extractMlFeatureVector({
    price,
    targetPrice: target_price,
    yesIsAbove: yes_is_above,
    minutesLeft: minutes_left,
    yesAsk: yes_ask,
    yesBid: yes_bid,
    noAsk: no_ask,
    noBid: no_bid,
    spreadCents,
    obiImbalance: orderbookFlow.obi,
    rsi,
    ema5,
    ema15,
    vwap,
    atrPct,
    bbPos,
    chg3mPct: chg3m,
    chg15mPct: chg15m,
    macro60mScore: ctx60m.score,
  });

  const activeMlModel = ml_model !== undefined ? ml_model : getGlobalMlModel();
  const isMlUserEnabled =
    ml_enabled !== undefined ? Boolean(ml_enabled) : Number(cfg.ml_model_enabled ?? 0) === 1;
  const rawStrategyMode = cfg.strategy_mode || "pro_context";
  const mlRawProbYes =
    activeMlModel && target_price && target_price > 0 && yes_is_above !== null
      ? predictLocalMlProbYes(activeMlModel, mlFeatures)
      : null;
  const mlConsensus = blendLocalMlIntoConsensus({
    baseFairProbYes: yes_is_above !== null ? probModels.fair_prob_yes : 0.5,
    baseEnsemble: probModels.ensemble,
    mlProbYes: mlRawProbYes,
    mlEnabled: isMlUserEnabled && Boolean(activeMlModel),
    blendWeight: activeMlModel?.blend_weight ?? 0.2,
    model: activeMlModel,
    minutesLeft: minutes_left,
    skipBlend:
      rawStrategyMode === "endgame_safe" ||
      rawStrategyMode === "manual" ||
      rawStrategyMode === "copilot_manual",
  });
  if (mlRawProbYes !== null) {
    probModels.ml_local = mlRawProbYes;
    probModels.ml_blend_active = mlConsensus.blendApplied;
    probModels.ml_blend_weight = mlConsensus.blendWeight;
    if (mlConsensus.blendApplied) {
      probModels.ensemble = mlConsensus.blendedEnsemble;
      probModels.fair_prob_yes = mlConsensus.blendedFairProbYes;
    }
  }

  const fairProbYes = yes_is_above !== null ? probModels.fair_prob_yes : 0.5;
  const fairYesCents = roundTo(fairProbYes * 100, 1);
  const fairNoCents = roundTo((1 - fairProbYes) * 100, 1);

  const useMakerEdge = Boolean(Number(cfg.maker_entry || 0));
  const smartMakerEnabled = Number(cfg.smart_maker_first_enabled ?? 1) !== 0;
  const effYesPx =
    useMakerEdge && yes_ask && yes_bid != null && yes_bid >= 1 && spreadYes >= 1
      ? spreadYes >= 2
        ? Math.min(yes_ask - 1, yes_bid + 1)
        : yes_bid
      : yes_ask;
  const effNoPx =
    useMakerEdge && no_ask && no_bid != null && no_bid >= 1 && spreadNo >= 1
      ? spreadNo >= 2
        ? Math.min(no_ask - 1, no_bid + 1)
        : no_bid
      : no_ask;
  const feeYes = effYesPx
    ? useMakerEdge && yes_ask != null && effYesPx < yes_ask
      ? kalshiMakerFeeCents(effYesPx)
      : kalshiTakerFeeCents(effYesPx)
    : 0;
  const feeNo = effNoPx
    ? useMakerEdge && no_ask != null && effNoPx < no_ask
      ? kalshiMakerFeeCents(effNoPx)
      : kalshiTakerFeeCents(effNoPx)
    : 0;
  const smCreditYes = computeSmartMakerEdgeCreditCents({
    enabled: smartMakerEnabled,
    legacyMakerEntry: useMakerEdge,
    isEndgame: cfg.strategy_mode === "endgame_safe",
    askCents: yes_ask,
    bidCents: yes_bid,
    minutesLeft: minutes_left,
  });
  const smCreditNo = computeSmartMakerEdgeCreditCents({
    enabled: smartMakerEnabled,
    legacyMakerEntry: useMakerEdge,
    isEndgame: cfg.strategy_mode === "endgame_safe",
    askCents: no_ask,
    bidCents: no_bid,
    minutesLeft: minutes_left,
  });
  const edgeYes = effYesPx ? roundTo(fairYesCents - effYesPx - feeYes + smCreditYes, 1) : 0;
  const edgeNo = effNoPx ? roundTo(fairNoCents - effNoPx - feeNo + smCreditNo, 1) : 0;

  const baseMinAtr = Number(cfg.min_atr_pct ?? 0.04);
  const effMinAtr = resolveEffectiveMinAtrPct({
    seriesTicker: seriesInfo.ticker,
    configuredMinAtrPct: baseMinAtr,
    atrScale,
    spreadCents,
  });
  const rawMaxAtr = Number(cfg.max_atr_pct ?? 0.35);
  const effMaxAtr = rawMaxAtr > 0 ? rawMaxAtr * Math.max(atrScale, 0.5) : 0;

  const regime = classifyMarketRegime({
    ema5,
    ema15,
    chg15mPct: chg15m,
    atrPct,
    minAtrPct: effMinAtr / Math.max(0.05, atrScale),
    atrScale,
  });

  const [phTp, phSl, phLbl] = phaseTpSl(cfg, minutes_left);
  const pDecSeries = seriesInfo.priceDecimals ?? (price < 10 ? 4 : 2);

  if (!target_price) {
    return {
      asset,
      price: roundTo(price, pDecSeries),
      ema5: roundTo(ema5, pDecSeries),
      ema15: roundTo(ema15, pDecSeries),
      rsi: roundTo(rsi, 1),
      chg_3m_pct: roundTo(chg3m, 2),
      chg_15m_pct: roundTo(chg15m, 2),
      decision: "wait" as "yes" | "no" | "wait",
      target_price: null,
      reason: "Sin precio objetivo (strike) en el mercado: no se puede calcular ventaja sin target.",
      minutes_left: roundTo(Math.max(0, Number(minutes_left || 0)), 2),
      yes_ask,
      no_ask,
      yes_bid,
      no_bid,
      fair_yes_cents: 50.0,
      fair_no_cents: 50.0,
      edge_yes_cents: 0.0,
      edge_no_cents: 0.0,
      atr_pct: roundTo(atrPct, 3),
      bb_pos: roundTo(bbPos, 1),
      vwap: roundTo(vwap, pDecSeries),
      vol_ratio: roundTo(volRatio, 2),
      regime,
      confluence_score: 0,
      spread_cents: spreadCents,
      spot_sources_count: sourcesCount,
      kelly_contracts: 0,
      macro_60m_label: "INDECISO",
      macro_60m_score: 0,
      phase_tp_cents: phTp,
      phase_sl_cents: phSl,
      phase_label: phLbl,
      prob_models: probModels,
      ml_features: mlFeatures,
      ml_local_prob_yes: mlRawProbYes,
      ml_model_active: mlConsensus.blendApplied,
      ml_filter_blocked: false,
      ml_filter_reason: null as string | null,
      ai_prediction: null as AiPrediction | null,
      candles_tail: candles.slice(-30),
    };
  }

  const strategy = rawStrategyMode;
  const rsiOb = Number(cfg.rsi_overbought ?? 72);
  const rsiOs = Number(cfg.rsi_oversold ?? 28);
  const minEdge = resolveUnifiedMinEdgeCents(cfg, { isMaker: useMakerEdge });
  const maxSpread = Math.trunc(Number(cfg.max_spread_cents ?? 6));
  const minAtr = effMinAtr;
  const maxAtr = effMaxAtr;

  const aboveStrike = kalshiRef.raw_diff_usd != null ? kalshiRef.raw_diff_usd >= 0 : price >= target_price;
  const yesWinningStrike =
    kalshiRef.leading_side !== null
      ? kalshiRef.leading_side === "yes"
      : yes_is_above === false
        ? !aboveStrike
        : aboveStrike;
  const strikeDistPct =
    kalshiRef.abs_dist_pct != null
      ? kalshiRef.abs_dist_pct
      : target_price > 0
        ? Math.abs(((price - target_price) / target_price) * 100)
        : 0;
  const strikeDistAtr =
    kalshiRef.abs_dist_atr != null
      ? kalshiRef.abs_dist_atr
      : atrPct > 0
        ? strikeDistPct / atrPct
        : 99;
  const isKnifeEdgeMidLate =
    minutes_left < 6.0 &&
    strikeDistAtr < 0.20 &&
    !(rsi <= rsiOs || rsi >= rsiOb || bbPos <= 12 || bbPos >= 88);
  const liveConfluence = computeConfluenceScore({
    edgeYes,
    edgeNo,
    minEdge,
    spreadYes,
    spreadNo,
    maxSpread,
    price,
    vwap,
    ema5,
    ema15,
    rsi,
    rsiOb,
    rsiOs,
    bbPos,
    chg3m,
    atrPct,
    minAtr,
    maxAtr,
    volRatio,
    macroBias: ctx60m.bias,
    yesWinningStrike,
  });

  let decision: "yes" | "no" | "wait" = "wait";
  let reason = "";
  let confluenceScore = liveConfluence;
  let chosenProb = 0.5;
  let chosenAsk: number | null = null;
  let aiPrediction: AiPrediction | null = null;
  let isEndgameHarvest = false;
  let isPreEndgameDiscount = false;
  let endgameCushionAtr = 0;

  // Pre-compute Endgame Block Harvest opportunity (4 Golden Rules: ~1:30 window, >=2.5x ATR, 89..94c, Elite Non-Contango Liquid Series)
  const prevBarClose = candles.length >= 2 ? candles[candles.length - 2]?.close ?? null : null;
  const endgameEval = evaluateEndgameBlockHarvest({
    seriesTicker: seriesInfo.ticker,
    price,
    targetPrice: target_price,
    yesIsAbove: yes_is_above,
    minutesLeft: minutes_left,
    atrPct,
    atrScale,
    chg3mPct: chg3m,
    yesAsk: yes_ask,
    noAsk: no_ask,
    spreadYes,
    spreadNo,
    maxSpread,
    fairProbYes,
    isBasisProneFeed,
    hasDelayedBars: hasDelayedExchangeBars,
    spotSourcesCount: sourcesCount,
    strictGoldenRules: true,
    prevCandleClose: prevBarClose,
    minMinutesLeft: strategy === "endgame_safe" ? Math.max(0.5, Number(cfg.min_minutes_left ?? 0.65)) : 0.65,
    maxMinutesLeft: strategy === "endgame_safe" ? Math.min(2.2, Math.max(0.95, Number(cfg.max_minutes_left ?? 1.92))) : 1.92,
    minPriceCents: strategy === "endgame_safe" ? Math.max(89, Math.trunc(Number(cfg.min_price_cents ?? 89))) : 89,
    maxPriceCents: strategy === "endgame_safe" ? Math.min(94, Math.trunc(Number(cfg.max_price_cents ?? 94))) : 94,
    priceDecimals: pDecSeries,
  });

  // v2.168 Alpha Engine #1: Pre-Endgame 2:30 Bargain Harvester (80c..88c @ 1.93m..2.65m with >=3.2x ATR on Elite Series)
  const preEndgameEval = evaluatePreEndgameDiscountHarvest({
    enabled: Number(cfg.pre_endgame_discount_enabled ?? 1) !== 0,
    isEliteSeries: isEndgameEliteSeries(seriesInfo.ticker),
    isBasisProneFeed,
    hasDelayedBars: hasDelayedExchangeBars,
    price,
    targetPrice: target_price,
    yesIsAbove: yes_is_above,
    minutesLeft: minutes_left,
    atrPct,
    atrScale,
    chg3mPct: chg3m,
    prevCandleClose: prevBarClose,
    yesAsk: yes_ask,
    noAsk: no_ask,
    spreadYes,
    spreadNo,
    maxSpread,
    fairProbYes,
  });

  const activeEndgameSignal =
    endgameEval.side && endgameEval.ask !== null
      ? { ...endgameEval, isPreEndgameDiscount: false }
      : preEndgameEval.side && preEndgameEval.ask !== null
      ? preEndgameEval
      : { ...endgameEval, isPreEndgameDiscount: false };

  const copilotEndgameOnly = isCopilotEndgameOnlyMode(cfg);
  const midRoundGammaGate = evaluateMidRoundGammaStrikeGate({
    enabled: Number(cfg.midround_gamma_shield_enabled ?? 1) !== 0,
    isEndgame: strategy === "endgame_safe",
    strategyMode: copilotEndgameOnly ? "copilot_endgame" : strategy,
    minutesLeft: minutes_left,
    minMidRoundMinutes: Number(cfg.midround_min_minutes ?? 4.0),
    price,
    targetPrice: target_price,
    atrPct,
    minStrikeAtr: Number(cfg.midround_min_strike_atr ?? 0.25),
  });

  if (copilotEndgameOnly) {
    if (activeEndgameSignal.side && activeEndgameSignal.ask !== null) {
      decision = activeEndgameSignal.side;
      chosenProb = activeEndgameSignal.prob;
      chosenAsk = activeEndgameSignal.ask;
      confluenceScore = 6;
      isEndgameHarvest = true;
      isPreEndgameDiscount = Boolean(activeEndgameSignal.isPreEndgameDiscount);
      endgameCushionAtr = activeEndgameSignal.cushionAtr;
      reason = activeEndgameSignal.reason;
    } else {
      decision = "wait";
      const isWeekendOverlay = Boolean((cfg as BotConfig & { _weekend_overlay_active?: boolean })._weekend_overlay_active);
      if (isWeekendOverlay) {
        const baseStrat = String((cfg as BotConfig & { _base_strategy_mode?: string })._base_strategy_mode || "smart_15m_automaton");
        reason = `Horario Fin de Semana (${baseStrat} · pausa Mid-Round hasta Dom 18:00 ET): operando Reversión Finde + Endgame Élite 1:30. ${endgameEval.reason || ""}`.trim();
      } else {
        const tpManualLbl = Math.trunc(Number(cfg.tp_cents ?? 16));
        reason = `Modo Copiloto + Endgame 1:30: cuidando tus entradas manuales (${tpManualLbl > 0 ? `TP +${tpManualLbl}¢ + Escudo` : "Escudo Target"}) y esperando cierre Élite (~1:30, 89–94¢, ≥2.5× ATR). ${endgameEval.reason || ""}`.trim();
      }
    }
  } else if (!midRoundGammaGate.allowed) {
    decision = "wait";
    reason = midRoundGammaGate.reasonEs;
  } else if (strategy === "ai_quant_hybrid") {
    const minAiConf = Math.max(40, Math.min(95, Math.trunc(Number(cfg.ai_min_confidence ?? 68))));
    if (atrPct < minAtr) {
      reason = `IA + Quant: volatilidad baja (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Esperando actividad.`;
    } else if (isKnifeEdgeMidLate) {
      reason = `IA + Quant: spot pegado al Strike (${strikeDistPct.toFixed(3)}% = ${strikeDistAtr.toFixed(2)}x ATR con ${minutes_left.toFixed(1)}m). Evitando latigazo gamma.`;
    } else {
      // Stage 1: Fast deterministic quant pre-screen (Macro 60m +EV OR strong Pro Context confluence)
      let candSide: "yes" | "no" | null = null;
      let candEdge = 0;
      let candAsk: number | null = null;
      let candSpread = 0;
      let candScore = 0;
      let candSource = "";

      const mom3mThresh = 0.03 * Math.max(0.25, atrScale);
      const preBias = ctx60m.bias;
      if (preBias === "yes" || preBias === "no") {
        const sEdge = preBias === "yes" ? edgeYes : edgeNo;
        const sAsk = preBias === "yes" ? yes_ask : no_ask;
        const sSp = preBias === "yes" ? spreadYes : spreadNo;
        const aboveTgt = price >= target_price;
        const yesWinning = yes_is_above ? aboveTgt : !aboveTgt;
        const onWin = preBias === "yes" ? yesWinning : !yesWinning;
        const momOk =
          preBias === "yes"
            ? chg3m >= -0.01 * atrScale && (ema5 >= ema15 * 0.9996 || price >= vwap)
            : chg3m <= 0.01 * atrScale && (ema5 <= ema15 * 1.0004 || price <= vwap);
        // Only block genuine blow-off exhaustion (RSI >=76 / BB >=94% when aligned & <=68c; >=72 / >=90% otherwise)
        const macroAskAttractive = sAsk !== null && sAsk <= 68;
        const rsiHighCap = macroAskAttractive ? 76 : 72;
        const rsiLowCap = macroAskAttractive ? 24 : 28;
        const bbHighCap = macroAskAttractive ? 94 : 90;
        const bbLowCap = macroAskAttractive ? 6 : 10;
        const exhausted =
          (preBias === "yes" && (rsi >= rsiHighCap || bbPos >= bbHighCap)) ||
          (preBias === "no" && (rsi <= rsiLowCap || bbPos <= bbLowCap));
        if (!exhausted && momOk && (sSp <= maxSpread || sSp === 0) && sEdge >= minEdge && (minutes_left >= 6.0 || onWin)) {
          candSide = preBias;
          candEdge = sEdge;
          candAsk = sAsk;
          candSpread = sSp;
          candScore = onWin && momOk ? 4 : 3;
          candSource = `Macro60m ${ctx60m.label}`;
        }
      }

      if (!candSide) {
        const bestSide: "yes" | "no" = edgeYes >= edgeNo ? "yes" : "no";
        const bestEdge = bestSide === "yes" ? edgeYes : edgeNo;
        const bestAsk = bestSide === "yes" ? yes_ask : no_ask;
        const bestSpread = bestSide === "yes" ? spreadYes : spreadNo;
        const isCounterMacro = (ctx60m.bias === "yes" || ctx60m.bias === "no") && ctx60m.bias !== bestSide;
        const isMacroAligned = ctx60m.bias === bestSide;
        // Neutral Macro 60m uses configured minEdge directly (no hidden +1.5c surcharge blocking +8.5c setups!)
        const effEdgeReq = isCounterMacro ? minEdge + 2.5 : minEdge;
        const aboveTgtQ = target_price ? price >= target_price : null;
        const yesWinQ = yes_is_above !== null && aboveTgtQ !== null ? (yes_is_above ? aboveTgtQ : !aboveTgtQ) : null;
        const onWinQ = yesWinQ !== null ? (bestSide === "yes" ? yesWinQ : !yesWinQ) : true;
        let qScore = 0;
        if (bestEdge >= effEdgeReq) qScore += 2;
        if (bestSide === "yes" && (price >= vwap || ema5 > ema15)) qScore += 1;
        else if (bestSide === "no" && (price <= vwap || ema5 < ema15)) qScore += 1;
        if (
          onWinQ ||
          (bestSide === "yes" && (rsi <= rsiOs || bbPos <= 22 || chg3m > mom3mThresh)) ||
          (bestSide === "no" && (rsi >= rsiOb || bbPos >= 78 || chg3m < -mom3mThresh))
        ) {
          qScore += 1;
        }
        if (volRatio >= 1.1) qScore += 1;
        const minQScore = isCounterMacro ? 4 : 3;
        const lateUnderdogBlockedQ =
          minutes_left < 6.0 && !onWinQ && !(bestEdge >= effEdgeReq + 6 && Math.abs(chg3m) >= 0.12 * Math.max(0.30, atrScale));
        const alignedCheapQ = (isMacroAligned || ctx60m.bias === "wait") && bestAsk !== null && bestAsk <= 68;
        const exhaustedDipOrPeakQ =
          (bestSide === "no" && (rsi <= (alignedCheapQ ? 24 : 28) || bbPos <= (alignedCheapQ ? 6 : 10)) && rsi > rsiOs) ||
          (bestSide === "yes" && (rsi >= (alignedCheapQ ? 76 : 72) || bbPos >= (alignedCheapQ ? 94 : 90)) && rsi < rsiOb);
        if (
          !lateUnderdogBlockedQ &&
          !exhaustedDipOrPeakQ &&
          (bestSpread <= maxSpread || bestSpread === 0) &&
          bestEdge >= effEdgeReq &&
          qScore >= minQScore
        ) {
          candSide = bestSide;
          candEdge = bestEdge;
          candAsk = bestAsk;
          candSpread = bestSpread;
          candScore = qScore;
          candSource = `Confluencia ${qScore}/5`;
        }
      }

      if (!candSide || candAsk === null) {
        reason = `IA + Quant esperando +EV (YES ${edgeYes >= 0 ? "+" : ""}${edgeYes.toFixed(1)}¢ / NO ${edgeNo >= 0 ? "+" : ""}${edgeNo.toFixed(1)}¢ · Macro ${ctx60m.label}).`;
      } else if (skip_ai) {
        confluenceScore = Math.min(6, Math.max(liveConfluence, candScore));
        if (allow_stage1_decision_without_ai) {
          // Multi-Series Stage-1 fast pre-ranker: preserves Macro 60m +EV fast-lane with zero Gemini calls;
          // botEngine runs real-time Gemini AI verification on ONLY the #1 ranked secondary candidate.
          decision = candSide;
          chosenProb = candSide === "yes" ? fairProbYes : 1 - fairProbYes;
          chosenAsk = candAsk;
          reason = `IA + Quant [Pre-filtro Stage-1] (${candSource} · +EV +${candEdge.toFixed(1)}¢) -> ${candSide.toUpperCase()}`;
        } else {
          // Entry gate currently closed (open position, cooldown, round trade cap, or out of window): zero paid AI calls!
          reason = `IA + Quant [Ahorro IA activo]: señal Quant ${candSide.toUpperCase()} (+EV +${candEdge.toFixed(1)}¢ · ${candSource}) detectada; IA en espera de compuerta libre.`;
        }
      } else if (!(process.env.GEMINI_API_KEY || "").trim()) {
        // Graceful fallback when GEMINI_API_KEY is not configured: execute verified Stage-1 +EV quant setup directly
        decision = candSide;
        chosenProb = candSide === "yes" ? fairProbYes : 1 - fairProbYes;
        chosenAsk = candAsk;
        confluenceScore = Math.min(6, Math.max(liveConfluence, candScore));
        reason = `QUANT +EV CONFIRMADO (${candSource} · +EV +${candEdge.toFixed(1)}¢ · sin GEMINI_API_KEY) -> ${candSide.toUpperCase()}`;
      } else {
        // Stage 2 (Zero-Blocking <1ms): Read warm 60s background AI macro bias if available and trigger async refresh in background.
        // NEVER block the critical order path waiting 2,000-2,700ms on synchronous Gemini HTTP calls!
        const cachedMacroAi = peekOrRefreshBackgroundAiMacroBias(
          {
            ticker,
            series_ticker,
            asset,
            spot_price: price,
            target_price,
            yes_is_above,
            minutes_left,
            yes_bid,
            yes_ask,
            no_bid,
            no_ask,
            spread_cents: candSpread || spreadCents,
            ema5,
            ema15,
            rsi,
            atr_pct: atrPct,
            bb_pos: bbPos,
            vwap,
            vol_ratio: volRatio,
            chg_3m_pct: chg3m,
            chg_15m_pct: chg15m,
            regime,
            macro_60m_label: ctx60m.label,
            macro_60m_score: ctx60m.score,
            prob_models: probModels,
            quant_candidate: {
              side: candSide,
              edge_cents: candEdge,
              confluence_score: candScore,
              source: candSource,
            },
            recent_candles: candles.slice(-6),
            open_position,
          },
          60_000
        );

        if (!cachedMacroAi) {
          // Execute verified deterministic Quant + Ensemble + ML setup immediately (<15ms) while background AI warms
          decision = candSide;
          chosenProb = candSide === "yes" ? fairProbYes : 1 - fairProbYes;
          chosenAsk = candAsk;
          confluenceScore = Math.min(6, Math.max(liveConfluence, candScore));
          reason = `QUANT +EV ULTRARRÁPIDO (${candSource} · +EV +${candEdge.toFixed(1)}¢ · IA macro 60s async) -> ${candSide.toUpperCase()}`;
        } else {
          aiPrediction = cachedMacroAi;
          confluenceScore = Math.min(6, Math.max(liveConfluence, candScore, Math.round(aiPrediction.confidence / 17)));
          const quantProb = candSide === "yes" ? fairProbYes : 1 - fairProbYes;
          const aiProb = candSide === "yes" ? aiPrediction.fair_prob_yes : 1 - aiPrediction.fair_prob_yes;
          const blendedProb = Number((0.78 * quantProb + 0.22 * aiProb).toFixed(4));
          const blendedRefPx = (candSide === "yes" ? effYesPx : effNoPx) ?? candAsk;
          const blendedFee = candSide === "yes" ? feeYes : feeNo;
          const blendedSmCredit = candSide === "yes" ? smCreditYes : smCreditNo;
          const blendedNetEdge = blendedProb * 100 - blendedRefPx - blendedFee + blendedSmCredit;
          const minBlendedEdge = Math.max(2.5, minEdge - 2.5);
          const riskFlagsLower = (aiPrediction.risk_flags || []).join(" ").toLowerCase();
          const hasCriticalAiTrapFlag = /trampa|trap|agotamiento|exhaust|whipsaw|latigazo|reversi[oó]n|contra|desfase|stale|spread/i.test(
            riskFlagsLower
          );
          const hardOppositeVeto =
            aiPrediction.decision !== "wait" &&
            aiPrediction.decision !== candSide &&
            aiPrediction.confidence >= Math.max(70, minAiConf);
          const hardTrapVeto = aiPrediction.decision === "wait" && hasCriticalAiTrapFlag && aiPrediction.confidence >= 72;

          if (hardOppositeVeto || hardTrapVeto) {
            reason = `IA MACRO 60s VETÓ señal ${candSide.toUpperCase()} (${aiPrediction.decision.toUpperCase()} ${aiPrediction.confidence}%): ${aiPrediction.reasoning}`;
          } else if (blendedNetEdge < minBlendedEdge) {
            reason = `IA + QUANT RECALIBRADO: prob. combinada (${(blendedProb * 100).toFixed(0)}¢) deja solo +${blendedNetEdge.toFixed(1)}¢ neto (< +${minBlendedEdge.toFixed(1)}¢ req) frente a Ask ${candAsk}¢.`;
          } else {
            decision = candSide;
            chosenProb = blendedProb;
            chosenAsk = candAsk;
            reason = `IA MACRO 60s + QUANT (${aiPrediction.confidence}% · ${candSource} · +EV +${blendedNetEdge.toFixed(1)}¢) -> ${candSide.toUpperCase()} | ${aiPrediction.reasoning}`;
          }
        }
      }
    }
  } else if (strategy === "ai_gemini") {
    const minAiConf = Math.max(40, Math.min(95, Math.trunc(Number(cfg.ai_min_confidence ?? 65))));
    const bestPreEdge = Math.max(edgeYes, edgeNo);
    const minPreAiEdge = Math.max(1, minEdge - 3);
    if (atrPct < minAtr) {
      reason = `Gemini AI: mercado muerto (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Esperando actividad.`;
    } else if (skip_ai) {
      reason = `Gemini AI [Ahorro IA activo]: monitoreando libro sin consumir cuota mientras la compuerta de entrada está cerrada.`;
    } else if (bestPreEdge < minPreAiEdge) {
      reason = `Gemini AI [Pre-filtro +EV]: ventaja matemática insuficiente (${bestPreEdge >= 0 ? "+" : ""}${bestPreEdge.toFixed(1)}¢ < +${minPreAiEdge.toFixed(1)}¢), ahorrando llamada IA.`;
    } else {
      try {
        aiPrediction = await runGeminiMarketPrediction({
          ticker,
          series_ticker,
          asset,
          spot_price: price,
          target_price,
          yes_is_above,
          minutes_left,
          yes_bid,
          yes_ask,
          no_bid,
          no_ask,
          spread_cents: spreadCents,
          ema5,
          ema15,
          rsi,
          atr_pct: atrPct,
          bb_pos: bbPos,
          vwap,
          vol_ratio: volRatio,
          chg_3m_pct: chg3m,
          chg_15m_pct: chg15m,
          regime,
          macro_60m_label: ctx60m.label,
          macro_60m_score: ctx60m.score,
          prob_models: probModels,
          recent_candles: candles.slice(-6),
          open_position,
        });

        const aiDec = aiPrediction.decision;
        confluenceScore = Math.min(6, Math.max(liveConfluence, Math.round(aiPrediction.confidence / 17)));
        if (aiDec === "yes" || aiDec === "no") {
          if (aiPrediction.confidence < minAiConf) {
            reason = `GEMINI AI (${aiPrediction.confidence}% < ${minAiConf}% mín): ${aiPrediction.reasoning}`;
          } else {
            decision = aiDec;
            chosenProb = aiDec === "yes" ? aiPrediction.fair_prob_yes : 1 - aiPrediction.fair_prob_yes;
            chosenAsk = aiDec === "yes" ? yes_ask : no_ask;
            reason = `GEMINI AI (${aiPrediction.confidence}% conf · Fair ${(chosenProb * 100).toFixed(0)}¢) -> ${aiDec.toUpperCase()} | ${aiPrediction.reasoning}`;
          }
        } else {
          reason = `GEMINI AI ESPERA (${aiPrediction.confidence}%): ${aiPrediction.reasoning}`;
        }
      } catch (aiErr: any) {
        reason = `GEMINI AI ERROR: ${aiErr?.message || aiErr}`;
      }
    }
  } else if (strategy === "manual") {
    decision = (cfg.side as "yes" | "no") || "no";
    chosenProb = decision === "yes" ? fairProbYes : 1 - fairProbYes;
    chosenAsk = decision === "yes" ? yes_ask : no_ask;
    reason = `Modo Manual activo -> lado fijo ${decision.toUpperCase()}`;
  } else if (strategy === "round_winner") {
    let preBias = ctx60m.bias;
    let usedIntraRoundTrendFallback = false;
    if (preBias === "wait") {
      // During neutral 60m transition hours, allow strong aligned 15m breakout trends rather than sitting 100% idle
      if (regime === "TENDENCIA ALCISTA" && ema5 > ema15 && price > vwap && yesWinningStrike && edgeYes >= minEdge + 1.0) {
        preBias = "yes";
        usedIntraRoundTrendFallback = true;
      } else if (regime === "TENDENCIA BAJISTA" && ema5 < ema15 && price < vwap && !yesWinningStrike && edgeNo >= minEdge + 1.0) {
        preBias = "no";
        usedIntraRoundTrendFallback = true;
      }
    }
    if (atrPct < minAtr) {
      reason = `Ronda 15m: volatilidad baja (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Esperando dirección clara.`;
    } else if (preBias === "wait") {
      reason = `Pre-Análisis 60m INDECISO (30m=${ctx60m.chg_30m >= 0 ? "+" : ""}${ctx60m.chg_30m.toFixed(2)}%, VWAP60=$${ctx60m.vwap_60.toFixed(0)}). Esperando sesgo claro.`;
    } else {
      const sideEdge = preBias === "yes" ? edgeYes : edgeNo;
      const sideAsk = preBias === "yes" ? yes_ask : no_ask;
      const sideSpread = preBias === "yes" ? spreadYes : spreadNo;
      const sideProb = preBias === "yes" ? fairProbYes : 1 - fairProbYes;
      const aboveTgt = price >= target_price;
      const yesWinning = yes_is_above ? aboveTgt : !aboveTgt;
      const onWinningSide = preBias === "yes" ? yesWinning : !yesWinning;
      const exhausted =
        (preBias === "yes" && (rsi >= 75 || bbPos >= 92)) ||
        (preBias === "no" && (rsi <= 25 || bbPos <= 8));
      const momOk = preBias === "yes" ? chg3m >= -0.01 * atrScale && (ema5 >= ema15 * 0.9995 || price >= vwap) : chg3m <= 0.01 * atrScale && (ema5 <= ema15 * 1.0005 || price <= vwap);
      const reqRoundEdge = usedIntraRoundTrendFallback ? minEdge + 1.0 : minEdge;

      if (exhausted) {
        reason = `Pre-Sesgo ${ctx60m.label} pero agotado (RSI=${rsi.toFixed(1)}). Evitando entrar en pico extremo.`;
      } else if (isKnifeEdgeMidLate) {
        reason = `Ronda 15m: spot pegado al Strike (${strikeDistPct.toFixed(3)}% con ${minutes_left.toFixed(1)}m). Esperando ruptura limpia.`;
      } else if (sideSpread > maxSpread && sideSpread > 0) {
        reason = `Ronda 15m: spread alto (${sideSpread}¢ > ${maxSpread}¢).`;
      } else if (sideEdge < reqRoundEdge) {
        reason = `Pre-Sesgo ${ctx60m.label} (${ctx60m.score}%) pero sin +EV suficiente (${sideEdge >= 0 ? "+" : ""}${sideEdge.toFixed(1)}¢ < +${reqRoundEdge.toFixed(1)}¢).`;
      } else if (minutes_left < 5.0 && !(onWinningSide && momOk)) {
        reason = `Confirmación tardía (${minutes_left.toFixed(1)}m): Spot aún no consolida del lado ${preBias.toUpperCase()} del Target.`;
      } else {
        decision = preBias;
        chosenProb = sideProb;
        chosenAsk = sideAsk;
        confluenceScore = onWinningSide && momOk ? 4 : 3;
        const phase = usedIntraRoundTrendFallback ? "RUPTURA 15M" : minutes_left < 6.0 ? "CONFIRMACIÓN" : "CONTINUACIÓN";
        reason = `RONDA 15M [${phase}] ${usedIntraRoundTrendFallback ? regime : `PRE-SESGO ${ctx60m.label} (${ctx60m.score}%)`} -> ${preBias.toUpperCase()} | +EV +${sideEdge.toFixed(1)}¢, 30m ${ctx60m.chg_30m >= 0 ? "+" : ""}${ctx60m.chg_30m.toFixed(2)}%, VWAP60 $${ctx60m.vwap_60.toFixed(0)} | Fair ${(preBias === "yes" ? fairYesCents : fairNoCents).toFixed(0)}¢ vs Ask ${sideAsk}¢`;
      }
    }
  } else if (strategy === "pro_context" || strategy === "pro_quant" || strategy === "copilot_manual") {
    if (atrPct < minAtr) {
      reason = `Volatilidad muy baja (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Mercado muerto, esperando movimiento.`;
    } else {
      const bestSide: "yes" | "no" = edgeYes >= edgeNo ? "yes" : "no";
      const bestEdge = bestSide === "yes" ? edgeYes : edgeNo;
      const bestAsk = bestSide === "yes" ? yes_ask : no_ask;
      const bestSpread = bestSide === "yes" ? spreadYes : spreadNo;
      const bestProb = bestSide === "yes" ? fairProbYes : 1 - fairProbYes;
      const reasonsHit: string[] = [];
      let proScore = 0;

      if (bestEdge >= minEdge) {
        proScore += 2;
        reasonsHit.push(`+EV +${bestEdge.toFixed(1)}¢`);
      }
      if (bestSide === "yes" && (price >= vwap || ema5 > ema15)) {
        proScore += 1;
        reasonsHit.push("Sobre VWAP/EMA");
      } else if (bestSide === "no" && (price <= vwap || ema5 < ema15)) {
        proScore += 1;
        reasonsHit.push("Bajo VWAP/EMA");
      }
      const mom3mProThresh = 0.05 * Math.max(0.30, atrScale);
      if (
        bestSide === "yes" &&
        (rsi <= rsiOs || (bbPos <= 18 && regime !== "TENDENCIA BAJISTA") || (regime === "TENDENCIA ALCISTA" && chg3m > mom3mProThresh && bbPos < 88 && rsi < 71))
      ) {
        proScore += 1;
        reasonsHit.push(`RSI ${rsi.toFixed(1)}/BB ${bbPos.toFixed(0)}%`);
      } else if (
        bestSide === "no" &&
        (rsi >= rsiOb || (bbPos >= 82 && regime !== "TENDENCIA ALCISTA") || (regime === "TENDENCIA BAJISTA" && chg3m < -mom3mProThresh && bbPos > 12 && rsi > 29))
      ) {
        proScore += 1;
        reasonsHit.push(`RSI ${rsi.toFixed(1)}/BB ${bbPos.toFixed(0)}%`);
      }
      if (volRatio >= 1.15) {
        proScore += 1;
        reasonsHit.push(`Vol ${volRatio.toFixed(1)}x`);
      }

      let effectiveMinEdge = regime === "RANGO LATERAL" ? minEdge + 1.5 : minEdge;
      const minRequiredScore = 3;
      if (ctx60m.bias === bestSide) {
        proScore = Math.min(5, proScore + 1);
        reasonsHit.push(`Macro60m ${ctx60m.label}`);
      } else if ((ctx60m.bias === "yes" || ctx60m.bias === "no") && ctx60m.bias !== bestSide) {
        effectiveMinEdge = minEdge + 2.0;
        reasonsHit.push("Contra-Macro60m (+2¢ EV req)");
      }
      confluenceScore = Math.min(6, Math.max(liveConfluence, proScore));

      const aboveTgtPro = target_price ? price >= target_price : null;
      const yesWinPro = yes_is_above !== null && aboveTgtPro !== null ? (yes_is_above ? aboveTgtPro : !aboveTgtPro) : null;
      const onWinPro = yesWinPro !== null ? (bestSide === "yes" ? yesWinPro : !yesWinPro) : true;
      const sidewaysKnifeBlocked =
        regime === "RANGO LATERAL" &&
        minutes_left < 10.0 &&
        target_price > 0 &&
        (!onWinPro || strikeDistAtr < 0.35);
      const lateUnderdogBlocked =
        minutes_left < 6.0 && !onWinPro && !(bestEdge >= effectiveMinEdge + 6 && Math.abs(chg3m) >= 0.12 * Math.max(0.30, atrScale));
      const proMacroCheap = (ctx60m.bias === bestSide || ctx60m.bias === "wait") && bestAsk !== null && bestAsk <= 68;
      const exhaustedTrendChase =
        (bestSide === "no" && (rsi <= (proMacroCheap ? 24 : 28) || bbPos <= (proMacroCheap ? 6 : 10)) && !(rsi >= rsiOb || bbPos >= 82)) ||
        (bestSide === "yes" && (rsi >= (proMacroCheap ? 76 : 72) || bbPos >= (proMacroCheap ? 94 : 90)) && !(rsi <= rsiOs || bbPos <= 18));

      if (bestSpread > maxSpread && bestSpread > 0) {
        reason = `Spread demasiado alto (${bestSpread}¢ > ${maxSpread}¢). Evitando sobreprecio.`;
      } else if (isKnifeEdgeMidLate) {
        reason = `Filtro anti-whipsaw: spot pegado al Strike (${strikeDistPct.toFixed(3)}% = ${strikeDistAtr.toFixed(2)}x ATR con ${minutes_left.toFixed(1)}m).`;
      } else if (sidewaysKnifeBlocked) {
        reason = `Filtro Rango Lateral: se exige lado ganador y colchón ≥0.35× ATR sobre Strike (${strikeDistAtr.toFixed(2)}x ATR).`;
      } else if (lateUnderdogBlocked) {
        reason = `Filtro cierre (<6.0m, faltan ${minutes_left.toFixed(1)}m): evitando comprar lado perdedor ${bestSide.toUpperCase()} @ ${bestAsk}¢ contra el Strike.`;
      } else if (exhaustedTrendChase) {
        reason = `Filtro anti-agotamiento: evitando perseguir ${bestSide.toUpperCase()} en extremo local (RSI ${rsi.toFixed(1)}, BB ${bbPos.toFixed(0)}%).`;
      } else if (bestEdge < effectiveMinEdge) {
        reason = `Sin ventaja +EV suficiente (YES ${edgeYes >= 0 ? "+" : ""}${edgeYes.toFixed(1)}¢ / NO ${edgeNo >= 0 ? "+" : ""}${edgeNo.toFixed(1)}¢ < +${effectiveMinEdge.toFixed(1)}¢). Régimen: ${regime}.`;
      } else if (proScore < minRequiredScore) {
        reason = `Confluencia insuficiente (${proScore}/${minRequiredScore} req) para ${bestSide.toUpperCase()} (+EV ${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢, Régimen: ${regime}).`;
      } else {
        decision = bestSide;
        chosenProb = bestProb;
        chosenAsk = bestAsk;
        reason = `CONFLUENCIA ${proScore}/5 (${regime}) -> ${bestSide.toUpperCase()} | ${reasonsHit.join(", ")} | Fair ${(bestSide === "yes" ? fairYesCents : fairNoCents).toFixed(0)}¢ vs Ask ${bestAsk}¢`;
      }
    }
  } else if (strategy === "smart_15m_automaton") {
    const mLeft = Number(minutes_left || 0);
    const cfgMinAsk = Math.max(1, Math.trunc(Number(cfg.min_price_cents ?? 34)));
    const cfgMaxAsk = Math.max(cfgMinAsk, Math.min(99, Math.trunc(Number(cfg.max_price_cents ?? 99))));
    const fase1MaxAsk = Math.min(FASE1_MAX_ENTRY_PRICE_CENTS, cfgMaxAsk);
    const cfgMaxAutomatonM = Math.min(13.85, Math.max(3.0, Number(cfg.max_minutes_left ?? 13.85)));
    const rawCfgMinAutomatonM = Number(cfg.min_minutes_left ?? 2.6);
    const cfgMinMidAutomatonM = Math.max(2.6, Math.min(cfgMaxAutomatonM - 0.1, rawCfgMinAutomatonM));
    if (atrPct < minAtr) {
      reason = `Autómata 15m: volatilidad baja (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Esperando movimiento.`;
    } else if (mLeft > cfgMaxAutomatonM) {
      const s6ShadowNote =
        Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1 && mLeft <= 14.2
          ? " (S6 Fase A en Shadow · sin órdenes reales hasta validar markout)"
          : "";
      reason = `Autómata 15m [Fase 1 · Apertura ${mLeft.toFixed(1)}m]: esperando ventana configurada (≤${cfgMaxAutomatonM.toFixed(1)}m) y asentamiento del libro.${s6ShadowNote}`;
    } else if (mLeft <= 2.6 && rawCfgMinAutomatonM <= 2.8) {
      // Fase 3 (<=2.6m): delegated to Pre-Endgame Convergence (1.93m..3.55m) & Endgame 1:30 Harvester (0.65m..1.92m)
      // or aligned 60m Macro continuation if book still offers clean +EV outside Endgame.
      const preBias = ctx60m.bias;
      if (preBias === "wait") {
        reason = `Autómata 15m [Fase 3 · Cierre ${mLeft.toFixed(1)}m]: delegando a Pre-Endgame / Endgame 1:30 (Macro 60m indeciso).`;
      } else {
        const sideEdge = preBias === "yes" ? edgeYes : edgeNo;
        const sideAsk = preBias === "yes" ? yes_ask : no_ask;
        const sideSpread = preBias === "yes" ? spreadYes : spreadNo;
        const sideProb = preBias === "yes" ? fairProbYes : 1 - fairProbYes;
        const exhausted = (preBias === "yes" && rsi >= 78) || (preBias === "no" && rsi <= 22);
        if (exhausted) {
          reason = `Autómata 15m [Fase 3 · Cierre ${mLeft.toFixed(1)}m]: sesgo ${ctx60m.label} agotado (RSI=${rsi.toFixed(1)}).`;
        } else if (sideSpread > maxSpread && sideSpread > 0) {
          reason = `Autómata 15m [Fase 3 · Cierre ${mLeft.toFixed(1)}m]: spread alto (${sideSpread}¢ > ${maxSpread}¢).`;
        } else if (sideAsk === null || sideAsk < cfgMinAsk || sideAsk > cfgMaxAsk) {
          reason = `Autómata 15m [Fase 3 · Cierre ${mLeft.toFixed(1)}m]: Ask ${sideAsk ?? "--"}¢ fuera de rango (${cfgMinAsk}–${cfgMaxAsk}¢).`;
        } else if (sideEdge < minEdge) {
          reason = `Autómata 15m [Fase 3 · Cierre ${mLeft.toFixed(1)}m]: +EV insuficiente (${sideEdge >= 0 ? "+" : ""}${sideEdge.toFixed(1)}¢ < +${minEdge.toFixed(1)}¢).`;
        } else {
          decision = preBias;
          chosenProb = sideProb;
          chosenAsk = sideAsk;
          confluenceScore = 4;
          reason = `AUTÓMATA 15M [FASE 3 · CIERRE ${mLeft.toFixed(1)}m -> ${ctx60m.label}] -> ${preBias.toUpperCase()} | +EV +${sideEdge.toFixed(1)}¢ | Fair ${(preBias === "yes" ? fairYesCents : fairNoCents).toFixed(0)}¢ vs Ask ${sideAsk}¢`;
        }
      }
    } else if (mLeft < cfgMinMidAutomatonM) {
      reason = `Autómata 15m [${mLeft.toFixed(1)}m]: por debajo de Minutos Mín (${cfgMinMidAutomatonM.toFixed(1)}m); delegando a Endgame si aplica.`;
    } else if (mLeft > 9.5) {
      // Fase 1 · Apertura Confirmada (9.5m..cfgMaxAutomatonM): Momentum-First breakout en lado ganador del Strike
      // con confirmación 4 factores (EMA5/15, VWAP, momento 3m, presión L2 OBI) y techo dinámico Fase 1.
      const openMomMin = 0.012 * Math.max(0.25, atrScale);
      const maxAdverseMom = 0.02 * Math.max(0.25, atrScale);
      const aboveTgtA = target_price ? price > target_price : null;
      const yesWinA = yes_is_above !== null && aboveTgtA !== null ? (yes_is_above ? aboveTgtA : !aboveTgtA) : null;
      const validYesBookA = yes_bid !== null && yes_ask !== null && yes_ask >= yes_bid && spreadYes <= maxSpread;
      const validNoBookA = no_bid !== null && no_ask !== null && no_ask >= no_bid && spreadNo <= maxSpread;
      const obiYesHit = orderbookFlow.has_depth && orderbookFlow.obi >= 0.16;
      const obiNoHit = orderbookFlow.has_depth && orderbookFlow.obi <= -0.16;

      const yesConf1 =
        (ema5 > ema15 ? 1 : 0) + (price >= vwap ? 1 : 0) + (chg3m >= openMomMin ? 1 : 0) + (obiYesHit ? 1 : 0);
      const noConf1 =
        (ema5 < ema15 ? 1 : 0) + (price <= vwap ? 1 : 0) + (chg3m <= -openMomMin ? 1 : 0) + (obiNoHit ? 1 : 0);
      const yesMacroOk1 =
        ctx60m.bias === "yes"
          ? yesConf1 >= 2 && chg3m >= -maxAdverseMom && edgeYes >= minEdge
          : ctx60m.bias === "wait"
          ? yesConf1 >= 2 && chg3m >= -maxAdverseMom && edgeYes >= minEdge
          : yesConf1 >= 3 && chg3m >= openMomMin && edgeYes >= minEdge + 1.5;
      const noMacroOk1 =
        ctx60m.bias === "no"
          ? noConf1 >= 2 && chg3m <= maxAdverseMom && edgeNo >= minEdge
          : ctx60m.bias === "wait"
          ? noConf1 >= 2 && chg3m <= maxAdverseMom && edgeNo >= minEdge
          : noConf1 >= 3 && chg3m <= -openMomMin && edgeNo >= minEdge + 1.5;

      const openYes =
        (yesWinA === null || yesWinA) &&
        yes_ask !== null &&
        yes_ask >= cfgMinAsk &&
        yes_ask <= fase1MaxAsk &&
        yesMacroOk1 &&
        validYesBookA;
      const openNo =
        (yesWinA === null || !yesWinA) &&
        no_ask !== null &&
        no_ask >= cfgMinAsk &&
        no_ask <= fase1MaxAsk &&
        noMacroOk1 &&
        validNoBookA;

      if (openYes && edgeYes >= edgeNo) {
        decision = "yes";
        chosenProb = fairProbYes;
        chosenAsk = yes_ask;
        confluenceScore = Math.max(3, Math.min(6, yesConf1 + (ctx60m.bias === "yes" ? 2 : 1)));
        reason = `AUTÓMATA PRO [FASE 1 · RUPTURA UP ${mLeft.toFixed(1)}m] -> YES | +EV +${edgeYes.toFixed(1)}¢ (${yesConf1}/4), 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%, Macro ${ctx60m.label}`;
      } else if (openNo && edgeNo > edgeYes) {
        decision = "no";
        chosenProb = 1 - fairProbYes;
        chosenAsk = no_ask;
        confluenceScore = Math.max(3, Math.min(6, noConf1 + (ctx60m.bias === "no" ? 2 : 1)));
        reason = `AUTÓMATA PRO [FASE 1 · RUPTURA DOWN ${mLeft.toFixed(1)}m] -> NO | +EV +${edgeNo.toFixed(1)}¢ (${noConf1}/4), 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%, Macro ${ctx60m.label}`;
      } else {
        reason = `Autómata Pro [Fase 1 · Apertura ${mLeft.toFixed(1)}m]: esperando +EV y ruptura confirmada (Ask ${cfgMinAsk}–${fase1MaxAsk}¢, YES ${edgeYes >= 0 ? "+" : ""}${edgeYes.toFixed(1)}¢ / NO ${edgeNo >= 0 ? "+" : ""}${edgeNo.toFixed(1)}¢).`;
      }
    } else {
      // Fase 2 · Desarrollo Momentum-First (cfgMinMidAutomatonM..9.5m):
      // Prioridad 1: Continuación direccional / ruptura en lado ganador del Strike (Ask dentro de [cfgMinAsk..cfgMaxAsk]) respaldada por +EV y 4 factores.
      // Prioridad 2 (solo RANGO LATERAL): Reversión en extremos RSI/BB únicamente en rango lateral sin tendencia activa.
      const midMomMin = 0.012 * Math.max(0.25, atrScale);
      const maxAdverseMom2 = 0.02 * Math.max(0.25, atrScale);
      const aboveTgt2 = target_price ? price > target_price : null;
      const yesWin2 = yes_is_above !== null && aboveTgt2 !== null ? (yes_is_above ? aboveTgt2 : !aboveTgt2) : null;
      const validYesBook2 = yes_bid !== null && yes_ask !== null && yes_ask >= yes_bid && spreadYes <= maxSpread;
      const validNoBook2 = no_bid !== null && no_ask !== null && no_ask >= no_bid && spreadNo <= maxSpread;
      const obiYesHit2 = orderbookFlow.has_depth && orderbookFlow.obi >= 0.16;
      const obiNoHit2 = orderbookFlow.has_depth && orderbookFlow.obi <= -0.16;

      const yesConf2 =
        (ema5 > ema15 ? 1 : 0) + (price >= vwap ? 1 : 0) + (chg3m >= midMomMin ? 1 : 0) + (obiYesHit2 ? 1 : 0);
      const noConf2 =
        (ema5 < ema15 ? 1 : 0) + (price <= vwap ? 1 : 0) + (chg3m <= -midMomMin ? 1 : 0) + (obiNoHit2 ? 1 : 0);
      const yesMacroOk2 =
        ctx60m.bias === "yes"
          ? yesConf2 >= 1 && chg3m >= -maxAdverseMom2 && edgeYes >= minEdge
          : ctx60m.bias === "wait"
          ? yesConf2 >= 2 && chg3m >= -maxAdverseMom2 && edgeYes >= minEdge
          : yesConf2 >= 3 && chg3m >= midMomMin && edgeYes >= minEdge + 1.5;
      const noMacroOk2 =
        ctx60m.bias === "no"
          ? noConf2 >= 1 && chg3m <= maxAdverseMom2 && edgeNo >= minEdge
          : ctx60m.bias === "wait"
          ? noConf2 >= 2 && chg3m <= maxAdverseMom2 && edgeNo >= minEdge
          : noConf2 >= 3 && chg3m <= -midMomMin && edgeNo >= minEdge + 1.5;

      const trendYes =
        (yesWin2 === null || yesWin2) &&
        yes_ask !== null &&
        yes_ask >= cfgMinAsk &&
        yes_ask <= cfgMaxAsk &&
        yesMacroOk2 &&
        validYesBook2;
      const trendNo =
        (yesWin2 === null || !yesWin2) &&
        no_ask !== null &&
        no_ask >= cfgMinAsk &&
        no_ask <= cfgMaxAsk &&
        noMacroOk2 &&
        validNoBook2;

      // Mean-reversion strictly demoted to confirmed sideways chop (never fade active 15m crypto breakouts)
      const isChopRegime = regime === "RANGO LATERAL";
      const revYes =
        isChopRegime &&
        yes_ask !== null &&
        yes_ask >= cfgMinAsk &&
        yes_ask <= cfgMaxAsk &&
        (rsi <= rsiOs || bbPos <= 16) &&
        edgeYes >= minEdge + 1.5 &&
        validYesBook2;
      const revNo =
        isChopRegime &&
        no_ask !== null &&
        no_ask >= cfgMinAsk &&
        no_ask <= cfgMaxAsk &&
        (rsi >= rsiOb || bbPos >= 84) &&
        edgeNo >= minEdge + 1.5 &&
        validNoBook2;

      if (trendYes && edgeYes >= edgeNo) {
        decision = "yes";
        chosenProb = fairProbYes;
        chosenAsk = yes_ask;
        confluenceScore = Math.max(3, Math.min(6, yesConf2 + (ctx60m.bias === "yes" ? 2 : 1)));
        reason = `AUTÓMATA PRO [FASE 2 · IMPULSO UP ${mLeft.toFixed(1)}m] -> YES | +EV +${edgeYes.toFixed(1)}¢ (${yesConf2}/4), 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%`;
      } else if (trendNo && edgeNo > edgeYes) {
        decision = "no";
        chosenProb = 1 - fairProbYes;
        chosenAsk = no_ask;
        confluenceScore = Math.max(3, Math.min(6, noConf2 + (ctx60m.bias === "no" ? 2 : 1)));
        reason = `AUTÓMATA PRO [FASE 2 · IMPULSO DOWN ${mLeft.toFixed(1)}m] -> NO | +EV +${edgeNo.toFixed(1)}¢ (${noConf2}/4), 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%`;
      } else if (revYes && edgeYes >= edgeNo) {
        decision = "yes";
        chosenProb = fairProbYes;
        chosenAsk = yes_ask;
        confluenceScore = 4;
        reason = `AUTÓMATA PRO [FASE 2 · REVERSIÓN RANGO UP ${mLeft.toFixed(1)}m] -> YES | +EV +${edgeYes.toFixed(1)}¢, RSI ${rsi.toFixed(1)}, BB ${bbPos.toFixed(0)}%`;
      } else if (revNo && edgeNo > edgeYes) {
        decision = "no";
        chosenProb = 1 - fairProbYes;
        chosenAsk = no_ask;
        confluenceScore = 4;
        reason = `AUTÓMATA PRO [FASE 2 · REVERSIÓN RANGO DOWN ${mLeft.toFixed(1)}m] -> NO | +EV +${edgeNo.toFixed(1)}¢, RSI ${rsi.toFixed(1)}, BB ${bbPos.toFixed(0)}%`;
      } else {
        reason = `Autómata Pro [Fase 2 · ${mLeft.toFixed(1)}m]: esperando +EV y confluencia (Ask ${cfgMinAsk}–${cfgMaxAsk}¢, YES ${edgeYes >= 0 ? "+" : ""}${edgeYes.toFixed(1)}¢ / NO ${edgeNo >= 0 ? "+" : ""}${edgeNo.toFixed(1)}¢, ${regime}).`;
      }
    }
  } else if (strategy === "endgame_safe") {
    reason = endgameEval.reason;
    if (endgameEval.side && endgameEval.ask !== null) {
      decision = endgameEval.side;
      chosenProb = endgameEval.prob;
      chosenAsk = endgameEval.ask;
      confluenceScore = 5;
      isEndgameHarvest = true;
    }
  } else if (strategy === "chop_reversion") {
    if (atrPct < minAtr) {
      reason = `Caza-Latigazos: mercado muy quieto (ATR=${atrPct.toFixed(3)}% < ${minAtr.toFixed(3)}%). Esperando latigazo.`;
    } else {
      const spikeUp = (rsi >= rsiOb || bbPos >= 86) && (chg3m >= 0.1 || price > vwap * 1.001);
      const spikeDn = (rsi <= rsiOs || bbPos <= 14) && (chg3m <= -0.1 || price < vwap * 0.999);
      const cMinPx = Math.trunc(Number(cfg.min_price_cents ?? 16));
      const cMaxPx = Math.trunc(Number(cfg.max_price_cents ?? 46));
      if (spikeDn && edgeYes >= minEdge && (spreadYes <= maxSpread || spreadYes === 0)) {
        if (yes_ask === null || yes_ask < cMinPx || yes_ask > cMaxPx) {
          reason = `Caza-Latigazos: rebote UP detectado pero YES @ ${yes_ask}¢ fuera de rango (${cMinPx}¢–${cMaxPx}¢).`;
        } else {
          decision = "yes";
          chosenProb = fairProbYes;
          chosenAsk = yes_ask;
          confluenceScore = 4;
          reason = `CAZA-LATIGAZOS [REBOTE UP] -> YES @ ${yes_ask}¢ | +EV +${edgeYes.toFixed(1)}¢, RSI ${rsi.toFixed(1)}, BB ${bbPos.toFixed(0)}%, 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%`;
        }
      } else if (spikeUp && edgeNo >= minEdge && (spreadNo <= maxSpread || spreadNo === 0)) {
        if (no_ask === null || no_ask < cMinPx || no_ask > cMaxPx) {
          reason = `Caza-Latigazos: rebote DOWN detectado pero NO @ ${no_ask}¢ fuera de rango (${cMinPx}¢–${cMaxPx}¢).`;
        } else {
          decision = "no";
          chosenProb = 1 - fairProbYes;
          chosenAsk = no_ask;
          confluenceScore = 4;
          reason = `CAZA-LATIGAZOS [REBOTE DOWN] -> NO @ ${no_ask}¢ | +EV +${edgeNo.toFixed(1)}¢, RSI ${rsi.toFixed(1)}, BB ${bbPos.toFixed(0)}%, 3m ${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%`;
        }
      } else {
        reason = `Caza-Latigazos: esperando extremo real para rebote (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%, 3m=${chg3m >= 0 ? "+" : ""}${chg3m.toFixed(2)}%, +EV Y:${edgeYes.toFixed(1)}¢/N:${edgeNo.toFixed(1)}¢).`;
      }
    }
  } else if (strategy === "auto_reversion") {
    if (rsi <= rsiOs && (chg3m <= -0.15 || bbPos <= 15)) {
      decision = "yes";
      chosenProb = fairProbYes;
      chosenAsk = yes_ask;
      reason = `Sobreventa fuerte (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%, 3m=${chg3m.toFixed(2)}%) -> Rebote UP`;
    } else if (rsi >= rsiOb && (chg3m >= 0.15 || bbPos >= 85)) {
      decision = "no";
      chosenProb = 1 - fairProbYes;
      chosenAsk = no_ask;
      reason = `Sobrecompra fuerte (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%, 3m=${chg3m.toFixed(2)}%) -> Corrección DOWN`;
    } else {
      reason = `Sin extremo de reversión (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%, 3m=${chg3m.toFixed(2)}%)`;
    }
  } else if (strategy === "auto_trend") {
    if (ema5 > ema15 && price > vwap && chg3m > 0.05) {
      decision = "yes";
      chosenProb = fairProbYes;
      chosenAsk = yes_ask;
      reason = `Tendencia alcista confirmada (EMA5>EMA15, >VWAP, 3m=${chg3m.toFixed(2)}%) -> UP`;
    } else if (ema5 < ema15 && price < vwap && chg3m < -0.05) {
      decision = "no";
      chosenProb = 1 - fairProbYes;
      chosenAsk = no_ask;
      reason = `Tendencia bajista confirmada (EMA5<EMA15, <VWAP, 3m=${chg3m.toFixed(2)}%) -> DOWN`;
    } else {
      reason = `Sin tendencia clara (EMA5=${ema5.toFixed(1)}, EMA15=${ema15.toFixed(1)}, VWAP=${vwap.toFixed(1)})`;
    }
  } else {
    if (rsi <= rsiOs && bbPos <= 20) {
      decision = "yes";
      chosenProb = fairProbYes;
      chosenAsk = yes_ask;
      reason = `Híbrido Reversión UP (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%)`;
    } else if (rsi >= rsiOb && bbPos >= 80) {
      decision = "no";
      chosenProb = 1 - fairProbYes;
      chosenAsk = no_ask;
      reason = `Híbrido Reversión DOWN (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%)`;
    } else if (ema5 > ema15 && chg3m > 0.08 && volRatio >= 1.1) {
      decision = "yes";
      chosenProb = fairProbYes;
      chosenAsk = yes_ask;
      reason = `Híbrido Tendencia UP (3m=${chg3m.toFixed(2)}%, Vol=${volRatio.toFixed(1)}x)`;
    } else if (ema5 < ema15 && chg3m < -0.08 && volRatio >= 1.1) {
      decision = "no";
      chosenProb = 1 - fairProbYes;
      chosenAsk = no_ask;
      reason = `Híbrido Tendencia DOWN (3m=${chg3m.toFixed(2)}%, Vol=${volRatio.toFixed(1)}x)`;
    } else {
      reason = `Híbrido esperando señal (RSI=${rsi.toFixed(1)}, Régimen=${regime})`;
    }
  }

  if ((strategy === "auto_trend" || strategy === "auto_hybrid") && (decision === "yes" || decision === "no")) {
    if ((ctx60m.bias === "yes" || ctx60m.bias === "no") && ctx60m.bias !== decision && !(rsi <= rsiOs || rsi >= rsiOb)) {
      decision = "wait";
      reason = `Bloqueado por Macro 60m (${ctx60m.label} ${ctx60m.score}%): evitando entrar contra la tendencia horaria.`;
    }
  }

  if (strategy !== "manual" && (decision === "yes" || decision === "no") && maxAtr > 0 && atrPct > maxAtr) {
    decision = "wait";
    reason = `Volatilidad extrema (ATR=${atrPct.toFixed(3)}% > ${maxAtr.toFixed(3)}%). Pausando entrada en vela brusca.`;
  }

  // Universal Winning Discipline Guards (calibrated on real LIVE Kalshi 15m trade telemetry):
  if (
    (decision === "yes" || decision === "no") &&
    strategy !== "manual" &&
    strategy !== "copilot_manual" &&
    strategy !== "endgame_safe" &&
    !isEndgameHarvest
  ) {
    // 1. Anti-Exhaustion, Anti-Band-Walk & Anti-Counter-Momentum Guard:
    //    a) Never chase YES into top Bollinger/RSI exhaustion or NO into bottom exhaustion.
    //    b) Never catch a falling knife (buying YES in TENDENCIA BAJISTA on BB<=15% band-walk when RSI > rsiOs),
    //       nor short a breakout (buying NO in TENDENCIA ALCISTA on BB>=85% band-walk when RSI < rsiOb).
    //    c) Block delayed CME 10m-lagged Yahoo bars unless backed by extra +2.5c edge and aligned with Kalshi's book (>=48c).
    if (strategy !== "chop_reversion" && strategy !== "auto_reversion") {
      const isTrueRsiOversoldYes = decision === "yes" && rsi <= rsiOs;
      const isTrueRsiOverboughtNo = decision === "no" && rsi >= rsiOb;
      const alignedMacroCheap =
        (ctx60m.bias === decision || ctx60m.bias === "wait") && chosenAsk !== null && chosenAsk <= 68;
      const maxRsiYes = alignedMacroCheap ? 76 : 72;
      const minRsiNo = alignedMacroCheap ? 24 : 28;
      const maxBbYes = alignedMacroCheap ? 94 : 90;
      const minBbNo = alignedMacroCheap ? 6 : 10;
      if (decision === "yes" && ((bbPos >= maxBbYes && rsi >= 68) || rsi >= maxRsiYes)) {
        decision = "wait";
        reason = `Filtro anti-agotamiento: evitando comprar YES en pico local (BB=${bbPos.toFixed(0)}%, RSI=${rsi.toFixed(1)}).`;
      } else if (decision === "no" && ((bbPos <= minBbNo && rsi <= 32) || rsi <= minRsiNo)) {
        decision = "wait";
        reason = `Filtro anti-agotamiento: evitando comprar NO en piso local (BB=${bbPos.toFixed(0)}%, RSI=${rsi.toFixed(1)}).`;
      } else if (decision === "yes" && regime === "TENDENCIA BAJISTA" && !isTrueRsiOversoldYes) {
        decision = "wait";
        reason = `Filtro anti-cuchillo: bloqueada compra YES contra TENDENCIA BAJISTA activa (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%).`;
      } else if (decision === "no" && regime === "TENDENCIA ALCISTA" && !isTrueRsiOverboughtNo) {
        decision = "wait";
        reason = `Filtro anti-ruptura: bloqueada compra NO contra TENDENCIA ALCISTA activa (RSI=${rsi.toFixed(1)}, BB=${bbPos.toFixed(0)}%).`;
      } else if (
        decision === "yes" &&
        !isTrueRsiOversoldYes &&
        (chg3m < -0.05 * atrScale || (ema5 < ema15 * 0.9996 && chg3m < -0.01 * atrScale))
      ) {
        decision = "wait";
        reason = `Filtro de impulso corto: bloqueada compra YES contra caída local (3m=${chg3m.toFixed(2)}%, EMA5<EMA15).`;
      } else if (
        decision === "no" &&
        !isTrueRsiOverboughtNo &&
        (chg3m > 0.05 * atrScale || (ema5 > ema15 * 1.0004 && chg3m > 0.01 * atrScale))
      ) {
        decision = "wait";
        reason = `Filtro de impulso corto: bloqueada compra NO contra subida local (3m=${chg3m.toFixed(2)}%, EMA5>EMA15).`;
      } else if (dataIntegrityBlocked) {
        decision = "wait";
        reason = `Protección de integridad de datos: feed spot externo no disponible y velas con ${candleLagSec}s de retraso en ${asset}; entrada bloqueada.`;
      } else if (hasDelayedExchangeBars && chosenAsk !== null) {
        const selEdgeLag = decision === "yes" ? edgeYes : edgeNo;
        if (selEdgeLag < minEdge + 2.5 || chosenAsk < 48) {
          decision = "wait";
          reason = `Protección feed diferido (${Math.round(candleLagSec / 60)}m lag en ${asset}): se exige libro a favor (≥48¢) y +EV ≥ +${(minEdge + 2.5).toFixed(1)}¢.`;
        }
      }
    }

    // 1b. Asymmetric Risk/Reward Ceiling Guard:
    //     Never pay >76c on TP/SL strategies where SL exceeds realistic upside to 95c!
    if ((decision === "yes" || decision === "no") && chosenAsk !== null) {
      const cfgTp = Math.trunc(Number(cfg.tp_cents ?? 0));
      const cfgSl = Math.trunc(Number(cfg.sl_cents ?? 0));
      if ((cfgTp > 0 || cfgSl > 0) && chosenAsk > 76) {
        decision = "wait";
        reason = `Protección R:R asimétrico: bloqueada compra cara @ ${chosenAsk}¢ (techo 76¢ fuera de Endgame para evitar arriesgar -${cfgSl || 14}¢ por poco margen).`;
      } else if (cfgSl >= 14 && chosenAsk > 95 - Math.round(cfgSl * 0.9)) {
        const rrCap = 95 - Math.round(cfgSl * 0.9);
        decision = "wait";
        reason = `Protección R:R: Ask ${chosenAsk}¢ supera tope rentable ${rrCap}¢ frente a SL -${cfgSl}¢.`;
      }
    }

    // 2. Late-Round Strike Consolidation & Terminal Gamma Whip-Saw Guard:
    //    a) Never buy the losing side of the strike in the final 6 minutes.
    //    b) On TP/SL strategies (sl_cents > 0), keep deep BTC/ETH operable down to 2.8m (seamless handoff to Pre-Endgame <=3.55m),
    //       while keeping US Indices at 3.8m and thin altcoins/commodities at 4.5m.
    const sUpGamma = String(series_ticker || "").trim().toUpperCase();
    const isDeepCryptoBenchmark = sUpGamma === "KXBTC15M" || sUpGamma === "KXETH15M";
    const isMajorIndexBenchmark = sUpGamma === "KXNDQ15M" || sUpGamma === "KXINX15M";
    const minGammaSafeMinutes = isDeepCryptoBenchmark ? 2.8 : isMajorIndexBenchmark ? 3.8 : 4.5;
    if ((decision === "yes" || decision === "no") && Number(cfg.sl_cents ?? 0) > 0 && minutes_left < minGammaSafeMinutes) {
      decision = "wait";
      reason = `Protección anti-gamma final (quedan ${minutes_left.toFixed(1)}m < ${minGammaSafeMinutes.toFixed(1)}m): bloqueada entrada TP/SL tardía para evitar barridos bruscos pre-liquidación.`;
    }
    if ((decision === "yes" || decision === "no") && minutes_left < 6.0 && target_price && yes_is_above !== null) {
      const onWinNow = decision === "yes" ? yesWinningStrike : !yesWinningStrike;
      if (!onWinNow) {
        decision = "wait";
        reason = `Protección cierre (<6m, quedan ${minutes_left.toFixed(1)}m): bloqueada compra en lado perdedor del strike (${decision.toUpperCase()}).`;
      }
    }

    // 3. Phantom Basis / Adverse-Selection Mirage Guard:
    //    Reject unrealistic model-vs-book divergences (>18c single-source/non-crypto or >21c multi-source crypto up to 74c Ask),
    //    preventing adverse-selection & feed-offset traps (#841 +20.2c @ 52c, #11548 NEAR +31.2c @ 60c, #1797 DOGE +25.6c @ 64c).
    if ((decision === "yes" || decision === "no") && chosenAsk !== null) {
      const selEdgeCheck = decision === "yes" ? edgeYes : edgeNo;
      const selSpreadCheck = decision === "yes" ? spreadYes : spreadNo;
      const isSingleSourceCrypto = seriesInfo.category === "crypto" && sourcesCount <= 1;
      const maxBelievableEdge = isSingleSourceCrypto
        ? 18
        : minutes_left < 6.5 && selSpreadCheck <= 4
        ? 18.5
        : seriesInfo.category === "crypto"
        ? 21
        : 18;
      const maxMirageAsk = seriesInfo.category === "crypto" ? 74 : 78;
      if (selEdgeCheck > maxBelievableEdge && chosenAsk <= maxMirageAsk && selSpreadCheck <= 8) {
        decision = "wait";
        reason = isSingleSourceCrypto
          ? `Filtro anti-desfase [Ref Spot] (+${selEdgeCheck.toFixed(1)}¢ > +18¢ vs Ask ${chosenAsk}¢ en ${seriesInfo.shortLabel}): 1 sola fuente diverge demasiado del libro Kalshi.`
          : `Filtro anti-selección adversa (+${selEdgeCheck.toFixed(1)}¢ vs Ask ${chosenAsk}¢): divergencia excesiva frente al libro en vivo de Kalshi.`;
      }
    }

    // 3b. Single-Source [Ref Spot] & Macro INDECISO Underdog Guard (fixes #11308/#11485/#11548 NEAR, #11317 5YRRATE @ 49c, #11256 XRP @ 41c):
    if ((decision === "yes" || decision === "no") && chosenAsk !== null) {
      const selEdgeS = decision === "yes" ? edgeYes : edgeNo;
      const isReversionEntry =
        strategy === "chop_reversion" ||
        reason.includes("REVERSIÓN") ||
        (decision === "yes" && (rsi <= rsiOs || bbPos <= 18)) ||
        (decision === "no" && (rsi >= rsiOb || bbPos >= 82));
      const ssMacroCheck = evaluateSingleSourceAndMacroGuard({
        category: seriesInfo.category,
        shortLabel: seriesInfo.shortLabel,
        sourcesCount,
        edgeCents: selEdgeS,
        askCents: chosenAsk,
        macroBias: ctx60m.bias,
        isReversion: isReversionEntry,
        isEndgame: isEndgameHarvest,
      });
      if (!ssMacroCheck.allowed) {
        decision = "wait";
        reason = ssMacroCheck.reasonEs;
      }
    }

    // 4. Model Consensus & Mean-Reversion OU Front-Contradiction Guard (fixes KXNEAR15M #1738 flash-wick trap):
    if ((decision === "yes" || decision === "no") && chosenAsk !== null && probModels) {
      const consensusCheck = evaluateModelConsensusGuard({
        side: decision,
        askCents: chosenAsk,
        probModels,
        strategy,
        isEndgame: isEndgameHarvest,
      });
      if (!consensusCheck.allowed) {
        decision = "wait";
        reason = consensusCheck.reasonEs;
      }
    }
  }

  // Dual-Mode Autonomous Endgame Block Harvester (ALWAYS active across ALL configurations):
  // Whenever mid-round strategies are waiting or blocked inside the final 2.65m..0.65m window,
  // automatically capture high-cushion winning blocks (80c..94c -> 100c, 0c settlement fee, 0ms AI delay)!
  if (
    decision === "wait" &&
    strategy !== "endgame_safe" &&
    !copilotEndgameOnly &&
    activeEndgameSignal.side &&
    activeEndgameSignal.ask !== null
  ) {
    decision = activeEndgameSignal.side;
    chosenProb = activeEndgameSignal.prob;
    chosenAsk = activeEndgameSignal.ask;
    confluenceScore = 6;
    isEndgameHarvest = true;
    isPreEndgameDiscount = Boolean(activeEndgameSignal.isPreEndgameDiscount);
    endgameCushionAtr = activeEndgameSignal.cushionAtr;
    reason = activeEndgameSignal.reason;
  }

  if ((decision === "yes" || decision === "no") && chosenAsk !== null && !isEndgameHarvest) {
    const selectedEdge = decision === "yes" ? edgeYes : edgeNo;
    if (strategy !== "manual" && selectedEdge < minEdge) {
      decision = "wait";
      reason = `Señal descartada: edge estimado ${selectedEdge >= 0 ? "+" : ""}${selectedEdge.toFixed(1)}¢ por debajo del mínimo ${minEdge.toFixed(1)}¢.`;
    }
    const selectedSpread = decision === "yes" ? spreadYes : spreadNo;
    if ((decision === "yes" || decision === "no") && selectedSpread > maxSpread) {
      decision = "wait";
      reason = `Señal descartada: spread ${selectedSpread}¢ supera ${maxSpread}¢.`;
    }
    if ((decision === "yes" || decision === "no") && strategy !== "manual" && strategy !== "copilot_manual") {
      const cMinP = Math.trunc(Number(cfg.min_price_cents ?? 1));
      const cMaxP = Math.trunc(Number(cfg.max_price_cents ?? 99));
      const fase1Cap = evaluateFase1EntryPriceCap({
        minutesLeft: minutes_left,
        askCents: chosenAsk,
        maxPriceCents: cMaxP,
        isEndgame: isEndgameHarvest,
        strategy,
      });
      if (chosenAsk < cMinP || chosenAsk > cMaxP) {
        decision = "wait";
        reason = `Señal descartada: Ask ${chosenAsk}¢ fuera de rango (${cMinP}¢–${cMaxP}¢).`;
      } else if (fase1Cap.blocked) {
        decision = "wait";
        reason = fase1Cap.reasonEs;
      }
    }
    if ((decision === "yes" || decision === "no") && strategy !== "manual" && strategy !== "copilot_manual") {
      const flowGate = evaluateOrderbookFlowGate({
        side: decision,
        askCents: chosenAsk,
        edgeCents: selectedEdge,
        minEdgeCents: minEdge,
        flow: orderbookFlow,
      });
      if (flowGate.blocked && flowGate.blockReason) {
        decision = "wait";
        reason = flowGate.blockReason;
      } else if (flowGate.confluenceBonus > 0) {
        confluenceScore = Math.min(6, confluenceScore + flowGate.confluenceBonus);
        reason = `${reason}${flowGate.reasonSuffix}`;
      }
    }
    if ((decision === "yes" || decision === "no") && strategy !== "manual" && strategy !== "copilot_manual" && minutes_left > 12.5) {
      const earlyGuard = evaluateEarlyOpeningGuard({
        side: decision,
        minutesLeft: minutes_left,
        spreadCents: selectedSpread,
        maxSpreadCents: maxSpread,
        price,
        targetPrice: target_price,
        yesIsAbove: yes_is_above,
        atrPct,
        atrScale,
        ema5,
        ema15,
        prevCandleClose: candles.length >= 2 ? candles[candles.length - 2].close : null,
        macroBias: ctx60m.bias,
      });
      if (!earlyGuard.allowed && earlyGuard.reason) {
        decision = "wait";
        reason = earlyGuard.reason;
      }
    }
  }

  let mlFilterBlocked = false;
  let mlFilterReason: string | null = null;
  if (
    (decision === "yes" || decision === "no") &&
    chosenAsk !== null &&
    !isEndgameHarvest &&
    strategy !== "endgame_safe" &&
    strategy !== "manual" &&
    strategy !== "copilot_manual" &&
    mlConsensus.blendApplied
  ) {
    const mlGate = evaluateLocalMlEvFilter({
      side: decision,
      mlProbYes: mlRawProbYes,
      askCents: chosenAsk,
      feeCents: decision === "yes" ? feeYes : feeNo,
      mlEnabled: true,
      isEndgameHarvest,
    });
    if (!mlGate.allowed && mlGate.reason) {
      mlFilterBlocked = true;
      mlFilterReason = mlGate.reason;
      decision = "wait";
      reason = mlGate.reason;
    }
  }

  if (!target_price || target_price <= 0 || yes_is_above === null) {
    decision = "wait";
    reason = "Strike o dirección YES (above/below) no verificable; se bloquea la entrada por seguridad.";
  } else if (price > 0) {
    // Basis Sanity Guard: protects non-crypto / spot-vs-strike references if feed ever diverges abnormally from Kalshi's book
    const basisDiffPct = Math.abs(price - target_price) / target_price;
    const mktMidYes =
      yes_ask !== null && yes_bid !== null ? (yes_ask + yes_bid) / 2 : yes_ask ?? yes_bid ?? null;
    const spotSaysYes = yes_is_above === false ? price < target_price : price > target_price;
    const bookStronglyDisagrees =
      mktMidYes !== null && ((spotSaysYes && mktMidYes <= 26) || (!spotSaysYes && mktMidYes >= 74));
    if (basisDiffPct > seriesInfo.maxBasisPct && (bookStronglyDisagrees || basisDiffPct > seriesInfo.maxBasisPct * 2.5)) {
      decision = "wait";
      reason = `Protección anti-desfase de referencia (${seriesInfo.shortLabel} spot vs strike difiere ${(basisDiffPct * 100).toFixed(2)}%): entrada pausada por seguridad.`;
    } else if (
      (decision === "yes" || decision === "no") &&
      chosenAsk !== null &&
      !isEndgameHarvest &&
      strategy !== "manual" &&
      strategy !== "copilot_manual"
    ) {
      const basisContangoCheck = evaluateSpotVsBookBasisGuard({
        category: seriesInfo.category,
        shortLabel: seriesInfo.shortLabel,
        side: decision,
        price,
        targetPrice: target_price,
        yesIsAbove: yes_is_above,
        atrPct,
        atrScale,
        askCents: chosenAsk,
        isEndgame: isEndgameHarvest,
      });
      if (!basisContangoCheck.allowed) {
        decision = "wait";
        reason = basisContangoCheck.reasonEs;
      }
    }
  }
  if (decision === "yes" && (yes_ask === null || yes_ask < 1 || yes_ask > 99)) {
    decision = "wait";
    reason = "Ask YES no disponible o inválido.";
  }
  if (decision === "no" && (no_ask === null || no_ask < 1 || no_ask > 99)) {
    decision = "wait";
    reason = "Ask NO no disponible o inválido.";
  }

  let kalshiTruthSizeMult = 1.0;
  if (
    (decision === "yes" || decision === "no") &&
    strategy !== "manual" &&
    strategy !== "copilot_manual"
  ) {
    const truthGate = evaluateKalshiTruthGate({
      ref: kalshiRef,
      proposedSide: decision,
      isEndgame: isEndgameHarvest,
    });
    if (!truthGate.allowed) {
      decision = "wait";
      reason = `[VERDAD KALSHI · ${truthGate.vetoCode}] ${truthGate.reasonEs}`;
    } else if (truthGate.sizeMultiplier > 0 && truthGate.sizeMultiplier < 1) {
      kalshiTruthSizeMult = truthGate.sizeMultiplier;
    }
  }

  const baseContracts = Math.trunc(Number(cfg.contracts_per_trade ?? 3));
  const useKelly = Boolean(Number(cfg.use_kelly ?? 1));
  const sizingMode = (cfg.sizing_mode || "pct_balance") as SizingMode;
  const profileRiskMult = getActiveProfileRiskMult(cfg);
  const previewSide: "yes" | "no" = edgeYes >= edgeNo ? "yes" : "no";
  const previewAsk = Math.max(1, Math.min(99, Math.trunc(Number((previewSide === "yes" ? yes_ask : no_ask) || 50))));
  const previewFairProb = Math.min(
    0.96,
    Math.max(
      previewSide === "yes" ? fairProbYes : 1 - fairProbYes,
      previewAsk / 100 + Math.max(0.06, Number(cfg.min_edge_cents ?? 6) / 100 + 0.02)
    )
  );
  const previewSizing = computeDynamicPositionSize({
    sizingMode,
    orderSizePct: Number(cfg.order_size_pct ?? 4),
    orderSizeUsd: Number(cfg.order_size_usd ?? 100),
    contractsPerTrade: baseContracts,
    maxOrderUsd: Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
    useKelly,
    kellyFraction: Number(cfg.kelly_fraction ?? 0.25),
    fairProb: previewFairProb,
    priceCents: previewAsk,
    balanceUsd: balance_usd,
    remainingDailyUsd: remaining_daily_usd,
    profileRiskMult,
  });

  const endgameQualityBase = computeEndgameQualityBankrollPct({
    cushionAtr: endgameCushionAtr > 0 ? endgameCushionAtr : 2.6,
    askCents: chosenAsk || 91,
  });
  const endgameQualityPreview = applyEndgameSizeMultiplier(endgameQualityBase, cfg.endgame_size_mult, {
    isPreEndgame: isPreEndgameDiscount,
    isBasisProne: seriesInfo.category !== "crypto",
    baseOrderSizePct: Number(cfg.order_size_pct ?? 4),
  });
  const effUseKellyForSignal = isEndgameHarvest ? false : useKelly;
  const dynamicSizing =
    (decision === "yes" || decision === "no") && chosenAsk
      ? computeDynamicPositionSize({
          sizingMode: isEndgameHarvest && balance_usd !== null && balance_usd > 0 ? "pct_balance" : sizingMode,
          orderSizePct:
            isEndgameHarvest && balance_usd !== null && balance_usd > 0
              ? endgameQualityPreview.orderSizePct
              : Number(cfg.order_size_pct ?? 4),
          orderSizeUsd: Number(cfg.order_size_usd ?? 100),
          contractsPerTrade: baseContracts,
          maxOrderUsd:
            isEndgameHarvest && balance_usd !== null && balance_usd > 0
              ? Math.min(
                  Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
                  Number((balance_usd * (endgameQualityPreview.maxCapPct / 100)).toFixed(2))
                )
              : Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
          useKelly: effUseKellyForSignal,
          kellyFraction: Number(cfg.kelly_fraction ?? 0.25),
          fairProb: chosenProb,
          priceCents: chosenAsk,
          balanceUsd: balance_usd,
          remainingDailyUsd: remaining_daily_usd,
          aiContractsMult: isEndgameHarvest && (balance_usd === null || balance_usd <= 0) ? endgameQualityPreview.multApplied : kalshiTruthSizeMult,
          profileRiskMult: isEndgameHarvest ? 1.0 : profileRiskMult,
        })
      : previewSizing;
  const kellyContracts = dynamicSizing.contracts;

  if (effUseKellyForSignal && strategy !== "manual" && (decision === "yes" || decision === "no") && chosenAsk && kellyContracts < 1) {
    decision = "wait";
    reason = `Kelly fraccional sugiere 0 contratos para este margen (${reason})`;
  }

  const srcTag =
    sourcesCount > 1
      ? ` [Ref ${sourcesCount} fuentes]`
      : sourcesCount === 1
      ? ` [Ref ${seriesInfo.category === "crypto" ? "Spot" : "Live"}]`
      : "";
  const pDec = pDecSeries;

  const qdiSide: "yes" | "no" =
    decision === "yes" || decision === "no"
      ? decision
      : edgeYes >= edgeNo
      ? "yes"
      : "no";
  const qdiFairSideProb =
    qdiSide === "yes"
      ? Number(fairYesCents ?? 50) / 100
      : Number(fairNoCents ?? 50) / 100;
  const qdiEdgeCents = qdiSide === "yes" ? Number(edgeYes ?? 0) : Number(edgeNo ?? 0);
  const quantDecision = evaluateQuantDecisionIntelligence({
    side: qdiSide,
    spotPrice: price,
    targetPrice: target_price,
    yesIsAbove: yes_is_above,
    minutesLeft: Number(effMinutesLeft || 0),
    yesBid: yes_bid,
    yesAsk: yes_ask,
    noBid: no_bid,
    noAsk: no_ask,
    fairSideProb: qdiFairSideProb,
    edgeCents: qdiEdgeCents,
    minEdgeCents: resolveUnifiedMinEdgeCents(cfg, { isMaker: useMakerEdge }),
    candles,
    atrPct,
    obiImbalance: orderbookFlow?.obi ?? null,
    isEndgame: isEndgameHarvest,
    isWeekendOverreaction: strategy === "weekend_overreaction",
  });

  return {
    asset,
    price: roundTo(price, pDec),
    ema5: roundTo(ema5, pDec),
    ema15: roundTo(ema15, pDec),
    rsi: roundTo(rsi, 1),
    chg_3m_pct: roundTo(chg3m, 2),
    chg_15m_pct: roundTo(chg15m, 2),
    decision,
    target_price: target_price != null && Number.isFinite(target_price) && target_price > 0 ? target_price : null,
    reason: `${reason}${srcTag}`,
    minutes_left: roundTo(Math.max(0, Number(effMinutesLeft || 0)), 2),
    yes_ask,
    no_ask,
    yes_bid,
    no_bid,
    fair_yes_cents: fairYesCents,
    fair_no_cents: fairNoCents,
    chosen_prob: roundTo(chosenProb, 4),
    edge_yes_cents: edgeYes,
    edge_no_cents: edgeNo,
    atr_pct: roundTo(atrPct, 3),
    bb_pos: roundTo(bbPos, 1),
    vwap: roundTo(vwap, pDec),
    vol_ratio: roundTo(volRatio, 2),
    regime,
    day_volatility_pct: dayVolatilityPct,
    day_volatility_sample_minutes: chicagoDayCandles.length,
    confluence_score: Math.max(0, Math.min(6, Math.trunc(confluenceScore))),
    spread_cents: spreadCents,
    spot_sources_count: sourcesCount,
    kelly_contracts: kellyContracts,
    sizing_target_usd: dynamicSizing.targetUsd,
    sizing_mode: dynamicSizing.sizingMode,
    sizing_capped_by: dynamicSizing.cappedBy,
    macro_60m_label: ctx60m.label,
    macro_60m_score: ctx60m.score,
    phase_tp_cents: isEndgameHarvest ? 0 : phTp,
    phase_sl_cents: isEndgameHarvest ? 0 : phSl,
    phase_label: isEndgameHarvest ? "ENDGAME BLOQUE 15M" : phLbl,
    is_endgame_harvest: isEndgameHarvest,
    is_pre_endgame_discount: isPreEndgameDiscount,
    endgame_cushion_atr: roundTo(endgameCushionAtr, 2),
    yes_is_above,
    kalshi_ref: kalshiRef,
    orderbook_flow: orderbookFlow,
    prob_models: probModels,
    ml_features: mlFeatures,
    ml_local_prob_yes: mlRawProbYes,
    ml_model_active: mlConsensus.blendApplied,
    ml_filter_blocked: mlFilterBlocked,
    ml_filter_reason: mlFilterReason,
    quant_decision: quantDecision,
    ai_prediction: aiPrediction,
    candles_tail: candles.slice(-30),
  };
}

export interface ConfluenceScoreParams {
  edgeYes: number;
  edgeNo: number;
  minEdge: number;
  spreadYes: number;
  spreadNo: number;
  maxSpread: number;
  price: number;
  vwap: number;
  ema5: number;
  ema15: number;
  rsi: number;
  rsiOb: number;
  rsiOs: number;
  bbPos: number;
  chg3m: number;
  atrPct: number;
  minAtr: number;
  maxAtr: number;
  volRatio: number;
  macroBias: "yes" | "no" | "wait";
  yesWinningStrike: boolean;
}

/**
 * Universal real-time 6-factor quantitative confluence score (0..6) evaluated
 * continuously for the highest-EV side regardless of the active strategy mode.
 */
export function computeConfluenceScore(p: ConfluenceScoreParams): number {
  const bestSide: "yes" | "no" = p.edgeYes >= p.edgeNo ? "yes" : "no";
  const bestEdge = bestSide === "yes" ? p.edgeYes : p.edgeNo;
  const bestSpread = bestSide === "yes" ? p.spreadYes : p.spreadNo;

  let score = 0;

  // 1. Net +EV Edge meets configured minimum threshold
  if (bestEdge >= p.minEdge) score += 1;

  // 2. Short-term micro-trend / VWAP structure aligned with best side
  if (bestSide === "yes" ? (p.ema5 > p.ema15 || p.price >= p.vwap) : (p.ema5 < p.ema15 || p.price <= p.vwap)) {
    score += 1;
  }

  // 3. Macro 60m directional bias aligned with best side
  if (p.macroBias === bestSide) score += 1;

  // 4. Momentum / RSI-Bollinger support (either mean-reversion extreme or aligned impulse)
  if (
    bestSide === "yes"
      ? (p.rsi <= p.rsiOs || p.bbPos <= 22 || p.chg3m > 0.04)
      : (p.rsi >= p.rsiOb || p.bbPos >= 78 || p.chg3m < -0.04)
  ) {
    score += 1;
  }

  // 5. Healthy volatility band & tight orderbook spread
  const atrHealthy = p.atrPct >= p.minAtr && (p.maxAtr <= 0 || p.atrPct <= p.maxAtr);
  const spreadHealthy = bestSpread <= p.maxSpread;
  if (atrHealthy && spreadHealthy) score += 1;

  // 6. Strike position advantage OR volume expansion confirmation
  const onWinningSide = bestSide === "yes" ? p.yesWinningStrike : !p.yesWinningStrike;
  if (onWinningSide || p.volRatio >= 1.15) score += 1;

  return Math.max(0, Math.min(6, score));
}

/**
 * Golden Rule #1 Whitelist for ~1:30 Endgame Block Harvesting:
 * ONLY deep-book, zero-contango major benchmarks with live multi-source/cash pricing!
 * Strictly EXCLUDES:
 * - All 5 Yahoo-priced Forex pairs (`KXAUDUSD15M`, `KXEURUSD15M`, `KXUSDCAD15M`, `KXGBPUSD15M`, `KXUSDJPY15M`)
 *   because single-source Yahoo FX indicative quotes carry pip/feed basis vs Kalshi's official FX fix (fixes #11372 KXAUDUSD15M -$50.03).
 * - All 6 Commodities (`KXGOLD15M` GC=F, `KXSILVER15M` SI=F, `KXWTI15M` CL=F, `KXBRENT15M` BZ=F, `KXNATGAS15M` NG=F, `KXCOPPER15M` HG=F)
 *   because front-month futures contango + 10m CME exchange delay fabricate fake +10x ATR cushions (e.g. #1080 Gold -$24.32).
 * - All thin/whip-saw Altcoins (`KXNEAR15M`, `KXDOGE15M`, `KXHYPE15M`, `KXZEC15M`, `KXBNB15M`, `KXSOL15M`, `KXXRP15M`, `KXADA15M`, `KXBCH15M`, `KXTON15M`).
 * - Treasury Yield index proxies (`KX10YRRATE15M`, `KX30YRRATE15M`, `KX2YRRATE15M`, `KX5YRRATE15M`).
 */
export const ENDGAME_ELITE_SERIES: ReadonlySet<string> = new Set<string>([
  "KXBTC15M",
  "KXETH15M",
  "KXINX15M",
  "KXNDQ15M",
]);

export const ENDGAME_MIN_TOP3_BOOK_CONTRACTS = 35;

export function isEndgameEliteSeries(seriesTicker: string): boolean {
  return ENDGAME_ELITE_SERIES.has(String(seriesTicker || "").trim().toUpperCase());
}

export interface EndgameHarvestParams {
  seriesTicker?: string;
  price: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  minutesLeft: number;
  atrPct: number;
  atrScale?: number;
  chg3mPct: number;
  yesAsk: number | null;
  noAsk: number | null;
  spreadYes: number;
  spreadNo: number;
  maxSpread: number;
  fairProbYes: number;
  isBasisProneFeed?: boolean;
  hasDelayedBars?: boolean;
  spotSourcesCount?: number;
  strictGoldenRules?: boolean;
  prevCandleClose?: number | null;
  minMinutesLeft?: number;
  maxMinutesLeft?: number;
  minPriceCents?: number;
  maxPriceCents?: number;
  priceDecimals?: number;
}

export interface EndgameHarvestResult {
  side: "yes" | "no" | null;
  ask: number | null;
  prob: number;
  netYieldCents: number;
  cushionAtr: number;
  reason: string;
}

/**
 * Evaluates late-round 15-minute settlement harvesting ("Bloque Casi Ganado" / Endgame):
 * Enforces the 4 Golden Rules when `strictGoldenRules` / `seriesTicker` are active:
 * 1) Only deep-book, zero-contango major benchmarks (`ENDGAME_ELITE_SERIES`: BTC/ETH multi-source BRTI, S&P/NDQ cash) with live non-delayed bars.
 * 2) ~1:30 closing window (40s..115s) with >= 2.5x ATR real cushion over Target + prior 1m bar confirmation.
 * 3) Orderbook Ask strictly in 89c..94c (spread <= 4c) so Kalshi's live market confirms the block is decided.
 * 4) Sized at 10%–15% (12% optimal) of balance using 0c-sweep IOC verified against Top-3 book depth.
 */
export function evaluateEndgameBlockHarvest(p: EndgameHarvestParams): EndgameHarvestResult {
  const mLeft = Number(p.minutesLeft || 0);
  const secsLeft = Math.round(mLeft * 60);
  if (p.seriesTicker) {
    const sUp = String(p.seriesTicker).trim().toUpperCase();
    if (!isEndgameEliteSeries(sUp)) {
      return {
        side: null,
        ask: null,
        prob: 0.5,
        netYieldCents: 0,
        cushionAtr: 0,
        reason: `Endgame Seguro bloqueado en ${sUp}: reservado a benchmarks profundos sin desfase (BTC, ETH, S&P/NDQ; Forex/Commodities/Altcoins excluidos).`,
      };
    }
    if (
      (sUp === "KXBTC15M" || sUp === "KXETH15M") &&
      p.spotSourcesCount !== undefined &&
      p.spotSourcesCount < 2
    ) {
      return {
        side: null,
        ask: null,
        prob: 0.5,
        netYieldCents: 0,
        cushionAtr: 0,
        reason: `Endgame Seguro bloqueado en ${sUp}: requiere consenso multi-fuente BRTI (≥2 fuentes; actual ${p.spotSourcesCount}).`,
      };
    }
  }
  if (p.hasDelayedBars) {
    return {
      side: null,
      ask: null,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr: 0,
      reason: `Endgame Seguro bloqueado: feed externo con retraso de bolsa; nunca operar cierre con cotización diferida.`,
    };
  }
  const defaultMinM = p.strictGoldenRules ? 0.65 : 0.4;
  const defaultMaxM = p.strictGoldenRules ? 1.92 : 3.0;
  const winMin = Math.max(0.3, Number(p.minMinutesLeft ?? defaultMinM));
  const winMax = Math.min(3.2, Math.max(winMin + 0.2, Number(p.maxMinutesLeft ?? defaultMaxM)));
  if (mLeft > winMax) {
    return {
      side: null,
      ask: null,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr: 0,
      reason: `Endgame Seguro: esperando ventana ~1:30 (${Math.round(winMax * 60)}s–${Math.round(winMin * 60)}s). Faltan ${secsLeft}s.`,
    };
  }
  if (mLeft < winMin) {
    return {
      side: null,
      ask: null,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr: 0,
      reason: `Endgame Seguro: últimos ${secsLeft}s (<${Math.round(winMin * 60)}s), bloqueado antes del cierre.`,
    };
  }
  if (!p.targetPrice || p.targetPrice <= 0 || p.price <= 0 || p.yesIsAbove === null) {
    return {
      side: null,
      ask: null,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr: 0,
      reason: "Endgame Seguro: strike o dirección no verificable.",
    };
  }

  const atrScale = Math.max(0.2, Number(p.atrScale ?? 1.0));
  const distUsd = Math.abs(p.price - p.targetPrice);
  const effAtrPct = Math.max(p.atrPct, 0.025 * atrScale);
  const atrUsd = (effAtrPct / 100) * p.price;
  const cushionAtr = atrUsd > 0 ? distUsd / atrUsd : 0;

  // Golden Rule #2: >= 2.5x ATR real cushion over Target when strictGoldenRules is enabled
  const reqAtrMult = p.strictGoldenRules ? 2.5 : mLeft > 1.8 ? 2.4 : 1.9;
  const minPctFloor = (p.strictGoldenRules ? 0.0012 : mLeft > 1.8 ? 0.0012 : 0.0009) * Math.max(0.45, atrScale);
  const minSafeDist = Math.max(reqAtrMult * atrUsd, p.price * minPctFloor);

  const aboveTarget = p.price > p.targetPrice;
  const winSide: "yes" | "no" = p.yesIsAbove ? (aboveTarget ? "yes" : "no") : aboveTarget ? "no" : "yes";
  const winAsk = winSide === "yes" ? p.yesAsk : p.noAsk;
  const winSpread = winSide === "yes" ? p.spreadYes : p.spreadNo;
  const defaultMinPx = p.strictGoldenRules ? 89 : 80;
  const cMin = Math.max(p.strictGoldenRules ? 89 : 75, Math.trunc(Number(p.minPriceCents ?? defaultMinPx)));
  const cMax = Math.min(p.strictGoldenRules ? 94 : 96, Math.trunc(Number(p.maxPriceCents ?? 94)));
  const pDec = p.priceDecimals ?? (p.price < 10 ? 4 : 2);

  if (distUsd < minSafeDist) {
    return {
      side: null,
      ask: winAsk,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr,
      reason: `Endgame Seguro (${secsLeft}s): colchón insuficiente (${distUsd.toFixed(pDec)} < ${minSafeDist.toFixed(pDec)} · ${cushionAtr.toFixed(1)}x/${reqAtrMult.toFixed(1)}x ATR).`,
    };
  }

  // Confirm prior 1m bar was ALSO on the winning side (blocks single-tick spike mirages) and 3m momentum isn't pulling back
  if (p.prevCandleClose != null && p.prevCandleClose > 0) {
    const prevAbove = p.prevCandleClose > p.targetPrice;
    if (prevAbove !== aboveTarget) {
      return {
        side: null,
        ask: winAsk,
        prob: 0.5,
        netYieldCents: 0,
        cushionAtr,
        reason: `Endgame Seguro (${secsLeft}s): esperando consolidación (vela previa aún cruzaba el Strike).`,
      };
    }
  }
  const adverse3mCap = p.strictGoldenRules
    ? Math.max(0.6 * effAtrPct, 0.05 * atrScale)
    : Math.max(0.75 * effAtrPct, 0.06 * atrScale);
  const adverse3mPct = aboveTarget ? Math.max(0, -p.chg3mPct) : Math.max(0, p.chg3mPct);
  if (adverse3mPct > adverse3mCap) {
    return {
      side: null,
      ask: winAsk,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr,
      reason: `Endgame Seguro (${secsLeft}s): retroceso rápido hacia el Strike (${p.chg3mPct.toFixed(2)}% en 3m); pausado por seguridad.`,
    };
  }

  const effMaxSpread = Math.min(Math.max(2, p.maxSpread), p.strictGoldenRules ? 4 : 5);
  if (winSpread > effMaxSpread && winSpread > 0) {
    return {
      side: null,
      ask: winAsk,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr,
      reason: `Endgame Seguro (${secsLeft}s): spread alto (${winSpread}¢ > ${effMaxSpread}¢).`,
    };
  }
  const minBasisSafeAsk = p.isBasisProneFeed ? Math.max(cMin, p.strictGoldenRules ? 90 : 84) : cMin;
  if (winAsk === null || winAsk < minBasisSafeAsk || winAsk > cMax) {
    return {
      side: null,
      ask: winAsk,
      prob: 0.5,
      netYieldCents: 0,
      cushionAtr,
      reason: `Endgame Seguro (${secsLeft}s): ${winSide.toUpperCase()} @ ${winAsk ?? "--"}¢ fuera de banda segura (${minBasisSafeAsk}¢–${cMax}¢; el libro aún no confirma cierre seguro).`,
    };
  }

  const entryFeeCents = kalshiTakerFeeCents(winAsk);
  const netYieldCents = Number((100 - winAsk - entryFeeCents).toFixed(2));
  if (netYieldCents < 4.5) {
    return {
      side: null,
      ask: winAsk,
      prob: 0.5,
      netYieldCents,
      cushionAtr,
      reason: `Endgame Seguro (${secsLeft}s): margen neto a liquidación bajo (+${netYieldCents.toFixed(1)}¢ < +4.5¢).`,
    };
  }

  const rawSideProb = winSide === "yes" ? p.fairProbYes : 1 - p.fairProbYes;
  const calibratedEndgameProb = Math.min(0.985, Math.max(rawSideProb, Math.min(0.97, (winAsk + 4) / 100)));

  return {
    side: winSide,
    ask: winAsk,
    prob: Number(calibratedEndgameProb.toFixed(4)),
    netYieldCents,
    cushionAtr,
    reason: `CIERRE SEGURO BLOQUE 15M [${secsLeft}s] -> ${winSide.toUpperCase()} @ ${winAsk}¢ -> Cobro 100¢ (+${netYieldCents.toFixed(1)}¢ netos · $0 fee salida) | Ventaja +${cushionAtr.toFixed(1)}x ATR sobre Target`,
  };
}

export interface ModelConsensusGuardInput {
  side: "yes" | "no";
  askCents: number;
  probModels: {
    gbm_classic?: number;
    parkinson_drift?: number;
    student_t_jumps?: number;
    mean_reversion_ou?: number;
    ensemble?: number;
    model_confidence?: number;
  };
  strategy: string;
  isEndgame?: boolean;
}

export interface ModelConsensusGuardResult {
  allowed: boolean;
  code: "ok" | "exempt" | "extreme_model_disagreement" | "ou_contradicts_underdog" | "ensemble_underdog_no_edge";
  spreadPctPts: number;
  reasonEs: string;
}

/**
 * Blocks flash-wick / phantom-edge entries where the 4 core probability models violently disagree
 * (e.g. KXNEAR15M #1738: mean_reversion_ou=99% YES vs parkinson_drift=15.4% YES -> 84pp spread)
 * or where a single aggressive sub-model tries to buy an underdog (<50c) contradicted by OU / Ensemble.
 */
export function evaluateModelConsensusGuard(params: ModelConsensusGuardInput): ModelConsensusGuardResult {
  const strat = String(params.strategy || "").toLowerCase();
  if (
    params.isEndgame ||
    strat === "manual" ||
    strat === "copilot_manual" ||
    strat === "endgame_safe" ||
    strat === "chop_reversion" ||
    strat === "auto_reversion" ||
    strat === "weekend_overreaction"
  ) {
    return { allowed: true, code: "exempt", spreadPctPts: 0, reasonEs: "" };
  }

  const pm = params.probModels;
  const core = [
    Number(pm.gbm_classic ?? 0.5),
    Number(pm.parkinson_drift ?? 0.5),
    Number(pm.student_t_jumps ?? 0.5),
    Number(pm.mean_reversion_ou ?? 0.5),
  ].filter((v) => Number.isFinite(v));
  const minP = core.length ? Math.min(...core) : 0.5;
  const maxP = core.length ? Math.max(...core) : 0.5;
  const spreadPctPts = Math.round((maxP - minP) * 100);
  const conf = Number(pm.model_confidence ?? 50);

  // 1. Extreme model disagreement (e.g. >= 45 percentage points spread + low model confidence < 45%)
  if (spreadPctPts >= 45 && conf < 45) {
    return {
      allowed: false,
      code: "extreme_model_disagreement",
      spreadPctPts,
      reasonEs: `Filtro consenso de modelos: desacuerdo extremo (${spreadPctPts} pts entre modelos, conf ${conf}%) — entrada bloqueada para evitar mecha falsa.`,
    };
  }

  // 2. Direct Mean-Reversion OU front-contradiction on an underdog/coin-flip entry (<= 52c)
  const ouYes = Number(pm.mean_reversion_ou ?? 0.5);
  if (params.side === "no" && params.askCents <= 52 && ouYes >= 0.78) {
    return {
      allowed: false,
      code: "ou_contradicts_underdog",
      spreadPctPts,
      reasonEs: `Filtro consenso OU: mean_reversion_ou marca ${(ouYes * 100).toFixed(0)}% YES (alto riesgo de rebote) frente a compra NO @ ${params.askCents}¢.`,
    };
  }
  if (params.side === "yes" && params.askCents <= 52 && ouYes <= 0.22) {
    return {
      allowed: false,
      code: "ou_contradicts_underdog",
      spreadPctPts,
      reasonEs: `Filtro consenso OU: mean_reversion_ou marca ${((1 - ouYes) * 100).toFixed(0)}% NO (alto riesgo de caída) frente a compra YES @ ${params.askCents}¢.`,
    };
  }

  // 3. Ensemble floor sanity for underdog buys (< 50c): prevent a single sub-model from fabricating +20c fake edge
  const ensYes = Number(pm.ensemble ?? 0.5);
  const ensSideCents = (params.side === "yes" ? ensYes : 1 - ensYes) * 100;
  if (params.askCents < 50 && ensSideCents - params.askCents < 4.0) {
    return {
      allowed: false,
      code: "ensemble_underdog_no_edge",
      spreadPctPts,
      reasonEs: `Filtro consenso Ensemble: compra underdog ${params.side.toUpperCase()} @ ${params.askCents}¢ sin respaldo del Ensemble (${ensSideCents.toFixed(1)}¢).`,
    };
  }

  return { allowed: true, code: "ok", spreadPctPts, reasonEs: "" };
}

export interface SingleSourceAndMacroGuardInput {
  category: string;
  shortLabel: string;
  sourcesCount: number;
  edgeCents: number;
  askCents: number;
  macroBias: "yes" | "no" | "wait";
  isReversion?: boolean;
  isEndgame?: boolean;
}

export interface SingleSourceAndMacroGuardResult {
  allowed: boolean;
  code: "ok" | "single_source_ev_mirage" | "single_source_underdog" | "macro_indeciso_underdog";
  reasonEs: string;
}

/**
 * Blocks LIVE basis/feed-lag traps discovered in audit (#11308/#11485/#11548 NEAR, #11317 5YRRATE, #11256 XRP):
 * 1) Single-source crypto `[Ref Spot]` (`sourcesCount <= 1`) claiming > +18c EV is almost always feed-vs-index lag, not real edge.
 * 2) Single-source crypto `[Ref Spot]` underdog/coin-flip entries (< 52c) lack orderbook backing and blow straight into SL.
 * 3) Non-reversion underdog entries (< 52c) when 60m Macro is `INDECISO` (`macroBias === "wait"`).
 */
export function evaluateSingleSourceAndMacroGuard(
  params: SingleSourceAndMacroGuardInput
): SingleSourceAndMacroGuardResult {
  if (params.isEndgame) {
    return { allowed: true, code: "ok", reasonEs: "" };
  }
  const isSingleSourceCrypto = params.category === "crypto" && Number(params.sourcesCount || 0) <= 1;
  if (isSingleSourceCrypto && params.edgeCents > 18) {
    return {
      allowed: false,
      code: "single_source_ev_mirage",
      reasonEs: `Filtro anti-desfase [Ref Spot]: +EV irreal (+${params.edgeCents.toFixed(1)}¢ > +18¢) con 1 sola fuente en ${params.shortLabel}; probable desfase frente al índice Kalshi.`,
    };
  }
  if (isSingleSourceCrypto && params.askCents < 52) {
    return {
      allowed: false,
      code: "single_source_underdog",
      reasonEs: `Filtro [Ref Spot]: bloqueada entrada underdog (${params.askCents}¢ < 52¢) con 1 sola fuente en ${params.shortLabel}.`,
    };
  }
  const isMultiSourceCrypto = params.category === "crypto" && Number(params.sourcesCount || 0) >= 2;
  const macroIndecisoMinAsk = isMultiSourceCrypto ? 42 : 52;
  if (params.macroBias === "wait" && params.askCents < macroIndecisoMinAsk && !params.isReversion) {
    return {
      allowed: false,
      code: "macro_indeciso_underdog",
      reasonEs: `Filtro Macro INDECISO: bloqueada compra underdog (${params.askCents}¢ < ${macroIndecisoMinAsk}¢) sin tendencia 60m confirmada.`,
    };
  }
  return { allowed: true, code: "ok", reasonEs: "" };
}

export interface SpotVsBookBasisGuardInput {
  category: string;
  shortLabel: string;
  side: "yes" | "no";
  price: number;
  targetPrice: number;
  yesIsAbove: boolean;
  atrPct: number;
  atrScale?: number;
  askCents: number;
  isEndgame?: boolean;
}

export interface SpotVsBookBasisGuardResult {
  allowed: boolean;
  cushionAtr: number;
  code: "ok" | "basis_contango_offset";
  reasonEs: string;
}

/**
 * Detects permanent futures/CFD contango or feed-vs-index basis offset BEFORE entry
 * (e.g. #11679 KXBRENT15M claiming +70.43x ATR in favor while Kalshi trades 58c-63c,
 * or KX10YRRATE/KX30YRRATE claiming +7x ATR while Kalshi trades 51c-63c).
 * Mathematically, a genuine >=3.5x..6x ATR lead cannot trade at <=74c-76c on Kalshi's real book.
 */
export function evaluateSpotVsBookBasisGuard(
  params: SpotVsBookBasisGuardInput
): SpotVsBookBasisGuardResult {
  if (params.isEndgame || params.price <= 0 || params.targetPrice <= 0) {
    return { allowed: true, cushionAtr: 0, code: "ok", reasonEs: "" };
  }
  const atrScale = Math.max(0.2, Number(params.atrScale || 1.0));
  const rawDiff = params.price - params.targetPrice;
  const yesSigned = params.yesIsAbove ? rawDiff : -rawDiff;
  const signedWinDist = params.side === "yes" ? yesSigned : -yesSigned;
  const effAtrPct = Math.max(params.atrPct || 0, 0.025 * atrScale);
  const atrUsd = (effAtrPct / 100) * params.price;
  const cushionAtr = atrUsd > 0 ? signedWinDist / atrUsd : 0;

  const isBasisProne =
    params.category === "commodities" ||
    params.category === "indices" ||
    params.category === "rates" ||
    params.category === "forex";
  const maxCushionAtrForMidBook = isBasisProne ? 3.5 : 6.0;
  const maxContradictedAsk = isBasisProne ? 76 : 74;

  if (cushionAtr >= maxCushionAtrForMidBook && params.askCents <= maxContradictedAsk) {
    return {
      allowed: false,
      cushionAtr: roundTo(cushionAtr, 2),
      code: "basis_contango_offset",
      reasonEs: `Protección anti-contango/desfase (${params.shortLabel}): Spot marca +${cushionAtr.toFixed(1)}× ATR a favor pero Kalshi cotiza Ask ${params.askCents}¢; posible desfase de feed frente al índice de liquidación.`,
    };
  }
  return { allowed: true, cushionAtr: roundTo(cushionAtr, 2), code: "ok", reasonEs: "" };
}

/**
 * Fase 1 (>9.0m left) Entry Price Cap:
 * Prevents buying expensive 67¢–75¢ contracts early in the 15-minute round where routine
 * 2–3 minute pullbacks trigger Stop Loss before the contract resolves at 100¢, while allowing
 * clean 44¢–66¢ breakouts past the Strike cushion.
 */
export const FASE1_MIN_MINUTES_LEFT = 9.0;
export const FASE1_MAX_ENTRY_PRICE_CENTS = 72;

export function evaluateFase1EntryPriceCap(params: {
  minutesLeft: number;
  askCents: number;
  maxPriceCents: number;
  isEndgame: boolean;
  strategy: string;
}): { blocked: boolean; effectiveMaxCents: number; reasonEs: string } {
  const cMax = Math.max(1, Math.min(99, Math.trunc(Number(params.maxPriceCents || 99))));
  if (
    params.isEndgame ||
    params.strategy === "manual" ||
    params.strategy === "copilot_manual" ||
    params.strategy === "endgame_safe" ||
    !Number.isFinite(params.minutesLeft) ||
    params.minutesLeft <= FASE1_MIN_MINUTES_LEFT
  ) {
    return { blocked: false, effectiveMaxCents: cMax, reasonEs: "" };
  }
  const effectiveMaxCents = Math.min(cMax, FASE1_MAX_ENTRY_PRICE_CENTS);
  if (params.askCents > effectiveMaxCents) {
    return {
      blocked: true,
      effectiveMaxCents,
      reasonEs: `Tope Fase 1 (${params.minutesLeft.toFixed(1)}m rest.): Ask ${params.askCents}¢ supera el límite temprano de ${effectiveMaxCents}¢ para evitar stops prematuros.`,
    };
  }
  return { blocked: false, effectiveMaxCents, reasonEs: "" };
}



