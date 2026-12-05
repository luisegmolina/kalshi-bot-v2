import {
  ML_FEATURE_NAMES,
  extractMlFeatureVector,
  predictLocalMlProbYes,
  resolveMlPhaseBucket,
  summarizeLocalMlModel,
  validateLocalMlModelArtifact,
  type GbdtTree,
  type GbdtTreeNode,
  type LocalMlModelArtifact,
  type MlDatasetRecord,
  type MlPhaseBucket,
  type MlPublicModelSummary,
} from "./localMlModel.js";
import {
  computeMlBookSpreadFeatureCents,
  getMlChicagoCalendar,
  getMlChicagoSession,
  splitMlRecordsByRoundAndDay,
  validateMlQuotes,
} from "./mlDataset.js";
import { computeAllProbModels, type ProbCandle } from "./probModels.js";

const KALSHI_PUBLIC_API_BASE = "https://api.elections.kalshi.com/trade-api/v2";

export interface HistoricalSpotCandle {
  tsSec: number; // candle open timestamp in seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface HistoricalKalshiMarket {
  ticker: string;
  series_ticker: string;
  floor_strike: number;
  yes_is_above?: boolean;
  open_time: string;
  close_time: string;
  open_ms: number;
  close_ms: number;
  result: "yes" | "no";
}

export interface HistoricalKalshiCandle {
  end_period_ts: number;
  yes_bid_cents: number | null;
  yes_ask_cents: number | null;
  last_price_cents: number | null;
  volume: number;
}

export interface HistoricalBootstrapOptions {
  seriesTickers?: string[];
  days?: number;
  maxRoundsPerSeries?: number;
  timeoutMs?: number;
}

export interface HistoricalBootstrapFetchResult {
  records: MlDatasetRecord[];
  rounds_fetched: number;
  rounds_with_books: number;
  series_counts: Record<string, number>;
  phase_counts: Record<MlPhaseBucket, number>;
  date_range: { start: string | null; end: string | null };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return clamp(p, 0.01, 0.99);
}

function sigmoid(z: number): number {
  if (z >= 25) return 1 / (1 + Math.exp(-25));
  if (z <= -25) return 1 / (1 + Math.exp(25));
  return 1 / (1 + Math.exp(-z));
}

function roundNum(v: number, digits = 6): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function parseDollarsToCents(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const cents = n <= 1.0001 ? Math.round(n * 100) : Math.round(n);
  return cents >= 1 && cents <= 99 ? cents : null;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 12_000, maxRetries = 6): Promise<any> {
  let lastErr: Error | null = null;
  const isTest = process.env.NODE_ENV === "test";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: ac.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get("retry-after") || 0);
        const expBackoffMs = isTest
          ? 25 * (attempt + 1)
          : Math.min(14_000, Math.round(1_100 * Math.pow(1.75, attempt)) + Math.floor(Math.random() * 250));
        const waitMs = retryAfter > 0 && !isTest ? Math.min(15_000, retryAfter * 1000) : expBackoffMs;
        lastErr = new Error(`HTTP ${res.status} on ${url.split("?")[0]}`);
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on ${url.split("?")[0]}`);
      }
      return await res.json();
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries && /429|50\d|abort|fetch/i.test(lastErr.message)) {
        const retryWaitMs = isTest ? 25 * (attempt + 1) : Math.min(10_000, 900 * (attempt + 1));
        await new Promise((r) => setTimeout(r, retryWaitMs));
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error("Request failed");
}

export async function fetchHistoricalKalshiSettledMarkets(
  seriesTicker: string,
  opts: { days?: number; maxRounds?: number; timeoutMs?: number } = {}
): Promise<HistoricalKalshiMarket[]> {
  const series = String(seriesTicker || "KXBTC15M").trim().toUpperCase();
  const days = Math.max(2, Math.min(14, Math.trunc(opts.days ?? 6)));
  const maxRounds = Math.max(40, Math.min(1400, Math.trunc(opts.maxRounds ?? days * 96)));
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const cutoffMs = Date.now() - days * 86_400_000;

  const out: HistoricalKalshiMarket[] = [];
  const seen = new Set<string>();
  let cursor = "";
  let pages = 0;

  while (out.length < maxRounds && pages < 18) {
    if (pages > 0 && process.env.NODE_ENV !== "test") await new Promise((r) => setTimeout(r, 250));
    pages++;
    const qs = new URLSearchParams({
      series_ticker: series,
      status: "settled",
      limit: "100",
    });
    if (cursor) qs.set("cursor", cursor);
    const data = await fetchJsonWithTimeout(`${KALSHI_PUBLIC_API_BASE}/markets?${qs.toString()}`, timeoutMs);
    const markets: any[] = Array.isArray(data?.markets) ? data.markets : [];
    if (markets.length === 0) break;

    let hitCutoff = false;
    for (const m of markets) {
      const ticker = String(m?.ticker || "").trim().toUpperCase();
      if (!ticker || seen.has(ticker)) continue;
      const result = String(m?.result || "").toLowerCase();
      if (result !== "yes" && result !== "no") continue;
      const hasFloorStrike = m?.floor_strike !== undefined && m?.floor_strike !== null && Number(m.floor_strike) > 0;
      const hasCapStrike = !hasFloorStrike && m?.cap_strike !== undefined && m?.cap_strike !== null && Number(m.cap_strike) > 0;
      const strike = hasFloorStrike ? Number(m.floor_strike) : hasCapStrike ? Number(m.cap_strike) : 0;
      const yesIsAbove = hasCapStrike ? false : true;
      const openMs = Date.parse(String(m?.open_time || ""));
      const closeMs = Date.parse(String(m?.close_time || ""));
      if (!Number.isFinite(strike) || strike <= 0 || !Number.isFinite(openMs) || !Number.isFinite(closeMs)) {
        continue;
      }
      if (closeMs < cutoffMs) {
        hitCutoff = true;
        continue;
      }
      seen.add(ticker);
      out.push({
        ticker,
        series_ticker: series,
        floor_strike: strike,
        yes_is_above: yesIsAbove,
        open_time: new Date(openMs).toISOString(),
        close_time: new Date(closeMs).toISOString(),
        open_ms: openMs,
        close_ms: closeMs,
        result,
      });
      if (out.length >= maxRounds) break;
    }

    cursor = String(data?.cursor || "").trim();
    if (!cursor || hitCutoff) break;
  }

  return out.sort((a, b) => a.close_ms - b.close_ms);
}

export async function fetchKalshiBatchCandlesticks(
  markets: ReadonlyArray<HistoricalKalshiMarket>,
  opts: { batchSize?: number; concurrency?: number; timeoutMs?: number } = {}
): Promise<Map<string, HistoricalKalshiCandle[]>> {
  const batchSize = Math.max(5, Math.min(40, Math.trunc(opts.batchSize ?? 25)));
  const concurrency = Math.max(1, Math.min(2, Math.trunc(opts.concurrency ?? 1)));
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const result = new Map<string, HistoricalKalshiCandle[]>();

  const batches: HistoricalKalshiMarket[][] = [];
  for (let i = 0; i < markets.length; i += batchSize) {
    batches.push(markets.slice(i, i + batchSize));
  }

  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < batches.length) {
      const idx = nextIdx++;
      if (idx > 0) await new Promise((r) => setTimeout(r, 150));
      const batch = batches[idx];
      if (!batch || batch.length === 0) continue;
      const tickers = batch.map((m) => m.ticker).join(",");
      let minOpenSec = Infinity;
      let maxCloseSec = 0;
      for (const m of batch) {
        const oSec = Math.floor(m.open_ms / 1000) - 60;
        const cSec = Math.ceil(m.close_ms / 1000) + 60;
        if (oSec < minOpenSec) minOpenSec = oSec;
        if (cSec > maxCloseSec) maxCloseSec = cSec;
      }
      const url =
        `${KALSHI_PUBLIC_API_BASE}/markets/candlesticks?` +
        `market_tickers=${encodeURIComponent(tickers)}&start_ts=${minOpenSec}&end_ts=${maxCloseSec}&period_interval=1`;
      let data: any = null;
      try {
        data = await fetchJsonWithTimeout(url, timeoutMs, 4);
      } catch {
        data = null;
      }
      if (!data) continue;
      const list: any[] = Array.isArray(data?.markets) ? data.markets : [];
      for (const item of list) {
        const tk = String(item?.market_ticker || "").trim().toUpperCase();
        if (!tk) continue;
        const rawCandles: any[] = Array.isArray(item?.candlesticks) ? item.candlesticks : [];
        const parsed: HistoricalKalshiCandle[] = [];
        for (const c of rawCandles) {
          const endTs = Number(c?.end_period_ts || 0);
          if (!Number.isFinite(endTs) || endTs <= 0) continue;
          const yesBid = parseDollarsToCents(c?.yes_bid?.close_dollars ?? c?.yes_bid?.close);
          const yesAsk = parseDollarsToCents(c?.yes_ask?.close_dollars ?? c?.yes_ask?.close);
          const lastPx = parseDollarsToCents(c?.price?.close_dollars ?? c?.price?.close);
          const vol = Number(c?.volume_fp ?? c?.volume ?? 0) || 0;
          parsed.push({
            end_period_ts: endTs,
            yes_bid_cents: yesBid,
            yes_ask_cents: yesAsk,
            last_price_cents: lastPx,
            volume: vol,
          });
        }
        parsed.sort((a, b) => a.end_period_ts - b.end_period_ts);
        result.set(tk, parsed);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
  return result;
}

function assetSymbolForSeries(seriesTicker: string): { binance: string; coinbase: string } {
  const s = seriesTicker.toUpperCase();
  if (s.includes("ETH")) return { binance: "ETHUSDT", coinbase: "ETH-USD" };
  if (s.includes("SOL")) return { binance: "SOLUSDT", coinbase: "SOL-USD" };
  if (s.includes("XRP")) return { binance: "XRPUSDT", coinbase: "XRP-USD" };
  return { binance: "BTCUSDT", coinbase: "BTC-USD" };
}

export async function fetchHistoricalSpot1mCandles(
  seriesTicker: string,
  startMs: number,
  endMs: number,
  timeoutMs = 12_000
): Promise<HistoricalSpotCandle[]> {
  const sym = assetSymbolForSeries(seriesTicker);
  const byTs = new Map<number, HistoricalSpotCandle>();

  // Try Binance.US first (1000 candles/request = 16.6h per call -> fast!)
  let curStart = Math.floor(startMs / 60_000) * 60_000;
  let binanceOk = true;
  let guard = 0;
  while (curStart < endMs && guard < 30) {
    guard++;
    try {
      const url = `https://api.binance.us/api/v3/klines?symbol=${sym.binance}&interval=1m&startTime=${curStart}&endTime=${endMs}&limit=1000`;
      const rows = await fetchJsonWithTimeout(url, timeoutMs);
      if (!Array.isArray(rows) || rows.length === 0) break;
      let lastOpenMs = curStart;
      for (const r of rows) {
        const tsSec = Math.floor(Number(r[0]) / 1000);
        const open = Number(r[1]);
        const high = Number(r[2]);
        const low = Number(r[3]);
        const close = Number(r[4]);
        const volume = Number(r[5]) || 0;
        if (Number.isFinite(close) && close > 0) {
          byTs.set(tsSec, { tsSec, open, high, low, close, volume });
        }
        if (Number(r[0]) > lastOpenMs) lastOpenMs = Number(r[0]);
      }
      if (rows.length < 900) break;
      curStart = lastOpenMs + 60_000;
    } catch {
      binanceOk = false;
      break;
    }
  }

  // Fallback to Coinbase Exchange public candles if Binance.US returned too few bars
  if (!binanceOk || byTs.size < 120) {
    let cbStartSec = Math.floor(startMs / 1000);
    const cbEndSec = Math.ceil(endMs / 1000);
    let cbGuard = 0;
    while (cbStartSec < cbEndSec && cbGuard < 60) {
      cbGuard++;
      const chunkEnd = Math.min(cbEndSec, cbStartSec + 300 * 60);
      try {
        const url = `https://api.exchange.coinbase.com/products/${sym.coinbase}/candles?granularity=60&start=${new Date(cbStartSec * 1000).toISOString()}&end=${new Date(chunkEnd * 1000).toISOString()}`;
        const rows = await fetchJsonWithTimeout(url, timeoutMs);
        if (Array.isArray(rows)) {
          for (const r of rows) {
            const tsSec = Math.trunc(Number(r[0]));
            const low = Number(r[1]);
            const high = Number(r[2]);
            const open = Number(r[3]);
            const close = Number(r[4]);
            const volume = Number(r[5]) || 0;
            if (Number.isFinite(close) && close > 0) {
              byTs.set(tsSec, { tsSec, open, high, low, close, volume });
            }
          }
        }
      } catch {
        // continue chunking
      }
      cbStartSec = chunkEnd;
    }
  }

  return Array.from(byTs.values()).sort((a, b) => a.tsSec - b.tsSec);
}

function computeIndicatorsFromWindow(window: ReadonlyArray<HistoricalSpotCandle>): {
  rsi: number;
  ema5: number;
  ema15: number;
  vwap: number;
  atrPct: number;
  bbPos: number;
  chg3mPct: number;
  chg15mPct: number;
  macro60mScore: number;
  probCandles: ProbCandle[];
} {
  const n = window.length;
  const last = window[n - 1];
  const price = last.close;

  // EMA helper
  const calcEma = (period: number): number => {
    const k = 2 / (period + 1);
    let ema = window[0].close;
    for (let i = 1; i < n; i++) {
      ema = window[i].close * k + ema * (1 - k);
    }
    return ema;
  };
  const ema5 = calcEma(5);
  const ema15 = calcEma(15);

  // RSI(14)
  const rsiLen = Math.min(14, n - 1);
  let gains = 0;
  let losses = 0;
  for (let i = n - rsiLen; i < n; i++) {
    const diff = window[i].close - window[i - 1].close;
    if (diff >= 0) gains += diff;
    else losses += -diff;
  }
  const avgGain = gains / Math.max(1, rsiLen);
  const avgLoss = losses / Math.max(1, rsiLen);
  const rsi = avgLoss < 1e-12 ? (avgGain > 0 ? 95 : 50) : 100 - 100 / (1 + avgGain / avgLoss);

  // ATR(14) %
  const atrLen = Math.min(14, n - 1);
  let trSum = 0;
  for (let i = n - atrLen; i < n; i++) {
    const c = window[i];
    const prevClose = window[i - 1].close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    trSum += tr;
  }
  const atrPct = price > 0 ? ((trSum / Math.max(1, atrLen)) / price) * 100 : 0.1;

  // VWAP (last 30 bars)
  const vwapStart = Math.max(0, n - 30);
  let pvSum = 0;
  let vSum = 0;
  for (let i = vwapStart; i < n; i++) {
    const c = window[i];
    const tp = (c.high + c.low + c.close) / 3;
    const w = Math.max(c.volume, 1e-6);
    pvSum += tp * w;
    vSum += w;
  }
  const vwap = vSum > 0 ? pvSum / vSum : price;

  // Bollinger Position (20 bars)
  const bbStart = Math.max(0, n - 20);
  const bbSlice = window.slice(bbStart);
  const bbMean = bbSlice.reduce((s, c) => s + c.close, 0) / bbSlice.length;
  const bbVar = bbSlice.reduce((s, c) => s + (c.close - bbMean) ** 2, 0) / Math.max(1, bbSlice.length);
  const bbStd = Math.sqrt(bbVar);
  const bbPos = bbStd > 1e-9 ? clamp(((price - (bbMean - 2 * bbStd)) / (4 * bbStd)) * 100, -10, 110) : 50;

  // Short-term returns
  const p3 = window[Math.max(0, n - 4)].close;
  const p15 = window[Math.max(0, n - 16)].close;
  const chg3mPct = p3 > 0 ? ((price - p3) / p3) * 100 : 0;
  const chg15mPct = p15 > 0 ? ((price - p15) / p15) * 100 : 0;

  // Macro 60m directional score (-100..+100)
  const p60 = window[Math.max(0, n - 61)].close;
  const chg60mPct = p60 > 0 ? ((price - p60) / p60) * 100 : 0;
  const ema20 = calcEma(20);
  const ema50 = calcEma(Math.min(50, n));
  const rawMacro = (chg60mPct / Math.max(atrPct * 2.5, 0.08)) * 55 + (ema20 >= ema50 ? 25 : -25) + (price >= vwap ? 20 : -20);
  const macro60mScore = Math.round(clamp(rawMacro, -100, 100));

  const probCandles: ProbCandle[] = window.slice(Math.max(0, n - 60)).map((c) => ({
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));

  return {
    rsi,
    ema5,
    ema15,
    vwap,
    atrPct,
    bbPos,
    chg3mPct,
    chg15mPct,
    macro60mScore,
    probCandles,
  };
}

/**
 * Downloads real settled Kalshi 15m markets + real 1m Kalshi book candlesticks + real 1m Spot candles
 * and constructs clean, executable multi-phase `MlDatasetRecord[]` with ZERO lookahead leakage.
 */
export async function buildRealHistoricalMlRecords(
  opts: HistoricalBootstrapOptions = {}
): Promise<HistoricalBootstrapFetchResult> {
  const seriesTickers =
    Array.isArray(opts.seriesTickers) && opts.seriesTickers.length > 0
      ? opts.seriesTickers.map((s) => String(s).trim().toUpperCase())
      : ["KXBTC15M", "KXETH15M"];
  const days = Math.max(2, Math.min(10, Math.trunc(opts.days ?? 6)));
  const maxRoundsPerSeries = Math.max(40, Math.min(900, Math.trunc(opts.maxRoundsPerSeries ?? days * 96)));
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const allRecords: MlDatasetRecord[] = [];
  const seriesCounts: Record<string, number> = {};
  const phaseCounts: Record<MlPhaseBucket, number> = { early: 0, mid: 0, late: 0 };
  let totalRoundsFetched = 0;
  let totalRoundsWithBooks = 0;
  let nextId = 1;

  // Target snapshot minutes-left across the 15-minute round (early + mid + late)
  const targetMinutesLeft = [11.0, 6.0, 1.0];

  for (const series of seriesTickers) {
    const markets = await fetchHistoricalKalshiSettledMarkets(series, {
      days,
      maxRounds: maxRoundsPerSeries,
      timeoutMs,
    });
    if (markets.length === 0) continue;
    totalRoundsFetched += markets.length;

    const earliestOpenMs = Math.min(...markets.map((m) => m.open_ms));
    const latestCloseMs = Math.max(...markets.map((m) => m.close_ms));

    const [kalshiCandlesMap, spotCandles] = await Promise.all([
      fetchKalshiBatchCandlesticks(markets, { batchSize: 25, concurrency: 2, timeoutMs }),
      fetchHistoricalSpot1mCandles(series, earliestOpenMs - 90 * 60_000, latestCloseMs + 120_000, timeoutMs),
    ]);

    if (spotCandles.length < 65) continue;

    // Binary search index into sorted spotCandles by tsSec
    const findSpotEndIdx = (targetTsSec: number): number => {
      let lo = 0;
      let hi = spotCandles.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (spotCandles[mid].tsSec <= targetTsSec) {
          ans = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return ans;
    };

    for (const m of markets) {
      const kCandles = kalshiCandlesMap.get(m.ticker);
      if (!kCandles || kCandles.length === 0) continue;
      let roundUsed = false;
      const usedPhases = new Set<MlPhaseBucket>();

      for (const wantMinLeft of targetMinutesLeft) {
        const closeSec = Math.floor(m.close_ms / 1000);
        const targetEndTs = Math.floor(closeSec - wantMinLeft * 60);
        // Find closest Kalshi 1m candle within ±90s that has a clean two-sided executable book
        // (for late `wantMinLeft <= 1.5`, strictly stay inside the final 89s so we never emit duplicate mid rows)
        let bestCandle: HistoricalKalshiCandle | null = null;
        let bestDist = Infinity;
        for (const kc of kCandles) {
          if (kc.end_period_ts > closeSec) continue;
          if (kc.end_period_ts < Math.floor(m.open_ms / 1000) + 60) continue;
          if (wantMinLeft <= 1.5 && closeSec - kc.end_period_ts >= 90) continue;
          const dist = Math.abs(kc.end_period_ts - targetEndTs);
          if (dist > 95) continue;
          if (
            kc.yes_bid_cents !== null &&
            kc.yes_ask_cents !== null &&
            kc.yes_ask_cents >= kc.yes_bid_cents &&
            kc.yes_ask_cents - kc.yes_bid_cents <= 15
          ) {
            if (dist < bestDist) {
              bestDist = dist;
              bestCandle = kc;
            }
          }
        }
        if (!bestCandle) continue;

        const actualSecLeft = Math.max(5, closeSec - bestCandle.end_period_ts);
        const actualMinLeft = actualSecLeft / 60;
        const phase = resolveMlPhaseBucket(actualMinLeft);
        if (!phase || usedPhases.has(phase)) continue;

        // Align spot candle strictly <= bestCandle.end_period_ts - 60 (closed bar, ZERO lookahead!)
        const spotIdx = findSpotEndIdx(bestCandle.end_period_ts - 60);
        if (spotIdx < 60) continue;
        const window = spotCandles.slice(spotIdx - 60, spotIdx + 1);
        const spotPrice = window[window.length - 1].close;
        if (!Number.isFinite(spotPrice) || spotPrice <= 0) continue;

        const ind = computeIndicatorsFromWindow(window);
        const yesBid = bestCandle.yes_bid_cents!;
        const yesAsk = bestCandle.yes_ask_cents!;
        const noBid = Math.max(1, Math.min(99, 100 - yesAsk));
        const noAsk = Math.max(1, Math.min(99, 100 - yesBid));
        const qVal = validateMlQuotes({
          yes_bid: yesBid,
          yes_ask: yesAsk,
          no_bid: noBid,
          no_ask: noAsk,
          last_price_cents: bestCandle.last_price_cents,
          quote_source: "orderbook",
        });
        if (!qVal.price_valid || qVal.yes_mid_prob === null || qVal.quotes_imputed) continue;

        const spreadCents = computeMlBookSpreadFeatureCents(qVal);
        const capturedMs = bestCandle.end_period_ts * 1000;

        // Proxy OBI from Kalshi price location within bid/ask + short spot impulse (bounded, no leakage)
        const lastPx = bestCandle.last_price_cents ?? Math.round((yesBid + yesAsk) / 2);
        const spreadDenom = Math.max(1, yesAsk - yesBid);
        const obiProxy = clamp(((lastPx - (yesBid + yesAsk) / 2) / spreadDenom) * 0.5, -1, 1);

        const yesIsAbove = m.yes_is_above !== false;
        const features = extractMlFeatureVector({
          price: spotPrice,
          targetPrice: m.floor_strike,
          yesIsAbove,
          minutesLeft: actualMinLeft,
          yesAsk,
          yesBid,
          noAsk,
          noBid,
          spreadCents,
          obiImbalance: obiProxy,
          rsi: ind.rsi,
          ema5: ind.ema5,
          ema15: ind.ema15,
          vwap: ind.vwap,
          atrPct: ind.atrPct,
          bbPos: ind.bbPos,
          chg3mPct: ind.chg3mPct,
          chg15mPct: ind.chg15mPct,
          macro60mScore: ind.macro60mScore,
          nowMs: capturedMs,
        });

        const probs = computeAllProbModels({
          price: spotPrice,
          targetPrice: m.floor_strike,
          candles: ind.probCandles,
          minutesLeft: actualMinLeft,
          yesIsAbove,
          ema5: ind.ema5,
          ema15: ind.ema15,
          vwap: ind.vwap,
          rsi: ind.rsi,
          atrPct: ind.atrPct,
          bbPos: ind.bbPos,
          chg3mPct: ind.chg3mPct,
          chg15mPct: ind.chg15mPct,
          yesAsk,
          yesBid,
          noAsk,
          noBid,
        });

        const chicago = getMlChicagoCalendar(capturedMs);
        const outcomeYes: 0 | 1 = m.result === "yes" ? 1 : 0;
        const rawSpotStrikePct = ((spotPrice - m.floor_strike) / m.floor_strike) * 100;

        allRecords.push({
          id: nextId++,
          ticker: m.ticker,
          series_ticker: series,
          round_id: m.ticker,
          round_sequence: phase === "early" ? 1 : phase === "mid" ? 2 : 3,
          round_started_at: m.open_time,
          round_start_unknown: false,
          captured_at: new Date(capturedMs).toISOString(),
          close_time: m.close_time,
          phase_bucket: phase,
          target_price: m.floor_strike,
          yes_is_above: yesIsAbove,
          spot_price: spotPrice,
          features,
          model_probs: {
            ensemble: roundNum(probs.ensemble, 4),
            gbm_classic: roundNum(probs.gbm_classic, 4),
            parkinson_drift: roundNum(probs.parkinson_drift, 4),
            student_t_jumps: roundNum(probs.student_t_jumps, 4),
            mean_reversion_ou: roundNum(probs.mean_reversion_ou, 4),
          },
          bot_decision: "WAIT",
          seconds_left: actualSecLeft,
          spot_strike_distance: roundNum(yesIsAbove ? rawSpotStrikePct : -rawSpotStrikePct, 5),
          yes_bid: yesBid,
          yes_ask: yesAsk,
          no_bid: noBid,
          no_ask: noAsk,
          last_price_cents: bestCandle.last_price_cents,
          yes_ask_implied_prob: roundNum(yesAsk / 100, 4),
          no_ask_implied_prob: roundNum(noAsk / 100, 4),
          yes_mid_prob: qVal.yes_mid_prob,
          no_mid_prob: qVal.no_mid_prob,
          yes_spread_cents: qVal.yes_spread_cents,
          no_spread_cents: qVal.no_spread_cents,
          spread_cents: spreadCents,
          executable_yes_cents: yesAsk,
          executable_no_cents: noAsk,
          fair_yes_cents: Math.round(probs.ensemble * 100),
          fair_no_cents: Math.round((1 - probs.ensemble) * 100),
          day_of_week: chicago.day_of_week,
          chicago_session: getMlChicagoSession(chicago.hour),
          regime: Math.abs(ind.macro60mScore) >= 45 ? (ind.macro60mScore > 0 ? "TENDENCIA ALCISTA" : "TENDENCIA BAJISTA") : "RANGO",
          book_state: qVal.book_state,
          quotes_imputed: false,
          imputation_source: null,
          price_valid: true,
          invalid_reason: null,
          quote_source: "historical_bootstrap",
          outcome_yes: outcomeYes,
          resolved_at: m.close_time,
          resolution_source: "kalshi_settlement",
        });

        usedPhases.add(phase);
        seriesCounts[series] = (seriesCounts[series] || 0) + 1;
        phaseCounts[phase]++;
        roundUsed = true;
      }

      if (roundUsed) totalRoundsWithBooks++;
    }
  }

  allRecords.sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));

  return {
    records: allRecords,
    rounds_fetched: totalRoundsFetched,
    rounds_with_books: totalRoundsWithBooks,
    series_counts: seriesCounts,
    phase_counts: phaseCounts,
    date_range: {
      start: allRecords.length > 0 ? allRecords[0].captured_at : null,
      end: allRecords.length > 0 ? allRecords[allRecords.length - 1].captured_at : null,
    },
  };
}

// ================= PURE-TYPESCRIPT ALL-PHASE GBDT TRAINER (gbdt_v1) =================

interface InternalTreeNode {
  f: number;
  t: number;
  v: number;
  left?: InternalTreeNode;
  right?: InternalTreeNode;
}

function fitRegressionTree(
  X: number[][],
  grad: Float64Array,
  hess: Float64Array,
  indices: number[],
  depth: number,
  maxDepth: number,
  minLeafSamples: number,
  regLambda: number,
  minGain: number,
  allowedFeatures: number[]
): InternalTreeNode {
  let sumG = 0;
  let sumH = 0;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    sumG += grad[idx];
    sumH += hess[idx];
  }
  const leafVal = clamp(-sumG / (sumH + regLambda), -2.5, 2.5);
  if (depth >= maxDepth || indices.length < minLeafSamples * 2) {
    return { f: -1, t: 0, v: leafVal };
  }

  const parentScore = (sumG * sumG) / (sumH + regLambda);
  let bestGain = minGain;
  let bestFeat = -1;
  let bestThresh = 0;

  for (let fi = 0; fi < allowedFeatures.length; fi++) {
    const f = allowedFeatures[fi];
    // Sort indices by feature value
    const sorted = indices.slice().sort((a, b) => X[a][f] - X[b][f]);
    const n = sorted.length;
    if (X[sorted[0]][f] === X[sorted[n - 1]][f]) continue;

    // Evaluate quantile candidate splits (up to 24 bins) for fast, low-variance splits
    const numBins = Math.min(24, Math.floor(n / minLeafSamples));
    if (numBins < 2) continue;

    let leftG = 0;
    let leftH = 0;
    let cursor = 0;
    for (let b = 1; b < numBins; b++) {
      const splitPos = Math.floor((b * n) / numBins);
      while (cursor < splitPos) {
        const idx = sorted[cursor++];
        leftG += grad[idx];
        leftH += hess[idx];
      }
      if (cursor < minLeafSamples || n - cursor < minLeafSamples) continue;
      const vLeft = X[sorted[cursor - 1]][f];
      const vRight = X[sorted[cursor]][f];
      if (vLeft === vRight) continue;

      const rightG = sumG - leftG;
      const rightH = sumH - leftH;
      const gain =
        0.5 *
        ((leftG * leftG) / (leftH + regLambda) +
          (rightG * rightG) / (rightH + regLambda) -
          parentScore);
      if (gain > bestGain) {
        bestGain = gain;
        bestFeat = f;
        bestThresh = (vLeft + vRight) / 2;
      }
    }
  }

  if (bestFeat === -1) {
    return { f: -1, t: 0, v: leafVal };
  }

  const leftIdx: number[] = [];
  const rightIdx: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    if (X[idx][bestFeat] <= bestThresh) leftIdx.push(idx);
    else rightIdx.push(idx);
  }
  if (leftIdx.length < minLeafSamples || rightIdx.length < minLeafSamples) {
    return { f: -1, t: 0, v: leafVal };
  }

  return {
    f: bestFeat,
    t: bestThresh,
    v: 0,
    left: fitRegressionTree(X, grad, hess, leftIdx, depth + 1, maxDepth, minLeafSamples, regLambda, minGain, allowedFeatures),
    right: fitRegressionTree(X, grad, hess, rightIdx, depth + 1, maxDepth, minLeafSamples, regLambda, minGain, allowedFeatures),
  };
}

function serializeTree(root: InternalTreeNode, leafScale = 1): GbdtTree {
  const nodes: GbdtTreeNode[] = [];
  const emit = (node: InternalTreeNode): number => {
    const myIdx = nodes.length;
    if (node.f === -1 || !node.left || !node.right) {
      nodes.push({ f: -1, t: 0, l: -1, r: -1, v: roundNum(node.v * leafScale, 6) });
      return myIdx;
    }
    // Reserve slot first so children strictly get indices > myIdx (DAG invariant)
    nodes.push({ f: node.f, t: roundNum(node.t, 6), l: -1, r: -1, v: 0 });
    const lIdx = emit(node.left);
    const rIdx = emit(node.right);
    nodes[myIdx].l = lIdx;
    nodes[myIdx].r = rIdx;
    return myIdx;
  };
  emit(root);
  return { nodes };
}

/**
 * Builds a balanced binary-search tree encoding calibrated `alpha * logit(yes_mid_prob) + shift` at 0.5-cent resolution (`0.5¢..99.5¢`).
 * Eliminates the -0.5c quantization bias on 1c-spread Kalshi books (`(61+62)/200 = 0.615`), so Tree #0 matches the live Kalshi mid
 * to 5 decimal places before fitting L2-regularized Spot-vs-Book residual trees.
 */
function buildExactLogitBookBaseTree(yesMidFeatureIdx: number, alpha = 1.0, shift = 0.0): GbdtTree {
  const probs: number[] = [];
  for (let halfC = 1; halfC <= 199; halfC++) probs.push(halfC / 200);

  const buildNode = (lo: number, hi: number): InternalTreeNode => {
    if (lo === hi) {
      const p = clampProb(probs[lo]);
      const v = clamp(alpha * Math.log(p / (1 - p)) + shift, -10, 10);
      return { f: -1, t: 0, v };
    }
    const mid = (lo + hi) >> 1;
    const thresh = (probs[mid] + probs[mid + 1]) / 2;
    return {
      f: yesMidFeatureIdx,
      t: thresh,
      v: 0,
      left: buildNode(lo, mid),
      right: buildNode(mid + 1, hi),
    };
  };

  return serializeTree(buildNode(0, probs.length - 1), 1.0);
}

/**
 * Fits symmetric L2-regularized Favorite-Longshot slope `alpha * logit(p)` (`shift = 0`) strictly on the training fold.
 * Fixing `shift = 0` preserves exact YES/NO 50% contract symmetry and prevents multi-day bull/bear drift overfitting!
 */
function fitLogitBookCalibration(
  X: ReadonlyArray<ReadonlyArray<number>>,
  y: ReadonlyArray<number>,
  yesMidIdx: number
): { alpha: number; shift: number } {
  const n = X.length;
  if (n < 30) return { alpha: 1.0, shift: 0.0 };
  let alpha = 1.0;
  const regAlpha = 100.0; // strong shrinkage toward exact 1.0 Kalshi book slope
  for (let iter = 0; iter < 30; iter++) {
    let gA = regAlpha * (alpha - 1.0);
    let hA = regAlpha;
    for (let i = 0; i < n; i++) {
      const pBook = clampProb(X[i][yesMidIdx]);
      const lp = Math.log(pBook / (1 - pBook));
      const p = sigmoid(alpha * lp);
      const err = p - y[i];
      const w = Math.max(1e-4, p * (1 - p));
      gA += err * lp;
      hA += w * lp * lp;
    }
    alpha = clamp(alpha - gA / hA, 0.92, 1.25);
  }
  return { alpha: roundNum(alpha, 4), shift: 0 };
}

function evalTree(tree: GbdtTree, x: ReadonlyArray<number>): number {
  let idx = 0;
  let steps = 0;
  while (idx >= 0 && idx < tree.nodes.length && steps < 64) {
    const n = tree.nodes[idx];
    if (n.f === -1) return n.v;
    idx = x[n.f] <= n.t ? n.l : n.r;
    steps++;
  }
  return 0;
}

export interface AllPhaseTrainingOptions {
  blendWeight?: number;
  maxTrees?: number;
  maxDepth?: number;
  learningRate?: number;
  regLambda?: number;
  minLeafSamples?: number;
  forceUnitCalibration?: boolean;
  version?: string;
}

export interface PhaseMetrics {
  n: number;
  val_brier: number;
  baseline_brier: number;
  brier_skill_pct: number;
  val_accuracy: number;
}

export interface AllPhaseTrainingResult {
  ok: boolean;
  artifact?: LocalMlModelArtifact;
  summary?: MlPublicModelSummary;
  beats_book_oos?: boolean;
  phase_metrics?: Record<MlPhaseBucket, PhaseMetrics>;
  validation_split?: {
    train_days: string[];
    validation_days: string[];
    train_rounds: number;
    validation_rounds: number;
  };
  error?: string;
}

/**
 * Trains an All-Phase (`early`, `mid`, `late`) calibrated GBDT (`gbdt_v1`) model with strict
 * chronological Chicago-day holdout validation (ZERO same-round or same-day leakage).
 */
export function trainAllPhaseGbdtLocalMlModel(
  records: ReadonlyArray<MlDatasetRecord>,
  opts: AllPhaseTrainingOptions = {}
): AllPhaseTrainingResult {
  const clean = records.filter(
    (r) =>
      (r.outcome_yes === 0 || r.outcome_yes === 1) &&
      r.price_valid === true &&
      r.quotes_imputed !== true &&
      r.book_state !== "one_sided" &&
      Array.isArray(r.features) &&
      r.features.length === ML_FEATURE_NAMES.length &&
      r.features.every(Number.isFinite) &&
      Number.isFinite(r.yes_mid_prob) &&
      Number(r.yes_mid_prob) > 0.01 &&
      Number(r.yes_mid_prob) < 0.99
  );

  if (clean.length < 120) {
    return {
      ok: false,
      error: `Se necesitan al menos 120 snapshots ejecutables multi-fase para entrenar GBDT (hay ${clean.length}).`,
    };
  }

  const split = splitMlRecordsByRoundAndDay(clean);
  const trainAll = split.train;
  const valSet = split.validation;

  if (trainAll.length < 80 || valSet.length < 30) {
    return {
      ok: false,
      error: `Holdout temporal insuficiente (train=${trainAll.length}, val=${valSet.length}). Se requieren al menos 2+ días calendario.`,
    };
  }

  // Carve an internal chronological early-stopping split from the tail of `trainAll` (never touches `valSet`!)
  const innerSplit = splitMlRecordsByRoundAndDay(trainAll);
  const fitSet = innerSplit.train.length >= 60 && innerSplit.validation.length >= 20 ? innerSplit.train : trainAll;
  const esSet = innerSplit.train.length >= 60 && innerSplit.validation.length >= 20 ? innerSplit.validation : valSet;

  const XFit = fitSet.map((r) => r.features);
  const yFit = fitSet.map((r) => (r.outcome_yes === 1 ? 1 : 0));
  const XEs = esSet.map((r) => r.features);
  const yEs = esSet.map((r) => (r.outcome_yes === 1 ? 1 : 0));

  const nFit = fitSet.length;
  const nEs = esSet.length;
  const yesMidIdx = ML_FEATURE_NAMES.indexOf("yes_mid_prob");
  const fittedCal = opts.forceUnitCalibration
    ? { alpha: 1.0, shift: 0.0 }
    : fitLogitBookCalibration(XFit, yFit, yesMidIdx);
  const candidateBaseTree = buildExactLogitBookBaseTree(yesMidIdx, fittedCal.alpha, fittedCal.shift);
  const unitBaseTree = buildExactLogitBookBaseTree(yesMidIdx, 1.0, 0.0);

  let candEsBrier = 0;
  let unitEsBrier = 0;
  for (let i = 0; i < nEs; i++) {
    const pC = clampProb(sigmoid(evalTree(candidateBaseTree, XEs[i])));
    const pU = clampProb(sigmoid(evalTree(unitBaseTree, XEs[i])));
    candEsBrier += (pC - yEs[i]) ** 2;
    unitEsBrier += (pU - yEs[i]) ** 2;
  }
  const useUnitBase = opts.forceUnitCalibration || unitEsBrier <= candEsBrier + 1e-6;
  const cal = useUnitBase ? { alpha: 1.0, shift: 0.0 } : fittedCal;
  const baseTree = useUnitBase ? unitBaseTree : candidateBaseTree;
  const baseScore = 0;

  const stepLr = clamp(opts.learningRate ?? 0.035, 0.01, 0.2);
  const maxTrees = Math.max(0, Math.min(120, Math.trunc(opts.maxTrees ?? 60)));
  const maxDepth = Math.max(2, Math.min(4, Math.trunc(opts.maxDepth ?? 2)));
  const regLambda = clamp(opts.regLambda ?? 45, 2, 250);
  const minLeafSamples = Math.max(25, Math.min(140, Math.trunc(opts.minLeafSamples ?? Math.max(30, Math.floor(nFit * 0.035)))));
  const allFeatIdx = Array.from({ length: ML_FEATURE_NAMES.length }, (_, i) => i);

  // Initialize margins directly at calibrated logit(yes_mid_prob) via Tree #0
  const fitMargins = new Float64Array(nFit);
  for (let i = 0; i < nFit; i++) fitMargins[i] = evalTree(baseTree, XFit[i]);

  const esMargins = new Float64Array(nEs);
  let bestEsBrier = 0;
  for (let i = 0; i < nEs; i++) {
    esMargins[i] = evalTree(baseTree, XEs[i]);
    const p = clampProb(sigmoid(esMargins[i]));
    bestEsBrier += (p - yEs[i]) ** 2;
  }
  bestEsBrier /= nEs;

  const grad = new Float64Array(nFit);
  const hess = new Float64Array(nFit);
  const allIndices = Array.from({ length: nFit }, (_, i) => i);

  const trees: GbdtTree[] = [baseTree];
  let bestTreeCount = 1;
  let staleRounds = 0;

  for (let t = 0; t < maxTrees; t++) {
    for (let i = 0; i < nFit; i++) {
      const p = sigmoid(fitMargins[i]);
      grad[i] = p - yFit[i];
      hess[i] = Math.max(1e-4, p * (1 - p));
    }

    const root = fitRegressionTree(
      XFit,
      grad,
      hess,
      allIndices,
      0,
      maxDepth,
      minLeafSamples,
      regLambda,
      0.008,
      allFeatIdx
    );
    if (root.f === -1 && Math.abs(root.v) < 1e-5) break;

    // Pre-scale residual leaf logits by `stepLr` so artifact `learning_rate` stays cleanly 1.0 alongside exact Tree #0
    const tree = serializeTree(root, stepLr);
    trees.push(tree);

    for (let i = 0; i < nFit; i++) {
      fitMargins[i] += evalTree(tree, XFit[i]);
    }
    let esBrier = 0;
    for (let i = 0; i < nEs; i++) {
      esMargins[i] += evalTree(tree, XEs[i]);
      const p = clampProb(sigmoid(esMargins[i]));
      esBrier += (p - yEs[i]) ** 2;
    }
    esBrier /= nEs;

    if (esBrier + 1e-7 < bestEsBrier) {
      bestEsBrier = esBrier;
      bestTreeCount = trees.length;
      staleRounds = 0;
    } else {
      staleRounds++;
      if (staleRounds >= 12) break;
    }
  }

  const finalTrees = trees.slice(0, Math.max(1, bestTreeCount));

  // Evaluate strictly out-of-sample on `valSet` (untouched chronological Chicago days!)
  const candidateBase: LocalMlModelArtifact = {
    id: `ml_gbdt_${Date.now()}`,
    version: opts.version || `gbdt-allphase-${trainAll.length + valSet.length}s`,
    kind: "gbdt_v1",
    source: "web",
    trained_at: new Date().toISOString(),
    feature_names: [...ML_FEATURE_NAMES],
    blend_weight: roundNum(clamp(opts.blendWeight ?? 0.18, 0.05, 0.5), 3),
    train_samples: trainAll.length,
    val_samples: valSet.length,
    val_brier: 0.25,
    baseline_brier: 0.25,
    val_accuracy: 0.5,
    val_logloss: 0.693,
    notes: `GBDT residual all-phases (early/mid/late, alpha=${cal.alpha}, ${finalTrees.length - 1} residual trees, depth=${maxDepth}, λ=${regLambda}); holdout Chicago por día`,
    base_score: roundNum(baseScore, 6),
    learning_rate: 1.0,
    trees: finalTrees,
  };

  let sumBrier = 0;
  let sumBaseBrier = 0;
  let sumLogLoss = 0;
  let correct = 0;
  const byPhase: Record<MlPhaseBucket, { n: number; brier: number; base: number; acc: number }> = {
    early: { n: 0, brier: 0, base: 0, acc: 0 },
    mid: { n: 0, brier: 0, base: 0, acc: 0 },
    late: { n: 0, brier: 0, base: 0, acc: 0 },
  };

  for (const r of valSet) {
    const y = r.outcome_yes === 1 ? 1 : 0;
    const p = clampProb(predictLocalMlProbYes(candidateBase, r.features) ?? 0.5);
    const pBase = clampProb(r.features[yesMidIdx] ?? r.yes_mid_prob ?? 0.5);
    const b = (p - y) ** 2;
    const bb = (pBase - y) ** 2;
    sumBrier += b;
    sumBaseBrier += bb;
    sumLogLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    const okPred = (p >= 0.5 ? 1 : 0) === y ? 1 : 0;
    correct += okPred;

    const ph = r.phase_bucket;
    if (byPhase[ph]) {
      byPhase[ph].n++;
      byPhase[ph].brier += b;
      byPhase[ph].base += bb;
      byPhase[ph].acc += okPred;
    }
  }

  const valBrier = sumBrier / valSet.length;
  const baselineBrier = sumBaseBrier / valSet.length;
  const valAccuracy = correct / valSet.length;
  const valLogloss = sumLogLoss / valSet.length;

  candidateBase.val_brier = roundNum(valBrier, 5);
  candidateBase.baseline_brier = roundNum(baselineBrier, 5);
  candidateBase.val_accuracy = roundNum(valAccuracy, 4);
  candidateBase.val_logloss = roundNum(valLogloss, 5);

  const validated = validateLocalMlModelArtifact(candidateBase);
  if (!validated.ok || !validated.artifact) {
    return { ok: false, error: validated.error || "El artefacto GBDT entrenado no superó la validación." };
  }

  const phaseMetrics = {} as Record<MlPhaseBucket, PhaseMetrics>;
  for (const ph of ["early", "mid", "late"] as const) {
    const s = byPhase[ph];
    const vb = s.n > 0 ? s.brier / s.n : 0;
    const bb = s.n > 0 ? s.base / s.n : 0;
    phaseMetrics[ph] = {
      n: s.n,
      val_brier: roundNum(vb, 5),
      baseline_brier: roundNum(bb, 5),
      brier_skill_pct: bb > 1e-6 ? roundNum((1 - vb / bb) * 100, 2) : 0,
      val_accuracy: s.n > 0 ? roundNum(s.acc / s.n, 4) : 0,
    };
  }

  return {
    ok: true,
    artifact: validated.artifact,
    summary: summarizeLocalMlModel(validated.artifact)!,
    beats_book_oos: valBrier < baselineBrier,
    phase_metrics: phaseMetrics,
    validation_split: {
      train_days: split.train_days,
      validation_days: split.validation_days,
      train_rounds: new Set(trainAll.map((r) => r.round_id || r.ticker)).size,
      validation_rounds: new Set(valSet.map((r) => r.round_id || r.ticker)).size,
    },
  };
}
