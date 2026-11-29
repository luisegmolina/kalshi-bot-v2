export type Kalshi15mCategory = "crypto" | "commodities" | "indices" | "forex" | "rates";

export interface Kalshi15mSeriesInfo {
  ticker: string;
  asset: string;
  label: string;
  shortLabel: string;
  category: Kalshi15mCategory;
  categoryLabelEs: string;
  categoryLabelEn: string;
  priceDecimals: number;
  /** Natural 1m volatility ratio relative to BTC/ETH so ATR gates work cleanly on Forex/Indices/Gold */
  atrScale: number;
  /** Max allowed spot-vs-strike basis discrepancy before blocking entry for feed safety */
  maxBasisPct: number;
  /** Market data feed wiring */
  coinbasePair?: string;
  krakenPair?: string;
  binanceSym?: string;
  hyperliquidCoin?: string;
  yahooSym?: string;
  defaultEnabled?: boolean;
}

/**
 * Complete catalog of verified binary Up/Down 15-minute series on Kalshi Trade API v2.
 * Excludes multi-outcome relative comparison races (e.g. KXCRYPTOLEAD15M) and test tickers.
 */
export const KALSHI_15M_CATALOG: ReadonlyArray<Kalshi15mSeriesInfo> = [
  // ================= CRYPTO 24/7 (12) =================
  {
    ticker: "KXBTC15M",
    asset: "BTC",
    label: "Bitcoin (BTC)",
    shortLabel: "BTC",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 2,
    atrScale: 1.0,
    maxBasisPct: 0.025,
    coinbasePair: "BTC-USD",
    krakenPair: "XBTUSD",
    binanceSym: "BTCUSDT",
    hyperliquidCoin: "BTC",
    yahooSym: "BTC-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXETH15M",
    asset: "ETH",
    label: "Ethereum (ETH)",
    shortLabel: "ETH",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 2,
    atrScale: 1.0,
    maxBasisPct: 0.025,
    coinbasePair: "ETH-USD",
    krakenPair: "ETHUSD",
    binanceSym: "ETHUSDT",
    hyperliquidCoin: "ETH",
    yahooSym: "ETH-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXSOL15M",
    asset: "SOL",
    label: "Solana (SOL)",
    shortLabel: "SOL",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 4,
    atrScale: 1.0,
    maxBasisPct: 0.03,
    coinbasePair: "SOL-USD",
    krakenPair: "SOLUSD",
    binanceSym: "SOLUSDT",
    hyperliquidCoin: "SOL",
    yahooSym: "SOL-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXXRP15M",
    asset: "XRP",
    label: "XRP",
    shortLabel: "XRP",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 4,
    atrScale: 1.0,
    maxBasisPct: 0.03,
    coinbasePair: "XRP-USD",
    krakenPair: "XRPUSD",
    binanceSym: "XRPUSDT",
    hyperliquidCoin: "XRP",
    yahooSym: "XRP-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXDOGE15M",
    asset: "DOGE",
    label: "Dogecoin (DOGE)",
    shortLabel: "DOGE",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 6,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    coinbasePair: "DOGE-USD",
    krakenPair: "XDGUSD",
    binanceSym: "DOGEUSDT",
    hyperliquidCoin: "DOGE",
    yahooSym: "DOGE-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXBNB15M",
    asset: "BNB",
    label: "BNB",
    shortLabel: "BNB",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 2,
    atrScale: 0.9,
    maxBasisPct: 0.03,
    krakenPair: "BNBUSD",
    binanceSym: "BNBUSDT",
    hyperliquidCoin: "BNB",
    yahooSym: "BNB-USD",
    defaultEnabled: true,
  },
  {
    ticker: "KXHYPE15M",
    asset: "HYPE",
    label: "Hyperliquid (HYPE)",
    shortLabel: "HYPE",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 4,
    atrScale: 1.1,
    maxBasisPct: 0.04,
    hyperliquidCoin: "HYPE",
    yahooSym: "HYPE32196-USD",
  },
  {
    ticker: "KXNEAR15M",
    asset: "NEAR",
    label: "NEAR Protocol",
    shortLabel: "NEAR",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 4,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    coinbasePair: "NEAR-USD",
    krakenPair: "NEARUSD",
    binanceSym: "NEARUSDT",
    hyperliquidCoin: "NEAR",
    yahooSym: "NEAR-USD",
  },
  {
    ticker: "KXZEC15M",
    asset: "ZEC",
    label: "Zcash (ZEC)",
    shortLabel: "ZEC",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 2,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    coinbasePair: "ZEC-USD",
    krakenPair: "ZECUSD",
    binanceSym: "ZECUSDT",
    hyperliquidCoin: "ZEC",
    yahooSym: "ZEC-USD",
  },
  {
    ticker: "KXADA15M",
    asset: "ADA",
    label: "Cardano (ADA)",
    shortLabel: "ADA",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 5,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    coinbasePair: "ADA-USD",
    krakenPair: "ADAUSD",
    binanceSym: "ADAUSDT",
    hyperliquidCoin: "ADA",
    yahooSym: "ADA-USD",
  },
  {
    ticker: "KXBCH15M",
    asset: "BCH",
    label: "Bitcoin Cash (BCH)",
    shortLabel: "BCH",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 2,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    coinbasePair: "BCH-USD",
    krakenPair: "BCHUSD",
    binanceSym: "BCHUSDT",
    hyperliquidCoin: "BCH",
    yahooSym: "BCH-USD",
  },
  {
    ticker: "KXTON15M",
    asset: "TON",
    label: "Toncoin (TON)",
    shortLabel: "TON",
    category: "crypto",
    categoryLabelEs: "Cripto 24/7",
    categoryLabelEn: "Crypto 24/7",
    priceDecimals: 4,
    atrScale: 1.0,
    maxBasisPct: 0.035,
    krakenPair: "TONUSD",
    binanceSym: "TONUSDT",
    yahooSym: "TON11419-USD",
  },

  // ================= COMMODITIES (6) =================
  {
    ticker: "KXGOLD15M",
    asset: "GOLD",
    label: "Oro / Gold",
    shortLabel: "GOLD",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 2,
    atrScale: 0.32,
    maxBasisPct: 0.012,
    yahooSym: "GC=F",
    defaultEnabled: true,
  },
  {
    ticker: "KXSILVER15M",
    asset: "SILVER",
    label: "Plata / Silver",
    shortLabel: "SILVER",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 3,
    atrScale: 0.45,
    maxBasisPct: 0.015,
    yahooSym: "SI=F",
  },
  {
    ticker: "KXWTI15M",
    asset: "WTI",
    label: "Petróleo WTI",
    shortLabel: "WTI",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 2,
    atrScale: 0.45,
    maxBasisPct: 0.015,
    yahooSym: "CL=F",
  },
  {
    ticker: "KXBRENT15M",
    asset: "BRENT",
    label: "Petróleo Brent",
    shortLabel: "BRENT",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 2,
    atrScale: 0.45,
    maxBasisPct: 0.015,
    yahooSym: "BZ=F",
  },
  {
    ticker: "KXNATGAS15M",
    asset: "NATGAS",
    label: "Gas Natural",
    shortLabel: "NATGAS",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 4,
    atrScale: 0.6,
    maxBasisPct: 0.018,
    yahooSym: "NG=F",
  },
  {
    ticker: "KXCOPPER15M",
    asset: "COPPER",
    label: "Cobre / Copper",
    shortLabel: "COPPER",
    category: "commodities",
    categoryLabelEs: "Materias Primas",
    categoryLabelEn: "Commodities",
    priceDecimals: 4,
    atrScale: 0.38,
    maxBasisPct: 0.015,
    yahooSym: "HG=F",
  },

  // ================= US INDICES (3) =================
  {
    ticker: "KXINX15M",
    asset: "SPX",
    label: "S&P 500",
    shortLabel: "S&P 500",
    category: "indices",
    categoryLabelEs: "Índices EE. UU.",
    categoryLabelEn: "US Indices",
    priceDecimals: 2,
    atrScale: 0.28,
    maxBasisPct: 0.01,
    yahooSym: "^GSPC",
    defaultEnabled: true,
  },
  {
    ticker: "KXNDQ15M",
    asset: "NDX",
    label: "Nasdaq 100",
    shortLabel: "NDQ 100",
    category: "indices",
    categoryLabelEs: "Índices EE. UU.",
    categoryLabelEn: "US Indices",
    priceDecimals: 2,
    atrScale: 0.35,
    maxBasisPct: 0.01,
    yahooSym: "^NDX",
  },
  {
    ticker: "KXDJIA15M",
    asset: "DJIA",
    label: "Dow Jones",
    shortLabel: "DOW",
    category: "indices",
    categoryLabelEs: "Índices EE. UU.",
    categoryLabelEn: "US Indices",
    priceDecimals: 2,
    atrScale: 0.25,
    maxBasisPct: 0.01,
    yahooSym: "^DJI",
  },

  // ================= FOREX (6) =================
  {
    ticker: "KXEURUSD15M",
    asset: "EURUSD",
    label: "EUR/USD",
    shortLabel: "EUR/USD",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 5,
    atrScale: 0.14,
    maxBasisPct: 0.008,
    yahooSym: "EURUSD=X",
  },
  {
    ticker: "KXUSDJPY15M",
    asset: "USDJPY",
    label: "USD/JPY",
    shortLabel: "USD/JPY",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 3,
    atrScale: 0.16,
    maxBasisPct: 0.008,
    yahooSym: "JPY=X",
  },
  {
    ticker: "KXGBPUSD15M",
    asset: "GBPUSD",
    label: "GBP/USD",
    shortLabel: "GBP/USD",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 5,
    atrScale: 0.15,
    maxBasisPct: 0.008,
    yahooSym: "GBPUSD=X",
  },
  {
    ticker: "KXUSDCAD15M",
    asset: "USDCAD",
    label: "USD/CAD",
    shortLabel: "USD/CAD",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 5,
    atrScale: 0.14,
    maxBasisPct: 0.008,
    yahooSym: "CAD=X",
  },
  {
    ticker: "KXAUDUSD15M",
    asset: "AUDUSD",
    label: "AUD/USD",
    shortLabel: "AUD/USD",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 5,
    atrScale: 0.16,
    maxBasisPct: 0.008,
    yahooSym: "AUDUSD=X",
  },
  {
    ticker: "KXUSDMXN15M",
    asset: "USDMXN",
    label: "USD/MXN",
    shortLabel: "USD/MXN",
    category: "forex",
    categoryLabelEs: "Forex / Divisas",
    categoryLabelEn: "Forex",
    priceDecimals: 4,
    atrScale: 0.2,
    maxBasisPct: 0.01,
    yahooSym: "MXN=X",
  },

  // ================= US TREASURY YIELDS (3) =================
  {
    ticker: "KX10YRRATE15M",
    asset: "US10Y",
    label: "Bono US 10Y (%)",
    shortLabel: "US 10Y",
    category: "rates",
    categoryLabelEs: "Tasas EE. UU.",
    categoryLabelEn: "US Yields",
    priceDecimals: 4,
    atrScale: 0.35,
    maxBasisPct: 0.015,
    yahooSym: "^TNX",
  },
  {
    ticker: "KX30YRRATE15M",
    asset: "US30Y",
    label: "Bono US 30Y (%)",
    shortLabel: "US 30Y",
    category: "rates",
    categoryLabelEs: "Tasas EE. UU.",
    categoryLabelEn: "US Yields",
    priceDecimals: 4,
    atrScale: 0.35,
    maxBasisPct: 0.015,
    yahooSym: "^TYX",
  },
  {
    ticker: "KX5YRRATE15M",
    asset: "US5Y",
    label: "Bono US 5Y (%)",
    shortLabel: "US 5Y",
    category: "rates",
    categoryLabelEs: "Tasas EE. UU.",
    categoryLabelEn: "US Yields",
    priceDecimals: 4,
    atrScale: 0.35,
    maxBasisPct: 0.015,
    yahooSym: "^FVX",
  },
];

export const KALSHI_15M_BY_TICKER: ReadonlyMap<string, Kalshi15mSeriesInfo> = new Map(
  KALSHI_15M_CATALOG.map((item) => [item.ticker, item])
);

export const ALL_KALSHI_15M_TICKERS: string[] = KALSHI_15M_CATALOG.map((item) => item.ticker);

export const VALID_15M_SERIES_SET: ReadonlySet<string> = new Set(ALL_KALSHI_15M_TICKERS);

export const DEFAULT_ENABLED_15M_SERIES: string[] = KALSHI_15M_CATALOG.filter((s) => s.defaultEnabled).map(
  (s) => s.ticker
);

export const HARD_MAX_SIMULTANEOUS_POSITIONS = 30;

export function getKalshi15mSeriesInfo(seriesTicker: string): Kalshi15mSeriesInfo {
  const clean = String(seriesTicker || "KXBTC15M").trim().toUpperCase();
  return KALSHI_15M_BY_TICKER.get(clean) || KALSHI_15M_CATALOG[0];
}

/**
 * Extracts the series prefix from a Kalshi 15m market ticker (e.g. "KXGOLD15M-26NOV241245-45" -> "KXGOLD15M").
 */
export function seriesFromMarketTicker(marketTicker: string): string {
  const clean = String(marketTicker || "").trim().toUpperCase();
  const dash = clean.indexOf("-");
  return dash > 0 ? clean.slice(0, dash) : clean;
}

/**
 * Returns true if a market ticker belongs to any supported Kalshi 15m binary series (or custom allowed series).
 */
export function isSupported15mMarketTicker(marketTicker: string, extraAllowed: string[] = []): boolean {
  const s = seriesFromMarketTicker(marketTicker);
  if (VALID_15M_SERIES_SET.has(s)) return true;
  if (extraAllowed.some((p) => s === String(p || "").toUpperCase())) return true;
  // Exclude known multi-outcome comparison/race series while allowing standard binary KX*15M
  if (s === "KXCRYPTOLEAD15M" || s === "KXCRYPTOCOMP15M" || s.includes("TEST")) return false;
  return /^KX[A-Z0-9]+15M$/.test(s);
}

/**
 * Sanitizes a user-supplied list of enabled 15m series tickers (accepts array or comma-separated string).
 * Guarantees at least 1 valid series (`fallbackPrimary` or `KXBTC15M`) and preserves catalog order.
 */
export function normalizeEnabledSeries(raw: unknown, fallbackPrimary = "KXBTC15M"): string[] {
  const items: string[] = Array.isArray(raw)
    ? raw.map((x) => String(x || "").trim().toUpperCase())
    : typeof raw === "string"
    ? raw
        .split(",")
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean)
    : [];
  const chosen = new Set<string>();
  for (const s of items) {
    if (VALID_15M_SERIES_SET.has(s)) chosen.add(s);
  }
  if (chosen.size === 0) {
    const fb = String(fallbackPrimary || "KXBTC15M").trim().toUpperCase();
    chosen.add(VALID_15M_SERIES_SET.has(fb) ? fb : "KXBTC15M");
  }
  return ALL_KALSHI_15M_TICKERS.filter((tk) => chosen.has(tk));
}

/**
 * Runs async tasks with a bounded concurrency limit so scanning up to 30 simultaneous Kalshi 15m
 * series NEVER bursts past Kalshi's 20 req/s HTTP rate limit.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const maxC = Math.max(1, Math.trunc(concurrency || 4));
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIdx = 0;

  async function runner(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const workersCount = Math.min(maxC, items.length);
  await Promise.all(Array.from({ length: workersCount }, () => runner()));
  return results;
}
